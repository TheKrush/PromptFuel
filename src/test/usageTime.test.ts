import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const FIXED_NOW_MS = 2_000_000_000_000;

function countdownFromNow(diffMs: number, expiredLabel?: string): string {
  const epochSeconds = (FIXED_NOW_MS + diffMs) / 1000;
  return expiredLabel === undefined
    ? formatCountdown(epochSeconds)
    : formatCountdown(epochSeconds, expiredLabel);
}
import {
  formatCountdown,
  formatRelativeTime,
  formatAgeLabel,
  formatDetailedAgeLabel,
  formatCoarseAgeLabel,
  formatEpochToIso,
  formatEpochSecondsToIso,
  isStale,
  STALE_USAGE_THRESHOLD_MS
} from '../usageTime';

describe('formatCountdown', () => {
  it('returns ? for undefined', () => {
    assert.equal(formatCountdown(undefined), '?');
  });

  it('returns ? for expired timestamps', () => {
    assert.equal(formatCountdown(1), '?');
  });

  it('can return a caller-specific expired label', () => {
    assert.equal(formatCountdown(1, 'now'), 'now');
  });

  it('returns minutes only under one hour', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(5 * 60 * 1000), '5m');
    assert.equal(countdownFromNow(59 * 60 * 1000), '59m');
  });

  it('formats hours with zero-padded minutes', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(1 * 3600 * 1000), '1h');
    assert.equal(countdownFromNow((1 * 3600 + 5 * 60) * 1000), '1h05m');
    assert.equal(countdownFromNow((1 * 3600 + 55 * 60) * 1000), '1h55m');
    assert.equal(countdownFromNow((23 * 3600 + 59 * 60) * 1000), '23h59m');
  });

  it('formats days with remaining hours and no minutes', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(1 * 86400 * 1000), '1d');
    assert.equal(countdownFromNow((1 * 86400 + 5 * 3600) * 1000), '1d5h');
    assert.equal(countdownFromNow((1 * 86400 + 23 * 3600) * 1000), '1d23h');
    assert.equal(countdownFromNow((2 * 86400 + 5 * 3600) * 1000), '2d5h');
  });

  it('rounds a remaining partial minute upward', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(4 * 60 * 1000 + 30 * 1000), '5m');
    assert.equal(countdownFromNow((1 * 3600 + 5 * 60) * 1000 + 30 * 1000), '1h06m');
    assert.equal(countdownFromNow((1 * 86400 + 4 * 3600 + 59 * 60) * 1000 + 30 * 1000), '1d5h');
  });

  it('never emits a zero-valued lower-order unit when a larger unit is present', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow((5 * 86400 + 4 * 3600 + 32 * 60) * 1000), '5d4h');
    assert.equal(countdownFromNow((5 * 86400 + 27 * 60) * 1000), '5d27m');
    assert.equal(countdownFromNow(5 * 86400 * 1000), '5d');
    assert.equal(countdownFromNow((4 * 3600 + 18 * 60) * 1000), '4h18m');
    assert.equal(countdownFromNow(4 * 3600 * 1000), '4h');
    assert.equal(countdownFromNow(37 * 60 * 1000), '37m');
  });

  it('returns <1m for a positive duration under one minute', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(1), '<1m');
    assert.equal(countdownFromNow(59 * 1000), '<1m');
  });

  it('clamps expired or negative durations without going negative', (t) => {
    t.mock.method(Date, 'now', () => FIXED_NOW_MS);
    assert.equal(countdownFromNow(0), '?');
    assert.equal(countdownFromNow(-1), '?');
    assert.equal(countdownFromNow(-1, 'now'), 'now');
  });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Each row is a time before (or, when negative, after) now, and the label that a person reads. */
function labels<T>(name: string, format: (epochMs: number) => T, rows: Array<[agoMs: number, label: T]>): void {
  describe(name, () => {
    for (const [agoMs, label] of rows) {
      it(`${agoMs < 0 ? 'in' : 'after'} ${Math.abs(agoMs) / MINUTE} minutes: ${label}`, t => {
        t.mock.method(Date, 'now', () => FIXED_NOW_MS);
        assert.equal(format(FIXED_NOW_MS - agoMs), label);
      });
    }
  });
}

labels('formatRelativeTime', epochMs => formatRelativeTime(epochMs / 1000), [
  [HOUR, 'now'], [-5 * MINUTE, 'in 5m'], [-3 * HOUR - 15 * MINUTE, 'in 3h15m'], [-2 * DAY - 5 * HOUR, 'in 2d5h']
]);
labels('formatAgeLabel', epochMs => formatAgeLabel(epochMs), [
  [0, 'under 1m'], [5 * MINUTE, '5m'], [3 * HOUR + 15 * MINUTE, '3h15m'], [2 * DAY + 5 * HOUR, '2d5h']
]);
labels('formatAgeLabel, compact', epochMs => formatAgeLabel(epochMs, true), [
  [0, 'just now'], [3 * HOUR + 15 * MINUTE, '3h15m'], [2 * DAY + 5 * HOUR, '2d']
]);
labels('formatDetailedAgeLabel', formatDetailedAgeLabel, [
  [0, 'just now'], [5 * MINUTE, '5 minutes'], [3 * HOUR, '3 hours'], [5 * DAY, '5 days']
]);
labels('formatCoarseAgeLabel', formatCoarseAgeLabel, [
  [0, 'just now'], [5 * MINUTE, '5m'], [3 * HOUR + 15 * MINUTE, '3h']
]);

describe('times that are not known', () => {
  it('have no label', () => {
    for (const format of [formatRelativeTime, formatDetailedAgeLabel, formatCoarseAgeLabel, formatEpochToIso, formatEpochSecondsToIso]) {
      assert.equal(format(undefined), undefined, format.name);
    }
    for (const format of [formatRelativeTime, formatEpochToIso, formatEpochSecondsToIso]) assert.equal(format(0), undefined, format.name);
    assert.equal(formatAgeLabel(undefined), 'unknown');
  });

  it('otherwise become an ISO time from milliseconds or seconds', () => {
    assert.equal(formatEpochToIso(1_720_000_000_000), '2024-07-03T09:46:40.000Z');
    assert.equal(formatEpochSecondsToIso(1_720_000_000), '2024-07-03T09:46:40.000Z');
  });
});

describe('isStale', () => {
  it('returns true for undefined', () => {
    assert.equal(isStale(undefined), true);
  });

  it('returns true for old timestamps', () => {
    assert.equal(isStale(Date.now() - 30 * 60 * 1000), true);
  });

  it('returns false for recent timestamps', () => {
    assert.equal(isStale(Date.now()), false);
  });

  it('uses an inclusive 20-minute freshness boundary', () => {
    const fixedNow = 2_000_000_000_000;

    assert.equal(isStale(fixedNow - STALE_USAGE_THRESHOLD_MS, fixedNow), false);
    assert.equal(isStale(fixedNow - STALE_USAGE_THRESHOLD_MS - 1, fixedNow), true);
  });
});
