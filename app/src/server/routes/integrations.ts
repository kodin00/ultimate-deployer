import type { FastifyInstance } from 'fastify';
import type { FullContext } from '../app.js';
import { requireAuth, requireCsrf } from '../auth.js';
import { getTarget, parseTargetConfig } from '../repos/projects.js';
import { upsertWorkersBuildsIntegration } from '../repos/integrations.js';
import { enqueueRun } from '../run-service.js';
import { audit } from '../audit.js';

export function registerIntegrationRoutes(app: FastifyInstance, ctx: FullContext): void {
  const auth = requireAuth(ctx); const csrf = requireCsrf(ctx);
  app.post('/api/v1/targets/:targetId/ci/wire', { preHandler: [auth, csrf] }, async (req, reply) => {
    const target = getTarget(ctx.db, (req.params as { targetId: string }).targetId);
    if (!target) return reply.code(404).send({ code: 'not_found', message: 'Target not found' });
    const config = parseTargetConfig(target);
    if (config.kind !== 'cloudflare_worker') return reply.code(400).send({ code: 'invalid_target', message: 'Workers Builds only applies to Cloudflare Worker targets' });
    const lastSuccess = ctx.db.prepare(`SELECT * FROM runs WHERE target_id = ? AND kind = 'deploy' AND status = 'success' ORDER BY finished_at DESC LIMIT 1`).get(target.id) as { id: string } | undefined;
    if (!lastSuccess) return reply.code(409).send({ code: 'deployment_required', message: 'Deploy the Worker successfully before wiring Workers Builds' });
    const integrationId = upsertWorkersBuildsIntegration(ctx.db, target.id, { repository: config.repository, branch: config.branch, buildCommand: config.buildCommand, deployCommand: config.deployCommand, githubConnectionId: config.githubConnectionId, cloudflareConnectionId: config.cloudflareConnectionId });
    const queued = enqueueRun(ctx, { projectId: target.project_id, targetId: target.id, parentRunId: lastSuccess.id, kind: 'ci_wiring', triggerSource: 'manual', priority: 60, request: { integrationId }, actorType: 'user', actorId: req.user!.id });
    audit(ctx.db, 'user', req.user!.id, 'target.ci_wire', 'target', target.id, { integrationId, runId: queued.run.id });
    return reply.code(202).send({ integrationId, runId: queued.run.id, duplicate: queued.duplicate });
  });
}
