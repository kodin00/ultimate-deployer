import { describe, it, expect } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  DATA_DIR: '/tmp/ud-test',
  AUTH_MODE: 'local',
  ULTIMATE_DEPLOYER_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('loadConfig', () => {
  it('rejects missing master key', () => {
    expect(() => loadConfig({ DATA_DIR: '/tmp/x', AUTH_MODE: 'local' } as any)).toThrow(/master key/i);
  });

  it('rejects missing AUTH_MODE', () => {
    expect(() => loadConfig({ DATA_DIR: '/tmp/x', ULTIMATE_DEPLOYER_MASTER_KEY: base.ULTIMATE_DEPLOYER_MASTER_KEY } as any)).toThrow();
  });

  it('rejects env master key in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' } as any)).toThrow(/MASTER_KEY_FILE/);
  });

  it('rejects identity_proxy without trusted CIDRs', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'identity_proxy' } as any)).toThrow(/TRUSTED_PROXY_CIDRS/);
  });

  it('parses lists and defaults', () => {
    const env = loadConfig({ ...base, ALLOWED_CHECKOUT_ROOTS: '/srv/apps, /srv/sites' } as any);
    expect(env.port).toBe(3737);
    expect(env.allowedCheckoutRoots).toEqual(['/srv/apps', '/srv/sites']);
    expect(env.MAX_CONVERSION_RUNNERS).toBe(1);
    expect(env.cookieSecure).toBe(false);
  });

  it('derives secure cookies from the public URL and supports an explicit override', () => {
    expect(loadConfig({ ...base, PUBLIC_BASE_URL: 'https://deploy.example.com' } as any).cookieSecure).toBe(true);
    expect(loadConfig({ ...base, PUBLIC_BASE_URL: 'https://deploy.example.com', COOKIE_SECURE: 'false' } as any).cookieSecure).toBe(false);
  });
});
