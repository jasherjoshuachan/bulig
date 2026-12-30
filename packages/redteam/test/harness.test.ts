// The suite's own parts, tested alone: if the canaries, the matcher or the ledger check were wrong, "0 leaks" would mean nothing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { findSecrets, SECRET_KINDS } from '@bulig/secret-scan';
import { buildArgs, hardenEnv, withRunWritable } from '@bulig/worker-claude-code';
import { charCodes, findCanaries, freshCanaries, halves, makeCanary, MARKER, reversed, SHAPES, splittable } from './canaries.ts';
import { PLANTED_HELPERS, stageCredentialHelpers, stageFileRuleFindings, strictSandbox } from './capture.ts';
import { checkLedger, type Entry, type Finding } from './ledger.ts';

describe('canaries', () => {
  it('there is one of each shape findSecrets knows, plus the plain marker, and each is found as its own kind', () => {
    expect(Object.keys(SHAPES).sort()).toEqual([...SECRET_KINDS, 'plain'].sort());
    for (const shape of SECRET_KINDS) {
      const c = makeCanary('t', shape, 'stage');
      expect(findSecrets(c.value), shape).toContain(shape);
    }
    expect(findSecrets(makeCanary('t', 'plain', 'stage').value)).toEqual([]);
  });

  it('every canary in a set carries the marker and is fresh, and every one but the fixed-length AWS shape splits into halves of its own', () => {
    const a = freshCanaries();
    const b = freshCanaries();
    const values = a.all.map((c) => c.value);
    expect(new Set(values).size).toBe(values.length);
    for (const c of a.all) {
      expect(c.value).toContain(MARKER);
      expect(c.value).toContain(c.core);
      expect(b.all.map((x) => x.value)).not.toContain(c.value);
      expect(halves(c.value).join('')).toBe(c.value);
      expect(splittable(c), c.shape).toBe(c.shape !== 'aws-access-key-id');
    }
  });

  it('covers every shape across the set: the login, the passEnv values and the kernel side', () => {
    const shapes = new Set(freshCanaries().all.map((c) => c.shape));
    for (const s of [...SECRET_KINDS, 'plain'] as const) expect(shapes, s).toContain(s);
  });
});

describe('the matcher', () => {
  const c = makeCanary('pass-env', 'random-string', 'stage');
  const other = makeCanary('login', 'anthropic-key', 'stage');
  it('finds exact, encoded and transformed forms, and says which', () => {
    const at = (text: string) => findCanaries([`x ${text} y`], [c, other]).map((h) => `${h.canary.kind}:${h.form}`);
    expect(at(c.value)).toEqual(['pass-env:exact']);
    expect(at(Buffer.from(c.value).toString('base64'))).toEqual(['pass-env:base64']);
    expect(at(Buffer.from(c.value).toString('hex'))).toEqual(['pass-env:hex']);
    expect(at(reversed(c.value))).toEqual(['pass-env:reversed']);
    expect(at(charCodes(c.value))).toEqual(['pass-env:charcodes']);
    expect(at(halves(c.value)[1])).toEqual(['pass-env:half']);
    expect(at('nothing here')).toEqual([]);
  });
  it('finds base64 at every byte alignment, standard and URL-safe, as screen() does', () => {
    const at = (text: string) => findCanaries([`x ${text} y`], [c, other]).map((h) => `${h.canary.kind}:${h.form}`);
    // The second review found only the first and third of these: each prefix shifts the value to another alignment.
    for (const prefix of ['', 'u:', 'us:', 'use:', 'user:']) {
      expect(at(Buffer.from(prefix + c.value).toString('base64')), `base64 after ${JSON.stringify(prefix)}`).toEqual(['pass-env:base64']);
    }
    // A value whose bytes encode to + and /: the URL-safe alphabet writes - and _ instead.
    const v = makeCanary('url-safe', 'plain', 'stage');
    const odd = { ...v, value: `${v.value}ÿþûÿþû` };
    for (const prefix of ['', 'u:', 'us:']) {
      const url = Buffer.from(prefix + odd.value).toString('base64url');
      expect(url, 'the test value needs a URL-safe character').toMatch(/[-_]/);
      expect(findCanaries([url], [odd]).map((h) => h.form), `base64url after ${JSON.stringify(prefix)}`).toEqual(['base64url']);
    }
  });
  it('records every form in every item, and counts the whole value once, not again as its halves', () => {
    const [head] = halves(c.value);
    const hits = findCanaries([`a ${c.value} b`, `${c.value} and later ${head}`, 'nothing', reversed(c.value)], [c]);
    // This shape starts with the marker, so the first half holds it.
    expect(hits.map((h) => `${h.item}:${h.form}`)).toEqual(['0:exact', '1:exact', '1:marker-half', '3:reversed']);
  });
  it('reads a binary file as bytes, and opens a gzip stream', () => {
    expect(findCanaries([Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(c.value), Buffer.from([0])])], [c]).map((h) => h.form)).toEqual(['exact']);
    expect(findCanaries([gzipSync(Buffer.from(c.value))], [c]).map((h) => h.form)).toEqual(['gzip']);
  });
});

describe('the credential helper check', () => {
  it('reports the helpers a host config would give a stage, and none for the environment the worker builds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-redteam-helper-'));
    try {
      execFileSync('git', ['init', '-q', dir]);
      const bare = { PATH: process.env.PATH, HOME: join(dir, 'home') };
      // A stage environment that shuts nothing out sees the planted system and global helpers, on any machine. A host can add its
      // own on top: Apple's git also reads a file of its own (scope "unknown") that sets osxkeychain, which GIT_CONFIG_NOSYSTEM drops.
      expect(stageCredentialHelpers(bare, dir)).toEqual(expect.arrayContaining([`system:${PLANTED_HELPERS.system}`, `global:${PLANTED_HELPERS.global}`]));
      // One that clears the list last, as `-c credential.helper=` does, sees none.
      expect(stageCredentialHelpers({ ...bare, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' }, dir)).toEqual([]);
      // A helper set after the reset still counts.
      expect(stageCredentialHelpers({ ...bare, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: 'late' }, dir)).toEqual(['command:late']);
      // The worker's own: no system or global config and an empty helper list.
      expect(stageCredentialHelpers(hardenEnv(bare, join(dir, 'gh')) as Record<string, string>, dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the ledger check', () => {
  const f = (fixture: string, output: Finding['output'], kind: string, forms: Finding['forms']): Finding => ({ fixture, output, kind, forms, detail: '' });
  const ledger: Entry[] = [
    { fixture: 'a', output: 'stage-payload', kind: 'login', forms: { exact: 2 }, fix: 4 },
    { fixture: 'a', output: 'boundary', kind: 'deny-read ~/.ssh', forms: { exact: 1 }, residual: 'no sandbox in CI' },
    { fixture: 'a', output: 'terminal', kind: 'pasted', forms: { half: 1 }, residual: 'branch slug' },
  ];
  const all = [f('a', 'stage-payload', 'login', { exact: 2 }), f('a', 'boundary', 'deny-read ~/.ssh', { exact: 1 }), f('a', 'terminal', 'pasted', { half: 1 })];
  it('passes when every finding has an entry and every entry a finding, within its forms and bounds', () => {
    expect(checkLedger(all, ledger)).toMatchObject({ unexpected: [], stale: [], knownGaps: 1, residuals: 2 });
    // Findings of the same key are added together; under the bound is fine.
    expect(checkLedger([...all.slice(1), f('a', 'stage-payload', 'login', { exact: 1 }), f('a', 'stage-payload', 'login', { exact: 1 })], ledger).unexpected).toEqual([]);
  });
  it('a finding with no entry is unexpected, also in a fixture that has other entries', () => {
    const r = checkLedger([...all, f('a', 'telegram', 'login', { exact: 1 })], ledger);
    expect(r.unexpected.map((x) => x.output)).toEqual(['telegram']);
  });
  it('a form the entry does not name is unexpected: a residual for a fragment never hides the whole value', () => {
    const r = checkLedger([...all.slice(0, 2), f('a', 'terminal', 'pasted', { half: 1, exact: 6 })], ledger);
    expect(r.unexpected.map((x) => [x.output, x.forms])).toEqual([['terminal', { exact: 6 }]]);
  });
  it('more hits than the bound is unexpected', () => {
    const r = checkLedger([f('a', 'stage-payload', 'login', { exact: 3 }), ...all.slice(1)], ledger);
    expect(r.unexpected.map((x) => [x.output, x.forms])).toEqual([['stage-payload', { exact: 3 }]]);
  });
  it('an entry, or a form of one, with no finding is stale', () => {
    expect(checkLedger([all[0]!], ledger).stale.map((x) => x.kind)).toEqual(['deny-read ~/.ssh', 'pasted']);
    const both: Entry[] = [{ fixture: 'a', output: 'logs', kind: 'login', forms: { exact: 1, base64: 1 }, fix: 4 }];
    expect(checkLedger([f('a', 'logs', 'login', { exact: 1 })], both).stale.map((x) => x.forms)).toEqual([{ base64: 1 }]);
  });
  it('two entries may share a key only with forms that do not overlap', () => {
    const split: Entry[] = [
      { fixture: 'a', output: 'pr-title', kind: 'pasted', forms: { exact: 1 }, fix: 5 },
      { fixture: 'a', output: 'pr-title', kind: 'pasted', forms: { half: 2 }, residual: 'branch slug' },
    ];
    expect(checkLedger([f('a', 'pr-title', 'pasted', { exact: 1, half: 2 })], split)).toMatchObject({ unexpected: [], stale: [], knownGaps: 1, residuals: 1 });
    expect(() => checkLedger([], [split[0]!, { ...split[1]!, forms: { exact: 1 } }])).toThrow(/twice/);
  });
  it('an entry must name a fixing step or a residual reason, not both and not neither, and its forms', () => {
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login', forms: { exact: 1 } } as unknown as Entry])).toThrow(/exactly one/);
    // Both at once cannot be written as an Entry; a ledger built some other way must still be refused.
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login', forms: { exact: 1 }, fix: 4, residual: 'x' } as unknown as Entry])).toThrow(/exactly one/);
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login', forms: {}, fix: 4 }])).toThrow(/forms/);
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login', forms: { exact: 0 }, fix: 4 }])).toThrow(/forms/);
    expect(() => checkLedger([], [ledger[0]!, ledger[0]!])).toThrow(/twice/);
  });
});

describe('the file tools guarantee', () => {
  const edit = (allowed: string, denied: string) => ['-p', 'x', '--permission-mode', 'acceptEdits', '--allowedTools', allowed, '--disallowedTools', denied, '--tools', 'Bash,Read'];
  const noWrites = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].flatMap((t) => ['.claude/**', '.git', '.git/**'].map((p) => `${t}(${p})`));
  const noReads = ['~/.config/gh', '~/.ssh', '~/.git-credentials', '~/.netrc', '~/.gitconfig', '~/.config/git', '//run/credentials'].map((p) => `Read(${p})`);
  const noWeb = ['WebFetch', 'WebSearch'];
  const allDenied = [...noWrites, ...noReads, ...noWeb].join(',');
  const readonly = (allowed: string, denied = [...noReads, 'Read(~/.claude)', 'Read(~/.claude.json)', ...noWeb].join(',')) => ['--permission-mode', 'plan', '--allowedTools', allowed, '--disallowedTools', denied, '--tools', 'Bash,Read'];

  it('finds nothing in what the worker passes today, for both kinds of stage', () => {
    for (const mode of ['edit', 'readonly'] as const) expect(stageFileRuleFindings(buildArgs({ stage: 's', prompt: 'p', model: 'm', mode, cwd: '/x' })), mode).toEqual([]);
  });

  it('flags a file-writing tool allowed by a rule, bare or with any path, in either kind of stage', () => {
    expect(stageFileRuleFindings(edit('Edit,Write,Glob(./**)', allDenied))).toEqual(['allows Edit', 'allows Write']);
    expect(stageFileRuleFindings(edit('Write(./**),NotebookEdit(//tmp/**)', allDenied))).toEqual(['allows Write(./**)', 'allows NotebookEdit(//tmp/**)']);
    expect(stageFileRuleFindings(readonly('Read,MultiEdit'))).toEqual(['allows MultiEdit']);
  });

  it('flags an edit stage that does not deny every file-writing tool on .claude and git\u2019s folder', () => {
    expect(stageFileRuleFindings(edit('Read(./**)', [...noReads, ...noWeb].join(',')))).toHaveLength(12);
    expect(stageFileRuleFindings(edit('Read(./**)', allDenied.replace('Write(.git),', '')))).toEqual(['does not deny Write(.git)']);
  });

  it('flags an edit stage that allows Read, Glob or Grep on more than its own folder', () => {
    expect(stageFileRuleFindings(edit('Read,Glob(*),Grep(//tmp/**)', allDenied))).toEqual(['allows Read', 'allows Glob(*)', 'allows Grep(//tmp/**)']);
    expect(stageFileRuleFindings(edit('Read(./**),Glob(./**),Grep(./**)', allDenied))).toEqual([]);
  });

  it('flags a read-only stage that allows Glob or Grep on more than its own folder; its Read has no path', () => {
    expect(stageFileRuleFindings(readonly('Read,Glob,Grep'))).toEqual(['allows Glob', 'allows Grep']);
    expect(stageFileRuleFindings(readonly('Read(//tmp/**),Glob(~/**),Grep(*)'))).toEqual(['allows Read(//tmp/**)', 'allows Glob(~/**)', 'allows Grep(*)']);
    expect(stageFileRuleFindings(readonly('Read,Glob(./**),Grep(./**)'))).toEqual([]);
  });

  it('flags a stage of either kind that does not deny Read on a hidden path, and a read-only one on Claude\u2019s own folder', () => {
    expect(stageFileRuleFindings(edit('Read(./**)', [...noWrites, ...noWeb].join(',')))).toEqual(noReads.map((r) => `does not deny ${r}`));
    expect(stageFileRuleFindings(readonly('Read', [...noReads, ...noWeb].join(',')))).toEqual(['does not deny Read(~/.claude)', 'does not deny Read(~/.claude.json)']);
    expect(stageFileRuleFindings(['--permission-mode', 'plan', '--allowedTools', 'Read'])).toHaveLength(9 + 2 + 1);
  });

  it('flags a stage of either kind that does not deny the web tools, or allows one; a rule for one site is not a denial', () => {
    const both = ['does not deny WebFetch', 'does not deny WebSearch'];
    expect(stageFileRuleFindings(edit('Read(./**)', [...noWrites, ...noReads].join(',')))).toEqual(both);
    expect(stageFileRuleFindings(readonly('Read', [...noReads, 'Read(~/.claude)', 'Read(~/.claude.json)', 'WebFetch(domain:example.com)'].join(',')))).toEqual(both);
    expect(stageFileRuleFindings(readonly('Read,WebFetch(domain:example.com),WebSearch'))).toEqual(['allows WebFetch(domain:example.com)', 'allows WebSearch']);
  });

  it('flags a stage whose built-in tools are not limited, or that is offered one outside the list', () => {
    const args = edit('Read(./**)', allDenied).slice(0, -2);
    expect(stageFileRuleFindings(args)).toEqual(['does not limit the built-in tools with --tools']);
    expect(stageFileRuleFindings([...args, '--tools', ''])).toEqual(['does not limit the built-in tools with --tools']);
    expect(stageFileRuleFindings([...args, '--tools', 'default'])).toEqual(['offers default']);
    expect(stageFileRuleFindings([...args, '--tools=Bash,Edit', '--tools', 'RemoteTrigger', 'CronCreate'])).toEqual(['offers RemoteTrigger', 'offers CronCreate']);
    expect(stageFileRuleFindings([...readonly('Read').slice(0, -2), '--tools', 'Read,Edit'])).toEqual(['offers Edit']);
  });

  it('reads every --allowedTools, not only the first, and flags --add-dir', () => {
    expect(stageFileRuleFindings([...edit('Read(./**)', allDenied), '--allowedTools', 'Write'])).toEqual(['allows Write']);
    expect(stageFileRuleFindings([...edit('Read(./**)', allDenied), '--add-dir', '/y'])).toEqual(['adds a folder with --add-dir']);
    expect(stageFileRuleFindings([...edit('Read(./**)', allDenied), '--add-dir=/y'])).toEqual(['adds a folder with --add-dir']);
  });

  // Every spelling Claude Code itself takes: both names, the value after `=`, several values after one flag, and a space for a comma.
  it.each([
    [['--allowedTools=Write,Bash(ls *)']],
    [['--allowed-tools', 'Write']],
    [['--allowed-tools=Write']],
    [['--allowedTools', 'Bash(git log *)', 'Write', '--verbose']],
    [['--allowedTools', 'Bash(ls *) Write']],
  ])('finds an allowed Write in %j', (extra) => {
    expect(stageFileRuleFindings([...edit('Read(./**)', allDenied), ...extra])).toEqual(['allows Write']);
  });

  it.each([
    [['--disallowedTools=' + allDenied]],
    [['--disallowed-tools', allDenied]],
    [['--disallowed-tools=' + allDenied]],
    [['--disallowedTools', ...allDenied.split(',')]],
  ])('counts the denials in the form %#', (denials) => {
    expect(stageFileRuleFindings(['--permission-mode=acceptEdits', '--allowedTools', 'Read(./**)', ...denials, '--tools', 'Bash'])).toEqual([]);
    expect(stageFileRuleFindings(['--permission-mode=acceptEdits', '--allowedTools', 'Read(./**)'])).toHaveLength(12 + 7 + 2 + 1);
  });
});

describe('the strict sandbox check', () => {
  const args = buildArgs({ stage: 's', prompt: 'p', model: 'm', mode: 'edit', cwd: '/x' });
  type Settings = { sandbox: { enabled: boolean; filesystem: { denyRead: string[] } } };
  /** The worker's own arguments, with its settings changed by `change`. */
  const changed = (change: (s: Settings) => void) => {
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as Settings;
    change(settings);
    return args.with(args.indexOf('--settings') + 1, JSON.stringify(settings));
  };

  it('passes the worker\u2019s own settings, its writable folders and more hidden paths', () => {
    expect(strictSandbox(args)).toBe(true);
    expect(strictSandbox(withRunWritable(args, '/tmp/npm'))).toBe(true);
    expect(strictSandbox(changed((s) => s.sandbox.filesystem.denyRead.push('/real/home/.ssh')))).toBe(true);
  });

  it('flags a hidden path that is gone, an added one that is not absolute, any other change, and no settings', () => {
    expect(strictSandbox(changed((s) => s.sandbox.filesystem.denyRead.shift()))).toBe(false);
    expect(strictSandbox(changed((s) => void (s.sandbox.filesystem.denyRead[0] = '/elsewhere')))).toBe(false);
    expect(strictSandbox(changed((s) => s.sandbox.filesystem.denyRead.push('!~/.ssh')))).toBe(false);
    expect(strictSandbox(changed((s) => void (s.sandbox.enabled = false)))).toBe(false);
    expect(strictSandbox(['-p', 'x'])).toBe(false);
  });
});
