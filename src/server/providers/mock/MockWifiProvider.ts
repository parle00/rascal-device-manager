import type { InternetStatusDto } from '@shared/types';
import { channelToFrequency } from '@shared/network';
import { deriveWpaPsk } from '../../utils/crypto';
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
import { MOCK_GLOBAL_WRONG_PASSWORD, type MockEnvironment, type MockNetworkDef } from './MockEnvironment';

const MAC = 'dc:a6:32:4b:7e:91';

const jitter = (base: number, spread = 3) => base + Math.round((Math.random() * 2 - 1) * spread);

/**
 * Simulates wpa_supplicant + systemd-networkd behaviour on wlan0.
 * Never touches the host machine.
 */
export class MockWifiProvider implements IWifiProvider {
  readonly interfaceName: string;
  private readonly pskCache = new Map<string, string>();

  constructor(
    private readonly env: MockEnvironment,
    interfaceName: string,
  ) {
    this.interfaceName = interfaceName;
  }

  async initialize(): Promise<void> {
    const stored = this.env.loadSetting<Record<string, string>>('mock.wifi.credentials') ?? {};
    for (const [ssid, secret] of Object.entries(stored)) this.env.storedCredentials.set(ssid, secret);
  }

  async dispose(): Promise<void> {}

  async scan(signal?: AbortSignal): Promise<WifiScanResult[]> {
    await this.env.delay(2500, signal);
    this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-SCAN-RESULTS`);
    return this.env.networks
      .filter((n) => n.baseSignal > -89 || Math.random() > 0.4) // weak networks flicker in and out
      .map((n) => ({
        ssid: n.hidden ? '' : n.ssid,
        bssid: n.bssid,
        signalDbm: jitter(n.baseSignal),
        frequencyMhz: channelToFrequency(n.channel, n.band),
        security: n.security,
      }));
  }

  async getLink(): Promise<WifiLinkInfo> {
    const net = this.env.station.network;
    if (!net) {
      return {
        state: 'disconnected',
        macAddress: MAC,
        ssid: null,
        bssid: null,
        frequencyMhz: null,
        signalDbm: null,
        security: null,
        ipAddress: null,
        prefixLength: null,
        gateway: null,
        dnsServers: [],
        linkSpeedMbps: null,
        connectedSince: null,
      };
    }
    return {
      state: 'connected',
      macAddress: MAC,
      ssid: net.ssid,
      bssid: net.bssid,
      frequencyMhz: channelToFrequency(net.channel, net.band),
      signalDbm: jitter(net.baseSignal, 2),
      security: net.security,
      ipAddress: `${net.subnet}.${this.env.station.ipSuffix}`,
      prefixLength: 24,
      gateway: `${net.subnet}.1`,
      dnsServers: [`${net.subnet}.1`],
      linkSpeedMbps: net.band === '5GHz' ? 433 : net.baseSignal > -60 ? 72 : 39,
      connectedSince: this.env.station.connectedSince,
    };
  }

  private findNetwork(ssid: string, hidden: boolean): MockNetworkDef | undefined {
    return this.env.networks.find((n) => n.ssid === ssid && (hidden || !n.hidden));
  }

  private async expectedPsk(net: MockNetworkDef): Promise<string> {
    let psk = this.pskCache.get(net.ssid);
    if (!psk) {
      psk = await deriveWpaPsk(net.password!, net.ssid);
      this.pskCache.set(net.ssid, psk);
    }
    return psk;
  }

  private async credentialMatches(net: MockNetworkDef, params: WifiConnectParams): Promise<boolean> {
    if (net.security === 'open') return true;
    const cred = params.credential;
    switch (cred.kind) {
      case 'open':
        return false;
      case 'passphrase':
        return cred.passphrase !== MOCK_GLOBAL_WRONG_PASSWORD && cred.passphrase === net.password;
      case 'psk':
        if (cred.passphrase === MOCK_GLOBAL_WRONG_PASSWORD) return false;
        return cred.pskHex === (await this.expectedPsk(net));
      case 'stored': {
        const stored = this.env.storedCredentials.get(net.ssid);
        return !!stored && (stored === net.password || stored === (await this.expectedPsk(net)));
      }
    }
  }

  async connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome> {
    const { signal } = params;
    const previous = this.env.station.network;
    // Selecting another network drops the current association, like wpa_cli select_network.
    this.env.station.network = null;
    this.env.station.connectedSince = null;
    if (previous) this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-DISCONNECTED bssid=${previous.bssid} reason=3 locally_generated=1`);

    onProgress('connecting', `Associating with ${params.ssid}`);
    await this.env.delay(1400, signal);

    const net = this.findNetwork(params.ssid, params.hidden);
    if (!net || net.behavior === 'unreachable') {
      await this.env.delay(2500, signal);
      this.env.log('wpa_supplicant', 'warn', `${this.interfaceName}: CTRL-EVENT-NETWORK-NOT-FOUND ssid="${params.ssid}"`);
      return { ok: false, reason: 'network_unavailable', message: `The network "${params.ssid}" could not be reached.` };
    }

    if (net.security !== 'open') {
      onProgress('authenticating', 'Performing WPA handshake');
      await this.env.delay(1600, signal);
      if (!(await this.credentialMatches(net, params))) {
        this.env.log('wpa_supplicant', 'warn', `${this.interfaceName}: CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid="${net.ssid}" auth_failures=1 duration=10 reason=WRONG_KEY`);
        return { ok: false, reason: 'incorrect_password', message: 'Authentication failed. The password is incorrect.' };
      }
    }

    this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-CONNECTED - Connection to ${net.bssid} completed`);
    onProgress('obtaining_ip', 'Requesting an IP address via DHCP');
    await this.env.delay(1800, signal);

    if (net.behavior === 'dhcp_failure') {
      await this.env.delay(2000, signal);
      this.env.log('systemd-networkd', 'warn', `${this.interfaceName}: DHCPv4 client: no lease received`);
      return { ok: false, reason: 'connection_failed', message: 'Connected to the access point but no IP address was assigned (DHCP timeout).' };
    }

    this.env.station.network = net;
    this.env.station.connectedSince = nowIso();
    this.env.station.ipSuffix = 100 + Math.floor(Math.random() * 100);
    this.env.station.disconnectedByUser = false;
    this.env.log('systemd-networkd', 'info', `${this.interfaceName}: DHCPv4 address ${net.subnet}.${this.env.station.ipSuffix}/24, gateway ${net.subnet}.1`);

    if (params.persist && params.credential.kind !== 'stored') {
      const cred = params.credential;
      const secret = cred.kind === 'psk' ? cred.pskHex : cred.kind === 'passphrase' ? cred.passphrase : '';
      this.env.storedCredentials.set(net.ssid, secret);
      this.persistCredentials();
    }
    return { ok: true, link: await this.getLink(), providerRef: `mock:${net.ssid}` };
  }

  async disconnect(): Promise<void> {
    await this.env.delay(600);
    const net = this.env.station.network;
    this.env.station.network = null;
    this.env.station.connectedSince = null;
    this.env.station.disconnectedByUser = true;
    if (net) this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-DISCONNECTED bssid=${net.bssid} reason=3 locally_generated=1`);
  }

  async snapshot(): Promise<WifiSnapshot> {
    const net = this.env.station.network;
    return { ssid: net?.ssid ?? null, providerRef: net ? `mock:${net.ssid}` : null, data: { ipSuffix: this.env.station.ipSuffix } };
  }

  async restore(snapshot: WifiSnapshot): Promise<void> {
    await this.env.delay(900);
    const net = snapshot.ssid ? this.env.networks.find((n) => n.ssid === snapshot.ssid) : undefined;
    if (net) {
      this.env.station.network = net;
      this.env.station.connectedSince = nowIso();
      this.env.station.ipSuffix = Number(snapshot.data.ipSuffix) || 120;
      this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: restored previous network "${net.ssid}"`);
    } else {
      this.env.station.network = null;
      this.env.station.connectedSince = null;
    }
  }

  async forget(ssid: string): Promise<void> {
    this.env.storedCredentials.delete(ssid);
    this.persistCredentials();
  }

  async setPriority(): Promise<void> {}

  async setAutoConnect(): Promise<void> {}

  async probeInternet(link: WifiLinkInfo): Promise<InternetStatusDto> {
    await this.env.delay(700);
    const net = this.env.networks.find((n) => n.ssid === link.ssid);
    const available = link.state === 'connected' && !!net && net.behavior === 'normal';
    return {
      status: link.state !== 'connected' ? 'unknown' : available ? 'available' : 'unavailable',
      checkedAt: nowIso(),
      latencyMs: available ? 14 + Math.round(Math.random() * 30) : null,
    };
  }

  private persistCredentials(): void {
    this.env.saveSetting('mock.wifi.credentials', Object.fromEntries(this.env.storedCredentials));
  }
}
