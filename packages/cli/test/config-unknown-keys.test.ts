import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createCliChannel } from '@bulig/channel-cli';
import { SqliteStore } from '@bulig/core';
import { loadConfig } from '../src/config.ts';
import { runCli, type Io } from '../src/index.ts';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const FAKE_CLAUDE = file('./fixtures/fake-claude-dev.mjs');
const FAKE_GH = file('../../../plugins/github/test/fixtures/fake-gh.mjs');

const dirs: string[] = [];
beforeAll(() => {
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_GH, 0o755);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.FAKE_GH_STATE;
});

function folders() {
  const root = mkdtempSync(join(tmpdir(), 'bulig-unknown-'));
  dirs.push(root);
  const cwd = join(root, 'work');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  return { root, cwd, home, path: join(cwd, 'bulig.config.json') };
}

/** Load a config file holding `text`, and hand back what was warned about, the config, and the error when it is refused. */
function load(text: string) {
  const f = folders();
  writeFileSync(f.path, text);
  const warnings: string[] = [];
  let config: ReturnType<typeof loadConfig>['config'] | undefined;
  let error = '';
  try {
    config = loadConfig(f.cwd, f.home, {}, (m) => warnings.push(m)).config;
  } catch (err) {
    error = (err as Error).message;
  }
  return { ...f, warnings, config, error };
}

describe('loadConfig and unknown top-level keys', () => {
  it('names a typo of pluginConfig and the file, and still loads the config, without the lost settings', () => {
    const r = load('{"pluginconfig":{"github":{"ghBin":"a-private-value"}}}');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(`${r.path} has an unknown top-level key, which is ignored: "pluginconfig".`);
    expect(r.warnings[0]).toContain('pluginConfig');
    expect(r.warnings[0]).not.toContain('a-private-value');
    expect(r.config?.pluginConfig).toEqual({});
  });

  it('names every unknown key in one warning, and uses the known key beside its typo', () => {
    const r = load('{"pluginconfig":{},"pluginConfig":{"github":{"ghBin":"gh"}},"$schema":"x","_comment":"y"}');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('"pluginconfig", "$schema", "_comment"');
    expect(r.config?.pluginConfig).toEqual({ github: { ghBin: 'gh' } });
  });

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty', ''])('counts a key named %j as unknown', (key) => {
    const r = load(`{${JSON.stringify(key)}:{}}`);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(`ignored: ${JSON.stringify(key)}.`);
    expect(r.config).toBeDefined();
  });

  it('prints a key with control, format or line-separator characters escaped, on one line', () => {
    const r = load(JSON.stringify({ 'a\nb\u001b[2J\u009b1m\u007f\u202e\u2028\u{e0041}': 1 }));
    expect(r.warnings[0]).toContain('"a\\nb\\u001b[2J\\u009b1m\\u007f\\u202e\\u2028\\udb40\\udc41"');
    expect(r.warnings[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it.each(['bulig.config.example.json', 'deploy/bulig.config.vps.json'])('the shipped %s gives no warning', (name) => {
    const r = load(readFileSync(file(`../../../${name}`), 'utf8'));
    expect(r.error).toBe('');
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['an empty config', {}],
    [
      'every known key',
      { store: { kind: 'sqlite' }, dbPath: '/x.sqlite', enabled: [], grants: {}, pluginConfig: {}, eventCapabilities: {}, packs: {}, lease: { ttlMs: 30_000, heartbeatMs: 10_000 } },
    ],
    ['an unknown key inside pluginConfig', { pluginConfig: { githbu: { nope: 1 } } }],
  ])('%s gives no warning', (_name, config) => {
    const r = load(JSON.stringify(config));
    expect(r.error).toBe('');
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['a typo of packs, whose pack is then unknown', { pakcs: { 'my-pack': '/p' }, enabled: ['my-pack'] }, '"pakcs"', /does not ship.*my-pack/],
    ['a typo beside a bad value', { pluginconfig: {}, dbPath: 3 }, '"pluginconfig"', /^Bad config .*dbPath/],
  ])('%s is warned about and the config is refused as before', (_name, config, key, error) => {
    const r = load(JSON.stringify(config));
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(key);
    expect(r.error).toMatch(error);
  });

  it.each([
    ['{"pluginconfig":', /^Could not read/],
    ['["pluginconfig"]', /^Bad config/],
    ['null', /^Bad config/],
    ['"pluginconfig"', /^Bad config/],
  ])('%s is refused as before, with no warning', (text, error) => {
    const r = load(text);
    expect(r.error).toMatch(error);
    expect(r.warnings).toEqual([]);
  });

  it('names the file the config came from: the credential, $BULIG_CONFIG or the home folder', () => {
    const f = folders();
    const creds = join(f.root, 'creds');
    mkdirSync(creds);
    mkdirSync(join(f.home, '.bulig'));
    const paths = { credential: join(creds, 'config'), explicit: join(f.root, 'mine.json'), home: join(f.home, '.bulig', 'config.json') };
    for (const p of Object.values(paths)) writeFileSync(p, '{"typo":1}', { mode: 0o600 });
    const warned = (env: Record<string, string>) => {
      const warnings: string[] = [];
      loadConfig(f.cwd, f.home, env, (m) => warnings.push(m));
      return warnings.join('\n');
    };
    expect(warned({ CREDENTIALS_DIRECTORY: creds, BULIG_CONFIG: paths.explicit })).toContain(`${paths.credential} has`);
    expect(warned({ BULIG_CONFIG: paths.explicit })).toContain(`${paths.explicit} has`);
    expect(warned({})).toContain(`${paths.home} has`);
  });
});

/** A folder with a config that has a typo, and a way to run commands in it that keeps what was printed, in order. */
function world(config: Record<string, unknown> = {}) {
  const f = folders();
  const dbPath = join(f.root, 'db', 'bulig.sqlite');
  writeFileSync(
    f.path,
    JSON.stringify({
      pluginconfig: { github: { ghBin: 'a-private-value' } },
      dbPath,
      grants: {
        'channel-cli': ['channel.send:terminal', 'approval.grant'],
        'pipeline-dev': ['merge.request', 'jobs.write'],
        'worker-claude-code': ['claude.run', 'fs.worktree'],
        github: ['git.push', 'gh.pr'],
      },
      ...config,
    }),
  );
  const lines: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => void (out.push(l), lines.push(l)), err: (l) => void (err.push(l), lines.push(l)), cwd: f.cwd, home: f.home, pollMs: 15 };
  const run = async (...argv: string[]) => {
    for (const l of [lines, out, err]) l.length = 0;
    const code = await runCli(argv, io);
    return { code, out: out.join('\n'), err: [...err], lines: [...lines] };
  };
  return { ...f, dbPath, io, run, warning: expect.stringMatching(/^warn: .*bulig\.config\.json has an unknown top-level key, which is ignored: "pluginconfig"\./) };
}

describe('the commands that start a kernel or a worker warn once', () => {
  it('run, approve, deny and resume warn once; status, history and resend do not', async () => {
    const w = world({ pluginConfig: { 'worker-claude-code': { claudeBin: FAKE_CLAUDE }, github: { ghBin: FAKE_GH, allowNoChecks: true } } });
    const origin = join(w.root, 'origin.git');
    const repo = join(w.root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '--bare', '-b', 'main', origin);
    git('init', '-b', 'main');
    git('config', 'user.name', 'T');
    git('config', 'user.email', 't@example.com');
    git('remote', 'add', 'origin', origin);
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    git('add', '-A');
    git('commit', '-m', 'init');
    git('push', '-u', 'origin', 'main');
    writeFileSync(join(w.root, 'gh-state.json'), JSON.stringify({ checks: [{ name: 'ci', bucket: 'pass' }] }));
    process.env.FAKE_GH_STATE = join(w.root, 'gh-state.json');

    const run = await w.run('run', '--repo', repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    expect(run).toMatchObject({ code: 0, err: [w.warning] });
    const id = /started job (\S+)/.exec(run.out)![1]!;
    const stageOf = (out: string, kind: string) => new RegExp(`bulig approve \\S+ ${kind} (\\S+)`).exec(out)![1]!;

    const approve = await w.run('approve', id, 'plan', stageOf(run.out, 'plan'));
    expect(approve).toMatchObject({ code: 0, err: [w.warning] });

    const resume = await w.run('resume', id);
    expect(resume).toMatchObject({ code: 2, err: [w.warning, expect.stringContaining('only running jobs resume')] });
    expect(await w.run('status', id)).toMatchObject({ code: 0, err: [] });
    expect(await w.run('history', id)).toMatchObject({ code: 0, err: [] });
    expect((await w.run('resend', id)).err).toEqual([expect.stringContaining('needs a running serve')]);

    const deny = await w.run('deny', id, stageOf(approve.out, 'merge'));
    expect(deny).toMatchObject({ code: 0, err: [w.warning] });
    expect(deny.out).toContain('is cancelled');
  }, 60_000);

  it('serve warns before it says it is serving, keeps running, and warns again after a restart', async () => {
    const w = world({ enabled: ['channel-cli'], grants: { 'channel-cli': ['channel.send:terminal'] } });
    for (let start = 0; start < 2; start++) {
      w.io.servePlugins = [createCliChannel({ write: () => {} }).plugin];
      w.io.onStop = (stop) => (setTimeout(stop, 20), () => {});
      const r = await w.run('serve');
      expect(r.code).toBe(0);
      expect(r.lines).toEqual([w.warning, expect.stringContaining('serving with channel-cli'), expect.stringContaining('stopping')]);
    }
  });

  it('a start that is refused because of the typo prints the warning first', async () => {
    const w = world({ enabled: ['channel-cli', 'my-pack'] });
    expect(await w.run('serve')).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('my-pack')] });
  });

  it('worker warns once and starts, and says nothing with no config file', async () => {
    const w = world();
    w.io.env = { TOK: 'a-token-long-enough-0123' };
    w.io.onStop = (stop) => (setTimeout(stop, 20), () => {});
    // A port nothing listens on: the worker asks, gets no answer, and is stopped. It may log that, so only the warnings are counted.
    const argv = ['worker', '--kernel', 'http://127.0.0.1:1', '--id', 'mac', '--token-env', 'TOK', '--repo', '/srv/repo=/clone'];
    const r = await w.run(...argv);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toEqual(w.warning);
    expect(r.err.filter((l) => l.includes('unknown top-level'))).toHaveLength(1);
    expect(r.out).toContain('is asking');
    rmSync(w.path);
    const none = await w.run(...argv);
    expect(none.code).toBe(0);
    expect(none.err.join('\n')).not.toContain('warn:');
  });

  it('gates enforce --force warns once and keeps the unknown key in the file; the read commands stay quiet', async () => {
    const w = world();
    mkdirSync(join(w.root, 'db'));
    await new SqliteStore(w.dbPath).close();
    expect(await w.run('gates', 'status')).toMatchObject({ code: 0, err: [] });
    const score = await w.run('scorecard', '--json');
    expect(score).toMatchObject({ code: 0, err: [] });
    expect(() => JSON.parse(score.out)).not.toThrow();

    expect(await w.run('gates', 'enforce', '--force')).toMatchObject({ code: 0, err: [w.warning] });
    const after = JSON.parse(readFileSync(w.path, 'utf8'));
    expect(after.pluginconfig).toEqual({ github: { ghBin: 'a-private-value' } });
    expect(after.pluginConfig['gate-evidence'].mode).toBe('enforce');
  });
});
