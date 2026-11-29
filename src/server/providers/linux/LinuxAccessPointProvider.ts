import fs from 'node:fs/promises';
import type { ApBand, ApCapabilitiesDto, ApHealthDto, ApSecurity, ConnectedClientDto } from '@shared/types';
import { channelToFrequency, prefixToMask } from '@shared/network';
import type { AppConfig } from '../../config/env';
import type { ApConfig } from '../../models';
import type { ICommandRunner } from '../../utils/commandRunner';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import type { ApBackup, ApRuntimeStatus, IAccessPointProvider, SetChannelOptions } from '../interfaces';

/** Written by rascal-network-guard (root, world-readable). */
const GUARD_STATE_FILE = '/run/rascal-helper/guard.state';
import { hostapdSsid, parseConfigFile, parseDhcpRange, parseDnsmasqLeases, parseIpAddrJson, parseIwInfo, parseIwStationDump, parseKeyValue } from './parsers';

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
      this.runner.helper('ap-status', [], { check: false }),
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
  async getHealth(): Promise<ApHealthDto> {
    const n = this.config.network;
    const [svc, dhcp, hostapd, info, addr, conf, guardState] = await Promise.all([
      this.runner.run('/usr/bin/systemctl', ['is-active', n.apService], { check: false }),
      this.runner.run('/usr/bin/systemctl', ['is-active', n.dhcpService], { check: false }),
      this.runner.helper('ap-status', [], { check: false }),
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
    const broadcasting = kv.state === 'ENABLED' || (iw.type === 'AP' && iw.channel !== null);
    const ipAssigned = ip.ipv4 === n.apAddress && ip.prefixLength === n.apPrefixLength;
    const dhcpActive = dhcp.stdout.trim() === 'active';
    const hostapdChannel = kv.channel ? Number(kv.channel) : null;
    const configChannelRaw = parseConfigFile(conf).channel;
    const configChannel = configChannelRaw ? Number(configChannelRaw) : null;
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!serviceActive) issues.push(`${n.apService} is ${serviceState || 'not active'}`);
    if (!broadcasting) issues.push('hostapd is not broadcasting');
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
    const state = guardRecovering || (serviceState === 'activating' && !healthy) ? 'recovering' : !healthy ? 'unhealthy' : drift ? 'degraded' : 'healthy';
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
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    await this.runner.helper('ap-restore', [backup.id], { timeoutMs: 60_000 });
  }

  async applyConfig(next: ApConfig, changedFields: string[]): Promise<void> {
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
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    const ttl = options.override ? String(options.ttlSeconds ?? 600) : '0';
    // The helper skips the restart when the radio is already healthy on this channel, and
    // optionally tries hostapd CSA (AP_CHANNEL_SWITCH=csa) before falling back to a restart.
    await this.runner.helper('ap-set-channel', [String(channel), band === '5GHz' ? 'a' : 'g', ttl], { timeoutMs: this.config.network.budgets.apSwitchMs + 15_000 });
  }

  async clearChannelOverride(): Promise<void> {
    await this.runner.helper('ap-channel-clear', [], { check: false });
  }

  /** Restore local access. Always permitted by the helper, even with system changes disabled. */
  async ensureUp(): Promise<void> {
    const health = await this.getHealth();
    if (health.healthy) return;
    this.logger.warn('Local AP unhealthy, running recovery', { issues: health.issues });
    await this.runner.helper('ap-recover', [], { timeoutMs: 120_000 });
  }
}
