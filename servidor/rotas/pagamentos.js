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
        // Diagnóstico sem segredos: o que veio na requisição e por que a assinatura não confere.
        const cab = String(req.headers['x-signature'] || '');
        const tsTxt = (/(?:^|,)\s*ts=(\d+)/.exec(cab) || [])[1] || '';
        const tsMs = tsTxt ? (Number(tsTxt) > 1e12 ? Number(tsTxt) : Number(tsTxt) * 1000) : 0;
        registrarLog('aviso', 'Webhook com assinatura inválida ou antiga recusado', {
            parametros: Array.from(url.searchParams.keys()).join(','),
            tem_assinatura: !!req.headers['x-signature'],
            tem_request_id: !!req.headers['x-request-id'],
            partes_assinatura: cab.split(',').map(function (x) { return x.split('=')[0].trim(); }).join(','),
            id_origem: url.searchParams.get('data.id') ? 'data.id' : url.searchParams.get('id') ? 'id' : idCorpo ? 'corpo' : 'nenhum',
            id_igual_corpo: idCorpo ? String(idCorpo) === dataId : null,
            idade_ts_s: tsMs ? Math.round((ctx.agora() - tsMs) / 1000) : null,
            tipo: tipo
        });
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
    let pmp;
    try {
        pmp = await mp.consultarPagamentoMP(config, dataId, { balde: 'webhook' });
    } catch (erro) {
        // O Mercado Pago respondeu 4xx (pagamento inexistente ou de outra conta, como na
        // "Simular notificação" do painel): não há o que fazer, então confirma o recebimento
        // com 200 para ele não reenviar. Falha de rede/5xx (502) continua propagando, para o
        // Mercado Pago tentar de novo mais tarde.
        if (erro instanceof ErroHttp && erro.situacao === 400) {
            responderJson(res, 200, { ok: true, ignorado: true });
            return;
        }
        throw erro;
    }
    if (String(pmp.id) !== dataId) {
        responderJson(res, 200, { ok: true, ignorado: true });
        return;
    }
    const r = mp.aplicarPagamentoConsultado(ctx, pmp);
    responderJson(res, 200, { ok: true, ignorado: !r });
}

module.exports = { notificacao };
