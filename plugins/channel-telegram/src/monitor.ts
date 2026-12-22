import { clipText } from '@bulig/text';

/**
 * Posting the monitor plugin's news (ADR 0016 point 7). The monitor emits `monitor.changed { name, from, to, detail }` only when a
 * check changes state; this channel posts it to every allowed chat, in one fixed short line. It has no job, so no job tag.
 *
 * Only events whose source is the plugin named `monitor` are posted: any plugin may declare that event, and the kernel stamps the
 * real source on every event, so the source is the one thing an impostor cannot fake.
 */
export const MONITOR_EVENT = 'monitor.changed';
/** The one plugin whose `monitor.changed` events are posted. */
export const MONITOR_PLUGIN = 'monitor';
/** The longest `detail` posted, after it is flattened to one line. The monitor's own details are far shorter. */
export const MAX_MONITOR_DETAIL = 300;
/** The longest monitor message posted, whole. */
export const MAX_MONITOR_TEXT = 400;

/** A check name as the monitor allows them. Anything else is not the monitor's, and is not posted. */
const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STATES = ['ok', 'alert', 'unknown'];
// Control characters, zero-width characters and the bidi marks and overrides that could make the line read as something else.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠⁦-⁩﻿]/g;

/**
 * The line to post for a `monitor.changed` payload, or undefined when the payload does not have the shape the monitor gives it
 * (then nothing is posted). For example `monitor: site ALERT (was ok): answered 503, expected 200`.
 */
export function monitorLine(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  if (typeof p.name !== 'string' || !NAME.test(p.name)) return undefined;
  if (typeof p.to !== 'string' || !STATES.includes(p.to)) return undefined;
  if (typeof p.from !== 'string' || !(p.from === 'new' || STATES.includes(p.from)) || p.from === p.to) return undefined;
  const was = p.from === 'new' ? 'first check' : `was ${p.from}`;
  const raw = typeof p.detail === 'string' ? p.detail.replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim() : '';
  const detail = raw.length > MAX_MONITOR_DETAIL ? `${clipText(raw, MAX_MONITOR_DETAIL - 3)}...` : raw;
  const line = `monitor: ${p.name} ${p.to.toUpperCase()} (${was})${detail ? `: ${detail}` : ''}`;
  return clipText(line, MAX_MONITOR_TEXT);
}
