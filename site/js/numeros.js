/*
 * numeros.js — regras dos números do sorteio (sem interface).
 *
 * - Intervalos que participam e intervalos excluídos
 * - Sorteio justo (crypto.getRandomValues, sem viés)
 * - Roleta por dígitos: zeros à esquerda, tempo de parada de cada rolo e desaceleração
 *
 * Funciona no navegador (window.Numeros) e no Node (module.exports), para os testes.
 */
(function (raiz) {
    'use strict';

    var LIMITE_NUMEROS = 100000;

    // ---------- Aleatoriedade ----------

    var reserva = new Uint32Array(1024);
    var posicaoReserva = reserva.length;

    function proximo32() {
        if (posicaoReserva >= reserva.length) {
            var c = raiz.crypto || (typeof require === 'function' ? require('crypto').webcrypto : null);
            c.getRandomValues(reserva);
            posicaoReserva = 0;
        }
        return reserva[posicaoReserva++];
    }

    // Inteiro uniforme em [0, n). Usa rejeição para não favorecer nenhum número.
    function inteiroAleatorio(n) {
        if (n <= 1) {
            return 0;
        }
        var limite = Math.floor(4294967296 / n) * n;
        var x;
        do {
            x = proximo32();
        } while (x >= limite);
        return x % n;
    }

    function embaralhar(lista) {
        var copia = lista.slice();
        for (var i = copia.length - 1; i > 0; i--) {
            var j = inteiroAleatorio(i + 1);
            var tmp = copia[i];
            copia[i] = copia[j];
            copia[j] = tmp;
        }
        return copia;
    }

    function sortear(lista) {
        return lista[inteiroAleatorio(lista.length)];
    }

    // ---------- Intervalos ----------

    // Ordena, corrige "de > até" e junta intervalos encostados ou sobrepostos.
    function normalizar(intervalos) {
        var limpos = [];
        (intervalos || []).forEach(function (it) {
            var de = Math.trunc(Number(it.de));
            var ate = Math.trunc(Number(it.ate));
            if (!isFinite(de) || !isFinite(ate)) {
                return;
            }
            // Bilhetes não têm número negativo.
            de = Math.max(0, de);
            ate = Math.max(0, ate);
            if (de > ate) {
                var t = de;
                de = ate;
                ate = t;
            }
            limpos.push({ de: de, ate: ate });
        });
        limpos.sort(function (a, b) {
            return a.de - b.de;
        });
        var saida = [];
        limpos.forEach(function (it) {
            var ultimo = saida[saida.length - 1];
            if (ultimo && it.de <= ultimo.ate + 1) {
                ultimo.ate = Math.max(ultimo.ate, it.ate);
            } else {
                saida.push({ de: it.de, ate: it.ate });
            }
        });
        return saida;
    }

    // Faixas que participam = inclusões menos exclusões.
    function faixasParticipantes(inclusoes, exclusoes) {
        var inc = normalizar(inclusoes);
        var exc = normalizar(exclusoes);
        var saida = [];
        inc.forEach(function (faixa) {
            var inicio = faixa.de;
            for (var i = 0; i < exc.length && inicio <= faixa.ate; i++) {
                var e = exc[i];
                if (e.ate < inicio) {
                    continue;
                }
                if (e.de > faixa.ate) {
                    break;
                }
                if (e.de > inicio) {
                    saida.push({ de: inicio, ate: e.de - 1 });
                }
                inicio = e.ate + 1;
            }
            if (inicio <= faixa.ate) {
                saida.push({ de: inicio, ate: faixa.ate });
            }
        });
        return saida;
    }

    /*
     * Confere uma faixa vinda de fora (ex.: manifesto de um pacote de auditoria): inteiros seguros,
     * sem negativos e com "de <= até". Sem isso, uma faixa invertida (de > até) daria contagem
     * negativa, "enganaria" o limite de números e o expandir tentaria criar milhões de itens.
     */
    function conferirFaixa(f) {
        if (!f || !Number.isSafeInteger(f.de) || !Number.isSafeInteger(f.ate) || f.de < 0 || f.de > f.ate) {
            throw new Error('Faixa de números inválida');
        }
    }

    function contar(faixas) {
        return faixas.reduce(function (soma, f) {
            conferirFaixa(f);
            return soma + (f.ate - f.de + 1);
        }, 0);
    }

    function expandir(faixas) {
        var total = contar(faixas);
        if (total > LIMITE_NUMEROS) {
            throw new Error('Muitos números (' + total + '). O limite é ' + LIMITE_NUMEROS + '.');
        }
        var lista = [];
        faixas.forEach(function (f) {
            for (var n = f.de; n <= f.ate; n++) {
                lista.push(n);
            }
        });
        return lista;
    }

    function textoFaixa(f) {
        return f.de === f.ate ? String(f.de) : f.de + ' a ' + f.ate;
    }

    // ---------- Roleta por dígitos ----------

    // Quantos dígitos tem o maior número (300 -> 3). Todos os números giram com esse tamanho.
    function digitosDe(maior) {
        return String(Math.max(0, Math.trunc(maior) || 0)).length;
    }

    // Completa com zeros à esquerda: formatar(7, 3) -> "007".
    function formatar(numero, digitos) {
        var texto = String(numero);
        while (texto.length < digitos) {
            texto = '0' + texto;
        }
        return texto;
    }

    /*
     * Divide o tempo de embaralhamento pelos rolos (um rolo por dígito): cada rolo para em um
     * momento, da esquerda para a direita, e o último para exatamente no fim do tempo.
     * Com 3 dígitos e 5 s: 3 s, 4 s e 5 s.
     */
    function temposDeParada(digitos, tempoSegundos) {
        var tempos = [];
        for (var i = 0; i < digitos; i++) {
            tempos.push(tempoSegundos * (0.4 + (0.6 * (i + 1)) / digitos));
        }
        return tempos;
    }

    /*
     * Quantas casas o rolo anda até parar: perto de "velocidade x tempo", ajustado para
     * terminar exatamente no dígito sorteado, saindo de um dígito inicial qualquer.
     */
    function distanciaDoRolo(inicio, alvo, velocidade, tempoSegundos) {
        var distancia = Math.max(10, Math.round(velocidade * tempoSegundos));
        return distancia + ((((alvo - inicio - distancia) % 10) + 10) % 10);
    }

    // Quanto do caminho o rolo já andou (0 a 1) em função do tempo (0 a 1):
    // começa muito rápido, vai diminuindo e para aos poucos.
    function desaceleracao(u) {
        var r = 1 - Math.min(1, Math.max(0, u));
        return 1 - Math.pow(r, 2.6);
    }

    var api = {
        LIMITE_NUMEROS: LIMITE_NUMEROS,
        inteiroAleatorio: inteiroAleatorio,
        embaralhar: embaralhar,
        sortear: sortear,
        normalizar: normalizar,
        faixasParticipantes: faixasParticipantes,
        contar: contar,
        expandir: expandir,
        textoFaixa: textoFaixa,
        digitosDe: digitosDe,
        formatar: formatar,
        temposDeParada: temposDeParada,
        distanciaDoRolo: distanciaDoRolo,
        desaceleracao: desaceleracao
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        raiz.Numeros = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
