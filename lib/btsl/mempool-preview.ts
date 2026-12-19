/**
 * mempool.space transaction preview reads PSBT_GLOBAL_UNSIGNED_TX (0x00).
 * PSBT v2 omits that field, so the preview link always uses the v0 encoding.
 */
export function mempoolPreviewHex(result: {
  psbtHex?: string;
  previewPsbtHex?: string;
}): string | undefined {
  const hex = (result.previewPsbtHex ?? result.psbtHex)?.trim();
  return hex ? hex : undefined;
}
