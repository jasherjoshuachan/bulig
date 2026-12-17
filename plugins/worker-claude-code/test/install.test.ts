import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createKernel } from '@bulig/core';
import { definePlugin, type BuligEvent, type Plugin } from '@bulig/plugin-sdk';
import { DEFAULT_INSTALL_TIMEOUT_MS, NPM_CACHE_PREFIX, NPM_CI_ARGS, createWorker, installEnv, installPackages, lockfileHosts, type InstallCommand, type InstallResult, type InstallRunner } from '../src/index.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const dirs: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'bulig-install-')));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeAll(() => chmodSync(FAKE, 0o755));

const waitFor = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 15));
  }
};

const LOCK = (resolved: string[] = ['https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz']) =>
  JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'x' }, ...Object.fromEntries(resolved.map((r, i) => [`node_modules/p${i}`, { version: '1.0.0', resolved: r }])) } });

/** A stage folder with a package.json and, unless told otherwise, a package-lock.json. */
function folder(opts: { lock?: string | null } = {}): string {
  const dir = tmp();
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { 'left-pad': '1.3.0' } }));
  if (opts.lock !== null) writeFileSync(join(dir, 'package-lock.json'), opts.lock ?? LOCK());
  return dir;
}

const past = (path: string, secondsAgo: number) => {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, t, t);
};

/** A runner that records every call and pretends to install. */
function fakeRunner(result: InstallResult | (() => Promise<InstallResult>) = { ok: true }) {
  const calls: { cmd: InstallCommand; claudeStarted: boolean; cacheExisted: boolean }[] = [];
  const runner: InstallRunner = async (cmd) => {
    calls.push({ cmd, claudeStarted: process.env.FAKE_CLAUDE_LOG ? existsSync(process.env.FAKE_CLAUDE_LOG) : false, cacheExisted: existsSync(cmd.env.npm_config_cache!) });
    if (typeof result === 'function') return result();
    if (result.ok) mkdirSync(join(cmd.cwd, 'node_modules'), { recursive: true });
    return result;
  };
  return { runner, calls };
}

function driver() {
  const seen: BuligEvent[] = [];
  let fire: (payload: unknown, jobId?: string) => void = () => {};
  const plugin: Plugin = definePlugin({
    manifest: { name: 'driver', version: '0.1.0', sdk: '1', description: 'test driver', subscribes: ['stage.completed', 'stage.failed'], emits: ['stage.requested'] },
    register(ctx) {
      ctx.on('stage.completed', (e) => void seen.push(e));
      ctx.on('stage.failed', (e) => void seen.push(e));
      fire = (payload, jobId = 'job-1') => ctx.emit('stage.requested', payload, jobId);
    },
  });
  return { plugin, seen, fire: (p: unknown) => fire(p) };
}

/** The whole worker plugin with an injected install runner and a logger that keeps what it is told. */
async function setup(runner: InstallRunner, config: Record<string, unknown> = {}) {
  const d = driver();
  const logged: { level: string; line: string }[] = [];
  const log = (level: string) => (line: string) => void logged.push({ level, line });
  const k = createKernel({
    dbPath: join(tmp(), 'db.sqlite'),
    plugins: [createWorker({ installRunner: runner }), d.plugin],
    enabled: ['worker-claude-code', 'driver'],
    grants: { 'worker-claude-code': ['claude.run', 'fs.worktree'] },
    pluginConfig: { 'worker-claude-code': { claudeBin: FAKE, passEnv: ['FAKE_CLAUDE_LOG'], ...config } },
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
  });
  await k.start();
  return { ...d, k, logged };
}

const req = (cwd: string) => ({ stage: 'build', prompt: 'build it', model: 'sonnet', mode: 'edit', cwd });

describe('packages are installed before a stage (ADR 0013)', () => {
  it('runs npm ci with no scripts in the stage folder, before Claude starts, then runs the stage', async () => {
    const claudeLog = join(tmp(), 'claude.log');
    process.env.FAKE_CLAUDE_LOG = claudeLog;
    try {
      const cwd = folder();
      const { runner, calls } = fakeRunner();
      const { fire, seen, logged } = await setup(runner);
      fire(req(cwd));
      await waitFor(() => seen.length > 0);
      expect(seen[0]!.type).toBe('stage.completed');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.cmd).toMatchObject({ bin: 'npm', args: ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd, timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS });
      expect(NPM_CI_ARGS).toContain('--ignore-scripts');
      expect(calls[0]!.claudeStarted).toBe(false); // Claude had not started when npm ran
      expect(existsSync(claudeLog)).toBe(true); // and it did start after
      expect(logged.some((l) => l.level === 'info' && l.line.includes('installed packages'))).toBe(true);
    } finally {
      delete process.env.FAKE_CLAUDE_LOG;
    }
  });

  it("uses a cache of the run's own, made empty before and removed after, and never one the host names", async () => {
    const saved = process.env.npm_config_cache;
    process.env.npm_config_cache = '/somewhere/shared';
    try {
      const { runner, calls } = fakeRunner();
      const { fire, seen } = await setup(runner);
      fire(req(folder()));
      await waitFor(() => seen.length > 0);
      const cache = calls[0]!.cmd.env.npm_config_cache!;
      expect(cache.startsWith(join(realpathSync(tmpdir()), NPM_CACHE_PREFIX))).toBe(true);
      expect(calls[0]!.cacheExisted).toBe(true);
      expect(existsSync(cache)).toBe(false);
      expect(existsSync(join(cache, '..'))).toBe(false); // the whole run folder is gone, not just the cache inside it
    } finally {
      if (saved === undefined) delete process.env.npm_config_cache;
      else process.env.npm_config_cache = saved;
    }
  });

  it('is skipped when node_modules is newer than the lockfile', async () => {
    const cwd = folder();
    mkdirSync(join(cwd, 'node_modules'));
    past(join(cwd, 'package-lock.json'), 60);
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner);
    fire(req(cwd));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(calls).toHaveLength(0);
  });

  it('runs again when node_modules is older than the lockfile', async () => {
    const cwd = folder();
    mkdirSync(join(cwd, 'node_modules'));
    past(join(cwd, 'node_modules'), 60);
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner);
    fire(req(cwd));
    await waitFor(() => seen.length > 0);
    expect(calls).toHaveLength(1);
  });

  it('is not run twice for one folder: the second stage finds what the first installed', async () => {
    const cwd = folder();
    past(join(cwd, 'package-lock.json'), 60);
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner);
    fire(req(cwd));
    await waitFor(() => seen.length === 1);
    fire({ ...req(cwd), stage: 'test' });
    await waitFor(() => seen.length === 2);
    expect(calls).toHaveLength(1);
  });

  it('is skipped, and said, when there is a package.json and no lockfile', async () => {
    const cwd = folder({ lock: null });
    const { runner, calls } = fakeRunner();
    const { fire, seen, logged } = await setup(runner);
    fire(req(cwd));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(calls).toHaveLength(0);
    expect(logged.some((l) => l.line.includes('no package-lock.json'))).toBe(true);
  });

  it('is skipped when the folder has no package.json at all', async () => {
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner);
    fire(req(tmp()));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(calls).toHaveLength(0);
  });

  it('a failed install is a warning and the stage runs anyway', async () => {
    const { runner, calls } = fakeRunner({ ok: false, error: 'npm exited with code 1: ENOTFOUND' });
    const { fire, seen, logged } = await setup(runner);
    fire(req(folder()));
    await waitFor(() => seen.length > 0);
    expect(calls).toHaveLength(1);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(logged.find((l) => l.level === 'warn')?.line).toMatch(/install failed.*stage runs anyway.*ENOTFOUND/);
  });

  it('a runner that throws is the same: a warning, and the stage runs', async () => {
    const { runner } = fakeRunner(async () => {
      throw new Error('spawn blew up');
    });
    const { fire, seen, logged } = await setup(runner);
    fire(req(folder()));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(logged.some((l) => l.level === 'warn' && l.line.includes('spawn blew up'))).toBe(true);
  });

  it('installPackages: false leaves it to the stage', async () => {
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner, { installPackages: false });
    fire(req(folder()));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(calls).toHaveLength(0);
  });

  it('installTimeoutMs reaches the runner', async () => {
    const { runner, calls } = fakeRunner();
    const { fire, seen } = await setup(runner, { installTimeoutMs: 1234 });
    fire(req(folder()));
    await waitFor(() => seen.length > 0);
    expect(calls[0]!.cmd.timeoutMs).toBe(1234);
  });

  it('a lockfile that names a host outside the stage network list is not installed, and that is a warning', async () => {
    const lock = LOCK(['https://registry.npmjs.org/a/-/a-1.tgz', 'https://evil.example/b.tgz', 'git+ssh://git@github.com/o/r.git#abc']);
    const { runner, calls } = fakeRunner();
    const { fire, seen, logged } = await setup(runner);
    fire(req(folder({ lock })));
    await waitFor(() => seen.length > 0);
    expect(seen[0]!.type).toBe('stage.completed');
    expect(calls).toHaveLength(0);
    const warn = logged.find((l) => l.level === 'warn')?.line ?? '';
    expect(warn).toContain('evil.example');
    expect(warn).toContain('github.com');
  });

  it('allowDomains lets the lockfile name a host the config trusts, and never a GitHub one', async () => {
    {
      const { runner, calls } = fakeRunner();
      const { fire, seen } = await setup(runner, { allowDomains: ['*.mirror.example'] });
      fire(req(folder({ lock: LOCK(['https://npm.mirror.example/a/-/a-1.tgz']) })));
      await waitFor(() => seen.length > 0);
      expect(calls).toHaveLength(1);
    }
    {
      const { runner, calls } = fakeRunner();
      const { fire, seen } = await setup(runner, { allowDomains: ['github.com'] });
      fire(req(folder({ lock: LOCK(['git+https://github.com/o/r.git#abc']) })));
      await waitFor(() => seen.length > 0);
      expect(calls).toHaveLength(0);
    }
  });

  it('in a git folder that does not ignore node_modules it is skipped (the folder would count as the change); when ignored it runs', async () => {
    const cwd = folder();
    execFileSync('git', ['init', '-q', cwd]);
    const a = fakeRunner();
    expect(await installPackages(cwd, { runner: a.runner })).toMatchObject({ status: 'skipped' });
    expect(a.calls).toHaveLength(0);
    writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n');
    expect(await installPackages(cwd, { runner: a.runner })).toEqual({ status: 'installed' });
    expect(a.calls).toHaveLength(1);
  });
});

describe('what npm is given', () => {
  it('only the basics: no Claude login, no tokens, no passEnv, and git and the GitHub CLI made inert', () => {
    const env = installEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', GH_TOKEN: 'g', NPM_TOKEN: 'n', FAKE_CLAUDE_LOG: 'x', LC_ALL: 'C' }, '/run');
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/h', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: '/run/gh' });
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'FAKE_CLAUDE_LOG']) expect(env).not.toHaveProperty(name);
  });

  it('keeps npm to its own cache, no user or global npmrc, the public registry and no scripts, whatever the host sets', () => {
    const env = installEnv({ PATH: '/bin', npm_config_registry: 'https://evil.example/', NPM_CONFIG_CACHE: '/shared' }, '/run');
    expect(env).toMatchObject({
      npm_config_cache: '/run/cache',
      npm_config_userconfig: '/run/npmrc',
      npm_config_globalconfig: '/run/npmrc',
      npm_config_registry: 'https://registry.npmjs.org/',
      npm_config_replace_registry_host: 'never',
      npm_config_ignore_scripts: 'true',
    });
    expect(env).not.toHaveProperty('NPM_CONFIG_CACHE');
  });
});

describe('lockfileHosts', () => {
  it('reads the host of every resolved value, in lockfile v1 and v3, and ignores paths', () => {
    expect(lockfileHosts(LOCK(['https://registry.npmjs.org/a.tgz', 'https://Registry.npmjs.org/b.tgz', 'file:../x', 'vendor/x.tgz']))).toEqual(['registry.npmjs.org']);
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1', resolved: 'https://other.example/a.tgz', dependencies: { b: { resolved: 'git+ssh://git@github.com/o/b.git#c' } } } } });
    expect(lockfileHosts(v1)).toEqual(['github.com', 'other.example']);
  });

  it('a host in an unreadable form is "?", which nothing allows; text that is not JSON gives undefined', () => {
    expect(lockfileHosts(LOCK(['git@github.com:o/r.git']))).toEqual(['?']);
    expect(lockfileHosts('not json')).toBeUndefined();
  });
});

describe('the default runner (a stand-in npm on PATH)', () => {
  /** A folder with a script named `npm` in it, and the PATH that finds it. */
  const fakeNpm = (body: string) => {
    const bin = tmp();
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    return { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME };
  };

  it('runs npm ci with --ignore-scripts in the folder, with no secret in its environment', async () => {
    const out = tmp();
    const env = fakeNpm(`echo "$@" > ${out}/args; pwd > ${out}/cwd; env > ${out}/env; mkdir node_modules`);
    const cwd = folder();
    const outcome = await installPackages(cwd, { env: { ...env, ANTHROPIC_API_KEY: 'secret', GH_TOKEN: 'secret' } });
    expect(outcome).toEqual({ status: 'installed' });
    expect(readFileSync(join(out, 'args'), 'utf8').trim()).toBe('ci --ignore-scripts --no-audit --no-fund');
    expect(readFileSync(join(out, 'cwd'), 'utf8').trim()).toBe(cwd);
    const seenEnv = readFileSync(join(out, 'env'), 'utf8');
    expect(seenEnv).not.toMatch(/secret|ANTHROPIC|GH_TOKEN/);
    expect(seenEnv).toContain('npm_config_ignore_scripts=true');
    const cache = /npm_config_cache=(.*)/.exec(seenEnv)![1]!;
    expect(existsSync(cache)).toBe(false); // removed with the run
  });

  it("a nonzero exit is a failure that carries npm's own words", async () => {
    const env = fakeNpm('echo "npm ERR! network ENOTFOUND" >&2; exit 1');
    const outcome = await installPackages(folder(), { env });
    expect(outcome).toMatchObject({ status: 'failed' });
    expect((outcome as { error: string }).error).toMatch(/exited with code 1.*ENOTFOUND/);
  });

  it('npm missing is a failure, not a crash', async () => {
    const outcome = await installPackages(folder(), { env: { PATH: tmp() } });
    expect(outcome).toMatchObject({ status: 'failed' });
  });

  it('an install that goes past the timeout is stopped, with whatever it started, and its folder is removed', async () => {
    const out = tmp();
    const env = fakeNpm(`env > ${out}/env; sleep 30 & echo $! > ${out}/child; wait`);
    const started = Date.now();
    const outcome = await installPackages(folder(), { env, timeoutMs: 400 });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(outcome).toMatchObject({ status: 'failed', error: expect.stringMatching(/timed out after/) });
    const child = Number(readFileSync(join(out, 'child'), 'utf8'));
    await new Promise((r) => setTimeout(r, 50));
    expect(() => process.kill(child, 0)).toThrow(); // the sleep it started is gone
    const cache = /npm_config_cache=(.*)/.exec(readFileSync(join(out, 'env'), 'utf8'))![1]!;
    expect(existsSync(cache)).toBe(false);
  }, 15000);
});
