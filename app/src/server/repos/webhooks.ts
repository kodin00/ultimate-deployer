import type { Db } from '../db/index.js';
import { newId, newPublicId, newSecret, nowIso, sha256Hex } from '../ids.js';
import type { WebhookProvider } from '../../shared/domain.js';

export type WebhookEndpointRow = {
  id: string; project_id: string; target_id: string; public_id: string;
  provider: WebhookProvider; secret_credential_id: string;
  branch_filter: string | null; event_filter_json: string; enabled: number;
  created_at: string; updated_at: string;
};

export function createEndpoint(
  db: Db,
  input: { projectId: string; targetId: string; provider: WebhookProvider; secretCredentialId: string; branchFilter?: string | undefined; eventFilter?: string[] | undefined },
): WebhookEndpointRow {
  const id = newId();
  const now = nowIso();
  db.prepare(
    `INSERT INTO webhook_endpoints (id, project_id, target_id, public_id, provider, secret_credential_id, branch_filter, event_filter_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, input.projectId, input.targetId, newPublicId(), input.provider, input.secretCredentialId, input.branchFilter ?? null, JSON.stringify(input.eventFilter ?? []), now, now);
  return getEndpoint(db, id)!;
}

export function getEndpoint(db: Db, id: string): WebhookEndpointRow | undefined {
  return db.prepare('SELECT * FROM webhook_endpoints WHERE id = ?').get(id) as WebhookEndpointRow | undefined;
}

export function getEndpointByPublicId(db: Db, publicId: string): WebhookEndpointRow | undefined {
  return db.prepare('SELECT * FROM webhook_endpoints WHERE public_id = ?').get(publicId) as WebhookEndpointRow | undefined;
}

export function listEndpointsForProject(db: Db, projectId: string): WebhookEndpointRow[] {
  return db.prepare('SELECT * FROM webhook_endpoints WHERE project_id = ? ORDER BY created_at').all(projectId) as WebhookEndpointRow[];
}

export type DeliveryRow = {
  id: string; endpoint_id: string; provider_delivery_id: string | null;
  payload_sha256: string; received_at: string; accepted: number;
  rejection_reason: string | null; run_id: string | null;
};

export function recordDelivery(
  db: Db,
  input: { endpointId: string; providerDeliveryId?: string | undefined; payloadSha256: string; accepted: boolean; rejectionReason?: string | undefined; runId?: string | undefined },
): { delivery: DeliveryRow; duplicateOfRunId: string | null } {
  // Provider delivery-ID dedup: a repeat returns the existing run reference.
  if (input.providerDeliveryId) {
    const existing = db
      .prepare('SELECT * FROM webhook_deliveries WHERE endpoint_id = ? AND provider_delivery_id = ?')
      .get(input.endpointId, input.providerDeliveryId) as DeliveryRow | undefined;
    if (existing) return { delivery: existing, duplicateOfRunId: existing.run_id };
  }
  const id = newId();
  db.prepare(
    `INSERT INTO webhook_deliveries (id, endpoint_id, provider_delivery_id, payload_sha256, received_at, accepted, rejection_reason, run_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.endpointId, input.providerDeliveryId ?? null, input.payloadSha256, nowIso(), input.accepted ? 1 : 0, input.rejectionReason ?? null, input.runId ?? null);
  return { delivery: db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as DeliveryRow, duplicateOfRunId: null };
}

export function linkDeliveryToRun(db: Db, deliveryId: string, runId: string): void {
  db.prepare('UPDATE webhook_deliveries SET run_id = ? WHERE id = ?').run(runId, deliveryId);
}

/**
 * Replay-window dedup for senders without delivery IDs (plan §7.1.5):
 * identical payload digests within the window are duplicates; identical
 * legitimate payloads sent later still trigger.
 */
export function findRecentDigestDelivery(db: Db, endpointId: string, payloadSha256: string, windowSeconds: number): DeliveryRow | undefined {
  const cutoff = new Date(Date.now() - windowSeconds * 1000).toISOString();
  return db
    .prepare(
      `SELECT * FROM webhook_deliveries WHERE endpoint_id = ? AND provider_delivery_id IS NULL AND payload_sha256 = ? AND received_at > ? AND accepted = 1
       ORDER BY received_at DESC LIMIT 1`,
    )
    .get(endpointId, payloadSha256, cutoff) as DeliveryRow | undefined;
}

export function payloadDigest(rawBody: Buffer): string {
  return sha256Hex(rawBody);
}

export { newSecret };
