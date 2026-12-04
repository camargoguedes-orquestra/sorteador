/*
 * rotas/pagamentos.js — webhook do Mercado Pago.
 *
 *   POST /api/pagamentos/notificacao?data.id=<id>&type=payment
 *
 * 1. Confere a assinatura x-signature e a idade do "ts" (no máximo 10 minutos). Sem
 *    MP_WEBHOOK_SECRET configurado, recusa TUDO com 401 (falha fechada); enquanto isso, os
 *    pagamentos são confirmados pela consulta feita em GET /api/gestao/pagamento.
 *    Assinatura inválida/ausente: o Mercado Pago também avisa na notification_url de cada
 *    pagamento (inclusive no formato antigo ?id=&topic=payment), e esses avisos nem sempre
 *    trazem uma assinatura que confira com o segredo do painel. Por isso, um aviso sem
 *    assinatura válida é aceito SOMENTE para um pagamento criado por nós (mp_pagamento_id na
 *    tabela pagamentos) e serve apenas para disparar uma nova consulta à API, no máximo uma
 *    vez a cada INTERVALO_RECONSULTA_MS por pagamento. Id desconhecido continua com 401.
 * 2. NÃO confia no corpo: consulta GET /v1/payments/:id com o token privado.
 * 3. Aplica o resultado (estende o prazo uma única vez, se aprovado e com o valor certo).
 */
'use strict';

const { ErroHttp, responderJson, lerCorpoTexto, registrarLog } = require('../util.js');
const mp = require('../mercadopago.js');

// Intervalo mínimo entre duas consultas disparadas por avisos SEM assinatura válida (por pagamento).
const INTERVALO_RECONSULTA_MS = 15 * 1000;
// Última reconsulta por pagamento, separada por servidor (ctx): Map<mp_pagamento_id, ms>.
const ultimasReconsultas = new WeakMap();

/*
 * Decide se um aviso sem assinatura válida pode disparar uma reconsulta do pagamento.
 * Devolve 'sim', 'desconhecido' (não é um pagamento nosso) ou 'cedo' (reconsultado há pouco).
 */
function podeReconsultar(ctx, dataId) {
    if (!/^\d{1,24}$/.test(dataId)) {
        return 'desconhecido';
    }
    // Só pagamentos criados por este servidor (o id não vem do corpo: é o que gravamos ao criar).
    const nosso = ctx.banco.prepare('SELECT 1 AS ok FROM pagamentos WHERE mp_pagamento_id = ? AND simulado = 0').get(dataId);
    if (!nosso) {
        return 'desconhecido';
    }
    let mapa = ultimasReconsultas.get(ctx);
    if (!mapa) {
        mapa = new Map();
        ultimasReconsultas.set(ctx, mapa);
    }
    const agora = ctx.agora();
    const ultima = mapa.get(dataId);
    if (ultima !== undefined && agora - ultima < INTERVALO_RECONSULTA_MS) {
        return 'cedo';
    }
    // Limpeza simples: o mapa nunca passa de alguns milhares de entradas.
    if (mapa.size > 5000) {
        mapa.clear();
    }
    mapa.set(dataId, agora);
    return 'sim';
}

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
        const detalhes = {
            parametros: Array.from(url.searchParams.keys()).join(','),
            tem_assinatura: !!req.headers['x-signature'],
            tem_request_id: !!req.headers['x-request-id'],
            partes_assinatura: cab.split(',').map(function (x) { return x.split('=')[0].trim(); }).join(','),
            id_origem: url.searchParams.get('data.id') ? 'data.id' : url.searchParams.get('id') ? 'id' : idCorpo ? 'corpo' : 'nenhum',
            id_igual_corpo: idCorpo ? String(idCorpo) === dataId : null,
            idade_ts_s: tsMs ? Math.round((ctx.agora() - tsMs) / 1000) : null,
            tipo: tipo
        };
        // Aviso de pagamento sem assinatura válida: só vale como "consulte de novo", e só para
        // pagamento nosso. Avisos de outros tipos (merchant_order etc.) não interessam.
        const ehPagamento = tipo === 'payment' || tipo === '';
        const decisao = ehPagamento && config.modoPagamento === 'real' ? podeReconsultar(ctx, dataId) : 'desconhecido';
        if (decisao === 'desconhecido') {
            if (ehPagamento) {
                registrarLog('aviso', 'Webhook com assinatura inválida ou antiga recusado', detalhes);
                throw new ErroHttp(401, 'Assinatura inválida.');
            }
            // Outros tipos sem assinatura válida: nada a fazer; 200 para não haver reenvios.
            responderJson(res, 200, { ok: true, ignorado: true });
            return;
        }
        if (decisao === 'cedo') {
            // Reconsultado há poucos segundos: pede para o Mercado Pago tentar de novo mais tarde.
            throw new ErroHttp(429, 'Tente novamente mais tarde.');
        }
        registrarLog('info', 'Webhook sem assinatura válida: reconsultando pagamento conhecido', detalhes);
        return reconsultarEAplicar(ctx, res, dataId);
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

    return reconsultarEAplicar(ctx, res, dataId);
}

/*
 * Consulta o pagamento na API do Mercado Pago (fonte da verdade) e aplica o resultado.
 * Se o Mercado Pago falhar (rede/5xx), responde 502 e ele reenvia o aviso mais tarde.
 */
async function reconsultarEAplicar(ctx, res, dataId) {
    const config = ctx.config;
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
