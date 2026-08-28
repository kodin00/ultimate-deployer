import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookProvider } from '../../shared/domain.js';

/**
 * Webhook signature verification (plan §14). All comparisons are
 * constant-time. Raw body bytes are required — never re-serialized JSON.
 */

export function verifyGithubSignature(secret: string, rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!signatureHeader) return false;
  const hex = signatureHeader.startsWith('sha256=') ? signatureHeader.slice(7) : null;
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(actual, expected);
}

export function verifyGenericToken(secret: string, headerValue: string | undefined): boolean {
  if (!headerValue) return false;
  const a = Buffer.from(headerValue, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(a, a); // don't leak length via timing
    return false;
  }
  return timingSafeEqual(a, b);
}

export function computeGenericHmac(secret: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** Verify per endpoint provider policy. */
export function verifyDelivery(
  provider: WebhookProvider,
  secret: string,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): { ok: boolean; reason?: string } {
  const header = (name: string) => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  switch (provider) {
    case 'github': {
      const ok = verifyGithubSignature(secret, rawBody, header('x-hub-signature-256'));
      return ok ? { ok: true } : { ok: false, reason: 'invalid or missing X-Hub-Signature-256' };
    }
    case 'generic_token': {
      const ok = verifyGenericToken(secret, header('x-webhook-key'));
      return ok ? { ok: true } : { ok: false, reason: 'invalid or missing X-Webhook-Key' };
    }
    case 'generic_hmac_sha256': {
      const sig = header('x-webhook-signature-256');
      const ok = !!sig && verifyGithubSignature(secret, rawBody, `sha256=${sig.replace(/^sha256=/, '')}`);
      return ok ? { ok: true } : { ok: false, reason: 'invalid or missing X-Webhook-Signature-256' };
    }
  }
}
