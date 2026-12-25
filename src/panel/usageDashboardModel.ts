import {
  AuthenticatedQuotaWindowAvailability,
  AuthenticatedQuotaWindowState,
  LimitWindow,
  ProviderName,
  ProviderUsageState,
  SourceConfigEntry,
  UsageTracing,
  defaultProviderLabel,
  isAntigravityProvider
} from '../types';
import type { ClaudeUsageHistory } from '../providers/claudeDayBucketScanner';
import type { CodexCorrelatedHistory } from '../providers/codexCorrelatedDayBucketScanner';
import { sumCostIfComplete } from '../display/apiEquivalentCost';
import type { RemoteUsageProjection } from '../snapshot/remoteUsageProjection';
import { formatDetailedAgeLabel, formatEpochToIso, formatEpochSecondsToIso, formatRelativeTime } from '../usageTime';
import { quotaLevelForRemaining } from '../display/format';
import { classifyQuotaWindowHealth, resolveAuthenticatedWindowAvailability } from '../quota/freshness';
import { describeQuotaFailure, quotaFailureFromState, type QuotaFailure } from '../quota/failureCause';
import { creditObservationStale, sanitizeOpenAiCredits } from '../quota/openAiCredits';
import { selectVisibleMeters, type MeterVisibilityPolicy } from '../display/meterVisibility';

import {
  formatCount, formatUsd, formatPercent, formatPercentSuffix, clamp,
  normalizePercent, normalizePositiveNumber, firstNumber, addNumbers,
  sourceInfo, buildUnavailableBreakdownCard
} from './dashboard/format';

import { buildClaudeHistoryChart, buildCodexHistoryChart, buildCombinedHistoryChart } from './dashboard/historyChart';
import { buildClaudeModelDistribution, buildCodexModelDistribution } from './dashboard/modelDistribution';
import { annotateSourceConfidence } from './dashboard/sourceConfidence';
import type { OpenAiAnalyticsDashboardModel } from './dashboard/openAiAnalyticsDashboard';
import type { OpenCodeTelemetryDashboardModel } from './dashboard/openCodeTelemetryDashboard';
import { formatHistoryProgressNote, type ProviderHistoryProgress } from '../providers/progressiveHistory';
import { buildRefillView, type RefillScheduleInput, type RefillView } from '../refills/view';
import type { RefillEvent } from '../refills/detector';
import type { BonusFuelView } from '../bonusFuel/view';

export interface UsageDashboardTab {
  key: string;
  label: string;
  isDefault?: boolean;
  provider?: ProviderName;
}

export interface UsageDashboardModel {
  generatedAtIso: string;
  providers: UsageDashboardProvider[];
  details: UsageDashboardDetails;
  remoteProviders?: GroupedRemoteProvider[];
  tabs: UsageDashboardTab[];
  selectedTab: string;
  weekStartsOn: number;  // 0=Sun..6=Sat, display ordering only
  historyProgress?: ProviderHistoryProgress[];
  historyProgressNote?: string;
  /**
   * Provider-reported OpenAI analytics for the OpenAI Analytics tab. A separate
   * data source: never merged into providers/details or local Codex totals.
   */
  openaiAnalytics?: OpenAiAnalyticsDashboardModel;
  /**
   * Recorded OpenCode session consumption for the OpenCode tab. A harness data
   * source: never merged into providers/details or subscription totals.
   */
  openCodeTelemetry?: OpenCodeTelemetryDashboardModel;
  refills?: RefillView;
  bonusFuel?: BonusFuelView;
}

export interface GroupedRemoteProvider {
  machineLabel: string;
  stale: boolean;
  lastUpdatedIso?: string;
  providers: UsageDashboardProvider[];
  hasSelectedSources?: boolean;
}

export interface UsageDashboardProvider {
  provider: ProviderName;
  label: string;
  stale: boolean;
  source?: string;
  /** A problem reading local data. Live refresh problems are in `failure`. */
  error?: string;
  /** Why the last live refresh failed, already worded for people. */
  failure?: QuotaFailure & { label: string; detail: string };
  lastUpdatedIso?: string;
  lastAuthenticatedRefreshIso?: string;
  nextAuthenticatedRefreshIso?: string;
  windows: UsageDashboardWindow[];
  machineLabel?: string;
  /** Purchased credit balance, kept apart from the subscription windows. */
  credits?: number;
  /** When the credit balance was observed; lets the Fuel sidebar (and later #19) show the balance's own freshness. */
  creditsObservedAtEpochMs?: number;
  /** The balance's own observation is old (shared creditObservationStale rule), independent of quota freshness. */
  creditsStale?: boolean;
}

export interface UsageDashboardWindow {
  key: string;
  label: string;
  usedPercent?: number;
  remainingPercent?: number;
  level?: UsageDashboardLevel;
  resetIso?: string;
  resetLabel?: string;
  available: boolean;
  /** False when the provider says this window does not apply to the account. */
  expected?: false;
  freshness?: AuthenticatedQuotaWindowAvailability;
  health?: 'missing' | 'stale';
  healthDetail?: string;
  source?: UsageDashboardSourceInfo;
}

export type UsageDashboardLevel = Exclude<import('../display/format').QuotaIndicatorLevel, 'unavailable'>;

export type UsageDashboardSourceConfidence =
  | 'trustedCompletedTurnUsage'
  | 'correlatedDayBucket'
  | 'mixedDayBucket'
  | 'quotaState'
  | 'snapshotOnly'
  | 'apiEquivalentEstimate'
  | 'unavailable';

export interface UsageDashboardSourceInfo {
  confidence: UsageDashboardSourceConfidence;
  label: string;
  detail?: string;
  unavailableReason?: string;
}

export interface UsageDashboardDetails {
  available: boolean;
  scopeLabel: string;
  cards: UsageDashboardMetricCard[];
  providers: UsageDashboardProviderDetails[];
  historyChart?: UsageDashboardHistoryChart;
  modelDistribution?: UsageDashboardModelDistributionChart;
  codexHistoryChart?: UsageDashboardHistoryChart;
  codexModelDistribution?: UsageDashboardModelDistributionChart;
  combinedHistoryChart?: UsageDashboardHistoryChart;
  source?: UsageDashboardSourceInfo;
  claudeHistorySectionLabel?: string;
  codexHistorySectionLabel?: string;
  claudeModelDistributionSectionLabel?: string;
  codexModelDistributionSectionLabel?: string;
  combinedHistorySectionLabel?: string;
  combinedModelDistributionSectionLabel?: string;
  claudeSourceHistoryPanels?: UsageDashboardSourceHistoryPanel[];
  codexSourceHistoryPanels?: UsageDashboardSourceHistoryPanel[];
  claudeSourceModelDistributionPanels?: UsageDashboardSourceModelDistributionPanel[];
  codexSourceModelDistributionPanels?: UsageDashboardSourceModelDistributionPanel[];
}

export interface UsageDashboardSourceHistoryPanel {
  label: string;
  chart: UsageDashboardHistoryChart;
}

export interface UsageDashboardSourceModelDistributionPanel {
  label: string;
  distribution: UsageDashboardModelDistributionChart;
  historyChart?: UsageDashboardHistoryChart;
}

export interface UsageDashboardHistoryChart {
  available: boolean;
  title: string;
  rangeLabel: string;
  providerLabel?: string;
  unavailableReason?: string;
  ranges: UsageDashboardHistoryChartRange[];
  points: UsageDashboardHistoryChartPoint[];
  maxTotalTokens: number;
  rangeViews?: import('./usageHistoryBinning').UsageHistoryRangeViews;
  granularity?: import('./usageHistoryBinning').UsageHistoryBinGranularity;
  granularityLabel?: string;
  axisLabel?: string;
  ariaLabel?: string;
  activeBinCount?: number;
  activeUnitLabel?: string;
  limitation?: string;
  source?: UsageDashboardSourceInfo;
}

export interface UsageDashboardHistoryChartRange {
  key: import('./usageHistoryBinning').UsageHistoryRangeKey;
  label: string;
  available: boolean;
  active: boolean;
}

export interface UsageDashboardHistoryChartPoint {
  dateKey: string;
  label: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  assistantMessages: number;
  models: UsageDashboardHistoryChartModelUsage[];
  providerSegments?: UsageDashboardHistoryChartProviderSegment[];
  binStartDateKey?: string;
  binEndDateKey?: string;
  sourcePointCount?: number;
  isEmpty?: boolean;
  source?: 'local' | 'remote';
  sourceLabel?: string;
  sourceKinds?: Array<'local' | 'snapshot'>;
}

export interface UsageDashboardHistoryChartModelUsage {
  label: string;
  model: string;
  pricingModel?: string;
  provider?: 'claude' | 'codex';
  providerLabel?: string;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  apiEquivalentCostUsd?: number;
  apiEquivalentCostUnavailableReason?: string;
  pricingMatchedModel?: string;
  pricingCurrency?: string;
  inputRatePerMillionUsd?: number;
  outputRatePerMillionUsd?: number;
  cacheReadRatePerMillionUsd?: number;
  cacheWriteRatePerMillionUsd?: number;
  assistantMessages: number;
}

export interface UsageDashboardHistoryChartProviderSegment {
  provider: 'claude' | 'codex';
  label: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  assistantMessages: number;
  sourceConfidence?: UsageDashboardSourceConfidence;
}

export interface UsageDashboardModelDistributionChart {
  available: boolean;
  title: string;
  rangeLabel: string;
  providerLabel?: string;
  totalTokens: number;
  segments: UsageDashboardModelDistributionSegment[];
  unavailableReason?: string;
  source?: UsageDashboardSourceInfo;
}

export interface UsageDashboardModelDistributionSegment {
  label: string;
  model: string;
  pricingModel?: string;
  provider?: 'claude' | 'codex';
  providerLabel?: string;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  apiEquivalentCostUsd?: number;
  apiEquivalentCostUnavailableReason?: string;
  pricingMatchedModel?: string;
  pricingCurrency?: string;
  inputRatePerMillionUsd?: number;
  outputRatePerMillionUsd?: number;
  cacheReadRatePerMillionUsd?: number;
  cacheWriteRatePerMillionUsd?: number;
  assistantMessages: number;
  percent: number;
  percentLabel: string;
}

export interface UsageDashboardMetricCard {
  key: string;
  label: string;
  value: string;
  apiEquivalentCostUsd?: number;
  apiEquivalentFallbackPricingUsed?: boolean;
  detail?: string;
  detailLines?: string[];
  detailTooltip?: string;
  available: boolean;
  source?: UsageDashboardSourceInfo;
}

export interface UsageDashboardProviderDetails {
  provider: ProviderName;
  label: string;
  model?: string;
  workspace?: string;
  totalTokens?: number;
  currentTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  apiEquivalentCostUsd?: number;
  available: boolean;
  source?: UsageDashboardSourceInfo;
}

interface NumericAggregate {
  totalTokens: number;
  currentTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  apiEquivalentCostUsd: number;
}

export interface BuildUsageDashboardModelOptions {
  states: ProviderUsageState[];
  claudeUsageHistory?: ClaudeUsageHistory;
  codexCorrelatedHistory?: CodexCorrelatedHistory;
  enabledProviders?: ProviderName[];
  remoteProviderGroups?: GroupedRemoteProvider[];
  selectedRemoteProviders?: UsageDashboardProvider[];
  remoteUsage?: RemoteUsageProjection;
  aliasMap?: Record<string, string>;
  normalizedSources?: Record<string, SourceConfigEntry>;
  scopedToProvider?: ProviderName;
  weekStartsOn?: number;  // 0=Sun..6=Sat, display ordering only
  historyProgress?: ProviderHistoryProgress[];
  meterVisibility?: MeterVisibilityPolicy;
  /** Pre-built OpenAI Analytics tab view model; its presence adds the tab. */
  openaiAnalytics?: OpenAiAnalyticsDashboardModel;
  /** Pre-built OpenCode telemetry tab view model; its presence adds the tab. */
  openCodeTelemetry?: OpenCodeTelemetryDashboardModel;
  bonusFuel?: BonusFuelView;
  /** Recorded refill events and alert choices; omitted where refills are not shown. */
  refills?: { events: RefillEvent[]; prefs: { fiveHour: boolean; sevenDay: boolean; mutedInWindow: boolean } };
}

/**
 * Local (enabled-filtered) plus selected remote providers in dashboard order. Shared by the full
 * dashboard model build and slim consumers such as the Fuel sidebar, which need per-source quota
 * state without the full publish payload.
 */
export function buildUsageProviders(
  options: Pick<BuildUsageDashboardModelOptions, 'states' | 'enabledProviders' | 'selectedRemoteProviders' | 'normalizedSources' | 'meterVisibility'>
): UsageDashboardProvider[] {
  const { states, enabledProviders, selectedRemoteProviders, normalizedSources, meterVisibility } = options;
  const enabled = new Set(enabledProviders ?? states.map(state => state.provider));
  const localStates = enabledProviders ? states.filter(state => enabled.has(state.provider)) : states;
  const localProviders = localStates.map(state => buildProvider(state, normalizedSources, meterVisibility));
  return selectedRemoteProviders && selectedRemoteProviders.length > 0
    ? [...localProviders, ...selectedRemoteProviders]
    : localProviders;
}

export function buildUsageDashboardModel(options: BuildUsageDashboardModelOptions): UsageDashboardModel {
  const {
    states,
    claudeUsageHistory,
    codexCorrelatedHistory,
    enabledProviders,
    remoteProviderGroups,
    selectedRemoteProviders,
    remoteUsage,
    aliasMap,
    normalizedSources,
    scopedToProvider,
    weekStartsOn,
    historyProgress,
    meterVisibility,
    openaiAnalytics,
    openCodeTelemetry
  } = options;
  const ep = enabledProviders ? new Set(enabledProviders) : new Set(states.map(s => s.provider));
  const hasRemoteClaude = Boolean(
    remoteUsage?.claudeToday ||
    remoteUsage?.claudeHistoryPoints?.length ||
    remoteUsage?.claudeModelEntries?.length
  );
  const hasRemoteCodex = Boolean(
    remoteUsage?.codexToday ||
    remoteUsage?.codexHistoryPoints?.length ||
    remoteUsage?.codexModelEntries?.length
  );
  const claudeEnabled = ep.has('claude') || hasRemoteClaude;
  const codexEnabled = ep.has('codex') || hasRemoteCodex;

  const localStates = enabledProviders ? states.filter(s => ep.has(s.provider)) : states;
  const allProviders = buildUsageProviders({ states, enabledProviders, selectedRemoteProviders, normalizedSources, meterVisibility });

  const selectedSourceKeys = new Set(
    (selectedRemoteProviders ?? [])
      .filter(p => p.machineLabel)
      .map(p => `${p.machineLabel}/${p.provider}`)
  );

  const filteredRemoteGroups = remoteProviderGroups && remoteProviderGroups.length > 0
    ? remoteProviderGroups
      .map(group => {
        if (selectedSourceKeys.size === 0) {
          return group;
        }
        const remaining = group.providers.filter(
          p => !selectedSourceKeys.has(`${p.machineLabel ?? group.machineLabel}/${p.provider}`)
        );
        const hasSelectedSources = remaining.length < group.providers.length;
        return hasSelectedSources ? { ...group, providers: remaining, hasSelectedSources } : group;
      })
      .filter(group => group.providers.length > 0 || group.hasSelectedSources)
    : undefined;

  const effectiveClaudeEnabled = scopedToProvider ? scopedToProvider === 'claude' : claudeEnabled;
  const effectiveCodexEnabled = scopedToProvider ? scopedToProvider === 'codex' : codexEnabled;
  const scopedProviders = scopedToProvider
    ? allProviders.filter(p => p.provider === scopedToProvider)
    : allProviders;

  const tabs = buildProviderTabs(
    claudeEnabled,
    codexEnabled,
    allProviders,
    normalizedSources,
    Boolean(openaiAnalytics) && codexEnabled && !scopedToProvider,
    Boolean(openCodeTelemetry) && !scopedToProvider
  );

  const model: UsageDashboardModel = {
    generatedAtIso: new Date().toISOString(),
    providers: scopedProviders,
    details: buildDetails(localStates, claudeUsageHistory, codexCorrelatedHistory, effectiveClaudeEnabled, effectiveCodexEnabled, remoteUsage, aliasMap, normalizedSources),
    ...(filteredRemoteGroups && filteredRemoteGroups.length > 0 ? { remoteProviders: filteredRemoteGroups } : {}),
    tabs,
    selectedTab: scopedToProvider ?? 'overview',
    weekStartsOn: weekStartsOn ?? 0,
    ...(historyProgress && historyProgress.length > 0 ? { historyProgress } : {}),
    ...(historyProgress && historyProgress.length > 0 ? { historyProgressNote: formatHistoryProgressNote(historyProgress) } : {}),
    ...(openaiAnalytics ? { openaiAnalytics } : {}),
    ...(openCodeTelemetry ? { openCodeTelemetry } : {})
  };

  if (options.refills) {
    const groups = model.remoteProviders ?? [];
    model.refills = buildRefillView(
      refillSchedules([...model.providers, ...groups.flatMap(group => group.providers.map(p => ({ ...p, machineLabel: p.machineLabel ?? group.machineLabel })))]),
      options.refills.events,
      provider => sourceLabel(provider, normalizedSources),
      options.refills.prefs
    );
  }

  if (options.bonusFuel) model.bonusFuel = options.bonusFuel;

  return annotateSourceConfidence(model);
}

/** Imported providers carry a machine label; they contribute schedules, never confirmations. */
function refillSchedules(providers: UsageDashboardProvider[]): RefillScheduleInput[] {
  return providers.flatMap(provider => {
    const machineLabel = (provider as UsageDashboardProvider & { machineLabel?: string }).machineLabel;
    return provider.windows
      .filter(window => window.key === 'fiveHour' || window.key === 'sevenDay')
      .map((window): RefillScheduleInput => ({
        label: machineLabel && !provider.label.includes(machineLabel) ? `${provider.label} (${machineLabel})` : provider.label,
        window: window.key === 'fiveHour' ? '5h' : '7d',
        ...(window.resetIso ? { resetsAtEpochSeconds: Date.parse(window.resetIso) / 1000 } : {}),
        ...(machineLabel ? { imported: true } : {})
      }));
  });
}

function sourceLabel(provider: ProviderName, normalizedSources?: Record<string, SourceConfigEntry>): string {
  return normalizedSources?.[provider]?.label ?? defaultProviderLabel(provider);
}

function buildProviderTabs(
  claudeEnabled: boolean,
  codexEnabled: boolean,
  allProviders: UsageDashboardProvider[],
  normalizedSources?: Record<string, SourceConfigEntry>,
  includeOpenAiTab = false,
  includeOpenCodeTab = false
): UsageDashboardTab[] {
  const tabs: UsageDashboardTab[] = [
    { key: 'overview', label: 'Overview', isDefault: true }
  ];

  const seen = new Set<string>();

  if (claudeEnabled) {
    seen.add('claude');
    tabs.push({ key: 'claude', label: sourceLabel('claude', normalizedSources), provider: 'claude' });
  }

  if (codexEnabled) {
    seen.add('codex');
    tabs.push({ key: 'codex', label: sourceLabel('codex', normalizedSources), provider: 'codex' });
  }

  if (allProviders.some(provider => isAntigravityProvider(provider.provider))) {
    seen.add('antigravity-gemini');
    seen.add('antigravity-claude-gpt');
    tabs.push({ key: 'antigravity', label: 'Antigravity' });
  }

  for (const provider of allProviders) {
    if (!seen.has(provider.provider)) {
      seen.add(provider.provider);
      tabs.push({
        key: provider.provider,
        label: provider.label || provider.provider,
        provider: provider.provider
      });
    }
  }

  if (includeOpenAiTab && !seen.has('openai')) {
    tabs.push({ key: 'openai', label: 'OpenAI Analytics' });
  }

  if (includeOpenCodeTab && !seen.has('opencode')) {
    tabs.push({ key: 'opencode', label: 'OpenCode' });
  }

  return tabs;
}

function buildProvider(
  state: ProviderUsageState,
  normalizedSources?: Record<string, SourceConfigEntry>,
  meterVisibility?: MeterVisibilityPolicy
): UsageDashboardProvider {
  const windows = [
    buildWindow('sevenDay', '7d', state.sevenDay, dashboardAuthenticatedWindowState(state.sevenDay, state.authenticatedWindows?.sevenDay), state),
    buildWindow('fiveHour', '5h', state.fiveHour, dashboardAuthenticatedWindowState(state.fiveHour, state.authenticatedWindows?.fiveHour), state),
    ...selectVisibleMeters(state.meters, meterVisibility)
      .filter(meter => meter.window.usedPercentage !== undefined)
      .map(meter => buildMeterWindow(meter))
  ];
  // Only primary windows carry a freshness, so a meter cannot make an old source look live.
  const hasLiveWindow = windows.some(window => window.available && window.freshness === 'live');
  const credits = state.provider === 'codex' ? sanitizeOpenAiCredits(state.openAiCredits) : undefined;
  const failure = quotaFailureFromState(state);

  return {
    provider: state.provider,
    ...(credits?.balance !== undefined && credits.balance >= 1
      ? {
        credits: credits.balance,
        creditsObservedAtEpochMs: credits.observedAtEpochMs,
        creditsStale: creditObservationStale(credits.observedAtEpochMs)
      }
      : {}),
    label: normalizedSources?.[state.provider]?.label ?? defaultProviderLabel(state.provider),
    stale: Boolean(state.stale) && !hasLiveWindow,
    source: state.source,
    error: state.error,
    ...(failure ? { failure: { ...failure, ...describeQuotaFailure(failure, state.provider) } } : {}),
    lastUpdatedIso: formatEpochToIso(state.lastUpdatedEpochMs),
    lastAuthenticatedRefreshIso: formatEpochToIso(state.lastAuthenticatedRefreshEpochMs),
    nextAuthenticatedRefreshIso: formatEpochToIso(state.nextAuthenticatedRefreshEpochMs),
    windows
  };
}

function dashboardAuthenticatedWindowState(
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState | undefined
): AuthenticatedQuotaWindowState | undefined {
  if (!authenticatedWindow || !window) {
    return authenticatedWindow;
  }
  return window.sourceKind === 'authenticated' || window.sourceKind === 'cache' || window.sourceKind === 'stale'
    ? authenticatedWindow
    : undefined;
}

function buildWindow(
  key: string,
  label: string,
  window: LimitWindow | undefined,
  authenticatedWindow?: AuthenticatedQuotaWindowState,
  state?: ProviderUsageState
): UsageDashboardWindow {
  const value = window;
  const usedPercent = normalizePercent(value?.usedPercentage);
  const remainingPercent = usedPercent === undefined ? undefined : clamp(100 - usedPercent, 0, 100);
  const level = remainingPercent === undefined ? undefined : quotaLevelForRemaining(remainingPercent);
  const freshness = authenticatedWindow ? dashboardWindowFreshness(value, authenticatedWindow, state) : undefined;
  const notOffered = usedPercent === undefined && ['unsupported', 'disabled'].includes(authenticatedWindow?.observation ?? '');
  const health = notOffered ? undefined : dashboardWindowHealth(window, authenticatedWindow);
  const healthDetail = dashboardWindowHealthDetail(health, value, authenticatedWindow);

  return {
    key,
    label,
    usedPercent,
    remainingPercent,
    level: level === 'unavailable' ? undefined : level,
    resetIso: formatEpochSecondsToIso(value?.resetsAtEpochSeconds),
    resetLabel: formatRelativeTime(value?.resetsAtEpochSeconds),
    available: usedPercent !== undefined,
    ...(notOffered ? { expected: false as const } : {}),
    ...(freshness ? { freshness } : {}),
    ...(health ? { health } : {}),
    ...(healthDetail ? { healthDetail } : {})
  };
}

function dashboardWindowHealth(
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState | undefined
): UsageDashboardWindow['health'] {
  const status = classifyQuotaWindowHealth(window, authenticatedWindow);
  return status === 'healthy' ? undefined : status;
}

function dashboardWindowHealthDetail(
  health: UsageDashboardWindow['health'],
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState | undefined
): string | undefined {
  if (health === 'missing') {
    return 'Live quota unavailable.';
  }
  if (health === 'stale') {
    const age = formatDetailedAgeLabel(
      authenticatedWindow?.lastLiveEpochMs
        ?? window?.sourceUpdatedEpochMs
    );
    return age ? `Last updated ${age === 'just now' ? age : `${age} ago`}.` : 'Quota value is stale.';
  }
  return undefined;
}

function dashboardWindowFreshness(
  window: LimitWindow | undefined,
  authenticatedWindow: AuthenticatedQuotaWindowState,
  state: ProviderUsageState | undefined
): AuthenticatedQuotaWindowAvailability {
  const key = state?.fiveHour === window ? 'fiveHour' : state?.sevenDay === window ? 'sevenDay' : undefined;
  return resolveAuthenticatedWindowAvailability(state, window, authenticatedWindow, key);
}

function buildMeterWindow(meter: NonNullable<ProviderUsageState['meters']>[number]): UsageDashboardWindow {
  return buildWindow('meter:' + meter.id, meter.label, meter.window);
}

function buildDetails(
  states: ProviderUsageState[],
  claudeUsageHistory?: ClaudeUsageHistory,
  codexCorrelatedHistory?: CodexCorrelatedHistory,
  claudeEnabled = true,
  codexEnabled = true,
  remoteUsage?: RemoteUsageProjection,
  aliasMap?: Record<string, string>,
  normalizedSources?: Record<string, SourceConfigEntry>
): UsageDashboardDetails {
  const providers = states.map(s => buildProviderDetails(s, normalizedSources));
  const availableProviders = providers.filter(provider => provider.available);
  const totals = aggregateProviders(availableProviders);
  const remoteClaudeHistPoints = remoteUsage?.claudeHistoryPoints?.length ? remoteUsage.claudeHistoryPoints : undefined;
  const remoteCodexHistPoints = remoteUsage?.codexHistoryPoints?.length ? remoteUsage.codexHistoryPoints : undefined;
  const remoteClaudeModels = remoteUsage?.claudeModelEntries?.length ? remoteUsage.claudeModelEntries : undefined;
  const remoteCodexModels = remoteUsage?.codexModelEntries?.length ? remoteUsage.codexModelEntries : undefined;
  const cml = remoteUsage?.contributingMachineLabels;
  const claudeHistRemote = cml?.claudeHistory.length ? cml.claudeHistory : undefined;
  const codexHistRemote = cml?.codexHistory.length ? cml.codexHistory : undefined;
  const claudeModelRemote = cml?.claudeModels.length ? cml.claudeModels : undefined;
  const codexModelRemote = cml?.codexModels.length ? cml.codexModels : undefined;
  const claudeLabel = sourceLabel('claude', normalizedSources);
  const codexLabel = sourceLabel('codex', normalizedSources);
  const historyChart = claudeEnabled ? buildClaudeHistoryChart(claudeUsageHistory, remoteClaudeHistPoints, aliasMap, claudeHistRemote, claudeLabel) : undefined;
  const codexHistoryChart = codexEnabled ? buildCodexHistoryChart(codexCorrelatedHistory, remoteCodexHistPoints, aliasMap, codexHistRemote, codexLabel) : undefined;
  const providerApiEquivalentCostUsd = sumCostIfComplete(availableProviders.map(provider => ({
    costUsd: provider.apiEquivalentCostUsd
  })));

  const available = availableProviders.length > 0;
  const snapshotSource = sourceInfo(
    'snapshotOnly',
    'Current normalized provider snapshot',
    'Snapshot counters are not daily history.'
  );

  const cards: UsageDashboardMetricCard[] = [
    {
      key: 'currentTokens',
      label: 'Current snapshot',
      value: available ? formatCount(totals.currentTokens) : 'Unavailable',
      detail: available ? 'Latest normalized token snapshot' : 'No safe token data available yet',
      available
    },
    {
      key: 'totalTokens',
      label: 'Provider total snapshot',
      value: available ? formatCount(totals.totalTokens) : 'Unavailable',
      detail: available ? 'Provider-reported total snapshot where available' : 'No safe token data available yet',
      available
    },
    {
      key: 'cache',
      label: 'Cache snapshot',
      value: available ? formatCount(totals.cacheReadTokens + totals.cacheWriteTokens) : 'Unavailable',
      detail: available
        ? `${formatCount(totals.cacheReadTokens)} read · ${formatCount(totals.cacheWriteTokens)} write`
        : 'No safe cache data available yet',
      available
    },
    {
      key: 'apiEquivalent',
      label: 'API-equivalent value',
      value: providerApiEquivalentCostUsd !== undefined ? formatUsd(providerApiEquivalentCostUsd) : 'Unavailable',
      detail: providerApiEquivalentCostUsd !== undefined
        ? 'Estimate · not actual billing'
        : 'No safe cost estimate available yet',
      detailTooltip: providerApiEquivalentCostUsd !== undefined
        ? 'Estimate from normalized provider tracing; not actual billing'
        : undefined,
      available: providerApiEquivalentCostUsd !== undefined
    },
    ...buildBreakdownCards(availableProviders, totals, snapshotSource)
  ];

  const modelDistribution = claudeEnabled ? buildClaudeModelDistribution(claudeUsageHistory, remoteClaudeModels, claudeLabel) : undefined;
  const codexModelDistribution = codexEnabled ? buildCodexModelDistribution(codexCorrelatedHistory, remoteCodexModels, codexLabel) : undefined;
  const localClaudeModels = claudeEnabled && claudeUsageHistory?.available ? buildClaudeModelDistribution(claudeUsageHistory, undefined, claudeLabel) : undefined;
  const localCodexModels = codexEnabled && codexCorrelatedHistory?.available ? buildCodexModelDistribution(codexCorrelatedHistory, undefined, codexLabel) : undefined;

  const claudeHistorySectionLabel = claudeEnabled && (historyChart?.available || claudeHistRemote)
    ? buildSectionLabel(claudeUsageHistory?.available ? [claudeLabel] : [], claudeHistRemote ?? [], 'claude', aliasMap, normalizedSources)
    : undefined;
  const codexHistorySectionLabel = codexEnabled && (codexHistoryChart?.available || codexHistRemote)
    ? buildSectionLabel(codexCorrelatedHistory?.available ? [codexLabel] : [], codexHistRemote ?? [], 'codex', aliasMap, normalizedSources)
    : undefined;
  const claudeModelDistributionSectionLabel = claudeEnabled && (modelDistribution?.available || claudeModelRemote)
    ? buildSectionLabel(localClaudeModels?.available ? [claudeLabel] : [], claudeModelRemote ?? [], 'claude', aliasMap, normalizedSources)
    : undefined;
  const codexModelDistributionSectionLabel = codexEnabled && (codexModelDistribution?.available || codexModelRemote)
    ? buildSectionLabel(localCodexModels?.available ? [codexLabel] : [], codexModelRemote ?? [], 'codex', aliasMap, normalizedSources)
    : undefined;
  const claudeSourceHistoryPanels = claudeEnabled
    ? buildSourceHistoryPanels(claudeLabel, 'claude', claudeUsageHistory?.available ? buildClaudeHistoryChart(claudeUsageHistory, undefined, undefined, undefined, claudeLabel) : undefined, remoteClaudeHistPoints?.length ? buildClaudeHistoryChart(undefined, remoteClaudeHistPoints, aliasMap, claudeHistRemote, claudeLabel) : undefined, claudeHistRemote, aliasMap, normalizedSources)
    : undefined;
  const codexSourceHistoryPanels = codexEnabled
    ? buildSourceHistoryPanels(codexLabel, 'codex', codexCorrelatedHistory?.available ? buildCodexHistoryChart(codexCorrelatedHistory, undefined, undefined, undefined, codexLabel) : undefined, remoteCodexHistPoints?.length ? buildCodexHistoryChart(undefined, remoteCodexHistPoints, aliasMap, codexHistRemote, codexLabel) : undefined, codexHistRemote, aliasMap, normalizedSources)
    : undefined;
  const claudeSourceModelDistributionPanels = claudeEnabled
    ? buildSourceModelDistributionPanels(claudeLabel, 'claude', localClaudeModels, claudeSourceHistoryPanels?.[0]?.chart, remoteClaudeModels?.length ? buildClaudeModelDistribution(undefined, remoteClaudeModels, claudeLabel) : undefined, claudeSourceHistoryPanels?.[1]?.chart, claudeModelRemote, aliasMap, normalizedSources)
    : undefined;
  const codexSourceModelDistributionPanels = codexEnabled
    ? buildSourceModelDistributionPanels(codexLabel, 'codex', localCodexModels, codexSourceHistoryPanels?.[0]?.chart, remoteCodexModels?.length ? buildCodexModelDistribution(undefined, remoteCodexModels, codexLabel) : undefined, codexSourceHistoryPanels?.[1]?.chart, codexModelRemote, aliasMap, normalizedSources)
    : undefined;

  function buildCombinedSectionLabel(
    baseLabels: string[],
    claudeRemoteLabels: string[] | undefined,
    codexRemoteLabels: string[] | undefined,
    aliasMap?: Record<string, string>
  ): string {
    if (!claudeRemoteLabels?.length && !codexRemoteLabels?.length) {
      return baseLabels.join(' + ');
    }
    const parts = [...baseLabels];
    const seen = new Set(parts);
    if (claudeRemoteLabels) {
      for (const ml of claudeRemoteLabels) {
        const alias = aliasMap?.[ml] ?? ml;
        const label = normalizedSources?.[`${ml}/claude`]?.label || `Claude ${alias}`;
        if (!seen.has(label)) { seen.add(label); parts.push(label); }
      }
    }
    if (codexRemoteLabels) {
      for (const ml of codexRemoteLabels) {
        const alias = aliasMap?.[ml] ?? ml;
        const label = normalizedSources?.[`${ml}/codex`]?.label || `Codex ${alias}`;
        if (!seen.has(label)) { seen.add(label); parts.push(label); }
      }
    }
    return parts.join(' + ');
  }

  const combinedBase = [claudeEnabled && claudeUsageHistory?.available ? claudeLabel : '', codexEnabled && codexCorrelatedHistory?.available ? codexLabel : ''].filter(Boolean);
  const combinedModelBase = [
    localClaudeModels?.available ? claudeLabel : '',
    localCodexModels?.available ? codexLabel : ''
  ].filter(Boolean);
  const combinedHistorySectionLabel = claudeEnabled && codexEnabled
    ? buildCombinedSectionLabel(combinedBase, claudeHistRemote, codexHistRemote, aliasMap)
    : undefined;
  const combinedModelDistributionSectionLabel = claudeEnabled && codexEnabled
    ? buildCombinedSectionLabel(combinedModelBase, claudeModelRemote, codexModelRemote, aliasMap)
    : undefined;

  return {
    available,
    scopeLabel: 'Current normalized provider snapshot — not daily history yet',
    cards,
    providers,
    historyChart,
    modelDistribution,
    codexHistoryChart,
    codexModelDistribution,
    combinedHistoryChart: buildCombinedHistoryChart(historyChart, codexHistoryChart),
    claudeHistorySectionLabel,
    codexHistorySectionLabel,
    claudeModelDistributionSectionLabel,
    codexModelDistributionSectionLabel,
    combinedHistorySectionLabel,
    combinedModelDistributionSectionLabel,
    ...(claudeSourceHistoryPanels ? { claudeSourceHistoryPanels } : {}),
    ...(codexSourceHistoryPanels ? { codexSourceHistoryPanels } : {}),
    ...(claudeSourceModelDistributionPanels ? { claudeSourceModelDistributionPanels } : {}),
    ...(codexSourceModelDistributionPanels ? { codexSourceModelDistributionPanels } : {})
  };
}

function buildSourceHistoryPanels(
  localLabel: string,
  provider: 'claude' | 'codex',
  localChart: UsageDashboardHistoryChart | undefined,
  remoteChart: UsageDashboardHistoryChart | undefined,
  remoteMachineLabels: string[] | undefined,
  aliasMap?: Record<string, string>,
  normalizedSources?: Record<string, SourceConfigEntry>
): { label: string; chart: UsageDashboardHistoryChart }[] | undefined {
  const panels: { label: string; chart: UsageDashboardHistoryChart }[] = [];
  if (localChart?.available) {
    panels.push({ label: localLabel, chart: localChart });
  }
  if (remoteChart?.available) {
    panels.push({
      label: buildRemoteOnlySectionLabel(localLabel, provider, remoteMachineLabels, aliasMap, normalizedSources),
      chart: remoteChart
    });
  }
  return panels.length > 1 ? panels : undefined;
}

function buildSourceModelDistributionPanels(
  localLabel: string,
  provider: 'claude' | 'codex',
  localDistribution: UsageDashboardModelDistributionChart | undefined,
  localHistoryChart: UsageDashboardHistoryChart | undefined,
  remoteDistribution: UsageDashboardModelDistributionChart | undefined,
  remoteHistoryChart: UsageDashboardHistoryChart | undefined,
  remoteMachineLabels: string[] | undefined,
  aliasMap?: Record<string, string>,
  normalizedSources?: Record<string, SourceConfigEntry>
): { label: string; distribution: UsageDashboardModelDistributionChart; historyChart?: UsageDashboardHistoryChart }[] | undefined {
  const panels: { label: string; distribution: UsageDashboardModelDistributionChart; historyChart?: UsageDashboardHistoryChart }[] = [];
  if (localDistribution?.available) {
    panels.push({ label: localLabel, distribution: localDistribution, ...(localHistoryChart ? { historyChart: localHistoryChart } : {}) });
  }
  if (remoteDistribution?.available) {
    panels.push({
      label: buildRemoteOnlySectionLabel(localLabel, provider, remoteMachineLabels, aliasMap, normalizedSources),
      distribution: remoteDistribution,
      ...(remoteHistoryChart ? { historyChart: remoteHistoryChart } : {})
    });
  }
  return panels.length > 1 ? panels : undefined;
}

function buildRemoteOnlySectionLabel(
  localLabel: string,
  provider: 'claude' | 'codex',
  remoteMachineLabels: string[] | undefined,
  aliasMap?: Record<string, string>,
  normalizedSources?: Record<string, SourceConfigEntry>
): string {
  const label = buildSectionLabel([], remoteMachineLabels ?? [], provider, aliasMap, normalizedSources);
  return label || `${localLabel} snapshot`;
}

function buildSectionLabel(
  baseLabels: string[],
  remoteMachineLabels: string[],
  provider: 'claude' | 'codex',
  aliasMap?: Record<string, string>,
  normalizedSources?: Record<string, SourceConfigEntry>
): string {
  if (remoteMachineLabels.length === 0) {
    return baseLabels.join(' + ');
  }
  const providerLabel = defaultProviderLabel(provider);
  const seen = new Set(baseLabels);
  const parts = [...baseLabels];
  for (const ml of remoteMachineLabels) {
    const alias = aliasMap?.[ml] ?? ml;
    const label = normalizedSources?.[`${ml}/${provider}`]?.label || `${providerLabel} ${alias}`;
    if (!seen.has(label)) {
      seen.add(label);
      parts.push(label);
    }
  }
  return parts.join(' + ');
}

function buildBreakdownCards(
  providers: UsageDashboardProviderDetails[],
  totals: NumericAggregate,
  snapshotSource: UsageDashboardSourceInfo
): UsageDashboardMetricCard[] {
  return [
    buildModelBreakdownCard(providers, totals, snapshotSource),
    buildCachePerformanceCard(totals, snapshotSource),
    buildUnavailableBreakdownCard(
      'projectUsageBreakdown',
      'Project usage',
      'No sanitized project/workspace breakdown is available yet.'
    ),
    buildUnavailableBreakdownCard(
      'toolUsageBreakdown',
      'Tool usage',
      'No safe tool-call aggregation is available yet.'
    )
  ];
}

function buildModelBreakdownCard(
  providers: UsageDashboardProviderDetails[],
  totals: NumericAggregate,
  snapshotSource: UsageDashboardSourceInfo
): UsageDashboardMetricCard {
  const entries = providers
    .map(provider => ({
      label: provider.model ? `${provider.label}: ${provider.model}` : provider.label,
      tokens: provider.currentTokens ?? provider.totalTokens ?? 0
    }))
    .filter(entry => entry.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  if (entries.length === 0) {
    return buildUnavailableBreakdownCard(
      'modelBreakdown',
      'Model breakdown',
      'No safe model/token breakdown is available yet.'
    );
  }

  const total = entries.reduce((sum, entry) => sum + entry.tokens, 0) || totals.currentTokens || totals.totalTokens;
  const detail = entries
    .slice(0, 3)
    .map(entry => `${entry.label} ${formatCount(entry.tokens)}${formatPercentSuffix(entry.tokens, total)}`)
    .join(' · ');

  return {
    key: 'modelBreakdown',
    label: 'Model breakdown',
    value: `${entries.length} model${entries.length === 1 ? '' : 's'}`,
    detail,
    available: true,
    source: snapshotSource
  };
}

function buildCachePerformanceCard(
  totals: NumericAggregate,
  snapshotSource: UsageDashboardSourceInfo
): UsageDashboardMetricCard {
  const cacheTokens = totals.cacheReadTokens + totals.cacheWriteTokens;
  if (cacheTokens <= 0) {
    return buildUnavailableBreakdownCard(
      'cachePerformance',
      'Cache performance',
      'No safe cache read/write breakdown is available yet.'
    );
  }

  const readPercent = totals.cacheReadTokens / cacheTokens;
  return {
    key: 'cachePerformance',
    label: 'Cache performance',
    value: `${formatPercent(readPercent)} read`,
    detail: `${formatCount(totals.cacheReadTokens)} read · ${formatCount(totals.cacheWriteTokens)} write/creation`,
    available: true,
    source: snapshotSource
  };
}

function buildProviderDetails(state: ProviderUsageState, normalizedSources?: Record<string, SourceConfigEntry>): UsageDashboardProviderDetails {
  const tracing = state.tracing;
  const available = hasAnyTracingValue(tracing);
  const { inputTokens, cacheReadTokens } = resolveInputAndCacheReadTokens(tracing);

  return {
    provider: state.provider,
    label: normalizedSources?.[state.provider]?.label ?? defaultProviderLabel(state.provider),
    model: state.model,
    workspace: state.workspace,
    totalTokens: firstNumber(tracing?.totalTokens, addNumbers(tracing?.totalInputTokens, tracing?.totalOutputTokens)),
    currentTokens: firstNumber(tracing?.currentTotalTokens, addNumbers(tracing?.currentInputTokens, tracing?.currentOutputTokens)),
    inputTokens,
    outputTokens: firstNumber(tracing?.currentOutputTokens, tracing?.totalOutputTokens),
    cacheReadTokens,
    cacheWriteTokens: addNumbers(
      tracing?.currentCacheCreationInputTokens,
      tracing?.currentEphemeral1hCacheCreationInputTokens,
      tracing?.currentEphemeral5mCacheCreationInputTokens
    ),
    reasoningTokens: firstNumber(tracing?.currentReasoningOutputTokens, tracing?.totalReasoningOutputTokens),
    apiEquivalentCostUsd: normalizePositiveNumber(tracing?.totalCostUsd),
    available
  };
}

/**
 * Codex's totalCachedInputTokens/currentCachedInputTokens report a subset of the raw input token count,
 * not an addition on top of it (verified against live Codex rollout token_count events: total_tokens ===
 * input_tokens + output_tokens holds regardless of cache ratio). currentCacheReadInputTokens represents
 * already-disjoint cache accounting (e.g. Anthropic-style) and needs no derivation. Deriving uncached input
 * here keeps this breakdown consistent with the disjoint-component fix in codexCorrelatedDayBucketScanner.ts.
 */
function resolveInputAndCacheReadTokens(tracing: UsageTracing | undefined): { inputTokens?: number; cacheReadTokens?: number } {
  const rawInputTokens = firstNumber(tracing?.currentInputTokens, tracing?.totalInputTokens);
  const disjointCacheReadTokens = tracing?.currentCacheReadInputTokens;
  if (disjointCacheReadTokens !== undefined) {
    return { inputTokens: rawInputTokens, cacheReadTokens: disjointCacheReadTokens };
  }

  const codexCachedInputTokens = firstNumber(tracing?.totalCachedInputTokens, tracing?.currentCachedInputTokens);
  if (codexCachedInputTokens === undefined) {
    return { inputTokens: rawInputTokens, cacheReadTokens: undefined };
  }

  return {
    inputTokens: rawInputTokens !== undefined ? Math.max(0, rawInputTokens - codexCachedInputTokens) : undefined,
    cacheReadTokens: codexCachedInputTokens
  };
}

function aggregateProviders(providers: UsageDashboardProviderDetails[]): NumericAggregate {
  return providers.reduce<NumericAggregate>(
    (totals, provider) => ({
      totalTokens: totals.totalTokens + (provider.totalTokens ?? 0),
      currentTokens: totals.currentTokens + (provider.currentTokens ?? 0),
      inputTokens: totals.inputTokens + (provider.inputTokens ?? 0),
      outputTokens: totals.outputTokens + (provider.outputTokens ?? 0),
      cacheReadTokens: totals.cacheReadTokens + (provider.cacheReadTokens ?? 0),
      cacheWriteTokens: totals.cacheWriteTokens + (provider.cacheWriteTokens ?? 0),
      reasoningTokens: totals.reasoningTokens + (provider.reasoningTokens ?? 0),
      apiEquivalentCostUsd: totals.apiEquivalentCostUsd + (provider.apiEquivalentCostUsd ?? 0)
    }),
    {
      totalTokens: 0,
      currentTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      apiEquivalentCostUsd: 0
    }
  );
}

function hasAnyTracingValue(tracing: UsageTracing | undefined): boolean {
  if (!tracing) {
    return false;
  }

  return [
    tracing.totalCostUsd,
    tracing.totalInputTokens,
    tracing.totalOutputTokens,
    tracing.totalCachedInputTokens,
    tracing.totalReasoningOutputTokens,
    tracing.totalTokens,
    tracing.currentInputTokens,
    tracing.currentOutputTokens,
    tracing.currentCachedInputTokens,
    tracing.currentReasoningOutputTokens,
    tracing.currentTotalTokens,
    tracing.currentCacheCreationInputTokens,
    tracing.currentCacheReadInputTokens,
    tracing.currentEphemeral1hCacheCreationInputTokens,
    tracing.currentEphemeral5mCacheCreationInputTokens
  ].some(value => typeof value === 'number' && Number.isFinite(value));
}

export { shortenClaudeModel, shortenCodexModel } from './dashboard/format';
