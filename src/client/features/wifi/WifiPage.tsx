import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, EyeOff, FlaskConical, Globe, Lock, LockOpen, RefreshCw, Search, Unplug, Wifi, WifiOff } from 'lucide-react';
import type { WifiNetworkDto, WifiStatusDto } from '@shared/types';
import { isTerminal, useDisconnect, useMeta, useOperation, useScan, useWifiNetworks, useWifiStatus } from '@/hooks/queries';
import { useMutation, useQueryClient as useQc } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useNow } from '@/hooks/useNow';
import { secondsLeft } from '@/lib/operationTracking';
import { useOperationTracker } from '@/features/operations/OperationTracker';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelative } from '@/lib/format';
import { CONNECT_STAGE, IMPACT_INFO, SECURITY_LABEL } from '@/lib/labels';
import { Alert, Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, EmptyState, ErrorState, KeyValue, PageHeader, Select, SignalIcon, SkeletonRows, Spinner, useToast } from '@/components/ui';
import { ConnectDialog, HiddenNetworkDialog } from './ConnectDialogs';
import { UnsupportedNetworkDialog } from './UnsupportedNetworkDialog';
import { internetLabel } from '@/lib/labels';

type SortKey = 'signal' | 'name';

function GuardBanner({ status, receivedAt }: { status: WifiStatusDto; receivedAt: number }) {
  const now = useNow();
  const qc = useQc();
  const toast = useToast();
  const recover = useMutation({
    mutationFn: () => api.post<{ ok: boolean; detail: string; localAccess: boolean }>('/wifi/recover'),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['wifi'] });
      void qc.invalidateQueries({ queryKey: ['ap'] });
      if (r.ok) toast.success('Previous configuration restored', r.detail);
      else toast.error('Recovery did not complete', r.detail);
    },
    onError: (e) => toast.error('Recovery could not be started', errorMessage(e)),
  });
  const failure = status.networkGuard.lastFailure;
  if (!status.networkGuard.pending && failure) return <GuardFailureNotice failure={failure} />;
  if (!status.networkGuard.pending) return null;
  const left = secondsLeft(status.networkGuard.remainingSeconds, receivedAt, now);
  if (status.activeOperationId) {
    return (
      <Alert tone="info" title="This network change is protected by the independent network guard">
        If the panel stops responding, the previous configuration is restored automatically.
      </Alert>
    );
  }
  return (
    <Alert
      tone="warning"
      title="The last rollback could not be verified"
      action={
        <Button size="sm" variant="primary" loading={recover.isPending} onClick={() => recover.mutate()}>
          Retry recovery now
        </Button>
      }
    >
      The network guard will restore the previous configuration {left > 0 ? `in about ${Math.ceil(left / 60)} min` : 'shortly'}. The local panel remains available. New connections are blocked until then.
    </Alert>
  );
}

/**
 * A rollback that could not be verified within the attempt limit was closed as failed (terminal).
 * The guard no longer intervenes because of it; local access stays protected. The record is kept
 * on the device (/var/lib/rascal-helper/transaction.failed) — "Dismiss" only hides this notice.
 */
function GuardFailureNotice({ failure }: { failure: NonNullable<WifiStatusDto['networkGuard']['lastFailure']> }) {
  const qc = useQc();
  const toast = useToast();
  const ack = useMutation({
    mutationFn: () => api.post<{ acknowledged: boolean }>('/wifi/recover/acknowledge', { id: failure.id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['wifi'] }),
    onError: (e) => toast.error('Could not dismiss the notice', errorMessage(e)),
  });
  return (
    <Alert
      tone="warning"
      title={`An earlier rollback was stopped after ${failure.attempts} attempt${failure.attempts === 1 ? '' : 's'}`}
      action={
        <Button size="sm" variant="ghost" loading={ack.isPending} onClick={() => ack.mutate()}>
          Dismiss
        </Button>
      }
    >
      {failure.fromPreviousBoot ? 'The change was interrupted by a reboot. ' : ''}
      The previous Wi-Fi configuration could not be restored and verified ({failure.reason || 'unknown reason'}). To avoid an endless restore loop the network guard
      stopped retrying; it keeps protecting local access. Check the Wi-Fi connection and reconnect if needed. The record is kept on the device for diagnostics.
    </Alert>
  );
}

function CurrentConnection({ status }: { status: WifiStatusDto }) {
  const tracker = useOperationTracker();
  const [expanded, setExpanded] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [opId, setOpId] = useState<string | null>(null);
  const disconnect = useDisconnect();
  const { data: op } = useOperation(opId);
  const qc = useQueryClient();
  const toast = useToast();
  const activeOp = useOperation(status.activeOperationId);

  useEffect(() => {
    if (op && isTerminal(op)) {
      setOpId(null);
      setConfirmOpen(false);
      void qc.invalidateQueries({ queryKey: ['wifi'] });
      if (op.status === 'succeeded') toast.info('Disconnected', op.message ?? undefined);
      else toast.error('Disconnect failed', op.message ?? undefined);
    }
  }, [op, qc, toast]);

  const connected = status.state === 'connected';
  const internet = status.internet.status;

  if (status.state === 'connecting' && activeOp.data) {
    const stage = CONNECT_STAGE[activeOp.data.stage];
    return (
      <Card>
        <CardBody className="flex items-center gap-3">
          <Spinner className="h-5 w-5 text-accent" />
          <div>
            <p className="text-sm font-medium">Connecting…</p>
            <p className="text-xs text-muted">{stage?.label ?? activeOp.data.stage}</p>
          </div>
        </CardBody>
      </Card>
    );
  }

  if (!connected) {
    return (
      <Card>
        <CardBody className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-surface-2 text-subtle">
            <WifiOff className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium">Not connected</p>
            <p className="text-xs text-muted">Select a network below. The local panel stays reachable at all times.</p>
          </div>
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-success/10 text-success">
            <Wifi className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="truncate text-sm font-semibold">{status.ssid}</p>
              <Badge tone="success" dot>Connected</Badge>
              <Badge tone={internetLabel(internet, true).tone} title={status.internet.detail ?? undefined}>
                <Globe className="h-3 w-3" />
                {internet === 'available' ? 'Internet' : internetLabel(internet, true).badge}
              </Badge>
              {status.internet.clockSkewSuspected && <Badge tone="warning" title="HTTPS certificate check failed because the device clock is not synchronised">Clock not synced</Badge>}
            </div>
            <p className="mt-0.5 text-xs text-muted">
              <span className="mono">{status.ipAddress}</span> · {status.band} · ch {status.channel} · {status.signalDbm} dBm
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((v) => !v)} icon={expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}>
            Details
          </Button>
          <Button size="sm" variant="outline" icon={<Unplug className="h-3.5 w-3.5" />} onClick={() => setConfirmOpen(true)} disabled={tracker.busy}>
            Disconnect
          </Button>
        </div>
      </div>
      {expanded && (
        <div className="grid gap-x-8 border-t border-border px-4 py-4 sm:grid-cols-2 sm:px-5">
          <KeyValue
            items={[
              { label: 'SSID', value: status.ssid },
              { label: 'BSSID', value: status.bssid, mono: true },
              { label: 'Security', value: status.security ? SECURITY_LABEL[status.security] : null },
              { label: 'Frequency', value: status.frequencyMhz ? `${status.frequencyMhz} MHz (${status.band})` : null },
              { label: 'Channel', value: status.channel },
              { label: 'Signal', value: status.signalDbm !== null ? <span className="flex items-center justify-end gap-2">{status.signalDbm} dBm · {status.signalQuality}% <SignalIcon level={status.signalLevel} /></span> : null },
              { label: 'Link speed', value: status.linkSpeedMbps ? `${status.linkSpeedMbps} Mbit/s` : null },
            ]}
          />
          <KeyValue
            className="mt-2.5 border-t border-border pt-2.5 sm:mt-0 sm:border-0 sm:pt-0"
            items={[
              { label: 'IP address', value: status.ipAddress ? `${status.ipAddress}/${status.prefixLength ?? ''}` : null, mono: true },
              { label: 'Gateway', value: status.gateway, mono: true },
              { label: 'DNS', value: status.dnsServers.length ? status.dnsServers.join(', ') : null, mono: true },
              { label: 'MAC address', value: status.macAddress, mono: true },
              { label: 'Interface', value: status.interface, mono: true },
              { label: 'Connected', value: formatRelative(status.connectedSince) },
              { label: 'Internet latency', value: status.internet.latencyMs !== null ? `${status.internet.latencyMs} ms` : null },
            ]}
          />
        </div>
      )}
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => !opId && setConfirmOpen(false)}
        onConfirm={() =>
          disconnect.mutate(undefined, {
            onSuccess: (r) => setOpId(r.operationId),
            onError: (e) => toast.error('Disconnect failed', errorMessage(e)),
          })
        }
        loading={disconnect.isPending || !!opId}
        title={`Disconnect from ${status.ssid}?`}
        description="The device will lose Internet access via this network. The local access point and this panel are not affected."
        confirmLabel="Disconnect"
      />
    </Card>
  );
}

function NetworkRow({ n, onSelect }: { n: WifiNetworkDto; onSelect: (n: WifiNetworkDto) => void }) {
  const impact = IMPACT_INFO[n.apChannelImpact];
  // Unsupported networks stay clickable: the user gets the technical reason and alternatives.
  const disabled = n.connected;
  return (
    <li>
      <button
        onClick={() => onSelect(n)}
        disabled={disabled}
        className={cn('flex w-full items-center gap-3 px-4 py-3 text-left transition-colors sm:px-5', disabled ? 'cursor-default' : 'hover:bg-surface-2/60', !n.supported && 'opacity-70')}
      >
        <SignalIcon level={n.signalLevel} muted={!n.supported} className="shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cn('truncate text-sm', n.hidden ? 'italic text-muted' : 'font-medium')}>{n.hidden ? 'Hidden network' : n.ssid}</span>
            {n.connected && <Badge tone="success" dot>Connected</Badge>}
            {n.saved && !n.connected && <Badge tone="accent">Saved</Badge>}
            {!n.supported && <Badge tone="danger" title={n.unsupportedReason ?? undefined}>{n.security === 'wpa2-enterprise' || n.security === 'wep' ? 'Unsupported security' : 'Not supported here'}</Badge>}
            {n.supported && impact && !n.connected && <Badge tone="warning" title={impact.description}>{impact.label}</Badge>}
            {n.supported && n.dfs && !n.connected && (
              <Badge tone="info" title="DFS (radar) channel: the access point listens for radar before it may transmit.">
                DFS{n.dfs.cacSeconds > 0 ? ` · ~${n.dfs.cacSeconds} s radar check` : ''}
              </Badge>
            )}
            {!n.supported && n.alternatives.length > 0 && <Badge tone="accent">Alternative available</Badge>}
          </div>
          <p className="mt-0.5 truncate text-xs text-subtle">
            <span className="mono">{n.bssid}</span> · {n.band} · ch {n.channel} · {n.frequencyMhz} MHz · {n.signalDbm} dBm
          </p>
        </div>
        <div className="hidden shrink-0 items-center gap-1.5 text-xs text-muted sm:flex">
          {n.secured ? <Lock className="h-3.5 w-3.5" /> : <LockOpen className="h-3.5 w-3.5 text-warning" />}
          {SECURITY_LABEL[n.security]}
        </div>
        <span className="shrink-0 sm:hidden">{n.secured ? <Lock className="h-3.5 w-3.5 text-subtle" /> : <LockOpen className="h-3.5 w-3.5 text-warning" />}</span>
      </button>
    </li>
  );
}

function MockScenarios() {
  const [open, setOpen] = useState(false);
  const rows: [string, string, string][] = [
    ['Rascal-Home', 'rascal1234', 'Connects, Internet available'],
    ['Rascal-Office-5G', 'office2024!', '5 GHz: band change, Internet available'],
    ['Lab-IoT', 'iot-lab-2024', 'WPA3-SAE, channel change'],
    ['CoffeeCorner_Guest', '(open)', 'Connected Without Internet'],
    ['Workshop-Printer', '(open)', 'Connected Without Internet'],
    ['TP-Link_8A3F', 'tplink8a3f', 'Authenticates, DHCP fails → Connection Failed'],
    ['FarAway-AP', 'faraway123', 'Network Unavailable (may disappear from scans)'],
    ['Neighbor-Network', 'unknown', 'Incorrect Password'],
    ['Slow-Auth-AP', 'slow-auth-1', 'Handshake takes 43 s, DHCP 20 s → succeeds within the stage budgets'],
    ['TURKSAT-KABLONET-5G-hRQy', 'kablonet-5g', 'DFS channel 100: AP waits ~60 s radar check (CAC), then connects'],
    ['TURKSAT-KABLONET-2.4G-hRQy', 'kablonet-24', 'Internet only reachable ~7 s after DHCP → "Checking…" then Available'],
    ['Rollback-Fail-Test', 'anything', 'Incorrect Password + rollback cannot be verified → network guard finishes later'],
    ['Rascal-Hidden', 'hidden-pass', 'Hidden network (use “Hidden network”)'],
    ['Radar-Zone-5G / Corporate-WLAN', '—', 'Unsupported (DFS channel / Enterprise)'],
    ['Any network', 'wrongpassword', 'Always Incorrect Password'],
  ];
  return (
    <Card className="border-dashed">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-3 text-left text-xs text-muted sm:px-5">
        <FlaskConical className="h-3.5 w-3.5 text-warning" />
        <span className="flex-1">Mock Mode test scenarios</span>
        {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
      </button>
      {open && (
        <div className="overflow-x-auto border-t border-border">
          <table className="w-full text-xs">
            <thead className="text-left text-subtle">
              <tr>
                <th className="px-4 py-2 font-medium sm:px-5">Network</th>
                <th className="px-4 py-2 font-medium">Password</th>
                <th className="px-4 py-2 font-medium">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map(([n, p, r]) => (
                <tr key={n}>
                  <td className="px-4 py-2 sm:px-5">{n}</td>
                  <td className="mono px-4 py-2">{p}</td>
                  <td className="px-4 py-2 text-muted">{r}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function WifiPage() {
  const status = useWifiStatus(true);
  const tracker = useOperationTracker();
  const networks = useWifiNetworks();
  const scan = useScan();
  const { data: meta } = useMeta();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('signal');
  const [selected, setSelected] = useState<WifiNetworkDto | null>(null);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    const items = (networks.data?.networks ?? []).filter((n) => !q || n.ssid.toLowerCase().includes(q) || n.bssid.includes(q));
    return [...items].sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      if (sort === 'name') return (a.ssid || '￿').localeCompare(b.ssid || '￿');
      return b.signalDbm - a.signalDbm;
    });
  }, [networks.data, search, sort]);

  const scanning = networks.data?.scanning || scan.isPending;
  const busy = tracker.busy || !!status.data?.networkGuard.pending;
  const onScan = () => scan.mutate(undefined, { onError: (e) => toast.error('Scan failed', errorMessage(e)) });

  const [unsupported, setUnsupported] = useState<WifiNetworkDto | null>(null);
  const onSelect = (n: WifiNetworkDto) => {
    if (!n.supported) setUnsupported(n);
    else if (n.hidden) setHiddenOpen(true);
    else setSelected(n);
  };

  return (
    <>
      <PageHeader
        title="Wi-Fi"
        description="Connect the device to a nearby wireless network for Internet access."
        actions={
          <>
            <Button size="sm" variant="outline" icon={<EyeOff className="h-3.5 w-3.5" />} onClick={() => setHiddenOpen(true)} disabled={busy}>
              Hidden network
            </Button>
            <Button size="sm" variant="primary" icon={<RefreshCw className={cn('h-3.5 w-3.5', scanning && 'animate-spin')} />} onClick={onScan} disabled={scanning || busy}>
              {scanning ? 'Scanning…' : 'Scan'}
            </Button>
          </>
        }
      />

      <div className="space-y-4">
        {status.data && <GuardBanner status={status.data} receivedAt={status.dataUpdatedAt} />}
        {status.data?.subnetConflict && (
          <Alert tone="danger" title="The Wi-Fi network conflicts with the device's own network">
            {status.data.subnetConflict} The local panel and the uplink cannot both work reliably. Change the router's LAN subnet or move the device's access point network.
          </Alert>
        )}
        {status.data ? <CurrentConnection status={status.data} /> : status.isLoading ? <Card className="p-5"><SkeletonRows rows={1} /></Card> : null}

        <Card>
          <CardHeader
            title="Available networks"
            description={networks.data?.scannedAt ? `Last scan ${formatRelative(networks.data.scannedAt)} · ${networks.data.networks.length} networks` : 'Scanning for networks…'}
            actions={
              <div className="flex w-full gap-2 sm:w-auto">
                <div className="relative flex-1 sm:w-56 sm:flex-none">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
                  <input ref={searchRef} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search SSID or BSSID" className="input h-8 pl-8 text-xs" aria-label="Search networks" />
                </div>
                <Select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="h-8 w-auto text-xs" aria-label="Sort networks">
                  <option value="signal">By signal</option>
                  <option value="name">By name</option>
                </Select>
              </div>
            }
          />
          {networks.isLoading || (!networks.data?.scannedAt && scanning) ? (
            <CardBody>
              <SkeletonRows rows={6} />
            </CardBody>
          ) : networks.error ? (
            <ErrorState message={errorMessage(networks.error)} onRetry={() => void networks.refetch()} />
          ) : list.length === 0 ? (
            <EmptyState
              icon={<Wifi className="h-5 w-5" />}
              title={search ? 'No matching networks' : 'No networks found'}
              description={search ? `Nothing matches “${search}”.` : 'Move the device closer to an access point and scan again.'}
              action={search ? <Button size="sm" onClick={() => setSearch('')}>Clear search</Button> : <Button size="sm" onClick={onScan}>Scan again</Button>}
            />
          ) : (
            <ul className={cn('divide-y divide-border transition-opacity', scanning && 'opacity-70')}>
              {list.map((n) => (
                <NetworkRow key={n.id} n={n} onSelect={onSelect} />
              ))}
            </ul>
          )}
        </Card>

        <Alert tone="info" title="Single radio: local access point and external Wi-Fi share one channel">
          Joining a network on a different channel moves the local access point to that channel. Devices on the device’s own Wi-Fi may briefly disconnect and reconnect automatically. If a connection fails, the previous configuration is restored automatically.
        </Alert>

        {meta?.deviceMode === 'mock' && <MockScenarios />}
      </div>

      <ConnectDialog network={selected} onClose={() => setSelected(null)} />
      <UnsupportedNetworkDialog
        network={unsupported}
        all={networks.data?.networks ?? []}
        onClose={() => setUnsupported(null)}
        onPick={(alt) => {
          setUnsupported(null);
          setSelected(alt);
        }}
      />
      <HiddenNetworkDialog open={hiddenOpen} onClose={() => setHiddenOpen(false)} />
    </>
  );
}
