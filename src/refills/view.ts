import type { RefillEvent } from './detector';

const OVERDUE_AFTER_MS = 15 * 60 * 1000;
const HISTORY_ROWS = 40;

export type UpcomingState = 'scheduled' | 'due' | 'overdue' | 'unknown';

export interface RefillScheduleInput {
  label: string;
  window: '5h' | '7d';
  resetsAtEpochSeconds?: number;
  /** Imported snapshots show a schedule only; they never confirm a refill. */
  imported?: boolean;
}

export interface RefillViewUpcoming {
  label: string;
  window: '5h' | '7d';
  state: UpcomingState;
  text: string;
  resetsAtIso?: string;
}

export interface RefillViewEntry {
  label: string;
  window: string;
  text: string;
  atIso: string;
  fromIso?: string;
}

export interface RefillView {
  upcoming: RefillViewUpcoming[];
  history: RefillViewEntry[];
  latest?: RefillViewEntry;
  alertsFiveHour: boolean;
  alertsSevenDay: boolean;
  mutedInWindow: boolean;
}

const STATE_TEXT: Record<UpcomingState, string> = {
  scheduled: 'Scheduled, not yet confirmed',
  due: 'Reset due, awaiting provider confirmation',
  overdue: 'Reset overdue, still not confirmed',
  unknown: 'No reset time reported'
};
const KIND_TEXT: Record<RefillEvent['kind'], string> = {
  refill: 'Refill observed',
  rollover: 'Window rolled over',
  early: 'Dropped before reset',
  lowered: 'Usage lowered'
};

export function upcomingState(resetsAtEpochSeconds: number | undefined, nowMs: number): UpcomingState {
  if (!resetsAtEpochSeconds) return 'unknown';
  const late = nowMs - resetsAtEpochSeconds * 1000;
  return late < 0 ? 'scheduled' : late > OVERDUE_AFTER_MS ? 'overdue' : 'due';
}

export function buildRefillView(
  schedules: RefillScheduleInput[],
  events: RefillEvent[],
  providerLabel: (provider: 'claude' | 'codex') => string,
  prefs: { fiveHour: boolean; sevenDay: boolean; mutedInWindow: boolean },
  nowMs = Date.now()
): RefillView {
  const upcoming = schedules.map(item => {
    const state = upcomingState(item.resetsAtEpochSeconds, nowMs);
    return {
      label: item.label,
      window: item.window,
      state,
      text: item.imported ? `${STATE_TEXT[state]} (imported schedule)` : STATE_TEXT[state],
      ...(item.resetsAtEpochSeconds ? { resetsAtIso: new Date(item.resetsAtEpochSeconds * 1000).toISOString() } : {})
    };
  }).sort((a, b) => (a.resetsAtIso ?? '9999').localeCompare(b.resetsAtIso ?? '9999'));

  const recent = [...events].sort((a, b) => b.observedAtMs - a.observedAtMs).slice(0, HISTORY_ROWS);
  const history = recent.map(event => ({
      label: providerLabel(event.provider),
      window: event.windowId.replace(/^meter:/, ''),
      text: `${KIND_TEXT[event.kind]}${event.gap ? ' between two readings' : ''}: ${Math.round(event.previousUsed)}% used to ${Math.round(event.used)}% used`,
      atIso: new Date(event.observedAtMs).toISOString(),
      ...(event.gap ? { fromIso: new Date(event.previousObservedAtMs).toISOString() } : {})
    }));
  const latest = history[recent.findIndex(event => event.kind === 'refill' || event.kind === 'early')];

  return {
    upcoming,
    history,
    ...(latest ? { latest } : {}),
    alertsFiveHour: prefs.fiveHour,
    alertsSevenDay: prefs.sevenDay,
    mutedInWindow: prefs.mutedInWindow
  };
}
