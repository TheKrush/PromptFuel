// Timing diagnostics for refresh cycles and history sessions. Pure (no vscode
// import) so it is unit-testable. Callers pass only non-sensitive values: phase
// names, counts, status codes, and durations -- never paths, names, or payloads.

/** Heartbeat used to measure how long the event loop was too busy to run timers. */
const HEARTBEAT_MS = 250;
/** Lateness below this is ordinary timer jitter. */
const HEARTBEAT_TOLERANCE_MS = 50;
/** Longest gap between repeated "still-running" warnings. */
const STUCK_REPEAT_CAP_MS = 300_000;

export type RefreshTrigger = 'startup' | 'config' | 'timer' | 'watcher' | 'manual' | 'dashboard' | 'reset' | 'unknown';

export interface DiagnosticThresholds {
  /** A trace whose total duration reaches this is always logged. */
  slowTotalMs: number;
  /** A trace with any single phase reaching this is always logged. */
  slowPhaseMs: number;
  /** A trace that waited this long before starting is always logged. */
  slowWaitMs: number;
  /** First "still-running" warning; the gap then doubles up to five minutes. */
  stuckAfterMs: number;
  /** Otherwise only the first and then every Nth trace is logged. */
  sampleEvery: number;
}

export interface DiagnosticTrace {
  /** Ends the current phase and starts `phase`. Repeated phases accumulate. */
  enter: (phase: string) => void;
  /** Sets a field on the summary line. */
  note: (key: string, value: string | number) => void;
  /** Clears the timers and logs the summary when slow, failed, or sampled. */
  finish: (outcome: string) => void;
}

export interface DiagnosticTracer {
  start: (fields: Record<string, string | number>, waitMs?: number) => DiagnosticTrace;
}

export function createDiagnosticTracer(options: {
  label: string;
  thresholds: DiagnosticThresholds;
  log: (message: string) => void;
  now?: () => number;
  /** Requests waiting behind this trace, reported on "still-running" warnings. */
  pendingCount?: () => number;
}): DiagnosticTracer {
  const { label, thresholds, log } = options;
  const now = options.now ?? (() => performance.now());
  let started = 0;

  return {
    start(initialFields, waitMs) {
      const sampled = started++ % thresholds.sampleEvery === 0;
      const startedAt = now();
      const fields = new Map<string, string | number>(Object.entries(initialFields));
      const phases = new Map<string, number>();
      let phase = 'start';
      let phaseStartedAt = startedAt;
      let warned = false;
      let finished = false;

      const formatFields = () => Array.from(fields, ([key, value]) => `${key}=${value}`).join(' ');

      // loopLagMs is a lower bound on blocked-loop time: a phase that is only
      // waiting on I/O leaves the heartbeat on time.
      let loopLagMs = 0;
      let lastBeatAt = startedAt;
      const overdueMs = (at: number) => {
        const lag = at - lastBeatAt - HEARTBEAT_MS;
        return lag > HEARTBEAT_TOLERANCE_MS ? lag : 0;
      };
      const beat = (at: number) => {
        loopLagMs += overdueMs(at);
        lastBeatAt = at;
      };
      const heartbeat = setInterval(() => beat(now()), HEARTBEAT_MS);
      heartbeat.unref?.();

      let stuckTimer: NodeJS.Timeout;
      const armStuckTimer = (delayMs: number) => {
        stuckTimer = setTimeout(() => {
          warned = true;
          const at = now();
          log(`diag still-running ${label} ${formatFields()} phase=${phase}`
            + ` phaseMs=${Math.round(at - phaseStartedAt)} elapsedMs=${Math.round(at - startedAt)}`
            + ` loopLagMs=${Math.round(loopLagMs + overdueMs(at))}`
            + (options.pendingCount ? ` pending=${options.pendingCount()}` : ''));
          armStuckTimer(Math.min(delayMs * 2, STUCK_REPEAT_CAP_MS));
        }, delayMs);
        stuckTimer.unref?.();
      };
      armStuckTimer(thresholds.stuckAfterMs);

      const closePhase = (at: number) => {
        phases.set(phase, (phases.get(phase) ?? 0) + (at - phaseStartedAt));
        phaseStartedAt = at;
      };

      return {
        enter(nextPhase) {
          closePhase(now());
          phase = nextPhase;
        },
        note(key, value) {
          fields.set(key, value);
        },
        finish(outcome) {
          if (finished) { return; }
          finished = true;
          clearTimeout(stuckTimer);
          clearInterval(heartbeat);
          const finishedAt = now();
          beat(finishedAt);
          closePhase(finishedAt);
          const totalMs = finishedAt - startedAt;
          const slow = warned
            || totalMs >= thresholds.slowTotalMs
            || (waitMs ?? 0) >= thresholds.slowWaitMs
            || Array.from(phases.values()).some(ms => ms >= thresholds.slowPhaseMs);
          const failed = outcome === 'error';
          if (!slow && !failed && !sampled) { return; }

          const phaseList = Array.from(phases)
            .map(([name, ms]) => [name, Math.round(ms)] as const)
            .filter(([, ms]) => ms > 0)
            .map(([name, ms]) => `${name}:${ms}`)
            .join(',');
          log(`diag ${label} ${formatFields()} outcome=${outcome}`
            + ` logged=${slow ? 'slow' : failed ? 'error' : 'sample'}`
            + (waitMs === undefined ? '' : ` waitMs=${Math.round(waitMs)}`)
            + ` totalMs=${Math.round(totalMs)} lastPhase=${phase} loopLagMs=${Math.round(loopLagMs)} phases=${phaseList || 'none'}`);
        }
      };
    }
  };
}

export interface PendingRequestSummary {
  /** Distinct trigger reasons, in first-seen order, joined with "+". */
  trigger: string;
  /** Number of requests served by this one cycle. */
  coalesced: number;
  /** Time since the oldest of those requests arrived. */
  waitMs: number;
}

export function createPendingRequestTracker(now: () => number = () => performance.now()) {
  const triggers = new Set<RefreshTrigger>();
  let coalesced = 0;
  let oldestAt: number | undefined;

  return {
    count: (): number => coalesced,
    add(trigger: RefreshTrigger = 'unknown'): void {
      triggers.add(trigger);
      coalesced++;
      oldestAt ??= now();
    },
    take(): PendingRequestSummary {
      const summary: PendingRequestSummary = {
        trigger: Array.from(triggers).join('+') || 'unknown',
        coalesced,
        waitMs: oldestAt === undefined ? 0 : now() - oldestAt
      };
      triggers.clear();
      coalesced = 0;
      oldestAt = undefined;
      return summary;
    }
  };
}
