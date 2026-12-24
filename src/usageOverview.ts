/** Pure builder for the Usage Overview Quick Pick. No `vscode` import; renders shared state only, never fetches. */

import { addThousandsSeparators, quotaIndicatorForRemaining } from './display/format';
import { creditObservationStale } from './quota/openAiCredits';
import type { UsageDashboardProvider, UsageDashboardWindow } from './panel/usageDashboardModel';
import type { DisplayMode } from './types';
import { formatCountdown } from './usageTime';

export type UsageOverviewAction = 'openDashboard' | 'refresh' | 'toggleDensity';

export interface UsageOverviewItem {
  kind: 'source' | 'separator' | 'action';
  label: string;
  description?: string;
  detail?: string;
  /** What picking this row does; separators carry none. */
  action?: UsageOverviewAction;
}

/** Density cycle for the overview's switch action; order matches `promptFuel.statusBarDensity` semantics. */
export const DENSITY_CYCLE: readonly DisplayMode[] = ['standard', 'compact', 'summary'];

export function nextDensity(current: DisplayMode): DisplayMode {
  const index = DENSITY_CYCLE.indexOf(current);
  return index === -1 ? 'standard' : DENSITY_CYCLE[(index + 1) % DENSITY_CYCLE.length]!;
}

interface SourceEntry extends UsageOverviewItem {
  kind: 'source';
  action: UsageOverviewAction;
  /** Worst remaining percent; undefined when the source has no usable window. Drives worst-first sorting. */
  order: number | undefined;
}

export function buildUsageOverviewItems(providers: UsageDashboardProvider[], density: DisplayMode): UsageOverviewItem[] {
  if (providers.length === 0) {
    return [];
  }
  const entries = providers.map(sourceEntry);
  // Worst first (ascending remaining); unavailable sources last; ties keep configured order.
  entries.sort((left, right) =>
    (left.order ?? Number.POSITIVE_INFINITY) - (right.order ?? Number.POSITIVE_INFINITY));

  const items: UsageOverviewItem[] = entries.map(({ kind, label, description, detail, action }) => ({
    kind, label, description, detail, action
  }));
  items.push({ kind: 'separator', label: 'Actions' });
  items.push({ kind: 'action', label: 'Refresh Now', action: 'refresh' });
  items.push({ kind: 'action', label: 'Open Dashboard', action: 'openDashboard' });
  items.push({ kind: 'action', label: `Switch density (next: ${nextDensity(density)})`, action: 'toggleDensity' });
  return items;
}

function sourceEntry(provider: UsageDashboardProvider): SourceEntry {
  const usable = provider.windows.filter(window => window.available && window.remainingPercent !== undefined);
  if (usable.length === 0) {
    return {
      kind: 'source',
      label: `${quotaIndicatorForRemaining(undefined, true)} ${provider.label}`,
      description: 'No quota values reported',
      ...(provider.stale ? { detail: 'stale reading' } : {}),
      action: 'openDashboard',
      order: undefined
    };
  }

  const worst = usable.reduce((minimum, window) =>
    ((window.remainingPercent ?? 0) < (minimum.remainingPercent ?? 0) ? window : minimum));
  const description = usable
    .map(window => `${window.label} ${Math.round(window.remainingPercent!)}%${window.health === 'stale' ? '~' : ''}`)
    .join(' \u00B7 ');

  const detailParts: string[] = [];
  const nextReset = earliestFutureReset(usable);
  if (nextReset) {
    detailParts.push(`Next reset ${formatCountdown(nextReset.epochSeconds)} (${nextReset.label})`);
  }
  if (provider.credits !== undefined) {
    const stale = creditObservationStale(provider.creditsObservedAtEpochMs);
    detailParts.push(`${stale ? '~' : ''}${addThousandsSeparators(String(Math.floor(provider.credits)))}cr${stale ? ' (stale balance)' : ''}`);
  }
  if (provider.stale) {
    detailParts.push('stale reading');
  }

  return {
    kind: 'source',
    label: `${quotaIndicatorForRemaining(worst.remainingPercent)} ${provider.label}`,
    description,
    ...(detailParts.length > 0 ? { detail: detailParts.join(' \u00B7 ') } : {}),
    action: 'openDashboard',
    order: worst.remainingPercent
  };
}

function earliestFutureReset(windows: UsageDashboardWindow[]): { epochSeconds: number; label: string } | undefined {
  let earliest: { epochSeconds: number; label: string } | undefined;
  for (const window of windows) {
    if (!window.resetIso) {
      continue;
    }
    const epochMs = Date.parse(window.resetIso);
    if (!Number.isFinite(epochMs) || epochMs <= Date.now()) {
      continue;
    }
    const epochSeconds = epochMs / 1000;
    if (!earliest || epochSeconds < earliest.epochSeconds) {
      earliest = { epochSeconds, label: window.label };
    }
  }
  return earliest;
}
