import { describe, expect, it } from 'vitest';
import { BLANK, MIN_SECRET_CHARS, SECRET_KINDS, blankSecrets, blankTokens, findSecrets, looksLikeCredential, type SecretKind } from '../src/index.ts';

/**
 * Fake credentials are built from pieces at run time, so no whole token sits in this file for a secret scanner (gitleaks, GitHub
 * push protection). `rand` is a seeded generator: the same strings every run, but not a repeated pattern, which the random-string
 * rule needs to see.
 */
const j = (...parts: string[]) => parts.join('');
let seed = 0x2f6b1d;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64 = `${ALNUM}+/`;
const HEXCH = '0123456789abcdef';
const UPDIG = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function rand(n: number, alphabet = ALNUM): string {
  let s = '';
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; // 32-bit, so no precision is lost; the high bits are the random ones
    s += alphabet[(seed >>> 16) % alphabet.length];
  }
  return s;
}
/** A random piece that is sure to mix lower case, upper case and digits. */
const mixed = (n: number) => j('aZ7', rand(n - 3));

/** The worker's blanking regex as it was before the move (worker-claude-code, PR #114 review), frozen here as the reference. */
const ORIGINAL =
  /\b(?:sk-ant-[\w-]+|gh[pousr]_\w+|github_pat_\w+|xox[abpr]-[\w-]+)|\b(?:bearer|basic)\s+\S+|\btoken\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}|[A-Za-z0-9_+/=-]{32,}/gi;

describe('blanking (moved from the worker, unchanged)', () => {
  it('blanks the same shapes the worker always did', () => {
    expect(blankTokens(j('gh', 'p_', 'a'.repeat(36), ' ', 'github', '_pat_x_y', ' token=1 ', 'AK', 'IA', 'B'.repeat(30)))).toBe('[blanked] [blanked] token=1 [blanked]');
    expect(blankTokens('auth: token 9f8e7d6c5b4a3f2e1d0c failed')).toBe('auth: [blanked] failed');
    expect(blankTokens('Authorization: Token abc.DEF_123~x')).toBe('Authorization: [blanked]');
    expect(blankTokens(`x Bearer abc.def ${'k'.repeat(32)}`)).toBe('x [blanked] [blanked]');
    expect(blankTokens('SyntaxError: Unexpected token } in JSON at position 4')).toBe('SyntaxError: Unexpected token } in JSON at position 4');
  });

  it('still blanks some things that are not secrets, by design: a git SHA, a UUID, a long path, the word after Basic', () => {
    expect(blankTokens(`commit ${rand(40, HEXCH)} is bad`)).toBe('commit [blanked] is bad');
    expect(blankTokens('job 123e4567-e89b-12d3-a456-426614174000 failed')).toBe('job [blanked] failed');
    expect(blankTokens('ENOENT packages/worker-claude-code/src/index.ts')).toBe('ENOENT [blanked].ts');
    expect(blankTokens('Basic tests passed')).toBe('[blanked] passed');
  });

  it('matches the frozen original on generated text, so the move changed no output', () => {
    const pieces = ['token ', 'Token  ', 'bearer ', 'BASIC ', j('sk-', 'ant-'), j('gh', 'p_'), j('GH', 'S_'), j('github', '_pat_'), j('xo', 'xb-'), j('XO', 'XR-'), '/', '-', '_', '=', '+', '.', '~', ' ', '\n', '}', '9', 'é', '🤖'];
    for (let i = 0; i < 2000; i++) {
      let s = '';
      const parts = 1 + (i % 12);
      for (let k = 0; k < parts; k++) s += rand(1, '01') === '0' ? pieces[Number.parseInt(rand(2, '0123456789'), 10) % pieces.length] : rand(Number.parseInt(rand(2, '0123456789'), 10), B64 + '-_.~ ');
      expect(blankTokens(s)).toBe(s.replace(ORIGINAL, BLANK));
    }
  });

  it('blankSecrets blanks exact values, longest first, and skips values shorter than MIN_SECRET_CHARS', () => {
    expect(MIN_SECRET_CHARS).toBe(6);
    expect(blankSecrets('pw abcdef and abcdefXYZ', ['abcdef', 'abcdefXYZ'])).toBe('pw [blanked] and [blanked]');
    expect(blankSecrets('login failed: hunter2 is wrong', ['hunter2'])).toBe('login failed: [blanked] is wrong');
    expect(blankSecrets('mode prod, debug 1', ['prod', '1', ''])).toBe('mode prod, debug 1');
    const list = ['bbbbbb', 'aaaaaaa'];
    blankSecrets('x', list);
    expect(list).toEqual(['bbbbbb', 'aaaaaaa']); // the caller's list is not sorted in place
  });
});

describe('findSecrets: hits', () => {
  const HITS: [SecretKind, string][] = [
    ['private-key', j('-----BEGIN ', 'RSA PRIVATE', ' KEY-----')],
    ['private-key', j('-----BEGIN ', 'OPENSSH PRIVATE', ' KEY-----')],
    ['private-key', j('-----BEGIN ', 'PRIVATE', ' KEY-----')],
    ['private-key', j('-----BEGIN ', 'PGP PRIVATE', ' KEY BLOCK-----')],
    ['anthropic-key', j('key: ', 'sk-', 'ant-', 'api03-', rand(40))],
    ['openai-style-key', j('sk-', 'proj-', rand(30), '7')],
    ['openai-style-key', j('sk-', rand(40), '1')],
    ['stripe-key', j('sk', '_live_', rand(24))],
    ['stripe-key', j('rk', '_test_', rand(24))],
    ['github-token', j('gh', 'p_', rand(36))],
    ['github-token', j('gh', 's_', rand(36))],
    ['github-token', j('github', '_pat_', rand(22), '_', rand(59))],
    ['slack-token', j('xo', 'xb-', '1234567890-', '9876543210123-', rand(24))],
    ['slack-token', j('xo', 'xp-', rand(30))],
    ['aws-access-key-id', j('id ', 'AK', 'IA', rand(16, UPDIG), ' end')],
    ['aws-access-key-id', j('AS', 'IA', rand(16, UPDIG))],
    ['google-api-key', j('AI', 'za', rand(35))],
    ['jwt', j('ey', 'J', rand(20), '.', 'ey', 'J', rand(30), '.', rand(43, `${ALNUM}-_`))],
    ['auth-header', j('Authorization: Bearer ', mixed(40))],
    ['auth-header', j('Authorization: Basic ', 'dXNlcjpw', 'YXNzd29yZA==')],
    ['token-value', 'auth: token 9f8e7d6c5b4a3f2e1d0c failed'],
    ['url-credentials', j('postgres://', 'app', ':', 'pa55', 'word', '@', 'localhost:5432/app')],
    ['url-credentials', j('https://', 'user', ':', 'x', '@', 'example.com/repo.git')],
    ['url-credentials', j('git+ssh://', 'deploy', ':', 'pa55', '@', 'example.com/repo.git')],
    ['url-credentials', j('see ', 'a.'.repeat(30), 'https://', 'user', ':', 'pa55', '@', 'example.com')], // a long dotted run before the scheme
    ['jwt', j('token: ', 'ey', 'J', rand(20), '.', 'ey', 'J', rand(30), '.', rand(43, `${ALNUM}-_`))],
    ['secret-assignment', j('API', '_KEY=', 'abc123', 'def456')],
    ['secret-assignment', j('{"pass', 'word": "', 'Hunter2', 'Hunter2"}')],
    ['secret-assignment', j('client', '_secret: ', 'Zq', 'WxErTyUiOpAsDfGh')],
    ['secret-assignment', j('GITHUB', '_TOKEN=', 'v1.', 'abc', '12345')],
    ['random-string', j('value ', mixed(40))],
    ['random-string', j('a/b/', mixed(24), '/c')],
    ['random-string', `md5 ${rand(32, HEXCH)}`],
    ['random-string', `key ${rand(40, 'abcdefghijklmnopqrstuvwxyz0123456789')}`],
  ];

  for (const [kind, text] of HITS) {
    it(`${kind}: ${kind === 'private-key' ? text.slice(11, 30) : `${text.length} characters`}`, () => {
      expect(findSecrets(text)).toContain(kind);
      expect(looksLikeCredential(text)).toBe(true);
    });
  }

  it('every kind has a hit above', () => {
    expect(new Set(HITS.map(([k]) => k))).toEqual(new Set(SECRET_KINDS));
  });

  it('covers every shape the blanker covers by prefix, at a real length', () => {
    for (const p of [j('sk-', 'ant-'), j('gh', 'p_'), j('gh', 'o_'), j('gh', 'u_'), j('gh', 's_'), j('gh', 'r_'), j('github', '_pat_')])
      expect(looksLikeCredential(p + rand(36))).toBe(true);
    for (const p of ['a', 'b', 'p', 'r']) expect(looksLikeCredential(j('xo', 'x', p, '-', rand(24)))).toBe(true);
    expect(looksLikeCredential(mixed(32))).toBe(true); // a long run of token characters, the blanker's last rule
  });

  it('reports kinds, each once and in SECRET_KINDS order, never the matched text', () => {
    const tok = j('gh', 'p_', rand(36));
    const key = j('AK', 'IA', rand(16, UPDIG));
    const found = findSecrets(`${key} then ${tok} and ${tok} again`);
    expect(found).toEqual(['github-token', 'aws-access-key-id', 'random-string']);
    const shown = JSON.stringify(found);
    expect(shown).not.toContain(tok.slice(4, 20));
    expect(shown).not.toContain(key.slice(4));
  });

  it('gives the same answer on every call (no regex state carried between calls)', () => {
    const t = j('gh', 'p_', rand(36));
    for (let i = 0; i < 5; i++) expect(findSecrets(t)).toEqual(['github-token', 'random-string']);
    expect(findSecrets('plain words')).toEqual([]);
    expect(findSecrets(t)).toEqual(['github-token', 'random-string']);
  });
});

describe('findSecrets: not hits', () => {
  const sha1 = rand(40, HEXCH);
  const sha256 = rand(64, HEXCH);
  const CLEAN: [string, string][] = [
    ['prose', 'The check command pnpm test failed once and passed on the second attempt. The review stage sent the job back to build twice.'],
    ['prose with numbers', 'Job 42 ran 3 stages in 12 minutes on 22 Dec 2026, version 1.0.0-rc.8, at 2026-12-22T10:00:00Z.'],
    ['Basic and Bearer in prose', 'Basic tests passed. Bearer tokens expire after an hour. basic   setup done.'],
    ['the word token in errors', 'SyntaxError: Unexpected token } in JSON at position 4. Invalid or unexpected token. The token is missing.'],
    ['git SHA-1', `commit ${sha1}`],
    ['git SHA-256 and a digest', `object ${sha256}, image sha256:${sha256}`],
    ['short SHA', 'HEAD is now at 528b38f docs: accept ADR 0016'],
    ['UUID', 'job 123e4567-e89b-12d3-a456-426614174000 failed'],
    ['UUIDs upper case', 'ids 123E4567-E89B-12D3-A456-426614174000 and 00000000-0000-0000-0000-000000000000'],
    ['absolute path', '/home/someone/projects/personal/bulig/packages/worker-claude-code/src/index.ts'],
    ['repo path', 'packages/secret-scan/test/secret-scan.test.ts and plugins/gate-evidence/README.md'],
    ['windows path', 'C:\\Users\\someone\\AppData\\Local\\Temp\\bulig-install-abc123\\package-lock.json'],
    ['URL', 'https://github.com/owner/repo/pull/135/files#diff-0123abc'],
    ['URL with a query', 'https://example.com/some/long/path/segment/here?query=1&page=2&sort=updated'],
    ['ssh remote and a port', 'git@github.com:owner/repo.git and http://localhost:3000/@user/profile'],
    ['camelCase name', 'describeConformanceSuiteRunner and createKernelWithPostgresStore'],
    ['kebab-case names with dates', 'task/fix-login-redirect-2026-12-22 and worker-claude-code-release-2026-12-22-candidate'],
    ['package names and flags', 'pnpm --filter @bulig/worker-claude-code test --reporter=verbose --testTimeout=60000'],
    ['config references', 'password: ${DB_PASSWORD}, API_KEY=<your key here>, token: process.env.GITHUB_TOKEN, secret=$SECRET_VALUE'],
    ['assignments without a value', 'password: required, secret: optional, token=1, api_key = none'],
    ['bare prefixes', j('gh', 'p_ ', 'sk-', 'learn ', 'xo', 'xb- ', 'AK', 'IA ', 'sk', '_live_ ', 'ey', 'J')],
    ['sk- with no digit', j('sk', '-abcdefghijklmnopqrstuvwxyz and ', 'sk', '-', 'Abcdefghijklmnopqrstuvwxyz')],
    ['short base64', 'dGVzdA== and aGVsbG8gd29ybGQ='],
    ['separator lines', `${'='.repeat(40)} ${'-'.repeat(40)} ${'_'.repeat(40)}`],
    ['email', 'someone@example.com wrote it'],
    ['empty', ''],
  ];

  for (const [name, text] of CLEAN) {
    it(name, () => {
      expect(findSecrets(text)).toEqual([]);
      expect(looksLikeCredential(text)).toBe(false);
    });
  }

  it('documented hits that are not always secrets: an npm integrity hash, a long base64 blob, a dashless 32-hex id', () => {
    expect(findSecrets(j('sha512-', rand(86, B64), '=='))).toEqual(['random-string']);
    expect(findSecrets(rand(32, HEXCH))).toEqual(['random-string']);
  });
});

describe('time is linear in the text (review of #136: quadratic backtracking froze the event loop)', () => {
  /**
   * Each shape, repeated to 1 MB, once broke a rule or is the nearest thing to one: before the fix "a." took 242 s and "ab-" 152 s.
   * Each now takes 4 to 18 ms on a laptop; the budget is about ten times that, and the best of three runs is taken, so a busy CI
   * machine or a garbage collection does not flake it while a quadratic rule (seconds at 100 KB) still fails it at once.
   */
  const SHAPES = ['a.', 'ab-', 'sk-', 'sk-ant-', 'xoxb-', 'eyJ.', 'eyJ-', 'password=', 'API_KEY: ', 'Bearer ', 'Basic  ', 'token ', ':@', 'a:b@', 'a://', 'a://b:', '-----BEGIN A ', 'x'];
  const MB = 1_000_000;
  const BUDGET_MS = 200;
  /** CPU time (user + system) this process has used, in ms. Other work taking the cores does not add to it, as it does to the wall clock. */
  const cpuNow = (): number => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  };
  const bestOf3 = (f: () => unknown) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = cpuNow();
      f();
      best = Math.min(best, cpuNow() - t);
    }
    return best;
  };

  it(`findSecrets takes under ${BUDGET_MS} ms on 1 MB of each shape`, () => {
    const slow: string[] = [];
    for (const shape of SHAPES) {
      const text = shape.repeat(Math.ceil(MB / shape.length)).slice(0, MB);
      const ms = bestOf3(() => findSecrets(text));
      if (ms >= BUDGET_MS) slow.push(`${JSON.stringify(shape)}: ${ms.toFixed(0)} ms`);
    }
    expect(slow).toEqual([]);
  });

  it(`the blanker takes under ${BUDGET_MS} ms on 1 MB of each shape too`, () => {
    const slow: string[] = [];
    for (const shape of SHAPES) {
      const text = shape.repeat(Math.ceil(MB / shape.length)).slice(0, MB);
      const ms = bestOf3(() => blankTokens(text));
      if (ms >= BUDGET_MS) slow.push(`${JSON.stringify(shape)}: ${ms.toFixed(0)} ms`);
    }
    expect(slow).toEqual([]);
  });
});
