import * as vscode from 'vscode';

import { getConfig } from '../config';
import { buildUsageMeterDiscoveryItems } from '../display/meterDiscovery';
import { getLatestUsageState } from '../refreshController';
import { KNOWN_PROVIDERS, LOCAL_PROVIDER_IDS } from '../types';
import { SETTING_KEYS, applySourceUpdate, validSettingUpdate, type RawSources } from './settingsModel';

export interface ImportedSourceSettingsEntry {
  id: string;
  machineLabel: string;
  provider: string;
  enabled: boolean;
  statusBar: boolean;
  sidebar: boolean;
  label: string;
  shortLabel: string;
  stale: boolean;
  lastUpdatedIso?: string;
}

export interface SettingsPageModel {
  values: Record<string, unknown>;
  /** Keys a workspace overrides, so a change here would not take effect in this window. */
  overridden: string[];
  sources: Array<{ id: string; enabled: boolean; statusBar: boolean; sidebar: boolean; label: string; shortLabel: string }>;
  importedSources: ImportedSourceSettingsEntry[];
  meters: Array<{ id: string; label: string; selected: boolean; extra: boolean }>;
}

export function buildSettingsPageModel(): SettingsPageModel {
  const vsConfig = vscode.workspace.getConfiguration('promptFuel');
  const cfg = getConfig();
  const latestState = getLatestUsageState();
  const values: Record<string, unknown> = {};
  const overridden: string[] = [];
  for (const key of SETTING_KEYS) {
    values[key] = vsConfig.get(key);
    const inspected = vsConfig.inspect(key);
    if (inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined) overridden.push(key);
  }
  if (vsConfig.inspect('sources')?.workspaceValue !== undefined) overridden.push('sources');

  const importedMap = new Map<string, ImportedSourceSettingsEntry>();
  for (const group of latestState.remoteProviderGroups) {
    for (const remote of group.providers) {
      const machineLabel = remote.machineLabel ?? group.machineLabel;
      const id = `${machineLabel}/${remote.provider}`;
      const configured = cfg.normalizedSources[id];
      importedMap.set(id, {
        id,
        machineLabel,
        provider: remote.provider,
        enabled: configured ? configured.enabled : true,
        statusBar: configured ? configured.statusBar : true,
        sidebar: configured?.sidebar ?? true,
        label: configured?.label || remote.label || id,
        shortLabel: configured?.shortLabel || id.charAt(0).toUpperCase(),
        stale: group.stale || remote.stale,
        ...(remote.lastUpdatedIso ? { lastUpdatedIso: remote.lastUpdatedIso } : {})
      });
    }
  }
  for (const [id, entry] of Object.entries(cfg.normalizedSources)) {
    if (LOCAL_PROVIDER_IDS.has(id) || importedMap.has(id)) {
      continue;
    }
    const slash = id.indexOf('/');
    const machineLabel = slash > 0 ? id.slice(0, slash) : id;
    const provider = slash > 0 ? id.slice(slash + 1) : 'codex';
    importedMap.set(id, {
      id,
      machineLabel,
      provider,
      enabled: entry.enabled,
      statusBar: entry.statusBar,
      sidebar: entry.sidebar ?? true,
      label: entry.label,
      shortLabel: entry.shortLabel,
      stale: true
    });
  }

  return {
    values,
    overridden,
    sources: Object.keys(KNOWN_PROVIDERS).map(id => {
      const entry = cfg.normalizedSources[id];
      return entry
        ? { id, enabled: entry.enabled, statusBar: entry.statusBar, sidebar: entry.sidebar ?? true, label: entry.label, shortLabel: entry.shortLabel }
        : { id, ...KNOWN_PROVIDERS[id], sidebar: KNOWN_PROVIDERS[id].sidebar ?? true, enabled: false };
    }),
    importedSources: Array.from(importedMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
    meters: buildUsageMeterDiscoveryItems(latestState.providerStates, cfg.meterVisibility)
      .map(item => ({ id: item.id, label: `${item.provider}: ${item.label}`, selected: item.visible, extra: item.category === 'extraUsage' }))
  };
}

/** Writes one validated user-level setting. Returns false for anything outside the allowlist. */
export async function applySettingsMessage(message: Record<string, unknown>): Promise<boolean> {
  const vsConfig = vscode.workspace.getConfiguration('promptFuel');
  if (message.command === 'setSource') {
    const next = applySourceUpdate(vsConfig.inspect<RawSources>('sources')?.globalValue, message.id, message.field, message.value);
    if (!next) return false;
    await vsConfig.update('sources', next, vscode.ConfigurationTarget.Global);
    return true;
  }
  if (!validSettingUpdate(message.key, message.value)) return false;
  await vsConfig.update(message.key, message.value, vscode.ConfigurationTarget.Global);
  return true;
}
