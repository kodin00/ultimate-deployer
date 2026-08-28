import type { AppContext } from './app.js';
import { createRun, DuplicateRunError, type RunRow } from './repos/runs.js';
import { getTarget, parseTargetConfig } from './repos/projects.js';
import { audit } from './audit.js';
import type { QueueCoordinator } from './queue.js';
import type { RunKind, TriggerSource } from '../shared/domain.js';

/**
 * Run creation service: idempotency, the webhook busy policy (plan §8.3),
 * immutable request snapshot, and audit.
 */
export function enqueueRun(
  ctx: AppContext & { queue: QueueCoordinator },
  input: {
    projectId: string;
    targetId?: string | null;
    parentRunId?: string | null;
    kind: RunKind;
    triggerSource: TriggerSource;
    idempotencyKey?: string;
    revision?: string | undefined;
    request?: Record<string, unknown>;
    priority?: number;
    actorType: 'user' | 'webhook' | 'system';
    actorId?: string | null;
  },
): { run: RunRow; duplicate: boolean; skipped: boolean } {
  const target = input.targetId ? getTarget(ctx.db, input.targetId) : undefined;
  if (input.targetId && !target) throw new Error('target not found');
  if (target && target.project_id !== input.projectId) throw new Error('target does not belong to project');

  const concurrencyKey = input.kind === 'conversion' ? `conversion:${input.projectId}` : target!.concurrency_key;
  // Target edits must affect only future runs. Keep a validated, secret-free
  // execution specification with the immutable run request; credential IDs
  // remain references and are decrypted only when the executor starts.
  const executionSpec = target ? {
    targetId: target.id, targetName: target.name, kind: target.kind,
    config: parseTargetConfig(target), concurrencyKey: target.concurrency_key,
  } : undefined;

  // Webhook no-queue policy: a webhook arriving for a busy key is recorded
  // but skipped rather than queued (webhookr behavior, preserved).
  const busy = ctx.queue.isBusy(concurrencyKey);

  let run: RunRow;
  try {
    run = createRun(ctx.db, {
      projectId: input.projectId,
      targetId: input.targetId ?? null,
      parentRunId: input.parentRunId ?? null,
      kind: input.kind,
      triggerSource: input.triggerSource,
      idempotencyKey: input.idempotencyKey ?? null,
      concurrencyKey,
      revision: input.revision ?? null,
      request: { ...(input.request ?? {}), ...(executionSpec ? { executionSpec } : {}) },
      logPath: '', // set after id is known
      priority: input.priority ?? 100,
    });
  } catch (err) {
    if (err instanceof DuplicateRunError) {
      const existing = ctx.db.prepare('SELECT * FROM runs WHERE id = ?').get(err.existingRunId) as RunRow;
      return { run: existing, duplicate: true, skipped: false };
    }
    throw err;
  }

  const realLogPath = ctx.logs.pathFor(run.id);
  ctx.db.prepare('UPDATE runs SET log_path = ? WHERE id = ?').run(realLogPath, run.id);
  run.log_path = realLogPath;

  let skipped = false;
  if (busy && input.triggerSource === 'webhook') {
    ctx.db
      .prepare(`UPDATE runs SET status = 'skipped', finished_at = ?, error_summary = 'deployment resource already busy' WHERE id = ? AND status = 'queued'`)
      .run(new Date().toISOString(), run.id);
    ctx.logs.appendLine(run.id, '# skipped: deployment resource already busy (webhook busy policy)');
    ctx.logs.finish(run.id);
    skipped = true;
  } else {
    ctx.queue.notify();
  }

  audit(ctx.db, input.actorType, input.actorId ?? null, 'run.create', 'run', run.id, {
    kind: input.kind, trigger: input.triggerSource, skipped,
  });
  return { run, duplicate: false, skipped };
}
