import { loadConfig } from './config.js';
import { loadKeyring } from './master-key.js';
import { createLogger } from './logger.js';
import { openDatabase, runMigrations } from './db/index.js';
import { buildApp } from './app.js';
import { LogStore } from './logstore.js';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

async function main() {
  const env = loadConfig();
  const log = createLogger(env);
  const keyring = loadKeyring(env);

  mkdirSync(env.DATA_DIR, { recursive: true });
  for (const sub of ['logs', 'workspaces', 'uploads', 'artifacts']) {
    mkdirSync(join(env.DATA_DIR, sub), { recursive: true });
  }

  const db = openDatabase(join(env.DATA_DIR, 'ultimate-deployer.db'));
  runMigrations(db, log);

  const { app, ctx } = await buildApp({ env, db, keyring, log, logs: new LogStore(env.DATA_DIR) });

  // First-boot setup token for the local admin bootstrap (plan §12.1).
  if (env.AUTH_MODE === 'local') {
    const count = (db.prepare('SELECT COUNT(*) AS c FROM user_accounts').get() as { c: number }).c;
    if (count === 0 && env.SETUP_TOKEN) {
      log.warn('No admin account exists. Bootstrap with POST /api/v1/auth/bootstrap using the SETUP_TOKEN.');
    } else if (count === 0) {
      log.warn('No admin account exists and SETUP_TOKEN is not set; set it and restart to bootstrap the first admin.');
    }
  }

  await app.listen({ host: env.listenAddr, port: env.port });
  log.info({ addr: env.listenAddr, port: env.port, authMode: env.AUTH_MODE }, 'ultimate-deployer listening');

  const shutdown = async (signal: string) => {
    log.info({ signal }, 'shutting down');
    ctx.queue.stop();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
