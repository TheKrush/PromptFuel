/** Pure view model for the sidebar. No `vscode` import. */

import type { RefillEvent } from '../refills/detector';
import { upcomingState } from '../refills/view';
import type { LimitWindow, ProviderName, ProviderUsageState } from '../types';
import { formatCountdown, isStale } from '../usageTime';

export interface SidebarRow {
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  command?: string;
}

const BAR_CELLS = 10;

export function gaugeText(window: LimitWindow | undefined, updatedEpochMs: number | undefined, now = Date.now()): string {
  const used = window?.usedPercentage;
  if (!window || typeof used !== 'number' || !Number.isFinite(used)) return 'unknown';
  const remaining = Math.max(0, Math.min(100, 100 - used));
  const filled = Math.round(remaining / (100 / BAR_CELLS));
  const at = window.sourceUpdatedEpochMs ?? updatedEpochMs;
  const old = window.synthesized || window.sourceKind === 'stale' || (at !== undefined && isStale(at, now));
  const reset = window.resetsAtEpochSeconds;
  const resetText = !reset ? '' : upcomingState(reset, now) === 'scheduled' ? ` · ${formatCountdown(reset)}` : ' · reset due';
  return `${'▰'.repeat(filled)}${'▱'.repeat(BAR_CELLS - filled)} ${Math.round(remaining)}% left${old ? ' ~' : ''}${resetText}`;
}

export function buildSidebarRows(
  states: ProviderUsageState[],
  label: (provider: ProviderName) => string,
  events: RefillEvent[],
  now = Date.now()
): SidebarRow[] {
  const rows: SidebarRow[] = [];
  const resets: Array<{ name: string; at: number }> = [];
  for (const state of states) {
    for (const [name, window] of [['5h', state.fiveHour], ['7d', state.sevenDay]] as const) {
      rows.push({ label: `${label(state.provider)} ${name}`, description: gaugeText(window, state.lastUpdatedEpochMs, now), icon: 'dashboard' });
      if (window?.resetsAtEpochSeconds && window.resetsAtEpochSeconds * 1000 > now) {
        resets.push({ name: `${label(state.provider)} ${name}`, at: window.resetsAtEpochSeconds });
      }
    }
  }
  if (states.length === 0) rows.push({ label: 'No usage reported yet', icon: 'info' });

  const next = resets.sort((a, b) => a.at - b.at)[0];
  if (next) rows.push({ label: 'Next refill', description: `${next.name} ${formatCountdown(next.at)} (scheduled)`, icon: 'history' });
  const latest = [...events].reverse().find(event => event.kind === 'refill' || event.kind === 'early');
  if (latest) {
    rows.push({ label: 'Last observed', description: `${label(latest.provider)} ${latest.windowId}, ${new Date(latest.observedAtMs).toLocaleString()}`, icon: 'check' });
  }

  rows.push(
    { label: 'Open Dashboard', command: 'promptFuel.openDashboard', icon: 'graph' },
    { label: 'Refresh Now', command: 'promptFuel.refresh', icon: 'refresh' },
    { label: 'Agent Instructions…', command: 'promptFuel.agentInstructions', icon: 'copy' },
    { label: 'Settings', command: 'promptFuel.openSettings', icon: 'gear' }
  );
  return rows;
}
