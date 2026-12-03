# Guarda no servidor (vídeos 5 dias grátis + pagamento Mercado Pago, auditoria por 1 ano)

> **Situação (03/12/2026): implementado.** Este documento registra as decisões de projeto. A
> referência técnica atual das rotas e regras é [CONTRATO-API.md](CONTRATO-API.md); o código está
> em `servidor/` (API) e `site/js/servidor.js`, `site/gestao.html` (site).

Decisões tomadas em 03/12/2026: servidor em **Node.js**, cobrança com **valor fixo por sorteio**,
acesso por **link secreto** (sem cadastro) e envio **opcional no modo auditável**: a auditoria
sempre vai para o servidor; os vídeos só vão se a pessoa marcar "guardar no servidor".

## O que muda para quem usa

1. Ao **gerar o compromisso** (modo auditável), o manifesto e o hash são enviados ao servidor, que
   registra o horário de recebimento. Esse registro **independe de quem sorteia** e reforça o ponto
   mais fraco de hoje (a prova de que o compromisso existia antes da rodada). A página pública
   `verificar.html#c=…` passa a encontrar o pacote sozinha, sem precisar do arquivo .json.
2. Cada evento (sorteio, anulação, hash do vídeo) é enviado logo em seguida. O servidor confere a
   corrente de hashes e a sequência com o mesmo `auditoria.js` e recusa eventos que não conferem.
3. Com "guardar vídeos no servidor" marcado, cada MP4 é enviado após a gravação. O servidor confere
   se o SHA-256 recebido é o registrado no evento `video`.
4. Quem sorteia recebe um **link de gestão secreto** (e, se quiser, por e-mail). Nele: baixar
   vídeos e pacote, ver quantos dias faltam e **pagar via Pix** para manter os vídeos.
5. Os vídeos ficam **5 dias grátis**. Com o pagamento (valor fixo por sorteio), ficam por **mais 1 ano**
   (prazo a confirmar). Sem pagamento, são apagados no 6º dia. A **auditoria fica 1 ano** no mínimo,
   paga ou não, e a página pública continua funcionando.

O README hoje promete que "nada é enviado ao servidor". Isso continua valendo para o sorteio comum;
no auditável, a tela diz claramente o que é enviado.

## Arquitetura

```
proxy Caddy (HTTPS) ── sorteador.orquestrasistemas.com.br
    ├── /            → contêiner web (Caddy, site estático — como hoje)
    └── /api/*       → contêiner api (Node.js 22)
                          ├── banco SQLite (node:sqlite) em volume  /dados/sorteador.db
                          └── vídeos em volume                       /dados/videos/<id>/<sha256>.mp4
Mercado Pago (Pix) ──webhook──► /api/pagamentos/notificacao
```

- **SQLite** basta para o volume esperado e não precisa de outro contêiner. Se preferir PostgreSQL
  (como no projeto de BI), as tabelas abaixo são as mesmas.
- Sem dependências npm além do necessário (`node:http`, `node:sqlite`, `fetch` nativo).

## Tabelas (nomes em português)

| Tabela | Campos principais |
| --- | --- |
| `sorteios` | `id` (id_sorteio do manifesto), `compromisso_sha256` (único), `manifesto_canonico`, `rodada`, `recebido_em`, `token_gestao_hash` (SHA-256 do link secreto; o link em si não é guardado), `email` (opcional), `auditoria_expira_em` (+1 ano), `videos_expiram_em` (+5 dias), `situacao` |
| `eventos` | `sorteio_id`, `seq`, `tipo`, `dados_json`, `anterior`, `hash`, `recebido_em` — só acrescenta, nunca altera |
| `videos` | `sorteio_id`, `sha256`, `arquivo`, `bytes`, `recebido_em`, `apagado_em` |
| `pagamentos` | `sorteio_id`, `mp_pagamento_id`, `valor_centavos`, `situacao` (pending/approved/…), `criado_em`, `aprovado_em`, `chave_idempotencia` |
| `registro_acessos` | operações administrativas e falhas, para auditoria interna |

## Rotas

| Método | Rota | Para quê |
| --- | --- | --- |
| POST | `/api/sorteios` | Registra o compromisso (manifesto + hash); devolve o link de gestão |
| POST | `/api/sorteios/:id/eventos` | Acrescenta um evento (servidor confere a corrente e a sequência) |
| PUT | `/api/sorteios/:id/videos/:sha256` | Envia um vídeo (confere o tamanho e o SHA-256) |
| GET | `/api/publico/:compromisso` | Pacote público (manifesto, beacon, eventos) — usado pelo `verificar.html` |
| GET | `/api/gestao/:token` | Situação, prazos, vídeos (página de gestão) |
| POST | `/api/gestao/:token/pix` | Cria a cobrança Pix (QR + copia e cola) no Mercado Pago |
| POST | `/api/pagamentos/notificacao` | Webhook do Mercado Pago: confere a assinatura e **consulta o pagamento na API** antes de liberar |

## Pagamento pelo Mercado Pago (Checkout Transparente + Payment Brick)

Meios aceitos (decidido em 03/12/2026): **Pix, cartão de crédito, cartão de débito e saldo Mercado Pago**.
Valor: **R$ 19,90 por sorteio**, à vista (sem parcelamento), mantém os vídeos por **1 ano**.

- A página de gestão mostra o **Payment Brick** (formulário oficial do Mercado Pago, carregado de
  `sdk.mercadopago.com`). Os dados do cartão vão do navegador direto para o Mercado Pago (token);
  o servidor do sorteador nunca recebe número de cartão.
- O Brick entrega ao servidor só os dados do pagamento já tokenizados; o servidor cria o pagamento
  com `POST https://api.mercadopago.com/v1/payments`, sempre com o valor **do servidor**
  (nunca o que vier do navegador), `external_reference = id do sorteio`, `X-Idempotency-Key`
  e `installments = 1`. Para Pix, a resposta traz o QR Code e o "copia e cola".
- Confirmação: o webhook só avisa; o servidor busca `GET /v1/payments/:id` com o token e só
  estende o prazo com `status = approved` e valor e referência conferidos. Pagamento repetido não
  estende duas vezes (idempotência).
- Credenciais **só no `.env` da VPS**, fora do Git: `MP_PUBLIC_KEY` (vai para a página),
  `MP_ACCESS_TOKEN` e `MP_WEBHOOK_SECRET` (só no servidor).
  Teste primeiro com as credenciais de teste do Mercado Pago.

## Limpeza automática

Tarefa diária no próprio servidor: apaga vídeos com `videos_expiram_em` vencido (registra em
`videos.apagado_em`) e, depois de 1 ano, a auditoria vencida, exceto as que tiverem pagamento.

## Espaço e custo

Cada vídeo de ~20 s tem cerca de 3 a 4 MB. Um sorteio com 10 prêmios fica em ~40 MB. Com 5 dias
grátis, o disco da VPS aguenta bem no começo; cobrar pelo prazo longo cobre o crescimento.

## Decisões tomadas

- [x] Valor: R$ 19,90 por sorteio; prazo pago: 1 ano
- [x] Aplicação Mercado Pago (Checkout Transparente + Payment Brick): Pix, crédito, débito e saldo
- [x] Tamanho máximo: 60 MB por vídeo e 1 GB por sorteio (configuráveis)
- [x] Link de gestão e avisos por e-mail, enviados por um servidor SMTP (variáveis `SMTP_*`)
