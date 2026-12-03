#!/usr/bin/env python3
"""
verificar.py — verificador independente do sorteio auditável (protocolo sorteador-auditavel-v1).

Escrito do zero em Python, sem usar o código JavaScript do sorteador e sem bibliotecas externas:
se o site tiver um erro (ou for adulterado), este verificador discorda dele.

Uso:
    python3 verificar.py auditoria-sorteio-XXXX.json
    python3 verificar.py auditoria-sorteio-XXXX.json --online            # confere a rodada direto no drand
    python3 verificar.py auditoria-sorteio-XXXX.json --video a.mp4 b.mp4 # confere se os vídeos são os originais

Código de saída: 0 = tudo confere · 1 = alguma verificação falhou · 2 = erro de uso/arquivo.

O que este script NÃO faz: verificar a assinatura BLS do drand (exige criptografia de curvas
elípticas que não existe na biblioteca padrão do Python). Para isso use --online (compara com a
rodada publicada pelo próprio drand) ou a página verificar.html, que confere a assinatura BLS.
"""

import argparse
import hashlib
import hmac
import json
import sys
import urllib.request
from datetime import datetime, timezone

# ---------- âncora de confiança (NÃO vem do pacote) ----------

PROTOCOLO = 'sorteador-auditavel-v1'
ALGORITMO = 'sorteador-hmac-fy-v1'
FORMATO_PACOTE = 'pacote-auditoria-sorteador-v1'
DRAND_CHAIN_HASH = '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971'
DRAND_GENESIS = 1692803367
DRAND_PERIODO = 3
DRAND_ENDERECOS = ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh', 'https://drand.cloudflare.com']

VALIDO, INVALIDO, CONFERIR, PENDENTE = 'VÁLIDO', 'INVÁLIDO', 'CONFERIR', 'PENDENTE'


# ---------- utilidades ----------

def canonicalizar(valor):
    """JSON canônico: chaves em ordem, sem espaços, acentos sem escape (igual ao JCS para estes dados)."""
    return json.dumps(valor, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def sha256_hex(dados):
    if isinstance(dados, str):
        dados = dados.encode('utf-8')
    return hashlib.sha256(dados).hexdigest()


def horario_da_rodada_iso(rodada):
    """Horário nominal da rodada no mesmo formato do JavaScript (toISOString)."""
    segundos = DRAND_GENESIS + (rodada - 1) * DRAND_PERIODO
    return datetime.fromtimestamp(segundos, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def expandir(faixas):
    """Lista crescente de todos os números das faixas participantes."""
    lista = []
    for f in faixas:
        lista.extend(range(f['de'], f['ate'] + 1))
    return lista


# ---------- seleção (especificação sorteador-hmac-fy-v1) ----------

def selecionar(itens, compromisso_hex, randomness_hex, k, com_reposicao):
    """
    semente  = HMAC-SHA256(chave=randomness, msg="DRAW-SEED-v1" 0x00 compromisso)
    bloco_i  = HMAC-SHA256(chave=semente,    msg="DRAW-STREAM-v1" 0x00 uint64_be(i))
    uniforme(m): rejeita blocos >= 2^256 - (2^256 mod m); senão bloco mod m.
    Sem reposição: Fisher–Yates parcial. Com reposição: k escolhas independentes.
    """
    n = len(itens)
    if k <= 0 or n <= 0 or (not com_reposicao and k > n):
        raise ValueError('quantidade inválida para a seleção')
    semente = hmac.digest(bytes.fromhex(randomness_hex), b'DRAW-SEED-v1\x00' + bytes.fromhex(compromisso_hex), 'sha256')
    contador = 0
    espaco = 1 << 256

    def uniforme(m):
        nonlocal contador
        limite = espaco - espaco % m
        while True:
            bloco = hmac.digest(semente, b'DRAW-STREAM-v1\x00' + contador.to_bytes(8, 'big'), 'sha256')
            contador += 1
            x = int.from_bytes(bloco, 'big')
            if x < limite:
                return x % m

    if com_reposicao:
        return [itens[uniforme(n)] for _ in range(k)]
    a = list(itens)
    for i in range(k):
        j = i + uniforme(n - i)
        a[i], a[j] = a[j], a[i]
    return a[:k]


def tamanho_da_sequencia(manifesto):
    k = len(manifesto['premios']) + manifesto['suplentes']
    if manifesto['modo_selecao'] == 'com_reposicao':
        return k
    return min(k, manifesto['numeros']['total'])


# ---------- regras dos eventos ----------

def reproduzir_eventos(manifesto, sequencia, eventos):
    problemas = []
    fila = [p['ordem_sorteio'] for p in manifesto['premios']]
    validos = {}
    proximo = 0
    for ev in eventos:
        d = ev.get('dados') or {}
        if ev['tipo'] == 'sorteio':
            if not fila or d.get('ordem_sorteio') != fila[0]:
                problemas.append('evento %s: prêmio fora da ordem da fila' % ev['seq'])
            if d.get('indice') != proximo:
                problemas.append('evento %s: pulou posição da sequência (esperado %s, veio %s)' % (ev['seq'], proximo, d.get('indice')))
            idx = d.get('indice')
            if not isinstance(idx, int) or idx >= len(sequencia) or sequencia[idx] != d.get('numero'):
                problemas.append('evento %s: o número %s não é o da posição %s da sequência' % (ev['seq'], d.get('numero'), idx))
            fila = [o for o in fila if o != d.get('ordem_sorteio')]
            validos[d.get('ordem_sorteio')] = (idx, d.get('numero'))
            proximo = (idx if isinstance(idx, int) else proximo) + 1
        elif ev['tipo'] == 'anulacao':
            o = d.get('ordem_sorteio')
            if o not in validos or validos[o][0] != d.get('indice'):
                problemas.append('evento %s: anulação de resultado inexistente' % ev['seq'])
            validos.pop(o, None)
            fila = [o] + [x for x in fila if x != o]
    resultados = [(p, validos[p['ordem_sorteio']]) for p in manifesto['premios'] if p['ordem_sorteio'] in validos]
    return problemas, resultados


# ---------- verificação ----------

def buscar_rodada_online(rodada):
    ultimo = None
    for base in DRAND_ENDERECOS:
        url = '%s/%s/public/%d' % (base, DRAND_CHAIN_HASH, rodada)
        try:
            with urllib.request.urlopen(url, timeout=15) as r:
                return json.loads(r.read().decode('utf-8')), url
        except Exception as erro:  # tenta o próximo espelho
            ultimo = erro
    raise RuntimeError('drand indisponível: %s' % ultimo)


def verificar(pacote, online=False, videos=()):
    itens = []

    def item(titulo, situacao, detalhe=''):
        itens.append((situacao, titulo, detalhe))

    if pacote.get('formato') != FORMATO_PACOTE:
        item('Formato do pacote', INVALIDO, 'esperado %s' % FORMATO_PACOTE)
        return itens, None

    canonico = pacote['manifesto_canonico']
    manifesto = json.loads(canonico)
    hash_calc = sha256_hex(canonico)
    canon_ok = canonicalizar(manifesto) == canonico
    hash_ok = hash_calc == pacote.get('compromisso_sha256')
    item('Hash do compromisso confere com o manifesto', VALIDO if canon_ok and hash_ok else INVALIDO, 'SHA-256 calculado: ' + hash_calc)
    item('Protocolo e algoritmo conhecidos', VALIDO if manifesto.get('protocolo') == PROTOCOLO and manifesto.get('algoritmo') == ALGORITMO else INVALIDO)

    drand = manifesto.get('drand', {})
    rodada = drand.get('rodada')
    rede_ok = drand.get('chain_hash') == DRAND_CHAIN_HASH and isinstance(rodada, int) and drand.get('horario_nominal_utc') == horario_da_rodada_iso(rodada)
    item('Rede drand (quicknet) e rodada no manifesto', VALIDO if rede_ok else INVALIDO, 'rodada %s em %s' % (rodada, drand.get('horario_nominal_utc')))
    item('Compromisso publicado antes da rodada', CONFERIR,
         'procure a publicação do hash %s… e confira se é anterior a %s' % (pacote['compromisso_sha256'][:16], drand.get('horario_nominal_utc')))

    beacon = pacote.get('beacon')
    beacon_ok = False
    if not beacon:
        item('Número público do drand', PENDENTE, 'o pacote ainda não tem o beacon')
    else:
        rodada_ok = beacon.get('round') == rodada
        try:
            random_ok = sha256_hex(bytes.fromhex(beacon['signature'])) == beacon['randomness']
        except (ValueError, KeyError, TypeError):
            random_ok = False
        beacon_ok = rodada_ok and random_ok
        item('Beacon é da rodada comprometida e randomness = SHA-256(assinatura)', VALIDO if beacon_ok else INVALIDO,
             'assinatura BLS: use --online ou verificar.html')
        if online:
            try:
                dados, url = buscar_rodada_online(rodada)
                igual = dados.get('randomness') == beacon['randomness'] and dados.get('signature') == beacon['signature']
                item('Mesma rodada consultada agora no drand', VALIDO if igual else INVALIDO, url)
                beacon_ok = beacon_ok and igual
            except RuntimeError as erro:
                item('Mesma rodada consultada agora no drand', PENDENTE, str(erro))

    sequencia = None
    if beacon_ok and hash_ok:
        lista = expandir(manifesto['numeros']['faixas_participantes'])
        if len(lista) != manifesto['numeros']['total']:
            item('Sequência sorteada recalculada', INVALIDO, 'total de números não confere com as faixas')
        else:
            sequencia = selecionar(lista, hash_calc, beacon['randomness'], tamanho_da_sequencia(manifesto), manifesto['modo_selecao'] == 'com_reposicao')
            item('Sequência sorteada recalculada', VALIDO if sequencia == pacote.get('sequencia') else INVALIDO,
                 'recalculada: ' + ', '.join(str(n) for n in sequencia))

    eventos = pacote.get('eventos') or []
    anterior = pacote['compromisso_sha256']
    corrente_ok = True
    for i, ev in enumerate(eventos):
        h = sha256_hex(canonicalizar({'seq': ev['seq'], 'quando_utc': ev['quando_utc'], 'tipo': ev['tipo'], 'dados': ev['dados'], 'anterior': ev['anterior']}))
        if ev['seq'] != i + 1 or ev['anterior'] != anterior or ev['hash'] != h:
            corrente_ok = False
            break
        anterior = ev['hash']
    item('Registro de eventos íntegro (%d eventos)' % len(eventos), VALIDO if corrente_ok else INVALIDO)

    resultados = []
    if sequencia is not None:
        problemas, resultados = reproduzir_eventos(manifesto, sequencia, eventos)
        item('Cada sorteio usou o número certo da sequência', INVALIDO if problemas else VALIDO, ' | '.join(problemas))

    registrados = {(ev.get('dados') or {}).get('sha256'): (ev.get('dados') or {}).get('arquivo') for ev in eventos if ev['tipo'] == 'video'}
    for caminho in videos:
        with open(caminho, 'rb') as f:
            h = hashlib.sha256()
            for bloco in iter(lambda: f.read(1 << 20), b''):
                h.update(bloco)
        achado = registrados.get(h.hexdigest())
        item('Vídeo %s' % caminho, VALIDO if achado else INVALIDO, ('idêntico a ' + achado) if achado else 'SHA-256 não registrado: editado, convertido ou de outro sorteio')

    return itens, (manifesto, resultados, sequencia)


def main():
    parser = argparse.ArgumentParser(description='Verificador independente do sorteio auditável.')
    parser.add_argument('pacote', help='arquivo auditoria-sorteio-….json')
    parser.add_argument('--online', action='store_true', help='consulta a rodada direto no drand')
    parser.add_argument('--video', nargs='*', default=[], help='vídeos para conferir o SHA-256')
    args = parser.parse_args()
    try:
        with open(args.pacote, encoding='utf-8') as f:
            pacote = json.load(f)
    except (OSError, ValueError) as erro:
        print('Não consegui ler o pacote: %s' % erro)
        return 2

    itens, extra = verificar(pacote, args.online, args.video)
    for situacao, titulo, detalhe in itens:
        print('[%-8s] %s' % (situacao, titulo))
        if detalhe:
            print('           %s' % detalhe)
    falhou = any(s == INVALIDO for s, _, _ in itens)
    # Só mostra o resultado quando nada falhou (um pacote adulterado não tem "resultado que vale").
    if extra and extra[1] and not falhou:
        manifesto, resultados, _ = extra
        digitos = manifesto['numeros']['digitos']
        print('\nResultado que vale:')
        for premio, (indice, numero) in resultados:
            print('  %s — %s: número %s (posição %d da sequência)' % (premio['posicao'], premio['nome'], str(numero).zfill(digitos), indice + 1))
    print('\n' + ('✗ ALGUMA VERIFICAÇÃO FALHOU' if falhou else '✓ As contas conferem (falta conferir à mão a publicação prévia do compromisso).'))
    return 1 if falhou else 0


if __name__ == '__main__':
    sys.exit(main())
