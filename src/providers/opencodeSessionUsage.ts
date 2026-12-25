import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FUTURE_CLOCK_SKEW_TOLERANCE_MS, isValidEpochMs } from '../usageTime';

// Read-only OpenCode consumption telemetry from the local OpenCode SQLite
// database (`~/.local/share/opencode/opencode.db`, `OPENCODE_DB` override).
//
// Verified acquisition decisions (documented in the PromptFuel planning
// campaign reports):
// - The live session-aggregate table is `session_v2`. The older `session`
//   table holds pre-migration historical rows that were copied into
//   `session_v2`, so reading both would double the entire history. This
//   module never queries the older table and never falls back to it; a
//   missing or incompatible `session_v2` is an honest unsupported-schema
//   result.
// - Only aggregate accounting columns of `session_v2` are read. Auth and
//   secret-bearing tables, conversation-content tables, session names,
//   workspace paths, and raw JSON blobs are out of reach by construction:
//   they never appear in a query string here.
// - Model and provider attribution are NOT emitted. `session_v2.model` is
//   last-write-wins, so a session that switched models would have all its
//   consumption assigned to its final model; accurate attribution requires a
//   message-grain source that is separately reviewed and not read here.
//   Rows with no model information are counted in an explicit
//   `sessionsWithoutModelInfoCount` bucket instead of disappearing.
// - Windowed aggregates are keyed by session START time (`session-start`
//   basis). Sessions that span multiple days are attributed wholly to their
//   start day, so per-day token precision is not offered; a dashboard must
//   label these windows as "sessions started since T".
// - Token components are independent counters. They are never summed into a
//   single "total tokens" value, no billable-token count is derived, and
//   cached volume stays distinct from monetary cost.
//
// Runtime compatibility: node:sqlite is built into the extension host only on
// newer VS Code releases (PromptFuel's engines floor ships a Node 20 host
// where the module does not exist), so availability is feature-detected and a
// missing runtime is an honest `unsupported-runtime` result. Zero runtime
// dependencies are added: node:sqlite is built into the host, and the tiny
// typings below are local on purpose rather than an @types/node upgrade.

/** The authoritative live session-aggregate table (verified in the Track D preflight). */
export const OPENCODE_SESSION_TABLE = 'session_v2';

/** Columns this reader requires to exist on the session table. */
export const OPENCODE_SESSION_SCHEMA_COLUMNS = [
  'id',
  'parent_id',
  'time_created',
  'time_archived',
  'model',
  'cost',
  'tokens_input',
  'tokens_output',
  'tokens_reasoning',
  'tokens_cache_read',
  'tokens_cache_write'
] as const;

/**
 * Required columns that must additionally be declared NOT NULL so aggregate
 * sums cannot silently skip rows. `id` is intentionally absent: the live
 * schema declares it TEXT PRIMARY KEY, which PRAGMA table_info reports with
 * notnull 0 (verified against the live database in the Track D preflight).
 */
export const OPENCODE_SESSION_REQUIRED_NOT_NULL_COLUMNS = [
  'time_created',
  'cost',
  'tokens_input',
  'tokens_output',
  'tokens_reasoning',
  'tokens_cache_read',
  'tokens_cache_write'
] as const;

/**
 * Aggregate accounting over the session table. Component counters only; they
 * are independent by contract and must not be combined into a single total.
 */
export const OPENCODE_SESSION_AGGREGATE_SQL = `
SELECT
  COUNT(*) AS session_count,
  COUNT(CASE WHEN parent_id IS NULL THEN 1 END) AS parent_count,
  COUNT(CASE WHEN parent_id IS NOT NULL THEN 1 END) AS subagent_count,
  COUNT(CASE WHEN time_archived IS NOT NULL THEN 1 END) AS archived_count,
  COUNT(CASE WHEN model IS NULL THEN 1 END) AS sessions_without_model_count,
  SUM(tokens_input) AS input_tokens,
  SUM(tokens_output) AS output_tokens,
  SUM(tokens_reasoning) AS reasoning_tokens,
  SUM(tokens_cache_read) AS cache_read_tokens,
  SUM(tokens_cache_write) AS cache_write_tokens,
  SUM(cost) AS reported_cost,
  MIN(time_created) AS earliest_start,
  MAX(time_created) AS newest_start
FROM session_v2`;

/**
 * Windowed variant: aggregates over sessions STARTED within
 * [sinceEpochMs, nowEpochMs + skew]. The upper bound keeps corrupt future
 * timestamps from inflating recent windows; a session started before the
 * window is excluded even if it was still running inside it.
 */
export const OPENCODE_SESSION_WINDOW_SQL = `
SELECT
  COUNT(*) AS session_count,
  SUM(tokens_input) AS input_tokens,
  SUM(tokens_output) AS output_tokens,
  SUM(tokens_reasoning) AS reasoning_tokens,
  SUM(tokens_cache_read) AS cache_read_tokens,
  SUM(tokens_cache_write) AS cache_write_tokens,
  SUM(cost) AS reported_cost
FROM session_v2
WHERE time_created >= ? AND time_created <= ?`;

/** Fixed safe diagnostic categories; never paths, raw errors, or record contents. */
export const OPENCODE_UNAVAILABLE_REASONS = [
  'node-sqlite-unavailable',
  'database-not-found',
  'database-open-failed',
  'database-query-failed',
  'session-table-missing',
  'session-schema-incompatible',
  'invalid-telemetry-values'
] as const;

export type OpenCodeUnavailableReason = (typeof OPENCODE_UNAVAILABLE_REASONS)[number];

/** Independent per-component consumption counters. Never summed into one value. */
export interface OpenCodeSessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedCostUsd: number;
}

export interface OpenCodeSessionUsageWindow {
  sinceEpochMs: number;
  /** Window aggregates include only sessions STARTED inside the window. */
  basis: 'session-start';
  sessionCount: number;
  totals: OpenCodeSessionUsageTotals;
}

export interface OpenCodeSessionUsageSummary {
  status: 'ok';
  observedAtEpochMs: number;
  sessionCount: number;
  parentSessionCount: number;
  subagentSessionCount: number;
  archivedSessionCount: number;
  /** Sessions with valid telemetry but no recorded model information. */
  sessionsWithoutModelInfoCount: number;
  totals: OpenCodeSessionUsageTotals;
  /** Session START time of the oldest/newest session; undefined when absent or unparseable. */
  earliestSessionStartEpochMs: number | undefined;
  newestSessionStartEpochMs: number | undefined;
  window: OpenCodeSessionUsageWindow | undefined;
}

export interface OpenCodeSessionUsageFailure {
  status: 'unsupported-runtime' | 'unsupported-schema' | 'unavailable';
  reason: OpenCodeUnavailableReason;
  observedAtEpochMs: number;
}

export type OpenCodeSessionUsageResult = OpenCodeSessionUsageSummary | OpenCodeSessionUsageFailure;

/** Minimal local typing for the node:sqlite surface this module uses. */
export interface NodeSqliteDatabaseLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown; };
  exec(sql: string): void;
  close(): void;
}

export interface NodeSqliteModuleLike {
  /** Current name on every supported runtime observed so far (deprecated alias of Database on newer lines). */
  DatabaseSync?: new (databasePath: string, options?: { readOnly?: boolean }) => NodeSqliteDatabaseLike;
  /** Newer name for the same class; preferred when both are exported. */
  Database?: new (databasePath: string, options?: { readOnly?: boolean }) => NodeSqliteDatabaseLike;
}

export interface ReadOpenCodeSessionUsageOptions {
  /** Test seam overriding database path resolution; defaults to the OpenCode storage convention. */
  databasePath?: string;
  /** Test seam for the environment contract; production relies on process.env. */
  env?: NodeJS.ProcessEnv;
  /** Test seam overriding node:sqlite module resolution; undefined uses the real lazy require. */
  sqliteModule?: NodeSqliteModuleLike;
  /** Observability clock; defaults to Date.now(). */
  nowEpochMs?: number;
  /** Optional cutoff: window aggregates over sessions STARTED at or after this time. */
  sinceEpochMs?: number;
}

/** Historical default database location: `~/.local/share/opencode/opencode.db`. */
export function defaultOpenCodeDatabasePath(): string {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

/**
 * Resolve the OpenCode database: `OPENCODE_DB` when set to a non-blank value,
 * otherwise the historical default. A configured value is used as-is; a missing
 * database degrades to a not-found result at the read, never a fallback.
 */
export function resolveOpenCodeDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OPENCODE_DB;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured;
  }
  return defaultOpenCodeDatabasePath();
}

// The specifier is kept in a variable so TypeScript does not try to resolve
// typings for a built-in module that may not exist in the running host.
const NODE_SQLITE_SPECIFIER = 'node:sqlite';

function loadNodeSqliteModule(): NodeSqliteModuleLike | undefined {
  try {
    const mod = require(NODE_SQLITE_SPECIFIER) as NodeSqliteModuleLike;
    return typeof mod === 'object' && mod !== null ? mod : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the database constructor, accepting the current and renamed exports in one place. */
function resolveSqliteConstructor(override?: NodeSqliteModuleLike): NodeSqliteModuleLike['Database'] | undefined {
  const mod = override ?? loadNodeSqliteModule();
  if (!mod) {
    return undefined;
  }
  const constructor = mod.Database ?? mod.DatabaseSync;
  return typeof constructor === 'function' ? constructor : undefined;
}

function failure(
  status: OpenCodeSessionUsageFailure['status'],
  reason: OpenCodeUnavailableReason,
  observedAtEpochMs: number
): OpenCodeSessionUsageFailure {
  return { status, reason, observedAtEpochMs };
}

function zeroTotals(): OpenCodeSessionUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedCostUsd: 0
  };
}

/** Finite, non-negative aggregate; anything else means the stored telemetry is not trustworthy. */
function validAggregate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

/** Non-negative integer count; SQLite COUNT is always integral, so anything else is a query-shape problem. */
function validCount(value: unknown): number | undefined {
  const parsed = validAggregate(value);
  if (parsed === undefined || !Number.isInteger(parsed)) {
    return undefined;
  }
  return parsed;
}

function readField(row: unknown, field: string): unknown {
  if (typeof row !== 'object' || row === null) {
    return undefined;
  }
  return (row as Record<string, unknown>)[field];
}

function totalsFromRow(row: unknown): OpenCodeSessionUsageTotals | undefined {
  const inputTokens = validAggregate(readField(row, 'input_tokens'));
  const outputTokens = validAggregate(readField(row, 'output_tokens'));
  const reasoningTokens = validAggregate(readField(row, 'reasoning_tokens'));
  const cacheReadTokens = validAggregate(readField(row, 'cache_read_tokens'));
  const cacheWriteTokens = validAggregate(readField(row, 'cache_write_tokens'));
  const reportedCostUsd = validAggregate(readField(row, 'reported_cost'));
  if (
    inputTokens === undefined || outputTokens === undefined || reasoningTokens === undefined
    || cacheReadTokens === undefined || cacheWriteTokens === undefined || reportedCostUsd === undefined
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens, reportedCostUsd };
}

function schemaIsCompatible(rows: unknown[]): boolean {
  const names = new Set<string>();
  const notNull = new Set<string>();
  for (const row of rows) {
    const name = readField(row, 'name');
    if (typeof name !== 'string') {
      return false;
    }
    names.add(name);
    if (readField(row, 'notnull') === 1) {
      notNull.add(name);
    }
  }
  if (names.size === 0) {
    return false;
  }
  for (const column of OPENCODE_SESSION_SCHEMA_COLUMNS) {
    if (!names.has(column)) {
      return false;
    }
  }
  for (const column of OPENCODE_SESSION_REQUIRED_NOT_NULL_COLUMNS) {
    if (!notNull.has(column)) {
      return false;
    }
  }
  return true;
}

/**
 * One bounded read-only acquisition: open read-only, verify the session table
 * shape, aggregate, close. No retries, no waits, no writes, no raw-record
 * retention. Every failure is a fixed-category diagnostic that never carries
 * paths, identifiers, or record contents.
 */
export function readOpenCodeSessionUsage(options: ReadOpenCodeSessionUsageOptions = {}): OpenCodeSessionUsageResult {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  if (!isValidEpochMs(nowEpochMs)) {
    throw new TypeError('nowEpochMs must be a valid epoch milliseconds value');
  }
  if (options.sinceEpochMs !== undefined && !isValidEpochMs(options.sinceEpochMs)) {
    throw new TypeError('sinceEpochMs must be a valid epoch milliseconds value');
  }

  const constructor = resolveSqliteConstructor(options.sqliteModule);
  if (!constructor) {
    return failure('unsupported-runtime', 'node-sqlite-unavailable', nowEpochMs);
  }

  const databasePath = options.databasePath ?? resolveOpenCodeDatabasePath(options.env);
  if (!fs.existsSync(databasePath)) {
    return failure('unavailable', 'database-not-found', nowEpochMs);
  }

  let database: NodeSqliteDatabaseLike;
  try {
    database = new constructor(databasePath, { readOnly: true });
  } catch {
    return failure('unavailable', 'database-open-failed', nowEpochMs);
  }

  try {
    const schemaRows = database.prepare(`PRAGMA table_info(${OPENCODE_SESSION_TABLE})`).all();
    if (Array.isArray(schemaRows) && schemaRows.length === 0) {
      return failure('unsupported-schema', 'session-table-missing', nowEpochMs);
    }
    if (!Array.isArray(schemaRows) || !schemaIsCompatible(schemaRows)) {
      return failure('unsupported-schema', 'session-schema-incompatible', nowEpochMs);
    }

    const row = database.prepare(OPENCODE_SESSION_AGGREGATE_SQL).get();
    const sessionCount = validCount(readField(row, 'session_count'));
    const parentCount = validCount(readField(row, 'parent_count'));
    const subagentCount = validCount(readField(row, 'subagent_count'));
    const archivedCount = validCount(readField(row, 'archived_count'));
    const withoutModelCount = validCount(readField(row, 'sessions_without_model_count'));
    if (
      sessionCount === undefined || parentCount === undefined || subagentCount === undefined
      || archivedCount === undefined || withoutModelCount === undefined
    ) {
      return failure('unavailable', 'invalid-telemetry-values', nowEpochMs);
    }
    if (sessionCount !== parentCount + subagentCount) {
      return failure('unavailable', 'invalid-telemetry-values', nowEpochMs);
    }

    const totals = sessionCount === 0 ? zeroTotals() : totalsFromRow(row);
    if (!totals) {
      return failure('unavailable', 'invalid-telemetry-values', nowEpochMs);
    }

    let window: OpenCodeSessionUsageWindow | undefined;
    if (options.sinceEpochMs !== undefined) {
      const upperBoundEpochMs = nowEpochMs + FUTURE_CLOCK_SKEW_TOLERANCE_MS;
      const windowRow = database.prepare(OPENCODE_SESSION_WINDOW_SQL).get(options.sinceEpochMs, upperBoundEpochMs);
      const windowSessionCount = validCount(readField(windowRow, 'session_count'));
      const windowTotals = windowSessionCount === 0 ? zeroTotals() : totalsFromRow(windowRow);
      if (windowSessionCount === undefined || !windowTotals) {
        return failure('unavailable', 'invalid-telemetry-values', nowEpochMs);
      }
      window = {
        sinceEpochMs: options.sinceEpochMs,
        basis: 'session-start',
        sessionCount: windowSessionCount,
        totals: windowTotals
      };
    }

    const earliestStart = readField(row, 'earliest_start');
    const newestStart = readField(row, 'newest_start');

    return {
      status: 'ok',
      observedAtEpochMs: nowEpochMs,
      sessionCount,
      parentSessionCount: parentCount,
      subagentSessionCount: subagentCount,
      archivedSessionCount: archivedCount,
      sessionsWithoutModelInfoCount: withoutModelCount,
      totals,
      earliestSessionStartEpochMs: isValidEpochMs(earliestStart) ? earliestStart : undefined,
      newestSessionStartEpochMs: isValidEpochMs(newestStart) ? newestStart : undefined,
      window
    };
  } catch {
    return failure('unavailable', 'database-query-failed', nowEpochMs);
  } finally {
    try {
      database.close();
    } catch {
      // Disposal must never mask an already-safe result; a close failure is not telemetry data.
    }
  }
}
