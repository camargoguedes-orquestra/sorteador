/*
 * rotas/gestao.js — página de gestão (exige o token de gestão).
 *
 *   GET  /api/gestao                       situação, prazos, vídeos e pagamento
 *   POST /api/gestao/videos/:sha256/ticket   cria um link de download curto (5 min), assinado
 *   GET  /api/gestao/videos/:sha256?ticket=…&expira=…   baixa um vídeo (ou com Bearer)
 *   POST /api/gestao/token                 troca o token de gestão (o antigo para de valer)
 *   POST /api/gestao/pagamento             cria o pagamento (valor sempre do servidor)
 *   GET  /api/gestao/pagamento             situação do pagamento (consulta o MP se pendente)
 * O token de gestão só é aceito no cabeçalho Authorization (nunca na URL).
 */
'use strict';

const fs = require('node:fs');
const { ErroHttp, CABECALHOS_API, responderJson, lerCorpoJson, registrarLog, ehHex64, iso } = require('../util.js');
const { transacao } = require('../banco.js');
const tickets = require('../tickets.js');
const mp = require('../mercadopago.js');
const comum = require('./comum.js');

// Situações do Mercado Pago em que ainda vale perguntar de novo.
const SITUACOES_PENDENTES = ['pending', 'in_process', 'authorized', 'in_mediation'];

// Último pagamento do sorteio (o mais recente).
function ultimoPagamento(ctx, sorteioId) {
    return ctx.banco.prepare('SELECT * FROM pagamentos WHERE sorteio_id = ? ORDER BY id DESC LIMIT 1').get(sorteioId) || null;
}

// Intervalo mínimo entre buscas no Mercado Pago para o mesmo sorteio (a página consulta repetidamente).
const INTERVALO_BUSCA_MS = 15 * 1000;

async function situacao(ctx, req, res, params, url) {
    const s = comum.sorteioPorToken(ctx, req);
    const c = ctx.config;
    /*
     * Preferência do Checkout Pro (saldo Mercado Pago no Brick): aqui só devolve a que já existe e
     * ainda vale (menos de 24 h); quem cria é POST /api/gestao/preferencia, quando a pessoa vai pagar.
     */
    const preferencia = c.modoPagamento === 'real' && !s.pago && s.mp_preference_id && s.mp_preference_criada_em &&
        ctx.agora() - Date.parse(s.mp_preference_criada_em) < 24 * 60 * 60 * 1000 ? s.mp_preference_id : null;
    const p = ultimoPagamento(ctx, s.id);
    let pagamento = null;
    if (p) {
        // situacao e detalhe com os valores do Mercado Pago (approved, pending, rejected… / status_detail).
        pagamento = { situacao: p.situacao, detalhe: p.detalhe, metodo: p.metodo, valor: p.valor_centavos / 100, simulado: !!p.simulado };
        // O QR do Pix só volta enquanto o pagamento estiver pendente (para reabrir a página e pagar).
        if (SITUACOES_PENDENTES.includes(p.situacao) && (p.pix_qr_code || p.pix_qr_code_base64)) {
            pagamento.pix = { qr_code: p.pix_qr_code, qr_code_base64: p.pix_qr_code_base64, ticket_url: p.pix_ticket_url };
        }
    }
    const textos = (function () {
        try {
            return JSON.parse(s.manifesto_canonico).textos || {};
        } catch (erro) {
            return {};
        }
    })();
    responderJson(res, 200, {
        ok: true,
        compromisso: s.compromisso_sha256,
        titulo: textos.titulo || s.titulo,
        grupo: textos.grupo || s.grupo,
        registrado_em_utc: s.registrado_em_utc,
        guardar_videos: !!s.guardar_videos,
        videos_expiram_em: s.videos_expiram_em,
        auditoria_expira_em: s.auditoria_expira_em,
        pago: !!s.pago,
        // A URL não leva o token: a página acrescenta ?t=<token> (que ela já conhece).
        videos: comum.videosDoSorteio(ctx, s.id).map(function (v) {
            // url: baixa com o cabeçalho Bearer; url_ticket: POST (Bearer) devolve um link curto de download.
            return {
                arquivo: v.arquivo,
                sha256: v.sha256,
                bytes: v.bytes,
                url: c.urlPublica + '/api/gestao/videos/' + v.sha256,
                url_ticket: c.urlPublica + '/api/gestao/videos/' + v.sha256 + '/ticket'
            };
        }),
        pagamento: pagamento,
        preco: c.preco,
        dias_videos_pagos: c.diasVideosPagos,
        mp_public_key: c.mpPublicKey || null,
        mp_preference_id: preferencia,
        modo_pagamento: c.modoPagamento
    });
}

// Nome para o Content-Disposition: versão ASCII + versão UTF-8 (RFC 5987).
function disposicao(nome) {
    const ascii = nome.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_') || 'video';
    return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(nome);
}

// Sorteio dono do vídeo a partir de um ticket (?ticket=&expira=) ou, sem ticket, do Bearer.
function sorteioDoDownload(ctx, req, url, sha256) {
    if (!url.searchParams.has('ticket')) {
        return comum.sorteioPorToken(ctx, req);
    }
    const ticket = url.searchParams.get('ticket');
    const expira = url.searchParams.get('expira');
    // O mesmo vídeo pode, em tese, estar em mais de um sorteio: confere o ticket contra cada um.
    const candidatos = ctx.banco.prepare(
        'SELECT s.* FROM sorteios s JOIN videos v ON v.sorteio_id = s.id WHERE v.sha256 = ? AND v.apagado_em IS NULL AND s.auditoria_apagada_em IS NULL LIMIT 10'
    ).all(sha256);
    for (const s of candidatos) {
        if (tickets.ticketValido(ctx.segredoTickets, sha256, s.compromisso_sha256, ticket, expira, ctx.agora())) {
            return s;
        }
    }
    throw new ErroHttp(403, 'Link de download inválido ou vencido. Gere outro na página de gestão.');
}

function baixarVideo(ctx, req, res, params, url) {
    const sha256 = params[0];
    const s = sorteioDoDownload(ctx, req, url, sha256);
    const v = ctx.banco.prepare('SELECT * FROM videos WHERE sorteio_id = ? AND sha256 = ? AND apagado_em IS NULL').get(s.id, sha256);
    if (!v) {
        throw new ErroHttp(404, 'Vídeo não encontrado (pode ter sido apagado no fim do prazo).');
    }
    const caminho = comum.caminhoVideo(ctx.config, s.compromisso_sha256, sha256, v.extensao);
    let info;
    try {
        info = fs.statSync(caminho);
    } catch (erro) {
        throw new ErroHttp(404, 'Arquivo do vídeo não encontrado.');
    }
    // Sempre como anexo, com o tipo de vídeo fixo e sem "adivinhação" de tipo pelo navegador.
    res.writeHead(200, Object.assign({}, CABECALHOS_API, {
        'Content-Type': comum.CONTEUDO_POR_EXTENSAO[v.extensao],
        'Content-Length': info.size,
        'Content-Disposition': disposicao(v.arquivo),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox"
    }));
    const leitura = fs.createReadStream(caminho);
    leitura.on('error', function () {
        res.destroy();
    });
    leitura.pipe(res);
}

// POST /api/gestao/videos/:sha256/ticket — link de download válido por 5 minutos.
function criarTicket(ctx, req, res, params) {
    const s = comum.sorteioPorToken(ctx, req);
    const sha256 = params[0];
    const v = ctx.banco.prepare('SELECT 1 FROM videos WHERE sorteio_id = ? AND sha256 = ? AND apagado_em IS NULL').get(s.id, sha256);
    if (!v) {
        throw new ErroHttp(404, 'Vídeo não encontrado (pode ter sido apagado no fim do prazo).');
    }
    const t = tickets.gerarTicket(ctx.segredoTickets, sha256, s.compromisso_sha256, ctx.agora());
    responderJson(res, 200, {
        ok: true,
        url: ctx.config.urlPublica + '/api/gestao/videos/' + sha256 + '?ticket=' + t.ticket + '&expira=' + t.expira,
        expira_em: iso(t.expira * 1000)
    });
}

// POST /api/gestao/token — troca o token de gestão. Corpo: {novo_token_sha256}.
async function trocarToken(ctx, req, res) {
    const s = comum.sorteioPorToken(ctx, req);
    const corpo = await lerCorpoJson(req, 4096);
    if (!ehHex64(corpo.novo_token_sha256)) {
        throw new ErroHttp(400, 'novo_token_sha256 inválido (esperado SHA-256 em hexadecimal).');
    }
    transacao(ctx.banco, function () {
        if (ctx.banco.prepare('SELECT 1 FROM sorteios WHERE token_gestao_sha256 = ?').get(corpo.novo_token_sha256)) {
            throw new ErroHttp(409, 'Este token já está em uso. Gere outro.');
        }
        ctx.banco.prepare('UPDATE sorteios SET token_gestao_sha256 = ?, atualizado_em_utc = ? WHERE id = ?').run(corpo.novo_token_sha256, iso(ctx.agora()), s.id);
    });
    registrarLog('info', 'Token de gestão trocado', { compromisso: s.compromisso_sha256.slice(0, 12) });
    responderJson(res, 200, { ok: true });
}

// Pagamento desativado (sem credenciais e sem PAGAMENTO_SIMULADO=1, ou credencial de teste em produção).
function exigirPagamentoDisponivel(ctx) {
    if (ctx.config.modoPagamento === 'indisponivel') {
        throw new ErroHttp(503, 'Pagamento indisponível no momento.');
    }
}

async function criarPagamento(ctx, req, res, params, url) {
    exigirPagamentoDisponivel(ctx);
    const s = comum.sorteioPorToken(ctx, req);
    if (s.pago) {
        throw new ErroHttp(409, 'Este sorteio já está pago.');
    }
    if (!s.guardar_videos) {
        throw new ErroHttp(400, 'Este sorteio não guarda vídeos no servidor; não há o que pagar.');
    }
    if (!s.videos_expiram_em || Date.parse(s.videos_expiram_em) <= ctx.agora()) {
        throw new ErroHttp(410, 'O prazo dos vídeos já terminou; o pagamento não é mais possível.');
    }
    // Já existe pagamento em andamento (ou aprovado) há menos de 30 min: não cria outro (evita cobrança dupla).
    const recente = ctx.banco.prepare(
        "SELECT 1 FROM pagamentos WHERE sorteio_id = ? AND situacao IN ('criando', 'pending', 'in_process', 'authorized', 'approved') AND criado_em_utc > ?"
    ).get(s.id, iso(ctx.agora() - 30 * 60 * 1000));
    if (recente) {
        throw new ErroHttp(409, 'Já existe um pagamento em andamento para este sorteio. Conclua-o ou aguarde 30 minutos para tentar outro meio.');
    }
    const formData = await lerCorpoJson(req, 64 * 1024);
    const resposta = await mp.criarPagamento(ctx, s, formData, req.ipCliente);
    responderJson(res, 200, resposta);
}

/*
 * GET /api/gestao/pagamento[?retorno=1]
 * Só fala com o Mercado Pago (no modo real) quando faz sentido, para não gastar o limite global:
 *   - há pagamento conhecido do sorteio ainda não finalizado -> consulta esse pagamento pelo id;
 *   - ?retorno=1 (a pessoa voltou do pagamento com saldo) -> busca pagamentos pelo compromisso.
 * No máximo uma chamada a cada 15 s por sorteio; fora disso responde com o que está no banco.
 */
async function situacaoPagamento(ctx, req, res, params, url) {
    exigirPagamentoDisponivel(ctx);
    let s = comum.sorteioPorToken(ctx, req);
    if (ctx.config.modoPagamento === 'real') {
        const pendente = ctx.banco.prepare(
            "SELECT * FROM pagamentos WHERE sorteio_id = ? AND simulado = 0 AND situacao IN ('criando', 'pending', 'in_process', 'authorized', 'in_mediation') ORDER BY id DESC LIMIT 1"
        ).get(s.id);
        const retorno = url.searchParams.get('retorno') === '1';
        // Mapa por instância do servidor: id do sorteio -> horário (ms) da última chamada.
        const ultimaBusca = ctx.ultimaBuscaMP || (ctx.ultimaBuscaMP = new Map());
        const agoraMs = Date.now();
        const liberado = !ultimaBusca.has(s.id) || agoraMs - ultimaBusca.get(s.id) >= INTERVALO_BUSCA_MS;
        if ((pendente || retorno) && liberado) {
            ultimaBusca.set(s.id, agoraMs);
            try {
                if (pendente && pendente.mp_pagamento_id) {
                    const pmp = await mp.consultarPagamentoMP(ctx.config, pendente.mp_pagamento_id, { balde: 'consulta', ip: req.ipCliente });
                    if (String(pmp.id) === pendente.mp_pagamento_id) {
                        mp.aplicarPagamentoConsultado(ctx, pmp);
                    }
                } else {
                    await mp.buscarPagamentosDoSorteio(ctx, s, req.ipCliente);
                }
            } catch (erro) {
                registrarLog('aviso', 'Não foi possível consultar o Mercado Pago agora', { sorteio: s.id });
            }
            s = ctx.banco.prepare('SELECT * FROM sorteios WHERE id = ?').get(s.id);
        }
        // Não deixa o mapa crescer sem limite: tira só as entradas mais velhas que o intervalo.
        if (ultimaBusca.size > 1000) {
            for (const [id, quando] of ultimaBusca) {
                if (agoraMs - quando >= INTERVALO_BUSCA_MS) {
                    ultimaBusca.delete(id);
                }
            }
        }
    }
    // Se já está pago, mostra o pagamento aprovado mais recente; senão, o último criado.
    const atual = (s.pago && ctx.banco.prepare("SELECT * FROM pagamentos WHERE sorteio_id = ? AND situacao = 'approved' AND revertido_em IS NULL ORDER BY id DESC LIMIT 1").get(s.id)) || ultimoPagamento(ctx, s.id);
    responderJson(res, 200, {
        ok: true,
        situacao: atual ? atual.situacao : 'nenhum',
        pago: !!s.pago,
        videos_expiram_em: s.videos_expiram_em
    });
}

/*
 * POST /api/gestao/preferencia — cria (ou reaproveita, por até 24 h) a preferência do Mercado Pago
 * para pagar com SALDO no Payment Brick. Só é chamada quando a pessoa vai pagar (ao montar o Brick),
 * para não gastar o limite de chamadas ao Mercado Pago a cada visita à página. Sem corpo.
 * Resposta: {ok, mp_preference_id} (null no modo simulado).
 */
async function criarPreferencia(ctx, req, res) {
    exigirPagamentoDisponivel(ctx);
    const s = comum.sorteioPorToken(ctx, req);
    if (ctx.config.modoPagamento !== 'real') {
        responderJson(res, 200, { ok: true, mp_preference_id: null });
        return;
    }
    if (s.pago) {
        throw new ErroHttp(409, 'Este sorteio já está pago.');
    }
    if (!s.guardar_videos) {
        throw new ErroHttp(400, 'Este sorteio não guarda vídeos no servidor; não há o que pagar.');
    }
    if (!s.videos_expiram_em || Date.parse(s.videos_expiram_em) <= ctx.agora()) {
        throw new ErroHttp(410, 'O prazo dos vídeos já terminou; o pagamento não é mais possível.');
    }
    const id = await mp.obterPreferencia(ctx, s, req.ipCliente);
    if (!id) {
        throw new ErroHttp(502, 'Não foi possível preparar o pagamento com saldo agora. Use Pix ou cartão.');
    }
    responderJson(res, 200, { ok: true, mp_preference_id: id });
}

module.exports = { situacao, baixarVideo, criarTicket, trocarToken, criarPagamento, situacaoPagamento, criarPreferencia };
