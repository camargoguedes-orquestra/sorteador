/*
 * rotas/publico.js — rotas sem autenticação.
 *
 *   GET /api/saude                                 situação do serviço (healthcheck do contêiner)
 *   GET /api/config                                preço, prazos e chave pública do Mercado Pago
 *   GET /api/publico/:compromisso                  pacote público de auditoria (sem e-mail, token ou
 *                                                  pagamentos); com ETag, para a página "ao vivo"
 *                                                  perguntar de novo sem baixar tudo (304)
 *   GET /api/publico/:compromisso/videos/:sha256   assiste (inline, aceita Range) ou baixa (?baixar=1)
 *                                                  um vídeo guardado deste sorteio
 *   GET /api/publico/:compromisso/espectadores     quantas pessoas estão com a página "ao vivo" aberta
 *                                                  (cada página manda ?espectador=<id> na consulta
 *                                                  do pacote; ver espectadores.js)
 *
 * O compromisso já é público por natureza (vai no QR Code do vídeo e é publicado no grupo antes do
 * sorteio): quem o tem pode acompanhar o sorteio, conferir a auditoria e ver os vídeos guardados.
 * Nada aqui permite alterar o sorteio.
 */
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { ErroHttp, CABECALHOS_API, responderJson, ipDoCliente } = require('../util.js');
const comum = require('./comum.js');
const { version: VERSAO } = require('../package.json');

function saude(ctx, req, res) {
    // Uma consulta trivial confirma que o banco está acessível.
    ctx.banco.prepare('SELECT 1').get();
    responderJson(res, 200, { ok: true, versao: VERSAO, modo_pagamento: ctx.config.modoPagamento });
}

function config(ctx, req, res) {
    const c = ctx.config;
    responderJson(res, 200, {
        ok: true,
        preco: c.preco,
        dias_videos_gratis: c.diasVideosGratis,
        dias_videos_pagos: c.diasVideosPagos,
        dias_auditoria: c.diasAuditoria,
        max_mb_video: c.maxMbVideo,
        mp_public_key: c.mpPublicKey || null,
        modo_pagamento: c.modoPagamento
    });
}

function publico(ctx, req, res, params, url) {
    const s = comum.sorteioPorCompromisso(ctx, params[0]);
    // A página "acompanhar ao vivo" se identifica com um id aleatório: conta como espectador.
    if (url && url.searchParams.has('espectador')) {
        ctx.espectadores.sinal(s.compromisso_sha256, url.searchParams.get('espectador'), ipDoCliente(req));
    }
    // Só campos públicos: nada de e-mail, hash do token ou pagamentos.
    const resposta = {
        ok: true,
        pacote: comum.pacoteDoSorteio(ctx, s),
        registrado_em_utc: s.registrado_em_utc,
        registrado_antes_da_rodada: !!s.registrado_antes_da_rodada,
        auditoria_expira_em: s.auditoria_expira_em,
        guarda_videos: !!s.guardar_videos,
        videos_expiram_em: s.guardar_videos ? s.videos_expiram_em || null : null,
        videos: comum.videosDoSorteio(ctx, s.id).map(function (v) {
            return { arquivo: v.arquivo, sha256: v.sha256, bytes: v.bytes };
        })
    };
    // ETag pelo conteúdo, sem o "gerado_em_utc" (que muda a cada chamada): se nada mudou, 304.
    const semData = Object.assign({}, resposta, { pacote: Object.assign({}, resposta.pacote, { gerado_em_utc: null }) });
    const etag = '"' + crypto.createHash('sha256').update(JSON.stringify(semData)).digest('hex').slice(0, 32) + '"';
    if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, Object.assign({}, CABECALHOS_API, { ETag: etag }));
        res.end();
        return;
    }
    responderJson(res, 200, resposta, { ETag: etag });
}

/*
 * Lê um cabeçalho Range simples ("bytes=início-fim", "bytes=início-" ou "bytes=-últimos").
 * Devolve { inicio, fim } (inclusivos), null sem Range válido, ou 'fora' se o intervalo não cabe.
 */
function lerIntervalo(cabecalho, tamanho) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(cabecalho || '').trim());
    if (!m || (m[1] === '' && m[2] === '')) {
        return null;
    }
    let inicio;
    let fim;
    if (m[1] === '') {
        // Os últimos N bytes.
        const n = Number(m[2]);
        if (n === 0) {
            return 'fora';
        }
        inicio = Math.max(0, tamanho - n);
        fim = tamanho - 1;
    } else {
        inicio = Number(m[1]);
        fim = m[2] === '' ? tamanho - 1 : Math.min(Number(m[2]), tamanho - 1);
    }
    if (inicio >= tamanho || inicio > fim) {
        return 'fora';
    }
    return { inicio: inicio, fim: fim };
}

function video(ctx, req, res, params, url) {
    const s = comum.sorteioPorCompromisso(ctx, params[0]);
    const sha256 = params[1];
    const v = ctx.banco.prepare('SELECT * FROM videos WHERE sorteio_id = ? AND sha256 = ? AND apagado_em IS NULL').get(s.id, sha256);
    if (!v) {
        throw new ErroHttp(404, 'Vídeo não encontrado (pode ter sido apagado no fim do prazo).');
    }
    const caminho = comum.caminhoVideo(ctx.config, s.compromisso_sha256, sha256, v.extensao);
    let info;
    try {
        info = fs.statSync(caminho);
    } catch (erro) {
        throw new ErroHttp(404, 'Arquivo do vídeo não encontrado.');
    }
    const baixar = url.searchParams.get('baixar') === '1';
    const cabecalhos = Object.assign({}, CABECALHOS_API, {
        'Content-Type': comum.CONTEUDO_POR_EXTENSAO[v.extensao],
        'Content-Disposition': comum.disposicao(v.arquivo, baixar ? 'attachment' : 'inline'),
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        // O arquivo nunca muda (o nome é o próprio SHA-256): pode ficar no cache do navegador.
        'Cache-Control': 'public, max-age=86400, immutable'
    });
    const intervalo = lerIntervalo(req.headers.range, info.size);
    if (intervalo === 'fora') {
        res.writeHead(416, Object.assign(cabecalhos, { 'Content-Range': 'bytes */' + info.size }));
        res.end();
        return;
    }
    let leitura;
    if (intervalo) {
        res.writeHead(206, Object.assign(cabecalhos, {
            'Content-Range': 'bytes ' + intervalo.inicio + '-' + intervalo.fim + '/' + info.size,
            'Content-Length': intervalo.fim - intervalo.inicio + 1
        }));
        leitura = fs.createReadStream(caminho, { start: intervalo.inicio, end: intervalo.fim });
    } else {
        res.writeHead(200, Object.assign(cabecalhos, { 'Content-Length': info.size }));
        leitura = fs.createReadStream(caminho);
    }
    leitura.on('error', function () {
        res.destroy();
    });
    leitura.pipe(res);
}

// Quantas pessoas estão acompanhando ao vivo agora (número só; nada sobre quem são).
function espectadores(ctx, req, res, params) {
    const s = comum.sorteioPorCompromisso(ctx, params[0]);
    responderJson(res, 200, { ok: true, assistindo: ctx.espectadores.quantos(s.compromisso_sha256) });
}

module.exports = { saude, config, publico, video, espectadores, lerIntervalo };
