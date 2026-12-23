import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatRemoteProviderTooltip, formatStatus } from '../display/format';
import type { ProviderUsageState } from '../types';

// Mid-minute, so two calls in one test cannot straddle a countdown boundary.
const reset = Math.round(Date.now() / 1000) + 7230;

function state(provider: 'claude' | 'codex', ageMs: number, extra: Partial<ProviderUsageState> = {}): ProviderUsageState {
  const at = Date.now() - ageMs;
  return {
    provider,
    lastUpdatedEpochMs: at,
    fiveHour: { usedPercentage: 30, resetsAtEpochSeconds: reset, sourceKind: 'cache', sourceUpdatedEpochMs: at },
    sevenDay: { usedPercentage: 10, resetsAtEpochSeconds: reset, sourceKind: 'cache', sourceUpdatedEpochMs: at },
    ...extra
  };
}

describe('stale cue', () => {
  for (const displayMode of ['standard', 'compact'] as const) {
    it(`adds only "~" after old percentages (${displayMode})`, () => {
      const options = { displayMode, statusMode: 'remaining' as const };
      const fresh = formatStatus([state('claude', 0), state('codex', 0)], options).text;
      const old = formatStatus([state('claude', 60 * 60_000), state('codex', 0)], options).text;
      assert.doesNotMatch(fresh, /~/);
      assert.equal(old.match(/~/g)?.length, 2);
      assert.equal(old.replace(/~/g, ''), fresh);
    });
  }

  it('gives each source its own age in the combined tooltip and keeps labels inert', () => {
    const status = formatStatus([state('claude', 60 * 60_000), state('codex', 0)], {
      displayMode: 'standard',
      statusMode: 'remaining',
      normalizedSources: {
        claude: { enabled: true, statusBar: true, shortLabel: 'C', label: '[x](command:evil)' },
        codex: { enabled: true, statusBar: true, shortLabel: 'X', label: 'Codex' }
      }
    });
    assert.match(status.tooltip, /Updated: .*1h00m ago ~ · Codex under 1m ago/);
    assert.ok(!status.tooltip.includes('[x](command:evil)'));
  });
});

describe('tooltip labels', () => {
  it('cannot form links', () => {
    const text = formatRemoteProviderTooltip({ label: '[x](command:y)', provider: 'claude', stale: false, snapshotAgeLabel: '1m' });
    assert.ok(text.startsWith('## \\[x\\](command:y) Quota'));
  });
});
