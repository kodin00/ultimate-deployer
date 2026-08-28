import { z } from 'zod';

/**
 * Shared validated domain types (plan §6). config_json is validated by these
 * discriminated schemas at every write and before execution.
 */

// ---------- Target configuration contracts ----------

export const composeTargetConfigSchema = z.object({
  kind: z.literal('compose'),
  checkoutPath: z.string().min(1), // allow-listed absolute host path (validated at write)
  repositoryUrl: z.string().url().optional(),
  branch: z.string().min(1),
  gitCredentialId: z.string().optional(),
  composeFile: z.string().min(1), // checkout-relative; no '..'
  profiles: z.array(z.string().regex(/^[a-zA-Z0-9_.-]+$/)).default([]),
  pullMode: z.enum(['none', 'pull', 'build']),
});
export type ComposeTargetConfig = z.infer<typeof composeTargetConfigSchema>;

export const commandTargetConfigSchema = z.object({
  kind: z.literal('command'),
  checkoutPath: z.string().min(1),
  repositoryUrl: z.string().url().optional(),
  branch: z.string().min(1),
  gitCredentialId: z.string().optional(),
  command: z.string().min(1),
  /** Server-computed at write time; clients cannot declare commands pre-approved. */
  approvedCommandHash: z.string().default(''),
});
export type CommandTargetConfig = z.infer<typeof commandTargetConfigSchema>;

export const cloudflareWorkerTargetConfigSchema = z.object({
  kind: z.literal('cloudflare_worker'),
  workerName: z.string().min(1),
  customDomain: z.string().optional(),
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/), // owner/name
  branch: z.string().min(1),
  githubConnectionId: z.string().min(1),
  cloudflareConnectionId: z.string().min(1),
  autoDeploy: z.boolean(),
  buildCommand: z.string().min(1),
  deployCommand: z.string().min(1),
});
export type CloudflareWorkerTargetConfig = z.infer<typeof cloudflareWorkerTargetConfigSchema>;

export const targetConfigSchema = z.discriminatedUnion('kind', [
  composeTargetConfigSchema,
  commandTargetConfigSchema,
  cloudflareWorkerTargetConfigSchema,
]);
export type TargetConfig = z.infer<typeof targetConfigSchema>;
export type TargetKind = TargetConfig['kind'];

// ---------- Run model ----------

export const runStatusSchema = z.enum(['queued', 'running', 'success', 'failed', 'cancelled', 'skipped']);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const runKindSchema = z.enum(['deploy', 'conversion', 'ci_wiring']);
export type RunKind = z.infer<typeof runKindSchema>;

export const triggerSourceSchema = z.enum(['webhook', 'manual', 'cli', 'api', 'retry', 'recovery']);
export type TriggerSource = z.infer<typeof triggerSourceSchema>;

/** Allowed status transitions (plan §7.5). Terminal states are immutable. */
export const ALLOWED_RUN_TRANSITIONS: Record<RunStatus, RunStatus[]> = {
  queued: ['running', 'cancelled', 'skipped'],
  running: ['success', 'failed', 'cancelled'],
  success: [],
  failed: [],
  cancelled: [],
  skipped: [],
};

export function isTerminalStatus(s: RunStatus): boolean {
  return ALLOWED_RUN_TRANSITIONS[s].length === 0;
}

// ---------- Webhook endpoints ----------

export const webhookProviderSchema = z.enum(['github', 'generic_token', 'generic_hmac_sha256']);
export type WebhookProvider = z.infer<typeof webhookProviderSchema>;

// ---------- Provider connections ----------

export const githubConnectionConfigSchema = z.object({
  provider: z.literal('github'),
  owner: z.string().min(1), // default org/user for new repos
});
export const cloudflareConnectionConfigSchema = z.object({
  provider: z.literal('cloudflare'),
  accountId: z.string().min(1),
  baseDomain: z.string().optional(),
});
export const providerConnectionConfigSchema = z.discriminatedUnion('provider', [
  githubConnectionConfigSchema,
  cloudflareConnectionConfigSchema,
]);
export type ProviderConnectionConfig = z.infer<typeof providerConnectionConfigSchema>;

/** Purposes under provider_credentials. */
export const PROVIDER_PURPOSES = {
  github: ['repo_token'],
  cloudflare: ['deploy_token', 'workers_builds_token'],
} as const;

// ---------- AI profiles ----------

export const aiProfileInputSchema = z.object({
  name: z.string().min(1).max(100),
  baseUrl: z.string().url(),
  model: z.string().min(1),
  contextTokens: z.number().int().positive().optional(),
  apiKey: z.string().min(1).optional(), // write-only
  isDefault: z.boolean().default(false),
});
export type AiProfileInput = z.infer<typeof aiProfileInputSchema>;

// ---------- API envelope ----------

export type ApiError = { code: string; message: string; details?: unknown };

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
