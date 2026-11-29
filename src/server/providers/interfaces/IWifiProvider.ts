import type { InternetStatusDto, WifiLinkState, WifiSecurity } from '@shared/types';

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
  frequencyMhz: number | null;
  signalDbm: number | null;
  security: WifiSecurity | null;
  ipAddress: string | null;
  prefixLength: number | null;
  gateway: string | null;
  dnsServers: string[];
  linkSpeedMbps: number | null;
  connectedSince: string | null;
}

/**
 * Credentials handed to a provider for one connection attempt.
 *  - psk:        64-hex PSK derived on the server (WPA/WPA2, WPA2/WPA3 transition)
 *  - passphrase: plain SAE password (WPA3-only networks require it)
 *  - stored:     reuse credentials the provider already holds for `providerRef`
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
  autoConnect: boolean;
  /** Existing provider-side reference (e.g. wpa_supplicant network entry) if the network is saved. */
  providerRef: string | null;
  /** Whether the provider should persist the network in its own configuration on success. */
  persist: boolean;
  signal: AbortSignal;
}

export type WifiConnectProgressStage = 'connecting' | 'authenticating' | 'obtaining_ip';

export type ProviderConnectOutcome =
  | { ok: true; link: WifiLinkInfo; providerRef: string | null }
  | {
      ok: false;
      reason: 'incorrect_password' | 'network_unavailable' | 'connection_failed' | 'timeout';
      message: string;
    };

/** Opaque snapshot of the station configuration used for rollback. */
export interface WifiSnapshot {
  ssid: string | null;
  providerRef: string | null;
  data: Record<string, unknown>;
}

export interface IWifiProvider {
  readonly interfaceName: string;

  initialize(): Promise<void>;
  dispose(): Promise<void>;

  /** Triggers a scan and resolves with fresh results. */
  scan(signal?: AbortSignal): Promise<WifiScanResult[]>;
  getLink(): Promise<WifiLinkInfo>;

  connect(params: WifiConnectParams, onProgress: (stage: WifiConnectProgressStage, message?: string) => void): Promise<ProviderConnectOutcome>;
  disconnect(): Promise<void>;

  snapshot(): Promise<WifiSnapshot>;
  restore(snapshot: WifiSnapshot): Promise<void>;
  /** Removes a network from the provider's configuration (no-op if unknown). */
  forget(ssid: string, providerRef: string | null): Promise<void>;
  setPriority(ssid: string, providerRef: string | null, priority: number): Promise<void>;
  setAutoConnect(ssid: string, providerRef: string | null, enabled: boolean): Promise<void>;

  /** Checks Internet reachability through the station interface. */
  probeInternet(link: WifiLinkInfo): Promise<InternetStatusDto>;
}
