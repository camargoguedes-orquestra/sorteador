/*
 * mercadopago.js — integração com o Mercado Pago (Checkout Transparente / Payment Brick).
 *
 * Regras de segurança:
 *   - o VALOR é sempre o do servidor (PRECO_SORTEIO), nunca o que vier do navegador;
 *   - cada criação leva um X-Idempotency-Key (UUID gravado no banco);
 *   - o webhook só "avisa": a confirmação vem SEMPRE de GET /v1/payments/:id com o token privado;
 *   - um pagamento aprovado estende o prazo uma única vez (coluna prazo_estendido_em);
 *   - nada de dados de pagamento (token do cartão, documento, e-mail do pagador) nos logs.
 * No modo simulado (MP_ACCESS_TOKEN vazio) não há chamada ao Mercado Pago.
 */
'use strict';

const crypto = require('node:crypto');
const { transacao } = require('./banco.js');
const { ErroHttp, UM_DIA_MS, iso, ehHex64, ehEmail, registrarLog, criarLimitador } = require('./util.js');

// Situações do Mercado Pago que desfazem um pagamento já aprovado (estorno, contestação, cancelamento).
const SITUACOES_REVERSAO = ['refunded', 'charged_back', 'cancelled'];

/*
 * Limites de chamadas ao Mercado Pago (um conjunto por configuração/instância do servidor):
 *   - baldes GLOBAIS separados: "consulta", "criacao" (pagamento e preferência) e "webhook";
 *   - por IP, para chamadas disparadas por visitantes (o webhook vem do próprio Mercado Pago).
 */
const limitadoresMP = new WeakMap();
function verificarLimiteMP(config, balde, ip) {
    let l = limitadoresMP.get(config);
    if (!l) {
        l = {
            consulta: criarLimitador(config.limiteMpConsultasPorMinuto, 60 * 1000),
            criacao: criarLimitador(config.limiteMpCriacaoPorMinuto, 60 * 1000),
            webhook: criarLimitador(config.limiteMpWebhookPorMinuto, 60 * 1000),
            porIp: criarLimitador(config.limiteMpPorIpPorMinuto, 60 * 1000)
        };
        limitadoresMP.set(config, l);
    }
    const agora = Date.now();
    if (ip && balde !== 'webhook') {
        if (l.porIp.verificar(ip, agora)) {
            throw new ErroHttp(429, 'Muitas consultas de pagamento. Aguarde um minuto e tente de novo.');
        }
        l.porIp.limpar(agora);
    }
    if (l[balde || 'consulta'].verificar('global', agora)) {
        registrarLog('aviso', 'Limite global de chamadas ao Mercado Pago atingido', { balde: balde });
        throw new ErroHttp(503, 'O pagamento está muito procurado agora. Tente de novo em um minuto.');
    }
}

// ---------- chamadas à API ----------

// Faz uma chamada à API do Mercado Pago com o token privado e tempo limite.
// opcoes: { balde: 'consulta' | 'criacao' | 'webhook', ip } (para os limites acima).
async function chamarMP(config, metodo, caminho, corpo, chaveIdempotencia, opcoes) {
    opcoes = opcoes || {};
    verificarLimiteMP(config, opcoes.balde, opcoes.ip);
    const cabecalhos = { Authorization: 'Bearer ' + config.mpAccessToken, Accept: 'application/json' };
    if (corpo) {
        cabecalhos['Content-Type'] = 'application/json';
    }
    if (chaveIdempotencia) {
        cabecalhos['X-Idempotency-Key'] = chaveIdempotencia;
    }
    let resposta;
    try {
        resposta = await fetch(config.mpApiUrl + caminho, {
            method: metodo,
            headers: cabecalhos,
            body: corpo ? JSON.stringify(corpo) : undefined,
            signal: AbortSignal.timeout(20000)
        });
    } catch (erro) {
        registrarLog('erro', 'Mercado Pago inacessível', { caminho: caminho.replace(/\d+/g, ':id'), motivo: String(erro && erro.message).slice(0, 120) });
        throw new ErroHttp(502, 'O Mercado Pago não respondeu. Tente de novo em instantes.');
    }
    let dados = null;
    try {
        dados = await resposta.json();
    } catch (erro) {
        dados = null;
    }
    if (!resposta.ok || !dados || typeof dados !== 'object') {
        registrarLog('erro', 'Mercado Pago recusou a chamada', { caminho: caminho.replace(/\d+/g, ':id'), situacao: resposta.status });
        if (resposta.status >= 400 && resposta.status < 500) {
            throw new ErroHttp(400, 'O Mercado Pago recusou os dados do pagamento. Confira e tente de novo.');
        }
        throw new ErroHttp(502, 'O Mercado Pago está indisponível. Tente de novo em instantes.');
    }
    return dados;
}

// Consulta um pagamento pelo id (fonte da verdade para liberar o prazo).
function consultarPagamentoMP(config, mpId, opcoes) {
    if (!/^\d{1,24}$/.test(String(mpId))) {
        throw new ErroHttp(400, 'Id de pagamento inválido.');
    }
    return chamarMP(config, 'GET', '/v1/payments/' + mpId, null, null, opcoes || { balde: 'consulta' });
}

// ---------- dados vindos do Payment Brick ----------

/*
 * Monta o corpo da criação a partir do formData do Brick, copiando SÓ os campos conhecidos e
 * validados. Valor, parcelas, descrição, referência e URL de notificação são do servidor.
 */
function montarCorpoPagamento(config, sorteio, formData) {
    const f = formData || {};
    // O botão de teste do site manda {payment_method_id: 'simulado', simulado: true}: só vale no modo simulado.
    if (f.simulado !== undefined || f.payment_method_id === 'simulado') {
        throw new ErroHttp(400, 'Pagamento simulado não é aceito: o servidor está no modo real.');
    }
    if (typeof f.payment_method_id !== 'string' || !/^[a-z_]{2,40}$/.test(f.payment_method_id)) {
        throw new ErroHttp(400, 'Meio de pagamento inválido.');
    }
    const corpo = {
        transaction_amount: config.precoCentavos / 100,
        installments: 1,
        description: 'Sorteador: guarda dos vídeos do sorteio por ' + config.diasVideosPagos + ' dias',
        external_reference: sorteio.compromisso_sha256,
        payment_method_id: f.payment_method_id
    };
    // O Mercado Pago só aceita URL de notificação pública (https). Em desenvolvimento ela é omitida.
    if (/^https:\/\//.test(config.urlPublica)) {
        corpo.notification_url = config.urlPublica + '/api/pagamentos/notificacao';
    }
    // Cartão: token gerado pelo Brick no navegador (o número do cartão nunca chega aqui).
    if (f.token !== undefined) {
        if (typeof f.token !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(f.token)) {
            throw new ErroHttp(400, 'Token do cartão inválido.');
        }
        corpo.token = f.token;
    }
    if (f.issuer_id !== undefined && f.issuer_id !== null && f.issuer_id !== '') {
        if (!/^\d{1,12}$/.test(String(f.issuer_id))) {
            throw new ErroHttp(400, 'Emissor do cartão inválido.');
        }
        corpo.issuer_id = Number(f.issuer_id);
    }
    // Pagador: só e-mail, nome e documento.
    const p = f.payer && typeof f.payer === 'object' ? f.payer : {};
    const payer = {};
    if (p.email !== undefined) {
        if (!ehEmail(p.email)) {
            throw new ErroHttp(400, 'E-mail do pagador inválido.');
        }
        payer.email = p.email;
    }
    ['first_name', 'last_name'].forEach(function (campo) {
        if (typeof p[campo] === 'string' && p[campo].trim()) {
            payer[campo] = p[campo].trim().slice(0, 100);
        }
    });
    if (p.identification && typeof p.identification === 'object') {
        const tipo = String(p.identification.type || '');
        const numero = String(p.identification.number || '').replace(/[.\-\/\s]/g, '');
        if (!/^[A-Z]{2,10}$/.test(tipo) || !/^[0-9A-Za-z]{3,20}$/.test(numero)) {
            throw new ErroHttp(400, 'Documento do pagador inválido.');
        }
        payer.identification = { type: tipo, number: numero };
    }
    if (Object.keys(payer).length) {
        corpo.payer = payer;
    }
    return corpo;
}

// Extrai os dados do Pix (QR Code e "copia e cola") da resposta do Mercado Pago.
function dadosPix(pagamentoMP) {
    const t = pagamentoMP && pagamentoMP.point_of_interaction && pagamentoMP.point_of_interaction.transaction_data;
    if (!t || (!t.qr_code && !t.qr_code_base64)) {
        return null;
    }
    return {
        qr_code: typeof t.qr_code === 'string' ? t.qr_code.slice(0, 2000) : null,
        qr_code_base64: typeof t.qr_code_base64 === 'string' ? t.qr_code_base64.slice(0, 200000) : null,
        ticket_url: typeof t.ticket_url === 'string' && /^https:\/\//.test(t.ticket_url) ? t.ticket_url.slice(0, 1000) : null
    };
}

// ---------- assinatura do webhook ----------

/*
 * Confere o cabeçalho x-signature ("ts=...,v1=...") do webhook:
 *   v1 = HMAC-SHA256(MP_WEBHOOK_SECRET, "id:<data.id>;request-id:<x-request-id>;ts:<ts>;") em hex.
 * O data.id vem da query string (em minúsculas, como pede a documentação do Mercado Pago).
 */
function assinaturaValida(segredo, cabecalhoAssinatura, requestId, dataId, agoraMs) {
    if (!cabecalhoAssinatura || !requestId || !dataId) {
        return false;
    }
    let ts = '';
    let v1 = '';
    String(cabecalhoAssinatura).split(',').forEach(function (parte) {
        const i = parte.indexOf('=');
        if (i > 0) {
            const chave = parte.slice(0, i).trim();
            const valor = parte.slice(i + 1).trim();
            if (chave === 'ts') {
                ts = valor;
            } else if (chave === 'v1') {
                v1 = valor.toLowerCase();
            }
        }
    });
    if (!/^\d{1,20}$/.test(ts) || !/^[0-9a-f]{64}$/.test(v1)) {
        return false;
    }
    // Notificação velha (ou do futuro) é recusada: mais de 10 minutos de diferença.
    // O "ts" pode vir em segundos ou em milissegundos.
    const tsMs = Number(ts) > 1e12 ? Number(ts) : Number(ts) * 1000;
    if (Math.abs((agoraMs === undefined ? Date.now() : agoraMs) - tsMs) > 10 * 60 * 1000) {
        return false;
    }
    const manifesto = 'id:' + String(dataId).toLowerCase() + ';request-id:' + requestId + ';ts:' + ts + ';';
    const esperado = crypto.createHmac('sha256', segredo).update(manifesto).digest();
    return crypto.timingSafeEqual(esperado, Buffer.from(v1, 'hex'));
}

// ---------- efeitos de um pagamento aprovado ----------

/*
 * Recalcula os prazos do sorteio a partir do prazo GRÁTIS original e dos pagamentos ATIVOS
 * (aprovados, com prazo estendido e não revertidos), na ordem em que foram aplicados:
 *   prazo = grátis;  para cada pagamento ativo: prazo = max(quando foi aplicado, prazo) + DIAS_VIDEOS_PAGOS
 *   auditoria = max(auditoria original, prazo);  pago = existe pagamento ativo
 * Serve para aprovar (inclusive um 2º pagamento: o cliente pagou duas vezes) e para estornar em
 * qualquer ordem, sem acumular erro. Sorteios antigos sem o prazo original gravado usam
 * registrado_em + DIAS_VIDEOS_GRATIS / DIAS_AUDITORIA. Nunca deixa videos_expiram_em vazio.
 * Precisa ser chamada dentro de uma transação. Devolve o novo prazo dos vídeos (ms).
 */
function recalcularPrazos(ctx, sorteioId, agoraIso) {
    const { banco, config } = ctx;
    const s = banco.prepare('SELECT * FROM sorteios WHERE id = ?').get(sorteioId);
    const registrado = Date.parse(s.registrado_em_utc);
    const gratis = s.videos_expiram_gratis ? Date.parse(s.videos_expiram_gratis) : registrado + config.diasVideosGratis * UM_DIA_MS;
    const auditoriaOriginal = s.auditoria_original ? Date.parse(s.auditoria_original) : registrado + config.diasAuditoria * UM_DIA_MS;
    const ativos = banco.prepare(
        'SELECT prazo_estendido_em FROM pagamentos WHERE sorteio_id = ? AND prazo_estendido_em IS NOT NULL AND revertido_em IS NULL ORDER BY prazo_estendido_em, id'
    ).all(sorteioId);
    let prazo = gratis;
    for (const p of ativos) {
        prazo = Math.max(Date.parse(p.prazo_estendido_em), prazo) + config.diasVideosPagos * UM_DIA_MS;
    }
    const auditoria = Math.max(auditoriaOriginal, prazo);
    banco.prepare(
        'UPDATE sorteios SET pago = ?, videos_expiram_em = ?, auditoria_expira_em = ?, videos_expiram_gratis = ?, auditoria_original = ?, atualizado_em_utc = ? WHERE id = ?'
    ).run(ativos.length ? 1 : 0, iso(prazo), iso(auditoria), iso(gratis), iso(auditoriaOriginal), agoraIso, sorteioId);
    return prazo;
}

/*
 * Aplica um pagamento aprovado UMA ÚNICA VEZ (coluna prazo_estendido_em preenchida só se vazia)
 * e recalcula os prazos. Devolve o novo prazo dos vídeos (texto ISO) ou null se já tinha sido aplicado.
 */
function aplicarAprovacao(ctx, pagamentoId) {
    const { banco } = ctx;
    const agora = iso(ctx.agora());
    const resultado = transacao(banco, function () {
        const marcou = banco.prepare('UPDATE pagamentos SET prazo_estendido_em = ? WHERE id = ? AND prazo_estendido_em IS NULL').run(agora, pagamentoId);
        if (marcou.changes !== 1) {
            return null;
        }
        const p = banco.prepare('SELECT sorteio_id FROM pagamentos WHERE id = ?').get(pagamentoId);
        const antes = banco.prepare('SELECT videos_expiram_em, auditoria_expira_em FROM sorteios WHERE id = ?').get(p.sorteio_id);
        const prazo = recalcularPrazos(ctx, p.sorteio_id, agora);
        // Só informativo (o recálculo não depende disso).
        banco.prepare('UPDATE pagamentos SET videos_antes = ?, auditoria_antes = ?, videos_depois = ? WHERE id = ?')
            .run(antes.videos_expiram_em, antes.auditoria_expira_em, iso(prazo), pagamentoId);
        return { sorteio: banco.prepare('SELECT * FROM sorteios WHERE id = ?').get(p.sorteio_id), videosExpiramEm: iso(prazo) };
    });
    if (resultado) {
        registrarLog('info', 'Prazo dos vídeos estendido por pagamento', { compromisso: resultado.sorteio.compromisso_sha256.slice(0, 12) });
        if (resultado.sorteio.email) {
            ctx.correio.emailPagamentoAprovado(resultado.sorteio, resultado.videosExpiramEm);
        }
        return resultado.videosExpiramEm;
    }
    return null;
}

/*
 * Desfaz um pagamento estornado, contestado (chargeback) ou cancelado: marca revertido_em (uma
 * única vez) e recalcula os prazos só com os pagamentos que continuam ativos.
 * Fica anotado em registro_acessos (sem dados pessoais).
 */
function reverterAprovacao(ctx, pagamentoId) {
    const { banco } = ctx;
    const agora = iso(ctx.agora());
    const feito = transacao(banco, function () {
        const marcou = banco.prepare('UPDATE pagamentos SET revertido_em = ? WHERE id = ? AND prazo_estendido_em IS NOT NULL AND revertido_em IS NULL').run(agora, pagamentoId);
        if (marcou.changes !== 1) {
            return false;
        }
        const p = banco.prepare('SELECT sorteio_id, situacao FROM pagamentos WHERE id = ?').get(pagamentoId);
        recalcularPrazos(ctx, p.sorteio_id, agora);
        banco.prepare('INSERT INTO registro_acessos (quando_utc, ip, metodo, rota, situacao, duracao_ms, detalhe) VALUES (?, NULL, ?, ?, 0, 0, ?)')
            .run(agora, 'INTERNO', 'estorno', 'pagamento ' + pagamentoId + ' (' + p.situacao + ') revertido');
        return true;
    });
    if (feito) {
        registrarLog('aviso', 'Pagamento estornado/contestado: prazo recalculado', { pagamento: pagamentoId });
    }
    return feito;
}

/*
 * Aplica o estado de um pagamento CONSULTADO no Mercado Pago (resposta da API, nunca do webhook).
 * Só estende se: status = approved, moeda BRL, valor ≥ preço e external_reference = sorteio do
 * pagamento gravado. Devolve { pagamento, estendido } ou null se não for deste sistema.
 */
function aplicarPagamentoConsultado(ctx, pmp) {
    const { banco, config } = ctx;
    const agora = iso(ctx.agora());
    const mpId = String(pmp && pmp.id);
    if (!/^\d{1,24}$/.test(mpId) || !ehHex64(pmp.external_reference)) {
        return null;
    }
    const sorteio = banco.prepare('SELECT id, auditoria_apagada_em FROM sorteios WHERE compromisso_sha256 = ?').get(pmp.external_reference);
    if (!sorteio) {
        return null;
    }
    const valorCentavos = Math.round(Number(pmp.transaction_amount) * 100);
    const situacao = String(pmp.status || 'desconhecida').slice(0, 30);
    const detalhe = pmp.status_detail ? String(pmp.status_detail).slice(0, 80) : null;

    let pagamento = banco.prepare('SELECT * FROM pagamentos WHERE mp_pagamento_id = ?').get(mpId);
    if (!pagamento) {
        // Pagamento que não passou pela nossa rota (não deveria acontecer): grava para conferência.
        banco.prepare(
            'INSERT INTO pagamentos (sorteio_id, mp_pagamento_id, chave_idempotencia, metodo, valor_centavos, situacao, detalhe, simulado, criado_em_utc, atualizado_em_utc) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)'
        ).run(sorteio.id, mpId, 'externo-' + mpId, pmp.payment_method_id ? String(pmp.payment_method_id).slice(0, 40) : null, Number.isFinite(valorCentavos) ? valorCentavos : 0, situacao, detalhe, agora, agora);
        pagamento = banco.prepare('SELECT * FROM pagamentos WHERE mp_pagamento_id = ?').get(mpId);
    }
    if (pagamento.sorteio_id !== sorteio.id) {
        registrarLog('aviso', 'Pagamento com referência de outro sorteio: ignorado', { pagamento: pagamento.id });
        return { pagamento: pagamento, estendido: null };
    }
    banco.prepare('UPDATE pagamentos SET situacao = ?, detalhe = ?, atualizado_em_utc = ? WHERE id = ?').run(situacao, detalhe, agora, pagamento.id);

    let estendido = null;
    if (SITUACOES_REVERSAO.includes(situacao)) {
        reverterAprovacao(ctx, pagamento.id);
    } else if (situacao === 'approved') {
        const moedaOk = !pmp.currency_id || pmp.currency_id === 'BRL';
        // Em produção (URL https), só pagamento de verdade: live_mode precisa ser true.
        const modoOk = !config.producao || pmp.live_mode === true;
        if (!modoOk) {
            registrarLog('aviso', 'Pagamento aprovado sem live_mode em produção: prazo NÃO estendido', { pagamento: pagamento.id });
        } else if (moedaOk && Number.isFinite(valorCentavos) && valorCentavos >= config.precoCentavos && !sorteio.auditoria_apagada_em) {
            banco.prepare('UPDATE pagamentos SET aprovado_em_utc = COALESCE(aprovado_em_utc, ?) WHERE id = ?').run(agora, pagamento.id);
            estendido = aplicarAprovacao(ctx, pagamento.id);
        } else {
            registrarLog('aviso', 'Pagamento aprovado com valor/moeda que não conferem: prazo NÃO estendido', { pagamento: pagamento.id });
        }
    }
    return { pagamento: banco.prepare('SELECT * FROM pagamentos WHERE id = ?').get(pagamento.id), estendido: estendido };
}

// ---------- preferência (saldo Mercado Pago / carteira no Payment Brick) ----------

const VALIDADE_PREFERENCIA_MS = 24 * 60 * 60 * 1000;

/*
 * Devolve o id de uma preferência do Checkout Pro para o sorteio, criando-a sob demanda.
 * Só no modo real, com vídeos guardados, não pago e prazo não vencido. A preferência é reutilizada
 * por até 24 h (depois é recriada). O valor é sempre o do servidor; a confirmação do pagamento
 * continua vindo do webhook / da consulta à API. Falha do Mercado Pago aqui não derruba a
 * página de gestão: devolve null (a página ainda oferece Pix e cartão).
 */
async function obterPreferencia(ctx, sorteio, ip) {
    const { banco, config } = ctx;
    const agoraMs = ctx.agora();
    if (config.modoPagamento !== 'real' || sorteio.pago || !sorteio.guardar_videos ||
        !sorteio.videos_expiram_em || Date.parse(sorteio.videos_expiram_em) <= agoraMs) {
        return null;
    }
    if (sorteio.mp_preference_id && sorteio.mp_preference_criada_em &&
        agoraMs - Date.parse(sorteio.mp_preference_criada_em) < VALIDADE_PREFERENCIA_MS) {
        return sorteio.mp_preference_id;
    }
    const retorno = config.urlPublica + '/gestao.html?retorno=1';
    const corpo = {
        items: [{
            title: 'Guarda dos vídeos do sorteio por ' + config.diasVideosPagos + ' dias',
            quantity: 1,
            unit_price: config.precoCentavos / 100,
            currency_id: 'BRL'
        }],
        external_reference: sorteio.compromisso_sha256,
        back_urls: { success: retorno, pending: retorno, failure: retorno },
        payment_methods: { installments: 1 }
    };
    // O Mercado Pago só aceita URL de notificação e retorno automático com endereço público (https).
    if (/^https:\/\//.test(config.urlPublica)) {
        corpo.notification_url = config.urlPublica + '/api/pagamentos/notificacao';
        corpo.auto_return = 'approved';
    }
    let pref;
    try {
        pref = await chamarMP(config, 'POST', '/checkout/preferences', corpo, crypto.randomUUID(), { balde: 'criacao', ip: ip });
    } catch (erro) {
        registrarLog('aviso', 'Não foi possível criar a preferência do Mercado Pago', { sorteio: sorteio.id });
        // Limites (429/503) sobem para a rota; outras falhas viram "sem preferência".
        if (erro instanceof ErroHttp && (erro.situacao === 429 || erro.situacao === 503)) {
            throw erro;
        }
        return null;
    }
    const id = typeof pref.id === 'string' && /^[0-9A-Za-z_-]{1,100}$/.test(pref.id) ? pref.id : null;
    if (!id) {
        return null;
    }
    banco.prepare('UPDATE sorteios SET mp_preference_id = ?, mp_preference_criada_em = ? WHERE id = ?').run(id, iso(agoraMs), sorteio.id);
    return id;
}

/*
 * Procura no Mercado Pago pagamentos do sorteio (external_reference = compromisso), do mais novo
 * para o mais velho, e aplica: os aprovados (quem volta do pagamento com saldo antes de o webhook
 * chegar), os estornados/contestados/cancelados (desfaz o prazo) e atualiza os que já conhecemos.
 * Pagamentos novos aprovados são gravados na tabela pagamentos.
 */
async function buscarPagamentosDoSorteio(ctx, sorteio, ip) {
    const caminho = '/v1/payments/search?external_reference=' + sorteio.compromisso_sha256 + '&sort=date_created&criteria=desc';
    const r = await chamarMP(ctx.config, 'GET', caminho, null, null, { balde: 'consulta', ip: ip });
    const lista = Array.isArray(r.results) ? r.results.slice(0, 20) : [];
    let aplicados = 0;
    for (const pmp of lista) {
        // Só o que for deste sorteio (a busca já filtra, mas conferimos de novo).
        if (!pmp || pmp.external_reference !== sorteio.compromisso_sha256 || !/^\d{1,24}$/.test(String(pmp.id))) {
            continue;
        }
        const conhecido = ctx.banco.prepare('SELECT 1 FROM pagamentos WHERE mp_pagamento_id = ?').get(String(pmp.id));
        if (conhecido || pmp.status === 'approved' || SITUACOES_REVERSAO.includes(pmp.status)) {
            const res = aplicarPagamentoConsultado(ctx, pmp);
            if (res) {
                aplicados++;
            }
        }
    }
    return aplicados;
}

// ---------- criação ----------

/*
 * Cria um pagamento para o sorteio. No modo simulado aprova na hora (marcado como simulado).
 * Devolve a resposta da rota: { ok, situacao, detalhe, simulado?, pix? }.
 */
async function criarPagamento(ctx, sorteio, formData, ip) {
    const { banco, config } = ctx;
    const chave = crypto.randomUUID();
    const agora = iso(ctx.agora());

    if (config.modoPagamento === 'simulado') {
        const r = banco.prepare(
            'INSERT INTO pagamentos (sorteio_id, mp_pagamento_id, chave_idempotencia, metodo, valor_centavos, situacao, detalhe, simulado, criado_em_utc, atualizado_em_utc, aprovado_em_utc) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)'
        ).run(sorteio.id, 'simulado-' + chave, chave, 'simulado', config.precoCentavos, 'approved', 'simulado', agora, agora, agora);
        aplicarAprovacao(ctx, Number(r.lastInsertRowid));
        return { ok: true, situacao: 'approved', detalhe: 'simulado', simulado: true };
    }

    const corpo = montarCorpoPagamento(config, sorteio, formData);
    // Grava ANTES de chamar o Mercado Pago, com a chave de idempotência (rastreável mesmo se cair).
    const r = banco.prepare(
        'INSERT INTO pagamentos (sorteio_id, chave_idempotencia, metodo, valor_centavos, situacao, simulado, criado_em_utc, atualizado_em_utc) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
    ).run(sorteio.id, chave, corpo.payment_method_id, config.precoCentavos, 'criando', agora, agora);
    const pagamentoId = Number(r.lastInsertRowid);

    let pmp;
    try {
        pmp = await chamarMP(config, 'POST', '/v1/payments', corpo, chave, { balde: 'criacao', ip: ip });
    } catch (erro) {
        banco.prepare('UPDATE pagamentos SET situacao = ?, atualizado_em_utc = ? WHERE id = ?').run('erro', iso(ctx.agora()), pagamentoId);
        throw erro;
    }
    const mpId = String(pmp.id);
    if (!/^\d{1,24}$/.test(mpId)) {
        throw new ErroHttp(502, 'Resposta inesperada do Mercado Pago.');
    }
    const pix = dadosPix(pmp);
    banco.prepare(
        'UPDATE pagamentos SET mp_pagamento_id = ?, situacao = ?, detalhe = ?, pix_qr_code = ?, pix_qr_code_base64 = ?, pix_ticket_url = ?, atualizado_em_utc = ? WHERE id = ?'
    ).run(mpId, String(pmp.status || 'pending').slice(0, 30), pmp.status_detail ? String(pmp.status_detail).slice(0, 80) : null,
        pix ? pix.qr_code : null, pix ? pix.qr_code_base64 : null, pix ? pix.ticket_url : null, iso(ctx.agora()), pagamentoId);

    // Cartão pode voltar já aprovado: aplica com as mesmas conferências (a resposta veio do próprio MP).
    if (pmp.status === 'approved') {
        aplicarPagamentoConsultado(ctx, pmp);
    }
    registrarLog('info', 'Pagamento criado no Mercado Pago', { pagamento: pagamentoId, situacao: String(pmp.status).slice(0, 30) });
    const resposta = { ok: true, situacao: String(pmp.status || 'pending'), detalhe: pmp.status_detail ? String(pmp.status_detail) : null };
    if (pix) {
        resposta.pix = pix;
    }
    return resposta;
}

module.exports = {
    consultarPagamentoMP,
    montarCorpoPagamento,
    dadosPix,
    assinaturaValida,
    recalcularPrazos,
    aplicarAprovacao,
    reverterAprovacao,
    aplicarPagamentoConsultado,
    criarPagamento,
    obterPreferencia,
    buscarPagamentosDoSorteio
};
