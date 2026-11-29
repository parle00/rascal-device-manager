import { afterEach, describe, expect, it } from 'vitest';
import { connectAndWait, createTestContext, login, scanAndWait, waitForOperation, type TestContext } from './helpers';

describe('access point management (mock mode)', () => {
  let ctx: TestContext;
  afterEach(async () => ctx.close());

  it('returns config without the password', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.get('/api/access-point/config').expect(200);
    expect(res.body.data).toMatchObject({ ssid: 'Rascal-Device', ipAddress: '192.168.1.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200', hasPassword: true });
    expect(JSON.stringify(res.body)).not.toMatch(/passphrase|rascal-setup/);
  });

  it('validates cross-field network settings', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const outside = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ dhcpStart: '10.0.0.10' }).expect(400);
    expect(outside.body.error.details.map((d: { path: string }) => d.path)).toContain('dhcpStart');
    const inRange = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ipAddress: '192.168.1.50' }).expect(400);
    expect(inRange.body.error.details[0].path).toBe('ipAddress');
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ password: 'short' }).expect(400);
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ subnetMask: '255.0.255.0' }).expect(400);
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ unknown: 1 }).expect(400);
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({}).expect(400);
  });

  it('applies a disruptive change and waits for confirmation', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Rascal-Lab', password: 'new-ap-pass-1' }).expect(202);
    expect(res.body.data).toMatchObject({ requiresConfirmation: true, changedFields: ['ssid', 'password'] });

    const op = await waitForOperation(li, res.body.data.operationId);
    expect(op.status).toBe('awaiting_confirmation');
    const status = (await li.agent.get('/api/access-point/status').expect(200)).body.data;
    expect(status.ssid).toBe('Rascal-Lab');
    expect(status.pendingChange.operationId).toBe(op.id);

    // A second change is refused while one is pending.
    await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Other' }).expect(409);

    await li.agent.post('/api/access-point/config/confirm').set('x-csrf-token', li.csrf).expect(200);
    const done = (await li.agent.get(`/api/operations/${op.id}`)).body.data;
    expect(done).toMatchObject({ status: 'succeeded', stage: 'confirmed' });
    expect((await li.agent.get('/api/access-point/status')).body.data.pendingChange).toBeNull();
  });

  it('reverts on request', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ channel: 11 }).expect(202);
    await waitForOperation(li, res.body.data.operationId);
    expect((await li.agent.get('/api/access-point/config')).body.data.channel).toBe(11);
    await li.agent.post('/api/access-point/config/revert').set('x-csrf-token', li.csrf).expect(200);
    expect((await li.agent.get('/api/access-point/config')).body.data.channel).toBe(6);
    expect((await li.agent.get(`/api/operations/${res.body.data.operationId}`)).body.data.status).toBe('rolled_back');
  });

  it('rolls back automatically when the change is not confirmed in time', async () => {
    ctx = await createTestContext({ AP_CONFIRM_TIMEOUT_SECONDS: '1' });
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Temporary-Name' }).expect(202);
    await waitForOperation(li, res.body.data.operationId);
    await new Promise((r) => setTimeout(r, 1400));
    const op = (await li.agent.get(`/api/operations/${res.body.data.operationId}`)).body.data;
    expect(op.status).toBe('rolled_back');
    expect((await li.agent.get('/api/access-point/config')).body.data.ssid).toBe('Rascal-Device');
  });

  it('applies non-disruptive DHCP changes without confirmation', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ dhcpEnd: '192.168.1.150' }).expect(202);
    expect(res.body.data.requiresConfirmation).toBe(false);
    const op = await waitForOperation(li, res.body.data.operationId);
    expect(op.status).toBe('succeeded');
  });

  it('locks the channel while the station is connected (single radio)', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    await scanAndWait(li);
    await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 });
    expect((await li.agent.get('/api/access-point/status')).body.data.channelLockedBySta).toBe(true);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ channel: 1 }).expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('rolls back a pending change that expired while the service was down', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const res = await li.agent.patch('/api/access-point/config').set('x-csrf-token', li.csrf).send({ ssid: 'Crash-Test' }).expect(202);
    const op = await waitForOperation(li, res.body.data.operationId);
    expect(op.status).toBe('awaiting_confirmation');
    // Simulate a restart after the deadline passed.
    ctx.container.services.accessPoint.stop();
    ctx.container.db.prepare("UPDATE operations SET deadline_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(op.id);
    await ctx.container.services.accessPoint.initialize();
    expect((await li.agent.get('/api/access-point/config')).body.data.ssid).toBe('Rascal-Device');
    expect((await li.agent.get(`/api/operations/${op.id}`)).body.data.status).toBe('rolled_back');
  });

  it('lists clients without inventing unknown values', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const clients = (await li.agent.get('/api/access-point/clients').expect(200)).body.data as { hostname: string | null; signalDbm: number | null; associated: boolean }[];
    expect(clients.length).toBeGreaterThan(0);
    expect(clients.some((c) => c.hostname === null)).toBe(true);
    const stale = clients.find((c) => !c.associated)!;
    expect(stale.signalDbm).toBeNull();
  });
});
