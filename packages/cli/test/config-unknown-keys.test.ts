import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createCliChannel } from '@bulig/channel-cli';
import { SqliteStore } from '@bulig/core';
import { startControlSocket, stopControlSocket } from '../../../plugins/channel-telegram/src/control.ts';
import { EXPERIMENTS } from '../../../plugins/pipeline-dev/src/experiments.ts';
import { templateOf } from '../../../plugins/pipeline-dev/src/prompts.ts';
import { noUnixSockets, socketDir } from '../../core/test/unix-sockets.ts';
import { defaultDbPath, loadConfig } from '../src/config.ts';
import { acquireLock, runCli, type Io } from '../src/index.ts';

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
  it('run, approve, deny and resume warn once, and so do status, history and resend between them', async () => {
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
    expect(await w.run('status', id)).toMatchObject({ code: 0, err: [w.warning] });
    expect(await w.run('history', id)).toMatchObject({ code: 0, err: [w.warning] });
    expect(await w.run('resend', id)).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('needs a running serve')] });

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

  it('gates enforce warns once whether it is refused, switches or finds nothing to change, and keeps the unknown key in the file', async () => {
    const w = world();
    await seed(w.dbPath);
    const before = readFileSync(w.path, 'utf8');
    expect(await w.run('gates', 'enforce')).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('not switching to enforce')] });

    const release = acquireLock(w.dbPath);
    const held = await w.run('gates', 'enforce', '--force');
    release();
    expect(held).toMatchObject({ code: 2, err: [w.warning, expect.stringContaining('only one kernel may do that at a time')] });
    expect(readFileSync(w.path, 'utf8')).toBe(before);

    expect(await w.run('gates', 'enforce', '--force')).toMatchObject({ code: 0, err: [w.warning] });
    const after = JSON.parse(readFileSync(w.path, 'utf8'));
    expect(after.pluginconfig).toEqual({ github: { ghBin: 'a-private-value' } });
    expect(after.pluginConfig['gate-evidence'].mode).toBe('enforce');

    expect(await w.run('gates', 'enforce')).toMatchObject({ code: 0, err: [w.warning], out: expect.stringContaining('Nothing changed') });
  });

  it('gates mark-false and gates soak start --restart warn once', async () => {
    const w = world();
    const { warningId } = await seed(w.dbPath);
    expect(await w.run('gates', 'mark-false', warningId, '--reason', 'a quote')).toMatchObject({ code: 0, err: [w.warning] });
    expect(await w.run('gates', 'soak', 'start', '--restart')).toMatchObject({ code: 0, err: [w.warning] });
  });
});

/** A record with one job that waits for its plan approval, a running soak and one gate warning. */
async function seed(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new SqliteStore(dbPath);
  try {
    const job = await store.createJob({ repo: '/srv/repo', title: 'A seeded job' });
    await store.appendEvent({ type: 'gates.soak.started', source: 'cli', payload: {} });
    const warning = await store.appendEvent({ type: 'stage.checked', source: 'gate-evidence', jobId: job.id, payload: { stage: 'plan', checked: true, unverified: ['ran npm test'] } });
    await store.startStage(job.id, 'approve-plan');
    await store.setJobStatus(job.id, 'awaiting_approval');
    return { id: job.id, warningId: warning.id };
  } finally {
    await store.close();
  }
}

describe('the commands that only read warn once, on stderr only', () => {
  const shipped = EXPERIMENTS.dir;
  beforeAll(() => {
    EXPERIMENTS.dir = mkdtempSync(join(tmpdir(), 'bulig-unknown-exp-'));
    mkdirSync(join(EXPERIMENTS.dir, 'try'));
    writeFileSync(join(EXPERIMENTS.dir, 'try', 'experiment.json'), JSON.stringify({ stage: 'plan', jobsPerArm: 3, why: 'x' }));
    writeFileSync(join(EXPERIMENTS.dir, 'try', 'prompt.md'), `${templateOf('plan')}\nOther wording.`);
  });
  afterAll(() => {
    rmSync(EXPERIMENTS.dir, { recursive: true, force: true });
    EXPERIMENTS.dir = shipped;
  });

  /** Every read command that prints a result, with the exit code it has on the seeded record. */
  const reads = (id: string): Array<{ argv: string[]; code: number }> => [
    { argv: ['status'], code: 0 },
    { argv: ['status', id], code: 0 },
    { argv: ['history', id], code: 0 },
    { argv: ['gates', 'status'], code: 0 },
    { argv: ['scorecard'], code: 0 },
    { argv: ['scorecard', '--md'], code: 0 },
    { argv: ['scorecard', '--json'], code: 0 },
    { argv: ['experiment', 'try'], code: 1 },
    { argv: ['experiment', 'try', '--json'], code: 1 },
  ];
  /** The clock `gates status` and `scorecard` read, held still so two runs print the same. */
  const still = (io: Io) => Object.assign(io, { now: () => new Date('2100-01-01T00:00:00.000Z') });
  const write = (path: string, config: unknown) => writeFileSync(path, typeof config === 'string' ? config : JSON.stringify(config));
  const named = (key: string) => expect.stringMatching(new RegExp(`^warn: .*unknown top-level key, which is ignored: "${key}"\\.`));

  it('each warns once, every time it is run, and prints the same on stdout as with a clean config', async () => {
    const w = world();
    still(w.io);
    const { id } = await seed(w.dbPath);
    const typo = readFileSync(w.path, 'utf8');
    for (const { argv, code } of reads(id)) {
      write(w.path, { dbPath: w.dbPath });
      const clean = await w.run(...argv);
      expect(clean, argv.join(' ')).toMatchObject({ code, err: [] });
      expect(clean.out).not.toBe('');
      write(w.path, typo);
      for (let time = 0; time < 2; time++) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code, out: clean.out, err: [w.warning] });
      if (argv.includes('--json')) expect(() => JSON.parse(clean.out)).not.toThrow();
    }
  });

  it('a misspelt dbPath is named before the default database is missed, and beside what the default database holds', async () => {
    const w = world();
    write(w.path, { dbpath: w.dbPath });
    const fallback = defaultDbPath(w.home);
    for (const { argv } of [...reads('abc'), { argv: ['resend', 'abc'] }]) {
      expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code: 2, out: '', lines: [named('dbpath'), expect.stringContaining(`no database at ${fallback}`)] });
    }
    const { id } = await seed(fallback);
    expect(await w.run('status')).toMatchObject({ code: 0, out: expect.stringContaining(id.slice(0, 8)), err: [named('dbpath')] });
  });

  it('a misspelt store is named, and SQLite is read', async () => {
    const w = world();
    const { id } = await seed(w.dbPath);
    write(w.path, { Store: { kind: 'postgres', urlEnv: 'NOT_SET' }, dbPath: w.dbPath });
    for (const { argv, code } of reads(id)) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code, err: [named('Store')] });
  });

  it('a store that cannot be reached is refused after the warning', async () => {
    const w = world({ store: { kind: 'postgres', urlEnv: 'NOT_SET' } });
    w.io.env = {};
    for (const { argv } of reads('abc')) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('NOT_SET')] });
  });

  it('two unknown keys make one line', async () => {
    const w = world();
    await seed(w.dbPath);
    write(w.path, { dbPath: w.dbPath, one: 1, two: 2 });
    expect((await w.run('status')).err).toEqual([expect.stringContaining('"one", "two"')]);
  });

  it('an unknown job id is an error after the one warning', async () => {
    const w = world();
    await seed(w.dbPath);
    for (const cmd of ['status', 'history', 'resend']) expect(await w.run(cmd, 'zzz'), cmd).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('no job starts with "zzz"')] });
  });

  it('a typo beside a bad value is named once, then the config is refused; broken JSON gives the error only', async () => {
    const w = world({ dbPath: 3 });
    const all = [...reads('abc'), { argv: ['resend', 'abc'] }, { argv: ['gates', 'enforce'] }];
    for (const { argv } of all) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code: 2, lines: [w.warning, expect.stringContaining('Bad config')] });
    write(w.path, '{"pluginconfig":');
    for (const { argv } of all) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code: 2, lines: [expect.stringContaining('Could not read')] });
  });

  it('with no config file the default database is read and nothing is said', async () => {
    const w = world();
    rmSync(w.path);
    const { id } = await seed(defaultDbPath(w.home));
    for (const { argv, code } of reads(id)) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code, err: [] });
  });

  it('a usage error stops before the config is read, so it does not warn', async () => {
    const w = world();
    for (const argv of [['history'], ['resend'], ['gates', 'status', 'x'], ['scorecard', '--md', '--json'], ['experiment']]) {
      expect((await w.run(...argv)).err, argv.join(' ')).toEqual([expect.not.stringContaining('unknown top-level')]);
    }
  });

  it('names the file the config came from: the credential, $BULIG_CONFIG or the home folder', async () => {
    const w = world();
    const { id } = await seed(w.dbPath);
    rmSync(w.path);
    const creds = join(w.root, 'creds');
    mkdirSync(creds);
    mkdirSync(join(w.home, '.bulig'));
    const sources: Array<[path: string, env: Record<string, string>]> = [
      [join(creds, 'config'), { CREDENTIALS_DIRECTORY: creds }],
      [join(w.root, 'mine.json'), { BULIG_CONFIG: join(w.root, 'mine.json') }],
      [join(w.home, '.bulig', 'config.json'), {}],
    ];
    for (const [path, env] of sources) {
      writeFileSync(path, JSON.stringify({ typo: 1, dbPath: w.dbPath }), { mode: 0o600 });
      w.io.env = env;
      for (const { argv, code } of reads(id)) expect(await w.run(...argv), argv.join(' ')).toMatchObject({ code, err: [expect.stringContaining(`${path} has an unknown`)] });
    }
  });

  it.skipIf(noUnixSockets)('resend answered by a running serve warns once and prints only the reply', async () => {
    const dir = socketDir('bgu-');
    dirs.push(dir);
    const path = join(dir, 'c.sock');
    const w = world({ pluginConfig: { 'channel-telegram': { controlSocket: path } } });
    const { id } = await seed(w.dbPath);
    const server = await startControlSocket(path, async () => ({ ok: true, message: 'sent again' }), () => {});
    try {
      expect(await w.run('resend', id)).toMatchObject({ code: 0, out: 'bulig: sent again', err: [w.warning] });
    } finally {
      await stopControlSocket(server, path);
    }
  });
});
