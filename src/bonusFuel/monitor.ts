/** Scheduling and persisted state for Bonus Fuel. No `vscode` import so it can be tested directly. */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { removeStaleLockSync } from '../fileLock';
import { Alert, EventRecord, evaluate } from './evaluate';
import { FeedEvent, FeedHttpError, FeedResponse, FeedValidators, ID_PATTERN, TOKEN_PATTERN } from './feed';

export interface BonusFuelConfig {
  enabled: boolean;
  /** Popups on. Off still updates the tab. */
  notifications: boolean;
  intervalMinutes: number;
  providers: string[];
  reminderDays: number[];
}

export interface BonusFuelDeps {
  storageDir: string;
  readConfig(): BonusFuelConfig;
  fetchFeed(signal: AbortSignal, validators: FeedValidators): Promise<FeedResponse>;
  present(alerts: Alert[]): void;
  log(message: string): void;
  warn(message: string): void;
  changed?(): void;
  now?: () => number;
}

export interface BonusFuelSnapshot {
  /** When the events shown were last confirmed current. */
  lastSuccessAt: number;
  failures: number;
  events: FeedEvent[];
  /** Persisted per-slug records (dismissed, muted, firstSeenAt) for Bonus Fuel presentation. */
  records?: Readonly<Record<string, EventRecord>>;
}

interface State {
  version: 1;
  baselined: boolean;
  lastAttemptAt: number;
  lastSuccessAt: number;
  /** Set by 429 and 5xx answers; no request is made before it. */
  retryAt: number;
  outageWarned: boolean;
  failingSince: number;
  failures: number;
  etag?: string;
  lastModified?: string;
  events: Record<string, EventRecord>;
}

export const MIN_INTERVAL_MINUTES = 15;
export const DEFAULT_INTERVAL_MINUTES = 30;
const MAX_INTERVAL_MINUTES = 24 * 60;
const STARTUP_GAP_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const OUTAGE_WARN_FAILURES = 3;
const MAX_IMPORT_RECORDS = 500;
const MAX_REMINDED = 16;
export const MAX_STORED_RECORDS = 2000;
const STAGE_RANK: Record<EventRecord['stage'], number> = { retracted: 0, announced: 1, confirmed: 2, expired: 3 };

const emptyState = (): State => ({
  version: 1, baselined: false, lastAttemptAt: 0, lastSuccessAt: 0, retryAt: 0,
  outageWarned: false, failingSince: 0, failures: 0, events: {}
});

/** Validates another notifier's records. Bad records are skipped; a bad document throws. */
export function parseImport(value: unknown): Record<string, EventRecord> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('import is not an object');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_IMPORT_RECORDS) throw new Error('import has too many records');
  const result: Record<string, EventRecord> = {};
  for (const [slug, raw] of entries) {
    const record = raw as Partial<EventRecord> | null;
    if (!ID_PATTERN.test(slug) || !record || typeof record !== 'object') continue;
    if (typeof record.stage !== 'string' || !Object.prototype.hasOwnProperty.call(STAGE_RANK, record.stage)) continue;
    if (typeof record.type !== 'string' || !TOKEN_PATTERN.test(record.type)) continue;
    const reminded = Array.isArray(record.reminded)
      ? record.reminded.filter(item => typeof item === 'string' && /^[0-9TZ:.+-]{1,40}\|\d{1,3}$/.test(item)).slice(-MAX_REMINDED)
      : [];
    result[slug] = {
      stage: record.stage,
      type: record.type,
      ...(record.notified === true ? { notified: true } : {}),
      ...(record.muted === true ? { muted: true } : {}),
      ...(record.dismissed === true ? { dismissed: true } : {}),
      ...(typeof record.firstSeenAt === 'number' && Number.isFinite(record.firstSeenAt) && record.firstSeenAt > 0
        ? { firstSeenAt: record.firstSeenAt }
        : {}),
      ...(reminded.length > 0 ? { reminded } : {})
    };
  }
  return result;
}

/** Muted and notified are OR-ed, reminders are unioned and the higher stage wins. */
export function mergeRecords(
  current: Readonly<Record<string, EventRecord>>,
  imported: Readonly<Record<string, EventRecord>>
): Record<string, EventRecord> {
  const merged: Record<string, EventRecord> = { ...current };
  for (const [slug, record] of Object.entries(imported)) {
    const existing = Object.prototype.hasOwnProperty.call(merged, slug) ? merged[slug] : undefined;
    if (!existing) {
      merged[slug] = record;
      continue;
    }
    const reminded = [...new Set([...(existing.reminded ?? []), ...(record.reminded ?? [])])];
    const higher = STAGE_RANK[record.stage] > STAGE_RANK[existing.stage] ? record : existing;
    const firstSeenAt = existing.firstSeenAt !== undefined && record.firstSeenAt !== undefined
      ? Math.min(existing.firstSeenAt, record.firstSeenAt)
      : existing.firstSeenAt ?? record.firstSeenAt;
    merged[slug] = {
      stage: higher.stage,
      type: higher.type,
      ...(existing.notified || record.notified ? { notified: true } : {}),
      ...(existing.muted || record.muted ? { muted: true } : {}),
      ...(existing.dismissed || record.dismissed ? { dismissed: true } : {}),
      ...(firstSeenAt !== undefined ? { firstSeenAt } : {}),
      ...(reminded.length > 0 ? { reminded } : {})
    };
  }
  return merged;
}

/** Keeps the store bounded: the oldest records whose events left the feed go first. */
export function capRecords(records: Record<string, EventRecord>, current: ReadonlySet<string>): Record<string, EventRecord> {
  const slugs = Object.keys(records);
  if (slugs.length <= MAX_STORED_RECORDS) return records;
  const drop = new Set(slugs.filter(slug => !current.has(slug)).slice(0, slugs.length - MAX_STORED_RECORDS));
  return Object.fromEntries(Object.entries(records).filter(([slug]) => !drop.has(slug)));
}

export class BonusFuelMonitor {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private abort = new AbortController();
  private disposed = false;
  /**
   * When a check last threw (a failed fetch is counted separately). Until some window records a later
   * success, this one cannot be trusted to announce.
   */
  private brokenAt: number | undefined;
  private readonly pendingMutes = new Set<string>();
  private readonly pendingDismissals = new Set<string>();
  private readonly pendingRestores = new Set<string>();
  private pendingRestoreAll = false;
  private flushRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private flushRetries = 0;

  constructor(private readonly deps: BonusFuelDeps) {}

  /** (Re)starts polling from the current configuration. Disabled means no timer and no request. */
  start(): void {
    this.stop();
    if (this.disposed || !this.deps.readConfig().enabled) return;
    this.abort = new AbortController();
    const schedule = () => {
      const interval = this.intervalMs();
      // Jitter keeps installs from requesting in step.
      this.timer = setTimeout(() => {
        void this.check(interval * 0.9);
        schedule();
      }, interval * (1 + Math.random() * 0.1));
    };
    schedule();
    void this.check(STARTUP_GAP_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.flushRetryTimer) clearTimeout(this.flushRetryTimer);
    this.flushRetryTimer = undefined;
    this.flushRetries = 0;
    this.abort.abort();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private intervalMs(): number {
    const minutes = this.deps.readConfig().intervalMinutes || DEFAULT_INTERVAL_MINUTES;
    return Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, minutes)) * 60 * 1000;
  }

  checkNow(): Promise<void> {
    return this.check(0);
  }

  private check(minGapMs: number): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.run(minGapMs)
      .catch(error => {
        this.brokenAt = this.deps.now?.() ?? Date.now();
        this.deps.log(`Bonus Fuel check failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      })
      .finally(() => {
        this.inFlight = undefined;
        if (!this.disposed) this.deps.changed?.();
      });
    this.inFlight = run;
    return run;
  }

  private async run(minGapMs: number): Promise<void> {
    if (this.disposed || !this.deps.readConfig().enabled) return;
    fs.mkdirSync(this.deps.storageDir, { recursive: true });
    const release = this.lock();
    if (!release) return;
    try {
      const now = this.deps.now?.() ?? Date.now();
      const state = this.readState();
      const sinceLast = now - state.lastAttemptAt;
      if (now < state.retryAt || (minGapMs > 0 && sinceLast >= 0 && sinceLast < minGapMs)) {
        if (this.hasPendingChanges()) this.saveState(state);
        return;
      }
      state.lastAttemptAt = now;
      const cached = this.readCache();

      let events = cached;
      let failed = false;
      try {
        // Ask conditionally only while the cached copy is there to answer a 304.
        const response = await this.deps.fetchFeed(this.abort.signal, cached ? { etag: state.etag, lastModified: state.lastModified } : {});
        if (response.events) events = response.events;
        if (!events) throw new Error('not modified, but no cached copy');
        Object.assign(state, {
          etag: response.etag, lastModified: response.lastModified, lastSuccessAt: now,
          retryAt: 0, outageWarned: false, failingSince: 0, failures: 0
        });
        this.writeFile('events.json', { events });
      } catch (error) {
        if (this.disposed) return;
        failed = true;
        this.recordFailure(state, error, now);
      }
      if (this.disposed || !this.deps.readConfig().enabled) return;

      // Cached events still drive expiry reminders after a 304 or a failure.
      const config = this.deps.readConfig();
      this.applyPendingChanges(state, events);
      let alerts: Alert[] = [];
      if (events && (state.baselined || !failed)) {
        const result = evaluate(events, state.events, {
          providers: config.providers,
          reminderDays: config.reminderDays,
          baseline: !state.baselined,
          now
        });
        // With popups off nothing was announced, so earlier dedupe marks stay as they were.
        const records = config.notifications || !state.baselined ? result.records : keepDedupe(result.records, state.events);
        state.events = capRecords(records, new Set(events.map(event => event.slug)));
        alerts = config.notifications ? result.alerts : [];
        state.baselined = true;
      }
      // Persist before presenting: a crash may lose an alert but never repeats it.
      this.saveState(state);
      if (alerts.length > 0) this.deps.present(alerts);
    } finally {
      release();
    }
  }

  private recordFailure(state: State, error: unknown, now: number): void {
    const reason = error instanceof Error ? error.message : 'unknown error';
    this.deps.log(`Bonus Fuel feed check failed: ${reason}`);
    state.failingSince ||= now;
    state.failures++;
    if (error instanceof FeedHttpError && (error.status === 429 || error.status >= 500)) {
      const backoff = Math.min(DAY_MS, this.intervalMs() * 2 ** Math.min(state.failures - 1, 6));
      state.retryAt = now + Math.max(error.retryAfterMs ?? 0, backoff);
    }
    const stale = now - (state.lastSuccessAt || state.failingSince) >= DAY_MS;
    if (!state.outageWarned && stale && state.failures >= OUTAGE_WARN_FAILURES && this.deps.readConfig().notifications) {
      state.outageWarned = true;
      this.deps.warn('PromptFuel: Bonus Fuel has not reached its QuotaResets feed for over a day. Announcements may be missed.');
    }
  }

  /** What the tab shows; reads the files shared by all windows and overlays any pending local actions. */
  snapshot(): BonusFuelSnapshot {
    const state = this.readState();
    const events = this.readCache() ?? [];
    if (!this.hasPendingChanges()) {
      return { lastSuccessAt: state.lastSuccessAt, failures: state.failures, events, records: state.events };
    }
    const overlaid: State = {
      ...state,
      events: Object.fromEntries(Object.entries(state.events).map(([slug, record]) => [slug, { ...record }]))
    };
    this.applyPendingChanges(overlaid, events);
    return { lastSuccessAt: state.lastSuccessAt, failures: state.failures, events, records: overlaid.events };
  }

  /**
   * Providers this install announces for, or none while it cannot be relied on. An old last success alone
   * does not count: after sleep it is old until the next check, and releasing then would announce twice.
   */
  ownedProviders(): string[] {
    const config = this.deps.readConfig();
    const state = this.readState();
    const now = this.deps.now?.() ?? Date.now();
    const failing = now - state.lastSuccessAt >= DAY_MS && state.failures >= OUTAGE_WARN_FAILURES;
    const broken = this.brokenAt !== undefined && state.lastSuccessAt <= this.brokenAt;
    const healthy = config.enabled && config.notifications && state.baselined && !failing && !broken;
    return healthy ? [...config.providers] : [];
  }

  /** Merges another notifier's mute and dedupe marks. Throws when they could not be stored. */
  async importState(value: unknown): Promise<void> {
    const imported = parseImport(value);
    fs.mkdirSync(this.deps.storageDir, { recursive: true });
    for (let attempt = 0; attempt < 20; attempt++) {
      const release = this.lock();
      if (release) {
        try {
          const state = this.readState();
          state.events = capRecords(mergeRecords(state.events, imported), new Set(this.readCache()?.map(event => event.slug)));
          this.saveState(state);
          return;
        } finally {
          release();
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Bonus Fuel state is busy');
  }

  /** Stops expiry reminders for the given records. */
  mute(slugs: readonly string[]): void {
    slugs.filter(slug => ID_PATTERN.test(slug)).forEach(slug => this.pendingMutes.add(slug));
    this.flushPendingChanges();
  }

  /** Persists user dismissal of an event group across refreshes and reloads. */
  dismiss(slugs: readonly string[]): void {
    const valid = slugs.filter(slug => ID_PATTERN.test(slug));
    if (valid.length === 0) return;
    for (const slug of valid) {
      this.pendingRestores.delete(slug);
      this.pendingDismissals.add(slug);
    }
    this.flushPendingChanges();
  }

  /** Restores previously dismissed event slugs back into active/history sections. */
  restore(slugs: readonly string[]): void {
    const valid = slugs.filter(slug => ID_PATTERN.test(slug));
    if (valid.length === 0) return;
    for (const slug of valid) {
      this.pendingDismissals.delete(slug);
      this.pendingRestores.add(slug);
    }
    this.flushPendingChanges();
  }

  /** Restores all dismissed Bonus Fuel entries. */
  restoreAllDismissed(): void {
    this.pendingDismissals.clear();
    this.pendingRestores.clear();
    this.pendingRestoreAll = true;
    this.flushPendingChanges();
  }

  private hasPendingChanges(): boolean {
    return this.pendingMutes.size > 0
      || this.pendingDismissals.size > 0
      || this.pendingRestores.size > 0
      || this.pendingRestoreAll;
  }

  private flushPendingChanges(fromRetry = false): void {
    const release = this.lock();
    if (!release) {
      // Lock is busy (this window's check or another window): update UI immediately via snapshot()
      // overlay on the initial action and schedule a bounded retry without spamming re-renders.
      if (!fromRetry && !this.disposed) this.deps.changed?.();
      this.scheduleFlushRetry();
      return;
    }
    this.clearFlushRetry();
    try {
      this.saveState(this.readState());
    } finally {
      release();
    }
    if (!this.disposed) this.deps.changed?.();
  }

  private scheduleFlushRetry(): void {
    if (this.disposed || this.inFlight || this.flushRetryTimer || this.flushRetries >= 25) return;
    this.flushRetries++;
    this.flushRetryTimer = setTimeout(() => {
      this.flushRetryTimer = undefined;
      if (!this.disposed && this.hasPendingChanges()) this.flushPendingChanges(true);
    }, 200);
  }

  private clearFlushRetry(): void {
    if (this.flushRetryTimer) clearTimeout(this.flushRetryTimer);
    this.flushRetryTimer = undefined;
    this.flushRetries = 0;
  }

  private applyPendingChanges(state: State, cachedEvents?: readonly FeedEvent[]): void {
    const events = cachedEvents ?? this.readCache();
    const expandGroup = (slugs: Iterable<string>): Set<string> => {
      const expanded = new Set<string>();
      const groupIds = new Set<string>();
      for (const slug of slugs) {
        expanded.add(slug);
        const match = events?.find(event => event.slug === slug);
        if (match) groupIds.add(match.groupId);
      }
      if (events && groupIds.size > 0) {
        for (const event of events) {
          if (groupIds.has(event.groupId)) expanded.add(event.slug);
        }
      }
      return expanded;
    };

    if (this.pendingRestoreAll) {
      for (const record of Object.values(state.events)) {
        delete record.dismissed;
      }
    }
    for (const slug of expandGroup(this.pendingRestores)) {
      const existing = ownRecord(state.events, slug);
      if (existing) delete existing.dismissed;
    }
    for (const slug of expandGroup(this.pendingDismissals)) {
      const existing = ownRecord(state.events, slug);
      if (existing) {
        existing.dismissed = true;
      } else {
        const match = events?.find(event => event.slug === slug);
        const stage: EventRecord['stage'] = match?.state === 'likely' ? 'announced'
          : match?.state === 'expired' ? 'expired'
            : match?.state === 'retracted' ? 'retracted'
              : 'confirmed';
        state.events[slug] = { stage, type: match?.type ?? 'quota_event', dismissed: true };
      }
    }
    for (const slug of this.pendingMutes) {
      const existing = ownRecord(state.events, slug);
      if (existing) existing.muted = true;
    }
  }

  private saveState(state: State): void {
    this.applyPendingChanges(state);
    this.writeFile('state.json', state);
    for (const slug of this.pendingMutes) {
      if (ownRecord(state.events, slug)) this.pendingMutes.delete(slug);
    }
    this.pendingDismissals.clear();
    this.pendingRestores.clear();
    this.pendingRestoreAll = false;
    this.clearFlushRetry();
  }

  private writeFile(name: string, value: unknown): void {
    const file = path.join(this.deps.storageDir, name);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), 'utf8');
    fs.renameSync(temporary, file);
  }

  private readCache(): FeedEvent[] | undefined {
    try {
      const cached = JSON.parse(fs.readFileSync(path.join(this.deps.storageDir, 'events.json'), 'utf8')) as { events?: unknown } | null;
      return cached && Array.isArray(cached.events) && cached.events.length > 0 ? cached.events as FeedEvent[] : undefined;
    } catch {
      return undefined;
    }
  }

  /** A missing or corrupt file starts over, which re-baselines silently. */
  private readState(): State {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.deps.storageDir, 'state.json'), 'utf8')) as Partial<State> | null;
      if (parsed?.version === 1 && parsed.events && typeof parsed.events === 'object') {
        return { ...emptyState(), ...parsed } as State;
      }
    } catch {
      // Absent or corrupt.
    }
    return emptyState();
  }

  /** Exclusive across VS Code windows, which share global storage. */
  private lock(): (() => void) | undefined {
    const lockPath = path.join(this.deps.storageDir, 'check.lock');
    fs.mkdirSync(this.deps.storageDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
        return () => fs.rmSync(lockPath, { force: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows reports EPERM while a released lock is still being deleted: treat it as busy.
        if (code === 'EPERM') continue;
        if (code !== 'EEXIST') throw error;
        if (!removeStaleLockSync(lockPath, LOCK_STALE_MS)) return undefined;
      }
    }
    return undefined;
  }
}

function ownRecord(records: Readonly<Record<string, EventRecord>>, slug: string): EventRecord | undefined {
  return Object.prototype.hasOwnProperty.call(records, slug) ? records[slug] : undefined;
}

function keepDedupe(
  next: Record<string, EventRecord>,
  previous: Readonly<Record<string, EventRecord>>
): Record<string, EventRecord> {
  return Object.fromEntries(Object.entries(next).map(([slug, record]) => {
    const before = ownRecord(previous, slug);
    return [slug, {
      stage: record.stage,
      type: record.type,
      ...(before?.notified ? { notified: true } : {}),
      ...(before?.muted || record.muted ? { muted: true } : {}),
      ...(before?.dismissed || record.dismissed ? { dismissed: true } : {}),
      ...(before?.firstSeenAt !== undefined ? { firstSeenAt: before.firstSeenAt } : record.firstSeenAt !== undefined ? { firstSeenAt: record.firstSeenAt } : {}),
      ...(before?.reminded ? { reminded: before.reminded } : {})
    }];
  }));
}
