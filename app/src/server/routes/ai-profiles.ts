import type { FastifyInstance } from 'fastify';
import { aiProfileInputSchema } from '../../shared/domain.js';
import type { FullContext } from '../app.js';
import { requireAuth, requireCsrf, requireRole } from '../auth.js';
import { audit } from '../audit.js';
import { storeCredential } from '../repos/credentials.js';
import { createAiProfile, getAiProfile, listAiProfiles } from '../repos/ai-profiles.js';
import { newId } from '../ids.js';

function publicProfile(row: ReturnType<typeof getAiProfile>) {
  if (!row) return undefined;
  return { id: row.id, name: row.name, baseUrl: row.base_url, model: row.model, contextTokens: row.context_tokens, isDefault: !!row.is_default, credential: { set: true }, createdAt: row.created_at, updatedAt: row.updated_at };
}

export function registerAiProfileRoutes(app: FastifyInstance, ctx: FullContext): void {
  const auth = requireAuth(ctx); const csrf = requireCsrf(ctx); const admin = requireRole(ctx, 'admin');
  app.get('/api/v1/ai-profiles', { preHandler: [auth] }, async () => ({ profiles: listAiProfiles(ctx.db).map((row) => publicProfile(row)) }));

  app.post('/api/v1/ai-profiles', { preHandler: [admin, csrf] }, async (req, reply) => {
    const body = aiProfileInputSchema.safeParse(req.body);
    if (!body.success || !body.data.apiKey) return reply.code(400).send({ code: 'invalid', message: 'An AI profile requires a write-only apiKey', ...(body.success ? {} : { details: body.error.issues }) });
    try {
      const profileId = newId();
      const credentialId = storeCredential(ctx.db, ctx.keyring, {
        scopeType: 'ai_profile', scopeId: profileId, kind: 'ai_api_key', plaintext: body.data.apiKey,
      });
      const profile = createAiProfile(ctx.db, {
        id: profileId, name: body.data.name, baseUrl: body.data.baseUrl, model: body.data.model,
        ...(body.data.contextTokens ? { contextTokens: body.data.contextTokens } : {}), credentialId, isDefault: body.data.isDefault,
      });
      audit(ctx.db, 'user', req.user!.id, 'ai_profile.create', 'ai_profile', profile.id, { name: profile.name });
      return reply.code(201).send(publicProfile(profile));
    } catch (err) {
      if (String(err).includes('UNIQUE')) return reply.code(409).send({ code: 'conflict', message: 'AI profile name already exists' });
      throw err;
    }
  });
}
