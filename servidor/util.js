/*
 * util.js — utilidades compartilhadas: respostas JSON, leitura de corpo com limite, validações,
 * hash do token, comparação em tempo constante, IP do cliente, limite de requisições e log.
 */
'use strict';

const crypto = require('node:crypto');

// ---------- erros HTTP ----------

/*
 * Erro "esperado" que vira resposta para o cliente com a mensagem em português.
 * Qualquer outro erro é tratado como interno: o cliente recebe só "Erro interno".
 */
class ErroHttp extends Error {
    constructor(situacao, mensagem, extra) {
        super(mensagem);
        this.situacao = situacao;
        this.extra = extra || null;
    }
}

// ---------- respostas ----------

// Cabeçalhos que vão em toda resposta da API. O CORS é decidido por requisição em app.js
// (só a origem de URL_PUBLICA e "null").
const CABECALHOS_API = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store'
};

// Envia um objeto como JSON com a situação HTTP indicada.
function responderJson(res, situacao, objeto, cabecalhosExtras) {
    if (res.headersSent) {
        return;
    }
    const corpo = JSON.stringify(objeto);
    res.writeHead(situacao, Object.assign({}, CABECALHOS_API, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(corpo)
    }, cabecalhosExtras || {}));
    res.end(corpo);
}

// Resposta de erro no formato do contrato: {ok: false, erro}.
function responderErro(res, situacao, mensagem, cabecalhosExtras) {
    responderJson(res, situacao, { ok: false, erro: mensagem }, cabecalhosExtras);
}

/*
 * Responde sem ter lido o corpo da requisição (ex.: recusa antes de receber um vídeo).
 * Fecha a conexão depois da resposta e descarta o que ainda chegar, para não misturar com a
 * próxima requisição na mesma conexão.
 */
function responderSemLerCorpo(req, res, situacao, objeto) {
    responderJson(res, situacao, objeto, { Connection: 'close' });
    req.resume();
}

// ---------- leitura do corpo ----------

/*
 * Lê o corpo inteiro como texto, contando os bytes enquanto chegam e abortando se passar do limite.
 * Recusa já pelo Content-Length quando ele vem maior que o limite.
 */
function lerCorpoTexto(req, limiteBytes) {
    return new Promise(function (resolver, rejeitar) {
        const declarado = Number(req.headers['content-length']);
        if (Number.isFinite(declarado) && declarado > limiteBytes) {
            rejeitar(new ErroHttp(413, 'Conteúdo grande demais.'));
            return;
        }
        const partes = [];
        let total = 0;
        let encerrado = false;
        req.on('data', function (pedaco) {
            if (encerrado) {
                return;
            }
            total += pedaco.length;
            if (total > limiteBytes) {
                encerrado = true;
                rejeitar(new ErroHttp(413, 'Conteúdo grande demais.'));
                return;
            }
            partes.push(pedaco);
        });
        req.on('end', function () {
            if (!encerrado) {
                encerrado = true;
                resolver(Buffer.concat(partes).toString('utf8'));
            }
        });
        req.on('error', function (erro) {
            if (!encerrado) {
                encerrado = true;
                rejeitar(erro);
            }
        });
    });
}

// Lê e interpreta um corpo JSON (precisa ser um objeto).
async function lerCorpoJson(req, limiteBytes) {
    /*
     * Exatamente "application/json" (com no máximo "; charset=utf-8"). Tipos "simples" como
     * text/plain ou variações não passam: um site de terceiros não consegue mandar JSON para a API
     * sem a pré-verificação de CORS (que só libera a origem do próprio site).
     */
    const tipo = String(req.headers['content-type'] || '').trim().toLowerCase();
    if (!/^application\/json(\s*;\s*charset="?utf-8"?)?$/.test(tipo)) {
        throw new ErroHttp(415, 'Envie o corpo como application/json.');
    }
    const texto = await lerCorpoTexto(req, limiteBytes);
    let objeto;
    try {
        objeto = JSON.parse(texto);
    } catch (erro) {
        throw new ErroHttp(400, 'JSON inválido.');
    }
    if (!objeto || typeof objeto !== 'object' || Array.isArray(objeto)) {
        throw new ErroHttp(400, 'O corpo precisa ser um objeto JSON.');
    }
    return objeto;
}

// ---------- validações ----------

const RE_HEX64 = /^[0-9a-f]{64}$/;

// Confere se é um hash SHA-256 em hexadecimal minúsculo (64 caracteres).
function ehHex64(valor) {
    return typeof valor === 'string' && RE_HEX64.test(valor);
}

// Validação simples de e-mail (a confirmação real é a entrega).
function ehEmail(valor) {
    return typeof valor === 'string' && valor.length <= 254 && /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/.test(valor);
}

// ---------- token de gestão ----------

// SHA-256 (hex) de um texto.
function sha256Texto(texto) {
    return crypto.createHash('sha256').update(String(texto), 'utf8').digest('hex');
}

// Compara dois textos em tempo constante (não revela onde está a diferença).
function iguaisTempoConstante(a, b) {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) {
        // Compara mesmo assim para gastar o mesmo tempo, mas o resultado é falso.
        crypto.timingSafeEqual(ba, ba);
        return false;
    }
    return crypto.timingSafeEqual(ba, bb);
}

/*
 * Extrai o token de gestão do cabeçalho Authorization: Bearer <token>. Nunca da URL (a URL vai para
 * históricos, registros de proxy e cabeçalho Referer): os downloads usam um ticket curto.
 * O token é gerado pelo navegador: 32 bytes em hexadecimal (64 caracteres).
 */
function lerToken(req) {
    const cabecalho = String(req.headers.authorization || '');
    let token = '';
    const m = /^Bearer\s+(\S+)$/i.exec(cabecalho);
    if (m) {
        token = m[1];
    }
    if (!token) {
        throw new ErroHttp(401, 'Informe o token de gestão.');
    }
    if (!ehHex64(token)) {
        throw new ErroHttp(401, 'Token de gestão inválido.');
    }
    return token;
}

// ---------- IP do cliente ----------

/*
 * O IP real vem do X-Forwarded-For posto pelo proxy (Caddy do contêiner web). Só o ÚLTIMO salto é
 * confiável: os anteriores podem ter sido inventados pelo próprio cliente.
 */
function ipDoCliente(req) {
    const xff = String(req.headers['x-forwarded-for'] || '');
    if (xff) {
        const partes = xff.split(',').map(function (p) {
            return p.trim();
        }).filter(Boolean);
        if (partes.length) {
            return partes[partes.length - 1].slice(0, 64);
        }
    }
    return (req.socket && req.socket.remoteAddress) || 'desconhecido';
}

// ---------- limite de requisições ----------

/*
 * Limite simples em memória: no máximo "maximo" requisições por IP a cada janela de "janelaMs".
 * Reinicia com o processo (suficiente para conter abusos em um único contêiner).
 */
function criarLimitador(maximo, janelaMs) {
    const contagens = new Map(); // ip -> { inicio, total }
    return {
        // Devolve 0 se pode passar; senão, quantos segundos esperar.
        verificar: function (ip, agoraMs) {
            let c = contagens.get(ip);
            if (!c || agoraMs - c.inicio >= janelaMs) {
                c = { inicio: agoraMs, total: 0 };
                contagens.set(ip, c);
            }
            c.total++;
            if (c.total > maximo) {
                return Math.max(1, Math.ceil((c.inicio + janelaMs - agoraMs) / 1000));
            }
            return 0;
        },
        // Tira da memória as janelas que já acabaram.
        limpar: function (agoraMs) {
            for (const [ip, c] of contagens) {
                if (agoraMs - c.inicio >= janelaMs) {
                    contagens.delete(ip);
                }
            }
        }
    };
}

// ---------- datas ----------

const UM_DIA_MS = 24 * 60 * 60 * 1000;

function iso(ms) {
    return new Date(ms).toISOString();
}

// ---------- privacidade nos registros ----------

// "maria.silva@exemplo.com" -> "m***@exemplo.com" (para logs e tabela de e-mails).
function mascararEmail(email) {
    const texto = String(email || '');
    const arroba = texto.lastIndexOf('@');
    if (arroba < 1) {
        return '***';
    }
    return texto[0] + '***' + texto.slice(arroba);
}

// Log em uma linha JSON (vai para a saída do contêiner). Nunca passe tokens, e-mails ou cartões.
function registrarLog(nivel, mensagem, extra) {
    const linha = Object.assign({ quando: new Date().toISOString(), nivel: nivel, mensagem: mensagem }, extra || {});
    if (process.env.SORTEADOR_SILENCIOSO === '1' && nivel !== 'erro') {
        return;
    }
    (nivel === 'erro' ? console.error : console.log)(JSON.stringify(linha));
}

module.exports = {
    ErroHttp,
    CABECALHOS_API,
    responderJson,
    responderErro,
    responderSemLerCorpo,
    lerCorpoTexto,
    lerCorpoJson,
    ehHex64,
    ehEmail,
    sha256Texto,
    iguaisTempoConstante,
    lerToken,
    ipDoCliente,
    criarLimitador,
    UM_DIA_MS,
    iso,
    mascararEmail,
    registrarLog
};
