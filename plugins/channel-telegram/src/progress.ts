/**
 * The one message that follows a job (ADR 0030). It is made from the job's record each time and never from an event, so a restart, a
 * missed event or the same event twice all end in the same text. Nothing a model wrote is in it: the title is the job's own.
 */
import type { JobStatus, Stage } from '@bulig/plugin-sdk';
import { flatLine, isDraftTitle } from '@bulig/text';
import { plainLine } from './card.ts';

/** What each stage is called while it runs, and in the list of what is done. No second name: it is not worth a place in the list. */
const WORDS: Record<string, [now: string, done?: string]> = {
  worktree: ['getting a copy of the code'],
  reset: ['starting again from the last saved step'],
  plan: ['writing the plan', 'plan'],
  critique: ['a second AI is checking the plan', 'plan check'],
  'approve-plan': ['waiting for you: OK to start?', 'your OK'],
  build: ['making the change', 'change'],
  sync: ['fetching the newest code'],
  test: ['running the tests', 'tests'],
  docs: ['updating the docs', 'docs'],
  review: ['a separate AI is reviewing it', 'review'],
  pr: ['opening the PR', 'PR'],
  handover: ['handing over the unfinished work'],
  checks: ["waiting for GitHub's checks", 'GitHub checks'],
  'approve-merge': ['waiting for you: OK to merge?', 'your OK to merge'],
  merge: ['merging', 'merge'],
  deploy: ['waiting for the deploy'],
  live: ['checking the live site'],
  'approve-revert': ['waiting for you: OK to undo the change?'],
  revert: ['opening the PR that undoes the change'],
};

export interface ProgressInput {
  /** The job id, first 8 characters. */
  jobShort: string;
  status: JobStatus;
  /** The repo's short name. */
  alias: string;
  title: string;
  stages: Stage[];
  /** What happened after the merge, when the job had Eyes (ADR 0015). Shown once the job has ended. */
  eyes?: string | undefined;
  /** The first 8 characters of the job this one retries. */
  retryOf?: string | undefined;
}

const outOf = (s: Stage | undefined): Record<string, unknown> => (s?.output && typeof s.output === 'object' ? (s.output as Record<string, unknown>) : {});
/** A pack's job can have stages of its own (ADR 0021). Those go by the name they have. */
const wordsOf = (name: string): [string, string?] => (Object.hasOwn(WORDS, name) ? WORDS[name]! : [plainLine(name, 64), plainLine(name, 64)]);

/**
 * The stages that are done and still count. A stage that runs again takes back everything done since it last ran: tests that passed on
 * an earlier build say nothing about the new one. A second question to the person takes nothing back.
 */
function doneList(live: Stage[]): string[] {
  let counted: Stage[] = [];
  for (const s of live) {
    if (s.name === 'reset') continue; // a restart's own step: it takes back nothing that passed
    const before = counted.findIndex((x) => x.name === s.name);
    if (before >= 0) counted = s.name.startsWith('approve-') ? counted.filter((x) => x.name !== s.name) : counted.slice(0, before);
    counted.push(s);
  }
  return counted.filter((s) => s.status === 'passed').flatMap((s) => wordsOf(s.name)[1] ?? []);
}

export function progressText(c: ProgressInput): string {
  const live = c.stages.filter((s) => !outOf(s).interrupted);
  const last = (name: string) => live.findLast((s) => s.name === name);
  const times = (name: string) => live.filter((s) => s.name === name).length;
  const merged = last('merge')?.status === 'passed';
  const ended = c.status === 'done' || c.status === 'failed' || c.status === 'cancelled';

  const lines: string[] = [];
  if (c.status === 'done') {
    const draft = !merged && isDraftTitle(c.title) && last('pr')?.status === 'passed';
    lines.push(merged ? 'Finished: the change is merged.' : draft ? 'Finished: the draft PR is ready, and merging it is up to you.' : 'Finished.');
    if (c.eyes) lines.push(c.eyes);
  } else if (c.status === 'failed') lines.push('Stopped: the job failed. The reason is in a message of its own.');
  else if (c.status === 'cancelled') lines.push(merged ? 'Stopped: cancelled, but the change was already merged.' : 'Stopped: cancelled.');
  else {
    const open = live.findLast((s) => s.status === 'running');
    const tries = !open || open.name === 'reset' || open.name.startsWith('approve-') ? 1 : times(open.name);
    const now = !open ? (c.status === 'queued' ? 'waiting to start' : 'working') : open.name === 'approve-plan' && times('approve-plan') > 1 ? 'waiting for you: OK to change more files?' : wordsOf(open.name)[0];
    lines.push(`Now: ${now}${tries > 1 ? ` (try ${tries})` : ''}`);
    const done = doneList(live);
    if (done.length) lines.push(`Done: ${done.join(', ')}`);
  }

  const pr = live.findLast((s) => (s.name === 'pr' || s.name === 'handover') && s.status === 'passed');
  const url = outOf(pr).url;
  if (typeof url === 'string' && url) lines.push(`PR${pr!.name === 'handover' ? ', NOT ready to merge' : ''}: ${flatLine(url, 200)}`);

  // Every try counts, the cut-off ones too: they were paid for.
  const costs = c.stages.map((s) => outOf(s).costUsd).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const cost = costs.length ? `$${costs.reduce((a, b) => a + b, 0).toFixed(2)}${ended ? '' : ' so far'}. ` : '';
  const head = [plainLine(c.alias, 64), `"${plainLine(c.title, 200)}"`].filter(Boolean).join(': ');
  return [head, '', ...lines, `${cost}Job ${c.jobShort}${c.retryOf ? `, a retry of ${c.retryOf}` : ''}`].join('\n');
}
