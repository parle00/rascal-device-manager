import type { AccessPointState, ApBand, LogEntryDto, LogLevel, WifiBand, WifiSecurity } from '@shared/types';
import { channelToFrequency } from '@shared/network';
import type { ApConfig } from '../../models';
import type { SettingsRepository } from '../../repositories/SettingsRepository';
import { sleep } from '../../utils/async';
import type { Clock } from '../../utils/clock';
import type { GuardTransaction } from '../interfaces';

/**
 * Behaviour of a simulated network when the device tries to join it.
 *  - normal:              joins, Internet available
 *  - no_internet:         joins, gets an IP but has no Internet (captive portal / isolated LAN)
 *  - unreachable:         association never completes (Network Unavailable)
 *  - dhcp_failure:        authenticates but never gets an IP address (Connection Failed)
 *  - rollback_fault:      rejects the password AND makes the next two restores fail
 *                         (simulates an unresponsive wpa_supplicant → rollback failure path)
 */
export type MockBehavior = 'normal' | 'no_internet' | 'unreachable' | 'dhcp_failure' | 'rollback_fault';

export interface MockNetworkDef {
  ssid: string;
  /** For hidden networks the SSID is not broadcast; `ssid` is the real name used to join. */
  hidden?: boolean;
  bssid: string;
  channel: number;
  band: WifiBand;
  baseSignal: number;
  security: WifiSecurity;
  password?: string;
  behavior: MockBehavior;
  /** /24 prefix handed out by the simulated router, e.g. "192.168.0". */
  subnet: string;
  /** Simulated (unscaled) duration of the WPA handshake, default 1600 ms. */
  authDelayMs?: number;
  /** Simulated (unscaled) DHCP duration, default 1800 ms. */
  dhcpDelayMs?: number;
  /** Internet becomes reachable only this long (unscaled) after the lease (route/DNS settling). */
  internetDelayMs?: number;
}

/** Simulated `iw phy` channel entry. */
export interface MockRadioChannel {
  channel: number;
  frequencyMhz: number;
  disabled: boolean;
  noIr: boolean;
  radar: boolean;
  dfsState: 'usable' | 'available' | 'unavailable' | null;
  cacMs: number | null;
}

export interface MockRadio {
  dfsOffload: boolean;
  channelSwitch: boolean;
  maxConcurrentChannels: number;
  country: string;
  dfsRegion: string;
  channels: MockRadioChannel[];
}

/**
 * bcm43455: modelled on the Raspberry Pi 4 investigated on the device (BCM4345/6, brcmfmac,
 * DFS_OFFLOAD, country TR / DFS-ETSI, channel 100 usable with a 60 s CAC, #channels <= 1).
 * no-dfs: same chip without DFS offload (radar channels cannot host the AP).
 */
export function buildMockRadio(profile: 'bcm43455' | 'no-dfs'): MockRadio {
  const channels: MockRadioChannel[] = [];
  for (let ch = 1; ch <= 14; ch++) {
    channels.push({ channel: ch, frequencyMhz: ch === 14 ? 2484 : 2407 + ch * 5, disabled: ch === 14, noIr: false, radar: false, dfsState: null, cacMs: null });
  }
  for (const ch of [36, 40, 44, 48]) channels.push({ channel: ch, frequencyMhz: 5000 + ch * 5, disabled: false, noIr: false, radar: false, dfsState: null, cacMs: null });
  for (const ch of [52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140]) {
    const weather = ch >= 120 && ch <= 128;
    channels.push({ channel: ch, frequencyMhz: 5000 + ch * 5, disabled: false, noIr: true, radar: true, dfsState: 'usable', cacMs: weather ? 600_000 : 60_000 });
  }
  channels.push({ channel: 144, frequencyMhz: 5720, disabled: true, noIr: false, radar: false, dfsState: null, cacMs: null });
  for (const ch of [149, 153, 157, 161, 165]) channels.push({ channel: ch, frequencyMhz: 5000 + ch * 5, disabled: false, noIr: true, radar: false, dfsState: null, cacMs: null });
  return { dfsOffload: profile === 'bcm43455', channelSwitch: true, maxConcurrentChannels: 1, country: 'TR', dfsRegion: 'DFS-ETSI', channels };
}

/**
 * The simulated radio environment. Every scenario documented in README.md lives here.
 * A password of "wrongpassword" is always rejected regardless of network.
 */
export const MOCK_NETWORKS: MockNetworkDef[] = [
  { ssid: 'Rascal-Home', bssid: 'a4:2b:b0:11:22:01', channel: 6, band: '2.4GHz', baseSignal: -47, security: 'wpa2-psk', password: 'rascal1234', behavior: 'normal', subnet: '192.168.0' },
  { ssid: 'Rascal-Office-5G', bssid: 'f0:9f:c2:33:44:02', channel: 36, band: '5GHz', baseSignal: -61, security: 'wpa2-wpa3', password: 'office2024!', behavior: 'normal', subnet: '10.20.30' },
  { ssid: 'CoffeeCorner_Guest', bssid: '00:1d:7e:55:66:03', channel: 11, band: '2.4GHz', baseSignal: -69, security: 'open', behavior: 'no_internet', subnet: '172.16.4' },
  { ssid: 'Lab-IoT', bssid: 'b8:27:eb:77:88:04', channel: 1, band: '2.4GHz', baseSignal: -58, security: 'wpa3-sae', password: 'iot-lab-2024', behavior: 'normal', subnet: '192.168.50' },
  { ssid: 'Neighbor-Network', bssid: '9c:3d:cf:99:aa:05', channel: 1, band: '2.4GHz', baseSignal: -78, security: 'wpa2-psk', password: 'n31ghb0r-s3cret', behavior: 'normal', subnet: '192.168.1' },
  { ssid: 'TP-Link_8A3F', bssid: '50:c7:bf:8a:3f:06', channel: 6, band: '2.4GHz', baseSignal: -82, security: 'wpa-wpa2-psk', password: 'tplink8a3f', behavior: 'dhcp_failure', subnet: '192.168.0' },
  { ssid: 'Workshop-Printer', bssid: 'ec:b1:d7:12:34:07', channel: 6, band: '2.4GHz', baseSignal: -66, security: 'open', behavior: 'no_internet', subnet: '192.168.223' },
  { ssid: 'Corporate-WLAN', bssid: '00:3a:98:ab:cd:08', channel: 44, band: '5GHz', baseSignal: -72, security: 'wpa2-enterprise', behavior: 'normal', subnet: '10.0.0' },
  { ssid: 'Radar-Zone-5G', bssid: '34:97:f6:de:ad:09', channel: 124, band: '5GHz', baseSignal: -74, security: 'wpa2-psk', password: 'radar-zone', behavior: 'normal', subnet: '192.168.10' },
  { ssid: 'FarAway-AP', bssid: 'c0:25:e9:fa:12:0a', channel: 13, band: '2.4GHz', baseSignal: -90, security: 'wpa2-psk', password: 'faraway123', behavior: 'unreachable', subnet: '192.168.2' },
  { ssid: 'Rollback-Fail-Test', bssid: '06:aa:bb:cc:dd:0c', channel: 11, band: '2.4GHz', baseSignal: -71, security: 'wpa2-psk', password: 'never-matches-1', behavior: 'rollback_fault', subnet: '192.168.99' },
  // Real-device cases from 1.1.1 testing: a DFS 5 GHz network and its 2.4 GHz sibling on the same modem.
  { ssid: 'TURKSAT-KABLONET-5G-hRQy', bssid: 'c8:3a:35:4f:21:a7', channel: 100, band: '5GHz', baseSignal: -64, security: 'wpa2-psk', password: 'kablonet-5g', behavior: 'normal', subnet: '192.168.0' },
  { ssid: 'TURKSAT-KABLONET-2.4G-hRQy', bssid: 'c8:3a:35:4f:21:a6', channel: 6, band: '2.4GHz', baseSignal: -58, security: 'wpa2-psk', password: 'kablonet-24', behavior: 'normal', subnet: '192.168.0', internetDelayMs: 7000 },
  // Real-device case from 1.1.0: authentication took 43 s, then DHCP needed time too.
  { ssid: 'Slow-Auth-AP', bssid: '0e:aa:bb:cc:dd:0d', channel: 13, band: '2.4GHz', baseSignal: -73, security: 'wpa2-psk', password: 'slow-auth-1', behavior: 'normal', subnet: '192.168.88', authDelayMs: 43_000, dhcpDelayMs: 20_000 },
  { ssid: 'Rascal-Hidden', hidden: true, bssid: '02:11:32:aa:bb:0b', channel: 3, band: '2.4GHz', baseSignal: -63, security: 'wpa2-psk', password: 'hidden-pass', behavior: 'normal', subnet: '192.168.77' },
];

export const MOCK_GLOBAL_WRONG_PASSWORD = 'wrongpassword';

const DEFAULT_AP_CONFIG: ApConfig = {
  ssid: 'Rascal-Device',
  security: 'wpa2-psk',
  passphrase: 'rascal-setup-2024',
  ipAddress: '192.168.1.1',
  subnetMask: '255.255.255.0',
  dhcpStart: '192.168.1.10',
  dhcpEnd: '192.168.1.200',
  channel: 6,
  band: '2.4GHz',
  countryCode: 'TR',
};

export interface MockClientDef {
  macAddress: string;
  ipSuffix: number;
  hostname: string | null;
  baseSignal: number | null;
  /** Seconds after AP start the client associated. */
  joinOffset: number;
  /** Lease present but station no longer associated. */
  stale?: boolean;
}

export const MOCK_CLIENTS: MockClientDef[] = [
  { macAddress: '3c:22:fb:4e:10:aa', ipSuffix: 23, hostname: 'iPhone', baseSignal: -42, joinOffset: 30 },
  { macAddress: 'a8:5e:45:91:0c:3d', ipSuffix: 57, hostname: 'DESKTOP-7Q2LM9K', baseSignal: -55, joinOffset: 300 },
  { macAddress: 'da:a1:19:6f:2e:81', ipSuffix: 112, hostname: null, baseSignal: -67, joinOffset: 1200 },
  { macAddress: 'b0:be:83:20:77:1c', ipSuffix: 140, hostname: 'galaxy-tab-s7', baseSignal: null, joinOffset: 0, stale: true },
];

interface StationState {
  network: MockNetworkDef | null;
  connectedSince: string | null;
  ipAddress: string | null;
  addressAcquiredAt: string | null;
  addressAcquiredMono: number | null;
  /** True after a controlled/user disconnect: the simulated supplicant will not reconnect by itself. */
  suspended: boolean;
  wpaState: string;
}

/** A network entry as wpa_supplicant holds it (credential = PSK hex or SAE passphrase). */
export interface MockWpaNetwork {
  ssid: string;
  priority: number;
  enabled: boolean;
  hidden: boolean;
  secret: string;
  /** Added during a connection attempt, not yet committed. */
  temp?: boolean;
}

interface ApState {
  /** Persistent configuration; `channel` is the user's default channel (explicit requests only). */
  config: ApConfig;
  state: AccessPointState;
  startedAt: number;
  /** Physical radio channel (what iw reports). */
  runtimeChannel: number;
  runtimeBand: ApBand;
  /** What `hostapd_cli status` reports: only updated when hostapd (re)starts. */
  hostapdChannel: number;
  /** Channel in hostapd-ap0.conf: written on start / by the guard's drift sync. */
  hostapdConfChannel: number;
  ipAssigned: boolean;
  dhcpActive: boolean;
  /** Root-owned override (expiry on the monotonic clock) written for panel-requested channel moves. */
  channelOverride: { channel: number; band: ApBand; expiresMono: number } | null;
  /** Where the start-up script took the channel from on the last start. */
  channelSource: 'override' | 'sta' | 'default';
}

export interface MockFaults {
  /** Number of upcoming Wi-Fi restores (service or guard) that will throw. */
  failRestores: number;
  /** Next AP restart leaves ap0 without its IP address (DHCP unusable). */
  apIpMissingOnce: boolean;
  /** Every AP restart leaves ap0 without its IP address (persistent fault). */
  apIpMissingAlways: boolean;
  /** Radar is detected during the next DFS Channel Availability Check. */
  radarDuringCac: boolean;
  /** Upstream Internet outage (the Wi-Fi link stays up). */
  internetDown: boolean;
}

/** Persisted form of a guard transaction (mirrors /var/lib/rascal-helper/transaction). */
export interface MockStoredTxn extends Omit<GuardTransaction, 'timeoutSeconds'> {
  bootId: string;
  deadlineMono: number;
}

export class MockEnvironment {
  readonly networks = MOCK_NETWORKS;
  readonly station: StationState = { network: null, connectedSince: null, ipAddress: null, addressAcquiredAt: null, addressAcquiredMono: null, suspended: false, wpaState: 'DISCONNECTED' };
  readonly ap: ApState;
  bootedAt = Date.now() - 3 * 86400_000 - 4 * 3600_000 - 17 * 60_000;
  /** In-memory supplicant network list (what `wpa_cli list_networks` would show). */
  wpaLive: MockWpaNetwork[] = [];
  readonly faults: MockFaults = { failRestores: 0, apIpMissingOnce: false, apIpMissingAlways: false, radarDuringCac: false, internetDown: false };
  radio: MockRadio = buildMockRadio('bcm43455');
  /** What `hostapd_cli status` reports as state: ENABLED, DFS (CAC running) or DISABLED. */
  hostapdState: 'ENABLED' | 'DFS' | 'DISABLED' = 'ENABLED';
  /** Number of simulated `systemctl restart rascal-ap` (to detect restart loops). */
  apRestarts = 0;
  /** Event order, used by tests to assert the sequence of radio operations. */
  readonly timeline: string[] = [];
  private readonly logs: LogEntryDto[] = [];
  private logSeq = 0;

  constructor(
    readonly speed: number,
    private readonly settings: SettingsRepository,
    readonly clock: Clock,
    radioProfile: 'bcm43455' | 'no-dfs' = 'bcm43455',
  ) {
    this.radio = buildMockRadio(radioProfile);
    const config = settings.get<ApConfig>('mock.ap.config') ?? DEFAULT_AP_CONFIG;
    this.ap = {
      config,
      state: 'active',
      startedAt: this.bootedAt + 20_000,
      runtimeChannel: config.channel,
      runtimeBand: config.band,
      hostapdChannel: config.channel,
      hostapdConfChannel: config.channel,
      ipAssigned: true,
      dhcpActive: true,
      channelOverride: null,
      channelSource: 'default',
    };
    this.seedLogs();
  }

  // --- simulated root network lock (flock /run/rascal-helper/network.lock) -------------
  private lockTail: Promise<void> = Promise.resolve();
  /** Holders + waiters, updated synchronously (like flock: busy as soon as someone asked). */
  private lockUsers = 0;

  get networkLockHeld(): boolean {
    return this.lockUsers > 0;
  }

  /** Waits for the lock (helper behaviour: flock -w). */
  async withNetworkLock<T>(fn: () => Promise<T>): Promise<T> {
    this.lockUsers++;
    const prev = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((r) => (release = r));
    try {
      await prev;
      return await fn();
    } finally {
      this.lockUsers--;
      release();
    }
  }

  mark(event: string): void {
    this.timeline.push(event);
    if (this.timeline.length > 200) this.timeline.shift();
  }

  // --- simulated persistent supplicant configuration (wpa-wlan0.conf) ---------------

  readWpaDisk(): MockWpaNetwork[] | null {
    return this.settings.get<MockWpaNetwork[]>('mock.wpa.networks');
  }

  writeWpaDisk(list: MockWpaNetwork[]): void {
    this.settings.set(
      'mock.wpa.networks',
      list.filter((n) => !n.temp).map(({ temp: _t, ...n }) => n),
    );
  }

  backupWpaDisk(): string {
    const id = `w${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    this.settings.set(`mock.wpa.backup.${id}`, this.readWpaDisk() ?? []);
    return id;
  }

  readWpaBackup(id: string): MockWpaNetwork[] | null {
    return this.settings.get<MockWpaNetwork[]>(`mock.wpa.backup.${id}`);
  }

  // --- guard transaction (survives a simulated crash: stored in SQLite) ------------

  get txn(): MockStoredTxn | null {
    return this.settings.get<MockStoredTxn>('mock.guard.txn');
  }

  set txn(value: MockStoredTxn | null) {
    if (value) this.settings.set('mock.guard.txn', value);
    else this.settings.delete('mock.guard.txn');
  }

  /**
   * Mirrors deploy/system/rascal-ap-setup.sh: explicit override → station channel → default.
   */
  decideApChannel(): { channel: number; band: ApBand; source: ApState['channelSource'] } {
    const ov = this.ap.channelOverride;
    if (ov && ov.expiresMono > this.clock.monoNow()) return { channel: ov.channel, band: ov.band, source: 'override' };
    const sta = this.station.network;
    if (sta && sta.band !== '6GHz') return { channel: sta.channel, band: sta.band, source: 'sta' };
    return { channel: this.ap.config.channel, band: this.ap.config.band, source: 'default' };
  }

  /** Simulated `systemctl restart rascal-ap` (setup script → hostapd → ready script → DHCP). */
  async restartAp(reason: string, iface = 'ap0'): Promise<void> {
    this.log('hostapd', 'info', `${iface}: ${reason}`);
    this.log('hostapd', 'info', `${iface}: AP-DISABLED`);
    this.mark('ap:restart');
    this.apRestarts++;
    this.ap.state = 'restarting';
    this.hostapdState = 'DISABLED';
    this.ap.ipAssigned = false;
    this.ap.dhcpActive = false;
    await this.delay(1800);
    let decision = this.decideApChannel();
    const decided = this.radio.channels.find((c) => c.channel === decision.channel && (decision.band === '5GHz') === c.frequencyMhz > 3000);
    if (decided?.radar && decided.dfsState === 'unavailable') {
      // Radar non-occupancy period: never retry the channel; keep local access on the default channel.
      this.log('rascal-ap-setup', 'warn', `channel ${decision.channel} unavailable after radar detection — DFS fallback to channel ${this.ap.config.channel}`);
      this.ap.channelOverride = null;
      decision = { channel: this.ap.config.channel, band: this.ap.config.band, source: 'default' };
      this.mark('ap:dfs-fallback');
    }
    this.ap.runtimeChannel = decision.channel;
    this.ap.runtimeBand = decision.band;
    this.ap.hostapdChannel = decision.channel;
    this.ap.hostapdConfChannel = decision.channel;
    this.ap.channelSource = decision.source;
    this.log('rascal-ap-setup', 'info', `AP channel ${decision.channel} (${decision.band}) source=${decision.source}`);
    // DFS: hostapd stays in state "DFS" (not broadcasting) for the full Channel Availability Check.
    const rc = this.radio.channels.find((c) => c.channel === decision.channel && (decision.band === '5GHz') === c.frequencyMhz > 3000);
    if (rc?.radar && rc.dfsState !== 'available') {
      this.hostapdState = 'DFS';
      this.log('hostapd', 'info', `${iface}: DFS-CAC-START freq=${rc.frequencyMhz} chan=${rc.channel} cac_time=${Math.round((rc.cacMs ?? 60_000) / 1000)}s`);
      this.mark(`ap:cac:${rc.channel}`);
      await this.delay(rc.cacMs ?? 60_000);
      if (this.faults.radarDuringCac) {
        this.faults.radarDuringCac = false;
        rc.dfsState = 'unavailable';
        this.hostapdState = 'DISABLED';
        this.ap.state = 'error';
        this.log('hostapd', 'error', `${iface}: DFS-RADAR-DETECTED freq=${rc.frequencyMhz} — channel unavailable (non-occupancy period)`);
        this.mark(`ap:radar:${rc.channel}`);
        return;
      }
      rc.dfsState = 'available';
      this.log('hostapd', 'info', `${iface}: DFS-CAC-COMPLETED success=1 freq=${rc.frequencyMhz}`);
    }
    this.hostapdState = 'ENABLED';
    this.ap.state = 'active';
    this.ap.startedAt = Date.now();
    this.log('hostapd', 'info', `${iface}: AP-ENABLED`);
    if (this.faults.apIpMissingOnce || this.faults.apIpMissingAlways) {
      this.faults.apIpMissingOnce = false;
      this.log('rascal-ap-ready', 'error', `${iface}: failed to assign ${this.ap.config.ipAddress}`);
      return;
    }
    this.ap.ipAssigned = true;
    this.ap.dhcpActive = true;
    this.mark(`ap:up:${decision.channel}`);
  }

  /**
   * Real-device behaviour seen in 1.1.0: wpa_supplicant (re)associates on its own (auto-connect,
   * roaming, after reboot) and the single radio follows the station. ap0 keeps broadcasting on the
   * new physical channel, but hostapd_cli and hostapd-ap0.conf still show the old one.
   */
  simulateStaAutoConnect(net: MockNetworkDef): void {
    this.station.network = net;
    this.station.connectedSince = new Date().toISOString();
    this.station.ipAddress = `${net.subnet}.${100 + Math.floor(Math.random() * 100)}`;
    this.station.addressAcquiredAt = new Date().toISOString();
    this.station.addressAcquiredMono = this.clock.monoNow();
    this.station.wpaState = 'COMPLETED';
    this.station.suspended = false;
    if (net.band !== '6GHz') {
      this.ap.runtimeChannel = net.channel;
      this.ap.runtimeBand = net.band;
    }
    this.log('wpa_supplicant', 'info', `wlan0: CTRL-EVENT-CONNECTED - Connection to ${net.bssid} completed (auto)`);
  }

  /** Simulated delay, scaled by MOCK_SPEED (higher = faster). */
  delay(ms: number, signal?: AbortSignal): Promise<void> {
    return sleep(Math.max(1, Math.round(ms / this.speed)), signal);
  }

  persistApConfig(): void {
    this.settings.set('mock.ap.config', this.ap.config);
  }

  saveSetting<T>(key: string, value: T): void {
    this.settings.set(key, value);
  }

  loadSetting<T>(key: string): T | null {
    return this.settings.get<T>(key);
  }

  apFrequency(): number {
    return channelToFrequency(this.ap.runtimeChannel, this.ap.config.band);
  }

  log(source: string, level: LogLevel, message: string): void {
    this.logs.push({ id: `mock-${++this.logSeq}`, timestamp: new Date().toISOString(), level, source, message });
    if (this.logs.length > 400) this.logs.shift();
  }

  getLogs(): LogEntryDto[] {
    return this.logs.slice();
  }

  private seedLogs(): void {
    const at = (offsetSec: number) => new Date(this.bootedAt + offsetSec * 1000).toISOString();
    const seed: [number, string, LogLevel, string][] = [
      [2, 'kernel', 'info', 'Booting Linux on physical CPU 0x0000000000 [0x410fd083]'],
      [5, 'kernel', 'info', 'brcmfmac: brcmf_fw_alloc_request: using brcm/brcmfmac43455-sdio for chip BCM4345/6'],
      [9, 'systemd-networkd', 'info', 'wlan0: Link UP'],
      [11, 'systemd-networkd', 'info', 'ap0: Link UP'],
      [14, 'hostapd', 'info', 'ap0: interface state UNINITIALIZED->ENABLED'],
      [14, 'hostapd', 'info', 'ap0: AP-ENABLED'],
      [15, 'dnsmasq', 'info', 'started, version 2.90 cachesize 150'],
      [15, 'dnsmasq-dhcp', 'info', 'DHCP, IP range 192.168.1.10 -- 192.168.1.200, lease time 12h'],
      [16, 'wpa_supplicant', 'info', 'Successfully initialized wpa_supplicant'],
      [18, 'rascal-device-manager', 'info', 'Rascal Device Manager listening on 192.168.1.1:80'],
      [60, 'hostapd', 'info', 'ap0: STA 3c:22:fb:4e:10:aa IEEE 802.11: associated'],
      [61, 'dnsmasq-dhcp', 'info', 'DHCPACK(ap0) 192.168.1.23 3c:22:fb:4e:10:aa iPhone'],
      [330, 'hostapd', 'info', 'ap0: STA a8:5e:45:91:0c:3d IEEE 802.11: associated'],
      [331, 'dnsmasq-dhcp', 'info', 'DHCPACK(ap0) 192.168.1.57 a8:5e:45:91:0c:3d DESKTOP-7Q2LM9K'],
      [1500, 'kernel', 'warn', 'brcmfmac: brcmf_cfg80211_escan: Connecting: status (3)'],
      [1230, 'hostapd', 'info', 'ap0: STA da:a1:19:6f:2e:81 IEEE 802.11: associated'],
      [1231, 'dnsmasq-dhcp', 'warn', 'DHCPACK(ap0) 192.168.1.112 da:a1:19:6f:2e:81 (no hostname)'],
    ];
    for (const [offset, source, level, message] of seed.sort((a, b) => a[0] - b[0])) {
      this.logs.push({ id: `mock-${++this.logSeq}`, timestamp: at(offset), level, source, message });
    }
  }
}
