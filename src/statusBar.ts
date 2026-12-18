import * as vscode from 'vscode';
import { describeCodexHome } from './codexHome';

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
  if (showCodexHome) {
    const selected = describeCodexHome();
    md.appendMarkdown('\n\n');
    md.appendText(`Codex home (${selected.selection === 'environment' ? 'CODEX_HOME' : 'default'}): ${selected.home}`);
  }
  item.tooltip = md;
  item.show();
}
