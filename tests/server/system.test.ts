import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, login, type LoggedIn, type TestContext } from './helpers';

describe('system & platform', () => {
  let ctx: TestContext;
  let li: LoggedIn;
  beforeAll(async () => {
    ctx = await createTestContext();
    li = await login(ctx);
  });
  afterAll(async () => ctx.close());

  it('serves public health and meta endpoints', async () => {
    const health = await request(ctx.app).get('/api/health').expect(200);
    expect(health.body).toMatchObject({ success: true, data: { status: 'ok' } });
    const meta = await request(ctx.app).get('/api/meta').expect(200);
    expect(meta.body.data).toMatchObject({ deviceMode: 'mock', version: expect.any(String) });
  });

  it('returns system info, resources and services', async () => {
    const info = (await li.agent.get('/api/system/info').expect(200)).body.data;
    expect(info).toMatchObject({ model: expect.stringContaining('Raspberry Pi'), architecture: 'arm64', deviceMode: 'mock' });
    const res = (await li.agent.get('/api/system/resources').expect(200)).body.data;
    expect(res.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(res.memory.totalBytes).toBeGreaterThan(res.memory.usedBytes);
    const services = (await li.agent.get('/api/system/services').expect(200)).body.data as { name: string }[];
    expect(services.map((s) => s.name)).toEqual(expect.arrayContaining(['rascal-ap.service', 'rascal-dhcp.service']));
  });

  it('returns logs with filtering and validates the query', async () => {
    const logs = (await li.agent.get('/api/system/logs?source=hostapd&limit=5').expect(200)).body.data;
    expect(logs.entries.length).toBeLessThanOrEqual(5);
    expect(logs.entries.every((e: { source: string }) => e.source === 'hostapd')).toBe(true);
    expect(logs.sources).toEqual(expect.arrayContaining(['app', 'audit', 'hostapd']));
    const audit = (await li.agent.get('/api/system/logs?source=audit').expect(200)).body.data;
    expect(audit.entries.some((e: { message: string }) => e.message.includes('auth.login'))).toBe(true);
    await li.agent.get('/api/system/logs?limit=99999').expect(400);
    await li.agent.get('/api/system/logs?source=../../etc').expect(400);
  });

  it('requires explicit confirmation for power actions and only simulates them', async () => {
    await li.agent.post('/api/system/reboot').set('x-csrf-token', li.csrf).send({}).expect(400);
    const reboot = await li.agent.post('/api/system/reboot').set('x-csrf-token', li.csrf).send({ confirm: true }).expect(202);
    expect(reboot.body.data.simulated).toBe(true);
    const shutdown = await li.agent.post('/api/system/shutdown').set('x-csrf-token', li.csrf).send({ confirm: true }).expect(202);
    expect(shutdown.body.data.simulated).toBe(true);
  });

  it('returns a combined dashboard summary', async () => {
    const d = (await li.agent.get('/api/dashboard/summary').expect(200)).body.data;
    expect(Object.keys(d).sort()).toEqual(['accessPoint', 'info', 'resources', 'services', 'time', 'wifi']);
  });

  it('uses the standard error envelope for unknown routes and bad JSON', async () => {
    const nf = await li.agent.get('/api/nope').expect(404);
    expect(nf.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    const bad = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).set('Content-Type', 'application/json').send('{"ssid":').expect(400);
    expect(bad.body.error.code).toBe('BAD_REQUEST');
    await li.agent.get('/api/operations/not-a-uuid').expect(400);
  });

  it('sends security headers suitable for plain-HTTP local access', async () => {
    const res = await request(ctx.app).get('/api/health');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('upgrade-insecure-requests');
    expect(res.headers['strict-transport-security']).toBeUndefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('client network allowlist', () => {
  it('blocks clients outside ALLOWED_CLIENT_CIDRS', async () => {
    const ctx = await createTestContext({ ALLOWED_CLIENT_CIDRS: '192.168.1.0/24', TRUST_PROXY: 'true' });
    try {
      await request(ctx.app).get('/api/health').set('X-Forwarded-For', '10.0.0.5').expect(403);
      await request(ctx.app).get('/api/health').set('X-Forwarded-For', '192.168.1.23').expect(200);
    } finally {
      await ctx.close();
    }
  });
});
