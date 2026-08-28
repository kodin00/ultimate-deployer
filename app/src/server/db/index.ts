import Database from 'better-sqlite3';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Logger } from '../logger.js';

export type Db = Database.Database;

const MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

export function openDatabase(dbPath: string): Db {
  mkdirSync(resolve(dbPath, '..'), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/**
 * Ordered, transactional, forward-only migrations.
 * Each migrations/NNNN_name.sql file is applied exactly once inside a
 * transaction and recorded in schema_migrations.
 */
export function runMigrations(db: Db, log: Logger, migrationsDir = MIGRATIONS_DIR): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);

  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as Array<{ name: string }>).map((r) => r.name),
  );

  const files = readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();

  const newlyApplied: string[] = [];
  const insert = db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)');

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      insert.run(file, new Date().toISOString());
    })();
    newlyApplied.push(file);
    log.info({ migration: file }, 'applied migration');
  }
  return newlyApplied;
}

export function migrationsPending(db: Db, migrationsDir = MIGRATIONS_DIR): string[] {
  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as Array<{ name: string }>).map((r) => r.name),
  );
  return readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f) && !applied.has(f))
    .sort();
}
