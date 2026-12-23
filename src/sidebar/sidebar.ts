import * as vscode from 'vscode';

import { getRefillContext } from '../refills/service';
import { getLatestUsageState } from '../refreshController';
import { getConfig } from '../config';
import { buildSidebarRows, type SidebarRow } from './rows';

/** A small native view: gauges, the next reset and the main commands. Needs no dashboard. */
export function registerSidebar(context: vscode.ExtensionContext): () => void {
  const changed = new vscode.EventEmitter<void>();
  const provider: vscode.TreeDataProvider<SidebarRow> = {
    onDidChangeTreeData: changed.event,
    getTreeItem(row) {
      const item = new vscode.TreeItem(row.label);
      item.description = row.description;
      item.tooltip = row.tooltip ?? `${row.label} ${row.description ?? ''}`.trim();
      if (row.icon) item.iconPath = new vscode.ThemeIcon(row.icon);
      if (row.command) item.command = { command: row.command, title: row.label };
      return item;
    },
    getChildren(row) {
      if (row) return [];
      const cfg = getConfig();
      return buildSidebarRows(
        getLatestUsageState().providerStates.filter(state => cfg.enabledProviders.includes(state.provider)),
        id => cfg.normalizedSources[id]?.label ?? (id === 'claude' ? 'Claude' : 'Codex'),
        getRefillContext().events
      );
    }
  };
  context.subscriptions.push(changed, vscode.window.registerTreeDataProvider('promptFuel.sidebar', provider));
  return () => changed.fire();
}
