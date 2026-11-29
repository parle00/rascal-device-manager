import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Activity, ArrowRight, Cpu, Globe, HardDrive, MemoryStick, Radio, Server, Thermometer, Users, Wifi, WifiOff } from 'lucide-react';
import type { DashboardSummaryDto, ServiceStatusDto } from '@shared/types';
import { useDashboard } from '@/hooks/queries';
import { errorMessage } from '@/lib/api';
import { formatBytes, formatDuration, formatPercent, formatRelative } from '@/lib/format';
import { SERVICE_TONE, internetLabel } from '@/lib/labels';
import type { TimeStatusDto } from '@shared/types';
import { AlertTriangle, Clock } from 'lucide-react';
import { Badge, Card, CardBody, CardHeader, ErrorState, KeyValue, Meter, PageHeader, SignalIcon, Skeleton, Sparkline, StatusDot } from '@/components/ui';

const HISTORY = 40;

function useHistory(value: number | undefined | null, key: string | undefined): number[] {
  const [history, setHistory] = useState<number[]>([]);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (value === undefined || value === null || key === last.current) return;
    last.current = key;
    setHistory((h) => [...h.slice(-(HISTORY - 1)), value]);
  }, [value, key]);
  return history;
}

function StatCard({ icon, label, value, sub, children }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between">
        <span className="label">{label}</span>
        <span className="text-subtle">{icon}</span>
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-muted">{sub}</p>}
      {children && <div className="mt-3">{children}</div>}
    </Card>
  );
}

function tempTone(t: number | null) {
  if (t === null) return 'text-fg';
  return t >= 75 ? 'text-danger' : t >= 65 ? 'text-warning' : 'text-fg';
}

function ResourceCards({ data }: { data: DashboardSummaryDto }) {
  const r = data.resources;
  const cpuHistory = useHistory(r.cpu.usagePercent, r.sampledAt);
  const tempHistory = useHistory(r.cpu.temperatureC, r.sampledAt);
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
      <StatCard icon={<Cpu className="h-4 w-4" />} label="CPU usage" value={formatPercent(r.cpu.usagePercent)} sub={`${r.cpu.cores} cores · load ${r.cpu.loadAverage[0].toFixed(2)}`}>
        <Sparkline values={cpuHistory} className="h-7 w-full" />
      </StatCard>
      <StatCard
        icon={<Thermometer className="h-4 w-4" />}
        label="CPU temperature"
        value={<span className={tempTone(r.cpu.temperatureC)}>{r.cpu.temperatureC !== null ? `${r.cpu.temperatureC.toFixed(1)}°C` : '—'}</span>}
        sub={r.cpu.frequencyMhz ? `${r.cpu.frequencyMhz} MHz` : 'Frequency not available'}
      >
        <Sparkline values={tempHistory} max={90} className="h-7 w-full" strokeClass="stroke-warning" fillClass="fill-warning/10" />
      </StatCard>
      <StatCard icon={<MemoryStick className="h-4 w-4" />} label="Memory" value={formatPercent(r.memory.usagePercent)} sub={`${formatBytes(r.memory.usedBytes)} of ${formatBytes(r.memory.totalBytes)}`}>
        <Meter value={r.memory.usagePercent} />
      </StatCard>
      <StatCard icon={<HardDrive className="h-4 w-4" />} label="Storage" value={formatPercent(r.disk.usagePercent)} sub={`${formatBytes(r.disk.freeBytes)} free of ${formatBytes(r.disk.totalBytes)}`}>
        <Meter value={r.disk.usagePercent} />
      </StatCard>
    </div>
  );
}

function ConnectivityCards({ data }: { data: DashboardSummaryDto }) {
  const { wifi, accessPoint: ap } = data;
  const connected = wifi.state === 'connected';
  const internet = wifi.internet;
  const il = internetLabel(internet.status, connected);

  return (
    <div className="grid gap-3 sm:gap-4 lg:grid-cols-3">
      <Card>
        <CardHeader
          icon={connected ? <Wifi className="h-4 w-4" /> : <WifiOff className="h-4 w-4" />}
          title="External Wi-Fi"
          description={wifi.interface}
          actions={<Badge tone={connected ? 'success' : wifi.state === 'connecting' ? 'accent' : 'neutral'} dot>{connected ? 'Connected' : wifi.state === 'connecting' ? 'Connecting' : 'Disconnected'}</Badge>}
        />
        <CardBody>
          {connected ? (
            <KeyValue
              items={[
                { label: 'Network', value: <span className="flex items-center justify-end gap-2">{wifi.ssid}<SignalIcon level={wifi.signalLevel} /></span> },
                { label: 'IP address', value: wifi.ipAddress, mono: true },
                { label: 'Channel', value: wifi.channel ? `${wifi.channel} · ${wifi.band}` : null },
                { label: 'Connected', value: formatRelative(wifi.connectedSince) },
              ]}
            />
          ) : (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted">The device is not connected to an external network. The local panel keeps working.</p>
              <Link to="/wifi" className="flex shrink-0 items-center gap-1 text-xs font-medium text-accent hover:underline">
                Connect <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          icon={<Globe className="h-4 w-4" />}
          title="Internet"
          description="Checked through the external Wi-Fi"
          actions={
            <Badge tone={il.tone} dot>
              {il.badge}
            </Badge>
          }
        />
        <CardBody>
          <KeyValue
            items={[
              { label: 'Status', value: <span title={internet.detail ?? undefined}>{il.text}</span> },
              { label: 'Latency', value: internet.latencyMs !== null ? `${internet.latencyMs} ms` : null },
              { label: 'Last check', value: internet.checkedAt ? formatRelative(internet.checkedAt) : connected ? 'in progress…' : null },
              ...(connected && internet.status !== 'available' && internet.nextCheckInSeconds !== null && internet.nextCheckInSeconds !== undefined
                ? [{ label: 'Next check', value: `in ${internet.nextCheckInSeconds} s` }]
                : []),
            ]}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          icon={<Radio className="h-4 w-4" />}
          title="Local access point"
          description={ap.interface}
          actions={
            <Badge tone={ap.health.state === 'healthy' ? 'success' : ap.health.state === 'unhealthy' ? 'danger' : 'warning'} dot title={[...ap.health.issues, ...ap.health.warnings].join('; ') || undefined}>
              {ap.health.state === 'healthy' ? 'Broadcasting' : ap.health.state === 'degraded' ? 'Degraded' : ap.health.state === 'recovering' ? 'Recovering' : 'Down'}
            </Badge>
          }
        />
        <CardBody>
          <KeyValue
            items={[
              { label: 'SSID', value: ap.ssid },
              { label: 'Local IP', value: ap.ipAddress, mono: true },
              { label: 'Channel', value: `${ap.channel} · ${ap.band}` },
              {
                label: 'Clients',
                value: (
                  <Link to="/clients" className="inline-flex items-center gap-1.5 hover:text-accent">
                    <Users className="h-3.5 w-3.5" /> {ap.clientCount}
                  </Link>
                ),
              },
            ]}
          />
        </CardBody>
      </Card>
    </div>
  );
}

/** System time without RTC: never presents an unsynchronised clock as if it were correct. */
export function TimeCard({ time }: { time: TimeStatusDto }) {
  const ntpTone = time.ntpService === 'active' ? 'success' : time.ntpService === 'not-installed' ? 'danger' : 'warning';
  return (
    <Card>
      <CardHeader
        icon={<Clock className="h-4 w-4" />}
        title="System time"
        actions={<Badge tone={time.synchronized ? 'success' : 'warning'} dot>{time.synchronized ? 'Synchronized' : time.syncing ? 'Synchronizing…' : 'Not synchronized'}</Badge>}
      />
      <CardBody className="space-y-3">
        {!time.synchronized && (
          <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 p-2.5 text-xs text-muted">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            {time.message ?? 'The clock is not synchronised yet.'}
          </p>
        )}
        <KeyValue
          items={[
            { label: 'System time', value: time.synchronized ? new Date(time.systemTime).toLocaleString() : <span className="text-warning">Unknown until synchronised</span> },
            { label: 'Time zone', value: time.timezone },
            { label: 'NTP service', value: <Badge tone={ntpTone}>{time.ntpService}</Badge> },
            { label: 'Clock synchronized', value: time.synchronized ? 'Yes' : 'No' },
            { label: 'Last successful sync', value: time.lastSuccessfulSync && time.synchronized ? new Date(time.lastSuccessfulSync).toLocaleString() : time.lastSuccessfulSync ? 'Earlier this boot' : 'Not yet' },
            ...(time.chrony.installed ? [{ label: 'Chrony', value: `stratum ${time.chrony.stratum ?? '—'} · ${time.chrony.sources ?? 0} sources` }] : []),
          ]}
        />
      </CardBody>
    </Card>
  );
}

export function ServiceList({ services, compact }: { services: ServiceStatusDto[]; compact?: boolean }) {
  return (
    <ul className="divide-y divide-border">
      {services.map((s) => {
        const tone = SERVICE_TONE[s.state];
        return (
          <li key={s.name} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
            <StatusDot tone={tone} pulse={s.state === 'activating'} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{s.displayName}</p>
              <p className="mono truncate text-2xs text-subtle">{s.name}</p>
            </div>
            {!compact && s.since && <span className="hidden text-xs text-subtle sm:inline">since {formatRelative(s.since)}</span>}
            <Badge tone={tone}>{s.state}</Badge>
          </li>
        );
      })}
    </ul>
  );
}

function DashboardSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Card key={i} className="space-y-3 p-4">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-2 w-full" />
          </Card>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {Array.from({ length: 3 }, (_, i) => (
          <Card key={i} className="space-y-3 p-5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
          </Card>
        ))}
      </div>
    </div>
  );
}

export function DashboardPage() {
  const { data, isLoading, error, refetch, dataUpdatedAt } = useDashboard();

  if (isLoading) {
    return (
      <>
        <PageHeader title="Dashboard" description="Loading device status…" />
        <DashboardSkeleton />
      </>
    );
  }
  if (error || !data) {
    return (
      <>
        <PageHeader title="Dashboard" />
        <Card>
          <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
        </Card>
      </>
    );
  }

  const { info, services } = data;
  const failing = services.filter((s) => s.critical && s.state !== 'active');

  return (
    <>
      <PageHeader
        title={info.deviceName}
        description={`${info.model} · ${info.hostname}`}
        actions={
          <span className="flex items-center gap-2 text-xs text-subtle">
            <Activity className="h-3.5 w-3.5" /> Live · updated {formatRelative(new Date(dataUpdatedAt).toISOString())}
          </span>
        }
      />
      <div className="space-y-4">
        <ResourceCards data={data} />
        <ConnectivityCards data={data} />

        <div className="grid gap-3 sm:gap-4 lg:grid-cols-3">
          <TimeCard time={data.time} />
        </div>

        <div className="grid gap-3 sm:gap-4 lg:grid-cols-5">
          <Card className="lg:col-span-3">
            <CardHeader icon={<Server className="h-4 w-4" />} title="Device" />
            <CardBody>
              <div className="grid gap-x-8 sm:grid-cols-2">
                <KeyValue
                  items={[
                    { label: 'Device name', value: info.deviceName },
                    { label: 'Model', value: info.model },
                    { label: 'Operating system', value: info.os },
                    { label: 'Hostname', value: info.hostname, mono: true },
                  ]}
                />
                <KeyValue
                  className="mt-2.5 border-t border-border pt-2.5 sm:mt-0 sm:border-0 sm:pt-0"
                  items={[
                    { label: 'Uptime', value: formatDuration(info.uptimeSeconds) },
                    { label: 'Local IP', value: data.accessPoint.ipAddress, mono: true },
                    { label: 'External IP', value: data.wifi.ipAddress, mono: true },
                    { label: 'Architecture', value: info.architecture },
                  ]}
                />
              </div>
            </CardBody>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader
              icon={<Activity className="h-4 w-4" />}
              title="Services"
              actions={
                <Badge tone={failing.length ? 'danger' : 'success'}>{failing.length ? `${failing.length} issue${failing.length > 1 ? 's' : ''}` : 'All healthy'}</Badge>
              }
            />
            <CardBody>
              <ServiceList services={services} compact />
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
