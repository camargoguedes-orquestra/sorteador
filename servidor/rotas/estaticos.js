/*
 * rotas/estaticos.js — arquivos do site (SÓ em desenvolvimento, quando SITE_DIR está definido).
 * Em produção quem serve o site é o Caddy do contêiner web.
 *
 * Proteção contra "path traversal": o caminho é decodificado, normalizado e resolvido; depois,
 * com o caminho real (sem links simbólicos), confere que continua dentro de SITE_DIR.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { responderErro } = require('../util.js');

const TIPOS = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.mp3': 'audio/mpeg',
    '.webmanifest': 'application/manifest+json'
};

function servirEstatico(ctx, req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        responderErro(res, 405, 'Método não permitido.');
        return;
    }
    let raiz;
    try {
        raiz = fs.realpathSync(ctx.config.siteDir);
    } catch (erro) {
        responderErro(res, 404, 'Não encontrado.');
        return;
    }
    let relativo;
    try {
        relativo = decodeURIComponent(url.pathname);
    } catch (erro) {
        responderErro(res, 400, 'Caminho inválido.');
        return;
    }
    if (relativo.includes('\0')) {
        responderErro(res, 400, 'Caminho inválido.');
        return;
    }
    if (relativo.endsWith('/')) {
        relativo += 'index.html';
    }
    let caminho = path.resolve(raiz, '.' + path.posix.normalize('/' + relativo));
    try {
        caminho = fs.realpathSync(caminho);
    } catch (erro) {
        responderErro(res, 404, 'Não encontrado.');
        return;
    }
    if (caminho !== raiz && !caminho.startsWith(raiz + path.sep)) {
        responderErro(res, 404, 'Não encontrado.');
        return;
    }
    let info;
    try {
        info = fs.statSync(caminho);
    } catch (erro) {
        info = null;
    }
    if (!info || !info.isFile()) {
        responderErro(res, 404, 'Não encontrado.');
        return;
    }
    res.writeHead(200, {
        'Content-Type': TIPOS[path.extname(caminho).toLowerCase()] || 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    fs.createReadStream(caminho).pipe(res);
}

module.exports = { servirEstatico };
