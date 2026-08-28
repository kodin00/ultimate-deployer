import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { loadKeyring, generateMasterKey } from './master-key.js';
import { openDatabase, runMigrations, migrationsPending } from './db/index.js';
import { join } from 'node:path';

/**
 * Narrow operational CLI (plan §2: service setup, health, break-glass).
 * The interactive TUI is explicitly post-v1.
 */

const USAGE = `ultimate-deployer <command>

Commands:
  serve                 Start the control plane (default)
  migrate               Apply pending database migrations
  migrate:status        Show pending migrations
  gen-master-key        Print a fresh base64 32-byte master key to stdout
  health                Check the control plane /healthz and /readyz
  version               Print version
`;

async function main() {
  const cmd = process.argv[2] ?? 'serve';

  switch (cmd) {
    case 'serve': {
      await import('./index.js');
      break;
    }
    case 'gen-master-key': {
      process.stdout.write(generateMasterKey() + '\n');
      break;
    }
    case 'migrate':
    case 'migrate:status': {
      const env = loadConfig();
      const log = createLogger(env);
      const db = openDatabase(join(env.DATA_DIR, 'ultimate-deployer.db'));
      if (cmd === 'migrate') {
        const applied = runMigrations(db, log);
        process.stdout.write(`applied ${applied.length} migration(s)\n`);
      } else {
        const pending = migrationsPending(db);
        process.stdout.write(pending.length ? `pending: ${pending.join(', ')}\n` : 'up to date\n');
      }
      db.close();
      break;
    }
    case 'health': {
      const env = loadConfig();
      const base = `http://127.0.0.1:${env.PORT}`;
      for (const path of ['/healthz', '/readyz']) {
        const res = await fetch(base + path);
        process.stdout.write(`${path} ${res.status} ${await res.text()}\n`);
      }
      break;
    }
    case 'version': {
      const { VERSION } = await import('./version.js');
      process.stdout.write(VERSION + '\n');
      break;
    }
    case '--help':
    case '-h':
    case 'help': {
      process.stdout.write(USAGE);
      break;
    }
    default: {
      process.stderr.write(`unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(2);
    }
  }
}

// Guard: master key must load for serve/migrate (validates config early).
if (!['gen-master-key', 'version', '--help', '-h', 'help'].includes(process.argv[2] ?? '')) {
  try {
    loadKeyring(loadConfig());
  } catch (err) {
    // index.js will report config errors for serve; CLI commands fail fast here.
    if ((process.argv[2] ?? 'serve') !== 'serve') {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
