import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '@bulig/core';
import github from '@bulig/github';
import pipeline from '@bulig/pipeline-dev';
import { definePlugin, type Plugin } from '@bulig/plugin-sdk';
import { createTelegramChannel } from '@bulig/channel-telegram';
import { FakeTelegram, until } from '../../../plugins/channel-telegram/test/fake-telegram.ts';
import { loadConfig, runCli, type Io } from '../src/index.ts';
import { checkPackFolder, loadPacks } from '../src/packs.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
const TOKEN_ENV = 'TEST_PACKS_TG_TOKEN';
const dirs: string[] = [];
const fakes: FakeTelegram[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env[TOKEN_ENV];
});

/** A temp folder outside the repo, by its real path. What is above it is not checked in these tests (Linux: /tmp is world-writable). */
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'bulig-packs-')));
  chmodSync(d, 0o755);
  dirs.push(d);
  return d;
};
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  writeFileSync(file, text);
  chmodSync(file, 0o644);
};
/** A small pack in TypeScript that only node with tsx can run: an enum, a type import, a file of its own. */
const SOURCE = (name: string) => `
import type { Plugin } from '@bulig/plugin-sdk';
import { hello } from './words.ts';
enum Way { Out = 'channel.post.requested' }
const plugin: Plugin = {
  manifest: { name: '${name}', version: '0.1.0', sdk: '1', description: 'a test pack', subscribes: ['job.created', 'cancel.requested'], emits: [Way.Out], needs: ['channel.post', 'jobs.write'] },
  register(ctx) {
    ctx.require('channel.post');
    ctx.on('job.created', async (e) => {
      const job = e.payload as { repo: string; title: string };
      if (job.repo !== ctx.config.repo) return;
      await ctx.jobs.setStatus(e.jobId!, 'running');
      ctx.emit(Way.Out, { text: hello(job.title) }, e.jobId);
    });
    ctx.on('cancel.requested', async (e) => void (await ctx.jobs.setStatus(e.jobId!, 'cancelled')));
  },
};
export default plugin;
`;
function makePack(root: string, name = 'ops-pack', source = SOURCE(name)): string {
  const dir = join(root, name);
  put(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.0', type: 'module' }));
  put(join(dir, 'src', 'index.ts'), source);
  put(join(dir, 'src', 'words.ts'), 'export const hello = (t: string): string => `Draft for: ${t}`;\n');
  return dir;
}

describe('the packs setting', () => {
  const load = (over: Record<string, unknown>) => {
    const root = temp();
    writeFileSync(join(root, 'bulig.config.json'), JSON.stringify({ enabled: ['channel-cli'], ...over }));
    return () => loadConfig(root, root, {}).config;
  };
  it('lets enabled name a pack, and says so when nothing ships or names it', () => {
    expect(load({ enabled: ['channel-cli', 'ops-pack'], packs: { 'ops-pack': '/opt/x' } })().packs).toEqual({ 'ops-pack': '/opt/x' });
    expect(load({ enabled: ['channel-cli', 'ops-pack'] })).toThrow(/does not ship, and "packs" does not name: ops-pack/);
  });
  it('refuses a path that is not absolute, a shipped name and a name that is no plugin name', () => {
    expect(load({ packs: { 'ops-pack': '../ops' } })).toThrow(/packs: the path of "ops-pack" must be absolute/);
    expect(load({ packs: { 'ops-pack': '~/ops' } })).toThrow(/must be absolute/);
    for (const shipped of ['github', 'memory', 'monitor']) expect(load({ packs: { [shipped]: '/opt/x' } })).toThrow(/ships with Bulig/);
    expect(load({ packs: { 'Ops Pack': '/opt/x' } })).toThrow(/is not a plugin name/);
  });
});

describe('the check of a pack folder', () => {
  const check = (root: string, path: string) => () => checkPackFolder('ops-pack', path, { trustParentsOf: root });

  it('passes a plain folder, a link inside it and a link into the running Bulig', () => {
    const root = temp();
    const dir = makePack(root);
    mkdirSync(join(dir, 'node_modules', '@bulig'), { recursive: true, mode: 0o755 });
    symlinkSync(join(REPO, 'packages', 'plugin-sdk'), join(dir, 'node_modules', '@bulig', 'plugin-sdk'));
    symlinkSync('../src/words.ts', join(dir, 'node_modules', 'words.ts'));
    expect(check(root, dir)()).toBe(dir);
  });

  it('refuses anything others can write: the folder, the entry, a file nobody imports, a dot folder, node_modules', () => {
    for (const [what, mode] of [['', 0o775], ['src', 0o757], ['src/index.ts', 0o664], ['notes.md', 0o646], ['.hidden', 0o777], ['node_modules/x/index.js', 0o666]] as const) {
      const root = temp();
      const dir = makePack(root);
      put(join(dir, 'notes.md'), 'x');
      mkdirSync(join(dir, '.hidden'));
      put(join(dir, 'node_modules', 'x', 'index.js'), '');
      expect(check(root, dir)()).toBe(dir);
      chmodSync(join(dir, what), mode);
      expect(check(root, dir), what).toThrow(new RegExp(`^pack "ops-pack": .*${what.replace(/[./]/g, '\\$&')} can be written by its group or by anyone`));
    }
  });

  it('refuses a parent others can write, sticky bit or not', () => {
    const root = temp();
    mkdirSync(join(root, 'open'));
    const dir = makePack(join(root, 'open'));
    for (const mode of [0o1777, 0o777, 0o775]) {
      chmodSync(join(root, 'open'), mode);
      expect(check(root, dir)).toThrow(`pack "ops-pack": ${join(root, 'open')} can be written`);
    }
  });

  it('follows a link in the path, and checks the folder the link stands in as well as where it leads', () => {
    const root = temp();
    const dir = makePack(root);
    mkdirSync(join(root, 'links'));
    symlinkSync(dir, join(root, 'links', 'pack'));
    expect(check(root, join(root, 'links', 'pack'))()).toBe(dir);
    chmodSync(join(root, 'links'), 0o777);
    expect(check(root, join(root, 'links', 'pack'))).toThrow(`${join(root, 'links')} can be written`);
    chmodSync(join(root, 'links'), 0o755);
    chmodSync(dir, 0o777);
    expect(check(root, join(root, 'links', 'pack'))).toThrow(`${dir} can be written`);
  });

  it('refuses a link out of the pack, one to a folder that starts with the same name, and one that reaches Bulig through an open folder', () => {
    const root = temp();
    const dir = makePack(root);
    put(join(root, 'ops-pack-evil', 'x.js'), '');
    const link = join(dir, 'src', 'x.js');
    for (const to of [join(root, 'ops-pack-evil', 'x.js'), '../../ops-pack-evil/x.js']) {
      symlinkSync(to, link);
      expect(check(root, dir)).toThrow(`${link} is a link out of the pack, to ${join(root, 'ops-pack-evil', 'x.js')}`);
      rmSync(link);
    }
    mkdirSync(join(root, 'open'));
    chmodSync(join(root, 'open'), 0o777);
    symlinkSync(join(REPO, 'packages', 'text'), join(root, 'open', 'text'));
    symlinkSync(join(root, 'open', 'text'), link);
    expect(check(root, dir)).toThrow(`${join(root, 'open')} can be written`);
    rmSync(link);
    symlinkSync('/nowhere/at/all', link);
    expect(check(root, dir)).toThrow('/nowhere does not exist');
  });

  it.skipIf(process.getuid?.() === 0)('refuses a file that belongs to another user, and accepts root', () => {
    // uid 0 owns /; a uid that is neither is faked by asking as someone else.
    const root = temp();
    const dir = makePack(root);
    const real = process.getuid!;
    process.getuid = () => 4_000_000;
    try {
      expect(check(root, dir)).toThrow(/belongs to another user/);
    } finally {
      process.getuid = real;
    }
  });

  it('steps over a pipe or a socket, which hold no code, but not one in the place of the entry', async () => {
    const root = temp();
    const dir = makePack(root);
    execFileSync('mkfifo', ['-m', '666', join(dir, 'pipe')]);
    expect(check(root, dir)()).toBe(dir);
    rmSync(join(dir, 'src', 'index.ts'));
    execFileSync('mkfifo', [join(dir, 'src', 'index.ts')]);
    await expect(loadPacks({ packs: { 'ops-pack': dir }, enabled: ['ops-pack'], grants: {} }, { trustParentsOf: root, repos: [], home: root })).rejects.toThrow(/it has no .*index\.ts/);
  });

  it('says so when the folder is missing or is a file', () => {
    const root = temp();
    expect(check(root, join(root, 'gone'))).toThrow(`pack "ops-pack": ${join(root, 'gone')} does not exist.`);
    put(join(root, 'file'), '');
    expect(check(root, join(root, 'file'))).toThrow('is not a folder');
  });
});

describe('loading a pack', () => {
  const at = (root: string, dir: string, over: { enabled?: string[]; grants?: Record<string, string[]> } = {}) =>
    loadPacks({ packs: { 'ops-pack': dir }, enabled: over.enabled ?? ['ops-pack'], grants: over.grants ?? {} }, { trustParentsOf: root, repos: ['/ops'], home: root });

  it('does not look at a pack that is not enabled', async () => {
    expect(await at('/', '/nowhere', { enabled: ['channel-cli'] })).toEqual([]);
  });
  it('names the pack when the entry is missing, breaks, is no plugin, or calls itself something else', async () => {
    for (const [source, error] of [
      ['throw new Error("boom");', /^pack "ops-pack": .*index\.ts could not be loaded: .*boom/],
      ['export const x = 1;', /^pack "ops-pack": the default export of .* is not a plugin/],
      ['export default { manifest: { name: "ops-pack" }, register() {} };', /^pack "ops-pack": its manifest is not valid: .*version/],
      [SOURCE('github'), /^pack "ops-pack": its manifest says the name is "github"/],
    ] as const) {
      const root = temp();
      await expect(at(root, makePack(root, 'ops-pack', source))).rejects.toThrow(error);
    }
    const root = temp();
    const dir = makePack(root);
    rmSync(join(dir, 'src', 'index.ts'));
    await expect(at(root, dir)).rejects.toThrow(/^pack "ops-pack": it has no .*src\/index\.ts/);
  });
  it('refuses a grant to send, push, merge or approve before it runs any of the pack', async () => {
    const root = temp();
    const dir = makePack(root, 'ops-pack', 'globalThis.packRan = true; export default {};');
    for (const cap of ['approval.grant', 'merge.request', 'revert.request', 'git.push', 'gh.pr', 'channel.send:telegram']) {
      await expect(at(root, dir, { grants: { 'ops-pack': ['channel.post', cap] } })).rejects.toThrow(`pack "ops-pack": the config grants it ${cap}.`);
    }
    expect((globalThis as { packRan?: boolean }).packRan).toBeUndefined();
  });
  it('refuses a manifest that emits an event with somebody else\'s grants behind it, and a name that starts Bulig\'s own events', async () => {
    const root = temp();
    const emits = (t: string) => SOURCE('ops-pack').replace('emits: [Way.Out]', `emits: [Way.Out, 'ops-pack.note', '${t}']`);
    for (const t of ['commit.requested', 'pr.requested', 'pipeline.failed', 'approval.requested']) {
      const dir = makePack(join(root, t), 'ops-pack', emits(t));
      await expect(at(root, dir)).rejects.toThrow(`pack "ops-pack": its manifest emits ${t}. A pack may emit worktree.requested, worktree.cleanup.requested, stage.requested, channel.post.requested, and events under its own name (ops-pack.*).`);
    }
    await expect(loadPacks({ packs: { pipeline: '/x' }, enabled: ['pipeline'], grants: {} }, { repos: [], home: root })).rejects.toThrow(/^pack "pipeline": Bulig's own events start with "pipeline\."/);
  });
  it('puts the name in front of what register throws', async () => {
    const root = temp();
    const [p] = await at(root, makePack(root, 'ops-pack', SOURCE('ops-pack').replace("ctx.require('channel.post');", "throw new Error('no config');")));
    await expect(p!.register({} as never)).rejects.toThrow('pack "ops-pack" did not start: no config');
  });
});

/** A world with a pack on disk, a pack repo and a dev repo, both git, and Telegram faked. */
async function world(over: { enabled?: string[]; source?: string } = {}) {
  const root = temp();
  const home = join(root, 'home');
  const ops = join(root, 'ops-repo');
  const app = join(root, 'app-repo');
  for (const d of [home, join(ops, '.git'), join(app, '.git')]) mkdirSync(d, { recursive: true });
  const pack = makePack(root, 'ops-pack', over.source);
  const fake = await new FakeTelegram().start();
  fakes.push(fake);
  process.env[TOKEN_ENV] = fake.token;
  const dbPath = join(root, 'db', 'bulig.sqlite');
  writeFileSync(
    join(root, 'bulig.config.json'),
    JSON.stringify({
      dbPath,
      packs: { 'ops-pack': pack },
      enabled: over.enabled ?? ['channel-telegram', 'pipeline-dev', 'ops-pack'],
      grants: { 'channel-telegram': ['channel.send:telegram', 'approval.grant'], 'channel-cli': ['channel.send:terminal', 'approval.grant'], 'pipeline-dev': ['merge.request', 'jobs.write'], 'ops-pack': ['channel.post', 'jobs.write'] },
      pluginConfig: {
        'channel-telegram': { tokenEnv: TOKEN_ENV, allowedChatIds: [50, 51], allowedUserIds: [7], repos: { ops, app }, apiBase: fake.apiBase, pollTimeoutSec: 0 },
        'pipeline-dev': { packRepos: [`${ops}/`] },
        'ops-pack': { repo: ops },
      },
    }),
  );
  const out: string[] = [];
  const err: string[] = [];
  let stop = () => {};
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), cwd: root, home, env: {}, trustPackParentsOf: root, onStop: (fn) => ((stop = fn), () => {}), servePlugins: [createTelegramChannel(), pipeline] };
  return { root, ops, app, pack, fake, dbPath, out, err, io, stop: () => stop() };
}

describe('serve with a pack', () => {
  it('gives /dev on its repo to the pack and not to the dev pipeline, posts to that chat only, and the pack answers /cancel', async () => {
    const w = await world();
    const done = runCli(['serve'], w.io);
    await until(() => w.out.some((l) => l.includes('serving')) || w.err.length > 0, 'serve to start');
    expect(w.err).toEqual([]);
    w.fake.say(50, '/dev ops Write to Ana', 7);
    await until(() => w.fake.texts(50).some((t) => t.includes('| Draft for: Write to Ana')), 'the post');
    // A job on another repo is the dev pipeline's as before.
    w.fake.say(51, '/dev app Add a thing', 7);
    const store = new SqliteStore(w.dbPath);
    const typesOf = async (repo: string) => {
      const job = (await store.listJobs()).find((j) => j.repo === repo);
      return job ? (await store.eventsForJob(job.id)).map((e) => e.type) : [];
    };
    await until(async () => (await typesOf(w.app)).includes('worktree.requested'), 'the dev job');
    w.fake.say(50, '/cancel', 7);
    await until(() => w.fake.progress(50).some((t) => t.includes('Stopped: cancelled.')), 'the cancel');
    expect(await typesOf(w.ops)).toEqual(['job.created', 'job.status', 'channel.post.requested', 'cancel.requested', 'job.status']);
    expect(w.fake.texts(51).join('\n')).not.toContain('Draft');
    await store.close();
    w.stop();
    expect(await done).toBe(0);
  });

  it('stops before anything is locked or written when a pack is unsafe', async () => {
    const w = await world();
    chmodSync(join(w.pack, 'src', 'words.ts'), 0o666);
    expect(await runCli(['serve'], w.io)).toBe(2);
    expect(w.err).toEqual([`bulig: pack "ops-pack": ${join(w.pack, 'src', 'words.ts')} can be written by its group or by anyone. Take that away (chmod go-w).`]);
    expect(existsSync(dirname(w.dbPath))).toBe(false);
  });

  it('starts with the pack taken out of enabled, and warns that nothing takes the jobs on its repo', async () => {
    const w = await world({ enabled: ['channel-telegram', 'pipeline-dev'], source: 'throw new Error("broken");' });
    const done = runCli(['serve'], w.io);
    await until(() => w.out.some((l) => l.includes('serving')), 'serve to start');
    expect(w.err).toEqual([expect.stringMatching(/^warn: .*packRepos.*no pack is enabled/)]);
    w.stop();
    expect(await done).toBe(0);
  });

  it('warns when no Telegram alias names a folder in packRepos', async () => {
    const w = await world();
    const file = join(w.root, 'bulig.config.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.pluginConfig['pipeline-dev'].packRepos.push('/ops-typo');
    writeFileSync(file, JSON.stringify(config));
    const done = runCli(['serve'], w.io);
    await until(() => w.out.some((l) => l.includes('serving')), 'serve to start');
    expect(w.err).toEqual([expect.stringMatching(/^warn: .*\/ops-typo in "packRepos", but no alias in channel-telegram's "repos"/)]);
    w.stop();
    expect(await done).toBe(0);
  });

  it('runs the example pack: a worktree, one read-only stage, the post, and the worktree gone again', async () => {
    const w = await world();
    const git = (...a: string[]) => execFileSync('git', ['-C', w.ops, ...a], { encoding: 'utf8' });
    rmSync(join(w.ops, '.git'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(w.ops, 'README.md'), 'Write short.\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'first');
    const dir = join(w.root, 'example-pack');
    cpSync(fileURLToPath(new URL('./fixtures/example-pack', import.meta.url)), dir, { recursive: true });
    // A checkout may be group-writable, and a pack may not.
    execFileSync('chmod', ['-R', 'go-w', dir]);
    const file = join(w.root, 'bulig.config.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.packs = { 'example-pack': dir };
    config.enabled = ['channel-telegram', 'pipeline-dev', 'github', 'worker-claude-code', 'example-pack'];
    config.grants['example-pack'] = ['channel.post', 'jobs.write'];
    config.grants.github = ['git.push', 'gh.pr'];
    config.pluginConfig['example-pack'] = { repo: w.ops };
    writeFileSync(file, JSON.stringify(config));
    const asked: Record<string, unknown>[] = [];
    const worker: Plugin = definePlugin({
      manifest: { name: 'worker-claude-code', version: '0.1.0', sdk: '1', description: 'w', subscribes: ['stage.requested'], emits: ['stage.completed'] },
      register: (ctx) =>
        ctx.on('stage.requested', (e) => {
          const p = e.payload as { stage: string; cwd: string };
          asked.push({ ...p, readme: readFileSync(join(p.cwd, 'README.md'), 'utf8') });
          ctx.emit('stage.completed', { stage: p.stage, ok: true, result: 'Hello Ana.' }, e.jobId);
        }),
    });
    w.io.servePlugins!.push(github, worker);
    const done = runCli(['serve'], w.io);
    await until(() => w.out.some((l) => l.includes('serving')) || w.err.length > 0, 'serve to start');
    expect(w.err).toEqual([]);
    w.fake.say(50, '/dev ops Write to Ana', 7);
    await until(() => w.fake.progress(50).some((t) => t.includes('Finished.') || t.includes('failed')), 'the end of the job', 10_000);
    expect(w.err).toEqual([]);
    // The progress message shows the record, so it can say the end while the post is still behind it in the send queue.
    const post = () => w.fake.texts(50).filter((t) => t.includes('message from example-pack')).join();
    await until(() => post() !== '', 'the post', 10_000);
    expect(post()).toContain('| Hello Ana.');
    expect(asked).toEqual([expect.objectContaining({ stage: 'draft', mode: 'readonly', readme: 'Write short.\n' })]);
    await until(() => git('worktree', 'list').trim().split('\n').length === 1 && git('branch', '--list', 'example/*') === '', 'the cleanup', 10_000);
    w.stop();
    expect(await done).toBe(0);
  });
});

describe('a one-off command with a pack in the config', () => {
  it('refuses run, approve, deny and resume on a pack repo, and never loads the pack', async () => {
    const w = await world({ enabled: ['channel-cli', 'worker-claude-code', 'pipeline-dev', 'ops-pack'], source: 'globalThis.oneOffRan = true;' });
    expect(await runCli(['run', '--repo', w.ops, '--title', 't'], w.io)).toBe(2);
    expect(w.err.pop()).toBe(`bulig: bulig run cannot work on ${w.ops}: a pack owns it (packRepos in the config), and packs run only in "bulig serve". Use the chat serve listens on.`);
    expect(existsSync(w.dbPath)).toBe(false);
    mkdirSync(dirname(w.dbPath));
    const store = new SqliteStore(w.dbPath);
    const job = await store.createJob({ repo: w.ops, title: 't' });
    const stage = await store.startStage(job.id, 'approve-send');
    await store.setJobStatus(job.id, 'awaiting_approval');
    await store.close();
    for (const args of [['approve', job.id, 'plan', stage.id], ['deny', job.id, stage.id], ['resume', job.id]]) {
      expect(await runCli(args, w.io), args[0]).toBe(2);
      expect(w.err.pop(), args[0]).toContain(`bulig ${args[0]} cannot work on ${w.ops}`);
    }
    expect((globalThis as { oneOffRan?: boolean }).oneOffRan).toBeUndefined();
  });

  it('still works on any other repo, with the pack left out and not loaded', async () => {
    const w = await world({ enabled: ['channel-cli', 'pipeline-dev', 'ops-pack'], source: 'globalThis.oneOffRan = true;' });
    mkdirSync(dirname(w.dbPath));
    const store = new SqliteStore(w.dbPath);
    const job = await store.createJob({ repo: w.app, title: 't' });
    const stage = await store.startStage(job.id, 'approve-plan');
    await store.setJobStatus(job.id, 'awaiting_approval');
    await store.close();
    expect(await runCli(['deny', job.id, stage.id], w.io), w.err.join('\n')).toBe(0);
    const after = new SqliteStore(w.dbPath);
    expect((await after.getJob(job.id))!.status).toBe('cancelled');
    expect((await after.listStages(job.id)).find((s) => s.id === stage.id)!.status).not.toBe('running');
    await after.close();
    expect((globalThis as { oneOffRan?: boolean }).oneOffRan).toBeUndefined();
  });
});

describe('a real process', () => {
  // vitest compiles TypeScript itself, so only a process of its own shows that a pack loads the way bin/bulig.mjs loads it.
  it.each([
    ['with a type import only', (_: string) => {}, SOURCE('ops-pack')],
    [
      'with its own node_modules link to the running SDK',
      (dir: string) => {
        mkdirSync(join(dir, 'node_modules', '@bulig'), { recursive: true, mode: 0o755 });
        symlinkSync(join(REPO, 'packages', 'plugin-sdk'), join(dir, 'node_modules', '@bulig', 'plugin-sdk'));
      },
      SOURCE('ops-pack').replace("import type { Plugin } from '@bulig/plugin-sdk';", "import { definePlugin, type Plugin } from '@bulig/plugin-sdk';").replace('export default plugin;', 'export default definePlugin(plugin);'),
    ],
  ])('runs a TypeScript pack in a folder outside the repository, %s', async (_name, prepare, source) => {
    const w = await world({ enabled: ['channel-cli', 'ops-pack'], source });
    prepare(w.pack);
    const script = `
      import { register } from 'tsx/esm/api';
      register();
      const { runCli } = await import('./src/commands.ts');
      let stop;
      const io = { out: (l) => { console.log(l); if (l.includes('serving')) stop(); }, err: (l) => console.log(l), cwd: ${JSON.stringify(w.root)}, home: ${JSON.stringify(join(w.root, 'home'))}, env: {},
        trustPackParentsOf: ${JSON.stringify(w.root)}, onStop: (f) => { stop = () => setTimeout(f, 0); return () => {}; } };
      process.exit(await runCli(['serve'], io));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: join(REPO, 'packages', 'cli') });
    expect(stdout).toContain('serving with channel-cli, ops-pack');
  });
});
