import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluate, type Alert } from '../bonusFuel/evaluate';
import { FEED_URL, MAX_FEED_EVENTS, FeedHttpError, fetchFeed, parseFeed, parseRetryAfter, type FeedEvent, type FeedValidators } from '../bonusFuel/feed';
import { BonusFuelMonitor, MAX_STORED_RECORDS, capRecords, mergeRecords, parseImport, type BonusFuelConfig, type BonusFuelDeps } from '../bonusFuel/monitor';
import { buildBonusFuelView, eventUrl } from '../bonusFuel/view';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const DAY = 86_400_000;

const record = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug, provider: 'openai', type: 'banked_reset', state: 'confirmed', title: `Offer ${slug}`,
  announcedAt: new Date(NOW - DAY).toISOString(), ...extra
});
const feed = (...records: unknown[]): FeedEvent[] => parseFeed(JSON.stringify({ data: records }));

describe('bonus fuel feed', () => {
  it('defuses hostile text, keeps a bounded excerpt and marks unknown types', () => {
    const [event] = feed(record('a', { title: '[click](command:evil)\u0007', typeUnknown: true, source: { excerpt: 'x'.repeat(500) } }), record('../bad'));
    assert.equal(event.title, '(click)(command:evil)');
    assert.equal(event.excerpt?.length, 280);
    assert.equal(event.typeUnknown, true);
    assert.equal(eventUrl('../x'), undefined);
  });

  it('sends validators, accepts 304 and surfaces Retry-After', async () => {
    let seen: RequestInit | undefined;
    const respond = (status: number, headers: Record<string, string> = {}) => (async (url: unknown, init?: RequestInit) => {
      assert.equal(url, FEED_URL);
      seen = init;
      return new Response(status === 304 ? null : 'nope', { status, headers });
    }) as typeof fetch;
    const unchanged = await fetchFeed(new AbortController().signal, { etag: '"abc"' }, respond(304));
    assert.equal(unchanged.events, undefined);
    assert.equal((seen?.headers as Record<string, string>)['if-none-match'], '"abc"');
    assert.equal(seen?.redirect, 'error');
    await assert.rejects(fetchFeed(new AbortController().signal, {}, respond(429, { 'retry-after': '120' })),
      (error: unknown) => error instanceof FeedHttpError && error.retryAfterMs === 120_000);
    assert.equal(parseRetryAfter('junk'), undefined);
  });

  it('announces nothing at baseline and attributes later alerts', () => {
    const options = { providers: ['openai'], reminderDays: [7, 1], now: NOW };
    const first = evaluate(feed(record('a', { expiresAt: new Date(NOW + 3 * DAY).toISOString() })), {}, { ...options, baseline: true });
    assert.deepEqual(first.alerts, []);
    const next = evaluate(feed(record('a', { expiresAt: new Date(NOW + 3 * DAY).toISOString() }), record('b')), first.records, { ...options, baseline: false });
    assert.equal(next.alerts.length, 1);
    assert.match(next.alerts[0].message, /Source: QuotaResets\.$/);
  });
});

describe('bonus fuel monitor and handoff', () => {
  async function harness(config: Partial<BonusFuelConfig>, run: (h: {
    monitor: BonusFuelMonitor;
    alerts: Alert[];
    requests: FeedValidators[];
    at: { now: number };
    respond: { current: () => FeedEvent[] | undefined };
    deps: BonusFuelDeps;
  }) => Promise<void>): Promise<void> {
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-bonus-'));
    const alerts: Alert[] = [];
    const requests: FeedValidators[] = [];
    const at = { now: NOW };
    const respond = { current: (): FeedEvent[] | undefined => feed(record('a', { expiresAt: new Date(NOW + 10 * DAY).toISOString() })) };
    const deps: BonusFuelDeps = {
      storageDir,
      readConfig: () => ({ enabled: true, notifications: true, intervalMinutes: 30, providers: ['openai'], reminderDays: [7, 1], ...config }),
      fetchFeed: async (_signal, validators) => {
        requests.push(validators);
        return { events: respond.current(), etag: '"v1"' };
      },
      present: items => alerts.push(...items),
      log: () => undefined,
      warn: () => undefined,
      now: () => at.now
    };
    const monitor = new BonusFuelMonitor(deps);
    try {
      await run({ monitor, alerts, requests, at, respond, deps });
    } finally {
      monitor.dispose();
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }

  it('makes no request while disabled and owns nothing', () => harness({ enabled: false }, async h => {
    await h.monitor.checkNow();
    assert.equal(h.requests.length, 0);
    assert.deepEqual(h.monitor.ownedProviders(), []);
  }));

  it('reminds from the cached copy on 304 and on failure, then backs off', () => harness({}, async h => {
    await h.monitor.checkNow();
    assert.deepEqual(h.monitor.ownedProviders(), ['openai']);
    h.respond.current = () => undefined;
    h.at.now = NOW + 4 * DAY;
    await h.monitor.checkNow();
    assert.equal(h.requests[1].etag, '"v1"');
    assert.equal(h.alerts.filter(alert => alert.kind === 'reminder').length, 1);
    h.respond.current = () => { throw new FeedHttpError(503, 60 * 60_000); };
    h.at.now = NOW + 9.5 * DAY;
    await h.monitor.checkNow();
    assert.equal(h.alerts.filter(alert => alert.kind === 'reminder').length, 2);
    await h.monitor.checkNow();
    assert.equal(h.requests.length, 3, 'no request before the retry time');
    assert.deepEqual(h.monitor.ownedProviders(), ['openai'], 'one failure after a long gap keeps ownership');
    h.at.now = NOW + 10.5 * DAY;
    await h.monitor.checkNow();
    assert.deepEqual(h.monitor.ownedProviders(), ['openai'], 'two failures keep ownership');
    h.at.now = NOW + 11.5 * DAY;
    await h.monitor.checkNow();
    assert.deepEqual(h.monitor.ownedProviders(), [], 'repeated failures release ownership');
  }));

  it('keeps ownership across a long sleep, before the first check after it', () => harness({}, async h => {
    await h.monitor.checkNow();
    h.at.now = NOW + 3 * DAY;
    assert.deepEqual(h.monitor.ownedProviders(), ['openai']);
  }));

  it('releases ownership while its own check throws', () => harness({}, async h => {
    await h.monitor.checkNow();
    const good = h.respond.current;
    h.respond.current = () => [null as never];
    h.at.now = NOW + DAY;
    await h.monitor.checkNow();
    assert.deepEqual(h.monitor.ownedProviders(), []);
    h.respond.current = good;
    h.at.now = NOW + 2 * DAY;
    // Another window's successful check is enough; this one need not win the next check itself.
    const other = new BonusFuelMonitor(h.deps);
    await other.checkNow();
    other.dispose();
    assert.deepEqual(h.monitor.ownedProviders(), ['openai']);
  }));

  it('owns nothing with popups off', () => harness({ notifications: false }, async h => {
    await h.monitor.checkNow();
    assert.deepEqual(h.monitor.ownedProviders(), []);
  }));

  it('imports mutes and reminders so they are not repeated', () => harness({}, async h => {
    await h.monitor.checkNow();
    await h.monitor.importState({ a: { stage: 'confirmed', type: 'banked_reset', notified: true, muted: true } });
    h.at.now = NOW + 4 * DAY;
    await h.monitor.checkNow();
    assert.deepEqual(h.alerts, []);
  }));

  it('validates and merges imported records', () => {
    assert.throws(() => parseImport([]));
    const parsed = parseImport({
      good: { stage: 'expired', type: 'hard_reset', notified: true, reminded: ['2027-01-01T00:00:00Z|7', 'junk'] },
      '../bad': { stage: 'expired', type: 'hard_reset' },
      worse: { stage: 'nope', type: 'hard_reset' }
    });
    assert.deepEqual(Object.keys(parsed), ['good']);
    assert.deepEqual(parsed.good.reminded, ['2027-01-01T00:00:00Z|7']);
    const merged = mergeRecords({ good: { stage: 'announced', type: 'hard_reset', muted: true } }, parsed);
    assert.deepEqual(merged.good, { stage: 'expired', type: 'hard_reset', notified: true, muted: true, reminded: ['2027-01-01T00:00:00Z|7'] });
  });

  it('shows nothing cached while disabled', () => {
    const view = buildBonusFuelView({ enabled: false, notifications: false, intervalMinutes: 30, providers: ['openai'], reminderDays: [] },
      { lastSuccessAt: NOW, failures: 0, events: feed(record('a')) }, NOW);
    assert.equal(view.offers.length, 0);
    assert.equal(view.actionable.length, 0);
  });

  it('separates actionable, check-availability, upcoming, history and dismissed offers with soonest-expiry sorting', () => {
    const events = feed(
      record('banked-later', { plans: ['Pro'], expiresAt: new Date(NOW + 6 * DAY).toISOString(), announcedAt: new Date(NOW - 5 * DAY).toISOString() }),
      record('banked-urgent', { plans: ['Plus', 'Pro'], expiresAt: new Date(NOW + 1.5 * DAY).toISOString(), announcedAt: new Date(NOW - DAY).toISOString() }),
      record('banked-no-expiry', { plans: ['Pro'], announcedAt: new Date(NOW - 4 * DAY).toISOString() }),
      record('banked-no-elig', { expiresAt: new Date(NOW + 4 * DAY).toISOString(), announcedAt: new Date(NOW - 2 * DAY).toISOString() }),
      record('type-unknown', { typeUnknown: true, plans: ['Pro'], expiresAt: new Date(NOW + 3 * DAY).toISOString(), announcedAt: new Date(NOW - DAY).toISOString() }),
      record('upcoming-event', { state: 'likely', type: 'temporary_increase', plans: ['Pro'], expectedAt: new Date(NOW + 2 * DAY).toISOString(), announcedAt: new Date(NOW - DAY).toISOString() }),
      record('expired-offer', { state: 'confirmed', plans: ['Pro'], expiresAt: new Date(NOW - 2 * DAY).toISOString(), announcedAt: new Date(NOW - 10 * DAY).toISOString() }),
      record('retracted-offer', { state: 'retracted', plans: ['Pro'], announcedAt: new Date(NOW - 3 * DAY).toISOString() }),
      record('dismissed-offer', { plans: ['Pro'], expiresAt: new Date(NOW + 5 * DAY).toISOString(), announcedAt: new Date(NOW - DAY).toISOString() })
    );
    const view = buildBonusFuelView(
      { enabled: true, notifications: false, intervalMinutes: 30, providers: ['openai'], reminderDays: [7, 1] },
      {
        lastSuccessAt: NOW,
        failures: 0,
        events,
        records: { 'dismissed-offer': { stage: 'confirmed', type: 'banked_reset', dismissed: true } }
      },
      NOW
    );

    assert.deepEqual(view.actionable.map(item => item.slug), ['banked-urgent', 'banked-later']);
    assert.equal(view.actionable[0].expiryUrgent, true);
    assert.equal(view.actionable[0].isNew, true);
    assert.equal(view.actionable[1].isNew, false);
    assert.deepEqual(view.checkAvailability.map(item => item.slug).sort(), ['banked-no-elig', 'banked-no-expiry', 'type-unknown']);
    assert.equal(view.checkAvailability.find(i => i.slug === 'banked-no-expiry')?.expiryUnknown, true);
    assert.equal(view.checkAvailability.find(i => i.slug === 'banked-no-elig')?.eligibilityUnknown, true);
    assert.deepEqual(view.upcoming.map(item => item.slug), ['upcoming-event']);
    assert.deepEqual(view.history.map(item => item.slug).sort(), ['expired-offer', 'retracted-offer']);
    assert.deepEqual(view.dismissed.map(item => item.slug), ['dismissed-offer']);
    assert.equal(view.summary.actionableCount, 2);
    assert.equal(view.summary.dismissedCount, 1);
    assert.equal(view.summary.tone, 'positive');
  });

  it('persists dismissals across monitor restarts, suppresses reminders while dismissed, and supports restore', () => harness({}, async h => {
    h.respond.current = () => feed(
      record('ann-1', { resetId: 'grp-1', state: 'likely', plans: ['Pro'], announcedAt: new Date(NOW - 2 * DAY).toISOString() }),
      record('conf-1', { resetId: 'grp-1', state: 'confirmed', plans: ['Pro'], expiresAt: new Date(NOW + 10 * DAY).toISOString(), announcedAt: new Date(NOW - DAY).toISOString() })
    );
    await h.monitor.checkNow();
    h.monitor.dismiss(['ann-1', 'conf-1']);

    // Reloading from the same storage dir preserves dismissal.
    const reloaded = new BonusFuelMonitor(h.deps);
    try {
      const snap = reloaded.snapshot();
      const dismissedView = buildBonusFuelView(h.deps.readConfig(), snap, NOW);
      assert.equal(dismissedView.actionable.length, 0);
      assert.equal(dismissedView.dismissed.length, 1);

      // Expiry reminder window opens while dismissed: no popup reminder emitted.
      h.at.now = NOW + 4 * DAY;
      await reloaded.checkNow();
      assert.equal(h.alerts.filter(alert => alert.kind === 'reminder').length, 0);

      // Restoring via a single sibling slug restores the entire group (ann-1 + conf-1).
      reloaded.restore(['ann-1']);
      const restoredView = buildBonusFuelView(h.deps.readConfig(), reloaded.snapshot(), h.at.now);
      assert.equal(restoredView.actionable.length, 1);
      assert.equal(restoredView.dismissed.length, 0);

      // Dismiss and restoreAllDismissed clears all dismissed entries.
      reloaded.dismiss(['conf-1']);
      assert.equal(buildBonusFuelView(h.deps.readConfig(), reloaded.snapshot(), h.at.now).dismissed.length, 1);
      reloaded.restoreAllDismissed();
      assert.equal(buildBonusFuelView(h.deps.readConfig(), reloaded.snapshot(), h.at.now).dismissed.length, 0);

      // Prototype-key slugs such as "constructor" must not mutate Object.prototype / Object.
      reloaded.dismiss(['constructor']);
      assert.equal((Object as unknown as Record<string, unknown>).dismissed, undefined);

      // Lock-busy dismissal still reflects immediately in snapshot() overlay.
      const lockPath = path.join(h.deps.storageDir, 'check.lock');
      await fs.writeFile(lockPath, '999999');
      try {
        reloaded.dismiss(['conf-1']);
        assert.equal(buildBonusFuelView(h.deps.readConfig(), reloaded.snapshot(), h.at.now).dismissed.length, 1);
      } finally {
        await fs.rm(lockPath, { force: true });
      }
    } finally {
      reloaded.dispose();
    }
  }));
});

describe('bonus fuel bounds', () => {
  it('rejects inherited stage names and caps feed events and stored records', () => {
    assert.deepEqual(parseImport({ a: { stage: 'toString', type: 'hard_reset' } }), {});
    const many = Array.from({ length: MAX_FEED_EVENTS + 5 }, (_, i) => record(`event-${i}`));
    assert.equal(feed(...many).length, MAX_FEED_EVENTS);
    const records = Object.fromEntries(Array.from({ length: MAX_STORED_RECORDS + 2 }, (_, i) => [`r-${i}`, { stage: 'expired' as const, type: 't' }]));
    const capped = capRecords(records, new Set(['r-0']));
    assert.equal(Object.keys(capped).length, MAX_STORED_RECORDS);
    assert.ok(capped['r-0'] && !capped['r-1'] && !capped['r-2']);
  });
});
