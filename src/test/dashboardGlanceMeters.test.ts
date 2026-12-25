import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageDashboardModel, buildUsageProviders } from '../panel/usageDashboardModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import type { SnapshotProviderUsageV2 } from '../snapshot/types';
import type { ProviderUsageState, UsageMeter } from '../types';
import { openDashboardPage } from './support/dashboardHarness';

function claudeStateWithExtraUsage(meters?: UsageMeter[]): ProviderUsageState {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  return {
    provider: 'claude',
    lastUpdatedEpochMs: Date.now(),
    sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
    fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
    ...(meters ? { meters } : {})
  };
}

describe('provider tab meter visibility', () => {
  it('carries the extra usage meter on the provider model only when globally visible', () => {
    const extraUsageMeter: UsageMeter = {
      id: 'extra_usage',
      label: 'Extra usage',
      scope: 'model',
      window: { usedPercentage: 60, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 86_400 }
    };
    const shown = buildUsageProviders({
      states: [claudeStateWithExtraUsage([extraUsageMeter])],
      meterVisibility: { showExtraUsage: true, visibleUsageMeters: [] }
    });
    const extra = shown[0].windows.find(window => window.key === 'meter:extra_usage');
    assert.ok(extra, 'the extra usage meter rides the provider windows the tab renders');
    assert.equal(extra.label, 'Extra usage');
    assert.equal(extra.available, true);

    const hidden = buildUsageProviders({
      states: [claudeStateWithExtraUsage([extraUsageMeter])],
      meterVisibility: { showExtraUsage: false, visibleUsageMeters: [] }
    });
    assert.equal(
      hidden[0].windows.some(window => window.key === 'meter:extra_usage'),
      false,
      'the global promptFuel.showExtraUsage opt-out removes the meter everywhere, tabs included'
    );
  });

  it('keeps independent extra usage meters per Claude source when multiple Claude sources are displayed', () => {
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 86_400;
    const localClaude = claudeStateWithExtraUsage([{
      id: 'extra_usage',
      label: 'Extra usage',
      scope: 'model',
      window: { usedPercentage: 15, resetsAtEpochSeconds: reset, sourceKind: 'authenticated', sourceUpdatedEpochMs: now - 60_000 }
    }]);
    const remoteSnap: SnapshotProviderUsageV2 = {
      provider: 'claude',
      sourceLabel: 'Claude Work',
      sevenDayUsedPercent: 50,
      fiveHourUsedPercent: 40,
      stale: false,
      source: 'authenticated',
      sourceConfidence: 'quotaState',
      meters: [{ id: 'extra_usage', label: 'Extra usage', scope: 'model', usedPercent: 85, resetAtEpochSeconds: reset }]
    };
    const remoteClaude = snapshotProviderToDashboardProvider(remoteSnap, 'workstation', true, now - 150 * 60_000);
    const providers = buildUsageProviders({
      states: [localClaude],
      selectedRemoteProviders: [remoteClaude],
      meterVisibility: { showExtraUsage: true, visibleUsageMeters: [] }
    });
    assert.equal(providers.length, 2);
    assert.equal(providers[0].windows.find(w => w.key === 'meter:extra_usage')?.remainingPercent, 85);
    assert.equal(providers[0].windows.find(w => w.key === 'meter:extra_usage')?.health, undefined);
    assert.equal(providers[1].windows.find(w => w.key === 'meter:extra_usage')?.remainingPercent, 15);
    assert.equal(providers[1].windows.find(w => w.key === 'meter:extra_usage')?.health, 'stale');
  });

  it('shows the meter beside its source, and leaves out one that was never used', () => {
    const page = openDashboardPage();
    const meter = (usedPercentage?: number): UsageMeter => ({ id: 'extra_usage', label: 'Extra usage', scope: 'account', window: { usedPercentage } });
    const show = (usedPercentage?: number) => page.show(buildUsageDashboardModel({ states: [claudeStateWithExtraUsage([meter(usedPercentage)])] }));
    show(81);
    page.open('claude');
    assert.match(page.text(), /Claude Extra usage: 19% left/);
    assert.match(page.text(), /7d 65%.* 5h 80%/);
    show(undefined);
    assert.doesNotMatch(page.text(), /Extra usage/);
  });

  it('shows Antigravity pools on their own tab and says that they have no usage history', () => {
    const page = openDashboardPage();
    page.show(buildUsageDashboardModel({ states: [{ ...claudeStateWithExtraUsage(), provider: 'antigravity-gemini' }] }));
    assert.deepEqual(page.tabs(), ['overview', 'antigravity']);
    page.open('antigravity');
    assert.match(page.text(), /AGY Gemini 7d 65%.* 5h 80%/);
    assert.match(page.text(), /Historical usage analytics are not currently available for Antigravity\./);
  });
});
