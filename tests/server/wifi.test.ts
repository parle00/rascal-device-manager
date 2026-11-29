import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SavedNetworkDto, WifiNetworkDto, WifiStatusDto } from '../../src/shared/types';
import { connectAndWait, createTestContext, login, scanAndWait, type LoggedIn, type TestContext } from './helpers';

describe('wi-fi management (mock mode)', () => {
  let ctx: TestContext;
  let li: LoggedIn;

  beforeEach(async () => {
    ctx = await createTestContext();
    li = await login(ctx);
    await scanAndWait(li);
  });
  afterEach(async () => ctx.close());

  const status = async () => (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;

  it('lists scanned networks with full metadata', async () => {
    const res = await li.agent.get('/api/wifi/networks').expect(200);
    const nets = res.body.data.networks as WifiNetworkDto[];
    expect(res.body.data.scannedAt).toBeTruthy();
    const home = nets.find((n) => n.ssid === 'Rascal-Home')!;
    expect(home).toMatchObject({ bssid: 'a4:2b:b0:11:22:01', channel: 6, band: '2.4GHz', security: 'wpa2-psk', secured: true, supported: true, saved: true });
    expect(home.signalLevel).toBeGreaterThanOrEqual(3);
    expect(nets.find((n) => n.ssid === 'Corporate-WLAN')?.supported).toBe(false);
    expect(nets.find((n) => n.ssid === 'Radar-Zone-5G')?.apChannelImpact).toBe('unsupported');
    expect(nets.find((n) => n.ssid === 'Rascal-Office-5G')?.apChannelImpact).toBe('band-change');
    expect(nets.some((n) => n.hidden && n.ssid === '')).toBe(true);
  });

  it('connects to a network with Internet access and saves it', async () => {
    const op = await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    expect(op.status).toBe('succeeded');
    expect(op.stage).toBe('connected');
    expect(op.history.map((h) => h.stage)).toEqual(
      expect.arrayContaining(['backing_up', 'aligning_channel', 'connecting', 'authenticating', 'obtaining_ip', 'verifying_internet', 'connected']),
    );
    const s = await status();
    expect(s).toMatchObject({ state: 'connected', ssid: 'Lab-IoT', channel: 1 });
    expect(s.internet.status).toBe('available');
    const ap = (await li.agent.get('/api/access-point/status').expect(200)).body.data;
    expect(ap.channel).toBe(1); // AP followed the station channel
    const saved = (await li.agent.get('/api/wifi/saved').expect(200)).body.data as SavedNetworkDto[];
    expect(saved.find((n) => n.ssid === 'Lab-IoT')).toBeTruthy();
  });

  it('reports incorrect password and rolls back to the previous connection', async () => {
    await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    expect((await status()).ssid).toBe('Rascal-Home');

    const op = await connectAndWait(li, { ssid: 'Neighbor-Network', password: 'definitely-wrong' });
    expect(op.status).toBe('failed');
    expect(op.stage).toBe('incorrect_password');
    expect(op.result).toMatchObject({ outcome: 'incorrect_password', rolledBack: true, restoredSsid: 'Rascal-Home' });
    expect(op.history.map((h) => h.stage)).toContain('rolling_back');

    const s = await status();
    expect(s.ssid).toBe('Rascal-Home');
    const ap = (await li.agent.get('/api/access-point/status').expect(200)).body.data;
    expect(ap.channel).toBe(6);
    expect(ap.state).toBe('active');
    const saved = (await li.agent.get('/api/wifi/saved').expect(200)).body.data as SavedNetworkDto[];
    expect(saved.some((n) => n.ssid === 'Neighbor-Network')).toBe(false);
  });

  it('treats "wrongpassword" as incorrect on any network', async () => {
    const op = await connectAndWait(li, { ssid: 'Rascal-Home', password: 'wrongpassword' });
    expect(op.stage).toBe('incorrect_password');
  });

  it('distinguishes Wi-Fi association from Internet access', async () => {
    const op = await connectAndWait(li, { ssid: 'CoffeeCorner_Guest' });
    expect(op.status).toBe('succeeded');
    expect(op.stage).toBe('connected_no_internet');
    expect(op.result).toMatchObject({ outcome: 'connected_without_internet' });
    const s = await status();
    expect(s.state).toBe('connected');
    expect(s.internet.status).toBe('unavailable');
  });

  it('reports network unavailable and DHCP failures', async () => {
    const unavailable = await connectAndWait(li, { ssid: 'Does-Not-Exist', security: 'wpa2-psk', password: 'whatever123' });
    expect(unavailable.stage).toBe('network_unavailable');
    const dhcp = await connectAndWait(li, { ssid: 'TP-Link_8A3F', password: 'tplink8a3f' });
    expect(dhcp.stage).toBe('connection_failed');
    expect(dhcp.result).toMatchObject({ rolledBack: true });
  });

  it('connects to hidden networks', async () => {
    const op = await connectAndWait(li, { ssid: 'Rascal-Hidden', hidden: true, security: 'wpa2-psk', password: 'hidden-pass' });
    expect(op.status).toBe('succeeded');
    expect((await status()).ssid).toBe('Rascal-Hidden');
  });

  it('rejects unsupported networks and invalid passwords up front', async () => {
    const dfs = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Radar-Zone-5G', password: 'radar-zone' }).expect(422);
    expect(dfs.body.error.code).toBe('NOT_SUPPORTED');
    await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Corporate-WLAN', password: 'whatever123' }).expect(422);
    const short = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'short' }).expect(400);
    expect(short.body.error.details[0].path).toBe('password');
    await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT' }).expect(400);
  });

  it('serialises network operations', async () => {
    const first = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Lab-IoT', password: 'iot-lab-2024' }).expect(202);
    const second = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Rascal-Home', savedNetworkId: 1 }).expect(409);
    expect(second.body.error.code).toBe('OPERATION_IN_PROGRESS');
    expect(second.body.error.details.operationId).toBe(first.body.data.operationId);
  });

  it('never returns Wi-Fi passwords or PSKs', async () => {
    await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    const bodies = await Promise.all(['/api/wifi/saved', '/api/wifi/status', '/api/wifi/networks', '/api/operations'].map((u) => li.agent.get(u).expect(200)));
    const text = bodies.map((b) => JSON.stringify(b.body)).join('\n');
    expect(text).not.toContain('iot-lab-2024');
    expect(text).not.toMatch(/"(password|psk|secret|passphrase)"/i);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it('disconnects without touching the access point', async () => {
    await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    const res = await li.agent.post('/api/wifi/disconnect').set('x-csrf-token', li.csrf).expect(202);
    const { waitForOperation } = await import('./helpers');
    const op = await waitForOperation(li, res.body.data.operationId);
    expect(op.status).toBe('succeeded');
    expect((await status()).state).toBe('disconnected');
    expect((await li.agent.get('/api/access-point/status')).body.data.state).toBe('active');
  });

  it('reorders, toggles and forgets saved networks', async () => {
    await connectAndWait(li, { ssid: 'Lab-IoT', password: 'iot-lab-2024' });
    let saved = (await li.agent.get('/api/wifi/saved').expect(200)).body.data as SavedNetworkDto[];
    expect(saved.map((s) => s.ssid)).toEqual(['Lab-IoT', 'Rascal-Home']);

    const home = saved.find((s) => s.ssid === 'Rascal-Home')!;
    await li.agent.patch(`/api/wifi/saved/${home.id}`).set('x-csrf-token', li.csrf).send({ priority: saved[0]!.priority + 1 }).expect(200);
    await li.agent.patch(`/api/wifi/saved/${home.id}`).set('x-csrf-token', li.csrf).send({ autoConnect: false }).expect(200);
    saved = (await li.agent.get('/api/wifi/saved').expect(200)).body.data;
    expect(saved.map((s) => s.ssid)).toEqual(['Rascal-Home', 'Lab-IoT']);
    expect(saved[0]).toMatchObject({ autoConnect: false, priority: 2 });

    await li.agent.patch(`/api/wifi/saved/${home.id}`).set('x-csrf-token', li.csrf).send({}).expect(400);
    const lab = saved.find((s) => s.ssid === 'Lab-IoT')!;
    await li.agent.delete(`/api/wifi/saved/${lab.id}`).set('x-csrf-token', li.csrf).expect(200);
    expect((await status()).state).toBe('disconnected'); // was connected to it
    saved = (await li.agent.get('/api/wifi/saved').expect(200)).body.data;
    expect(saved.map((s) => s.ssid)).toEqual(['Rascal-Home']);
    await li.agent.delete('/api/wifi/saved/999').set('x-csrf-token', li.csrf).expect(404);
  });

  it('auto-connects to the best saved network on startup', async () => {
    const other = await createTestContext({ AUTO_CONNECT_ON_STARTUP: 'true' });
    try {
      const l2 = await login(other);
      for (let i = 0; i < 200; i++) {
        const s = (await l2.agent.get('/api/wifi/status')).body.data as WifiStatusDto;
        if (s.state === 'connected') {
          expect(s.ssid).toBe('Rascal-Home');
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('auto-connect did not happen');
    } finally {
      await other.close();
    }
  });
});
