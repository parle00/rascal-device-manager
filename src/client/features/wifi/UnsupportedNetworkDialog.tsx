import { Info, Radio } from 'lucide-react';
import type { WifiNetworkDto } from '@shared/types';
import { SECURITY_LABEL } from '@/lib/labels';
import { Alert, Badge, Button, Dialog, SignalIcon } from '@/components/ui';

/**
 * Shows WHY a network cannot be joined (hardware / regulatory / DFS reason from the device) and
 * offers supported networks of the same router instead. Nothing is forced.
 */
export function UnsupportedNetworkDialog({ network, all, onClose, onPick }: { network: WifiNetworkDto | null; all: WifiNetworkDto[]; onClose: () => void; onPick: (n: WifiNetworkDto) => void }) {
  if (!network) return null;
  const alternatives = network.alternatives.map((id) => all.find((n) => n.id === id)).filter((n): n is WifiNetworkDto => !!n);
  return (
    <Dialog
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <SignalIcon level={network.signalLevel} muted />
          {network.ssid || 'Hidden network'}
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge>{SECURITY_LABEL[network.security]}</Badge>
          <Badge>{network.band}</Badge>
          <Badge>Ch {network.channel}</Badge>
          <span className="mono text-2xs text-subtle">{network.frequencyMhz} MHz</span>
        </span>
      }
      footer={<Button variant="ghost" onClick={onClose}>Close</Button>}
    >
      <div className="space-y-4">
        <Alert tone="warning" title="This device cannot join this network">
          {network.unsupportedReason ?? 'The network is not supported by this device.'}
        </Alert>
        <p className="flex items-start gap-2 text-xs text-muted">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          The device runs its own access point and the external Wi-Fi on a single radio, so both must use the same channel. Regulatory and radar (DFS) protections are always respected and are never bypassed.
        </p>
        {alternatives.length > 0 ? (
          <div className="space-y-2">
            <p className="label">Supported networks of the same router</p>
            <ul className="divide-y divide-border rounded-lg border border-border">
              {alternatives.map((a) => (
                <li key={a.id} className="flex items-center gap-3 px-3 py-2.5">
                  <SignalIcon level={a.signalLevel} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{a.ssid}</p>
                    <p className="text-xs text-subtle">
                      {a.band} · ch {a.channel}
                      {a.dfs?.cacSeconds ? ` · DFS ~${a.dfs.cacSeconds} s radar check` : ''}
                    </p>
                  </div>
                  <Button size="sm" variant="primary" icon={<Radio className="h-3.5 w-3.5" />} onClick={() => onPick(a)}>
                    Connect
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-xs text-muted">No compatible network from the same router was found in the last scan. A 2.4 GHz or non-DFS 5 GHz network will work.</p>
        )}
      </div>
    </Dialog>
  );
}
