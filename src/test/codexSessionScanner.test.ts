import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { readCodexUsageState, readCodexUsageStateWithinBudget } from '../providers/codexSessionScanner';
import type { ProviderUsageState } from '../types';

let tmpDir = '';

function makeJsonlLine(rateLimits: unknown, windowMinutes?: number): string {
  return JSON.stringify({
    type: 'turn_complete',
    timestamp: new Date().toISOString(),
    payload: {
      model: 'codex-auto',
      rate_limits: rateLimits,
      info: {
        last_token_usage: { input_tokens: 10, output_tokens: 5 }
      }
    }
  });
}

describe('codex session scanner — percent field semantics', () => {
  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-codex-scanner-'));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeSession(dir: string, lines: string[]): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'session.jsonl'), lines.join('\n') + '\n', 'utf8');
  }

  it('treats used_percent as a 0-100 value, not a fraction', async () => {
    // Real-world scenario: first message in a fresh 5h window → used_percent ≈ 1 (1% used, 99% left).
    // Must not be amplified to 100% used (0% left).
    const dir = path.join(tmpDir, 'first-message');
    const resetEpoch = Math.floor(Date.now() / 1000) + 5 * 3600;
    await writeSession(dir, [makeJsonlLine({
      primary: { used_percent: 1, window_minutes: 300, resets_at: resetEpoch },
      secondary: { used_percent: 5, window_minutes: 10080, resets_at: resetEpoch + 604800 }
    })]);

    const state = await readCodexUsageState(dir);
    assert.equal(state.fiveHour?.usedPercentage, 1, '1% used should not be amplified to 100%');
    assert.equal(state.sevenDay?.usedPercentage, 5, '5% used should not be amplified');
  });

  it('preserves mid-range used_percent values unchanged', async () => {
    const dir = path.join(tmpDir, 'mid-range');
    const resetEpoch = Math.floor(Date.now() / 1000) + 3 * 3600;
    await writeSession(dir, [makeJsonlLine({
      primary: { used_percent: 42, window_minutes: 300, resets_at: resetEpoch },
      secondary: { used_percent: 73, window_minutes: 10080, resets_at: resetEpoch + 604800 }
    })]);

    const state = await readCodexUsageState(dir);
    assert.equal(state.fiveHour?.usedPercentage, 42);
    assert.equal(state.sevenDay?.usedPercentage, 73);
  });

  it('handles zero usage in a fresh window without corruption', async () => {
    const dir = path.join(tmpDir, 'zero-usage');
    const resetEpoch = Math.floor(Date.now() / 1000) + 5 * 3600;
    await writeSession(dir, [makeJsonlLine({
      primary: { used_percent: 0, window_minutes: 300, resets_at: resetEpoch }
    })]);

    const state = await readCodexUsageState(dir);
    assert.equal(state.fiveHour?.usedPercentage, 0);
  });

  it('clamps out-of-range values rather than amplifying them', async () => {
    const dir = path.join(tmpDir, 'out-of-range');
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
    await writeSession(dir, [makeJsonlLine({
      primary: { used_percent: 150, window_minutes: 300, resets_at: resetEpoch },
      secondary: { used_percent: -10, window_minutes: 10080, resets_at: resetEpoch + 604800 }
    })]);

    const state = await readCodexUsageState(dir);
    assert.equal(state.fiveHour?.usedPercentage, 100, 'values over 100 should clamp to 100');
    assert.equal(state.sevenDay?.usedPercentage, 0, 'negative values should clamp to 0');
  });
});

it('reads only the tail of a long session, and rereads it after a change', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-tail-'));
  const file = path.join(dir, 'long.jsonl');
  const record = (i: number) => JSON.stringify({ timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), payload: { model: `model-${i}`, info: { total_token_usage: { input_tokens: i, total_tokens: i } }, pad: 'é'.repeat(600) } });
  const lines = Array.from({ length: 2000 }, (_, i) => record(i));
  await fs.writeFile(file, lines.join('\r\n') + '\n\n\n');

  const first = await readCodexUsageState(dir);
  assert.equal(first.diagnostics?.recordsRead, 800);
  assert.equal(first.model, 'model-1999');

  const again = await readCodexUsageState(dir);
  assert.deepEqual(again, first);
  assert.notEqual(again, first);

  await fs.appendFile(file, record(2000) + '\n');
  assert.equal((await readCodexUsageState(dir)).model, 'model-2000');
  await fs.rm(dir, { recursive: true, force: true });
});

it('a slow scan does not hold the caller, is not duplicated, and is used later', async () => {
  let calls = 0;
  let release: (model: string) => void = () => {};
  const read = () => {
    calls++;
    return new Promise<ProviderUsageState>(resolve => { release = model => resolve({ provider: 'codex', model }); });
  };

  assert.deepEqual(await readCodexUsageStateWithinBudget('slow', 5, read), { state: undefined, pending: true });
  assert.equal((await readCodexUsageStateWithinBudget('slow', 5, read)).pending, true);
  assert.equal(calls, 1);
  release('one');
  await new Promise(resolve => setImmediate(resolve));

  const later = await readCodexUsageStateWithinBudget('slow', 5, read);
  assert.equal(calls, 2);
  assert.equal(later.pending, true);
  assert.equal(later.state?.model, 'one');
  release('two');
});
