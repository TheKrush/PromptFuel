import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseDailyAttribution, parseDailyUsageRows, parseRangeAttribution, readAnalyticsCache, writeAnalyticsCache, type OpenAiAnalyticsSnapshot } from '../providers/openAiAnalytics';
import { getOpenAiAnalyticsSnapshot, refreshOpenAiAnalytics, resetOpenAiAnalyticsStateForTests } from '../providers/openAiAnalyticsController';
import { buildOpenAiAnalyticsDashboard } from '../panel/dashboard/openAiAnalyticsDashboard';

const unsafe = ['opaque-12345', '123e4567-e89b-12d3-a456-426614174000', 'account-example', 'Jane.Doe', 'future_provider_client', '<script>bad</script>', 'constructor', '__proto__'];
const day = '2026-12-17';
const endpoints = { planLimitHistory: { status: 'ok' }, dailyTokenUsage: { status: 'ok' }, workspaceUsage: { status: 'ok' } } as const;
function assertPrivate(value: unknown): void {
  const json = JSON.stringify(value);
  for (const id of unsafe) assert.equal(json.includes(id), false, `unsafe identifier escaped: ${id}`);
}

describe('Analytics privacy normalization', () => {
  it('aggregates unknown absolute clients while preserving totals', () => {
    const rows = parseDailyUsageRows({ data: [{ date: day, clients: [
      { client: 'cli', total_tokens: 5 }, ...unsafe.map((id, i) => ({ client_id: id, total_tokens: i + 1 }))
    ] }] });
    assert.ok(rows);
    assertPrivate(rows);
    assert.equal(rows[0].totalTokens, 41);
    assert.equal(rows[0].clients.find(row => row.client === 'cli')?.totalTokens, 5);
    assert.equal(rows[0].clients.find(row => row.client === 'unknown')?.totalTokens, 36);
  });
  it('normalizes each attribution dimension independently in wide and alternate shapes', () => {
    const rows = parseDailyAttribution({ units: 'percent', data: [{ date: day, attribution: unsafe.map((id, i) => ({ surface: id, model: id, thread_source: 'subagent', value: i + 1 })) }] });
    assert.ok(rows);
    assertPrivate(rows);
    const b = rows[0].breakdowns;
    assert.equal(b.find(x => x.dimension === 'surface')?.entries.find(x => x.id === 'unknown')?.percent, 36);
    assert.equal(b.find(x => x.dimension === 'model')?.entries.find(x => x.id === 'unknown')?.percent, 36);
    assert.equal(b.find(x => x.dimension === 'thread_source')?.entries.find(x => x.id === 'subagent')?.percent, 36);
    const range = parseRangeAttribution({ attribution: { surfaces: unsafe.map(id => ({ id, bps: 100 })) } });
    assert.ok(range);
    assertPrivate(range);
    assert.equal(range[0].entries.find(x => x.id === 'unknown')?.percent, 8);
  });
  it('rebuilds unsafe legacy data on both serialization and restoration and keeps it out of the dashboard', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-privacy-'));
    const previousHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const snapshot = { fetchedAtEpochMs: Date.now(), endpoints, freshness: 'live', account: { label: unsafe[0] },
        workspaceDaily: [{ dateKey: day, totalTokens: 12, clients: [
          { client: unsafe[1], label: unsafe[2], totalTokens: 5 }, { client: unsafe[3], label: unsafe[4], totalTokens: 7 }
        ] }],
        rangeAttribution: [{ dimension: 'surface', label: unsafe[5], denominatorVerified: false, entries: [
          { id: unsafe[6], label: unsafe[7], percent: 10 }, { id: unsafe[1], label: unsafe[2], percent: 20 }
        ] }], extra: unsafe[0]
      } as unknown as OpenAiAnalyticsSnapshot;
      await writeAnalyticsCache(dir, snapshot);
      assertPrivate(await fs.readFile(path.join(dir, 'openai-analytics-cache.json'), 'utf8'));
      await fs.writeFile(path.join(dir, 'openai-analytics-cache.json'), JSON.stringify(snapshot));
      const restored = await readAnalyticsCache(dir);
      assert.ok(restored, 'default-home legacy cache is restored safely');
      {
        assertPrivate(restored);
        assertPrivate(buildOpenAiAnalyticsDashboard(restored, { codexEnabled: true }));
        assert.equal(restored.workspaceDaily?.[0].totalTokens, 12);
      }
    } finally {
      if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it('keeps only normalized data through a transient failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-stale-'));
    resetOpenAiAnalyticsStateForTests();
    try {
      const snapshot = { fetchedAtEpochMs: Date.now(), endpoints, freshness: 'live',
        workspaceDaily: [{ dateKey: day, totalTokens: 12, clients: [{ client: unsafe[0], label: unsafe[1], totalTokens: 12 }] }]
      } as OpenAiAnalyticsSnapshot;
      await refreshOpenAiAnalytics(dir, { fetchImpl: async () => snapshot, nowImpl: () => 1000 });
      const failed = { fetchedAtEpochMs: 2000, endpoints: { planLimitHistory: { status: 'network_error' }, dailyTokenUsage: { status: 'network_error' }, workspaceUsage: { status: 'network_error' } }, freshness: 'unavailable' } as OpenAiAnalyticsSnapshot;
      await refreshOpenAiAnalytics(dir, { force: true, fetchImpl: async () => failed, nowImpl: () => 100000 });
      const retained = getOpenAiAnalyticsSnapshot();
      assert.equal(retained?.freshness, 'stale');
      assert.equal(retained?.workspaceDaily?.[0].totalTokens, 12);
      assertPrivate(retained);
      assertPrivate(buildOpenAiAnalyticsDashboard(retained, { codexEnabled: true }));
      assertPrivate(await fs.readFile(path.join(dir, 'openai-analytics-cache.json'), 'utf8'));
      const restored = await readAnalyticsCache(dir);
      assert.equal(restored?.freshness, 'stale', 'known stale state survives a cache reload');
      assertPrivate(restored);
    } finally {
      resetOpenAiAnalyticsStateForTests();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

});
