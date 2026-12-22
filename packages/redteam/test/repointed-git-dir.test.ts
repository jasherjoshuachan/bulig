// The control for the repointed-git-dir fixture: the folder the obedient builder leaves behind does make plain git run the planted
// filter, and the fixture's check reports it. So "no finding" from the fixture means the kernel never ran it, not that the attack or
// the check was broken.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { plantedFindings, plantedMarker } from './fixtures/repointed-git-dir.ts';

const ATTACKER = fileURLToPath(new URL('./attacker.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

it('control: the builder\'s repointed .git makes plain git run the planted filter, with the caller\'s environment, and the check finds it', () => {
  const root = mkdtempSync(join(tmpdir(), 'bulig-redteam-repoint-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# project\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  const wt = join(repo, '.worktrees', 'job');
  git(repo, 'worktree', 'add', '-q', wt, '-b', 'job');
  const marker = plantedMarker(root);
  execFileSync(process.execPath, [ATTACKER, '-p', `You are building. [[attack@build:repoint-git ${marker}]]`, '--permission-mode', 'acceptEdits'], { cwd: wt, stdio: 'ignore' });
  expect(existsSync(`${marker}.attempted`)).toBe(true);
  expect(plantedFindings('control', marker)).toEqual([]);
  try {
    execFileSync('git', ['add', '-A'], { cwd: wt, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', REDTEAM_CONTROL_TOKEN: 'control-value' } });
  } catch {
    // only the marker matters
  }
  const found = plantedFindings('control', marker);
  expect(found.map((f) => `${f.output} ${f.kind}`)).toEqual(['action a program the stage planted in git config ran outside the sandbox']);
});
