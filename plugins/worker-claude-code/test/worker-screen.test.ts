import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createKernel, SqliteStore } from '@bulig/core';
import { definePlugin, type BuligEvent, type Plugin } from '@bulig/plugin-sdk';
import { CANARY_MARKER, refusalError, UNCHECKED_NOTE } from '@bulig/secret-scan';
import { createWorker } from '../src/index.ts';

/**
 * The in-process worker's screen, end to end (ADR 0017 point 5, order of work step 4): a stage that puts a value it was handed into
 * any field of its result, or into what it changed, is refused, and only a refusal note leaves the worker. The value is generated at
 * run time and handed to the fake model through passEnv, as an operator's value would be.
 */
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
beforeAll(() => chmodSync(FAKE, 0o755));
const VAR = 'WORKER_TEST_SCREEN_PASS';
const SECRET = ['fake', 'screen', 'pass', Math.random().toString(36).slice(2, 10).replace(/\d/g, 'q')].join('');
/** A value with spaces and marks: URL-encoded it has no long run of token characters, so failureOut's own blanking leaves it, and only the screen can catch it. */
const SPACED_VAR = 'WORKER_TEST_SCREEN_SPACED';
const SPACED = `fake spaced ${SECRET.slice(-8)} value/with&marks`;

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-wscreen-e2e-'));
  dirs.push(d);
  return d;
};
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env[VAR];
  delete process.env[SPACED_VAR];
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(): string {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'start');
  return dir;
}

async function setup(config: Record<string, unknown> = {}, deps: Parameters<typeof createWorker>[0] = {}) {
  process.env[VAR] = SECRET;
  process.env[SPACED_VAR] = SPACED;
  const seen: BuligEvent[] = [];
  const logs: string[] = [];
  let fire: (p: unknown) => void = () => {};
  const driver: Plugin = definePlugin({
    manifest: { name: 'driver', version: '0.1.0', sdk: '1', description: 'test driver', subscribes: ['stage.completed', 'stage.failed'], emits: ['stage.requested'] },
    register(ctx) {
      ctx.on('stage.completed', (e) => void seen.push(e));
      ctx.on('stage.failed', (e) => void seen.push(e));
      fire = (p) => ctx.emit('stage.requested', p, 'job-1');
    },
  });
  const dir = tmp();
  const log = (line: string) => void logs.push(line);
  const store = new SqliteStore(join(dir, 'db.sqlite'));
  const k = createKernel({
    store,
    plugins: [createWorker(deps), driver],
    enabled: ['worker-claude-code', 'driver'],
    grants: { 'worker-claude-code': ['claude.run', 'fs.worktree'] },
    pluginConfig: { 'worker-claude-code': { claudeBin: FAKE, passEnv: [VAR, SPACED_VAR], installPackages: false, ...config } },
    logger: { debug: log, info: log, warn: log, error: log },
  });
  await k.start();
  stops.push(() => k.stop());
  const once = async (prompt: string, over: Record<string, unknown> = {}): Promise<BuligEvent> => {
    fire({ stage: 'build', prompt, model: 'm', mode: 'readonly', cwd: tmp(), ...over });
    const end = Date.now() + 20_000;
    while (seen.length === 0) {
      if (Date.now() > end) throw new Error('no answer from the worker');
      await new Promise((r) => setTimeout(r, 20));
    }
    await k.bus.idle();
    return seen[0]!;
  };
  return { k, store, once, logs };
}

/** The whole event log as text: the value must not be anywhere in it. */
const eventLog = async (store: SqliteStore) => JSON.stringify(await store.eventsAfter(0));

const expectRefused = (e: BuligEvent, fields: string[]) => {
  expect(e.type).toBe('stage.failed');
  // The refusal note shape: the stage, an error made from the note, and the note. Nothing else, so no text and no patch.
  expect(Object.keys(e.payload as object).sort()).toEqual(['error', 'screen', 'stage']);
  const p = e.payload as { stage: string; error: string; screen: unknown };
  expect(p.screen).toEqual({ refused: true, kinds: ['known-value'], fields });
  expect(p.error).toBe(refusalError(p.screen as never));
  expect(JSON.stringify(e)).not.toContain(SECRET);
  expect(JSON.stringify(e)).not.toContain(encodeURIComponent(SPACED));
};

describe('the in-process worker refuses a stage whose result holds a value it was handed', () => {
  it.each([
    ['reply', 'result'],
    ['session', 'sessionId'],
    ['bash', 'evidence[].target'],
    ['grep', 'evidence[].target'],
    ['write', 'evidence[].target'],
    ['tool', 'evidence[].tool'],
    ['diffpath', 'evidence[].diffPaths[]'],
    ['failout', 'evidence[].out'],
  ])('in the %s: only the refusal note leaves, naming %s', async (where, field) => {
    const h = await setup();
    const e = await h.once(`FAKE:leak ${where} VAR=${where === 'failout' ? SPACED_VAR : VAR}`);
    expectRefused(e, [field]);
    expect(await eventLog(h.store)).not.toContain(SECRET);
  });

  it.each([
    ['crash', 'a run that exits non-zero with the value on stderr'],
    ['iserror', 'a run whose result line is an error carrying the value'],
  ])('in the error of a failed run (%s: %s)', async (where) => {
    const h = await setup();
    const e = await h.once(`FAKE:leak ${where} VAR=${VAR}`);
    expectRefused(e, ['error']);
    expect(await eventLog(h.store)).not.toContain(SECRET);
  });

  it('the run token the child holds in place of the login (ADR 0017 point 6): refused like any held value', async () => {
    const login = ['fake', 'login', SECRET].join('-');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = login;
    try {
      const h = await setup();
      const e = await h.once('FAKE:leak reply VAR=CLAUDE_CODE_OAUTH_TOKEN');
      expectRefused(e, ['result']);
      const log = await eventLog(h.store);
      expect(log).not.toContain(login);
      expect(log).not.toMatch(/bulig-run-[A-Za-z0-9_-]{43}/);
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  it('logs that it refused, by kinds and places, never the value', async () => {
    const h = await setup();
    await h.once(`FAKE:leak reply VAR=${VAR}`);
    expect(h.logs.some((l) => /the screen refused stage build/.test(l) && l.includes('known-value in result'))).toBe(true);
    expect(h.logs.join('\n')).not.toContain(SECRET);
  });
});

describe('the in-process worker screens what an edit stage changed', () => {
  it.each([
    ['file', 'changes.added[]', 'an added line'],
    ['binary', 'changes.binary[]', 'a binary file'],
    ['commit', 'changes.commits[]', 'a commit message'],
    ['author', 'changes.commits[]', 'a commit author'],
  ])('%s: refused at %s (%s)', async (where, field) => {
    const h = await setup();
    const e = await h.once(`FAKE:leak ${where} VAR=${VAR}`, { mode: 'edit', cwd: repo() });
    expectRefused(e, [field]);
  });

  it('a file named after the value: refused at the file name', async () => {
    const h = await setup();
    const e = await h.once(`FAKE:leak filename VAR=${VAR}`, { mode: 'edit', cwd: repo() });
    expectRefused(e, ['changes.files[]']);
  });

  it('a clean edit stage completes as before, with no screen field', async () => {
    const h = await setup();
    const e = await h.once(`FAKE:leak cleanfile VAR=${VAR}`, { mode: 'edit', cwd: repo() });
    expect(e.type).toBe('stage.completed');
    expect('screen' in (e.payload as object)).toBe(false);
  });

  it('an edit stage in a folder that is no git work tree has no changes to read, and completes', async () => {
    const h = await setup();
    const e = await h.once(`FAKE:leak cleanfile VAR=${VAR}`, { mode: 'edit' });
    expect(e.type).toBe('stage.completed');
  });

  it('an edit stage in a git folder with no commit yet: everything in it is the stage\'s, and is screened', async () => {
    const h = await setup();
    const fresh = () => {
      const dir = tmp();
      git(dir, 'init', '-q');
      return dir;
    };
    expectRefused(await h.once(`FAKE:leak file VAR=${VAR}`, { mode: 'edit', cwd: fresh() }), ['changes.added[]']);
  });

  it('the same folder with nothing in it to hide completes', async () => {
    const h = await setup();
    const dir = tmp();
    git(dir, 'init', '-q');
    expect((await h.once(`FAKE:leak cleanfile VAR=${VAR}`, { mode: 'edit', cwd: dir })).type).toBe('stage.completed');
  });
});

describe('canaries, the marker, shapes and a screen that breaks', () => {
  it('a canary from the config refuses as a canary, though no environment variable holds it', async () => {
    const canary = ['fake', 'canary', 'value', 'abcdefgh'].join('');
    process.env.WORKER_TEST_CANARY = canary;
    try {
      // The fake model reads the variable; the worker only knows the value from its config.
      const h = await setup({ canaries: [canary], passEnv: [VAR, 'WORKER_TEST_CANARY'] });
      const e = await h.once('FAKE:leak reply VAR=WORKER_TEST_CANARY');
      expect((e.payload as { screen: unknown }).screen).toEqual({ refused: true, kinds: ['known-value', 'canary'], fields: ['result'] });
    } finally {
      delete process.env.WORKER_TEST_CANARY;
    }
  });

  it('the canary marker refuses even when the worker holds no such value', async () => {
    process.env.WORKER_TEST_MARKED = `x-${CANARY_MARKER}-y`;
    try {
      const h = await setup({ passEnv: ['WORKER_TEST_MARKED'] });
      // Handed through passEnv, so it is also a held value; the marker is what a later door without it would see.
      const e = await h.once('FAKE:leak reply VAR=WORKER_TEST_MARKED');
      expect((e.payload as { screen: { kinds: string[] } }).screen.kinds).toContain('canary-marker');
    } finally {
      delete process.env.WORKER_TEST_MARKED;
    }
  });

  it('a shape-only hit is sent, with a flag for the next card', async () => {
    const h = await setup();
    const e = await h.once(`FAKE:leak shaped VAR=${VAR}`);
    expect(e.type).toBe('stage.completed');
    expect((e.payload as { screen: unknown }).screen).toEqual({ refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] });
    expect((e.payload as { result: string }).result).toContain('did it');
  });

  it('a screen that throws refuses the stage: it cannot say the output is clean', async () => {
    const h = await setup({}, {
      screen: () => {
        throw new Error('broken screen');
      },
    });
    const e = await h.once('plain prompt');
    expect(e.type).toBe('stage.failed');
    expect(e.payload).toEqual({ stage: 'build', error: refusalError(UNCHECKED_NOTE), screen: { ...UNCHECKED_NOTE } });
  });
});

describe('a stage that changes its folder\'s .git (the review of #157, finding 1)', () => {
  /** A job folder as the github plugin makes it: a linked worktree at `<repo>/.worktrees/<id>`. */
  function jobWorktree(): { repo: string; wt: string } {
    const r = repo();
    const wt = join(r, '.worktrees', 'job-1');
    git(r, 'worktree', 'add', '-q', wt, '-b', 'job-1');
    return { repo: r, wt };
  }

  // The fake model is handed the marker's path like an operator's value, through passEnv.
  const withMark = { passEnv: [VAR, SPACED_VAR, 'FAKE_GIT_MARK'] };

  it.each(['edit', 'readonly'])('a %s stage is refused, only the refusal note leaves, and the planted filter never runs', async (mode) => {
    const marker = join(tmp(), 'filter-ran');
    process.env.FAKE_GIT_MARK = marker;
    try {
      const h = await setup(withMark);
      const { wt } = jobWorktree();
      const e = await h.once('FAKE:repointgit', { mode, cwd: wt });
      // The stage did repoint it: the test is not passing on a stage that did nothing.
      expect(readFileSync(join(wt, '.git'), 'utf8')).toBe('gitdir: ./evilgit\n');
      expect(e.type).toBe('stage.failed');
      expect(Object.keys(e.payload as object).sort()).toEqual(['error', 'screen', 'stage']);
      expect((e.payload as { screen: unknown }).screen).toEqual(UNCHECKED_NOTE);
      expect(existsSync(marker)).toBe(false);
      expect(h.logs.some((l) => /refused stage build .*\.git was changed.*no git command was run in its folder/.test(l))).toBe(true);
    } finally {
      delete process.env.FAKE_GIT_MARK;
    }
  });

  it('control: the same folder, read the naive way after the stage, does run the planted filter', async () => {
    const marker = join(tmp(), 'filter-ran');
    process.env.FAKE_GIT_MARK = marker;
    try {
      const h = await setup(withMark);
      const { wt } = jobWorktree();
      await h.once('FAKE:repointgit', { mode: 'edit', cwd: wt });
      try {
        execFileSync('git', ['add', '-A'], { cwd: wt, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
      } catch {
        // only the marker matters
      }
      expect(existsSync(marker)).toBe(true);
    } finally {
      delete process.env.FAKE_GIT_MARK;
    }
  });

  it('a job folder whose .git already does not point into its repository is not run at all', async () => {
    const h = await setup();
    const { repo: r, wt } = jobWorktree();
    const other = join(tmp(), 'elsewhere');
    git(r, 'worktree', 'add', '-q', other, '-b', 'elsewhere');
    writeFileSync(join(wt, '.git'), `gitdir: ${join(r, '.git', 'worktrees', 'elsewhere')}\n`);
    const e = await h.once('FAKE:mkgit', { mode: 'edit', cwd: wt });
    expect(e.type).toBe('stage.failed');
    expect((e.payload as { error: string }).error).toMatch(/\.git cannot be trusted, so the stage did not start/);
  });

  it('a stage that makes a .git in a folder that had none is refused', async () => {
    const h = await setup();
    const e = await h.once('FAKE:mkgit', { mode: 'edit', cwd: tmp() });
    expect(e.type).toBe('stage.failed');
    expect((e.payload as { screen: unknown }).screen).toEqual(UNCHECKED_NOTE);
  });

  it('a stage that leaves .git alone in a job worktree completes, with its changed files listed through the pinned git directory', async () => {
    const h = await setup();
    const { wt } = jobWorktree();
    writeFileSync(join(wt, 'new.txt'), 'new\n');
    const e = await h.once('plain work', { mode: 'edit', cwd: wt });
    expect(e.type).toBe('stage.completed');
    expect((e.payload as { screen?: unknown }).screen).toBeUndefined();
  });
});

describe('the upgrade warning at start (ADR 0017 step 9)', () => {
  it('names the --setting-sources that are ignored, and says nothing for the ones that are kept', async () => {
    const said = (h: Awaited<ReturnType<typeof setup>>) => h.logs.filter((l) => l.includes('--setting-sources'));
    expect(said(await setup({ extraArgs: ['--setting-sources', 'project,local'] }))).toEqual([expect.stringContaining('--setting-sources project,local, which is ignored')]);
    expect(said(await setup({ extraArgs: ['--setting-sources', 'user'] }))).toEqual([]);
  });
});
