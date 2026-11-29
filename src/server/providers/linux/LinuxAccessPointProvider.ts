import fs from 'node:fs/promises';
import type { ApBand, ApCapabilitiesDto, ApSecurity, ConnectedClientDto } from '@shared/types';
import { channelToFrequency, prefixToMask } from '@shared/network';
import type { AppConfig } from '../../config/env';
import type { ApConfig } from '../../models';
import type { CommandRunner } from '../../utils/commandRunner';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import type { ApBackup, ApRuntimeStatus, IAccessPointProvider } from '../interfaces';
import { hostapdSsid, parseConfigFile, parseDhcpRange, parseDnsmasqLeases, parseIpAddrJson, parseIwStationDump, parseKeyValue } from './parsers';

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
    private readonly runner: CommandRunner,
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
      ipAddress: addr.ipv4 ?? '192.168.1.1',
      subnetMask: range?.mask ?? (addr.prefixLength ? prefixToMask(addr.prefixLength) : '255.255.255.0'),
      dhcpStart: range?.start ?? '192.168.1.10',
      dhcpEnd: range?.end ?? '192.168.1.200',
      channel,
      band,
      countryCode: hostapd.country_code ?? '00',
    };
  }

  async getStatus(): Promise<ApRuntimeStatus> {
    const [active, status, addr] = await Promise.all([
      this.runner.run('/usr/bin/systemctl', ['is-active', this.config.network.apService], { check: false }),
      this.runner.helper('ap-status', [], { check: false }),
      this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false }),
    ]);
    const kv = parseKeyValue(status.stdout);
    const serviceState = active.stdout.trim();
    const channel = Number(kv.channel ?? 0);
    return {
      state: serviceState === 'active' && kv.state === 'ENABLED' ? 'active' : serviceState === 'activating' ? 'restarting' : serviceState === 'failed' ? 'error' : 'inactive',
      macAddress: parseIpAddrJson(addr.stdout).macAddress,
      channel,
      frequencyMhz: Number(kv.freq ?? channelToFrequency(channel)),
      uptimeSeconds: null,
      clientCount: Number(kv['num_sta[0]'] ?? 0),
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

  async setChannel(channel: number, band: ApBand): Promise<void> {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    await this.runner.helper('ap-set-channel', [String(channel), band === '5GHz' ? 'a' : 'g'], { timeoutMs: 60_000 });
  }

  async ensureUp(): Promise<void> {
    const ap = await this.runner.run('/usr/bin/systemctl', ['is-active', this.config.network.apService], { check: false });
    if (ap.stdout.trim() === 'active') return;
    if (!this.config.linux.allowSystemChanges) {
      this.logger.error('Local AP is down and system changes are disabled; cannot restore local access automatically');
      return;
    }
    this.logger.warn('Local AP is down, restarting AP and DHCP services');
    await this.runner.helper('service-restart', [this.config.network.apService], { timeoutMs: 60_000 });
    await this.runner.helper('service-restart', [this.config.network.dhcpService], { timeoutMs: 60_000 });
  }
}
