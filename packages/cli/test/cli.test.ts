import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore, SqliteStore } from '@bulig/core';
import { describePg, queryRows, usePgServer, type PgDatabase } from '../../core/test/pg-throwaway.ts';
import { slowStore } from '../../core/test/slow-store.ts';
import { noUnixSockets, socketDir } from '../../core/test/unix-sockets.ts';
import { acquireLock, loadConfig, runCli, type Io } from '../src/index.ts';
import { startControlSocket, stopControlSocket, type ControlRequest } from '../../../plugins/channel-telegram/src/control.ts';

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude-dev.mjs', import.meta.url));
const FAKE_GH = fileURLToPath(new URL('../../../plugins/github/test/fixtures/fake-gh.mjs', import.meta.url));
const dirs: string[] = [];
beforeAll(() => {
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_GH, 0o755);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.FAKE_GH_STATE;
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function world(configOverride: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bulig-cli-'));
  dirs.push(root);
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(cwd);
  execFileSync('git', ['init', '--bare', '-b', 'main', origin], { stdio: 'ignore' });
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'README.md'), 'hi\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'push', '-u', 'origin', 'main');

  // The PR's checks pass at once, so the merge card goes out without waiting for checks to appear.
  writeFileSync(join(root, 'gh-state.json'), JSON.stringify({ checks: [{ name: 'ci', bucket: 'pass' }] }));
  process.env.FAKE_GH_STATE = join(root, 'gh-state.json');

  const config = {
    dbPath: join(root, 'db', 'bulig.sqlite'),
    grants: {
      'channel-cli': ['channel.send:terminal', 'approval.grant'],
      'pipeline-dev': ['merge.request', 'jobs.write'],
      'worker-claude-code': ['claude.run', 'fs.worktree'],
      github: ['git.push', 'gh.pr'],
    },
    pluginConfig: {
      'worker-claude-code': { claudeBin: FAKE_CLAUDE },
      github: { ghBin: FAKE_GH, allowNoChecks: true },
    },
    ...configOverride,
  };
  writeFileSync(join(cwd, 'bulig.config.json'), JSON.stringify(config));

  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), cwd, home, pollMs: 15 };
  const run = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    const code = await runCli(argv, io);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { root, home, cwd, repo, origin, config, io, run };
}

const jobIdFrom = (text: string) => /started job ([0-9a-f-]{36})/.exec(text)![1]!;
/** The approval stage id printed with the newest question of a kind, as in `bulig approve <id> <kind> <stageId>`. */
const stageFrom = (out: string, kind: 'plan' | 'merge'): string => [...out.matchAll(new RegExp(`bulig approve \\S+ ${kind} (\\S+)`, 'g'))].at(-1)![1]!;

describe('with gate-evidence enabled', () => {
  it('the CLI points the pipeline at the gate, so an unbacked claim is marked on the screen and the job still finishes in warn mode', async () => {
    // The stand-in claude prints the old single-object output, which carries no tool records, so "2 passed" has nothing behind it.
    const w = world({ enabled: ['channel-cli', 'worker-claude-code', 'gate-evidence', 'github', 'pipeline-dev'] });
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    expect(run.err).toBe('');
    const id = jobIdFrom(run.out);
    expect(run.out).toContain('approval needed: plan');
    expect(run.out).toMatch(/\| EVIDENCE \(from the tool-use records/);
    expect(run.out).toContain('| plan: Evidence this turn: no tool calls recorded');

    const plan = await w.run('approve', id, 'plan', stageFrom(run.out, 'plan'));
    expect(plan.err).toBe('');
    expect(plan.out).toContain('test: claims with no evidence (Evidence this turn: no tool calls recorded)');
    expect(plan.out).toContain('Unverified: no record of a test run this turn ("ran npm test, 2 passed")');
    expect(plan.out).toContain('approval needed: merge');

    const merge = await w.run('approve', id, 'merge', stageFrom(plan.out, 'merge'));
    expect(merge.out).toContain('is done');
  });

  it('enforce mode fails the job at the test stage', async () => {
    const w = world({
      enabled: ['channel-cli', 'worker-claude-code', 'gate-evidence', 'github', 'pipeline-dev'],
      pluginConfig: { 'worker-claude-code': { claudeBin: FAKE_CLAUDE }, github: { ghBin: FAKE_GH, allowNoChecks: true }, 'gate-evidence': { mode: 'enforce' } },
    });
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    const id = jobIdFrom(run.out);
    const plan = await w.run('approve', id, 'plan', stageFrom(run.out, 'plan'));
    expect(plan.out).toMatch(/job failed: test failed: evidence gate: Unverified: no record of a test run this turn/);
    expect(plan.out).not.toContain('PR opened');
  });
});

describe('the control socket of a running serve (issue #104)', () => {
  /** A test that opens a real unix socket. */
  const itSocket = it.skipIf(noUnixSockets);
  const sockDir = () => {
    const d = socketDir('bgs-');
    dirs.push(d);
    return d;
  };
  const withSocket = (path: string) => {
    const w = world();
    const config = { ...w.config, pluginConfig: { ...w.config.pluginConfig, 'channel-telegram': { controlSocket: path } } };
    writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(config));
    return w;
  };

  itSocket('deny and resend go to serve through its socket when one listens', async () => {
    const path = join(sockDir(), 'c.sock');
    const w = withSocket(path);
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    const seen: ControlRequest[] = [];
    const server = await startControlSocket(path, async (req) => (seen.push(req), { ok: true, message: `serve did ${req.action}` }), () => {});
    try {
      const deny = await w.run('deny', id, stage);
      expect(deny).toMatchObject({ code: 0, out: 'bulig: serve did deny' });
      const resend = await w.run('resend', id);
      expect(resend).toMatchObject({ code: 0, out: 'bulig: serve did resend' });
      expect(seen).toEqual([{ action: 'deny', jobId: id, stageId: stage }, { action: 'resend', jobId: id }]);
      // The CLI wrote nothing itself: the job still waits (the stand-in serve only answered).
      expect((await w.run('status', id)).out).toContain('status   awaiting_approval');
    } finally {
      await stopControlSocket(server, path);
    }
  });

  itSocket('a refusal from serve is an error, and the CLI checks the stage before it asks', async () => {
    const path = join(sockDir(), 'c.sock');
    const w = withSocket(path);
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const server = await startControlSocket(path, async () => ({ ok: false, message: 'no card was noted' }), () => {});
    try {
      const r = await w.run('resend', id);
      expect(r).toMatchObject({ code: 2, err: expect.stringContaining('no card was noted') });
      const wrong = await w.run('deny', id, '00000000-0000-4000-9000-000000000001');
      expect(wrong.err).toMatch(/not the open question/);
    } finally {
      await stopControlSocket(server, path);
    }
  });

  itSocket('a socket file with no serve behind it is passed over: deny runs here, resend says it needs serve', async () => {
    const path = join(sockDir(), 'c.sock');
    const w = withSocket(path);
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stale = await startControlSocket(path, async () => ({ ok: true, message: '' }), () => {});
    await new Promise<void>((r) => stale.close(() => r())); // a serve that died: the file stays, nobody listens
    expect((await w.run('resend', id)).err).toMatch(/needs a running serve with a control socket/);
    const deny = await w.run('deny', id, stageFrom(run.out, 'plan'));
    expect(deny.out).toContain('is cancelled');
  });

  itSocket('with approvals tap-only, a deny still goes through a running serve, and is refused without one', async () => {
    const path = join(sockDir(), 'c.sock');
    const w = withSocket(path);
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    const cfg = JSON.parse(readFileSync(join(w.cwd, 'bulig.config.json'), 'utf8'));
    cfg.grants['channel-cli'] = ['channel.send:terminal'];
    writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(cfg));
    const server = await startControlSocket(path, async (req) => ({ ok: true, message: `serve did ${req.action}` }), () => {});
    try {
      expect(await w.run('deny', id, stage)).toMatchObject({ code: 0, out: 'bulig: serve did deny' });
      // Approve never uses the socket, so it is refused here too.
      expect((await w.run('approve', id, 'plan', stage)).err).toContain('bulig approve is turned off here');
    } finally {
      await stopControlSocket(server, path);
    }
    const alone = await w.run('deny', id, stage);
    expect(alone.code).toBe(2);
    expect(alone.err).toContain('bulig deny is turned off here');
    expect((await w.run('status', id)).out).toContain('status   awaiting_approval');
  });

  it('resend with no socket configured says how to set one', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const r = await w.run('resend', jobIdFrom(run.out));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/set "controlSocket" for channel-telegram/);
    expect((await w.run('resend')).err).toMatch(/usage: bulig resend <jobId>/);
  });
});

describe('a whole job through the CLI', () => {
  it('run, approve plan, approve merge, then history shows every stage', async () => {
    const w = world();

    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js exporting multiply(a,b)');
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    const id = jobIdFrom(run.out);
    expect(run.out).toContain('plan: started (opus, readonly)');
    expect(run.out).toContain('approval needed: plan');
    expect(run.out).toContain(`bulig approve ${id} plan`);
    expect(run.out).toContain('is awaiting approval');
    expect(run.out).not.toContain('build: started');

    const status = await w.run('status');
    expect(status.out).toContain(`${id.slice(0, 8)}  awaiting_approval`);
    expect(status.out).toContain('Add multiply function');

    // A short id works, and the second process continues from the stored state.
    const plan = await w.run('approve', id.slice(0, 8), 'plan', stageFrom(run.out, 'plan'));
    expect(plan.err).toBe('');
    expect(plan.code).toBe(0);
    for (const s of ['build: started (sonnet, edit)', 'test: started', 'docs: started', 'review: started (opus, readonly)', 'PR opened:', 'approval needed: merge']) {
      expect(plan.out).toContain(s);
    }
    expect(git(w.origin, 'show', `${git(w.origin, 'branch', '--list', 'bulig/*').replace(/^[* ]+/, '')}:src/multiply.js`)).toContain('a * b');

    const merge = await w.run('approve', id, 'merge', stageFrom(plan.out, 'merge'));
    expect(merge.code).toBe(0);
    expect(merge.out).toContain('PR merged');
    expect(merge.out).toContain('is done');

    const history = await w.run('history', id);
    expect(history.code).toBe(0);
    const stageRows = history.out.split('\n').filter((l) => /^(worktree|plan|critique|approve-plan|build|test|review|docs|pr|approve-merge|merge)\s/.test(l));
    expect(stageRows.map((l) => l.split(/\s+/)[0])).toEqual([
      'worktree', 'plan', 'critique', 'approve-plan', 'build', 'test', 'docs', 'review', 'pr', 'approve-merge', 'merge',
    ]);
    const sessionOf = (name: string) => stageRows.find((l) => l.startsWith(name + ' '))!.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
    expect(sessionOf('build')).toBeTruthy();
    expect(sessionOf('review')).toBeTruthy();
    expect(sessionOf('review')).not.toBe(sessionOf('build'));
    expect(history.out).toContain('events');
    expect(history.out).toContain('pr.merged');

    const detail = await w.run('status', id);
    expect(detail.out).toContain('status   done');
  });

  it('with memory enabled and memory.read granted, the plan waits for memory, and history shows the recall in shadow mode', async () => {
    const w = world({
      enabled: ['channel-cli', 'worker-claude-code', 'github', 'memory', 'pipeline-dev'],
      grants: {
        'channel-cli': ['channel.send:terminal', 'approval.grant'],
        'pipeline-dev': ['merge.request', 'jobs.write', 'memory.read'],
        'worker-claude-code': ['claude.run', 'fs.worktree'],
        github: ['git.push', 'gh.pr'],
        memory: ['memory.write'],
      },
    });
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    expect(run.err).toBe('');
    expect(run.out).toContain('approval needed: plan');
    const history = await w.run('history', jobIdFrom(run.out));
    // "0 notes" and not "no notes (timeout)": memory answered (it has nothing yet), so the plan did not wait out the 5 s.
    expect(history.out).toMatch(/^plan\s.* recall: 0 notes, shadow$/m);
    expect(history.out).toMatch(/memory\.recall\.requested\s+pipeline-dev/);
    expect(history.out).toMatch(/memory\.recalled\s+memory/);
  });

  it('deny cancels the job', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'Try it');
    const id = jobIdFrom(run.out);
    const deny = await w.run('deny', id, stageFrom(run.out, 'plan'));
    expect(deny.code).toBe(0);
    expect(deny.out).toContain('is cancelled');
    expect((await w.run('status', id)).out).toContain('status   cancelled');
    // Nothing is left behind: no worktree folder, no local branch.
    expect(existsSync(join(w.repo, '.worktrees', id))).toBe(false);
    expect(git(w.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(w.repo, 'branch', '--list', 'bulig/*')).toBe('');
  });

  it('with a slow store, approve and deny report where the job ended up after the pipeline acted on them', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js exporting multiply(a,b)');
    const id = jobIdFrom(run.out);
    const secondRun = await w.run('run', '--repo', w.repo, '--title', 'Try it');
    const second = jobIdFrom(secondRun.out);

    // Every store call now takes a few ms each way, as a database server would make it. The job still says
    // awaiting_approval for a while after the approval is given, because the pipeline has not acted on it yet.
    w.io.openStore = (dbPath) => slowStore(new SqliteStore(dbPath), { before: 3, after: 3 });
    const plan = await w.run('approve', id, 'plan', stageFrom(run.out, 'plan'));
    expect(plan.err).toBe('');
    for (const s of ['build: started', 'test: started', 'review: started', 'PR opened:', 'approval needed: merge']) expect(plan.out).toContain(s);
    expect(plan.out).toContain('is awaiting approval');

    const merge = await w.run('approve', id, 'merge', stageFrom(plan.out, 'merge'));
    expect(merge.out).toContain('PR merged');
    expect(merge.out).toContain('is done');

    const deny = await w.run('deny', second, stageFrom(secondRun.out, 'plan'));
    expect(deny.out).toContain('is cancelled');
    delete w.io.openStore;
    expect((await w.run('status', second)).out).toContain('status   cancelled');
  });

  it('approving the wrong kind, or a finished job, is refused before anything starts', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    const wrong = await w.run('approve', id, 'merge', stage);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toMatch(/waiting for the plan approval, not merge/);
    await w.run('deny', id, stage);
    const late = await w.run('approve', id, 'plan', stage);
    expect(late.err).toMatch(/cancelled, not waiting/);
  });

  it('an approve or deny must name the open approval stage by its full id', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    expect(run.out).toContain(`bulig deny ${id} ${stage}`);
    for (const argv of [['approve', id, 'plan'], ['deny', id]]) {
      const r = await w.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`name the approval stage you are answering. Job ${id} is waiting for the plan approval, stage ${stage}. See the open stage with: bulig history ${id}`);
    }
    // Another stage's id (a line copied from an earlier question), or a prefix of this one, has expired.
    for (const other of ['00000000-0000-4000-9000-000000000001', stage.slice(0, 12)]) {
      for (const argv of [['approve', id, 'plan', other], ['deny', id, other]]) {
        const r = await w.run(...argv);
        expect(r.code).toBe(2);
        expect(r.err).toContain(`stage ${other} is not the open question, so it has expired`);
      }
    }
    expect((await w.run('status', id)).out).toContain('status   awaiting_approval');
    // Where the refusal points: history shows the open stage's id, on the stage row and on the question.
    const history = (await w.run('history', id)).out;
    expect(history).toMatch(new RegExp(`^approve-plan .* stage ${stage}$`, 'm'));
    expect(history).toMatch(new RegExp(`approval.requested .*kind=plan stageId=${stage}`));
  });

  it('approve takes revert as a kind, and still refuses it while the job waits on another approval', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    const r = await w.run('approve', id, 'revert', stage);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`is waiting for the plan approval, not revert`);
    const bad = await w.run('approve', id, 'rollback', stage);
    expect(bad.err).toContain('usage: bulig approve <jobId> <plan|merge|revert> <stageId>');
  });

  it('with approvals tap-only (channel-cli not granted approval.grant), approve and deny refuse and change nothing', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    const id = jobIdFrom(run.out);
    const stage = stageFrom(run.out, 'plan');
    const tapOnly = { ...w.config, grants: { ...w.config.grants, 'channel-cli': ['channel.send:terminal'] } };
    writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(tapOnly));
    for (const [argv, command] of [[['approve', id, 'plan', stage], 'approve'], [['deny', id, stage], 'deny']] as const) {
      const r = await w.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`bulig ${command} is turned off here: the config does not grant channel-cli "approval.grant"`);
    }
    // Status still works without the grant, and the question is still open.
    expect((await w.run('status', id)).out).toContain('status   awaiting_approval');
    expect((await w.run('history', id)).out).not.toMatch(/approval\.(granted|denied)/);
  });

  it('a worker failure leaves the job failed and the exit code 1', async () => {
    const bad = join(mkdtempSync(join(tmpdir(), 'bulig-bad-')), 'claude');
    dirs.push(join(bad, '..'));
    writeFileSync(bad, '#!/bin/sh\necho oops >&2\nexit 9\n');
    chmodSync(bad, 0o755);
    const w = world({ pluginConfig: { 'worker-claude-code': { claudeBin: bad }, github: { ghBin: FAKE_GH, allowNoChecks: true } } });
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    expect(run.code).toBe(1);
    expect(run.out).toContain('job failed: plan failed: claude exited with code 9');
    const id = jobIdFrom(run.out);
    expect(existsSync(join(w.repo, '.worktrees', id))).toBe(false);
    expect(git(w.repo, 'branch', '--list', 'bulig/*')).toBe('');
  });

  it('keepFailedWorktrees keeps the worktree and branch of a failed job', async () => {
    const bad = join(mkdtempSync(join(tmpdir(), 'bulig-bad-')), 'claude');
    dirs.push(join(bad, '..'));
    writeFileSync(bad, '#!/bin/sh\nexit 9\n');
    chmodSync(bad, 0o755);
    const w = world({
      pluginConfig: {
        'worker-claude-code': { claudeBin: bad },
        github: { ghBin: FAKE_GH, allowNoChecks: true },
        'pipeline-dev': { keepFailedWorktrees: true },
      },
    });
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    expect(run.code).toBe(1);
    const id = jobIdFrom(run.out);
    expect(existsSync(join(w.repo, '.worktrees', id))).toBe(true);
    expect(git(w.repo, 'branch', '--list', 'bulig/*')).not.toBe('');
  });
});

describe('arguments and errors', () => {
  it('run needs a repo that is a git repo', async () => {
    const w = world();
    expect((await w.run('run', '--title', 't')).err).toMatch(/needs --repo/);
    expect((await w.run('run', '--repo', w.cwd, '--title', 't')).err).toMatch(/not a git repository/);
  });

  it('unknown commands and no command print usage', async () => {
    const w = world();
    const bad = await w.run('frobnicate');
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/unknown command/);
    const none = await w.run();
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/bulig run --repo/);
  });

  it('status and history say so when there is no database or no such job', async () => {
    const w = world();
    expect((await w.run('status')).err).toMatch(/no database/);
    await w.run('run', '--repo', w.repo, '--title', 'T');
    expect((await w.run('history', 'zzzz')).err).toMatch(/no job starts with "zzzz"/);
    expect((await w.run('history')).err).toMatch(/usage/);
  });

  it('run without a config file explains where it looked', async () => {
    const w = world();
    rmSync(join(w.cwd, 'bulig.config.json'));
    const r = await w.run('run', '--repo', w.repo, '--title', 't');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/No config found/);
  });

  it('a plugin that was not granted what it needs stops the run with the reason', async () => {
    const w = world({ grants: { 'channel-cli': ['channel.send:terminal', 'approval.grant'], 'pipeline-dev': ['merge.request', 'jobs.write'] } });
    const r = await w.run('run', '--repo', w.repo, '--title', 't');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/claude\.run/);
  });

  it('two processes cannot share one database', async () => {
    const w = world();
    mkdirSync(join(w.config.dbPath, '..'), { recursive: true });
    const first = acquireLock(w.config.dbPath);
    expect(() => acquireLock(w.config.dbPath)).toThrow(/Another bulig process/);
    first();
    expect(existsSync(`${w.config.dbPath}.lock`)).toBe(false);
    // A lock left by a dead process is taken over.
    writeFileSync(`${w.config.dbPath}.lock`, '999999');
    acquireLock(w.config.dbPath)();
  });
});

describe('config', () => {
  it('prefers the working folder over ~/.bulig and expands ~ in dbPath', () => {
    const w = world({ dbPath: '~/data/b.sqlite' });
    mkdirSync(join(w.home, '.bulig'));
    writeFileSync(join(w.home, '.bulig', 'config.json'), JSON.stringify({ dbPath: '/elsewhere.sqlite' }));
    expect(loadConfig(w.cwd, w.home).config.dbPath).toBe(join(w.home, 'data', 'b.sqlite'));
    rmSync(join(w.cwd, 'bulig.config.json'));
    expect(loadConfig(w.cwd, w.home).config.dbPath).toBe('/elsewhere.sqlite');
  });

  it('defaults the database to ~/.bulig/bulig.sqlite and enables the built-ins, both gates included', () => {
    const w = world();
    writeFileSync(join(w.cwd, 'bulig.config.json'), '{}');
    const { config } = loadConfig(w.cwd, w.home);
    expect(config.dbPath).toBe(join(w.home, '.bulig', 'bulig.sqlite'));
    expect(config.enabled).toEqual(['channel-cli', 'worker-claude-code', 'gate-evidence', 'gate-promise', 'github', 'pipeline-dev']);
  });

  it('with no `enabled` list, a gate leaves the default only when its own config says enabled:false', () => {
    const w = world();
    const load = (c: unknown) => {
      writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(c));
      return loadConfig(w.cwd, w.home).config.enabled;
    };
    const base = ['channel-cli', 'worker-claude-code', 'github', 'pipeline-dev'];
    expect(load({ pluginConfig: { 'gate-evidence': { enabled: false } } })).toEqual(['channel-cli', 'worker-claude-code', 'gate-promise', 'github', 'pipeline-dev']);
    expect(load({ pluginConfig: { 'gate-promise': { enabled: false } } })).toEqual(['channel-cli', 'worker-claude-code', 'gate-evidence', 'github', 'pipeline-dev']);
    expect(load({ pluginConfig: { 'gate-promise': { enabled: false }, 'gate-evidence': { enabled: false } } })).toEqual(base);
    // Anything but a real false keeps the gate, and mode never changes what is on.
    expect(load({ pluginConfig: { 'gate-promise': { enabled: 'no' }, 'gate-evidence': { mode: 'warn', enabled: true } } })).toContain('gate-promise');
  });

  it('an explicit `enabled` list is taken as written: no gate is added, and enabled:true does not add one', () => {
    const w = world();
    const load = (c: unknown) => {
      writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(c));
      return loadConfig(w.cwd, w.home).config.enabled;
    };
    expect(load({ enabled: ['channel-cli', 'worker-claude-code', 'github', 'pipeline-dev'], pluginConfig: { 'gate-evidence': { enabled: true } } })).toEqual(['channel-cli', 'worker-claude-code', 'github', 'pipeline-dev']);
    expect(load({ enabled: ['channel-cli', 'gate-promise', 'pipeline-dev'] })).toEqual(['channel-cli', 'gate-promise', 'pipeline-dev']);
    // Listed and switched off inside: still listed, so it stays in the chain and passes everything through.
    expect(load({ enabled: ['gate-evidence', 'pipeline-dev'], pluginConfig: { 'gate-evidence': { enabled: false } } })).toEqual(['gate-evidence', 'pipeline-dev']);
  });

  it('rejects bad JSON, bad shapes and unknown plugins', () => {
    const w = world();
    const put = (s: string) => writeFileSync(join(w.cwd, 'bulig.config.json'), s);
    put('{nope');
    expect(() => loadConfig(w.cwd, w.home)).toThrow(/Could not read/);
    put('{"grants": {"a": "b"}}');
    expect(() => loadConfig(w.cwd, w.home)).toThrow(/Bad config/);
    put('{"enabled": ["mystery"]}');
    expect(() => loadConfig(w.cwd, w.home)).toThrow(/mystery/);
  });
});

describe('a config that also enables Telegram, used from the terminal', () => {
  const live = ['channel-cli', 'channel-telegram', 'worker-claude-code', 'gate-evidence', 'gate-promise', 'github', 'pipeline-dev'];

  it('run, approve, deny and resume do not need the Telegram plugin the config enables for serve', async () => {
    const w = world({ enabled: live });
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    expect(run.err).not.toMatch(/not registered/);
    const id = jobIdFrom(run.out);
    for (const argv of [['approve', id, 'plan'], ['resume', id], ['deny', id]]) {
      const r = await w.run(...argv);
      expect(r.err, argv[0]).not.toMatch(/not registered/);
    }
  });

  it('run leaves out the monitor the config enables for serve: no "not registered", and no check runs', async () => {
    let hits = 0;
    const srv = createServer((_req, res) => {
      hits++;
      res.writeHead(503, { connection: 'close' }).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`;
      const w = world({
        enabled: [...live, 'monitor'],
        grants: {
          'channel-cli': ['channel.send:terminal', 'approval.grant'],
          'pipeline-dev': ['merge.request', 'jobs.write'],
          'worker-claude-code': ['claude.run', 'fs.worktree'],
          github: ['git.push', 'gh.pr'],
          monitor: ['net.http'],
        },
        pluginConfig: { 'worker-claude-code': { claudeBin: FAKE_CLAUDE }, github: { ghBin: FAKE_GH, allowNoChecks: true }, monitor: { checks: [{ name: 'site', url }] } },
      });
      const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
      expect(run.err).not.toMatch(/not registered|monitor/);
      expect(run.out).toContain('approval needed: plan');
      // A monitor that ran would have probed the site at once and recorded its first state (alert) in the log.
      expect(hits).toBe(0);
      const store = new SqliteStore(w.config.dbPath);
      expect((await store.eventsAfter(0)).filter((e) => e.type.startsWith('monitor.'))).toEqual([]);
      await store.close();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('a config shaped like the live one (no channel-cli) also opens a session for every command', async () => {
    const w = world({ enabled: live.filter((n) => n !== 'channel-cli') });
    for (const argv of [['approve', 'nope', 'plan'], ['deny', 'nope'], ['resume', 'nope']]) {
      const r = await w.run(...argv);
      expect(r.err, argv[0]).not.toMatch(/not registered/);
    }
  });
});

describe('store config', () => {
  const load = (w: ReturnType<typeof world>, c: unknown) => {
    writeFileSync(join(w.cwd, 'bulig.config.json'), JSON.stringify(c));
    return loadConfig(w.cwd, w.home).config;
  };

  it('uses SQLite when the config says nothing about a store, so existing configs keep working', () => {
    const w = world();
    expect(loadConfig(w.cwd, w.home).config.store).toEqual({ kind: 'sqlite' });
    expect(load(w, {}).store).toEqual({ kind: 'sqlite' });
    expect(load(w, { store: { kind: 'sqlite' } }).store).toEqual({ kind: 'sqlite' });
  });

  it('takes Postgres with the name of the variable that holds the connection string', () => {
    const w = world();
    expect(load(w, { store: { kind: 'postgres', urlEnv: 'BULIG_DATABASE_URL' } }).store).toEqual({ kind: 'postgres', urlEnv: 'BULIG_DATABASE_URL' });
  });

  it('refuses a connection string in the file, in any shape', () => {
    const w = world();
    expect(() => load(w, { store: { kind: 'postgres', url: 'postgres://u:p@h/db' } })).toThrow(/Bad config/);
    expect(() => load(w, { store: { kind: 'postgres', urlEnv: 'postgres://u:p@h/db' } })).toThrow(/name of an environment variable/);
    expect(() => load(w, { store: { kind: 'postgres' } })).toThrow(/Bad config/);
    expect(() => load(w, { store: { kind: 'mysql' } })).toThrow(/Bad config/);
    expect(() => load(w, { store: { kind: 'sqlite', urlEnv: 'X' } })).toThrow(/Bad config/);
  });
});

describePg('the CLI on Postgres', () => {
  const server = usePgServer();
  const dbs: PgDatabase[] = [];
  afterEach(async () => {
    for (const d of dbs.splice(0)) await d.drop();
  });
  const pgWorld = async () => {
    const db = await server().newDatabase();
    dbs.push(db);
    const w = world({ store: { kind: 'postgres', urlEnv: 'BULIG_TEST_DATABASE_URL' } });
    w.io.env = { BULIG_TEST_DATABASE_URL: db.url };
    return { w, db };
  };

  it('runs a whole job, and status, history, approve and deny all read it through the configured store', async () => {
    const { w } = await pgWorld();
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js exporting multiply(a,b)');
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    const id = jobIdFrom(run.out);
    expect(run.out).toContain('approval needed: plan');

    const status = await w.run('status');
    expect(status.err).toBe('');
    expect(status.out).toContain(`${id.slice(0, 8)}  awaiting_approval`);

    // Each command below is a new process in real life: it finds the job in Postgres and carries on from what is stored.
    const plan = await w.run('approve', id.slice(0, 8), 'plan', stageFrom(run.out, 'plan'));
    expect(plan.err).toBe('');
    expect(plan.out).toContain('approval needed: merge');
    const merge = await w.run('approve', id.slice(0, 8), 'merge', stageFrom(plan.out, 'merge'));
    expect(merge.err).toBe('');
    expect(merge.out).toContain('is done');

    const detail = await w.run('status', id.slice(0, 8));
    expect(detail.out).toContain('status   done');
    expect(detail.out).toMatch(/merge\s+1\s+passed/);
    const history = await w.run('history', id.slice(0, 8));
    expect(history.err).toBe('');
    expect(history.out).toContain('pr.merged');

    // The record lives in Postgres alone: no SQLite file was made.
    expect(existsSync(w.config.dbPath)).toBe(false);
  });

  it('status and history on a database the kernel has not set up yet say so and create nothing, like a missing SQLite file', async () => {
    const { w, db } = await pgWorld();
    for (const argv of [['status'], ['history', 'abc'], ['approve', 'abc', 'plan']]) {
      const r = await w.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain('no Bulig schema yet. Run a job first');
    }
    expect(await queryRows(db.url, "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).toEqual([{ n: 0 }]);
  });

  it('deny finds the job in Postgres too', async () => {
    const { w } = await pgWorld();
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'x');
    const id = jobIdFrom(run.out);
    const denied = await w.run('deny', id, stageFrom(run.out, 'plan'));
    expect(denied.err).toBe('');
    expect((await w.run('status', id)).out).toContain('status   cancelled');
  });

  it('refuses a variable that is not a Postgres URL without repeating it, and leaves no lock behind', async () => {
    const { w } = await pgWorld();
    w.io.env = { BULIG_TEST_DATABASE_URL: 'bulig:S3cretPW@just-text' };
    for (const argv of [['status'], ['run', '--repo', w.repo, '--title', 't']]) {
      const r = await w.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain('must start with postgres:// or postgresql://');
      expect(r.err + r.out).not.toContain('S3cretPW');
    }
    // run resolved the URL before it locked anything, so a second try is not told "another process is using it".
    expect(existsSync(`${w.config.dbPath}.lock`)).toBe(false);
  });

  it('a second kernel on the same database is refused even with a different dbPath, and its lock file is given back; reads still work', async () => {
    const { w, db } = await pgWorld();
    const first = await w.run('run', '--repo', w.repo, '--title', 'First', '--issue', 'x');
    const id = jobIdFrom(first.out);
    // Another kernel (another config, so another dbPath and another lock file) holds the database.
    const other = await PostgresStore.open(db.url);
    try {
      const refused = await w.run('run', '--repo', w.repo, '--title', 'Second', '--issue', 'x');
      expect(refused.code).toBe(2);
      expect(refused.err).toMatch(/Another Bulig kernel is already writing to this database/);
      expect(existsSync(`${w.config.dbPath}.lock`)).toBe(false);
      // status and history only read: they are never refused.
      const status = await w.run('status');
      expect(status.code).toBe(0);
      expect(status.out).toContain(id.slice(0, 8));
      expect((await w.run('history', id.slice(0, 8))).code).toBe(0);
    } finally {
      await other.close();
    }
    const again = await w.run('run', '--repo', w.repo, '--title', 'Third', '--issue', 'x');
    expect(again.code).toBe(0);
  });

  it('says what is wrong when the variable is not set, and does not touch SQLite', async () => {
    const { w } = await pgWorld();
    w.io.env = {};
    for (const argv of [['status'], ['history', 'abc'], ['approve', 'abc', 'plan']]) {
      const r = await w.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain('BULIG_TEST_DATABASE_URL');
      expect(r.err).toContain('not set');
    }
    const run = await w.run('run', '--repo', w.repo, '--title', 't');
    expect(run.code).toBe(2);
    expect(run.err).toContain('BULIG_TEST_DATABASE_URL');
    expect(existsSync(w.config.dbPath)).toBe(false);
  });
});

describe('a one-off command with no worker to take its stages', () => {
  const gatewayOnly = { enabled: ['channel-cli', 'worker-gateway', 'github', 'pipeline-dev'] };

  it('run refuses at once, says why, and leaves no record: no database, no job', async () => {
    const w = world(gatewayOnly);
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    expect(run.code).toBe(2);
    expect(run.err).toContain('the config has no worker for one-off commands');
    expect(run.err).toContain('bulig serve');
    expect(run.out).toBe('');
    expect(existsSync(join(w.root, 'db'))).toBe(false);
  });

  it('approve and resume refuse the same way, before they open the record', async () => {
    const w = world(gatewayOnly);
    const approve = await w.run('approve', 'abc', 'plan', 'stage');
    expect(approve.code).toBe(2);
    expect(approve.err).toContain('no worker for one-off commands');
    const resume = await w.run('resume', 'abc');
    expect(resume.code).toBe(2);
    expect(resume.err).toContain('no worker for one-off commands');
    expect(existsSync(join(w.root, 'db'))).toBe(false);
  });

  it('the default config still runs a job to its first approval', async () => {
    const w = world();
    const run = await w.run('run', '--repo', w.repo, '--title', 'Add multiply function', '--issue', 'Add src/multiply.js');
    expect(run.err).toBe('');
    expect(run.out).toContain('approval needed: plan');
  });
});

describe('the Eyes from the command line (ADR 0015)', () => {
  /** A job whose PR was merged and whose live check failed: the record as the pipeline leaves it with a revert offer open. */
  async function revertOffered(w: ReturnType<typeof world>, mergeSha = 'a'.repeat(40)): Promise<{ id: string; stage: string }> {
    mkdirSync(join(w.root, 'db'), { recursive: true });
    const s = new SqliteStore(w.config.dbPath);
    try {
      const job = await s.createJob({ repo: w.repo, title: 'T' });
      const done = async (name: string, output: unknown = {}) => s.finishStage((await s.startStage(job.id, name)).id, 'passed', output);
      await done('worktree', { cwd: join(w.repo, '.worktrees', 'x'), branch: 'bulig/t' });
      await done('plan', { result: 'p', scope: ['README.md'] });
      for (const n of ['critique', 'approve-plan', 'build', 'sync', 'test', 'docs', 'review']) await done(n, n === 'test' || n === 'review' ? { verdict: 'PASS' } : {});
      await done('pr', { url: 'https://example.test/pull/1', number: 1, headSha: 'h' });
      await done('checks', { count: 1 });
      await done('approve-merge');
      await done('merge', { number: 1, mergeSha, base: 'main' });
      await done('deploy', { deployedSha: mergeSha, via: 'exact' });
      await s.finishStage((await s.startStage(job.id, 'live')).id, 'failed', { kind: 'failing', reason: 'failing' });
      const offer = await s.startStage(job.id, 'approve-revert');
      // The card for this offer went out, as the pipeline notes it: without this the next worker asks again under a new stage.
      await s.setState('pipeline-dev', `asked:${job.id}`, offer.id);
      await s.setJobStatus(job.id, 'awaiting_approval');
      return { id: job.id, stage: offer.id };
    } finally {
      await s.close();
    }
  }

  it('with approvals tap-only, approve revert is refused and the offer stays open', async () => {
    const w = world({ grants: { 'channel-cli': ['channel.send:terminal'], 'pipeline-dev': ['merge.request', 'jobs.write'], 'worker-claude-code': ['claude.run', 'fs.worktree'], github: ['git.push', 'gh.pr'] } });
    const { id, stage } = await revertOffered(w);
    const r = await w.run('approve', id, 'revert', stage);
    expect(r.code).toBe(2);
    expect(r.err).toContain('bulig approve is turned off here: the config does not grant channel-cli "approval.grant"');
    expect((await w.run('status', id)).out).toContain('status   awaiting_approval');
  });

  it('approve revert opens a revert PR for the merge commit, never merges it, and the job ends done', async () => {
    const w = world({
      enabled: ['channel-cli', 'worker-claude-code', 'github', 'live-check', 'pipeline-dev'],
      grants: {
        'channel-cli': ['channel.send:terminal', 'approval.grant'],
        'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'],
        'worker-claude-code': ['claude.run', 'fs.worktree'],
        github: ['git.push', 'gh.pr'],
        'live-check': ['net.http'],
      },
      pluginConfig: {
        'worker-claude-code': { claudeBin: FAKE_CLAUDE },
        github: { ghBin: FAKE_GH, allowNoChecks: true, authorName: 'Bulig Bot', authorEmail: 'bot@example.com' },
        'pipeline-dev': { eyes: { other: { path: '/nowhere', deploy: { source: 'github', environment: 'Production' } } } },
      },
    });
    // The merge GitHub made: one commit on origin/main, as a squash merge leaves it.
    writeFileSync(join(w.repo, 'b.txt'), 'two\n');
    git(w.repo, 'add', '-A');
    git(w.repo, 'commit', '-m', 'Add b (#1)');
    git(w.repo, 'push', 'origin', 'main');
    const mergeSha = git(w.repo, 'rev-parse', 'HEAD');
    writeFileSync(join(w.root, 'gh-state.json'), JSON.stringify({ log: join(w.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] }));
    const { id, stage } = await revertOffered(w, mergeSha);
    const r = await w.run('approve', id, 'revert', stage);
    expect(r.err).toBe('');
    expect(r.out).toContain(`job ${id} is done`);
    const branch = `bulig/revert-1-${id.slice(0, 8)}`;
    expect(git(w.origin, 'rev-parse', `${branch}^`)).toBe(mergeSha);
    expect(git(w.origin, 'diff', '--name-only', `${branch}^`, branch)).toBe('b.txt');
    const calls = readFileSync(join(w.root, 'gh.log'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { args: string[] }).args);
    expect(calls.find((a) => a[0] === 'pr' && a[1] === 'create')).toEqual(expect.arrayContaining(['--head', branch, '--base', 'main']));
    expect(calls.some((a) => a[0] === 'pr' && a[1] === 'merge')).toBe(false);
    expect((await w.run('history', id)).out).toMatch(/^revert\s+1\s+passed/m);
  });

  it('a deny of the revert keeps the change: the job ends done, not cancelled', async () => {
    const w = world();
    const { id, stage } = await revertOffered(w);
    const r = await w.run('deny', id, stage);
    expect(r.err).toBe('');
    expect(r.out).toContain(`job ${id} is done`);
    expect((await w.run('history', id)).out).toMatch(/^approve-revert\s+1\s+failed/m);
  });

  it('refuses at start a config with eyes and no live-check, no grant, or another path for the same alias', async () => {
    const eyes = { site: { path: '~/p', deploy: { source: 'github', environment: 'Production' }, checks: [{ url: 'https://example.test/' }] } };
    const base = world();
    const grants = { ...base.config.grants, 'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'], 'live-check': ['net.http'] };
    const enabled = ['channel-cli', 'worker-claude-code', 'github', 'live-check', 'pipeline-dev'];
    const cases: [Record<string, unknown>, string][] = [
      [{ enabled: enabled.filter((n) => n !== 'live-check'), grants }, '"live-check" is not enabled'],
      [{ enabled, grants: { ...grants, 'live-check': [] } }, 'live-check is not granted "net.http"'],
      [{ enabled, grants: { ...grants, 'pipeline-dev': ['merge.request', 'jobs.write'] } }, 'is not granted "revert.request"'],
      [{ enabled, grants, telegram: { repos: { site: '~/other' } } }, "channel-telegram's repos.site names"],
      [{ enabled, grants, eyes: { site: { ...eyes.site, deploy: { source: 'github', environment: 'P', pollMs: 100 } } } }, 'pollMs must be a whole number from 5000'],
    ];
    for (const [c, msg] of cases) {
      const w = world({
        enabled: c.enabled,
        grants: c.grants,
        pluginConfig: {
          ...base.config.pluginConfig,
          'pipeline-dev': { eyes: c.eyes ?? eyes },
          ...(c.telegram ? { 'channel-telegram': c.telegram } : {}),
        },
      });
      const r = await w.run('run', '--repo', w.repo, '--title', 'T');
      expect(r.code, msg).toBe(2);
      expect(r.err).toContain(msg);
      expect(existsSync(w.config.dbPath)).toBe(false);
    }
  });

  it('starts with eyes when live-check and both grants are in place', async () => {
    const w = world({
      enabled: ['channel-cli', 'worker-claude-code', 'github', 'live-check', 'pipeline-dev'],
      grants: {
        'channel-cli': ['channel.send:terminal', 'approval.grant'],
        'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'],
        'worker-claude-code': ['claude.run', 'fs.worktree'],
        github: ['git.push', 'gh.pr'],
        'live-check': ['net.http'],
      },
      pluginConfig: {
        'worker-claude-code': { claudeBin: FAKE_CLAUDE },
        github: { ghBin: FAKE_GH, allowNoChecks: true },
        'pipeline-dev': { eyes: { other: { path: '/nowhere', deploy: { source: 'github', environment: 'Production' } } } },
      },
    });
    const run = await w.run('run', '--repo', w.repo, '--title', 'T');
    expect(run.err).toBe('');
    expect(run.out).toContain('approval needed: plan');
  });
});
