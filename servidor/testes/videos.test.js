/*
 * Testes do envio, download e limpeza dos vídeos.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { sha256, novoToken, iniciarServidor, pedir, registrarSorteio, videoFalso, urlDeDownload } = require('./ajuda.js');
const { executarLimpeza } = require('../limpeza.js');

// Vídeos "falsos" (o servidor só confere o SHA-256, não o conteúdo do MP4).
const VIDEO = videoFalso('conteúdo de um vídeo de teste '.repeat(500));
const GRANDE = videoFalso(Buffer.alloc(1536 * 1024, 7)); // 1,5 MB (o limite do teste é 1 MB)
const SEM_EVENTO = videoFalso('vídeo que não está no registro');

// Envia um corpo binário com http.request (para ver a resposta mesmo quando o servidor corta o envio).
function enviarBinario(base, caminho, token, corpo, opcoes) {
    opcoes = opcoes || {};
    return new Promise((resolver, rejeitar) => {
        const u = new URL(base + caminho);
        const cabecalhos = { 'Content-Type': opcoes.tipo || 'video/mp4', 'X-Arquivo': opcoes.arquivo || 'Prêmio 1.mp4' };
        if (token) {
            cabecalhos.Authorization = 'Bearer ' + token;
        }
        if (!opcoes.semTamanho) {
            cabecalhos['Content-Length'] = corpo.length;
        }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'PUT', headers: cabecalhos }, (res) => {
            let texto = '';
            res.on('data', (p) => (texto += p));
            res.on('end', () => resolver({ status: res.statusCode, dados: JSON.parse(texto) }));
        });
        req.on('error', (erro) => {
            // O servidor pode fechar a conexão depois de responder: a resposta já chegou.
            if (!['EPIPE', 'ECONNRESET'].includes(erro.code)) {
                rejeitar(erro);
            }
        });
        if (opcoes.semTamanho) {
            // Envio "chunked" em pedaços de 64 KB (sem Content-Length): o limite é contado no streaming.
            let pos = 0;
            const proximo = () => {
                if (pos >= corpo.length) {
                    req.end();
                    return;
                }
                const pedaco = corpo.subarray(pos, pos + 65536);
                pos += pedaco.length;
                if (req.destroyed) {
                    return;
                }
                req.write(pedaco, proximo);
            };
            proximo();
        } else {
            req.end(corpo);
        }
    });
}

async function prepararSorteioComVideos(srv, opcoes) {
    const r = await registrarSorteio(srv, Object.assign({ videos: [VIDEO, GRANDE] }, opcoes || {}));
    assert.strictEqual(r.resposta.status, 201);
    const put = await pedir(srv.base, 'PUT', '/api/sorteios/' + r.sorteio.compromisso, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(put.status, 200, JSON.stringify(put.dados));
    return r;
}

test('upload de vídeo: SHA certo ok (idempotente), SHA errado, sem evento, acima do limite e sem token recusam', async (t) => {
    const srv = await iniciarServidor({ MAX_MB_VIDEO: '1' });
    t.after(() => srv.fechar());
    const r = await prepararSorteioComVideos(srv);
    const base = '/api/sorteios/' + r.sorteio.compromisso + '/videos/';

    // SHA certo.
    const ok = await enviarBinario(srv.base, base + sha256(VIDEO), r.token, VIDEO);
    assert.strictEqual(ok.status, 201, JSON.stringify(ok.dados));
    assert.deepStrictEqual(ok.dados, { ok: true, sha256: sha256(VIDEO), bytes: VIDEO.length });
    const arquivo = path.join(srv.dir, 'videos', r.sorteio.compromisso, sha256(VIDEO) + '.mp4');
    assert.ok(fs.readFileSync(arquivo).equals(VIDEO));
    // Repetir = 200 (idempotente).
    const de_novo = await enviarBinario(srv.base, base + sha256(VIDEO), r.token, VIDEO);
    assert.strictEqual(de_novo.status, 200);
    assert.strictEqual(de_novo.dados.bytes, VIDEO.length);

    // SHA errado: o conteúdo enviado não é o do SHA da URL (mas o SHA da URL tem evento).
    const errado = await enviarBinario(srv.base, base + sha256(GRANDE), r.token, VIDEO);
    assert.strictEqual(errado.status, 400);
    assert.match(errado.dados.erro, /não confere/);

    // Sem evento de vídeo com esse SHA.
    const semEvento = await enviarBinario(srv.base, base + sha256(SEM_EVENTO), r.token, SEM_EVENTO);
    assert.strictEqual(semEvento.status, 400);

    // Acima do limite (1 MB): recusado pelo Content-Length...
    const grande = await enviarBinario(srv.base, base + sha256(GRANDE), r.token, GRANDE);
    assert.strictEqual(grande.status, 413);
    // ... e sem Content-Length (envio "chunked") é recusado: o tamanho é reservado antes de receber.
    const grandeStream = await enviarBinario(srv.base, base + sha256(GRANDE), r.token, GRANDE, { semTamanho: true });
    assert.strictEqual(grandeStream.status, 411);
    assert.ok(!fs.existsSync(path.join(srv.dir, 'videos', r.sorteio.compromisso, sha256(GRANDE) + '.mp4')));
    // Nenhum temporário sobrou.
    assert.deepStrictEqual(fs.readdirSync(path.join(srv.dir, 'videos', r.sorteio.compromisso)), [sha256(VIDEO) + '.mp4']);

    // Sem token / token de outro / tipo errado / sha inválido na rota.
    assert.strictEqual((await enviarBinario(srv.base, base + sha256(VIDEO), null, VIDEO)).status, 401);
    assert.strictEqual((await enviarBinario(srv.base, base + sha256(VIDEO), novoToken().token, VIDEO)).status, 403);
    assert.strictEqual((await enviarBinario(srv.base, base + sha256(VIDEO), r.token, VIDEO, { tipo: 'text/html' })).status, 415);
    assert.strictEqual((await enviarBinario(srv.base, base + 'xyz', r.token, VIDEO)).status, 400);

    // A rota pública lista o vídeo (nome higienizado, sem caminho, extensão pelo tipo detectado).
    const p = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.deepStrictEqual(p.dados.videos, [{ arquivo: 'Prêmio 1.mp4', sha256: sha256(VIDEO), bytes: VIDEO.length }]);

    // Download pela gestão (ticket curto), com Content-Disposition attachment.
    const sem = await fetch(srv.base + '/api/gestao/videos/' + sha256(VIDEO));
    assert.strictEqual(sem.status, 401);
    const baixado = await fetch(await urlDeDownload(srv, r.token, sha256(VIDEO)));
    assert.strictEqual(baixado.status, 200);
    assert.match(baixado.headers.get('content-disposition'), /^attachment;/);
    assert.strictEqual(baixado.headers.get('content-type'), 'video/mp4');
    assert.ok(Buffer.from(await baixado.arrayBuffer()).equals(VIDEO));
    // O token da query string não vai para o registro de acessos.
    const acessos = JSON.stringify(srv.ctx.banco.prepare('SELECT * FROM registro_acessos').all());
    assert.ok(!acessos.includes(r.token));
});

test('upload de vídeo recusado quando guardar_videos é falso ou o prazo venceu', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await prepararSorteioComVideos(srv, { guardar_videos: false });
    const caminho = '/api/sorteios/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO);
    const recusa = await enviarBinario(srv.base, caminho, r.token, VIDEO);
    assert.strictEqual(recusa.status, 403);

    const r2 = await prepararSorteioComVideos(srv);
    srv.relogio.ms += 6 * 86400000; // passaram os 5 dias grátis
    const vencido = await enviarBinario(srv.base, '/api/sorteios/' + r2.sorteio.compromisso + '/videos/' + sha256(VIDEO), r2.token, VIDEO);
    assert.strictEqual(vencido.status, 410);
});

test('limite total de vídeos por sorteio (MAX_MB_SORTEIO)', async (t) => {
    const srv = await iniciarServidor({ MAX_MB_VIDEO: '2', MAX_MB_SORTEIO: '1.5' });
    t.after(() => srv.fechar());
    const r = await prepararSorteioComVideos(srv);
    const base = '/api/sorteios/' + r.sorteio.compromisso + '/videos/';
    assert.strictEqual((await enviarBinario(srv.base, base + sha256(VIDEO), r.token, VIDEO)).status, 201);
    // 1,5 MB + o primeiro vídeo passa de 1,5 MB no total.
    assert.strictEqual((await enviarBinario(srv.base, base + sha256(GRANDE), r.token, GRANDE)).status, 413);
});

test('limpeza: apaga o vídeo vencido e mantém o registro; avisa um dia antes; apaga a auditoria vencida', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await prepararSorteioComVideos(srv, { email: 'joana@exemplo.com' });
    const caminho = '/api/sorteios/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO);
    assert.strictEqual((await enviarBinario(srv.base, caminho, r.token, VIDEO)).status, 201);
    const arquivo = path.join(srv.dir, 'videos', r.sorteio.compromisso, sha256(VIDEO) + '.mp4');
    const inicio = srv.relogio.ms;

    // Dia 1: nada a fazer.
    let res = executarLimpeza(srv.ctx, inicio + 86400000);
    assert.deepStrictEqual([res.videos_apagados, res.avisos], [0, 0]);

    // 4,5 dias depois: falta menos de 1 dia → aviso (uma única vez).
    res = executarLimpeza(srv.ctx, inicio + 4.5 * 86400000);
    assert.strictEqual(res.avisos, 1);
    res = executarLimpeza(srv.ctx, inicio + 4.6 * 86400000);
    assert.strictEqual(res.avisos, 0);
    await srv.ctx.correio.aguardar();
    const tipos = srv.ctx.banco.prepare('SELECT tipo FROM emails_enviados ORDER BY id').all().map((e) => e.tipo);
    assert.deepStrictEqual(tipos, ['registro', 'aviso_vencimento']);

    // 5 dias e 1 minuto: o arquivo some, o registro fica com apagado_em.
    res = executarLimpeza(srv.ctx, inicio + 5 * 86400000 + 60000);
    assert.strictEqual(res.videos_apagados, 1);
    assert.ok(!fs.existsSync(arquivo));
    const v = srv.ctx.banco.prepare('SELECT * FROM videos').get();
    assert.strictEqual(v.sha256, sha256(VIDEO));
    assert.ok(v.apagado_em);
    // A auditoria continua pública; a lista de vídeos fica vazia.
    srv.relogio.ms = inicio + 5 * 86400000 + 60000;
    const p = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.strictEqual(p.status, 200);
    assert.deepStrictEqual(p.dados.videos, []);
    assert.strictEqual(p.dados.pacote.eventos.length, r.sorteio.eventos.length);

    // Depois de 365 dias: a auditoria é apagada (fica só uma linha mínima; e-mail removido).
    res = executarLimpeza(srv.ctx, inicio + 366 * 86400000);
    assert.strictEqual(res.auditorias_apagadas, 1);
    const s = srv.ctx.banco.prepare('SELECT * FROM sorteios').get();
    assert.strictEqual(s.manifesto_canonico, null);
    assert.strictEqual(s.email, null);
    assert.strictEqual(srv.ctx.banco.prepare('SELECT COUNT(*) AS n FROM eventos').get().n, 0);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso)).status, 410);
});

test('limpeza espera quando há pagamento pendente recente (Pix ainda pode cair)', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await prepararSorteioComVideos(srv);
    assert.strictEqual((await enviarBinario(srv.base, '/api/sorteios/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO), r.token, VIDEO)).status, 201);
    const s = srv.ctx.banco.prepare('SELECT id FROM sorteios').get();
    const quando = new Date(srv.relogio.ms + 4.9 * 86400000).toISOString();
    srv.ctx.banco.prepare(
        "INSERT INTO pagamentos (sorteio_id, mp_pagamento_id, chave_idempotencia, metodo, valor_centavos, situacao, criado_em_utc, atualizado_em_utc) VALUES (?, '1', 'k1', 'pix', 1990, 'pending', ?, ?)"
    ).run(s.id, quando, quando);
    assert.strictEqual(executarLimpeza(srv.ctx, srv.relogio.ms + 5.1 * 86400000).videos_apagados, 0);
    assert.strictEqual(executarLimpeza(srv.ctx, srv.relogio.ms + 6 * 86400000).videos_apagados, 1);
});
