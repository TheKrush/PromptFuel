/** Pure view model for the Fuel sidebar webview. No `vscode` import; no acquisition, normalization, or accounting logic lives here. */

import { isExtraUsageMeter } from '../display/meterVisibility';
import { creditObservationStale } from '../quota/openAiCredits';
import { evaluatePrimaryHealth, missingPrimaryNote, primaryReadingsFromDashboardWindows } from '../quota/primaryHealth';
import type { UsageDashboardLevel, UsageDashboardProvider, UsageDashboardWindow } from '../panel/usageDashboardModel';
import type { ProviderName, SourceConfigEntry } from '../types';

export interface FuelSidebarWindow {
  key: string;
  label: string;
  /** The full, unshortened label when `label` was shortened for narrow layouts (shown on hover). */
  fullLabel?: string;
  /** Remaining percent; undefined when the window is unavailable. Never fabricated. */
  remainingPercent?: number;
  level?: UsageDashboardLevel;
  /** Relative reset text (for example "in 2h"); absent when the provider gave no reset time. */
  resetLabel?: string;
  /** Absolute reset clock (tooltip/label detail); absent when the provider gave no reset time. */
  resetIso?: string;
  /** The reading is old or was filled in rather than measured. */
  stale: boolean;
  /** No usable value for this window; rendered as an explicit unknown, never zero. */
  missing: boolean;
  healthDetail?: string;
}

export interface FuelSidebarCredits {
  balance: number;
  /** The balance's own observation is old; rendered with a `~` mark, never hidden while known. */
  stale: boolean;
  observedAtIso?: string;
}

export interface FuelSidebarSource {
  /** `provider` for local sources, `machine/provider` for imported ones. */
  id: string;
  label: string;
  kind: 'local' | 'remote';
  provider: ProviderName;
  stale: boolean;
  lastUpdatedIso?: string;
  /** Why the live reading is not current: a short footer label and the full explanation for its tooltip. */
  failureLabel?: string;
  failureDetail?: string;
  /** Explains an empty source that has no failure to report. */
  unavailableDetail?: string;
  /** True when at least one primary window carries a usable value. Meters may still be listed when false. */
  available: boolean;
  /** Level and remaining of the worst primary window; undefined when neither has a value. */
  summaryLevel?: UsageDashboardLevel;
  summaryRemainingPercent?: number;
  /** A primary window behind the headline is old. */
  summaryStale: boolean;
  /** Names an expected primary window that has no value, for example "7d missing". */
  summaryMissing?: string;
  windows: FuelSidebarWindow[];
  credits?: FuelSidebarCredits;
}

export interface FuelSidebarModel {
  generatedAtIso: string;
  sources: FuelSidebarSource[];
  /** `promptFuel.sidebarShowSourceTags` (default true): render the local/imported tag per source. */
  showSourceTags: boolean;
}

export interface BuildFuelSidebarModelOptions {
  nowEpochMs?: Date;
  /** Defaults true; false hides the local/imported tags in the rendered view. */
  showSourceTags?: boolean;
}

export function buildFuelSidebarModel(
  providers: UsageDashboardProvider[],
  options: BuildFuelSidebarModelOptions = {}
): FuelSidebarModel {
  return {
    generatedAtIso: (options.nowEpochMs ?? new Date()).toISOString(),
    sources: providers.map(sourceFromProvider),
    showSourceTags: options.showSourceTags ?? true
  };
}

/** Filters shared providers by per-source Fuel sidebar visibility (`sidebar !== false`). Presentation only. */
export function filterSidebarProviders(
  providers: UsageDashboardProvider[],
  normalizedSources?: Record<string, SourceConfigEntry>
): UsageDashboardProvider[] {
  if (!normalizedSources) {
    return providers;
  }
  return providers.filter(provider => {
    const id = provider.machineLabel ? `${provider.machineLabel}/${provider.provider}` : provider.provider;
    return normalizedSources[id]?.sidebar ?? true;
  });
}

function sourceFromProvider(provider: UsageDashboardProvider): FuelSidebarSource {
  const windows = provider.windows.map(windowFromWindow);
  const health = evaluatePrimaryHealth(primaryReadingsFromDashboardWindows(provider.windows));
  const worst = health.worst && windows.find(window => window.key === health.worst!.key);
  const missing = health.worst && missingPrimaryNote(health);
  return {
    id: provider.machineLabel ? `${provider.machineLabel}/${provider.provider}` : provider.provider,
    label: provider.label,
    kind: provider.machineLabel ? 'remote' : 'local',
    provider: provider.provider,
    stale: provider.stale,
    lastUpdatedIso: provider.lastUpdatedIso,
    ...(provider.failure
      ? { failureLabel: provider.failure.label, failureDetail: provider.failure.detail }
      : provider.error ? { unavailableDetail: provider.error } : {}),
    available: health.state !== 'unavailable',
    ...(worst?.level ? { summaryLevel: worst.level } : {}),
    ...(health.worst ? { summaryRemainingPercent: health.worst.remainingPercent } : {}),
    summaryStale: provider.stale || health.stale,
    ...(missing ? { summaryMissing: missing } : {}),
    windows,
    ...creditsFromProvider(provider)
  };
}

function windowFromWindow(window: UsageDashboardWindow): FuelSidebarWindow {
  // The Extra usage row's label is shortened for narrow sidebar widths; the full label stays on
  // hover. Identity follows the shared isExtraUsageMeter rule (normalized meter id or label), so
  // real-world casing and spacing variants shorten too — an exact string match here previously
  // missed the live meter's label and left the row truncating at narrow widths (A3 acceptance defect).
  const meterId = window.key.startsWith('meter:') ? window.key.slice('meter:'.length) : window.key;
  const shorten = isExtraUsageMeter({ id: meterId, label: window.label });
  return {
    key: window.key,
    label: shorten ? 'Extra' : window.label,
    ...(shorten ? { fullLabel: window.label } : {}),
    ...(window.remainingPercent !== undefined ? { remainingPercent: window.remainingPercent, level: window.level } : {}),
    ...(window.resetLabel ? { resetLabel: window.resetLabel } : {}),
    ...(window.resetIso ? { resetIso: window.resetIso } : {}),
    stale: window.health === 'stale',
    missing: !window.available || window.remainingPercent === undefined,
    ...(window.healthDetail ? { healthDetail: window.healthDetail } : {})
  };
}

function creditsFromProvider(provider: UsageDashboardProvider): { credits?: FuelSidebarCredits } {
  if (provider.credits === undefined) {
    return {};
  }
  const observedAt = provider.creditsObservedAtEpochMs;
  return {
    credits: {
      balance: provider.credits,
      stale: creditObservationStale(observedAt),
      ...(observedAt !== undefined && Number.isFinite(observedAt) && observedAt > 0
        ? { observedAtIso: new Date(observedAt).toISOString() }
        : {})
    }
  };
}

/** Host-side message validation: only these commands are ever acted on, with no other payload fields read. */
export type FuelSidebarCommand = 'refresh' | 'openDashboard' | 'openSettings';

export function parseFuelSidebarCommand(message: unknown): FuelSidebarCommand | undefined {
  if (!message || typeof message !== 'object') {
    return undefined;
  }
  const command = (message as { command?: unknown }).command;
  if (command === 'refresh' || command === 'openDashboard' || command === 'openSettings') {
    return command;
  }
  return undefined;
}
