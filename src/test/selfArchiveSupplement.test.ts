import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeHistoryChart } from '../panel/dashboard/historyChart';
import type { UsageHistoryPoint } from '../panel/usageHistoryBinning';
import { buildUsageHistoryRangeViews } from '../panel/usageHistoryBinning';
import type { ClaudeHistoryModelUsage, ClaudeHistoryUsageBucket, ClaudeUsageHistory } from '../providers/claudeDayBucketScanner';
import type { CodexCorrelatedHistory, CodexCorrelatedHistoryBucket, CodexCorrelatedHistoryModelUsage } from '../providers/codexCorrelatedDayBucketScanner';
import { buildRemoteUsageProjection } from '../snapshot/remoteUsageProjection';
import { filterSelfSourceIds, filterSelfSnapshots, supplementLocalHistoryWithSelfArchives } from '../snapshot/selfArchiveSupplement';
import { SNAPSHOT_SCHEMA_V1, type SanitizedHistorySource, type SnapshotHistoryBucket, type SnapshotProviderName } from '../snapshot/types';
import type { ValidatedSnapshot } from '../snapshot/readMachineSnapshots';

function source(
  machineLabel: string,
  provider: SnapshotProviderName,
  historyBuckets: SnapshotHistoryBucket[]
): SanitizedHistorySource {
  return {
    provider,
    sourceLabel: provider === 'claude' ? 'Claude' : 'Codex',
    machineLabel,
    schemaVersion: SNAPSHOT_SCHEMA_V1,
    quotaOnly: false,
    stale: false,
    historyBuckets
  };
}

function bucket(
  dateKey: string,
  tokens: number,
  provider: SnapshotProviderName = 'claude',
  model = provider === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.5'
): SnapshotHistoryBucket {
  return {
    dateKey,
    inputTokens: tokens,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    ...(provider === 'codex' ? { turns: tokens > 0 ? 1 : 0 } : { messages: tokens > 0 ? 1 : 0 }),
    models: tokens > 0 ? [{
      model,
      inputTokens: tokens,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      ...(provider === 'codex' ? { turns: 1 } : { messages: 1 })
    }] : []
  };
}

function claudeDay(dateKey: string, tokens: number, model = 'claude-local'): ClaudeHistoryUsageBucket {
  const modelUsage: ClaudeHistoryModelUsage[] = tokens > 0 ? [{
    model,
    assistantMessages: 1,
    inputTokens: tokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: tokens
  }] : [];

  return {
    available: tokens > 0,
    dateKey,
    dateLabel: dateKey,
    assistantMessages: tokens > 0 ? 1 : 0,
    inputTokens: tokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: tokens,
    models: modelUsage.map(model => model.model),
    modelUsage,
    filesFound: 1,
    filesInspected: 1,
    recordsRead: tokens > 0 ? 1 : 0,
    recordsMatched: tokens > 0 ? 1 : 0,
    fileReadErrors: 0
  };
}

function codexDay(dateKey: string, tokens: number, model = 'gpt-local'): CodexCorrelatedHistoryBucket {
  const modelUsage: CodexCorrelatedHistoryModelUsage[] = tokens > 0 ? [{
    model,
    assistantMessages: 1,
    inputTokens: tokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: tokens
  }] : [];

  return {
    available: tokens > 0,
    dateKey,
    dateLabel: dateKey,
    assistantMessages: tokens > 0 ? 1 : 0,
    inputTokens: tokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: tokens,
    models: modelUsage.map(model => model.model),
    modelUsage,
    correlatedTurns: tokens > 0 ? 1 : 0,
    filesFound: 1,
    filesInspected: 1,
    recordsRead: tokens > 0 ? 1 : 0,
    recordsMatched: tokens > 0 ? 1 : 0,
    fileReadErrors: 0,
    skippedMissingTokenData: 0,
    skippedMissingModel: 0,
    skippedMissingBaseline: 0,
    skippedNegativeDelta: 0
  };
}

function claudeHistory(days: ClaudeHistoryUsageBucket[]): ClaudeUsageHistory {
  const inputTokens = days.reduce((sum, day) => sum + day.inputTokens, 0);
  return {
    available: days.some(day => day.totalTokens > 0),
    rangeLabel: '365d',
    totalDays: 365,
    activeDays: days.filter(day => day.totalTokens > 0).length,
    days,
    assistantMessages: days.reduce((sum, day) => sum + day.assistantMessages, 0),
    inputTokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: inputTokens,
    modelUsage: days.flatMap(day => day.modelUsage),
    filesFound: 1,
    filesInspected: 1,
    recordsRead: days.reduce((sum, day) => sum + day.recordsRead, 0),
    recordsMatched: days.reduce((sum, day) => sum + day.recordsMatched, 0),
    fileReadErrors: 0
  };
}

function codexHistory(days: CodexCorrelatedHistoryBucket[]): CodexCorrelatedHistory {
  const inputTokens = days.reduce((sum, day) => sum + day.inputTokens, 0);
  return {
    available: days.some(day => day.totalTokens > 0),
    rangeLabel: '365d',
    totalDays: 365,
    activeDays: days.filter(day => day.totalTokens > 0).length,
    days,
    assistantMessages: days.reduce((sum, day) => sum + day.assistantMessages, 0),
    inputTokens,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: inputTokens,
    modelUsage: days.flatMap(day => day.modelUsage),
    filesFound: 1,
    filesInspected: 1,
    recordsRead: days.reduce((sum, day) => sum + day.recordsRead, 0),
    recordsMatched: days.reduce((sum, day) => sum + day.recordsMatched, 0),
    fileReadErrors: 0,
    skippedMissingTokenData: 0,
    skippedMissingModel: 0,
    skippedMissingBaseline: 0,
    skippedNegativeDelta: 0,
    skippedTaskStartedWithoutTurnId: 0,
    skippedTokenCountOutsideTurn: 0,
    skippedCloseWithoutTurn: 0,
    skippedCompletionTimestampMissing: 0
  };
}

function total(points: UsageHistoryPoint[]): number {
  return points.reduce((sum, point) => sum + point.totalTokens, 0);
}

function snapshot(machineLabel: string): ValidatedSnapshot {
  return {
    snapshot: {
      schemaVersion: SNAPSHOT_SCHEMA_V1,
      writerVersion: '1.0.7',
      generatedAtEpochMs: Date.now(),
      machineLabel,
      providerUsage: []
    },
    filePath: `${machineLabel}-latest.json`,
    stale: false
  };
}

describe('self archive history supplement', () => {
  it('fills missing local Claude days from the self archive', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-04-23', 1000)])],
      claudeUsageHistory: claudeHistory([])
    });

    assert.equal(result.claudeUsageHistory?.days.length, 1);
    assert.equal(result.claudeUsageHistory?.days[0].dateKey, '2026-04-23');
    assert.equal(result.claudeUsageHistory?.days[0].totalTokens, 1000);
  });

  it('does not create disabled local provider lanes from self archives', () => {
    const claudeDisabled = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [
        source('PHOENIX', 'claude', [bucket('2026-04-23', 1000)]),
        source('PHOENIX', 'codex', [bucket('2026-04-23', 2000, 'codex')])
      ],
      codexCorrelatedHistory: codexHistory([])
    });
    assert.equal(claudeDisabled.claudeUsageHistory, undefined);
    assert.equal(claudeDisabled.codexCorrelatedHistory?.days.length, 1);
    assert.equal(claudeDisabled.codexCorrelatedHistory?.days[0].totalTokens, 2000);

    const codexDisabled = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [
        source('PHOENIX', 'claude', [bucket('2026-04-24', 3000)]),
        source('PHOENIX', 'codex', [bucket('2026-04-24', 4000, 'codex')])
      ],
      claudeUsageHistory: claudeHistory([])
    });
    assert.equal(codexDisabled.codexCorrelatedHistory, undefined);
    assert.equal(codexDisabled.claudeUsageHistory?.days.length, 1);
    assert.equal(codexDisabled.claudeUsageHistory?.days[0].totalTokens, 3000);
  });

  it('does not double count when local and self archive share the same provider/date', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-05-20', 200)])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 200)])
    });

    assert.equal(result.claudeUsageHistory?.days.length, 1);
    assert.equal(result.claudeUsageHistory?.days[0].totalTokens, 200);
    assert.equal(result.claudeUsageHistory?.totalTokens, 200);
  });

  it('keeps the fuller whole-day bucket when the archive recorded more than the partial local scan, without summing', () => {
    const kept: string[] = [];
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-05-20', 9000)])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 200)]),
      onArchiveKept: (provider, dateKey) => kept.push(provider + ' ' + dateKey)
    });

    assert.equal(result.claudeUsageHistory?.days.length, 1);
    assert.equal(result.claudeUsageHistory?.days[0].totalTokens, 9000);
    assert.equal(result.claudeUsageHistory?.totalTokens, 9000);
    assert.deepEqual(kept, ['claude 2026-05-20']);
  });

  it('prefers the local day when it records more than the archive, or the same amount', () => {
    const grown = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-05-20', 200)])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 900)])
    });
    assert.equal(grown.claudeUsageHistory?.totalTokens, 900);

    const kept: string[] = [];
    const same = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-05-20', 900)])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 900, 'claude-local')]),
      onArchiveKept: (_provider, dateKey) => kept.push(dateKey)
    });
    assert.equal(same.claudeUsageHistory?.days[0].models[0], 'claude-local');
    assert.deepEqual(kept, []);
  });

  it('keeps the fuller archived Codex day over a partial local scan', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'codex', [bucket('2026-05-20', 5000, 'codex')])],
      codexCorrelatedHistory: codexHistory([codexDay('2026-05-20', 100)])
    });
    assert.equal(result.codexCorrelatedHistory?.days[0].totalTokens, 5000);
    assert.equal(result.codexCorrelatedHistory?.totalTokens, 5000);
  });

  it('uses self archive when the local same-date bucket is empty', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [bucket('2026-05-21', 1200)])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-21', 0)])
    });

    assert.equal(result.claudeUsageHistory?.days.length, 1);
    assert.equal(result.claudeUsageHistory?.days[0].totalTokens, 1200);
    assert.equal(result.claudeUsageHistory?.days[0].models[0], 'claude-sonnet-4-6');
  });

  it('leaves selected non-self remote projection semantics intact and excludes unselected disabled sources', () => {
    const sources = [
      source('PHOENIX', 'claude', [bucket('2026-04-23', 1000)]),
      source('WATCHER', 'codex', [bucket('2026-06-20', 700, 'codex')]),
      source('laptop', 'claude', [bucket('2026-05-01', 500)])
    ];

    const projection = buildRemoteUsageProjection(sources, new Set(['WATCHER/codex']));

    assert.equal(projection.codexHistoryPoints.length, 1);
    assert.equal(projection.codexHistoryPoints[0].dateKey, '2026-06-20');
    assert.equal(projection.codexHistoryPoints[0].totalTokens, 700);
    assert.equal(projection.claudeHistoryPoints.length, 0);
  });

  it('excludes a token-only remote Codex bucket from the combined/remote dashboard projection', () => {
    // dateKey deliberately does not depend on "today": buildRemoteUsageProjection
    // derives todayKey from the real system clock with no injection point, so a
    // fixed historical date keeps this test's outcome independent of when it runs.
    const malformedRemote: SnapshotHistoryBucket = {
      dateKey: '2026-08-02',
      inputTokens: 125_855_477,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      turns: 0,
      models: []
    };
    const sources = [
      source('WATCHER', 'codex', [malformedRemote]),
      source('WATCHER', 'codex', [bucket('2026-08-01', 700, 'codex')])
    ];

    const projection = buildRemoteUsageProjection(sources, new Set(['WATCHER/codex']));

    assert.equal(projection.codexHistoryPoints.length, 1, 'the malformed bucket must not contribute a history point');
    assert.equal(projection.codexHistoryPoints[0].dateKey, '2026-08-01');
  });

  it('filters self source IDs and snapshots out of visible remote surfaces', () => {
    assert.deepEqual(
      filterSelfSourceIds(['PHOENIX/claude', 'WATCHER/codex', 'PHOENIX/codex'], 'PHOENIX'),
      ['WATCHER/codex']
    );
    assert.deepEqual(
      filterSelfSnapshots([snapshot('PHOENIX'), snapshot('WATCHER')], 'PHOENIX').map(item => item.snapshot.machineLabel),
      ['WATCHER']
    );
  });

  it('does not filter visible remote sources when machine label is empty or missing', () => {
    const sourceIds = ['PHOENIX/claude', 'WATCHER/codex', 'PHOENIX/codex'];
    const snapshots = [snapshot('PHOENIX'), snapshot('WATCHER')];

    assert.deepEqual(filterSelfSourceIds(sourceIds, ''), sourceIds);
    assert.deepEqual(filterSelfSourceIds(sourceIds, undefined), sourceIds);
    assert.deepEqual(filterSelfSnapshots(snapshots, '').map(item => item.snapshot.machineLabel), ['PHOENIX', 'WATCHER']);
    assert.deepEqual(filterSelfSnapshots(snapshots, undefined).map(item => item.snapshot.machineLabel), ['PHOENIX', 'WATCHER']);
  });

  it('rejects a token-only Codex archive bucket with zero turns and no models (tracing-seeded corruption)', () => {
    const malformed: SnapshotHistoryBucket = {
      dateKey: '2026-08-02',
      inputTokens: 15_675_355,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      turns: 0,
      models: []
    };
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'codex', [malformed])],
      codexCorrelatedHistory: codexHistory([])
    });

    assert.equal(result.codexCorrelatedHistory?.days.length, 0, 'a token-only, turn-less Codex bucket must not be supplemented');
    assert.equal(result.codexCorrelatedHistory?.totalTokens, 0);
  });

  it('preserves a valid turn-correlated Codex archive bucket', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'codex', [bucket('2026-08-02', 5000, 'codex')])],
      codexCorrelatedHistory: codexHistory([])
    });

    assert.equal(result.codexCorrelatedHistory?.days.length, 1);
    assert.equal(result.codexCorrelatedHistory?.days[0].totalTokens, 5000);
    assert.equal(result.codexCorrelatedHistory?.days[0].correlatedTurns, 1);
  });

  it('accepts a Codex archive bucket with only model-level evidence (no top-level turns)', () => {
    const withModelOnly: SnapshotHistoryBucket = {
      dateKey: '2026-08-02',
      inputTokens: 500,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      models: [{ model: 'gpt-5.5', inputTokens: 500, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, turns: 1 }]
    };
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'codex', [withModelOnly])],
      codexCorrelatedHistory: codexHistory([])
    });

    assert.equal(result.codexCorrelatedHistory?.days.length, 1, 'model-level evidence alone is sufficient without top-level turns');
  });

  it('leaves Claude token-only bucket acceptance unchanged (Claude has no turn-correlation concept)', () => {
    const claudeTokenOnly: SnapshotHistoryBucket = {
      dateKey: '2026-08-02',
      inputTokens: 4000,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0
      // no messages, no models -- previously and still sufficient for Claude via displayTotalTokens > 0.
    };
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [claudeTokenOnly])],
      claudeUsageHistory: claudeHistory([])
    });

    assert.equal(result.claudeUsageHistory?.days.length, 1, 'Claude behavior must be unchanged by the Codex-specific tightening');
    assert.equal(result.claudeUsageHistory?.days[0].totalTokens, 4000);
  });

  it('ignores empty Codex marker buckets', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'codex', [{ dateKey: '2026-06-01' }])],
      codexCorrelatedHistory: codexHistory([])
    });

    assert.equal(result.codexCorrelatedHistory?.days.length, 0);
    assert.equal(result.codexCorrelatedHistory?.totalTokens, 0);
    assert.equal(result.codexCorrelatedHistory?.activeDays, 0);
  });

  it('feeds restored April Claude data into 1Y weekly bins without a PHOENIX remote source', () => {
    const result = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [
        bucket('2026-04-23', 1000),
        bucket('2026-05-20', 200)
      ])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 200)])
    });

    const chart = buildClaudeHistoryChart(result.claudeUsageHistory, undefined, undefined, undefined, 'Claude');
    const oneYear = buildUsageHistoryRangeViews(chart.points, '2026-06-24')['1Y'];
    const aprilBin = oneYear.points.find(point =>
      point.binStartDateKey === '2026-04-22' &&
      point.binEndDateKey === '2026-04-28'
    );

    assert.ok(aprilBin);
    assert.equal(aprilBin.totalTokens, 1000);
    assert.equal(total(oneYear.points), 1200);
    assert.equal(oneYear.activeBinCount, 2);
  });

  it('is stable when the supplemented history is supplemented again, and prefers more activity at equal tokens', () => {
    const archiveSources = [source('PHOENIX', 'claude', [bucket('2026-05-20', 9000)])];
    const once = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources,
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-20', 200)])
    });
    const twice = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources,
      claudeUsageHistory: once.claudeUsageHistory
    });
    assert.deepEqual(twice.claudeUsageHistory?.days, once.claudeUsageHistory?.days);
    assert.equal(twice.claudeUsageHistory?.totalTokens, 9000);

    const moreActivity = supplementLocalHistoryWithSelfArchives({
      machineLabel: 'PHOENIX',
      archiveSources: [source('PHOENIX', 'claude', [{ ...bucket('2026-05-21', 900), messages: 5 }])],
      claudeUsageHistory: claudeHistory([claudeDay('2026-05-21', 900)])
    });
    assert.equal(moreActivity.claudeUsageHistory?.days[0].assistantMessages, 5);
  });
});
