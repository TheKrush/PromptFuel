import * as vscode from 'vscode';
import { nonDefaultClaudeHome } from './claudeHome';
import { nonDefaultCodexHome } from './codexHome';

export { buildRemoteStatusBarItems } from './statusBarBuild';

const TOOLTIP_COMMANDS = [
  ['Dashboard', 'promptFuel.openDashboard'],
  ['Refresh', 'promptFuel.refresh'],
  ['Agent Instructions', 'promptFuel.agentInstructions'],
  ['Settings', 'promptFuel.openSettings']
] as const;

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
  showCodexHome = false,
  showClaudeHome = false
): void {
  item.text = text;
  const md = new vscode.MarkdownString(tooltip, true);
  md.supportHtml = true;
  const homes = [
    ['Codex home', showCodexHome ? nonDefaultCodexHome() : undefined],
    ['Claude home', showClaudeHome ? nonDefaultClaudeHome() : undefined]
  ];
  for (const [label, home] of homes) {
    if (home) {
      md.appendMarkdown('\n\n');
      md.appendText(`${label}: ${home}`);
    }
  }
  // Only these links may run from the tooltip; any other command URI stays inert.
  md.isTrusted = { enabledCommands: TOOLTIP_COMMANDS.map(([, command]) => command) };
  md.appendMarkdown(`\n\n${TOOLTIP_COMMANDS.map(([label, command]) => `[${label}](command:${command})`).join(' · ')}`);
  item.tooltip = md;
  item.show();
}
