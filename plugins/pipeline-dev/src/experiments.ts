import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataRuleProblem, scopeWordingProblem, templateOf } from './prompts.ts';

/**
 * Prompt experiments (ADR 0020). An experiment is a folder, experiments/<name>/, with experiment.json (the stage, how many jobs per arm,
 * one line on why) and prompt.md (the other wording). It arrives by pull request; the config only names it.
 */

/** Where the experiments are. Tests point it at a folder of their own; nothing in the config can. */
export const EXPERIMENTS = { dir: fileURLToPath(new URL('../experiments/', import.meta.url)) };

/** Only stages that make something. Critique, test and review are judges, and "went through clean" would reward one that passes everything. */
const TRIABLE = ['plan', 'build', 'docs'] as const;
/** Strict kebab-case: the name becomes part of a path, so it must not be able to leave the folder. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME = 64;
/** With fewer than 3 an arm, even all against none cannot reach 0.05, so the experiment could never promote. */
const MIN_JOBS_PER_ARM = 3;
const MAX_JOBS_PER_ARM = 500;

export const ARMS = ['current', 'new'] as const;
export type Arm = (typeof ARMS)[number];

export interface Experiment {
  name: string;
  stage: (typeof TRIABLE)[number];
  jobsPerArm: number;
  /** Both wordings, unfilled, by arm. */
  prompts: Record<Arm, string>;
  /** Of the stage, the size and both wordings. Editing any of them makes a new version, and versions are never added up. */
  hash: string;
}

const slotsOf = (template: string) => [...new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))].sort().join(', ');
const sha256 = (text: string) => createHash('sha256').update(text).digest();

const checkName = (name: unknown): string => {
  if (typeof name === 'string' && name.length <= MAX_NAME && NAME.test(name)) return name;
  throw new Error(`pipeline-dev: experiment: the name must be lower case words joined by hyphens (at most ${MAX_NAME} characters), not ${JSON.stringify(name)}`);
};

/** Whether the folder is there, so a removed experiment can be told from a broken one. */
export const experimentExists = (name: unknown): boolean => existsSync(join(EXPERIMENTS.dir, checkName(name)));

export function loadExperiment(name: unknown): Experiment {
  const id = checkName(name);
  const bad = (why: string) => new Error(`pipeline-dev: experiment "${id}": ${why}`);
  if (!experimentExists(id)) throw bad('there is no folder for it in the experiments folder of the plugin');
  const file = (f: string) => {
    try {
      return readFileSync(join(EXPERIMENTS.dir, id, f), 'utf8');
    } catch {
      throw bad(`${f} cannot be read`);
    }
  };
  let spec: unknown;
  try {
    spec = JSON.parse(file('experiment.json'));
  } catch (err) {
    throw err instanceof SyntaxError ? bad('experiment.json is not JSON') : err;
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw bad('experiment.json must be an object');
  const { stage, jobsPerArm, why, ...extra } = spec as Record<string, unknown>;
  if (Object.keys(extra).length) throw bad(`experiment.json has keys it does not know: ${Object.keys(extra).join(', ')}`);
  if (!TRIABLE.includes(stage as Experiment['stage'])) throw bad(`"stage" must be one of ${TRIABLE.join(', ')}, not ${JSON.stringify(stage)}`);
  if (!Number.isInteger(jobsPerArm) || (jobsPerArm as number) < MIN_JOBS_PER_ARM || (jobsPerArm as number) > MAX_JOBS_PER_ARM) throw bad(`"jobsPerArm" must be a whole number from ${MIN_JOBS_PER_ARM} to ${MAX_JOBS_PER_ARM}`);
  if (typeof why !== 'string' || !why.trim() || why.includes('\n')) throw bad('"why" must be one line of text');
  const prompts = { current: templateOf(stage as string), new: file('prompt.md') };
  if (slotsOf(prompts.new) !== slotsOf(prompts.current)) {
    throw bad(`prompt.md must have the same {{slots}} as the ${String(stage)} prompt (${slotsOf(prompts.current)}), not (${slotsOf(prompts.new) || 'none'})`);
  }
  const wording = dataRuleProblem(stage as string, prompts.new) ?? (stage === 'plan' ? scopeWordingProblem(prompts.new) : undefined);
  if (wording) throw bad(`prompt.md: ${wording}`);
  const hash = sha256(JSON.stringify([stage, jobsPerArm, prompts.current, prompts.new])).toString('hex').slice(0, 12);
  return { name: id, stage: stage as Experiment['stage'], jobsPerArm: jobsPerArm as number, prompts, hash };
}

/** Which wording a job gets: a hash of the experiment's name and the job's id, so nothing has to be stored and a restart cannot change it. */
export const armOf = (name: string, jobId: string): Arm => ARMS[sha256(`${name}\n${jobId}`)[0]! & 1]!;
