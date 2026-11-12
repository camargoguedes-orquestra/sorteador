/*
 * app.js — liga a tela às regras: intervalos, prêmios, opções, sorteio e vídeos.
 * O estado inteiro fica em "estado" e é salvo no navegador a cada mudança.
 */
(function () {
    'use strict';

    var N = window.Numeros;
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
                repetir: false
            },
            resultados: []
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

    function novoId() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    function salvar() {
        clearTimeout(salvarAgendado);
        salvarAgendado = setTimeout(function () {
            window.Armazenamento.gravar('estado', 'atual', estado);
        }, 250);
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
        $('totalRotulo').textContent = plural(total, 'número no sorteio', 'números no sorteio');

        // Linha do tempo: faixas que participam e, riscadas, as que ficaram de fora.
        var fora = N.faixasParticipantes(estado.inclusoes, dentro);
        var todas = dentro
            .map(function (f) {
                return { de: f.de, ate: f.ate, dentro: true };
            })
            .concat(
                fora.map(function (f) {
                    return { de: f.de, ate: f.ate, dentro: false };
                })
            )
            .sort(function (a, b) {
                return a.de - b.de;
            });
        var faixas = $('faixas');
        limpar(faixas);
        todas.slice(0, 80).forEach(function (f) {
            faixas.appendChild(
                el('span', {
                    class: 'etiqueta ' + (f.dentro ? 'faixa-dentro' : 'faixa-fora'),
                    text: N.textoFaixa(f),
                    title: f.dentro ? 'Participa do sorteio' : 'Fora do sorteio'
                })
            );
        });
        if (todas.length > 80) {
            faixas.appendChild(el('span', { class: 'vazio', text: '… e mais ' + (todas.length - 80) + ' faixas' }));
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
    }

    function desenharCabecalho() {
        $('cabTitulo').textContent = estado.textos.titulo || 'Sorteio';
        $('cabNome').textContent = estado.textos.nome;
        $('cabNome').parentNode.hidden = !estado.textos.nome;
        $('cabSub').textContent = estado.textos.subtitulo;
        $('cabSub').parentNode.hidden = !estado.textos.subtitulo;
    }

    // ---------- sorteio ----------

    function premiosPendentes() {
        return estado.premios.filter(function (p) {
            return !resultadoDoPremio(p.id);
        });
    }

    function proximoPremio() {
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
        palco.configurar({ formato: estado.opcoes.formato, textos: estado.textos });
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
        $('btnSortear').textContent = sorteando ? 'Sorteando…' : 'Sortear agora';
        $('btnSortear').disabled = sorteando || total === 0;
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
        $('btnRecomecar').disabled = sorteando || !estado.resultados.length;
        Array.prototype.forEach.call(document.querySelectorAll('.aba'), function (aba) {
            aba.disabled = sorteando;
        });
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
            title: resultado ? 'Mostrar este resultado no palco' : 'Escolher este prêmio para o próximo sorteio',
            onclick: function () {
                if (resultado) {
                    exibindoId = resultado.id;
                } else if (premio) {
                    selecionadoId = premio.id;
                    exibindoId = null;
                }
                desenharSorteio();
                atualizarPalco();
            }
        }, [miniatura, texto, resultado ? el('span', { class: 'numero', text: textoDoNumero(resultado) }) : el('span', { class: 'pendente', text: ehProximo ? 'é o próximo' : 'escolher' })]);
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
            acoes.appendChild(
                el('button', {
                    type: 'button',
                    class: 'mini perigo',
                    text: 'Anular',
                    disabled: sorteando,
                    onclick: function () {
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

    function anular(resultado, excluirNumero) {
        estado.resultados = estado.resultados.filter(function (r) {
            return r.id !== resultado.id;
        });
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
        if (!numeros.length) {
            desenharSorteio();
            return;
        }
        avisar('');
        var premio = proximoPremio();
        var info = paraPalco(premio);
        var tempo = estado.opcoes.tempo;
        var quando = new Date().toISOString();

        // O número é escolhido aqui, antes da animação: a roleta só mostra o resultado.
        var vencedor = N.sortear(numeros);
        var texto = N.formatar(vencedor, digitosDoSorteio());

        window.Som.definirLigado(estado.opcoes.som);
        if (estado.opcoes.som) {
            window.Som.preparar();
        }
        palco.configurar({ formato: estado.opcoes.formato, textos: estado.textos });
        var gravacao = window.Gravador.iniciar($('palco'), window.Som.trilha());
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
            participantes: numeros.length,
            temVideo: false,
            arquivo: null
        };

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
            rodape: textoRodape(quando, numeros.length),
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
                // Registra já na revelação: se a página fechar, o resultado não se perde.
                estado.resultados.push(resultado);
                exibindoId = resultado.id;
                salvar();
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
                        window.Armazenamento.gravar('videos', resultado.id, { blob: video.blob, nome: resultado.arquivo });
                        if (estado.opcoes.baixarAuto) {
                            baixarBlob(video.blob, resultado.arquivo);
                        }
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

        var confirmando = null;
        $('btnRecomecar').addEventListener('click', function () {
            var botao = $('btnRecomecar');
            if (!confirmando) {
                botao.textContent = 'Apagar tudo? Clique de novo';
                confirmando = setTimeout(function () {
                    confirmando = null;
                    botao.textContent = 'Anular todos os sorteios';
                }, 4000);
                return;
            }
            clearTimeout(confirmando);
            confirmando = null;
            botao.textContent = 'Anular todos os sorteios';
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
            } else {
                estado = base;
            }
            palco = window.Palco.criar($('palco'));
            ligarEventos();
            desenharOpcoes();
            mudou();
            mostrarTela('preparar');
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
