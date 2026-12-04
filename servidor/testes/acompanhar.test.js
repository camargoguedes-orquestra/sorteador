/*
 * Testes das rotas públicas usadas pela página "acompanhar ao vivo" (acompanhar.html):
 *   GET /api/publico/:compromisso                  (ETag / 304)
 *   GET /api/publico/:compromisso/videos/:sha256   (assistir inline, Range, baixar)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sha256, iniciarServidor, pedir, registrarSorteio, videoFalso } = require('./ajuda.js');
const { lerIntervalo } = require('../rotas/publico.js');

const VIDEO = videoFalso('quadros de um vídeo de sorteio '.repeat(400));

// Registra um sorteio com um vídeo, manda o pacote completo e envia o vídeo.
async function sorteioComVideo(srv, opcoes) {
    const r = await registrarSorteio(srv, Object.assign({ videos: [VIDEO] }, opcoes || {}));
    assert.strictEqual(r.resposta.status, 201);
    const put = await pedir(srv.base, 'PUT', '/api/sorteios/' + r.sorteio.compromisso, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(put.status, 200, JSON.stringify(put.dados));
    const envio = await fetch(srv.base + '/api/sorteios/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO), {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + r.token, 'Content-Type': 'video/mp4', 'X-Arquivo': 'Sorteio 1º prêmio.mp4' },
        body: VIDEO
    });
    assert.strictEqual(envio.status, 201);
    return r;
}

test('pacote público: ETag devolve 304 enquanto nada muda e 200 quando chega um evento novo', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const caminho = '/api/publico/' + r.sorteio.compromisso;

    const primeira = await pedir(srv.base, 'GET', caminho);
    assert.strictEqual(primeira.status, 200);
    const etag = primeira.cabecalhos.get('etag');
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    assert.strictEqual(primeira.dados.guarda_videos, true);
    // Nada de dados privados.
    for (const campo of ['email', 'token_gestao_sha256', 'pagamentos', 'pago']) {
        assert.ok(!(campo in primeira.dados), 'não expõe ' + campo);
    }

    // Mesmo conteúdo: 304 sem corpo (o "gerado_em_utc" do pacote não conta).
    const igual = await fetch(srv.base + caminho, { headers: { 'If-None-Match': etag } });
    assert.strictEqual(igual.status, 304);
    assert.strictEqual(await igual.text(), '');

    // Chegou o número público e os resultados: muda o ETag.
    const put = await pedir(srv.base, 'PUT', caminho.replace('/publico/', '/sorteios/'), { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(put.status, 200);
    const mudou = await fetch(srv.base + caminho, { headers: { 'If-None-Match': etag } });
    assert.strictEqual(mudou.status, 200);
    assert.notStrictEqual(mudou.headers.get('etag'), etag);
    const dados = await mudou.json();
    assert.ok(dados.pacote.beacon, 'o pacote novo traz o número público');
});

test('vídeo público: assiste inline, aceita Range (206/416), baixa como anexo; nada de vídeo de outro sorteio', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await sorteioComVideo(srv);
    const outro = await registrarSorteio(srv);
    const url = srv.base + '/api/publico/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO);

    // Inteiro, para assistir na página.
    const inteiro = await fetch(url);
    assert.strictEqual(inteiro.status, 200);
    assert.strictEqual(inteiro.headers.get('content-type'), 'video/mp4');
    assert.match(inteiro.headers.get('content-disposition'), /^inline; filename=/);
    assert.strictEqual(inteiro.headers.get('accept-ranges'), 'bytes');
    assert.ok(Buffer.from(await inteiro.arrayBuffer()).equals(VIDEO));

    // Um pedaço (o player pede assim para avançar o vídeo).
    const pedaco = await fetch(url, { headers: { Range: 'bytes=10-19' } });
    assert.strictEqual(pedaco.status, 206);
    assert.strictEqual(pedaco.headers.get('content-range'), 'bytes 10-19/' + VIDEO.length);
    assert.ok(Buffer.from(await pedaco.arrayBuffer()).equals(VIDEO.subarray(10, 20)));
    const fim = await fetch(url, { headers: { Range: 'bytes=-5' } });
    assert.strictEqual(fim.status, 206);
    assert.ok(Buffer.from(await fim.arrayBuffer()).equals(VIDEO.subarray(VIDEO.length - 5)));
    const fora = await fetch(url, { headers: { Range: 'bytes=' + (VIDEO.length + 10) + '-' } });
    assert.strictEqual(fora.status, 416);
    await fora.arrayBuffer();

    // Baixar: anexo com o nome do arquivo.
    const baixar = await fetch(url + '?baixar=1');
    assert.strictEqual(baixar.status, 200);
    assert.match(baixar.headers.get('content-disposition'), /^attachment; filename=/);
    await baixar.arrayBuffer();

    // O mesmo vídeo pelo compromisso de outro sorteio: 404. Compromisso inexistente: 404. Lixo: 400.
    const deOutro = await fetch(srv.base + '/api/publico/' + outro.sorteio.compromisso + '/videos/' + sha256(VIDEO));
    assert.strictEqual(deOutro.status, 404);
    await deOutro.arrayBuffer();
    const inexistente = await fetch(srv.base + '/api/publico/' + sha256(Buffer.from('nada')) + '/videos/' + sha256(VIDEO));
    assert.strictEqual(inexistente.status, 404);
    await inexistente.arrayBuffer();
    const lixo = await fetch(srv.base + '/api/publico/' + r.sorteio.compromisso + '/videos/..%2F..%2Fsorteador.db');
    assert.strictEqual(lixo.status, 400);
    await lixo.arrayBuffer();

    // Só leitura: a rota pública não aceita outros métodos.
    const apagar = await fetch(url, { method: 'DELETE' });
    assert.strictEqual(apagar.status, 405);
    await apagar.arrayBuffer();
});

test('vídeo público: limite próprio por IP (429)', async (t) => {
    const srv = await iniciarServidor({ LIMITE_VIDEOS_PUBLICOS_POR_MINUTO: '3' });
    t.after(() => srv.fechar());
    const r = await sorteioComVideo(srv);
    const url = srv.base + '/api/publico/' + r.sorteio.compromisso + '/videos/' + sha256(VIDEO);
    const situacoes = [];
    for (let i = 0; i < 4; i++) {
        const resposta = await fetch(url, { headers: { Range: 'bytes=0-9' } });
        situacoes.push(resposta.status);
        await resposta.arrayBuffer();
    }
    assert.deepStrictEqual(situacoes, [206, 206, 206, 429]);
    // O pacote público tem outro limite: continua respondendo.
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso)).status, 200);
});

test('lerIntervalo: formatos do cabeçalho Range', () => {
    assert.deepStrictEqual(lerIntervalo('bytes=0-9', 100), { inicio: 0, fim: 9 });
    assert.deepStrictEqual(lerIntervalo('bytes=90-', 100), { inicio: 90, fim: 99 });
    assert.deepStrictEqual(lerIntervalo('bytes=90-500', 100), { inicio: 90, fim: 99 });
    assert.deepStrictEqual(lerIntervalo('bytes=-10', 100), { inicio: 90, fim: 99 });
    assert.strictEqual(lerIntervalo('bytes=100-', 100), 'fora');
    assert.strictEqual(lerIntervalo('bytes=5-2', 100), 'fora');
    assert.strictEqual(lerIntervalo('bytes=-0', 100), 'fora');
    assert.strictEqual(lerIntervalo(undefined, 100), null);
    assert.strictEqual(lerIntervalo('bytes=0-1,5-6', 100), null); // vários pedaços: manda o arquivo inteiro
    assert.strictEqual(lerIntervalo('itens=0-1', 100), null);
});

test('espectadores: cada página aberta conta, quem some sai depois de 15 s, id inválido não conta', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const c = r.sorteio.compromisso;
    const quantos = async () => (await pedir(srv.base, 'GET', '/api/publico/' + c + '/espectadores')).dados.assistindo;
    const id = (n) => n.toString(16).padStart(32, '0');

    assert.strictEqual(await quantos(), 0);
    // Duas páginas abertas (a mesma página consultando de novo não conta em dobro).
    await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=' + id(1));
    await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=' + id(1));
    await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=' + id(2));
    assert.strictEqual(await quantos(), 2);
    // A consulta com ETag (304) também conta como sinal.
    const etag = (await pedir(srv.base, 'GET', '/api/publico/' + c)).cabecalhos.get('etag');
    const r304 = await fetch(srv.base + '/api/publico/' + c + '?espectador=' + id(3), { headers: { 'If-None-Match': etag } });
    assert.strictEqual(r304.status, 304);
    assert.strictEqual(await quantos(), 3);
    // Ids fora do formato são ignorados; a consulta sem id não conta.
    await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=nao-e-hex');
    await pedir(srv.base, 'GET', '/api/publico/' + c);
    assert.strictEqual(await quantos(), 3);

    // 10 s depois, só a página 1 continua dando sinal; 16 s depois do último sinal das outras, elas saem.
    srv.relogio.ms += 10 * 1000;
    await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=' + id(1));
    srv.relogio.ms += 6 * 1000;
    assert.strictEqual(await quantos(), 1);
    srv.relogio.ms += 16 * 1000;
    assert.strictEqual(await quantos(), 0);

    // Outro sorteio tem contagem própria; sorteio inexistente: 404.
    const outro = await registrarSorteio(srv);
    await pedir(srv.base, 'GET', '/api/publico/' + outro.sorteio.compromisso + '?espectador=' + id(9));
    assert.strictEqual(await quantos(), 0);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + sha256(Buffer.from('x')) + '/espectadores')).status, 404);
});

test('espectadores: um mesmo IP conta no máximo 20 vezes por sorteio', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const c = r.sorteio.compromisso;
    for (let i = 0; i < 30; i++) {
        await pedir(srv.base, 'GET', '/api/publico/' + c + '?espectador=' + i.toString(16).padStart(32, 'a'));
    }
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + c + '/espectadores')).dados.assistindo, 20);
});
