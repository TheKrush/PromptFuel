import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildUsageProviders } from '../panel/usageDashboardModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import type { SnapshotProviderUsageV2 } from '../snapshot/types';
import type { ProviderUsageState, UsageMeter } from '../types';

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

  it('renders visible meter windows inside each source glance group through the shared gauge path', () => {
    // Rendering contract, in the source-reading style of dashboardPublish.test.ts: each source's
    // extra-usage meter strip is contained inside its own usage-glance-group so multiple Claude
    // accounts never produce ambiguous meter ownership.
    const js = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'promptFuelPanel.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'promptFuelPanel.css'), 'utf8');
    assert.ok(js.includes('renderGlanceRowWithMeters'), 'the glance list renders meter strips');
    assert.ok(js.includes('usage-glance-group'), 'each source row and meter strip share a glance group container');
    assert.ok(js.includes('usage-glance-meter-row'), 'the strip has its compact full-width layout class');
    assert.ok(css.includes('.usage-glance-group{'), 'CSS defines the subgrid group container');
    const stripBody = js.slice(js.indexOf('function renderGlanceRowWithMeters'), js.indexOf('function renderGlanceRowWithMeters') + 500);
    assert.ok(
      stripBody.includes("renderGauge(w, w.label)"),
      'the strip reuses the Overview gauge renderer instead of duplicating meter rendering'
    );
    assert.ok(
      stripBody.includes("w.key !== 'sevenDay' && w.key !== 'fiveHour'"),
      'meter selection matches the Overview reserve predicate'
    );
  });
});
