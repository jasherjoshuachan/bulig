import { expect, it } from 'vitest';
import { checkPlugin, describeConformance, fakeJobId, type ConformanceOptions } from '@bulig/plugin-sdk/conformance';
import { createMonitorPlugin } from '../src/index.ts';

const J1 = fakeJobId(1);

const options: ConformanceOptions = {
  load: () => createMonitorPlugin(),
  // The harness answers 200 (except /slow, which hangs until aborted), so a check that expects 503 changes state at once.
  config: {
    checks: [
      { name: 'site', url: 'https://example.com/health', expectStatus: 503 },
      { type: 'idle', name: 'quiet', afterMin: 30 },
      { type: 'error', name: 'errs', failures: 1, windowMin: 60 },
    ],
  },
  respondToFetch: (url) => (url.endsWith('/slow') ? undefined : { ok: true }),
  invalidConfigs: [
    { config: {}, reason: 'no checks' },
    { config: { checks: [{ name: 'site', url: 'ftp://example.com/' }] }, reason: 'a URL that is not http or https' },
    { config: { checks: [{ name: 'site', url: 'https://example.com/', everyMins: 5 }] }, reason: 'an unknown field' },
    { config: { checks: [{ type: 'idle', name: 'q', afterMin: 0 }] }, reason: 'afterMin below 1' },
  ],
  scenarios: [
    {
      name: 'a job runs, a stage fails, the job ends, and the HTTP check answers',
      jobs: [{ repo: '/tmp/bulig-conformance-monitor', title: 'a job', status: 'running' }],
      events: [
        { type: 'job.status', jobId: J1, payload: { from: 'queued', to: 'running' } },
        { type: 'stage.requested', jobId: J1, payload: { stage: 'build' } },
        { type: 'stage.failed', jobId: J1, payload: { stage: 'build', error: 'boom' } },
        { type: 'job.status', jobId: J1, payload: { from: 'running', to: 'failed' } },
      ],
      waitMs: 50,
    },
    {
      name: 'a request that hangs until stop() aborts it',
      config: { checks: [{ name: 'slow', url: 'https://example.com/slow' }] },
      events: [],
      waitMs: 20,
    },
  ],
  strictEmits: true,
};

describeConformance('monitor', options);

it('the conformance run saw the HTTP check use the network under net.http, and monitor.changed emitted', async () => {
  const report = await checkPlugin(options);
  expect(report.observed.effects).toEqual(['network']);
  expect(report.observed.capabilities).toEqual(['net.http']);
  expect(report.observed.emitted).toEqual(['monitor.changed']);
});
