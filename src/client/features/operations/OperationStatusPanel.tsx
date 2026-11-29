import { useState } from 'react';
import { CheckCircle2, ChevronUp, Loader2, Unplug, WifiOff, X, XCircle } from 'lucide-react';
import type { OperationDto, WifiConnectResultDto } from '@shared/types';
import { CONNECT_STAGE } from '@/lib/labels';
import { formatDuration } from '@/lib/format';
import { operationTypeLabel } from '@/lib/operationTracking';
import { Button, Dialog } from '@/components/ui';
import { ConnectionProgress } from '@/features/wifi/ConnectionProgress';
import { useOperationTracker } from './OperationTracker';

/** Explains a temporary loss of the device without pretending the operation failed. */
export function DeviceUnreachableNotice({ stalled, lostForMs }: { stalled: boolean; lostForMs: number }) {
  return (
    <div className={`rounded-lg border p-3 text-xs ${stalled ? 'border-danger/40 bg-danger/5' : 'border-warning/30 bg-warning/5'}`} role="status">
      <p className="flex items-center gap-2 font-medium text-fg">
        {stalled ? <WifiOff className="h-3.5 w-3.5 text-danger" /> : <Loader2 className="h-3.5 w-3.5 animate-spin text-warning" />}
        {stalled ? 'Still cannot reach the device' : 'Device temporarily unreachable'} · {formatDuration(Math.round(lostForMs / 1000))}
      </p>
      <p className="mt-1 text-muted">
        The operation keeps running on the device. When the access point changes channel, phones and computers often drop off its Wi-Fi.
        If this page does not recover by itself, reconnect to the <b>Rascal-Device</b> Wi-Fi network manually. The result will appear here as soon as the device is reachable again.
      </p>
      {stalled && <p className="mt-1 text-muted">If the change failed, the device restores its previous configuration on its own (network guard), even without this page.</p>}
    </div>
  );
}

/**
 * Floating status for the tracked operation when no dialog shows it (dialog closed, other page,
 * or after a reload). Never an endless modal: it can always be collapsed or dismissed.
 */
export function OperationStatusPanel() {
  const t = useOperationTracker();
  const [open, setOpen] = useState(false);
  if (!t.trackedId || t.inlineViews > 0) return null;
  const op = t.op;
  const finished = t.view === 'finished';
  const ok = op?.status === 'succeeded';
  const stageLabel = op ? (CONNECT_STAGE[op.stage]?.label ?? op.stage) : 'Waiting for the device…';
  const title = `${operationTypeLabel(t.trackedType ?? 'wifi.connect')}${t.label ? ` · ${t.label}` : ''}`;

  return (
    <>
      <div className="fixed bottom-4 left-4 right-4 z-40 sm:left-auto sm:w-96">
        <div className="card shadow-pop">
          <div className="flex items-start gap-3 p-3.5">
            <span className="mt-0.5">
              {finished ? ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" /> : t.view === 'reconnecting' || t.view === 'stalled' ? <Unplug className="h-4 w-4 text-warning" /> : <Loader2 className="h-4 w-4 animate-spin text-accent" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{title}</p>
              <p className="truncate text-xs text-muted">{finished ? (op?.message ?? stageLabel) : t.view === 'reconnecting' || t.view === 'stalled' ? 'Device unreachable — still following the operation' : stageLabel}</p>
            </div>
            <button onClick={() => setOpen(true)} className="rounded p-1 text-subtle hover:bg-surface-2 hover:text-fg" aria-label="Show details">
              <ChevronUp className="h-4 w-4" />
            </button>
            {(finished || t.view === 'stalled') && (
              <button onClick={t.dismiss} className="rounded p-1 text-subtle hover:bg-surface-2 hover:text-fg" aria-label="Dismiss">
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        footer={
          <>
            {finished && (
              <Button variant="ghost" onClick={() => { setOpen(false); t.dismiss(); }}>
                Dismiss
              </Button>
            )}
            <Button variant="primary" onClick={() => setOpen(false)}>Close</Button>
          </>
        }
      >
        <div className="space-y-4">
          {(t.view === 'reconnecting' || t.view === 'stalled') && <DeviceUnreachableNotice stalled={t.view === 'stalled'} lostForMs={t.lostForMs} />}
          {op && op.type === 'wifi.connect' ? (
            <ConnectionProgress op={op as OperationDto<WifiConnectResultDto>} secured />
          ) : op ? (
            <p className="text-sm text-muted">{stageLabel}{op.message ? ` — ${op.message}` : ''}</p>
          ) : (
            <p className="text-sm text-muted">Waiting for the device to report the operation state…</p>
          )}
        </div>
      </Dialog>
    </>
  );
}
