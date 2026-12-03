/*
 * verificar.js — página pública de conferência do sorteio auditável.
 *
 * 1. Se veio pelo QR Code (#c=<compromisso>&r=<rodada>): mostra o compromisso, busca a rodada no
 *    drand e confere a assinatura — já dá para ver que o número público existe e é autêntico.
 * 2. Com o pacote de auditoria (.json): refaz todas as verificações (Auditoria.verificarPacote).
 * 3. Com os vídeos: calcula o SHA-256 de cada arquivo e compara com o registro.
 * 4. Se o sorteio foi registrado no servidor do Sorteador (#c=<compromisso>), o pacote é buscado
 *    sozinho (GET /api/publico/:compromisso) e conferido aqui mesmo, sem precisar do arquivo .json.
 *    O servidor informa quando recebeu o compromisso; esse horário vira mais um item da conferência.
 * As contas rodam no navegador de quem confere; os vídeos carregados não são enviados a lugar nenhum.
 */
(function () {
    'use strict';

    var A = window.Auditoria;
    var $ = function (id) {
        return document.getElementById(id);
    };
    var doQr = null; // { hash, rodada } lidos do endereço (a rodada pode faltar)
    var pacote = null;
    var videos = []; // [{ nome, sha256 }]
    var doServidor = null; // resposta de GET /api/publico/:compromisso
    var nomes = { pacote: '', videos: '' };
    var rodadaConferida = null;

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

    function horarioLocal(ms) {
        return new Date(ms).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
    }

    // Classe de cor de cada situação.
    function classeDa(situacao) {
        return {
            'VÁLIDO': 'ok',
            'INVÁLIDO': 'erro',
            'CONFERIR': 'conferir',
            'PENDENTE': 'pendente'
        }[situacao] || 'pendente';
    }

    function itemNaLista(lista, situacao, titulo, detalhe) {
        var li = el('li', 'ver-item ' + classeDa(situacao));
        li.appendChild(el('span', 'ver-situacao', situacao));
        var corpo = el('div', 'ver-corpo');
        corpo.appendChild(el('div', 'ver-titulo', titulo));
        if (detalhe) {
            corpo.appendChild(el('div', 'ver-detalhe', detalhe));
        }
        li.appendChild(corpo);
        lista.appendChild(li);
    }

    // ---------- passo 1: dados do QR Code ----------

    function lerEndereco() {
        var partes = {};
        location.hash
            .replace(/^#/, '')
            .split('&')
            .forEach(function (par) {
                var kv = par.split('=');
                if (kv[0]) {
                    partes[kv[0]] = decodeURIComponent(kv[1] || '');
                }
            });
        if (/^[0-9a-f]{64}$/.test(partes.c || '')) {
            return { hash: partes.c, rodada: /^\d+$/.test(partes.r || '') ? Number(partes.r) : null };
        }
        return null;
    }

    function mostrarQr() {
        doQr = lerEndereco();
        if (!doQr) {
            return;
        }
        $('cartaoQr').hidden = false;
        $('qrHash').textContent = doQr.hash;
        rodadaConferida = null;
        if (doQr.rodada) {
            conferirDrand(doQr.rodada);
        } else {
            $('qrRodada').textContent = 'Procurando no servidor do Sorteador…';
            limpar($('qrItens'));
        }
        buscarNoServidor(doQr.hash);
    }

    // Item da conferência que vem do registro do servidor (ou null se o servidor não tem este sorteio).
    function itemDoServidor(hash) {
        if (!doServidor || doServidor.pacote.compromisso_sha256 !== hash || !doServidor.registrado_em_utc) {
            return null;
        }
        var manifesto = JSON.parse(doServidor.pacote.manifesto_canonico);
        var rodadaMs = A.horarioDaRodada(manifesto.drand.rodada);
        var registradoMs = Date.parse(doServidor.registrado_em_utc);
        if (doServidor.registrado_antes_da_rodada) {
            return {
                situacao: 'VÁLIDO',
                titulo: 'Compromisso registrado no servidor antes da rodada',
                detalhe:
                    'O servidor do Sorteador recebeu este compromisso em ' + horarioLocal(registradoMs) + ', ' + antecedencia(rodadaMs - registradoMs) +
                    ' antes de o número público sair (' + horarioLocal(rodadaMs) + '). O horário é do relógio do servidor do Sorteador, não do organizador. ' +
                    'A mensagem publicada no grupo continua sendo uma conferência extra.'
            };
        }
        return {
            situacao: 'CONFERIR',
            titulo: 'Compromisso registrado no servidor depois da rodada',
            detalhe:
                'O servidor do Sorteador só recebeu este compromisso em ' + horarioLocal(registradoMs) + ', depois de o número público sair (' + horarioLocal(rodadaMs) +
                ') — por exemplo, se faltou internet na hora. Para este sorteio, a prova de que o compromisso veio antes é a mensagem publicada no grupo.'
        };
    }

    function antecedencia(ms) {
        var s = Math.max(0, Math.round(ms / 1000));
        if (s < 120) {
            return s + ' segundos';
        }
        var min = Math.round(s / 60);
        if (min < 120) {
            return min + ' minutos';
        }
        var h = Math.round(min / 60);
        if (h < 48) {
            return h + ' horas';
        }
        return Math.round(h / 24) + ' dias';
    }

    function tamanhoTexto(bytes) {
        if (bytes >= 1024 * 1024) {
            return (bytes / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB';
        }
        return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }

    // ---------- servidor do Sorteador ----------

    function situacaoServidor(texto, classe) {
        var no = $('servidorSituacao');
        no.hidden = !texto;
        no.textContent = texto || '';
        no.className = 'ver-servidor ' + (classe || '');
    }

    function buscarNoServidor(hash) {
        if (!window.Servidor) {
            return;
        }
        situacaoServidor('☁ Procurando este sorteio no servidor do Sorteador…', 'pendente');
        window.Servidor.publico(hash)
            .then(function (r) {
                if (!r.pacote || r.pacote.compromisso_sha256 !== hash) {
                    throw new Error('o servidor devolveu um pacote de outro sorteio');
                }
                if (!doQr || doQr.hash !== hash) {
                    return; // o endereço mudou enquanto buscava
                }
                doServidor = r;
                pacote = r.pacote;
                nomes.pacote = 'Pacote: buscado no servidor do Sorteador';
                mostrarNomes();
                situacaoServidor('☁ Sorteio encontrado no servidor do Sorteador e conferido abaixo, aqui no seu navegador. Se preferir, carregue também o seu próprio arquivo .json.', 'ok');
                if (!doQr.rodada) {
                    try {
                        conferirDrand(JSON.parse(r.pacote.manifesto_canonico).drand.rodada);
                    } catch (e) {
                        /* o pacote inválido aparece na conferência abaixo */
                    }
                } else {
                    acrescentarItemServidorQr();
                }
                desenharVideosServidor();
                verificar();
            })
            .catch(function (erro) {
                if (erro.status === 404) {
                    situacaoServidor('Este sorteio não está no servidor do Sorteador (ele pode ter sido feito sem internet ou o prazo de guarda venceu). Carregue o pacote de auditoria (.json) que o organizador compartilhou.', 'pendente');
                } else {
                    situacaoServidor('Não consegui consultar o servidor do Sorteador agora (' + erro.message + '). Carregue o pacote de auditoria (.json) para conferir.', 'pendente');
                }
                if (doQr && !doQr.rodada) {
                    $('qrRodada').textContent = 'Carregue o pacote de auditoria para ver a rodada.';
                }
            });
    }

    // Lista os vídeos guardados no servidor e marca os que conferem com o registro e com os arquivos carregados.
    function desenharVideosServidor() {
        var area = $('videosServidor');
        limpar(area);
        if (!doServidor || !pacote || doServidor.pacote.compromisso_sha256 !== pacote.compromisso_sha256) {
            area.hidden = true;
            return;
        }
        area.hidden = false;
        area.appendChild(el('h3', '', 'Vídeos guardados no servidor'));
        var lista = doServidor.videos || [];
        if (!lista.length) {
            area.appendChild(el('p', 'dica', 'Nenhum vídeo guardado no servidor para este sorteio (o organizador não escolheu guardar, ou o prazo de guarda venceu).'));
            return;
        }
        var registrados = {};
        (pacote.eventos || []).forEach(function (ev) {
            if (ev.tipo === 'video' && ev.dados && ev.dados.sha256) {
                registrados[ev.dados.sha256] = true;
            }
        });
        var carregados = {};
        videos.forEach(function (v) {
            carregados[v.sha256] = v.nome;
        });
        var tabela = el('table', 'ver-tabela ver-videos');
        var cab = el('tr');
        ['Arquivo', 'Tamanho', 'SHA-256', 'Situação'].forEach(function (t) {
            cab.appendChild(el('th', '', t));
        });
        tabela.appendChild(cab);
        lista.forEach(function (v) {
            var tr = el('tr');
            tr.appendChild(el('td', 'ver-arquivo-nome', v.arquivo));
            tr.appendChild(el('td', '', tamanhoTexto(v.bytes)));
            tr.appendChild(el('td', 'ver-sha', v.sha256));
            var sit = el('td');
            sit.appendChild(el('span', 'ver-selo ' + (registrados[v.sha256] ? 'ok' : 'erro'), registrados[v.sha256] ? '✓ registrado no sorteio' : '✗ fora do registro'));
            if (carregados[v.sha256]) {
                sit.appendChild(el('span', 'ver-selo ok', '✓ igual ao seu arquivo'));
            }
            tr.appendChild(sit);
            tabela.appendChild(tr);
        });
        area.appendChild(el('div', 'ver-rolagem')).appendChild(tabela);
        area.appendChild(
            el(
                'p',
                'dica',
                videos.length
                    ? 'Os vídeos que você carregou aparecem marcados como “igual ao seu arquivo” quando o código (SHA-256) é idêntico.'
                    : 'Para comparar, carregue em “Vídeos (opcional)” os vídeos que você recebeu: os idênticos aparecem marcados aqui e na conferência acima.'
            )
        );
    }

    function acrescentarItemServidorQr() {
        var item = doQr && itemDoServidor(doQr.hash);
        var lista = $('qrItens');
        if (item && !lista.querySelector('[data-servidor]')) {
            itemNaLista(lista, item.situacao, item.titulo, item.detalhe);
            lista.lastChild.setAttribute('data-servidor', '');
        }
    }

    // Busca a rodada no drand e confere a assinatura (cartão do QR Code).
    function conferirDrand(rodada) {
        if (rodadaConferida === rodada) {
            return;
        }
        rodadaConferida = rodada;
        $('qrRodada').textContent = 'drand quicknet, rodada ' + rodada + ' — sorteado em ' + horarioLocal(A.horarioDaRodada(rodada));
        var lista = $('qrItens');
        limpar(lista);
        itemNaLista(lista, 'PENDENTE', 'Buscando o número público no drand…');
        A.buscarBeacon(rodada)
            .then(function (beacon) {
                limpar(lista);
                if (!beacon) {
                    itemNaLista(lista, 'PENDENTE', 'O número público desta rodada ainda não saiu', 'Ele sai em ' + horarioLocal(A.horarioDaRodada(rodada)) + '.');
                    return;
                }
                return A.verificarBeacon(beacon, rodada).then(function (v) {
                    itemNaLista(
                        lista,
                        v.ok ? 'VÁLIDO' : 'INVÁLIDO',
                        'Número público autêntico, assinado pela rede drand',
                        'Valor: ' + beacon.randomness + ' · ' +
                            v.itens
                                .map(function (i) {
                                    return (i.ok ? '✓ ' : '✗ ') + i.titulo;
                                })
                                .join(' · ')
                    );
                    acrescentarItemServidorQr();
                    itemNaLista(lista, 'CONFERIR', (itemDoServidor(doQr.hash) ? 'Conferência extra: compromisso publicado antes de ' : 'Compromisso publicado antes de ') + horarioLocal(A.horarioDaRodada(rodada)), 'Procure no grupo a mensagem com o código ' + doQr.hash.slice(0, 16) + '… e confira o horário dela.');
                });
            })
            .catch(function (erro) {
                limpar(lista);
                itemNaLista(lista, 'PENDENTE', 'Sem acesso ao drand agora', erro.message);
            });
    }

    // ---------- passo 2: pacote completo ----------

    function verificar() {
        if (!pacote) {
            return;
        }
        $('resultadoVerificacao').hidden = false;
        $('veredito').className = 'ver-veredito pendente';
        $('veredito').textContent = 'Conferindo…';
        A.verificarPacote(pacote, { buscar: window.fetch.bind(window), videos: videos })
            .then(function (r) {
                var lista = $('itensVerificacao');
                limpar(lista);
                // Se veio pelo QR Code, o pacote tem de ser do mesmo sorteio do vídeo.
                if (doQr) {
                    var mesmo = pacote.compromisso_sha256 === doQr.hash;
                    r.itens.unshift({
                        titulo: 'O pacote é do mesmo sorteio do QR Code',
                        situacao: mesmo ? 'VÁLIDO' : 'INVÁLIDO',
                        detalhe: mesmo ? '' : 'O compromisso do pacote é diferente do compromisso do vídeo.'
                    });
                }
                // Registro do servidor: entra logo antes do item da publicação no grupo.
                var doReg = itemDoServidor(pacote.compromisso_sha256);
                var registradoAntes = !!(doReg && doReg.situacao === 'VÁLIDO');
                if (doReg) {
                    var pos = r.itens.length;
                    r.itens.forEach(function (i, k) {
                        if (i.titulo === 'Compromisso publicado antes da rodada') {
                            pos = k;
                            if (registradoAntes) {
                                i.titulo = 'Conferência extra: compromisso publicado no grupo antes da rodada';
                            }
                        }
                    });
                    r.itens.splice(pos, 0, doReg);
                }
                r.itens.forEach(function (i) {
                    itemNaLista(lista, i.situacao, i.titulo, i.detalhe);
                });
                var invalidos = r.itens.filter(function (i) {
                    return i.situacao === 'INVÁLIDO';
                }).length;
                var pendentes = r.itens.filter(function (i) {
                    return i.situacao === 'PENDENTE';
                }).length;
                var v = $('veredito');
                if (invalidos) {
                    v.className = 'ver-veredito erro';
                    v.textContent = '✗ ' + invalidos + ' ' + (invalidos === 1 ? 'verificação falhou' : 'verificações falharam') + '. Este pacote não confere.';
                } else if (pendentes) {
                    v.className = 'ver-veredito pendente';
                    v.textContent = 'Tudo o que deu para conferir está certo, mas há itens pendentes.';
                } else if (registradoAntes) {
                    v.className = 'ver-veredito ok';
                    v.textContent = '✓ Tudo confere, inclusive o registro do compromisso no servidor antes do número público. Conferir a mensagem no grupo é uma conferência extra.';
                } else {
                    v.className = 'ver-veredito ok';
                    v.textContent = '✓ As contas conferem. Falta só você conferir o item “CONFERIR” (publicação antes do horário).';
                }
                desenharResultados(r);
                desenharVideosServidor();
            })
            .catch(function (erro) {
                $('veredito').className = 'ver-veredito erro';
                $('veredito').textContent = 'Não consegui conferir este arquivo: ' + erro.message;
            });
    }

    function desenharResultados(r) {
        var area = $('tabelaResultados');
        limpar(area);
        var m = r.manifesto;
        if (!m) {
            return;
        }
        var faixas = m.numeros.faixas_participantes
            .map(function (f) {
                return window.Numeros.textoFaixa(f);
            })
            .join(', ');
        area.appendChild(el('p', 'dica', (m.textos.titulo || '') + (m.textos.grupo ? ' — ' + m.textos.grupo : '') + '. Participaram ' + m.numeros.total.toLocaleString('pt-BR') + ' números: ' + faixas + '.'));
        var tabela = el('table', 'ver-tabela');
        var cab = el('tr');
        ['Ordem', 'Prêmio', 'Número', 'Posição na sequência'].forEach(function (t) {
            cab.appendChild(el('th', '', t));
        });
        tabela.appendChild(cab);
        m.premios.forEach(function (p) {
            var res = (r.resultados || []).filter(function (x) {
                return x.ordem_sorteio === p.ordem_sorteio;
            })[0];
            var tr = el('tr');
            tr.appendChild(el('td', '', p.ordem_sorteio + 'º sorteado'));
            tr.appendChild(el('td', '', p.posicao + ' — ' + p.nome));
            tr.appendChild(el('td', 'ver-numero', res ? window.Numeros.formatar(res.numero, m.numeros.digitos) : '—'));
            tr.appendChild(el('td', '', res ? String(res.indice + 1) : 'ainda não sorteado'));
            tabela.appendChild(tr);
        });
        area.appendChild(tabela);
        $('textoSequencia').textContent = r.sequencia
            ? r.sequencia
                  .map(function (n, i) {
                      return i + 1 + 'º: ' + window.Numeros.formatar(n, m.numeros.digitos);
                  })
                  .join(' · ') + ' (os primeiros números vão para os prêmios; os seguintes são os suplentes, usados só quando um resultado é anulado).'
            : '—';
    }

    function lerArquivoTexto(arquivo) {
        return new Promise(function (resolver, rejeitar) {
            var leitor = new FileReader();
            leitor.onload = function () {
                resolver(leitor.result);
            };
            leitor.onerror = rejeitar;
            leitor.readAsText(arquivo);
        });
    }

    function mostrarNomes() {
        $('nomesArquivos').textContent = [nomes.pacote, nomes.videos].filter(Boolean).join(' · ');
    }

    function ligar() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-flores]'), function (img) {
            img.src = window.Arte.cantoDataURL;
        });
        $('arquivoPacote').addEventListener('change', function (evento) {
            var arquivo = evento.target.files[0];
            if (!arquivo) {
                return;
            }
            if (arquivo.size > 20 * 1024 * 1024) {
                window.alert('Este arquivo é grande demais para ser um pacote de auditoria.');
                return;
            }
            lerArquivoTexto(arquivo)
                .then(function (texto) {
                    pacote = JSON.parse(texto);
                    nomes.pacote = 'Pacote: ' + arquivo.name;
                    mostrarNomes();
                    verificar();
                })
                .catch(function () {
                    window.alert('Não consegui ler este arquivo. Ele precisa ser o pacote de auditoria (.json).');
                });
        });
        $('arquivosVideo').addEventListener('change', function (evento) {
            var arquivos = Array.prototype.slice.call(evento.target.files);
            nomes.videos = 'Calculando o código dos vídeos…';
            mostrarNomes();
            Promise.all(
                arquivos.map(function (arq) {
                    return arq.arrayBuffer().then(A.sha256Hex).then(function (hash) {
                        return { nome: arq.name, sha256: hash };
                    });
                })
            ).then(function (lista) {
                videos = lista;
                nomes.videos = 'Vídeos: ' + lista.map(function (v) {
                    return v.nome;
                }).join(', ');
                mostrarNomes();
                verificar();
            });
        });
        mostrarQr();
        window.addEventListener('hashchange', mostrarQr);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', ligar);
    } else {
        ligar();
    }
})();
