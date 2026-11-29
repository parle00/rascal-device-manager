import type { ApBand, ApCapabilitiesDto, ApHealthDto, ConnectedClientDto, RadioCapabilitiesDto } from '@shared/types';
import { buildChannels } from '../../services/channelPolicy';
import { ipToInt, intToIp, channelToFrequency } from '@shared/network';
import type { ApConfig } from '../../models';
import { randomToken } from '../../utils/crypto';
import { nowIso } from '../../utils/time';
import type { ApBackup, ApRuntimeStatus, IAccessPointProvider, SetChannelOptions } from '../interfaces';
import { MOCK_CLIENTS, type MockEnvironment } from './MockEnvironment';

/** Simulates hostapd (ap0) + rascal-ap-setup/ready scripts + dnsmasq. Never touches the host. */
export class MockAccessPointProvider implements IAccessPointProvider {
  readonly interfaceName: string;

  constructor(
    readonly env: MockEnvironment,
    interfaceName: string,
    private readonly radioOptions: { dfsMaxCacSeconds: number; mode: 'shared' | 'dual' } = { dfsMaxCacSeconds: 120, mode: 'shared' },
  ) {
    this.interfaceName = interfaceName;
  }

  async getRadioCapabilities(): Promise<RadioCapabilitiesDto> {
    const r = this.env.radio;
    const base = { dfsOffload: r.dfsOffload, country: r.country, dfsMaxCacSeconds: this.radioOptions.dfsMaxCacSeconds };
    return {
      phy: 'phy0',
      country: r.country,
      dfsRegion: r.dfsRegion,
      dfsOffload: r.dfsOffload,
      channelSwitch: r.channelSwitch,
      maxConcurrentChannels: this.radioOptions.mode === 'dual' ? 2 : r.maxConcurrentChannels,
      mode: this.radioOptions.mode,
      dfsMaxCacSeconds: this.radioOptions.dfsMaxCacSeconds,
      channels: buildChannels(r.channels.map((c) => ({ ...c })), base),
      detectedAt: nowIso(),
      source: 'mock',
    };
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  capabilities(): ApCapabilitiesDto {
    return { canChangeSsid: true, canChangePassword: true, canChangeSecurity: true, canChangeChannel: true, canChangeNetwork: true };
  }

  async getConfig(): Promise<ApConfig> {
    return { ...this.env.ap.config };
  }

  async getStatus(): Promise<ApRuntimeStatus> {
    const ap = this.env.ap;
    const active = ap.state === 'active';
    return {
      state: active && (!ap.ipAssigned || !ap.dhcpActive) ? 'degraded' : ap.state,
      macAddress: 'dc:a6:32:4b:7e:92',
      channel: ap.runtimeChannel,
      band: ap.runtimeBand,
      frequencyMhz: channelToFrequency(ap.runtimeChannel, ap.runtimeBand),
      uptimeSeconds: active ? Math.floor((Date.now() - ap.startedAt) / 1000) : null,
      clientCount: active && ap.ipAssigned ? MOCK_CLIENTS.filter((c) => !c.stale).length : 0,
    };
  }

  async getHealth(): Promise<ApHealthDto> {
    const ap = this.env.ap;
    const serviceActive = ap.state === 'active' || ap.state === 'restarting';
    // Only AP-ENABLED counts: during a DFS CAC hostapd runs but must not transmit yet.
    const broadcasting = ap.state === 'active' && this.env.hostapdState === 'ENABLED';
    const cac = this.env.hostapdState === 'DFS';
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!serviceActive) issues.push('AP service is not active');
    if (cac) issues.push(`DFS channel availability check in progress on channel ${ap.runtimeChannel}`);
    else if (!broadcasting) issues.push(ap.state === 'error' && this.env.hostapdState === 'DISABLED' ? 'hostapd is disabled (radar detected / DFS failure)' : 'hostapd is not broadcasting');
    if (!ap.ipAssigned) issues.push(`${this.interfaceName} has no ${ap.config.ipAddress} address`);
    if (!ap.dhcpActive) issues.push('DHCP service is not active');
    if (broadcasting && ap.hostapdConfChannel !== ap.runtimeChannel) {
      warnings.push(`hostapd configuration says channel ${ap.hostapdConfChannel}, radio is on channel ${ap.runtimeChannel}`);
    }
    if (broadcasting && ap.hostapdChannel !== ap.runtimeChannel) {
      warnings.push(`hostapd reports channel ${ap.hostapdChannel} (stale until the next AP start), radio is on channel ${ap.runtimeChannel}`);
    }
    const healthy = issues.length === 0;
    const drift = broadcasting && ap.hostapdConfChannel !== ap.runtimeChannel;
    return {
      state: ap.state === 'restarting' || cac ? 'recovering' : !healthy ? 'unhealthy' : drift ? 'degraded' : 'healthy',
      healthy,
      serviceActive,
      broadcasting,
      ipAssigned: ap.ipAssigned,
      dhcpActive: ap.dhcpActive,
      hostapdChannel: broadcasting ? ap.hostapdChannel : null,
      radioChannel: broadcasting ? ap.runtimeChannel : null,
      configChannel: ap.hostapdConfChannel,
      issues,
      warnings,
      checkedAt: nowIso(),
    };
  }

  /** Guard drift sync: write the physical channel into hostapd-ap0.conf without restarting. */
  async syncChannelConfig(): Promise<boolean> {
    const ap = this.env.ap;
    if (ap.state !== 'active' || ap.hostapdConfChannel === ap.runtimeChannel) return false;
    this.env.log('rascal-network-guard', 'info', `hostapd-ap0.conf channel ${ap.hostapdConfChannel} → ${ap.runtimeChannel} (physical channel, no restart)`);
    ap.hostapdConfChannel = ap.runtimeChannel;
    this.env.mark(`ap:sync:${ap.runtimeChannel}`);
    return true;
  }

  async getClients(): Promise<ConnectedClientDto[]> {
    if (this.env.ap.state !== 'active' || !this.env.ap.ipAssigned) return [];
    const { config, startedAt } = this.env.ap;
    const base = ipToInt(config.dhcpStart) & ipToInt(config.subnetMask);
    const now = Date.now();
    return MOCK_CLIENTS.map((c) => {
      const joinedAt = startedAt + c.joinOffset * 1000;
      const associated = !c.stale && joinedAt <= now;
      return {
        macAddress: c.macAddress,
        ipAddress: intToIp((base + c.ipSuffix) >>> 0),
        hostname: c.hostname,
        connectedSeconds: associated ? Math.floor((now - joinedAt) / 1000) : null,
        lastSeenAt: associated ? new Date(now - Math.floor(Math.random() * 4000)).toISOString() : new Date(now - 47 * 60_000).toISOString(),
        signalDbm: associated && c.baseSignal !== null ? c.baseSignal + Math.round(Math.random() * 4 - 2) : null,
        rxBytes: associated ? Math.floor(((now - joinedAt) / 1000) * 1800) : null,
        txBytes: associated ? Math.floor(((now - joinedAt) / 1000) * 5200) : null,
        associated,
      };
    });
  }

  async backup(): Promise<ApBackup> {
    const backup: ApBackup = { id: randomToken(8), createdAt: nowIso() };
    this.env.saveSetting(`mock.ap.backup.${backup.id}`, this.env.ap.config);
    return backup;
  }

  async restore(backup: ApBackup): Promise<void> {
    const saved = this.env.loadSetting<ApConfig>(`mock.ap.backup.${backup.id}`);
    if (!saved) throw new Error(`Backup ${backup.id} not found`);
    this.env.ap.config = saved;
    this.env.persistApConfig();
    await this.env.restartAp('Restoring previous configuration', this.interfaceName);
    this.env.log('hostapd', 'warn', `${this.interfaceName}: configuration rolled back to backup ${backup.id}`);
  }

  async applyConfig(next: ApConfig, changedFields: string[]): Promise<void> {
    this.env.log('rascal-helper', 'info', `ap-update: changing ${changedFields.join(', ')} (simulated)`);
    // An explicit channel choice becomes the default channel used at boot without external Wi-Fi.
    this.env.ap.config = { ...next };
    this.env.persistApConfig();
    await this.env.restartAp('Applying new configuration', this.interfaceName);
  }

  async setChannel(channel: number, band: ApBand, options: SetChannelOptions): Promise<void> {
    const ap = this.env.ap;
    // Same channel and band already on the radio: nothing to do (no AP outage).
    if (ap.state === 'active' && ap.runtimeChannel === channel && ap.runtimeBand === band && ap.ipAssigned && ap.dhcpActive) {
      ap.hostapdConfChannel = channel;
      return;
    }
    if (options.override) {
      this.env.ap.channelOverride = { channel, band, expiresMono: this.env.clock.monoNow() + (options.ttlSeconds ?? 600) * 1000 };
    }
    this.env.mark(`ap:set-channel:${channel}`);
    await this.env.restartAp(`Moving to channel ${channel} (${band})`, this.interfaceName);
  }

  async clearChannelOverride(): Promise<void> {
    this.env.ap.channelOverride = null;
  }

  async ensureUp(): Promise<void> {
    const h = await this.getHealth();
    if (!h.healthy) {
      this.env.log('rascal-device-manager', 'warn', `Local access point unhealthy (${h.issues.join('; ')}); restarting to restore local access`);
      await this.env.restartAp('Restoring local access', this.interfaceName);
    }
  }
}
