/*
 * email.js — envio de e-mails pelo SMTP configurado (correio central da Orquestra).
 *
 * Três mensagens: (1) sorteio registrado, (2) pagamento aprovado, (3) aviso de vencimento dos vídeos.
 * Se SMTP_SERVIDOR estiver vazio, nada é enviado: a mensagem só fica registrada no log e na tabela
 * emails_enviados (útil em desenvolvimento). A tabela guarda o destinatário MASCARADO e o assunto,
 * nunca o corpo (o e-mail de registro leva o link de gestão, que é secreto).
 * Limites: MAX_EMAILS_DIA no total por 24 h (registro só até 70% dele, o resto fica para avisos e
 * recibos) e 3 e-mails de registro por destinatário por 24 h.
 */
'use strict';

const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const { iso, mascararEmail, registrarLog } = require('./util.js');

const ASSINATURA = '\n\n--\nSorteador · Orquestra Sistemas';

// Tira quebras de linha e limita o tamanho (o título vem do usuário e vai no assunto).
function linha(texto, maximo) {
    return String(texto || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maximo || 120);
}

// Data legível em português, no fuso de Brasília.
function dataBr(textoIso) {
    if (!textoIso) {
        return '—';
    }
    return new Date(textoIso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'long', timeStyle: 'short' });
}

function criarCorreio(config, banco, agora) {
    let transporte = null;
    const pendentes = new Set(); // envios em andamento (os testes esperam por eles)

    // Cria a conexão SMTP só na primeira vez que for usada.
    function obterTransporte() {
        if (!transporte) {
            const s = config.smtp;
            transporte = nodemailer.createTransport({
                host: s.servidor,
                port: s.porta,
                secure: s.porta === 465, // 465 = TLS direto; outras portas usam STARTTLS se o servidor oferecer
                auth: s.usuario ? { user: s.usuario, pass: s.senha } : undefined,
                connectionTimeout: 15000,
                greetingTimeout: 15000,
                socketTimeout: 30000
            });
        }
        return transporte;
    }

    /*
     * Reserva a linha em emails_enviados ANTES de enviar (síncrono: dois envios simultâneos não
     * passam juntos pelo limite) e decide se pode enviar:
     *   - limite global por 24 h (MAX_EMAILS_DIA): a cota do Brevo é compartilhada com outros sistemas;
     *   - no máximo 3 e-mails de REGISTRO por destinatário por 24 h (contra uso para spam).
     * O destinatário fica só mascarado e como SHA-256 (para contar sem guardar o endereço).
     */
    function reservar(sorteioId, tipo, para, assunto) {
        const agoraMs = agora();
        const desde = iso(agoraMs - 24 * 60 * 60 * 1000);
        const hash = crypto.createHash('sha256').update(String(para).trim().toLowerCase()).digest('hex');
        const globais = banco.prepare("SELECT COUNT(*) AS n FROM emails_enviados WHERE criado_em_utc > ? AND situacao <> 'limitado'").get(desde).n;
        let situacao = 'enviando';
        // Os e-mails de registro (disparados por qualquer visitante) só usam até 70% da cota do dia;
        // o resto fica reservado para os avisos de vencimento e os recibos de pagamento.
        const limite = tipo === 'registro' ? Math.floor(config.maxEmailsDia * 0.7) : config.maxEmailsDia;
        if (globais >= limite) {
            situacao = 'limitado';
        } else if (tipo === 'registro') {
            const doEndereco = banco.prepare(
                "SELECT COUNT(*) AS n FROM emails_enviados WHERE destinatario_sha256 = ? AND tipo = 'registro' AND criado_em_utc > ? AND situacao <> 'limitado'"
            ).get(hash, desde).n;
            if (doEndereco >= config.maxEmailsRegistroPorDestinatarioDia) {
                situacao = 'limitado';
            }
        }
        const r = banco.prepare(
            'INSERT INTO emails_enviados (sorteio_id, tipo, destinatario_mascarado, destinatario_sha256, assunto, situacao, criado_em_utc) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(sorteioId, tipo, mascararEmail(para), hash, assunto, situacao, iso(agoraMs));
        return { id: Number(r.lastInsertRowid), situacao: situacao };
    }

    function concluir(id, situacao, erro) {
        banco.prepare('UPDATE emails_enviados SET situacao = ?, erro = ? WHERE id = ?').run(situacao, erro || null, id);
    }

    /*
     * Envia (ou só registra) uma mensagem. Nunca lança erro: falha de e-mail não pode derrubar o
     * registro do sorteio nem o pagamento. Devolve uma promessa que resolve com a situação.
     * Os textos são FIXOS (sem título, grupo ou nomes digitados pelo usuário), para o serviço não
     * poder ser usado para mandar mensagens de golpe em nome da Orquestra.
     */
    function enviar(sorteioId, tipo, para, assunto, texto) {
        assunto = linha(assunto, 150);
        const reserva = reservar(sorteioId, tipo, para, assunto);
        const promessa = (async function () {
            if (reserva.situacao === 'limitado') {
                registrarLog('aviso', 'E-mail não enviado (limite de envios atingido)', { tipo: tipo, para: mascararEmail(para) });
                return 'limitado';
            }
            if (!config.smtp.servidor) {
                concluir(reserva.id, 'so_registrado', null);
                registrarLog('info', 'E-mail não enviado (SMTP não configurado)', { tipo: tipo, para: mascararEmail(para) });
                return 'so_registrado';
            }
            try {
                await obterTransporte().sendMail({
                    from: config.smtp.remetente,
                    to: para,
                    subject: assunto,
                    text: texto + ASSINATURA
                });
                concluir(reserva.id, 'enviado', null);
                registrarLog('info', 'E-mail enviado', { tipo: tipo, para: mascararEmail(para) });
                return 'enviado';
            } catch (erro) {
                // A mensagem do SMTP pode citar o endereço: mascara qualquer e-mail antes de registrar.
                const motivo = linha(erro && erro.message, 200).replace(/[^\s<>"'@]+@[^\s<>"']+/g, mascararEmail);
                concluir(reserva.id, 'falhou', motivo);
                registrarLog('erro', 'Falha ao enviar e-mail', { tipo: tipo, para: mascararEmail(para), motivo: motivo });
                return 'falhou';
            }
        })();
        pendentes.add(promessa);
        promessa.finally(function () {
            pendentes.delete(promessa);
        });
        return promessa;
    }

    // Link público de verificação do sorteio.
    function linkVerificacao(compromisso) {
        return config.urlPublica + '/verificar.html#c=' + compromisso;
    }

    // Identificação curta do sorteio nos e-mails: os 8 primeiros caracteres do compromisso.
    function codigo(sorteio) {
        return sorteio.compromisso_sha256.slice(0, 8);
    }

    // (1) Sorteio registrado: link de verificação e, se o site mandou, o link de gestão.
    function emailRegistro(sorteio, linkGestao) {
        const partes = [
            'Olá!',
            '',
            'Um sorteio auditável (código ' + codigo(sorteio) + ') foi registrado no Sorteador em ' + dataBr(sorteio.registrado_em_utc) + '.',
            'Se não foi você quem registrou, ignore esta mensagem.',
            '',
            'Qualquer pessoa pode conferir o sorteio neste link público:',
            linkVerificacao(sorteio.compromisso_sha256)
        ];
        if (linkGestao) {
            partes.push(
                '',
                'Link de gestão (SECRETO — não compartilhe; com ele se baixam os vídeos e se faz o pagamento):',
                linkGestao
            );
        } else {
            partes.push('', 'Para baixar os vídeos e ver os prazos, use o link de gestão que você salvou ao criar o sorteio.');
        }
        if (sorteio.guardar_videos && sorteio.videos_expiram_em) {
            partes.push(
                '',
                'Os vídeos ficam guardados gratuitamente até ' + dataBr(sorteio.videos_expiram_em) + '. ' +
                    'Para mantê-los por mais ' + config.diasVideosPagos + ' dias, o valor é R$ ' + config.preco.toFixed(2).replace('.', ',') + ' (pela página de gestão).'
            );
        }
        partes.push('', 'A auditoria fica disponível até ' + dataBr(sorteio.auditoria_expira_em) + '.', '', 'Obrigado por usar o Sorteador!');
        return enviar(sorteio.id, 'registro', sorteio.email, 'Sorteio ' + codigo(sorteio) + ' registrado no Sorteador', partes.join('\n'));
    }

    // (2) Pagamento aprovado: novo prazo dos vídeos.
    function emailPagamentoAprovado(sorteio, videosExpiramEm) {
        const texto = [
            'Olá!',
            '',
            'Recebemos o pagamento do sorteio de código ' + codigo(sorteio) + '. Muito obrigado!',
            '',
            'Os vídeos ficam guardados até ' + dataBr(videosExpiramEm) + '.',
            '',
            'Verificação pública: ' + linkVerificacao(sorteio.compromisso_sha256)
        ].join('\n');
        return enviar(sorteio.id, 'pagamento_aprovado', sorteio.email, 'Pagamento aprovado: sorteio ' + codigo(sorteio), texto);
    }

    // (3) Aviso: os vídeos gratuitos vencem em um dia.
    function emailAvisoVencimento(sorteio) {
        const texto = [
            'Olá!',
            '',
            'Os vídeos do sorteio de código ' + codigo(sorteio) + ' ficam guardados gratuitamente só até ' + dataBr(sorteio.videos_expiram_em) + '.',
            '',
            'Se quiser, baixe os vídeos pelo link de gestão que você salvou, ou mantenha-os por mais ' +
                config.diasVideosPagos + ' dias por R$ ' + config.preco.toFixed(2).replace('.', ',') + '.',
            '',
            'A auditoria do sorteio continua disponível no link público:',
            linkVerificacao(sorteio.compromisso_sha256)
        ].join('\n');
        return enviar(sorteio.id, 'aviso_vencimento', sorteio.email, 'Os vídeos do sorteio ' + codigo(sorteio) + ' vencem amanhã', texto);
    }

    return {
        emailRegistro,
        emailPagamentoAprovado,
        emailAvisoVencimento,
        // Espera todos os envios em andamento (usado nos testes e ao desligar).
        aguardar: function () {
            return Promise.allSettled(Array.from(pendentes));
        },
        fechar: function () {
            if (transporte) {
                transporte.close();
            }
        }
    };
}

module.exports = { criarCorreio };
