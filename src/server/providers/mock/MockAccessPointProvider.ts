import type { ApBand, ApCapabilitiesDto, ConnectedClientDto } from '@shared/types';
import { ipToInt, intToIp } from '@shared/network';
import type { ApConfig } from '../../models';
import { randomToken } from '../../utils/crypto';
import { nowIso } from '../../utils/time';
import type { ApBackup, ApRuntimeStatus, IAccessPointProvider } from '../interfaces';
import { MOCK_CLIENTS, type MockEnvironment } from './MockEnvironment';

/** Simulates hostapd (ap0) + dnsmasq. Configuration changes are persisted in SQLite only. */
export class MockAccessPointProvider implements IAccessPointProvider {
  readonly interfaceName: string;

  constructor(
    private readonly env: MockEnvironment,
    interfaceName: string,
  ) {
    this.interfaceName = interfaceName;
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
    const active = this.env.ap.state === 'active';
    return {
      state: this.env.ap.state,
      macAddress: 'dc:a6:32:4b:7e:92',
      channel: this.env.ap.runtimeChannel,
      frequencyMhz: this.env.apFrequency(),
      uptimeSeconds: active ? Math.floor((Date.now() - this.env.ap.startedAt) / 1000) : null,
      clientCount: active ? MOCK_CLIENTS.filter((c) => !c.stale).length : 0,
    };
  }

  async getClients(): Promise<ConnectedClientDto[]> {
    if (this.env.ap.state !== 'active') return [];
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
    await this.restart('Restoring previous configuration');
    this.env.ap.config = saved;
    this.env.ap.runtimeChannel = saved.channel;
    this.env.persistApConfig();
    this.env.log('hostapd', 'warn', `${this.interfaceName}: configuration rolled back to backup ${backup.id}`);
  }

  async applyConfig(next: ApConfig, changedFields: string[]): Promise<void> {
    this.env.log('rascal-helper', 'info', `ap-update: changing ${changedFields.join(', ')} (simulated)`);
    await this.restart('Applying new configuration');
    this.env.ap.config = { ...next };
    this.env.ap.runtimeChannel = next.channel;
    this.env.persistApConfig();
  }

  async setChannel(channel: number, band: ApBand): Promise<void> {
    if (this.env.ap.runtimeChannel === channel && this.env.ap.config.band === band) return;
    await this.restart(`Moving to channel ${channel} to follow the station interface`);
    this.env.ap.config = { ...this.env.ap.config, channel, band };
    this.env.ap.runtimeChannel = channel;
    this.env.persistApConfig();
  }

  async ensureUp(): Promise<void> {
    if (this.env.ap.state !== 'active') {
      this.env.log('rascal-device-manager', 'warn', 'Local access point was down; restarting it to restore local access');
      await this.restart('Restoring local access');
    }
  }

  private async restart(reason: string): Promise<void> {
    this.env.log('hostapd', 'info', `${this.interfaceName}: ${reason}`);
    this.env.log('hostapd', 'info', `${this.interfaceName}: AP-DISABLED`);
    this.env.ap.state = 'restarting';
    await this.env.delay(1800);
    this.env.ap.state = 'active';
    this.env.ap.startedAt = Date.now();
    this.env.log('hostapd', 'info', `${this.interfaceName}: AP-ENABLED`);
  }
}
