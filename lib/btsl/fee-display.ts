/** Fee rate and fee share of total input value (Coldcard warns above 5%, rejects above 10% by default). */

export interface FeePresentation {
  feeRateSatVb: string;
  /** Fraction of input value, e.g. "0.0123". */
  feeShare: string;
  feeSharePct: string;
  feeShareWarning?: 'notice' | 'high';
}

export function presentFee(fee: bigint, sumInputs: bigint, vsize: number): FeePresentation {
  const feeRateSatVb = vsize > 0 ? (Number(fee) / vsize).toFixed(2) : '0.00';
  if (sumInputs <= BigInt(0)) {
    return { feeRateSatVb, feeShare: '0', feeSharePct: '0.00%' };
  }
  const bps = Number((fee * BigInt(10000)) / sumInputs);
  const warning: FeePresentation['feeShareWarning'] =
    bps >= 1000 ? 'high' : bps >= 500 ? 'notice' : undefined;
  return {
    feeRateSatVb,
    feeShare: (bps / 10000).toFixed(4),
    feeSharePct: (bps / 100).toFixed(2) + '%',
    feeShareWarning: warning,
  };
}
