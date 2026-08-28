import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';
import type { ProviderConnectionConfig } from '../../shared/domain.js';

export type ProviderConnectionRow = { id: string; name: string; provider: 'github' | 'cloudflare'; config_json: string; enabled: number; created_at: string; updated_at: string };

export function getProviderConnection(db: Db, id: string): ProviderConnectionRow | undefined { return db.prepare('SELECT * FROM provider_connections WHERE id = ?').get(id) as ProviderConnectionRow | undefined; }
export function listProviderConnections(db: Db): ProviderConnectionRow[] { return db.prepare('SELECT * FROM provider_connections ORDER BY name').all() as ProviderConnectionRow[]; }
export function createProviderConnection(db: Db, input: { name: string; config: ProviderConnectionConfig }): ProviderConnectionRow {
  const id = newId(); const now = nowIso();
  db.prepare('INSERT INTO provider_connections (id, name, provider, config_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)').run(id, input.name, input.config.provider, JSON.stringify(input.config), now, now);
  return getProviderConnection(db, id)!;
}
export function setProviderCredential(db: Db, connectionId: string, purpose: string, credentialId: string): void {
  db.prepare(`INSERT INTO provider_credentials (connection_id, purpose, credential_id) VALUES (?, ?, ?) ON CONFLICT(connection_id, purpose) DO UPDATE SET credential_id = excluded.credential_id`).run(connectionId, purpose, credentialId);
}
export function getProviderCredentialId(db: Db, connectionId: string, purpose: string): string | undefined {
  return (db.prepare('SELECT credential_id FROM provider_credentials WHERE connection_id = ? AND purpose = ?').get(connectionId, purpose) as { credential_id: string } | undefined)?.credential_id;
}
export function credentialPurposes(db: Db, connectionId: string): string[] { return (db.prepare('SELECT purpose FROM provider_credentials WHERE connection_id = ?').all(connectionId) as Array<{ purpose: string }>).map((r) => r.purpose); }
export function updateProviderConnection(db: Db, id: string, input: { name?: string; config?: ProviderConnectionConfig; enabled?: boolean }): void {
  const sets: string[] = []; const values: unknown[] = [];
  if (input.name !== undefined) { sets.push('name = ?'); values.push(input.name); }
  if (input.config !== undefined) { sets.push('config_json = ?'); values.push(JSON.stringify(input.config)); }
  if (input.enabled !== undefined) { sets.push('enabled = ?'); values.push(input.enabled ? 1 : 0); }
  if (!sets.length) return; sets.push('updated_at = ?'); values.push(nowIso(), id);
  db.prepare(`UPDATE provider_connections SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}
