import { describeConformance, fakeJobId } from '@bulig/plugin-sdk/conformance';
import plugin from '../src/index.ts';

const J1 = fakeJobId(1);
const SHA = 'ab'.repeat(20);

describeConformance('live-check', {
  load: () => plugin,
  invalidConfigs: [{ config: { allowPrivateHosts: 'yes' }, reason: 'allowPrivateHosts is not a boolean' }],
  scenarios: [
    {
      name: 'a deploy wait and a live check that the harness answers',
      jobs: [{ repo: '/tmp/bulig-conformance-live', title: 'a job', status: 'running' }],
      events: [
        { type: 'deploy.requested', jobId: J1, payload: { source: 'url', url: 'https://example.com/version', sha: SHA, deadline: 0, pollMs: 1 } },
        { type: 'live.requested', jobId: J1, payload: { sha: SHA, checks: [{ url: 'https://example.com/', expectStatus: 200, timeoutMs: 1000 }], settleMs: 0, attempts: 1, retryDelayMs: 0 } },
        { type: 'live.requested', jobId: J1, payload: { sha: SHA, checks: [{ url: 'http://127.0.0.1/', expectStatus: 200, timeoutMs: 1000 }], settleMs: 0, attempts: 1, retryDelayMs: 0 } },
        { type: 'job.status', jobId: J1, payload: { from: 'running', to: 'done' } },
      ],
    },
  ],
});
