import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Keyring } from './master-key.js';

/**
 * AES-256-GCM credential envelope (plan §13.2).
 * AAD binds each ciphertext to its credential identity (id/kind/scope) so a
 * ciphertext cannot be transplanted between credentials.
 */

export type CredentialAad = {
  credentialId: string;
  kind: string;
  scopeType: string;
  scopeId: string;
};

export type EncryptedEnvelope = {
  algorithm: 'aes-256-gcm';
  keyVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
};

function encodeAad(aad: CredentialAad): Buffer {
  return Buffer.from(JSON.stringify([aad.credentialId, aad.kind, aad.scopeType, aad.scopeId]), 'utf8');
}

export function encryptSecret(plaintext: string, aad: CredentialAad, keyring: Keyring): EncryptedEnvelope {
  const nonce = randomBytes(12); // 96-bit
  const cipher = createCipheriv('aes-256-gcm', keyring.active.key, nonce);
  cipher.setAAD(encodeAad(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    algorithm: 'aes-256-gcm',
    keyVersion: keyring.active.version,
    nonce,
    ciphertext,
    authTag: cipher.getAuthTag(),
  };
}

export class DecryptionError extends Error {}

export function decryptSecret(env: EncryptedEnvelope, aad: CredentialAad, keyring: Keyring): string {
  const key =
    env.keyVersion === keyring.active.version ? keyring.active.key : keyring.previous.get(env.keyVersion);
  if (!key) {
    throw new DecryptionError(`No key available for key_version ${env.keyVersion}`);
  }
  const decipher = createDecipheriv('aes-256-gcm', key, env.nonce);
  decipher.setAAD(encodeAad(aad));
  decipher.setAuthTag(env.authTag);
  try {
    return Buffer.concat([decipher.update(env.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new DecryptionError('Credential decryption failed (bad key, tag, or AAD)');
  }
}

/** Masked representation used in API responses. */
export function maskSecret(plaintext: string): { set: true; preview: string } {
  const tail = plaintext.slice(-4);
  return { set: true, preview: `••••${tail}` };
}

export function constantTimeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const ba = typeof a === 'string' ? Buffer.from(a, 'utf8') : a;
  const bb = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  if (ba.length !== bb.length) {
    // Compare against a same-length dummy to avoid leaking length via timing.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/**
 * Secret redaction for logs and error strings (plan §13.5).
 * Secrets are registered per-run and replaced with a stable placeholder.
 */
export class Redactor {
  private secrets = new Map<string, string>(); // secret -> placeholder
  private counter = 0;

  register(secret: string | undefined | null, label = 'secret'): void {
    if (!secret || secret.length < 4) return; // too short to redact safely/meaningfully
    if (!this.secrets.has(secret)) {
      this.secrets.set(secret, `[REDACTED:${label}:${++this.counter}]`);
    }
  }

  registerAll(secrets: Array<string | undefined | null>, label = 'secret'): void {
    for (const s of secrets) this.register(s, label);
  }

  redact(text: string): string {
    let out = text;
    // Longest first so overlapping secrets redact fully.
    for (const [secret, placeholder] of [...this.secrets.entries()].sort((a, b) => b[0].length - a[0].length)) {
      out = out.split(secret).join(placeholder);
    }
    return out;
  }

  get size(): number {
    return this.secrets.size;
  }
}
