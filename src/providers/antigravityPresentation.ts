import { classifyTimestampFreshness } from '../quota/freshness';
import type { AntigravityProviderName, AuthenticatedQuotaStatus, AuthenticatedQuotaWindowKey, LimitWindow, ProviderUsageState } from '../types';
import type { AntigravityAcquisitionResult, AntigravityFailureCategory } from './antigravityAcquisition';
import type { AntigravityPoolId, AntigravityQuotaBucket, AntigravityQuotaSummary } from './antigravityQuota';

export type AntigravityStates = Partial<Record<AntigravityProviderName, ProviderUsageState>>;

const POOLS: ReadonlyArray<{ provider: AntigravityProviderName; pool: AntigravityPoolId }> = [
  { provider: 'antigravity-gemini', pool: 'gemini' },
  { provider: 'antigravity-claude-gpt', pool: 'claude-gpt' }
];
const WINDOWS: ReadonlyArray<{ key: AuthenticatedQuotaWindowKey; window: AntigravityQuotaBucket['window'] }> = [
  { key: 'sevenDay', window: 'weekly' },
  { key: 'fiveHour', window: '5h' }
];

/** The shared failure status for each way the CLI check can fail. */
export function antigravityFailureStatus(category: AntigravityFailureCategory): AuthenticatedQuotaStatus {
  switch (category) {
    case 'missing_executable': return 'executable_missing';
    case 'unsupported_platform': return 'unsupported_platform';
    case 'auth_required': return 'auth_expired';
    case 'invalid_json':
    case 'invalid_schema': return 'parse_error';
    default: return 'network_error';
  }
}

/**
 * Turns one CLI check into a state for each pool. The pools stay independent. Every reading keeps
 * its own observation time, so a reading the latest answer left out is shown as old rather than
 * vanishing or passing for current, and a value that was never reported is missing, not zero.
 */
export function applyAntigravityAcquisitionToStates(
  result: AntigravityAcquisitionResult,
  previous: AntigravityStates,
  nowEpochMs: number,
  schedule: { nextRefreshEpochMs?: number; backoffUntilEpochMs?: number } = {}
): AntigravityStates {
  const next: AntigravityStates = {};
  for (const { provider, pool } of POOLS) {
    next[provider] = result.ok
      ? answeredState(provider, pool, result.summary, result.observedAtEpochMs, previous[provider], nowEpochMs, schedule.nextRefreshEpochMs)
      : failedState(provider, antigravityFailureStatus(result.category), previous[provider], nowEpochMs, schedule);
  }
  return next;
}

function answeredState(
  provider: AntigravityProviderName,
  pool: AntigravityPoolId,
  summary: AntigravityQuotaSummary,
  observedAtEpochMs: number,
  prior: ProviderUsageState | undefined,
  nowEpochMs: number,
  nextRefreshEpochMs: number | undefined
): ProviderUsageState {
  const state: ProviderUsageState = {
    ...baseState(provider),
    authenticatedWindows: {},
    ...(nextRefreshEpochMs !== undefined ? { nextAuthenticatedRefreshEpochMs: nextRefreshEpochMs } : {})
  };
  let answered = false;
  for (const { key, window } of WINDOWS) {
    const bucket = summary.buckets.find(entry => entry.pool === pool && entry.window === window);
    if (bucket) {
      answered = true;
      state[key] = toLimitWindow(bucket, observedAtEpochMs);
      state.authenticatedWindows![key] = {
        observation: 'valid',
        availability: isFresh(observedAtEpochMs, nowEpochMs) ? 'live' : 'stale',
        lastLiveEpochMs: observedAtEpochMs
      };
      continue;
    }
    const kept = prior?.[key];
    if (kept && !resetPassed(kept, nowEpochMs)) {
      state[key] = { ...kept, sourceKind: 'stale' };
      state.authenticatedWindows![key] = {
        observation: 'absent',
        availability: 'stale',
        ...(kept.sourceUpdatedEpochMs !== undefined ? { lastLiveEpochMs: kept.sourceUpdatedEpochMs } : {})
      };
    } else {
      state.authenticatedWindows![key] = { observation: 'absent', availability: 'unavailable' };
    }
  }
  const lastUpdated = answered ? observedAtEpochMs : prior?.lastUpdatedEpochMs;
  return {
    ...state,
    // The CLI answered, but said nothing readable about this pool.
    authenticatedStatus: answered ? 'success' : 'parse_error',
    lastAuthenticatedRefreshEpochMs: observedAtEpochMs,
    ...(lastUpdated !== undefined ? { lastUpdatedEpochMs: lastUpdated } : {}),
    stale: !answered || !isFresh(observedAtEpochMs, nowEpochMs)
  };
}

function failedState(
  provider: AntigravityProviderName,
  authenticatedStatus: AuthenticatedQuotaStatus,
  prior: ProviderUsageState | undefined,
  nowEpochMs: number,
  schedule: { nextRefreshEpochMs?: number; backoffUntilEpochMs?: number }
): ProviderUsageState {
  const state: ProviderUsageState = {
    ...baseState(provider),
    ...prior,
    authenticatedStatus,
    nextAuthenticatedRefreshEpochMs: schedule.nextRefreshEpochMs,
    authenticatedBackoffUntilEpochMs: schedule.backoffUntilEpochMs
  };
  let usable = false;
  for (const { key } of WINDOWS) {
    const kept = state[key];
    if (!kept) {
      state.authenticatedWindows = { ...state.authenticatedWindows, [key]: { observation: 'absent', availability: 'unavailable' } };
      continue;
    }
    // An allowance that has reset since it was read is unknown again, not refilled.
    const current = kept.sourceKind !== 'stale' && !resetPassed(kept, nowEpochMs) && isFresh(kept.sourceUpdatedEpochMs, nowEpochMs);
    usable ||= current;
    if (!current) state[key] = { ...kept, sourceKind: 'stale' };
    state.authenticatedWindows = {
      ...state.authenticatedWindows,
      [key]: { observation: 'valid', ...state.authenticatedWindows?.[key], availability: current ? 'cached' : 'stale' }
    };
  }
  return { ...state, stale: !usable };
}

function baseState(provider: AntigravityProviderName): ProviderUsageState {
  return { provider, sourceKind: 'authenticated', source: 'Antigravity CLI' };
}

function toLimitWindow(bucket: AntigravityQuotaBucket, observedAtEpochMs: number): LimitWindow {
  return {
    usedPercentage: 100 - Math.max(0, Math.min(100, bucket.remainingPercent)),
    ...(bucket.resetAtEpochSeconds !== undefined ? { resetsAtEpochSeconds: bucket.resetAtEpochSeconds } : {}),
    sourceKind: 'authenticated',
    sourceUpdatedEpochMs: observedAtEpochMs
  };
}

function isFresh(observedAtEpochMs: number | undefined, nowEpochMs: number): boolean {
  return classifyTimestampFreshness(observedAtEpochMs, { kind: 'quota-window', nowEpochMs }).status === 'healthy';
}

function resetPassed(window: LimitWindow, nowEpochMs: number): boolean {
  return window.resetsAtEpochSeconds !== undefined && window.resetsAtEpochSeconds * 1000 <= nowEpochMs;
}
