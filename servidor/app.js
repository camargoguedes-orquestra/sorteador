/*
 * app.js — monta o servidor HTTP (node:http, sem framework): rotas, CORS, limite de requisições,
 * registro de acessos e tratamento de erros.
 *
 * criarApp(config, opcoes) não abre a porta: quem chama decide (principal.js ou os testes).
 * opcoes.agora: função que devolve o horário atual em ms (os testes "viajam no tempo").
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { abrirBanco } = require('./banco.js');
const { criarCorreio } = require('./email.js');
const util = require('./util.js');
const sorteios = require('./rotas/sorteios.js');
const publico = require('./rotas/publico.js');
const gestao = require('./rotas/gestao.js');
const pagamentos = require('./rotas/pagamentos.js');
const { servirEstatico } = require('./rotas/estaticos.js');
const tickets = require('./tickets.js');

const { criarEspectadores } = require('./espectadores.js');
const { ErroHttp, responderErro, ehHex64, ipDoCliente, iso, registrarLog } = util;

/*
 * Tabela de rotas: método, padrão do caminho, função e qual limite por IP se aplica
 * (escrita, leitura ou webhook). Os parâmetros ([^/]+) são conferidos como SHA-256 (64 hex)
 * antes de chegar à função.
 */
const ROTAS = [
    ['GET', /^\/api\/saude$/, publico.saude, 'leitura'],
    ['GET', /^\/api\/config$/, publico.config, 'leitura'],
    ['POST', /^\/api\/sorteios$/, sorteios.registrar, 'escrita'],
    ['PUT', /^\/api\/sorteios\/([^/]+)$/, sorteios.atualizar, 'escrita'],
    ['PUT', /^\/api\/sorteios\/([^/]+)\/videos\/([^/]+)$/, sorteios.enviarVideo, 'escrita'],
    ['GET', /^\/api\/publico\/([^/]+)$/, publico.publico, 'publico'],
    ['GET', /^\/api\/publico\/([^/]+)\/videos\/([^/]+)$/, publico.video, 'videoPublico'],
    ['GET', /^\/api\/publico\/([^/]+)\/espectadores$/, publico.espectadores, 'publico'],
    ['GET', /^\/api\/gestao$/, gestao.situacao, 'leitura'],
    ['GET', /^\/api\/gestao\/videos\/([^/]+)$/, gestao.baixarVideo, 'leitura'],
    ['POST', /^\/api\/gestao\/videos\/([^/]+)\/ticket$/, gestao.criarTicket, 'escrita'],
    ['POST', /^\/api\/gestao\/token$/, gestao.trocarToken, 'escrita'],
    ['POST', /^\/api\/gestao\/pagamento$/, gestao.criarPagamento, 'escrita'],
    ['POST', /^\/api\/gestao\/preferencia$/, gestao.criarPreferencia, 'escrita'],
    ['GET', /^\/api\/gestao\/pagamento$/, gestao.situacaoPagamento, 'leitura'],
    // O webhook tem limite próprio (vem do Mercado Pago e é conferido pela assinatura).
    ['POST', /^\/api\/pagamentos\/notificacao$/, pagamentos.notificacao, 'webhook']
];


function criarApp(config, opcoes) {
    opcoes = opcoes || {};
    const agora = opcoes.agora || Date.now;

    // Pastas de dados (banco e vídeos) com permissão restrita.
    fs.mkdirSync(path.join(config.diretorioDados, 'videos'), { recursive: true, mode: 0o750 });
    const banco = abrirBanco(path.join(config.diretorioDados, 'sorteador.db'));

    // Contexto compartilhado por todas as rotas.
    const ctx = {
        config: config,
        banco: banco,
        agora: function () {
            return agora();
        },
        // Limites por IP a cada minuto.
        limitadores: {
            escrita: util.criarLimitador(config.limiteEscritasPorMinuto, 60 * 1000),
            leitura: util.criarLimitador(config.limiteLeiturasPorMinuto, 60 * 1000),
            webhook: util.criarLimitador(config.limiteWebhookPorMinuto, 60 * 1000),
            publico: util.criarLimitador(config.limitePublicoPorMinuto, 60 * 1000),
            videoPublico: util.criarLimitador(config.limiteVideosPublicosPorMinuto, 60 * 1000)
        },
        // Segredo dos links curtos de download (ver tickets.js).
        segredoTickets: tickets.obterSegredo(config)
    };
    ctx.correio = criarCorreio(config, banco, ctx.agora);
    // Quem está com a página "acompanhar ao vivo" aberta (só em memória).
    ctx.espectadores = criarEspectadores(ctx.agora);

    // Reservas de espaço de envios que estavam em andamento quando o processo parou não valem mais.
    banco.prepare('DELETE FROM reservas_video').run();

    // Esvazia os limitadores de tempos em tempos.
    const limparLimitador = setInterval(function () {
        Object.values(ctx.limitadores).forEach(function (l) {
            l.limpar(Date.now());
        });
    }, 5 * 60 * 1000);
    limparLimitador.unref();

    const inserirAcesso = banco.prepare('INSERT INTO registro_acessos (quando_utc, ip, metodo, rota, situacao, duracao_ms) VALUES (?, ?, ?, ?, ?, ?)');

    // Trata erros: ErroHttp vira a mensagem em português; o resto vira "Erro interno" (sem stack).
    function tratarErro(req, res, erro) {
        let situacao = 500;
        let mensagem = 'Erro interno. Tente de novo em instantes.';
        if (erro instanceof ErroHttp) {
            situacao = erro.situacao;
            mensagem = erro.message;
        } else {
            registrarLog('erro', 'Erro interno', { rota: req.method + ' ' + String(req.url).split('?')[0].slice(0, 200), motivo: String(erro && erro.stack || erro).slice(0, 2000) });
        }
        if (res.headersSent) {
            res.destroy();
            return;
        }
        // Se o corpo não foi lido inteiro (ex.: vídeo recusado), fecha a conexão depois da resposta.
        const extras = {};
        if (!req.complete) {
            extras.Connection = 'close';
            req.resume();
        }
        if (situacao === 429 && erro.extra && erro.extra.esperar) {
            extras['Retry-After'] = String(erro.extra.esperar);
        }
        responderErro(res, situacao, mensagem, extras);
    }

    async function tratar(req, res) {
        const inicio = Date.now();
        let url;
        try {
            url = new URL(req.url, 'http://servidor.local');
        } catch (erro) {
            responderErro(res, 400, 'Endereço inválido.');
            return;
        }
        const caminho = url.pathname;
        const ehApi = caminho === '/api' || caminho.startsWith('/api/');

        if (!ehApi) {
            if (config.siteDir) {
                servirEstatico(ctx, req, res, url);
            } else {
                responderErro(res, 404, 'Não encontrado.');
            }
            return;
        }

        /*
         * Registro de acessos: só o caminho (sem query string, onde vai o ticket de download).
         * Para não encher o disco, GET bem-sucedido não é gravado (exceto download de vídeo);
         * escritas, erros e downloads, sim.
         */
        const ip = ipDoCliente(req);
        req.ipCliente = ip;
        res.on('finish', function () {
            const gravar = req.method !== 'GET' || res.statusCode >= 400 || caminho.startsWith('/api/gestao/videos/');
            if (!gravar) {
                return;
            }
            try {
                inserirAcesso.run(iso(agora()), ip, req.method.slice(0, 10), caminho.slice(0, 200), res.statusCode, Date.now() - inicio);
            } catch (erro) {
                // o registro de acesso nunca derruba a requisição
            }
        });

        /*
         * CORS: só a origem do próprio site (URL_PUBLICA). Em desenvolvimento (URL_PUBLICA http)
         * também "null" (site aberto direto do disco, file://); em produção (https) não, porque
         * "null" também é a origem de iframes "sandbox" de qualquer site. Assim outro site não
         * consegue usar a API pelo navegador de um visitante (disparar e-mails, envios em massa…).
         */
        const origem = req.headers.origin;
        if (origem && (origem === config.urlPublica || (origem === 'null' && !config.producao))) {
            res.setHeader('Access-Control-Allow-Origin', origem);
        }
        res.setHeader('Vary', 'Origin');

        // CORS: pré-verificação do navegador.
        if (req.method === 'OPTIONS') {
            res.writeHead(204, Object.assign({}, util.CABECALHOS_API, {
                'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
                'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Arquivo',
                'Access-Control-Max-Age': '600'
            }));
            res.end();
            return;
        }

        try {
            let achouCaminho = false;
            for (const [metodo, padrao, funcao, limite] of ROTAS) {
                const m = padrao.exec(caminho);
                if (!m) {
                    continue;
                }
                achouCaminho = true;
                if (metodo !== req.method) {
                    continue;
                }
                const params = m.slice(1);
                if (!params.every(ehHex64)) {
                    throw new ErroHttp(400, 'Parâmetro inválido na rota (esperado SHA-256 em hexadecimal).');
                }
                const esperar = ctx.limitadores[limite].verificar(ip, Date.now());
                if (esperar) {
                    throw new ErroHttp(429, 'Muitas requisições. Aguarde um pouco e tente de novo.', { esperar: esperar });
                }
                await funcao(ctx, req, res, params, url);
                return;
            }
            throw new ErroHttp(achouCaminho ? 405 : 404, achouCaminho ? 'Método não permitido.' : 'Rota não encontrada.');
        } catch (erro) {
            tratarErro(req, res, erro);
        }
    }

    const servidor = http.createServer(function (req, res) {
        tratar(req, res).catch(function (erro) {
            tratarErro(req, res, erro);
        });
    });
    // Tempos limite: cabeçalhos em 30 s; requisição inteira (inclui envio de vídeo) em 10 min.
    servidor.headersTimeout = 30 * 1000;
    servidor.requestTimeout = 10 * 60 * 1000;

    return {
        servidor: servidor,
        ctx: ctx,
        // Fecha tudo (usado nos testes e ao desligar o contêiner).
        fechar: async function () {
            clearInterval(limparLimitador);
            await new Promise(function (resolver) {
                servidor.close(function () {
                    resolver();
                });
                servidor.closeAllConnections();
            });
            await ctx.correio.aguardar();
            ctx.correio.fechar();
            banco.close();
        }
    };
}

module.exports = { criarApp };
