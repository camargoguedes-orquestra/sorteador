/*
 * limpeza.js — tarefa de hora em hora:
 *   1. apaga os arquivos de vídeo com prazo vencido (o registro fica em "videos", com apagado_em);
 *      exceção: se houver pagamento pendente criado nas últimas 24 h, espera (o Pix pode cair);
 *   2. depois de auditoria_expira_em, apaga a auditoria do sorteio (eventos, manifesto, beacon,
 *      e-mail); fica só uma linha mínima com o compromisso e as datas, e os pagamentos;
 *   3. um dia antes de os vídeos gratuitos vencerem, envia o aviso por e-mail (uma única vez);
 *   4. retenção mínima do e-mail: apaga sorteios.email quando ele não é mais necessário
 *      (sem vídeos guardados, já pago, vídeos vencidos ou aviso já enviado) e não há pagamento
 *      pendente recente (o e-mail ainda serviria para o recibo);
 *   5. apaga o registro de acessos mais antigo que DIAS_REGISTRO_ACESSOS (padrão 180 dias, Marco
 *      Civil art. 15) e acima de MAX_LINHAS_ACESSOS linhas, a cota por IP de dias passados, reservas
 *      de envio abandonadas e arquivos temporários de envio.
 * executarLimpeza recebe o "agora" (ms) para os testes poderem simular a passagem do tempo.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { transacao } = require('./banco.js');
const { UM_DIA_MS, iso, ehHex64, registrarLog } = require('./util.js');
const comum = require('./rotas/comum.js');

const UMA_HORA_MS = 60 * 60 * 1000;
const MAX_LINHAS_ACESSOS = 500000;

// Apaga um arquivo sem reclamar se ele já não existir.
function apagarArquivo(caminho) {
    try {
        fs.unlinkSync(caminho);
    } catch (erro) {
        if (erro.code !== 'ENOENT') {
            throw erro;
        }
    }
}

function executarLimpeza(ctx, agoraMs) {
    const { banco, config } = ctx;
    const agora = iso(agoraMs);
    const resultado = { videos_apagados: 0, auditorias_apagadas: 0, avisos: 0, emails_apagados: 0, acessos_apagados: 0 };

    // 1. Vídeos vencidos (exceto com pagamento pendente recente).
    const vencidos = banco.prepare(
        `SELECT v.id, v.sha256, v.extensao, s.compromisso_sha256
           FROM videos v JOIN sorteios s ON s.id = v.sorteio_id
          WHERE v.apagado_em IS NULL
            AND (s.videos_expiram_em IS NULL OR s.videos_expiram_em <= ?)
            AND NOT EXISTS (SELECT 1 FROM pagamentos p
                             WHERE p.sorteio_id = s.id AND p.simulado = 0
                               AND p.situacao IN ('criando', 'pending', 'in_process', 'authorized')
                               AND p.criado_em_utc > ?)`
    ).all(agora, iso(agoraMs - UM_DIA_MS));
    const marcarApagado = banco.prepare('UPDATE videos SET apagado_em = ? WHERE id = ?');
    for (const v of vencidos) {
        apagarArquivo(comum.caminhoVideo(config, v.compromisso_sha256, v.sha256, v.extensao));
        marcarApagado.run(agora, v.id);
        resultado.videos_apagados++;
    }

    // 2. Auditorias vencidas.
    const auditorias = banco.prepare('SELECT id, compromisso_sha256 FROM sorteios WHERE auditoria_apagada_em IS NULL AND auditoria_expira_em <= ?').all(agora);
    for (const s of auditorias) {
        // Vídeos que ainda existirem saem junto.
        const restantes = banco.prepare('SELECT id, sha256, extensao FROM videos WHERE sorteio_id = ? AND apagado_em IS NULL').all(s.id);
        for (const v of restantes) {
            apagarArquivo(comum.caminhoVideo(config, s.compromisso_sha256, v.sha256, v.extensao));
            marcarApagado.run(agora, v.id);
            resultado.videos_apagados++;
        }
        transacao(banco, function () {
            banco.prepare('DELETE FROM eventos WHERE sorteio_id = ?').run(s.id);
            banco.prepare(
                `UPDATE sorteios SET manifesto_canonico = NULL, beacon_json = NULL, sequencia_json = NULL, email = NULL,
                        titulo = NULL, grupo = NULL, auditoria_apagada_em = ?, atualizado_em_utc = ? WHERE id = ?`
            ).run(agora, agora, s.id);
        });
        try {
            fs.rmSync(path.join(comum.pastaVideos(config), s.compromisso_sha256), { recursive: true, force: true });
        } catch (erro) {
            // pasta já não existe
        }
        resultado.auditorias_apagadas++;
    }

    // 3. Aviso de vencimento: vídeos gratuitos que vencem nas próximas 24 h, com e-mail e vídeos guardados.
    const avisar = banco.prepare(
        `SELECT s.* FROM sorteios s
          WHERE s.email IS NOT NULL AND s.pago = 0 AND s.guardar_videos = 1
            AND s.aviso_vencimento_enviado_em IS NULL AND s.auditoria_apagada_em IS NULL
            AND s.videos_expiram_em > ? AND s.videos_expiram_em <= ?
            AND EXISTS (SELECT 1 FROM videos v WHERE v.sorteio_id = s.id AND v.apagado_em IS NULL)`
    ).all(agora, iso(agoraMs + UM_DIA_MS));
    for (const s of avisar) {
        // Marca antes de enviar: no máximo um aviso por sorteio, mesmo se o SMTP falhar.
        banco.prepare('UPDATE sorteios SET aviso_vencimento_enviado_em = ? WHERE id = ?').run(agora, s.id);
        ctx.correio.emailAvisoVencimento(s);
        resultado.avisos++;
    }

    // 4. Retenção mínima do e-mail (depois dos avisos acima).
    resultado.emails_apagados = Number(banco.prepare(
        `UPDATE sorteios SET email = NULL
          WHERE email IS NOT NULL
            AND (guardar_videos = 0 OR pago = 1 OR videos_expiram_em IS NULL OR videos_expiram_em <= ? OR aviso_vencimento_enviado_em IS NOT NULL)
            AND (pago = 1 OR NOT EXISTS (SELECT 1 FROM pagamentos p
                             WHERE p.sorteio_id = sorteios.id AND p.simulado = 0
                               AND p.situacao IN ('criando', 'pending', 'in_process', 'authorized')
                               AND p.criado_em_utc > ?))`
    ).run(agora, iso(agoraMs - UM_DIA_MS)).changes);

    // 5. Registro de acessos (por dias e por quantidade), cota por IP, reservas e temporários.
    resultado.acessos_apagados = Number(banco.prepare('DELETE FROM registro_acessos WHERE quando_utc < ?').run(iso(agoraMs - config.diasRegistroAcessos * UM_DIA_MS)).changes);
    resultado.acessos_apagados += Number(banco.prepare(
        'DELETE FROM registro_acessos WHERE id <= (SELECT id FROM registro_acessos ORDER BY id DESC LIMIT 1 OFFSET ?)'
    ).run(MAX_LINHAS_ACESSOS).changes);
    banco.prepare('DELETE FROM envios_por_ip WHERE dia < ?').run(iso(agoraMs - 2 * UM_DIA_MS).slice(0, 10));
    banco.prepare('DELETE FROM reservas_video WHERE criado_em_utc < ?').run(iso(agoraMs - 3 * UMA_HORA_MS));
    const base = comum.pastaVideos(config);
    let pastas = [];
    try {
        pastas = fs.readdirSync(base);
    } catch (erro) {
        pastas = [];
    }
    for (const nome of pastas) {
        if (!ehHex64(nome)) {
            continue;
        }
        let arquivos = [];
        try {
            arquivos = fs.readdirSync(path.join(base, nome));
        } catch (erro) {
            continue;
        }
        for (const arquivo of arquivos) {
            if (arquivo.startsWith('.envio-')) {
                const caminho = path.join(base, nome, arquivo);
                try {
                    if (fs.statSync(caminho).mtimeMs < agoraMs - UMA_HORA_MS) {
                        apagarArquivo(caminho);
                    }
                } catch (erro) {
                    // ignorado
                }
            }
        }
    }

    if (resultado.videos_apagados || resultado.auditorias_apagadas || resultado.avisos) {
        registrarLog('info', 'Limpeza executada', resultado);
    }
    return resultado;
}

// Agenda a limpeza a cada hora (e uma vez logo depois de iniciar). Devolve a função que para.
function iniciarLimpezaPeriodica(ctx) {
    function rodar() {
        try {
            executarLimpeza(ctx, ctx.agora());
        } catch (erro) {
            registrarLog('erro', 'Falha na limpeza', { motivo: String(erro && erro.message).slice(0, 200) });
        }
    }
    const inicial = setTimeout(rodar, 30 * 1000);
    const periodica = setInterval(rodar, UMA_HORA_MS);
    inicial.unref();
    periodica.unref();
    return function parar() {
        clearTimeout(inicial);
        clearInterval(periodica);
    };
}

module.exports = { executarLimpeza, iniciarLimpezaPeriodica, MAX_LINHAS_ACESSOS };
