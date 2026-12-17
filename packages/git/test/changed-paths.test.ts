import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changedPathsSince } from '../src/index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

/** A repo with three tracked files and one commit; `base` is that commit. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'bulig-cp-'));
  dirs.push(root);
  const dir = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  run(dir, 'config', 'user.email', 't@example.com');
  run(dir, 'config', 'user.name', 'T');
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

  it('is not changed by a diff driver, a textconv or diff.external in the folder\'s own config', async () => {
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
    const r = await changedPathsSince(dir, base);
    expect(r.paths).toEqual(['src/a.ts']);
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
});
