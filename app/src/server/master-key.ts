import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AppEnv, ConfigError } from './config.js';

/**
 * Master key management.
 *
 * v1 supports a single active key version (1). The keyring shape already
 * supports loading older decrypt-only versions so master-key rotation
 * (plan §13.7) can re-encrypt credentials against a new active key.
 */

export type MasterKey = {
  /** 32-byte AES-256 key. */
  key: Buffer;
  /** Active key version written into new credential envelopes. */
  version: number;
  /** Stable fingerprint (SHA-256 prefix) for status display — never the key itself. */
  fingerprint: string;
};

export type Keyring = {
  active: MasterKey;
  /** Decrypt-only older versions, keyed by version number. */
  previous: Map<number, Buffer>;
};

function decodeKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  // base64 (44 chars, may include padding) or hex (64 chars)
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const buf = Buffer.from(trimmed, 'base64');
  return buf;
}

function loadKeyMaterial(env: AppEnv): Buffer {
  let material: Buffer;
  if (env.ULTIMATE_DEPLOYER_MASTER_KEY_FILE) {
    material = decodeKeyMaterial(readFileSync(env.ULTIMATE_DEPLOYER_MASTER_KEY_FILE, 'utf8'));
  } else if (env.ULTIMATE_DEPLOYER_MASTER_KEY) {
    material = decodeKeyMaterial(env.ULTIMATE_DEPLOYER_MASTER_KEY);
  } else {
    const err = new Error('Master key not configured') as ConfigError;
    err.name = 'ConfigError';
    throw err;
  }
  if (material.length !== 32) {
    const err = new Error(
      `Master key must decode to exactly 32 bytes (got ${material.length}). Provide base64 or hex of a 32-byte key.`,
    ) as ConfigError;
    err.name = 'ConfigError';
    throw err;
  }
  return material;
}

export function loadKeyring(env: AppEnv): Keyring {
  const key = loadKeyMaterial(env);
  return {
    active: {
      key,
      version: 1,
      fingerprint: createHash('sha256').update(key).digest('hex').slice(0, 12),
    },
    previous: new Map(),
  };
}

/** Generate a fresh random 32-byte master key (base64). Used by the CLI. */
export function generateMasterKey(): string {
  return randomBytes(32).toString('base64');
}
