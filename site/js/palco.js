/*
 * palco.js — desenha o sorteio no canvas. Tudo o que aparece aqui é o que vai para o vídeo:
 * cabeçalho da rifa, foto do prêmio, contagem regressiva 3-2-1, roleta com um rolo por dígito,
 * número sorteado e a chuva de corações.
 *
 * Linha do tempo de um sorteio (em segundos):
 *   0 ............ ABERTURA ........ mostra o prêmio
 *   ABERTURA ..... +3 .............. contagem regressiva 3, 2, 1
 *   depois ....... +tempo .......... rolos girando (um por dígito) e parando um de cada vez
 *   depois ....... +FESTA .......... número sorteado com festa (fim da gravação)
 */
(function () {
    'use strict';

    var ABERTURA = 1.2;
    var CONTAGEM = 3;
    var FESTA = 6;

    var COR = {
        creme: '#FBF1E1',
        papel: '#FFF9EE',
        vinho: '#8E1B3A',
        vinhoEscuro: '#6B1029',
        rosa: '#F6BFCB',
        rosaClaro: '#FCE1E6',
        rosaForte: '#E8718A',
        verde: '#5F7436',
        ouro: '#D2A24C',
        laranja: '#EC6A32',
        texto: '#4B2A26'
    };
    var F_TITULO = '"Playfair Display", Georgia, serif';
    var F_ESCRITA = '"Great Vibes", "Brush Script MT", cursive';
    var F_TEXTO = 'Nunito, "Segoe UI", Arial, sans-serif';

    function medidas(formato) {
        if (formato === 'horizontal') {
            return {
                W: 1920, H: 1080, canto: 250,
                selo: { cx: 1380, y: 56, w: 800, h: 128 },
                fita: { cx: 1380, y: 200, w: 760, h: 120 },
                sub: { cx: 1380, y: 338, w: 800, h: 58 },
                foto: { x: 120, y: 100, w: 740, h: 700 },
                rotulo: { cx: 490, y: 742, w: 700, h: 156 },
                painel: { x: 980, y: 440, w: 800, h: 470 },
                rodape: { cx: 960, y: 1022 }
            };
        }
        return {
            W: 1080, H: 1920, canto: 300,
            selo: { cx: 540, y: 70, w: 800, h: 150 },
            fita: { cx: 540, y: 238, w: 780, h: 140 },
            sub: { cx: 540, y: 398, w: 880, h: 68 },
            foto: { x: 170, y: 520, w: 740, h: 610 },
            rotulo: { cx: 540, y: 1066, w: 740, h: 164 },
            painel: { x: 130, y: 1290, w: 820, h: 450 },
            rodape: { cx: 540, y: 1836 }
        };
    }

    function criar(canvas) {
        var ctx = canvas.getContext('2d');
        var M = medidas('vertical');
        var canto = new Image();
        canto.src = window.Arte.cantoDataURL;
        var imagens = {};

        var st = {
            textos: { titulo: '', nome: '', subtitulo: '' },
            fase: 'espera', // espera | sorteio | resultado
            premio: null,
            rodape: '',
            inicio: 0,
            texto: '', // número sorteado, já com zeros à esquerda
            digitos: 1, // quantas janelas mostrar enquanto espera
            rolos: [],
            tempo: 5,
            ganchos: {},
            segundoAnunciado: -1,
            largou: false,
            revelou: false,
            momentoRevelado: 0,
            confetes: [],
            quadroAnterior: 0
        };

        // ---------- utilidades de desenho ----------

        function caminhoArredondado(x, y, w, h, r) {
            r = Math.min(r, w / 2, h / 2);
            ctx.beginPath();
            ctx.moveTo(x + r, y);
            ctx.arcTo(x + w, y, x + w, y + h, r);
            ctx.arcTo(x + w, y + h, x, y + h, r);
            ctx.arcTo(x, y + h, x, y, r);
            ctx.arcTo(x, y, x + w, y, r);
            ctx.closePath();
        }

        function sombra(cor, desfoque, dy) {
            ctx.shadowColor = cor;
            ctx.shadowBlur = desfoque;
            ctx.shadowOffsetY = dy || 0;
        }

        function semSombra() {
            ctx.shadowColor = 'transparent';
            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 0;
        }

        // Maior tamanho de fonte (até "maximo") em que o texto cabe na largura.
        function ajustarFonte(texto, peso, familia, larguraMax, maximo) {
            var tamanho = maximo;
            while (tamanho > 10) {
                ctx.font = peso + ' ' + tamanho + 'px ' + familia;
                if (ctx.measureText(texto).width <= larguraMax) {
                    break;
                }
                tamanho -= 2;
            }
            return tamanho;
        }

        function coracao(x, y, tamanho) {
            var s = tamanho / 2;
            ctx.beginPath();
            ctx.moveTo(x, y + s * 0.9);
            ctx.bezierCurveTo(x - s * 2.1, y - s * 0.5, x - s * 0.9, y - s * 1.7, x, y - s * 0.55);
            ctx.bezierCurveTo(x + s * 0.9, y - s * 1.7, x + s * 2.1, y - s * 0.5, x, y + s * 0.9);
            ctx.closePath();
        }

        function fitaRecortada(caixa, cor, corPonto) {
            var x = caixa.cx - caixa.w / 2;
            var y = caixa.y;
            var w = caixa.w;
            var h = caixa.h;
            var dente = h * 0.28;
            ctx.save();
            sombra('rgba(107,16,41,.22)', 16, 6);
            ctx.fillStyle = cor;
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.lineTo(x + w, y);
            ctx.lineTo(x + w - dente, y + h / 2);
            ctx.lineTo(x + w, y + h);
            ctx.lineTo(x, y + h);
            ctx.lineTo(x + dente, y + h / 2);
            ctx.closePath();
            ctx.fill();
            semSombra();
            ctx.strokeStyle = corPonto;
            ctx.lineWidth = 2.5;
            ctx.setLineDash([10, 8]);
            ctx.beginPath();
            ctx.moveTo(x + dente * 0.9, y + 9);
            ctx.lineTo(x + w - dente * 0.9, y + 9);
            ctx.moveTo(x + dente * 0.9, y + h - 9);
            ctx.lineTo(x + w - dente * 0.9, y + h - 9);
            ctx.stroke();
            ctx.restore();
        }

        function imagemDe(src) {
            if (!src) {
                return null;
            }
            if (!imagens[src]) {
                var img = new Image();
                img.src = src;
                imagens[src] = img;
            }
            var pronta = imagens[src];
            return pronta.complete && pronta.naturalWidth ? pronta : null;
        }

        // ---------- partes da cena ----------

        function desenharFundo() {
            ctx.fillStyle = COR.creme;
            ctx.fillRect(0, 0, M.W, M.H);
            var g = ctx.createRadialGradient(M.W / 2, M.H * 0.45, 50, M.W / 2, M.H * 0.45, Math.max(M.W, M.H) * 0.75);
            g.addColorStop(0, 'rgba(255,252,244,.95)');
            g.addColorStop(1, 'rgba(246,225,196,.55)');
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, M.W, M.H);

            if (canto.complete && canto.naturalWidth) {
                var c = M.canto;
                var cantos = [[0, 0, 1, 1], [M.W, 0, -1, 1], [0, M.H, 1, -1], [M.W, M.H, -1, -1]];
                cantos.forEach(function (p) {
                    ctx.save();
                    ctx.translate(p[0], p[1]);
                    ctx.scale(p[2], p[3]);
                    ctx.drawImage(canto, -c * 0.1, -c * 0.1, c, c);
                    ctx.restore();
                });
            }

            ctx.save();
            ctx.strokeStyle = 'rgba(232,113,138,.55)';
            ctx.lineWidth = 3;
            ctx.setLineDash([14, 10]);
            caminhoArredondado(22, 22, M.W - 44, M.H - 44, 36);
            ctx.stroke();
            ctx.restore();
        }

        function desenharCabecalho() {
            // Selo vinho com o título
            var s = M.selo;
            var x = s.cx - s.w / 2;
            ctx.save();
            sombra('rgba(107,16,41,.35)', 24, 10);
            ctx.fillStyle = COR.vinho;
            caminhoArredondado(x, s.y, s.w, s.h, s.h * 0.42);
            ctx.fill();
            semSombra();
            ctx.strokeStyle = 'rgba(255,249,238,.8)';
            ctx.lineWidth = 3;
            ctx.setLineDash([12, 9]);
            caminhoArredondado(x + 12, s.y + 12, s.w - 24, s.h - 24, s.h * 0.34);
            ctx.stroke();
            ctx.setLineDash([]);
            var titulo = (st.textos.titulo || '').toUpperCase();
            ajustarFonte(titulo, '900', F_TITULO, s.w - 110, s.h * 0.56);
            ctx.fillStyle = COR.papel;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(titulo, s.cx, s.y + s.h / 2 + 4);
            ctx.restore();

            // Fita rosa com o nome em letra de mão
            if (st.textos.nome) {
                fitaRecortada(M.fita, COR.rosa, 'rgba(142,27,58,.35)');
                ctx.save();
                ajustarFonte(st.textos.nome, '400', F_ESCRITA, M.fita.w - 150, M.fita.h * 0.86);
                ctx.fillStyle = COR.vinho;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(st.textos.nome, M.fita.cx, M.fita.y + M.fita.h / 2 + 6);
                ctx.restore();
            }

            // Faixa verde com a causa
            if (st.textos.subtitulo) {
                fitaRecortada(M.sub, COR.verde, 'rgba(255,249,238,.55)');
                ctx.save();
                ajustarFonte(st.textos.subtitulo, '800', F_TEXTO, M.sub.w - 110, M.sub.h * 0.56);
                ctx.fillStyle = COR.papel;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(st.textos.subtitulo, M.sub.cx, M.sub.y + M.sub.h / 2 + 2);
                ctx.restore();
            }
        }

        function desenharPremio() {
            var f = M.foto;
            var premio = st.premio || {};
            var img = imagemDe(premio.imagem);

            ctx.save();
            sombra('rgba(75,42,38,.35)', 34, 14);
            ctx.fillStyle = COR.papel;
            caminhoArredondado(f.x - 14, f.y - 14, f.w + 28, f.h + 28, 58);
            ctx.fill();
            semSombra();
            caminhoArredondado(f.x, f.y, f.w, f.h, 46);
            ctx.clip();
            if (img) {
                var escala = Math.max(f.w / img.naturalWidth, f.h / img.naturalHeight);
                var lw = img.naturalWidth * escala;
                var lh = img.naturalHeight * escala;
                ctx.drawImage(img, f.x + (f.w - lw) / 2, f.y + (f.h - lh) / 2, lw, lh);
            } else {
                ctx.fillStyle = COR.rosaClaro;
                ctx.fillRect(f.x, f.y, f.w, f.h);
                ctx.fillStyle = COR.rosaForte;
                coracao(f.x + f.w / 2, f.y + f.h / 2 - 30, Math.min(f.w, f.h) * 0.42);
                ctx.fill();
            }
            ctx.restore();

            // Etiqueta com a ordem e o nome do prêmio
            var r = M.rotulo;
            var x = r.cx - r.w / 2;
            ctx.save();
            sombra('rgba(75,42,38,.28)', 18, 8);
            ctx.fillStyle = COR.papel;
            caminhoArredondado(x, r.y, r.w, r.h, r.h / 2);
            ctx.fill();
            semSombra();
            ctx.strokeStyle = COR.verde;
            ctx.lineWidth = 4;
            caminhoArredondado(x + 8, r.y + 8, r.w - 16, r.h - 16, r.h / 2);
            ctx.stroke();
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = COR.verde;
            ctx.font = '800 ' + Math.round(r.h * 0.22) + 'px ' + F_TEXTO;
            ctx.fillText((premio.rotulo || 'Sorteio').toUpperCase(), r.cx, r.y + r.h * 0.3);
            var nome = premio.nome || 'Número da sorte';
            ajustarFonte(nome, '800', F_TITULO, r.w - 110, r.h * 0.36);
            ctx.fillStyle = COR.vinho;
            ctx.fillText(nome, r.cx, r.y + r.h * 0.64);
            ctx.restore();
        }

        /*
         * Um rolo por dígito. Cada rolo começa em um dígito aleatório, gira numa velocidade
         * própria (o da esquerda é o mais rápido) e para sozinho, um de cada vez, da esquerda
         * para a direita. O último para exatamente no fim do tempo de embaralhamento.
         */
        function prepararRolos() {
            var n = st.texto.length;
            var paradas = window.Numeros.temposDeParada(n, st.tempo);
            st.rolos = [];
            for (var i = 0; i < n; i++) {
                var alvo = Number(st.texto.charAt(i));
                var inicio = Math.floor(Math.random() * 10);
                var velocidade = 15 - (n > 1 ? (6 * i) / (n - 1) : 0) + (Math.random() * 2 - 1);
                st.rolos.push({
                    inicio: inicio,
                    alvo: alvo,
                    distancia: window.Numeros.distanciaDoRolo(inicio, alvo, velocidade, paradas[i]),
                    parada: paradas[i],
                    parou: false,
                    momento: 0,
                    anterior: -1
                });
            }
        }

        function desenharPainel(agora, t) {
            var p = M.painel;
            var janela = { x: p.x + 34, y: p.y + 88, w: p.w - 68, h: p.h - 122 };
            var meio = janela.y + janela.h / 2;
            var girando = st.fase === 'sorteio' && t >= ABERTURA + CONTAGEM && !st.revelou;
            var revelado = st.fase === 'resultado' || st.revelou;
            var tr = revelado ? (agora - st.momentoRevelado) / 1000 : 0;
            var tempoDeGiro = t - ABERTURA - CONTAGEM;

            ctx.save();
            sombra('rgba(107,16,41,.4)', 30, 12);
            ctx.fillStyle = COR.vinho;
            caminhoArredondado(p.x, p.y, p.w, p.h, 54);
            ctx.fill();
            semSombra();
            ctx.strokeStyle = 'rgba(255,249,238,.7)';
            ctx.lineWidth = 3;
            ctx.setLineDash([12, 9]);
            caminhoArredondado(p.x + 12, p.y + 12, p.w - 24, p.h - 24, 44);
            ctx.stroke();
            ctx.setLineDash([]);

            var titulo = 'AGUARDANDO O SORTEIO';
            if (revelado) {
                titulo = 'NÚMERO SORTEADO';
            } else if (girando) {
                titulo = 'EMBARALHANDO OS NÚMEROS';
            } else if (st.fase === 'sorteio') {
                titulo = 'VAI COMEÇAR!';
            }
            ctx.fillStyle = revelado ? '#FFE9A8' : COR.papel;
            ctx.font = '800 34px ' + F_TEXTO;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            if ('letterSpacing' in ctx) {
                ctx.letterSpacing = '4px';
            }
            ctx.fillText(titulo, p.x + p.w / 2, p.y + 52);
            if ('letterSpacing' in ctx) {
                ctx.letterSpacing = '0px';
            }

            // Uma janela por dígito
            var n = Math.max(1, girando || revelado ? st.texto.length : st.digitos);
            var vao = n > 4 ? 10 : 16;
            var largura = (janela.w - vao * (n - 1)) / n;
            var tamanho = Math.floor(Math.min(janela.h * 0.74, largura / 0.66));
            var passo = janela.h * 0.86;

            for (var i = 0; i < n; i++) {
                var x = janela.x + i * (largura + vao);
                var cx = x + largura / 2;
                var rolo = girando ? st.rolos[i] : null;
                var pos = 0;
                if (rolo && !rolo.parou) {
                    var u = tempoDeGiro / rolo.parada;
                    if (u >= 1) {
                        rolo.parou = true;
                        rolo.momento = agora;
                        if (st.ganchos.aoParar) {
                            st.ganchos.aoParar(i);
                        }
                    } else {
                        pos = rolo.inicio + rolo.distancia * window.Numeros.desaceleracao(u);
                    }
                }
                var parado = revelado || (rolo && rolo.parou);

                ctx.save();
                ctx.fillStyle = parado ? '#FFF3CF' : COR.papel;
                caminhoArredondado(x, janela.y, largura, janela.h, 26);
                ctx.fill();
                caminhoArredondado(x, janela.y, largura, janela.h, 26);
                ctx.clip();
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.font = '900 ' + tamanho + 'px ' + F_TITULO;

                if (parado) {
                    var digito = revelado ? st.texto.charAt(i) : String(rolo.alvo);
                    var desde = revelado ? tr : (agora - rolo.momento) / 1000;
                    var pulo = 1 + 0.2 * Math.exp(-desde * 4) * Math.cos(desde * 14);
                    ctx.translate(cx, meio + tamanho * 0.04);
                    ctx.scale(pulo, pulo);
                    if (revelado) {
                        sombra('rgba(210,162,76,.9)', 26 + 14 * Math.sin(tr * 3), 0);
                    }
                    ctx.fillStyle = COR.vinho;
                    ctx.fillText(digito, 0, 0);
                } else if (rolo) {
                    var base = Math.floor(pos);
                    ctx.fillStyle = COR.vinho;
                    for (var j = base - 1; j <= base + 2; j++) {
                        var y = meio + (j - pos) * passo;
                        var distancia = Math.min(1, Math.abs(y - meio) / passo);
                        ctx.globalAlpha = 1 - distancia * 0.75;
                        ctx.fillText(String(((j % 10) + 10) % 10), cx, y + tamanho * 0.04);
                    }
                    ctx.globalAlpha = 1;
                    var gs = ctx.createLinearGradient(0, janela.y, 0, janela.y + janela.h);
                    gs.addColorStop(0, 'rgba(142,27,58,.30)');
                    gs.addColorStop(0.24, 'rgba(142,27,58,0)');
                    gs.addColorStop(0.76, 'rgba(142,27,58,0)');
                    gs.addColorStop(1, 'rgba(142,27,58,.30)');
                    ctx.fillStyle = gs;
                    ctx.fillRect(x, janela.y, largura, janela.h);
                    var atual = Math.round(pos);
                    if (atual !== rolo.anterior) {
                        rolo.anterior = atual;
                        if (st.ganchos.aoTique) {
                            st.ganchos.aoTique();
                        }
                    }
                } else {
                    var pulso = 1 + 0.05 * Math.sin(agora / 420 + i * 0.9);
                    ctx.translate(cx, meio + 8);
                    ctx.scale(pulso, pulso);
                    ctx.font = '900 ' + Math.floor(tamanho * 0.95) + 'px ' + F_TITULO;
                    ctx.fillStyle = COR.rosa;
                    ctx.fillText('?', 0, 0);
                }
                ctx.restore();
            }

            // Ponteiros dourados nas laterais
            ctx.fillStyle = COR.ouro;
            [[janela.x - 6, 1], [janela.x + janela.w + 6, -1]].forEach(function (lado) {
                ctx.beginPath();
                ctx.moveTo(lado[0], meio - 24);
                ctx.lineTo(lado[0] + 34 * lado[1], meio);
                ctx.lineTo(lado[0], meio + 24);
                ctx.closePath();
                ctx.fill();
            });
            ctx.restore();
        }

        function desenharRodape() {
            if (!st.rodape) {
                return;
            }
            ctx.save();
            ajustarFonte(st.rodape, '600', F_TEXTO, M.W - 420, 30);
            ctx.fillStyle = COR.texto;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(st.rodape, M.rodape.cx, M.rodape.y);
            ctx.restore();
        }

        function desenharContagem(t) {
            var dentro = t - ABERTURA;
            var segundo = Math.floor(dentro);
            var f = dentro - segundo;
            var numero = CONTAGEM - segundo;
            if (segundo !== st.segundoAnunciado) {
                st.segundoAnunciado = segundo;
                if (st.ganchos.aoContar) {
                    st.ganchos.aoContar(numero);
                }
            }
            var cx = M.W / 2;
            var cy = M.H / 2;
            var raio = Math.min(M.W, M.H) * 0.3;
            var entrada = Math.min(1, f / 0.22);
            var escala = 1.35 - 0.35 * (1 - Math.pow(1 - entrada, 3));
            var alfa = f > 0.82 ? 1 - (f - 0.82) / 0.18 : 1;

            ctx.save();
            ctx.fillStyle = 'rgba(251,241,225,.86)';
            ctx.fillRect(0, 0, M.W, M.H);

            var premio = st.premio || {};
            var chamada = 'Valendo: ' + (premio.rotulo ? premio.rotulo + ' — ' : '') + (premio.nome || 'número da sorte');
            ajustarFonte(chamada, '800', F_TITULO, M.W - 160, 58);
            ctx.fillStyle = COR.vinho;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(chamada, cx, cy - raio - 110);

            ctx.globalAlpha = alfa;
            ctx.translate(cx, cy);
            ctx.scale(escala, escala);
            sombra('rgba(107,16,41,.4)', 40, 14);
            ctx.fillStyle = COR.vinho;
            ctx.beginPath();
            ctx.arc(0, 0, raio, 0, Math.PI * 2);
            ctx.fill();
            semSombra();
            ctx.strokeStyle = 'rgba(255,249,238,.85)';
            ctx.lineWidth = 5;
            ctx.setLineDash([18, 13]);
            ctx.beginPath();
            ctx.arc(0, 0, raio - 22, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            // Arco dourado que esvazia a cada segundo
            ctx.strokeStyle = COR.ouro;
            ctx.lineWidth = 14;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.arc(0, 0, raio + 26, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - f));
            ctx.stroke();
            ctx.fillStyle = COR.papel;
            ctx.font = '900 ' + Math.floor(raio * 1.25) + 'px ' + F_TITULO;
            ctx.fillText(String(numero), 0, raio * 0.06);
            ctx.restore();

            ctx.save();
            ctx.font = '400 ' + 96 + 'px ' + F_ESCRITA;
            ctx.fillStyle = COR.vinho;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('Boa sorte!', cx, cy + raio + 140);
            ctx.restore();
        }

        // ---------- festa ----------

        function soltarConfetes(quantidade, doTopo) {
            var cores = [COR.vinho, COR.rosa, COR.rosaForte, COR.verde, COR.ouro, COR.laranja];
            for (var i = 0; i < quantidade; i++) {
                st.confetes.push({
                    x: Math.random() * M.W,
                    y: doTopo ? -40 - Math.random() * 200 : -Math.random() * M.H * 0.9,
                    vx: (Math.random() - 0.5) * 160,
                    vy: 260 + Math.random() * 420,
                    giro: Math.random() * Math.PI * 2,
                    vgiro: (Math.random() - 0.5) * 7,
                    tamanho: 16 + Math.random() * 26,
                    cor: cores[i % cores.length],
                    forma: i % 3,
                    balanco: Math.random() * Math.PI * 2
                });
            }
        }

        function desenharConfetes(dt, agora) {
            var vivos = [];
            for (var i = 0; i < st.confetes.length; i++) {
                var c = st.confetes[i];
                c.x += (c.vx + Math.sin(agora / 380 + c.balanco) * 60) * dt;
                c.y += c.vy * dt;
                c.giro += c.vgiro * dt;
                if (c.y > M.H + 60) {
                    continue;
                }
                vivos.push(c);
                ctx.save();
                ctx.translate(c.x, c.y);
                ctx.rotate(c.giro);
                ctx.fillStyle = c.cor;
                if (c.forma === 0) {
                    coracao(0, 0, c.tamanho);
                    ctx.fill();
                } else if (c.forma === 1) {
                    ctx.beginPath();
                    ctx.arc(0, 0, c.tamanho * 0.3, 0, Math.PI * 2);
                    ctx.fill();
                } else {
                    ctx.fillRect(-c.tamanho * 0.35, -c.tamanho * 0.18, c.tamanho * 0.7, c.tamanho * 0.36);
                }
                ctx.restore();
            }
            st.confetes = vivos;
        }

        // ---------- quadro a quadro ----------

        function desenhar() {
            var agora = performance.now();
            var dt = Math.min(0.1, (agora - st.quadroAnterior) / 1000);
            st.quadroAnterior = agora;
            var t = st.fase === 'sorteio' ? (agora - st.inicio) / 1000 : 0;
            var fimDoGiro = ABERTURA + CONTAGEM + st.tempo;

            if (st.fase === 'sorteio') {
                if (t >= ABERTURA + CONTAGEM && !st.largou) {
                    st.largou = true;
                    if (st.ganchos.aoLargar) {
                        st.ganchos.aoLargar();
                    }
                }
                if (t >= fimDoGiro && !st.revelou) {
                    st.revelou = true;
                    st.momentoRevelado = agora;
                    soltarConfetes(170, false);
                    if (st.ganchos.aoRevelar) {
                        st.ganchos.aoRevelar();
                    }
                }
                if (st.revelou && t < fimDoGiro + FESTA - 2.5 && st.confetes.length < 190) {
                    soltarConfetes(4, true);
                }
            }

            desenharFundo();
            desenharCabecalho();
            desenharPremio();
            desenharPainel(agora, t);
            desenharRodape();
            if (st.fase === 'sorteio' && t >= ABERTURA && t < ABERTURA + CONTAGEM) {
                desenharContagem(t);
            }
            if (st.confetes.length) {
                desenharConfetes(dt, agora);
            }

            if (st.fase === 'sorteio' && t >= fimDoGiro + FESTA) {
                st.fase = 'resultado';
                st.revelou = false;
                var aoFim = st.ganchos.aoFim;
                st.ganchos = {};
                if (aoFim) {
                    aoFim();
                }
            }
        }

        function ciclo() {
            // Só desenha se o palco estiver visível ou se houver um sorteio em andamento.
            if (st.fase === 'sorteio' || canvas.offsetParent !== null) {
                desenhar();
            }
            requestAnimationFrame(ciclo);
        }
        requestAnimationFrame(ciclo);

        return {
            configurar: function (opcoes) {
                if (opcoes.textos) {
                    st.textos = opcoes.textos;
                }
                if (opcoes.formato && st.fase !== 'sorteio') {
                    M = medidas(opcoes.formato);
                    if (canvas.width !== M.W || canvas.height !== M.H) {
                        canvas.width = M.W;
                        canvas.height = M.H;
                    }
                }
            },
            mostrarPremio: function (premio, rodape, digitos) {
                if (st.fase === 'sorteio') {
                    return;
                }
                st.fase = 'espera';
                st.revelou = false;
                st.premio = premio;
                st.rodape = rodape || '';
                st.digitos = digitos || 1;
                st.confetes = [];
            },
            mostrarResultado: function (premio, texto, rodape) {
                if (st.fase === 'sorteio') {
                    return;
                }
                st.fase = 'resultado';
                st.premio = premio;
                st.texto = String(texto);
                st.rodape = rodape || '';
                st.momentoRevelado = performance.now() - 5000;
            },
            /*
             * Começa um sorteio. "pedido": { premio, texto, tempo, rodape,
             * aoContar(n), aoLargar(), aoTique(), aoParar(rolo), aoRevelar(), aoFim() }.
             * "texto" é o número sorteado já com zeros à esquerda (ex.: "007").
             */
            sortear: function (pedido) {
                st.premio = pedido.premio;
                st.texto = String(pedido.texto);
                st.digitos = st.texto.length;
                st.tempo = pedido.tempo;
                st.rodape = pedido.rodape || '';
                st.ganchos = pedido;
                st.segundoAnunciado = -1;
                prepararRolos();
                st.largou = false;
                st.revelou = false;
                st.confetes = [];
                st.inicio = performance.now();
                st.fase = 'sorteio';
            },
            // Interrompe um sorteio em andamento sem avisar ninguém (nenhum gancho é chamado).
            cancelar: function () {
                st.ganchos = {};
                st.confetes = [];
                st.revelou = false;
                st.fase = 'espera';
            },
            emSorteio: function () {
                return st.fase === 'sorteio';
            },
            duracaoTotal: function (tempo) {
                return ABERTURA + CONTAGEM + tempo + FESTA;
            }
        };
    }

    window.Palco = { criar: criar };
})();
