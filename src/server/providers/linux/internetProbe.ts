import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import type { InternetProbeResultDto } from '@shared/types';

/**
 * Low-level Internet probes, all bound to the wlan0 address. Certificate verification is never
 * disabled; TLS errors are classified instead.
 */

const CLOCK_ERRORS = new Set(['CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_NOT_YET_VALID']);

/** 'clock' = certificate validity failed because the device clock is wrong (no RTC, before NTP). */
export function classifyTlsError(code: string | undefined): 'clock' | 'certificate' | 'network' {
  if (!code) return 'network';
  if (CLOCK_ERRORS.has(code)) return 'clock';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|DEPTH_ZERO/i.test(code)) return 'certificate';
  return 'network';
}

export function tcpProbe(host: string, port: number, localAddress: string, timeoutMs: number): Promise<InternetProbeResultDto> {
  return new Promise((resolve) => {
    const started = performance.now();
    const name = `tcp:${host}:${port}`;
    const socket = net.connect({ host, port, localAddress, timeout: timeoutMs });
    const done = (ok: boolean, error: string | null) => {
      socket.destroy();
      resolve({ name, ok, latencyMs: ok ? Math.round(performance.now() - started) : null, error });
    };
    socket.once('connect', () => done(true, null));
    socket.once('timeout', () => done(false, 'ETIMEDOUT'));
    socket.once('error', (e: NodeJS.ErrnoException) => done(false, e.code ?? e.message));
  });
}

export async function dnsProbe(name: string, servers: string[], localAddress: string, timeoutMs: number): Promise<InternetProbeResultDto> {
  const started = performance.now();
  const label = `dns:${name}`;
  if (!servers.length) return { name: label, ok: false, latencyMs: null, error: 'no DNS servers on wlan0' };
  const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
  try {
    resolver.setServers(servers);
    resolver.setLocalAddress(localAddress);
    const res = await resolver.resolve4(name);
    return { name: label, ok: res.length > 0, latencyMs: Math.round(performance.now() - started), error: res.length ? null : 'empty answer' };
  } catch (e) {
    return { name: label, ok: false, latencyMs: null, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message };
  }
}

export interface HttpsProbeResult extends InternetProbeResultDto {
  /** TLS validity failed because of the device clock (still proves a server answered). */
  clockSkew: boolean;
  /** Redirected to another host (typical captive portal). */
  redirected: boolean;
}

export function httpsProbe(url: string, localAddress: string, timeoutMs: number): Promise<HttpsProbeResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    const name = `https:${url}`;
    let settled = false;
    const finish = (r: Omit<HttpsProbeResult, 'name'>) => {
      if (settled) return;
      settled = true;
      resolve({ name, ...r });
    };
    const req = https.get(url, { localAddress, timeout: timeoutMs, agent: false, headers: { 'user-agent': 'rascal-device-manager/connectivity' } }, (res) => {
      const latency = Math.round(performance.now() - started);
      const location = res.headers.location;
      const redirected = !!location && (res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400 && new URL(location, url).host !== new URL(url).host;
      res.resume();
      finish({ ok: !redirected && (res.statusCode ?? 0) < 500, latencyMs: latency, error: redirected ? `redirect to ${new URL(location!, url).host}` : null, clockSkew: false, redirected });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (e: NodeJS.ErrnoException) => {
      const kind = classifyTlsError(e.code);
      finish({ ok: false, latencyMs: null, error: e.code ?? e.message, clockSkew: kind === 'clock', redirected: false });
    });
  });
}
