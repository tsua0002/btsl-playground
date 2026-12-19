/** Anti-fee-sniping nLockTime. Skipped entirely when any input declares `sequence:`. */

export const SEQ_FINAL = 0xffffffff;
export const SEQ_LOCKTIME_NO_RBF = 0xfffffffe;
const LOCKTIME_THRESHOLD = 500_000_000;

export interface LocktimePlan {
  locktime: number;
  /** True when nSequence should be 0xfffffffe on inputs that do not set `sequence:`. */
  locktimeEnabled: boolean;
  hasExplicitSequence: boolean;
  note?: string;
}

export function effectiveSequence(schemaSequence: number | undefined, locktimeEnabled: boolean): number {
  if (schemaSequence !== undefined) return schemaSequence >>> 0;
  return locktimeEnabled ? SEQ_LOCKTIME_NO_RBF : SEQ_FINAL;
}

export function planLocktime(args: {
  antiFeeSniping: boolean;
  tipHeight?: number;
  inputSequences: (number | undefined)[];
}): LocktimePlan {
  const hasExplicitSequence = args.inputSequences.some((s) => s !== undefined);
  if (!args.antiFeeSniping) {
    return { locktime: 0, locktimeEnabled: false, hasExplicitSequence };
  }
  if (hasExplicitSequence) {
    return {
      locktime: 0,
      locktimeEnabled: false,
      hasExplicitSequence,
      note: 'Anti-fee-sniping nLockTime skipped because an input sets sequence:',
    };
  }
  const tip = args.tipHeight;
  if (tip === undefined || !Number.isInteger(tip) || tip < 0 || tip >= LOCKTIME_THRESHOLD) {
    throw new Error('BTSL_ERR_05: anti-fee-sniping needs the current block height');
  }
  return {
    locktime: tip,
    locktimeEnabled: true,
    hasExplicitSequence: false,
    note: `nLockTime set to block height ${tip} (anti-fee-sniping). nSequence is ${SEQ_LOCKTIME_NO_RBF} so the locktime is enforced and RBF is not signaled.`,
  };
}

export function assertLocktimeSane(locktime: number, tipHeight: number): void {
  if (locktime !== 0 && locktime < LOCKTIME_THRESHOLD && locktime > tipHeight) {
    throw new Error(`locktime ${locktime} is above tip ${tipHeight}: transaction not yet final`);
  }
}
