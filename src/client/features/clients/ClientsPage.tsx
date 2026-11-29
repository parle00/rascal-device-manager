import { Laptop, Users } from 'lucide-react';
import { useApClients, useApStatus } from '@/hooks/queries';
import { useNow } from '@/hooks/useNow';
import { errorMessage } from '@/lib/api';
import { formatBytes, formatDuration, formatRelative } from '@/lib/format';
import { signalLevelFromDbm } from '@shared/network';
import { Badge, Card, CardHeader, EmptyState, ErrorState, PageHeader, SignalIcon, SkeletonRows, Unavailable } from '@/components/ui';

export function ClientsPage() {
  const { data, isLoading, error, refetch } = useApClients();
  const ap = useApStatus();
  const now = useNow(5000);
  const associated = data?.filter((c) => c.associated) ?? [];
  const sorted = [...(data ?? [])].sort((a, b) => Number(b.associated) - Number(a.associated) || (a.ipAddress ?? '').localeCompare(b.ipAddress ?? '', undefined, { numeric: true }));

  return (
    <>
      <PageHeader title="Connected Devices" description={ap.data ? `Clients of “${ap.data.ssid}” (${ap.data.interface}). Values the hardware does not report are shown as —.` : undefined} />
      <Card>
        <CardHeader
          icon={<Users className="h-4 w-4" />}
          title={`${associated.length} connected`}
          description={data && data.length > associated.length ? `${data.length - associated.length} with a DHCP lease but not currently associated` : undefined}
        />
        {isLoading ? (
          <div className="p-5">
            <SkeletonRows rows={4} />
          </div>
        ) : error ? (
          <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
        ) : !sorted.length ? (
          <EmptyState icon={<Laptop className="h-5 w-5" />} title="No devices connected" description="Devices that join the local Wi-Fi network will appear here." />
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left">
                    {['Device', 'IP address', 'MAC address', 'Connected for', 'Last seen', 'Signal', 'Traffic (rx / tx)'].map((h) => (
                      <th key={h} className="label px-5 py-2.5 font-medium">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {sorted.map((c) => (
                    <tr key={c.macAddress} className={c.associated ? '' : 'opacity-60'}>
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-2">
                          <span className="truncate">{c.hostname ?? <span className="italic text-muted">Unknown hostname</span>}</span>
                          {!c.associated && <Badge>Lease only</Badge>}
                        </div>
                      </td>
                      <td className="mono px-5 py-3">{c.ipAddress ?? <Unavailable />}</td>
                      <td className="mono px-5 py-3 text-muted">{c.macAddress}</td>
                      <td className="px-5 py-3">{c.connectedSeconds !== null ? formatDuration(c.connectedSeconds) : <Unavailable />}</td>
                      <td className="px-5 py-3 text-muted">{c.lastSeenAt ? formatRelative(c.lastSeenAt, now) : <Unavailable />}</td>
                      <td className="px-5 py-3">
                        {c.signalDbm !== null ? (
                          <span className="flex items-center gap-2">
                            <SignalIcon level={signalLevelFromDbm(c.signalDbm)} />
                            <span className="tabular-nums text-muted">{c.signalDbm} dBm</span>
                          </span>
                        ) : (
                          <Unavailable label="Not reported by hardware" />
                        )}
                      </td>
                      <td className="px-5 py-3 tabular-nums text-muted">{c.rxBytes !== null && c.txBytes !== null ? `${formatBytes(c.rxBytes)} / ${formatBytes(c.txBytes)}` : <Unavailable />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {/* Mobile cards */}
            <ul className="divide-y divide-border md:hidden">
              {sorted.map((c) => (
                <li key={c.macAddress} className={`px-4 py-3 ${c.associated ? '' : 'opacity-60'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{c.hostname ?? <span className="italic text-muted">Unknown hostname</span>}</span>
                    {c.signalDbm !== null ? <SignalIcon level={signalLevelFromDbm(c.signalDbm)} /> : !c.associated ? <Badge>Lease only</Badge> : null}
                  </div>
                  <p className="mono mt-1 text-xs text-muted">{c.ipAddress ?? '—'} · {c.macAddress}</p>
                  <p className="mt-0.5 text-xs text-subtle">
                    {c.connectedSeconds !== null ? `Connected ${formatDuration(c.connectedSeconds)}` : 'Not associated'} · seen {formatRelative(c.lastSeenAt, now)}
                  </p>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </>
  );
}
