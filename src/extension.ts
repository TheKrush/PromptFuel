import { readdirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { defaultStateDirectory, getConfig, setInternalStateDirectory } from './config';
import { buildUsageMeterDiscoveryItems, UsageMeterDiscoveryItem } from './display/meterDiscovery';
import { disposePromptFuelLogger, logPromptFuel } from './logger';
import { postUsageDashboardRefreshIfOpen, registerPromptFuelPanelCommands } from './panel/promptFuelPanel';
import { registerSetupPanel } from './panel/setupPanel';
import { shouldOfferOnboarding } from './panel/settingsModel';
import { registerFuelSidebarView } from './sidebar/fuelSidebarView';
import { buildFuelSidebarModel, filterSidebarProviders } from './sidebar/fuelSidebarModel';
import { buildUsageOverviewItems, nextDensity, type UsageOverviewAction, type UsageOverviewItem } from './usageOverview';
import { checkBonusFuelNow, dismissBonusFuel, enableBonusFuel, getBonusFuelView, openBonusFuelLink, registerBonusFuel, restoreAllBonusFuel, restoreBonusFuel } from './bonusFuel/register';
import { getRefillContext, initRefillService, observeRefills, toggleRefillMute } from './refills/service';
import { buildUsageDashboardModel, buildUsageProviders, type UsageDashboardModel, type UsageDashboardProvider } from './panel/usageDashboardModel';
import { buildOpenAiAnalyticsDashboard, liveQuotaFromProviderStates } from './panel/dashboard/openAiAnalyticsDashboard';
import { buildOpenCodeTelemetryDashboard } from './panel/dashboard/openCodeTelemetryDashboard';
import { readOpenCodeSessionUsage } from './providers/opencodeSessionUsage';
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

const ONBOARDING_KEY = 'promptFuel.onboarding.seen';

/** Any stored state or user setting means this is an existing user, who never gets the setup page unasked. */
function hasPriorState(context: vscode.ExtensionContext): boolean {
  const cfg = vscode.workspace.getConfiguration('promptFuel');
  const configured = ((context.extension.packageJSON?.contributes?.configuration?.properties ?? {}) as Record<string, unknown>);
  const hasSetting = Object.keys(configured).some(key => cfg.inspect(key.slice('promptFuel.'.length))?.globalValue !== undefined);
  const hasFiles = [context.globalStorageUri.fsPath, defaultStateDirectory()].some(directory => {
    try {
      return readdirSync(directory).length > 0;
    } catch {
      return false;
    }
  });
  return hasSetting || hasFiles || context.globalState.keys().length > 0;
}

function logSwallowedError(context: string, err: unknown): void {
  logPromptFuel(`${context} failed`, err);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setInternalStateDirectory(context.globalStorageUri.fsPath);
  // Must run before anything below writes state.
  const offerOnboarding = shouldOfferOnboarding({
    seen: context.globalState.get<boolean>(ONBOARDING_KEY) === true,
    hasPriorState: hasPriorState(context)
  });
  void context.globalState.update(ONBOARDING_KEY, true);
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
  combinedStatusItem.command = statusBarClickCommand();

  try {
    await loadModelPricingCsv(context.extensionPath);
    logPromptFuel('Model pricing CSV loaded.');
  } catch (err) {
    logSwallowedError('Loading model pricing CSV', err);
  }

  initRefillService(context);
  const refreshSidebar = registerFuelSidebarView(context, {
    refreshNow: () => refreshNow({ trigger: 'manual', allowAuthenticated: true, manual: true }),
    getSidebarModel: () => {
      const cfg = getConfig();
      return buildFuelSidebarModel(filterSidebarProviders(usageProviders(), cfg.normalizedSources), {
        showSourceTags: cfg.sidebarShowSourceTags
      });
    }
  });
  initRefreshController({
    onLiveQuota: (provider, state, accountChanged) =>
      (provider === 'claude' || provider === 'codex') ? observeRefills(provider, state, accountChanged) : Promise.resolve(),
    onStatusUpdate: (text, tooltip) => {
      combinedStatusItem.command = statusBarClickCommand();
      applyStatusBarItem(
        combinedStatusItem,
        text,
        tooltip,
        getConfig().enabledProviders.includes('codex'),
        getConfig().enabledProviders.includes('claude')
      );
      refreshSidebar();
    },
    onHistoryFullyLoaded: () => {
      // A plain info message with no action buttons; VS Code auto-dismisses it
      // into the bell icon after a few seconds, so this never requires interaction.
      void vscode.window.showInformationMessage('PromptFuel: full usage history loaded.');
    }
  });

  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.refresh', () => refreshNow({ trigger: 'manual', allowAuthenticated: true, manual: true, bypassAuthenticatedBackoff: true })));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.showUsageOverview', () => showUsageOverview()));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.openDataFolder', () => openStateFolder()));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.upgradeSnapshotFiles', () => validateSnapshotFiles()));
  context.subscriptions.push(vscode.commands.registerCommand('promptFuel.showAvailableUsageMeters', () => showAvailableUsageMeters()));

  // Seed the OpenAI Analytics tab from its sanitized disk cache; network fetches
  // happen only through the throttled dashboard refresh paths.
  void loadOpenAiAnalyticsCache(getConfig().stateDirectory)
    .catch(error => logPromptFuel('Loading OpenAI analytics cache failed', error));

  registerPromptFuelPanelCommands(context, {
    toggleRefillMute,
    bonusFuel: {
      enable: enableBonusFuel,
      check: checkBonusFuelNow,
      openLink: openBonusFuelLink,
      dismiss: dismissBonusFuel,
      restore: restoreBonusFuel,
      restoreAll: restoreAllBonusFuel
    },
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
    getUsageDashboardModel: () => { return dashboardModel(); }
  });
  registerSetupPanel(context, {
    refreshNow: () => refreshNow({ trigger: 'manual', allowAuthenticated: true, manual: true })
  });
  registerBonusFuel(context, () => postUsageDashboardRefreshIfOpen(dashboardModel()));
  logPromptFuel('Commands registered.');

  const watcherDeps = {
    onRefresh: (trigger: 'timer' | 'watcher', skipSnapshotWrite?: boolean) => void refreshNow({ trigger, skipSnapshotWrite }),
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
  if (offerOnboarding && context.extensionMode === vscode.ExtensionMode.Production) {
    void vscode.commands.executeCommand('promptFuel.setup');
  }
  logPromptFuel('Activation completed; startup refresh scheduled.');
}

function statusBarClickCommand(): string {
  return getConfig().statusBarClickAction === 'overview' ? 'promptFuel.showUsageOverview' : 'promptFuel.openDashboard';
}

/** Local (enabled) plus selected remote providers from shared state. */
function usageProviders(): UsageDashboardProvider[] {
  const cfg = getConfig();
  const state = getLatestUsageState();
  return buildUsageProviders({
    states: state.providerStates,
    enabledProviders: cfg.enabledProviders,
    selectedRemoteProviders: state.selectedRemoteProviders,
    normalizedSources: cfg.normalizedSources,
    meterVisibility: cfg.meterVisibility
  });
}

function dashboardModel(): UsageDashboardModel {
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
    refills: getRefillContext(),
    bonusFuel: getBonusFuelView(),
    openaiAnalytics: buildOpenAiAnalyticsDashboard(getOpenAiAnalyticsSnapshot(), {
      codexEnabled: cfg.enabledProviders.includes('codex'),
      accountLabel: cfg.normalizedSources.codex?.label,
      liveQuota: liveQuotaFromProviderStates(state.providerStates)
    }),
    openCodeTelemetry: cfg.opencodeTelemetryEnabled ? buildOpenCodeTelemetryDashboard(readOpenCodeSessionUsage()) : undefined
  });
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

interface UsageOverviewQuickPickItem extends vscode.QuickPickItem {
  action?: UsageOverviewAction;
}

/** Reflects current shared state only; picking a row never fetches, and the density switch writes the user setting. */
async function showUsageOverview(): Promise<void> {
  try {
    const cfg = getConfig();
    const items = buildUsageOverviewItems(usageProviders(), cfg.displayMode);
    if (items.length === 0) {
      void vscode.window.showInformationMessage('PromptFuel: no sources are enabled or reporting yet.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items.map(toUsageOverviewQuickPickItem), {
      title: 'PromptFuel: Usage Overview',
      placeHolder: 'Select a source or action',
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!picked?.action) {
      return;
    }
    if (picked.action === 'refresh') {
      await refreshNow({ trigger: 'manual', allowAuthenticated: true, manual: true });
    } else if (picked.action === 'openDashboard') {
      await vscode.commands.executeCommand('promptFuel.openDashboard');
    } else {
      await vscode.workspace.getConfiguration('promptFuel')
        .update('statusBarDensity', nextDensity(cfg.displayMode), vscode.ConfigurationTarget.Global);
    }
  } catch (err) {
    logSwallowedError('Showing usage overview', err);
  }
}

function toUsageOverviewQuickPickItem(item: UsageOverviewItem): UsageOverviewQuickPickItem {
  if (item.kind === 'separator') {
    return { kind: vscode.QuickPickItemKind.Separator, label: item.label };
  }
  return {
    label: item.label,
    ...(item.description ? { description: item.description } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    action: item.action
  };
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

