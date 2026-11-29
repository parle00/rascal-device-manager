import net from 'node:net';
import type { InternetStatusDto, WifiSecurity } from '@shared/types';
import type { AppConfig } from '../../config/env';
import { sleep } from '../../utils/async';
import { systemClock, type Clock } from '../../utils/clock';
import type { ICommandRunner } from '../../utils/commandRunner';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import type {
  CommitOptions,
  ConnectPhase,
  ConnectTimings,
  ConfiguredNetwork,
  IWifiProvider,
  ProviderConnectOutcome,
  WifiConnectParams,
  WifiConnectProgressStage,
  WifiConnectSession,
  WifiLinkInfo,
  WifiScanResult,
  WifiSnapshot,
} from '../interfaces';
import {
  decodeWpaString,
  parseDefaultGateway,
  parseIpAddrJson,
  parseIwInfo,
  parseIwLink,
  parseKeyValue,
  parseResolvectlDns,
  parseWpaListNetworks,
  parseWpaScanResults,
  securityFromFlags,
  type WpaListedNetwork,
} from './parsers';

const toHex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const ACTIVE_STATES = ['SCANNING', 'AUTHENTICATING', 'ASSOCIATING', 'ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE'];

export interface LinuxWifiOptions {
  /** Status polling interval while connecting (tests use a few ms). */
  pollMs?: number;
  /** Time to wait for scan results after triggering a scan. */
  scanWaitMs?: number;
  /** Monotonic clock (tests may inject one). */
  clock?: Clock;
}

/**
 * wpa_supplicant states: SCANNING → AUTHENTICATING → ASSOCIATING → ASSOCIATED → 4WAY_HANDSHAKE →
 * GROUP_HANDSHAKE → COMPLETED. For WPA/WPA2-PSK, AUTHENTICATING is only the short 802.11
 * open-system step (part of association); the WPA authentication is the 4-way handshake.
 * For WPA3-SAE the SAE exchange happens in AUTHENTICATING, i.e. before association.
 */
const PSK_ASSOCIATED_STATES = ['ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE', 'COMPLETED'];
const SAE_ASSOCIATED_STATES = ['AUTHENTICATING', ...PSK_ASSOCIATED_STATES];

/**
 * wlan0 management through wpa_supplicant (netplan-wpa-wlan0.service) and systemd-networkd.
 *
 * Connection lifecycle (orchestrated by WifiService):
 *   snapshot → suspend → connect (temporary entry, nothing removed/persisted) → commit | abort+restore
 *
 * Mutations go through the privileged helper and require LINUX_ALLOW_SYSTEM_CHANGES=true.
 */
export class LinuxWifiProvider implements IWifiProvider {
  readonly interfaceName: string;
  private connectedSince: string | null = null;
  private lastBssid: string | null = null;
  /** First time each IPv4 address was observed on wlan0 (stale-lease detection). */
  private readonly addressSeen = new Map<string, number>();
  private readonly pollMs: number;
  private readonly scanWaitMs: number;
  private readonly clock: Clock;

  constructor(
    private readonly runner: ICommandRunner,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    options: LinuxWifiOptions = {},
  ) {
    this.interfaceName = config.network.wifiInterface;
    this.pollMs = options.pollMs ?? 500;
    this.scanWaitMs = options.scanWaitMs ?? 4000;
    this.clock = options.clock ?? systemClock;
  }

  private assertWritable(): void {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
  }

  async initialize(): Promise<void> {
    try {
      await this.runner.helper('wifi-status');
    } catch (err) {
      this.logger.warn('wpa_supplicant status unavailable via helper', { error: (err as Error).message });
    }
  }

  async dispose(): Promise<void> {}

  async scan(signal?: AbortSignal): Promise<WifiScanResult[]> {
    await this.runner.helper('wifi-scan', [], { check: false });
    await sleep(this.scanWaitMs, signal);
    const { stdout } = await this.runner.helper('wifi-scan-results');
    return parseWpaScanResults(stdout);
  }

  // ------------------------------------------------------------------ reads

  private async status(): Promise<Record<string, string>> {
    const { stdout } = await this.runner.helper('wifi-status');
    const kv = parseKeyValue(stdout);
    if (kv.ssid) kv.ssid = decodeWpaString(kv.ssid);
    return kv;
  }

  private async listNetworks(): Promise<WpaListedNetwork[]> {
    const { stdout } = await this.runner.helper('wifi-list-networks');
    return parseWpaListNetworks(stdout);
  }

  private async findNetworkIds(ssid: string): Promise<number[]> {
    return (await this.listNetworks()).filter((n) => n.ssid === ssid).map((n) => n.id);
  }

  private async waitForState(predicate: (state: string) => boolean, timeoutMs: number): Promise<string> {
    const deadline = this.clock.monoNow() + timeoutMs;
    let state = '';
    while (this.clock.monoNow() < deadline) {
      state = (await this.status().catch(() => ({}) as Record<string, string>)).wpa_state ?? '';
      if (predicate(state)) return state;
      await sleep(this.pollMs);
    }
    return state;
  }

  async getLink(): Promise<WifiLinkInfo> {
    const [status, addr, route, link, info, dns] = await Promise.all([
      this.status().catch(() => ({}) as Record<string, string>),
      this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false }),
      this.runner.run('/usr/bin/ip', ['-j', 'route', 'show', 'default', 'dev', this.interfaceName], { check: false }),
      this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'link'], { check: false }),
      this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'info'], { check: false }),
      this.runner.run('/usr/bin/resolvectl', ['dns', this.interfaceName], { check: false }),
    ]);
    const ip = parseIpAddrJson(addr.stdout);
    const iw = parseIwLink(link.stdout);
    const iwInfo = parseIwInfo(info.stdout);
    const wpaState = status.wpa_state ?? 'DISCONNECTED';
    const completed = wpaState === 'COMPLETED';

    if (completed && iw.bssid !== this.lastBssid) {
      this.lastBssid = iw.bssid;
      this.connectedSince = nowIso();
    } else if (!completed) {
      this.lastBssid = null;
      this.connectedSince = null;
    }

    let addressAcquiredMono: number | null = null;
    if (ip.ipv4) {
      if (!this.addressSeen.has(ip.ipv4)) this.addressSeen.set(ip.ipv4, this.clock.monoNow());
      addressAcquiredMono = this.addressSeen.get(ip.ipv4)!;
    } else {
      this.addressSeen.clear();
    }

    const security: WifiSecurity | null = status.key_mgmt ? securityFromFlags(`[${status.key_mgmt}]`) : null;
    // Physical channel first: hostapd/wpa_supplicant values can lag behind the real radio.
    const frequency = iwInfo.frequencyMhz ?? (Number(status.freq ?? iw.frequencyMhz) || null);
    return {
      state: completed && ip.ipv4 ? 'connected' : completed || ACTIVE_STATES.includes(wpaState) ? 'connecting' : 'disconnected',
      macAddress: ip.macAddress ?? status.address ?? null,
      ssid: completed ? (status.ssid ?? iw.ssid) : null,
      bssid: completed ? (status.bssid ?? iw.bssid) : null,
      frequencyMhz: completed ? frequency : null,
      signalDbm: iw.signalDbm,
      security: completed ? security : null,
      ipAddress: ip.ipv4,
      prefixLength: ip.prefixLength,
      gateway: parseDefaultGateway(route.stdout),
      dnsServers: parseResolvectlDns(dns.stdout),
      linkSpeedMbps: iw.txBitrateMbps,
      connectedSince: this.connectedSince,
      addressAcquiredAt: addressAcquiredMono === null ? null : this.clock.monoToIso(addressAcquiredMono),
      addressAcquiredMono,
    };
  }

  // ------------------------------------------------------------------ transaction lifecycle

  async snapshot(): Promise<WifiSnapshot> {
    this.assertWritable();
    const [status, list, link] = await Promise.all([this.status().catch(() => ({}) as Record<string, string>), this.listNetworks(), this.getLink()]);
    const networks: ConfiguredNetwork[] = [];
    for (const n of list) {
      const prio = await this.runner.helper('wifi-get-network', [String(n.id), 'priority'], { check: false });
      const scan = await this.runner.helper('wifi-get-network', [String(n.id), 'scan_ssid'], { check: false });
      networks.push({
        ssid: n.ssid,
        priority: Number(prio.stdout.trim().split('\n').pop()) || 0,
        // select_network marks others DISABLED only in memory; TEMP-DISABLED is not a config flag.
        enabled: !n.flags.includes('DISABLED'),
        hidden: scan.stdout.trim().split('\n').pop() === '1',
      });
    }
    const backup = await this.runner.helper('wifi-backup-config');
    const configBackupId = backup.stdout.trim().split('\n').pop() ?? '';
    if (!/^\d{8}T\d{6}$/.test(configBackupId)) throw Errors.provider('Helper returned an invalid Wi-Fi backup id');
    return {
      takenAt: nowIso(),
      wasConnected: link.state === 'connected',
      wpaState: status.wpa_state ?? 'UNKNOWN',
      ssid: link.ssid,
      bssid: link.bssid,
      frequencyMhz: link.frequencyMhz,
      ipAddress: link.ipAddress,
      networks,
      configBackupId,
    };
  }

  async suspend(): Promise<void> {
    this.assertWritable();
    // `disconnect` keeps wpa_supplicant from reassociating until select_network/reconnect,
    // so it cannot race the AP channel change.
    await this.runner.helper('wifi-disconnect');
    await this.waitForState((s) => s === 'DISCONNECTED' || s === 'INACTIVE' || s === 'INTERFACE_DISABLED', 5000);
    // Remove the old lease so it can never be mistaken for the new network's address.
    await this.runner.helper('wifi-flush-addr');
    await this.forgetAddressesIfGone();
  }

  /**
   * The "first seen" history is only reset once wlan0 really has no IPv4 address. If a flush
   * silently failed, the old address keeps its old timestamp and is rejected as stale.
   */
  private async forgetAddressesIfGone(): Promise<void> {
    const addr = await this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false });
    const ip = parseIpAddrJson(addr.stdout).ipv4;
    if (!ip) this.addressSeen.clear();
    else this.logger.warn('wlan0 still has an IPv4 address after flushing; it will be treated as stale', { ip });
  }

  private keyMgmt(security: WifiSecurity, credentialKind: string): string {
    if (security === 'open') return 'NONE';
    if (security === 'wpa3-sae') return 'SAE';
    if (security === 'wpa2-wpa3' && credentialKind === 'passphrase') return 'SAE';
    return 'WPA-PSK';
  }

  async connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome> {
    this.assertWritable();
    const { signal } = params;
    const cred = params.credential;

    let id: number;
    if (cred.kind === 'stored') {
      const existing = await this.findNetworkIds(params.ssid);
      if (!existing.length) return { ok: false, reason: 'connection_failed', message: 'No stored credentials for this network. Please enter the password.' };
      id = existing[0]!;
    } else {
      // Add the target NEXT TO any existing entry for this SSID. The old entry is only
      // replaced in commit(), after authentication and DHCP have succeeded.
      const secret = cred.kind === 'psk' ? cred.pskHex : cred.kind === 'passphrase' ? cred.passphrase : '';
      const { stdout } = await this.runner.helper(
        'wifi-configure-network',
        [toHex(params.ssid), this.keyMgmt(params.security, cred.kind), params.hidden ? '1' : '0', String(params.priority)],
        { input: secret },
      );
      id = Number(stdout.trim().split('\n').pop());
      if (!Number.isInteger(id)) throw Errors.provider('wpa_supplicant did not return a network id');
    }

    onProgress('connecting', `Associating with ${params.ssid}`);
    const { budgets } = params;
    const t0 = this.clock.monoNow();
    const timings: ConnectTimings = { associationMs: null, authenticationMs: null, dhcpMs: null, handshakeAttempts: 0, scanCycles: 0, states: [] };
    const log = this.logger;
    const elapsed = () => Math.round(this.clock.monoNow() - t0);
    const timeout = (phase: ConnectPhase, budgetMs: number): ProviderConnectOutcome => {
      const what = phase === 'association' ? 'Association' : phase === 'authentication' ? 'Authentication' : 'DHCP';
      log.warn(`connect: ${what.toLowerCase()} budget exceeded`, { ssid: params.ssid, budgetMs, ...timings });
      if (phase === 'dhcp') {
        return { ok: false, reason: 'connection_failed', phase, timings, message: `Connected to the access point but no IP address was assigned within the ${Math.round(budgetMs / 1000)} s DHCP budget.` };
      }
      return { ok: false, reason: 'timeout', phase, timings, message: `${what} did not complete within its ${Math.round(budgetMs / 1000)} s budget.` };
    };
    await this.runner.helper('wifi-select-network', [String(id)]);
    const keyMgmt = cred.kind === 'stored' ? 'stored' : this.keyMgmt(params.security, cred.kind);
    const sae = keyMgmt === 'SAE';
    const associatedStates = sae ? SAE_ASSOCIATED_STATES : PSK_ASSOCIATED_STATES;
    const authStates = sae ? ['AUTHENTICATING', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE'] : ['4WAY_HANDSHAKE', 'GROUP_HANDSHAKE'];
    log.info('connect: network selected', { ssid: params.ssid, id, keyMgmt, security: params.security, hidden: params.hidden });

    let lastState = '';
    let assocDoneAt: number | null = null; // first associated/authenticating state
    let completedAt: number | null = null;
    let dhcpRequested = false;
    let handshakeFailures = 0;

    for (;;) {
      await sleep(this.pollMs, signal);
      const now = this.clock.monoNow();
      const status = await this.status().catch(() => ({}) as Record<string, string>);
      const state = status.wpa_state ?? '';

      if (state !== lastState) {
        timings.states.push(`${state}@${elapsed()}ms`);
        log.info('connect: wpa_state', { ssid: params.ssid, state, elapsedMs: elapsed(), freq: status.freq ?? null });
        if (state === 'SCANNING') timings.scanCycles++;
        // One attempt = entering the first authentication state (4-way handshake, or SAE).
        if (state === (sae ? 'AUTHENTICATING' : '4WAY_HANDSHAKE')) {
          timings.handshakeAttempts++;
          if (timings.handshakeAttempts > 1) log.warn('connect: authentication repeated', { ssid: params.ssid, attempts: timings.handshakeAttempts, keyMgmt });
          onProgress('authenticating', sae ? 'Performing WPA3 (SAE) authentication' : 'Performing WPA handshake');
        }
        if (authStates.includes(lastState) && (state === 'DISCONNECTED' || state === 'SCANNING')) handshakeFailures++;
      }
      if (assocDoneAt === null && associatedStates.includes(state)) {
        assocDoneAt = now;
        timings.associationMs = Math.round(now - t0);
      }
      lastState = state;

      // Wrong key: only worth an extra helper call once a handshake has been attempted.
      if (timings.handshakeAttempts > 0 && state !== 'COMPLETED') {
        const listed = (await this.listNetworks()).find((n) => n.id === id);
        if (listed?.flags.includes('TEMP-DISABLED') || handshakeFailures >= 2) {
          log.warn('connect: authentication rejected', { ssid: params.ssid, ...timings });
          return { ok: false, reason: 'incorrect_password', phase: 'authentication', timings, message: 'Authentication failed. The password is incorrect.' };
        }
      }

      if (state === 'COMPLETED') {
        if (status.ssid !== params.ssid) {
          return { ok: false, reason: 'connection_failed', timings, message: `Associated with "${status.ssid ?? '?'}" instead of "${params.ssid}".` };
        }
        if (completedAt === null) {
          completedAt = now;
          timings.authenticationMs = Math.round(now - (assocDoneAt ?? t0));
          log.info('connect: authenticated', { ssid: params.ssid, associationMs: timings.associationMs, authenticationMs: timings.authenticationMs });
          onProgress('obtaining_ip', 'Requesting an IP address via DHCP');
        }
        if (!dhcpRequested) {
          dhcpRequested = true;
          await this.runner.helper('wifi-dhcp-renew', [], { check: false });
        }
        const link = await this.getLink();
        // Only an address that appeared after this attempt started counts as a new lease.
        if (link.ipAddress && link.addressAcquiredMono !== null && link.addressAcquiredMono >= t0) {
          timings.dhcpMs = Math.round(this.clock.monoNow() - completedAt);
          log.info('connect: lease obtained', { ssid: params.ssid, ip: link.ipAddress, ...timings, totalMs: elapsed() });
          return { ok: true, link, session: { ssid: params.ssid, networkRef: String(id) }, timings };
        }
        if (this.clock.monoNow() - completedAt > budgets.dhcpMs) return timeout('dhcp', budgets.dhcpMs);
        continue;
      }

      if (completedAt !== null) {
        // Lost the association while waiting for DHCP: back to authentication.
        completedAt = null;
        dhcpRequested = false;
      }
      if (assocDoneAt === null) {
        if (now - t0 > budgets.associationMs) {
          const scan = await this.runner.helper('wifi-scan-results').catch(() => null);
          const visible = scan ? parseWpaScanResults(scan.stdout).some((r) => r.ssid === params.ssid) : true;
          if (!visible) return { ok: false, reason: 'network_unavailable', phase: 'association', timings, message: `The network "${params.ssid}" could not be found.` };
          return timeout('association', budgets.associationMs);
        }
      } else if (now - assocDoneAt > budgets.authenticationMs) {
        return timeout('authentication', budgets.authenticationMs);
      }
    }
  }

  async commit(session: WifiConnectSession, options: CommitOptions, snapshot: WifiSnapshot): Promise<{ providerRef: string | null }> {
    this.assertWritable();
    const id = Number(session.networkRef);
    // Replace older entries for the same SSID only now that the new one is verified.
    for (const n of await this.listNetworks()) {
      if (n.ssid === session.ssid && n.id !== id) await this.runner.helper('wifi-remove-network', [String(n.id)]);
    }
    await this.runner.helper('wifi-set-priority', [String(id), String(options.priority)]);
    // select_network disabled every other network in memory: restore their previous state.
    for (const n of await this.listNetworks()) {
      if (n.id === id) continue;
      const wasEnabled = snapshot.networks.find((s) => s.ssid === n.ssid)?.enabled ?? true;
      await this.runner.helper(wasEnabled ? 'wifi-enable-network' : 'wifi-disable-network', [String(n.id)]);
    }
    // autoConnect=false cannot be applied to the *current* network without disconnecting it;
    // it is stored in the app database and applied when the user toggles it later.
    if (options.persist) await this.runner.helper('wifi-save-config');
    return { providerRef: session.ssid };
  }

  async abort(): Promise<void> {
    this.assertWritable();
    await this.runner.helper('wifi-disconnect', [], { check: false });
    await this.runner.helper('wifi-flush-addr', [], { check: false });
    await this.forgetAddressesIfGone();
  }

  async restore(snapshot: WifiSnapshot): Promise<void> {
    this.assertWritable();
    // The config file was never saved during the attempt, but restore the root-owned backup
    // anyway (covers partial saves) and re-read it: priorities and enabled flags come back exactly.
    if (snapshot.configBackupId) await this.runner.helper('wifi-restore-config', [snapshot.configBackupId], { timeoutMs: 30_000 });
    else await this.runner.helper('wifi-reconfigure');

    if (snapshot.wasConnected && snapshot.ssid) {
      const [prevId] = await this.findNetworkIds(snapshot.ssid);
      if (prevId === undefined) throw new Error(`Previous network "${snapshot.ssid}" is missing after restoring the configuration`);
      await this.runner.helper('wifi-select-network', [String(prevId)]);
      // select_network disables the others again; re-enable the ones that were enabled before.
      for (const n of await this.listNetworks()) {
        if (n.id === prevId) continue;
        if (snapshot.networks.find((s) => s.ssid === n.ssid)?.enabled ?? true) await this.runner.helper('wifi-enable-network', [String(n.id)]);
      }
      await this.runner.helper('wifi-dhcp-renew', [], { check: false });
    } else if (ACTIVE_STATES.includes(snapshot.wpaState)) {
      await this.runner.helper('wifi-reconnect'); // it was searching before: let it search again
    } else {
      await this.runner.helper('wifi-disconnect', [], { check: false }); // it was idle before
    }
  }

  async verifyRestored(snapshot: WifiSnapshot, failedSsid: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
    const before = snapshot.networks.filter((n) => n.ssid === failedSsid).length;
    const after = (await this.listNetworks()).filter((n) => n.ssid === failedSsid).length;
    if (after > before) return { ok: false, detail: `A temporary entry for "${failedSsid}" is still configured` };

    const deadline = this.clock.monoNow() + timeoutMs;
    let link = await this.getLink();
    let renewed = false;
    while (this.clock.monoNow() < deadline) {
      if (snapshot.wasConnected) {
        if (link.state === 'connected' && link.ssid === snapshot.ssid) return { ok: true, detail: `Reconnected to ${snapshot.ssid} (${link.ipAddress})` };
        if (!renewed && link.state === 'connecting' && link.ssid === snapshot.ssid) {
          // Associated again but no lease yet: nudge networkd once.
          renewed = true;
          await this.runner.helper('wifi-dhcp-renew', [], { check: false });
        }
      } else if (!(link.state === 'connected' && link.ssid === failedSsid)) {
        return { ok: true, detail: 'Station back to its previous idle state' };
      }
      await sleep(this.pollMs);
      link = await this.getLink();
    }
    return { ok: false, detail: snapshot.wasConnected ? `Previous network "${snapshot.ssid}" did not reconnect` : `Still connected to "${failedSsid}"` };
  }

  // ------------------------------------------------------------------ user actions

  async disconnect(): Promise<void> {
    this.assertWritable();
    await this.runner.helper('wifi-disconnect');
  }

  async forget(ssid: string): Promise<void> {
    this.assertWritable();
    const ids = await this.findNetworkIds(ssid);
    if (!ids.length) return;
    for (const id of ids) await this.runner.helper('wifi-remove-network', [String(id)]);
    await this.runner.helper('wifi-save-config');
  }

  async setPriority(ssid: string, _ref: string | null, priority: number): Promise<void> {
    this.assertWritable();
    const ids = await this.findNetworkIds(ssid);
    if (!ids.length) return;
    for (const id of ids) await this.runner.helper('wifi-set-priority', [String(id), String(priority)]);
    await this.runner.helper('wifi-save-config');
  }

  async setAutoConnect(ssid: string, _ref: string | null, enabled: boolean): Promise<void> {
    this.assertWritable();
    const ids = await this.findNetworkIds(ssid);
    if (!ids.length) return;
    for (const id of ids) await this.runner.helper(enabled ? 'wifi-enable-network' : 'wifi-disable-network', [String(id)]);
    await this.runner.helper('wifi-save-config');
  }

  /** TCP connect bound to the wlan0 address: reflects the external link, never the local AP. */
  async probeInternet(link: WifiLinkInfo): Promise<InternetStatusDto> {
    if (link.state !== 'connected' || !link.ipAddress) return { status: 'unknown', checkedAt: nowIso(), latencyMs: null };
    for (const target of this.config.network.internetCheckTargets) {
      const latency = await tcpProbe(target.host, target.port, link.ipAddress, 3000);
      if (latency !== null) return { status: 'available', checkedAt: nowIso(), latencyMs: latency };
    }
    return { status: 'unavailable', checkedAt: nowIso(), latencyMs: null };
  }
}

function tcpProbe(host: string, port: number, localAddress: string, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const started = systemClock.monoNow();
    const socket = net.connect({ host, port, localAddress, timeout: timeoutMs });
    const done = (value: number | null) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(Math.round(systemClock.monoNow() - started)));
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}
