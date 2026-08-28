import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { FullContext } from '../app.js';
import { requireAuth, requireCsrf, requireRole } from '../auth.js';
import { audit } from '../audit.js';
import { providerConnectionConfigSchema, PROVIDER_PURPOSES } from '../../shared/domain.js';
import { credentialPurposes, createProviderConnection, getProviderConnection, listProviderConnections, setProviderCredential, updateProviderConnection } from '../repos/providers.js';
import { storeCredential } from '../repos/credentials.js';

function exposed(ctx: FullContext, row: ReturnType<typeof getProviderConnection>) {
  if (!row) return undefined;
  return { id: row.id, name: row.name, provider: row.provider, config: JSON.parse(row.config_json), enabled: !!row.enabled, credentialPurposes: credentialPurposes(ctx.db, row.id), createdAt: row.created_at, updatedAt: row.updated_at };
}

export function registerProviderRoutes(app: FastifyInstance, ctx: FullContext): void {
  const auth = requireAuth(ctx); const csrf = requireCsrf(ctx); const admin = requireRole(ctx, 'admin');
  app.get('/api/v1/provider-connections', { preHandler: [auth] }, async () => ({ connections: listProviderConnections(ctx.db).map((r) => exposed(ctx, r)) }));
  app.post('/api/v1/provider-connections', { preHandler: [admin, csrf] }, async (req, reply) => {
    const parsed = z.object({ name: z.string().min(1).max(100), config: providerConnectionConfigSchema }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ code: 'invalid', message: 'Invalid provider connection', details: parsed.error.issues });
    try { const row = createProviderConnection(ctx.db, parsed.data); audit(ctx.db, 'user', req.user!.id, 'provider_connection.create', 'provider_connection', row.id, { provider: row.provider }); return reply.code(201).send(exposed(ctx, row)); }
    catch (err) { if (String(err).includes('UNIQUE')) return reply.code(409).send({ code: 'conflict', message: 'Connection name already exists' }); throw err; }
  });
  app.patch('/api/v1/provider-connections/:id', { preHandler: [admin, csrf] }, async (req, reply) => {
    const existing = getProviderConnection(ctx.db, (req.params as { id: string }).id); if (!existing) return reply.code(404).send({ code: 'not_found', message: 'Connection not found' });
    const parsed = z.object({ name: z.string().min(1).max(100).optional(), config: providerConnectionConfigSchema.optional(), enabled: z.boolean().optional() }).safeParse(req.body);
    if (!parsed.success || (parsed.data.config && parsed.data.config.provider !== existing.provider)) return reply.code(400).send({ code: 'invalid', message: 'Invalid provider connection update', ...(parsed.success ? {} : { details: parsed.error.issues }) });
    updateProviderConnection(ctx.db, existing.id, {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.config !== undefined ? { config: parsed.data.config } : {}),
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
    }); audit(ctx.db, 'user', req.user!.id, 'provider_connection.update', 'provider_connection', existing.id); return exposed(ctx, getProviderConnection(ctx.db, existing.id));
  });
  app.delete('/api/v1/provider-connections/:id', { preHandler: [admin, csrf] }, async (req, reply) => {
    const row = getProviderConnection(ctx.db, (req.params as { id: string }).id); if (!row) return reply.code(404).send({ code: 'not_found', message: 'Connection not found' });
    updateProviderConnection(ctx.db, row.id, { enabled: false }); audit(ctx.db, 'user', req.user!.id, 'provider_connection.disable', 'provider_connection', row.id); return { disabled: true };
  });
  app.put('/api/v1/provider-connections/:id/credentials/:purpose', { preHandler: [admin, csrf] }, async (req, reply) => {
    const { id, purpose } = req.params as { id: string; purpose: string }; const row = getProviderConnection(ctx.db, id);
    if (!row) return reply.code(404).send({ code: 'not_found', message: 'Connection not found' });
    if (!(PROVIDER_PURPOSES[row.provider] as readonly string[]).includes(purpose)) return reply.code(400).send({ code: 'invalid_purpose', message: 'Credential purpose is not valid for this provider' });
    const parsed = z.object({ value: z.string().min(1) }).safeParse(req.body); if (!parsed.success) return reply.code(400).send({ code: 'invalid', message: 'Credential value is required' });
    const credentialId = storeCredential(ctx.db, ctx.keyring, { scopeType: 'provider_connection', scopeId: id, kind: `${row.provider}_${purpose}`, plaintext: parsed.data.value });
    setProviderCredential(ctx.db, id, purpose, credentialId); audit(ctx.db, 'user', req.user!.id, 'provider_connection.credential_replace', 'provider_connection', id, { purpose }); return { ok: true, purpose, credential: { set: true } };
  });
}
