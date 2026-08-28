import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import type { QueueCoordinator } from '../queue.js';
import { requireAuth, requireCsrf } from '../auth.js';
import { audit } from '../audit.js';
import { getRun, listRuns, requestCancel } from '../repos/runs.js';
import { getTarget } from '../repos/projects.js';
import { enqueueRun } from '../run-service.js';
import { isTerminalStatus } from '../../shared/domain.js';

type Ctx = AppContext & { queue: QueueCoordinator };

export function registerRunRoutes(app: FastifyInstance, ctx: Ctx): void {
  const auth = requireAuth(ctx);
  const csrf = requireCsrf(ctx);

  app.get('/api/v1/runs', { preHandler: [auth] }, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const status = q.status as 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'skipped' | undefined;
    const runs = listRuns(ctx.db, {
      ...(q.projectId ? { projectId: q.projectId } : {}),
      ...(q.targetId ? { targetId: q.targetId } : {}),
      ...(status ? { status } : {}),
      ...(q.before ? { before: q.before } : {}),
      limit: Math.min(Number(q.limit ?? 50) || 50, 200),
    });
    return { runs };
  });

  app.get('/api/v1/runs/:runId', { preHandler: [auth] }, async (req, reply) => {
    const run = getRun(ctx.db, (req.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ code: 'not_found', message: 'Run not found' });
    return { ...run, request: JSON.parse(run.request_json), result: run.result_json ? JSON.parse(run.result_json) : null };
  });

  /** Manual deploy / redeploy (plan §7.2). */
  app.post('/api/v1/targets/:targetId/runs', { preHandler: [auth, csrf] }, async (req, reply) => {
    const { targetId } = req.params as { targetId: string };
    const target = getTarget(ctx.db, targetId);
    if (!target) return reply.code(404).send({ code: 'not_found', message: 'Target not found' });
    if (!target.enabled) return reply.code(409).send({ code: 'disabled', message: 'Target is disabled' });
    const body = z.object({ noPull: z.boolean().default(false) }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request' });
    const { run } = enqueueRun(ctx, {
      projectId: target.project_id,
      targetId,
      kind: 'deploy',
      triggerSource: 'manual',
      priority: 50, // manual operations outrank webhook events but never bypass locks
      request: { noPull: body.data.noPull },
      actorType: 'user',
      actorId: req.user!.id,
    });
    return reply.code(202).send({ runId: run.id, status: run.status });
  });

  app.post('/api/v1/runs/:runId/cancel', { preHandler: [auth, csrf] }, async (req, reply) => {
    const run = getRun(ctx.db, (req.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ code: 'not_found', message: 'Run not found' });
    if (isTerminalStatus(run.status)) return reply.code(409).send({ code: 'terminal', message: 'Run already finished' });
    requestCancel(ctx.db, run.id);
    audit(ctx.db, 'user', req.user!.id, 'run.cancel', 'run', run.id);
    return { ok: true };
  });

  /** Retry always creates a NEW run with parent_run_id (plan §7.5). */
  app.post('/api/v1/runs/:runId/retry', { preHandler: [auth, csrf] }, async (req, reply) => {
    const run = getRun(ctx.db, (req.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ code: 'not_found', message: 'Run not found' });
    if (!isTerminalStatus(run.status)) return reply.code(409).send({ code: 'active', message: 'Run is still active' });
    const { run: retryRun } = enqueueRun(ctx, {
      projectId: run.project_id,
      targetId: run.target_id,
      parentRunId: run.id,
      kind: run.kind,
      triggerSource: 'retry',
      priority: 50,
      revision: run.revision ?? undefined,
      request: JSON.parse(run.request_json),
      actorType: 'user',
      actorId: req.user!.id,
    });
    audit(ctx.db, 'user', req.user!.id, 'run.retry', 'run', run.id, { newRunId: retryRun.id });
    return reply.code(202).send({ runId: retryRun.id });
  });

  /** Bounded log read with server-issued byte offset (plan §10). */
  app.get('/api/v1/runs/:runId/logs', { preHandler: [auth] }, async (req, reply) => {
    const run = getRun(ctx.db, (req.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ code: 'not_found', message: 'Run not found' });
    const q = req.query as { offset?: string; maxBytes?: string };
    const offset = Math.max(0, Number(q.offset ?? 0) || 0);
    const maxBytes = Math.min(Math.max(Number(q.maxBytes ?? 262144) || 262144, 1024), 1024 * 1024);
    const res = ctx.logs.read(run.id, offset, maxBytes);
    return { ...res, status: run.status };
  });

  /**
   * SSE run/log stream: initial snapshot + append events with byte offsets.
   * Auth required; no CORS wildcard; slow consumers are dropped (plan §10).
   */
  app.get('/api/v1/runs/:runId/events', { preHandler: [auth] }, async (req, reply) => {
    const run = getRun(ctx.db, (req.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ code: 'not_found', message: 'Run not found' });

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders();

    let closed = false;
    let queuedBytes = 0;
    const MAX_BUFFERED = 512 * 1024;

    const send = (event: string, data: unknown): boolean => {
      if (closed) return false;
      const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      queuedBytes += payload.length;
      const ok = reply.raw.write(payload, () => {
        queuedBytes -= payload.length;
      });
      return ok;
    };

    const snapshot = ctx.logs.read(run.id, 0, 1024 * 1024);
    send('snapshot', { data: snapshot.data, nextOffset: snapshot.nextOffset, status: run.status });

    const unsubscribe = ctx.logs.subscribe(run.id, (ev) => {
      if (queuedBytes > MAX_BUFFERED) {
        send('dropped', { reason: 'slow consumer' });
        cleanup();
        reply.raw.end();
        return;
      }
      send('append', ev);
    });

    let lastLogAt = Date.now();
    const heartbeat = setInterval(() => {
      if (closed) return;
      const current = getRun(ctx.db, run.id);
      if (!current) return;
      // Status event so the UI can stop streaming when the run is terminal.
      send('status', { status: current.status, finishedAt: current.finished_at });
      if (current.status === 'running' && Date.now() - lastLogAt > 30_000) {
        send('heartbeat', { note: 'runner alive, no output for 30s' });
      }
      if (isTerminalStatus(current.status)) {
        send('done', { status: current.status, error: current.error_summary });
        cleanup();
        reply.raw.end();
      }
    }, 5000);
    heartbeat.unref();

    const markActivity = ctx.logs.subscribe(run.id, () => {
      lastLogAt = Date.now();
    });

    const ping = setInterval(() => {
      if (!closed) reply.raw.write(': ping\n\n');
    }, 15000);
    ping.unref();

    function cleanup() {
      closed = true;
      clearInterval(heartbeat);
      clearInterval(ping);
      unsubscribe();
      markActivity();
    }

    req.raw.on('close', cleanup);
    return reply;
  });
}
