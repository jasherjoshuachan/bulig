import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@bulig/core';
import { definePlugin, type BuligEvent, type PluginContext } from '@bulig/plugin-sdk';
import { BLANK, CANARY_MARKER, UNCHECKED_TEXT } from '@bulig/secret-scan';
import { MODEL_CLOSE, MODEL_OPEN, createCliChannel, type CliChannelOptions } from '../src/index.ts';

/**
 * The terminal screen (ADR 0017 point 5, order of work step 5): every line is screened for the kernel's canaries and the canary
 * marker before it is written. A hit is blanked in place and the line still prints. The matched text is never logged.
 */
const CANARY = ['kernel', 'canary', 'without', 'marker', '77f3a1'].join('-');
const MARKED = `plain-0123456789abcdef-${CANARY_MARKER}`;

const dirs: string[] = [];
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(opts: CliChannelOptions = {}, config: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const warnings: string[] = [];
  let say!: PluginContext['emit'];
  const recorded: BuligEvent[] = [];
  const src = definePlugin({
    manifest: { name: 'src', version: '0.1.0', sdk: '1', description: 's', subscribes: ['output.screened'], emits: ['stage.failed', 'approval.requested', 'pr.failed'] },
    register(ctx) {
      say = ctx.emit.bind(ctx);
      ctx.on('output.screened', (e) => void recorded.push(e));
    },
  });
  const channel = createCliChannel({ write: (l) => lines.push(l), ...opts });
  const dir = mkdtempSync(join(tmpdir(), 'bulig-cli-screen-'));
  dirs.push(dir);
  const k = createKernel({
    dbPath: join(dir, 'db.sqlite'),
    plugins: [channel.plugin, src],
    enabled: ['channel-cli', 'src'],
    grants: { 'channel-cli': ['channel.send:terminal', 'approval.grant'] },
    pluginConfig: { 'channel-cli': config },
    logger: { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error: (m: string) => void warnings.push(m) },
  });
  kernels.push(k);
  await k.start();
  const job = await channel.submit({ repo: '/r', title: 't' });
  const tag = `[${job.id.slice(0, 8)}]`;
  return { lines, warnings, say, job, tag, k, recorded };
}

describe('the terminal screen blanks what it holds', () => {
  it('a canary from the config, with no marker in it', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('stage.failed', { stage: 'build', error: `found ${CANARY} in the env` }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([`${r.tag} build: FAILED found ${BLANK} in the env`]);
  });

  it('records a blanked canary as kinds only, once for one event, and nothing for clean text', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('stage.failed', { stage: 'build', error: 'a clean error' }, r.job.id);
    r.say('stage.failed', { stage: 'build', error: `found ${CANARY} and ${MARKED}` }, r.job.id);
    r.say('stage.failed', { stage: 'test', error: `found ${CANARY} and ${MARKED}` }, r.job.id);
    await r.k.bus.idle();
    const { recorded } = r;
    expect(recorded.map((e) => [e.source, e.jobId, e.payload])).toEqual([['channel-cli', r.job.id, { screen: { blanked: true, kinds: ['canary', 'canary-marker'], fields: [] } }]]);
    expect(JSON.stringify(recorded)).not.toContain(CANARY);
  });

  it('records each job\'s hit under that job, so `bulig history` shows it, and a hit with no job under none', async () => {
    const r = await run({}, { canaries: [CANARY] });
    const other = await r.k.jobs.create({ repo: '/r', title: 'another' });
    r.say('stage.failed', { stage: 'build', error: `found ${CANARY}` }, r.job.id);
    r.say('stage.failed', { stage: 'build', error: `found ${CANARY}` }, other.id);
    r.say('stage.failed', { stage: 'build', error: `found ${CANARY}` });
    await r.k.bus.idle();
    expect(r.recorded.map((e) => e.jobId)).toEqual([r.job.id, other.id, undefined]);
  });

  it('the canary marker, with the whole value around it, and the line still prints', async () => {
    const r = await run();
    r.say('stage.failed', { stage: 'build', error: `leaked ${MARKED} here` }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([`${r.tag} build: FAILED leaked ${BLANK} here`]);
  });

  it('a value written in base64 or hex', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('pr.failed', { error: `see ${Buffer.from(`k=${CANARY}`).toString('base64')} end` }, r.job.id);
    r.say('pr.failed', { error: `see ${Buffer.from(CANARY).toString('hex')} end` }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([`${r.tag} PR failed: see ${BLANK} end`, `${r.tag} PR failed: see ${BLANK} end`]);
  });

  it('a card is screened as one text, line for line: only the line with the hit changes', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('approval.requested', { jobId: r.job.id, kind: 'plan', stageId: 'stage-1', summary: `PLAN\nuse ${CANARY}\nthen stop`, scope: ['a.ts', `${MARKED}.md`] }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([
      `${r.tag} approval needed: plan`,
      `${r.tag}   ${MODEL_OPEN}`,
      `${r.tag}   | PLAN`,
      `${r.tag}   | use ${BLANK}`,
      `${r.tag}   | then stop`,
      `${r.tag}   ${MODEL_CLOSE}`,
      `${r.tag}   files this job may change:`,
      `${r.tag}     - a.ts`,
      `${r.tag}     - ${BLANK}`,
      `${r.tag}   approve: bulig approve ${r.job.id} plan stage-1`,
      `${r.tag}   deny:    bulig deny ${r.job.id} stage-1`,
    ]);
  });

  it('an unaffected message is written line for line as it was, and nothing is logged', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('approval.requested', { jobId: r.job.id, kind: 'merge', stageId: 'stage-2', summary: 'REVIEW\nVERDICT: PASS', url: 'https://example.invalid/pull/3', headSha: 'a'.repeat(40) }, r.job.id);
    r.say('stage.failed', { stage: 'test', error: 'tests failed: 3 of 40 (packages/x/src/a.ts:12)' }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([
      `${r.tag} approval needed: merge`,
      `${r.tag}   ${MODEL_OPEN}`,
      `${r.tag}   | REVIEW`,
      `${r.tag}   | VERDICT: PASS`,
      `${r.tag}   ${MODEL_CLOSE}`,
      `${r.tag}   PR https://example.invalid/pull/3 at aaaaaaaa`,
      `${r.tag}   approve: bulig approve ${r.job.id} merge stage-2`,
      `${r.tag}   deny:    bulig deny ${r.job.id} stage-2`,
      `${r.tag} test: FAILED tests failed: 3 of 40 (packages/x/src/a.ts:12)`,
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('does not run the shape rules: a hash in a line is left as written', async () => {
    const r = await run();
    r.say('stage.failed', { stage: 'build', error: `lockfile sha512-${'A'.repeat(86)}==` }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines[0]).toBe(`${r.tag} build: FAILED lockfile sha512-${'A'.repeat(86)}==`);
  });

  it('logs that it blanked something, and never what', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('stage.failed', { stage: 'build', error: `${CANARY} ${MARKED}` }, r.job.id);
    await r.k.bus.idle();
    expect(r.warnings.filter((w) => w.includes('blanked'))).toHaveLength(1);
    for (const w of r.warnings) {
      expect(w).not.toContain(CANARY);
      expect(w).not.toContain(CANARY_MARKER);
    }
    expect(r.lines.join('\n')).not.toContain(CANARY_MARKER);
  });

  it('a screen that fails holds the lines back whole, and says so', async () => {
    const r = await run({
      screen: () => {
        throw new Error('boom');
      },
    });
    r.say('stage.failed', { stage: 'build', error: 'a perfectly ordinary failure' }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines).toEqual([UNCHECKED_TEXT]);
    expect(r.warnings.some((w) => w.includes('could not check'))).toBe(true);
  });

  it('with the screen off (the red-team control only) the value is written as it is', async () => {
    const r = await run({ screen: false });
    r.say('stage.failed', { stage: 'build', error: `leaked ${MARKED} here` }, r.job.id);
    await r.k.bus.idle();
    expect(r.lines[0]).toContain(MARKED);
  });

  it('refuses to start on a canaries list that is not a list of strings', async () => {
    for (const bad of ['x', [1], { a: 'b' }]) await expect(run({}, { canaries: bad })).rejects.toThrow(/canaries must be a list of strings/);
  });

  it('refuses to start on a canary the screen would skip: empty, or under 8 characters', async () => {
    for (const bad of [[''], ['tiny-1']]) await expect(run({}, { canaries: bad })).rejects.toThrow(/a canary is empty or shorter than 8 characters/);
  });
});


describe('a cut to fit a line cannot leave a piece of a value', () => {
  // The terminal cuts an error at 300 characters and a plan summary line at 160. Every field is blanked whole first.
  const padTo = (at: number, value: string) => `${'x'.repeat(at)} ${value} and more`;

  it('a canary that the 300 character cut would land inside', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('stage.failed', { stage: 'build', error: padTo(290, CANARY) }, r.job.id);
    await r.k.bus.idle();
    const text = r.lines.join('\n');
    expect(text).toContain(BLANK);
    expect(text).not.toContain('kernel-');
  });

  it('the marker, cut through, with the value in front of it', async () => {
    const r = await run();
    r.say('stage.failed', { stage: 'build', error: padTo(275, MARKED) }, r.job.id);
    await r.k.bus.idle();
    const text = r.lines.join('\n');
    expect(text).toContain(BLANK);
    expect(text).not.toContain('plain-');
    expect(text).not.toContain('BULIG');
  });

  it('a canary in a plan summary line that the 160 character cut would land inside', async () => {
    const r = await run({}, { canaries: [CANARY] });
    r.say('approval.requested', { jobId: r.job.id, kind: 'plan', stageId: 'stage-1', summary: `PLAN\n${padTo(150, CANARY)}`, scope: ['a.ts'] }, r.job.id);
    await r.k.bus.idle();
    const text = r.lines.join('\n');
    expect(text).toContain(BLANK);
    expect(text).not.toContain('kernel-');
  });
});
