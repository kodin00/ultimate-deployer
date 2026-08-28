import type { Db } from './db/index.js';
import { newId, nowIso } from './ids.js';

export type ActorType = 'user' | 'webhook' | 'system';

export function audit(
  db: Db,
  actorType: ActorType,
  actorId: string | null,
  action: string,
  resourceType: string,
  resourceId: string | null,
  metadata: Record<string, unknown> = {},
): void {
  db.prepare(
    `INSERT INTO audit_events (id, actor_type, actor_id, action, resource_type, resource_id, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(newId(), actorType, actorId, action, resourceType, resourceId, JSON.stringify(metadata), nowIso());
}
