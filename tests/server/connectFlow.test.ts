import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessPointStatusDto, SavedNetworkDto, WifiConnectResultDto, WifiStatusDto } from '../../src/shared/types';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockNetworkGuard } from '../../src/server/providers/mock/MockNetworkGuard';
import type { MockEnvironment } from '../../src/server/providers/mock/MockEnvironment';
import { verifyConnectedLink } from '../../src/server/services/WifiService';
import type { WifiLinkInfo } from '../../src/server/providers/interfaces';
import { connectAndWait, createTestContext, login, scanAndWait, type LoggedIn, type TestContext } from './helpers';

/** Station/AP state after an operation, as the API reports it. */
async function state(li: LoggedIn) {
  const wifi = (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;
  const ap = (await li.agent.get('/api/access-point/status').expect(200)).body.data as AccessPointStatusDto;
  return { wifi, ap };
}

const wpaView = (env: MockEnvironment) =>
  env.wpaLive.map((n) => ({ ssid: n.ssid, priority: n.priority, enabled: n.enabled, secret: n.secret, temp: !!n.temp })).sort((a, b) => a.ssid.localeCompare(b.ssid));

describe('Wi-Fi connection flow (single radio, AP + STA)', () => {
  let ctx: TestContext;
  let li: LoggedIn;
  let env: MockEnvironment;

  beforeEach(async () => {
    ctx = await createTestContext();
    li = await login(ctx);
    env = (ctx.container.providers.wifi as MockWifiProvider).env;
    await scanAndWait(li);
    // Start like a real device: connected to the saved home network on channel 6.
    const op = await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    expect(op.status).toBe('succeeded');
    env.timeline.length = 0;
  });
  afterEach(async () => ctx.close());

  it('disconnects wlan0, moves and verifies the AP, then joins and commits — in that order', async () => {
    const op = await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    expect(op.status).toBe('succeeded');

    const stages = op.history.map((h) => h.stage);
    const order = ['backing_up', 'disconnecting', 'aligning_channel', 'verifying_ap', 'connecting', 'authenticating', 'obtaining_ip', 'verifying_connection', 'verifying_internet', 'committing', 'connected'];
    const idx = order.map((s) => stages.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);

    // Radio-level order from the simulated device.
    const t = env.timeline;
    const pos = (e: string) => t.indexOf(e);
    expect(pos('wifi:suspend')).toBeGreaterThanOrEqual(0);
    expect(pos('wifi:suspend')).toBeLessThan(pos('ap:set-channel:1'));
    expect(pos('ap:set-channel:1')).toBeLessThan(pos('ap:up:1'));
    expect(pos('ap:up:1')).toBeLessThan(pos('wifi:connect:Lab-IoT'));
    expect(pos('wifi:connect:Lab-IoT')).toBeLessThan(pos('wifi:commit'));

    // The start-up script used the explicit override, which is cleared after commit.
    expect(env.ap.channelSource).toBe('override');
    expect(env.ap.channelOverride).toBeNull();
    expect(env.txn).toBeNull();

    const { wifi, ap } = await state(li);
    expect(wifi).toMatchObject({ state: 'connected', ssid: 'Lab-IoT', channel: 1 });
    expect(ap.channel).toBe(1);
    expect(ap.health).toMatchObject({ healthy: true, ipAssigned: true, dhcpActive: true, radioChannel: 1 });
    expect(wifi.networkGuard.pending).toBe(false);
  });

  it('normal boot is not overridden: STA channel when connected, default channel when standalone', async () => {
    await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    await env.restartAp('simulated reboot');
    expect(env.ap).toMatchObject({ channelSource: 'sta', runtimeChannel: 1 });

    await (ctx.container.providers.wifi as MockWifiProvider).disconnect();
    await env.restartAp('simulated reboot without external Wi-Fi');
    expect(env.ap).toMatchObject({ channelSource: 'default', runtimeChannel: 6 });
    const { ap } = await state(li);
    expect(ap.health.healthy).toBe(true);
  });

  it('keeps the existing saved network when a new password is wrong', async () => {
    const before = wpaView(env);
    const savedBefore = (await li.agent.get('/api/wifi/saved')).body.data as SavedNetworkDto[];

    // Re-entering a (wrong) password for an already saved network.
    const op = await connectAndWait(li, { ssid: 'Rascal-Home', password: 'definitely-wrong' });
    expect(op.status).toBe('failed');
    expect(op.stage).toBe('incorrect_password');
    expect(op.result).toMatchObject({ rolledBack: true, rollbackVerified: true, restoredSsid: 'Rascal-Home', rollbackIssues: [] });

    expect(wpaView(env)).toEqual(before); // same entry, same credential, no temporary leftovers
    expect((await li.agent.get('/api/wifi/saved')).body.data).toEqual(savedBefore);
    expect((await state(li)).wifi.ssid).toBe('Rascal-Home');

    // The stored credential still works.
    const again = await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    expect(again.status).toBe('succeeded');
  });

  it('preserves priorities and enabled/disabled flags of all networks on rollback', async () => {
    await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    const saved = (await li.agent.get('/api/wifi/saved')).body.data as SavedNetworkDto[];
    const home = saved.find((s) => s.ssid === 'Rascal-Home')!;
    await li.agent.patch(`/api/wifi/saved/${home.id}`).set('x-csrf-token', li.csrf).send({ autoConnect: false }).expect(200);
    const before = wpaView(env);
    expect(before.find((n) => n.ssid === 'Rascal-Home')?.enabled).toBe(false);

    const op = await connectAndWait(li, { ssid: 'Neighbor-Network', password: 'not-the-password' });
    expect(op.stage).toBe('incorrect_password');
    expect(op.result).toMatchObject({ rollbackVerified: true, restoredSsid: 'Lab-IoT' });
    expect(wpaView(env)).toEqual(before);
    const { wifi, ap } = await state(li);
    expect(wifi.ssid).toBe('Lab-IoT');
    expect(ap.channel).toBe(1);
  });

  it('rolls back after a DHCP failure and verifies the previous connection with a fresh lease', async () => {
    const prevIp = (await state(li)).wifi.ipAddress;
    const op = await connectAndWait(li, { ssid: 'TP-Link_8A3F', password: 'tplink8a3f' });
    expect(op.stage).toBe('connection_failed');
    expect(op.message).toMatch(/DHCP/);
    const result = op.result as WifiConnectResultDto;
    expect(result).toMatchObject({ rolledBack: true, rollbackVerified: true, localAccessVerified: true, restoredSsid: 'Rascal-Home' });
    expect(op.history.map((h) => h.stage)).toEqual(expect.arrayContaining(['rolling_back', 'restoring_wifi', 'verifying_rollback']));

    const { wifi, ap } = await state(li);
    expect(wifi).toMatchObject({ state: 'connected', ssid: 'Rascal-Home' });
    expect(wifi.ipAddress).toBeTruthy();
    expect(prevIp).toBeTruthy();
    expect(ap).toMatchObject({ channel: 6, state: 'active' });
    expect(env.txn).toBeNull();
  });

  it('aborts with channel_alignment_failed when the AP is unhealthy on the new channel, and restores it', async () => {
    env.faults.apIpMissingOnce = true; // ap0 comes up without its address (192.168.50.1) after the channel move
    const op = await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    expect(op.stage).toBe('channel_alignment_failed');
    expect(op.message).toMatch(/192\.168\.50\.1/);
    expect(op.history.map((h) => h.stage)).not.toContain('connecting'); // never joined the target
    expect(op.result).toMatchObject({ rollbackVerified: true, localAccessVerified: true });
    const { wifi, ap } = await state(li);
    expect(wifi.ssid).toBe('Rascal-Home');
    expect(ap).toMatchObject({ channel: 6 });
    expect(ap.health.healthy).toBe(true);
  });

  it('reports a failed rollback as a failure, keeps local access and lets the independent guard finish', async () => {
    const op = await connectAndWait(li, { ssid: 'Rollback-Fail-Test', password: 'some-password' });
    expect(op.status).toBe('failed');
    expect(op.errorCode).toBe('ROLLBACK_FAILED');
    const result = op.result as WifiConnectResultDto;
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackVerified).toBe(false);
    expect(result.restoredSsid).toBeNull();
    expect(result.rollbackIssues.join(' ')).toMatch(/simulated fault/);
    expect(result.localAccessVerified).toBe(true);
    expect(op.history.map((h) => h.stage)).toContain('guard_rollback');

    let s = await state(li);
    expect(s.ap.health.healthy).toBe(true); // panel reachable
    expect(s.wifi.networkGuard).toMatchObject({ pending: true, kind: 'wifi.connect' });

    // Next guard timer tick after the deadline (fault has cleared by now).
    const guard = ctx.container.providers.guard as MockNetworkGuard;
    // (time passes: deadline and the retry interval since the failed attempt)
    env.txn = { ...env.txn!, deadlineMono: env.clock.monoNow() - 1000, lastAttemptMono: env.clock.monoNow() - 600_000 };
    await guard.check();
    s = await state(li);
    expect(env.txn).toBeNull();
    expect(s.wifi).toMatchObject({ state: 'connected', ssid: 'Rascal-Home' });
    expect(s.ap.channel).toBe(6);
  });

  it('recovers a transaction left open by a crashed process at startup', async () => {
    // Simulate a crash in the middle of a channel change: wlan0 suspended, AP moved to channel 11.
    const wifi = ctx.container.providers.wifi as MockWifiProvider;
    const snap = await wifi.snapshot();
    const op = ctx.container.services.operations.create('wifi.connect', { ssid: 'CoffeeCorner_Guest' }, 'aligning_channel');
    await ctx.container.providers.guard.begin({
      id: op.id,
      kind: 'wifi.connect',
      timeoutSeconds: 600,
      wifiBackupId: snap.configBackupId,
      apBackupId: null,
      previousChannel: 6,
      previousBand: '2.4GHz',
      previousSsid: 'Rascal-Home',
    });
    await wifi.suspend();
    await ctx.container.providers.accessPoint.setChannel(11, '2.4GHz', { override: true });
    expect(env.station.network).toBeNull();
    expect(env.ap.runtimeChannel).toBe(11);

    // "Restart": stale operations are marked interrupted, then the Wi-Fi service recovers.
    ctx.container.services.operations.recoverOnStartup();
    await (ctx.container.services.wifi as unknown as { recoverInterruptedTransaction(): Promise<void> }).recoverInterruptedTransaction();

    const { wifi: w, ap } = await state(li);
    expect(env.txn).toBeNull();
    expect(w).toMatchObject({ state: 'connected', ssid: 'Rascal-Home' });
    expect(ap).toMatchObject({ channel: 6 });
    expect(ap.health.healthy).toBe(true);
    const rec = (await li.agent.get(`/api/operations/${op.id}`)).body.data;
    expect(rec.status).toBe('interrupted');
    expect(rec.message).toMatch(/network guard/);
  });

  it('never writes Wi-Fi passwords or PSKs to logs, audit entries or operation records', async () => {
    await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    await connectAndWait(li, { ssid: 'Neighbor-Network', password: 'secret-wrong-pw-42' });
    const logs = (await li.agent.get('/api/system/logs?limit=1000').expect(200)).body.data;
    const ops = (await li.agent.get('/api/operations').expect(200)).body.data;
    const text = JSON.stringify([logs, ops]);
    expect(text).not.toContain('iot-lab-2024');
    expect(text).not.toContain('secret-wrong-pw-42');
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it('refuses concurrent network changes while a transaction is running', async () => {
    const first = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'iot-lab-2024' }).expect(202);
    await li.agent.post('/api/wifi/disconnect').set('x-csrf-token', li.csrf).expect(409);
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ dhcpEnd: '192.168.50.150' }).expect(409);
    const { waitForOperation } = await import('./helpers');
    expect((await waitForOperation(li, first.body.data.operationId)).status).toBe('succeeded');
  });
});

describe('verifyConnectedLink', () => {
  const started = 100_000; // monotonic ms since boot
  const link = (over: Partial<WifiLinkInfo>): WifiLinkInfo => ({
    state: 'connected',
    macAddress: null,
    ssid: 'Target',
    bssid: 'aa:aa:aa:aa:aa:01',
    frequencyMhz: 2412,
    signalDbm: -50,
    security: 'wpa2-psk',
    ipAddress: '10.0.0.5',
    prefixLength: 24,
    gateway: '10.0.0.1',
    dnsServers: [],
    linkSpeedMbps: null,
    connectedSince: null,
    addressAcquiredAt: '2026-11-29T12:00:05Z',
    addressAcquiredMono: 105_000,
    ...over,
  });
  const expectArgs = { ssid: 'Target', bssid: 'aa:aa:aa:aa:aa:01', allowedBssids: ['aa:aa:aa:aa:aa:01', 'aa:aa:aa:aa:aa:02'], startedAtMono: started };

  it('accepts a verified link', () => {
    expect(verifyConnectedLink(link({}), expectArgs)).toEqual([]);
    expect(verifyConnectedLink(link({ bssid: 'aa:aa:aa:aa:aa:02' }), expectArgs)).toEqual([]); // same ESS, other BSS
  });

  it('rejects a stale address that existed before the attempt', () => {
    const issues = verifyConnectedLink(link({ ipAddress: '192.168.0.115', addressAcquiredMono: 40_000 }), expectArgs);
    expect(issues.join()).toMatch(/stale lease/);
    expect(verifyConnectedLink(link({ addressAcquiredMono: null }), expectArgs).join()).toMatch(/stale lease/);
    // Wall-clock values are irrelevant: an NTP jump between the two moments changes nothing.
    expect(verifyConnectedLink(link({ addressAcquiredAt: '2026-10-12T00:00:00Z' }), expectArgs)).toEqual([]);
  });

  it('rejects wrong SSID, foreign BSSID and missing address', () => {
    expect(verifyConnectedLink(link({ ssid: 'Other' }), expectArgs).join()).toMatch(/instead of "Target"/);
    expect(verifyConnectedLink(link({ bssid: 'bb:bb:bb:bb:bb:bb' }), expectArgs).join()).toMatch(/unexpected BSSID/);
    expect(verifyConnectedLink(link({ ipAddress: null }), expectArgs).join()).toMatch(/no IPv4/);
  });
});
