import { describe, expect, it } from 'vitest';
import { fingerprint, MAX_CHECKS, parseConfig, refuseUrl } from '../src/index.ts';

const http = (extra: Record<string, unknown> = {}) => ({ name: 'site', url: 'https://example.com/', ...extra });
const refused = (cfg: unknown) => {
  try {
    parseConfig(cfg);
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
};

describe('config', () => {
  it('fills in the defaults for each kind of check', () => {
    expect(parseConfig({ checks: [http(), { type: 'idle', name: 'quiet' }, { type: 'error', name: 'errs' }] })).toEqual([
      { type: 'http', name: 'site', url: 'https://example.com/', expectStatus: 200, everyMin: 15, timeoutMs: 10_000 },
      { type: 'idle', name: 'quiet', afterMin: 30, everyMin: 1 },
      { type: 'error', name: 'errs', failures: 3, windowMin: 60, everyMin: 1 },
    ]);
  });

  it('refuses unknown fields, at the top and in a check, naming the plugin', () => {
    expect(refused({ checks: [http()], extra: 1 })).toBe('monitor: unknown config field "extra"');
    expect(refused({ checks: [http({ everyMins: 5 })] })).toBe('monitor: checks[0]: unknown field "everyMins" for a http check');
    expect(refused({ checks: [{ type: 'idle', name: 'q', url: 'https://example.com/' }] })).toBe('monitor: checks[0]: unknown field "url" for a idle check');
    expect(refused({ checks: [{ type: 'disk', name: 'q' }] })).toBe('monitor: checks[0]: type must be "http", "idle" or "error"');
  });

  it('refuses an empty, missing or too long list of checks, and a config that is not an object', () => {
    expect(refused({})).toMatch(/^monitor: checks must list at least one check/);
    expect(refused({ checks: [] })).toMatch(/^monitor: checks must list/);
    expect(refused([])).toBe('monitor: config must be an object');
    expect(refused({ checks: Array.from({ length: MAX_CHECKS + 1 }, (_, i) => http({ name: `s${i}` })) })).toMatch(/at most 20/);
  });

  it('refuses a bad, duplicate or credential-shaped name', () => {
    expect(refused({ checks: [http({ name: 'Site' })] })).toMatch(/name must be/);
    expect(refused({ checks: [http({ name: '' })] })).toMatch(/name must be/);
    expect(refused({ checks: [http({ name: 'a'.repeat(49) })] })).toMatch(/name must be/);
    expect(refused({ checks: [http(), http()] })).toBe('monitor: checks[1]: name "site" is used by another check');
    expect(refused({ checks: [http({ name: 'sk-abcdefghij0123456789abcd' })] })).toMatch(/name looks like a credential \(openai-style-key/);
  });

  it('refuses out-of-range numbers and a bad expectText', () => {
    expect(refused({ checks: [http({ everyMin: 0 })] })).toBe('monitor: check "site": everyMin must be a whole number from 1 to 1440');
    expect(refused({ checks: [http({ everyMin: 1.5 })] })).toMatch(/everyMin must be/);
    expect(refused({ checks: [http({ expectStatus: 99 })] })).toMatch(/expectStatus must be/);
    expect(refused({ checks: [http({ timeoutMs: 60_000 })] })).toMatch(/timeoutMs must be a whole number from 1000 to 30000/);
    expect(refused({ checks: [http({ expectText: '' })] })).toMatch(/expectText must be text/);
    expect(refused({ checks: [http({ expectText: 'x'.repeat(201) })] })).toMatch(/expectText must be text/);
    expect(refused({ checks: [{ type: 'idle', name: 'q', afterMin: 0 }] })).toMatch(/afterMin must be/);
    expect(refused({ checks: [{ type: 'error', name: 'e', failures: '3' }] })).toMatch(/failures must be/);
    expect(refused({ checks: [{ type: 'error', name: 'e', windowMin: -1 }] })).toMatch(/windowMin must be/);
  });

  it('takes http and https URLs only, with no user, password or credential in them, and never repeats a refused URL', () => {
    expect(refuseUrl('https://example.com/health')).toBeUndefined();
    expect(refuseUrl('http://example.com:8080/x?y=1')).toBeUndefined();
    expect(refuseUrl('ftp://example.com/')).toBe('only http and https URLs are checked');
    expect(refuseUrl('file:///etc/passwd')).toBe('only http and https URLs are checked');
    expect(refuseUrl('javascript:alert(1)')).toBe('only http and https URLs are checked');
    expect(refuseUrl('not a url')).toBe('the URL does not parse');
    expect(refuseUrl('')).toBe('no URL given');
    expect(refuseUrl(42)).toBe('no URL given');
    expect(refuseUrl('https://user:pass@example.com/')).toBe('a URL with a user or password in it is not checked');
    expect(refuseUrl(`https://example.com/?token=ghp_${'A1b2C3d4E5'.repeat(4)}`)).toMatch(/^the URL looks like it holds a credential \(github-token/);
    expect(refuseUrl(`https://example.com/${'a'.repeat(2001)}`)).toMatch(/longer than/);
    const msg = refused({ checks: [http({ url: 'https://user:hunter2@example.com/' })] });
    expect(msg).toBe('monitor: check "site": a URL with a user or password in it is not checked');
    expect(msg).not.toContain('hunter2');
  });

  it('fingerprints what a check judges, not how often it runs', () => {
    const [a] = parseConfig({ checks: [http({ everyMin: 1 })] });
    const [b] = parseConfig({ checks: [http({ everyMin: 60 })] });
    const [c] = parseConfig({ checks: [http({ expectStatus: 204 })] });
    expect(fingerprint(a!)).toBe(fingerprint(b!));
    expect(fingerprint(a!)).not.toBe(fingerprint(c!));
    expect(fingerprint(a!)).not.toContain('example');
  });
});
