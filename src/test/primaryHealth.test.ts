import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatStatus, quotaIndicatorForRemaining as dot, type FormatOptions } from '../display/format';
import { buildUsageDashboardModel, buildUsageProviders } from '../panel/usageDashboardModel';
import { evaluatePrimaryHealth, type PrimaryQuotaHealth, type PrimaryWindowReading } from '../quota/primaryHealth';
import { buildFuelSidebarModel } from '../sidebar/fuelSidebarModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import { buildRemoteStatusBarItems } from '../statusBarBuild';
import type { LimitWindow, ProviderUsageState } from '../types';
import { buildUsageOverviewItems } from '../usageOverview';
import { openSidebar } from './support/sidebarHarness';

const HOUR = 3_600_000;

/** One primary window: remaining percent, optionally old, or absent, or not offered by the account. */
type Primary = { left: number; stale?: boolean } | 'missing' | 'unsupported';

interface Row {
  name: string;
  sevenDay: Primary;
  fiveHour: Primary;
  state: PrimaryQuotaHealth['state'];
  collapsible: boolean;
  /** Summary segment without its reset countdown. */
  summary: string;
  /** Compact segment. Standard shows the same readings, with the word "missing" for "?". */
  compact: string;
  /** Sidebar headline. */
  headline: string;
}

const ROWS: Row[] = [
  { name: 'both healthy', sevenDay: { left: 100 }, fiveHour: { left: 96 }, state: 'healthy', collapsible: true, summary: `C ${dot(96)}`, compact: `C ${dot(100)}100% \u00B7 ${dot(96)}96%`, headline: '96%' },
  { name: 'exactly at the threshold', sevenDay: { left: 50 }, fiveHour: { left: 80 }, state: 'healthy', collapsible: true, summary: `C ${dot(50)}`, compact: `C ${dot(50)}50% \u00B7 ${dot(80)}80%`, headline: '50%' },
  { name: 'just below the threshold', sevenDay: { left: 49.9 }, fiveHour: { left: 80 }, state: 'at-risk', collapsible: false, summary: `C ${dot(49.9)}50%`, compact: `C ${dot(49.9)}50% \u00B7 ${dot(80)}80%`, headline: '50%' },
  { name: 'exhausted', sevenDay: { left: 0 }, fiveHour: { left: 90 }, state: 'exhausted', collapsible: false, summary: `C ${dot(0)}0%`, compact: `C ${dot(0)}0% \u00B7 ${dot(90)}90%`, headline: '0%' },
  { name: 'stale sibling', sevenDay: { left: 90, stale: true }, fiveHour: { left: 60 }, state: 'healthy', collapsible: false, summary: `C ${dot(60)}60%~`, compact: `C ${dot(90)}90%~ \u00B7 ${dot(60)}60%`, headline: '60% ~' },
  { name: 'stale and exhausted', sevenDay: { left: 0, stale: true }, fiveHour: { left: 90 }, state: 'exhausted', collapsible: false, summary: `C ${dot(0)}0%~`, compact: `C ${dot(0)}0%~ \u00B7 ${dot(90)}90%`, headline: '0% ~' },
  { name: '7d missing', sevenDay: 'missing', fiveHour: { left: 60 }, state: 'healthy', collapsible: false, summary: `C ${dot(60)}60% \u00B7 7d missing`, compact: `C 7d ? \u00B7 ${dot(60)}60%`, headline: '60% \u00B7 7d missing' },
  { name: '5h missing and at risk', sevenDay: { left: 20 }, fiveHour: 'missing', state: 'at-risk', collapsible: false, summary: `C ${dot(20)}20% \u00B7 5h missing`, compact: `C ${dot(20)}20% \u00B7 5h ?`, headline: '20% \u00B7 5h missing' },
  { name: '7d not offered', sevenDay: 'unsupported', fiveHour: { left: 60 }, state: 'healthy', collapsible: true, summary: `C ${dot(60)}`, compact: `C ${dot(60)}60%`, headline: '60%' },
  { name: 'both missing', sevenDay: 'missing', fiveHour: 'missing', state: 'unavailable', collapsible: false, summary: 'C unavailable', compact: 'C unavailable', headline: 'unavailable' }
];

function reading(key: 'sevenDay' | 'fiveHour', value: Primary): PrimaryWindowReading {
  if (value === 'missing') return { key, stale: false };
  if (value === 'unsupported') return { key, stale: false, expected: false };
  return { key, remainingPercent: value.left, stale: value.stale === true };
}

function claude(row: Pick<Row, 'sevenDay' | 'fiveHour'>, extraLeft?: number, extraAgeMs = 0): ProviderUsageState {
  const now = Date.now();
  const observedAt = (value: Primary) => now - (typeof value === 'object' && value.stale ? 2 * HOUR : 0);
  const window = (value: Primary): LimitWindow | undefined => typeof value === 'object'
    ? { usedPercentage: 100 - value.left, sourceKind: 'authenticated', sourceUpdatedEpochMs: observedAt(value) }
    : undefined;
  const observation = (value: Primary) => value === 'missing'
    ? { observation: 'absent' as const, availability: 'unavailable' as const }
    : value === 'unsupported'
      ? { observation: 'unsupported' as const, availability: 'unavailable' as const }
      : { observation: 'valid' as const, availability: 'live' as const, lastLiveEpochMs: observedAt(value) };
  return {
    provider: 'claude',
    sourceKind: 'authenticated',
    authenticatedStatus: 'success',
    lastUpdatedEpochMs: now,
    stale: false,
    sevenDay: window(row.sevenDay),
    fiveHour: window(row.fiveHour),
    authenticatedWindows: { sevenDay: observation(row.sevenDay), fiveHour: observation(row.fiveHour) },
    ...(extraLeft === undefined ? {} : {
      meters: [{ id: 'extra_usage', label: 'Extra usage', scope: 'account' as const, window: { usedPercentage: 100 - extraLeft, sourceKind: 'authenticated' as const, sourceUpdatedEpochMs: now - extraAgeMs } }]
    })
  };
}

const summary = (state: ProviderUsageState, options: Partial<FormatOptions> = {}) =>
  formatStatus([state], { displayMode: 'summary', statusMode: 'remaining', ...options });
const providerFor = (state: ProviderUsageState) => buildUsageProviders({ states: [state] })[0];
const sidebarSource = (state: ProviderUsageState) => buildFuelSidebarModel([providerFor(state)]).sources[0];
const headline = (state: ProviderUsageState) => {
  const page = openSidebar();
  page.show(buildFuelSidebarModel([providerFor(state)]));
  return page.root.one('fuel-summary').textContent;
};
const overview = (state: ProviderUsageState) => buildUsageOverviewItems([providerFor(state)], 'standard')[0];

/** The tooltip line behind the status bar's missing mark. */
const explanation = (label: string, { missing, worst }: PrimaryQuotaHealth) => {
  if (missing.length === 0) return [];
  if (!worst) return [`${label}: unavailable. The latest check succeeded but reported no usable 7d or 5h value.`];
  const [absent, known] = missing[0] === 'sevenDay' ? ['7d', '5h'] : ['5h', '7d'];
  return [`${label}: ${absent} missing. No current ${absent} value is known, so only the ${known} allowance is shown.`];
};

describe('primary quota health', () => {
  for (const row of ROWS) {
    it(`${row.name}: every surface agrees`, () => {
      const health = evaluatePrimaryHealth([reading('fiveHour', row.fiveHour), reading('sevenDay', row.sevenDay)]);
      assert.equal(health.state, row.state);
      assert.equal(health.collapsible, row.collapsible);

      const state = claude(row);
      const status = summary(state);
      assert.equal(status.text, row.summary);
      assert.equal(Boolean(status.providers[0].summaryCollapsed), row.collapsible);
      assert.equal(formatStatus([state], { displayMode: 'compact', statusMode: 'remaining' }).text, row.compact);
      const standard = formatStatus([state], { displayMode: 'standard', statusMode: 'remaining' });
      assert.equal(standard.text, row.compact.replace(/^C /, 'Claude ').replace('?', 'missing'));
      assert.deepEqual(standard.tooltip.match(/^Claude: .*(?:missing|unavailable)\..*$/mg) ?? [], explanation('Claude', health));
      assert.doesNotMatch(standard.tooltip, /data is incomplete/);
      assert.equal(headline(state), row.headline);
      assert.equal(overview(state).label, `${dot(health.worst?.remainingPercent)} Claude`);
      const missing = health.missing.length === 1 ? /7d missing|5h missing/ : undefined;
      if (missing) assert.match(overview(state).description!, missing);
      else assert.doesNotMatch(overview(state).description!, /missing/);
    });
  }

  it('treats a window that is turned off like one the account does not have', () => {
    const row = ROWS.find(entry => entry.name === '7d not offered')!;
    const state = claude(row);
    state.authenticatedWindows!.sevenDay!.observation = 'disabled';
    assert.equal(summary(state).text, row.summary);
    assert.equal(formatStatus([state], { displayMode: 'compact', statusMode: 'remaining' }).text, row.compact);
    assert.equal(headline(state), row.headline);
  });

  it('gives an imported source the same result wherever a snapshot can carry the same readings', () => {
    for (const row of ROWS) {
      const values = [row.sevenDay, row.fiveHour];
      // A snapshot has one age for both windows.
      if (values.some(value => typeof value === 'object' && value.stale)) continue;
      const used = (value: Primary) => typeof value === 'object' ? 100 - value.left : undefined;
      const notOfferedWindows = values.flatMap((value, index) => value === 'unsupported' ? [['7d', '5h'][index]] : []);
      const usage = { provider: 'claude' as const, sevenDayUsedPercent: used(row.sevenDay), fiveHourUsedPercent: used(row.fiveHour), notOfferedWindows };
      const snapshot = { schemaVersion: 1, machineLabel: 'box', generatedAtEpochMs: Date.now(), providerUsage: [usage] };
      const segment = (displayMode: FormatOptions['displayMode']) => buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: false } as never], ['box/claude'], {}, displayMode,
        { 'box/claude': { enabled: true, label: 'Claude box', shortLabel: 'C', statusBar: true } })[0];
      assert.equal(segment('summary').text, row.summary, row.name);
      assert.equal(segment('compact').text, row.compact, row.name);
      assert.equal(segment('standard').text, row.compact.replace(/^C /, 'Claude box ').replace('?', 'missing'), row.name);
      const { tooltip } = formatStatus([], { displayMode: 'compact', statusMode: 'remaining' }, [segment('compact')]);
      const health = evaluatePrimaryHealth([reading('fiveHour', row.fiveHour), reading('sevenDay', row.sevenDay)]);
      assert.deepEqual(tooltip.match(/^Claude box: .*$/mg) ?? [], health.worst ? explanation('Claude box', health) : [], `${row.name}; a snapshot does not say whether the other machine's check succeeded`);
      const imported = buildFuelSidebarModel([snapshotProviderToDashboardProvider(usage as never, 'box', false, Date.now())]).sources[0];
      const local = sidebarSource(claude(row));
      assert.deepEqual(
        [imported.available, imported.summaryRemainingPercent, imported.summaryLevel, imported.summaryMissing],
        [local.available, local.summaryRemainingPercent, local.summaryLevel, local.summaryMissing], row.name);
    }
  });

  it('treats unusable numbers as missing and clamps the rest', () => {
    const health = (sevenDay: number, fiveHour: number) => evaluatePrimaryHealth([
      { key: 'sevenDay', remainingPercent: sevenDay, stale: false }, { key: 'fiveHour', remainingPercent: fiveHour, stale: false }]);
    assert.deepEqual(health(Number.NaN, 70).missing, ['sevenDay']);
    assert.equal(health(-5, 70).state, 'exhausted');
    assert.equal(health(-5, 70).worst?.remainingPercent, 0);
    assert.equal(health(140, 120).worst?.remainingPercent, 100);
    assert.equal(health(70, 70).worst?.key, 'sevenDay', '7d wins ties');
    assert.deepEqual(evaluatePrimaryHealth([]), { state: 'unavailable', stale: false, missing: ['sevenDay', 'fiveHour'], collapsible: false });
  });
});

describe('extra usage beside primary health', () => {
  it('never changes health, severity, headline, order or collapse', () => {
    for (const row of ROWS) {
      const facts = (extraLeft: number | undefined, options: Partial<FormatOptions>) => {
        const state = claude(row, extraLeft);
        const status = summary(state, options);
        const items = buildUsageOverviewItems([
          { provider: 'codex', label: 'Reference', stale: false, windows: [{ key: 'sevenDay', label: '7d', remainingPercent: 45, available: true }, { key: 'fiveHour', label: '5h', remainingPercent: 45, available: true }] },
          providerFor(state)
        ], 'standard');
        return [status.severity, status.providers[0].summaryCollapsed, status.text.replace(/ \u00B7 Extra .*/, ''), headline(state), items[0].label, items[1].label];
      };
      const baseline = facts(undefined, {});
      for (const extraLeft of [0, 19, 80, 100]) {
        for (const options of [{}, { compactShowExtraUsage: false }, { meterVisibility: { showExtraUsage: false, visibleUsageMeters: [] } }]) {
          assert.deepEqual(facts(extraLeft, options), baseline, `${row.name}, extra ${extraLeft}, ${JSON.stringify(options)}`);
        }
      }
    }
  });

  it('states the meter as a plain suffix, including when it is used up', () => {
    const healthy = { sevenDay: { left: 100 }, fiveHour: { left: 96 } };
    const cases: Array<[ProviderUsageState, string]> = [
      [claude(healthy, 19), `C ${dot(96)} \u00B7 Extra 19%`],
      [claude(healthy, 0), `C ${dot(96)} \u00B7 Extra 0%`],
      [claude(healthy, 100), `C ${dot(96)}`],
      [claude(healthy, 19, 2 * HOUR), `C ${dot(96)} \u00B7 Extra 19%~`],
      [claude({ sevenDay: { left: 0 }, fiveHour: { left: 90 } }, 80), `C ${dot(0)}0% \u00B7 Extra 80%`],
      [claude({ sevenDay: 'missing', fiveHour: { left: 60 } }, 80), `C ${dot(60)}60% \u00B7 7d missing \u00B7 Extra 80%`],
      [claude({ sevenDay: 'missing', fiveHour: 'missing' }, 80), 'C unavailable \u00B7 Extra 80%']
    ];
    for (const [state, text] of cases) assert.equal(summary(state).text, text);
    assert.equal(summary(claude(healthy, 19)).severity, 'normal');
    assert.equal(summary(claude(healthy, 19), { statusMode: 'used' }).text, `C ${dot(96)} \u00B7 Extra 81%`);
    assert.equal(summary(claude(healthy, 19), { compactShowExtraUsage: false }).text, `C ${dot(96)}`);
    assert.equal(summary(claude(healthy, 19), { meterVisibility: { showExtraUsage: false, visibleUsageMeters: [] } }).text, `C ${dot(96)}`);
  });

  it('keeps the reset countdown of the worst window in the segment', () => {
    const state = claude({ sevenDay: { left: 80 }, fiveHour: { left: 10 } }, 50);
    state.fiveHour!.resetsAtEpochSeconds = (Date.now() + 2 * HOUR + 30_000) / 1000;
    assert.match(summary(state).text, new RegExp(`^C 2h\\S* ?\\S*${dot(10)}10% \u00B7 Extra 50%$`));
  });

  it('does not add other meters or a non-Claude meter to the summary', () => {
    const state = claude({ sevenDay: { left: 100 }, fiveHour: { left: 96 } });
    state.meters = [{ id: 'other', label: 'Other', scope: 'account', window: { usedPercentage: 95 } }];
    assert.equal(summary(state, { meterVisibility: { showExtraUsage: true, visibleUsageMeters: ['*'] } }).text, `C ${dot(96)}`);
  });

  it('keeps the meter row when the subscription windows are unknown, without a healthy headline', () => {
    const state = claude({ sevenDay: 'missing', fiveHour: 'missing' }, 80);
    assert.match(formatStatus([state], { displayMode: 'compact', statusMode: 'remaining' }).text, /^C unavailable \u00B7 .*80%$/);
    const page = openSidebar();
    page.show(buildFuelSidebarModel([providerFor(state)]));
    assert.equal(page.root.one('fuel-summary').textContent, 'unavailable');
    assert.equal(page.root.all('fuel-unavailable').length, 0, 'a listed meter is a reported value');
    assert.ok(page.root.all('fuel-window').some(row => row.textContent.includes('80%')));
    assert.match(overview(state).description!, /^7d, 5h missing \u00B7 Extra usage 80%$/);
  });

  it('does not call a window that the account lacks a problem in the dashboard', () => {
    const state = claude({ sevenDay: { left: 60 }, fiveHour: 'unsupported' });
    const window = buildUsageDashboardModel({ states: [state] }).providers[0].windows.find(entry => entry.key === 'fiveHour');
    assert.equal(window?.health, undefined);
    assert.equal(window?.healthDetail, undefined);
    assert.match(JSON.stringify(window?.source), /does not have a 5h limit/);

    const imported = (notOfferedWindows?: string[]) => snapshotProviderToDashboardProvider(
      { provider: 'claude', sevenDayUsedPercent: 40, notOfferedWindows } as never, 'box', false, Date.now()).windows.find(entry => entry.key === 'fiveHour')?.health;
    assert.equal(imported(['5h']), undefined);
    assert.equal(imported(), 'missing');
  });

  it('takes the next reset from the subscription windows only', () => {
    const state = claude({ sevenDay: { left: 80 }, fiveHour: { left: 70 } }, 40);
    state.sevenDay!.resetsAtEpochSeconds = (Date.now() + 50 * HOUR) / 1000;
    state.meters![0].window.resetsAtEpochSeconds = (Date.now() + HOUR) / 1000;
    assert.match(overview(state).detail!, /\(7d\)/);
  });

  it('does not let a live meter hide stale subscription windows on the dashboard', () => {
    const state = { ...claude({ sevenDay: { left: 80, stale: true }, fiveHour: { left: 70, stale: true } }, 40), stale: true };
    assert.equal(providerFor(state).stale, true);
  });
});
