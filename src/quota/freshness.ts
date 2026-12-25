import type {
  AuthenticatedQuotaWindowAvailability,
  AuthenticatedQuotaWindowKey,
  AuthenticatedQuotaWindowState,
  LimitWindow,
  ProviderUsageState
} from '../types';
import {
  FUTURE_CLOCK_SKEW_TOLERANCE_MS,
  STALE_USAGE_THRESHOLD_MS,
  isValidEpochMs
} from '../usageTime';
import { quotaWindowIsFresh } from './windowFreshness';

export type ObservationKind = 'quota-window' | 'imported-snapshot' | 'credit-balance';
export type FreshnessStatus = 'healthy' | 'stale' | 'missing';
export type FreshnessReason =
  | 'missing_value'
  | 'missing_timestamp'
  | 'invalid_timestamp'
  | 'future_timestamp'
  | 'expired'
  | 'explicit_stale';

export const IMPORTED_SNAPSHOT_STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

export const FRESHNESS_THRESHOLDS_MS: Readonly<Record<ObservationKind, number>> = {
  'quota-window': STALE_USAGE_THRESHOLD_MS,
  'credit-balance': STALE_USAGE_THRESHOLD_MS,
  'imported-snapshot': IMPORTED_SNAPSHOT_STALE_THRESHOLD_MS
};

export interface FreshnessClassification {
  status: FreshnessStatus;
  /** Truthful non-negative age in ms when a valid, non-future timestamp was provided; undefined otherwise. */
  ageMs?: number;
  reason?: FreshnessReason;
}

export interface ClassifyTimestampOptions {
  kind: ObservationKind;
  nowEpochMs?: number;
  hasValue?: boolean;
  explicitStale?: boolean;
  futureToleranceMs?: number;
}

/**
 * Canonical timestamp freshness classifier. Preserves per-kind thresholds (20m for quota windows
 * and credit balances; 2h for imported snapshots) and rejects missing, non-finite, invalid, and
 * future timestamps beyond the skew tolerance without fabricating freshness or negative ages.
 */
export function classifyTimestampFreshness(
  observedAtEpochMs: number | undefined,
  options: ClassifyTimestampOptions
): FreshnessClassification {
  if (options.hasValue === false) {
    return { status: 'missing', reason: 'missing_value' };
  }

  const nowEpochMs = options.nowEpochMs ?? Date.now();
  const futureToleranceMs = options.futureToleranceMs ?? FUTURE_CLOCK_SKEW_TOLERANCE_MS;
  const thresholdMs = FRESHNESS_THRESHOLDS_MS[options.kind];

  let ageMs: number | undefined;
  let timestampReason: FreshnessReason | undefined;

  if (observedAtEpochMs === undefined) {
    timestampReason = 'missing_timestamp';
  } else if (!isValidEpochMs(observedAtEpochMs) || !Number.isFinite(nowEpochMs)) {
    timestampReason = 'invalid_timestamp';
  } else if (observedAtEpochMs - nowEpochMs > futureToleranceMs) {
    timestampReason = 'future_timestamp';
  } else {
    ageMs = Math.max(0, nowEpochMs - observedAtEpochMs);
    if (ageMs > thresholdMs) {
      timestampReason = 'expired';
    }
  }

  if (options.explicitStale) {
    return {
      status: 'stale',
      ...(ageMs !== undefined ? { ageMs } : {}),
      reason: timestampReason ?? 'explicit_stale'
    };
  }

  if (timestampReason !== undefined) {
    return {
      status: 'stale',
      ...(ageMs !== undefined ? { ageMs } : {}),
      reason: timestampReason
    };
  }

  return { status: 'healthy', ageMs };
}

/**
 * Classifies a quota window as `missing`, `stale`, or `healthy`. Authenticated/cached windows
 * strictly use their own `lastLiveEpochMs` or `sourceUpdatedEpochMs` and never borrow
 * provider-wide `lastUpdatedEpochMs`. Local non-authenticated windows fall back to
 * `state.lastUpdatedEpochMs` only when `state.stale` is not set.
 */
export function classifyQuotaWindowHealth(
  window: LimitWindow | undefined,
  authenticatedWindow?: AuthenticatedQuotaWindowState,
  state?: ProviderUsageState,
  nowEpochMs = Date.now()
): FreshnessStatus {
  if (!window || typeof window.usedPercentage !== 'number' || !Number.isFinite(window.usedPercentage)) {
    return 'missing';
  }
  const isAuthenticated = Boolean(
    authenticatedWindow
    || window.sourceKind === 'authenticated'
    || window.sourceKind === 'cache'
  );
  const explicitStale = window.synthesized === true
    || window.sourceKind === 'stale'
    || (!isAuthenticated && window.sourceUpdatedEpochMs === undefined && Boolean(state?.stale));

  const observedAt = isAuthenticated
    ? (authenticatedWindow?.lastLiveEpochMs ?? window.sourceUpdatedEpochMs)
    : (window.sourceUpdatedEpochMs ?? (state?.stale ? undefined : state?.lastUpdatedEpochMs));

  return classifyTimestampFreshness(observedAt, {
    kind: 'quota-window',
    nowEpochMs,
    hasValue: true,
    explicitStale
  }).status;
}

/**
 * Shared availability resolver for authenticated quota windows across dashboard and tooltip
 * presentation layers.
 */
export function resolveAuthenticatedWindowAvailability(
  state: ProviderUsageState | undefined,
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState,
  windowKey?: AuthenticatedQuotaWindowKey,
  nowEpochMs = Date.now()
): AuthenticatedQuotaWindowAvailability {
  const lastLiveEpochMs = authenticatedWindow.lastLiveEpochMs ?? window?.sourceUpdatedEpochMs;
  if (lastLiveEpochMs !== undefined) {
    const freshness = classifyTimestampFreshness(lastLiveEpochMs, {
      kind: 'quota-window',
      nowEpochMs,
      hasValue: true
    });
    if (freshness.status !== 'healthy') {
      return 'stale';
    }
    if (state && windowKey && quotaWindowIsFresh(state, windowKey, window, nowEpochMs)) {
      return 'live';
    }
    if (!windowKey
      && state
      && window?.sourceKind === 'authenticated'
      && authenticatedWindow.observation === 'valid'
      && state.authenticatedStatus === 'success') {
      return 'live';
    }
    return authenticatedWindow.availability === 'live' ? 'live' : 'cached';
  }
  return authenticatedWindow.observation === 'valid' ? 'stale' : authenticatedWindow.availability;
}
