# Sorteio auditável

Como o Sorteador prova que um resultado não foi escolhido por ninguém, inclusive por quem opera o
sorteio, e como qualquer pessoa confere isso.

## Em uma frase

Antes do sorteio, a configuração é **lacrada e publicada** (compromisso). Na hora, quem decide é um
**número público** que ninguém conhecia antes (drand). O resultado é uma **conta reprodutível**
que qualquer pessoa refaz.

## Fluxo

1. **Preparar**: cadastre números, exclusões, prêmios e ordem. Marque *Fazer este sorteio no
   modo auditável*, escolha o horário do número público (no mínimo 60 s no futuro) e quantos suplentes.
2. **Gerar o compromisso**: o sistema monta o *manifesto* (faixas que participam, prêmios na
   ordem do sorteio, suplentes, regras e a rodada do drand), calcula o SHA-256 e trava tudo o que
   decide o resultado. Antes de aceitar, ele confere no próprio drand que a rodada ainda não saiu,
   para não depender do relógio do computador.
3. **Publicar**: *Copiar mensagem para o grupo* gera o texto com o hash, a rodada e o horário.
   Publique **antes** do horário (grupo de WhatsApp, telão, Instagram).
4. **Sortear**: na hora marcada, o sistema busca a rodada no drand, confere a assinatura BLS e
   calcula a **sequência** (prêmios + suplentes). Cada *Sortear agora* mostra o próximo número da
   sequência; a roleta é só apresentação. Cada vídeo termina com uma **tela de auditoria**
   (compromisso, rodada, posição na sequência e QR Code da página de verificação).
5. **Anular** (bilhete não vendido etc.): pede um motivo, que fica registrado. O prêmio volta para
   o início da fila e o próximo sorteio usa o **próximo número da sequência**, que é o suplente.
   Não existe "sortear de novo" com outro número aleatório.
6. **Pacote de auditoria** (`auditoria-sorteio-XXXX.json`): manifesto, beacon, sequência e o
   registro de eventos encadeados, com o SHA-256 de cada vídeo original. Compartilhe junto com os vídeos.

Se a apresentação for interrompida **antes** da revelação, nada é consumido e o próximo *Sortear*
mostra o mesmo número. Se for interrompida **depois**, o resultado vale e só o vídeo é descartado.

## Como conferir

- **QR Code do vídeo** → `verificar.html#c=<compromisso>&r=<rodada>`: mostra o compromisso, busca a
  rodada no drand e confere a assinatura.
- **Pacote na página `verificar.html`**: refaz tudo no navegador de quem confere (hash, assinatura
  BLS, sequência, registro e regras); os vídeos são opcionais e têm o SHA-256 comparado.
- **Verificador independente em Python** (sem dependências e sem usar o código JavaScript):

  ```bash
  python3 verificador/verificar.py auditoria-sorteio-XXXX.json --online --video *.mp4
  ```

  Ele termina com código de saída 1 se qualquer item falhar. A assinatura BLS só é conferida pela
  página; o Python compara com a rodada publicada pelo próprio drand (`--online`).

O único item que nenhum software confere sozinho é **CONFERIR: o compromisso foi publicado antes
do horário da rodada?** Isso se vê na mensagem publicada no grupo.

## Especificação do protocolo `sorteador-auditavel-v1`

| Item | Definição |
| --- | --- |
| Manifesto | JSON com `protocolo`, `algoritmo`, `id_sorteio` (128 bits aleatórios), `criado_em_utc`, `textos`, `numeros` (`faixas_participantes`, `total`, `digitos`), `premios` (`ordem_sorteio`, `posicao`, `nome`, `ref`), `suplentes`, `modo_selecao`, `regra_anulacao`, `drand` (`rede`, `chain_hash`, `rodada`, `horario_nominal_utc`). Textos em Unicode NFC; números sempre inteiros. |
| Canonicalização | Chaves em ordem, sem espaços, strings como `JSON.stringify` (coincide com o JCS/RFC 8785 para estes dados e com `json.dumps(sort_keys=True, separators=(',',':'), ensure_ascii=False)`). |
| Compromisso | `SHA-256(manifesto canônico)`, em hexadecimal minúsculo. |
| Aleatoriedade | drand **quicknet**, chain hash `52db9ba7…c84e971`, esquema `bls-unchained-g1-rfc9380`, gênese 1692803367, período 3 s. Rodada = primeira com horário nominal ≥ horário escolhido. Confere: rodada igual à comprometida, `randomness = SHA-256(assinatura)` e assinatura BLS com a chave pública fixa. Nunca usa `latest` para sortear e não tem plano B local. |
| Lista | Todos os números das faixas, em ordem crescente. |
| Semente | `HMAC-SHA256(chave = randomness, msg = "DRAW-SEED-v1" ‖ 0x00 ‖ compromisso)` |
| Fluxo | `bloco_i = HMAC-SHA256(chave = semente, msg = "DRAW-STREAM-v1" ‖ 0x00 ‖ uint64_be(i))`; `i` começa em 0 e avança em todo bloco, inclusive os rejeitados. |
| Inteiro uniforme em [0, m) | `x` = bloco como inteiro de 256 bits big-endian; rejeita `x ≥ 2²⁵⁶ − (2²⁵⁶ mod m)`; senão `x mod m`. |
| Seleção | `k = prêmios + suplentes` (sem reposição, limitado ao total). Sem reposição: Fisher–Yates parcial (`j = i + uniforme(n − i)`). Com reposição: `k` vezes `uniforme(n)`. |
| Registro | Eventos `{seq, quando_utc, tipo, dados, anterior}` com `hash = SHA-256(canônico)`; o primeiro `anterior` é o compromisso. Tipos: `compromisso`, `numero_publico`, `sorteio`, `anulacao`, `apresentacao_interrompida`, `video`, `desistencia`, `encerramento`. |
| Regras verificadas | Cada `sorteio` usa a próxima posição da sequência e o primeiro prêmio da fila; `anulacao` devolve o prêmio ao início da fila. |

O vetor de teste da especificação proposta (`E05, E04` / suplente `E03`) é reproduzido pelos
testes, e o JavaScript e o Python chegam ao mesmo resultado.

## O que foi aproveitado da proposta de especificação externa

A proposta descreve um sistema com servidor, banco de dados, inscrições com dados pessoais e
certificação jurídica. O Sorteador hoje é um site estático sem servidor de dados, para rifas
beneficentes com bilhetes numerados. Por isso o núcleo foi adotado e o restante ficou para uma fase com servidor:

| Proposta | Situação |
| --- | --- |
| Manifesto prévio canônico + SHA-256 | ✅ Implementado |
| Aleatoriedade drand com rodada futura fixa e verificação BLS (sem `latest`, sem plano B local) | ✅ Implementado (biblioteca `@noble/curves`, auditada e embutida) |
| Algoritmo HMAC + rejeição + Fisher–Yates parcial, vetor fixo | ✅ Implementado, igual ao da proposta |
| Suplentes comprometidos e anulação sem novo sorteio | ✅ Implementado |
| Hash do vídeo original no registro | ✅ Implementado |
| Registro de eventos encadeado | ✅ Implementado (com o limite explicado abaixo) |
| Pacote de auditoria + verificador independente | ✅ Página `verificar.html` + `verificador/verificar.py` |
| Portal com estados VÁLIDO / INVÁLIDO / PENDENTE / CONFERIR | ✅ Implementado |
| QR Code | ✅ No fim de cada vídeo |
| Registro público externo do compromisso | ✅ Registrado na API do Sorteador no momento do compromisso (hora do servidor, visível em `verificar.html`); a publicação no grupo continua como conferência extra |
| Carimbo do tempo ICP-Brasil (RFC 3161) | ⏳ Exige contratar uma ACT; faz sentido só com servidor |
| Banco, portal público, guarda de vídeos e cobrança | ✅ API em `servidor/` (SQLite, `verificar.html`, `gestao.html`, Mercado Pago) |
| Locks distribuídos, WORM, ancoragem em blockchain | ⏳ Não necessários para o volume atual |
| Inscrições com identificadores opacos / LGPD | Não se aplica: bilhetes são números, sem dados pessoais |

## Limites (o que a prova não garante)

- **Publicação prévia.** Sem uma publicação anterior à rodada, quem opera poderia gerar vários
  compromissos e mostrar só um. O registro automático no servidor (com a hora do servidor) e a
  publicação no grupo/telão resolvem na prática. O servidor é operado pela Orquestra Sistemas:
  quem desconfia também do operador do servidor deve conferir a publicação no grupo.
- **Bilhetes vendidos.** A prova mostra que o sorteio foi entre as faixas comprometidas. Se um
  bilhete vendido ficou de fora, isso aparece nas faixas e precisa ser conferido pelos participantes.
- **Registro de eventos.** Quem controla o navegador pode reescrever a corrente inteira. O que
  impede trocar números é a sequência, que depende do compromisso e do drand: um número trocado é
  detectado mesmo com a corrente refeita (há teste para isso).
- **Vídeo.** O hash prova que o arquivo não mudou depois do sorteio, não que a gravação foi ao vivo.
  Converter o vídeo (por exemplo, quando o WhatsApp recomprime) muda o hash; guarde o original.
- **Não é certificação jurídica.** Modalidades de sorteio comercial podem exigir autorização
  própria; o mecanismo não substitui isso.

## Arquivos

```
site/js/auditoria.js      protocolo: manifesto, compromisso, drand, seleção, eventos, verificação
site/js/vendor/bls-drand.js   verificação BLS (@noble/curves 1.9.7 + @noble/hashes 1.8.0, MIT)
site/js/vendor/qrcode.js      QR Code (qrcode-generator 1.4.4, MIT)
site/verificar.html, site/js/verificar.js   página pública de conferência
verificador/verificar.py  verificador independente (Python 3, sem dependências)
ferramentas/bls/entrada.js   fonte do bls-drand.js (ver abaixo como gerar de novo)
testes/auditoria.test.js  vetor da especificação, beacon real, adulterações
```

Para gerar de novo o `bls-drand.js`:

```bash
cd ferramentas/bls
npm install @noble/curves@1.9.7 @noble/hashes@1.8.0 esbuild@0.24.2
npx esbuild entrada.js --bundle --minify --format=iife --global-name=BLSDrand --target=es2020 \
  --outfile=../../site/js/vendor/bls-drand.js --legal-comments=eof \
  --footer:js="if(typeof module!=='undefined'&&module.exports){module.exports=BLSDrand}else{globalThis.BLSDrand=BLSDrand}"
```
