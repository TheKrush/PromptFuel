export const RESET_EXPIRY_GRACE_MS = 15_000;
export const STALE_USAGE_THRESHOLD_MS = 20 * 60 * 1000;
/** Small skew tolerance for cross-process/clock jitter; timestamps further in the future are treated as stale. */
export const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 60_000;
export const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

export function isValidEpochMs(epochMs: unknown): epochMs is number {
  return typeof epochMs === 'number'
    && Number.isFinite(epochMs)
    && epochMs > 0
    && epochMs <= MAX_VALID_EPOCH_MS;
}

export function isStale(
  epochMs: number | undefined,
  nowEpochMs = Date.now(),
  thresholdMs = STALE_USAGE_THRESHOLD_MS,
  futureToleranceMs = FUTURE_CLOCK_SKEW_TOLERANCE_MS
): boolean {
  if (!isValidEpochMs(epochMs) || !Number.isFinite(nowEpochMs)) {
    return true;
  }
  if (epochMs - nowEpochMs > futureToleranceMs) {
    return true;
  }
  return nowEpochMs - epochMs > thresholdMs;
}

function computeCountdownParts(diffMs: number): { days: number; hours: number; minutes: number } {
  const totalMinutes = Math.ceil(diffMs / 60000);
  return {
    days: Math.floor(totalMinutes / 1440),
    hours: Math.floor((totalMinutes % 1440) / 60),
    minutes: totalMinutes % 60
  };
}

function formatCompactDuration(diffMs: number): string {
  if (diffMs < 60000) return '<1m';
  const { days, hours, minutes } = computeCountdownParts(diffMs);
  if (days > 0) {
    if (hours > 0) return `${days}d${hours}h`;
    if (minutes > 0) return `${days}d${minutes.toString().padStart(2, '0')}m`;
    return `${days}d`;
  }
  if (hours > 0) {
    if (minutes > 0) return `${hours}h${minutes.toString().padStart(2, '0')}m`;
    return `${hours}h`;
  }
  return `${minutes}m`;
}

export function formatCountdown(epochSeconds: number | undefined, expiredLabel = '?'): string {
  if (!epochSeconds) return '?';
  const diffMs = epochSeconds * 1000 - Date.now();
  if (!Number.isFinite(diffMs)) return '?';
  if (diffMs <= 0) return expiredLabel;
  return formatCompactDuration(diffMs);
}

export function formatRelativeTime(epochSeconds: number | undefined): string | undefined {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) return undefined;
  const diffMs = epochSeconds * 1000 - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'now';
  return `in ${formatCompactDuration(diffMs)}`;
}

export function formatAgeLabel(epochMs: number | undefined, compact?: boolean): string {
  if (!isValidEpochMs(epochMs)) return 'unknown';
  const now = Date.now();
  if (epochMs - now > FUTURE_CLOCK_SKEW_TOLERANCE_MS) return 'unknown';
  const ageMs = Math.max(0, now - epochMs);
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) return compact ? 'just now' : 'under 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const mins = (minutes % 60).toString().padStart(2, '0') + 'm';
    return `${hours}h${mins}`;
  }
  const days = Math.floor(hours / 24);
  if (compact) return `${days}d`;
  return `${days}d${hours % 24}h`;
}

export function formatDetailedAgeLabel(epochMs: number | undefined): string | undefined {
  if (!isValidEpochMs(epochMs)) return undefined;
  const now = Date.now();
  if (epochMs - now > FUTURE_CLOCK_SKEW_TOLERANCE_MS) return undefined;
  const ageMs = Math.max(0, now - epochMs);
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

export function formatCoarseAgeLabel(epochMs: number | undefined): string | undefined {
  if (!isValidEpochMs(epochMs)) return undefined;
  const now = Date.now();
  if (epochMs - now > FUTURE_CLOCK_SKEW_TOLERANCE_MS) return undefined;
  const diffMin = Math.round(Math.max(0, now - epochMs) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  return `${hours}h`;
}

export function formatEpochToIso(epochMs: number | undefined): string | undefined {
  if (!isValidEpochMs(epochMs)) return undefined;
  return new Date(epochMs).toISOString();
}

export function formatEpochSecondsToIso(epochSeconds: number | undefined): string | undefined {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) return undefined;
  const epochMs = epochSeconds * 1000;
  if (!isValidEpochMs(epochMs)) return undefined;
  return new Date(epochMs).toISOString();
}
