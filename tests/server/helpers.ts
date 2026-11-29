import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import request from 'supertest';
import type TestAgent from 'supertest/lib/agent';
import { loadConfig } from '../../src/server/config/env';
import { createApp } from '../../src/server/app';
import { createContainer, disposeContainer, initializeContainer, type AppContainer } from '../../src/server/container';
import { configureLogger } from '../../src/server/utils/logger';
import type { OperationDto } from '../../src/shared/types';

export const ADMIN_PASSWORD = 'test-Password-123';

export interface TestContext {
  container: AppContainer;
  app: ReturnType<typeof createApp>;
  close: () => Promise<void>;
}

export async function createTestContext(overrides: Record<string, string> = {}): Promise<TestContext> {
  configureLogger({ level: 'error', silent: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-test-'));
  const config = loadConfig(
    {},
    {
      NODE_ENV: 'test',
      DEVICE_MODE: 'mock',
      DATA_DIR: dataDir,
      DATABASE_FILE: ':memory:',
      MOCK_SPEED: '100',
      AUTO_CONNECT_ON_STARTUP: 'false',
      ADMIN_INITIAL_PASSWORD: ADMIN_PASSWORD,
      SERVE_CLIENT: 'false',
      LOG_LEVEL: 'error',
      ...overrides,
    },
  );
  const container = await createContainer(config);
  await initializeContainer(container);
  const app = createApp(container);
  return {
    container,
    app,
    close: async () => {
      await disposeContainer(container);
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface LoggedIn {
  agent: TestAgent;
  csrf: string;
}

export async function login(ctx: TestContext, password = ADMIN_PASSWORD): Promise<LoggedIn> {
  const agent = request.agent(ctx.app);
  const res = await agent.post('/api/auth/login').send({ username: 'admin', password }).expect(200);
  return { agent, csrf: res.body.data.csrfToken as string };
}

/** Polls an operation until it leaves the running state (or awaits confirmation). */
export async function waitForOperation(li: LoggedIn, id: string, timeoutMs = 10_000): Promise<OperationDto> {
  const started = Date.now();
  for (;;) {
    const res = await li.agent.get(`/api/operations/${id}`).expect(200);
    const op = res.body.data as OperationDto;
    if (op.status !== 'running' && op.status !== 'pending') return op;
    if (Date.now() - started > timeoutMs) throw new Error(`Operation ${id} did not finish (stage ${op.stage})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export async function scanAndWait(li: LoggedIn): Promise<void> {
  const res = await li.agent.post('/api/wifi/scan').set('x-csrf-token', li.csrf).expect(202);
  await waitForOperation(li, res.body.data.operationId);
}

export async function connectAndWait(li: LoggedIn, body: Record<string, unknown>, timeoutMs = 10_000): Promise<OperationDto> {
  const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send(body).expect(202);
  return waitForOperation(li, res.body.data.operationId, timeoutMs);
}
