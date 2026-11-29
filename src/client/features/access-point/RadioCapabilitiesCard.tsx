import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Cpu, FileText, FlaskConical } from 'lucide-react';
import type { ApStartStatusDto, RadioCapabilitiesDto } from '@shared/types';
import { fetchDiagnostic, useClearDfsQuarantine, useDiagnostics, useRadioCapabilities } from '@/hooks/queries';
import { errorMessage } from '@/lib/api';
import { Alert, Badge, Button, Card, CardBody, CardHeader, ErrorState, KeyValue, SkeletonRows, useToast } from '@/components/ui';

const KIND_TEXT: Record<string, string> = { country: 'country', world: 'world (00)', intersected: 'intersected (98)', driver: 'driver-built (99)', unknown: 'unknown' };

function regulatoryText(d: RadioCapabilitiesDto): string {
  const g = d.regulatory.global;
  const p = d.regulatory.phy;
  const parts = [g ? `global ${g.alpha2}${g.dfsRegion ? ` · ${g.dfsRegion}` : ''} (${KIND_TEXT[g.kind]})` : 'global unknown'];
  if (p) parts.push(`radio ${p.alpha2}${p.dfsRegion ? ` · ${p.dfsRegion}` : ''} (${KIND_TEXT[p.kind]})`);
  return parts.join(' — ');
}

const FAILURE_TEXT: Record<string, string> = {
  country_update_timeout: 'stuck in COUNTRY_UPDATE',
  cac_timeout: 'radar check (CAC) did not finish',
  dfs_failed: 'DFS check failed',
  radar: 'radar detected',
  no_ir: 'No-IR',
  service_failed: 'service failed',
  enable_timeout: 'AP-ENABLED not reached',
  address_failed: 'AP address not assigned',
};

function ApStartLine({ s }: { s: ApStartStatusDto }) {
  return (
    <div className="text-xs text-muted">
      Channel {s.channel ?? '?'}:{' '}
      <span className={s.result === 'failed' ? 'text-danger' : s.result === 'enabled' ? 'text-success' : 'text-warning'}>
        {s.result === 'enabled' ? 'AP-ENABLED' : s.result === 'failed' ? `failed — ${FAILURE_TEXT[s.failure ?? ''] ?? s.failure ?? 'unknown'}` : `starting (${s.phase ?? '…'})`}
      </span>
      {s.phases.length > 0 && <span> · hostapd: {s.phases.map((p) => `${p.state} @${p.atSeconds}s`).join(' → ')}</span>}
      {s.fallbackFrom !== null && <span> · fell back from channel {s.fallbackFrom}</span>}
      {s.ageSeconds !== null && <span> · {Math.round(s.ageSeconds / 60)} min ago</span>}
    </div>
  );
}

function Diagnostics() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<{ name: string; text: string } | null>(null);
  const { data, isLoading, error } = useDiagnostics(open);
  const toast = useToast();
  return (
    <div>
      <button onClick={() => setOpen((v) => !v)} className="flex items-center gap-1.5 text-xs text-muted hover:text-fg">
        {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />} Diagnostic bundles (failed access point starts)
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {isLoading ? (
            <SkeletonRows rows={2} />
          ) : error ? (
            <p className="text-xs text-danger">{errorMessage(error)}</p>
          ) : !data?.length ? (
            <p className="text-xs text-muted">No diagnostic bundles yet.</p>
          ) : (
            <ul className="space-y-1">
              {data.map((d) => (
                <li key={d.name} className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-mono text-muted">{d.name}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<FileText className="h-3.5 w-3.5" />}
                    onClick={() =>
                      fetchDiagnostic(d.name)
                        .then(setText)
                        .catch((e: unknown) => toast.error('Could not read the bundle', errorMessage(e)))
                    }
                  >
                    View
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {text && (
            <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-bg p-2 text-[11px] leading-snug text-muted">
              {`# ${text.name}\n${text.text}`}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Hardware + regulatory capabilities as detected on the device (iw phy channels / iw reg). */
export function RadioCapabilitiesCard() {
  const { data, isLoading, error, refetch } = useRadioCapabilities();
  const clear = useClearDfsQuarantine();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <Card className="mt-4">
      <CardHeader
        icon={<Cpu className="h-4 w-4" />}
        title="Radio capabilities"
        description="Detected from the Wi-Fi hardware and the kernel's regulatory domain. Decides which channels the access point may follow."
        actions={data && <Badge tone={data.source === 'fallback' ? 'warning' : 'neutral'}>{data.source === 'iw' ? 'from iw' : data.source}</Badge>}
      />
      <CardBody>
        {isLoading ? (
          <SkeletonRows rows={3} />
        ) : error || !data ? (
          <ErrorState message={errorMessage(error)} onRetry={() => void refetch()} />
        ) : (
          <div className="space-y-4">
            {data.regulatory.note && (
              <Alert tone="warning" title="Regulatory domain differs from the configuration">
                {data.regulatory.note}
              </Alert>
            )}
            <div className="grid gap-x-8 sm:grid-cols-2">
              <KeyValue
                items={[
                  { label: 'Regulatory domain', value: regulatoryText(data) },
                  { label: 'Configured country', value: data.regulatory.configuredCountry ?? '—' },
                  { label: 'Radio mode', value: data.mode === 'shared' ? 'Single radio (AP follows Wi-Fi channel)' : 'Independent radios' },
                  { label: 'Concurrent channels', value: data.maxConcurrentChannels },
                ]}
              />
              <KeyValue
                className="mt-2.5 border-t border-border pt-2.5 sm:mt-0 sm:border-0 sm:pt-0"
                items={[
                  {
                    label: 'DFS for the access point',
                    value: data.dfsExperimental ? (
                      <Badge tone="warning">
                        <FlaskConical className="mr-1 inline h-3 w-3" />
                        Experimental — enabled
                      </Badge>
                    ) : (
                      <Badge tone="neutral">Off (experimental, not verified)</Badge>
                    ),
                  },
                  {
                    label: 'DFS offload (radar detection)',
                    value: data.dfsOffload ? (data.dfsOffloadVerified ? `Advertised · verified on channel ${data.dfsOffloadVerified.channel}` : 'Advertised by the driver · NOT verified') : 'Not available',
                  },
                  { label: 'Channel switch (CSA)', value: data.channelSwitch ? 'Advertised (not enabled by default)' : 'Not advertised' },
                  { label: 'Max DFS check (CAC)', value: `${data.dfsMaxCacSeconds} s` },
                ]}
              />
            </div>

            {data.lastApStart && (
              <div>
                <p className="mb-1 text-xs font-medium text-fg">Last access point start</p>
                <ApStartLine s={data.lastApStart} />
              </div>
            )}

            {data.quarantine.length > 0 && (
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                <p className="mb-2 flex items-center gap-2 text-xs font-medium text-warning">
                  <AlertTriangle className="h-3.5 w-3.5" /> DFS channels in quarantine
                </p>
                <ul className="space-y-1.5">
                  {data.quarantine.map((q) => (
                    <li key={q.channel} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span>
                        Channel {q.channel}: {FAILURE_TEXT[q.reason] ?? q.reason.replace(/_/g, ' ')} · {Math.ceil(q.remainingSeconds / 60)} min left · failure #{q.count}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={clear.isPending}
                        onClick={() =>
                          clear.mutate(q.channel, {
                            onSuccess: () => toast.success(`Quarantine of channel ${q.channel} lifted`, 'The channel may be tried again (DFS stays experimental).'),
                            onError: (e) => toast.error('Could not lift the quarantine', errorMessage(e)),
                          })
                        }
                      >
                        Lift
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {data.regulatory.history.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-fg">Regulatory changes</p>
                <ul className="space-y-0.5 text-xs text-muted">
                  {data.regulatory.history
                    .slice(-5)
                    .reverse()
                    .map((h) => (
                      <li key={h.at}>
                        {new Date(h.at).toLocaleTimeString()} · {h.from ?? '?'} → {h.to ?? '?'}
                        {h.cause ? ` (${h.cause})` : ''}
                      </li>
                    ))}
                </ul>
              </div>
            )}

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
            <Diagnostics />
          </div>
        )}
      </CardBody>
    </Card>
  );
}
