import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  allowanceWindowLabel,
  analyticsFreshness,
  attributionLabel,
  fetchOpenAiAnalytics,
  formatDateKey,
  modelLabel,
  parseDailyAttribution,
  parseDailyUsageRows,
  parsePlanLimitHistory,
  parseRangeAttribution,
  parseReportedPercent,
  readAnalyticsCache,
  surfaceLabel,
  writeAnalyticsCache,
  type OpenAiAnalyticsSnapshot
} from '../providers/openAiAnalytics';
import {
  getOpenAiAnalyticsDays,
  getOpenAiAnalyticsSnapshot,
  loadOpenAiAnalyticsCache,
  refreshOpenAiAnalytics,
  resetOpenAiAnalyticsStateForTests
} from '../providers/openAiAnalyticsController';

function makeSnapshot(overrides: Partial<OpenAiAnalyticsSnapshot> = {}): OpenAiAnalyticsSnapshot {
  return {
    fetchedAtEpochMs: Date.now(),
    range: { startDate: '2026-12-11', endDate: '2026-12-17', days: 7 },
    endpoints: {
      planLimitHistory: { status: 'ok', httpStatus: 200 },
      dailyTokenUsage: { status: 'ok', httpStatus: 200 },
      workspaceUsage: { status: 'ok', httpStatus: 200 }
    },
    freshness: 'live',
    ...overrides
  };
}

// Live-shaped synthetic payloads: key names, nesting, and value scales match
// sanitized structural probes of the three real endpoints; every value is
// fabricated. These shapes are the regression corpus for the parse failures
// where all three endpoints returned HTTP 200 but no parser recognized them.

const livePlanLimitBody = {
  data_as_of: '2026-12-17T08:00:00.000000Z',
  coverage_start: '2026-12-11T00:00:00.000000Z',
  coverage_complete: false,
  approximate: true,
  boundary_tolerance_seconds: 60,
  periods: [
    {
      id: 'period-newest-5h',
      window_minutes: 300,
      plan_type: 'plus',
      starts_at: '2026-12-16T21:00:00.000000Z',
      ends_at: '2026-12-17T02:00:00.000000Z',
      accounting_complete: true,
      used_basis_points: 1710.541728,
      breakdowns: [
        { dimension: 'thread_source', rows: [{ key: 'user', basis_points: 1710.541728 }] },
        { dimension: 'turn_trigger', rows: [{ key: 'composer', basis_points: 1710.541728 }] },
        { dimension: 'model', rows: [{ key: 'gpt-6-2-chat-thinking', basis_points: 1710.541728 }] },
        { dimension: 'surface', rows: [{ key: 'work_web', basis_points: 1710.541728 }] }
      ]
    },
    {
      id: 'period-older-5h',
      window_minutes: 300,
      plan_type: 'plus',
      starts_at: '2026-12-16T16:00:00.000000Z',
      ends_at: '2026-12-16T21:00:00.000000Z',
      accounting_complete: false,
      used_basis_points: 10277.40735,
      breakdowns: []
    },
    {
      id: 'period-weekly',
      window_minutes: 10080,
      plan_type: 'plus',
      starts_at: '2026-12-10T00:00:00.000000Z',
      ends_at: '2026-12-17T00:00:00.000000Z',
      accounting_complete: true,
      used_basis_points: 339.007504,
      breakdowns: []
    }
  ]
};

const liveDailyTokenBody = {
  units: 'percent',
  group_by: 'day',
  data: [
    {
      date: '2026-12-16',
      attribution: [
        { surface: 'vscode', model: 'gpt-6.2-sol', thread_source: 'user', turn_trigger: 'composer', value: 45.0296 },
        { surface: 'vscode', model: 'gpt-6.1-terra', thread_source: 'user', turn_trigger: 'unknown', value: 8.3811 },
        { surface: 'vscode', model: 'gpt-6-luna', thread_source: 'subagent', turn_trigger: 'composer', value: 0.2232 },
        { surface: 'vscode', model: 'gpt-6.2-astra', thread_source: 'thread_title', turn_trigger: 'thread_title', value: 0.012 }
      ],
      product_surface_usage_values: { cli: 0, vscode: 53.6459, web: 0 },
      models: [{ model: 'gpt-6.2-sol', speed: 'fast', credits: 12.5 }]
    },
    {
      date: '2026-12-17',
      attribution: [
        { surface: 'work_web', model: 'gpt-6-2-chat-thinking', thread_source: 'user', turn_trigger: 'composer', value: 62.5 }
      ],
      product_surface_usage_values: { work_web: 62.5 },
      models: [{ model: 'gpt-6-2-chat-thinking', speed: 'fast', credits: 4.25 }]
    }
  ]
};

const liveWorkspaceBody = {
  group_by: 'day',
  data: [
    {
      date: '2026-12-16',
      totals: {
        users: 1, threads: 4, turns: 12, credits: 3.25,
        uncached_text_input_tokens: 120_000,
        cached_text_input_tokens: 80_000,
        text_output_tokens: 40_000,
        text_total_tokens: 240_000
      },
      clients: [
        {
          client_id: 'vscode-ext-1',
          users: 1, threads: 3, turns: 9, credits: 2.5,
          uncached_text_input_tokens: 100_000,
          cached_text_input_tokens: 60_000,
          text_output_tokens: 30_000,
          text_total_tokens: 190_000
        },
        {
          client_id: 'codex-cli-1',
          users: 1, threads: 1, turns: 3, credits: 0.75,
          uncached_text_input_tokens: 20_000,
          cached_text_input_tokens: 20_000,
          text_output_tokens: 10_000,
          text_total_tokens: 50_000
        }
      ],
      models: [{ model: 'gpt-6.2-sol', credits: 3.25, users: 1, threads: 4, turns: 12 }]
    },
    {
      date: '2026-12-17',
      totals: {
        users: 1, threads: 2, turns: 5, credits: 1,
        uncached_text_input_tokens: 10_000,
        cached_text_input_tokens: 5_000,
        text_output_tokens: 5_000,
        text_total_tokens: 20_000
      },
      clients: [
        {
          client_id: 'vscode-ext-1',
          users: 1, threads: 2, turns: 5, credits: 1,
          uncached_text_input_tokens: 10_000,
          cached_text_input_tokens: 5_000,
          text_output_tokens: 5_000,
          text_total_tokens: 20_000
        }
      ],
      models: []
    }
  ]
};

describe('parseReportedPercent', () => {
  it('converts basis points to percentage points', () => {
    assert.equal(parseReportedPercent('used_bps', 4523), 45.23);
    assert.equal(parseReportedPercent('basis_points', 12_000), 120);
  });

  it('uses percentage-point keys as reported, including overage above 100', () => {
    assert.equal(parseReportedPercent('used_percent', 42), 42);
    assert.equal(parseReportedPercent('usedPercentage', 120), 120);
  });

  it('normalizes 0–1 fractions from utilization-style keys', () => {
    assert.equal(parseReportedPercent('utilization', 0.42), 42);
    assert.equal(parseReportedPercent('ratio', 1), 100);
  });

  it('rejects negatives and non-numeric values', () => {
    assert.equal(parseReportedPercent('used_percent', -5), undefined);
    assert.equal(parseReportedPercent('used_percent', 'nonsense'), undefined);
    assert.equal(parseReportedPercent('used_percent', Number.NaN), undefined);
  });
});

describe('parsePlanLimitHistory', () => {
  it('parses window entries with 5h and weekly lengths', () => {
    const history = parsePlanLimitHistory({
      history: [
        { window_minutes: 300, used_percent: 42.5, resets_at: 1_770_000_000, date: '2026-12-16' },
        { window_minutes: 10080, used_percent: 120, resets_at: 1_770_500_000, date: '2026-12-16' },
        { window_minutes: 300, used_percent: 10, resets_at: 1_770_003_600, date: '2026-12-17' }
      ]
    });
    assert.ok(history);
    assert.equal(history.windows.length, 3);
    assert.equal(history.windows[0].label, '5h');
    assert.equal(history.windows[1].label, 'weekly');
    assert.equal(history.windows[1].usedPercent, 120, 'overage above 100% is preserved');
    assert.equal(history.days, 7);
  });

  it('accepts basis-point utilization', () => {
    const history = parsePlanLimitHistory({ history: [{ window_minutes: 300, used_bps: 4523 }] });
    assert.ok(history);
    assert.equal(history.windows[0].usedPercent, 45.23);
  });

  it('falls back to named primary/secondary windows', () => {
    const history = parsePlanLimitHistory({
      five_hour: { utilization: 0.5, resets_at: 1_770_000_000 },
      seven_day: { used_percent: 30, resets_at: 1_770_500_000 }
    });
    assert.ok(history);
    const labels = history.windows.map(window => window.label);
    assert.deepEqual(labels.sort(), ['5h', 'weekly']);
  });

  it('returns undefined for malformed or empty payloads', () => {
    assert.equal(parsePlanLimitHistory(null), undefined);
    assert.equal(parsePlanLimitHistory('nope'), undefined);
    assert.equal(parsePlanLimitHistory({ history: 'nope' }), undefined);
    assert.equal(parsePlanLimitHistory({ history: [] }), undefined);
    assert.equal(parsePlanLimitHistory({ history: [{ window_minutes: 300 }] }), undefined);
  });
});

describe('provider identifier hardening', () => {
  it('aggregates person-shaped client identifiers and keeps known surface ids', () => {
    const rows = parseDailyUsageRows({
      data: [{
        date: '2026-12-17',
        clients: [
          { client_id: 'CODEX_IDE_VSCODE', text_total_tokens: 100 },
          { client_id: 'someone@example.com', text_total_tokens: 50 }
        ]
      }]
    });
    assert.deepEqual(rows?.[0].clients.map(c => c.client), ['CODEX_IDE_VSCODE', 'unknown']);
  });

  it('does not resolve inherited object members as known labels', () => {
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal(surfaceLabel(id), 'Unknown');
      assert.equal(modelLabel(id), 'Unknown');
      assert.equal(attributionLabel('turn_trigger', id), 'Unknown');
    }
  });
});

describe('parseDailyUsageRows', () => {
  it('parses client rows with token categories', () => {
    const rows = parseDailyUsageRows({
      days: [
        {
          date: '2026-12-16',
          clients: [
            { client: 'cli', total_tokens: 1000, input_tokens: 800, output_tokens: 200, cached_input_tokens: 500, uncached_input_tokens: 300 },
            { client: 'work_web', total_tokens: 500 }
          ]
        },
        { date: '2026-12-17', total_tokens: 300 }
      ]
    });
    assert.ok(rows);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].totalTokens, 1500);
    assert.equal(rows[0].clients[0].client, 'cli');
    assert.equal(rows[0].clients[0].uncachedInputTokens, 300);
    assert.equal(rows[1].clients[0].client, 'all', 'flat day rows become a single all-clients row');
    assert.equal(rows[1].totalTokens, 300);
  });

  it('keeps non-token counts as counts, not tokens', () => {
    const rows = parseDailyUsageRows({
      days: [{ date: '2026-12-16', clients: [{ client: 'web', messages: 12 }] }]
    });
    assert.ok(rows);
    assert.equal(rows[0].clients[0].count, 12);
    assert.equal(rows[0].clients[0].totalTokens, undefined);
    assert.equal(rows[0].totalTokens, undefined);
    assert.equal(rows[0].count, 12);
  });

  it('accepts a date-keyed map body', () => {
    const rows = parseDailyUsageRows({
      days: { '2026-12-16': { clients: [{ client: 'cli', total_tokens: 42 }] } }
    });
    assert.ok(rows);
    assert.equal(rows[0].dateKey, '2026-12-16');
    assert.equal(rows[0].totalTokens, 42);
  });

  it('returns undefined for malformed or empty payloads', () => {
    assert.equal(parseDailyUsageRows(null), undefined);
    assert.equal(parseDailyUsageRows({ days: [] }), undefined);
    assert.equal(parseDailyUsageRows({ days: [{ date: 'not-a-date', clients: [] }] }), undefined);
    assert.equal(parseDailyUsageRows({ days: [{ clients: [{ client: 'cli' }] }] }), undefined);
  });
});

describe('parseDailyAttribution', () => {
  const body = {
    days: [
      {
        date: '2026-12-16',
        surfaces: [{ id: 'cli', percent: 60 }, { id: 'work_web', percent: 40 }],
        models: { 'gpt-6-luna': 70, 'mystery-model': 30 },
        thread_sources: [{ name: 'direct', percentage: 55 }, { name: 'subagent', percentage: 45 }],
        turn_triggers: [{ id: 'user', percent_bps: 8000 }]
      }
    ]
  };

  it('parses each dimension separately with readable labels', () => {
    const days = parseDailyAttribution(body);
    assert.ok(days);
    assert.equal(days.length, 1);
    const breakdowns = days[0].breakdowns;
    const dimensions = breakdowns.map(breakdown => breakdown.dimension);
    assert.deepEqual(dimensions.sort(), ['model', 'surface', 'thread_source', 'turn_trigger']);
    for (const breakdown of breakdowns) {
      assert.equal(breakdown.denominatorVerified, false, 'normalization denominator stays unverified');
    }

    const surface = breakdowns.find(breakdown => breakdown.dimension === 'surface');
    assert.equal(surface?.entries[0].label, 'Codex CLI');
    const model = breakdowns.find(breakdown => breakdown.dimension === 'model');
    assert.equal(model?.entries.find(entry => entry.id === 'gpt-6-luna')?.label, 'GPT-6 Luna');
    assert.equal(model?.entries.find(entry => entry.id === 'unknown')?.label, 'Unknown', 'unknown model ids are aggregated');
    const threadSource = breakdowns.find(breakdown => breakdown.dimension === 'thread_source');
    assert.equal(threadSource?.entries.find(entry => entry.id === 'subagent')?.label, 'Subagent', 'direct-vs-subagent is preserved');
    const trigger = breakdowns.find(breakdown => breakdown.dimension === 'turn_trigger');
    assert.equal(trigger?.entries[0].percent, 80, 'percent_bps values are converted');
  });

  it('parses scalar surface attribution on the row', () => {
    const days = parseDailyAttribution({ days: [{ date: '2026-12-16', surface: 'cli', surface_percent: 42 }] });
    assert.ok(days);
    const surface = days[0].breakdowns.find(breakdown => breakdown.dimension === 'surface');
    assert.equal(surface?.entries.length, 1);
    assert.equal(surface?.entries[0].id, 'cli');
    assert.equal(surface?.entries[0].percent, 42);
  });

  it('returns undefined when no day carries breakdowns', () => {
    assert.equal(parseDailyAttribution({ days: [{ date: '2026-12-16' }] }), undefined);
    assert.equal(parseDailyAttribution(null), undefined);
  });

  it('parses range-level attribution when present', () => {
    const breakdowns = parseRangeAttribution({ attribution: { surfaces: [{ id: 'cli', percent: 70 }] } });
    assert.ok(breakdowns);
    assert.equal(breakdowns[0].dimension, 'surface');
    assert.equal(breakdowns[0].entries[0].percent, 70);
    assert.equal(parseRangeAttribution({ days: [] }), undefined);
  });
});

describe('labels', () => {
  it('maps known identifiers and aggregates unknown ones', () => {
    assert.equal(allowanceWindowLabel(300), '5h');
    assert.equal(allowanceWindowLabel(10080), 'weekly');
    assert.equal(allowanceWindowLabel(1440), '1d');
    assert.equal(allowanceWindowLabel(45), '45m');
    assert.equal(surfaceLabel('cli'), 'Codex CLI');
    assert.equal(surfaceLabel('some_new_surface'), 'Unknown');
    assert.equal(modelLabel('totally-unknown-model'), 'Unknown');
    assert.equal(attributionLabel('thread_source', 'subagent'), 'Subagent');
    assert.equal(attributionLabel('feature', 'code_review'), 'code_review');
  });

  it('formats local date keys', () => {
    assert.match(formatDateKey(new Date(2026, 11, 5)), /^2026-12-05$/);
  });
});

describe('analytics cache', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-openai-analytics-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('round-trips a snapshot and marks freshness on read', async () => {
    const snapshot = makeSnapshot();
    await writeAnalyticsCache(tempDir, snapshot);
    const read = await readAnalyticsCache(tempDir);
    assert.ok(read);
    assert.equal(read.fetchedAtEpochMs, snapshot.fetchedAtEpochMs);
    assert.equal(read.freshness, 'live', 'freshness reflects acquisition age rather than storage');
    assert.deepEqual(read.range, snapshot.range);
  });

  it('marks an old cache as stale', async () => {
    await writeAnalyticsCache(tempDir, makeSnapshot({ fetchedAtEpochMs: Date.now() - 30 * 60 * 1000 }));
    const read = await readAnalyticsCache(tempDir);
    assert.equal(read?.freshness, 'stale');
  });

  it('never serializes auth-shaped material', async () => {
    const snapshot = makeSnapshot({ account: { label: 'ChatGPT account' } });
    await writeAnalyticsCache(tempDir, snapshot);
    const raw = await fs.readFile(path.join(tempDir, 'openai-analytics-cache.json'), 'utf8');
    for (const forbidden of ['access_token', 'Authorization', 'Bearer ', 'account_id']) {
      assert.equal(raw.includes(forbidden), false, `cache must not contain ${forbidden}`);
    }
  });

  it('returns undefined for missing or malformed cache files', async () => {
    assert.equal(await readAnalyticsCache(tempDir), undefined);
    await fs.writeFile(path.join(tempDir, 'openai-analytics-cache.json'), '{not json', 'utf8');
    assert.equal(await readAnalyticsCache(tempDir), undefined);
    await fs.writeFile(path.join(tempDir, 'openai-analytics-cache.json'), JSON.stringify({ fetchedAtEpochMs: 'nope' }), 'utf8');
    assert.equal(await readAnalyticsCache(tempDir), undefined);
  });
});

describe('analytics refresh controller', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetOpenAiAnalyticsStateForTests();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-openai-controller-'));
  });

  afterEach(async () => {
    resetOpenAiAnalyticsStateForTests();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('ages a successful acquisition independently of storage and preserves failures', () => {
    const now = Date.now();
    const snapshot = makeSnapshot({ fetchedAtEpochMs: now });
    assert.equal(analyticsFreshness(snapshot, now + 10 * 60_000), 'live');
    assert.equal(analyticsFreshness(snapshot, now + 10 * 60_000 + 1), 'cached');
    assert.equal(analyticsFreshness(snapshot, now + 20 * 60_000 + 1), 'stale');
    assert.equal(analyticsFreshness({ ...snapshot, freshness: 'stale' }, now), 'stale');
    assert.equal(analyticsFreshness({ ...snapshot, freshness: 'unavailable' }, now), 'unavailable');
  });

  it('fetches once and serves later refreshes from the interval gate', async () => {
    let fetchCount = 0;
    let clock = 1_000_000_000_000;
    const nowImpl = () => clock;
    const fetchImpl = async () => {
      fetchCount += 1;
      return makeSnapshot();
    };

    await refreshOpenAiAnalytics(tempDir, { fetchImpl, nowImpl });
    assert.equal(fetchCount, 1);
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'live');

    clock += 60_000;
    await refreshOpenAiAnalytics(tempDir, { fetchImpl, nowImpl });
    assert.equal(fetchCount, 1, 'a refresh inside the minimum interval is skipped');

    await refreshOpenAiAnalytics(tempDir, { fetchImpl, nowImpl, force: true });
    assert.equal(fetchCount, 2, 'an explicit range refresh bypasses the interval gate');
  });

  it('passes the selected days through to the fetch', async () => {
    const seenDays: Array<number | undefined> = [];
    await refreshOpenAiAnalytics(tempDir, {
      days: 30,
      force: true,
      fetchImpl: async options => {
        seenDays.push(options.days);
        return makeSnapshot();
      }
    });
    assert.deepEqual(seenDays, [30]);
    assert.equal(getOpenAiAnalyticsDays(), 30);
  });

  it('coalesces concurrent refreshes into one fetch', async () => {
    let fetchCount = 0;
    const fetchImpl = async () => {
      fetchCount += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return makeSnapshot();
    };
    await Promise.all([
      refreshOpenAiAnalytics(tempDir, { fetchImpl }),
      refreshOpenAiAnalytics(tempDir, { fetchImpl })
    ]);
    assert.equal(fetchCount, 1);
  });

  it('does nothing when the Codex source is disabled', async () => {
    let fetchCount = 0;
    await refreshOpenAiAnalytics(tempDir, {
      enabled: false,
      force: true,
      fetchImpl: async () => {
        fetchCount += 1;
        return makeSnapshot();
      }
    });
    assert.equal(fetchCount, 0, 'a disabled Codex source never reads credentials or contacts the endpoints');
    assert.equal(getOpenAiAnalyticsSnapshot(), undefined);
  });

  it('runs a forced range change that arrives while another range is still in flight', async () => {
    const seenDays: Array<number | undefined> = [];
    const fetchImpl = async (options: { days?: number }) => {
      seenDays.push(options.days);
      await new Promise(resolve => setTimeout(resolve, 10));
      return makeSnapshot();
    };
    await Promise.all([
      refreshOpenAiAnalytics(tempDir, { days: 7, force: true, fetchImpl }),
      refreshOpenAiAnalytics(tempDir, { days: 30, force: true, fetchImpl })
    ]);
    assert.deepEqual(seenDays, [7, 30], 'the later range is fetched after the running one instead of being dropped');
    assert.equal(getOpenAiAnalyticsDays(), 30);
  });

  it('keeps last-good data, marked stale, when a fetch acquires nothing for a non-auth reason', async () => {
    const good = makeSnapshot({
      freshness: 'live',
      workspaceDaily: [{ dateKey: '2026-12-17', totalTokens: 900, clients: [{ client: 'cli', label: 'Codex CLI', totalTokens: 900 }] }]
    });
    await refreshOpenAiAnalytics(tempDir, { fetchImpl: async () => good, nowImpl: () => 1_000_000 });
    const offline = makeSnapshot({
      freshness: 'unavailable',
      allowanceHistory: undefined,
      workspaceDaily: undefined,
      endpoints: {
        planLimitHistory: { status: 'network_error', message: 'Network request failed.' },
        dailyTokenUsage: { status: 'network_error', message: 'Network request failed.' },
        workspaceUsage: { status: 'network_error', message: 'Network request failed.' }
      }
    });
    await refreshOpenAiAnalytics(tempDir, { force: true, fetchImpl: async () => offline, nowImpl: () => 1_100_000 });
    const kept = getOpenAiAnalyticsSnapshot();
    assert.equal(kept?.freshness, 'stale');
    assert.ok(kept?.workspaceDaily, 'the last good rows survive an offline refresh');
    assert.equal(kept?.endpoints.workspaceUsage.status, 'network_error', 'the new failure stays visible');
    assert.ok((await readAnalyticsCache(tempDir))?.workspaceDaily, 'the good cache is not destroyed');
  });

  it('drops previous data when authentication fails, since the account may have changed', async () => {
    const good = makeSnapshot({
      freshness: 'live',
      workspaceDaily: [{ dateKey: '2026-12-17', totalTokens: 900, clients: [{ client: 'cli', label: 'Codex CLI', totalTokens: 900 }] }]
    });
    await refreshOpenAiAnalytics(tempDir, { fetchImpl: async () => good, nowImpl: () => 1_000_000 });
    const authFailed = makeSnapshot({
      freshness: 'unavailable',
      workspaceDaily: undefined,
      allowanceHistory: undefined,
      dailyByClient: undefined,
      dailyAttribution: undefined,
      endpoints: {
        planLimitHistory: { status: 'auth_expired', message: 'x' },
        dailyTokenUsage: { status: 'auth_expired', message: 'x' },
        workspaceUsage: { status: 'auth_expired', message: 'x' }
      }
    });
    await refreshOpenAiAnalytics(tempDir, { force: true, fetchImpl: async () => authFailed, nowImpl: () => 1_100_000 });
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'unavailable');
    assert.equal(getOpenAiAnalyticsSnapshot()?.workspaceDaily, undefined);
  });

  it('never leaves a fetch stuck in flight when the fetch implementation throws synchronously', async () => {
    const throwing = (() => { throw new Error('sync failure'); }) as unknown as () => Promise<OpenAiAnalyticsSnapshot>;
    await refreshOpenAiAnalytics(tempDir, { force: true, fetchImpl: throwing });
    let fetched = 0;
    await refreshOpenAiAnalytics(tempDir, { force: true, days: 14, fetchImpl: async () => { fetched += 1; return makeSnapshot(); } });
    assert.equal(fetched, 1, 'a later refresh still runs instead of waiting on a stuck in-flight fetch');
  });

  it('limits repeated forced refreshes of the range already shown', async () => {
    let fetchCount = 0;
    const fetchImpl = async () => { fetchCount += 1; return makeSnapshot(); };
    await refreshOpenAiAnalytics(tempDir, { fetchImpl, nowImpl: () => 1_000_000 });
    await refreshOpenAiAnalytics(tempDir, { force: true, fetchImpl, nowImpl: () => 1_005_000 });
    assert.equal(fetchCount, 1, 'a same-range forced refresh inside the floor is skipped');
    await refreshOpenAiAnalytics(tempDir, { force: true, days: 14, fetchImpl, nowImpl: () => 1_006_000 });
    assert.equal(fetchCount, 2, 'a different range is never delayed');
    await refreshOpenAiAnalytics(tempDir, { force: true, days: 14, fetchImpl, nowImpl: () => 1_100_000 });
    assert.equal(fetchCount, 3, 'the same range may be forced again after the floor');
  });

  it('keeps the previous snapshot when a fetch fails', async () => {
    await refreshOpenAiAnalytics(tempDir, { fetchImpl: async () => makeSnapshot() });
    const before = getOpenAiAnalyticsSnapshot();
    await refreshOpenAiAnalytics(tempDir, {
      force: true,
      days: 14,
      fetchImpl: async () => {
        throw new Error('provider exploded');
      }
    });
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'stale', 'an unexpected failure marks retained data stale');
    assert.equal(getOpenAiAnalyticsSnapshot()?.fetchedAtEpochMs, before?.fetchedAtEpochMs);
  });

  it('loads the disk cache once without clobbering a live snapshot', async () => {
    await writeAnalyticsCache(tempDir, makeSnapshot({ freshness: 'live', fetchedAtEpochMs: Date.now() - 60_000 }));
    await loadOpenAiAnalyticsCache(tempDir);
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'live');

    await refreshOpenAiAnalytics(tempDir, { fetchImpl: async () => makeSnapshot() });
    await loadOpenAiAnalyticsCache(tempDir);
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'live', 'cache load never overwrites newer data');
  });

  it('restores the cached range and persists a failed refresh as stale', async () => {
    await writeAnalyticsCache(tempDir, makeSnapshot({ range: { startDate: '2026-11-18', endDate: '2026-12-17', days: 30 } }));
    await loadOpenAiAnalyticsCache(tempDir);
    assert.equal(getOpenAiAnalyticsDays(), 30);
    await refreshOpenAiAnalytics(tempDir, { force: true, fetchImpl: async () => { throw new Error('failure'); } });
    resetOpenAiAnalyticsStateForTests();
    await loadOpenAiAnalyticsCache(tempDir);
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'stale');
    assert.equal(getOpenAiAnalyticsDays(), 30);
  });

  it('retains the original range honestly after a failed range change', async () => {
    await refreshOpenAiAnalytics(tempDir, { fetchImpl: async () => makeSnapshot() });
    await refreshOpenAiAnalytics(tempDir, {
      days: 30, force: true,
      fetchImpl: async () => makeSnapshot({ range: { startDate: '2026-11-18', endDate: '2026-12-17', days: 30 }, freshness: 'unavailable' })
    });
    assert.equal(getOpenAiAnalyticsSnapshot()?.freshness, 'stale');
    assert.equal(getOpenAiAnalyticsSnapshot()?.range?.days, 7);
    assert.equal(getOpenAiAnalyticsDays(), 7);
  });
});

// ---------------------------------------------------------------------------
// Live-shaped regression corpus: these payloads mirror the structures the real
// endpoints returned when every compiled parser failed against HTTP 200
// responses. All values are fabricated.
// ---------------------------------------------------------------------------

function approxEqual(actual: number | undefined, expected: number, message: string): void {
  assert.ok(actual !== undefined, `${message}: expected a number, got undefined`);
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected}, got ${actual}`);
}

describe('live-shaped plan_limit_history regression', () => {
  it('parses periods with used_basis_points utilization and ends_at resets', () => {
    const history = parsePlanLimitHistory(livePlanLimitBody, 7);
    assert.ok(history);
    assert.equal(history.windows.length, 3, 'two 5h windows and one weekly window survive the parse');
    const [newest5h, older5h, weekly] = history.windows;
    assert.equal(newest5h.windowMinutes, 300);
    assert.equal(newest5h.label, '5h');
    approxEqual(newest5h.usedPercent, 17.10541728, 'used_basis_points is divided by 100');
    assert.equal(
      newest5h.resetsAtEpochSeconds,
      Math.floor(Date.parse('2026-12-17T02:00:00.000000Z') / 1000),
      'ends_at is the reset timestamp'
    );
    assert.equal(newest5h.observedDateKey, '2026-12-16', 'starts_at seeds the observed date key');
    approxEqual(older5h.usedPercent, 102.7740735, 'overage above 100% is preserved, never clamped');
    assert.equal(weekly.windowMinutes, 10080);
    assert.equal(weekly.label, 'weekly');
    approxEqual(weekly.usedPercent, 3.39007504, 'weekly basis points');
    assert.equal(history.days, 7, 'days fall back to the requested range');
  });

  it('keeps every historical allowance period and never derives a current allowance from them', () => {
    const history = parsePlanLimitHistory(livePlanLimitBody, 7);
    assert.ok(history);
    assert.equal(
      history.windows.filter(window => window.windowMinutes === 300).length,
      2,
      'history retains every 5h window, including past ones'
    );
    const overage = history.windows.find(window => window.windowMinutes === 300 && (window.usedPercent ?? 0) > 100);
    approxEqual(overage?.usedPercent, 102.7740735, 'historical overage is preserved as reported');
    assert.equal(
      'currentAllowance' in history,
      false,
      'plan_limit_history is historical; the newest period is not necessarily the active window'
    );
  });
});

describe('live-shaped daily-workspace-usage-counts regression', () => {
  it('parses client_id rows and nested totals with the provider token identity', () => {
    const rows = parseDailyUsageRows(liveWorkspaceBody);
    assert.ok(rows);
    assert.equal(rows.length, 2);
    const [day16, day17] = rows;
    assert.equal(day16.dateKey, '2026-12-16');
    assert.equal(day16.totalTokens, 240_000, "the provider's own day total is preferred over summing client rows");
    assert.equal(day16.credits, 3.25, 'credits come from the nested totals');
    assert.equal(day16.clients.length, 1);
    const combined = day16.clients[0];
    assert.equal(combined.client, 'unknown');
    assert.equal(combined.label, 'Unknown');
    assert.equal(combined.totalTokens, 240_000);
    assert.equal(combined.uncachedInputTokens, 120_000);
    assert.equal(combined.cachedInputTokens, 80_000);
    assert.equal(combined.outputTokens, 40_000);
    assert.equal(combined.inputTokens, 200_000);
    assert.equal(combined.totalTokens, day16.totalTokens);
    assert.equal(day17.dateKey, '2026-12-17');
    assert.equal(day17.totalTokens, 20_000);
    assert.equal(day17.clients.length, 1);
    assert.equal(day17.clients[0].totalTokens, 20_000);
  });

  it('yields no absolute rows from the percent-only daily-token payload', () => {
    assert.equal(
      parseDailyUsageRows(liveDailyTokenBody),
      undefined,
      'endpoint 2 reports no absolute tokens for this shape, so it must source no absolute rows'
    );
  });
});

describe('live-shaped daily-token-usage-breakdown regression', () => {
  it('marginalizes wide attribution rows per dimension as percent points', () => {
    const days = parseDailyAttribution(liveDailyTokenBody);
    assert.ok(days);
    assert.equal(days.length, 2);
    const day16 = days.find(day => day.dateKey === '2026-12-16');
    assert.ok(day16);
    const byDimension = new Map(day16.breakdowns.map(breakdown => [breakdown.dimension, breakdown]));

    const surface = byDimension.get('surface');
    assert.ok(surface);
    approxEqual(
      surface.entries.find(entry => entry.id === 'vscode')?.percent,
      53.6459,
      'joint rows are summed within the surface dimension'
    );
    assert.equal(byDimension.has('feature'), false, 'dimensions with no rows are omitted, not invented');

    const model = byDimension.get('model');
    assert.ok(model);
    approxEqual(
      model.entries.find(entry => entry.id === 'gpt-6.2-astra')?.percent,
      0.012,
      'percent units are read as reported, never rescaled as a 0-1 fraction'
    );
    assert.equal(model.entries.find(entry => entry.id === 'gpt-6.2-astra')?.label, 'GPT-6.2 Astra');

    const threadSource = byDimension.get('thread_source');
    assert.ok(threadSource);
    approxEqual(
      threadSource.entries.find(entry => entry.id === 'user')?.percent,
      53.4107,
      'thread_source marginalizes independently of surface'
    );
    assert.equal(threadSource.entries.find(entry => entry.id === 'user')?.label, 'Direct');
    assert.equal(
      threadSource.entries.find(entry => entry.id === 'subagent')?.percent,
      0.2232,
      'direct-vs-subagent attribution is preserved'
    );

    const trigger = byDimension.get('turn_trigger');
    assert.ok(trigger);
    approxEqual(
      trigger.entries.find(entry => entry.id === 'composer')?.percent,
      45.2528,
      'turn_trigger marginalizes independently of thread_source'
    );

    for (const breakdown of day16.breakdowns) {
      assert.equal(breakdown.denominatorVerified, false, 'the normalization denominator stays unverified');
    }
  });

  it('keeps attribution as percentages and never renders them as tokens', () => {
    const days = parseDailyAttribution(liveDailyTokenBody);
    assert.ok(days);
    assert.equal(/tokens/i.test(JSON.stringify(days)), false, 'attribution carries no absolute token counts');
    for (const day of days) {
      for (const breakdown of day.breakdowns) {
        for (const entry of breakdown.entries) {
          assert.equal(Object.prototype.hasOwnProperty.call(entry, 'percent'), true);
          assert.ok(entry.percent >= 0, 'percent values are never negative');
        }
      }
    }
    const day17 = days.find(day => day.dateKey === '2026-12-17');
    const surface17 = day17?.breakdowns.find(breakdown => breakdown.dimension === 'surface');
    approxEqual(
      surface17?.entries.find(entry => entry.id === 'work_web')?.percent,
      62.5,
      'the second day parses the same way'
    );
  });
});

describe('fetchOpenAiAnalytics against live-shaped responses', () => {
  let tempDir: string;
  const syntheticToken = 'synthetic-oauth-token-value';
  const syntheticAccountId = 'synthetic-account-identifier';

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-openai-fetch-'));
    await fs.writeFile(
      path.join(tempDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: syntheticToken, account_id: syntheticAccountId } }),
      'utf8'
    );
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('requests the documented URLs with Codex auth headers and builds a live snapshot', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'auth.json'),
      days: 7,
      startDate: '2026-12-11',
      endDate: '2026-12-17',
      requestImpl: async (url, headers) => {
        calls.push({ url, headers });
        if (url.includes('/usage/plan_limit_history')) {
          return { ok: true, statusCode: 200, body: livePlanLimitBody };
        }
        if (url.includes('/usage/daily-token-usage-breakdown')) {
          return { ok: true, statusCode: 200, body: liveDailyTokenBody };
        }
        return { ok: true, statusCode: 200, body: liveWorkspaceBody };
      }
    });

    assert.equal(calls.length, 3, 'one read-only request per endpoint');
    assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/wham/usage/plan_limit_history?days=7');
    assert.equal(
      calls[1].url,
      'https://chatgpt.com/backend-api/wham/usage/daily-token-usage-breakdown?start_date=2026-12-11&end_date=2026-12-17&group_by=day'
    );
    assert.equal(
      calls[2].url,
      'https://chatgpt.com/backend-api/wham/analytics/daily-workspace-usage-counts?start_date=2026-12-11&end_date=2026-12-17&group_by=day&workspace_user=true'
    );
    for (const call of calls) {
      assert.equal(call.headers.Authorization, `Bearer ${syntheticToken}`, 'the Codex bearer token is reused in memory');
      assert.equal(call.headers.Origin, 'https://chatgpt.com');
      assert.equal(call.headers.Referer, 'https://chatgpt.com/');
      assert.equal(call.headers['User-Agent'], 'codex-cli');
      assert.equal(call.headers['ChatGPT-Account-Id'], syntheticAccountId);
    }

    assert.equal(snapshot.endpoints.planLimitHistory.status, 'ok');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'ok');
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'ok');
    assert.equal(snapshot.endpoints.planLimitHistory.httpStatus, 200);
    assert.equal(snapshot.freshness, 'live', 'freshness reflects acquired data, not attempted refreshes');

    assert.ok(snapshot.allowanceHistory);
    assert.equal(snapshot.allowanceHistory.windows.length, 3);
    assert.equal('currentAllowance' in snapshot, false, 'the snapshot carries history only, never a derived current allowance');
    const historicalOverage = snapshot.allowanceHistory.windows.find(
      window => window.windowMinutes === 300 && (window.usedPercent ?? 0) > 100
    );
    assert.ok(historicalOverage, 'historical overage windows stay in history only');

    assert.ok(snapshot.workspaceDaily, 'absolute metrics source from the workspace endpoint');
    assert.equal(snapshot.workspaceDaily.length, 2);
    assert.equal(snapshot.dailyByClient, undefined, 'endpoint 2 contributes no absolute rows for this payload');
    assert.ok(snapshot.dailyAttribution, 'relative attribution sources from endpoint 2');
    assert.equal(snapshot.dailyAttribution.length, 2);

    assert.equal(snapshot.coverage, false, 'coverage_complete:false is preserved');
    assert.equal(snapshot.approximate, true, 'approximate:true is preserved');
    assert.equal(snapshot.accountingComplete, false, 'any incomplete period flags range accounting as incomplete');
    assert.equal(snapshot.account?.label, 'ChatGPT account', 'only a generic account label survives');

    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes(syntheticToken), false, 'auth material never reaches the snapshot');
    assert.equal(serialized.includes(syntheticAccountId), false, 'the raw account id never reaches the snapshot');
    assert.equal(serialized.includes('access_token'), false);
    assert.equal(serialized.includes('Authorization'), false);
    assert.equal(serialized.includes('Bearer '), false);
    assert.equal(serialized.includes('account_id'), false);
  });

  it('classifies unrecognized HTTP 200 bodies as parse_error, not empty, and stays unavailable', async () => {
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'auth.json'),
      requestImpl: async () => ({ ok: true, statusCode: 200, body: { unexpected_shape: true } })
    });
    assert.equal(snapshot.endpoints.planLimitHistory.status, 'parse_error');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'parse_error');
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'parse_error');
    assert.equal(snapshot.freshness, 'unavailable', 'a refresh that acquired nothing is never live');
    assert.equal(snapshot.allowanceHistory, undefined);
    assert.equal(snapshot.workspaceDaily, undefined);
    assert.equal(snapshot.dailyAttribution, undefined);
  });

  it("treats recognized empty payloads as the provider's own answer and stays live", async () => {
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'auth.json'),
      requestImpl: async url => {
        if (url.includes('plan_limit_history')) {
          return { ok: true, statusCode: 200, body: { periods: [] } };
        }
        return { ok: true, statusCode: 200, body: { units: 'percent', data: [] } };
      }
    });
    assert.equal(snapshot.endpoints.planLimitHistory.status, 'empty');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'empty');
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'empty');
    assert.equal(snapshot.freshness, 'live', "an explicit 'no rows' answer is acquired data");
  });

  it('degrades endpoints independently and keeps whatever was acquired', async () => {
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'auth.json'),
      requestImpl: async url => {
        if (url.includes('plan_limit_history')) {
          return { ok: true, statusCode: 200, body: livePlanLimitBody };
        }
        if (url.includes('daily-token-usage-breakdown')) {
          return { ok: false, statusCode: 500 };
        }
        return { ok: false };
      }
    });
    assert.equal(snapshot.endpoints.planLimitHistory.status, 'ok');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'http_error');
    assert.equal(snapshot.endpoints.dailyTokenUsage.httpStatus, 500);
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'network_error');
    assert.equal(snapshot.endpoints.workspaceUsage.httpStatus, undefined);
    assert.equal(snapshot.freshness, 'live', 'one healthy endpoint keeps the snapshot live');
    assert.ok(snapshot.allowanceHistory, 'the healthy endpoint keeps its data');
    assert.equal(snapshot.workspaceDaily, undefined, 'the failed endpoint contributes nothing');
  });

  it('maps HTTP auth failures without throwing', async () => {
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'auth.json'),
      requestImpl: async () => ({ ok: false, statusCode: 401 })
    });
    assert.equal(snapshot.endpoints.planLimitHistory.status, 'auth_expired');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'auth_expired');
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'auth_expired');
    assert.equal(snapshot.freshness, 'unavailable');
  });

  it('degrades safely when no Codex auth file exists', async () => {
    const snapshot = await fetchOpenAiAnalytics({
      authPath: path.join(tempDir, 'missing-auth.json'),
      requestImpl: async () => {
        throw new Error('no request may be issued without auth');
      }
    });
    assert.equal(snapshot.endpoints.planLimitHistory.status, 'auth_expired');
    assert.equal(snapshot.endpoints.dailyTokenUsage.status, 'auth_expired');
    assert.equal(snapshot.endpoints.workspaceUsage.status, 'auth_expired');
    assert.equal(snapshot.freshness, 'unavailable');
  });
});
