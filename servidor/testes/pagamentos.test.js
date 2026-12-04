/*
 * Testes da gestão e do pagamento: modo simulado, Mercado Pago falso e webhook.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { novoToken, iniciarServidor, pedir, registrarSorteio, criarMPFalso, assinarWebhook, TOKEN_MP_FALSO } = require('./ajuda.js');

const DIA = 86400000;
const SEGREDO = 'segredo-do-webhook-de-teste';

test('gestão exige token válido e não mistura sorteios', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv, { email: 'ana@exemplo.com' });
    const r2 = await registrarSorteio(srv);

    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao')).status, 401);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: 'abc' })).status, 401);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: novoToken().token })).status, 401);
    // O hash do token não serve como token.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.tokenHash })).status, 401);
    // Na rota de situação o token NÃO é aceito na query string.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao?t=' + r.token)).status, 401);
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { json: {} })).status, 401);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao/pagamento')).status, 401);

    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.status, 200);
    assert.strictEqual(g.dados.compromisso, r.sorteio.compromisso);
    assert.strictEqual(g.dados.titulo, 'Rifa Beneficente');
    assert.strictEqual(g.dados.grupo, 'Fridas Apaixonadas');
    assert.strictEqual(g.dados.pago, false);
    assert.strictEqual(g.dados.guardar_videos, true);
    assert.strictEqual(g.dados.preco, 19.9);
    assert.strictEqual(g.dados.modo_pagamento, 'simulado');
    assert.strictEqual(g.dados.pagamento, null);
    assert.ok(!JSON.stringify(g.dados).includes(r.token));

    const g2 = await pedir(srv.base, 'GET', '/api/gestao', { token: r2.token });
    assert.strictEqual(g2.dados.compromisso, r2.sorteio.compromisso);
});

test('pagamento simulado aprova na hora e estende o prazo (uma vez); segundo pagamento recusado', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const antes = Date.parse(r.resposta.dados.videos_expiram_em);

    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', transaction_amount: 0.01 } });
    assert.strictEqual(p.status, 200, JSON.stringify(p.dados));
    assert.strictEqual(p.dados.situacao, 'approved');
    assert.strictEqual(p.dados.simulado, true);

    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, true);
    assert.strictEqual(Date.parse(g.dados.videos_expiram_em), antes + 365 * DIA, 'max(agora, prazo) + 365 dias');
    assert.ok(Date.parse(g.dados.auditoria_expira_em) >= Date.parse(g.dados.videos_expiram_em));
    assert.strictEqual(g.dados.pagamento.simulado, true);
    assert.strictEqual(g.dados.pagamento.valor, 19.9, 'valor do servidor, não o do corpo');

    const linha = srv.ctx.banco.prepare('SELECT * FROM pagamentos').get();
    assert.strictEqual(linha.simulado, 1);
    assert.strictEqual(linha.valor_centavos, 1990);

    // Já pago: não cria outro.
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix' } })).status, 409);

    const sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento', { token: r.token });
    assert.deepStrictEqual(sp.dados, { ok: true, situacao: 'approved', pago: true, videos_expiram_em: g.dados.videos_expiram_em });

    // Sorteio sem vídeos no servidor: não há o que pagar.
    const semVideos = await registrarSorteio(srv, { guardar_videos: false });
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: semVideos.token, json: { payment_method_id: 'pix' } })).status, 400);
});

test('pagamento real (MP falso): valor do servidor, Pix com QR, webhook assinado estende uma única vez', async (t) => {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO, MP_PUBLIC_KEY: 'TEST-publica' });
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    const r = await registrarSorteio(srv, { email: 'pagador@exemplo.com' });
    const prazoInicial = Date.parse(r.resposta.dados.videos_expiram_em);

    const saude = await pedir(srv.base, 'GET', '/api/saude');
    assert.strictEqual(saude.dados.modo_pagamento, 'real');

    // O corpo tenta mudar valor, parcelas e referência: o servidor ignora.
    const formData = {
        payment_method_id: 'pix',
        transaction_amount: 0.01,
        installments: 12,
        external_reference: 'ab'.repeat(32),
        notification_url: 'https://golpe.exemplo/x',
        payer: { email: 'pagador@exemplo.com', identification: { type: 'CPF', number: '123.456.789-09' } }
    };
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: formData });
    assert.strictEqual(p.status, 200, JSON.stringify(p.dados));
    assert.strictEqual(p.dados.situacao, 'pending');
    assert.match(p.dados.pix.qr_code, /^00020126PIXFALSO/);
    assert.strictEqual(p.dados.pix.qr_code_base64, 'aW1hZ2Vt');

    const enviado = mp.recebidos.find((x) => x.metodo === 'POST');
    assert.strictEqual(enviado.corpo.transaction_amount, 19.9);
    assert.strictEqual(enviado.corpo.installments, 1);
    assert.strictEqual(enviado.corpo.external_reference, r.sorteio.compromisso);
    assert.strictEqual(enviado.corpo.notification_url, 'https://sorteador.teste/api/pagamentos/notificacao');
    assert.strictEqual(enviado.corpo.payer.identification.number, '12345678909');
    assert.match(enviado.cabecalhos['x-idempotency-key'], /^[0-9a-f-]{36}$/);
    const linha = srv.ctx.banco.prepare('SELECT * FROM pagamentos').get();
    assert.strictEqual(linha.chave_idempotencia, enviado.cabecalhos['x-idempotency-key']);
    assert.strictEqual(linha.simulado, 0);
    const mpId = linha.mp_pagamento_id;

    // A gestão mostra o Pix pendente.
    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pagamento.situacao, 'pending');
    assert.match(g.dados.pagamento.pix.qr_code, /PIXFALSO/);
    assert.strictEqual(g.dados.mp_public_key, 'TEST-publica');

    // Webhook com assinatura inválida para um pagamento NOSSO: só dispara uma reconsulta à API
    // (o MP também avisa na notification_url, nem sempre com assinatura que confere).
    const caminho = '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment';
    const corpoWebhook = { action: 'payment.updated', type: 'payment', data: { id: mpId } };
    const invalido = await pedir(srv.base, 'POST', caminho, {
        json: corpoWebhook,
        cabecalhos: { 'x-signature': assinarWebhook('outro-segredo', mpId, 'req-1', String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': 'req-1' }
    });
    assert.strictEqual(invalido.status, 200);
    // Outro aviso sem assinatura logo em seguida: cedo demais, não consulta (429, o MP reenvia).
    const semAssinatura = await pedir(srv.base, 'POST', caminho, { json: corpoWebhook });
    assert.strictEqual(semAssinatura.status, 429);
    // Formato antigo (?id=&topic=payment) sem assinatura, de um id que NÃO é nosso: 401 e sem consulta.
    const estranho = await pedir(srv.base, 'POST', '/api/pagamentos/notificacao?id=999888777&topic=payment', { json: {} });
    assert.strictEqual(estranho.status, 401);
    assert.strictEqual(mp.recebidos.filter((x) => x.caminho === '/v1/payments/999888777').length, 0);
    // Aviso de outro tipo sem assinatura: 200 e ignorado.
    const ordem = await pedir(srv.base, 'POST', '/api/pagamentos/notificacao?id=5&topic=merchant_order', { json: {} });
    assert.strictEqual(ordem.status, 200);
    assert.strictEqual(ordem.dados.ignorado, true);

    // O Pix foi pago: o MP passa a devolver "approved".
    mp.pagamentos.get(mpId).status = 'approved';
    mp.pagamentos.get(mpId).status_detail = 'accredited';
    const assinado = { 'x-signature': assinarWebhook(SEGREDO, mpId, 'req-2', String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': 'req-2' };
    const valido = await pedir(srv.base, 'POST', caminho, { json: corpoWebhook, cabecalhos: assinado });
    assert.strictEqual(valido.status, 200, JSON.stringify(valido.dados));
    // A mesma notificação de novo (o MP reenvia): não estende em dobro.
    const repetida = await pedir(srv.base, 'POST', caminho, { json: corpoWebhook, cabecalhos: assinado });
    assert.strictEqual(repetida.status, 200);

    const consultas = mp.recebidos.filter((x) => x.metodo === 'GET' && x.caminho === '/v1/payments/' + mpId);
    assert.strictEqual(consultas.length, 3, 'a reconsulta sem assinatura e cada notificação válida consultam a API do MP');

    const depois = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(depois.dados.pago, true);
    assert.strictEqual(Date.parse(depois.dados.videos_expiram_em), prazoInicial + 365 * DIA, 'estendido uma única vez');
    const sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento', { token: r.token });
    assert.strictEqual(sp.dados.situacao, 'approved');

    // E-mail de pagamento aprovado (um só).
    await srv.ctx.correio.aguardar();
    const tipos = srv.ctx.banco.prepare('SELECT tipo FROM emails_enviados ORDER BY id').all().map((e) => e.tipo);
    assert.deepStrictEqual(tipos, ['registro', 'pagamento_aprovado']);

    // Notificação de tipo diferente: 200 e ignorada.
    const outroTipo = await pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=1&type=merchant_order', {
        json: {},
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, '1', 'req-3', String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': 'req-3' }
    });
    assert.strictEqual(outroTipo.status, 200);
    assert.strictEqual(outroTipo.dados.ignorado, true);
});

test('webhook: approved com valor menor que o preço NÃO estende; GET /gestao/pagamento consulta o MP', async (t) => {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO });
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    const r = await registrarSorteio(srv);
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p.status, 200);
    const mpId = srv.ctx.banco.prepare('SELECT mp_pagamento_id FROM pagamentos').get().mp_pagamento_id;

    // Alguém conseguiu um pagamento aprovado de R$ 0,01 com a mesma referência: não vale.
    Object.assign(mp.pagamentos.get(mpId), { status: 'approved', transaction_amount: 0.01 });
    const caminho = '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment';
    const w = await pedir(srv.base, 'POST', caminho, {
        json: { type: 'payment', data: { id: mpId } },
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, mpId, 'req-9', String(Math.floor(srv.relogio.ms / 1000))), 'x-request-id': 'req-9' }
    });
    assert.strictEqual(w.status, 200);
    let g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, false);
    assert.strictEqual(g.dados.videos_expiram_em, r.resposta.dados.videos_expiram_em);

    // Outro pagamento, que fica aprovado com o valor certo: a consulta da página de gestão libera.
    srv.ctx.banco.prepare("UPDATE pagamentos SET situacao = 'rejected'").run();
    const p2 = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p2.status, 200);
    const mpId2 = srv.ctx.banco.prepare('SELECT mp_pagamento_id FROM pagamentos ORDER BY id DESC').get().mp_pagamento_id;
    mp.pagamentos.get(mpId2).status = 'approved';
    const sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento', { token: r.token });
    assert.strictEqual(sp.dados.situacao, 'approved');
    assert.strictEqual(sp.dados.pago, true);
    g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(Date.parse(g.dados.videos_expiram_em), Date.parse(r.resposta.dados.videos_expiram_em) + 365 * DIA);
});

test('cartão aprovado na criação estende o prazo; dados inválidos do Brick são recusados', async (t) => {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO });
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    const r = await registrarSorteio(srv);
    const ruins = [
        { payment_method_id: '<script>' },
        { payment_method_id: 'visa', token: 'x' },
        { payment_method_id: 'visa', token: 'abcdef0123456789', issuer_id: 'abc' },
        { payment_method_id: 'pix', payer: { email: 'não-é-email' } }
    ];
    for (const corpo of ruins) {
        assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: corpo })).status, 400, JSON.stringify(corpo));
    }
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', {
        token: r.token,
        json: { payment_method_id: 'visa', token: 'abcdef0123456789', issuer_id: '25', installments: 6, payer: { email: 'x@exemplo.com' } }
    });
    assert.strictEqual(p.status, 200, JSON.stringify(p.dados));
    assert.strictEqual(p.dados.situacao, 'approved');
    const enviado = mp.recebidos.filter((x) => x.metodo === 'POST').pop();
    assert.strictEqual(enviado.corpo.installments, 1);
    assert.strictEqual(enviado.corpo.issuer_id, 25);
    const g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, true);
});

test('webhook assinado de pagamento inexistente (ex.: "Simular notificação" do painel) responde 200 e ignora', async (t) => {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO, MP_PUBLIC_KEY: 'TEST-publica' });
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    // O MP falso responde 404 para um id que ele não conhece.
    const id = '999999999';
    const ts = String(Math.floor(srv.relogio.ms / 1000));
    const r = await pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=' + id + '&type=payment', {
        json: { action: 'payment.updated', type: 'payment', data: { id } },
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, id, 'req-sim', ts), 'x-request-id': 'req-sim' }
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.dados.ignorado, true);
    // Nada foi gravado como pagamento.
    assert.strictEqual(srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM pagamentos').get().n, 0);
});
