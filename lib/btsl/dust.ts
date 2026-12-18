/**
 * Relay dust floors by output type (Bitcoin Core, 3 sat/vB dust rate).
 * A schema `DUST_LIMIT` still applies: the effective floor is the greater of the two.
 */
import type { BTSLDocument, BTSLOutput, BTSLSchema } from './types';
import { classifyScriptPubKey, type OutputClass } from './pq';

export const RELAY_DUST_SATS: Record<OutputClass, bigint> = {
  P2PKH: BigInt(546),
  P2SH: BigInt(540),
  P2WPKH: BigInt(294),
  P2WSH: BigInt(330),
  P2TR: BigInt(330),
  P2MR: BigInt(330),
  UNKNOWN_WITNESS: BigInt(546),
  UNKNOWN: BigInt(546),
};

export function explicitDustLimit(document: BTSLDocument, schema: BTSLSchema): bigint | null {
  let found: bigint | null = null;
  for (const c of document.consts) {
    if (c.name === 'DUST_LIMIT' && typeof c.value === 'number') found = BigInt(c.value);
  }
  for (const c of schema.consts ?? []) {
    if (c.name === 'DUST_LIMIT' && typeof c.value === 'number') found = BigInt(c.value);
  }
  return found;
}

export function relayDustForScript(script: Uint8Array | undefined): bigint {
  if (!script || script.length === 0) return RELAY_DUST_SATS.UNKNOWN;
  return RELAY_DUST_SATS[classifyScriptPubKey(script)];
}

/** Effective dust floor for one output. `fallback` is the legacy single constant (546). */
export function effectiveDustLimit(script: Uint8Array | undefined, declared: bigint | null, fallback: bigint): bigint {
  const typed = script && script.length > 0 ? relayDustForScript(script) : fallback;
  if (declared == null) return typed;
  return declared > typed ? declared : typed;
}
