import type { InternetProbeResultDto, WifiLinkState, WifiSecurity } from '@shared/types';

/** One BSS as seen in a scan. Hidden networks have an empty SSID. */
export interface WifiScanResult {
  ssid: string;
  bssid: string;
  signalDbm: number;
  frequencyMhz: number;
  security: WifiSecurity;
}

export interface WifiLinkInfo {
  state: WifiLinkState;
  macAddress: string | null;
  ssid: string | null;
  bssid: string | null;
  /** Real operating frequency of the interface (iw), falling back to wpa_supplicant's value. */
  frequencyMhz: number | null;
  signalDbm: number | null;
  security: WifiSecurity | null;
  ipAddress: string | null;
  prefixLength: number | null;
  gateway: string | null;
  dnsServers: string[];
  linkSpeedMbps: number | null;
  connectedSince: string | null;
  /**
   * When the current IPv4 address was first observed. Used to reject stale addresses:
   * an address that existed before a connection attempt started does not prove that the
   * new network handed out a lease.
   */
  addressAcquiredAt: string | null;
  /** Same instant on the monotonic clock (ms since boot) — used for all comparisons. */
  addressAcquiredMono: number | null;
}

/**
 * Credentials handed to a provider for one connection attempt.
 *  - psk:        64-hex PSK derived on the server (WPA/WPA2, WPA2/WPA3 transition)
 *  - passphrase: plain SAE password (WPA3-only networks require it)
 *  - stored:     reuse credentials the provider already holds for this SSID
 */
export type WifiCredential =
  | { kind: 'open' }
  | { kind: 'psk'; pskHex: string; passphrase?: string }
  | { kind: 'passphrase'; passphrase: string }
  | { kind: 'stored' };

export interface WifiConnectParams {
  ssid: string;
  bssid?: string;
  security: WifiSecurity;
  hidden: boolean;
  credential: WifiCredential;
  priority: number;
  /** Independent phase budgets; the overall limit is enforced by `signal`. */
  budgets: PhaseBudgets;
  signal: AbortSignal;
}

export interface PhaseBudgets {
  associationMs: number;
  authenticationMs: number;
  dhcpMs: number;
}

/** Where a connection attempt spent its time (logged; never contains secrets). */
export interface ConnectTimings {
  associationMs: number | null;
  authenticationMs: number | null;
  dhcpMs: number | null;
  handshakeAttempts: number;
  scanCycles: number;
  states: string[];
}

export type ConnectPhase = 'association' | 'authentication' | 'dhcp';

export type WifiConnectProgressStage = 'connecting' | 'authenticating' | 'obtaining_ip';

/** A not-yet-committed connection: the network entry is live in memory but not persisted. */
export interface WifiConnectSession {
  ssid: string;
  networkRef: string;
}

export type ProviderConnectOutcome =
  | { ok: true; link: WifiLinkInfo; session: WifiConnectSession; timings?: ConnectTimings }
  | {
      ok: false;
      reason: 'incorrect_password' | 'network_unavailable' | 'connection_failed' | 'timeout';
      message: string;
      phase?: ConnectPhase;
      timings?: ConnectTimings;
    };

/** Station-side configuration of one known network (never contains credentials). */
export interface ConfiguredNetwork {
  ssid: string;
  priority: number;
  enabled: boolean;
  hidden: boolean;
}

/** Everything needed to put the station back exactly as it was. */
export interface WifiSnapshot {
  takenAt: string;
  wasConnected: boolean;
  /** wpa_supplicant state at snapshot time (COMPLETED, SCANNING, DISCONNECTED, …). */
  wpaState: string;
  ssid: string | null;
  bssid: string | null;
  frequencyMhz: number | null;
  ipAddress: string | null;
  networks: ConfiguredNetwork[];
  /** Root-owned copy of the persistent supplicant configuration (restorable by the guard too). */
  configBackupId: string | null;
}

export interface CommitOptions {
  priority: number;
  autoConnect: boolean;
  persist: boolean;
}

/** One Internet check through the station interface. */
export interface InternetProbeOutcome {
  /** not_ready = IP / default route via wlan0 not in place yet (retry soon, not a failure). */
  status: 'available' | 'unavailable' | 'not_ready';
  latencyMs: number | null;
  detail: string | null;
  /** HTTPS failed with "certificate not yet valid/expired": the device clock is wrong, not the network. */
  clockSkewSuspected: boolean;
  /** DNS works but no TCP/HTTPS, or an HTTPS redirect: possible captive portal / isolated LAN. */
  limitedHint: boolean;
  probes: InternetProbeResultDto[];
}

export interface IWifiProvider {
  readonly interfaceName: string;

  initialize(): Promise<void>;
  dispose(): Promise<void>;

  scan(signal?: AbortSignal): Promise<WifiScanResult[]>;
  getLink(): Promise<WifiLinkInfo>;

  /** Full backup: link state, every network's priority/enabled flags and the config file. */
  snapshot(): Promise<WifiSnapshot>;
  /**
   * Controlled disconnect before switching: drops the association, keeps the supplicant from
   * reconnecting on its own (so it cannot fight an AP channel change) and removes the stale
   * IPv4 address so it can never be mistaken for a new lease.
   */
  suspend(): Promise<void>;
  /**
   * Joins the target network WITHOUT touching existing saved entries and without persisting.
   * A new entry is added next to the old one; the old one is only replaced in `commit`.
   */
  connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome>;
  /** Makes a verified connection permanent: replaces old entries, restores other networks' flags, saves. */
  commit(session: WifiConnectSession, options: CommitOptions, snapshot: WifiSnapshot): Promise<{ providerRef: string | null }>;
  /** Drops the attempted connection (used at the start of a rollback). */
  abort(): Promise<void>;
  /** Restores configuration and association from a snapshot. Throws if it could not be applied. */
  restore(snapshot: WifiSnapshot): Promise<void>;
  /** Checks that the restore really took effect. */
  verifyRestored(snapshot: WifiSnapshot, failedSsid: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }>;

  /** User initiated disconnect. */
  disconnect(): Promise<void>;
  forget(ssid: string, providerRef: string | null): Promise<void>;
  setPriority(ssid: string, providerRef: string | null, priority: number): Promise<void>;
  setAutoConnect(ssid: string, providerRef: string | null, enabled: boolean): Promise<void>;

  /** Checks Internet reachability strictly through the station interface. */
  probeInternet(link: WifiLinkInfo): Promise<InternetProbeOutcome>;
}
