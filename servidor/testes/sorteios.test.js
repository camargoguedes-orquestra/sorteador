/*
 * Testes do registro do compromisso, da atualização do pacote e da rota pública.
 * Rodar (na raiz do projeto):  node --test servidor/testes/
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { A, BEACON, HORARIO_RODADA, novoToken, montarSorteio, iniciarServidor, pedir, registrarSorteio } = require('./ajuda.js');

test('registro do compromisso: 201, idempotência 200, outro token 409, pacote adulterado 400', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());

    const r = await registrarSorteio(srv, { email: 'maria.silva@exemplo.com' });
    assert.strictEqual(r.resposta.status, 201, JSON.stringify(r.resposta.dados));
    const d = r.resposta.dados;
    assert.strictEqual(d.ok, true);
    assert.strictEqual(d.compromisso, r.sorteio.compromisso);
    assert.strictEqual(d.registrado_antes_da_rodada, true, 'registrado 9 min antes da rodada');
    assert.strictEqual(d.registrado_em_utc, new Date(srv.relogio.ms).toISOString());
    assert.strictEqual(d.url_publica, 'https://sorteador.teste/verificar.html#c=' + r.sorteio.compromisso);
    assert.strictEqual(Date.parse(d.videos_expiram_em) - srv.relogio.ms, 5 * 86400000);
    assert.strictEqual(Date.parse(d.auditoria_expira_em) - srv.relogio.ms, 365 * 86400000);

    // Mesmo compromisso + mesmo token (mesmo um minuto depois) = 200 com os mesmos dados.
    srv.relogio.ms += 60000;
    const corpo = { pacote: r.sorteio.pacoteInicial(), token_gestao_sha256: r.tokenHash, guardar_videos: true };
    const repetido = await pedir(srv.base, 'POST', '/api/sorteios', { json: corpo });
    assert.strictEqual(repetido.status, 200);
    assert.deepStrictEqual(repetido.dados, d);

    // Mesmo compromisso com outro token = 409.
    const outro = await pedir(srv.base, 'POST', '/api/sorteios', { json: { ...corpo, token_gestao_sha256: novoToken().hash } });
    assert.strictEqual(outro.status, 409);
    assert.strictEqual(outro.dados.ok, false);

    // Pacote adulterado (manifesto mudou, hash não) = 400.
    const s2 = await montarSorteio();
    const adulterado = s2.pacoteInicial();
    adulterado.manifesto_canonico = adulterado.manifesto_canonico.replace('"nome":"Perfume"', '"nome":"Perfumes"');
    const recusado = await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: adulterado, token_gestao_sha256: novoToken().hash, guardar_videos: false } });
    assert.strictEqual(recusado.status, 400);
    assert.match(recusado.dados.erro, /Hash do compromisso/);

    // Sorteio antes do beacon = 400 (regra extra do servidor).
    const s3 = await montarSorteio();
    const semBeacon = s3.pacoteCompleto();
    semBeacon.beacon = null;
    semBeacon.sequencia = null;
    const r3 = await pedir(srv.base, 'POST', '/api/sorteios', { json: { pacote: semBeacon, token_gestao_sha256: novoToken().hash, guardar_videos: false } });
    assert.strictEqual(r3.status, 400);

    // Campos obrigatórios e e-mail/link inválidos.
    const s4 = await montarSorteio();
    const tk = novoToken();
    const base4 = { pacote: s4.pacoteInicial(), token_gestao_sha256: tk.hash, guardar_videos: true };
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { json: { ...base4, guardar_videos: 'sim' } })).status, 400);
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { json: { ...base4, email: 'não é e-mail' } })).status, 400);
    assert.strictEqual(
        (await pedir(srv.base, 'POST', '/api/sorteios', { json: { ...base4, email: 'a@b.com', link_gestao: 'https://golpe.exemplo/gestao.html#t=' + tk.token } })).status,
        400,
        'link de gestão de outro domínio'
    );
    assert.strictEqual(
        (await pedir(srv.base, 'POST', '/api/sorteios', { json: { ...base4, email: 'a@b.com', link_gestao: 'https://sorteador.teste/gestao.html#t=' + novoToken().token } })).status,
        400,
        'link de gestão com token que não confere com o hash'
    );
    assert.strictEqual((await pedir(srv.base, 'POST', '/api/sorteios', { corpo: '{', cabecalhos: { 'Content-Type': 'application/json' } })).status, 400);

    // E-mail de registro: SMTP vazio = só registrado (destinatário mascarado, sem o link secreto).
    await srv.ctx.correio.aguardar();
    const emails = srv.ctx.banco.prepare('SELECT * FROM emails_enviados').all();
    assert.strictEqual(emails.length, 1);
    assert.strictEqual(emails[0].tipo, 'registro');
    assert.strictEqual(emails[0].situacao, 'so_registrado');
    assert.strictEqual(emails[0].destinatario_mascarado, 'm***@exemplo.com');
    // O token em si nunca vai para o banco.
    const tudo = JSON.stringify(srv.ctx.banco.prepare('SELECT * FROM sorteios').all()) + JSON.stringify(srv.ctx.banco.prepare('SELECT * FROM registro_acessos').all());
    assert.ok(!tudo.includes(r.token), 'o token de gestão não pode estar no banco');
});

test('registrado_antes_da_rodada é falso quando o registro chega depois da rodada', async (t) => {
    const srv = await iniciarServidor({}, { ms: HORARIO_RODADA + 1000 });
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    assert.strictEqual(r.resposta.status, 201);
    assert.strictEqual(r.resposta.dados.registrado_antes_da_rodada, false);
});

test('GET público devolve o pacote verificável sem e-mail, token nem pagamentos', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv, { email: 'segredo.pessoal@exemplo.com' });
    const p = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.strictEqual(p.status, 200);
    const texto = JSON.stringify(p.dados);
    assert.ok(!texto.includes('segredo.pessoal'), 'não expõe o e-mail');
    assert.ok(!texto.includes(r.tokenHash) && !texto.includes(r.token), 'não expõe o token nem o hash');
    assert.ok(!/pagamento/i.test(Object.keys(p.dados).join(',')), 'não expõe pagamentos');
    assert.strictEqual(p.dados.registrado_antes_da_rodada, true);
    assert.deepStrictEqual(p.dados.videos, []);
    // O pacote devolvido passa no verificador.
    const v = await A.verificarPacote(p.dados.pacote);
    assert.ok(!v.itens.some((i) => i.situacao === 'INVÁLIDO'), JSON.stringify(v.itens));

    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + 'ab'.repeat(32))).status, 404);
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/' + 'AB'.repeat(32))).status, 400, 'só hex minúsculo');
    assert.strictEqual((await pedir(srv.base, 'GET', '/api/publico/..%2f..%2fetc')).status, 400);
});

test('PUT do pacote: acrescenta eventos; recusa alterar evento antigo, beacon falso e sequência errada', async (t) => {
    const srv = await iniciarServidor();
    t.after(() => srv.fechar());
    const r = await registrarSorteio(srv);
    const caminho = '/api/sorteios/' + r.sorteio.compromisso;

    // Sem token / token errado.
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() } })).status, 401);
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() }, token: novoToken().token })).status, 403);

    // Beacon falso (assinatura trocada) = recusa.
    const falso = r.sorteio.pacoteCompleto();
    falso.beacon.signature = falso.beacon.signature.slice(0, -2) + (falso.beacon.signature.endsWith('00') ? '01' : '00');
    const rf = await pedir(srv.base, 'PUT', caminho, { json: { pacote: falso }, token: r.token });
    assert.strictEqual(rf.status, 400);
    assert.match(rf.dados.erro, /drand/);

    // Sequência errada = recusa.
    const seq = r.sorteio.pacoteCompleto();
    seq.sequencia = [...seq.sequencia].reverse();
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: seq }, token: r.token })).status, 400);

    // Sorteio que pula o suplente (número válido da sequência, mas fora de ordem), com a corrente refeita = recusa.
    const pulo = r.sorteio.pacoteCompleto();
    pulo.eventos[5].dados.indice = 3;
    pulo.eventos[5].dados.numero = pulo.sequencia[3];
    let anterior = pulo.compromisso_sha256;
    for (const ev of pulo.eventos) {
        ev.anterior = anterior;
        ev.hash = await A.sha256Hex(A.canonicalizar({ seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior }));
        anterior = ev.hash;
    }
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: pulo }, token: r.token })).status, 400);

    // Pacote correto: acrescenta os eventos.
    const ok = await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.dados));
    assert.deepStrictEqual(ok.dados, { ok: true, eventos: r.sorteio.eventos.length });
    // Repetir o mesmo pacote é aceito (nada novo).
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: r.sorteio.pacoteCompleto() }, token: r.token })).status, 200);

    // Alterar um evento antigo (mesmo com a corrente refeita) = recusa.
    const alterado = r.sorteio.pacoteCompleto();
    alterado.eventos[0].quando_utc = '2026-12-03T19:00:00.000Z';
    anterior = alterado.compromisso_sha256;
    for (const ev of alterado.eventos) {
        ev.anterior = anterior;
        ev.hash = await A.sha256Hex(A.canonicalizar({ seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior }));
        anterior = ev.hash;
    }
    const ra = await pedir(srv.base, 'PUT', caminho, { json: { pacote: alterado }, token: r.token });
    assert.strictEqual(ra.status, 409);

    // Apagar eventos = recusa.
    const menor = r.sorteio.pacoteCompleto();
    menor.eventos = menor.eventos.slice(0, 3);
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: menor }, token: r.token })).status, 409);

    // Acrescentar um evento novo no fim = aceito.
    const mais = r.sorteio.pacoteCompleto();
    mais.eventos.push(await A.novoEvento(mais.eventos, mais.compromisso_sha256, 'video', { indice: 9, arquivo: 'extra.mp4', bytes: 3, sha256: 'cd'.repeat(32) }));
    const rm = await pedir(srv.base, 'PUT', caminho, { json: { pacote: mais }, token: r.token });
    assert.strictEqual(rm.status, 200);
    assert.strictEqual(rm.dados.eventos, r.sorteio.eventos.length + 1);

    // Outro compromisso no corpo = recusa.
    const s2 = await montarSorteio();
    assert.strictEqual((await pedir(srv.base, 'PUT', caminho, { json: { pacote: s2.pacoteCompleto() }, token: r.token })).status, 400);

    // O público agora tem o pacote completo, que confere.
    const p = await pedir(srv.base, 'GET', '/api/publico/' + r.sorteio.compromisso);
    assert.strictEqual(p.dados.pacote.beacon.randomness, BEACON.randomness);
    const v = await A.verificarPacote(p.dados.pacote);
    assert.ok(!v.itens.some((i) => i.situacao === 'INVÁLIDO'));
    assert.strictEqual(v.resultados.length, 3);
});
