import { validateHistoryArchivePayload } from './historyArchive';
import { bucketActivity, bucketTokens } from './machineFold';
import { hasForbiddenContent } from './readMachineSnapshots';
import { hasTokenData, normalizeTokenComponents } from './tokenMath';
import type { PromptFuelSnapshotHistoryArchiveMonth, SnapshotHistoryBucket } from './types';

/**
 * Read-only safety check for replacing a monthly archive file with a newer export of the
 * same machine and month (for example, an updated laptop export being copied over the
 * previously imported one). Nothing here reads or writes the filesystem; callers pass
 * parsed JSON and decide what to do with the verdict.
 *
 * Verdicts:
 * - `initial`:   no existing archive; the candidate is valid and can be imported.
 * - `identical`: the candidate matches the existing archive; copying it is a no-op.
 * - `safe`:      the candidate is newer and every existing day/model is preserved or grown.
 * - `unsafe`:    the candidate is older, for a different machine or month, or would shrink
 *                or drop usage that the existing archive already holds.
 * - `invalid`:   the candidate (or the existing archive) fails archive validation.
 */
export type ArchiveImportVerdict = 'initial' | 'identical' | 'safe' | 'unsafe' | 'invalid';

export interface ArchiveImportCheck {
  verdict: ArchiveImportVerdict;
  reasons: string[];
  /** Days present in the candidate whose usage grows (or is new) relative to the existing archive. */
  growthDays: number;
}

function bucketMap(archive: PromptFuelSnapshotHistoryArchiveMonth): Map<string, SnapshotHistoryBucket> {
  const map = new Map<string, SnapshotHistoryBucket>();
  for (const provider of archive.providers) {
    for (const bucket of provider.historyBuckets) {
      map.set(`${provider.provider}/${bucket.dateKey}`, bucket);
    }
  }
  return map;
}

const TOKEN_CATEGORIES = ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'reasoningOutputTokens'] as const;

function hasUsage(bucket: SnapshotHistoryBucket): boolean {
  return hasTokenData(bucket) || bucketTokens(bucket) > 0 || bucketActivity(bucket) > 0;
}

/** Categories where `next` holds fewer tokens than `current` (category mix drives cost, so totals alone are not enough). */
function decreasedCategories(
  next: Parameters<typeof normalizeTokenComponents>[0],
  current: Parameters<typeof normalizeTokenComponents>[0]
): string[] {
  const after = normalizeTokenComponents(next);
  const before = normalizeTokenComponents(current);
  return TOKEN_CATEGORIES.filter(category => after[category] < before[category]);
}

export function checkArchiveImport(candidateRaw: unknown, existingRaw: unknown | undefined): ArchiveImportCheck {
  // Same acceptance rules as the runtime reader, so a "safe" verdict cannot hide an archive
  // the dashboard would then refuse to load.
  const candidate = hasForbiddenContent(candidateRaw) ? undefined : validateHistoryArchivePayload(candidateRaw);
  if (!candidate) {
    return { verdict: 'invalid', reasons: ['The candidate archive failed archive validation or contains forbidden fields or path-like values.'], growthDays: 0 };
  }
  if (existingRaw === undefined) {
    return { verdict: 'initial', reasons: [], growthDays: 0 };
  }
  const existing = hasForbiddenContent(existingRaw) ? undefined : validateHistoryArchivePayload(existingRaw);
  if (!existing) {
    return { verdict: 'invalid', reasons: ['The existing archive failed archive validation; do not overwrite it.'], growthDays: 0 };
  }

  const reasons: string[] = [];
  if (candidate.machineLabel !== existing.machineLabel) {
    reasons.push(`Machine label differs (candidate "${candidate.machineLabel}", existing "${existing.machineLabel}").`);
  }
  if (candidate.month !== existing.month) {
    reasons.push(`Month differs (candidate ${candidate.month}, existing ${existing.month}).`);
  }
  if (candidate.generatedAtEpochMs < existing.generatedAtEpochMs) {
    reasons.push('The candidate was generated before the existing archive (older export).');
  }

  const candidateBuckets = bucketMap(candidate);
  let growthDays = 0;
  for (const [key, current] of bucketMap(existing)) {
    if (!hasUsage(current)) {
      continue;
    }
    const next = candidateBuckets.get(key);
    if (!next) {
      reasons.push(`${key}: present in the existing archive but missing from the candidate.`);
      continue;
    }
    if (bucketTokens(next) < bucketTokens(current)) {
      reasons.push(`${key}: candidate has fewer tokens (${bucketTokens(next)} < ${bucketTokens(current)}).`);
    }
    for (const category of decreasedCategories(next, current)) {
      reasons.push(`${key}: candidate has fewer ${category}.`);
    }
    if (bucketActivity(next) < bucketActivity(current)) {
      reasons.push(`${key}: candidate has fewer messages/turns (${bucketActivity(next)} < ${bucketActivity(current)}).`);
    }
    const nextModels = new Map((next.models ?? []).map(entry => [entry.model, entry]));
    for (const entry of current.models ?? []) {
      const replacement = nextModels.get(entry.model);
      const decreased = replacement ? decreasedCategories(replacement, entry) : [...TOKEN_CATEGORIES].filter(c => normalizeTokenComponents(entry)[c] > 0);
      if (decreased.length > 0) {
        reasons.push(`${key}: model ${entry.model} has fewer ${decreased.join(', ')} in the candidate${replacement ? '' : ' (model missing)'}.`);
      }
    }
  }
  for (const [key, next] of candidateBuckets) {
    const current = bucketMap(existing).get(key);
    if (hasUsage(next) && (!current || bucketTokens(next) > bucketTokens(current) || bucketActivity(next) > bucketActivity(current))) {
      growthDays++;
    }
  }

  if (reasons.length > 0) {
    return { verdict: 'unsafe', reasons, growthDays };
  }
  if (growthDays === 0 && JSON.stringify(candidate.providers) === JSON.stringify(existing.providers)) {
    return { verdict: 'identical', reasons: [], growthDays: 0 };
  }
  return { verdict: 'safe', reasons: [], growthDays };
}
