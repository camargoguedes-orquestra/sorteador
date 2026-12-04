/*
 * Testes que reproduzem os ataques da revisão de segurança (cada um falhava antes da correção).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
    A, BEACON, sha256, novoToken, montarSorteio, iniciarServidor, pedir, registrarSorteio,
    criarMPFalso, assinarWebhook, criarSMTPFalso, TOKEN_MP_FALSO, videoFalso, urlDeDownload
} = require('./ajuda.js');
const { executarLimpeza } = require('../limpeza.js');

const DIA = 86400000;
const SEGREDO = 'segredo-ataques';
const agoraTs = (srv) => String(Math.floor(srv.relogio.ms / 1000));

async function modoReal(t, env) {
    const mp = await criarMPFalso();
    const srv = await iniciarServidor(Object.assign({ MP_ACCESS_TOKEN: TOKEN_MP_FALSO, MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO }, env || {}));
    t.after(async () => {
        await srv.fechar();
        await mp.fechar();
    });
    return { mp, srv };
}

function notificar(srv, mpId, requestId, ts) {
    return pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment', {
        json: { type: 'payment', data: { id: mpId } },
        cabecalhos: { 'x-signature': assinarWebhook(SEGREDO, mpId, requestId, ts || agoraTs(srv)), 'x-request-id': requestId }
    });
}

// Pacote com o manifesto alterado por "mudar" (hash refeito, beacon real, rodada já passada).
async function pacoteForjado(mudar) {
    const s = await montarSorteio();
    const m = JSON.parse(s.canonico);
    mudar(m);
    const c = await A.comprometer(m);
    return A.montarPacote({ hash: c.hash, canonico: c.canonico, beacon: { ...BEACON }, sequencia: [1, 2], eventos: [] });
}

// Envio binário de vídeo com http.request; "pausaMs" divide o corpo em duas metades com uma pausa.
function enviarVideo(srv, compromisso, token, corpo, opcoes) {
    opcoes = opcoes || {};
    return new Promise((resolver, rejeitar) => {
        const u = new URL(srv.base);
        const req = http.request({
            hostname: u.hostname, port: u.port, method: 'PUT',
            path: '/api/sorteios/' + compromisso + '/videos/' + (opcoes.sha || sha256(corpo)),
            headers: Object.assign({ Authorization: 'Bearer ' + token, 'Content-Type': opcoes.tipo || 'video/mp4', 'Content-Length': corpo.length }, opcoes.cabecalhos || {})
        }, (res) => {
            let texto = '';
            res.on('data', (p) => (texto += p));
            res.on('end', () => resolver({ status: res.statusCode, dados: JSON.parse(texto) }));
        });
        req.on('error', (e) => (['EPIPE', 'ECONNRESET'].includes(e.code) ? null : rejeitar(e)));
        if (opcoes.pausaMs) {
            const meio = Math.floor(corpo.length / 2);
            req.write(corpo.subarray(0, meio));
            setTimeout(() => req.end(corpo.subarray(meio)), opcoes.pausaMs);
        } else {
            req.end(corpo);
        }
    });
}

// Registra um sorteio com eventos "video" para os conteúdos dados e envia o pacote completo.
async function sorteioComVideos(srv, videos, opcoes) {
    const r = await registrarSorteio(srv, Object.assign({ videos }, opcoes || {}));
    const put = await pedir(srv.base, 'PUT', '/api/sorteios/' + r.sorteio.compromisso, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(put.status, 200);
    return r;
}

// ---------- CRÍTICO 1: DoS por memória com manifesto forjado ----------

test('1. manifesto com faixas invertidas (OOM) e outros limites é recusado rápido, antes de calcular', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const enviar = async (pacote) => (await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote, token_gestao_sha256: novoToken().hash, guardar_videos: false } })).status;

    const inicio = Date.now();
    assert.strictEqual(await enviar(await pacoteForjado((m) => {
        m.numeros.faixas_participantes = [{ de: 0, ate: 300000000 }, { de: 0, ate: -300000000 }];
        m.numeros.total = 2;
    })), 400);
    assert.ok(Date.now() - inicio < 3000, 'recusado sem alocar memória');

    const casos = {
        'faixas sobrepostas': (m) => { m.numeros.faixas_participantes = [{ de: 1, ate: 10 }, { de: 5, ate: 20 }]; m.numeros.total = 26; },
        'faixas fora de ordem': (m) => { m.numeros.faixas_participantes = [{ de: 50, ate: 60 }, { de: 1, ate: 10 }]; m.numeros.total = 21; },
        'número acima de 1e9': (m) => { m.numeros.faixas_participantes = [{ de: 1e9, ate: 1e9 + 1 }]; m.numeros.total = 2; m.numeros.digitos = 10; },
        'total que não confere': (m) => { m.numeros.total = 2; },
        'números demais': (m) => { m.numeros.faixas_participantes = [{ de: 1, ate: 100001 }]; m.numeros.total = 100001; m.numeros.digitos = 6; },
        'dígitos de menos': (m) => { m.numeros.digitos = 2; },
        'faixas demais': (m) => { m.numeros.faixas_participantes = Array.from({ length: 1001 }, (_, i) => ({ de: i * 2, ate: i * 2 })); m.numeros.total = 1001; m.numeros.digitos = 4; },
        '101 prêmios': (m) => { m.premios = Array.from({ length: 101 }, (_, i) => ({ ordem_sorteio: i + 1, posicao: 'p', nome: 'n', ref: 'r' })); },
        '51 suplentes': (m) => { m.suplentes = 51; },
        'suplentes absurdos com reposição': (m) => { m.modo_selecao = 'com_reposicao'; m.suplentes = 1e9; },
        'título com 201 caracteres': (m) => { m.textos.titulo = 'x'.repeat(201); },
        'nome de prêmio com 201 caracteres': (m) => { m.premios[0].nome = 'x'.repeat(201); }
    };
    for (const [nome, mudar] of Object.entries(casos)) {
        assert.strictEqual(await enviar(await pacoteForjado(mudar)), 400, nome);
    }

    // Eventos: mais de 2000, ou motivo com mais de 500 caracteres.
    const s = await montarSorteio();
    const muitos = s.pacoteInicial();
    muitos.eventos = Array.from({ length: 2001 }, () => muitos.eventos[0]);
    assert.strictEqual(await enviar(muitos), 400, 'eventos demais');
    const comMotivo = s.pacoteCompleto();
    const ev = await A.novoEvento([], comMotivo.compromisso_sha256, 'nota', { motivo: 'x'.repeat(501) });
    comMotivo.eventos = [ev];
    assert.strictEqual(await enviar(comMotivo), 400, 'motivo longo demais');
    // O servidor continua de pé.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/saude')).status, 200);
});

// ---------- ALTO 2: hospedagem de arquivo arbitrário e cotas ----------

test('2. upload: conteúdo que não é MP4/WebM é recusado; nome forçado .mp4/.webm; download seguro', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const html = Buffer.from('<html><script>alert(document.cookie)</script></html>'.repeat(5));
    const mp4 = videoFalso('vídeo de verdade');
    const r = await sorteioComVideos(srv, [html, mp4]);

    const recusa = await enviarVideo(srv, r.sorteio.compromisso, r.token, html, { tipo: 'video/mp4' });
    assert.strictEqual(recusa.status, 415);
    assert.ok(!fs.readdirSync(path.join(srv.dir, 'videos', r.sorteio.compromisso)).some((n) => !n.startsWith('.')));

    // MP4 declarado como webm: vale o tipo DETECTADO; a extensão do nome recebido é descartada.
    const ok = await enviarVideo(srv, r.sorteio.compromisso, r.token, mp4, { tipo: 'video/webm', cabecalhos: { 'X-Arquivo': encodeURIComponent('pagina.html') } });
    assert.strictEqual(ok.status, 201);
    const pub = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.strictEqual(pub.dados.videos[0].arquivo, 'pagina.mp4');
    assert.ok(fs.existsSync(path.join(srv.dir, 'videos', r.sorteio.compromisso, sha256(mp4) + '.mp4')));

    const d = await fetch(await urlDeDownload(srv, r.token, sha256(mp4)));
    assert.strictEqual(d.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(d.headers.get('x-content-type-options'), 'nosniff');
    assert.match(d.headers.get('content-disposition'), /^attachment;/);
    await d.arrayBuffer();
});

test('2. cotas: total do servidor (507) e por IP por dia (429)', async (t) => {
    const grande = videoFalso(Buffer.alloc(1100 * 1024, 1)); // ~1,07 MB
    const srv = await iniciarServidor({ MAX_MB_VIDEO: '5', MAX_GB_TOTAL: '0.001' }); // ~1,05 MB no servidor
    t.after(() => srv.fechar());
    const r = await sorteioComVideos(srv, [grande]);
    assert.strictEqual((await enviarVideo(srv, r.sorteio.compromisso, r.token, grande)).status, 507);

    const srv2 = await iniciarServidor({ MAX_MB_IP_DIA: '0.01' }); // ~10 KB por IP por dia
    t.after(() => srv2.fechar());
    const a = videoFalso(Buffer.alloc(6000, 2));
    const b = videoFalso(Buffer.alloc(6000, 3));
    const r2 = await sorteioComVideos(srv2, [a, b]);
    assert.strictEqual((await enviarVideo(srv2, r2.sorteio.compromisso, r2.token, a)).status, 201);
    assert.strictEqual((await enviarVideo(srv2, r2.sorteio.compromisso, r2.token, b)).status, 429);
    // Outro IP (último salto do X-Forwarded-For) ainda pode enviar.
    assert.strictEqual((await enviarVideo(srv2, r2.sorteio.compromisso, r2.token, b, { cabecalhos: { 'X-Forwarded-For': '10.9.9.9' } })).status, 201);
});

// ---------- ALTO 3: e-mail de phishing e CORS ----------

test('3. e-mails não levam texto do usuário; limites por destinatário e global', async (t) => {
    const smtp = await criarSMTPFalso();
    const srv = await iniciarServidor({ SMTP_SERVIDOR: '127.0.0.1', SMTP_PORTA: String(smtp.porta), MAX_EMAILS_DIA: '10' });
    t.after(async () => {
        await srv.fechar();
        await smtp.fechar();
    });
    const sorteio = await montarSorteio({ titulo: 'PIX PREMIADO! Resgate em http://golpe.exemplo' });
    const r = await registrarSorteio(srv, { sorteio, email: 'vitima@exemplo.com' });
    assert.strictEqual(r.resposta.status, 201);
    await srv.ctx.correio.aguardar();
    const msg = smtp.mensagens[0].dados.replace(/=\n/g, '');
    assert.ok(!/golpe|PREMIADO|Fridas|Perfume/i.test(msg), 'nenhum texto livre do usuário no e-mail');
    assert.ok(msg.includes(r.sorteio.compromisso.slice(0, 8)), 'identifica pelo código do compromisso');

    // Mesmo destinatário: no máximo 3 e-mails de registro por dia.
    for (let i = 0; i < 3; i++) {
        await registrarSorteio(srv, { email: 'vitima@exemplo.com' });
    }
    await srv.ctx.correio.aguardar();
    assert.strictEqual(smtp.mensagens.length, 3);
    const limitados = srv.ctx.banco.prepare("SELECT COUNT(*) AS n FROM emails_enviados WHERE situacao = 'limitado'").get().n;
    assert.strictEqual(limitados, 1);

    // Global (MAX_EMAILS_DIA = 10): registros só até 70% (7); dos 5 seguintes, só 4 saem.
    for (let i = 0; i < 5; i++) {
        await registrarSorteio(srv, { email: 'pessoa' + i + '@exemplo.com' });
    }
    await srv.ctx.correio.aguardar();
    assert.strictEqual(smtp.mensagens.length, 7);
    // A parte reservada continua disponível para avisos e recibos.
    const s = srv.ctx.banco.prepare('SELECT * FROM sorteios ORDER BY id DESC').get();
    assert.strictEqual(await srv.ctx.correio.emailAvisoVencimento(Object.assign({}, s, { email: 'aviso@exemplo.com', videos_expiram_em: s.videos_expiram_em })), 'enviado');
    assert.strictEqual(smtp.mensagens.length, 8);
    // No dia seguinte o limite volta.
    srv.relogio.ms += DIA + 1000;
    await registrarSorteio(srv, { email: 'outra@exemplo.com' });
    await srv.ctx.correio.aguardar();
    assert.strictEqual(smtp.mensagens.length, 9);
});

// ---------- MÉDIO 4: estorno / chargeback ----------

test('4. estorno e chargeback revertem o prazo (uma vez), pelo webhook e pela consulta', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv, { email: 'dono@exemplo.com' });
    const prazoOriginal = r.resposta.dados.videos_expiram_em;
    const auditoriaOriginal = r.resposta.dados.auditoria_expira_em;
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'visa', token: 'abcdef0123456789', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(p.dados.situacao, 'approved');
    let g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, true);
    const mpId = srv.ctx.banco.prepare('SELECT mp_pagamento_id FROM pagamentos').get().mp_pagamento_id;

    mp.pagamentos.get(mpId).status = 'refunded';
    assert.strictEqual((await notificar(srv, mpId, 'estorno-1')).status, 200);
    assert.strictEqual((await notificar(srv, mpId, 'estorno-2')).status, 200);
    g = await pedir(srv.base, 'GET', '/api/gestao', { token: r.token });
    assert.strictEqual(g.dados.pago, false);
    assert.strictEqual(g.dados.videos_expiram_em, prazoOriginal);
    assert.strictEqual(g.dados.auditoria_expira_em, auditoriaOriginal);
    const registro = srv.ctx.banco.prepare("SELECT * FROM registro_acessos WHERE rota = 'estorno'").all();
    assert.strictEqual(registro.length, 1, 'revertido uma única vez');
    assert.ok(!JSON.stringify(registro).includes('@'), 'sem dados pessoais');

    // Chargeback descoberto pela consulta (busca) da página de gestão.
    const r2 = await registrarSorteio(srv);
    const mpId2 = mp.pagamentoExterno({ external_reference: r2.sorteio.compromisso, transaction_amount: 19.9 });
    await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r2.token });
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r2.token })).dados.pago, true);
    mp.pagamentos.get(mpId2).status = 'charged_back';
    srv.ctx.ultimaBuscaMP.clear();
    const sp = await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r2.token });
    assert.strictEqual(sp.dados.pago, false);
    assert.strictEqual(sp.dados.videos_expiram_em, r2.resposta.dados.videos_expiram_em);
});

// ---------- MÉDIO 5: falhar fechado ----------

test('5. sem credencial nem PAGAMENTO_SIMULADO=1: pagamento indisponível (503)', async (t) => {
    const srv = await iniciarServidor({ PAGAMENTO_SIMULADO: '' });
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/config')).dados.modo_pagamento, 'indisponivel');
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).dados.modo_pagamento, 'indisponivel');
    const p = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'simulado', simulado: true } });
    assert.strictEqual(p.status, 503);
    assert.match(p.dados.erro, /indisponível/);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao/pagamento', { token: r.token })).status, 503);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).dados.pago, false);
});

test('5. webhook sem MP_WEBHOOK_SECRET recusa tudo; credencial TEST- em produção desativa; live_mode exigido', async (t) => {
    const { mp, srv } = await modoReal(t, { MP_WEBHOOK_SECRET: '' });
    const r = await registrarSorteio(srv);
    const mpId = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });
    const w = await pedir(srv.base, 'POST', '/api/pagamentos/notificacao?data.id=' + mpId + '&type=payment', {
        json: { type: 'payment', data: { id: mpId } },
        cabecalhos: { 'x-signature': assinarWebhook('', mpId, 'x', agoraTs(srv)), 'x-request-id': 'x' }
    });
    assert.strictEqual(w.status, 401);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/saude')).status, 200, 'a API continua no ar');
    // Enquanto isso, a consulta da página de gestão confirma o pagamento.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token })).dados.pago, true);

    // Token de teste com URL https: pagamentos desativados.
    const teste = await iniciarServidor({ MP_ACCESS_TOKEN: 'TEST-123', MP_API_URL: mp.url, MP_WEBHOOK_SECRET: SEGREDO });
    t.after(() => teste.fechar());
    assert.strictEqual((await pedir(teste.base, 'GET', '/api/saude')).dados.modo_pagamento, 'indisponivel');

    // Pagamento aprovado mas de teste (live_mode false) em produção: não libera.
    const { mp: mp2, srv: srv2 } = await modoReal(t);
    const r2 = await registrarSorteio(srv2);
    const falso = mp2.pagamentoExterno({ external_reference: r2.sorteio.compromisso, transaction_amount: 19.9, live_mode: false });
    assert.strictEqual((await notificar(srv2, falso, 'teste-1')).status, 200);
    assert.strictEqual((await pedir(srv2.base, 'GET', '/api/gestao', { token: r2.token })).dados.pago, false);
});

// ---------- MÉDIO 6: token fora da URL ----------

test('6. download só com ticket curto (5 min) ou Bearer; ?t= não vale; troca de token', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const v1 = videoFalso('primeiro');
    const v2 = videoFalso('segundo');
    const r = await sorteioComVideos(srv, [v1, v2]);
    await enviarVideo(srv, r.sorteio.compromisso, r.token, v1);
    await enviarVideo(srv, r.sorteio.compromisso, r.token, v2);
    const base = srv.base + '/api/gestao/videos/' + sha256(v1);

    assert.strictEqual((await fetch(base + '?t=' + r.token)).status, 401, 'token na URL não é mais aceito');
    const url = await urlDeDownload(srv, r.token, sha256(v1));
    assert.ok(!url.includes(r.token));
    const ok = await fetch(url);
    assert.strictEqual(ok.status, 200);
    await ok.arrayBuffer();
    // Ticket de um vídeo não serve para outro, nem adulterado.
    assert.strictEqual((await fetch(url.replace(sha256(v1), sha256(v2)))).status, 403);
    const q = new URL(url).searchParams;
    assert.strictEqual((await fetch(base + '?ticket=' + q.get('ticket') + '&expira=' + (Number(q.get('expira')) + 60))).status, 403);
    // Vence em 5 minutos.
    srv.relogio.ms += 6 * 60 * 1000;
    assert.strictEqual((await fetch(url)).status, 403);
    // Ticket só com o token.
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/videos/' + sha256(v1) + '/ticket')).status, 401);
    // O segredo dos tickets foi gerado e guardado com permissão 0600.
    assert.strictEqual(fs.statSync(path.join(srv.dir, 'segredo-tickets')).mode & 0o777, 0o600);

    // Troca do token: o antigo para de valer.
    const novo = novoToken();
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/token', { token: r.token, json: { novo_token_sha256: novo.hash } })).status, 200);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).status, 401);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: novo.token })).status, 200);
    assert.strictEqual((await pedir(srv.base, 'PUT', '/api/sorteios/' + r.sorteio.compromisso, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token })).status, 403);
    // Não dá para "roubar" o token de outro sorteio.
    const outro = await registrarSorteio(srv);
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/token', { token: novo.token, json: { novo_token_sha256: outro.tokenHash } })).status, 409);
});

// ---------- MÉDIO 7: limites ----------

test('7. limites por IP em GET e no webhook, limite global de chamadas ao MP, registro de acessos enxuto', async (t) => {
    const srv = await iniciarServidor({ LIMITE_LEITURAS_POR_MINUTO: '5' });
    t.after(() => srv.fechar());
    for (let i = 0; i < 5; i++) {
        assert.strictEqual((await pedir(srv.base, 'GET', '/api/config')).status, 200);
    }
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/config')).status, 429);
    // GET bem-sucedido não vai para o registro de acessos; o 429 vai.
    const linhas = srv.ctx.banco.prepare('SELECT situacao FROM registro_acessos').all().map((x) => x.situacao);
    assert.deepStrictEqual(linhas, [429]);

    const { mp, srv: real } = await modoReal(t, { LIMITE_WEBHOOK_POR_MINUTO: '3', LIMITE_MP_WEBHOOK_POR_MINUTO: '2' });
    const r = await registrarSorteio(real);
    const id = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 1 });
    assert.strictEqual((await notificar(real, id, 'a')).status, 200);
    assert.strictEqual((await notificar(real, id, 'b')).status, 200);
    const terceiro = await notificar(real, id, 'c');
    assert.strictEqual(terceiro.status, 503, 'limite global de chamadas ao Mercado Pago');
    assert.strictEqual((await notificar(real, id, 'd')).status, 429, 'limite do webhook por IP');

    // O mapa de buscas não é esvaziado de uma vez: só as entradas velhas saem.
    const mapa = new Map();
    for (let i = 0; i < 1500; i++) {
        mapa.set(100000 + i, Date.now() - 60000);
    }
    real.ctx.ultimaBuscaMP = mapa;
    await pedir(real.base, 'GET', '/api/gestao/pagamento?retorno=1', { token: r.token });
    assert.ok(mapa.size < 10, 'entradas velhas podadas');
    assert.ok(mapa.has(1), 'a busca recente continua no mapa');
});

// ---------- MÉDIO 8: corrida na cota de vídeos ----------

test('8. dois envios em paralelo não passam juntos do limite do sorteio', async (t) => {
    const srv = await iniciarServidor({ MAX_MB_VIDEO: '2', MAX_MB_SORTEIO: '1.5' });
    t.after(() => srv.fechar());
    const a = videoFalso(Buffer.alloc(1024 * 1024, 4));
    const b = videoFalso(Buffer.alloc(1024 * 1024, 5));
    const r = await sorteioComVideos(srv, [a, b]);
    const [ra, rb] = await Promise.all([
        enviarVideo(srv, r.sorteio.compromisso, r.token, a, { pausaMs: 300 }),
        enviarVideo(srv, r.sorteio.compromisso, r.token, b, { pausaMs: 300 })
    ]);
    assert.deepStrictEqual([ra.status, rb.status].sort(), [201, 413]);
    const total = srv.ctx.banco.prepare('SELECT SUM(bytes) AS n FROM videos WHERE apagado_em IS NULL').get().n;
    assert.ok(total <= 1.5 * 1024 * 1024);
    assert.strictEqual(srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM reservas_video').get().n, 0, 'reservas liberadas');
});

// ---------- BAIXO ----------

test('baixo: pagamento em andamento bloqueia outro por 30 min; webhook com ts velho; 409 claro; retenção do e-mail', async (t) => {
    const { mp, srv } = await modoReal(t);
    const r = await registrarSorteio(srv, { email: 'dona@exemplo.com' });
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } })).status, 200);
    const segundo = await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    assert.strictEqual(segundo.status, 409);
    srv.relogio.ms += 31 * 60 * 1000;
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: r.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } })).status, 200);

    // Webhook com ts de 11 minutos atrás: a assinatura não vale; para um id que NÃO é nosso, 401.
    const mpId = srv.ctx.banco.prepare('SELECT mp_pagamento_id FROM pagamentos ORDER BY id DESC').get().mp_pagamento_id;
    const externo = mp.pagamentoExterno({ external_reference: r.sorteio.compromisso, transaction_amount: 19.9 });
    assert.strictEqual((await notificar(srv, externo, 'velho', String(Math.floor(srv.relogio.ms / 1000) - 11 * 60))).status, 401);
    // Para um pagamento nosso, vira apenas uma reconsulta à API (fonte da verdade): ainda pendente, nada muda.
    assert.strictEqual((await notificar(srv, mpId, 'velho', String(Math.floor(srv.relogio.ms / 1000) - 11 * 60))).status, 200);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/gestao', { token: r.token })).dados.pago, false);
    mp.pagamentos.get(mpId).status = 'approved';
    assert.strictEqual((await notificar(srv, mpId, 'novo')).status, 200);

    // 409 de outro token diz que foi outra pessoa.
    const outro = await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: r.sorteio.pacoteInicial(), token_gestao_sha256: novoToken().hash, guardar_videos: true } });
    assert.strictEqual(outro.status, 409);
    assert.match(outro.dados.erro, /outra pessoa/);

    // Retenção do e-mail: pago -> apagado na limpeza; sem vídeos -> apagado; pendente recente -> mantido.
    const semVideos = await registrarSorteio(srv, { guardar_videos: false, email: 'b@exemplo.com' });
    const pendente = await registrarSorteio(srv, { email: 'c@exemplo.com' });
    await pedir(srv.base, 'POST', '/api/gestao/pagamento', { token: pendente.token, json: { payment_method_id: 'pix', payer: { email: 'x@exemplo.com' } } });
    srv.ctx.banco.prepare("UPDATE sorteios SET aviso_vencimento_enviado_em = '2026-12-01T00:00:00.000Z' WHERE compromisso_sha256 = ?").run(pendente.sorteio.compromisso);
    await srv.ctx.correio.aguardar();
    executarLimpeza(srv.ctx, srv.relogio.ms);
    const email = (c) => srv.ctx.banco.prepare('SELECT email FROM sorteios WHERE compromisso_sha256 = ?').get(c).email;
    assert.strictEqual(email(r.sorteio.compromisso), null, 'pago');
    assert.strictEqual(email(semVideos.sorteio.compromisso), null, 'sem vídeos');
    assert.strictEqual(email(pendente.sorteio.compromisso), 'c@exemplo.com', 'pagamento pendente recente');
    executarLimpeza(srv.ctx, srv.relogio.ms + 2 * DIA);
    assert.strictEqual(email(pendente.sorteio.compromisso), null, 'depois de 24 h sem pagamento');
});
