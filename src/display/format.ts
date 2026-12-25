import {
  AuthenticatedQuotaWindowAvailability,
  AuthenticatedQuotaWindowKey,
  AuthenticatedQuotaWindowState,
  DisplayMode,
  LimitWindow,
  OpenAiCredits,
  ProviderName,
  ProviderUsageState,
  SourceConfigEntry,
  UsageMeter,
  defaultProviderLabel,
  defaultProviderShortLabel
} from '../types';
import { formatCountdown, formatAgeLabel, isStale } from '../usageTime';
import { applyMeterVisibility, isExtraUsageMeter, MeterVisibilityPolicy } from './meterVisibility';
import { classifyTimestampFreshness, resolveAuthenticatedWindowAvailability } from '../quota/freshness';
import { describeQuotaFailure, quotaFailureFromState } from '../quota/failureCause';
import { evaluatePrimaryHealth, missingPrimaryNote, PRIMARY_LABELS, type PrimaryQuotaHealth, type PrimaryWindowReading } from '../quota/primaryHealth';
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

/** In summary density, a source collapses to its indicator dot when both primary windows are known, fresh and keep at least this much. */
export { PRIMARY_HEALTHY_REMAINING_PERCENT as SUMMARY_HEALTHY_REMAINING_PERCENT } from '../quota/primaryHealth';

export interface PresentableQuotaWindowState {
  value: LimitWindow | undefined;
  severity: PresentableQuotaSeverity;
  freshness: PresentableQuotaFreshness;
}

/** Windows that were read at their own time. Without it, the age of the snapshot covers both. */
export type OwnWindowTimes = Partial<Record<AuthenticatedQuotaWindowKey, { observedAtEpochMs: number; stale: boolean }>>;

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
  windowTimes?: OwnWindowTimes;
  /** The one expected window without a value. Not set when neither window has one. */
  missingWindow?: AuthenticatedQuotaWindowKey;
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
      : quotaFreshnessForWindow(state, value)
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
  const health = evaluatePrimaryHealth(primaryReadings(state));
  const label = formatProviderLabel(state, resolved, options);
  const common = {
    provider: state.provider,
    tooltip: formatProviderTooltip(state, options),
    severity: health.worst ? remainingSeverity(health.worst.remainingPercent) : 'normal' as StatusSeverity
  };
  // A collapsed dot carries no credits: detail lives in the tooltip.
  const credits = formatCreditSuffix(state.provider === 'codex' ? state.openAiCredits : undefined, options.displayMode, options.compactShowCredits);
  if (options.displayMode === 'summary') {
    const summary = formatSummarySegment(label, health, options.statusMode);
    return {
      ...common,
      text: summary.text + formatExtraUsageSuffix(state, options) + (summary.collapsed ? '' : credits),
      ...(summary.collapsed ? { summaryCollapsed: true } : {})
    };
  }
  const windows = formatProviderWindows(state, options, resolved, health);
  const sourceTag = resolved.showSourceInline ? formatSourceInline(state) : '';
  const inlineSource = sourceTag ? ` ${sourceTag}` : '';
  const shown = windows.join(resolved.windowSeparator);
  return { ...common, text: `${label} ${shown}${inlineSource}`.trim() + credits };
}

function primaryReadings(state: ProviderUsageState): PrimaryWindowReading[] {
  return (['sevenDay', 'fiveHour'] as const).map(key => {
    const window = state[key];
    const observation = state.authenticatedWindows?.[key]?.observation;
    return {
      key,
      ...(window?.usedPercentage !== undefined ? { remainingPercent: 100 - window.usedPercentage } : {}),
      stale: window ? isStaleReading(window, state) : false,
      expected: observation !== 'unsupported' && observation !== 'disabled',
      ...(window?.resetsAtEpochSeconds !== undefined ? { resetsAtEpochSeconds: window.resetsAtEpochSeconds } : {})
    };
  });
}

/**
 * Summary density: one segment per source. A healthy, fresh and complete source collapses to its
 * indicator dot. Anything else keeps its worst window's detail and says which window is missing, so
 * nothing reads as healthier, fresher or more complete than it is. Shared by local and imported sources.
 */
export function formatSummarySegment(
  label: string,
  health: PrimaryQuotaHealth,
  statusMode: FormatOptions['statusMode'] = 'remaining'
): { text: string; collapsed: boolean } {
  const { worst } = health;
  if (!worst) {
    return { text: `${label} unavailable`, collapsed: false };
  }
  const indicator = quotaIndicatorForRemaining(worst.remainingPercent);
  if (health.collapsible) {
    return { text: `${label} ${indicator}`, collapsed: true };
  }
  const shown = statusMode === 'remaining' ? worst.remainingPercent : 100 - worst.remainingPercent;
  const value = formatWindowPercent(shown, true, statusMode === 'remaining');
  const reading = joinStatusParts([label, formatInlineReset(worst.resetsAtEpochSeconds, true, true), `${indicator}${value}${health.stale ? STALE_MARK : ''}`]);
  const missing = missingPrimaryNote(health);
  return { text: missing ? `${reading} \u00B7 ${missing}` : reading, collapsed: false };
}

/** Extra usage is money beyond the subscription, so it is stated beside the health dot and never colors it. */
function formatExtraUsageSuffix(state: ProviderUsageState, options: FormatOptions): string {
  const meter = options.compactShowExtraUsage === false
    ? undefined
    : (state.meters ?? []).find(entry => isClaudeExtraUsageMeter(state, entry) && isStatusBarMeterVisible(state, entry));
  if (!meter) {
    return '';
  }
  const used = clamp(meter.window.usedPercentage as number, 0, 100);
  const shown = options.statusMode === 'remaining' ? 100 - used : used;
  const staleMark = isStaleReading(meter.window, state) ? STALE_MARK : '';
  return ` \u00B7 Extra ${formatWindowPercent(shown, true, options.statusMode === 'remaining')}${staleMark}`;
}

function resolveDisplayParts(options: FormatOptions): ResolvedDisplayParts {
  switch (options.displayMode) {
    case 'compact':
    // Summary builds its own segment and only takes the label style from here.
    case 'summary':
      return {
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
    case 'standard':
    default:
      return {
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
    return sources?.[state.provider]?.label ?? defaultProviderLabel(state.provider);
  }
  return sources?.[state.provider]?.shortLabel ?? defaultProviderShortLabel(state.provider);
}

function formatProviderWindows(
  state: ProviderUsageState,
  options: FormatOptions,
  resolved: ResolvedDisplayParts,
  health: PrimaryQuotaHealth
): string[] {
  const shown = getDisplayedWindows(state, resolved, options).flatMap(({ key, label, value }) => {
    if (isUsableWindow(value)) return [formatWindow(label, value, options, resolved, state)];
    return key && health.worst && health.missing.includes(key) ? [formatMissingWindow(key, options.displayMode)] : [];
  });
  return health.worst ? shown : ['unavailable', ...shown];
}

/** Stands where the percentage would be when a source reports only its other window. */
export function formatMissingWindow(key: AuthenticatedQuotaWindowKey, displayMode: DisplayMode): string {
  return `${PRIMARY_LABELS[key]} ${displayMode === 'compact' ? '?' : 'missing'}`;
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
  const authenticatedWindow = state ? authenticatedWindowStateFor(state, window) : undefined;
  const isAuthenticated = Boolean(
    authenticatedWindow
    || window.sourceKind === 'authenticated'
    || window.sourceKind === 'cache'
  );
  const updated = isAuthenticated
    ? (authenticatedWindow?.lastLiveEpochMs ?? window.sourceUpdatedEpochMs)
    : (window.sourceUpdatedEpochMs ?? state?.lastUpdatedEpochMs);
  if (window.synthesized === true || window.sourceKind === 'stale' || (!isAuthenticated && state?.stale === true)) {
    return true;
  }
  if (updated === undefined) {
    return isAuthenticated && authenticatedWindow?.observation === 'valid';
  }
  return classifyTimestampFreshness(updated, { kind: 'quota-window' }).status !== 'healthy';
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

  lines.push(...formatFailureLines(states, options));
  lines.push(...formatMissingWindowLines([
    ...states.map(state => {
      const health = evaluatePrimaryHealth(primaryReadings(state));
      return { label: providerDisplayName(state, options), missingWindow: health.worst ? health.missing[0] : undefined, noneReported: state.authenticatedStatus === 'success' && !health.worst && health.missing.length > 0 };
    }),
    ...(remoteRows ?? [])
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

/** One paragraph per source whose last live refresh failed, naming the reason. */
function formatFailureLines(states: ProviderUsageState[], options: FormatOptions): string[] {
  return states.flatMap(state => {
    const failure = quotaFailureFromState(state);
    if (!failure) {
      return [];
    }
    const { label, detail } = describeQuotaFailure(failure, state.provider);
    return ['', `${escapeLabel(providerDisplayName(state, options))}: ${label}. ${detail}`];
  });
}

/** Explains each window the status bar marks as missing, and a source that reads "unavailable" although its check succeeded. */
function formatMissingWindowLines(sources: Array<{ label: string; missingWindow?: AuthenticatedQuotaWindowKey; noneReported?: boolean }>): string[] {
  return sources.flatMap(({ label, missingWindow, noneReported }) => {
    if (noneReported) return ['', `${escapeLabel(label)}: unavailable. The latest check succeeded but reported no usable 7d or 5h value.`];
    if (!missingWindow) return [];
    const missing = PRIMARY_LABELS[missingWindow];
    const known = PRIMARY_LABELS[missingWindow === 'sevenDay' ? 'fiveHour' : 'sevenDay'];
    return ['', `${escapeLabel(label)}: ${missing} missing. No current ${missing} value is known, so only the ${known} allowance is shown.`];
  });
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
        ? [`${escapeLabel(providerDisplayName(state, options))} ${formatAgeLabel(epochMs)} ago${isStale(epochMs) ? ` ${STALE_MARK}` : ''}${olderWindowNote(state)}`]
        : [];
    }),
    ...(remoteRows ?? []).flatMap(row => row.snapshotAgeLabel
      ? [`${escapeLabel(row.label)} ${row.snapshotAgeLabel}${row.snapshotAgeLabel === 'just now' ? '' : ' ago'}${row.stale ? ` ${STALE_MARK}` : ''}${remoteOlderWindowNote(row.windowTimes)}`]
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
        row.windowTimes?.sevenDay?.stale ?? row.stale
      ));
      rows.push(formatCombinedRemoteQuotaRow(
        row.label,
        '5h',
        row.fiveHourRemainingPercent,
        row.fiveHourResetEpochSeconds,
        row.windowTimes?.fiveHour?.stale ?? row.stale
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
  stale: boolean
): string {
  label = escapeLabel(label);
  if (remainingPercent === undefined) {
    return `| ${label} | ${windowLabel} | ${quotaIndicatorForRemaining(undefined, true)} | — | | — | |`;
  }
  const clamped = clamp(remainingPercent, 0, 100);
  const severity = remainingSeverity(clamped);
  const emoji = quotaIndicatorForRemaining(clamped);
  const pct = formatWindowPercent(clamped, true, true) + (stale ? STALE_MARK : '');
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
  const pct = formatWindowPercent(remaining, true, true) + (isStaleReading(value, state) ? STALE_MARK : '');
  const bar = renderProgressBarColored(remaining, severity);
  const countdown = formatTableCountdown(value.resetsAtEpochSeconds);
  const resetTime = formatTableResetTime(value.resetsAtEpochSeconds);

  return `| ${provider} | ${label} | ${emoji} | **${pct}** | ${bar} | ${countdown} | ${resetTime} |`;
}

function formatProviderTooltip(state: ProviderUsageState, options: FormatOptions): string {
  const label = options.normalizedSources?.[state.provider]?.label ?? defaultProviderLabel(state.provider);
  const lines = [`## ${escapeLabel(label)} Quota`, '', ...formatQuotaSummaryLines(state)];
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
  windowTimes?: OwnWindowTimes;
}

export function formatRemoteProviderTooltip(input: RemoteProviderTooltipInput): string {
  const lines: string[] = [`## ${escapeLabel(input.label)} Quota`];
  const provenance = (key: AuthenticatedQuotaWindowKey) => ({
    sourceKind: input.windowTimes?.[key]?.stale ?? input.stale ? 'stale' as const : 'cache' as const,
    sourceUpdatedEpochMs: input.windowTimes?.[key]?.observedAtEpochMs ?? input.snapshotEpochMs
  });

  const fakeState: ProviderUsageState = {
    provider: input.provider,
    source: input.stale ? 'stale snapshot' : 'snapshot',
    lastUpdatedEpochMs: input.snapshotEpochMs,
    sevenDay: input.sevenDayRemainingPercent !== undefined ? {
      usedPercentage: 100 - input.sevenDayRemainingPercent,
      resetsAtEpochSeconds: input.sevenDayResetEpochSeconds,
      ...provenance('sevenDay')
    } : undefined,
    fiveHour: input.fiveHourRemainingPercent !== undefined ? {
      usedPercentage: 100 - input.fiveHourRemainingPercent,
      resetsAtEpochSeconds: input.fiveHourResetEpochSeconds,
      ...provenance('fiveHour')
    } : undefined
  };

  lines.push('', ...formatQuotaSummaryLines(fakeState));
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
      .map(meter => meter.window.sourceUpdatedEpochMs ?? state.lastUpdatedEpochMs ?? 0)
  );
}

function formatFreshnessLine(states: ProviderUsageState[]): string | undefined {
  const epochMs = Math.max(...states.map(newestReadingEpochMs));
  if (!epochMs || epochMs <= 0) {
    return undefined;
  }

  return `Updated ${formatAgeLabel(epochMs)} ago${states.map(olderWindowNote).join('')}`;
}

/** The age of a subscription window that is old although the source also has a newer reading. */
function olderWindowNote(state: ProviderUsageState): string {
  const reading = (window: LimitWindow | undefined) => window?.sourceUpdatedEpochMs === undefined
    ? undefined
    : { observedAtEpochMs: window.sourceUpdatedEpochMs, stale: isStaleReading(window, state) };
  return describeOlderWindows({ sevenDay: reading(state.sevenDay), fiveHour: reading(state.fiveHour) }, newestReadingEpochMs(state));
}

function remoteOlderWindowNote(times: OwnWindowTimes = {}): string {
  return describeOlderWindows(times, Math.max(...Object.values(times).map(time => time.observedAtEpochMs)));
}

function describeOlderWindows(times: OwnWindowTimes, newestEpochMs: number): string {
  const older = ([['7d', times.sevenDay], ['5h', times.fiveHour]] as const).flatMap(([label, time]) =>
    time?.stale && time.observedAtEpochMs < newestEpochMs ? [`${label} ${formatAgeLabel(time.observedAtEpochMs)} ago`] : []);
  return older.length > 0 ? ` (${older.join(', ')})` : '';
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
  return formatOptions?.normalizedSources?.[state.provider]?.label ?? defaultProviderLabel(state.provider);
}

function formatQuotaSummaryLines(state: ProviderUsageState): string[] {
  // Convention: quota tables use blank/invisible headers; model/API-estimate tables use visible headers.
  const rows = [
    '|  |  |  |  |  |  |',
    '|:---|:---:|---:|:---:|:---|:---|',
    formatQuotaWindowRow('7d', state.sevenDay, state)
  ];

  rows.push(formatQuotaWindowRow('5h', state.fiveHour, state));

  for (const meter of state.meters ?? []) {
    if (isStatusBarMeterVisible(state, meter)) {
      rows.push(formatQuotaWindowRow(meter.label, meter.window, state));
    }
  }

  return rows;
}

function formatQuotaWindowRow(
  label: string,
  window: LimitWindow | undefined,
  state: ProviderUsageState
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
  const pct = formatWindowPercent(remaining, true, true) + (isStaleReading(value, state) ? STALE_MARK : '');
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

function isUsableWindow(window: LimitWindow | undefined): boolean {
  return window?.usedPercentage !== undefined;
}

/** True for the Claude extra usage meter specifically (normalized id or label); other providers' meters are not affected. */
function isClaudeExtraUsageMeter(state: ProviderUsageState, meter: UsageMeter): boolean {
  return state.provider === 'claude' && isExtraUsageMeter(meter);
}

function isStatusBarMeterVisible(state: ProviderUsageState, meter: UsageMeter): boolean {
  if (!isUsableWindow(meter.window)) {
    return false;
  }
  if (!isClaudeExtraUsageMeter(state, meter)) {
    return true;
  }
  // Never used means there is nothing to say yet. Used up is worth saying.
  return (meter.window.usedPercentage ?? 0) > 0;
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
  const key = window === state.fiveHour ? 'fiveHour' : window === state.sevenDay ? 'sevenDay' : undefined;
  return resolveAuthenticatedWindowAvailability(state, window, authenticatedWindow, key);
}

function hasActionableLocalQuotaIssue(state: ProviderUsageState): boolean {
  return hasActionableLocalQuotaWindowIssue(state, state.sevenDay, '7d')
    || hasActionableLocalQuotaWindowIssue(state, state.fiveHour, '5h');
}

function hasActionableLocalQuotaWindowIssue(state: ProviderUsageState, window: LimitWindow | undefined, label?: string): boolean {
  const authenticatedWindow = authenticatedWindowStateFor(state, window)
    ?? authenticatedWindowStateForLabel(state, label);
  // An absent window has its own line, and one the account does not have is not a problem.
  return Boolean(authenticatedWindow && isUsableWindow(window) && !['valid', 'unsupported', 'disabled'].includes(authenticatedWindow.observation));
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

interface ResolvedDisplayParts {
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
