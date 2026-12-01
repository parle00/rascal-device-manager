/**
 * Pure network helpers shared by the client (form validation, display) and the
 * server (validation, providers). No Node or DOM APIs may be used here.
 */

import type { WifiBand } from './types';

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;

export function isValidIPv4(value: string): boolean {
  return IPV4_RE.test(value);
}

export function isValidMac(value: string): boolean {
  return MAC_RE.test(value);
}

export function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + Number(octet)) >>> 0, 0);
}

export function intToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

/** Returns true if the dotted mask is a contiguous valid netmask (e.g. 255.255.255.0). */
export function isValidSubnetMask(mask: string): boolean {
  if (!isValidIPv4(mask)) return false;
  const value = ipToInt(mask);
  if (value === 0) return false;
  const inverted = ~value >>> 0;
  return (inverted & (inverted + 1)) === 0;
}

export function maskToPrefix(mask: string): number {
  let value = ipToInt(mask);
  let bits = 0;
  while (value) {
    bits += value & 1;
    value >>>= 1;
  }
  return bits;
}

export function prefixToMask(prefix: number): string {
  if (prefix <= 0) return '0.0.0.0';
  return intToIp((0xffffffff << (32 - prefix)) >>> 0);
}

export function sameSubnet(a: string, b: string, mask: string): boolean {
  const m = ipToInt(mask);
  return (ipToInt(a) & m) === (ipToInt(b) & m);
}

export function networkAddress(ip: string, mask: string): string {
  return intToIp((ipToInt(ip) & ipToInt(mask)) >>> 0);
}

export function broadcastAddress(ip: string, mask: string): string {
  return intToIp(((ipToInt(ip) & ipToInt(mask)) | (~ipToInt(mask) >>> 0)) >>> 0);
}

/** Parses "a.b.c.d/nn" and checks whether `ip` belongs to it. */
export function ipInCidr(ip: string, cidr: string): boolean {
  const [base, prefixRaw] = cidr.split('/');
  if (!base || !isValidIPv4(base) || !isValidIPv4(ip)) return false;
  const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  return sameSubnet(ip, base, prefixToMask(prefix));
}

/**
 * The device's own access point network — the ONE place its defaults are defined in code.
 * On a device the effective values come from /etc/rascal-device-manager/ap-network.conf (read by
 * the panel and by the root scripts); these are the defaults for new installations (1.1.4).
 */
export const DEFAULT_AP_NETWORK = {
  address: '192.168.50.1',
  prefixLength: 24,
  dhcpStart: '192.168.50.10',
  dhcpEnd: '192.168.50.200',
} as const;

/** The pre-1.1.4 network. Only used to recognise and migrate old configuration — never applied. */
export const LEGACY_AP_NETWORK = {
  address: '192.168.1.1',
  prefixLength: 24,
  dhcpStart: '192.168.1.10',
  dhcpEnd: '192.168.1.200',
} as const;

/** "192.168.50.1", 24 → "192.168.50.0/24" */
export function cidrOf(ip: string, prefixLength: number): string {
  return `${networkAddress(ip, prefixToMask(prefixLength))}/${prefixLength}`;
}

/** Do two networks (address + prefix) share any address? */
export function subnetsOverlap(a: { ip: string; prefixLength: number }, b: { ip: string; prefixLength: number }): boolean {
  const p = Math.min(a.prefixLength, b.prefixLength);
  const mask = prefixToMask(p);
  return networkAddress(a.ip, mask) === networkAddress(b.ip, mask);
}

export function frequencyToChannel(freqMhz: number): number {
  if (freqMhz === 2484) return 14;
  if (freqMhz >= 2412 && freqMhz <= 2472) return (freqMhz - 2407) / 5;
  if (freqMhz >= 5160 && freqMhz <= 5885) return (freqMhz - 5000) / 5;
  if (freqMhz >= 5955 && freqMhz <= 7115) return (freqMhz - 5950) / 5;
  return 0;
}

export function channelToFrequency(channel: number, band: WifiBand = channel <= 14 ? '2.4GHz' : '5GHz'): number {
  if (band === '2.4GHz') return channel === 14 ? 2484 : 2407 + channel * 5;
  if (band === '5GHz') return 5000 + channel * 5;
  return 5950 + channel * 5;
}

export function bandFromFrequency(freqMhz: number): WifiBand {
  if (freqMhz < 3000) return '2.4GHz';
  if (freqMhz < 5925) return '5GHz';
  return '6GHz';
}

/** Rough RSSI → quality mapping commonly used by network managers (-100 dBm → 0 %, -50 dBm → 100 %). */
export function signalQualityFromDbm(dbm: number): number {
  if (dbm <= -100) return 0;
  if (dbm >= -50) return 100;
  return Math.round(2 * (dbm + 100));
}

export function signalLevelFromDbm(dbm: number): 0 | 1 | 2 | 3 | 4 {
  if (dbm >= -55) return 4;
  if (dbm >= -65) return 3;
  if (dbm >= -75) return 2;
  if (dbm >= -85) return 1;
  return 0;
}

/** Valid 2.4 GHz channels for an AP (1–13, ETSI). */
export const AP_CHANNELS_24 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] as const;
/** Non-DFS 5 GHz channels typically usable by a Raspberry Pi AP. */
export const AP_CHANNELS_5 = [36, 40, 44, 48, 149, 153, 157, 161, 165] as const;

/** Printable ASCII, 8–63 characters: the WPA passphrase rules. */
export function isValidWpaPassphrase(value: string): boolean {
  return value.length >= 8 && value.length <= 63 && /^[\x20-\x7e]+$/.test(value);
}

/** SSIDs are 1–32 bytes. We measure UTF-8 bytes, not characters. */
export function ssidByteLength(ssid: string): number {
  return new TextEncoder().encode(ssid).length;
}

export function isValidSsid(ssid: string): boolean {
  const len = ssidByteLength(ssid);
  // Control characters are rejected to keep config files and logs sane.
  return len >= 1 && len <= 32 && !/[\u0000-\u001f\u007f]/.test(ssid);
}
