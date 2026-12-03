/*
 * protocolo.js — validação dos pacotes de auditoria no servidor.
 *
 * Reaproveita site/js/auditoria.js (o MESMO código que o navegador e a página de verificação usam),
 * para que o servidor aceite exatamente o que um verificador independente aceitaria.
 * Aqui ficam só as conferências de formato (tamanhos, tipos) e as regras extras do servidor.
 */
'use strict';

const Auditoria = require('../site/js/auditoria.js');
const Numeros = require('../site/js/numeros.js');
const { ErroHttp, ehHex64 } = require('./util.js');

// Limites de formato (o corpo inteiro já é limitado a 2 MB).
const MAX_EVENTOS = 2000;
const MAX_MANIFESTO = 200000;
const MAX_DADOS_EVENTO = 4000;   // tamanho máximo do JSON dos dados de um evento
const MAX_TEXTO = 200;           // títulos, nomes, posições
const MAX_MOTIVO = 500;          // textos livres dentro de eventos (ex.: motivo da anulação)
const MAX_FAIXAS = 1000;
const MAX_NUMERO = 1e9;
const MAX_PREMIOS = 100;
const MAX_SUPLENTES = 50;

// Texto com tamanho máximo (strings livres do manifesto).
function textoOk(valor, maximo) {
    return typeof valor === 'string' && valor.length <= maximo;
}

/*
 * Valida a ESTRUTURA do manifesto ANTES de qualquer conta (hash da sequência, expandir números).
 * Um manifesto forjado (ex.: faixas invertidas que "somam" pouco) poderia, sem isso, fazer o
 * servidor alocar centenas de milhões de números e cair por falta de memória.
 */
function validarManifesto(m) {
    const erro = function (motivo) {
        return new ErroHttp(400, 'Manifesto inválido: ' + motivo + '.');
    };
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
        throw erro('não é um objeto');
    }
    if (typeof m.id_sorteio !== 'string' || !/^[0-9A-Za-z_-]{1,64}$/.test(m.id_sorteio)) {
        throw erro('id_sorteio');
    }
    if (!textoOk(m.protocolo, 100) || !textoOk(m.algoritmo, 100) || !textoOk(m.criado_em_utc, 40) || !textoOk(m.regra_anulacao, MAX_MOTIVO)) {
        throw erro('campos de protocolo');
    }
    const t = m.textos;
    if (!t || typeof t !== 'object' || !textoOk(t.titulo, MAX_TEXTO) || !textoOk(t.grupo, MAX_TEXTO) || !textoOk(t.frase, MAX_TEXTO)) {
        throw erro('textos (máximo ' + MAX_TEXTO + ' caracteres)');
    }
    // Números: faixas ordenadas, sem sobreposição, 0 <= de <= até <= 1e9, soma = total <= limite.
    const n = m.numeros;
    if (!n || typeof n !== 'object' || !Array.isArray(n.faixas_participantes) || n.faixas_participantes.length < 1 || n.faixas_participantes.length > MAX_FAIXAS) {
        throw erro('faixas de números');
    }
    let soma = 0;
    let anterior = -1;
    for (const f of n.faixas_participantes) {
        if (!f || typeof f !== 'object' || Object.keys(f).length !== 2 || !Number.isSafeInteger(f.de) || !Number.isSafeInteger(f.ate) ||
            f.de < 0 || f.de > f.ate || f.ate > MAX_NUMERO || f.de <= anterior) {
            throw erro('faixa de números fora de ordem, sobreposta ou fora dos limites');
        }
        anterior = f.ate;
        soma += f.ate - f.de + 1;
        if (soma > Numeros.LIMITE_NUMEROS) {
            throw erro('números demais (limite ' + Numeros.LIMITE_NUMEROS + ')');
        }
    }
    if (n.total !== soma || n.ordem !== 'crescente') {
        throw erro('total de números não confere com as faixas');
    }
    if (!Number.isSafeInteger(n.digitos) || n.digitos < String(anterior).length || n.digitos > 10) {
        throw erro('quantidade de dígitos');
    }
    // Prêmios e suplentes.
    if (!Array.isArray(m.premios) || m.premios.length < 1 || m.premios.length > MAX_PREMIOS) {
        throw erro('prêmios (de 1 a ' + MAX_PREMIOS + ')');
    }
    m.premios.forEach(function (p, i) {
        if (!p || typeof p !== 'object' || p.ordem_sorteio !== i + 1 || !textoOk(p.posicao, MAX_TEXTO) || !textoOk(p.nome, MAX_TEXTO) || !textoOk(p.ref, 100)) {
            throw erro('prêmio ' + (i + 1));
        }
    });
    if (!Number.isSafeInteger(m.suplentes) || m.suplentes < 0 || m.suplentes > MAX_SUPLENTES) {
        throw erro('suplentes (de 0 a ' + MAX_SUPLENTES + ')');
    }
    if (m.modo_selecao !== 'sem_reposicao' && m.modo_selecao !== 'com_reposicao') {
        throw erro('modo de seleção');
    }
    if (!m.drand || typeof m.drand !== 'object' || !Number.isSafeInteger(m.drand.rodada) || m.drand.rodada < 1) {
        throw erro('rodada do drand');
    }
}

// Confere tamanhos dentro dos dados de um evento (textos livres até MAX_MOTIVO caracteres).
function dadosEventoOk(dados) {
    let texto;
    try {
        texto = JSON.stringify(dados);
    } catch (e) {
        return false;
    }
    if (texto.length > MAX_DADOS_EVENTO) {
        return false;
    }
    let ok = true;
    (function percorrer(v, profundidade) {
        if (profundidade > 5) {
            ok = false;
        } else if (typeof v === 'string') {
            ok = ok && v.length <= MAX_MOTIVO;
        } else if (v && typeof v === 'object') {
            Object.keys(v).forEach(function (k) {
                percorrer(v[k], profundidade + 1);
            });
        }
    })(dados, 0);
    return ok;
}

// Confere o formato básico de um evento e devolve só os campos do protocolo.
function normalizarEvento(ev, i) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        throw new ErroHttp(400, 'Evento ' + (i + 1) + ' inválido.');
    }
    const ok =
        Number.isSafeInteger(ev.seq) &&
        typeof ev.quando_utc === 'string' && ev.quando_utc.length <= 40 &&
        typeof ev.tipo === 'string' && /^[a-z_]{1,40}$/.test(ev.tipo) &&
        ev.dados && typeof ev.dados === 'object' && !Array.isArray(ev.dados) && dadosEventoOk(ev.dados) &&
        ehHex64(ev.anterior) &&
        ehHex64(ev.hash);
    if (!ok) {
        throw new ErroHttp(400, 'Evento ' + (i + 1) + ' com formato inválido.');
    }
    return { seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior: ev.anterior, hash: ev.hash };
}

// Texto canônico de um evento (para comparar se um evento antigo foi alterado).
function canonicoEvento(ev) {
    return Auditoria.canonicalizar({ seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior: ev.anterior, hash: ev.hash });
}

/*
 * Valida um pacote completo com Auditoria.verificarPacote (sem internet: o beacon é conferido pela
 * assinatura BLS contra a chave pública fixa do drand). Recusa qualquer item INVÁLIDO.
 * Devolve { manifesto, beacon, sequencia, eventos } já normalizados.
 */
async function validarPacote(pacote) {
    if (!pacote || typeof pacote !== 'object' || Array.isArray(pacote)) {
        throw new ErroHttp(400, 'Envie o pacote de auditoria.');
    }
    if (pacote.formato !== Auditoria.FORMATO_PACOTE) {
        throw new ErroHttp(400, 'Formato do pacote desconhecido.');
    }
    if (!ehHex64(pacote.compromisso_sha256)) {
        throw new ErroHttp(400, 'Hash do compromisso inválido.');
    }
    if (typeof pacote.manifesto_canonico !== 'string' || !pacote.manifesto_canonico || pacote.manifesto_canonico.length > MAX_MANIFESTO) {
        throw new ErroHttp(400, 'Manifesto inválido.');
    }
    // Estrutura e limites do manifesto ANTES de qualquer verificação (ver validarManifesto).
    let manifestoBruto;
    try {
        manifestoBruto = JSON.parse(pacote.manifesto_canonico);
    } catch (erro) {
        throw new ErroHttp(400, 'Manifesto inválido: não é JSON.');
    }
    validarManifesto(manifestoBruto);

    // Beacon: nulo (rodada ainda não saiu) ou um objeto com os campos do drand.
    let beacon = null;
    if (pacote.beacon !== null && pacote.beacon !== undefined) {
        const b = pacote.beacon;
        const ok = b && typeof b === 'object' && Number.isSafeInteger(b.round) && ehHex64(b.randomness) &&
            typeof b.signature === 'string' && /^[0-9a-f]{2,512}$/.test(b.signature);
        if (!ok) {
            throw new ErroHttp(400, 'Beacon do drand com formato inválido.');
        }
        beacon = {
            round: b.round,
            randomness: b.randomness,
            signature: b.signature,
            fonte: typeof b.fonte === 'string' ? b.fonte.slice(0, 300) : undefined,
            coletado_em_utc: typeof b.coletado_em_utc === 'string' ? b.coletado_em_utc.slice(0, 40) : undefined
        };
        // Tira campos vazios (canonicalizar não aceita undefined).
        Object.keys(beacon).forEach(function (k) {
            if (beacon[k] === undefined) {
                delete beacon[k];
            }
        });
    }

    // Sequência: nula até sair o beacon; depois, lista de inteiros.
    let sequencia = null;
    if (pacote.sequencia !== null && pacote.sequencia !== undefined) {
        if (!Array.isArray(pacote.sequencia) || pacote.sequencia.length > 200000 || !pacote.sequencia.every(Number.isSafeInteger)) {
            throw new ErroHttp(400, 'Sequência com formato inválido.');
        }
        sequencia = pacote.sequencia.slice();
    }

    const brutos = pacote.eventos === undefined || pacote.eventos === null ? [] : pacote.eventos;
    if (!Array.isArray(brutos) || brutos.length > MAX_EVENTOS) {
        throw new ErroHttp(400, 'Lista de eventos inválida.');
    }
    const eventos = brutos.map(normalizarEvento);

    // Regra extra do servidor: sem beacon não pode haver sequência nem sorteio/anulação
    // (o verificarPacote só confere os números quando o beacon existe).
    if (!beacon) {
        if (sequencia) {
            throw new ErroHttp(400, 'Não pode haver sequência antes do número público do drand.');
        }
        if (eventos.some(function (ev) { return ev.tipo === 'sorteio' || ev.tipo === 'anulacao'; })) {
            throw new ErroHttp(400, 'Não pode haver sorteio antes do número público do drand.');
        }
    }

    // A conferência completa, com o mesmo código do verificador público.
    let verificacao;
    try {
        verificacao = await Auditoria.verificarPacote({
            formato: pacote.formato,
            compromisso_sha256: pacote.compromisso_sha256,
            manifesto_canonico: pacote.manifesto_canonico,
            beacon: beacon,
            sequencia: sequencia,
            eventos: eventos
        });
    } catch (erro) {
        // Ex.: números não inteiros nos dados de um evento (a canonicalização recusa).
        throw new ErroHttp(400, 'Pacote inválido: ' + String(erro.message || erro).slice(0, 200));
    }
    const invalidos = verificacao.itens.filter(function (item) {
        return item.situacao === Auditoria.SITUACAO.INVALIDO;
    });
    if (invalidos.length || !verificacao.manifesto) {
        throw new ErroHttp(400, 'Pacote recusado: ' + (invalidos.map(function (i) { return i.titulo; }).join('; ') || 'manifesto inválido') + '.');
    }

    // Campos do manifesto que o servidor usa.
    const manifesto = verificacao.manifesto;
    const okManifesto = manifesto && typeof manifesto.id_sorteio === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(manifesto.id_sorteio) &&
        manifesto.drand && Number.isSafeInteger(manifesto.drand.rodada) && manifesto.drand.rodada > 0 &&
        manifesto.textos && typeof manifesto.textos === 'object';
    if (!okManifesto) {
        throw new ErroHttp(400, 'Manifesto sem os campos obrigatórios.');
    }

    return { manifesto: manifesto, beacon: beacon, sequencia: sequencia, eventos: eventos };
}

module.exports = { Auditoria, validarPacote, validarManifesto, canonicoEvento };
