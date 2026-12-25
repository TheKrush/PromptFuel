import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { logPromptFuel } from '../logger';
import { parseFuelSidebarCommand, type FuelSidebarModel } from './fuelSidebarModel';

export interface FuelSidebarViewDeps {
  /** Runs the existing refresh pipeline; the resulting onStatusUpdate posts the new sidebar model. */
  refreshNow: () => Promise<void>;
  /** Builds the current sidebar model from shared state and config; never fetches. */
  getSidebarModel: () => FuelSidebarModel;
}

/**
 * The Fuel sidebar as a WebviewView under the established `promptFuel.sidebar` view id, so the
 * user's placement is preserved. Rendering consumes a projection of the existing dashboard
 * provider model; nothing here fetches, polls, or duplicates normalization logic. Expansion
 * state persists through the webview's own getState/setState, which survives disposal and reloads.
 */
let currentView: vscode.WebviewView | undefined;

export function registerFuelSidebarView(context: vscode.ExtensionContext, deps: FuelSidebarViewDeps): () => void {
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(view) {
      currentView = view;
      view.webview.options = {
        enableScripts: true,
        localResourceRoots: [mediaRoot]
      };
      const cssUri = view.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'fuelSidebar.css')).toString();
      const scriptUri = view.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'fuelSidebar.js')).toString();
      view.webview.html = buildFuelSidebarHtml(cssUri, scriptUri, view.webview.cspSource);

      // Commands are validated by parseFuelSidebarCommand; no other message fields are read.
      const messageHandler = view.webview.onDidReceiveMessage(message => {
        const command = parseFuelSidebarCommand(message);
        if (!command) {
          return;
        }
        if (command === 'refresh') {
          void deps.refreshNow().catch(error => logPromptFuel('Sidebar refresh failed', error));
        } else if (command === 'openDashboard') {
          void vscode.commands.executeCommand('promptFuel.openDashboard');
        } else {
          void vscode.commands.executeCommand('promptFuel.openSettings');
        }
      });

      view.onDidDispose(() => {
        messageHandler.dispose();
        if (currentView === view) {
          currentView = undefined;
        }
      }, undefined, context.subscriptions);

      // Becoming visible re-renders from the latest shared state; no provider request is made.
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          postFuelSidebarModelTo(view, deps);
        }
      }, undefined, context.subscriptions);

      postFuelSidebarModelTo(view, deps);
    }
  };

  context.subscriptions.push(vscode.window.registerWebviewViewProvider('promptFuel.sidebar', provider));
  logPromptFuel('Fuel sidebar webview view registered.');
  // The refresh pipeline calls this on every status update; it posts only when the view is visible.
  return () => {
    if (currentView) {
      postFuelSidebarModelTo(currentView, deps);
    }
  };
}

function postFuelSidebarModelTo(view: vscode.WebviewView, deps: FuelSidebarViewDeps): void {
  if (!view.visible) {
    return;
  }
  let model: FuelSidebarModel;
  try {
    model = deps.getSidebarModel();
  } catch (error) {
    logPromptFuel('Building sidebar model failed', error);
    return;
  }
  try {
    void view.webview.postMessage({ command: 'fuelSidebarModel', model });
  } catch {
    // View disposed between the visibility check and the post.
  }
}

export function buildFuelSidebarHtml(cssUri: string, scriptUri: string, cspSource: string): string {
  const nonce = randomBytes(16).toString('base64url');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${cssUri}">
</head>
<body>
<div id="fuelSidebar" class="fuel-sidebar" aria-live="polite">
  <div class="fuel-empty">Loading usage...</div>
</div>
<footer class="fuel-actions">
  <button class="fuel-btn" id="fuelRefreshBtn" type="button">Refresh</button>
  <button class="fuel-btn" id="fuelDashboardBtn" type="button">Dashboard</button>
  <button class="fuel-btn" id="fuelSettingsBtn" type="button" aria-label="Open PromptFuel settings" title="Open the graphical PromptFuel settings page">Settings</button>
</footer>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
