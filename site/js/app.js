/*
 * app.js — liga a tela às regras: intervalos, prêmios, opções, sorteio e vídeos.
 * O estado inteiro fica em "estado" e é salvo no navegador a cada mudança.
 */
(function () {
    'use strict';

    var N = window.Numeros;
    var A = window.Auditoria;
    var S = window.Servidor;
    var $ = function (id) {
        return document.getElementById(id);
    };

    // ---------- estado ----------

    function estadoInicial() {
        return {
            versao: 1,
            textos: {
                titulo: 'Rifa Beneficente',
                nome: 'Fridas Apaixonadas',
                subtitulo: 'Em benefício do Natal das crianças da APAE'
            },
            inclusoes: [{ de: 1, ate: 300 }],
            exclusoes: [],
            premios: (window.PREMIOS_PADRAO || []).map(function (p) {
                return { id: novoId(), nome: p.nome, imagem: p.imagem };
            }),
            opcoes: {
                tempo: 5,
                formato: 'vertical',
                ordem: 'ultimo-primeiro',
                som: true,
                baixarAuto: true,
                repetir: false,
                auditavel: false, // sorteio auditável (compromisso + número público do drand)
                suplentes: 5, // números extras comprometidos para substituir bilhetes anulados
                emailGestao: '', // e-mail opcional para receber o link de gestão (só no modo auditável)
                guardarVideos: false // enviar os vídeos para o servidor (só no modo auditável)
            },
            resultados: [],
            // Sorteio auditável em andamento (null quando não há compromisso):
            // { manifesto, canonico, hash, rodada, beacon, sequencia, proximoIndice, fila, eventos }
            auditoria: null,
            // Sorteios auditáveis já encerrados (pacotes completos, para baixar de novo)
            auditoriasEncerradas: [],
            // Registro de cada compromisso no servidor, por hash do compromisso:
            // { token, email, guardarVideos, registradoEm, antesDaRodada, videosExpiram, auditoriaExpira,
            //   enviado (assinatura do último pacote aceito), erro, erroFixo, videos: { sha256: { situacao, erro } } }
            nuvem: {}
        };
    }

    var estado = null;
    var palco = null;
    var selecionadoId = null; // prêmio escolhido à mão para o próximo sorteio
    var exibindoId = null; // resultado que está sendo mostrado no palco
    var sorteando = false;
    var sorteioAtual = null; // resultado do sorteio em andamento
    var gravacaoAtual = null; // gravação do sorteio em andamento
    var confirmandoAnular = null;
    var alvoImagem = null;
    var salvarAgendado = null;
    var filaEventos = Promise.resolve(); // grava os eventos de auditoria um de cada vez, em ordem
    var buscandoBeacon = false;
    var proximaBuscaBeacon = 0; // horário (ms) da próxima tentativa de buscar o número público
    var falhasBeacon = 0;

    function novoId() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    // Salva com uma pequena espera (junta várias mudanças seguidas, como digitação).
    function salvar() {
        clearTimeout(salvarAgendado);
        salvarAgendado = setTimeout(salvarAgora, 250);
    }

    // Salva na hora: usado quando um resultado é revelado e nos eventos de auditoria.
    function salvarAgora() {
        clearTimeout(salvarAgendado);
        salvarAgendado = null;
        return window.Armazenamento.gravar('estado', 'atual', estado);
    }

    // ---------- utilidades ----------

    function el(tag, atributos, filhos) {
        var no = document.createElement(tag);
        Object.keys(atributos || {}).forEach(function (chave) {
            var valor = atributos[chave];
            if (chave === 'class') {
                no.className = valor;
            } else if (chave === 'text') {
                no.textContent = valor;
            } else if (chave.indexOf('on') === 0) {
                no.addEventListener(chave.slice(2), valor);
            } else if (valor !== false && valor !== null && valor !== undefined) {
                no.setAttribute(chave, valor === true ? '' : valor);
            }
        });
        (filhos || []).forEach(function (filho) {
            if (filho) {
                no.appendChild(typeof filho === 'string' ? document.createTextNode(filho) : filho);
            }
        });
        return no;
    }

    function limpar(no) {
        while (no.firstChild) {
            no.removeChild(no.firstChild);
        }
    }

    function plural(n, um, varios) {
        return n === 1 ? um : varios;
    }

    function dataHora(iso) {
        var d = iso ? new Date(iso) : new Date();
        var dois = function (v) {
            return (v < 10 ? '0' : '') + v;
        };
        return {
            data: dois(d.getDate()) + '/' + dois(d.getMonth() + 1) + '/' + d.getFullYear(),
            hora: dois(d.getHours()) + ':' + dois(d.getMinutes())
        };
    }

    function semAcento(texto) {
        return String(texto)
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }

    function avisar(texto) {
        var aviso = $('aviso');
        aviso.textContent = texto || '';
        aviso.hidden = !texto;
    }

    // ---------- números ----------

    function numerosJaSorteados() {
        return estado.resultados.map(function (r) {
            return { de: r.numero, ate: r.numero };
        });
    }

    // Faixas que ainda concorrem (tirando exclusões e, se for o caso, números já sorteados).
    function faixasDoSorteio() {
        var fora = estado.exclusoes.slice();
        if (!estado.opcoes.repetir) {
            fora = fora.concat(numerosJaSorteados());
        }
        return N.faixasParticipantes(estado.inclusoes, fora);
    }

    // Todos os números giram com a quantidade de dígitos do maior número cadastrado.
    function digitosDoSorteio() {
        var faixas = N.normalizar(estado.inclusoes);
        return N.digitosDe(faixas.length ? faixas[faixas.length - 1].ate : 0);
    }

    function textoDoNumero(resultado) {
        return resultado.texto || String(resultado.numero);
    }

    function desenharNumeros() {
        var listaInc = $('listaInclusoes');
        limpar(listaInc);
        estado.inclusoes.forEach(function (faixa, i) {
            listaInc.appendChild(etiqueta(N.textoFaixa(faixa), 'verde', function () {
                estado.inclusoes.splice(i, 1);
                mudou();
            }));
        });
        if (!estado.inclusoes.length) {
            listaInc.appendChild(el('span', { class: 'vazio', text: 'Nenhum intervalo ainda. Adicione o primeiro acima.' }));
        }

        var listaExc = $('listaExclusoes');
        limpar(listaExc);
        estado.exclusoes.forEach(function (faixa, i) {
            listaExc.appendChild(etiqueta(N.textoFaixa(faixa), 'rosa', function () {
                estado.exclusoes.splice(i, 1);
                mudou();
            }));
        });
        if (!estado.exclusoes.length) {
            listaExc.appendChild(el('span', { class: 'vazio', text: 'Nenhum número de fora.' }));
        }

        var dentro = faixasDoSorteio();
        var total = N.contar(dentro);
        $('totalNumeros').textContent = total.toLocaleString('pt-BR');

        /*
         * Linha do tempo com três situações, cada uma com o seu visual:
         *   - participa (verde);
         *   - de fora, porque foi excluída de propósito (riscada);
         *   - já sorteada (selo "✓"): sem a opção "mesmo número pode ganhar mais de um prêmio",
         *     quem já ganhou não concorre de novo — antes aparecia igual a "excluído" e confundia.
         */
        var semExcluidos = N.faixasParticipantes(estado.inclusoes, estado.exclusoes);
        var excluidas = N.faixasParticipantes(estado.inclusoes, semExcluidos);
        var sorteadas = N.faixasParticipantes(semExcluidos, dentro);
        var qtdSorteados = N.contar(sorteadas);
        $('totalRotulo').textContent =
            plural(total, 'número no sorteio', 'números no sorteio') +
            (qtdSorteados ? ' · ' + qtdSorteados + ' ' + plural(qtdSorteados, 'já sorteado', 'já sorteados') : '');

        // Explica de onde vêm os "já sorteados": o sorteio fica guardado neste navegador (para não se
        // perder se a página recarregar) até ser anulado ou encerrado na tela Sortear.
        var qtdResultados = estado.resultados.length;
        $('avisoAnteriores').hidden = !qtdResultados;
        if (qtdResultados) {
            $('avisoAnterioresTexto').textContent =
                'Há ' + qtdResultados + ' ' + plural(qtdResultados, 'resultado', 'resultados') +
                ' de um sorteio feito neste navegador (' + dataHora(estado.resultados[0].quando).data + '), ' +
                'guardado aqui para não se perder se a página recarregar' +
                (estado.opcoes.repetir ? '.' : ', e quem já ganhou não concorre de novo.') +
                ' Para recomeçar com todos concorrendo, use ' +
                (auditando() ? '“Encerrar o sorteio auditável”' : '“Anular todos os sorteios”') +
                ' na tela Sortear.';
        }

        function marcar(lista, tipo) {
            return lista.map(function (f) {
                return { de: f.de, ate: f.ate, tipo: tipo };
            });
        }
        var todas = marcar(dentro, 'dentro')
            .concat(marcar(excluidas, 'fora'), marcar(sorteadas, 'sorteado'))
            .sort(function (a, b) {
                return a.de - b.de;
            });
        var visual = {
            dentro: { classe: 'faixa-dentro', titulo: 'Participa do sorteio' },
            fora: { classe: 'faixa-fora', titulo: 'Fora do sorteio (você excluiu)' },
            sorteado: { classe: 'faixa-sorteado', titulo: 'Já sorteado: não concorre de novo (anule o resultado para ele voltar)' }
        };
        var faixas = $('faixas');
        limpar(faixas);
        todas.slice(0, 80).forEach(function (f) {
            faixas.appendChild(
                el('span', {
                    class: 'etiqueta ' + visual[f.tipo].classe,
                    text: (f.tipo === 'sorteado' ? '✓ ' : '') + N.textoFaixa(f),
                    title: visual[f.tipo].titulo
                })
            );
        });
        if (todas.length > 80) {
            faixas.appendChild(el('span', { class: 'vazio', text: '… e mais ' + (todas.length - 80) + ' faixas' }));
        }
        if (qtdSorteados) {
            faixas.appendChild(el('span', { class: 'vazio', text: 'Números com ✓ já foram sorteados e não concorrem de novo.' }));
        }
        desenharInfoTempo(total);
    }

    function etiqueta(texto, cor, aoRemover) {
        return el('span', { class: 'etiqueta ' + cor }, [
            texto,
            el('button', { type: 'button', class: 'tirar', title: 'Remover', 'aria-label': 'Remover ' + texto, text: '×', onclick: aoRemover })
        ]);
    }

    function desenharInfoTempo(total) {
        var t = estado.opcoes.tempo;
        $('tempoValor').textContent = t + ' segundos';
        var info = $('tempoInfo');
        if (!total) {
            info.textContent = 'Adicione os números para ver como o tempo será dividido.';
            return;
        }
        var digitos = digitosDoSorteio();
        if (digitos === 1) {
            info.textContent = 'A roleta gira por ' + t + ' s: começa bem rápido e vai parando aos poucos. Antes vem a contagem 3, 2, 1.';
            return;
        }
        var paradas = N.temposDeParada(digitos, t).map(function (segundos) {
            return segundos.toFixed(1).replace('.', ',') + ' s';
        });
        var lista = paradas.slice(0, -1).join(', ') + ' e ' + paradas[paradas.length - 1];
        info.textContent =
            'O tempo é dividido pelos ' + digitos + ' dígitos: cada dígito tem a sua roleta, que começa bem rápido, em um número ao acaso, ' +
            'e vai parando aos poucos — uma de cada vez, aos ' + lista + '. Todos os números aparecem com ' + digitos +
            ' dígitos (o 7 aparece como ' + N.formatar(7, digitos) + '). Antes vem a contagem 3, 2, 1.';
    }

    // ---------- prêmios ----------

    function rotuloDoPremio(indice) {
        return indice + 1 + 'º prêmio';
    }

    function resultadoDoPremio(id) {
        for (var i = 0; i < estado.resultados.length; i++) {
            if (estado.resultados[i].premioId === id) {
                return estado.resultados[i];
            }
        }
        return null;
    }

    function desenharPremios() {
        $('qtdPremios').value = estado.premios.length;
        var lista = $('listaPremios');
        limpar(lista);
        estado.premios.forEach(function (premio, i) {
            var foto = el('button', {
                type: 'button',
                class: 'premio-foto' + (premio.imagem ? '' : ' sem-foto'),
                title: 'Escolher a foto do prêmio',
                onclick: function () {
                    alvoImagem = premio.id;
                    $('arquivoImagem').click();
                }
            }, [
                premio.imagem ? el('img', { src: premio.imagem, alt: 'Foto: ' + (premio.nome || rotuloDoPremio(i)) }) : el('span', { class: 'sem-foto-texto', text: '＋ Foto' }),
                el('span', { class: 'premio-trocar', text: premio.imagem ? 'Trocar foto' : 'Escolher foto' })
            ]);
            var nome = el('input', {
                type: 'text',
                value: premio.nome,
                maxlength: 60,
                placeholder: 'Nome do prêmio',
                'aria-label': 'Nome do ' + rotuloDoPremio(i),
                oninput: function (evento) {
                    premio.nome = evento.target.value;
                    salvar();
                }
            });
            var jaSorteado = !!resultadoDoPremio(premio.id);
            lista.appendChild(
                el('div', { class: 'premio' }, [
                    el('div', { class: 'premio-ordem', text: rotuloDoPremio(i) }),
                    foto,
                    nome,
                    el('div', { class: 'premio-botoes' }, [
                        el('button', { type: 'button', class: 'mini', title: 'Subir na ordem', text: '◀', disabled: i === 0, onclick: function () { moverPremio(i, -1); } }),
                        el('button', { type: 'button', class: 'mini', title: 'Descer na ordem', text: '▶', disabled: i === estado.premios.length - 1, onclick: function () { moverPremio(i, 1); } }),
                        el('button', {
                            type: 'button',
                            class: 'mini perigo',
                            title: jaSorteado ? 'Este prêmio já foi sorteado. Anule o resultado antes de remover.' : 'Remover prêmio',
                            text: 'Remover',
                            disabled: jaSorteado,
                            onclick: function () {
                                estado.premios.splice(i, 1);
                                mudou();
                            }
                        })
                    ])
                ])
            );
        });
        if (!estado.premios.length) {
            lista.appendChild(el('p', { class: 'vazio', text: 'Sem prêmios cadastrados: o sistema sorteia apenas números (“sorteio avulso”).' }));
        }
    }

    function moverPremio(indice, passo) {
        var item = estado.premios.splice(indice, 1)[0];
        estado.premios.splice(indice + passo, 0, item);
        mudou();
    }

    function ajustarQuantidade(qtd) {
        qtd = Math.max(0, Math.min(50, Math.trunc(qtd) || 0));
        while (estado.premios.length < qtd) {
            estado.premios.push({ id: novoId(), nome: '', imagem: null });
        }
        // Só remove do fim prêmios que ainda não foram sorteados.
        while (estado.premios.length > qtd) {
            var ultimo = estado.premios[estado.premios.length - 1];
            if (resultadoDoPremio(ultimo.id)) {
                break;
            }
            estado.premios.pop();
        }
        mudou();
    }

    // Reduz a foto para caber bem no vídeo sem pesar no navegador.
    function lerImagem(arquivo) {
        return new Promise(function (resolver, rejeitar) {
            var leitor = new FileReader();
            leitor.onerror = rejeitar;
            leitor.onload = function () {
                var img = new Image();
                img.onerror = rejeitar;
                img.onload = function () {
                    var maximo = 1200;
                    var escala = Math.min(1, maximo / Math.max(img.naturalWidth, img.naturalHeight));
                    var c = document.createElement('canvas');
                    c.width = Math.round(img.naturalWidth * escala);
                    c.height = Math.round(img.naturalHeight * escala);
                    var g = c.getContext('2d');
                    g.fillStyle = '#fff';
                    g.fillRect(0, 0, c.width, c.height);
                    g.drawImage(img, 0, 0, c.width, c.height);
                    resolver(c.toDataURL('image/jpeg', 0.86));
                };
                img.src = leitor.result;
            };
            leitor.readAsDataURL(arquivo);
        });
    }

    // ---------- opções e textos ----------

    function desenharOpcoes() {
        var o = estado.opcoes;
        $('tempo').value = o.tempo;
        $('ordem').value = o.ordem;
        $('som').checked = o.som;
        $('baixarAuto').checked = o.baixarAuto;
        $('repetir').checked = o.repetir;
        Array.prototype.forEach.call(document.querySelectorAll('input[name=formato]'), function (radio) {
            radio.checked = radio.value === o.formato;
        });
        $('txtTitulo').value = estado.textos.titulo;
        $('txtNome').value = estado.textos.nome;
        $('txtSub').value = estado.textos.subtitulo;
        $('audEmail').value = o.emailGestao || '';
        $('audGuardarVideos').checked = !!o.guardarVideos;
    }

    function desenharCabecalho() {
        $('cabTitulo').textContent = estado.textos.titulo || 'Sorteio';
        $('cabNome').textContent = estado.textos.nome;
        $('cabNome').parentNode.hidden = !estado.textos.nome;
        $('cabSub').textContent = estado.textos.subtitulo;
        $('cabSub').parentNode.hidden = !estado.textos.subtitulo;
    }

    // ---------- sorteio auditável ----------

    function auditando() {
        return !!estado.auditoria;
    }

    // Endereço público da página de verificação (o QR Code do vídeo aponta para ele).
    function baseDoSite() {
        if (/^https?:$/.test(location.protocol)) {
            return location.origin + location.pathname.replace(/[^/]*$/, '');
        }
        return 'https://sorteador.orquestrasistemas.com.br/'; // aberto direto do disco
    }

    // Link público "acompanhar ao vivo": só funciona com o sorteio registrado no servidor.
    function urlAcompanhar(aud) {
        return baseDoSite() + 'acompanhar.html#c=' + aud.hash;
    }

    function podeAcompanhar(aud) {
        var reg = aud && estado.nuvem[aud.hash];
        return !!(reg && reg.registradoEm && !reg.conflito && !reg.erroFixo);
    }

    /*
     * Contador "👀 N pessoas assistindo ao vivo" da tela Sortear. Pergunta ao servidor a cada 5 s,
     * só enquanto a tela Sortear está aberta, a aba está visível e o link ao vivo existe.
     */
    var assistindo = { relogio: null, hash: null, numero: null };

    function desenharAssistindo() {
        var no = $('assistindo');
        var aud = estado && estado.auditoria;
        if (!podeAcompanhar(aud) || assistindo.hash !== aud.hash || assistindo.numero === null) {
            no.hidden = true;
            return;
        }
        var n = assistindo.numero;
        no.hidden = false;
        no.classList.toggle('vazio', n === 0);
        no.textContent = n === 0
            ? '👀 Ninguém acompanhando ao vivo agora — mande o link 📺'
            : '👀 ' + n + ' ' + plural(n, 'pessoa assistindo', 'pessoas assistindo') + ' ao vivo agora';
    }

    function consultarAssistindo() {
        clearTimeout(assistindo.relogio);
        var aud = estado && estado.auditoria;
        if (!podeAcompanhar(aud) || $('tela-sortear').hidden || document.hidden) {
            desenharAssistindo();
            return; // volta a consultar quando a tela Sortear abrir de novo (ver mostrarTela)
        }
        var hash = aud.hash;
        S.espectadores(hash)
            .then(function (r) {
                if (assistindo.hash !== hash) {
                    assistindo.hash = hash;
                }
                assistindo.numero = typeof r.assistindo === 'number' ? r.assistindo : null;
            })
            .catch(function () {
                /* sem conexão agora: mantém o último número e tenta de novo */
            })
            .then(function () {
                desenharAssistindo();
                assistindo.relogio = setTimeout(consultarAssistindo, 5000);
            });
    }

    function urlVerificacao(aud) {
        return baseDoSite() + 'verificar.html#c=' + aud.hash + '&r=' + aud.rodada;
    }

    function horarioLocal(ms, comData) {
        var d = new Date(ms);
        var dois = function (v) {
            return (v < 10 ? '0' : '') + v;
        };
        var hora = dois(d.getHours()) + ':' + dois(d.getMinutes()) + ':' + dois(d.getSeconds());
        return comData ? dois(d.getDate()) + '/' + dois(d.getMonth() + 1) + '/' + d.getFullYear() + ' às ' + hora : hora;
    }

    function duracaoTexto(ms) {
        var s = Math.max(0, Math.ceil(ms / 1000));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var seg = s % 60;
        var dois = function (v) {
            return (v < 10 ? '0' : '') + v;
        };
        return (h ? h + 'h' + dois(m) + 'min' : dois(m) + ':' + dois(seg));
    }

    // Registra um evento na corrente de auditoria (em ordem, um de cada vez) e salva na hora.
    function registrarEvento(tipo, dados) {
        filaEventos = filaEventos
            .then(function () {
                var aud = estado.auditoria;
                if (!aud) {
                    return null;
                }
                return A.novoEvento(aud.eventos, aud.hash, tipo, dados).then(function (ev) {
                    if (estado.auditoria === aud) {
                        aud.eventos.push(ev);
                        agendarSincronia(aud.hash); // manda o pacote atualizado para o servidor (em segundo plano)
                        return salvarAgora();
                    }
                    return null;
                });
            })
            .catch(function (erro) {
                avisar('Não consegui registrar o evento de auditoria: ' + erro.message);
            });
        return filaEventos;
    }

    // Prêmios na ordem em que serão sorteados (é essa a ordem que vai para o compromisso).
    function premiosNaOrdemDoSorteio() {
        var lista = estado.premios.map(function (p, i) {
            return { ref: p.id, posicao: rotuloDoPremio(i), nome: p.nome || 'Prêmio surpresa' };
        });
        return estado.opcoes.ordem === 'ultimo-primeiro' ? lista.reverse() : lista;
    }

    // Valor padrão do campo de horário: daqui a 5 minutos, no formato do datetime-local.
    function horarioPadrao() {
        var d = new Date(Date.now() + 5 * 60000);
        d.setSeconds(0, 0);
        var dois = function (v) {
            return (v < 10 ? '0' : '') + v;
        };
        return d.getFullYear() + '-' + dois(d.getMonth() + 1) + '-' + dois(d.getDate()) + 'T' + dois(d.getHours()) + ':' + dois(d.getMinutes()) + ':00';
    }

    function avisoPreparar(texto) {
        var sit = $('audSituacao');
        sit.textContent = texto;
        $('audPainel').hidden = false;
    }

    // Gera e guarda o compromisso. A partir daqui a configuração que decide o resultado fica travada.
    function gerarCompromisso() {
        var botao = $('btnComprometer');
        var erro = null;
        var total = N.contar(faixasDoSorteio());
        var horario = new Date($('audHorario').value).getTime();
        var email = String(estado.opcoes.emailGestao || '').trim();
        if (email && !EMAIL_VALIDO.test(email)) {
            erro = 'O e-mail para receber o link de gestão parece incompleto. Corrija ou deixe em branco.';
        } else if (estado.resultados.length) {
            erro = 'Já existem resultados (talvez de teste). Use “Anular todos os sorteios” na tela Sortear antes de gerar o compromisso.';
        } else if (!estado.premios.length) {
            erro = 'O sorteio auditável precisa de pelo menos um prêmio cadastrado.';
        } else if (!total) {
            erro = 'Não há números participando.';
        } else if (!estado.opcoes.repetir && total < estado.premios.length) {
            erro = 'Há mais prêmios (' + estado.premios.length + ') do que números participando (' + total + ').';
        } else if (!isFinite(horario) || horario < Date.now() + A.FOLGA_MINIMA_SEGUNDOS * 1000) {
            erro = 'Escolha um horário pelo menos ' + A.FOLGA_MINIMA_SEGUNDOS + ' segundos no futuro — é o tempo para publicar o compromisso antes do número público sair.';
        }
        if (erro) {
            window.alert(erro);
            return;
        }
        var rodada = A.rodadaEm(horario);
        botao.disabled = true;
        botao.textContent = 'Conferindo com o drand…';
        // Confere no próprio drand que a rodada ainda não saiu (não confia só no relógio do computador).
        A.rodadaAtual()
            .then(function (atual) {
                if (rodada <= atual + Math.ceil(A.FOLGA_MINIMA_SEGUNDOS / A.DRAND.periodo)) {
                    throw new Error('Esse horário já passou ou está perto demais pelo relógio do drand. Confira o relógio do computador e escolha um horário mais à frente.');
                }
                var manifesto = A.montarManifesto({
                    textos: estado.textos,
                    faixasParticipantes: faixasDoSorteio(),
                    digitos: digitosDoSorteio(),
                    premiosNaOrdem: premiosNaOrdemDoSorteio(),
                    suplentes: Math.max(0, Math.min(50, Math.trunc(estado.opcoes.suplentes) || 0)),
                    repetir: estado.opcoes.repetir,
                    rodada: rodada
                });
                return A.comprometer(manifesto).then(function (c) {
                    estado.auditoria = {
                        manifesto: manifesto,
                        canonico: c.canonico,
                        hash: c.hash,
                        rodada: rodada,
                        beacon: null,
                        sequencia: null,
                        proximoIndice: 0,
                        fila: manifesto.premios.map(function (pr) {
                            return pr.ordem_sorteio;
                        }),
                        eventos: []
                    };
                    // Chave do sorteio no servidor: o token fica só aqui e no link de gestão.
                    estado.nuvem[c.hash] = {
                        token: S.gerarToken(),
                        email: email,
                        guardarVideos: !!estado.opcoes.guardarVideos,
                        registradoEm: null,
                        enviado: null,
                        erro: null,
                        erroFixo: null,
                        videos: {}
                    };
                    selecionadoId = null;
                    exibindoId = null;
                    registrarEvento('compromisso', { id_sorteio: manifesto.id_sorteio, compromisso_sha256: c.hash, rodada: rodada });
                    mudou();
                });
            })
            .catch(function (e) {
                window.alert('Não foi possível gerar o compromisso: ' + e.message);
            })
            .then(function () {
                botao.disabled = false;
                botao.textContent = '🔒 Gerar o compromisso';
            });
    }

    // Antes da rodada sair, ainda dá para desistir (nada foi sorteado). Fica arquivado.
    function desistirCompromisso() {
        var aud = estado.auditoria;
        if (!aud || aud.beacon || Date.now() >= A.horarioDaRodada(aud.rodada)) {
            return;
        }
        if (!window.confirm('Desistir deste compromisso? Se você já publicou a mensagem no grupo, avise que este compromisso foi cancelado antes do sorteio.')) {
            return;
        }
        registrarEvento('desistencia', { motivo: 'cancelado antes da rodada' }).then(function () {
            arquivarAuditoria();
            mudou();
        });
    }

    function arquivarAuditoria() {
        if (estado.auditoria) {
            estado.auditoriasEncerradas.push(A.montarPacote(estado.auditoria));
        }
        estado.auditoria = null;
        buscandoBeacon = false;
        falhasBeacon = 0;
    }

    function baixarPacote() {
        var aud = estado.auditoria;
        var pacote = aud ? A.montarPacote(aud) : estado.auditoriasEncerradas[estado.auditoriasEncerradas.length - 1];
        if (!pacote) {
            return;
        }
        var id = JSON.parse(pacote.manifesto_canonico).id_sorteio.slice(0, 8);
        baixarBlob(new Blob([JSON.stringify(pacote, null, 2)], { type: 'application/json' }), 'auditoria-sorteio-' + id + '.json');
    }

    // Mensagem pronta para publicar no grupo ANTES do número público sair.
    function mensagemCompromisso() {
        var aud = estado.auditoria;
        var m = aud.manifesto;
        var cab = [m.textos.titulo, m.textos.grupo].filter(Boolean).join(' — ');
        return [
            '🔒 Sorteio auditável' + (cab ? ' · ' + cab : ''),
            '',
            'Compromisso (SHA-256):',
            aud.hash,
            '',
            'O resultado vai sair do número público do drand (rodada ' + aud.rodada + '), que só é sorteado em ' + horarioLocal(A.horarioDaRodada(aud.rodada), true) + '.',
            m.numeros.total.toLocaleString('pt-BR') + ' números concorrendo · ' + m.premios.length + ' ' + plural(m.premios.length, 'prêmio', 'prêmios') + ' · ' + m.suplentes + ' ' + plural(m.suplentes, 'suplente', 'suplentes') + '.',
            linhaRegistroServidor(aud),
            podeAcompanhar(aud) ? '📺 Acompanhe ao vivo: ' + urlAcompanhar(aud) : null,
            '',
            'Guarde esta mensagem. Depois do sorteio, qualquer pessoa pode conferir em:',
            urlVerificacao(aud)
        ]
            .filter(function (linha) {
                return linha !== null;
            })
            .join('\n');
    }

    // Linha da mensagem do grupo sobre o registro no servidor (null quando ainda não houve registro).
    function linhaRegistroServidor(aud) {
        var reg = estado.nuvem[aud.hash];
        if (!reg || !reg.registradoEm) {
            return null;
        }
        return '☁ Compromisso registrado no servidor do Sorteador às ' + horarioLocal(Date.parse(reg.registradoEm)) + (reg.antesDaRodada ? ', antes do número público.' : '.');
    }

    // ---------- guarda no servidor (só no modo auditável) ----------

    /*
     * O compromisso é registrado no servidor assim que é gerado; cada evento novo (e o número público)
     * sobe logo depois, e os vídeos sobem em segundo plano se a pessoa marcou "guardar no servidor".
     * Nada disso trava o sorteio: sem internet, tudo continua funcionando aqui e o sistema tenta de
     * novo com espera crescente. O que falta enviar é deduzido do estado salvo, então nada se perde
     * se a página for fechada — ao abrir de novo, o envio continua.
     */

    var EMAIL_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    var configServidor = { preco: 19.9, dias_videos_gratis: 5, dias_videos_pagos: 365, dias_auditoria: 365 };
    var buscandoConfig = false;
    var sincronias = {}; // por compromisso: { relogio, ocupado, pendente, falhas }
    var progressoVideos = {}; // sha256 → fração já enviada (0 a 1)

    function dinheiro(valor) {
        return 'R$ ' + Number(valor).toFixed(2).replace('.', ',');
    }

    function periodoTexto(dias) {
        if (dias % 365 === 0) {
            var anos = dias / 365;
            return anos + ' ' + plural(anos, 'ano', 'anos');
        }
        return dias + ' ' + plural(dias, 'dia', 'dias');
    }

    function dataCurta(iso) {
        return dataHora(iso).data;
    }

    // Preço e prazos vêm do servidor quando possível (sem internet, ficam os valores padrão).
    function carregarConfigServidor() {
        if (buscandoConfig || configServidor.doServidor) {
            return;
        }
        buscandoConfig = true;
        S.config()
            .then(function (c) {
                ['preco', 'dias_videos_gratis', 'dias_videos_pagos', 'dias_auditoria'].forEach(function (chave) {
                    if (typeof c[chave] === 'number' && c[chave] > 0) {
                        configServidor[chave] = c[chave];
                    }
                });
                configServidor.indisponivel = c.modo_pagamento === 'indisponivel';
                configServidor.doServidor = true;
                desenharTextosServidor();
            })
            .catch(function () {
                /* fica o padrão; tenta de novo quando o modo auditável for ligado outra vez */
            })
            .then(function () {
                buscandoConfig = false;
            });
    }

    function desenharTextosServidor() {
        var c = configServidor;
        $('audGuardarTexto').textContent =
            'Guardar os vídeos no servidor (' + c.dias_videos_gratis + ' ' + plural(c.dias_videos_gratis, 'dia grátis', 'dias grátis') +
            (c.indisponivel
                ? '; a renovação paga está temporariamente indisponível)'
                : '; depois ' + dinheiro(c.preco) + ' para manter por ' + periodoTexto(c.dias_videos_pagos) + ')');
        $('audDiasAuditoria').textContent = periodoTexto(c.dias_auditoria);
    }

    // Pacote atual de um compromisso (em andamento ou já encerrado).
    function pacoteDoCompromisso(hash) {
        if (estado.auditoria && estado.auditoria.hash === hash) {
            return A.montarPacote(estado.auditoria);
        }
        for (var i = estado.auditoriasEncerradas.length - 1; i >= 0; i--) {
            if (estado.auditoriasEncerradas[i].compromisso_sha256 === hash) {
                return estado.auditoriasEncerradas[i];
            }
        }
        return null;
    }

    // Resumo do que o pacote já tem: muda a cada evento novo e quando o número público chega.
    function assinaturaPacote(pacote) {
        return pacote.eventos.length + ':' + (pacote.beacon ? pacote.beacon.round : 0);
    }

    // Próximo vídeo registrado que ainda precisa subir (ou null).
    function videoPendente(reg, pacote) {
        if (!reg.guardarVideos) {
            return null;
        }
        var feitos = { ok: true, indisponivel: true, recusado: true };
        for (var i = 0; i < pacote.eventos.length; i++) {
            var ev = pacote.eventos[i];
            if (ev.tipo === 'video' && ev.dados && ev.dados.sha256) {
                var v = reg.videos[ev.dados.sha256];
                if (!v || !feitos[v.situacao]) {
                    return ev.dados;
                }
            }
        }
        return null;
    }

    function trabalhoPendente(hash) {
        var reg = estado.nuvem[hash];
        var pacote = pacoteDoCompromisso(hash);
        if (!reg || reg.erroFixo || !pacote) {
            return false;
        }
        return !reg.registradoEm || reg.enviado !== assinaturaPacote(pacote) || !!videoPendente(reg, pacote);
    }

    // Junta mudanças seguidas (debounce) e dispara o envio em segundo plano.
    function agendarSincronia(hash, atraso) {
        if (!hash || !estado.nuvem[hash]) {
            return;
        }
        var s = sincronias[hash] || (sincronias[hash] = { relogio: null, ocupado: false, pendente: false, falhas: 0 });
        if (s.ocupado) {
            s.pendente = true; // roda de novo assim que o envio atual terminar
            return;
        }
        clearTimeout(s.relogio);
        s.relogio = setTimeout(function () {
            sincronizar(hash);
        }, atraso === undefined ? 1200 : atraso);
    }

    // Um passo por vez: registrar → atualizar o pacote → enviar um vídeo. Repete enquanto houver o que enviar.
    function sincronizar(hash) {
        var reg = estado.nuvem[hash];
        var s = sincronias[hash];
        var pacote = pacoteDoCompromisso(hash);
        if (!reg || reg.erroFixo || !pacote || s.ocupado) {
            return;
        }
        s.ocupado = true;
        s.pendente = false;
        var passo;
        if (!reg.registradoEm) {
            passo = registrarNoServidor(hash, reg, pacote);
        } else if (reg.enviado !== assinaturaPacote(pacote)) {
            passo = enviarPacote(hash, reg, pacote);
        } else {
            passo = enviarProximoVideo(hash, reg, pacote);
        }
        passo.then(function (resultado) {
            s.ocupado = false;
            if (resultado === 'falhou') {
                // Espera crescente: 3 s, 6 s, 12 s… até 1 minuto.
                s.falhas++;
                agendarSincronia(hash, Math.min(60000, 3000 * Math.pow(2, s.falhas - 1)));
            } else {
                if (resultado !== 'adiar') {
                    s.falhas = 0;
                    reg.erro = null;
                }
                if (s.pendente || trabalhoPendente(hash)) {
                    agendarSincronia(hash, resultado === 'adiar' ? 3000 : s.pendente ? 1200 : 50);
                }
            }
            salvar();
            redesenharNuvem();
        });
        redesenharNuvem();
    }

    // Erro que não adianta repetir sozinho (o servidor recusou de verdade).
    function erroDefinitivo(erro) {
        return !!erro.status && !erro.temporario;
    }

    function registrarNoServidor(hash, reg, pacote) {
        var assinatura = assinaturaPacote(pacote);
        return S.hashDoToken(reg.token)
            .then(function (hashToken) {
                var corpo = { pacote: pacote, token_gestao_sha256: hashToken, guardar_videos: !!reg.guardarVideos };
                if (reg.email) {
                    corpo.email = reg.email;
                    corpo.link_gestao = S.linkGestao(reg.token); // só para o e-mail; o servidor não grava
                }
                return S.registrar(corpo);
            })
            .then(function (r) {
                reg.registradoEm = r.registrado_em_utc || new Date().toISOString();
                reg.antesDaRodada = !!r.registrado_antes_da_rodada;
                reg.videosExpiram = r.videos_expiram_em || null;
                reg.auditoriaExpira = r.auditoria_expira_em || null;
                // 201 = gravou exatamente este pacote; 200 = já existia (pode faltar evento: manda de novo).
                reg.enviado = r.status_http === 201 ? assinatura : null;
                return 'ok';
            })
            .catch(function (erro) {
                if (erroDefinitivo(erro)) {
                    reg.erroFixo = erro.message;
                    reg.conflito = erro.status === 409;
                    return 'parar';
                }
                reg.erro = erro.message;
                return 'falhou';
            });
    }

    function enviarPacote(hash, reg, pacote) {
        var assinatura = assinaturaPacote(pacote);
        return S.atualizarPacote(hash, reg.token, pacote)
            .then(function () {
                reg.enviado = assinatura;
                return 'ok';
            })
            .catch(function (erro) {
                if (erroDefinitivo(erro)) {
                    reg.erroFixo =
                        erro.status === 401 || erro.status === 403
                            ? 'o link de gestão deste sorteio foi trocado, e este computador não pode mais enviar atualizações.'
                            : 'o servidor recusou a atualização do registro: ' + erro.message;
                    return 'parar';
                }
                reg.erro = erro.message;
                return 'falhou';
            });
    }

    function enviarProximoVideo(hash, reg, pacote) {
        var dados = videoPendente(reg, pacote);
        if (!dados) {
            return Promise.resolve('ok');
        }
        if (sorteando) {
            return Promise.resolve('adiar'); // não disputa a máquina com a gravação do vídeo
        }
        var sha = dados.sha256;
        if (reg.videosExpiram && Date.now() > Date.parse(reg.videosExpiram)) {
            reg.videos[sha] = { situacao: 'recusado', erro: 'prazo dos vídeos no servidor já venceu' };
            return Promise.resolve('ok');
        }
        return window.Armazenamento.ler('videos', dados.resultado_id).then(function (video) {
            if (!video || !video.blob) {
                reg.videos[sha] = { situacao: 'indisponivel' }; // resultado anulado ou vídeo apagado do navegador
                return 'ok';
            }
            reg.videos[sha] = { situacao: 'enviando' };
            progressoVideos[sha] = 0;
            redesenharNuvem();
            return S.enviarVideo(hash, reg.token, sha, video.blob, video.nome || dados.arquivo, function (fracao) {
                progressoVideos[sha] = fracao;
                atualizarNuvens();
            }).then(
                function () {
                    reg.videos[sha] = { situacao: 'ok' };
                    return 'ok';
                },
                function (erro) {
                    if (erroDefinitivo(erro)) {
                        reg.videos[sha] = { situacao: 'recusado', erro: erro.message };
                        return 'ok'; // segue com os outros vídeos
                    }
                    reg.videos[sha] = { situacao: 'falhou', erro: erro.message };
                    reg.erro = erro.message;
                    return 'falhou';
                }
            );
        });
    }

    // Botão "tentar de novo" na linha do resultado.
    function tentarVideoDeNovo(hash, sha) {
        var reg = estado.nuvem[hash];
        if (!reg) {
            return;
        }
        delete reg.videos[sha];
        if (sincronias[hash]) {
            sincronias[hash].falhas = 0;
        }
        agendarSincronia(hash, 0);
        redesenharNuvem();
    }

    // Situação do vídeo de um resultado no servidor: { texto, classe, tentar } ou null.
    function nuvemDoResultado(resultado) {
        var aud = estado.auditoria;
        var reg = aud && estado.nuvem[aud.hash];
        if (!reg || !reg.guardarVideos || !resultado.videoSha256) {
            return null;
        }
        var v = reg.videos[resultado.videoSha256] || {};
        if (v.situacao === 'ok') {
            return { texto: '☁ guardado no servidor', classe: 'ok' };
        }
        if (v.situacao === 'enviando') {
            var p = progressoVideos[resultado.videoSha256];
            return { texto: '☁ enviando…' + (p ? ' ' + Math.floor(p * 100) + '%' : ''), classe: 'enviando' };
        }
        if (v.situacao === 'falhou' || v.situacao === 'recusado') {
            return { texto: '☁ falhou — tentar de novo', classe: 'erro', tentar: true, titulo: v.erro || '' };
        }
        if (v.situacao === 'indisponivel') {
            return null;
        }
        return { texto: '☁ na fila para enviar', classe: 'espera' };
    }

    // Atualiza só os textos de progresso (sem redesenhar a lista inteira).
    function atualizarNuvens() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-nuvem]'), function (botao) {
            var resultado = null;
            estado.resultados.forEach(function (r) {
                if (r.id === botao.getAttribute('data-nuvem')) {
                    resultado = r;
                }
            });
            var n = resultado && nuvemDoResultado(resultado);
            if (n) {
                botao.textContent = n.texto;
                botao.className = 'nuvem ' + n.classe;
                botao.disabled = !n.tentar;
                botao.title = n.titulo || '';
            }
        });
    }

    function redesenharNuvem() {
        if (!estado) {
            return;
        }
        desenharAuditoria();
        desenharSorteio();
    }

    // Quadro "registro no servidor" do painel do compromisso.
    function desenharServidor() {
        var aud = estado.auditoria;
        var reg = aud && estado.nuvem[aud.hash];
        $('audServidor').hidden = !reg;
        if (!reg) {
            return;
        }
        var s = sincronias[aud.hash] || {};
        var situacao = $('audServidorSituacao');
        var texto;
        var classe;
        if (reg.conflito) {
            classe = 'erro';
            texto = '⚠ Este compromisso já foi registrado no servidor por outra pessoa. Gere um novo compromisso (use “Desistir deste compromisso” antes do horário da rodada).';
        } else if (reg.erroFixo) {
            classe = 'erro';
            texto = '⚠ Não deu para usar o servidor: ' + reg.erroFixo + ' O sorteio continua valendo aqui; publique o compromisso no grupo e guarde o pacote de auditoria.';
        } else if (reg.registradoEm) {
            classe = 'ok';
            texto = '☁ Registrado no servidor às ' + horarioLocal(Date.parse(reg.registradoEm)) + (reg.antesDaRodada ? ' (antes da rodada ✓)' : ' (depois do horário da rodada — vale a publicação no grupo)') + '.';
            if (reg.guardarVideos && reg.videosExpiram) {
                texto += ' Vídeos guardados até ' + dataCurta(reg.videosExpiram) + '.';
            }
            if (trabalhoPendente(aud.hash)) {
                texto += reg.erro ? ' Atualização pendente — tentando de novo (' + String(reg.erro).replace(/\.$/, '') + ').' : ' Enviando atualização…';
            } else {
                texto += ' Registro em dia ✓';
            }
        } else if (reg.erro || s.falhas) {
            classe = 'espera';
            texto = '☁ Ainda não registrado no servidor — tentando de novo' + (reg.erro ? ' (' + String(reg.erro).replace(/\.$/, '') + ')' : '') + '. O sorteio continua funcionando aqui normalmente.';
        } else {
            classe = 'espera';
            texto = '☁ Registrando o compromisso no servidor…';
        }
        situacao.textContent = texto;
        situacao.className = 'aud-servidor-situacao ' + classe;
        // Com o compromisso registrado por outro token, este link não serve para nada: não mostra.
        $('audServidor').querySelector('.aud-gestao').hidden = !!reg.conflito;
        var link = S.linkGestao(reg.token);
        if ($('audLinkGestao').textContent !== link) {
            $('audLinkGestao').textContent = link;
            $('linkAbrirGestao').href = link;
        }
        $('audAcompanhar').hidden = !podeAcompanhar(aud);
        if (podeAcompanhar(aud) && $('audLinkAcompanhar').textContent !== urlAcompanhar(aud)) {
            $('audLinkAcompanhar').textContent = urlAcompanhar(aud);
            $('linkAbrirAcompanhar').href = urlAcompanhar(aud);
        }
        var avisoEmail = $('audEmailEnviado');
        avisoEmail.hidden = !reg.email;
        if (reg.email) {
            avisoEmail.textContent = reg.registradoEm ? 'O link também foi enviado para ' + reg.email + '.' : 'O link será enviado para ' + reg.email + ' assim que o registro for feito.';
        }
    }

    // Retoma os envios que ficaram pela metade (página fechada, internet que voltou…).
    function retomarSincronias(atraso) {
        Object.keys(estado.nuvem).forEach(function (hash) {
            if (trabalhoPendente(hash)) {
                if (sincronias[hash]) {
                    sincronias[hash].falhas = 0;
                }
                agendarSincronia(hash, atraso);
            }
        });
    }

    function copiarTexto(texto, botao, rotuloFeito, rotuloOriginal, pergunta) {
        var feito = function () {
            botao.textContent = rotuloFeito;
            setTimeout(function () {
                botao.textContent = rotuloOriginal;
            }, 2500);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(texto).then(feito, function () {
                window.prompt(pergunta, texto);
            });
        } else {
            window.prompt(pergunta, texto);
        }
    }

    // Busca e confere o número público quando a rodada chega. Sem drand, o sorteio espera.
    function buscarNumeroPublico() {
        var aud = estado.auditoria;
        if (!aud || aud.beacon || buscandoBeacon || Date.now() < proximaBuscaBeacon || Date.now() < A.horarioDaRodada(aud.rodada)) {
            return;
        }
        buscandoBeacon = true;
        A.buscarBeacon(aud.rodada)
            .then(function (beacon) {
                if (!beacon) {
                    return null;
                }
                return A.verificarBeacon(beacon, aud.rodada).then(function (v) {
                    if (!v.ok) {
                        throw new Error(
                            'o número público recebido não passou na verificação (' +
                                v.itens
                                    .filter(function (i) {
                                        return !i.ok;
                                    })
                                    .map(function (i) {
                                        return i.titulo;
                                    })
                                    .join('; ') +
                                ')'
                        );
                    }
                    return A.calcularSequencia(aud.manifesto, aud.hash, beacon.randomness).then(function (sequencia) {
                        if (estado.auditoria !== aud) {
                            return;
                        }
                        aud.beacon = beacon;
                        aud.sequencia = sequencia;
                        aud.erroBeacon = null;
                        falhasBeacon = 0;
                        registrarEvento('numero_publico', { rodada: beacon.round, randomness: beacon.randomness, signature: beacon.signature, fonte: beacon.fonte, sequencia: sequencia });
                        mudou();
                    });
                });
            })
            .catch(function (e) {
                // Tenta de novo, com espera crescente (3 s, 6 s, 12 s… até 30 s), sempre a MESMA rodada.
                falhasBeacon++;
                proximaBuscaBeacon = Date.now() + Math.min(30000, 3000 * Math.pow(2, falhasBeacon - 1));
                aud.erroBeacon = 'Ainda sem o número público: ' + e.message + '. Tentando de novo…';
                desenharAuditoria();
                desenharSorteio();
            })
            .then(function () {
                buscandoBeacon = false;
            });
    }

    // Tique de 1 segundo: atualiza a contagem regressiva e busca o número público na hora certa.
    function tiqueAuditoria() {
        if (!auditando()) {
            return;
        }
        buscarNumeroPublico();
        if (!estado.auditoria.beacon) {
            desenharAuditoria();
            if (!sorteando) {
                desenharSorteio();
            }
        }
    }

    // Situação do sorteio auditável em uma frase (usada nas duas telas).
    function situacaoAuditoria() {
        var aud = estado.auditoria;
        if (!aud) {
            return '';
        }
        var horario = A.horarioDaRodada(aud.rodada);
        if (aud.beacon) {
            var restantes = aud.sequencia.length - aud.proximoIndice;
            return '✓ Número público verificado (rodada ' + aud.rodada + '). Sequência calculada: ' + restantes + ' de ' + aud.sequencia.length + ' números ainda disponíveis.';
        }
        if (aud.erroBeacon) {
            return aud.erroBeacon;
        }
        if (Date.now() < horario) {
            return '⏳ Publique o compromisso no grupo. O número público sai às ' + horarioLocal(horario) + ' (faltam ' + duracaoTexto(horario - Date.now()) + ').';
        }
        return 'Buscando o número público da rodada ' + aud.rodada + '…';
    }

    function desenharAuditoria() {
        var aud = estado.auditoria;
        $('audLigado').checked = estado.opcoes.auditavel || !!aud;
        $('audLigado').disabled = !!aud;
        $('audSuplentes').value = estado.opcoes.suplentes;
        if (!$('audHorario').value) {
            $('audHorario').value = horarioPadrao();
        }
        $('audOpcoes').hidden = !estado.opcoes.auditavel || !!aud;
        $('audConfig').querySelector('.aud-passos').hidden = !!aud;
        $('audPainel').hidden = !aud;
        $('cartaoAuditoria').classList.toggle('ativo', !!aud);
        if (aud) {
            $('audHash').textContent = aud.hash;
            $('audSituacao').textContent = situacaoAuditoria();
            $('btnDesistir').hidden = !!aud.beacon || Date.now() >= A.horarioDaRodada(aud.rodada);
        }
        desenharServidor();
        // Faixa na tela de sortear
        var faixa = $('audFaixa');
        faixa.hidden = !aud && !estado.opcoes.auditavel;
        var reg = aud && estado.nuvem[aud.hash];
        var notaServidor = reg && !reg.registradoEm && !reg.erroFixo ? ' · ☁ ainda não registrado no servidor (tentando de novo)' : '';
        faixa.textContent = aud ? '🔒 Sorteio auditável · ' + situacaoAuditoria() + notaServidor : '🔒 Modo auditável ligado: gere o compromisso na tela Preparar.';
        $('btnBaixarPacote2').hidden = !aud && !estado.auditoriasEncerradas.length;
        $('linkVerificar').hidden = !aud;
        $('btnCopiarAcompanhar2').hidden = !podeAcompanhar(aud);
        if (aud) {
            $('linkVerificar').href = urlVerificacao(aud);
        }
        aplicarTrava();
    }

    /*
     * Com compromisso ativo, trava tudo o que decide o resultado (marcado com data-trava no HTML).
     * Os botões das listas são redesenhados a cada mudança, então só precisam ser travados;
     * os campos fixos são destravados de volta quando o compromisso acaba.
     */
    function aplicarTrava() {
        var travar = auditando();
        Array.prototype.forEach.call(document.querySelectorAll('[data-trava]'), function (bloco) {
            bloco.classList.toggle('travado', travar);
            Array.prototype.forEach.call(bloco.querySelectorAll('input, select, button'), function (campo) {
                if (travar) {
                    if (!campo.disabled) {
                        campo.disabled = true;
                        campo.setAttribute('data-travado', '');
                    }
                } else if (campo.hasAttribute('data-travado')) {
                    campo.disabled = false;
                    campo.removeAttribute('data-travado');
                }
            });
        });
    }

    // Dados que o palco usa no rodapé e na tela final do vídeo.
    function auditoriaParaPalco(indice) {
        var aud = estado.auditoria;
        if (!aud || !aud.beacon) {
            return null;
        }
        var url = urlVerificacao(aud);
        return {
            compromisso: aud.hash,
            rodada: aud.rodada,
            horarioRodada: horarioLocal(A.horarioDaRodada(aud.rodada), true),
            randomness: aud.beacon.randomness,
            posicao: indice === undefined ? 0 : indice + 1,
            total: aud.sequencia.length,
            url: url,
            urlCurta: url.replace(/^https?:\/\//, '').replace(/#.*$/, ''),
            rodape: 'Sorteio auditável · compromisso ' + aud.hash.slice(0, 12) + '… · drand rodada ' + aud.rodada
        };
    }

    // Prêmio da vez no sorteio auditável: o primeiro da fila comprometida.
    function premioDaFila() {
        var aud = estado.auditoria;
        if (!aud.fila.length) {
            return null;
        }
        var ordem = aud.fila[0];
        var ref = aud.manifesto.premios[ordem - 1].ref;
        for (var i = 0; i < estado.premios.length; i++) {
            if (estado.premios[i].id === ref) {
                return estado.premios[i];
            }
        }
        return null;
    }

    function ordemDoPremio(premio) {
        var aud = estado.auditoria;
        for (var i = 0; i < aud.manifesto.premios.length; i++) {
            if (aud.manifesto.premios[i].ref === premio.id) {
                return aud.manifesto.premios[i].ordem_sorteio;
            }
        }
        return null;
    }

    // Motivo de uma anulação no sorteio auditável (fica registrado no pacote).
    function pedirMotivo(resultado) {
        var motivo = window.prompt('Por que o número ' + textoDoNumero(resultado) + ' está sendo anulado? Fica registrado no pacote de auditoria, que é público: não escreva nomes de pessoas.', 'Bilhete não vendido');
        return motivo === null ? null : motivo.trim() || 'sem motivo informado';
    }

    // ---------- sorteio ----------

    function premiosPendentes() {
        return estado.premios.filter(function (p) {
            return !resultadoDoPremio(p.id);
        });
    }

    function proximoPremio() {
        if (auditando()) {
            return premioDaFila();
        }
        var pendentes = premiosPendentes();
        if (!pendentes.length) {
            return null;
        }
        for (var i = 0; i < pendentes.length; i++) {
            if (pendentes[i].id === selecionadoId) {
                return pendentes[i];
            }
        }
        return estado.opcoes.ordem === 'ultimo-primeiro' ? pendentes[pendentes.length - 1] : pendentes[0];
    }

    function paraPalco(premio) {
        if (!premio) {
            var avulsos = estado.resultados.filter(function (r) {
                return !r.premioId;
            }).length;
            return { rotulo: estado.premios.length ? 'Sorteio extra' : 'Sorteio ' + (avulsos + 1), nome: 'Número da sorte', imagem: null };
        }
        return { rotulo: rotuloDoPremio(estado.premios.indexOf(premio)), nome: premio.nome || 'Prêmio surpresa', imagem: premio.imagem };
    }

    function textoRodape(iso, participantes) {
        var dh = dataHora(iso);
        return 'Sorteio em ' + dh.data + ' às ' + dh.hora + ' · ' + participantes.toLocaleString('pt-BR') + ' ' + plural(participantes, 'número participando', 'números participando');
    }

    function atualizarPalco() {
        if (!palco || palco.emSorteio()) {
            return;
        }
        palco.configurar({ formato: estado.opcoes.formato, textos: estado.textos, auditoria: auditoriaParaPalco() });
        $('palcoMoldura').className = 'palco-moldura ' + estado.opcoes.formato;
        var resultado = null;
        estado.resultados.forEach(function (r) {
            if (r.id === exibindoId) {
                resultado = r;
            }
        });
        if (resultado) {
            palco.mostrarResultado({ rotulo: resultado.rotulo, nome: resultado.nome, imagem: imagemDoResultado(resultado) }, textoDoNumero(resultado), textoRodape(resultado.quando, resultado.participantes));
        } else {
            palco.mostrarPremio(paraPalco(proximoPremio()), '', digitosDoSorteio());
        }
    }

    function imagemDoResultado(resultado) {
        for (var i = 0; i < estado.premios.length; i++) {
            if (estado.premios[i].id === resultado.premioId) {
                return estado.premios[i].imagem;
            }
        }
        return null;
    }

    function desenharSorteio() {
        var premio = proximoPremio();
        var info = paraPalco(premio);
        var total = N.contar(faixasDoSorteio());
        $('proximoRotulo').textContent = 'Próximo sorteio · ' + info.rotulo;
        $('proximoNome').textContent = info.nome;
        var bloqueio = bloqueioAuditavel();
        $('btnSortear').textContent = sorteando ? 'Sorteando…' : bloqueio ? bloqueio : 'Sortear agora';
        $('btnSortear').disabled = sorteando || total === 0 || !!bloqueio;
        $('infoPool').textContent = total.toLocaleString('pt-BR') + ' ' + plural(total, 'número concorrendo', 'números concorrendo') + '.';
        $('estadoGravacao').hidden = !sorteando;
        var exibido = resultadoExibido();
        $('btnAnular').hidden = !sorteando && !exibido;
        if (!confirmandoAnular) {
            $('btnAnular').textContent = sorteando ? 'Anular este sorteio' : exibido ? 'Anular o sorteio do número ' + textoDoNumero(exibido) : 'Anular sorteio';
        }
        if (!sorteando && total === 0) {
            avisar('Não há números para sortear. Volte em “Preparar” e adicione um intervalo.');
        }

        var lista = $('listaResultados');
        limpar(lista);
        estado.premios.forEach(function (p, i) {
            var r = resultadoDoPremio(p.id);
            lista.appendChild(linhaResultado(rotuloDoPremio(i), p.nome || 'Prêmio surpresa', p.imagem, r, p, premio && premio.id === p.id));
        });
        estado.resultados.forEach(function (r) {
            if (!r.premioId) {
                lista.appendChild(linhaResultado(r.rotulo, r.nome, null, r, null, false));
            }
        });
        if (!lista.firstChild) {
            lista.appendChild(el('p', { class: 'vazio', text: 'Os números sorteados aparecem aqui.' }));
        }
        $('btnCopiar').disabled = !estado.resultados.length;
        $('btnRecomecar').disabled = sorteando || (!estado.resultados.length && !auditando());
        if (!$('btnRecomecar').textContent.match(/Clique de novo/)) {
            $('btnRecomecar').textContent = auditando() ? 'Encerrar o sorteio auditável' : 'Anular todos os sorteios';
        }
        Array.prototype.forEach.call(document.querySelectorAll('.aba'), function (aba) {
            aba.disabled = sorteando;
        });
    }

    // Motivo (texto curto) para o botão de sortear ficar parado no modo auditável, ou ''.
    function bloqueioAuditavel() {
        var aud = estado.auditoria;
        if (!aud) {
            return estado.opcoes.auditavel ? 'Gere o compromisso' : '';
        }
        if (!aud.beacon) {
            var falta = A.horarioDaRodada(aud.rodada) - Date.now();
            return falta > 0 ? 'Aguarde ' + duracaoTexto(falta) : 'Buscando número público…';
        }
        if (!aud.fila.length) {
            return 'Todos os prêmios sorteados';
        }
        if (aud.proximoIndice >= aud.sequencia.length) {
            return 'Acabaram os suplentes';
        }
        return '';
    }

    function linhaResultado(rotulo, nome, imagem, resultado, premio, ehProximo) {
        var linha = el('div', { class: 'resultado' + (resultado ? ' feito' : '') + (ehProximo ? ' proximo' : '') + (resultado && resultado.id === exibindoId ? ' exibindo' : '') });
        var miniatura = imagem ? el('img', { class: 'miniatura', src: imagem, alt: '' }) : el('span', { class: 'miniatura vazia', text: '♥' });
        var texto = el('div', { class: 'resultado-texto' }, [
            el('div', { class: 'resultado-rotulo', text: rotulo }),
            el('div', { class: 'resultado-nome', text: nome })
        ]);
        var botaoPrincipal = el('button', {
            type: 'button',
            class: 'resultado-principal',
            disabled: sorteando,
            title: resultado ? 'Mostrar este resultado no palco' : auditando() ? 'No sorteio auditável a ordem dos prêmios é a do compromisso' : 'Escolher este prêmio para o próximo sorteio',
            onclick: function () {
                if (resultado) {
                    exibindoId = resultado.id;
                } else if (premio && !auditando()) {
                    selecionadoId = premio.id;
                    exibindoId = null;
                }
                desenharSorteio();
                atualizarPalco();
            }
        }, [miniatura, texto, resultado ? el('span', { class: 'numero', text: textoDoNumero(resultado) }) : el('span', { class: 'pendente', text: ehProximo ? 'é o próximo' : auditando() ? 'na fila' : 'escolher' })]);
        linha.appendChild(botaoPrincipal);

        if (resultado) {
            var acoes = el('div', { class: 'resultado-acoes' });
            acoes.appendChild(
                el('button', {
                    type: 'button',
                    class: 'mini',
                    text: resultado.temVideo ? '⬇ Baixar vídeo' : 'Sem vídeo',
                    disabled: !resultado.temVideo,
                    onclick: function () {
                        baixarVideo(resultado);
                    }
                })
            );
            // Situação do envio do vídeo para o servidor (discreto; vira botão quando falha).
            var nuvem = nuvemDoResultado(resultado);
            if (nuvem) {
                var hashAtual = estado.auditoria.hash;
                acoes.appendChild(
                    el('button', {
                        type: 'button',
                        class: 'nuvem ' + nuvem.classe,
                        'data-nuvem': resultado.id,
                        text: nuvem.texto,
                        title: nuvem.titulo || '',
                        disabled: !nuvem.tentar,
                        onclick: function () {
                            tentarVideoDeNovo(hashAtual, resultado.videoSha256);
                        }
                    })
                );
            }
            acoes.appendChild(
                el('button', {
                    type: 'button',
                    class: 'mini perigo',
                    text: 'Anular',
                    disabled: sorteando,
                    onclick: function () {
                        if (auditando()) {
                            var motivo = pedirMotivo(resultado);
                            if (motivo !== null) {
                                anular(resultado, false, motivo);
                            }
                            return;
                        }
                        limpar(acoes);
                        acoes.appendChild(el('span', { class: 'pergunta', text: 'Anular o número ' + textoDoNumero(resultado) + '?' }));
                        acoes.appendChild(el('button', { type: 'button', class: 'mini perigo', text: 'Sim, e tirar o ' + textoDoNumero(resultado) + ' do sorteio', onclick: function () { anular(resultado, true); } }));
                        acoes.appendChild(el('button', { type: 'button', class: 'mini', text: 'Sim, e o ' + textoDoNumero(resultado) + ' volta a concorrer', onclick: function () { anular(resultado, false); } }));
                        acoes.appendChild(el('button', { type: 'button', class: 'mini', text: 'Cancelar', onclick: desenharSorteio }));
                    }
                })
            );
            linha.appendChild(acoes);
        }
        return linha;
    }

    function anular(resultado, excluirNumero, motivo) {
        estado.resultados = estado.resultados.filter(function (r) {
            return r.id !== resultado.id;
        });
        // Auditável: o prêmio volta para o início da fila e o próximo sorteio usa o próximo número
        // da sequência (os suplentes). Não existe "sortear de novo" com outro número aleatório.
        if (auditando() && resultado.indice !== undefined) {
            var ordem = resultado.ordemSorteio;
            estado.auditoria.fila = [ordem].concat(
                estado.auditoria.fila.filter(function (o) {
                    return o !== ordem;
                })
            );
            registrarEvento('anulacao', { ordem_sorteio: ordem, indice: resultado.indice, numero: resultado.numero, motivo: motivo || 'sem motivo informado' });
        }
        if (excluirNumero) {
            estado.exclusoes.push({ de: resultado.numero, ate: resultado.numero });
            estado.exclusoes = N.normalizar(estado.exclusoes);
        }
        window.Armazenamento.apagar('videos', resultado.id);
        if (exibindoId === resultado.id) {
            exibindoId = null;
        }
        selecionadoId = resultado.premioId;
        mudou();
    }

    function resultadoExibido() {
        for (var i = 0; i < estado.resultados.length; i++) {
            if (estado.resultados[i].id === exibindoId) {
                return estado.resultados[i];
            }
        }
        return null;
    }

    // Interrompe o sorteio em andamento: nada é registrado e nenhum vídeo é salvo.
    function cancelarSorteio() {
        var anulado = sorteioAtual;
        palco.cancelar();
        if (gravacaoAtual) {
            gravacaoAtual.parar(); // o vídeo parcial é descartado
        }
        gravacaoAtual = null;
        sorteioAtual = null;
        sorteando = false;
        exibindoId = null;
        if (auditando() && anulado) {
            /*
             * Auditável: o número já estava decidido pela sequência. Se a apresentação parou antes da
             * revelação, nada foi consumido e o próximo "Sortear" mostra o MESMO número. Se parou
             * depois, o resultado vale (já foi visto) e só o vídeo é descartado.
             */
            if (anulado.revelado) {
                exibindoId = anulado.id;
                registrarEvento('video', { indice: anulado.indice, resultado_id: anulado.id, sem_video: true, motivo: 'gravação interrompida depois da revelação' });
                mudou();
                avisar('Gravação interrompida. O resultado continua valendo (já tinha sido revelado); o vídeo foi descartado.');
            } else {
                registrarEvento('apresentacao_interrompida', { indice: anulado.indice, ordem_sorteio: anulado.ordemSorteio });
                mudou();
                avisar('Apresentação interrompida antes da revelação. No sorteio auditável o número já está decidido: o próximo “Sortear” mostra o mesmo resultado.');
            }
            return;
        }
        if (anulado) {
            estado.resultados = estado.resultados.filter(function (r) {
                return r.id !== anulado.id;
            });
            selecionadoId = anulado.premioId;
        }
        mudou();
        avisar('Sorteio anulado: nada foi registrado, nenhum vídeo foi salvo e todos os números continuam concorrendo.');
    }

    // Botão "Anular sorteio" da tela principal (pede um segundo clique para confirmar).
    function cliqueAnular() {
        var botao = $('btnAnular');
        if (!confirmandoAnular) {
            botao.textContent = 'Clique de novo para confirmar';
            confirmandoAnular = setTimeout(function () {
                confirmandoAnular = null;
                desenharSorteio();
            }, 4000);
            return;
        }
        clearTimeout(confirmandoAnular);
        confirmandoAnular = null;
        if (sorteando) {
            cancelarSorteio();
            return;
        }
        var resultado = resultadoExibido();
        if (resultado && auditando()) {
            var motivo = pedirMotivo(resultado);
            if (motivo !== null) {
                anular(resultado, false, motivo);
                avisar('Resultado anulado e registrado. O prêmio volta para a fila e o próximo sorteio usa o próximo número da sequência (suplente).');
            }
            return;
        }
        if (resultado) {
            var texto = textoDoNumero(resultado);
            anular(resultado, false);
            avisar('Sorteio anulado: o número ' + texto + ' voltou a concorrer e o prêmio voltou para a fila.');
        }
    }

    function sortearAgora() {
        if (sorteando || !palco) {
            return;
        }
        var numeros;
        try {
            numeros = N.expandir(faixasDoSorteio());
        } catch (erro) {
            avisar(erro.message);
            return;
        }
        if (!numeros.length || bloqueioAuditavel()) {
            desenharSorteio();
            return;
        }
        avisar('');
        var premio = proximoPremio();
        var info = paraPalco(premio);
        var tempo = estado.opcoes.tempo;
        var quando = new Date().toISOString();
        var aud = estado.auditoria;

        // O número é escolhido aqui, antes da animação: a roleta só mostra o resultado.
        // Auditável: é o próximo número da sequência calculada a partir do número público.
        var indice = aud ? aud.proximoIndice : undefined;
        var vencedor = aud ? aud.sequencia[indice] : N.sortear(numeros);
        var texto = N.formatar(vencedor, digitosDoSorteio());
        var participantes = aud ? aud.manifesto.numeros.total : numeros.length;

        window.Som.definirLigado(estado.opcoes.som);
        if (estado.opcoes.som) {
            window.Som.preparar();
        }
        palco.configurar({ formato: estado.opcoes.formato, textos: estado.textos });
        var gravacao = window.Gravador.iniciar($('palco'), window.Som.trilha());
        // Pede para o navegador não apagar os vídeos guardados quando o disco ficar cheio.
        window.Armazenamento.persistir();
        if (!gravacao) {
            avisar('Este navegador não consegue gravar o vídeo. O sorteio vale do mesmo jeito; para gravar, use o Chrome ou o Edge.');
        }

        var resultado = {
            id: novoId(),
            premioId: premio ? premio.id : null,
            rotulo: info.rotulo,
            nome: info.nome,
            numero: vencedor,
            texto: texto,
            quando: quando,
            participantes: participantes,
            temVideo: false,
            arquivo: null
        };
        if (aud) {
            resultado.indice = indice;
            resultado.ordemSorteio = ordemDoPremio(premio);
        }

        sorteando = true;
        sorteioAtual = resultado;
        gravacaoAtual = gravacao;
        exibindoId = null;
        selecionadoId = null;
        $('estadoTexto').textContent = gravacao ? 'Gravando o vídeo…' : 'Sorteando…';
        desenharSorteio();

        palco.sortear({
            premio: info,
            texto: texto,
            tempo: tempo,
            rodape: textoRodape(quando, participantes),
            auditoria: auditoriaParaPalco(indice),
            aoContar: function () {
                window.Som.contagem();
            },
            aoLargar: function () {
                window.Som.largada();
            },
            aoTique: function () {
                window.Som.tique();
            },
            aoParar: function () {
                window.Som.parada();
            },
            aoRevelar: function () {
                window.Som.fanfarra();
                // Registra já na revelação (e salva na hora): se a página fechar, o resultado não se perde.
                resultado.revelado = true;
                estado.resultados.push(resultado);
                exibindoId = resultado.id;
                if (aud && estado.auditoria === aud) {
                    aud.proximoIndice = indice + 1;
                    aud.fila = aud.fila.filter(function (o) {
                        return o !== resultado.ordemSorteio;
                    });
                    registrarEvento('sorteio', {
                        ordem_sorteio: resultado.ordemSorteio,
                        posicao: resultado.rotulo,
                        nome: resultado.nome,
                        indice: indice,
                        numero: vencedor,
                        resultado_id: resultado.id
                    });
                } else {
                    salvarAgora();
                }
            },
            aoFim: function () {
                var fim = gravacao ? gravacao.parar() : Promise.resolve(null);
                fim.then(function (video) {
                    if (sorteioAtual !== resultado) {
                        return; // foi anulado enquanto o vídeo fechava
                    }
                    sorteioAtual = null;
                    gravacaoAtual = null;
                    sorteando = false;
                    if (video && video.blob.size) {
                        var ordem = premio ? estado.premios.indexOf(premio) + 1 + '-premio' : semAcento(info.rotulo);
                        resultado.arquivo = 'sorteio-' + ordem + '-' + semAcento(info.nome) + '-numero-' + texto + '.' + video.ext;
                        resultado.temVideo = true;
                        window.Armazenamento.gravar('videos', resultado.id, { blob: video.blob, nome: resultado.arquivo }).then(function (guardou) {
                            if (!guardou) {
                                // Continua na memória desta aba: dá para baixar até fechar a página.
                                avisar('Não consegui guardar o vídeo no navegador (espaço cheio?). ' + (estado.opcoes.baixarAuto ? 'Ele já foi baixado; ' : 'Clique em “Baixar vídeo” agora: ') + 'ele some ao fechar esta página.');
                            }
                        });
                        if (estado.opcoes.baixarAuto) {
                            baixarBlob(video.blob, resultado.arquivo);
                        }
                        // Auditável: o SHA-256 do arquivo original fica no registro (prova que não foi editado).
                        if (aud && estado.auditoria === aud) {
                            video.blob.arrayBuffer().then(A.sha256Hex).then(function (hash) {
                                resultado.videoSha256 = hash;
                                registrarEvento('video', { indice: indice, resultado_id: resultado.id, arquivo: resultado.arquivo, bytes: video.blob.size, sha256: hash });
                            });
                        }
                    } else if (aud && estado.auditoria === aud) {
                        registrarEvento('video', { indice: indice, resultado_id: resultado.id, sem_video: true, motivo: 'navegador não gravou o vídeo' });
                    }
                    mudou();
                });
            }
        });
    }

    function baixarBlob(blob, nome) {
        var url = URL.createObjectURL(blob);
        var link = el('a', { href: url, download: nome });
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () {
            URL.revokeObjectURL(url);
        }, 60000);
    }

    function baixarVideo(resultado) {
        window.Armazenamento.ler('videos', resultado.id).then(function (video) {
            if (video && video.blob) {
                baixarBlob(video.blob, video.nome || resultado.arquivo);
            } else {
                resultado.temVideo = false;
                avisar('O vídeo deste sorteio não está mais guardado neste navegador.');
                mudou();
            }
        });
    }

    function textoDoResultado() {
        var linhas = [];
        var cab = [estado.textos.titulo, estado.textos.nome].filter(Boolean).join(' — ');
        if (cab) {
            linhas.push(cab);
        }
        if (estado.resultados.length) {
            linhas.push('Resultado do sorteio (' + dataHora(estado.resultados[0].quando).data + ')');
        }
        estado.premios.forEach(function (p, i) {
            var r = resultadoDoPremio(p.id);
            if (r) {
                linhas.push(rotuloDoPremio(i) + ' — ' + (p.nome || 'Prêmio') + ': número ' + textoDoNumero(r));
            }
        });
        estado.resultados.forEach(function (r) {
            if (!r.premioId) {
                linhas.push(r.rotulo + ': número ' + textoDoNumero(r));
            }
        });
        var aud = estado.auditoria;
        if (aud && aud.beacon) {
            linhas.push('');
            linhas.push('🔒 Sorteio auditável · compromisso ' + aud.hash);
            linhas.push('Número público: drand quicknet, rodada ' + aud.rodada);
            linhas.push('Confira: ' + urlVerificacao(aud));
        }
        return linhas.join('\n');
    }

    // ---------- telas ----------

    function mostrarTela(nome) {
        if (sorteando) {
            return;
        }
        $('tela-preparar').hidden = nome !== 'preparar';
        $('tela-sortear').hidden = nome !== 'sortear';
        Array.prototype.forEach.call(document.querySelectorAll('.aba'), function (aba) {
            aba.classList.toggle('ativa', aba.getAttribute('data-tela') === nome);
        });
        if (nome === 'sortear') {
            consultarAssistindo();
            avisar('');
            desenharSorteio();
            atualizarPalco();
            // Com o foco no botão, a tecla Espaço (ou Enter) já sorteia.
            $('btnSortear').focus({ preventScroll: true });
        }
        window.scrollTo(0, 0);
    }

    function mudou() {
        salvar();
        desenharCabecalho();
        desenharNumeros();
        desenharPremios();
        desenharSorteio();
        desenharAuditoria();
        atualizarPalco();
    }

    // ---------- eventos ----------

    function ligarEventos() {
        $('formIncluir').addEventListener('submit', function (evento) {
            evento.preventDefault();
            estado.inclusoes.push({ de: Number($('incDe').value), ate: Number($('incAte').value) });
            estado.inclusoes = N.normalizar(estado.inclusoes);
            evento.target.reset();
            mudou();
        });
        $('formExcluir').addEventListener('submit', function (evento) {
            evento.preventDefault();
            var de = Number($('excDe').value);
            var ate = $('excAte').value === '' ? de : Number($('excAte').value);
            estado.exclusoes.push({ de: de, ate: ate });
            estado.exclusoes = N.normalizar(estado.exclusoes);
            evento.target.reset();
            $('excDe').focus();
            mudou();
        });

        $('tempo').addEventListener('input', function (evento) {
            estado.opcoes.tempo = Number(evento.target.value);
            salvar();
            desenharInfoTempo(N.contar(faixasDoSorteio()));
        });
        $('ordem').addEventListener('change', function (evento) {
            estado.opcoes.ordem = evento.target.value;
            selecionadoId = null;
            mudou();
        });
        ['som', 'baixarAuto', 'repetir'].forEach(function (id) {
            $(id).addEventListener('change', function (evento) {
                estado.opcoes[id] = evento.target.checked;
                mudou();
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('input[name=formato]'), function (radio) {
            radio.addEventListener('change', function () {
                estado.opcoes.formato = radio.value;
                mudou();
            });
        });
        [['txtTitulo', 'titulo'], ['txtNome', 'nome'], ['txtSub', 'subtitulo']].forEach(function (par) {
            $(par[0]).addEventListener('input', function (evento) {
                estado.textos[par[1]] = evento.target.value;
                salvar();
                desenharCabecalho();
                atualizarPalco();
            });
        });

        $('qtdPremios').addEventListener('change', function (evento) {
            ajustarQuantidade(Number(evento.target.value));
        });
        $('btnAddPremio').addEventListener('click', function () {
            ajustarQuantidade(estado.premios.length + 1);
        });
        $('arquivoImagem').addEventListener('change', function (evento) {
            var arquivo = evento.target.files[0];
            evento.target.value = '';
            if (!arquivo || !alvoImagem) {
                return;
            }
            var id = alvoImagem;
            lerImagem(arquivo).then(function (dados) {
                estado.premios.forEach(function (p) {
                    if (p.id === id) {
                        p.imagem = dados;
                    }
                });
                mudou();
            }, function () {
                window.alert('Não consegui abrir essa imagem. Tente outra foto (JPG ou PNG).');
            });
        });

        Array.prototype.forEach.call(document.querySelectorAll('.aba'), function (aba) {
            aba.addEventListener('click', function () {
                mostrarTela(aba.getAttribute('data-tela'));
            });
        });
        $('btnIrSortear').addEventListener('click', function () {
            mostrarTela('sortear');
        });
        $('btnSortear').addEventListener('click', sortearAgora);
        $('btnAnular').addEventListener('click', cliqueAnular);
        $('btnTelaCheia').addEventListener('click', function () {
            var moldura = $('palcoMoldura');
            if (document.fullscreenElement) {
                document.exitFullscreen();
            } else if (moldura.requestFullscreen) {
                moldura.requestFullscreen();
            }
        });
        // Correção: depois da tela cheia o foco ficava no botão "Tela cheia" e a tecla Espaço
        // apertava esse botão (saindo da tela cheia) em vez de sortear. O foco volta ao "Sortear".
        document.addEventListener('fullscreenchange', function () {
            $('btnSortear').focus({ preventScroll: true });
        });

        // Sorteio auditável
        $('audLigado').addEventListener('change', function (evento) {
            estado.opcoes.auditavel = evento.target.checked;
            if (estado.opcoes.auditavel) {
                carregarConfigServidor();
            }
            mudou();
        });
        $('audEmail').addEventListener('input', function (evento) {
            estado.opcoes.emailGestao = evento.target.value.trim();
            salvar();
        });
        $('audGuardarVideos').addEventListener('change', function (evento) {
            estado.opcoes.guardarVideos = evento.target.checked;
            salvar();
        });
        $('btnCopiarGestao').addEventListener('click', function () {
            var aud = estado.auditoria;
            var reg = aud && estado.nuvem[aud.hash];
            if (reg) {
                copiarTexto(S.linkGestao(reg.token), $('btnCopiarGestao'), 'Copiado ✓ — guarde em lugar seguro', 'Copiar link de gestão', 'Copie o link de gestão:');
            }
        });
        // Internet de volta: tenta enviar na hora o que ficou pendente.
        window.addEventListener('online', function () {
            retomarSincronias(500);
        });
        $('audSuplentes').addEventListener('change', function (evento) {
            estado.opcoes.suplentes = Math.max(0, Math.min(50, Math.trunc(Number(evento.target.value)) || 0));
            mudou();
        });
        $('btnComprometer').addEventListener('click', gerarCompromisso);
        $('btnDesistir').addEventListener('click', desistirCompromisso);
        $('btnBaixarPacote1').addEventListener('click', baixarPacote);
        $('btnBaixarPacote2').addEventListener('click', baixarPacote);
        // Copiar o link "acompanhar ao vivo" (tela Preparar e tela Sortear).
        [['btnCopiarAcompanhar', 'Copiar link ao vivo'], ['btnCopiarAcompanhar2', '📺 Copiar link ao vivo']].forEach(function (b) {
            $(b[0]).addEventListener('click', function () {
                var aud = estado.auditoria;
                if (!podeAcompanhar(aud)) {
                    return;
                }
                copiarTexto(urlAcompanhar(aud), $(b[0]), 'Copiado ✓ — mande para quem vai assistir', b[1], 'Copie o link para acompanhar ao vivo:');
            });
        });
        $('btnCopiarCompromisso').addEventListener('click', function () {
            var texto = mensagemCompromisso();
            var botao = $('btnCopiarCompromisso');
            var feito = function () {
                botao.textContent = 'Copiado ✓ — publique no grupo';
                setTimeout(function () {
                    botao.textContent = 'Copiar mensagem para o grupo';
                }, 2500);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(texto).then(feito, function () {
                    window.prompt('Copie a mensagem:', texto);
                });
            } else {
                window.prompt('Copie a mensagem:', texto);
            }
        });
        document.addEventListener('keydown', function (evento) {
            if (evento.code !== 'Space' || $('tela-sortear').hidden) {
                return;
            }
            var alvo = evento.target.tagName;
            if (alvo === 'INPUT' || alvo === 'TEXTAREA' || alvo === 'SELECT' || alvo === 'BUTTON') {
                return;
            }
            evento.preventDefault();
            sortearAgora();
        });

        $('btnCopiar').addEventListener('click', function () {
            var texto = textoDoResultado();
            var botao = $('btnCopiar');
            var feito = function () {
                botao.textContent = 'Copiado ✓';
                setTimeout(function () {
                    botao.textContent = 'Copiar resultado';
                }, 1800);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(texto).then(feito, function () {
                    window.prompt('Copie o resultado:', texto);
                });
            } else {
                window.prompt('Copie o resultado:', texto);
            }
        });

        // Atalho do aviso de resultados anteriores (tela Preparar) para a tela Sortear.
        $('btnVerAnteriores').addEventListener('click', function () {
            mostrarTela('sortear');
        });

        var confirmando = null;
        $('btnRecomecar').addEventListener('click', function () {
            var botao = $('btnRecomecar');
            if (!confirmando) {
                botao.textContent = auditando() ? 'Encerrar e baixar o pacote? Clique de novo' : 'Apagar tudo? Clique de novo';
                confirmando = setTimeout(function () {
                    confirmando = null;
                    botao.textContent = auditando() ? 'Encerrar o sorteio auditável' : 'Anular todos os sorteios';
                }, 4000);
                return;
            }
            clearTimeout(confirmando);
            confirmando = null;
            botao.textContent = 'Anular todos os sorteios';
            if (auditando()) {
                // Auditável: nada é apagado do registro. O sorteio é encerrado, o pacote é baixado e
                // fica guardado; a configuração é destravada para um próximo sorteio.
                registrarEvento('encerramento', { resultados_no_palco: estado.resultados.length }).then(function () {
                    baixarPacote();
                    arquivarAuditoria();
                    estado.resultados = [];
                    exibindoId = null;
                    selecionadoId = null;
                    mudou();
                    avisar('Sorteio auditável encerrado. O pacote de auditoria foi baixado (e continua disponível em “Baixar pacote de auditoria”).');
                });
                return;
            }
            estado.resultados = [];
            exibindoId = null;
            selecionadoId = null;
            window.Armazenamento.limpar('videos');
            mudou();
        });
    }

    // ---------- início ----------

    function iniciar() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-flores]'), function (img) {
            img.src = window.Arte.cantoDataURL;
        });
        window.Armazenamento.ler('estado', 'atual').then(function (salvo) {
            var base = estadoInicial();
            if (salvo && salvo.versao === 1) {
                estado = salvo;
                // Completa campos que versões futuras venham a criar.
                Object.keys(base.opcoes).forEach(function (chave) {
                    if (estado.opcoes[chave] === undefined) {
                        estado.opcoes[chave] = base.opcoes[chave];
                    }
                });
                if (estado.auditoria === undefined) {
                    estado.auditoria = null;
                }
                if (!Array.isArray(estado.auditoriasEncerradas)) {
                    estado.auditoriasEncerradas = [];
                }
                if (!estado.nuvem || typeof estado.nuvem !== 'object') {
                    estado.nuvem = {};
                }
            } else {
                estado = base;
            }
            palco = window.Palco.criar($('palco'));
            ligarEventos();
            desenharOpcoes();
            mudou();
            mostrarTela('preparar');
            setInterval(tiqueAuditoria, 1000);
            // Aba voltou a ficar visível: retoma o contador de quem está assistindo ao vivo.
            document.addEventListener('visibilitychange', function () {
                if (!document.hidden) {
                    consultarAssistindo();
                }
            });
            desenharTextosServidor();
            if (estado.opcoes.auditavel || estado.auditoria) {
                carregarConfigServidor();
            }
            retomarSincronias(1500);
            // Garante as fontes carregadas antes do primeiro vídeo.
            if (document.fonts && document.fonts.load) {
                document.fonts.load('900 40px "Playfair Display"');
                document.fonts.load('800 40px "Playfair Display"');
                document.fonts.load('400 40px "Great Vibes"');
                document.fonts.load('800 40px Nunito');
                document.fonts.load('600 40px Nunito');
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', iniciar);
    } else {
        iniciar();
    }
})();
