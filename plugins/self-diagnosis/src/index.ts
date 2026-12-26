import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { definePlugin, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { startDaily, type Daily } from './daily.ts';
import { countable, jobFor, nameOf, pick, signatureOf, type Limits } from './diagnose.ts';

export * from './diagnose.ts';

const RAN_KEY = 'ran';
const DEFAULTS: Limits = { minJobs: 3, windowDays: 14, quietDays: 30 };
const RANGES: Record<keyof Limits, [number, number]> = { minJobs: [2, 100], windowDays: [1, 365], quietDays: [1, 365] };

export interface Config extends Limits {
  /** Bulig's own source, on the kernel's machine. The one repository this plugin makes jobs for. */
  repo: string;
}

export function parseConfig(raw: Record<string, unknown>): Config {
  const bad = (why: string): never => {
    throw new Error(`self-diagnosis: ${why}`);
  };
  for (const key of Object.keys(raw)) if (key !== 'repo' && !(key in DEFAULTS)) bad(`unknown setting "${key}"`);
  const given = typeof raw.repo === 'string' ? raw.repo : bad('"repo" must be the path of Bulig\'s own source');
  const repo = given.startsWith('~/') ? `${homedir()}/${given.slice(2)}` : given;
  if (!isAbsolute(repo)) bad('"repo" must be an absolute path, or start with ~/');
  const limits = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS) as Array<keyof Limits>) {
    const v = raw[key];
    if (v === undefined) continue;
    const [min, max] = RANGES[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) bad(`"${key}" must be a whole number from ${min} to ${max}`);
    limits[key] = v as number;
  }
  return { repo, ...limits };
}

/**
 * Self-diagnosis (ADR 0019). Once a day it reads the failed jobs on record, with no model, and when enough of them ended the same way it
 * makes one ordinary job on Bulig's own source to fix it. That job asks for its plan approval like any other, so nothing is built before a
 * person says yes, and its title carries the draft mark, so it ends at an open pull request and never asks for a merge.
 *
 * It holds no capability. It keeps only the time of its last look: what it already proposed is read from the jobs themselves.
 */
export function createSelfDiagnosisPlugin(options: { now?: () => number; firstMs?: number } = {}): Plugin {
  const now = options.now ?? (() => Date.now());
  let daily: Daily | undefined;

  return definePlugin({
    manifest: {
      name: 'self-diagnosis',
      version: '0.1.0',
      sdk: '1',
      description: 'Finds what keeps failing in the record and drafts one fix at a time for a person to approve.',
      subscribes: [],
      emits: [],
      needs: [],
    },
    stop() {
      daily?.stop();
      daily = undefined;
    },
    register(ctx: PluginContext) {
      const cfg = parseConfig(ctx.config);
      daily?.stop();
      daily = startDaily({
        ...(options.firstMs !== undefined && { firstMs: options.firstMs }),
        now,
        load: () => ctx.state.get<number>(RAN_KEY),
        save: (at) => ctx.state.set(RAN_KEY, at),
        warn: (m) => ctx.log.warn(`self-diagnosis: ${m}`),
        async run() {
          const all = await ctx.jobs.list();
          const recent = all.filter((j) => countable(j, now(), cfg));
          const failed = [];
          for (const job of recent) failed.push({ job, signature: signatureOf(await ctx.jobs.stages(job.id)) });
          const found = pick(failed, all, now(), cfg);
          if (!found) return;
          if (!existsSync(cfg.repo)) return ctx.log.warn(`self-diagnosis: ${nameOf(found)} ended ${found.jobs.length} jobs, but the folder in "repo" does not exist here, so no job was made`);
          const job = await ctx.jobs.create({ repo: cfg.repo, ...jobFor(found, cfg) });
          ctx.log.info(`self-diagnosis: ${nameOf(found)} ended ${found.jobs.length} jobs. Made job ${job.id} to look at it.`);
        },
      });
    },
  });
}

export default createSelfDiagnosisPlugin();
