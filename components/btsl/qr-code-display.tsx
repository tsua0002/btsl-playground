'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { QrCode, Download, AlertTriangle } from 'lucide-react';
import { encodeBbqr } from '@/lib/btsl/bbqr';

interface QRCodeDisplayProps {
  data: string;
  label?: string;
  size?: number;
  className?: string;
}

export function QRCodeDisplay({ data, label, size = 240, className }: QRCodeDisplayProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canvasRef.current || !data) return;
    setError(null);

    QRCode.toCanvas(
      canvasRef.current,
      data,
      {
        width: size,
        margin: 2,
        errorCorrectionLevel: 'H',
        color: { dark: '#000000', light: '#ffffff' },
      },
      (err) => {
        if (err) {
          setError('Data is too large for a single QR code. Use the Copy button instead.');
        }
      }
    );
  }, [data, size]);

  const handleDownload = () => {
    if (!canvasRef.current) return;
    const url = canvasRef.current.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `psbt-qr-${Date.now()}.png`;
    a.click();
  };

  if (error) {
    return (
      <div className={`flex flex-col items-center gap-2 p-4 rounded-lg border bg-muted/30 ${className ?? ''}`}>
        <AlertTriangle className="h-6 w-6 text-amber-500" />
        <p className="text-sm text-muted-foreground text-center">{error}</p>
      </div>
    );
  }

  return (
    <div className={`flex flex-col items-center gap-3 ${className ?? ''}`}>
      {label && <p className="text-sm text-muted-foreground">{label}</p>}
      <div className="rounded-xl border-2 border-border bg-white p-3 shadow-sm">
        <canvas ref={canvasRef} className="rounded-md block" />
      </div>
      <Button variant="outline" size="sm" onClick={handleDownload}>
        <Download className="mr-2 h-4 w-4" />
        Save as PNG
      </Button>
    </div>
  );
}

interface QRCodeModalProps {
  data: string;
  label?: string;
  title?: string;
  trigger?: React.ReactNode;
}

export function QRCodeModal({ data, label, title, trigger }: QRCodeModalProps) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="outline" size="sm">
            <QrCode className="mr-2 h-4 w-4" />
            Show QR
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="h-4 w-4" />
            {title ?? 'QR Code'}
          </DialogTitle>
        </DialogHeader>
        <div className="flex flex-col items-center py-4 gap-4">
          <QRCodeDisplay data={data} label={label} size={260} />
          <p className="text-xs text-muted-foreground text-center px-2">
            Scan with SeedSigner, Coldcard, or any PSBT-compatible air-gap signing device.
            For large PSBTs, use the Copy button and transfer via SD card or USB instead.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface BbqrModalProps {
  bytes: Uint8Array;
  trigger?: React.ReactNode;
}

/** Animated BBQr (hex encoding, no zlib). Frames advance every 250ms, the rate Coldcard Q expects. */
export function BbqrModal({ bytes, trigger }: BbqrModalProps) {
  const frames = useMemo(() => encodeBbqr(bytes), [bytes]);
  const [canvasNode, setCanvasNode] = useState<HTMLCanvasElement | null>(null);
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || frames.length < 2) return;
    const timer = window.setInterval(() => {
      setIndex((i) => (i + 1) % frames.length);
    }, 250);
    return () => window.clearInterval(timer);
  }, [open, frames.length]);

  useEffect(() => {
    if (!open || !canvasNode) return;
    const frame = frames[index] ?? frames[0];
    if (!frame) return;
    let cancelled = false;
    setQrError(null);
    QRCode.toCanvas(
      canvasNode,
      frame,
      { width: 280, margin: 2, errorCorrectionLevel: 'L' },
      (err) => {
        if (cancelled) return;
        setQrError(err ? 'This frame is too large for one QR. Download the .psbt file instead.' : null);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [open, canvasNode, index, frames]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="outline" size="sm">
            <QrCode className="mr-2 h-4 w-4" />
            BBQr
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>BBQr (hex)</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col items-center gap-3 py-2">
          <p className="text-sm text-muted-foreground text-center">
            Frame {frames.length === 0 ? 0 : index + 1} of {frames.length}. Hex encoding, no compression.
            Coldcard Q can scan this series.
          </p>
          <div className="rounded-xl border-2 border-border bg-white p-3">
            <canvas ref={setCanvasNode} className="rounded-md block" />
          </div>
          {qrError && <p className="text-sm text-amber-700 text-center">{qrError}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
