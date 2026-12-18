/** Binding-time outpoint checks. Network I/O stays in the caller. */

export interface OutspendStatus {
  spent: boolean;
  txid?: string;
  vin?: number;
}

export function findDuplicateOutpoints(inputs: { txid: string; vout: number }[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const i of inputs) {
    const k = `${i.txid.toLowerCase()}:${i.vout}`;
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return [...dup];
}

export function outpointProblems(args: {
  txid: string;
  vout: number;
  spent: boolean;
  spentBy?: string;
  confirmations: number;
  minConfirmations: number;
}): string[] {
  const problems: string[] = [];
  if (args.spent) {
    problems.push(
      `${args.txid}:${args.vout} is already spent${args.spentBy ? ` by ${args.spentBy}` : ''}`
    );
  }
  if (args.confirmations < args.minConfirmations) {
    problems.push(
      `${args.txid}:${args.vout} has ${args.confirmations} confirmation(s), ${args.minConfirmations} required`
    );
  }
  return problems;
}

export function confirmationCount(args: {
  confirmed: boolean;
  blockHeight?: number;
  tipHeight: number;
}): number {
  if (!args.confirmed || args.blockHeight === undefined) return 0;
  return args.tipHeight - args.blockHeight + 1;
}
