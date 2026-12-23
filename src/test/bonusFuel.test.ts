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
  });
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
