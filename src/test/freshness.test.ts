import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRESHNESS_THRESHOLDS_MS,
  classifyQuotaWindowHealth,
  classifyTimestampFreshness,
  resolveAuthenticatedWindowAvailability
} from '../quota/freshness';
import { creditObservationStale, sanitizeOpenAiCredits } from '../quota/openAiCredits';
import { parseResetEpochSeconds } from '../providers/authenticatedQuota';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import { formatStatus } from '../display/format';
import {
  FUTURE_CLOCK_SKEW_TOLERANCE_MS,
  formatAgeLabel,
  formatCoarseAgeLabel,
  formatDetailedAgeLabel,
  formatEpochSecondsToIso,
  formatEpochToIso,
  isStale
} from '../usageTime';
import type { ProviderUsageState } from '../types';

const NOW = 1_780_000_000_000;

describe('centralized freshness classifier (#12)', () => {
  it('preserves exact 20-minute boundary for quota windows and credit balances', () => {
    const threshold = FRESHNESS_THRESHOLDS_MS['quota-window'];
    assert.equal(threshold, 20 * 60 * 1000);
    for (const kind of ['quota-window', 'credit-balance'] as const) {
      const atBoundary = classifyTimestampFreshness(NOW - threshold, { kind, nowEpochMs: NOW });
      assert.equal(atBoundary.status, 'healthy', `${kind} is healthy at exact 20m boundary`);
      assert.equal(atBoundary.ageMs, threshold);

      const pastBoundary = classifyTimestampFreshness(NOW - threshold - 1, { kind, nowEpochMs: NOW });
      assert.equal(pastBoundary.status, 'stale', `${kind} is stale 1ms past 20m boundary`);
      assert.equal(pastBoundary.reason, 'expired');
    }
  });

  it('preserves exact 2-hour boundary for imported snapshots', () => {
    const threshold = FRESHNESS_THRESHOLDS_MS['imported-snapshot'];
    assert.equal(threshold, 2 * 60 * 60 * 1000);

    const atBoundary = classifyTimestampFreshness(NOW - threshold, { kind: 'imported-snapshot', nowEpochMs: NOW });
    assert.equal(atBoundary.status, 'healthy');
    assert.equal(atBoundary.ageMs, threshold);

    const pastBoundary = classifyTimestampFreshness(NOW - threshold - 1, { kind: 'imported-snapshot', nowEpochMs: NOW });
    assert.equal(pastBoundary.status, 'stale');
    assert.equal(pastBoundary.reason, 'expired');
  });

  it('distinguishes missing values, exhausted values, and missing timestamps', () => {
    assert.equal(classifyTimestampFreshness(NOW, { kind: 'quota-window', nowEpochMs: NOW, hasValue: false }).status, 'missing');
    assert.equal(classifyQuotaWindowHealth(undefined), 'missing');
    assert.equal(
      classifyQuotaWindowHealth({ usedPercentage: 100, sourceKind: 'authenticated', sourceUpdatedEpochMs: NOW - 1000 }, undefined, undefined, NOW),
      'healthy',
      'exhausted 100% allowance with fresh timestamp is healthy, not missing'
    );
    const noTs = classifyTimestampFreshness(undefined, { kind: 'quota-window', nowEpochMs: NOW, hasValue: true });
    assert.equal(noTs.status, 'stale');
    assert.equal(noTs.ageMs, undefined);
    assert.equal(noTs.reason, 'missing_timestamp');
  });

  it('never borrows provider-wide lastUpdatedEpochMs for authenticated windows', () => {
    const state: ProviderUsageState = {
      provider: 'claude',
      lastUpdatedEpochMs: NOW,
      authenticatedStatus: 'success',
      fiveHour: { usedPercentage: 25, sourceKind: 'authenticated' },
      authenticatedWindows: {
        fiveHour: { observation: 'valid', availability: 'cached' }
      }
    };
    assert.equal(
      classifyQuotaWindowHealth(state.fiveHour, state.authenticatedWindows?.fiveHour, state, NOW),
      'stale',
      'missing per-window timestamp stays stale even when state.lastUpdatedEpochMs is current'
    );
    assert.equal(
      resolveAuthenticatedWindowAvailability(state, state.fiveHour, state.authenticatedWindows!.fiveHour!, 'fiveHour', NOW),
      'stale'
    );
  });

  it('keeps credit freshness independent of fresh quota windows across surfaces', () => {
    const oldCreditMs = Date.now() - 25 * 60 * 1000;
    const freshQuotaMs = Date.now() - 30 * 1000;
    const state: ProviderUsageState = {
      provider: 'codex',
      lastUpdatedEpochMs: freshQuotaMs,
      authenticatedStatus: 'success',
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600, sourceKind: 'authenticated', sourceUpdatedEpochMs: freshQuotaMs },
      sevenDay: { usedPercentage: 30, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 86400, sourceKind: 'authenticated', sourceUpdatedEpochMs: freshQuotaMs },
      authenticatedWindows: {
        fiveHour: { observation: 'valid', availability: 'live', lastLiveEpochMs: freshQuotaMs },
        sevenDay: { observation: 'valid', availability: 'live', lastLiveEpochMs: freshQuotaMs }
      },
      openAiCredits: { balance: 42, observedAtEpochMs: oldCreditMs, availability: 'cached' }
    };
    assert.equal(creditObservationStale(oldCreditMs), true);
    const dashboard = buildUsageDashboardModel({ states: [state] });
    assert.equal(dashboard.providers[0].creditsStale, true);
    assert.equal(dashboard.providers[0].windows[0].health, undefined, 'primary quota stays healthy');
    const status = formatStatus([state], { displayMode: 'compact', statusMode: 'remaining' });
    assert.ok(status.text.includes('~42cr'), `compact status bar marks stale credit: ${status.text}`);
  });
});

describe('timestamp hardening (#14)', () => {
  it('treats malformed, non-finite, zero, negative, and huge timestamps as stale without fabricating ages', () => {
    for (const bad of [undefined, NaN, Infinity, -Infinity, 0, -1000, 1e20]) {
      assert.equal(isStale(bad, NOW), true, `isStale rejects ${String(bad)}`);
      const classified = classifyTimestampFreshness(bad, { kind: 'quota-window', nowEpochMs: NOW });
      assert.equal(classified.status, 'stale', `classifier marks ${String(bad)} stale`);
      assert.equal(classified.ageMs, undefined, `classifier fabricates no age for ${String(bad)}`);
    }
    assert.equal(formatAgeLabel(NaN), 'unknown');
    assert.equal(formatAgeLabel(Infinity), 'unknown');
    assert.equal(formatDetailedAgeLabel(Infinity), undefined);
    assert.equal(formatCoarseAgeLabel(Infinity), undefined);
    assert.equal(formatEpochToIso(1e20), undefined);
    assert.equal(formatEpochSecondsToIso(1e17), undefined);
  });

  it('tolerates small clock skew and marks far-future or clock-rollback timestamps stale', () => {
    const withinSkew = classifyTimestampFreshness(NOW + FUTURE_CLOCK_SKEW_TOLERANCE_MS, { kind: 'quota-window', nowEpochMs: NOW });
    assert.equal(withinSkew.status, 'healthy');
    assert.equal(withinSkew.ageMs, 0);

    const beyondSkew = classifyTimestampFreshness(NOW + FUTURE_CLOCK_SKEW_TOLERANCE_MS + 1, { kind: 'quota-window', nowEpochMs: NOW });
    assert.equal(beyondSkew.status, 'stale');
    assert.equal(beyondSkew.reason, 'future_timestamp');
    assert.equal(beyondSkew.ageMs, undefined);

    const futureMs = Date.now() + FUTURE_CLOCK_SKEW_TOLERANCE_MS + 60_000;
    assert.equal(isStale(futureMs), true);
    assert.equal(formatAgeLabel(futureMs), 'unknown');
    assert.equal(formatDetailedAgeLabel(futureMs), undefined);
    assert.equal(formatCoarseAgeLabel(futureMs), undefined);
  });

  it('rejects out-of-range credit and reset timestamps', () => {
    assert.equal(sanitizeOpenAiCredits({ balance: 10, observedAtEpochMs: Infinity }), undefined);
    assert.equal(sanitizeOpenAiCredits({ balance: 10, observedAtEpochMs: 1e20 }), undefined);
    assert.equal(parseResetEpochSeconds(NaN), undefined);
    assert.equal(parseResetEpochSeconds(Infinity), undefined);
    assert.equal(parseResetEpochSeconds(1e20), undefined);
    assert.equal(parseResetEpochSeconds('not-a-date'), undefined);
  });
});
