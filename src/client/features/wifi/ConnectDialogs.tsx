import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { EyeOff, Lock, LockOpen } from 'lucide-react';
import type { WifiConnectRequest, WifiConnectResultDto, WifiNetworkDto, WifiSecurity } from '@shared/types';
import { isValidSsid, isValidWpaPassphrase } from '@shared/network';
import { isTerminal, useConnect, useOperation } from '@/hooks/queries';
import { ApiError, errorMessage } from '@/lib/api';
import { IMPACT_INFO, SECURITY_LABEL } from '@/lib/labels';
import { Alert, Badge, Button, Dialog, Input, PasswordInput, Select, SignalIcon, Switch, useToast } from '@/components/ui';
import { ConnectionProgress } from './ConnectionProgress';

/** Shared connect state machine for both dialogs: submit → poll operation → show result. */
function useConnectFlow(onFinished: (ok: boolean) => void) {
  const qc = useQueryClient();
  const connect = useConnect();
  const toast = useToast();
  const [opId, setOpId] = useState<string | null>(null);
  const { data: op } = useOperation<WifiConnectResultDto>(opId);
  const notified = useRef<string | null>(null);

  useEffect(() => {
    if (!op || !isTerminal(op) || notified.current === op.id) return;
    notified.current = op.id;
    void qc.invalidateQueries({ queryKey: ['wifi'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
    void qc.invalidateQueries({ queryKey: ['ap'] });
    const ok = op.status === 'succeeded';
    if (ok) toast.success(op.stage === 'connected' ? 'Connected' : 'Connected without Internet', op.message ?? undefined);
    onFinished(ok);
  }, [op, qc, toast, onFinished]);

  const start = async (req: WifiConnectRequest): Promise<Record<string, string> | null> => {
    try {
      const res = await connect.mutateAsync(req);
      notified.current = null;
      setOpId(res.operationId);
      return null;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION_ERROR') return err.fieldErrors();
      toast.error('Could not start connection', errorMessage(err));
      return {};
    }
  };

  const running = !!opId && (!op || !isTerminal(op));
  const finished = !!op && isTerminal(op);
  const reset = () => {
    setOpId(null);
    notified.current = null;
  };
  return { start, op, running, finished, starting: connect.isPending, reset };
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
      locked={flow.running}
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
            <Button variant="primary" type="submit" form="connect-form" loading={flow.starting}>Connect</Button>
          </>
        ) : flow.finished ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            {flow.op?.status !== 'succeeded' && <Button variant="primary" onClick={retry}>Try again</Button>}
          </>
        ) : undefined
      }
    >
      {showForm ? (
        <form id="connect-form" onSubmit={submit} className="space-y-4" noValidate>
          <ImpactNotice network={network} />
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
      ) : flow.op ? (
        <ConnectionProgress op={flow.op} secured={network.secured} expectChannelChange={network.apChannelImpact === 'channel-change' || network.apChannelImpact === 'band-change'} />
      ) : (
        <p className="text-sm text-muted">Starting…</p>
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
      locked={flow.running}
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
            <Button variant="primary" type="submit" form="hidden-form" loading={flow.starting}>Connect</Button>
          </>
        ) : flow.finished ? (
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            {flow.op?.status !== 'succeeded' && <Button variant="primary" onClick={flow.reset}>Try again</Button>}
          </>
        ) : undefined
      }
    >
      {showForm ? (
        <form id="hidden-form" onSubmit={submit} className="space-y-4" noValidate>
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
      ) : flow.op ? (
        <ConnectionProgress op={flow.op} secured={security !== 'open'} />
      ) : null}
    </Dialog>
  );
}
