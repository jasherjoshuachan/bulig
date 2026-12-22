import type { BuligConfig } from './config.ts';

/**
 * The monitor (ADR 0016 point 7) only reports: it emits `monitor.changed`, and channel-telegram is the one channel that posts it.
 * A `serve` that runs the monitor without Telegram keeps every change in the event log only, where nobody is told. Not an error
 * (the checks still run and their states are kept), but worth a line at start.
 */
export function monitorWiringWarning(config: Pick<BuligConfig, 'enabled'>): string | undefined {
  if (!config.enabled.includes('monitor') || config.enabled.includes('channel-telegram')) return undefined;
  return 'monitor is enabled but channel-telegram is not, so its changes go only to the event log and reach no chat. Enable "channel-telegram" to be told.';
}
