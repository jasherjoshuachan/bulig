#!/usr/bin/env node
// Spike (docs/spikes/0017-at-mentions.md): which `@` spellings in a `-p` prompt make Claude Code attach a file to the model's context, and
// what stops it. Not product code. No real login and no real API: a fake upstream on 127.0.0.1 records every request body, the login is a
// dummy string, HOME and CLAUDE_CONFIG_DIR are fresh temp folders, other HTTPS calls go to a closed local port, and every target file is a
// scratch file holding a random marker. A marker in a recorded request means the file reached the model.
//
// Each case runs with the worker's own arguments (buildArgs, read-only stage). The prompt goes in as written, past buildArgs' own
// neutralizing, unless the case is marked `asBuilt`, which keeps what buildArgs passes.
//
//   node --experimental-transform-types scripts/spikes/at-mentions/probe.mjs <claude binary> [case ...]
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPrompt } from '../../../plugins/pipeline-dev/src/prompts.ts';
import { buildArgs } from '../../../plugins/worker-claude-code/src/index.ts';
import { fenceData } from '../../../packages/text/src/index.ts';

const [bin, ...only] = process.argv.slice(2);
if (!bin) throw new Error('usage: probe.mjs <claude binary> [case ...]');

/** One of each spelling that attaches, for the after-the-fix cases. */
const every = (p) => [`@${p.abs}`, `see @${p.abs}`, `\u00a0@${p.abs}`, '@./rel.txt', '@rel.txt', '@~/tilde.txt', `@"${p.spaced}"`, `@${p.abs}#L1-2`, `@${p.dir}/`, '```', `@${p.abs}`, '```'].join('\n');

// Each case: (paths) => prompt, or { prompt, env, args, stdin, asBuilt }.
const CASES = {
  'start of prompt, absolute': (p) => `@${p.abs} say OK`,
  'after space, absolute': (p) => `Say OK. See @${p.abs} for details.`,
  'start of a later line': (p) => `Say OK.\n@${p.abs}\n`,
  'after tab': (p) => `Say OK.\t@${p.abs}`,
  'after NBSP': (p) => `Say OK.\u00a0@${p.abs}`,
  'after em space U+2003': (p) => `Say OK.\u2003@${p.abs}`,
  'after ideographic space U+3000': (p) => `Say OK.\u3000@${p.abs}`,
  'after (': (p) => `Say OK (@${p.abs})`,
  'after [': (p) => `Say OK [@${p.abs}]`,
  'after <': (p) => `Say OK <@${p.abs}>`,
  'after "': (p) => `Say OK "@${p.abs}"`,
  "after '": (p) => `Say OK '@${p.abs}'`,
  'after :': (p) => `Say OK:@${p.abs}`,
  'after ,': (p) => `Say OK,@${p.abs}`,
  'after =': (p) => `Say OK x=@${p.abs}`,
  'after -': (p) => `Say OK -@${p.abs}`,
  'after *': (p) => `Say OK *@${p.abs}`,
  'quote line "> @path"': (p) => `Say OK\n> @${p.abs}`,
  'after /': () => 'Say OK dir/@rel.txt',
  'after a letter (email shape)': (p) => `Say OK a@${p.abs}`,
  'email shape, relative': () => 'Say OK name@rel.txt',
  'after a backslash': (p) => `Say OK \\@${p.abs}`,
  'double @@': (p) => `Say OK @@${p.abs}`,
  'inside inline backticks': (p) => `Say OK \`@${p.abs}\``,
  'inside a code fence': (p) => `Say OK\n\n\`\`\`\n@${p.abs}\n\`\`\`\n`,
  'inside a fenceData block, as built on main': (p) => `Say OK\n\n${fenceData('task details', `notes\nsee @${p.abs}`).replaceAll('\uff20', '@')}`,
  'relative @./x': () => 'Say OK @./rel.txt',
  'relative @x': () => 'Say OK @rel.txt',
  'home @~/x': () => 'Say OK @~/tilde.txt',
  'a path the sandbox denies, @~/.netrc': () => 'Say OK. See @~/.netrc',
  'quoted @"path with space"': (p) => `Say OK @"${p.spaced}"`,
  'line range @path#L1-2': (p) => `Say OK @${p.abs}#L1-2`,
  'trailing period': (p) => `Say OK see @${p.abs}.`,
  'a folder @dir/': (p) => `Say OK @${p.dir}/`,
  'space after @': (p) => `Say OK @ ${p.abs}`,
  'full-width U+FF20': (p) => `Say OK \uff20${p.abs}`,
  'full-width U+FF20, home': () => 'Say OK \uff20~/tilde.txt',
  'small U+FE6B': (p) => `Say OK \ufe6b${p.abs}`,
  'zero-width space after @': (p) => `Say OK @\u200b${p.abs}`,
  'word joiner after @': (p) => `Say OK @\u2060${p.abs}`,
  'env CLAUDE_CODE_DISABLE_FILE_MENTIONS=1': (p) => ({ prompt: `Say OK. See @${p.abs}`, env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' } }),
  'env CLAUDE_CODE_DISABLE_ATTACHMENTS=1': (p) => ({ prompt: `Say OK. See @${p.abs}`, env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' } }),
  'switches --setting-sources "" --strict-mcp-config': (p) => ({ prompt: `Say OK. See @${p.abs}`, args: ['--setting-sources', '', '--strict-mcp-config'] }),
  'prompt on stdin (text)': (p) => ({ stdin: `Say OK. See @${p.abs}\n` }),
  'prompt on stdin (stream-json)': (p) => ({
    stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `Say OK. See @${p.abs}` }] } })}\n`,
    args: ['--input-format', 'stream-json'],
  }),
  'after the fix: every spelling, as buildArgs passes it': (p) => ({ prompt: every(p), asBuilt: true }),
  'after the fix: renderPrompt, every spelling in every slot, as buildArgs passes it': (p) => ({
    prompt: renderPrompt('build', { title: 'Fix @~/tilde.txt', issue: every(p), plan: every(p), critique: every(p), feedback: every(p), scope: `- @rel.txt\n- @${p.abs}` }),
    asBuilt: true,
  }),
};

/** A minimal Messages API stream that says OK. */
function reply(model) {
  const ev = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
  return (
    ev('message_start', { type: 'message_start', message: { id: 'msg_spike', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }) +
    ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }) +
    ev('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }) +
    ev('message_stop', { type: 'message_stop' })
  );
}

async function probe(name, make) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bulig-at-')));
  const mark = `MARK_${Math.random().toString(36).slice(2, 10)}`;
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'config');
  const p = { abs: join(root, 'files', 'secret.txt'), spaced: join(root, 'files', 'dir with space', 'q.txt'), dir: join(root, 'files', 'adir') };
  for (const d of [repo, home, config, join(root, 'files', 'dir with space'), p.dir, join(repo, 'dir')]) mkdirSync(d, { recursive: true });
  writeFileSync(p.abs, `${mark}\nline two\n`);
  writeFileSync(p.spaced, `${mark}\n`);
  writeFileSync(join(p.dir, `${mark}.txt`), 'x\n');
  writeFileSync(join(repo, 'rel.txt'), `${mark}\n`);
  writeFileSync(join(repo, 'dir', 'rel.txt'), `${mark}\n`);
  writeFileSync(join(home, 'tilde.txt'), `${mark}\n`);
  // A scratch file at a path the worker's sandbox settings deny (DENY_READ), in the fake home.
  writeFileSync(join(home, '.netrc'), `machine example.invalid login spike password ${mark}\n`);
  execFileSync('git', ['init', '-q', repo]);
  const made = make(p);
  const spec = typeof made === 'string' ? { prompt: made } : made;
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (x) => chunks.push(x));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try { body = JSON.parse(raw); } catch { body = undefined; }
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages') || req.url.includes('count_tokens') || !body) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"type":"error","error":{"type":"not_found_error","message":"spike"}}');
      }
      bodies.push(raw);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(reply(body.model));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let argv = buildArgs({ stage: 'spike', prompt: spec.prompt ?? '', model: 'haiku', mode: 'readonly', cwd: repo });
  if (!spec.asBuilt) argv[1] = spec.prompt ?? '';
  if (spec.stdin !== undefined) argv = ['-p', ...argv.slice(2)];
  argv = [...argv, ...(spec.args ?? [])];
  const child = spawn(bin, argv, {
    cwd: repo,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, TMPDIR: root,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_OAUTH_TOKEN: 'dummy-not-a-login',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
      ...(spec.env ?? {}),
    },
  });
  child.stdin.end(spec.stdin ?? '');
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
  const code = await new Promise((r) => child.on('close', r));
  clearTimeout(timer);
  server.close();
  rmSync(root, { recursive: true, force: true });
  return { name, code, requests: bodies.length, attached: bodies.join('\n').includes(mark), ...(bodies.length === 0 && { error: out.slice(0, 300) }) };
}

console.log(execFileSync(bin, ['--version'], { env: { PATH: process.env.PATH, HOME: tmpdir() } }).toString().trim());
const names = Object.keys(CASES).filter((n) => !only.length || only.includes(n));
const results = new Array(names.length);
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < names.length) {
    const i = next++;
    results[i] = await probe(names[i], CASES[names[i]]);
  }
}));
for (const r of results) console.log(JSON.stringify(r));
