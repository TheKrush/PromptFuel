/**
 * Runs the Antigravity CLI check beside the refresh cycle. The CLI normally needs about three
 * seconds and may take fifteen, so no other source waits for it. No `vscode` import.
 */

import { createAntigravityAcquirer, type AntigravityAcquisitionResult } from './providers/antigravityAcquisition';
import { antigravityFailureStatus, applyAntigravityAcquisitionToStates, type AntigravityStates } from './providers/antigravityPresentation';
import { isLocalStatus } from './quota/failureCause';
import { calculateAuthenticatedBackoffSeconds, getAuthenticatedRefreshGate } from './quota/refreshPolicy';
import type { AntigravityProviderName, AuthenticatedQuotaStatus, ProviderUsageState } from './types';

export interface AntigravityCheckRequest {
  manual?: boolean;
  bypassPollDelay?: boolean;
  bypassBackoff?: boolean;
  refreshIntervalMinutes: number;
  /** Asked again when the CLI answers: a pool may have been turned off meanwhile. */
  isWanted(): boolean;
  /** Runs after a check changed what is known. Never runs once the monitor is disposed. */
  onChange(): void;
}

export interface AntigravityMonitor {
  /** What is known now. A running check changes nothing until it finishes. */
  state(provider: AntigravityProviderName): ProviderUsageState | undefined;
  /** Starts a check when one is due and none is running. Returns at once. */
  check(request: AntigravityCheckRequest): void;
  dispose(): void;
}

export function createAntigravityMonitor(log: (message: string) => void): AntigravityMonitor {
  const acquirer = createAntigravityAcquirer();
  let states: AntigravityStates = {};
  let running = false;
  let disposed = false;
  let nextPollEpochMs = 0;
  let backoffUntilEpochMs = 0;
  let lastBypassEpochMs = 0;
  let consecutiveFailures = 0;
  let localStatus: AuthenticatedQuotaStatus | undefined;

  const record = (result: AntigravityAcquisitionResult, durationMs: number, refreshIntervalMinutes: number): boolean => {
    const now = Date.now();
    const status = result.ok ? 'success' : antigravityFailureStatus(result.category);
    if (isLocalStatus(status)) {
      // Nothing was run, so there is nothing to back off from: look again on the next cycle.
      nextPollEpochMs = 0;
      backoffUntilEpochMs = 0;
      // Kept readings go on aging, so they are judged again even while the cause stays the same.
      const next = applyAntigravityAcquisitionToStates(result, states, now);
      const changed = JSON.stringify(next) !== JSON.stringify(states);
      const known = status === localStatus;
      localStatus = status;
      states = next;
      if (known) return changed;
    } else {
      localStatus = undefined;
      nextPollEpochMs = now + refreshIntervalMinutes * 60_000;
      consecutiveFailures = result.ok ? 0 : consecutiveFailures + 1;
      backoffUntilEpochMs = result.ok ? 0 : now + calculateAuthenticatedBackoffSeconds(consecutiveFailures) * 1000;
      states = applyAntigravityAcquisitionToStates(result, states, now, {
        nextRefreshEpochMs: nextPollEpochMs,
        ...(result.ok ? {} : { backoffUntilEpochMs })
      });
    }
    log(describeOutcome(result, durationMs));
    return true;
  };

  return {
    state: provider => states[provider],
    check(request) {
      if (disposed || running) return;
      const now = Date.now();
      const gate = getAuthenticatedRefreshGate({
        manual: request.manual,
        bypassPollDelay: request.bypassPollDelay,
        bypassBackoff: request.bypassBackoff,
        nowEpochMs: now,
        backoffUntilEpochMs,
        nextPollEpochMs,
        lastBypassBackoffAttemptEpochMs: lastBypassEpochMs
      });
      if (gate.action !== 'fetch') return;
      if (gate.bypassedBackoff) lastBypassEpochMs = now;
      running = true;
      const startedAt = performance.now();
      void acquirer.acquire()
        .then(result => {
          running = false;
          if (disposed || !request.isWanted()) return;
          if (record(result, performance.now() - startedAt, request.refreshIntervalMinutes)) request.onChange();
        })
        .catch(() => {
          running = false;
          log('Antigravity refresh could not be recorded.');
        });
    },
    dispose() {
      disposed = true;
      acquirer.dispose();
    }
  };
}

/** Counts, a category and a duration only: CLI output never reaches the log. */
function describeOutcome(result: AntigravityAcquisitionResult, durationMs: number): string {
  const duration = `durationMs=${Math.round(durationMs)}`;
  if (!result.ok) {
    return `Antigravity refresh failed category=${result.category}${result.exitCode === undefined ? '' : ` exitCode=${result.exitCode}`} ${duration}`;
  }
  const count = (pool: string) => result.summary.buckets.filter(bucket => bucket.pool === pool).length;
  return `Antigravity refresh completed answer=${result.summary.status} geminiWindows=${count('gemini')} claudeGptWindows=${count('claude-gpt')} ${duration}`;
}
