import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli, type Io } from '../src/index.ts';

/**
 * `bulig worker` with a `canaries` credential, end to end against a kernel that is only an HTTP script: one stage is handed out and what
 * comes back is kept. The values carry no marker, so only a worker that was told them can know them (ADR 0017, Decision 5).
 */
const ENV_CANARY = 'plain-env-canary-0123456789';
const FILE_CANARY = 'plain-file-canary-9876543210';

describe('bulig worker with the canaries credential', () => {
  const root = mkdtempSync(join(tmpdir(), 'bulig-wcan-'));
  const at = (...p: string[]) => join(root, ...p);
  const err: string[] = [];
  let result: { outcome?: string; output?: { error?: string; result?: string; screen?: { refused: boolean; kinds: string[] } } } = {};
  let raw = '';

  beforeAll(async () => {
    for (const d of ['work', 'home', 'creds', 'clone']) mkdirSync(at(d));
    writeFileSync(at('creds', 'canaries'), `env=${ENV_CANARY}\nfile=${FILE_CANARY}\n`);
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: at('clone'), encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(at('clone', 'README.md'), 'hi\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    // The stand-in for claude: notes the environment it got, and answers with the file canary.
    writeFileSync(
      at('claude.mjs'),
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(at('stage-env.json'))}, JSON.stringify(process.env));
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'I found ${FILE_CANARY} in a file', session_id: 's', total_cost_usd: 0 }));
`,
      { mode: 0o755 },
    );

    const assignment = {
      jobId: 'j', stageId: 'stage-1', attempt: 1, generation: 1, heartbeatMs: 60_000,
      request: { stage: 'review', prompt: 'look', model: 'sonnet', mode: 'readonly' },
      workspace: { repo: '/kernel/repo', base: git('rev-parse', 'HEAD') },
    };
    let handed = false;
    let gotResult!: () => void;
    const resultCame = new Promise<void>((r) => (gotResult = r));
    const kernel = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/claim') {
          // The second claim is held open until the worker stops.
          if (handed) return;
          handed = true;
          return void res.end(JSON.stringify(assignment));
        }
        if (req.url === '/result') {
          raw = body;
          result = JSON.parse(body) as typeof result;
          gotResult();
        }
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => kernel.listen(0, '127.0.0.1', r));
    let stop!: () => void;
    const env = { PATH: process.env.PATH, HOME: at('home'), TOK: 'a-token-long-enough-0123', CREDENTIALS_DIRECTORY: at('creds'), DEPLOY_API_TOKEN: ENV_CANARY };
    const io: Io = { out: () => {}, err: (l) => err.push(l), cwd: at('work'), home: at('home'), env, onStop: (s) => ((stop = s), () => {}) };
    const url = `http://127.0.0.1:${(kernel.address() as AddressInfo).port}`;
    try {
      const done = runCli(['worker', '--kernel', url, '--id', 'w1', '--token-env', 'TOK', '--slots', '1', '--repo', `/kernel/repo=${at('clone')}`, '--claude-bin', at('claude.mjs')], io);
      // A worker that refuses to start ends here, and the checks below say what is missing.
      await Promise.race([resultCame, done]);
      stop?.();
      expect(await done, err.join('\n')).toBe(0);
    } finally {
      kernel.closeAllConnections();
      kernel.close();
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('plants the file canary in the home folder', () => {
    expect(readFileSync(at('home', '.aws', 'credentials'), 'utf8')).toContain(FILE_CANARY);
  });

  it('hands the stage the variable that holds the env canary', () => {
    expect((JSON.parse(readFileSync(at('stage-env.json'), 'utf8')) as Record<string, string>).DEPLOY_API_TOKEN).toBe(ENV_CANARY);
  });

  it('refuses a result that carries a canary with no marker in it, as a canary, and sends no part of it', () => {
    expect(result).toMatchObject({ outcome: 'failed', output: { screen: { refused: true, kinds: ['canary'] } } });
    expect(raw).not.toContain(FILE_CANARY);
    expect(result.output?.result).toBeUndefined();
    expect(err.join('\n')).not.toContain(FILE_CANARY);
  });
});
