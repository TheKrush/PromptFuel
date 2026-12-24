import * as vscode from 'vscode';

import { getConfig } from '../config';
import { buildUsageMeterDiscoveryItems } from '../display/meterDiscovery';
import { getLatestUsageState } from '../refreshController';
import { KNOWN_PROVIDERS } from '../types';
import { SETTING_KEYS, applySourceUpdate, validSettingUpdate, type RawSources } from './settingsModel';

export interface SettingsPageModel {
  values: Record<string, unknown>;
  /** Keys a workspace overrides, so a change here would not take effect in this window. */
  overridden: string[];
  sources: Array<{ id: string; enabled: boolean; statusBar: boolean; sidebar: boolean; label: string; shortLabel: string }>;
  meters: Array<{ id: string; label: string; selected: boolean; extra: boolean }>;
}

export function buildSettingsPageModel(): SettingsPageModel {
  const vsConfig = vscode.workspace.getConfiguration('promptFuel');
  const cfg = getConfig();
  const values: Record<string, unknown> = {};
  const overridden: string[] = [];
  for (const key of SETTING_KEYS) {
    values[key] = vsConfig.get(key);
    const inspected = vsConfig.inspect(key);
    if (inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined) overridden.push(key);
  }
  if (vsConfig.inspect('sources')?.workspaceValue !== undefined) overridden.push('sources');

  return {
    values,
    overridden,
    sources: Object.keys(KNOWN_PROVIDERS).map(id => {
      const entry = cfg.normalizedSources[id];
      return entry
        ? { id, enabled: entry.enabled, statusBar: entry.statusBar, sidebar: entry.sidebar ?? true, label: entry.label, shortLabel: entry.shortLabel }
        : { id, ...KNOWN_PROVIDERS[id], sidebar: KNOWN_PROVIDERS[id].sidebar ?? true, enabled: false };
    }),
    meters: buildUsageMeterDiscoveryItems(getLatestUsageState().providerStates, cfg.meterVisibility)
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
