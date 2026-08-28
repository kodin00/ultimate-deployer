import type { Db } from '../db/index.js';
import { newId, nowIso } from '../ids.js';
import type { RunKind, RunStatus, TriggerSource } from '../../shared/domain.js';

export type RunRow = {
  id: string; project_id: string; target_id: string | null; parent_run_id: string | null;
  kind: RunKind; trigger_source: TriggerSource; status: RunStatus;
  idempotency_key: string | null; concurrency_key: string; revision: string | null;
  request_json: string; result_json: string | null; error_summary: string | null;
  queued_at: string; started_at: string | null; finished_at: string | null;
  runner_container_id: string | null; log_path: string; workspace_path: string | null;
  priority: number; claim_owner: string | null; lease_expires_at: string | null;
  heartbeat_at: string | null; attempt: number; cancel_requested_at: string | null;
};

export class DuplicateRunError extends Error {
  existingRunId: string;
  constructor(existingRunId: string) {
    super('A run with this idempotency key already exists');
    this.existingRunId = existingRunId;
  }
}

export function createRun(
  db: Db,
  input: {
    projectId: string;
    targetId?: string | null;
    parentRunId?: string | null;
    kind: RunKind;
    triggerSource: TriggerSource;
    idempotencyKey?: string | null;
    concurrencyKey: string;
    revision?: string | null;
    request?: Record<string, unknown>;
    logPath: string;
    priority?: number;
  },
): RunRow {
  const id = newId();
  const now = nowIso();
  try {
    db.prepare(
      `INSERT INTO runs (id, project_id, target_id, parent_run_id, kind, trigger_source, status,
        idempotency_key, concurrency_key, revision, request_json, queued_at, log_path, priority, attempt)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      id, input.projectId, input.targetId ?? null, input.parentRunId ?? null, input.kind, input.triggerSource,
      input.idempotencyKey ?? null, input.concurrencyKey, input.revision ?? null,
      JSON.stringify(input.request ?? {}), now, input.logPath, input.priority ?? 100,
    );
  } catch (err) {
    if (input.idempotencyKey && String(err).includes('runs_idempotency_idx')) {
      const existing = db.prepare('SELECT id FROM runs WHERE idempotency_key = ?').get(input.idempotencyKey) as { id: string } | undefined;
      throw new DuplicateRunError(existing?.id ?? '');
    }
    throw err;
  }
  return getRun(db, id)!;
}

export function getRun(db: Db, id: string): RunRow | undefined {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
}

export function listRuns(db: Db, filter: { projectId?: string; targetId?: string; status?: RunStatus; limit?: number; before?: string } = {}): RunRow[] {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (filter.projectId) { clauses.push('project_id = ?'); values.push(filter.projectId); }
  if (filter.targetId) { clauses.push('target_id = ?'); values.push(filter.targetId); }
  if (filter.status) { clauses.push('status = ?'); values.push(filter.status); }
  if (filter.before) { clauses.push('queued_at < ?'); values.push(filter.before); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM runs ${where} ORDER BY queued_at DESC LIMIT ?`).all(...values, filter.limit ?? 50) as RunRow[];
}

export function latestRunsByTarget(db: Db, projectId: string): Map<string, RunRow> {
  const rows = db
    .prepare(
      `SELECT r.* FROM runs r
       JOIN (SELECT target_id, MAX(queued_at) AS mq FROM runs WHERE project_id = ? AND target_id IS NOT NULL GROUP BY target_id) latest
         ON r.target_id = latest.target_id AND r.queued_at = latest.mq`,
    )
    .all(projectId) as RunRow[];
  return new Map(rows.filter((r) => r.target_id).map((r) => [r.target_id!, r]));
}

/**
 * Compare-and-set finalization (plan §7.5): a late cancel cannot overwrite a
 * recorded success, and two recovery paths cannot both finalize a run.
 * Returns true if this call performed the transition.
 */
export function finalizeRun(
  db: Db,
  id: string,
  expectedFrom: RunStatus[],
  to: RunStatus,
  patch: { resultJson?: string | undefined; errorSummary?: string | null; runnerContainerId?: string | null | undefined } = {},
): boolean {
  const placeholders = expectedFrom.map(() => '?').join(', ');
  const res = db
    .prepare(
      `UPDATE runs SET status = ?, finished_at = ?, result_json = COALESCE(?, result_json),
        error_summary = COALESCE(?, error_summary), runner_container_id = COALESCE(?, runner_container_id)
       WHERE id = ? AND status IN (${placeholders})`,
    )
    .run(to, nowIso(), patch.resultJson ?? null, patch.errorSummary ?? null, patch.runnerContainerId ?? null, id, ...expectedFrom);
  return res.changes === 1;
}

export function requestCancel(db: Db, id: string): boolean {
  const res = db
    .prepare(`UPDATE runs SET cancel_requested_at = ? WHERE id = ? AND status IN ('queued','running') AND cancel_requested_at IS NULL`)
    .run(nowIso(), id);
  return res.changes === 1;
}

export function markRunStarted(db: Db, id: string, claimOwner: string, leaseExpiresAt: string): void {
  db.prepare(`UPDATE runs SET status = 'running', started_at = ?, claim_owner = ?, lease_expires_at = ?, heartbeat_at = ?, attempt = attempt + 1 WHERE id = ?`)
    .run(nowIso(), claimOwner, leaseExpiresAt, nowIso(), id);
}
