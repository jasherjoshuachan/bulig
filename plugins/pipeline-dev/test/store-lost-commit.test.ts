import { afterEach, expect, it } from 'vitest';
import { PostgresStore } from '@bulig/core';
import { relay, type Loss } from '../../../packages/core/test/pg-relay.ts';
import { describePg, usePgServer } from '../../../packages/core/test/pg-throwaway.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, openApproval, type Sent } from './harness.ts';

// A kernel gives up on its store when the answer to a COMMIT is lost, because the write may or may not be there (ADR 0027). It ends, and
// the next one has only the record to go by. Here that happens at one write of a job, both ways, and the next kernel must finish the job
// with no stage left running and no step passed twice. A step whose answer was lost is asked for again, once, as after any crash
// (ADR 0010): resume closes what was running and does not look for an answer in the log. Every other step is asked for once.

const PASS = 'All good.\nVERDICT: PASS';
const LEASE = { leaseTtlMs: 60_000, leaseHeartbeatMs: 10_000, leaseWaitMs: 5_000 };
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => Promise<boolean> | boolean, what: string) => {
  const end = Date.now() + 20_000;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await nap(20);
  }
};

/** What is asked of the worker and of GitHub for one whole job. */
const ONCE = { stage: 6, commit: 3, pr: 1, merge: 1 };
/** The write whose COMMIT is lost: what its statement holds, and what is asked for once more because its answer was in that write. */
const WRITES: Record<string, { marks: string[]; again?: Partial<typeof ONCE> }> = {
  'the job is made': { marks: ['INSERT INTO jobs'] },
  'plan is opened': { marks: ['INSERT INTO stages', 'plan'] },
  'plan is asked for': { marks: ['stage.requested', '"plan"'] },
  'plan is answered': { marks: ['stage.completed', '"plan"'], again: { stage: 1 } },
  'the plan question is asked': { marks: ['approval.requested', '"plan"'] },
  'build is asked for': { marks: ['stage.requested', '"build"'] },
  'build is answered': { marks: ['stage.completed', '"build"'], again: { stage: 1 } },
  'the commit of build is reported': { marks: ['commit.done'], again: { stage: 1, commit: 1 } },
  'the PR is asked for': { marks: ['pr.requested'] },
  'the PR is reported': { marks: ['pr.opened'], again: { pr: 1 } },
  'the merge is asked for': { marks: ['merge.requested'] },
  'the merge is reported': { marks: ['pr.merged'], again: { merge: 1 } },
};

describePg('a COMMIT of a job is lost, and the next kernel carries on', { timeout: 60_000 }, () => {
  const server = usePgServer();
  const undo: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const u of undo.splice(0).reverse()) await u();
  });

  for (const [write, { marks, again }] of Object.entries(WRITES)) {
    for (const loss of ['landed', 'not landed'] as Loss[]) {
      it(`as ${write} (${loss})`, async () => {
        const db = await server().newDatabase();
        undo.push(() => db.drop());
        const via = await relay(db.url);
        undo.push(() => via.close());
        const github: { type: string; payload: unknown }[] = [];
        const worker: Sent[] = [];
        const start = async (url: string) => {
          const human = fakeHuman();
          let broken = '';
          const k = boot(newDb(), [fakeWorker({ test: PASS, review: PASS }, worker), fakeGithub(github), human.plugin], {}, { store: await PostgresStore.open(url), ...LEASE, onStoreBroken: (r) => void (broken = r) });
          await k.start();
          const asked = new Set<string>();
          /** Say yes to the question that is open, once per question, as a person does who looks at the job. */
          const answer = async (jobId: string) => {
            const stage = (await k.jobs.stages(jobId)).find((s) => s.name.startsWith('approve-') && s.status === 'running');
            if (!stage || asked.has(stage.id) || (await openApproval(k, jobId)) !== stage.id) return;
            asked.add(stage.id);
            human.grant(jobId, stage.name.slice(8), stage.id);
          };
          return { k, answer, broken: () => broken };
        };

        const one = await start(via.url);
        via.loseCommit(loss, ...marks);
        const made = await one.k.jobs.create({ repo: '/repo', title: 'T', body: 'x' }).catch(() => undefined);
        await until(async () => {
          if (made && !one.broken()) await one.answer(made.id).catch(() => {});
          return one.broken() !== '';
        }, 'the first kernel to give up');
        expect(via.lost).toBe(true);
        await one.k.stop();

        const two = await start(db.url);
        const [job] = await two.k.jobs.list();
        if (write === 'the job is made' && loss === 'not landed') return expect(job).toBeUndefined(); // nobody was told it exists
        await until(async () => {
          await two.answer(job!.id);
          return ['done', 'failed'].includes((await two.k.jobs.get(job!.id))!.status);
        }, 'the job to end');
        await two.k.bus.idle();

        expect((await two.k.jobs.get(job!.id))!.status).toBe('done');
        const stages = await two.k.jobs.stages(job!.id);
        expect(stages.filter((s) => s.status === 'running')).toEqual([]);
        // Every step ended well once. The one that was cut off is there too, closed as interrupted.
        const passed = stages.filter((s) => s.status === 'passed' && s.name !== 'reset').map((s) => s.name);
        expect(new Set(passed).size).toBe(passed.length);
        const cut = stages.filter((s) => s.status !== 'passed');
        expect(cut.every((s) => (s.output as { interrupted?: boolean }).interrupted)).toBe(true);
        expect(cut.length).toBeLessThanOrEqual(1);
        // A stage attempt is asked for once, so no two workers have the same one.
        const ids = worker.map((s) => (s as { stageId?: string }).stageId);
        expect(new Set(ids).size).toBe(ids.length);
        const asked = (type: string) => github.filter((g) => g.type === type).length;
        const plus = (k: keyof typeof ONCE) => ONCE[k] + (again?.[k] ?? 0);
        expect({ stage: worker.length, commit: asked('commit.requested'), pr: asked('pr.requested'), merge: asked('merge.requested') }).toEqual({ stage: plus('stage'), commit: plus('commit'), pr: plus('pr'), merge: plus('merge') });
      });
    }
  }
});
