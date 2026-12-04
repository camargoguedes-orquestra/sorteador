/*
 * espectadores.js — conta quantas pessoas estão com a página "acompanhar ao vivo" aberta.
 *
 * Cada página aberta gera um id aleatório (32 hexadecimais) e o manda junto com a consulta
 * periódica do pacote público (GET /api/publico/:compromisso?espectador=<id>, a cada 4 s).
 * Quem não dá sinal há mais de JANELA_MS deixa de contar (fechou a página ou escondeu a aba).
 *
 * Fica só na memória do processo (reiniciar zera a contagem, que se refaz em segundos) e não
 * guarda nada além do id aleatório, do IP (para limitar abusos) e do horário do último sinal.
 * Limites: no máximo MAX_POR_IP ids por IP em cada sorteio (alguém não infla a contagem sozinho)
 * e MAX_TOTAL entradas no total (a memória não cresce sem limite).
 */
'use strict';

const JANELA_MS = 15 * 1000;
const MAX_POR_IP = 20;
const MAX_TOTAL = 50000;

function criarEspectadores(agora) {
    // compromisso -> Map<id, { ip, quando }>
    const porSorteio = new Map();
    let total = 0;

    // Tira quem não dá sinal há mais de JANELA_MS (e o sorteio, se ficar vazio).
    function podar(compromisso, mapa, ms) {
        for (const [id, e] of mapa) {
            if (ms - e.quando > JANELA_MS) {
                mapa.delete(id);
                total--;
            }
        }
        if (!mapa.size) {
            porSorteio.delete(compromisso);
        }
    }

    // Poda todos os sorteios (só quando o total encosta no limite).
    function podarTudo(ms) {
        for (const [compromisso, mapa] of porSorteio) {
            podar(compromisso, mapa, ms);
        }
    }

    return {
        /*
         * Registra o sinal de um espectador. Ids fora do formato são ignorados.
         * Devolve true se o sinal contou.
         */
        sinal(compromisso, id, ip) {
            if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
                return false;
            }
            const ms = agora();
            let mapa = porSorteio.get(compromisso);
            const existente = mapa && mapa.get(id);
            if (existente) {
                existente.quando = ms;
                return true;
            }
            if (total >= MAX_TOTAL) {
                podarTudo(ms);
                if (total >= MAX_TOTAL) {
                    return false;
                }
            }
            if (!mapa) {
                mapa = new Map();
                porSorteio.set(compromisso, mapa);
            }
            podar(compromisso, mapa, ms);
            if (!porSorteio.has(compromisso)) {
                porSorteio.set(compromisso, mapa);
            }
            // Um mesmo IP (uma casa, um celular) conta no máximo MAX_POR_IP vezes.
            let doIp = 0;
            for (const e of mapa.values()) {
                if (e.ip === ip) {
                    doIp++;
                }
            }
            if (doIp >= MAX_POR_IP) {
                return false;
            }
            mapa.set(id, { ip: ip, quando: ms });
            total++;
            return true;
        },

        // Quantas páginas deram sinal nos últimos JANELA_MS.
        quantos(compromisso) {
            const mapa = porSorteio.get(compromisso);
            if (!mapa) {
                return 0;
            }
            podar(compromisso, mapa, agora());
            return mapa.size;
        }
    };
}

module.exports = { criarEspectadores, JANELA_MS, MAX_POR_IP };
