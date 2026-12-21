/**
 * The readable export (ADR 0016 point 6): one Markdown file per scope, sorted by standing (importance x confidence x recency;
 * there is no task to measure relevance against). The files are a view; the state is the record.
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { standing, type MemoryRecord } from './records.ts';

/** The file name for a scope: `global.md`, or `repo-<alias>.md`. The alias is already limited to letters, digits, `.`, `_` and `-`. */
export const exportFileName = (scope: string): string => (scope === 'global' ? 'global.md' : `repo-${scope.slice('repo:'.length)}.md`);

const day = (iso: string): string => iso.slice(0, 10);

/**
 * The Markdown for one scope. Record text is one line (flattened when written), and the model-chosen command is shown as an
 * indented code line, which nothing on a single line can break out of.
 */
export function renderScope(scope: string, records: readonly MemoryRecord[], now: number): string {
  const sorted = [...records].sort((a, b) => standing(b, now) - standing(a, now) || a.id.localeCompare(b.id));
  const title = scope === 'global' ? 'global' : `repo ${scope.slice('repo:'.length)}`;
  const lines = [
    `# Memory: ${title}`,
    '',
    'Written by the Bulig memory plugin after each change. This file is a view; the plugin state is the record. Edits here are not read back.',
    'Sorted by standing: importance x confidence x recency (a note from a person does not fade).',
    '',
  ];
  if (!sorted.length) lines.push('No records.', '');
  sorted.forEach((r, i) => {
    lines.push(
      `## ${i + 1}. ${r.text}`,
      '',
      `- id: ${r.id}`,
      `- type: ${r.type}, source: ${r.source}, standing ${standing(r, now).toFixed(3)} (importance ${r.importance}, confidence ${r.confidence})`,
      `- created ${day(r.createdAt)}, last used ${day(r.lastUsedAt)}, recalled ${r.uses} times, ${r.wins} in jobs that ended done`,
    );
    if (r.data) lines.push('- command (chosen by a model, data only):', '', `      ${r.data.command}`);
    lines.push('');
  });
  return lines.join('\n');
}

/** Write one scope's file: to a temporary name first, then renamed over the old one, so a reader never sees half a file. */
export async function writeScopeFile(dir: string, scope: string, records: readonly MemoryRecord[], now: number): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const file = join(dir, exportFileName(scope));
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, renderScope(scope, records, now), 'utf8');
  await fsp.rename(tmp, file);
}
