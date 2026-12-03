/*
 * Testes das regras de números. Rodar com:  node --test testes/
 */
const test = require('node:test');
const assert = require('node:assert');
const N = require('../site/js/numeros.js');

test('junta intervalos encostados e corrige ordem invertida', () => {
    assert.deepStrictEqual(N.normalizar([{ de: 10, ate: 5 }, { de: 11, ate: 20 }, { de: 30, ate: 31 }]), [
        { de: 5, ate: 20 },
        { de: 30, ate: 31 }
    ]);
});

test('exclusões recortam as faixas participantes', () => {
    const faixas = N.faixasParticipantes([{ de: 1, ate: 100 }], [{ de: 20, ate: 30 }, { de: 50, ate: 55 }, { de: 100, ate: 100 }]);
    assert.deepStrictEqual(faixas, [
        { de: 1, ate: 19 },
        { de: 31, ate: 49 },
        { de: 56, ate: 99 }
    ]);
    assert.strictEqual(N.contar(faixas), 19 + 19 + 44);
    assert.strictEqual(N.expandir(faixas).length, 82);
});

test('exclusão que cobre tudo deixa o sorteio vazio', () => {
    assert.deepStrictEqual(N.faixasParticipantes([{ de: 5, ate: 9 }], [{ de: 1, ate: 50 }]), []);
});

test('sorteio nunca devolve número excluído e alcança todos os participantes', () => {
    const lista = N.expandir(N.faixasParticipantes([{ de: 1, ate: 20 }], [{ de: 5, ate: 10 }]));
    const vistos = new Set();
    for (let i = 0; i < 5000; i++) {
        const n = N.sortear(lista);
        assert.ok(n < 5 || n > 10);
        vistos.add(n);
    }
    assert.strictEqual(vistos.size, 14);
});

test('sorteio é equilibrado (cada número sai com frequência parecida)', () => {
    const lista = N.expandir([{ de: 1, ate: 10 }]);
    const contagem = new Array(11).fill(0);
    const rodadas = 100000;
    for (let i = 0; i < rodadas; i++) {
        contagem[N.sortear(lista)]++;
    }
    for (let n = 1; n <= 10; n++) {
        const fracao = contagem[n] / rodadas;
        assert.ok(Math.abs(fracao - 0.1) < 0.01, 'número ' + n + ' saiu ' + fracao);
    }
});

test('todos os números ficam com a quantidade de dígitos do maior', () => {
    assert.strictEqual(N.digitosDe(300), 3);
    assert.strictEqual(N.digitosDe(99), 2);
    assert.strictEqual(N.digitosDe(1000), 4);
    assert.strictEqual(N.formatar(7, 3), '007');
    assert.strictEqual(N.formatar(42, 3), '042');
    assert.strictEqual(N.formatar(300, 3), '300');
});

test('os rolos param um de cada vez e o último para no fim do tempo', () => {
    assert.deepStrictEqual(N.temposDeParada(1, 5), [5]);
    const tres = N.temposDeParada(3, 5);
    assert.ok(Math.abs(tres[0] - 3) < 1e-9 && Math.abs(tres[1] - 4) < 1e-9 && Math.abs(tres[2] - 5) < 1e-9);
    const seis = N.temposDeParada(6, 10);
    for (let i = 1; i < seis.length; i++) {
        assert.ok(seis[i] > seis[i - 1]);
    }
    assert.strictEqual(seis[5], 10);
});

test('cada rolo termina exatamente no dígito sorteado, saindo de qualquer dígito', () => {
    for (let inicio = 0; inicio < 10; inicio++) {
        for (let alvo = 0; alvo < 10; alvo++) {
            for (const velocidade of [8.3, 12, 15.9]) {
                const d = N.distanciaDoRolo(inicio, alvo, velocidade, 4);
                assert.strictEqual((inicio + d) % 10, alvo);
                assert.ok(d >= 10);
            }
        }
    }
});

test('números negativos são descartados', () => {
    assert.deepStrictEqual(N.normalizar([{ de: -5, ate: 3 }]), [{ de: 0, ate: 3 }]);
});

test('a desaceleração começa em 0, termina em 1 e só avança', () => {
    assert.strictEqual(N.desaceleracao(0), 0);
    assert.strictEqual(N.desaceleracao(1), 1);
    let anterior = -1;
    let passoAnterior = Infinity;
    for (let u = 0.01; u <= 1; u += 0.01) {
        const p = N.desaceleracao(u);
        assert.ok(p >= anterior);
        // cada trecho anda menos que o anterior: vai parando aos poucos
        assert.ok(p - anterior <= passoAnterior + 1e-9);
        if (anterior >= 0) {
            passoAnterior = p - anterior;
        }
        anterior = p;
    }
});

test('faixas forjadas (invertidas, negativas ou não inteiras) são recusadas antes de alocar memória', () => {
    // Ataque: 300 milhões + (-300 milhões) "somavam" 2 e passavam pelo limite de 100.000.
    assert.throws(() => N.expandir([{ de: 0, ate: 3e8 }, { de: 0, ate: -3e8 }]), /inválida/);
    assert.throws(() => N.contar([{ de: 10, ate: 5 }]), /inválida/);
    assert.throws(() => N.contar([{ de: -1, ate: 5 }]), /inválida/);
    assert.throws(() => N.contar([{ de: 1.5, ate: 5 }]), /inválida/);
    assert.throws(() => N.contar([{ de: '1', ate: 5 }]), /inválida/);
    assert.throws(() => N.expandir([{ de: 0, ate: 1e9 }]), /Muitos números/);
    assert.strictEqual(N.contar([{ de: 1, ate: 1 }]), 1);
});
