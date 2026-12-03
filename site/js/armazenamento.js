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

    /*
     * Executa uma operação numa loja do IndexedDB.
     * Sempre resolve com { ok, valor }: ok = false quando não há banco ou a operação falhou
     * (por exemplo, espaço cheio). Assim quem chama sabe se o dado ficou mesmo guardado.
     */
    function operar(loja, modo, acao) {
        return abrir().then(function (db) {
            if (!db) {
                return { ok: false, valor: undefined };
            }
            return new Promise(function (resolver) {
                try {
                    var tx = db.transaction(loja, modo);
                    var pedido = acao(tx.objectStore(loja));
                    tx.oncomplete = function () {
                        resolver({ ok: true, valor: pedido ? pedido.result : undefined });
                    };
                    tx.onerror = tx.onabort = function () {
                        resolver({ ok: false, valor: undefined });
                    };
                } catch (erro) {
                    resolver({ ok: false, valor: undefined });
                }
            });
        });
    }

    window.Armazenamento = {
        // Lê do navegador; se não houver, usa a cópia em memória desta sessão.
        ler: function (loja, chave) {
            return operar(loja, 'readonly', function (s) {
                return s.get(chave);
            }).then(function (r) {
                return r.valor === undefined || r.valor === null ? memoria[loja][chave] : r.valor;
            });
        },
        // Grava na memória da sessão e no navegador. Resolve true se ficou guardado no navegador.
        gravar: function (loja, chave, valor) {
            memoria[loja][chave] = valor;
            return operar(loja, 'readwrite', function (s) {
                return s.put(valor, chave);
            }).then(function (r) {
                return r.ok;
            });
        },
        apagar: function (loja, chave) {
            delete memoria[loja][chave];
            return operar(loja, 'readwrite', function (s) {
                return s.delete(chave);
            }).then(function (r) {
                return r.ok;
            });
        },
        limpar: function (loja) {
            memoria[loja] = {};
            return operar(loja, 'readwrite', function (s) {
                return s.clear();
            }).then(function (r) {
                return r.ok;
            });
        },
        /*
         * Pede ao navegador para não apagar estes dados sozinho quando o disco ficar cheio
         * (sem isso, o Chrome pode limpar sites pouco usados). Não mostra pergunta na tela.
         */
        persistir: function () {
            try {
                if (navigator.storage && navigator.storage.persist) {
                    return navigator.storage.persist().catch(function () {
                        return false;
                    });
                }
            } catch (erro) {
                /* segue sem persistência */
            }
            return Promise.resolve(false);
        }
    };
})();
