/*
 * arte.js — desenho do arranjo de flores usado nos cantos da página e do vídeo.
 * É um SVG montado em código (sem arquivo externo), para poder ser desenhado no canvas
 * que é gravado em vídeo, inclusive abrindo o sistema direto do disco.
 */
(function () {
    'use strict';

    function folha(x, y, angulo, escala, cor) {
        return (
            '<g transform="translate(' + x + ',' + y + ') rotate(' + angulo + ') scale(' + escala + ')">' +
            '<path d="M0,0 C22,-22 68,-22 92,0 C68,22 22,22 0,0 Z" fill="' + cor + '"/>' +
            '<path d="M6,0 L84,0" stroke="#3F5220" stroke-width="2" stroke-linecap="round" opacity=".55"/>' +
            '</g>'
        );
    }

    function hibisco(x, y, escala, giro) {
        var petalas = '';
        for (var i = 0; i < 5; i++) {
            petalas +=
                '<path transform="rotate(' + (giro + i * 72) + ')" ' +
                'd="M0,0 C-30,-16 -36,-58 0,-70 C36,-58 30,-16 0,0 Z" ' +
                'fill="url(#gPetala)" stroke="#D9627C" stroke-width="1.5"/>';
        }
        var estames = '';
        for (var j = 0; j < 6; j++) {
            var a = (j * 60 * Math.PI) / 180;
            estames += '<circle cx="' + (Math.cos(a) * 9).toFixed(1) + '" cy="' + (Math.sin(a) * 9).toFixed(1) + '" r="3" fill="#F5C445"/>';
        }
        return (
            '<g transform="translate(' + x + ',' + y + ') scale(' + escala + ')">' +
            petalas +
            '<circle r="13" fill="#C2415F"/>' +
            estames +
            '<circle r="4" fill="#F5C445"/>' +
            '</g>'
        );
    }

    function margarida(x, y, escala) {
        var petalas = '';
        for (var i = 0; i < 12; i++) {
            petalas += '<ellipse transform="rotate(' + i * 30 + ')" cx="0" cy="-21" rx="7.5" ry="17" fill="#FFFDF6" stroke="#E6D6BE" stroke-width="1"/>';
        }
        return '<g transform="translate(' + x + ',' + y + ') scale(' + escala + ')">' + petalas + '<circle r="10" fill="#F2B43A"/><circle r="5" fill="#E0962A"/></g>';
    }

    function ramoDeFrutinhas(x, y, angulo, escala) {
        var s = '<g transform="translate(' + x + ',' + y + ') rotate(' + angulo + ') scale(' + escala + ')">';
        s += '<path d="M0,0 C30,-6 70,-4 120,-22" fill="none" stroke="#7A5A3A" stroke-width="2.5" stroke-linecap="round"/>';
        var pontos = [[28, -14], [40, 8], [58, -18], [72, 2], [90, -26], [100, -6], [122, -24], [112, -38]];
        pontos.forEach(function (p, i) {
            s += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="' + (i % 2 ? 7 : 8.5) + '" fill="' + (i % 3 ? '#EE9DAE' : '#D9627C') + '"/>';
        });
        return s + '</g>';
    }

    // Arranjo para o canto superior esquerdo. Os outros cantos são o mesmo desenho espelhado.
    var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 420" width="420" height="420">' +
        '<defs><radialGradient id="gPetala" cx="50%" cy="85%" r="90%">' +
        '<stop offset="0" stop-color="#E8718A"/><stop offset=".55" stop-color="#F5A3B5"/><stop offset="1" stop-color="#FBD0D9"/>' +
        '</radialGradient></defs>' +
        ramoDeFrutinhas(210, 120, 18, 1.15) +
        ramoDeFrutinhas(70, 250, 78, 1.1) +
        folha(150, 150, 28, 1.5, '#6F8740') +
        folha(120, 170, 62, 1.35, '#5F7436') +
        folha(200, 60, -8, 1.3, '#7C9550') +
        folha(40, 200, 96, 1.25, '#6F8740') +
        folha(250, 110, 40, 0.9, '#5F7436') +
        folha(20, 60, -150, 0.9, '#7C9550') +
        hibisco(112, 112, 1.42, 12) +
        hibisco(262, 62, 0.82, 40) +
        margarida(58, 262, 1.15) +
        margarida(208, 176, 0.9) +
        margarida(322, 34, 0.7) +
        '</svg>';

    window.Arte = {
        cantoSVG: svg,
        cantoDataURL: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    };
})();
