/**
 * Maker PSBT construction (same path as Card 3 Run).
 */

import {
  BTSLDocument,
  BoundParams,
  WorkflowContext,
  toPayloadHex,
} from './types';
import {
  buildConsts,
  collectInputValues,
  runCalcBlock,
  evaluateAsserts,
  checkImplicitBalance,
  checkDustOutputs,
  logWeightWarning,
  computeOutputAmounts,
} from './runtime-expr';
import { unsignedTxFromPsbt } from './workflow-utxo';
import {
  buildOutputScriptsForPreciseVsize,
  computePreciseTxMetrics,
  resolveBoundParamAddress,
} from './precise-weight';
import { detectTestnetFromBoundParams } from './network-detect';
import { buildOpReturnScript } from './op-return-script';
import { buildScriptOutputPkScript } from './script-output-pk';
import {
  bip32Update,
  planMakerFields,
  prepareMakerContext,
  type MakerBuildOptions,
} from './maker-plan';
import { detectScriptTypeFromSpk, fetchPrevTx, fetchTipHeight } from './api';
import { effectiveDustLimit, explicitDustLimit } from './dust';
import { presentFee } from './fee-display';
import { classifyScriptPubKey, longExposureNote, segwitV2Address } from './pq';
import { finalizePsbtBytes, readBtslSchemaDigest, toBase64, toHex } from './psbt-codec';

export type { MakerBuildOptions };

export interface PsbtOutputSummary {
  index: number;
  value: string;
  scriptPubKey?: string;
  role?: string;
  address?: string;
  dustLimitSats?: string;
  note?: string;
}

export interface PsbtSummary {
  inputs: Array<{ index: number; value: string; sequence?: number }>;
  outputs: PsbtOutputSummary[];
  fees: string;
  vsize: number;
  predictedTxid?: string;
  feeRateSatVb?: string;
  feeShare?: string;
  feeSharePct?: string;
  feeShareWarning?: 'notice' | 'high';
  locktime?: number;
  psbtVersion?: 0 | 2;
  schemaDigestHex?: string;
  pqWitnessExtraBytes?: number;
  changeMissingBip32?: boolean;
}

export interface BuildPsbtResult {
  success: boolean;
  psbtBase64?: string;
  psbtHex?: string;
  /** PSBT v0 hex for mempool.space preview. v2 export omits the unsigned transaction. */
  previewPsbtHex?: string;
  summary?: PsbtSummary;
  error?: {
    code: string;
    message: string;
  };
  logs: string[];
}

export async function buildSchemaPsbt(
  document: BTSLDocument,
  boundParams: BoundParams,
  workflowContext: WorkflowContext,
  schemaIndex: number,
  logs: string[],
  options: MakerBuildOptions = {}
): Promise<BuildPsbtResult> {
  const schema = document.schemas[schemaIndex];
  if (!schema) {
    throw new Error('BTSL_ERR_00: No schema found');
  }

  logs.push('[BTSL] ========================================');
  logs.push('[BTSL] Starting BTSL PSBT Construction');
  logs.push(`[BTSL] Schema: ${schema.name}`);
  logs.push('[BTSL] ========================================');

  const constsMapForWeight: Record<string, number | string> = {};
  for (const c of document.consts) {
    constsMapForWeight[c.name] = c.value;
  }
  for (const c of schema.consts ?? []) {
    constsMapForWeight[c.name] = c.value;
  }
  const getBoundAddress = (paramKey: string): string | undefined =>
    resolveBoundParamAddress(boundParams, paramKey);

  const bitcoin = await import('bitcoinjs-lib');
  const ecc = await import('tiny-secp256k1');
  bitcoin.initEccLib(ecc);
  const isTestnet = detectTestnetFromBoundParams(boundParams);
  const network = isTestnet ? bitcoin.networks.testnet : bitcoin.networks.bitcoin;
  logs.push(`[BTSL] Network detected: ${isTestnet ? 'TESTNET' : 'MAINNET'}`);

  const outputScripts = buildOutputScriptsForPreciseVsize(
    schema,
    constsMapForWeight,
    getBoundAddress,
    network,
    boundParams,
    document
  );
  const pqWitnessExtraBytes = Math.max(0, Math.floor(options.pqWitnessExtraBytes ?? 0));
  const { vsize, weight: txWeightWu } = computePreciseTxMetrics(
    schema.inputs,
    outputScripts,
    document,
    boundParams,
    pqWitnessExtraBytes
  );
  logs.push(`[BTSL] Precise vsize (BIP-141 template tx): ${vsize} vB, weight ${txWeightWu} wu`);

  const inputValues = collectInputValues(schema, boundParams);
  const sumInputs = inputValues.reduce((a, b) => a + b, BigInt(0));
  for (const input of schema.inputs) {
    const paramName = input.utxoRef.replace(/^@/, '');
    const param = boundParams[paramName];
    if (param?.resolved && typeof param.resolved === 'object' && 'value' in param.resolved) {
      const r = param.resolved as { txid: string; vout: number; value: number };
      logs.push(`[BTSL] Input ${input.index}: ${r.txid}:${r.vout} - ${r.value} sats`);
    }
  }
  logs.push(`[BTSL] Sum of inputs: ${sumInputs} sats`);

  logs.push('[BTSL] ----------------------------------------');
  logs.push('[BTSL] Phase 3 — Executing calc block');

  const logSink = { push: (s: string) => logs.push(s) };
  const consts = buildConsts(document, schema);

  let calcVars: Record<string, bigint>;
  try {
    calcVars = runCalcBlock(schema, document, boundParams, workflowContext, vsize, inputValues, {
      logs: logSink,
    });
  } catch (e) {
    logs.push(`[BTSL] calc error: ${e}`);
    throw e;
  }

  logs.push('[BTSL] ----------------------------------------');
  logs.push('[BTSL] Phase 4 — Building outputs');
  const outputValues = computeOutputAmounts(schema, consts, boundParams, calcVars);
  for (let oi = 0; oi < schema.outputs.length; oi++) {
    const output = schema.outputs[oi];
    const amt = outputValues[oi] ?? BigInt(0);
    const addrDisplay = output.address || output.type;
    logs.push(`[BTSL] Output ${output.index}: ${addrDisplay} - ${amt} sats`);
  }

  logs.push('[BTSL] ----------------------------------------');
  logs.push('[BTSL] Phase 5 — Validation (pre-PSBT)');

  const totalInputs = inputValues.reduce((a, b) => a + b, BigInt(0));
  const totalOutputs = outputValues.reduce((a, b) => a + b, BigInt(0));
  logs.push(`[BTSL] Total inputs: ${totalInputs} sats`);
  logs.push(`[BTSL] Total outputs: ${totalOutputs} sats`);

  if (!('fees' in calcVars) && totalOutputs > totalInputs) {
    throw new Error('BTSL_ERR_06: Outputs exceed inputs (no `fees` in calc for implicit balance)');
  }

  try {
    evaluateAsserts(schema, document, boundParams, workflowContext, vsize, inputValues, calcVars, {
      logs: logSink,
    });
  } catch (e) {
    throw e;
  }

  try {
    checkImplicitBalance(totalInputs, totalOutputs, calcVars, logSink);
  } catch (e) {
    throw e;
  }

  const dustLimit =
    typeof consts.DUST_LIMIT === 'bigint' ? consts.DUST_LIMIT : BigInt(Number(consts.DUST_LIMIT));
  const declaredDust = explicitDustLimit(document, schema);
  const perOutputDust = outputScripts.map((script, i) =>
    schema.outputs[i]?.type === 'OP_RETURN'
      ? BigInt(0)
      : effectiveDustLimit(script, declaredDust, dustLimit)
  );
  try {
    checkDustOutputs(schema, outputValues, dustLimit, logSink, perOutputDust);
  } catch (e) {
    throw e;
  }

  logWeightWarning(txWeightWu, logSink);

  const implicitFees = totalInputs - totalOutputs;

  logs.push('[BTSL] ========================================');
  logs.push('[BTSL] All audits passed');
  logs.push('[BTSL] Status: UNSIGNED — Ready for signing');
  logs.push('[BTSL] ========================================');

  // Same field plan the generated JavaScript embeds (sequence, BIP-371, nonWitnessUtxo, BIP-32).
  logs.push('[BTSL] Building PSBT (bitcoinjs-lib)...');

  const { Buffer } = await import('buffer');

  const prepared = await prepareMakerContext(document, schema, boundParams, options, {
    fetchPrevTx,
    fetchTipHeight,
  });
  const activeBound = prepared.bound;
  const plan = planMakerFields(document, schema, activeBound, network, prepared.options);
  if (plan.locktimeNote) logs.push(`[BTSL] ${plan.locktimeNote}`);
  if (pqWitnessExtraBytes > 0) {
    logs.push(
      `[BTSL] Fee estimate adds ${pqWitnessExtraBytes} witness bytes per segwit input (PQ size override; not placed in the unsigned PSBT)`
    );
  }

  const psbt = new bitcoin.Psbt({ network });
  psbt.setLocktime(plan.locktime);

  const inputAddresses: string[] = [];

  for (let inputIndex = 0; inputIndex < schema.inputs.length; inputIndex++) {
    const input = schema.inputs[inputIndex];
    const planned = plan.inputs[inputIndex];
    const paramName = input.utxoRef.replace(/^@/, '').replace(/\.[a-z]+$/, '');
    const param = activeBound[paramName];
    if (!param?.resolved || typeof param.resolved !== 'object' || !('txid' in param.resolved)) continue;

    const utxo = param.resolved as { txid: string; vout: number; value: number; scriptPubKey?: string; address?: string };
    let scriptPubKeyHex = utxo.scriptPubKey;
    if (!scriptPubKeyHex && param.rawValue) {
      try {
        const addr = String(param.rawValue);
        const scriptBuf = bitcoin.address.toOutputScript(addr, network);
        scriptPubKeyHex = Buffer.from(scriptBuf).toString('hex');
      } catch (e) {
        logs.push(`[BTSL] Warning: Could not get scriptPubKey for input ${utxo.txid}:${utxo.vout}: ${e}`);
      }
    }
    if (!scriptPubKeyHex) {
      throw new Error('BTSL_ERR_04b: Missing scriptPubKey for input ' + utxo.txid + ':' + utxo.vout);
    }
    if (utxo.address) inputAddresses.push(utxo.address);

    const hash = Buffer.from(utxo.txid, 'hex').reverse();
    const scriptBuf = Buffer.from(scriptPubKeyHex, 'hex');
    const inputDesc: Record<string, unknown> = {
      hash,
      index: utxo.vout,
      sequence: planned.sequence,
    };
    if (!planned.legacy) {
      inputDesc.witnessUtxo = {
        script: new Uint8Array(scriptBuf),
        value: BigInt(utxo.value),
      };
    }
    if (planned.nonWitnessUtxoHex) {
      inputDesc.nonWitnessUtxo = Buffer.from(planned.nonWitnessUtxoHex, 'hex');
    }
    if (planned.witnessScriptHex) {
      inputDesc.witnessScript = Buffer.from(planned.witnessScriptHex, 'hex');
      logs.push(`[BTSL] Added witnessScript for input (${input.scriptDef})`);
    }
    if (planned.tapInternalKeyHex) {
      inputDesc.tapInternalKey = Buffer.from(planned.tapInternalKeyHex, 'hex');
    }
    if (planned.tapLeafScript?.length) {
      inputDesc.tapLeafScript = planned.tapLeafScript.map((leaf) => ({
        leafVersion: leaf.leafVersion,
        script: Buffer.from(leaf.scriptHex, 'hex'),
        controlBlock: Buffer.from(leaf.controlBlockHex, 'hex'),
      }));
      logs.push(`[BTSL] Added tapInternalKey and tapLeafScript for input ${inputIndex}`);
    }
    const deriv = bip32Update(planned.bip32);
    if (deriv.bip32Derivation) inputDesc.bip32Derivation = deriv.bip32Derivation;
    if (deriv.tapBip32Derivation) inputDesc.tapBip32Derivation = deriv.tapBip32Derivation;

    psbt.addInput(inputDesc as unknown as Parameters<typeof psbt.addInput>[0]);
    logs.push(`[BTSL] Added input: ${utxo.txid}:${utxo.vout} sequence=${planned.sequence}`);
  }
  
  // Add outputs (value in sats, same as generated buildOutput)
  let changeMissingBip32 = false;
  const attachOutputOrigin = (schemaIndexOut: number, psbtIndex: number) => {
    const deriv = bip32Update(plan.outputs[schemaIndexOut]?.bip32);
    if (deriv.bip32Derivation || deriv.tapBip32Derivation) {
      psbt.updateOutput(psbtIndex, deriv);
      logs.push(`[BTSL] Output ${schemaIndexOut}: BIP-32 origin attached`);
      return;
    }
    if (schema.outputs[schemaIndexOut]?.type === 'CHANGE') {
      changeMissingBip32 = true;
      logs.push(
        `[BTSL] Output ${schemaIndexOut} is CHANGE without a BIP-32 path. Signers such as Coldcard only treat an output as change when the path is present.`
      );
    }
  };
  for (let i = 0; i < schema.outputs.length; i++) {
    const output = schema.outputs[i];
    const amount = outputValues[i];

    if (output.type === 'OP_RETURN') {
      const raw = (output.payload ?? '').trim();
      let payloadHex: string;
      if (raw.startsWith('@')) {
        const paramName = raw.replace(/^@/, '').trim();
        const param = boundParams[paramName];
        const value = String(param?.rawValue ?? (typeof param?.resolved === 'string' ? param.resolved : '') ?? '');
        payloadHex = toPayloadHex(value, Boolean(param?.payloadAsText));
      } else if (raw.startsWith('"') && raw.endsWith('"')) {
        payloadHex = toPayloadHex(raw.slice(1, -1).replace(/\\"/g, '"'), true);
      } else {
        payloadHex = toPayloadHex(raw, false);
      }
      const payloadBytes = Buffer.from(payloadHex, 'hex');
      if (payloadBytes.length > 80) {
        logs.push('[BTSL] BTSL_WARN_04: OP_RETURN payload exceeds 80 bytes');
      }
      const opReturnScript = buildOpReturnScript(payloadBytes);
      psbt.addOutput({ script: opReturnScript, value: BigInt(0) });
      logs.push('[BTSL] Added OP_RETURN output');
    } else if (output.type === 'SCRIPT' && output.scriptDef) {
      const scriptPk = buildScriptOutputPkScript(document, output, boundParams, network);
      if (scriptPk && amount > BigInt(0)) {
        psbt.addOutput({ script: scriptPk, value: amount });
        attachOutputOrigin(i, psbt.txOutputs.length - 1);
        logs.push(`[BTSL] Added output ${i}: SCRIPT ${output.scriptDef} - ${amount} sats`);
      } else if (amount > BigInt(0)) {
        throw new Error(`BTSL_ERR_04c: Output ${i} SCRIPT ${output.scriptDef} — could not build scriptPubKey`);
      }
    } else {
      let address: string | undefined;
      if (output.address?.startsWith('@')) {
        const paramName = output.address.replace(/^@/, '').replace(/\.[a-z]+$/, '');
        const param = boundParams[paramName];
        if (typeof param?.resolved === 'string') address = param.resolved;
        else if (param?.resolved && typeof param.resolved === 'object' && 'address' in param.resolved) {
          address = (param.resolved as { address: string }).address;
        } else if (typeof param?.rawValue === 'string') address = param.rawValue;
      } else if (output.address && consts[output.address] !== undefined && typeof consts[output.address] === 'string') {
        address = consts[output.address] as string;
      } else if (output.address?.includes('.')) {
        const ref = output.address.replace(/\.[a-z]+$/, '');
        const param = boundParams[ref];
        if (param?.resolved && typeof param.resolved === 'object' && 'address' in param.resolved) {
          address = (param.resolved as { address: string }).address;
        }
      } else if (output.address?.startsWith('"')) {
        address = output.address.replace(/^"|"$/g, '');
      }
      if (address && amount > BigInt(0)) {
        psbt.addOutput({ address, value: amount });
        attachOutputOrigin(i, psbt.txOutputs.length - 1);
        logs.push(`[BTSL] Added output ${i}: ${address.slice(0, 20)}... - ${amount} sats`);
      } else if (amount > BigInt(0)) {
        throw new Error(`BTSL_ERR_04c: Output ${i} has amount ${amount} but no address`);
      }
    }
  }

  const v0Bytes = Buffer.from(psbt.toBuffer());
  const exported = finalizePsbtBytes(v0Bytes, {
    target: prepared.options.psbtVersion ?? 0,
    attachSchemaDigest: prepared.options.attachSchemaDigest,
    schemaSource: prepared.options.schemaSource,
  });
  const psbtBase64 = toBase64(exported);
  const psbtHex = toHex(exported);
  const version = prepared.options.psbtVersion ?? 0;
  logs.push(`[BTSL] PSBT v${version} created successfully (bitcoinjs-lib)`);
  const digest = readBtslSchemaDigest(exported);
  if (digest) logs.push(`[BTSL] Proprietary schema sha256: ${Buffer.from(digest).toString('hex')}`);

  const unsigned = unsignedTxFromPsbt(psbt);
  if (unsigned) {
    logs.push(`[BTSL] Predicted txid (unsigned): ${unsigned.txid}`);
  }

  const feesView = presentFee(implicitFees, totalInputs, vsize);
  if (feesView.feeShareWarning === 'high') {
    logs.push(
      `[BTSL] Fee is ${feesView.feeSharePct} of the input value, above Coldcard's default 10% rejection threshold.`
    );
  } else if (feesView.feeShareWarning === 'notice') {
    logs.push(`[BTSL] Fee is ${feesView.feeSharePct} of the input value. Coldcard warns above 5% by default.`);
  }
  const hrp = isTestnet ? 'tb' : 'bc';

  return {
    success: true,
    psbtBase64,
    psbtHex,
    previewPsbtHex: toHex(v0Bytes),
    summary: {
      inputs: inputValues.map((v, i) => ({
        index: i,
        value: v.toString(),
        sequence: plan.inputs[i]?.sequence,
      })),
      outputs: outputValues.map((v, i) => {
        const scriptHex =
          unsigned?.outputs[i]?.scriptPubKey ??
          (outputScripts[i] ? Buffer.from(outputScripts[i]).toString('hex') : undefined);
        const script = scriptHex ? Buffer.from(scriptHex, 'hex') : undefined;
        const cls = script && script.length > 0 ? classifyScriptPubKey(script) : 'UNKNOWN';
        let address: string | undefined;
        if (cls === 'P2MR' && script) {
          try {
            address = segwitV2Address(script, hrp);
          } catch {
            address = undefined;
          }
        }
        const reused = Boolean(address && inputAddresses.includes(address));
        const role = schema.outputs[i]?.type;
        return {
          index: i,
          value: v.toString(),
          scriptPubKey: scriptHex,
          role,
          address,
          dustLimitSats: perOutputDust[i]?.toString(),
          note: longExposureNote(cls, reused),
        };
      }),
      fees: implicitFees.toString(),
      vsize,
      predictedTxid: unsigned?.txid,
      feeRateSatVb: feesView.feeRateSatVb,
      feeShare: feesView.feeShare,
      feeSharePct: feesView.feeSharePct,
      feeShareWarning: feesView.feeShareWarning,
      locktime: plan.locktime,
      psbtVersion: version,
      schemaDigestHex: digest ? Buffer.from(digest).toString('hex') : undefined,
      pqWitnessExtraBytes,
      changeMissingBip32,
    },
    logs
  };
}

