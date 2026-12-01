import fs from 'node:fs/promises';
import os from 'node:os';
import type { ApBand, ApCapabilitiesDto, ApHealthDto, ApSecurity, ApStartStatusDto, ConnectedClientDto, RadioCapabilitiesDto, RegulatoryChangeDto, RegulatoryInfoDto } from '@shared/types';
import { buildChannels, classifyAlpha2 } from '../../services/channelPolicy';
import { channelToFrequency, prefixToMask } from '@shared/network';
import type { AppConfig } from '../../config/env';
import type { ApConfig } from '../../models';
import { CommandError, helperDetail, type CommandResult, type ICommandRunner } from '../../utils/commandRunner';
import { Coalescer } from '../../utils/coalesce';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import { ApStartFailure, apStartFailureText, type ApBackup, type ApRuntimeStatus, type IAccessPointProvider, type SetChannelOptions } from '../interfaces';
import { hostapdSsid, parseApStartStatus, parseConfigFile, parseDfsStatus, parseDhcpRange, parseDnsmasqLeases, parseIpAddrJson, parseIwInfo, parseIwPhy, parseIwReg, parseIwStationDump, parseKeyValue, parseWiphy } from './parsers';

/** Written by rascal-network-guard (root, world-readable). */
const GUARD_STATE_FILE = '/run/rascal-helper/guard.state';
/** Last AP start (rascal-ap-setup.sh / rascal-ap-ready.sh): hostapd phases, result, diagnostics. */
export const AP_START_STATUS_FILE = '/run/rascal-helper/ap-start.status';
/** DFS policy state published by the helper/guard: ALLOW_DFS, quarantine, verified channel. */
export const DFS_STATUS_FILE = '/run/rascal-helper/dfs.status';

const DIAG_NAME = /^[0-9]{8}T[0-9]{6}-[a-z0-9_-]{1,40}\.txt$/;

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
  /** Regulatory domain changes seen by this process (global alpha2), newest last. */
  private regHistory: RegulatoryChangeDto[] = [];
  private lastRegKey: string | null = null;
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
   * Dynamic radio capabilities, all read-only (no root needed):
   *  - `iw dev <if> info` → wiphy
   *  - `iw phy <phy> channels` → per channel: disabled / No IR / Radar detection, DFS state, CAC time.
   *    (Modern iw no longer prints the DFS state in `iw phy info`; 1.1.2 read only `info` and showed
   *    dfs_state=n/a on the device.) Falls back to `iw phy info` for old iw versions.
   *  - `iw phy <phy> info` → DFS_OFFLOAD (advertised), channel_switch, interface combinations
   *  - `iw reg get` → global and per-phy regulatory domain (98 = intersected, 99 = driver-built)
   *  - status files of the helper: quarantine, verified DFS channel, last AP start
   */
  async getRadioCapabilities(fresh = false): Promise<RadioCapabilitiesDto> {
    const now = performance.now();
    if (!fresh && this.radioCache && now - this.radioCache.at < 60_000) return this.radioCache.value;
    const n = this.config.network;
    const devInfo = await this.runner.run('/usr/sbin/iw', ['dev', n.wifiInterface, 'info'], { check: false });
    const phy = parseWiphy(devInfo.stdout) ?? parseWiphy((await this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'info'], { check: false })).stdout);
    const [phyOut, chanOut, regOut, conf, dfsText, startText] = await Promise.all([
      phy ? this.runner.run('/usr/sbin/iw', ['phy', phy, 'info'], { check: false }) : this.runner.run('/usr/sbin/iw', ['list'], { check: false }),
      phy ? this.runner.run('/usr/sbin/iw', ['phy', phy, 'channels'], { check: false }) : Promise.resolve({ stdout: '', stderr: '', exitCode: 1 }),
      this.runner.run('/usr/sbin/iw', ['reg', 'get'], { check: false }),
      fs.readFile(this.config.linux.hostapdConfig, 'utf8').catch(() => ''),
      fs.readFile(DFS_STATUS_FILE, 'utf8').catch(() => ''),
      fs.readFile(AP_START_STATUS_FILE, 'utf8').catch(() => ''),
    ]);
    const info = parseIwPhy(phyOut.stdout);
    const fromChannels = chanOut.exitCode === 0 ? parseIwPhy(chanOut.stdout).channels : [];
    const channelsRaw = fromChannels.length ? fromChannels : info.channels;
    const uptime = os.uptime();
    const dfs = parseDfsStatus(dfsText, uptime);
    const regulatory = this.regulatoryInfo(regOut.stdout, parseConfigFile(conf).country_code ?? null, await this.stationAssociated());
    const policy = {
      dfsOffload: info.dfsOffload,
      country: regulatory.global?.alpha2 ?? null,
      dfsMaxCacSeconds: n.dfsMaxCacSeconds,
      // Both switches must agree: the panel flag and the helper's ALLOW_DFS=experimental.
      dfsExperimental: n.dfsExperimental && dfs.allowDfs !== 'false',
      regulatory,
      quarantine: dfs.quarantine,
    };
    const value: RadioCapabilitiesDto = {
      phy: phy ?? info.phy,
      country: regulatory.global?.alpha2 ?? null,
      dfsRegion: regulatory.global?.dfsRegion ?? null,
      dfsOffload: info.dfsOffload,
      dfsOffloadVerified: dfs.verified,
      dfsExperimental: policy.dfsExperimental,
      regulatory,
      quarantine: dfs.quarantine,
      lastApStart: this.apStart(startText, uptime),
      channelSwitch: info.channelSwitch,
      maxConcurrentChannels: n.radioMode === 'dual' ? Math.max(2, info.maxConcurrentChannels) : info.maxConcurrentChannels,
      mode: n.radioMode,
      dfsMaxCacSeconds: n.dfsMaxCacSeconds,
      channels: buildChannels(channelsRaw, policy),
      detectedAt: nowIso(),
      source: channelsRaw.length ? 'iw' : 'fallback',
    };
    if (!channelsRaw.length) this.logger.warn('Could not read radio capabilities from iw; DFS channels will be treated as unsupported');
    this.radioCache = { at: now, value };
    return value;
  }

  private async stationAssociated(): Promise<boolean> {
    const r = await this.runner.run('/usr/sbin/iw', ['dev', this.config.network.wifiInterface, 'link'], { check: false }).catch(() => null);
    return !!r && /^Connected to /m.test(r.stdout);
  }

  /** Regulatory state + change tracking (COUNTRY_IE / intersection detection). Never changes it. */
  private regulatoryInfo(regText: string, configured: string | null, staAssociated: boolean): RegulatoryInfoDto {
    const reg = parseIwReg(regText);
    const global = reg.global ? { ...reg.global, kind: classifyAlpha2(reg.global.alpha2) } : null;
    const phy = reg.phy ? { alpha2: reg.phy.alpha2, dfsRegion: reg.phy.dfsRegion, kind: classifyAlpha2(reg.phy.alpha2), selfManaged: reg.phy.selfManaged } : null;
    const cfg = configured && /^[A-Z]{2}$/.test(configured) ? configured : null;
    const matches = !!global && global.kind === 'country' && (!cfg || global.alpha2 === cfg);
    const countryIeSuspected = !!global && !!cfg && global.alpha2 !== cfg && (global.kind === 'country' || global.kind === 'intersected') && staAssociated;
    const key = `${global?.alpha2 ?? '-'}|${phy?.alpha2 ?? '-'}`;
    if (this.lastRegKey !== null && this.lastRegKey !== key) {
      const change: RegulatoryChangeDto = {
        at: nowIso(),
        from: this.lastRegKey,
        to: key,
        cause: countryIeSuspected ? 'country IE of the upstream access point (station associated)' : global?.kind === 'intersected' ? 'intersection of conflicting regulatory requests' : null,
      };
      this.regHistory = [...this.regHistory, change].slice(-20);
      this.logger.warn('Regulatory domain changed', change);
    }
    this.lastRegKey = key;
    let note: string | null = null;
    if (global?.kind === 'intersected') note = 'Regulatory domain 98: the configured country was intersected with another request (typically the country IE of the upstream router). Some channels may be disabled; DFS is not used.';
    else if (countryIeSuspected) note = `The kernel uses ${global!.alpha2}, announced by the upstream router (country IE), instead of the configured ${cfg}. This is regulatory behaviour and is not overridden.`;
    else if (cfg && global && global.alpha2 !== cfg) note = `The kernel uses ${global.alpha2}, the access point is configured for ${cfg}.`;
    return { global, phy, configuredCountry: cfg, matchesConfigured: matches, countryIeSuspected, note, history: this.regHistory };
  }

  private apStart(text: string, uptime: number): ApStartStatusDto | null {
    const st = parseApStartStatus(text, uptime);
    if (!st) return null;
    return { ...st, band: st.hwMode === 'a' ? '5GHz' : st.hwMode === 'g' ? '2.4GHz' : null };
  }

  capabilities(): ApCapabilitiesDto {
    const writable = this.config.linux.allowSystemChanges && this.managedConfigAvailable;
    return { canChangeSsid: writable, canChangePassword: writable, canChangeSecurity: writable, canChangeChannel: writable, canChangeNetwork: false };
  }

  async getConfig(): Promise<ApConfig> {
    const hostapd = parseConfigFile(await fs.readFile(this.config.linux.hostapdConfig, 'utf8').catch(() => ''));
    const dnsmasq = parseConfigFile(await fs.readFile(this.config.linux.dnsmasqConfig, 'utf8').catch(() => ''));
    const range = parseDhcpRange(dnsmasq['dhcp-range']);
    const channel = Number(hostapd.channel ?? 6);
    const band: ApBand = hostapd.hw_mode === 'a' ? '5GHz' : '2.4GHz';
    return {
      ssid: hostapdSsid(hostapd),
      security: securityFromHostapd(hostapd),
      // The passphrase is never read back into the app; backups are made by the helper.
      passphrase: null,
      // The central AP network is authoritative (ap-network.conf); ap0 may briefly carry an old address.
      ipAddress: this.config.network.apAddress,
      subnetMask: range?.mask ?? prefixToMask(this.config.network.apPrefixLength),
      dhcpStart: range?.start ?? this.config.network.apDhcpStart,
      dhcpEnd: range?.end ?? this.config.network.apDhcpEnd,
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
    // 1.1.3: no `iw type AP` fallback — it reported broadcasting while hostapd never reached
    // AP-ENABLED (stuck in COUNTRY_UPDATE). Without a readable hostapd state there is no proof.
    const broadcasting = hostapdUsable && kv.state === 'ENABLED';
    const countryUpdate = hostapdUsable && kv.state === 'COUNTRY_UPDATE';
    // The configured (central) address must be present; an extra old address during an AP network
    // migration does not matter.
    const ipAssigned = (ip.ipv4All ?? []).some((a) => a.address === n.apAddress && a.prefixLength === n.apPrefixLength);
    const dhcpActive = dhcp.stdout.trim() === 'active';
    const hostapdChannel = kv.channel ? Number(kv.channel) : null;
    const configChannelRaw = parseConfigFile(conf).channel;
    const configChannel = configChannelRaw ? Number(configChannelRaw) : null;
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!serviceActive) issues.push(`${n.apService} is ${serviceState || 'not active'}`);
    if (cac) issues.push(`DFS channel availability check in progress on channel ${kv.channel ?? iw.channel ?? '?'}`);
    else if (countryUpdate) issues.push('hostapd is waiting for the regulatory domain (COUNTRY_UPDATE); not broadcasting yet');
    else if (!broadcasting) issues.push(hostapdUsable ? `hostapd state is ${kv.state}` : 'hostapd state not readable (hostapd_cli); broadcasting cannot be confirmed');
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
    const lastStart = parseApStartStatus(await fs.readFile(AP_START_STATUS_FILE, 'utf8').catch(() => ''), os.uptime());
    if (lastStart?.fallbackFrom) warnings.push(`The access point fell back from channel ${lastStart.fallbackFrom} after a failed start (${(lastStart.failure ?? 'unknown').replace(/_/g, ' ')})`);
    const healthy = issues.length === 0;
    const guardRecovering = /^STATE=recovering$/m.test(guardState);
    const state = guardRecovering || cac || countryUpdate || (serviceState === 'activating' && !healthy) ? 'recovering' : !healthy ? 'unhealthy' : drift ? 'degraded' : 'healthy';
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
      hostapdState: hostapdUsable ? (kv.state ?? null) : null,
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
    // It tracks hostapd's phases (COUNTRY_UPDATE → DFS/CAC → ENABLED) with separate budgets and
    // reports the failing phase (fail=...). On failure the AP is moved to the last verified safe
    // channel and a failed DFS channel is quarantined.
    const n = this.config.network;
    try {
      await this.runner.helper('ap-set-channel', [String(channel), band === '5GHz' ? 'a' : 'g', ttl], {
        timeoutMs: n.budgets.apSwitchMs + n.apCountryUpdateMs + (options.cacMs ?? 0) + 30_000,
      });
    } catch (err) {
      throw this.toStartFailure(err, channel);
    } finally {
      this.radioCache = null; // DFS state / quarantine of the channel may have changed
      this.reads.invalidate();
    }
  }

  private toStartFailure(err: unknown, channel: number): Error {
    if (!(err instanceof CommandError)) return err as Error;
    const d = helperDetail(err);
    const failure = err.kind === 'timeout' ? 'timeout' : err.kind === 'busy' ? 'busy' : (d.fail ?? 'error');
    const fallback = d.fallback && /^\d+$/.test(d.fallback) ? Number(d.fallback) : null;
    const reason = d.reason ? ` (${d.reason})` : '';
    const msg = `${apStartFailureText(failure, channel)}${reason}${fallback ? ` The access point returned to channel ${fallback}.` : ''}`;
    this.logger.warn('AP channel change failed', { channel, failure, phase: d.phase ?? null, diag: d.diag ?? null, fallback, error: err.message });
    return new ApStartFailure(msg, failure, { phase: d.phase ?? null, diagnostic: d.diag ?? null, fallbackChannel: fallback });
  }

  async clearChannelOverride(): Promise<void> {
    await this.runner.helper('ap-channel-clear', [], { check: false });
  }

  async clearDfsQuarantine(channel: number | 'all'): Promise<void> {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    await this.runner.helper('dfs-quarantine-clear', [String(channel)], { timeoutMs: 15_000 });
    this.radioCache = null;
  }

  async listDiagnostics(): Promise<{ name: string; sizeBytes: number | null }[]> {
    const r = await this.runner.helper('diag-list', [], { check: false, timeoutMs: 15_000 });
    return r.stdout
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => DIAG_NAME.test(p[0] ?? ''))
      .map((p) => ({ name: p[0]!, sizeBytes: p[1] && /^\d+$/.test(p[1]) ? Number(p[1]) : null }));
  }

  async readDiagnostic(name: string): Promise<string> {
    if (!DIAG_NAME.test(name)) throw Errors.badRequest('Invalid diagnostic name');
    return (await this.runner.helper('diag-read', [name], { timeoutMs: 15_000 })).stdout;
  }

  async collectDiagnostics(tag: string): Promise<string | null> {
    const safe = /^[a-z0-9_-]{1,40}$/.test(tag) ? tag : 'manual';
    const r = await this.runner.helper('diag-collect', [safe], { check: false, timeoutMs: 45_000 });
    return r.stdout.match(/^diag=(\S+)$/m)?.[1] ?? null;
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
