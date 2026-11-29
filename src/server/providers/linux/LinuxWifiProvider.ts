import net from 'node:net';
import type { InternetStatusDto, WifiSecurity } from '@shared/types';
import type { AppConfig } from '../../config/env';
import { sleep } from '../../utils/async';
import type { CommandRunner } from '../../utils/commandRunner';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import { nowIso } from '../../utils/time';
import type {
  IWifiProvider,
  ProviderConnectOutcome,
  WifiConnectParams,
  WifiConnectProgressStage,
  WifiLinkInfo,
  WifiScanResult,
  WifiSnapshot,
} from '../interfaces';
import {
  parseDefaultGateway,
  parseIpAddrJson,
  parseIwLink,
  parseKeyValue,
  parseResolvectlDns,
  parseWpaListNetworks,
  parseWpaScanResults,
  securityFromFlags,
} from './parsers';

const toHex = (s: string) => Buffer.from(s, 'utf8').toString('hex');

/**
 * wlan0 management through wpa_supplicant (wpa_cli) and systemd-networkd.
 *
 * NOT executed during development. Every mutating call goes through the privileged
 * helper and requires LINUX_ALLOW_SYSTEM_CHANGES=true. Read-only calls are safe.
 *
 * AP+STA constraint: the radio is shared with ap0, so when wlan0 associates on a channel
 * different from the AP's, the AP must follow (see WifiService + AccessPointService).
 */
export class LinuxWifiProvider implements IWifiProvider {
  readonly interfaceName: string;
  private connectedSince: string | null = null;
  private lastBssid: string | null = null;

  constructor(
    private readonly runner: CommandRunner,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.interfaceName = config.network.wifiInterface;
  }

  private assertWritable(): void {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
  }

  async initialize(): Promise<void> {
    // Verify that the helper is reachable; failure is logged, not fatal (read-only mode still works).
    try {
      await this.runner.helper('wifi-status');
    } catch (err) {
      this.logger.warn('wpa_supplicant status unavailable via helper', { error: (err as Error).message });
    }
  }

  async dispose(): Promise<void> {}

  async scan(signal?: AbortSignal): Promise<WifiScanResult[]> {
    // Triggering a scan is harmless and does not change configuration.
    await this.runner.helper('wifi-scan', [], { check: false });
    await sleep(4000, signal);
    const { stdout } = await this.runner.helper('wifi-scan-results');
    return parseWpaScanResults(stdout);
  }

  private async status(): Promise<Record<string, string>> {
    const { stdout } = await this.runner.helper('wifi-status');
    return parseKeyValue(stdout);
  }

  private async listNetworks() {
    const { stdout } = await this.runner.helper('wifi-list-networks');
    return parseWpaListNetworks(stdout);
  }

  private async findNetworkId(ssid: string): Promise<number | null> {
    return (await this.listNetworks()).find((n) => n.ssid === ssid)?.id ?? null;
  }

  async getLink(): Promise<WifiLinkInfo> {
    const [status, addr, route, link, dns] = await Promise.all([
      this.status().catch(() => ({}) as Record<string, string>),
      this.runner.run('/usr/bin/ip', ['-j', 'addr', 'show', 'dev', this.interfaceName], { check: false }),
      this.runner.run('/usr/bin/ip', ['-j', 'route', 'show', 'default', 'dev', this.interfaceName], { check: false }),
      this.runner.run('/usr/sbin/iw', ['dev', this.interfaceName, 'link'], { check: false }),
      this.runner.run('/usr/bin/resolvectl', ['dns', this.interfaceName], { check: false }),
    ]);
    const ip = parseIpAddrJson(addr.stdout);
    const iw = parseIwLink(link.stdout);
    const wpaState = status.wpa_state ?? 'DISCONNECTED';
    const completed = wpaState === 'COMPLETED';

    if (completed && iw.bssid !== this.lastBssid) {
      this.lastBssid = iw.bssid;
      this.connectedSince = nowIso();
    } else if (!completed) {
      this.lastBssid = null;
      this.connectedSince = null;
    }

    const security: WifiSecurity | null = status.key_mgmt ? securityFromFlags(`[${status.key_mgmt}]`) : null;
    return {
      state: completed && ip.ipv4 ? 'connected' : ['ASSOCIATING', 'ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE', 'AUTHENTICATING'].includes(wpaState) || completed ? 'connecting' : 'disconnected',
      macAddress: ip.macAddress ?? status.address ?? null,
      ssid: completed ? (status.ssid ?? iw.ssid) : null,
      bssid: completed ? (status.bssid ?? iw.bssid) : null,
      frequencyMhz: completed ? Number(status.freq ?? iw.frequencyMhz) || null : null,
      signalDbm: iw.signalDbm,
      security: completed ? security : null,
      ipAddress: ip.ipv4,
      prefixLength: ip.prefixLength,
      gateway: parseDefaultGateway(route.stdout),
      dnsServers: parseResolvectlDns(dns.stdout),
      linkSpeedMbps: iw.txBitrateMbps,
      connectedSince: this.connectedSince,
    };
  }

  private keyMgmt(security: WifiSecurity, credentialKind: string): string {
    if (security === 'open') return 'NONE';
    if (security === 'wpa3-sae') return 'SAE';
    // WPA2/WPA3 transition networks are joined with WPA-PSK when we hold a derived PSK.
    if (security === 'wpa2-wpa3' && credentialKind === 'passphrase') return 'SAE';
    return 'WPA-PSK';
  }

  async connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome> {
    this.assertWritable();
    const { signal } = params;

    let id = await this.findNetworkId(params.ssid);
    if (id === null || params.credential.kind !== 'stored') {
      if (id !== null) await this.runner.helper('wifi-remove-network', [String(id)]);
      const cred = params.credential;
      if (cred.kind === 'stored') {
        return { ok: false, reason: 'connection_failed', message: 'No stored credentials for this network. Please enter the password.' };
      }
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
    await this.runner.helper('wifi-select-network', [String(id)]);

    const deadline = Date.now() + this.config.network.connectTimeoutMs;
    let sawHandshake = false;
    let handshakeFailures = 0;
    let lastState = '';
    let completedAt = 0;

    while (Date.now() < deadline) {
      await sleep(500, signal);
      const status = await this.status().catch(() => ({}) as Record<string, string>);
      const state = status.wpa_state ?? '';

      if (state === '4WAY_HANDSHAKE' || state === 'GROUP_HANDSHAKE') {
        if (!sawHandshake) onProgress('authenticating', 'Performing WPA handshake');
        sawHandshake = true;
      }
      if (lastState.endsWith('HANDSHAKE') && (state === 'DISCONNECTED' || state === 'SCANNING')) handshakeFailures++;

      const listed = (await this.listNetworks()).find((n) => n.id === id);
      if (listed?.flags.includes('TEMP-DISABLED') && sawHandshake) {
        return { ok: false, reason: 'incorrect_password', message: 'Authentication failed. The password is incorrect.' };
      }
      if (handshakeFailures >= 2) {
        return { ok: false, reason: 'incorrect_password', message: 'Authentication failed repeatedly. The password is likely incorrect.' };
      }

      if (state === 'COMPLETED') {
        if (!completedAt) {
          completedAt = Date.now();
          onProgress('obtaining_ip', 'Requesting an IP address via DHCP');
          await this.runner.helper('wifi-dhcp-renew', [], { check: false });
        }
        const link = await this.getLink();
        if (link.ipAddress) {
          if (params.persist) await this.runner.helper('wifi-save-config');
          return { ok: true, link, providerRef: params.ssid };
        }
        if (Date.now() - completedAt > 20_000) {
          return { ok: false, reason: 'connection_failed', message: 'Connected to the access point but no IP address was assigned (DHCP timeout).' };
        }
      }
      lastState = state;
    }

    if (!sawHandshake) {
      const scan = await this.runner.helper('wifi-scan-results').catch(() => null);
      const visible = scan ? parseWpaScanResults(scan.stdout).some((r) => r.ssid === params.ssid) : false;
      if (!visible) return { ok: false, reason: 'network_unavailable', message: `The network "${params.ssid}" could not be found.` };
    }
    return { ok: false, reason: 'timeout', message: 'The connection attempt timed out.' };
  }

  async disconnect(): Promise<void> {
    this.assertWritable();
    await this.runner.helper('wifi-disconnect');
  }

  async snapshot(): Promise<WifiSnapshot> {
    const status = await this.status().catch(() => ({}) as Record<string, string>);
    const networks = await this.listNetworks().catch(() => []);
    const current = networks.find((n) => n.flags.includes('CURRENT'));
    return {
      ssid: current?.ssid ?? status.ssid ?? null,
      providerRef: current?.ssid ?? null,
      data: { networkIds: networks.map((n) => n.id), currentId: current?.id ?? null },
    };
  }

  async restore(snapshot: WifiSnapshot): Promise<void> {
    this.assertWritable();
    const previousIds = new Set((snapshot.data.networkIds as number[] | undefined) ?? []);
    // Remove networks added during the failed attempt that the user did not save.
    for (const n of await this.listNetworks()) {
      if (!previousIds.has(n.id)) await this.runner.helper('wifi-remove-network', [String(n.id)], { check: false });
    }
    const currentId = snapshot.data.currentId as number | null;
    if (currentId !== null && currentId !== undefined) {
      await this.runner.helper('wifi-select-network', [String(currentId)]);
    } else {
      await this.runner.helper('wifi-disconnect', [], { check: false });
    }
    // select_network temporarily disables the others; re-enable them so auto-connect keeps working.
    await this.runner.helper('wifi-enable-network', ['all'], { check: false });
  }

  async forget(ssid: string): Promise<void> {
    this.assertWritable();
    const id = await this.findNetworkId(ssid);
    if (id === null) return;
    await this.runner.helper('wifi-remove-network', [String(id)]);
    await this.runner.helper('wifi-save-config');
  }

  async setPriority(ssid: string, _ref: string | null, priority: number): Promise<void> {
    this.assertWritable();
    const id = await this.findNetworkId(ssid);
    if (id === null) return;
    await this.runner.helper('wifi-set-priority', [String(id), String(priority)]);
    await this.runner.helper('wifi-save-config');
  }

  async setAutoConnect(ssid: string, _ref: string | null, enabled: boolean): Promise<void> {
    this.assertWritable();
    const id = await this.findNetworkId(ssid);
    if (id === null) return;
    await this.runner.helper(enabled ? 'wifi-enable-network' : 'wifi-disable-network', [String(id)]);
    await this.runner.helper('wifi-save-config');
  }

  /**
   * TCP connect to well-known resolvers, bound to the wlan0 address so the check
   * always reflects the external link — never the local AP network.
   */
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
    const started = Date.now();
    const socket = net.connect({ host, port, localAddress, timeout: timeoutMs });
    const done = (value: number | null) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(Date.now() - started));
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}
