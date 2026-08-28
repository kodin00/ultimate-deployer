import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FullContext } from '../app.js';
import { requireAuth, requireCsrf } from '../auth.js';
import { audit } from '../audit.js';
import { newSecret, nowIso } from '../ids.js';
import { storeCredential, revealCredential, rotateCredential, getCredential } from '../repos/credentials.js';
import {
  createEndpoint, getEndpointByPublicId, listEndpointsForProject, recordDelivery,
  linkDeliveryToRun, findRecentDigestDelivery, payloadDigest,
} from '../repos/webhooks.js';
import { getEndpoint } from '../repos/webhooks.js';
import { verifyDelivery } from '../webhooks/verify.js';
import { enqueueRun } from '../run-service.js';
import { getTarget, getProject } from '../repos/projects.js';

const WEBHOOK_BODY_LIMIT = 512 * 1024;
const REPLAY_WINDOW_SECONDS = 300;

/** Minimal naive rate limiter: max 60 accepted deliveries per endpoint per minute. */
const buckets = new Map<string, { count: number; resetAt: number }>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt < now) {
    b = { count: 0, resetAt: now + 60_000 };
    buckets.set(key, b);
  }
  b.count++;
  return b.count > 60;
}

function parseJsonBody(raw: Buffer): Record<string, unknown> | null {
  try {
    return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function registerWebhookRoutes(app: FastifyInstance, ctx: FullContext): void {
  // Raw-body parser scoped to webhook ingress — HMAC needs exact bytes.
  app.register(async (scope) => {
    // The inherited JSON parser is more specific than `*`; override it in
    // this encapsulated webhook scope so signed GitHub JSON reaches us as the
    // exact byte sequence the sender signed.
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body));
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body));

    /**
     * Public authenticated webhook ingress (plan §7.1). Not an admin route.
     * Never makes the sender wait for a build.
     */
    scope.post('/webhooks/:publicId', async (req: FastifyRequest<{ Params: { publicId: string } }>, reply) => {
      const endpoint = getEndpointByPublicId(ctx.db, req.params.publicId);
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const digest = payloadDigest(raw);
      const headers = req.headers as Record<string, string | string[] | undefined>;
      const h = (n: string) => {
        const v = headers[n];
        return Array.isArray(v) ? v[0] : v;
      };

      if (!endpoint || !endpoint.enabled) {
        return reply.code(404).send({ code: 'not_found', message: 'unknown endpoint' });
      }
      if (rateLimited(endpoint.id)) {
        recordDelivery(ctx.db, { endpointId: endpoint.id, payloadSha256: digest, accepted: false, rejectionReason: 'rate limited' });
        return reply.code(429).send({ code: 'rate_limited', message: 'too many deliveries' });
      }

      const secret = revealCredential(ctx.db, ctx.keyring, endpoint.secret_credential_id);
      const check = verifyDelivery(endpoint.provider, secret, raw, headers);
      if (!check.ok) {
        recordDelivery(ctx.db, {
          endpointId: endpoint.id, providerDeliveryId: h('x-github-delivery'), payloadSha256: digest,
          accepted: false, rejectionReason: check.reason,
        });
        ctx.log.warn({ endpointId: endpoint.id, reason: check.reason }, 'webhook verification failed');
        return reply.code(401).send({ code: 'invalid_signature', message: 'signature verification failed' });
      }

      // Event filtering (GitHub: X-GitHub-Event; default push only).
      const eventFilter = JSON.parse(endpoint.event_filter_json) as string[];
      const ghEvent = h('x-github-event');
      if (endpoint.provider === 'github') {
        const allowed = eventFilter.length ? eventFilter : ['push'];
        if (!ghEvent || !allowed.includes(ghEvent)) {
          recordDelivery(ctx.db, {
            endpointId: endpoint.id, providerDeliveryId: h('x-github-delivery'), payloadSha256: digest,
            accepted: false, rejectionReason: `event "${ghEvent ?? 'none'}" not in filter`,
          });
          return reply.code(202).send({ accepted: false, reason: 'event_filtered' });
        }
      }

      // Branch filtering on the minimal payload fields only.
      const payload = parseJsonBody(raw);
      if (endpoint.branch_filter && endpoint.provider === 'github') {
        const ref = typeof payload?.ref === 'string' ? payload.ref : '';
        const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
        if (branch !== endpoint.branch_filter) {
          recordDelivery(ctx.db, {
            endpointId: endpoint.id, providerDeliveryId: h('x-github-delivery'), payloadSha256: digest,
            accepted: false, rejectionReason: `branch "${branch ?? 'unknown'}" != "${endpoint.branch_filter}"`,
          });
          return reply.code(202).send({ accepted: false, reason: 'branch_filtered' });
        }
      }

      const deliveryId = h('x-github-delivery');
      const target = getTarget(ctx.db, endpoint.target_id);
      const project = getProject(ctx.db, endpoint.project_id);
      if (!target || !target.enabled || !project || !project.enabled || project.status === 'archived') {
        recordDelivery(ctx.db, {
          endpointId: endpoint.id, providerDeliveryId: deliveryId, payloadSha256: digest,
          accepted: false, rejectionReason: 'target or project disabled',
        });
        return reply.code(202).send({ accepted: false, reason: 'target_disabled' });
      }

      // Delivery-ID dedup.
      const recorded = recordDelivery(ctx.db, {
        endpointId: endpoint.id, providerDeliveryId: deliveryId, payloadSha256: digest, accepted: true,
      });
      if (recorded.duplicateOfRunId) {
        return reply.code(202).send({ accepted: true, duplicate: true, runId: recorded.duplicateOfRunId });
      }

      // Replay-window dedup for senders without delivery IDs.
      if (!deliveryId) {
        const prior = findRecentDigestDelivery(ctx.db, endpoint.id, digest, REPLAY_WINDOW_SECONDS);
        if (prior && prior.id !== recorded.delivery.id) {
          ctx.db.prepare('UPDATE webhook_deliveries SET accepted = 0, rejection_reason = ? WHERE id = ?')
            .run('duplicate payload within replay window', recorded.delivery.id);
          return reply.code(202).send({ accepted: true, duplicate: true, runId: prior.run_id });
        }
      }

      const revision = typeof payload?.after === 'string' ? payload.after : undefined;
      const idem = `wh:${endpoint.id}:${deliveryId ?? digest}:${endpoint.target_id}`;
      const { run, duplicate, skipped } = enqueueRun(ctx, {
        projectId: endpoint.project_id,
        targetId: endpoint.target_id,
        kind: 'deploy',
        triggerSource: 'webhook',
        idempotencyKey: idem,
        ...(revision ? { revision } : {}),
        request: { event: ghEvent ?? null, ref: typeof payload?.ref === 'string' ? payload.ref : null },
        actorType: 'webhook',
        actorId: endpoint.id,
      });
      linkDeliveryToRun(ctx.db, recorded.delivery.id, run.id);
      audit(ctx.db, 'webhook', endpoint.id, 'webhook.deliver', 'run', run.id, {
        event: ghEvent ?? null, duplicate, skipped,
      });
      return reply.code(202).send({ accepted: true, duplicate, skipped, runId: run.id });
    });
  });

  // ---------- Admin webhook endpoint management ----------

  const auth = requireAuth(ctx);
  const csrf = requireCsrf(ctx);

  app.get('/api/v1/projects/:projectId/webhooks', { preHandler: [auth] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    if (!getProject(ctx.db, projectId)) return reply.code(404).send({ code: 'not_found', message: 'Project not found' });
    const endpoints = listEndpointsForProject(ctx.db, projectId).map((e) => ({
      id: e.id, targetId: e.target_id, provider: e.provider,
      url: webhookUrl(ctx, e.public_id), branchFilter: e.branch_filter,
      eventFilter: JSON.parse(e.event_filter_json), enabled: !!e.enabled, createdAt: e.created_at,
    }));
    return { endpoints };
  });

  /** Create an endpoint and reveal its secret ONCE (plan §13.3). */
  app.post('/api/v1/webhooks', { preHandler: [auth, csrf] }, async (req, reply) => {
    const body = z
      .object({
        projectId: z.string().min(1),
        targetId: z.string().min(1),
        provider: z.enum(['github', 'generic_token', 'generic_hmac_sha256']),
        branchFilter: z.string().min(1).optional(),
        eventFilter: z.array(z.string().min(1)).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid request', details: body.error.issues });
    const target = getTarget(ctx.db, body.data.targetId);
    if (!target || target.project_id !== body.data.projectId) {
      return reply.code(400).send({ code: 'invalid', message: 'Target does not belong to project' });
    }
    const secret = newSecret();
    const credId = storeCredential(ctx.db, ctx.keyring, {
      scopeType: 'webhook', scopeId: body.data.targetId, kind: `webhook_${body.data.provider}`, plaintext: secret,
    });
    const endpoint = createEndpoint(ctx.db, {
      projectId: body.data.projectId, targetId: body.data.targetId, provider: body.data.provider,
      secretCredentialId: credId, branchFilter: body.data.branchFilter, eventFilter: body.data.eventFilter,
    });
    audit(ctx.db, 'user', req.user!.id, 'webhook.create', 'webhook_endpoint', endpoint.id, { provider: body.data.provider });
    return reply.code(201).send({
      id: endpoint.id, url: webhookUrl(ctx, endpoint.public_id), secret, provider: endpoint.provider,
      note: 'Store this secret now; it will not be shown again. Rotate to invalidate it.',
    });
  });

  app.post('/api/v1/webhooks/:id/rotate-secret', { preHandler: [auth, csrf] }, async (req, reply) => {
    const endpoint = getEndpoint(ctx.db, (req.params as { id: string }).id);
    if (!endpoint) return reply.code(404).send({ code: 'not_found', message: 'Endpoint not found' });
    const secret = newSecret();
    const newCredId = rotateCredential(ctx.db, ctx.keyring, endpoint.secret_credential_id, secret);
    ctx.db.prepare('UPDATE webhook_endpoints SET secret_credential_id = ?, updated_at = ? WHERE id = ?').run(newCredId, nowIso(), endpoint.id);
    audit(ctx.db, 'user', req.user!.id, 'webhook.rotate_secret', 'webhook_endpoint', endpoint.id);
    return { ok: true, secret, note: 'Old secret is immediately invalid. Store the new secret now.' };
  });

  app.delete('/api/v1/webhooks/:id', { preHandler: [auth, csrf] }, async (req, reply) => {
    const endpoint = getEndpoint(ctx.db, (req.params as { id: string }).id);
    if (!endpoint) return reply.code(404).send({ code: 'not_found', message: 'Endpoint not found' });
    ctx.db.prepare('UPDATE webhook_endpoints SET enabled = 0, updated_at = ? WHERE id = ?').run(nowIso(), endpoint.id);
    audit(ctx.db, 'user', req.user!.id, 'webhook.disable', 'webhook_endpoint', endpoint.id);
    return { disabled: true };
  });

  app.get('/api/v1/webhooks/:id/deliveries', { preHandler: [auth] }, async (req, reply) => {
    const endpoint = getEndpoint(ctx.db, (req.params as { id: string }).id);
    if (!endpoint) return reply.code(404).send({ code: 'not_found', message: 'Endpoint not found' });
    const deliveries = ctx.db
      .prepare('SELECT * FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY received_at DESC LIMIT 50')
      .all(endpoint.id);
    return { deliveries };
  });
}

function webhookUrl(ctx: FullContext, publicId: string): string {
  const base = ctx.env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${ctx.env.PORT}`;
  return `${base.replace(/\/$/, '')}/webhooks/${publicId}`;
}

// Keep getCredential referenced for type-checking of future reveal endpoint.
void getCredential;
