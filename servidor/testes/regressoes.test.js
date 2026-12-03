/*
 * Testes das regressões apontadas na reverificação de segurança (N1 a N4 e cota de e-mail).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sha256, iniciarServidor, pedir, registrarSorteio, criarMPFalso, assinarWebhook, TOKEN_MP_FALSO, videoFalso, montarSorteio, novoToken } = require('./ajuda.js');
const mpModulo = require('../mercadopago.js');

const DIA = 86400000;
const SEGREDO = 'segredo-regressoes';

async function modoReal(t, env) {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor(Object.assign({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO }, env || {}));
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    return { mp, srv };
}

function notificar(srv, mpId, requestId) {
    return pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment', {
        json: { type: 'payment', data: { id: mpId } },
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, mpId, requestId, String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': requestId }
    });
}

// ---------- N1: estornos em qualquer ordem voltam ao prazo grátis ----------

for (const ordem of [['A', 'B'], ['B', 'A']]) {
    test('N1. dois pagamentos aprovados e estornos na ordem ' + ordem.join(' depois ') + ': volta ao prazo grátis', async (t) => {
        const { mp, srv } = await modoReal(t);
        const r = await registrarSorteio(srv);
        const gratis = r.resposta.dados.videos_expiram_em;
        const auditoria = r.resposta.dados.auditoria_expira_em;
        const ids = {};
        ids.A = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });
        await notificar(srv, ids.A, 'a');
        srv.relogio.ms += 60000;
        ids.B = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });
        await notificar(srv, ids.B, 'b');
        const g = async () => (await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).dados;
        // O cliente pagou duas vezes: os dois pagamentos contam.
        assert.strictEqual(Date.parse((await g()).videos_expiram_em), Date.parse(gratis) + 2 * 365 * DIA);

        mp.pagamentos.get(ids[ordem[0]]).status = 'refunded';
        await notificar(srv, ids[ordem[0]], 'e1');
        let d = await g();
        assert.strictEqual(d.pago, true);
        assert.strictEqual(Date.parse(d.videos_expiram_em), Date.parse(gratis) + 365 * DIA, 'sobra um pagamento');

        mp.pagamentos.get(ids[ordem[1]]).status = 'charged_back';
        await notificar(srv, ids[ordem[1]], 'e2');
        d = await g();
        assert.strictEqual(d.pago, false);
        assert.strictEqual(d.videos_expiram_em, gratis, 'de volta ao prazo grátis');
        assert.strictEqual(d.auditoria_expira_em, auditoria);
    });
}

test('N1/N5. pagamento antigo sem as colunas novas: o estorno recalcula e nunca deixa o prazo vazio', async (t) => {
    const { srv } = await modoReal(t);
    const r = await registrarSorteio(srv);
    const banco = srv.ctx.banco;
    const s = banco.prepare('SELECT * FROM sorteios').get();
    // Simula dados de uma versão anterior: sem prazo grátis/auditoria original e sem videos_antes.
    banco.prepare("UPDATE sorteios SET videos_expiram_gratis = NULL, auditoria_original = NULL, pago = 1, videos_expiram_em = '2027-12-08T00:00:00.000Z'").run();
    const p = banco.prepare(
        "INSERT INTO pagamentos (sorteio_id, mp_pagamento_id, chave_idempotencia, valor_centavos, situacao, criado_em_utc, atualizado_em_utc, prazo_estendido_em) VALUES (?, '77', 'k77', 1990, 'approved', ?, ?, ?)"
    ).run(s.id, s.registrado_em_utc, s.registrado_em_utc, s.registrado_em_utc);
    assert.ok(mpModulo.reverterAprovacao(srv.ctx, Number(p.lastInsertRowid)));
    const depois = banco.prepare('SELECT * FROM sorteios').get();
    assert.strictEqual(depois.pago, 0);
    assert.strictEqual(depois.videos_expiram_em, r.resposta.dados.videos_expiram_em, 'registrado_em + DIAS_VIDEOS_GRATIS');
    assert.ok(depois.videos_expiram_em);
});

// ---------- N2: DoS no limite global do Mercado Pago ----------

test('N2. baldes separados: consultas esgotadas não bloqueiam criar pagamento nem o webhook', async (t) => {
    const { mp, srv } = await modoReal(t, { LIMITE_MP_CONSULTAS_POR_MINUTO: '1' });
    const a = await registrarSorteio(srv);
    const b = await registrarSorteio(srv);
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: a.token });
    const antes = mp.recebidos.length;
    // Consulta de outro sorteio: o balde de consultas acabou (sem chamada; resposta com o que há no banco).
    const sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: b.token });
    assert.strictEqual(sp.status, 200);
    assert.strictEqual(mp.recebidos.length, antes);
    // Criar pagamento e processar webhook continuam funcionando.
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: b.token, json: { payment_method_id: 'visa', token: 'abcdef0123456789', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p.status, 200);
    const id = mp.pagamentoExterno({ external_reference: a.sorteio.compromisso, transaction_amount: 19.9 });
    assert.strictEqual((await notificar(srv, id, 'w')).status, 200);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: a.token })).dados.pago, true);
});

test('N2. limite de chamadas ao Mercado Pago por IP', async (t) => {
    const { mp, srv } = await modoReal(t, { LIMITE_MP_POR_IP_POR_MINUTO: '2' });
    const ip = { 'X-Forwarded-For': '10.1.1.1' };
    const sorteios = [];
    for (let i = 0; i < 3; i++) {
        sorteios.push(await registrarSorteio(srv));
    }
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: sorteios[0].token, cabecalhos: ip });
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: sorteios[1].token, cabecalhos: ip });
    const antes = mp.recebidos.length;
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: sorteios[2].token, cabecalhos: ip });
    assert.strictEqual(mp.recebidos.length, antes, 'terceira chamada do mesmo IP não chega ao MP');
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: sorteios[2].token, cabecalhos: ip, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p.status, 429);
    // Outro IP continua liberado.
    const outro = await pedir(srv.base, 'POST', '/api/gestao/preferencia', { token: sorteios[2].token, cabecalhos: { 'X-Forwarded-For': '10.2.2.2' } });
    assert.strictEqual(outro.status, 200);
});

// ---------- N3: Content-Type exato ----------

test('N3. Content-Type exato: application/json (com charset no máximo) e video/mp4|video/webm sem parâmetros', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const s = await montarSorteio({ videos: [videoFalso('v')] });
    const tk = novoToken();
    const corpo = JSON.stringify({ pacote: s.pacoteInicial(), token_gestao_sha256: tk.hash, guardar_videos: true });
    const enviar = (tipo) => pedir(srv.base, 'POST', '/api/sorteios', { corpo, cabecalhos: { 'Content-Type': tipo } });
    for (const tipo of ['text/plain', 'application/json; x=1', 'application/json-patch', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=a']) {
        assert.strictEqual((await enviar(tipo)).status, 415, tipo);
    }
    assert.strictEqual((await enviar('application/json; charset=UTF-8')).status, 201);

    await pedir(srv.base, 'PUT', '/api/sorteios/' + s.compromisso, { json: { pacote: s.pacoteCompleto() }, token: tk.token });
    const video = videoFalso('v');
    const put = (tipo) => fetch(srv.base + '/api/sorteios/' + s.compromisso + '/videos/' + sha256(video), {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + tk.token, 'Content-Type': tipo },
        body: video
    });
    assert.strictEqual((await put('video/mp4; codecs=avc1')).status, 415);
    assert.strictEqual((await put('text/plain')).status, 415);
    assert.strictEqual((await put('video/mp4')).status, 201);
});

// ---------- e-mail: cota reservada ----------

test('e-mail: registros usam no máximo 70% de MAX_EMAILS_DIA', async (t) => {
    const srv = await iniciarServidor({ MAX_EMAILS_DIA: '10' });
    t.after(() => srv.fechar());
    for (let i = 0; i < 9; i++) {
        await registrarSorteio(srv, { email: 'p' + i + '@exemplo.com' });
    }
    await srv.ctx.correio.aguardar();
    const n = (sit) => srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM emails_enviados WHERE situacao = ?').get(sit).n;
    assert.strictEqual(n('so_registrado'), 7);
    assert.strictEqual(n('limitado'), 2);
});
