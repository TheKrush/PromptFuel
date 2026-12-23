/**
 * Pure refill detection over successful live quota reads. Cached, stale, bridge, local-session and
 * snapshot values never reach this module, so a value PromptFuel filled in cannot confirm a refill.
 */

export type RefillProvider = 'claude' | 'codex';
export type RefillKind = 'refill' | 'rollover' | 'early' | 'lowered';

export interface RefillReading {
  provider: RefillProvider;
  /** `5h`, `7d` or `meter:<id>`. */
  windowId: string;
  windowSeconds: number;
  used: number;
  resetsAt?: number;
  observedAtMs: number;
}

export interface RefillBaseline extends RefillReading {
  /** An early drop seen once; it is recorded only if the next reading agrees. */
  pending?: 'early' | 'lowered';
  pendingSinceMs?: number;
}

export interface RefillEvent {
  id: string;
  kind: RefillKind;
  provider: RefillProvider;
  /** Fingerprint of the provider home the readings came from; set when the event is recorded. */
  home?: string;
  windowId: string;
  observedAtMs: number;
  previousObservedAtMs: number;
  previousUsed: number;
  used: number;
  previousResetsAt?: number;
  resetsAt?: number;
  /** Nothing was read for longer than a whole window, so only the interval is known. */
  gap?: boolean;
}

export const RESET_TOLERANCE_SECONDS = 10 * 60;
export const EARLY_DROP_POINTS = 5;
/** A drop before the reset counts only when a later reading, at least this much later, still shows it. */
export const CONFIRM_SPACING_MS = 2 * 60 * 1000;

export interface DetectionResult {
  baseline: RefillBaseline;
  event?: RefillEvent;
}

export function detectRefill(identity: string, previous: RefillBaseline | undefined, next: RefillReading): DetectionResult {
  const fresh: RefillBaseline = { ...next };
  if (!previous || previous.windowSeconds !== next.windowSeconds) return { baseline: fresh };
  if (next.observedAtMs <= previous.observedAtMs) return { baseline: previous };
  // A zero with an already-passed reset says nothing new; the old window stays due.
  if (next.used === 0 && next.resetsAt !== undefined && next.resetsAt * 1000 <= next.observedAtMs) {
    return { baseline: previous };
  }

  const moved = previous.resetsAt !== undefined && next.resetsAt !== undefined
    ? next.resetsAt - previous.resetsAt
    : 0;
  const advanced = moved > RESET_TOLERANCE_SECONDS;
  const absent = next.resetsAt === undefined;
  const event = (kind: RefillKind, extra: Partial<RefillEvent> = {}): RefillEvent => ({
    id: `${identity}|${previous.resetsAt ?? previous.observedAtMs}|${kind}`,
    kind,
    provider: next.provider,
    windowId: next.windowId,
    observedAtMs: next.observedAtMs,
    previousObservedAtMs: previous.observedAtMs,
    previousUsed: previous.used,
    used: next.used,
    ...(previous.resetsAt !== undefined ? { previousResetsAt: previous.resetsAt } : {}),
    ...(next.resetsAt !== undefined ? { resetsAt: next.resetsAt } : {}),
    ...extra
  });

  if (previous.resetsAt !== undefined && next.observedAtMs >= previous.resetsAt * 1000) {
    const changed = advanced || absent || next.used < previous.used;
    if (changed && previous.used > 0 && next.observedAtMs - previous.observedAtMs > next.windowSeconds * 1000) {
      return { baseline: fresh, event: event('refill', { gap: true }) };
    }
    if ((advanced || absent) && next.used < previous.used) return { baseline: fresh, event: event('refill') };
    if (advanced) return { baseline: fresh, ...(previous.used > 0 ? { event: event('rollover') } : {}) };
    // The provider has not rolled the window over yet: keep waiting.
    return { baseline: previous };
  }

  const drop = previous.used - next.used;
  const unchanged = !absent && Math.abs(moved) <= RESET_TOLERANCE_SECONDS;
  const candidate = drop >= EARLY_DROP_POINTS && advanced ? 'early' : drop > 0 && unchanged ? 'lowered' : undefined;
  if (candidate) {
    const since = previous.pending === candidate ? previous.pendingSinceMs ?? next.observedAtMs : next.observedAtMs;
    if (next.observedAtMs - since >= CONFIRM_SPACING_MS) return { baseline: fresh, event: event(candidate) };
    return { baseline: { ...previous, pending: candidate, pendingSinceMs: since } };
  }
  return { baseline: fresh };
}
