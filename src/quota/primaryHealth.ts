/**
 * How healthy a source is, decided from its subscription windows and nothing else. Usage meters,
 * credits and display settings are shown beside the result but never change it.
 */

import type { UsageDashboardWindow } from '../panel/usageDashboardModel';

export type PrimaryWindowKey = 'sevenDay' | 'fiveHour';

export interface PrimaryWindowReading {
  key: PrimaryWindowKey;
  /** 0 to 100. Undefined means there is no usable value. */
  remainingPercent?: number;
  stale: boolean;
  /** False only when the provider says this window is unsupported or disabled. */
  expected?: boolean;
  resetsAtEpochSeconds?: number;
}

export interface PrimaryQuotaHealth {
  state: 'healthy' | 'at-risk' | 'exhausted' | 'unavailable';
  /** Lowest usable primary window; 7d wins ties. Undefined when unavailable. */
  worst?: PrimaryWindowReading & { remainingPercent: number };
  /** Any usable primary window is stale. */
  stale: boolean;
  /** Expected primary windows without a usable value, 7d first. */
  missing: PrimaryWindowKey[];
  /** The only permission to show a source as a bare healthy dot. */
  collapsible: boolean;
}

export const PRIMARY_HEALTHY_REMAINING_PERCENT = 50;

const PRIMARY_KEYS: readonly PrimaryWindowKey[] = ['sevenDay', 'fiveHour'];
export const PRIMARY_LABELS: Readonly<Record<PrimaryWindowKey, string>> = { sevenDay: '7d', fiveHour: '5h' };

export function evaluatePrimaryHealth(readings: readonly PrimaryWindowReading[]): PrimaryQuotaHealth {
  const missing: PrimaryWindowKey[] = [];
  let worst: PrimaryQuotaHealth['worst'];
  let stale = false;
  for (const key of PRIMARY_KEYS) {
    const reading = readings.find(entry => entry.key === key);
    const value = reading?.remainingPercent;
    if (!reading || value === undefined || !Number.isFinite(value)) {
      if (reading?.expected !== false) missing.push(key);
      continue;
    }
    stale ||= reading.stale;
    const remainingPercent = Math.max(0, Math.min(100, value));
    if (!worst || remainingPercent < worst.remainingPercent) {
      worst = { ...reading, remainingPercent };
    }
  }
  if (!worst) {
    return { state: 'unavailable', stale: false, missing, collapsible: false };
  }
  const state = worst.remainingPercent === 0
    ? 'exhausted'
    : worst.remainingPercent < PRIMARY_HEALTHY_REMAINING_PERCENT ? 'at-risk' : 'healthy';
  return { state, worst, stale, missing, collapsible: state === 'healthy' && !stale && missing.length === 0 };
}

/** Says which window is absent, so a percentage from the other one is not read as the whole picture. */
export function missingPrimaryNote(health: Pick<PrimaryQuotaHealth, 'missing'>): string | undefined {
  return health.missing.length > 0 ? `${health.missing.map(key => PRIMARY_LABELS[key]).join(', ')} missing` : undefined;
}

export function primaryReadingsFromDashboardWindows(windows: readonly UsageDashboardWindow[]): PrimaryWindowReading[] {
  return windows
    .filter((window): window is UsageDashboardWindow & { key: PrimaryWindowKey } => window.key === 'sevenDay' || window.key === 'fiveHour')
    .map(window => ({
      key: window.key,
      ...(window.available && window.remainingPercent !== undefined ? { remainingPercent: window.remainingPercent } : {}),
      stale: window.health === 'stale',
      ...(window.expected === false ? { expected: false } : {}),
      ...(window.resetIso ? { resetsAtEpochSeconds: Date.parse(window.resetIso) / 1000 } : {})
    }));
}
