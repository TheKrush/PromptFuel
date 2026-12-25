import { classifyTimestampFreshness } from '../quota/freshness';
import type { AntigravityProviderName, AuthenticatedQuotaWindowState, LimitWindow, ProviderUsageState } from '../types';
import { isValidEpochMs } from '../usageTime';
import type { AntigravityAcquisitionResult } from './antigravityAcquisition';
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

const POOL_TO_PROVIDER: Readonly<Record<AntigravityPoolId, AntigravityProviderName>> = {
  'gemini': 'antigravity-gemini',
  'claude-gpt': 'antigravity-claude-gpt'
};

export function antigravityFailureMessage(category: Extract<AntigravityAcquisitionResult, { ok: false }>['category']): string {
  switch (category) {
    case 'unsupported_platform': return 'Antigravity CLI is only supported on Windows.';
    case 'missing_executable': return 'Antigravity CLI not found at %USERPROFILE%\\.gemini\\bin\\agy.exe.';
    case 'auth_required': return 'Antigravity sign-in required in the IDE.';
    case 'timeout': return 'Antigravity CLI timed out.';
    case 'cancelled': return 'Antigravity refresh cancelled.';
    case 'oversized_output': return 'Antigravity CLI output exceeded size limit.';
    case 'invalid_json':
    case 'invalid_schema': return 'Antigravity CLI returned an unrecognized quota format.';
    case 'non_zero_exit':
    case 'spawn_error':
    default: return 'Antigravity CLI refresh failed.';
  }
}

function windowAuthState(window: LimitWindow | undefined, observedAtEpochMs: number, stale: boolean): AuthenticatedQuotaWindowState {
  if (!window) {
    return { observation: 'absent', availability: 'unavailable' };
  }
  return {
    observation: 'valid',
    availability: stale ? 'stale' : 'live',
    lastLiveEpochMs: observedAtEpochMs
  };
}

/**
 * Converts a single Antigravity CLI acquisition outcome into independent `ProviderUsageState`
 * entries for both pools, preserving last-known-valid windows on failure with honest staleness.
 */
export function applyAntigravityAcquisitionToStates(
  result: AntigravityAcquisitionResult,
  previous: Partial<Record<AntigravityProviderName, ProviderUsageState>>,
  nowEpochMs = Date.now(),
  nextRefreshEpochMs?: number
): Partial<Record<AntigravityProviderName, ProviderUsageState>> {
  const next: Partial<Record<AntigravityProviderName, ProviderUsageState>> = {};
  if (result.ok) {
    const pools = antigravityPoolStates(result.summary, result.observedAtEpochMs, nowEpochMs);
    for (const poolState of pools) {
      const provider = POOL_TO_PROVIDER[poolState.pool];
      const fiveHour = poolState.fiveHour;
      const sevenDay = poolState.sevenDay;
      next[provider] = {
        provider,
        ...(fiveHour ? { fiveHour } : {}),
        ...(sevenDay ? { sevenDay } : {}),
        sourceKind: 'authenticated',
        source: 'Antigravity CLI',
        lastUpdatedEpochMs: poolState.observedAtEpochMs,
        lastAuthenticatedRefreshEpochMs: poolState.observedAtEpochMs,
        ...(nextRefreshEpochMs !== undefined ? { nextAuthenticatedRefreshEpochMs: nextRefreshEpochMs } : {}),
        authenticatedStatus: 'success',
        authenticatedWindows: {
          fiveHour: windowAuthState(fiveHour, poolState.observedAtEpochMs, poolState.stale),
          sevenDay: windowAuthState(sevenDay, poolState.observedAtEpochMs, poolState.stale)
        },
        stale: poolState.stale
      };
    }
    return next;
  }

  const error = antigravityFailureMessage(result.category);
  const authenticatedStatus = result.category === 'auth_required' ? 'auth_expired' : 'network_error';
  for (const provider of ['antigravity-gemini', 'antigravity-claude-gpt'] as const) {
    const prior = previous[provider];
    if (prior && (prior.fiveHour || prior.sevenDay)) {
      const stale = classifyTimestampFreshness(prior.lastUpdatedEpochMs, {
        kind: 'quota-window',
        nowEpochMs
      }).status !== 'healthy';
      next[provider] = {
        ...prior,
        stale,
        authenticatedStatus,
        authenticatedError: error,
        error,
        ...(nextRefreshEpochMs !== undefined ? { nextAuthenticatedRefreshEpochMs: nextRefreshEpochMs } : {})
      };
    } else {
      next[provider] = {
        provider,
        sourceKind: 'authenticated',
        source: 'Antigravity CLI',
        stale: true,
        authenticatedStatus,
        authenticatedError: error,
        error,
        ...(nextRefreshEpochMs !== undefined ? { nextAuthenticatedRefreshEpochMs: nextRefreshEpochMs } : {})
      };
    }
  }
  return next;
}
