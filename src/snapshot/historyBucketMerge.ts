import type { SnapshotBucketModel, SnapshotHistoryBucket } from './types';
import { displayTotalTokens } from './tokenMath';

/**
 * Codex history is turn-correlated; a token total alone is not valid
 * correlated-turn evidence. A token-only bucket (turns absent or zero, no
 * models) can be seeded by a live tracing/context-window gauge standing in
 * for a day before real correlated history has loaded (see
 * writeMachineSnapshot.ts's buildHistoryBuckets tracing fallback), which
 * carries token counts but never turns or models. Shared by every read path
 * that ingests or displays Codex history buckets -- self-archive
 * supplementation and remote/combined-dashboard aggregation -- so a
 * malformed bucket cannot re-enter local history or display as if it were
 * correlated activity through either path.
 */
export function codexBucketHasCorrelatedEvidence(bucket: SnapshotHistoryBucket): boolean {
  const turns = bucket.turns ?? bucket.requests ?? 0;
  if (turns > 0) {
    return true;
  }
  return (bucket.models ?? []).some(model => displayTotalTokens(model) > 0);
}

export const BUCKET_NUMERIC_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationTokens',
  'cacheReadTokens',
  'reasoningOutputTokens',
  'requests',
  'messages',
  'turns'
] as const;

type BucketNumericField = typeof BUCKET_NUMERIC_FIELDS[number];

function copyNonNegativeNumber(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    target[key] = value;
  }
}

export function cloneSnapshotBucketModel(model: SnapshotBucketModel): SnapshotBucketModel | undefined {
  if (!model.model || typeof model.model !== 'string') {
    return undefined;
  }

  const cloned: SnapshotBucketModel = { model: model.model };
  for (const field of BUCKET_NUMERIC_FIELDS) {
    copyNonNegativeNumber(cloned as unknown as Record<string, unknown>, field, model[field]);
  }
  return cloned;
}

export function cloneSnapshotHistoryBucket(bucket: SnapshotHistoryBucket): SnapshotHistoryBucket | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bucket.dateKey)) {
    return undefined;
  }

  const cloned: SnapshotHistoryBucket = { dateKey: bucket.dateKey };
  for (const field of BUCKET_NUMERIC_FIELDS) {
    copyNonNegativeNumber(cloned as unknown as Record<string, unknown>, field, bucket[field]);
  }
  if (typeof bucket.sourceConfidence === 'string' && bucket.sourceConfidence) {
    cloned.sourceConfidence = bucket.sourceConfidence;
  }

  const models = (bucket.models ?? [])
    .map(model => cloneSnapshotBucketModel(model))
    .filter((model): model is SnapshotBucketModel => model !== undefined);
  if (models.length > 0) {
    cloned.models = models;
  }

  return cloned;
}

export function historyBucketCompletenessScore(bucket: SnapshotHistoryBucket): number {
  let score = 0;
  for (const field of BUCKET_NUMERIC_FIELDS) {
    if (typeof bucket[field as BucketNumericField] === 'number') {
      score += 2;
    }
  }
  if (typeof bucket.sourceConfidence === 'string' && bucket.sourceConfidence) {
    score += 1;
  }
  for (const model of bucket.models ?? []) {
    if (model.model) {
      score += 4;
    }
    for (const field of BUCKET_NUMERIC_FIELDS) {
      if (typeof model[field as BucketNumericField] === 'number') {
        score += 1;
      }
    }
  }
  return score;
}

export function shouldReplaceHistoryBucket(
  existing: SnapshotHistoryBucket,
  incoming: SnapshotHistoryBucket
): boolean {
  return historyBucketCompletenessScore(incoming) >= historyBucketCompletenessScore(existing);
}

function modelTokens(bucket: SnapshotHistoryBucket): number {
  return (bucket.models ?? []).reduce((sum, model) => sum + displayTotalTokens(model), 0);
}

/** Display total for a bucket: its own token fields, or the sum of its models for model-only buckets. */
export function bucketTokens(bucket: SnapshotHistoryBucket): number {
  const direct = displayTotalTokens(bucket);
  return direct > 0 ? direct : modelTokens(bucket);
}

export function bucketActivity(bucket: SnapshotHistoryBucket): number {
  return (bucket.messages ?? 0) + (bucket.turns ?? 0) + (bucket.requests ?? 0);
}

/**
 * True when `incoming` records less usage than `existing` for the same day: fewer total
 * tokens, or equal tokens with less activity. One machine's usage for a day only grows
 * while its transcripts exist, so a smaller bucket means transcripts were removed or
 * only partly scanned, not that usage was undone. Whole buckets are compared and whole
 * buckets are kept; fields are never mixed between the two.
 */
export function historyBucketHasLessUsage(
  incoming: SnapshotHistoryBucket,
  existing: SnapshotHistoryBucket
): boolean {
  const incomingTokens = bucketTokens(incoming);
  const existingTokens = bucketTokens(existing);
  if (incomingTokens !== existingTokens) {
    return incomingTokens < existingTokens;
  }
  return bucketActivity(incoming) < bucketActivity(existing);
}

/**
 * Merges incoming buckets into existing ones by date. An incoming bucket that records less
 * usage than the existing one for the same day never replaces it; `onKeptExisting` is told
 * which dates were kept for that reason so callers can log it.
 */
export function mergeHistoryBucketsByDate(
  existingBuckets: ReadonlyArray<SnapshotHistoryBucket>,
  incomingBuckets: ReadonlyArray<SnapshotHistoryBucket>,
  onKeptExisting?: (dateKey: string) => void,
  canProtect?: (existing: SnapshotHistoryBucket) => boolean
): SnapshotHistoryBucket[] {
  const byDate = new Map<string, SnapshotHistoryBucket>();

  for (const bucket of existingBuckets) {
    const cloned = cloneSnapshotHistoryBucket(bucket);
    if (cloned) {
      byDate.set(cloned.dateKey, cloned);
    }
  }

  for (const bucket of incomingBuckets) {
    const cloned = cloneSnapshotHistoryBucket(bucket);
    if (!cloned) {
      continue;
    }
    const existing = byDate.get(cloned.dateKey);
    if (existing && historyBucketHasLessUsage(cloned, existing) && (canProtect?.(existing) ?? true)) {
      if (bucketTokens(cloned) > 0 || bucketActivity(cloned) > 0) {
        onKeptExisting?.(cloned.dateKey);
      }
      continue;
    }
    if (!existing || shouldReplaceHistoryBucket(existing, cloned)) {
      byDate.set(cloned.dateKey, cloned);
    }
  }

  return Array.from(byDate.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}
