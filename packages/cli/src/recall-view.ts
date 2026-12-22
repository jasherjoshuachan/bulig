import { parseRecallRecord } from '@bulig/pipeline-dev';
import type { Stage } from '@bulig/plugin-sdk';
import type { BuligConfig } from './config.ts';

/** A short note for a plan stage's row: how many notes memory recalled for it, and in which mode. Empty when no recall is on record. */
export function recallNote(output: unknown): string {
  const rec = parseRecallRecord((output as { recall?: unknown } | null)?.recall);
  if (!rec) return '';
  const what = rec.outcome === 'answered' ? `${rec.items.length} note${rec.items.length === 1 ? '' : 's'}` : `no notes (${rec.outcome})`;
  return ` recall: ${what}, ${rec.mode}`;
}

/**
 * The notes recalled for the latest plan, for `bulig history` (ADR 0016 point 5: in shadow mode this is where a person reads what
 * would have gone into the prompt). Every line was flattened by parseRecallRecord, so no control character reaches the terminal.
 */
export function recallLines(stages: readonly Stage[]): string[] {
  const plan = [...stages].reverse().find((s) => s.name === 'plan' && parseRecallRecord((s.output as { recall?: unknown } | null)?.recall));
  const rec = plan && parseRecallRecord((plan.output as { recall?: unknown }).recall);
  if (!rec || rec.items.length === 0) return [];
  const how = rec.mode === 'inject' ? 'inject: put in the plan and build prompts as data' : 'shadow: stored here, put in no prompt';
  return [
    '',
    `notes recalled for the plan (${how})`,
    ...rec.items.flatMap((i) => [
      `  [${[i.type, i.source, i.score === undefined ? '' : String(i.score)].filter(Boolean).join(', ')}] ${i.text}`,
      ...(i.command ? [`      check command: ${i.command}`] : []),
    ]),
  ];
}

/**
 * A config that grants pipeline-dev "memory.read" but does not enable memory makes every job wait the whole recall timeout for an
 * answer nobody sends. Not an error (recall fails open), but worth a line at start.
 */
export function memoryWiringWarning(config: Pick<BuligConfig, 'enabled' | 'grants'>): string | undefined {
  if (!config.enabled.includes('pipeline-dev') || config.enabled.includes('memory')) return undefined;
  if (!config.grants['pipeline-dev']?.includes('memory.read')) return undefined;
  return 'pipeline-dev is granted "memory.read" but memory is not enabled, so every job waits 5 s for notes before its plan. Enable "memory" or drop the grant.';
}
