'use client';

import { useState, useCallback, useRef } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';
import { Code, Play, Copy, CheckCircle, XCircle, AlertTriangle, Terminal } from 'lucide-react';
import {
  BTSLDocument,
  BoundParams,
  ERROR_CODES,
  WARNING_CODES,
} from '@/lib/btsl/types';
import { generatePSBTCode } from '@/lib/btsl/code-generator';
import { buildSchemaPsbt, type BuildPsbtResult } from '@/lib/btsl/build-schema-psbt';
import { prepareMakerContext, type MakerBuildOptions } from '@/lib/btsl/maker-plan';
import { fetchPrevTx, fetchTipHeight } from '@/lib/btsl/api';
import { PQ_WITNESS_BYTES } from '@/lib/btsl/pq';
import { attachWorkflowUtxoBindings } from '@/lib/btsl/workflow-chain';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneLight } from 'react-syntax-highlighter/dist/cjs/styles/prism';

interface CodeGenerationCardProps {
  document: BTSLDocument | null;
  boundParams: BoundParams | null;
  workflowContext?: import('@/lib/btsl/types').WorkflowContext;
  schemaIndex?: number;
  onResult: (result: ExecutionResult) => void;
  disabled?: boolean;
  /** Original schema text, used when attaching the proprietary schema hash. */
  schemaSource?: string;
}

export type ExecutionResult = BuildPsbtResult;

export function CodeGenerationCard({ document, boundParams, workflowContext, schemaIndex = 0, onResult, disabled, schemaSource }: CodeGenerationCardProps) {
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutionResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [antiFeeSniping, setAntiFeeSniping] = useState(false);
  const [includeFullPrevTx, setIncludeFullPrevTx] = useState(false);
  const [psbtV2, setPsbtV2] = useState(false);
  const [attachDigest, setAttachDigest] = useState(false);
  const [pqWitnessExtra, setPqWitnessExtra] = useState(0);
  const logsRef = useRef<string[]>([]);

  const makerOptions = useCallback((): MakerBuildOptions => ({
    antiFeeSniping,
    includeFullPrevTxForSegwit: includeFullPrevTx,
    psbtVersion: psbtV2 ? 2 : 0,
    attachSchemaDigest: attachDigest,
    schemaSource,
    pqWitnessExtraBytes: pqWitnessExtra,
  }), [antiFeeSniping, includeFullPrevTx, psbtV2, attachDigest, schemaSource, pqWitnessExtra]);

  const handleGenerate = useCallback(async () => {
    if (!document || !boundParams) return;

    setIsGenerating(true);
    setExecutionResult(null);
    logsRef.current = [];

    try {
      const schema = document.schemas[schemaIndex];
      const prepared = await prepareMakerContext(
        document,
        schema,
        boundParams,
        makerOptions(),
        { fetchPrevTx, fetchTipHeight }
      );
      const code = generatePSBTCode(
        document,
        prepared.bound,
        schemaIndex,
        workflowContext ?? { steps: {} },
        prepared.options
      );
      setGeneratedCode(code);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Code generation failed';
      setExecutionResult({
        success: false,
        error: {
          code: errorMsg.match(/BTSL_ERR_[0-9]+[a-z]?/)?.[0] ?? 'BTSL_ERR_00',
          message: errorMsg
        },
        logs: []
      });
    }

    setIsGenerating(false);
  }, [document, boundParams, schemaIndex, workflowContext, makerOptions]);

  const handleRun = useCallback(async () => {
    if (!generatedCode) return;

    setIsRunning(true);
    logsRef.current = [];

    // Create a custom console to capture logs
    const logs: string[] = [];
    const originalConsole = { ...console };

    const captureConsole = {
      log: (...args: unknown[]) => {
        const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        logs.push(msg);
        originalConsole.log(...args);
      },
      warn: (...args: unknown[]) => {
        const msg = '[WARN] ' + args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        logs.push(msg);
        originalConsole.warn(...args);
      },
      error: (...args: unknown[]) => {
        const msg = '[ERROR] ' + args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        logs.push(msg);
        originalConsole.error(...args);
      }
    };

    try {
      // Create a blob URL for the code and execute it as a module
      // For browser execution, we need to handle this carefully
      
      // Since we can't easily run ESM with dynamic imports in all browsers,
      // we'll simulate the execution by parsing the code and extracting results
      
      // Replace console calls in the code
      const modifiedCode = generatedCode
        .replace(/console\.log/g, 'captureConsole.log')
        .replace(/console\.warn/g, 'captureConsole.warn')
        .replace(/console\.error/g, 'captureConsole.error');

      // Execute in a sandboxed way (simplified for demo)
      // In production, you'd use a proper sandbox or web worker
      
      // For now, we'll simulate the execution by extracting the bound params
      // and calculating the PSBT in a more direct way
      
      const wf = workflowContext ?? { steps: {} };
      const bound = await attachWorkflowUtxoBindings(document!, schemaIndex, boundParams!, wf);
      const schema = document!.schemas[schemaIndex];
      const prepared = await prepareMakerContext(document!, schema, bound, makerOptions(), {
        fetchPrevTx,
        fetchTipHeight,
      });
      const code = generatePSBTCode(document!, prepared.bound, schemaIndex, wf, prepared.options);
      setGeneratedCode(code);
      const simulatedResult = await buildSchemaPsbt(
        document!,
        prepared.bound,
        wf,
        schemaIndex,
        logs,
        prepared.options
      );
      
      setExecutionResult(simulatedResult);
      logsRef.current = logs;
      
      if (simulatedResult.success) {
        onResult(simulatedResult);
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Execution failed';
      const errorCode = errorMsg.match(/BTSL_ERR_\d+[a-z]?/)?.[0] || 'BTSL_ERR_00';
      
      logs.push(`[ERROR] ${errorMsg}`);
      
      setExecutionResult({
        success: false,
        error: {
          code: errorCode,
          message: errorMsg,
        },
        logs
      });
      logsRef.current = logs;
    }

    setIsRunning(false);
  }, [generatedCode, document, boundParams, onResult, schemaIndex, workflowContext, makerOptions]);

  const handleCopy = useCallback(async () => {
    if (!generatedCode) return;
    
    try {
      await navigator.clipboard.writeText(generatedCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  }, [generatedCode]);

  return (
    <Card className={disabled ? 'opacity-50' : ''}>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Code className="h-5 w-5" />
              Card 3 - Code Generation & Execution
            </CardTitle>
            <CardDescription>
              Generate and run JavaScript code to produce the PSBT
            </CardDescription>
          </div>
          {executionResult && (
            executionResult.success ? (
              <Badge variant="default" className="bg-green-600 hover:bg-green-700">
                <CheckCircle className="mr-1 h-3 w-3" />
                Success
              </Badge>
            ) : (
              <Badge variant="destructive">
                <XCircle className="mr-1 h-3 w-3" />
                {executionResult.error?.code || 'Error'}
              </Badge>
            )
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {disabled && (
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Waiting for Parameters</AlertTitle>
            <AlertDescription>
              Confirm parameter binding first to unlock code generation.
            </AlertDescription>
          </Alert>
        )}

        {!disabled && (
          <>
            <div className="rounded-lg border p-3 space-y-3">
              <p className="text-sm font-medium">Signer options</p>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="opt-locktime" className="text-sm font-normal">
                  Anti-fee-sniping nLockTime (current height). Skipped when an input sets sequence.
                </Label>
                <Switch id="opt-locktime" checked={antiFeeSniping} onCheckedChange={setAntiFeeSniping} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="opt-prevtx" className="text-sm font-normal">
                  Include the full previous transaction on segwit inputs. Legacy inputs always include it.
                </Label>
                <Switch id="opt-prevtx" checked={includeFullPrevTx} onCheckedChange={setIncludeFullPrevTx} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="opt-v2" className="text-sm font-normal">
                  Export PSBT v2 (BIP-370). v0 stays the default.
                </Label>
                <Switch id="opt-v2" checked={psbtV2} onCheckedChange={setPsbtV2} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="opt-digest" className="text-sm font-normal">
                  Attach the schema SHA-256 as a proprietary PSBT field (id BTSL). Off by default.
                </Label>
                <Switch id="opt-digest" checked={attachDigest} onCheckedChange={setAttachDigest} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="opt-pq" className="text-sm font-normal">
                  Extra witness bytes for the fee estimate only (ML-DSA-44 material is about {PQ_WITNESS_BYTES['ML-DSA-44']} bytes before the leaf).
                </Label>
                <Input
                  id="opt-pq"
                  type="number"
                  min={0}
                  value={pqWitnessExtra}
                  onChange={(e) => setPqWitnessExtra(Math.max(0, Number(e.target.value) || 0))}
                  className="h-8 w-28"
                />
              </div>
            </div>

            <Button 
              onClick={() => void handleGenerate()} 
              className="w-full"
              disabled={isGenerating}
            >
              {isGenerating ? (
                <>
                  <Spinner className="mr-2 h-4 w-4" />
                  Generating...
                </>
              ) : (
                <>
                  <Code className="mr-2 h-4 w-4" />
                  Generate Code
                </>
              )}
            </Button>

            {generatedCode && (
              <>
                <div className="relative">
                  <div className="absolute right-2 top-2 z-10">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleCopy}
                    >
                      {copied ? (
                        <CheckCircle className="h-4 w-4 text-green-600" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </Button>
                  </div>
                  <div className="max-h-[400px] overflow-auto rounded-lg border bg-muted/20">
                    <SyntaxHighlighter
                      language="javascript"
                      style={oneLight}
                      customStyle={{
                        margin: 0,
                        padding: '1rem',
                        fontSize: '0.75rem',
                        background: 'transparent'
                      }}
                      wrapLongLines
                    >
                      {generatedCode}
                    </SyntaxHighlighter>
                  </div>
                </div>

                <Button 
                  onClick={handleRun}
                  className="w-full"
                  variant="secondary"
                  disabled={isRunning}
                >
                  {isRunning ? (
                    <>
                      <Spinner className="mr-2 h-4 w-4" />
                      Running...
                    </>
                  ) : (
                    <>
                      <Play className="mr-2 h-4 w-4" />
                      Run
                    </>
                  )}
                </Button>
              </>
            )}

            {/* Console Output */}
            {logsRef.current.length > 0 && (
              <div className="rounded-lg border bg-slate-900 p-4">
                <div className="mb-2 flex items-center gap-2 text-sm text-slate-400">
                  <Terminal className="h-4 w-4" />
                  Console Output
                </div>
                <div className="max-h-[200px] overflow-auto font-mono text-xs">
                  {logsRef.current.map((log, idx) => (
                    <div
                      key={idx}
                      className={`py-0.5 ${
                        log.includes('[ERROR]') ? 'text-red-400' :
                        log.includes('[WARN]') ? 'text-yellow-400' :
                        log.startsWith('[BTSL]') ? 'text-green-400' :
                        'text-slate-300'
                      }`}
                    >
                      {log}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Error Display */}
            {executionResult && !executionResult.success && executionResult.error && (
              <Alert variant="destructive">
                <XCircle className="h-4 w-4" />
                <AlertTitle>{executionResult.error.code}</AlertTitle>
                <AlertDescription>
                  <span className="block font-medium text-foreground">{executionResult.error.message}</span>
                  {ERROR_CODES[executionResult.error.code] &&
                    ERROR_CODES[executionResult.error.code] !== executionResult.error.message && (
                      <span className="mt-1 block text-xs opacity-90">
                        {ERROR_CODES[executionResult.error.code]}
                      </span>
                    )}
                </AlertDescription>
              </Alert>
            )}

            {/* Success Summary */}
            {executionResult?.success && executionResult.summary && (
              <Alert className="border-green-500 bg-green-50">
                <CheckCircle className="h-4 w-4 text-green-600" />
                <AlertTitle className="text-green-800">PSBT Generated Successfully</AlertTitle>
                <AlertDescription className="text-green-700">
                  <div className="mt-2 space-y-1 text-sm">
                    <p>Inputs: {executionResult.summary.inputs.length}</p>
                    <p>Outputs: {executionResult.summary.outputs.length}</p>
                    <p>Fees: {parseInt(executionResult.summary.fees).toLocaleString()} sats</p>
                    <p>vSize: {executionResult.summary.vsize} vBytes</p>
                  </div>
                </AlertDescription>
              </Alert>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
