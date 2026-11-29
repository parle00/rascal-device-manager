import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Lock, Radio, RotateCcw, Save, ShieldCheck, XCircle } from 'lucide-react';
import type { AccessPointConfigDto, AccessPointConfigUpdateRequest, ApBand, ApSecurity } from '@shared/types';
import { AP_CHANNELS_24, AP_CHANNELS_5, channelToFrequency, ipToInt, isValidIPv4, isValidSsid, isValidSubnetMask, isValidWpaPassphrase, sameSubnet } from '@shared/network';
import { isTerminal, useApConfig, useApStatus, useOperation, useUpdateApConfig } from '@/hooks/queries';
import { useOperationTracker } from '@/features/operations/OperationTracker';
import { RadioCapabilitiesCard } from './RadioCapabilitiesCard';
import { ApiError, errorMessage } from '@/lib/api';
import { formatDuration } from '@/lib/format';
import { SECURITY_LABEL } from '@/lib/labels';
import { Alert, Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, ErrorState, Input, KeyValue, PageHeader, PasswordInput, Select, SkeletonRows, useToast } from '@/components/ui';

interface FormState {
  ssid: string;
  security: ApSecurity;
  password: string;
  band: ApBand;
  channel: number;
  ipAddress: string;
  subnetMask: string;
  dhcpStart: string;
  dhcpEnd: string;
}

const FIELD_LABEL: Record<string, string> = {
  ssid: 'Network name',
  security: 'Security',
  password: 'Password',
  band: 'Band',
  channel: 'Channel',
  ipAddress: 'IP address',
  subnetMask: 'Subnet mask',
  dhcpStart: 'DHCP start',
  dhcpEnd: 'DHCP end',
};

const DISRUPTIVE = ['ssid', 'security', 'password', 'band', 'channel', 'ipAddress', 'subnetMask'];

function fromConfig(c: AccessPointConfigDto): FormState {
  return { ssid: c.ssid, security: c.security, password: '', band: c.band, channel: c.channel, ipAddress: c.ipAddress, subnetMask: c.subnetMask, dhcpStart: c.dhcpStart, dhcpEnd: c.dhcpEnd };
}

/** Client-side validation mirrors the server rules for instant feedback (server stays authoritative). */
export function validateApForm(f: FormState, original: AccessPointConfigDto): Record<string, string> {
  const e: Record<string, string> = {};
  if (!isValidSsid(f.ssid)) e.ssid = '1–32 bytes, no control characters';
  if (f.security !== 'open') {
    if (f.password && !isValidWpaPassphrase(f.password)) e.password = '8–63 printable ASCII characters';
    if (!f.password && original.security === 'open') e.password = 'Required when enabling security';
  }
  for (const k of ['ipAddress', 'dhcpStart', 'dhcpEnd'] as const) if (!isValidIPv4(f[k])) e[k] = 'Invalid IPv4 address';
  if (!isValidSubnetMask(f.subnetMask)) e.subnetMask = 'Invalid subnet mask';
  if (!Object.keys(e).length) {
    if (!sameSubnet(f.ipAddress, f.dhcpStart, f.subnetMask)) e.dhcpStart = 'Must be in the AP subnet';
    if (!sameSubnet(f.ipAddress, f.dhcpEnd, f.subnetMask)) e.dhcpEnd = 'Must be in the AP subnet';
    if (ipToInt(f.dhcpStart) > ipToInt(f.dhcpEnd)) e.dhcpEnd = 'Must not be lower than the start';
    const ip = ipToInt(f.ipAddress);
    if (ip >= ipToInt(f.dhcpStart) && ip <= ipToInt(f.dhcpEnd)) e.ipAddress = 'Must be outside the DHCP range';
  }
  return e;
}

function diff(f: FormState, c: AccessPointConfigDto): AccessPointConfigUpdateRequest {
  const out: AccessPointConfigUpdateRequest = {};
  if (f.ssid !== c.ssid) out.ssid = f.ssid;
  if (f.security !== c.security) out.security = f.security;
  if (f.password && f.security !== 'open') out.password = f.password;
  if (f.band !== c.band) out.band = f.band;
  if (f.channel !== c.channel) out.channel = f.channel;
  for (const k of ['ipAddress', 'subnetMask', 'dhcpStart', 'dhcpEnd'] as const) if (f[k] !== c[k]) out[k] = f[k];
  return out;
}

export function AccessPointPage() {
  const status = useApStatus(4000);
  const config = useApConfig();
  const update = useUpdateApConfig();
  const tracker = useOperationTracker();
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState<FormState | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [opId, setOpId] = useState<string | null>(null);
  const { data: op } = useOperation(opId);

  useEffect(() => {
    if (config.data && !form) setForm(fromConfig(config.data));
  }, [config.data, form]);

  useEffect(() => {
    if (!op) return;
    if (op.status === 'awaiting_confirmation' || isTerminal(op)) {
      setOpId(null);
      void qc.invalidateQueries({ queryKey: ['ap'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      setForm(null); // reload from server
      if (op.status === 'succeeded') toast.success('Access point updated');
      else if (op.status === 'awaiting_confirmation') toast.warning('Confirm the change', 'Reconnect to the access point if needed, then press “Keep changes”.');
      else toast.error('Change was rolled back', op.message ?? undefined);
    }
  }, [op, qc, toast]);

  const changes = useMemo(() => (form && config.data ? diff(form, config.data) : {}), [form, config.data]);
  const changedKeys = Object.keys(changes);
  const disruptive = changedKeys.some((k) => DISRUPTIVE.includes(k));
  const caps = status.data?.capabilities;
  const locked = !!status.data?.channelLockedBySta;
  const pending = !!status.data?.pendingChange;
  const applying = !!opId;
  // Another network operation (e.g. a Wi-Fi connection or its rollback) is running.
  const otherBusy = tracker.busy && !applying && !status.data?.pendingChange;

  if (config.isLoading || status.isLoading || !form) {
    return (
      <>
        <PageHeader title="Access Point" />
        <Card className="p-5">
          {config.error ? <ErrorState message={errorMessage(config.error)} onRetry={() => void config.refetch()} /> : <SkeletonRows rows={5} />}
        </Card>
      </>
    );
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => (f ? { ...f, [key]: value } : f));
  const channels: readonly number[] = form.band === '5GHz' ? AP_CHANNELS_5 : AP_CHANNELS_24;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const errs = validateApForm(form, config.data!);
    setErrors(errs);
    if (!Object.keys(errs).length && changedKeys.length) setConfirmOpen(true);
  };

  const apply = () =>
    update.mutate(changes, {
      onSuccess: (r) => {
        setConfirmOpen(false);
        setOpId(r.operationId);
      },
      onError: (err) => {
        setConfirmOpen(false);
        if (err instanceof ApiError && err.code === 'VALIDATION_ERROR') setErrors(err.fieldErrors());
        toast.error('Could not apply changes', errorMessage(err));
      },
    });

  const s = status.data!;
  return (
    <>
      <PageHeader title="Access Point" description="The device’s own Wi-Fi network used to reach this panel." />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader
            icon={<Radio className="h-4 w-4" />}
            title="Status"
            actions={
              <Badge tone={s.health.state === 'healthy' ? 'success' : s.health.state === 'unhealthy' ? 'danger' : 'warning'} dot>
                {s.health.state === 'healthy' ? 'Healthy' : s.health.state === 'degraded' ? 'Degraded' : s.health.state === 'recovering' ? 'Recovering' : 'Unhealthy'}
              </Badge>
            }
          />
          <CardBody className="space-y-4">
            <ul className="grid grid-cols-2 gap-2 text-xs" aria-label="Access point health">
              {[
                ['Broadcasting', s.health.broadcasting],
                [`Address ${s.ipAddress}`, s.health.ipAssigned],
                ['DHCP server', s.health.dhcpActive],
                ['AP service', s.health.serviceActive],
              ].map(([label, okv]) => (
                <li key={String(label)} className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1.5">
                  {okv ? <CheckCircle2 className="h-3.5 w-3.5 text-success" /> : <XCircle className="h-3.5 w-3.5 text-danger" />}
                  <span className="truncate">{label}</span>
                </li>
              ))}
            </ul>
            {s.health.warnings.length > 0 && (
              <ul className="space-y-1 text-xs text-warning">
                {s.health.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            {s.health.state === 'degraded' && <p className="text-xs text-muted">Local access works. The physical channel is authoritative; the configuration is synced automatically without restarting the access point.</p>}
            <KeyValue
              items={[
                { label: 'SSID', value: s.ssid },
                { label: 'Security', value: SECURITY_LABEL[s.security] },
                { label: 'Interface', value: s.interface, mono: true },
                { label: 'IP address', value: s.ipAddress, mono: true },
                { label: 'Subnet mask', value: config.data!.subnetMask, mono: true },
                { label: 'DHCP range', value: `${config.data!.dhcpStart} – ${config.data!.dhcpEnd}`, mono: true },
                { label: 'Channel', value: `${s.channel} (${s.band})` },
                { label: 'Frequency', value: `${s.frequencyMhz} MHz` },
                { label: 'Connected devices', value: s.clientCount },
                { label: 'Uptime', value: s.uptimeSeconds !== null ? formatDuration(s.uptimeSeconds) : null },
                { label: 'MAC address', value: s.macAddress, mono: true },
              ]}
            />
          </CardBody>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader icon={<ShieldCheck className="h-4 w-4" />} title="Configuration" description="Changes are backed up and rolled back automatically if not confirmed." />
          <CardBody>
            <form onSubmit={onSubmit} className="space-y-5" noValidate>
              <Alert tone="warning" title="Changing these settings may disconnect you">
                Changing the network name, password, security, channel or addressing restarts the access point. You may need to reconnect to the new network and confirm within the countdown; otherwise the previous configuration is restored automatically.
              </Alert>
              {pending && <Alert tone="info" title="A change is waiting for confirmation">Confirm or revert it using the banner above before making further changes.</Alert>}

              <fieldset disabled={applying || pending} className="space-y-5">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Input label="Network name (SSID)" value={form.ssid} onChange={(e) => set('ssid', e.target.value)} error={errors.ssid} disabled={!caps?.canChangeSsid} />
                  <Select label="Security" value={form.security} onChange={(e) => set('security', e.target.value as ApSecurity)} disabled={!caps?.canChangeSecurity}>
                    <option value="wpa2-psk">WPA2-Personal</option>
                    <option value="wpa2-wpa3">WPA2/WPA3 (transition)</option>
                    <option value="wpa3-sae">WPA3-Personal</option>
                    <option value="open">Open (not recommended)</option>
                  </Select>
                  {form.security !== 'open' && (
                    <PasswordInput
                      label="Wi-Fi password"
                      autoComplete="new-password"
                      placeholder={config.data!.hasPassword ? 'Leave empty to keep the current password' : 'Required'}
                      value={form.password}
                      onChange={(e) => set('password', e.target.value)}
                      error={errors.password}
                      hint="8–63 characters. The current password is never displayed."
                      disabled={!caps?.canChangePassword}
                    />
                  )}
                  {form.security === 'open' && config.data!.security !== 'open' && (
                    <Alert tone="danger" title="Anyone nearby will be able to join">Only the panel login will protect the device.</Alert>
                  )}
                </div>

                <div>
                  <p className="label mb-2">Radio</p>
                  {locked && (
                    <p className="mb-3 flex items-center gap-1.5 text-xs text-muted">
                      <Lock className="h-3 w-3" /> The channel follows the external Wi-Fi connection (single radio). Disconnect it to choose a channel manually.
                    </p>
                  )}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Select
                      label="Band"
                      value={form.band}
                      disabled={locked || !caps?.canChangeChannel}
                      onChange={(e) => {
                        const band = e.target.value as ApBand;
                        setForm((f) => (f ? { ...f, band, channel: band === '5GHz' ? 36 : 6 } : f));
                      }}
                    >
                      <option value="2.4GHz">2.4 GHz (best compatibility)</option>
                      <option value="5GHz">5 GHz</option>
                    </Select>
                    <Select label="Default channel" value={form.channel} disabled={locked || !caps?.canChangeChannel} onChange={(e) => set('channel', Number(e.target.value))} hint={`${channelToFrequency(form.channel, form.band)} MHz · used when no external Wi-Fi is connected`}>
                      {channels.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>

                <div>
                  <p className="label mb-2">Local network</p>
                  {!caps?.canChangeNetwork && <p className="mb-3 text-xs text-muted">Addressing is managed by Netplan/dnsmasq on this device and must be changed manually.</p>}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Input label="IP address" className="mono" value={form.ipAddress} onChange={(e) => set('ipAddress', e.target.value.trim())} error={errors.ipAddress} disabled={!caps?.canChangeNetwork} inputMode="decimal" />
                    <Input label="Subnet mask" className="mono" value={form.subnetMask} onChange={(e) => set('subnetMask', e.target.value.trim())} error={errors.subnetMask} disabled={!caps?.canChangeNetwork} inputMode="decimal" />
                    <Input label="DHCP start" className="mono" value={form.dhcpStart} onChange={(e) => set('dhcpStart', e.target.value.trim())} error={errors.dhcpStart} disabled={!caps?.canChangeNetwork} inputMode="decimal" />
                    <Input label="DHCP end" className="mono" value={form.dhcpEnd} onChange={(e) => set('dhcpEnd', e.target.value.trim())} error={errors.dhcpEnd} disabled={!caps?.canChangeNetwork} inputMode="decimal" />
                  </div>
                </div>
              </fieldset>

              <div className="flex flex-col-reverse gap-2 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-end">
                {applying && <span className="mr-auto text-xs text-muted">Applying… {op?.message}</span>}
                <Button
                  variant="ghost"
                  icon={<RotateCcw className="h-4 w-4" />}
                  disabled={!changedKeys.length || applying}
                  onClick={() => {
                    setForm(fromConfig(config.data!));
                    setErrors({});
                  }}
                >
                  Discard
                </Button>
                <Button type="submit" variant="primary" icon={<Save className="h-4 w-4" />} disabled={!changedKeys.length || pending || otherBusy} loading={applying}>
                  Apply changes
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      </div>

      <RadioCapabilitiesCard />

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={apply}
        loading={update.isPending}
        tone={disruptive ? 'danger' : 'primary'}
        title="Apply access point changes?"
        confirmLabel="Apply"
        description={
          disruptive
            ? 'The access point will restart. Your connection to this panel will likely drop. Reconnect and confirm the change, or it will be reverted automatically.'
            : 'The DHCP service will be updated. Existing connections are not interrupted.'
        }
      >
        <ul className="space-y-1.5 rounded-lg border border-border bg-surface-2/50 p-3 text-xs">
          {changedKeys.map((k) => (
            <li key={k} className="flex items-center justify-between gap-3">
              <span className="text-muted">{FIELD_LABEL[k] ?? k}</span>
              <span className="mono truncate">{k === 'password' ? '••••••••' : String(changes[k as keyof AccessPointConfigUpdateRequest])}</span>
            </li>
          ))}
        </ul>
        {disruptive && (
          <p className="mt-3 flex items-start gap-1.5 text-xs text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Note the new network name and password before applying.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
