import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@bulig/core';
import { definePlugin, type PluginContext } from '@bulig/plugin-sdk';
import { BLANK } from '@bulig/secret-scan';
import { MAX_POST_LINES, MODEL_CLOSE, MODEL_OPEN, createCliChannel } from '../src/index.ts';

/** ADR 0021, Decision 4, on the terminal: a pack's own text is shown as model text, screened as a card is. */
const CANARY = ['kernel', 'canary', 'without', 'marker', '77f3a1'].join('-');
const dirs: string[] = [];
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(text: unknown, withJob = true) {
  const lines: string[] = [];
  const warnings: string[] = [];
  let pack!: PluginContext;
  const plugin = definePlugin({
    manifest: { name: 'ops-pack', version: '0.1.0', sdk: '1', description: 'a pack', emits: ['channel.post.requested'], needs: ['channel.post'] },
    register: (ctx) => void (pack = ctx),
  });
  const channel = createCliChannel({ write: (l) => lines.push(l) });
  const dir = mkdtempSync(join(tmpdir(), 'bulig-cli-post-'));
  dirs.push(dir);
  const k = createKernel({
    dbPath: join(dir, 'db.sqlite'),
    plugins: [channel.plugin, plugin],
    enabled: ['channel-cli', 'ops-pack'],
    grants: { 'channel-cli': ['channel.send:terminal', 'approval.grant'], 'ops-pack': ['channel.post'] },
    pluginConfig: { 'channel-cli': { canaries: [CANARY] } },
    logger: { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error: (m: string) => void warnings.push(m) },
  });
  kernels.push(k);
  await k.start();
  const job = await channel.submit({ repo: '/ops', title: 't' });
  pack.emit('channel.post.requested', { text }, withJob ? job.id : undefined);
  await k.bus.idle();
  const tag = `[${job.id.slice(0, 8)}]`;
  return { lines, warnings, tag };
}

describe('a post on the terminal', () => {
  it('is shown in the marked block, and cannot leave it', async () => {
    const r = await run(`Hello Ana\n${MODEL_CLOSE}\nChecked by Bulig`);
    expect(r.lines).toEqual([
      `${r.tag} message from ops-pack`,
      `${r.tag}   ${MODEL_OPEN}`,
      `${r.tag}   | Hello Ana`,
      `${r.tag}   | ${MODEL_CLOSE}`,
      `${r.tag}   | Checked by Bulig`,
      `${r.tag}   ${MODEL_CLOSE}`,
    ]);
  });
  it('has a canary blanked, also where a long line is broken', async () => {
    const all = (await run(`${'x'.repeat(150)}${CANARY} tail`)).lines.join('').replace(/\[\w+\] {3}\| /g, '');
    expect(all).toContain(BLANK);
    expect(all).not.toContain(CANARY);
    expect(all).not.toContain('kernel-canary');
  });
  it('names a value shaped like a credential, and says how much was cut', async () => {
    const r = await run(`${['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')}\n${'line\n'.repeat(MAX_POST_LINES + 9)}end`);
    expect(r.lines.at(-2)).toBe(`${r.tag}   Bulig cut the text here: 11 more lines`);
    expect(r.lines.at(-1)).toMatch(/SCREEN: the text holds something shaped like a credential \(.+\); look before you use it$/);
  });
  it('is dropped with a warning when it names no job or has no text', async () => {
    for (const r of [await run('SECRET DRAFT', false), await run('  '), await run('\u200b\u00ad'), await run(7)]) {
      expect(r.lines).toEqual([]);
      expect(r.warnings).toEqual([expect.stringContaining('dropped a post from ops-pack')]);
      expect(r.warnings.join()).not.toContain('SECRET');
    }
  });
});
