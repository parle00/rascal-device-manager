/**
 * 1.1.1 regressions found on the real Raspberry Pi: stage time budgets, clock jumps without RTC,
 * hostapd/physical channel drift, guard behaviour and concurrency.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { AccessPointStatusDto, OperationDto, WifiConnectResultDto, WifiStatusDto } from '../../src/shared/types';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockNetworkGuard } from '../../src/server/providers/mock/MockNetworkGuard';
import type { MockEnvironment } from '../../src/server/providers/mock/MockEnvironment';
import { MOCK_NETWORKS } from '../../src/server/providers/mock/MockEnvironment';
import { ADMIN_PASSWORD, connectAndWait, createTestContext, login, scanAndWait, waitForOperation, type LoggedIn, type TestContext } from './helpers';

const DAY = 86_400_000;
let ctx: TestContext;
afterEach(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

async function setup(overrides: Record<string, string> = {}) {
  ctx = await createTestContext(overrides);
  const li = await login(ctx);
  const env = (ctx.container.providers.wifi as MockWifiProvider).env;
  const guard = ctx.container.providers.guard as MockNetworkGuard;
  await scanAndWait(li);
  expect((await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 })).status).toBe('succeeded');
  return { li, env, guard };
}

const status = async (li: LoggedIn) => ({
  wifi: (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto,
  ap: (await li.agent.get('/api/access-point/status').expect(200)).body.data as AccessPointStatusDto,
});

describe('connection time budgets', () => {
  it('succeeds when authentication takes 43 s and DHCP then needs 20 s (independent budgets)', async () => {
    const { li } = await setup();
    const op = await connectAndWait(li, { ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }, 15_000);
    expect(op.status).toBe('succeeded');
    const timings = (op as unknown as { payload?: unknown }).payload; // payload is not exposed…
    expect(timings).toBeUndefined();
    const raw = ctx.container.services.operations.get(op.id)!;
    expect(raw.payload.timings).toMatchObject({ authenticationMs: 43_000, dhcpMs: 20_000, handshakeAttempts: 1 });
    expect((await status(li)).wifi).toMatchObject({ ssid: 'Slow-Auth-AP', channel: 13 });
  });

  it('gives DHCP its own budget: a lease slower than WIFI_DHCP_TIMEOUT_SECONDS fails and rolls back', async () => {
    const { li } = await setup({ WIFI_DHCP_TIMEOUT_SECONDS: '10' });
    const op = await connectAndWait(li, { ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }, 15_000);
    expect(op.stage).toBe('connection_failed');
    expect(op.message).toMatch(/no IP address was assigned within the 10 s DHCP budget/);
    expect(op.result).toMatchObject({ rollbackVerified: true, restoredSsid: 'Rascal-Home' });
  });

  it('reports which phase ran out: authentication budget', async () => {
    const { li } = await setup({ WIFI_AUTH_TIMEOUT_SECONDS: '30' });
    const op = await connectAndWait(li, { ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }, 15_000);
    expect(op.stage).toBe('timeout');
    expect(op.message).toMatch(/Authentication did not complete within its 30 s budget/);
    expect(op.result).toMatchObject({ rollbackVerified: true });
  });

  it('enforces the overall upper bound across all phases', async () => {
    const { li } = await setup({ WIFI_TOTAL_TIMEOUT_SECONDS: '50' });
    const op = await connectAndWait(li, { ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }, 15_000);
    expect(op.stage).toBe('timeout');
    expect(op.message).toMatch(/whole connection exceeded its 50 s limit/);
    expect(op.result).toMatchObject({ rollbackVerified: true, restoredSsid: 'Rascal-Home' });
    expect((await status(li)).ap.health.healthy).toBe(true);
  });

  it('does not restart the AP when the target is on the same channel and band', async () => {
    const { li, env } = await setup();
    const before = env.apRestarts;
    const op = await connectAndWait(li, { ssid: 'Workshop-Printer' }); // channel 6, like Rascal-Home
    expect(op.status).toBe('succeeded');
    expect(op.history.map((h) => h.stage)).not.toContain('aligning_channel');
    expect(env.apRestarts).toBe(before);
  });
});

describe('clock jumps (no RTC, NTP corrections)', () => {
  it('NTP jumping the clock forward does not expire the guard transaction, the connection or the session', async () => {
    const { li, env, guard } = await setup();
    const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }).expect(202);
    await new Promise((r) => setTimeout(r, 150));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 48 * DAY); // 12 Oct → 29 Nov
    await guard.check(); // a wall-clock deadline would look expired now
    expect(env.txn?.id).toBe(res.body.data.operationId);
    const op = await waitForOperation(li, res.body.data.operationId, 15_000);
    expect(op.status).toBe('succeeded');
    await li.agent.get('/api/auth/me').expect(200);
  });

  it('the clock going backwards neither freezes sessions/rate limits nor stretches deadlines', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 60 * DAY);
    await li.agent.get('/api/auth/me').expect(200);

    // Lockout is measured monotonically: it ends after 15 real minutes, not 60 days.
    for (let i = 0; i < 5; i++) await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'wrong-password' });
    await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: ADMIN_PASSWORD }).expect(429);
    ctx.container.clock.advanceMono(16 * 60_000);
    await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: ADMIN_PASSWORD }).expect(200);

    // Idle expiry still works on the monotonic clock.
    const li2 = await login(ctx);
    ctx.container.clock.advanceMono(31 * 60_000);
    await li2.agent.get('/api/auth/me').expect(401);
  });

  it('AP confirmation countdown is server-computed and immune to wall-clock jumps', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Jump-Test' }).expect(202);
    await waitForOperation(li, res.body.data.operationId);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 30 * DAY);
    const pending = ((await li.agent.get('/api/access-point/status')).body.data as AccessPointStatusDto).pendingChange!;
    expect(pending.remainingSeconds).toBeGreaterThan(100);
    expect(pending.remainingSeconds).toBeLessThanOrEqual(120);
  });
});

describe('reboot / interrupted transactions', () => {
  it('rolls back a transaction of an earlier boot and invalidates old-boot sessions', async () => {
    const { li, env } = await setup();
    const wifi = ctx.container.providers.wifi as MockWifiProvider;
    const snap = await wifi.snapshot();
    const op = ctx.container.services.operations.create('wifi.connect', { ssid: 'Lab-IoT' }, 'connecting');
    await ctx.container.providers.guard.begin({
      id: op.id, kind: 'wifi.connect', timeoutSeconds: 3600, wifiBackupId: snap.configBackupId, apBackupId: null,
      previousChannel: 6, previousBand: '2.4GHz', previousSsid: 'Rascal-Home',
    });
    await wifi.suspend();
    await ctx.container.providers.accessPoint.setChannel(1, '2.4GHz', { override: true });

    ctx.container.clock.simulateReboot('boot-after-power-loss');
    // Boot: /run is empty again (no channel override) and rascal-ap-setup.sh starts the AP on its
    // normal channel (no station yet → default channel 6). 1.1.4: the guard leaves this healthy AP alone.
    env.ap.channelOverride = null;
    await env.restartAp('boot');
    const restartsAfterBoot = env.apRestarts;
    const pending = await ctx.container.providers.guard.pending();
    expect(pending).toMatchObject({ fromPreviousBoot: true, remainingSeconds: 0 });

    ctx.container.services.operations.recoverOnStartup();
    await (ctx.container.services.wifi as unknown as { recoverInterruptedTransaction(): Promise<void> }).recoverInterruptedTransaction();
    expect(env.txn).toBeNull();
    expect(env.station.network?.ssid).toBe('Rascal-Home');
    expect(env.ap.runtimeChannel).toBe(6);
    expect(env.apRestarts).toBe(restartsAfterBoot); // no AP interruption by the rollback
    await li.agent.get('/api/auth/me').expect(401); // session belonged to the previous boot
  });

  it('reverts an unconfirmed AP change after a reboot even if the window had not expired', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Before-Reboot' }).expect(202);
    await waitForOperation(li, res.body.data.operationId);
    ctx.container.services.accessPoint.stop();
    ctx.container.clock.simulateReboot('next-boot');
    await ctx.container.services.accessPoint.initialize();
    expect((await ctx.container.providers.accessPoint.getConfig()).ssid).toBe('Rascal-Device');
    expect(ctx.container.services.operations.get(res.body.data.operationId)!.status).toBe('rolled_back');
  });
});

describe('hostapd vs. physical channel', () => {
  const slow = MOCK_NETWORKS.find((n) => n.ssid === 'Slow-Auth-AP')!;

  it('reports drift as degraded (local access OK), never restarts, and syncs only after the debounce', async () => {
    const { li, env, guard } = await setup();
    const restarts = env.apRestarts;
    env.simulateStaAutoConnect(slow); // STA auto-joins channel 13; hostapd still says 6

    let { ap } = await status(li);
    expect(ap.channel).toBe(13); // physical channel is authoritative
    expect(ap.health).toMatchObject({ healthy: true, state: 'degraded', radioChannel: 13, hostapdChannel: 6, configChannel: 6 });
    expect(ap.health.warnings.join()).toMatch(/channel 6/);

    await guard.check();
    expect(guard.status.state).toBe('degraded');
    expect(env.ap.hostapdConfChannel).toBe(6); // debounce: not yet
    ctx.container.clock.advanceMono(61_000);
    await guard.check();
    expect(env.ap.hostapdConfChannel).toBe(13); // synced without restart
    expect(env.apRestarts).toBe(restarts);
    ({ ap } = await status(li));
    expect(ap.health.state).toBe('healthy'); // config consistent; hostapd's runtime value is just stale
    expect(ap.health.warnings.join()).toMatch(/stale until the next AP start/);
  });

  it('a transient mismatch that resolves before the debounce is left alone', async () => {
    const { env, guard } = await setup();
    env.simulateStaAutoConnect(slow);
    await guard.check();
    env.ap.runtimeChannel = 6; // radio back (e.g. re-association finished)
    ctx.container.clock.advanceMono(61_000);
    await guard.check();
    expect(env.ap.hostapdConfChannel).toBe(6);
    expect(guard.status.driftSinceMono).toBeNull();
  });

  it('a later connection to a channel-13 network does not restart the AP after auto-reconnect moved the radio', async () => {
    const { li, env } = await setup();
    env.simulateStaAutoConnect(slow);
    env.station.network = null; // dropped again, radio stays on 13
    env.station.ipAddress = null;
    const before = env.apRestarts;
    const op = await connectAndWait(li, { ssid: 'Slow-Auth-AP', password: 'slow-auth-1' }, 15_000);
    expect(op.status).toBe('succeeded');
    expect(env.apRestarts).toBe(before);
  });
});

describe('network guard', () => {
  it('rate-limits recovery restarts instead of looping', async () => {
    const { env, guard } = await setup();
    env.faults.apIpMissingAlways = true;
    await env.restartAp('fault injection');
    const base = env.apRestarts;
    const clock = ctx.container.clock;

    await guard.check(); // 1st recovery attempt
    expect(env.apRestarts).toBe(base + 1);
    expect(guard.status.state).toBe('unhealthy');
    for (let i = 0; i < 3; i++) {
      clock.advanceMono(30_000);
      await guard.check(); // within RECOVERY_MIN_INTERVAL: no restart
    }
    expect(env.apRestarts).toBe(base + 1);
    clock.advanceMono(31_000);
    await guard.check();
    expect(env.apRestarts).toBe(base + 2);
    clock.advanceMono(121_000);
    await guard.check();
    expect(env.apRestarts).toBe(base + 3); // 3 failures → backoff
    clock.advanceMono(121_000);
    await guard.check();
    expect(env.apRestarts).toBe(base + 3);
    clock.advanceMono(480_000);
    await guard.check();
    expect(env.apRestarts).toBe(base + 4);

    env.faults.apIpMissingAlways = false;
    clock.advanceMono(601_000);
    await guard.check();
    expect(guard.status.state).toBe('healthy');
  });

  it('does not act while the panel holds the network lock, and a new transaction waits for a guard rollback', async () => {
    const { env, guard } = await setup();
    const wifi = ctx.container.providers.wifi as MockWifiProvider;
    const snap = await wifi.snapshot();
    const id1 = '11111111-1111-4111-8111-111111111111';
    await guard.begin({ id: id1, kind: 'wifi.connect', timeoutSeconds: 1, wifiBackupId: snap.configBackupId, apBackupId: null, previousChannel: 6, previousBand: '2.4GHz', previousSsid: 'Rascal-Home' });
    ctx.container.clock.advanceMono(2000); // expired

    let release!: () => void;
    const held = env.withNetworkLock(() => new Promise<void>((r) => (release = r)));
    await guard.check(); // lock busy → skip tick
    expect(env.txn?.id).toBe(id1);
    release();
    await held;

    env.timeline.length = 0;
    const rollback = guard.rollbackNow();
    const id2 = '22222222-2222-4222-8222-222222222222';
    const begin = guard.begin({ id: id2, kind: 'wifi.connect', timeoutSeconds: 60, wifiBackupId: null, apBackupId: null, previousChannel: 6, previousBand: '2.4GHz', previousSsid: null });
    expect((await rollback).ok).toBe(true);
    await begin;
    expect(env.timeline.indexOf('guard:rollback')).toBeLessThan(env.timeline.indexOf('guard:begin:wifi.connect'));
    expect(env.txn?.id).toBe(id2);
  });

  it('blocks new connections while an unverified rollback is pending, and recovers on request', async () => {
    const { li } = await setup();
    const failed = await connectAndWait(li, { ssid: 'Rollback-Fail-Test', password: 'some-password' });
    expect(failed.errorCode).toBe('ROLLBACK_FAILED');
    const result = failed.result as WifiConnectResultDto;
    expect(result).toMatchObject({ rolledBack: false, rollbackVerified: false, localAccessVerified: true, restoredSsid: null });

    const blocked = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'iot-lab-2024' }).expect(409);
    expect(blocked.body.error.details).toMatchObject({ guardPending: true });
    const st = (await status(li)).wifi.networkGuard;
    expect(st.pending).toBe(true);
    expect(st.remainingSeconds).toBeGreaterThan(0);

    const rec = await li.agent.post('/api/wifi/recover').set('x-csrf-token', li.csrf).expect(200);
    expect(rec.body.data).toMatchObject({ ok: true, localAccess: true });
    expect((await status(li)).wifi).toMatchObject({ ssid: 'Rascal-Home', networkGuard: { pending: false } });
    expect((await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' })).status).toBe('succeeded');
  });

  it('409 exposes the running operation id so the client can follow it', async () => {
    const { li } = await setup();
    const first = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'iot-lab-2024' }).expect(202);
    const second = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Rascal-Home', savedNetworkId: 1 }).expect(409);
    expect(second.body.error).toMatchObject({ code: 'OPERATION_IN_PROGRESS', details: { operationId: first.body.data.operationId } });
    const op = (await li.agent.get(`/api/operations/${second.body.error.details.operationId}`).expect(200)).body.data as OperationDto;
    expect(op.type).toBe('wifi.connect');
    await waitForOperation(li, first.body.data.operationId);
  });
});
