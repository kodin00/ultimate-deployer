import { describe, it, expect } from 'vitest';
import { encryptSecret, decryptSecret, maskSecret, constantTimeEqual, Redactor } from './crypto.js';
import { randomBytes } from 'node:crypto';

const keyring = {
  active: { key: randomBytes(32), version: 1, fingerprint: 'test' },
  previous: new Map<number, Buffer>(),
};

const aad = { credentialId: 'cred-1', kind: 'github_pat', scopeType: 'provider_connection', scopeId: 'conn-1' };

describe('credential envelope', () => {
  it('round-trips', () => {
    const env = encryptSecret('super-secret-token', aad, keyring);
    expect(env.algorithm).toBe('aes-256-gcm');
    expect(env.nonce.length).toBe(12);
    expect(decryptSecret(env, aad, keyring)).toBe('super-secret-token');
  });

  it('rejects wrong AAD (no ciphertext transplant)', () => {
    const env = encryptSecret('super-secret-token', aad, keyring);
    expect(() => decryptSecret(env, { ...aad, credentialId: 'cred-2' }, keyring)).toThrow(/decryption failed/i);
  });

  it('rejects unknown key version', () => {
    const env = encryptSecret('x-secret', aad, keyring);
    expect(() => decryptSecret({ ...env, keyVersion: 99 }, aad, keyring)).toThrow(/no key/i);
  });
});

describe('maskSecret', () => {
  it('reveals only the last 4 chars', () => {
    expect(maskSecret('ghp_abcdefghijkl')).toEqual({ set: true, preview: '••••ijkl' });
  });
});

describe('constantTimeEqual', () => {
  it('matches equal values and rejects others', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('Redactor', () => {
  it('redacts registered sentinels everywhere they appear', () => {
    const r = new Redactor();
    r.register('sentinel-token-1234567890', 'github');
    const out = r.redact('Cloning with sentinel-token-1234567890 and again sentinel-token-1234567890 ok');
    expect(out).not.toContain('sentinel-token-1234567890');
    expect(out).toContain('[REDACTED:github:1]');
  });

  it('ignores very short values', () => {
    const r = new Redactor();
    r.register('abc');
    expect(r.size).toBe(0);
    expect(r.redact('abc stays')).toBe('abc stays');
  });
});
