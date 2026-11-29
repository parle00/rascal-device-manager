import fs from 'node:fs/promises';
import type { ApBand, ApCapabilitiesDto, ApHealthDto, ApSecurity, ConnectedClientDto, RadioCapabilitiesDto } from '@shared/types';
import { buildChannels } from '../../services/channelPolicy';
import { channelToFrequency, prefixToMask } from '@shared/network';
import type { AppConfig } from '../../config/env';
import type { ApConfig } from '../../models';
import type { CommandResult, ICommandRunner } from '../../utils/commandRunner';
import { Coalescer } from '../../utils/coalesce';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import type { ApBackup, ApRuntimeStatus, IAccessPointProvider, SetChannelOptions } from '../interfaces';

/** Written by rascal-network-guard (root, world-readable). */
const GUARD_STATE_FILE = '/run/rascal-helper/guard.state';
import { hostapdSsid, parseConfigFile, parseDhcpRange, parseDnsmasqLeases, parseIpAddrJson, parseIwInfo, parseIwPhy, parseIwReg, parseIwStationDump, parseKeyValue, parseWiphy } from './parsers';

function securityFromHostapd(conf: Record<string, string>): ApSecurity {
  const wpa = conf.wpa ?? '0';
  const mgmt = conf.wpa_key_mgmt ?? '';
  if (wpa === '0' || !mgmt) return 'open';
  if (mgmt.includes('SAE') && mgmt.includes('WPA-PSK')) return 'wpa2-wpa3';
  if (mgmt.includes('SAE')) return 'wpa3-sae';
  return 'wpa2-psk';
}

/**
 * ap0 management (hostapd + dnsmasq) for the existing rascal-ap / rascal-dhcp services.
 *
 * The helper only edits the *managed* copies under /etc/rascal-device-manager/ — never the
 * original hostapd/dnsmasq/Netplan files. Pointing rascal-ap.service at the managed copy is
 * a manual, documented step (deploy/network-integration.md).
 *
 * IP/subnet changes require Netplan edits and are therefore reported as unsupported.
 */
export class LinuxAccessPointProvider implements IAccessPointProvider {
  readonly interfaceName: string;
  private managedConfigAvailable = false;
  private radioCache: { at: number; value: RadioCapabilitiesDto } | null = null;
  readonly reads = new Coalescer();
  private directHostapd: boolean | null = null;

  /** hostapd_cli status, directly via the control socket when permitted, else via the helper. Coalesced. */
  private apStatus(): Promise<CommandResult> {
    return this.reads.run('ap-status', 900, async () => {
      if (this.config.linux.directStatusReads && this.directHostapd !== false) {
        const r = await this.runner.run('/usr/sbin/hostapd_cli', ['-p', this.config.linux.hostapdCtrl, '-i', this.interfaceName, 'status'], { check: false, timeoutMs: 5000 }).catch(() => null);
        if (r && r.exitCode === 0 && /^state=/m.test(r.stdout)) {
          this.directHostapd = true;
          return r;
        }
        if (this.directHostapd === null) this.logger.info('hostapd control socket not accessible to the service user; status reads use the helper');
        this.directHostapd = false;
      }
      return this.runner.helper('ap-status', [], { check: false });
    });
  }

  constructor(
    private readonly runner: ICommandRunner,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.interfaceName = config.network.apInterface;
  }

  private assertWritable(): void {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    if (!this.managedConfigAvailable) {
      throw Errors.notSupported(`Managed hostapd config ${this.config.linux.hostapdConfig} not found. See deploy/network-integration.md.`);
    }
  }

  async initialize(): Promise<void> {
    try {
      await fs.access(this.config.linux.hostapdConfig);
      this.managedConfigAvailable = true;
    } catch {
      this.logger.warn('Managed hostapd configuration not readable; AP settings are read-only', { path: this.config.linux.hostapdConfig });
    }
  }

  async dispose(): Promise<void> {}

  /**
   * Dynamic radio capabilities: `iw dev <if> info` → wiphy → `iw phy <phy> info` (channels,
   * disabled / No-IR / radar flags, DFS state, CAC time, DFS_OFFLOAD, channel_switch, interface
   * combinations) and `iw reg get` (country / DFS region). All read-only, no root needed.
   */
  async getRadioCapabilities(fresh = false): Promise<RadioCapabilitiesDto> {
    const now = performance.now();
    if (!fresh && this.radioCache && now - this.radioCache.at < 60_000) return this.radioCache.value;
    const n = this.config.network;
    const devInfo = await this.runner.run('/usr/sbin/iw', ['dev', n.wifiInterface, 'info'], { check: false });
    const phy = parseWiphy(devInfo.stdout) ?? parseWiphy((await this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'info'], { check: false })).stdout);
    const [phyOut, regOut] = await Promise.all([
      phy ? this.runner.run('/usr/sbin/iw', ['phy', phy, 'info'], { check: false }) : this.runner.run('/usr/sbin/iw', ['list'], { check: false }),
      this.runner.run('/usr/sbin/iw', ['reg', 'get'], { check: false }),
    ]);
    const info = parseIwPhy(phyOut.stdout);
    const reg = parseIwReg(regOut.stdout);
    const base = { dfsOffload: info.dfsOffload, country: reg.country, dfsMaxCacSeconds: n.dfsMaxCacSeconds };
    const value: RadioCapabilitiesDto = {
      phy: phy ?? info.phy,
      country: reg.country,
      dfsRegion: reg.dfsRegion,
      dfsOffload: info.dfsOffload,
      channelSwitch: info.channelSwitch,
      maxConcurrentChannels: n.radioMode === 'dual' ? Math.max(2, info.maxConcurrentChannels) : info.maxConcurrentChannels,
      mode: n.radioMode,
      dfsMaxCacSeconds: n.dfsMaxCacSeconds,
      channels: buildChannels(info.channels, base),
      detectedAt: nowIso(),
      source: info.channels.length ? 'iw' : 'fallback',
    };
    if (!info.channels.length) this.logger.warn('Could not read radio capabilities from iw; DFS channels will be treated as unsupported');
    this.radioCache = { at: now, value };
    return value;
  }

  capabilities(): ApCapabilitiesDto {
    const writable = this.config.linux.allowSystemChanges && this.managedConfigAvailable;
    return { canChangeSsid: writable, canChangePassword: writable, canChangeSecurity: writable, canChangeChannel: writable, canChangeNetwork: false };
  }

  async getConfig(): Promise<ApConfig> {
    const hostapd = parseConfigFile(await fs.readFile(this.config.linux.hostapdConfig, 'utf8').catch(() => ''));
    const dnsmasq = parseConfigFile(await fs.readFile(this.config.linux.dnsmasqConfig, 'utf8').catch(() => ''));
    const addr = parseIpAddrJson((await this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false })).stdout);
    const range = parseDhcpRange(dnsmasq['dhcp-range']);
    const channel = Number(hostapd.channel ?? 6);
    const band: ApBand = hostapd.hw_mode === 'a' ? '5GHz' : '2.4GHz';
    return {
      ssid: hostapdSsid(hostapd),
      security: securityFromHostapd(hostapd),
      // The passphrase is never read back into the app; backups are made by the helper.
      passphrase: null,
      ipAddress: addr.ipv4 ?? this.config.network.apAddress,
      subnetMask: range?.mask ?? prefixToMask(addr.prefixLength ?? this.config.network.apPrefixLength),
      dhcpStart: range?.start ?? '192.168.1.10',
      dhcpEnd: range?.end ?? '192.168.1.200',
      channel,
      band,
      countryCode: hostapd.country_code ?? '00',
    };
  }

  async getStatus(): Promise<ApRuntimeStatus> {
    const [health, status, addr, conf] = await Promise.all([
      this.getHealth(),
      this.apStatus(),
      this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false }),
      fs.readFile(this.config.linux.hostapdConfig, 'utf8').catch(() => ''),
    ]);
    const kv = parseKeyValue(status.stdout);
    const channel = health.radioChannel ?? health.hostapdChannel ?? Number(parseConfigFile(conf).channel ?? 0);
    const band: ApBand = channel > 14 ? '5GHz' : '2.4GHz';
    return {
      state: health.state === 'recovering' ? 'restarting' : !health.healthy ? (health.broadcasting ? 'degraded' : 'error') : 'active',
      macAddress: parseIpAddrJson(addr.stdout).macAddress,
      channel,
      band,
      frequencyMhz: Number(kv.freq ?? channelToFrequency(channel, band)),
      uptimeSeconds: null,
      clientCount: Number(kv['num_sta[0]'] ?? 0),
    };
  }

  /**
   * "Service active" alone is not enough: hostapd must broadcast, ap0 must carry the AP
   * address (assigned by rascal-ap-ready.sh) and DHCP must run. The radio channel comes from
   * iw because hostapd's own value can differ from the physical channel.
   */
  getHealth(): Promise<ApHealthDto> {
    return this.reads.run('health', 900, () => this.readHealth());
  }

  private async readHealth(): Promise<ApHealthDto> {
    const n = this.config.network;
    const [svc, dhcp, hostapd, info, addr, conf, guardState] = await Promise.all([
      this.runner.run('/usr/bin/systemctl', ['is-active', n.apService], { check: false }),
      this.runner.run('/usr/bin/systemctl', ['is-active', n.dhcpService], { check: false }),
      this.apStatus(),
      this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'info'], { check: false }),
      this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false }),
      fs.readFile(this.config.linux.hostapdConfig, 'utf8').catch(() => ''),
      fs.readFile(GUARD_STATE_FILE, 'utf8').catch(() => ''),
    ]);
    const kv = parseKeyValue(hostapd.stdout);
    const iw = parseIwInfo(info.stdout);
    const ip = parseIpAddrJson(addr.stdout);
    const serviceState = svc.stdout.trim();
    const serviceActive = serviceState === 'active';
    // AP-ENABLED is the only proof of broadcasting. state=DFS means a Channel Availability Check
    // is running (no transmissions yet). iw is used only when hostapd_cli is unusable.
    const hostapdUsable = hostapd.exitCode === 0 && !!kv.state;
    const cac = hostapdUsable && kv.state === 'DFS';
    const broadcasting = hostapdUsable ? kv.state === 'ENABLED' : iw.type === 'AP' && iw.channel !== null;
    const ipAssigned = ip.ipv4 === n.apAddress && ip.prefixLength === n.apPrefixLength;
    const dhcpActive = dhcp.stdout.trim() === 'active';
    const hostapdChannel = kv.channel ? Number(kv.channel) : null;
    const configChannelRaw = parseConfigFile(conf).channel;
    const configChannel = configChannelRaw ? Number(configChannelRaw) : null;
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!serviceActive) issues.push(`${n.apService} is ${serviceState || 'not active'}`);
    if (cac) issues.push(`DFS channel availability check in progress on channel ${kv.channel ?? iw.channel ?? '?'}`);
    else if (!broadcasting) issues.push(hostapdUsable ? `hostapd state is ${kv.state}` : 'hostapd is not broadcasting');
    if (!ipAssigned) issues.push(`${this.interfaceName} does not have ${n.apAddress}/${n.apPrefixLength}`);
    if (!dhcpActive) issues.push(`${n.dhcpService} is ${dhcp.stdout.trim() || 'not active'}`);
    // The physical channel (iw) is authoritative. A stale hostapd/config channel is reported,
    // never treated as broken local access and never a reason to restart the AP.
    const radio = iw.channel;
    const drift = radio !== null && configChannel !== null && configChannel !== radio;
    if (drift) warnings.push(`hostapd configuration says channel ${configChannel}, radio is on channel ${radio}`);
    if (radio !== null && hostapdChannel !== null && hostapdChannel !== radio) {
      warnings.push(`hostapd reports channel ${hostapdChannel} (stale until the next AP start), radio is on channel ${radio}`);
    }
    if (hostapd.exitCode !== 0 && broadcasting) warnings.push('hostapd_cli unavailable; broadcast verified with iw');
    const healthy = issues.length === 0;
    const guardRecovering = /^STATE=recovering$/m.test(guardState);
    const state = guardRecovering || cac || (serviceState === 'activating' && !healthy) ? 'recovering' : !healthy ? 'unhealthy' : drift ? 'degraded' : 'healthy';
    return {
      state,
      healthy,
      serviceActive,
      broadcasting,
      ipAssigned,
      dhcpActive,
      hostapdChannel,
      radioChannel: radio,
      configChannel,
      issues,
      warnings,
      checkedAt: nowIso(),
    };
  }

  async getClients(): Promise<ConnectedClientDto[]> {
    const [dump, leasesRaw] = await Promise.all([
      this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'station', 'dump'], { check: false }),
      fs.readFile(this.config.linux.dhcpLeasesFile, 'utf8').catch(() => ''),
    ]);
    const stations = parseIwStationDump(dump.stdout);
    const leases = parseDnsmasqLeases(leasesRaw);
    const now = Date.now();
    const byMac = new Map<string, ConnectedClientDto>();

    for (const s of stations) {
      const lease = leases.find((l) => l.macAddress === s.macAddress);
      byMac.set(s.macAddress, {
        macAddress: s.macAddress,
        ipAddress: lease?.ipAddress ?? null,
        hostname: lease?.hostname ?? null,
        connectedSeconds: s.connectedSeconds,
        lastSeenAt: s.inactiveMs !== null ? new Date(now - s.inactiveMs).toISOString() : null,
        signalDbm: s.signalDbm,
        rxBytes: s.rxBytes,
        txBytes: s.txBytes,
        associated: true,
      });
    }
    // Leases without an associated station: shown as not connected; unknown values stay null.
    for (const l of leases) {
      if (byMac.has(l.macAddress)) continue;
      byMac.set(l.macAddress, {
        macAddress: l.macAddress,
        ipAddress: l.ipAddress,
        hostname: l.hostname,
        connectedSeconds: null,
        lastSeenAt: null,
        signalDbm: null,
        rxBytes: null,
        txBytes: null,
        associated: false,
      });
    }
    return [...byMac.values()];
  }

  async backup(): Promise<ApBackup> {
    this.assertWritable();
    const { stdout } = await this.runner.helper('ap-backup');
    const id = stdout.trim().split('\n').pop() ?? '';
    if (!/^\d{8}T\d{6}$/.test(id)) throw Errors.provider('Helper returned an invalid backup id');
    return { id, createdAt: nowIso() };
  }

  async restore(backup: ApBackup): Promise<void> {
    this.reads.invalidate();
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    await this.runner.helper('ap-restore', [backup.id], { timeoutMs: 60_000 });
  }

  async applyConfig(next: ApConfig, changedFields: string[]): Promise<void> {
    this.reads.invalidate();
    this.assertWritable();
    if (changedFields.some((f) => ['ipAddress', 'subnetMask', 'dhcpStart', 'dhcpEnd'].includes(f))) {
      throw Errors.notSupported('Changing the local network addressing requires a manual Netplan/dnsmasq change.');
    }
    await this.runner.helper(
      'ap-update',
      [Buffer.from(next.ssid, 'utf8').toString('hex'), next.security, String(next.channel), next.band === '5GHz' ? 'a' : 'g'],
      // Passphrase via stdin only; "-" means keep the current one.
      { input: next.passphrase ?? '-', timeoutMs: 60_000 },
    );
  }

  /**
   * The helper writes a root-owned, expiring override that rascal-ap-setup.sh honours, then
   * restarts the AP and waits until it is healthy on the requested channel.
   */
  async setChannel(channel: number, band: ApBand, options: SetChannelOptions): Promise<void> {
    this.reads.invalidate();
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    const ttl = options.override ? String(options.ttlSeconds ?? 600) : '0';
    // The helper skips the restart when the radio is already healthy on this channel, and
    // optionally tries hostapd CSA (AP_CHANNEL_SWITCH=csa) before falling back to a restart.
    // DFS: the helper waits for the full CAC (from iw) until hostapd reports AP-ENABLED.
    await this.runner.helper('ap-set-channel', [String(channel), band === '5GHz' ? 'a' : 'g', ttl], {
      timeoutMs: this.config.network.budgets.apSwitchMs + (options.cacMs ?? 0) + 30_000,
    });
    this.radioCache = null; // DFS state of the channel changed (usable → available / unavailable)
    this.reads.invalidate();
  }

  async clearChannelOverride(): Promise<void> {
    await this.runner.helper('ap-channel-clear', [], { check: false });
  }

  /** Restore local access. Always permitted by the helper, even with system changes disabled. */
  async ensureUp(): Promise<void> {
    this.reads.invalidate();
    const health = await this.getHealth();
    if (health.healthy) return;
    this.logger.warn('Local AP unhealthy, running recovery', { issues: health.issues });
    await this.runner.helper('ap-recover', [], { timeoutMs: 240_000 });
    this.reads.invalidate();
  }
}
