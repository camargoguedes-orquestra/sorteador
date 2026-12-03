/*
 * rotas/sorteios.js — registro do compromisso, atualização do pacote e envio de vídeos.
 *
 *   POST /api/sorteios                                  registra o compromisso
 *   PUT  /api/sorteios/:compromisso                     acrescenta eventos / beacon (Bearer)
 *   PUT  /api/sorteios/:compromisso/videos/:sha256      envia um vídeo (Bearer)
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { transacao } = require('../banco.js');
const { Auditoria, validarPacote, canonicoEvento } = require('../protocolo.js');
const { ErroHttp, responderJson, responderSemLerCorpo, lerCorpoJson, ehHex64, ehEmail, sha256Texto, iguaisTempoConstante, UM_DIA_MS, iso, registrarLog } = require('../util.js');
const comum = require('./comum.js');

const LIMITE_JSON = 2 * 1024 * 1024; // 2 MB

// Grava os eventos novos (a partir da posição "desde") de um sorteio.
function inserirEventos(banco, sorteioId, eventos, desde, agora) {
    const inserir = banco.prepare('INSERT INTO eventos (sorteio_id, seq, quando_utc, tipo, dados_json, anterior, hash, recebido_em_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = desde; i < eventos.length; i++) {
        const ev = eventos[i];
        inserir.run(sorteioId, ev.seq, ev.quando_utc, ev.tipo, JSON.stringify(ev.dados), ev.anterior, ev.hash, agora);
    }
}

// ---------- POST /api/sorteios ----------

async function registrar(ctx, req, res) {
    const { banco, config } = ctx;
    const corpo = await lerCorpoJson(req, LIMITE_JSON);

    // Campos simples primeiro (respostas rápidas para erros óbvios).
    if (!ehHex64(corpo.token_gestao_sha256)) {
        throw new ErroHttp(400, 'token_gestao_sha256 inválido (esperado SHA-256 em hexadecimal).');
    }
    if (typeof corpo.guardar_videos !== 'boolean') {
        throw new ErroHttp(400, 'Informe guardar_videos (verdadeiro ou falso).');
    }
    let email = null;
    if (corpo.email !== undefined && corpo.email !== null && String(corpo.email).trim() !== '') {
        email = String(corpo.email).trim();
        if (!ehEmail(email)) {
            throw new ErroHttp(400, 'E-mail inválido.');
        }
    }
    /*
     * link_gestao: usado só para o e-mail e nunca gravado. Precisa ser exatamente
     * URL_PUBLICA/gestao.html#t=<token> e o token precisa bater com token_gestao_sha256
     * (assim ninguém usa o servidor para mandar links arbitrários por e-mail).
     */
    let linkGestao = null;
    if (corpo.link_gestao !== undefined && corpo.link_gestao !== null && corpo.link_gestao !== '') {
        const prefixo = config.urlPublica + '/gestao.html#t=';
        const link = String(corpo.link_gestao);
        const token = link.startsWith(prefixo) ? link.slice(prefixo.length) : '';
        if (!ehHex64(token) || !iguaisTempoConstante(sha256Texto(token), corpo.token_gestao_sha256)) {
            throw new ErroHttp(400, 'link_gestao inválido.');
        }
        linkGestao = link;
    }

    // Conferência completa do pacote com o mesmo código do verificador.
    const v = await validarPacote(corpo.pacote);
    const compromisso = corpo.pacote.compromisso_sha256;
    const agoraMs = ctx.agora();
    const agora = iso(agoraMs);
    const horarioRodada = Auditoria.horarioDaRodada(v.manifesto.drand.rodada);

    // Tudo síncrono dentro da transação: nenhuma outra requisição entra no meio.
    const resultado = transacao(banco, function () {
        const existente = banco.prepare('SELECT * FROM sorteios WHERE compromisso_sha256 = ?').get(compromisso);
        if (existente) {
            if (existente.auditoria_apagada_em) {
                throw new ErroHttp(410, 'O prazo deste sorteio terminou e os dados foram apagados.');
            }
            // Idempotência: mesmo compromisso + mesmo token = mesma resposta; outro token = conflito.
            if (iguaisTempoConstante(existente.token_gestao_sha256, corpo.token_gestao_sha256)) {
                return { situacao: 200, sorteio: existente };
            }
            throw new ErroHttp(409, 'Este compromisso já foi registrado por outra pessoa (com outro token de gestão). Se foi você, use o link de gestão salvo naquele navegador.');
        }
        if (banco.prepare('SELECT 1 FROM sorteios WHERE token_gestao_sha256 = ?').get(corpo.token_gestao_sha256)) {
            throw new ErroHttp(409, 'Este token de gestão já está em uso em outro sorteio. Gere um novo.');
        }
        const textos = v.manifesto.textos || {};
        const r = banco.prepare(
            `INSERT INTO sorteios (compromisso_sha256, id_sorteio, titulo, grupo, manifesto_canonico, rodada, horario_rodada_utc,
                beacon_json, sequencia_json, token_gestao_sha256, email, guardar_videos, registrado_em_utc,
                registrado_antes_da_rodada, videos_expiram_em, auditoria_expira_em, atualizado_em_utc,
                videos_expiram_gratis, auditoria_original)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            compromisso,
            v.manifesto.id_sorteio,
            String(textos.titulo || '').slice(0, 200),
            String(textos.grupo || '').slice(0, 200),
            corpo.pacote.manifesto_canonico,
            v.manifesto.drand.rodada,
            iso(horarioRodada),
            v.beacon ? JSON.stringify(v.beacon) : null,
            v.sequencia ? JSON.stringify(v.sequencia) : null,
            corpo.token_gestao_sha256,
            email,
            corpo.guardar_videos ? 1 : 0,
            agora,
            // Registro (relógio do SERVIDOR) anterior ao horário nominal da rodada do drand.
            agoraMs < horarioRodada ? 1 : 0,
            corpo.guardar_videos ? iso(agoraMs + config.diasVideosGratis * UM_DIA_MS) : null,
            iso(agoraMs + config.diasAuditoria * UM_DIA_MS),
            agora,
            // Prazos originais: base do recálculo quando há pagamentos e estornos.
            corpo.guardar_videos ? iso(agoraMs + config.diasVideosGratis * UM_DIA_MS) : null,
            iso(agoraMs + config.diasAuditoria * UM_DIA_MS)
        );
        const id = Number(r.lastInsertRowid);
        inserirEventos(banco, id, v.eventos, 0, agora);
        return { situacao: 201, sorteio: banco.prepare('SELECT * FROM sorteios WHERE id = ?').get(id) };
    });

    if (resultado.situacao === 201) {
        registrarLog('info', 'Sorteio registrado', { compromisso: compromisso.slice(0, 12), antes_da_rodada: !!resultado.sorteio.registrado_antes_da_rodada });
        if (email) {
            // Não espera o e-mail: falha de SMTP não atrasa nem derruba o registro.
            ctx.correio.emailRegistro(resultado.sorteio, linkGestao);
        }
    }
    responderJson(res, resultado.situacao, comum.respostaRegistro(ctx, resultado.sorteio));
}

// ---------- PUT /api/sorteios/:compromisso ----------

async function atualizar(ctx, req, res, params, url) {
    const { banco } = ctx;
    const compromisso = params[0];
    const s = comum.sorteioPorCompromisso(ctx, compromisso);
    comum.autenticarSorteio(req, url, s);

    const corpo = await lerCorpoJson(req, LIMITE_JSON);
    const pacote = corpo.pacote;
    if (!pacote || typeof pacote !== 'object' || pacote.compromisso_sha256 !== compromisso) {
        throw new ErroHttp(400, 'O pacote não é deste compromisso.');
    }
    if (pacote.manifesto_canonico !== s.manifesto_canonico) {
        throw new ErroHttp(409, 'O manifesto não pode mudar depois do registro.');
    }
    // Validação completa: corrente de hashes, beacon autêntico (BLS) e sequência sem nenhum INVÁLIDO.
    const v = await validarPacote(pacote);

    // Os eventos já gravados precisam continuar idênticos (só se acrescenta no fim).
    const gravados = comum.eventosDoSorteio(ctx, s.id);
    if (v.eventos.length < gravados.length) {
        throw new ErroHttp(409, 'Eventos já registrados não podem ser apagados.');
    }
    for (let i = 0; i < gravados.length; i++) {
        if (canonicoEvento(v.eventos[i]) !== canonicoEvento(gravados[i])) {
            throw new ErroHttp(409, 'O evento ' + (i + 1) + ' já registrado não pode ser alterado.');
        }
    }
    // O beacon e a sequência, uma vez gravados, também não mudam.
    const beaconGravado = s.beacon_json ? JSON.parse(s.beacon_json) : null;
    if (beaconGravado) {
        const igual = v.beacon && v.beacon.round === beaconGravado.round && v.beacon.randomness === beaconGravado.randomness && v.beacon.signature === beaconGravado.signature;
        if (!igual) {
            throw new ErroHttp(409, 'O número público do drand já registrado não pode mudar.');
        }
    }
    if (s.sequencia_json && JSON.stringify(v.sequencia) !== s.sequencia_json) {
        throw new ErroHttp(409, 'A sequência já registrada não pode mudar.');
    }

    const agora = iso(ctx.agora());
    const total = transacao(banco, function () {
        // Confere de novo dentro da transação (outra requisição pode ter gravado durante a validação).
        const atual = banco.prepare('SELECT COUNT(*) AS n FROM eventos WHERE sorteio_id = ?').get(s.id).n;
        const beaconAtual = banco.prepare('SELECT beacon_json FROM sorteios WHERE id = ?').get(s.id).beacon_json;
        if (atual !== gravados.length || beaconAtual !== s.beacon_json) {
            throw new ErroHttp(409, 'O sorteio foi atualizado ao mesmo tempo por outra requisição. Tente de novo.');
        }
        inserirEventos(banco, s.id, v.eventos, gravados.length, agora);
        if (!s.beacon_json && v.beacon) {
            banco.prepare('UPDATE sorteios SET beacon_json = ?, sequencia_json = ? WHERE id = ?').run(JSON.stringify(v.beacon), JSON.stringify(v.sequencia), s.id);
        }
        banco.prepare('UPDATE sorteios SET atualizado_em_utc = ? WHERE id = ?').run(agora, s.id);
        return v.eventos.length;
    });
    responderJson(res, 200, { ok: true, eventos: total });
}

// ---------- PUT /api/sorteios/:compromisso/videos/:sha256 ----------

/*
 * Nome do arquivo para exibir/baixar: só letras, números, espaço, ponto, hífen e sublinhado.
 * A extensão do nome recebido é descartada: o nome final sempre termina com .mp4 ou .webm,
 * conforme o tipo DETECTADO pelo conteúdo (bytes mágicos).
 */
function nomeSeguro(bruto, extensao, padrao) {
    let nome = String(bruto || '');
    try {
        nome = decodeURIComponent(nome);
    } catch (erro) {
        // fica como veio
    }
    nome = nome.split(/[\\/]/).pop().normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, '_');
    nome = nome.replace(/\.[^.]*$/, '').replace(/^[.\s]+/, '').trim().slice(0, 110);
    return (nome || padrao) + '.' + extensao;
}

/*
 * Tipo do vídeo pelos primeiros bytes (não confia no Content-Type nem no nome):
 *   MP4:  "ftyp" nos bytes 4 a 8;   WebM: EBML 1A 45 DF A3 no início.
 * Assim o servidor não serve para hospedar outros tipos de arquivo.
 */
function tipoPorBytesMagicos(inicio) {
    if (inicio.length >= 8 && inicio.subarray(4, 8).toString('latin1') === 'ftyp') {
        return 'mp4';
    }
    if (inicio.length >= 4 && inicio[0] === 0x1a && inicio[1] === 0x45 && inicio[2] === 0xdf && inicio[3] === 0xa3) {
        return 'webm';
    }
    return null;
}

/*
 * Recebe o corpo binário gravando num arquivo temporário e calculando o SHA-256 ao mesmo tempo.
 * Confere os bytes mágicos assim que chegam os 12 primeiros bytes e conta os bytes durante o
 * recebimento, abortando assim que passar do limite.
 */
function receberArquivo(req, caminhoTemporario, limiteBytes) {
    return new Promise(function (resolver, rejeitar) {
        const hash = crypto.createHash('sha256');
        const saida = fs.createWriteStream(caminhoTemporario, { flags: 'wx', mode: 0o640 });
        let total = 0;
        let inicio = Buffer.alloc(0);
        let tipo = null;
        let terminou = false;

        function falhar(erro) {
            if (terminou) {
                return;
            }
            terminou = true;
            saida.destroy();
            fs.unlink(caminhoTemporario, function () {});
            rejeitar(erro);
        }

        req.on('data', function (pedaco) {
            if (terminou) {
                return;
            }
            total += pedaco.length;
            if (total > limiteBytes) {
                falhar(new ErroHttp(413, 'O vídeo passa do tamanho máximo permitido.'));
                return;
            }
            if (!tipo && inicio.length < 12) {
                inicio = Buffer.concat([inicio, pedaco.subarray(0, 12 - inicio.length)]);
                if (inicio.length >= 12) {
                    tipo = tipoPorBytesMagicos(inicio);
                    if (!tipo) {
                        falhar(new ErroHttp(415, 'O arquivo não é um vídeo MP4 ou WebM.'));
                        return;
                    }
                }
            }
            hash.update(pedaco);
            // Respeita a velocidade do disco (pausa a leitura se o buffer encher).
            if (!saida.write(pedaco)) {
                req.pause();
                saida.once('drain', function () {
                    req.resume();
                });
            }
        });
        req.on('end', function () {
            if (terminou) {
                return;
            }
            if (!tipo) {
                tipo = tipoPorBytesMagicos(inicio);
                if (!tipo) {
                    falhar(new ErroHttp(415, 'O arquivo não é um vídeo MP4 ou WebM.'));
                    return;
                }
            }
            saida.end(function () {
                if (terminou) {
                    return;
                }
                terminou = true;
                resolver({ bytes: total, sha256: hash.digest('hex'), tipo: tipo });
            });
        });
        req.on('error', falhar);
        req.on('close', function () {
            if (!req.complete) {
                falhar(new ErroHttp(400, 'Envio interrompido.'));
            }
        });
        saida.on('error', falhar);
    });
}

// Dia (UTC) para a cota por IP.
function diaUtc(ms) {
    return iso(ms).slice(0, 10);
}

/*
 * Reserva espaço para o envio DENTRO de uma transação (dois envios em paralelo não passam juntos
 * pelo limite): confere o limite do sorteio, o total do servidor (MAX_GB_TOTAL) e a cota do IP
 * no dia (MAX_MB_IP_DIA), contando vídeos guardados + reservas em andamento.
 * A cota do IP conta o que foi TENTADO (mesmo que o envio falhe), para conter abuso.
 */
function reservarEspaco(ctx, sorteioId, ip, bytes, agoraMs) {
    const { banco, config } = ctx;
    return transacao(banco, function () {
        const doSorteio = banco.prepare(
            'SELECT (SELECT COALESCE(SUM(bytes), 0) FROM videos WHERE sorteio_id = ? AND apagado_em IS NULL) + (SELECT COALESCE(SUM(bytes), 0) FROM reservas_video WHERE sorteio_id = ?) AS n'
        ).get(sorteioId, sorteioId).n;
        if (doSorteio + bytes > config.maxBytesSorteio) {
            throw new ErroHttp(413, 'O espaço total de vídeos deste sorteio acabou.');
        }
        const total = banco.prepare(
            'SELECT (SELECT COALESCE(SUM(bytes), 0) FROM videos WHERE apagado_em IS NULL) + (SELECT COALESCE(SUM(bytes), 0) FROM reservas_video) AS n'
        ).get().n;
        if (total + bytes > config.maxBytesTotal) {
            registrarLog('aviso', 'Espaço total de vídeos do servidor esgotado (MAX_GB_TOTAL)');
            throw new ErroHttp(507, 'O servidor está sem espaço para vídeos no momento. Tente mais tarde.');
        }
        const dia = diaUtc(agoraMs);
        const doIp = (banco.prepare('SELECT bytes FROM envios_por_ip WHERE ip = ? AND dia = ?').get(ip, dia) || { bytes: 0 }).bytes;
        if (doIp + bytes > config.maxBytesIpDia) {
            throw new ErroHttp(429, 'Limite diário de envio de vídeos atingido para esta conexão. Tente amanhã.');
        }
        banco.prepare('INSERT INTO envios_por_ip (ip, dia, bytes) VALUES (?, ?, ?) ON CONFLICT (ip, dia) DO UPDATE SET bytes = bytes + excluded.bytes').run(ip, dia, bytes);
        const r = banco.prepare('INSERT INTO reservas_video (sorteio_id, ip, bytes, criado_em_utc) VALUES (?, ?, ?, ?)').run(sorteioId, ip, bytes, iso(agoraMs));
        return Number(r.lastInsertRowid);
    });
}

async function enviarVideo(ctx, req, res, params, url) {
    const { banco, config } = ctx;
    const compromisso = params[0];
    const sha256 = params[1];
    const s = comum.sorteioPorCompromisso(ctx, compromisso);
    comum.autenticarSorteio(req, url, s);

    if (!s.guardar_videos) {
        throw new ErroHttp(403, 'Este sorteio foi registrado sem guardar vídeos no servidor.');
    }
    // Precisa existir um evento "video" com este SHA-256 já gravado na corrente.
    const eventoVideo = comum.eventosDoSorteio(ctx, s.id).find(function (ev) {
        return ev.tipo === 'video' && ev.dados && ev.dados.sha256 === sha256;
    });
    if (!eventoVideo) {
        throw new ErroHttp(400, 'Nenhum evento de vídeo com este SHA-256 foi registrado. Envie o pacote antes do vídeo.');
    }
    const agoraMs = ctx.agora();
    if (!s.videos_expiram_em || Date.parse(s.videos_expiram_em) <= agoraMs) {
        throw new ErroHttp(410, 'O prazo para guardar vídeos deste sorteio já terminou.');
    }
    // Exatamente video/mp4 ou video/webm (sem parâmetros), como o site envia.
    const tipoDeclarado = String(req.headers['content-type'] || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(comum.TIPOS_VIDEO, tipoDeclarado)) {
        throw new ErroHttp(415, 'Envie o vídeo como video/mp4 ou video/webm.');
    }

    // Idempotente: o mesmo vídeo já guardado não é recebido de novo.
    const jaGuardado = banco.prepare('SELECT bytes FROM videos WHERE sorteio_id = ? AND sha256 = ? AND apagado_em IS NULL').get(s.id, sha256);
    if (jaGuardado) {
        responderSemLerCorpo(req, res, 200, { ok: true, sha256: sha256, bytes: jaGuardado.bytes });
        return;
    }

    // O tamanho precisa ser declarado (Content-Length): é ele que se reserva antes de receber.
    const textoTamanho = req.headers['content-length'];
    if (textoTamanho === undefined || !/^\d{1,15}$/.test(String(textoTamanho))) {
        throw new ErroHttp(411, 'Informe o tamanho do vídeo (Content-Length).');
    }
    const declarado = Number(textoTamanho);
    if (declarado < 12) {
        throw new ErroHttp(415, 'O arquivo não é um vídeo MP4 ou WebM.');
    }
    if (declarado > config.maxBytesVideo) {
        throw new ErroHttp(413, 'O vídeo passa do tamanho máximo permitido.');
    }
    const reserva = reservarEspaco(ctx, s.id, req.ipCliente || 'desconhecido', declarado, agoraMs);

    try {
        // Grava num temporário na pasta do sorteio e só renomeia se o SHA-256 conferir.
        const pasta = path.dirname(comum.caminhoVideo(config, compromisso, sha256, 'mp4'));
        fs.mkdirSync(pasta, { recursive: true, mode: 0o750 });
        const temporario = path.join(pasta, '.envio-' + crypto.randomUUID());
        const recebido = await receberArquivo(req, temporario, declarado);
        if (recebido.sha256 !== sha256) {
            fs.unlinkSync(temporario);
            throw new ErroHttp(400, 'O SHA-256 do arquivo recebido não confere com o informado.');
        }
        // Extensão e tipo de conteúdo pelo tipo DETECTADO, não pelo declarado.
        const extensao = recebido.tipo;
        const destino = comum.caminhoVideo(config, compromisso, sha256, extensao);
        fs.renameSync(temporario, destino);
        const arquivo = nomeSeguro(req.headers['x-arquivo'] || eventoVideo.dados.arquivo, extensao, 'video-' + sha256.slice(0, 8));
        transacao(banco, function () {
            banco.prepare(
                `INSERT INTO videos (sorteio_id, sha256, arquivo, extensao, tipo_conteudo, bytes, recebido_em_utc)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (sorteio_id, sha256) DO UPDATE SET arquivo = excluded.arquivo, extensao = excluded.extensao,
                     tipo_conteudo = excluded.tipo_conteudo, bytes = excluded.bytes, recebido_em_utc = excluded.recebido_em_utc, apagado_em = NULL`
            ).run(s.id, sha256, arquivo, extensao, comum.CONTEUDO_POR_EXTENSAO[extensao], recebido.bytes, iso(agoraMs));
            banco.prepare('DELETE FROM reservas_video WHERE id = ?').run(reserva);
        });
        registrarLog('info', 'Vídeo recebido', { compromisso: compromisso.slice(0, 12), bytes: recebido.bytes });
        responderJson(res, 201, { ok: true, sha256: sha256, bytes: recebido.bytes });
    } finally {
        // Libera a reserva (se ainda existir) em qualquer caso.
        banco.prepare('DELETE FROM reservas_video WHERE id = ?').run(reserva);
    }
}

module.exports = { registrar, atualizar, enviarVideo, nomeSeguro, tipoPorBytesMagicos };
