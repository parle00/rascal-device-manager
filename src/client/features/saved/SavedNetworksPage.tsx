import { useState } from 'react';
import { Link } from 'react-router';
import { ArrowDown, ArrowUp, Bookmark, EyeOff, Link2, Trash2 } from 'lucide-react';
import type { SavedNetworkDto } from '@shared/types';
import { isTerminalStatus } from '@/lib/operationTracking';
import { useOperationTracker } from '@/features/operations/OperationTracker';
import { useConnect, useForgetSaved, useSavedNetworks, useUpdateSaved } from '@/hooks/queries';
import { ApiError, errorMessage } from '@/lib/api';
import { formatRelative } from '@/lib/format';
import { CONNECT_STAGE, SECURITY_LABEL } from '@/lib/labels';
import { Badge, Button, Card, CardHeader, ConfirmDialog, EmptyState, ErrorState, PageHeader, SignalIcon, SkeletonRows, Switch, useToast } from '@/components/ui';

function useConnectSaved() {
  const connect = useConnect();
  const toast = useToast();
  const tracker = useOperationTracker();
  const op = tracker.op;
  const running = tracker.trackedType === 'wifi.connect' && !!op && !isTerminalStatus(op);
  return {
    busy: tracker.busy,
    connectingSsid: running ? tracker.label : null,
    stage: running && op ? (CONNECT_STAGE[op.stage]?.label ?? op.stage) : null,
    connect: (n: SavedNetworkDto) =>
      connect.mutate(
        { ssid: n.ssid, savedNetworkId: n.id },
        {
          onSuccess: (r) => tracker.track(r.operationId, 'wifi.connect', n.ssid),
          onError: (e) => {
            if (e instanceof ApiError && e.status === 409 && e.code === 'OPERATION_IN_PROGRESS') {
              void tracker.handleConflict(e, 'wifi.connect').then(({ decision }) =>
                decision === 'follow' ? toast.info('Another network operation is in progress', 'Following it now.') : toast.info('Please try again', 'The device was busy a moment ago.'),
              );
            } else toast.error('Could not connect', errorMessage(e));
          },
        },
      ),
  };
}

export function SavedNetworksPage() {
  const { data, isLoading, error, refetch } = useSavedNetworks();
  const update = useUpdateSaved();
  const forget = useForgetSaved();
  const toast = useToast();
  const { connect, connectingSsid, stage, busy } = useConnectSaved();
  const [toForget, setToForget] = useState<SavedNetworkDto | null>(null);

  const move = (index: number, dir: -1 | 1) => {
    if (!data) return;
    const neighbour = data[index + dir];
    const item = data[index];
    if (!neighbour || !item) return;
    // Highest priority first: moving up = above the neighbour.
    const priority = dir === -1 ? neighbour.priority + 1 : neighbour.priority - 1;
    update.mutate({ id: item.id, patch: { priority } }, { onError: (e) => toast.error('Could not change priority', errorMessage(e)) });
  };

  return (
    <>
      <PageHeader title="Saved Networks" description="Networks the device remembers. Higher entries are preferred when several are in range." />
      <Card>
        <CardHeader title="Remembered networks" description="Passwords are stored on the device only and are never displayed or returned by the API." />
        {isLoading ? (
          <div className="p-5">
            <SkeletonRows rows={3} />
          </div>
        ) : error ? (
          <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
        ) : !data?.length ? (
          <EmptyState
            icon={<Bookmark className="h-5 w-5" />}
            title="No saved networks"
            description="Networks you connect to with “Remember this network” enabled appear here."
            action={
              <Link to="/wifi">
                <Button size="sm" variant="primary">Find networks</Button>
              </Link>
            }
          />
        ) : (
          <ul className="divide-y divide-border">
            {data.map((n, i) => (
              <li key={n.id} className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-5">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div className="flex flex-col">
                    <button className="rounded p-0.5 text-subtle hover:bg-surface-2 hover:text-fg disabled:opacity-30" onClick={() => move(i, -1)} disabled={i === 0 || update.isPending} aria-label={`Increase priority of ${n.ssid}`}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button className="rounded p-0.5 text-subtle hover:bg-surface-2 hover:text-fg disabled:opacity-30" onClick={() => move(i, 1)} disabled={i === data.length - 1 || update.isPending} aria-label={`Decrease priority of ${n.ssid}`}>
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <span className="w-5 text-center text-xs tabular-nums text-subtle">{i + 1}</span>
                  <SignalIcon level={n.signalLevel} muted={!n.inRange} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium">{n.ssid}</span>
                      {n.connected && <Badge tone="success" dot>Connected</Badge>}
                      {!n.inRange && !n.connected && <Badge>Out of range</Badge>}
                      {n.hidden && (
                        <Badge>
                          <EyeOff className="h-3 w-3" /> Hidden
                        </Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-subtle">
                      {SECURITY_LABEL[n.security]} · last connected {formatRelative(n.lastConnectedAt)}
                      {connectingSsid === n.ssid && stage && <span className="text-accent"> · {stage}…</span>}
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-3 pl-[52px] sm:pl-0">
                  <div className="w-44">
                    <Switch
                      checked={n.autoConnect}
                      onChange={(v) => update.mutate({ id: n.id, patch: { autoConnect: v } }, { onError: (e) => toast.error('Update failed', errorMessage(e)) })}
                      label="Auto-connect"
                    />
                  </div>
                  <div className="flex gap-1.5">
                    <Button size="sm" variant="outline" icon={<Link2 className="h-3.5 w-3.5" />} disabled={n.connected || busy} loading={connectingSsid === n.ssid} onClick={() => connect(n)}>
                      Connect
                    </Button>
                    <Button size="icon" variant="ghost" className="h-8 w-8" onClick={() => setToForget(n)} aria-label={`Forget ${n.ssid}`}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ConfirmDialog
        open={!!toForget}
        onClose={() => setToForget(null)}
        loading={forget.isPending}
        title={`Forget “${toForget?.ssid}”?`}
        description={toForget?.connected ? 'The device is connected to this network and will disconnect. The stored password will be deleted.' : 'The stored password will be deleted. You will need to enter it again to reconnect.'}
        confirmLabel="Forget network"
        onConfirm={() =>
          toForget &&
          forget.mutate(toForget.id, {
            onSuccess: () => {
              toast.success('Network forgotten', toForget.ssid);
              setToForget(null);
            },
            onError: (e) => toast.error('Could not forget network', errorMessage(e)),
          })
        }
      />
    </>
  );
}
