import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ClaudeHistoryModelUsage, ClaudeHistoryUsageBucket, ClaudeUsageHistory } from '../providers/claudeDayBucketScanner';
import type { CodexCorrelatedHistory, CodexCorrelatedHistoryBucket, CodexCorrelatedHistoryModelUsage } from '../providers/codexCorrelatedDayBucketScanner';
import { checkArchiveImport } from '../snapshot/archiveImportGuard';
import { writeSnapshotHistoryArchives } from '../snapshot/historyArchive';
import { spawnSync } from 'node:child_process';
import { createHistoryViewBuilder } from '../snapshot/historyView';
import {
  EMPTY_MACHINE_FOLDS,
  addSnapshotBuckets,
  collectFoldedBuckets,
  MAX_FOLDED_FIELD_VALUE,
  describeUnresolvedFolds,
  filterFoldedSnapshots,
  filterFoldedSourceIds,
  resolveMachineFolds
} from '../snapshot/machineFold';
import { readMachineSnapshots, type ValidatedSnapshot } from '../snapshot/readMachineSnapshots';
import { buildRemoteUsageProjection } from '../snapshot/remoteUsageProjection';
import { foldMachinesIntoLocalHistory, supplementLocalHistoryWithSelfArchives } from '../snapshot/selfArchiveSupplement';
import {
  SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION,
  SNAPSHOT_SCHEMA_V1,
  type PromptFuelMachineSnapshotV2,
  type SanitizedHistorySource,
  type SnapshotBucketModel,
  type SnapshotHistoryBucket,
  type SnapshotProviderName
} from '../snapshot/types';

// ---------------------------------------------------------------------------
// Synthetic fixtures only. No real usage data is read or written by these tests.
// ---------------------------------------------------------------------------

interface Tokens {
  input?: number;
  output?: number;
  cacheCreation?: number;
  cacheRead?: number;
  reasoning?: number;
}

function model(name: string, tokens: Tokens, activity: number, provider: SnapshotProviderName): SnapshotBucketModel {
  return {
    model: name,
    inputTokens: tokens.input ?? 0,
    outputTokens: tokens.output ?? 0,
    cacheCreationTokens: tokens.cacheCreation ?? 0,
    cacheReadTokens: tokens.cacheRead ?? 0,
    ...(provider === 'codex' ? { reasoningOutputTokens: tokens.reasoning ?? 0, turns: activity } : { messages: activity })
  };
}

/** One model per bucket; bucket-level fields equal that model's fields. */
function bucket(dateKey: string, provider: SnapshotProviderName, modelName: string, tokens: Tokens, activity: number): SnapshotHistoryBucket {
  const entry = model(modelName, tokens, activity, provider);
  const { model: _name, ...fields } = entry;
  return { dateKey, ...fields, models: [entry] };
}

function source(machineLabel: string, provider: SnapshotProviderName, historyBuckets: SnapshotHistoryBucket[], stale = false): SanitizedHistorySource {
  return {
    provider,
    sourceLabel: provider === 'claude' ? 'Claude' : 'Codex',
    machineLabel,
    schemaVersion: SNAPSHOT_SCHEMA_V1,
    quotaOnly: false,
    stale,
    historyBuckets
  };
}

function claudeModelUsage(name: string, tokens: Tokens, messages: number): ClaudeHistoryModelUsage {
  const t = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, ...tokens };
  return {
    model: name,
    assistantMessages: messages,
    inputTokens: t.input,
    outputTokens: t.output,
    cacheCreationInputTokens: t.cacheCreation,
    cacheReadInputTokens: t.cacheRead,
    totalTokens: t.input + t.output + t.cacheCreation + t.cacheRead
  };
}

function claudeDay(dateKey: string, models: ClaudeHistoryModelUsage[]): ClaudeHistoryUsageBucket {
  const sum = (key: keyof ClaudeHistoryModelUsage) => models.reduce((acc, m) => acc + (m[key] as number), 0);
  return {
    available: models.length > 0,
    dateKey,
    dateLabel: dateKey,
    assistantMessages: sum('assistantMessages'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    totalTokens: sum('totalTokens'),
    models: models.map(m => m.model),
    modelUsage: models,
    filesFound: 1,
    filesInspected: 1,
    recordsRead: models.length,
    recordsMatched: models.length,
    fileReadErrors: 0
  };
}

function claudeHistory(days: ClaudeHistoryUsageBucket[]): ClaudeUsageHistory {
  const sum = (key: keyof ClaudeHistoryUsageBucket) => days.reduce((acc, d) => acc + (d[key] as number), 0);
  const byModel = new Map<string, ClaudeHistoryModelUsage>();
  for (const day of days) {
    for (const usage of day.modelUsage) {
      const existing = byModel.get(usage.model);
      if (existing) {
        existing.assistantMessages += usage.assistantMessages;
        existing.inputTokens += usage.inputTokens;
        existing.outputTokens += usage.outputTokens;
        existing.cacheCreationInputTokens += usage.cacheCreationInputTokens;
        existing.cacheReadInputTokens += usage.cacheReadInputTokens;
        existing.totalTokens += usage.totalTokens;
      } else {
        byModel.set(usage.model, { ...usage });
      }
    }
  }
  return {
    available: days.some(d => d.totalTokens > 0),
    rangeLabel: '365d',
    totalDays: 365,
    activeDays: days.filter(d => d.totalTokens > 0).length,
    days,
    assistantMessages: sum('assistantMessages'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    totalTokens: sum('totalTokens'),
    modelUsage: Array.from(byModel.values()),
    filesFound: 1,
    filesInspected: 1,
    recordsRead: 1,
    recordsMatched: 1,
    fileReadErrors: 0
  };
}

function codexModelUsage(name: string, tokens: Tokens, turns: number): CodexCorrelatedHistoryModelUsage {
  const t = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0, ...tokens };
  return {
    model: name,
    assistantMessages: turns,
    inputTokens: t.input,
    outputTokens: t.output,
    cacheCreationInputTokens: t.cacheCreation,
    cacheReadInputTokens: t.cacheRead,
    reasoningOutputTokens: t.reasoning,
    totalTokens: t.input + t.output + t.cacheCreation + t.cacheRead
  };
}

function codexDay(dateKey: string, models: CodexCorrelatedHistoryModelUsage[]): CodexCorrelatedHistoryBucket {
  const sum = (key: keyof CodexCorrelatedHistoryModelUsage) => models.reduce((acc, m) => acc + (m[key] as number), 0);
  return {
    available: models.length > 0,
    dateKey,
    dateLabel: dateKey,
    assistantMessages: sum('assistantMessages'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    reasoningOutputTokens: sum('reasoningOutputTokens'),
    totalTokens: sum('totalTokens'),
    models: models.map(m => m.model),
    modelUsage: models,
    correlatedTurns: sum('assistantMessages'),
    filesFound: 1,
    filesInspected: 1,
    recordsRead: models.length,
    recordsMatched: models.length,
    fileReadErrors: 0,
    skippedMissingTokenData: 0,
    skippedMissingModel: 0,
    skippedMissingBaseline: 0,
    skippedNegativeDelta: 0
  };
}

function codexHistory(days: CodexCorrelatedHistoryBucket[]): CodexCorrelatedHistory {
  const sum = (key: keyof CodexCorrelatedHistoryBucket) => days.reduce((acc, d) => acc + (d[key] as number), 0);
  return {
    available: days.some(d => d.totalTokens > 0),
    rangeLabel: '365d',
    totalDays: 365,
    activeDays: days.filter(d => d.totalTokens > 0).length,
    days,
    assistantMessages: sum('assistantMessages'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    reasoningOutputTokens: sum('reasoningOutputTokens'),
    totalTokens: sum('totalTokens'),
    modelUsage: days.flatMap(d => d.modelUsage),
    filesFound: 1,
    filesInspected: 1,
    recordsRead: 1,
    recordsMatched: 1,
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

function folds(map: Record<string, string>, viewer?: string) {
  const resolved = resolveMachineFolds(map, viewer);
  assert.deepEqual(resolved.warnings, []);
  return resolved.folds;
}

function dayTotal(history: { days: Array<{ dateKey: string; totalTokens: number }> } | undefined, dateKey: string): number {
  return history?.days.find(d => d.dateKey === dateKey)?.totalTokens ?? 0;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

const FOLD = folds({ laptop: 'PHOENIX' });

// Local PHOENIX day: 2026-12-09 sonnet 1000 input + 200 output + 300 cacheCreation + 5000 cacheRead.
const LOCAL_CLAUDE_DAY = claudeDay('2026-12-09', [
  claudeModelUsage('claude-sonnet-x', { input: 1000, output: 200, cacheCreation: 300, cacheRead: 5000 }, 10),
  claudeModelUsage('claude-haiku-x', { input: 50 }, 2)
]);

// Folded laptop day on the SAME date plus a different date, two models.
const LAPTOP_CLAUDE_SOURCE = source('laptop', 'claude', [
  bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 10, output: 20, cacheCreation: 30, cacheRead: 400 }, 3),
  bucket('2026-12-08', 'claude', 'claude-opus-x', { input: 7, output: 8, cacheCreation: 9, cacheRead: 10 }, 1)
]);

describe('resolveMachineFolds', () => {
  it('returns no folds for unset or empty configuration', () => {
    for (const raw of [undefined, null, {}]) {
      const result = resolveMachineFolds(raw, 'PHOENIX');
      assert.equal(result.folds.size, 0);
      assert.deepEqual(result.warnings, []);
    }
  });

  it('accepts an explicit source to destination map and trims labels', () => {
    const result = resolveMachineFolds({ ' laptop ': ' PHOENIX ', other: 'PHOENIX' }, 'PHOENIX');
    assert.deepEqual(Array.from(result.folds.entries()), [['laptop', 'PHOENIX'], ['other', 'PHOENIX']]);
    assert.deepEqual(result.warnings, []);
  });

  it('rejects non-object settings', () => {
    for (const raw of ['laptop', 42, ['laptop', 'PHOENIX'], true]) {
      const result = resolveMachineFolds(raw);
      assert.equal(result.folds.size, 0);
      assert.equal(result.warnings.length, 1);
    }
  });

  it('ignores non-string, empty, and separator-bearing labels', () => {
    const result = resolveMachineFolds({ a: 1, '': 'PHOENIX', b: '', 'c/d': 'PHOENIX', e: 'f\\g', ok: 'PHOENIX' });
    assert.deepEqual(Array.from(result.folds.entries()), [['ok', 'PHOENIX']]);
    assert.equal(result.warnings.length, 5);
  });

  it('ignores self-references', () => {
    const result = resolveMachineFolds({ PHOENIX: 'PHOENIX', laptop: 'PHOENIX' });
    assert.deepEqual(Array.from(result.folds.entries()), [['laptop', 'PHOENIX']]);
    assert.equal(result.warnings.length, 1);
  });

  it('drops both entries of a cycle', () => {
    const result = resolveMachineFolds({ a: 'b', b: 'a' });
    assert.equal(result.folds.size, 0);
    assert.equal(result.warnings.length, 2);
  });

  it('drops chains so a machine is never both a source and a destination', () => {
    const result = resolveMachineFolds({ a: 'b', b: 'c', x: 'c' });
    assert.deepEqual(Array.from(result.folds.entries()), [['x', 'c']]);
    assert.equal(result.warnings.length, 2);
  });

  it('allows several sources to share one destination', () => {
    const result = resolveMachineFolds({ one: 'PHOENIX', two: 'PHOENIX' });
    assert.equal(result.folds.size, 2);
    assert.deepEqual(result.warnings, []);
  });

  it('drops a source that normalizes to the same label with conflicting destinations', () => {
    const result = resolveMachineFolds({ laptop: 'PHOENIX', ' laptop': 'WATCHER', ok: 'PHOENIX' });
    assert.deepEqual(Array.from(result.folds.entries()), [['ok', 'PHOENIX']]);
    assert.equal(result.warnings.length, 1);
  });

  it('keeps one entry when duplicate normalized keys agree on the destination', () => {
    const result = resolveMachineFolds({ laptop: 'PHOENIX', ' laptop ': 'PHOENIX' });
    assert.deepEqual(Array.from(result.folds.entries()), [['laptop', 'PHOENIX']]);
    assert.deepEqual(result.warnings, []);
  });

  it('never folds the viewing machine into another machine', () => {
    const result = resolveMachineFolds({ laptop: 'PHOENIX' }, 'laptop');
    assert.equal(result.folds.size, 0);
    assert.equal(result.warnings.length, 1);
  });

  it('applies identically for PHOENIX and WATCHER viewers', () => {
    const raw = { laptop: 'PHOENIX' };
    assert.deepEqual(Array.from(resolveMachineFolds(raw, 'PHOENIX').folds), Array.from(resolveMachineFolds(raw, 'WATCHER').folds));
  });
});

describe('machine fold helpers', () => {
  it('addSnapshotBuckets sums tokens, activity, and models without mutating inputs', () => {
    const a = deepFreeze(bucket('2026-12-09', 'claude', 'm1', { input: 1, output: 2, cacheCreation: 3, cacheRead: 4 }, 5));
    const b = deepFreeze({
      ...bucket('2026-12-09', 'claude', 'm1', { input: 10, output: 20, cacheCreation: 30, cacheRead: 40 }, 50),
      models: [
        model('m1', { input: 10, output: 20, cacheCreation: 30, cacheRead: 40 }, 50, 'claude'),
        model('m2', { input: 1 }, 1, 'claude')
      ]
    });
    const sum = addSnapshotBuckets(a, b);
    assert.equal(sum.inputTokens, 11);
    assert.equal(sum.outputTokens, 22);
    assert.equal(sum.cacheCreationTokens, 33);
    assert.equal(sum.cacheReadTokens, 44);
    assert.equal(sum.messages, 55);
    assert.deepEqual(sum.models?.map(m => [m.model, m.inputTokens, m.messages]), [['m1', 11, 55], ['m2', 1, 1]]);
  });

  it('addSnapshotBuckets keeps model-only buckets consistent by materializing top-level totals', () => {
    const modelOnly: SnapshotHistoryBucket = { dateKey: '2026-12-09', models: [model('m1', { input: 5, cacheRead: 6 }, 2, 'claude')] };
    const sum = addSnapshotBuckets(modelOnly, bucket('2026-12-09', 'claude', 'm1', { input: 1 }, 1));
    assert.equal(sum.inputTokens, 6);
    assert.equal(sum.cacheReadTokens, 6);
    assert.equal(sum.messages, 3);
  });

  it('filters folded source IDs and snapshots but leaves other machines untouched', () => {
    assert.deepEqual(
      filterFoldedSourceIds(['laptop/claude', 'WATCHER/codex', 'PHOENIX/claude', 'laptop/codex'], FOLD),
      ['WATCHER/codex', 'PHOENIX/claude']
    );
    const snapshots = ['PHOENIX', 'WATCHER', 'laptop'].map(label => ({ snapshot: { machineLabel: label }, label }));
    assert.deepEqual(filterFoldedSnapshots(snapshots, FOLD).map(s => s.label), ['PHOENIX', 'WATCHER']);
    assert.deepEqual(filterFoldedSourceIds(['laptop/claude'], EMPTY_MACHINE_FOLDS), ['laptop/claude']);
  });

  it('ignores stale, unsupported-schema, empty-marker, and token-only Codex sources when collecting', () => {
    const stale = source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'm', { input: 100 }, 1)], true);
    const unsupported = { ...source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'm', { input: 100 }, 1)]), schemaVersion: 99 };
    const marker = source('laptop', 'claude', [{ dateKey: '2026-12-09' }]);
    const tokenOnlyCodex = source('laptop', 'codex', [{ dateKey: '2026-12-09', inputTokens: 500 }]);
    assert.deepEqual(collectFoldedBuckets([stale, unsupported, marker], FOLD, 'PHOENIX', 'claude'), []);
    assert.deepEqual(collectFoldedBuckets([tokenOnlyCodex], FOLD, 'PHOENIX', 'codex'), []);
  });
});

describe('machine fold into local (destination) history', () => {
  it('adds same-date usage across token categories and models, with message counts', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const result = foldMachinesIntoLocalHistory({
      machineLabel: 'PHOENIX',
      archiveSources: [LAPTOP_CLAUDE_SOURCE],
      folds: FOLD,
      claudeUsageHistory: raw
    }).claudeUsageHistory!;

    const day = result.days.find(d => d.dateKey === '2026-12-09')!;
    assert.equal(day.inputTokens, 1000 + 50 + 10);
    assert.equal(day.outputTokens, 200 + 20);
    assert.equal(day.cacheCreationInputTokens, 300 + 30);
    assert.equal(day.cacheReadInputTokens, 5000 + 400);
    assert.equal(day.totalTokens, LOCAL_CLAUDE_DAY.totalTokens + 460);
    assert.equal(day.assistantMessages, 12 + 3);
    const sonnet = day.modelUsage.find(m => m.model === 'claude-sonnet-x')!;
    assert.equal(sonnet.totalTokens, 6500 + 460);
    assert.equal(sonnet.assistantMessages, 13);
    assert.ok(day.modelUsage.some(m => m.model === 'claude-haiku-x'), 'local-only model is preserved');
  });

  it('adds a different date as a new day and keeps history totals and model totals consistent', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const result = foldMachinesIntoLocalHistory({
      machineLabel: 'PHOENIX',
      archiveSources: [LAPTOP_CLAUDE_SOURCE],
      folds: FOLD,
      claudeUsageHistory: raw
    }).claudeUsageHistory!;

    assert.deepEqual(result.days.map(d => d.dateKey), ['2026-12-08', '2026-12-09']);
    assert.equal(dayTotal(result, '2026-12-08'), 34);
    assert.equal(result.totalTokens, raw.totalTokens + 460 + 34);
    assert.equal(result.assistantMessages, raw.assistantMessages + 3 + 1);
    const modelSum = result.modelUsage.reduce((sum, m) => sum + m.totalTokens, 0);
    assert.equal(modelSum, result.totalTokens);
    assert.equal(result.totalDays, raw.totalDays);
    assert.ok(result.modelUsage.some(m => m.model === 'claude-opus-x'));
  });

  it('adds Codex turns, reasoning tokens, and models', () => {
    const raw = codexHistory([codexDay('2026-12-10', [codexModelUsage('gpt-local', { input: 100, cacheRead: 900, reasoning: 5 }, 4)])]);
    const laptopCodex = source('laptop', 'codex', [
      bucket('2026-12-10', 'codex', 'gpt-local', { input: 7, output: 3, cacheRead: 90, reasoning: 2 }, 3),
      bucket('2026-12-10', 'codex', 'gpt-local', { input: 7, output: 3, cacheRead: 90, reasoning: 2 }, 3)
    ]);
    const result = foldMachinesIntoLocalHistory({
      machineLabel: 'PHOENIX',
      archiveSources: [laptopCodex],
      folds: FOLD,
      codexCorrelatedHistory: raw
    }).codexCorrelatedHistory!;
    const day = result.days[0];
    assert.equal(day.correlatedTurns, 7);
    assert.equal(day.assistantMessages, 7);
    assert.equal(day.reasoningOutputTokens, 7);
    assert.equal(day.totalTokens, 1000 + 100);
    assert.equal(day.modelUsage[0].totalTokens, 1100);
    assert.equal(result.reasoningOutputTokens, 7);
  });

  it('does not mutate its inputs and never changes the raw history', () => {
    const raw = deepFreeze(claudeHistory([LOCAL_CLAUDE_DAY]));
    const sources = deepFreeze([LAPTOP_CLAUDE_SOURCE]);
    const before = JSON.stringify(raw);
    foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: sources, folds: FOLD, claudeUsageHistory: raw });
    assert.equal(JSON.stringify(raw), before);
  });

  it('is idempotent across repeated refreshes because it always starts from raw history', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const options = { machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: FOLD, claudeUsageHistory: raw };
    const first = foldMachinesIntoLocalHistory(options).claudeUsageHistory!;
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(foldMachinesIntoLocalHistory(options).claudeUsageHistory, first);
    }
    assert.equal(first.totalTokens, raw.totalTokens + 494);
  });

  it('does not accumulate when the same export is present twice', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const once = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: FOLD, claudeUsageHistory: raw });
    const twice = foldMachinesIntoLocalHistory({
      machineLabel: 'PHOENIX',
      archiveSources: [LAPTOP_CLAUDE_SOURCE, structuredClone(LAPTOP_CLAUDE_SOURCE)],
      folds: FOLD,
      claudeUsageHistory: raw
    });
    assert.deepEqual(twice, once);
  });

  it('lets an updated export replace the earlier one instead of adding to it, in either order', () => {
    const partial = source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 5 }, 1)]);
    const updated = source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 50 }, 4)]);
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const run = (sources: SanitizedHistorySource[]) =>
      foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: sources, folds: FOLD, claudeUsageHistory: raw }).claudeUsageHistory!;
    const expected = dayTotal(raw, '2026-12-09') + 50;
    assert.equal(dayTotal(run([partial, updated]), '2026-12-09'), expected);
    assert.equal(dayTotal(run([updated, partial]), '2026-12-09'), expected, 'a smaller/older export never displaces the fuller one');
    assert.equal(dayTotal(run([partial]), '2026-12-09'), dayTotal(raw, '2026-12-09') + 5, 'a partial export contributes only what it holds');
  });

  it('sums multiple distinct folded machines into one destination', () => {
    const second = source('desk', 'claude', [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 1000 }, 2)]);
    const multi = folds({ laptop: 'PHOENIX', desk: 'PHOENIX' });
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const result = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE, second], folds: multi, claudeUsageHistory: raw }).claudeUsageHistory!;
    assert.equal(dayTotal(result, '2026-12-09'), dayTotal(raw, '2026-12-09') + 460 + 1000);
  });

  it('ignores folds whose destination is another machine, and sources that are not folded', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const other = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: folds({ laptop: 'WATCHER' }), claudeUsageHistory: raw });
    assert.equal(other.claudeUsageHistory, raw);
    const unmapped = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [source('stranger', 'claude', [bucket('2026-12-09', 'claude', 'm', { input: 9 }, 1)])], folds: FOLD, claudeUsageHistory: raw });
    assert.equal(unmapped.claudeUsageHistory, raw);
  });

  it('is a strict no-op when no folds are configured (backward compatibility)', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const rawCodex = codexHistory([codexDay('2026-12-10', [codexModelUsage('g', { input: 1 }, 1)])]);
    const result = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: EMPTY_MACHINE_FOLDS, claudeUsageHistory: raw, codexCorrelatedHistory: rawCodex });
    assert.equal(result.claudeUsageHistory, raw);
    assert.equal(result.codexCorrelatedHistory, rawCodex);
  });

  it('restores the original calculated totals when the mapping is removed', () => {
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const options = { machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], claudeUsageHistory: raw };
    const folded = foldMachinesIntoLocalHistory({ ...options, folds: FOLD }).claudeUsageHistory!;
    const removed = foldMachinesIntoLocalHistory({ ...options, folds: EMPTY_MACHINE_FOLDS }).claudeUsageHistory!;
    assert.notEqual(folded.totalTokens, raw.totalTokens);
    assert.equal(removed.totalTokens, raw.totalTokens);
    assert.deepEqual(removed, raw);
  });

  it('does not create a provider history that was not loaded locally', () => {
    const result = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: FOLD });
    assert.equal(result.claudeUsageHistory, undefined);
    assert.equal(result.codexCorrelatedHistory, undefined);
  });

  it('keeps the existing self-archive supplement unchanged by folds', () => {
    const selfArchive = source('PHOENIX', 'claude', [bucket('2026-12-07', 'claude', 'claude-sonnet-x', { input: 77 }, 1)]);
    const raw = claudeHistory([]);
    const supplemented = supplementLocalHistoryWithSelfArchives({ machineLabel: 'PHOENIX', archiveSources: [selfArchive, LAPTOP_CLAUDE_SOURCE], claudeUsageHistory: raw });
    assert.deepEqual(supplemented.claudeUsageHistory?.days.map(d => d.dateKey), ['2026-12-07']);
  });
});

describe('machine fold in the remote (viewer) projection', () => {
  const phoenixClaude = source('PHOENIX', 'claude', [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 1000, output: 200, cacheCreation: 300, cacheRead: 5000 }, 10)]);
  const selected = new Set(['PHOENIX/claude']);

  function claudeTotal(sources: SanitizedHistorySource[], ids = selected, foldMap = FOLD): number {
    return buildRemoteUsageProjection(sources, ids, undefined, foldMap).claudeHistoryPoints.reduce((sum, p) => sum + p.totalTokens, 0);
  }

  it('adds folded usage to the selected destination machine (WATCHER viewing PHOENIX)', () => {
    const base = claudeTotal([phoenixClaude], selected, EMPTY_MACHINE_FOLDS);
    assert.equal(base, 6500);
    assert.equal(claudeTotal([phoenixClaude, LAPTOP_CLAUDE_SOURCE]), 6500 + 460 + 34);
  });

  it('keeps messages and model breakdowns consistent', () => {
    const projection = buildRemoteUsageProjection([phoenixClaude, LAPTOP_CLAUDE_SOURCE], selected, undefined, FOLD);
    const day = projection.claudeHistoryPoints.find(p => p.dateKey === '2026-12-09')!;
    assert.equal(day.assistantMessages, 13);
    assert.equal(projection.claudeHistoryPoints.length, 2);
    assert.deepEqual(projection.claudeModelEntries.map(m => m.model).sort(), ['claude-opus-x', 'claude-sonnet-x']);
    assert.equal(projection.claudeModelEntries.reduce((sum, m) => sum + m.tokens, 0), 6500 + 460 + 34);
    assert.deepEqual(projection.contributingMachineLabels.claudeHistory, ['PHOENIX']);
  });

  it('hides the folded machine and never double counts when it is also selected as a source', () => {
    const withFoldedSelected = new Set(['PHOENIX/claude', 'laptop/claude']);
    const sources = [phoenixClaude, LAPTOP_CLAUDE_SOURCE];
    assert.equal(claudeTotal(sources, withFoldedSelected), claudeTotal(sources));
    const projection = buildRemoteUsageProjection(sources, withFoldedSelected, undefined, FOLD);
    assert.ok(!projection.contributingMachineLabels.claudeHistory.includes('laptop'));
    // Selecting only the folded machine shows nothing: it is not an independent source.
    assert.equal(buildRemoteUsageProjection(sources, new Set(['laptop/claude']), undefined, FOLD).claudeHistoryPoints.length, 0);
  });

  it('creates destination days that exist only in the folded archive', () => {
    const projection = buildRemoteUsageProjection([LAPTOP_CLAUDE_SOURCE], selected, undefined, FOLD);
    assert.deepEqual(projection.claudeHistoryPoints.map(p => p.dateKey), ['2026-12-08', '2026-12-09']);
  });

  it('does not fold into a destination that is not selected', () => {
    assert.equal(buildRemoteUsageProjection([phoenixClaude, LAPTOP_CLAUDE_SOURCE], new Set(['WATCHER/codex']), undefined, FOLD).claudeHistoryPoints.length, 0);
  });

  it('is unchanged when no folds are configured or the argument is omitted (backward compatibility)', () => {
    const sources = [phoenixClaude, LAPTOP_CLAUDE_SOURCE];
    assert.deepEqual(
      buildRemoteUsageProjection(sources, selected),
      buildRemoteUsageProjection(sources, selected, undefined, EMPTY_MACHINE_FOLDS)
    );
    assert.equal(claudeTotal(sources, selected, EMPTY_MACHINE_FOLDS), 6500);
  });

  it('does not accumulate across repeated projections or repeated import files', () => {
    const sources = [phoenixClaude, LAPTOP_CLAUDE_SOURCE, structuredClone(LAPTOP_CLAUDE_SOURCE)];
    const first = claudeTotal(sources);
    for (let i = 0; i < 3; i++) {
      assert.equal(claudeTotal(sources), first);
    }
    assert.equal(first, 6500 + 460 + 34);
  });

  it('folds Codex turns and is not triggered by token-only Codex buckets', () => {
    const phoenixCodex = source('PHOENIX', 'codex', [bucket('2026-12-10', 'codex', 'gpt-x', { input: 100 }, 4)]);
    const laptopCodex = source('laptop', 'codex', [bucket('2026-12-10', 'codex', 'gpt-x', { input: 10 }, 3), { dateKey: '2026-12-11', inputTokens: 9999 }]);
    const projection = buildRemoteUsageProjection([phoenixCodex, laptopCodex], new Set(['PHOENIX/codex']), undefined, FOLD);
    assert.equal(projection.codexHistoryPoints.length, 1);
    assert.equal(projection.codexHistoryPoints[0].totalTokens, 110);
    assert.equal(projection.codexHistoryPoints[0].assistantMessages, 7);
  });

  it('shows PHOENIX and WATCHER the same destination totals for the same mapping', () => {
    // PHOENIX view: local history already equals the PHOENIX archive (self archive == local scan).
    const local = claudeHistory([LOCAL_CLAUDE_DAY]);
    const phoenixView = foldMachinesIntoLocalHistory({
      machineLabel: 'PHOENIX',
      archiveSources: [LAPTOP_CLAUDE_SOURCE],
      folds: resolveMachineFolds({ laptop: 'PHOENIX' }, 'PHOENIX').folds,
      claudeUsageHistory: local
    }).claudeUsageHistory!;

    const phoenixArchive = source('PHOENIX', 'claude', [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 1050, output: 200, cacheCreation: 300, cacheRead: 5000 }, 12)]);
    const watcherView = buildRemoteUsageProjection(
      [phoenixArchive, LAPTOP_CLAUDE_SOURCE],
      new Set(['PHOENIX/claude']),
      undefined,
      resolveMachineFolds({ laptop: 'PHOENIX' }, 'WATCHER').folds
    );

    assert.equal(
      watcherView.claudeHistoryPoints.reduce((sum, p) => sum + p.totalTokens, 0),
      phoenixView.totalTokens
    );
    assert.equal(
      watcherView.claudeHistoryPoints.reduce((sum, p) => sum + p.assistantMessages, 0),
      phoenixView.assistantMessages
    );
  });
});

describe('quota reporting is untouched by folding', () => {
  it('only removes folded machines from remote snapshot lists; other machines are returned as-is', () => {
    const snap = (label: string, used: number): ValidatedSnapshot => ({
      snapshot: {
        schemaVersion: SNAPSHOT_SCHEMA_V1,
        writerVersion: 'test',
        generatedAtEpochMs: 1,
        machineLabel: label,
        providerUsage: [{ provider: 'claude', sourceLabel: 'Claude', fiveHourUsedPercent: used, stale: false, source: 'authenticated', sourceConfidence: 'quotaState' }]
      },
      filePath: `${label}-latest.json`,
      stale: false
    });
    const all = [snap('PHOENIX', 20), snap('WATCHER', 30), snap('laptop', 99)];
    const kept = filterFoldedSnapshots(all, FOLD);
    assert.deepEqual(kept.map(s => [s.snapshot.machineLabel, s.snapshot.providerUsage?.[0].fiveHourUsedPercent]), [['PHOENIX', 20], ['WATCHER', 30]]);
    assert.equal(kept[0], all[0]);
  });

  it('folded history carries no quota fields', () => {
    const folded = collectFoldedBuckets([LAPTOP_CLAUDE_SOURCE], FOLD, 'PHOENIX', 'claude');
    for (const entry of folded) {
      assert.deepEqual(Object.keys(entry).filter(key => /percent|reset|meter|quota/i.test(key)), []);
    }
  });
});

describe('folding never writes folded totals to disk (disposable directories)', () => {
  async function hashTree(root: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    async function walk(dir: string): Promise<void> {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          out[path.relative(root, full)] = crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex');
        }
      }
    }
    await walk(root);
    return out;
  }

  function snapshotFor(label: string, provider: SnapshotProviderName, buckets: SnapshotHistoryBucket[]): PromptFuelMachineSnapshotV2 {
    return {
      schemaVersion: SNAPSHOT_SCHEMA_V1,
      writerVersion: 'test',
      generatedAtEpochMs: Date.now(),
      machineLabel: label,
      providerUsage: [{ provider, sourceLabel: provider, stale: false, source: 'localSession', sourceConfidence: 'apiEquivalentEstimate', historyBuckets: buckets }]
    };
  }

  it('reads an imported archive from a temp tree, folds it in views, and leaves every file byte-identical', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-fold-test-'));
    try {
      const phoenixBuckets = [bucket('2026-12-09', 'claude', 'claude-sonnet-x', { input: 1000, output: 200, cacheCreation: 300, cacheRead: 5000 }, 10)];
      await writeSnapshotHistoryArchives(root, snapshotFor('PHOENIX', 'claude', phoenixBuckets), 'PHOENIX');
      await writeSnapshotHistoryArchives(root, snapshotFor('laptop', 'claude', LAPTOP_CLAUDE_SOURCE.historyBuckets!), 'laptop');

      const before = await hashTree(root);
      assert.deepEqual(Object.keys(before).sort().map(f => f.replace(/\\/g, '/')), ['archive/PHOENIX/2026-12.json', 'archive/laptop/2026-12.json']);

      const read = await readMachineSnapshots({ readEnabled: true, readPath: root });
      assert.deepEqual(read.errors, []);
      const sources = read.archiveSources ?? [];
      const raw = claudeHistory([LOCAL_CLAUDE_DAY]);

      for (let refresh = 0; refresh < 3; refresh++) {
        const view = foldMachinesIntoLocalHistory({ machineLabel: 'PHOENIX', archiveSources: sources, folds: FOLD, claudeUsageHistory: raw });
        assert.equal(view.claudeUsageHistory!.totalTokens, raw.totalTokens + 494);
        const projection = buildRemoteUsageProjection(sources, new Set(['PHOENIX/claude', 'laptop/claude']), undefined, FOLD);
        assert.equal(projection.claudeHistoryPoints.reduce((sum, p) => sum + p.totalTokens, 0), 6500 + 494);
      }

      // The writer's input is the RAW history; rewriting archives from it must not pick up folded usage.
      const rawBuckets = raw.days.map(day => bucket(day.dateKey, 'claude', day.modelUsage[0].model, { input: day.inputTokens, output: day.outputTokens, cacheCreation: day.cacheCreationInputTokens, cacheRead: day.cacheReadInputTokens }, day.assistantMessages));
      await writeSnapshotHistoryArchives(root, snapshotFor('PHOENIX', 'claude', rawBuckets), 'PHOENIX');
      const archive = JSON.parse(await fs.readFile(path.join(root, 'archive', 'PHOENIX', '2026-12.json'), 'utf-8'));
      assert.equal(archive.archiveSchemaVersion, SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION);
      assert.equal(archive.providers[0].historyBuckets[0].inputTokens, 1050, 'PHOENIX archive keeps only PHOENIX usage');

      const after = await hashTree(root);
      assert.equal(after['archive/laptop/2026-12.json'.replace(/\//g, path.sep)], before['archive/laptop/2026-12.json'.replace(/\//g, path.sep)], 'folded machine archive is never rewritten');
      assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'no new files appear');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('checkArchiveImport (older or less complete exports)', () => {
  function archive(overrides: Partial<{ generatedAtEpochMs: number; machineLabel: string; month: string; buckets: SnapshotHistoryBucket[] }> = {}) {
    return {
      schemaVersion: SNAPSHOT_SCHEMA_V1,
      archiveSchemaVersion: SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION,
      writerVersion: 'test',
      generatedAtEpochMs: overrides.generatedAtEpochMs ?? 2000,
      machineLabel: overrides.machineLabel ?? 'laptop',
      month: overrides.month ?? '2026-12',
      providers: [{ provider: 'claude', historyBuckets: overrides.buckets ?? [bucket('2026-12-09', 'claude', 'm', { input: 100, output: 10 }, 5)] }]
    };
  }

  it('accepts a first import', () => {
    assert.equal(checkArchiveImport(archive(), undefined).verdict, 'initial');
  });

  it('treats repeating the same export as an identical no-op', () => {
    assert.equal(checkArchiveImport(archive(), archive()).verdict, 'identical');
  });

  it('accepts a newer export that only grows or adds days', () => {
    const grown = archive({ generatedAtEpochMs: 3000, buckets: [bucket('2026-12-09', 'claude', 'm', { input: 150, output: 10 }, 6), bucket('2026-12-10', 'claude', 'm', { input: 1 }, 1)] });
    const result = checkArchiveImport(grown, archive());
    assert.equal(result.verdict, 'safe');
    assert.equal(result.growthDays, 2);
  });

  it('rejects an older export', () => {
    const result = checkArchiveImport(archive({ generatedAtEpochMs: 1000 }), archive());
    assert.equal(result.verdict, 'unsafe');
    assert.match(result.reasons.join(' '), /older/);
  });

  it('rejects a partial export that shrinks tokens or activity', () => {
    const smaller = archive({ generatedAtEpochMs: 3000, buckets: [bucket('2026-12-09', 'claude', 'm', { input: 10 }, 1)] });
    const result = checkArchiveImport(smaller, archive());
    assert.equal(result.verdict, 'unsafe');
    assert.match(result.reasons.join(' '), /fewer tokens/);
    assert.match(result.reasons.join(' '), /fewer messages/);
  });

  it('rejects an export that drops a day or a model the existing archive holds', () => {
    const dropsDay = archive({ generatedAtEpochMs: 3000, buckets: [bucket('2026-12-10', 'claude', 'm', { input: 999 }, 9)] });
    assert.match(checkArchiveImport(dropsDay, archive()).reasons.join(' '), /missing from the candidate/);
    const swapsModel = archive({ generatedAtEpochMs: 3000, buckets: [bucket('2026-12-09', 'claude', 'other-model', { input: 500, output: 10 }, 9)] });
    assert.match(checkArchiveImport(swapsModel, archive()).reasons.join(' '), /model m has fewer .*\(model missing\)/);
  });

  it('rejects a different machine or month', () => {
    assert.equal(checkArchiveImport(archive({ machineLabel: 'someone-else', generatedAtEpochMs: 3000 }), archive()).verdict, 'unsafe');
    assert.equal(checkArchiveImport(archive({ month: '2026-11', generatedAtEpochMs: 3000, buckets: [bucket('2026-11-09', 'claude', 'm', { input: 100, output: 10 }, 5)] }), archive()).verdict, 'unsafe');
  });

  it('reports invalid candidate or existing archives instead of approving', () => {
    assert.equal(checkArchiveImport({ nope: true }, undefined).verdict, 'invalid');
    assert.equal(checkArchiveImport(archive(), { nope: true }).verdict, 'invalid');
    assert.equal(checkArchiveImport({ ...archive(), provenance: 'added-field' }, undefined).verdict, 'invalid');
  });
});

describe('fold source order and unresolved folds', () => {
  it('picks the same bucket regardless of source order, even when totals tie', () => {
    const a = source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'm', { input: 100 }, 1)]);
    const b = source('laptop', 'claude', [bucket('2026-12-09', 'claude', 'm', { cacheRead: 100 }, 1)]);
    assert.deepEqual(collectFoldedBuckets([a, b], FOLD, 'PHOENIX', 'claude'), collectFoldedBuckets([b, a], FOLD, 'PHOENIX', 'claude'));
  });

  it('reports folds that cannot take effect: empty viewer label, unknown destination, unknown source', () => {
    const known = ['PHOENIX', 'WATCHER', 'laptop'];
    assert.deepEqual(describeUnresolvedFolds(FOLD, 'PHOENIX', known), []);
    assert.deepEqual(describeUnresolvedFolds(EMPTY_MACHINE_FOLDS, '', known), []);
    assert.match(describeUnresolvedFolds(FOLD, '', known).join(' '), /machineLabel is empty/);
    assert.match(describeUnresolvedFolds(folds({ laptop: 'Phoenix' }), 'PHOENIX', known).join(' '), /destination "Phoenix"/);
    assert.match(describeUnresolvedFolds(folds({ ghost: 'PHOENIX' }), 'PHOENIX', known).join(' '), /source "ghost"/);
    assert.deepEqual(describeUnresolvedFolds(folds({ laptop: 'WATCHER' }), 'PHOENIX', known), [], 'a remote destination found in the folder resolves');
  });
});

describe('history view builder (controller wiring, without the vscode runtime)', () => {
  const context = { machineLabel: 'PHOENIX', archiveSources: [LAPTOP_CLAUDE_SOURCE], folds: FOLD };

  it('memoizes by identity, recomputes on a new context or raw history, and never mutates raw', () => {
    const build = createHistoryViewBuilder();
    const raw = deepFreeze(claudeHistory([LOCAL_CLAUDE_DAY]));
    const first = build(raw, undefined, context);
    assert.equal(build(raw, undefined, context), first, 'same inputs reuse the view');
    assert.equal(first.claudeUsageHistory!.totalTokens, raw.totalTokens + 494);

    const nextContext = { ...context };
    const second = build(raw, undefined, nextContext);
    assert.notEqual(second, first);
    assert.deepEqual(second, first);

    const rawAfterStage = claudeHistory([LOCAL_CLAUDE_DAY, claudeDay('2026-12-10', [claudeModelUsage('m', { input: 1 }, 1)])]);
    assert.equal(build(rawAfterStage, undefined, nextContext).claudeUsageHistory!.totalTokens, rawAfterStage.totalTokens + 494);
  });

  it('shows raw totals again when the mapping is removed, and repeated views never accumulate', () => {
    const build = createHistoryViewBuilder();
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const folded = build(raw, undefined, context).claudeUsageHistory!.totalTokens;
    for (let i = 0; i < 4; i++) {
      assert.equal(build(raw, undefined, { ...context }).claudeUsageHistory!.totalTokens, folded);
    }
    const removed = build(raw, undefined, { ...context, folds: EMPTY_MACHINE_FOLDS });
    assert.equal(removed.claudeUsageHistory, raw);
    assert.equal(build(raw, undefined, undefined).claudeUsageHistory, raw);
  });

  it('feeding a view back into the builder is the one thing that would double count (raw must stay raw)', () => {
    const build = createHistoryViewBuilder();
    const raw = claudeHistory([LOCAL_CLAUDE_DAY]);
    const view = build(raw, undefined, context).claudeUsageHistory!;
    const doubleFolded = build(view, undefined, { ...context }).claudeUsageHistory!;
    assert.equal(doubleFolded.totalTokens, raw.totalTokens + 2 * 494, 'documents why latest.* must never receive a view');
  });
});

describe('checkArchiveImport category-level safety', () => {
  const base = (buckets: SnapshotHistoryBucket[], generatedAtEpochMs: number) => ({
    schemaVersion: SNAPSHOT_SCHEMA_V1,
    archiveSchemaVersion: SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION,
    writerVersion: 'test',
    generatedAtEpochMs,
    machineLabel: 'laptop',
    month: '2026-12',
    providers: [{ provider: 'claude', historyBuckets: buckets }]
  });

  it('rejects an equal-total candidate that shifts tokens between categories', () => {
    const existing = base([bucket('2026-12-09', 'claude', 'm', { input: 100, output: 10 }, 5)], 1000);
    const shifted = base([bucket('2026-12-09', 'claude', 'm', { cacheRead: 110 }, 5)], 2000);
    const result = checkArchiveImport(shifted, existing);
    assert.equal(result.verdict, 'unsafe');
    assert.match(result.reasons.join(' '), /fewer inputTokens/);
    assert.match(result.reasons.join(' '), /model m has fewer inputTokens, outputTokens/);
  });

  it('rejects dropping a reasoning-only bucket', () => {
    const existing = base([{ dateKey: '2026-12-09', reasoningOutputTokens: 50 }], 1000);
    const dropped = base([{ dateKey: '2026-12-09' }], 2000);
    assert.equal(checkArchiveImport(dropped, existing).verdict, 'unsafe');
  });
});

describe('check-fold-import CLI', () => {
  const script = path.resolve(__dirname, '..', '..', 'scripts', 'check-fold-import.cjs');

  function run(args: string[]) {
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf-8' });
  }

  function archiveFile(buckets: SnapshotHistoryBucket[], generatedAtEpochMs: number, month = '2026-12'): string {
    return JSON.stringify({
      schemaVersion: SNAPSHOT_SCHEMA_V1,
      archiveSchemaVersion: SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION,
      writerVersion: 'test',
      generatedAtEpochMs,
      machineLabel: 'laptop',
      month,
      providers: [{ provider: 'claude', historyBuckets: buckets }]
    });
  }

  async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-fold-cli-'));
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  it('exits 0 for a first import, 0 for growth, 1 for a shrinking export, 2 for a mistyped --existing', async () => {
    await withTemp(async dir => {
      const day = (input: number) => [bucket('2026-12-09', 'claude', 'm', { input }, 2)];
      const oldFile = path.join(dir, 'old.json');
      const newFile = path.join(dir, 'new.json');
      const smallFile = path.join(dir, 'small.json');
      await fs.writeFile(oldFile, archiveFile(day(100), 1000));
      await fs.writeFile(newFile, archiveFile(day(200), 2000));
      await fs.writeFile(smallFile, archiveFile(day(50), 3000));

      assert.equal(run(['--candidate', oldFile]).status, 0);
      assert.equal(run(['--candidate', newFile, '--existing', oldFile]).status, 0);
      assert.equal(run(['--candidate', smallFile, '--existing', newFile]).status, 1);
      const typo = run(['--candidate', newFile, '--existing', path.join(dir, 'missing.json')]);
      assert.equal(typo.status, 2);
      assert.doesNotMatch(typo.stdout, /INITIAL/);
      assert.equal(run([]).status, 2);
    });
  });

  it('in directory mode flags months that would be dropped, and rejects a nested existing layout', async () => {
    await withTemp(async dir => {
      const existing = path.join(dir, 'existing');
      const candidate = path.join(dir, 'candidate');
      await fs.mkdir(existing);
      await fs.mkdir(candidate);
      const day = [bucket('2026-11-09', 'claude', 'm', { input: 10 }, 1)];
      await fs.writeFile(path.join(existing, '2026-11.json'), archiveFile(day, 1000, '2026-11'));
      await fs.writeFile(path.join(existing, '2026-12.json'), archiveFile([bucket('2026-12-09', 'claude', 'm', { input: 10 }, 1)], 1000));
      await fs.writeFile(path.join(candidate, '2026-12.json'), archiveFile([bucket('2026-12-09', 'claude', 'm', { input: 20 }, 1)], 2000));

      const dropped = run(['--candidate', candidate, '--existing', existing]);
      assert.equal(dropped.status, 1);
      assert.match(dropped.stdout, /2026-11\.json: UNSAFE/);

      await fs.mkdir(path.join(existing, '2026'));
      assert.equal(run(['--candidate', candidate, '--existing', existing]).status, 2);
    });
  });
});

describe('hardening from the security review', () => {
  it('ignores folded buckets with absurd values so sums cannot overflow or lose precision', () => {
    const huge = source('laptop', 'claude', [
      bucket('2026-12-09', 'claude', 'm', { input: 1.7e308 }, 1),
      bucket('2026-12-10', 'claude', 'm', { input: MAX_FOLDED_FIELD_VALUE + 1 }, 1),
      bucket('2026-12-11', 'claude', 'm', { input: MAX_FOLDED_FIELD_VALUE }, 1)
    ]);
    const twin = structuredClone(huge);
    twin.machineLabel = 'desk';
    const both = folds({ laptop: 'PHOENIX', desk: 'PHOENIX' });
    const collected = collectFoldedBuckets([huge, twin], both, 'PHOENIX', 'claude');
    assert.deepEqual(collected.map(b => b.dateKey), ['2026-12-11']);
    assert.ok(Number.isSafeInteger(collected[0].inputTokens!) || collected[0].inputTokens! <= 2 * MAX_FOLDED_FIELD_VALUE);
    assert.ok(Number.isFinite(collected[0].inputTokens));
  });

  it('keeps control characters out of fold warnings (no forged log lines)', () => {
    const warnings = resolveMachineFolds({ 'a\nFAKE log line': 1, ok: 'a\u001b[31mred' }).warnings.join('');
    assert.doesNotMatch(warnings, /[\u0000-\u001f]/);
  });

  it('guard applies the reader\'s forbidden-content rules (path-like values are rejected)', () => {
    const archive = {
      schemaVersion: SNAPSHOT_SCHEMA_V1,
      archiveSchemaVersion: SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION,
      writerVersion: 'test',
      generatedAtEpochMs: 1000,
      machineLabel: 'C:\\Users\\someone\\laptop',
      month: '2026-12',
      providers: [{ provider: 'claude', historyBuckets: [bucket('2026-12-09', 'claude', 'm', { input: 1 }, 1)] }]
    };
    assert.equal(checkArchiveImport(archive, undefined).verdict, 'invalid');
  });

  it('CLI rejects a dangling --existing flag, does not echo file content, and refuses symlinks', async () => {
    const script = path.resolve(__dirname, '..', '..', 'scripts', 'check-fold-import.cjs');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-fold-cli-sec-'));
    try {
      const notJson = path.join(dir, 'not-json.json');
      await fs.writeFile(notJson, 'SECRET_VALUE=abcdef not json');
      const missingValue = spawnSync(process.execPath, [script, '--candidate', notJson, '--existing'], { encoding: 'utf-8' });
      assert.equal(missingValue.status, 2);
      const parse = spawnSync(process.execPath, [script, '--candidate', notJson], { encoding: 'utf-8' });
      assert.equal(parse.status, 2);
      assert.doesNotMatch(parse.stdout + parse.stderr, /SECRET_VALUE/);

      const link = path.join(dir, 'link.json');
      let linked = true;
      try {
        await fs.symlink(notJson, link);
      } catch {
        linked = false; // symlink creation can need privileges on Windows
      }
      if (linked) {
        const viaLink = spawnSync(process.execPath, [script, '--candidate', link], { encoding: 'utf-8' });
        assert.equal(viaLink.status, 2);
        assert.match(viaLink.stdout, /not a regular file/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
