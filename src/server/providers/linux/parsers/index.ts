/**
 * Pure parsers for the output of Linux networking tools.
 * They have no side effects and are covered by unit tests (tests/server/parsers.test.ts),
 * so behaviour can be validated without a Raspberry Pi.
 */
import type { LogEntryDto, LogLevel, ServiceState, WifiSecurity } from '@shared/types';
import type { WifiScanResult } from '../../interfaces';

// ---------------------------------------------------------------------------
// wpa_cli
// ---------------------------------------------------------------------------

/** Decodes wpa_supplicant's printf_encode() escaping (\xNN, \\, \", \n, \r, \t, \e). */
export function decodeWpaString(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1]!;
      if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 2, i + 4))) {
        bytes.push(parseInt(value.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
      const map: Record<string, number> = { '\\': 0x5c, '"': 0x22, n: 0x0a, r: 0x0d, t: 0x09, e: 0x1b };
      if (next in map) {
        bytes.push(map[next]!);
        i += 1;
        continue;
      }
    }
    bytes.push(...new TextEncoder().encode(ch));
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

export function securityFromFlags(flags: string): WifiSecurity {
  const f = flags.toUpperCase();
  if (/EAP/.test(f)) return 'wpa2-enterprise';
  const sae = /SAE/.test(f);
  const wpa2psk = /(WPA2|RSN)-[^\]]*PSK/.test(f);
  const wpa1psk = /\[WPA-[^\]]*PSK/.test(f);
  if (sae && wpa2psk) return 'wpa2-wpa3';
  if (sae) return 'wpa3-sae';
  if (wpa2psk && wpa1psk) return 'wpa-wpa2-psk';
  if (wpa2psk) return 'wpa2-psk';
  if (wpa1psk) return 'wpa-psk';
  if (/WEP/.test(f)) return 'wep';
  return 'open';
}

/** Parses `wpa_cli scan_results`. */
export function parseWpaScanResults(output: string): WifiScanResult[] {
  const results: WifiScanResult[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim() || line.startsWith('bssid /') || line.startsWith('Selected interface')) continue;
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    const [bssid, freq, signal, flags, ...ssidParts] = parts;
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(bssid!)) continue;
    results.push({
      bssid: bssid!.toLowerCase(),
      frequencyMhz: Number(freq),
      signalDbm: Number(signal),
      security: securityFromFlags(flags ?? ''),
      ssid: decodeWpaString(ssidParts.join('\t')),
    });
  }
  return results;
}

/** Parses key=value output such as `wpa_cli status` or `hostapd_cli status`. */
export function parseKeyValue(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

export interface WpaListedNetwork {
  id: number;
  ssid: string;
  bssid: string;
  flags: string[];
}

/** Parses `wpa_cli list_networks`. */
export function parseWpaListNetworks(output: string): WpaListedNetwork[] {
  const list: WpaListedNetwork[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim() || line.startsWith('network id') || line.startsWith('Selected interface')) continue;
    const [id, ssid, bssid, flags] = line.split('\t');
    if (id === undefined || !/^\d+$/.test(id)) continue;
    list.push({
      id: Number(id),
      ssid: decodeWpaString(ssid ?? ''),
      bssid: bssid ?? 'any',
      flags: (flags ?? '').match(/\[[^\]]+\]/g)?.map((f) => f.slice(1, -1)) ?? [],
    });
  }
  return list;
}

// ---------------------------------------------------------------------------
// iw
// ---------------------------------------------------------------------------

export interface IwStation {
  macAddress: string;
  inactiveMs: number | null;
  rxBytes: number | null;
  txBytes: number | null;
  signalDbm: number | null;
  connectedSeconds: number | null;
}

/** Parses `iw dev ap0 station dump`. */
export function parseIwStationDump(output: string): IwStation[] {
  const stations: IwStation[] = [];
  let current: IwStation | null = null;
  for (const raw of output.split('\n')) {
    const header = raw.match(/^Station ([0-9a-f:]{17})/i);
    if (header) {
      current = { macAddress: header[1]!.toLowerCase(), inactiveMs: null, rxBytes: null, txBytes: null, signalDbm: null, connectedSeconds: null };
      stations.push(current);
      continue;
    }
    if (!current) continue;
    const [key, value] = raw.split(':').map((s) => s.trim());
    if (!key || value === undefined) continue;
    const num = parseInt(value, 10);
    if (Number.isNaN(num)) continue;
    if (key === 'inactive time') current.inactiveMs = num;
    else if (key === 'rx bytes') current.rxBytes = num;
    else if (key === 'tx bytes') current.txBytes = num;
    else if (key === 'signal') current.signalDbm = num;
    else if (key === 'connected time') current.connectedSeconds = num;
  }
  return stations;
}

export interface IwLink {
  connected: boolean;
  bssid: string | null;
  ssid: string | null;
  frequencyMhz: number | null;
  signalDbm: number | null;
  txBitrateMbps: number | null;
}

/** Parses `iw dev wlan0 link`. */
export function parseIwLink(output: string): IwLink {
  const bssid = output.match(/Connected to ([0-9a-f:]{17})/i)?.[1]?.toLowerCase() ?? null;
  const num = (re: RegExp) => {
    const m = output.match(re)?.[1];
    return m === undefined ? null : Number(m);
  };
  return {
    connected: !!bssid,
    bssid,
    ssid: output.match(/^\s*SSID: (.*)$/m)?.[1] ?? null,
    frequencyMhz: num(/freq: (\d+(?:\.\d+)?)/),
    signalDbm: num(/signal: (-?\d+) dBm/),
    txBitrateMbps: num(/tx bitrate: (\d+(?:\.\d+)?) MBit\/s/),
  };
}

// ---------------------------------------------------------------------------
// dnsmasq / hostapd
// ---------------------------------------------------------------------------

export interface DhcpLease {
  expiresAt: string | null;
  macAddress: string;
  ipAddress: string;
  hostname: string | null;
}

/** Parses /var/lib/misc/dnsmasq.leases: "<expiry> <mac> <ip> <hostname|*> <client-id|*>". */
export function parseDnsmasqLeases(content: string): DhcpLease[] {
  return content
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 4 && /^[0-9a-f:]{17}$/i.test(p[1]!))
    .map(([expiry, mac, ip, host]) => ({
      expiresAt: expiry === '0' ? null : new Date(Number(expiry) * 1000).toISOString(),
      macAddress: mac!.toLowerCase(),
      ipAddress: ip!,
      hostname: host && host !== '*' ? host : null,
    }));
}

/** Parses hostapd.conf style files (key=value, # comments). */
export function parseConfigFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

/** Reads the SSID from hostapd config (`ssid=` or hex/quoted `ssid2=`). */
export function hostapdSsid(conf: Record<string, string>): string {
  const ssid2 = conf.ssid2;
  if (ssid2) {
    if (ssid2.startsWith('"') && ssid2.endsWith('"')) return ssid2.slice(1, -1);
    if (ssid2.startsWith('P"')) return decodeWpaString(ssid2.slice(2, -1));
    if (/^[0-9a-fA-F]+$/.test(ssid2)) return Buffer.from(ssid2, 'hex').toString('utf8');
  }
  return conf.ssid ?? '';
}

/** dnsmasq "dhcp-range=[tag,]start,end[,mask][,lease]" */
export function parseDhcpRange(value: string | undefined): { start: string; end: string; mask: string | null } | null {
  if (!value) return null;
  const ips = value.split(',').filter((p) => /^\d+\.\d+\.\d+\.\d+$/.test(p.trim()));
  if (ips.length < 2) return null;
  return { start: ips[0]!.trim(), end: ips[1]!.trim(), mask: ips[2]?.trim() ?? null };
}

// ---------------------------------------------------------------------------
// /proc and systemd
// ---------------------------------------------------------------------------

export interface CpuTimes {
  idle: number;
  total: number;
}

export function parseProcStat(content: string): CpuTimes | null {
  const line = content.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  const total = values.reduce((a, b) => a + b, 0);
  return { idle, total };
}

export function cpuUsageBetween(a: CpuTimes, b: CpuTimes): number {
  const total = b.total - a.total;
  if (total <= 0) return 0;
  return Math.round((1 - (b.idle - a.idle) / total) * 1000) / 10;
}

export function parseMeminfo(content: string): { totalBytes: number; availableBytes: number } {
  const kb = (key: string) => Number(content.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1] ?? 0) * 1024;
  return { totalBytes: kb('MemTotal'), availableBytes: kb('MemAvailable') };
}

export function parseSystemctlShow(output: string): {
  state: ServiceState;
  subState: string | null;
  enabled: boolean | null;
  since: string | null;
  description: string | null;
} {
  const kv = parseKeyValue(output);
  const known: ServiceState[] = ['active', 'inactive', 'failed', 'activating', 'deactivating'];
  const state = known.includes(kv.ActiveState as ServiceState) ? (kv.ActiveState as ServiceState) : 'unknown';
  const sinceRaw = kv.ActiveEnterTimestamp;
  const since = sinceRaw && sinceRaw !== 'n/a' && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw).toISOString() : null;
  return {
    state,
    subState: kv.SubState || null,
    enabled: kv.UnitFileState ? kv.UnitFileState === 'enabled' : null,
    since,
    description: kv.Description || null,
  };
}

const PRIORITY_LEVEL: LogLevel[] = ['error', 'error', 'error', 'error', 'warn', 'info', 'info', 'debug'];

/** Parses `journalctl -o json` (one JSON object per line). */
export function parseJournalJson(output: string): LogEntryDto[] {
  const entries: LogEntryDto[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const rawMessage = obj.MESSAGE;
      const message = Array.isArray(rawMessage) ? Buffer.from(rawMessage as number[]).toString('utf8') : String(rawMessage ?? '');
      const micros = Number(obj.__REALTIME_TIMESTAMP ?? 0);
      entries.push({
        id: String(obj.__CURSOR ?? `${micros}-${entries.length}`),
        timestamp: new Date(Math.floor(micros / 1000)).toISOString(),
        level: PRIORITY_LEVEL[Number(obj.PRIORITY ?? 6)] ?? 'info',
        source: String(obj.SYSLOG_IDENTIFIER ?? obj._SYSTEMD_UNIT ?? 'system'),
        message,
      });
    } catch {
      /* skip malformed line */
    }
  }
  return entries;
}

export interface IpAddrInfo {
  macAddress: string | null;
  ipv4: string | null;
  prefixLength: number | null;
  operState: string | null;
  /** Every IPv4 address (ap0 carries old and new address during an AP network migration). */
  ipv4All?: { address: string; prefixLength: number }[];
}

/** Parses `ip -j addr show dev <if>`. */
export function parseIpAddrJson(output: string): IpAddrInfo {
  try {
    const list = JSON.parse(output) as {
      address?: string;
      operstate?: string;
      addr_info?: { family: string; local: string; prefixlen: number }[];
    }[];
    const dev = list[0];
    const all = (dev?.addr_info ?? []).filter((a) => a.family === 'inet').map((a) => ({ address: a.local, prefixLength: a.prefixlen }));
    const v4 = all[0];
    return { macAddress: dev?.address ?? null, ipv4: v4?.address ?? null, prefixLength: v4?.prefixLength ?? null, operState: dev?.operstate ?? null, ipv4All: all };
  } catch {
    return { macAddress: null, ipv4: null, prefixLength: null, operState: null, ipv4All: [] };
  }
}

/** Parses `ip -j route show default dev <if>`. */
export function parseDefaultGateway(output: string): string | null {
  try {
    const routes = JSON.parse(output) as { dst?: string; gateway?: string }[];
    return routes.find((r) => r.dst === 'default' && r.gateway)?.gateway ?? null;
  } catch {
    return null;
  }
}

/** Parses `resolvectl dns <if>` → "Link 3 (wlan0): 192.168.0.1 1.1.1.1". */
export function parseResolvectlDns(output: string): string[] {
  const idx = output.indexOf(':');
  if (idx < 0) return [];
  return output
    .slice(idx + 1)
    .trim()
    .split(/\s+/)
    .filter((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s));
}

export interface IwInfo {
  type: string | null;
  ssid: string | null;
  channel: number | null;
  frequencyMhz: number | null;
}

/**
 * Parses `iw dev <if> info`. The "channel" line reflects the physical radio channel, which
 * can differ from what hostapd reports (single radio shared by ap0 and wlan0).
 *   channel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz
 */
export function parseIwInfo(output: string): IwInfo {
  const ch = output.match(/^\s*channel (\d+) \((\d+(?:\.\d+)?) MHz\)/m);
  return {
    type: output.match(/^\s*type (\S+)/m)?.[1] ?? null,
    ssid: output.match(/^\s*ssid (.+)$/m)?.[1] ?? null,
    channel: ch ? Number(ch[1]) : null,
    frequencyMhz: ch ? Math.round(Number(ch[2])) : null,
  };
}

export interface GuardTxnRecord {
  kind: string;
  id: string;
  bootId: string;
  remainingSeconds: number;
  fromPreviousBoot: boolean;
  wifiBackupId: string | null;
  apBackupId: string | null;
  previousChannel: number | null;
  previousHwMode: string | null;
  attempts: number;
}

/** Parses `rascal-helper txn-status` (KEY=VALUE lines, or "none"). */
export function parseGuardTxn(output: string): GuardTxnRecord | null {
  if (!output.trim() || output.trim() === 'none') return null;
  const kv = parseKeyValue(output);
  if (!kv.ID || !kv.KIND || kv.REMAINING === undefined) return null;
  const opt = (v: string | undefined) => (v && v !== '-' ? v : null);
  return {
    kind: kv.KIND,
    id: kv.ID,
    bootId: kv.BOOT_ID ?? '',
    remainingSeconds: Math.max(0, Number(kv.REMAINING) || 0),
    fromPreviousBoot: kv.FROM_PREVIOUS_BOOT === '1',
    wifiBackupId: opt(kv.WIFI_BACKUP),
    apBackupId: opt(kv.AP_BACKUP),
    previousChannel: opt(kv.PREV_CHANNEL) ? Number(kv.PREV_CHANNEL) : null,
    previousHwMode: opt(kv.PREV_HW_MODE),
    attempts: Number(kv.ATTEMPTS ?? 0),
  };
}

/** LAST_FAILED_* lines of the transaction status (terminal rollback failure, not yet acknowledged). */
export function parseGuardFailure(output: string): { id: string; kind: string; attempts: number; failedAt: string | null; fromPreviousBoot: boolean; reason: string } | null {
  const kv = parseKeyValue(output);
  if (!kv.LAST_FAILED_ID || !/^[0-9a-f-]{36}$/i.test(kv.LAST_FAILED_ID)) return null;
  return {
    id: kv.LAST_FAILED_ID,
    kind: kv.LAST_FAILED_KIND ?? 'unknown',
    attempts: Number(kv.LAST_FAILED_ATTEMPTS ?? 0) || 0,
    failedAt: kv.LAST_FAILED_AT || null,
    fromPreviousBoot: kv.LAST_FAILED_PREVIOUS_BOOT === '1',
    reason: kv.LAST_FAILED_REASON ?? '',
  };
}

// ---------------------------------------------------------------------------
// Radio capabilities: iw phy / iw list, iw reg get, ip route get
// ---------------------------------------------------------------------------

export interface PhyChannel {
  channel: number;
  frequencyMhz: number;
  disabled: boolean;
  noIr: boolean;
  radar: boolean;
  dfsState: 'usable' | 'available' | 'unavailable' | null;
  cacMs: number | null;
}

export interface PhyInfo {
  phy: string | null;
  channels: PhyChannel[];
  dfsOffload: boolean;
  channelSwitch: boolean;
  /** Highest "#channels <= N" among interface combinations that allow AP and managed together. */
  maxConcurrentChannels: number;
}

/**
 * Parses `iw phy <phy> info` (same format as `iw list`). Frequency lines look like:
 *   * 5500.0 MHz [100] (20.0 dBm) (radar detection)
 *     DFS state: usable (for 1234 sec)
 *     DFS CAC time: 60000 ms
 *   * 5720 MHz [144] (disabled)
 *   * 5745 MHz [149] (14.0 dBm) (no IR)
 */
export function parseIwPhy(output: string): PhyInfo {
  const channels: PhyChannel[] = [];
  let current: PhyChannel | null = null;
  for (const raw of output.split('\n')) {
    const f = raw.match(/^\s*\*\s+(\d+(?:\.\d+)?) MHz \[(\d+)\](.*)$/);
    if (f) {
      const rest = f[3]!.toLowerCase();
      current = {
        frequencyMhz: Math.round(Number(f[1])),
        channel: Number(f[2]),
        disabled: rest.includes('(disabled)'),
        noIr: rest.includes('no ir') || rest.includes('passive scan') || rest.includes('no ibss'),
        radar: rest.includes('radar detection'),
        dfsState: null,
        cacMs: null,
      };
      channels.push(current);
      continue;
    }
    if (!current) continue;
    const state = raw.match(/^\s*DFS state:\s*(usable|available|unavailable)/i);
    if (state) {
      current.dfsState = state[1]!.toLowerCase() as PhyChannel['dfsState'];
      continue;
    }
    const cac = raw.match(/^\s*DFS CAC time:\s*(\d+)\s*ms/i);
    if (cac) {
      current.cacMs = Number(cac[1]);
      continue;
    }
    // `iw phy <phy> channels` prints the flags on their own lines (one tab + two spaces).
    if (/^\s+No IR\s*$/i.test(raw) || /^\s+Passive scan\s*$/i.test(raw) || /^\s+No IBSS\s*$/i.test(raw)) {
      current.noIr = true;
      continue;
    }
    if (/^\s+Radar detection\s*$/i.test(raw)) {
      current.radar = true;
      continue;
    }
    if (/^\s+(Maximum TX power|Channel widths|DFS|Allowed|No (HT40|80|160)|Indoor)/i.test(raw)) continue;
    // A non-indented or differently formatted line ends the per-frequency details.
    if (!/^\s{3,}/.test(raw) && !/^\t {2}\S/.test(raw)) current = null;
  }

  let maxChannels = 1;
  for (const m of output.matchAll(/^\s*\*\s*(.+#channels\s*<=\s*(\d+).*)$/gm)) {
    const combo = m[1]!;
    if (/managed/.test(combo) && /\bAP\b/.test(combo)) maxChannels = Math.max(maxChannels, Number(m[2]));
  }
  // Dedupe channels (iw lists every band; keep the first occurrence of each frequency).
  const seen = new Set<number>();
  return {
    phy: output.match(/^Wiphy\s+(\S+)/m)?.[1] ?? null,
    channels: channels.filter((c) => (seen.has(c.frequencyMhz) ? false : (seen.add(c.frequencyMhz), true))),
    dfsOffload: /\bDFS_OFFLOAD\b/.test(output),
    channelSwitch: /^\s*\*\s*channel_switch\s*$/m.test(output) || /Device supports channel switch/i.test(output),
    maxConcurrentChannels: maxChannels,
  };
}

export interface RegDomain {
  alpha2: string;
  dfsRegion: string | null;
}

/**
 * Parses `iw reg get`. Modern iw prints a "global" section and one section per wiphy that has its
 * own domain ("phy#0" or "phy#0 (self-managed)"); old iw prints only one "country XX:" line.
 *   global
 *   country 98: DFS-UNSET        ← intersection (user setting × country IE)
 *   phy#0
 *   country 99: DFS-UNSET        ← driver-built domain
 * `country` / `dfsRegion` are the global values (compatibility).
 */
export function parseIwReg(output: string): { country: string | null; dfsRegion: string | null; global: RegDomain | null; phy: (RegDomain & { name: string; selfManaged: boolean }) | null } {
  let section: 'global' | 'phy' | 'none' = 'none';
  let phyName = '';
  let selfManaged = false;
  let global: RegDomain | null = null;
  let phy: (RegDomain & { name: string; selfManaged: boolean }) | null = null;
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd();
    if (/^global\s*$/.test(line)) {
      section = 'global';
      continue;
    }
    const p = line.match(/^(phy#\d+)(\s*\(self-managed\))?\s*$/);
    if (p) {
      section = 'phy';
      phyName = p[1]!;
      selfManaged = !!p[2];
      continue;
    }
    const c = line.match(/^country\s+([A-Z0-9]{2}):\s*(DFS-[A-Z]+)?/);
    if (!c) continue;
    const dom = { alpha2: c[1]!, dfsRegion: c[2] ?? null };
    if (section === 'phy') {
      if (!phy) phy = { ...dom, name: phyName, selfManaged };
    } else if (!global) {
      global = dom;
    }
  }
  return { country: global?.alpha2 ?? null, dfsRegion: global?.dfsRegion ?? null, global, phy };
}

/** /run/rascal-helper/ap-start.status (written by rascal-ap-setup.sh / rascal-ap-ready.sh). */
export function parseApStartStatus(text: string, uptimeSeconds: number): {
  channel: number | null;
  hwMode: string | null;
  result: 'starting' | 'enabled' | 'failed';
  phase: string | null;
  failure: string | null;
  phases: { state: string; atSeconds: number }[];
  diagnostic: string | null;
  fallbackFrom: number | null;
  ageSeconds: number | null;
} | null {
  const kv = parseKeyValue(text);
  if (!kv.RESULT || !['starting', 'enabled', 'failed'].includes(kv.RESULT)) return null;
  const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null);
  const at = num(kv.AT_MONO);
  return {
    channel: num(kv.CHANNEL),
    hwMode: kv.HW_MODE || null,
    result: kv.RESULT as 'starting' | 'enabled' | 'failed',
    phase: kv.PHASE || null,
    failure: kv.FAIL || null,
    phases: (kv.PHASES ?? '')
      .split(',')
      .map((x) => x.match(/^([A-Z_]+)@(\d+)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ state: m[1]!, atSeconds: Number(m[2]) })),
    diagnostic: kv.DIAG && /^[0-9A-Za-z_.-]+$/.test(kv.DIAG) ? kv.DIAG : null,
    fallbackFrom: num(kv.FALLBACK_FROM),
    ageSeconds: at !== null ? Math.max(0, Math.round(uptimeSeconds - at)) : null,
  };
}

/** /run/rascal-helper/dfs.status: ALLOW_DFS, QUARANTINE="100:reason:remaining:count …", VERIFIED_*. */
export function parseDfsStatus(text: string, uptimeSeconds: number): {
  allowDfs: string | null;
  quarantine: { channel: number; reason: string; remainingSeconds: number; count: number }[];
  verified: { channel: number; at: string } | null;
} {
  const kv = parseKeyValue(text);
  const published = Number(kv.PUBLISHED_MONO ?? NaN);
  const elapsed = Number.isFinite(published) ? Math.max(0, uptimeSeconds - published) : 0;
  const quarantine = (kv.QUARANTINE ?? '')
    .split(/\s+/)
    .map((e) => e.match(/^(\d{1,3}):([a-z0-9_-]+):(\d+):(\d+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ channel: Number(m[1]), reason: m[2]!, remainingSeconds: Math.max(0, Math.round(Number(m[3]) - elapsed)), count: Number(m[4]) }))
    .filter((q) => q.remainingSeconds > 0);
  const vch = Number(kv.VERIFIED_CHANNEL ?? NaN);
  return {
    allowDfs: kv.ALLOW_DFS ?? null,
    quarantine,
    verified: Number.isFinite(vch) && kv.VERIFIED_AT ? { channel: vch, at: kv.VERIFIED_AT } : null,
  };
}

/** /run/rascal-helper/rollback.status (guard progress, world-readable). */
export function parseRollbackStatus(text: string): {
  id: string | null;
  state: 'queued' | 'running' | 'verified' | 'failed' | null;
  steps: { id: string; status: string; ms: number | null; detail: string | null }[];
  detail: string | null;
} {
  const lines = text.split('\n');
  const kv = parseKeyValue(text);
  const steps = lines
    .map((l) => l.match(/^STEP=([a-z0-9_]+):(ok|failed|timeout|skipped|running):(\d*):?(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ id: m[1]!, status: m[2]!, ms: m[3] ? Number(m[3]) * 1000 : null, detail: m[4] ? m[4].trim() || null : null }));
  const state = kv.STATE && ['queued', 'running', 'verified', 'failed'].includes(kv.STATE) ? (kv.STATE as 'queued') : null;
  return { id: kv.ID ?? null, state, steps, detail: kv.DETAIL || null };
}

/** `iw dev <if> info` → "wiphy 0" → "phy0". */
export function parseWiphy(output: string): string | null {
  const m = output.match(/^\s*wiphy\s+(\d+)/m);
  return m ? `phy${m[1]}` : null;
}

/** `ip -j route get <ip> from <src>` → outgoing device. */
export function parseRouteGetDev(output: string): string | null {
  try {
    const routes = JSON.parse(output) as { dev?: string }[];
    return routes[0]?.dev ?? null;
  } catch {
    return output.match(/\bdev\s+(\S+)/)?.[1] ?? null;
  }
}

/** chronyc -n tracking */
export function parseChronyTracking(output: string): { stratum: number | null; leapStatus: string | null; refTime: string | null } {
  const stratum = output.match(/^Stratum\s*:\s*(\d+)/m)?.[1];
  const leap = output.match(/^Leap status\s*:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const ref = output.match(/^Ref time \(UTC\)\s*:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const refDate = ref && !Number.isNaN(Date.parse(`${ref} UTC`)) && !ref.startsWith('Thu Jan 01 00:00:00 1970') ? new Date(`${ref} UTC`).toISOString() : null;
  return { stratum: stratum !== undefined ? Number(stratum) : null, leapStatus: leap, refTime: refDate };
}
