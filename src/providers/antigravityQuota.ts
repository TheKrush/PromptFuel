import { MAX_VALID_EPOCH_MS } from '../usageTime';

export type AntigravityPoolId = 'gemini' | 'claude-gpt';
export type AntigravityBucketId = 'gemini-weekly' | 'gemini-5h' | '3p-weekly' | '3p-5h';

/** A quota bucket as explicitly reported by the local Antigravity summary endpoint or CLI. */
export interface AntigravityQuotaBucket {
  group: number;
  bucket: number;
  window: '5h' | 'weekly' | 'other';
  remainingPercent: number;
  resetAtEpochSeconds?: number;
  pool?: AntigravityPoolId;
  bucketId?: AntigravityBucketId;
}

export interface AntigravityQuotaSummary {
  status: 'complete' | 'partial' | 'invalid';
  buckets: AntigravityQuotaBucket[];
}

const RECOGNIZED_BUCKETS: Readonly<Record<string, { pool: AntigravityPoolId; bucketId: AntigravityBucketId; window: '5h' | 'weekly' }>> = {
  'gemini-weekly': { pool: 'gemini', bucketId: 'gemini-weekly', window: 'weekly' },
  'gemini-5h': { pool: 'gemini', bucketId: 'gemini-5h', window: '5h' },
  '3p-weekly': { pool: 'claude-gpt', bucketId: '3p-weekly', window: 'weekly' },
  '3p-5h': { pool: 'claude-gpt', bucketId: '3p-5h', window: '5h' }
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function parseReset(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const maxDay = month >= 1 && month <= 12 ? new Date(Date.UTC(2000 + year % 400, month, 0)).getUTCDate() : 0;
  if (year === 0 || day < 1 || day > maxDay || Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59) return undefined;
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= MAX_VALID_EPOCH_MS
    ? Math.floor(milliseconds / 1000)
    : undefined;
}

/**
 * Read only numeric quota, reset, and allowlisted pool/bucket fields from the summary response.
 * Arbitrary provider identifiers and labels are intentionally excluded from the returned value.
 */
export function parseAntigravityQuotaSummary(payload: unknown): AntigravityQuotaSummary {
  const response = object(object(payload)?.response);
  if (!Array.isArray(response?.groups) || response.groups.length > 64) return { status: 'invalid', buckets: [] };
  const result: AntigravityQuotaBucket[] = [];
  const seenBucketIds = new Set<AntigravityBucketId>();
  let partial = false;

  for (const [groupIndex, rawGroup] of response.groups.entries()) {
    const group = object(rawGroup);
    if (!Array.isArray(group?.buckets) || group.buckets.length > 32) { partial = true; continue; }
    for (const [bucketIndex, rawBucket] of group.buckets.entries()) {
      const bucket = object(rawBucket);
      const remaining = bucket?.remainingFraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
        partial = true;
        continue;
      }

      const rawId = typeof bucket?.id === 'string' ? bucket.id : undefined;
      const recognized = rawId ? RECOGNIZED_BUCKETS[rawId] : undefined;
      if (recognized) {
        if (seenBucketIds.has(recognized.bucketId)) {
          partial = true;
          continue;
        }
        seenBucketIds.add(recognized.bucketId);
      }

      const window = recognized?.window ?? (bucket?.window === '5h' || bucket?.window === 'weekly' ? bucket.window : 'other');
      const parsedReset = parseReset(bucket?.resetTime);
      if (bucket?.resetTime !== undefined && parsedReset === undefined) partial = true;

      const item: AntigravityQuotaBucket = {
        group: groupIndex + 1,
        bucket: bucketIndex + 1,
        window,
        remainingPercent: remaining * 100,
        ...(recognized ? { pool: recognized.pool, bucketId: recognized.bucketId } : {})
      };
      if (parsedReset !== undefined) item.resetAtEpochSeconds = parsedReset;
      result.push(item);
    }
  }
  return { status: result.length === 0 ? 'invalid' : partial ? 'partial' : 'complete', buckets: result };
}

/** Parse the documented CLI's JSON envelope without retaining its other fields. */
export function parseAntigravityCliQuota(payload: unknown): AntigravityQuotaSummary {
  const root = object(payload);
  if (!root) return { status: 'invalid', buckets: [] };
  if (typeof root.status === 'string' && root.status !== 'SUCCESS') {
    return { status: 'invalid', buckets: [] };
  }
  const data = object(object(root.command)?.data);
  if (!Array.isArray(data?.groups) || data.groups.length > 64) return { status: 'invalid', buckets: [] };
  const groups = data.groups.map(rawGroup => {
    const group = object(rawGroup);
    if (!Array.isArray(group?.buckets) || group.buckets.length > 32) return {};
    return {
      buckets: group.buckets.map(rawBucket => {
        const bucket = object(rawBucket);
        return {
          id: bucket?.id,
          remainingFraction: bucket?.remaining_fraction,
          resetTime: bucket?.reset_time,
          window: bucket?.window
        };
      })
    };
  });
  return parseAntigravityQuotaSummary({ response: { groups } });
}
