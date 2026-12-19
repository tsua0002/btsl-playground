/**
 * Display-only hooks for post-quantum outputs.
 * BIP-360 (P2MR) is a draft: nothing here is treated as a spendable script.
 */
import { bech32m } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2';

export type OutputClass =
  | 'P2PKH'
  | 'P2SH'
  | 'P2WPKH'
  | 'P2WSH'
  | 'P2TR'
  | 'P2MR'
  | 'UNKNOWN_WITNESS'
  | 'UNKNOWN';

export function classifyScriptPubKey(spk: Uint8Array): OutputClass {
  if (spk.length === 25 && spk[0] === 0x76 && spk[1] === 0xa9 && spk[23] === 0x88 && spk[24] === 0xac) {
    return 'P2PKH';
  }
  if (spk.length === 23 && spk[0] === 0xa9 && spk[22] === 0x87) return 'P2SH';
  if (spk.length === 22 && spk[0] === 0x00 && spk[1] === 0x14) return 'P2WPKH';
  if (spk.length === 34 && spk[0] === 0x00 && spk[1] === 0x20) return 'P2WSH';
  if (spk.length === 34 && spk[0] === 0x51 && spk[1] === 0x20) return 'P2TR';
  if (spk.length === 34 && spk[0] === 0x52 && spk[1] === 0x20) return 'P2MR';
  if (spk.length >= 4 && spk[0] >= 0x51 && spk[0] <= 0x60) return 'UNKNOWN_WITNESS';
  return 'UNKNOWN';
}

export function segwitV2AddressFromHex(hex: string, hrp: 'bc' | 'tb' = 'bc'): string {
  const clean = hex.replace(/^0x/i, '').replace(/\s/g, '');
  const spk = new Uint8Array(clean.length / 2);
  for (let i = 0; i < spk.length; i++) spk[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return segwitV2Address(spk, hrp);
}

/** bech32m address for a witness v2 / 32-byte program (BIP-360 P2MR shape). */
export function segwitV2Address(spk: Uint8Array, hrp: 'bc' | 'tb' = 'bc'): string {
  if (classifyScriptPubKey(spk) !== 'P2MR') {
    throw new Error('not a witness v2 32-byte program');
  }
  return bech32m.encode(hrp, [2, ...bech32m.toWords(spk.slice(2))]);
}

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const t = sha256(new TextEncoder().encode(tag));
  const len = 64 + parts.reduce((a, p) => a + p.length, 0);
  const buf = new Uint8Array(len);
  buf.set(t, 0);
  buf.set(t, 32);
  let o = 64;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  return sha256(buf);
}

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  throw new Error('leaf script too long for this helper');
}

/** BIP-341 TapLeaf tagged hash. Also the leaf hash BIP-360 reuses. */
export function tapLeafHash(leafVersion: number, script: Uint8Array): Uint8Array {
  return taggedHash('TapLeaf', Uint8Array.of(leafVersion), compactSize(script.length), script);
}

/**
 * Witness-byte sizes from the current PQ signature drafts (not consensus).
 * ML-DSA-44 pk 1312 + sig 2420; ML-DSA-65 pk 1952 + sig 3309.
 * Callers add the leaf script and control block themselves.
 */
export const PQ_WITNESS_BYTES = {
  'ML-DSA-44': 1312 + 2420,
  'ML-DSA-65': 1952 + 3309,
} as const;

export function pqInputWitnessBytes(
  scheme: keyof typeof PQ_WITNESS_BYTES,
  leafLen: number,
  merkleDepth: number
): number {
  const controlBlock = 1 + 32 * merkleDepth;
  return PQ_WITNESS_BYTES[scheme] + leafLen + controlBlock;
}

/** Informational note for the output summary. Spending is unchanged. */
export function longExposureNote(cls: OutputClass, pubkeyRevealed: boolean): string | undefined {
  if (cls === 'P2MR') {
    return 'Experimental BIP-360 draft P2MR output (bc1z…). Display only — spends are refused.';
  }
  if (cls === 'P2TR') {
    return 'Taproot output key is visible on-chain (long-exposure note, BIP-360).';
  }
  if (pubkeyRevealed) {
    return 'This address also appears on an input (address reuse).';
  }
  return undefined;
}
