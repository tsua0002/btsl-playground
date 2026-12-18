/**
 * BBQr (Coinkite) split/join using hex encoding (`H`).
 * No zlib dependency: encoding `Z` is intentionally not produced.
 * Frames use an 8-character header and at most 2000 hex digits so a version-27 QR can hold each one.
 */

const MAX_HEX = 2000;
const HEADER = /^B\$([H2Z])([A-Z0-9])([0-9A-Z]{2})([0-9A-Z]{2})([0-9A-F]*)$/;

function toBase36(n: number, width: number): string {
  if (n < 0 || n >= 36 ** width) throw new Error('BBQr part count out of range');
  return n.toString(36).toUpperCase().padStart(width, '0');
}

function fromBase36(s: string): number {
  return parseInt(s, 36);
}

/** Split hex into equal even-length chunks (final chunk may be shorter). */
export function splitHexPayload(hex: string, maxHex = MAX_HEX): string[] {
  const upper = hex.toUpperCase();
  if (upper.length % 2 !== 0) throw new Error('BBQr hex payload must be an even number of digits');
  if (upper.length <= maxHex) return [upper];
  let parts = Math.ceil(upper.length / maxHex);
  let size = maxHex;
  for (;;) {
    const raw = Math.ceil(upper.length / parts);
    const even = raw + (raw % 2);
    if (even <= maxHex) {
      size = even;
      break;
    }
    parts += 1;
    if (parts > 1296) throw new Error('BBQr file is too large');
  }
  const out: string[] = [];
  for (let i = 0; i < upper.length; i += size) out.push(upper.slice(i, i + size));
  return out;
}

/** One BBQr text frame per part. File type `P` is a PSBT. */
function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex.toUpperCase();
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function encodeBbqr(bytes: Uint8Array, fileType = 'P'): string[] {
  if (fileType.length !== 1) throw new Error('BBQr file type must be one character');
  const parts = splitHexPayload(bytesToHex(bytes));
  const total = toBase36(parts.length, 2);
  return parts.map((part, i) => `B$H${fileType}${total}${toBase36(i, 2)}${part}`);
}

export function decodeBbqr(frames: string[]): Uint8Array {
  if (frames.length === 0) throw new Error('BBQr: no frames');
  const parsed = frames.map((frame) => {
    const m = frame.trim().toUpperCase().match(HEADER);
    if (!m) throw new Error('BBQr: frame header is not valid');
    if (m[1] !== 'H') throw new Error(`BBQr: encoding ${m[1]} is not implemented (hex only)`);
    return { fileType: m[2], total: fromBase36(m[3]), index: fromBase36(m[4]), hex: m[5] };
  });
  const total = parsed[0].total;
  const fileType = parsed[0].fileType;
  if (parsed.length !== total) throw new Error(`BBQr: expected ${total} frames, got ${parsed.length}`);
  const slots: string[] = new Array(total);
  for (const p of parsed) {
    if (p.total !== total || p.fileType !== fileType) throw new Error('BBQr: frames disagree on header');
    if (p.index < 0 || p.index >= total || slots[p.index]) throw new Error('BBQr: bad or duplicate part index');
    if (p.hex.length % 2 !== 0) throw new Error('BBQr: odd hex length');
    slots[p.index] = p.hex;
  }
  return hexToBytes(slots.join(''));
}
