import * as vscode from 'vscode';
import { formatPromptFuelError, logPromptFuel, showPromptFuelOutput } from '../logger';
import { buildPromptFuelPanelHtml } from './promptFuelPanelView';
import { UsageDashboardModel } from './usageDashboardModel';

let panel: vscode.WebviewPanel | undefined;

interface OpenPromptFuelPanelOptions {
  focusTab?: 'usage' | 'refills' | 'bonusFuel';
}

interface PromptFuelPanelActions {
  refreshNow: () => Promise<void>;
  getUsageDashboardModel: () => UsageDashboardModel;
  /** Refresh provider-reported OpenAI analytics; omitted days keeps the current range (throttled). */
  refreshOpenAiAnalytics?: (days?: number) => Promise<void>;
  toggleRefillMute?: () => Promise<void>;
  bonusFuel?: {
    enable: () => Promise<void>;
    check: () => Promise<void>;
    openLink: (target: string) => Promise<void>;
    dismiss: (slugs: string[]) => void;
    restore: (slugs: string[]) => void;
    restoreAll: () => void;
  };
}

interface PromptFuelPanelMessage {
  command?: string;
  days?: number;
  value?: unknown;
}

export function registerPromptFuelPanelCommands(
  context: vscode.ExtensionContext,
  actions: PromptFuelPanelActions
): void {
  logPromptFuel('Registering dashboard command.');
  context.subscriptions.push(
    vscode.commands.registerCommand('promptFuel.openDashboard', (options?: OpenPromptFuelPanelOptions) => {
      try {
        logPromptFuel('Dashboard command invoked.');
        openPromptFuelPanel(context, actions, options);
      } catch (error) {
        reportDashboardOpenError(error);
      }
    })
  );
}

export function fuelTabIconPath(extensionUri: vscode.Uri): { light: vscode.Uri; dark: vscode.Uri } {
  return {
    light: vscode.Uri.joinPath(extensionUri, 'media', 'tab-fuel-light.svg'),
    dark: vscode.Uri.joinPath(extensionUri, 'media', 'tab-fuel-dark.svg')
  };
}

function openPromptFuelPanel(
  context: vscode.ExtensionContext,
  actions: PromptFuelPanelActions,
  options: OpenPromptFuelPanelOptions = {}
): void {
  const focusTab = options.focusTab ?? 'usage';

  if (panel) {
    logPromptFuel('Revealing existing dashboard panel.');
    panel.reveal(vscode.ViewColumn.One);
    void panel.webview.postMessage({ command: 'focusTab', tab: focusTab });
    void refreshPanelUsage(actions, panel.webview);
    return;
  }

  logPromptFuel('Creating dashboard webview panel.');
  panel = vscode.window.createWebviewPanel(
    'promptFuelPanel',
    'PromptFuel',
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
    }
  );
  panel.iconPath = fuelTabIconPath(context.extensionUri);

  const panelMessageHandler = panel.webview.onDidReceiveMessage(
    (message: PromptFuelPanelMessage) => {
      if (message.command === 'refreshUsage') {
        void refreshPanelUsage(actions, panel?.webview);
      } else if (message.command === 'toggleRefillMute') {
        void actions.toggleRefillMute?.().then(() => {
          if (panel) postUsageDashboardModel(actions, panel.webview);
        });
      } else if (message.command === 'enableBonusFuel') {
        void actions.bonusFuel?.enable().then(() => {
          if (panel) postUsageDashboardModel(actions, panel.webview);
        });
      } else if (message.command === 'checkBonusFuel') {
        void actions.bonusFuel?.check();
      } else if (message.command === 'openBonusLink') {
        if (typeof message.value === 'string') void actions.bonusFuel?.openLink(message.value);
      } else if (message.command === 'dismissBonusItem') {
        const slugs = parseSlugList(message.value);
        if (slugs.length > 0) actions.bonusFuel?.dismiss(slugs);
      } else if (message.command === 'restoreBonusItem') {
        const slugs = parseSlugList(message.value);
        if (slugs.length > 0) actions.bonusFuel?.restore(slugs);
      } else if (message.command === 'restoreAllBonusItems') {
        actions.bonusFuel?.restoreAll();
      } else if (message.command === 'openSettings') {
        void vscode.commands.executeCommand('promptFuel.openSettings');
      } else if (message.command === 'openAgentInstructions') {
        void vscode.commands.executeCommand('promptFuel.agentInstructions');
      } else if (message.command === 'refreshOpenAiAnalytics') {
        void refreshPanelOpenAiAnalytics(actions, panel?.webview, message.days);
      }
    }
  );

  panel.onDidDispose(() => {
    logPromptFuel('Dashboard panel disposed.');
    panelMessageHandler.dispose();
    panel = undefined;
  }, undefined, context.subscriptions);

  const cssUri = panel.webview.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'media', 'promptFuelPanel.css')
  ).toString();

  const scriptUri = panel.webview.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'media', 'promptFuelPanel.js')
  ).toString();

  try {
    panel.webview.html = buildPromptFuelPanelHtml(cssUri, scriptUri, panel.webview.cspSource);
  } catch (error) {
    panel.dispose();
    panel = undefined;
    throw error;
  }
  logPromptFuel('Dashboard webview HTML assigned.');
  postUsageDashboardModel(actions, panel.webview);

  const createdPanel = panel;
  setTimeout(() => {
    if (panel === createdPanel) {
      void panel.webview.postMessage({ command: 'focusTab', tab: focusTab });
      void refreshPanelUsage(actions, panel.webview);
    }
  }, 250);
}

const MAX_ACTION_SLUGS = 50;

function parseSlugList(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX_ACTION_SLUGS);
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, MAX_ACTION_SLUGS);
  }
  return [];
}

function reportDashboardOpenError(error: unknown): void {
  const message = formatPromptFuelError(error);
  logPromptFuel('Dashboard open failed', error);
  void vscode.window.showErrorMessage(`PromptFuel dashboard could not open: ${message}`, 'Show Output')
    .then(selection => {
      if (selection === 'Show Output') {
        showPromptFuelOutput();
      }
    });
}

async function refreshPanelUsage(
  actions: PromptFuelPanelActions,
  webview: vscode.Webview | undefined
): Promise<void> {
  if (!webview) {
    return;
  }

  logPromptFuel('Dashboard refresh started.');
  void webview.postMessage({ command: 'refreshUsageStarted' });

  try {
    await actions.refreshNow();
    logPromptFuel('Dashboard refresh completed.');
    void webview.postMessage({
      command: 'refreshUsageResult',
      success: true,
      refreshedAtIso: new Date().toISOString()
    });
  } catch (error) {
    logPromptFuel('Dashboard refresh failed', error);
    void webview.postMessage({
      command: 'refreshUsageResult',
      success: false
    });
  } finally {
    // Analytics are a separate, throttled read: their failure never changes the
    // provider refresh result and never throws out of this path.
    try {
      await actions.refreshOpenAiAnalytics?.();
    } catch (error) {
      logPromptFuel('OpenAI analytics refresh failed', error);
    }
    postUsageDashboardModel(actions, webview);
  }
}

async function refreshPanelOpenAiAnalytics(
  actions: PromptFuelPanelActions,
  webview: vscode.Webview | undefined,
  days: number | undefined
): Promise<void> {
  if (!webview) {
    return;
  }

  logPromptFuel('OpenAI analytics range refresh started.');
  try {
    await actions.refreshOpenAiAnalytics?.(days);
    logPromptFuel('OpenAI analytics range refresh completed.');
  } catch (error) {
    logPromptFuel('OpenAI analytics range refresh failed', error);
  } finally {
    postUsageDashboardModel(actions, webview);
  }
}

function postUsageDashboardModel(
  actions: PromptFuelPanelActions,
  webview: vscode.Webview
): void {
  try {
    logPromptFuel('Posting dashboard model.');
    void webview.postMessage({
      command: 'usageDashboardModel',
      model: actions.getUsageDashboardModel()
    });
  } catch (error) {
    const message = formatPromptFuelError(error);
    logPromptFuel('Posting dashboard model failed', error);
    void webview.postMessage({
      command: 'usageDashboardModelError',
      error: message
    });
  }
}

export function isUsageDashboardOpen(): boolean {
  return Boolean(panel?.webview);
}

export function postUsageDashboardRefreshIfOpen(model: UsageDashboardModel): void {
  const webview = panel?.webview;
  if (!webview) {
    return;
  }

  try {
    void webview.postMessage({
      command: 'refreshUsageResult',
      success: true,
      refreshedAtIso: new Date().toISOString(),
      background: true
    });
  } catch {
    return;
  }

  try {
    void webview.postMessage({
      command: 'usageDashboardModel',
      model
    });
  } catch {
    // Panel disposed.
  }
}
