import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OutputParser, run, withTimeNote } from '../src/index.ts';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-limit-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const use = (id: string, name: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', is_error }] } });
const feed = (p: OutputParser, ...lines: object[]) => p.write(Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join('')));

describe('a run that goes past its limit', () => {
  it('says in the log what it was doing, and keeps the error as it was', async () => {
    const cwd = tmp();
    const bin = join(tmp(), 'claude');
    const lines = [use('a', 'Bash', { command: 'pnpm install' }), result('a'), use('b', 'Bash', { command: 'pnpm vitest --watch' })];
    // Prints a finished call and one with no result, then waits. SIGTERM ends it.
    writeFileSync(bin, `#!${process.execPath}\nfor (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const log: string[] = [];
    const out = await run(bin, [], cwd, 3000, { PATH: process.env.PATH }, new Set(), () => () => {}, (l) => log.push(l));
    // The error is shown in chat as Bulig's own words, so no command the model wrote may be in it.
    expect(out).toEqual({ ok: false, result: '', error: 'timed out after 3s' });
    const text = log.join('\n');
    expect(text).toMatch(/bulig-limit-\S+ timed out after 3s: 2 tool calls, last output \d+s before the end/);
    expect(text).toMatch(/ok: Bash pnpm install$/m);
    expect(text).toMatch(/NOT ENDED: Bash pnpm vitest --watch$/m);
  }, 15000);

  it('a logger that throws does not keep the run from ending', async () => {
    const bin = join(tmp(), 'claude');
    writeFileSync(bin, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const out = await run(bin, [], tmp(), 300, { PATH: process.env.PATH }, new Set(), () => () => {}, () => {
      throw new Error('no log');
    });
    expect(out.error).toBe('timed out after 0s');
  }, 15000);
});

describe('OutputParser.timeline', () => {
  it('blanks a secret in a command, and keeps line breaks out of the log', () => {
    const p = new OutputParser(['hunter2-hunter2']);
    feed(p, use('a', 'Bash', { command: 'login --pw hunter2-hunter2\nforged line' }));
    const [, line, ...rest] = p.timeline();
    expect(rest).toEqual([]);
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('\n');
  });

  it('shows a call that never ended and the last ones, but not every call of a long run', () => {
    const p = new OutputParser();
    feed(p, use('open', 'Bash', { command: 'stuck' }));
    for (let i = 0; i < 60; i++) feed(p, use(`c${i}`, 'Read', { file_path: `f${i}` }), result(`c${i}`, i === 59));
    const lines = p.timeline();
    expect(lines[0]).toMatch(/^61 tool calls, /);
    expect(lines.length).toBeLessThanOrEqual(1 + 8 + 5 + 5);
    expect(lines[1]).toMatch(/NOT ENDED: Bash stuck$/);
    expect(lines.at(-1)).toMatch(/failed: Read f59$/);
  });

  it('does not change the records that are sent', () => {
    const p = new OutputParser();
    feed(p, use('a', 'Read', { file_path: 'f' }), result('a'), { type: 'result', result: 'done' });
    expect(p.finish().evidence).toEqual([{ tool: 'Read', kind: 'read', target: 'f', ok: true }]);
  });

  it('a run with no calls still gets its summary', () => {
    expect(new OutputParser().timeline()).toEqual(['0 tool calls, last output 0s before the end']);
  });
});

describe('withTimeNote', () => {
  it('adds the limit once, after the prompt, on its own paragraph', () => {
    const out = withTimeNote('build it\n\n', 20 * 60_000);
    expect(out.startsWith('build it\n\nTime limit from Bulig: this stage is stopped after 20 minutes,')).toBe(true);
    expect(out.match(/Time limit from Bulig/g)).toHaveLength(1);
  });

  it('says a short limit in seconds, and one minute without an s', () => {
    expect(withTimeNote('x', 5000)).toContain('after 5 seconds,');
    expect(withTimeNote('x', 60_000)).toContain('after 1 minute,');
  });
});
