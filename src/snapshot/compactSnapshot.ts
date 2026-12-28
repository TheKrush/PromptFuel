import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { LimitWindow, ProviderUsageState, QuotaSourceKind } from '../types';
import { sanitizeRefreshIntervalSeconds } from './types';
import { FUTURE_CLOCK_SKEW_TOLERANCE_MS, STALE_USAGE_THRESHOLD_MS, isStale } from '../usageTime';
import { withFileLock } from '../fileLock';
import { assertNotSymbolicLinkTarget, writeSnapshotAtomic } from './cleanupSnapshotFiles';

/**
 * The compact snapshot is a small, measurement-only file meant to be read by coding agents.
 * It is written beside (never instead of) the full machine snapshot. Its location and
 * `.usage.json` suffix keep it out of every `*-latest.json` reader and cleanup rule.
 * Schema: docs/compact-snapshot.md.
 */

export const COMPACT_KIND = 'promptfuel.compact';
export const COMPACT_SCHEMA_VERSION = 1;
export const COMPACT_DIR_NAME = 'compact';
export const COMPACT_FILE_SUFFIX = '.usage.json';

const RECENT_WINDOW_MS = 30 * 60 * 1000;
const RECENT_MAX = 12;
const MAX_PROVIDERS = 8;
const MAX_METERS = 24;
const MAX_FILE_BYTES = 256 * 1024;
const CLOCK_SKEW_MS = FUTURE_CLOCK_SKEW_TOLERANCE_MS;
const MAX_CADENCE_FRESH_AGE_MS = 30 * 60 * 1000;
const CONSISTENCY_TOLERANCE_HUNDREDTHS = 1;
const RETAIN_UNSEEN_PROVIDER_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_MIXED_AGE_TOLERANCE_MS = 10 * 60 * 1000;

export type CompactProviderId = 'claude' | 'codex';
export type CompactWindowId = '5h' | '7d';
export type CompactSource = 'authenticated' | 'localSession' | 'hook' | 'cache' | 'stale' | 'unknown';

export interface CompactWindow {
  id: CompactWindowId;
  windowSeconds: number;
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
}

export interface CompactMeter {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent?: number;
  resetsAt?: string;
}

export interface CompactRecentWindow {
  usedPercent: number;
  resetsAt?: string;
}

export interface CompactRecentEntry {
  observedAt: string;
  windows: Partial<Record<CompactWindowId, CompactRecentWindow>>;
}

export interface CompactProvider {
  provider: CompactProviderId;
  sourceLabel: string;
  observedAt?: string;
  stale: boolean;
  source: CompactSource;
  windows: CompactWindow[];
  meters: CompactMeter[];
  recent: CompactRecentEntry[];
}

export interface CompactSnapshot {
  kind: typeof COMPACT_KIND;
  schemaVersion: typeof COMPACT_SCHEMA_VERSION;
  machineLabel: string;
  writerVersion: string;
  generatedAt: string;
  refreshIntervalSeconds?: number;
  providers: CompactProvider[];
}

export interface CompactBuildOptions {
  machineLabel: string;
  writerVersion: string;
  refreshIntervalSeconds?: number;
  nowEpochMs?: number;
}

const WINDOWS: ReadonlyArray<{ id: CompactWindowId; key: 'fiveHour' | 'sevenDay'; seconds: number }> = [
  { id: '5h', key: 'fiveHour', seconds: 5 * 60 * 60 },
  { id: '7d', key: 'sevenDay', seconds: 7 * 24 * 60 * 60 }
];
const SOURCE_LABELS: Record<CompactProviderId, string> = { claude: 'Claude', codex: 'Codex' };
const SOURCES: ReadonlySet<string> = new Set(['authenticated', 'localSession', 'hook', 'cache', 'stale', 'unknown']);

export function compactFileName(machineLabel: string): string {
  const sanitized = machineLabel.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unknown';
  return `${sanitized}${COMPACT_FILE_SUFFIX}`;
}

function percent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return Math.round(value * 100) / 100;
}

function remaining(used: number): number {
  return Math.round((100 - used) * 100) / 100;
}

function isoFromMs(epochMs: number): string | undefined {
  const date = new Date(epochMs);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function isoFromSeconds(epochSeconds: number | undefined): string | undefined {
  return typeof epochSeconds === 'number' && epochSeconds > 0 ? isoFromMs(epochSeconds * 1000) : undefined;
}

/** Meter ids and labels come from provider payloads, and agents read them: keep a narrow character set. */
export function cleanMeterText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[^a-zA-Z0-9 _.+%()-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
  if (!text || /sess_|\.\./.test(text)) return undefined;
  return text;
}

function compactSource(kind: QuotaSourceKind | undefined): CompactSource {
  if (kind === 'statusLine') return 'localSession';
  return kind && SOURCES.has(kind) ? kind as CompactSource : 'unknown';
}

/**
 * A measured value is one the provider or a local session actually reported. PromptFuel also
 * fills 0% for some expired or implausible windows (`synthesized`); those are never published.
 */
function measuredPercent(window: LimitWindow | undefined, nowEpochMs: number): { used: number; at: number } | undefined {
  if (!window || window.synthesized) return undefined;
  const used = percent(window.usedPercentage);
  const at = window.sourceUpdatedEpochMs;
  if (used === undefined || typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || at > nowEpochMs + CLOCK_SKEW_MS) {
    return undefined;
  }
  const cached = window.sourceKind === 'cache' || window.sourceKind === 'stale';
  if (cached && window.resetsAtEpochSeconds !== undefined && window.resetsAtEpochSeconds * 1000 <= nowEpochMs) {
    return undefined;
  }
  return { used, at };
}

function buildProvider(state: ProviderUsageState, options: CompactBuildOptions, nowEpochMs: number): CompactProvider | undefined {
  const windows = WINDOWS.map(definition => ({
    ...definition,
    window: state[definition.key],
    measured: measuredPercent(state[definition.key], nowEpochMs)
  }));
  const meterInputs = (state.meters ?? []).map(meter => ({ meter, measured: measuredPercent(meter.window, nowEpochMs) }));

  // One observedAt describes the whole entry. A value much older than the newest one is left out
  // rather than published under a fresher time; observedAt is then the oldest value kept.
  const times = [...windows, ...meterInputs].map(item => item.measured?.at).filter((at): at is number => at !== undefined);
  const newest = times.length > 0 ? Math.max(...times) : undefined;
  const tolerance = Math.max(MIN_MIXED_AGE_TOLERANCE_MS, (options.refreshIntervalSeconds ?? 0) * 2000);
  const current = (at: number) => newest !== undefined && newest - at <= tolerance;
  const kept = times.filter(current);
  const observedMs = kept.length > 0 ? Math.min(...kept) : undefined;

  const outWindows: CompactWindow[] = [];
  let staleKind = state.stale === true;
  let source: CompactSource = 'unknown';
  for (const item of windows) {
    if (!item.window) continue;
    const entry: CompactWindow = { id: item.id, windowSeconds: item.seconds };
    if (item.measured && current(item.measured.at)) {
      entry.usedPercent = item.measured.used;
      entry.remainingPercent = remaining(item.measured.used);
      if (item.window.sourceKind === 'stale') staleKind = true;
      if (source === 'unknown') source = compactSource(item.window.sourceKind);
    }
    const resetsAt = isoFromSeconds(item.window.resetsAtEpochSeconds);
    if (resetsAt) entry.resetsAt = resetsAt;
    outWindows.push(entry);
  }

  const meters: CompactMeter[] = [];
  for (const { meter, measured } of meterInputs) {
    const id = cleanMeterText(meter.id);
    const label = cleanMeterText(meter.label);
    if (!id || !label || !measured || !current(measured.at) || meters.length >= MAX_METERS) continue;
    const entry: CompactMeter = { id, label, usedPercent: measured.used, remainingPercent: remaining(measured.used) };
    const resetsAt = isoFromSeconds(meter.window.resetsAtEpochSeconds);
    if (resetsAt) entry.resetsAt = resetsAt;
    if (meter.window.sourceKind === 'stale') staleKind = true;
    meters.push(entry);
  }

  if (state.provider !== 'claude' && state.provider !== 'codex') {
    return undefined;
  }
  const compactProvider: CompactProviderId = state.provider;
  const observedAt = observedMs === undefined ? undefined : isoFromMs(observedMs);
  return {
    provider: compactProvider,
    sourceLabel: SOURCE_LABELS[compactProvider],
    ...(observedAt ? { observedAt } : {}),
    stale: observedMs === undefined || staleKind || isStale(observedMs, nowEpochMs),
    source,
    windows: outWindows,
    meters,
    recent: []
  };
}

export function buildCompactSnapshot(states: ProviderUsageState[], options: CompactBuildOptions): CompactSnapshot {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  return {
    kind: COMPACT_KIND,
    schemaVersion: COMPACT_SCHEMA_VERSION,
    machineLabel: options.machineLabel || 'unknown',
    writerVersion: options.writerVersion,
    generatedAt: new Date(nowEpochMs).toISOString(),
    ...(options.refreshIntervalSeconds !== undefined ? { refreshIntervalSeconds: options.refreshIntervalSeconds } : {}),
    providers: states
      .filter(state => state.fiveHour || state.sevenDay || state.meters?.length)
      .map(state => buildProvider(state, options, nowEpochMs))
      .filter((provider): provider is CompactProvider => Boolean(provider))
  };
}

// ---- Reading the existing file back: untrusted input, rebuilt field by field. ----

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function list(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

function strictPercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return Math.round(value * 100) / 100;
}

function parseConsistentPercentages(raw: Record<string, unknown>): {
  ok: boolean;
  usedPercent?: number;
  remainingPercent?: number;
} {
  const hasUsed = raw.usedPercent !== undefined;
  const hasRem = raw.remainingPercent !== undefined;
  if (!hasUsed && !hasRem) return { ok: true };
  const used = hasUsed ? strictPercent(raw.usedPercent) : undefined;
  const rem = hasRem ? strictPercent(raw.remainingPercent) : undefined;
  if ((hasUsed && used === undefined) || (hasRem && rem === undefined)) {
    return { ok: false };
  }
  if (used !== undefined && rem !== undefined && Math.abs(Math.round((used + rem) * 100) - 10000) > CONSISTENCY_TOLERANCE_HUNDREDTHS) {
    return { ok: false };
  }
  if (used !== undefined) {
    return { ok: true, usedPercent: used, remainingPercent: remaining(used) };
  }
  const derivedUsed = remaining(rem!);
  return { ok: true, usedPercent: derivedUsed, remainingPercent: rem! };
}

function isoString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return undefined;
  const epochMs = Date.parse(value);
  if (!Number.isFinite(epochMs)) return undefined;
  const canonical = new Date(epochMs).toISOString();
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : undefined;
}

function parseWindow(value: unknown): { window?: CompactWindow; malformed: boolean } {
  const raw = record(value);
  const definition = WINDOWS.find(item => item.id === raw?.id);
  if (!raw || !definition) return { malformed: true };
  const entry: CompactWindow = { id: definition.id, windowSeconds: definition.seconds };
  const pct = parseConsistentPercentages(raw);
  let malformed = !pct.ok;
  if (pct.ok && pct.usedPercent !== undefined && pct.remainingPercent !== undefined) {
    entry.usedPercent = pct.usedPercent;
    entry.remainingPercent = pct.remainingPercent;
  }
  if (raw.resetsAt !== undefined) {
    const resetsAt = isoString(raw.resetsAt);
    if (resetsAt) entry.resetsAt = resetsAt;
    else malformed = true;
  }
  return { window: entry, malformed };
}

function parseMeter(value: unknown): { meter?: CompactMeter; malformed: boolean } {
  const raw = record(value);
  const id = cleanMeterText(raw?.id);
  const label = cleanMeterText(raw?.label);
  if (!raw || !id || !label) return { malformed: true };
  const pct = parseConsistentPercentages(raw);
  if (!pct.ok || pct.usedPercent === undefined || pct.remainingPercent === undefined) {
    return { malformed: true };
  }
  const entry: CompactMeter = { id, label, usedPercent: pct.usedPercent, remainingPercent: pct.remainingPercent };
  if (raw.resetsAt !== undefined) {
    const resetsAt = isoString(raw.resetsAt);
    if (resetsAt) entry.resetsAt = resetsAt;
    else return { malformed: true };
  }
  return { meter: entry, malformed: false };
}

function parseRecent(value: unknown): CompactRecentEntry | undefined {
  const raw = record(value);
  const observedAt = isoString(raw?.observedAt);
  const rawWindows = record(raw?.windows);
  if (!observedAt || !rawWindows) return undefined;
  const windows: CompactRecentEntry['windows'] = {};
  for (const { id } of WINDOWS) {
    if (rawWindows[id] === undefined) continue;
    const item = record(rawWindows[id]);
    if (!item) continue;
    const pct = parseConsistentPercentages(item);
    if (!pct.ok || pct.usedPercent === undefined) continue;
    const resetsAt = item.resetsAt === undefined ? undefined : isoString(item.resetsAt);
    if (item.resetsAt !== undefined && !resetsAt) continue;
    windows[id] = { usedPercent: pct.usedPercent, ...(resetsAt ? { resetsAt } : {}) };
  }
  return Object.keys(windows).length > 0 ? { observedAt, windows } : undefined;
}

function hasMeasuredResetPassed(windows: readonly CompactWindow[], meters: readonly CompactMeter[], nowEpochMs: number): boolean {
  const measuredItems: Array<{ resetsAt?: string }> = [
    ...windows.filter(w => w.usedPercent !== undefined),
    ...meters
  ];
  if (measuredItems.length === 0) return false;
  return measuredItems.some(item => item.resetsAt !== undefined && Date.parse(item.resetsAt) <= nowEpochMs);
}

function parseProvider(value: unknown, nowEpochMs: number, refreshIntervalSeconds: number | undefined, forMerge: boolean): CompactProvider | undefined {
  const raw = record(value);
  if (!raw || (raw.provider !== 'claude' && raw.provider !== 'codex')) return undefined;
  if (raw.pool !== undefined || raw.quotaPool !== undefined) return undefined;
  const unverifiedIdentity = (raw.scopeId !== undefined && raw.scopeId !== 'unscoped') || raw.accountId !== undefined;

  let observedAt = isoString(raw.observedAt);
  let clockSkewed = false;
  if (raw.observedAt !== undefined && !observedAt) {
    clockSkewed = true;
  }
  // A time in the future beyond bounded clock skew is not believed and forces staleness.
  if (observedAt && Date.parse(observedAt) > nowEpochMs + CLOCK_SKEW_MS) {
    observedAt = undefined;
    clockSkewed = true;
  }

  let malformedMeasurement = false;
  const windows: CompactWindow[] = [];
  const seenWindowIds = new Set<string>();
  const rawWindows = Array.isArray(raw.windows) ? raw.windows : [];
  if (raw.windows !== undefined && (!Array.isArray(raw.windows) || raw.windows.length > 4)) {
    malformedMeasurement = true;
  }
  for (const item of rawWindows.slice(0, 4)) {
    const parsed = parseWindow(item);
    if (parsed.malformed) malformedMeasurement = true;
    if (!parsed.window) continue;
    if (seenWindowIds.has(parsed.window.id)) {
      malformedMeasurement = true;
      const existing = windows.find(w => w.id === parsed.window!.id);
      if (existing) {
        delete existing.usedPercent;
        delete existing.remainingPercent;
      }
      continue;
    }
    seenWindowIds.add(parsed.window.id);
    windows.push(parsed.window);
  }

  const meters: CompactMeter[] = [];
  if (raw.meters !== undefined && (!Array.isArray(raw.meters) || raw.meters.length > MAX_METERS)) {
    malformedMeasurement = true;
  }
  const meterIds = new Set<string>();
  for (const item of list(raw.meters, MAX_METERS)) {
    const parsed = parseMeter(item);
    if (parsed.malformed) malformedMeasurement = true;
    if (parsed.meter) {
      if (meterIds.has(parsed.meter.id)) malformedMeasurement = true;
      meterIds.add(parsed.meter.id);
      meters.push(parsed.meter);
    }
  }

  const maxFreshAgeMs = refreshIntervalSeconds !== undefined
    ? Math.min(MAX_CADENCE_FRESH_AGE_MS, refreshIntervalSeconds * 2_000)
    : STALE_USAGE_THRESHOLD_MS;
  const agedOut = !observedAt || (nowEpochMs - Date.parse(observedAt) > maxFreshAgeMs);
  const hasMeasuredValue = windows.some(w => w.usedPercent !== undefined) || meters.length > 0;
  const resetPassed = hasMeasuredResetPassed(windows, meters, nowEpochMs);
  if (forMerge && (unverifiedIdentity || malformedMeasurement || !observedAt || !hasMeasuredValue)) return undefined;

  return {
    provider: raw.provider,
    sourceLabel: SOURCE_LABELS[raw.provider],
    ...(observedAt ? { observedAt } : {}),
    stale: raw.stale !== false
      || clockSkewed
      || agedOut
      || unverifiedIdentity
      || malformedMeasurement
      || !hasMeasuredValue
      || resetPassed,
    source: typeof raw.source === 'string' && SOURCES.has(raw.source) ? raw.source as CompactSource : 'unknown',
    windows,
    meters,
    recent: unverifiedIdentity ? [] : list(raw.recent, RECENT_MAX).map(parseRecent).filter((item): item is CompactRecentEntry => Boolean(item))
  };
}

export function parseCompactSnapshot(value: unknown, nowEpochMs = Date.now(), forMerge = false): CompactSnapshot | undefined {
  const raw = record(value);
  if (!raw || raw.kind !== COMPACT_KIND || raw.schemaVersion !== COMPACT_SCHEMA_VERSION) return undefined;
  const generatedAt = isoString(raw.generatedAt);
  if (raw.accountId !== undefined || raw.scopeId !== undefined && raw.scopeId !== 'unscoped'
    || raw.pool !== undefined || raw.quotaPool !== undefined) return undefined;
  const rawLabel = typeof raw.machineLabel === 'string'
    ? raw.machineLabel
    : '';
  if (!generatedAt || Date.parse(generatedAt) > nowEpochMs + CLOCK_SKEW_MS
    || !rawLabel.trim() || /[\p{Cc}\p{Cf}]/u.test(rawLabel) || !Array.isArray(raw.providers) || raw.providers.length > MAX_PROVIDERS) {
    return undefined;
  }
  const seenProviders = new Set<string>();
  for (const item of raw.providers) {
    const entry = record(item);
    const id = typeof entry?.provider === 'string' ? entry.provider.trim() : '';
    if (!entry || !id || id !== entry.provider) return undefined;
    if (seenProviders.has(id)) return undefined;
    seenProviders.add(id);
  }
  const refreshIntervalSeconds = sanitizeRefreshIntervalSeconds(raw.refreshIntervalSeconds);
  if (raw.refreshIntervalSeconds !== undefined && refreshIntervalSeconds === undefined) return undefined;
  return {
    kind: COMPACT_KIND,
    schemaVersion: COMPACT_SCHEMA_VERSION,
    machineLabel: rawLabel,
    writerVersion: typeof raw.writerVersion === 'string' ? raw.writerVersion.slice(0, 32) : 'unknown',
    generatedAt,
    ...(refreshIntervalSeconds !== undefined ? { refreshIntervalSeconds } : {}),
    providers: raw.providers
      .map(item => {
        const provider = parseProvider(item, nowEpochMs, refreshIntervalSeconds, forMerge);
        if (provider?.observedAt && Date.parse(provider.observedAt) > Date.parse(generatedAt) + CLOCK_SKEW_MS) {
          if (forMerge) return undefined;
          return { ...provider, stale: true, recent: [] };
        }
        return provider;
      })
      .filter((item): item is CompactProvider => Boolean(item))
  };
}

export async function readCompactSnapshot(filePath: string, nowEpochMs = Date.now(), forMerge = false): Promise<CompactSnapshot | undefined> {
  try {
    if (!(await fs.lstat(filePath)).isFile()) return undefined;
    const handle = await fs.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_FILE_BYTES) return undefined;
      return parseCompactSnapshot(JSON.parse(buffer.toString('utf8', 0, length)), nowEpochMs, forMerge);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

function recentEntry(provider: CompactProvider): CompactRecentEntry | undefined {
  if (provider.stale || !provider.observedAt) return undefined;
  const windows: CompactRecentEntry['windows'] = {};
  for (const window of provider.windows) {
    if (window.usedPercent === undefined) continue;
    windows[window.id] = { usedPercent: window.usedPercent, ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) };
  }
  return Object.keys(windows).length > 0 ? { observedAt: provider.observedAt, windows } : undefined;
}

function observedMs(provider: CompactProvider | undefined): number {
  return provider?.observedAt ? Date.parse(provider.observedAt) : -1;
}

/** Combines what is on disk (possibly written by another window) with this window's view. */
export function mergeCompactSnapshots(
  existing: CompactSnapshot | undefined,
  next: CompactSnapshot,
  nowEpochMs = Date.now(),
  enabled?: readonly CompactProviderId[]
): CompactSnapshot {
  const ids: CompactProviderId[] = ['claude', 'codex'];
  const providers: CompactProvider[] = [];
  for (const id of ids) {
    // A disabled source is not carried forward from an earlier write.
    if (enabled && !enabled.includes(id)) continue;
    const disk = existing?.machineLabel === next.machineLabel
      ? existing.providers.find(item => item.provider === id)
      : undefined;
    const mine = next.providers.find(item => item.provider === id);
    if (!mine && disk && nowEpochMs - observedMs(disk) > RETAIN_UNSEEN_PROVIDER_MS) continue;
    // A window without an observation cannot supersede another window's measured value.
    const chosen = mine && observedMs(mine) >= observedMs(disk) ? mine : disk ?? mine;
    if (!chosen) continue;

    const byTime = new Map<string, CompactRecentEntry>();
    const tie = disk && mine && disk.observedAt && disk.observedAt === mine.observedAt;
    const conflicting = tie && (disk.stale || mine.stale
      || JSON.stringify(disk.windows) !== JSON.stringify(mine.windows)
      || JSON.stringify(disk.meters) !== JSON.stringify(mine.meters));
    const added = chosen === mine && !conflicting ? recentEntry(mine) : undefined;
    for (const entry of [...(disk?.recent ?? []), ...(added ? [added] : [])]) {
      const age = nowEpochMs - Date.parse(entry.observedAt);
      if (age <= RECENT_WINDOW_MS && age >= -CLOCK_SKEW_MS && Date.parse(entry.observedAt) <= observedMs(chosen)
        && !(conflicting && entry.observedAt === chosen.observedAt)) byTime.set(entry.observedAt, entry);
    }
    providers.push({
      ...chosen,
      stale: chosen.stale || Boolean(conflicting) || isStale(chosen.observedAt ? observedMs(chosen) : undefined, nowEpochMs),
      recent: [...byTime.values()]
        .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
        .slice(-RECENT_MAX)
    });
  }
  return { ...next, providers };
}

/** Writes `<snapshotDir>/compact/<label>.usage.json`. Skips this round if another window holds the lock. */
export async function writeCompactSnapshot(
  snapshotDir: string,
  snapshot: CompactSnapshot,
  enabled?: readonly CompactProviderId[]
): Promise<void> {
  const dir = path.join(snapshotDir, COMPACT_DIR_NAME);
  await fs.mkdir(dir, { recursive: true });
  const dirStats = await fs.lstat(dir);
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    throw new Error('Refusing compact snapshot write into symbolic link directory');
  }
  const filePath = path.join(dir, compactFileName(snapshot.machineLabel));
  await assertNotSymbolicLinkTarget(filePath);
  await withFileLock(`${filePath}.lock`, async () => {
    await assertNotSymbolicLinkTarget(filePath);
    const nowEpochMs = Date.parse(snapshot.generatedAt);
    const merged = mergeCompactSnapshots(await readCompactSnapshot(filePath, nowEpochMs, true), snapshot, nowEpochMs, enabled);
    await writeSnapshotAtomic(filePath, JSON.stringify(merged, null, 2) + '\n');
  });
}
