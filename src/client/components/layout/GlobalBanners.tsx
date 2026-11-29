import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Unplug } from 'lucide-react';
import { useConnectionLost } from '@/hooks/useConnectionLost';
import { useApStatus, useConfirmAp, useRevertAp } from '@/hooks/queries';
import { useNow } from '@/hooks/useNow';
import { errorMessage } from '@/lib/api';
import { secondsLeft } from '@/lib/operationTracking';
import { Alert, Button, useToast } from '@/components/ui';

export function ConnectionLostBanner() {
  const lost = useConnectionLost();
  const qc = useQueryClient();
  if (!lost) return null;
  return (
    <div className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-warning sm:px-6">
      <Unplug className="h-3.5 w-3.5 shrink-0" />
      <span className="flex-1 text-fg">
        Device not reachable. If the access point is restarting or changing channel, reconnect to its Wi-Fi — this page will recover automatically.
      </span>
      <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void qc.refetchQueries({ type: 'active' })}>
        Retry
      </Button>
    </div>
  );
}

/** Shown on every page while an AP change awaits confirmation (auto-rollback countdown). */
export function PendingApChangeBanner() {
  const { data, dataUpdatedAt } = useApStatus(5000);
  const confirm = useConfirmAp();
  const revert = useRevertAp();
  const toast = useToast();
  const now = useNow();
  const pending = data?.pendingChange;
  if (!pending) return null;
  // Server-computed (monotonic) remaining time: the device has no RTC, its wall clock may differ from ours.
  const left = secondsLeft(pending.remainingSeconds, dataUpdatedAt, now);
  const mm = Math.floor(left / 60);
  const ss = String(left % 60).padStart(2, '0');

  return (
    <div className="px-4 pt-4 sm:px-6">
      <Alert
        tone="warning"
        title={`Access point changes are pending confirmation — automatic rollback in ${mm}:${ss}`}
        action={
          <>
            <Button size="sm" variant="ghost" loading={revert.isPending} onClick={() => revert.mutate(undefined, { onSuccess: () => toast.info('Changes reverted'), onError: (e) => toast.error('Revert failed', errorMessage(e)) })}>
              Revert now
            </Button>
            <Button size="sm" variant="primary" loading={confirm.isPending} onClick={() => confirm.mutate(undefined, { onSuccess: () => toast.success('Access point changes confirmed'), onError: (e) => toast.error('Confirmation failed', errorMessage(e)) })}>
              Keep changes
            </Button>
          </>
        }
      >
        Changed: {pending.changedFields.join(', ')}. If you can see this page over the new settings, keep the changes. <Link to="/access-point" className="underline">Details</Link>
      </Alert>
    </div>
  );
}
