/** Pure view model for the Fuel sidebar webview. No `vscode` import; no acquisition, normalization, or accounting logic lives here. */

import { isStale } from '../usageTime';
import type { UsageDashboardLevel, UsageDashboardProvider, UsageDashboardWindow } from '../panel/usageDashboardModel';

export interface FuelSidebarWindow {
  key: string;
  label: string;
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
  provider: 'claude' | 'codex';
  stale: boolean;
  lastUpdatedIso?: string;
  error?: string;
  /** True when at least one window carries a usable value. */
  available: boolean;
  /** Level and remaining of the worst available window; undefined when nothing is available. */
  summaryLevel?: UsageDashboardLevel;
  summaryRemainingPercent?: number;
  windows: FuelSidebarWindow[];
  credits?: FuelSidebarCredits;
}

export interface FuelSidebarModel {
  generatedAtIso: string;
  sources: FuelSidebarSource[];
}

export function buildFuelSidebarModel(
  providers: UsageDashboardProvider[],
  nowEpochMs: Date = new Date()
): FuelSidebarModel {
  return {
    generatedAtIso: nowEpochMs.toISOString(),
    sources: providers.map(sourceFromProvider)
  };
}

function sourceFromProvider(provider: UsageDashboardProvider): FuelSidebarSource {
  const windows = provider.windows.map(windowFromWindow);
  const available = windows.filter(window => !window.missing);
  const worst = available.reduce<FuelSidebarWindow | undefined>(
    (current, window) => (current === undefined || (window.remainingPercent ?? 100) < (current.remainingPercent ?? 100) ? window : current),
    undefined
  );
  return {
    id: provider.machineLabel ? `${provider.machineLabel}/${provider.provider}` : provider.provider,
    label: provider.label,
    kind: provider.machineLabel ? 'remote' : 'local',
    provider: provider.provider,
    stale: provider.stale,
    lastUpdatedIso: provider.lastUpdatedIso,
    ...(provider.error ? { error: provider.error } : {}),
    available: available.length > 0,
    ...(worst?.level ? { summaryLevel: worst.level } : {}),
    ...(worst?.remainingPercent !== undefined ? { summaryRemainingPercent: worst.remainingPercent } : {}),
    windows,
    ...creditsFromProvider(provider)
  };
}

function windowFromWindow(window: UsageDashboardWindow): FuelSidebarWindow {
  return {
    key: window.key,
    label: window.label,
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
  // sanitizeOpenAiCredits guarantees an observation timestamp whenever a balance exists; an
  // absent timestamp is treated as old rather than guessed fresh.
  const stale = observedAt === undefined || isStale(observedAt);
  return {
    credits: {
      balance: provider.credits,
      stale,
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
