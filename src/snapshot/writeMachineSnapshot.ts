import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { isAntigravityProvider, type ProviderUsageState, type LimitWindow, type QuotaSourceKind } from '../types';
import type { UsageDashboardSourceConfidence } from '../panel/usageDashboardModel';
import { EXTENSION_VERSION } from '../version';
import { sanitizeOpenAiCredits } from '../quota/openAiCredits';
import type {
  SnapshotProviderUsageV2,
  SnapshotHistoryBucket,
  SnapshotBucketModel,
  PromptFuelMachineSnapshotV2,
  SnapshotUsageMeter
} from './types';
import { sanitizeRefreshIntervalSeconds, SNAPSHOT_SCHEMA_V1 } from './types';
import { buildQuotaPools } from './quotaPools';
import { hasTokenData } from './tokenMath';
import { writeSnapshotHistoryArchives } from './historyArchive';
import {
  cleanupSnapshotFiles,
  writeSnapshotAtomic
} from './cleanupSnapshotFiles';
import { buildCompactSnapshot, writeCompactSnapshot, type CompactSnapshot } from './compactSnapshot';
import { normalizeConfiguredSnapshotPath } from '../configSources';

export interface SnapshotWriterConfig {
  enabled: boolean;
  machineLabel: string;
  path: string;
  refreshIntervalMinutes?: number;
  /** Providers whose source is on; others are dropped from the compact snapshot. */
  enabledProviders?: ProviderUsageState['provider'][];
}

/** Narrow allowlisted input for per-model contribution data from day-bucket scanners. */
export interface ModelContributionInput {
  model: string;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  reasoningOutputTokens?: number;
  assistantMessages?: number;
  turns?: number;
  requests?: number;
}

/** Narrow allowlisted input for per-day history exported to snapshots. */
export interface HistoryBucketInput {
  dateKey: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  reasoningOutputTokens?: number;
  messages?: number;
  turns?: number;
  modelUsage?: ModelContributionInput[];
}

export interface ProviderHistoryInput {
  buckets: HistoryBucketInput[];
}

function sanitizeMachineLabel(label: string): string {
  const sanitized = label.replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized || 'unknown';
}

function mapSourceKind(kind: QuotaSourceKind | undefined): SnapshotProviderUsageV2['source'] {
  switch (kind) {
    case 'authenticated':
      return 'authenticated';
    case 'statusLine':
      return 'localSession';
    case 'hook':
      return 'hook';
    case 'localSession':
      return 'localSession';
    case 'cache':
      return 'cache';
    case 'stale':
      return 'stale';
    default:
      return 'unknown';
  }
}

function deriveSourceConfidence(
  authStatus: string | undefined,
  sourceKind: QuotaSourceKind | undefined,
  stale: boolean | undefined
): UsageDashboardSourceConfidence {
  if (authStatus === 'success') {
    return 'quotaState';
  }
  if (stale) {
    return 'unavailable';
  }
  if (sourceKind === 'authenticated' || sourceKind === 'cache') {
    return 'quotaState';
  }
  if (sourceKind === 'localSession' || sourceKind === 'hook' || sourceKind === 'statusLine') {
    return 'apiEquivalentEstimate';
  }
  return 'unavailable';
}

function windowUsedPercent(window: LimitWindow | undefined): number | undefined {
  if (!window || window.synthesized || typeof window.usedPercentage !== 'number') {
    return undefined;
  }
  const pct = window.usedPercentage;
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return undefined;
  }
  return pct;
}

function safePositiveNumber(value: number | undefined | null): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function safeNonEmptyString(value: string | undefined): string | undefined {
  if (!value || typeof value !== 'string' || value.trim().length === 0) return undefined;
  return value.trim();
}

function buildSnapshotMeter(meter: NonNullable<ProviderUsageState['meters']>[number]): SnapshotUsageMeter | undefined {
  const id = safeNonEmptyString(meter.id);
  const label = safeNonEmptyString(meter.label);
  if (!id || !label) {
    return undefined;
  }

  const snapshotMeter: SnapshotUsageMeter = {
    id,
    label,
    scope: meter.scope
  };

  const windowSeconds = safePositiveNumber(meter.windowSeconds);
  const usedPercent = windowUsedPercent(meter.window);
  const resetAtEpochSeconds = safePositiveNumber(meter.window.resetsAtEpochSeconds);
  const expiresAtEpochSeconds = safePositiveNumber(meter.expiresAtEpochSeconds);

  if (windowSeconds !== undefined) snapshotMeter.windowSeconds = windowSeconds;
  if (usedPercent !== undefined) snapshotMeter.usedPercent = usedPercent;
  if (resetAtEpochSeconds !== undefined) snapshotMeter.resetAtEpochSeconds = resetAtEpochSeconds;
  if (meter.rollup !== undefined) snapshotMeter.rollup = meter.rollup;
  if (meter.temporary !== undefined) snapshotMeter.temporary = meter.temporary;
  if (expiresAtEpochSeconds !== undefined) snapshotMeter.expiresAtEpochSeconds = expiresAtEpochSeconds;

  return snapshotMeter;
}

function buildSnapshotBucketModelEntry(
  contribution: ModelContributionInput
): SnapshotBucketModel | undefined {
  const model = safeNonEmptyString(contribution.model);
  if (!model) {
    return undefined;
  }

  const entry: SnapshotBucketModel = { model };
  const inputTokens = safePositiveNumber(contribution.inputTokens);
  const outputTokens = safePositiveNumber(contribution.outputTokens);
  const cacheCreationTokens = safePositiveNumber(contribution.cacheCreationTokens);
  const cacheReadTokens = safePositiveNumber(contribution.cacheReadTokens);
  const reasoningOutputTokens = safePositiveNumber(contribution.reasoningOutputTokens);
  const assistantMessages = safePositiveNumber(contribution.assistantMessages);
  const turns = safePositiveNumber(contribution.turns);
  const requests = safePositiveNumber(contribution.requests);

  if (inputTokens !== undefined) entry.inputTokens = inputTokens;
  if (outputTokens !== undefined) entry.outputTokens = outputTokens;
  if (cacheCreationTokens !== undefined) entry.cacheCreationTokens = cacheCreationTokens;
  if (cacheReadTokens !== undefined) entry.cacheReadTokens = cacheReadTokens;
  if (reasoningOutputTokens !== undefined) entry.reasoningOutputTokens = reasoningOutputTokens;
  if (assistantMessages !== undefined) entry.messages = assistantMessages;
  if (turns !== undefined) entry.turns = turns;
  if (requests !== undefined) entry.requests = requests;

  return hasTokenData(entry) || assistantMessages !== undefined || turns !== undefined || requests !== undefined
    ? entry
    : undefined;
}

function buildHistoryBucketFromInput(input: HistoryBucketInput): SnapshotHistoryBucket | undefined {
  const dateKey = safeNonEmptyString(input.dateKey);
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return undefined;
  }

  const bucket: SnapshotHistoryBucket = { dateKey };
  const inputTokens = safePositiveNumber(input.inputTokens);
  const outputTokens = safePositiveNumber(input.outputTokens);
  const cacheCreationTokens = safePositiveNumber(input.cacheCreationTokens);
  const cacheReadTokens = safePositiveNumber(input.cacheReadTokens);
  const reasoningOutputTokens = safePositiveNumber(input.reasoningOutputTokens);
  const messages = safePositiveNumber(input.messages);
  const turns = safePositiveNumber(input.turns);

  if (inputTokens !== undefined) bucket.inputTokens = inputTokens;
  if (outputTokens !== undefined) bucket.outputTokens = outputTokens;
  if (cacheCreationTokens !== undefined) bucket.cacheCreationTokens = cacheCreationTokens;
  if (cacheReadTokens !== undefined) bucket.cacheReadTokens = cacheReadTokens;
  if (reasoningOutputTokens !== undefined) bucket.reasoningOutputTokens = reasoningOutputTokens;
  if (messages !== undefined) bucket.messages = messages;
  if (turns !== undefined) bucket.turns = turns;

  const models = (input.modelUsage ?? [])
    .map(model => buildSnapshotBucketModelEntry(model))
    .filter((entry): entry is SnapshotBucketModel => entry !== undefined);
  if (models.length > 0) {
    bucket.models = models;
  }

  const hasAnyField = hasTokenData(bucket) || messages !== undefined ||
    turns !== undefined || models.length > 0;

  return hasAnyField ? bucket : undefined;
}

function buildHistoryBuckets(
  state: ProviderUsageState,
  historyInput?: ProviderHistoryInput
): SnapshotHistoryBucket[] | undefined {
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  if (historyInput?.buckets?.length) {
    const buckets = historyInput.buckets
      .map(buildHistoryBucketFromInput)
      .filter((bucket): bucket is SnapshotHistoryBucket => bucket !== undefined)
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey));
    if (!buckets.some(b => b.dateKey === todayKey)) {
      buckets.push({ dateKey: todayKey });
      buckets.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
    }
    return buckets.length > 0 ? buckets : undefined;
  }

  if (!state.tracing) {
    return [{ dateKey: todayKey }];
  }
  if (state.provider === 'codex') {
    // Codex tracing is a live context-window/cost gauge -- it carries token
    // counts but never turn or message counts, so a bucket built from it can
    // never satisfy Codex's turn-correlated history validity check downstream
    // (selfArchiveSupplement.ts's snapshotBucketHasData) and must not be
    // written into the shared snapshot as if it were correlated history.
    // Tracing itself remains available elsewhere for live-quota diagnostics;
    // only its promotion into a dated historyBuckets entry is excluded here.
    return [{ dateKey: todayKey }];
  }
  const t = state.tracing;
  const bucket: SnapshotHistoryBucket = { dateKey: todayKey };

  const rawInputTokens = safePositiveNumber(t.totalInputTokens);
  const outputTokens = safePositiveNumber(t.totalOutputTokens);
  const reasoningOutputTokens = safePositiveNumber(t.totalReasoningOutputTokens);

  // Codex's totalCachedInputTokens is a subset of totalInputTokens, not additive on top of it (verified
  // against live Codex rollout token_count events). Map it to cache-read and derive uncached input so
  // hasTokenData()/displayTotalTokens() do not double-count the cached portion. currentCacheReadInputTokens
  // represents already-disjoint cache accounting (no subtraction needed) when a source provides it directly.
  const disjointCacheReadTokens = safePositiveNumber(t.currentCacheReadInputTokens);
  const codexCachedInputTokens = safePositiveNumber(t.totalCachedInputTokens);
  const inputTokens = disjointCacheReadTokens === undefined && rawInputTokens !== undefined && codexCachedInputTokens !== undefined
    ? Math.max(0, rawInputTokens - codexCachedInputTokens)
    : rawInputTokens;
  const cacheCreationTokens = disjointCacheReadTokens === undefined ? undefined : safePositiveNumber(t.currentCacheCreationInputTokens);
  const cacheReadTokens = disjointCacheReadTokens ?? codexCachedInputTokens;

  if (inputTokens !== undefined) { bucket.inputTokens = inputTokens; }
  if (outputTokens !== undefined) { bucket.outputTokens = outputTokens; }
  if (cacheCreationTokens !== undefined) { bucket.cacheCreationTokens = cacheCreationTokens; }
  if (cacheReadTokens !== undefined) { bucket.cacheReadTokens = cacheReadTokens; }
  if (reasoningOutputTokens !== undefined) { bucket.reasoningOutputTokens = reasoningOutputTokens; }

  const hasAnyField = hasTokenData(bucket);

  return hasAnyField ? [bucket] : undefined;
}

function buildProviderUsage(
  state: ProviderUsageState,
  _extraContributions?: ModelContributionInput[],
  historyInput?: ProviderHistoryInput
): SnapshotProviderUsageV2 | undefined {
  if (!state.fiveHour && !state.sevenDay && !(state.meters?.length) && !(state.provider === 'codex' && sanitizeOpenAiCredits(state.openAiCredits))) {
    return undefined;
  }

  const kind = state.fiveHour?.sourceKind ?? state.sevenDay?.sourceKind;

  const base: SnapshotProviderUsageV2 = {
    provider: state.provider === 'claude' ? 'claude' : 'codex',
    sourceLabel: state.provider === 'claude' ? 'Claude' : 'Codex',
    fiveHourUsedPercent: windowUsedPercent(state.fiveHour),
    sevenDayUsedPercent: windowUsedPercent(state.sevenDay),
    lastUpdatedEpochMs: state.lastUpdatedEpochMs,
    stale: Boolean(state.stale),
    source: mapSourceKind(kind),
    sourceConfidence: deriveSourceConfidence(state.authenticatedStatus, kind, state.stale)
  };

  const credits = state.provider === 'codex' ? sanitizeOpenAiCredits(state.openAiCredits) : undefined;
  if (credits) base.openAiCredits = credits;

  const fiveHourReset = safePositiveNumber(state.fiveHour?.resetsAtEpochSeconds);
  const sevenDayReset = safePositiveNumber(state.sevenDay?.resetsAtEpochSeconds);
  if (fiveHourReset !== undefined) {
    base.fiveHourResetAtEpochSeconds = fiveHourReset;
  }
  if (sevenDayReset !== undefined) {
    base.sevenDayResetAtEpochSeconds = sevenDayReset;
  }

  const notOffered = ([['7d', 'sevenDay'], ['5h', 'fiveHour']] as const)
    .filter(([, key]) => state[key]?.usedPercentage === undefined && ['unsupported', 'disabled'].includes(state.authenticatedWindows?.[key]?.observation ?? ''))
    .map(([id]) => id);
  if (notOffered.length > 0) {
    base.notOfferedWindows = notOffered;
  }

  const meters = (state.meters ?? [])
    .map(meter => buildSnapshotMeter(meter))
    .filter((meter): meter is SnapshotUsageMeter => meter !== undefined);
  if (meters.length > 0) {
    base.meters = meters;
  }

  const historyBuckets = buildHistoryBuckets(state, historyInput);
  if (historyBuckets !== undefined && historyBuckets.length > 0) {
    base.historyBuckets = historyBuckets;
  }

  return base;
}

export function buildMachineSnapshot(
  config: SnapshotWriterConfig,
  states: ProviderUsageState[],
  extraModelData?: Record<string, ModelContributionInput[]>,
  historyData?: Record<string, ProviderHistoryInput | undefined>
): PromptFuelMachineSnapshotV2 {
  const providers = states
    .filter(state => !isAntigravityProvider(state.provider))
    .map(state => buildProviderUsage(state, extraModelData?.[state.provider], historyData?.[state.provider]))
    .filter((p): p is SnapshotProviderUsageV2 => p !== undefined);

  const quotaPools = buildQuotaPools(states);
  const refreshIntervalSeconds = sanitizeRefreshIntervalSeconds((config.refreshIntervalMinutes ?? NaN) * 60);

  return {
    schemaVersion: SNAPSHOT_SCHEMA_V1,
    writerVersion: EXTENSION_VERSION,
    generatedAtEpochMs: Date.now(),
    machineLabel: config.machineLabel || 'unknown',
    ...(refreshIntervalSeconds !== undefined ? { refreshIntervalSeconds } : {}),
    providerUsage: providers.length > 0 ? providers : undefined,
    ...(quotaPools.length > 0 ? { quotaPools } : {})
  };
}

export async function writeMachineSnapshotToPath(
  filePath: string,
  snapshot: PromptFuelMachineSnapshotV2,
  creditStillCurrent?: () => Promise<boolean>
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const dirStats = await fs.lstat(dir);
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    throw new Error('Refusing snapshot write into symbolic link directory');
  }
  const withoutCredits = () => ({ ...snapshot, providerUsage: snapshot.providerUsage?.map(({ openAiCredits: _credits, ...provider }) => provider) });
  const hasCredits = Boolean(snapshot.providerUsage?.some(provider => provider.openAiCredits));
  const include = !hasCredits || !creditStillCurrent || await creditStillCurrent();
  const serialize = (data: typeof snapshot) => JSON.stringify(data, null, 2) + '\n';
  let revised = false;
  await writeSnapshotAtomic(filePath, serialize(include ? snapshot : withoutCredits()), async () => {
    if (include && hasCredits && creditStillCurrent && !(await creditStillCurrent())) {
      revised = true;
      return serialize(withoutCredits());
    }
    return undefined;
  });
  // A balance invalidated during publication needs a second atomic replacement.
  if (!revised && include && hasCredits && creditStillCurrent && !(await creditStillCurrent())) {
    await writeMachineSnapshotToPath(filePath, withoutCredits());
  }
}

async function prepareVerifiedExportDirectory(rawPath: string): Promise<
  | { ok: true; dirPath: string }
  | { ok: false; diagnostic: string }
> {
  const syncDir = normalizeConfiguredSnapshotPath(rawPath);
  if (!syncDir) {
    return {
      ok: false,
      diagnostic: '[snapshot.path folder] Snapshot export skipped: set promptFuel.snapshot.path to a safe absolute directory.'
    };
  }
  try {
    const existing = await fs.lstat(syncDir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      return {
        ok: false,
        diagnostic: '[snapshot.path folder] Snapshot export skipped: target path must be a regular directory, not a symbolic link or file.'
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw error;
    }
  }
  await fs.mkdir(syncDir, { recursive: true });
  const postCreate = await fs.lstat(syncDir);
  if (postCreate.isSymbolicLink() || !postCreate.isDirectory()) {
    return {
      ok: false,
      diagnostic: '[snapshot.path folder] Snapshot export skipped: target path must be a regular directory, not a symbolic link or file.'
    };
  }
  return { ok: true, dirPath: syncDir };
}

export async function writeMachineSnapshotIfEnabled(
  config: SnapshotWriterConfig,
  stateDirectory: string,
  states: ProviderUsageState[],
  extraModelData?: Record<string, ModelContributionInput[]>,
  historyData?: Record<string, ProviderHistoryInput | undefined>,
  creditStillCurrent?: () => Promise<boolean>,
  onPhase?: (phase: 'snapshotBuild' | 'snapshotWrite' | 'snapshotExport') => void
): Promise<string[]> {
  if (!config.enabled) {
    return [];
  }

  onPhase?.('snapshotBuild');
  const snapshot = buildMachineSnapshot(config, states, extraModelData, historyData);
  const machineLabel = sanitizeMachineLabel(config.machineLabel || 'unknown');
  const snapshotDir = path.join(stateDirectory, 'snapshots');
  const fileName = `${machineLabel}-latest.json`;

  const compact = buildCompactSnapshot(states, {
    machineLabel: snapshot.machineLabel,
    writerVersion: snapshot.writerVersion,
    refreshIntervalSeconds: snapshot.refreshIntervalSeconds
  });

  onPhase?.('snapshotWrite');
  await cleanupSnapshotFiles(snapshotDir);
  await writeMachineSnapshotToPath(path.join(snapshotDir, fileName), snapshot, creditStillCurrent);
  const diagnostics = (await writeSnapshotHistoryArchives(snapshotDir, snapshot, machineLabel))
    .map(message => `[internal storage] ${message}`);
  diagnostics.push(...await tryWriteCompact(snapshotDir, compact, '[internal storage]', config.enabledProviders));

  if (config.path && config.path.trim()) {
    onPhase?.('snapshotExport');
    const verified = await prepareVerifiedExportDirectory(config.path);
    if (!verified.ok) {
      diagnostics.push(verified.diagnostic);
      return diagnostics;
    }
    const syncDir = verified.dirPath;
    await cleanupSnapshotFiles(syncDir);
    await writeMachineSnapshotToPath(path.join(syncDir, fileName), snapshot, creditStillCurrent);
    diagnostics.push(...(await writeSnapshotHistoryArchives(syncDir, snapshot, machineLabel))
      .map(message => `[snapshot.path folder] ${message}`));
    // Without a label, two machines would merge their readings into one unknown.usage.json.
    diagnostics.push(...config.machineLabel
      ? await tryWriteCompact(syncDir, compact, '[snapshot.path folder]', config.enabledProviders)
      : ['[snapshot.path folder] Compact snapshot not written: set promptFuel.snapshot.machineLabel.']);
  }
  return diagnostics;
}

/** A compact write problem never fails the full snapshot; only a fixed, path-free note is reported. */
async function tryWriteCompact(
  dir: string,
  compact: CompactSnapshot,
  where: string,
  enabled: SnapshotWriterConfig['enabledProviders']
): Promise<string[]> {
  try {
    const compactEnabled = enabled?.filter((p): p is 'claude' | 'codex' => p === 'claude' || p === 'codex');
    await writeCompactSnapshot(dir, compact, compactEnabled);
    return [];
  } catch {
    return [`${where} Compact snapshot could not be written.`];
  }
}

export function isMachineSnapshotPayload(value: unknown): value is PromptFuelMachineSnapshotV2 {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.schemaVersion !== SNAPSHOT_SCHEMA_V1) {
    return false;
  }
  if (typeof obj.generatedAtEpochMs !== 'number') {
    return false;
  }
  if (typeof obj.machineLabel !== 'string' || !obj.machineLabel) {
    return false;
  }
  if (typeof obj.writerVersion !== 'string' || !obj.writerVersion) {
    return false;
  }
  return true;
}
