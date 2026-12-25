import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatStatus, quotaIndicatorForRemaining, type FormatOptions } from '../display/format';
import { getEnabledProvidersFromSources, resolveSourcesFromRaw } from '../configSources';
import { buildRemoteStatusBarItems } from '../statusBarBuild';
import type { ValidatedSnapshot } from '../snapshot/readMachineSnapshots';
import type { ProviderName, ProviderUsageState } from '../types';

function makeSnapshot(
  machineLabel = 'WATCHER',
  provider: 'claude' | 'codex' = 'codex',
  sevenDayUsedPercent = 35,
  fiveHourUsedPercent = 100
): ValidatedSnapshot {
  return {
    snapshot: {
      schemaVersion: 1,
      writerVersion: '0.9.0',
      generatedAtEpochMs: Date.now(),
      machineLabel,
      providerUsage: [{
        provider,
        sourceLabel: 'Codex',
        sevenDayUsedPercent,
        fiveHourUsedPercent,
        sevenDayResetAtEpochSeconds: 1_900_000_000,
        fiveHourResetAtEpochSeconds: 1_800_000_000,
        lastUpdatedEpochMs: Date.now(),
        stale: false,
        source: 'authenticated',
        sourceConfidence: 'quotaState',
      }],
    },
    filePath: '/fake/snapshot.json',
    stale: false,
  };
}

const emptyAliasMap: Record<string, string> = {};

function compactOptions(): FormatOptions {
  return {
    displayMode: 'compact',
    statusMode: 'remaining'
  };
}

function makeLocalState(provider: ProviderName, sevenDayUsedPercent: number, fiveHourUsedPercent: number): ProviderUsageState {
  return {
    provider,
    sevenDay: { usedPercentage: sevenDayUsedPercent },
    fiveHour: { usedPercentage: fiveHourUsedPercent }
  };
}

describe('formatStatus window availability', () => {
  it('omits a missing local window while retaining a genuine observed 100 percent window', () => {
    const partial = formatStatus([{
      provider: 'codex',
      sevenDay: { usedPercentage: 66 },
      authenticatedWindows: {
        sevenDay: { observation: 'valid', availability: 'live', lastLiveEpochMs: Date.now() },
        fiveHour: { observation: 'absent', availability: 'unavailable' }
      }
    }], compactOptions());

    assert.match(partial.text, /34%/);
    assert.doesNotMatch(partial.text, /100%|5h|\u2014/);
    assert.doesNotMatch(partial.text, /\u00B7\s*$/);

    const genuineFull = formatStatus([{
      provider: 'codex',
      fiveHour: { usedPercentage: 0 },
      authenticatedWindows: {
        fiveHour: { observation: 'valid', availability: 'live', lastLiveEpochMs: Date.now() }
      }
    }], compactOptions());

    assert.match(genuineFull.text, /100%/);
  });

  it('renders the existing provider-level unavailable text without empty window placeholders', () => {
    const result = formatStatus([{
      provider: 'codex',
      authenticatedWindows: {
        sevenDay: { observation: 'absent', availability: 'unavailable' },
        fiveHour: { observation: 'absent', availability: 'unavailable' }
      }
    }], compactOptions());

    assert.equal(result.text, 'X unavailable');
    assert.doesNotMatch(result.text, /%|\u2014|\u00B7/);
    assert.match(result.tooltip, /\| Codex \| 7d [^\n]*\| \u2014 \|/);
    assert.match(result.tooltip, /\| Codex \| 5h [^\n]*\| \u2014 \|/);
  });
});

describe('buildRemoteStatusBarItems', () => {
  it('builds imported source quota data from normalizedSources in compact mode', () => {
    const items = buildRemoteStatusBarItems(
      [makeSnapshot('WATCHER', 'codex', 35, 78)],
      ['WATCHER/codex'],
      emptyAliasMap,
      'compact',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].provider, 'codex');
    assert.match(items[0].text, /^XW /);
    assert.equal(items[0].severity, 'normal');
    assert.deepEqual(items[0].remoteQuotaData, {
      label: 'Codex \u00B7 WATCHER',
      provider: 'codex',
      openAiCredits: undefined,
      sevenDayRemainingPercent: 65,
      fiveHourRemainingPercent: 22,
      sevenDayResetEpochSeconds: 1_900_000_000,
      fiveHourResetEpochSeconds: 1_800_000_000,
      stale: false,
      snapshotAgeLabel: items[0].remoteQuotaData?.snapshotAgeLabel
    });
  });

  it('builds imported source quota data from normalizedSources in standard mode', () => {
    const items = buildRemoteStatusBarItems(
      [makeSnapshot('WATCHER', 'codex', 35, 78)],
      ['WATCHER/codex'],
      emptyAliasMap,
      'standard',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].provider, 'codex');
    assert.match(items[0].text, /^Codex \u00B7 WATCHER /);
    assert.equal(items[0].remoteQuotaData?.label, 'Codex \u00B7 WATCHER');
    assert.equal(items[0].remoteQuotaData?.sevenDayRemainingPercent, 65);
    assert.equal(items[0].remoteQuotaData?.fiveHourRemainingPercent, 22);
    assert.equal(items[0].remoteQuotaData?.sevenDayResetEpochSeconds, 1_900_000_000);
    assert.equal(items[0].remoteQuotaData?.fiveHourResetEpochSeconds, 1_800_000_000);
    assert.equal(items[0].remoteQuotaData?.stale, false);
  });

  it('keeps WATCHER quota values but omits a missing reset countdown', () => {
    const snapshot = makeSnapshot('WATCHER', 'codex', 35, 78);
    snapshot.snapshot.providerUsage![0].fiveHourResetAtEpochSeconds = undefined;

    const items = buildRemoteStatusBarItems(
      [snapshot],
      ['WATCHER/codex'],
      emptyAliasMap,
      'standard',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].remoteQuotaData?.sevenDayRemainingPercent, 65);
    assert.equal(items[0].remoteQuotaData?.fiveHourRemainingPercent, 22);
    assert.equal(items[0].remoteQuotaData?.fiveHourResetEpochSeconds, undefined);
    assert.match(items[0].text, /22%/);
    assert.doesNotMatch(items[0].text, /\?/);
  });

  it('omits a missing WATCHER window without leaving a separator', () => {
    const snapshot = makeSnapshot('WATCHER', 'codex', 35, 78);
    snapshot.snapshot.providerUsage![0].fiveHourUsedPercent = undefined;
    snapshot.snapshot.providerUsage![0].fiveHourResetAtEpochSeconds = undefined;

    const items = buildRemoteStatusBarItems(
      [snapshot],
      ['WATCHER/codex'],
      emptyAliasMap,
      'compact',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items.length, 1);
    assert.match(items[0].text, /65%/);
    assert.doesNotMatch(items[0].text, /22%|\u00B7\s*$/);
    assert.equal(items[0].remoteQuotaData?.fiveHourRemainingPercent, undefined);
  });

  it('uses fallback source label when sourceId is missing from normalizedSources', () => {
    const items = buildRemoteStatusBarItems(
      [makeSnapshot('WATCHER', 'codex', 35, 78)],
      ['WATCHER/codex'],
      { WATCHER: 'WatchTower' },
      'compact'
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].provider, 'codex');
    assert.equal(items[0].remoteQuotaData?.label, 'Codex WatchTower');
    assert.equal(items[0].remoteQuotaData?.sevenDayRemainingPercent, 65);
    assert.equal(items[0].remoteQuotaData?.fiveHourRemainingPercent, 22);
  });

  it('omits unselected imported sources', () => {
    const items = buildRemoteStatusBarItems(
      [
        makeSnapshot('WATCHER', 'codex', 35, 78),
        makeSnapshot('PHOENIX', 'codex', 31, 75)
      ],
      ['PHOENIX/codex'],
      emptyAliasMap,
      'compact',
      {
        'WATCHER/codex': { enabled: true, label: 'CodexW', shortLabel: 'XW', statusBar: true },
        'PHOENIX/codex': { enabled: true, label: 'CodexP', shortLabel: 'XP', statusBar: true }
      }
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].remoteQuotaData?.label, 'CodexP');
    assert.equal(items[0].remoteQuotaData?.sevenDayRemainingPercent, 69);
    assert.equal(items[0].remoteQuotaData?.fiveHourRemainingPercent, 25);
  });

  it('keeps explicit local and imported sources separate', () => {
    const sources = resolveSourcesFromRaw({
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true },
      'PHOENIX/claude': { enabled: true, label: 'ClaudeP', shortLabel: 'CP', statusBar: true },
      'PHOENIX/codex': { enabled: true, label: 'CodexP', shortLabel: 'XP', statusBar: true }
    });
    const enabledProviders = getEnabledProvidersFromSources(sources);
    const localStates = enabledProviders.map(provider => makeLocalState(provider, 31, 0));
    const remoteItems = buildRemoteStatusBarItems(
      [
        makeSnapshot('PHOENIX', 'claude', 35, 78),
        makeSnapshot('PHOENIX', 'codex', 31, 75)
      ],
      ['PHOENIX/claude', 'PHOENIX/codex'],
      emptyAliasMap,
      'compact',
      sources
    );

    const result = formatStatus(localStates, { ...compactOptions(), normalizedSources: sources }, remoteItems);

    assert.deepEqual(enabledProviders, ['codex']);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].provider, 'codex');
    assert.equal(remoteItems.length, 2);
    assert.deepEqual(remoteItems.map(item => item.remoteQuotaData?.label), ['ClaudeP', 'CodexP']);
    assert.deepEqual(remoteItems.map(item => item.remoteQuotaData?.sevenDayRemainingPercent), [65, 69]);
    assert.deepEqual(remoteItems.map(item => item.remoteQuotaData?.fiveHourRemainingPercent), [22, 25]);
  });

  it('hides local sources with statusBar disabled while preserving imported status items', () => {
    const sources = resolveSourcesFromRaw({
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: false },
      'PHOENIX/codex': { enabled: true, label: 'CodexP', shortLabel: 'XP', statusBar: true }
    });
    const localStates = [makeLocalState('codex', 31, 0)];
    const remoteItems = buildRemoteStatusBarItems(
      [makeSnapshot('PHOENIX', 'codex', 31, 75)],
      ['PHOENIX/codex'],
      emptyAliasMap,
      'compact',
      sources
    );

    const result = formatStatus(localStates, { ...compactOptions(), normalizedSources: sources }, remoteItems);

    assert.equal(result.providers.length, 0);
    assert.equal(remoteItems.length, 1);
    assert.equal(remoteItems[0].provider, 'codex');
    assert.equal(remoteItems[0].remoteQuotaData?.label, 'CodexP');
    assert.equal(remoteItems[0].remoteQuotaData?.sevenDayRemainingPercent, 69);
    assert.equal(remoteItems[0].remoteQuotaData?.fiveHourRemainingPercent, 25);
  });

  it('preserves severity for stale imported snapshots', () => {
    const staleSnapshot = makeSnapshot('WATCHER', 'codex', 35, 78);
    staleSnapshot.stale = true;

    const items = buildRemoteStatusBarItems(
      [staleSnapshot],
      ['WATCHER/codex'],
      emptyAliasMap,
      'compact',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].provider, 'codex');
    assert.equal(items[0].severity, 'warning');
    assert.equal(items[0].remoteQuotaData?.stale, true);
  });

  it('uses the containing snapshot freshness instead of a carried provider stale flag', () => {
    const freshSnapshot = makeSnapshot('WATCHER', 'codex', 35, 78);
    freshSnapshot.snapshot.providerUsage![0].stale = true;

    const items = buildRemoteStatusBarItems(
      [freshSnapshot],
      ['WATCHER/codex'],
      emptyAliasMap,
      'compact',
      { 'WATCHER/codex': { enabled: true, label: 'Codex \u00B7 WATCHER', shortLabel: 'XW', statusBar: true } }
    );

    assert.equal(items[0].severity, 'normal');
    assert.equal(items[0].remoteQuotaData?.stale, false);
  });
});

describe('buildRemoteStatusBarItems summary density', () => {
  const watcherSources = { 'WATCHER/codex': { enabled: true, label: 'Codex · WATCHER', shortLabel: 'XW', statusBar: true } };

  it('collapses a healthy remote source to its alias and dot and marks it collapsed', () => {
    const items = buildRemoteStatusBarItems(
      [makeSnapshot('WATCHER', 'codex', 35, 40)],
      ['WATCHER/codex'],
      emptyAliasMap,
      'summary',
      watcherSources
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].text, `XW ${quotaIndicatorForRemaining(60)}`);
    assert.equal(items[0].summaryCollapsed, true);
  });

  it('keeps at-risk remote detail on the worst window and counts it in the combined suffix', () => {
    const remote = buildRemoteStatusBarItems(
      [makeSnapshot('WATCHER', 'codex', 35, 78)],
      ['WATCHER/codex'],
      emptyAliasMap,
      'summary',
      watcherSources
    );

    assert.ok(remote[0].text.startsWith('XW '));
    assert.ok(remote[0].text.includes(`${quotaIndicatorForRemaining(22)}22%`));
    assert.ok(!remote[0].text.includes('65%'));
    assert.equal(remote[0].summaryCollapsed, undefined);

    const text = formatStatus([makeLocalState('claude', 84, 20)], { displayMode: 'summary', statusMode: 'remaining' }, remote).text;
    assert.ok(text.startsWith('C '));
    assert.ok(text.includes(' | XW '));
    assert.ok(!text.includes('+1 healthy'), 'nothing collapsed, so no healthy suffix');
  });

  it('does not collapse a stale remote source even when its windows are healthy', () => {
    const stale = { ...makeSnapshot('WATCHER', 'codex', 35, 40), stale: true };
    const items = buildRemoteStatusBarItems([stale], ['WATCHER/codex'], emptyAliasMap, 'summary', watcherSources);
    assert.ok(items[0].text.startsWith('XW '), 'a stale source keeps short-label detail');
    assert.ok(items[0].text.includes('~'), 'the stale mark is shown');
    assert.equal(items[0].summaryCollapsed, undefined);
  });

  it('renders a windowless remote source as unavailable instead of collapsing it', () => {
    // Negative percents fail the builder's `>= 0` window check, modeling a snapshot without usable windows.
    const noWindows = makeSnapshot('WATCHER', 'codex', -1, -1);
    const items = buildRemoteStatusBarItems([noWindows], ['WATCHER/codex'], emptyAliasMap, 'summary', watcherSources);
    assert.equal(items[0].text, 'XW unavailable');
    assert.equal(items[0].summaryCollapsed, undefined);
  });

  it('reformats cached remote snapshots immediately across density and compact-credit switches', () => {
    const base = makeSnapshot('workstation', 'codex', 35, 40);
    const withCredits = {
      ...base,
      snapshot: {
        ...base.snapshot,
        providerUsage: [{
          ...base.snapshot.providerUsage![0],
          openAiCredits: { balance: 120, observedAtEpochMs: Date.now() - 60_000, availability: 'cached' as const }
        }]
      }
    };
    const sources = { 'workstation/codex': { enabled: true, label: 'Codex Work', shortLabel: 'XW', statusBar: true } };

    const standard = buildRemoteStatusBarItems([withCredits], ['workstation/codex'], emptyAliasMap, 'standard', sources, true);
    assert.ok(standard[0].text.startsWith('Codex Work '), 'standard density uses full label');
    assert.ok(standard[0].text.includes('120cr'), 'standard density shows credits');

    const compactWithCredits = buildRemoteStatusBarItems([withCredits], ['workstation/codex'], emptyAliasMap, 'compact', sources, true);
    assert.ok(compactWithCredits[0].text.startsWith('XW '), 'compact density switches immediately to shortLabel');
    assert.ok(compactWithCredits[0].text.includes('120cr'), 'compact density shows credits when enabled');

    const compactNoCredits = buildRemoteStatusBarItems([withCredits], ['workstation/codex'], emptyAliasMap, 'compact', sources, false);
    assert.ok(!compactNoCredits[0].text.includes('120cr'), 'compact density drops credits immediately on opt-out');

    const summary = buildRemoteStatusBarItems([withCredits], ['workstation/codex'], emptyAliasMap, 'summary', sources, true);
    assert.equal(summary[0].summaryCollapsed, true, 'healthy remote snapshot collapses immediately in summary density');
  });
});
