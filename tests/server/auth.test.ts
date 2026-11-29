import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD, createTestContext, login, type TestContext } from './helpers';

describe('authentication', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(async () => ctx.close());

  it('rejects unauthenticated access to protected endpoints', async () => {
    const res = await request(ctx.app).get('/api/wifi/status').expect(401);
    expect(res.body).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
    expect(res.body.error.requestId).toBeTruthy();
  });

  it('logs in and sets a hardened session cookie', async () => {
    const res = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: ADMIN_PASSWORD }).expect(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/rdm_sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(res.body.data.user).toMatchObject({ username: 'admin', mustChangePassword: false });
    expect(res.body.data.csrfToken).toHaveLength(32);
    expect(JSON.stringify(res.body)).not.toMatch(/hash|scrypt/i);
  });

  it('returns a generic error for wrong credentials and unknown users', async () => {
    const a = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'nope-nope-nope' }).expect(401);
    const b = await request(ctx.app).post('/api/auth/login').send({ username: 'ghost', password: 'nope-nope-nope' }).expect(401);
    expect(a.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(b.body.error.message).toBe(a.body.error.message);
  });

  it('validates the login payload', async () => {
    const res = await request(ctx.app).post('/api/auth/login').send({ username: '' }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rate limits repeated failed logins', async () => {
    for (let i = 0; i < 5; i++) {
      await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'wrong-password' });
    }
    const res = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: ADMIN_PASSWORD }).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('requires a valid CSRF token for state-changing requests', async () => {
    const li = await login(ctx);
    await li.agent.post('/api/wifi/scan').expect(403);
    const bad = await li.agent.post('/api/wifi/scan').set('x-csrf-token', 'forged').expect(403);
    expect(bad.body.error.code).toBe('CSRF_INVALID');
    await li.agent.post('/api/wifi/scan').set('x-csrf-token', li.csrf).expect(202);
  });

  it('rejects cross-origin state-changing requests', async () => {
    const li = await login(ctx);
    await li.agent.post('/api/wifi/scan').set('x-csrf-token', li.csrf).set('Origin', 'http://evil.example').expect(403);
  });

  it('returns the current session and logs out', async () => {
    const li = await login(ctx);
    const me = await li.agent.get('/api/auth/me').expect(200);
    expect(me.body.data.user.username).toBe('admin');
    await li.agent.post('/api/auth/logout').set('x-csrf-token', li.csrf).expect(200);
    await li.agent.get('/api/auth/me').expect(401);
  });

  it('changes the password and revokes other sessions', async () => {
    const first = await login(ctx);
    const second = await login(ctx);

    const wrong = await first.agent.post('/api/auth/change-password').set('x-csrf-token', first.csrf).send({ currentPassword: 'incorrect', newPassword: 'brand-new-pass-42' }).expect(400);
    expect(wrong.body.error.details[0].path).toBe('currentPassword');

    const weak = await first.agent.post('/api/auth/change-password').set('x-csrf-token', first.csrf).send({ currentPassword: ADMIN_PASSWORD, newPassword: 'short' }).expect(400);
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');

    await first.agent.post('/api/auth/change-password').set('x-csrf-token', first.csrf).send({ currentPassword: ADMIN_PASSWORD, newPassword: 'brand-new-pass-42' }).expect(200);
    await first.agent.get('/api/auth/me').expect(200);
    await second.agent.get('/api/auth/me').expect(401);

    await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: ADMIN_PASSWORD }).expect(401);
    await login(ctx, 'brand-new-pass-42');
  });

  it('expires idle sessions', async () => {
    const li = await login(ctx);
    ctx.container.db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01T00:00:00.000Z'").run();
    await li.agent.get('/api/auth/me').expect(401);
  });
});

describe('initial administrator in production', () => {
  it('forces a password change before the panel can be used', async () => {
    const ctx = await createTestContext({ NODE_ENV: 'production' });
    try {
      const li = await login(ctx);
      const me = await li.agent.get('/api/auth/me').expect(200);
      expect(me.body.data.user.mustChangePassword).toBe(true);
      const blocked = await li.agent.get('/api/wifi/status').expect(403);
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
      await li.agent.post('/api/auth/change-password').set('x-csrf-token', li.csrf).send({ currentPassword: ADMIN_PASSWORD, newPassword: 'my-own-secret-77' }).expect(200);
      await li.agent.get('/api/wifi/status').expect(200);
    } finally {
      await ctx.close();
    }
  });

  it('generates a random password when none is configured', async () => {
    const ctx = await createTestContext({ NODE_ENV: 'production', ADMIN_INITIAL_PASSWORD: '' });
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const file = path.join(ctx.container.config.dataDir, 'initial-admin-password.txt');
      const content = fs.readFileSync(file, 'utf8');
      const password = content.match(/password: (\S+)/)![1]!;
      expect(password).toHaveLength(16);
      expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
      await login(ctx, password);
    } finally {
      await ctx.close();
    }
  });
});
