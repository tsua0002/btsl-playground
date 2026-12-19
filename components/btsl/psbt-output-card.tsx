'use client';

import { useState, useCallback, useEffect, useMemo } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import {
  FileOutput,
  Copy,
  CheckCircle,
  AlertTriangle,
  ArrowRightLeft,
  Info,
  Lock,
  Unlock,
  ExternalLink,
  QrCode,
  Download,
} from 'lucide-react';
import type { ExecutionResult } from './code-generation-card';
import type { WorkflowContext } from '@/lib/btsl/types';
import { BbqrModal, QRCodeModal } from '@/components/btsl/qr-code-display';
import { downloadPsbt, psbtFilename } from '@/lib/btsl/psbt-codec';
import { mempoolPreviewHex } from '@/lib/btsl/mempool-preview';

interface PSBTOutputCardProps {
  result: ExecutionResult | null;
  /** All per-schema results (workflow pack). */
  allResults?: Record<string, ExecutionResult | null>;
  schemaName?: string | null;
  workflowContext?: WorkflowContext;
  onSetTxid?: (schemaName: string, txid: string) => void;
  disabled?: boolean;
  /** When true, show txid capture for multi-step workflows (schema uses DEPENDS_ON). */
  showWorkflowStep?: boolean;
  /** Blockchain explorer link template with {txid} placeholder */
  explorerLinkTemplate?: string;
}

export function PSBTOutputCard({
  result,
  allResults,
  schemaName,
  workflowContext,
  onSetTxid,
  disabled,
  showWorkflowStep = false,
  explorerLinkTemplate,
}: PSBTOutputCardProps) {
  const [copiedBase64, setCopiedBase64] = useState(false);
  const [copiedHex, setCopiedHex] = useState(false);
  const [copiedPack, setCopiedPack] = useState(false);
  const [txidDraft, setTxidDraft] = useState('');

  useEffect(() => {
    if (!schemaName) return;
    const existing = workflowContext?.steps?.[schemaName]?.txid ?? '';
    setTxidDraft(existing);
  }, [schemaName, workflowContext?.steps]);

  const handleCopyBase64 = useCallback(async () => {
    if (!result?.psbtBase64) return;
    try {
      await navigator.clipboard.writeText(result.psbtBase64);
      setCopiedBase64(true);
      setTimeout(() => setCopiedBase64(false), 2000);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  }, [result?.psbtBase64]);

  const handleCopyHex = useCallback(async () => {
    if (!result?.psbtHex) return;
    try {
      await navigator.clipboard.writeText(result.psbtHex);
      setCopiedHex(true);
      setTimeout(() => setCopiedHex(false), 2000);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  }, [result?.psbtHex]);

  const packHex = useMemo(() => {
    if (!allResults) return '';
    const parts: string[] = [];
    for (const [name, r] of Object.entries(allResults)) {
      if (!r?.success || !r.psbtHex) continue;
      parts.push(`=== ${name} ===`, r.psbtHex, '');
    }
    return parts.join('\n').trim();
  }, [allResults]);

  const handleCopyPack = useCallback(async () => {
    if (!packHex) return;
    try {
      await navigator.clipboard.writeText(packHex);
      setCopiedPack(true);
      setTimeout(() => setCopiedPack(false), 2000);
    } catch (error) {
      console.error('Failed to copy pack:', error);
    }
  }, [packHex]);

  const mempoolPreviewHref = useMemo(() => {
    if (!result?.success) return null;
    const hex = mempoolPreviewHex(result);
    if (!hex) return null;
    return `https://mempool.space/tx/preview#tx=${encodeURIComponent(hex)}`;
  }, [result]);

  /** Practical URL length limits vary by browser; warn only on very large PSBTs. */
  const mempoolPreviewMaybeTooLong = (result ? mempoolPreviewHex(result)?.length ?? 0 : 0) > 16_000;

  const psbtBytes = useMemo(() => {
    const b64 = result?.success ? result.psbtBase64 : undefined;
    if (!b64) return new Uint8Array();
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }, [result]);

  const handleDownload = useCallback(() => {
    if (!psbtBytes.length) return;
    downloadPsbt(psbtBytes, psbtFilename(schemaName ?? undefined, result?.summary?.psbtVersion ?? 0));
  }, [psbtBytes, schemaName, result?.summary?.psbtVersion]);

  if (disabled || !result?.success) {
    return (
      <Card className="opacity-50">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileOutput className="h-5 w-5" />
            Card 4 - PSBT Output
          </CardTitle>
          <CardDescription>
            View and export the generated PSBT
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Waiting for Execution</AlertTitle>
            <AlertDescription>
              Run the generated code successfully to view the PSBT output.
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  const { psbtBase64, psbtHex, summary } = result;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <FileOutput className="h-5 w-5" />
              Card 4 - PSBT Output
            </CardTitle>
            <CardDescription>
              View and export the generated PSBT
            </CardDescription>
          </div>
          <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-200">
            <Lock className="mr-1 h-3 w-3" />
            UNSIGNED
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Status Banner */}
        <Alert className="border-blue-200 bg-blue-50">
          <Info className="h-4 w-4 text-blue-600" />
          <AlertTitle className="text-blue-800">Ready for Signing</AlertTitle>
          <AlertDescription className="text-blue-700">
            This PSBT is unsigned and ready to be imported into a signing device.
            <br />
            <span className="text-sm">
              Compatible with: Sparrow Wallet, Coldcard, Ledger, bitcoin-cli analyzepsbt
            </span>
          </AlertDescription>
        </Alert>

        {mempoolPreviewHref && (
          <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted-foreground">
              Inspect inputs and outputs in mempool.space&apos;s preview (unsigned PSBT as hex in the URL fragment).
              {summary?.psbtVersion === 2 ? (
                <>
                  {' '}
                  PSBT v2 is selected for copy and download. This preview link uses the v0 encoding, because mempool.space reads the unsigned transaction that v2 omits.
                </>
              ) : null}
            </p>
            <Button variant="outline" size="sm" className="shrink-0" asChild>
              <a
                href={mempoolPreviewHref}
                target="_blank"
                rel="noopener noreferrer"
                title={
                  mempoolPreviewMaybeTooLong
                    ? 'This PSBT is very large; if the page fails to load, use a shorter example or copy hex into mempool manually.'
                    : undefined
                }
              >
                <ExternalLink className="mr-2 h-4 w-4" />
                Preview on mempool.space
              </a>
            </Button>
          </div>
        )}

        {schemaName && showWorkflowStep && (
          <div className="rounded-lg border p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">Workflow step</div>
                <div className="text-xs text-muted-foreground font-mono">{schemaName}</div>
              </div>
              <Badge variant="outline">
                {workflowContext?.steps?.[schemaName]?.txid ? (
                  <>
                    <Unlock className="mr-1 h-3 w-3" />
                    Txid set
                  </>
                ) : (
                  <>
                    <Lock className="mr-1 h-3 w-3" />
                    Locked for children
                  </>
                )}
              </Badge>
            </div>

            <div className="grid gap-2">
              <Label htmlFor="workflow-txid" className="text-xs">
                Parent txid for the next step (predicted or after signing)
              </Label>
              <div className="flex gap-2">
                <Input
                  id="workflow-txid"
                  placeholder="64-hex txid"
                  value={txidDraft}
                  onChange={(e) => setTxidDraft(e.target.value)}
                  className="font-mono text-sm"
                />
                <Button
                  variant="outline"
                  onClick={() => onSetTxid?.(schemaName, txidDraft)}
                  disabled={!onSetTxid}
                >
                  Save
                </Button>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
                <span>
                  Child schemas with <span className="font-mono">DEPENDS_ON</span> can chain immediately — enter this
                  txid on the next step even before broadcast.
                </span>
                {explorerLinkTemplate && /^[0-9a-fA-F]{64}$/.test(txidDraft.trim()) && (
                  <a
                    href={explorerLinkTemplate.replace('{txid}', txidDraft.trim())}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 text-primary hover:underline"
                  >
                    View on Blockstream <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button onClick={handleDownload} variant="outline">
            <Download className="mr-2 h-4 w-4" />
            Download .psbt
          </Button>
          <BbqrModal
            bytes={psbtBytes}
            trigger={
              <Button variant="outline">
                <QrCode className="mr-2 h-4 w-4" />
                BBQr
              </Button>
            }
          />
        </div>

        {/* PSBT Formats */}
        <Tabs defaultValue="hex">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="hex">Hex</TabsTrigger>
            <TabsTrigger value="base64">Base64</TabsTrigger>
          </TabsList>

          <TabsContent value="base64" className="space-y-2">
            <div className="relative">
              <div className="rounded-xl border bg-muted/30 p-4">
                <pre className="text-xs font-mono break-all whitespace-pre-wrap max-h-[150px] overflow-auto">
                  {psbtBase64}
                </pre>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="absolute right-2 top-2"
                onClick={handleCopyBase64}
              >
                {copiedBase64 ? (
                  <CheckCircle className="h-4 w-4 text-green-600" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleCopyBase64} variant="outline" className="flex-1">
                <Copy className="mr-2 h-4 w-4" />
                Copy Base64
              </Button>
              <QRCodeModal
                data={psbtBase64 ?? ''}
                title="PSBT QR Code (Base64)"
                label="Scan with SeedSigner, Coldcard, or compatible device"
                trigger={
                  <Button variant="outline" size="sm" className="shrink-0">
                    <QrCode className="mr-2 h-4 w-4" />
                    QR Code
                  </Button>
                }
              />
            </div>
          </TabsContent>

          <TabsContent value="hex" className="space-y-2">
            <div className="relative">
              <div className="rounded-xl border bg-muted/30 p-4">
                <pre className="text-xs font-mono break-all whitespace-pre-wrap max-h-[150px] overflow-auto">
                  {psbtHex}
                </pre>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="absolute right-2 top-2"
                onClick={handleCopyHex}
              >
                {copiedHex ? (
                  <CheckCircle className="h-4 w-4 text-green-600" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
            </div>
            <div className="flex gap-2">
              <Button onClick={handleCopyHex} variant="outline" className="flex-1">
                <Copy className="mr-2 h-4 w-4" />
                Copy Hex
              </Button>
              <QRCodeModal
                data={psbtHex ?? ''}
                title="PSBT QR Code (Hex)"
                label="Scan with compatible signing device"
                trigger={
                  <Button variant="outline" size="sm" className="shrink-0">
                    <QrCode className="mr-2 h-4 w-4" />
                    QR Code
                  </Button>
                }
              />
            </div>
          </TabsContent>
        </Tabs>

        {packHex && (
          <div className="flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted-foreground">
              Copy every unsigned PSBT hex built in this workflow (one block per schema).
            </p>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void handleCopyPack()}>
              {copiedPack ? <CheckCircle className="mr-2 h-4 w-4 text-green-600" /> : <Copy className="mr-2 h-4 w-4" />}
              Copy all hex
            </Button>
          </div>
        )}

        {/* How to sign */}
        <div className="rounded-xl border bg-muted/30 p-4">
          <div className="text-sm font-medium mb-2">How to sign this PSBT</div>
          <Accordion type="single" collapsible>
            <AccordionItem value="seedsigner">
              <AccordionTrigger>
                <span className="flex items-center gap-2">
                  SeedSigner / Air-Gap QR Devices
                  <span className="ml-1 text-xs text-muted-foreground font-normal">
                    (recommended for cold storage)
                  </span>
                </span>
              </AccordionTrigger>
              <AccordionContent>
                <ol className="list-decimal ml-4 space-y-1.5 text-sm">
                  <li>
                    Click <strong>QR Code</strong> on the Base64 tab above to show the PSBT as a scannable QR code.
                  </li>
                  <li>
                    On your SeedSigner: navigate to <span className="font-mono">Sign → PSBT</span> and scan the QR.
                  </li>
                  <li>SeedSigner will show transaction details — verify the outputs and fee carefully.</li>
                  <li>Approve the signing. SeedSigner will display a signed PSBT as a QR code.</li>
                  <li>Scan the signed QR back into a coordinator (Sparrow, Specter) and broadcast.</li>
                </ol>
                <p className="text-xs text-muted-foreground mt-2">
                  For large PSBTs, use Sparrow as an intermediary coordinator which supports animated QR / UR encoding for
                  Coldcard and SeedSigner.
                </p>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="sparrow">
              <AccordionTrigger>Sparrow Wallet (desktop)</AccordionTrigger>
              <AccordionContent>
                <ol className="list-decimal ml-4 space-y-1 text-sm">
                  <li>Copy the PSBT Base64 from this page.</li>
                  <li>In Sparrow: <span className="font-mono">File → Import PSBT</span> (or paste into the PSBT import dialog).</li>
                  <li>Review inputs/outputs and fee rate, then click <span className="font-mono">Sign</span>.</li>
                  <li>Export the signed PSBT or broadcast directly.</li>
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="bitcoin_core">
              <AccordionTrigger>bitcoin-cli / Bitcoin Core (RPC)</AccordionTrigger>
              <AccordionContent>
                <ol className="list-decimal ml-4 space-y-1 text-sm">
                  <li>Copy the PSBT Base64 from this page.</li>
                  <li>Inspect: <span className="font-mono">bitcoin-cli analyzepsbt \"&lt;base64&gt;\"</span></li>
                  <li>Sign: <span className="font-mono">bitcoin-cli walletprocesspsbt \"&lt;base64&gt;\"</span></li>
                  <li>Finalize: <span className="font-mono">bitcoin-cli finalizepsbt \"&lt;signed_base64&gt;\"</span></li>
                  <li>Broadcast the resulting raw transaction hex.</li>
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="hardware">
              <AccordionTrigger>Coldcard / hardware wallets</AccordionTrigger>
              <AccordionContent>
                <ol className="list-decimal ml-4 space-y-1 text-sm">
                  <li>Download the <span className="font-mono">.psbt</span> file (or copy Base64) and load it into Sparrow, or copy it to the Coldcard SD card.</li>
                  <li>Export to the hardware device (QR / file / USB depending on device).</li>
                  <li>Verify outputs and fee rate on-device, then sign.</li>
                  <li>Import the signed PSBT back into the coordinator and broadcast.</li>
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="web_signers">
              <AccordionTrigger>Browser wallets (via LaserEyes demo)</AccordionTrigger>
              <AccordionContent>
                <ol className="list-decimal ml-4 space-y-1 text-sm">
                  <li>Open <span className="font-mono">demo.lasereyes.build</span>.</li>
                  <li>Connect your browser wallet (Unisat / Xverse / Wizz / etc.).</li>
                  <li>Paste the PSBT Hex into <span className="font-mono">Unsigned PSBT</span>.</li>
                  <li>Sign, then copy the resulting <span className="font-mono">Signed PSBT</span> (or final tx) and broadcast.</li>
                </ol>
                <div className="text-xs text-muted-foreground mt-2">
                  Note: many browser wallets do not expose a native “sign PSBT” UI directly; LaserEyes acts as the signing UI layer.
                  Always verify outputs and fees before signing. Use at your own risk for anything beyond demos.
                </div>
              </AccordionContent>
            </AccordionItem>

          </Accordion>
          <div className="text-xs text-muted-foreground mt-2">
            Always verify outputs and fee rate in your signing wallet before signing.
          </div>
        </div>

        {/* Human-readable Summary */}
        {summary && (
          <div className="rounded-lg border bg-muted/20 p-4 space-y-4">
            <h4 className="font-semibold flex items-center gap-2">
              <ArrowRightLeft className="h-4 w-4" />
              Transaction Summary
            </h4>
            
            {/* Inputs */}
            <div>
              <h5 className="text-sm font-medium text-muted-foreground mb-2">
                Inputs ({summary.inputs.length})
              </h5>
              <div className="space-y-1">
                {summary.inputs.map((input, idx) => (
                  <div key={idx} className="flex justify-between text-sm font-mono bg-background rounded px-3 py-2">
                    <span className="text-muted-foreground">Input {input.index}</span>
                    <span className="font-semibold">{parseInt(input.value).toLocaleString()} sats</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Outputs */}
            <div>
              <h5 className="text-sm font-medium text-muted-foreground mb-2">
                Outputs ({summary.outputs.length})
              </h5>
              <div className="space-y-1">
                {summary.outputs.map((output, idx) => (
                  <div key={idx} className="flex justify-between gap-3 text-sm font-mono bg-background rounded px-3 py-2">
                    <span className="text-muted-foreground">
                      Output {output.index}
                      {output.role === 'CHANGE' ? ' · CHANGE' : output.role ? ` · ${output.role}` : ''}
                      {output.address ? ` · ${output.address}` : ''}
                    </span>
                    <span className="font-semibold shrink-0">
                      {output.value === '0' ? 'OP_RETURN' : `${parseInt(output.value).toLocaleString()} sats`}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Fees & vSize */}
            <div className="grid grid-cols-2 gap-4 pt-2 border-t">
              <div className="text-center">
                <p className="text-sm text-muted-foreground">Fees</p>
                <p className="text-lg font-semibold font-mono">{parseInt(summary.fees).toLocaleString()} sats</p>
              </div>
              <div className="text-center">
                <p className="text-sm text-muted-foreground">vSize</p>
                <p className="text-lg font-semibold font-mono">{summary.vsize} vB</p>
              </div>
            </div>

            {/* Fee Rate */}
            <div className="grid grid-cols-2 gap-4 pt-2 border-t text-center">
              <div>
                <p className="text-sm text-muted-foreground">Effective Fee Rate</p>
                <p className="text-lg font-semibold font-mono">
                  {summary.feeRateSatVb ?? (parseInt(summary.fees) / summary.vsize).toFixed(2)} sat/vB
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Fee share of inputs</p>
                <p className="text-lg font-semibold font-mono">{summary.feeSharePct ?? '—'}</p>
              </div>
            </div>
            {summary.locktime ? (
              <p className="text-xs text-muted-foreground text-center">nLockTime {summary.locktime}</p>
            ) : null}
            {summary.psbtVersion === 2 ? (
              <p className="text-xs text-muted-foreground text-center">Exported as PSBT v2</p>
            ) : null}
            {summary.feeShareWarning === 'high' && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>Fee share above 10%</AlertTitle>
                <AlertDescription>
                  This fee is {summary.feeSharePct} of the input value. Coldcard rejects fees above 10% of the total by default.
                </AlertDescription>
              </Alert>
            )}
            {summary.feeShareWarning === 'notice' && (
              <Alert>
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>Fee share above 5%</AlertTitle>
                <AlertDescription>
                  This fee is {summary.feeSharePct} of the input value. Coldcard warns above 5% by default.
                </AlertDescription>
              </Alert>
            )}
            {summary.changeMissingBip32 && (
              <Alert>
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>CHANGE is not labeled for the signer</AlertTitle>
                <AlertDescription>
                  Coldcard treats an output as change only when the PSBT carries its BIP-32 path. Add
                  NAME.bip32 and NAME.pubkey lines to the .params file if you want that label.
                </AlertDescription>
              </Alert>
            )}
            {summary.outputs.some((o) => o.note) && (
              <div className="space-y-1 text-xs text-muted-foreground">
                {summary.outputs.filter((o) => o.note).map((o) => (
                  <p key={o.index}>Output {o.index}: {o.note}</p>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Finalization Section */}
        <div className="rounded-lg border p-4 space-y-3 opacity-60">
          <h4 className="font-semibold flex items-center gap-2">
            <Unlock className="h-4 w-4" />
            Finalization
            <Badge variant="outline" className="text-xs ml-2">Coming with Validator</Badge>
          </h4>
          <p className="text-sm text-muted-foreground">
            PSBT finalization and independent verification (Validator pipeline) will be available in a future update.
            For now, sign this PSBT with your wallet and broadcast via your preferred tool.
          </p>
        </div>

        {/* Export Hint */}
        <Alert className="rounded-xl">
          <Info className="h-4 w-4" />
          <AlertTitle>Next Steps</AlertTitle>
          <AlertDescription>
            <ol className="list-decimal list-inside mt-2 space-y-1 text-sm">
              <li>Copy the PSBT Base64 above (or use QR for air-gap devices)</li>
              <li>Import into your signing device (Sparrow, Coldcard, SeedSigner, etc.)</li>
              <li>Review all outputs and the fee rate carefully before signing</li>
              <li>Sign with your hardware wallet or software signer</li>
              <li>Broadcast the signed transaction</li>
              <li>
                Verify the confirmed transaction on{' '}
                <a
                  href="https://blockstream.info"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline inline-flex items-center gap-1"
                >
                  Blockstream Explorer <ExternalLink className="h-3 w-3" />
                </a>
                {' '}or{' '}
                <a
                  href="https://mempool.space"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline inline-flex items-center gap-1"
                >
                  Mempool.space <ExternalLink className="h-3 w-3" />
                </a>
              </li>
            </ol>
          </AlertDescription>
        </Alert>
      </CardContent>
    </Card>
  );
}
