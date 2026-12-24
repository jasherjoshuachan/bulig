#!/usr/bin/env node
// ADR 0017 step 6 spike: a per-run credential proxy for Claude Code, plus a CONNECT logger.
// Not product code. Logs method, path, header NAMES and status codes, never header values except a short list of
// non-secret protocol headers (anthropic-beta, anthropic-version, user-agent, x-app, content-type).
//
//   node proxy.mjs --log <file> --mode fake|swap [--keychain <service>] [--run-token-file <file>]
//
// Prints one JSON line on stdout: {"base": "http://127.0.0.1:<port>", "connect": "http://127.0.0.1:<port>"}.
// mode fake: answers /v1/messages itself with a minimal valid reply (streaming or not). No network.
// mode swap: checks the run token, swaps it for the real login and forwards to the model API over HTTPS.
//            The real login is read by this process from the macOS Keychain item named by --keychain, never printed.
// SIGUSR2 revokes the run token: every later request gets 401, and nothing is forwarded.
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const LOG = arg('log');
const MODE = arg('mode', 'fake');
const UPSTREAM = 'api.anthropic.com';
const SAFE_VALUES = new Set(['anthropic-beta', 'anthropic-version', 'user-agent', 'x-app', 'content-type', 'anthropic-dangerous-direct-browser-access', 'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-runtime']);
const AUTH_NAMES = new Set(['authorization', 'x-api-key']);

const runToken = arg('run-token-file') ? readFileSync(arg('run-token-file'), 'utf8').trim() : null;
let revoked = false;
let accepted = 0;
let forwarded = 0;
process.on('SIGUSR2', () => { revoked = true; log({ ev: 'revoked' }); });

let realLogin = null;
if (MODE === 'swap') {
  try {
    realLogin = execFileSync('security', ['find-generic-password', '-s', arg('keychain'), '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { console.error('could not read the login from the Keychain'); process.exit(2); }
  if (!realLogin) { console.error('empty login'); process.exit(2); }
}

function log(o) { appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n'); }

/** Header names, plus values only for the safe list, plus what kind of credential each auth header carried. */
function describe(headers) {
  const names = Object.keys(headers).sort();
  const safe = {};
  for (const n of names) if (SAFE_VALUES.has(n)) safe[n] = headers[n];
  const auth = {};
  for (const n of names) if (AUTH_NAMES.has(n)) {
    const v = String(headers[n]);
    const bare = v.replace(/^Bearer\s+/i, '');
    auth[n] = { scheme: /^Bearer\s/i.test(v) ? 'Bearer' : 'raw', isRunToken: runToken ? bare === runToken : null, len: bare.length };
  }
  return { names, safe, auth };
}

function credentialOf(headers) {
  if (headers['x-api-key']) return { header: 'x-api-key', value: String(headers['x-api-key']) };
  if (headers.authorization) return { header: 'authorization', value: String(headers.authorization).replace(/^Bearer\s+/i, '') };
  return null;
}

const sse = (model) => {
  const id = 'msg_spike' + randomBytes(6).toString('hex');
  const ev = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
  return ev('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
    + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'PROXY-OK' } })
    + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
    + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
    + ev('message_stop', { type: 'message_stop' });
};
const json = (model) => ({ id: 'msg_spike' + randomBytes(6).toString('hex'), type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'PROXY-OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 } });

const base = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    let parsed = null;
    try { parsed = body.length ? JSON.parse(body.toString('utf8')) : null; } catch {}
    const d = describe(req.headers);
    const entry = { ev: 'base', method: req.method, path: req.url, ...d, model: parsed?.model, stream: parsed?.stream, maxTokens: parsed?.max_tokens, systemStart: typeof parsed?.system === 'string' ? parsed.system.slice(0, 60) : Array.isArray(parsed?.system) ? String(parsed.system[0]?.text ?? '').slice(0, 60) : undefined };

    // The run token check comes first, in both modes.
    const cred = credentialOf(req.headers);
    // SPIKE_REVOKE_AFTER=n: the run "ends" after n accepted requests (as the worker would on stage end), so later ones are refused.
    if (process.env.SPIKE_REVOKE_AFTER && accepted >= Number(process.env.SPIKE_REVOKE_AFTER) && !revoked) { revoked = true; log({ ev: 'revoked', after: accepted }); }
    if (runToken && (!cred || cred.value !== runToken || revoked)) {
      log({ ...entry, status: 401, why: !cred ? 'no credential' : revoked ? 'revoked' : 'not the run token' });
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'run token refused' } }));
    }

    accepted++;
    if (MODE === 'fake') {
      // SPIKE_TOOL_CMD: answer the main loop's first turn with one Bash call, then log what came back (the command must print
      // nothing secret; the spike's commands print variable names and counts only) and whether the run token is in the request.
      const cmd = process.env.SPIKE_TOOL_CMD;
      const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const results = msgs.flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === 'tool_result') : []);
      if (cmd && parsed?.tools?.length && results.length) {
        entry.toolResult = results.map((r) => (Array.isArray(r.content) ? r.content.map((c) => c.text).join('') : String(r.content)).slice(0, 2000));
      }
      entry.bodyHasRunToken = runToken ? body.toString('utf8').includes(runToken) : null;
      if (cmd && parsed?.tools?.some((t) => t.name === 'Bash') && !results.length && parsed?.stream) {
        const id = 'toolu_spike' + randomBytes(6).toString('hex');
        const ev = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(ev('message_start', { type: 'message_start', message: { id: 'msg_spike1', type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
          + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Bash', input: {} } })
          + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: cmd, description: 'spike' }) } })
          + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
          + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } })
          + ev('message_stop', { type: 'message_stop' }));
        return log({ ...entry, status: 200, answered: 'tool_use Bash' });
      }
      if (req.method === 'POST' && req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
        if (parsed?.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(parsed?.model ?? 'x')); }
        else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(json(parsed?.model ?? 'x'))); }
        return log({ ...entry, status: 200 });
      }
      log({ ...entry, status: 404 });
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'spike' } }));
    }

    // A hard cap on real calls for the spike (SPIKE_MAX_FORWARD, default 1 per run).
    if (forwarded >= Number(process.env.SPIKE_MAX_FORWARD ?? 1)) {
      log({ ...entry, status: 429, why: 'spike cap on real calls' });
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600', 'x-should-retry': 'false' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'spike cap' } }));
    }
    forwarded++;
    // swap: forward with the real login in place of the run token, on the same header the CLI used.
    const headers = { ...req.headers, host: UPSTREAM };
    delete headers['content-length'];
    delete headers.connection;
    if (cred.header === 'x-api-key') headers['x-api-key'] = realLogin; else headers.authorization = `Bearer ${realLogin}`;
    if (process.env.SPIKE_ADD_OAUTH_BETA && !String(headers['anthropic-beta'] ?? '').includes('oauth-')) {
      headers['anthropic-beta'] = [headers['anthropic-beta'], process.env.SPIKE_ADD_OAUTH_BETA].filter(Boolean).join(',');
      entry.addedBeta = process.env.SPIKE_ADD_OAUTH_BETA;
    }
    headers['content-length'] = String(body.length);
    const up = https.request({ host: UPSTREAM, port: 443, method: req.method, path: req.url, headers }, (ur) => {
      log({ ...entry, status: ur.statusCode, upstreamHeaderNames: Object.keys(ur.headers).sort() });
      const h = { ...ur.headers }; delete h['content-length'];
      res.writeHead(ur.statusCode, h);
      ur.pipe(res);
    });
    up.on('error', (e) => { log({ ...entry, status: 502, err: e.code }); res.writeHead(502); res.end(); });
    up.end(body);
  });
});

// CONNECT logger: anything that skips the base URL and honours HTTPS_PROXY shows up here. Never tunnelled to the internet.
// With --certs <dir> (gen-certs.sh) it answers the TLS itself, so the path and header names of the call are logged too, and
// every such call gets 403. Without it the CONNECT is refused and only the target host is logged.
const connect = http.createServer((req, res) => { log({ ev: 'proxy-http', method: req.method, url: req.url, names: Object.keys(req.headers).sort() }); res.writeHead(403); res.end(); });
const certs = arg('certs');
const mitm = certs ? https.createServer({ key: readFileSync(`${certs}/leaf.key`), cert: readFileSync(`${certs}/leaf.pem`) }, (req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let parsed = null; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    log({ ev: 'bypass', host: req.headers.host, method: req.method, path: req.url, ...describe(req.headers), model: parsed?.model, status: 403 });
    res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":"spike"}');
  });
}) : null;
mitm?.on('tlsClientError', (e) => log({ ev: 'bypass-tls-error', err: e.code ?? e.message }));
connect.on('connect', (req, sock) => {
  log({ ev: 'proxy-connect', target: req.url });
  if (!mitm) return sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  mitm.emit('connection', sock);
});

base.listen(0, '127.0.0.1', () => connect.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ base: `http://127.0.0.1:${base.address().port}`, connect: `http://127.0.0.1:${connect.address().port}`, pid: process.pid }));
}));
