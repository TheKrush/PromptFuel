import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageOverviewItems, nextDensity } from '../usageOverview';
import type { UsageDashboardProvider } from '../panel/usageDashboardModel';

function provider(overrides: Partial<UsageDashboardProvider> = {}): UsageDashboardProvider {
  return {
    provider: 'claude',
    label: 'Claude',
    stale: false,
    windows: [
      { key: 'sevenDay', label: '7d', remainingPercent: 65, level: 'green', resetIso: new Date(Date.now() + 4 * 86_400_000).toISOString(), available: true },
      { key: 'fiveHour', label: '5h', remainingPercent: 45, level: 'yellow', resetIso: new Date(Date.now() + 2 * 3_600_000).toISOString(), available: true }
    ],
    ...overrides
  };
}

describe('usage overview', () => {
  it('returns no items without providers', () => {
    assert.deepEqual(buildUsageOverviewItems([], 'standard'), []);
  });

  it('sorts sources worst first, keeps configured order on ties, and puts unavailable last', () => {
    const items = buildUsageOverviewItems([
      provider({ label: 'Claude' }),
      provider({ provider: 'codex', label: 'Codex Work', machineLabel: 'workstation' }),
      provider({ label: 'At Risk', windows: [{ key: 'fiveHour', label: '5h', remainingPercent: 10, level: 'red', available: true }] }),
      provider({ label: 'Nothing', windows: [{ key: 'sevenDay', label: '7d', available: false }] })
    ], 'standard');

    const sourceLabels = items.filter(item => item.kind === 'source').map(item => item.label.replace(/^[^\s]+\s/, ''));
    assert.deepEqual(sourceLabels, ['At Risk', 'Claude', 'Codex Work', 'Nothing']);
    assert.equal(items[items.length - 4].kind, 'separator');
    assert.equal(items[items.length - 3].label, 'Refresh Now');
    assert.equal(items[items.length - 2].label, 'Open Dashboard');
    assert.match(items[items.length - 1].label, /Switch density \(next: compact\)/);
  });

  it('describes each window with its remaining percent and stale mark', () => {
    const items = buildUsageOverviewItems([
      provider({
        windows: [
          { key: 'sevenDay', label: '7d', remainingPercent: 65, level: 'green', available: true },
          { key: 'fiveHour', label: '5h', remainingPercent: 45, level: 'yellow', health: 'stale', available: true }
        ]
      })
    ], 'standard');
    assert.equal(items[0].description, '7d 65% \u00B7 5h 45%~');
  });

  it('reports the earliest future reset and credit balances in the detail line', () => {
    const items = buildUsageOverviewItems([
      provider({
        provider: 'codex',
        credits: 1247.5,
        creditsObservedAtEpochMs: Date.now() - 60_000,
        windows: [
          { key: 'sevenDay', label: '7d', remainingPercent: 40, level: 'green', resetIso: new Date(Date.now() + 5 * 86_400_000).toISOString(), available: true },
          { key: 'fiveHour', label: '5h', remainingPercent: 25, level: 'yellow', resetIso: new Date(Date.now() + 3_600_000).toISOString(), available: true }
        ]
      })
    ], 'standard');
    assert.ok(items[0].detail?.includes('Next reset'), `detail carries the next reset: ${items[0].detail}`);
    assert.ok(items[0].detail?.includes('(5h)'), 'the next reset names its window');
    assert.ok(items[0].detail?.includes('1,247cr'), 'fresh credits render without a stale mark');
    assert.ok(!items[0].detail?.includes('~1,247cr'));
  });

  it('marks stale credit balances and stale sources in the detail line', () => {
    const items = buildUsageOverviewItems([
      provider({
        provider: 'codex',
        stale: true,
        credits: 3.25,
        creditsObservedAtEpochMs: Date.now() - 21 * 60_000,
        windows: [{ key: 'fiveHour', label: '5h', remainingPercent: 50, level: 'green', available: true }]
      })
    ], 'standard');
    assert.ok(items[0].detail?.includes('~3cr'), 'stale credits carry the ~ mark');
    assert.ok(items[0].detail?.includes('stale balance'));
    assert.ok(items[0].detail?.includes('stale reading'));
  });

  it('reports unavailable sources honestly', () => {
    const items = buildUsageOverviewItems([
      provider({ label: 'Nothing', windows: [{ key: 'sevenDay', label: '7d', available: false }] })
    ], 'standard');
    assert.equal(items[0].description, 'No quota values reported');
    assert.ok(!items[0].detail?.includes('%'));
  });

  it('cycles density in the documented order', () => {
    assert.equal(nextDensity('standard'), 'compact');
    assert.equal(nextDensity('compact'), 'summary');
    assert.equal(nextDensity('summary'), 'standard');
    assert.equal(nextDensity('unknown' as never), 'standard');
  });
});
