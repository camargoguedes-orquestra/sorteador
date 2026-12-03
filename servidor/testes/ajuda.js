/*
 * testes/ajuda.js — utilidades dos testes do servidor (não é um arquivo de teste).
 *
 * - montarSorteio: cria um sorteio auditável completo com o beacon REAL guardado em testes/dados/
 *   (mesmo roteiro de testes/auditoria.test.js), sem internet;
 * - iniciarServidor: sobe a API numa porta livre, com pasta de dados temporária e relógio controlável;
 * - criarMPFalso: servidor HTTP que imita a API do Mercado Pago;
 * - criarSMTPFalso: servidor SMTP mínimo que guarda as mensagens recebidas;
 * - pedir: faz uma requisição e devolve { status, dados, cabecalhos }.
 */
'use strict';

process.env.SORTEADOR_SILENCIOSO = '1'; // menos linhas de log durante os testes

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const A = require('../../site/js/auditoria.js');
const { lerConfig } = require('../config.js');
const { criarApp } = require('../app.js');

// Beacon real do drand quicknet (rodada 34508392, publicada em 2026-12-03T20:09:00Z).
const BEACON = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'testes', 'dados', 'beacon-quicknet-34508392.json'), 'utf8'));
const HORARIO_RODADA = A.horarioDaRodada(BEACON.round);

const sha256 = (dados) => crypto.createHash('sha256').update(dados).digest('hex');

// Token de gestão como o navegador gera: 32 bytes aleatórios em hexadecimal.
function novoToken() {
    const token = crypto.randomBytes(32).toString('hex');
    return { token, hash: sha256(token) };
}

/*
 * Monta um sorteio auditável. "videos" é uma lista de Buffers cujos SHA-256 entram em eventos "video".
 * Devolve funções para obter o pacote em cada fase:
 *   pacoteInicial()  antes da rodada: só o evento "compromisso", sem beacon
 *   pacoteCompleto() depois: beacon, sequência, sorteios, anulação e vídeos
 */
async function montarSorteio(opcoes) {
    opcoes = opcoes || {};
    const manifesto = A.montarManifesto({
        idSorteio: crypto.randomBytes(16).toString('hex'), // id diferente a cada sorteio = compromisso diferente
        criadoEm: '2026-12-03T19:50:00.000Z',
        textos: { titulo: opcoes.titulo || 'Rifa Beneficente', nome: 'Fridas Apaixonadas', subtitulo: 'Natal da APAE' },
        faixasParticipantes: [{ de: 1, ate: 99 }, { de: 101, ate: 300 }],
        digitos: 3,
        premiosNaOrdem: [
            { ref: 'p3', posicao: '3º prêmio', nome: 'Perfume' },
            { ref: 'p2', posicao: '2º prêmio', nome: 'Bolsa de crochê' },
            { ref: 'p1', posicao: '1º prêmio', nome: 'Cesta de Natal' }
        ],
        suplentes: 2,
        repetir: false,
        rodada: BEACON.round
    });
    const c = await A.comprometer(manifesto);
    const sequencia = await A.calcularSequencia(manifesto, c.hash, BEACON.randomness);
    const eventos = [];
    const ev = async (tipo, dados) => eventos.push(await A.novoEvento(eventos, c.hash, tipo, dados));
    await ev('compromisso', { compromisso_sha256: c.hash });
    const nInicial = eventos.length;
    await ev('numero_publico', { rodada: BEACON.round, randomness: BEACON.randomness });
    await ev('sorteio', { ordem_sorteio: 1, indice: 0, numero: sequencia[0] });
    await ev('sorteio', { ordem_sorteio: 2, indice: 1, numero: sequencia[1] });
    await ev('anulacao', { ordem_sorteio: 2, indice: 1, numero: sequencia[1], motivo: 'Bilhete não vendido' });
    await ev('sorteio', { ordem_sorteio: 2, indice: 2, numero: sequencia[2] });
    await ev('sorteio', { ordem_sorteio: 3, indice: 3, numero: sequencia[3] });
    const videos = opcoes.videos || [];
    for (let i = 0; i < videos.length; i++) {
        await ev('video', { indice: i, arquivo: 'premio-' + (i + 1) + '.mp4', bytes: videos[i].length, sha256: sha256(videos[i]) });
    }
    const copia = (x) => JSON.parse(JSON.stringify(x));
    return {
        compromisso: c.hash,
        canonico: c.canonico,
        sequencia,
        eventos,
        pacoteInicial: () => copia(A.montarPacote({ hash: c.hash, canonico: c.canonico, beacon: null, sequencia: null, eventos: eventos.slice(0, nInicial) })),
        pacoteCompleto: () => copia(A.montarPacote({ hash: c.hash, canonico: c.canonico, beacon: { ...BEACON }, sequencia, eventos }))
    };
}

/*
 * Sobe o servidor numa porta livre. "env" sobrepõe as variáveis; "relogio.ms" controla o "agora".
 * Por padrão o relógio fica 9 minutos ANTES da rodada (registro antes da rodada).
 */
async function iniciarServidor(env, relogio) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sorteador-teste-'));
    relogio = relogio || { ms: HORARIO_RODADA - 9 * 60 * 1000 };
    const config = lerConfig(Object.assign({
        DIRETORIO_DADOS: dir,
        URL_PUBLICA: 'https://sorteador.teste',
        PAGAMENTO_SIMULADO: '1',
        LIMITE_ESCRITAS_POR_MINUTO: '100000',
        LIMITE_LEITURAS_POR_MINUTO: '100000',
        LIMITE_WEBHOOK_POR_MINUTO: '100000'
    }, env || {}));
    const app = criarApp(config, { agora: () => relogio.ms });
    await new Promise((resolver) => app.servidor.listen(0, '127.0.0.1', resolver));
    const base = 'http://127.0.0.1:' + app.servidor.address().port;
    return {
        base,
        app,
        ctx: app.ctx,
        dir,
        relogio,
        config,
        fechar: async () => {
            await app.fechar();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

// Requisição com fetch; "json" vira corpo JSON; "token" vira Authorization: Bearer.
async function pedir(base, metodo, caminho, opcoes) {
    opcoes = opcoes || {};
    const cabecalhos = Object.assign({}, opcoes.cabecalhos || {});
    let corpo = opcoes.corpo;
    if (opcoes.json !== undefined) {
        cabecalhos['Content-Type'] = 'application/json';
        corpo = JSON.stringify(opcoes.json);
    }
    if (opcoes.token) {
        cabecalhos.Authorization = 'Bearer ' + opcoes.token;
    }
    const resposta = await fetch(base + caminho, { method: metodo, headers: cabecalhos, body: corpo });
    const texto = await resposta.text();
    let dados = null;
    try {
        dados = JSON.parse(texto);
    } catch (erro) {
        dados = texto;
    }
    return { status: resposta.status, dados, cabecalhos: resposta.headers };
}

// Registra um sorteio (pacote inicial) e devolve { sorteio, token, resposta }.
async function registrarSorteio(srv, opcoes) {
    opcoes = opcoes || {};
    const sorteio = opcoes.sorteio || (await montarSorteio({ videos: opcoes.videos }));
    const t = novoToken();
    const corpo = { pacote: sorteio.pacoteInicial(), token_gestao_sha256: t.hash, guardar_videos: opcoes.guardar_videos !== false };
    if (opcoes.email) {
        corpo.email = opcoes.email;
        corpo.link_gestao = srv.config.urlPublica + '/gestao.html#t=' + t.token;
    }
    const resposta = await pedir(srv.base, 'POST', '/api/sorteios', { json: corpo });
    return { sorteio, token: t.token, tokenHash: t.hash, resposta };
}

// ---------- Mercado Pago falso ----------

/*
 * Imita POST /v1/payments e GET /v1/payments/:id. Os pagamentos ficam em "pagamentos" (Map) e o
 * teste pode mudar a situação/valor de um deles para simular o que o MP devolveria.
 */
async function criarMPFalso() {
    const pagamentos = new Map();
    const recebidos = []; // { metodo, caminho, cabecalhos, corpo }
    const preferencias = []; // corpos recebidos em POST /checkout/preferences
    let proximoId = 1000;
    const servidor = http.createServer((req, res) => {
        let texto = '';
        req.on('data', (p) => (texto += p));
        req.on('end', () => {
            const corpo = texto ? JSON.parse(texto) : null;
            recebidos.push({ metodo: req.method, caminho: req.url, cabecalhos: req.headers, corpo });
            const responder = (situacao, obj) => {
                res.writeHead(situacao, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            if (req.headers.authorization !== 'Bearer ' + TOKEN_MP_FALSO) {
                return responder(401, { message: 'unauthorized' });
            }
            if (req.method === 'POST' && req.url === '/v1/payments') {
                const id = proximoId++;
                const pix = corpo.payment_method_id === 'pix';
                const p = {
                    id,
                    status: pix ? 'pending' : 'approved',
                    status_detail: pix ? 'pending_waiting_transfer' : 'accredited',
                    transaction_amount: corpo.transaction_amount,
                    currency_id: 'BRL',
                    external_reference: corpo.external_reference,
                    payment_method_id: corpo.payment_method_id,
                    live_mode: true
                };
                if (pix) {
                    p.point_of_interaction = { transaction_data: { qr_code: '00020126PIXFALSO' + id, qr_code_base64: 'aW1hZ2Vt', ticket_url: 'https://www.mercadopago.com.br/payments/' + id + '/ticket' } };
                }
                pagamentos.set(String(id), p);
                return responder(201, p);
            }
            if (req.method === 'POST' && req.url === '/checkout/preferences') {
                preferencias.push(corpo);
                const id = '123456-pref-' + preferencias.length;
                return responder(201, { id, init_point: 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=' + id });
            }
            if (req.method === 'GET' && req.url.startsWith('/v1/payments/search?')) {
                const q = new URL(req.url, 'http://x').searchParams;
                const results = [...pagamentos.values()]
                    .filter((p) => p.external_reference === q.get('external_reference'))
                    .sort((a, b) => b.id - a.id);
                return responder(200, { paging: { total: results.length }, results });
            }
            const m = /^\/v1\/payments\/(\d+)$/.exec(req.url);
            if (req.method === 'GET' && m && pagamentos.has(m[1])) {
                return responder(200, pagamentos.get(m[1]));
            }
            responder(404, { message: 'not found' });
        });
    });
    await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
    return {
        url: 'http://127.0.0.1:' + servidor.address().port,
        pagamentos,
        preferencias,
        recebidos,
        // Simula um pagamento feito fora da nossa rota (ex.: saldo Mercado Pago pela preferência).
        pagamentoExterno: (dados) => {
            const id = proximoId++;
            const p = Object.assign({ id, status: 'approved', status_detail: 'accredited', currency_id: 'BRL', payment_method_id: 'account_money', live_mode: true }, dados);
            pagamentos.set(String(id), p);
            return String(id);
        },
        fechar: () => new Promise((r) => { servidor.close(r); servidor.closeAllConnections(); })
    };
}

// Token "de produção" do MP falso (com URL https, um token TEST- desativaria os pagamentos).
const TOKEN_MP_FALSO = 'APP_USR-token-falso';

// Assinatura do webhook como o Mercado Pago calcula. "ts" em segundos (padrão: agora do relógio real).
function assinarWebhook(segredo, dataId, requestId, ts) {
    ts = ts === undefined ? String(Math.floor(Date.now() / 1000)) : String(ts);
    const v1 = crypto.createHmac('sha256', segredo).update('id:' + dataId + ';request-id:' + requestId + ';ts:' + ts + ';').digest('hex');
    return 'ts=' + ts + ',v1=' + v1;
}

// ---------- SMTP falso ----------

// Servidor SMTP mínimo (sem TLS e sem autenticação) que guarda cada mensagem recebida.
async function criarSMTPFalso() {
    const mensagens = []; // { de, para: [], dados }
    const servidor = net.createServer((socket) => {
        let buffer = '';
        let emDados = false;
        let atual = { para: [], dados: '' };
        socket.write('220 smtp-falso pronto\r\n');
        socket.on('data', (pedaco) => {
            buffer += pedaco.toString('utf8');
            let i;
            while ((i = buffer.indexOf('\r\n')) >= 0) {
                const linha = buffer.slice(0, i);
                buffer = buffer.slice(i + 2);
                if (emDados) {
                    if (linha === '.') {
                        emDados = false;
                        mensagens.push(atual);
                        atual = { para: [], dados: '' };
                        socket.write('250 recebido\r\n');
                    } else {
                        atual.dados += (linha.startsWith('..') ? linha.slice(1) : linha) + '\n';
                    }
                    continue;
                }
                const comando = linha.slice(0, 4).toUpperCase();
                if (comando === 'EHLO' || comando === 'HELO') {
                    socket.write('250-smtp-falso\r\n250 8BITMIME\r\n');
                } else if (comando === 'MAIL') {
                    atual.de = linha;
                    socket.write('250 ok\r\n');
                } else if (comando === 'RCPT') {
                    atual.para.push(linha);
                    socket.write('250 ok\r\n');
                } else if (comando === 'DATA') {
                    emDados = true;
                    socket.write('354 continue\r\n');
                } else if (comando === 'QUIT') {
                    socket.end('221 tchau\r\n');
                } else {
                    socket.write('250 ok\r\n');
                }
            }
        });
        socket.on('error', () => {});
    });
    await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
    return {
        porta: servidor.address().port,
        mensagens,
        fechar: () => new Promise((r) => servidor.close(r))
    };
}

/*
 * Conteúdo de "vídeo" para os testes: começa com os bytes mágicos de MP4 ("ftyp" nos bytes 4-8)
 * ou de WebM (EBML 1A45DFA3), que o servidor confere.
 */
function videoFalso(texto, tipo) {
    const cabeca = tipo === 'webm' ? Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]) : Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    return Buffer.concat([cabeca, Buffer.isBuffer(texto) ? texto : Buffer.from(String(texto))]);
}

// Pede um ticket de download e devolve a URL.
async function urlDeDownload(srv, token, sha) {
    const r = await pedir(srv.base, 'POST', '/api/gestao/videos/' + sha + '/ticket', { token });
    if (r.status !== 200) {
        throw new Error('ticket: ' + r.status);
    }
    return srv.base + new URL(r.dados.url).pathname + new URL(r.dados.url).search;
}

module.exports = {
    A,
    TOKEN_MP_FALSO,
    videoFalso,
    urlDeDownload,
    BEACON,
    HORARIO_RODADA,
    sha256,
    novoToken,
    montarSorteio,
    iniciarServidor,
    pedir,
    registrarSorteio,
    criarMPFalso,
    assinarWebhook,
    criarSMTPFalso
};
