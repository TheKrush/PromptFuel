import {
  fetchOpenAiAnalytics,
  analyticsFreshness,
  sanitizeSnapshot,
  readAnalyticsCache,
  writeAnalyticsCache,
  type FetchOpenAiAnalyticsOptions,
  type OpenAiAnalyticsSnapshot
} from './openAiAnalytics';

// In-memory owner for the OpenAI Analytics tab: holds the latest sanitized
// snapshot, loads the disk cache once, and throttles network fetches so the
// three analytics endpoints are not hit on every dashboard render or refresh.
//
// Failures never throw to callers — a failed fetch keeps the previous snapshot
// (or the cache) and the dashboard renders freshness/stale/endpoint-status
// states instead. Internal catches are deliberately silent: the provider fetch
// reports its own failure modes as snapshot endpoint statuses (the product-visible
// diagnostic), and this module stays free of the vscode logger import so it can
// run under plain `node --test`.

const MIN_FETCH_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_DAYS = 7;
// Floor for forced refreshes of the range already shown, so repeated clicks cannot hammer the provider.
const MIN_FORCED_SAME_RANGE_INTERVAL_MS = 30 * 1000;

let latestSnapshot: OpenAiAnalyticsSnapshot | undefined;
let cacheLoaded = false;
let lastAttemptEpochMs = 0;
let inFlight: Promise<void> | undefined;
let selectedDays = DEFAULT_DAYS;

export interface RefreshOpenAiAnalyticsOptions {
  /** Range length in days (drives both daily endpoints and plan_limit_history). */
  days?: number;
  /** Bypass the minimum fetch interval (explicit user range change). */
  force?: boolean;
  /**
   * False when the Codex source that owns the reused auth is disabled: nothing is
   * read or fetched. Defaults to true.
   */
  enabled?: boolean;
  /** Test seam: replaces the network fetch. */
  fetchImpl?: (options: FetchOpenAiAnalyticsOptions) => Promise<OpenAiAnalyticsSnapshot>;
  /** Test seam: replaces the clock. */
  nowImpl?: () => number;
}

/** Latest snapshot (live or cache-marked); undefined until first load/fetch. */
export function getOpenAiAnalyticsSnapshot(now = Date.now()): OpenAiAnalyticsSnapshot | undefined {
  if (!latestSnapshot) { return undefined; }
  const freshness = analyticsFreshness(latestSnapshot, now);
  return freshness === latestSnapshot.freshness ? latestSnapshot : { ...latestSnapshot, freshness };
}

/** Currently selected range length in days. */
export function getOpenAiAnalyticsDays(): number {
  return selectedDays;
}

/** Load the disk cache once so the tab has data before the first network fetch. */
export async function loadOpenAiAnalyticsCache(stateDirectory: string): Promise<void> {
  if (cacheLoaded) {
    return;
  }
  cacheLoaded = true;
  try {
    const cached = await readAnalyticsCache(stateDirectory);
    if (cached && !latestSnapshot) {
      latestSnapshot = cached;
      if (cached.range?.days) { selectedDays = normalizeDays(cached.range.days); }
    }
  } catch {
    // readAnalyticsCache already degrades to undefined; keep the tab on its
    // not-loaded state rather than failing activation.
  }
}

/**
 * Refresh the analytics snapshot. Coalesces concurrent calls, honors the minimum
 * fetch interval unless forced, and never rejects: callers await a settled
 * promise and then re-read the model.
 */
export async function refreshOpenAiAnalytics(
  stateDirectory: string,
  options: RefreshOpenAiAnalyticsOptions = {}
): Promise<void> {
  const days = normalizeDays(options.days);
  const force = options.force === true;
  const now = options.nowImpl ? options.nowImpl() : Date.now();

  if (options.enabled === false) {
    return;
  }

  // Coalesce onto any fetch already running. A forced request for a different range
  // must still run afterwards, otherwise the user's range change would be dropped.
  let waited = false;
  while (inFlight) {
    await inFlight;
    waited = true;
  }
  if (waited && !(force && days !== selectedDays)) {
    return;
  }
  if (!force && latestSnapshot && now - lastAttemptEpochMs < MIN_FETCH_INTERVAL_MS) {
    return;
  }
  if (force && latestSnapshot && days === selectedDays && now - lastAttemptEpochMs < MIN_FORCED_SAME_RANGE_INTERVAL_MS) {
    return;
  }

  lastAttemptEpochMs = now;
  selectedDays = days;

  const fetchImpl = options.fetchImpl ?? fetchOpenAiAnalytics;
  let run: Promise<void> | undefined;
  run = (async () => {
    // Yield first so `run` is assigned before any synchronous failure reaches `finally`.
    await Promise.resolve();
    try {
      const fetched = sanitizeSnapshot(await fetchImpl({ days }));
      const snapshot = retainLastGoodOnTransientFailure(latestSnapshot, fetched);
      if (snapshot !== fetched && snapshot.range?.days) { selectedDays = normalizeDays(snapshot.range.days); }
      latestSnapshot = snapshot;
      try {
        await writeAnalyticsCache(stateDirectory, snapshot);
      } catch {
        // Cache write is best-effort; the in-memory snapshot still serves the tab.
      }
    } catch {
      // Unexpected fetch failure: keep the previous snapshot (or cache) so the
      // dashboard shows stale data instead of breaking.
      if (latestSnapshot && latestSnapshot.freshness !== 'unavailable') {
        latestSnapshot = { ...latestSnapshot, freshness: 'stale' };
        if (latestSnapshot.range?.days) { selectedDays = normalizeDays(latestSnapshot.range.days); }
        try { await writeAnalyticsCache(stateDirectory, latestSnapshot); } catch { /* Best-effort retention. */ }
      }
    } finally {
      if (inFlight === run) {
        inFlight = undefined;
      }
    }
  })();
  inFlight = run;

  await run;
}

/**
 * A fetch that acquired nothing (offline, provider error, reshaped payload) must not
 * wipe the last good data. The previous rows are kept and marked stale while the new
 * per-endpoint statuses stay visible. An authentication failure is different: the
 * credentials may now belong to another account, so nothing from before is retained.
 */
function retainLastGoodOnTransientFailure(
  previous: OpenAiAnalyticsSnapshot | undefined,
  fetched: OpenAiAnalyticsSnapshot
): OpenAiAnalyticsSnapshot {
  if (!previous || fetched.freshness !== 'unavailable' || previous.freshness === 'unavailable') {
    return fetched;
  }
  const authFailed = Object.values(fetched.endpoints).some(endpoint => endpoint.status === 'auth_expired');
  if (authFailed) {
    return fetched;
  }
  return { ...previous, freshness: 'stale', endpoints: fetched.endpoints };
}

/** Reset module state (tests only). */
export function resetOpenAiAnalyticsStateForTests(): void {
  latestSnapshot = undefined;
  cacheLoaded = false;
  lastAttemptEpochMs = 0;
  inFlight = undefined;
  selectedDays = DEFAULT_DAYS;
}

function normalizeDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return selectedDays;
  }
  return Math.min(365, Math.floor(value));
}
