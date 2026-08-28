import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { requireAuth, requireRole, requireCsrf } from '../auth.js';
import { audit } from '../audit.js';
import {
  createProject, getProject, listProjects, updateProject,
  createTarget, getTarget, listTargetsForProject, updateTarget,
  validateTargetConfig, validateCheckoutPath, commandHash, ValidationError,
} from '../repos/projects.js';
import { latestRunsByTarget } from '../repos/runs.js';
import { getProviderConnection } from '../repos/providers.js';

const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'slug must be lowercase alphanumeric with dashes');

const projectInput = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  repositoryUrl: z.string().url().optional(),
  defaultBranch: z.string().max(200).optional(),
});

const targetInput = z.object({
  name: z.string().min(1).max(100),
  environment: z.string().min(1).max(50),
  kind: z.enum(['compose', 'command', 'cloudflare_worker']),
  config: z.record(z.unknown()),
});

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  const auth = requireAuth(ctx);
  const admin = requireRole(ctx, 'admin');
  const csrf = requireCsrf(ctx);

  app.get('/api/v1/projects', { preHandler: [auth] }, async () => {
    const projects = listProjects(ctx.db);
    return {
      projects: projects.map((p) => ({
        ...p,
        targets: listTargetsForProject(ctx.db, p.id).map((t) => {
          const latest = latestRunsByTarget(ctx.db, p.id).get(t.id);
          return {
            id: t.id, name: t.name, environment: t.environment, kind: t.kind, enabled: !!t.enabled,
            latestRun: latest ? { id: latest.id, status: latest.status, finishedAt: latest.finished_at, error: latest.error_summary } : null,
          };
        }),
      })),
    };
  });

  app.post('/api/v1/projects', { preHandler: [auth, csrf] }, async (req, reply) => {
    const body = projectInput.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });
    try {
      const p = createProject(ctx.db, body.data);
      audit(ctx.db, 'user', req.user!.id, 'project.create', 'project', p.id, { slug: p.slug });
      return reply.code(201).send(p);
    } catch (err) {
      if (String(err).includes('UNIQUE')) return reply.code(409).send({ code: 'conflict', message: 'Slug already in use' });
      throw err;
    }
  });

  app.get('/api/v1/projects/:projectId', { preHandler: [auth] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const p = getProject(ctx.db, projectId);
    if (!p) return reply.code(404).send({ code: 'not_found', message: 'Project not found' });
    const targets = listTargetsForProject(ctx.db, p.id).map((t) => ({
      ...t,
      config: JSON.parse(t.config_json),
    }));
    return { ...p, targets };
  });

  app.patch('/api/v1/projects/:projectId', { preHandler: [auth, csrf] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const p = getProject(ctx.db, projectId);
    if (!p) return reply.code(404).send({ code: 'not_found', message: 'Project not found' });
    const body = z
      .object({
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(2000).optional(),
        repositoryUrl: z.string().url().nullable().optional(),
        defaultBranch: z.string().max(200).nullable().optional(),
        status: z.enum(['draft', 'active', 'archived']).optional(),
        enabled: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });
    updateProject(ctx.db, projectId, {
      ...(body.data.name !== undefined ? { name: body.data.name } : {}),
      ...(body.data.description !== undefined ? { description: body.data.description } : {}),
      ...(body.data.repositoryUrl !== undefined ? { repository_url: body.data.repositoryUrl } : {}),
      ...(body.data.defaultBranch !== undefined ? { default_branch: body.data.defaultBranch } : {}),
      ...(body.data.status !== undefined ? { status: body.data.status } : {}),
      ...(body.data.enabled !== undefined ? { enabled: body.data.enabled ? 1 : 0 } : {}),
    });
    audit(ctx.db, 'user', req.user!.id, 'project.update', 'project', projectId, { patch: Object.keys(body.data) });
    return getProject(ctx.db, projectId);
  });

  /** Soft delete: archive. Hard delete only if never used (no runs, no endpoints). */
  app.delete('/api/v1/projects/:projectId', { preHandler: [admin, csrf] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const p = getProject(ctx.db, projectId);
    if (!p) return reply.code(404).send({ code: 'not_found', message: 'Project not found' });
    const used = (ctx.db.prepare('SELECT COUNT(*) AS c FROM runs WHERE project_id = ?').get(projectId) as { c: number }).c;
    if (used > 0) {
      updateProject(ctx.db, projectId, { status: 'archived', enabled: 0 });
      audit(ctx.db, 'user', req.user!.id, 'project.archive', 'project', projectId);
      return { archived: true };
    }
    ctx.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    audit(ctx.db, 'user', req.user!.id, 'project.delete', 'project', projectId, { slug: p.slug });
    return { deleted: true };
  });

  app.post('/api/v1/projects/:projectId/targets', { preHandler: [auth, csrf] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const p = getProject(ctx.db, projectId);
    if (!p) return reply.code(404).send({ code: 'not_found', message: 'Project not found' });
    const body = targetInput.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });
    try {
      const config = validateTargetConfig(body.data.kind, { ...body.data.config, kind: body.data.kind });
      if (config.kind === 'compose' || config.kind === 'command') {
        validateCheckoutPath(config.checkoutPath, ctx.env.allowedCheckoutRoots);
      }
      if (config.kind === 'command') {
        // Server computes the approval hash; any client-supplied value is replaced.
        config.approvedCommandHash = commandHash(config.command);
      }
      if (config.kind === 'cloudflare_worker') {
        const github = getProviderConnection(ctx.db, config.githubConnectionId);
        const cloudflare = getProviderConnection(ctx.db, config.cloudflareConnectionId);
        if (!github || github.provider !== 'github' || !cloudflare || cloudflare.provider !== 'cloudflare') throw new ValidationError('Worker target requires valid GitHub and Cloudflare connections');
      }
      const t = createTarget(ctx.db, { projectId, name: body.data.name, environment: body.data.environment, kind: body.data.kind, config });
      audit(ctx.db, 'user', req.user!.id, 'target.create', 'target', t.id, { projectId, kind: t.kind, name: t.name });
      return reply.code(201).send({ ...t, config });
    } catch (err) {
      if (err instanceof ValidationError) return reply.code(400).send({ code: 'invalid_config', message: err.message, details: err.details });
      if (String(err).includes('UNIQUE')) return reply.code(409).send({ code: 'conflict', message: 'A target with this name exists in the project' });
      throw err;
    }
  });

  app.patch('/api/v1/targets/:targetId', { preHandler: [auth, csrf] }, async (req, reply) => {
    const { targetId } = req.params as { targetId: string };
    const t = getTarget(ctx.db, targetId);
    if (!t) return reply.code(404).send({ code: 'not_found', message: 'Target not found' });
    const body = z
      .object({
        name: z.string().min(1).max(100).optional(),
        environment: z.string().min(1).max(50).optional(),
        enabled: z.boolean().optional(),
        config: z.record(z.unknown()).optional(),
        confirmCommandChange: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });

    let newConfig;
    if (body.data.config !== undefined) {
      try {
        newConfig = validateTargetConfig(t.kind, { ...body.data.config, kind: t.kind });
        if (newConfig.kind === 'compose' || newConfig.kind === 'command') {
          validateCheckoutPath(newConfig.checkoutPath, ctx.env.allowedCheckoutRoots);
        }
        if (newConfig.kind === 'command') {
          const oldConfig = JSON.parse(t.config_json) as { command?: string };
          const changed = oldConfig.command !== newConfig.command;
          if (changed) {
            // Command edits require admin + explicit confirmation (plan §9.1).
            if (req.user!.role !== 'admin') {
              return reply.code(403).send({ code: 'forbidden', message: 'Command changes require an admin' });
            }
            if (!body.data.confirmCommandChange) {
              return reply.code(400).send({ code: 'confirmation_required', message: 'Command change requires confirmCommandChange: true' });
            }
            audit(ctx.db, 'user', req.user!.id, 'target.command_change', 'target', targetId, {
              beforeHash: commandHash(oldConfig.command ?? ''), afterHash: commandHash(newConfig.command),
            });
          }
          newConfig.approvedCommandHash = commandHash(newConfig.command);
        }
        if (newConfig.kind === 'cloudflare_worker') {
          const github = getProviderConnection(ctx.db, newConfig.githubConnectionId);
          const cloudflare = getProviderConnection(ctx.db, newConfig.cloudflareConnectionId);
          if (!github || github.provider !== 'github' || !cloudflare || cloudflare.provider !== 'cloudflare') throw new ValidationError('Worker target requires valid GitHub and Cloudflare connections');
        }
      } catch (err) {
        if (err instanceof ValidationError) return reply.code(400).send({ code: 'invalid_config', message: err.message, details: err.details });
        throw err;
      }
    }
    updateTarget(ctx.db, targetId, {
      ...(body.data.name !== undefined ? { name: body.data.name } : {}),
      ...(body.data.environment !== undefined ? { environment: body.data.environment } : {}),
      ...(body.data.enabled !== undefined ? { enabled: body.data.enabled ? 1 : 0 } : {}),
      ...(newConfig !== undefined ? { config: newConfig } : {}),
    });
    audit(ctx.db, 'user', req.user!.id, 'target.update', 'target', targetId, { patch: Object.keys(body.data) });
    const updated = getTarget(ctx.db, targetId)!;
    return { ...updated, config: JSON.parse(updated.config_json) };
  });

  app.delete('/api/v1/targets/:targetId', { preHandler: [auth, csrf] }, async (req, reply) => {
    const { targetId } = req.params as { targetId: string };
    const t = getTarget(ctx.db, targetId);
    if (!t) return reply.code(404).send({ code: 'not_found', message: 'Target not found' });
    // webhook_endpoints hold ON DELETE RESTRICT on target — disable if referenced.
    const referenced = (ctx.db.prepare('SELECT COUNT(*) AS c FROM webhook_endpoints WHERE target_id = ?').get(targetId) as { c: number }).c;
    if (referenced > 0) {
      updateTarget(ctx.db, targetId, { enabled: 0 });
      audit(ctx.db, 'user', req.user!.id, 'target.disable', 'target', targetId);
      return { disabled: true, reason: 'target is referenced by webhook endpoints' };
    }
    const used = (ctx.db.prepare('SELECT COUNT(*) AS c FROM runs WHERE target_id = ?').get(targetId) as { c: number }).c;
    if (used > 0) {
      updateTarget(ctx.db, targetId, { enabled: 0 });
      audit(ctx.db, 'user', req.user!.id, 'target.disable', 'target', targetId);
      return { disabled: true };
    }
    ctx.db.prepare('DELETE FROM deploy_targets WHERE id = ?').run(targetId);
    audit(ctx.db, 'user', req.user!.id, 'target.delete', 'target', targetId, { name: t.name });
    return { deleted: true };
  });
}
