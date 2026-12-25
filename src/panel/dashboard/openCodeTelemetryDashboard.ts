import type {
  OpenCodeSessionUsageResult,
  OpenCodeSessionUsageSummary,
  OpenCodeUnavailableReason
} from '../../providers/opencodeSessionUsage';
import type { UsageDashboardMetricCard } from '../usageDashboardModel';
import { formatCount, formatUsd } from './format';
import { formatAgeLabel } from '../../usageTime';

// Builds the render-ready view model for the OpenCode telemetry dashboard tab
// from the D1 reader result. Everything here is presentation only, following
// the same separation as the OpenAI Analytics tab: a harness data source that
// never enters providers, provider tabs, or subscription totals. The six
// token/cost counters stay independent (never a combined total, never a
// billable derivation), aggregates are labeled as per-session recorded values
// rather than daily consumption, and failure states reuse the reader's fixed
// categories without paths or record contents.

export interface OpenCodeTelemetryDashboardModel {
  available: boolean;
  /** Fixed reader failure category when unavailable. */
  reason?: OpenCodeUnavailableReason;
  /** Human phrasing of the failure category for the empty state. */
  reasonLabel?: string;
  /** Observation recency line for the header ('observation time unknown' when the timestamp is untrustworthy). */
  observedLabel: string;
  /** Recurring provenance and separation note rendered under the cards. */
  basisNote: string;
  cards: UsageDashboardMetricCard[];
}

const REASON_LABELS: Record<OpenCodeUnavailableReason, string> = {
  'node-sqlite-unavailable': 'OpenCode telemetry needs a newer VS Code extension host.',
  'database-not-found': 'No local OpenCode database was found.',
  'database-open-failed': 'The local OpenCode database could not be opened.',
  'database-query-failed': 'The local OpenCode database could not be read.',
  'session-table-missing': 'The local OpenCode database has an unsupported schema.',
  'session-schema-incompatible': 'The local OpenCode database has an unsupported schema.',
  'invalid-telemetry-values': 'The recorded OpenCode telemetry values are not trustworthy.'
};

export const OPENCODE_BASIS_NOTE =
  'Aggregated per session from local OpenCode records. OpenCode is an execution harness, not a quota provider: this consumption is recorded separately from Claude, Codex, and Antigravity subscription allowances. Token components are independent counters and are never added into one total.';

export function buildOpenCodeTelemetryDashboard(result: OpenCodeSessionUsageResult): OpenCodeTelemetryDashboardModel {
  if (result.status !== 'ok') {
    return {
      available: false,
      reason: result.reason,
      reasonLabel: REASON_LABELS[result.reason],
      observedLabel: 'observation time unknown',
      basisNote: OPENCODE_BASIS_NOTE,
      cards: []
    };
  }
  return {
    available: true,
    observedLabel: observedLine(result.observedAtEpochMs),
    basisNote: OPENCODE_BASIS_NOTE,
    cards: buildCards(result)
  };
}

function observedLine(observedAtEpochMs: number): string {
  const age = formatAgeLabel(observedAtEpochMs);
  return age === 'unknown' ? 'observation time unknown' : `observed ${age} ago`;
}

function buildCards(summary: OpenCodeSessionUsageSummary): UsageDashboardMetricCard[] {
  return [
    {
      key: 'opencode-sessions',
      label: 'Sessions',
      value: formatCount(summary.sessionCount),
      detail: [
        `${formatCount(summary.parentSessionCount)} top-level`,
        `${formatCount(summary.subagentSessionCount)} subagents`,
        `${formatCount(summary.archivedSessionCount)} archived`,
        `${formatCount(summary.sessionsWithoutModelInfoCount)} without model info`
      ].join(' \u00b7 '),
      available: true
    },
    {
      key: 'opencode-input',
      label: 'Input tokens',
      value: formatCount(summary.totals.inputTokens),
      detail: 'Recorded input token volume; an independent counter.',
      available: true
    },
    {
      key: 'opencode-output',
      label: 'Output tokens',
      value: formatCount(summary.totals.outputTokens),
      detail: 'Recorded output token volume; an independent counter.',
      available: true
    },
    {
      key: 'opencode-reasoning',
      label: 'Reasoning tokens',
      value: formatCount(summary.totals.reasoningTokens),
      detail: 'Recorded reasoning token volume; an independent counter.',
      available: true
    },
    {
      key: 'opencode-cache-read',
      label: 'Cache-read tokens',
      value: formatCount(summary.totals.cacheReadTokens),
      detail: 'Cached token volume, not billable consumption; an independent counter.',
      available: true
    },
    {
      key: 'opencode-cache-write',
      label: 'Cache-write tokens',
      value: formatCount(summary.totals.cacheWriteTokens),
      detail: 'Cached token volume, not billable consumption; an independent counter.',
      available: true
    },
    {
      key: 'opencode-cost',
      label: 'Recorded cost',
      value: formatUsd(summary.totals.reportedCostUsd),
      detail: 'Provider-reported monetary cost; $0.00 is a real zero.',
      available: true
    }
  ];
}
