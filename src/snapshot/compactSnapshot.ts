import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { LimitWindow, ProviderUsageState, QuotaSourceKind } from '../types';
import { isStale } from '../usageTime';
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
const MAX_METERS = 24;
const MAX_FILE_BYTES = 256 * 1024;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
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
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(Math.min(value, 100) * 100) / 100;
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
  let staleKind = false;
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

function isoString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return undefined;
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : undefined;
}

function parseWindow(value: unknown): CompactWindow | undefined {
  const raw = record(value);
  const definition = WINDOWS.find(item => item.id === raw?.id);
  if (!raw || !definition) return undefined;
  const entry: CompactWindow = { id: definition.id, windowSeconds: definition.seconds };
  const used = percent(raw.usedPercent);
  if (used !== undefined) {
    entry.usedPercent = used;
    entry.remainingPercent = remaining(used);
  }
  const resetsAt = isoString(raw.resetsAt);
  if (resetsAt) entry.resetsAt = resetsAt;
  return entry;
}

function parseMeter(value: unknown): CompactMeter | undefined {
  const raw = record(value);
  const id = cleanMeterText(raw?.id);
  const label = cleanMeterText(raw?.label);
  const used = percent(raw?.usedPercent);
  if (!raw || !id || !label || used === undefined) return undefined;
  const entry: CompactMeter = { id, label, usedPercent: used, remainingPercent: remaining(used) };
  const resetsAt = isoString(raw.resetsAt);
  if (resetsAt) entry.resetsAt = resetsAt;
  return entry;
}

function parseRecent(value: unknown): CompactRecentEntry | undefined {
  const raw = record(value);
  const observedAt = isoString(raw?.observedAt);
  const rawWindows = record(raw?.windows);
  if (!observedAt || !rawWindows) return undefined;
  const windows: CompactRecentEntry['windows'] = {};
  for (const { id } of WINDOWS) {
    const item = record(rawWindows[id]);
    const used = percent(item?.usedPercent);
    if (used === undefined) continue;
    const resetsAt = isoString(item?.resetsAt);
    windows[id] = { usedPercent: used, ...(resetsAt ? { resetsAt } : {}) };
  }
  return Object.keys(windows).length > 0 ? { observedAt, windows } : undefined;
}

function parseProvider(value: unknown, nowEpochMs: number): CompactProvider | undefined {
  const raw = record(value);
  if (!raw || (raw.provider !== 'claude' && raw.provider !== 'codex')) return undefined;
  let observedAt = isoString(raw.observedAt);
  // A time in the future would block every later write, so it is not believed.
  if (observedAt && Date.parse(observedAt) > nowEpochMs + CLOCK_SKEW_MS) observedAt = undefined;
  return {
    provider: raw.provider,
    sourceLabel: SOURCE_LABELS[raw.provider],
    ...(observedAt ? { observedAt } : {}),
    stale: raw.stale !== false,
    source: typeof raw.source === 'string' && SOURCES.has(raw.source) ? raw.source as CompactSource : 'unknown',
    windows: list(raw.windows, 2).map(parseWindow).filter((item): item is CompactWindow => Boolean(item)),
    meters: list(raw.meters, MAX_METERS).map(parseMeter).filter((item): item is CompactMeter => Boolean(item)),
    recent: list(raw.recent, RECENT_MAX).map(parseRecent).filter((item): item is CompactRecentEntry => Boolean(item))
  };
}

export function parseCompactSnapshot(value: unknown, nowEpochMs = Date.now()): CompactSnapshot | undefined {
  const raw = record(value);
  if (!raw || raw.kind !== COMPACT_KIND || raw.schemaVersion !== COMPACT_SCHEMA_VERSION) return undefined;
  const generatedAt = isoString(raw.generatedAt);
  const machineLabel = typeof raw.machineLabel === 'string' ? raw.machineLabel.slice(0, 64) : '';
  if (!generatedAt || !machineLabel) return undefined;
  const interval = raw.refreshIntervalSeconds;
  return {
    kind: COMPACT_KIND,
    schemaVersion: COMPACT_SCHEMA_VERSION,
    machineLabel,
    writerVersion: typeof raw.writerVersion === 'string' ? raw.writerVersion.slice(0, 32) : 'unknown',
    generatedAt,
    ...(typeof interval === 'number' && Number.isFinite(interval) && interval > 0 ? { refreshIntervalSeconds: interval } : {}),
    providers: list(raw.providers, 4)
      .map(item => parseProvider(item, nowEpochMs))
      .filter((item): item is CompactProvider => Boolean(item))
  };
}

export async function readCompactSnapshot(filePath: string, nowEpochMs = Date.now()): Promise<CompactSnapshot | undefined> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    return parseCompactSnapshot(JSON.parse(await fs.readFile(filePath, 'utf-8')), nowEpochMs);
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
    const disk = existing?.providers.find(item => item.provider === id);
    const mine = next.providers.find(item => item.provider === id);
    if (!mine && disk && nowEpochMs - observedMs(disk) > RETAIN_UNSEEN_PROVIDER_MS) continue;
    const chosen = mine && observedMs(mine) >= observedMs(disk) ? mine : disk ?? mine;
    if (!chosen) continue;

    const byTime = new Map<string, CompactRecentEntry>();
    const added = chosen === mine ? recentEntry(mine) : undefined;
    for (const entry of [...(disk?.recent ?? []), ...(added ? [added] : [])]) {
      const age = nowEpochMs - Date.parse(entry.observedAt);
      if (age <= RECENT_WINDOW_MS && age >= -CLOCK_SKEW_MS) byTime.set(entry.observedAt, entry);
    }
    providers.push({
      ...chosen,
      stale: chosen.stale || isStale(chosen.observedAt ? observedMs(chosen) : undefined, nowEpochMs),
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
    const merged = mergeCompactSnapshots(await readCompactSnapshot(filePath, nowEpochMs), snapshot, nowEpochMs, enabled);
    await writeSnapshotAtomic(filePath, JSON.stringify(merged, null, 2) + '\n');
  });
}
