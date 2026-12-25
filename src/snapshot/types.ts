import type { UsageDashboardSourceConfidence } from '../panel/usageDashboardModel';
import type { UsageMeterScope, OpenAiCredits } from '../types';
import type { SnapshotQuotaPool } from './quotaPools';

export type SnapshotProviderName = 'claude' | 'codex';

export interface SnapshotUsageMeter {
  id: string;
  label: string;
  scope: UsageMeterScope;
  windowSeconds?: number;
  usedPercent?: number;
  resetAtEpochSeconds?: number;
  rollup?: boolean;
  temporary?: boolean;
  expiresAtEpochSeconds?: number;
}

export interface PromptFuelMachineSnapshotProvider {
  provider: SnapshotProviderName;
  sourceLabel: string;
  fiveHourUsedPercent?: number;
  sevenDayUsedPercent?: number;
  fiveHourResetAtEpochSeconds?: number;
  sevenDayResetAtEpochSeconds?: number;
  meters?: SnapshotUsageMeter[];
  lastUpdatedEpochMs?: number;
  stale: boolean;
  source: 'authenticated' | 'localSession' | 'hook' | 'snapshot' | 'cache' | 'stale' | 'unknown';
  sourceConfidence: UsageDashboardSourceConfidence;
}

// --- Snapshot schema versions ---
// V1 is the current public snapshot shape (messages, turns, requests in models).
// Legacy private dev versions (V2=2, V3=3) are no longer supported for reading.
export const SNAPSHOT_SCHEMA_V1 = 1;
export const SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION = 1;

/** Sanitized history bucket. */
export interface SnapshotHistoryBucket {
  dateKey: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  reasoningOutputTokens?: number;
  requests?: number;
  messages?: number;
  turns?: number;
  sourceConfidence?: string;
  models?: SnapshotBucketModel[];
}

/** Sanitized per-bucket model entry. */
export interface SnapshotBucketModel {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  reasoningOutputTokens?: number;
  requests?: number;
  messages?: number;
  turns?: number;
}

/** Per-provider source entry with optional history payload. */
export interface SnapshotProviderUsageV2 {
  provider: SnapshotProviderName;
  openAiCredits?: OpenAiCredits;
  sourceLabel: string;
  fiveHourUsedPercent?: number;
  sevenDayUsedPercent?: number;
  fiveHourResetAtEpochSeconds?: number;
  sevenDayResetAtEpochSeconds?: number;
  meters?: SnapshotUsageMeter[];
  lastUpdatedEpochMs?: number;
  stale: boolean;
  source: 'authenticated' | 'localSession' | 'hook' | 'snapshot' | 'cache' | 'stale' | 'unknown';
  sourceConfidence: UsageDashboardSourceConfidence;
  historyBuckets?: SnapshotHistoryBucket[];
  /** Windows the provider says this account does not have, so a reader does not report them as missing. */
  notOfferedWindows?: Array<'7d' | '5h'>;
}

/** Machine snapshot payload for the current snapshot schema (V1). */
export interface PromptFuelMachineSnapshotV2 {
  schemaVersion: typeof SNAPSHOT_SCHEMA_V1;
  writerVersion: string;
  generatedAtEpochMs: number;
  machineLabel: string;
  /** Polling interval configured in the producing instance. Expected cadence, not a freshness guarantee. */
  refreshIntervalSeconds?: number;
  providerUsage?: SnapshotProviderUsageV2[];
  /** Antigravity allowances; see quotaPools.ts for why they are not in `providerUsage`. */
  quotaPools?: SnapshotQuotaPool[];
}

/** A usable declared polling interval, or undefined. */
export function sanitizeRefreshIntervalSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 60 && value <= 86400 ? value : undefined;
}

export interface SnapshotHistoryArchiveProvider {
  provider: SnapshotProviderName;
  historyBuckets: SnapshotHistoryBucket[];
}

export interface PromptFuelSnapshotHistoryArchiveMonth {
  schemaVersion: typeof SNAPSHOT_SCHEMA_V1;
  archiveSchemaVersion: typeof SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION;
  writerVersion: string;
  generatedAtEpochMs: number;
  machineLabel: string;
  month: string;
  providers: SnapshotHistoryArchiveProvider[];
}

/** Sanitized history source for a single remote source (reader output). */
export interface SanitizedHistorySource {
  provider: string;
  sourceLabel: string;
  machineLabel: string;
  schemaVersion: number;
  quotaOnly: boolean;
  stale: boolean;
  fiveHourResetAtEpochSeconds?: number;
  sevenDayResetAtEpochSeconds?: number;
  historyBuckets?: SnapshotHistoryBucket[];
}

export function isSupportedSchemaVersion(version: number): boolean {
  return version === SNAPSHOT_SCHEMA_V1;
}
