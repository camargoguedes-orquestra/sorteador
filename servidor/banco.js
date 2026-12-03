/*
 * banco.js — banco SQLite (node:sqlite, nativo do Node 22) e o esquema das tabelas.
 *
 * Tabelas (nomes em português):
 *   sorteios          um registro por compromisso (manifesto, beacon, prazos, e-mail, token em hash)
 *   eventos           corrente de eventos do sorteio; só acrescenta, nunca altera
 *   videos            vídeos recebidos (o registro fica mesmo depois de o arquivo ser apagado)
 *   pagamentos        pagamentos no Mercado Pago (ou simulados)
 *   emails_enviados   e-mails enviados ou só registrados (destinatário mascarado, sem o corpo)
 *   registro_acessos  requisições recebidas, para auditoria interna (sem tokens e sem query string)
 *
 * Sobre dados pessoais: o e-mail (opcional) fica em sorteios.email porque é preciso para o aviso
 * de vencimento dos vídeos e para o recibo do pagamento. Ele nunca sai em rotas públicas e é
 * apagado junto com a auditoria. O token de gestão nunca é guardado: só o SHA-256 dele.
 * Datas: texto ISO 8601 em UTC (ex.: 2026-12-03T20:09:00.000Z), que ordena corretamente.
 */
'use strict';

const { DatabaseSync } = require('node:sqlite');

const ESQUEMA = `
CREATE TABLE IF NOT EXISTS sorteios (
    id                          INTEGER PRIMARY KEY,
    compromisso_sha256          TEXT NOT NULL UNIQUE,
    id_sorteio                  TEXT NOT NULL,
    titulo                      TEXT,
    grupo                       TEXT,
    manifesto_canonico          TEXT,              -- vira NULL quando a auditoria expira
    rodada                      INTEGER NOT NULL,
    horario_rodada_utc          TEXT NOT NULL,
    beacon_json                 TEXT,
    sequencia_json              TEXT,
    token_gestao_sha256         TEXT NOT NULL UNIQUE,
    email                       TEXT,
    guardar_videos              INTEGER NOT NULL DEFAULT 0,
    registrado_em_utc           TEXT NOT NULL,
    registrado_antes_da_rodada  INTEGER NOT NULL,
    videos_expiram_em           TEXT,
    auditoria_expira_em         TEXT NOT NULL,
    pago                        INTEGER NOT NULL DEFAULT 0,
    aviso_vencimento_enviado_em TEXT,
    auditoria_apagada_em        TEXT,
    videos_expiram_gratis       TEXT,              -- prazo GRÁTIS original (base do recálculo dos prazos pagos)
    auditoria_original          TEXT,              -- prazo original da auditoria
    mp_preference_id            TEXT,              -- preferência do Mercado Pago (saldo/carteira)
    mp_preference_criada_em     TEXT,
    atualizado_em_utc           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eventos (
    sorteio_id      INTEGER NOT NULL REFERENCES sorteios(id),
    seq             INTEGER NOT NULL,
    quando_utc      TEXT NOT NULL,
    tipo            TEXT NOT NULL,
    dados_json      TEXT NOT NULL,
    anterior        TEXT NOT NULL,
    hash            TEXT NOT NULL,
    recebido_em_utc TEXT NOT NULL,
    PRIMARY KEY (sorteio_id, seq)
);

CREATE TABLE IF NOT EXISTS videos (
    id              INTEGER PRIMARY KEY,
    sorteio_id      INTEGER NOT NULL REFERENCES sorteios(id),
    sha256          TEXT NOT NULL,
    arquivo         TEXT NOT NULL,                 -- nome para exibir/baixar (não é caminho)
    extensao        TEXT NOT NULL,                 -- mp4 ou webm
    tipo_conteudo   TEXT NOT NULL,
    bytes           INTEGER NOT NULL,
    recebido_em_utc TEXT NOT NULL,
    apagado_em      TEXT,
    UNIQUE (sorteio_id, sha256)
);

CREATE TABLE IF NOT EXISTS pagamentos (
    id                  INTEGER PRIMARY KEY,
    sorteio_id          INTEGER NOT NULL REFERENCES sorteios(id),
    mp_pagamento_id     TEXT UNIQUE,
    chave_idempotencia  TEXT NOT NULL UNIQUE,
    metodo              TEXT,
    valor_centavos      INTEGER NOT NULL,
    situacao            TEXT NOT NULL,
    detalhe             TEXT,
    simulado            INTEGER NOT NULL DEFAULT 0,
    pix_qr_code         TEXT,
    pix_qr_code_base64  TEXT,
    pix_ticket_url      TEXT,
    criado_em_utc       TEXT NOT NULL,
    atualizado_em_utc   TEXT NOT NULL,
    aprovado_em_utc     TEXT,
    prazo_estendido_em  TEXT,                      -- preenchido uma única vez (idempotência)
    videos_antes        TEXT,                      -- prazos ANTES de estender (para reverter num estorno)
    auditoria_antes     TEXT,
    videos_depois       TEXT,
    revertido_em        TEXT                       -- estorno/chargeback já revertido (idempotência)
);

-- Reservas de espaço enquanto um vídeo está sendo recebido (evita corrida entre envios paralelos).
CREATE TABLE IF NOT EXISTS reservas_video (
    id            INTEGER PRIMARY KEY,
    sorteio_id    INTEGER NOT NULL,
    ip            TEXT NOT NULL,
    bytes         INTEGER NOT NULL,
    criado_em_utc TEXT NOT NULL
);

-- Bytes de vídeo enviados por IP por dia (cota contra uso do servidor como depósito de arquivos).
-- Guardado só por 2 dias (a limpeza apaga o resto).
CREATE TABLE IF NOT EXISTS envios_por_ip (
    ip    TEXT NOT NULL,
    dia   TEXT NOT NULL,                           -- AAAA-MM-DD (UTC)
    bytes INTEGER NOT NULL,
    PRIMARY KEY (ip, dia)
);

CREATE TABLE IF NOT EXISTS emails_enviados (
    id                    INTEGER PRIMARY KEY,
    sorteio_id            INTEGER REFERENCES sorteios(id),
    tipo                  TEXT NOT NULL,           -- registro, pagamento_aprovado, aviso_vencimento
    destinatario_mascarado TEXT NOT NULL,
    destinatario_sha256   TEXT,                    -- para limitar e-mails por endereço sem guardar o endereço
    assunto               TEXT NOT NULL,
    situacao              TEXT NOT NULL,           -- enviado, so_registrado, falhou
    erro                  TEXT,
    criado_em_utc         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS registro_acessos (
    id           INTEGER PRIMARY KEY,
    quando_utc   TEXT NOT NULL,
    ip           TEXT,
    metodo       TEXT NOT NULL,
    rota         TEXT NOT NULL,                    -- só o caminho, nunca a query string (?t=token)
    situacao     INTEGER NOT NULL,
    duracao_ms   INTEGER,
    detalhe      TEXT
);

CREATE INDEX IF NOT EXISTS idx_sorteios_videos_expiram ON sorteios(videos_expiram_em);
CREATE INDEX IF NOT EXISTS idx_sorteios_auditoria_expira ON sorteios(auditoria_expira_em);
CREATE INDEX IF NOT EXISTS idx_videos_sorteio ON videos(sorteio_id);
CREATE INDEX IF NOT EXISTS idx_pagamentos_sorteio ON pagamentos(sorteio_id);
CREATE INDEX IF NOT EXISTS idx_registro_acessos_quando ON registro_acessos(quando_utc);
CREATE INDEX IF NOT EXISTS idx_emails_criado ON emails_enviados(criado_em_utc);
`;

/*
 * Migrações simples: acrescenta colunas que não existiam em bancos criados por versões anteriores.
 * (CREATE TABLE IF NOT EXISTS não altera uma tabela que já existe.)
 */
const COLUNAS_NOVAS = [
    ['sorteios', 'mp_preference_id', 'TEXT'],
    ['sorteios', 'mp_preference_criada_em', 'TEXT'],
    ['sorteios', 'videos_expiram_gratis', 'TEXT'],
    ['sorteios', 'auditoria_original', 'TEXT'],
    ['pagamentos', 'videos_antes', 'TEXT'],
    ['pagamentos', 'auditoria_antes', 'TEXT'],
    ['pagamentos', 'videos_depois', 'TEXT'],
    ['pagamentos', 'revertido_em', 'TEXT'],
    ['emails_enviados', 'destinatario_sha256', 'TEXT']
];

function migrar(banco) {
    for (const [tabela, coluna, tipo] of COLUNAS_NOVAS) {
        const existentes = banco.prepare('PRAGMA table_info(' + tabela + ')').all().map(function (c) {
            return c.name;
        });
        if (!existentes.includes(coluna)) {
            banco.exec('ALTER TABLE ' + tabela + ' ADD COLUMN ' + coluna + ' ' + tipo);
        }
    }
}

// Abre (ou cria) o banco no caminho indicado e garante o esquema.
function abrirBanco(caminho) {
    const banco = new DatabaseSync(caminho);
    // WAL: leituras não bloqueiam escritas; espera um pouco se o arquivo estiver ocupado.
    banco.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    banco.exec(ESQUEMA);
    migrar(banco);
    return banco;
}

/*
 * Executa uma função dentro de uma transação (BEGIN IMMEDIATE … COMMIT).
 * Se a função lançar erro, desfaz tudo (ROLLBACK) e repassa o erro.
 * A função precisa ser síncrona: o DatabaseSync não deixa outra requisição entrar no meio.
 */
function transacao(banco, funcao) {
    banco.exec('BEGIN IMMEDIATE');
    try {
        const resultado = funcao();
        banco.exec('COMMIT');
        return resultado;
    } catch (erro) {
        banco.exec('ROLLBACK');
        throw erro;
    }
}

module.exports = { abrirBanco, transacao };
