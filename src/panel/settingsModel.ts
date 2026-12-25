/** Validation for the graphical settings and onboarding pages. No `vscode` import. */

import { KNOWN_PROVIDERS, LOCAL_PROVIDER_IDS, type SourceConfigEntry } from '../types';

export type RawSources = Record<string, Partial<SourceConfigEntry>>;

type Check = (value: unknown) => boolean;

const flag: Check = value => typeof value === 'boolean';
const oneOf = (...options: string[]): Check => value => typeof value === 'string' && options.includes(value);
const numberIn = (min: number, max: number): Check => value =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (max: number): Check => value => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f]/.test(value);

/** Every setting the pages may write. `sources` and `foldedMachines` are deliberately not here. */
const WRITABLE: Readonly<Record<string, Check>> = {
  'statusBarDensity': oneOf('standard', 'compact', 'summary'),
  'statusBarClickAction': oneOf('dashboard', 'overview'),
  'statusBarCompactShowCredits': flag,
  'statusBarCompactShowExtraUsage': flag,
  'sidebarShowSourceTags': flag,
  'opencode.enabled': flag,
  'weekStartsOn': oneOf('sunday', 'monday', 'saturday'),
  'refreshIntervalMinutes': numberIn(1, 1440),
  'showExtraUsage': flag,
  'visibleUsageMeters': value => Array.isArray(value) && value.length <= 40 && value.every(text(64)),
  'snapshot.enabled': flag,
  'snapshot.machineLabel': text(64),
  'snapshot.path': text(400),
  'refills.notifyFiveHour': flag,
  'refills.notifySevenDay': flag,
  'refills.fiveHourMinimumUsedPercent': numberIn(0, 100),
  'refills.sevenDayMinimumUsedPercent': numberIn(0, 100),
  'bonusFuel.enabled': flag,
  'bonusFuel.notifications': flag
};

export function validSettingUpdate(key: unknown, value: unknown): key is string {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(WRITABLE, key) && WRITABLE[key](value);
}

export const SETTING_KEYS = Object.keys(WRITABLE);

export function isValidImportedSourceId(id: unknown): id is string {
  if (typeof id !== 'string' || id.length < 3 || id.length > 96 || /[\u0000-\u001f]/.test(id)) {
    return false;
  }
  const slash = id.indexOf('/');
  if (slash <= 0 || slash >= id.length - 1 || id.indexOf('/', slash + 1) !== -1) {
    return false;
  }
  const machine = id.slice(0, slash);
  const provider = id.slice(slash + 1);
  if (machine === '.' || machine === '..' || machine.includes('\\')) {
    return false;
  }
  return provider === 'claude' || provider === 'codex';
}

/**
 * A non-empty `promptFuel.sources` replaces the defaults, so the result always carries the complete
 * set: all local providers plus whatever else was already configured. Returns undefined when the
 * change is not allowed.
 */
export function applySourceUpdate(
  current: RawSources | undefined,
  id: unknown,
  field: unknown,
  value: unknown
): RawSources | undefined {
  if (typeof id !== 'string' || (!LOCAL_PROVIDER_IDS.has(id) && !isValidImportedSourceId(id))) return undefined;
  const allowed = field === 'enabled' || field === 'statusBar' || field === 'sidebar' ? flag(value)
    : (field === 'label' || field === 'shortLabel') && text(40)(value);
  if (!allowed) return undefined;
  const base: RawSources = current && Object.keys(current).length > 0 ? { ...current } : {};
  if (!current || Object.keys(current).length === 0) {
    for (const [providerId, defaults] of Object.entries(KNOWN_PROVIDERS)) base[providerId] = { ...defaults };
  }
  // A provider absent from a configured set is disabled; keep it that way unless this change enables it.
  for (const providerId of LOCAL_PROVIDER_IDS) {
    base[providerId] ??= { ...KNOWN_PROVIDERS[providerId], enabled: false };
  }
  if (!LOCAL_PROVIDER_IDS.has(id) && !base[id]) {
    base[id] = {
      enabled: true,
      label: id,
      shortLabel: id.charAt(0).toUpperCase(),
      statusBar: true,
      sidebar: true
    };
  }
  base[id] = { ...base[id], [field as string]: value };
  return base;
}

/** Onboarding opens by itself only for an install with no earlier PromptFuel state of any kind. */
export function shouldOfferOnboarding(input: { seen: boolean; hasPriorState: boolean }): boolean {
  return !input.seen && !input.hasPriorState;
}
