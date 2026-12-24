import { describe, expect, it } from 'vitest';
import { BLANK, CANARY_MARKER, UNCHECKED_TEXT } from '@bulig/secret-scan';
import { until } from './fake-telegram.ts';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import { boot, CHAT, startFake } from './harness.ts';
import { MODEL_CLOSE, MODEL_OPEN, VOUCHED_HEAD } from '../src/card.ts';

/**
 * The Telegram screen (ADR 0017 point 5, order of work step 5): every outgoing message is screened for the bot token, the kernel's
 * canaries and the canary marker. A hit is blanked in place and the message still goes out. The matched text is never logged.
 */
const CANARY = ['kernel', 'canary', 'without', 'marker', '77f3a1'].join('-');
const MARKED = `plain-0123456789abcdef-${CANARY_MARKER}`;

async function failedStage(over: Record<string, unknown>, error: string, opts: Parameters<typeof boot>[2] = {}) {
  const fake = await startFake();
  const b = await boot(fake, over, opts);
  const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
  b.d.ctx.emit('stage.failed', { stage: 'build', error }, job.id);
  await until(() => fake.texts(CHAT).some((t) => t.includes('FAILED')), 'the failure line');
  const text = fake.texts(CHAT).find((t) => t.includes('FAILED'))!;
  return { fake, b, job, text, tag: `[${job.id.slice(0, 8)}]` };
}

describe('the Telegram screen blanks what it holds', () => {
  it('the bot token', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
    b.d.ctx.emit('stage.failed', { stage: 'build', error: `the run printed ${fake.token} and stopped` }, job.id);
    await until(() => fake.texts(CHAT).some((t) => t.includes('FAILED')), 'the failure line');
    expect(fake.texts(CHAT).find((t) => t.includes('FAILED'))).toBe(`[${job.id.slice(0, 8)}] build FAILED: the run printed ${BLANK} and stopped`);
    expect(JSON.stringify(fake.calls.filter((c) => c.method !== 'getUpdates'))).not.toContain(fake.token);
  });

  it('records a blanked canary as kinds only, and a blanked bot token is no canary', async () => {
    const fake = await startFake();
    const recorded: BuligEvent[] = [];
    const collector = definePlugin({
      manifest: { name: 'collector', version: '0.1.0', sdk: '1', description: 'c', subscribes: ['output.screened'], emits: [] },
      register(ctx) {
        ctx.on('output.screened', (e) => void recorded.push(e));
      },
    });
    const b = await boot(fake, { canaries: [CANARY] }, { extra: [collector] });
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
    b.d.ctx.emit('stage.failed', { stage: 'test', error: `printed ${fake.token}` }, job.id);
    await until(() => fake.texts(CHAT).some((t) => t.includes('test FAILED')), 'the token line');
    expect(recorded).toEqual([]);
    b.d.ctx.emit('stage.failed', { stage: 'build', error: `found ${CANARY} here` }, job.id);
    await until(() => fake.texts(CHAT).some((t) => t.includes('build FAILED')), 'the canary line');
    await until(() => recorded.length > 0, 'the record');
    expect(recorded.map((e) => [e.source, e.jobId, e.payload])).toEqual([['channel-telegram', job.id, { screen: { blanked: true, kinds: ['canary'], fields: [] } }]]);
    // Another job's hit within the same ten minutes is in that job's own history too: here on its approval card.
    const other = await b.d.ctx.jobs.create({ repo: '/r', title: 'Another job' });
    b.d.ctx.emit('approval.requested', { jobId: other.id, kind: 'plan', stageId: 's-1', summary: `plan with ${CANARY}`, scope: [] }, other.id);
    await until(() => recorded.length > 1, 'the second job\'s record');
    expect(recorded.map((e) => e.jobId)).toEqual([job.id, other.id]);
  });

  it('a canary from the config, with no marker in it', async () => {
    const r = await failedStage({ canaries: [CANARY] }, `found ${CANARY} in the env`);
    expect(r.text).toBe(`${r.tag} build FAILED: found ${BLANK} in the env`);
  });

  it('the canary marker, with the whole value around it', async () => {
    const r = await failedStage({}, `leaked ${MARKED} here`);
    expect(r.text).toBe(`${r.tag} build FAILED: leaked ${BLANK} here`);
  });

  it('a value written in base64 or hex', async () => {
    const fake = await startFake();
    const b = await boot(fake, { canaries: [CANARY] });
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
    for (const [i, f] of [Buffer.from(`k=${CANARY}`).toString('base64'), Buffer.from(CANARY).toString('hex')].entries()) {
      b.d.ctx.emit('stage.failed', { stage: `s${i}`, error: `see ${f} end` }, job.id);
    }
    await until(() => fake.texts(CHAT).filter((t) => t.includes('FAILED')).length === 2, 'two failure lines');
    for (const t of fake.texts(CHAT).filter((x) => x.includes('FAILED'))) expect(t).toMatch(/see \[blanked\] end$/);
  });

  it('an approval card: the plan text and the scope are blanked, the buttons and every other line stay', async () => {
    const fake = await startFake();
    const b = await boot(fake, { canaries: [CANARY] });
    const w = await b.d.waitForApproval('plan', { summary: `PLAN\nUse key ${CANARY} for the test\nDo the thing`, scope: ['src/a.ts', `docs/${CANARY}.md`] });
    await until(() => fake.of('sendMessage').some((c) => JSON.stringify(c.params.reply_markup ?? {}).includes(`:${w.id}:plan:`)), 'the card');
    const card = fake.of('sendMessage').find((c) => JSON.stringify(c.params.reply_markup ?? {}).includes(`:${w.id}:plan:`))!;
    const text = String(card.params.text);
    expect(text).toBe(
      [
        `[${w.id.slice(0, 8)}] approval needed: plan`,
        '',
        MODEL_OPEN,
        '| PLAN',
        `| Use key ${BLANK} for the test`,
        '| Do the thing',
        MODEL_CLOSE,
        '',
        VOUCHED_HEAD,
        'Files this job may change:',
        '- src/a.ts',
        `- docs/${BLANK}.md`,
      ].join('\n'),
    );
    expect(JSON.stringify(card.params.reply_markup)).toContain(`ap:${w.id}:plan:`);
  });

  it('an unaffected message is sent byte for byte, and nothing is logged about it', async () => {
    const r = await failedStage({ canaries: [CANARY] }, 'tests failed: 3 of 40 (see packages/x/src/a.ts:12)');
    expect(r.text).toBe(`${r.tag} build FAILED: tests failed: 3 of 40 (see packages/x/src/a.ts:12)`);
    expect(r.b.warnings.filter((w) => /blanked|held back/.test(w))).toEqual([]);
  });

  it('does not run the shape rules: a hash or a JWT-shaped string in a message is left as written', async () => {
    const jwt = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJ4eXp6eSIsIm5hbWUiOiJBYmMifQ', 'c2lnbmF0dXJlMTIzNDU2'].join('.');
    const r = await failedStage({}, `lockfile sha512-${'A'.repeat(86)}== and ${jwt}`);
    expect(r.text).toBe(`${r.tag} build FAILED: lockfile sha512-${'A'.repeat(86)}== and ${jwt}`);
  });

  it('logs that it blanked something, and never what', async () => {
    const r = await failedStage({ canaries: [CANARY] }, `${CANARY} ${MARKED}`);
    const said = r.b.warnings.filter((w) => w.includes('blanked'));
    expect(said.length).toBeGreaterThan(0);
    for (const w of [...r.b.warnings, ...r.b.errors]) {
      expect(w).not.toContain(CANARY);
      expect(w).not.toContain(CANARY_MARKER);
      expect(w).not.toContain(r.fake.token);
    }
  });

  it('a screen that fails holds the message back whole, and says so in the message and the log', async () => {
    const fake = await startFake();
    const b = await boot(fake, {}, {
      screen: () => {
        throw new Error('boom');
      },
    });
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
    b.d.ctx.emit('stage.failed', { stage: 'build', error: 'a perfectly ordinary failure' }, job.id);
    await until(() => fake.texts(CHAT).includes(UNCHECKED_TEXT), 'the held-back notice');
    expect(fake.texts(CHAT).some((t) => t.includes('ordinary failure'))).toBe(false);
    expect(b.warnings.some((w) => w.includes('could not check an outgoing message'))).toBe(true);
  });

  it('with the screen off (the red-team control only) the value goes out as it is', async () => {
    const r = await failedStage({}, `leaked ${MARKED} here`, { screen: false });
    expect(r.text).toContain(MARKED);
  });

  it('refuses to start on a canaries list that is not a list of strings', async () => {
    for (const bad of ['x', [1], { a: 'b' }]) {
      const fake = await startFake();
      await expect(boot(fake, { canaries: bad as unknown as string[] })).rejects.toThrow(/canaries must be a list of strings/);
    }
  });
});


describe('a canary the screen would skip stops the start', () => {
  it('empty, or under 8 characters', async () => {
    for (const bad of [[''], ['tiny-1'], [CANARY, '1234567']]) {
      const fake = await startFake();
      await expect(boot(fake, { canaries: bad })).rejects.toThrow(/a canary is empty or shorter than 8 characters/);
    }
  });
});

describe('a cut to fit a line cannot leave a piece of a value', () => {
  // The failure line cuts the error at 300 characters. Every field is blanked whole first, so a cut never lands inside a value.
  const padTo = (at: number, value: string) => `${'x'.repeat(at)} ${value} and more`;

  it('a known value (the bot token) that the cut would land inside', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'A job' });
    b.d.ctx.emit('stage.failed', { stage: 'build', error: padTo(290, fake.token) }, job.id);
    await until(() => fake.texts(CHAT).some((t) => t.includes('FAILED')), 'the failure line');
    const text = fake.texts(CHAT).find((t) => t.includes('FAILED'))!;
    expect(text).toContain(BLANK);
    expect(text).not.toContain(fake.token.slice(0, 8));
  });

  it('a canary from the config that the cut would land inside', async () => {
    const r = await failedStage({ canaries: [CANARY] }, padTo(290, CANARY));
    expect(r.text).toContain(BLANK);
    expect(r.text).not.toContain('kernel-');
  });

  it('the marker, cut through, with the value in front of it', async () => {
    // The marker starts 23 characters into the value, so a cut 10 characters further on would have split it.
    const r = await failedStage({}, padTo(275, MARKED));
    expect(r.text).toContain(BLANK);
    expect(r.text).not.toContain('plain-');
    expect(r.text).not.toContain('BULIG');
  });
});

describe('a job title is blanked whole, then cut', () => {
  // /status cuts a title to 80 characters in the list. A title is written by a person, or (the github door) by an issue, so a value
  // can sit across the cut. Blanking first means no piece of it is left. The 200 cut is the kernel's, and drops the word it lands in.
  const repo = '/r';

  it('in the /status list, at the 80 character cut', async () => {
    for (const at of [40, 60, 70, 72, 76, 79]) {
      const fake = await startFake();
      const b = await boot(fake, { canaries: [CANARY] });
      await b.d.ctx.jobs.create({ repo, title: `${'x'.repeat(at)} ${CANARY} and the rest` });
      await b.d.ctx.jobs.create({ repo, title: `${'y'.repeat(at)} ${MARKED} end` });
      fake.say(CHAT, '/status');
      await until(() => fake.texts(CHAT).length === 1, 'status');
      const text = fake.texts(CHAT)[0]!;
      for (const piece of ['kernel-', 'plain-0', 'BULIG', 'canary-wi']) expect(text, `${piece} ${at}`).not.toContain(piece);
    }
  });

  it('on one job, at the 200 character cut', async () => {
    // The kernel cuts a title to 200 characters when the job is made (ADR 0017 point 3) and drops the word the cut lands in, so a value
    // across the cut is left out whole; a value inside the kept 200 characters is blanked whole by the screen.
    for (const at of [100, 150, 164, 180, 190, 192, 196]) {
      const fake = await startFake();
      const b = await boot(fake, { canaries: [CANARY] });
      const job = await b.d.ctx.jobs.create({ repo, title: `${'x'.repeat(at)} ${CANARY} and the rest` });
      fake.say(CHAT, `/status ${job.id.slice(0, 8)}`);
      await until(() => fake.texts(CHAT).length === 1, 'job status');
      const text = fake.texts(CHAT)[0]!;
      for (const piece of ['kernel-', 'plain-0', 'BULIG', 'canary-wi']) expect(text, `${piece} ${at}`).not.toContain(piece);
    }
  });
});
