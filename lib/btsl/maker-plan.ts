/**
 * One description of the PSBT fields the Maker writes and the generated JavaScript embeds.
 * Sequence, BIP-371 tap leaves, nonWitnessUtxo, and BIP-32 origins are decided here.
 */
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import type { BTSLDocument, BTSLInput, BTSLOutput, BTSLSchema, BoundParams, ResolvedUTXO } from './types';
import { compileScriptAsmToHex } from './script-compiler';
import { BTSL_NUMS_KEY_XONLY_HEX } from './script-output-pk';
import { detectScriptTypeFromSpk } from './api';
import { effectiveSequence, planLocktime } from './locktime';
import { findDuplicateOutpoints } from './utxo-binding';
import { tapLeafHash } from './pq';
import type { Bip32Origin } from './bip32-origin';
import { resolveBoundParamAddress } from './precise-weight';

let eccReady = false;
function ensureEcc(): void {
  if (!eccReady) {
    bitcoin.initEccLib(ecc);
    eccReady = true;
  }
}

export interface MakerBuildOptions {
  /** Set nLockTime to the current tip. Skipped when any input declares `sequence:`. Default off. */
  antiFeeSniping?: boolean;
  tipHeight?: number;
  /** Also attach the full previous transaction on segwit inputs. Default off. Legacy inputs always get it. */
  includeFullPrevTxForSegwit?: boolean;
  /** 0 is the default. 2 rewrites the exported bytes to BIP-370. */
  psbtVersion?: 0 | 2;
  attachSchemaDigest?: boolean;
  schemaSource?: string;
  /** Extra witness bytes added to the fee estimate only (PQ signatures). Default 0. */
  pqWitnessExtraBytes?: number;
}

export interface PlannedBip32 {
  masterFingerprintHex: string;
  pubkeyHex: string;
  path: string;
  taproot: boolean;
  leafHashesHex: string[];
}

export interface PlannedInput {
  sequence: number;
  /** Legacy inputs carry nonWitnessUtxo and not witnessUtxo. */
  legacy: boolean;
  nonWitnessUtxoHex?: string;
  witnessScriptHex?: string;
  tapInternalKeyHex?: string;
  tapLeafScript?: { leafVersion: number; scriptHex: string; controlBlockHex: string }[];
  bip32?: PlannedBip32[];
}

export interface PlannedOutput {
  bip32?: PlannedBip32[];
}

export interface MakerFieldPlan {
  locktime: number;
  locktimeNote?: string;
  inputs: PlannedInput[];
  outputs: PlannedOutput[];
}

export interface PreparedMaker {
  bound: BoundParams;
  options: MakerBuildOptions;
}

function cloneBound(bound: BoundParams): BoundParams {
  const out: BoundParams = {};
  for (const [k, v] of Object.entries(bound)) {
    const resolved =
      v.resolved && typeof v.resolved === 'object' ? { ...v.resolved } : v.resolved;
    out[k] = { ...v, resolved, bip32: v.bip32 ? { ...v.bip32 } : undefined };
  }
  return out;
}

function utxoParamName(input: BTSLInput): string {
  return input.utxoRef.replace(/^@/, '').replace(/\.[a-z]+$/, '');
}

export function resolvedUtxo(bound: BoundParams, paramName: string): ResolvedUTXO | null {
  const param = bound[paramName];
  if (!param?.resolved || typeof param.resolved !== 'object' || !('txid' in param.resolved)) return null;
  return param.resolved as ResolvedUTXO;
}

const NATIVE_CHAIN_TYPE: Record<string, ResolvedUTXO['scriptType']> = {
  NATIVE_P2PKH: 'P2PKH',
  NATIVE_P2WPKH: 'P2WPKH',
  NATIVE_P2TR_KEY: 'P2TR',
};

/**
 * Typed `NATIVE` inputs are normative (spec `single_input`). A mismatch is refused
 * with the same I-1 wording the Checker uses. Untyped inputs infer the chain type.
 */
export function assertNativeInputMatchesChain(input: BTSLInput, scriptPubKey: string): void {
  const chainType = detectScriptTypeFromSpk(scriptPubKey);
  const expected = input.type ? NATIVE_CHAIN_TYPE[input.type] : undefined;
  if (expected && chainType !== expected) {
    throw new Error(
      `BTSL_ERR_01: Input ${input.index}: declared ${input.type} but chain UTXO is ${chainType}. Bind a ${expected} UTXO, or update the schema to the matching NATIVE type, or omit native_input_type.`
    );
  }
  // A declared segwit input must not be written as witnessUtxo on a legacy P2PKH output.
  if (input.type && input.type !== 'NATIVE_P2PKH' && chainType === 'P2PKH') {
    throw new Error(
      `BTSL_ERR_01: Input ${input.index}: declared ${input.type} but chain UTXO is P2PKH. Bind a matching UTXO, or update the schema to NATIVE P2PKH, or omit native_input_type.`
    );
  }
}

function isSegwitInput(input: BTSLInput, spk: string): boolean {
  const chainType = detectScriptTypeFromSpk(spk);
  if (input.type === 'NATIVE_P2PKH') return false;
  if (!input.type) return chainType !== 'P2PKH';
  return chainType !== 'P2PKH';
}

function needsPrevTx(input: BTSLInput, spk: string, includeSegwit: boolean): boolean {
  if (!isSegwitInput(input, spk)) return true;
  return includeSegwit;
}

export async function prepareMakerContext(
  document: BTSLDocument,
  schema: BTSLSchema,
  bound: BoundParams,
  options: MakerBuildOptions = {},
  deps?: {
    fetchPrevTx?: (txid: string) => Promise<Uint8Array>;
    fetchTipHeight?: () => Promise<number>;
  }
): Promise<PreparedMaker> {
  const next = cloneBound(bound);
  const includeSegwit = Boolean(options.includeFullPrevTxForSegwit);
  const fetchPrev = deps?.fetchPrevTx;
  for (const input of schema.inputs) {
    const utxo = resolvedUtxo(next, utxoParamName(input));
    if (!utxo) continue;
    assertNativeInputMatchesChain(input, utxo.scriptPubKey);
    if (!needsPrevTx(input, utxo.scriptPubKey, includeSegwit)) continue;
    if (utxo.prevTxHex) continue;
    if (!fetchPrev) {
      throw new Error(
        `BTSL_ERR_05: full previous transaction required for ${utxo.txid}:${utxo.vout} and none is available`
      );
    }
    const raw = await fetchPrev(utxo.txid);
    utxo.prevTxHex = Buffer.from(raw).toString('hex');
  }

  const opts: MakerBuildOptions = { ...options };
  if (opts.antiFeeSniping && opts.tipHeight === undefined) {
    if (!deps?.fetchTipHeight) throw new Error('BTSL_ERR_05: anti-fee-sniping needs the current block height');
    opts.tipHeight = await deps.fetchTipHeight();
  }
  return { bound: next, options: opts };
}

function internalKey(defKey: string | undefined): Buffer {
  if (!defKey || defKey === 'NUMS_KEY') return Buffer.from(BTSL_NUMS_KEY_XONLY_HEX, 'hex');
  const hex = defKey.replace(/^0x/i, '').trim();
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) throw new Error('BTSL_ERR_04c: P2TR internal_key must be NUMS_KEY or 32-byte x-only hex');
  return buf;
}

function compileTapLeaf(
  document: BTSLDocument,
  input: BTSLInput,
  bound: BoundParams,
  network: bitcoin.Network
): { internalKey: Buffer; leaf: Buffer; leafVersion: number; controlBlock: Buffer } {
  if (!input.scriptDef) {
    throw new Error(`BTSL_ERR_10: input ${input.index} is a Taproot script-path spend without a script definition`);
  }
  const def = document.scriptDefs.find((d) => d.name === input.scriptDef);
  if (!def || def.type !== 'P2TR') {
    throw new Error(`BTSL_ERR_10: SCRIPT_DEFS ${input.scriptDef ?? ''} is not a P2TR definition`);
  }
  const path = input.scriptPath
    ? def.paths?.find((p) => p.name === input.scriptPath)
    : def.paths?.[0];
  if (!path) {
    throw new Error(`BTSL_ERR_10: Taproot path ${input.scriptPath ?? '(default)'} was not found on ${def.name}`);
  }
  let leafHex: string;
  try {
    leafHex = compileScriptAsmToHex(
      { name: def.name, type: 'P2WSH', asm: path.asm },
      bound,
      input.scriptParams
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`BTSL_ERR_10: failed to compile Taproot leaf ${def.name}: ${msg}`);
  }
  const leaf = Buffer.from(leafHex, 'hex');
  const key = internalKey(def.internalKey);
  ensureEcc();
  const payment = bitcoin.payments.p2tr({
    internalPubkey: key,
    scriptTree: { output: leaf, version: path.leafVersion },
    redeem: { output: leaf, redeemVersion: path.leafVersion },
    network,
  });
  const control = payment.witness?.[payment.witness.length - 1];
  if (!control || control.length < 33) {
    throw new Error(`BTSL_ERR_10: could not build the Taproot control block for ${def.name}`);
  }
  return { internalKey: key, leaf, leafVersion: path.leafVersion, controlBlock: Buffer.from(control) };
}

function originPubkey(origin: Bip32Origin, taproot: boolean): { pubkey: Buffer; leafReady: boolean } | null {
  const raw = origin.pubkey?.replace(/^0x/i, '').trim();
  if (!raw) return null;
  const buf = Buffer.from(raw, 'hex');
  if (taproot) {
    if (buf.length === 32) return { pubkey: buf, leafReady: true };
    if (buf.length === 33 && (buf[0] === 0x02 || buf[0] === 0x03)) return { pubkey: buf.subarray(1), leafReady: true };
    throw new Error('BTSL_ERR_04e: Taproot BIP-32 pubkey must be x-only or compressed');
  }
  if (buf.length !== 33) throw new Error('BTSL_ERR_04e: BIP-32 pubkey must be 33-byte compressed');
  return { pubkey: buf, leafReady: true };
}

function plannedBip32(origin: Bip32Origin | undefined, taproot: boolean, leafHash?: Uint8Array): PlannedBip32[] | undefined {
  if (!origin) return undefined;
  const pk = originPubkey(origin, taproot);
  if (!pk) return undefined;
  return [
    {
      masterFingerprintHex: origin.masterFingerprint.toLowerCase(),
      pubkeyHex: Buffer.from(pk.pubkey).toString('hex'),
      path: origin.path,
      taproot,
      leafHashesHex: leafHash ? [Buffer.from(leafHash).toString('hex')] : [],
    },
  ];
}

function outputParamKey(output: BTSLOutput): string | undefined {
  const addr = output.address ?? '';
  if (!addr.startsWith('@')) return undefined;
  return addr.replace(/^@/, '').replace(/\.[a-z]+$/, '').split('.')[0];
}

export function planMakerFields(
  document: BTSLDocument,
  schema: BTSLSchema,
  bound: BoundParams,
  network: bitcoin.Network,
  options: MakerBuildOptions = {}
): MakerFieldPlan {
  const seen: { txid: string; vout: number }[] = [];
  for (const input of schema.inputs) {
    const utxo = resolvedUtxo(bound, utxoParamName(input));
    if (!utxo) continue;
    seen.push({ txid: utxo.txid, vout: utxo.vout });
    if (detectScriptTypeFromSpk(utxo.scriptPubKey) === 'P2MR') {
      throw new Error(
        `BTSL_ERR_04c: input ${input.index} spends a P2MR output (BIP-360 draft). Spending is not supported.`
      );
    }
  }
  const dups = findDuplicateOutpoints(seen);
  if (dups.length > 0) {
    throw new Error(`BTSL_ERR_12: duplicate outpoint ${dups.join(', ')}`);
  }

  const lock = planLocktime({
    antiFeeSniping: Boolean(options.antiFeeSniping),
    tipHeight: options.tipHeight,
    inputSequences: schema.inputs.map((i) => i.sequence),
  });

  const inputs: PlannedInput[] = schema.inputs.map((input) => {
    const utxo = resolvedUtxo(bound, utxoParamName(input));
    const sequence = effectiveSequence(input.sequence, lock.locktimeEnabled);
    const planned: PlannedInput = { sequence, legacy: false };

    if (input.type === 'UNLOCK_P2WSH') {
      if (!input.scriptDef) {
        throw new Error(`BTSL_ERR_10: input ${input.index} is UNLOCK_P2WSH without a script definition`);
      }
      const def = document.scriptDefs.find((d) => d.name === input.scriptDef);
      if (!def) throw new Error(`BTSL_ERR_10: SCRIPT_DEFS ${input.scriptDef} was not found`);
      try {
        planned.witnessScriptHex = compileScriptAsmToHex(def, bound, input.scriptParams);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(`BTSL_ERR_10: failed to compile witness script ${input.scriptDef}: ${msg}`);
      }
    }

    let leafHash: Uint8Array | undefined;
    if (input.type === 'UNLOCK_P2TR_SCRIPT') {
      const tap = compileTapLeaf(document, input, bound, network);
      leafHash = tapLeafHash(tap.leafVersion, tap.leaf);
      planned.tapInternalKeyHex = tap.internalKey.toString('hex');
      planned.tapLeafScript = [
        {
          leafVersion: tap.leafVersion,
          scriptHex: tap.leaf.toString('hex'),
          controlBlockHex: tap.controlBlock.toString('hex'),
        },
      ];
    }

    if (!utxo) return planned;

    assertNativeInputMatchesChain(input, utxo.scriptPubKey);
    const legacy = !isSegwitInput(input, utxo.scriptPubKey);
    planned.legacy = legacy;
    const wantPrev = needsPrevTx(input, utxo.scriptPubKey, Boolean(options.includeFullPrevTxForSegwit));
    if (wantPrev) {
      if (!utxo.prevTxHex) {
        throw new Error(
          `BTSL_ERR_05: full previous transaction required for ${utxo.txid}:${utxo.vout}`
        );
      }
      planned.nonWitnessUtxoHex = utxo.prevTxHex.replace(/^0x/i, '').toLowerCase();
    }

    const origin = bound[utxoParamName(input)]?.bip32;
    const taproot =
      input.type === 'UNLOCK_P2TR_SCRIPT' ||
      input.type === 'NATIVE_P2TR_KEY' ||
      detectScriptTypeFromSpk(utxo.scriptPubKey) === 'P2TR';
    planned.bip32 = plannedBip32(origin, taproot, leafHash);
    return planned;
  });

  const outputs: PlannedOutput[] = schema.outputs.map((output) => {
    const key = outputParamKey(output);
    const origin = key ? bound[key]?.bip32 : undefined;
    const addr = key ? (resolveBoundParamAddress(bound, key) ?? '') : '';
    const scriptType = key ? resolvedUtxo(bound, key)?.scriptType : undefined;
    const taproot =
      scriptType === 'P2TR' || addr.startsWith('bc1p') || addr.startsWith('tb1p');
    return { bip32: plannedBip32(origin, taproot) };
  });

  return { locktime: lock.locktime, locktimeNote: lock.note, inputs, outputs };
}

export function bip32Update(items: PlannedBip32[] | undefined): {
  bip32Derivation?: { masterFingerprint: Buffer; pubkey: Buffer; path: string }[];
  tapBip32Derivation?: { masterFingerprint: Buffer; pubkey: Buffer; path: string; leafHashes: Buffer[] }[];
} {
  if (!items?.length) return {};
  const plain = items.filter((i) => !i.taproot);
  const tap = items.filter((i) => i.taproot);
  return {
    bip32Derivation: plain.length
      ? plain.map((i) => ({
          masterFingerprint: Buffer.from(i.masterFingerprintHex, 'hex'),
          pubkey: Buffer.from(i.pubkeyHex, 'hex'),
          path: i.path,
        }))
      : undefined,
    tapBip32Derivation: tap.length
      ? tap.map((i) => ({
          masterFingerprint: Buffer.from(i.masterFingerprintHex, 'hex'),
          pubkey: Buffer.from(i.pubkeyHex, 'hex'),
          path: i.path,
          leafHashes: i.leafHashesHex.map((h) => Buffer.from(h, 'hex')),
        }))
      : undefined,
  };
}
