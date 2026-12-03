/*
 * Testes dos pontos de integração com o site e do pagamento com saldo Mercado Pago (preferência).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sha256, montarSorteio, iniciarServidor, pedir, registrarSorteio, criarMPFalso, assinarWebhook, TOKEN_MP_FALSO, videoFalso, urlDeDownload } = require('./ajuda.js');

const DIA = 86400000;
const SEGREDO = 'segredo-integracao';
const ENV_REAL = (mp) => ({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO, MP_PUBLIC_KEY: 'TEST-publica' });

// Sobe um MP falso + servidor no modo real e fecha os dois no fim do teste.
async function modoReal(t, env) {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor(Object.assign(ENV_REAL(mp), env || {}));
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    return { mp, srv };
}

function notificar(srv, mpId, requestId) {
    return pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment', {
        json: { action: 'payment.created', type: 'payment', data: { id: mpId } },
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, mpId, requestId, String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': requestId }
    });
}

// ---------- 1. preferência (saldo Mercado Pago) ----------

test('preferência: criada só em POST /api/gestao/preferencia (não no GET), reutilizada, recriada após 24 h', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv);
    const criar = (token) => pedir(srv.base, 'POST', '/api/gestao/preferencia', { token });

    // Abrir a página (GET) não chama o Mercado Pago.
    const g0 = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g0.dados.mp_preference_id, null);
    assert.strictEqual(mp.preferencias.length, 0);

    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/preferencia')).status, 401);
    const p1 = await criar(r.token);
    assert.strictEqual(p1.status, 200);
    assert.deepStrictEqual(p1.dados, { ok: true, mp_preference_id: '123456-pref-1' });
    assert.strictEqual(mp.preferencias.length, 1);
    const corpo = mp.preferencias[0];
    assert.deepStrictEqual(corpo.items, [{ title: 'Guarda dos vídeos do sorteio por 365 dias', quantity: 1, unit_price: 19.9, currency_id: 'BRL' }]);
    assert.strictEqual(corpo.external_reference, r.sorteio.compromisso);
    assert.strictEqual(corpo.notification_url, 'https://sorteador.teste/api/pagamentos/notificacao');
    const retorno = 'https://sorteador.teste/gestao.html?retorno=1';
    assert.deepStrictEqual(corpo.back_urls, { success: retorno, pending: retorno, failure: retorno });
    assert.strictEqual(corpo.auto_return, 'approved');
    assert.strictEqual(corpo.payment_methods.installments, 1);
    // O GET passa a mostrar a preferência que ainda vale.
    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.mp_preference_id, '123456-pref-1');
    assert.strictEqual(g.dados.dias_videos_pagos, 365);

    // Reutiliza dentro de 24 h; recria depois.
    srv.relogio.ms += 23 * 3600000;
    assert.strictEqual((await criar(r.token)).dados.mp_preference_id, '123456-pref-1');
    assert.strictEqual(mp.preferencias.length, 1);
    srv.relogio.ms += 2 * 3600000;
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).dados.mp_preference_id, null, 'vencida');
    assert.strictEqual((await criar(r.token)).dados.mp_preference_id, '123456-pref-2');

    // Não cabe: sem vídeos (400), prazo vencido (410).
    const sem = await registrarSorteio(srv, { guardar_videos: false });
    assert.strictEqual((await criar(sem.token)).status, 400);
    srv.relogio.ms += 6 * DIA;
    assert.strictEqual((await criar(r.token)).status, 410);
    assert.strictEqual(mp.preferencias.length, 2);
});

test('preferência: null no modo simulado e depois de pago', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.mp_preference_id, null);
    assert.strictEqual(g.dados.dias_videos_pagos, 365);

    const { mp, srv: real } = await modoReal(t);
    const r2 = await registrarSorteio(real);
    real.ctx.banco.prepare('UPDATE sorteios SET pago = 1').run();
    assert.strictEqual((await pedir(real.base, 'GET', '/api/gestao', { token: r2.token })).dados.mp_preference_id, null);
    assert.strictEqual((await pedir(real.base, 'POST', '/api/gestao/preferencia', { token: r2.token })).status, 409);
    // Modo simulado: a rota responde null.
    assert.deepStrictEqual((await pedir(srv.base, 'POST', '/api/gestao/preferencia', { token: r.token })).dados, { ok: true, mp_preference_id: null });
    assert.strictEqual(mp.preferencias.length, 0);
});

test('saldo Mercado Pago pelo webhook: pagamento não criado por nós é gravado e libera (uma vez)', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv);
    const prazo = Date.parse(r.resposta.dados.videos_expiram_em);
    const mpId = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });

    assert.strictEqual((await notificar(srv, mpId, 'saldo-1')).status, 200);
    assert.strictEqual((await notificar(srv, mpId, 'saldo-2')).status, 200);
    const linha = srv.ctx.banco.prepare('SELECT * FROM pagamentos').get();
    assert.strictEqual(linha.mp_pagamento_id, mpId);
    assert.strictEqual(linha.metodo, 'account_money');
    assert.strictEqual(linha.situacao, 'approved');
    assert.strictEqual(linha.valor_centavos, 1990);
    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, true);
    assert.strictEqual(Date.parse(g.dados.videos_expiram_em), prazo + 365 * DIA);
    assert.strictEqual(g.dados.pagamento.situacao, 'approved');
    assert.strictEqual(g.dados.pagamento.detalhe, 'accredited');

    // Pagamento externo com referência de um sorteio que não existe: 200 e ignorado.
    const outro = mp.pagamentoExterno({ external_reference: 'ef'.repeat(32), transaction_amount: 19.9 });
    const w = await notificar(srv, outro, 'saldo-3');
    assert.strictEqual(w.status, 200);
    assert.strictEqual(w.dados.ignorado, true);
});

test('saldo Mercado Pago pela busca: só com ?retorno=1 ou pagamento não finalizado, no máximo 1 a cada 15 s', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv);
    const prazo = Date.parse(r.resposta.dados.videos_expiram_em);
    const chamadasMP = () => mp.recebidos.filter((x) => x.metodo === 'GET').length;

    // Sem pagamento conhecido e sem ?retorno=1: não chama o Mercado Pago.
    let sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento', { token: r.token });
    assert.deepStrictEqual(sp.dados, { ok: true, situacao: 'nenhum', pago: false, videos_expiram_em: r.resposta.dados.videos_expiram_em });
    assert.strictEqual(chamadasMP(), 0);

    // Voltou do saldo (?retorno=1): busca pelo compromisso.
    sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token });
    assert.ok(mp.recebidos.some((x) => x.caminho === '/v1/payments/search?external_reference=' + r.sorteio.compromisso + '&sort=date_created&criteria=desc'));
    // Logo em seguida (menos de 15 s): não chama de novo.
    const antes = chamadasMP();
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token });
    assert.strictEqual(chamadasMP(), antes);

    // Um aprovado de valor menor não libera.
    mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 1 });
    srv.ctx.ultimaBuscaMP.clear(); // pula o intervalo mínimo entre buscas
    sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token });
    assert.strictEqual(sp.dados.pago, false);

    // O aprovado com o valor certo libera.
    mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });
    srv.ctx.ultimaBuscaMP.clear();
    sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token });
    assert.strictEqual(sp.dados.pago, true);
    assert.strictEqual(sp.dados.situacao, 'approved');
    assert.strictEqual(Date.parse(sp.dados.videos_expiram_em), prazo + 365 * DIA);
});

// ---------- 2. Pix pendente e situação na gestão ----------

test('GET /api/gestao: pix só enquanto pendente; situacao e detalhe do Mercado Pago', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv);
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p.status, 200);
    let g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pagamento.situacao, 'pending');
    assert.strictEqual(g.dados.pagamento.detalhe, 'pending_waiting_transfer');
    assert.deepStrictEqual(Object.keys(g.dados.pagamento.pix).sort(), ['qr_code', 'qr_code_base64', 'ticket_url']);
    assert.match(g.dados.pagamento.pix.ticket_url, /^https:\/\//);

    // O Pix expirou (cancelled): a gestão não mostra mais o QR.
    const mpId = srv.ctx.banco.prepare('SELECT mp_pagamento_id FROM pagamentos').get().mp_pagamento_id;
    Object.assign(mp.pagamentos.get(mpId), { status: 'cancelled', status_detail: 'expired' });
    assert.strictEqual((await notificar(srv, mpId, 'pix-cancelado')).status, 200);
    g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pagamento.situacao, 'cancelled');
    assert.strictEqual(g.dados.pagamento.detalhe, 'expired');
    assert.strictEqual(g.dados.pagamento.pix, undefined);
    assert.strictEqual(g.dados.pago, false);
});

// ---------- 3. pontos de integração com o site ----------

test('(a) token_gestao_sha256 = SHA-256 do TEXTO hexadecimal do token, como o site calcula', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const sorteio = await montarSorteio();
    // Como o navegador faz: 32 bytes aleatórios -> hex (64 caracteres) -> SHA-256 do texto (UTF-8).
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const resumo = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const hash = Array.from(new Uint8Array(resumo), (b) => b.toString(16).padStart(2, '0')).join('');
    assert.strictEqual(hash, sha256(token));
    const r = await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: sorteio.pacoteInicial(), token_gestao_sha256: hash, guardar_videos: true } });
    assert.strictEqual(r.status, 201);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token })).status, 200);
    // Token em maiúsculas não é o mesmo texto: recusado.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: token.toUpperCase() })).status, 401);
});

test('(b) depois de um POST 200 (já existia), o PUT com o pacote completo repete os eventos gravados e só acrescenta os novos', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    // O site perdeu a resposta e registra de novo: 200.
    const de_novo = await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: r.sorteio.pacoteInicial(), token_gestao_sha256: r.tokenHash, guardar_videos: true } });
    assert.strictEqual(de_novo.status, 200);
    // Envia o pacote completo (repete o evento "compromisso" já gravado).
    const caminho = '/api/sorteios/' + r.sorteio.compromisso;
    const put = await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.dados.eventos, r.sorteio.eventos.length);
    // E de novo (nada novo): 200, sem duplicar.
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token })).status, 200);
    assert.strictEqual(srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM eventos').get().n, r.sorteio.eventos.length);
    // Um POST 200 depois do PUT também continua 200.
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: r.sorteio.pacoteInicial(), token_gestao_sha256: r.tokenHash, guardar_videos: true } })).status, 200);
});

test('(c) X-Arquivo com encodeURIComponent é decodificado e higienizado', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const video = videoFalso('vídeo do prêmio', 'webm');
    const outro = videoFalso('outro vídeo', 'webm');
    const r = await registrarSorteio(srv, { videos: [video, outro] });
    await pedir(srv.base, 'PUT', '/api/sorteios/' + r.sorteio.compromisso, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    const enviar = (buf, nome) =>
        fetch(srv.base + '/api/sorteios/' + r.sorteio.compromisso + '/videos/' + sha256(buf), {
            method: 'PUT',
            headers: { Authorization: 'Bearer ' + r.token, 'Content-Type': 'video/webm', 'X-Arquivo': encodeURIComponent(nome) },
            body: buf
        });
    assert.strictEqual((await enviar(video, '1º prêmio — Cesta de Natal.webm')).status, 201);
    assert.strictEqual((await enviar(outro, '../../etc/passwd')).status, 201);
    const p = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.deepStrictEqual(p.dados.videos.map((v) => v.arquivo), ['1º prêmio _ Cesta de Natal.webm', 'passwd.webm']);
    // Download com o nome em UTF-8 no Content-Disposition.
    const d = await fetch(await urlDeDownload(srv, r.token, sha256(video)));
    assert.strictEqual(d.headers.get('content-type'), 'video/webm');
    assert.ok(d.headers.get('content-disposition').includes("filename*=UTF-8''" + encodeURIComponent('1º prêmio _ Cesta de Natal.webm')));
    await d.arrayBuffer();
});

test('(d) botão simulado do site: aprova no modo simulado, 400 no modo real (sem chamar o MP)', async (t) => {
    const corpo = { payment_method_id: 'simulado', simulado: true };
    const sim = await iniciarServidor();
    t.after(() => sim.fechar());
    const r = await registrarSorteio(sim);
    const ok = await pedir(sim.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: corpo });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.dados.situacao, 'approved');
    assert.strictEqual(ok.dados.simulado, true);

    const { mp, srv } = await modoReal(t);
    const r2 = await registrarSorteio(srv);
    for (const c of [corpo, { payment_method_id: 'simulado' }, { payment_method_id: 'pix', simulado: true }]) {
        const recusa = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r2.token, json: c });
        assert.strictEqual(recusa.status, 400, JSON.stringify(c));
    }
    assert.strictEqual(mp.recebidos.filter((x) => x.metodo === 'POST' && x.caminho === '/v1/payments').length, 0);
    assert.strictEqual(srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM pagamentos').get().n, 0);
});
