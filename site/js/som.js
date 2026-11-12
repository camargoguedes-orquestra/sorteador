/*
 * som.js — efeitos sonoros gerados na hora (sem arquivos de áudio).
 * O mesmo som que toca na sala vai para dentro do vídeo gravado.
 */
(function () {
    'use strict';

    var ctx = null;
    var mestre = null;
    var saidaGravacao = null;
    var ligado = true;
    var ultimoTique = 0;

    function preparar() {
        if (ctx) {
            if (ctx.state === 'suspended') {
                ctx.resume();
            }
            return true;
        }
        var Classe = window.AudioContext || window.webkitAudioContext;
        if (!Classe) {
            return false;
        }
        try {
            ctx = new Classe();
            mestre = ctx.createGain();
            mestre.gain.value = 0.5;
            mestre.connect(ctx.destination);
            saidaGravacao = ctx.createMediaStreamDestination();
            mestre.connect(saidaGravacao);
            return true;
        } catch (erro) {
            ctx = null;
            return false;
        }
    }

    function nota(frequencia, inicio, duracao, tipo, volume) {
        if (!ligado || !ctx) {
            return;
        }
        var osc = ctx.createOscillator();
        var ganho = ctx.createGain();
        var t = ctx.currentTime + inicio;
        osc.type = tipo || 'sine';
        osc.frequency.setValueAtTime(frequencia, t);
        ganho.gain.setValueAtTime(0.0001, t);
        ganho.gain.exponentialRampToValueAtTime(volume || 0.5, t + 0.012);
        ganho.gain.exponentialRampToValueAtTime(0.0001, t + duracao);
        osc.connect(ganho);
        ganho.connect(mestre);
        osc.start(t);
        osc.stop(t + duracao + 0.03);
    }

    window.Som = {
        preparar: preparar,
        definirLigado: function (valor) {
            ligado = !!valor;
        },
        // Trilha de áudio para o gravador (ou null se não houver som).
        trilha: function () {
            if (!ligado || !saidaGravacao) {
                return null;
            }
            return saidaGravacao.stream.getAudioTracks()[0] || null;
        },
        // Estalo da roleta. Limitado a ~22 por segundo para não virar ruído.
        tique: function () {
            var agora = performance.now();
            if (agora - ultimoTique < 45) {
                return;
            }
            ultimoTique = agora;
            nota(1150, 0, 0.05, 'triangle', 0.22);
        },
        // Batida de quando um rolo para.
        parada: function () {
            nota(392, 0, 0.16, 'triangle', 0.5);
            nota(196, 0, 0.2, 'sine', 0.4);
        },
        contagem: function () {
            nota(660, 0, 0.22, 'sine', 0.5);
        },
        largada: function () {
            nota(990, 0, 0.45, 'sine', 0.55);
        },
        fanfarra: function () {
            var notas = [523.25, 659.25, 783.99, 1046.5];
            notas.forEach(function (f, i) {
                nota(f, i * 0.13, 0.32, 'triangle', 0.5);
                nota(f * 2, i * 0.13, 0.25, 'sine', 0.15);
            });
            [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach(function (f) {
                nota(f, 0.56, 1.5, 'triangle', 0.3);
            });
        }
    };
})();
