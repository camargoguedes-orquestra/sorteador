// Entrada do pacote: expõe só o necessário para verificar assinaturas do drand (quicknet).
import { bls12_381 } from '@noble/curves/bls12-381';
import { sha256 } from '@noble/hashes/sha256';
const DST = 'BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_';
// Verifica a assinatura "unchained" G1 (RFC 9380) de uma rodada: mensagem = sha256(uint64_be(rodada)).
export function verificarAssinaturaQuicknet(rodada, assinaturaHex, chavePublicaHex) {
    const msg = new Uint8Array(8);
    new DataView(msg.buffer).setBigUint64(0, BigInt(rodada), false);
    const ponto = bls12_381.G1.hashToCurve(sha256(msg), { DST });
    return bls12_381.verifyShortSignature(assinaturaHex, ponto, chavePublicaHex);
}
