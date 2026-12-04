# Sorteador · Fridas Apaixonadas

Sistema de sorteio de números com animação e **gravação em vídeo**, feito para a
Rifa Beneficente das Fridas Apaixonadas (em benefício do Natal das crianças da APAE).

**▶ Usar agora, sem instalar nada: <https://sorteador.orquestrasistemas.com.br>**

- Sorteia números de uma sequência (ex.: 1 a 300), com **vários intervalos** e **números de fora**.
- Cadastro de **prêmios** com quantidade, nome e **foto**.
- Cada sorteio tem **contagem regressiva 3, 2, 1**, roleta com um rolo por dígito que vai
  parando um de cada vez, revelação com festa — e gera **um vídeo separado por sorteio**.
- **Sorteio auditável** (opcional): compromisso registrado e publicado antes, número público do drand
  na hora, QR Code no fim de cada vídeo e página para qualquer pessoa conferir. Veja [docs/AUDITORIA.md](docs/AUDITORIA.md).
- **Guarda dos vídeos no servidor** (opcional, no modo auditável): 5 dias grátis; para manter por
  1 ano, R$ 19,90 por sorteio (Pix, cartão ou saldo Mercado Pago), pela página de gestão.
- **Sem cadastro**: o sorteio comum fica todo no navegador de quem sorteia. No modo auditável, o
  registro do sorteio (sem dados pessoais) fica público no servidor por pelo menos 1 ano.

## Índice

- [Usar direto no nosso servidor](#usar-direto-no-nosso-servidor)
- [Instalar](#instalar)
- [Como usar](#como-usar)
- [Como o sorteio funciona](#como-o-sorteio-funciona)
- [Sorteio auditável](#sorteio-auditável)
- [Vídeos](#vídeos)
- [Onde ficam os dados](#onde-ficam-os-dados)
- [Para quem vai mexer no código](#para-quem-vai-mexer-no-código)

## Usar direto no nosso servidor

Abra **<https://sorteador.orquestrasistemas.com.br>** no Google Chrome ou no Microsoft Edge, em um computador.

- É gratuito e não pede cadastro nem senha.
- **Sorteio comum:** os seus números, prêmios, fotos, resultados e vídeos **não são enviados ao
  servidor**: ficam só no seu navegador. Cada pessoa que abre o endereço tem o seu próprio sorteio.
- **Sorteio auditável:** vão para o servidor o compromisso (faixas de números, nomes dos prêmios e
  regras), o registro dos sorteios e os resultados — é isso que permite a qualquer pessoa conferir.
  Os vídeos só vão se você marcar *Guardar os vídeos no servidor*. As fotos dos prêmios nunca vão.
  O e-mail é opcional e serve só para receber o link de gestão e os avisos.
- O sistema abre com os prêmios e os textos da rifa das Fridas Apaixonadas como exemplo. Troque
  pelos seus na tela **Preparar** (título, nome do grupo, frase, prêmios e fotos).

## Instalar

Só é preciso instalar se você quiser ter a sua própria cópia. Escolha uma das três formas.

### Opção A — no seu computador (a mais simples)

Não precisa de servidor, de programa nenhum, nem de internet na hora do sorteio (exceto no modo
auditável, que busca o número público do drand e registra o sorteio no servidor público do
Sorteador; sem internet ele funciona localmente e envia o registro quando a conexão voltar).

1. Baixe o sistema: nesta página do GitHub, botão **Code → Download ZIP**, e descompacte.
   Ou, com o Git: `git clone https://github.com/camargoguedes-orquestra/sorteador.git`
2. Abra a pasta `site` e dê dois cliques em **`index.html`**.
3. Se abrir em outro navegador, clique com o botão direito em `index.html` → *Abrir com* →
   Google Chrome ou Microsoft Edge.

### Opção B — no seu servidor, com Docker

Precisa de um servidor com [Docker](https://docs.docker.com/engine/install/) e Docker Compose.

```bash
git clone https://github.com/camargoguedes-orquestra/sorteador.git
cd sorteador
docker compose up -d
```

Pronto: o sistema responde em `http://127.0.0.1:8080` (só dentro do próprio servidor). Na primeira
vez o Docker monta a imagem da API (alguns segundos).

Para escolher outro endereço ou porta, crie um arquivo `.env` na pasta antes de subir:

```bash
cp .env.example .env
nano .env                 # ajuste ENDERECO_INTERNO e PORTA
docker compose up -d
```

| Variável | Padrão | Para que serve |
| --- | --- | --- |
| `ENDERECO_INTERNO` | `127.0.0.1` | Endereço do servidor em que a porta é aberta. Use `0.0.0.0` para abrir em todas as interfaces. |
| `PORTA` | `8080` | Porta em que o sistema responde. |
| `URL_PUBLICA` | `http://localhost:8080` | Endereço público (HTTPS) do site, usado nos links de gestão e de verificação. |
| `PRECO_SORTEIO`, `DIAS_VIDEOS_GRATIS`, `DIAS_VIDEOS_PAGOS`, `DIAS_AUDITORIA` | `19.90`, `5`, `365`, `365` | Preço e prazos da guarda. |
| `MP_PUBLIC_KEY`, `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET` | vazios | Mercado Pago. **Sem `MP_ACCESS_TOKEN` os pagamentos ficam desativados.** Sem `MP_WEBHOOK_SECRET` o webhook recusa tudo (os pagamentos são confirmados pela página de gestão). |
| `PAGAMENTO_SIMULADO` | vazio | `1` = pagamento de teste, sem cobrança (só sem `MP_ACCESS_TOKEN`; nunca em produção). |
| `SMTP_SERVIDOR`, `SMTP_PORTA`, `SMTP_USUARIO`, `SMTP_SENHA`, `SMTP_REMETENTE` | vazios | Envio de e-mail (link de gestão e avisos). Vazio = os e-mails só aparecem no log. |

A lista completa e comentada está em `.env.example`. Detalhes da API: [docs/CONTRATO-API.md](docs/CONTRATO-API.md).

Para receber pagamentos, configure no painel do Mercado Pago (*Suas integrações → Webhooks*) a URL
`https://SEU-DOMINIO/api/pagamentos/notificacao`, evento **Pagamentos**, e copie a assinatura
secreta para `MP_WEBHOOK_SECRET`.

Para publicar na internet, o recomendado é deixar o padrão (`127.0.0.1`) e colocar na frente um
proxy com HTTPS (Caddy, Nginx, Traefik…) apontando para `127.0.0.1:8080`. Exemplo com Caddy:

```
sorteio.seudominio.com.br {
	reverse_proxy 127.0.0.1:8080
}
```

Comandos do dia a dia:

```bash
docker compose ps                         # está no ar?
docker compose logs --tail 50             # últimas mensagens
git pull && docker compose up -d --build  # atualizar para a versão mais nova
docker compose down                       # desligar
```

São dois contêineres pequenos: `web` (Caddy, 64 MB) entrega a pasta `site/` e encaminha `/api/*`
para `api` (Node.js 22, 128 MB), que guarda o banco SQLite e os vídeos na pasta `dados/`.
**Faça backup da pasta `dados/`.** No Docker *rootless*, ajuste o dono dela uma vez:
`mkdir -p dados && docker run --rm -v "$PWD/dados:/dados" alpine chown 1000:1000 /dados`.

### Opção C — em qualquer hospedagem de site

O sistema é um site estático: copie o **conteúdo da pasta `site/`** para a sua hospedagem
(Nginx, Apache, hospedagem compartilhada, GitHub Pages, Netlify…). Nesse caso (e também
abrindo a página direto do disco) o modo auditável funciona só no navegador: o registro no servidor
e a guarda de vídeos exigem a API no mesmo endereço do site (por segurança, a API pública só aceita
pedidos vindos do próprio `sorteador.orquestrasistemas.com.br`). Não precisa de PHP, Node
nem banco de dados.

## Como usar

### 1 · Preparar

| Bloco | O que fazer |
| --- | --- |
| **Números que participam** | Informe "de … até …" e clique em *Adicionar intervalo*. Pode adicionar vários. |
| **Números que ficam de fora** | Bilhetes não vendidos etc. Um intervalo, ou um número só (preencha apenas o primeiro campo). |
| **Resumo** | Mostra quantos números concorrem e as faixas: verdes participam, riscadas ficam de fora. |
| **Prêmios** | Informe a quantidade, o nome e clique na foto para escolher a imagem. As setas mudam a ordem (1º, 2º…). |
| **Animação e vídeo** | Tempo de embaralhamento (3 a 30 s), formato do vídeo (em pé ou deitado), ordem do sorteio, som, download automático. |
| **Textos do vídeo** | Título, nome do grupo e frase que aparecem no topo do vídeo. |

Sem prêmios cadastrados, o sistema sorteia apenas números ("sorteio avulso").

### 2 · Sortear

1. Clique em **Sortear agora** (ou aperte a tecla **Espaço**).
2. A gravação começa na hora: aparece o prêmio, a contagem **3, 2, 1**, os rolos girando e parando
   um a um, e o número sorteado.
3. Ao terminar, o vídeo daquele sorteio é baixado sozinho (e fica o botão **Baixar vídeo** no resultado).
4. O próximo prêmio já fica selecionado. Para sortear outro antes, clique nele na lista.

Outros recursos:

- **Tela cheia** para projetar na TV ou no telão (a tecla Espaço continua sorteando).
- **Anular sorteio** (botão abaixo de "Sortear agora", pede um segundo clique para confirmar):
  - durante um sorteio, interrompe na hora: nada é registrado e nenhum vídeo é salvo;
  - depois de um sorteio, anula o resultado que está no palco: o número volta a concorrer, o
    prêmio volta para a fila e o palco volta para a espera.
- **Anular** em cada linha de "Resultados" (por exemplo, se saiu um bilhete não vendido): o sistema
  pergunta se o número sai do sorteio ou volta a concorrer.
- **Anular todos os sorteios**: apaga todos os resultados e vídeos guardados; todos os números
  voltam a concorrer (a configuração fica).
- **Copiar resultado**: texto pronto para colar no WhatsApp.

### Dicas para o dia do sorteio

- Faça um sorteio de teste antes e mande o vídeo para um celular, para conferir imagem e som.
- Deixe a aba do sorteio aberta e visível durante a gravação (aba em segundo plano pausa a animação).
- Use sempre o mesmo computador e o mesmo navegador: a configuração fica guardada nele.
- Baixe os vídeos ao fim do evento.

## Como o sorteio funciona

- **O número é escolhido antes da animação**, com o gerador criptográfico do navegador
  (`crypto.getRandomValues`) e sem viés (amostragem por rejeição). A roleta apenas *mostra* o
  resultado; ela não interfere na escolha. Todos os números participantes têm a mesma chance.
- Um número já sorteado **não concorre de novo** (a menos que a opção "Um mesmo número pode
  ganhar mais de um prêmio" esteja marcada).
- **Roleta por dígitos**: cada dígito tem o seu rolo. Todos os números aparecem com a quantidade
  de dígitos do maior número cadastrado (com 1 a 300, o 7 aparece como `007`).
- **Divisão do tempo**: o tempo de embaralhamento é dividido pelos rolos. Cada rolo começa em um
  dígito ao acaso, gira numa velocidade própria (o da esquerda é o mais rápido), começa bem rápido
  e vai parando aos poucos. Eles param **um de cada vez**, da esquerda para a direita, e o último
  para exatamente no fim do tempo. Com 3 dígitos e 5 s: aos 3 s, 4 s e 5 s.
- Linha do tempo de cada vídeo: abertura (1,2 s) → contagem 3-2-1 (3 s) → roleta (tempo escolhido)
  → revelação com festa (6 s). Com 5 s de embaralhamento, o vídeo tem cerca de 15 s.

## Sorteio auditável

Para provar a qualquer pessoa que o resultado não foi escolhido por ninguém:

1. Em **Preparar**, com tudo pronto, marque *Fazer este sorteio no modo auditável*, escolha o horário
   do número público e clique em **Gerar o compromisso** (números, prêmios, ordem e textos ficam travados).
2. Clique em **Copiar mensagem para o grupo** e publique **antes** do horário.
3. No horário, o sistema busca o número público do [drand](https://drand.love), confere a assinatura e
   libera o **Sortear agora**. Cada vídeo termina com uma tela de auditoria e um QR Code.
4. Anular um resultado pede o motivo; o prêmio fica com o próximo número da sequência (suplente).
5. Ao fim, **Baixar pacote de auditoria** e compartilhe com os vídeos. A conferência é feita em
   `verificar.html` ou com `python3 verificador/verificar.py pacote.json --online`.

Precisa de internet na hora do sorteio. Detalhes, especificação e limites: [docs/AUDITORIA.md](docs/AUDITORIA.md).

### Registro no servidor e guarda dos vídeos

- Ao gerar o compromisso, ele é **registrado no servidor** com a hora do servidor. A página
  `verificar.html#c=<compromisso>` (aberta pelo QR Code do vídeo) encontra o sorteio sozinha e mostra
  se o registro foi feito **antes** do número público — sem precisar de nenhum arquivo.
- Você recebe um **link de gestão** (`gestao.html#t=…`; opcionalmente também por e-mail). **Guarde
  esse link:** ele é a chave do sorteio — quem o tiver pode baixar os vídeos e pagar a guarda.
- Com *Guardar os vídeos no servidor*, cada vídeo sobe em segundo plano e fica **5 dias grátis**.
  Pela página de gestão, R$ 19,90 mantém os vídeos do sorteio por **1 ano** (Pix, cartão de crédito,
  débito ou saldo Mercado Pago). Um dia antes do vencimento, quem informou o e-mail recebe um aviso.
- O registro de auditoria fica público por pelo menos **1 ano** (ou enquanto os vídeos pagos durarem).

### Acompanhar ao vivo

Com o compromisso registrado no servidor, aparece o **link para acompanhar ao vivo**
(`acompanhar.html#c=<compromisso>`): no quadro do compromisso (tela Preparar), no botão
**📺 Copiar link ao vivo** da tela Sortear e na própria mensagem para o grupo. Quem abre o link **só vê**:

- a contagem regressiva até o número público e a situação do sorteio (aguardando, ao vivo, concluído);
- cada prêmio com o número sorteado assim que é revelado (atualiza sozinho a cada 4 segundos);
- os resultados anulados e o motivo da regra;
- os vídeos guardados no servidor, para assistir na página ou baixar;
- os dados da auditoria, o pacote `.json` e o atalho para a conferência completa.

Na tela **Sortear**, logo abaixo do botão, aparece **👀 quantas pessoas estão assistindo ao vivo**
agora (atualiza a cada 5 segundos; quem fecha a página sai da conta em até 15 segundos).

Ninguém consegue alterar nada por esse link. Como o compromisso já é público (vai no QR Code dos
vídeos), quem o tiver também consegue assistir aos vídeos guardados.

## Vídeos

- Gravados no próprio navegador (API `MediaRecorder`), em 1080×1920 (em pé) ou 1920×1080 (deitado), com som.
- **Use o Google Chrome ou o Microsoft Edge atualizados no computador**: eles gravam em **MP4**, que abre
  no WhatsApp e no celular. Navegadores que não gravam MP4 geram **WebM**.
- Nome do arquivo: `sorteio-5-premio-perfume-basir-numero-007.mp4`.
- Os vídeos também ficam guardados no navegador até anular o sorteio. Se o navegador não conseguir
  guardar (disco cheio), o sistema avisa para baixar o vídeo antes de fechar a página.
- No modo auditável com *Guardar os vídeos no servidor*, eles também sobem em segundo plano
  (cada resultado mostra "☁ guardado no servidor").

## Onde ficam os dados

- **No navegador (sempre):** intervalos, prêmios (com as fotos), opções, resultados e vídeos ficam no
  **IndexedDB**, no computador usado. Trocar de computador ou de navegador começa do zero.
- **No servidor (só no modo auditável):** uma cópia do registro do sorteio (manifesto, número público,
  eventos e resultados) num banco SQLite, os vídeos (se você marcar) e o e-mail (se você informar,
  só para o link e os avisos). Prazos: vídeos 5 dias grátis ou 1 ano pagos; registro de auditoria
  pelo menos 1 ano. O servidor guarda só o SHA-256 do link de gestão, nunca o link em si.

## Para quem vai mexer no código

O site é HTML, CSS e JavaScript puros, sem dependências e sem etapa de build. A API é Node.js 22
(`node:http` + `node:sqlite`), com uma única dependência (`nodemailer`).

```
site/                  o sistema
    index.html
    verificar.html     página pública de conferência do sorteio auditável
    acompanhar.html    página pública para acompanhar o sorteio ao vivo (só leitura)
    gestao.html        página de gestão do sorteio (vídeos guardados, prazos e pagamento)
    css/estilo.css     tema (papel creme, vinho, rosa, verde, flores)
    js/numeros.js      regras: intervalos, exclusões, sorteio justo, tempos e dígitos da roleta
    js/auditoria.js    sorteio auditável: compromisso, drand, seleção determinística, pacote
    js/verificar.js    lógica da página de conferência
    js/acompanhar.js   lógica da página "acompanhar ao vivo" (consulta com ETag, vídeos, auditoria)
    js/servidor.js     cliente da API (registro, sincronização e envio de vídeos)
    js/gestao.js       lógica da página de gestão (Payment Brick do Mercado Pago)
    js/vendor/         bibliotecas embutidas (verificação BLS e QR Code; licenças em LICENCAS.txt)
    js/palco.js        desenho do sorteio no canvas (é o que vai para o vídeo)
    js/gravador.js     gravação do canvas em vídeo
    js/som.js          efeitos sonoros gerados na hora
    js/armazenamento.js  dados no navegador (IndexedDB)
    js/arte.js         arranjo de flores (SVG gerado em código)
    js/premios-padrao.js  prêmios de exemplo com as fotos embutidas
    js/app.js          liga a tela às regras
    fontes/            Playfair Display, Great Vibes e Nunito (licença OFL)
servidor/              API (Node.js 22): auditoria, vídeos, pagamentos, e-mails e limpeza
    Dockerfile         imagem da API
    testes/            testes da API (Mercado Pago e SMTP falsos)
testes/                testes das regras de números e do sorteio auditável
verificador/           verificador independente em Python (sem dependências)
ferramentas/bls/       fonte da biblioteca de verificação BLS embutida
docs/AUDITORIA.md      protocolo, verificação e limites do sorteio auditável
docs/CONTRATO-API.md   rotas, regras e configuração da API
compose.yaml, Caddyfile  publicação com Docker
```

Para mudar o que aparece na primeira vez que o sistema abre (textos, intervalo e prêmios de
exemplo), edite `estadoInicial()` em `site/js/app.js` e a lista em `site/js/premios-padrao.js`.

Testes (precisa do Node 22+):

```
node --test testes/*.test.js       # regras de números e sorteio auditável
node --test servidor/testes/       # API (instale antes: cd servidor && npm ci)
```

Para rodar tudo localmente sem Docker (pagamento simulado):

```
cd servidor && npm ci && cd ..
PAGAMENTO_SIMULADO=1 DIRETORIO_DADOS=/tmp/sorteador PORTA_API=8080 SITE_DIR=site node --disable-warning=ExperimentalWarning servidor/principal.js
```

---

Feito com carinho para as **Fridas Apaixonadas** · Orquestra Sistemas
