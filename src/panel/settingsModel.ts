/** Validation for the graphical settings and onboarding pages. No `vscode` import. */

import { PROVIDER_LABELS } from '../bonusFuel/evaluate';
import { normalizeConfiguredSnapshotPath } from '../configSources';
import { resolveMachineFolds } from '../snapshot/machineFold';
import { KNOWN_PROVIDERS, LOCAL_PROVIDER_IDS, type SourceConfigEntry } from '../types';

export type RawSources = Record<string, Partial<SourceConfigEntry>>;

type Check = (value: unknown) => boolean;

const flag: Check = value => typeof value === 'boolean';
const oneOf = (...options: string[]): Check => value => typeof value === 'string' && options.includes(value);
const numberIn = (min: number, max: number): Check => value =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (max: number): Check => value => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f]/.test(value);

const listOf = (max: number, item: Check): Check => value =>
  Array.isArray(value) && value.length <= max && new Set(value).size === value.length && value.every(item);

/** Settings written whole. `sources` and `snapshot.foldedMachines` hold several entries and change one at a time, below. */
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
  'visibleUsageMeters': listOf(40, text(64)),
  'snapshot.enabled': flag,
  'snapshot.machineLabel': text(64),
  'snapshot.path': value => text(400)(value) && ((value as string).trim() === '' || normalizeConfiguredSnapshotPath(value) !== ''),
  'refills.notifyFiveHour': flag,
  'refills.notifySevenDay': flag,
  'refills.fiveHourMinimumUsedPercent': numberIn(0, 100),
  'refills.sevenDayMinimumUsedPercent': numberIn(0, 100),
  'bonusFuel.enabled': flag,
  'bonusFuel.notifications': flag,
  'bonusFuel.providers': listOf(20, oneOf(...Object.keys(PROVIDER_LABELS))),
  'bonusFuel.expiryReminderDays': listOf(10, value => Number.isInteger(value) && numberIn(1, 365)(value)),
  'bonusFuel.intervalMinutes': numberIn(15, 1440)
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
  return LOCAL_PROVIDER_IDS.has(provider);
}

/**
 * A non-empty `promptFuel.sources` replaces the defaults, so every change writes the complete set:
 * all local providers plus whatever else was already configured.
 */
function completeSources(current: RawSources | undefined): RawSources {
  if (!current || Object.keys(current).length === 0) {
    return Object.fromEntries(Object.entries(KNOWN_PROVIDERS).map(([id, defaults]) => [id, { ...defaults }]));
  }
  const base = { ...current };
  // A provider absent from a configured set is disabled; keep it that way.
  for (const id of LOCAL_PROVIDER_IDS) base[id] ??= { ...KNOWN_PROVIDERS[id], enabled: false };
  return base;
}

/** Changes one field of a source that is already in the set. Returns undefined when the change is not allowed. */
export function applySourceUpdate(
  current: RawSources | undefined,
  id: unknown,
  field: unknown,
  value: unknown
): RawSources | undefined {
  if (typeof id !== 'string') return undefined;
  const allowed = field === 'enabled' || field === 'statusBar' || field === 'sidebar' ? flag(value)
    : (field === 'label' || field === 'shortLabel') && text(40)(value);
  const base = completeSources(current);
  if (!allowed || !Object.hasOwn(base, id)) return undefined;
  base[id] = { ...base[id], [field as string]: value };
  return base;
}

/** Adds an imported source, shown everywhere. Only this puts one in the set, so no other change can. */
export function addImportedSource(current: RawSources | undefined, id: unknown): RawSources | undefined {
  const base = completeSources(current);
  if (!isValidImportedSourceId(id) || Object.hasOwn(base, id)) return undefined;
  const taken = new Set(Object.entries(base).map(([key, entry]) => entry?.shortLabel || KNOWN_PROVIDERS[key]?.shortLabel || key.charAt(0).toUpperCase()));
  base[id] = { enabled: true, label: id, shortLabel: distinctShortLabel(id, taken), statusBar: true, sidebar: true };
  return base;
}

/** Takes an imported source out of the set. The machine's snapshot files are not touched. */
export function removeImportedSource(current: RawSources | undefined, id: unknown): RawSources | undefined {
  if (typeof id !== 'string' || LOCAL_PROVIDER_IDS.has(id) || !current || !Object.hasOwn(current, id)) return undefined;
  const { [id]: _removed, ...rest } = completeSources(current);
  return rest;
}

/** Machine initial plus the provider's own short label, such as `WX` for WATCHER/codex, numbered when taken. */
function distinctShortLabel(id: string, taken: ReadonlySet<string>): string {
  const provider = id.slice(id.indexOf('/') + 1);
  const base = `${id.charAt(0).toUpperCase()}${KNOWN_PROVIDERS[provider]?.shortLabel ?? provider.charAt(0).toUpperCase()}`;
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}${n}`;
  return candidate;
}

export type RawFolds = Record<string, unknown>;

/**
 * Counts one machine's history as another's, or stops doing so when `destination` is undefined.
 * Returns undefined when the rules in `resolveMachineFolds` would ignore the new entry or make it
 * cancel one that works now.
 */
export function applyFoldUpdate(
  current: RawFolds | undefined,
  source: unknown,
  destination: unknown,
  viewerLabel?: string
): RawFolds | undefined {
  if (typeof source !== 'string') return undefined;
  const { [source]: previous, ...rest } = current ?? {};
  if (destination === undefined) return previous === undefined ? undefined : rest;
  if (typeof destination !== 'string' || !text(64)(source) || !text(64)(destination)) return undefined;
  const from = source.trim();
  const next = { ...rest, [from]: destination.trim() };
  const after = resolveMachineFolds(next, viewerLabel).folds;
  const kept = [...resolveMachineFolds(rest, viewerLabel).folds.keys()].every(key => after.has(key));
  return after.get(from) === destination.trim() && kept ? next : undefined;
}

/** Onboarding opens by itself only for an install with no earlier PromptFuel state of any kind. */
export function shouldOfferOnboarding(input: { seen: boolean; hasPriorState: boolean }): boolean {
  return !input.seen && !input.hasPriorState;
}
