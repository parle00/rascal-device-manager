/**
 * Data transfer objects shared between the server and the client.
 *
 * Rule: nothing in here may ever carry a Wi-Fi password, PSK, password hash or
 * session secret. Response DTOs are built explicitly by mappers on the server.
 */

// ---------------------------------------------------------------------------
// App / meta
// ---------------------------------------------------------------------------

export type DeviceMode = 'mock' | 'linux';

export interface ModuleInfoDto {
  id: string;
  name: string;
  enabled: boolean;
}

export interface AppMetaDto {
  name: string;
  version: string;
  deviceMode: DeviceMode;
  systemChangesEnabled: boolean;
  modules: ModuleInfoDto[];
  serverTime: string;
}

export interface HealthDto {
  status: 'ok';
  uptimeSeconds: number;
  serverTime: string;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export interface UserDto {
  id: number;
  username: string;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  passwordChangedAt: string | null;
}

export interface SessionInfoDto {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
  idleTimeoutSeconds: number;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

// ---------------------------------------------------------------------------
// Wi-Fi
// ---------------------------------------------------------------------------

export type WifiBand = '2.4GHz' | '5GHz' | '6GHz';

export type WifiSecurity =
  | 'open'
  | 'wep'
  | 'wpa-psk'
  | 'wpa2-psk'
  | 'wpa-wpa2-psk'
  | 'wpa2-wpa3'
  | 'wpa3-sae'
  | 'wpa2-enterprise';

/**
 * How connecting to a network affects the local access point.
 * The device has a single radio running AP + STA, so both interfaces must share a channel.
 *  - none:           same channel, no interruption
 *  - channel-change: AP must move to another channel in the same band (brief AP restart)
 *  - band-change:    AP must move to the other band (2.4 ⇄ 5 GHz); 2.4 GHz-only clients may lose the panel
 *  - unsupported:    AP cannot operate on that channel (DFS / 6 GHz); not joinable in AP+STA mode
 */
export type ApChannelImpact = 'none' | 'channel-change' | 'band-change' | 'unsupported';

export interface WifiNetworkDto {
  /** Stable key for the list (BSSID). */
  id: string;
  ssid: string;
  hidden: boolean;
  bssid: string;
  signalDbm: number;
  signalQuality: number;
  signalLevel: 0 | 1 | 2 | 3 | 4;
  frequencyMhz: number;
  channel: number;
  band: WifiBand;
  security: WifiSecurity;
  secured: boolean;
  /** False for networks the device cannot join (e.g. WPA2-Enterprise, WEP). */
  supported: boolean;
  connected: boolean;
  saved: boolean;
  savedNetworkId: number | null;
  apChannelImpact: ApChannelImpact;
  /** DFS channel: the AP must pass a Channel Availability Check (radar listening) first. */
  dfs: { cacSeconds: number } | null;
  /** Technical reason when `supported` is false (shown to the user, never hidden). */
  unsupportedReason: string | null;
  /** Ids of supported networks that look like the same router (other band / sibling SSID). */
  alternatives: string[];
}

export interface WifiNetworksDto {
  networks: WifiNetworkDto[];
  scannedAt: string | null;
  scanning: boolean;
  activeScanOperationId: string | null;
}

/**
 * limited = repeated evidence of a captive portal / isolated network (never from a single probe).
 */
export type InternetStatus = 'available' | 'unavailable' | 'limited' | 'unknown' | 'checking';

export interface InternetProbeResultDto {
  name: string;
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface InternetStatusDto {
  status: InternetStatus;
  /** Time of the last COMPLETED check (null while the first check of this network runs). */
  checkedAt: string | null;
  latencyMs: number | null;
  detail?: string | null;
  /** HTTPS probe failed because the device clock is wrong (certificate "not yet valid"/expired). */
  clockSkewSuspected?: boolean;
  probes?: InternetProbeResultDto[];
  /** Seconds until the next scheduled check (retry 2/5/10 s, then periodic). */
  nextCheckInSeconds?: number | null;
}

export type WifiLinkState = 'disconnected' | 'connecting' | 'connected';

export interface WifiStatusDto {
  /**
   * Set when the station's network overlaps the device's own access point network (e.g. both
   * 192.168.50.0/24): local access and routing break. Human-readable explanation.
   */
  subnetConflict?: string | null;
  interface: string;
  macAddress: string | null;
  state: WifiLinkState;
  ssid: string | null;
  bssid: string | null;
  frequencyMhz: number | null;
  channel: number | null;
  band: WifiBand | null;
  signalDbm: number | null;
  signalQuality: number | null;
  signalLevel: 0 | 1 | 2 | 3 | 4 | null;
  security: WifiSecurity | null;
  ipAddress: string | null;
  prefixLength: number | null;
  gateway: string | null;
  dnsServers: string[];
  linkSpeedMbps: number | null;
  connectedSince: string | null;
  savedNetworkId: number | null;
  internet: InternetStatusDto;
  activeOperationId: string | null;
  /** Set while a network transaction is open or an independent rollback is still pending. */
  networkGuard: NetworkGuardStatusDto;
  networkLock: NetworkLockStatusDto;
}

/**
 * The backend's network lock — the single source of truth for "is a network change running?".
 * The UI enables/disables network actions from this, never from cached client state.
 */
export interface NetworkLockStatusDto {
  held: boolean;
  /** Pollable operation holding the lock (null for internal recovery holders). */
  operationId: string | null;
  kind: 'operation' | 'recovery' | null;
}

export interface NetworkGuardStatusDto {
  pending: boolean;
  kind: 'wifi.connect' | 'ap.config' | null;
  deadlineAt: string | null;
  /**
   * Seconds until the guard intervenes, measured on the device's monotonic clock.
   * Clients must use this (not deadlineAt): the device has no RTC and its wall clock can be off.
   */
  remainingSeconds: number | null;
  /**
   * A transaction whose rollback could not be verified within the attempt limit (default 3) and
   * was closed as failed (terminal). The record is kept on the device; shown until acknowledged.
   */
  lastFailure?: NetworkGuardFailureDto | null;
}

export interface NetworkGuardFailureDto {
  id: string;
  kind: string;
  attempts: number;
  failedAt: string | null;
  fromPreviousBoot: boolean;
  reason: string;
}

export interface WifiConnectRequest {
  ssid: string;
  bssid?: string;
  password?: string;
  hidden?: boolean;
  security?: WifiSecurity;
  /** Connect using credentials of an already saved network. */
  savedNetworkId?: number;
  /** Persist the network after a successful connection (default: true). */
  save?: boolean;
  autoConnect?: boolean;
}

export type WifiConnectOutcome =
  | 'internet_available'
  | 'connected_without_internet'
  | 'incorrect_password'
  | 'network_unavailable'
  | 'connection_failed'
  | 'channel_alignment_failed'
  | 'subnet_conflict'
  | 'timeout';

export interface WifiConnectResultDto {
  outcome: WifiConnectOutcome;
  ssid: string;
  ipAddress: string | null;
  savedNetworkId: number | null;
  /** True only when the rollback was performed AND verified. */
  rolledBack: boolean;
  rollbackVerified: boolean;
  /** Problems found while rolling back / verifying (empty on success). */
  rollbackIssues: string[];
  /** AP broadcasting + AP IP + DHCP verified after the operation. */
  localAccessVerified: boolean;
  restoredSsid: string | null;
  /** Every rollback step with its real outcome (1.1.3). Absent on operations from older versions. */
  rollbackSteps?: RollbackStepDto[];
  /** Set when an unverified rollback was completed later (network guard / manual recovery). */
  recoveredLater?: { at: string; detail: string } | null;
}

export type RollbackStepStatus = 'ok' | 'failed' | 'timeout' | 'skipped' | 'running' | 'recovered';

export interface RollbackStepDto {
  id: string;
  label: string;
  status: RollbackStepStatus;
  detail: string | null;
  durationMs: number | null;
  /** panel = this app; guard = the independent root network guard (rascal-network-guard). */
  source: 'panel' | 'guard';
}

export interface SavedNetworkDto {
  id: number;
  ssid: string;
  security: WifiSecurity;
  hidden: boolean;
  autoConnect: boolean;
  priority: number;
  lastConnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
  inRange: boolean;
  connected: boolean;
  signalLevel: 0 | 1 | 2 | 3 | 4 | null;
}

export interface SavedNetworkUpdateRequest {
  autoConnect?: boolean;
  priority?: number;
}

// ---------------------------------------------------------------------------
// Operations (long running tasks)
// ---------------------------------------------------------------------------

export type OperationType =
  | 'wifi.scan'
  | 'wifi.connect'
  | 'wifi.disconnect'
  | 'ap.config'
  | 'system.reboot'
  | 'system.shutdown';

export type OperationStatus =
  | 'pending'
  | 'running'
  | 'awaiting_confirmation'
  | 'succeeded'
  | 'failed'
  | 'rolled_back'
  | 'interrupted';

export const TERMINAL_OPERATION_STATUSES: readonly OperationStatus[] = [
  'succeeded',
  'failed',
  'rolled_back',
  'interrupted',
];

export type WifiConnectStage =
  | 'queued'
  | 'backing_up'
  | 'disconnecting'
  | 'aligning_channel'
  | 'verifying_ap'
  | 'connecting'
  | 'authenticating'
  | 'obtaining_ip'
  | 'verifying_connection'
  | 'verifying_internet'
  | 'committing'
  | 'connected'
  | 'connected_no_internet'
  | 'incorrect_password'
  | 'network_unavailable'
  | 'connection_failed'
  | 'channel_alignment_failed'
  | 'subnet_conflict'
  | 'timeout'
  | 'rolling_back'
  | 'restoring_ap'
  | 'restoring_wifi'
  | 'verifying_rollback'
  | 'guard_rollback';

export interface OperationHistoryEntryDto {
  stage: string;
  at: string;
  message?: string;
}

export interface OperationDto<TResult = unknown> {
  id: string;
  type: OperationType;
  status: OperationStatus;
  stage: string;
  message: string | null;
  errorCode: string | null;
  history: OperationHistoryEntryDto[];
  result: TResult | null;
  deadlineAt: string | null;
  /** Monotonic, server-computed time left until deadlineAt (null if none). Prefer this for countdowns. */
  remainingSeconds: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface OperationStartedDto {
  operationId: string;
}

// ---------------------------------------------------------------------------
// Access point
// ---------------------------------------------------------------------------

export type ApSecurity = 'open' | 'wpa2-psk' | 'wpa2-wpa3' | 'wpa3-sae';
export type ApBand = '2.4GHz' | '5GHz';

export interface AccessPointConfigDto {
  interface: string;
  ssid: string;
  security: ApSecurity;
  hasPassword: boolean;
  ipAddress: string;
  subnetMask: string;
  dhcpStart: string;
  dhcpEnd: string;
  channel: number;
  band: ApBand;
  frequencyMhz: number;
  countryCode: string;
}

export interface AccessPointConfigUpdateRequest {
  ssid?: string;
  password?: string;
  security?: ApSecurity;
  ipAddress?: string;
  subnetMask?: string;
  dhcpStart?: string;
  dhcpEnd?: string;
  channel?: number;
  band?: ApBand;
}

export interface ApCapabilitiesDto {
  canChangeSsid: boolean;
  canChangePassword: boolean;
  canChangeSecurity: boolean;
  canChangeChannel: boolean;
  canChangeNetwork: boolean;
}

export interface PendingApChangeDto {
  operationId: string;
  deadlineAt: string;
  /** Monotonic, server-computed seconds left. Prefer this over deadlineAt. */
  remainingSeconds: number;
  changedFields: string[];
}

/** degraded = hostapd runs but the AP IP or DHCP is missing (clients cannot reach the panel). */
export type AccessPointState = 'active' | 'degraded' | 'inactive' | 'restarting' | 'error';

/**
 * healthy    broadcast + AP address + DHCP up, channel information consistent
 * degraded   local access works, but something is inconsistent (e.g. hostapd's channel is stale)
 * recovering a restart / recovery is in progress
 * unhealthy  local access is broken (no broadcast, no AP address or no DHCP)
 */
export type ApHealthState = 'healthy' | 'degraded' | 'recovering' | 'unhealthy';

/** AP health is more than "service active": broadcast + AP address + DHCP must all be up. */
export interface ApHealthDto {
  state: ApHealthState;
  /** True when local access works (healthy or degraded). */
  healthy: boolean;
  serviceActive: boolean;
  broadcasting: boolean;
  ipAssigned: boolean;
  dhcpActive: boolean;
  /** Channel hostapd reports. */
  hostapdChannel: number | null;
  /** Channel the physical interface is really on (iw). Authoritative. */
  radioChannel: number | null;
  /** Channel written in the managed hostapd configuration (used on the next AP start). */
  configChannel: number | null;
  /** hostapd state (ENABLED, COUNTRY_UPDATE, DFS, DISABLED, …) when readable. */
  hostapdState?: string | null;
  /** Hard problems: local access is broken. */
  issues: string[];
  /** Soft problems: local access works but information is inconsistent. Never trigger restarts. */
  warnings: string[];
  checkedAt: string;
}

export interface AccessPointStatusDto {
  interface: string;
  state: AccessPointState;
  ssid: string;
  channel: number;
  frequencyMhz: number;
  band: ApBand;
  security: ApSecurity;
  ipAddress: string;
  macAddress: string | null;
  clientCount: number;
  uptimeSeconds: number | null;
  /** True while the station interface pins the radio to its channel. */
  channelLockedBySta: boolean;
  capabilities: ApCapabilitiesDto;
  pendingChange: PendingApChangeDto | null;
  health: ApHealthDto;
}

export interface ConnectedClientDto {
  macAddress: string;
  ipAddress: string | null;
  hostname: string | null;
  connectedSeconds: number | null;
  lastSeenAt: string | null;
  signalDbm: number | null;
  rxBytes: number | null;
  txBytes: number | null;
  /** True when the station is associated right now (vs. only a DHCP lease). */
  associated: boolean;
}

export interface ApConfigChangeResultDto {
  operationId: string;
  requiresConfirmation: boolean;
  deadlineAt: string | null;
  changedFields: string[];
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export interface SystemInfoDto {
  deviceName: string;
  model: string;
  os: string;
  kernel: string;
  architecture: string;
  hostname: string;
  serialNumber: string | null;
  uptimeSeconds: number;
  bootedAt: string;
  appVersion: string;
  nodeVersion: string;
  deviceMode: DeviceMode;
}

export interface SystemResourcesDto {
  cpu: {
    usagePercent: number;
    cores: number;
    loadAverage: [number, number, number];
    temperatureC: number | null;
    frequencyMhz: number | null;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usagePercent: number;
  };
  disk: {
    mount: string;
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    usagePercent: number;
  };
  sampledAt: string;
}

export type ServiceState = 'active' | 'inactive' | 'failed' | 'activating' | 'deactivating' | 'unknown';

export interface ServiceStatusDto {
  name: string;
  displayName: string;
  description: string;
  state: ServiceState;
  subState: string | null;
  enabled: boolean | null;
  since: string | null;
  critical: boolean;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntryDto {
  id: string;
  timestamp: string;
  level: LogLevel;
  source: string;
  message: string;
}

export interface LogsDto {
  entries: LogEntryDto[];
  sources: string[];
}

export interface PowerActionResultDto {
  operationId: string;
  simulated: boolean;
  scheduledAt: string;
}

export interface TimeStatusDto {
  /** Device wall clock (ISO). Only meaningful when `synchronized` is true. */
  systemTime: string;
  timezone: string | null;
  ntpService: 'active' | 'inactive' | 'not-installed' | 'unknown';
  synchronized: boolean;
  chrony: { installed: boolean; stratum: number | null; leapStatus: string | null; sources: number | null };
  lastSuccessfulSync: string | null;
  /** A sync attempt (online/refresh/burst) is running or scheduled. */
  syncing: boolean;
  lastAttempt: { at: string; result: string } | null;
  message: string | null;
}

// ---------------------------------------------------------------------------
// Radio capabilities (single or dual radio, regulatory / DFS)
// ---------------------------------------------------------------------------

export type DfsState = 'usable' | 'available' | 'unavailable';

export interface RadioChannelDto {
  channel: number;
  frequencyMhz: number;
  band: WifiBand;
  disabled: boolean;
  noIr: boolean;
  radar: boolean;
  dfsState: DfsState | null;
  cacMs: number | null;
  staAllowed: boolean;
  apAllowed: boolean;
  /** Why the AP may not use this channel (null when allowed). */
  apReason: string | null;
}

/**
 * Regulatory state as the kernel reports it (`iw reg get`). Special codes: 00 = world,
 * 98 = intersection of several requests (e.g. user setting + an access point's country IE),
 * 99 = built by the driver. Only a real two-letter country is a usable basis for DFS.
 */
export type RegulatoryKind = 'country' | 'world' | 'intersected' | 'driver' | 'unknown';

export interface RegulatoryDomainDto {
  alpha2: string;
  dfsRegion: string | null;
  kind: RegulatoryKind;
}

export interface RegulatoryChangeDto {
  at: string;
  from: string | null;
  to: string | null;
  /** Best-effort explanation (e.g. country IE of the upstream access point). */
  cause: string | null;
}

export interface RegulatoryInfoDto {
  global: RegulatoryDomainDto | null;
  phy: (RegulatoryDomainDto & { selfManaged: boolean }) | null;
  /** country_code of the managed hostapd configuration. */
  configuredCountry: string | null;
  /** Global domain is a real country equal to the configured one. */
  matchesConfigured: boolean;
  /** The domain differs from the configured country while the station is associated (COUNTRY_IE). */
  countryIeSuspected: boolean;
  note: string | null;
  history: RegulatoryChangeDto[];
}

export interface DfsQuarantineDto {
  channel: number;
  reason: string;
  remainingSeconds: number;
  count: number;
}

/** Last AP start as recorded by rascal-ap-ready.sh (hostapd phases tracked separately). */
export interface ApStartStatusDto {
  channel: number | null;
  band: ApBand | null;
  result: 'starting' | 'enabled' | 'failed';
  /** Last hostapd state seen (COUNTRY_UPDATE, DFS, ENABLED, …). */
  phase: string | null;
  /** country_update_timeout, cac_timeout, dfs_failed, no_ir, service_failed, enable_timeout, … */
  failure: string | null;
  /** hostapd states with the seconds after start at which they were entered. */
  phases: { state: string; atSeconds: number }[];
  /** Diagnostic bundle collected for a failed start. */
  diagnostic: string | null;
  fallbackFrom: number | null;
  ageSeconds: number | null;
}

export interface DiagnosticBundleDto {
  name: string;
  sizeBytes: number | null;
}

export interface RadioCapabilitiesDto {
  phy: string | null;
  country: string | null;
  dfsRegion: string | null;
  /**
   * The driver ADVERTISES radar detection for the AP (NL80211_EXT_FEATURE_DFS_OFFLOAD).
   * This is not proof that DFS works: see dfsOffloadVerified.
   */
  dfsOffload: boolean;
  /** A DFS channel actually reached AP-ENABLED on this device (null = never verified). */
  dfsOffloadVerified: { channel: number; at: string } | null;
  /** DFS for the AP is an experimental opt-in (WIFI_DFS_EXPERIMENTAL / ALLOW_DFS=experimental). */
  dfsExperimental: boolean;
  regulatory: RegulatoryInfoDto;
  quarantine: DfsQuarantineDto[];
  lastApStart: ApStartStatusDto | null;
  /** Driver advertises channel switch (CSA) support. */
  channelSwitch: boolean;
  /** Max distinct channels across interfaces (1 = AP and STA must share a channel). */
  maxConcurrentChannels: number;
  /** shared = single radio (AP follows STA); dual = independent AP and STA radios. */
  mode: 'shared' | 'dual';
  dfsMaxCacSeconds: number;
  channels: RadioChannelDto[];
  detectedAt: string;
  source: 'iw' | 'mock' | 'fallback';
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export interface DashboardSummaryDto {
  info: SystemInfoDto;
  resources: SystemResourcesDto;
  wifi: WifiStatusDto;
  accessPoint: AccessPointStatusDto;
  services: ServiceStatusDto[];
  time: TimeStatusDto;
}
