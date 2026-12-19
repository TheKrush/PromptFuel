import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { cacheMatchesCodexHome, codexHomeFingerprint, resolveCodexAuthPath } from '../codexHome';

// Provider-reported OpenAI usage analytics for the OpenAI Analytics dashboard tab.
//
// Three unofficial, undocumented ChatGPT backend endpoints expose account-level usage
// analytics that are distinct from the local Codex session scan:
//
//   GET /backend-api/wham/usage/plan_limit_history?days=N
//   GET /backend-api/wham/usage/daily-token-usage-breakdown?start_date=…&end_date=…&group_by=day
//   GET /backend-api/wham/analytics/daily-workspace-usage-counts?start_date=…&end_date=…&group_by=day&workspace_user=true
//
// They reuse the existing Codex auth (the resolved Codex home's auth.json:
// $CODEX_HOME/auth.json when set, otherwise ~/.codex/auth.json) with the same
// read-only request pattern as the live quota fetch. Auth material is used in
// memory only for the request itself and never reaches the returned snapshot,
// cache, logs, or dashboard model — only allowlisted analytics fields survive
// into the cache.
//
// Provider payloads are untrusted and unstable: every parser here is bounded and
// defensive, accepts several known field aliases, and returns undefined rather than
// guessing when a response is not recognizable. Field-name semantics are followed
// (a `*_tokens` field is tokens, a `*_bps` field is basis points) and undocumented
// values are never promoted into stronger claims than the provider makes.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Absolute token or count usage by reported client, per day. */
export interface OpenAiAnalyticsClientRow {
  /** Normalized client/surface category (e.g. "cli", "work_web"). */
  client: string;
  /** Readable label for known identifiers; uses Unknown for unrecognized identifiers. */
  label: string;
  /** Absolute tokens when the provider reported a token field. */
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  uncachedInputTokens?: number;
  /** Provider-reported non-token count (messages/turns/events) when no token field exists. */
  count?: number;
}

/** One day of provider-reported usage by client. */
export interface OpenAiAnalyticsDayRow {
  dateKey: string;
  clients: OpenAiAnalyticsClientRow[];
  /** Sum of client totalTokens for the day, when any client reported tokens. */
  totalTokens?: number;
  /** Sum of client counts for the day, when clients reported non-token counts only. */
  count?: number;
  /** Provider-reported credits for the day. Never currency — presented as credits. */
  credits?: number;
}

/**
 * Attribution breakdown: provider-reported percentages per dimension value.
 *
 * Dimensions (surface, model, feature, thread_source, turn_trigger) overlap and must
 * never be summed across dimensions. Values are percentages with an unverified
 * normalization denominator and are never presented as absolute tokens.
 */
export interface OpenAiAnalyticsAttributionEntry {
  /** Original identifier (e.g. "cli", "gpt-5-codex", "subagent"). */
  id: string;
  /** Readable label for known identifiers; uses Unknown for unrecognized identifiers. */
  label: string;
  /** Percentage as reported (basis points already converted; may exceed 100). */
  percent: number;
}

export type OpenAiAnalyticsAttributionDimension =
  | 'surface'
  | 'model'
  | 'feature'
  | 'thread_source'
  | 'turn_trigger';

export interface OpenAiAnalyticsAttributionBreakdown {
  dimension: OpenAiAnalyticsAttributionDimension;
  /** Human-readable dimension label. */
  label: string;
  entries: OpenAiAnalyticsAttributionEntry[];
  /**
   * Whether the provider's normalization denominator for this dimension is known.
   * Always false — the endpoints do not document their denominator, and values must
   * never be summed across dimensions or treated as absolute tokens.
   */
  denominatorVerified: boolean;
}

/** One day of percentage-based attribution by dimension. */
export interface OpenAiAnalyticsAttributionDay {
  dateKey: string;
  breakdowns: OpenAiAnalyticsAttributionBreakdown[];
}

/** Historical allowance window from plan_limit_history. */
export interface OpenAiAnalyticsAllowanceWindow {
  /** Window length in minutes as reported (observed: 300 and 10080). */
  windowMinutes: number;
  /** Readable label: "5h" for 300, "weekly" for 10080, generic otherwise. */
  label: string;
  /** Percent of the allowance used; may exceed 100 when the provider reports overage. */
  usedPercent?: number;
  resetsAtEpochSeconds?: number;
  /** ISO date of the observation when the endpoint reports one. */
  observedDateKey?: string;
  /** Provider-reported credits for the window. Never currency. */
  credits?: number;
}

export interface OpenAiAnalyticsAllowanceHistory {
  windows: OpenAiAnalyticsAllowanceWindow[];
  /** Number of days requested. */
  days: number;
}

export interface OpenAiAnalyticsAccount {
  /** Safe generic account label — never a raw account identifier. */
  label: string;
}

export type OpenAiAnalyticsFreshness = 'live' | 'cached' | 'stale' | 'unavailable';

export type OpenAiAnalyticsEndpointStatus =
  | 'ok'
  | 'empty'
  | 'auth_expired'
  | 'http_error'
  | 'network_error'
  | 'parse_error'
  | 'disabled';

export interface OpenAiAnalyticsEndpointResult {
  status: OpenAiAnalyticsEndpointStatus;
  httpStatus?: number;
  /** Safe diagnostic message — never raw response bodies or auth material. */
  message?: string;
}

export interface OpenAiAnalyticsRange {
  startDate: string;
  endDate: string;
  days: number;
}

/**
 * Complete provider-reported analytics snapshot.
 *
 * Every field is sanitized and allowlisted by construction: no auth material, raw
 * payloads, account identifiers, session identifiers, or local paths are present.
 */
export interface OpenAiAnalyticsSnapshot {
  fetchedAtEpochMs: number;
  range?: OpenAiAnalyticsRange;
  account?: OpenAiAnalyticsAccount;
  /**
   * Historical 5h/weekly allowance periods from plan_limit_history. These are history,
   * not the current allowance: the newest period is not necessarily the active window,
   * so current consumption is sourced from PromptFuel's live quota status instead.
   */
  allowanceHistory?: OpenAiAnalyticsAllowanceHistory;
  /** Absolute usage by client per day when daily-token-usage-breakdown reports any (secondary source; never summed with workspaceDaily). */
  dailyByClient?: OpenAiAnalyticsDayRow[];
  /** Absolute usage by client per day from daily-workspace-usage-counts — the authoritative source for absolute token metrics (never summed with dailyByClient). */
  workspaceDaily?: OpenAiAnalyticsDayRow[];
  /** Percentage-based attribution by dimension per day. Never absolute tokens. */
  dailyAttribution?: OpenAiAnalyticsAttributionDay[];
  /** Body-level attribution when the response reports one range-wide breakdown without days. */
  rangeAttribution?: OpenAiAnalyticsAttributionBreakdown[];
  endpoints: {
    planLimitHistory: OpenAiAnalyticsEndpointResult;
    dailyTokenUsage: OpenAiAnalyticsEndpointResult;
    workspaceUsage: OpenAiAnalyticsEndpointResult;
  };
  /** Overall freshness of the snapshot. */
  freshness: OpenAiAnalyticsFreshness;
  /** Provider-reported accounting completeness when present. */
  accountingComplete?: boolean;
  /** Provider-flagged approximate values when present. */
  approximate?: boolean;
  /** Provider-reported coverage flag when present. */
  coverage?: boolean;
}

// ---------------------------------------------------------------------------
// Known identifier labels
// ---------------------------------------------------------------------------

const SURFACE_LABELS: Record<string, string> = {
  CODEX_IDE_VSCODE: 'VS Code',
  cli: 'Codex CLI',
  codex_cli: 'Codex CLI',
  vscode: 'VS Code',
  web: 'ChatGPT Web',
  chatgpt_web: 'ChatGPT Web',
  work_web: 'ChatGPT Work Web',
  mobile: 'ChatGPT Mobile',
  chatgpt_mobile: 'ChatGPT Mobile',
  work_mobile: 'ChatGPT Work Mobile',
  slack: 'Slack',
  linear: 'Linear',
  jetbrains: 'JetBrains',
  sdk: 'SDK',
  exec: 'Exec',
  github: 'GitHub',
  desktop_app: 'Desktop App',
  work_desktop: 'Work Desktop',
  github_code_review: 'GitHub Code Review',
  codex_security_cloud: 'Codex Security Cloud',
  agent_identity: 'Agent Identity',
  unknown: 'Unknown'
};

const MODEL_LABELS: Record<string, string> = {
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.2-astra': 'GPT-6.2 Astra',
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6-2-chat-thinking': 'GPT-6.2 Chat Thinking',
  'gpt-6-2-thinking': 'GPT-6.2 Thinking',
  'gpt-5-codex': 'GPT-5 Codex',
  'gpt-5': 'GPT-5'
};

const FEATURE_LABELS: Record<string, string> = { code_review: 'code_review', unknown: 'Unknown' };

const THREAD_SOURCE_LABELS: Record<string, string> = {
  direct: 'Direct',
  thread_title: 'Thread title',
  user: 'Direct',
  subagent: 'Subagent',
  unknown: 'Unknown'
};

const TURN_TRIGGER_LABELS: Record<string, string> = {
  user: 'User message',
  composer: 'Composer',
  thread_title: 'Thread title',
  agent: 'Agent turn',
  auto: 'Automatic',
  unknown: 'Unknown'
};

const DIMENSION_LABELS: Record<OpenAiAnalyticsAttributionDimension, string> = {
  surface: 'Surface',
  model: 'Model',
  feature: 'Feature',
  thread_source: 'Thread source',
  turn_trigger: 'Turn trigger'
};

/** Own-property lookup so ids like `constructor` or `__proto__` never resolve to inherited members. */
function knownLabel(table: Record<string, string>, id: string): string {
  return Object.prototype.hasOwnProperty.call(table, id) ? table[id] : 'Unknown';
}

function normalizedId(dimension: OpenAiAnalyticsAttributionDimension, id: string): string {
  const table = dimension === 'surface' ? SURFACE_LABELS : dimension === 'model' ? MODEL_LABELS : dimension === 'thread_source' ? THREAD_SOURCE_LABELS : dimension === 'turn_trigger' ? TURN_TRIGGER_LABELS : FEATURE_LABELS;
  return Object.prototype.hasOwnProperty.call(table, id) ? id : 'unknown';
}

function aggregateEntries(dimension: OpenAiAnalyticsAttributionDimension, entries: OpenAiAnalyticsAttributionEntry[]): OpenAiAnalyticsAttributionEntry[] {
  const sums = new Map<string, number>();
  for (const entry of entries) {
    const id = normalizedId(dimension, entry.id);
    sums.set(id, (sums.get(id) ?? 0) + entry.percent);
  }
  return [...sums].map(([id, percent]) => ({ id, label: attributionLabel(dimension, id), percent }));
}

/** Map a known surface identifier to a readable label; unknown identifiers use a safe label. */
export function surfaceLabel(id: string): string {
  return knownLabel(SURFACE_LABELS, id);
}

/** Map a known model identifier to a readable label; unknown models use a safe label. */
export function modelLabel(id: string): string {
  return knownLabel(MODEL_LABELS, id);
}

/** Map a known thread_source identifier to a readable label. */
export function threadSourceLabel(id: string): string {
  return knownLabel(THREAD_SOURCE_LABELS, id);
}

/** Map a known turn_trigger identifier to a readable label. */
export function turnTriggerLabel(id: string): string {
  return knownLabel(TURN_TRIGGER_LABELS, id);
}

/** Resolve a readable label for an attribution dimension value. */
export function attributionLabel(dimension: OpenAiAnalyticsAttributionDimension, id: string): string {
  switch (dimension) {
    case 'surface': return surfaceLabel(id);
    case 'model': return modelLabel(id);
    case 'feature': return knownLabel(FEATURE_LABELS, id);
    case 'thread_source': return threadSourceLabel(id);
    case 'turn_trigger': return turnTriggerLabel(id);
    default: return 'Unknown';
  }
}

/** Human-readable label for an allowance window length in minutes. */
export function allowanceWindowLabel(windowMinutes: number): string {
  if (windowMinutes === 300) { return '5h'; }
  if (windowMinutes === 10080) { return 'weekly'; }
  if (windowMinutes % 1440 === 0) { return `${windowMinutes / 1440}d`; }
  if (windowMinutes % 60 === 0) { return `${windowMinutes / 60}h`; }
  return `${windowMinutes}m`;
}

// ---------------------------------------------------------------------------
// Defensive parsing helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') { return value; }
  return undefined;
}

function asArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) { return value; }
  return undefined;
}

/** Parse a YYYY-MM-DD date key; returns undefined for anything else. */
function parseDateKey(value: unknown): string | undefined {
  const str = asString(value);
  if (!str) { return undefined; }
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : undefined;
}

/** Extract the YYYY-MM-DD date part from an ISO timestamp (or exact date string). */
function isoDateKey(value: unknown): string | undefined {
  const str = asString(value);
  if (!str) { return undefined; }
  const match = /^(\d{4}-\d{2}-\d{2})(?:T| |$)/.exec(str);
  return match ? match[1] : undefined;
}

// Keys whose numeric value is already on a 0–100 percentage-point scale.
const PERCENT_POINT_KEYS = new Set([
  'used_percent', 'usedPercentage', 'percent', 'percentage', 'usage_percent', 'pct', 'used_pct'
]);

/**
 * Parse a provider-reported percentage from a named field.
 *
 * - `*_bps` / `basis_points` fields are basis points: value ÷ 100 = percentage points.
 * - `utilization` / `ratio` style fields are 0–1 fractions: value × 100.
 * - Percentage-point keys are used as reported.
 *
 * Values are never clamped above 100 — the provider can report overage — and
 * negatives are rejected. Returns undefined when the value is not numeric.
 */
export function parseReportedPercent(key: string, value: unknown): number | undefined {
  const num = asNumber(value);
  if (num === undefined) { return undefined; }
  let percent = num;
  if (/bps|basis/i.test(key)) {
    percent = num / 100;
  } else if (!PERCENT_POINT_KEYS.has(key) && num >= 0 && num <= 1) {
    percent = num * 100;
  }
  if (!Number.isFinite(percent) || percent < 0) { return undefined; }
  return percent;
}

/** Parse the first present percent-style field from a record. */
function firstReportedPercent(
  record: Record<string, unknown>,
  keys: string[],
  options: { allowOverage?: boolean } = {}
): number | undefined {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) { continue; }
    const percent = parseReportedPercent(key, record[key]);
    if (percent === undefined) { continue; }
    if (!options.allowOverage && percent > 100) { continue; }
    return percent;
  }
  return undefined;
}

/** Parse a reset timestamp from epoch seconds, milliseconds, or ISO string. */
function parseResetEpochSeconds(value: unknown): number | undefined {
  const numeric = asNumber(value);
  if (numeric !== undefined) {
    if (numeric > 1_000_000_000_000) { return Math.floor(numeric / 1000); }
    if (numeric > 1_000_000_000) { return Math.floor(numeric); }
  }
  const str = asString(value);
  if (str) {
    const parsed = Date.parse(str);
    if (!Number.isNaN(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }
  return undefined;
}

function parsePositiveCount(value: unknown): number | undefined {
  const num = asNumber(value);
  if (num === undefined || !Number.isFinite(num) || num < 0) { return undefined; }
  return num;
}

// ---------------------------------------------------------------------------
// Parsers (defensive, fixture-driven)
// ---------------------------------------------------------------------------

const ALLOWANCE_PERCENT_KEYS = [
  'used_percent', 'usedPercentage', 'utilization', 'usage_percent', 'percent',
  'used_bps', 'usedBps', 'used_basis_points', 'usedBasisPoints',
  'basis_points', 'basisPoints', 'bps', 'used'
];

const WINDOW_MINUTE_KEYS = ['window_minutes', 'windowMinutes', 'window_length_minutes', 'duration_minutes'];
const WINDOW_SECOND_KEYS = ['window_seconds', 'windowSeconds', 'duration_seconds', 'durationSeconds'];
const RESET_KEYS = ['resets_at', 'reset_at', 'resetsAt', 'resetsAtEpochSeconds', 'reset_at_epoch_seconds', 'expires_at', 'ends_at', 'endsAt'];

/**
 * Parse plan_limit_history response.
 *
 * Accepts an array of window entries (window length in minutes, utilization, reset
 * timestamps) or a record with named primary/secondary windows. The live payload
 * carries its entries under `periods` with `used_basis_points` utilization and an
 * `ends_at` reset timestamp, newest period first. Window lengths observed so far:
 * 300 (5h) and 10080 (weekly) minutes.
 */
export function parsePlanLimitHistory(body: unknown, daysFallback = 7): OpenAiAnalyticsAllowanceHistory | undefined {
  const record = asRecord(body);
  if (!record) { return undefined; }

  const rawEntries =
    asArray(record.periods) ??
    asArray(record.history) ??
    asArray(record.entries) ??
    asArray(record.data) ??
    asArray(record.windows) ??
    asArray(record.days);

  const candidateEntries: unknown[] = rawEntries ? [...rawEntries] : [];

  // Named-window fallback: { five_hour: {...}, seven_day: {...} } style payloads.
  if (candidateEntries.length === 0) {
    const named: Array<[string, unknown]> = [
      ['five_hour', record.five_hour ?? record.fiveHour],
      ['seven_day', record.seven_day ?? record.sevenDay],
      ['primary_window', record.primary_window ?? record.primaryWindow],
      ['secondary_window', record.secondary_window ?? record.secondaryWindow]
    ];
    for (const [name, value] of named) {
      if (value !== undefined) {
        candidateEntries.push({ window_name: name, ...asRecord(value) });
      }
    }
  }

  if (candidateEntries.length === 0) { return undefined; }

  const windows: OpenAiAnalyticsAllowanceWindow[] = [];
  for (const raw of candidateEntries) {
    const entry = asRecord(raw);
    if (!entry) { continue; }

    const windowMinutes = parseWindowMinutes(entry);
    if (windowMinutes === undefined || windowMinutes <= 0) { continue; }

    const usedPercent = firstReportedPercent(entry, ALLOWANCE_PERCENT_KEYS, { allowOverage: true });
    const resetsAtEpochSeconds = parseResetEpochSeconds(firstDefined(entry, RESET_KEYS));
    const observedDateKey = parseDateKey(firstDefined(entry, ['date', 'date_key', 'observed_date', 'day']))
      ?? isoDateKey(firstDefined(entry, ['starts_at', 'startsAt']));
    const credits = parsePositiveCount(entry.credits ?? entry.credits_remaining);

    if (usedPercent === undefined && resetsAtEpochSeconds === undefined) { continue; }

    windows.push({
      windowMinutes,
      label: allowanceWindowLabel(windowMinutes),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(resetsAtEpochSeconds !== undefined ? { resetsAtEpochSeconds } : {}),
      ...(observedDateKey ? { observedDateKey } : {}),
      ...(credits !== undefined ? { credits } : {})
    });
  }

  if (windows.length === 0) { return undefined; }

  const days = asNumber(record.days ?? record.days_requested ?? record.daysRequested) ?? daysFallback;
  return { windows, days: Number.isFinite(days) && days > 0 ? Math.floor(days) : daysFallback };
}

function parseWindowMinutes(entry: Record<string, unknown>): number | undefined {
  const minutes = asNumber(firstDefined(entry, WINDOW_MINUTE_KEYS));
  if (minutes !== undefined) { return minutes; }
  const seconds = asNumber(firstDefined(entry, WINDOW_SECOND_KEYS));
  if (seconds !== undefined) { return seconds / 60; }
  const name = asString(entry.window_name);
  if (name === 'five_hour' || name === 'primary_window') { return 300; }
  if (name === 'seven_day' || name === 'secondary_window') { return 10080; }
  return undefined;
}

function firstDefined(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      return record[key];
    }
  }
  return undefined;
}

const CLIENT_TOKEN_KEYS = ['total_tokens', 'totalTokens', 'text_total_tokens', 'tokens', 'token_count', 'tokenCount'];
const CLIENT_INPUT_KEYS = ['input_tokens', 'inputTokens', 'text_input_tokens', 'prompt_tokens', 'promptTokens'];
const CLIENT_OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'text_output_tokens', 'completion_tokens', 'completionTokens'];
const CLIENT_CACHED_KEYS = ['cached_input_tokens', 'cachedInputTokens', 'cached_text_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cachedTokens'];
const CLIENT_UNCACHED_KEYS = ['uncached_input_tokens', 'uncachedInputTokens', 'uncached_text_input_tokens', 'uncached_tokens', 'uncachedTokens'];
const CLIENT_COUNT_KEYS = ['count', 'counts', 'messages', 'events', 'turns', 'requests'];
const DAY_CLIENT_ARRAY_KEYS = ['clients', 'by_client', 'client_usage', 'surfaces', 'clients_usage', 'usage_by_client'];
const DAY_ROW_KEYS = ['days', 'data', 'rows', 'breakdown', 'daily'];



function parseClientRow(raw: unknown): OpenAiAnalyticsClientRow | undefined {
  const client = asRecord(raw);
  if (!client) { return undefined; }

  const clientId = asString(client.client ?? client.client_id ?? client.surface ?? client.name ?? client.id ?? client.key);
  // Only known surface categories survive; all other identifiers are aggregated.
  const safeClientId = clientId === 'all' ? 'all' : normalizedId('surface', clientId ?? 'unknown');

  const totalTokens = parsePositiveCount(firstDefined(client, CLIENT_TOKEN_KEYS));
  const declaredInputTokens = parsePositiveCount(firstDefined(client, CLIENT_INPUT_KEYS));
  const outputTokens = parsePositiveCount(firstDefined(client, CLIENT_OUTPUT_KEYS));
  const cachedInputTokens = parsePositiveCount(firstDefined(client, CLIENT_CACHED_KEYS));
  const uncachedInputTokens = parsePositiveCount(firstDefined(client, CLIENT_UNCACHED_KEYS));
  // When the provider splits input into cached/uncached without reporting an
  // input total, input = the sum of those two reported categories (the provider's
  // own identity: uncached + cached + output = total).
  const inputTokens = declaredInputTokens
    ?? (uncachedInputTokens !== undefined && cachedInputTokens !== undefined
      ? uncachedInputTokens + cachedInputTokens
      : undefined);
  const hasTokenField = [totalTokens, inputTokens, outputTokens, cachedInputTokens, uncachedInputTokens]
    .some(value => value !== undefined);
  const count = hasTokenField ? undefined : parsePositiveCount(firstDefined(client, CLIENT_COUNT_KEYS));

  if (totalTokens === undefined && inputTokens === undefined && outputTokens === undefined && count === undefined) {
    return undefined;
  }

  return {
    client: safeClientId,
    label: safeClientId === 'all' ? 'All clients' : surfaceLabel(safeClientId),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(count !== undefined ? { count } : {})
  };
}

function parseDayRow(raw: unknown): OpenAiAnalyticsDayRow | undefined {
  const row = asRecord(raw);
  if (!row) { return undefined; }

  const dateKey = parseDateKey(firstDefined(row, ['date', 'date_key', 'day', 'bucket', 'timestamp']));
  if (!dateKey) { return undefined; }

  const totals = asRecord(row.totals);

  const clients: OpenAiAnalyticsClientRow[] = [];
  for (const arrayKey of DAY_CLIENT_ARRAY_KEYS) {
    const entries = asArray(row[arrayKey]);
    if (!entries) { continue; }
    for (const rawClient of entries) {
      const parsed = parseClientRow(rawClient);
      if (parsed) { clients.push(parsed); }
    }
    if (clients.length > 0) { break; }
  }

  // Flat day row with token/count fields but no client breakdown: keep the totals
  // as a single "all" row so range totals stay available. Nested day totals
  // (the live workspace payload) are accepted the same way.
  if (clients.length === 0) {
    const flat = parseClientRow({ client: 'all', ...row }) ?? (totals ? parseClientRow({ client: 'all', ...totals }) : undefined);
    if (flat) {
      flat.label = 'All clients';
      clients.push(flat);
    }
  }

  if (clients.length === 0) { return undefined; }

  const merged = new Map<string, OpenAiAnalyticsClientRow>();
  for (const client of clients) {
    const current = merged.get(client.client);
    if (!current) { merged.set(client.client, { ...client }); continue; }
    for (const key of ['totalTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'count'] as const) {
      if (client[key] !== undefined) { current[key] = (current[key] ?? 0) + client[key]!; }
    }
  }
  clients.splice(0, clients.length, ...merged.values());

  // Prefer the provider's own day total over summing client rows; the sum is the
  // fallback when the payload reports no day-level total.
  const reportedTotal = parsePositiveCount(totals?.text_total_tokens);
  const summedTotal = clients.reduce<number | undefined>((sum, c) => {
    if (c.totalTokens === undefined) { return sum; }
    return (sum ?? 0) + c.totalTokens;
  }, undefined);
  const totalTokens = reportedTotal ?? summedTotal;
  const count = totalTokens === undefined
    ? clients.reduce<number | undefined>((sum, c) => {
      if (c.count === undefined) { return sum; }
      return (sum ?? 0) + c.count;
    }, undefined)
    : undefined;
  const credits = parsePositiveCount(row.credits ?? row.credits_used ?? totals?.credits);

  return {
    dateKey,
    clients,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(credits !== undefined ? { credits } : {})
  };
}

/**
 * Parse daily usage rows (absolute tokens or reported counts by client, per day)
 * from daily-token-usage-breakdown or daily-workspace-usage-counts responses.
 */
export function parseDailyUsageRows(body: unknown): OpenAiAnalyticsDayRow[] | undefined {
  const record = asRecord(body);
  if (!record) { return undefined; }

  let rawRows: unknown[] | undefined;
  for (const key of DAY_ROW_KEYS) {
    const rows = asArray(record[key]);
    if (rows) { rawRows = rows; break; }
  }
  // Single-object body: { days: {…} } style map keyed by date.
  if (!rawRows) {
    const mapSource = asRecord(record.days ?? record.data ?? record.breakdown);
    if (mapSource) {
      rawRows = Object.entries(mapSource).map(([dateKey, value]) => {
        const inner = asRecord(value);
        return inner ? { date: dateKey, ...inner } : undefined;
      }).filter(Boolean);
    }
  }
  if (!rawRows || rawRows.length === 0) { return undefined; }

  const dayRows: OpenAiAnalyticsDayRow[] = [];
  for (const raw of rawRows) {
    const parsed = parseDayRow(raw);
    if (parsed) { dayRows.push(parsed); }
  }
  return dayRows.length > 0 ? dayRows : undefined;
}

const ATTRIBUTION_ARRAY_KEYS: Record<OpenAiAnalyticsAttributionDimension, string[]> = {
  surface: ['surfaces', 'by_surface', 'surface_breakdown', 'surface_usage'],
  model: ['models', 'by_model', 'model_breakdown', 'model_usage'],
  feature: ['features', 'by_feature', 'feature_breakdown', 'feature_usage'],
  thread_source: ['thread_sources', 'by_thread_source', 'thread_source_breakdown', 'thread_source_usage'],
  turn_trigger: ['turn_triggers', 'by_turn_trigger', 'turn_trigger_breakdown', 'turn_trigger_usage']
};

const ATTRIBUTION_SCALAR_KEYS: Record<OpenAiAnalyticsAttributionDimension, string[]> = {
  surface: ['surface'],
  model: ['model'],
  feature: ['feature'],
  thread_source: ['thread_source'],
  turn_trigger: ['turn_trigger']
};

const ATTRIBUTION_ENTRY_VALUE_KEYS = ['percent', 'percentage', 'share', 'value', 'ratio', 'utilization', 'percent_bps', 'percentBps', 'bps'];

function parseAttributionEntries(
  dimension: OpenAiAnalyticsAttributionDimension,
  source: unknown
): OpenAiAnalyticsAttributionEntry[] {
  const entries: OpenAiAnalyticsAttributionEntry[] = [];

  const arr = asArray(source);
  if (arr) {
    for (const rawEntry of arr) {
      const entry = asRecord(rawEntry);
      if (!entry) { continue; }
      const id = asString(entry.id ?? entry.name ?? entry.key ?? entry.value ?? entry.client ?? entry.model ?? entry.feature ?? entry.surface);
      if (!id) { continue; }
      let percent: number | undefined;
      for (const valueKey of ATTRIBUTION_ENTRY_VALUE_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(entry, valueKey)) { continue; }
        percent = parseReportedPercent(valueKey, entry[valueKey]);
        if (percent !== undefined) { break; }
      }
      if (percent !== undefined) {
        entries.push({ id, label: attributionLabel(dimension, id), percent });
      }
    }
    return aggregateEntries(dimension, entries);
  }

  const obj = asRecord(source);
  if (obj) {
    for (const [id, value] of Object.entries(obj)) {
      if (value === null || typeof value === 'object') { continue; }
      const percent = parseReportedPercent('value', value);
      if (percent !== undefined) {
        entries.push({ id, label: attributionLabel(dimension, id), percent });
      }
    }
  }
  return aggregateEntries(dimension, entries);
}

function parseBreakdownsFromRecord(record: Record<string, unknown>): OpenAiAnalyticsAttributionBreakdown[] {
  const breakdowns: OpenAiAnalyticsAttributionBreakdown[] = [];

  for (const dimension of Object.keys(ATTRIBUTION_ARRAY_KEYS) as OpenAiAnalyticsAttributionDimension[]) {
    let entries: OpenAiAnalyticsAttributionEntry[] = [];

    for (const key of ATTRIBUTION_ARRAY_KEYS[dimension]) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) { continue; }
      entries = parseAttributionEntries(dimension, record[key]);
      if (entries.length > 0) { break; }
    }

    // Scalar form: { surface: "cli", surface_percent: 42 } on the row itself.
    if (entries.length === 0) {
      for (const key of ATTRIBUTION_SCALAR_KEYS[dimension]) {
        const id = asString(record[key]);
        if (!id) { continue; }
        const percent = firstReportedPercent(record, [
          `${key}_percent`, `${key}_percentage`, `${key}_share`, `${key}_value`, `${key}_bps`
        ]);
        if (percent !== undefined) {
          entries = aggregateEntries(dimension, [{ id, label: attributionLabel(dimension, id), percent }]);
        }
        break;
      }
    }

    if (entries.length > 0) {
      breakdowns.push({
        dimension,
        label: DIMENSION_LABELS[dimension],
        entries,
        denominatorVerified: false
      });
    }
  }

  return breakdowns;
}

/**
 * Parse percentage-based attribution (surface/model/feature/thread_source/turn_trigger)
 * from daily responses. Values are relative percentages with an unverified
 * normalization denominator; dimensions overlap and are never summed.
 */
export function parseDailyAttribution(body: unknown): OpenAiAnalyticsAttributionDay[] | undefined {
  const record = asRecord(body);
  if (!record) { return undefined; }

  let rawRows: unknown[] | undefined;
  for (const key of DAY_ROW_KEYS) {
    const rows = asArray(record[key]);
    if (rows) { rawRows = rows; break; }
  }
  if (!rawRows || rawRows.length === 0) { return undefined; }

  const days: OpenAiAnalyticsAttributionDay[] = [];
  for (const raw of rawRows) {
    const row = asRecord(raw);
    if (!row) { continue; }
    const dateKey = parseDateKey(firstDefined(row, ['date', 'date_key', 'day', 'bucket', 'timestamp']));
    if (!dateKey) { continue; }

    const breakdowns = parseWideAttributionDay(row, record.units) ?? parseBreakdownsFromRecord(row);
    if (breakdowns.length > 0) {
      days.push({ dateKey, breakdowns });
    }
  }
  return days.length > 0 ? days : undefined;
}

const WIDE_ATTRIBUTION_DIMENSIONS: OpenAiAnalyticsAttributionDimension[] = [
  'surface', 'model', 'feature', 'thread_source', 'turn_trigger'
];

/**
 * Parse the live daily-token-usage-breakdown attribution shape: each day carries
 * an `attribution` array of joint rows where every row holds one value per
 * dimension plus a `value`, and the body declares `units`. Values are percentage
 * points exactly as reported (a `value` of 0.012 means 0.012%, never 1.2% — the
 * payload is not a 0–1 fraction), so they are read directly rather than through
 * the generic fraction heuristic. Each dimension is marginalized independently
 * (rows are combinations, so values sum within a dimension, never across them)
 * and the denominator stays unverified. Returns undefined when the payload does
 * not declare percent units — percent semantics are never guessed.
 */
function parseWideAttributionDay(
  row: Record<string, unknown>,
  units: unknown
): OpenAiAnalyticsAttributionBreakdown[] | undefined {
  if (asString(units) !== 'percent') { return undefined; }

  const breakdowns: OpenAiAnalyticsAttributionBreakdown[] = [];
  const rawRows = asArray(row.attribution);
  if (rawRows && rawRows.length > 0) {
    for (const dimension of WIDE_ATTRIBUTION_DIMENSIONS) {
      const sums = new Map<string, number>();
      for (const raw of rawRows) {
        const entry = asRecord(raw);
        if (!entry) { continue; }
        const id = asString(entry[dimension]);
        const value = asNumber(entry.value);
        if (!id || value === undefined || value <= 0) { continue; }
        const safeId = normalizedId(dimension, id);
        sums.set(safeId, (sums.get(safeId) ?? 0) + value);
      }
      if (sums.size > 0) {
        breakdowns.push({
          dimension,
          label: DIMENSION_LABELS[dimension],
          entries: [...sums].map(([id, percent]) => ({ id, label: attributionLabel(dimension, id), percent })),
          denominatorVerified: false
        });
      }
    }
  }

  // The payload also carries a pre-aggregated surface map; use it for the
  // surface dimension when the attribution rows did not provide one.
  if (!breakdowns.some(breakdown => breakdown.dimension === 'surface')) {
    const map = asRecord(row.product_surface_usage_values);
    if (map) {
      const entries: OpenAiAnalyticsAttributionEntry[] = [];
      for (const [id, raw] of Object.entries(map)) {
        const value = asNumber(raw);
        if (value !== undefined && value > 0) {
          entries.push({ id, label: surfaceLabel(id), percent: value });
        }
      }
      if (entries.length > 0) {
        breakdowns.push({
          dimension: 'surface',
          label: DIMENSION_LABELS.surface,
          entries: aggregateEntries('surface', entries),
          denominatorVerified: false
        });
      }
    }
  }

  return breakdowns.length > 0 ? breakdowns : undefined;
}

/** Parse a body-level (range-wide) attribution breakdown when days carry none. */
export function parseRangeAttribution(body: unknown): OpenAiAnalyticsAttributionBreakdown[] | undefined {
  const record = asRecord(body);
  if (!record) { return undefined; }
  const source = asRecord(record.attribution) ?? asRecord(record.breakdowns) ?? asRecord(record.splits);
  if (!source) { return undefined; }
  const breakdowns = parseBreakdownsFromRecord(source);
  return breakdowns.length > 0 ? breakdowns : undefined;
}

function parseBooleanFlag(body: Record<string, unknown> | undefined, keys: string[]): boolean | undefined {
  if (!body) { return undefined; }
  for (const key of keys) {
    const direct = asBoolean(body[key]);
    if (direct !== undefined) { return direct; }
    const nested = asRecord(body[key]);
    if (nested) {
      const value = asBoolean(nested.complete ?? nested.accounting_complete ?? nested.accountingComplete ?? nested.available);
      if (value !== undefined) { return value; }
    }
  }
  return undefined;
}

/**
 * True when the body carries one of the known row-container keys as an empty
 * array: the provider recognized the request and answered "no rows". A body
 * whose containers are missing or hold unrecognized content is not empty — it
 * is a parse failure, and must never be labeled as a successful empty read.
 */
function recognizedEmptyArray(body: unknown, keys: string[]): boolean {
  const record = asRecord(body);
  if (!record) { return false; }
  for (const key of keys) {
    const arr = asArray(record[key]);
    if (arr !== undefined) { return arr.length === 0; }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Auth + fetch (reuses the Codex auth pattern)
// ---------------------------------------------------------------------------

const ANALYTICS_BASE = 'https://chatgpt.com/backend-api/wham';
const SOCKET_TIMEOUT_MS = 5000;
const HARD_DEADLINE_MS = 10000;
const MAX_RESPONSE_BYTES = 256 * 1024;

interface HttpJsonResult {
  ok: boolean;
  statusCode?: number;
  body?: unknown;
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function requestJson(endpoint: string, headers: Record<string, string>): Promise<HttpJsonResult> {
  const https = await import('node:https');
  return new Promise(resolve => {
    let settled = false;
    let hardDeadline: NodeJS.Timeout | undefined;
    const finish = (result: HttpJsonResult) => {
      if (settled) { return; }
      settled = true;
      if (hardDeadline) {
        clearTimeout(hardDeadline);
        hardDeadline = undefined;
      }
      resolve(result);
    };

    const req = https.request(endpoint, { method: 'GET', headers, timeout: SOCKET_TIMEOUT_MS }, res => {
      const chunks: Buffer[] = [];
      let bytes = 0;

      res.on('data', chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('response too large'));
          return;
        }
        chunks.push(buffer);
      });

      res.on('end', () => {
        const statusCode = res.statusCode;
        if (!statusCode || statusCode < 200 || statusCode >= 300) {
          finish({ ok: false, statusCode });
          return;
        }
        try {
          finish({
            ok: true,
            statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
          });
        } catch {
          finish({ ok: false, statusCode });
        }
      });
    });

    hardDeadline = setTimeout(() => {
      if (!settled) {
        req.destroy(new Error('hard deadline exceeded'));
      }
    }, HARD_DEADLINE_MS);

    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', () => finish({ ok: false }));
    req.on('close', () => {
      if (hardDeadline) {
        clearTimeout(hardDeadline);
        hardDeadline = undefined;
      }
    });
    req.end();
  });
}

function buildAuthHeaders(tokens: Record<string, unknown>): Record<string, string> {
  const token = asString(tokens.access_token);
  const accountId = asString(tokens.account_id);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    Origin: 'https://chatgpt.com',
    Referer: 'https://chatgpt.com/',
    'User-Agent': 'codex-cli'
  };
  if (accountId) {
    headers['ChatGPT-Account-Id'] = accountId;
  }
  return headers;
}

function endpointStatusFromHttp(statusCode: number | undefined): OpenAiAnalyticsEndpointStatus {
  if (statusCode === undefined) { return 'network_error'; }
  if (statusCode === 401 || statusCode === 403) { return 'auth_expired'; }
  if (statusCode >= 400) { return 'http_error'; }
  return 'ok';
}

function failureResult(status: OpenAiAnalyticsEndpointStatus, message: string, httpStatus?: number): OpenAiAnalyticsEndpointResult {
  return { status, ...(httpStatus !== undefined ? { httpStatus } : {}), message };
}

// ---------------------------------------------------------------------------
// Fetch orchestration
// ---------------------------------------------------------------------------

export interface FetchOpenAiAnalyticsOptions {
  /** Override auth path (for tests). Defaults to the resolved Codex home's auth.json ($CODEX_HOME or ~/.codex). */
  authPath?: string;
  /** Range length in days; drives both daily endpoints and plan_limit_history. Defaults to 7. */
  days?: number;
  /** Explicit YYYY-MM-DD range start; overrides the days-derived start. */
  startDate?: string;
  /** Explicit YYYY-MM-DD range end; overrides the days-derived end. */
  endDate?: string;
  /** Test seam: replaces the HTTPS JSON request so tests never touch the network. */
  requestImpl?: (endpoint: string, headers: Record<string, string>) => Promise<{ ok: boolean; statusCode?: number; body?: unknown }>;
}

/** Format a local date as YYYY-MM-DD. */
export function formatDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function normalizeDays(value: unknown): number {
  const num = asNumber(value);
  if (num === undefined || !Number.isFinite(num) || num < 1) { return 7; }
  return Math.min(365, Math.floor(num));
}

/**
 * Fetch all three analytics endpoints using the existing Codex auth.
 *
 * Read-only GETs. Auth material is used in memory only and never stored, logged, or
 * written into the returned snapshot. Each endpoint degrades independently to a
 * status entry — one failing endpoint never discards another endpoint's data and
 * nothing here throws to the caller.
 */
export async function fetchOpenAiAnalytics(options: FetchOpenAiAnalyticsOptions = {}): Promise<OpenAiAnalyticsSnapshot> {
  const authPath = options.authPath ?? resolveCodexAuthPath();
  const now = Date.now();
  const days = normalizeDays(options.days);

  const defaultEnd = formatDateKey(new Date(now));
  const defaultStart = formatDateKey(new Date(now - (days - 1) * 86_400_000));
  // Explicit range overrides are interpolated into query strings; accept dates only.
  const endDate = parseDateKey(options.endDate) ?? defaultEnd;
  const startDate = parseDateKey(options.startDate) ?? defaultStart;

  const snapshot: OpenAiAnalyticsSnapshot = {
    fetchedAtEpochMs: now,
    range: { startDate, endDate, days },
    endpoints: {
      planLimitHistory: { status: 'disabled', message: 'Not fetched.' },
      dailyTokenUsage: { status: 'disabled', message: 'Not fetched.' },
      workspaceUsage: { status: 'disabled', message: 'Not fetched.' }
    },
    freshness: 'unavailable'
  };

  const auth = await readJsonObject(authPath);
  const tokens = asRecord(auth?.tokens);
  const token = tokens ? asString(tokens.access_token) : undefined;

  if (!token || !tokens) {
    const result = failureResult('auth_expired', 'Codex ChatGPT OAuth credentials were not found.');
    snapshot.endpoints.planLimitHistory = result;
    snapshot.endpoints.dailyTokenUsage = result;
    snapshot.endpoints.workspaceUsage = result;
    return snapshot;
  }

  const headers = buildAuthHeaders(tokens);
  const request = options.requestImpl ?? requestJson;
  // Generic label only — the raw account identifier never leaves this function.
  if (asString(tokens.account_id)) {
    snapshot.account = { label: 'ChatGPT account' };
  }

  // 1. plan_limit_history — historical 5h/weekly allowance periods (never the live allowance).
  const planLimitUrl = `${ANALYTICS_BASE}/usage/plan_limit_history?days=${days}`;
  const planLimitRes = await request(planLimitUrl, headers);
  if (planLimitRes.ok) {
    const history = parsePlanLimitHistory(planLimitRes.body, days);
    if (history) {
      snapshot.allowanceHistory = history;
      snapshot.endpoints.planLimitHistory = { status: 'ok', httpStatus: planLimitRes.statusCode };
    } else if (recognizedEmptyArray(planLimitRes.body, ['periods', 'history', 'entries', 'windows', 'days'])) {
      snapshot.endpoints.planLimitHistory = failureResult(
        'empty',
        'No allowance windows were reported for this range.',
        planLimitRes.statusCode
      );
    } else {
      snapshot.endpoints.planLimitHistory = failureResult(
        'parse_error',
        'plan_limit_history response did not include recognizable window entries.',
        planLimitRes.statusCode
      );
    }
  } else {
    snapshot.endpoints.planLimitHistory = failureResult(
      endpointStatusFromHttp(planLimitRes.statusCode),
      planLimitRes.statusCode ? `HTTP ${planLimitRes.statusCode}` : 'Network request failed.',
      planLimitRes.statusCode
    );
  }

  // 2. daily-token-usage-breakdown — relative attribution percentages (and any
  // absolute rows the provider may report). Absolute token metrics never source
  // from here; the workspace endpoint below is authoritative for those.
  const dailyTokenUrl = `${ANALYTICS_BASE}/usage/daily-token-usage-breakdown?start_date=${startDate}&end_date=${endDate}&group_by=day`;
  const dailyTokenRes = await request(dailyTokenUrl, headers);
  if (dailyTokenRes.ok) {
    const dayRows = parseDailyUsageRows(dailyTokenRes.body);
    const attribution = parseDailyAttribution(dailyTokenRes.body);
    const rangeAttribution = attribution ? undefined : parseRangeAttribution(dailyTokenRes.body);
    if (dayRows || attribution || rangeAttribution) {
      if (dayRows) { snapshot.dailyByClient = dayRows; }
      if (attribution) { snapshot.dailyAttribution = attribution; }
      if (rangeAttribution) { snapshot.rangeAttribution = rangeAttribution; }
      snapshot.endpoints.dailyTokenUsage = { status: 'ok', httpStatus: dailyTokenRes.statusCode };
    } else if (recognizedEmptyArray(dailyTokenRes.body, DAY_ROW_KEYS)) {
      snapshot.endpoints.dailyTokenUsage = failureResult(
        'empty',
        'No usage days were reported for this range.',
        dailyTokenRes.statusCode
      );
    } else {
      snapshot.endpoints.dailyTokenUsage = failureResult(
        'parse_error',
        'daily-token-usage-breakdown response did not include recognizable day rows.',
        dailyTokenRes.statusCode
      );
    }
  } else {
    snapshot.endpoints.dailyTokenUsage = failureResult(
      endpointStatusFromHttp(dailyTokenRes.statusCode),
      dailyTokenRes.statusCode ? `HTTP ${dailyTokenRes.statusCode}` : 'Network request failed.',
      dailyTokenRes.statusCode
    );
  }

  // 3. daily-workspace-usage-counts — the authoritative source for absolute
  // token metrics; its rows are never summed with endpoint 2's rows.
  const workspaceUrl = `${ANALYTICS_BASE}/analytics/daily-workspace-usage-counts?start_date=${startDate}&end_date=${endDate}&group_by=day&workspace_user=true`;
  const workspaceRes = await request(workspaceUrl, headers);
  if (workspaceRes.ok) {
    const dayRows = parseDailyUsageRows(workspaceRes.body);
    if (dayRows) {
      snapshot.workspaceDaily = dayRows;
      snapshot.endpoints.workspaceUsage = { status: 'ok', httpStatus: workspaceRes.statusCode };
    } else if (recognizedEmptyArray(workspaceRes.body, DAY_ROW_KEYS)) {
      snapshot.endpoints.workspaceUsage = failureResult(
        'empty',
        'No usage days were reported for this range.',
        workspaceRes.statusCode
      );
    } else {
      snapshot.endpoints.workspaceUsage = failureResult(
        'parse_error',
        'daily-workspace-usage-counts response did not include recognizable day rows.',
        workspaceRes.statusCode
      );
    }
  } else {
    snapshot.endpoints.workspaceUsage = failureResult(
      endpointStatusFromHttp(workspaceRes.statusCode),
      workspaceRes.statusCode ? `HTTP ${workspaceRes.statusCode}` : 'Network request failed.',
      workspaceRes.statusCode
    );
  }

  // Freshness reflects successful data acquisition, not attempted refreshes:
  // live only when at least one endpoint returned usable rows or a recognized
  // empty payload (the provider's own answer). Parse, HTTP, network, and auth
  // failures never mark the snapshot live.
  const acquired = [snapshot.endpoints.planLimitHistory, snapshot.endpoints.dailyTokenUsage, snapshot.endpoints.workspaceUsage]
    .some(e => e.status === 'ok' || e.status === 'empty');
  snapshot.freshness = acquired ? 'live' : 'unavailable';

  // Preserve provider metadata flags when present (any response may carry them).
  for (const body of [planLimitRes.body, dailyTokenRes.body, workspaceRes.body]) {
    const record = asRecord(body);
    if (!record) { continue; }
    const accountingComplete = parseBooleanFlag(record, ['accounting_complete', 'accountingComplete']);
    const approximate = parseBooleanFlag(record, ['approximate', 'is_approximate', 'isApproximate']);
    const coverage = parseBooleanFlag(record, ['coverage_complete', 'coverageComplete', 'coverage']);
    if (accountingComplete !== undefined && snapshot.accountingComplete === undefined) {
      snapshot.accountingComplete = accountingComplete;
    }
    if (approximate !== undefined && snapshot.approximate === undefined) {
      snapshot.approximate = approximate;
    }
    if (coverage !== undefined && snapshot.coverage === undefined) {
      snapshot.coverage = coverage;
    }
  }

  // plan_limit_history reports accounting completeness per period rather than at
  // the body level; surface the range-level aggregate when no body-level flag
  // exists (any incomplete period flags the range as incomplete).
  if (snapshot.accountingComplete === undefined) {
    const periods = asArray(asRecord(planLimitRes.body)?.periods);
    if (periods && periods.length > 0) {
      const flags = periods
        .map(period => asBoolean(asRecord(period)?.accounting_complete))
        .filter((flag): flag is boolean => flag !== undefined);
      if (flags.length > 0) {
        snapshot.accountingComplete = flags.every(Boolean);
      }
    }
  }

  return snapshot;
}

// ---------------------------------------------------------------------------
// Cache (sanitized allowlist — never auth material)
// ---------------------------------------------------------------------------

const ANALYTICS_CACHE_FILE = 'openai-analytics-cache.json';

/**
 * Write the analytics cache. The snapshot type is an allowlist by construction:
 * there is no field for tokens, headers, account identifiers, or raw payloads, so
 * the serialized cache can only contain sanitized analytics fields. The file is
 * additionally stamped with a non-reversible fingerprint of the selected Codex
 * home so it is never reused for a different home.
 */
export async function writeAnalyticsCache(
  stateDirectory: string,
  snapshot: OpenAiAnalyticsSnapshot
): Promise<void> {
  await fs.mkdir(stateDirectory, { recursive: true });
  await fs.writeFile(
    path.join(stateDirectory, ANALYTICS_CACHE_FILE),
    JSON.stringify({ ...sanitizeSnapshot(snapshot), codexHomeId: codexHomeFingerprint() }, undefined, 2),
    'utf8'
  );
}

/** Rebuild cached snapshots from known fields; provider strings never survive by copying. */
export function sanitizeSnapshot(input: OpenAiAnalyticsSnapshot): OpenAiAnalyticsSnapshot {
  const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const rows = (value: OpenAiAnalyticsDayRow[] | undefined): OpenAiAnalyticsDayRow[] | undefined => {
    if (!Array.isArray(value)) { return undefined; }
    return value.flatMap(day => {
      if (!day || !parseDateKey(day.dateKey) || !Array.isArray(day.clients)) { return []; }
      const clients = new Map<string, OpenAiAnalyticsClientRow>();
      for (const row of day.clients) {
        if (!row || typeof row.client !== 'string') { continue; }
        const id = row.client === 'all' ? 'all' : normalizedId('surface', row.client);
        const target = clients.get(id) ?? { client: id, label: id === 'all' ? 'All clients' : surfaceLabel(id) };
        for (const key of ['totalTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'count'] as const) {
          const n = number(row[key]); if (n !== undefined) { target[key] = (target[key] ?? 0) + n; }
        }
        clients.set(id, target);
      }
      const result: OpenAiAnalyticsDayRow = { dateKey: day.dateKey, clients: [...clients.values()] };
      for (const key of ['totalTokens', 'count', 'credits'] as const) { const n = number(day[key]); if (n !== undefined) { result[key] = n; } }
      return [result];
    });
  };
  const breakdowns = (value: OpenAiAnalyticsAttributionBreakdown[] | undefined): OpenAiAnalyticsAttributionBreakdown[] | undefined => {
    if (!Array.isArray(value)) { return undefined; }
    return value.flatMap(item => {
      if (!item || !Object.prototype.hasOwnProperty.call(DIMENSION_LABELS, item.dimension) || !Array.isArray(item.entries)) { return []; }
      const entries = item.entries.flatMap(entry => {
        const percent = number(entry?.percent);
        return typeof entry?.id === 'string' && percent !== undefined ? [{ id: entry.id, label: '', percent }] : [];
      });
      return [{ dimension: item.dimension, label: DIMENSION_LABELS[item.dimension], entries: aggregateEntries(item.dimension, entries), denominatorVerified: false }];
    });
  };
  const statuses: OpenAiAnalyticsEndpointStatus[] = ['ok', 'empty', 'auth_expired', 'http_error', 'network_error', 'parse_error', 'disabled'];
  const endpoint = (value: OpenAiAnalyticsEndpointResult): OpenAiAnalyticsEndpointResult => {
    const status = statuses.includes(value?.status) ? value.status : 'parse_error';
    const httpStatus = number(value?.httpStatus);
    return { status, ...(httpStatus !== undefined ? { httpStatus } : {}) };
  };
  const out: OpenAiAnalyticsSnapshot = {
    fetchedAtEpochMs: number(input.fetchedAtEpochMs) ?? 0,
    endpoints: { planLimitHistory: endpoint(input.endpoints?.planLimitHistory), dailyTokenUsage: endpoint(input.endpoints?.dailyTokenUsage), workspaceUsage: endpoint(input.endpoints?.workspaceUsage) },
    freshness: ['live', 'cached', 'stale', 'unavailable'].includes(input.freshness) ? input.freshness : 'unavailable'
  };
  if (input.account) { out.account = { label: 'ChatGPT account' }; }
  if (input.range && parseDateKey(input.range.startDate) && parseDateKey(input.range.endDate) && number(input.range.days) !== undefined) { out.range = { startDate: input.range.startDate, endDate: input.range.endDate, days: input.range.days }; }
  if (input.allowanceHistory && Array.isArray(input.allowanceHistory.windows)) {
    out.allowanceHistory = { days: number(input.allowanceHistory.days) ?? 7, windows: input.allowanceHistory.windows.flatMap(window => {
      const minutes = number(window?.windowMinutes); if (!minutes) { return []; }
      const result: OpenAiAnalyticsAllowanceWindow = { windowMinutes: minutes, label: allowanceWindowLabel(minutes) };
      for (const key of ['usedPercent', 'resetsAtEpochSeconds', 'credits'] as const) { const n = number(window[key]); if (n !== undefined) { result[key] = n; } }
      if (parseDateKey(window.observedDateKey)) { result.observedDateKey = window.observedDateKey; }
      return [result];
    }) };
  }
  out.dailyByClient = rows(input.dailyByClient); out.workspaceDaily = rows(input.workspaceDaily);
  out.rangeAttribution = breakdowns(input.rangeAttribution);
  if (Array.isArray(input.dailyAttribution)) { out.dailyAttribution = input.dailyAttribution.flatMap(day => day && parseDateKey(day.dateKey) && Array.isArray(day.breakdowns) ? [{ dateKey: day.dateKey, breakdowns: breakdowns(day.breakdowns) ?? [] }] : []); }
  for (const key of ['accountingComplete', 'approximate', 'coverage'] as const) { if (typeof input[key] === 'boolean') { out[key] = input[key]; } }
  return out;
}

const ANALYTICS_STALE_MS = 20 * 60 * 1000;
const ANALYTICS_FRESH_MS = 10 * 60 * 1000;

/** Classify the last successful acquisition independently of where it is stored. */
export function analyticsFreshness(snapshot: OpenAiAnalyticsSnapshot, now = Date.now()): OpenAiAnalyticsFreshness {
  if (snapshot.freshness === 'unavailable' || snapshot.freshness === 'stale') { return snapshot.freshness; }
  const age = Math.max(0, now - snapshot.fetchedAtEpochMs);
  if (age > ANALYTICS_STALE_MS) { return 'stale'; }
  if (age > ANALYTICS_FRESH_MS || snapshot.freshness === 'cached') { return 'cached'; }
  return 'live';
}

const ANALYTICS_ENDPOINT_KEYS = ['planLimitHistory', 'dailyTokenUsage', 'workspaceUsage'] as const;
const ANALYTICS_ARRAY_FIELDS = ['dailyByClient', 'workspaceDaily', 'dailyAttribution', 'rangeAttribution'] as const;

/** Cheap structural guard: a corrupt or foreign cache file must not reach the view-model builder. */
function isPlausibleAnalyticsSnapshot(value: unknown): value is OpenAiAnalyticsSnapshot {
  const record = asRecord(value);
  if (!record || typeof record.fetchedAtEpochMs !== 'number' || !Number.isFinite(record.fetchedAtEpochMs)) {
    return false;
  }
  const endpoints = asRecord(record.endpoints);
  if (!endpoints || !ANALYTICS_ENDPOINT_KEYS.every(key => typeof asRecord(endpoints[key])?.status === 'string')) {
    return false;
  }
  if (!ANALYTICS_ARRAY_FIELDS.every(key => record[key] === undefined || Array.isArray(record[key]))) {
    return false;
  }
  const history = record.allowanceHistory;
  if (history !== undefined && !Array.isArray(asRecord(history)?.windows)) {
    return false;
  }
  return true;
}

/**
 * Read a cached analytics snapshot; returns undefined on any failure, on a
 * structurally invalid file, or when the cache was written for a different Codex home.
 */
export async function readAnalyticsCache(stateDirectory: string): Promise<OpenAiAnalyticsSnapshot | undefined> {
  try {
    const raw = await fs.readFile(path.join(stateDirectory, ANALYTICS_CACHE_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlausibleAnalyticsSnapshot(parsed)) {
      return undefined;
    }
    const { codexHomeId, ...snapshot } = parsed as OpenAiAnalyticsSnapshot & { codexHomeId?: unknown };
    if (!cacheMatchesCodexHome(codexHomeId)) {
      return undefined;
    }
    const sanitized = sanitizeSnapshot(snapshot);
    return { ...sanitized, freshness: analyticsFreshness(sanitized) };
  } catch {
    return undefined;
  }
}
