import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatStatus } from '../display/format';
import { addImportedSource } from '../panel/settingsModel';
import { importedQuotaPools, sanitizeQuotaPools, type SnapshotQuotaPool } from '../snapshot/quotaPools';
import { buildDiscoveredRemoteGroups, buildSanitizedHistorySources, buildSelectedRemoteSourceProviders, readMachineSnapshots, type ValidatedSnapshot } from '../snapshot/readMachineSnapshots';
import type { PromptFuelMachineSnapshotV2 } from '../snapshot/types';
import { buildMachineSnapshot } from '../snapshot/writeMachineSnapshot';
import { buildFuelSidebarModel } from '../sidebar/fuelSidebarModel';
import { buildRemoteStatusBarItems } from '../statusBarBuild';
import type { SourceConfigEntry } from '../types';
import { readAsPromptFuel1032 } from './fixtures/snapshotReader1032';
import { createControllerHarness, type ControllerHarness } from './support/controllerHarness';
import { cliAnswer, createFakeAntigravityCli, type FakeAntigravityCli } from './support/fakeAntigravityCli';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const on = (label: string, shortLabel: string): SourceConfigEntry => ({ enabled: true, label, shortLabel, statusBar: true });
const LOCAL = { claude: on('Claude', 'C'), 'antigravity-gemini': on('AGY Gemini', 'AG'), 'antigravity-claude-gpt': on('AGY Claude/GPT', 'AC') };
const GEMINI_ID = 'DESK/antigravity-gemini';

function snapshot(overrides: Partial<PromptFuelMachineSnapshotV2> = {}): PromptFuelMachineSnapshotV2 {
  return {
    schemaVersion: 1,
    writerVersion: '1.0.32',
    generatedAtEpochMs: Date.now(),
    machineLabel: 'DESK',
    providerUsage: [{ provider: 'claude', sourceLabel: 'Claude', sevenDayUsedPercent: 10, fiveHourUsedPercent: 20, stale: false, source: 'authenticated', sourceConfidence: 'quotaState' }],
    ...overrides
  };
}

function gemini(weekly: Partial<SnapshotQuotaPool['windows'][number]> = {}, fiveHour: Partial<SnapshotQuotaPool['windows'][number]> = {}): SnapshotQuotaPool {
  const reading = { observedAtEpochMs: Date.now(), stale: false };
  return { pool: 'gemini', windows: [
    { window: '7d', usedPercent: 40, ...reading, ...weekly },
    { window: '5h', usedPercent: 25, ...reading, ...fiveHour }
  ] };
}

const imported = (pools: SnapshotQuotaPool[], stale = false): ValidatedSnapshot => ({ snapshot: snapshot({ quotaPools: pools }), filePath: 'DESK-latest.json', stale });

async function read(content: unknown) {
  const readPath = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-pools-'));
  try {
    await fs.writeFile(path.join(readPath, 'DESK-latest.json'), JSON.stringify(content));
    return await readMachineSnapshots({ readEnabled: true, readPath });
  } finally {
    await fs.rm(readPath, { recursive: true, force: true });
  }
}

async function withMachine(
  label: string,
  sources: Record<string, SourceConfigEntry>,
  run: (harness: ControllerHarness, cli: FakeAntigravityCli, folder: string, writtenPools: () => Promise<SnapshotQuotaPool[]>) => Promise<void>
): Promise<void> {
  const cli = createFakeAntigravityCli();
  const writes: Array<Promise<unknown>> = [];
  let seen = 0;
  const harness = await createControllerHarness({ settings: { sources }, modules: { ...cli.modules, './snapshot/writeMachineSnapshot': load => {
    const original = load() as typeof import('../snapshot/writeMachineSnapshot');
    return { ...original, writeMachineSnapshotIfEnabled: (...args: Parameters<typeof original.writeMachineSnapshotIfEnabled>) => {
      const write = original.writeMachineSnapshotIfEnabled(...args);
      writes.push(write);
      return write;
    } };
  } } });
  try {
    const folder = path.join(harness.root, 'shared');
    await fs.mkdir(folder);
    Object.assign(harness.settings, { 'snapshot.enabled': true, 'snapshot.path': folder, 'snapshot.machineLabel': label });
    await harness.writeClaudeCredentials({ claudeAiOauth: { accessToken: 'synthetic', expiresAt: Date.now() + 24 * HOUR } });
    harness.setReply({ status: 200, body: { five_hour: { utilization: 5, resets_at: null }, seven_day: { utilization: 10, resets_at: null } } });
    // An answer is written in the background. The file is read only after that write, because Windows cannot replace an open file.
    await run(harness, cli, folder, async () => {
      for (let attempt = 0; writes.length === seen && attempt < 1000; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.notEqual(writes.length, seen, 'the snapshot was written');
      seen = writes.length;
      await Promise.all(writes);
      return JSON.parse(await fs.readFile(path.join(folder, `${label}-latest.json`), 'utf8')).quotaPools;
    });
  } finally {
    await harness.dispose();
  }
}

describe('Antigravity pools in the shared snapshot', () => {
  it('are written beside Claude and Codex, never as one of them, and 1.0.32 still reads the file', async () => {
    await withMachine('DESK', LOCAL, async (harness, cli, folder, writtenPools) => {
      await harness.controller.refreshManually();
      assert.equal(await writtenPools(), undefined);
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.6, reset: '2090-01-01T00:00:00Z' }, '5h': { remaining: 0.75 } }, claudeGpt: { weekly: { remaining: 0.2 } } }));
      const readAt = harness.state('antigravity-gemini')?.lastUpdatedEpochMs;
      await writtenPools();
      const content = await fs.readFile(path.join(folder, 'DESK-latest.json'), 'utf8');
      const written = JSON.parse(content);
      assert.deepEqual(written.providerUsage.map((entry: { provider: string }) => entry.provider), ['claude']);
      assert.deepEqual(written.quotaPools, [
        { pool: 'gemini', windows: [
          { window: '7d', usedPercent: 40, resetAtEpochSeconds: Date.parse('2090-01-01T00:00:00Z') / 1000, observedAtEpochMs: readAt, stale: false },
          { window: '5h', usedPercent: 25, observedAtEpochMs: readAt, stale: false }
        ] },
        { pool: 'claude-gpt', windows: [{ window: '7d', usedPercent: 80, observedAtEpochMs: readAt, stale: false }] }
      ]);
      assert.deepEqual(readAsPromptFuel1032(content)?.providerUsage, written.providerUsage);

      const compact = await fs.readFile(path.join(folder, 'compact', 'DESK.usage.json'), 'utf8');
      assert.deepEqual(JSON.parse(compact).providers.map((entry: { provider: string }) => entry.provider), ['claude']);
    });
  });

  it('say which readings the latest answer did not confirm, and leave out a pool that is off', async () => {
    await withMachine('DESK', { claude: LOCAL.claude, 'antigravity-gemini': LOCAL['antigravity-gemini'] }, async (harness, cli, _folder, writtenPools) => {
      await harness.controller.refreshManually();
      await writtenPools();
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.6 }, '5h': { remaining: 0.75 } }, claudeGpt: { weekly: { remaining: 0.2 } } }));
      await writtenPools();
      harness.advance(10 * MINUTE);
      await harness.controller.refreshManually();
      await writtenPools();
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.5 } } }));
      const quotaPools = await writtenPools();
      assert.deepEqual(quotaPools.map((pool: SnapshotQuotaPool) => pool.pool), ['gemini']);
      const [weekly, fiveHour] = quotaPools[0].windows;
      assert.deepEqual([weekly.usedPercent, weekly.stale, fiveHour.usedPercent, fiveHour.stale], [50, false, 25, true]);
      assert.ok(weekly.observedAtEpochMs - fiveHour.observedAtEpochMs >= 10 * MINUTE, 'each window keeps its own time');
    });
  });

  it('are marked as old once this machine no longer counts them as current', async () => {
    await withMachine('DESK', LOCAL, async (harness, cli, _folder, writtenPools) => {
      const marked = async () => (await writtenPools())[0].windows[0].stale;
      await harness.controller.refreshManually();
      await writtenPools();
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.6 } } }));
      assert.equal(await marked(), false);
      // The next check has started but not answered yet, as when the refresh interval is long.
      harness.advance(HOUR);
      await harness.controller.refreshNow({ trigger: 'timer' });
      assert.equal(await marked(), true);
      await cli.answer(cliAnswer({ gemini: { weekly: { remaining: 0.5 } } }));
      assert.equal(await marked(), false);
    });
  });

  it('are shown on another machine, which never passes them on as its own', async () => {
    await withMachine('LAPTOP', { claude: LOCAL.claude, [GEMINI_ID]: on('Desk Gemini', 'DG') }, async (harness, _cli, folder) => {
      await fs.writeFile(path.join(folder, 'DESK-latest.json'), JSON.stringify(snapshot({ generatedAtEpochMs: harness.now(), quotaPools: [gemini(), { ...gemini(), pool: 'claude-gpt' }] })));
      await harness.controller.refreshManually();
      assert.match(harness.status.text, /Desk Gemini .*60%.*75%/);
      assert.deepEqual(harness.controller.getLatestUsageState().importedSources.map(source => source.id), ['DESK/claude', GEMINI_ID, 'DESK/antigravity-claude-gpt']);
      const own = await fs.readFile(path.join(folder, 'LAPTOP-latest.json'), 'utf8');
      assert.equal(JSON.parse(own).quotaPools, undefined);

      // An older PromptFuel writing under the same label leaves the list out until the newer one writes again.
      await fs.writeFile(path.join(folder, 'DESK-latest.json'), JSON.stringify(snapshot({ generatedAtEpochMs: harness.now() })));
      await harness.controller.refreshManually();
      assert.doesNotMatch(harness.status.text, /Desk Gemini/);
      assert.deepEqual(harness.controller.getLatestUsageState().importedSources.map(source => source.id), ['DESK/claude']);
    });
  });
});

describe('a window the account does not have', () => {
  it('is named in the snapshot, so another machine does not report it as missing', async () => {
    const config = { enabled: true, machineLabel: 'DESK', path: '' };
    const state = (observation: 'unsupported' | 'disabled' | 'absent') => ({
      provider: 'codex' as const, sevenDay: { usedPercentage: 30, sourceKind: 'authenticated' as const },
      authenticatedWindows: { sevenDay: { observation: 'valid' as const, availability: 'live' as const }, fiveHour: { observation, availability: 'unavailable' as const } }
    });
    const text = async (written: PromptFuelMachineSnapshotV2) => {
      const { snapshots } = await read(written);
      return buildRemoteStatusBarItems(snapshots, ['DESK/codex'], {}, 'compact', { 'DESK/codex': on('Desk Codex', 'DX') })[0].text;
    };
    for (const observation of ['unsupported', 'disabled'] as const) {
      const written = buildMachineSnapshot(config, [state(observation)]);
      assert.deepEqual(written.providerUsage?.[0].notOfferedWindows, ['5h']);
      assert.ok(readAsPromptFuel1032(JSON.stringify(written)), '1.0.32 ignores the field');
      assert.match(await text(written), /^DX \S+70%$/);
    }
    const absent = buildMachineSnapshot(config, [state('absent')]);
    assert.equal(absent.providerUsage?.[0].notOfferedWindows, undefined);
    assert.match(await text(absent), /5h \?$/);
    (absent.providerUsage![0] as { notOfferedWindows: unknown }).notOfferedWindows = '5h';
    assert.match(await text(absent), /5h \?$/, 'a malformed list says nothing');
  });
});

describe('reading Antigravity pools', () => {
  it('drops a pool it cannot trust and keeps the rest of the snapshot', async () => {
    const good = { ...gemini(), pool: 'claude-gpt' };
    const broken: Record<string, unknown> = {
      'no windows': { pool: 'gemini', windows: [] },
      'windows not a list': { pool: 'gemini', windows: 'x' },
      'percentage above 100': gemini({ usedPercent: 101 }),
      'negative percentage': gemini({ usedPercent: -1 }),
      'percentage as text': gemini({ usedPercent: '40' as unknown as number }),
      'no observation time': gemini({ observedAtEpochMs: undefined }),
      'impossible observation time': gemini({ observedAtEpochMs: 1e300 }),
      'impossible reset time': gemini({ resetAtEpochSeconds: 1e300 }),
      'stale is not a flag': gemini({ stale: 'no' as unknown as boolean }),
      'unknown pool': { ...gemini(), pool: 'mystery' },
      'not an object': null
    };
    for (const [name, pool] of Object.entries(broken)) {
      const { snapshots: [entry], errors } = await read({ ...snapshot(), quotaPools: [pool, good] });
      assert.deepEqual(errors, [], name);
      assert.equal(entry.snapshot.providerUsage?.length, 1, name);
      assert.deepEqual(entry.snapshot.quotaPools?.map(item => item.pool), ['claude-gpt'], name);
    }
    const { snapshots: [entry] } = await read({ ...snapshot(), quotaPools: { pool: 'gemini' } });
    assert.equal(entry.snapshot.quotaPools, undefined);
    assert.equal(entry.snapshot.providerUsage?.length, 1);
  });

  it('copies only the fields it knows, and ignores a window it does not know', () => {
    const extra = { ...gemini(), account: 'someone', windows: [{ ...gemini().windows[0], note: 'x' }, { window: '30d', usedPercent: 'later' }] };
    const [pool] = sanitizeQuotaPools([extra, gemini({ usedPercent: 99 })]);
    assert.deepEqual(Object.keys(pool), ['pool', 'windows']);
    assert.equal(pool.windows.length, 1);
    assert.deepEqual(Object.keys(pool.windows[0]).sort(), ['observedAtEpochMs', 'stale', 'usedPercent', 'window']);
    assert.equal(pool.windows[0].usedPercent, 40, 'the first entry for a pool counts');
  });

  it('judges each window by its own time, whatever the age of the file', () => {
    const now = Date.now();
    const stale = (pool: SnapshotQuotaPool, fileStale = false) => {
      const [{ sevenDay, fiveHour, stale: all }] = importedQuotaPools(imported([pool], fileStale), now);
      return [sevenDay?.stale, fiveHour?.stale, all];
    };
    assert.deepEqual(stale(gemini()), [false, false, false]);
    assert.deepEqual(stale(gemini({ observedAtEpochMs: now - 3 * HOUR })), [true, false, false]);
    assert.deepEqual(stale(gemini({}, { stale: true })), [false, true, false]);
    assert.deepEqual(stale(gemini({}, { resetAtEpochSeconds: now / 1000 - 1 })), [false, true, false], 'a passed reset is not a refill');
    assert.deepEqual(stale(gemini({ observedAtEpochMs: now + HOUR })), [true, false, false], 'a time in the future proves nothing');
    assert.deepEqual(stale(gemini(), true), [true, true, true]);
  });
});

describe('showing imported Antigravity pools', () => {
  const sources = { [GEMINI_ID]: on('Desk Gemini', 'DG') };
  const show = (pool: SnapshotQuotaPool, density: 'standard' | 'compact' | 'summary') =>
    buildRemoteStatusBarItems([imported([pool])], [GEMINI_ID], {}, density, sources)[0];

  it('marks only the old window, in the status bar and the tooltip', () => {
    const pool = gemini({}, { observedAtEpochMs: Date.now() - 3 * HOUR, stale: true });
    const item = show(pool, 'compact');
    assert.match(item.text, /^DG \S*60% · \S*75%~$/);
    // Marked by the other machine although it is recent, so the mark cannot come from its age.
    assert.equal(show(gemini({}, { stale: true }), 'compact').tooltip.match(/~/g)?.length, 1);
    const { tooltip } = formatStatus([], { displayMode: 'compact', statusMode: 'remaining', normalizedSources: sources }, [item]);
    assert.match(tooltip, /\| Desk Gemini \| 7d \|[^|]*\| \*\*60%\*\*/);
    assert.match(tooltip, /\| Desk Gemini \| 5h \|[^|]*\| \*\*75%~\*\*/);
    assert.match(tooltip, /Updated: Desk Gemini just now \(5h 3h ?0?0?m? ago\)/);
    assert.match(show(pool, 'summary').text, /%~$/, 'a source with an old window never collapses to a healthy dot');
  });

  it('says that a window is missing instead of calling the pool healthy', () => {
    const weeklyOnly = { ...gemini(), windows: gemini().windows.slice(0, 1) };
    assert.match(show(weeklyOnly, 'summary').text, /60% · 5h missing$/);
    assert.match(show(gemini(), 'summary').text, /^DG \S+$/);
  });

  it('appears in the dashboard and sidebar with a readable name, and adds no history', () => {
    const entry = imported([gemini({}, { stale: true })]);
    const [selected] = buildSelectedRemoteSourceProviders([entry], new Set([GEMINI_ID]), {});
    assert.equal(selected.label, 'AGY Gemini DESK');
    assert.deepEqual(selected.windows.map(window => [window.key, window.remainingPercent, window.health]), [['sevenDay', 60, undefined], ['fiveHour', 75, 'stale']]);
    assert.equal(buildFuelSidebarModel([selected]).sources[0].id, GEMINI_ID);
    const [group] = buildDiscoveredRemoteGroups([entry], false);
    assert.deepEqual(group.providers.map(provider => provider.label), ['Claude', 'AGY Gemini']);
    assert.deepEqual(buildSanitizedHistorySources([entry]).map(source => source.provider), ['claude']);
  });

  it('can be added on the settings page, with a short label of its own', () => {
    const added = addImportedSource({ claude: LOCAL.claude }, GEMINI_ID);
    assert.equal(added?.[GEMINI_ID]?.shortLabel, 'DAG');
    assert.equal(addImportedSource({ claude: LOCAL.claude }, 'DESK/openai'), undefined);
  });
});
