/** Optional BIP-32 origins carried in a `.params` file. */

export interface Bip32Origin {
  /** 4-byte master fingerprint, 8 hex chars. */
  masterFingerprint: string;
  /** Absolute path, `m/84'/0'/0'/0/0`. */
  path: string;
  /** Compressed (33-byte) or x-only (32-byte) pubkey hex. */
  pubkey?: string;
}

const PATH_RE = /^m(\/\d+'?)+$/;

export function normalizeBip32Path(path: string): string {
  const trimmed = path.trim();
  const withM = trimmed.startsWith('m/') ? trimmed : `m/${trimmed.replace(/^\//, '')}`;
  if (!PATH_RE.test(withM)) {
    throw new Error(`BTSL_ERR_04e: invalid BIP-32 path "${path}"`);
  }
  return withM;
}

/**
 * Annotations are not schema params. Supported lines:
 * `NAME.bip32=<8 hex fingerprint>/<path>`
 * `NAME.fingerprint=00112233` and `NAME.path=m/84'/0'/0'/0/0`
 * `NAME.pubkey=<hex>` when the param itself is not the pubkey.
 */
export function parseBip32Annotations(entries: Record<string, string>): Record<string, Bip32Origin> {
  const partial = new Map<string, { fingerprint?: string; path?: string; pubkey?: string }>();
  const touch = (name: string) => {
    let row = partial.get(name);
    if (!row) {
      row = {};
      partial.set(name, row);
    }
    return row;
  };

  for (const [rawKey, rawValue] of Object.entries(entries)) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    const m = key.match(/^([A-Za-z_][A-Za-z0-9_]*)\.(bip32|fingerprint|path|pubkey)$/);
    if (!m || !value) continue;
    const name = m[1];
    const row = touch(name);
    if (m[2] === 'pubkey') {
      row.pubkey = value.replace(/^0x/i, '');
      continue;
    }
    if (m[2] === 'fingerprint') {
      row.fingerprint = value.replace(/^0x/i, '').toLowerCase();
      continue;
    }
    if (m[2] === 'path') {
      row.path = value;
      continue;
    }
    const slash = value.indexOf('/');
    if (slash === -1) {
      throw new Error(`BTSL_ERR_04e: ${key} must be <fingerprint>/<path>`);
    }
    row.fingerprint = value.slice(0, slash).replace(/^0x/i, '').toLowerCase();
    row.path = value.slice(slash + 1);
  }

  const out: Record<string, Bip32Origin> = {};
  for (const [name, row] of partial) {
    if (!row.fingerprint && !row.path && !row.pubkey) continue;
    if (!row.fingerprint || !row.path) {
      throw new Error(`BTSL_ERR_04e: ${name} BIP-32 origin needs both a fingerprint and a path`);
    }
    if (!/^[0-9a-fA-F]{8}$/.test(row.fingerprint)) {
      throw new Error(`BTSL_ERR_04e: ${name} master fingerprint must be 4 bytes (8 hex chars)`);
    }
    out[name] = {
      masterFingerprint: row.fingerprint.toLowerCase(),
      path: normalizeBip32Path(row.path),
      pubkey: row.pubkey,
    };
  }
  return out;
}
