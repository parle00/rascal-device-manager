import { channelToFrequency } from '@shared/network';
import { deriveWpaPsk } from '../../utils/crypto';
import { nowIso } from '../../utils/time';
import type {
  CommitOptions,
  ConnectPhase,
  InternetProbeOutcome,
  ConnectTimings,
  IWifiProvider,
  ProviderConnectOutcome,
  WifiConnectParams,
  WifiConnectProgressStage,
  WifiConnectSession,
  WifiLinkInfo,
  WifiScanResult,
  WifiSnapshot,
} from '../interfaces';
import { MOCK_GLOBAL_WRONG_PASSWORD, type MockEnvironment, type MockNetworkDef, type MockWpaNetwork } from './MockEnvironment';

const MAC = 'dc:a6:32:4b:7e:91';
const jitter = (base: number, spread = 3) => base + Math.round((Math.random() * 2 - 1) * spread);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Simulates wpa_supplicant (in-memory network list + persistent config file) and
 * systemd-networkd DHCP on wlan0. Never touches the host machine.
 */
export class MockWifiProvider implements IWifiProvider {
  readonly interfaceName: string;
  private readonly pskCache = new Map<string, string>();

  constructor(
    readonly env: MockEnvironment,
    interfaceName: string,
  ) {
    this.interfaceName = interfaceName;
  }

  async initialize(): Promise<void> {
    let disk = this.env.readWpaDisk();
    if (!disk) {
      // Fresh mock device: mirrors the saved network seeded into SQLite (see container.ts).
      disk = [{ ssid: 'Rascal-Home', priority: 1, enabled: true, hidden: false, secret: await deriveWpaPsk('rascal1234', 'Rascal-Home') }];
      this.env.writeWpaDisk(disk);
    }
    this.env.wpaLive = clone(disk);
  }

  async dispose(): Promise<void> {}

  async scan(signal?: AbortSignal): Promise<WifiScanResult[]> {
    await this.env.delay(2500, signal);
    this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-SCAN-RESULTS`);
    return this.env.networks
      .filter((n) => n.baseSignal > -89 || Math.random() > 0.4)
      .map((n) => ({
        ssid: n.hidden ? '' : n.ssid,
        bssid: n.bssid,
        signalDbm: jitter(n.baseSignal),
        frequencyMhz: channelToFrequency(n.channel, n.band),
        security: n.security,
      }));
  }

  async getLink(): Promise<WifiLinkInfo> {
    const st = this.env.station;
    const net = st.network;
    const base: WifiLinkInfo = {
      state: 'disconnected',
      macAddress: MAC,
      ssid: null,
      bssid: null,
      frequencyMhz: null,
      signalDbm: null,
      security: null,
      ipAddress: st.ipAddress,
      prefixLength: st.ipAddress ? 24 : null,
      gateway: null,
      dnsServers: [],
      linkSpeedMbps: null,
      connectedSince: null,
      addressAcquiredAt: st.ipAddress ? st.addressAcquiredAt : null,
      addressAcquiredMono: st.ipAddress ? st.addressAcquiredMono : null,
    };
    if (!net) return base;
    return {
      ...base,
      state: st.ipAddress ? 'connected' : 'connecting',
      ssid: net.ssid,
      bssid: net.bssid,
      frequencyMhz: channelToFrequency(net.channel, net.band),
      signalDbm: jitter(net.baseSignal, 2),
      security: net.security,
      gateway: st.ipAddress ? `${net.subnet}.1` : null,
      dnsServers: st.ipAddress ? [`${net.subnet}.1`] : [],
      linkSpeedMbps: net.band === '5GHz' ? 433 : net.baseSignal > -60 ? 72 : 39,
      connectedSince: st.connectedSince,
    };
  }

  async snapshot(): Promise<WifiSnapshot> {
    const link = await this.getLink();
    return {
      takenAt: nowIso(),
      wasConnected: link.state === 'connected',
      wpaState: this.env.station.wpaState,
      ssid: link.ssid,
      bssid: link.bssid,
      frequencyMhz: link.frequencyMhz,
      ipAddress: link.ipAddress,
      networks: this.env.wpaLive.filter((n) => !n.temp).map((n) => ({ ssid: n.ssid, priority: n.priority, enabled: n.enabled, hidden: n.hidden })),
      configBackupId: this.env.backupWpaDisk(),
    };
  }

  async suspend(): Promise<void> {
    await this.env.delay(500);
    const st = this.env.station;
    if (st.network) this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-DISCONNECTED bssid=${st.network.bssid} reason=3 locally_generated=1`);
    st.network = null;
    st.connectedSince = null;
    st.suspended = true;
    st.wpaState = 'DISCONNECTED';
    // ip -4 addr flush dev wlan0: a stale address must never look like a new lease.
    st.ipAddress = null;
    st.addressAcquiredAt = null;
    st.addressAcquiredMono = null;
    this.env.mark('wifi:suspend');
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

  private async secretMatches(net: MockNetworkDef, secret: string, passphraseHint?: string): Promise<boolean> {
    if (net.security === 'open') return true;
    if (net.behavior === 'rollback_fault') return false;
    if (passphraseHint === MOCK_GLOBAL_WRONG_PASSWORD || secret === MOCK_GLOBAL_WRONG_PASSWORD) return false;
    return secret === net.password || secret === (await this.expectedPsk(net));
  }

  /**
   * Waits for a simulated phase. If the phase takes longer than its budget, waits for the budget
   * and reports a phase timeout — the same semantics as LinuxWifiProvider.
   */
  private async phase(durationMs: number, budgetMs: number, signal: AbortSignal): Promise<boolean> {
    const scaled = Math.max(1, Math.round(durationMs / this.env.speed));
    if (scaled > budgetMs) {
      await this.env.delay(budgetMs * this.env.speed, signal);
      return false;
    }
    await this.env.delay(durationMs, signal);
    return true;
  }

  private timeout(phase: ConnectPhase, budgetMs: number, timings: ConnectTimings): ProviderConnectOutcome {
    const secs = Math.round((budgetMs * this.env.speed) / 1000);
    const what = phase === 'association' ? 'Association' : phase === 'authentication' ? 'Authentication' : 'DHCP';
    if (phase === 'dhcp') {
      return { ok: false, reason: 'connection_failed', phase, timings, message: `Connected to the access point but no IP address was assigned within the ${secs} s DHCP budget.` };
    }
    return { ok: false, reason: 'timeout', phase, timings, message: `${what} did not complete within its ${secs} s budget.` };
  }

  async connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome> {
    const { signal, budgets } = params;
    const timings: ConnectTimings = { associationMs: null, authenticationMs: null, dhcpMs: null, handshakeAttempts: 0, scanCycles: 1, states: [] };
    const sim = (ms: number) => Math.round(ms);
    const st = this.env.station;
    const cred = params.credential;

    // Never modify the existing entry for this SSID here: add a temporary one next to it.
    let entry: MockWpaNetwork | undefined;
    if (cred.kind === 'stored') {
      entry = this.env.wpaLive.find((n) => n.ssid === params.ssid && !n.temp);
      if (!entry) return { ok: false, reason: 'connection_failed', message: 'No stored credentials for this network. Please enter the password.' };
    } else {
      entry = {
        ssid: params.ssid,
        priority: params.priority,
        enabled: true,
        hidden: params.hidden,
        secret: cred.kind === 'psk' ? cred.pskHex : cred.kind === 'passphrase' ? cred.passphrase : '',
        temp: true,
      };
      this.env.wpaLive.push(entry);
    }
    // select_network: every other network is temporarily disabled in memory.
    for (const n of this.env.wpaLive) n.enabled = n === entry;
    st.suspended = false;

    onProgress('connecting', `Associating with ${params.ssid}`);
    this.env.mark(`wifi:connect:${params.ssid}`);
    st.wpaState = 'ASSOCIATING';
    if (!(await this.phase(1400, budgets.associationMs, signal))) return this.timeout('association', budgets.associationMs, timings);
    timings.associationMs = sim(1400);

    const net = this.findNetwork(params.ssid, params.hidden);
    if (!net || net.behavior === 'unreachable') {
      await this.env.delay(2500, signal);
      st.wpaState = 'SCANNING';
      this.env.log('wpa_supplicant', 'warn', `${this.interfaceName}: CTRL-EVENT-NETWORK-NOT-FOUND ssid="${params.ssid}"`);
      return { ok: false, reason: 'network_unavailable', message: `The network "${params.ssid}" could not be reached.` };
    }

    if (net.security !== 'open') {
      onProgress('authenticating', 'Performing WPA handshake');
      st.wpaState = '4WAY_HANDSHAKE';
      timings.handshakeAttempts = 1;
      const authMs = net.authDelayMs ?? 1600;
      if (!(await this.phase(authMs, budgets.authenticationMs, signal))) {
        st.wpaState = 'DISCONNECTED';
        return this.timeout('authentication', budgets.authenticationMs, timings);
      }
      timings.authenticationMs = sim(authMs);
      const hint = cred.kind === 'psk' ? cred.passphrase : undefined;
      if (net.behavior === 'rollback_fault') this.env.faults.failRestores = 2;
      if (!(await this.secretMatches(net, entry.secret, hint))) {
        st.wpaState = 'DISCONNECTED';
        this.env.log('wpa_supplicant', 'warn', `${this.interfaceName}: CTRL-EVENT-SSID-TEMP-DISABLED ssid="${net.ssid}" auth_failures=1 duration=10 reason=WRONG_KEY`);
        return { ok: false, reason: 'incorrect_password', message: 'Authentication failed. The password is incorrect.' };
      }
    }

    st.network = net;
    st.connectedSince = nowIso();
    st.wpaState = 'COMPLETED';
    this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: CTRL-EVENT-CONNECTED - Connection to ${net.bssid} completed`);
    onProgress('obtaining_ip', 'Requesting an IP address via DHCP');
    const dhcpMs = net.dhcpDelayMs ?? 1800;
    if (!(await this.phase(dhcpMs, budgets.dhcpMs, signal))) return this.timeout('dhcp', budgets.dhcpMs, timings);
    timings.dhcpMs = sim(dhcpMs);

    if (net.behavior === 'dhcp_failure') {
      await this.env.delay(2000, signal);
      this.env.log('systemd-networkd', 'warn', `${this.interfaceName}: DHCPv4 client: no lease received`);
      return { ok: false, reason: 'connection_failed', message: 'Connected to the access point but no IP address was assigned (DHCP timeout).' };
    }

    st.ipAddress = `${net.subnet}.${100 + Math.floor(Math.random() * 100)}`;
    st.addressAcquiredAt = nowIso();
    st.addressAcquiredMono = this.env.clock.monoNow();
    this.env.log('systemd-networkd', 'info', `${this.interfaceName}: DHCPv4 address ${st.ipAddress}/24, gateway ${net.subnet}.1`);
    return { ok: true, link: await this.getLink(), session: { ssid: net.ssid, networkRef: `mock:${net.ssid}` }, timings };
  }

  async commit(session: WifiConnectSession, options: CommitOptions, snapshot: WifiSnapshot): Promise<{ providerRef: string | null }> {
    const live = this.env.wpaLive;
    const current = live.find((n) => n.ssid === session.ssid && n.temp) ?? live.find((n) => n.ssid === session.ssid);
    if (!current) throw new Error('Connected network entry disappeared');
    // Only now, after authentication + DHCP succeeded, replace the old entry for this SSID.
    this.env.wpaLive = live.filter((n) => n === current || n.ssid !== session.ssid);
    current.temp = false;
    current.priority = options.priority;
    current.enabled = true;
    // select_network disabled everything else in memory: restore the previous flags.
    for (const n of this.env.wpaLive) {
      if (n === current) continue;
      n.enabled = snapshot.networks.find((s) => s.ssid === n.ssid)?.enabled ?? true;
    }
    if (!options.autoConnect) current.enabled = false;
    if (options.persist) this.env.writeWpaDisk(this.env.wpaLive);
    this.env.mark('wifi:commit');
    return { providerRef: session.networkRef };
  }

  async abort(): Promise<void> {
    const st = this.env.station;
    st.network = null;
    st.connectedSince = null;
    st.ipAddress = null;
    st.addressAcquiredAt = null;
    st.addressAcquiredMono = null;
    st.wpaState = 'DISCONNECTED';
    st.suspended = true;
    this.env.mark('wifi:abort');
  }

  /** Restores wpa-wlan0.conf from a backup and re-reads it (wpa_cli reconfigure). */
  async restoreFromBackup(backupId: string | null, reconnectSsid: string | null): Promise<void> {
    await this.env.delay(900);
    if (this.env.faults.failRestores > 0) {
      this.env.faults.failRestores--;
      this.env.log('wpa_supplicant', 'error', `${this.interfaceName}: control interface not responding (simulated fault)`);
      throw new Error('wpa_supplicant did not respond (simulated fault)');
    }
    const disk = (backupId ? this.env.readWpaBackup(backupId) : null) ?? this.env.readWpaDisk() ?? [];
    this.env.writeWpaDisk(disk);
    this.env.wpaLive = clone(disk);
    this.env.mark('wifi:restore');
    const net = reconnectSsid ? this.env.networks.find((n) => n.ssid === reconnectSsid) : undefined;
    const known = reconnectSsid ? this.env.wpaLive.find((n) => n.ssid === reconnectSsid) : undefined;
    const st = this.env.station;
    if (net && known) {
      st.network = net;
      st.connectedSince = nowIso();
      st.ipAddress = `${net.subnet}.${100 + Math.floor(Math.random() * 100)}`;
      st.addressAcquiredAt = nowIso();
      st.addressAcquiredMono = this.env.clock.monoNow();
      st.wpaState = 'COMPLETED';
      st.suspended = false;
      this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: restored previous network "${net.ssid}"`);
    }
  }

  async restore(snapshot: WifiSnapshot): Promise<void> {
    await this.restoreFromBackup(snapshot.configBackupId, snapshot.wasConnected ? snapshot.ssid : null);
  }

  async verifyRestored(snapshot: WifiSnapshot, failedSsid: string): Promise<{ ok: boolean; detail: string }> {
    const link = await this.getLink();
    // reconfigure re-reads the config file, so the restored state must equal the backed-up file.
    const backup = (snapshot.configBackupId ? this.env.readWpaBackup(snapshot.configBackupId) : null) ?? [];
    const key = (n: { ssid: string; priority: number; enabled: boolean }) => `${n.ssid}:${n.priority}:${n.enabled}`;
    const live = this.env.wpaLive.map(key).sort().join('|');
    const expected = backup.map(key).sort().join('|');
    if (live !== expected) return { ok: false, detail: 'Saved network configuration differs from the backup' };
    if (snapshot.wasConnected) {
      return link.state === 'connected' && link.ssid === snapshot.ssid
        ? { ok: true, detail: `Reconnected to ${snapshot.ssid}` }
        : { ok: false, detail: `Previous network "${snapshot.ssid}" was not restored` };
    }
    return link.state === 'connected' && link.ssid === failedSsid ? { ok: false, detail: 'Still connected to the failed network' } : { ok: true, detail: 'Station idle as before' };
  }

  async disconnect(): Promise<void> {
    const net = this.env.station.network;
    await this.suspend();
    if (net) this.env.log('wpa_supplicant', 'info', `${this.interfaceName}: disconnected by user`);
  }

  async forget(ssid: string): Promise<void> {
    this.env.wpaLive = this.env.wpaLive.filter((n) => n.ssid !== ssid);
    this.env.writeWpaDisk(this.env.wpaLive);
  }

  async setPriority(ssid: string, _ref: string | null, priority: number): Promise<void> {
    for (const n of this.env.wpaLive) if (n.ssid === ssid) n.priority = priority;
    this.env.writeWpaDisk(this.env.wpaLive);
  }

  async setAutoConnect(ssid: string, _ref: string | null, enabled: boolean): Promise<void> {
    for (const n of this.env.wpaLive) if (n.ssid === ssid) n.enabled = enabled;
    this.env.writeWpaDisk(this.env.wpaLive);
  }

  async probeInternet(link: WifiLinkInfo): Promise<InternetProbeOutcome> {
    await this.env.delay(700);
    const base = { latencyMs: null, clockSkewSuspected: false, limitedHint: false, probes: [] as InternetProbeOutcome['probes'] };
    if (link.state !== 'connected' || !link.ipAddress) return { ...base, status: 'not_ready', detail: 'no IPv4 address on wlan0 yet' };
    // Re-read: the network may have changed while this probe was "in flight".
    const st = this.env.station;
    const net = st.network;
    if (!net || st.ipAddress !== link.ipAddress) return { ...base, status: 'not_ready', detail: 'link changed during the probe' };
    const sinceLease = st.addressAcquiredMono === null ? Infinity : this.env.clock.monoNow() - st.addressAcquiredMono;
    if (net.internetDelayMs && sinceLease < net.internetDelayMs / this.env.speed) {
      return { ...base, status: 'not_ready', detail: 'default route via wlan0 not installed yet' };
    }
    if (this.env.faults.internetDown || net.behavior !== 'normal') {
      const dnsOk = net.behavior === 'no_internet';
      return {
        ...base,
        status: 'unavailable',
        detail: dnsOk ? 'DNS answers but no Internet host is reachable' : 'no probe succeeded',
        limitedHint: dnsOk,
        probes: [
          { name: 'tcp:1.1.1.1:443', ok: false, latencyMs: null, error: 'ETIMEDOUT' },
          { name: 'dns:connectivity-check.ubuntu.com', ok: dnsOk, latencyMs: dnsOk ? 8 : null, error: dnsOk ? null : 'ETIMEOUT' },
        ],
      };
    }
    const latency = 14 + Math.round(Math.random() * 30);
    return { ...base, status: 'available', latencyMs: latency, detail: null, probes: [{ name: 'tcp:1.1.1.1:443', ok: true, latencyMs: latency, error: null }] };
  }
}
