import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildUsageProviders } from '../panel/usageDashboardModel';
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

  it('renders visible meter windows on provider-tab glance rows through the shared gauge path', () => {
    // Rendering contract, in the source-reading style of dashboardPublish.test.ts: the Claude tab
    // previously dropped everything beyond 7d/5h, so extra usage showed only on the Overview.
    const js = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'promptFuelPanel.js'), 'utf8');
    assert.ok(js.includes('renderGlanceRowWithMeters'), 'the glance list renders meter strips');
    assert.ok(js.includes('usage-glance-meter-row'), 'the strip has its compact full-width layout class');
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
