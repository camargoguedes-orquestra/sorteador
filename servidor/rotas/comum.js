/*
 * rotas/comum.js — funções usadas por várias rotas: busca do sorteio, autenticação pelo token de
 * gestão, caminho seguro dos vídeos e montagem das respostas.
 */
'use strict';

const path = require('node:path');
const { Auditoria } = require('../protocolo.js');
const { ErroHttp, ehHex64, sha256Texto, iguaisTempoConstante, lerToken } = require('../util.js');

// Extensões aceitas para vídeo, pelo Content-Type recebido.
const TIPOS_VIDEO = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
const CONTEUDO_POR_EXTENSAO = { mp4: 'video/mp4', webm: 'video/webm' };

/*
 * Caminho do arquivo de vídeo: <DIRETORIO_DADOS>/videos/<compromisso>/<sha256>.<ext>.
 * Nunca usa texto livre do cliente: compromisso e sha256 são conferidos (64 hex) e a extensão
 * vem de uma lista fixa. Mesmo assim, confere que o resultado fica dentro da pasta de vídeos.
 */
function pastaVideos(config) {
    return path.resolve(config.diretorioDados, 'videos');
}

function caminhoVideo(config, compromisso, sha256, extensao) {
    if (!ehHex64(compromisso) || !ehHex64(sha256) || !CONTEUDO_POR_EXTENSAO[extensao]) {
        throw new Error('Parâmetros de caminho inválidos');
    }
    const base = pastaVideos(config);
    const caminho = path.resolve(base, compromisso, sha256 + '.' + extensao);
    if (!caminho.startsWith(base + path.sep)) {
        throw new Error('Caminho fora da pasta de vídeos');
    }
    return caminho;
}

/*
 * Content-Disposition com o nome do arquivo: versão ASCII + versão UTF-8 (RFC 5987).
 * tipo: 'attachment' (baixar) ou 'inline' (assistir na página).
 */
function disposicao(nome, tipo) {
    const ascii = nome.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_') || 'video';
    return (tipo || 'attachment') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(nome);
}

// Busca o sorteio pelo compromisso (404 se não existe; 410 se a auditoria já foi apagada).
function sorteioPorCompromisso(ctx, compromisso) {
    const s = ctx.banco.prepare('SELECT * FROM sorteios WHERE compromisso_sha256 = ?').get(compromisso);
    if (!s) {
        throw new ErroHttp(404, 'Sorteio não encontrado.');
    }
    if (s.auditoria_apagada_em) {
        throw new ErroHttp(410, 'O prazo deste sorteio terminou e os dados foram apagados.');
    }
    return s;
}

// Confere o token Bearer contra o hash gravado do sorteio (comparação em tempo constante).
function autenticarSorteio(req, url, sorteio) {
    const token = lerToken(req);
    if (!iguaisTempoConstante(sha256Texto(token), sorteio.token_gestao_sha256)) {
        throw new ErroHttp(403, 'Token de gestão não confere com este sorteio.');
    }
}

/*
 * Encontra o sorteio pelo token de gestão (rotas /api/gestao, que não têm o compromisso na URL).
 * A busca é pelo SHA-256 do token (o token em si nunca é gravado) e a comparação final é em tempo
 * constante. O token só é aceito no cabeçalho Authorization.
 */
function sorteioPorToken(ctx, req) {
    const token = lerToken(req);
    const hash = sha256Texto(token);
    const s = ctx.banco.prepare('SELECT * FROM sorteios WHERE token_gestao_sha256 = ?').get(hash);
    if (!s || !iguaisTempoConstante(hash, s.token_gestao_sha256)) {
        throw new ErroHttp(401, 'Token de gestão não reconhecido.');
    }
    if (s.auditoria_apagada_em) {
        throw new ErroHttp(410, 'O prazo deste sorteio terminou e os dados foram apagados.');
    }
    return s;
}

// Eventos gravados, na ordem, no formato do protocolo.
function eventosDoSorteio(ctx, sorteioId) {
    return ctx.banco.prepare('SELECT seq, quando_utc, tipo, dados_json, anterior, hash FROM eventos WHERE sorteio_id = ? ORDER BY seq').all(sorteioId).map(function (e) {
        return { seq: e.seq, quando_utc: e.quando_utc, tipo: e.tipo, dados: JSON.parse(e.dados_json), anterior: e.anterior, hash: e.hash };
    });
}

// Vídeos ainda guardados (não apagados).
function videosDoSorteio(ctx, sorteioId) {
    return ctx.banco.prepare('SELECT sha256, arquivo, bytes, extensao, tipo_conteudo FROM videos WHERE sorteio_id = ? AND apagado_em IS NULL ORDER BY id').all(sorteioId);
}

// Monta o pacote de auditoria com o mesmo formato do navegador (Auditoria.montarPacote).
function pacoteDoSorteio(ctx, s) {
    return Auditoria.montarPacote({
        hash: s.compromisso_sha256,
        canonico: s.manifesto_canonico,
        beacon: s.beacon_json ? JSON.parse(s.beacon_json) : null,
        sequencia: s.sequencia_json ? JSON.parse(s.sequencia_json) : null,
        eventos: eventosDoSorteio(ctx, s.id)
    });
}

// Resposta do registro (201 na criação, 200 na repetição idempotente).
function respostaRegistro(ctx, s) {
    return {
        ok: true,
        compromisso: s.compromisso_sha256,
        id_sorteio: s.id_sorteio,
        registrado_em_utc: s.registrado_em_utc,
        registrado_antes_da_rodada: !!s.registrado_antes_da_rodada,
        videos_expiram_em: s.videos_expiram_em,
        auditoria_expira_em: s.auditoria_expira_em,
        url_publica: ctx.config.urlPublica + '/verificar.html#c=' + s.compromisso_sha256
    };
}

module.exports = {
    disposicao,
    TIPOS_VIDEO,
    CONTEUDO_POR_EXTENSAO,
    pastaVideos,
    caminhoVideo,
    sorteioPorCompromisso,
    autenticarSorteio,
    sorteioPorToken,
    eventosDoSorteio,
    videosDoSorteio,
    pacoteDoSorteio,
    respostaRegistro
};
