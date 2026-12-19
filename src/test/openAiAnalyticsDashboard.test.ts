import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildOpenAiAnalyticsDashboard, liveQuotaFromProviderStates } from '../panel/dashboard/openAiAnalyticsDashboard';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import type { OpenAiAnalyticsSnapshot } from '../providers/openAiAnalytics';
import type { ProviderUsageState } from '../types';

const now = Date.now();
const resetEpoch = Math.floor((now + 90 * 60 * 1000) / 1000);

function providerState(provider: 'claude' | 'codex'): ProviderUsageState {
  return {
    provider,
    fiveHour: { usedPercentage: 30, resetsAtEpochSeconds: resetEpoch },
    sevenDay: { usedPercentage: 40, resetsAtEpochSeconds: resetEpoch },
    source: 'test snapshot',
    lastUpdatedEpochMs: now,
    stale: false
  };
}

function makeSnapshot(overrides: Partial<OpenAiAnalyticsSnapshot> = {}): OpenAiAnalyticsSnapshot {
  return {
    fetchedAtEpochMs: now,
    range: { startDate: '2026-12-11', endDate: '2026-12-17', days: 7 },
    account: { label: 'ChatGPT account' },
    allowanceHistory: {
      days: 7,
      windows: [
        { windowMinutes: 300, label: '5h', usedPercent: 42.5, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-17' },
        { windowMinutes: 10080, label: 'weekly', usedPercent: 120, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-17', credits: 250 },
        { windowMinutes: 300, label: '5h', usedPercent: 10, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-16' }
      ]
    },
    dailyByClient: [
      {
        dateKey: '2026-12-16',
        totalTokens: 1500,
        clients: [
          { client: 'cli', label: 'Codex CLI', totalTokens: 1000, inputTokens: 800, outputTokens: 200, cachedInputTokens: 500, uncachedInputTokens: 300 },
          { client: 'work_web', label: 'ChatGPT Work Web', totalTokens: 500 }
        ]
      },
      {
        dateKey: '2026-12-17',
        totalTokens: 2500,
        clients: [
          { client: 'cli', label: 'Codex CLI', totalTokens: 2000, inputTokens: 1600, outputTokens: 400, cachedInputTokens: 1000, uncachedInputTokens: 600 },
          { client: 'work_web', label: 'ChatGPT Work Web', totalTokens: 500 }
        ]
      }
    ],
    workspaceDaily: [
      {
        dateKey: '2026-12-17',
        totalTokens: 900,
        clients: [{ client: 'work_mobile', label: 'ChatGPT Work Mobile', totalTokens: 900 }]
      }
    ],
    dailyAttribution: [
      {
        dateKey: '2026-12-16',
        breakdowns: [
          {
            dimension: 'surface',
            label: 'Surface',
            denominatorVerified: false,
            entries: [
              { id: 'cli', label: 'Codex CLI', percent: 60 },
              { id: 'work_web', label: 'ChatGPT Work Web', percent: 40 }
            ]
          },
          {
            dimension: 'thread_source',
            label: 'Thread source',
            denominatorVerified: false,
            entries: [
              { id: 'direct', label: 'Direct', percent: 55 },
              { id: 'subagent', label: 'Subagent', percent: 45 }
            ]
          }
        ]
      },
      {
        dateKey: '2026-12-17',
        breakdowns: [
          {
            dimension: 'surface',
            label: 'Surface',
            denominatorVerified: false,
            entries: [{ id: 'cli', label: 'Codex CLI', percent: 120 }]
          }
        ]
      }
    ],
    endpoints: {
      planLimitHistory: { status: 'ok', httpStatus: 200 },
      dailyTokenUsage: { status: 'ok', httpStatus: 200 },
      workspaceUsage: { status: 'ok', httpStatus: 200 }
    },
    freshness: 'live',
    accountingComplete: false,
    approximate: true,
    ...overrides
  };
}

describe('buildOpenAiAnalyticsDashboard', () => {
  it('is unavailable until analytics load', () => {
    const model = buildOpenAiAnalyticsDashboard(undefined, { codexEnabled: true });
    assert.equal(model.available, false);
    assert.match(model.unavailableReason ?? '', /not been loaded/);
    assert.equal(model.freshnessLabel, 'Unavailable');
  });

  it('is unavailable when the Codex source that owns the auth is disabled', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: false });
    assert.equal(model.available, false);
    assert.match(model.unavailableReason ?? '', /Codex source is disabled/);
  });

  it('builds allowance, usage, daily, attribution, and coverage views from a snapshot', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), {
      codexEnabled: true,
      liveQuota: {
        fiveHour: { usedPercentage: 42.5, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' },
        sevenDay: { usedPercentage: 120, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' }
      }
    });
    assert.equal(model.available, true);
    assert.equal(model.freshnessLabel, 'Live');
    assert.equal(model.accountLabel, 'ChatGPT account');
    assert.equal(model.rangeDays, 7);
    assert.ok(model.rangeLabel);

    const byKey = new Map(model.cards.map(card => [card.key, card]));
    const fiveHour = byKey.get('openAiAllowance5h');
    assert.ok(fiveHour);
    assert.equal(fiveHour.available, true);
    assert.equal(fiveHour.value, '42.5% used');
    const weekly = byKey.get('openAiAllowanceWeekly');
    assert.equal(weekly?.value, '120% used', 'overage above 100% renders as reported');
    assert.match(fiveHour.detail ?? '', /^Live quota/);

    const usage = byKey.get('openAiTotalUsage');
    assert.ok(usage);
    assert.equal(usage.available, true);
    assert.equal(usage.value, '900', 'range total sources from the authoritative workspace usage endpoint');
    assert.match(usage.detail ?? '', /separately from local Codex session totals/);
    assert.match(usage.detail ?? '', /workspace usage endpoint/);

    assert.deepEqual([...byKey.keys()], ['openAiAllowance5h', 'openAiAllowanceWeekly', 'openAiTotalUsage']);
  });

  it('sources absolute metrics from the workspace endpoint and keeps endpoint-2 rows separate', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });

    // clientsSection (and the total card) now source from daily-workspace-usage-counts.
    assert.equal(model.clientsSection.available, true);
    assert.equal(model.clientsSection.unit, 'tokens');
    const mobile = model.clientsSection.rows.find(row => row.client === 'work_mobile');
    assert.equal(mobile?.total, '900', 'workspace rows drive the primary client section');
    assert.equal(model.clientsSection.totalLabel, '900');

    // Endpoint-2 absolute rows (when reported) render as their own section and are never merged.
    assert.ok(model.dailyByClientSection, 'endpoint-2 rows stay visible as their own section');
    const cli = model.dailyByClientSection?.rows.find(row => row.client === 'cli');
    assert.equal(cli?.total, '3.0K', 'cli rows across both days are summed within the endpoint-2 section');
    assert.equal(cli?.uncached, '900');
    assert.equal(model.dailyByClientSection?.totalLabel, '4.0K');
    assert.notEqual(
      model.clientsSection.totalLabel,
      model.dailyByClientSection?.totalLabel,
      'workspace totals are never merged with daily-token-usage-breakdown totals'
    );
  });

  it('renders daily points from the workspace endpoint totals', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    assert.equal(model.dailySection.available, true);
    assert.deepEqual(model.dailySection.points.map(point => point.dateKey), ['2026-12-17']);
    assert.deepEqual(model.dailySection.points.map(point => point.value), [900]);
    assert.equal(model.dailySection.maxValue, 900);
    assert.equal(model.dailySection.totalLabel, '900');
    assert.equal(model.dailySection.activeDays, 1);
  });

  it('only charts complete, consistent absolute client and composition data', () => {
    const snapshot = makeSnapshot({ workspaceDaily: [{ dateKey: '2026-12-17', totalTokens: 100, clients: [
      { client: 'cli', label: 'Codex CLI', totalTokens: 60, uncachedInputTokens: 30, cachedInputTokens: 20, outputTokens: 10 },
      { client: 'work_web', label: 'ChatGPT Work Web', totalTokens: 40, uncachedInputTokens: 20, cachedInputTokens: 10, outputTokens: 10 }
    ] }] });
    const model = buildOpenAiAnalyticsDashboard(snapshot, { codexEnabled: true, accountLabel: 'Configured' });
    assert.equal(model.accountLabel, 'Configured');
    assert.deepEqual(model.dailySection.points[0].clients.map(client => client.value), [60, 40]);
    assert.deepEqual(model.composition.map(item => item.value), [50, 30, 20]);
    snapshot.workspaceDaily![0].clients[0].cachedInputTokens = undefined;
    snapshot.workspaceDaily![0].totalTokens = 101;
    const partial = buildOpenAiAnalyticsDashboard(snapshot, { codexEnabled: true });
    assert.deepEqual(partial.composition, []);
    assert.deepEqual(partial.dailySection.points[0].clients, []);
  });

  it('keeps allowance windows distinct and labels credits as credits', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    assert.equal(model.allowanceSection.available, true);
    assert.equal(model.allowanceSection.windows.length, 3, 'every observed window entry is kept');
    const weekly = model.allowanceSection.windows.find(window => window.label === 'weekly');
    assert.equal(weekly?.usedLabel, '120%');
    assert.equal(weekly?.creditsLabel, '250 credits');
    assert.equal((weekly?.creditsLabel ?? '').includes('$'), false, 'credits are never presented as money');
  });

  it('carries attribution per dimension with the never-sum note and overage preserved', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    const section = model.attributionSection;
    assert.equal(section.available, true);
    assert.match(section.note, /never summed/);
    assert.match(section.note, /not absolute tokens/);
    assert.deepEqual(section.days.map(day => day.dateKey), ['2026-12-16', '2026-12-17']);

    const latest = section.days[section.days.length - 1];
    const surface = latest.breakdowns.find(breakdown => breakdown.dimension === 'surface');
    assert.equal(surface?.entries[0].percentLabel, '100%', 'the only entry is the whole day');
    assert.equal(surface?.entries[0].barPercent, 100);
    assert.equal(surface?.denominatorVerified, false);

    const firstDay = section.days[0];
    const threadSource = firstDay.breakdowns.find(breakdown => breakdown.dimension === 'thread_source');
    assert.ok(threadSource, 'direct-vs-subagent attribution survives into the view model');
    assert.deepEqual(threadSource.entries.map(entry => entry.label), ['Direct', 'Subagent']);
  });

  const surfaceDay = (dateKey: string, values: Array<[string, number]>) => ({
    dateKey,
    breakdowns: [{
      dimension: 'surface' as const,
      label: 'Surface',
      denominatorVerified: false,
      entries: values.map(([id, percent]) => ({ id, label: id, percent }))
    }]
  });

  it('shows daily attribution as shares of that day and leaves range values as reported', () => {
    const snapshot = makeSnapshot({
      dailyAttribution: [surfaceDay('2026-12-17', [['work_web', 39.81], ['vscode', 24.97], ['work_mobile', 0.48]])],
      rangeAttribution: surfaceDay('2026-12-17', [['vscode', 24.97]]).breakdowns
    });
    const section = buildOpenAiAnalyticsDashboard(snapshot, { codexEnabled: true }).attributionSection;
    assert.deepEqual(section.days[0].breakdowns[0].entries.map(entry => entry.percentLabel), ['61%', '38.3%', '0.7%']);
    assert.equal(section.rangeBreakdowns[0].entries[0].percentLabel, '25%');
    assert.equal(snapshot.dailyAttribution?.[0].breakdowns[0].entries[0].percent, 39.81, 'the snapshot keeps reported values');
  });

  it('uses the largest dimension as the day total so partial dimensions are not inflated', () => {
    const day = surfaceDay('2026-12-17', [['vscode', 50]]);
    day.breakdowns.push({ ...day.breakdowns[0], label: 'Model', entries: [{ id: 'model', label: 'model', percent: 40 }] });
    const section = buildOpenAiAnalyticsDashboard(makeSnapshot({ dailyAttribution: [day] }), { codexEnabled: true }).attributionSection;
    assert.deepEqual(section.days[0].breakdowns.map(breakdown => breakdown.entries[0].percentLabel), ['100%', '80%']);
  });

  it('mentions daily shares only when daily shares are shown', () => {
    const daily = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true }).attributionSection;
    assert.match(daily.note, /shares of the selected day/);
    const rangeOnly = buildOpenAiAnalyticsDashboard(makeSnapshot({
      dailyAttribution: undefined,
      rangeAttribution: surfaceDay('2026-12-17', [['vscode', 25]]).breakdowns
    }), { codexEnabled: true }).attributionSection;
    assert.doesNotMatch(rangeOnly.note, /daily|selected day/i);
    assert.match(rangeOnly.note, /as reported/);
  });

  it('shows zero rather than dividing by zero for a day with no usage', () => {
    const snapshot = makeSnapshot({ dailyAttribution: [surfaceDay('2026-12-17', [['vscode', 0]])] });
    const entry = buildOpenAiAnalyticsDashboard(snapshot, { codexEnabled: true }).attributionSection.days[0].breakdowns[0].entries[0];
    assert.equal(entry.percentLabel, '0%');
    assert.equal(entry.barPercent, 0);
  });

  it('preserves provider metadata flags and per-endpoint statuses', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot({ endpoints: {
      planLimitHistory: { status: 'ok', httpStatus: 200 },
      dailyTokenUsage: { status: 'ok', httpStatus: 200 },
      workspaceUsage: { status: 'empty', httpStatus: 200, message: 'No workspace rows.' }
    } }), { codexEnabled: true });
    assert.ok(model.metadataLines.some(line => /accounting: flagged incomplete/i.test(line)));
    assert.ok(model.metadataLines.some(line => /approximate/i.test(line)));

    assert.equal(model.endpoints.length, 3);
    const workspace = model.endpoints.find(endpoint => endpoint.key === 'workspaceUsage');
    assert.equal(workspace?.statusLabel, 'No data');
    assert.equal(workspace?.message, 'No workspace rows.');
    const plan = model.endpoints.find(endpoint => endpoint.key === 'planLimitHistory');
    assert.equal(plan?.statusLabel, 'OK');
  });

  it('sources the current allowance cards from live quota, never from allowance history', () => {
    // The history fixture ends with a weekly period at 120%; the live quota says 7%.
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), {
      codexEnabled: true,
      liveQuota: {
        fiveHour: { usedPercentage: 31, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' },
        sevenDay: { usedPercentage: 7, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' }
      }
    });
    const byKey = new Map(model.cards.map(card => [card.key, card]));
    assert.equal(byKey.get('openAiAllowanceWeekly')?.value, '7% used');
    assert.equal(byKey.get('openAiAllowance5h')?.value, '31% used');
    assert.ok(
      model.allowanceSection.windows.some(window => window.label === 'weekly' && window.usedLabel === '120%'),
      'historical overage stays visible in the allowance history'
    );
  });

  it('does not present historical allowance as current when live quota is unavailable', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    for (const key of ['openAiAllowance5h', 'openAiAllowanceWeekly']) {
      const card = model.cards.find(entry => entry.key === key);
      assert.equal(card?.available, false);
      assert.equal(card?.value, 'Unavailable');
      assert.match(card?.detail ?? '', /historical/i);
    }
    assert.equal(model.allowanceSection.available, true, 'history is still shown as history');
  });

  it('labels non-live quota sources instead of calling them live', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), {
      codexEnabled: true,
      liveQuota: {
        fiveHour: { usedPercentage: 12, sourceKind: 'stale' },
        sevenDay: { usedPercentage: 9, sourceKind: 'localSession' }
      }
    });
    const byKey = new Map(model.cards.map(card => [card.key, card]));
    assert.match(byKey.get('openAiAllowance5h')?.detail ?? '', /Stale quota/);
    assert.match(byKey.get('openAiAllowanceWeekly')?.detail ?? '', /Local estimate/);
  });

  it('keeps distinct allowance periods that start on the same day', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot({
      allowanceHistory: {
        days: 7,
        windows: [
          { windowMinutes: 300, label: '5h', usedPercent: 40, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-17' },
          { windowMinutes: 300, label: '5h', usedPercent: 15, resetsAtEpochSeconds: resetEpoch - 5 * 3600, observedDateKey: '2026-12-17' },
          { windowMinutes: 300, label: '5h', usedPercent: 15, resetsAtEpochSeconds: resetEpoch - 5 * 3600, observedDateKey: '2026-12-17' }
        ]
      }
    }), { codexEnabled: true });
    assert.equal(model.allowanceSection.windows.length, 2, 'same-day periods with different ends are separate; exact repeats collapse');
  });

  it('extracts Codex quota windows from provider states only', () => {
    const quota = liveQuotaFromProviderStates([providerState('claude'), providerState('codex')]);
    assert.equal(quota?.fiveHour?.usedPercentage, 30);
    assert.equal(quota?.sevenDay?.usedPercentage, 40);
    assert.equal(liveQuotaFromProviderStates([providerState('claude')]), undefined);
    assert.equal(liveQuotaFromProviderStates(undefined), undefined);
  });

  it('distinguishes fresh, cached and stale quota independently of Analytics freshness', () => {
    const now = Date.now();
    const state = providerState('codex');
    state.fiveHour = { usedPercentage: 30, sourceKind: 'cache', sourceUpdatedEpochMs: now - 1000 };
    state.authenticatedStatus = 'success';
    state.nextAuthenticatedRefreshEpochMs = now + 60000;
    state.authenticatedWindows = { fiveHour: { observation: 'valid', availability: 'cached', lastLiveEpochMs: now - 1000 } };
    const detail = () => buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true, liveQuota: liveQuotaFromProviderStates([state]) }).cards.find(card => card.key === 'openAiAllowance5h')?.detail ?? '';
    assert.match(detail(), /^Live quota/);
    state.nextAuthenticatedRefreshEpochMs = now - 1;
    assert.match(detail(), /^Cached quota/);
    state.authenticatedWindows.fiveHour!.lastLiveEpochMs = now - 21 * 60000;
    assert.match(detail(), /^Stale quota/);
    state.fiveHour.sourceKind = 'authenticated';
    assert.match(detail(), /^Stale quota/);
  });

  it('degrades to an unavailable tab instead of throwing on a malformed snapshot', () => {
    const malformed = makeSnapshot({ workspaceDaily: [{ dateKey: '2026-12-17', clients: null } as never] });
    const model = buildOpenAiAnalyticsDashboard(malformed, { codexEnabled: true });
    assert.equal(model.available, false);
    assert.match(model.unavailableReason ?? '', /could not be displayed/);
  });

  it('degrades individual sections without dropping the rest', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot({
      allowanceHistory: undefined,
      dailyByClient: undefined,
      workspaceDaily: undefined,
      dailyAttribution: undefined,
      endpoints: {
        planLimitHistory: { status: 'http_error', httpStatus: 500, message: 'HTTP 500' },
        dailyTokenUsage: { status: 'auth_expired', httpStatus: 401, message: 'HTTP 401' },
        workspaceUsage: { status: 'network_error', message: 'Network request failed.' }
      }
    }), { codexEnabled: true });

    assert.equal(model.available, true, 'the tab still renders when sections are empty');
    assert.equal(model.allowanceSection.available, false);
    assert.match(model.allowanceSection.reason ?? '', /HTTP 500/);
    assert.equal(model.clientsSection.available, false);
    assert.match(model.clientsSection.reason ?? '', /Network request failed/);
    assert.equal(model.dailyByClientSection, undefined, 'no endpoint-2 rows means no extra section');
    assert.equal(model.dailySection.available, false);
    assert.equal(model.attributionSection.available, false);
    assert.equal(model.cards.find(card => card.key === 'openAiAllowance5h')?.available, false);
    assert.equal(model.endpoints.find(endpoint => endpoint.key === 'dailyTokenUsage')?.statusLabel, 'Auth expired');
    assert.ok(model.unavailableReason, 'no recognizable analytics in any section is explained honestly');
  });

  it('never carries auth-shaped material into the view model', () => {
    const model = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    const serialized = JSON.stringify(model);
    for (const forbidden of ['access_token', 'Authorization', 'Bearer ', 'account_id']) {
      assert.equal(serialized.includes(forbidden), false, `view model must not contain ${forbidden}`);
    }
  });
});

describe('OpenAI Analytics dashboard tab', () => {
  it('adds the OpenAI Analytics tab only when the view model is present', () => {
    const analytics = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });

    const withAnalytics = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      openaiAnalytics: analytics
    });
    const tab = withAnalytics.tabs.find(entry => entry.key === 'openai');
    assert.ok(tab, 'the OpenAI Analytics tab exists when analytics are wired in');
    assert.equal(tab.label, 'OpenAI Analytics');
    assert.equal(tab.provider, undefined, 'the tab is not a claude/codex provider tab');
    assert.equal(withAnalytics.openaiAnalytics, analytics);

    const withoutAnalytics = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')]
    });
    assert.equal(withoutAnalytics.tabs.some(entry => entry.key === 'openai'), false, 'existing models without analytics keep their exact tab set');
    assert.equal(withoutAnalytics.openaiAnalytics, undefined);
  });

  it('keeps existing provider accounting untouched by the analytics view model', () => {
    const analytics = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    const withAnalytics = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      openaiAnalytics: analytics
    });
    const withoutAnalytics = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')]
    });
    assert.deepEqual(
      withAnalytics.providers.map(provider => provider.provider),
      withoutAnalytics.providers.map(provider => provider.provider),
      'provider rows are identical with and without analytics'
    );
    assert.deepEqual(withAnalytics.details.cards, withoutAnalytics.details.cards, 'detail cards are identical with and without analytics');
  });

  it('omits the tab from provider-scoped models', () => {
    const analytics = buildOpenAiAnalyticsDashboard(makeSnapshot(), { codexEnabled: true });
    const scoped = buildUsageDashboardModel({
      states: [providerState('claude'), providerState('codex')],
      scopedToProvider: 'codex',
      openaiAnalytics: analytics
    });
    assert.equal(scoped.tabs.some(entry => entry.key === 'openai'), false);
  });
});
