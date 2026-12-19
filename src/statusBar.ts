import * as vscode from 'vscode';
import { nonDefaultCodexHome } from './codexHome';

export { buildRemoteStatusBarItems } from './statusBarBuild';

export function createStatusBarItem(priority: number, label: string): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority);
  item.command = 'promptFuel.openDashboard';
  item.text = `$(sync~spin) ${label}`;
  item.tooltip = 'PromptFuel is starting.';
  item.show();
  return item;
}

export function applyStatusBarItem(
  item: vscode.StatusBarItem,
  text: string,
  tooltip: string,
  showCodexHome = false
): void {
  item.text = text;
  const md = new vscode.MarkdownString(tooltip, true);
  md.supportHtml = true;
  const home = showCodexHome ? nonDefaultCodexHome() : undefined;
  if (home) {
    md.appendMarkdown('\n\n');
    md.appendText(`Codex home: ${home}`);
  }
  item.tooltip = md;
  item.show();
}
