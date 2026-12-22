import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changedPathsSince as listChanged, pinGitDir } from '../src/index.ts';

const changedPathsSince = async (dir: string, base: string, opts?: { cap?: number }) => listChanged(await pinGitDir(dir), base, opts);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
// The identity comes from the environment: a folder's own config may not set user.* (it is config a stage could write).
const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** A repo with three tracked files and one commit; `base` is that commit. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'bulig-cp-'));
  dirs.push(root);
  const dir = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src/b.ts'), 'export const b = 1;\n');
  writeFileSync(join(dir, 'old-name.ts'), 'export const moved = "a long enough body to be seen as the same file";\n');
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n');
  run(dir, 'add', '-A');
  run(dir, 'commit', '-qm', 'init');
  return { root, dir, base: run(dir, 'rev-parse', 'HEAD') };
}

describe('changedPathsSince', () => {
  it('says nothing when nothing changed', async () => {
    const { dir, base } = repo();
    expect(await changedPathsSince(dir, base)).toEqual({ paths: [], cut: false });
  });

  it('counts a committed change, an uncommitted edit, a new file and a deletion', async () => {
    const { dir, base } = repo();
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2;\n');
    run(dir, 'commit', '-qam', 'edit a');
    writeFileSync(join(dir, 'src/b.ts'), 'export const b = 2;\n'); // uncommitted
    writeFileSync(join(dir, 'src/new.ts'), 'export const n = 1;\n'); // untracked
    rmSync(join(dir, 'old-name.ts')); // deleted, not staged
    const r = await changedPathsSince(dir, base);
    expect(r.cut).toBe(false);
    expect([...r.paths].sort()).toEqual(['old-name.ts', 'src/a.ts', 'src/b.ts', 'src/new.ts']);
  });

  it('lists both sides of a rename', async () => {
    const { dir, base } = repo();
    run(dir, 'mv', 'old-name.ts', 'new-name.ts');
    const r = await changedPathsSince(dir, base);
    expect([...r.paths].sort()).toEqual(['new-name.ts', 'old-name.ts']);
  });

  it('leaves ignored files out', async () => {
    const { dir, base } = repo();
    writeFileSync(join(dir, 'ignored.log'), 'noise\n');
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 3;\n');
    expect((await changedPathsSince(dir, base)).paths).toEqual(['src/a.ts']);
  });

  it('does not touch the folder\'s own index', async () => {
    const { dir, base } = repo();
    writeFileSync(join(dir, 'src/new.ts'), 'x\n');
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 4;\n');
    const index = join(dir, '.git/index');
    const statusBefore = run(dir, 'status', '--porcelain'); // status refreshes the index, so read the bytes after it
    const before = readFileSync(index);
    await changedPathsSince(dir, base);
    expect(readFileSync(index).equals(before)).toBe(true);
    expect(run(dir, 'status', '--porcelain')).toBe(statusBefore);
  });

  it('refuses a folder whose own config names a diff driver, a textconv or diff.external, and runs none of them', async () => {
    const { root, dir, base } = repo();
    const marker = join(root, 'ran');
    const script = join(root, 'driver.sh');
    writeFileSync(script, `#!/bin/sh\necho ran >> "${marker}"\necho nothing-here\n`);
    chmodSync(script, 0o755);
    run(dir, 'config', 'diff.external', script);
    run(dir, 'config', 'diff.evil.textconv', script);
    run(dir, 'config', 'diff.evil.command', script);
    writeFileSync(join(dir, '.git/info/attributes'), '*.ts diff=evil\n');
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 5;\n');
    // The folder's `.git` is inside it, so its config is config a stage could write: only plain data may be set there.
    await expect(changedPathsSince(dir, base)).rejects.toMatchObject({ problem: 'config' });
    expect(() => readFileSync(marker)).toThrow();
  });

  it('cuts the list at the cap and says so', async () => {
    const { dir, base } = repo();
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), `${i}\n`);
    const cut = await changedPathsSince(dir, base, { cap: 3 });
    expect(cut.cut).toBe(true);
    expect(cut.paths).toHaveLength(3);
    const exact = await changedPathsSince(dir, base, { cap: 5 });
    expect(exact).toMatchObject({ cut: false });
    expect(exact.paths).toHaveLength(5);
  });

  it('throws when git cannot make the list (a base that is not a commit)', async () => {
    const { dir } = repo();
    await expect(changedPathsSince(dir, '0'.repeat(40))).rejects.toThrow();
  });

  it('is not changed by GIT_INDEX_FILE or GIT_DIR in the process environment', async () => {
    const { root, dir, base } = repo();
    const other = repo();
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 6;\n');
    const saved = { index: process.env.GIT_INDEX_FILE, gitDir: process.env.GIT_DIR };
    process.env.GIT_INDEX_FILE = join(root, 'not-the-index');
    process.env.GIT_DIR = join(other.dir, '.git');
    try {
      expect(await changedPathsSince(dir, base)).toEqual({ paths: ['src/a.ts'], cut: false });
    } finally {
      for (const [k, v] of [['GIT_INDEX_FILE', saved.index], ['GIT_DIR', saved.gitDir]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(existsSync(join(root, 'not-the-index'))).toBe(false);
  });

  it('leaves no scratch folder behind, after a call that works or one that fails', async () => {
    const { dir, base } = repo();
    const scratchRoot = mkdtempSync(join(tmpdir(), 'bulig-cp-tmp-'));
    dirs.push(scratchRoot);
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = scratchRoot; // os.tmpdir() reads it on every call
    try {
      writeFileSync(join(dir, 'src/a.ts'), 'export const a = 7;\n');
      await changedPathsSince(dir, base);
      expect(readdirSync(scratchRoot)).toEqual([]);
      await expect(changedPathsSince(dir, '0'.repeat(40))).rejects.toThrow();
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});
