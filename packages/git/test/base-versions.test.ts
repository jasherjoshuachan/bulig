import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ChangesError, baseVersions, pinGitDir } from '../src/index.ts';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=S', '-c', 'user.email=s@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
const repo = (format = 'sha1') => {
  const dir = mkdtempSync(join(tmpdir(), 'bulig-base-'));
  dirs.push(dir);
  git(dir, 'init', '-q', `--object-format=${format}`);
  mkdirSync(join(dir, 'a', 'b'), { recursive: true });
  writeFileSync(join(dir, 'a', 'b', 'deep.txt'), 'deep\n');
  writeFileSync(join(dir, 'a', 'other.txt'), 'other\n');
  writeFileSync(join(dir, 'top.txt'), 'top\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
};
const read = async (dir: string, ...paths: string[]) => (await baseVersions(await pinGitDir(dir), git(dir, 'rev-parse', 'HEAD'), paths.map((p) => Buffer.from(p)))).map(String);
/** Puts `body` in the repository under the id of another object. */
const forge = (dir: string, id: string, type: string, body: Buffer) => {
  const file = join(dir, '.git', 'objects', id.slice(0, 2), id.slice(2));
  rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
};

describe('baseVersions', () => {
  it.each(['sha1', 'sha256'])('reads the named files and the names of the folders on the way (%s)', async (format) => {
    const dir = repo(format);
    expect(await read(dir, 'a/b/deep.txt', 'top.txt', 'a/b/deep.txt', 'not/there.txt', 'a/b', 'top.txt/x')).toEqual(['a', 'top.txt', 'b', 'other.txt', 'deep.txt', 'top\n', 'deep\n']);
  });

  it.each(['HEAD:a/b/deep.txt', 'HEAD:a', 'HEAD^{tree}', 'HEAD'])('refuses a base whose %s was written over', async (name) => {
    const dir = repo();
    const pin = await pinGitDir(dir);
    const base = git(dir, 'rev-parse', 'HEAD');
    const id = git(dir, 'rev-parse', name);
    const type = git(dir, 'cat-file', '-t', id);
    const body = execFileSync('git', ['cat-file', type, id], { cwd: dir });
    const at = body.length - 1;
    body[at] = body[at]! ^ 1;
    forge(dir, id, type, body);
    await expect(baseVersions(pin, base, [Buffer.from('a/b/deep.txt')])).rejects.toThrow(ChangesError);
  });

  it('refuses a base that is not a full commit id', async () => {
    const dir = repo();
    const pin = await pinGitDir(dir);
    for (const base of ['HEAD', git(dir, 'rev-parse', '--short', 'HEAD'), git(dir, 'rev-parse', 'HEAD^{tree}'), '0'.repeat(40)]) await expect(baseVersions(pin, base, [])).rejects.toThrow(ChangesError);
  });
});
