/*
 * Testes do sorteio auditável. Rodar com:  node --test testes/
 * Não usam internet: o beacon do drand vem de uma resposta real guardada em testes/dados/.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const A = require('../site/js/auditoria.js');

// Resposta real do drand quicknet (rodada 34508392), guardada para os testes rodarem sem internet.
const BEACON = JSON.parse(fs.readFileSync(path.join(__dirname, 'dados', 'beacon-quicknet-34508392.json'), 'utf8'));

// ---------- seleção ----------

test('vetor fixo da especificação: vencedores E05, E04 e suplente E03', async () => {
    // A especificação ordena os identificadores (ASCII) antes de sortear.
    const itens = ['E05', 'E01', 'E03', 'E04', 'E02'].sort();
    const saida = await A.selecionar(itens, '11'.repeat(32), '22'.repeat(32), 3, false);
    assert.deepStrictEqual(saida, ['E05', 'E04', 'E03']);
});

test('a mesma entrada sempre dá a mesma sequência; outra entrada dá outra', async () => {
    const lista = Array.from({ length: 300 }, (_, i) => i + 1);
    const a = await A.selecionar(lista, 'ab'.repeat(32), BEACON.randomness, 10, false);
    const b = await A.selecionar(lista, 'ab'.repeat(32), BEACON.randomness, 10, false);
    const c = await A.selecionar(lista, 'ac'.repeat(32), BEACON.randomness, 10, false);
    assert.deepStrictEqual(a, b);
    assert.notDeepStrictEqual(a, c);
    assert.strictEqual(new Set(a).size, 10, 'sem reposição não repete número');
});

test('sem reposição pode sortear todos; mais do que todos é recusado', async () => {
    const lista = [1, 2, 3, 4];
    const todos = await A.selecionar(lista, '11'.repeat(32), '22'.repeat(32), 4, false);
    assert.deepStrictEqual([...todos].sort(), [1, 2, 3, 4]);
    await assert.rejects(A.selecionar(lista, '11'.repeat(32), '22'.repeat(32), 5, false));
    await assert.rejects(A.selecionar([], '11'.repeat(32), '22'.repeat(32), 1, false));
});

test('com reposição aceita mais sorteios do que números', async () => {
    const saida = await A.selecionar([7, 8], '11'.repeat(32), '22'.repeat(32), 6, true);
    assert.strictEqual(saida.length, 6);
    saida.forEach((n) => assert.ok(n === 7 || n === 8));
});

test('distribuição equilibrada (teste estatístico complementar)', async () => {
    // Primeiro sorteado de 1..10 com 2000 compromissos diferentes: cada número ~10%.
    const contagem = new Array(11).fill(0);
    const lista = Array.from({ length: 10 }, (_, i) => i + 1);
    for (let i = 0; i < 2000; i++) {
        const c = (await A.sha256Hex('compromisso-' + i));
        contagem[(await A.selecionar(lista, c, BEACON.randomness, 1, false))[0]]++;
    }
    for (let n = 1; n <= 10; n++) {
        assert.ok(contagem[n] > 130 && contagem[n] < 270, 'número ' + n + ' saiu ' + contagem[n] + ' vezes');
    }
});

// ---------- canonicalização e hash ----------

test('canonicalização: chaves em ordem, sem espaços, acentos preservados', () => {
    assert.strictEqual(A.canonicalizar({ b: 1, a: [true, null, 'Prêmio "1"'] }), '{"a":[true,null,"Prêmio \\"1\\""],"b":1}');
    assert.throws(() => A.canonicalizar({ x: 1.5 }), /inteiros/);
    assert.throws(() => A.canonicalizar({ x: undefined }));
});

// ---------- rodadas do drand ----------

test('horário da rodada e rodada de um horário são coerentes', () => {
    const r = 34508392;
    const h = A.horarioDaRodada(r);
    assert.strictEqual(A.rodadaEm(h), r);
    assert.strictEqual(A.rodadaEm(h + 1), r + 1, 'um instante depois já é a próxima rodada');
    assert.strictEqual(A.rodadaEm(h - 2999), r);
});

// ---------- beacon ----------

test('beacon real do drand é aceito', async () => {
    const v = await A.verificarBeacon(BEACON, BEACON.round);
    assert.ok(v.ok, JSON.stringify(v.itens));
});

test('beacon adulterado, de outra rodada ou trocado é recusado', async () => {
    assert.ok(!(await A.verificarBeacon(BEACON, BEACON.round + 1)).ok, 'rodada diferente da comprometida');
    const outraRandom = { ...BEACON, randomness: 'ff' + BEACON.randomness.slice(2) };
    assert.ok(!(await A.verificarBeacon(outraRandom, BEACON.round)).ok, 'randomness trocada');
    const outraAssinatura = { ...BEACON, signature: BEACON.signature.slice(0, -2) + (BEACON.signature.endsWith('00') ? '01' : '00') };
    assert.ok(!(await A.verificarBeacon(outraAssinatura, BEACON.round)).ok, 'assinatura trocada');
    const outraRodada = { ...BEACON, round: BEACON.round + 1 };
    assert.ok(!(await A.verificarBeacon(outraRodada, BEACON.round + 1)).ok, 'assinatura de uma rodada usada em outra');
});

// ---------- fluxo completo: compromisso, sorteios, anulação, pacote ----------

async function montarSorteio() {
    const manifesto = A.montarManifesto({
        idSorteio: '0123456789abcdef0123456789abcdef',
        criadoEm: '2026-12-03T19:50:00.000Z',
        textos: { titulo: 'Rifa Beneficente', nome: 'Fridas Apaixonadas', subtitulo: 'Natal da APAE' },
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
    const aud = { manifesto, canonico: c.canonico, hash: c.hash, rodada: BEACON.round, beacon: { ...BEACON }, sequencia, eventos: [] };
    const ev = async (tipo, dados) => aud.eventos.push(await A.novoEvento(aud.eventos, aud.hash, tipo, dados));
    await ev('compromisso', { compromisso_sha256: c.hash });
    await ev('numero_publico', { rodada: BEACON.round, randomness: BEACON.randomness });
    await ev('sorteio', { ordem_sorteio: 1, indice: 0, numero: sequencia[0] });
    await ev('sorteio', { ordem_sorteio: 2, indice: 1, numero: sequencia[1] });
    await ev('anulacao', { ordem_sorteio: 2, indice: 1, numero: sequencia[1], motivo: 'Bilhete não vendido' });
    await ev('sorteio', { ordem_sorteio: 2, indice: 2, numero: sequencia[2] });
    await ev('sorteio', { ordem_sorteio: 3, indice: 3, numero: sequencia[3] });
    await ev('video', { indice: 3, arquivo: 'v.mp4', bytes: 3, sha256: await A.sha256Hex('abc') });
    return aud;
}

function situacoes(r) {
    return r.itens.map((i) => i.situacao);
}

test('pacote íntegro: tudo confere (exceto a publicação, que é conferida à mão)', async () => {
    const aud = await montarSorteio();
    assert.strictEqual(aud.sequencia.length, 5, '3 prêmios + 2 suplentes');
    assert.ok(!aud.sequencia.includes(100), 'o número 100 não participava');
    const r = await A.verificarPacote(A.montarPacote(aud), { videos: [{ nome: 'v.mp4', sha256: await A.sha256Hex('abc') }] });
    assert.ok(!situacoes(r).includes('INVÁLIDO'), JSON.stringify(r.itens, null, 1));
    assert.ok(situacoes(r).includes('CONFERIR'));
    // O 2º prêmio ficou com o suplente (posição 3 da sequência) depois da anulação.
    assert.deepStrictEqual(
        r.resultados.map((x) => [x.ordem_sorteio, x.indice]),
        [[1, 0], [2, 2], [3, 3]]
    );
});

test('qualquer adulteração no pacote é detectada', async () => {
    const aud = await montarSorteio();
    const base = A.montarPacote(aud);
    const casos = {
        'manifesto alterado (número de fora incluído)': (p) => {
            p.manifesto_canonico = p.manifesto_canonico.replace('"de":101', '"de":100');
        },
        'beacon de outra rodada': (p) => {
            p.beacon.round += 1;
        },
        'sequência trocada': (p) => {
            p.sequencia = [...p.sequencia].reverse();
        },
        'número de um sorteio trocado no registro': (p) => {
            p.eventos[2].dados.numero = 42;
        },
        'evento apagado (anulação escondida)': (p) => {
            p.eventos.splice(4, 1);
        },
        'número trocado com a corrente refeita': async (p) => {
            // Mesmo refazendo os hashes da corrente, o número não bate com a sequência.
            p.eventos[2].dados.numero = p.sequencia[4];
            let anterior = p.compromisso_sha256;
            for (const ev of p.eventos) {
                ev.anterior = anterior;
                ev.hash = await A.sha256Hex(A.canonicalizar({ seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior }));
                anterior = ev.hash;
            }
        },
        'sorteio pulando o suplente (escolhendo um número mais à frente)': async (p) => {
            p.eventos[5].dados.indice = 3;
            p.eventos[5].dados.numero = p.sequencia[3];
        }
    };
    for (const [nome, adulterar] of Object.entries(casos)) {
        const p = JSON.parse(JSON.stringify(base));
        await adulterar(p);
        const r = await A.verificarPacote(p);
        assert.ok(situacoes(r).includes('INVÁLIDO'), 'não detectou: ' + nome);
    }
    // Vídeo editado: outro SHA-256
    const r = await A.verificarPacote(base, { videos: [{ nome: 'editado.mp4', sha256: await A.sha256Hex('abd') }] });
    assert.ok(situacoes(r).includes('INVÁLIDO'), 'não detectou vídeo editado');
});

test('o hash do compromisso muda com qualquer detalhe da configuração', async () => {
    const aud = await montarSorteio();
    const m2 = JSON.parse(aud.canonico);
    m2.premios[0].nome = 'Perfume ';
    // montarManifesto normaliza espaços, mas alterar o objeto direto muda o hash
    assert.notStrictEqual((await A.comprometer(m2)).hash, aud.hash);
});

test('pacote forjado com faixas invertidas (ataque de memória) vira INVÁLIDO sem travar', async () => {
    const aud = await montarSorteio();
    const m = JSON.parse(aud.canonico);
    // 300 milhões + (-300 milhões) "somavam" 2 e passavam pelo limite de números.
    m.numeros.faixas_participantes = [{ de: 0, ate: 300000000 }, { de: 0, ate: -300000000 }];
    m.numeros.total = 2;
    const c = await A.comprometer(m);
    const pacote = A.montarPacote({ hash: c.hash, canonico: c.canonico, beacon: { ...BEACON }, sequencia: [1, 2], eventos: [] });
    const inicio = Date.now();
    const r = await A.verificarPacote(pacote);
    assert.ok(Date.now() - inicio < 5000);
    assert.ok(situacoes(r).includes('INVÁLIDO'));
    // Suplentes absurdos (com reposição) também são recusados antes de calcular.
    const m2 = JSON.parse(aud.canonico);
    m2.modo_selecao = 'com_reposicao';
    m2.suplentes = 1e9;
    const c2 = await A.comprometer(m2);
    const r2 = await A.verificarPacote(A.montarPacote({ hash: c2.hash, canonico: c2.canonico, beacon: { ...BEACON }, sequencia: [1], eventos: [] }));
    assert.ok(situacoes(r2).includes('INVÁLIDO'));
});

test('limites no verificador: mais de 100 prêmios, 50 suplentes ou 2000 eventos é INVÁLIDO; reprodução é linear', async () => {
    const aud = await montarSorteio();
    const m = JSON.parse(aud.canonico);
    m.premios = Array.from({ length: 101 }, (_, i) => ({ ordem_sorteio: i + 1, posicao: 'p', nome: 'n', ref: 'r' }));
    const c = await A.comprometer(m);
    const r = await A.verificarPacote(A.montarPacote({ hash: c.hash, canonico: c.canonico, beacon: { ...BEACON }, sequencia: [], eventos: [] }));
    assert.ok(situacoes(r).includes('INVÁLIDO'));
    const muitos = A.montarPacote(aud);
    muitos.eventos = Array.from({ length: 2001 }, () => muitos.eventos[0]);
    assert.ok(situacoes(await A.verificarPacote(muitos)).includes('INVÁLIDO'));
    // Muitas anulações seguidas: a reprodução continua rápida e dá o mesmo resultado de antes.
    const premios = Array.from({ length: 100 }, (_, i) => ({ ordem_sorteio: i + 1 }));
    const eventos = [];
    for (let i = 0; i < 1000; i++) {
        eventos.push({ seq: 2 * i + 1, tipo: 'sorteio', dados: { ordem_sorteio: 1, indice: i, numero: i } });
        eventos.push({ seq: 2 * i + 2, tipo: 'anulacao', dados: { ordem_sorteio: 1, indice: i, numero: i } });
    }
    const seq = Array.from({ length: 1000 }, (_, i) => i);
    const inicio = Date.now();
    const rep = A.reproduzirEventos({ premios }, seq, eventos);
    assert.ok(Date.now() - inicio < 500);
    assert.deepStrictEqual(rep.problemas, []);
    assert.deepStrictEqual(rep.pendentes, premios.map((p) => p.ordem_sorteio));
});
