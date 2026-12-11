import type { ClaudeHistoryModelUsage, ClaudeHistoryUsageBucket, ClaudeUsageHistory } from '../providers/claudeDayBucketScanner';
import type { CodexCorrelatedHistory, CodexCorrelatedHistoryBucket, CodexCorrelatedHistoryModelUsage } from '../providers/codexCorrelatedDayBucketScanner';
import type { ValidatedSnapshot } from './readMachineSnapshots';
import { bucketTokens, cloneSnapshotHistoryBucket, codexBucketHasCorrelatedEvidence, shouldReplaceHistoryBucket } from './historyBucketMerge';
import type { SanitizedHistorySource, SnapshotBucketModel, SnapshotHistoryBucket, SnapshotProviderName } from './types';
import { displayTotalTokens, normalizeTokenComponents, sumTokens, type NormalizedTokenComponents } from './tokenMath';
import { collectFoldedBuckets, type MachineFoldMap } from './machineFold';

export interface LocalHistorySupplementResult {
  claudeUsageHistory?: ClaudeUsageHistory;
  codexCorrelatedHistory?: CodexCorrelatedHistory;
}

interface SupplementOptions {
  machineLabel?: string;
  archiveSources: SanitizedHistorySource[];
  claudeUsageHistory?: ClaudeUsageHistory;
  codexCorrelatedHistory?: CodexCorrelatedHistory;
  /** Called when an archived day replaced a smaller local day, so callers can log it. */
  onArchiveKept?: (provider: SnapshotProviderName, dateKey: string) => void;
}

export function filterSelfSourceIds(
  sourceIds: ReadonlyArray<string>,
  machineLabel?: string
): string[] {
  if (!machineLabel) {
    return [...sourceIds];
  }
  const selfPrefix = `${machineLabel}/`;
  return sourceIds.filter(sourceId => !sourceId.startsWith(selfPrefix));
}

export function filterSelfSnapshots(
  snapshots: ReadonlyArray<ValidatedSnapshot>,
  machineLabel?: string
): ValidatedSnapshot[] {
  if (!machineLabel) {
    return [...snapshots];
  }
  return snapshots.filter(snapshot => snapshot.snapshot.machineLabel !== machineLabel);
}

export function supplementLocalHistoryWithSelfArchives(
  options: SupplementOptions
): LocalHistorySupplementResult {
  if (!options.machineLabel) {
    return {
      claudeUsageHistory: options.claudeUsageHistory,
      codexCorrelatedHistory: options.codexCorrelatedHistory
    };
  }

  const selfArchiveSources = options.archiveSources.filter(source =>
    source.machineLabel === options.machineLabel &&
    !source.stale &&
    (source.provider === 'claude' || source.provider === 'codex')
  );

  if (selfArchiveSources.length === 0) {
    return {
      claudeUsageHistory: options.claudeUsageHistory,
      codexCorrelatedHistory: options.codexCorrelatedHistory
    };
  }

  return {
    claudeUsageHistory: options.claudeUsageHistory
      ? supplementClaudeHistory(
        options.claudeUsageHistory,
        collectSelfArchiveBuckets(selfArchiveSources, 'claude'),
        dateKey => options.onArchiveKept?.('claude', dateKey)
      )
      : undefined,
    codexCorrelatedHistory: options.codexCorrelatedHistory
      ? supplementCodexHistory(
        options.codexCorrelatedHistory,
        collectSelfArchiveBuckets(selfArchiveSources, 'codex'),
        dateKey => options.onArchiveKept?.('codex', dateKey)
      )
      : undefined
  };
}

interface FoldViewOptions {
  machineLabel?: string;
  archiveSources: SanitizedHistorySource[];
  folds: MachineFoldMap;
  claudeUsageHistory?: ClaudeUsageHistory;
  codexCorrelatedHistory?: CodexCorrelatedHistory;
}

/**
 * Builds the displayed local history for this machine by ADDING the archived history of
 * every machine folded into it. This is a derived view: it must be computed from the raw
 * local-plus-self-archive history on demand and never be stored back into that history,
 * written to an archive or snapshot, or fed into the scan cache. Applying it to its own
 * output would add the folded usage twice. When nothing folds into this machine the
 * inputs are returned unchanged (same object identity).
 */
export function foldMachinesIntoLocalHistory(options: FoldViewOptions): LocalHistorySupplementResult {
  const destination = options.machineLabel?.trim();
  if (!destination || options.folds.size === 0) {
    return {
      claudeUsageHistory: options.claudeUsageHistory,
      codexCorrelatedHistory: options.codexCorrelatedHistory
    };
  }

  return {
    claudeUsageHistory: options.claudeUsageHistory
      ? foldClaudeHistory(
        options.claudeUsageHistory,
        collectFoldedBuckets(options.archiveSources, options.folds, destination, 'claude')
      )
      : undefined,
    codexCorrelatedHistory: options.codexCorrelatedHistory
      ? foldCodexHistory(
        options.codexCorrelatedHistory,
        collectFoldedBuckets(options.archiveSources, options.folds, destination, 'codex')
      )
      : undefined
  };
}

function foldClaudeHistory(history: ClaudeUsageHistory, foldedBuckets: SnapshotHistoryBucket[]): ClaudeUsageHistory {
  if (foldedBuckets.length === 0) {
    return history;
  }
  const daysByDate = new Map<string, ClaudeHistoryUsageBucket>();
  for (const day of history.days) {
    daysByDate.set(day.dateKey, cloneClaudeDay(day));
  }
  for (const bucket of foldedBuckets) {
    const folded = snapshotBucketToClaudeDay(bucket);
    const existing = daysByDate.get(bucket.dateKey);
    daysByDate.set(bucket.dateKey, existing ? addClaudeDays(existing, folded) : folded);
  }
  return rebuildClaudeHistory(history, Array.from(daysByDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey)));
}

function foldCodexHistory(history: CodexCorrelatedHistory, foldedBuckets: SnapshotHistoryBucket[]): CodexCorrelatedHistory {
  if (foldedBuckets.length === 0) {
    return history;
  }
  const daysByDate = new Map<string, CodexCorrelatedHistoryBucket>();
  for (const day of history.days) {
    daysByDate.set(day.dateKey, cloneCodexDay(day));
  }
  for (const bucket of foldedBuckets) {
    const folded = snapshotBucketToCodexDay(bucket);
    const existing = daysByDate.get(bucket.dateKey);
    daysByDate.set(bucket.dateKey, existing ? addCodexDays(existing, folded) : folded);
  }
  return rebuildCodexHistory(history, Array.from(daysByDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey)));
}

function addClaudeDays(base: ClaudeHistoryUsageBucket, added: ClaudeHistoryUsageBucket): ClaudeHistoryUsageBucket {
  const modelUsage = addModelUsage(base.modelUsage, added.modelUsage);
  return {
    ...base,
    available: true,
    assistantMessages: base.assistantMessages + added.assistantMessages,
    inputTokens: base.inputTokens + added.inputTokens,
    outputTokens: base.outputTokens + added.outputTokens,
    cacheCreationInputTokens: base.cacheCreationInputTokens + added.cacheCreationInputTokens,
    cacheReadInputTokens: base.cacheReadInputTokens + added.cacheReadInputTokens,
    totalTokens: base.totalTokens + added.totalTokens,
    models: modelUsage.map(model => model.model),
    modelUsage,
    recordsMatched: base.recordsMatched + added.recordsMatched
  };
}

function addCodexDays(base: CodexCorrelatedHistoryBucket, added: CodexCorrelatedHistoryBucket): CodexCorrelatedHistoryBucket {
  const modelUsage = addModelUsage(base.modelUsage, added.modelUsage);
  return {
    ...base,
    available: true,
    assistantMessages: base.assistantMessages + added.assistantMessages,
    correlatedTurns: base.correlatedTurns + added.correlatedTurns,
    inputTokens: base.inputTokens + added.inputTokens,
    outputTokens: base.outputTokens + added.outputTokens,
    cacheCreationInputTokens: base.cacheCreationInputTokens + added.cacheCreationInputTokens,
    cacheReadInputTokens: base.cacheReadInputTokens + added.cacheReadInputTokens,
    reasoningOutputTokens: base.reasoningOutputTokens + added.reasoningOutputTokens,
    totalTokens: base.totalTokens + added.totalTokens,
    models: modelUsage.map(model => model.model),
    modelUsage,
    recordsMatched: base.recordsMatched + added.recordsMatched
  };
}

const MODEL_USAGE_NUMERIC_FIELDS = [
  'assistantMessages', 'inputTokens', 'outputTokens', 'cacheCreationInputTokens',
  'cacheReadInputTokens', 'reasoningOutputTokens', 'totalTokens'
] as const;

function addModelUsage<T extends ClaudeHistoryModelUsage>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): T[] {
  const byModel = new Map<string, T>();
  for (const entry of [...left, ...right]) {
    const existing = byModel.get(entry.model);
    if (!existing) {
      byModel.set(entry.model, { ...entry });
      continue;
    }
    const target = existing as unknown as Record<string, number>;
    const source = entry as unknown as Record<string, number>;
    for (const field of MODEL_USAGE_NUMERIC_FIELDS) {
      if (typeof target[field] === 'number') {
        target[field] += source[field] ?? 0;
      }
    }
  }
  return Array.from(byModel.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

function collectSelfArchiveBuckets(
  sources: SanitizedHistorySource[],
  provider: SnapshotProviderName
): SnapshotHistoryBucket[] {
  const byDate = new Map<string, SnapshotHistoryBucket>();

  for (const source of sources) {
    if (source.provider !== provider) {
      continue;
    }
    for (const bucket of source.historyBuckets ?? []) {
      const cloned = cloneSnapshotHistoryBucket(bucket);
      if (!cloned || !snapshotBucketHasData(cloned, provider)) {
        continue;
      }
      const existing = byDate.get(cloned.dateKey);
      if (!existing || shouldReplaceHistoryBucket(existing, cloned)) {
        byDate.set(cloned.dateKey, cloned);
      }
    }
  }

  return Array.from(byDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

function supplementClaudeHistory(
  history: ClaudeUsageHistory | undefined,
  archiveBuckets: SnapshotHistoryBucket[],
  onArchiveKept?: (dateKey: string) => void
): ClaudeUsageHistory | undefined {
  if (archiveBuckets.length === 0) {
    return history;
  }

  const daysByDate = new Map<string, ClaudeHistoryUsageBucket>();
  for (const day of history?.days ?? []) {
    daysByDate.set(day.dateKey, cloneClaudeDay(day));
  }

  for (const bucket of archiveBuckets) {
    const existing = daysByDate.get(bucket.dateKey);
    if (existing && localClaudeDayHasData(existing)) {
      if (!archiveDayHasMoreUsage(bucket, 'claude', displayTotalTokens(existing), existing.assistantMessages)) {
        continue;
      }
      onArchiveKept?.(bucket.dateKey);
    }
    daysByDate.set(bucket.dateKey, snapshotBucketToClaudeDay(bucket));
  }

  return rebuildClaudeHistory(history, Array.from(daysByDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey)));
}

function supplementCodexHistory(
  history: CodexCorrelatedHistory | undefined,
  archiveBuckets: SnapshotHistoryBucket[],
  onArchiveKept?: (dateKey: string) => void
): CodexCorrelatedHistory | undefined {
  if (archiveBuckets.length === 0) {
    return history;
  }

  const daysByDate = new Map<string, CodexCorrelatedHistoryBucket>();
  for (const day of history?.days ?? []) {
    daysByDate.set(day.dateKey, cloneCodexDay(day));
  }

  for (const bucket of archiveBuckets) {
    const existing = daysByDate.get(bucket.dateKey);
    if (existing && localCodexDayHasData(existing)) {
      if (!archiveDayHasMoreUsage(bucket, 'codex', displayTotalTokens(existing), existing.correlatedTurns)) {
        continue;
      }
      onArchiveKept?.(bucket.dateKey);
    }
    daysByDate.set(bucket.dateKey, snapshotBucketToCodexDay(bucket));
  }

  return rebuildCodexHistory(history, Array.from(daysByDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey)));
}

/**
 * A local scan normally wins for a day it has data for. When the archived bucket for that day
 * records more usage (provider transcripts for the day were partly removed), the whole archived
 * bucket is used instead; the two are never summed or mixed field by field.
 */
function archiveDayHasMoreUsage(
  archive: SnapshotHistoryBucket,
  provider: SnapshotProviderName,
  localTokens: number,
  localActivity: number
): boolean {
  const archiveTokens = bucketTokens(archive);
  if (archiveTokens !== localTokens) {
    return archiveTokens > localTokens;
  }
  return snapshotBucketActivity(archive, provider) > localActivity;
}

function snapshotBucketHasData(bucket: SnapshotHistoryBucket, provider: SnapshotProviderName): boolean {
  if (provider === 'codex') {
    return codexBucketHasCorrelatedEvidence(bucket);
  }
  if (displayTotalTokens(bucket) > 0) {
    return true;
  }
  const activity = bucket.messages ?? bucket.turns ?? bucket.requests ?? 0;
  if (activity > 0) {
    return true;
  }
  return (bucket.models ?? []).some(model => displayTotalTokens(model) > 0);
}

function localClaudeDayHasData(day: ClaudeHistoryUsageBucket): boolean {
  return day.totalTokens > 0 ||
    day.assistantMessages > 0 ||
    day.recordsMatched > 0 ||
    day.modelUsage.some(model => model.totalTokens > 0 || model.assistantMessages > 0);
}

function localCodexDayHasData(day: CodexCorrelatedHistoryBucket): boolean {
  return day.totalTokens > 0 ||
    day.correlatedTurns > 0 ||
    day.assistantMessages > 0 ||
    day.recordsMatched > 0 ||
    day.modelUsage.some(model => model.totalTokens > 0 || model.assistantMessages > 0);
}

function bucketTokenComponents(bucket: SnapshotHistoryBucket): NormalizedTokenComponents {
  const direct = normalizeTokenComponents(bucket);
  if (displayTotalTokens(bucket) > 0) {
    return direct;
  }
  return (bucket.models ?? []).reduce<NormalizedTokenComponents>((acc, model) => sumTokens(acc, model), {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    reasoningOutputTokens: 0
  });
}

function snapshotBucketActivity(bucket: SnapshotHistoryBucket, provider: SnapshotProviderName): number {
  return provider === 'codex'
    ? bucket.turns ?? bucket.requests ?? bucket.messages ?? 0
    : bucket.messages ?? bucket.turns ?? bucket.requests ?? 0;
}

function snapshotModelActivity(model: SnapshotBucketModel, provider: SnapshotProviderName): number {
  return provider === 'codex'
    ? model.turns ?? model.requests ?? model.messages ?? 0
    : model.messages ?? model.turns ?? model.requests ?? 0;
}

function snapshotBucketToClaudeDay(bucket: SnapshotHistoryBucket): ClaudeHistoryUsageBucket {
  const tokens = bucketTokenComponents(bucket);
  const assistantMessages = snapshotBucketActivity(bucket, 'claude');
  const modelUsage = (bucket.models ?? [])
    .map(model => snapshotModelToClaudeModel(model))
    .filter((model): model is ClaudeHistoryModelUsage => model !== undefined)
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    available: true,
    dateKey: bucket.dateKey,
    dateLabel: bucket.dateKey,
    assistantMessages,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheCreationInputTokens: tokens.cacheCreationTokens,
    cacheReadInputTokens: tokens.cacheReadTokens,
    totalTokens: displayTotalTokens(tokens),
    models: modelUsage.map(model => model.model),
    modelUsage,
    filesFound: 0,
    filesInspected: 0,
    recordsRead: 0,
    recordsMatched: Math.max(assistantMessages, modelUsage.length, displayTotalTokens(tokens) > 0 ? 1 : 0),
    fileReadErrors: 0
  };
}

function snapshotModelToClaudeModel(model: SnapshotBucketModel): ClaudeHistoryModelUsage | undefined {
  const tokens = normalizeTokenComponents(model);
  const totalTokens = displayTotalTokens(tokens);
  const assistantMessages = snapshotModelActivity(model, 'claude');
  if (!model.model || (totalTokens <= 0 && assistantMessages <= 0)) {
    return undefined;
  }
  return {
    model: model.model,
    assistantMessages,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheCreationInputTokens: tokens.cacheCreationTokens,
    cacheReadInputTokens: tokens.cacheReadTokens,
    totalTokens
  };
}

function snapshotBucketToCodexDay(bucket: SnapshotHistoryBucket): CodexCorrelatedHistoryBucket {
  const tokens = bucketTokenComponents(bucket);
  const correlatedTurns = snapshotBucketActivity(bucket, 'codex');
  const modelUsage = (bucket.models ?? [])
    .map(model => snapshotModelToCodexModel(model))
    .filter((model): model is CodexCorrelatedHistoryModelUsage => model !== undefined)
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    available: true,
    dateKey: bucket.dateKey,
    dateLabel: bucket.dateKey,
    assistantMessages: correlatedTurns,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheCreationInputTokens: tokens.cacheCreationTokens,
    cacheReadInputTokens: tokens.cacheReadTokens,
    reasoningOutputTokens: tokens.reasoningOutputTokens,
    totalTokens: displayTotalTokens(tokens),
    models: modelUsage.map(model => model.model),
    modelUsage,
    correlatedTurns,
    filesFound: 0,
    filesInspected: 0,
    recordsRead: 0,
    recordsMatched: Math.max(correlatedTurns, modelUsage.length, displayTotalTokens(tokens) > 0 ? 1 : 0),
    fileReadErrors: 0,
    skippedMissingTokenData: 0,
    skippedMissingModel: 0,
    skippedMissingBaseline: 0,
    skippedNegativeDelta: 0
  };
}

function snapshotModelToCodexModel(model: SnapshotBucketModel): CodexCorrelatedHistoryModelUsage | undefined {
  const tokens = normalizeTokenComponents(model);
  const totalTokens = displayTotalTokens(tokens);
  const assistantMessages = snapshotModelActivity(model, 'codex');
  if (!model.model || (totalTokens <= 0 && assistantMessages <= 0)) {
    return undefined;
  }
  return {
    model: model.model,
    assistantMessages,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheCreationInputTokens: tokens.cacheCreationTokens,
    cacheReadInputTokens: tokens.cacheReadTokens,
    reasoningOutputTokens: tokens.reasoningOutputTokens,
    totalTokens
  };
}

function cloneClaudeDay(day: ClaudeHistoryUsageBucket): ClaudeHistoryUsageBucket {
  return {
    ...day,
    models: [...day.models],
    modelUsage: day.modelUsage.map(model => ({ ...model }))
  };
}

function cloneCodexDay(day: CodexCorrelatedHistoryBucket): CodexCorrelatedHistoryBucket {
  return {
    ...day,
    models: [...day.models],
    modelUsage: day.modelUsage.map(model => ({ ...model }))
  };
}

function rebuildClaudeHistory(
  base: ClaudeUsageHistory | undefined,
  days: ClaudeHistoryUsageBucket[]
): ClaudeUsageHistory {
  const modelUsage = aggregateClaudeModels(days);
  const assistantMessages = days.reduce((sum, day) => sum + day.assistantMessages, 0);
  const inputTokens = days.reduce((sum, day) => sum + day.inputTokens, 0);
  const outputTokens = days.reduce((sum, day) => sum + day.outputTokens, 0);
  const cacheCreationInputTokens = days.reduce((sum, day) => sum + day.cacheCreationInputTokens, 0);
  const cacheReadInputTokens = days.reduce((sum, day) => sum + day.cacheReadInputTokens, 0);

  return {
    available: days.some(localClaudeDayHasData),
    rangeLabel: base?.rangeLabel ?? 'Self archive history',
    totalDays: base?.totalDays ?? days.length,
    activeDays: days.filter(localClaudeDayHasData).length,
    days,
    assistantMessages,
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    totalTokens: inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens,
    modelUsage,
    filesFound: base?.filesFound ?? 0,
    filesInspected: base?.filesInspected ?? 0,
    recordsRead: base?.recordsRead ?? 0,
    recordsMatched: Math.max(base?.recordsMatched ?? 0, assistantMessages, modelUsage.length),
    fileReadErrors: base?.fileReadErrors ?? 0,
    ...(days.some(localClaudeDayHasData) ? {} : base?.error ? { error: base.error } : {})
  };
}

function rebuildCodexHistory(
  base: CodexCorrelatedHistory | undefined,
  days: CodexCorrelatedHistoryBucket[]
): CodexCorrelatedHistory {
  const modelUsage = aggregateCodexModels(days);
  const assistantMessages = days.reduce((sum, day) => sum + day.assistantMessages, 0);
  const correlatedTurns = days.reduce((sum, day) => sum + day.correlatedTurns, 0);
  const inputTokens = days.reduce((sum, day) => sum + day.inputTokens, 0);
  const outputTokens = days.reduce((sum, day) => sum + day.outputTokens, 0);
  const cacheCreationInputTokens = days.reduce((sum, day) => sum + day.cacheCreationInputTokens, 0);
  const cacheReadInputTokens = days.reduce((sum, day) => sum + day.cacheReadInputTokens, 0);
  const reasoningOutputTokens = days.reduce((sum, day) => sum + day.reasoningOutputTokens, 0);

  return {
    available: days.some(localCodexDayHasData),
    rangeLabel: base?.rangeLabel ?? 'Self archive history',
    totalDays: base?.totalDays ?? days.length,
    activeDays: days.filter(localCodexDayHasData).length,
    days,
    assistantMessages,
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    reasoningOutputTokens,
    totalTokens: inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens,
    modelUsage,
    filesFound: base?.filesFound ?? 0,
    filesInspected: base?.filesInspected ?? 0,
    recordsRead: base?.recordsRead ?? 0,
    recordsMatched: Math.max(base?.recordsMatched ?? 0, correlatedTurns, modelUsage.length),
    fileReadErrors: base?.fileReadErrors ?? 0,
    skippedMissingTokenData: base?.skippedMissingTokenData ?? 0,
    skippedMissingModel: base?.skippedMissingModel ?? 0,
    skippedMissingBaseline: base?.skippedMissingBaseline ?? 0,
    skippedNegativeDelta: base?.skippedNegativeDelta ?? 0,
    skippedTaskStartedWithoutTurnId: base?.skippedTaskStartedWithoutTurnId ?? 0,
    skippedTokenCountOutsideTurn: base?.skippedTokenCountOutsideTurn ?? 0,
    skippedCloseWithoutTurn: base?.skippedCloseWithoutTurn ?? 0,
    skippedCompletionTimestampMissing: base?.skippedCompletionTimestampMissing ?? 0,
    ...(days.some(localCodexDayHasData) ? {} : base?.error ? { error: base.error } : {})
  };
}

function aggregateClaudeModels(days: ClaudeHistoryUsageBucket[]): ClaudeHistoryModelUsage[] {
  const byModel = new Map<string, ClaudeHistoryModelUsage>();
  for (const day of days) {
    for (const model of day.modelUsage) {
      const existing = byModel.get(model.model) ?? {
        model: model.model,
        assistantMessages: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        totalTokens: 0
      };
      existing.assistantMessages += model.assistantMessages;
      existing.inputTokens += model.inputTokens;
      existing.outputTokens += model.outputTokens;
      existing.cacheCreationInputTokens += model.cacheCreationInputTokens;
      existing.cacheReadInputTokens += model.cacheReadInputTokens;
      existing.totalTokens += model.totalTokens;
      byModel.set(model.model, existing);
    }
  }
  return Array.from(byModel.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

function aggregateCodexModels(days: CodexCorrelatedHistoryBucket[]): CodexCorrelatedHistoryModelUsage[] {
  const byModel = new Map<string, CodexCorrelatedHistoryModelUsage>();
  for (const day of days) {
    for (const model of day.modelUsage) {
      const existing = byModel.get(model.model) ?? {
        model: model.model,
        assistantMessages: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0
      };
      existing.assistantMessages += model.assistantMessages;
      existing.inputTokens += model.inputTokens;
      existing.outputTokens += model.outputTokens;
      existing.cacheCreationInputTokens += model.cacheCreationInputTokens;
      existing.cacheReadInputTokens += model.cacheReadInputTokens;
      existing.reasoningOutputTokens += model.reasoningOutputTokens;
      existing.totalTokens += model.totalTokens;
      byModel.set(model.model, existing);
    }
  }
  return Array.from(byModel.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}
