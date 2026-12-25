import type { AntigravityPoolId } from '../providers/antigravityQuota';
import { classifyTimestampFreshness } from '../quota/freshness';
import { isAntigravityProvider, type AntigravityProviderName, type LimitWindow, type ProviderUsageState } from '../types';
import { isValidEpochMs } from '../usageTime';

/**
 * Antigravity allowances in the shared machine snapshot. They have their own optional top-level
 * list because older readers reject a whole snapshot that names a provider they do not know, while
 * they ignore a list they do not know. Only measurements go in, and only this machine's own.
 */

export interface SnapshotQuotaPoolWindow {
  window: '7d' | '5h';
  usedPercent: number;
  resetAtEpochSeconds?: number;
  /** When this window was read. The two windows of a pool can differ. */
  observedAtEpochMs: number;
  /** When written, the reading was not confirmed by the latest answer or was already too old to count as current. */
  stale: boolean;
}

export interface SnapshotQuotaPool {
  pool: AntigravityPoolId;
  /** A window that is not listed has no known value. */
  windows: SnapshotQuotaPoolWindow[];
}

export interface ImportedPoolWindow {
  usedPercent: number;
  resetAtEpochSeconds?: number;
  observedAtEpochMs: number;
  stale: boolean;
}

export interface ImportedQuotaPool {
  provider: AntigravityProviderName;
  sevenDay?: ImportedPoolWindow;
  fiveHour?: ImportedPoolWindow;
  /** Newest observation in the pool. */
  observedAtEpochMs: number;
  /** No window is current. */
  stale: boolean;
}

const PROVIDER_BY_POOL: Readonly<Record<AntigravityPoolId, AntigravityProviderName>> = {
  gemini: 'antigravity-gemini',
  'claude-gpt': 'antigravity-claude-gpt'
};
const POOL_IDS = Object.keys(PROVIDER_BY_POOL) as AntigravityPoolId[];
const WINDOWS = [
  { id: '7d', key: 'sevenDay' },
  { id: '5h', key: 'fiveHour' }
] as const;

export function buildQuotaPools(states: readonly ProviderUsageState[], nowEpochMs = Date.now()): SnapshotQuotaPool[] {
  return POOL_IDS.flatMap(pool => {
    const state = states.find(entry => isAntigravityProvider(entry.provider) && entry.provider === PROVIDER_BY_POOL[pool]);
    const windows = WINDOWS.flatMap(({ id, key }) => {
      const window = state?.[key];
      const current = window?.sourceKind === 'authenticated' && state?.authenticatedWindows?.[key]?.observation === 'valid'
        && classifyTimestampFreshness(window.sourceUpdatedEpochMs, { kind: 'quota-window', nowEpochMs }).status === 'healthy';
      return sanitizeWindow(window && exportedWindow(id, window, !current)) ?? [];
    });
    return windows.length > 0 ? [{ pool, windows }] : [];
  });
}

function exportedWindow(id: '7d' | '5h', window: LimitWindow, stale: boolean): unknown {
  return {
    window: id,
    usedPercent: window.synthesized ? undefined : window.usedPercentage,
    resetAtEpochSeconds: window.resetsAtEpochSeconds,
    observedAtEpochMs: window.sourceUpdatedEpochMs,
    stale
  };
}

/** Rebuilds the list from untrusted data. A pool that cannot be trusted is left out; the rest of the snapshot is unaffected. */
export function sanitizeQuotaPools(value: unknown): SnapshotQuotaPool[] {
  if (!Array.isArray(value)) return [];
  return POOL_IDS.flatMap(pool => {
    const raw = value.find(entry => entry?.pool === pool);
    if (!Array.isArray(raw?.windows)) return [];
    const windows: SnapshotQuotaPoolWindow[] = [];
    for (const { id } of WINDOWS) {
      const entry = raw.windows.find((item: { window?: unknown } | null) => item?.window === id);
      if (entry === undefined) continue;
      const window = sanitizeWindow(entry);
      if (!window) return [];
      windows.push(window);
    }
    return windows.length > 0 ? [{ pool, windows }] : [];
  });
}

function sanitizeWindow(value: unknown): SnapshotQuotaPoolWindow | undefined {
  const raw = value as Partial<SnapshotQuotaPoolWindow> | undefined;
  if (!raw
    || typeof raw.usedPercent !== 'number' || !(raw.usedPercent >= 0 && raw.usedPercent <= 100)
    || typeof raw.observedAtEpochMs !== 'number' || !isValidEpochMs(raw.observedAtEpochMs)
    || typeof raw.stale !== 'boolean') {
    return undefined;
  }
  const reset = raw.resetAtEpochSeconds;
  if (reset !== undefined && (typeof reset !== 'number' || !isValidEpochMs(reset * 1000))) return undefined;
  return {
    window: raw.window as '7d' | '5h',
    usedPercent: raw.usedPercent,
    ...(reset !== undefined ? { resetAtEpochSeconds: reset } : {}),
    observedAtEpochMs: raw.observedAtEpochMs,
    stale: raw.stale
  };
}

/**
 * The pools of an imported snapshot as this machine should show them. A fresh file does not make an
 * old reading fresh: each window is judged by its own time, and one that has reset since is old.
 */
export function importedQuotaPools(
  imported: { snapshot: { quotaPools?: SnapshotQuotaPool[] }; stale: boolean },
  nowEpochMs = Date.now()
): ImportedQuotaPool[] {
  return (imported.snapshot.quotaPools ?? []).map(({ pool, windows }) => {
    const shown: Partial<Record<'sevenDay' | 'fiveHour', ImportedPoolWindow>> = {};
    for (const { id, key } of WINDOWS) {
      const entry = windows.find(item => item.window === id);
      if (!entry) continue;
      const { window: _id, ...reading } = entry;
      const reset = entry.resetAtEpochSeconds !== undefined && entry.resetAtEpochSeconds * 1000 <= nowEpochMs;
      const age = classifyTimestampFreshness(entry.observedAtEpochMs, { kind: 'imported-snapshot', nowEpochMs });
      shown[key] = { ...reading, stale: imported.stale || entry.stale || reset || age.status !== 'healthy' };
    }
    const readings = Object.values(shown);
    return {
      provider: PROVIDER_BY_POOL[pool],
      ...shown,
      observedAtEpochMs: Math.max(...readings.map(reading => reading.observedAtEpochMs)),
      stale: readings.every(reading => reading.stale)
    };
  });
}
