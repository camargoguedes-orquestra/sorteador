/*
 * rotas/publico.js — rotas sem autenticação.
 *
 *   GET /api/saude                 situação do serviço (usada pelo healthcheck do contêiner)
 *   GET /api/config                preço, prazos e chave pública do Mercado Pago
 *   GET /api/publico/:compromisso  pacote público de auditoria (sem e-mail, token ou pagamentos)
 */
'use strict';

const { responderJson } = require('../util.js');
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

function publico(ctx, req, res, params) {
    const s = comum.sorteioPorCompromisso(ctx, params[0]);
    // Só campos públicos: nada de e-mail, hash do token ou pagamentos.
    responderJson(res, 200, {
        ok: true,
        pacote: comum.pacoteDoSorteio(ctx, s),
        registrado_em_utc: s.registrado_em_utc,
        registrado_antes_da_rodada: !!s.registrado_antes_da_rodada,
        auditoria_expira_em: s.auditoria_expira_em,
        videos: comum.videosDoSorteio(ctx, s.id).map(function (v) {
            return { arquivo: v.arquivo, sha256: v.sha256, bytes: v.bytes };
        })
    });
}

module.exports = { saude, config, publico };
