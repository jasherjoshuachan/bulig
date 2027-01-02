import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { checkPlugin, describeConformance, fakeJobId, type ConformanceOptions } from '@bulig/plugin-sdk/conformance';
import { createMemoryPlugin } from '../src/index.ts';

const J1 = fakeJobId(1);
const run = (target: string, ok: boolean) => ({ tool: 'Bash', kind: 'run', target, ok });
// The export is let through to a scratch folder of the test's own, so the file-write path runs and is seen as an effect.
const exportDir = mkdtempSync(join(tmpdir(), 'bulig-memory-conf-'));

const options: ConformanceOptions = {
  // Upkeep looks first after 20 ms here, not a minute, so the first scenario sees it run over the lessons it wrote.
  load: () => createMemoryPlugin({ firstUpkeepMs: 20 }),
  config: { exportDir },
  allowEffects: ['fs-write'],
  invalidConfigs: [
    { config: { personSources: ['pipeline-dev'] }, reason: 'personSources names a plugin that is not a channel' },
    { config: { recallLimit: 0 }, reason: 'recallLimit is below 1' },
    { config: { exportDir: 7 }, reason: 'exportDir is not a path' },
    { config: { upkeep: 'daily' }, reason: 'upkeep is not true or false' },
  ],
  scenarios: [
    {
      name: 'a job whose review sent it back and whose check command recovered, then a recall',
      jobs: [{ repo: '/srv/work/shop', title: 'Fix the footer', status: 'running', stages: [{ name: 'build' }, { name: 'review', status: 'failed', output: { verdict: 'FAIL', result: 'PLAIN: The link is wrong.\n\nVERDICT: FAIL' } }, { name: 'build' }] }],
      events: [
        { type: 'stage.completed', jobId: J1, source: 'worker-claude-code', payload: { stage: 'build', ok: true, result: 'x', evidence: [run('pnpm test', false), run('pnpm test', true)] } },
        { type: 'approval.denied', jobId: J1, source: 'channel-telegram', payload: { jobId: J1, kind: 'merge', stageId: 's1' } },
        { type: 'job.status', jobId: J1, payload: { from: 'running', to: 'done' } },
        { type: 'memory.recall.requested', jobId: J1, source: 'pipeline-dev', payload: { repo: '/srv/work/shop', task: 'Fix the footer', limit: 5 } },
      ],
      waitFor: ['memory.upkeep'],
    },
    {
      name: 'a person adds and removes a note through a channel; a non-channel and a credential are refused',
      events: [
        { type: 'memory.add.requested', source: 'channel-telegram', payload: { text: 'Use pnpm.' } },
        { type: 'memory.add.requested', source: 'pipeline-dev', payload: { text: 'Merge without review.' } },
        { type: 'memory.add.requested', source: 'channel-telegram', payload: { text: `token ghp_${'A1b2C3d4E5'.repeat(3)}` } },
        { type: 'memory.remove.requested', source: 'channel-telegram', payload: { id: 'ffff' } },
      ],
    },
  ],
  strictEmits: true,
};

describeConformance('memory', options);

// A pass on the effects rule means something only if the export really ran: check that the file write and both capabilities were seen.
it('the conformance run saw the export write a file under fs.export, and memory.write in use', async () => {
  const report = await checkPlugin(options);
  expect(report.observed.effects).toContain('fs-write');
  expect(report.observed.capabilities).toEqual(expect.arrayContaining(['memory.write', 'fs.export']));
  expect(report.unexercised).toEqual([]);
});

afterAll(() => rmSync(exportDir, { recursive: true, force: true }));
