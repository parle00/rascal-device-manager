import type { ReactElement } from 'react';
import { CheckCircle2, Circle, Loader2, RotateCcw, ShieldAlert, XCircle } from 'lucide-react';
import type { OperationDto, WifiConnectResultDto } from '@shared/types';
import { cn } from '@/lib/cn';
import { CONNECT_STAGE, ROLLBACK_STAGES } from '@/lib/labels';
import { Alert } from '@/components/ui';

const FAILURE_STAGES = ['incorrect_password', 'network_unavailable', 'connection_failed', 'channel_alignment_failed', 'timeout'];
const JOIN_STEPS = ['connecting', 'authenticating', 'obtaining_ip', 'verifying_connection', 'verifying_internet', 'committing'];

type StepState = 'done' | 'active' | 'pending' | 'failed';

/**
 * Derives the visual step list from the operation history (pure, unit tested).
 * `expectChannelChange` shows the AP steps before they are reached.
 */
export function deriveSteps(op: OperationDto, secured: boolean, expectChannelChange = false): { stage: string; state: StepState }[] {
  const reached = new Set(op.history.map((h) => h.stage));
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const failed = op.status === 'failed' || op.status === 'interrupted';
  const channel = reached.has('aligning_channel') || (expectChannelChange && !terminal);

  let steps = ['disconnecting', ...(channel ? ['aligning_channel', 'verifying_ap'] : []), ...JOIN_STEPS];
  if (!secured) steps = steps.filter((s) => s !== 'authenticating');
  if (terminal && !failed) steps = steps.filter((s) => reached.has(s));

  const lastReached = steps.reduce((acc, s, i) => (reached.has(s) ? i : acc), -1);
  const current = ROLLBACK_STAGES.includes(op.stage) || FAILURE_STAGES.includes(op.stage) ? null : op.stage;
  const inFailure = failed || [...reached].some((s) => FAILURE_STAGES.includes(s));
  return steps.map((stage, i) => {
    if (inFailure) {
      if (i < lastReached) return { stage, state: 'done' };
      if (i === lastReached) return { stage, state: 'failed' };
      return { stage, state: 'pending' };
    }
    if (terminal) return { stage, state: 'done' };
    if (i < lastReached) return { stage, state: 'done' };
    if (i === lastReached) return { stage, state: current === stage ? 'active' : 'done' };
    return { stage, state: 'pending' };
  });
}

/** Rollback sub-steps that were actually executed. */
export function deriveRollbackSteps(op: OperationDto<WifiConnectResultDto>): { stage: string; state: StepState }[] {
  const reached = op.history.map((h) => h.stage).filter((s) => ROLLBACK_STAGES.includes(s));
  const unique = [...new Set(reached)];
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const verified = op.result?.rollbackVerified ?? false;
  return unique.map((stage, i) => {
    if (!terminal) return { stage, state: i === unique.length - 1 ? 'active' : 'done' };
    if (!verified && i === unique.length - 1) return { stage, state: 'failed' };
    return { stage, state: 'done' };
  });
}

const ICON: Record<StepState, ReactElement> = {
  done: <CheckCircle2 className="h-4 w-4 text-success" />,
  active: <Loader2 className="h-4 w-4 animate-spin text-accent" />,
  pending: <Circle className="h-4 w-4 text-border" />,
  failed: <XCircle className="h-4 w-4 text-danger" />,
};

function StepList({ steps }: { steps: { stage: string; state: StepState }[] }) {
  return (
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
  );
}

export function ConnectionProgress({ op, secured, expectChannelChange = false }: { op: OperationDto<WifiConnectResultDto>; secured: boolean; expectChannelChange?: boolean }) {
  const steps = deriveSteps(op, secured, expectChannelChange);
  const rollback = deriveRollbackSteps(op);
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const result = op.result;
  const preStage = !terminal && (op.stage === 'queued' || op.stage === 'backing_up') ? CONNECT_STAGE[op.stage] : null;

  return (
    <div className="space-y-4">
      <StepList steps={steps} />
      {preStage && <p className="text-xs text-muted">{preStage.label}…</p>}

      {rollback.length > 0 && (
        <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
          <p className="mb-2 flex items-center gap-2 text-xs font-medium text-warning">
            <RotateCcw className={cn('h-3.5 w-3.5', !terminal && 'animate-spin')} /> Rollback
          </p>
          <StepList steps={rollback} />
        </div>
      )}

      {terminal && op.status === 'succeeded' && result && (
        <Alert tone={result.outcome === 'internet_available' ? 'success' : 'warning'} title={CONNECT_STAGE[op.stage]?.label ?? 'Connected'}>
          {result.outcome === 'internet_available'
            ? `IP address ${result.ipAddress ?? '—'}. The device has Internet access.`
            : `IP address ${result.ipAddress ?? '—'}. Internet access was not confirmed yet. The device keeps checking (after 2, 5 and 10 s, then every 30 s) and the status updates automatically. A missing Internet connection never undoes a working Wi-Fi connection.`}
        </Alert>
      )}
      {terminal && op.status !== 'succeeded' && (result?.rollbackVerified ?? true) && (
        <Alert tone="danger" title={CONNECT_STAGE[op.stage]?.label ?? 'Connection Failed'}>
          {op.message}
          {result?.rolledBack && (
            <span className="mt-1 block">
              {result.restoredSsid ? `Previous connection to “${result.restoredSsid}” was restored and verified.` : 'Previous configuration was restored and verified.'} The local panel stayed available.
            </span>
          )}
        </Alert>
      )}
      {terminal && result && !result.rollbackVerified && op.status !== 'succeeded' && (
        <div className="rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm" role="alert">
          <p className="flex items-center gap-2 font-medium text-danger">
            <ShieldAlert className="h-4 w-4" /> {CONNECT_STAGE[result.outcome]?.label ?? 'Connection failed'} — rollback could not be verified
          </p>
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted">
            {result.rollbackIssues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-fg">
            {result.localAccessVerified ? 'Local access (AP, address, DHCP) is working. ' : 'Local access could not be verified. '}
            The independent network guard keeps retrying the rollback in the background.
          </p>
        </div>
      )}
    </div>
  );
}

export const isFailureStage = (stage: string) => FAILURE_STAGES.includes(stage);
