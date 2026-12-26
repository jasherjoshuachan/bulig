import { describeConformance, fakeJobId } from '@bulig/plugin-sdk/conformance';
import { createSelfDiagnosisPlugin } from '../src/index.ts';

const failed = (title: string) => ({ repo: '/tmp/bulig-conformance-sd', title, status: 'failed' as const, stages: [{ name: 'test', status: 'failed' as const, output: { verdict: 'FAIL' } }] });

describeConformance('self-diagnosis', {
  load: () => createSelfDiagnosisPlugin({ firstMs: 20 }),
  config: { repo: '/tmp' },
  invalidConfigs: [
    { config: {}, reason: 'no repo' },
    { config: { repo: 'src/bulig' }, reason: 'a relative repo' },
    { config: { repo: '/tmp', minJobs: 1 }, reason: 'one job is not a pattern' },
    { config: { repo: '/tmp', windowDays: 1.5 }, reason: 'a part of a day' },
    { config: { repo: '/tmp', minJob: 3 }, reason: 'an unknown field' },
  ],
  scenarios: [
    {
      name: 'three jobs failed the same way, and the daily look makes a job',
      jobs: [failed('one'), failed('two'), failed('three')],
      events: [{ type: 'job.status', jobId: fakeJobId(1), payload: { from: 'running', to: 'failed' } }],
      waitMs: 100,
    },
  ],
});
