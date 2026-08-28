import { randomBytes, randomUUID, createHash } from 'node:crypto';

export function newId(): string {
  return randomUUID();
}

/** High-entropy public identifier for webhook endpoints (plan §7.1.1). */
export function newPublicId(): string {
  return randomBytes(18).toString('base64url'); // 24 chars, ~144 bits
}

export function newSecret(): string {
  return randomBytes(24).toString('base64url'); // 32 chars, ~192 bits
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}
