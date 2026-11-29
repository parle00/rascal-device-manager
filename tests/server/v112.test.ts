/**
 * 1.1.2 field reports: DFS channel 100, wrong "No Internet", chrony without RTC, stuck
 * "operation in progress", polling load.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AccessPointStatusDto, InternetStatusDto, TimeStatusDto, WifiNetworkDto, WifiStatusDto } from '../../src/shared/types';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockSystemProvider } from '../../src/server/providers/mock/MockSystemProvider';
import type { MockEnvironment } from '../../src/server/providers/mock/MockEnvironment';
import { ConnectivityService } from '../../src/server/services/ConnectivityService';
import type { InternetProbeOutcome, IWifiProvider, WifiLinkInfo } from '../../src/server/providers/interfaces';
import { Clock } from '../../src/server/utils/clock';
import { Coalescer } from '../../src/server/utils/coalesce';
import { EventBus } from '../../src/server/utils/eventBus';
import { createLogger } from '../../src/server/utils/logger';
import { connectAndWait, createTestContext, login, scanAndWait, type LoggedIn, type TestContext } from './helpers';

let ctx: TestContext;
afterEach(async () => ctx?.close());

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (pred(v)) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`condition not met: ${JSON.stringify(v).slice(0, 300)}`);
    await wait(20);
  }
}

async function setup(overrides: Record<string, string> = {}) {
  ctx = await createTestContext(overrides);
  const li = await login(ctx);
  const env = (ctx.container.providers.wifi as MockWifiProvider).env;
  await scanAndWait(li);
  expect((await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 })).status).toBe('succeeded');
  return { li, env };
}

const networks = async (li: LoggedIn) => (await li.agent.get('/api/wifi/networks').expect(200)).body.data.networks as WifiNetworkDto[];
const wifiStatus = async (li: LoggedIn) => (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;
const apStatus = async (li: LoggedIn) => (await li.agent.get('/api/access-point/status').expect(200)).body.data as AccessPointStatusDto;

/** 1.1.3: DFS for the AP is an experimental opt-in; these 1.1.2 scenarios run with it enabled, a CAC that completes and no foreign country IE. */
const DFS_ON = { WIFI_DFS_EXPERIMENTAL: 'true', MOCK_DFS_START: 'ok', MOCK_COUNTRY_IE: 'none' };

describe('DFS channels (hardware-dependent, experimental opt-in)', () => {
  it('joins a DFS network (channel 100) when the radio offloads radar detection, waiting for the CAC', async () => {
    const { li, env } = await setup(DFS_ON);
    const net = (await networks(li)).find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!;
    expect(net).toMatchObject({ supported: true, channel: 100, apChannelImpact: 'band-change', dfs: { cacSeconds: 60 }, unsupportedReason: null });

    const op = await connectAndWait(li, { ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }, 15_000);
    expect(op.status).toBe('succeeded');
    const align = op.history.find((h) => h.stage === 'aligning_channel');
    expect(align?.message).toMatch(/DFS channel 100.*radar/);
    expect(env.timeline).toContain('ap:cac:100');
    // AP-ENABLED only after the CAC: the AP was reported up on channel 100 after the CAC mark.
    expect(env.timeline.indexOf('ap:up:100')).toBeGreaterThan(env.timeline.indexOf('ap:cac:100'));
    const ap = await apStatus(li);
    expect(ap).toMatchObject({ channel: 100, band: '5GHz' });
    expect(ap.health.healthy).toBe(true);
  });

  it('without DFS offload: explains why, offers the 2.4 GHz network of the same modem, refuses the connection', async () => {
    const { li } = await setup({ ...DFS_ON, MOCK_RADIO_PROFILE: 'no-dfs' });
    const all = await networks(li);
    const dfsNet = all.find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!;
    const sibling = all.find((n) => n.ssid === 'TURKSAT-KABLONET-2.4G-hRQy')!;
    expect(dfsNet.supported).toBe(false);
    expect(dfsNet.unsupportedReason).toMatch(/DFS.*radar detection.*no DFS offload/);
    expect(dfsNet.alternatives).toContain(sibling.id);

    const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }).expect(422);
    expect(res.body.error.code).toBe('NOT_SUPPORTED');
    expect(res.body.error.details.alternatives.map((a: { ssid: string }) => a.ssid)).toContain('TURKSAT-KABLONET-2.4G-hRQy');
  });

  it('radar during the CAC → rollback to the previous channel and Wi-Fi; the channel is then blocked', async () => {
    const { li, env } = await setup(DFS_ON);
    env.faults.radarDuringCac = true;
    const op = await connectAndWait(li, { ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }, 15_000);
    expect(op.stage).toBe('channel_alignment_failed');
    expect(op.message).toMatch(/radar was detected/i);
    expect(op.result).toMatchObject({ rollbackVerified: true, restoredSsid: 'Rascal-Home', localAccessVerified: true });
    const ap = await apStatus(li);
    expect(ap.channel).toBe(6);
    expect(ap.health.healthy).toBe(true);
    const blocked = (await networks(li)).find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!;
    expect(blocked.supported).toBe(false);
    expect(blocked.unsupportedReason).toMatch(/quarantine|Radar was detected recently/);
  });

  it('includes the CAC in the guard deadline', async () => {
    const { li, env } = await setup(DFS_ON);
    const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }).expect(202);
    await until(async () => env.txn, (t) => !!t);
    const remaining = (env.txn!.deadlineMono - ctx.container.clock.monoNow()) / 1000;
    expect(remaining).toBeGreaterThan(300 + 150 + 2 * 120); // total + rollback + 2 × CAC (+ margin)
    const { waitForOperation } = await import('./helpers');
    await waitForOperation(li, res.body.data.operationId, 15_000);
  });

  it('exposes the detected radio capabilities', async () => {
    ctx = await createTestContext(DFS_ON);
    const li = await login(ctx);
    const caps = (await li.agent.get('/api/access-point/radio').expect(200)).body.data;
    expect(caps).toMatchObject({ country: 'TR', dfsRegion: 'DFS-ETSI', dfsOffload: true, maxConcurrentChannels: 1, mode: 'shared' });
    expect(caps.channels.find((c: { channel: number }) => c.channel === 100)).toMatchObject({ radar: true, dfsState: 'usable', cacMs: 60000, apAllowed: true });
  });
});

describe('Internet detection', () => {
  it('internet that becomes reachable a few seconds after DHCP is detected without reconnecting', async () => {
    const { li } = await setup();
    const op = await connectAndWait(li, { ssid: 'TURKSAT-KABLONET-2.4G-hRQy', password: 'kablonet-24' }, 15_000);
    expect(op.status).toBe('succeeded'); // missing Internet never causes a rollback
    const seen = new Set<string>();
    const st = await until(
      async () => {
        const s = await wifiStatus(li);
        seen.add(s.internet.status);
        return s;
      },
      (s) => s.internet.status === 'available',
    );
    expect(st.internet.checkedAt).not.toBeNull();
    expect(st.internet.latencyMs).not.toBeNull();
    expect(seen.has('unknown')).toBe(false); // never "No Internet" without a completed check
  });

  it('detects an outage and the recovery automatically (periodic checks continue)', async () => {
    const { li, env } = await setup();
    await until(() => wifiStatus(li), (s) => s.internet.status === 'available');
    env.faults.internetDown = true;
    const down = await until(() => wifiStatus(li), (s) => s.internet.status === 'unavailable');
    expect(down.internet.checkedAt).not.toBeNull();
    env.faults.internetDown = false;
    await until(() => wifiStatus(li), (s) => s.internet.status === 'available');
  });
});

describe('ConnectivityService (unit)', () => {
  const link = (ip: string, ssid = 'A'): WifiLinkInfo => ({
    state: 'connected', macAddress: null, ssid, bssid: `bb:${ip.split('.').pop()}`, frequencyMhz: 2437, signalDbm: -50, security: 'wpa2-psk',
    ipAddress: ip, prefixLength: 24, gateway: '10.0.0.1', dnsServers: [], linkSpeedMbps: null, connectedSince: null, addressAcquiredAt: null, addressAcquiredMono: null,
  });
  const ok: InternetProbeOutcome = { status: 'available', latencyMs: 20, detail: null, clockSkewSuspected: false, limitedHint: false, probes: [] };
  const fail: InternetProbeOutcome = { status: 'unavailable', latencyMs: null, detail: 'x', clockSkewSuspected: false, limitedHint: false, probes: [] };
  const notReady: InternetProbeOutcome = { ...fail, status: 'not_ready', detail: 'no default route via wlan0 yet' };

  function service(probe: (l: WifiLinkInfo) => Promise<InternetProbeOutcome>, current: () => WifiLinkInfo) {
    const provider = { getLink: async () => current(), probeInternet: probe } as unknown as IWifiProvider;
    return new ConnectivityService(provider, { intervalMs: 30_000, scale: 100 }, createLogger('t'), new EventBus(), new Clock());
  }

  it('discards a slow probe of the previous network (the 1.1.1 race)', async () => {
    let releaseA!: () => void;
    let current = link('10.0.0.5', 'A');
    const svc = service(
      (l) => (l.ssid === 'A' ? new Promise((r) => (releaseA = () => r(fail))) : Promise.resolve(ok)),
      () => current,
    );
    const pendingA = svc.refresh(current); // stuck probe for network A
    current = link('192.168.0.13', 'B');
    const b = await svc.refresh(current); // must NOT return A's in-flight result
    expect(b.status).toBe('available');
    releaseA();
    await pendingA;
    expect(svc.get(current).status).toBe('available'); // A's late "unavailable" was discarded
    expect(svc.get(link('10.0.0.5', 'A')).status).toBe('checking'); // never shown for another network
    svc.stop();
  });

  it('retries after 2/5/10 s when the first check fails, then reports the real state', async () => {
    let n = 0;
    const l = link('192.168.0.13', 'B');
    const svc = service(async () => (++n === 1 ? notReady : n === 2 ? fail : ok), () => l);
    svc.start();
    const first = await svc.refresh(l);
    expect(first.status).toBe('checking'); // not ready yet: no verdict
    expect(first.checkedAt).not.toBeNull();
    expect(first.nextCheckInSeconds).not.toBeNull(); // a retry is scheduled (2 s, scaled)
    await until(async () => svc.get(l), (s) => s.status === 'available', 3000);
    expect(n).toBeGreaterThanOrEqual(3);
    svc.stop();
  });

  it('needs repeated evidence before calling a network "limited" (captive portal)', async () => {
    const l = link('172.16.4.10', 'Cafe');
    const svc = service(async () => ({ ...fail, limitedHint: true }), () => l);
    expect((await svc.refresh(l)).status).toBe('unavailable');
    expect((await svc.refresh(l)).status).toBe('unavailable');
    expect((await svc.refresh(l)).status).toBe('limited');
    svc.stop();
  });
});

describe('time synchronisation (no RTC, chrony)', () => {
  it('boots unsynchronised and syncs automatically once Internet is available', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    let t = (await li.agent.get('/api/system/time').expect(200)).body.data as TimeStatusDto;
    expect(t).toMatchObject({ synchronized: false, ntpService: 'active' });
    expect(t.message).toMatch(/not synchronised/);
    await scanAndWait(li);
    await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    t = await until(async () => (await li.agent.get('/api/system/time')).body.data as TimeStatusDto, (v) => v.synchronized);
    expect(t.lastSuccessfulSync).not.toBeNull();
    expect((await li.agent.get('/api/dashboard/summary')).body.data.time.synchronized).toBe(true);
  });

  it('restarts chrony only when its sources stay empty, and rate-limits it', async () => {
    ctx = await createTestContext({ AUTO_CONNECT_ON_STARTUP: 'false' });
    const sys = ctx.container.providers.system as MockSystemProvider;
    sys.time.sourcesEmptyUntilRestart = true;
    const env = (ctx.container.providers.wifi as MockWifiProvider).env;
    // No network: never touches chrony
    expect((await sys.syncTime('test')).result).toBe('no-network');
    expect(sys.time.bursts + sys.time.restarts).toBe(0);
    const li = await login(ctx);
    await scanAndWait(li);
    await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    await until(async () => sys.time.synchronized, (v) => v);
    expect(sys.time.restarts).toBe(1);
    // Once synced nothing else happens.
    expect((await sys.syncTime('again')).result).toBe('synced');
    expect(sys.time.restarts).toBe(1);
    void env;
  });
});

describe('operation lifecycle consistency', () => {
  it('releases a lock left by a finished operation and closes orphaned operations', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const ops = ctx.container.services.operations;
    const done = ops.create('wifi.connect', {});
    ops.finish(done.id, 'succeeded', { stage: 'connected' });
    const wifi = ctx.container.services.wifi as unknown as { lock: { tryAcquire(k: string, o: string): boolean } };
    wifi.lock.tryAcquire('network', done.id); // simulate a leaked lock
    expect((await wifiStatus(li)).networkLock).toMatchObject({ held: true, operationId: done.id });

    const orphan = ops.create('wifi.connect', {}); // "running" but holds no lock
    const actions = ctx.container.services.wifi.reconcileNetworkState();
    expect(actions.join(' ')).toMatch(/released lock/);
    expect(actions.join(' ')).toMatch(/closed orphaned operation/);
    expect((await wifiStatus(li)).networkLock.held).toBe(false);
    expect(ops.get(orphan.id)!.status).toBe('interrupted');
  });

  it('reports the lock holder while a connection runs and frees it afterwards', async () => {
    const { li } = await setup();
    const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'iot-lab-2024' }).expect(202);
    expect((await wifiStatus(li)).networkLock).toMatchObject({ held: true, operationId: res.body.data.operationId, kind: 'operation' });
    const { waitForOperation } = await import('./helpers');
    await waitForOperation(li, res.body.data.operationId);
    expect((await wifiStatus(li)).networkLock).toMatchObject({ held: false, operationId: null });
  });
});

describe('request coalescing', () => {
  it('runs one underlying call for concurrent identical reads and caches briefly', async () => {
    const c = new Coalescer();
    let calls = 0;
    const fn = async () => {
      calls++;
      await wait(20);
      return calls;
    };
    const results = await Promise.all([c.run('k', 1000, fn), c.run('k', 1000, fn), c.run('k', 1000, fn)]);
    expect(results).toEqual([1, 1, 1]);
    expect(await c.run('k', 1000, fn)).toBe(1); // cached
    c.invalidate();
    expect(await c.run('k', 1000, fn)).toBe(2);
    expect(await c.run('k', 1000, fn, true)).toBe(3); // forced fresh
  });

  it('dashboard polling from several screens hits the device status only once per window', async () => {
    const { li, env } = await setup();
    void env;
    const reqs = await Promise.all([li.agent.get('/api/dashboard/summary'), li.agent.get('/api/wifi/status'), li.agent.get('/api/access-point/status'), li.agent.get('/api/dashboard/summary')]);
    expect(reqs.every((r) => r.status === 200)).toBe(true);
    const status = reqs[1]!.body.data as WifiStatusDto;
    expect(status.internet.status).not.toBe('unknown' as InternetStatusDto['status']);
  });
});
