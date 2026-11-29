import { useState } from 'react';
import { ChevronDown, ChevronUp, Cpu } from 'lucide-react';
import { useRadioCapabilities } from '@/hooks/queries';
import { errorMessage } from '@/lib/api';
import { Badge, Card, CardBody, CardHeader, ErrorState, KeyValue, SkeletonRows } from '@/components/ui';

/** Hardware + regulatory capabilities as detected on the device (iw phy / iw reg). */
export function RadioCapabilitiesCard() {
  const { data, isLoading, error, refetch } = useRadioCapabilities();
  const [open, setOpen] = useState(false);
  return (
    <Card className="mt-4">
      <CardHeader
        icon={<Cpu className="h-4 w-4" />}
        title="Radio capabilities"
        description="Detected from the Wi-Fi hardware and regulatory domain. Decides which channels the access point may follow."
        actions={data && <Badge tone={data.source === 'fallback' ? 'warning' : 'neutral'}>{data.source === 'iw' ? 'from iw' : data.source}</Badge>}
      />
      <CardBody>
        {isLoading ? (
          <SkeletonRows rows={3} />
        ) : error || !data ? (
          <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
        ) : (
          <div className="space-y-4">
            <div className="grid gap-x-8 sm:grid-cols-2">
              <KeyValue
                items={[
                  { label: 'Regulatory domain', value: data.country ? `${data.country}${data.dfsRegion ? ` · ${data.dfsRegion}` : ''}` : null },
                  { label: 'Radio mode', value: data.mode === 'shared' ? 'Single radio (AP follows Wi-Fi channel)' : 'Independent radios' },
                  { label: 'Concurrent channels', value: data.maxConcurrentChannels },
                ]}
              />
              <KeyValue
                className="mt-2.5 border-t border-border pt-2.5 sm:mt-0 sm:border-0 sm:pt-0"
                items={[
                  { label: 'DFS radar detection (offload)', value: <Badge tone={data.dfsOffload ? 'success' : 'neutral'}>{data.dfsOffload ? 'Supported' : 'Not available'}</Badge> },
                  { label: 'Channel switch (CSA)', value: data.channelSwitch ? 'Advertised (not enabled by default)' : 'Not advertised' },
                  { label: 'Max DFS check (CAC)', value: `${data.dfsMaxCacSeconds} s` },
                ]}
              />
            </div>
            <button onClick={() => setOpen((v) => !v)} className="flex items-center gap-1.5 text-xs text-muted hover:text-fg">
              {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />} 5 GHz channel details
            </button>
            {open && (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-left text-subtle">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">Ch</th>
                      <th className="py-1.5 pr-3 font-medium">MHz</th>
                      <th className="py-1.5 pr-3 font-medium">Flags</th>
                      <th className="py-1.5 pr-3 font-medium">Access point</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.channels
                      .filter((c) => c.band === '5GHz')
                      .map((c) => (
                        <tr key={c.frequencyMhz}>
                          <td className="py-1.5 pr-3 tabular-nums">{c.channel}</td>
                          <td className="py-1.5 pr-3 tabular-nums text-muted">{c.frequencyMhz}</td>
                          <td className="py-1.5 pr-3 text-muted">
                            {[c.disabled && 'disabled', c.radar && `DFS${c.dfsState ? ` (${c.dfsState})` : ''}${c.cacMs ? ` · CAC ${Math.round(c.cacMs / 1000)} s` : ''}`, c.noIr && !c.radar && 'No-IR']
                              .filter(Boolean)
                              .join(', ') || '—'}
                          </td>
                          <td className="py-1.5 pr-3">{c.apAllowed ? <Badge tone="success">allowed</Badge> : <span className="text-muted" title={c.apReason ?? undefined}>{c.apReason ?? 'not allowed'}</span>}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
