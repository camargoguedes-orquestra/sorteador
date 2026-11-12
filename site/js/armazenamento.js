/*
 * armazenamento.js — guarda a configuração e os vídeos no próprio navegador (IndexedDB).
 * Não existe banco de dados no servidor: tudo fica no computador de quem faz o sorteio.
 * Se o navegador bloquear o armazenamento, o sistema continua funcionando só em memória.
 */
(function () {
    'use strict';

    var NOME_BANCO = 'sorteador-fridas';
    var bancoPromessa = null;
    var memoria = { estado: {}, videos: {} };

    function abrir() {
        if (bancoPromessa) {
            return bancoPromessa;
        }
        bancoPromessa = new Promise(function (resolver) {
            try {
                var pedido = indexedDB.open(NOME_BANCO, 1);
                pedido.onupgradeneeded = function () {
                    var db = pedido.result;
                    if (!db.objectStoreNames.contains('estado')) {
                        db.createObjectStore('estado');
                    }
                    if (!db.objectStoreNames.contains('videos')) {
                        db.createObjectStore('videos');
                    }
                };
                pedido.onsuccess = function () {
                    resolver(pedido.result);
                };
                pedido.onerror = function () {
                    resolver(null);
                };
            } catch (erro) {
                resolver(null);
            }
        });
        return bancoPromessa;
    }

    function operar(loja, modo, acao) {
        return abrir().then(function (db) {
            if (!db) {
                return acao(null);
            }
            return new Promise(function (resolver) {
                try {
                    var tx = db.transaction(loja, modo);
                    var pedido = acao(tx.objectStore(loja));
                    tx.oncomplete = function () {
                        resolver(pedido ? pedido.result : undefined);
                    };
                    tx.onerror = tx.onabort = function () {
                        resolver(undefined);
                    };
                } catch (erro) {
                    resolver(undefined);
                }
            });
        });
    }

    window.Armazenamento = {
        ler: function (loja, chave) {
            return operar(loja, 'readonly', function (s) {
                return s ? s.get(chave) : null;
            }).then(function (valor) {
                return valor === undefined || valor === null ? memoria[loja][chave] : valor;
            });
        },
        gravar: function (loja, chave, valor) {
            memoria[loja][chave] = valor;
            return operar(loja, 'readwrite', function (s) {
                return s ? s.put(valor, chave) : null;
            });
        },
        apagar: function (loja, chave) {
            delete memoria[loja][chave];
            return operar(loja, 'readwrite', function (s) {
                return s ? s.delete(chave) : null;
            });
        },
        limpar: function (loja) {
            memoria[loja] = {};
            return operar(loja, 'readwrite', function (s) {
                return s ? s.clear() : null;
            });
        }
    };
})();
