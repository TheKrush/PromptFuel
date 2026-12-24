import type { OpenAiCredits } from '../types';
import { isStale } from '../usageTime';

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function balance(value: unknown): number | undefined {
  if (typeof value === 'string' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parseOpenAiCredits(body: Record<string, unknown>, observedAtEpochMs: number): OpenAiCredits | undefined {
  const credits = record(body.credits);
  if (!credits) return undefined;
  const unlimited = credits.unlimited === true;
  const amount = unlimited ? undefined : balance(credits.balance);
  if (!unlimited && amount === undefined) return undefined;
  const kind = record(record(record(body.ambient_usage)?.default)?.source)?.kind;
  const fundingSource = kind === 'credits' || kind === 'subscription' ? kind : undefined;
  return { ...(amount !== undefined ? { balance: amount } : {}), ...(unlimited ? { unlimited: true } : {}), ...(fundingSource ? { fundingSource } : {}), observedAtEpochMs, availability: 'live' };
}

export function sanitizeOpenAiCredits(value: unknown, cached = false): OpenAiCredits | undefined {
  const input = record(value);
  if (!input || typeof input.observedAtEpochMs !== 'number' || !Number.isFinite(input.observedAtEpochMs) || input.observedAtEpochMs <= 0) return undefined;
  const unlimited = input.unlimited === true;
  const amount = unlimited ? undefined : balance(input.balance);
  if (!unlimited && amount === undefined) return undefined;
  const fundingSource = input.fundingSource === 'credits' || input.fundingSource === 'subscription' ? input.fundingSource : undefined;
  const availability = cached ? (isStale(input.observedAtEpochMs) ? 'stale' : 'cached') : input.availability === 'live' ? 'live' : isStale(input.observedAtEpochMs) ? 'stale' : 'cached';
  return { ...(amount !== undefined ? { balance: amount } : {}), ...(unlimited ? { unlimited: true } : {}), ...(fundingSource ? { fundingSource } : {}), observedAtEpochMs: input.observedAtEpochMs, availability };
}

/**
 * Whether a known credit balance's own observation is old. `sanitizeOpenAiCredits` guarantees an
 * observation timestamp whenever a balance exists, so an absent timestamp is treated as old rather
 * than guessed fresh. One shared rule for the status bar suffix, the Fuel sidebar, and the overview.
 */
export function creditObservationStale(observedAtEpochMs: number | undefined, nowEpochMs = Date.now()): boolean {
  return observedAtEpochMs === undefined || isStale(observedAtEpochMs, nowEpochMs);
}
