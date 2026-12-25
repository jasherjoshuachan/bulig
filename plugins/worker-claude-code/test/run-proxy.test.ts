import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildArgs, newRunToken, run } from '../src/index.ts';

// run() and the credential proxy together (ADR 0017 point 6), with the fake claude making the one model call a real CLI makes: the child
// never holds the real login, the call it makes with its run token reaches the upstream with the real login, and the token is dead the
// moment the run is over. The upstream is a local fake: no request leaves this machine.

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
beforeAll(() => chmodSync(FAKE, 0o755));

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-runproxy-'));
  dirs.push(d);
  return d;
};
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const REAL = `real-login-${Math.random().toString(36).slice(2)}-${Date.now()}`;

async function upstream() {
  const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"answered":"upstream"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function once(login: Record<string, string>, opts: { runToken?: string } = {}) {
  const up = await upstream();
  const dump = join(tmp(), 'env.json');
  const call = join(tmp(), 'call.json');
  const out = await run(
    FAKE,
    buildArgs({ stage: 'plan', prompt: 'p', model: 'm', mode: 'readonly', cwd: tmp() }),
    tmp(),
    10_000,
    { PATH: process.env.PATH, HOME: tmp(), ANTHROPIC_BASE_URL: up.url, FAKE_CLAUDE_ENV_DUMP: dump, FAKE_CLAUDE_MODEL_CALL: call, ...login },
    new Set<ChildProcess>(),
    () => () => {},
    () => {},
    opts,
  );
  const raw = readFileSync(dump, 'utf8');
  return { out, up, raw, env: JSON.parse(raw) as Record<string, string>, call: JSON.parse(readFileSync(call, 'utf8')) as { status: number; body: string; base: string; token: string } };
}

const post = (base: string, token: string) =>
  fetch(`${base}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }).then(
    (r) => r.status,
    () => 'refused' as const,
  );

describe('run() with a login in the environment', () => {
  it.each([
    ['CLAUDE_CODE_OAUTH_TOKEN', 'authorization', `Bearer ${REAL}`],
    ['ANTHROPIC_AUTH_TOKEN', 'authorization', `Bearer ${REAL}`],
    ['ANTHROPIC_API_KEY', 'x-api-key', REAL],
  ])('%s: the child holds a run token and the proxy, never the login; its call reaches the upstream with the login', async (name, header, value) => {
    const { out, up, raw, env, call } = await once({ [name]: REAL });
    expect(out.ok).toBe(true);
    expect(raw).not.toContain(REAL);
    for (const n of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) expect(env).not.toHaveProperty(n);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^bulig-run-[A-Za-z0-9_-]{43}$/);
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.ANTHROPIC_BASE_URL).not.toBe(up.url);
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(call.status).toBe(200);
    expect(call.body).toBe('{"answered":"upstream"}');
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]!.url).toBe('/v1/messages?beta=true');
    expect(up.seen[0]!.headers[header]).toBe(value);
    // What the client put in x-api-key never goes on; for an API key login the real key takes its place.
    if (header !== 'x-api-key') expect(up.seen[0]!.headers['x-api-key']).toBeUndefined();
    expect(JSON.stringify(up.seen[0]!.headers)).not.toContain(env.CLAUDE_CODE_OAUTH_TOKEN!);
    // The run is over: the token opens nothing, and the proxy no longer listens.
    expect(await post(call.base, call.token)).toBe('refused');
    expect(up.seen).toHaveLength(1);
  });

  it('uses the run token the caller made, so the caller can screen for it', async () => {
    const runToken = newRunToken();
    const { env } = await once({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { runToken });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(runToken);
  });

  it('a run with no login in the environment (a host that logs in through ~/.claude) gets no proxy and no token', async () => {
    const dump = join(tmp(), 'env.json');
    const out = await run(FAKE, buildArgs({ stage: 'plan', prompt: 'p', model: 'm', mode: 'readonly', cwd: tmp() }), tmp(), 10_000, { PATH: process.env.PATH, HOME: tmp(), FAKE_CLAUDE_ENV_DUMP: dump }, new Set<ChildProcess>(), () => () => {}, () => {});
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>;
    expect(out.ok).toBe(true);
    for (const n of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) expect(env).not.toHaveProperty(n);
  });

  it('a run whose claude cannot start fails cleanly, with a login in the environment', async () => {
    const out = await run(join(tmp(), 'no-such-claude'), ['-p', 'x'], tmp(), 10_000, { PATH: process.env.PATH, HOME: tmp(), CLAUDE_CODE_OAUTH_TOKEN: REAL }, new Set<ChildProcess>(), () => () => {}, () => {});
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/could not start/);
  });

  const listeners = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
  const refusedOrFailed = async (cwd: string) => {
    const before = listeners();
    const out = await run(FAKE, ['-p', 'x'], cwd, 10_000, { PATH: process.env.PATH, HOME: cwd, CLAUDE_CODE_OAUTH_TOKEN: REAL }, new Set<ChildProcess>(), () => () => {}, () => {});
    await new Promise((r) => setTimeout(r, 20)); // a closed handle leaves the list a tick later
    return { out, left: listeners() - before };
  };

  it('a stage refused for its repository settings leaves no proxy listening with the login (ADR 0017 step 9)', async () => {
    const dir = tmp();
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude/settings.json'), '{"sandbox":{}}');
    const { out, left } = await refusedOrFailed(dir);
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('the stage did not start') });
    expect(left).toBe(0);
  });

  it('nor does a run whose temp folders cannot be made', async () => {
    const saved = process.env.TMPDIR;
    const cwd = tmp();
    process.env.TMPDIR = join(cwd, 'not-there');
    try {
      const { out, left } = await refusedOrFailed(cwd);
      expect(out.error).toMatch(/could not make a temp dir/);
      expect(left).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});
