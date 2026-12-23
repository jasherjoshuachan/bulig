import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '@bulig/core';
import { BLANK, CANARY_MARKER } from '@bulig/secret-scan';
import { runCli, type Io } from '../src/index.ts';

// `bulig history` and `bulig status` print stored text, so they screen it like the channels do (ADR 0017 point 5).
const CANARY = ['history', 'canary', 'value', '5e91c0'].join('-');
const MARKED = `ghp_${CANARY_MARKER}Qz7abcdefghijklmnopqrstuvwxyz`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function world(canaries: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'bulig-hist-'));
  dirs.push(root);
  const [home, cwd] = [join(root, 'home'), join(root, 'work')];
  mkdirSync(home);
  mkdirSync(cwd);
  mkdirSync(join(root, 'db'));
  const dbPath = join(root, 'db', 'bulig.sqlite');
  writeFileSync(join(cwd, 'bulig.config.json'), JSON.stringify({ dbPath, pluginConfig: { 'worker-claude-code': { canaries } } }));
  const store = new SqliteStore(dbPath);
  const job = await store.createJob({ repo: '/r', title: `title ${CANARY} end` });
  const add = (type: string, payload: unknown) => store.appendEvent({ type, jobId: job.id, source: 'test', payload });
  const out: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: () => {}, cwd, home };
  const run = async (...argv: string[]) => {
    out.length = 0;
    await runCli(argv, io);
    return out.join('\n');
  };
  return { job, add, run, close: () => store.close() };
}

describe('bulig history and status screen what they print', () => {
  it('blanks a canary and the marker in an error, a reason and the title; the rest of the line stays', async () => {
    const w = await world([CANARY]);
    await w.add('stage.failed', { stage: 'build', error: `exit 1: ${MARKED} and ${CANARY}` });
    await w.add('merge.refused', { reason: `no good ${CANARY}` });
    await w.close();
    for (const argv of [['history', w.job.id], ['status', w.job.id], ['status']]) {
      const text = await w.run(...argv);
      expect(text, argv.join(' ')).not.toContain(CANARY);
      expect(text, argv.join(' ')).not.toContain(CANARY_MARKER);
      expect(text, argv.join(' ')).toContain(`title ${BLANK} end`.slice(0, 8));
    }
    const h = await w.run('history', w.job.id);
    expect(h).toContain(`stage=build error=exit 1: ${BLANK} and ${BLANK}`);
    expect(h).toContain(`reason=no good ${BLANK}`);
  });

  it('blanks a value whole before the 60 character cut, so no piece is left', async () => {
    const w = await world([CANARY]);
    for (const at of [30, 45, 50, 55, 58]) await w.add('stage.failed', { stage: 'build', error: `${'x'.repeat(at)} ${CANARY} more ${MARKED}` });
    await w.close();
    const h = await w.run('history', w.job.id);
    for (const piece of ['history-', 'canary-v', 'BULIG', 'ghp_']) expect(h, piece).not.toContain(piece);
  });

  it('still blanks the marker with no config at all', async () => {
    const w = await world([]);
    await w.add('stage.failed', { stage: 'build', error: `x ${MARKED}` });
    await w.close();
    expect(await w.run('history', w.job.id)).toContain(`error=x ${BLANK}`);
  });
});
