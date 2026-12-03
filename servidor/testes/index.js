/*
 * testes/index.js — permite rodar "node --test servidor/testes/" no Node 22.
 * O Node 22 não aceita pasta no --test: ele trata o caminho como módulo e carrega este index.js,
 * que carrega cada arquivo *.test.js da pasta (todos rodam no mesmo processo).
 * Alternativa equivalente: node --test servidor/testes/*.test.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

for (const arquivo of fs.readdirSync(__dirname).sort()) {
    if (arquivo.endsWith('.test.js')) {
        require(path.join(__dirname, arquivo));
    }
}
