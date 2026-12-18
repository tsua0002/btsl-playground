# BTSL Schema Playground

A client-side playground for the **Bitcoin Transaction Schema Language (BTSL)** — a declarative validation schema for PSBT workflows.

Parse BTSL schemas, bind parameters against live on-chain data, generate JavaScript code, and export unsigned PSBTs ready for signing.

> **All operations run entirely in your browser. No private keys are ever involved.**

## Related local workspace (`btsl-packages`)

If you use a multi-folder layout (e.g. `btsl/`), **`btsl-packages`** may sit next to this project as another **local directory** — not something this repo installs from npm or git by default. That folder is where an eventual split into publishable libraries (planned under the **`@btsl/*` npm scope**) is described; see `../btsl-packages/ARCHITECTURE.md` when present. **This repository** is self-contained: the playground and the reference engine ship in **`lib/btsl/`** here.

## What is BTSL?

BTSL is a declarative language that specifies **what a valid Bitcoin transaction should look like** before anyone signs it. It separates construction logic from validation logic, enabling independent verification of transaction invariants (fees, change, output structure) by any signer or auditor.

BTSL does not modify the PSBT format or introduce new consensus rules. It operates above BIP174/BIP370 as a pure validation layer.

- [BTSL Specification v1.0](https://github.com/tsua0002/btsl-standard)
- [Delving Bitcoin discussion](https://delvingbitcoin.org/t/btsl-bitcoin-transaction-schema-language-a-declarative-validation-schema-for-psbt-workflows/2338)

**Local spec copy:** `docs/spec/` mirrors the current markdown from the [`btsl-standard`](https://github.com/tsua0002/btsl-standard) repo (`btsl-spec-v1.0.md`, `btsl-implementation-guide-v1.0.md`, `btsl-checker-predicates-v1.0.md`) for offline reading and diffing against this codebase. It is not consumed by the app build; refresh it when the upstream spec changes.

## Validator (Checker)

The **Validator** tab runs `runCheckerPipeline` (`lib/btsl/checker-pipeline.ts`) against the [BTSL v1.0.0 spec §9.3.1](https://github.com/tsua0002/btsl-standard/blob/v1.0.0/spec/btsl-spec-v1.0.md) checker predicates: **S-1/S-2** (`ERR_13`), **I-1…I-4**, **I-3** (`ERR_11`), **O-1/O-2**, **A-1…A-5** (algebraic phase), with error codes aligned to **§5.3**. Field-level helpers live in `lib/btsl/checker-predicates.ts`.

## Pipeline

The playground implements **Maker (construction)** and **Validator (Checker, §9.3.1)** from the spec:

```
Schema Input → Parameter Binding → Code Generation → PSBT Output
                                      └→ Validator tab: paste PSBT, replay calc, field-level + algebraic checks
```

1. **Schema Input** — Paste or select a BTSL schema from the built-in catalog.
2. **Parameter Binding** — Fill `@PARAM` values (UTXOs, addresses, fee rate). UTXOs are fetched live from Blockstream API, fee rates from Mempool.space.
3. **Code Generation** — Generates standalone JavaScript from the same field plan the Maker uses (`sequence`, BIP-371 tap leaves, `nonWitnessUtxo`, optional BIP-32 origins), runs `calc`, evaluates `ASSERT`, and performs the zero-trust audit (balance check, per-type dust check, weight check).
4. **PSBT Output** — Export the unsigned PSBT as Base64, Hex, a `.psbt` file, or BBQr (hex frames). Optional PSBT v2 and an optional proprietary schema hash. Import into Sparrow, Coldcard, bitcoin-cli, or any BIP174-compatible signer.
5. **Validator** — Same bindings (and optional `.params` merge) plus a PSBT: independent chain fetch for inputs, **O-1/O-2**, ASSERT replay, balance and dust checks per §9.3.1.

## Built-in Examples

| Example | Pattern | Spec Section |
|---------|---------|-------------|
| Simple Payment | `From(@PUBKEY)` + CHANGE | §6.5 |
| TRI-COUNT | Multi-input shared settlement | §6.1 |
| Multisig 1-of-2 / 2-of-2 | P2WSH SCRIPT_DEFS + witness_data | §6.2 |
| OP_RETURN Deploy | OP_RETURN + CHANGE | §6.3 |
| Taproot Vault | P2TR + DEPENDS_ON workflow | §6.4 |

## Getting Started

```bash
pnpm install
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000).

## Tests

```bash
pnpm test
```

Parser corpus tests validate all built-in examples and error cases against deterministic snapshots.

## Status

The playground tracks **BTSL v1.0** plus signer-facing PSBT fields: **Maker** (PSBT construction, `calc`, generated code on the same plan) and **Checker / Validator** (`runCheckerPipeline`, §9.3.1, including PSBT v2 input). Behavior is intended to match the normative spec; report gaps against `docs/spec/` or the upstream [btsl-standard](https://github.com/tsua0002/btsl-standard) repo. Witness v2 / 32-byte programs are shown as experimental `bc1z…` addresses and are not spendable here.

## License

[MIT](LICENSE)
