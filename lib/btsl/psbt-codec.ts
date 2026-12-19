/**
 * PSBT export helpers: proprietary BTSL schema digest, v0 ↔ v2, unknown-field preservation.
 * v0 stays the default. Conversion rewrites only the keys BIP-370 moves; every other key is copied.
 */
import { sha256 } from '@noble/hashes/sha2';
import * as bitcoin from 'bitcoinjs-lib';

const PSBT_MAGIC = [0x70, 0x73, 0x62, 0x74, 0xff];
const BTSL_ID = [0x42, 0x54, 0x53, 0x4c];
const SUBTYPE_SCHEMA_SHA256 = 0x00;

export interface PsbtMapEntry {
  key: Uint8Array;
  value: Uint8Array;
}

export function schemaDigest(schemaSource: string): Uint8Array {
  return sha256(new TextEncoder().encode(schemaSource.replace(/\r\n/g, '\n')));
}

/** PSBT_GLOBAL_PROPRIETARY key: 0xFC | compact-size(4) | "BTSL" | subtype 0x00. */
export function btslSchemaProprietaryKey(): Uint8Array {
  return Uint8Array.from([0xfc, 0x04, ...BTSL_ID, SUBTYPE_SCHEMA_SHA256]);
}

export function decodePsbtPayload(payload: string): Uint8Array {
  const t = payload.trim().replace(/\s/g, '');
  if (!t) throw new Error('BTSL_ERR_00: empty PSBT');
  const bytes = /^[0-9a-fA-F]+$/.test(t) && t.length % 2 === 0
    ? Uint8Array.from(Buffer.from(t, 'hex'))
    : Uint8Array.from(Buffer.from(t, 'base64'));
  if (bytes.length < 5 || !PSBT_MAGIC.every((b, i) => bytes[i] === b)) {
    throw new Error('BTSL_ERR_00: not a PSBT (missing magic)');
  }
  return bytes;
}

function readVarint(b: Uint8Array, o: number): [number, number] {
  const x = b[o];
  if (x < 0xfd) return [x, o + 1];
  if (x === 0xfd) {
    if (o + 3 > b.length) throw new Error('BTSL_ERR_00: truncated PSBT varint');
    return [b[o + 1] | (b[o + 2] << 8), o + 3];
  }
  if (x === 0xfe) {
    if (o + 5 > b.length) throw new Error('BTSL_ERR_00: truncated PSBT varint');
    const n = b[o + 1] | (b[o + 2] << 8) | (b[o + 3] << 16) | (b[o + 4] << 24);
    return [n >>> 0, o + 5];
  }
  throw new Error('BTSL_ERR_00: PSBT varint too large');
}

function writeVarint(n: number): number[] {
  if (n < 0xfd) return [n];
  if (n <= 0xffff) return [0xfd, n & 0xff, n >> 8];
  return [0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff];
}

export function readPsbtMaps(bytes: Uint8Array): PsbtMapEntry[][] {
  if (bytes.length < 5 || !PSBT_MAGIC.every((b, i) => bytes[i] === b)) {
    throw new Error('BTSL_ERR_00: not a PSBT');
  }
  const maps: PsbtMapEntry[][] = [];
  let o = 5;
  while (o < bytes.length) {
    const entries: PsbtMapEntry[] = [];
    for (;;) {
      const [kl, o1] = readVarint(bytes, o);
      if (kl === 0) {
        o = o1;
        break;
      }
      if (o1 + kl > bytes.length) throw new Error('BTSL_ERR_00: truncated PSBT key');
      const key = bytes.slice(o1, o1 + kl);
      const [vl, o2] = readVarint(bytes, o1 + kl);
      if (o2 + vl > bytes.length) throw new Error('BTSL_ERR_00: truncated PSBT value');
      entries.push({ key, value: bytes.slice(o2, o2 + vl) });
      o = o2 + vl;
    }
    maps.push(entries);
    if (maps.length > 1 && o >= bytes.length) break;
  }
  if (maps.length === 0) throw new Error('BTSL_ERR_00: PSBT has no maps');
  return maps;
}

function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function encodeMap(entries: PsbtMapEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => cmpBytes(a.key, b.key));
  const parts: number[] = [];
  for (const e of sorted) {
    parts.push(...writeVarint(e.key.length), ...e.key, ...writeVarint(e.value.length), ...e.value);
  }
  parts.push(0);
  return Uint8Array.from(parts);
}

function encodePsbt(maps: PsbtMapEntry[][]): Uint8Array {
  const body = maps.map(encodeMap);
  const len = PSBT_MAGIC.length + body.reduce((n, m) => n + m.length, 0);
  const out = new Uint8Array(len);
  out.set(PSBT_MAGIC, 0);
  let o = PSBT_MAGIC.length;
  for (const m of body) {
    out.set(m, o);
    o += m.length;
  }
  return out;
}

function findEntry(entries: PsbtMapEntry[], type: number): PsbtMapEntry | undefined {
  return entries.find((e) => e.key.length === 1 && e.key[0] === type);
}

function withoutTypes(entries: PsbtMapEntry[], types: number[]): PsbtMapEntry[] {
  const drop = new Set(types);
  return entries.filter((e) => !(e.key.length === 1 && drop.has(e.key[0])));
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function readU32(b: Uint8Array): number {
  if (b.length !== 4) throw new Error('BTSL_ERR_00: expected 4-byte PSBT integer');
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);
}

function u64le(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

function readU64(b: Uint8Array): bigint {
  if (b.length !== 8) throw new Error('BTSL_ERR_00: expected 8-byte PSBT amount');
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(0, true);
}

function compactSize(n: number): Uint8Array {
  return Uint8Array.from(writeVarint(n));
}

function readCompact(b: Uint8Array): number {
  const [n, o] = readVarint(b, 0);
  if (o !== b.length) throw new Error('BTSL_ERR_00: compact size has trailing bytes');
  return n;
}

export function psbtVersionOf(bytes: Uint8Array): 0 | 2 {
  const maps = readPsbtMaps(bytes);
  const ver = findEntry(maps[0], 0xfb);
  if (ver) {
    const n = readU32(ver.value);
    if (n === 2) return 2;
    if (n === 0) return 0;
    throw new Error(`BTSL_ERR_00: unsupported PSBT version ${n}`);
  }
  if (findEntry(maps[0], 0x00)) return 0;
  if (findEntry(maps[0], 0x02)) return 2;
  return 0;
}

export function readBtslSchemaDigest(bytes: Uint8Array): Uint8Array | undefined {
  const maps = readPsbtMaps(bytes);
  const want = btslSchemaProprietaryKey();
  const hit = maps[0].find((e) => sameBytes(e.key, want));
  return hit?.value;
}

function upsert(entries: PsbtMapEntry[], key: Uint8Array, value: Uint8Array): PsbtMapEntry[] {
  const rest = entries.filter((e) => !sameBytes(e.key, key));
  rest.push({ key, value });
  return rest;
}

export function upsertGlobalProprietary(bytes: Uint8Array, key: Uint8Array, value: Uint8Array): Uint8Array {
  const maps = readPsbtMaps(bytes);
  maps[0] = upsert(maps[0], key, value);
  return encodePsbt(maps);
}

function txFromV0(global: PsbtMapEntry[]): bitcoin.Transaction {
  const raw = findEntry(global, 0x00);
  if (!raw) throw new Error('BTSL_ERR_00: PSBT v0 is missing the unsigned transaction');
  return bitcoin.Transaction.fromBuffer(Buffer.from(raw.value));
}

export function convertPsbtVersion(bytes: Uint8Array, target: 0 | 2): Uint8Array {
  const current = psbtVersionOf(bytes);
  if (current === target) return bytes;
  const maps = readPsbtMaps(bytes);
  if (target === 2) return v0ToV2(maps);
  return v2ToV0(maps);
}

function v0ToV2(maps: PsbtMapEntry[][]): Uint8Array {
  const tx = txFromV0(maps[0]);
  if (maps.length !== 1 + tx.ins.length + tx.outs.length) {
    throw new Error('BTSL_ERR_00: PSBT map count does not match the unsigned transaction');
  }
  const global = withoutTypes(maps[0], [0x00, 0xfb]);
  global.push({ key: Uint8Array.of(0x02), value: u32le(tx.version) });
  if (tx.locktime !== 0) global.push({ key: Uint8Array.of(0x03), value: u32le(tx.locktime) });
  global.push({ key: Uint8Array.of(0x04), value: compactSize(tx.ins.length) });
  global.push({ key: Uint8Array.of(0x05), value: compactSize(tx.outs.length) });
  global.push({ key: Uint8Array.of(0xfb), value: u32le(2) });

  const inputs: PsbtMapEntry[][] = [];
  for (let i = 0; i < tx.ins.length; i++) {
    const inp = tx.ins[i];
    const txid = Buffer.from(inp.hash).reverse();
    const entries = [...maps[1 + i]];
    entries.push({ key: Uint8Array.of(0x0e), value: txid });
    entries.push({ key: Uint8Array.of(0x0f), value: u32le(inp.index) });
    const sequence = inp.sequence ?? 0xffffffff;
    if (sequence !== 0xffffffff) entries.push({ key: Uint8Array.of(0x10), value: u32le(sequence) });
    inputs.push(entries);
  }
  const outputs: PsbtMapEntry[][] = [];
  for (let i = 0; i < tx.outs.length; i++) {
    const out = tx.outs[i];
    const entries = [...maps[1 + tx.ins.length + i]];
    entries.push({ key: Uint8Array.of(0x03), value: u64le(out.value) });
    entries.push({ key: Uint8Array.of(0x04), value: Buffer.from(out.script) });
    outputs.push(entries);
  }
  return encodePsbt([global, ...inputs, ...outputs]);
}

function v2ToV0(maps: PsbtMapEntry[][]): Uint8Array {
  const global = maps[0];
  const versionEntry = findEntry(global, 0x02);
  const countIn = findEntry(global, 0x04);
  const countOut = findEntry(global, 0x05);
  if (!versionEntry || !countIn || !countOut) {
    throw new Error('BTSL_ERR_00: PSBT v2 is missing version or input/output counts');
  }
  const nIn = readCompact(countIn.value);
  const nOut = readCompact(countOut.value);
  if (maps.length !== 1 + nIn + nOut) throw new Error('BTSL_ERR_00: PSBT v2 map count mismatch');
  const lockEntry = findEntry(global, 0x03);
  const tx = new bitcoin.Transaction();
  tx.version = readU32(versionEntry.value);
  tx.locktime = lockEntry ? readU32(lockEntry.value) : 0;

  for (let i = 0; i < nIn; i++) {
    const entries = maps[1 + i];
    const txid = findEntry(entries, 0x0e);
    const vout = findEntry(entries, 0x0f);
    if (!txid || txid.value.length !== 32 || !vout) {
      throw new Error(`BTSL_ERR_00: PSBT v2 input ${i} is missing previous outpoint`);
    }
    const sequence = findEntry(entries, 0x10);
    tx.addInput(
      Buffer.from(txid.value).reverse(),
      readU32(vout.value),
      sequence ? readU32(sequence.value) : 0xffffffff,
      Buffer.alloc(0)
    );
  }
  for (let i = 0; i < nOut; i++) {
    const entries = maps[1 + nIn + i];
    const amount = findEntry(entries, 0x03);
    const script = findEntry(entries, 0x04);
    if (!amount || !script) throw new Error(`BTSL_ERR_00: PSBT v2 output ${i} is missing amount or script`);
    tx.addOutput(Buffer.from(script.value), readU64(amount.value));
  }

  const globalV0 = withoutTypes(global, [0x02, 0x03, 0x04, 0x05, 0x06, 0xfb]);
  globalV0.push({ key: Uint8Array.of(0x00), value: tx.toBuffer() });
  const inputs = [];
  for (let i = 0; i < nIn; i++) inputs.push(withoutTypes(maps[1 + i], [0x0e, 0x0f, 0x10]));
  const outputs = [];
  for (let i = 0; i < nOut; i++) outputs.push(withoutTypes(maps[1 + nIn + i], [0x03, 0x04]));
  return encodePsbt([globalV0, ...inputs, ...outputs]);
}

export interface ExportPsbtOptions {
  target?: 0 | 2;
  attachSchemaDigest?: boolean;
  schemaSource?: string;
}

/** bitcoinjs v0 bytes → bytes the user downloads. Unknown keys are kept. */
export function finalizePsbtBytes(v0: Uint8Array, opts: ExportPsbtOptions = {}): Uint8Array {
  let bytes = v0;
  if (opts.attachSchemaDigest) {
    if (!opts.schemaSource) throw new Error('BTSL_ERR_00: schema source is required to attach the schema hash');
    bytes = upsertGlobalProprietary(bytes, btslSchemaProprietaryKey(), schemaDigest(opts.schemaSource));
  }
  const target = opts.target ?? 0;
  if (target === 2) bytes = convertPsbtVersion(bytes, 2);
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/** Browser download of the binary PSBT (Coldcard SD import expects a `.psbt` name). */
export function downloadPsbt(bytes: Uint8Array, name = 'btsl-unsigned.psbt'): void {
  const blob = new Blob([Buffer.from(bytes)], { type: 'application/octet-stream' });
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name.endsWith('.psbt') ? name : `${name}.psbt`;
  a.click();
  URL.revokeObjectURL(url);
}

export function psbtFilename(schemaName: string | undefined, version: 0 | 2): string {
  const safe = (schemaName ?? 'unsigned').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64);
  return version === 2 ? `btsl-${safe}.v2.psbt` : `btsl-${safe}.psbt`;
}
