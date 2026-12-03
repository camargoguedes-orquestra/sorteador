/*
 * tickets.js — links de download curtos e assinados (no lugar de ?t=<token> na URL).
 *
 * POST /api/gestao/videos/:sha256/ticket devolve uma URL com
 *   ?ticket=<HMAC-SHA256(segredo, "<sha256>|<compromisso>|<expira>")>&expira=<segundos desde 1970>
 * válida por 5 minutos. Ela pode vazar (histórico, Referer, registros do proxy) sem expor o token
 * de gestão, e só serve para aquele vídeo e por pouco tempo.
 *
 * O segredo vem de SEGREDO_TICKETS ou é gerado na primeira vez e guardado em
 * DIRETORIO_DADOS/segredo-tickets (permissão 0600).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { iguaisTempoConstante } = require('./util.js');

const VALIDADE_SEGUNDOS = 5 * 60;

// Lê (ou cria) o segredo dos tickets.
function obterSegredo(config) {
    if (config.segredoTickets) {
        return config.segredoTickets;
    }
    const arquivo = path.join(config.diretorioDados, 'segredo-tickets');
    try {
        const existente = fs.readFileSync(arquivo, 'utf8').trim();
        if (/^[0-9a-f]{64}$/.test(existente)) {
            return existente;
        }
    } catch (erro) {
        // ainda não existe
    }
    const novo = crypto.randomBytes(32).toString('hex');
    // "wx": não sobrescreve se outro processo criou no meio tempo.
    try {
        fs.writeFileSync(arquivo, novo + '\n', { mode: 0o600, flag: 'wx' });
    } catch (erro) {
        if (erro.code === 'EEXIST') {
            return fs.readFileSync(arquivo, 'utf8').trim();
        }
        throw erro;
    }
    return novo;
}

function assinar(segredo, sha256, compromisso, expira) {
    return crypto.createHmac('sha256', segredo).update(sha256 + '|' + compromisso + '|' + expira).digest('hex');
}

// Cria um ticket para o vídeo; "agoraMs" vem do relógio do servidor.
function gerarTicket(segredo, sha256, compromisso, agoraMs) {
    const expira = Math.floor(agoraMs / 1000) + VALIDADE_SEGUNDOS;
    return { ticket: assinar(segredo, sha256, compromisso, expira), expira: expira };
}

// Confere um ticket: assinatura em tempo constante e validade (não vencido nem longe demais no futuro).
function ticketValido(segredo, sha256, compromisso, ticket, expiraTexto, agoraMs) {
    if (!/^[0-9a-f]{64}$/.test(String(ticket || '')) || !/^\d{1,12}$/.test(String(expiraTexto || ''))) {
        return false;
    }
    const expira = Number(expiraTexto);
    const agora = Math.floor(agoraMs / 1000);
    if (expira < agora || expira > agora + VALIDADE_SEGUNDOS + 60) {
        return false;
    }
    return iguaisTempoConstante(assinar(segredo, sha256, compromisso, expira), ticket);
}

module.exports = { obterSegredo, gerarTicket, ticketValido, VALIDADE_SEGUNDOS };
