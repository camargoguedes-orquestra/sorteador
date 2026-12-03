/*
 * Testes de segurança gerais e do envio real de e-mail (SMTP falso).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { iniciarServidor, pedir, registrarSorteio, criarSMTPFalso, novoToken, montarSorteio } = require('./ajuda.js');
const { lerConfig } = require('../config.js');
const util = require('../util.js');

test('e-mail de registro enviado pelo SMTP com link de verificação e de gestão', async (t) => {
    const smtp = await criarSMTPFalso();
    const srv = await iniciarServidor({ SMTP_SERVIDOR: '127.0.0.1', SMTP_PORTA: String(smtp.porta), SMTP_REMETENTE: 'Sorteador <sorteador@orquestrasistemas.com.br>' });
    t.after(async () => {
        await srv.fechar();
        await smtp.fechar();
    });
    const r = await registrarSorteio(srv, { email: 'destino@exemplo.com' });
    assert.strictEqual(r.resposta.status, 201);
    await srv.ctx.correio.aguardar();
    assert.strictEqual(smtp.mensagens.length, 1);
    const m = smtp.mensagens[0];
    assert.match(m.para[0], /destino@exemplo\.com/);
    // Corpo em quoted-printable: desfaz as quebras "=\n" para procurar os links inteiros.
    const corpo = m.dados.replace(/=\n/g, '').replace(/=3D/g, '=');
    assert.ok(corpo.includes('https://sorteador.teste/verificar.html#c=' + r.sorteio.compromisso), 'link de verificação');
    assert.ok(corpo.includes('https://sorteador.teste/gestao.html#t=' + r.token), 'link de gestão');
    assert.ok(corpo.includes('Orquestra Sistemas'), 'assinatura');
    const linha = srv.ctx.banco.prepare('SELECT * FROM emails_enviados').get();
    assert.strictEqual(linha.situacao, 'enviado');
    assert.strictEqual(linha.destinatario_mascarado, 'd***@exemplo.com');
});

test('SMTP fora do ar não derruba o registro (e-mail fica como falhou)', async (t) => {
    // Porta sem ninguém escutando.
    const livre = await new Promise((r) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const porta = s.address().port;
            s.close(() => r(porta));
        });
    });
    const srv = await iniciarServidor({ SMTP_SERVIDOR: '127.0.0.1', SMTP_PORTA: String(livre) });
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv, { email: 'x@exemplo.com' });
    assert.strictEqual(r.resposta.status, 201);
    await srv.ctx.correio.aguardar();
    assert.strictEqual(srv.ctx.banco.prepare('SELECT situacao FROM emails_enviados').get().situacao, 'falhou');
});

test('limites: corpo JSON acima de 2 MB, limite de escrita por IP (último salto do X-Forwarded-For)', async (t) => {
    const srv = await iniciarServidor({ LIMITE_ESCRITAS_POR_MINUTO: '3' });
    t.after(() => srv.fechar());

    const grande = '{"x":"' + 'a'.repeat(2 * 1024 * 1024 + 10) + '"}';
    const r = await pedir(srv.base, 'POST', '/api/sorteios', { corpo: grande, cabecalhos: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.9' } });
    assert.strictEqual(r.status, 413);

    // Mais 2 escritas do mesmo IP passam (3 no total); a 4ª recebe 429.
    const cab = { 'Content-Type': 'application/json', 'X-Forwarded-For': '1.1.1.1, 10.0.0.9' };
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{}', cabecalhos: cab })).status, 400);
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{}', cabecalhos: { ...cab, 'X-Forwarded-For': '2.2.2.2, 10.0.0.9' } })).status, 400);
    const bloqueado = await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{}', cabecalhos: { ...cab, 'X-Forwarded-For': '3.3.3.3, 10.0.0.9' } });
    assert.strictEqual(bloqueado.status, 429, 'trocar o começo do X-Forwarded-For não engana o limite');
    assert.ok(Number(bloqueado.cabecalhos.get('retry-after')) > 0);
    // Outro IP (último salto diferente) continua liberado; leituras não contam.
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{}', cabecalhos: { ...cab, 'X-Forwarded-For': '10.0.0.10' } })).status, 400);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/saude', { cabecalhos: { 'X-Forwarded-For': '10.0.0.9' } })).status, 200);
    // O IP registrado é o do último salto.
    const ips = srv.ctx.banco.prepare('SELECT DISTINCT ip FROM registro_acessos').all().map((x) => x.ip);
    assert.ok(ips.includes('10.0.0.9') && !ips.includes('3.3.3.3'));
});

test('CORS, rotas desconhecidas, método errado e erro interno sem stack', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    // CORS só para a origem do site (URL_PUBLICA) e "null" (arquivo aberto do disco).
    const pre = await fetch(srv.base + '/api/sorteios', { method: 'OPTIONS', headers: { Origin: 'https://sorteador.teste' } });
    assert.strictEqual(pre.status, 204);
    assert.strictEqual(pre.headers.get('access-control-allow-origin'), 'https://sorteador.teste');
    assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
    // "null" (arquivo aberto do disco) só em desenvolvimento (URL_PUBLICA http); em produção, não.
    const doDisco = await fetch(srv.base + '/api/config', { headers: { Origin: 'null' } });
    assert.strictEqual(doDisco.headers.get('access-control-allow-origin'), null);
    const dev = await iniciarServidor({ URL_PUBLICA: 'http://localhost:8080' });
    t.after(() => dev.fechar());
    const doDiscoDev = await fetch(dev.base + '/api/config', { headers: { Origin: 'null' } });
    assert.strictEqual(doDiscoDev.headers.get('access-control-allow-origin'), 'null');
    // Outro site: sem cabeçalho (o navegador bloqueia a leitura da resposta).
    const golpe = await fetch(srv.base + '/api/config', { headers: { Origin: 'https://golpe.exemplo' } });
    assert.strictEqual(golpe.headers.get('access-control-allow-origin'), null);
    assert.match(golpe.headers.get('vary'), /Origin/);

    assert.strictEqual((await pedir(srv.base, 'GET', '/api/nada')).status, 404);
    assert.strictEqual((await pedir(srv.base, 'DELETE', '/api/sorteios')).status, 405);
    assert.strictEqual((await pedir(srv.base, 'GET', '/index.html')).status, 404, 'sem SITE_DIR não serve arquivos');
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{}', cabecalhos: { 'Content-Type': 'text/plain' } })).status, 415);

    // Força um erro interno: o cliente recebe só a mensagem genérica.
    const original = srv.ctx.banco.prepare;
    srv.ctx.banco.prepare = () => {
        throw new Error('detalhe interno /dados/sorteador.db');
    };
    const r = await pedir(srv.base, 'GET', '/api/saude');
    srv.ctx.banco.prepare = original;
    assert.strictEqual(r.status, 500);
    assert.ok(!JSON.stringify(r.dados).includes('sorteador.db'));
    assert.deepStrictEqual(Object.keys(r.dados).sort(), ['erro', 'ok']);
});

test('SITE_DIR: serve o site e bloqueia path traversal', async (t) => {
    const site = path.join(__dirname, '..', '..', 'site');
    const srv = await iniciarServidor({ SITE_DIR: site });
    t.after(() => srv.fechar());
    const i = await fetch(srv.base + '/');
    assert.strictEqual(i.status, 200);
    assert.match(i.headers.get('content-type'), /text\/html/);
    const js = await fetch(srv.base + '/js/auditoria.js');
    assert.strictEqual(js.status, 200);
    // Tentativas de sair da pasta do site.
    for (const caminho of ['/../servidor/config.js', '/%2e%2e/servidor/config.js', '/js/..%2f..%2fservidor%2fconfig.js', '/..%5c..%5cservidor/config.js', '/%00']) {
        const r = await new Promise((resolver) => {
            const s = net.connect(Number(new URL(srv.base).port), '127.0.0.1', () => {
                s.write('GET ' + caminho + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
            });
            let texto = '';
            s.on('data', (p) => (texto += p));
            s.on('end', () => resolver(texto));
        });
        assert.ok(!r.includes('lerConfig'), 'vazou arquivo fora do site: ' + caminho);
        assert.match(r, /^HTTP\/1\.1 (400|404)/, caminho);
    }
});

test('config: valores inválidos param o servidor; utilitários de privacidade', () => {
    assert.throws(() => lerConfig({ PRECO_SORTEIO: 'abc' }));
    assert.throws(() => lerConfig({ URL_PUBLICA: 'javascript:alert(1)' }));
    assert.throws(() => lerConfig({ URL_PUBLICA: 'https://x.com/caminho' }));
    const c = lerConfig({ PRECO_SORTEIO: '19,90', MAX_MB_VIDEO: '60' });
    assert.strictEqual(c.precoCentavos, 1990);
    assert.strictEqual(c.maxBytesVideo, 60 * 1024 * 1024);
    // Falha fechada: sem credencial e sem PAGAMENTO_SIMULADO=1, pagamentos ficam indisponíveis.
    assert.strictEqual(c.modoPagamento, 'indisponivel');
    assert.strictEqual(lerConfig({ PAGAMENTO_SIMULADO: '1' }).modoPagamento, 'simulado');
    assert.strictEqual(lerConfig({ PAGAMENTO_SIMULADO: 'sim' }).modoPagamento, 'indisponivel');
    assert.strictEqual(lerConfig({ MP_ACCESS_TOKEN: 'APP_USR-x', PAGAMENTO_SIMULADO: '1' }).modoPagamento, 'real');
    // Credencial de teste com URL https: desativa (evita "aprovar" pagamentos de mentira em produção).
    assert.strictEqual(lerConfig({ MP_ACCESS_TOKEN: 'TEST-123', URL_PUBLICA: 'https://sorteador.exemplo' }).modoPagamento, 'indisponivel');
    assert.strictEqual(lerConfig({ MP_ACCESS_TOKEN: 'TEST-123', URL_PUBLICA: 'http://localhost:8080' }).modoPagamento, 'real');
    assert.strictEqual(c.diasRegistroAcessos, 180);
    assert.strictEqual(util.mascararEmail('fulano@exemplo.com'), 'f***@exemplo.com');
    assert.ok(util.iguaisTempoConstante('ab', 'ab'));
    assert.ok(!util.iguaisTempoConstante('ab', 'ac'));
    assert.ok(!util.iguaisTempoConstante('ab', 'abc'));
});

test('mesmo token em dois compromissos diferentes é recusado (409)', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const tk = novoToken();
    const a = await montarSorteio();
    const b = await montarSorteio();
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: a.pacoteInicial(), token_gestao_sha256: tk.hash, guardar_videos: true } })).status, 201);
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: b.pacoteInicial(), token_gestao_sha256: tk.hash, guardar_videos: true } })).status, 409);
    assert.ok(fs.existsSync(path.join(srv.dir, 'sorteador.db')));
});
