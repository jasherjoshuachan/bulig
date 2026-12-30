import { definePlugin, type BuligEvent, type Job, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { MIN_SCREEN_CHARS, UNCHECKED_TEXT, blankOutput, canaryKindsIn, findSecrets, mapStrings, type BlankOptions, type BlankResult } from '@bulig/secret-scan';
import { clipText, flatLine, isBlank, quoteLines, wrapLines } from '@bulig/text';

export type ApprovalKind = 'plan' | 'merge' | 'revert';

export interface CliChannelOptions {
  /** Where lines go. Default: standard output. */
  write?: (line: string) => void;
  /** Print only events that belong to this job. */
  onlyJob?: string;
  /**
   * The screen run on every line before it is written (ADR 0017 point 5): a function to use in place of `blankOutput`'s (one that
   * throws), or `false` for none. For tests and the red-team control only, never read from config.
   */
  screen?: false | ((text: string, opts: BlankOptions) => BlankResult);
}

export interface CliChannel {
  plugin: Plugin;
  /** Create a job. Only works once the kernel has started. */
  submit(input: { repo: string; title: string; body?: string }): Promise<Job>;
  /**
   * Grant the approval stage `stageId`. The pipeline ignores it unless that stage is the one open now. Throws when the config
   * does not grant this channel `approval.grant` (a deployment where only the chat channel answers approvals).
   */
  grant(jobId: string, kind: ApprovalKind, stageId: string): void;
  /** Deny the approval stage `stageId`. The pipeline ignores it unless that stage is the one open now. Throws like `grant`. */
  deny(jobId: string, stageId: string): void;
}

/** The lines that open and close the block of model text on a card (ADR 0017 point 4). */
export const MODEL_OPEN = 'text from the model, not checked by Bulig (every line starts with "| "):';
export const MODEL_CLOSE = 'end of the model text';
/** The most lines of model text a terminal card shows. What Bulig vouches for comes after them and is never cut. */
export const MAX_MODEL_LINES = 14;
/** The most lines of a plugin's own text (ADR 0021). More than a card: the text is what the person asked for, not a summary of it. */
export const MAX_POST_LINES = 60;
const POST_EVENT = 'channel.post.requested';

const short = (id?: string) => (id ?? '--------').slice(0, 8);
const one = (s: unknown, n = 160) => clipText(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
const usd = (n: unknown) => (typeof n === 'number' ? ` $${n.toFixed(4)}` : '');

/** One concise line (or a few) for an event. Undefined means: say nothing. */
export function format(e: BuligEvent): string[] | undefined {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const tag = `[${short(e.jobId)}]`;
  const line = (s: string) => [`${tag} ${s}`];
  switch (e.type) {
    case 'job.status':
      return line(`job ${String(p.to).replace('_', ' ')}`);
    case 'worktree.ready':
      return line(`worktree ready on ${one(p.branch)}`);
    case 'worktree.failed':
      return line(`worktree failed: ${one(p.error)}`);
    case 'stage.requested':
      return line(`${one(p.stage)}: started (${one(p.model)}, ${one(p.mode)})`);
    case 'stage.completed':
      return line(`${one(p.stage)}: done${usd(p.costUsd)}${p.sessionId ? ` session ${short(String(p.sessionId))}` : ''}`);
    case 'stage.checked': {
      const unverified = Array.isArray(p.unverified) ? p.unverified.slice(0, 5).map((u) => `${tag}   ${one(u, 300)}`) : [];
      return unverified.length ? [...line(`${one(p.stage)}: claims with no evidence (${one(p.evidenceSummary, 200)})`), ...unverified] : undefined;
    }
    case 'stage.screened': {
      // gate-promise found a promise of later work with no live job id behind it. Say nothing when there is none.
      const promises = Array.isArray(p.promises) ? p.promises.slice(0, 5).map((u) => `${tag}   ${one(u, 300)}`) : [];
      return promises.length ? [...line(`${one(p.stage)}: promises with no job id`), ...promises] : undefined;
    }
    case 'stage.failed':
      return line(`${one(p.stage)}: FAILED ${one(p.error, 300)}`);
    case 'pr.requested':
      return line('opening pull request');
    case 'pr.opened':
      return line(`PR opened${p.draft === true ? ', NOT ready to merge' : ''}: ${one(p.url)} (head ${short(String(p.headSha ?? ''))})`);
    case 'pr.failed':
      return line(`PR failed: ${one(p.error, 300)}`);
    case 'pr.merged':
      return line(`PR merged (#${one(p.number)})`);
    case 'merge.refused':
      return line(`merge refused: ${one(p.reason, 300)}`);
    // Eyes (ADR 0015): what happened after the merge.
    case 'deploy.done':
      return line(`deployed: ${short(String(p.sha ?? ''))} is live${p.via === 'later' ? ` (in a later deploy, ${short(String(p.deployedSha ?? ''))})` : ''}`);
    case 'deploy.failed':
      return line(p.kind === 'failed' ? `deploy FAILED: ${one(p.reason, 300)}` : `deploy not confirmed (${one(p.kind, 20)}): ${one(p.reason, 300)}`);
    case 'live.passed':
      return line(`live check passed (${Array.isArray(p.results) ? p.results.length : 0} URLs)`);
    case 'live.failed':
      return line(p.kind === 'failing' ? `live check FAILED: ${one(p.reason, 400)}` : `live check could not run: ${one(p.reason, 300)}`);
    case 'revert.opened':
      return line(`revert PR opened: ${one(p.url)} (not merged: merge it on GitHub once its checks pass)`);
    case 'revert.failed': {
      const files = Array.isArray(p.conflicts) ? p.conflicts.slice(0, 20).map((f) => `${tag}   conflict: ${one(f, 160)}`) : [];
      return [line(`revert PR not opened: ${one(p.error, 300)}${files.length ? ' (revert by hand)' : ''}`), ...files].flat();
    }
    case 'pipeline.failed': {
      const files = Array.isArray(p.outOfScope) ? p.outOfScope.slice(0, 20).map((f) => `${tag}   outside the approved scope: ${one(f, 160)}`) : [];
      const unfinished = typeof p.unfinished === 'string' && p.unfinished ? [`${tag}   the work so far, NOT ready to merge: ${one(p.unfinished)}`] : [];
      const facts = Array.isArray(p.facts) ? p.facts.slice(0, 20).filter((f): f is string => typeof f === 'string' && f !== '').map((f) => `${tag}   ${one(f, 300)}`) : [];
      return [line(`job failed: ${one(p.reason, 300)}`), ...unfinished, ...facts, ...files].flat();
    }
    case 'plugin.error':
      return line(`plugin error in ${one(p.plugin)} on ${one(p.eventType)}: ${one(p.message, 300)}`);
    case 'approval.requested': {
      const id = e.jobId ?? String(p.jobId ?? '');
      const kind = String(p.kind);
      // ADR 0017 point 4. The model's text (the plan, the critique, the review, the evidence lines) is one marked block, every line of it
      // starting with "| ", so none can draw a heading of its own. Only the first 14 lines of it are shown. What Bulig vouches for comes
      // after the block, built from the payload's fields, and is never cut: the 14-line limit is on the block alone.
      const head = [`${tag} approval needed: ${kind}`];
      const text = quoteLines(String(p.summary ?? ''), `${tag}   | `, MAX_MODEL_LINES, 160);
      head.push(`${tag}   ${MODEL_OPEN}`, ...text.lines);
      if (text.cut > 0) head.push(`${tag}   | [cut: ${text.cut} more lines]`);
      head.push(`${tag}   ${MODEL_CLOSE}`);
      if (kind === 'merge') head.push(`${tag}   PR ${one(p.url)} at ${short(String(p.headSha ?? ''))}`);
      if (kind === 'revert') {
        head.push(`${tag}   merged PR ${one(p.url)}, merge commit ${short(String(p.headSha ?? ''))}`);
        head.push(`${tag}   approve opens a revert PR and never merges it; deny keeps the change`);
      }
      if (kind === 'plan' && Array.isArray(p.scope) && p.scope.length) {
        head.push(`${tag}   files this job may change:`);
        // Every entry, in full: the person approving must see all of it.
        for (const f of p.scope) head.push(`${tag}     - ${flatLine(String(f), 4000)}`);
      }
      // Bulig's own findings (the screen line, the checks line), one line each.
      if (Array.isArray(p.facts)) for (const f of p.facts.slice(0, 20)) if (typeof f === 'string' && flatLine(f, 300)) head.push(`${tag}   ${flatLine(f, 300)}`);
      // The commands name this approval stage, so a line copied from an earlier question cannot answer a later one.
      if (typeof p.stageId !== 'string' || p.stageId === '') {
        head.push(`${tag}   this request names no approval stage, so no command is printed. See the open stage with: bulig history ${id}`);
        return head;
      }
      head.push(`${tag}   approve: bulig approve ${id} ${kind} ${p.stageId}`);
      head.push(`${tag}   deny:    bulig deny ${id} ${p.stageId}`);
      return head;
    }
    case POST_EVENT: {
      // A plugin's own text (ADR 0021), in the same marked block as a card's. A long line is broken and not cut: a person copies from here.
      if (!e.jobId || typeof p.text !== 'string' || isBlank(p.text)) return undefined;
      const text = quoteLines(wrapLines(p.text, 160), `${tag}   | `, MAX_POST_LINES, 160);
      const kinds = findSecrets(p.text);
      return [
        `${tag} message from ${one(e.source, 64)}`,
        `${tag}   ${MODEL_OPEN}`,
        ...text.lines,
        `${tag}   ${MODEL_CLOSE}`,
        ...(text.cut > 0 ? [`${tag}   Bulig cut the text here: ${text.cut} more lines`] : []),
        ...(kinds.length ? [`${tag}   SCREEN: the text holds something shaped like a credential (${kinds.join(', ')}); look before you use it`] : []),
      ];
    }
    default:
      return undefined;
  }
}

/**
 * The terminal channel. It prints what happens and lets a person grant or deny an approval.
 * Use createCliChannel() when you need grant/deny/submit; the default export is the same plugin
 * with output on stdout, for loading by name.
 */
export function createCliChannel(opts: CliChannelOptions = {}): CliChannel {
  const write = opts.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  let ctx: PluginContext | undefined;
  const need = (): PluginContext => {
    if (!ctx) throw new Error('channel-cli is not started yet');
    return ctx;
  };
  const mayAnswer = (): PluginContext => {
    const c = need();
    if (!c.can('approval.grant')) {
      throw new Error('channel-cli cannot answer approvals here: the config does not grant it approval.grant, so only the chat channel can.');
    }
    return c;
  };

  const plugin = definePlugin({
    manifest: {
      name: 'channel-cli',
      version: '0.1.0',
      sdk: '1',
      description: 'Talk to Bulig from a terminal: prints progress, takes approvals.',
      provides: { commands: ['run', 'approve', 'deny'] },
      subscribes: [
        'approval.requested',
        'job.status',
        'stage.*',
        'pr.*',
        'merge.refused',
        'deploy.*',
        'live.*',
        'revert.opened',
        'revert.failed',
        'pipeline.failed',
        'worktree.ready',
        'worktree.failed',
        'plugin.error',
        POST_EVENT,
      ],
      emits: ['approval.granted', 'approval.denied', 'output.screened'],
      needs: ['channel.send:terminal', 'approval.grant'],
    },
    register(c) {
      c.require('channel.send:terminal');
      // approval.grant is optional: without it the channel only prints, and grant and deny refuse. A server can then leave
      // approvals to the chat channel's buttons alone.
      ctx = c;
      const canaries = c.config.canaries as unknown;
      if (canaries !== undefined && (!Array.isArray(canaries) || !canaries.every((x) => typeof x === 'string'))) {
        throw new Error('channel-cli: canaries must be a list of strings.');
      }
      if ((canaries as string[] | undefined)?.some((x) => [...x].length < MIN_SCREEN_CHARS)) {
        throw new Error('channel-cli: a canary is empty or shorter than ' + MIN_SCREEN_CHARS + ' characters, which no screen looks for.');
      }
      // ADR 0017 point 5, the output door: the kernel's canaries (from the `canaries` of the worker-claude-code config, which `bulig`
      // copies here) and the canary marker. A hit is blanked in place and the line still prints. This side holds no token of its own.
      const heldHere: BlankOptions = { canaries: (canaries as string[] | undefined) ?? [] };
      // A blanked canary is recorded as kinds only, so the watchdog can page (ADR 0017, Decision 5). The same kinds for the same
      // job again within ten minutes are not recorded: one event is screened field by field, then line by line.
      const recorded = new Map<string, number>();
      const record = (text: string, jobId: string | undefined) => {
        try {
          const kinds = canaryKindsIn(text, heldHere.canaries);
          const key = `${jobId ?? ''} ${kinds.join(',')}`;
          if (!kinds.length || Date.now() - (recorded.get(key) ?? 0) < 600_000) return;
          c.emit('output.screened', { screen: { blanked: true, kinds, fields: [] } }, jobId);
          recorded.set(key, Date.now());
        } catch {
          c.log.warn('channel-cli: a blanked canary could not be recorded');
        }
      };
      /** One text with every hit blanked, not yet cut. A failing screen holds the text back whole. */
      const blankWhole = (text: string, jobId: string | undefined): BlankResult => {
        try {
          const r = (opts.screen || blankOutput)(text, heldHere);
          if (r.blanked && !r.unchecked) record(text, jobId);
          return r;
        } catch {
          return { text: UNCHECKED_TEXT, blanked: true, unchecked: true };
        }
      };
      const show = (e: BuligEvent) => {
        if (opts.onlyJob && e.jobId !== opts.onlyJob) return;
        // Every field is blanked whole, before format() cuts any of them to fit a line: a cut inside a value would leave a piece of
        // it that no rule can find. The finished lines are screened again below.
        let warned: BlankResult | undefined;
        const pre = opts.screen === false ? e : { ...e, payload: mapStrings(e.payload, (t) => {
          const r = blankWhole(t, e.jobId);
          if (r.blanked) warned = r;
          return r.text;
        }) };
        const lines = format(pre) ?? [];
        if (warned) c.log.warn((warned as BlankResult).unchecked ? 'channel-cli: the screen could not check an output field, so it was held back whole' : 'channel-cli: blanked a held value in the output');
        if (lines.length === 0) return;
        if (opts.screen === false) return void lines.forEach((l) => write(l));
        // The lines are screened as one text, so a value that runs over a line break is still found. A text with no hit is written
        // exactly as it was, line for line.
        const r = blankWhole(lines.join('\n'), e.jobId);
        if (!r.blanked) return void lines.forEach((l) => write(l));
        c.log.warn(r.unchecked ? 'channel-cli: the screen could not check an output line, so it was held back whole' : 'channel-cli: blanked a held value in the output');
        for (const l of r.text.split('\n')) write(l);
      };
      for (const pattern of [
        'approval.requested',
        'job.status',
        'stage.*',
        'pr.*',
        'merge.refused',
        'deploy.*',
        'live.*',
        'revert.opened',
        'revert.failed',
        'pipeline.failed',
        'worktree.ready',
        'worktree.failed',
        'plugin.error',
      ]) {
        c.on(pattern, show);
      }
      c.on(POST_EVENT, (e) => {
        const text = (e.payload as { text?: unknown } | null)?.text;
        if (!e.jobId || typeof text !== 'string' || isBlank(text)) return void c.log.warn(`channel-cli: dropped a post from ${e.source}: it names no job, or has no text`);
        show(e);
      });
    },
  });

  return {
    plugin,
    submit: (input) => need().jobs.create(input),
    grant: (jobId, kind, stageId) => mayAnswer().emit('approval.granted', { jobId, kind, stageId }, jobId),
    deny: (jobId, stageId) => mayAnswer().emit('approval.denied', { jobId, stageId }, jobId),
  };
}

export default createCliChannel().plugin;
