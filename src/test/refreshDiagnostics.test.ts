import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnosticTracer, createPendingRequestTracker, type DiagnosticThresholds } from '../refreshDiagnostics';

const THRESHOLDS: DiagnosticThresholds = { slowTotalMs: 5_000, slowPhaseMs: 3_000, slowWaitMs: 5_000, stuckAfterMs: 30_000, sampleEvery: 3 };

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const clock = { ms: 0 };
  const lines: string[] = [];
  const pending = { count: 0 };
  const tracer = createDiagnosticTracer({ label: 'refresh', thresholds: THRESHOLDS, log: line => lines.push(line), now: () => clock.ms, pendingCount: () => pending.count });
  // A free event loop: small steps let timers run on time.
  const advance = (ms: number) => {
    for (let left = ms; left > 0; left -= 50) {
      const step = Math.min(50, left);
      clock.ms += step;
      t.mock.timers.tick(step);
    }
  };
  // A blocked event loop: time passes without timers running.
  const block = (ms: number) => { clock.ms += ms; };
  return { lines, tracer, advance, block, pending };
}

describe('refresh diagnostics tracer', () => {
  it('logs only the first and every Nth fast trace', t => {
    const { lines, tracer, advance } = harness(t);
    for (let cycle = 1; cycle <= 7; cycle++) {
      const trace = tracer.start({ cycle }, 0);
      advance(10);
      trace.finish('ok');
    }
    assert.deepEqual(lines.map(line => line.split(' ')[2]), ['cycle=1', 'cycle=4', 'cycle=7']);
    assert.ok(lines.every(line => line.includes('logged=sample')));
  });

  it('always logs slow traces with accumulated per-phase durations', t => {
    const { lines, tracer, advance } = harness(t);
    tracer.start({ cycle: 1 }).finish('ok');
    const trace = tracer.start({ cycle: 2 }, 12);
    trace.enter('read');
    advance(1_000);
    trace.enter('fetch');
    advance(4_000);
    trace.enter('read');
    advance(500);
    trace.note('claudeHttp', 429);
    trace.finish('ok');
    trace.finish('ok');

    assert.equal(lines.length, 2);
    assert.equal(lines[1], 'diag refresh cycle=2 claudeHttp=429 outcome=ok logged=slow waitMs=12 totalMs=5500 lastPhase=read loopLagMs=0 phases=read:1500,fetch:4000');
  });

  it('always logs a long queue wait or a failed trace', t => {
    const { lines, tracer } = harness(t);
    tracer.start({ cycle: 1 }).finish('ok');
    tracer.start({ cycle: 2 }, 6_000).finish('ok');
    tracer.start({ cycle: 3 }).finish('error');

    assert.match(lines[1], /cycle=2 outcome=ok logged=slow waitMs=6000 /);
    assert.match(lines[2], /cycle=3 outcome=error logged=error /);
  });

  it('repeats the stuck warning with backoff, naming the phase and pending count at that time', t => {
    const { lines, tracer, advance, pending } = harness(t);
    const trace = tracer.start({ cycle: 1 });
    trace.enter('codexScan');
    advance(30_000);
    assert.deepEqual(lines, ['diag still-running refresh cycle=1 phase=codexScan phaseMs=30000 elapsedMs=30000 loopLagMs=0 pending=0']);

    trace.enter('fetchCodex');
    pending.count = 4;
    advance(59_950);
    assert.equal(lines.length, 1);
    advance(50);
    assert.equal(lines[1], 'diag still-running refresh cycle=1 phase=fetchCodex phaseMs=60000 elapsedMs=90000 loopLagMs=0 pending=4');

    advance(960_000);
    assert.deepEqual(
      lines.map(line => Number(/elapsedMs=(\d+)/.exec(line)?.[1])),
      [30_000, 90_000, 210_000, 450_000, 750_000, 1_050_000]
    );

    trace.finish('ok');
    advance(600_000);
    assert.equal(lines.length, 7);
    assert.match(lines[6], /logged=slow totalMs=1050000 lastPhase=fetchCodex loopLagMs=0 phases=codexScan:30000,fetchCodex:1020000$/);
  });

  it('counts blocked event loop time but not idle waiting', t => {
    const { lines, tracer, advance, block } = harness(t);
    const trace = tracer.start({ cycle: 1 });
    trace.enter('read');
    advance(1_000);
    block(3_000);
    advance(1_000);
    block(2_000);
    trace.finish('ok');

    assert.match(lines[0], / totalMs=7000 lastPhase=read loopLagMs=4750 /);
  });

  it('names the last phase of a failed trace even when every phase rounds to zero', t => {
    const { lines, tracer } = harness(t);
    const trace = tracer.start({ cycle: 1 });
    trace.enter('stateDir');
    trace.finish('error');

    assert.match(lines[0], / outcome=error logged=error totalMs=0 lastPhase=stateDir loopLagMs=0 phases=none$/);
  });

  it('clears the stuck warning when the trace finishes', t => {
    const { lines, tracer, advance } = harness(t);
    tracer.start({ cycle: 1 }).finish('ok');
    advance(60_000);

    assert.ok(lines.every(line => !line.includes('still-running')));
  });
});

describe('pending refresh request tracker', () => {
  it('reports distinct triggers, request count, and the oldest wait, then resets', () => {
    let ms = 100;
    const tracker = createPendingRequestTracker(() => ms);
    tracker.add('watcher');
    ms = 400;
    tracker.add('timer');
    tracker.add('watcher');
    ms = 700;
    assert.equal(tracker.count(), 3);

    assert.deepEqual(tracker.take(), { trigger: 'watcher+timer', coalesced: 3, waitMs: 600 });
    assert.deepEqual(tracker.take(), { trigger: 'unknown', coalesced: 0, waitMs: 0 });
  });
});
