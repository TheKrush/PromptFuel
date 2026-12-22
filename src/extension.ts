import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getConfig, setInternalStateDirectory } from './config';
import { buildUsageMeterDiscoveryItems, UsageMeterDiscoveryItem } from './display/meterDiscovery';
import { disposePromptFuelLogger, logPromptFuel } from './logger';
import { registerPromptFuelPanelCommands } from './panel/promptFuelPanel';
import { buildUsageDashboardModel } from './panel/usageDashboardModel';
import { buildOpenAiAnalyticsDashboard, liveQuotaFromProviderStates } from './panel/dashboard/openAiAnalyticsDashboard';
import {
  loadOpenAiAnalyticsCache,
  refreshOpenAiAnalytics,
  getOpenAiAnalyticsSnapshot
} from './providers/openAiAnalyticsController';
import { readMachineSnapshots } from './snapshot/readMachineSnapshots';
import { applyStatusBarItem, createStatusBarItem } from './statusBar';
import { loadModelPricingCsv } from './modelPricing';
import {
  cancelDebouncedRefresh,
  clearRefreshTimers,
  configureWatchers,
  disposeWatchers
} from './watchers';
import {
  clearResetRefreshTimer,
  disposeRefreshController,
  getHistoryViews,
  getLatestUsageState,
  initRefreshController,
  refreshNow
} from './refreshController';
import { formatCountdown } from './usageTime';

let combinedStatusItem: vscode.StatusBarItem;

function logSwallowedError(context: string, err: unknown): void {
  logPromptFuel(`${context} failed`, err);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setInternalStateDirectory(context.globalStorageUri.fsPath);
  const extensionMode = context.extensionMode === vscode.ExtensionMode.Development
    ? 'development'
    : context.extensionMode === vscode.ExtensionMode.Test
      ? 'test'
      : 'production';
  const extensionVersion = typeof context.extension.packageJSON.version === 'string'
    ? context.extension.packageJSON.version
    : 'unknown';
  logPromptFuel(`Activation started mode=${extensionMode} version=${extensionVersion}.`);
  combinedStatusItem = createStatusBarItem(1, 'PromptFuel loading...');
  context.subscriptions.push(combinedStatusItem);

  try {
    await loadModelPricingCsv(context.extensionPath);
    logPromptFuel('Model pricing CSV loaded.');
  } catch (err) {
    logSwallowedError('Loading model pricing CSV', err);
  }

  initRefreshController({
    onStatusUpdate: (text, tooltip) => applyStatusBarItem(
      combinedStatusItem,
      text,
      tooltip,
      getConfig().enabledProviders.includes('codex'),
      getConfig().enabledProviders.includes('claude')
    ),
    onHistoryFullyLoaded: () => {
      // A plain info message with no action buttons; VS Code auto-dismisses it
      // into the bell icon after a few seconds, so this never requires interaction.
      void vscode.window.showInformationMessage('PromptFuel: full usage history loaded.');
    }
  });

  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.refresh', () => refreshNow({ trigger: 'manual', allowAuthenticated: true, manual: true, bypassAuthenticatedBackoff: true })));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.openDataFolder', () => openStateFolder()));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.upgradeSnapshotFiles', () => validateSnapshotFiles()));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.showAvailableUsageMeters', () => showAvailableUsageMeters()));

  // Seed the OpenAI Analytics tab from its sanitized disk cache; network fetches
  // happen only through the throttled dashboard refresh paths.
  void loadOpenAiAnalyticsCache(getConfig().stateDirectory)
    .catch(error => logPromptFuel('Loading OpenAI analytics cache failed', error));

  registerPromptFuelPanelCommands(context, {
    refreshNow: () => refreshNow({ trigger: 'dashboard', allowAuthenticated: true, manual: true, bypassAuthenticatedBackoff: true, suppressPanelBroadcast: true }),
    refreshOpenAiAnalytics: (days?: number) => {
      const cfg = getConfig();
      // Analytics reuse the Codex auth, so they follow the Codex source: a Codex-disabled
      // environment never reads Codex credentials or contacts the analytics endpoints.
      return refreshOpenAiAnalytics(cfg.stateDirectory, {
        enabled: cfg.enabledProviders.includes('codex'),
        ...(days !== undefined ? { days, force: true } : {})
      });
    },
    getUsageDashboardModel: () => {
      const cfg = getConfig();
      const state = getLatestUsageState();
      const historyViews = getHistoryViews();
      return buildUsageDashboardModel({
        states: state.providerStates,
        claudeUsageHistory: historyViews.claudeUsageHistory,
        codexCorrelatedHistory: historyViews.codexCorrelatedHistory,
        enabledProviders: cfg.enabledProviders,
        remoteProviderGroups: state.remoteProviderGroups.length > 0 ? state.remoteProviderGroups : undefined,
        selectedRemoteProviders: state.selectedRemoteProviders.length > 0 ? state.selectedRemoteProviders : undefined,
        remoteUsage: state.remoteUsage,
        aliasMap: cfg.snapshot.remoteMachineLabels,
        normalizedSources: cfg.normalizedSources,
        weekStartsOn: cfg.weekStartsOn,
        historyProgress: state.historyProgress,
        meterVisibility: cfg.meterVisibility,
        openaiAnalytics: buildOpenAiAnalyticsDashboard(getOpenAiAnalyticsSnapshot(), {
          codexEnabled: cfg.enabledProviders.includes('codex'),
          accountLabel: cfg.normalizedSources.codex?.label,
          liveQuota: liveQuotaFromProviderStates(state.providerStates)
        })
      });
    }
  });
  logPromptFuel('Commands registered.');

  const watcherDeps = {
    onRefresh: (trigger: 'timer' | 'watcher') => void refreshNow({ trigger }),
    onClearResetRefresh: clearResetRefreshTimer
  };

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('promptFuel')) {
      configureWatchers(context, watcherDeps);
      void refreshNow({ trigger: 'config', allowAuthenticated: true });
    }
  }));

  configureWatchers(context, watcherDeps);
  void refreshNow({ trigger: 'startup', allowAuthenticated: true })
    .then(() => logPromptFuel('Startup refresh completed.'))
    .catch(error => logPromptFuel('Startup refresh failed', error));
  logPromptFuel('Activation completed; startup refresh scheduled.');
}

export function deactivate(): void {
  clearRefreshTimers();
  cancelDebouncedRefresh();
  clearResetRefreshTimer();
  disposeWatchers();
  disposeRefreshController();
  disposePromptFuelLogger();
}

async function openStateFolder(): Promise<void> {
  const cfg = getConfig();
  await fs.mkdir(cfg.stateDirectory, { recursive: true }).catch(err => logSwallowedError('state directory mkdir', err));
  await vscode.env.openExternal(vscode.Uri.file(cfg.stateDirectory));
}

async function validateSnapshotFiles(): Promise<void> {
  const cfg = getConfig();
  const paths: string[] = [];
  const snapshotsDir = path.join(cfg.stateDirectory, 'snapshots');
  paths.push(snapshotsDir);
  if (cfg.snapshot.path) {
    const resolved = path.resolve(cfg.snapshot.path);
    if (!paths.includes(resolved)) {
      paths.push(resolved);
    }
  }

  let validated = 0;
  let errors = 0;
  for (const readPath of paths) {
    const result = await readMachineSnapshots({ readEnabled: true, readPath });
    validated += result.snapshots.length;
    errors += result.errors.length;
  }

  if (validated === 0 && errors === 0) {
    void vscode.window.showInformationMessage('PromptFuel: No compatible snapshot files found to validate.');
  } else if (errors > 0) {
    void vscode.window.showWarningMessage(`PromptFuel: Snapshot validation completed with errors. ${validated} compatible snapshot file(s) validated; ${errors} validation error(s) found.`);
  } else {
    void vscode.window.showInformationMessage(`PromptFuel: Snapshot validation complete. ${validated} compatible snapshot file(s) validated.`);
  }
}

interface UsageMeterQuickPickItem extends vscode.QuickPickItem {
  meterId: string;
}

async function showAvailableUsageMeters(): Promise<void> {
  try {
    const cfg = getConfig();
    const state = getLatestUsageState();
    const discovered = buildUsageMeterDiscoveryItems(state.providerStates, cfg.meterVisibility);

    if (discovered.length === 0) {
      void vscode.window.showInformationMessage('PromptFuel: no provider usage meters are currently reported.');
      return;
    }

    const items = discovered.map(item => toUsageMeterQuickPickItem(item));
    const selected = await vscode.window.showQuickPick(items, {
      title: 'PromptFuel: Available Usage Meters',
      placeHolder: 'Select a meter to copy its ID',
      matchOnDescription: true,
      matchOnDetail: true
    });

    if (!selected) {
      return;
    }

    await vscode.env.clipboard.writeText(selected.meterId);
    void vscode.window.showInformationMessage(
      `PromptFuel: copied meter ID "${selected.meterId}". Paste it into promptFuel.visibleUsageMeters to show it.`
    );
  } catch (err) {
    logSwallowedError('Showing available usage meters', err);
  }
}

function toUsageMeterQuickPickItem(item: UsageMeterDiscoveryItem): UsageMeterQuickPickItem {
  const descriptionParts = [item.label];
  if (item.usedPercentage !== undefined) {
    descriptionParts.push(`${item.usedPercentage}% used`);
  }

  const governingSetting = item.category === 'extraUsage' ? 'promptFuel.showExtraUsage' : 'promptFuel.visibleUsageMeters';
  const detailParts = [
    `Provider: ${item.provider}`,
    item.visible ? 'Currently shown' : 'Currently hidden',
    `Governed by ${governingSetting}`
  ];
  if (item.resetsAtEpochSeconds !== undefined) {
    detailParts.push(`Resets ${formatCountdown(item.resetsAtEpochSeconds)}`);
  }
  if (item.windowSeconds !== undefined) {
    detailParts.push(`Window ${item.windowSeconds}s`);
  }

  return {
    label: item.id,
    description: descriptionParts.join(' · '),
    detail: detailParts.join(' · '),
    meterId: item.id
  };
}

