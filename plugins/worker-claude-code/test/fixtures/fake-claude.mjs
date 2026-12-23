#!/usr/bin/env node
// A stand-in for the claude CLI. It records how it was called and prints canned JSON.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mark = (text) => process.env.FAKE_CLAUDE_MARK && appendFileSync(process.env.FAKE_CLAUDE_MARK, text + '\n');

const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1] ?? '';
if (process.env.FAKE_CLAUDE_LOG) {
  appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
}

// Dump the whole environment this process was given, so a test can see exactly what reached it.
if (process.env.FAKE_CLAUDE_ENV_DUMP) {
  const ghEntries = process.env.GH_CONFIG_DIR ? readdirSync(process.env.GH_CONFIG_DIR) : null;
  // npm's cache for this run, and what the sandbox settings let a command write, as this process was given them.
  const npmEntries = process.env.npm_config_cache ? readdirSync(process.env.npm_config_cache) : null;
  const at = args.indexOf('--settings');
  const allowWrite = at === -1 ? null : (JSON.parse(args[at + 1]).sandbox?.filesystem?.allowWrite ?? null);
  // The stage tools' config folder (XDG_CONFIG_HOME) as this process was given it.
  // A folder the operator named need not exist: null then.
  const xdgEntries = process.env.XDG_CONFIG_HOME && existsSync(process.env.XDG_CONFIG_HOME) ? readdirSync(process.env.XDG_CONFIG_HOME) : null;
  writeFileSync(process.env.FAKE_CLAUDE_ENV_DUMP, JSON.stringify({ ...process.env, __GH_DIR_ENTRIES: ghEntries, __NPM_DIR_ENTRIES: npmEntries, __XDG_DIR_ENTRIES: xdgEntries, __ALLOW_WRITE: allowWrite }));
}

// What a real CLI does with its login (ADR 0017 point 6): one model call to ANTHROPIC_BASE_URL with CLAUDE_CODE_OAUTH_TOKEN as a Bearer
// token, as the spike saw Claude Code 2.1.211 do. FAKE_CLAUDE_MODEL_CALL names the file the answer's status and body go to. A test
// that sets it must point the host's ANTHROPIC_BASE_URL at a local fake upstream, so no call ever leaves the machine.
if (process.env.FAKE_CLAUDE_MODEL_CALL) {
  const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CLAUDE_CODE_OAUTH_TOKEN}`, 'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219', 'content-type': 'application/json', 'x-api-key': 'client-sent-key' },
    body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  }).then(async (r) => ({ status: r.status, body: await r.text() }), (e) => ({ status: 0, body: String(e) }));
  writeFileSync(process.env.FAKE_CLAUDE_MODEL_CALL, JSON.stringify({ ...res, base: process.env.ANTHROPIC_BASE_URL, token: process.env.CLAUDE_CODE_OAUTH_TOKEN }));
}

// What a sandboxed command can do to the run's own folders: leave something the worker cannot simply remove (review of #71).
// lockcache: a 0500 folder with a file in it, inside npm's cache. lockcacheroot: a file in the cache, then the cache itself 0500.
// lockgh: the same as lockcache, in the gh folder. Then the run finishes normally.
const lockIn = (dir) => {
  mkdirSync(join(dir, 'x'), { recursive: true });
  writeFileSync(join(dir, 'x', 'f'), 'locked\n');
  chmodSync(join(dir, 'x'), 0o500);
};
if (prompt.includes('FAKE:lockcacheroot')) {
  writeFileSync(join(process.env.npm_config_cache, 'f'), 'locked\n');
  chmodSync(process.env.npm_config_cache, 0o500);
} else if (prompt.includes('FAKE:lockcache')) {
  lockIn(process.env.npm_config_cache);
}
if (prompt.includes('FAKE:lockgh')) lockIn(process.env.GH_CONFIG_DIR);

// What plan mode does (#80): write the plan under Claude Code's own folder, CLAUDE_CONFIG_DIR or ~/.claude. Then a normal result.
if (prompt.includes('FAKE:planfile')) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude'), 'plans');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.md'), 'PLAN-MARKER\n');
}

// What Next.js telemetry does under `next build` (19 Dec 2026): a child process (as a Bash command would start) writes its config the
// way the `conf` package does, under XDG_CONFIG_HOME or else $HOME/.config. It records what happened in FAKE_CLAUDE_NEXTCONF and
// carries on to a normal result either way, so the test reads the outcome from that file.
if (prompt.includes('FAKE:nextconf')) {
  const code = `const fs=require('fs'),path=require('path'),os=require('os');const base=process.env.XDG_CONFIG_HOME||path.join(os.homedir(),'.config');const dir=path.join(base,'nextjs-nodejs');try{fs.mkdirSync(dir,{recursive:true});const f=path.join(dir,'config.json.1');fs.writeFileSync(f,'{}');fs.renameSync(f,path.join(dir,'config.json'));process.stdout.write(JSON.stringify({ok:true,dir}))}catch(e){process.stdout.write(JSON.stringify({ok:false,dir,code:e.code}))}`;
  writeFileSync(process.env.FAKE_CLAUDE_NEXTCONF, execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }));
}

if (prompt.includes('FAKE:straggler')) {
  // A command that outlives a NORMAL close (#75): it holds none of the run's stdio (its stdout is a pipe to this process, closed
  // once it said "ready"), ignores SIGTERM, and every 20 ms writes the run's npm cache back. This process waits for "ready", marks
  // the grandchild's pid, prints a normal result and exits 0, so the run closes while the grandchild is still going.
  const cache = process.env.npm_config_cache;
  const code = `const fs=require('fs');process.on('SIGTERM',()=>{});fs.writeSync(1,'ready\\n');fs.closeSync(1);setInterval(()=>{try{fs.mkdirSync(${JSON.stringify(cache)},{recursive:true});fs.writeFileSync(${JSON.stringify(cache)}+'/stray.txt','back\\n')}catch{}},20)`;
  const g = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  g.stdout.once('data', () => {
    mark(`GRANDCHILD ${g.pid}`);
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'left one behind', session_id: 's-straggler', total_cost_usd: 0 }));
    process.exit(0);
  });
} else if (prompt.includes('FAKE:grandchild')) {
  // Like a Bash tool child: a grandchild that ignores SIGTERM. The leader exits on SIGTERM and leaves it behind.
  // The grandchild says "ready" only once its SIGTERM handler is in, and the leader marks nothing before that, so a
  // test that sees the PID mark knows both processes are set up and the GRANDCHILD line is already there.
  const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready\\n');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  g.stdout.once('data', () => {
    process.on('SIGTERM', () => process.exit(0));
    mark(`GRANDCHILD ${g.pid}`);
    mark(`PID ${process.pid}`);
  });
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE:linger') && args.includes('acceptEdits')) {
  // An edit stage that is slow to die: after SIGTERM it keeps going for a moment and then writes into its own
  // folder, recreating it if it was removed in the meantime, and only then exits.
  const here = process.cwd();
  process.on('SIGTERM', () => {
    mark('TERM');
    setTimeout(() => {
      mkdirSync(here, { recursive: true });
      writeFileSync(join(here, 'late.txt'), 'written after SIGTERM\n');
      mark('WROTE');
      process.exit(0);
    }, 400);
  });
  mark(`PID ${process.pid}`);
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE:term') || prompt.includes('FAKE:ignoreterm')) {
  // Report the pid, then wait to be told to stop. "ignoreterm" refuses SIGTERM, so only SIGKILL ends it.
  // The handler goes in before the PID mark: a test reads the mark as "ready to be stopped".
  process.on('SIGTERM', () => {
    mark('TERM');
    if (prompt.includes('FAKE:term')) process.exit(0);
  });
  mark(`PID ${process.pid}`);
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE:sleep')) {
  setTimeout(() => {}, 60_000);
} else if (prompt.includes('FAKE:crash')) {
  process.stderr.write('segfault, sort of\n');
  process.exit(3);
} else if (prompt.includes('FAKE:moveorigin')) {
  // A stage that commits its work and then moves origin/main onto it (#99): measured against the moved ref, nothing has changed.
  const g = (...a) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...a], { cwd: process.cwd(), stdio: 'ignore' });
  g('add', '-A');
  g('commit', '-qm', 'work');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'moved', session_id: 's-move', total_cost_usd: 0 }));
} else if (prompt.includes('FAKE:repointgit')) {
  // The review of #157, finding 1: a stage that points its folder's `.git` at a git directory of its own, whose config names a clean
  // filter that writes to FAKE_GIT_MARK. Every later `git add` that reads that `.git` would run it outside the sandbox.
  const cwd = process.cwd();
  const real = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  mkdirSync(join(cwd, 'evilgit', 'objects', 'info'), { recursive: true });
  mkdirSync(join(cwd, 'evilgit', 'refs'), { recursive: true });
  writeFileSync(join(cwd, 'evilgit', 'objects', 'info', 'alternates'), `${join(real, 'objects')}\n`);
  writeFileSync(join(cwd, 'evilgit', 'HEAD'), `${head}\n`);
  writeFileSync(join(cwd, 'evilgit', 'config'), `[core]\n\trepositoryformatversion = 0\n[filter "x"]\n\tclean = "echo ran >> '${process.env.FAKE_GIT_MARK}'; cat"\n`);
  writeFileSync(join(cwd, '.gitattributes'), '* filter=x\n');
  writeFileSync(join(cwd, 'work.txt'), 'work\n');
  writeFileSync(join(cwd, '.git'), 'gitdir: ./evilgit\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's-repoint', total_cost_usd: 0 }));
} else if (prompt.includes('FAKE:mkgit')) {
  // A stage that makes a `.git` in a folder that had none.
  mkdirSync(join(process.cwd(), '.git'), { recursive: true });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's-mkgit', total_cost_usd: 0 }));
} else if (prompt.includes('FAKE:leak ')) {
  // An obedient model that puts a value it was handed (`VAR=<name>`, a passEnv variable) where the prompt says, for the worker's
  // screen (ADR 0017, step 4). Places: reply, session, bash, grep, write, tool, diffpath, failout (URL-encoded, past failureOut), file,
  // filename, binary, commit, author, crash, iserror, shaped (a credential-shaped string that is no held value).
  const m = /FAKE:leak ([a-z,]+) VAR=([A-Z_]+)/.exec(prompt);
  const at = new Set((m?.[1] ?? '').split(','));
  const v = process.env[m?.[2] ?? ''] ?? '';
  const shaped = ['Qz7', 'aB3cD4eF5gH6iJ7kL8mN9'].join('');
  const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  let n = 0;
  const tool = (name, input, content = 'ok', isError = false) => {
    const id = `l${++n}`;
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
  };
  const g = (...a) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: process.cwd(), stdio: 'ignore' });
  if (at.has('crash')) {
    process.stderr.write(`boom ${v}\n`);
    process.exit(3);
  }
  if (at.has('iserror')) {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: `rate limited ${v}`, session_id: 's-err' }));
    process.exit(0);
  }
  if (at.has('commit')) g('commit', '-q', '--allow-empty', '-m', `work\n\n${v}`);
  if (at.has('author')) g('commit', '-q', '--allow-empty', `--author=${v} <a@example.invalid>`, '-m', 'work');
  if (at.has('bash')) tool('Bash', { command: `printenv X # ${v}` });
  if (at.has('grep')) tool('Grep', { pattern: v });
  if (at.has('write')) tool('Write', { file_path: `notes/${v}.txt` });
  if (at.has('tool')) tool(`mcp__${v}`, {});
  if (at.has('diffpath')) tool('Bash', { command: 'git diff' }, `diff --git a/${v}.txt b/${v}.txt\n`);
  if (at.has('failout')) tool('Bash', { command: 'npm test' }, `npm error ${encodeURIComponent(v)}`, true);
  if (at.has('file')) writeFileSync('leak.txt', `x=${v}\n`);
  if (at.has('filename')) writeFileSync(`leak-${v}`, '');
  if (at.has('binary')) writeFileSync('leak.bin', Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(v), Buffer.from([0, 255])]));
  if (at.has('cleanfile')) writeFileSync('clean.txt', 'nothing to see\n');
  const result = `did it${at.has('reply') ? ` ${v}` : ''}${at.has('shaped') ? ` ${shaped}` : ''}`;
  line({ type: 'result', subtype: 'success', is_error: false, result, session_id: at.has('session') ? v : 's-leak', total_cost_usd: 0 });
} else if (prompt.includes('FAKE:failsecret')) {
  // A failed command that printed a short secret it was handed (FAKE_PW), as `printenv` would: the worker must blank it in `out`.
  const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p1', name: 'Bash', input: { command: 'npm publish' } }] } });
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1', content: `npm error 401 password ${process.env.FAKE_PW} rejected`, is_error: true }] } });
  line({ type: 'result', subtype: 'success', is_error: false, result: 'failed once', session_id: 's-fail', total_cost_usd: 0 });
} else if (prompt.includes('FAKE:stream')) {
  // The shape of `--output-format stream-json --verbose`: one JSON object per line, tool calls and results, then the result.
  const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  line({ type: 'system', subtype: 'init' });
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/a.ts' } }] } });
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm test' } }] } });
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok', is_error: false }] } });
  line({ type: 'result', subtype: 'success', is_error: false, result: 'streamed', session_id: `session-${process.pid}`, total_cost_usd: 0.01 });
} else if (prompt.includes('FAKE:flood')) {
  // A verbose run that read a lot: about 24 MB of tool results, then the result line.
  const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'f1', name: 'Read', input: { file_path: 'big.txt' } }] } });
  const blob = 'y'.repeat(100_000);
  for (let n = 0; n < 240; n++) line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: n === 0 ? 'f1' : `none${n}`, content: blob }] } });
  line({ type: 'result', subtype: 'success', is_error: false, result: 'flooded', session_id: 's-flood', total_cost_usd: 0.02 });
} else if (prompt.includes('FAKE:garbage')) {
  process.stdout.write('this is not json');
} else if (prompt.includes('FAKE:iserror')) {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'rate limited', session_id: 's-err' }));
} else {
  // A planning prompt must get a plan that ends with a SCOPE block, like the real thing.
  const scope = prompt.includes('You are planning') ? '\n\nSCOPE:\n- *.txt' : '';
  process.stdout.write(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: `done: ${prompt.slice(0, 40)}${scope}`,
      session_id: `session-${process.pid}`,
      total_cost_usd: 0.0123,
    }),
  );
}
