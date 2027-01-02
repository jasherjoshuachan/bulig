import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@bulig/core';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import { createCliChannel, format } from '../src/index.ts';

const dirs: string[] = [];
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ev = (type: string, payload: unknown, jobId = 'abcdef1234567890'): BuligEvent => ({
  id: 'e', type, payload, jobId, source: 'test', at: '2026-01-01T00:00:00Z',
});

describe('format: stage.checked', () => {
  it('says nothing when every claim was backed, and lists the unverified ones otherwise', () => {
    expect(format(ev('stage.checked', { stage: 'test', unverified: [], evidenceSummary: 'Evidence this turn: 1 read' }))).toBeUndefined();
    const out = format(ev('stage.checked', { stage: 'test', unverified: ['Unverified: no record of a test run this turn ("tests pass")'], evidenceSummary: 'Evidence this turn: no tool calls recorded' }))!;
    expect(out[0]).toBe('[abcdef12] test: claims with no evidence (Evidence this turn: no tool calls recorded)');
    expect(out[1]).toBe('[abcdef12]   Unverified: no record of a test run this turn ("tests pass")');
  });
});

describe('format', () => {
  it('prints short, one-line messages with the job tag', () => {
    expect(format(ev('job.status', { from: 'running', to: 'awaiting_approval' }))).toEqual(['[abcdef12] job awaiting approval']);
    expect(format(ev('stage.requested', { stage: 'build', model: 'sonnet', mode: 'edit' }))).toEqual([
      '[abcdef12] build: started (sonnet, edit)',
    ]);
    expect(format(ev('stage.completed', { stage: 'review', costUsd: 0.1234, sessionId: 'sess-123456789' }))).toEqual([
      '[abcdef12] review: done $0.1234 session sess-123',
    ]);
    expect(format(ev('stage.failed', { stage: 'build', error: 'boom' }))).toEqual(['[abcdef12] build: FAILED boom']);
    expect(format(ev('pr.opened', { url: 'https://x/pull/3', number: 3, headSha: '1234567890' }))).toEqual([
      '[abcdef12] PR opened: https://x/pull/3 (head 12345678)',
    ]);
    expect(format(ev('pr.merged', { number: 3 }))).toEqual(['[abcdef12] PR merged (#3)']);
    expect(format(ev('merge.refused', { reason: 'checks pending: ci' }))).toEqual(['[abcdef12] merge refused: checks pending: ci']);
    expect(format(ev('pipeline.failed', { reason: 'review still failing' }))).toEqual(['[abcdef12] job failed: review still failing']);
    expect(format(ev('pipeline.failed', { reason: 'review still failing', unfinished: 'https://example.test/pull/1' }))).toEqual(['[abcdef12] job failed: review still failing', '[abcdef12]   the work so far, NOT ready to merge: https://example.test/pull/1']);
    expect(format(ev('pipeline.failed', { reason: 'no', facts: ['SCREEN: jwt', 7] }))).toEqual(['[abcdef12] job failed: no', '[abcdef12]   SCREEN: jwt']);
    expect(format(ev('pr.opened', { url: 'https://example.test/pull/1', headSha: 'abc1234', draft: true }))).toEqual(['[abcdef12] PR opened, NOT ready to merge: https://example.test/pull/1 (head abc1234)']);
  });

  it('a merge approval prints every file warning, however many', () => {
    const facts = Array.from({ length: 30 }, (_, i) => `Changed without your approval: f${i}.ts`);
    const text = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'merge', summary: 's', facts }))!.join('\n');
    expect(text).toContain('Changed without your approval: f29.ts');
  });

  it('a plan approval lists the files the job may change, and a failure names the files outside the scope', () => {
    const card = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'plan', summary: 'PLAN\nstep one', scope: ['README.md', 'src/*.ts'] }))!;
    const text = card.join('\n');
    expect(text).toContain('files this job may change');
    expect(text).toContain('- README.md');
    expect(text).toContain('- src/*.ts');
    const many = Array.from({ length: 60 }, (_, i) => `docs/f${i}.md`);
    const long = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'plan', summary: 'p', scope: many }))!.join('\n');
    expect(long).toContain('- docs/f59.md');
    expect(long).not.toMatch(/and \d+ more/);
    const failed = format(ev('pipeline.failed', { reason: 'build left files outside the approved scope', outOfScope: ['test-results/.last-run.json'] }))!;
    expect(failed.join('\n')).toContain('outside the approved scope: test-results/.last-run.json');
  });

  it('an approval request shows the summary and the exact commands, naming its stage', () => {
    const lines = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'plan', stageId: 'stage-7', summary: 'PLAN\nstep one' }))!;
    expect(lines[0]).toBe('[abcdef12] approval needed: plan');
    expect(lines.join('\n')).toContain('| step one');
    expect(lines.join('\n')).toContain('bulig approve abcdef1234567890 plan stage-7');
    expect(lines.join('\n')).toContain('bulig deny abcdef1234567890 stage-7');
  });

  it('an approval request that names no stage prints no commands and says where to look', () => {
    const text = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'merge', summary: 'REVIEW' }))!.join('\n');
    expect(text).not.toContain('bulig approve');
    expect(text).not.toContain('bulig deny');
    expect(text).toContain('this request names no approval stage, so no command is printed. See the open stage with: bulig history abcdef1234567890');
  });

  it('says nothing for events it does not know', () => {
    expect(format(ev('job.created', {}))).toBeUndefined();
  });
});

function boot(grants: string[], channel = createCliChannel({ write: () => {} }), extra: ReturnType<typeof definePlugin>[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'bulig-cli-ch-'));
  dirs.push(dir);
  const k = createKernel({
    dbPath: join(dir, 'db.sqlite'),
    plugins: [channel.plugin, ...extra],
    enabled: ['channel-cli', ...extra.map((p) => p.manifest.name)],
    grants: { 'channel-cli': grants },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  kernels.push(k);
  return { k, channel };
}

describe('channel-cli plugin', () => {
  it('prints what the kernel and other plugins announce', async () => {
    const lines: string[] = [];
    const src = definePlugin({
      manifest: { name: 'src', version: '0.1.0', sdk: '1', description: 's', subscribes: ['kernel.started'], emits: ['stage.requested', 'pr.opened'] },
      register(ctx) {
        ctx.on('kernel.started', () => void 0);
        (src as unknown as { emit: typeof ctx.emit }).emit = ctx.emit;
      },
    });
    const { k, channel } = boot(['channel.send:terminal', 'approval.grant'], createCliChannel({ write: (l) => lines.push(l) }), [src]);
    await k.start();
    const job = await channel.submit({ repo: '/r', title: 'Add multiply', body: 'details' });
    expect((await k.jobs.get(job.id))!.body).toBe('details');
    (await k.jobs.setStatus(job.id, 'running'));
    (src as unknown as { emit: (t: string, p: unknown, j: string) => void }).emit('stage.requested', { stage: 'plan', model: 'opus', mode: 'readonly' }, job.id);
    await k.bus.idle();
    expect(lines).toEqual([`[${job.id.slice(0, 8)}] job running`, `[${job.id.slice(0, 8)}] plan: started (opus, readonly)`]);
  });

  it('only prints the chosen job when asked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-cli-ch-'));
    dirs.push(dir);
    const dbPath = join(dir, 'db.sqlite');
    const make = (channel: ReturnType<typeof createCliChannel>) =>
      createKernel({
        dbPath,
        plugins: [channel.plugin],
        enabled: ['channel-cli'],
        grants: { 'channel-cli': ['channel.send:terminal', 'approval.grant'] },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
    const first = make(createCliChannel({ write: () => {} }));
    await first.start();
    const a = (await first.jobs.create({ repo: '/r', title: 'a' }));
    const b = (await first.jobs.create({ repo: '/r', title: 'b' }));
    await first.stop();

    const lines: string[] = [];
    const second = make(createCliChannel({ write: (l) => lines.push(l), onlyJob: b.id }));
    kernels.push(second);
    await second.start();
    (await second.jobs.setStatus(a.id, 'running'));
    (await second.jobs.setStatus(b.id, 'running'));
    expect(lines).toEqual([`[${b.id.slice(0, 8)}] job running`]);
  });

  it('grant and deny become approval events for the job', async () => {
    const { k, channel } = boot(['channel.send:terminal', 'approval.grant']);
    await k.start();
    const job = await channel.submit({ repo: '/r', title: 't' });
    channel.grant(job.id, 'plan', 'stage-1');
    channel.deny(job.id, 'stage-2');
    const mine = (await k.history(job.id)).filter((e) => e.source === 'channel-cli');
    expect(mine.map((e) => e.type)).toEqual(['approval.granted', 'approval.denied']);
    expect(mine[0]!.payload).toEqual({ jobId: job.id, kind: 'plan', stageId: 'stage-1' });
    expect(mine[1]!.payload).toEqual({ jobId: job.id, stageId: 'stage-2' });
  });

  it('starts without approval.grant, prints only, and refuses to grant or deny', async () => {
    const lines: string[] = [];
    const { k, channel } = boot(['channel.send:terminal'], createCliChannel({ write: (l) => lines.push(l) }));
    await k.start();
    const job = await channel.submit({ repo: '/r', title: 't' });
    await k.jobs.setStatus(job.id, 'running');
    expect(lines).toEqual([`[${job.id.slice(0, 8)}] job running`]);
    expect(() => channel.grant(job.id, 'plan', 'stage-1')).toThrow(/does not grant it approval\.grant/);
    expect(() => channel.deny(job.id, 'stage-1')).toThrow(/does not grant it approval\.grant/);
    expect((await k.history(job.id)).filter((e) => e.source === 'channel-cli')).toEqual([]);
  });

  it('will not start without channel.send:terminal granted', async () => {
    const { k } = boot([]);
    await expect(k.start()).rejects.toThrow(/channel\.send:terminal/);
  });

  it('refuses submit before it is started', () => {
    expect(() => createCliChannel().submit({ repo: '/r', title: 't' })).toThrow(/not started/);
  });
});

describe('format: Eyes (ADR 0015)', () => {
  const M = 'c'.repeat(40);
  it('a revert approval names the merged PR and merge commit, says it never merges, and prints approve with kind revert', () => {
    const lines = format(ev('approval.requested', { jobId: 'abcdef1234567890', kind: 'revert', stageId: 'stage-9', url: 'https://example.test/pull/7', headSha: M, summary: 'live check failed' }))!;
    expect(lines).toContain('[abcdef12]   merged PR https://example.test/pull/7, merge commit cccccccc');
    expect(lines).toContain('[abcdef12]   approve opens a revert PR and never merges it; deny keeps the change');
    expect(lines).toContain('[abcdef12]   approve: bulig approve abcdef1234567890 revert stage-9');
    expect(lines).toContain('[abcdef12]   deny:    bulig deny abcdef1234567890 stage-9');
  });

  it('prints deploy, live check and revert lines, and nothing for the requests', () => {
    expect(format(ev('deploy.done', { sha: M, deployedSha: M, via: 'exact' }))).toEqual(['[abcdef12] deployed: cccccccc is live']);
    expect(format(ev('deploy.failed', { kind: 'failed', reason: 'build failed' }))).toEqual(['[abcdef12] deploy FAILED: build failed']);
    expect(format(ev('deploy.failed', { kind: 'timeout', reason: 'r' }))).toEqual(['[abcdef12] deploy not confirmed (timeout): r']);
    expect(format(ev('live.passed', { results: [{}] }))).toEqual(['[abcdef12] live check passed (1 URLs)']);
    expect(format(ev('live.failed', { kind: 'failing', reason: 'down', results: [] }))).toEqual(['[abcdef12] live check FAILED: down']);
    expect(format(ev('revert.opened', { url: 'https://example.test/pull/9' }))).toEqual(['[abcdef12] revert PR opened: https://example.test/pull/9 (not merged: merge it on GitHub once its checks pass)']);
    expect(format(ev('revert.failed', { error: 'conflicts', conflicts: ['a.txt'] }))).toEqual(['[abcdef12] revert PR not opened: conflicts (revert by hand)', '[abcdef12]   conflict: a.txt']);
    expect(format(ev('deploy.requested', { source: 'github' }))).toBeUndefined();
    expect(format(ev('live.requested', {}))).toBeUndefined();
  });
});
