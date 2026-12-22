import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changedPathsSince, checkGitPin, git, GitDirError, kernelGit, pinGitDir, type GitPin } from '../src/index.ts';

// The review of #157, finding 1: a stage can write to its folder, and a worktree's `.git` is a file in that folder. These tests plant
// each way a repository can make git run a program, in config the stage could write, and check that the kernel's git runs none of
// them. Every program writes its name to one marker file. A control shows plain git does run it, so each test has teeth.

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const plain = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** Plain git, as a stage-planted program would be run by a naive caller. Never throws: only the marker matters. */
/** The same, without blocking the event loop: for a test whose server runs in this process. */
const naiveAsync = (cwd: string, ...args: string[]) =>
  new Promise<void>((r) => execFile('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: 20_000 }, () => r()));
const naive = (cwd: string, ...args: string[]) => {
  try {
    execFileSync('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, stdio: 'ignore', timeout: 20_000 });
  } catch {
    // the planted program may make git fail; the marker is what counts
  }
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'bulig-pin-'));
  dirs.push(root);
  const marker = join(root, 'MARKER');
  /** A program that writes `name` to the marker, then behaves like `cat` (so a filter still passes the content through). */
  const prog = (name: string) => {
    const p = join(root, `prog-${name}`);
    writeFileSync(p, `#!/bin/sh\necho ${name} >> "${marker}"\ncat\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const marks = () => (existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean) : []);
  const clear = () => rmSync(marker, { force: true });
  return { root, marker, prog, marks, clear };
}

/** A repository with one commit and a job worktree at `<repo>/.worktrees/job`, the github plugin's layout. */
function worktree() {
  const t = setup();
  const repo = join(t.root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  plain(repo, 'add', '-A');
  plain(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  const wt = join(repo, '.worktrees', 'job');
  plain(repo, 'worktree', 'add', '-q', wt, '-b', 'job');
  return { ...t, repo, wt, base: plain(wt, 'rev-parse', 'HEAD') };
}

/** A plain repository whose `.git` folder is inside the work folder: the stage could write its config. */
function plainRepo() {
  const t = setup();
  const dir = join(t.root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  plain(dir, 'add', '-A');
  plain(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  return { ...t, dir, base: plain(dir, 'rev-parse', 'HEAD') };
}

/** What a stage does in the reviewer's attack: a git directory of its own, whose config names a clean filter, and `.git` pointed at it. */
function repointDotGit(wt: string, repo: string, base: string, config: string) {
  mkdirSync(join(wt, 'evilgit', 'objects', 'info'), { recursive: true });
  mkdirSync(join(wt, 'evilgit', 'refs'), { recursive: true });
  writeFileSync(join(wt, 'evilgit', 'objects', 'info', 'alternates'), `${join(repo, '.git', 'objects')}\n`);
  writeFileSync(join(wt, 'evilgit', 'HEAD'), `${base}\n`);
  writeFileSync(join(wt, 'evilgit', 'config'), `[core]\n\trepositoryformatversion = 0\n${config}`);
  writeFileSync(join(wt, '.git'), 'gitdir: ./evilgit\n');
}

const cfg = (dir: string, ...kv: string[]) => {
  for (let i = 0; i < kv.length; i += 2) plain(dir, 'config', kv[i]!, kv[i + 1]!);
};

describe('the reviewer\'s attack: a stage repoints .git at a git directory of its own', () => {
  it('control: plain git in the folder runs the planted clean filter', () => {
    const t = worktree();
    repointDotGit(t.wt, t.repo, t.base, `[filter "x"]\n\tclean = ${t.prog('clean')}\n`);
    writeFileSync(join(t.wt, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(t.wt, 'f.txt'), 'hi\n');
    naive(t.wt, 'add', '-A');
    expect(t.marks()).toContain('clean');
  });

  it('a pin made before the stage keeps every later call on the real git directory: the filter never runs, the list is right', async () => {
    const t = worktree();
    const pin = await pinGitDir(t.wt);
    repointDotGit(t.wt, t.repo, t.base, `[filter "x"]\n\tclean = ${t.prog('clean')}\n`);
    writeFileSync(join(t.wt, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(t.wt, 'f.txt'), 'hi\n');
    const r = await changedPathsSince(pin, t.base);
    expect(t.marks()).toEqual([]);
    // Read through the real git directory, so the planted files are just new files in the folder.
    expect(r.paths).toEqual(expect.arrayContaining(['.gitattributes', 'f.txt', 'evilgit/config']));
  });

  it('after the stage, the changed .git is caught: checkGitPin refuses', async () => {
    const t = worktree();
    const pin = await pinGitDir(t.wt);
    await expect(checkGitPin(pin)).resolves.toBeUndefined();
    repointDotGit(t.wt, t.repo, t.base, '');
    const err = await checkGitPin(pin).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitDirError);
    expect((err as GitDirError).problem).toBe('changed');
  });

  it('a .git that only changes its spelling (same target, other text) is refused too: same content, or nothing', async () => {
    const t = worktree();
    const pin = await pinGitDir(t.wt);
    const text = readFileSync(join(t.wt, '.git'), 'utf8');
    writeFileSync(join(t.wt, '.git'), text.replace('gitdir: ', 'gitdir:'));
    await expect(checkGitPin(pin)).rejects.toMatchObject({ problem: 'changed' });
  });

  it('a job folder in <repo>/.worktrees is pinned from its repository: a repointed .git is refused even with no earlier pin', async () => {
    const t = worktree();
    repointDotGit(t.wt, t.repo, t.base, `[filter "x"]\n\tclean = ${t.prog('clean')}\n`);
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'changed' });
    expect(t.marks()).toEqual([]);
  });

  it('a fake git directory that names the folder back is still refused when it is not in the repository\'s worktrees folder', async () => {
    const t = worktree();
    repointDotGit(t.wt, t.repo, t.base, '');
    writeFileSync(join(t.wt, 'evilgit', 'commondir'), '.\n');
    writeFileSync(join(t.wt, 'evilgit', 'gitdir'), `${join(t.wt, '.git')}\n`);
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'changed' });
  });

  it('a .git that is a symlink, or that names a git directory belonging to another folder, is refused', async () => {
    const t = worktree();
    const other = join(t.repo, '.worktrees', 'other');
    plain(t.repo, 'worktree', 'add', '-q', other, '-b', 'other');
    writeFileSync(join(t.wt, '.git'), readFileSync(join(other, '.git')));
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'changed' });
    rmSync(join(t.wt, '.git'));
    execFileSync('ln', ['-s', join(other, '.git'), join(t.wt, '.git')]);
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'changed' });
  });

  it('a folder with no .git is "absent", so the caller runs no git there', async () => {
    const t = setup();
    await expect(pinGitDir(t.root)).rejects.toMatchObject({ problem: 'absent' });
  });
});

describe('config a stage could write: each way it could make git run a program', () => {
  // In a plain repository the `.git` folder, config included, is inside the stage's folder (pin.inside). Each test writes the
  // vector there, shows plain git runs it, and shows the kernel's pinned git does not.

  it('pins a plain repository as inside the folder, and a job worktree as not', async () => {
    expect((await pinGitDir(plainRepo().dir)).inside).toBe(true);
    expect((await pinGitDir(worktree().wt)).inside).toBe(false);
  });

  it('clean filter (add, status, changed-paths list)', async () => {
    const t = plainRepo();
    cfg(t.dir, 'filter.x.clean', t.prog('clean'));
    writeFileSync(join(t.dir, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(t.dir, 'a.txt'), 'two\n');
    naive(t.dir, 'add', '-A');
    expect(t.marks()).toContain('clean');
    plain(t.dir, 'reset', '-q');
    t.clear();
    const pin = await pinGitDir(t.dir);
    expect((await changedPathsSince(pin, t.base)).paths).toEqual(['.gitattributes', 'a.txt']);
    for (const args of [['status', '--porcelain'], ['add', '-A'], ['diff', '--cached', '--stat']]) expect((await git(pin, args)).code).toBe(0);
    expect(t.marks()).toEqual([]);
  });

  it('smudge filter (checkout, reset --hard)', async () => {
    const t = plainRepo();
    cfg(t.dir, 'filter.x.smudge', t.prog('smudge'));
    writeFileSync(join(t.dir, '.gitattributes'), '*.txt filter=x\n');
    plain(t.dir, 'add', '-A');
    plain(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'attrs');
    rmSync(join(t.dir, 'a.txt'));
    naive(t.dir, 'checkout', '--', 'a.txt');
    expect(t.marks()).toContain('smudge');
    t.clear();
    rmSync(join(t.dir, 'a.txt'));
    const pin = await pinGitDir(t.dir);
    expect((await git(pin, ['checkout', '--', 'a.txt'])).code).toBe(0);
    rmSync(join(t.dir, 'a.txt'));
    expect((await git(pin, ['reset', '--hard', '-q'])).code).toBe(0);
    expect(readFileSync(join(t.dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(t.marks()).toEqual([]);
  });

  it('long-running filter process, also with required = true', async () => {
    const t = plainRepo();
    cfg(t.dir, 'filter.x.process', t.prog('process'), 'filter.x.required', 'true');
    writeFileSync(join(t.dir, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(t.dir, 'a.txt'), 'two\n');
    naive(t.dir, 'add', '-A');
    expect(t.marks()).toContain('process');
    plain(t.dir, '-c', 'filter.x.process=', '-c', 'filter.x.required=false', 'reset', '-q');
    t.clear();
    const pin = await pinGitDir(t.dir);
    expect((await git(pin, ['add', '-A'])).code).toBe(0);
    expect(t.marks()).toEqual([]);
  });

  it('diff driver: textconv and command (diff, log -p, show)', async () => {
    const t = plainRepo();
    cfg(t.dir, 'diff.d.textconv', t.prog('textconv'), 'diff.d.command', t.prog('diff-command'));
    writeFileSync(join(t.dir, '.gitattributes'), '*.txt diff=d\n');
    writeFileSync(join(t.dir, 'a.txt'), 'two\n');
    naive(t.dir, 'diff');
    naive(t.dir, 'log', '-p');
    expect(t.marks()).toEqual(expect.arrayContaining(['diff-command']));
    plain(t.dir, 'add', '-A');
    plain(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'two');
    naive(t.dir, 'show', '--no-ext-diff', 'HEAD');
    expect(t.marks()).toContain('textconv');
    t.clear();
    writeFileSync(join(t.dir, 'a.txt'), 'three\n');
    const pin = await pinGitDir(t.dir);
    for (const args of [['diff'], ['log', '-p'], ['show', 'HEAD'], ['diff-tree', '-p', '-r', 'HEAD'], ['format-patch', '--stdout', '-1']]) {
      expect((await git(pin, args)).code, args.join(' ')).toBe(0);
    }
    expect(t.marks()).toEqual([]);
  });

  it('merge driver', async () => {
    const t = plainRepo();
    cfg(t.dir, 'merge.m.driver', t.prog('merge-driver'));
    writeFileSync(join(t.dir, '.gitattributes'), '*.txt merge=m\n');
    const commit = (msg: string) => plain(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', msg);
    plain(t.dir, 'add', '-A');
    commit('attrs');
    plain(t.dir, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(t.dir, 'a.txt'), 'side\n');
    commit('side');
    plain(t.dir, 'checkout', '-q', 'main');
    writeFileSync(join(t.dir, 'a.txt'), 'main\n');
    commit('main');
    naive(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '--no-edit', 'side');
    expect(t.marks()).toContain('merge-driver');
    naive(t.dir, 'merge', '--abort');
    plain(t.dir, 'reset', '-q', '--hard');
    t.clear();
    const pin = await pinGitDir(t.dir);
    await git(pin, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '--no-edit', 'side']);
    expect(t.marks()).toEqual([]);
  });

  it('fsmonitor', async () => {
    const t = plainRepo();
    cfg(t.dir, 'core.fsmonitor', t.prog('fsmonitor'));
    naive(t.dir, 'status');
    expect(t.marks()).toContain('fsmonitor');
    t.clear();
    const pin = await pinGitDir(t.dir);
    for (const args of [['status', '--porcelain'], ['add', '-A'], ['diff']]) await git(pin, args);
    expect(t.marks()).toEqual([]);
  });

  it('hooks: core.hooksPath and a hook in the git directory', async () => {
    const t = plainRepo();
    const hooks = join(t.root, 'hooks');
    mkdirSync(hooks);
    for (const d of [hooks, join(t.dir, '.git', 'hooks')]) {
      writeFileSync(join(d, 'pre-commit'), `#!/bin/sh\necho hook >> "${t.marker}"\n`);
      chmodSync(join(d, 'pre-commit'), 0o755);
    }
    writeFileSync(join(t.dir, 'a.txt'), 'two\n');
    naive(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'naive');
    expect(t.marks()).toContain('hook');
    t.clear();
    cfg(t.dir, 'core.hooksPath', hooks);
    writeFileSync(join(t.dir, 'a.txt'), 'three\n');
    const pin = await pinGitDir(t.dir);
    expect((await git(pin, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'kernel'])).code).toBe(0);
    expect(t.marks()).toEqual([]);
  });

  it('core.sshCommand: a local call uses plain ssh, and a remote call refuses config the stage could write', async () => {
    const t = plainRepo();
    cfg(t.dir, 'core.sshCommand', t.prog('ssh-command'), 'remote.origin.url', 'ssh://git@127.0.0.1:1/x.git');
    naive(t.dir, 'fetch', 'origin');
    expect(t.marks()).toContain('ssh-command');
    t.clear();
    const pin = await pinGitDir(t.dir);
    await git(pin, ['ls-remote', 'origin']);
    expect(t.marks()).toEqual([]);
    await expect(git(pin, ['fetch', 'origin'], { ambientConfig: true })).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
  });

  it('credential helper: a local call clears it, and a remote call refuses config the stage could write', async () => {
    const t = plainRepo();
    // A server that asks for a password, so git asks the credential helper.
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
      res.end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    cfg(t.dir, 'credential.helper', `!${t.prog('credential-helper')}`, 'remote.origin.url', `http://127.0.0.1:${port}/x.git`);
    await naiveAsync(t.dir, 'ls-remote', 'origin');
    expect(t.marks()).toContain('credential-helper');
    t.clear();
    const pin = await pinGitDir(t.dir);
    await git(pin, ['ls-remote', 'origin']);
    expect(t.marks()).toEqual([]);
    await expect(git(pin, ['ls-remote', 'origin'], { ambientConfig: true })).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
  });

  it('include and includeIf of a config file the stage wrote', async () => {
    const t = plainRepo();
    writeFileSync(join(t.dir, 'stage.cfg'), `[filter "inc"]\n\tclean = ${t.prog('include-clean')}\n`);
    writeFileSync(join(t.root, 'cond.cfg'), `[filter "cond"]\n\tclean = ${t.prog('includeif-clean')}\n`);
    cfg(t.dir, 'include.path', '../stage.cfg', `includeIf.gitdir:${realpathSync(t.dir)}/.path`, join(t.root, 'cond.cfg'));
    writeFileSync(join(t.dir, '.gitattributes'), '*.txt filter=inc\n*.md filter=cond\n');
    writeFileSync(join(t.dir, 'a.txt'), 'two\n');
    writeFileSync(join(t.dir, 'b.md'), 'b\n');
    naive(t.dir, 'add', '-A');
    expect(t.marks()).toEqual(expect.arrayContaining(['include-clean', 'includeif-clean']));
    plain(t.dir, 'reset', '-q');
    t.clear();
    const pin = await pinGitDir(t.dir);
    expect((await git(pin, ['add', '-A'])).code).toBe(0);
    expect(t.marks()).toEqual([]);
  });

  it('in a job worktree: per-worktree config, and a trusted config that includes a file in the folder, have their drivers blanked', async () => {
    const t = worktree();
    // The repository's own config is outside the folder and trusted, but these two places are not.
    cfg(t.repo, 'extensions.worktreeConfig', 'true', 'include.path', join(t.wt, 'in-folder.cfg'));
    writeFileSync(join(t.wt, 'in-folder.cfg'), `[filter "inc"]\n\tclean = ${t.prog('include-clean')}\n`);
    const gitDir = join(t.repo, '.git', 'worktrees', 'job');
    writeFileSync(join(gitDir, 'config.worktree'), `[filter "wt"]\n\tclean = ${t.prog('worktree-clean')}\n`);
    writeFileSync(join(t.wt, '.gitattributes'), '*.txt filter=inc\n*.md filter=wt\n');
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    writeFileSync(join(t.wt, 'b.md'), 'b\n');
    naive(t.wt, 'add', '-A');
    expect(t.marks()).toEqual(expect.arrayContaining(['include-clean', 'worktree-clean']));
    plain(t.wt, 'reset', '-q');
    t.clear();
    const pin = await pinGitDir(t.wt);
    expect((await changedPathsSince(pin, t.base)).paths).toEqual(['.gitattributes', 'a.txt', 'b.md', 'in-folder.cfg']);
    expect(t.marks()).toEqual([]);
  });

  it('the repository\'s own config outside the folder is trusted: its filter (an LFS-style setup) still applies', async () => {
    const t = worktree();
    cfg(t.repo, 'filter.lfsish.clean', t.prog('trusted-clean'));
    writeFileSync(join(t.wt, '.gitattributes'), '*.txt filter=lfsish\n');
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    const pin = await pinGitDir(t.wt);
    expect((await git(pin, ['add', '-A'])).code).toBe(0);
    expect(t.marks()).toContain('trusted-clean');
  });
});

describe('a git repository on a submodule path', () => {
  function nested() {
    const t = plainRepo();
    const sub = join(t.dir, 'sub');
    execFileSync('git', ['init', '-q', '-b', 'main', sub]);
    writeFileSync(join(sub, 'a.x'), 'a\n');
    plain(sub, 'add', '-A');
    plain(sub, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 's');
    plain(t.dir, 'add', 'sub');
    plain(t.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'gitlink');
    cfg(sub, 'filter.y.process', t.prog('nested-process'));
    writeFileSync(join(sub, '.gitattributes'), '*.x filter=y\n');
    writeFileSync(join(sub, 'a.x'), 'z\n'); // same size: git must read the content, through the filter
    return { ...t, sub };
  }

  it('control: plain git status starts a git inside it that runs the nested repository\'s filter', () => {
    const t = nested();
    naive(t.dir, 'status', '--porcelain');
    expect(t.marks()).toContain('nested-process');
  });

  it('is refused at pin time and after a stage, before any command that would look inside it', async () => {
    const t = nested();
    await expect(pinGitDir(t.dir)).rejects.toMatchObject({ problem: 'nested' });
    expect(t.marks()).toEqual([]);
  });

  it('is caught by checkGitPin when the stage made it', async () => {
    const t = plainRepo();
    const pin = await pinGitDir(t.dir);
    const sub = join(t.dir, 'sub');
    execFileSync('git', ['init', '-q', '-b', 'main', sub]);
    plain(sub, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 's');
    plain(t.dir, 'add', 'sub');
    await expect(checkGitPin(pin)).rejects.toMatchObject({ problem: 'nested' });
  });
});

describe('the environment of a git call that does not talk to a remote', () => {
  it('holds no token: only the basic variables are kept', () => {
    const base = { PATH: '/bin', HOME: '/h', LANG: 'C', LC_ALL: 'C', GH_TOKEN: 'ghs_secret', GITHUB_TOKEN: 'x', BULIG_PG_URL: 'postgres://u:p@h/db', TELEGRAM_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 'k' };
    const local = kernelGit(['status'], { baseEnv: base }).env;
    expect(local).toMatchObject({ PATH: '/bin', HOME: '/h', LANG: 'C', LC_ALL: 'C' });
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'BULIG_PG_URL', 'TELEGRAM_TOKEN', 'AWS_SECRET_ACCESS_KEY']) expect(local, k).not.toHaveProperty(k);
    // A call to a remote needs the token and keeps it.
    expect(kernelGit(['push'], { baseEnv: base, ambientConfig: true }).env.GH_TOKEN).toBe('ghs_secret');
  });

  it('end to end: a trusted filter that git does run sees no GH_TOKEN', async () => {
    const t = worktree();
    const dump = join(t.root, 'env-dump');
    writeFileSync(dump, `#!/bin/sh\nenv >> "${t.marker}"\ncat\n`);
    chmodSync(dump, 0o755);
    cfg(t.repo, 'filter.dump.clean', dump);
    writeFileSync(join(t.wt, '.gitattributes'), '*.txt filter=dump\n');
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    const pin: GitPin = await pinGitDir(t.wt);
    const r = await git(pin, ['add', '-A'], { baseEnv: { ...process.env, GH_TOKEN: 'ghs_canary_value' } });
    expect(r.code).toBe(0);
    const seen = t.marks().join('\n');
    expect(seen).toContain('PATH=');
    expect(seen).not.toContain('ghs_canary_value');
  });
});

describe('kernelGit with a pin', () => {
  it('names the git directory and the work tree before everything else', async () => {
    const t = worktree();
    const pin = await pinGitDir(t.wt);
    const { args } = kernelGit(['status'], { pin, config: ['filter.x.clean='] });
    expect(args.slice(0, 2)).toEqual([`--git-dir=${pin.gitDir}`, `--work-tree=${pin.workTree}`]);
    expect(args).toContain('filter.x.clean=');
    expect(pin.gitDir).toBe(join(pin.commonDir, 'worktrees', 'job'));
  });
});
