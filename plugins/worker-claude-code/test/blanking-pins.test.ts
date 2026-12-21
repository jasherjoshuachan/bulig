import { describe, expect, it } from 'vitest';
import { failureOut } from '../src/index.ts';

/**
 * Pins of what failureOut prints today, written before its blanker moved to @bulig/secret-scan (ADR 0016 step 2) and kept after,
 * so the move is proven byte for byte. Fake tokens are built from pieces so no whole token sits in this file for a secret scanner.
 * Some pins show the blanker hiding things that are not secrets (a git SHA, a UUID, a long path, "Basic tests"). That is the
 * blanker's documented choice: blanking too much costs nothing in a failure note. They are pinned so it cannot change by accident.
 */
const j = (...parts: string[]) => parts.join('');

const CASES: Record<string, string> = {
  anthropic: j('key sk-', 'ant-', 'api03-', 'Ab1'.repeat(10), ' end'),
  ghp: j('push ', 'gh', 'p_', 'x1Y2'.repeat(9), ' failed'),
  gho: j('gh', 'o_', 'short'),
  ghu: j('a ', 'gh', 'u_', 'abc'),
  ghs: j('gh', 's_', 'Zz9'),
  ghr: j('gh', 'r_', 'q'),
  ghUpper: j('GH', 'P_', 'ABC', ' ok'),
  githubPat: j('git', 'hub_pat_', '11AB', '_', 'cd'.repeat(5)),
  slack: j('xo', 'xb-', '12-34-ab', ' xo', 'xa-', 'q', ' xo', 'xp-', 'z-z', ' xo', 'xr-', '9', ' xoxs-not'),
  bearer: 'curl -H "Authorization: Bearer abc.def" failed',
  basicProse: 'Basic tests passed, basic   setup done',
  tokenRule: 'token 1234567 short, token 12345678 long, token abcdefgh none, token=abc12345678',
  tokenProse: 'SyntaxError: Unexpected token } in JSON at position 4',
  gitSha: `commit ${'0123456789abcdef'.repeat(2)}01234567 is bad`,
  shortSha: 'HEAD is now at 528b38f docs',
  uuid: 'job 123e4567-e89b-12d3-a456-426614174000 failed',
  longPath: 'Error: ENOENT packages/worker-claude-code/src/index.ts and /home/someone/projects/a.ts',
  url: 'GET https://example.com/some/long/path/segment/here/okay?x=1 404',
  base64: j('blob ', 'QUJD', 'ZGVm'.repeat(8), '==', ' end'),
  exactly31and32: `${'a'.repeat(31)} ${'b'.repeat(32)}`,
  controls: 'line1\r\nline2\t\u0000tab\u200bzero  wide',
  unicode: 'café 🤖 naïve',
  empty: '',
};

describe('failureOut pins (before and after the move to @bulig/secret-scan)', () => {
  it('pins every case', () => {
    const out = Object.fromEntries(Object.entries(CASES).map(([k, v]) => [k, failureOut(v)]));
    expect(out).toMatchInlineSnapshot(`
      {
        "anthropic": "key [blanked] end",
        "base64": "blob [blanked] end",
        "basicProse": "[blanked] passed, [blanked] done",
        "bearer": "curl -H "Authorization: [blanked] failed",
        "controls": "line1 line2 tab zero wide",
        "empty": "",
        "exactly31and32": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa [blanked]",
        "ghUpper": "[blanked] ok",
        "gho": "[blanked]",
        "ghp": "push [blanked] failed",
        "ghr": "[blanked]",
        "ghs": "[blanked]",
        "ghu": "a [blanked]",
        "gitSha": "commit [blanked] is bad",
        "githubPat": "[blanked]",
        "longPath": "Error: ENOENT [blanked].ts and /home/someone/projects/a.ts",
        "shortSha": "HEAD is now at 528b38f docs",
        "slack": "[blanked] [blanked] [blanked] [blanked] xoxs-not",
        "tokenProse": "SyntaxError: Unexpected token } in JSON at position 4",
        "tokenRule": "token 1234567 short, [blanked] long, token abcdefgh none, token=abc12345678",
        "unicode": "café 🤖 naïve",
        "url": "GET https://example.[blanked]?x=1 404",
        "uuid": "job [blanked] failed",
      }
    `);
  });

  it('pins the exact-secret blanking around flattening', () => {
    expect([
      failureOut('pw hunter2 and hunter22', ['hunter2']),
      failureOut('a\nsecret-value\nb', ['secret-value', 'xyz']),
      failureOut('multi\nline secret here', ['multi\nline secret']),
      failureOut('tabs\tsecret', ['tabs secret']),
      failureOut('one two', ['one two', 'one']),
    ]).toMatchInlineSnapshot(`
      [
        "pw [blanked] and [blanked]2",
        "a [blanked] b",
        "[blanked] here",
        "[blanked]",
        "[blanked]",
      ]
    `);
  });

  it('pins the cut of a long output', () => {
    const long = `start ${'word '.repeat(120)}${j('gh', 'p_', 'Q9'.repeat(18))} tail end`;
    expect(failureOut(long)).toMatchInlineSnapshot(`"start word word word word word word word word word word word word word word word … ord word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word [blanked] tail end"`);
  });
});
