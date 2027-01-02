import { definePlugin, type BuligEvent, type Job, type PluginContext, type Stage } from '@bulig/plugin-sdk';
import { MAX_SCOPE_ENTRIES, matchesScope, normalizeScopeEntry, parseScopeBlock } from '@bulig/scope';
import { approvedScope, CLAUDE_STAGES, clip, decide, isSmallPlan, outputOf, parseVerdict, scopeLines, type Action, type ClaudeStage, type StageOutput } from './decide.ts';
import { LIMITS_RULE, renderPrompt } from './prompts.ts';
import { armOf, loadExperiment } from './experiments.ts';
import { eyesFor, parseEyes } from './eyes.ts';
import { parsePackRepos, withoutPackJobs } from './pack-repos.ts';
import { parseRepoInstructions, readRepoFile, wantsRepoFile } from './repo-file.ts';
import { createRecaller, notesFor as recallNotes, parseRecallMode, parseRecallRecord, type Recaller, type RecallRecord } from './recall.ts';
import { clipText, isDraftTitle, parsePlain } from '@bulig/text';
import { parseScreenNote, refusalError, screenLine, type ScreenNote } from '@bulig/secret-scan';

export { decide, namedFiles, parseVerdict, type Action } from './decide.ts';
export { PARSED_FIELDS, DISPLAY_FIELDS, type LeadsTo, type ParsedField, type ParserSite, type DisplayField } from './parsed-fields.ts';
export { AT_NOTE, DATA_RULE, DATA_SLOTS, LIMITS_RULE, REPO_FILE_INTRO, renderPrompt } from './prompts.ts';
export { ARMS, armOf, experimentExists, loadExperiment, type Arm, type Experiment } from './experiments.ts';
export { parseRepoInstructions, readRepoFile, wantsRepoFile, MAX_REPO_FILE_CHARS, REPO_FILE, type RepoInstructions, type RepoFile } from './repo-file.ts';
export { isPackRepo, parsePackRepos } from './pack-repos.ts';
export { parseEyes, eyesFor, repoPath, MIN_POLL_MS, MAX_EYES_CHECKS, type EyesRepo, type EyesCheck, type EyesDeploy } from './eyes.ts';
export { NOTES_HEADER, RECALL_TIMEOUT_MS, notesBlock, parseItems, parseRecallMode, parseRecallRecord, type RecallItem, type RecallMode, type RecallRecord } from './recall.ts';

export interface PipelineConfig {
  /** `strong` plans, checks the plan and reviews; `standard` tests and writes docs; `build` builds, and is `standard` when not set. */
  models?: { strong?: string; standard?: string; build?: string };
  /** Most times the build stage may run for one job: a whole number, 1 or more. Anything else stops the start. Default 2. */
  maxBuildAttempts?: number;
  /**
   * The short route: a plan whose scope names at most this many files, each one exactly (no glob), goes to the person without the
   * separate plan check (the critique stage). The card says so. The tests and the independent review always run. Default 0: every
   * plan is checked.
   */
  skipCritiqueUpTo?: number;
  /**
   * From this build on, and only once a review has sent the work back, the reviewer may pass a change whose only faults are rare and
   * harmless, with every one listed (ADR 0025). The merge card and the PR say so. Until then any shown break of the task fails the
   * review. Default 0: never.
   */
  limitsFromBuild?: number;
  /** Branch name prefix. Default "bulig". */
  branchPrefix?: string;
  /** Which unfinished jobs to pick up when the kernel starts: all of them, none, or a list of job ids. Default all. */
  resume?: 'all' | false | string[];
  /** Keep the worktree and branch of a job that failed or was cancelled, for a look. Default false: they are removed. */
  keepFailedWorktrees?: boolean;
  /**
   * When the tests or the review still fail and the build attempts are spent, push the work and open a draft PR titled "[not ready]" that
   * lists what is wrong (ADR 0023). The job still ends failed, and nothing here can merge it. Default false: the work is thrown away.
   */
  handOverUnfinished?: boolean;
  /** Globs that are always allowed to change, whatever the plan says (for example a test runner's results file). A bad entry stops the start. Default none. */
  scopeAlwaysAllow?: string[];
  /** "enforce" refuses a commit with files outside the approved scope. "warn" commits them and lists them in the PR. Default "enforce". */
  scopeMode?: 'enforce' | 'warn';
  /** Accept a plan whose scope matches every file (such as **). Default false. */
  allowBroadScope?: boolean;
  /**
   * The event that carries a finished Claude run. "stage.completed" is the worker's own. A gate plugin such as
   * gate-evidence sits between the two: it listens for stage.completed and says "stage.checked", and then this must
   * be "stage.checked". gate-promise ends the chain with "stage.screened" (it reads gate-evidence's stage.checked when both
   * are on, so only one event reaches this plugin). The CLI sets it for you. Default "stage.completed".
   */
  stageResultEvent?: 'stage.completed' | 'stage.checked' | 'stage.screened';
  /**
   * After the merge (ADR 0015): per repo alias, how to tell the merge commit is live and which URLs to look at then. A repo with no
   * entry skips the Eyes and its job ends done at the merge, as before. Setting this needs the revert.request grant.
   */
  eyes?: Record<string, unknown>;
  /**
   * Notes from past jobs, from the memory plugin, before the plan (ADR 0016 point 5). Needs the memory.read grant; without it no
   * recall is asked. "shadow" stores the notes on the plan stage and shows them in `bulig history`, and puts them in no prompt.
   * "inject" also puts them in the plan and build prompts, in one fenced block marked as data. Default "shadow".
   */
  recall?: 'shadow' | 'inject';
  /**
   * Per repo alias, whether its CLAUDE.md reaches the model (ADR 0017 step 9): `{ "path": ..., "mode": "data" }` puts it in every
   * stage's prompt inside a data block. Default off. The worker never loads a repository's own Claude Code files either way.
   */
  repoInstructions?: Record<string, unknown>;
  /**
   * Folders of the repositories a pack owns (ADR 0021). This pipeline ignores every job on one of them: it does not start it, resume it,
   * cancel it or clean it up. The pack does. Default none.
   */
  packRepos?: string[];
  /**
   * The name of one prompt experiment to run (ADR 0020), a folder in this plugin's experiments/. Half of the jobs, picked by their id,
   * get its wording for one stage. Default none. The wording is never in the config: it is what the worker obeys, so it is reviewed as code.
   */
  experiment?: string;
}

const READONLY = new Set<ClaudeStage>(['plan', 'critique', 'review']);
/** Stages that can leave half-written files behind if the process dies in them. A sync cut off mid-merge leaves a half-done merge. */
const EDITING = new Set(['build', 'sync', 'test', 'docs', 'reset']);
/**
 * Stages with no process behind them that writes into the worktree: a person's approval, the wait for the PR's checks (the
 * github plugin only reads GitHub), and the deploy wait and the live check after the merge (they only read). They do not hold up
 * the cleanup of a job that ended.
 */
const idleWhileRunning = (name: string) => name.startsWith('approve-') || name === 'checks' || name === 'deploy' || name === 'live';
/** The stages after the merge (ADR 0015). A /cancel during one stops the watching; the change stays merged and the job ends done. */
const EYES_STAGES = new Set(['deploy', 'live', 'approve-revert', 'revert']);
const SHA40 = /^[0-9a-f]{40}$/;
const STRONG = new Set<ClaudeStage>(['plan', 'critique', 'review']);
/** Feedback holds one whole rejection and three earlier ones, which decide() has each cut to size, so it gets more room (ADR 0028). */
const MAX_FEEDBACK = 30_000;
/** The most files one job may ask for after its plan was approved (ADR 0026). */
const MAX_EXTRA_FILES = 5;

/** One line, no hidden characters, cut at n. */
const shortLine = (s: string, n: number) => clipText(s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim(), n);
/** The strings in a list, as short lines: at most `max` of them, each cut at n. */
const lines = (v: unknown, max: number, n: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => shortLine(x, n)) : [];
/** What an unconfirmed claim was about, for the card, by the words the gates open their lines with. */
const CLAIMS_ABOUT: readonly (readonly [RegExp, string])[] = [
  [/^Unverified: no record of a test run/, 'that it ran the tests'],
  [/^Unverified: the only test run this turn failed/, 'that the tests passed'],
  [/^Unverified: no record of a build/, 'that it ran the code checks'],
  [/^Unverified: the only (?!test run)[a-z ]+ this turn failed/, 'that the code checks passed'],
  [/^Unverified: no record of a file edit/, 'that it changed or deleted a file'],
  [/^Unverified: no record of reading a file or a diff/, 'that it read the work'],
  [/^Unverified: no record of (?:a search or read|reading (?!a file or a diff))/, 'something about a file'],
  [/^Unfulfilled promise: /, 'that it will do something later'],
];
/** Where a screen's hit was, for the card, by the field names of its note. */
const SCREEN_PLACES: readonly (readonly [RegExp, string])[] = [
  [/^pr\./, "the pull request's text"],
  [/^(?:commit|push|changes)\.(?:added|binary|objects|patch)/, 'the changed files'],
  [/^(?:commit|push|changes)\.files\[\]|^changedPaths|^branch/, 'a file or branch name'],
  [/^commit\.message|^(?:push|changes)\.commits\[\]/, 'a commit message'],
  [/^(?:result|error|evidence\[\]|sessionId|repoFacts)/, "the AI's own notes"],
];
/** The line a gate ends its list with when it found more than it names (gate-evidence and gate-promise). */
const GATE_MORE = /^(?:Unverified|Unfulfilled promise): \.\.\. and (\d+) more\b/;
/** The most files outside the scope a card names before it counts the rest. */
const MAX_OUTSIDE_NAMED = 20;
/** The github plugin's report on a PR's files, or undefined when it is not one: then nothing is claimed about them. */
const parseScopeCheck = (v: unknown): StageOutput['scopeCheck'] => {
  const c = (v ?? {}) as { outside?: unknown; outsideCount?: unknown; allowed?: unknown };
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  return Array.isArray(c.outside) && count(c.outsideCount) && count(c.allowed) ? { outside: lines(c.outside, 50, 300), outsideCount: c.outsideCount, allowed: c.allowed } : undefined;
};
/** One line of the short card's safety list (ADR 0029). `ok` is true only for what the record proves. */
interface SafeLine {
  ok: boolean;
  text: string;
}
/** A config value for an error message. String() for a number: JSON would show NaN and Infinity as null. */
const shownValue = (v: unknown): string => clipText(typeof v === 'number' ? String(v) : (JSON.stringify(v) ?? String(v)), 200);
/**
 * Check scopeAlwaysAllow with the rules the commit step uses, so a bad entry stops the start instead of the first commit, after the
 * plan and the build are paid for. Only a missing setting means no list. A good list is given back as written: the github plugin
 * cleans and checks it again, and only it can look for symlinks, which needs a worktree.
 */
function parseAlwaysAllow(given: unknown, allowBroad: boolean): string[] {
  if (given === undefined) return [];
  if (!Array.isArray(given)) throw new Error(`pipeline-dev: scopeAlwaysAllow must be a list of paths or globs, not ${shownValue(given)}`);
  const problems: string[] = [];
  for (const entry of given as unknown[]) {
    if (typeof entry !== 'string') {
      problems.push(`${shownValue(entry)}: not a string`);
      continue;
    }
    const r = normalizeScopeEntry(entry, { allowBroad });
    if (!r.ok) problems.push(r.error);
  }
  if (problems.length) throw new Error(`pipeline-dev: scopeAlwaysAllow has bad entries: ${problems.join('; ')}`);
  return given as string[];
}

/** Each register makes a recaller with its own timers; stop() clears them. */
const recallers = new Set<Recaller>();

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '') || 'job';

export default definePlugin({
  manifest: {
    name: 'pipeline-dev',
    version: '0.1.0',
    sdk: '1',
    description: 'The dev pipeline: plan, critique, approve, build, sync with the base, test, docs, commit, review, PR, checks, approve, merge, then the Eyes: deploy, live check, and a revert offer.',
    provides: { stages: ['plan', 'critique', 'build', 'test', 'review', 'docs'] },
    subscribes: [
      'kernel.started',
      'job.created',
      'worktree.ready',
      'worktree.failed',
      'worktree.reset.done',
      'worktree.reset.failed',
      'worktree.cleaned',
      'commit.done',
      'commit.failed',
      'job.status',
      'cancel.requested',
      'stage.completed',
      'stage.checked',
      'stage.screened',
      'stage.failed',
      'approval.granted',
      'approval.denied',
      'sync.done',
      'sync.failed',
      'pr.opened',
      'pr.failed',
      'checks.passed',
      'checks.failed',
      'pr.merged',
      'merge.refused',
      'merge.failed',
      'deploy.done',
      'deploy.failed',
      'live.passed',
      'live.failed',
      'revert.opened',
      'revert.failed',
      'memory.recalled',
    ],
    emits: [
      'worktree.requested',
      'worktree.reset.requested',
      'worktree.cleanup.requested',
      'commit.requested',
      'sync.requested',
      'stage.requested',
      'approval.requested',
      'pr.requested',
      'checks.requested',
      'merge.requested',
      'deploy.requested',
      'live.requested',
      'revert.requested',
      'memory.recall.requested',
      'pipeline.failed',
    ],
    needs: ['merge.request', 'jobs.write', 'revert.request', 'memory.read'],
  },
  stop() {
    for (const r of recallers) r.stop();
    recallers.clear();
  },
  register(kernel: PluginContext) {
    // Everything below sees only this context, so no handler can meet a job a pack owns (ADR 0021).
    const ctx = withoutPackJobs(kernel, parsePackRepos((kernel.config as PipelineConfig).packRepos));
    ctx.require('merge.request');
    ctx.require('jobs.write');
    const cfg = ctx.config as PipelineConfig;
    const strong = cfg.models?.strong ?? 'opus';
    const standard = cfg.models?.standard ?? 'sonnet';
    const builder = cfg.models?.build ?? standard;
    // Only a missing setting gets the default. Anything else that is no count, null too, would leave the build loop without the limit that was meant.
    const maxBuilds = cfg.maxBuildAttempts === undefined ? 2 : cfg.maxBuildAttempts;
    // String() for a number: JSON would show NaN and Infinity as null.
    if (!Number.isInteger(maxBuilds) || maxBuilds < 1) throw new Error(`pipeline-dev: maxBuildAttempts must be a whole number, 1 or more, not ${typeof maxBuilds === 'number' ? String(maxBuilds) : JSON.stringify(maxBuilds)}`);
    const skipCritiqueUpTo = cfg.skipCritiqueUpTo ?? 0;
    if (!Number.isInteger(skipCritiqueUpTo) || skipCritiqueUpTo < 0) throw new Error(`pipeline-dev: skipCritiqueUpTo must be a whole number, 0 or more, not ${JSON.stringify(skipCritiqueUpTo)}`);
    const limitsFromBuild = cfg.limitsFromBuild ?? 0;
    if (!Number.isInteger(limitsFromBuild) || limitsFromBuild < 0) throw new Error(`pipeline-dev: limitsFromBuild must be a whole number, 0 or more, not ${JSON.stringify(limitsFromBuild)}`);
    /**
     * Whether the next review may pass with listed limits: an earlier review of this job sent the work back, and the build count is
     * reached. Builds are counted as decide() does. A build redone for failed tests, the scope or the PR's checks is not a review.
     */
    const mayList = (stages: Stage[]): boolean => {
      const live = stages.filter((s) => !outputOf(s).interrupted);
      return limitsFromBuild > 0 && live.some((s) => s.name === 'review' && outputOf(s).verdict === 'FAIL') && live.filter((s) => s.name === 'build').length >= limitsFromBuild;
    };
    /** Whether the review on record was given that exception. Read from its stage, so a setting changed since then cannot hide it. */
    const listed = (stages: Stage[]): boolean => outputOf(lastOf(stages, 'review') ?? ({ output: null } as Stage)).mayListLimits === true;
    const LIMITS_FACT = 'An earlier review sent this change back, so this one could pass it with rare, harmless faults listed. Read KNOWN LIMITS in the review, if it has one, before you merge. The PR holds more of the list than a card can.';
    const prefix = cfg.branchPrefix ?? 'bulig';
    const scopeMode = cfg.scopeMode ?? 'enforce';
    if (scopeMode !== 'enforce' && scopeMode !== 'warn') throw new Error(`pipeline-dev: scopeMode must be "enforce" or "warn", not ${JSON.stringify(scopeMode)}`);
    const allowBroad = cfg.allowBroadScope === true;
    const scopeAllow = parseAlwaysAllow(cfg.scopeAlwaysAllow, allowBroad);
    const resultEvent = cfg.stageResultEvent ?? 'stage.completed';
    if (resultEvent !== 'stage.completed' && resultEvent !== 'stage.checked' && resultEvent !== 'stage.screened') {
      throw new Error(`pipeline-dev: stageResultEvent must be "stage.completed", "stage.checked" or "stage.screened", not ${JSON.stringify(resultEvent)}`);
    }
    // Checked here, so a bad entry stops the start instead of a job after its merge. Only a config with Eyes needs the revert grant.
    const eyes = parseEyes(cfg.eyes);
    if (eyes) ctx.require('revert.request');
    const recallMode = parseRecallMode(cfg.recall);
    // Read once, so what is sent is what the hash on the request was made from. A bad name or bad files stop the start.
    const experiment = cfg.experiment === undefined ? undefined : loadExperiment(cfg.experiment);
    if (experiment) ctx.log.info(`pipeline-dev: experiment ${experiment.name} (version ${experiment.hash}) is on for the ${experiment.stage} stage`);
    const repoInstructions = parseRepoInstructions(cfg.repoInstructions);
    const optedIn = repoInstructions.filter((r) => r.mode === 'data').map((r) => r.alias);
    if (optedIn.length) ctx.log.info(`pipeline-dev: repoInstructions gives the CLAUDE.md of these repos to the model as data: ${optedIn.join(', ')}`);
    const recaller = createRecaller({
      ctx,
      mode: recallMode,
      self: 'pipeline-dev',
      // The answer or the timeout arrives outside the queue. The job goes on in its turn, where perform() finds the recall settled.
      resume: (jobId) => void guard(jobId, () => advance(jobId)).catch((err: unknown) => ctx.log.error(`pipeline-dev: job ${jobId} could not go on after its recall: ${err instanceof Error ? err.message : String(err)}`)),
    });
    recallers.add(recaller);
    /** The notes block for a prompt: only when the recall was made in inject mode and the setting is still inject, and only when there are notes. */
    const notesFor = (rec: RecallRecord | undefined) => recallNotes(recallMode, rec);
    /** The recall stored on the approved plan, which the build prompt carries. */
    const planRecall = (stages: Stage[]) => parseRecallRecord(outputOf([...stages].reverse().find((s) => s.name === 'plan' && s.status === 'passed') ?? ({ output: null } as Stage)).recall);

    /**
     * A running stage whose claim was taken under an older lease generation than this kernel's was left by a kernel that is gone
     * or lost its lease (ADR 0010). One of this generation is live work and resume leaves it alone. A stage with no claim began
     * before claims existed, so no live kernel owns it. Generations come from the record, so two machines' clocks do not matter.
     */
    const leftByOldKernel = (s: Stage) => s.status === 'running' && (s.claimGeneration ?? 0) < ctx.generation;

    /** Edit stages whose Claude run is done and whose commit is still being made. Lost on a restart, which just reruns the stage. */
    const committing = new Map<string, { stage: string; status: 'passed' | 'failed'; out: StageOutput }>();
    const stagesOf = async (jobId: string) => (await ctx.jobs.stages(jobId)).filter((s) => !outputOf(s).interrupted);
    const lastOf = (stages: Stage[], name: string) => [...stages].reverse().find((s) => s.name === name);
    const runningStage = async (jobId: string, name: string) => (await ctx.jobs.stages(jobId)).find((s) => s.name === name && s.status === 'running');
    const textOf = (stages: Stage[], name: string) => outputOf(lastOf(stages, name) ?? ({ output: null } as Stage)).result ?? '';

    /**
     * What a gate found out about the latest run of each named stage: the one-line count of tool calls and any
     * unverified claims. Empty when no gate ran. It is model-derived text, so on a card it goes inside the marked block with the plan and the review.
     */
    const evidenceBlock = (stages: Stage[], names: string[]): string => {
      const rows = names.flatMap((name) => {
        const out = outputOf(lastOf(stages, name) ?? ({ output: null } as Stage));
        if (typeof out.evidenceSummary !== 'string') return [];
        return [`${name}: ${out.evidenceSummary}`, ...(out.unverified ?? []).map((u) => `  ${u}`)];
      });
      const evidence = rows.length ? clip(`EVIDENCE (from the tool-use records of each stage, not from the model's text)\n${rows.join('\n')}`, 1500) : '';
      // gate-promise: promises with no live job id behind them. Its own block, so it shows with or without gate-evidence.
      const promised = names.flatMap((name) => (outputOf(lastOf(stages, name) ?? ({ output: null } as Stage)).promises ?? []).map((u) => `${name}: ${u}`));
      const promises = promised.length ? clip(`PROMISES (stage text that promises later work with no live job id)\n${promised.join('\n')}`, 1000) : '';
      return [evidence, promises].filter(Boolean).join('\n\n');
    };

    /**
     * What the worker's screen flagged in the latest run of each named stage (ADR 0017 points 4 and 5): credential-shaped text, by kinds
     * and places only, never the text. Built from the stored note, which parseScreenNote cleaned, so it is Bulig's own line and goes in
     * the card's `facts`, outside the block of model text. Empty when nothing was flagged.
     */
    const screenFacts = (stages: Stage[], names: string[], advice = 'look before you approve'): string[] => {
      const rows = names.flatMap((name) => {
        const note = parseScreenNote(outputOf(lastOf(stages, name) ?? ({ output: null } as Stage)).screen);
        return note?.flagged ? [`${name}: ${screenLine(note)}`] : [];
      });
      return rows.length ? [`SCREEN (credential-shaped text the screens saw (the worker's and the github plugin's), by kind and place; ${advice})`, ...rows] : [];
    };
    /** The PR body's list of files committed outside the scope (scopeMode "warn"). Empty when there are none. */
    const warnedFiles = (stages: Stage[]): string[] => [...new Set(stages.flatMap((st) => outputOf(st).scopeWarning ?? []))];
    const warnedSection = (stages: Stage[]): string[] => {
      const files = warnedFiles(stages);
      return files.length ? [`## Files outside the approved scope\n\nscopeMode is "warn", so these were committed anyway. Check each one:\n\n${files.map((f) => `- ${f}`).join('\n')}`] : [];
    };
    /** The worker's flag and the github door's flag, as one: every kind and every place either named. parseScreenNote cleans and orders it. */
    const joinFlags = (a: unknown, b: ScreenNote): ScreenNote => {
      const was = parseScreenNote(a);
      if (!was?.flagged) return b;
      return parseScreenNote({ refused: false, flagged: true, kinds: [...was.kinds, ...b.kinds], fields: [...was.fields, ...b.fields] }) ?? b;
    };
    const withEvidence = (block: string, text: string) => (block ? `${block}\n\n${text}` : text);

    // ----- the short card (ADR 0029) -----

    /** A stage's words for a person who does not code, for the card only. Empty when it wrote none, which the card says. */
    const plainOf = (stages: Stage[], from: string) => ({ from, text: parsePlain(textOf(stages, from)) ?? '' });
    const proven = (text: string): SafeLine => ({ ok: true, text });
    const warning = (text: string): SafeLine => ({ ok: false, text });
    const nothingMerges = (job: Pick<Job, 'title'>): SafeLine =>
      proven(isDraftTitle(job.title) ? 'This is a draft job: Bulig opens a pull request and never merges it' : 'Bulig merges nothing until you approve again');
    /** What the checks stage recorded, as the short card's line and the full card's. Only a check that ran earns the tick. */
    const checksLines = (stages: Stage[]): { safe: SafeLine[]; fact: string[] } => {
      const { count, skippedCount: skipped = 0 } = outputOf(lastOf(stages, 'checks') ?? ({ output: null } as Stage));
      if (typeof count !== 'number') return { safe: [], fact: [] };
      if (count === 0) return { safe: [warning('GitHub ran no checks on this PR, so nothing was tested there')], fact: ['Checks: none on the PR (allowNoChecks is on).'] };
      const passed = count - skipped;
      const too = skipped ? `, ${skipped} skipped` : '';
      return {
        safe: [passed ? proven(`GitHub checks passed (${passed})${too}`) : warning('GitHub skipped every check on this PR, so nothing was tested there')],
        fact: [`Checks: ${passed || 'none'} passed${too}.`],
      };
    };
    /** How many claims and promises the gates recorded for the latest run of each named stage. A gate lists a few and counts the rest. */
    const unbacked = (stages: Stage[], names: string[]): number =>
      names.reduce((sum, name) => {
        const out = outputOf(lastOf(stages, name) ?? ({ output: null } as Stage));
        const rows = [...(typeof out.evidenceSummary === 'string' ? (out.unverified ?? []) : []), ...(out.promises ?? [])];
        return rows.reduce((n, row) => n + Number(GATE_MORE.exec(row)?.[1] ?? 1), sum);
      }, 0);
    /**
     * That count as a warning, with what the claims were about in everyday words. Only the gate's own opening words are matched, which come
     * before anything the model wrote. The full card holds the lines.
     */
    const unbackedLines = (stages: Stage[], names: string[]): SafeLine[] => {
      const n = unbacked(stages, names);
      if (!n) return [];
      const rows = names.flatMap((name) => {
        const out = outputOf(lastOf(stages, name) ?? ({ output: null } as Stage));
        return [...(typeof out.evidenceSummary === 'string' ? (out.unverified ?? []) : []), ...(out.promises ?? [])];
      });
      const about = CLAIMS_ABOUT.filter(([re]) => rows.some((row) => re.test(row))).map(([, words]) => words);
      return [warning(`The AI said ${n === 1 ? 'a thing' : `${n} things`} Bulig could not confirm${about.length ? ` (${about.join(', ')})` : ''}. See Details`)];
    };
    /** The screens' flags as one line for a person who does not code: where to look. Kinds and field names stay in `facts`. */
    const screenLines = (stages: Stage[], names: string[]): SafeLine[] => {
      const notes = names.map((name) => parseScreenNote(outputOf(lastOf(stages, name) ?? ({ output: null } as Stage)).screen)).filter((n) => n?.flagged);
      if (!notes.length) return [];
      const fields = notes.flatMap((n) => n!.fields);
      const where = SCREEN_PLACES.filter(([re]) => fields.some((f) => re.test(f))).map(([, words]) => words);
      // A place with no everyday name still counts, or the card would point at the wrong one only.
      if (where.length && fields.some((f) => !SCREEN_PLACES.some(([re]) => re.test(f)))) where.push('somewhere else in this job');
      return [warning(`Something in ${where.length ? where.join(' and ') : 'this job'} looks like a password or a key. Check it before you approve. See Details`)];
    };
    /**
     * The files nobody approved, from the github plugin's look at the reviewed commit on origin (a commit a stage made itself
     * included) and from the warn-mode commits. Warnings only: a look that found nothing earns no tick, because a stage writes the
     * history that look reads (ADR 0029).
     */
    const fileLines = (stages: Stage[]): SafeLine[] => {
      const check = outputOf(lastOf(stages, 'pr') ?? ({ output: null } as Stage)).scopeCheck;
      // The report goes before the warn-mode commits: it leaves out a file approved since, or no longer in the PR. Without one, they are still named.
      const approved = scopeOf(stages) ?? [];
      const outside = check ? check.outside : warnedFiles(stages).filter((f) => !matchesScope(f, approved));
      const unread = check ? [] : [warning('Bulig could not check which files the PR changes')];
      const total = Math.max(outside.length, check?.outsideCount ?? 0);
      if (total) {
        const named = outside.slice(0, MAX_OUTSIDE_NAMED).map((f) => warning(`Changed without your approval: ${f}`));
        const more = total > named.length ? [warning(`${total - named.length} more files were changed without your approval. The PR lists them all`)] : [];
        return [...named, ...more, ...unread];
      }
      return unread;
    };
    /** What is proven first, then the warnings, each in the order given. */
    const inOrder = (safe: SafeLine[]): SafeLine[] => [...safe.filter((s) => s.ok), ...safe.filter((s) => !s.ok)];

    /** A merge removes the worktree itself. These jobs ended without one: failed, cancelled, or a draft that stopped at its PR (ADR 0019). */
    const endedUnmerged = (job: Pick<Job, 'status' | 'title'>): boolean => job.status === 'failed' || job.status === 'cancelled' || (job.status === 'done' && isDraftTitle(job.title));

    /** Jobs whose worktree cleanup was already asked for, so it is asked for once. */
    const cleanupAsked = new Set<string>();

    /**
     * A job that ends without merging leaves nothing behind, unless the config says to keep it. But the cleanup
     * waits until no stage of the job is still running: a Claude that is being stopped would otherwise write into,
     * or recreate, a worktree that was just removed. Every stage that closes calls this again.
     */
    async function cleanupIfIdle(jobId: string): Promise<void> {
      if (cleanupAsked.has(jobId)) return;
      const job = await ctx.jobs.get(jobId);
      if (!job || !endedUnmerged(job)) return;
      const stages = await ctx.jobs.stages(jobId);
      // A stage waiting for a person, or for the PR's checks, has no process behind it that writes here, so it does not hold the cleanup up.
      if (stages.some((s) => s.status === 'running' && !idleWhileRunning(s.name))) return;
      // A worktree stage whose close timed out is failed but still carries its branch (a stage that failed to make one has none).
      const branch = outputOf(lastOf(stages.filter((s) => !outputOf(s).interrupted), 'worktree') ?? ({ output: null } as Stage)).branch;
      if (typeof branch !== 'string' || !branch) return;
      cleanupAsked.add(jobId);
      if (cfg.keepFailedWorktrees) {
        // Kept on purpose. Say so, so a later restart with the setting off does not remove what was kept.
        await ctx.state.set(`kept:${jobId}`, true);
        return;
      }
      // Written before the request, so a request that is lost can be told from a job that never had one.
      await ctx.state.set(`cleanup-asked:${jobId}`, true);
      for (const s of stages) if (s.status === 'running') await ctx.jobs.finishStage(s.id, 'failed', { cancelled: true });
      await announce('worktree.cleanup.requested', { repoPath: job.repo, branch }, jobId);
    }

    /**
     * Close a stage as failed with the reason an error gives, and say nothing if that fails too. It is for a handler that
     * is about to fail the job: a stage left running holds up the cleanup. If this write is lost as well, the stage stays
     * running until the next start, where resume closes it (the backstop).
     */
    async function abandon(s: Stage, err: unknown, output?: unknown): Promise<void> {
      // Keep what the stage was going to record (a worktree's cwd and branch, a resume's interrupted marker); the error goes on top.
      const kept = output && typeof output === 'object' && !Array.isArray(output) ? (output as Record<string, unknown>) : {};
      await ctx.jobs.finishStage(s.id, 'failed', { ...kept, error: err instanceof Error ? err.message : String(err) }).catch(() => {});
    }

    /** Close a stage, then see whether that was the last thing holding up a cleanup. A close that fails is tried once more as a failure, then the error goes on to fail the job. */
    async function finish(s: Stage, status: 'passed' | 'failed', output?: unknown): Promise<void> {
      try {
        await ctx.jobs.finishStage(s.id, status, output);
      } catch (err) {
        await abandon(s, err, output);
        throw err;
      }
      await cleanupIfIdle(s.jobId);
    }

    /**
     * Write an event and wait until it is committed. A state change is saved first and the event that tells someone to
     * act on it second; if the second write is lost, nobody is told, and the job would wait for ever. So a lost event
     * is an error here, and the handler's guard turns it into a failed job with this reason. If failing the job cannot be
     * written either, the job stays as it is until the next start, where resume handles it: a running job runs its next
     * step again, and a job waiting for an approval nobody was asked for is asked again (ADR 0009).
     */
    async function announce(type: string, payload: unknown, jobId: string): Promise<void> {
      try {
        await ctx.emitCommitted(type, payload, jobId);
      } catch (err) {
        throw new Error(`could not announce ${type}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    /** `announce` for the event that follows startStage: if it is lost, close the stage that was just opened, so a job that fails because of it can be cleaned up. */
    async function announceStage(stage: Stage, type: string, payload: unknown, jobId: string): Promise<void> {
      try {
        await announce(type, payload, jobId);
      } catch (err) {
        await abandon(stage, err);
        throw err;
      }
    }

    /** The plugin-state key that holds the id of the last approval stage whose question went out for a job. */
    const askedKey = (jobId: string) => `asked:${jobId}`;

    /**
     * Note that the question for this approval stage was written, so a restart knows not to ask it again. The question
     * is already out, so a lost note does not fail the job. The next start asks again with a new stage, and the card
     * already sent expires (ADR 0009).
     */
    async function markAsked(jobId: string, stageId: string): Promise<void> {
      try {
        await ctx.state.set(askedKey(jobId), stageId);
      } catch (err) {
        ctx.log.warn(`pipeline-dev: the question for stage ${stageId} of job ${jobId} went out, but that could not be noted: ${err instanceof Error ? err.message : String(err)}. A restart will ask it again with a new stage.`);
      }
    }

    /**
     * On start, for a job waiting on a person. If the question for its open approval stage was never noted as sent,
     * close that stage as interrupted and let decide() open a new one, which asks the question again under a new id.
     * A card for the closed stage, if one ever went out, then names a stage that is not open, and is refused (ADR 0008).
     * A job marked waiting with no approval stage open lost its status write after the answer was saved; decide()
     * carries on from the answer on record.
     */
    async function reaskIfLost(job: Job): Promise<void> {
      let open: Stage[];
      let asked: string | undefined;
      try {
        open = (await ctx.jobs.stages(job.id)).filter((s) => s.status === 'running' && s.name.startsWith('approve-'));
        asked = open.length ? await ctx.state.get<string>(askedKey(job.id)) : undefined;
      } catch (err) {
        // Not knowing is no reason to fail a job that may well be waiting on a card someone can see. Leave it for the next start.
        ctx.log.warn(`pipeline-dev: could not tell whether job ${job.id} was asked its question, so it was left waiting: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (open.length === 1 && open[0]!.id === asked) return;
      for (const s of open) await finish(s, 'failed', { interrupted: true, reason: 'not asked', error: 'the question for this stage was never sent' });
      if (open.length) ctx.log.info(`pipeline-dev: job ${job.id} was waiting on a question that was never sent. Asking it again.`);
      await ctx.jobs.setStatus(job.id, 'running');
      await advance(job.id);
    }

    async function fail(jobId: string, reason: string, extra: Record<string, unknown> = {}): Promise<void> {
      const job = await ctx.jobs.get(jobId);
      if (!job || job.status === 'failed' || job.status === 'done' || job.status === 'cancelled') return;
      await ctx.jobs.setStatus(jobId, 'failed');
      try {
        await ctx.emitCommitted('pipeline.failed', { reason, ...extra }, jobId);
      } catch (err) {
        // The job is failed and that is on record. Only the announcement was lost, and there is no one left to tell.
        ctx.log.error(`pipeline-dev: job ${jobId} failed ("${reason}") but pipeline.failed could not be written: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    /** The files the person approved, with the plan or after it (ADR 0026). Undefined if the plan on record has none. */
    const scopeOf = approvedScope;

    /**
     * The files a test stage asks for, from a SCOPE block in its reply: the checks need them, or the change makes them false. Only
     * exact paths the scope does not cover yet, and only a few: this asks for one more file, not for a new plan. Anything else is no
     * request, and the stage is a plain pass or fail. No spaces or commas either, since the card names them in one of Bulig's own lines.
     * It gives nothing by itself: the files become part of the scope only when a person approves them.
     */
    const extraFiles = (result: string, scope: string[]): string[] => {
      const parsed = parseScopeBlock(result);
      if (!parsed.ok) return [];
      const extra = [...new Set(parsed.scope)].filter((p) => !matchesScope(p, scope));
      return extra.length <= MAX_EXTRA_FILES && scope.length + extra.length <= MAX_SCOPE_ENTRIES && extra.every((p) => !/[*?\s,]/.test(p) && !p.endsWith('/')) ? extra : [];
    };

    /**
     * Every handler body runs through this one queue, so a handler runs to completion before the next one starts, in the
     * order the bus delivered the events. Job calls are async, so without it two events for one job could be worked on
     * at once, and the state machine below (stage records, decide, advance) was never built for that. A failure is
     * passed on to whoever waits for the run, and never stops the queue.
     */
    let queue: Promise<unknown> = Promise.resolve();
    function serial<T>(body: () => T | Promise<T>): Promise<T> {
      const run = queue.then(body);
      queue = run.catch(() => undefined);
      return run;
    }

    /** Run a body now; if it throws, the job fails with the reason instead of hanging. */
    async function attempt(jobId: string | undefined, body: () => void | Promise<void>): Promise<void> {
      try {
        await body();
      } catch (err) {
        // The stage is already claimed by a live worker (ADR 0010). Asking for it again is a duplicate, not a failure of the job.
        if (err instanceof Error && err.name === 'StageClaimedError') {
          ctx.log.warn(`pipeline-dev: ${err.message}. Nothing was started.`);
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        ctx.log.error(`pipeline-dev: ${reason}`);
        if (jobId) await fail(jobId, reason);
      }
    }

    /** A handler's body, in its turn on the queue, with a failure turned into a failed job. */
    const guard = (jobId: string | undefined, body: () => void | Promise<void>): Promise<void> => serial(() => attempt(jobId, body));

    /** The PR's record of what each stage did and which claims had no record behind them. Nothing when no gate ran. */
    function evidenceSection(stages: Stage[]): string[] {
      const rows = ['plan', 'critique', 'build', 'test', 'docs', 'review'].flatMap((name) => {
        const out = outputOf(lastOf(stages, name) ?? ({ output: null } as Stage));
        if (typeof out.evidenceSummary !== 'string') return [];
        return [`**${name}**: ${out.evidenceSummary}`, ...(out.evidenceLines ?? []).map((l) => `- ${l}`), ...(out.unverified ?? []).map((u) => `- **${u}**`)];
      });
      const promised = ['plan', 'critique', 'build', 'test', 'docs', 'review'].flatMap((name) => (outputOf(lastOf(stages, name) ?? ({ output: null } as Stage)).promises ?? []).map((u) => `- **${name}**: ${u}`));
      return [
        ...(rows.length ? [`## Evidence\n\nTaken from the tool-use records of each stage, not from what the model wrote.\n\n${clip(rows.join('\n'), 6000)}`] : []),
        ...(promised.length ? [`## Unfulfilled promises\n\nStage text that promises later work with no live job id behind it.\n\n${clip(promised.join('\n'), 3000)}`] : []),
      ];
    }

    async function advance(jobId: string): Promise<void> {
      const job = await ctx.jobs.get(jobId);
      if (!job) return;
      const action = decide(job, await stagesOf(jobId), maxBuilds, cfg.handOverUnfinished === true, skipCritiqueUpTo);
      await perform(job, action);
    }

    async function perform(job: Job, action: Action): Promise<void> {
      const stages = await stagesOf(job.id);
      switch (action.kind) {
        case 'wait':
          return;
        case 'done':
          if (job.status !== 'done') await ctx.jobs.setStatus(job.id, 'done');
          return;
        case 'cancelled':
          if (job.status !== 'cancelled') await ctx.jobs.setStatus(job.id, 'cancelled');
          return;
        case 'fail': {
          // A hand-over has no card after it, so what a card would have said goes with the failure (ADR 0023).
          const handed = action.unfinished !== undefined;
          const facts = handed ? screenFacts(stages, ['build', 'test', 'docs', 'review', 'handover'], 'it is on GitHub now, so look at it') : [];
          const warned = handed ? warnedFiles(stages) : [];
          return await fail(job.id, action.reason, { ...(action.outOfScope && { outOfScope: action.outOfScope }), ...(action.checks?.length && { checks: action.checks }), ...(action.unfinished && { unfinished: action.unfinished }), ...(warned.length && { outOfScope: warned }), ...(facts.length && { facts }) });
        }
        case 'worktree': {
          const opened = await ctx.jobs.startStage(job.id, 'worktree');
          const branch = `${prefix}/${slug(job.title)}-${job.id.slice(0, 8)}`;
          await announceStage(opened, 'worktree.requested', { repoPath: job.repo, branch }, job.id);
          return;
        }
        case 'stage': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          const name = action.name;
          const scope = scopeOf(stages);
          // Nothing that edits files runs without an approved scope on record.
          if (!READONLY.has(name) && !scope) return await fail(job.id, `the approved plan has no recorded SCOPE, so ${name} was not run`);
          // Before the plan, notes from memory (ADR 0016 point 5). Until they come, or the wait runs out, the plan is not opened.
          let recalled: RecallRecord | undefined;
          if (name === 'plan') {
            const r = await recaller.forPlan(job, stages.filter((s) => s.name === 'plan').length);
            if (!r.go) return;
            recalled = r.record;
          }
          const notes = name === 'plan' ? notesFor(recalled) : name === 'build' ? notesFor(planRecall(stages)) : '';
          let repoFile = '';
          if (wantsRepoFile(repoInstructions, job.repo)) {
            const read = await readRepoFile(String(wt.cwd));
            if (read.skipped) ctx.log.warn(`pipeline-dev: job ${job.id}: ${read.skipped}, so the ${name} prompt goes without it`);
            repoFile = read.text;
          }
          // The arm comes from the job's id (ADR 0020), so a retry, a resume and a restart all land on the same wording.
          const tried = experiment?.stage === name ? { name: experiment.name, arm: armOf(experiment.name, job.id), hash: experiment.hash } : undefined;
          const prompt = renderPrompt(name, {
            repoFile,
            scope: scopeLines(scope),
            title: job.title,
            issue: job.body || '(no extra details were given)',
            plan: clip(textOf(stages, 'plan')),
            critique: lastOf(stages, 'critique') ? clip(textOf(stages, 'critique')) : '(no notes: this small plan went to the person without a separate check)',
            base: String(outputOf(lastOf(stages, 'docs') ?? ({ output: null } as Stage)).base ?? ''),
            feedback: action.feedback ? clip(action.feedback, MAX_FEEDBACK) : '',
            notes: notes ? `\n${notes}\n` : '',
            limits: name === 'review' && mayList(stages) ? LIMITS_RULE : '',
          }, tried && experiment!.prompts[tried.arm]);
          const opened = await ctx.jobs.startStage(job.id, name);
          await announceStage(
            opened,
            'stage.requested',
            {
              stage: name,
              // The attempt this request is for (ADR 0010). A worker that finds it is no longer the running one does nothing.
              stageId: opened.id,
              prompt,
              model: STRONG.has(name) ? strong : name === 'build' ? builder : standard,
              mode: READONLY.has(name) ? 'readonly' : 'edit',
              cwd: String(wt.cwd),
              // On the record with the request, so results can be told apart by wording. No worker reads it.
              ...(tried && { experiment: tried }),
            },
            job.id,
          );
          return;
        }
        case 'approve': {
          const stageName = `approve-${action.which}`;
          const asked = await ctx.jobs.startStage(job.id, stageName);
          await ctx.jobs.setStatus(job.id, 'awaiting_approval');
          if (action.which === 'plan' && action.extra) {
            // A second question about the same plan. The files are parsed paths, as on the first card; the reason is model text.
            const files = action.extra;
            const count = files.length === 1 ? 'one more file' : `${files.length} more files`;
            const why = lastOf(stages, 'test')?.status === 'passed' ? `The tests passed, but the test stage says the change makes ${count} wrong:` : `The work now needs ${count}:`;
            // One line per file: a channel cuts a long line, and a cut list would hide the last file.
            const asks = [`You approved this plan before. ${why}`, ...files.map((f) => `New file: ${f}`), 'Approve to add to the list and go on. Deny ends the job.'];
            const facts = [...asks, ...screenFacts(stages, ['build', 'test'])];
            await announce(
              'approval.requested',
              {
                jobId: job.id,
                kind: 'plan',
                stageId: asked.id,
                // The evidence goes first, as on the other cards: a long card is cut at its end.
                summary: clip(withEvidence(evidenceBlock(stages, ['build', 'test']), `WHY MORE FILES (from the test stage)\n${textOf(stages, 'test')}`), 4000),
                scope: [...(scopeOf(stages) ?? []), ...files],
                facts,
                plain: [plainOf(stages, 'test')],
                safe: inOrder([nothingMerges(job), ...asks.map(warning), ...screenLines(stages, ['build', 'test']), ...unbackedLines(stages, ['build', 'test'])]),
              },
              job.id,
            );
            await markAsked(job.id, asked.id);
          } else if (action.which === 'plan') {
            // `summary` is all model text (the plan, the critique, the evidence lines made from what they said). `facts` is Bulig's own: built
            // from stored fields, never from model text. The channels put the summary in a marked block and the facts after it (ADR 0017 point 4).
            // The critique goes first: a channel cuts the end of a long card, and an objection must not be what is lost.
            const checked = lastOf(stages, 'critique') !== undefined;
            const summary = withEvidence(evidenceBlock(stages, ['plan', 'critique']), `${checked ? `CRITIQUE\n${clip(textOf(stages, 'critique'), 2500)}\n\n` : ''}PLAN\n${textOf(stages, 'plan')}`);
            const screened = screenFacts(stages, ['plan', 'critique']);
            const plain = [plainOf(stages, 'plan'), ...(checked ? [plainOf(stages, 'critique')] : [])];
            const safe = inOrder([
              nothingMerges(job),
              ...(checked ? [] : [warning('No second AI checked this plan, because the job is small')]),
              ...unbackedLines(stages, ['plan', 'critique']),
              ...screenLines(stages, ['plan', 'critique']),
            ]);
            await announce('approval.requested', { jobId: job.id, kind: 'plan', stageId: asked.id, summary: clip(summary, 4000), scope: scopeOf(stages) ?? [], facts: [...(checked ? [] : ['Not checked by a second session: the plan is small, so it came straight to you.']), ...screened], plain, safe }, job.id);
            await markAsked(job.id, asked.id);
          } else if (action.which === 'revert') {
            // The url is the merged PR and headSha the merge commit: the card names what would be reverted.
            const pr = outputOf(lastOf(stages, 'pr')!);
            const merged = outputOf(lastOf(stages, 'merge')!);
            // What decide() found broken, in Bulig's words: the host's and the site's own are in the summary.
            const what =
              lastOf(stages, 'live')?.status === 'failed' ? 'The live check of the site failed after the merge' : lastOf(stages, 'deploy')?.status === 'failed' ? 'The host said the deploy of the merge failed' : 'Something failed after the merge';
            await announce(
              'approval.requested',
              { jobId: job.id, kind: 'revert', stageId: asked.id, url: pr.url, headSha: merged.mergeSha, summary: clip(revertSummary(stages), 4000), plain: [], safe: [warning(what)] },
              job.id,
            );
            await markAsked(job.id, asked.id);
          } else {
            const pr = outputOf(lastOf(stages, 'pr')!);
            const review = textOf(stages, 'review');
            const checks = checksLines(stages);
            const files = fileLines(stages);
            const looked = ['build', 'test', 'docs', 'review', 'pr'];
            const warnings = [...(action.renewed ? ['The last merge was refused. Approve again to retry.'] : []), ...(listed(stages) ? [LIMITS_FACT] : []), ...screenFacts(stages, looked)];
            const safe = inOrder([
              ...checks.safe,
              ...(lastOf(stages, 'review')?.status === 'passed' ? [proven('A separate AI review passed it')] : []),
              ...files,
              ...(action.renewed ? [warning(warnings[0]!)] : []),
              ...(eyesFor(eyes, job.repo) ? [warning('Merging also puts this on the live site')] : []),
              ...(listed(stages) ? [warning('An earlier review sent this back and it was rebuilt. It may have passed with small, rare faults. Look for KNOWN LIMITS in the pull request')] : []),
              ...screenLines(stages, looked),
              ...unbackedLines(stages, looked),
            ]);
            await announce(
              'approval.requested',
              {
                jobId: job.id,
                kind: 'merge',
                stageId: asked.id,
                url: pr.url,
                headSha: pr.headSha,
                // Model text only: the evidence lines and the review. What Bulig says itself is in `facts`.
                summary: clip(withEvidence(evidenceBlock(stages, ['build', 'test', 'docs', 'review', 'pr']), `REVIEW\n${review}`), 4000),
                facts: [
                  ...(action.renewed ? [warnings[0]!] : []),
                  ...checks.fact,
                  ...warnings.slice(action.renewed ? 1 : 0),
                  ...files.filter((f) => !f.ok).map((f) => f.text),
                ],
                plain: [plainOf(stages, 'review')],
                safe,
              },
              job.id,
            );
            await markAsked(job.id, asked.id);
          }
          return;
        }
        case 'pr': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          const reviewed = outputOf(lastOf(stages, 'docs')!);
          const opened = await ctx.jobs.startStage(job.id, 'pr');
          const body = [
            job.body ? `## Task\n\n${job.body}` : `## Task\n\n${job.title}`,
            `## Plan\n\n${clip(textOf(stages, 'plan'), 3000)}`,
            `## Approved scope\n\n${scopeLines(scopeOf(stages))}`,
            ...warnedSection(stages),
            `## Independent review\n\n${listed(stages) ? `${LIMITS_FACT}\n\n` : ''}${clip(textOf(stages, 'review'), listed(stages) ? 12_000 : 3000)}`,
            ...evidenceSection(stages),
            `Opened by Bulig, job ${job.id}.`,
          ].join('\n\n');
          // expectSha is the commit the reviewer saw. The github plugin opens the PR only if HEAD is exactly that.
          // The scope goes along so the github plugin can say what the PR changes beyond it (ADR 0029). It reports that, and refuses nothing.
          await announceStage(opened, 'pr.requested', { cwd: String(wt.cwd), branch: String(wt.branch), title: job.title, body, expectSha: String(reviewed.sha), scope: scopeOf(stages) ?? [], scopeAllow, allowBroadScope: allowBroad }, job.id);
          return;
        }
        case 'handover': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          // The last commit an edit stage or a sync made: what the failing stage judged. The github plugin sends that commit or nothing.
          const sha = [...stages].reverse().map((s) => outputOf(s).sha).find((x) => typeof x === 'string' && x !== '');
          const opened = await ctx.jobs.startStage(job.id, 'handover');
          if (!sha) {
            await finish(opened, 'failed', { reason: 'no commit is on record' });
            return await advance(job.id);
          }
          const body = [
            `> **Not ready to merge.** Bulig stopped: ${action.reason}. This is the work as it was then, for a person to finish or close.`,
            `## What is still wrong\n\nFrom the ${action.from} stage:\n\n${clip(textOf(stages, action.from), 6000)}`,
            job.body ? `## Task\n\n${job.body}` : `## Task\n\n${job.title}`,
            `## Plan\n\n${clip(textOf(stages, 'plan'), 3000)}`,
            `## Approved scope\n\n${scopeLines(scopeOf(stages))}`,
            ...warnedSection(stages),
            ...evidenceSection(stages),
            `Opened by Bulig, job ${job.id}.`,
          ].join('\n\n');
          await announceStage(opened, 'pr.requested', { cwd: String(wt.cwd), branch: String(wt.branch), title: `[not ready] ${job.title}`, body, expectSha: sha, draft: true }, job.id);
          return;
        }
        case 'sync': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          const opened = await ctx.jobs.startStage(job.id, 'sync');
          await announceStage(opened, 'sync.requested', { cwd: String(wt.cwd) }, job.id);
          return;
        }
        case 'checks': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          const pr = outputOf(lastOf(stages, 'pr')!);
          const opened = await ctx.jobs.startStage(job.id, 'checks');
          await announceStage(opened, 'checks.requested', { cwd: String(wt.cwd), number: pr.number, headSha: pr.headSha }, job.id);
          return;
        }
        case 'merge': {
          const wt = outputOf(lastOf(stages, 'worktree')!);
          const pr = outputOf(lastOf(stages, 'pr')!);
          const opened = await ctx.jobs.startStage(job.id, 'merge');
          await announceStage(opened, 'merge.requested', { cwd: String(wt.cwd), branch: String(wt.branch), number: pr.number, headSha: pr.headSha }, job.id);
          return;
        }
        case 'deploy': {
          const mergeStage = lastOf(stages, 'merge')!;
          const merged = outputOf(mergeStage);
          const entry = eyesFor(eyes, job.repo);
          const sha = typeof merged.mergeSha === 'string' && SHA40.test(merged.mergeSha) ? merged.mergeSha : undefined;
          const base = typeof merged.base === 'string' && merged.base ? merged.base : undefined;
          const opened = await ctx.jobs.startStage(job.id, 'deploy');
          // Nothing to watch: say why on the record, and decide() ends the job done.
          const skipped = !entry ? 'no Eyes entry for this repo' : !sha ? 'the merge commit is not on record' : !base ? 'the base branch of the merge is not on record' : undefined;
          if (skipped) {
            await finish(opened, 'passed', { skipped });
            return await advance(job.id);
          }
          // From the record, not the clock at this moment: a restart keeps the deadline the first ask had.
          const endedAt = Date.parse(mergeStage.endedAt ?? '');
          const deadline = (Number.isFinite(endedAt) ? endedAt : Date.now()) + entry!.deploy.timeoutMs;
          const d = entry!.deploy;
          const payload =
            d.source === 'github'
              ? { source: 'github', repoPath: job.repo, sha, environment: d.environment, deadline, pollMs: d.pollMs }
              : { source: 'url', url: d.url, sha, deadline, pollMs: d.pollMs };
          await announceStage(opened, 'deploy.requested', payload, job.id);
          return;
        }
        case 'live': {
          const merged = outputOf(lastOf(stages, 'merge')!);
          const entry = eyesFor(eyes, job.repo);
          const opened = await ctx.jobs.startStage(job.id, 'live');
          if (!entry || entry.checks.length === 0) {
            await finish(opened, 'passed', { skipped: entry ? 'no checks are set for this repo' : 'the Eyes entry for this repo is gone' });
            return await advance(job.id);
          }
          await announceStage(
            opened,
            'live.requested',
            { sha: merged.mergeSha, checks: entry.checks, settleMs: entry.settleMs, attempts: entry.attempts, retryDelayMs: entry.retryDelayMs },
            job.id,
          );
          return;
        }
        case 'revert': {
          const pr = outputOf(lastOf(stages, 'pr')!);
          const merged = outputOf(lastOf(stages, 'merge')!);
          const number = typeof pr.number === 'number' ? pr.number : Number(merged.number);
          const opened = await ctx.jobs.startStage(job.id, 'revert');
          // The github plugin checks the name: it must be this job's revert branch for this PR.
          const branch = `${prefix}/revert-${number}-${job.id.slice(0, 8)}`;
          const body = [
            `This reverts PR #${number} (merge commit ${String(merged.mergeSha)}).`,
            '',
            revertSummary(stages),
            '',
            `Opened by Bulig, job ${job.id}, after a person approved the revert. Bulig does not merge it: merge it here once its checks pass.`,
          ].join('\n');
          await announceStage(
            opened,
            'revert.requested',
            { repoPath: job.repo, number, mergeSha: merged.mergeSha, base: merged.base, branch, title: `Revert "${shortLine(job.title, 200)}" (#${number})`, body: clip(body, 6000) },
            job.id,
          );
          return;
        }
      }
    }

    /** What failed after the merge, for the revert card and the revert PR: the host's word on the deploy, or the checks that kept failing. */
    function revertSummary(stages: Stage[]): string {
      const deploy = lastOf(stages, 'deploy');
      const look = lastOf(stages, 'live');
      if (look && look.status === 'failed') {
        const out = outputOf(look);
        const rows = (Array.isArray(out.results) ? out.results : []).flatMap((r) => {
          const x = r as { url?: unknown; status?: unknown; error?: unknown; missingText?: unknown };
          if (typeof x.url !== 'string') return [];
          const what = typeof x.error === 'string' ? x.error : x.missingText ? 'the expected text is missing' : typeof x.status === 'number' ? `answered ${x.status}` : 'ok';
          return [`- ${x.url}: ${what}`];
        });
        return [`The live check failed after the merge: ${String(out.reason ?? 'no reason given')}`, ...(rows.length ? ['', ...rows] : [])].join('\n');
      }
      if (deploy && deploy.status === 'failed') return `The host said the deploy of the merge failed: ${String(outputOf(deploy).reason ?? 'no reason given')}`;
      return 'Something failed after the merge.';
    }

    // ----- resume -----

    ctx.on('kernel.started', () =>
      serial(async () => {
        if (cfg.resume === false) return;
        for (const job of await ctx.jobs.list()) {
          if (Array.isArray(cfg.resume) && !cfg.resume.includes(job.id)) continue;
          if (endedUnmerged(job)) {
            // The job ended while a stage was running and the process died before the stage closed. Close it, and
            // the cleanup that was waiting for it can go ahead.
            await attempt(job.id, async () => {
              for (const s of await ctx.jobs.stages(job.id)) {
                if (leftByOldKernel(s)) await finish(s, 'failed', { interrupted: true, reason: 'interrupted', error: 'process stopped mid-stage' });
              }
              // A cleanup request that was lost leaves the worktree behind. Ask again until a cleanup is on record (it is safe to repeat).
              // Only a job whose cleanup was asked for: a worktree kept on purpose, or one from before these records, is left alone.
              if (!(await ctx.state.get(`cleaned:${job.id}`)) && !(await ctx.state.get(`kept:${job.id}`)) && (await ctx.state.get(`cleanup-asked:${job.id}`))) await cleanupIfIdle(job.id);
            });
            continue;
          }
          if (job.status === 'awaiting_approval') {
            await attempt(job.id, () => reaskIfLost(job));
            continue;
          }
          if (job.status !== 'queued' && job.status !== 'running') continue;
          await attempt(job.id, async () => {
            // A stage still marked running belongs to a process that is gone. Mark it, and it runs again.
            let mayHaveHalfDoneEdits = false;
            for (const s of await ctx.jobs.stages(job.id)) {
              if (!leftByOldKernel(s)) continue;
              await finish(s, 'failed', { interrupted: true, reason: 'interrupted', error: 'process stopped mid-stage' });
              if (EDITING.has(s.name)) mayHaveHalfDoneEdits = true;
            }
            if (job.status === 'queued') await ctx.jobs.setStatus(job.id, 'running');
            // Throw away what the dead stage left on disk. Finished edit stages were committed, so this only costs the cut-off one.
            const wt = lastOf(await stagesOf(job.id), 'worktree');
            if (mayHaveHalfDoneEdits && wt?.status === 'passed' && outputOf(wt).cwd) {
              const opened = await ctx.jobs.startStage(job.id, 'reset');
              await announceStage(opened, 'worktree.reset.requested', { cwd: String(outputOf(wt).cwd) }, job.id);
              return;
            }
            await advance(job.id);
          });
        }
      }),
    );

    // ----- the graph -----

    ctx.on('job.created', (e: BuligEvent) => {
      return guard(e.jobId, async () => {
        if (!e.jobId) return;
        await ctx.jobs.setStatus(e.jobId, 'running');
        await advance(e.jobId);
      });
    });

    ctx.on('worktree.ready', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'worktree');
        if (!e.jobId || !s) return;
        const p = e.payload as { cwd: string; branch: string };
        await finish(s, 'passed', { cwd: p.cwd, branch: p.branch });
        await advance(e.jobId);
      });
    });

    ctx.on('worktree.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'worktree');
        if (!e.jobId || !s) return;
        const error = (e.payload as { error?: string }).error ?? 'unknown';
        await finish(s, 'failed', { error });
        await fail(e.jobId, `worktree failed: ${error}`);
      });
    });

    // An edit stage is not finished until its work is committed. That commit is the checkpoint a restart
    // resets to, and after the last one (docs) it is the commit the reviewer judges and the PR must match.
    ctx.on('worktree.reset.done', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'reset');
        if (!e.jobId || !s) return;
        await finish(s, 'passed', e.payload);
        await advance(e.jobId);
      });
    });

    ctx.on('worktree.reset.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'reset');
        if (!e.jobId || !s) return;
        const error = (e.payload as { error?: string }).error ?? 'unknown';
        await finish(s, 'failed', { error });
        await fail(e.jobId, `could not reset the worktree after the restart: ${error}`);
      });
    });

    // The answer to a recall. Not on the queue: the recaller checks who sent it and hands the job back to the queue.
    ctx.on('memory.recalled', (e) => recaller.heard(e));

    // A job that ended needs no recall kept for it.
    ctx.on('job.status', (e) => {
      const to = (e.payload as { to?: string } | null)?.to;
      if (!e.jobId || (to !== 'done' && to !== 'failed' && to !== 'cancelled')) return;
      return guard(e.jobId, () => recaller.forget(e.jobId!));
    });

    // The job ended. If nothing is running for it, clean up now; otherwise the last stage to close does it.
    ctx.on('job.status', (e) => {
      const to = (e.payload as { to?: string } | null)?.to;
      if (!e.jobId || (to !== 'done' && to !== 'failed' && to !== 'cancelled')) return;
      return guard(e.jobId, () => cleanupIfIdle(e.jobId!));
    });

    // Remember that the cleanup finished, so a restart can tell a job whose cleanup was lost from one that is done with.
    ctx.on('worktree.cleaned', (e) => {
      return guard(e.jobId, async () => {
        if (e.jobId) await ctx.state.set(`cleaned:${e.jobId}`, true);
      });
    });

    // A channel asks to stop a job. Ending a job needs jobs.write, which only this plugin holds.
    ctx.on('cancel.requested', (e) => {
      return guard(e.jobId, async () => {
        const job = e.jobId ? await ctx.jobs.get(e.jobId) : undefined;
        if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return;
        // After the merge the change is on the base: a cancel stops the watching and the job ends done, not cancelled (ADR 0015).
        if (lastOf(await stagesOf(job.id), 'merge')?.status === 'passed') {
          for (const s of await ctx.jobs.stages(job.id)) if (s.status === 'running' && EYES_STAGES.has(s.name)) await finish(s, 'failed', { stopped: true });
          await ctx.jobs.setStatus(job.id, 'done');
          return;
        }
        // A stage waiting for a person is closed here. A running Claude is stopped by the worker, which also hears job.status.
        for (const s of await ctx.jobs.stages(job.id)) if (s.status === 'running' && s.name.startsWith('approve-')) await finish(s, 'failed', { cancelled: true });
        await ctx.jobs.setStatus(job.id, 'cancelled');
      });
    });

    ctx.on('commit.done', (e) => {
      return guard(e.jobId, async () => {
        const wait = e.jobId ? committing.get(e.jobId) : undefined;
        const s = e.jobId && wait && await runningStage(e.jobId, wait.stage);
        if (!e.jobId || !wait || !s) return;
        committing.delete(e.jobId);
        const p = e.payload as { sha: string; base: string; outOfScope?: unknown; screen?: unknown };
        const warned = Array.isArray(p.outOfScope) ? p.outOfScope.filter((x): x is string => typeof x === 'string') : [];
        // The github door's note (ADR 0017 point 5): shape-only hits in what was committed, kept beside the worker's own so the card shows both.
        const door = parseScreenNote(p.screen);
        await finish(s, wait.status, { ...wait.out, ...(door?.flagged && { screen: joinFlags(wait.out.screen, door) }), sha: p.sha, base: p.base, ...(warned.length && { scopeWarning: warned }) });
        await advance(e.jobId);
      });
    });

    ctx.on('commit.failed', (e) => {
      return guard(e.jobId, async () => {
        const wait = e.jobId ? committing.get(e.jobId) : undefined;
        const s = e.jobId && wait && await runningStage(e.jobId, wait.stage);
        if (!e.jobId || !wait || !s) return;
        committing.delete(e.jobId);
        const p = e.payload as { error?: string; outOfScope?: unknown };
        // Files outside the approved scope are not a crash: it counts as a failed attempt, and the build stage is told which files.
        const files = Array.isArray(p.outOfScope) ? p.outOfScope.filter((x): x is string => typeof x === 'string') : [];
        if (files.length) {
          await finish(s, 'failed', { ...wait.out, outOfScope: files });
          await advance(e.jobId);
          return;
        }
        const error = p.error ?? 'unknown';
        await finish(s, 'failed', { error: `commit failed: ${error}` });
        await fail(e.jobId, `${wait.stage} could not be committed: ${error}`);
      });
    });

    // A gate whose event this does not listen to has no effect. Say so once, loudly.
    // gate-evidence says stage.checked and gate-promise says stage.screened, which is the last event of the chain.
    const ignored = resultEvent === 'stage.completed' ? ['stage.checked', 'stage.screened'] : resultEvent === 'stage.checked' ? ['stage.screened'] : [];
    let told = false;
    for (const type of ignored) {
      ctx.on(type, () => {
        if (told) return;
        told = true;
        ctx.log.warn(`pipeline-dev: a gate is emitting ${type}, but stageResultEvent is "${resultEvent}", so the gate has no effect. Set stageResultEvent to "${type}".`);
      });
    }

    ctx.on(resultEvent, (e) => {
      return guard(e.jobId, async () => {
        const p = e.payload as { stage: string; result?: string; sessionId?: string; costUsd?: number; evidenceSummary?: unknown; evidenceLines?: unknown; unverified?: unknown; promises?: unknown; screen?: unknown };
        const s = e.jobId && await runningStage(e.jobId, p.stage);
        if (!e.jobId || !s) return;
        // The worker's screen (ADR 0017 point 5). A refusal note carries no text and no patch: whatever else came with it is dropped,
        // nothing is committed, and the attempt fails with only the note on record. The worker sends a refusal as stage.failed; this
        // holds for one that arrives as a result too.
        const note = parseScreenNote(p.screen);
        if (note?.refused) return void (await refuse(e.jobId, s, p.stage, note));
        const result = p.result ?? '';
        const out: StageOutput = { result, sessionId: p.sessionId, costUsd: p.costUsd, ...(note && { screen: note }) };
        // What a gate found. Kept as short lines of text, whatever shape arrived.
        if (typeof p.evidenceSummary === 'string') {
          out.evidenceSummary = shortLine(p.evidenceSummary, 300);
          out.evidenceLines = lines(p.evidenceLines, 14, 200);
          out.unverified = lines(p.unverified, 8, 300);
        }
        // What gate-promise found. Kept apart from the evidence lines so the two gates cannot overwrite each other.
        const promises = lines(p.promises, 8, 300);
        if (promises.length) out.promises = promises;
        let status: 'passed' | 'failed' = 'passed';
        if (p.stage === 'plan') {
          // What memory recalled for this plan goes on its record, in shadow mode too, so a person can read what would have gone in.
          const recalled = await recaller.current(e.jobId);
          if (recalled) out.recall = recalled;
          // The plan must declare every file the job will touch. A plan without a usable SCOPE block is not a plan.
          const parsed = parseScopeBlock(result, { allowBroad });
          if (parsed.ok) out.scope = parsed.scope;
          else {
            status = 'failed';
            out.scopeError = parsed.error;
          }
        }
        if (p.stage === 'test' || p.stage === 'review') {
          const verdict = parseVerdict(result);
          out.verdict = verdict ?? 'FAIL';
          // The stages now are those the prompt was made from, plus this one, which has no verdict yet.
          if (p.stage === 'review' && mayList(await stagesOf(e.jobId))) out.mayListLimits = true;
          if (verdict !== 'PASS') {
            status = 'failed';
            if (!verdict) out.result = `${result}\n\n(The ${p.stage} stage did not end with a usable VERDICT line, so it counts as a fail.)`;
          }
          if (p.stage === 'test' && verdict) {
            const extra = extraFiles(result, scopeOf(await stagesOf(e.jobId)) ?? []);
            if (extra.length) out.extraScope = extra;
          }
        }
        // Until the stage is closed below, a failed read or write here would fail the job and leave the stage running.
        try {
          const live = await ctx.jobs.get(e.jobId);
          const ended = live?.status === 'failed' || live?.status === 'cancelled';
          if (!READONLY.has(p.stage as ClaudeStage) && !ended) {
            // Hold the result until the work is committed.
            const wt = outputOf(lastOf(await stagesOf(e.jobId), 'worktree')!);
            committing.set(e.jobId, { stage: p.stage, status, out });
            const job = await ctx.jobs.get(e.jobId);
            await announce(
              'commit.requested',
              {
                cwd: String(wt.cwd),
                // The attempt this commit is for (ADR 0010): the github plugin makes one commit per attempt, however often it is asked.
                stageId: s.id,
                message: `${job?.title ?? 'work'} (${p.stage})`,
                scope: scopeOf(await stagesOf(e.jobId)) ?? [],
                scopeAllow,
                scopeMode,
                allowBroadScope: allowBroad,
              },
              e.jobId,
            );
            return;
          }
        } catch (err) {
          // Nothing will answer, so nothing will close this stage. Close it here, or the cleanup that waits for it never runs.
          committing.delete(e.jobId);
          await abandon(s, err);
          throw err;
        }
        await finish(s, status, out);
        await advance(e.jobId);
      });
    });

    ctx.on('stage.failed', (e) => {
      return guard(e.jobId, async () => {
        const p = e.payload as { stage: string; error?: string; screen?: unknown };
        const s = e.jobId && await runningStage(e.jobId, p.stage);
        if (!e.jobId || !s) return;
        const note = parseScreenNote(p.screen);
        if (note?.refused) return void (await refuse(e.jobId, s, p.stage, note));
        const error = p.error ?? 'unknown';
        await finish(s, 'failed', { error, ...(note && { screen: note }) });
        await fail(e.jobId, `${p.stage} failed: ${error}`);
      });
    });

    /**
     * A stage the worker's screen refused (ADR 0017 point 5): a failed attempt whose record is only the note and an error made from it.
     * The stage's own text, its error and anything else in the event are never kept, so nothing it wrote reaches a card, a PR or a reason.
     */
    async function refuse(jobId: string, s: Stage, stage: string, note: NonNullable<ReturnType<typeof parseScreenNote>>): Promise<void> {
      const error = refusalError(note);
      await finish(s, 'failed', { error, screen: note });
      await fail(jobId, `${stage} failed: ${error}`);
    }

    ctx.on('approval.granted', (e) => {
      return guard(e.jobId, async () => {
        const p = e.payload as { jobId?: string; kind?: string; stageId?: unknown };
        const jobId = e.jobId ?? p.jobId;
        const s = jobId && p.kind && await runningStage(jobId, `approve-${p.kind}`);
        if (!jobId || !s) return;
        if (p.stageId !== s.id) return void ignoreStale('grant', jobId, s, p.stageId, e.source);
        await finish(s, 'passed', { grantedBy: e.source });
        await ctx.jobs.setStatus(jobId, 'running');
        await advance(jobId);
      });
    });

    ctx.on('approval.denied', (e) => {
      return guard(e.jobId, async () => {
        const p = e.payload as { jobId?: string; stageId?: unknown };
        const jobId = e.jobId ?? p.jobId;
        const s = jobId && (await ctx.jobs.stages(jobId)).find((x) => x.name.startsWith('approve-') && x.status === 'running');
        if (!jobId || !s) return;
        if (p.stageId !== s.id) return void ignoreStale('deny', jobId, s, p.stageId, e.source);
        await finish(s, 'failed', { deniedBy: e.source });
        // A denied revert keeps the change, which is on the base: the job ends done. Any other no stops the job.
        await ctx.jobs.setStatus(jobId, s.name === 'approve-revert' ? 'done' : 'cancelled');
      });
    });

    /**
     * A grant or deny must carry the id of the approval stage that is open now. One that names another stage, or none
     * (a card sent before stage ids existed), was meant for an earlier question. It changes nothing.
     */
    function ignoreStale(what: string, jobId: string, s: Stage, ref: unknown, source: string): void {
      const named = typeof ref === 'string' && ref !== '' ? `stage ${shortLine(ref, 36)}` : 'no stage';
      ctx.log.warn(`pipeline-dev: ignored a ${what} from ${source} for job ${jobId}: it names ${named}, but the open question is ${s.name} ${s.id}. The card has expired.`);
    }

    ctx.on('pr.opened', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && (await runningStage(e.jobId, 'pr') ?? await runningStage(e.jobId, 'handover'));
        if (!e.jobId || !s) return;
        const p = e.payload as { url: string; number: number; headSha: string; screen?: unknown; scopeCheck?: unknown };
        const scopeCheck = parseScopeCheck(p.scopeCheck);
        // The github door's note: shape-only hits in the branch, title or body that went out. It shows on the merge card.
        const door = parseScreenNote(p.screen);
        await finish(s, 'passed', { url: p.url, number: p.number, headSha: p.headSha, ...(door?.flagged && { screen: door }), ...(scopeCheck && { scopeCheck }) });
        await advance(e.jobId);
      });
    });

    ctx.on('pr.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && (await runningStage(e.jobId, 'pr') ?? await runningStage(e.jobId, 'handover'));
        if (!e.jobId || !s) return;
        const error = (e.payload as { error?: string }).error ?? 'unknown';
        await finish(s, 'failed', { error });
        // A hand-over that did not work changes nothing: the job fails for the reason it already had.
        if (s.name === 'handover') return await advance(e.jobId);
        await fail(e.jobId, `pr failed: ${error}`);
      });
    });

    // The latest base was merged into the branch, or it was in it already. A conflict fails the job (decide names the files).
    ctx.on('sync.done', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'sync');
        if (!e.jobId || !s) return;
        const p = (e.payload ?? {}) as { merged?: unknown; sha?: unknown; base?: unknown };
        await finish(s, 'passed', {
          merged: p.merged === true,
          ...(typeof p.sha === 'string' && { sha: p.sha }),
          ...(typeof p.base === 'string' && { base: p.base }),
        });
        await advance(e.jobId);
      });
    });

    ctx.on('sync.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'sync');
        if (!e.jobId || !s) return;
        const p = (e.payload ?? {}) as { error?: unknown; conflicts?: unknown };
        const conflicts = lines(p.conflicts, 200, 300);
        await finish(s, 'failed', { error: typeof p.error === 'string' && p.error ? p.error : 'unknown', ...(conflicts.length && { conflicts }) });
        await advance(e.jobId);
      });
    });

    ctx.on('checks.passed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'checks');
        if (!e.jobId || !s) return;
        const q = (e.payload ?? {}) as { count?: unknown; skipped?: unknown };
        const count = typeof q.count === 'number' ? q.count : 0;
        const skipped = typeof q.skipped === 'number' && Number.isInteger(q.skipped) && q.skipped > 0 && q.skipped <= count ? q.skipped : 0;
        await finish(s, 'passed', { count, ...(skipped && { skippedCount: skipped }) });
        await advance(e.jobId);
      });
    });

    // Failing checks go back to the build stage while the budget lasts; any other failure ends the job. decide() says which.
    ctx.on('checks.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'checks');
        if (!e.jobId || !s) return;
        const p = (e.payload ?? {}) as { reason?: unknown; kind?: unknown; failing?: unknown };
        const kind = p.kind === 'failing' || p.kind === 'pending' || p.kind === 'nochecks' ? p.kind : 'error';
        const failing = (Array.isArray(p.failing) ? p.failing : []).slice(0, 50).flatMap((c) => {
          const name = (c as { name?: unknown } | null)?.name;
          const link = (c as { link?: unknown } | null)?.link;
          return typeof name === 'string' && name ? [{ name: shortLine(name, 200), ...(typeof link === 'string' && link && { link: shortLine(link, 500) }) }] : [];
        });
        const reason = typeof p.reason === 'string' && p.reason ? shortLine(p.reason, 1000) : 'unknown';
        await finish(s, 'failed', { kind, reason, ...(failing.length && { failing }) });
        await advance(e.jobId);
      });
    });

    ctx.on('merge.refused', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'merge');
        if (!e.jobId || !s) return;
        const reason = (e.payload as { reason?: string }).reason ?? 'unknown';
        await finish(s, 'failed', { refused: reason });
        await advance(e.jobId);
      });
    });

    // The merge can never go through (the PR was closed, or merged at a different commit). Do not ask again.
    ctx.on('merge.failed', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'merge');
        if (!e.jobId || !s) return;
        const { reason = 'unknown', checks } = e.payload as { reason?: string; checks?: unknown };
        await finish(s, 'failed', { error: reason });
        await fail(e.jobId, `merge failed: ${reason}`, Array.isArray(checks) ? { checks } : {});
      });
    });

    ctx.on('pr.merged', (e) => {
      return guard(e.jobId, async () => {
        const s = e.jobId && await runningStage(e.jobId, 'merge');
        if (!e.jobId || !s) return;
        await finish(s, 'passed', e.payload);
        await advance(e.jobId);
      });
    });

    // ----- after the merge (ADR 0015). Each answer closes its stage and decide() says what comes next; none of them fails the job. -----

    /** One answer: close the running stage of this name with what the answer said, then go on. */
    const answer = (type: string, stage: string, status: 'passed' | 'failed', read: (p: Record<string, unknown>) => Record<string, unknown>) =>
      ctx.on(type, (e) =>
        guard(e.jobId, async () => {
          const s = e.jobId && await runningStage(e.jobId, stage);
          if (!e.jobId || !s) return;
          const p = e.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : {};
          await finish(s, status, read(p));
          await advance(e.jobId);
        }),
      );
    const str = (v: unknown, n: number) => (typeof v === 'string' && v ? { value: shortLine(v, n) } : undefined);
    const results = (v: unknown) =>
      (Array.isArray(v) ? v : []).slice(0, 10).flatMap((r) => {
        const x = (r ?? {}) as { url?: unknown; status?: unknown; ms?: unknown; error?: unknown; missingText?: unknown };
        if (typeof x.url !== 'string' || !x.url) return [];
        return [{
          url: shortLine(x.url, 500),
          ...(typeof x.status === 'number' && { status: x.status }),
          ...(typeof x.ms === 'number' && { ms: x.ms }),
          ...(typeof x.error === 'string' && x.error && { error: shortLine(x.error, 300) }),
          ...(x.missingText === true && { missingText: true }),
        }];
      });
    answer('deploy.done', 'deploy', 'passed', (p) => ({
      ...(typeof p.deployedSha === 'string' && SHA40.test(p.deployedSha) && { deployedSha: p.deployedSha }),
      via: p.via === 'later' ? 'later' : 'exact',
      ...(str(p.environmentUrl, 500) && { environmentUrl: str(p.environmentUrl, 500)!.value }),
    }));
    answer('deploy.failed', 'deploy', 'failed', (p) => ({
      kind: p.kind === 'failed' || p.kind === 'timeout' ? p.kind : 'error',
      reason: str(p.reason, 1000)?.value ?? 'unknown',
    }));
    answer('live.passed', 'live', 'passed', (p) => ({ results: results(p.results) }));
    answer('live.failed', 'live', 'failed', (p) => ({
      kind: p.kind === 'failing' ? 'failing' : 'error',
      reason: str(p.reason, 1000)?.value ?? 'unknown',
      results: results(p.results),
    }));
    answer('revert.opened', 'revert', 'passed', (p) => ({
      ...(str(p.url, 500) && { url: str(p.url, 500)!.value }),
      ...(typeof p.number === 'number' && { number: p.number }),
      ...(typeof p.headSha === 'string' && SHA40.test(p.headSha) && { headSha: p.headSha }),
    }));
    answer('revert.failed', 'revert', 'failed', (p) => {
      const conflicts = lines(p.conflicts, 200, 300);
      return { reason: str(p.error, 1000)?.value ?? 'unknown', ...(conflicts.length && { conflicts }) };
    });
  },
});

export { CLAUDE_STAGES };
