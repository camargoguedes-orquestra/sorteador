/*
 * auditoria.js — sorteio auditável (protocolo "sorteador-auditavel-v1").
 *
 * Ideia em três passos:
 *   1. COMPROMISSO: antes de existir o número aleatório, a configuração do sorteio (números que
 *      participam, prêmios na ordem em que serão sorteados, suplentes, regras e a rodada futura do
 *      drand) vira um texto canônico, e o SHA-256 desse texto é publicado (grupo, telão, redes).
 *   2. ALEATORIEDADE PÚBLICA: o número aleatório vem do drand (rede "quicknet" da League of
 *      Entropy), numa rodada futura fixada no compromisso. Ninguém (nem quem opera o sorteio)
 *      conhece esse valor antes da hora, e ele vem assinado (BLS) pela rede.
 *   3. CÁLCULO REPRODUTÍVEL: a sequência de números sorteados é calculada de forma determinística
 *      (HMAC-SHA256 + rejeição sem viés + Fisher–Yates parcial). Qualquer pessoa refaz a conta com o
 *      pacote de auditoria e chega à mesma sequência.
 *
 * A animação e o vídeo apenas MOSTRAM o resultado já calculado.
 *
 * Funciona no navegador (window.Auditoria) e no Node 20+ (module.exports), para os testes.
 * Depende de: Numeros (numeros.js) e BLSDrand (vendor/bls-drand.js, verificação da assinatura).
 */
(function (raiz) {
    'use strict';

    var ehNode = typeof module !== 'undefined' && module.exports;
    var Numeros = ehNode ? require('./numeros.js') : raiz.Numeros;
    var BLSDrand = ehNode ? require('./vendor/bls-drand.js') : raiz.BLSDrand;
    var cripto = raiz.crypto;

    // ---------- constantes do protocolo ----------

    var PROTOCOLO = 'sorteador-auditavel-v1';
    var ALGORITMO = 'sorteador-hmac-fy-v1';
    var FORMATO_PACOTE = 'pacote-auditoria-sorteador-v1';

    // Rede pública drand "quicknet" (League of Entropy). Estes valores são a âncora de confiança:
    // o verificador usa SEMPRE estes, nunca os que vierem dentro de um pacote.
    var DRAND = {
        rede: 'quicknet',
        chainHash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971',
        chavePublica:
            '83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a',
        esquema: 'bls-unchained-g1-rfc9380',
        genesis: 1692803367, // segundos desde 1970 (UTC)
        periodo: 3, // uma rodada a cada 3 segundos
        enderecos: ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh', 'https://drand.cloudflare.com']
    };

    // Limites de tamanho de um sorteio (os mesmos que o servidor aplica).
    var LIMITES = { premios: 100, suplentes: 50, eventos: 2000 };

    // Folga mínima entre gerar o compromisso e a rodada (para dar tempo de publicar o hash).
    var FOLGA_MINIMA_SEGUNDOS = 60;

    // Situações de cada verificação.
    var VALIDO = 'VÁLIDO';
    var INVALIDO = 'INVÁLIDO';
    var CONFERIR = 'CONFERIR';
    var PENDENTE = 'PENDENTE';

    // ---------- bytes, hexadecimal e hash ----------

    var codificador = new TextEncoder();

    function paraBytes(texto) {
        return codificador.encode(texto);
    }

    function hexParaBytes(hex) {
        if (typeof hex !== 'string' || !/^([0-9a-f]{2})*$/.test(hex)) {
            throw new Error('Hexadecimal inválido');
        }
        var bytes = new Uint8Array(hex.length / 2);
        for (var i = 0; i < bytes.length; i++) {
            bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
        }
        return bytes;
    }

    function bytesParaHex(bytes) {
        var hex = '';
        for (var i = 0; i < bytes.length; i++) {
            hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        }
        return hex;
    }

    // Junta vários pedaços de bytes num só.
    function juntar(partes) {
        var total = partes.reduce(function (soma, p) {
            return soma + p.length;
        }, 0);
        var saida = new Uint8Array(total);
        var pos = 0;
        partes.forEach(function (p) {
            saida.set(p, pos);
            pos += p.length;
        });
        return saida;
    }

    // SHA-256 em hexadecimal minúsculo (aceita texto, bytes ou ArrayBuffer).
    async function sha256Hex(dados) {
        var bytes = typeof dados === 'string' ? paraBytes(dados) : dados;
        var resumo = await cripto.subtle.digest('SHA-256', bytes);
        return bytesParaHex(new Uint8Array(resumo));
    }

    async function chaveHmac(chaveBytes) {
        return cripto.subtle.importKey('raw', chaveBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    }

    async function hmac(chave, mensagem) {
        return new Uint8Array(await cripto.subtle.sign('HMAC', chave, mensagem));
    }

    // Inteiro sem sinal de 64 bits, big-endian.
    function uint64be(n) {
        var bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, BigInt(n), false);
        return bytes;
    }

    function bytesParaBigInt(bytes) {
        return BigInt('0x' + (bytesParaHex(bytes) || '0'));
    }

    // ---------- canonicalização (subconjunto do JCS, RFC 8785) ----------

    /*
     * Texto JSON único para o mesmo conteúdo: chaves em ordem, sem espaços, só inteiros seguros.
     * Com essas restrições o resultado coincide com o JCS (RFC 8785) e com o
     * json.dumps(sort_keys=True, separators=(',', ':'), ensure_ascii=False) do Python.
     */
    function canonicalizar(valor) {
        if (valor === null) {
            return 'null';
        }
        if (typeof valor === 'boolean') {
            return valor ? 'true' : 'false';
        }
        if (typeof valor === 'number') {
            if (!Number.isSafeInteger(valor)) {
                throw new Error('Só inteiros são aceitos no manifesto: ' + valor);
            }
            return String(valor);
        }
        if (typeof valor === 'string') {
            return JSON.stringify(valor);
        }
        if (Array.isArray(valor)) {
            return '[' + valor.map(canonicalizar).join(',') + ']';
        }
        if (typeof valor === 'object') {
            return (
                '{' +
                Object.keys(valor)
                    .sort()
                    .map(function (chave) {
                        if (valor[chave] === undefined) {
                            throw new Error('Campo sem valor: ' + chave);
                        }
                        return JSON.stringify(chave) + ':' + canonicalizar(valor[chave]);
                    })
                    .join(',') +
                '}'
            );
        }
        throw new Error('Tipo não aceito no manifesto: ' + typeof valor);
    }

    // Texto sempre na mesma forma Unicode (NFC), para o hash não mudar por causa de acentos.
    function textoNormal(texto) {
        return String(texto || '').normalize('NFC').trim();
    }

    // ---------- rodadas do drand ----------

    // Horário (ms) em que a rodada é publicada: genesis + (rodada - 1) × período.
    function horarioDaRodada(rodada) {
        return (DRAND.genesis + (rodada - 1) * DRAND.periodo) * 1000;
    }

    // Primeira rodada publicada em ou depois do horário informado (ms).
    function rodadaEm(horarioMs) {
        var segundos = horarioMs / 1000 - DRAND.genesis;
        return Math.max(1, Math.ceil(segundos / DRAND.periodo) + 1);
    }

    // Busca um endereço do drand, tentando os espelhos em ordem.
    async function buscarDrand(caminho, buscar) {
        buscar = buscar || raiz.fetch.bind(raiz);
        var ultimoErro = null;
        for (var i = 0; i < DRAND.enderecos.length; i++) {
            var url = DRAND.enderecos[i] + '/' + DRAND.chainHash + caminho;
            try {
                var resposta = await buscar(url, { cache: 'no-store' });
                if (resposta.ok) {
                    return { dados: await resposta.json(), fonte: url };
                }
                ultimoErro = new Error('HTTP ' + resposta.status + ' em ' + url);
            } catch (erro) {
                ultimoErro = erro;
            }
        }
        throw ultimoErro || new Error('drand indisponível');
    }

    // Rodada mais recente já publicada (usada para não comprometer uma rodada que já saiu).
    async function rodadaAtual(buscar) {
        var r = await buscarDrand('/public/latest', buscar);
        return r.dados.round;
    }

    /*
     * Busca exatamente a rodada comprometida (nunca "latest"). Devolve null se ela ainda não saiu.
     * Não existe plano B com sorteio local: sem o drand, o sorteio auditável espera.
     */
    async function buscarBeacon(rodada, buscar) {
        if (Date.now() < horarioDaRodada(rodada)) {
            return null;
        }
        var r = await buscarDrand('/public/' + rodada, buscar);
        return {
            round: r.dados.round,
            randomness: r.dados.randomness,
            signature: r.dados.signature,
            fonte: r.fonte,
            coletado_em_utc: new Date().toISOString()
        };
    }

    /*
     * Confere o beacon com a âncora de confiança fixa (DRAND):
     * rodada certa, randomness = SHA-256(assinatura) e assinatura BLS válida da rede.
     */
    async function verificarBeacon(beacon, rodadaEsperada) {
        var itens = [];
        var rodadaOk = !!beacon && beacon.round === rodadaEsperada;
        itens.push({ titulo: 'É a rodada comprometida (' + rodadaEsperada + ')', ok: rodadaOk });
        var randomOk = false;
        var blsOk = false;
        try {
            randomOk = (await sha256Hex(hexParaBytes(beacon.signature))) === beacon.randomness;
        } catch (erro) {
            randomOk = false;
        }
        itens.push({ titulo: 'Valor aleatório = SHA-256 da assinatura', ok: randomOk });
        try {
            blsOk = BLSDrand.verificarAssinaturaQuicknet(beacon.round, beacon.signature, DRAND.chavePublica);
        } catch (erro) {
            blsOk = false;
        }
        itens.push({ titulo: 'Assinatura BLS da rede drand quicknet', ok: blsOk });
        return {
            ok: rodadaOk && randomOk && blsOk,
            itens: itens
        };
    }

    // ---------- seleção determinística ----------

    /*
     * Fonte de inteiros uniformes a partir do beacon e do compromisso:
     *   semente = HMAC-SHA256(chave = randomness, mensagem = "DRAW-SEED-v1" 0x00 compromisso)
     *   bloco_i = HMAC-SHA256(chave = semente,    mensagem = "DRAW-STREAM-v1" 0x00 uint64_be(i))
     * O contador "i" começa em 0 e avança a cada bloco usado, inclusive os rejeitados.
     */
    async function criarFonte(compromissoHex, randomnessHex) {
        var semente = await hmac(
            await chaveHmac(hexParaBytes(randomnessHex)),
            juntar([paraBytes('DRAW-SEED-v1'), new Uint8Array([0]), hexParaBytes(compromissoHex)])
        );
        var chave = await chaveHmac(semente);
        var contador = 0;
        var ESPACO = BigInt(2) ** BigInt(256);
        return {
            // Inteiro uniforme em [0, m), com rejeição (sem viés de módulo).
            uniforme: async function (m) {
                var mm = BigInt(m);
                var limite = ESPACO - (ESPACO % mm);
                for (;;) {
                    var bloco = await hmac(chave, juntar([paraBytes('DRAW-STREAM-v1'), new Uint8Array([0]), uint64be(contador)]));
                    contador++;
                    var x = bytesParaBigInt(bloco);
                    if (x < limite) {
                        return Number(x % mm);
                    }
                }
            },
            usados: function () {
                return contador;
            }
        };
    }

    /*
     * Escolhe "k" itens da lista (na ordem recebida).
     * Sem reposição: Fisher–Yates parcial (cada item sai no máximo uma vez).
     * Com reposição: k escolhas independentes na lista inteira.
     */
    async function selecionar(itens, compromissoHex, randomnessHex, k, comReposicao) {
        var n = itens.length;
        if (!Number.isSafeInteger(k) || k <= 0 || n <= 0 || (!comReposicao && k > n)) {
            throw new Error('Quantidade inválida para a seleção');
        }
        var fonte = await criarFonte(compromissoHex, randomnessHex);
        var saida = [];
        if (comReposicao) {
            for (var r = 0; r < k; r++) {
                saida.push(itens[await fonte.uniforme(n)]);
            }
            return saida;
        }
        var a = itens.slice();
        for (var i = 0; i < k; i++) {
            var j = i + (await fonte.uniforme(n - i));
            var t = a[i];
            a[i] = a[j];
            a[j] = t;
        }
        return a.slice(0, k);
    }

    // Tamanho da sequência comprometida: prêmios + suplentes (limitado ao total sem reposição).
    function tamanhoDaSequencia(manifesto) {
        var k = manifesto.premios.length + manifesto.suplentes;
        return manifesto.modo_selecao === 'com_reposicao' ? k : Math.min(k, manifesto.numeros.total);
    }

    // Calcula a sequência completa de números do sorteio a partir do manifesto e do beacon.
    async function calcularSequencia(manifesto, compromissoHex, randomnessHex) {
        // Pacotes podem ser forjados: limita o tamanho antes de qualquer conta (evita travar a página).
        if (!Array.isArray(manifesto.premios) || !Number.isSafeInteger(manifesto.suplentes) || manifesto.suplentes < 0 ||
            manifesto.premios.length + manifesto.suplentes > Numeros.LIMITE_NUMEROS) {
            throw new Error('Quantidade de prêmios ou suplentes inválida no manifesto');
        }
        var lista = Numeros.expandir(manifesto.numeros.faixas_participantes);
        if (lista.length !== manifesto.numeros.total) {
            throw new Error('O total de números não confere com as faixas do manifesto');
        }
        return selecionar(lista, compromissoHex, randomnessHex, tamanhoDaSequencia(manifesto), manifesto.modo_selecao === 'com_reposicao');
    }

    // ---------- manifesto e compromisso ----------

    function idAleatorio() {
        var bytes = new Uint8Array(16); // 128 bits
        cripto.getRandomValues(bytes);
        return bytesParaHex(bytes);
    }

    /*
     * Monta o manifesto prévio. "premiosNaOrdem" já vem na ordem em que serão sorteados:
     * [{ ref, posicao, nome }] — "ref" é o identificador interno do prêmio (opaco).
     */
    function montarManifesto(dados) {
        var faixas = Numeros.normalizar(dados.faixasParticipantes);
        var total = Numeros.contar(faixas);
        return {
            protocolo: PROTOCOLO,
            algoritmo: ALGORITMO,
            id_sorteio: dados.idSorteio || idAleatorio(),
            criado_em_utc: dados.criadoEm || new Date().toISOString(),
            textos: {
                titulo: textoNormal(dados.textos.titulo),
                grupo: textoNormal(dados.textos.nome),
                frase: textoNormal(dados.textos.subtitulo)
            },
            numeros: {
                faixas_participantes: faixas.map(function (f) {
                    return { de: f.de, ate: f.ate };
                }),
                total: total,
                digitos: dados.digitos,
                ordem: 'crescente'
            },
            premios: dados.premiosNaOrdem.map(function (p, i) {
                return { ordem_sorteio: i + 1, posicao: textoNormal(p.posicao), nome: textoNormal(p.nome), ref: String(p.ref) };
            }),
            suplentes: dados.suplentes,
            modo_selecao: dados.repetir ? 'com_reposicao' : 'sem_reposicao',
            regra_anulacao: 'o premio anulado volta para o inicio da fila e o proximo sorteio usa o proximo numero da sequencia',
            drand: {
                rede: DRAND.rede,
                chain_hash: DRAND.chainHash,
                rodada: dados.rodada,
                horario_nominal_utc: new Date(horarioDaRodada(dados.rodada)).toISOString()
            }
        };
    }

    // Texto canônico do manifesto e o hash dele (o "compromisso").
    async function comprometer(manifesto) {
        var canonico = canonicalizar(manifesto);
        return { canonico: canonico, hash: await sha256Hex(canonico) };
    }

    // ---------- registro de eventos encadeados ----------

    /*
     * Cada evento leva o hash do anterior (o primeiro leva o hash do compromisso). Mudar, tirar
     * ou reordenar um evento quebra a corrente. Atenção: quem controla o navegador pode refazer a
     * corrente inteira — o que dá força ao registro é o compromisso publicado e o beacon público.
     */
    async function novoEvento(eventos, compromissoHex, tipo, dados) {
        var anterior = eventos.length ? eventos[eventos.length - 1].hash : compromissoHex;
        var corpo = {
            seq: eventos.length + 1,
            quando_utc: new Date().toISOString(),
            tipo: tipo,
            dados: dados,
            anterior: anterior
        };
        corpo.hash = await sha256Hex(canonicalizar({ seq: corpo.seq, quando_utc: corpo.quando_utc, tipo: tipo, dados: dados, anterior: anterior }));
        return corpo;
    }

    // ---------- pacote de auditoria ----------

    function montarPacote(auditoria) {
        return {
            formato: FORMATO_PACOTE,
            gerado_em_utc: new Date().toISOString(),
            como_verificar:
                'Abra verificar.html do sorteador (ou rode verificador/verificar.py) e carregue este arquivo. ' +
                'Confira também se o hash do compromisso abaixo é o mesmo que foi publicado ANTES do horário da rodada.',
            compromisso_sha256: auditoria.hash,
            manifesto_canonico: auditoria.canonico,
            drand: {
                rede: DRAND.rede,
                chain_hash: DRAND.chainHash,
                chave_publica: DRAND.chavePublica,
                esquema: DRAND.esquema,
                genesis: DRAND.genesis,
                periodo: DRAND.periodo
            },
            beacon: auditoria.beacon || null,
            sequencia: auditoria.sequencia || null,
            eventos: auditoria.eventos || []
        };
    }

    /*
     * Repassa os eventos com as regras do protocolo e devolve os resultados que valem.
     * Usado pelo verificador e pelos testes.
     */
    function reproduzirEventos(manifesto, sequencia, eventos) {
        var problemas = [];
        /*
         * Fila de prêmios em tempo linear: um vetor com espaço livre no começo (para a anulação pôr
         * o prêmio de volta no início sem deslocar os outros) e um Map com a posição atual de cada
         * prêmio. Um item do vetor só vale se o Map ainda apontar para ele.
         */
        var espaco = eventos.length + 1;
        var fila = new Array(espaco);
        var posicao = new Map();
        manifesto.premios.forEach(function (p, i) {
            fila[espaco + i] = p.ordem_sorteio;
            posicao.set(p.ordem_sorteio, espaco + i);
        });
        var inicio = espaco;
        function cabeca() {
            while (inicio < fila.length && posicao.get(fila[inicio]) !== inicio) {
                inicio++;
            }
            return fila[inicio];
        }
        var validos = {}; // ordem_sorteio -> { indice, numero }
        var proximo = 0;
        eventos.forEach(function (ev) {
            var d = ev.dados || {};
            if (ev.tipo === 'sorteio') {
                var esperado = cabeca();
                if (d.ordem_sorteio !== esperado) {
                    problemas.push('Evento ' + ev.seq + ': o prêmio sorteado não era o próximo da fila (esperado ' + esperado + ', veio ' + d.ordem_sorteio + ')');
                }
                if (d.indice !== proximo) {
                    problemas.push('Evento ' + ev.seq + ': pulou posição da sequência (esperado ' + proximo + ', veio ' + d.indice + ')');
                }
                if (!sequencia || sequencia[d.indice] !== d.numero) {
                    problemas.push('Evento ' + ev.seq + ': o número ' + d.numero + ' não é o da posição ' + d.indice + ' da sequência');
                }
                posicao.delete(d.ordem_sorteio);
                validos[d.ordem_sorteio] = { indice: d.indice, numero: d.numero };
                proximo = d.indice + 1;
            } else if (ev.tipo === 'anulacao') {
                if (!validos[d.ordem_sorteio] || validos[d.ordem_sorteio].indice !== d.indice) {
                    problemas.push('Evento ' + ev.seq + ': anulação de um resultado que não existe');
                }
                delete validos[d.ordem_sorteio];
                // Volta para o início da fila (a posição antiga, se havia, deixa de valer).
                cabeca();
                inicio--;
                fila[inicio] = d.ordem_sorteio;
                posicao.set(d.ordem_sorteio, inicio);
            }
        });
        var resultados = manifesto.premios
            .filter(function (p) {
                return validos[p.ordem_sorteio];
            })
            .map(function (p) {
                return { ordem_sorteio: p.ordem_sorteio, posicao: p.posicao, nome: p.nome, numero: validos[p.ordem_sorteio].numero, indice: validos[p.ordem_sorteio].indice };
            });
        var pendentes = [];
        for (var i = inicio; i < fila.length; i++) {
            if (posicao.get(fila[i]) === i) {
                pendentes.push(fila[i]);
            }
        }
        return { problemas: problemas, resultados: resultados, pendentes: pendentes };
    }

    /*
     * Verifica um pacote de auditoria por completo, sem confiar em nada que esteja só no pacote.
     * opcoes: { buscar (fetch, para conferir a rodada direto no drand), videos: [{ nome, sha256 }] }
     * Devolve { itens: [{ titulo, situacao, detalhe }], resultados, manifesto }.
     */
    async function verificarPacote(pacote, opcoes) {
        opcoes = opcoes || {};
        var itens = [];
        function item(titulo, situacao, detalhe) {
            itens.push({ titulo: titulo, situacao: situacao, detalhe: detalhe || '' });
        }

        if (!pacote || pacote.formato !== FORMATO_PACOTE) {
            item('Formato do pacote', INVALIDO, 'Não é um pacote de auditoria do sorteador (formato esperado: ' + FORMATO_PACOTE + ').');
            return { itens: itens, resultados: [], manifesto: null };
        }

        // 1. Manifesto e hash do compromisso
        var manifesto = null;
        try {
            manifesto = JSON.parse(pacote.manifesto_canonico);
        } catch (erro) {
            item('Manifesto', INVALIDO, 'O manifesto não é um JSON válido.');
            return { itens: itens, resultados: [], manifesto: null };
        }
        var canonicoOk = canonicalizar(manifesto) === pacote.manifesto_canonico;
        var hashCalculado = await sha256Hex(pacote.manifesto_canonico);
        var hashOk = hashCalculado === pacote.compromisso_sha256;
        item(
            'Hash do compromisso confere com o manifesto',
            canonicoOk && hashOk ? VALIDO : INVALIDO,
            canonicoOk ? 'SHA-256 calculado: ' + hashCalculado : 'O manifesto não está na forma canônica.'
        );
        var protocoloOk = manifesto.protocolo === PROTOCOLO && manifesto.algoritmo === ALGORITMO;
        item('Protocolo e algoritmo conhecidos', protocoloOk ? VALIDO : INVALIDO, manifesto.protocolo + ' / ' + manifesto.algoritmo);

        // Limites de tamanho (os mesmos do servidor): um pacote forjado não pode travar a página.
        var tamanhoOk =
            Array.isArray(manifesto.premios) && manifesto.premios.length >= 1 && manifesto.premios.length <= LIMITES.premios &&
            Number.isSafeInteger(manifesto.suplentes) && manifesto.suplentes >= 0 && manifesto.suplentes <= LIMITES.suplentes &&
            Array.isArray(pacote.eventos || []) && (pacote.eventos || []).length <= LIMITES.eventos;
        if (!tamanhoOk) {
            item('Tamanho do sorteio dentro dos limites', INVALIDO, 'Até ' + LIMITES.premios + ' prêmios, ' + LIMITES.suplentes + ' suplentes e ' + LIMITES.eventos + ' eventos.');
            return { itens: itens, resultados: [], manifesto: manifesto };
        }

        // 2. Rede drand comprometida = a rede confiável deste verificador
        var redeOk = manifesto.drand && manifesto.drand.chain_hash === DRAND.chainHash && manifesto.drand.horario_nominal_utc === new Date(horarioDaRodada(manifesto.drand.rodada)).toISOString();
        item('Rede drand e rodada no manifesto', redeOk ? VALIDO : INVALIDO, 'Rede ' + DRAND.rede + ', rodada ' + (manifesto.drand && manifesto.drand.rodada) + ' (' + (manifesto.drand && manifesto.drand.horario_nominal_utc) + ')');

        // 3. Publicação prévia — não dá para provar por software: o auditor confere à mão
        var folga = manifesto.drand ? (horarioDaRodada(manifesto.drand.rodada) - Date.parse(manifesto.criado_em_utc)) / 1000 : NaN;
        item(
            'Compromisso publicado antes da rodada',
            CONFERIR,
            'Procure a publicação do hash ' + pacote.compromisso_sha256.slice(0, 16) + '… (grupo, telão, rede social) e confira se ela é anterior a ' +
                (manifesto.drand && manifesto.drand.horario_nominal_utc) + '. O manifesto declara ter sido criado ' + Math.round(folga) + ' s antes da rodada (declaração do próprio sistema).'
        );

        // 4. Beacon do drand
        var beaconOk = false;
        if (!pacote.beacon) {
            item('Número público do drand', PENDENTE, 'O pacote ainda não tem o beacon (a rodada não tinha saído).');
        } else {
            var vb = await verificarBeacon(pacote.beacon, manifesto.drand.rodada);
            beaconOk = vb.ok;
            item(
                'Número público do drand autêntico',
                vb.ok ? VALIDO : INVALIDO,
                vb.itens
                    .map(function (i) {
                        return (i.ok ? '✓ ' : '✗ ') + i.titulo;
                    })
                    .join(' · ')
            );
            if (opcoes.buscar) {
                try {
                    var online = await buscarDrand('/public/' + manifesto.drand.rodada, opcoes.buscar);
                    var igual = online.dados.randomness === pacote.beacon.randomness && online.dados.signature === pacote.beacon.signature;
                    item('Mesma rodada consultada agora no drand', igual ? VALIDO : INVALIDO, online.fonte);
                } catch (erro) {
                    item('Mesma rodada consultada agora no drand', PENDENTE, 'Sem acesso ao drand agora: ' + erro.message);
                }
            }
        }

        // 5. Sequência recalculada
        var sequencia = null;
        if (beaconOk && hashOk) {
            try {
                sequencia = await calcularSequencia(manifesto, hashCalculado, pacote.beacon.randomness);
                var igualSeq = canonicalizar(sequencia) === canonicalizar(pacote.sequencia || []);
                item('Sequência sorteada recalculada', igualSeq ? VALIDO : INVALIDO, 'Recalculada: ' + sequencia.join(', '));
            } catch (erro) {
                item('Sequência sorteada recalculada', INVALIDO, erro.message);
            }
        } else if (pacote.beacon) {
            item('Sequência sorteada recalculada', INVALIDO, 'Não dá para recalcular sem compromisso e beacon válidos.');
        }

        // 6. Registro de eventos: corrente de hashes e regras do protocolo
        var eventos = pacote.eventos || [];
        var correnteOk = true;
        var anterior = pacote.compromisso_sha256;
        for (var i = 0; i < eventos.length; i++) {
            var ev = eventos[i];
            var h = await sha256Hex(canonicalizar({ seq: ev.seq, quando_utc: ev.quando_utc, tipo: ev.tipo, dados: ev.dados, anterior: ev.anterior }));
            if (ev.seq !== i + 1 || ev.anterior !== anterior || ev.hash !== h) {
                correnteOk = false;
                break;
            }
            anterior = ev.hash;
        }
        item('Registro de eventos íntegro (' + eventos.length + ' eventos)', correnteOk ? VALIDO : INVALIDO, correnteOk ? '' : 'A corrente de hashes quebra no evento ' + (i + 1) + '.');

        var repro = { problemas: [], resultados: [], pendentes: [] };
        if (sequencia) {
            repro = reproduzirEventos(manifesto, sequencia, eventos);
            item(
                'Cada sorteio usou o número certo da sequência',
                repro.problemas.length ? INVALIDO : VALIDO,
                repro.problemas.length ? repro.problemas.join(' | ') : 'Sorteios, anulações e ordem dos prêmios conferem.'
            );
        }

        // 7. Vídeos (opcional): compara o SHA-256 dos arquivos com o registrado
        var registrados = eventos
            .filter(function (ev) {
                return ev.tipo === 'video' && ev.dados && ev.dados.sha256;
            })
            .map(function (ev) {
                return ev.dados;
            });
        var porSha = new Map();
        registrados.forEach(function (r) {
            if (!porSha.has(r.sha256)) {
                porSha.set(r.sha256, r);
            }
        });
        (opcoes.videos || []).forEach(function (v) {
            var achado = porSha.get(v.sha256);
            item('Vídeo "' + v.nome + '"', achado ? VALIDO : INVALIDO, achado ? 'Idêntico ao gravado no sorteio (' + achado.arquivo + ').' : 'O SHA-256 deste arquivo não está no registro: foi editado, convertido ou é de outro sorteio.');
        });

        return { itens: itens, resultados: repro.resultados, pendentes: repro.pendentes, manifesto: manifesto, sequencia: sequencia };
    }

    var api = {
        PROTOCOLO: PROTOCOLO,
        ALGORITMO: ALGORITMO,
        FORMATO_PACOTE: FORMATO_PACOTE,
        DRAND: DRAND,
        FOLGA_MINIMA_SEGUNDOS: FOLGA_MINIMA_SEGUNDOS,
        LIMITES: LIMITES,
        SITUACAO: { VALIDO: VALIDO, INVALIDO: INVALIDO, CONFERIR: CONFERIR, PENDENTE: PENDENTE },
        sha256Hex: sha256Hex,
        hexParaBytes: hexParaBytes,
        canonicalizar: canonicalizar,
        horarioDaRodada: horarioDaRodada,
        rodadaEm: rodadaEm,
        rodadaAtual: rodadaAtual,
        buscarBeacon: buscarBeacon,
        verificarBeacon: verificarBeacon,
        selecionar: selecionar,
        tamanhoDaSequencia: tamanhoDaSequencia,
        calcularSequencia: calcularSequencia,
        montarManifesto: montarManifesto,
        comprometer: comprometer,
        novoEvento: novoEvento,
        montarPacote: montarPacote,
        reproduzirEventos: reproduzirEventos,
        verificarPacote: verificarPacote
    };

    if (ehNode) {
        module.exports = api;
    } else {
        raiz.Auditoria = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
