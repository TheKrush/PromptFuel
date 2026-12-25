import * as path from 'node:path';
import * as vscode from 'vscode';

import { getConfig } from '../config';
import { getEnabledProvidersFromSources, resolveConfiguredSourcesFromInspection, resolveSourcesFromRaw } from '../configSources';
import type { SourceConfigEntry } from '../types';
import { logPromptFuel } from '../logger';
import type { Alert } from './evaluate';
import { fetchFeed } from './feed';
import { BonusFuelMonitor, DEFAULT_INTERVAL_MINUTES, type BonusFuelConfig } from './monitor';
import { ATTRIBUTION_URL, USAGE_SETTINGS_URLS, buildBonusFuelView, eventUrl, type BonusFuelView } from './view';

const MAX_POPUPS = 3;
const FEED_PROVIDERS = { claude: 'anthropic', codex: 'openai' } as const;

let monitor: BonusFuelMonitor | undefined;

/** State is shared by all windows, so the default provider list ignores workspace-level source settings. */
function userLevelProviders(): string[] {
  const globalValue = vscode.workspace.getConfiguration('promptFuel').inspect<Record<string, Partial<SourceConfigEntry>>>('sources')?.globalValue;
  const sources = resolveSourcesFromRaw(resolveConfiguredSourcesFromInspection({ globalValue }));
  return getEnabledProvidersFromSources(sources)
    .map(provider => (FEED_PROVIDERS as Record<string, string | undefined>)[provider])
    .filter((p): p is string => Boolean(p));
}

/** The opt-in switches are user-level only, so a workspace cannot turn on network access or popups. */
export function readBonusFuelConfig(): BonusFuelConfig {
  const cfg = vscode.workspace.getConfiguration('promptFuel.bonusFuel');
  const userFlag = (key: string) => cfg.inspect<boolean>(key)?.globalValue === true;
  const configured = cfg.get<unknown>('providers');
  const providers = Array.isArray(configured) ? configured.filter((item): item is string => typeof item === 'string') : [];
  const days = cfg.get<unknown>('expiryReminderDays');
  return {
    enabled: userFlag('enabled'),
    notifications: userFlag('notifications'),
    intervalMinutes: Number(cfg.get('intervalMinutes') ?? DEFAULT_INTERVAL_MINUTES),
    providers: providers.length > 0 ? providers : userLevelProviders(),
    reminderDays: Array.isArray(days) ? days.filter((item): item is number => typeof item === 'number' && item > 0) : []
  };
}

export function getBonusFuelView(): BonusFuelView {
  const config = readBonusFuelConfig();
  return buildBonusFuelView(config, config.enabled ? monitor?.snapshot() : undefined);
}

async function open(url: string | undefined): Promise<void> {
  if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
}

/** Dashboard link requests name a target; the URL is always built here. */
export async function openBonusFuelLink(target: string): Promise<void> {
  if (target === 'home') await open(ATTRIBUTION_URL);
  else if (target === 'usage:openai' || target === 'usage:anthropic') await open(USAGE_SETTINGS_URLS[target.slice('usage:'.length)]);
  else await open(eventUrl(target));
}

export async function enableBonusFuel(): Promise<void> {
  await vscode.workspace.getConfiguration('promptFuel.bonusFuel').update('enabled', true, vscode.ConfigurationTarget.Global);
}

export async function checkBonusFuelNow(): Promise<void> {
  await monitor?.checkNow();
}

export function dismissBonusFuel(slugs: readonly string[]): void {
  monitor?.dismiss(slugs);
}

export function restoreBonusFuel(slugs: readonly string[]): void {
  monitor?.restore(slugs);
}

export function restoreAllBonusFuel(): void {
  monitor?.restoreAllDismissed();
}

function present(alerts: Alert[]): void {
  for (const alert of alerts.slice(0, MAX_POPUPS)) {
    const actions = [
      ...(alert.slug ? ['Details'] : []),
      ...(alert.provider && USAGE_SETTINGS_URLS[alert.provider] ? ['Usage settings'] : []),
      ...(alert.kind === 'reminder' ? ['Stop reminders'] : [])
    ];
    void vscode.window.showInformationMessage(`PromptFuel Bonus Fuel: ${alert.message}`, ...actions).then(choice => {
      if (choice === 'Details') void open(eventUrl(alert.slug ?? ''));
      else if (choice === 'Usage settings') void open(USAGE_SETTINGS_URLS[alert.provider ?? '']);
      else if (choice === 'Stop reminders') monitor?.mute(alert.muteSlugs ?? []);
    });
  }
  if (alerts.length > MAX_POPUPS) {
    void vscode.window.showInformationMessage(`PromptFuel Bonus Fuel: ${alerts.length - MAX_POPUPS} more announcements are listed in the dashboard. Source: QuotaResets.`);
  }
}

export function registerBonusFuel(context: vscode.ExtensionContext, onChanged: () => void): void {
  const instance = new BonusFuelMonitor({
    storageDir: path.join(getConfig().stateDirectory, 'bonus-fuel'),
    readConfig: readBonusFuelConfig,
    fetchFeed: (signal, validators) => fetchFeed(signal, validators),
    present,
    log: message => logPromptFuel(message),
    warn: message => void vscode.window.showWarningMessage(message),
    changed: onChanged
  });
  monitor = instance;
  context.subscriptions.push(
    { dispose: () => instance.dispose() },
    // Two hidden, generic commands let another notifier hand its announcements over without duplicates.
    vscode.commands.registerCommand('promptFuel.bonusFuel.getNotificationOwnership', () => ({ version: 1, providers: instance.ownedProviders() })),
    vscode.commands.registerCommand('promptFuel.bonusFuel.importState', (state: unknown) => instance.importState(state)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('promptFuel.bonusFuel') || event.affectsConfiguration('promptFuel.sources')) instance.start();
    })
  );
  instance.start();
}
