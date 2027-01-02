import type { Job, Stage } from '@bulig/plugin-sdk';
import { SCOPE_BLOCK_EXAMPLE, SCOPE_BLOCK_IN_REPLY, SCOPE_BLOCK_RULE } from '@bulig/scope';
import { clipText, isDraftTitle } from '@bulig/text';
import type { RecallRecord } from './recall.ts';

// Defined in @bulig/text so the channel that shows a verdict reads it with the same parser that decides on it.
export { parseVerdict } from '@bulig/text';

/** The stages that run Claude, in graph order. */
export const CLAUDE_STAGES = ['plan', 'critique', 'build', 'test', 'review', 'docs'] as const;
export type ClaudeStage = (typeof CLAUDE_STAGES)[number];

export type Action =
  | { kind: 'wait' }
  | { kind: 'worktree' }
  | { kind: 'stage'; name: ClaudeStage; feedback?: string }
  | { kind: 'approve'; which: 'plan' | 'merge' | 'revert'; renewed?: boolean; extra?: string[] }
  | { kind: 'sync' }
  | { kind: 'pr' }
  | { kind: 'checks' }
  | { kind: 'merge' }
  | { kind: 'deploy' }
  | { kind: 'live' }
  | { kind: 'revert' }
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'handover'; from: 'test' | 'review'; reason: string }
  | { kind: 'fail'; reason: string; outOfScope?: string[]; checks?: FailingCheck[]; unfinished?: string };

/** A check that failed on the PR, as the github plugin names it. */
export interface FailingCheck {
  name: string;
  link?: string;
}

export interface StageOutput {
  result?: string;
  error?: string;
  verdict?: 'PASS' | 'FAIL';
  interrupted?: boolean;
  /** The commit made when an edit stage finished, and where the branch left the base branch. */
  sha?: string;
  base?: string;
  /** On a plan stage: the approved scope, one path or glob per entry. */
  scope?: string[];
  /** On a test stage: files outside the approved scope it asks for, because the checks need them or the change makes them false (ADR 0026). Not approved by being here. */
  extraScope?: string[];
  /** On a plan stage that failed only because its SCOPE block was missing or bad: why. */
  scopeError?: string;
  /** On a review stage: it was allowed to pass with rare, harmless faults listed (ADR 0025). */
  mayListLimits?: boolean;
  /** On an edit stage whose commit was refused: the files outside the approved scope. */
  outOfScope?: string[];
  /** On an edit stage that was committed in warn mode: the files that were outside the approved scope. */
  scopeWarning?: string[];
  /** On a pr stage: what the reviewed commit changes beyond the approved scope, as the github plugin read it from origin after the push (ADR 0029). */
  scopeCheck?: { outside: string[]; outsideCount: number; allowed: number };
  /** Set when a gate (gate-evidence) checked the run: a count of tool calls, the distinct ones, and the claims that had no record. */
  evidenceSummary?: string;
  evidenceLines?: string[];
  unverified?: string[];
  /** Set when gate-promise found promises of later work with no live job id behind them. */
  promises?: string[];
  /** On a sync stage that hit a conflict: the files that conflicted. The merge was aborted. */
  conflicts?: string[];
  /** On a checks stage that failed: why, what kind of failure, and the failing checks. */
  reason?: string;
  kind?: 'failing' | 'pending' | 'nochecks' | 'error' | 'failed' | 'timeout';
  failing?: FailingCheck[];
  /** On a checks stage that passed: how many checks the PR head has. */
  count?: number;
  /** How many of those were skipped or neutral, so tested nothing. */
  skippedCount?: number;
  /** On a deploy or live stage that was not run, closed as passed: why (ADR 0015). */
  skipped?: string;
  /** On an Eyes stage closed by /cancel: the watching was stopped. The change stays merged. */
  stopped?: boolean;
  /** On a plan stage: what memory recalled for it (ADR 0016 point 5), in shadow mode as well as inject. */
  recall?: RecallRecord;
  [key: string]: unknown;
}

/** How many tries the plan gets to produce a usable SCOPE block. */
export const MAX_PLAN_TRIES = 2;
const MAX_NAMED = 8;
const MAX_FEEDBACK_FILES = 60;
const MAX_FEEDBACK_CHECKS = 20;

/** The failing checks on a checks stage, kept to plain names and links whatever shape arrived. */
export function failingChecks(out: StageOutput): FailingCheck[] {
  if (!Array.isArray(out.failing)) return [];
  return out.failing.flatMap((c) => {
    const name = (c as { name?: unknown } | null)?.name;
    const link = (c as { link?: unknown } | null)?.link;
    return typeof name === 'string' && name ? [{ name, ...(typeof link === 'string' && link && { link }) }] : [];
  });
}

/**
 * What the build stage is told when the PR's checks failed. The checks ran on the PR merged with the latest base, which the
 * job's own test stage never saw, so it says that too: the next test stage runs after the branch is merged with the latest base.
 */
export function checksFeedback(out: StageOutput): string {
  const failing = failingChecks(out);
  const shown = failing.slice(0, MAX_FEEDBACK_CHECKS).map((c) => `- ${c.name}${c.link ? `: ${c.link}` : ''}`);
  const more = failing.length > shown.length ? [`(and ${failing.length - shown.length} more)`] : [];
  const why = typeof out.reason === 'string' && out.reason.trim() ? out.reason.trim() : 'the checks failed';
  return [
    `The pull request's checks failed after your last build (${why}).`,
    ...(shown.length ? ['', 'Failing checks:', ...shown, ...more] : []),
    '',
    'CI runs on the pull request merged with the latest base branch, so a change that landed on the base since this job started can break it even when the branch passes on its own.',
    'The worktree holds the base as of the last sync, which may be older than what CI used. Find what the failing checks run and fix the cause; if it comes from a newer base change you cannot see here, write the change so it does not depend on it. The next test stage runs on the branch merged with the latest base.',
  ].join('\n');
}

/**
 * What a plan is told when its SCOPE block was missing or bad. Same wording and example as the plan prompt, and it says the
 * block goes in the reply: a plan stage runs in Claude Code's plan mode, which tells the model to write its plan to a plan file,
 * and the pipeline only ever reads the reply (job 3c70469d's first plan put its block there and said so).
 */
export function planRetryFeedback(why: string): string {
  const rule = SCOPE_BLOCK_RULE.charAt(0).toUpperCase() + SCOPE_BLOCK_RULE.slice(1);
  return [
    `Your last plan was rejected: ${why}.`,
    'Write the whole plan again, as your reply. It must end with the scope block described below.',
    `${rule}. ${SCOPE_BLOCK_IN_REPLY}. Do not write a plan file. For example:`,
    '',
    SCOPE_BLOCK_EXAMPLE,
  ].join('\n');
}

/** A list of files for a short message: the first few, then how many more. */
export function namedFiles(files: string[], n = MAX_NAMED): string {
  return files.length > n ? `${files.slice(0, n).join(', ')} and ${files.length - n} more` : files.join(', ');
}

/** The scope as a bullet list, for a prompt. */
export const scopeLines = (scope: string[] | undefined): string => (scope?.length ? scope.map((x) => `- ${x}`).join('\n') : '(none)');

export const outputOf = (s: Stage): StageOutput => (s.output && typeof s.output === 'object' ? (s.output as StageOutput) : {});

/** The files a test stage asked for, if it asked. */
const extraOf = (s: Stage): string[] => {
  const extra = s.name === 'test' ? outputOf(s).extraScope : undefined;
  return Array.isArray(extra) ? extra.filter((x) => typeof x === 'string' && x !== '') : [];
};

/**
 * The files a person approved: the plan's scope, plus the files a test stage asked for when the very next plan approval after it was
 * granted (ADR 0026). Undefined when no plan with a scope is on record. A question that was cut off by a restart is not an answer.
 */
export function approvedScope(stages: Stage[]): string[] | undefined {
  const live = stages.filter((s) => !outputOf(s).interrupted);
  const planAt = live.findLastIndex((s) => s.name === 'plan' && s.status === 'passed');
  const scope = planAt < 0 ? undefined : outputOf(live[planAt]!).scope;
  if (!Array.isArray(scope) || scope.length === 0) return undefined;
  const added = live.flatMap((s, i) => {
    if (i < planAt || extraOf(s).length === 0) return [];
    const next = live.slice(i + 1).find((x) => x.name === 'approve-plan' || x.name === 'test');
    return next?.name === 'approve-plan' && next.status === 'passed' ? extraOf(s) : [];
  });
  return [...new Set([...scope, ...added])];
}

/** How many times one job may ask for the plan's approval: the plan itself, and once for more files. */
const MAX_PLAN_QUESTIONS = 2;

/**
 * Whether a passed plan is small enough to go to the person without the separate plan check (`skipCritiqueUpTo`): its scope names at
 * most that many files, each one exactly. A glob can cover any number of files, so a plan with one is always checked.
 */
export function isSmallPlan(plan: Stage | undefined, upTo: number): boolean {
  const scope = plan ? outputOf(plan).scope : undefined;
  return Array.isArray(scope) && scope.length > 0 && scope.length <= upTo && scope.every((p) => typeof p === 'string' && !/[*?]/.test(p) && !p.endsWith('/'));
}

/** How much of one stage's text goes into a prompt. */
export const MAX_PROMPT_TEXT = 12_000;
export const clip = (s: string, n = MAX_PROMPT_TEXT) => (s.length > n ? `${clipText(s, n)}\n[cut: ${s.length - n} more characters]` : s);

/** How many earlier rejections a rebuild is shown, and how much of each. */
const MAX_EARLIER = 3;
const MAX_EARLIER_CHARS = 4000;

/** What earlier test and review stages rejected before `s`, newest first. A rebuild starts with no memory, so without this it can bring an old fault back. */
function earlierRejections(live: Stage[], s: Stage): string {
  const texts = live
    .slice(0, live.indexOf(s))
    .filter((x) => (x.name === 'test' || x.name === 'review') && x.status === 'failed')
    .flatMap((x) => {
      const text = outputOf(x).result?.trim();
      return text ? [`The ${x.name} stage, on an earlier build:\n\n${clip(text, MAX_EARLIER_CHARS)}`] : [];
    });
  if (!texts.length) return '';
  return `\n\nEarlier builds were rejected for the faults below. They were worked on since. Do not bring them back:\n\n${texts.reverse().slice(0, MAX_EARLIER).join('\n\n')}`;
}

/**
 * Work out what should happen next from a job's recorded stages alone. It reads no memory and no
 * events, so a fresh process can call it after a restart and land on the same answer.
 *
 * Stages whose run was cut short by a restart are marked `interrupted` and ignored, so they run again.
 */
export function decide(job: Pick<Job, 'status'> & Partial<Pick<Job, 'title'>>, allStages: Stage[], maxBuilds: number, handOver = false, skipCritiqueUpTo = 0): Action {
  if (job.status === 'done') return { kind: 'done' };
  if (job.status === 'failed' || job.status === 'cancelled') return { kind: 'wait' };

  const live = allStages.filter((s) => !outputOf(s).interrupted);
  const last = (name: string): Stage | undefined => [...live].reverse().find((s) => s.name === name);
  const at = (s: Stage) => live.indexOf(s);
  const broke = (s: Stage) => (outputOf(s).error ? ({ kind: 'fail', reason: `${s.name} failed: ${outputOf(s).error}` } as const) : undefined);

  const worktree = last('worktree');
  if (!worktree) return { kind: 'worktree' };
  if (worktree.status === 'running') return { kind: 'wait' };
  if (worktree.status === 'failed') return broke(worktree) ?? { kind: 'fail', reason: 'worktree failed' };

  // A restart is putting the worktree back to its last commit. Nothing runs until that is done.
  if (last('reset')?.status === 'running') return { kind: 'wait' };

  for (const name of ['plan', 'critique'] as const) {
    const s = last(name);
    if (!s && name === 'critique' && isSmallPlan(last('plan'), skipCritiqueUpTo)) continue;
    if (!s) return { kind: 'stage', name };
    if (s.status === 'running') return { kind: 'wait' };
    if (s.status === 'failed') {
      // A plan without a usable SCOPE block is asked for again once. Nothing is built without an approved scope.
      const why = name === 'plan' ? outputOf(s).scopeError : undefined;
      if (why) {
        const tries = live.filter((x) => x.name === 'plan').length;
        if (tries < MAX_PLAN_TRIES) {
          return {
            kind: 'stage',
            name: 'plan',
            feedback: planRetryFeedback(why),
          };
        }
        return { kind: 'fail', reason: `the plan still had no usable SCOPE block after ${tries} tries: ${why}` };
      }
      return broke(s) ?? { kind: 'fail', reason: `${name} failed` };
    }
  }

  const planOk = last('approve-plan');
  if (!planOk) return { kind: 'approve', which: 'plan' };
  if (planOk.status === 'running') return { kind: 'wait' };
  if (planOk.status === 'failed') return { kind: 'cancelled' };

  const builds = live.filter((s) => s.name === 'build').length;
  // An edit stage whose commit was refused for files outside the approved scope counts as a failed attempt:
  // the files go back to the build stage, until the build budget is spent.
  const scopeRetry = (s: Stage): Action | undefined => {
    const files = outputOf(s).outOfScope;
    if (!Array.isArray(files) || files.length === 0) return undefined;
    if (builds >= maxBuilds) {
      return { kind: 'fail', reason: `${s.name} left files outside the approved scope after ${builds} build attempts: ${namedFiles(files)}`, outOfScope: files };
    }
    const also = outputOf(s).verdict === 'FAIL' && outputOf(s).result?.trim() ? `\n\nThe ${s.name} stage also failed:\n\n${outputOf(s).result!.trim()}` : '';
    const shown = files.slice(0, MAX_FEEDBACK_FILES);
    const more = files.length > shown.length ? `\n(and ${files.length - shown.length} more)` : '';
    return {
      kind: 'stage',
      name: 'build',
      feedback: `These files are outside the approved scope; remove them or revert them:\n${shown.map((f) => `- ${f}`).join('\n')}${more}\n\nThe ${s.name} stage left them behind. Do not create or change any file that the scope does not list.${also}`,
    };
  };
  const build = last('build');
  if (!build) return { kind: 'stage', name: 'build' };
  if (build.status === 'running') return { kind: 'wait' };
  if (build.status === 'failed') return scopeRetry(build) ?? broke(build) ?? { kind: 'fail', reason: 'build failed' };

  const after = (name: string, since: Stage = build) => live.filter((s) => s.name === name && at(s) > at(since)).pop();

  // Before the test stage of each round, the latest base is merged into the branch, so the test sees what CI will see.
  const sync = after('sync');
  if (!sync) return { kind: 'sync' };
  if (sync.status === 'running') return { kind: 'wait' };
  if (sync.status === 'failed') {
    const conflicts = outputOf(sync).conflicts;
    if (Array.isArray(conflicts) && conflicts.length) {
      return { kind: 'fail', reason: `the latest base branch could not be merged into the job branch: conflicts in ${namedFiles(conflicts.map(String))}` };
    }
    return broke(sync) ?? { kind: 'fail', reason: 'sync failed' };
  }

  /** The work needs files nobody approved: ask the person, once per job. */
  const askMore = (s: Stage): Action | undefined => {
    const extra = extraOf(s);
    return extra.length && !after('approve-plan', s) && live.filter((x) => x.name === 'approve-plan').length < MAX_PLAN_QUESTIONS ? { kind: 'approve', which: 'plan', extra } : undefined;
  };

  // Order: build, sync, test, docs, review. Each edit stage ends in a commit, so review judges the last one and nothing edits the code after it.
  const judged = (name: 'test' | 'review'): Action | undefined => {
    const s = after(name);
    if (!s) return { kind: 'stage', name };
    if (s.status === 'running') return { kind: 'wait' };
    if (s.status === 'failed') {
      const hard = broke(s);
      if (hard) return hard;
      const scoped = scopeRetry(s);
      if (scoped) return scoped;
      const why = outputOf(s).result?.trim() || `the ${name} stage failed with no detail`;
      // Without a build left the answer could not be used. An open or denied question was handled above, with the plan's own.
      const ask = builds < maxBuilds ? askMore(s) : undefined;
      if (ask) return ask;
      const extra = extraOf(s);
      const added = extra.length && after('approve-plan', s) ? `The person approved these extra files, so you may change them now:\n${extra.map((f) => `- ${f}`).join('\n')}\n\n` : '';
      if (builds >= maxBuilds) {
        const reason = `${name} still failing after ${builds} build attempts`;
        // A PR from an earlier round is already there to look at. Otherwise the work goes out once, marked not ready (ADR 0023).
        if (!handOver || last('pr')) return { kind: 'fail', reason };
        const sent = after('handover', s);
        if (!sent) return { kind: 'handover', from: name, reason };
        if (sent.status === 'running') return { kind: 'wait' };
        const url = sent.status === 'passed' ? outputOf(sent).url : undefined;
        return { kind: 'fail', reason, ...(typeof url === 'string' && url && { unfinished: url }) };
      }
      return { kind: 'stage', name: 'build', feedback: `${added}The ${name} stage rejected your last build:\n\n${clip(why)}${earlierRejections(live, s)}` };
    }
    // The checks passed, but a document outside the scope is now wrong. The docs stage comes next and can use the answer, so no build is needed.
    return askMore(s);
  };
  const tested = judged('test');
  if (tested) return tested;

  const docs = after('docs');
  if (!docs) return { kind: 'stage', name: 'docs' };
  if (docs.status === 'running') return { kind: 'wait' };
  if (docs.status === 'failed') return scopeRetry(docs) ?? broke(docs) ?? { kind: 'fail', reason: 'docs failed' };

  const reviewed = judged('review');
  if (reviewed) return reviewed;

  // Everything from here on belongs to this build round: a rebuild after failing checks opens the PR step again (it pushes the new
  // commits to the same PR), waits for the checks of the new head, and only then asks for the merge.
  const pr = after('pr');
  if (!pr) return { kind: 'pr' };
  if (pr.status === 'running') return { kind: 'wait' };
  if (pr.status === 'failed') return broke(pr) ?? { kind: 'fail', reason: 'pr failed' };

  // The merge card goes out only once the PR's checks have passed.
  const checks = after('checks', pr);
  if (!checks) return { kind: 'checks' };
  if (checks.status === 'running') return { kind: 'wait' };
  if (checks.status === 'failed') {
    const out = outputOf(checks);
    const reason = typeof out.reason === 'string' && out.reason ? out.reason : undefined;
    if (!reason) return broke(checks) ?? { kind: 'fail', reason: 'checks failed' };
    const failing = failingChecks(out);
    if (out.kind === 'failing') {
      if (builds >= maxBuilds) return { kind: 'fail', reason: `checks still failing after ${builds} build attempts: ${reason}`, ...(failing.length && { checks: failing }) };
      return { kind: 'stage', name: 'build', feedback: checksFeedback(out) };
    }
    return { kind: 'fail', reason: `checks failed: ${reason}` };
  }

  // A draft ends here, with its PR open and green: whether to merge it is for a person, on the PR itself (ADR 0019).
  if (isDraftTitle(job.title ?? '')) return { kind: 'done' };

  const ok = after('approve-merge', checks);
  const merge = after('merge', checks);
  const refusedSince = (since: Stage) => merge !== undefined && at(merge) > at(since) && merge.status === 'failed';
  if (!ok) return { kind: 'approve', which: 'merge' };
  if (ok.status === 'running') return { kind: 'wait' };
  if (ok.status === 'failed') return { kind: 'cancelled' };
  if (merge && at(merge) > at(ok)) {
    if (merge.status === 'running') return { kind: 'wait' };
    if (merge.status === 'passed') return eyes(merge);
    // A merge that failed for good (not just refused) ends the job. Asking again would loop on the same commit.
    const hard = broke(merge);
    if (hard) return hard;
    // The merge was refused. Ask again, because the person may have fixed what was wrong.
    return refusedSince(ok) ? { kind: 'approve', which: 'merge', renewed: true } : { kind: 'wait' };
  }
  return { kind: 'merge' };

  /**
   * After the merge (ADR 0015): wait for the deploy, look at the live site, and offer a revert only on positive evidence that
   * the merge broke something (the host said the build failed, or a check kept failing). Every way out ends the job done:
   * the change is on the base whatever the Eyes found, so nothing here fails or cancels the job.
   */
  function eyes(merged: Stage): Action {
    const deploy = after('deploy', merged);
    if (!deploy) return { kind: 'deploy' };
    if (deploy.status === 'running') return { kind: 'wait' };
    let broken: Stage;
    if (deploy.status === 'failed') {
      if (outputOf(deploy).kind !== 'failed') return { kind: 'done' };
      broken = deploy;
    } else {
      if (outputOf(deploy).skipped) return { kind: 'done' };
      const look = after('live', deploy);
      if (!look) return { kind: 'live' };
      if (look.status === 'running') return { kind: 'wait' };
      if (look.status === 'passed' || outputOf(look).kind !== 'failing') return { kind: 'done' };
      broken = look;
    }
    const asked = after('approve-revert', broken);
    if (!asked) return { kind: 'approve', which: 'revert' };
    if (asked.status === 'running') return { kind: 'wait' };
    if (asked.status === 'failed') return { kind: 'done' };
    const revert = after('revert', asked);
    if (!revert) return { kind: 'revert' };
    if (revert.status === 'running') return { kind: 'wait' };
    return { kind: 'done' };
  }
}
