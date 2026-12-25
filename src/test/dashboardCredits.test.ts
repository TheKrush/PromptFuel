import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageDashboardModel, buildUsageProviders } from '../panel/usageDashboardModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import type { SnapshotProviderUsageV2 } from '../snapshot/types';
import type { ProviderUsageState } from '../types';
import { openDashboardPage } from './support/dashboardHarness';

function codexState(openAiCredits: ProviderUsageState['openAiCredits'], overrides: Partial<ProviderUsageState> = {}): ProviderUsageState {
  return {
    provider: 'codex',
    fiveHour: { usedPercentage: 25, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 3_600 },
    sevenDay: { usedPercentage: 40, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 86_400 },
    openAiCredits,
    ...overrides
  };
}

describe('dashboard credit visibility (#19)', () => {
  it('carries a fresh local balance with its own observation time and not-stale flag', () => {
    const [provider] = buildUsageProviders({
      states: [codexState({ balance: 450.5, observedAtEpochMs: Date.now() - 60_000, availability: 'live' })]
    });
    assert.equal(provider.credits, 450.5);
    assert.equal(typeof provider.creditsObservedAtEpochMs, 'number');
    assert.equal(provider.creditsStale, false);
  });

  it('marks an aged local balance stale independently of fresh quota windows', () => {
    // #19's core case: the quota windows are live-fresh while the balance's own observation is old.
    const [provider] = buildUsageProviders({
      states: [codexState(
        { balance: 3.25, observedAtEpochMs: Date.now() - 21 * 60_000, availability: 'cached' },
        {
          sourceKind: 'authenticated',
          lastUpdatedEpochMs: Date.now(),
          authenticatedStatus: 'success',
          nextAuthenticatedRefreshEpochMs: Date.now() + 5 * 60_000,
          fiveHour: { usedPercentage: 25, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 3_600, sourceKind: 'authenticated', sourceUpdatedEpochMs: Date.now() },
          authenticatedWindows: { fiveHour: { observation: 'valid', availability: 'live', lastLiveEpochMs: Date.now() } }
        }
      )]
    });
    assert.equal(provider.creditsStale, true, 'the aged balance is stale');
    const fiveHour = provider.windows.find(window => window.key === 'fiveHour');
    assert.equal(fiveHour?.freshness, 'live', 'quota freshness is independent and stays live');
  });

  it('omits credit fields for unavailable balances and for balances under one credit', () => {
    const providers = buildUsageProviders({
      states: [
        codexState(undefined),
        codexState({ balance: 0.99, observedAtEpochMs: Date.now(), availability: 'live' })
      ]
    });
    for (const provider of providers) {
      assert.equal(provider.credits, undefined);
      assert.equal(provider.creditsObservedAtEpochMs, undefined);
      assert.equal(provider.creditsStale, undefined);
    }
  });

  it('carries imported balances with the same fields under the source label', () => {
    const snap = (openAiCredits: SnapshotProviderUsageV2['openAiCredits']): SnapshotProviderUsageV2 => ({
      provider: 'codex',
      sourceLabel: 'Codex Work',
      sevenDayUsedPercent: 35,
      fiveHourUsedPercent: 78,
      stale: false,
      source: 'authenticated',
      sourceConfidence: 'quotaState',
      openAiCredits
    });
    const fresh = snapshotProviderToDashboardProvider(snap({ balance: 17.5, observedAtEpochMs: Date.now() - 60_000, availability: 'cached' }), 'workstation', false, Date.now());
    assert.equal(fresh.label, 'Codex Work');
    assert.equal(fresh.credits, 17.5);
    assert.equal(fresh.creditsStale, false);

    const aged = snapshotProviderToDashboardProvider(snap({ balance: 17.5, observedAtEpochMs: Date.now() - 21 * 60_000, availability: 'stale' }), 'workstation', false, Date.now());
    assert.equal(aged.creditsStale, true, 'an imported stale snapshot balance is marked stale');
  });

  it('shows the balance with its own age on the overview and the provider tab, however fresh the quota is', () => {
    const page = openDashboardPage();
    const state = codexState({ balance: 17.5, observedAtEpochMs: Date.now() - 3 * 60 * 60_000, availability: 'stale' });
    page.show(buildUsageDashboardModel({ states: [state] }));
    assert.match(page.text(), /Credits \(purchased\) 17\.50 observed 3h ago \u00B7 stale/);
    page.open('codex');
    assert.match(page.text(), /17\.50 cr ~ \u00B7 3h/);

    page.show(buildUsageDashboardModel({ states: [codexState({ balance: 17.5, observedAtEpochMs: Date.now(), availability: 'live' })] }));
    assert.match(page.text(), /17\.50 cr \u00B7 now/);
    page.open('overview');
    assert.match(page.text(), /17\.50 observed just now(?! \u00B7 stale)/);
  });
});
