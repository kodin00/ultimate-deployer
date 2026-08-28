import { z } from 'zod';

/**
 * Process-environment configuration. Provider tokens, AI keys, webhook
 * secrets, account IDs, domains, and repository owners are NEVER configured
 * here — they live in encrypted credential rows / validated provider config.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  /** Absolute persistent root for SQLite, logs, workspaces, uploads, artifacts. */
  DATA_DIR: z.string().min(1),

  /** Path to the mounted 32-byte master-key secret (preferred). */
  ULTIMATE_DEPLOYER_MASTER_KEY_FILE: z.string().optional(),
  /** Development-only fallback: base64 or hex encoded 32-byte key. Never written to .env. */
  ULTIMATE_DEPLOYER_MASTER_KEY: z.string().optional(),

  /** Authentication mode; startup rejects a missing/unknown mode. */
  AUTH_MODE: z.enum(['local', 'identity_proxy']),

  LISTEN_ADDR: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3737),

  /** Comma-separated CIDRs allowed to supply forwarded identity/client-address data. */
  TRUSTED_PROXY_CIDRS: z.string().default(''),

  /** Permission-restricted Unix socket for the host deployment executor. */
  EXECUTOR_SOCKET: z.string().optional(),
  /** Comma-separated absolute host roots allowed for persistent Git checkouts. */
  ALLOWED_CHECKOUT_ROOTS: z.string().default(''),

  CONVERSION_RUNNER_IMAGE: z.string().default('ultimate-deployer/conversion-runner:local'),
  WORKER_RUNNER_IMAGE: z.string().default('ultimate-deployer/worker-runner:local'),
  /** Docker Engine API socket used only by the control-plane runner manager. Runners never receive it. */
  RUNNER_DOCKER_SOCKET: z.string().default('/var/run/docker.sock'),

  MAX_CONVERSION_RUNNERS: z.coerce.number().int().min(1).max(16).default(1),
  MAX_WORKER_RUNNERS: z.coerce.number().int().min(1).max(16).default(2),

  /** Archive safety limits for conversion uploads. */
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1_048_576).max(1_073_741_824).default(50 * 1024 * 1024),
  MAX_ARCHIVE_ENTRIES: z.coerce.number().int().min(1).max(100_000).default(10_000),
  MAX_EXTRACTED_BYTES: z.coerce.number().int().min(1_048_576).max(4_294_967_295).default(500 * 1024 * 1024),
  MAX_ARCHIVE_PATH_DEPTH: z.coerce.number().int().min(1).max(100).default(20),
  MAX_ARCHIVE_COMPRESSION_RATIO: z.coerce.number().min(1).max(10_000).default(100),

  /** One-time setup token for the first local admin bootstrap. Printed once at first boot. */
  SETUP_TOKEN: z.string().optional(),

  /** Log level for pino. */
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  /** Public base URL of the control plane (for webhook URL display). Optional. */
  PUBLIC_BASE_URL: z.string().url().optional(),

  /**
   * Override secure-cookie handling. When omitted it follows PUBLIC_BASE_URL:
   * HTTPS enables Secure cookies; an initial HTTP/IP installation does not.
   */
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
});

export type AppEnv = z.infer<typeof envSchema> & {
  listenAddr: string;
  port: number;
  trustedProxyCidrs: string[];
  allowedCheckoutRoots: string[];
  cookieSecure: boolean;
};

export class ConfigError extends Error {}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid environment configuration: ${issues}`);
  }
  const env = parsed.data;

  if (!env.ULTIMATE_DEPLOYER_MASTER_KEY_FILE && !env.ULTIMATE_DEPLOYER_MASTER_KEY) {
    throw new ConfigError(
      'Master key not configured. Set ULTIMATE_DEPLOYER_MASTER_KEY_FILE (preferred, mounted secret) ' +
        'or ULTIMATE_DEPLOYER_MASTER_KEY (development fallback, base64/hex 32 bytes).',
    );
  }
  if (env.NODE_ENV === 'production' && env.ULTIMATE_DEPLOYER_MASTER_KEY && !env.ULTIMATE_DEPLOYER_MASTER_KEY_FILE) {
    throw new ConfigError(
      'Refusing to start in production with ULTIMATE_DEPLOYER_MASTER_KEY in the environment; ' +
        'use ULTIMATE_DEPLOYER_MASTER_KEY_FILE backed by Docker secrets / systemd credentials.',
    );
  }
  if (env.AUTH_MODE === 'identity_proxy' && env.TRUSTED_PROXY_CIDRS.trim() === '') {
    throw new ConfigError('AUTH_MODE=identity_proxy requires TRUSTED_PROXY_CIDRS to be set; refusing to trust unauthenticated headers.');
  }

  const splitList = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

  return {
    ...env,
    listenAddr: env.LISTEN_ADDR,
    port: env.PORT,
    trustedProxyCidrs: splitList(env.TRUSTED_PROXY_CIDRS),
    allowedCheckoutRoots: splitList(env.ALLOWED_CHECKOUT_ROOTS),
    cookieSecure: env.COOKIE_SECURE === undefined
      ? env.PUBLIC_BASE_URL?.startsWith('https://') === true
      : env.COOKIE_SECURE === 'true',
  };
}
