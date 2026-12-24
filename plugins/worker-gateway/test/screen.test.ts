import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { refusalError, screen, UNCHECKED_NOTE, type ScreenOptions } from '@bulig/secret-scan';
import { startRemoteWorker } from '../src/client.ts';
import { ResultRequest } from '../src/protocol.ts';
import { ADAPTERS, addWorktree, bootGateway, git, makeDriver, makeWorld, post, sleep, TOKENS, waitFor } from './support.ts';

/**
 * The worker's screen on the gateway path (ADR 0017 point 5, order of work step 4). The remote client holds the Claude login, the
 * passEnv values and its gateway token, and the kernel holds none of them, so the client screens every result before POST /result:
 * a hit sends only a refusal note, never text and never a patch. The wire schema enforces that shape, and the gateway carries the
 * note on to stage.failed (or a flag on to stage.completed), cleaned to kinds and places.
 */
const FAKE = fileURLToPath(new URL('../../worker-claude-code/test/fixtures/fake-claude.mjs', import.meta.url));
chmodSync(FAKE, 0o755);
const VAR = 'WORKER_TEST_GW_PASS';
const SECRET = ['fake', 'gateway', 'pass', Math.random().toString(36).slice(2, 10).replace(/\d/g, 'q')].join('');
const ids = { stageId: 'stage-1', attempt: 1, generation: 1 };

describe('the wire: a refusal note carries no text and no patch', () => {
  const refusal = { refused: true, kinds: ['known-value'], fields: ['result'] };
  it('takes a failed outcome whose output is an error and the note', () => {
    expect(ResultRequest.safeParse({ ...ids, outcome: 'failed', output: { error: 'refused', screen: refusal } }).success).toBe(true);
    expect(ResultRequest.safeParse({ ...ids, outcome: 'failed', output: { error: 'refused', screen: { ...UNCHECKED_NOTE } } }).success).toBe(true);
  });

  it.each([
    ['a patch', { outcome: 'failed', output: { error: 'x', screen: refusal }, patch: 'ZGlmZgo=' }],
    ['a result', { outcome: 'failed', output: { error: 'x', result: 'text', screen: refusal } }],
    ['evidence', { outcome: 'failed', output: { error: 'x', evidence: [], screen: refusal } }],
    ['worktree facts', { outcome: 'failed', output: { error: 'x', repoFacts: { dirs: [] }, screen: refusal } }],
    ['a session id', { outcome: 'failed', output: { error: 'x', sessionId: 's', screen: refusal } }],
    ['a completed outcome', { outcome: 'completed', output: { screen: refusal } }],
  ])('refuses a refusal that carries %s', (_what, body) => {
    expect(ResultRequest.safeParse({ ...ids, ...body }).success).toBe(false);
  });

  it('takes a flag with a completed result and its patch, and refuses a note of any other shape', () => {
    const flag = { refused: false, flagged: true, kinds: ['jwt'], fields: ['result'] };
    expect(ResultRequest.safeParse({ ...ids, outcome: 'completed', output: { result: 'r', screen: flag }, patch: 'ZGlmZgo=' }).success).toBe(true);
    for (const bad of [{ ...flag, kinds: ['not-a-kind'] }, { ...flag, extra: 1 }, { refused: 'yes', kinds: [], fields: [] }, { ...flag, fields: ['x'.repeat(101)] }]) {
      expect(ResultRequest.safeParse({ ...ids, outcome: 'completed', output: { result: 'r', screen: bad } }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

const adapter = ADAPTERS[0]!;
describe('the gateway carries the note on, cleaned', () => {
  async function rig() {
    const world = makeWorld();
    const store = await adapter.open();
    const driver = makeDriver();
    const boot = await bootGateway(store, { plugins: [driver.plugin] });
    const job = await boot.k.jobs.create({ repo: world.repo, title: 'A job' });
    const cwd = addWorktree(world.repo, job.id);
    const claim = async (stage: string, mode: 'readonly' | 'edit') => {
      await driver.ask(job, cwd, stage, mode);
      // A claim window can end (204) while a busy machine is still packing the repository, so ask again.
      for (const until = Date.now() + 40_000; Date.now() < until; ) {
        const res = await post(boot.url, '/claim', TOKENS.mac, { workerId: 'mac', slots: 1 });
        if (res.status === 200) return { stageId: res.json.stageId, attempt: res.json.attempt, generation: res.json.generation };
        if (res.status !== 204) throw new Error(`claim answered ${res.status}`);
      }
      throw new Error('no stage to claim');
    };
    return { boot, driver, cwd, claim };
  }

  it('a refusal becomes stage.failed with the note, its field names cleaned to the ones the worker door writes', async () => {
    const r = await rig();
    const got = await r.claim('plan', 'readonly');
    const res = await post(r.boot.url, '/result', TOKENS.mac, { ...got, outcome: 'failed', output: { error: 'refused by the screen', screen: { refused: true, kinds: ['canary'], fields: ['result', 'made-up-field'] } } });
    expect(res.status).toBe(200);
    await waitFor(() => r.driver.events.some((e) => e.type === 'stage.failed'));
    const failed = r.driver.events.find((e) => e.type === 'stage.failed')!;
    expect(failed.payload).toMatchObject({ stage: 'plan', workerId: 'mac', screen: { refused: true, kinds: ['canary'], fields: ['result'] } });
  });

  it('a flag rides on stage.completed', async () => {
    const r = await rig();
    const got = await r.claim('plan', 'readonly');
    const flag = { refused: false, flagged: true, kinds: ['random-string'], fields: ['evidence[].target'] };
    expect((await post(r.boot.url, '/result', TOKENS.mac, { ...got, outcome: 'completed', output: { result: 'A plan', screen: flag } })).status).toBe(200);
    await waitFor(() => r.driver.events.some((e) => e.type === 'stage.completed'));
    expect(r.driver.events.find((e) => e.type === 'stage.completed')!.payload).toMatchObject({ result: 'A plan', screen: flag });
  });

  it('a refusal that carries a patch is refused whole, and nothing is applied to the job folder', async () => {
    const r = await rig();
    const got = await r.claim('build', 'edit');
    const patch = Buffer.from('diff --git a/x.txt b/x.txt\nnew file mode 100644\n--- /dev/null\n+++ b/x.txt\n@@ -0,0 +1 @@\n+x\n').toString('base64');
    const res = await post(r.boot.url, '/result', TOKENS.mac, { ...got, outcome: 'failed', output: { error: 'x', screen: { refused: true, kinds: ['canary'], fields: [] } }, patch });
    expect(res.status).toBe(400);
    await sleep(100);
    expect(existsSync(join(r.cwd, 'x.txt'))).toBe(false);
    expect(r.driver.events.some((e) => e.type === 'stage.failed' || e.type === 'stage.completed')).toBe(false);
  });
});

describe('the kernel side of the gateway: a job folder whose .git was changed', () => {
  it('is not packed for a remote worker, and no git command runs in it', async () => {
    const world = makeWorld();
    const store = await adapter.open();
    const driver = makeDriver();
    const boot = await bootGateway(store, { plugins: [driver.plugin] });
    const job = await boot.k.jobs.create({ repo: world.repo, title: 'A job' });
    const cwd = addWorktree(world.repo, job.id);
    // An earlier stage pointed the job folder's .git at a directory of its own.
    writeFileSync(join(cwd, '.git'), 'gitdir: ./evilgit\n');
    await driver.ask(job, cwd, 'build', 'edit');
    for (let i = 0; i < 6 && !driver.events.some((e) => e.type === 'stage.failed'); i++) await post(boot.url, '/claim', TOKENS.mac, { workerId: 'mac', slots: 1 });
    await waitFor(() => driver.events.some((e) => e.type === 'stage.failed'));
    const failed = driver.events.find((e) => e.type === 'stage.failed')!;
    expect((failed.payload as { error: string }).error).toMatch(/could not pack the repository for a remote worker: refusing to run git in the job folder/);
  });
});

describe('the remote client screens before it sends', () => {
  /** A fetch that plays the kernel: hands out one assignment, records every result, and answers each with `status` (200 by default). */
  function fakeKernel(assignment: Record<string, unknown>, statuses: number[] = []) {
    const results: Record<string, unknown>[] = [];
    let handed = false;
    const fetchImpl = (async (url: URL, init: { body: string }) => {
      const path = new URL(url).pathname;
      if (path === '/claim') {
        if (!handed) {
          handed = true;
          return new Response(JSON.stringify(assignment), { status: 200 });
        }
        await sleep(100);
        return new Response(null, { status: 204 });
      }
      if (path === '/result') {
        results.push(JSON.parse(init.body) as Record<string, unknown>);
        const status = statuses.shift() ?? 200;
        return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'bad request' }), { status });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchImpl, results };
  }

  async function runOne(prompt: string, mode: 'readonly' | 'edit', extra: Record<string, unknown> = {}, statuses: number[] = [], expected = 1) {
    const w = makeWorld();
    const k = fakeKernel(
      { jobId: 'j', ...ids, heartbeatMs: 200, request: { stage: mode === 'edit' ? 'build' : 'plan', prompt, model: 'sonnet', mode }, workspace: { repo: w.repo, base: git(w.clone, 'rev-parse', 'HEAD') } },
      statuses,
    );
    const worker = startRemoteWorker({
      kernelUrl: 'http://127.0.0.1:1',
      workerId: 'mac',
      token: TOKENS.mac,
      slots: 1,
      repos: { [w.repo]: w.clone },
      workdir: w.workdir,
      claudeBin: FAKE,
      retryMs: 50,
      fetch: k.fetchImpl,
      passEnv: [VAR],
      installPackages: false,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, [VAR]: SECRET },
      ...extra,
    });
    try {
      await waitFor(() => k.results.length >= expected, 30_000, 'the result');
      await sleep(50);
      return k.results;
    } finally {
      await worker.stop();
    }
  }

  const expectRefusal = (body: Record<string, unknown> | undefined, fields: string[], kinds = ['known-value'], note: unknown = { refused: true, kinds, fields }) => {
    expect(body).toBeDefined();
    expect(Object.keys(body!).sort()).toEqual(['attempt', 'generation', 'outcome', 'output', 'stageId']);
    expect(body!.outcome).toBe('failed');
    const output = body!.output as { error: string; screen: unknown };
    expect(Object.keys(output).sort()).toEqual(['error', 'screen']);
    expect(output.screen).toEqual(note);
    expect(output.error).toBe(refusalError(output.screen as never));
    expect(ResultRequest.safeParse(body).success).toBe(true);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  };

  it.each([
    ['reply', 'readonly', 'result'],
    ['bash', 'readonly', 'evidence[].target'],
    ['crash', 'readonly', 'error'],
    ['file', 'edit', 'changes.added[]'],
    ['filename', 'edit', 'changes.files[]'],
    ['binary', 'edit', 'changes.binary[]'],
    ['commit', 'edit', 'changes.commits[]'],
  ] as const)('a held value in the %s (%s stage): only the refusal note is sent, naming %s, with no patch', async (where, mode, field) => {
    const [body] = await runOne(`You are ${mode === 'edit' ? 'building' : 'planning'} FAKE:leak ${where} VAR=${VAR}`, mode);
    expectRefusal(body, [field]);
    expect('patch' in body!).toBe(false);
  });

  it('its own gateway token, though the stage was never handed it, is refused too', async () => {
    const [body] = await runOne(`You are planning FAKE:leak reply VAR=${VAR}`, 'readonly', { passEnv: [VAR], env: { PATH: process.env.PATH, HOME: process.env.HOME, [VAR]: TOKENS.mac } });
    expectRefusal(body, ['result']);
    expect(JSON.stringify(body)).not.toContain(TOKENS.mac);
  });

  it('the run token Claude holds in place of the login (ADR 0017 point 6): refused, and neither it nor the login is sent', async () => {
    const login = ['fake', 'gw', 'login', SECRET].join('-');
    const [body] = await runOne('You are planning FAKE:leak reply VAR=CLAUDE_CODE_OAUTH_TOKEN', 'readonly', { claudeToken: login });
    expectRefusal(body, ['result']);
    expect(JSON.stringify(body)).not.toContain(login);
    expect(JSON.stringify(body)).not.toMatch(/bulig-run-[A-Za-z0-9_-]{43}/);
  });

  it.each([
    ['the login from the file', false],
    ["the host's API key when one is set as well, as Claude Code itself would choose", true],
  ])('this machine runs its own credential proxy: Claude holds a run token, its call reaches the model API with %s', async (_what, hostKey) => {
    const login = ['fake', 'gw', 'file', 'login', SECRET].join('-');
    const seen: http.IncomingHttpHeaders[] = [];
    const up = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    const dir = mkdtempSync(join(tmpdir(), 'bulig-gw-proxy-'));
    try {
      const dump = join(dir, 'env.json');
      const call = join(dir, 'call.json');
      // The host's ANTHROPIC_BASE_URL is where the proxy sends calls: a local fake here, so nothing leaves this machine.
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...(hostKey && { ANTHROPIC_API_KEY: `${login}-host-key` }), ANTHROPIC_BASE_URL: `http://127.0.0.1:${(up.address() as AddressInfo).port}`, FAKE_CLAUDE_ENV_DUMP: dump, FAKE_CLAUDE_MODEL_CALL: call };
      const [body] = await runOne('You are planning', 'readonly', { claudeToken: login, passEnv: ['FAKE_CLAUDE_ENV_DUMP', 'FAKE_CLAUDE_MODEL_CALL'], env });
      expect(body!.outcome).toBe('completed');
      const raw = readFileSync(dump, 'utf8');
      expect(raw).not.toContain(login);
      const child = JSON.parse(raw) as Record<string, string>;
      expect(child).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(child.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^bulig-run-[A-Za-z0-9_-]{43}$/);
      expect(child.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(child.ANTHROPIC_BASE_URL).not.toBe(env.ANTHROPIC_BASE_URL);
      expect(child.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe('1');
      expect(child.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
      expect((JSON.parse(readFileSync(call, 'utf8')) as { status: number }).status).toBe(200);
      // With two set, the API key wins over the file's token (put in CLAUDE_CODE_OAUTH_TOKEN) and goes as x-api-key.
      expect(seen).toHaveLength(1);
      expect(seen[0]!.authorization).toBe(hostKey ? undefined : `Bearer ${login}`);
      expect(seen[0]!['x-api-key']).toBe(hostKey ? `${login}-host-key` : undefined);
    } finally {
      up.closeAllConnections();
      up.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a canary it planted, as a canary', async () => {
    const canary = ['fake', 'gw', 'canary', 'abcdefghij'].join('');
    const [body] = await runOne(`You are planning FAKE:leak reply VAR=${VAR}`, 'readonly', { canaries: [canary], env: { PATH: process.env.PATH, HOME: process.env.HOME, [VAR]: canary } });
    expectRefusal(body, ['result'], ['known-value', 'canary']);
  });

  it('a clean edit stage sends its result and its patch as before, with no note', async () => {
    const [body] = await runOne(`You are building FAKE:leak cleanfile VAR=${VAR}`, 'edit');
    expect(body!.outcome).toBe('completed');
    expect((body!.output as { screen?: unknown }).screen).toBeUndefined();
    expect(Buffer.from(String(body!.patch), 'base64').toString('utf8')).toContain('clean.txt');
  });

  it('a shape-only hit is sent with a flag', async () => {
    const [body] = await runOne(`You are planning FAKE:leak shaped VAR=${VAR}`, 'readonly');
    expect(body!.outcome).toBe('completed');
    expect((body!.output as { screen: unknown }).screen).toEqual({ refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] });
  });

  it('a screen that throws: the unchecked refusal, no text, no patch', async () => {
    const [body] = await runOne(`You are building FAKE:leak cleanfile VAR=${VAR}`, 'edit', {
      screen: () => {
        throw new Error('broken');
      },
    });
    expectRefusal(body, [], [], { ...UNCHECKED_NOTE });
  });

  it.each(['edit', 'readonly'] as const)('a %s stage that repoints its folder\'s .git (the review of #157): only the refusal is sent, and the planted filter never runs', async (mode) => {
    const marker = join(makeWorld().workdir, 'filter-ran');
    const [body] = await runOne(`You are ${mode === 'edit' ? 'building' : 'planning'} FAKE:repointgit`, mode, {
      passEnv: [VAR, 'FAKE_GIT_MARK'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, [VAR]: SECRET, FAKE_GIT_MARK: marker },
    });
    expectRefusal(body, [], [], { ...UNCHECKED_NOTE });
    expect('patch' in body!).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('a kernel from before the note answers 400: the refusal goes once more as a bare error, still with no text', async () => {
    const results = await runOne(`You are planning FAKE:leak reply VAR=${VAR}`, 'readonly', {}, [400], 2);
    expectRefusal(results[0], ['result']);
    expect(results[1]).toEqual({ ...ids, outcome: 'failed', output: { error: (results[0]!.output as { error: string }).error } });
  });

  it('a kernel from before the note answers 400 to a flag: the result goes once more without it, and the log says the card will not show it', async () => {
    const lines: string[] = [];
    const results = await runOne(`You are planning FAKE:leak shaped VAR=${VAR}`, 'readonly', { log: (l: string) => lines.push(l) }, [400], 2);
    expect((results[0]!.output as { screen: unknown }).screen).toEqual({ refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] });
    expect(results[1]!.outcome).toBe('completed');
    expect('screen' in (results[1]!.output as object)).toBe(false);
    expect(lines.some((l) => l.includes('the flag (random-string in result) was dropped') && l.includes('the card will not show it'))).toBe(true);
  });

  it('the kernel credential files this worker can read are screened for: each worker token and the GitHub token', async () => {
    const creds = mkdtempSync(join(tmpdir(), 'bulig-creds-'));
    const workerToken = ['fake', 'other', 'worker', 'token', 'abcdefgh'].join('');
    const ghToken = ['fake', 'gh', 'credential', 'abcdefgh'].join('');
    const seen: string[][] = [];
    try {
      writeFileSync(join(creds, 'worker-tokens'), `# one per worker\nother=${workerToken}\n`);
      writeFileSync(join(creds, 'gh-token'), `${ghToken}\n`);
      const [body] = await runOne(`You are planning FAKE:leak cleanfile VAR=${VAR}`, 'readonly', {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, [VAR]: SECRET, CREDENTIALS_DIRECTORY: creds },
        screen: (v: unknown, o: ScreenOptions) => {
          seen.push([...(o.known ?? [])]);
          return screen(v, o);
        },
      });
      expect(body!.outcome).toBe('completed');
      expect(seen[0]).toEqual(expect.arrayContaining([SECRET, workerToken, ghToken, TOKENS.mac]));
    } finally {
      rmSync(creds, { recursive: true, force: true });
    }
  });

  it('the base64 patch on the wire never carries what the screen refused: a binary file is screened as its bytes, not as git\'s encoding', async () => {
    // git writes a binary file into a patch as compressed base85, which no text screen can read. The client screens the bytes instead.
    const [body] = await runOne(`You are building FAKE:leak binary VAR=${VAR}`, 'edit');
    expectRefusal(body, ['changes.binary[]']);
  });
});
