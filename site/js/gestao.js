/*
 * gestao.js — página de gestão de um sorteio auditável (gestao.html#t=<token>).
 *
 * O token fica no fragmento (#), que não vai para o servidor nem para os registros de acesso;
 * ele é enviado só no cabeçalho Authorization das chamadas à API (ver docs/CONTRATO-API.md).
 * Mostra prazos, vídeos guardados (com download) e o pagamento para manter os vídeos:
 * Payment Brick do Mercado Pago no modo real e um botão de teste no modo simulado.
 */
(function () {
    'use strict';

    var S = window.Servidor;
    var $ = function (id) {
        return document.getElementById(id);
    };
    var SDK_MERCADO_PAGO = 'https://sdk.mercadopago.com/js/v2';
    var INTERVALO_CONSULTA = 5000; // ms entre as consultas do pagamento pendente
    var DIA = 86400000;

    var token = null;
    var gestao = null; // última resposta de GET /api/gestao
    var brick = null; // controle do Payment Brick
    var montandoBrick = false;
    var brickPronto = false;
    var vigiaBrick = null; // avisa se o formulário do Mercado Pago não abrir
    var consulta = null; // intervalo da consulta do pagamento pendente
    var relogioPrazos = null;

    // ---------- utilidades ----------

    function el(tag, classe, texto) {
        var no = document.createElement(tag);
        if (classe) {
            no.className = classe;
        }
        if (texto !== undefined) {
            no.textContent = texto;
        }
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

    function data(iso) {
        return new Date(iso).toLocaleDateString('pt-BR');
    }

    function dataHora(iso) {
        return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
    }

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

    function tamanhoTexto(bytes) {
        if (bytes >= 1024 * 1024) {
            return (bytes / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB';
        }
        return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }

    // "faltam 4 dias", "falta 1 dia", "faltam 6 horas"
    function faltaTexto(ms) {
        if (ms < DIA) {
            var horas = Math.max(1, Math.ceil(ms / 3600000));
            return plural(horas, 'falta ', 'faltam ') + horas + ' ' + plural(horas, 'hora', 'horas');
        }
        var dias = Math.ceil(ms / DIA);
        return plural(dias, 'falta ', 'faltam ') + dias + ' ' + plural(dias, 'dia', 'dias');
    }

    function copiar(texto, botao, rotulo) {
        var feito = function () {
            botao.textContent = 'Copiado ✓';
            setTimeout(function () {
                botao.textContent = rotulo;
            }, 2000);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(texto).then(feito, function () {
                window.prompt('Copie:', texto);
            });
        } else {
            window.prompt('Copie:', texto);
        }
    }

    function lerToken() {
        var m = /(?:^|[#&])t=([0-9a-fA-F]{64})(?:&|$)/.exec(location.hash);
        return m ? m[1].toLowerCase() : null;
    }

    // ---------- volta do Mercado Pago (pagamento com saldo) ----------

    /*
     * O pagamento com saldo do Mercado Pago sai desta página e volta em gestao.html?retorno=1,
     * SEM o token (o servidor não o conhece). Por isso o token fica guardado nesta aba
     * (sessionStorage) enquanto a página está aberta, e é recolocado no endereço na volta.
     */
    var CHAVE_SESSAO = 'sorteador-gestao-token';
    var LIMITE_CONFIRMACAO = 2 * 60000; // ms consultando depois da volta
    var confirmandoRetorno = false;
    var inicioConfirmacao = 0;

    function guardarTokenNaSessao(t) {
        try {
            sessionStorage.setItem(CHAVE_SESSAO, t);
        } catch (e) {
            /* navegador sem armazenamento de sessão: a volta do Mercado Pago pede o link de novo */
        }
    }

    function tokenDaSessao() {
        try {
            var t = sessionStorage.getItem(CHAVE_SESSAO);
            return /^[0-9a-f]{64}$/.test(t || '') ? t : null;
        } catch (e) {
            return null;
        }
    }

    // Chamada uma vez ao abrir a página. Devolve true se veio da volta do Mercado Pago.
    function tratarRetorno() {
        if (!/[?&]retorno=1(?:&|$)/.test(location.search)) {
            return false;
        }
        var t = lerToken() || tokenDaSessao();
        if (t) {
            // Recoloca o token no fragmento e tira o ?retorno=1 (um F5 não repete a confirmação).
            history.replaceState(null, '', location.pathname + '#t=' + t);
        }
        return true;
    }

    // ---------- avisos (carregando / erro) ----------

    function mostrarAviso(titulo, texto, comBotoes) {
        $('cartaoAviso').hidden = false;
        limpar($('avisoTitulo'));
        $('avisoTitulo').appendChild(el('span', 'coracao', '♥'));
        $('avisoTitulo').appendChild(document.createTextNode(' ' + titulo));
        $('avisoTexto').textContent = texto;
        $('avisoAcoes').hidden = !comBotoes;
        ['cartaoResumo', 'cartaoVideos', 'cartaoPagamento'].forEach(function (id) {
            $(id).hidden = true;
        });
    }

    function mensagemPagamento(texto, tipo) {
        var m = $('pagMensagem');
        m.hidden = !texto;
        m.textContent = texto || '';
        m.className = 'aviso ges-mensagem ' + (tipo || '');
    }

    // ---------- carregar ----------

    function carregar() {
        token = lerToken();
        if (token) {
            guardarTokenNaSessao(token);
        } else if (confirmandoRetorno) {
            confirmandoRetorno = false;
            mostrarAviso(
                'Você voltou do Mercado Pago',
                'Não consegui recuperar o link de gestão nesta aba. Abra de novo o link de gestão (o que você guardou ou recebeu por e-mail) ' +
                    'para ver se o pagamento foi confirmado — a confirmação pode levar alguns minutos.',
                false
            );
            return Promise.resolve();
        }
        if (!token) {
            mostrarAviso(
                'Link de gestão incompleto',
                'Este endereço não tem a chave do sorteio. Abra o link de gestão completo que apareceu quando você gerou o compromisso ' +
                    '(ou que chegou por e-mail) — ele termina com “#t=” seguido de 64 letras e números.',
                false
            );
            return Promise.resolve();
        }
        if (!gestao) {
            mostrarAviso('Abrindo o sorteio…', 'Consultando o servidor do Sorteador.', false);
        }
        return S.gestao(token)
            .then(function (g) {
                gestao = g;
                $('cartaoAviso').hidden = true;
                desenhar();
                if (confirmandoRetorno) {
                    iniciarConfirmacaoRetorno();
                }
            })
            .catch(function (erro) {
                gestao = null;
                if (erro.status === 401 || erro.status === 403 || erro.status === 404) {
                    mostrarAviso(
                        'Link de gestão inválido',
                        'Não encontrei nenhum sorteio com este link. Confira se você copiou o link inteiro. ' +
                            'Se o sorteio for muito antigo, o prazo de guarda pode ter vencido e o registro ter sido apagado.',
                        false
                    );
                } else {
                    mostrarAviso('Não consegui abrir o sorteio agora', erro.message + ' Verifique a internet e tente de novo.', true);
                }
            });
    }

    // ---------- desenho ----------

    function desenhar() {
        var g = gestao;
        $('cartaoResumo').hidden = false;
        $('resTitulo').textContent = g.titulo || 'Sorteio auditável';
        $('resGrupo').textContent = g.grupo || '';
        $('resGrupo').hidden = !g.grupo;
        $('resCompromisso').textContent = g.compromisso;
        $('resRegistrado').textContent = g.registrado_em_utc ? dataHora(g.registrado_em_utc) : '—';
        var link = S.linkVerificacao(g.compromisso);
        $('resLinkVerificar').textContent = link.replace(/^https?:\/\//, '');
        $('resLinkVerificar').href = link;
        desenharPrazos();
        desenharVideos();
        desenharPagamento();
        conferirTroca();
    }

    // ---------- trocar o link de gestão ----------

    /*
     * Só deixa trocar depois que todos os vídeos registrados chegaram ao servidor: a tela do
     * sorteio (no computador de quem sorteou) usa o link atual para enviá-los e não tem como
     * saber do link novo.
     */
    function conferirTroca() {
        var botao = $('btnTrocarLink');
        var dica = $('trocarDica');
        var g = gestao;
        botao.disabled = true;
        S.publico(g.compromisso)
            .then(function (r) {
                if (gestao !== g) {
                    return;
                }
                var noServidor = {};
                (g.videos || []).forEach(function (v) {
                    noServidor[v.sha256] = true;
                });
                var faltam = 0;
                if (g.guardar_videos && !videosVencidos()) {
                    (r.pacote.eventos || []).forEach(function (ev) {
                        if (ev.tipo === 'video' && ev.dados && ev.dados.sha256 && !noServidor[ev.dados.sha256]) {
                            faltam++;
                        }
                    });
                }
                if (faltam) {
                    dica.textContent =
                        'Só dá para trocar o link depois que todos os vídeos chegarem ao servidor: ' + plural(faltam, 'ainda falta 1', 'ainda faltam ' + faltam) +
                        '. A tela do sorteio, no computador de quem sorteou, usa o link atual para enviá-los.';
                    return;
                }
                botao.disabled = false;
                dica.textContent =
                    'Use se o link caiu em mãos erradas. O link atual deixa de valer na hora — inclusive na tela do sorteio, no computador de quem sorteou, ' +
                    'que não conseguirá mais enviar nada. Por isso, troque só depois de terminar o sorteio.';
            })
            .catch(function (erro) {
                dica.textContent = 'Não consegui conferir agora se todos os vídeos chegaram (' + erro.message.replace(/\.$/, '') + '). Recarregue a página para tentar de novo.';
            });
    }

    function trocarLink() {
        if (!window.confirm('Trocar o link de gestão? O link atual deixa de valer na hora, inclusive na tela do sorteio. Você vai precisar guardar o link novo.')) {
            return;
        }
        var botao = $('btnTrocarLink');
        var novo = S.gerarToken();
        botao.disabled = true;
        S.hashDoToken(novo)
            .then(function (hash) {
                return S.trocarToken(token, hash);
            })
            .then(function () {
                token = novo;
                guardarTokenNaSessao(novo);
                history.replaceState(null, '', location.pathname + '#t=' + novo);
                var link = S.linkGestao(novo);
                $('novoLinkTexto').textContent = link;
                $('novoLink').hidden = false;
                $('trocarDica').textContent = 'Link trocado. Se o link antigo estava salvo em algum lugar (e-mail, anotações), ele não funciona mais.';
            })
            .catch(function (erro) {
                botao.disabled = false;
                window.alert('Não consegui trocar o link agora: ' + erro.message);
            });
    }

    function preencherPrazo(id, inicioIso, fimIso, texto, urgente) {
        $(id + 'Texto').textContent = texto;
        var barra = $(id + 'Barra');
        var inicio = Date.parse(inicioIso);
        var fim = Date.parse(fimIso);
        var fracao = isFinite(inicio) && isFinite(fim) && fim > inicio ? (fim - Date.now()) / (fim - inicio) : 0;
        barra.style.width = Math.max(0, Math.min(1, fracao)) * 100 + '%';
        $(id).classList.toggle('urgente', !!urgente);
        $(id).classList.toggle('vencido', fracao <= 0);
    }

    function desenharPrazos() {
        var g = gestao;
        if (!g) {
            return;
        }
        var agora = Date.now();
        var inicio = g.registrado_em_utc;
        // Vídeos
        if (!g.guardar_videos) {
            preencherPrazo('prazoVideos', null, null, 'Neste sorteio os vídeos não foram guardados no servidor (ficaram só no computador de quem sorteou).', false);
        } else if (g.videos_expiram_em) {
            var faltaV = Date.parse(g.videos_expiram_em) - agora;
            preencherPrazo(
                'prazoVideos',
                inicio,
                g.videos_expiram_em,
                faltaV > 0
                    ? 'Vídeos guardados até ' + data(g.videos_expiram_em) + ' — ' + faltaTexto(faltaV) + (g.pago ? ' (prazo pago ✓)' : ' (prazo grátis)')
                    : 'O prazo terminou em ' + data(g.videos_expiram_em) + ' e os vídeos foram apagados do servidor.',
                faltaV > 0 && faltaV < 2 * DIA && !g.pago
            );
        }
        // Auditoria
        if (g.auditoria_expira_em) {
            var faltaA = Date.parse(g.auditoria_expira_em) - agora;
            preencherPrazo(
                'prazoAuditoria',
                inicio,
                g.auditoria_expira_em,
                faltaA > 0 ? 'Página de verificação disponível até ' + data(g.auditoria_expira_em) + ' — ' + faltaTexto(faltaA) : 'O prazo da auditoria pública terminou em ' + data(g.auditoria_expira_em) + '.',
                false
            );
        }
    }

    function videosVencidos() {
        return !!gestao.videos_expiram_em && Date.parse(gestao.videos_expiram_em) <= Date.now();
    }

    function desenharVideos() {
        var g = gestao;
        var lista = $('listaVideos');
        limpar(lista);
        $('cartaoVideos').hidden = !g.guardar_videos;
        if (!g.guardar_videos) {
            return;
        }
        var videos = g.videos || [];
        if (!videos.length) {
            $('videosDica').textContent = videosVencidos()
                ? 'O prazo terminou e os vídeos foram apagados do servidor.'
                : 'Nenhum vídeo chegou ainda. Eles sobem sozinhos, em segundo plano, logo depois de cada sorteio (com a página do sorteador aberta e com internet).';
            return;
        }
        $('videosDica').textContent =
            videos.length + ' ' + plural(videos.length, 'vídeo guardado', 'vídeos guardados') +
            '. São os arquivos originais: o código (SHA-256) de cada um é o mesmo do registro do sorteio.';
        videos.forEach(function (v) {
            var li = el('li', 'ges-video');
            var info = el('div', 'ges-video-info');
            info.appendChild(el('div', 'ges-video-nome', v.arquivo));
            info.appendChild(el('div', 'ges-video-detalhe', tamanhoTexto(v.bytes) + ' · SHA-256 ' + v.sha256.slice(0, 16) + '…'));
            info.lastChild.title = v.sha256;
            li.appendChild(el('span', 'ges-video-icone', '🎬'));
            li.appendChild(info);
            var baixar = el('button', 'botao claro ges-baixar', '⬇ Baixar');
            baixar.type = 'button';
            baixar.addEventListener('click', function () {
                baixarVideo(v, baixar);
            });
            li.appendChild(baixar);
            lista.appendChild(li);
        });
    }

    /*
     * Download com "ticket": o token vai só no cabeçalho de um POST, que devolve um endereço
     * temporário (5 min) para o vídeo. Assim o token nunca aparece num endereço.
     */
    function baixarVideo(v, botao) {
        botao.disabled = true;
        botao.textContent = 'Preparando…';
        S.ticketVideo(v.sha256, token)
            .then(function (url) {
                var link = el('a');
                link.href = url;
                link.setAttribute('download', v.arquivo);
                link.rel = 'noopener';
                document.body.appendChild(link);
                link.click();
                link.remove();
            })
            .catch(function (erro) {
                window.alert('Não consegui baixar o vídeo agora: ' + erro.message);
            })
            .then(function () {
                botao.disabled = false;
                botao.textContent = '⬇ Baixar';
            });
    }

    // ---------- pagamento ----------

    // Pagamentos desligados no servidor (modo "indisponivel" ou 503 nas rotas de pagamento).
    function pagamentoIndisponivel() {
        pararConsulta();
        inicioConfirmacao = 0;
        desmontarBrick();
        $('pagFormulario').hidden = true;
        $('pagPix').hidden = true;
        var ate = gestao && gestao.videos_expiram_em ? ' Os vídeos continuam guardados até ' + data(gestao.videos_expiram_em) + '.' : '';
        mensagemPagamento('Pagamento temporariamente indisponível.' + ate + ' Volte a esta página mais tarde para pagar.', '');
    }

    function desenharPagamento() {
        var g = gestao;
        var cartao = $('cartaoPagamento');
        cartao.hidden = !g.guardar_videos;
        if (!g.guardar_videos) {
            pararConsulta();
            return;
        }
        var preco = typeof g.preco === 'number' ? g.preco : 19.9;
        $('pagPreco').textContent = dinheiro(preco);
        $('pagPeriodo').textContent = periodoTexto(g.dias_videos_pagos || 365);
        var meios = g.modo_pagamento === 'real' || g.mp_preference_id ? 'Pix, cartão de crédito, cartão de débito ou saldo do Mercado Pago' : 'Pix, cartão de crédito ou cartão de débito';
        $('pagExplicacao').textContent =
            'Os vídeos ficam guardados de graça por poucos dias. Com um pagamento único de ' + dinheiro(preco) + ' (à vista), eles ficam guardados por mais ' +
            periodoTexto(g.dias_videos_pagos || 365) + ', contado do fim do prazo atual — e a página de verificação também. Pague com ' + meios + '.';

        var pagamento = g.pagamento || {};
        $('pagExplicacao').hidden = !!g.pago;
        if (g.pago) {
            pararConsulta();
            desmontarBrick();
            $('pagFormulario').hidden = true;
            $('pagPix').hidden = true;
            $('pagFeito').hidden = false;
            $('pagFeito').textContent = '✓ Pagamento confirmado' + (pagamento.valor ? ' (' + dinheiro(pagamento.valor) + ')' : '') + '. Os vídeos ficam guardados até ' + data(g.videos_expiram_em) + '. Obrigado!';
            mensagemPagamento('');
            return;
        }
        $('pagFeito').hidden = true;
        if (videosVencidos()) {
            pararConsulta();
            desmontarBrick();
            $('pagFormulario').hidden = true;
            $('pagPix').hidden = true;
            mensagemPagamento('O prazo dos vídeos já terminou e eles foram apagados do servidor; por isso não há mais o que pagar. A auditoria pública continua disponível.', '');
            return;
        }
        if (g.modo_pagamento === 'indisponivel') {
            pagamentoIndisponivel();
            return;
        }
        if (pagamento.pix && /pending|in_process/.test(pagamento.situacao || '')) {
            mostrarPix(pagamento.pix);
            iniciarConsulta();
            return;
        }
        $('pagPix').hidden = true;
        $('pagFormulario').hidden = false;
        if (g.modo_pagamento === 'simulado') {
            $('pagSimulado').hidden = false;
            $('pagSeguro').hidden = true;
        } else {
            $('pagSimulado').hidden = true;
            montarBrick();
        }
    }

    function carregarSdk() {
        if (window.MercadoPago) {
            return Promise.resolve();
        }
        return new Promise(function (resolver, rejeitar) {
            var script = document.createElement('script');
            script.src = SDK_MERCADO_PAGO;
            script.onload = resolver;
            script.onerror = function () {
                script.remove();
                rejeitar(new Error('Não consegui carregar o formulário do Mercado Pago. Verifique a internet e recarregue a página.'));
            };
            document.head.appendChild(script);
        });
    }

    function montarBrick() {
        var g = gestao;
        if (brick || montandoBrick) {
            return;
        }
        if (!g.mp_public_key) {
            mensagemPagamento('O pagamento ainda não está configurado neste servidor. Tente mais tarde ou fale com a Orquestra Sistemas.', 'erro');
            return;
        }
        montandoBrick = true;
        brickPronto = false;
        $('brickPagamento').classList.add('carregando');
        clearTimeout(vigiaBrick);
        vigiaBrick = setTimeout(function () {
            if (!brickPronto) {
                falhaDoBrick();
            }
        }, 20000);
        carregarSdk()
            .then(function () {
                // O saldo Mercado Pago no Brick exige uma "preferência", criada pelo servidor só agora
                // (quando a pessoa vai pagar). Se falhar, o Brick segue sem o saldo.
                return S.criarPreferencia(token).then(
                    function (r) {
                        return r.mp_preference_id || null;
                    },
                    function () {
                        return null;
                    }
                );
            })
            .then(function (preferencia) {
                var mp = new window.MercadoPago(g.mp_public_key, { locale: 'pt-BR' });
                var metodos = { creditCard: 'all', debitCard: 'all', bankTransfer: 'all', maxInstallments: 1 };
                var inicial = { amount: Number(g.preco) };
                if (preferencia) {
                    metodos.mercadoPago = 'all';
                    inicial.preferenceId = preferencia;
                }
                return mp.bricks().create('payment', 'brickPagamento', {
                    initialization: inicial,
                    customization: {
                        paymentMethods: metodos,
                        visual: {
                            style: {
                                theme: 'default',
                                customVariables: {
                                    baseColor: '#8e1b3a',
                                    baseColorFirstVariant: '#6b1029',
                                    baseColorSecondVariant: '#f6bfcb',
                                    borderRadiusLarge: '18px',
                                    borderRadiusMedium: '14px'
                                }
                            }
                        }
                    },
                    callbacks: {
                        onReady: function () {
                            brickPronto = true;
                            clearTimeout(vigiaBrick);
                            $('brickPagamento').classList.remove('carregando');
                            $('pagSeguro').hidden = false;
                        },
                        onSubmit: function (dados) {
                            mensagemPagamento('Enviando o pagamento…', '');
                            return S.criarPagamento(token, dados.formData).then(tratarPagamento, function (erro) {
                                if (erro.status === 503) {
                                    setTimeout(pagamentoIndisponivel, 0);
                                } else {
                                    mensagemPagamento('Não deu para concluir o pagamento: ' + erro.message, 'erro');
                                }
                                throw erro;
                            });
                        },
                        onError: function (erro) {
                            // Erros do Brick vêm em inglês e técnicos: mostra uma frase simples.
                            if (!brickPronto || (erro && erro.type === 'critical')) {
                                falhaDoBrick();
                                return;
                            }
                            mensagemPagamento('O Mercado Pago não aceitou algum dado. Confira o que foi preenchido e tente de novo.', 'erro');
                        }
                    }
                });
            })
            .then(function (controle) {
                brick = controle;
            })
            .catch(function (erro) {
                if (/Mercado Pago/.test(erro.message)) {
                    clearTimeout(vigiaBrick);
                    $('brickPagamento').classList.remove('carregando');
                    mensagemPagamento(erro.message, 'erro');
                } else {
                    falhaDoBrick();
                }
            })
            .then(function () {
                montandoBrick = false;
            });
    }

    function falhaDoBrick() {
        clearTimeout(vigiaBrick);
        $('brickPagamento').classList.remove('carregando');
        $('pagSeguro').hidden = true;
        mensagemPagamento('Não consegui abrir o formulário do Mercado Pago agora. Recarregue a página ou tente mais tarde; se continuar, fale com a Orquestra Sistemas.', 'erro');
    }

    function desmontarBrick() {
        clearTimeout(vigiaBrick);
        if (brick) {
            try {
                brick.unmount();
            } catch (e) {
                /* já desmontado */
            }
            brick = null;
        }
    }

    var MOTIVOS_RECUSA = {
        cc_rejected_insufficient_amount: 'saldo ou limite insuficiente.',
        cc_rejected_bad_filled_security_code: 'o código de segurança (CVV) está incorreto.',
        cc_rejected_bad_filled_date: 'a data de validade está incorreta.',
        cc_rejected_bad_filled_card_number: 'o número do cartão está incorreto.',
        cc_rejected_bad_filled_other: 'algum dado do cartão está incorreto.',
        cc_rejected_call_for_authorize: 'o banco pediu autorização. Ligue para o banco do cartão e tente de novo.',
        cc_rejected_card_disabled: 'o cartão está desativado. Ligue para o banco ou use outro cartão.',
        cc_rejected_duplicated_payment: 'já existe um pagamento igual a este.',
        cc_rejected_high_risk: 'recusado pela análise de segurança. Tente Pix ou outro cartão.',
        cc_rejected_max_attempts: 'muitas tentativas com este cartão. Use outro cartão ou Pix.',
        cc_rejected_blacklist: 'o cartão não pôde ser usado. Tente outro cartão ou Pix.'
    };

    // Resposta de POST /api/gestao/pagamento.
    function tratarPagamento(r) {
        var situacao = r.situacao || '';
        if (situacao === 'approved') {
            mensagemPagamento('✓ Pagamento aprovado! Atualizando os prazos…', 'ok');
            desmontarBrick();
            return carregar();
        }
        if (r.pix && /pending|in_process/.test(situacao)) {
            mensagemPagamento('');
            desmontarBrick();
            mostrarPix(r.pix);
            iniciarConsulta();
            return;
        }
        if (/pending|in_process|authorized/.test(situacao)) {
            mensagemPagamento('O pagamento está em análise pelo Mercado Pago. Esta página confirma sozinha quando for aprovado.', '');
            desmontarBrick();
            $('pagFormulario').hidden = true;
            iniciarConsulta();
            return;
        }
        // Recusado ou cancelado: mostra o motivo e deixa tentar de novo com o formulário limpo.
        var motivo = MOTIVOS_RECUSA[r.detalhe] || (r.detalhe ? 'motivo informado: ' + r.detalhe + '.' : 'tente de novo ou use outro meio de pagamento.');
        mensagemPagamento('O pagamento não foi aprovado — ' + motivo, 'erro');
        desmontarBrick();
        if (gestao && gestao.modo_pagamento !== 'simulado') {
            setTimeout(montarBrick, 300);
        }
    }

    function mostrarPix(pix) {
        $('pagFormulario').hidden = true;
        $('pagPix').hidden = false;
        if (pix.qr_code_base64) {
            $('pixQr').src = /^data:/.test(pix.qr_code_base64) ? pix.qr_code_base64 : 'data:image/png;base64,' + pix.qr_code_base64;
            $('pixQr').hidden = false;
        } else {
            $('pixQr').hidden = true;
        }
        $('pixCopiaCola').value = pix.qr_code || '';
    }

    // Depois da volta do Mercado Pago: consulta até aprovar ou até ~2 minutos.
    function iniciarConfirmacaoRetorno() {
        confirmandoRetorno = false;
        if (gestao.pago) {
            return;
        }
        inicioConfirmacao = Date.now();
        desmontarBrick();
        $('pagFormulario').hidden = true;
        mensagemPagamento('Confirmando o pagamento com o Mercado Pago… Esta página atualiza sozinha.', '');
        iniciarConsulta();
    }

    function iniciarConsulta() {
        if (consulta) {
            return;
        }
        consulta = setInterval(consultarPagamento, INTERVALO_CONSULTA);
    }

    function pararConsulta() {
        clearInterval(consulta);
        consulta = null;
    }

    function consultarPagamento() {
        if (inicioConfirmacao && Date.now() - inicioConfirmacao > LIMITE_CONFIRMACAO) {
            inicioConfirmacao = 0;
            pararConsulta();
            $('pagFormulario').hidden = false;
            mensagemPagamento(
                'Ainda não recebemos a confirmação do Mercado Pago. Se você concluiu o pagamento, ela pode levar alguns minutos: ' +
                    'recarregue esta página daqui a pouco. Se não concluiu, pode pagar de novo abaixo.',
                ''
            );
            if (gestao && gestao.modo_pagamento !== 'simulado') {
                montarBrick();
            }
            return;
        }
        S.situacaoPagamento(token, !!inicioConfirmacao)
            .then(function (r) {
                if (r.pago) {
                    pararConsulta();
                    inicioConfirmacao = 0;
                    mensagemPagamento('✓ Pagamento confirmado! Atualizando os prazos…', 'ok');
                    return carregar();
                }
                if (/rejected|cancelled|refunded|charged_back|expired/.test(r.situacao || '')) {
                    pararConsulta();
                    $('pagPix').hidden = true;
                    $('pagFormulario').hidden = false;
                    mensagemPagamento('O pagamento não foi concluído (' + (r.situacao === 'cancelled' || r.situacao === 'expired' ? 'o Pix expirou ou foi cancelado' : 'recusado') + '). Você pode tentar de novo.', 'erro');
                    if (gestao && gestao.modo_pagamento !== 'simulado') {
                        montarBrick();
                    }
                }
            })
            .catch(function (erro) {
                if (erro.status === 503) {
                    pagamentoIndisponivel();
                }
                /* outros erros (sem internet por um instante): tenta de novo na próxima volta */
            });
    }

    // ---------- início ----------

    function ligar() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-flores]'), function (img) {
            img.src = window.Arte.cantoDataURL;
        });
        $('btnTentarDeNovo').addEventListener('click', carregar);
        $('btnTrocarLink').addEventListener('click', trocarLink);
        $('btnCopiarNovoLink').addEventListener('click', function () {
            copiar($('novoLinkTexto').textContent, $('btnCopiarNovoLink'), 'Copiar o novo link');
        });
        $('btnCopiarVerificar').addEventListener('click', function () {
            if (gestao) {
                copiar(S.linkVerificacao(gestao.compromisso), $('btnCopiarVerificar'), 'Copiar link de verificação');
            }
        });
        $('btnBaixarPacote').addEventListener('click', function () {
            var botao = $('btnBaixarPacote');
            if (!gestao) {
                return;
            }
            botao.disabled = true;
            S.publico(gestao.compromisso)
                .then(function (r) {
                    var blob = new Blob([JSON.stringify(r.pacote, null, 2)], { type: 'application/json' });
                    var url = URL.createObjectURL(blob);
                    var link = el('a');
                    link.href = url;
                    link.download = 'auditoria-sorteio-' + JSON.parse(r.pacote.manifesto_canonico).id_sorteio.slice(0, 8) + '.json';
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                    setTimeout(function () {
                        URL.revokeObjectURL(url);
                    }, 60000);
                })
                .catch(function (erro) {
                    window.alert('Não consegui baixar o pacote agora: ' + erro.message);
                })
                .then(function () {
                    botao.disabled = false;
                });
        });
        $('btnCopiarPix').addEventListener('click', function () {
            copiar($('pixCopiaCola').value, $('btnCopiarPix'), 'Copiar código Pix');
        });
        $('btnPagarTeste').addEventListener('click', function () {
            var botao = $('btnPagarTeste');
            botao.disabled = true;
            botao.textContent = 'Processando…';
            S.criarPagamento(token, { payment_method_id: 'simulado', simulado: true })
                .then(tratarPagamento, function (erro) {
                    if (erro.status === 503) {
                        pagamentoIndisponivel();
                    } else {
                        mensagemPagamento('Não deu para concluir o pagamento de teste: ' + erro.message, 'erro');
                    }
                })
                .then(function () {
                    botao.disabled = false;
                    botao.textContent = 'Pagar (modo de teste — sem cobrança)';
                });
        });
        window.addEventListener('hashchange', function () {
            pararConsulta();
            desmontarBrick();
            gestao = null;
            mensagemPagamento('');
            carregar();
        });
        relogioPrazos = setInterval(desenharPrazos, 60000);
        confirmandoRetorno = tratarRetorno();
        carregar();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', ligar);
    } else {
        ligar();
    }
})();
