import type { ReactElement } from 'react';
import { CheckCircle2, Circle, Loader2, RotateCcw, XCircle } from 'lucide-react';
import type { OperationDto, WifiConnectResultDto } from '@shared/types';
import { cn } from '@/lib/cn';
import { CONNECT_STAGE } from '@/lib/labels';
import { Alert } from '@/components/ui';

const FAILURE_STAGES = ['incorrect_password', 'network_unavailable', 'connection_failed', 'timeout'];
const BASE_STEPS = ['connecting', 'authenticating', 'obtaining_ip', 'verifying_internet'];

type StepState = 'done' | 'active' | 'pending' | 'failed';

/** Derives the visual step list from the operation history (pure, unit tested). */
export function deriveSteps(op: OperationDto, secured: boolean): { stage: string; state: StepState }[] {
  const reached = new Set(op.history.map((h) => h.stage));
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const failed = op.status === 'failed' || op.status === 'interrupted';

  let steps = [...(reached.has('aligning_channel') ? ['aligning_channel'] : []), ...BASE_STEPS];
  if (!secured) steps = steps.filter((s) => s !== 'authenticating');
  if (terminal && !failed) steps = steps.filter((s) => reached.has(s));

  const lastReached = steps.reduce((acc, s, i) => (reached.has(s) ? i : acc), -1);
  return steps.map((stage, i) => {
    if (failed) {
      if (i < lastReached) return { stage, state: 'done' };
      if (i === lastReached) return { stage, state: 'failed' };
      return { stage, state: 'pending' };
    }
    if (terminal) return { stage, state: 'done' };
    if (i < lastReached) return { stage, state: 'done' };
    if (i === lastReached && op.stage === stage) return { stage, state: 'active' };
    if (i === lastReached) return { stage, state: 'done' };
    return { stage, state: 'pending' };
  });
}

const ICON: Record<StepState, ReactElement> = {
  done: <CheckCircle2 className="h-4 w-4 text-success" />,
  active: <Loader2 className="h-4 w-4 animate-spin text-accent" />,
  pending: <Circle className="h-4 w-4 text-border" />,
  failed: <XCircle className="h-4 w-4 text-danger" />,
};

export function ConnectionProgress({ op, secured }: { op: OperationDto<WifiConnectResultDto>; secured: boolean }) {
  const steps = deriveSteps(op, secured);
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const result = op.result;
  const preStage = !terminal && (op.stage === 'queued' || op.stage === 'backing_up') ? CONNECT_STAGE[op.stage] : null;
  const rollingBack = op.stage === 'rolling_back' && !terminal;

  return (
    <div className="space-y-4">
      <ol className="space-y-2.5" aria-live="polite">
        {steps.map((s) => {
          const info = CONNECT_STAGE[s.stage];
          return (
            <li key={s.stage} className="flex items-start gap-3">
              <span className="mt-0.5">{ICON[s.state]}</span>
              <div className="min-w-0">
                <p className={cn('text-sm', s.state === 'pending' ? 'text-subtle' : s.state === 'failed' ? 'text-danger' : 'text-fg')}>{info?.label ?? s.stage}</p>
                {s.state === 'active' && info?.description && <p className="text-xs text-warning">{info.description}</p>}
              </div>
            </li>
          );
        })}
      </ol>

      {preStage && <p className="text-xs text-muted">{preStage.label}…</p>}
      {rollingBack && (
        <p className="flex items-center gap-2 text-xs text-warning">
          <RotateCcw className="h-3.5 w-3.5 animate-spin" /> Restoring the previous connection…
        </p>
      )}

      {terminal && op.status === 'succeeded' && result && (
        <Alert tone={result.outcome === 'internet_available' ? 'success' : 'warning'} title={CONNECT_STAGE[op.stage]?.label ?? 'Connected'}>
          {result.outcome === 'internet_available'
            ? `IP address ${result.ipAddress ?? '—'}. The device has Internet access.`
            : `IP address ${result.ipAddress ?? '—'}. The network is reachable but the Internet is not (captive portal or isolated network).`}
        </Alert>
      )}
      {terminal && op.status !== 'succeeded' && (
        <Alert tone="danger" title={CONNECT_STAGE[op.stage]?.label ?? 'Connection Failed'}>
          {op.message}
          {result?.rolledBack && (
            <span className="mt-1 block">
              {result.restoredSsid ? `Previous connection to “${result.restoredSsid}” was restored.` : 'Previous configuration was restored.'} The local panel stayed available.
            </span>
          )}
        </Alert>
      )}
    </div>
  );
}

export const isFailureStage = (stage: string) => FAILURE_STAGES.includes(stage);
