import { classifyTimestampFreshness } from '../quota/freshness';
import type { LimitWindow } from '../types';
import { isValidEpochMs } from '../usageTime';
import type { AntigravityPoolId, AntigravityQuotaBucket, AntigravityQuotaSummary } from './antigravityQuota';

/** Current quota values only; ordinal identifiers have no meaning across observations. */
export interface AntigravityObservation {
  observedAt: number;
  completeness: 'complete' | 'partial';
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityPoolState {
  pool: AntigravityPoolId;
  label: string;
  observedAtEpochMs: number;
  stale: boolean;
  partial: boolean;
  fiveHour?: LimitWindow;
  sevenDay?: LimitWindow;
}

const POOL_LABELS: Readonly<Record<AntigravityPoolId, string>> = {
  'gemini': 'Antigravity (Gemini)',
  'claude-gpt': 'Antigravity (Claude/GPT)'
};

export function antigravityObservation(summary: AntigravityQuotaSummary, now = Date.now()): AntigravityObservation | undefined {
  if (summary.status === 'invalid' || !summary.buckets.length || !isValidEpochMs(now)) return undefined;
  return { observedAt: now, completeness: summary.status, buckets: summary.buckets.map(bucket => ({ ...bucket })) };
}

/** An expired reset does not mean that an allowance has refreshed. */
export function currentAntigravityBuckets(observation: AntigravityObservation, now = Date.now()): AntigravityQuotaBucket[] {
  return observation.buckets.filter(bucket => bucket.resetAtEpochSeconds === undefined || bucket.resetAtEpochSeconds * 1000 > now);
}

export function antigravityMinimum(observation: AntigravityObservation, window: '5h' | 'weekly', now = Date.now()): number | undefined {
  const relevant = observation.buckets.filter(bucket => bucket.window === window);
  if (observation.completeness !== 'complete' || relevant.some(bucket => bucket.resetAtEpochSeconds !== undefined && bucket.resetAtEpochSeconds * 1000 <= now)) return undefined;
  const values = relevant.map(bucket => bucket.remainingPercent);
  return values.length ? Math.min(...values) : undefined;
}

function toLimitWindow(bucket: AntigravityQuotaBucket, observedAtEpochMs: number): LimitWindow {
  // Single conversion from remainingPercent ([0, 100]) to PromptFuel's usedPercentage ([0, 100]).
  const clampedRemaining = Math.max(0, Math.min(100, bucket.remainingPercent));
  return {
    usedPercentage: 100 - clampedRemaining,
    ...(bucket.resetAtEpochSeconds !== undefined ? { resetsAtEpochSeconds: bucket.resetAtEpochSeconds } : {}),
    sourceKind: 'authenticated',
    sourceUpdatedEpochMs: observedAtEpochMs
  };
}

/**
 * Projects a parsed Antigravity CLI summary into independent per-pool quota states
 * (`gemini` and `claude-gpt`) without collapsing pools or borrowing native Claude/Codex state.
 */
export function antigravityPoolStates(
  summary: AntigravityQuotaSummary,
  observedAtEpochMs: number,
  nowEpochMs = Date.now()
): AntigravityPoolState[] {
  if (summary.status === 'invalid' || !isValidEpochMs(observedAtEpochMs)) {
    return [];
  }
  const stale = classifyTimestampFreshness(observedAtEpochMs, {
    kind: 'quota-window',
    nowEpochMs
  }).status !== 'healthy';
  const partial = summary.status === 'partial';

  const states: AntigravityPoolState[] = [];
  for (const pool of ['gemini', 'claude-gpt'] as const) {
    const poolBuckets = summary.buckets.filter(bucket => bucket.pool === pool);
    if (poolBuckets.length === 0) {
      continue;
    }
    const fiveHourBucket = poolBuckets.find(bucket => bucket.window === '5h');
    const weeklyBucket = poolBuckets.find(bucket => bucket.window === 'weekly');
    states.push({
      pool,
      label: POOL_LABELS[pool],
      observedAtEpochMs,
      stale,
      partial,
      ...(fiveHourBucket ? { fiveHour: toLimitWindow(fiveHourBucket, observedAtEpochMs) } : {}),
      ...(weeklyBucket ? { sevenDay: toLimitWindow(weeklyBucket, observedAtEpochMs) } : {})
    });
  }
  return states;
}
