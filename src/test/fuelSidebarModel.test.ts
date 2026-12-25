import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFuelSidebarModel, filterSidebarProviders, parseFuelSidebarCommand } from '../sidebar/fuelSidebarModel';
import { buildUsageProviders, type UsageDashboardProvider } from '../panel/usageDashboardModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import { KNOWN_PROVIDERS } from '../types';

function provider(overrides: Partial<UsageDashboardProvider> = {}): UsageDashboardProvider {
  return {
    provider: 'claude',
    label: 'Claude',
    stale: false,
    windows: [
      { key: 'sevenDay', label: '7d', remainingPercent: 65, level: 'green', resetLabel: 'in 4d', resetIso: new Date(Date.now() + 4 * 86_400_000).toISOString(), available: true },
      { key: 'fiveHour', label: '5h', remainingPercent: 45, level: 'yellow', resetLabel: 'in 2h', resetIso: new Date(Date.now() + 2 * 3_600_000).toISOString(), available: true }
    ],
    ...overrides
  };
}

describe('fuel sidebar model', () => {
  it('maps a local source with aliases, windows, and a worst-window summary', () => {
    const sources = buildFuelSidebarModel([provider({ label: 'Claude Pro' })]).sources;
    assert.equal(sources.length, 1);
    const source = sources[0];
    assert.equal(source.id, 'claude');
    assert.equal(source.kind, 'local');
    assert.equal(source.label, 'Claude Pro');
    assert.equal(source.available, true);
    assert.equal(source.summaryRemainingPercent, 45);
    assert.equal(source.summaryLevel, 'yellow');
    assert.equal(source.windows.length, 2);
    const sevenDay = source.windows.find(window => window.key === 'sevenDay')!;
    assert.equal(sevenDay.remainingPercent, 65);
    assert.equal(sevenDay.level, 'green');
    assert.equal(sevenDay.stale, false);
    assert.equal(sevenDay.missing, false);
    assert.equal(sevenDay.resetLabel, 'in 4d');
    assert.ok(sevenDay.resetIso);
  });

  it('keeps imported sources distinct with machine-scoped ids', () => {
    const sources = buildFuelSidebarModel([
      provider({ provider: 'codex', label: 'Codex Work', machineLabel: 'workstation' }),
      provider({ provider: 'codex', label: 'Codex' })
    ]).sources;
    assert.equal(sources[0].id, 'workstation/codex');
    assert.equal(sources[0].kind, 'remote');
    assert.equal(sources[0].label, 'Codex Work');
    assert.equal(sources[1].id, 'codex');
    assert.equal(sources[1].kind, 'local');
  });

  it('marks stale and missing windows without fabricating values', () => {
    const sources = buildFuelSidebarModel([provider({
      windows: [
        { key: 'sevenDay', label: '7d', remainingPercent: 80, level: 'blue', health: 'stale', available: true },
        { key: 'fiveHour', label: '5h', available: false, health: 'missing' }
      ]
    })]).sources;
    const windows = sources[0].windows;
    assert.equal(windows[0].stale, true);
    assert.equal(windows[0].missing, false);
    assert.equal(windows[1].stale, false);
    assert.equal(windows[1].missing, true);
    assert.equal(windows[1].remainingPercent, undefined);
    assert.equal(sources[0].available, true, 'one usable window keeps the source available');
    assert.equal(sources[0].summaryRemainingPercent, 80);
  });

  it('reports a fully unavailable source honestly', () => {
    const sources = buildFuelSidebarModel([provider({
      windows: [
        { key: 'sevenDay', label: '7d', available: false },
        { key: 'fiveHour', label: '5h', available: false }
      ]
    })]).sources;
    assert.equal(sources[0].available, false);
    assert.equal(sources[0].summaryRemainingPercent, undefined);
    assert.equal(sources[0].summaryLevel, undefined);
  });

  it('carries credit balances with their own freshness observation', () => {
    const fresh = buildFuelSidebarModel([provider({
      provider: 'codex',
      credits: 1247.5,
      creditsObservedAtEpochMs: Date.now() - 60_000
    })]).sources;
    assert.equal(fresh[0].credits?.balance, 1247.5);
    assert.equal(fresh[0].credits?.stale, false);
    assert.ok(fresh[0].credits?.observedAtIso);

    const aged = buildFuelSidebarModel([provider({
      provider: 'codex',
      credits: 3.25,
      creditsObservedAtEpochMs: Date.now() - 21 * 60_000
    })]).sources;
    assert.equal(aged[0].credits?.stale, true, 'a known balance past the threshold is marked, not hidden');

    const unknownAge = buildFuelSidebarModel([provider({ provider: 'codex', credits: 5 })]).sources;
    assert.equal(unknownAge[0].credits?.stale, true, 'a balance without an observation time is never guessed fresh');

    const none = buildFuelSidebarModel([provider({ provider: 'codex' })]).sources;
    assert.equal(none[0].credits, undefined);
  });

  it('passes usage meters such as Claude extra usage through as windows', () => {
    const sources = buildFuelSidebarModel([provider({
      windows: [
        { key: 'sevenDay', label: '7d', remainingPercent: 90, level: 'blue', available: true },
        { key: 'fiveHour', label: '5h', remainingPercent: 80, level: 'green', available: true },
        { key: 'meter:extra_usage', label: 'Extra usage', remainingPercent: 5, level: 'red', available: true }
      ]
    })]).sources;
    const extra = sources[0].windows.find(window => window.key === 'meter:extra_usage')!;
    assert.equal(extra.label, 'Extra', 'the meter row is shortened for narrow sidebar widths');
    assert.equal(extra.fullLabel, 'Extra usage');
    assert.equal(extra.remainingPercent, 5);
    assert.equal(sources[0].summaryRemainingPercent, 80, 'the headline is the worst subscription window');
    assert.equal(sources[0].summaryLevel, 'green');
  });

  it('preserves provider order and renders an empty model', () => {
    assert.deepEqual(buildFuelSidebarModel([]).sources, []);
    const sources = buildFuelSidebarModel([provider({ label: 'A' }), provider({ provider: 'codex', label: 'B' })]).sources;
    assert.deepEqual(sources.map(source => source.label), ['A', 'B']);
  });

  it('keeps the failure wording and the time of the last good reading', () => {
    const iso = new Date(Date.now() - 5 * 60_000).toISOString();
    const failure = { cause: 'token_expired' as const, label: 'Waiting', detail: 'Why it waits.' };
    const [source] = buildFuelSidebarModel([provider({ failure, error: 'raw text', lastUpdatedIso: iso, stale: true })]).sources;
    assert.equal(source.failureLabel, 'Waiting');
    assert.equal(source.failureDetail, 'Why it waits.');
    assert.equal(source.unavailableDetail, undefined);
    assert.equal(source.lastUpdatedIso, iso);
    assert.equal(source.stale, true);
  });

  it('explains an empty source without calling it a failure', () => {
    const [source] = buildFuelSidebarModel([provider({ error: 'No local state yet.' })]).sources;
    assert.equal(source.failureLabel, undefined);
    assert.equal(source.unavailableDetail, 'No local state yet.');
  });

  it('shortens the Extra usage row label to Extra with the full label kept for hover', () => {
    const sources = buildFuelSidebarModel([provider({
      windows: [
        { key: 'sevenDay', label: '7d', remainingPercent: 70, level: 'green', available: true },
        { key: 'meter:extra_usage', label: 'Extra usage', remainingPercent: 40, level: 'yellow', available: true }
      ]
    })]).sources;
    const extra = sources[0].windows.find(window => window.key === 'meter:extra_usage')!;
    assert.equal(extra.label, 'Extra', 'the row label is shortened for narrow widths');
    assert.equal(extra.fullLabel, 'Extra usage', 'the full description survives for hover');
    const ordinary = sources[0].windows.find(window => window.key === 'sevenDay')!;
    assert.equal(ordinary.label, '7d');
    assert.equal(ordinary.fullLabel, undefined, 'ordinary labels are not annotated');
  });

  it('shortens every real-world extra usage label variant, not just the exact test string', () => {
    // Regression for the A3 acceptance defect: the live meter's label differs in casing/spacing
    // from 'Extra usage', so an exact match left the row truncating at narrow widths. Identity
    // must follow the shared isExtraUsageMeter rule (normalized id or label).
    for (const label of ['Extra Usage', 'EXTRA  usage', 'extra usage']) {
      const sources = buildFuelSidebarModel([provider({
        windows: [{ key: 'meter:other-id', label, remainingPercent: 40, level: 'yellow', available: true }]
      })]).sources;
      assert.equal(sources[0].windows[0].label, 'Extra', `label variant ${label} shortens`);
      assert.equal(sources[0].windows[0].fullLabel, label, 'the original label survives for hover');
    }
    const byMeterId = buildFuelSidebarModel([provider({
      windows: [{ key: 'meter:extra_usage', label: 'Whatever the provider named it', remainingPercent: 40, level: 'yellow', available: true }]
    })]).sources;
    assert.equal(byMeterId[0].windows[0].label, 'Extra', 'the normalized meter id identifies the row regardless of label');
    const notExtra = buildFuelSidebarModel([provider({
      windows: [{ key: 'meter:other-id', label: 'Some other meter', remainingPercent: 40, level: 'yellow', available: true }]
    })]).sources;
    assert.equal(notExtra[0].windows[0].label, 'Some other meter', 'unrelated meters are never shortened');
  });

  it('carries the showSourceTags flag with a shown-by-default experience', () => {
    const shown = buildFuelSidebarModel([provider()]);
    assert.equal(shown.showSourceTags, true, 'tags render by default');
    const hidden = buildFuelSidebarModel([provider()], { showSourceTags: false });
    assert.equal(hidden.showSourceTags, false, 'an explicit opt-out hides the tags');
  });

  it('filters Fuel sidebar providers independently without affecting shared providers', () => {
    const shared = [
      provider({ provider: 'claude', label: 'Claude' }),
      provider({ provider: 'codex', label: 'Codex Work', machineLabel: 'workstation' })
    ];
    const filtered = filterSidebarProviders(shared, {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true, sidebar: false },
      'workstation/codex': { enabled: true, label: 'Codex Work', shortLabel: 'XW', statusBar: true }
    });
    assert.deepEqual(filtered.map(item => item.label), ['Codex Work']);
    assert.equal(shared.length, 2, 'shared provider list for other surfaces such as Usage Overview is untouched');
  });

  it('preserves reset countdowns for imported snapshot sources and Antigravity pools equally', () => {
    const now = Date.now();
    const futureReset = Math.floor(now / 1000) + 7_200;
    const remoteCodex = snapshotProviderToDashboardProvider(
      {
        provider: 'codex',
        sourceLabel: 'Codex Work',
        sevenDayUsedPercent: 30,
        fiveHourUsedPercent: 45,
        sevenDayResetAtEpochSeconds: futureReset + 86_400,
        fiveHourResetAtEpochSeconds: futureReset,
        stale: false,
        source: 'authenticated',
        sourceConfidence: 'quotaState'
      },
      'workstation',
      false,
      now - 60_000
    );
    const [agyProvider] = buildUsageProviders({
      states: [{
        provider: 'antigravity-gemini',
        sevenDay: { usedPercentage: 8, resetsAtEpochSeconds: futureReset + 86_400, sourceKind: 'authenticated', sourceUpdatedEpochMs: now - 30_000 },
        fiveHour: { usedPercentage: 7, sourceKind: 'authenticated', sourceUpdatedEpochMs: now - 30_000 },
        lastUpdatedEpochMs: now - 30_000
      }],
      enabledProviders: ['antigravity-gemini'],
      normalizedSources: {
        ...KNOWN_PROVIDERS,
        'antigravity-gemini': { ...KNOWN_PROVIDERS['antigravity-gemini'], enabled: true }
      }
    });

    const sidebar = buildFuelSidebarModel([remoteCodex, agyProvider]);
    assert.match(sidebar.sources[0].windows.find(w => w.key === 'fiveHour')?.resetLabel ?? '', /^in /);
    assert.ok(sidebar.sources[0].windows.find(w => w.key === 'fiveHour')?.resetIso);
    assert.match(sidebar.sources[1].windows.find(w => w.key === 'sevenDay')?.resetLabel ?? '', /^in /);
    assert.equal(sidebar.sources[1].windows.find(w => w.key === 'fiveHour')?.resetLabel, undefined, 'missing reset time is not fabricated');
  });

  it('preserves last-known-valid readings, observation timestamp, staleness, and recovery across failures', () => {
    const t0 = 1_770_000_000_000;
    const reset = Math.floor((t0 + 3_600_000) / 1000);
    const enabledSources = {
      ...KNOWN_PROVIDERS,
      'antigravity-gemini': { ...KNOWN_PROVIDERS['antigravity-gemini'], enabled: true }
    };
    const okState = {
      provider: 'antigravity-gemini' as const,
      sevenDay: { usedPercentage: 10, resetsAtEpochSeconds: reset + 86_400, sourceKind: 'authenticated' as const, sourceUpdatedEpochMs: t0 },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset, sourceKind: 'authenticated' as const, sourceUpdatedEpochMs: t0 },
      lastUpdatedEpochMs: t0
    };
    const failedFresh = {
      ...okState,
      stale: false,
      authenticatedStatus: 'network_error' as const,
      authenticatedError: 'Antigravity CLI timed out.',
      error: 'Antigravity CLI timed out.'
    };
    const failedStale = {
      ...failedFresh,
      stale: true
    };
    const recovered = {
      ...okState,
      fiveHour: { usedPercentage: 25, resetsAtEpochSeconds: reset, sourceKind: 'authenticated' as const, sourceUpdatedEpochMs: t0 + 1_800_000 },
      sevenDay: { usedPercentage: 12, resetsAtEpochSeconds: reset + 86_400, sourceKind: 'authenticated' as const, sourceUpdatedEpochMs: t0 + 1_800_000 },
      lastUpdatedEpochMs: t0 + 1_800_000,
      stale: false
    };

    const makeSidebar = (state: typeof okState | typeof failedFresh, now: number) => buildFuelSidebarModel(
      buildUsageProviders({ states: [state], enabledProviders: ['antigravity-gemini'], normalizedSources: enabledSources }),
      { nowEpochMs: new Date(now) }
    ).sources[0];

    const s1 = makeSidebar(failedFresh, t0 + 60_000);
    assert.equal(s1.available, true);
    assert.equal(s1.failureLabel, 'Refresh failed');
    assert.equal(s1.lastUpdatedIso, new Date(t0).toISOString(), 'failed refresh keeps last successful timestamp');
    assert.equal(s1.stale, false);
    assert.equal(s1.windows.find(w => w.key === 'fiveHour')?.remainingPercent, 80);

    const s2 = makeSidebar(failedStale, t0 + 1_800_000);
    assert.equal(s2.stale, true, 'retained observation becomes stale under B1 freshness rules');
    assert.equal(s2.lastUpdatedIso, new Date(t0).toISOString());

    const s3 = makeSidebar(recovered, t0 + 1_805_000);
    assert.equal(s3.failureLabel, undefined, 'recovery clears the failure and restores the normal footer');
    assert.equal(s3.stale, false);
    assert.equal(s3.lastUpdatedIso, new Date(t0 + 1_800_000).toISOString());
    assert.equal(s3.windows.find(w => w.key === 'fiveHour')?.remainingPercent, 75);
  });
});

describe('fuel sidebar command validation', () => {
  it('accepts only the three known commands', () => {
    assert.equal(parseFuelSidebarCommand({ command: 'refresh' }), 'refresh');
    assert.equal(parseFuelSidebarCommand({ command: 'openDashboard' }), 'openDashboard');
    assert.equal(parseFuelSidebarCommand({ command: 'openSettings' }), 'openSettings');
    assert.equal(parseFuelSidebarCommand({ command: 'nope', value: 'x' }), undefined);
    assert.equal(parseFuelSidebarCommand('refresh'), undefined);
    assert.equal(parseFuelSidebarCommand(undefined), undefined);
    assert.equal(parseFuelSidebarCommand({}), undefined);
  });
});
