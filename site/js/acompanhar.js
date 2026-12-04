/*
 * acompanhar.js — página pública para acompanhar um sorteio auditável ao vivo (só leitura).
 *
 * Endereço: acompanhar.html#c=<compromisso>. A página pergunta ao servidor a cada poucos segundos
 * (GET /api/publico/:compromisso com ETag: quando nada mudou, a resposta é um 304 vazio) e mostra:
 *   - a situação (aguardando o número público, ao vivo, concluído), com contagem regressiva;
 *   - os prêmios na ordem do sorteio, com o número de cada um assim que é revelado;
 *   - os vídeos guardados no servidor (assistir aqui mesmo ou baixar);
 *   - os dados da auditoria e o atalho para a conferência completa (verificar.html).
 * Nada aqui altera o sorteio: a página só lê o pacote público.
 */
(function () {
    'use strict';

    var A = window.Auditoria;
    var N = window.Numeros;
    var S = window.Servidor;

    // Intervalos entre consultas: rápido enquanto o sorteio acontece, devagar depois de concluído.
    var INTERVALO_AO_VIVO = 4000;
    var INTERVALO_CONCLUIDO = 30000;
    var INTERVALO_ERRO_MAX = 60000;

    var $ = function (id) {
        return document.getElementById(id);
    };

    var hash = null; // compromisso lido do endereço
    var etag = null; // ETag da última resposta (para o 304)
    var dados = null; // última resposta do servidor
    var manifesto = null;
    var concluido = false;
    var faltamVideos = false; // há resultado cujo vídeo ainda está sendo enviado
    var falhas = 0;
    var relogio = null; // próxima consulta
    var linhas = {}; // ordem_sorteio -> elementos da linha do prêmio (atualizados no lugar)
    var jaMostrados = null; // ordens já com número na tela (null antes do primeiro desenho)
    // Id aleatório desta página aberta: só serve para o organizador ver quantas pessoas assistem.
    var espectador = (function () {
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.prototype.map.call(bytes, function (b) {
            return (b < 16 ? '0' : '') + b.toString(16);
        }).join('');
    })();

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

    function dois(v) {
        return (v < 10 ? '0' : '') + v;
    }

    function hora(ms) {
        var d = new Date(ms);
        return dois(d.getHours()) + ':' + dois(d.getMinutes()) + ':' + dois(d.getSeconds());
    }

    function dataHora(ms) {
        var d = new Date(ms);
        return dois(d.getDate()) + '/' + dois(d.getMonth() + 1) + '/' + d.getFullYear() + ' às ' + hora(ms);
    }

    function plural(n, um, varios) {
        return n === 1 ? um : varios;
    }

    // "1 min 05 s", "12 s"…
    function duracao(ms) {
        var s = Math.max(0, Math.ceil(ms / 1000));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var seg = s % 60;
        if (h) {
            return h + ' h ' + dois(m) + ' min';
        }
        if (m) {
            return m + ' min ' + dois(seg) + ' s';
        }
        return seg + ' s';
    }

    function tamanhoTexto(bytes) {
        return bytes >= 1048576 ? (bytes / 1048576).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }

    function situacao(texto, classe) {
        var no = $('situacao');
        no.textContent = texto;
        no.className = 'aov-situacao ' + (classe || '');
    }

    function selo(texto, classe) {
        var no = $('seloAoVivo');
        no.textContent = texto;
        no.className = 'aov-selo ' + (classe || '');
    }

    // ---------- leitura do pacote ----------

    function eventos() {
        return (dados && dados.pacote && dados.pacote.eventos) || [];
    }

    function temEvento(tipo) {
        return eventos().some(function (ev) {
            return ev.tipo === tipo;
        });
    }

    // Último evento de vídeo de cada posição da sequência: indice -> dados do evento.
    function videosPorIndice() {
        var mapa = {};
        eventos().forEach(function (ev) {
            if (ev.tipo === 'video' && ev.dados && typeof ev.dados.indice === 'number') {
                mapa[ev.dados.indice] = ev.dados;
            }
        });
        return mapa;
    }

    // Números anulados de cada prêmio: ordem_sorteio -> [números].
    function anulacoesPorPremio() {
        var mapa = {};
        eventos().forEach(function (ev) {
            if (ev.tipo === 'anulacao' && ev.dados) {
                (mapa[ev.dados.ordem_sorteio] = mapa[ev.dados.ordem_sorteio] || []).push(ev.dados.numero);
            }
        });
        return mapa;
    }

    // ---------- desenho ----------

    function desenharCabecalho() {
        var t = manifesto.textos || {};
        $('tituloSorteio').textContent = t.titulo || 'Sorteio';
        $('grupoSorteio').textContent = t.grupo || 'acompanhe ao vivo';
        $('frase').textContent = t.frase || '';
        $('frase').hidden = !t.frase;
        document.title = (t.titulo ? t.titulo + ' · ' : '') + 'Ao vivo · Sorteador';
    }

    // Situação geral + selo + contagem regressiva (chamado também a cada segundo).
    function desenharSituacao() {
        if (!dados || !manifesto) {
            return;
        }
        var pacote = dados.pacote;
        var horarioRodada = A.horarioDaRodada(manifesto.drand.rodada);
        var r = resultadosValidos();
        var total = manifesto.premios.length;
        var contagem = $('contagem');
        contagem.hidden = true;
        concluido = false;
        if (temEvento('desistencia')) {
            concluido = true;
            selo('CANCELADO', 'cancelado');
            situacao('O organizador cancelou este compromisso antes do número público. Nenhum resultado foi sorteado com ele.', 'pendente');
        } else if (!pacote.beacon) {
            selo('AGUARDANDO', 'aguardando');
            var falta = horarioRodada - Date.now();
            if (falta > 0) {
                situacao('Aguardando o número público (drand, rodada ' + manifesto.drand.rodada + '), previsto para ' + dataHora(horarioRodada) + '. Ninguém conhece esse número antes dessa hora — nem o organizador.', '');
                contagem.hidden = false;
                contagem.textContent = 'Faltam ' + duracao(falta);
            } else {
                situacao('O número público já foi publicado. Aguardando o organizador começar o sorteio…', '');
            }
        } else if (r.length >= total || temEvento('encerramento')) {
            concluido = true;
            selo('CONCLUÍDO', 'concluido');
            situacao(r.length >= total ? 'Sorteio concluído! Todos os prêmios foram sorteados.' : 'Sorteio encerrado pelo organizador.', 'ok');
        } else {
            selo('● AO VIVO', 'ao-vivo');
            situacao('Sorteio em andamento: cada número aparece aqui assim que é revelado.', 'ok');
        }
    }

    function resultadosValidos() {
        if (!manifesto) {
            return [];
        }
        try {
            return A.reproduzirEventos(manifesto, dados.pacote.sequencia, eventos()).resultados;
        } catch (e) {
            return [];
        }
    }

    // Cria (uma vez) a linha de cada prêmio; depois só os pedaços que mudam são atualizados.
    function linhaDoPremio(premio) {
        var chave = String(premio.ordem_sorteio);
        if (linhas[chave]) {
            return linhas[chave];
        }
        var li = el('li', 'aov-premio');
        var cabeca = el('div', 'aov-premio-cabeca');
        var info = el('div', 'aov-premio-info');
        info.appendChild(el('span', 'aov-posicao', premio.posicao || premio.ordem_sorteio + 'º prêmio'));
        info.appendChild(el('span', 'aov-nome', premio.nome || ''));
        var numero = el('div', 'aov-numero');
        cabeca.appendChild(info);
        cabeca.appendChild(numero);
        var nota = el('p', 'aov-nota');
        var acoes = el('div', 'aov-acoes');
        var player = el('div', 'aov-player');
        li.appendChild(cabeca);
        li.appendChild(nota);
        li.appendChild(acoes);
        li.appendChild(player);
        linhas[chave] = { li: li, numero: numero, nota: nota, acoes: acoes, player: player, video: null };
        return linhas[chave];
    }

    // Botões do vídeo (só recriados quando o vídeo da linha muda: o player aberto continua tocando).
    function desenharVideo(linha, video) {
        var chave = video ? video.sha256 : null;
        if (linha.video === chave) {
            return;
        }
        linha.video = chave;
        limpar(linha.acoes);
        limpar(linha.player);
        if (!video) {
            return;
        }
        var assistir = el('button', 'botao verde', '▶ Assistir');
        assistir.type = 'button';
        assistir.addEventListener('click', function () {
            if (linha.player.firstChild) {
                limpar(linha.player);
                assistir.textContent = '▶ Assistir';
                return;
            }
            var v = el('video', 'aov-video');
            v.controls = true;
            v.playsInline = true;
            v.preload = 'metadata';
            v.src = S.urlVideoPublico(hash, video.sha256, false);
            linha.player.appendChild(v);
            assistir.textContent = '✕ Fechar vídeo';
            v.play().catch(function () {
                /* alguns navegadores só tocam depois de um toque no próprio vídeo */
            });
        });
        var baixar = el('a', 'botao claro', '⬇ Baixar vídeo (' + tamanhoTexto(video.bytes) + ')');
        baixar.href = S.urlVideoPublico(hash, video.sha256, true);
        baixar.setAttribute('download', video.arquivo || 'sorteio.webm');
        linha.acoes.appendChild(assistir);
        linha.acoes.appendChild(baixar);
    }

    function desenharResultados() {
        var lista = $('listaPremios');
        var resultados = resultadosValidos();
        var porOrdem = {};
        resultados.forEach(function (r) {
            porOrdem[r.ordem_sorteio] = r;
        });
        var eventosVideo = videosPorIndice();
        var anulados = anulacoesPorPremio();
        var guardados = {};
        (dados.videos || []).forEach(function (v) {
            guardados[v.sha256] = v;
        });
        var videosVencidos = dados.videos_expiram_em && Date.parse(dados.videos_expiram_em) < Date.now();
        var primeira = jaMostrados === null;
        var novos = [];
        faltamVideos = false;

        manifesto.premios
            .slice()
            .sort(function (a, b) {
                return a.ordem_sorteio - b.ordem_sorteio;
            })
            .forEach(function (premio) {
                var linha = linhaDoPremio(premio);
                if (linha.li.parentNode !== lista) {
                    lista.appendChild(linha.li);
                }
                var r = porOrdem[premio.ordem_sorteio];
                var textoNumero = r ? N.formatar(r.numero, manifesto.numeros.digitos) : 'aguardando…';
                if (linha.numero.textContent !== textoNumero) {
                    linha.numero.textContent = textoNumero;
                }
                linha.numero.className = 'aov-numero' + (r ? ' saiu' : '');
                linha.li.classList.toggle('sorteado', !!r);
                if (r && !primeira && !jaMostrados[premio.ordem_sorteio]) {
                    novos.push(linha.li);
                }

                // Nota: anulações e situação do vídeo.
                var partes = [];
                var anul = anulados[premio.ordem_sorteio];
                if (anul && anul.length) {
                    partes.push(plural(anul.length, 'Resultado anulado antes: ', 'Resultados anulados antes: ') + anul.map(function (n) {
                        return N.formatar(n, manifesto.numeros.digitos);
                    }).join(', ') + ' (o prêmio voltou para a fila, como manda a regra).');
                }
                var video = null;
                if (r) {
                    var ev = eventosVideo[r.indice];
                    if (ev && ev.sha256 && guardados[ev.sha256]) {
                        video = guardados[ev.sha256];
                    } else if (ev && ev.sem_video) {
                        partes.push('Sem vídeo deste sorteio.');
                    } else if (!dados.guarda_videos) {
                        partes.push('O organizador não guardou os vídeos no servidor.');
                    } else if (videosVencidos) {
                        partes.push('O prazo de guarda dos vídeos terminou.');
                    } else {
                        faltamVideos = true;
                        partes.push('Vídeo sendo enviado pelo organizador… aparece aqui em instantes.');
                    }
                }
                linha.nota.textContent = partes.join(' ');
                linha.nota.hidden = !partes.length;
                desenharVideo(linha, video);
            });

        // Destaque para o que acabou de sair.
        novos.forEach(function (li) {
            li.classList.remove('novo');
            void li.offsetWidth; // reinicia a animação
            li.classList.add('novo');
            setTimeout(function () {
                li.classList.remove('novo');
            }, 9000);
        });
        if (novos.length) {
            novos[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        jaMostrados = {};
        resultados.forEach(function (r) {
            jaMostrados[r.ordem_sorteio] = true;
        });

        var total = manifesto.premios.length;
        $('resumo').textContent =
            resultados.length + ' de ' + total + ' ' + plural(total, 'prêmio sorteado', 'prêmios sorteados') +
            ' · ' + manifesto.numeros.total.toLocaleString('pt-BR') + ' ' + plural(manifesto.numeros.total, 'número concorrendo', 'números concorrendo') +
            (manifesto.modo_selecao === 'com_reposicao' ? ' · o mesmo número pode ganhar mais de um prêmio' : '');
        $('cartaoResultados').hidden = false;
    }

    function desenharAuditoria() {
        var pacote = dados.pacote;
        $('compromisso').textContent = hash;
        $('registro').textContent = dados.registrado_em_utc
            ? dataHora(Date.parse(dados.registrado_em_utc)) + (dados.registrado_antes_da_rodada ? ' — antes do número público ✓' : '')
            : '—';
        var rodada = manifesto.drand.rodada;
        $('numeroPublico').textContent = 'Rodada ' + rodada + ' (' + dataHora(A.horarioDaRodada(rodada)) + ')' + (pacote.beacon ? ' — publicada ✓' : ' — ainda não publicada');
        $('linkConferir').href = S.linkVerificacao(hash) + '&r=' + rodada;
        $('cartaoAuditoria').hidden = false;
    }

    function desenhar() {
        try {
            manifesto = JSON.parse(dados.pacote.manifesto_canonico);
        } catch (e) {
            manifesto = null;
        }
        if (!manifesto || !Array.isArray(manifesto.premios)) {
            selo('INDISPONÍVEL', 'cancelado');
            situacao('Os dados deste sorteio não estão mais disponíveis no servidor.', 'pendente');
            return;
        }
        desenharCabecalho();
        desenharSituacao();
        desenharResultados();
        desenharAuditoria();
    }

    // ---------- consultas ----------

    /*
     * Rápido enquanto o sorteio acontece e, depois de concluído, enquanto ainda faltam vídeos
     * (até 20 minutos depois do último evento: um vídeo que nunca chega não prende a página).
     */
    function intervaloAtual() {
        if (!concluido) {
            return INTERVALO_AO_VIVO;
        }
        var evs = eventos();
        var ultimo = evs.length ? Date.parse(evs[evs.length - 1].quando_utc) : 0;
        if (faltamVideos && Date.now() - ultimo < 20 * 60 * 1000) {
            return INTERVALO_AO_VIVO;
        }
        return INTERVALO_CONCLUIDO;
    }

    function agendar(ms) {
        clearTimeout(relogio);
        relogio = setTimeout(consultar, ms);
    }

    function consultar() {
        // Aba escondida: espera voltar (economiza dados de quem deixou a página aberta).
        if (document.hidden) {
            return;
        }
        S.publicoAoVivo(hash, etag, espectador)
            .then(function (r) {
                falhas = 0;
                if (!r.naoMudou) {
                    if (!r.dados.pacote || r.dados.pacote.compromisso_sha256 !== hash) {
                        throw new Error('o servidor devolveu outro sorteio');
                    }
                    dados = r.dados;
                    etag = r.etag;
                    desenhar();
                }
                $('atualizado').textContent = 'Atualizado às ' + hora(Date.now());
                agendar(intervaloAtual());
            })
            .catch(function (erro) {
                if (erro.status === 404 || erro.status === 410) {
                    selo('INDISPONÍVEL', 'cancelado');
                    situacao(
                        erro.status === 404
                            ? 'Não encontrei este sorteio no servidor. Confira se o link foi copiado inteiro.'
                            : 'O prazo deste sorteio terminou e os dados foram apagados do servidor.',
                        'pendente'
                    );
                    return; // não adianta perguntar de novo
                }
                falhas++;
                $('atualizado').textContent = 'Sem conexão agora (' + String(erro.message || erro).replace(/\.$/, '') + '). Tentando de novo…';
                agendar(Math.min(INTERVALO_ERRO_MAX, INTERVALO_AO_VIVO * Math.pow(2, falhas - 1)));
            });
    }

    function baixarPacote() {
        if (!dados) {
            return;
        }
        var blob = new Blob([JSON.stringify(dados.pacote, null, 2)], { type: 'application/json' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'auditoria-sorteio-' + hash.slice(0, 12) + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
            URL.revokeObjectURL(url);
        }, 5000);
    }

    function iniciar() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-flores]'), function (img) {
            img.src = window.Arte.cantoDataURL;
        });
        $('btnBaixarPacote').addEventListener('click', baixarPacote);
        var m = /(?:^#|&)c=([0-9a-fA-F]{64})(?:&|$)/.exec(location.hash);
        if (!m) {
            selo('LINK INCOMPLETO', 'cancelado');
            situacao('Este link está incompleto. Peça ao organizador o link “acompanhar ao vivo” do sorteio.', 'pendente');
            return;
        }
        hash = m[1].toLowerCase();
        // Contagem regressiva / situação atualizada a cada segundo, sem precisar consultar o servidor.
        setInterval(desenharSituacao, 1000);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) {
                agendar(0);
            }
        });
        consultar();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', iniciar);
    } else {
        iniciar();
    }
})();
