import {
  AuthenticatedQuotaWindowAvailability,
  AuthenticatedQuotaWindowKey,
  AuthenticatedQuotaWindowState,
  DisplayMode,
  LimitWindow,
  OpenAiCredits,
  ProviderName,
  ProviderUsageState,
  QuotaSourceKind,
  SourceConfigEntry,
  UsageMeter
} from '../types';
import { RESET_EXPIRY_GRACE_MS, formatCountdown, formatAgeLabel, formatRelativeTime, isStale } from '../usageTime';
import { applyMeterVisibility, MeterVisibilityPolicy } from './meterVisibility';
import { sanitizeOpenAiCredits } from '../quota/openAiCredits';

export interface ModelBreakdownEntry {
  label: string;
  totalTokens: number;
  assistantMessages?: number;
  costUsd?: number;
  isFallback?: boolean;
  remoteTokens?: number;
}

export type ModelBreakdownData = Record<string, ModelBreakdownEntry[]>;

export interface FormatOptions {
  displayMode: DisplayMode;
  statusMode: 'remaining' | 'used';
  nextResetRefreshEpochMs?: number;
  modelBreakdown?: ModelBreakdownData;
  normalizedSources?: Record<string, SourceConfigEntry>;
  meterVisibility?: MeterVisibilityPolicy;
  /** `promptFuel.statusBarCompactShowCredits` (default true): show the credit suffix in compact and summary density. */
  compactShowCredits?: boolean;
  /** `promptFuel.statusBarCompactShowExtraUsage` (default true): show the Claude extra usage meter in compact and summary density. */
  compactShowExtraUsage?: boolean;
}

export type StatusSeverity = 'normal' | 'low' | 'warning' | 'critical';
export type QuotaIndicatorLevel = 'purple' | 'blue' | 'green' | 'yellow' | 'orange' | 'red' | 'unavailable';
export type PresentableQuotaSeverity = StatusSeverity | 'unavailable';
export type PresentableQuotaFreshness = 'live' | 'cached' | 'local' | 'stale' | 'unavailable' | 'unknown';
export type PresentableQuotaIncident =
  | 'auth_expired'
  | 'network_error'
  | 'http_error'
  | 'parse_error'
  | 'backoff'
  | 'disabled'
  | 'not_configured'
  | 'provider_error';

const STATUS_EMPTY_THRESHOLD = 1;

/** In summary density, a source collapses to its indicator dot when every displayed window keeps at least this much remaining and the reading is fresh. */
export const SUMMARY_HEALTHY_REMAINING_PERCENT = 50;

export interface PresentableQuotaWindowState {
  value: LimitWindow | undefined;
  severity: PresentableQuotaSeverity;
  freshness: PresentableQuotaFreshness;
  incident?: PresentableQuotaIncident;
}

export interface RemoteQuotaRow {
  label: string;
  provider?: ProviderName;
  openAiCredits?: OpenAiCredits;
  sevenDayRemainingPercent?: number;
  fiveHourRemainingPercent?: number;
  sevenDayResetEpochSeconds?: number;
  fiveHourResetEpochSeconds?: number;
  stale: boolean;
  snapshotAgeLabel?: string;
}

export interface FormattedProviderStatus {
  provider: string;
  text: string;
  tooltip: string;
  severity: StatusSeverity;
  remoteQuotaData?: RemoteQuotaRow;
  /** Summary density only: the source was healthy and collapsed to its indicator dot. */
  summaryCollapsed?: boolean;
}

export interface FormattedStatus {
  text: string;
  tooltip: string;
  severity: StatusSeverity;
  providers: FormattedProviderStatus[];
}

const LIVE_QUOTA_ATTENTION_SUMMARY = 'Some live quota data is incomplete. Open the dashboard for details.';

export function derivePresentableQuotaWindowState(
  state: ProviderUsageState,
  window: LimitWindow | undefined,
  options: FormatOptions,
  windowKey?: AuthenticatedQuotaWindowKey
): PresentableQuotaWindowState {
  const label = windowKey === 'fiveHour' ? '5h' : windowKey === 'sevenDay' ? '7d' : undefined;
  const value = window;
  const authenticatedWindow = authenticatedWindowStateFor(state, window)
    ?? authenticatedWindowStateForLabel(state, label);
  return {
    value,
    severity: value && value.usedPercentage !== undefined ? windowSeverity(value) : 'unavailable',
    freshness: authenticatedWindow
      ? presentableFreshness(authenticatedWindowAvailabilityForPresentation(state, value, authenticatedWindow))
      : quotaFreshnessForWindow(state, value),
    incident: providerIncident(state)
  };
}

export function formatStatus(
  states: ProviderUsageState[],
  options: FormatOptions,
  remoteSources?: FormattedProviderStatus[]
): FormattedStatus {
  const active = states
    .filter(state => Boolean(state) && isStatusBarSourceVisible(state, options))
    .map(state => applyMeterVisibility(state, options.meterVisibility));
  if (active.length === 0 && (!remoteSources || remoteSources.length === 0)) {
    return {
      text: '$(circle-slash) AI usage unavailable',
      tooltip: 'No usage providers are enabled or reporting.',
      severity: 'warning',
      providers: []
    };
  }

  const providers = active.map(state => formatProviderStatus(state, options));
  const allProviders = remoteSources && remoteSources.length > 0
    ? [...providers, ...remoteSources]
    : providers;

  const severity = allProviders.reduce<StatusSeverity>(
    (current, provider) => maxSeverity(current, provider.severity),
    'normal'
  );
  const separator = ' | ';

  const localText = providers.map(provider => provider.text).join(separator);
  const remoteText = remoteSources && remoteSources.length > 0
    ? remoteSources.map(r => r.text).join(separator)
    : '';
  let text = localText && remoteText
    ? `${localText}${separator}${remoteText}`
    : localText || remoteText;
  if (options.displayMode === 'summary') {
    const collapsed = allProviders.filter(provider => provider.summaryCollapsed).length;
    if (collapsed > 0) {
      text = `${text} +${collapsed} healthy`;
    }
  }

  const remoteQuotaRows = remoteSources
    ? remoteSources.map(r => r.remoteQuotaData).filter((d): d is RemoteQuotaRow => d !== undefined)
    : [];
  const localLiveQuotaAttention = active.some(hasActionableLocalQuotaIssue);

  return {
    text,
    tooltip: formatCombinedTooltip(
      active,
      options,
      remoteQuotaRows.length > 0 ? remoteQuotaRows : undefined,
      localLiveQuotaAttention
    ),
    severity,
    providers
  };
}

function isStatusBarSourceVisible(state: ProviderUsageState, options: FormatOptions): boolean {
  if (!options.normalizedSources) {
    return true;
  }

  const source = options.normalizedSources[state.provider];
  return Boolean(source?.enabled && source.statusBar);
}

function formatProviderStatus(state: ProviderUsageState, options: FormatOptions): FormattedProviderStatus {
  const resolved = resolveDisplayParts(options);
  if (options.displayMode === 'summary') {
    const summary = formatProviderSummaryStatus(state, options, resolved);
    if (summary) {
      // A collapsed dot carries no credit suffix: detail lives in the tooltip, and the
      // count suffix already says how many sources the dots represent.
      const credits = summary.collapsed
        ? ''
        : formatCreditSuffix(state.provider === 'codex' ? state.openAiCredits : undefined, options.displayMode, options.compactShowCredits);
      return {
        provider: state.provider,
        text: summary.text + credits,
        tooltip: formatProviderTooltip(state, options),
        severity: providerAlertSeverity(state, options, resolved),
        ...(summary.collapsed ? { summaryCollapsed: true } : {})
      };
    }
  }
  const label = formatProviderLabel(state, resolved, options);
  const windows = formatProviderWindows(state, options, resolved);
  const severity = providerAlertSeverity(state, options, resolved);
  const sourceTag = resolved.showSourceInline ? formatSourceInline(state) : '';
  const inlineSource = sourceTag ? ` ${sourceTag}` : '';
  const unavailable = windows.length > 0 ? windows.join(resolved.windowSeparator) : 'unavailable';
  const prefix = resolved.showEmoji ? `${providerQuotaEmoji(state, resolved)} ` : '';
  const text =
    state.error && windows.length === 0
      ? `${prefix}${label} unavailable${inlineSource}`.trim()
      : `${prefix}${label} ${unavailable}${inlineSource}`.trim();

  return {
    provider: state.provider,
    text: text + formatCreditSuffix(state.provider === 'codex' ? state.openAiCredits : undefined, options.displayMode, options.compactShowCredits),
    tooltip: formatProviderTooltip(state, options),
    severity
  };
}

function resolveDisplayParts(options: FormatOptions): ResolvedDisplayParts {
  switch (options.displayMode) {
    case 'compact':
      return {
        showEmoji: false,
        showProviderNames: false,
        showFiveHour: true,
        showSevenDay: true,
        sevenDayFirst: true,
        showPercentSymbol: true,
        showCountdownInline: false,
        showSourceInline: false,
        showStaleInline: false,
        providerNameStyle: 'short',
        showWindowLabels: false,
        showWindowEmoji: true,
        countdownBeforeValue: false,
        windowSeparator: ' \u00B7 '
      };
    case 'summary':
      // Compact-style parts, but with the reset countdown inline so an at-risk source
      // keeps its full detail. Source-level collapse is handled by formatProviderSummaryStatus.
      return {
        showEmoji: false,
        showProviderNames: false,
        showFiveHour: true,
        showSevenDay: true,
        sevenDayFirst: true,
        showPercentSymbol: true,
        showCountdownInline: true,
        showSourceInline: false,
        showStaleInline: false,
        providerNameStyle: 'short',
        showWindowLabels: false,
        showWindowEmoji: true,
        countdownBeforeValue: true,
        windowSeparator: ' \u00B7 '
      };
    case 'standard':
    default:
      return {
        showEmoji: false,
        showProviderNames: true,
        showFiveHour: true,
        showSevenDay: true,
        sevenDayFirst: true,
        showPercentSymbol: true,
        showCountdownInline: true,
        showSourceInline: false,
        showStaleInline: false,
        providerNameStyle: 'full',
        showWindowLabels: true,
        showWindowEmoji: true,
        countdownBeforeValue: true,
        windowSeparator: ' \u00B7 '
      };
  }
}

function formatProviderLabel(state: ProviderUsageState, options: ResolvedDisplayParts, _formatOptions?: FormatOptions): string {
  const sources = _formatOptions?.normalizedSources;
  if (options.providerNameStyle === 'full') {
    return sources?.[state.provider]?.label ?? (state.provider === 'claude' ? 'Claude' : 'Codex');
  }
  return sources?.[state.provider]?.shortLabel ?? (state.provider === 'claude' ? 'C' : 'X');
}

function formatProviderWindows(
  state: ProviderUsageState,
  options: FormatOptions,
  resolved: ResolvedDisplayParts
): string[] {
  const displayedWindows = getDisplayedWindows(state, resolved, options);
  return displayedWindows
    .filter(window => isUsableWindow(window.value))
    .map(window => formatWindow(window.label, window.value, options, resolved, state));
}

/**
 * Summary density: one segment per source instead of per window. A healthy, fresh source
 * collapses to the indicator dot of its worst window (counted by the `+N healthy` suffix in
 * formatStatus); anything at-risk, stale, or without usable windows keeps short-label detail
 * so nothing can read as healthier or fresher than it is. Returns undefined when the source
 * has no usable window, so the ordinary unavailable presentation applies.
 */
function formatProviderSummaryStatus(
  state: ProviderUsageState,
  options: FormatOptions,
  resolved: ResolvedDisplayParts
): { text: string; collapsed: boolean } | undefined {
  const windows = getDisplayedWindows(state, resolved, options)
    .filter(window => isUsableWindow(window.value));
  if (windows.length === 0) {
    return undefined;
  }

  let worstIndex = 0;
  let worstRemaining = Number.POSITIVE_INFINITY;
  windows.forEach((window, index) => {
    const remaining = 100 - clamp(window.value!.usedPercentage as number, 0, 100);
    if (remaining < worstRemaining) {
      worstRemaining = remaining;
      worstIndex = index;
    }
  });
  const worst = windows[worstIndex];
  const stale = isStaleReading(worst.value!, state);
  if (worstRemaining >= SUMMARY_HEALTHY_REMAINING_PERCENT && !stale) {
    return { text: quotaIndicatorForRemaining(worstRemaining), collapsed: true };
  }

  const label = formatProviderLabel(state, resolved, options);
  const emoji = quotaIndicatorForRemaining(worstRemaining);
  const shown = options.statusMode === 'remaining' ? worstRemaining : 100 - worstRemaining;
  const value = formatWindowPercent(shown, resolved.showPercentSymbol, options.statusMode === 'remaining');
  const reset = formatInlineReset(worst.value!.resetsAtEpochSeconds, resolved.showCountdownInline, resolved.countdownBeforeValue);
  const staleMark = stale ? STALE_MARK : '';
  return {
    text: joinStatusParts([label, reset, `${emoji}${value}${staleMark}`]),
    collapsed: false
  };
}

function getDisplayedWindows(
  state: ProviderUsageState,
  resolved: ResolvedDisplayParts,
  options?: FormatOptions
): Array<{ key?: AuthenticatedQuotaWindowKey; label: string; value: LimitWindow | undefined }> {
  const windows: Array<{ key?: AuthenticatedQuotaWindowKey; label: string; value: LimitWindow | undefined }> = [];
  if (resolved.sevenDayFirst) {
    if (resolved.showSevenDay) windows.push({ key: 'sevenDay', label: '7d', value: state.sevenDay });
    if (resolved.showFiveHour) windows.push({ key: 'fiveHour', label: '5h', value: state.fiveHour });
  } else {
    if (resolved.showFiveHour) windows.push({ key: 'fiveHour', label: '5h', value: state.fiveHour });
    if (resolved.showSevenDay) windows.push({ key: 'sevenDay', label: '7d', value: state.sevenDay });
  }

  // `promptFuel.statusBarCompactShowExtraUsage` opts the Claude extra usage meter out of the
  // compact and summary tiers only. Tooltips, the dashboard, and standard density keep the meter;
  // this filter never touches acquisition or tracking.
  const hideCompactExtraUsage = options !== undefined
    && options.displayMode !== 'standard'
    && options.compactShowExtraUsage === false;

  for (const meter of state.meters ?? []) {
    if (!isStatusBarMeterVisible(state, meter)) {
      continue;
    }
    if (hideCompactExtraUsage && isClaudeExtraUsageMeter(state, meter)) {
      continue;
    }
    windows.push({ label: meter.label, value: meter.window });
  }

  return windows;
}

function formatWindow(
  label: string,
  window: LimitWindow | undefined,
  options: FormatOptions,
  resolved: ResolvedDisplayParts,
  state?: ProviderUsageState
): string {
  const prefix = resolved.showWindowLabels && !resolved.countdownBeforeValue ? `${label} ` : '';
  if (!window || window.usedPercentage === undefined) {
    const indicator = resolved.showWindowEmoji ? quotaIndicatorForRemaining(undefined, true) : '';
    return `${prefix}${indicator}—`;
  }

  const used = clamp(window.usedPercentage, 0, 100);
  const remaining = clamp(100 - used, 0, 100);
  const shown = options.statusMode === 'remaining' ? remaining : used;
  const value = formatWindowPercent(shown, resolved.showPercentSymbol, options.statusMode === 'remaining');
  const suffix =
    resolved.showProviderNames && resolved.showWindowLabels && !resolved.countdownBeforeValue
      ? ` ${options.statusMode === 'remaining' ? 'left' : 'used'}`
      : '';
  const reset = formatInlineReset(window.resetsAtEpochSeconds, resolved.showCountdownInline, resolved.countdownBeforeValue);
  const indicator = resolved.showWindowEmoji ? quotaIndicatorForRemaining(remaining) : '';
  const staleMark = isStaleReading(window, state) ? STALE_MARK : '';

  if (resolved.countdownBeforeValue) {
    return joinStatusParts([prefix.trim(), reset, `${indicator}${value}${staleMark}${suffix}`]);
  }

  const valueWithIndicator = `${indicator}${value}${staleMark}${suffix}`;
  return `${joinStatusParts([prefix.trim(), valueWithIndicator])}${reset ? ` ${reset}` : ''}`;
}

/** Appended to a percentage that is old or was filled in rather than measured; zero width when fresh. */
export const STALE_MARK = '~';

function isStaleReading(window: LimitWindow, state: ProviderUsageState | undefined): boolean {
  const updated = window.sourceUpdatedEpochMs ?? state?.lastUpdatedEpochMs;
  return window.synthesized === true || window.sourceKind === 'stale' || (updated !== undefined && isStale(updated));
}

/** Labels can come from settings or imported snapshots; keep them from forming links, HTML or table cells. */
export function escapeLabel(label: string): string {
  return label.replace(/[\\`\[\]<>|]/g, '\\$&');
}

function formatCountdownValue(epochSeconds: number | undefined): string {
  return formatCountdown(epochSeconds, 'now');
}

function formatInlineReset(
  epochSeconds: number | undefined,
  showCountdownInline: boolean,
  countdownBeforeValue: boolean
): string {
  if (!showCountdownInline) {
    return '';
  }

  if (!epochSeconds) {
    return '';
  }

  const value = formatCountdownValue(epochSeconds);
  return countdownBeforeValue ? value : `(${value})`;
}

function providerAlertSeverity(
  state: ProviderUsageState,
  options: FormatOptions,
  resolved = resolveDisplayParts(options)
): StatusSeverity {
  const displayedWindows = getDisplayedWindows(state, resolved, options)
    .map(window => derivePresentableQuotaWindowState(state, window.value, options, window.key));
  const critical = displayedWindows.some(window => window.severity === 'critical');

  if (critical) {
    return 'critical';
  }

  const warning = displayedWindows.some(window => window.severity === 'warning');

  if (warning) {
    return 'warning';
  }

  const low = displayedWindows.some(window => window.severity === 'low');

  return low ? 'low' : 'normal';
}

function providerQuotaEmoji(state: ProviderUsageState, resolved: ResolvedDisplayParts): string {
  const visibleMeters = (state.meters ?? []).filter(meter => isStatusBarMeterVisible(state, meter));
  if (!state.fiveHour && !state.sevenDay && !(visibleMeters.length)) {
    return '\u26AB';
  }

  const remaining = getDisplayedWindows(state, resolved)
    .map(window => window.value)
    .filter((window): window is LimitWindow => isUsableWindow(window))
    .map(window => 100 - clamp(window.usedPercentage as number, 0, 100));
  if (remaining.length === 0) {
    return '\u26AB';
  }

  return quotaIndicatorForRemaining(Math.min(...remaining));
}

function windowSeverity(window: LimitWindow): StatusSeverity {
  const remaining = 100 - clamp(window.usedPercentage as number, 0, 100);
  return severityForQuotaLevel(quotaLevelForRemaining(remaining));
}

function maxSeverity(left: StatusSeverity, right: StatusSeverity): StatusSeverity {
  const rank: Record<StatusSeverity, number> = { normal: 0, low: 1, warning: 2, critical: 3 };
  return rank[right] > rank[left] ? right : left;
}

export function quotaLevelForRemaining(remainingPercent: number | undefined, unavailable = false): QuotaIndicatorLevel {
  if (unavailable || remainingPercent === undefined) return 'unavailable';
  if (remainingPercent >= 91) return 'purple';
  if (remainingPercent >= 71) return 'blue';
  if (remainingPercent >= 51) return 'green';
  if (remainingPercent >= 31) return 'yellow';
  if (remainingPercent >= 11) return 'orange';
  return 'red';
}

export function quotaIndicatorForRemaining(remainingPercent: number | undefined, unavailable = false): string {
  switch (quotaLevelForRemaining(remainingPercent, unavailable)) {
    case 'purple':
      return '\uD83D\uDFE3';
    case 'blue':
      return '\uD83D\uDD35';
    case 'green':
      return '\uD83D\uDFE2';
    case 'yellow':
      return '\uD83D\uDFE1';
    case 'orange':
      return '\uD83D\uDFE0';
    case 'red':
      return '\uD83D\uDD34';
    default:
      return '\u26AB';
  }
}

const PROGRESS_FILLED = '▰';
const PROGRESS_EMPTY = '▱';

const SEVERITY_COLORS: Record<StatusSeverity, string> = {
  normal: '#4CAF50',
  low: '#FFC107',
  warning: '#FF9800',
  critical: '#F44336'
};

function renderProgressBarColored(remainingPercent: number, severity: StatusSeverity, width = 10): string {
  const clamped = clamp(remainingPercent, 0, 100);
  const filled = Math.round((clamped / 100) * width);
  const safeFilled = clamped > 0 && filled < 1 ? 1 : Math.max(0, filled);
  const empty = width - safeFilled;
  const color = SEVERITY_COLORS[severity];
  const filledBlocks = PROGRESS_FILLED.repeat(safeFilled);
  const emptyBlocks = PROGRESS_EMPTY.repeat(Math.max(0, empty));
  if (empty === width) {
    return emptyBlocks;
  }
  return `<span style="color:${color}">${filledBlocks}</span>${emptyBlocks}`;
}

function formatCombinedTooltip(
  states: ProviderUsageState[],
  options: FormatOptions,
  remoteRows?: RemoteQuotaRow[],
  localLiveQuotaAttention = false
): string {
  const lines = ['## PromptFuel', '', ...formatCombinedQuotaSummaryLines(states, options, remoteRows)];

  lines.push(...formatCreditLines([
    ...states.filter(s => s.provider === 'codex').map(s => ({ label: providerDisplayName(s, options), openAiCredits: s.openAiCredits })),
    ...(remoteRows ?? []).filter(r => r.provider === 'codex')
  ]));

  if (localLiveQuotaAttention) {
    lines.push('', LIVE_QUOTA_ATTENTION_SUMMARY);
  }

  const freshness = formatSourceFreshnessLine(states, options, remoteRows);
  if (freshness) {
    lines.push('', freshness);
  }

  return lines.join('\n');
}

/** One age per source, so a fresh source cannot make an old one look current. */
function formatSourceFreshnessLine(
  states: ProviderUsageState[],
  options: FormatOptions,
  remoteRows?: RemoteQuotaRow[]
): string | undefined {
  if (states.length + (remoteRows?.length ?? 0) <= 1 && !remoteRows?.length) {
    return formatFreshnessLine(states);
  }
  const parts = [
    ...states.flatMap(state => {
      const epochMs = newestReadingEpochMs(state);
      return epochMs
        ? [`${escapeLabel(providerDisplayName(state, options))} ${formatAgeLabel(epochMs)} ago${isStale(epochMs) ? ` ${STALE_MARK}` : ''}`]
        : [];
    }),
    ...(remoteRows ?? []).flatMap(row => row.snapshotAgeLabel
      ? [`${escapeLabel(row.label)} ${row.snapshotAgeLabel}${row.snapshotAgeLabel === 'just now' ? '' : ' ago'}${row.stale ? ` ${STALE_MARK}` : ''}`]
      : [])
  ];
  return parts.length > 0 ? `Updated: ${parts.join(' · ')}` : undefined;
}

function formatCombinedQuotaSummaryLines(
  states: ProviderUsageState[],
  options: FormatOptions,
  remoteRows?: RemoteQuotaRow[]
): string[] {
  // Convention: quota tables use blank/invisible headers; model/API-estimate tables use visible headers.
  const rows = [
    '**Quota**',
    '',
    '|  |  |  |  |  |  |  |',
    '|:---|:---:|:---:|---:|:---|:---|:---|'
  ];

  for (const state of states) {
    rows.push(formatCombinedQuotaWindowRow(state, '7d', state.sevenDay, options));
    rows.push(formatCombinedQuotaWindowRow(state, '5h', state.fiveHour, options));
    for (const meter of state.meters ?? []) {
      if (isStatusBarMeterVisible(state, meter)) {
        rows.push(formatCombinedQuotaWindowRow(state, meter.label, meter.window, options));
      }
    }
  }

  if (remoteRows && remoteRows.length > 0) {
    for (const row of remoteRows) {
      rows.push(formatCombinedRemoteQuotaRow(
        row.label,
        '7d',
        row.sevenDayRemainingPercent,
        row.sevenDayResetEpochSeconds,
        options
      ));
      rows.push(formatCombinedRemoteQuotaRow(
        row.label,
        '5h',
        row.fiveHourRemainingPercent,
        row.fiveHourResetEpochSeconds,
        options
      ));
    }
  }

  return rows;
}

function formatCombinedRemoteQuotaRow(
  label: string,
  windowLabel: '7d' | '5h',
  remainingPercent: number | undefined,
  resetEpochSeconds: number | undefined,
  options: FormatOptions
): string {
  label = escapeLabel(label);
  if (remainingPercent === undefined) {
    return `| ${label} | ${windowLabel} | ${quotaIndicatorForRemaining(undefined, true)} | — | | — | |`;
  }
  const clamped = clamp(remainingPercent, 0, 100);
  const severity = remainingSeverity(clamped);
  const emoji = quotaIndicatorForRemaining(clamped);
  const pct = formatWindowPercent(clamped, true, true);
  const bar = renderProgressBarColored(clamped, severity);
  const countdown = formatTableCountdown(resetEpochSeconds);
  const resetTime = formatTableResetTime(resetEpochSeconds);
  return `| ${label} | ${windowLabel} | ${emoji} | **${pct}** | ${bar} | ${countdown} | ${resetTime} |`;
}

function remainingSeverity(remaining: number): StatusSeverity {
  return severityForQuotaLevel(quotaLevelForRemaining(remaining));
}

function severityForQuotaLevel(level: QuotaIndicatorLevel): StatusSeverity {
  switch (level) {
    case 'red':
      return 'critical';
    case 'orange':
      return 'warning';
    case 'yellow':
      return 'low';
    default:
      return 'normal';
  }
}

function formatCombinedQuotaWindowRow(
  state: ProviderUsageState,
  label: string,
  window: LimitWindow | undefined,
  options: FormatOptions
): string {
  const value = window;
  const provider = escapeLabel(providerDisplayName(state, options));
  label = escapeLabel(label);
  if (!value || value.usedPercentage === undefined) {
    return `| ${provider} | ${label} | ${quotaIndicatorForRemaining(undefined, true)} | — | | — | |`;
  }

  const used = clamp(value.usedPercentage, 0, 100);
  const remaining = clamp(100 - used, 0, 100);
  const severity = windowSeverity(value);
  const emoji = quotaIndicatorForRemaining(remaining);
  const pct = formatWindowPercent(remaining, true, true);
  const bar = renderProgressBarColored(remaining, severity);
  const countdown = formatTableCountdown(value.resetsAtEpochSeconds);
  const resetTime = formatTableResetTime(value.resetsAtEpochSeconds);

  return `| ${provider} | ${label} | ${emoji} | **${pct}** | ${bar} | ${countdown} | ${resetTime} |`;
}

function formatProviderTooltip(state: ProviderUsageState, options: FormatOptions): string {
  const label = options.normalizedSources?.[state.provider]?.label ?? (state.provider === 'claude' ? 'Claude' : 'Codex');
  const lines = [`## ${escapeLabel(label)} Quota`, '', ...formatQuotaSummaryLines(state, options)];
  if (state.provider === 'codex') lines.push(...formatCreditLines([{ label, openAiCredits: state.openAiCredits }]));

  const freshness = formatFreshnessLine([state]);
  if (freshness) {
    lines.push('', freshness);
  }

  return lines.join('\n');
}

export interface RemoteProviderTooltipInput {
  label: string;
  provider: ProviderName;
  openAiCredits?: OpenAiCredits;
  sevenDayRemainingPercent?: number;
  fiveHourRemainingPercent?: number;
  sevenDayResetEpochSeconds?: number;
  fiveHourResetEpochSeconds?: number;
  stale: boolean;
  staleReason?: string;
  snapshotAgeLabel: string;
  snapshotEpochMs?: number;
}

export function formatRemoteProviderTooltip(input: RemoteProviderTooltipInput): string {
  const lines: string[] = [`## ${escapeLabel(input.label)} Quota`];

  const fakeState: ProviderUsageState = {
    provider: input.provider,
    source: input.stale ? 'stale snapshot' : 'snapshot',
    lastUpdatedEpochMs: input.snapshotEpochMs,
    sevenDay: input.sevenDayRemainingPercent !== undefined ? {
      usedPercentage: 100 - input.sevenDayRemainingPercent,
      resetsAtEpochSeconds: input.sevenDayResetEpochSeconds,
      sourceKind: input.stale ? 'stale' : 'cache',
      sourceUpdatedEpochMs: input.snapshotEpochMs
    } : undefined,
    fiveHour: input.fiveHourRemainingPercent !== undefined ? {
      usedPercentage: 100 - input.fiveHourRemainingPercent,
      resetsAtEpochSeconds: input.fiveHourResetEpochSeconds,
      sourceKind: input.stale ? 'stale' : 'cache',
      sourceUpdatedEpochMs: input.snapshotEpochMs
    } : undefined
  };

  const formatOptions: FormatOptions = {
    displayMode: 'standard',
    statusMode: 'remaining'
  };

  lines.push('', ...formatQuotaSummaryLines(fakeState, formatOptions));
  if (input.provider === 'codex') lines.push(...formatCreditLines([input]));

  return lines.join('\n');
}

// The compact and summary tiers show credits by default; `promptFuel.statusBarCompactShowCredits`
// can opt out. A known balance always renders there; when its own observation is stale it carries a
// `~` mark (for example ` · ~120cr`) so a cached balance can never read as current, and an unknown
// or unavailable balance renders nothing. Standard density, the tooltip, and the dashboard are unchanged.
export function formatCreditSuffix(value: OpenAiCredits | undefined, displayMode: DisplayMode, showCreditsInCompact = true): string {
  if (displayMode !== 'standard' && !showCreditsInCompact) return '';
  const credits = sanitizeOpenAiCredits(value);
  const balance = credits?.balance;
  if (!credits || balance === undefined || balance < 1) return '';
  const staleMark = displayMode !== 'standard' && credits.availability === 'stale' ? '~' : '';
  return ` · ${staleMark}${Math.floor(balance)}cr`;
}

// One blank-line-separated paragraph per account: single newlines collapse in the Markdown tooltip.
// Accounts with no balance, or less than one credit, contribute nothing.
function formatCreditLines(accounts: ReadonlyArray<{ label: string; openAiCredits?: OpenAiCredits }>): string[] {
  return accounts.flatMap(({ label, openAiCredits }) => {
    const credits = sanitizeOpenAiCredits(openAiCredits);
    return credits?.balance !== undefined && credits.balance >= 1 ? ['', `${escapeLabel(label)} OpenAI credits: ${credits.balance.toFixed(2)}`] : [];
  });
}

function newestReadingEpochMs(state: ProviderUsageState): number {
  return Math.max(
    state.sevenDay?.sourceUpdatedEpochMs ?? state.lastUpdatedEpochMs ?? 0,
    state.fiveHour?.sourceUpdatedEpochMs ?? state.lastUpdatedEpochMs ?? 0,
    ...(state.meters ?? []).filter(meter => isStatusBarMeterVisible(state, meter))
      .map(meter => meter.window.sourceUpdatedEpochMs ?? state.lastUpdatedEpochMs ?? 0),
    state.lastAuthenticatedRefreshEpochMs ?? 0
  );
}

function formatFreshnessLine(states: ProviderUsageState[]): string | undefined {
  const epochMs = Math.max(...states.map(newestReadingEpochMs));
  if (!epochMs || epochMs <= 0) {
    return undefined;
  }

  return `Updated ${formatAgeLabel(epochMs)} ago`;
}

export function addThousandsSeparators(numStr: string): string {
  const parts = numStr.split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts.join('.');
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000_000) {
    return `${addThousandsSeparators((value / 1_000_000_000).toFixed(1))}B`;
  }
  if (value >= 1_000_000) {
    return `${addThousandsSeparators((value / 1_000_000).toFixed(1))}M`;
  }
  if (value >= 1_000) {
    return `${addThousandsSeparators((value / 1_000).toFixed(1))}K`;
  }
  return String(Math.round(value));
}

function providerDisplayName(state: Pick<ProviderUsageState, 'provider'>, formatOptions?: FormatOptions): string {
  return formatOptions?.normalizedSources?.[state.provider]?.label ?? (state.provider === 'claude' ? 'Claude' : 'Codex');
}

function formatCostShort(costUsd: number): string {
  if (costUsd >= 1) return `$${addThousandsSeparators(costUsd.toFixed(2))}`;
  if (costUsd >= 0.01) return `¢${(costUsd * 100).toFixed(1)}`;
  return '&lt;¢1';
}

function formatQuotaSummaryLines(state: ProviderUsageState, options: FormatOptions): string[] {
  // Convention: quota tables use blank/invisible headers; model/API-estimate tables use visible headers.
  const rows = [
    '|  |  |  |  |  |  |',
    '|:---|:---:|---:|:---:|:---|:---|',
    formatQuotaWindowRow('7d', state.sevenDay, options)
  ];

  rows.push(formatQuotaWindowRow('5h', state.fiveHour, options));

  for (const meter of state.meters ?? []) {
    if (isStatusBarMeterVisible(state, meter)) {
      rows.push(formatQuotaWindowRow(meter.label, meter.window, options));
    }
  }

  return rows;
}

function formatQuotaWindowRow(
  label: string,
  window: LimitWindow | undefined,
  options: FormatOptions
): string {
  const value = window;
  label = escapeLabel(label);
  if (!value || value.usedPercentage === undefined) {
    return `| ${label} | ${quotaIndicatorForRemaining(undefined, true)} | — | | — | |`;
  }

  const used = clamp(value.usedPercentage, 0, 100);
  const remaining = clamp(100 - used, 0, 100);
  const severity = windowSeverity(value);
  const emoji = quotaIndicatorForRemaining(remaining);
  const pct = formatWindowPercent(remaining, true, true);
  const bar = renderProgressBarColored(remaining, severity);
  const countdown = formatTableCountdown(value.resetsAtEpochSeconds);
  const resetTime = formatTableResetTime(value.resetsAtEpochSeconds);

  return `| ${label} | ${emoji} | **${pct}** | ${bar} | ${countdown} | ${resetTime} |`;
}

function formatTableCountdown(epochSeconds: number | undefined): string {
  if (!epochSeconds) {
    return '—';
  }

  const diff = epochSeconds * 1000 - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) {
    return 'now';
  }

  return `**${formatCountdown(epochSeconds)}**`;
}

function formatTableResetTime(epochSeconds: number | undefined): string {
  if (!epochSeconds) {
    return '';
  }

  const ms = epochSeconds * 1000;
  const diff = ms - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) {
    return '';
  }

  return formatResetTime(epochSeconds);
}


function formatWindowPercent(value: number, showPercentSymbol: boolean, preserveTinyPositive: boolean): string {
  if (preserveTinyPositive && value > 0 && Math.round(value) === 0) {
    return showPercentSymbol ? '<1%' : '<1';
  }

  return `${Math.round(value)}${showPercentSymbol ? '%' : ''}`;
}

function hasUsableQuota(state: ProviderUsageState): boolean {
  return isUsableWindow(state.fiveHour) || isUsableWindow(state.sevenDay)
    || (state.meters ?? []).some(meter => isStatusBarMeterVisible(state, meter));
}

function isUsableWindow(window: LimitWindow | undefined): boolean {
  return window?.usedPercentage !== undefined;
}

/** True for the Claude extra usage meter specifically (normalized id or label); other providers' meters are not affected. */
function isClaudeExtraUsageMeter(state: ProviderUsageState, meter: UsageMeter): boolean {
  if (state.provider !== 'claude') {
    return false;
  }
  const id = normalizeStatusMeterId(meter.id);
  const label = normalizeStatusMeterLabel(meter.label);
  return id === 'extra-usage' || label === 'extra usage';
}

function isStatusBarMeterVisible(state: ProviderUsageState, meter: UsageMeter): boolean {
  if (!isUsableWindow(meter.window)) {
    return false;
  }
  if (!isClaudeExtraUsageMeter(state, meter)) {
    return true;
  }
  const used = meter.window.usedPercentage ?? 0;
  const remaining = 100 - used;
  return used > 0 && remaining > 0;
}

function normalizeStatusMeterId(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function normalizeStatusMeterLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function formatSharedDetails(states: ProviderUsageState[], options: FormatOptions): string[] {
  const details = [`- Source: ${formatSourceSummary(states)}`];
  const freshness = formatQuotaFreshnessSummary(states, options);
  if (freshness) {
    details.push(`- Freshness: ${freshness}`);
  }
  const updated = formatMostRecentTime(states);
  if (updated) {
    details.push(`- Updated: ${updated}`);
  }

  const nextRefresh = formatNextRefresh(states);
  if (nextRefresh) {
    details.push(`- Next refresh: ${nextRefresh}`);
  }

  const nextResetRefresh = formatNextResetRefresh(options.nextResetRefreshEpochMs);
  if (nextResetRefresh) {
    details.push(`- Next reset refresh: ${nextResetRefresh}`);
  }

  const status = formatStatusSummary(states);
  if (status) {
    details.push(`- Status: ${status}`);
  }

  const note = formatNotesLine(states, options);
  if (note) {
    details.push(note);
  }

  return details;
}

function formatNotesLine(states: ProviderUsageState[], options: FormatOptions): string | undefined {
  const parts: string[] = [];
  const expired = formatExpiredFallbackNote(states);
  if (expired) parts.push(expired);
  const fallback = formatAuthenticatedFallbackNote(states);
  if (fallback) parts.push(fallback);
  const ignored = formatIgnoredQuotaSource(states);
  if (ignored) parts.push(ignored);
  const blocked = formatFiveHourBlockedNote(states, options);
  if (blocked) parts.push(blocked);
  if (parts.length === 0) return undefined;
  return `- Note: ${parts.join('; ')}`;
}

function formatFiveHourBlockedNote(states: ProviderUsageState[], _options: FormatOptions): string | undefined {
  for (const state of states) {
    if (!state.sevenDay || state.sevenDay.usedPercentage === undefined) continue;
    const sevenDayRemaining = 100 - clamp(state.sevenDay.usedPercentage, 0, 100);
    if (sevenDayRemaining <= STATUS_EMPTY_THRESHOLD) {
      return '7d quota nearly exhausted; actual 5h availability may be limited';
    }
  }
  return undefined;
}

function formatSourceSummary(states: ProviderUsageState[]): string {
  const normalized = unique(
    states.flatMap(state => quotaSourceLabels(state)).map(entry => normalizeSourceSummary(entry))
  );
  if (normalized.length === 0) {
    return 'unknown';
  }
  if (normalized.length === 1) {
    return normalized[0];
  }
  return 'mixed sources';
}

function formatMostRecentTime(states: ProviderUsageState[]): string | undefined {
  const epochMs = Math.max(
    ...states.flatMap(state => [
      state.sevenDay?.sourceUpdatedEpochMs ?? 0,
      state.fiveHour?.sourceUpdatedEpochMs ?? 0,
      state.lastUpdatedEpochMs ?? 0
    ])
  );
  return epochMs > 0 ? formatClockTime(epochMs) : undefined;
}

function formatNextRefresh(states: ProviderUsageState[]): string | undefined {
  const candidates = states
    .map(state => state.nextAuthenticatedRefreshEpochMs)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  if (candidates.length > 0) {
    return formatClockTime(Math.min(...candidates));
  }
  return undefined;
}

function formatNextResetRefresh(epochMs: number | undefined): string | undefined {
  if (!epochMs || !Number.isFinite(epochMs)) {
    return undefined;
  }
  const date = new Date(epochMs);
  if (Number.isNaN(date.valueOf())) {
    return undefined;
  }

  return `${formatClockTime(epochMs)} (${formatRelativeTime(epochMs / 1000) ?? 'now'})`;
}

function formatStatusSummary(states: ProviderUsageState[]): string | undefined {
  const noteworthy = unique(
    states
      .map(state => summarizeProviderStatus(state))
      .filter((value): value is string => Boolean(value))
  );

  if (noteworthy.length === 0) {
    return undefined;
  }
  if (noteworthy.length === 1) {
    return noteworthy[0];
  }
  return 'mixed';
}

function summarizeProviderStatus(state: ProviderUsageState): string | undefined {
  const incident = providerIncident(state);
  if (incident) {
    return formatProviderIncident(incident);
  }
  if (state.stale) {
    return 'stale snapshot';
  }
  if (!state.fiveHour && !state.sevenDay && !(state.meters ?? []).some(meter => isStatusBarMeterVisible(state, meter))) {
    return 'quota unavailable';
  }
  return undefined;
}

function formatQuotaFreshnessSummary(states: ProviderUsageState[], options: FormatOptions): string | undefined {
  const labels = unique(
    states
      .flatMap(state =>
        [state.sevenDay, state.fiveHour, ...(state.meters ?? [])
          .filter(meter => isStatusBarMeterVisible(state, meter))
          .map(meter => meter.window)]
          .filter(isUsableWindow)
          .map(window => formatFreshnessLabel(derivePresentableQuotaWindowState(state, window, options).freshness))
      )
      .filter((value): value is string => Boolean(value))
  );

  if (labels.length === 0) {
    return undefined;
  }
  if (labels.length === 1) {
    return labels[0];
  }
  return 'mixed';
}

function quotaFreshnessForWindow(
  state: ProviderUsageState,
  window: LimitWindow | undefined
): PresentableQuotaFreshness {
  if (!window || window.usedPercentage === undefined) {
    return 'unknown';
  }

  switch (window.sourceKind) {
    case 'authenticated':
      return state.stale ? 'cached' : 'live';
    case 'cache':
      return 'cached';
    case 'statusLine':
    case 'hook':
    case 'localSession':
      return state.stale ? 'stale' : 'local';
    case 'stale':
      return 'stale';
    default:
      return state.stale ? 'stale' : 'unknown';
  }
}

function authenticatedWindowStateFor(
  state: ProviderUsageState,
  window: LimitWindow | undefined
): AuthenticatedQuotaWindowState | undefined {
  if (!window || !isAuthenticatedDerivedWindow(window)) {
    return undefined;
  }
  if (window === state.fiveHour) {
    return state.authenticatedWindows?.fiveHour;
  }
  if (window === state.sevenDay) {
    return state.authenticatedWindows?.sevenDay;
  }
  return undefined;
}

function presentableFreshness(availability: AuthenticatedQuotaWindowAvailability): PresentableQuotaFreshness {
  switch (availability) {
    case 'live':
    case 'cached':
    case 'stale':
    case 'unavailable':
      return availability;
    default:
      return 'unknown';
  }
}

function authenticatedWindowAvailabilityForPresentation(
  state: ProviderUsageState,
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState
): AuthenticatedQuotaWindowAvailability {
  const lastLiveEpochMs = authenticatedWindow.lastLiveEpochMs ?? window?.sourceUpdatedEpochMs;
  if (lastLiveEpochMs !== undefined) {
    if (isStale(lastLiveEpochMs)) {
      return 'stale';
    }
    if (window?.sourceKind === 'authenticated'
        && authenticatedWindow.observation === 'valid'
        && state.authenticatedStatus === 'success') {
      return 'live';
    }
    return authenticatedWindow.availability === 'live' ? 'live' : 'cached';
  }
  return authenticatedWindow.observation === 'valid' ? 'stale' : authenticatedWindow.availability;
}

function hasActionableLocalQuotaIssue(state: ProviderUsageState): boolean {
  if (hasActionableLocalQuotaWindowIssue(state, state.sevenDay, '7d')
      || hasActionableLocalQuotaWindowIssue(state, state.fiveHour, '5h')) return true;

  return state.authenticatedStatus === 'auth_expired'
    || state.authenticatedStatus === 'network_error'
    || state.authenticatedStatus === 'http_error'
    || state.authenticatedStatus === 'parse_error'
    || state.authenticatedStatus === 'backoff';
}

function hasActionableLocalQuotaWindowIssue(state: ProviderUsageState, window: LimitWindow | undefined, label?: string): boolean {
  const authenticatedWindow = authenticatedWindowStateFor(state, window)
    ?? authenticatedWindowStateForLabel(state, label);
  return Boolean(authenticatedWindow && authenticatedWindow.observation !== 'valid');
}

function authenticatedWindowStateForLabel(
  state: ProviderUsageState,
  label: string | undefined
): AuthenticatedQuotaWindowState | undefined {
  if (label === '5h') {
    return state.fiveHour && !isAuthenticatedDerivedWindow(state.fiveHour)
      ? undefined
      : state.authenticatedWindows?.fiveHour;
  }
  if (label === '7d') {
    return state.sevenDay && !isAuthenticatedDerivedWindow(state.sevenDay)
      ? undefined
      : state.authenticatedWindows?.sevenDay;
  }
  return undefined;
}

function isAuthenticatedDerivedWindow(window: LimitWindow): boolean {
  return window.sourceKind === 'authenticated'
    || window.sourceKind === 'cache'
    || window.sourceKind === 'stale';
}

function formatFreshnessLabel(freshness: PresentableQuotaFreshness): string | undefined {
  switch (freshness) {
    case 'live':
      return 'live';
    case 'cached':
      return 'cached';
    case 'local':
      return 'local';
    case 'stale':
      return 'stale';
    default:
      return undefined;
  }
}

function providerIncident(state: ProviderUsageState): PresentableQuotaIncident | undefined {
  switch (state.authenticatedStatus) {
    case 'auth_expired':
    case 'network_error':
    case 'http_error':
    case 'parse_error':
    case 'backoff':
    case 'disabled':
    case 'not_configured':
      return state.authenticatedStatus;
    default:
      break;
  }

  return state.error ? 'provider_error' : undefined;
}

function formatProviderIncident(incident: PresentableQuotaIncident): string {
  switch (incident) {
    case 'auth_expired':
      return 'auth expired';
    case 'network_error':
      return 'network error';
    case 'http_error':
      return 'HTTP error';
    case 'parse_error':
      return 'parse error';
    case 'backoff':
      return 'refresh backoff';
    case 'disabled':
      return 'provider disabled';
    case 'not_configured':
      return 'provider not configured';
    default:
      return 'provider error';
  }
}

function formatAuthenticatedFallbackNote(states: ProviderUsageState[]): string | undefined {
  const notes = unique(
    states
      .map(state => authenticatedFallbackNote(state))
      .filter((value): value is string => Boolean(value))
  );
  if (notes.length === 0) {
    return undefined;
  }
  if (notes.length === 1) {
    return notes[0];
  }
  return 'Live refresh failed; using last known quota';
}

function formatExpiredFallbackNote(states: ProviderUsageState[]): string | undefined {
  const windows = states.flatMap(state => expiredFallbackWindowLabels(state));
  if (windows.length === 0) {
    return undefined;
  }

  return `Expired cached fallback shown for ${unique(windows).join(', ')}; waiting for post-reset quota data.`;
}

function expiredFallbackWindowLabels(state: ProviderUsageState): string[] {
  const provider = state.provider === 'claude' ? 'Claude' : 'Codex';
  return [
    { label: '7d', window: state.sevenDay },
    { label: '5h', window: state.fiveHour },
    ...(state.meters ?? [])
      .filter(meter => isStatusBarMeterVisible(state, meter))
      .map(meter => ({ label: meter.label, window: meter.window }))
  ]
    .filter(item => isExpiredFallbackWindow(item.window))
    .map(item => `${provider} ${item.label}`);
}

function isExpiredFallbackWindow(window: LimitWindow | undefined): boolean {
  if (!window || (window.sourceKind !== 'cache' && window.sourceKind !== 'stale')) {
    return false;
  }
  const reset = window.resetsAtEpochSeconds;
  if (typeof reset !== 'number' || !Number.isFinite(reset) || reset <= 0) {
    return false;
  }
  return reset * 1000 + RESET_EXPIRY_GRACE_MS < Date.now();
}

function authenticatedFallbackNote(state: ProviderUsageState): string | undefined {
  if (!state.authenticatedStatus || ['success', 'disabled', 'skipped', 'not_configured'].includes(state.authenticatedStatus)) {
    return undefined;
  }
  if (!hasUsableQuota(state)) {
    return undefined;
  }
  if (state.authenticatedStatus === 'backoff') {
    return `Auth refresh in backoff; showing ${fallbackQuotaDescription(state)}`;
  }
  if (state.authenticatedStatus === 'auth_expired') {
    return 'Auth expired; showing last known quota';
  }
  return `Live refresh failed; using ${fallbackQuotaDescription(state)}`;
}

function fallbackQuotaDescription(state: ProviderUsageState): string {
  if (expiredFallbackWindowLabels(state).length > 0) {
    return 'expired cached quota';
  }
  const sourceKinds = unique(
    [
      state.fiveHour?.sourceKind,
      state.sevenDay?.sourceKind,
      ...(state.meters ?? [])
        .filter(meter => isStatusBarMeterVisible(state, meter))
        .map(meter => meter.window.sourceKind)
    ].filter((value): value is QuotaSourceKind => Boolean(value))
  );
  if (sourceKinds.includes('cache')) {
    return 'cached quota';
  }
  if (sourceKinds.every(kind => kind === 'localSession' || kind === 'statusLine' || kind === 'hook')) {
    return 'local quota';
  }
  return 'last known quota';
}


function formatResetTime(epochSeconds: number | undefined): string {
  if (!epochSeconds) {
    return 'time unknown';
  }

  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.valueOf())) {
    return 'time unknown';
  }

  return isSameLocalDay(date, new Date())
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function isSameLocalDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.valueOf())
    ? 'unknown'
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function normalizeSourceSummary({ label, kind }: { label: string; kind?: QuotaSourceKind }): string {
  if (kind) {
    switch (kind) {
      case 'authenticated': return 'live authenticated refresh';
      case 'statusLine':
      case 'hook': return 'local bridge snapshot';
      case 'localSession': return 'local session snapshot';
      case 'cache': return 'cached quota snapshot';
      case 'stale': return 'stale local snapshot';
      default: return escapeMarkdownHtml(label || 'unknown');
    }
  }
  // Legacy fallback: substring inference on label string
  const value = (label ?? '').toLowerCase();
  if (!value) {
    return 'unknown';
  }
  if (value.includes('authenticated')) {
    return value.includes('stale') ? 'stale cached authenticated quota' : 'live authenticated refresh';
  }
  if (value.includes('session')) {
    return 'local session snapshot';
  }
  if (value.includes('bridge')) {
    return 'local bridge snapshot';
  }
  if (value.includes('cache')) {
    return 'cached quota snapshot';
  }
  if (value.includes('local')) {
    return 'local state';
  }
  return escapeMarkdownHtml(label ?? 'unknown');
}

function quotaSourceLabels(state: ProviderUsageState): { label: string; kind?: QuotaSourceKind }[] {
  const windows = [state.sevenDay, state.fiveHour, ...(state.meters ?? [])
    .filter(meter => isStatusBarMeterVisible(state, meter))
    .map(meter => meter.window)]
    .filter((w): w is LimitWindow & { sourceLabel: string } => Boolean(w?.sourceLabel));
  if (windows.length > 0) {
    const seen = new Set<string>();
    return windows.filter(w => {
      if (seen.has(w.sourceLabel)) return false;
      seen.add(w.sourceLabel);
      return true;
    }).map(w => ({ label: w.sourceLabel, kind: w.sourceKind }));
  }
  return [{ label: state.source ?? 'unknown', kind: state.sourceKind }];
}

function formatIgnoredQuotaSource(states: ProviderUsageState[]): string | undefined {
  const ignored = unique(
    states
      .map(state => state.ignoredQuotaSource)
      .filter((value): value is string => Boolean(value))
      .map(escapeMarkdownHtml)
  );
  if (ignored.length === 0) {
    return undefined;
  }
  if (ignored.length === 1) {
    return ignored[0];
  }
  return 'Lower-authority quota snapshots ignored';
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function joinStatusParts(parts: Array<string | undefined>): string {
  return parts.filter((value): value is string => Boolean(value)).join(' ');
}

function formatSourceInline(state: ProviderUsageState): string {
  const kind = state.sourceKind;
  if (kind) {
    if (kind === 'authenticated') return '@live';
    if (kind === 'localSession') return '@session';
    if (kind === 'statusLine' || kind === 'hook') return '@bridge';
    if (kind === 'cache' || kind === 'stale') return '@cache';
    return '';
  }
  // Legacy fallback: substring inference on state.source
  const source = (state.source ?? '').toLowerCase();
  if (source.includes('authenticated')) return '@live';
  if (source.includes('session')) return '@session';
  if (source.includes('bridge')) return '@bridge';
  if (source.includes('cache')) return '@cache';
  if (source.includes('local')) return '@device';
  return '';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function escapeMarkdownHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

interface ResolvedDisplayParts {
  showEmoji: boolean;
  showProviderNames: boolean;
  showFiveHour: boolean;
  showSevenDay: boolean;
  sevenDayFirst: boolean;
  showPercentSymbol: boolean;
  showCountdownInline: boolean;
  showSourceInline: boolean;
  showStaleInline: boolean;
  providerNameStyle: 'short' | 'full';
  showWindowLabels: boolean;
  showWindowEmoji: boolean;
  countdownBeforeValue: boolean;
  windowSeparator: string;
}
