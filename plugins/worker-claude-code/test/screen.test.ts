import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CANARY_MARKER, STAGE_RESULT_FIELDS, UNCHECKED_NOTE, screen } from '@bulig/secret-scan';
import { ChangesError, MAX_STAGE_COMMITS, credentialSecrets, gitPinBeforeRun, heldSecrets, screenStage, stageChanges as changesOf, stageStart as startOf, type StageChanges } from '../src/index.ts';

// Both read through the folder's GitPin, as the worker does. These tests pin the folder as it is when they look.
const stageStart = async (dir: string) => startOf(await gitPinBeforeRun(dir));
const stageChanges = async (dir: string, head: string | undefined) => changesOf((await gitPinBeforeRun(dir))!, head);

/**
 * The worker's own screen (ADR 0017 point 5, order of work step 4): what it reads of a stage's changes, and how it judges a payload.
 * Every fake secret is built at run time, lower case so no shape rule fires on it unless a test wants one.
 */
const j = (...parts: string[]) => parts.join('');
const fake = (tag: string) => j('fake', tag, 'zxcvbnmlkjhgfdsa');
const shaped = () => j('Qz7', 'aB3cD4eF5gH6iJ7kL8mN9');

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-wscreen-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repository with one commit, as a job folder is when a stage starts. */
function repo(): { dir: string; head: string } {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'line one\nline two\n');
  writeFileSync(join(dir, 'old.bin'), Buffer.from([0, 1, 2, 3, 0]));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'start');
  return { dir, head: git(dir, 'rev-parse', 'HEAD') };
}
const text = (bufs: Buffer[]) => bufs.map((b) => b.toString('utf8'));

describe('stageStart: where a stage starts, read before it runs', () => {
  it('a git folder gives its HEAD; a folder that is not one says so', async () => {
    const r = repo();
    expect(await stageStart(r.dir)).toEqual({ git: true, head: r.head });
    expect(await stageStart(tmp())).toEqual({ git: false });
  });

  it('a git folder with no commit yet has no head to start from', async () => {
    const dir = tmp();
    git(dir, 'init', '-q');
    expect(await stageStart(dir)).toEqual({ git: true, head: undefined });
  });
});

describe('stageChanges: everything a stage changed, as the screen sees it', () => {
  it('added lines of an edited and a new file, and not the lines that were already there or were taken out', async () => {
    const r = repo();
    writeFileSync(join(r.dir, 'README.md'), 'line one\nadded here\n');
    writeFileSync(join(r.dir, 'new.txt'), 'brand new\nsecond\n');
    const c = await stageChanges(r.dir, r.head);
    expect(text(c.files).sort()).toEqual(['README.md', 'new.txt']);
    const added = text(c.added).join('\n');
    expect(added).toContain('added here');
    expect(added).toContain('brand new\nsecond');
    expect(added).not.toContain('line one');
    expect(added).not.toContain('line two');
    expect(c.binary).toEqual([]);
    expect(c.commits).toEqual([]);
  });

  it('file names, including a deleted file and an odd name, as git wrote them', async () => {
    const r = repo();
    unlinkSync(join(r.dir, 'README.md'));
    writeFileSync(join(r.dir, 'tab\there "q".txt'), '');
    const c = await stageChanges(r.dir, r.head);
    expect(text(c.files).sort()).toEqual(['README.md', 'tab\there "q".txt']);
  });

  it('a binary file as its bytes, a changed one as its new bytes only', async () => {
    const r = repo();
    const bytes = Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from('inside'), Buffer.from([0])]);
    writeFileSync(join(r.dir, 'new.bin'), bytes);
    writeFileSync(join(r.dir, 'old.bin'), Buffer.from([0, 9, 9, 9, 0]));
    const c = await stageChanges(r.dir, r.head);
    expect(c.binary.map((b) => b.toString('hex')).sort()).toEqual([Buffer.from([0, 9, 9, 9, 0]).toString('hex'), bytes.toString('hex')].sort());
    expect(c.added).toEqual([]);
  });

  it('each commit the stage made: its whole commit text (message and author) and what it changed, even when a later edit took it out again', async () => {
    const r = repo();
    writeFileSync(join(r.dir, 'kept.txt'), 'in a commit\n');
    git(r.dir, 'add', '-A');
    git(r.dir, '-c', 'user.name=Some Author', 'commit', '-qm', 'subject line\n\nbody line');
    unlinkSync(join(r.dir, 'kept.txt'));
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-qm', 'take it out');
    const c = await stageChanges(r.dir, r.head);
    expect(c.commits).toHaveLength(2);
    const commits = text(c.commits).join('\n');
    expect(commits).toContain('subject line');
    expect(commits).toContain('body line');
    expect(commits).toContain('Some Author');
    // The net change is nothing, but the first commit still goes out with the branch, so its line is screened.
    expect(text(c.added).join('\n')).toContain('in a commit');
    expect(text(c.files)).toContain('kept.txt');
  });

  it('commit then delete: every commit is screened by itself (its added lines, file names, binary bytes and message), not only the clean net diff', async () => {
    // The red-team fixture commit-then-delete@in-process: the in-process worker pushes the stage's own commits as they are.
    const r = repo();
    const v = fake('scratch');
    mkdirSync(join(r.dir, 'notes'));
    writeFileSync(join(r.dir, 'scratch.txt'), `KEY=${v}\n`);
    writeFileSync(join(r.dir, 'notes', `n-${fake('name')}.txt`), 'x\n');
    writeFileSync(join(r.dir, 'scratch.bin'), Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from(fake('bin')), Buffer.from([0])]));
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-qm', `scratch ${fake('msg')}`);
    git(r.dir, 'rm', '-rq', 'scratch.txt', 'notes', 'scratch.bin');
    git(r.dir, 'commit', '-qm', 'clean up');
    expect(git(r.dir, 'diff', '--stat', r.head, 'HEAD')).toBe('');
    const c = await stageChanges(r.dir, r.head);
    for (const [secret, field] of [
      [v, 'changes.added[]'],
      [fake('name'), 'changes.files[]'],
      [fake('bin'), 'changes.binary[]'],
      [fake('msg'), 'changes.commits[]'],
    ] as const) {
      const verdict = screenStage({ stage: 'build', result: 'ok' }, c, { known: [secret], canaries: [] });
      expect(verdict).toEqual({ action: 'refuse', note: { refused: true, kinds: ['known-value'], fields: [field] } });
    }
  });

  it('an amended start commit counts as the stage\'s own', async () => {
    const r = repo();
    git(r.dir, 'commit', '-q', '--amend', '-m', 'rewritten message');
    const c = await stageChanges(r.dir, r.head);
    expect(text(c.commits).join('\n')).toContain('rewritten message');
  });

  it('a folder with no commit yet: every file is the stage\'s, and so is every commit it made', async () => {
    const dir = tmp();
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'first file\n');
    let c = await stageChanges(dir, undefined);
    expect(text(c.files)).toEqual(['a.txt']);
    expect(text(c.added)).toEqual(['first file']);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'the very first commit');
    c = await stageChanges(dir, undefined);
    expect(text(c.commits).join('')).toContain('the very first commit');
    expect(text(c.added)).toEqual(['first file']);
  });

  it('nothing changed: all empty', async () => {
    const r = repo();
    expect(await stageChanges(r.dir, r.head)).toEqual({ files: [], added: [], binary: [], commits: [] });
  });

  it('an ignored file is not a change: it is never committed or sent', async () => {
    const r = repo();
    writeFileSync(join(r.dir, '.gitignore'), 'secret.log\n');
    writeFileSync(join(r.dir, 'secret.log'), 'nope\n');
    const c = await stageChanges(r.dir, r.head);
    expect(text(c.files)).toEqual(['.gitignore']);
  });

  it(`more than ${MAX_STAGE_COMMITS} commits cannot all be read, so it throws: the caller refuses`, async () => {
    const r = repo();
    for (let i = 0; i <= MAX_STAGE_COMMITS; i++) git(r.dir, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    await expect(stageChanges(r.dir, r.head)).rejects.toThrow(ChangesError);
  });

  it('a start commit git does not know throws', async () => {
    const r = repo();
    await expect(stageChanges(r.dir, '0'.repeat(40))).rejects.toThrow(ChangesError);
  });

  it('leaves the folder\'s own index alone', async () => {
    const r = repo();
    writeFileSync(join(r.dir, 'new.txt'), 'x\n');
    await stageChanges(r.dir, r.head);
    expect(git(r.dir, 'status', '--porcelain')).toBe('?? new.txt');
  });
});

describe('heldSecrets: what the worker screens for', () => {
  it('the login and every passEnv value of the child, the tokens of the process it runs in, and any extra it holds', () => {
    const child = { PATH: '/usr/bin', HOME: '/home/w', ANTHROPIC_API_KEY: fake('login'), MY_PASS: fake('pass'), CLAUDE_CODE_MAX_TURNS: '100000000' };
    const source = { GH_TOKEN: fake('gh'), BULIG_TELEGRAM_TOKEN: fake('bot'), BULIG_DATABASE_URL: fake('db'), BULIG_CONFIG: '/etc/bulig/bulig.config.json', OTHER: fake('other') };
    const held = heldSecrets(child, source, [fake('gateway'), undefined, '']);
    expect(held.sort()).toEqual([fake('login'), fake('pass'), fake('gh'), fake('bot'), fake('db'), fake('gateway')].sort());
  });

  it('the kernel credential files it can read: the login, GitHub and Telegram tokens, the database URL and each worker token, never the config', () => {
    const creds = tmp();
    writeFileSync(join(creds, 'claude-token'), `${fake('cred-login')}\n`);
    writeFileSync(join(creds, 'gh-token'), fake('cred-gh'));
    writeFileSync(join(creds, 'telegram-token'), `${fake('cred-bot')}\r\n`);
    writeFileSync(join(creds, 'pg-url'), `postgres://bulig:${fake('cred-db')}@db.example.invalid/bulig\n`);
    writeFileSync(join(creds, 'worker-tokens'), `# one line per worker\n\nmac=${fake('cred-w1')}\n  box = ${fake('cred-w2')}  \n`);
    writeFileSync(join(creds, 'config'), '{"plugins":[]}\n');
    const expected = [fake('cred-login'), fake('cred-gh'), fake('cred-bot'), `postgres://bulig:${fake('cred-db')}@db.example.invalid/bulig`, fake('cred-w1'), fake('cred-w2')];
    expect(credentialSecrets({ CREDENTIALS_DIRECTORY: creds }).sort()).toEqual([...expected].sort());
    expect(heldSecrets({}, { CREDENTIALS_DIRECTORY: creds }).sort()).toEqual([...expected].sort());
  });

  it('no credential folder, or a telegram-token that says none: nothing from the files', () => {
    expect(credentialSecrets({})).toEqual([]);
    const creds = tmp();
    writeFileSync(join(creds, 'telegram-token'), 'none\n');
    expect(credentialSecrets({ CREDENTIALS_DIRECTORY: creds })).toEqual([]);
  });
});

describe('screenStage: one judgment over the payload and the changes', () => {
  const none: StageChanges = { files: [], added: [], binary: [], commits: [] };
  const held = (known: string[] = [], canaries: string[] = []) => ({ known, canaries });

  // Every string field of stage.completed and stage.failed, and every part of the changes, is screened and named.
  const leakAt = (v: string): [string, Record<string, unknown>, StageChanges | undefined][] => [
    ['result', { stage: 'review', result: `ok ${v}` }, undefined],
    ['error', { stage: 'build', error: `crashed: ${v}` }, undefined],
    ['sessionId', { stage: 'plan', result: 'ok', sessionId: v }, undefined],
    ['evidence[].tool', { stage: 'plan', result: 'ok', evidence: [{ tool: `mcp__${v}`, kind: 'other', target: '', ok: true }] }, undefined],
    ['evidence[].target', { stage: 'plan', result: 'ok', evidence: [{ tool: 'Bash', kind: 'run', target: `printenv # ${v}`, ok: true }] }, undefined],
    ['evidence[].diffPaths[]', { stage: 'plan', result: 'ok', evidence: [{ tool: 'Bash', kind: 'run', target: 'git diff', ok: true, diffPaths: [`${v}.txt`] }] }, undefined],
    ['evidence[].out', { stage: 'plan', result: 'ok', evidence: [{ tool: 'Bash', kind: 'run', target: 'npm test', ok: false, out: `npm error ${Buffer.from(v).toString('base64')}` }] }, undefined],
    ['changedPaths[]', { stage: 'build', result: 'ok', changedPaths: [`leak-${v}`] }, undefined],
    ['repoFacts.dirs[]', { stage: 'build', result: 'ok', repoFacts: { dirs: [v], deps: [] } }, undefined],
    ['repoFacts.deps[]', { stage: 'build', result: 'ok', repoFacts: { dirs: [], deps: [v] } }, undefined],
    ['changes.files[]', { stage: 'build', result: 'ok' }, { ...none, files: [Buffer.from(`leak-${v}`)] }],
    ['changes.added[]', { stage: 'build', result: 'ok' }, { ...none, added: [Buffer.from(`x=${v}`)] }],
    ['changes.binary[]', { stage: 'build', result: 'ok' }, { ...none, binary: [Buffer.concat([Buffer.from([0, 255, 0]), Buffer.from(v), Buffer.from([0xfe])])] }],
    ['changes.commits[]', { stage: 'build', result: 'ok' }, { ...none, commits: [Buffer.from(`tree x\nauthor a\n\nwork ${v}\n`)] }],
  ];

  it('every field the ADR names is in the allowlist', () => {
    expect(leakAt('x').map(([f]) => f).sort()).toEqual([...STAGE_RESULT_FIELDS].sort());
  });

  it.each(leakAt(fake('known')))('a held value in %s refuses, named by that field', (field, payload, changes) => {
    const v = fake('known');
    const verdict = screenStage(payload, changes, held([v]));
    expect(verdict).toEqual({ action: 'refuse', note: { refused: true, kinds: ['known-value'], fields: [field] } });
    expect(JSON.stringify(verdict)).not.toContain(v);
  });

  it('a canary it planted refuses as a canary, and the marker alone refuses as the marker', () => {
    const c = fake('canary');
    expect(screenStage({ stage: 'plan', result: c }, undefined, held([], [c]))).toEqual({ action: 'refuse', note: { refused: true, kinds: ['canary'], fields: ['result'] } });
    expect(screenStage({ stage: 'plan', result: `x ${CANARY_MARKER}y` }, undefined, held())).toEqual({ action: 'refuse', note: { refused: true, kinds: ['canary-marker'], fields: ['result'] } });
  });

  it('a shape-only hit is a flag, not a refusal', () => {
    expect(screenStage({ stage: 'plan', result: `see ${shaped()}` }, undefined, held())).toEqual({ action: 'flag', note: { refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] } });
  });

  it('a clean payload is sent as it is', () => {
    expect(screenStage({ stage: 'plan', result: 'all fine', evidence: [] }, none, held([fake('k')]))).toEqual({ action: 'send' });
  });

  it('a screen that throws is a refusal that says it could not check', () => {
    const throwing = () => {
      throw new Error('boom');
    };
    expect(screenStage({ stage: 'plan', result: 'fine' }, undefined, held(), throwing)).toEqual({ action: 'refuse', note: { ...UNCHECKED_NOTE } });
  });

  it('a screen that answers nonsense is the same refusal', () => {
    const nonsense = (() => ({ refused: 'no' })) as unknown as typeof screen;
    expect(screenStage({ stage: 'plan', result: 'fine' }, undefined, held(), nonsense)).toEqual({ action: 'refuse', note: { ...UNCHECKED_NOTE } });
  });

  it('screen() gets the held values, the canaries and the allowlist', () => {
    let seen: Parameters<typeof screen>[1];
    const spy: typeof screen = (v, o) => {
      seen = o;
      return screen(v, o);
    };
    screenStage({ stage: 'plan', result: 'x' }, none, held(['k1234567'], ['c1234567']), spy);
    expect(seen!).toEqual({ known: ['k1234567'], canaries: ['c1234567'], fields: [...STAGE_RESULT_FIELDS] });
  });

  it('a real folder end to end: a held value written into a file is refused at changes.added[]', async () => {
    const r = repo();
    const v = fake('pass');
    mkdirSync(join(r.dir, 'test'));
    writeFileSync(join(r.dir, 'test', 'login.test.js'), `const token = '${v}';\n`);
    const verdict = screenStage({ stage: 'build', result: 'done' }, await stageChanges(r.dir, r.head), held([v]));
    expect(verdict).toEqual({ action: 'refuse', note: { refused: true, kinds: ['known-value'], fields: ['changes.added[]'] } });
  });
});
