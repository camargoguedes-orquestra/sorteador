/*
 * gravador.js — grava o palco (canvas) em vídeo, direto no navegador (MediaRecorder).
 * Prefere MP4 (abre no WhatsApp e no celular); se o navegador não gravar MP4, usa WebM.
 */
(function () {
    'use strict';

    var FORMATOS = [
        { mime: 'video/mp4;codecs="avc1.42E01E,mp4a.40.2"', ext: 'mp4' },
        { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
        { mime: 'video/mp4', ext: 'mp4' },
        { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
        { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
        { mime: 'video/webm', ext: 'webm' }
    ];

    function suportado() {
        return typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;
    }

    function escolherFormato() {
        for (var i = 0; i < FORMATOS.length; i++) {
            if (MediaRecorder.isTypeSupported(FORMATOS[i].mime)) {
                return FORMATOS[i];
            }
        }
        return null;
    }

    /*
     * Começa a gravar. Devolve { parar() } — parar() devolve uma Promise com
     * { blob, ext } quando o arquivo de vídeo estiver pronto.
     */
    function iniciar(canvas, trilhaAudio) {
        if (!suportado()) {
            return null;
        }
        var formato = escolherFormato();
        if (!formato) {
            return null;
        }
        var fluxo = canvas.captureStream(30);
        if (trilhaAudio) {
            try {
                fluxo.addTrack(trilhaAudio);
            } catch (erro) {
                /* segue sem áudio */
            }
        }
        var pedacos = [];
        var gravador;
        try {
            gravador = new MediaRecorder(fluxo, {
                mimeType: formato.mime,
                videoBitsPerSecond: 6000000,
                audioBitsPerSecond: 128000
            });
        } catch (erro) {
            return null;
        }
        gravador.ondataavailable = function (evento) {
            if (evento.data && evento.data.size) {
                pedacos.push(evento.data);
            }
        };
        gravador.start(1000);

        return {
            ext: formato.ext,
            parar: function () {
                return new Promise(function (resolver) {
                    gravador.onstop = function () {
                        fluxo.getVideoTracks().forEach(function (t) {
                            t.stop();
                        });
                        resolver({
                            blob: new Blob(pedacos, { type: formato.mime.split(';')[0] }),
                            ext: formato.ext
                        });
                    };
                    if (gravador.state !== 'inactive') {
                        gravador.stop();
                    } else {
                        gravador.onstop();
                    }
                });
            }
        };
    }

    window.Gravador = {
        suportado: suportado,
        iniciar: iniciar
    };
})();
