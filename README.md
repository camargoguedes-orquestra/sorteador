# Sorteador · Fridas Apaixonadas

Sistema de sorteio de números com animação e **gravação em vídeo**, feito para a
Rifa Beneficente das Fridas Apaixonadas (em benefício do Natal das crianças da APAE).

**▶ Usar agora, sem instalar nada: <https://sorteador.orquestrasistemas.com.br>**

- Sorteia números de uma sequência (ex.: 1 a 300), com **vários intervalos** e **números de fora**.
- Cadastro de **prêmios** com quantidade, nome e **foto**.
- Cada sorteio tem **contagem regressiva 3, 2, 1**, roleta com um rolo por dígito que vai
  parando um de cada vez, revelação com festa — e gera **um vídeo separado por sorteio**.
- **Sem banco de dados e sem cadastro**: tudo fica no navegador de quem faz o sorteio.

## Índice

- [Usar direto no nosso servidor](#usar-direto-no-nosso-servidor)
- [Instalar](#instalar)
- [Como usar](#como-usar)
- [Como o sorteio funciona](#como-o-sorteio-funciona)
- [Vídeos](#vídeos)
- [Onde ficam os dados](#onde-ficam-os-dados)
- [Para quem vai mexer no código](#para-quem-vai-mexer-no-código)

## Usar direto no nosso servidor

Abra **<https://sorteador.orquestrasistemas.com.br>** no Google Chrome ou no Microsoft Edge, em um computador.

- É gratuito e não pede cadastro nem senha.
- Os seus números, prêmios, fotos, resultados e vídeos **não são enviados ao servidor**: ficam só
  no seu navegador. Cada pessoa que abre o endereço tem o seu próprio sorteio, separado dos outros.
- O sistema abre com os prêmios e os textos da rifa das Fridas Apaixonadas como exemplo. Troque
  pelos seus na tela **Preparar** (título, nome do grupo, frase, prêmios e fotos).

## Instalar

Só é preciso instalar se você quiser ter a sua própria cópia. Escolha uma das três formas.

### Opção A — no seu computador (a mais simples)

Não precisa de servidor, de programa nenhum, nem de internet na hora do sorteio.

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

Pronto: o sistema responde em `http://127.0.0.1:8080` (só dentro do próprio servidor).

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

Para publicar na internet, o recomendado é deixar o padrão (`127.0.0.1`) e colocar na frente um
proxy com HTTPS (Caddy, Nginx, Traefik…) apontando para `127.0.0.1:8080`. Exemplo com Caddy:

```
sorteio.seudominio.com.br {
	reverse_proxy 127.0.0.1:8080
}
```

Comandos do dia a dia:

```bash
docker compose ps                 # está no ar?
docker compose logs --tail 50     # últimas mensagens
git pull                          # atualizar para a versão mais nova (já entra no ar)
docker compose down               # desligar
```

O contêiner é pequeno (imagem `caddy:2-alpine`, limite de 64 MB de memória), só serve os arquivos
da pasta `site/` e não guarda dado nenhum. Não há build, banco de dados nem senha para configurar.

### Opção C — em qualquer hospedagem de site

O sistema é um site estático: copie o **conteúdo da pasta `site/`** para a sua hospedagem
(Nginx, Apache, hospedagem compartilhada, GitHub Pages, Netlify…). Não precisa de PHP, Node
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

## Vídeos

- Gravados no próprio navegador (API `MediaRecorder`), em 1080×1920 (em pé) ou 1920×1080 (deitado), com som.
- **Use o Google Chrome ou o Microsoft Edge atualizados no computador**: eles gravam em **MP4**, que abre
  no WhatsApp e no celular. Navegadores que não gravam MP4 geram **WebM**.
- Nome do arquivo: `sorteio-5-premio-perfume-basir-numero-007.mp4`.
- Os vídeos também ficam guardados no navegador até anular o sorteio.

## Onde ficam os dados

Não existe servidor de dados. Intervalos, prêmios (com as fotos), opções, resultados e vídeos ficam
no **IndexedDB do navegador**, no computador usado. Trocar de computador ou de navegador começa do zero.
Isso vale tanto para a cópia instalada quanto para o uso direto em
<https://sorteador.orquestrasistemas.com.br>.

## Para quem vai mexer no código

HTML, CSS e JavaScript puros, sem dependências e sem etapa de build.

```
site/                  o sistema
    index.html
    css/estilo.css     tema (papel creme, vinho, rosa, verde, flores)
    js/numeros.js      regras: intervalos, exclusões, sorteio justo, tempos e dígitos da roleta
    js/palco.js        desenho do sorteio no canvas (é o que vai para o vídeo)
    js/gravador.js     gravação do canvas em vídeo
    js/som.js          efeitos sonoros gerados na hora
    js/armazenamento.js  dados no navegador (IndexedDB)
    js/arte.js         arranjo de flores (SVG gerado em código)
    js/premios-padrao.js  prêmios de exemplo com as fotos embutidas
    js/app.js          liga a tela às regras
    fontes/            Playfair Display, Great Vibes e Nunito (licença OFL)
testes/                testes das regras de números
compose.yaml, Caddyfile  publicação com Docker
```

Para mudar o que aparece na primeira vez que o sistema abre (textos, intervalo e prêmios de
exemplo), edite `estadoInicial()` em `site/js/app.js` e a lista em `site/js/premios-padrao.js`.

Testes das regras (precisa do Node 20+):

```
node --test testes/numeros.test.js
```

---

Feito com carinho para as **Fridas Apaixonadas** · Orquestra Sistemas
