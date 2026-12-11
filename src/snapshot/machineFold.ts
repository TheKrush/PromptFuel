import {
  BUCKET_NUMERIC_FIELDS,
  cloneSnapshotHistoryBucket,
  codexBucketHasCorrelatedEvidence,
  historyBucketCompletenessScore
} from './historyBucketMerge';
import { displayTotalTokens } from './tokenMath';
import {
  isSupportedSchemaVersion,
  type SanitizedHistorySource,
  type SnapshotBucketModel,
  type SnapshotHistoryBucket,
  type SnapshotProviderName
} from './types';

/**
 * Machine folding: several physical machines that share the same AI accounts can
 * contribute historical usage to one logical dashboard machine.
 *
 * A fold map is `source label -> destination label`. Folding is a read-time,
 * derived-view operation only: the source machine's archive files are read as-is
 * and added to the destination's buckets when a view is built. Folded totals are
 * never written back into any archive, snapshot, or scan cache.
 */
export type MachineFoldMap = ReadonlyMap<string, string>;

export const EMPTY_MACHINE_FOLDS: MachineFoldMap = new Map<string, string>();

export interface MachineFoldResolution {
  folds: MachineFoldMap;
  warnings: string[];
}

const MAX_LABEL_LENGTH = 64;

function shortLabel(value: unknown): string {
  // Strip control characters so a crafted setting cannot forge log lines.
  const text = (typeof value === 'string' ? value : typeof value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  return text.length > MAX_LABEL_LENGTH ? `${text.slice(0, MAX_LABEL_LENGTH)}...` : text;
}

/**
 * Upper bound for any single folded token or activity field. A valid archive may hold any finite
 * number, so an absurd value could overflow sums to Infinity or lose integer precision; a
 * bucket beyond this bound is ignored by folds. 1e15 tokens/day is far beyond real usage and keeps
 * sums finite (integer precision is not guaranteed once many capped values are summed).
 */
export const MAX_FOLDED_FIELD_VALUE = 1e15;

function withinFoldLimits(bucket: SnapshotHistoryBucket): boolean {
  const entries: Array<SnapshotHistoryBucket | SnapshotBucketModel> = [bucket, ...(bucket.models ?? [])];
  return entries.every(entry => BUCKET_NUMERIC_FIELDS.every(field => (entry[field] ?? 0) <= MAX_FOLDED_FIELD_VALUE));
}

function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  // '/' and '\' are reserved: '/' separates machine and provider in source IDs.
  if (!trimmed || trimmed.length > MAX_LABEL_LENGTH || /[\\/]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Validates a raw `source -> destination` mapping and returns only the entries that
 * are safe to apply, plus a warning for every entry that was ignored.
 *
 * Rules (labels are compared exactly, as everywhere else in PromptFuel):
 * - non-object settings, non-string or empty labels, and labels containing '/' or '\'
 *   are ignored;
 * - self-references (`a -> a`) are ignored;
 * - a label can be a fold source or a fold destination, never both (no chains, so
 *   cycles are impossible); every entry that violates this is ignored;
 * - several sources may share one destination;
 * - a label that normalizes to the same source with different destinations is
 *   ambiguous and all of its entries are ignored;
 * - the viewing machine's own label is never folded away: its local history stays
 *   local, so an entry whose source is the viewer is ignored.
 */
export function resolveMachineFolds(raw: unknown, viewerLabel?: string): MachineFoldResolution {
  const warnings: string[] = [];
  if (raw === undefined || raw === null) {
    return { folds: EMPTY_MACHINE_FOLDS, warnings };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('promptFuel.snapshot.foldedMachines must be an object of source label to destination label; ignored.');
    return { folds: EMPTY_MACHINE_FOLDS, warnings };
  }

  const destinationsBySource = new Map<string, Set<string>>();
  for (const [rawSource, rawDestination] of Object.entries(raw as Record<string, unknown>)) {
    const source = normalizeLabel(rawSource);
    const destination = normalizeLabel(rawDestination);
    if (!source || !destination) {
      warnings.push(`Ignored fold entry "${shortLabel(rawSource)}": source and destination must be non-empty machine labels without '/' or '\\'.`);
      continue;
    }
    if (source === destination) {
      warnings.push(`Ignored fold entry "${shortLabel(source)}": a machine cannot be folded into itself.`);
      continue;
    }
    const set = destinationsBySource.get(source) ?? new Set<string>();
    set.add(destination);
    destinationsBySource.set(source, set);
  }

  const pairs: Array<[string, string]> = [];
  for (const [source, destinations] of destinationsBySource) {
    if (destinations.size > 1) {
      warnings.push(`Ignored fold entries for "${shortLabel(source)}": it maps to more than one destination.`);
      continue;
    }
    pairs.push([source, [...destinations][0]]);
  }

  const sources = new Set(pairs.map(([source]) => source));
  const destinations = new Set(pairs.map(([, destination]) => destination));
  const viewer = viewerLabel?.trim();
  const folds = new Map<string, string>();
  for (const [source, destination] of pairs) {
    if (sources.has(destination) || destinations.has(source)) {
      warnings.push(`Ignored fold entry "${shortLabel(source)}" -> "${shortLabel(destination)}": a machine cannot be both a fold source and a fold destination.`);
      continue;
    }
    if (viewer && source === viewer) {
      warnings.push(`Ignored fold entry "${shortLabel(source)}" -> "${shortLabel(destination)}": this machine's own history is never folded into another machine.`);
      continue;
    }
    folds.set(source, destination);
  }

  return { folds: folds.size > 0 ? folds : EMPTY_MACHINE_FOLDS, warnings };
}

/**
 * Folds are applied by exact label match, so a typo or an empty machine label would hide the
 * folded machine without adding its history anywhere. Describes every fold that cannot take
 * effect so the caller can log it. `knownLabels` are the machine labels present in the
 * snapshot folder (latest snapshots and archives).
 */
export function describeUnresolvedFolds(
  folds: MachineFoldMap,
  viewerLabel: string | undefined,
  knownLabels: Iterable<string>
): string[] {
  if (folds.size === 0) {
    return [];
  }
  const known = new Set(knownLabels);
  const viewer = viewerLabel?.trim();
  const warnings: string[] = [];
  if (!viewer) {
    warnings.push('promptFuel.snapshot.machineLabel is empty, so folds into this machine cannot apply; folded machines are hidden but their history is not shown here.');
  }
  for (const [source, destination] of folds) {
    if (!known.has(source)) {
      warnings.push(`Fold source "${shortLabel(source)}" matches no snapshot or archive in the snapshot folder; nothing is folded from it.`);
    }
    if (destination !== viewer && !known.has(destination)) {
      warnings.push(`Fold destination "${shortLabel(destination)}" is neither this machine nor a machine found in the snapshot folder; "${shortLabel(source)}" is hidden and its history is not shown (labels match exactly).`);
    }
  }
  return warnings;
}

/** Source IDs look like `<machineLabel>/<provider>`; drops those of folded (hidden) machines. */
export function filterFoldedSourceIds(sourceIds: Iterable<string>, folds: MachineFoldMap): string[] {
  const ids = [...sourceIds];
  if (folds.size === 0) {
    return ids;
  }
  return ids.filter(sourceId => {
    const slash = sourceId.indexOf('/');
    return !folds.has(slash > 0 ? sourceId.slice(0, slash) : sourceId);
  });
}

export function filterFoldedSnapshots<T extends { snapshot: { machineLabel: string } }>(
  snapshots: ReadonlyArray<T>,
  folds: MachineFoldMap
): T[] {
  if (folds.size === 0) {
    return [...snapshots];
  }
  return snapshots.filter(entry => !folds.has(entry.snapshot.machineLabel));
}

function modelTokens(bucket: SnapshotHistoryBucket): number {
  return (bucket.models ?? []).reduce((sum, model) => sum + displayTotalTokens(model), 0);
}

export function bucketTokens(bucket: SnapshotHistoryBucket): number {
  const direct = displayTotalTokens(bucket);
  return direct > 0 ? direct : modelTokens(bucket);
}

export function bucketActivity(bucket: SnapshotHistoryBucket): number {
  return (bucket.messages ?? 0) + (bucket.turns ?? 0) + (bucket.requests ?? 0);
}

function foldBucketHasData(bucket: SnapshotHistoryBucket, provider: SnapshotProviderName): boolean {
  if (provider === 'codex') {
    return codexBucketHasCorrelatedEvidence(bucket);
  }
  return bucketTokens(bucket) > 0 || bucketActivity(bucket) > 0;
}

/**
 * True when `candidate` carries more usage than `current` for the same day. A day's
 * usage on one machine only grows over time, so the fuller bucket is the newer or
 * more complete export; a smaller one must never displace it. Ties keep `current`.
 */
function isFullerBucket(candidate: SnapshotHistoryBucket, current: SnapshotHistoryBucket): boolean {
  const candidateTokens = bucketTokens(candidate);
  const currentTokens = bucketTokens(current);
  if (candidateTokens !== currentTokens) {
    return candidateTokens > currentTokens;
  }
  const candidateActivity = bucketActivity(candidate);
  const currentActivity = bucketActivity(current);
  if (candidateActivity !== currentActivity) {
    return candidateActivity > currentActivity;
  }
  const candidateScore = historyBucketCompletenessScore(candidate);
  const currentScore = historyBucketCompletenessScore(current);
  if (candidateScore !== currentScore) {
    return candidateScore > currentScore;
  }
  // Fully tied: pick by content so the result does not depend on source order.
  return JSON.stringify(candidate) > JSON.stringify(current);
}

const MODEL_NUMERIC_FIELDS = BUCKET_NUMERIC_FIELDS;

/**
 * Gives a model-only bucket explicit top-level token and activity fields so summing it
 * with a bucket that has them stays consistent (display code reads the top-level fields).
 */
function withTopLevelTotals(bucket: SnapshotHistoryBucket): SnapshotHistoryBucket {
  const models = bucket.models ?? [];
  if (models.length === 0) {
    return bucket;
  }
  const materialized: SnapshotHistoryBucket = { ...bucket };
  if (displayTotalTokens(bucket) === 0) {
    for (const field of ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'reasoningOutputTokens'] as const) {
      const total = models.reduce((sum, model) => sum + (model[field] ?? 0), 0);
      if (total > 0) {
        materialized[field] = total;
      }
    }
  }
  if (bucketActivity(bucket) === 0) {
    for (const field of ['messages', 'turns', 'requests'] as const) {
      const total = models.reduce((sum, model) => sum + (model[field] ?? 0), 0);
      if (total > 0) {
        materialized[field] = total;
      }
    }
  }
  return materialized;
}

function addModels(
  left: ReadonlyArray<SnapshotBucketModel> | undefined,
  right: ReadonlyArray<SnapshotBucketModel> | undefined
): SnapshotBucketModel[] | undefined {
  const byModel = new Map<string, SnapshotBucketModel>();
  for (const model of [...(left ?? []), ...(right ?? [])]) {
    const existing = byModel.get(model.model);
    if (!existing) {
      byModel.set(model.model, { ...model });
      continue;
    }
    for (const field of MODEL_NUMERIC_FIELDS) {
      const a = existing[field];
      const b = model[field];
      if (a !== undefined || b !== undefined) {
        existing[field] = (a ?? 0) + (b ?? 0);
      }
    }
  }
  return byModel.size > 0 ? Array.from(byModel.values()) : undefined;
}

/**
 * Additive merge of two buckets for the same date: token categories, message/turn/
 * request counts, and per-model entries are summed. Neither input is mutated.
 */
export function addSnapshotBuckets(a: SnapshotHistoryBucket, b: SnapshotHistoryBucket): SnapshotHistoryBucket {
  const left = withTopLevelTotals(a);
  const right = withTopLevelTotals(b);
  const sum: SnapshotHistoryBucket = { dateKey: left.dateKey };
  for (const field of BUCKET_NUMERIC_FIELDS) {
    const x = left[field];
    const y = right[field];
    if (x !== undefined || y !== undefined) {
      sum[field] = (x ?? 0) + (y ?? 0);
    }
  }
  const confidence = left.sourceConfidence ?? right.sourceConfidence;
  if (confidence) {
    sum.sourceConfidence = confidence;
  }
  const models = addModels(left.models, right.models);
  if (models) {
    sum.models = models;
  }
  return sum;
}

/**
 * Folded usage that should be added to `destination`'s `provider` history, per date.
 *
 * Each folded source label is first reduced to one bucket per date (the fullest one,
 * so a repeated, updated, or partial export can never be counted twice or shrink the
 * day), and only then are the different source labels summed.
 */
export function collectFoldedBuckets(
  sources: ReadonlyArray<SanitizedHistorySource>,
  folds: MachineFoldMap,
  destination: string,
  provider: SnapshotProviderName
): SnapshotHistoryBucket[] {
  const origins = Array.from(folds.entries())
    .filter(([, mapped]) => mapped === destination)
    .map(([origin]) => origin);
  if (origins.length === 0) {
    return [];
  }

  const summed = new Map<string, SnapshotHistoryBucket>();
  for (const origin of origins) {
    const fullest = new Map<string, SnapshotHistoryBucket>();
    for (const source of sources) {
      if (source.machineLabel !== origin || source.provider !== provider ||
        source.stale || !isSupportedSchemaVersion(source.schemaVersion)) {
        continue;
      }
      for (const raw of source.historyBuckets ?? []) {
        const bucket = cloneSnapshotHistoryBucket(raw);
        if (!bucket || !withinFoldLimits(bucket) || !foldBucketHasData(bucket, provider)) {
          continue;
        }
        const current = fullest.get(bucket.dateKey);
        if (!current || isFullerBucket(bucket, current)) {
          fullest.set(bucket.dateKey, bucket);
        }
      }
    }
    for (const [dateKey, bucket] of fullest) {
      const existing = summed.get(dateKey);
      summed.set(dateKey, existing ? addSnapshotBuckets(existing, bucket) : withTopLevelTotals(bucket));
    }
  }

  return Array.from(summed.values()).sort((x, y) => x.dateKey.localeCompare(y.dateKey));
}
