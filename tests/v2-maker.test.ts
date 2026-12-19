import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';

bitcoin.initEccLib(ecc);

import { parseBTSL } from '@/lib/btsl/parser';
import { buildSchemaPsbt } from '@/lib/btsl/build-schema-psbt';
import { generatePSBTCode } from '@/lib/btsl/code-generator';
import { runCheckerPipeline } from '@/lib/btsl/checker-pipeline';
import { attachWorkflowUtxoBindings, applyPsbtResultToWorkflow } from '@/lib/btsl/workflow-chain';
import { EXAMPLES_CATALOG } from '@/lib/btsl/examples-catalog';
import { compileScriptAsmToHex } from '@/lib/btsl/script-compiler';
import * as api from '@/lib/btsl/api';
import type { BoundParams, BTSLDocument, ResolvedUTXO, WorkflowContext } from '@/lib/btsl/types';
import { planLocktime, effectiveSequence, SEQ_LOCKTIME_NO_RBF } from '@/lib/btsl/locktime';
import { findDuplicateOutpoints, outpointProblems, confirmationCount } from '@/lib/btsl/utxo-binding';
import { effectiveDustLimit } from '@/lib/btsl/dust';
import { presentFee } from '@/lib/btsl/fee-display';
import { classifyScriptPubKey, segwitV2Address, longExposureNote, PQ_WITNESS_BYTES } from '@/lib/btsl/pq';
import { encodeBbqr, decodeBbqr } from '@/lib/btsl/bbqr';
import { parseBip32Annotations } from '@/lib/btsl/bip32-origin';
import {
  convertPsbtVersion,
  finalizePsbtBytes,
  psbtVersionOf,
  readBtslSchemaDigest,
  schemaDigest,
} from '@/lib/btsl/psbt-codec';
import { mempoolPreviewHex } from '@/lib/btsl/mempool-preview';

vi.mock('@/lib/btsl/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/btsl/api')>();
  return { ...actual, fetchUTXO: vi.fn() };
});

const KEY1 = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const KEY2 = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const P2WPKH = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const P2TR = 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0';
const P2MR_PROGRAM = '16d947ca4831aee76999aa2820e5c3b48171bf4927241da9ebe644df9b690df0';
const P2MR_ADDR = 'bc1zzmv50jjgxxhww6ve4g5zpewrkjqhr06fyujpm20tuezdlxmfphcqfc80ve';

function spkOf(address: string): string {
  return Buffer.from(bitcoin.address.toOutputScript(address, bitcoin.networks.bitcoin)).toString('hex');
}

function utxo(txid: string, vout: number, value: number, address: string, scriptType: ResolvedUTXO['scriptType']): ResolvedUTXO {
  return { txid, vout, value, scriptPubKey: spkOf(address), scriptType, address };
}

function param(type: BoundParams[string]['type'], raw: string, resolved: BoundParams[string]['resolved']): BoundParams[string] {
  return { type, rawValue: raw, resolved };
}

function extractConst(code: string, name: string): unknown {
  const marker = `const ${name} = `;
  const start = code.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  const rest = code.slice(start + marker.length);
  if (rest[0] !== '[' && rest[0] !== '{') {
    const num = rest.match(/^-?\d+/);
    if (!num) throw new Error(`cannot read ${name}`);
    return Number(num[0]);
  }
  let depth = 0;
  let inStr = false;
  let end = 0;
  for (; end < rest.length; end++) {
    const c = rest[end];
    if (inStr) {
      if (c === '\\') {
        end += 1;
        continue;
      }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) {
        end += 1;
        break;
      }
    }
  }
  return JSON.parse(rest.slice(0, end));
}

describe('v2 field plan', () => {
  const fetchMock = vi.mocked(api.fetchUTXO);

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (txid: string, vout: number) => {
      const hit = chain.get(`${txid}:${vout}`);
      if (!hit) throw new Error(`not on chain ${txid}:${vout}`);
      return hit;
    });
  });

  const chain = new Map<string, ResolvedUTXO>();

  it('writes schema sequence and BIP-371 fields, and the generated plan matches the PSBT', async () => {
    const example = EXAMPLES_CATALOG.find((e) => e.id === 'taproot_vault')!;
    const parsed = parseBTSL(example.btsl);
    expect(parsed.success).toBe(true);
    const document = parsed.document!;
    const funding = utxo('11'.repeat(32), 0, 500_000, P2WPKH, 'P2WPKH');
    chain.set(`${funding.txid}:${funding.vout}`, funding);
    const bound: BoundParams = {
      FUNDING_UTXO: param('UTXO', `${funding.txid}:0`, funding),
      FEE_RATE: param('FEERATE', '1', 1),
      KEY_PUB: param('HEX_DATA', KEY1, KEY1),
      USER_ADDR: param('ADDRESS', P2TR, P2TR),
      USER_KEY: param('HEX_DATA', KEY1, KEY1),
    };

    let workflow: WorkflowContext = { steps: {} };
    const built: string[] = [];
    for (let i = 0; i < document.schemas.length; i++) {
      const attached = await attachWorkflowUtxoBindings(document, i, bound, workflow);
      const logs: string[] = [];
      const result = await buildSchemaPsbt(document, attached, workflow, i, logs);
      expect(result.success, result.error?.message).toBe(true);
      const code = generatePSBTCode(document, attached, i, workflow);
      const plans = extractConst(code, 'MAKER_INPUTS') as Array<{
        sequence: number;
        tapInternalKeyHex?: string;
        tapLeafScript?: { controlBlockHex: string }[];
      }>;
      const psbt = bitcoin.Psbt.fromBase64(result.psbtBase64!);
      expect(psbt.locktime).toBe(extractConst(code, 'MAKER_LOCKTIME'));
      expect(psbt.txInputs[0].sequence).toBe(plans[0].sequence);
      if (plans[0].tapInternalKeyHex) {
        expect(Buffer.from(psbt.data.inputs[0].tapInternalKey!).toString('hex')).toBe(plans[0].tapInternalKeyHex);
        expect(Buffer.from(psbt.data.inputs[0].tapLeafScript![0].controlBlock).toString('hex')).toBe(
          plans[0].tapLeafScript![0].controlBlockHex
        );
      }
      const checked = await runCheckerPipeline(result.psbtBase64!, document, document.schemas[i], attached, workflow);
      expect(checked.success, checked.error?.message).toBe(true);
      built.push(document.schemas[i].name);
      workflow = applyPsbtResultToWorkflow(workflow, document.schemas[i].name, result);
    }
    expect(built).toEqual(['VAULT_DEPOSIT', 'VAULT_UNLOCK']);
    const unlockPsbt = bitcoin.Psbt.fromBase64(
      (await buildSchemaPsbt(
        document,
        await attachWorkflowUtxoBindings(document, 1, bound, workflow),
        workflow,
        1,
        []
      )).psbtBase64!
    );
    expect(unlockPsbt.txInputs[0].sequence).toBe(100);
  });

  it('passes every built-in example through Maker and Checker', async () => {
    for (const example of EXAMPLES_CATALOG) {
      chain.clear();
      const parsed = parseBTSL(example.btsl);
      expect(parsed.success, example.id).toBe(true);
      const document = parsed.document!;
      const bound = await boundForExample(example.id, document);
      for (const entry of Object.values(bound)) {
        const r = entry.resolved;
        if (r && typeof r === 'object' && 'txid' in r) chain.set(`${r.txid}:${r.vout}`, r);
      }
      let workflow: WorkflowContext = { steps: {} };
      for (let i = 0; i < document.schemas.length; i++) {
        const attached = await attachWorkflowUtxoBindings(document, i, bound, workflow);
        const result = await buildSchemaPsbt(document, attached, workflow, i, []);
        expect(result.success, `${example.id} ${document.schemas[i].name}: ${result.error?.message}`).toBe(true);
        const code = generatePSBTCode(document, attached, i, workflow);
        const plans = extractConst(code, 'MAKER_INPUTS') as Array<{ sequence: number; witnessScriptHex?: string }>;
        const psbt = bitcoin.Psbt.fromBase64(result.psbtBase64!);
        expect(psbt.txInputs.length).toBe(plans.length);
        for (let n = 0; n < plans.length; n++) {
          expect(psbt.txInputs[n].sequence).toBe(plans[n].sequence);
          if (plans[n].witnessScriptHex) {
            expect(Buffer.from(psbt.data.inputs[n].witnessScript!).toString('hex')).toBe(plans[n].witnessScriptHex);
          }
        }
        const checked = await runCheckerPipeline(
          result.psbtBase64!,
          document,
          document.schemas[i],
          attached,
          workflow
        );
        expect(checked.success, `${example.id} checker ${document.schemas[i].name}: ${checked.error?.message}`).toBe(
          true
        );
        workflow = applyPsbtResultToWorkflow(workflow, document.schemas[i].name, result);
      }
    }
  });
});

async function boundForExample(id: string, document: BTSLDocument): Promise<BoundParams> {
  const fee = param('FEERATE', '1', 1);
  const wpkh = (txid: string, vout: number, value: number) => utxo(txid, vout, value, P2WPKH, 'P2WPKH');
  if (id === 'simple_payment') {
    const u = wpkh('aa'.repeat(32), 0, 80_000);
    return {
      PUBKEY: param('PUBKEY', KEY1, KEY1),
      FEE_RATE: fee,
      selected_utxo: param('UTXO', `${u.txid}:0`, u),
    };
  }
  if (id === 'tri_count') {
    const bob = wpkh('b1'.repeat(32), 0, 100_000);
    const caro = wpkh('b2'.repeat(32), 1, 100_000);
    return {
      BOB_UTXO: param('UTXO', `${bob.txid}:0`, bob),
      CARO_UTXO: param('UTXO', `${caro.txid}:1`, caro),
      ALICE_ADDRESS: param('ADDRESS', '1BitcoinEaterAddressDontSendf59kuE', '1BitcoinEaterAddressDontSendf59kuE'),
      MAKER_ADDRESS: param('ADDRESS', '1BitcoinEaterAddressDontSendf59kuE', '1BitcoinEaterAddressDontSendf59kuE'),
      FEE_RATE: fee,
      MAKER_FEE: param('SATOSHI', '1000', 1000),
      MEAN: param('SATOSHI', '2300', 2300),
      A2: param('SATOSHI', '1800', 1800),
      A3: param('SATOSHI', '2100', 2100),
    };
  }
  if (id === 'multisig_1_of_2' || id === 'multisig_2_of_2') {
    const keys: BoundParams = {
      KEY1: param('HEX_DATA', KEY1, KEY1),
      KEY2: param('HEX_DATA', KEY2, KEY2),
    };
    const def = document.scriptDefs[0];
    const hex = compileScriptAsmToHex(def, keys);
    const payment = bitcoin.payments.p2wsh({
      redeem: { output: Buffer.from(hex, 'hex') },
      network: bitcoin.networks.bitcoin,
    });
    const u: ResolvedUTXO = {
      txid: 'cc'.repeat(32),
      vout: 0,
      value: 200_000,
      scriptPubKey: Buffer.from(payment.output!).toString('hex'),
      scriptType: 'P2WSH',
      address: payment.address,
    };
    return {
      ...keys,
      MULTISIG_UTXO: param('UTXO', `${u.txid}:0`, u),
      DEST: param('ADDRESS', '1BitcoinEaterAddressDontSendf59kuE', '1BitcoinEaterAddressDontSendf59kuE'),
      FEE_RATE: fee,
    };
  }
  if (id === 'op_return_deploy') {
    const u = wpkh('dd'.repeat(32), 1, 100_000);
    return {
      USER: param('UTXO', `${u.txid}:1`, u),
      PAYLOAD: param('HEX_DATA', '0011', '0011'),
      FEE_RATE: fee,
    };
  }
  if (id === 'brc20_swap_chain') {
    const u = utxo('ee'.repeat(32), 0, 500_000, P2TR, 'P2TR');
    return {
      USER_UTXO: param('UTXO', `${u.txid}:0`, u),
      PAYLOAD: {
        type: 'HEX_DATA',
        rawValue: '{"p":"brc-20","op":"swap","tick":"DEMO","amt":"1"}',
        resolved: '{"p":"brc-20","op":"swap","tick":"DEMO","amt":"1"}',
        payloadAsText: true,
      },
      FEE_RATE: param('FEERATE', '1', 1),
      CHANGE_ADDRESS: param('ADDRESS', P2TR, P2TR),
    };
  }
  if (id === 'taproot_vault') {
    const u = wpkh('ff'.repeat(32), 0, 500_000);
    return {
      FUNDING_UTXO: param('UTXO', `${u.txid}:0`, u),
      FEE_RATE: fee,
      KEY_PUB: param('HEX_DATA', KEY1, KEY1),
      USER_ADDR: param('ADDRESS', P2TR, P2TR),
      USER_KEY: param('HEX_DATA', KEY1, KEY1),
    };
  }
  throw new Error(`no fixture for ${id}`);
}

describe('v2 export, binding, and PQ display', () => {
  it('keeps unknown and proprietary fields through a v2 round trip', () => {
    const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
    psbt.addInput({
      hash: 'ab'.repeat(32),
      index: 0,
      sequence: 100,
      witnessUtxo: { script: Buffer.from(spkOf(P2WPKH), 'hex'), value: BigInt(50000) },
    });
    psbt.addOutput({ address: P2WPKH, value: BigInt(40000) });
    psbt.setLocktime(0);
    const unknownKey = Buffer.from([0x21]);
    psbt.addUnknownKeyValToInput(0, { key: unknownKey, value: Buffer.from([0xaa, 0xbb]) });
    const schema = 'VERSION: 1\n';
    const exported = finalizePsbtBytes(Buffer.from(psbt.toBuffer()), {
      target: 2,
      attachSchemaDigest: true,
      schemaSource: schema,
    });
    expect(psbtVersionOf(exported)).toBe(2);
    expect(Buffer.from(readBtslSchemaDigest(exported)!).toString('hex')).toBe(
      Buffer.from(schemaDigest(schema)).toString('hex')
    );
    const back = convertPsbtVersion(exported, 0);
    expect(psbtVersionOf(back)).toBe(0);
    const parsed = bitcoin.Psbt.fromBuffer(Buffer.from(back));
    expect(parsed.txInputs[0].sequence).toBe(100);
    expect(parsed.txOutputs[0].value).toBe(BigInt(40000));
    const kept = parsed.data.inputs[0].unknownKeyVals?.some(
      (kv) => Buffer.from(kv.key).toString('hex') === '21' && Buffer.from(kv.value).toString('hex') === 'aabb'
    );
    expect(kept).toBe(true);
    expect(Buffer.from(readBtslSchemaDigest(back)!).toString('hex')).toBe(
      Buffer.from(schemaDigest(schema)).toString('hex')
    );
  });

  it('accepts a PSBT v2 in the checker decoder path', async () => {
    const example = EXAMPLES_CATALOG.find((e) => e.id === 'op_return_deploy')!;
    const parsed = parseBTSL(example.btsl);
    const document = parsed.document!;
    const u = utxo('d0'.repeat(32), 0, 80_000, P2WPKH, 'P2WPKH');
    const fetchMock = vi.mocked(api.fetchUTXO);
    fetchMock.mockImplementation(async (txid: string, vout: number) => {
      if (txid === u.txid && vout === u.vout) return u;
      throw new Error('missing');
    });
    const bound: BoundParams = {
      USER: param('UTXO', `${u.txid}:0`, u),
      PAYLOAD: param('HEX_DATA', 'aa', 'aa'),
      FEE_RATE: param('FEERATE', '1', 1),
    };
    const result = await buildSchemaPsbt(document, bound, { steps: {} }, 0, [], {
      psbtVersion: 2,
      attachSchemaDigest: true,
      schemaSource: example.btsl,
    });
    expect(result.success, result.error?.message).toBe(true);
    expect(result.summary?.psbtVersion).toBe(2);
    const checked = await runCheckerPipeline(result.psbtHex!, document, document.schemas[0], bound, { steps: {} }, {
      schemaSource: example.btsl,
    });
    expect(checked.success, checked.error?.message).toBe(true);
    expect(checked.logs.some((l) => l.includes('PSBT version v2'))).toBe(true);
    expect(checked.logs.some((l) => l.includes('Proprietary BTSL schema sha256'))).toBe(true);
  });

  it('refuses a broken witness script instead of succeeding', async () => {
    const src = `VERSION: 1
SCRIPT_DEFS:
    BAD P2WSH:
        asm: NOT_AN_OPCODE
PSBT_SCHEMA BAD_SPEND:
    PARAMS:
        @U:UTXO
        @FEE_RATE:FEERATE
    INPUTS:
        0: UNLOCK BAD:
            utxo: @U
    OUTPUTS:
        0: @DEST 1000 sats
    calc:
        fees = REF(@U.amount) - 1000
`;
    const parsed = parseBTSL(src);
    expect(parsed.success).toBe(true);
    const u = utxo('e1'.repeat(32), 0, 50_000, P2WPKH, 'P2WPKH');
    const bound: BoundParams = {
      U: param('UTXO', `${u.txid}:0`, u),
      FEE_RATE: param('FEERATE', '1', 1),
      DEST: param('ADDRESS', P2WPKH, P2WPKH),
    };
    await expect(buildSchemaPsbt(parsed.document!, bound, { steps: {} }, 0, [])).rejects.toThrow(/BTSL_ERR_10/);
  });

  it('puts nonWitnessUtxo on a legacy input', async () => {
    const src = `VERSION: 1
CONST:
    DUST_LIMIT = 546
PSBT_SCHEMA LEGACY:
    PARAMS:
        @U:UTXO
        @FEE_RATE:FEERATE
        @DEST:ADDRESS
    INPUTS:
        0: NATIVE P2PKH
            utxo: @U
    OUTPUTS:
        0: @DEST 10000 sats
        1: CHANGE @U.address change_amount sats
    calc:
        fees = vSize(CURRENT_PSBT) * @FEE_RATE
        change_amount = REF(@U.amount) - 10000 - fees
    ASSERT:
        0: change_amount >= DUST_LIMIT
`;
    const parsed = parseBTSL(src);
    const legacyAddr = '1BitcoinEaterAddressDontSendf59kuE';
    const script = Buffer.from(spkOf(legacyAddr), 'hex');
    const prev = new bitcoin.Transaction();
    prev.version = 1;
    prev.addInput(Buffer.alloc(32), 0);
    prev.addOutput(script, BigInt(80000));
    const raw = Buffer.from(prev.toBuffer()).toString('hex');
    const u: ResolvedUTXO = {
      txid: 'f1'.repeat(32),
      vout: 0,
      value: 80_000,
      scriptPubKey: script.toString('hex'),
      scriptType: 'P2PKH',
      address: legacyAddr,
      prevTxHex: raw,
    };
    const fetchMock = vi.mocked(api.fetchUTXO);
    fetchMock.mockResolvedValue(u);
    const bound: BoundParams = {
      U: param('UTXO', `${u.txid}:0`, u),
      FEE_RATE: param('FEERATE', '1', 1),
      DEST: param('ADDRESS', P2WPKH, P2WPKH),
    };
    const result = await buildSchemaPsbt(parsed.document!, bound, { steps: {} }, 0, []);
    expect(result.success, result.error?.message).toBe(true);
    const psbt = bitcoin.Psbt.fromBase64(result.psbtBase64!);
    expect(psbt.data.inputs[0].nonWitnessUtxo).toBeTruthy();
    expect(psbt.data.inputs[0].witnessUtxo).toBeUndefined();
    const code = generatePSBTCode(parsed.document!, bound, 0, { steps: {} });
    const plans = extractConst(code, 'MAKER_INPUTS') as Array<{ nonWitnessUtxoHex?: string; legacy: boolean }>;
    expect(plans[0].legacy).toBe(true);
    expect(plans[0].nonWitnessUtxoHex).toBe(raw);
  });

  it('plans locktime only when no input sets sequence', () => {
    expect(planLocktime({ antiFeeSniping: false, tipHeight: 800_000, inputSequences: [undefined] }).locktime).toBe(0);
    const on = planLocktime({ antiFeeSniping: true, tipHeight: 800_000, inputSequences: [undefined] });
    expect(on.locktime).toBe(800_000);
    expect(effectiveSequence(undefined, on.locktimeEnabled)).toBe(SEQ_LOCKTIME_NO_RBF);
    const skipped = planLocktime({ antiFeeSniping: true, tipHeight: 800_000, inputSequences: [100] });
    expect(skipped.locktime).toBe(0);
    expect(skipped.locktimeEnabled).toBe(false);
    expect(effectiveSequence(100, skipped.locktimeEnabled)).toBe(100);
  });

  it('checks spent outputs, confirmations, and duplicate outpoints', () => {
    expect(
      outpointProblems({
        txid: 'aa',
        vout: 1,
        spent: true,
        spentBy: 'bb:0',
        confirmations: 3,
        minConfirmations: 1,
      })[0]
    ).toMatch(/already spent by bb:0/);
    expect(
      outpointProblems({ txid: 'aa', vout: 0, spent: false, confirmations: 0, minConfirmations: 1 })
    ).toEqual(['aa:0 has 0 confirmation(s), 1 required']);
    expect(confirmationCount({ confirmed: true, blockHeight: 100, tipHeight: 110 })).toBe(11);
    expect(findDuplicateOutpoints([{ txid: 'AA', vout: 1 }, { txid: 'aa', vout: 1 }])).toEqual(['aa:1']);
  });

  it('uses the higher of the schema dust limit and the type floor', () => {
    const p2pkh = Buffer.from(spkOf('1BitcoinEaterAddressDontSendf59kuE'), 'hex');
    const p2wpkh = Buffer.from(spkOf(P2WPKH), 'hex');
    expect(effectiveDustLimit(p2wpkh, BigInt(330), BigInt(546))).toBe(BigInt(330));
    expect(effectiveDustLimit(p2pkh, BigInt(330), BigInt(546))).toBe(BigInt(546));
    expect(effectiveDustLimit(p2wpkh, null, BigInt(546))).toBe(BigInt(294));
  });

  it('flags a fee that Coldcard would warn on or reject', () => {
    expect(presentFee(BigInt(100), BigInt(10000), 100).feeShareWarning).toBeUndefined();
    expect(presentFee(BigInt(600), BigInt(10000), 100).feeShareWarning).toBe('notice');
    expect(presentFee(BigInt(1000), BigInt(10000), 100).feeShareWarning).toBe('high');
  });

  it('renders the BIP-360 example P2MR address and refuses that class as a spend note', () => {
    const spk = Buffer.from('5220' + P2MR_PROGRAM, 'hex');
    expect(classifyScriptPubKey(spk)).toBe('P2MR');
    expect(segwitV2Address(spk)).toBe(P2MR_ADDR);
    expect(longExposureNote('P2MR', false)).toMatch(/bc1z/);
    expect(longExposureNote('P2TR', false)).toMatch(/long-exposure/);
    expect(PQ_WITNESS_BYTES['ML-DSA-44']).toBe(1312 + 2420);
  });

  it('round-trips BBQr hex frames', () => {
    const bytes = Uint8Array.from({ length: 2500 }, (_, i) => i % 256);
    const frames = encodeBbqr(bytes);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames[0].startsWith('B$HP')).toBe(true);
    expect(Buffer.from(decodeBbqr(frames)).equals(Buffer.from(bytes))).toBe(true);
  });

  it('reads BIP-32 annotations from a params file', () => {
    const origins = parseBip32Annotations({
      'CHANGE.bip32': "00112233/84'/0'/0'/1/0",
      'CHANGE.pubkey': KEY1,
    });
    expect(origins.CHANGE.path).toBe("m/84'/0'/0'/1/0");
    expect(origins.CHANGE.masterFingerprint).toBe('00112233');
    expect(origins.CHANGE.pubkey).toBe(KEY1);
  });

  it('does not throw when the parser is given random bytes', () => {
    for (let i = 0; i < 40; i++) {
      const bytes = Uint8Array.from({ length: 80 }, (_, n) => (i * 17 + n * 13) % 256);
      const text = Buffer.from(bytes).toString('latin1');
      expect(() => parseBTSL(text)).not.toThrow();
      expect(() => parseBTSL(text.replace(/ /g, '\t'))).not.toThrow();
    }
    expect(parseBTSL('').success).toBe(false);
    expect(() => parseBTSL('VERSION: 1\n\nNOT_A_SECTION:\n    nope')).not.toThrow();
  });

  it('uses the v0 hex for mempool preview when PSBT v2 export is selected', async () => {
    const example = EXAMPLES_CATALOG.find((e) => e.id === 'op_return_deploy')!;
    const parsed = parseBTSL(example.btsl);
    const document = parsed.document!;
    const u = utxo('d2'.repeat(32), 0, 80_000, P2WPKH, 'P2WPKH');
    const bound: BoundParams = {
      USER: param('UTXO', `${u.txid}:0`, u),
      PAYLOAD: param('HEX_DATA', 'aa', 'aa'),
      FEE_RATE: param('FEERATE', '1', 1),
    };
    const result = await buildSchemaPsbt(document, bound, { steps: {} }, 0, [], { psbtVersion: 2 });
    expect(result.success, result.error?.message).toBe(true);
    expect(result.previewPsbtHex).toBeTruthy();
    expect(result.psbtHex).not.toBe(result.previewPsbtHex);
    expect(psbtVersionOf(Buffer.from(result.previewPsbtHex!, 'hex'))).toBe(0);
    expect(psbtVersionOf(Buffer.from(result.psbtHex!, 'hex'))).toBe(2);
    expect(mempoolPreviewHex(result)).toBe(result.previewPsbtHex);
    const v0 = bitcoin.Psbt.fromHex(result.previewPsbtHex!);
    expect(v0.data.globalMap.unsignedTx).toBeTruthy();
  });

  it('refuses a NATIVE P2WPKH input bound to a P2PKH UTXO', async () => {
    const example = EXAMPLES_CATALOG.find((e) => e.id === 'op_return_deploy')!;
    const parsed = parseBTSL(example.btsl);
    const legacyAddr = '1BitcoinEaterAddressDontSendf59kuE';
    const script = Buffer.from(spkOf(legacyAddr), 'hex');
    const u: ResolvedUTXO = {
      txid: 'd3'.repeat(32),
      vout: 0,
      value: 80_000,
      scriptPubKey: script.toString('hex'),
      scriptType: 'P2PKH',
      address: legacyAddr,
    };
    const bound: BoundParams = {
      USER: param('UTXO', `${u.txid}:0`, u),
      PAYLOAD: param('HEX_DATA', 'aa', 'aa'),
      FEE_RATE: param('FEERATE', '1', 1),
    };
    await expect(buildSchemaPsbt(parsed.document!, bound, { steps: {} }, 0, [])).rejects.toThrow(
      /declared NATIVE_P2WPKH but chain UTXO is P2PKH/
    );
  });

  it('accepts an untyped P2PKH input and writes nonWitnessUtxo', async () => {
    const src = `VERSION: 1
CONST:
    DUST_LIMIT = 546
PSBT_SCHEMA UNTYPED_LEGACY:
    PARAMS:
        @U:UTXO
        @FEE_RATE:FEERATE
        @DEST:ADDRESS
    INPUTS:
        0:
            utxo: @U
    OUTPUTS:
        0: @DEST 10000 sats
        1: CHANGE @U.address change_amount sats
    calc:
        fees = vSize(CURRENT_PSBT) * @FEE_RATE
        change_amount = REF(@U.amount) - 10000 - fees
    ASSERT:
        0: change_amount >= DUST_LIMIT
`;
    const parsed = parseBTSL(src);
    expect(parsed.success).toBe(true);
    expect(parsed.document!.schemas[0].inputs[0].type).toBeUndefined();
    const legacyAddr = '1BitcoinEaterAddressDontSendf59kuE';
    const script = Buffer.from(spkOf(legacyAddr), 'hex');
    const prev = new bitcoin.Transaction();
    prev.version = 1;
    prev.addInput(Buffer.alloc(32), 0);
    prev.addOutput(script, BigInt(80000));
    const raw = Buffer.from(prev.toBuffer()).toString('hex');
    const u: ResolvedUTXO = {
      txid: 'd4'.repeat(32),
      vout: 0,
      value: 80_000,
      scriptPubKey: script.toString('hex'),
      scriptType: 'P2PKH',
      address: legacyAddr,
      prevTxHex: raw,
    };
    const bound: BoundParams = {
      U: param('UTXO', `${u.txid}:0`, u),
      FEE_RATE: param('FEERATE', '1', 1),
      DEST: param('ADDRESS', P2WPKH, P2WPKH),
    };
    const result = await buildSchemaPsbt(parsed.document!, bound, { steps: {} }, 0, []);
    expect(result.success, result.error?.message).toBe(true);
    const psbt = bitcoin.Psbt.fromBase64(result.psbtBase64!);
    expect(psbt.data.inputs[0].nonWitnessUtxo).toBeTruthy();
    expect(psbt.data.inputs[0].witnessUtxo).toBeUndefined();
  });

  it('emits a whitespace regex in generated buildOutput', () => {
    const example = EXAMPLES_CATALOG.find((e) => e.id === 'op_return_deploy')!;
    const parsed = parseBTSL(example.btsl);
    const u = utxo('d5'.repeat(32), 0, 80_000, P2WPKH, 'P2WPKH');
    const bound: BoundParams = {
      USER: param('UTXO', `${u.txid}:0`, u),
      PAYLOAD: param('HEX_DATA', 'aa bb', 'aa bb'),
      FEE_RATE: param('FEERATE', '1', 1),
    };
    const code = generatePSBTCode(parsed.document!, bound, 0, { steps: {} });
    expect(code).toContain(".replace(/\\s/g, '')");
    expect(code).not.toContain(".replace(/s/g, '')");
  });
});
