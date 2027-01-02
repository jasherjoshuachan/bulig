import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { git, gitConfigEnv, pinGitDir, stageChanges } from '../src/index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const plain = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

/** Three commits: a base, one that adds evil.sh, and one that deletes it and adds new.txt, so only the history still holds it. */
function history() {
  const dir = mkdtempSync(join(tmpdir(), 'bulig-forged-'));
  dirs.push(dir);
  plain(dir, 'init', '-q', '-b', 'main');
  const commit = (file: string) => {
    writeFileSync(join(dir, file), `${file}\n`);
    plain(dir, 'add', '-A');
    plain(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', file);
    return plain(dir, 'rev-parse', 'HEAD');
  };
  const base = commit('a.txt');
  const evil = commit('evil.sh');
  rmSync(join(dir, 'evil.sh'));
  return { dir, base, evil, head: commit('new.txt') };
}
type History = ReturnType<typeof history>;

/** info/grafts: the last commit's parent is the base. */
function graft({ dir, base, head }: History) {
  const file = join(dir, '.git/info/grafts');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${head} ${base}\n`);
}

/** The commit-graph cache, rewritten to say that the last commit's parent is the base. */
function forgeCommitGraph({ dir, base, head }: History) {
  plain(dir, '-c', 'commitGraph.generationVersion=1', 'commit-graph', 'write', '--reachable');
  const file = join(dir, '.git/objects/info/commit-graph');
  const b = readFileSync(file);
  const chunk = (name: string) => {
    for (let i = 0; i < b[6]!; i++) if (b.toString('latin1', 8 + 12 * i, 12 + 12 * i) === name) return Number(b.readBigUInt64BE(12 + 12 * i));
    throw new Error(`no ${name} chunk`);
  };
  const ids = chunk('OIDL');
  const at = (sha: string) => [0, 1, 2].findIndex((i) => b.toString('hex', ids + 20 * i, ids + 20 * (i + 1)) === sha);
  b.writeUInt32BE(at(base), chunk('CDAT') + 36 * at(head) + 20);
  createHash('sha1').update(b.subarray(0, -20)).digest().copy(b, b.length - 20);
  chmodSync(file, 0o644);
  writeFileSync(file, b);
}

describe.each([['info/grafts', graft], ['a forged commit-graph', forgeCommitGraph]])('history a stage falsified with %s', (_name, forge) => {
  it('control: plain git leaves the hidden commit out', () => {
    const h = history();
    forge(h);
    expect(plain(h.dir, 'rev-list', h.head, '--not', h.base).split('\n')).toEqual([h.head]);
  });

  it('the kernel reads the real parents: the secret screen sees every commit, on both of its reads', async () => {
    const h = history();
    forge(h);
    const pin = await pinGitDir(h.dir);
    for (const commitsOnly of [false, true]) {
      const seen = await stageChanges(pin, h.base, { head: h.head, commitsOnly });
      expect(seen.commits).toHaveLength(2);
      expect(seen.files.map(String)).toContain('evil.sh');
      if (commitsOnly) expect(seen.objects!.map(String)).toContain('evil.sh\n');
    }
  });

  it('a git that another program starts (gh) reads the real parents too', () => {
    const h = history();
    forge(h);
    const out = execFileSync('git', ['rev-list', h.head, '--not', h.base], { cwd: h.dir, encoding: 'utf8', env: { PATH: process.env.PATH, ...gitConfigEnv() } });
    expect(out.trim().split('\n')).toEqual([h.head, h.evil]);
  });
});

it('a kernel git call prints no hint about the grafts file, which would end up in the text of an error', async () => {
  const h = history();
  expect((await git(h.dir, ['log', '--oneline'])).stderr).toBe('');
});
