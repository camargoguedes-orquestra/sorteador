/*
 * rotas/pagamentos.js — webhook do Mercado Pago.
 *
 *   POST /api/pagamentos/notificacao?data.id=<id>&type=payment
 *
 * 1. Confere a assinatura x-signature e a idade do "ts" (no máximo 10 minutos). Sem
 *    MP_WEBHOOK_SECRET configurado, recusa TUDO com 401 (falha fechada); enquanto isso, os
 *    pagamentos são confirmados pela consulta feita em GET /api/gestao/pagamento.
 * 2. NÃO confia no corpo: consulta GET /v1/payments/:id com o token privado.
 * 3. Aplica o resultado (estende o prazo uma única vez, se aprovado e com o valor certo).
 */
'use strict';

const { ErroHttp, responderJson, lerCorpoTexto, registrarLog } = require('../util.js');
const mp = require('../mercadopago.js');

async function notificacao(ctx, req, res, params, url) {
    const config = ctx.config;
    const texto = await lerCorpoTexto(req, 64 * 1024);
    let corpo = {};
    try {
        corpo = texto ? JSON.parse(texto) : {};
    } catch (erro) {
        corpo = {};
    }
    if (!corpo || typeof corpo !== 'object') {
        corpo = {};
    }

    // O id do pagamento vem na query (formato atual) ou no corpo; o formato antigo usa ?id=&topic=.
    const idQuery = url.searchParams.get('data.id') || url.searchParams.get('id');
    const idCorpo = corpo.data && (typeof corpo.data.id === 'string' || typeof corpo.data.id === 'number') ? String(corpo.data.id) : null;
    const dataId = String(idQuery || idCorpo || '');
    const tipo = url.searchParams.get('type') || url.searchParams.get('topic') || corpo.type || '';

    if (!config.mpWebhookSecret) {
        throw new ErroHttp(401, 'Webhook não configurado.');
    }
    const valida = mp.assinaturaValida(config.mpWebhookSecret, req.headers['x-signature'], req.headers['x-request-id'], dataId, ctx.agora());
    if (!valida) {
        registrarLog('aviso', 'Webhook com assinatura inválida ou antiga recusado');
        throw new ErroHttp(401, 'Assinatura inválida.');
    }
    if (config.modoPagamento === 'indisponivel') {
        throw new ErroHttp(503, 'Pagamento indisponível.');
    }
    if (tipo !== 'payment') {
        responderJson(res, 200, { ok: true, ignorado: true });
        return;
    }
    if (!/^\d{1,24}$/.test(dataId)) {
        throw new ErroHttp(400, 'Id de pagamento inválido.');
    }
    if (config.modoPagamento === 'simulado') {
        // Sem token privado não há como consultar: no modo simulado o webhook não faz nada.
        responderJson(res, 200, { ok: true, ignorado: true });
        return;
    }

    // Fonte da verdade: a API do Mercado Pago (se falhar, responde 502 e o MP tenta de novo).
    const pmp = await mp.consultarPagamentoMP(config, dataId, { balde: 'webhook' });
    if (String(pmp.id) !== dataId) {
        responderJson(res, 200, { ok: true, ignorado: true });
        return;
    }
    const r = mp.aplicarPagamentoConsultado(ctx, pmp);
    responderJson(res, 200, { ok: true, ignorado: !r });
}

module.exports = { notificacao };
