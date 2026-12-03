/*
 * principal.js — ponto de entrada: lê a configuração, abre o banco, sobe o HTTP e agenda a limpeza.
 * Rodar:  node --disable-warning=ExperimentalWarning servidor/principal.js
 */
'use strict';

const { lerConfig } = require('./config.js');
const { criarApp } = require('./app.js');
const { iniciarLimpezaPeriodica } = require('./limpeza.js');
const { registrarLog } = require('./util.js');

function iniciar() {
    const config = lerConfig(process.env);
    const app = criarApp(config);
    const pararLimpeza = iniciarLimpezaPeriodica(app.ctx);

    // Avisos de configuração (sem mostrar nenhum segredo).
    if (config.modoPagamento === 'simulado') {
        registrarLog('aviso', 'PAGAMENTO_SIMULADO=1: pagamentos em MODO SIMULADO (sem dinheiro de verdade)');
    } else if (config.modoPagamento === 'indisponivel') {
        registrarLog('erro', 'Pagamentos DESATIVADOS: ' + config.problemaPagamento);
    }
    if (!config.mpWebhookSecret) {
        registrarLog('aviso', 'MP_WEBHOOK_SECRET vazio: o webhook recusa tudo (401); pagamentos só são confirmados pela consulta da página de gestão');
    }
    if (!config.smtp.servidor) {
        registrarLog('aviso', 'SMTP_SERVIDOR vazio: e-mails só serão registrados no log');
    }
    if (config.siteDir) {
        registrarLog('aviso', 'SITE_DIR definido: servindo também os arquivos do site (só para desenvolvimento)');
    }

    app.servidor.listen(config.porta, function () {
        registrarLog('info', 'Servidor do Sorteador no ar', { porta: config.porta, modo_pagamento: config.modoPagamento });
    });

    // Desligamento gracioso (docker stop envia SIGTERM).
    let desligando = false;
    async function desligar(sinal) {
        if (desligando) {
            return;
        }
        desligando = true;
        registrarLog('info', 'Desligando', { sinal: sinal });
        pararLimpeza();
        const forcar = setTimeout(function () {
            process.exit(1);
        }, 10000);
        forcar.unref();
        try {
            await app.fechar();
        } finally {
            process.exit(0);
        }
    }
    process.on('SIGTERM', desligar);
    process.on('SIGINT', desligar);
}

try {
    iniciar();
} catch (erro) {
    registrarLog('erro', 'Falha ao iniciar', { motivo: String(erro && erro.message) });
    process.exit(1);
}
