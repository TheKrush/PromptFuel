import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { detectRefill, type RefillBaseline, type RefillReading } from '../refills/detector';
import { liveReadings, observeLiveQuota, readLedger } from '../refills/ledger';
import { claimAlert, shouldNotify, type RefillAlertPrefs } from '../refills/notify';
import { buildRefillView } from '../refills/view';
import { buildAuthenticatedQuotaSuccessOutcome, parseClaudeQuotaPayload } from '../providers/authenticatedQuota';
import { removeStaleLockSync } from '../fileLock';

const T = 1_800_000_000;
const HOUR = 3600;

function reading(used: number, atSeconds: number, resetsAt: number | undefined, extra: Partial<RefillReading> = {}): RefillReading {
  return { provider: 'claude', windowId: '5h', windowSeconds: 5 * HOUR, used, observedAtMs: atSeconds * 1000, ...(resetsAt ? { resetsAt } : {}), ...extra };
}

const base = reading(80, T, T + HOUR);

describe('refill detector', () => {
  const cases: Array<[string, RefillBaseline, RefillReading, string | undefined]> = [
    ['observed refill after reset', base, reading(2, T + 2 * HOUR, T + 6 * HOUR), 'refill'],
    ['refill when the reset is now absent', base, reading(0, T + 2 * HOUR, undefined), 'refill'],
    ['rollover without a drop', base, reading(85, T + 2 * HOUR, T + 6 * HOUR), 'rollover'],
    ['zero with a passed reset is ignored', base, reading(0, T + 2 * HOUR, T + HOUR), undefined],
    ['still waiting for rollover', base, reading(10, T + 2 * HOUR, T + HOUR), undefined],
    ['schedule move without a drop', base, reading(81, T + 600, T + 3 * HOUR), undefined],
    ['nothing used', reading(0, T, T + HOUR), reading(0, T + 2 * HOUR, T + 6 * HOUR), undefined],
    ['older reading', base, reading(1, T - 60, T + 6 * HOUR), undefined],
    ['changed window length', base, reading(1, T + 2 * HOUR, T + 6 * HOUR, { windowSeconds: HOUR }), undefined],
    ['gap longer than the window', base, reading(90, T + 20 * HOUR, T + 24 * HOUR), 'refill']
  ];
  for (const [name, previous, next, kind] of cases) {
    it(name, () => assert.equal(detectRefill('k', previous, next).event?.kind, kind));
  }

  it('reports no refill after a long gap when nothing changed', () => {
    assert.equal(detectRefill('k', base, reading(80, T + 20 * HOUR, T + HOUR)).event, undefined);
  });

  it('does not confirm an early drop from two readings close together', () => {
    const first = detectRefill('k', base, reading(10, T + 300, T + HOUR));
    const second = detectRefill('k', first.baseline, reading(10, T + 330, T + HOUR));
    assert.equal(second.event, undefined);
    assert.equal(detectRefill('k', second.baseline, reading(10, T + 600, T + HOUR)).event?.kind, 'lowered');
  });

  it('needs a second reading before calling an early drop', () => {
    for (const [reset, kind] of [[T + 4 * HOUR, 'early'], [T + HOUR, 'lowered']] as const) {
      const first = detectRefill('k', base, reading(10, T + 300, reset));
      assert.equal(first.event, undefined);
      assert.equal(detectRefill('k', first.baseline, reading(11, T + 600, reset)).event?.kind, kind);
      assert.equal(detectRefill('k', first.baseline, reading(80, T + 600, T + HOUR)).event, undefined);
    }
  });
});

describe('refill ledger and alerts', () => {
  it('records nothing while a Claude window climbs through its first percent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-refill-climb-'));
    try {
      for (const [index, utilization] of [0, 1, 2, 3].entries()) {
        const quota = parseClaudeQuotaPayload({
          five_hour: { utilization, resets_at: T + HOUR },
          seven_day: { utilization, resets_at: T + 100 * HOUR }
        });
        assert.ok(quota);
        const at = (T + index * 600) * 1000;
        const { state } = buildAuthenticatedQuotaSuccessOutcome('claude', quota, 200, at);
        assert.deepEqual(await observeLiveQuota(dir, { provider: 'claude', home: 'h', readings: liveReadings('claude', state, at) }, at), []);
      }
      assert.deepEqual((await readLedger(dir)).events, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('records once across repeated observers, survives damage and claims an alert once', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-refill-'));
    try {
      const observe = (r: RefillReading, extra = {}) =>
        observeLiveQuota(root, { provider: 'claude', home: 'h', readings: [r], ...extra }, r.observedAtMs);
      await fs.mkdir(path.join(root, 'refills'), { recursive: true });
      await fs.writeFile(path.join(root, 'refills', 'ledger.json'), 'not json');
      assert.deepEqual(await observe(base), []);
      const after = reading(3, T + 2 * HOUR, T + 6 * HOUR);
      const [first, second] = await Promise.all([observe(after), observe(after)]);
      assert.equal(first.length + second.length, 1);
      assert.equal((await readLedger(root)).events.length, 1);
      assert.deepEqual(await observe(reading(0, T + 8 * HOUR, T + 12 * HOUR), { rebaseline: true }), []);
      const id = (first[0] ?? second[0]).id;
      assert.equal(await claimAlert(root, id), true);
      assert.equal(await claimAlert(root, id), false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('takes live valid windows only', () => {
    const readings = liveReadings('codex', {
      provider: 'codex',
      fiveHour: { usedPercentage: 10 },
      sevenDay: { usedPercentage: 20 },
      authenticatedWindows: { fiveHour: { observation: 'valid', availability: 'live' }, sevenDay: { observation: 'null', availability: 'unavailable' } }
    }, 5);
    assert.deepEqual(readings.map(item => item.windowId), ['5h']);
  });

  it('honors opt-in, minimum prior use, age and mute', () => {
    const event = detectRefill('k', base, reading(2, T + HOUR + 60, T + 6 * HOUR)).event!;
    const now = (T + HOUR + 120) * 1000;
    const prefs: RefillAlertPrefs = { fiveHour: true, sevenDay: false, fiveHourMinimumUsedPercent: 50, sevenDayMinimumUsedPercent: 1, mutedInWindow: false };
    assert.equal(shouldNotify(event, prefs, now), true);
    assert.equal(shouldNotify(event, { ...prefs, fiveHour: false }, now), false);
    assert.equal(shouldNotify(event, { ...prefs, fiveHourMinimumUsedPercent: 90 }, now), false);
    assert.equal(shouldNotify(event, { ...prefs, mutedInWindow: true }, now), false);
    assert.equal(shouldNotify(event, prefs, now + 40 * 60_000), false);
    assert.equal(shouldNotify({ ...event, kind: 'rollover' }, prefs, now), false);
  });

  it('separates scheduled, due and overdue', () => {
    const view = buildRefillView([
      { label: 'A', window: '5h', resetsAtEpochSeconds: T + HOUR },
      { label: 'B', window: '7d', resetsAtEpochSeconds: T - 60 },
      { label: 'C', window: '5h', resetsAtEpochSeconds: T - HOUR },
      { label: 'D', window: '7d' }
    ], [], provider => provider, { fiveHour: false, sevenDay: false, mutedInWindow: false }, T * 1000);
    assert.deepEqual(view.upcoming.map(item => [item.label, item.state]), [['C', 'overdue'], ['B', 'due'], ['A', 'scheduled'], ['D', 'unknown']]);
  });
});

describe('stale lock takeover', () => {
  it('removes an abandoned lock and leaves a fresh one', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-lock-'));
    try {
      const lock = path.join(root, 'a.lock');
      await fs.writeFile(lock, '');
      assert.equal(removeStaleLockSync(lock, 30_000), false);
      const old = new Date(Date.now() - 60_000);
      await fs.utimes(lock, old, old);
      assert.equal(removeStaleLockSync(lock, 30_000), true);
      assert.deepEqual(await fs.readdir(root), []);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
