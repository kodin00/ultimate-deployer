import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';

export function upsertWorkersBuildsIntegration(db: Db, targetId: string, desiredConfig: Record<string, unknown>) {
  const existing = db.prepare(`SELECT * FROM target_integrations WHERE target_id = ? AND kind = 'cloudflare_workers_builds'`).get(targetId) as { id: string } | undefined;
  const now = nowIso();
  if (existing) {
    db.prepare(`UPDATE target_integrations SET desired_config_json = ?, status = 'pending', last_error = NULL, updated_at = ? WHERE id = ?`).run(JSON.stringify(desiredConfig), now, existing.id);
    return existing.id;
  }
  const id = newId();
  db.prepare(`INSERT INTO target_integrations (id, target_id, kind, desired_config_json, status, updated_at) VALUES (?, ?, 'cloudflare_workers_builds', ?, 'pending', ?)`)
    .run(id, targetId, JSON.stringify(desiredConfig), now);
  return id;
}

export function setIntegrationFailure(db: Db, targetId: string, message: string): void {
  db.prepare(`UPDATE target_integrations SET status = 'failed', last_error = ?, updated_at = ? WHERE target_id = ? AND kind = 'cloudflare_workers_builds'`).run(message, nowIso(), targetId);
}
