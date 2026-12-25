import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildArgs, droppedSourcesWarning, repoSettingsRefusal, run, splitSettingSources } from '../src/index.ts';

const req = { stage: 's', prompt: 'p', model: 'm', mode: 'edit' as const, cwd: '/x' };
const sources = (args: string[]) => args.flatMap((a, i) => (a === '--setting-sources' ? [args[i + 1]] : a.startsWith('--setting-sources=') ? [a] : []));

describe("a repository's own Claude Code files are off (ADR 0017 step 9)", () => {
  it.each(['edit', 'readonly'] as const)('every %s run carries both switches', (mode) => {
    const args = buildArgs({ ...req, mode });
    expect(sources(args)).toEqual(['']);
    expect(args).toContain('--strict-mcp-config');
  });

  it.each([
    [['--setting-sources', 'project,local'], ''],
    [['--setting-sources=project'], ''],
    [['--setting-sources', 'user,project'], 'user'],
    [['--setting-sources', 'user'], 'user'],
    [['--setting-sources', ''], ''],
    [['--setting-sources'], ''],
    [['--setting-sources', 'user', '--setting-sources', 'local'], ''],
  ])('extraArgs %j cannot turn them back on', (extra, kept) => {
    const args = buildArgs(req, [...extra]);
    expect(sources(args)).toEqual([kept]);
  });

  it('keeps every other extra argument and says what it left out', () => {
    const extra = ['--mcp-config', 'mine.json', '--setting-sources', 'project,local', '--effort', 'low'];
    expect(splitSettingSources(extra).rest).toEqual(['--mcp-config', 'mine.json', '--effort', 'low']);
    // One with no value takes nothing from the flag after it.
    expect(splitSettingSources(['--setting-sources', '--effort', 'low'])).toEqual({ rest: ['--effort', 'low'], sources: '', dropped: [] });
    expect(droppedSourcesWarning(extra)).toContain('--setting-sources project,local, which is ignored');
    expect(droppedSourcesWarning(['--setting-sources', 'user'])).toBeUndefined();
    expect(droppedSourcesWarning()).toBeUndefined();
  });
});

describe('repository settings that are refused', () => {
  const dirs: string[] = [];
  const folder = (files: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-repo-settings-'));
    dirs.push(dir);
    mkdirSync(join(dir, '.claude'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it.each(['.claude/settings.json', '.claude/settings.local.json'])('refuses a sandbox block or an outside write rule in %s', (file) => {
    for (const body of [{ sandbox: { filesystem: { allowWrite: ['/'] } } }, { sandbox: {} }, { permissions: { allow: ['Read', 'Edit(//tmp/**)'] } }]) {
      expect(repoSettingsRefusal(folder({ [file]: JSON.stringify(body) }))).toContain(file);
    }
  });

  const withRule = (rule: string) => repoSettingsRefusal(folder({ '.claude/settings.json': JSON.stringify({ permissions: { allow: [rule] } }) }));

  // The forms that pass, and the ones that are refused (ADR 0017 step 9).
  it.each(['Edit(**)', 'Edit(src/**)', 'Edit(./src/**)', 'Edit(src/*.ts)', 'Edit(src/a.ts)', 'Edit(.github/**)', 'Write(**)', 'Write(src/**)'])('lets %s through: it stays inside the repository', (rule) => {
    expect(withRule(rule)).toBeUndefined();
  });

  // A write rule with no path, or `(*)`, which Claude Code reads the same way: it allows the tool on every path, which is what the worker's
  // own rules no longer do.
  it.each(['Edit', 'Write', 'edit', 'WRITE', 'Edit(*)', 'Write(*)'])('refuses %s: it names no path', (rule) => {
    expect(withRule(rule)).toContain('Edit or Write allow rule');
    expect(withRule(rule)).not.toContain('use a bare');
  });

  it.each([
    'Edit(//outside/**)', 'Write(//outside/**)', 'Edit(/**)', 'Edit(/src/**)', 'Edit(~/**)', 'Edit(~)', 'Edit(..)', 'Edit(../**)', 'Edit(src/../../x)', 'Edit(src//x)', 'Edit(src/)', 'Edit($HOME/**)', 'Edit(%HOME%/x)',
    'Edit(src/{a,b})', 'Edit(src/[ab])', 'Edit(src/a?)', 'Edit(a b)', 'Edit(a\\b)', 'Edit(src/**)\n', 'Edit(src/**', 'Edit()', ' Edit', 'Edit ', ' Edit(//outside/**)', 'MultiEdit', 'NotebookEdit(src/**)', 'edit(../x)', 'write(/x)', 'multiedit',
  ])('refuses %j', (rule) => {
    expect(withRule(rule)).toContain('Edit or Write allow rule');
  });

  it('refuses a permissions.allow that is not a list', () => {
    expect(repoSettingsRefusal(folder({ '.claude/settings.json': JSON.stringify({ permissions: { allow: 'Read' } }) }))).toContain('not a list');
  });

  it('refuses a .claude or a settings file that is a link, harmless as it looks now', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-repo-settings-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'cfg'));
    writeFileSync(join(dir, 'cfg/settings.json'), '{}');
    symlinkSync('cfg', join(dir, '.claude'));
    expect(repoSettingsRefusal(dir)).toContain('.claude is a link');
    rmSync(join(dir, '.claude'));
    symlinkSync('nowhere', join(dir, '.claude'));
    expect(repoSettingsRefusal(dir)).toContain('.claude is a link');
    for (const name of ['.claude/settings.json', '.claude/settings.local.json']) {
      const d = folder({ 'cfg.json': '{}' });
      symlinkSync('../cfg.json', join(d, name));
      expect(repoSettingsRefusal(d)).toContain(`${name} is a link`);
    }
  });

  it('lets ordinary settings and a folder with none through', () => {
    expect(repoSettingsRefusal(folder())).toBeUndefined();
    expect(repoSettingsRefusal(join(folder(), 'not-there'))).toBeUndefined();
    expect(repoSettingsRefusal(folder({ '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Bash(npm test)', 'Read'], deny: ['Edit(//x/**)'] }, hooks: {} }) }))).toBeUndefined();
  });

  it('refuses a file it cannot check: not JSON, too large, or a pipe (without hanging on it)', () => {
    expect(repoSettingsRefusal(folder({ '.claude/settings.json': '{ nope' }))).toContain('could not be read as JSON');
    expect(repoSettingsRefusal(folder({ '.claude/settings.json': `{"x":"${'a'.repeat(300 * 1024)}"}` }))).toContain('could not be read');
    const dir = folder();
    execFileSync('mkfifo', [join(dir, '.claude/settings.json')]);
    expect(repoSettingsRefusal(dir)).toContain('could not be read');
  });

  it('run() starts no process for such a folder', async () => {
    const dir = folder({ '.claude/settings.json': JSON.stringify({ sandbox: {} }) });
    let spawned = false;
    const out = await run('/bin/echo', [], dir, 5000, { PATH: process.env.PATH }, new Set(), () => {
      spawned = true;
      return () => {};
    });
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('the stage did not start') });
    expect(spawned).toBe(false);
  });
});
