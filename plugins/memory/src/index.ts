import { definePlugin, type BuligEvent, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { findSecrets } from '@bulig/secret-scan';
import { startDaily, type Daily } from './daily.ts';
import { writeScopeFile } from './export.ts';
import { shouldDrop, type UpkeepReport } from './upkeep.ts';
import { lessonsFor, noteForms, noteRuns, parseTrack, reviewNote, type Lesson } from './lessons.ts';
import {
  MAX_PER_SCOPE,
  MAX_REPO_CHARS,
  MAX_TEXT,
  MEMORY_TYPES,
  aliasOf,
  expandHome,
  flatten,
  lessonId,
  newRecord,
  parseRecord,
  personId,
  queryOf,
  rank,
  recordKey,
  repoScope,
  scopePrefix,
  screenRecord,
  screenRepo,
  stepConfidence,
  type MemoryRecord,
  type MemoryType,
} from './records.ts';

export * from './records.ts';
export { lessonsFor, noteForms, noteRuns, parseTrack, reviewNote, isCheckCommand, REVIEW_LABEL, type FormNote, type JobTrack, type Lesson, type RunNote } from './lessons.ts';
export { formsThatWorked } from './forms.ts';
export { renderScope, exportFileName } from './export.ts';
export { shouldDrop, DROP_AFTER_DAYS, type UpkeepReport } from './upkeep.ts';
export { DAY_MS, DAILY_CHECK_MS, DAILY_FIRST_MS, startDaily } from './daily.ts';

export interface MemoryConfig {
  /** Folder for the readable export, one Markdown file per scope. A leading `~/` is the home folder. No export when unset. */
  exportDir?: string;
  /** Repo alias to path, as in Telegram's `repos`. A job's repo path listed here is kept under its alias; others under the folder name. */
  repos?: Record<string, string>;
  /**
   * The channel plugins whose `memory.add.requested` and `memory.remove.requested` are accepted. Default: `channel-telegram` and
   * `channel-cli`. Every entry must be a channel's name (`channel-...`): a person's record never fades, so no other plugin may plant one.
   * Only a deny from one of them is followed by a question for the reason.
   */
  personSources?: string[];
  /** Plugins whose `stage.completed` evidence is believed for the lessons about commands. Default: `worker-claude-code` and `worker-gateway`. */
  evidenceSources?: string[];
  /**
   * Plugins whose recalls count as a use: they bump `uses` and `lastUsedAt` and tie the records to the job's outcome for confidence.
   * Anyone may ask and is answered; a recall from another plugin changes nothing. Default: `pipeline-dev`.
   */
  recallSources?: string[];
  /** Records answered per recall when the request names no limit. Default 5, at most 20. */
  recallLimit?: number;
  /** Daily upkeep: drop faded records older than 90 days that are not a person's, and write the export again. Default true. */
  upkeep?: boolean;
}

/** Most records one recall may ask for. */
export const MAX_RECALL = 20;
/** Most record keys remembered as recalled by one job, for the confidence update at its end. */
const MAX_RECALLED_KEYS = 50;
const DEFAULT_PERSON_SOURCES = ['channel-telegram', 'channel-cli'];
const DEFAULT_EVIDENCE_SOURCES = ['worker-claude-code', 'worker-gateway'];
const DEFAULT_RECALL_SOURCES = ['pipeline-dev'];
const CHANNEL_NAME = /^channel-[a-z0-9]+(-[a-z0-9]+)*$/;
const REF = /^[A-Za-z0-9._:-]{1,64}$/;
const ID = /^[0-9a-f]{1,32}$/;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const UPKEEP_KEY = 'upkeep';
const jobKey = (jobId: string) => `job:${jobId}`;
const recallKey = (jobId: string) => `recall:${jobId}`;

/** Why a write or request was refused. Never carries the refused text. */
export type RefusalReason = 'credential' | 'not-a-channel' | 'invalid' | 'too-long' | 'full' | 'not-granted';

function checkConfig(cfg: MemoryConfig): void {
  const bad = (what: string) => new Error(`memory: ${what}`);
  if (cfg.exportDir !== undefined && (typeof cfg.exportDir !== 'string' || !cfg.exportDir.trim())) throw bad('exportDir must be a folder path');
  if (cfg.repos !== undefined) {
    if (typeof cfg.repos !== 'object' || cfg.repos === null || Array.isArray(cfg.repos) || Object.values(cfg.repos).some((p) => typeof p !== 'string')) {
      throw bad('repos must map each alias to a path');
    }
  }
  if (cfg.personSources !== undefined) {
    if (!Array.isArray(cfg.personSources) || cfg.personSources.some((s) => typeof s !== 'string' || !CHANNEL_NAME.test(s))) {
      throw bad('personSources must list channel plugins by name (each starting "channel-"): a person\'s record never fades, so only a channel may add one');
    }
  }
  if (cfg.evidenceSources !== undefined && (!Array.isArray(cfg.evidenceSources) || cfg.evidenceSources.some((s) => typeof s !== 'string'))) {
    throw bad('evidenceSources must be a list of plugin names');
  }
  if (cfg.recallSources !== undefined && (!Array.isArray(cfg.recallSources) || cfg.recallSources.some((s) => typeof s !== 'string'))) {
    throw bad('recallSources must be a list of plugin names');
  }
  const lim = cfg.recallLimit;
  if (lim !== undefined && (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 1 || lim > MAX_RECALL)) throw bad(`recallLimit must be a whole number from 1 to ${MAX_RECALL}`);
  if (cfg.upkeep !== undefined && typeof cfg.upkeep !== 'boolean') throw bad('upkeep must be true or false');
}

/**
 * The memory plugin (ADR 0016, step 3). Keeps typed records in its own state, one key per record (`mem:<scope>:<id>`):
 *
 *   job.status (done, failed, cancelled)  write the job's lessons, template sentences over facts on record -> memory.added
 *                                         and offer the reviewer's words, stored only on a person's tap -> memory.keep.requested
 *   stage.completed (an evidence source)  note commands that fail and later pass, or work in another form, until the job ends
 *   approval.denied (a channel)           ask why, for whoever can ask the person -> memory.reason.requested
 *   memory.add.requested (a channel)      add a person's note, source "person", or a kept offer, source "review" -> memory.added
 *   memory.remove.requested (a channel)   remove a record by id -> memory.removed
 *   memory.recall.requested               the best records for a repo and task -> memory.recalled { items, requestedBy, ref? }
 *                                         (shadow: true answers the same and changes no counter)
 *
 * Every write is screened for credentials first; a hit refuses the whole record -> memory.refused { reason, kinds } with no text.
 * After each change the scope's readable file is written to `exportDir`.
 *
 * Once a day (ADR 0016, point 8, step 6), unless `upkeep` is false, it drops faded records older than 90 days that are not a
 * person's and writes every scope's file again -> memory.upkeep { records, dropped, kept, person, unreadable, scopes }, counts only.
 * `firstUpkeepMs` is the wait before the first daily look (default one minute), for tests.
 */
export function createMemoryPlugin(options: { now?: () => number; firstUpkeepMs?: number } = {}): Plugin {
  const now = options.now ?? Date.now;
  let daily: Daily | undefined;
  // One flag per registration, so a stop() ends that registration's upkeep run for good, even if register() runs again meanwhile.
  let life: { stopped: boolean } | undefined;
  return definePlugin({
    manifest: {
      name: 'memory',
      version: '0.1.0',
      sdk: '1',
      description: 'Keeps lessons from finished jobs and notes from a person, per repo or global, ranked for recall and exported as Markdown.',
      subscribes: ['job.status', 'stage.completed', 'memory.add.requested', 'memory.remove.requested', 'memory.recall.requested', 'approval.denied'],
      emits: ['memory.added', 'memory.removed', 'memory.refused', 'memory.recalled', 'memory.upkeep', 'memory.reason.requested', 'memory.keep.requested'],
      needs: ['memory.write', 'fs.export'],
    },
    stop() {
      if (life) life.stopped = true;
      daily?.stop();
      daily = undefined;
    },
    register(ctx: PluginContext) {
      const cfg = ctx.config as MemoryConfig;
      checkConfig(cfg);
      // A second register() without a stop() in between must not leave the first one's daily timer running.
      daily?.stop();
      if (life) life.stopped = true;
      const mine = { stopped: false };
      life = mine;
      const repos = cfg.repos ?? {};
      const personSources = new Set(cfg.personSources ?? DEFAULT_PERSON_SOURCES);
      const evidenceSources = new Set(cfg.evidenceSources ?? DEFAULT_EVIDENCE_SOURCES);
      const recallSources = new Set(cfg.recallSources ?? DEFAULT_RECALL_SOURCES);
      const exportDir = cfg.exportDir === undefined ? undefined : expandHome(cfg.exportDir);
      const defaultLimit = cfg.recallLimit ?? 5;

      // One change at a time: a lesson, a person's note, a recall's counters and the export never interleave.
      let chain: Promise<unknown> = Promise.resolve();
      const serial = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = chain.then(fn, fn);
        chain = run.catch(() => undefined);
        return run;
      };

      const refuse = (reason: RefusalReason, extra: { kinds?: string[]; ref?: string } = {}, jobId?: string) =>
        ctx.emit('memory.refused', { reason, ...(extra.kinds && { kinds: extra.kinds }), ...(extra.ref && { ref: extra.ref }) }, jobId);
      // A ref is echoed only when it is a short plain token that does not look like a credential: the answer goes back on the bus.
      const refOf = (p: Record<string, unknown>): string | undefined =>
        typeof p.ref === 'string' && REF.test(p.ref) && findSecrets(p.ref).length === 0 ? p.ref : undefined;

      async function recordsIn(scope: string): Promise<Array<{ key: string; record: MemoryRecord }>> {
        const out: Array<{ key: string; record: MemoryRecord }> = [];
        for (const { key, value } of await ctx.state.list(scopePrefix(scope))) {
          const record = parseRecord(value);
          if (record && key === recordKey(record.scope, record.id)) out.push({ key, record });
        }
        return out;
      }

      let warnedExport = false;
      async function exportScopes(scopes: Iterable<string>): Promise<void> {
        if (exportDir === undefined) return;
        if (!ctx.can('fs.export')) {
          if (!warnedExport) ctx.log.warn('memory: exportDir is set but "fs.export" is not granted, so no readable files are written');
          warnedExport = true;
          return;
        }
        for (const scope of new Set(scopes)) {
          try {
            await writeScopeFile(exportDir, scope, (await recordsIn(scope)).map((r) => r.record), now());
          } catch (err) {
            ctx.log.warn(`memory: could not write the readable file for ${scope}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      /** Screen and store one new record. Returns true when the state changed. */
      async function write(rec: MemoryRecord, meta: { jobId?: string; ref?: string } = {}): Promise<boolean> {
        if (!ctx.can('memory.write')) {
          ctx.log.warn('memory: "memory.write" is not granted, so nothing is stored');
          refuse('not-granted', meta.ref ? { ref: meta.ref } : {}, meta.jobId);
          return false;
        }
        const kinds = screenRecord(rec);
        if (kinds.length) {
          ctx.log.warn(`memory: refused a ${rec.source} record for ${rec.scope}: it looks like a credential (${kinds.join(', ')})`);
          refuse('credential', { kinds, ...(meta.ref && { ref: meta.ref }) }, meta.jobId);
          return false;
        }
        const key = recordKey(rec.scope, rec.id);
        const added = () => ctx.emit('memory.added', { id: rec.id, scope: rec.scope, type: rec.type, source: rec.source, ...(meta.ref && { ref: meta.ref }) }, meta.jobId);
        const existing = parseRecord(await ctx.state.get(key));
        if (existing) {
          // The same lesson again: it is proven again, so it counts as fresh. Nothing else about it changes.
          await ctx.state.set(key, { ...existing, lastUsedAt: rec.lastUsedAt });
          if (meta.ref) added(); // somebody waits for the answer: an offer that was kept twice
          return true;
        }
        if ((await ctx.state.list(scopePrefix(rec.scope))).length >= MAX_PER_SCOPE) {
          ctx.log.warn(`memory: ${rec.scope} already holds ${MAX_PER_SCOPE} records, so a new one was refused`);
          refuse('full', meta.ref ? { ref: meta.ref } : {}, meta.jobId);
          return false;
        }
        await ctx.state.set(key, rec);
        added();
        return true;
      }

      // ----- lessons -----

      ctx.on('stage.completed', (e: BuligEvent) =>
        serial(async () => {
          if (!e.jobId || !evidenceSources.has(e.source)) return;
          const p = (e.payload ?? {}) as { stage?: unknown; evidence?: unknown };
          if (!Array.isArray(p.evidence) || p.evidence.length === 0) return;
          const before = await ctx.state.get(jobKey(e.jobId));
          const track = parseTrack(before);
          const was = JSON.stringify(track);
          noteRuns(track, p.stage, p.evidence);
          noteForms(track, p.stage, p.evidence);
          if (JSON.stringify(track) !== was) await ctx.state.set(jobKey(e.jobId), track);
        }),
      );

      ctx.on('job.status', (e: BuligEvent) =>
        serial(async () => {
          const to = (e.payload as { to?: unknown } | null)?.to;
          if (!e.jobId || typeof to !== 'string' || !TERMINAL.has(to)) return;
          const jobId = e.jobId;
          const changed = new Set<string>();
          const job = await ctx.jobs.get(jobId);
          const stages = job ? await ctx.jobs.stages(jobId) : [];
          const repoKinds = job ? screenRepo(job.repo) : [];
          if (repoKinds.length) {
            // The repo path names the scope. Screened whole before it is cut to an alias; a hit stores nothing for this job.
            ctx.log.warn(`memory: refused the lessons of job ${jobId}: its repo path looks like a credential (${repoKinds.join(', ')})`);
            refuse('credential', { kinds: repoKinds }, jobId);
          } else if (job) {
            const scope = repoScope(aliasOf(job.repo, repos));
            const lessons: Lesson[] = lessonsFor(stages, parseTrack(await ctx.state.get(jobKey(jobId))));
            const at = new Date(now());
            for (const l of lessons) {
              if (l.refused) {
                ctx.log.warn(`memory: refused a lesson for ${scope}: a field behind it looks like a credential (${l.refused.join(', ')})`);
                refuse('credential', { kinds: l.refused }, jobId);
                continue;
              }
              const rec = newRecord({ id: lessonId(scope, l.type, l.text, l.data), type: l.type, scope, text: l.text, source: 'lesson', ...(l.data && { data: l.data }) }, at);
              if (await write(rec, { jobId })) changed.add(scope);
            }
          }
          for (const s of await settleRecalls(jobId, to)) changed.add(s);
          await ctx.state.delete(jobKey(jobId));
          await ctx.state.delete(recallKey(jobId));
          await exportScopes(changed);
          if (!repoKinds.length) offerReview(jobId, reviewNote(stages));
        }),
      );

      /** Offer the reviewer's words to the person, through a channel. Nothing is stored here: only a tap sends them back as memory.add.requested. */
      function offerReview(jobId: string, text: string | undefined): void {
        if (!text || !ctx.can('memory.write')) return;
        const kinds = findSecrets(text);
        if (!kinds.length) return ctx.emit('memory.keep.requested', { text }, jobId);
        ctx.log.warn(`memory: did not offer the reviewer's words on job ${jobId}: they look like a credential (${kinds.join(', ')})`);
        refuse('credential', { kinds }, jobId);
      }

      /** A recalled record's confidence rises when its job ends done and falls when it fails (ADR 0016 point 4). Returns the scopes changed. */
      async function settleRecalls(jobId: string, to: string): Promise<string[]> {
        const keys = await ctx.state.get<unknown>(recallKey(jobId));
        if (!Array.isArray(keys) || (to !== 'done' && to !== 'failed') || !ctx.can('memory.write')) return [];
        const scopes: string[] = [];
        for (const key of keys.slice(0, MAX_RECALLED_KEYS)) {
          if (typeof key !== 'string' || !key.startsWith('mem:')) continue;
          const rec = parseRecord(await ctx.state.get(key));
          if (!rec || recordKey(rec.scope, rec.id) !== key) continue;
          await ctx.state.set(key, { ...rec, confidence: stepConfidence(rec.confidence, to === 'done'), wins: rec.wins + (to === 'done' ? 1 : 0) });
          scopes.push(rec.scope);
        }
        return scopes;
      }

      // ----- a person's notes, through a channel -----

      const fromChannel = (e: BuligEvent, what: string, ref: string | undefined): boolean => {
        if (personSources.has(e.source)) return true;
        ctx.log.warn(`memory: ignored ${what} from "${e.source}": only a channel listed in personSources may add or remove a person's records`);
        refuse('not-a-channel', ref ? { ref } : {}, e.jobId);
        return false;
      };

      ctx.on('memory.add.requested', (e: BuligEvent) =>
        serial(async () => {
          const p = (e.payload ?? {}) as Record<string, unknown>;
          const ref = refOf(p);
          if (!fromChannel(e, 'memory.add.requested', ref)) return;
          const extra = ref ? { ref } : {};
          if (typeof p.text !== 'string') return refuse('invalid', extra, e.jobId);
          // Refused before any work on a text far over the limit, so a huge note costs nothing.
          if (p.text.length > MAX_TEXT * 4) return refuse('too-long', extra, e.jobId);
          const text = flatten(p.text);
          if (!text) return refuse('invalid', extra, e.jobId);
          if (text.length > MAX_TEXT) return refuse('too-long', extra, e.jobId);
          // A repo path too long to read is refused, not filed under a made-up name.
          if (typeof p.repo === 'string' && p.repo.length > MAX_REPO_CHARS) return refuse('too-long', extra, e.jobId);
          // Screened as sent too, not only as flattened: the stored text is never cut, but flattening must not hide anything either.
          const sentKinds = [...new Set([...findSecrets(p.text), ...(typeof p.repo === 'string' ? screenRepo(p.repo) : [])])];
          if (sentKinds.length) {
            ctx.log.warn(`memory: refused a person record: it looks like a credential (${sentKinds.join(', ')})`);
            return refuse('credential', { kinds: sentKinds, ...extra }, e.jobId);
          }
          // The reviewer's words, sent back because a person tapped Keep. They stay marked as the AI's.
          const kept = p.from === 'review';
          if (p.from !== undefined && !kept) return refuse('invalid', extra, e.jobId);
          const type = p.type ?? 'preference';
          if (!(MEMORY_TYPES as readonly unknown[]).includes(type)) return refuse('invalid', extra, e.jobId);
          if (p.repo !== undefined && (typeof p.repo !== 'string' || !p.repo.trim())) return refuse('invalid', extra, e.jobId);
          const scope = typeof p.repo === 'string' ? repoScope(aliasOf(p.repo, repos)) : 'global';
          // A kept offer has the id of what it says, so the same tap twice is one record.
          const rec = newRecord({ id: kept ? lessonId(scope, type as MemoryType, text) : personId(), type: type as MemoryType, scope, text, source: kept ? 'review' : 'person' }, new Date(now()));
          if (await write(rec, { ...(e.jobId && { jobId: e.jobId }), ...extra })) await exportScopes([scope]);
        }),
      );

      ctx.on('memory.remove.requested', (e: BuligEvent) =>
        serial(async () => {
          const p = (e.payload ?? {}) as Record<string, unknown>;
          const ref = refOf(p);
          if (!fromChannel(e, 'memory.remove.requested', ref)) return;
          if (typeof p.id !== 'string' || !ID.test(p.id)) return refuse('invalid', ref ? { ref } : {}, e.jobId);
          if (!ctx.can('memory.write')) return refuse('not-granted', ref ? { ref } : {}, e.jobId);
          const id = p.id;
          const scopes: string[] = [];
          for (const { key, value } of await ctx.state.list('mem:')) {
            const rec = parseRecord(value);
            if (rec?.id === id && key === recordKey(rec.scope, id) && (await ctx.state.delete(key))) scopes.push(rec.scope);
          }
          ctx.emit('memory.removed', { id, removed: scopes.length > 0, ...(ref && { ref }) }, e.jobId);
          await exportScopes(scopes);
        }),
      );

      // ----- upkeep, once a day -----

      /** Drop what has faded, write every scope's file again, and say how many. Runs in the serial chain like any other change. */
      async function upkeep(): Promise<void> {
        const t = now();
        const writable = ctx.can('memory.write');
        if (!writable) ctx.log.warn('memory: "memory.write" is not granted, so upkeep drops nothing today');
        const report: UpkeepReport = { records: 0, dropped: 0, kept: 0, person: 0, unreadable: 0, scopes: 0 };
        const scopes = new Set<string>();
        for (const { key, value } of await ctx.state.list('mem:')) {
          if (mine.stopped) return;
          const rec = parseRecord(value);
          if (!rec || key !== recordKey(rec.scope, rec.id)) {
            report.unreadable++;
            continue;
          }
          report.records++;
          scopes.add(rec.scope);
          if (writable && shouldDrop(rec, t) && (await ctx.state.delete(key))) {
            report.dropped++;
            continue;
          }
          report.kept++;
          if (rec.source === 'person') report.person++;
        }
        if (mine.stopped) return;
        // Standing falls with time, so every file is written again, not only the ones that lost a record.
        await exportScopes(scopes);
        report.scopes = exportDir !== undefined && ctx.can('fs.export') ? scopes.size : 0;
        if (!mine.stopped) ctx.emit('memory.upkeep', report);
      }

      if (cfg.upkeep !== false) {
        daily = startDaily({
          ...(options.firstUpkeepMs !== undefined && { firstMs: options.firstUpkeepMs }),
          now,
          load: async () => ctx.state.get<number>(UPKEEP_KEY),
          save: (at) => ctx.state.set(UPKEEP_KEY, at),
          run: () => serial(upkeep),
          warn: (m) => ctx.log.warn(`memory: upkeep: ${m}`),
        });
      }

      // ----- recall -----

      ctx.on('memory.recall.requested', (e: BuligEvent) =>
        serial(async () => {
          const p = (e.payload ?? {}) as Record<string, unknown>;
          const ref = refOf(p);
          let answered = false;
          // requestedBy is the asking plugin as the kernel stamped it, so a caller can tell its own answer from one to someone else.
          const answer = (items: unknown[]) => {
            answered = true;
            ctx.emit('memory.recalled', { items, requestedBy: e.source, ...(ref && { ref }) }, e.jobId);
          };
          // A shadow recall (pipeline-dev before a person turns on "inject") is answered but counts for nothing: the items reach no prompt.
          const shadow = p.shadow === true;
          // Recall fails open: anything wrong here answers with no items, so the pipeline never waits out its timeout for us.
          try {
            const alias = typeof p.repo === 'string' && p.repo.trim() ? aliasOf(p.repo, repos) : undefined;
            const task = typeof p.task === 'string' ? p.task : '';
            const limit = typeof p.limit === 'number' && Number.isInteger(p.limit) && p.limit >= 1 ? Math.min(p.limit, MAX_RECALL) : defaultLimit;
            const pool = [...(await recordsIn('global')), ...(alias ? await recordsIn(repoScope(alias)) : [])];
            const t = now();
            const best = rank(pool.map((r) => r.record), queryOf(task, alias), t, limit);
            answer(best.map(({ record: r, score }) => ({ id: r.id, type: r.type, scope: r.scope, source: r.source, text: r.text, score: Math.round(score * 1000) / 1000, ...(r.data && { data: r.data }) })));
            // Only a recall from the pipeline counts as a use; otherwise any plugin could keep records fresh or drag their confidence down.
            // A shadow recall does not count either: records the job never saw must not gain or lose by how it ends.
            if (shadow || !best.length || !recallSources.has(e.source) || !ctx.can('memory.write')) return;
            const at = new Date(t).toISOString();
            const keys = best.map(({ record: r }) => recordKey(r.scope, r.id));
            for (const { record: r } of best) await ctx.state.set(recordKey(r.scope, r.id), { ...r, uses: r.uses + 1, lastUsedAt: at });
            if (e.jobId) {
              const had = await ctx.state.get<unknown>(recallKey(e.jobId));
              const prior = Array.isArray(had) ? had.filter((k): k is string => typeof k === 'string') : [];
              await ctx.state.set(recallKey(e.jobId), [...new Set([...prior, ...keys])].slice(0, MAX_RECALLED_KEYS));
            }
            await exportScopes(best.map((b) => b.record.scope));
          } catch (err) {
            const why = err instanceof Error ? err.message : String(err);
            if (answered) return ctx.log.warn(`memory: recall answered, but its counters could not be saved: ${why}`);
            ctx.log.warn(`memory: recall failed, answered with no items: ${why}`);
            answer([]);
          }
        }),
      );

      // ----- why a person said no -----

      // Last, so no handler above moves: a handler's place is part of the ids of the events it causes. Asking changes nothing about the
      // job, which ends at the deny. A channel asks only for a deny that came from a tap of its own; others have nobody to ask.
      ctx.on('approval.denied', async (e: BuligEvent) => {
        const { stageId } = (e.payload ?? {}) as { stageId?: unknown };
        if (!e.jobId || typeof stageId !== 'string' || !personSources.has(e.source) || !ctx.can('memory.write')) return;
        const job = await ctx.jobs.get(e.jobId);
        if (job && !screenRepo(job.repo).length) ctx.emit('memory.reason.requested', { stageId }, e.jobId);
      });
    },
  });
}

export default createMemoryPlugin();
