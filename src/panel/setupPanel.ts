import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

import { logPromptFuel } from '../logger';
import { buildAgentPageModel } from './agentInstructionsPage';
import { fuelTabIconPath } from './promptFuelPanel';
import { applySettingsMessage, buildSettingsPageModel } from './settingsPage';

export type SetupPage = 'agent' | 'settings' | 'onboarding';

export interface SetupPanelDeps {
  refreshNow: () => Promise<void>;
}

let panel: vscode.WebviewPanel | undefined;
let currentPage: SetupPage = 'agent';

function isSetupPage(value: unknown): value is SetupPage {
  return value === 'agent' || value === 'settings' || value === 'onboarding';
}

function buildHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64url');
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name)).toString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('setupPanel.css')}">
</head>
<body>
<main id="page" aria-live="polite">Loading...</main>
<script nonce="${nonce}" src="${asset('setupPanel.js')}"></script>
</body>
</html>`;
}

export function registerSetupPanel(context: vscode.ExtensionContext, deps: SetupPanelDeps): void {
  const send = async (page: SetupPage, draft?: unknown, kind: 'render' | 'update' = 'render', rejected = false) => {
    const model = page === 'agent' ? await buildAgentPageModel(context, draft) : buildSettingsPageModel();
    await panel?.webview.postMessage({ command: kind, page, model, ...(rejected ? { rejected } : {}) });
  };

  const handle = async (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const { command, draft } = message as { command?: unknown; draft?: unknown };
    switch (command) {
      case 'setSetting':
      case 'setSource':
      case 'addSource':
      case 'removeSource':
      case 'setFold': {
        // The page is redrawn with what is actually stored, and says so when a change was refused.
        const saved = await applySettingsMessage(message as Record<string, unknown>);
        await send(currentPage, undefined, 'render', !saved);
        break;
      }
      case 'goto':
        if (isSetupPage((message as { page?: unknown }).page)) open((message as { page: SetupPage }).page);
        break;
      case 'closeSetup':
        panel?.dispose();
        break;
      case 'openDashboard':
        panel?.dispose();
        await vscode.commands.executeCommand('promptFuel.openDashboard');
        break;
      case 'openJsonSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'promptFuel');
        break;
      case 'ready':
        await send(currentPage);
        break;
      case 'agentDraft':
        await send('agent', draft, 'update');
        break;
      case 'agentCopy': {
        // Copy exactly what the host generated for the current inputs, never text from the webview.
        const model = await buildAgentPageModel(context, draft);
        if (!model.preview) return;
        await vscode.env.clipboard.writeText(model.preview);
        await panel?.webview.postMessage({ command: 'copied' });
        break;
      }
      case 'enableSnapshots':
        await vscode.workspace.getConfiguration('promptFuel').update('snapshot.enabled', true, vscode.ConfigurationTarget.Global);
        await deps.refreshNow();
        await send('agent');
        break;
      case 'refresh':
        await deps.refreshNow();
        await send(currentPage);
        break;
      case 'openSnapshotSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'promptFuel.snapshot');
        break;
      default:
        break;
    }
  };

  function open(page: SetupPage): void {
    currentPage = page;
    if (panel) {
      panel.reveal(vscode.ViewColumn.Active);
      void send(page).catch(error => logPromptFuel('Setup page failed', error));
      return;
    }
    panel = vscode.window.createWebviewPanel('promptFuelSetup', 'PromptFuel', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
    });
    panel.iconPath = fuelTabIconPath(context.extensionUri);
    const listener = panel.webview.onDidReceiveMessage((message: unknown) => {
      void handle(message).catch(error => logPromptFuel('Setup page action failed', error));
    });
    panel.onDidDispose(() => {
      listener.dispose();
      panel = undefined;
    }, undefined, context.subscriptions);
    panel.webview.html = buildHtml(panel.webview, context.extensionUri);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('promptFuel.agentInstructions', () => open('agent')),
    vscode.commands.registerCommand('promptFuel.openSettings', () => open('settings')),
    vscode.commands.registerCommand('promptFuel.setup', () => open('onboarding'))
  );
}
