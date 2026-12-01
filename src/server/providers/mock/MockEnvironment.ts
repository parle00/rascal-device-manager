import type { AccessPointState, ApBand, LogEntryDto, LogLevel, WifiBand, WifiSecurity } from '@shared/types';
import { DEFAULT_AP_NETWORK, LEGACY_AP_NETWORK, channelToFrequency, intToIp, ipInCidr, ipToInt, prefixToMask, cidrOf } from '@shared/network';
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
  /** The router announces a country in its beacons (802.11d country IE) — MOCK_COUNTRY_IE. */
  countryIe?: boolean;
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
  { ssid: 'Lab-IoT', bssid: 'b8:27:eb:77:88:04', channel: 1, band: '2.4GHz', baseSignal: -58, security: 'wpa3-sae', password: 'iot-lab-2024', behavior: 'normal', subnet: '192.168.60' },
  { ssid: 'Neighbor-Network', bssid: '9c:3d:cf:99:aa:05', channel: 1, band: '2.4GHz', baseSignal: -78, security: 'wpa2-psk', password: 'n31ghb0r-s3cret', behavior: 'normal', subnet: '192.168.1' },
  { ssid: 'TP-Link_8A3F', bssid: '50:c7:bf:8a:3f:06', channel: 6, band: '2.4GHz', baseSignal: -82, security: 'wpa-wpa2-psk', password: 'tplink8a3f', behavior: 'dhcp_failure', subnet: '192.168.0' },
  { ssid: 'Workshop-Printer', bssid: 'ec:b1:d7:12:34:07', channel: 6, band: '2.4GHz', baseSignal: -66, security: 'open', behavior: 'no_internet', subnet: '192.168.223' },
  { ssid: 'Corporate-WLAN', bssid: '00:3a:98:ab:cd:08', channel: 44, band: '5GHz', baseSignal: -72, security: 'wpa2-enterprise', behavior: 'normal', subnet: '10.0.0' },
  { ssid: 'Radar-Zone-5G', bssid: '34:97:f6:de:ad:09', channel: 124, band: '5GHz', baseSignal: -74, security: 'wpa2-psk', password: 'radar-zone', behavior: 'normal', subnet: '192.168.10' },
  { ssid: 'FarAway-AP', bssid: 'c0:25:e9:fa:12:0a', channel: 13, band: '2.4GHz', baseSignal: -90, security: 'wpa2-psk', password: 'faraway123', behavior: 'unreachable', subnet: '192.168.2' },
  { ssid: 'Rollback-Fail-Test', bssid: '06:aa:bb:cc:dd:0c', channel: 11, band: '2.4GHz', baseSignal: -71, security: 'wpa2-psk', password: 'never-matches-1', behavior: 'rollback_fault', subnet: '192.168.99' },
  // Real-device cases from 1.1.1 testing: a DFS 5 GHz network and its 2.4 GHz sibling on the same modem.
  // 1.1.2 hardware test: the modem announces CN in its country IE, which disables channel 100.
  { ssid: 'TURKSAT-KABLONET-5G-hRQy', bssid: 'c8:3a:35:4f:21:a7', channel: 100, band: '5GHz', baseSignal: -64, security: 'wpa2-psk', password: 'kablonet-5g', behavior: 'normal', subnet: '192.168.0', countryIe: true },
  { ssid: 'TURKSAT-KABLONET-2.4G-hRQy', bssid: 'c8:3a:35:4f:21:a6', channel: 6, band: '2.4GHz', baseSignal: -58, security: 'wpa2-psk', password: 'kablonet-24', behavior: 'normal', subnet: '192.168.0', internetDelayMs: 7000, countryIe: true },
  // Real-device case from 1.1.0: authentication took 43 s, then DHCP needed time too.
  { ssid: 'Slow-Auth-AP', bssid: '0e:aa:bb:cc:dd:0d', channel: 13, band: '2.4GHz', baseSignal: -73, security: 'wpa2-psk', password: 'slow-auth-1', behavior: 'normal', subnet: '192.168.88', authDelayMs: 43_000, dhcpDelayMs: 20_000 },
  // Uplink whose LAN uses the same subnet as the device's access point (192.168.50.0/24).
  { ssid: 'Legacy-Router-50', bssid: '64:66:b3:50:50:0e', channel: 1, band: '2.4GHz', baseSignal: -67, security: 'wpa2-psk', password: 'legacy-50-pass', behavior: 'normal', subnet: '192.168.50' },
  { ssid: 'Rascal-Hidden', hidden: true, bssid: '02:11:32:aa:bb:0b', channel: 3, band: '2.4GHz', baseSignal: -63, security: 'wpa2-psk', password: 'hidden-pass', behavior: 'normal', subnet: '192.168.77' },
];

export const MOCK_GLOBAL_WRONG_PASSWORD = 'wrongpassword';

/** Central AP network of the simulation (config.network: AP_ADDRESS / AP_DHCP_* or defaults). */
export interface MockApNetwork {
  address: string;
  prefixLength: number;
  dhcpStart: string;
  dhcpEnd: string;
}

const defaultApConfig = (net: MockApNetwork): ApConfig => ({
  ssid: 'Rascal-Device',
  security: 'wpa2-psk',
  passphrase: 'rascal-setup-2024',
  ipAddress: net.address,
  subnetMask: prefixToMask(net.prefixLength),
  dhcpStart: net.dhcpStart,
  dhcpEnd: net.dhcpEnd,
  channel: 6,
  band: '2.4GHz',
  countryCode: 'TR',
});

/** Addressing of an AP configuration (what a backup must not silently bring back). */
export function apAddressing(c: Pick<ApConfig, 'ipAddress' | 'subnetMask' | 'dhcpStart' | 'dhcpEnd'>) {
  return { ipAddress: c.ipAddress, subnetMask: c.subnetMask, dhcpStart: c.dhcpStart, dhcpEnd: c.dhcpEnd };
}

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

export interface MockEnvOptions {
  radioProfile?: 'bcm43455' | 'no-dfs';
  /** stuck = hostapd stays in COUNTRY_UPDATE on DFS channels (observed on the Pi 4); ok = CAC completes. */
  dfsStart?: 'stuck' | 'ok';
  /** Country the Kablonet modem announces (country IE), null = none. */
  countryIe?: string | null;
  /** Mirrors helper.conf ALLOW_DFS=experimental (the root-side switch). */
  allowDfs?: boolean;
  /** helper.conf COUNTRY_UPDATE_TIMEOUT (ms, unscaled). */
  countryUpdateMs?: number;
  /** Central AP network (ap-network.conf). */
  apNetwork?: MockApNetwork;
  dfsMaxCacSeconds?: number;
}

export interface MockApStart {
  channel: number;
  band: ApBand;
  result: 'starting' | 'enabled' | 'failed';
  phase: string | null;
  failure: string | null;
  phases: { state: string; atSeconds: number }[];
  diagnostic: string | null;
  fallbackFrom: number | null;
  atMono: number;
}

/** DFS quarantine durations (helper.conf DFS_QUARANTINE_SECONDS, escalating ×4 up to 24 h). */
export const QUARANTINE_BASE_MS = 3600_000;
export const QUARANTINE_MAX_MS = 86_400_000;
/** systemd Restart= attempts the simulation performs before giving up (StartLimitBurst-like). */
const MAX_START_ATTEMPTS = 3;

/** Persisted form of a guard transaction (mirrors /var/lib/rascal-helper/transaction). */
export interface MockStoredTxn extends Omit<GuardTransaction, 'timeoutSeconds'> {
  bootId: string;
  deadlineMono: number;
  /** Unverified rollback attempts so far (mirrors ATTEMPTS in the transaction file). */
  attempts?: number;
  lastAttemptMono?: number | null;
  lastDetail?: string | null;
}

/** Mirrors /var/lib/rascal-helper/transaction.failed (terminal rollback failure, record kept). */
export interface MockFailedTxn {
  id: string;
  kind: string;
  attempts: number;
  failedAt: string;
  fromPreviousBoot: boolean;
  reason: string;
  acked: boolean;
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
  /** What `hostapd_cli status` reports as state. */
  hostapdState: 'ENABLED' | 'DFS' | 'DISABLED' | 'COUNTRY_UPDATE' = 'ENABLED';
  readonly options: Required<MockEnvOptions>;
  /** Configured country (hostapd country_code / wpa_supplicant country). */
  readonly configuredCountry = 'TR';
  /** DFS quarantine (root state file in reality), keyed by channel. */
  readonly quarantine = new Map<number, { reason: string; untilMono: number; count: number }>();
  /** Consecutive failed starts per channel (this boot). */
  readonly startFailures = new Map<number, number>();
  lastApStart: MockApStart | null = null;
  lastGood: { channel: number; band: ApBand } | null = null;
  lastGoodNonDfs: { channel: number; band: ApBand } | null = null;
  dfsVerified: { channel: number; at: string } | null = null;
  diagnostics: { name: string; text: string }[] = [];
  /** Regulatory changes seen (global alpha2). */
  regHistory: { at: string; from: string | null; to: string | null; cause: string | null }[] = [];
  private lastReg: string | null = null;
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
    options: MockEnvOptions | 'bcm43455' | 'no-dfs' = {},
  ) {
    const o = typeof options === 'string' ? { radioProfile: options } : options;
    this.options = {
      radioProfile: o.radioProfile ?? 'bcm43455',
      dfsStart: o.dfsStart ?? 'stuck',
      countryIe: o.countryIe === undefined ? 'CN' : o.countryIe,
      allowDfs: o.allowDfs ?? false,
      countryUpdateMs: o.countryUpdateMs ?? 20_000,
      dfsMaxCacSeconds: o.dfsMaxCacSeconds ?? 120,
      apNetwork: o.apNetwork ?? { ...DEFAULT_AP_NETWORK },
    };
    this.radio = buildMockRadio(this.options.radioProfile);
    const net = this.options.apNetwork;
    const stored = settings.get<ApConfig>('mock.ap.config');
    let config = stored ?? defaultApConfig(net);
    // 1.1.4 migration of a stored pre-1.1.4 default (192.168.1.1): adopt the central network.
    // Wi-Fi entries, users and the rest of the AP settings are kept.
    if (stored && stored.ipAddress === LEGACY_AP_NETWORK.address && net.address !== LEGACY_AP_NETWORK.address) {
      config = { ...stored, ...apAddressing(defaultApConfig(net)) };
      settings.set('mock.ap.config', config);
    }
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

  get failedTxn(): MockFailedTxn | null {
    return this.settings.get<MockFailedTxn>('mock.guard.failed');
  }

  set failedTxn(value: MockFailedTxn | null) {
    if (value) this.settings.set('mock.guard.failed', value);
    else this.settings.delete('mock.guard.failed');
  }

  /**
   * Which mechanism manages wlan0 (mirrors rascal_wifi_manager). "none" simulates a system where
   * the configured WIFI_SERVICE (netplan-wpa-wlan0) is not installed and nothing else manages it.
   */
  wifiManager: 'service' | 'networkmanager' | 'wpa-ctrl' | 'none' = 'service';

  // --- regulatory domain (iw reg get) ----------------------------------------------------------

  /**
   * Kernel regulatory state. While the station is associated with a router that announces a
   * country (802.11d country IE), the global domain follows it — on the test device the Kablonet
   * modem announced CN although hostapd and wpa_supplicant were set to TR. Never "corrected".
   */
  currentReg(): { global: string; globalDfs: string | null; phy: string; phyDfs: string | null; byCountryIe: boolean } {
    const net = this.station.network;
    const ie = net?.countryIe && this.station.wpaState === 'COMPLETED' ? this.options.countryIe : null;
    const global = ie && ie !== this.configuredCountry ? ie : this.radio.country;
    const key = global;
    if (this.lastReg !== null && this.lastReg !== key) {
      this.regHistory = [...this.regHistory, { at: new Date().toISOString(), from: this.lastReg, to: key, cause: ie ? `country IE of ${net!.ssid}` : 'station disassociated (configured country restored)' }].slice(-20);
      this.log('kernel', 'warn', `cfg80211: Regulatory domain changed to country: ${key}${ie ? ' (country IE)' : ''}`);
    }
    this.lastReg = key;
    return { global, globalDfs: global === 'CN' ? 'DFS-FCC' : this.radio.dfsRegion, phy: '99', phyDfs: 'DFS-UNSET', byCountryIe: !!ie && ie !== this.configuredCountry };
  }

  /** Channel flags under the current regulatory domain (CN: 100–144 disabled). */
  effectiveChannels(): MockRadioChannel[] {
    const reg = this.currentReg();
    return this.radio.channels.map((c) => (reg.global === 'CN' && c.channel >= 100 && c.channel <= 144 ? { ...c, disabled: true, radar: false, noIr: false, dfsState: null, cacMs: null } : c));
  }

  private channelEntry(channel: number, band: ApBand): MockRadioChannel | undefined {
    return this.effectiveChannels().find((c) => c.channel === channel && (band === '5GHz') === c.frequencyMhz > 3000);
  }

  quarantineRemaining(channel: number): number {
    const q = this.quarantine.get(channel);
    if (!q) return 0;
    const left = q.untilMono - this.clock.monoNow();
    if (left <= 0) {
      this.quarantine.delete(channel);
      return 0;
    }
    return left;
  }

  /** Mirrors rascal_ap_channel_allowed (root side). Sets a reason when refused. */
  apChannelAllowed(channel: number, band: ApBand): { ok: boolean; reason: string | null } {
    if (band === '2.4GHz') {
      const c = this.channelEntry(channel, band);
      return c && !c.disabled ? { ok: true, reason: null } : { ok: false, reason: `channel ${channel} disabled` };
    }
    const c = this.channelEntry(channel, band);
    if (!c) return { ok: false, reason: `channel ${channel} not offered by the hardware` };
    if (c.disabled) return { ok: false, reason: `channel ${channel} disabled by the regulatory domain ${this.currentReg().global}` };
    if (c.radar) {
      if (!this.options.allowDfs) return { ok: false, reason: 'DFS for the AP is experimental and disabled (ALLOW_DFS=false)' };
      if (!this.radio.dfsOffload) return { ok: false, reason: 'driver has no DFS offload' };
      const reg = this.currentReg();
      if (reg.global !== this.configuredCountry) return { ok: false, reason: `regulatory domain ${reg.global} differs from country_code ${this.configuredCountry}` };
      if (this.quarantineRemaining(channel) > 0) return { ok: false, reason: `channel ${channel} quarantined (${this.quarantine.get(channel)!.reason})` };
      if (c.dfsState === 'unavailable') return { ok: false, reason: `radar detected recently on channel ${channel}` };
      if (c.dfsState !== 'available' && (c.cacMs ?? 60_000) > this.options.dfsMaxCacSeconds * 1000) return { ok: false, reason: 'CAC exceeds DFS_MAX_CAC_SECONDS' };
      return { ok: true, reason: null };
    }
    if (c.noIr) return { ok: false, reason: `channel ${channel} is No-IR` };
    return { ok: true, reason: null };
  }

  /** Last verified safe channel (non-DFS) or the default channel. */
  safeChannel(): { channel: number; band: ApBand } {
    const lg = this.lastGoodNonDfs;
    if (lg && this.apChannelAllowed(lg.channel, lg.band).ok && (this.startFailures.get(lg.channel) ?? 0) < 2) return lg;
    return { channel: 6, band: '2.4GHz' };
  }

  /**
   * Mirrors deploy/system/rascal-ap-setup.sh: explicit override → station channel → default,
   * then refuses channels the AP may not use (regulatory, quarantine, repeated start failures)
   * and falls back to the last verified safe channel. A station on a refused channel is
   * disconnected (the single radio cannot serve both) — local access has priority.
   */
  decideApChannel(): { channel: number; band: ApBand; source: ApState['channelSource'] | 'fallback'; fallbackFrom: number | null; reason: string | null } {
    const ov = this.ap.channelOverride;
    let cand: { channel: number; band: ApBand; source: ApState['channelSource'] };
    if (ov && ov.expiresMono > this.clock.monoNow()) cand = { channel: ov.channel, band: ov.band, source: 'override' };
    else if (this.station.network && this.station.network.band !== '6GHz') cand = { channel: this.station.network.channel, band: this.station.network.band, source: 'sta' };
    else cand = { channel: this.ap.config.channel, band: this.ap.config.band, source: 'default' };
    const allowed = this.apChannelAllowed(cand.channel, cand.band);
    const entry = this.channelEntry(cand.channel, cand.band);
    const failures = this.startFailures.get(cand.channel) ?? 0;
    const repeated = entry?.radar ? failures >= 1 : failures >= 2;
    if (allowed.ok && !repeated) return { ...cand, fallbackFrom: null, reason: null };
    const reason = allowed.ok ? `${failures} failed start(s) on channel ${cand.channel}` : allowed.reason;
    const safe = this.safeChannel();
    this.log('rascal-ap-setup', 'warn', `channel ${cand.channel} (${cand.source}) refused: ${reason} — using safe channel ${safe.channel}`);
    if (cand.source === 'override') this.ap.channelOverride = null;
    if (cand.source === 'sta') {
      this.log('rascal-ap-setup', 'warn', `disconnecting wlan0 from ${this.station.network?.ssid}: the AP cannot follow it to channel ${cand.channel}`);
      this.station.network = null;
      this.station.ipAddress = null;
      this.station.wpaState = 'DISCONNECTED';
      this.station.suspended = true;
    }
    this.mark(`ap:fallback:${cand.channel}->${safe.channel}`);
    if (entry?.radar) this.mark('ap:dfs-fallback');
    return { ...safe, source: 'fallback', fallbackFrom: cand.channel, reason };
  }

  private quarantineAdd(channel: number, reason: string): void {
    const prev = this.quarantine.get(channel);
    const count = (prev?.count ?? 0) + 1;
    const dur = Math.min(QUARANTINE_MAX_MS, QUARANTINE_BASE_MS * 4 ** (count - 1));
    this.quarantine.set(channel, { reason, untilMono: this.clock.monoNow() + dur, count });
    this.log('rascal-ap-ready', 'warn', `DFS channel ${channel} quarantined for ${Math.round(dur / 60000)} min (${reason}, failure #${count})`);
    this.mark(`ap:quarantine:${channel}`);
  }

  private collectDiag(tag: string, start: MockApStart): string {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const name = `${stamp}-${tag}.txt`;
    const reg = this.currentReg();
    const text = [
      `# Rascal diagnostic bundle (simulated) — ${tag}`,
      `hostapd phases: ${start.phases.map((p) => `${p.state}@${p.atSeconds}s`).join(' → ')}`,
      `iw reg get: global ${reg.global} ${reg.globalDfs ?? ''}; phy#0 ${reg.phy} ${reg.phyDfs ?? ''}`,
      `channel ${start.channel}: ${JSON.stringify(this.channelEntry(start.channel, start.band) ?? null)}`,
      'hostapd log level was raised to DEBUG for the attempt; iw event capture attached in a real bundle.',
    ].join('\n');
    this.diagnostics = [{ name, text }, ...this.diagnostics].slice(0, 20);
    return name;
  }

  /**
   * One hostapd start on the decided channel, tracking COUNTRY_UPDATE → (DFS/CAC) → ENABLED
   * separately (rascal-ap-ready.sh). Returns the failure code, or null on AP-ENABLED.
   */
  private async startHostapd(decision: { channel: number; band: ApBand }, iface: string, start: MockApStart): Promise<string | null> {
    const t0 = this.clock.monoNow();
    const enter = (state: MockEnvironment['hostapdState']) => {
      this.hostapdState = state;
      start.phase = state;
      start.phases.push({ state, atSeconds: Math.round(((this.clock.monoNow() - t0) * this.speed) / 1000) });
    };
    enter('COUNTRY_UPDATE');
    const rc = this.channelEntry(decision.channel, decision.band);
    if (!rc || rc.disabled) {
      this.log('hostapd', 'error', `${iface}: Could not select hw_mode and channel (channel ${decision.channel} disabled)`);
      enter('DISABLED');
      return 'service_failed';
    }
    if (rc.radar && this.options.dfsStart === 'stuck') {
      // Observed on the Pi 4: hostapd waits for a regulatory change event that never arrives.
      await this.delay(this.options.countryUpdateMs);
      this.log('hostapd', 'error', `${iface}: stayed in COUNTRY_UPDATE for ${Math.round(this.options.countryUpdateMs / 1000)} s (no regulatory confirmation) — start failed`);
      return 'country_update_timeout';
    }
    await this.delay(300);
    if (rc.radar && rc.dfsState !== 'available') {
      enter('DFS');
      this.log('hostapd', 'info', `${iface}: DFS-CAC-START freq=${rc.frequencyMhz} chan=${rc.channel} cac_time=${Math.round((rc.cacMs ?? 60_000) / 1000)}s`);
      this.mark(`ap:cac:${rc.channel}`);
      await this.delay(rc.cacMs ?? 60_000);
      if (this.faults.radarDuringCac) {
        this.faults.radarDuringCac = false;
        const raw = this.radio.channels.find((c) => c.channel === rc.channel)!;
        raw.dfsState = 'unavailable';
        this.log('hostapd', 'error', `${iface}: DFS-RADAR-DETECTED freq=${rc.frequencyMhz} — channel unavailable (non-occupancy period)`);
        this.mark(`ap:radar:${rc.channel}`);
        enter('DISABLED');
        return 'radar';
      }
      const raw = this.radio.channels.find((c) => c.channel === rc.channel)!;
      raw.dfsState = 'available';
      this.log('hostapd', 'info', `${iface}: DFS-CAC-COMPLETED success=1 freq=${rc.frequencyMhz}`);
    }
    enter('ENABLED');
    return null;
  }

  /**
   * Simulated `systemctl restart rascal-ap` (setup script → hostapd → ready script → DHCP),
   * including systemd's Restart= after a failed start: the next attempt is made by the setup
   * script's safe-channel logic, never blindly on the same failing (DFS) channel.
   */
  async restartAp(reason: string, iface = 'ap0'): Promise<void> {
    this.log('hostapd', 'info', `${iface}: ${reason}`);
    this.log('hostapd', 'info', `${iface}: AP-DISABLED`);
    this.mark('ap:restart');
    for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
      this.apRestarts++;
      this.ap.state = 'restarting';
      this.hostapdState = 'DISABLED';
      this.ap.ipAssigned = false;
      this.ap.dhcpActive = false;
      await this.delay(1800);
      const decision = this.decideApChannel();
      this.ap.runtimeChannel = decision.channel;
      this.ap.runtimeBand = decision.band;
      this.ap.hostapdChannel = decision.channel;
      this.ap.hostapdConfChannel = decision.channel;
      this.ap.channelSource = decision.source === 'fallback' ? 'default' : decision.source;
      this.log('rascal-ap-setup', 'info', `AP channel ${decision.channel} (${decision.band}) source=${decision.source}`);
      const start: MockApStart = { channel: decision.channel, band: decision.band, result: 'starting', phase: null, failure: null, phases: [], diagnostic: null, fallbackFrom: decision.fallbackFrom, atMono: this.clock.monoNow() };
      this.lastApStart = start;
      const failure = await this.startHostapd(decision, iface, start);
      if (failure) {
        start.result = 'failed';
        start.failure = failure;
        this.ap.state = 'error';
        this.hostapdState = 'DISABLED';
        this.startFailures.set(decision.channel, (this.startFailures.get(decision.channel) ?? 0) + 1);
        const entry = this.radio.channels.find((c) => c.channel === decision.channel && (decision.band === '5GHz') === c.frequencyMhz > 3000);
        if (entry?.radar) this.quarantineAdd(decision.channel, failure);
        start.diagnostic = this.collectDiag(`ap-start-${failure.replace(/_/g, '-')}`, start);
        this.log('rascal-ap-ready', 'error', `AP did not reach AP-ENABLED on channel ${decision.channel}: ${failure} — exit 1 (no AP address assigned)`);
        this.mark(`ap:start-failed:${decision.channel}:${failure}`);
        continue; // systemd Restart= → setup script decides again
      }
      start.result = 'enabled';
      this.startFailures.delete(decision.channel);
      this.lastGood = { channel: decision.channel, band: decision.band };
      const entry = this.radio.channels.find((c) => c.channel === decision.channel && (decision.band === '5GHz') === c.frequencyMhz > 3000);
      if (entry?.radar) this.dfsVerified = { channel: decision.channel, at: new Date().toISOString() };
      else this.lastGoodNonDfs = { channel: decision.channel, band: decision.band };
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
      return;
    }
    this.log('systemd', 'error', `rascal-ap.service: start request repeated too quickly (${MAX_START_ATTEMPTS} attempts); the network guard keeps recovering with backoff`);
  }

  /** The AP stops when the regulatory domain withdraws its channel (e.g. country IE → CN). */
  checkRegulatoryWithdrawal(iface = 'ap0'): void {
    if (this.ap.state !== 'active' || this.hostapdState !== 'ENABLED') return;
    const c = this.channelEntry(this.ap.runtimeChannel, this.ap.runtimeBand);
    if (c && !c.disabled) return;
    this.hostapdState = 'DISABLED';
    this.ap.state = 'error';
    this.log('hostapd', 'error', `${iface}: AP-DISABLED — channel ${this.ap.runtimeChannel} no longer allowed (regulatory domain ${this.currentReg().global})`);
    this.mark(`ap:reg-withdrawn:${this.ap.runtimeChannel}`);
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

  /** Host address n inside the AP subnet (for simulated leases/logs). */
  apHost(n: number): string {
    const net = ipToInt(this.ap.config.ipAddress) & ipToInt(this.ap.config.subnetMask);
    return intToIp((net + n) >>> 0);
  }

  /** The central AP subnet (ap-network.conf) as CIDR. */
  get apCidr(): string {
    return cidrOf(this.options.apNetwork.address, this.options.apNetwork.prefixLength);
  }

  /** Is this configuration's addressing part of the central AP network? */
  addressingIsCurrent(c: Pick<ApConfig, 'ipAddress'>): boolean {
    return ipInCidr(c.ipAddress, this.apCidr);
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
      [15, 'dnsmasq-dhcp', 'info', `DHCP, IP range ${this.ap.config.dhcpStart} -- ${this.ap.config.dhcpEnd}, lease time 12h`],
      [16, 'wpa_supplicant', 'info', 'Successfully initialized wpa_supplicant'],
      [18, 'rascal-device-manager', 'info', `Rascal Device Manager listening on ${this.ap.config.ipAddress}:80`],
      [60, 'hostapd', 'info', 'ap0: STA 3c:22:fb:4e:10:aa IEEE 802.11: associated'],
      [61, 'dnsmasq-dhcp', 'info', `DHCPACK(ap0) ${this.apHost(23)} 3c:22:fb:4e:10:aa iPhone`],
      [330, 'hostapd', 'info', 'ap0: STA a8:5e:45:91:0c:3d IEEE 802.11: associated'],
      [331, 'dnsmasq-dhcp', 'info', `DHCPACK(ap0) ${this.apHost(57)} a8:5e:45:91:0c:3d DESKTOP-7Q2LM9K`],
      [1500, 'kernel', 'warn', 'brcmfmac: brcmf_cfg80211_escan: Connecting: status (3)'],
      [1230, 'hostapd', 'info', 'ap0: STA da:a1:19:6f:2e:81 IEEE 802.11: associated'],
      [1231, 'dnsmasq-dhcp', 'warn', `DHCPACK(ap0) ${this.apHost(112)} da:a1:19:6f:2e:81 (no hostname)`],
    ];
    for (const [offset, source, level, message] of seed.sort((a, b) => a[0] - b[0])) {
      this.logs.push({ id: `mock-${++this.logSeq}`, timestamp: at(offset), level, source, message });
    }
  }
}
