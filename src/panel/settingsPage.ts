import * as vscode from 'vscode';

import { getConfig } from '../config';
import { resolveMachineScopedSettingFromInspection } from '../configSources';
import { buildUsageMeterDiscoveryItems } from '../display/meterDiscovery';
import { getLatestUsageState } from '../refreshController';
import { KNOWN_PROVIDERS, LOCAL_PROVIDER_IDS } from '../types';
import { PROVIDER_LABELS } from '../bonusFuel/evaluate';
import {
  SETTING_KEYS, addImportedSource, applyFoldUpdate, applySourceUpdate, removeImportedSource, validSettingUpdate,
  type RawFolds, type RawSources
} from './settingsModel';

export interface ImportedSourceSettingsEntry {
  id: string;
  machineLabel: string;
  provider: string;
  enabled: boolean;
  statusBar: boolean;
  sidebar: boolean;
  label: string;
  shortLabel: string;
  /** What the snapshot folder holds for it now. */
  snapshot: 'fresh' | 'stale' | 'none';
}

export interface SettingsPageModel {
  values: Record<string, unknown>;
  /** Keys a workspace overrides, so a change here would not take effect in this window. */
  overridden: string[];
  sources: Array<{ id: string; enabled: boolean; statusBar: boolean; sidebar: boolean; label: string; shortLabel: string }>;
  /** Imported sources in the configured set. */
  importedSources: ImportedSourceSettingsEntry[];
  /** Found in the snapshot folder but not in the set, so they can only be added. */
  discoveredSources: Array<{ id: string; stale: boolean }>;
  /** Which machine's history counts as another's, as stored; `active` is false for an entry the rules ignore. */
  folds: Array<{ source: string; destination: string; active: boolean }>;
  announcementProviders: Array<{ id: string; label: string }>;
  meters: Array<{ id: string; label: string; selected: boolean; extra: boolean }>;
}

const USER_OR_MACHINE_SCOPED_DEFAULTS: Readonly<Record<string, unknown>> = {
  'snapshot.enabled': false,
  'snapshot.machineLabel': '',
  'snapshot.path': '',
  'bonusFuel.enabled': false,
  'bonusFuel.notifications': false,
  'bonusFuel.providers': [],
  'bonusFuel.expiryReminderDays': [7, 1],
  'bonusFuel.intervalMinutes': 30
};

export function buildSettingsPageModel(): SettingsPageModel {
  const vsConfig = vscode.workspace.getConfiguration('promptFuel');
  const cfg = getConfig();
  const latestState = getLatestUsageState();
  const values: Record<string, unknown> = {};
  const overridden: string[] = [];
  for (const key of SETTING_KEYS) {
    const inspected = vsConfig.inspect(key);
    if (Object.prototype.hasOwnProperty.call(USER_OR_MACHINE_SCOPED_DEFAULTS, key)) {
      values[key] = resolveMachineScopedSettingFromInspection(
        inspected,
        USER_OR_MACHINE_SCOPED_DEFAULTS[key]
      ).value;
      continue;
    }
    values[key] = vsConfig.get(key);
    if (inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined) overridden.push(key);
  }
  if (vsConfig.inspect('sources')?.workspaceValue !== undefined) overridden.push('sources');

  const found = new Map(latestState.importedSources.map(source => [source.id, source]));
  const importedSources = Object.entries(cfg.normalizedSources)
    .filter(([id]) => !LOCAL_PROVIDER_IDS.has(id))
    .map(([id, entry]): ImportedSourceSettingsEntry => {
      const slash = id.indexOf('/');
      const snapshot = found.get(id);
      return {
        id,
        machineLabel: slash > 0 ? id.slice(0, slash) : id,
        provider: slash > 0 ? id.slice(slash + 1) : '',
        enabled: entry.enabled,
        statusBar: entry.statusBar,
        sidebar: entry.sidebar ?? true,
        label: entry.label,
        shortLabel: entry.shortLabel,
        snapshot: !snapshot ? 'none' : snapshot.stale ? 'stale' : 'fresh'
      };
    });
  const folds = Object.entries(storedFolds() ?? {}).map(([source, destination]) => ({
    source,
    destination: String(destination),
    active: cfg.snapshot.foldedMachines.has(source.trim())
  }));

  return {
    values,
    overridden,
    sources: Object.keys(KNOWN_PROVIDERS).map(id => {
      const entry = cfg.normalizedSources[id];
      return entry
        ? { id, enabled: entry.enabled, statusBar: entry.statusBar, sidebar: entry.sidebar ?? true, label: entry.label, shortLabel: entry.shortLabel }
        : { id, ...KNOWN_PROVIDERS[id], sidebar: KNOWN_PROVIDERS[id].sidebar ?? true, enabled: false };
    }),
    importedSources: importedSources.sort((a, b) => a.id.localeCompare(b.id)),
    discoveredSources: [...found.values()]
      .filter(source => !cfg.normalizedSources[source.id])
      .map(({ id, stale }) => ({ id, stale }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    folds,
    announcementProviders: Object.entries(PROVIDER_LABELS).map(([id, label]) => ({ id, label })),
    meters: buildUsageMeterDiscoveryItems(latestState.providerStates, cfg.meterVisibility)
      .map(item => ({ id: item.id, label: `${item.provider}: ${item.label}`, selected: item.visible, extra: item.category === 'extraUsage' }))
  };
}

function storedFolds(): RawFolds | undefined {
  const stored = vscode.workspace.getConfiguration('promptFuel').inspect<unknown>('snapshot.foldedMachines')?.globalValue;
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as RawFolds : undefined;
}

/** Writes one validated user-level setting. Returns false for anything outside the allowlist. */
export async function applySettingsMessage(message: Record<string, unknown>): Promise<boolean> {
  const vsConfig = vscode.workspace.getConfiguration('promptFuel');
  const write = async (key: string, value: unknown): Promise<boolean> => {
    if (value === undefined) return false;
    await vsConfig.update(key, value, vscode.ConfigurationTarget.Global);
    return true;
  };
  const sources = () => vsConfig.inspect<RawSources>('sources')?.globalValue;
  switch (message.command) {
    case 'setSource':
      return write('sources', applySourceUpdate(sources(), message.id, message.field, message.value));
    case 'addSource':
      return write('sources', addImportedSource(sources(), message.id));
    case 'removeSource':
      return write('sources', removeImportedSource(sources(), message.id));
    case 'setFold':
      return write('snapshot.foldedMachines', applyFoldUpdate(storedFolds(), message.source, message.destination, getConfig().snapshot.machineLabel));
    default:
      return validSettingUpdate(message.key, message.value) ? write(message.key, message.value) : false;
  }
}
