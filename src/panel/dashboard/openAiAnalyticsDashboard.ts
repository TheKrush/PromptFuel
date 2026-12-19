import type {
  OpenAiAnalyticsAttributionBreakdown,
  OpenAiAnalyticsAttributionDay,
  OpenAiAnalyticsClientRow,
  OpenAiAnalyticsDayRow,
  OpenAiAnalyticsEndpointResult,
  OpenAiAnalyticsFreshness,
  OpenAiAnalyticsSnapshot
} from '../../providers/openAiAnalytics';
import type { LimitWindow, ProviderUsageState } from '../../types';
import { formatCount } from './format';
import { formatAgeLabel, formatEpochSecondsToIso, isStale } from '../../usageTime';
import { quotaWindowIsFresh } from '../../quota/windowFreshness';

// Builds the render-ready view model for the OpenAI Analytics dashboard tab from a
// provider-reported snapshot. Everything here is presentation only: absolute counts,
// allowance percentages, relative attribution percentages, and credits stay four
// distinct kinds and are never converted into one another. Attribution dimensions
// are carried per dimension and never merged or summed.

export interface OpenAiAnalyticsMetricCard {
  key: string;
  label: string;
  value: string;
  detail?: string;
  detailLines?: string[];
  detailTooltip?: string;
  available: boolean;
}

export interface OpenAiAnalyticsClientRowView {
  client: string;
  label: string;
  /** Formatted cells; undefined renders as an em dash. */
  total?: string;
  input?: string;
  uncached?: string;
  cached?: string;
  output?: string;
  count?: string;
  hasTokens: boolean;
  chartValue?: number;
}

export interface OpenAiAnalyticsDailyPointView {
  dateKey: string;
  label: string;
  /** Numeric value for bar scaling (tokens or counts — one unit per section). */
  value: number;
  valueLabel: string;
  isEmpty: boolean;
  clients: Array<{ client: string; label: string; value: number; valueLabel: string }>;
}

export interface OpenAiAnalyticsAllowanceWindowView {
  label: string;
  usedPercent?: number;
  /** Rendered percent; may exceed 100 when the provider reports overage. */
  usedLabel: string;
  resetLabel?: string;
  observedLabel?: string;
  creditsLabel?: string;
}

export interface OpenAiAnalyticsAttributionEntryView {
  id: string;
  label: string;
  percent: number;
  percentLabel: string;
  /** Visual bar width, capped at 100. */
  barPercent: number;
}

export interface OpenAiAnalyticsAttributionBreakdownView {
  dimension: string;
  label: string;
  entries: OpenAiAnalyticsAttributionEntryView[];
  denominatorVerified: boolean;
}

export interface OpenAiAnalyticsAttributionDayView {
  dateKey: string;
  label: string;
  breakdowns: OpenAiAnalyticsAttributionBreakdownView[];
}

export interface OpenAiAnalyticsEndpointView {
  key: string;
  label: string;
  status: string;
  statusLabel: string;
  message?: string;
}

export interface OpenAiAnalyticsUsageSectionView {
  available: boolean;
  reason?: string;
  rows: OpenAiAnalyticsClientRowView[];
  /** "tokens" when token fields were reported, "count" otherwise. */
  unit: 'tokens' | 'count';
  totalLabel: string;
}

export interface OpenAiAnalyticsDailySectionView {
  available: boolean;
  reason?: string;
  points: OpenAiAnalyticsDailyPointView[];
  maxValue: number;
  totalLabel: string;
  activeDays: number;
}

export interface OpenAiAnalyticsAllowanceSectionView {
  available: boolean;
  reason?: string;
  windows: OpenAiAnalyticsAllowanceWindowView[];
}

export interface OpenAiAnalyticsAttributionSectionView {
  available: boolean;
  reason?: string;
  days: OpenAiAnalyticsAttributionDayView[];
  rangeBreakdowns: OpenAiAnalyticsAttributionBreakdownView[];
  /** Always shown: dimensions overlap, never tokens. Mentions daily shares only when days are present. */
  note: string;
}

export interface OpenAiAnalyticsDashboardModel {
  composition: Array<{ label: string; value: number; valueLabel: string }>;
  available: boolean;
  unavailableReason?: string;
  freshness: OpenAiAnalyticsFreshness;
  freshnessLabel: string;
  updatedLabel?: string;
  fetchedAtIso?: string;
  accountLabel?: string;
  rangeLabel?: string;
  rangeDays?: number;
  metadataLines: string[];
  cards: OpenAiAnalyticsMetricCard[];
  /** Absolute usage by client — sourced from daily-workspace-usage-counts (authoritative for absolute metrics). */
  clientsSection: OpenAiAnalyticsUsageSectionView;
  /** Endpoint-2 absolute rows when the provider reports them; never summed with clientsSection. */
  dailyByClientSection?: OpenAiAnalyticsUsageSectionView;
  dailySection: OpenAiAnalyticsDailySectionView;
  allowanceSection: OpenAiAnalyticsAllowanceSectionView;
  attributionSection: OpenAiAnalyticsAttributionSectionView;
  endpoints: OpenAiAnalyticsEndpointView[];
}

/**
 * PromptFuel's own Codex quota status (the authenticated live quota endpoint, or
 * its cached/local fallbacks). This — not plan_limit_history — is the source of
 * the current 5h/weekly allowance cards: the newest historical period is not
 * necessarily the active allowance window.
 */
export interface OpenAiAnalyticsLiveQuota {
  fiveHour?: LimitWindow;
  sevenDay?: LimitWindow;
}

export interface BuildOpenAiAnalyticsDashboardOptions {
  accountLabel?: string;
  /** Whether the Codex source (owner of the reused auth) is enabled. */
  codexEnabled: boolean;
  /** Current Codex quota status; when absent the current-allowance cards read Unavailable. */
  liveQuota?: OpenAiAnalyticsLiveQuota;
}

/** Extract the Codex current-quota windows from PromptFuel's provider states. */
export function liveQuotaFromProviderStates(
  states: ReadonlyArray<ProviderUsageState> | undefined
): OpenAiAnalyticsLiveQuota | undefined {
  const codex = states?.find(state => state.provider === 'codex');
  if (!codex || (!codex.fiveHour && !codex.sevenDay)) {
    return undefined;
  }
  const displayWindow = (key: 'fiveHour' | 'sevenDay', window: LimitWindow): LimitWindow => {
    if (quotaWindowIsFresh(codex, key, window)) { return { ...window, sourceKind: 'authenticated' }; }
    if (window.sourceKind === 'authenticated' || window.sourceKind === 'cache' || window.sourceKind === 'stale') {
      const lastLive = codex.authenticatedWindows?.[key]?.lastLiveEpochMs ?? window.sourceUpdatedEpochMs;
      return { ...window, sourceKind: window.sourceKind === 'stale' || isStale(lastLive) ? 'stale' : 'cache' };
    }
    return window;
  };
  return {
    ...(codex.fiveHour ? { fiveHour: displayWindow('fiveHour', codex.fiveHour) } : {}),
    ...(codex.sevenDay ? { sevenDay: displayWindow('sevenDay', codex.sevenDay) } : {})
  };
}

const FRESHNESS_LABELS: Record<OpenAiAnalyticsFreshness, string> = {
  live: 'Live',
  cached: 'Cached',
  stale: 'Stale',
  unavailable: 'Unavailable'
};

const ENDPOINT_LABELS: Record<string, string> = {
  planLimitHistory: 'Allowance history',
  dailyTokenUsage: 'Daily token usage',
  workspaceUsage: 'Workspace usage counts'
};

const ENDPOINT_STATUS_LABELS: Record<string, string> = {
  ok: 'OK',
  empty: 'No data',
  auth_expired: 'Auth expired',
  http_error: 'Provider error',
  network_error: 'Network error',
  parse_error: 'Unexpected response',
  disabled: 'Not fetched'
};

const ATTRIBUTION_NOTE =
  'Dimensions overlap and are never summed, and these values are not absolute tokens.';
const DAILY_ATTRIBUTION_NOTE = `Daily values are shares of the selected day. ${ATTRIBUTION_NOTE}`;
const REPORTED_ATTRIBUTION_NOTE = `Percentages are as reported by the provider. ${ATTRIBUTION_NOTE}`;

const NONE_LABEL = '—';

function formatPercentLabel(value: number): string {
  if (!Number.isFinite(value)) { return NONE_LABEL; }
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function formatDayLabel(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) { return dateKey; }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(date.getTime())) { return dateKey; }
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatResetLabel(resetsAtEpochSeconds: number | undefined): string | undefined {
  const iso = formatEpochSecondsToIso(resetsAtEpochSeconds);
  if (!iso) { return undefined; }
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) { return undefined; }
  return date.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function buildClientRowViews(rows: OpenAiAnalyticsClientRow[]): { views: OpenAiAnalyticsClientRowView[]; unit: 'tokens' | 'count' } {
  const unit: 'tokens' | 'count' = rows.some(row => row.totalTokens !== undefined || row.inputTokens !== undefined || row.outputTokens !== undefined)
    ? 'tokens'
    : 'count';
  const views = rows.map(row => ({
    client: row.client,
    label: row.label,
    hasTokens: unit === 'tokens',
    ...(row.totalTokens !== undefined ? { chartValue: row.totalTokens } : {}),
    ...(row.totalTokens !== undefined ? { total: formatCount(row.totalTokens) } : {}),
    ...(row.inputTokens !== undefined ? { input: formatCount(row.inputTokens) } : {}),
    ...(row.uncachedInputTokens !== undefined ? { uncached: formatCount(row.uncachedInputTokens) } : {}),
    ...(row.cachedInputTokens !== undefined ? { cached: formatCount(row.cachedInputTokens) } : {}),
    ...(row.outputTokens !== undefined ? { output: formatCount(row.outputTokens) } : {}),
    ...(row.count !== undefined ? { count: formatCount(row.count) } : {})
  }));
  return { views, unit };
}

function buildUsageSection(
  rows: OpenAiAnalyticsDayRow[] | undefined,
  reason: string | undefined
): OpenAiAnalyticsUsageSectionView {
  if (!rows || rows.length === 0) {
    return { available: false, reason, rows: [], unit: 'tokens', totalLabel: NONE_LABEL };
  }

  const flattened: OpenAiAnalyticsClientRow[] = [];
  const byClient = new Map<string, OpenAiAnalyticsClientRow>();
  for (const day of rows) {
    for (const row of day.clients) {
      const existing = byClient.get(row.client);
      if (!existing) {
        const copy: OpenAiAnalyticsClientRow = { ...row };
        byClient.set(row.client, copy);
        flattened.push(copy);
        continue;
      }
      for (const key of ['totalTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'count'] as const) {
        const value = row[key];
        if (value !== undefined) {
          existing[key] = (existing[key] ?? 0) + value;
        }
      }
    }
  }

  flattened.sort((a, b) => (b.totalTokens ?? b.count ?? 0) - (a.totalTokens ?? a.count ?? 0));
  const { views, unit } = buildClientRowViews(flattened);

  const total = flattened.reduce<number>((sum, row) => sum + (unit === 'tokens' ? (row.totalTokens ?? 0) : (row.count ?? 0)), 0);
  return {
    available: views.length > 0,
    ...(views.length === 0 ? { reason } : {}),
    rows: views,
    unit,
    totalLabel: formatCount(total)
  };
}

function buildDailySection(rows: OpenAiAnalyticsDayRow[] | undefined, reason: string | undefined): OpenAiAnalyticsDailySectionView {
  if (!rows || rows.length === 0) {
    return { available: false, reason, points: [], maxValue: 0, totalLabel: NONE_LABEL, activeDays: 0 };
  }

  const unit: 'tokens' | 'count' = rows.some(day => day.totalTokens !== undefined) ? 'tokens' : 'count';
  const sorted = [...rows].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  let total = 0;
  let activeDays = 0;

  const points = sorted.map(day => {
    const value = unit === 'tokens' ? (day.totalTokens ?? 0) : (day.count ?? 0);
    total += value;
    if (value > 0) { activeDays += 1; }
    return {
      dateKey: day.dateKey,
      label: formatDayLabel(day.dateKey),
      value,
      valueLabel: formatCount(value),
      isEmpty: value <= 0,
      clients: unit === 'tokens' && day.totalTokens !== undefined && day.clients.every(row => row.totalTokens !== undefined) && day.clients.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0) === value
        ? day.clients.map(row => ({ client: row.client, label: row.label, value: row.totalTokens!, valueLabel: formatCount(row.totalTokens!) })) : []
    };
  });

  return {
    available: true,
    points,
    maxValue: Math.max(...points.map(point => point.value), 0),
    totalLabel: formatCount(total),
    activeDays
  };
}

function buildAllowanceSection(snapshot: OpenAiAnalyticsSnapshot): OpenAiAnalyticsAllowanceSectionView {
  const history = snapshot.allowanceHistory;
  if (!history || history.windows.length === 0) {
    const endpoint = snapshot.endpoints.planLimitHistory;
    return {
      available: false,
      reason: endpoint.message ?? 'No allowance history was reported for this range.',
      windows: []
    };
  }

  const seen = new Set<string>();
  const windows: OpenAiAnalyticsAllowanceWindowView[] = [];
  for (const window of history.windows) {
    // Several 5h periods start on the same day; only a repeated period (same length,
    // start day, end, and value) is a duplicate.
    const key = `${window.windowMinutes}:${window.observedDateKey ?? ''}:${window.resetsAtEpochSeconds ?? ''}:${window.usedPercent ?? ''}`;
    if (seen.has(key)) { continue; }
    seen.add(key);
    windows.push({
      label: window.label,
      ...(window.usedPercent !== undefined ? { usedPercent: window.usedPercent } : {}),
      usedLabel: window.usedPercent !== undefined ? formatPercentLabel(window.usedPercent) : NONE_LABEL,
      ...(formatResetLabel(window.resetsAtEpochSeconds) ? { resetLabel: formatResetLabel(window.resetsAtEpochSeconds) } : {}),
      ...(window.observedDateKey ? { observedLabel: formatDayLabel(window.observedDateKey) } : {}),
      ...(window.credits !== undefined ? { creditsLabel: `${formatCount(window.credits)} credits` } : {})
    });
  }

  return { available: windows.length > 0, windows, ...(windows.length === 0 ? { reason: 'No allowance windows were reported.' } : {}) };
}

function buildBreakdownViews(breakdowns: OpenAiAnalyticsAttributionBreakdown[]): OpenAiAnalyticsAttributionBreakdownView[] {
  return breakdowns.map(breakdown => ({
    dimension: breakdown.dimension,
    label: breakdown.label,
    denominatorVerified: breakdown.denominatorVerified,
    entries: [...breakdown.entries]
      .sort((a, b) => b.percent - a.percent)
      .map(entry => ({
        id: entry.id,
        label: entry.label,
        percent: entry.percent,
        percentLabel: formatPercentLabel(entry.percent),
        barPercent: Math.max(0, Math.min(100, entry.percent))
      }))
  }));
}

/**
 * Rescale one day's reported values to shares of that day. The day's total is
 * the largest dimension total, so a dimension with unlabelled usage shows less
 * than 100% instead of being inflated. A day with no usage is left unchanged.
 */
function toDayShares(breakdowns: OpenAiAnalyticsAttributionBreakdown[]): OpenAiAnalyticsAttributionBreakdown[] {
  const total = Math.max(0, ...breakdowns.map(breakdown => breakdown.entries.reduce((sum, entry) => sum + entry.percent, 0)));
  if (total <= 0) { return breakdowns; }
  return breakdowns.map(breakdown => ({
    ...breakdown,
    entries: breakdown.entries.map(entry => ({ ...entry, percent: (entry.percent / total) * 100 }))
  }));
}

function buildAttributionSection(snapshot: OpenAiAnalyticsSnapshot): OpenAiAnalyticsAttributionSectionView {
  const days: OpenAiAnalyticsAttributionDayView[] = (snapshot.dailyAttribution ?? [])
    .slice()
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey))
    .map((day: OpenAiAnalyticsAttributionDay) => ({
      dateKey: day.dateKey,
      label: formatDayLabel(day.dateKey),
      breakdowns: buildBreakdownViews(toDayShares(day.breakdowns))
    }))
    .filter(day => day.breakdowns.length > 0);

  const rangeBreakdowns = buildBreakdownViews(snapshot.rangeAttribution ?? []);

  if (days.length === 0 && rangeBreakdowns.length === 0) {
    const endpoint = snapshot.endpoints.dailyTokenUsage;
    return {
      available: false,
      reason: endpoint.message ?? 'No attribution breakdowns were reported for this range.',
      days: [],
      rangeBreakdowns: [],
      note: ATTRIBUTION_NOTE
    };
  }

  return { available: true, days, rangeBreakdowns, note: days.length > 0 ? DAILY_ATTRIBUTION_NOTE : REPORTED_ATTRIBUTION_NOTE };
}

function buildEndpointViews(snapshot: OpenAiAnalyticsSnapshot): OpenAiAnalyticsEndpointView[] {
  const entries: Array<[string, OpenAiAnalyticsEndpointResult]> = [
    ['planLimitHistory', snapshot.endpoints.planLimitHistory],
    ['dailyTokenUsage', snapshot.endpoints.dailyTokenUsage],
    ['workspaceUsage', snapshot.endpoints.workspaceUsage]
  ];
  return entries.map(([key, result]) => ({
    key,
    label: ENDPOINT_LABELS[key] ?? key,
    status: result.status,
    statusLabel: ENDPOINT_STATUS_LABELS[result.status] ?? result.status,
    ...(result.message ? { message: result.message } : {})
  }));
}

function buildMetadataLines(snapshot: OpenAiAnalyticsSnapshot): string[] {
  const lines: string[] = [];
  if (snapshot.coverage !== undefined) {
    lines.push(snapshot.coverage ? 'Provider coverage: complete for this range.' : 'Provider coverage: reported incomplete for this range.');
  }
  if (snapshot.accountingComplete !== undefined) {
    lines.push(snapshot.accountingComplete
      ? 'Provider accounting: complete.'
      : 'Provider accounting: flagged incomplete — totals may still change.');
  }
  if (snapshot.approximate) {
    lines.push('Provider flagged these values as approximate.');
  }
  return lines;
}

function liveAllowanceCard(
  key: string,
  label: string,
  window: LimitWindow | undefined
): OpenAiAnalyticsMetricCard {
  const used = window?.usedPercentage;
  if (window === undefined || used === undefined || !Number.isFinite(used)) {
    return {
      key,
      label,
      value: 'Unavailable',
      detail: 'Current allowance comes from PromptFuel live quota status, which is not available. The allowance history below is historical and is not the current allowance.',
      available: false
    };
  }
  const source = window.sourceKind === 'authenticated'
    ? 'Live quota'
    : window.sourceKind === 'stale'
      ? 'Stale quota'
      : window.sourceKind === 'cache' ? 'Cached quota (not live)'
      : 'Local estimate (not provider live)';
  const reset = formatResetLabel(window.resetsAtEpochSeconds);
  return {
    key,
    label,
    value: `${formatPercentLabel(used)} used`,
    detail: `${source}${reset ? ` · Resets ${reset}` : ''}`,
    available: true
  };
}

function buildCards(
  clientsSection: OpenAiAnalyticsUsageSectionView,
  liveQuota: OpenAiAnalyticsLiveQuota | undefined
): OpenAiAnalyticsMetricCard[] {
  const cards: OpenAiAnalyticsMetricCard[] = [];

  cards.push(liveAllowanceCard('openAiAllowance5h', '5h allowance', liveQuota?.fiveHour));
  cards.push(liveAllowanceCard('openAiAllowanceWeekly', 'Weekly allowance', liveQuota?.sevenDay));

  const usageLabel = clientsSection.unit === 'tokens' ? 'Provider text tokens' : 'Provider usage counts';
  cards.push({
    key: 'openAiTotalUsage',
    label: usageLabel,
    value: clientsSection.available ? clientsSection.totalLabel : 'Unavailable',
    detail: clientsSection.available
      ? `Provider-reported absolute ${clientsSection.unit === 'tokens' ? 'token' : 'count'} totals from the workspace usage endpoint for the selected range, shown separately from local Codex session totals.`
      : (clientsSection.reason ?? 'No provider-reported usage rows for this range.'),
    available: clientsSection.available
  });

  return cards;
}

/**
 * Build the OpenAI Analytics tab view model from a provider snapshot.
 *
 * Returns an explicitly unavailable model (with a reason) when analytics have not
 * loaded or the Codex source that owns the reused auth is disabled, so the tab can
 * always render an honest state instead of empty boxes.
 */
export function buildOpenAiAnalyticsDashboard(
  snapshot: OpenAiAnalyticsSnapshot | undefined,
  options: BuildOpenAiAnalyticsDashboardOptions
): OpenAiAnalyticsDashboardModel {
  try {
    return buildOpenAiAnalyticsDashboardModel(snapshot, options);
  } catch {
    // A malformed cached or provider-derived snapshot must degrade this tab only,
    // never the Codex/Claude dashboards that are built alongside it.
    return unavailableModel('OpenAI analytics could not be displayed. Use Refresh Usage to fetch them again.');
  }
}

function buildOpenAiAnalyticsDashboardModel(
  snapshot: OpenAiAnalyticsSnapshot | undefined,
  options: BuildOpenAiAnalyticsDashboardOptions
): OpenAiAnalyticsDashboardModel {
  if (!options.codexEnabled) {
    return unavailableModel('The Codex source is disabled. Enable it in promptFuel.sources to load OpenAI analytics.');
  }
  if (!snapshot) {
    return unavailableModel('OpenAI analytics have not been loaded yet. Use Refresh Usage to fetch them.');
  }

  // Absolute metrics source from daily-workspace-usage-counts (the provider's
  // authoritative absolute-token payload). daily-token-usage-breakdown carries
  // percentage attribution; any absolute rows it reports render as their own
  // section and are never summed with workspace totals.
  const clientsSection = buildUsageSection(
    snapshot.workspaceDaily,
    snapshot.endpoints.workspaceUsage.message ?? 'No provider-reported usage rows for this range.'
  );
  const dailyByClientSection = snapshot.dailyByClient && snapshot.dailyByClient.length > 0
    ? buildUsageSection(snapshot.dailyByClient, snapshot.endpoints.dailyTokenUsage.message)
    : undefined;
  const dailySection = buildDailySection(
    snapshot.workspaceDaily,
    snapshot.endpoints.workspaceUsage.message ?? 'No provider-reported daily usage for this range.'
  );
  const allowanceSection = buildAllowanceSection(snapshot);
  const attributionSection = buildAttributionSection(snapshot);
  const rows = (snapshot.workspaceDaily ?? []).flatMap(day => day.clients);
  const complete = rows.length > 0 && (snapshot.workspaceDaily ?? []).every(day => day.totalTokens !== undefined && day.clients.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0) === day.totalTokens) && rows.every(row => row.totalTokens !== undefined && row.uncachedInputTokens !== undefined && row.cachedInputTokens !== undefined && row.outputTokens !== undefined && row.totalTokens === row.uncachedInputTokens + row.cachedInputTokens + row.outputTokens);
  const composition = complete ? ([['Uncached input', 'uncachedInputTokens'], ['Cached input', 'cachedInputTokens'], ['Output', 'outputTokens']] as const).map(([label, key]) => {
    const value = rows.reduce((sum, row) => sum + row[key]!, 0);
    return { label, value, valueLabel: formatCount(value) };
  }) : [];

  const rangeLabel = snapshot.range
    ? `${formatDayLabel(snapshot.range.startDate)} – ${formatDayLabel(snapshot.range.endDate)}`
    : undefined;

  const hasAnyData = clientsSection.available || dailySection.available || allowanceSection.available
    || attributionSection.available || dailyByClientSection?.available === true;

  return {
    composition,
    available: true,
    freshness: snapshot.freshness,
    freshnessLabel: FRESHNESS_LABELS[snapshot.freshness] ?? snapshot.freshness,
    updatedLabel: formatAgeLabel(snapshot.fetchedAtEpochMs, true),
    fetchedAtIso: new Date(snapshot.fetchedAtEpochMs).toISOString(),
    ...((options.accountLabel || snapshot.account?.label) ? { accountLabel: options.accountLabel || snapshot.account?.label } : {}),
    ...(rangeLabel ? { rangeLabel } : {}),
    ...(snapshot.range ? { rangeDays: snapshot.range.days } : {}),
    metadataLines: buildMetadataLines(snapshot),
    cards: buildCards(clientsSection, options.liveQuota),
    clientsSection,
    ...(dailyByClientSection ? { dailyByClientSection } : {}),
    dailySection,
    allowanceSection,
    attributionSection,
    endpoints: buildEndpointViews(snapshot),
    ...(hasAnyData ? {} : { unavailableReason: 'The provider returned no recognizable analytics for this range.' })
  };
}

function unavailableModel(reason: string): OpenAiAnalyticsDashboardModel {
  return {
    composition: [],
    available: false,
    unavailableReason: reason,
    freshness: 'unavailable',
    freshnessLabel: FRESHNESS_LABELS.unavailable,
    metadataLines: [],
    cards: [],
    clientsSection: { available: false, reason, rows: [], unit: 'tokens', totalLabel: NONE_LABEL },
    dailySection: { available: false, reason, points: [], maxValue: 0, totalLabel: NONE_LABEL, activeDays: 0 },
    allowanceSection: { available: false, reason, windows: [] },
    attributionSection: { available: false, reason, days: [], rangeBreakdowns: [], note: ATTRIBUTION_NOTE },
    endpoints: []
  };
}
