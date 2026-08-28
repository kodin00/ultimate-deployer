import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppEnv } from './config.js';
import type { Keyring } from './master-key.js';
import type { Db } from './db/index.js';
import { migrationsPending } from './db/index.js';
import type { Logger } from './logger.js';
import { VERSION } from './version.js';
import { LogStore } from './logstore.js';
import { QueueCoordinator, type Executors } from './queue.js';
import { createHostDeployExecutor } from './executors/host.js';
import { createConversionExecutor, createWorkerDeployExecutor } from './executors/docker-engine.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerAiProfileRoutes } from './routes/ai-profiles.js';
import { registerConversionRoutes } from './routes/conversions.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerIntegrationRoutes } from './routes/integrations.js';
import { setIntegrationFailure } from './repos/integrations.js';

export type AppContext = {
  env: AppEnv;
  db: Db;
  keyring: Keyring;
  log: Logger;
  logs: LogStore;
};

export type FullContext = AppContext & { queue: QueueCoordinator };

declare module 'fastify' {
  interface FastifyInstance {
    ctx: FullContext;
  }
}

export async function buildApp(base: AppContext): Promise<{ app: FastifyInstance; ctx: FullContext }> {
  const hostDeploy = createHostDeployExecutor(base);
  const workerDeploy = createWorkerDeployExecutor(base);
  const executors: Executors = {
    deploy: async (run, io) => {
      if (!run.target_id) return hostDeploy(run, io);
      const target = base.db.prepare('SELECT kind FROM deploy_targets WHERE id = ?').get(run.target_id) as { kind: string } | undefined;
      return target?.kind === 'cloudflare_worker' ? workerDeploy(run, io) : hostDeploy(run, io);
    },
    conversion: createConversionExecutor(base),
    ci_wiring: async (run) => {
      if (run.target_id) setIntegrationFailure(base.db, run.target_id, 'Workers Builds API wiring is unavailable in this runtime; update the integration after an official API probe.');
      return { status: 'failed', error: 'Workers Builds API wiring is unavailable in this runtime; the live Worker deployment remains unchanged.' };
    },
  };
  const queue = new QueueCoordinator({
    db: base.db,
    logs: base.logs,
    log: base.log,
    executors,
    maxConversionRunners: base.env.MAX_CONVERSION_RUNNERS,
    maxWorkerRunners: base.env.MAX_WORKER_RUNNERS,
  });
  const ctx: FullContext = { ...base, queue };

  const app = Fastify({
    logger: false, // we own the pino instance
    trustProxy: false, // forwarded identity only honored per TRUSTED_PROXY_CIDRS checks
    bodyLimit: 1 * 1024 * 1024, // JSON APIs; webhook bodies limited separately
  });

  app.decorate('ctx', ctx);
  await app.register(sensible);
  await app.register(cookie);
  await app.register(multipart, { limits: { files: 1, fields: 12, parts: 13 } });

  app.get('/healthz', async () => ({ status: 'ok', version: VERSION }));

  app.get('/readyz', async () => {
    const pending = migrationsPending(ctx.db);
    const ready = pending.length === 0;
    return {
      status: ready ? 'ready' : 'not_ready',
      version: VERSION,
      checks: {
        database: 'ok',
        migrations: pending.length === 0 ? 'ok' : `pending: ${pending.join(', ')}`,
        masterKey: `ok (key v${ctx.keyring.active.version}, fp ${ctx.keyring.active.fingerprint})`,
        queue: 'ok',
      },
    };
  });

  registerAuthRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerRunRoutes(app, ctx);
  registerWebhookRoutes(app, ctx);
  registerAiProfileRoutes(app, ctx);
  registerConversionRoutes(app, ctx);
  registerProviderRoutes(app, ctx);
  registerIntegrationRoutes(app, ctx);

  // The Vite bundle is optional during API development; production images
  // include dist/web and serve it from the same authenticated origin.
  const webRoot = join(process.cwd(), 'dist', 'web');
  if (existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: join(webRoot, 'assets'), prefix: '/assets/', decorateReply: false });
    const sendIndex = async (_req: FastifyRequest, reply: FastifyReply) =>
      reply.type('text/html').send((await import('node:fs')).readFileSync(join(webRoot, 'index.html'), 'utf8'));
    for (const route of ['/', '/projects', '/projects/*', '/runs', '/runs/*', '/settings', '/settings/*']) {
      app.get(route, sendIndex);
    }
  }

  // Restart recovery before the pump starts (plan §7.4).
  await queue.reconcile();
  queue.start();

  return { app, ctx };
}
