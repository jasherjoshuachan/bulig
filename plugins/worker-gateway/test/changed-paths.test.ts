import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Job } from '@bulig/plugin-sdk';
import { diffAgainst } from '../src/workspace.ts';
import { ADAPTERS, addWorktree, bootGateway, git, makeDriver, makeWorld, post, TOKENS } from './support.ts';

// ADR 0012: the kernel lists the files the job changed, and puts the list on stage.completed. A worker cannot write that field.

const sqlite = ADAPTERS.find((a) => a.name === 'SqliteStore')!;

async function rig() {
  const world = makeWorld();
  const driver = makeDriver();
  const boot = await bootGateway(await sqlite.open(), { plugins: [driver.plugin] });
  const newJob = async (): Promise<{ job: Job; cwd: string }> => {
    const job = await boot.k.jobs.create({ repo: world.repo, title: 'A job' });
    return { job, cwd: addWorktree(world.repo, job.id) };
  };
  const take = async () => {
    for (let i = 0; i < 6; i++) {
      const res = await post(boot.url, '/claim', TOKENS.mac, { workerId: 'mac', slots: 2 });
      if (res.status !== 204) return res.json;
    }
    throw new Error('nothing was handed out');
  };
  const completed = () => driver.events.filter((e) => e.type === 'stage.completed');
  return { ...boot, world, driver, newJob, take, completed };
}

/** A patch that adds files, made by git itself in the worker's clone. */
async function patchOf(clone: string, files: Record<string, string>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(clone, path, '..'), { recursive: true });
    writeFileSync(join(clone, path), content);
  }
  const patch = await diffAgainst(clone, 'HEAD', 1 << 20);
  git(clone, 'checkout', '-q', '--', '.');
  git(clone, 'clean', '-fdq');
  return patch.toString('base64');
}

describe('stage.completed carries the kernel\'s list of changed files', () => {
  it('after a patch, the list holds earlier work and the patch (committed, edited and new files)', async () => {
    const r = await rig();
    const { job, cwd } = await r.newJob();
    writeFileSync(join(cwd, 'committed.txt'), 'one\n');
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'earlier stage');
    writeFileSync(join(cwd, 'README.md'), 'hi, edited\n');
    const stageId = await r.driver.ask(job, cwd, 'build', 'edit');
    const got = await r.take();
    const patch = await patchOf(r.world.clone, { 'src/multiply.js': 'export const multiply = (a, b) => a * b;\n' });
    const res = await post(r.url, '/result', TOKENS.mac, { stageId, attempt: 1, generation: got.generation, outcome: 'completed', output: { result: 'built' }, patch });
    expect(res.status).toBe(200);
    const payload = r.completed()[0]!.payload as { changedPaths?: string[]; changedPathsCut?: boolean };
    expect([...payload.changedPaths!].sort()).toEqual(['README.md', 'committed.txt', 'src/multiply.js']);
    expect(payload.changedPathsCut).toBeUndefined();
  });

  it('a read-only stage that sends no patch gets the job\'s work so far; a plan stage with nothing done gets an empty list', async () => {
    const r = await rig();
    const empty = await r.newJob();
    const planId = await r.driver.ask(empty.job, empty.cwd, 'plan', 'readonly');
    const planGot = await r.take();
    await post(r.url, '/result', TOKENS.mac, { stageId: planId, attempt: 1, generation: planGot.generation, outcome: 'completed', output: { result: 'a plan' } });
    expect((r.completed()[0]!.payload as { changedPaths?: string[] }).changedPaths).toEqual([]);

    const worked = await r.newJob();
    writeFileSync(join(worked.cwd, 'earlier.txt'), 'built before\n');
    const reviewId = await r.driver.ask(worked.job, worked.cwd, 'review', 'readonly');
    const reviewGot = await r.take();
    await post(r.url, '/result', TOKENS.mac, { stageId: reviewId, attempt: 1, generation: reviewGot.generation, outcome: 'completed', output: { result: 'VERDICT: PASS' } });
    expect((r.completed()[1]!.payload as { changedPaths?: string[] }).changedPaths).toEqual(['earlier.txt']);
  });

  it('a worker cannot write the field: changedPaths in its output is refused, and the event carries only the kernel\'s list', async () => {
    const r = await rig();
    const { job, cwd } = await r.newJob();
    const stageId = await r.driver.ask(job, cwd, 'review', 'readonly');
    const got = await r.take();
    const forged = { stageId, attempt: 1, generation: got.generation, outcome: 'completed', output: { result: 'VERDICT: PASS', changedPaths: ['src/never-touched.ts'], changedPathsCut: true } };
    const refused = await post(r.url, '/result', TOKENS.mac, forged);
    expect(refused.status).toBe(400);
    expect(r.completed()).toHaveLength(0);
    const ok = await post(r.url, '/result', TOKENS.mac, { ...forged, output: { result: 'VERDICT: PASS' } });
    expect(ok.status).toBe(200);
    const payload = r.completed()[0]!.payload as { changedPaths?: string[]; changedPathsCut?: boolean };
    expect(payload.changedPaths).toEqual([]);
    expect(payload.changedPathsCut).toBeUndefined();
  });

  it('when the kernel cannot list the files, the field is left out and the stage still completes', async () => {
    const r = await rig();
    const { job, cwd } = await r.newJob();
    const stageId = await r.driver.ask(job, cwd, 'review', 'readonly');
    const got = await r.take();
    // The folder's HEAD points at a branch with no commit, so git cannot read a tree from it.
    git(cwd, 'checkout', '-q', '--orphan', 'unborn');
    const res = await post(r.url, '/result', TOKENS.mac, { stageId, attempt: 1, generation: got.generation, outcome: 'completed', output: { result: 'VERDICT: PASS' } });
    expect(res.status).toBe(200);
    expect(r.completed()).toHaveLength(1);
    const payload = r.completed()[0]!.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ stage: 'review', ok: true, workerId: 'mac' });
    expect('changedPaths' in payload).toBe(false);
    expect('changedPathsCut' in payload).toBe(false);
  });
});
