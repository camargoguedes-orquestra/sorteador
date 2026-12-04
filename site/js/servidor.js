/*
 * servidor.js — conversa com a API do Sorteador (/api), seguindo docs/CONTRATO-API.md.
 *
 * Só é usado no sorteio auditável (registro do compromisso, eventos e vídeos), na página de
 * verificação (pacote público) e na página de gestão. O sorteio comum não envia nada.
 *
 * Todas as funções devolvem Promise. Em caso de erro, a Promise é rejeitada com um Error cuja
 * mensagem já está em português claro, com os campos extras:
 *   erro.status     — código HTTP (0 quando não houve resposta: sem internet, servidor fora do ar, tempo esgotado)
 *   erro.temporario — true quando vale a pena tentar de novo mais tarde
 */
(function () {
    'use strict';

    var ENDERECO_PADRAO = 'https://sorteador.orquestrasistemas.com.br';
    var TEMPO_PADRAO = 15000; // ms para respostas JSON
    var TEMPO_VIDEO = 10 * 60000; // ms para o envio de um vídeo

    // Mesma origem quando a página vem de um servidor; aberta direto do disco, usa o endereço oficial.
    function origem() {
        if (/^https?:$/.test(location.protocol)) {
            return location.origin;
        }
        return ENDERECO_PADRAO;
    }

    // Pasta onde estão as páginas (index.html, verificar.html, gestao.html).
    function baseDoSite() {
        if (/^https?:$/.test(location.protocol)) {
            return location.origin + location.pathname.replace(/[^/]*$/, '');
        }
        return ENDERECO_PADRAO + '/';
    }

    function urlApi(caminho) {
        return origem() + '/api' + caminho;
    }

    function novoErro(mensagem, status, temporario) {
        var erro = new Error(mensagem);
        erro.status = status || 0;
        erro.temporario = !!temporario;
        return erro;
    }

    // Traduz uma resposta HTTP sem sucesso numa mensagem amigável.
    function erroDaResposta(status, dados) {
        var doServidor = dados && typeof dados.erro === 'string' ? dados.erro : '';
        if (status === 404 && !doServidor) {
            return novoErro('Não encontrado no servidor do Sorteador.', status, false);
        }
        if (status === 408 || status === 429) {
            return novoErro(doServidor || 'O servidor está ocupado agora. Tentando de novo em instantes.', status, true);
        }
        if (status >= 500) {
            return novoErro(doServidor || 'O servidor do Sorteador está com problema agora (código ' + status + '). Tente de novo em instantes.', status, true);
        }
        return novoErro(doServidor || 'O servidor recusou o pedido (código ' + status + ').', status, false);
    }

    function erroDeRede(estourou) {
        if (estourou) {
            return novoErro('O servidor do Sorteador demorou demais para responder.', 0, true);
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return novoErro('Sem internet neste aparelho.', 0, true);
        }
        return novoErro('Sem conexão com o servidor do Sorteador.', 0, true);
    }

    /*
     * Pedido JSON genérico.
     * opcoes: { corpo (objeto, vai como JSON), token (Bearer), tempo (ms) }
     * Resolve com o objeto da resposta (com ok = true) e o campo extra status_http.
     */
    function pedir(metodo, caminho, opcoes) {
        opcoes = opcoes || {};
        var controle = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var estourou = false;
        var relogio = setTimeout(function () {
            estourou = true;
            if (controle) {
                controle.abort();
            }
        }, opcoes.tempo || TEMPO_PADRAO);
        var cabecalhos = { Accept: 'application/json' };
        if (opcoes.corpo !== undefined) {
            cabecalhos['Content-Type'] = 'application/json';
        }
        if (opcoes.token) {
            cabecalhos.Authorization = 'Bearer ' + opcoes.token;
        }
        return fetch(urlApi(caminho), {
            method: metodo,
            headers: cabecalhos,
            body: opcoes.corpo !== undefined ? JSON.stringify(opcoes.corpo) : undefined,
            cache: 'no-store',
            signal: controle ? controle.signal : undefined
        })
            .then(
                function (resposta) {
                    return resposta.text().then(function (texto) {
                        var dados = null;
                        try {
                            dados = texto ? JSON.parse(texto) : null;
                        } catch (e) {
                            dados = null;
                        }
                        if (!resposta.ok || !dados || dados.ok === false) {
                            if (resposta.ok) {
                                throw novoErro((dados && dados.erro) || 'Resposta inesperada do servidor do Sorteador.', resposta.status, !dados);
                            }
                            throw erroDaResposta(resposta.status, dados);
                        }
                        dados.status_http = resposta.status;
                        return dados;
                    });
                },
                function () {
                    throw erroDeRede(estourou);
                }
            )
            .then(
                function (dados) {
                    clearTimeout(relogio);
                    return dados;
                },
                function (erro) {
                    clearTimeout(relogio);
                    throw erro;
                }
            );
    }

    // ---------- token de gestão ----------

    // 32 bytes aleatórios em hexadecimal (64 caracteres). Fica só no navegador e no link.
    function gerarToken() {
        var bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        return Array.prototype.map
            .call(bytes, function (b) {
                return (b < 16 ? '0' : '') + b.toString(16);
            })
            .join('');
    }

    // O servidor guarda só o SHA-256 do token (do texto hexadecimal).
    function hashDoToken(token) {
        if (window.Auditoria) {
            return window.Auditoria.sha256Hex(token);
        }
        // Página de gestão (não carrega auditoria.js)
        return crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)).then(function (resumo) {
            return Array.prototype.map
                .call(new Uint8Array(resumo), function (b) {
                    return (b < 16 ? '0' : '') + b.toString(16);
                })
                .join('');
        });
    }

    function linkGestao(token) {
        return baseDoSite() + 'gestao.html#t=' + token;
    }

    function linkVerificacao(compromisso) {
        return baseDoSite() + 'verificar.html#c=' + compromisso;
    }

    // Página pública para acompanhar o sorteio ao vivo (só leitura).
    function linkAcompanhar(compromisso) {
        return baseDoSite() + 'acompanhar.html#c=' + compromisso;
    }

    // Vídeo guardado no servidor: para assistir na página (inline) ou baixar (baixar = true).
    function urlVideoPublico(compromisso, sha256, baixar) {
        return urlApi('/publico/' + encodeURIComponent(compromisso) + '/videos/' + encodeURIComponent(sha256)) + (baixar ? '?baixar=1' : '');
    }

    /*
     * GET /api/publico/:compromisso com If-None-Match: para a página "ao vivo" perguntar de novo
     * a cada poucos segundos sem baixar tudo quando nada mudou.
     * Resolve com { naoMudou: true } (304) ou { dados, etag }.
     */
    function publicoAoVivo(compromisso, etag, espectador) {
        var controle = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var estourou = false;
        var relogio = setTimeout(function () {
            estourou = true;
            if (controle) {
                controle.abort();
            }
        }, TEMPO_PADRAO);
        var cabecalhos = { Accept: 'application/json' };
        if (etag) {
            cabecalhos['If-None-Match'] = etag;
        }
        // "espectador": id aleatório desta página, só para contar quantas pessoas estão assistindo.
        var consulta = espectador ? '?espectador=' + encodeURIComponent(espectador) : '';
        return fetch(urlApi('/publico/' + encodeURIComponent(compromisso)) + consulta, {
            method: 'GET',
            headers: cabecalhos,
            cache: 'no-store',
            signal: controle ? controle.signal : undefined
        })
            .then(
                function (resposta) {
                    if (resposta.status === 304) {
                        return { naoMudou: true };
                    }
                    return resposta.text().then(function (texto) {
                        var dados = null;
                        try {
                            dados = texto ? JSON.parse(texto) : null;
                        } catch (e) {
                            dados = null;
                        }
                        if (!resposta.ok || !dados || dados.ok === false) {
                            throw erroDaResposta(resposta.status, dados);
                        }
                        return { dados: dados, etag: resposta.headers.get('ETag') };
                    });
                },
                function () {
                    throw erroDeRede(estourou);
                }
            )
            .finally(function () {
                clearTimeout(relogio);
            });
    }

    // ---------- rotas ----------

    function enc(texto) {
        return encodeURIComponent(texto);
    }

    /*
     * Envia um vídeo com XMLHttpRequest (o fetch não informa o progresso do envio).
     * aoProgresso(fração de 0 a 1) é chamado durante o envio.
     */
    function enviarVideo(compromisso, token, sha256, blob, nomeArquivo, aoProgresso) {
        return new Promise(function (resolver, rejeitar) {
            var xhr = new XMLHttpRequest();
            xhr.open('PUT', urlApi('/sorteios/' + enc(compromisso) + '/videos/' + enc(sha256)));
            xhr.timeout = TEMPO_VIDEO;
            xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            xhr.setRequestHeader('Content-Type', /webm/i.test(blob.type || nomeArquivo) ? 'video/webm' : 'video/mp4');
            // Cabeçalhos HTTP só aceitam ASCII: o nome vai codificado se tiver acento.
            xhr.setRequestHeader('X-Arquivo', /^[\x20-\x7e]*$/.test(nomeArquivo) ? nomeArquivo : enc(nomeArquivo));
            if (xhr.upload && aoProgresso) {
                xhr.upload.onprogress = function (ev) {
                    if (ev.lengthComputable && ev.total) {
                        aoProgresso(ev.loaded / ev.total);
                    }
                };
            }
            xhr.onload = function () {
                var dados = null;
                try {
                    dados = JSON.parse(xhr.responseText);
                } catch (e) {
                    dados = null;
                }
                if (xhr.status >= 200 && xhr.status < 300 && dados && dados.ok !== false) {
                    resolver(dados);
                } else if (xhr.status === 413) {
                    rejeitar(novoErro((dados && dados.erro) || 'O vídeo é grande demais para guardar no servidor.', 413, false));
                } else {
                    rejeitar(erroDaResposta(xhr.status, dados));
                }
            };
            xhr.onerror = function () {
                rejeitar(erroDeRede(false));
            };
            xhr.ontimeout = function () {
                rejeitar(erroDeRede(true));
            };
            xhr.send(blob);
        });
    }

    window.Servidor = {
        ENDERECO_PADRAO: ENDERECO_PADRAO,
        origem: origem,
        baseDoSite: baseDoSite,
        gerarToken: gerarToken,
        hashDoToken: hashDoToken,
        linkGestao: linkGestao,
        linkVerificacao: linkVerificacao,
        linkAcompanhar: linkAcompanhar,
        urlVideoPublico: urlVideoPublico,
        publicoAoVivo: publicoAoVivo,

        // GET /api/saude
        saude: function () {
            return pedir('GET', '/saude', { tempo: 8000 });
        },
        // GET /api/config — preço e prazos
        config: function () {
            return pedir('GET', '/config', { tempo: 8000 });
        },
        // POST /api/sorteios — corpo: { pacote, token_gestao_sha256, email?, guardar_videos, link_gestao? }
        registrar: function (corpo) {
            return pedir('POST', '/sorteios', { corpo: corpo });
        },
        // PUT /api/sorteios/:compromisso — atualiza o pacote (só acrescenta eventos / beacon)
        atualizarPacote: function (compromisso, token, pacote) {
            return pedir('PUT', '/sorteios/' + enc(compromisso), { corpo: { pacote: pacote }, token: token, tempo: 30000 });
        },
        // PUT /api/sorteios/:compromisso/videos/:sha256
        enviarVideo: enviarVideo,
        // GET /api/publico/:compromisso
        publico: function (compromisso) {
            return pedir('GET', '/publico/' + enc(compromisso));
        },
        // GET /api/publico/:compromisso/espectadores — quantas pessoas estão acompanhando ao vivo
        espectadores: function (compromisso) {
            return pedir('GET', '/publico/' + enc(compromisso) + '/espectadores', { tempo: 8000 });
        },
        // GET /api/gestao
        gestao: function (token) {
            return pedir('GET', '/gestao', { token: token });
        },
        /*
         * POST /api/gestao/videos/:sha256/ticket — pede um endereço de download temporário (5 min).
         * O token vai só no cabeçalho; nunca em endereço. Resolve com a URL absoluta.
         */
        ticketVideo: function (sha256, token) {
            return pedir('POST', '/gestao/videos/' + enc(sha256) + '/ticket', { token: token }).then(function (r) {
                if (!r.url) {
                    throw novoErro('O servidor não devolveu o endereço do vídeo.', 0, true);
                }
                return /^https?:\/\//.test(r.url) ? r.url : origem() + (r.url.charAt(0) === '/' ? '' : '/') + r.url;
            });
        },
        // POST /api/gestao/token — troca o link de gestão (o antigo deixa de valer)
        trocarToken: function (token, novoTokenSha256) {
            return pedir('POST', '/gestao/token', { corpo: { novo_token_sha256: novoTokenSha256 }, token: token });
        },
        // POST /api/gestao/pagamento — corpo: formData do Payment Brick
        criarPagamento: function (token, formData) {
            return pedir('POST', '/gestao/pagamento', { corpo: formData || {}, token: token, tempo: 45000 });
        },
        // POST /api/gestao/preferencia — preferência para pagar com saldo (criada só ao montar o Brick)
        criarPreferencia: function (token) {
            return pedir('POST', '/gestao/preferencia', { token: token });
        },
        // GET /api/gestao/pagamento — "retorno" = voltou do Mercado Pago (o servidor busca o pagamento)
        situacaoPagamento: function (token, retorno) {
            return pedir('GET', '/gestao/pagamento' + (retorno ? '?retorno=1' : ''), { token: token });
        }
    };
})();
