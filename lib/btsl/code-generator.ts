// BTSL Code Generator - Generates JavaScript for PSBT construction
import * as bitcoin from 'bitcoinjs-lib';
import type {
  BTSLDocument,
  BTSLSchema,
  BTSLInput,
  BTSLOutput,
  BoundParams,
  WorkflowContext,
} from './types';
import { DUST_LIMIT, toPayloadHex, FEE_BUDGET_VSIZE_SLACK_VB } from './types';
import { compileScriptAsmToHex } from './script-compiler';
import { parseMultisigMFromAsm } from './multisig-m';
import { buildScriptOutputPkScript } from './script-output-pk';
import { planMakerFields, type MakerBuildOptions } from './maker-plan';
import { detectTestnetFromBoundParams } from './network-detect';
import { effectiveDustLimit, explicitDustLimit } from './dust';
import { buildOutputScriptsForPreciseVsize } from './precise-weight';

export type { MakerBuildOptions };

/** Precise vsize via bitcoin.Transaction.virtualSize() (real scriptPubKeys + placeholder witnesses). */
function generatePreciseVsizeBlock(
  schema: BTSLSchema,
  constsMap: Record<string, number | string>,
  document: BTSLDocument,
  boundParams: BoundParams,
  extraWitnessBytes: number
): string {
  const findScriptDef = (name: string) => document.scriptDefs.find((d) => d.name === name);

  const outLines: string[] = [];
  for (const output of schema.outputs) {
    if (output.type === 'OP_RETURN') {
      const raw = (output.payload ?? '').trim();
      if (raw.startsWith('@')) {
        const paramName = raw.replace(/^@/, '').trim();
        outLines.push(
          `(function () {
    const p = boundParams[${JSON.stringify(paramName)}];
    const v = String(p?.rawValue ?? (typeof p?.resolved === 'string' ? p.resolved : '') ?? '');
    const asText = Boolean(p?.payloadAsText);
    let pb;
    if (asText) pb = new Uint8Array(new TextEncoder().encode(v));
    else {
      const h = (v.startsWith('0x') ? v.slice(2) : v).replace(/\\s/g, '');
      if (!h || h.length % 2) pb = new Uint8Array(0);
      else pb = Uint8Array.from(h.match(/.{2}/g).map((x) => parseInt(x, 16)));
    }
    __outs.push(Buffer.from(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from(pb)])));
  })();`
        );
      } else {
        let payloadHex = '';
        if (raw.startsWith('"') && raw.endsWith('"')) {
          payloadHex = toPayloadHex(raw.slice(1, -1).replace(/\\"/g, '"'), true);
        } else {
          payloadHex = toPayloadHex(raw, false);
        }
        outLines.push(
          `__outs.push(Buffer.from(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from("${payloadHex}", "hex")])));`
        );
      }
    } else if (output.type === 'SCRIPT' && output.scriptDef) {
      try {
        const pk = buildScriptOutputPkScript(document, output, boundParams, bitcoin.networks.bitcoin);
        if (pk && pk.length > 0) {
          outLines.push(`__outs.push(Buffer.from("${pk.toString('hex')}", "hex"));`);
        } else {
          outLines.push(`__outs.push(Buffer.alloc(34, 0));`);
        }
      } catch {
        outLines.push(`__outs.push(Buffer.alloc(34, 0));`);
      }
    } else if (output.type === 'ADDRESS') {
      const addr = output.address ?? '';
      if (addr.startsWith('@')) {
        const key = addr.replace(/^@/, '').split('.')[0];
        outLines.push(
          `__outs.push(bitcoin.address.toOutputScript(String(boundParams[${JSON.stringify(key)}]?.resolved?.address || boundParams[${JSON.stringify(key)}]?.rawValue || ''), __net));`
        );
      } else if (typeof constsMap[addr] === 'string') {
        outLines.push(
          `__outs.push(bitcoin.address.toOutputScript(${JSON.stringify(constsMap[addr])}, __net));`
        );
      } else if (addr.startsWith('"')) {
        outLines.push(`__outs.push(bitcoin.address.toOutputScript(${addr}, __net));`);
      } else {
        outLines.push(`__outs.push(Buffer.alloc(34, 0));`);
      }
    } else if (output.type === 'CHANGE') {
      const ref = (output.address ?? '').replace(/^@/, '').replace(/\.[a-z]+$/, '');
      outLines.push(
        `__outs.push(bitcoin.address.toOutputScript(String(boundParams[${JSON.stringify(ref)}]?.resolved?.address || ''), __net));`
      );
    }
  }

  const inLines: string[] = [];
  schema.inputs.forEach((input, idx) => {
    const seq = input.sequence ?? 0xffffffff;
    let witnessScriptHex: string | null = null;
    if (input.type === 'UNLOCK_P2WSH' && input.scriptDef) {
      const sd = findScriptDef(input.scriptDef);
      if (sd) {
        try {
          witnessScriptHex = compileScriptAsmToHex(sd, boundParams, input.scriptParams);
        } catch {
          witnessScriptHex = null;
        }
      }
    }
    if (input.type === 'NATIVE_P2PKH') {
      inLines.push(
        `{ const h = Buffer.alloc(32); h.writeUInt32LE(${idx}, 0); tx.addInput(h, 0, ${seq}, Buffer.alloc(107, 0)); }`
      );
    } else {
      inLines.push(
        `{ const h = Buffer.alloc(32); h.writeUInt32LE(${idx}, 0); tx.addInput(h, 0, ${seq}, Buffer.alloc(0));`
      );
      const extra = extraWitnessBytes > 0 ? `, Buffer.alloc(${extraWitnessBytes})` : '';
      if (input.type === 'UNLOCK_P2WSH' && witnessScriptHex) {
        const m = parseMultisigMFromAsm(findScriptDef(input.scriptDef!)?.asm);
        const sigs = Array.from({ length: m }, () => 'Buffer.alloc(73, 0)').join(', ');
        inLines.push(
          `  tx.setWitness(${idx}, [Buffer.alloc(0), ${sigs}, Buffer.from("${witnessScriptHex}", "hex")${extra}]);`
        );
      } else if (input.type === 'NATIVE_P2TR_KEY') {
        inLines.push(`  tx.setWitness(${idx}, [Buffer.alloc(64, 0)${extra}]);`);
      } else if (input.type === 'UNLOCK_P2TR_SCRIPT') {
        inLines.push(
          `  tx.setWitness(${idx}, [Buffer.alloc(64, 0), Buffer.alloc(100, 0), Buffer.alloc(33, 0)${extra}]);`
        );
      } else {
        inLines.push(
          `  tx.setWitness(${idx}, [Buffer.alloc(73, 0), Buffer.concat([Buffer.from([0x02]), Buffer.alloc(32, 0)])${extra}]);`
        );
      }
      inLines.push(`}`);
    }
  });

  return `
  // Phase 3 — Precise vsize: real output scripts + standard placeholder witnesses (BIP-141)
  const __net = bitcoin.networks.bitcoin;
  const __outs = [];
  ${outLines.join('\n  ')}
  function __preciseMetrics() {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.locktime = 0;
    ${inLines.join('\n    ')}
    for (const sc of __outs) {
      if (sc && sc.length > 0) tx.addOutput(sc, BigInt(1000));
    }
    return { vsize: tx.virtualSize(), weight: tx.weight() };
  }
  const __pm = __preciseMetrics();
  const vsize = __pm.vsize;
  const tx_weight = __pm.weight;
  console.log('[BTSL] Precise vsize:', vsize, 'vB, weight:', tx_weight, 'wu');
`;
}

// Generate expression evaluation code
// context: 'calc' for calc block (use calcVars prefix), 'assert' for assert block
function generateExpressionEval(
  expr: string,
  consts: Record<string, number | string>,
  calcVarNames: string[] = [],
  context: 'calc' | 'assert' = 'calc',
  utxoAliases: string[] = [],
  /** When assigning to `fees`, vSize uses slack for relay-safe min fee rate */
  calcAssignVariable?: string
): string {
  let result = expr;

  // UTXO alias refs (From(@X) AS alias): alias.amount -> boundParams["alias"].resolved.value
  for (const alias of utxoAliases) {
    result = result.replace(new RegExp(`\\b${alias}\\.amount\\b`, 'g'), `boundParams["${alias}"].resolved.value`);
    result = result.replace(new RegExp(`\\b${alias}\\.address\\b`, 'g'), `boundParams["${alias}"].resolved.address`);
  }

  // Replace REF() function calls FIRST (before other replacements)
  result = result.replace(/REF\(@([A-Z][A-Za-z0-9_]*)\.amount\)/g, 'boundParams["$1"].resolved.value');
  result = result.replace(/REF\(@([A-Z][A-Za-z0-9_]*)\.([a-z]+)\)/g, 'boundParams["$1"].resolved.$2');
  result = result.replace(/REF\(@([A-Z][A-Za-z0-9_]*)\)/g, 'boundParams["$1"].resolved.value');

  // Workflow refs: REF(SCHEMA:idx.amount) and bare SCHEMA:idx.amount
  result = result.replace(
    /REF\(([A-Z][A-Za-z0-9_]*):(\d+)\.amount\)/g,
    'Number(workflowContext?.steps?.["$1"]?.outputs?.[$2]?.valueSats ?? 0)'
  );
  result = result.replace(
    /([A-Z][A-Za-z0-9_]*):(\d+)\.amount\b/g,
    'Number(workflowContext?.steps?.["$1"]?.outputs?.[$2]?.valueSats ?? 0)'
  );
  
  // Replace @PARAM.property references (amount -> value for UTXO resolved data)
  result = result.replace(/@([A-Z][A-Za-z0-9_]*)\.amount/g, 'boundParams["$1"].resolved.value');
  result = result.replace(/@([A-Z][A-Za-z0-9_]*)\.([a-z]+)/g, 'boundParams["$1"].resolved.$2');
  result = result.replace(/@([A-Z][A-Za-z0-9_]*)/g, 'boundParams["$1"].resolved');
  
  const feeSlack =
    context === 'calc' && calcAssignVariable === 'fees';
  result = result.replace(
    /vSize\(CURRENT_PSBT\)/g,
    feeSlack ? `(vsize + ${FEE_BUDGET_VSIZE_SLACK_VB})` : 'vsize'
  );
  
  // Replace SUM(INPUTS)
  result = result.replace(/SUM\(INPUTS\)/g, 'Number(sumInputs)');
  
  // Replace CONST references (only if not already part of another identifier)
  for (const [name, value] of Object.entries(consts)) {
    // Use word boundaries to avoid partial matches
    result = result.replace(new RegExp(`\\b${name}\\b`, 'g'), String(value));
  }
  
  // Replace calc variable references with calcVars prefix
  // Must be done AFTER consts to avoid conflicts
  for (const varName of calcVarNames) {
    // Match the variable name as a standalone identifier (not after a dot or as part of another word)
    // Negative lookbehind for dot, positive word boundary
    result = result.replace(new RegExp(`(?<![.])\\b${varName}\\b`, 'g'), `calcVars.${varName}`);
  }
  
  return result;
}

// Generate the complete JavaScript code
export function generatePSBTCode(
  document: BTSLDocument,
  boundParams: BoundParams,
  schemaIndex: number = 0,
  workflowContext: WorkflowContext = { steps: {} },
  options: MakerBuildOptions = {}
): string {
  const schema = document.schemas[schemaIndex];
  if (!schema) {
    throw new Error('BTSL_ERR_00: Schema not found');
  }
  
  // Build consts map (document + schema-level)
  const constsMap: Record<string, number | string> = {};
  for (const c of document.consts) {
    constsMap[c.name] = c.value;
  }
  for (const c of schema.consts ?? []) {
    constsMap[c.name] = c.value;
  }
  if (!('DUST_LIMIT' in constsMap)) {
    constsMap['DUST_LIMIT'] = DUST_LIMIT;
  }
  const utxoAliases = schema.inputs.map((i) => i.utxoAlias).filter(Boolean) as string[];
  const isTestnet = detectTestnetFromBoundParams(boundParams);
  const network = isTestnet ? bitcoin.networks.testnet : bitcoin.networks.bitcoin;
  const pqWitnessExtraBytes = Math.max(0, Math.floor(options.pqWitnessExtraBytes ?? 0));
  const fieldPlan = planMakerFields(document, schema, boundParams, network, options);
  const weightScripts = buildOutputScriptsForPreciseVsize(
    schema,
    constsMap,
    (paramKey) => {
      const p = boundParams[paramKey];
      if (!p) return undefined;
      if (typeof p.resolved === 'string') return p.resolved;
      if (p.resolved && typeof p.resolved === 'object' && 'address' in p.resolved) {
        return (p.resolved as { address?: string }).address;
      }
      return typeof p.rawValue === 'string' ? p.rawValue : undefined;
    },
    network,
    boundParams,
    document
  );
  const declaredDust = explicitDustLimit(document, schema);
  const dustFallback = BigInt(Number(constsMap.DUST_LIMIT ?? DUST_LIMIT));
  const outputDust = weightScripts.map((script, i) =>
    schema.outputs[i]?.type === 'OP_RETURN'
      ? 0
      : Number(effectiveDustLimit(script, declaredDust, dustFallback))
  );
  
  // Serialize bound params for injection
  const boundParamsJson = JSON.stringify(boundParams, (key, value) => {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    return value;
  }, 2);

  const workflowContextJson = JSON.stringify(workflowContext);

  // Generate input building code
  const inputsCode = schema.inputs.map((input, idx) => {
    const utxoRef = input.utxoRef.replace(/^@/, '');

    return `
    // Input ${idx}: ${input.utxoRef}
    {
      const utxoData = boundParams["${utxoRef}"]?.resolved;
      if (!utxoData) throw new Error('BTSL_ERR_04b: Unresolved UTXO for ${input.utxoRef}');
      
      const inputObj = buildInput({
        planIndex: ${idx},
        txid: utxoData.txid,
        vout: utxoData.vout,
        value: utxoData.value,
        scriptPubKey: utxoData.scriptPubKey,
      }, boundParams);
      
      psbt.addInput(inputObj);
      inputValues.push(BigInt(utxoData.value));
      console.log('[BTSL] Added input ${idx}:', utxoData.txid + ':' + utxoData.vout, '-', utxoData.value, 'sats');
    }`;
  }).join('\n');
  
  // Collect all calc variable names for expression evaluation
  const calcVarNames = schema.calc.map(c => c.variable);
  
  // Generate calc code - each calc line can reference previously defined calc vars
  const calcCode = schema.calc.map((calc, idx) => {
    const availableVars = calcVarNames.slice(0, idx);
    const evalExpr = generateExpressionEval(
      calc.expression,
      constsMap,
      availableVars,
      'calc',
      utxoAliases,
      calc.variable
    );
    const isFeesVar = calc.variable === 'fees';
    const assignRhs = isFeesVar
      ? `Math.ceil(Number(${evalExpr}))`
      : `Math.floor(${evalExpr})`;
    return `    calcVars.${calc.variable} = ${assignRhs};
    console.log('[BTSL] calc: ${calc.variable} =', calcVars.${calc.variable});`;
  }).join('\n');
  
  // Helper to resolve amount expression - handles literal numbers, consts, calc vars, and @PARAM refs
  const resolveAmountExpr = (output: BTSLOutput): string => {
    if (typeof output.amount === 'number') {
      return String(output.amount);
    }
    if (output.amountVar) {
      if (output.amountVar.startsWith('@')) {
        const paramName = output.amountVar.replace(/^@/, '');
        return `boundParams["${paramName}"].resolved`;
      }
      if (constsMap[output.amountVar] !== undefined) {
        return String(constsMap[output.amountVar]);
      }
      return `calcVars.${output.amountVar}`;
    }
    return '0';
  };

  // Generate outputs code
  const outputsCode = schema.outputs.map((output, idx) => {
    let addressExpr = '';
    let amountExpr = '';
    let scriptHexEmbedded: string | null = null;

    switch (output.type) {
      case 'ADDRESS': {
        const addr = output.address ?? '';
        if (addr.startsWith('@')) {
          addressExpr = `boundParams["${addr.replace(/^@/, '').replace(/\.[a-z]+$/, '')}"].resolved${addr.includes('.') ? '.' + addr.split('.').pop() : ''}`;
        } else if (constsMap[addr] !== undefined) {
          addressExpr = JSON.stringify(String(constsMap[addr]));
        } else {
          addressExpr = JSON.stringify(addr);
        }
        amountExpr = resolveAmountExpr(output);
        break;
      }
        
      case 'CHANGE':
        const changeRef = output.address?.replace(/^@/, '').replace(/\.[a-z]+$/, '');
        addressExpr = `boundParams["${changeRef}"].resolved.address`;
        amountExpr = resolveAmountExpr(output);
        break;
        
      case 'SCRIPT': {
        addressExpr = `null`;
        amountExpr = resolveAmountExpr(output);
        const pk = buildScriptOutputPkScript(document, output, boundParams, bitcoin.networks.bitcoin);
        if (!pk || pk.length === 0) {
          throw new Error(
            `BTSL_ERR_04c: Cannot compile SCRIPT output scriptDef=${output.scriptDef} for embedded code`
          );
        }
        scriptHexEmbedded = pk.toString('hex');
        break;
      }
        
      case 'OP_RETURN': {
        addressExpr = `null`;
        amountExpr = `0`;
        break;
      }
    }

    // Resolve OP_RETURN payload to hex (from @PARAM or literal; text vs hex via payloadAsText)
    let payloadHex = '';
    if (output.type === 'OP_RETURN' && output.payload !== undefined) {
      const raw = output.payload.trim();
      if (raw.startsWith('@')) {
        const paramName = raw.replace(/^@/, '').trim();
        const param = boundParams[paramName];
        const value = (param?.rawValue ?? (typeof param?.resolved === 'string' ? param.resolved : '')) || '';
        const asText = Boolean(param?.payloadAsText);
        payloadHex = toPayloadHex(String(value), asText);
      } else if (raw.startsWith('"') && raw.endsWith('"')) {
        payloadHex = toPayloadHex(raw.slice(1, -1).replace(/\\"/g, '"'), true);
      } else {
        payloadHex = toPayloadHex(raw, false);
      }
      payloadHex = payloadHex.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    return `
    // Output ${idx}: ${output.type}
    {
      const outputObj = buildOutput({
        type: "${output.type}",
        address: ${addressExpr},
        amount: BigInt(${amountExpr}),
        ${output.type === 'OP_RETURN' ? `payload: "${payloadHex}",` : ''}
        ${output.scriptDef ? `scriptDef: "${output.scriptDef}",` : ''}
        ${output.type === 'SCRIPT' && scriptHexEmbedded ? `scriptHex: "${scriptHexEmbedded}",` : ''}
      }, calcVars);
      
      applyBip32(outputObj, (MAKER_OUTPUTS[${idx}] || {}).bip32);
      psbt.addOutput(outputObj);
      outputValues.push(BigInt(${amountExpr}));
      console.log('[BTSL] Added output ${idx}:', ${output.type === 'SCRIPT' ? `'SCRIPT'` : addressExpr}, '-', ${amountExpr}, 'sats');
    }`;
  }).join('\n');
  
  // Generate assert code - asserts can reference all calc vars
  const assertsCode = schema.asserts.map(assert => {
    const evalCondition = generateExpressionEval(assert.condition, constsMap, calcVarNames, 'assert', utxoAliases);
    return `
    // ASSERT ${assert.index}: ${assert.source}
    if (!(${evalCondition})) {
      throw new Error('BTSL_ERR_06: ASSERT ${assert.index} failed — ${assert.condition.replace(/'/g, "\\'")}');
    }
    console.log('[BTSL] ASSERT ${assert.index} passed: ${assert.condition.replace(/'/g, "\\'")}');`;
  }).join('\n');
  
  return `// ============================================================
// BTSL Generated Code - Schema: ${schema.name}
// Generated for browser-compatible ESM
// ============================================================

// NOTE: PSBT is constructed directly via bitcoinjs-lib.Psbt (no Transaction).
import * as bitcoin from 'https://esm.sh/bitcoinjs-lib@7.0.1';
import * as ecc from 'https://esm.sh/tiny-secp256k1@2.2.4';
import { hex } from 'https://esm.sh/@scure/base@1.2.6';

bitcoin.initEccLib(ecc);

// Phase 2 — Bound Parameters (injected from UI)
const boundParams = ${boundParamsJson};
const workflowContext = ${workflowContextJson};

// Constants from schema
const DUST_LIMIT = ${constsMap['DUST_LIMIT'] || DUST_LIMIT};

${generatePreciseVsizeBlock(schema, constsMap, document, boundParams, pqWitnessExtraBytes)}

// Field plan shared with the Maker (sequence, prevout, BIP-371, BIP-32).
const MAKER_INPUTS = ${JSON.stringify(fieldPlan.inputs)};
const MAKER_OUTPUTS = ${JSON.stringify(fieldPlan.outputs)};
const MAKER_LOCKTIME = ${fieldPlan.locktime};
const OUTPUT_DUST = ${JSON.stringify(outputDust)};

function applyBip32(target, items) {
  if (!items || !items.length) return;
  const plain = items.filter((d) => !d.taproot).map((d) => ({
    masterFingerprint: Buffer.from(d.masterFingerprintHex, 'hex'),
    pubkey: Buffer.from(d.pubkeyHex, 'hex'),
    path: d.path,
  }));
  const tap = items.filter((d) => d.taproot).map((d) => ({
    masterFingerprint: Buffer.from(d.masterFingerprintHex, 'hex'),
    pubkey: Buffer.from(d.pubkeyHex, 'hex'),
    path: d.path,
    leafHashes: (d.leafHashesHex || []).map((h) => Buffer.from(h, 'hex')),
  }));
  if (plain.length) target.bip32Derivation = plain;
  if (tap.length) target.tapBip32Derivation = tap;
}

// Phase 4.2 — buildInput (same fields the Maker writes)
function buildInput(inputDef, boundParams) {
  const spec = MAKER_INPUTS[inputDef.planIndex];
  if (!spec) throw new Error('BTSL_ERR_00: missing maker input plan');
  const inputObj = {
    hash: inputDef.txid,
    index: inputDef.vout,
    sequence: spec.sequence,
  };
  if (!spec.legacy) {
    inputObj.witnessUtxo = {
      script: Buffer.from(inputDef.scriptPubKey, 'hex'),
      value: BigInt(inputDef.value),
    };
  }
  if (spec.nonWitnessUtxoHex) {
    inputObj.nonWitnessUtxo = Buffer.from(spec.nonWitnessUtxoHex, 'hex');
  }
  if (spec.witnessScriptHex) {
    inputObj.witnessScript = Buffer.from(spec.witnessScriptHex, 'hex');
  }
  if (spec.tapInternalKeyHex) {
    inputObj.tapInternalKey = Buffer.from(spec.tapInternalKeyHex, 'hex');
  }
  if (spec.tapLeafScript) {
    inputObj.tapLeafScript = spec.tapLeafScript.map((leaf) => ({
      leafVersion: leaf.leafVersion,
      script: Buffer.from(leaf.scriptHex, 'hex'),
      controlBlock: Buffer.from(leaf.controlBlockHex, 'hex'),
    }));
  }
  applyBip32(inputObj, spec.bip32);
  return inputObj;
}

// Phase 4.3 — buildOutput dispatcher function (Psbt output descriptors for bitcoinjs-lib)
function buildOutput(outputDef, calcVars) {
  switch (outputDef.type) {
    case 'ADDRESS':
      return {
        address: outputDef.address,
        value: BigInt(outputDef.amount),
      };

    case 'CHANGE': {
      const changeAmount = BigInt(outputDef.amount);
      if (changeAmount < 0n) throw new Error('BTSL_ERR_08: Negative change amount');
      return {
        address: outputDef.address,
        value: changeAmount,
      };
    }

    case 'SCRIPT': {
      const h = (outputDef.scriptHex || '').replace(/^0x/i, '').replace(/\\s/g, '');
      if (!h || h.length % 2 !== 0) {
        throw new Error('BTSL_ERR_04c: SCRIPT output requires scriptHex');
      }
      return {
        script: Buffer.from(h, 'hex'),
        value: BigInt(outputDef.amount),
      };
    }

    case 'OP_RETURN': {
      const payloadHex = (outputDef.payload || '').replace(/^0x/i, '').replace(/\\s/g, '');
      if (payloadHex.length / 2 > 80) {
        console.warn('BTSL_WARN_04: OP_RETURN payload exceeds 80 bytes');
      }
      const payloadBytes = payloadHex ? hex.decode(payloadHex) : new Uint8Array(0);
      const opReturnScript = Buffer.from(
        bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from(payloadBytes)])
      );
      return {
        script: opReturnScript,
        value: 0,
      };
    }

    default:
      throw new Error('BTSL_ERR_04c: Unrecognized output type — ' + outputDef.type);
  }
}

// ============================================================
// Main Execution
// ============================================================

async function buildPSBT() {
  console.log('[BTSL] ========================================');
  console.log('[BTSL] Starting BTSL PSBT Construction');
  console.log('[BTSL] Schema: ${schema.name}');
  console.log('[BTSL] ========================================');
  
  // Phase 4.1 — Initialize native PSBT (bitcoinjs-lib Psbt only)
  const psbt = new bitcoin.Psbt({ network: ${isTestnet ? 'bitcoin.networks.testnet' : 'bitcoin.networks.bitcoin'} });
  psbt.setLocktime(MAKER_LOCKTIME);
  console.log('[BTSL] Initialized PSBT (BIP174, bitcoinjs-lib Psbt), nLockTime', MAKER_LOCKTIME);
  
  const inputValues = [];
  const outputValues = [];
  const calcVars = {};
  
  // Calculate sum of inputs for calc phase
  let sumInputs = 0n;
  for (const [key, param] of Object.entries(boundParams)) {
    if (param.resolved && typeof param.resolved === 'object' && 'value' in param.resolved) {
      sumInputs += BigInt(param.resolved.value);
    }
  }
  console.log('[BTSL] Sum of inputs:', sumInputs.toString(), 'sats');
  
  // Phase 3 — Execute calc assignments (sequential, declaration order)
  console.log('[BTSL] ----------------------------------------');
  console.log('[BTSL] Phase 3 — Executing calc block');
${calcCode}
  
  // Phase 4 — Build PSBT inputs
  console.log('[BTSL] ----------------------------------------');
  console.log('[BTSL] Phase 4 — Building PSBT inputs');
${inputsCode}
  
  // Phase 4 — Build PSBT outputs
  console.log('[BTSL] ----------------------------------------');
  console.log('[BTSL] Phase 4 — Building PSBT outputs');
${outputsCode}
  
  // Phase 5 — Zero-Trust Audit
  console.log('[BTSL] ----------------------------------------');
  console.log('[BTSL] Phase 5 — Zero-Trust Audit');
  
  // 5.1 Balance Invariant Check
  const totalInputs = inputValues.reduce((a, b) => a + b, 0n);
  const totalOutputs = outputValues.reduce((a, b) => a + b, 0n);
  const implicitFees = totalInputs - totalOutputs;
  
  console.log('[BTSL] Total inputs:', totalInputs.toString(), 'sats');
  console.log('[BTSL] Total outputs:', totalOutputs.toString(), 'sats');
  console.log('[BTSL] Implicit fees:', implicitFees.toString(), 'sats');
  
  if (implicitFees < 0n) {
    throw new Error('BTSL_ERR_06: Balance invariant failed — outputs exceed inputs');
  }
  
  // 5.2 ASSERT Evaluation
  console.log('[BTSL] Evaluating ASSERT conditions...');
${assertsCode}
  
  // 5.3 Dust Check
  console.log('[BTSL] Checking for dust outputs...');
  for (let i = 0; i < outputValues.length; i++) {
    // Skip OP_RETURN (index can be detected by type or zero amount)
    const dustAt = OUTPUT_DUST[i] ?? DUST_LIMIT;
    if (outputValues[i] > 0n && outputValues[i] < BigInt(dustAt)) {
      throw new Error(\`BTSL_ERR_07: Dust output at index \${i} — value=\${outputValues[i]} is below \${dustAt} sats\`);
    }
  }
  console.log('[BTSL] Dust check passed');
  
  // 5.4 Weight Check
  if (tx_weight > 400000) {
    console.warn('BTSL_WARN_04: Transaction exceeds standard relay weight (400k WU)');
  }
  
  // Phase 5.6 — Export PSBT
  console.log('[BTSL] ----------------------------------------');
  console.log('[BTSL] All audits passed — exporting PSBT');
  
  const psbtBase64 = psbt.toBase64();
  const psbtHex = psbt.toHex();
  
  console.log('[BTSL] ========================================');
  console.log('[BTSL] PSBT Generation Complete');
  console.log('[BTSL] Status: UNSIGNED — Ready for signing');
  console.log('[BTSL] ========================================');
  
  return {
    psbtBase64,
    psbtHex,
    status: 'READY_FOR_SIGNING',
    summary: {
      inputs: inputValues.map((v, i) => ({ index: i, value: v.toString() })),
      outputs: outputValues.map((v, i) => ({ index: i, value: v.toString() })),
      fees: implicitFees.toString(),
      vsize: vsize,
    }
  };
}

// Execute and return result
buildPSBT();
`;
}

// Generate a summary of the schema for display
export function generateSchemaSummary(schema: BTSLSchema): {
  inputs: Array<{ index: number; type: string; ref: string }>;
  outputs: Array<{ index: number; type: string; address?: string; amount?: string }>;
  calcVars: string[];
  asserts: number;
} {
  return {
    inputs: schema.inputs.map(input => ({
      index: input.index,
      type: input.type || 'FLEXIBLE',
      ref: input.utxoRef
    })),
    outputs: schema.outputs.map(output => ({
      index: output.index,
      type: output.type,
      address: output.address,
      amount: output.amount?.toString() || output.amountVar
    })),
    calcVars: schema.calc.map(c => c.variable),
    asserts: schema.asserts.length
  };
}
