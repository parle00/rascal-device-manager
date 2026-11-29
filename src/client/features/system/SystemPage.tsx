import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Cpu, Info, Pause, Play, Power, PowerOff, RotateCw, ScrollText, Search } from 'lucide-react';
import type { LogLevel } from '@shared/types';
import { usePowerAction, useSystemInfo, useSystemLogs, useSystemResources, useSystemServices } from '@/hooks/queries';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatBytes, formatDateTime, formatDuration, formatTime } from '@/lib/format';
import { Alert, Button, Card, CardBody, CardHeader, ConfirmDialog, EmptyState, ErrorState, KeyValue, Meter, PageHeader, Select, SkeletonRows, Spinner, useToast } from '@/components/ui';
import { ServiceList } from '@/features/dashboard/DashboardPage';

const LEVEL_CLASS: Record<LogLevel, string> = { debug: 'text-subtle', info: 'text-info', warn: 'text-warning', error: 'text-danger' };

function LogsCard() {
  const [source, setSource] = useState('');
  const [level, setLevel] = useState<LogLevel | ''>('');
  const [live, setLive] = useState(true);
  const [filter, setFilter] = useState('');
  const { data, isLoading, error, refetch } = useSystemLogs(source, level, live);
  const scroller = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => {
    const q = filter.toLowerCase();
    return (data?.entries ?? []).filter((e) => !q || e.message.toLowerCase().includes(q) || e.source.toLowerCase().includes(q));
  }, [data, filter]);

  useEffect(() => {
    if (live && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [entries.length, live]);

  return (
    <Card>
      <CardHeader
        icon={<ScrollText className="h-4 w-4" />}
        title="System logs"
        description="Device services, application and audit events"
        actions={
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <div className="relative min-w-[140px] flex-1 sm:w-44 sm:flex-none">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" className="input h-8 pl-8 text-xs" aria-label="Filter logs" />
            </div>
            <Select value={source} onChange={(e) => setSource(e.target.value)} className="h-8 w-auto text-xs" aria-label="Log source">
              <option value="">All sources</option>
              {data?.sources.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </Select>
            <Select value={level} onChange={(e) => setLevel(e.target.value as LogLevel | '')} className="h-8 w-auto text-xs" aria-label="Minimum level">
              <option value="">All levels</option>
              <option value="info">Info+</option>
              <option value="warn">Warnings+</option>
              <option value="error">Errors</option>
            </Select>
            <Button size="sm" variant={live ? 'secondary' : 'outline'} icon={live ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />} onClick={() => setLive((v) => !v)}>
              {live ? 'Live' : 'Paused'}
            </Button>
          </div>
        }
      />
      {isLoading ? (
        <div className="p-5"><SkeletonRows rows={6} /></div>
      ) : error ? (
        <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
      ) : !entries.length ? (
        <EmptyState icon={<ScrollText className="h-5 w-5" />} title="No log entries" description="Try another source or level." />
      ) : (
        <div ref={scroller} className="max-h-[420px] overflow-auto bg-bg/40 px-4 py-3 font-mono text-[0.75rem] leading-relaxed sm:px-5">
          {entries.map((e) => (
            <div key={e.id} className="flex gap-3 whitespace-pre-wrap break-all py-px">
              <span className="shrink-0 text-subtle" title={formatDateTime(e.timestamp)}>{formatTime(e.timestamp)}</span>
              <span className={cn('w-10 shrink-0 uppercase', LEVEL_CLASS[e.level])}>{e.level}</span>
              <span className="w-28 shrink-0 truncate text-muted sm:w-36">{e.source}</span>
              <span className="min-w-0 text-fg">{e.message}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function RestartOverlay({ action, onDone }: { action: 'reboot' | 'shutdown'; onDone: () => void }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (action === 'shutdown') return;
    let cancelled = false;
    let wentDown = false;
    const started = Date.now();
    const tick = async () => {
      while (!cancelled) {
        setSeconds(Math.floor((Date.now() - started) / 1000));
        try {
          await api.get('/health');
          if (wentDown || Date.now() - started > 120_000) {
            onDone();
            return;
          }
        } catch {
          wentDown = true;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    void tick();
    return () => {
      cancelled = true;
    };
  }, [action, onDone]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-bg/95 p-6 text-center backdrop-blur">
      <div className="max-w-sm">
        {action === 'reboot' ? <Spinner className="mx-auto h-8 w-8 text-accent" /> : <PowerOff className="mx-auto h-8 w-8 text-muted" />}
        <h2 className="mt-4 text-base font-semibold">{action === 'reboot' ? 'Device is restarting…' : 'Device is shutting down'}</h2>
        <p className="mt-2 text-sm text-muted">
          {action === 'reboot'
            ? `Reconnect to the device’s Wi-Fi when it is back. This page reloads automatically. (${seconds}s)`
            : 'It is now safe to unplug the device once the activity LED stops blinking. Power it on again to use the panel.'}
        </p>
      </div>
    </div>
  );
}

export function SystemPage() {
  const info = useSystemInfo();
  const resources = useSystemResources();
  const services = useSystemServices();
  const power = usePowerAction();
  const toast = useToast();
  const [confirm, setConfirm] = useState<'reboot' | 'shutdown' | null>(null);
  const [overlay, setOverlay] = useState<'reboot' | 'shutdown' | null>(null);

  const runPower = (action: 'reboot' | 'shutdown') =>
    power.mutate(action, {
      onSuccess: (r) => {
        setConfirm(null);
        if (r.simulated) toast.info(`${action === 'reboot' ? 'Reboot' : 'Shutdown'} simulated`, 'Mock mode: the host computer is not affected.');
        else setOverlay(action);
      },
      onError: (e) => {
        setConfirm(null);
        toast.error(`Could not ${action}`, errorMessage(e));
      },
    });

  const i = info.data;
  const r = resources.data;
  return (
    <>
      <PageHeader title="System" description="Device information, resources, services and logs." />
      <div className="space-y-4">
        <div className="grid gap-4 lg:grid-cols-3">
          <Card>
            <CardHeader icon={<Info className="h-4 w-4" />} title="Device information" />
            <CardBody>
              {!i ? (
                <SkeletonRows rows={4} />
              ) : (
                <KeyValue
                  items={[
                    { label: 'Device name', value: i.deviceName },
                    { label: 'Model', value: i.model },
                    { label: 'Serial number', value: i.serialNumber, mono: true },
                    { label: 'Operating system', value: i.os },
                    { label: 'Kernel', value: i.kernel, mono: true },
                    { label: 'Architecture', value: i.architecture },
                    { label: 'Hostname', value: i.hostname, mono: true },
                    { label: 'Uptime', value: formatDuration(i.uptimeSeconds) },
                    { label: 'Booted', value: formatDateTime(i.bootedAt) },
                    { label: 'App version', value: `v${i.appVersion}` },
                    { label: 'Node.js', value: i.nodeVersion, mono: true },
                    { label: 'Mode', value: i.deviceMode === 'mock' ? 'Mock (simulated)' : 'Linux' },
                  ]}
                />
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader icon={<Cpu className="h-4 w-4" />} title="Resources" />
            <CardBody className="space-y-5">
              {!r ? (
                <SkeletonRows rows={3} />
              ) : (
                <>
                  {[
                    { label: 'CPU', value: r.cpu.usagePercent, detail: `${r.cpu.cores} cores · ${r.cpu.temperatureC !== null ? `${r.cpu.temperatureC.toFixed(1)}°C` : 'temp n/a'}` },
                    { label: 'Memory', value: r.memory.usagePercent, detail: `${formatBytes(r.memory.usedBytes)} / ${formatBytes(r.memory.totalBytes)}` },
                    { label: `Storage (${r.disk.mount})`, value: r.disk.usagePercent, detail: `${formatBytes(r.disk.usedBytes)} / ${formatBytes(r.disk.totalBytes)}` },
                  ].map((m) => (
                    <div key={m.label}>
                      <div className="mb-1.5 flex items-baseline justify-between">
                        <span className="text-sm">{m.label}</span>
                        <span className="text-sm font-medium tabular-nums">{m.value.toFixed(0)}%</span>
                      </div>
                      <Meter value={m.value} />
                      <p className="mt-1 text-xs text-subtle">{m.detail}</p>
                    </div>
                  ))}
                  <p className="text-xs text-subtle">Load average: {r.cpu.loadAverage.map((l) => l.toFixed(2)).join(' · ')}</p>
                </>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader icon={<Activity className="h-4 w-4" />} title="Services" />
            <CardBody>{services.data ? <ServiceList services={services.data} compact /> : services.error ? <ErrorState message={errorMessage(services.error)} /> : <SkeletonRows rows={4} />}</CardBody>
          </Card>
        </div>

        <LogsCard />

        <Card className="border-danger/30">
          <CardHeader icon={<Power className="h-4 w-4" />} title="Power" description="Restarting or shutting down interrupts the local Wi-Fi and this panel." />
          <CardBody className="flex flex-col gap-3 sm:flex-row sm:items-center">
            {i?.deviceMode === 'mock' && <Alert tone="info" className="flex-1" title="Mock mode: power actions are simulated and never affect this computer." />}
            <div className="flex gap-2 sm:ml-auto">
              <Button variant="outline" icon={<RotateCw className="h-4 w-4" />} onClick={() => setConfirm('reboot')}>Restart</Button>
              <Button variant="danger" icon={<PowerOff className="h-4 w-4" />} onClick={() => setConfirm('shutdown')}>Shut down</Button>
            </div>
          </CardBody>
        </Card>
      </div>

      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        onConfirm={() => confirm && runPower(confirm)}
        loading={power.isPending}
        title={confirm === 'reboot' ? 'Restart the device?' : 'Shut down the device?'}
        confirmLabel={confirm === 'reboot' ? 'Restart now' : 'Shut down'}
        description={
          confirm === 'reboot'
            ? 'The local Wi-Fi will disappear for about a minute. Reconnect to it after the restart.'
            : 'The device will power off. It must be physically power-cycled to start again — the panel will be unavailable until then.'
        }
      />
      {overlay && <RestartOverlay action={overlay} onDone={() => window.location.reload()} />}
    </>
  );
}
