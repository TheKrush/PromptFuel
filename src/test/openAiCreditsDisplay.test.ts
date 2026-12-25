import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatStatus, quotaIndicatorForRemaining } from '../display/format';
import { buildRemoteStatusBarItems } from '../statusBarBuild';
import { buildMachineSnapshot, writeMachineSnapshotToPath } from '../snapshot/writeMachineSnapshot';
import { readMachineSnapshots } from '../snapshot/readMachineSnapshots';
import { createCreditObservation, readAuthRevision } from '../quota/creditObservation';
import { parseCodexQuotaPayload, buildAuthenticatedQuotaSuccessOutcome } from '../providers/authenticatedQuota';
import { mergeAuthenticatedQuotaSuccess, mergeLocalAndAuthenticated } from '../quota/merge';
import type { OpenAiCredits, ProviderUsageState } from '../types';

describe('OpenAI credit display', () => {
  // Explicit opt-out; the formatter-level default (matching promptFuel.statusBarCompactShowCredits: true) is tested without this flag.
  const options = { displayMode: 'compact', statusMode: 'remaining', compactShowCredits: false } as const;
  const credits = (balance: number): OpenAiCredits => ({ balance, observedAtEpochMs: Date.now(), availability: 'live' });
  const state = (value?: OpenAiCredits): ProviderUsageState => ({ provider: 'codex', fiveHour: { usedPercentage: 25 }, openAiCredits: value });

  const standard = { displayMode: 'standard', statusMode: 'remaining' } as const;
  const creditLines = (tooltip: string) => tooltip.split('\n').filter(line => line.includes('OpenAI credits'));

  it('shows whole credits in status text and two decimals in the tooltip', () => {
    for (const [amount, status, precise] of [[450.5, '450cr', '450.50'], [1, '1cr', '1.00']] as const) {
      const result = formatStatus([state(credits(amount))], standard);
      assert.ok(result.text.endsWith(` · ${status}`));
      assert.deepEqual(creditLines(result.tooltip), [`Codex OpenAI credits: ${precise}`]);
      assert.deepEqual(creditLines(result.providers[0].tooltip), [`Codex OpenAI credits: ${precise}`]);
    }
  });

  it('omits the credit entry without a balance of at least one', () => {
    for (const value of [undefined, credits(0.99), credits(0), credits(-1), credits(Number.NaN)]) {
      const result = formatStatus([state(value)], standard);
      assert.doesNotMatch(result.text, /\dcr/);
      assert.deepEqual(creditLines(result.tooltip), []);
      assert.deepEqual(creditLines(result.providers[0].tooltip), []);
      assert.ok(result.text.includes('75%'));
    }
  });

  it('adds no credit-specific freshness text and shows nothing without a numeric balance', () => {
    const old = { ...credits(3.25), availability: 'cached' as const, observedAtEpochMs: Date.now() - 3600000 };
    const result = formatStatus([state(old)], standard);
    assert.ok(result.text.endsWith(' · 3cr'));
    assert.deepEqual(creditLines(result.tooltip), ['Codex OpenAI credits: 3.25']);
    const unlimited = formatStatus([state({ unlimited: true, observedAtEpochMs: Date.now(), availability: 'live' })], standard);
    assert.deepEqual(creditLines(unlimited.tooltip), []);
    assert.doesNotMatch(unlimited.text, /\dcr/);
  });

  it('keeps local and remote balances on their own lines and sources', () => {
    const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(17.5))]);
    const remote = buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: true }], ['remote/codex'], {}, 'standard');
    const result = formatStatus([state(credits(42.75))], standard, remote);
    assert.ok(result.text.includes('42cr'));
    assert.ok(result.text.includes('17cr'));
    assert.doesNotMatch(result.text, /cr \(/);
    const lines = creditLines(result.tooltip);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'Codex OpenAI credits: 42.75');
    assert.match(lines[1], / OpenAI credits: 17\.50$/);
    assert.ok(result.tooltip.includes(`${lines[0]}\n\n${lines[1]}`), 'each account is its own Markdown paragraph');
    assert.deepEqual(creditLines(remote[0].tooltip), [lines[1]]);
    assert.equal(snapshot.providerUsage?.[0].openAiCredits?.balance, 17.5);
  });

  it('respects an explicit compact credit opt-out for local and imported sources while keeping tooltips', () => {
    const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(17.5))]);
    const remote = buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: false }], ['remote/codex'], {}, 'compact', undefined, false);
    const result = formatStatus([state(credits(42.75))], options, remote);
    assert.doesNotMatch(result.text, /\dcr|42|17\b/);
    assert.ok(result.text.includes('75%'));
    assert.doesNotMatch(remote[0].text, /cr\b/);
    assert.equal(creditLines(result.tooltip).length, 2);
  });

  it('round trips optional credits and accepts older snapshots', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-credit-test-'));
    try {
      const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(2.75))]);
      await fs.writeFile(path.join(dir, 'remote-latest.json'), JSON.stringify(snapshot));
      let result = await readMachineSnapshots({ readEnabled: true, readPath: dir });
      assert.equal(result.snapshots[0]?.snapshot.providerUsage?.[0].openAiCredits?.balance, 2.75);
      delete snapshot.providerUsage![0].openAiCredits;
      await fs.writeFile(path.join(dir, 'remote-latest.json'), JSON.stringify(snapshot));
      result = await readMachineSnapshots({ readEnabled: true, readPath: dir });
      assert.equal(result.snapshots.length, 1);
      assert.equal(result.snapshots[0].snapshot.providerUsage?.[0].openAiCredits, undefined);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('strips an invalidated observation before snapshot publication', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-credit-publish-'));
    try {
      const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(3.5))]);
      const file = path.join(dir, 'remote-latest.json');
      let checks = 0;
      await writeMachineSnapshotToPath(file, snapshot, async () => ++checks === 1);
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.equal(saved.providerUsage[0].openAiCredits, undefined);
      assert.equal(saved.providerUsage[0].fiveHourUsedPercent, 25);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('reports a failed corrective write instead of hiding it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-credit-correction-'));
    const fsModule = require('node:fs/promises') as typeof import('node:fs/promises');
    const originalWrite = fsModule.writeFile;
    let writes = 0;
    const stub = mock.method(fsModule, 'writeFile', (async (...args: Parameters<typeof originalWrite>) => {
      if (++writes === 2) throw new Error('synthetic correction failure');
      return originalWrite(...args);
    }) as typeof originalWrite);
    try {
      const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(3.5))]);
      let checks = 0;
      await assert.rejects(writeMachineSnapshotToPath(path.join(dir, 'remote-latest.json'), snapshot, async () => ++checks < 3), /synthetic correction failure/);
    } finally {
      stub.mock.restore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('carries a synthetic observation through a skipped poll and rejects a changed revision at publication', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-credit-flow-'));
    try {
      const marker = path.join(dir, 'synthetic-marker');
      await fs.writeFile(marker, 'first');
      const before = await readAuthRevision(marker);
      const store = createCreditObservation();
      const parsed = parseCodexQuotaPayload({ rate_limit: { primary_window: { used_percent: 25 } }, credits: { balance: '488.75' } })!;
      store.observeAccount('synthetic-account');
      const live = buildAuthenticatedQuotaSuccessOutcome('codex', parsed, 200).state;
      store.complete(store.begin(), before, before, live.openAiCredits);
      const cached = mergeAuthenticatedQuotaSuccess(undefined, live);
      cached.openAiCredits = store.current(await readAuthRevision(marker), true);
      const merged = mergeLocalAndAuthenticated({ provider: 'codex' }, cached);
      assert.match(formatStatus([merged], standard).text, /488cr/);
      const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [merged]);
      await fs.writeFile(marker, 'changed-revision');
      const file = path.join(dir, 'remote-latest.json');
      await writeMachineSnapshotToPath(file, snapshot, async () => Boolean(store.current(await readAuthRevision(marker))));
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).providerUsage[0].openAiCredits, undefined);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('shows the credit suffix in compact density by default and respects an explicit opt-out', () => {
    const on = formatStatus([state(credits(450.5))], { displayMode: 'compact', statusMode: 'remaining' });
    assert.ok(on.text.endsWith(' · 450cr'), `default visibility: ${on.text}`);
    const off = formatStatus([state(credits(450.5))], options);
    assert.doesNotMatch(off.text, /\dcr/);
  });

  it('marks a stale balance with ~ in compact density instead of hiding it', () => {
    const old = { ...credits(3.25), availability: 'cached' as const, observedAtEpochMs: Date.now() - 3_600_000 };
    const result = formatStatus([state(old)], { displayMode: 'compact', statusMode: 'remaining', compactShowCredits: true });
    assert.ok(result.text.endsWith(' · ~3cr'));
    assert.deepEqual(creditLines(result.tooltip), ['Codex OpenAI credits: 3.25']);
  });

  it('renders a known balance that aged past the staleness threshold between gated polls', async () => {
    // Regression for the A1 acceptance defect: the credit observation only advances on successful
    // authenticated fetches, which are poll-gated after a success and backed off after failures
    // (refreshController), so a known balance routinely crosses the 20-minute staleness threshold
    // while the status bar keeps rendering it from the store's cached path. It must stay visible
    // with a ~ mark instead of disappearing from compact and summary density.
    const marker = path.join(os.tmpdir(), `pf-credit-gate-${process.pid}-${Date.now()}`);
    await fs.writeFile(marker, 'synthetic auth state');
    try {
      const before = await readAuthRevision(marker);
      const store = createCreditObservation();
      const parsed = parseCodexQuotaPayload({ rate_limit: { primary_window: { used_percent: 25 } }, credits: { balance: '488.75' } })!;
      store.observeAccount('synthetic-account');
      store.complete(store.begin(), before, before, parsed.openAiCredits);
      const fresh = store.current(await readAuthRevision(marker), true);
      assert.equal(fresh?.balance, 488.75, 'the completed observation is known and renderable');
      const aged = { ...fresh!, availability: 'cached' as const, observedAtEpochMs: Date.now() - 21 * 60_000 };
      const render = formatStatus([state(aged)], { displayMode: 'compact', statusMode: 'remaining', compactShowCredits: true });
      assert.ok(render.text.endsWith(' · ~488cr'), `stale known balance stays visible: ${render.text}`);
      assert.equal(creditLines(render.tooltip).length, 1);
    } finally {
      await fs.rm(marker, { force: true });
    }
  });

  it('marks an imported source balance stale consistently in summary density', () => {
    const aged = { ...credits(17.5), availability: 'cached' as const, observedAtEpochMs: Date.now() - 3_600_000 };
    const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [{ ...state(aged), fiveHour: { usedPercentage: 95 } }]);
    const remote = buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: false }], ['remote/codex'], {}, 'summary', undefined, true);
    assert.ok(!remote[0].summaryCollapsed, 'the exhausted source renders detail');
    assert.ok(remote[0].text.includes(' · ~17cr'), `at-risk summary segment carries the marked balance: ${remote[0].text}`);
  });

  it('keeps credits off collapsed summary dots and on at-risk summary segments', () => {
    const summaryOn = { displayMode: 'summary', statusMode: 'remaining', compactShowCredits: true } as const;
    const healthy = formatStatus([{ ...state(credits(450.5)), sevenDay: { usedPercentage: 25 }, fiveHour: { usedPercentage: 10 } }], summaryOn);
    assert.doesNotMatch(healthy.text, /\dcr/);
    assert.equal(healthy.text, `X ${quotaIndicatorForRemaining(75)}`);
    assert.deepEqual(creditLines(healthy.tooltip), ['Codex OpenAI credits: 450.50']);
    const atRisk = formatStatus([{ ...state(credits(450.5)), fiveHour: { usedPercentage: 95 } }], summaryOn);
    assert.ok(atRisk.text.includes(' · 450cr'));
  });

  it('shows the credit suffix on imported sources by default and applies an explicit opt-out', () => {
    const snapshot = buildMachineSnapshot({ enabled: true, machineLabel: 'remote', writePath: '' } as never, [state(credits(17.5))]);
    const on = buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: false }], ['remote/codex'], {}, 'compact');
    assert.ok(on[0].text.includes(' · 17cr'), `default imported visibility: ${on[0].text}`);
    const off = buildRemoteStatusBarItems([{ snapshot, filePath: '', stale: false }], ['remote/codex'], {}, 'compact', undefined, false);
    assert.doesNotMatch(off[0].text, /cr/);
  });

});
