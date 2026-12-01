import type { ReactElement } from 'react';
import { CheckCircle2, Circle, Clock, HelpCircle, Loader2, MinusCircle, RotateCcw, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import type { OperationDto, WifiConnectResultDto } from '@shared/types';
import { cn } from '@/lib/cn';
import { CONNECT_STAGE, ROLLBACK_STAGES } from '@/lib/labels';
import { Alert } from '@/components/ui';

const FAILURE_STAGES = ['incorrect_password', 'network_unavailable', 'connection_failed', 'channel_alignment_failed', 'subnet_conflict', 'timeout'];
const JOIN_STEPS = ['connecting', 'authenticating', 'obtaining_ip', 'verifying_connection', 'verifying_internet', 'committing'];

export type StepState = 'done' | 'active' | 'pending' | 'failed' | 'timeout' | 'skipped' | 'recovered' | 'unknown';

export interface StepItem {
  stage: string;
  state: StepState;
  /** Explicit label (rollback steps reported by the backend); otherwise looked up by stage. */
  label?: string;
  detail?: string | null;
  source?: 'panel' | 'guard';
}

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

const STEP_STATUS: Record<string, StepState> = { ok: 'done', failed: 'failed', timeout: 'timeout', skipped: 'skipped', running: 'active', recovered: 'recovered' };

/**
 * Rollback steps with their REAL outcome. Since 1.1.3 the backend reports every step (panel and
 * independent guard) as ok / failed / timeout / skipped / recovered, also while it runs. For
 * operations from older versions only the stage history exists: then a step is green only if the
 * whole rollback was verified — never "done" just because a later step was reached.
 */
export function deriveRollbackSteps(op: OperationDto<WifiConnectResultDto>): StepItem[] {
  const reported = op.result?.rollbackSteps;
  if (reported && reported.length) {
    return reported.map((r) => ({ stage: r.id, label: r.label, state: STEP_STATUS[r.status] ?? 'unknown', detail: r.detail, source: r.source }));
  }
  const reached = op.history.map((h) => h.stage).filter((s) => ROLLBACK_STAGES.includes(s));
  const unique = [...new Set(reached)];
  const terminal = op.status !== 'running' && op.status !== 'pending';
  const verified = op.result?.rollbackVerified ?? false;
  return unique.map((stage, i) => {
    if (!terminal) return { stage, state: i === unique.length - 1 ? 'active' : 'unknown' };
    if (verified) return { stage, state: 'done' };
    return { stage, state: i === unique.length - 1 ? 'failed' : 'unknown' };
  });
}

const ICON: Record<StepState, ReactElement> = {
  done: <CheckCircle2 className="h-4 w-4 text-success" aria-label="succeeded" />,
  active: <Loader2 className="h-4 w-4 animate-spin text-accent" aria-label="running" />,
  pending: <Circle className="h-4 w-4 text-border" aria-label="pending" />,
  failed: <XCircle className="h-4 w-4 text-danger" aria-label="failed" />,
  timeout: <Clock className="h-4 w-4 text-warning" aria-label="timed out" />,
  skipped: <MinusCircle className="h-4 w-4 text-subtle" aria-label="skipped" />,
  recovered: <ShieldCheck className="h-4 w-4 text-accent" aria-label="recovered later" />,
  unknown: <HelpCircle className="h-4 w-4 text-subtle" aria-label="result unknown" />,
};

const STATE_TEXT: Partial<Record<StepState, string>> = { failed: 'failed', timeout: 'timed out', skipped: 'skipped', recovered: 'recovered later', unknown: 'result not recorded' };

function StepList({ steps }: { steps: StepItem[] }) {
  return (
    <ol className="space-y-2.5" aria-live="polite">
      {steps.map((s, i) => {
        const info = CONNECT_STAGE[s.stage];
        const tone =
          s.state === 'pending' || s.state === 'skipped' || s.state === 'unknown'
            ? 'text-subtle'
            : s.state === 'failed'
              ? 'text-danger'
              : s.state === 'timeout'
                ? 'text-warning'
                : 'text-fg';
        return (
          <li key={`${s.stage}-${i}`} className={cn('flex items-start gap-3', s.source === 'guard' && s.stage !== 'guard_rollback' && 'pl-4')}>
            <span className="mt-0.5">{ICON[s.state]}</span>
            <div className="min-w-0">
              <p className={cn('text-sm', tone)}>
                {s.label ?? info?.label ?? s.stage}
                {STATE_TEXT[s.state] && <span className="ml-1.5 text-xs text-muted">({STATE_TEXT[s.state]})</span>}
              </p>
              {s.detail && s.state !== 'done' && <p className="break-words text-xs text-muted">{s.detail}</p>}
              {s.state === 'active' && !s.label && info?.description && <p className="text-xs text-warning">{info.description}</p>}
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
      {terminal && result && !result.rollbackVerified && op.status !== 'succeeded' && result.recoveredLater && (
        <Alert tone="info" title="Recovered later">
          {result.recoveredLater.detail} The first rollback attempt could not be verified (details above).
        </Alert>
      )}
      {terminal && result && !result.rollbackVerified && op.status !== 'succeeded' && !result.recoveredLater && (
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
