# Contrato da API do Sorteador (`/api`)

Documento de referência entre o site (`site/`), o servidor (`servidor/`) e o correio central
(`correio/`). Público: não contém segredos nem detalhes internos da infraestrutura.

## Visão geral

```
navegador ──HTTPS──► proxy da hospedagem ──► contêiner web (Caddy)
                                               ├── /        → arquivos de site/
                                               └── /api/*   → contêiner api (Node.js 22) :3001
api ──SMTP (AUTH)──► correio central (Postfix) ──► Brevo ──► destinatário
api ──HTTPS──► api.mercadopago.com  /  api.drand.sh
```

- O contêiner `web` faz o proxy de `/api/*` para `api:3001` na rede interna do compose. Só a
  porta do `web` é publicada (como hoje).
- Banco **SQLite** (`node:sqlite`, nativo do Node 22) em `/dados/sorteador.db`; vídeos em
  `/dados/videos/<compromisso>/<sha256>.<ext>`. `/dados` é um volume persistente.
- Respostas sempre em JSON `{"ok": true, ...}` ou `{"ok": false, "erro": "mensagem em português"}`.
- CORS: `Access-Control-Allow-Origin` só para a origem de `URL_PUBLICA`, com `Vary: Origin`. A origem
  `null` (site aberto direto do disco, `file://`) só é aceita em **desenvolvimento** (`URL_PUBLICA` http);
  em produção (https) não, porque `null` também é a origem de iframes `sandbox` de qualquer site.
  Consequência: a página aberta do disco **não** registra no servidor de produção (o modo auditável
  funciona só no navegador). Rotas JSON exigem `Content-Type` exatamente `application/json` (no máximo
  com `; charset=utf-8`), senão `415` — tipos "simples" (`text/plain`, formulários) não passam sem a
  pré-verificação de CORS. Motivo: com `*`, qualquer outro site poderia usar a
  API a partir do navegador dos visitantes dele (disparar e-mails, registrar sorteios ou enviar
  arquivos usando o IP de outras pessoas, contornando o limite por IP). A autenticação continua por
  token no cabeçalho, sem cookies.

## Configuração (variáveis de ambiente do contêiner `api`)

| Variável | Padrão | Uso |
| --- | --- | --- |
| `PORTA_API` | `3001` | Porta interna |
| `DIRETORIO_DADOS` | `/dados` | Banco e vídeos |
| `URL_PUBLICA` | `http://localhost:8080` | Base para links (gestão, verificação, webhook) |
| `PRECO_SORTEIO` | `19.90` | Valor (R$) para manter os vídeos |
| `DIAS_VIDEOS_GRATIS` | `5` | Prazo gratuito dos vídeos |
| `DIAS_VIDEOS_PAGOS` | `365` | Prazo após o pagamento |
| `DIAS_AUDITORIA` | `365` | Prazo mínimo da auditoria |
| `MAX_MB_VIDEO` | `60` | Tamanho máximo de um vídeo |
| `MAX_MB_SORTEIO` | `1024` | Total de vídeos por sorteio |
| `MP_PUBLIC_KEY` | — | Chave pública do Mercado Pago (vai para a página de gestão) |
| `MP_ACCESS_TOKEN` | — | Token privado. Com `URL_PUBLICA` https, token `TEST-…` é recusado (erro no log e pagamentos desativados) |
| `PAGAMENTO_SIMULADO` | — | `1` = modo simulado (aprova sem dinheiro). **Só vale sem `MP_ACCESS_TOKEN`.** Sem token e sem esta variável: pagamentos **indisponíveis** (`503`) |
| `MP_WEBHOOK_SECRET` | — | Assinatura secreta do webhook. **Vazio = o webhook recusa tudo (`401`)**; os pagamentos continuam sendo confirmados pela consulta de `GET /api/gestao/pagamento` |
| `MP_API_URL` | `https://api.mercadopago.com` | Base da API do Mercado Pago (os testes apontam para um servidor falso) |
| `LIMITE_ESCRITAS_POR_MINUTO` | `60` | Requisições POST/PUT por IP por minuto; acima disso, `429` com `Retry-After` |
| `LIMITE_LEITURAS_POR_MINUTO` | `300` | Requisições GET por IP por minuto |
| `LIMITE_WEBHOOK_POR_MINUTO` | `60` | Notificações do webhook por IP por minuto |
| `LIMITE_PUBLICO_POR_MINUTO` | `1200` | `GET /api/publico/:compromisso` por IP por minuto (a página "ao vivo" consulta a cada 4 s, e várias pessoas na mesma rede saem com o mesmo IP) |
| `LIMITE_VIDEOS_PUBLICOS_POR_MINUTO` | `120` | Pedidos de vídeo público por IP por minuto (o player pede o vídeo em pedaços) |
| `LIMITE_MP_CONSULTAS_POR_MINUTO` | `60` | Chamadas **globais** ao Mercado Pago para consultas/buscas (acima: `503` amigável) |
| `LIMITE_MP_CRIACAO_POR_MINUTO` | `40` | Chamadas globais para criar pagamentos e preferências |
| `LIMITE_MP_WEBHOOK_POR_MINUTO` | `40` | Chamadas globais feitas ao processar o webhook |
| `LIMITE_MP_POR_IP_POR_MINUTO` | `10` | Chamadas ao Mercado Pago disparadas por um mesmo IP (consulta, criação, preferência; acima: `429`) |
| `MAX_GB_TOTAL` | `20` | Total de vídeos guardados no servidor (acima: `507`) |
| `MAX_MB_IP_DIA` | `2048` | Bytes de vídeo que um IP pode enviar por dia UTC (acima: `429`) |
| `MAX_EMAILS_DIA` | `150` | E-mails por 24 h no total (a cota do Brevo é compartilhada com outros sistemas) |
| `SEGREDO_TICKETS` | — | Segredo dos links de download; vazio = gerado e guardado em `DIRETORIO_DADOS/segredo-tickets` (0600) |
| `DIAS_REGISTRO_ACESSOS` | `180` | Por quantos dias a tabela `registro_acessos` é guardada (Marco Civil, art. 15: 6 meses) |
| `SMTP_SERVIDOR`, `SMTP_PORTA`, `SMTP_USUARIO`, `SMTP_SENHA`, `SMTP_REMETENTE` | — | Envio de e-mail (vazio = e-mails só registrados no log) |
| `SITE_DIR` | — | Só desenvolvimento: se definido, a API também serve os arquivos estáticos |

## Token de gestão

O **navegador** gera o token (32 bytes aleatórios em hexadecimal) ao criar o compromisso e o
guarda. O servidor recebe e guarda só o **SHA-256 do token**. Rotas de gestão exigem
`Authorization: Bearer <token>` — **nunca** na URL (downloads usam um ticket curto). Link de gestão:
`<URL_PUBLICA>/gestao.html#t=<token>` (o token fica no fragmento `#`, que não vai para o servidor
nem para os registros de acesso).

- `token_gestao_sha256` = SHA-256 do **texto** hexadecimal do token (os 64 caracteres em minúsculas,
  codificados em UTF-8), não dos 32 bytes. O servidor calcula o mesmo a partir do Bearer.
- Um token só pode ser usado em **um** compromisso (outro compromisso com o mesmo token → `409`),
  porque `/api/gestao` encontra o sorteio pelo token.
- O token pode ser trocado em `POST /api/gestao/token` (o antigo para de valer).

## Rotas

### `GET /api/saude`
`{ok, versao, modo_pagamento: "real"|"simulado"|"indisponivel"}`

### `GET /api/config`
`{ok, preco, dias_videos_gratis, dias_videos_pagos, dias_auditoria, max_mb_video, mp_public_key, modo_pagamento}`

### `POST /api/sorteios` — registra o compromisso
Corpo: `{pacote, token_gestao_sha256, email?, guardar_videos}` (`pacote` = `Auditoria.montarPacote`).

O servidor:
- valida formato, protocolo, `SHA-256(manifesto_canonico) == compromisso_sha256` e a corrente de eventos;
- grava `registrado_em_utc` (relógio do servidor) e `registrado_antes_da_rodada` (= registro anterior ao horário nominal da rodada do drand);
- é **idempotente**: mesmo compromisso + mesmo `token_gestao_sha256` → `200` com os mesmos dados; mesmo compromisso com outro token → `409` ("já foi registrado por outra pessoa");
- valida a **estrutura do manifesto antes de qualquer conta** (contra pacotes forjados para esgotar memória/CPU):
  `faixas_participantes` com 1 a 1000 itens, cada `de`/`ate` inteiro com `0 ≤ de ≤ ate ≤ 1e9`, em ordem
  e sem sobreposição; soma = `total` ≤ 100.000; `digitos` entre o necessário e 10; `premios` de 1 a 100
  (`ordem_sorteio` = 1, 2, …); `suplentes` de 0 a 50; títulos, nomes e posições ≤ 200 caracteres;
  textos em eventos ≤ 500 (dados de um evento ≤ 4 KB); no máximo 2000 eventos; manifesto ≤ 200 KB;
- recusa sequência, `sorteio` ou `anulacao` sem beacon (o verificador só confere os números com o beacon);
- `link_gestao`, se vier, precisa ser exatamente `<URL_PUBLICA>/gestao.html#t=<token>` com
  SHA-256(token) = `token_gestao_sha256` (senão `400`); o e-mail só é enviado no `201`;
- se houver e-mail, envia o link de gestão (o token não é conhecido pelo servidor: o e-mail leva o link de verificação e a instrução de usar o link salvo; **o site envia o link de gestão completo no corpo como `link_gestao` só para o envio do e-mail, e o servidor não o grava**).

Resposta `201`/`200`: `{ok, compromisso, id_sorteio, registrado_em_utc, registrado_antes_da_rodada, videos_expiram_em, auditoria_expira_em, url_publica}`

### `PUT /api/sorteios/:compromisso` — atualiza o pacote (Bearer)
Corpo: `{pacote}`. Regras: o manifesto não pode mudar; os eventos já gravados não podem mudar
(só acrescentar no fim, corrente válida); o beacon, quando presente, precisa ser autêntico
(`Auditoria.verificarBeacon`) e a sequência precisa conferir (`Auditoria.verificarPacote` sem
nenhum item `INVÁLIDO`). Resposta: `{ok, eventos}` (`eventos` = total de eventos gravados).
O site pode reenviar sempre o pacote completo: os eventos já gravados, repetidos e idênticos, são
aceitos (`200`) e só os novos são acrescentados. Evento antigo alterado ou apagado → `409`.

### `PUT /api/sorteios/:compromisso/videos/:sha256` — envia um vídeo (Bearer)
Corpo binário (`Content-Type: video/mp4` ou `video/webm`), cabeçalho `X-Arquivo: <nome do arquivo>`.
Exige `guardar_videos` = verdadeiro, um evento `video` com esse `sha256` já gravado, prazo dos
vídeos não vencido, tamanho ≤ `MAX_MB_VIDEO` e total ≤ `MAX_MB_SORTEIO`. O servidor calcula o
SHA-256 enquanto recebe e recusa se não conferir. Idempotente. Resposta: `{ok, sha256, bytes}`
(`201` quando recebido agora; `200` quando já estava guardado).

- **Content-Length obrigatório** (`411` sem ele): o espaço é **reservado antes de receber**, dentro de
  uma transação (tabela `reservas_video`), contra o limite do sorteio, o total do servidor
  (`MAX_GB_TOTAL`, `507`) e a cota do IP no dia (`MAX_MB_IP_DIA`, `429`; conta o que foi tentado).
  Dois envios em paralelo não passam juntos do limite.
- `Content-Type` exatamente `video/mp4` ou `video/webm` (sem parâmetros como `; codecs=…`).
- **Bytes mágicos**: só MP4 (`ftyp` nos bytes 4–8) ou WebM (EBML `1A45DFA3` no início); outro conteúdo
  → `415`. Vale o tipo **detectado**, não o declarado.
- `X-Arquivo` pode vir com `encodeURIComponent`; o servidor decodifica, higieniza, **descarta a
  extensão** e põe `.mp4`/`.webm` conforme o tipo detectado (só para exibir/baixar; nunca vira caminho).
- Recusas: sem token `401`; token de outro sorteio `403`; `guardar_videos` falso `403`;
  sem evento `video` com esse SHA ou SHA diferente `400`; prazo vencido `410`; tipo errado `415`;
  acima do limite `413`.

### `GET /api/publico/:compromisso` — pacote público (sem autenticação)
`{ok, pacote, registrado_em_utc, registrado_antes_da_rodada, auditoria_expira_em, guarda_videos,
videos_expiram_em, videos: [{arquivo, sha256, bytes}]}`.
Não expõe e-mail, token nem pagamentos. Responde com `ETag` (calculado sem o `gerado_em_utc` do
pacote): com `If-None-Match` igual, devolve `304` sem corpo. É o que a página
`acompanhar.html#c=<compromisso>` (acompanhar ao vivo) consulta a cada 4 s.

Com `?espectador=<id>` (32 hexadecimais aleatórios, gerados por cada página aberta), a consulta
também conta como sinal de "estou assistindo" — inclusive quando a resposta é `304`.

### `GET /api/publico/:compromisso/espectadores` — quantas pessoas assistem ao vivo (sem autenticação)
`{ok, assistindo}`: quantas páginas `acompanhar.html` deste sorteio deram sinal nos últimos 15 s (a
página consulta a cada 4 s; aba escondida para de consultar e sai da conta). Fica só na memória do
processo (reiniciar zera e a conta se refaz em segundos); guarda apenas o id aleatório, o IP e o
horário do último sinal. Um mesmo IP conta no máximo 20 vezes por sorteio; no máximo 50 000 entradas
no total. A tela Sortear do sorteador consulta esta rota a cada 5 s.

### `GET /api/publico/:compromisso/videos/:sha256` — vídeo público (sem autenticação)
Entrega um vídeo **guardado** deste sorteio: `inline` (para assistir na página) ou, com `?baixar=1`,
como anexo. Aceita `Range` de um intervalo (`206` com `Content-Range`; fora do arquivo → `416`), para o
player avançar o vídeo. `Content-Type` fixo pela extensão, `nosniff`, `Content-Security-Policy:
default-src 'none'; sandbox` e cache de 1 dia (o nome é o próprio SHA-256). Vídeo que não é deste
sorteio, apagado ou inexistente → `404`. O compromisso já é público (vai no QR Code e na mensagem do
grupo), então quem o tem pode assistir aos vídeos guardados; a rota só lê, nunca altera nada.

### `GET /api/gestao` — situação do sorteio (Bearer)
`{ok, compromisso, titulo, grupo, registrado_em_utc, guardar_videos, videos_expiram_em, auditoria_expira_em, pago, videos: [{arquivo, sha256, bytes, url, url_ticket}], pagamento: {situacao, detalhe, metodo, valor, simulado, pix?} | null, preco, dias_videos_pagos, mp_public_key, mp_preference_id, modo_pagamento}`

- `videos[].url` baixa com o cabeçalho Bearer; `videos[].url_ticket` é a rota (POST, Bearer) que
  devolve um link curto de download.
- `modo_pagamento`: `real`, `simulado` ou `indisponivel`.
- `pagamento` é o último pagamento; `situacao` e `detalhe` são os valores do Mercado Pago
  (`approved`, `pending`, `in_process`, `rejected`, `cancelled`… / `status_detail`).
- `pagamento.pix` = `{qr_code, qr_code_base64, ticket_url}` só **enquanto o Pix estiver pendente**
  (para a página mostrar o QR ao ser reaberta).
- `mp_preference_id`: a preferência para o **saldo Mercado Pago** que **já existe** e ainda vale
  (menos de 24 h); `null` se não houver. O `GET` **não** cria preferência (não chama o Mercado Pago).

### `POST /api/gestao/preferencia` — prepara o pagamento com saldo (Bearer, sem corpo)
O site chama ao montar o Payment Brick. Resposta `{ok, mp_preference_id}` (`null` no modo simulado).
Cria (ou reaproveita, por até 24 h) uma preferência do Checkout Pro com
`POST /checkout/preferences`: `items = [{title: "Guarda dos vídeos do sorteio por N dias", quantity: 1, unit_price: PRECO_SORTEIO, currency_id: "BRL"}]`,
  `external_reference = compromisso`, `back_urls.{success,pending,failure} = URL_PUBLICA/gestao.html?retorno=1`,
  `payment_methods.installments = 1` e, só com `URL_PUBLICA` https, `notification_url` e
  `auto_return = "approved"`. O id fica no banco e é reutilizado por 24 h (depois é recriado).
Recusas: indisponível `503`; já pago `409`; sem vídeos `400`; prazo vencido `410`; falha do Mercado Pago
`502` (o site monta o Brick sem o saldo); limites `429`/`503`.

### `POST /api/gestao/videos/:sha256/ticket` — link de download (Bearer)
`{ok, url, expira_em}`: `url = URL_PUBLICA/api/gestao/videos/<sha256>?ticket=<HMAC-SHA256(segredo, "<sha256>|<compromisso>|<expira>")>&expira=<segundos>`,
válida por **5 minutos** e só para aquele vídeo. O token de gestão nunca vai na URL (históricos,
`Referer` e registros de proxy).

### `GET /api/gestao/videos/:sha256?ticket=…&expira=…` — baixa um vídeo
Também aceita `Authorization: Bearer`. `?t=<token>` **não** é mais aceito. Ticket vencido,
adulterado ou de outro vídeo → `403`. Envia sempre com `Content-Type: video/mp4|video/webm`,
`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` e
`Content-Disposition: attachment`.

### `POST /api/gestao/token` — troca o token de gestão (Bearer)
Corpo `{novo_token_sha256}`. O antigo para de valer na hora. Hash já usado por outro sorteio → `409`.

### `POST /api/gestao/pagamento` — cria o pagamento (Bearer)
Corpo: o `formData` do Payment Brick (`payment_method_id`, `token`, `issuer_id`, `payer`…).
O servidor **sempre** define `transaction_amount = PRECO_SORTEIO`, `installments = 1`,
`description`, `external_reference = compromisso`, `notification_url = URL_PUBLICA/api/pagamentos/notificacao`
e `X-Idempotency-Key` (UUID gravado em `pagamentos.chave_idempotencia`). Do `formData` só são
copiados `payment_method_id`, `token`, `issuer_id` e `payer` (`email`, `first_name`, `last_name`,
`identification`), validados. `notification_url` só vai quando `URL_PUBLICA` é https (o Mercado Pago
recusa endereços locais). Resposta: `{ok, situacao, detalhe, pix?: {qr_code, qr_code_base64, ticket_url}}`.

- No modo simulado, aprova na hora (sem chamar o Mercado Pago) e responde também `simulado: true`.
  O botão de teste do site envia `{payment_method_id: "simulado", simulado: true}`; no modo **real**
  esse corpo (ou qualquer um com `simulado` ou `payment_method_id = "simulado"`) é recusado com `400`.
- Recusas: pagamentos indisponíveis `503`; já pago `409`; pagamento `criando`/`pending`/`in_process`/`authorized`/`approved`
  criado há menos de 30 min `409` (evita cobrança dupla); `guardar_videos` falso `400`; prazo dos vídeos vencido `410`;
  limite global de chamadas ao Mercado Pago `503`.
- Cartão aprovado na criação já estende o prazo (com as mesmas conferências do webhook).

### `GET /api/gestao/pagamento` — situação do pagamento (Bearer)
`GET /api/gestao/pagamento[?retorno=1]`. Pagamentos indisponíveis → `503`. No modo real só fala com o
Mercado Pago quando faz sentido: se houver pagamento conhecido **não finalizado** (`criando`, `pending`,
`in_process`, `authorized`, `in_mediation`), consulta esse pagamento pelo id; senão, com `?retorno=1`
(volta do pagamento com saldo), busca `GET /v1/payments/search?external_reference=<compromisso>&sort=date_created&criteria=desc`
e aplica os aprovados e os estornos. Sem nenhum dos dois, responde só com o banco. No máximo **uma
chamada a cada 15 s por sorteio**; falhas e limites não quebram a resposta. `{ok, situacao, pago, videos_expiram_em}` (`situacao = "nenhum"` sem pagamento;
quando pago, a do pagamento aprovado).

### `POST /api/pagamentos/notificacao` — webhook do Mercado Pago
Valida `x-signature` (HMAC-SHA256 de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` com
`MP_WEBHOOK_SECRET`; `ts` com no máximo 10 min de diferença), **consulta o pagamento na API do
Mercado Pago** e só então, se `approved`, com `external_reference` existente, moeda BRL, valor ≥ preço
e — com `URL_PUBLICA` https — `live_mode === true`, estende `videos_expiram_em` para
`max(agora, prazo atual) + DIAS_VIDEOS_PAGOS` (e a auditoria para pelo menos esse prazo).
Idempotente por id do pagamento (`pagamentos.prazo_estendido_em` é preenchido uma única vez).
Pagamentos que não foram criados por `POST /api/gestao/pagamento` (ex.: saldo Mercado Pago pela
preferência) são gravados na tabela `pagamentos` na hora e liberam do mesmo jeito.

**Estorno/contestação**: `refunded`, `charged_back` ou `cancelled` de um pagamento que já estendeu o
prazo desfaz a extensão (uma única vez, coluna `revertido_em`). Os prazos são **recalculados** a partir
do prazo grátis original (`sorteios.videos_expiram_gratis`, `auditoria_original`; em dados antigos,
`registrado_em` + `DIAS_VIDEOS_GRATIS`/`DIAS_AUDITORIA`) somando `DIAS_VIDEOS_PAGOS` para cada pagamento
ainda ativo, na ordem em que foram aplicados (`prazo = max(aplicado_em, prazo) + dias`); `pago` = existe
pagamento ativo. Assim estornos em qualquer ordem voltam ao prazo grátis, e um 2º pagamento (cliente
pagou duas vezes) também estende. `videos_expiram_em` nunca fica vazio.
Fica anotado em `registro_acessos` (rota `estorno`, sem dados pessoais).

**Aviso sem assinatura válida**: o Mercado Pago também avisa na `notification_url` de cada pagamento
(inclusive no formato antigo `?id=<id>&topic=payment`), e esses avisos nem sempre trazem uma assinatura
que confira com o segredo do painel. Por isso, um aviso de `payment` com assinatura ausente, inválida ou
`ts` velho é aceito **somente** para um pagamento criado por este servidor (`pagamentos.mp_pagamento_id`)
e serve apenas para disparar uma nova consulta à API do Mercado Pago, no máximo uma vez a cada 15 s por
pagamento. O conteúdo do aviso nunca é usado: o resultado vem sempre da API.

Respostas: `MP_WEBHOOK_SECRET` vazio → `401` para tudo; aviso de `payment` sem assinatura válida para um
pagamento que não é nosso → `401`; o mesmo, para um pagamento nosso → reconsulta (`200`), ou `429` se
reconsultado há menos de 15 s; aviso de outro tipo sem assinatura válida → `200 {ok, ignorado: true}`; pagamentos indisponíveis → `503`; tipo diferente de `payment`, referência desconhecida ou modo
simulado → `200 {ok, ignorado: true}`; o Mercado Pago responde `4xx` ao consultar o pagamento (pagamento
inexistente ou de outra conta, como no botão "Simular notificação" do painel) → `200 {ok, ignorado: true}`;
falha de rede ou `5xx` ao consultar o Mercado Pago → `502` (para o Mercado Pago
reenviar); limite global de chamadas → `503`; processado → `200`.

## Banco (SQLite) — tabelas

`sorteios`, `eventos`, `videos`, `pagamentos`, `emails_enviados`, `registro_acessos`,
`reservas_video` (espaço reservado durante envios), `envios_por_ip` (bytes por IP por dia; 2 dias)
(nomes de colunas em português; ver `servidor/banco.js`).

- O token de gestão nunca é gravado: só `sorteios.token_gestao_sha256`.
- O e-mail (opcional) fica em `sorteios.email` só enquanto é necessário (aviso de vencimento e recibo
  do pagamento); nunca sai em rota pública. **Retenção mínima**: a limpeza o apaga quando o sorteio não
  guarda vídeos, já está pago, os vídeos venceram ou o aviso já foi enviado — exceto se houver
  pagamento pendente criado nas últimas 24 h (para o recibo). Sai também junto com a auditoria.
- `emails_enviados` guarda o destinatário **mascarado** (`m***@exemplo.com`), o SHA-256 do endereço
  (para os limites, sem guardar o endereço) e o assunto, nunca o corpo (o e-mail de registro leva o link de gestão).
- `registro_acessos` guarda só o caminho (nunca a query string). Para não encher o disco, GET
  bem-sucedido não é gravado (exceto downloads de vídeo); escritas e erros, sim. Máximo de 500 mil linhas.

## E-mails

Textos **fixos**: nenhum título, grupo, nome de prêmio ou outro texto digitado pelo usuário vai no
assunto ou no corpo (o serviço não pode ser usado para mandar golpes em nome da Orquestra). O sorteio
é identificado pelos 8 primeiros caracteres do compromisso; os links são só do próprio domínio.
Limites: no máximo 3 e-mails de registro por destinatário por 24 h e `MAX_EMAILS_DIA` no total por
24 h, dos quais os e-mails de **registro só usam até 70%** (o resto fica para avisos de vencimento e
recibos). Excedentes ficam como `limitado` em `emails_enviados` e não são enviados.

## Limpeza

A cada hora: apaga vídeos com prazo vencido (o registro fica, com `apagado_em`) e, depois de
`auditoria_expira_em`, a auditoria do sorteio. Um dia antes de os vídeos gratuitos vencerem,
envia um aviso por e-mail (se houver e-mail e vídeos guardados; uma única vez).

- Se houver pagamento real pendente criado nas últimas 24 h, os vídeos esperam (o Pix pode cair).
- Ao apagar a auditoria fica só uma linha mínima (compromisso, datas, hash do token) e os pagamentos;
  as rotas do sorteio passam a responder `410`.
- Apaga o `registro_acessos` mais antigo que `DIAS_REGISTRO_ACESSOS` (180), a cota por IP de dias
  passados, reservas de envio abandonadas e o e-mail que não é mais necessário (ver acima).

## Proxy e IP do cliente

O limite por IP usa o **último** endereço de `X-Forwarded-For` (o único confiável). O Caddy do
contêiner `web` precisa de `trusted_proxies` com o endereço do proxy da hospedagem; sem isso, o
último salto é o próprio proxy e o limite vira global.

## Limites e erros gerais

Limites por IP: escrita 60/min, leitura 300/min, pacote público 1200/min, vídeo público 120/min,
webhook 60/min (`429`). Corpo JSON ≤ 2 MB (`413`); JSON exige `Content-Type` exatamente `application/json` (com no máximo `; charset=utf-8`) e o vídeo
exatamente `video/mp4` ou `video/webm`, sem parâmetros (`415`); parâmetros de rota
`:compromisso` e `:sha256` = 64 hexadecimais minúsculos (`400`); erro interno → `500` com mensagem
genérica (sem detalhes).

O verificador (`site/js/auditoria.js`, usado pelo site, por `verificar.html` e pelo servidor) aplica
os mesmos limites de tamanho (até 100 prêmios, 50 suplentes e 2000 eventos; acima disso, `INVÁLIDO`)
e reproduz os eventos em tempo linear, para um pacote forjado não travar a página.
