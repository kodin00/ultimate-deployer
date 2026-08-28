import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.js';
import { loadKeyring } from './master-key.js';
import { createLogger } from './logger.js';
import { openDatabase, runMigrations } from './db/index.js';
import { buildApp, type FullContext } from './app.js';
import { LogStore } from './logstore.js';
import type { FastifyInstance } from 'fastify';

export type TestApp = { app: FastifyInstance; ctx: FullContext; cleanup: () => void };

export async function buildTestApp(overrides: Record<string, string> = {}, existingDataDir?: string): Promise<TestApp> {
  const dataDir = existingDataDir ?? mkdtempSync(join(tmpdir(), 'ud-test-'));
  const env = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dataDir,
    AUTH_MODE: 'local',
    ULTIMATE_DEPLOYER_MASTER_KEY: randomBytes(32).toString('base64'),
    SETUP_TOKEN: 'test-setup-token',
    ...overrides,
  });
  const log = createLogger({ ...env, LOG_LEVEL: 'fatal' });
  const keyring = loadKeyring(env);
  const db = openDatabase(join(dataDir, 'test.db'));
  runMigrations(db, log);
  const { app, ctx } = await buildApp({ env, db, keyring, log, logs: new LogStore(dataDir) });
  return {
    app,
    ctx,
    cleanup: () => {
      ctx.queue.stop();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Bootstrap an admin and return cookies + csrf token for authenticated requests. */
export async function bootstrapAdmin(app: FastifyInstance): Promise<{ cookie: string; csrf: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/bootstrap',
    payload: { token: 'test-setup-token', email: 'admin@test.dev', password: 'supersecretpassword', displayName: 'Admin' },
  });
  if (res.statusCode !== 200) throw new Error(`bootstrap failed: ${res.body}`);
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/session',
    payload: { email: 'admin@test.dev', password: 'supersecretpassword' },
  });
  if (login.statusCode !== 200) throw new Error(`login failed: ${login.body}`);
  const cookies = login.cookies;
  const session = cookies.find((c) => c.name === 'ud_session')!;
  const csrf = cookies.find((c) => c.name === 'ud_csrf')!;
  return { cookie: `ud_session=${session.value}`, csrf: csrf.value };
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
