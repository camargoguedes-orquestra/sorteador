/*
 * config.js — lê a configuração do servidor a partir das variáveis de ambiente.
 *
 * Todas as variáveis estão descritas em docs/CONTRATO-API.md. Valores inválidos fazem o
 * servidor parar logo ao iniciar (é melhor falhar cedo do que cobrar o valor errado).
 * Os testes chamam lerConfig() com um objeto próprio no lugar de process.env.
 */
'use strict';

// Lê um número (aceita vírgula ou ponto como separador decimal) e confere os limites.
function numero(env, nome, padrao, minimo, maximo) {
    const bruto = env[nome];
    if (bruto === undefined || String(bruto).trim() === '') {
        return padrao;
    }
    const valor = Number(String(bruto).trim().replace(',', '.'));
    if (!Number.isFinite(valor) || valor < minimo || valor > maximo) {
        throw new Error('Variável ' + nome + ' inválida: deve ser um número entre ' + minimo + ' e ' + maximo);
    }
    return valor;
}

// Lê um texto (sem espaços nas pontas); vazio vira o padrão.
function texto(env, nome, padrao) {
    const bruto = env[nome];
    if (bruto === undefined || String(bruto).trim() === '') {
        return padrao;
    }
    return String(bruto).trim();
}

// Monta o objeto de configuração usado por todo o servidor.
function lerConfig(env) {
    env = env || process.env;

    // URL pública do site, sem barra no fim (base dos links de gestão, verificação e webhook).
    const urlPublica = texto(env, 'URL_PUBLICA', 'http://localhost:8080').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/?#]+$/.test(urlPublica)) {
        throw new Error('URL_PUBLICA inválida: use só esquema e domínio, por exemplo https://sorteador.exemplo.com.br');
    }

    // Preço guardado em centavos (inteiro) para não ter erro de arredondamento.
    const preco = numero(env, 'PRECO_SORTEIO', 19.9, 0.01, 100000);
    const precoCentavos = Math.round(preco * 100);

    const mpApiUrl = texto(env, 'MP_API_URL', 'https://api.mercadopago.com').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s?#]+$/.test(mpApiUrl)) {
        throw new Error('MP_API_URL inválida');
    }

    const config = {
        porta: numero(env, 'PORTA_API', 3001, 0, 65535),
        diretorioDados: texto(env, 'DIRETORIO_DADOS', '/dados'),
        urlPublica: urlPublica,
        precoCentavos: precoCentavos,
        preco: precoCentavos / 100,
        diasVideosGratis: numero(env, 'DIAS_VIDEOS_GRATIS', 5, 0, 3650),
        diasVideosPagos: numero(env, 'DIAS_VIDEOS_PAGOS', 365, 1, 3650),
        diasAuditoria: numero(env, 'DIAS_AUDITORIA', 365, 1, 36500),
        // Tamanhos em MB (1 MB = 1024 × 1024 bytes); guardamos também em bytes.
        maxMbVideo: numero(env, 'MAX_MB_VIDEO', 60, 0.001, 10240),
        maxMbSorteio: numero(env, 'MAX_MB_SORTEIO', 1024, 0.001, 102400),
        mpPublicKey: texto(env, 'MP_PUBLIC_KEY', ''),
        mpAccessToken: texto(env, 'MP_ACCESS_TOKEN', ''),
        mpWebhookSecret: texto(env, 'MP_WEBHOOK_SECRET', ''),
        mpApiUrl: mpApiUrl,
        smtp: {
            servidor: texto(env, 'SMTP_SERVIDOR', ''),
            porta: numero(env, 'SMTP_PORTA', 587, 1, 65535),
            usuario: texto(env, 'SMTP_USUARIO', ''),
            senha: texto(env, 'SMTP_SENHA', ''),
            remetente: texto(env, 'SMTP_REMETENTE', 'Sorteador <nao-responda@orquestrasistemas.com.br>')
        },
        // Pasta do site para servir arquivos estáticos (só em desenvolvimento).
        siteDir: texto(env, 'SITE_DIR', ''),
        // Limites de requisições por IP a cada minuto: escrita (POST/PUT), leitura (GET) e webhook.
        limiteEscritasPorMinuto: numero(env, 'LIMITE_ESCRITAS_POR_MINUTO', 60, 1, 1000000),
        limiteLeiturasPorMinuto: numero(env, 'LIMITE_LEITURAS_POR_MINUTO', 300, 1, 1000000),
        limiteWebhookPorMinuto: numero(env, 'LIMITE_WEBHOOK_POR_MINUTO', 60, 1, 1000000),
        // Página pública de acompanhamento ao vivo: várias pessoas na mesma rede (Wi-Fi, operadora)
        // podem sair com o mesmo IP, por isso o limite é mais folgado que o de leitura.
        limitePublicoPorMinuto: numero(env, 'LIMITE_PUBLICO_POR_MINUTO', 1200, 1, 1000000),
        // Pedidos de vídeo público (assistir/baixar) por IP por minuto (o player pede em pedaços).
        limiteVideosPublicosPorMinuto: numero(env, 'LIMITE_VIDEOS_PUBLICOS_POR_MINUTO', 120, 1, 1000000),
        /*
         * Limites de chamadas à API do Mercado Pago por minuto, em "baldes" GLOBAIS separados
         * (esgotar as consultas não impede criar pagamentos nem processar o webhook) e por IP
         * (para chamadas disparadas por visitantes: consultas, criação, preferência).
         */
        limiteMpConsultasPorMinuto: numero(env, 'LIMITE_MP_CONSULTAS_POR_MINUTO', 60, 1, 1000000),
        limiteMpCriacaoPorMinuto: numero(env, 'LIMITE_MP_CRIACAO_POR_MINUTO', 40, 1, 1000000),
        limiteMpWebhookPorMinuto: numero(env, 'LIMITE_MP_WEBHOOK_POR_MINUTO', 40, 1, 1000000),
        limiteMpPorIpPorMinuto: numero(env, 'LIMITE_MP_POR_IP_POR_MINUTO', 10, 1, 1000000),
        // Cotas de disco: total de vídeos guardados e bytes enviados por IP em 24 h.
        maxGbTotal: numero(env, 'MAX_GB_TOTAL', 20, 0.001, 100000),
        maxMbIpDia: numero(env, 'MAX_MB_IP_DIA', 2048, 0.001, 10000000),
        // E-mails por dia (a cota do Brevo é compartilhada com outros sistemas) e por destinatário.
        maxEmailsDia: numero(env, 'MAX_EMAILS_DIA', 150, 0, 1000000),
        maxEmailsRegistroPorDestinatarioDia: 3,
        // Segredo dos tickets de download (vazio = gerado e guardado em DIRETORIO_DADOS).
        segredoTickets: texto(env, 'SEGREDO_TICKETS', ''),
        // Por quantos dias o registro de acessos é guardado (Marco Civil da Internet, art. 15: 6 meses).
        diasRegistroAcessos: numero(env, 'DIAS_REGISTRO_ACESSOS', 180, 1, 3650)
    };
    config.maxBytesVideo = Math.floor(config.maxMbVideo * 1024 * 1024);
    config.maxBytesSorteio = Math.floor(config.maxMbSorteio * 1024 * 1024);
    config.maxBytesTotal = Math.floor(config.maxGbTotal * 1024 * 1024 * 1024);
    config.maxBytesIpDia = Math.floor(config.maxMbIpDia * 1024 * 1024);

    /*
     * Modo de pagamento — falha FECHADA:
     *   real        MP_ACCESS_TOKEN definido (com URL_PUBLICA https, credencial de teste "TEST-" é recusada);
     *   simulado    só com PAGAMENTO_SIMULADO=1 explícito e sem MP_ACCESS_TOKEN (aprova sem dinheiro);
     *   indisponivel qualquer outro caso: as rotas de pagamento respondem 503.
     * config.problemaPagamento explica (para o log) por que ficou indisponível.
     */
    config.producao = /^https:\/\//.test(urlPublica);
    config.problemaPagamento = '';
    if (config.mpAccessToken) {
        if (config.producao && /^TEST-/i.test(config.mpAccessToken)) {
            config.modoPagamento = 'indisponivel';
            config.problemaPagamento = 'MP_ACCESS_TOKEN de TESTE com URL_PUBLICA https: pagamentos desativados';
        } else {
            config.modoPagamento = 'real';
        }
    } else if (texto(env, 'PAGAMENTO_SIMULADO', '') === '1') {
        config.modoPagamento = 'simulado';
    } else {
        config.modoPagamento = 'indisponivel';
        config.problemaPagamento = 'sem MP_ACCESS_TOKEN e sem PAGAMENTO_SIMULADO=1: pagamentos desativados';
    }
    return config;
}

module.exports = { lerConfig };
