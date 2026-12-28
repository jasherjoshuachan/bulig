import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changedPathsSince, checkGitPin, git, GitDirError, gitConfigEnv, HARDENING, kernelGit, pinGitDir, readGitDir, stageConfigUse, type GitPin } from '../src/index.ts';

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

  it('diff driver: textconv and command (diff, log -p, show) are refused', async () => {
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
    await expect(pinGitDir(t.dir)).rejects.toMatchObject({ problem: 'config' });
    // Even a pin taken before the stage set them: every pinned call reads the config again.
    plain(t.dir, 'config', '--unset', 'diff.d.textconv');
    plain(t.dir, 'config', '--unset', 'diff.d.command');
    const pin = await pinGitDir(t.dir);
    cfg(t.dir, 'diff.d.textconv', t.prog('textconv'), 'diff.d.command', t.prog('diff-command'));
    for (const args of [['diff'], ['log', '-p'], ['show', 'HEAD'], ['diff-tree', '-p', '-r', 'HEAD'], ['format-patch', '--stdout', '-1']]) {
      await expect(git(pin, args), args.join(' ')).rejects.toMatchObject({ problem: 'config' });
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

  it('credential helper: refused for a local call and a remote call alike', async () => {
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
    plain(t.dir, 'config', '--unset', 'credential.helper');
    const pin = await pinGitDir(t.dir);
    cfg(t.dir, 'credential.helper', `!${t.prog('credential-helper')}`);
    await expect(git(pin, ['ls-remote', 'origin'])).rejects.toMatchObject({ problem: 'config' });
    await expect(git(pin, ['ls-remote', 'origin'], { ambientConfig: true })).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
  });

  it('include and includeIf in config the stage could write are refused', async () => {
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
    await expect(pinGitDir(t.dir)).rejects.toMatchObject({ problem: 'config' });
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

// The review of #159: git 2.54 runs hooks a config file names (`hook.<name>.event` and `hook.<name>.command`), and core.hooksPath does
// not stop them. Config a stage could write may not name one at all, and a trusted one is switched off by name on every pinned call.
const GIT_KEYS = execFileSync('git', ['help', '--config'], { encoding: 'utf8' }).split('\n').filter(Boolean);
/** This git runs config hooks. The controls need it; the refusals do not (git config lists any key, known or not). */
const CONFIG_HOOKS = GIT_KEYS.includes('hook.<friendly-name>.command');

/** A program that writes `name:` and whatever GH_TOKEN it was given to the marker. */
function tokenProg(t: ReturnType<typeof setup>, name: string) {
  const p = join(t.root, `hook-${name}`);
  writeFileSync(p, `#!/bin/sh\necho "${name}:$GH_TOKEN" >> "${t.marker}"\ncat >/dev/null\nexit 0\n`);
  chmodSync(p, 0o755);
  return p;
}
const hookConfig = (hooks: Record<string, string>) => Object.entries(hooks).map(([event, cmd]) => `[hook "h-${event}"]\n\tevent = ${event}\n\tcommand = ${cmd}\n`).join('');

describe('hooks a config file names', () => {
  /** A job worktree whose per-worktree config (which a stage could write) names a pre-commit and a reference-transaction hook. */
  function hooked() {
    const t = worktree();
    cfg(t.repo, 'extensions.worktreeConfig', 'true');
    const gitDir = join(t.repo, '.git', 'worktrees', 'job');
    const plant = () => writeFileSync(join(gitDir, 'config.worktree'), hookConfig({ 'pre-commit': tokenProg(t, 'pre-commit'), 'reference-transaction': tokenProg(t, 'reference-transaction') }));
    return { ...t, gitDir, plant };
  }

  it.skipIf(!CONFIG_HOOKS)('control: plain git runs pre-commit and reference-transaction hooks from per-worktree config, core.hooksPath or not', () => {
    const t = hooked();
    t.plant();
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    naive(t.wt, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'naive');
    expect(t.marks()).toEqual(expect.arrayContaining(['pre-commit:', 'reference-transaction:']));
  });

  it('a pinned commit or ref update refuses per-worktree config that names a hook, and runs none', async () => {
    const t = hooked();
    const pin = await pinGitDir(t.wt);
    t.plant();
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    await expect(git(pin, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'kernel'])).rejects.toMatchObject({ problem: 'config' });
    await expect(git(pin, ['update-ref', 'refs/heads/other', t.base])).rejects.toMatchObject({ problem: 'config' });
    await expect(checkGitPin(pin)).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
    expect(plain(t.repo, 'rev-parse', 'job')).toBe(t.base);
  });

  it('a hook named in a plain repository\'s own config, or in a file in the folder that trusted config includes, is refused', async () => {
    const p = plainRepo();
    cfg(p.dir, 'hook.lint.event', 'pre-commit', 'hook.lint.command', tokenProg(p, 'plain-repo'));
    await expect(pinGitDir(p.dir)).rejects.toMatchObject({ problem: 'config' });
    const t = worktree();
    writeFileSync(join(t.wt, 'in-folder.cfg'), hookConfig({ 'pre-commit': tokenProg(t, 'included') }));
    cfg(t.repo, 'include.path', join(t.wt, 'in-folder.cfg'));
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'config' });
    expect([...p.marks(), ...t.marks()]).toEqual([]);
  });

  it('a hook in trusted config (the repository\'s own) is switched off by name on a pinned call, dotted names too', async () => {
    const t = worktree();
    cfg(t.repo, 'hook.trusted.event', 'pre-commit', 'hook.trusted.command', tokenProg(t, 'trusted'));
    cfg(t.repo, 'hook.a.Dotted.event', 'pre-commit', 'hook.a.Dotted.command', tokenProg(t, 'dotted'));
    if (CONFIG_HOOKS) {
      writeFileSync(join(t.wt, 'a.txt'), 'naive\n');
      naive(t.wt, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'naive');
      expect(t.marks()).toEqual(expect.arrayContaining(['trusted:', 'dotted:']));
      t.clear();
    }
    const pin = await pinGitDir(t.wt);
    writeFileSync(join(t.wt, 'a.txt'), 'kernel\n');
    expect((await git(pin, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'kernel'])).code).toBe(0);
    expect(t.marks()).toEqual([]);
  });

  it('a hook with an empty name in trusted config, which cannot be switched off by name, refuses the pinned call', async () => {
    const t = worktree();
    writeFileSync(join(t.repo, '.git', 'config'), readFileSync(join(t.repo, '.git', 'config'), 'utf8') + hookConfig({}) + `[hook ""]\n\tevent = pre-commit\n\tcommand = ${tokenProg(t, 'empty')}\n`);
    if (CONFIG_HOOKS) {
      writeFileSync(join(t.wt, 'a.txt'), 'naive\n');
      naive(t.wt, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'naive');
      expect(t.marks()).toContain('empty:');
      t.clear();
    }
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
  });

  it('pre-push on a push that carries GH_TOKEN: a per-worktree hook refuses the push, a hook in the user\'s global config is switched off', async () => {
    const t = hooked();
    const bare = join(t.root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    plain(t.repo, 'remote', 'add', 'origin', bare);
    const canary = 'ghs_canary_pre_push';
    writeFileSync(join(t.gitDir, 'config.worktree'), hookConfig({ 'pre-push': tokenProg(t, 'pre-push') }));
    if (CONFIG_HOOKS) {
      execFileSync('git', ['push', '-q', 'origin', 'job:control'], { cwd: t.wt, env: { ...env, GH_TOKEN: canary }, stdio: 'ignore' });
      expect(t.marks()).toContain(`pre-push:${canary}`);
      t.clear();
    }
    const pin = await pinGitDir(t.wt).catch((e: unknown) => e);
    expect(pin).toMatchObject({ problem: 'config' });
    // A pin taken before the stage planted the hook: the push itself refuses.
    rmSync(join(t.gitDir, 'config.worktree'));
    const early = await pinGitDir(t.wt);
    writeFileSync(join(t.gitDir, 'config.worktree'), hookConfig({ 'pre-push': tokenProg(t, 'pre-push') }));
    const home = join(t.root, 'home');
    mkdirSync(home);
    const pushEnv = { ...process.env, HOME: home, GH_TOKEN: canary };
    await expect(git(early, ['push', '-q', 'origin', 'job'], { ambientConfig: true, baseEnv: pushEnv })).rejects.toMatchObject({ problem: 'config' });
    expect(t.marks()).toEqual([]);
    expect(plain(bare, 'branch', '--list', 'job')).toBe('');
    // The machine user's global config is trusted, but a hook there still does not run with the token on a pinned call.
    rmSync(join(t.gitDir, 'config.worktree'));
    writeFileSync(join(home, '.gitconfig'), hookConfig({ 'pre-push': tokenProg(t, 'global') }));
    if (CONFIG_HOOKS) {
      execFileSync('git', ['push', '-q', 'origin', 'job:control2'], { cwd: t.wt, env: { ...process.env, HOME: home, GH_TOKEN: canary, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' });
      expect(t.marks()).toContain(`global:${canary}`);
      t.clear();
    }
    expect((await git(early, ['push', '-q', 'origin', 'job'], { ambientConfig: true, baseEnv: pushEnv })).code).toBe(0);
    expect(t.marks()).toEqual([]);
    expect(plain(bare, 'rev-parse', 'job')).toBe(t.base);
  });
});

describe('every config key this git knows', () => {
  const concrete = (k: string) => k.replace(/<[^>]+>/g, 'x').replace(/\*/g, 'x');
  /** Words in a key that name a program, a command, a file to read or a place to connect through. */
  const RUNS = /command|program|helper|cmd|driver|textconv|tool|editor|pager|hook|proxy|askpass|fsmonitor|alias|pack|exec|browser|(?<!quote)path|include|external|ssh|file$|dir$|url\.|insteadof/i;
  /** Every key of `git help --config` that config a stage could write may set as plain data. A new one is a reviewed change. */
  const REVIEWED_DATA = new Set([
    'branch.<name>.merge', 'branch.<name>.pushRemote', 'branch.<name>.rebase', 'branch.<name>.remote',
    'core.autocrlf', 'core.bare', 'core.checkStat', 'core.eol', 'core.fileMode', 'core.ignoreCase', 'core.logAllRefUpdates', 'core.precomposeUnicode',
    'core.quotePath', 'core.repositoryFormatVersion', 'core.safecrlf', 'core.sparseCheckout', 'core.sparseCheckoutCone', 'core.symlinks', 'core.trustctime',
    'diff.<driver>.binary', 'diff.<driver>.wordRegex', 'diff.<driver>.xfuncname', 'index.sparse', 'init.defaultBranch', 'merge.<driver>.name',
    'merge.<driver>.recursive', 'remote.<name>.fetch', 'remote.<name>.mirror', 'remote.<name>.prune', 'remote.<name>.push', 'remote.<name>.pushurl',
    'remote.<name>.tagOpt', 'remote.<name>.url',
    // Some git versions (2.43 is one) list these by name. The code lets both through on purpose.
    'extensions.objectFormat', 'extensions.worktreeConfig',
  ]);

  it('git lists its keys, hooks among them when it runs config hooks', () => {
    expect(GIT_KEYS.length).toBeGreaterThan(500);
    if (CONFIG_HOOKS) expect(GIT_KEYS).toEqual(expect.arrayContaining(['hook.<friendly-name>.command', 'hook.<friendly-name>.event', 'hook.<friendly-name>.enabled']));
  });

  it('none that names a program is let through as data, and every data key is one a person reviewed', () => {
    for (const key of GIT_KEYS) {
      const use = stageConfigUse(concrete(key));
      if (RUNS.test(concrete(key))) expect(use, key).not.toBe('data');
      if (use === 'data') expect(REVIEWED_DATA, key).toContain(key);
      if (use === 'overridden') expect(HARDENING.map((kv) => kv.slice(0, kv.indexOf('=')).toLowerCase()), key).toContain(key.toLowerCase());
    }
  });

  it('the keys known to run a program, in this git or an older or newer one, are refused, blanked or overridden', () => {
    const known = [
      'hook.x.command', 'hook.x.event', 'hook.x.enabled', 'alias.x', 'alias.x.command', 'core.alternateRefsCommand', 'gc.recentObjectsHook',
      'uploadpack.packObjectsHook', 'trailer.x.cmd', 'trailer.x.command', 'gpg.ssh.defaultKeyCommand', 'gpg.ssh.program', 'gpg.x509.program',
      'pager.log', 'credential.helper', 'credential.https://x.helper', 'core.gitProxy', 'remote.x.uploadpack', 'remote.x.receivepack', 'remote.x.vcs',
      'remote.x.proxy', 'http.proxy', 'url.x.insteadOf', 'url.x.pushInsteadOf', 'diff.external', 'diff.x.textconv', 'diff.x.command', 'include.path',
      'includeIf.gitdir:x.path', 'submodule.x.update', 'core.worktree', 'core.attributesFile', 'core.excludesFile', 'sendemail.toCmd',
      'difftool.x.cmd', 'mergetool.x.cmd', 'man.x.cmd', 'web.browser', 'filter.x.process', 'filter.x.required', 'lfs.customtransfer.x.path',
      // Not a program, but who a kernel commit credits comes from the kernel, never from config a stage could write.
      'user.name', 'user.email',
    ];
    for (const key of known) expect(['refuse', 'blank'], key).toContain(stageConfigUse(key));
    for (const key of ['core.hooksPath', 'core.fsmonitor', 'core.sshCommand', 'core.pager', 'core.editor', 'sequence.editor', 'gpg.program']) {
      expect(stageConfigUse(key), key).toBe('overridden');
    }
  });
});

describe('gh and anything else that runs git itself', () => {
  it('gets HARDENING and the pin\'s settings as GIT_CONFIG_COUNT variables, which git obeys over every config file', async () => {
    const t = worktree();
    cfg(t.repo, 'hook.trusted.event', 'pre-commit', 'hook.trusted.command', tokenProg(t, 'trusted'), 'core.pager', tokenProg(t, 'pager'));
    const e = gitConfigEnv(['hook.trusted.enabled=false']);
    expect(Number(e.GIT_CONFIG_COUNT)).toBe(HARDENING.length + 1);
    const got = execFileSync('git', ['config', 'hook.trusted.enabled'], { cwd: t.wt, env: { ...env, ...e }, encoding: 'utf8' }).trim();
    expect(got).toBe('false');
    expect(execFileSync('git', ['config', 'core.pager'], { cwd: t.wt, env: { ...env, ...e }, encoding: 'utf8' }).trim()).toBe('cat');
    writeFileSync(join(t.wt, 'a.txt'), 'two\n');
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'via env'], { cwd: t.wt, env: { ...env, ...e }, stdio: 'ignore' });
    expect(t.marks()).toEqual([]);
  });
});

describe('a job folder pinned from its repository (no earlier pin)', () => {
  /** What a stage could do if it could write the repository's worktrees folder: an entry of its own that names the folder back. */
  function stageMadeEntry(t: ReturnType<typeof worktree>) {
    const entry = join(t.repo, '.git', 'worktrees', 'stage-made');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    writeFileSync(join(entry, 'gitdir'), `${join(t.wt, '.git')}\n`);
    writeFileSync(join(entry, 'HEAD'), `${t.base}\n`);
    writeFileSync(join(t.wt, '.git'), `gitdir: ${entry}\n`);
    return entry;
  }

  it('control: a stage-made entry passes the layout checks alone (in the worktrees folder, names the folder back)', async () => {
    const t = worktree();
    const entry = stageMadeEntry(t);
    const found = await readGitDir(realpathSync(t.wt));
    expect(found.gitDir).toBe(realpathSync(entry));
    expect(dirname(found.gitDir)).toBe(join(found.commonDir, 'worktrees'));
  });

  it('is refused while the entry git made still names the folder: two entries claim it', async () => {
    const t = worktree();
    stageMadeEntry(t);
    await expect(pinGitDir(t.wt)).rejects.toMatchObject({ problem: 'changed' });
  });

  it('with the git directory recorded when the worktree was made, only that one is accepted', async () => {
    const t = worktree();
    const recorded = (await pinGitDir(t.wt)).gitDir;
    await expect(pinGitDir(t.wt, { expectGitDir: recorded })).resolves.toMatchObject({ gitDir: recorded });
    stageMadeEntry(t);
    // Even if the real entry stopped naming the folder, so only one entry claims it, the record still refuses.
    writeFileSync(join(recorded, 'gitdir'), `${join(t.root, 'elsewhere', '.git')}\n`);
    mkdirSync(join(t.root, 'elsewhere'));
    await expect(pinGitDir(t.wt, { expectGitDir: recorded })).rejects.toMatchObject({ problem: 'changed' });
  });
});
