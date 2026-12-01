import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DeviceMode } from '@shared/types';
import { DEFAULT_AP_NETWORK, cidrOf, ipInCidr, isValidIPv4 } from '@shared/network';

/** Central AP network file on the device (shared with the root scripts). */
export const DEFAULT_AP_NETWORK_FILE = '/etc/rascal-device-manager/ap-network.conf';

export interface ApNetwork {
  address: string;
  prefixLength: number;
  dhcpStart: string;
  dhcpEnd: string;
  /** Where the values came from. */
  source: 'file' | 'env' | 'default';
}

/**
 * Effective AP network: /etc/rascal-device-manager/ap-network.conf (Linux mode; the single source
 * shared with rascal-ap-ready.sh, dnsmasq and the guard) → AP_ADDRESS/AP_DHCP_* environment →
 * DEFAULT_AP_NETWORK. Never derived from backups or rollback records.
 */
export function resolveApNetwork(e: { AP_ADDRESS?: string; AP_DHCP_START?: string; AP_DHCP_END?: string }, file: string | null): ApNetwork {
  const fromFile: Record<string, string> = {};
  if (file) {
    for (const line of file.split('\n')) {
      const m = line.match(/^\s*(AP_ADDRESS|AP_DHCP_START|AP_DHCP_END)\s*=\s*"?([0-9./]+)"?\s*$/);
      if (m) fromFile[m[1]!] = m[2]!;
    }
  }
  const addr = fromFile.AP_ADDRESS ?? e.AP_ADDRESS;
  const source: ApNetwork['source'] = fromFile.AP_ADDRESS ? 'file' : e.AP_ADDRESS ? 'env' : 'default';
  const [ip, prefix] = addr ? addr.split('/') : [DEFAULT_AP_NETWORK.address, String(DEFAULT_AP_NETWORK.prefixLength)];
  const prefixLength = Number(prefix);
  if (!ip || !isValidIPv4(ip) || !Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 30) {
    throw new ConfigError(`Invalid AP_ADDRESS ${addr} (${source})`);
  }
  const cidr = cidrOf(ip, prefixLength);
  // DHCP range: explicit values, else .10–.200 of the AP subnet when it is a /24, else the defaults.
  const base = ip.split('.').slice(0, 3).join('.');
  const dhcpStart = fromFile.AP_DHCP_START ?? e.AP_DHCP_START ?? (prefixLength === 24 ? `${base}.10` : DEFAULT_AP_NETWORK.dhcpStart);
  const dhcpEnd = fromFile.AP_DHCP_END ?? e.AP_DHCP_END ?? (prefixLength === 24 ? `${base}.200` : DEFAULT_AP_NETWORK.dhcpEnd);
  for (const [k, v] of [['AP_DHCP_START', dhcpStart], ['AP_DHCP_END', dhcpEnd]] as const) {
    if (!isValidIPv4(v) || !ipInCidr(v, cidr)) throw new ConfigError(`${k} ${v} is not inside the AP network ${cidr}`);
  }
  return { address: ip, prefixLength, dhcpStart, dhcpEnd, source };
}

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .optional()
    .transform((v) => (v === undefined ? fallback : ['true', '1', 'yes'].includes(v)));

const int = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).optional().default(fallback);

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const interfaceName = z.string().regex(/^[a-zA-Z0-9_.-]{1,15}$/, 'Invalid network interface name');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).optional().default('development'),
  DEVICE_MODE: z.enum(['mock', 'linux']).optional().default('mock'),
  HOST: z.string().optional().default('0.0.0.0'),
  PORT: int(3000, 1, 65535),
  DATA_DIR: z.string().optional().default('./data'),
  DATABASE_FILE: z.string().optional(),
  CLIENT_DIST_DIR: z.string().optional(),
  SERVE_CLIENT: bool(true),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  DEVICE_NAME: z.string().min(1).max(64).optional().default('Rascal Device'),

  // --- security / sessions ---
  SESSION_TTL_HOURS: int(12, 1, 24 * 30),
  SESSION_IDLE_MINUTES: int(30, 5, 24 * 60),
  COOKIE_SECURE: bool(false),
  TRUST_PROXY: bool(false),
  ALLOWED_CLIENT_CIDRS: csv,
  ADMIN_USERNAME: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{3,32}$/)
    .optional()
    .default('admin'),
  ADMIN_INITIAL_PASSWORD: z.string().optional().default(''),
  LOGIN_MAX_ATTEMPTS: int(5, 1, 100),
  LOGIN_WINDOW_MINUTES: int(15, 1, 24 * 60),
  LOGIN_LOCKOUT_MINUTES: int(15, 1, 24 * 60),
  API_RATE_LIMIT_PER_MINUTE: int(600, 30, 100000),

  // --- device integration ---
  WIFI_INTERFACE: interfaceName.optional().default('wlan0'),
  AP_INTERFACE: interfaceName.optional().default('ap0'),
  AP_SERVICE: z.string().optional().default('rascal-ap.service'),
  DHCP_SERVICE: z.string().optional().default('rascal-dhcp.service'),
  WIFI_SERVICE: z
    .string()
    .regex(/^[a-zA-Z0-9@_.-]+\.service$/, 'Must be a systemd service name')
    .optional()
    .default('netplan-wpa-wlan0.service'),
  /** Overrides only when ap-network.conf does not exist (development / mock). Default 192.168.50.1/24. */
  AP_ADDRESS: z
    .string()
    .regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/, 'Must be an address with prefix, e.g. 192.168.50.1/24')
    .optional(),
  AP_DHCP_START: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/).optional(),
  AP_DHCP_END: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/).optional(),
  /** Central AP network file (Linux mode). */
  AP_NETWORK_FILE: z.string().optional().default(DEFAULT_AP_NETWORK_FILE),
  /** Deprecated (1.1.0): a single budget for everything. Ignored in favour of the stage budgets. */
  WIFI_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().optional(),
  // Independent per-stage budgets (seconds) — see docs/ARCHITECTURE.md "Time budgets".
  WIFI_AP_SWITCH_TIMEOUT_SECONDS: int(45, 1, 600),
  WIFI_ASSOCIATION_TIMEOUT_SECONDS: int(60, 1, 600),
  WIFI_AUTH_TIMEOUT_SECONDS: int(60, 1, 600),
  WIFI_DHCP_TIMEOUT_SECONDS: int(30, 1, 600),
  WIFI_INTERNET_TIMEOUT_SECONDS: int(20, 1, 600),
  WIFI_ROLLBACK_TIMEOUT_SECONDS: int(150, 1, 1800),
  /** Hard upper bound for the whole connection (excluding rollback). */
  WIFI_TOTAL_TIMEOUT_SECONDS: int(300, 1, 1800),
  AP_CONFIRM_TIMEOUT_SECONDS: int(120, 1, 900),
  AUTO_CONNECT_ON_STARTUP: bool(true),
  INTERNET_CHECK_TARGETS: csv,
  /** Probe list, e.g. "tcp:1.1.1.1:443,tcp:8.8.8.8:443,dns:connectivity-check.ubuntu.com,https:https://example.com/". */
  INTERNET_PROBES: csv,
  WIFI_DFS_MAX_CAC_SECONDS: int(120, 0, 1200),
  /** DFS channels for the local AP: experimental opt-in, OFF by default (not verified on hardware). */
  WIFI_DFS_EXPERIMENTAL: bool(false),
  /** hostapd may stay in COUNTRY_UPDATE this long before the AP start counts as failed (helper.conf: COUNTRY_UPDATE_TIMEOUT). */
  WIFI_AP_COUNTRY_UPDATE_SECONDS: int(20, 5, 300),
  /** shared = one radio for AP+STA (Raspberry Pi), dual = independent radios (future). */
  WIFI_RADIO_MODE: z.enum(['shared', 'dual']).optional().default('shared'),
  TIME_SYNC_ENABLED: bool(true),
  INTERNET_CHECK_INTERVAL_SECONDS: int(30, 5, 3600),

  // --- linux mode only ---
  LINUX_ALLOW_SYSTEM_CHANGES: bool(false),
  LINUX_HELPER_PATH: z.string().optional().default('/usr/local/lib/rascal-device-manager/rascal-helper'),
  LINUX_USE_SUDO: bool(true),
  LINUX_HOSTAPD_CONFIG: z.string().optional().default('/etc/rascal-device-manager/hostapd-ap0.conf'),
  LINUX_DNSMASQ_CONFIG: z.string().optional().default('/etc/rascal-device-manager/dnsmasq-ap0.conf'),
  LINUX_DHCP_LEASES_FILE: z.string().optional().default('/var/lib/misc/dnsmasq.leases'),
  LINUX_WPA_CONFIG: z.string().optional().default('/etc/rascal-device-manager/wpa-wlan0.conf'),
  LINUX_WPA_CTRL: z.string().regex(/^\/run\/[a-zA-Z0-9_./-]+$/).optional().default('/run/wpa_supplicant'),
  LINUX_HOSTAPD_CTRL: z.string().regex(/^\/(var\/)?run\/[a-zA-Z0-9_./-]+$/).optional().default('/run/hostapd'),
  /** Read wpa_cli/hostapd_cli status directly through the control sockets (no sudo per poll). */
  LINUX_DIRECT_STATUS_READS: bool(true),
  /** Extra time the independent guard waits after the app's own deadline before it intervenes. */
  GUARD_MARGIN_SECONDS: int(90, 10, 3600),

  // --- mock mode only ---
  MOCK_SPEED: z.coerce.number().min(0.001).max(100).optional().default(1),
  /** Simulated radio: bcm43455 (DFS offload, like the Pi 4) or no-dfs. */
  MOCK_RADIO_PROFILE: z.enum(['bcm43455', 'no-dfs']).optional().default('bcm43455'),
  /** Simulated DFS AP start: stuck = hostapd stays in COUNTRY_UPDATE (as observed on the Pi 4), ok = CAC completes. */
  MOCK_DFS_START: z.enum(['stuck', 'ok']).optional().default('stuck'),
  /** Country announced by the simulated Kablonet modem (country IE); "none" disables it. */
  MOCK_COUNTRY_IE: z.string().regex(/^([A-Z]{2}|none)$/).optional().default('CN'),
});

export interface AppConfig {
  env: 'development' | 'production' | 'test';
  isProduction: boolean;
  deviceMode: DeviceMode;
  host: string;
  port: number;
  dataDir: string;
  databaseFile: string;
  clientDistDir: string;
  serveClient: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  deviceName: string;
  security: {
    sessionTtlMs: number;
    sessionIdleMs: number;
    cookieSecure: boolean;
    cookieName: string;
    trustProxy: boolean;
    allowedClientCidrs: string[];
    adminUsername: string;
    adminInitialPassword: string;
    login: { maxAttempts: number; windowMs: number; lockoutMs: number };
    apiRateLimitPerMinute: number;
  };
  network: {
    wifiInterface: string;
    apInterface: string;
    apService: string;
    dhcpService: string;
    wifiService: string;
    apAddress: string;
    apPrefixLength: number;
    /** "192.168.50.0/24" */
    apCidr: string;
    apDhcpStart: string;
    apDhcpEnd: string;
    apNetworkSource: 'file' | 'env' | 'default';
    apNetworkFile: string;
    budgets: ConnectBudgets;
    /** Set when the deprecated WIFI_CONNECT_TIMEOUT_SECONDS is present (warned at startup). */
    legacyConnectTimeoutSeconds: number | null;
    apConfirmTimeoutMs: number;
    autoConnectOnStartup: boolean;
    internetCheckTargets: { host: string; port: number }[];
    internetProbes: InternetProbeSpec[];
    dfsMaxCacSeconds: number;
    dfsExperimental: boolean;
    apCountryUpdateMs: number;
    radioMode: 'shared' | 'dual';
    timeSyncEnabled: boolean;
    internetCheckIntervalMs: number;
  };
  linux: {
    allowSystemChanges: boolean;
    helperPath: string;
    useSudo: boolean;
    hostapdConfig: string;
    dnsmasqConfig: string;
    dhcpLeasesFile: string;
    wpaConfig: string;
    wpaCtrl: string;
    hostapdCtrl: string;
    directStatusReads: boolean;
    guardMarginMs: number;
  };
  mock: { speed: number; radioProfile: 'bcm43455' | 'no-dfs'; dfsStart: 'stuck' | 'ok'; countryIe: string | null };
}

/** Per-stage time budgets in milliseconds (measured with the monotonic clock). */
export interface ConnectBudgets {
  apSwitchMs: number;
  associationMs: number;
  authenticationMs: number;
  dhcpMs: number;
  internetMs: number;
  rollbackMs: number;
  totalMs: number;
}

export type InternetProbeSpec =
  | { kind: 'tcp'; host: string; port: number }
  | { kind: 'dns'; name: string }
  | { kind: 'https'; url: string };

export class ConfigError extends Error {}

function parseProbes(values: string[], legacy: { host: string; port: number }[], legacySet: boolean): InternetProbeSpec[] {
  if (!values.length) {
    // Legacy INTERNET_CHECK_TARGETS (host:port) are still honoured as TCP probes.
    if (legacySet) return legacy.map((t) => ({ kind: 'tcp', host: t.host, port: t.port }));
    return [
      { kind: 'tcp', host: '1.1.1.1', port: 443 },
      { kind: 'tcp', host: '8.8.8.8', port: 443 },
      { kind: 'tcp', host: '9.9.9.9', port: 53 },
      { kind: 'dns', name: 'connectivity-check.ubuntu.com' },
    ];
  }
  return values.map((v) => {
    const [kind, ...rest] = v.split(':');
    const body = rest.join(':');
    if (kind === 'tcp') {
      const idx = body.lastIndexOf(':');
      const host = body.slice(0, idx);
      const port = Number(body.slice(idx + 1));
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`Invalid INTERNET_PROBES entry: ${v}`);
      return { kind: 'tcp', host, port };
    }
    if (kind === 'dns' && /^[a-z0-9.-]+$/i.test(body)) return { kind: 'dns', name: body };
    if (kind === 'https' && /^https:\/\//.test(body)) return { kind: 'https', url: body };
    throw new ConfigError(`Invalid INTERNET_PROBES entry: ${v}`);
  });
}

function parseTargets(values: string[]): { host: string; port: number }[] {
  const list = values.length ? values : ['1.1.1.1:53', '8.8.8.8:53', '9.9.9.9:53'];
  return list.map((entry) => {
    const [host, portRaw] = entry.split(':');
    const port = Number(portRaw ?? 53);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ConfigError(`Invalid INTERNET_CHECK_TARGETS entry: ${entry}`);
    }
    return { host, port };
  });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Record<string, string>> = {}): AppConfig {
  const parsed = EnvSchema.safeParse({ ...env, ...overrides });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid environment configuration: ${issues}`);
  }
  const e = parsed.data;

  let apFile: string | null = null;
  if (e.DEVICE_MODE === 'linux') {
    try {
      apFile = fs.readFileSync(e.AP_NETWORK_FILE, 'utf8');
    } catch {
      apFile = null; // not migrated yet / development: environment or defaults
    }
  }
  const ap = resolveApNetwork(e, apFile);
  const apCidr = cidrOf(ap.address, ap.prefixLength);
  // "ap" = the AP address / AP subnet, so rascal.env never repeats the address.
  const host = e.HOST === 'ap' ? ap.address : e.HOST;
  const allowedClientCidrs = e.ALLOWED_CLIENT_CIDRS.map((c) => (c === 'ap' ? apCidr : c));

  for (const cidr of allowedClientCidrs) {
    const [base] = cidr.split('/');
    if (!base || !ipInCidr(base, cidr)) throw new ConfigError(`Invalid ALLOWED_CLIENT_CIDRS entry: ${cidr}`);
  }

  const dataDir = path.resolve(e.DATA_DIR);
  const databaseFile = e.DATABASE_FILE === ':memory:' ? ':memory:' : path.resolve(e.DATABASE_FILE ?? path.join(dataDir, 'rascal.db'));

  return {
    env: e.NODE_ENV,
    isProduction: e.NODE_ENV === 'production',
    deviceMode: e.DEVICE_MODE,
    host,
    port: e.PORT,
    dataDir,
    databaseFile,
    clientDistDir: path.resolve(e.CLIENT_DIST_DIR ?? 'dist/client'),
    serveClient: e.SERVE_CLIENT,
    logLevel: e.LOG_LEVEL,
    deviceName: e.DEVICE_NAME,
    security: {
      sessionTtlMs: e.SESSION_TTL_HOURS * 3600_000,
      sessionIdleMs: e.SESSION_IDLE_MINUTES * 60_000,
      cookieSecure: e.COOKIE_SECURE,
      cookieName: e.COOKIE_SECURE ? '__Host-rdm_sid' : 'rdm_sid',
      trustProxy: e.TRUST_PROXY,
      allowedClientCidrs,
      adminUsername: e.ADMIN_USERNAME,
      adminInitialPassword: e.ADMIN_INITIAL_PASSWORD,
      login: {
        maxAttempts: e.LOGIN_MAX_ATTEMPTS,
        windowMs: e.LOGIN_WINDOW_MINUTES * 60_000,
        lockoutMs: e.LOGIN_LOCKOUT_MINUTES * 60_000,
      },
      apiRateLimitPerMinute: e.API_RATE_LIMIT_PER_MINUTE,
    },
    network: {
      wifiInterface: e.WIFI_INTERFACE,
      apInterface: e.AP_INTERFACE,
      apService: e.AP_SERVICE,
      dhcpService: e.DHCP_SERVICE,
      wifiService: e.WIFI_SERVICE,
      apAddress: ap.address,
      apPrefixLength: ap.prefixLength,
      apCidr,
      apDhcpStart: ap.dhcpStart,
      apDhcpEnd: ap.dhcpEnd,
      apNetworkSource: ap.source,
      apNetworkFile: e.AP_NETWORK_FILE,
      budgets: {
        apSwitchMs: e.WIFI_AP_SWITCH_TIMEOUT_SECONDS * 1000,
        associationMs: e.WIFI_ASSOCIATION_TIMEOUT_SECONDS * 1000,
        authenticationMs: e.WIFI_AUTH_TIMEOUT_SECONDS * 1000,
        dhcpMs: e.WIFI_DHCP_TIMEOUT_SECONDS * 1000,
        internetMs: e.WIFI_INTERNET_TIMEOUT_SECONDS * 1000,
        rollbackMs: e.WIFI_ROLLBACK_TIMEOUT_SECONDS * 1000,
        totalMs: e.WIFI_TOTAL_TIMEOUT_SECONDS * 1000,
      },
      legacyConnectTimeoutSeconds: e.WIFI_CONNECT_TIMEOUT_SECONDS ?? null,
      apConfirmTimeoutMs: e.AP_CONFIRM_TIMEOUT_SECONDS * 1000,
      autoConnectOnStartup: e.AUTO_CONNECT_ON_STARTUP,
      internetCheckTargets: parseTargets(e.INTERNET_CHECK_TARGETS),
      internetProbes: parseProbes(e.INTERNET_PROBES, parseTargets(e.INTERNET_CHECK_TARGETS), e.INTERNET_CHECK_TARGETS.length > 0),
      dfsMaxCacSeconds: e.WIFI_DFS_MAX_CAC_SECONDS,
      dfsExperimental: e.WIFI_DFS_EXPERIMENTAL,
      apCountryUpdateMs: e.WIFI_AP_COUNTRY_UPDATE_SECONDS * 1000,
      radioMode: e.WIFI_RADIO_MODE,
      timeSyncEnabled: e.TIME_SYNC_ENABLED,
      internetCheckIntervalMs: e.INTERNET_CHECK_INTERVAL_SECONDS * 1000,
    },
    linux: {
      allowSystemChanges: e.LINUX_ALLOW_SYSTEM_CHANGES,
      helperPath: e.LINUX_HELPER_PATH,
      useSudo: e.LINUX_USE_SUDO,
      hostapdConfig: e.LINUX_HOSTAPD_CONFIG,
      dnsmasqConfig: e.LINUX_DNSMASQ_CONFIG,
      dhcpLeasesFile: e.LINUX_DHCP_LEASES_FILE,
      wpaConfig: e.LINUX_WPA_CONFIG,
      wpaCtrl: e.LINUX_WPA_CTRL,
      hostapdCtrl: e.LINUX_HOSTAPD_CTRL,
      directStatusReads: e.LINUX_DIRECT_STATUS_READS,
      guardMarginMs: e.GUARD_MARGIN_SECONDS * 1000,
    },
    mock: { speed: e.MOCK_SPEED, radioProfile: e.MOCK_RADIO_PROFILE, dfsStart: e.MOCK_DFS_START, countryIe: e.MOCK_COUNTRY_IE === 'none' ? null : e.MOCK_COUNTRY_IE },
  };
}
