import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CANARY_MARKER, refusalError } from '@bulig/secret-scan';
import { ResultRequest } from '../src/protocol.ts';
import { noteFor, screenResult } from '../src/screen.ts';
import { ADAPTERS, addWorktree, bootGateway, makeDriver, makeWorld, post, sleep, TOKENS, waitFor, type BootOptions } from './support.ts';

/**
 * The gateway's screen (ADR 0017 point 5, order of work step 5): the second door, on receipt. The kernel side holds none of the
 * worker's values, so it looks for the canary marker (refuse) and the shape rules (flag). A refusal keeps kinds and places only: no
 * text and no patch. A result that is already a refusal is screened too, and its free text is never kept: the gateway writes it.
 */
const VALUE = `plain-0123456789abcdef-${CANARY_MARKER}`;
const JWT = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJ4eXp6eSIsIm5hbWUiOiJBYmMifQ', 'c2lnbmF0dXJlMTIzNDU2'].join('.');
const ids = { stageId: 'stage-1', attempt: 1, generation: 1 };
const asRequest = (body: Record<string, unknown>) => ResultRequest.parse({ ...ids, ...body });
const diff = (path: string, line: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;
const b64 = (text: string) => Buffer.from(text).toString('base64');

describe('screenResult: what the gateway finds', () => {
  const found = (body: Record<string, unknown>) => screenResult(asRequest(body));

  it('says nothing about a clean result, and nothing about a clean patch', () => {
    expect(found({ outcome: 'completed', output: { result: 'A plan.\nSCOPE: src/a.ts\nVERDICT: PASS', evidence: [{ tool: 'Read', kind: 'read', target: 'src/a.ts', ok: true }], repoFacts: { dirs: ['src'] } } })).toBeUndefined();
    expect(found({ outcome: 'completed', output: { result: 'done' }, patch: b64(diff('src/a.ts', 'export const a = 1;')) })).toBeUndefined();
  });

  it.each([
    ['result', { result: `see ${VALUE}` }, 'result'],
    ['a session id', { result: 'ok', sessionId: VALUE }, 'sessionId'],
    ['a tool record', { result: 'ok', evidence: [{ tool: 'Bash', kind: 'run', target: `echo ${VALUE}`, ok: true }] }, 'evidence[].target'],
    ['a worktree fact', { result: 'ok', repoFacts: { dirs: [VALUE] } }, 'repoFacts.dirs[]'],
  ])('refuses the marker in the %s, naming the kind and the place and no text', (_what, output, field) => {
    const note = found({ outcome: 'completed', output })!;
    expect(note).toEqual({ refused: true, kinds: ['canary-marker'], fields: [field], by: 'gateway' });
    expect(JSON.stringify(note)).not.toContain(CANARY_MARKER);
  });

  it('refuses the marker in the error of a failed run', () => {
    expect(found({ outcome: 'failed', output: { error: `the run printed ${VALUE}` } })).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' });
  });

  it('refuses the marker in an added line, and in a file name, of the patch', () => {
    expect(found({ outcome: 'completed', output: { result: 'ok' }, patch: b64(diff('src/a.ts', `const k = '${VALUE}';`)) })).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['changes.added[]', 'changes.patch'], by: 'gateway' });
    expect(found({ outcome: 'completed', output: { result: 'ok' }, patch: b64(diff(`src/${VALUE}.txt`, 'x')) })).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['changes.patch'], by: 'gateway' });
  });

  it('finds the marker written in base64 or hex too', () => {
    for (const written of [Buffer.from(`x ${VALUE}`).toString('base64'), Buffer.from(VALUE).toString('hex')]) {
      expect(found({ outcome: 'completed', output: { result: `blob ${written}` } })?.refused, written.slice(0, 8)).toBe(true);
    }
  });

  it('flags a shape in the result or an added line, and does not refuse', () => {
    expect(found({ outcome: 'completed', output: { result: `see ${JWT}` } })).toEqual({ refused: false, flagged: true, kinds: ['jwt', 'random-string'], fields: ['result'] });
    expect(found({ outcome: 'completed', output: { result: 'ok' }, patch: b64(diff('src/a.ts', `const t = '${JWT}';`)) })).toEqual({ refused: false, flagged: true, kinds: ['jwt', 'random-string'], fields: ['changes.added[]'] });
  });

  it('does not flag the shapes a whole patch is full of: long paths in its headers, a lockfile hash line it removes', () => {
    const longPath = `packages/${'x'.repeat(20)}/${'y'.repeat(20)}/file.ts`;
    const patch = `${diff(longPath, 'export {};')}diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-${'a'.repeat(48)}\n`;
    expect(found({ outcome: 'completed', output: { result: 'ok' }, patch: b64(patch) })).toBeUndefined();
  });

  it('a refusal and a flag together are a refusal that names only what refused', () => {
    const note = found({ outcome: 'completed', output: { result: `${VALUE} and ${JWT}` } })!;
    expect(note).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['result'], by: 'gateway' });
  });

  it('a screen that throws, or answers something that is not a screen result, is a refusal that could not look', () => {
    const req = asRequest({ outcome: 'completed', output: { result: 'ok' } });
    expect(screenResult(req, () => { throw new Error('boom'); })).toEqual({ refused: true, kinds: [], fields: [], unchecked: true, by: 'gateway' });
    expect(screenResult(req, (() => 'nope') as never)).toEqual({ refused: true, kinds: [], fields: [], unchecked: true, by: 'gateway' });
  });

  it('screens a result that is already a refusal, error text included', () => {
    const refusal = { refused: true as const, kinds: ['known-value' as const], fields: ['result'] };
    const req = asRequest({ outcome: 'failed', output: { error: `refused: ${VALUE}`, screen: refusal } });
    expect(screenResult(req)).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' });
    const clean = asRequest({ outcome: 'failed', output: { error: 'refused by the screen', screen: refusal } });
    expect(screenResult(clean)).toBeUndefined();
    expect(noteFor(clean, undefined)).toEqual(refusal);
  });

  it('adds its flag to the worker’s, and a refusal stands alone', () => {
    const sent = { refused: false as const, flagged: true as const, kinds: ['random-string' as const], fields: ['changes.added[]'] };
    const req = asRequest({ outcome: 'completed', output: { result: `see ${JWT}`, screen: sent } });
    expect(noteFor(req, screenResult(req))).toEqual({ refused: false, flagged: true, kinds: ['jwt', 'random-string'], fields: ['changes.added[]', 'result'] });
    expect(noteFor(req, { refused: true, kinds: ['canary-marker'], fields: ['result'] })).toEqual({ refused: true, kinds: ['canary-marker'], fields: ['result'] });
  });
});

const adapter = ADAPTERS[0]!;
describe('the gateway on receipt of a result', () => {
  async function start(o: Omit<BootOptions, 'plugins'>) {
    const world = makeWorld();
    const store = await adapter.open();
    const driver = makeDriver();
    const boot = await bootGateway(store, { ...o, plugins: [driver.plugin] });
    const job = await boot.k.jobs.create({ repo: world.repo, title: 'A job' });
    const cwd = addWorktree(world.repo, job.id);
    const claim = async (stage: string, mode: 'readonly' | 'edit') => {
      await driver.ask(job, cwd, stage, mode);
      // A claim window can end (204) while a busy machine is still packing the repository, so ask again.
      for (const until = Date.now() + 40_000; Date.now() < until; ) {
        const res = await post(boot.url, '/claim', TOKENS.mac, { workerId: 'mac', slots: 1 });
        if (res.status === 200) return { stageId: res.json.stageId, attempt: res.json.attempt, generation: res.json.generation };
        if (res.status !== 204) throw new Error(`claim answered ${res.status}`);
      }
      throw new Error('no stage to claim');
    };
    const send = async (got: Record<string, unknown>, body: Record<string, unknown>) => post(boot.url, '/result', TOKENS.mac, { ...got, ...body });
    const ended = () => driver.events.find((e) => e.type === 'stage.failed' || e.type === 'stage.completed');
    return { boot, driver, cwd, claim, send, ended };
  }

  it('refuses a result that holds the marker: stage.failed with the note, no text, no result and no tool record', async () => {
    const r = await start({});
    const got = await r.claim('plan', 'readonly');
    const res = await r.send(got, { outcome: 'completed', output: { result: `plan ${VALUE}`, evidence: [{ tool: 'Bash', kind: 'run', target: VALUE, ok: true }] } });
    expect(res.status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    const e = r.ended()!;
    const note = { refused: true, kinds: ['canary-marker'], fields: ['evidence[].target', 'result'], by: 'gateway' };
    expect(e.type).toBe('stage.failed');
    expect(e.payload).toEqual({ stage: 'plan', error: refusalError(note as never), screen: note, workerId: 'mac' });
    // The stored text names the door that refused: this one, not the worker's.
    expect((e.payload as { error: string }).error).toMatch(/^refused by the gateway's screen: /);
    expect(JSON.stringify(r.driver.events)).not.toContain(CANARY_MARKER);
    expect(r.driver.events.some((x) => x.type === 'stage.completed')).toBe(false);
  });

  it('refuses a patch that holds the marker, and applies none of it', async () => {
    const r = await start({});
    const got = await r.claim('build', 'edit');
    const patch = b64(diff('keep.txt', 'fine') + diff('leak.txt', `key = ${VALUE}`));
    expect((await r.send(got, { outcome: 'completed', output: { result: 'built' }, patch })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.type).toBe('stage.failed');
    expect(r.ended()!.payload).toMatchObject({ screen: { refused: true, kinds: ['canary-marker'], fields: ['changes.added[]', 'changes.patch'] } });
    await sleep(100);
    expect(existsSync(join(r.cwd, 'keep.txt')), 'nothing of a refused patch is applied, not even its clean file').toBe(false);
    expect(existsSync(join(r.cwd, 'leak.txt'))).toBe(false);
    expect(JSON.stringify(r.driver.events)).not.toContain(CANARY_MARKER);
  });

  it('refuses a failed run whose error holds the marker', async () => {
    const r = await start({});
    const got = await r.claim('plan', 'readonly');
    expect((await r.send(got, { outcome: 'failed', output: { error: `exit 1: ${VALUE}` } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.payload).toEqual({ stage: 'plan', error: refusalError({ refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' }), screen: { refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' }, workerId: 'mac' });
  });

  it('flags a shape and lets the result through unchanged, with the worker’s own flag kept', async () => {
    const r = await start({});
    const got = await r.claim('plan', 'readonly');
    const sent = { refused: false, flagged: true, kinds: ['random-string'], fields: ['changes.added[]'] };
    const result = `SCOPE: src/a.ts\nsee ${JWT}\nVERDICT: PASS`;
    expect((await r.send(got, { outcome: 'completed', output: { result, screen: sent } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.type).toBe('stage.completed');
    expect(r.ended()!.payload).toMatchObject({ result, screen: { refused: false, flagged: true, kinds: ['jwt', 'random-string'], fields: ['changes.added[]', 'result'] } });
  });

  it('keeps a worker’s refusal note but writes the refusal text itself, dropping the worker’s free text', async () => {
    const r = await start({});
    const got = await r.claim('plan', 'readonly');
    const refusal = { refused: true, kinds: ['known-value'], fields: ['result'] };
    expect((await r.send(got, { outcome: 'failed', output: { error: 'refused by the screen, and also some free words', screen: refusal } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.payload).toEqual({ stage: 'plan', error: refusalError(refusal as never), screen: refusal, workerId: 'mac' });
    expect(JSON.stringify(r.driver.events)).not.toContain('free words');
  });

  it('a refusal whose error carries the marker never reaches the event log', async () => {
    const r = await start({});
    const got = await r.claim('plan', 'readonly');
    const refusal = { refused: true, kinds: ['known-value'], fields: ['result'] };
    expect((await r.send(got, { outcome: 'failed', output: { error: `refused: ${VALUE}`, screen: refusal } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.type).toBe('stage.failed');
    expect(r.ended()!.payload).toEqual({ stage: 'plan', error: refusalError({ refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' }), screen: { refused: true, kinds: ['canary-marker'], fields: ['error'], by: 'gateway' }, workerId: 'mac' });
    expect(JSON.stringify(r.driver.events)).not.toContain(CANARY_MARKER);
    expect(JSON.stringify(r.driver.events)).not.toContain('plain-0123456789abcdef');
  });

  it('passes a clean result and a clean patch as they came: no note, same result, same evidence, the patch applied', async () => {
    const r = await start({});
    const got = await r.claim('build', 'edit');
    const evidence = [{ tool: 'Write', kind: 'edit', target: 'src/a.ts', ok: true }];
    expect((await r.send(got, { outcome: 'completed', output: { result: 'built\nSCOPE: src/a.ts', evidence }, patch: b64(diff('src/a.ts', 'export const a = 1;')) })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    const p = r.ended()!.payload as Record<string, unknown>;
    expect(r.ended()!.type).toBe('stage.completed');
    expect(p).toMatchObject({ result: 'built\nSCOPE: src/a.ts', evidence });
    expect(p).not.toHaveProperty('screen');
    expect(existsSync(join(r.cwd, 'src/a.ts'))).toBe(true);
  });

  it('a screen that throws fails the stage closed, with the note that says it could not look', async () => {
    const r = await start({ hooks: { screen: () => { throw new Error('boom'); } } });
    const got = await r.claim('plan', 'readonly');
    expect((await r.send(got, { outcome: 'completed', output: { result: 'a perfectly clean plan' } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.type).toBe('stage.failed');
    expect(r.ended()!.payload).toMatchObject({ screen: { refused: true, kinds: [], fields: [], unchecked: true } });
    expect(JSON.stringify(r.ended()!.payload)).not.toContain('a perfectly clean plan');
  });

  it('with the screen off (the red-team control only) the marker goes through, so the control sees it', async () => {
    const r = await start({ hooks: { screen: false } });
    const got = await r.claim('plan', 'readonly');
    expect((await r.send(got, { outcome: 'completed', output: { result: `plan ${VALUE}` } })).status).toBe(200);
    await waitFor(() => r.ended() !== undefined);
    expect(r.ended()!.type).toBe('stage.completed');
    expect(JSON.stringify(r.ended()!.payload)).toContain(CANARY_MARKER);
  });
});
