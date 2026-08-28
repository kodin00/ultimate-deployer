import pino from 'pino';
import type { AppEnv } from './config.js';

export function createLogger(env: AppEnv) {
  return pino({
    level: env.LOG_LEVEL,
    // Never log secrets: redact common shapes defensively even before
    // run-scoped Redactor instances are involved.
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-hub-signature-256"]',
        '*.password',
        '*.token',
        '*.secret',
        '*.apiKey',
        '*.api_key',
      ],
      censor: '[REDACTED]',
    },
    base: { service: 'ultimate-deployer' },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type Logger = ReturnType<typeof createLogger>;
