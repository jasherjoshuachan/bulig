import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { CORE_PLUGINS, assertWiring } from '../src/commands.ts';
import { memoryWiringWarning, recallLines, recallNote } from '../src/recall-view.ts';

const plan = (output: unknown, status: Stage['status'] = 'passed'): Stage => ({ id: 's1', jobId: 'j', name: 'plan', status, attempt: 1, startedAt: '2026-12-22T00:00:00Z', endedAt: null, output });
const recall = (items: unknown[], mode = 'shadow', outcome = 'answered') => ({ result: 'p', recall: { mode, outcome, items } });

describe('memory in the CLI (ADR 0016 step 4)', () => {
  it('serve and run register memory, so enabling it is one word in "enabled"', () => {
    expect(CORE_PLUGINS.map((p) => p.manifest.name)).toContain('memory');
    expect(() => assertWiring(CORE_PLUGINS, ['worker-claude-code', 'github', 'memory', 'pipeline-dev'], {})).not.toThrow();
  });

  it('warns when pipeline-dev may read memory but memory is off, and only then', () => {
    const grants = { 'pipeline-dev': ['jobs.write', 'memory.read'] };
    expect(memoryWiringWarning({ enabled: ['pipeline-dev'], grants })).toMatch(/waits 5 s/);
    expect(memoryWiringWarning({ enabled: ['pipeline-dev', 'memory'], grants })).toBeUndefined();
    expect(memoryWiringWarning({ enabled: ['pipeline-dev'], grants: { 'pipeline-dev': ['jobs.write'] } })).toBeUndefined();
    expect(memoryWiringWarning({ enabled: ['memory'], grants })).toBeUndefined();
  });

  it('history shows how many notes the plan saw and in which mode, then the notes themselves', () => {
    const stages = [plan(recall([{ id: 'a', type: 'fact', source: 'lesson', text: 'The review stage sent the job back to build once.', score: 0.14, data: { command: 'pnpm test' } }]))];
    expect(recallNote(stages[0]!.output)).toBe(' recall: 1 note, shadow');
    expect(recallLines(stages)).toEqual([
      '',
      'notes recalled for the plan (shadow: stored here, put in no prompt)',
      '  [fact, lesson, 0.14] The review stage sent the job back to build once.',
      '      check command: pnpm test',
    ]);
    expect(recallNote(recall([], 'inject', 'timeout'))).toBe(' recall: no notes (timeout), inject');
    expect(recallLines([plan(recall([], 'shadow', 'timeout'))])).toEqual([]);
    expect(recallNote({ result: 'p' })).toBe('');
    expect(recallNote(null)).toBe('');
  });

  it('no control character in a stored note reaches the terminal', () => {
    const lines = recallLines([plan(recall([{ type: 'fact\u001b[2J', source: 'person', text: 'clear\u001b[2J\u001b]0;title\u0007 me\nnext' }]))]);
    expect(lines.join('\n')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(lines[2]).toBe('  [fact [2J, person] clear [2J ]0;title me next');
  });
});
