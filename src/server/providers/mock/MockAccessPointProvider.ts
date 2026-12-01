import type { ApBand, ApCapabilitiesDto, ApHealthDto, ConnectedClientDto, RadioCapabilitiesDto } from '@shared/types';
import { buildChannels, classifyAlpha2 } from '../../services/channelPolicy';
import { ipToInt, intToIp, channelToFrequency } from '@shared/network';
import type { ApConfig } from '../../models';
import { randomToken } from '../../utils/crypto';
import { nowIso } from '../../utils/time';
import { ApStartFailure, apStartFailureText, type ApBackup, type ApRuntimeStatus, type IAccessPointProvider, type SetChannelOptions } from '../interfaces';
import { MOCK_CLIENTS, apAddressing, type MockEnvironment } from './MockEnvironment';

/** Simulates hostapd (ap0) + rascal-ap-setup/ready scripts + dnsmasq. Never touches the host. */
export class MockAccessPointProvider implements IAccessPointProvider {
  readonly interfaceName: string;

  constructor(
    readonly env: MockEnvironment,
    interfaceName: string,
    private readonly radioOptions: { dfsMaxCacSeconds: number; mode: 'shared' | 'dual'; dfsExperimental?: boolean } = { dfsMaxCacSeconds: 120, mode: 'shared' },
  ) {
    this.interfaceName = interfaceName;
  }

  async getRadioCapabilities(): Promise<RadioCapabilitiesDto> {
    const r = this.env.radio;
    const reg = this.env.currentReg();
    const quarantine = [...this.env.quarantine.entries()]
      .map(([channel, q]) => ({ channel, reason: q.reason, remainingSeconds: Math.ceil(this.env.quarantineRemaining(channel) / 1000), count: q.count }))
      .filter((q) => q.remainingSeconds > 0);
    const regulatory = {
      global: { alpha2: reg.global, dfsRegion: reg.globalDfs, kind: classifyAlpha2(reg.global) },
      phy: { alpha2: reg.phy, dfsRegion: reg.phyDfs, kind: classifyAlpha2(reg.phy), selfManaged: false },
      configuredCountry: this.env.configuredCountry,
      matchesConfigured: reg.global === this.env.configuredCountry,
      countryIeSuspected: reg.byCountryIe,
      note: reg.byCountryIe
        ? `The kernel uses ${reg.global}, announced by the upstream router (country IE), instead of the configured ${this.env.configuredCountry}. This is regulatory behaviour and is not overridden.`
        : null,
      history: this.env.regHistory,
    };
    const dfsExperimental = !!this.radioOptions.dfsExperimental && this.env.options.allowDfs;
    const base = { dfsOffload: r.dfsOffload, country: reg.global, dfsMaxCacSeconds: this.radioOptions.dfsMaxCacSeconds, dfsExperimental, regulatory, quarantine };
    const last = this.env.lastApStart;
    return {
      phy: 'phy0',
      country: reg.global,
      dfsRegion: reg.globalDfs,
      dfsOffload: r.dfsOffload,
      dfsOffloadVerified: this.env.dfsVerified,
      dfsExperimental,
      regulatory,
      quarantine,
      lastApStart: last
        ? {
            channel: last.channel,
            band: last.band,
            result: last.result,
            phase: last.phase,
            failure: last.failure,
            phases: last.phases,
            diagnostic: last.diagnostic,
            fallbackFrom: last.fallbackFrom,
            ageSeconds: Math.round((this.env.clock.monoNow() - last.atMono) / 1000),
          }
        : null,
      channelSwitch: r.channelSwitch,
      maxConcurrentChannels: this.radioOptions.mode === 'dual' ? 2 : r.maxConcurrentChannels,
      mode: this.radioOptions.mode,
      dfsMaxCacSeconds: this.radioOptions.dfsMaxCacSeconds,
      channels: buildChannels(this.env.effectiveChannels().map((c) => ({ ...c })), base),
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
    this.env.checkRegulatoryWithdrawal(this.interfaceName);
    const ap = this.env.ap;
    const serviceActive = ap.state === 'active' || ap.state === 'restarting';
    // Only AP-ENABLED counts: during a DFS CAC hostapd runs but must not transmit yet.
    const broadcasting = ap.state === 'active' && this.env.hostapdState === 'ENABLED';
    const cac = this.env.hostapdState === 'DFS';
    const countryUpdate = this.env.hostapdState === 'COUNTRY_UPDATE';
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!serviceActive) issues.push('AP service is not active');
    if (cac) issues.push(`DFS channel availability check in progress on channel ${ap.runtimeChannel}`);
    else if (countryUpdate) issues.push('hostapd is waiting for the regulatory domain (COUNTRY_UPDATE); not broadcasting yet');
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
      state: ap.state === 'restarting' || cac || countryUpdate ? 'recovering' : !healthy ? 'unhealthy' : drift ? 'degraded' : 'healthy',
      healthy,
      serviceActive,
      broadcasting,
      ipAssigned: ap.ipAssigned,
      dhcpActive: ap.dhcpActive,
      hostapdChannel: broadcasting ? ap.hostapdChannel : null,
      radioChannel: broadcasting ? ap.runtimeChannel : null,
      configChannel: ap.hostapdConfChannel,
      hostapdState: this.env.hostapdState,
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
    // A backup from before an AP network migration must never bring the old subnet back: its
    // addressing is ignored (rascal_rollback / ap-restore do the same with dnsmasq backups).
    if (!this.env.addressingIsCurrent(saved)) {
      this.env.log('rascal-helper', 'warn', `ap-restore ${backup.id}: backup uses ${saved.ipAddress}, outside the current AP network ${this.env.apCidr}; addressing kept`);
      this.env.ap.config = { ...saved, ...apAddressing(this.env.ap.config) };
    } else {
      this.env.ap.config = saved;
    }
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
    this.env.checkRegulatoryWithdrawal(this.interfaceName);
    // Same channel and band already on the radio: nothing to do (no AP outage).
    if (ap.state === 'active' && this.env.hostapdState === 'ENABLED' && ap.runtimeChannel === channel && ap.runtimeBand === band && ap.ipAssigned && ap.dhcpActive) {
      ap.hostapdConfChannel = channel;
      return;
    }
    // The helper re-validates against the CURRENT regulatory/quarantine state (rascal_ap_channel_allowed).
    const allowed = this.env.apChannelAllowed(channel, band);
    if (!allowed.ok) throw new ApStartFailure(`${apStartFailureText('not_allowed', channel)} (${allowed.reason})`, 'not_allowed');
    if (options.override) {
      this.env.ap.channelOverride = { channel, band, expiresMono: this.env.clock.monoNow() + (options.ttlSeconds ?? 600) * 1000 };
    }
    this.env.mark(`ap:set-channel:${channel}`);
    await this.env.restartAp(`Moving to channel ${channel} (${band})`, this.interfaceName);
    const last = this.env.lastApStart;
    if (ap.runtimeChannel !== channel || ap.runtimeBand !== band || this.env.hostapdState !== 'ENABLED') {
      // Like the helper: report the phase that failed and where the AP ended up.
      const failed = this.findFailedStart(channel);
      const failure = failed ?? (this.env.hostapdState === 'ENABLED' ? 'wrong_channel' : (last?.failure ?? 'error'));
      const fallback = this.env.hostapdState === 'ENABLED' ? ap.runtimeChannel : null;
      throw new ApStartFailure(
        `${apStartFailureText(failure, channel)}${fallback !== null ? ` The access point returned to channel ${fallback}.` : ''}`,
        failure,
        { phase: failed ? 'COUNTRY_UPDATE' : (last?.phase ?? null), diagnostic: this.env.diagnostics[0]?.name ?? null, fallbackChannel: fallback },
      );
    }
  }

  /** The failure code of the most recent failed start on this channel (from the simulated journal). */
  private findFailedStart(channel: number): string | null {
    const ev = [...this.env.timeline].reverse().find((e) => e.startsWith(`ap:start-failed:${channel}:`));
    return ev ? ev.split(':')[3]! : null;
  }

  async clearChannelOverride(): Promise<void> {
    this.env.ap.channelOverride = null;
  }

  async clearDfsQuarantine(channel: number | 'all'): Promise<void> {
    if (channel === 'all') this.env.quarantine.clear();
    else this.env.quarantine.delete(channel);
    if (channel === 'all') this.env.startFailures.clear();
    else this.env.startFailures.delete(channel);
    this.env.log('rascal-helper', 'info', `dfs-quarantine-clear ${channel}`);
  }

  async listDiagnostics(): Promise<{ name: string; sizeBytes: number | null }[]> {
    return this.env.diagnostics.map((d) => ({ name: d.name, sizeBytes: d.text.length }));
  }

  async readDiagnostic(name: string): Promise<string> {
    const d = this.env.diagnostics.find((x) => x.name === name);
    if (!d) throw new Error('Diagnostic bundle not found');
    return d.text;
  }

  async collectDiagnostics(tag: string): Promise<string | null> {
    const last = this.env.lastApStart;
    const name = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${tag}.txt`;
    this.env.diagnostics = [{ name, text: `# Rascal diagnostic bundle (simulated) — ${tag}\nlast AP start: ${JSON.stringify(last)}` }, ...this.env.diagnostics].slice(0, 20);
    return name;
  }

  async ensureUp(): Promise<void> {
    const h = await this.getHealth();
    if (!h.healthy) {
      this.env.log('rascal-device-manager', 'warn', `Local access point unhealthy (${h.issues.join('; ')}); restarting to restore local access`);
      await this.env.restartAp('Restoring local access', this.interfaceName);
    }
  }
}
