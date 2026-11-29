import { useEffect, useRef, useState, type FormEvent } from 'react';
import { EyeOff, Lock, LockOpen } from 'lucide-react';
import type { OperationDto, WifiConnectRequest, WifiConnectResultDto, WifiNetworkDto, WifiSecurity } from '@shared/types';
import { isValidSsid, isValidWpaPassphrase } from '@shared/network';
import { useConnect } from '@/hooks/queries';
import { isTerminalStatus } from '@/lib/operationTracking';
import { useInlineOperationView, useOperationTracker } from '@/features/operations/OperationTracker';
import { DeviceUnreachableNotice } from '@/features/operations/OperationStatusPanel';
import { ApiError, errorMessage } from '@/lib/api';
import { IMPACT_INFO, SECURITY_LABEL } from '@/lib/labels';
import { Alert, Badge, Button, Dialog, Input, PasswordInput, Select, SignalIcon, Switch, useToast } from '@/components/ui';
import { ConnectionProgress } from './ConnectionProgress';

/**
 * Shared connect flow for both dialogs. The operation itself is followed by the app-wide
 * OperationTracker, so closing the dialog, reloading the page or losing the device's Wi-Fi
 * never loses track of it; the backend stays the source of truth.
 */
function useConnectFlow(onFinished: (ok: boolean) => void) {
  const tracker = useOperationTracker();
  const connect = useConnect();
  const toast = useToast();
  const [opId, setOpId] = useState<string | null>(null);
  const op = opId && tracker.trackedId === opId ? (tracker.op as OperationDto<WifiConnectResultDto> | undefined) : undefined;
  const notified = useRef<string | null>(null);
  useInlineOperationView(!!opId);

  useEffect(() => {
    if (!op || !isTerminalStatus(op) || notified.current === op.id) return;
    notified.current = op.id;
    const ok = op.status === 'succeeded';
    if (ok) toast.success(op.stage === 'connected' ? 'Connected' : 'Connected without Internet', op.message ?? undefined);
    onFinished(ok);
  }, [op, toast, onFinished]);

  const follow = (id: string, label: string) => {
    notified.current = null;
    tracker.track(id, 'wifi.connect', label);
    setOpId(id);
  };

  const start = async (req: WifiConnectRequest): Promise<Record<string, string> | null> => {
    if (tracker.busy) {
      if (tracker.trackedId) setOpId(tracker.trackedId);
      toast.info('A network operation is already running', 'Its progress is shown instead.');
      return {};
    }
    try {
      const res = await connect.mutateAsync(req);
      follow(res.operationId, req.ssid);
      return null;
    } catch (err) {
      // 409: ask the backend who holds the lock right now → follow that operation, or retry.
      if (err instanceof ApiError && err.status === 409 && err.code === 'OPERATION_IN_PROGRESS') {
        const { decision, id } = await tracker.handleConflict(err, 'wifi.connect');
        if (decision === 'follow' && id) {
          notified.current = null;
          setOpId(id);
          toast.info('Another network operation is in progress', 'Following it now; you can try again when it has finished.');
        } else if (decision === 'retry') {
          toast.info('The previous operation has just finished', 'Please press Connect again.');
        } else {
          toast.warning('The device is busy', 'Please wait a moment and try again.');
        }
        return {};
      }
      if (err instanceof ApiError && err.code === 'VALIDATION_ERROR') return err.fieldErrors();
      toast.error('Could not start connection', errorMessage(err));
      return {};
    }
  };

  const finished = !!op && isTerminalStatus(op);
  const running = !!opId && !finished;
  const reset = () => {
    setOpId(null);
    notified.current = null;
  };
  return { start, op, running, finished, starting: connect.isPending, reset, view: tracker.view, lostForMs: tracker.lostForMs, blocked: tracker.busy && !opId };
}

function Unreachable({ view, lostForMs }: { view: string; lostForMs: number }) {
  if (view !== 'reconnecting' && view !== 'stalled') return null;
  return <DeviceUnreachableNotice stalled={view === 'stalled'} lostForMs={lostForMs} />;
}

function BlockedNotice() {
  return (
    <Alert tone="info" title="Another network operation is in progress">
      Connecting is disabled until it finishes (including any rollback). Its progress is shown in the panel at the bottom of the screen.
    </Alert>
  );
}

function ImpactNotice({ network }: { network: WifiNetworkDto }) {
  const info = IMPACT_INFO[network.apChannelImpact];
  if (!info) return null;
  return (
    <Alert tone={info.tone === 'danger' ? 'danger' : 'warning'} title={info.label}>
      {info.description}
    </Alert>
  );
}

export function ConnectDialog({ network, onClose }: { network: WifiNetworkDto | null; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [useSaved, setUseSaved] = useState(true);
  const [save, setSave] = useState(true);
  const [autoConnect, setAutoConnect] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const passwordRef = useRef<HTMLInputElement>(null);
  const flow = useConnectFlow((ok) => {
    if (ok) setTimeout(onClose, 1400);
  });

  useEffect(() => {
    setPassword('');
    setErrors({});
    setUseSaved(true);
    setSave(true);
    setAutoConnect(true);
    flow.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [network?.id]);

  if (!network) return null;
  const needsPassword = network.secured && !(network.saved && useSaved);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (needsPassword && !isValidWpaPassphrase(password)) {
      setErrors({ password: 'Wi-Fi passwords are 8–63 characters' });
      return;
    }
    setErrors({});
    const fieldErrors = await flow.start({
      ssid: network.ssid,
      bssid: network.bssid,
      security: network.security,
      ...(needsPassword ? { password } : {}),
      ...(network.saved && useSaved && network.savedNetworkId ? { savedNetworkId: network.savedNetworkId } : {}),
      save,
      autoConnect,
    });
    if (fieldErrors) setErrors(fieldErrors);
  };

  const retry = () => {
    const wrongPassword = flow.op?.stage === 'incorrect_password';
    flow.reset();
    if (wrongPassword) {
      setUseSaved(false);
      setPassword('');
      setTimeout(() => passwordRef.current?.focus(), 50);
    }
  };

  const showForm = !flow.op && !flow.running;
  return (
    <Dialog
      open
      onClose={onClose}
      locked={flow.starting}
      title={
        <span className="flex items-center gap-2">
          <SignalIcon level={network.signalLevel} />
          {network.ssid}
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge>{SECURITY_LABEL[network.security]}</Badge>
          <Badge>{network.band}</Badge>
          <Badge>Ch {network.channel}</Badge>
          <span className="mono text-2xs text-subtle">{network.bssid}</span>
        </span>
      }
      footer={
        showForm ? (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" form="connect-form" loading={flow.starting} disabled={flow.blocked}>Connect</Button>
          </>
        ) : flow.finished ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            {flow.op?.status !== 'succeeded' && <Button variant="primary" onClick={retry}>Try again</Button>}
          </>
        ) : (
          <Button variant="ghost" onClick={onClose}>Continue in background</Button>
        )
      }
    >
      {showForm ? (
        <form id="connect-form" onSubmit={submit} className="space-y-4" noValidate>
          {flow.blocked && <BlockedNotice />}
          <ImpactNotice network={network} />
          {network.dfs && network.dfs.cacSeconds > 0 && (
            <Alert tone="warning" title={`Experimental: DFS channel ${network.channel}, about ${network.dfs.cacSeconds} s radar check`}>
              DFS for the local access point is experimental and has not been verified on this hardware. Before the access point may transmit it must listen for radar
              (regulatory requirement); the device's own Wi-Fi is off meanwhile and your phone or computer may need to rejoin "Rascal-Device". If hostapd does not reach
              AP-ENABLED (e.g. stuck in COUNTRY_UPDATE), radar is detected or the router announces a different country, the channel is quarantined and the previous
              configuration is restored on the last verified safe channel.
            </Alert>
          )}
          {network.saved && network.secured && (
            <Switch checked={useSaved} onChange={setUseSaved} label="Use saved password" description="Credentials are stored on the device and never shown." />
          )}
          {needsPassword && (
            <PasswordInput ref={passwordRef} label="Wi-Fi password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} autoFocus data-autofocus />
          )}
          {!network.secured && (
            <Alert tone="warning" title="Open network">
              Traffic on this network is not encrypted.
            </Alert>
          )}
          <div className="space-y-3 rounded-lg border border-border p-3">
            <Switch checked={save} onChange={setSave} label="Remember this network" />
            <Switch checked={autoConnect} onChange={setAutoConnect} disabled={!save} label="Connect automatically" description="Reconnect at startup when in range." />
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <Unreachable view={flow.view} lostForMs={flow.lostForMs} />
          {flow.op ? (
            <ConnectionProgress op={flow.op} secured={network.secured} expectChannelChange={network.apChannelImpact === 'channel-change' || network.apChannelImpact === 'band-change'} />
          ) : (
            <p className="text-sm text-muted">Waiting for the device…</p>
          )}
        </div>
      )}
    </Dialog>
  );
}

const HIDDEN_SECURITY: WifiSecurity[] = ['wpa2-psk', 'wpa2-wpa3', 'wpa3-sae', 'wpa-wpa2-psk', 'open'];

export function HiddenNetworkDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [ssid, setSsid] = useState('');
  const [security, setSecurity] = useState<WifiSecurity>('wpa2-psk');
  const [password, setPassword] = useState('');
  const [save, setSave] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const flow = useConnectFlow((ok) => {
    if (ok) setTimeout(onClose, 1400);
  });

  useEffect(() => {
    if (open) {
      setSsid('');
      setPassword('');
      setErrors({});
      flow.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!isValidSsid(ssid)) errs.ssid = 'Enter the network name (1–32 bytes)';
    if (security !== 'open' && !isValidWpaPassphrase(password)) errs.password = 'Wi-Fi passwords are 8–63 characters';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const fieldErrors = await flow.start({ ssid, hidden: true, security, ...(security !== 'open' ? { password } : {}), save, autoConnect: save });
    if (fieldErrors) setErrors(fieldErrors);
  };

  const showForm = !flow.op && !flow.running;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      locked={flow.starting}
      title={
        <span className="flex items-center gap-2">
          <EyeOff className="h-4 w-4 text-muted" /> Connect to hidden network
        </span>
      }
      description="Hidden networks do not broadcast their name. Enter it exactly as configured on the router."
      footer={
        showForm ? (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" form="hidden-form" loading={flow.starting} disabled={flow.blocked}>Connect</Button>
          </>
        ) : flow.finished ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            {flow.op?.status !== 'succeeded' && <Button variant="primary" onClick={flow.reset}>Try again</Button>}
          </>
        ) : (
          <Button variant="ghost" onClick={onClose}>Continue in background</Button>
        )
      }
    >
      {showForm ? (
        <form id="hidden-form" onSubmit={submit} className="space-y-4" noValidate>
          {flow.blocked && <BlockedNotice />}
          <Input label="Network name (SSID)" value={ssid} onChange={(e) => setSsid(e.target.value)} error={errors.ssid} autoCapitalize="none" autoCorrect="off" data-autofocus />
          <Select label="Security" value={security} onChange={(e) => setSecurity(e.target.value as WifiSecurity)}>
            {HIDDEN_SECURITY.map((s) => (
              <option key={s} value={s}>{SECURITY_LABEL[s]}</option>
            ))}
          </Select>
          {security !== 'open' && <PasswordInput label="Wi-Fi password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} />}
          <Switch checked={save} onChange={setSave} label="Remember and connect automatically" />
          <p className="flex items-center gap-1.5 text-xs text-subtle">
            {security === 'open' ? <LockOpen className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
            The password is sent once to the device and never displayed again.
          </p>
        </form>
      ) : (
        <div className="space-y-4">
          <Unreachable view={flow.view} lostForMs={flow.lostForMs} />
          {flow.op ? <ConnectionProgress op={flow.op} secured={security !== 'open'} /> : <p className="text-sm text-muted">Waiting for the device…</p>}
        </div>
      )}
    </Dialog>
  );
}
