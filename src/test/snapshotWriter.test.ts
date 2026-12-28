import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ProviderUsageState } from '../types';
import {
  buildMachineSnapshot,
  writeMachineSnapshotToPath,
  writeMachineSnapshotIfEnabled,
  isMachineSnapshotPayload
} from '../snapshot/writeMachineSnapshot';
import {
  cleanupSnapshotFiles,
  createSnapshotTempFilePath,
  isOwnedSnapshotTempFileName
} from '../snapshot/cleanupSnapshotFiles';
import { writeSnapshotHistoryArchives } from '../snapshot/historyArchive';
import { readMachineSnapshots } from '../snapshot/readMachineSnapshots';
import { SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION, SNAPSHOT_SCHEMA_V1 } from '../snapshot/types';
import { isMeterSelected } from '../display/meterVisibility';

let tmpDir: string;

const REMOVED_PROVIDER_FIELDS = ['model', 'resetAtEpochSeconds', 'windowResetMeta', 'todaySummary', 'modelContribution'];
const EXPECTED_PROVIDER_FIELDS = [
  'provider',
  'sourceLabel',
  'fiveHourUsedPercent',
  'sevenDayUsedPercent',
  'fiveHourResetAtEpochSeconds',
  'sevenDayResetAtEpochSeconds',
  'meters',
  'lastUpdatedEpochMs',
  'stale',
  'source',
  'sourceConfidence',
  'historyBuckets'
];

function mockState(overrides: Partial<ProviderUsageState> = {}): ProviderUsageState {
  return {
    provider: 'claude',
    fiveHour: { usedPercentage: 42, resetsAtEpochSeconds: 1_800_000_000, sourceKind: 'authenticated' },
    sevenDay: { usedPercentage: 65, resetsAtEpochSeconds: 1_900_000_000, sourceKind: 'authenticated' },
    model: 'claude-sonnet-4-20250514',
    lastUpdatedEpochMs: Date.now(),
    stale: false,
    authenticatedStatus: 'success',
    ...overrides
  };
}

function mockStateWithTracing(overrides: Partial<ProviderUsageState> = {}): ProviderUsageState {
  return {
    ...mockState(),
    tracing: {
      totalInputTokens: 12000,
      totalOutputTokens: 8000,
      totalCachedInputTokens: 3000,
      totalReasoningOutputTokens: 2000,
      totalTokens: 23000,
      totalCostUsd: 0.125
    },
    ...overrides
  };
}

function assertRemovedProviderFieldsAbsent(provider: Record<string, unknown>): void {
  for (const field of REMOVED_PROVIDER_FIELDS) {
    assert.equal(provider[field], undefined, `${field} must not be emitted`);
  }
}

function assertArchiveSchemaCanonical(archive: any): void {
  assert.deepEqual(Object.keys(archive).sort(), [
    'archiveSchemaVersion',
    'generatedAtEpochMs',
    'machineLabel',
    'month',
    'providers',
    'schemaVersion',
    'writerVersion'
  ].sort());
  assert.equal(archive.schemaVersion, SNAPSHOT_SCHEMA_V1);
  assert.equal(archive.archiveSchemaVersion, SNAPSHOT_HISTORY_ARCHIVE_SCHEMA_VERSION);
  assert.equal(typeof archive.writerVersion, 'string');
  assert.ok(archive.writerVersion);

  for (const provider of archive.providers) {
    assert.deepEqual(Object.keys(provider).sort(), ['historyBuckets', 'provider'].sort());
    assert.equal(provider.model, undefined, 'archive provider must not include last-used model');
    assert.equal(provider.todaySummary, undefined);
    assert.equal(provider.modelContribution, undefined);
    assert.equal(provider.resetAtEpochSeconds, undefined);
    assert.equal(provider.windowResetMeta, undefined);
    for (const bucket of provider.historyBuckets) {
      assert.equal(bucket.todaySummary, undefined);
      assert.equal(bucket.modelContribution, undefined);
      assert.equal(bucket.resetAtEpochSeconds, undefined);
      assert.equal(bucket.windowResetMeta, undefined);
      assert.equal(bucket.model, undefined, 'bucket must not include top-level last-used model');
    }
  }

  const json = JSON.stringify(archive);
  for (const field of ['todaySummary', 'modelContribution', 'resetAtEpochSeconds', 'windowResetMeta', 'providerUsage', 'fiveHourUsedPercent', 'sevenDayUsedPercent', 'lastUpdatedEpochMs']) {
    assert.ok(!json.includes(`"${field}"`), `${field} must not appear in archive`);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeFileWithMtime(filePath: string, content: string, mtimeMs: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf-8');
  const time = new Date(mtimeMs);
  await fs.utimes(filePath, time, time);
}

describe('snapshotWriter', () => {
  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-snapshot-test-'));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('buildMachineSnapshot', () => {
    it('builds the current provider schema with direct reset fields only', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState()]
      );

      assert.equal(snap.schemaVersion, SNAPSHOT_SCHEMA_V1);
      assert.equal(snap.machineLabel, 'desktop');
      assert.equal(typeof snap.generatedAtEpochMs, 'number');
      assert.ok(snap.providerUsage);
      const provider = snap.providerUsage[0] as unknown as Record<string, unknown>;
      assert.equal(provider.provider, 'claude');
      assert.equal(provider.fiveHourUsedPercent, 42);
      assert.equal(provider.sevenDayUsedPercent, 65);
      assert.equal(provider.fiveHourResetAtEpochSeconds, 1_800_000_000);
      assert.equal(provider.sevenDayResetAtEpochSeconds, 1_900_000_000);
      assert.equal(provider.source, 'authenticated');
      assert.equal(provider.sourceConfidence, 'quotaState');
      assert.equal(provider.stale, false);
      assertRemovedProviderFieldsAbsent(provider);
      for (const key of Object.keys(provider)) {
        assert.ok(EXPECTED_PROVIDER_FIELDS.includes(key), `provider field "${key}" is not allowlisted`);
      }
    });

    it('preserves optional generic meters in provider snapshots', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState({
          meters: [{
            id: 'fake-scoped-meter',
            label: 'preview 1d',
            scope: 'model',
            windowSeconds: 86_400,
            window: { usedPercentage: 18, resetsAtEpochSeconds: 1_810_000_000 },
            temporary: true
          }]
        })]
      );

      const meter = snap.providerUsage?.[0]?.meters?.[0];
      assert.ok(meter);
      assert.equal(meter?.id, 'fake-scoped-meter');
      assert.equal(meter?.label, 'preview 1d');
      assert.equal(meter?.scope, 'model');
      assert.equal(meter?.windowSeconds, 86_400);
      assert.equal(meter?.usedPercent, 18);
      assert.equal(meter?.resetAtEpochSeconds, 1_810_000_000);
      assert.equal(meter?.temporary, true);
    });
    it('emits only the safe machine label', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'workstation', path: '' },
        [mockState()]
      );
      assert.equal(snap.machineLabel, 'workstation');
    });

    it('omits providerUsage when no providers have quota data', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState({ fiveHour: undefined, sevenDay: undefined, meters: undefined })]
      );
      assert.equal(snap.providerUsage, undefined);
    });

    it('handles codex provider', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState({ provider: 'codex' })]
      );
      assert.equal(snap.providerUsage?.[0]?.provider, 'codex');
    });
  });

  describe('historyBuckets payload', () => {
    it('always emits historyBuckets when tracing data is available', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockStateWithTracing()]
      );
      const provider = snap.providerUsage?.[0] as unknown as Record<string, unknown>;
      const buckets = snap.providerUsage?.[0]?.historyBuckets;
      assert.ok(buckets, 'historyBuckets must be present when tracing is available');
      assert.equal(buckets.length, 1);
      assert.match(buckets[0].dateKey, /^\d{4}-\d{2}-\d{2}$/);
      // totalCachedInputTokens (3000) is a Codex-style subset of totalInputTokens (12000), so it maps to
      // cache-read and inputTokens is the derived uncached remainder (12000 - 3000), not the raw total.
      assert.equal(buckets[0].inputTokens, 9000);
      assert.equal(buckets[0].outputTokens, 8000);
      assert.equal(buckets[0].cacheReadTokens, 3000);
      assert.equal(buckets[0].cacheCreationTokens, undefined);
      assert.equal(buckets[0].reasoningOutputTokens, 2000);
      assertRemovedProviderFieldsAbsent(provider);
    });

    it('does not promote Codex tracing tokens into a dated historyBuckets entry (no turn/model evidence)', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockStateWithTracing({ provider: 'codex' })]
      );
      const buckets = snap.providerUsage?.[0]?.historyBuckets;
      assert.ok(buckets, 'a today-only placeholder bucket is still present');
      assert.equal(buckets.length, 1);
      assert.match(buckets[0].dateKey, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(buckets[0].inputTokens, undefined, 'Codex tracing must not seed a token-bearing correlated-history bucket');
      assert.equal(buckets[0].outputTokens, undefined);
      assert.equal(buckets[0].cacheReadTokens, undefined);
      assert.equal(buckets[0].turns, undefined);
      assert.equal(buckets[0].models, undefined);
    });

    it('exports scanner history bucket models with component fields and no derived token fields', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockStateWithTracing()],
        undefined,
        {
          claude: {
            buckets: [{
              dateKey: '2026-05-18',
              inputTokens: 1000,
              outputTokens: 500,
              cacheCreationTokens: 250,
              cacheReadTokens: 100,
              messages: 2,
              turns: 1,
              modelUsage: [{
                model: 'claude-sonnet-4-20250514',
                totalTokens: 1850,
                inputTokens: 1000,
                outputTokens: 500,
                cacheCreationTokens: 250,
                cacheReadTokens: 100,
                reasoningOutputTokens: 75,
                assistantMessages: 2,
                turns: 1
              }]
            }]
          }
        }
      );

      const model = snap.providerUsage?.[0]?.historyBuckets?.[0]?.models?.[0] as unknown as Record<string, unknown>;
      assert.equal(model.model, 'claude-sonnet-4-20250514');
      assert.equal(model.inputTokens, 1000);
      assert.equal(model.outputTokens, 500);
      assert.equal(model.cacheCreationTokens, 250);
      assert.equal(model.cacheReadTokens, 100);
      assert.equal(model.reasoningOutputTokens, 75);
      assert.equal(model.messages, 2);
      assert.equal(model.turns, 1);
      assert.equal(model.tokens, undefined, 'bucket model tokens must not be emitted');
      assert.equal(model.windowDays, undefined, 'bucket model windowDays must not be emitted');
    });

    it('historyBuckets contains a bare today marker when no tracing or history data exists', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState()]
      );
      const buckets = snap.providerUsage?.[0]?.historyBuckets;
      assert.ok(Array.isArray(buckets) && buckets.length === 1, 'historyBuckets must contain exactly one entry');
      const today = new Date();
      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      assert.equal(buckets![0].dateKey, todayKey, 'sole bucket must be today');
      assert.equal(buckets![0].inputTokens, undefined, 'bare today bucket has no token fields');
    });
  });

  describe('forbidden-field serialization', () => {
    it('serialized snapshot omits private/runtime fields and removed schema fields', () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockStateWithTracing({
          sessionId: 'sess_abc123',
          workspace: 'D:\\secret\\project',
          source: 'raw statusLine path D:\\data',
          lastRequestId: 'req_xyz',
          lastUsageTimestamp: '2026-01-01T00:00:00Z',
          lastEntrypoint: 'some-entrypoint',
          error: 'some error detail',
          authenticatedError: 'detailed auth error'
        })]
      );
      const json = JSON.stringify(snap);

      assert.ok(!json.includes('sessionId'), 'sessionId must be absent');
      assert.ok(!json.includes('D:\\\\secret'), 'raw workspace paths must be absent');
      assert.ok(!json.includes('"token"'), 'token field must be absent');
      assert.ok(!json.includes('apiKey'), 'apiKey must be absent');
      assert.ok(!json.includes('credentials'), 'credentials must be absent');
      assert.ok(!json.includes('authHeader'), 'authHeader must be absent');
      assert.ok(!json.includes('"prompt"'), 'prompt field must be absent');
      assert.ok(!json.includes('"response"'), 'response field must be absent');
      assert.ok(!json.includes('"transcript"'), 'transcript field must be absent');
      assert.ok(!json.includes('lastRequestId'), 'lastRequestId must be absent');
      assert.ok(!json.includes('lastUsageTimestamp'), 'lastUsageTimestamp must be absent');
      assert.ok(!json.includes('lastEntrypoint'), 'lastEntrypoint must be absent');
      assert.ok(!json.includes('sess_'), 'credential-derived identifiers must be absent');
      for (const field of REMOVED_PROVIDER_FIELDS) {
        assert.ok(!json.includes(`"${field}"`), `${field} must be absent`);
      }
    });
  });

  describe('writeMachineSnapshotToPath', () => {
    it('preserves a pre-existing staging file on exclusive-create failure', async () => {
      const target = path.join(tmpDir, 'collision-latest.json');
      const temp = createSnapshotTempFilePath(target, { nowEpochMs: 123, nonce: '01010101' });
      await fs.writeFile(temp, 'original');
      const clock = mock.method(Date, 'now', () => 123);
      const random = mock.method(require('node:crypto'), 'randomBytes', () => Buffer.alloc(4, 1));
      try {
        const snap = buildMachineSnapshot({ enabled: true, machineLabel: 'collision', path: '' }, [mockState()]);
        await assert.rejects(writeMachineSnapshotToPath(target, snap), { code: 'EEXIST' });
        assert.equal(await fs.readFile(temp, 'utf-8'), 'original');
      } finally {
        clock.mock.restore();
        random.mock.restore();
      }
    });

    it('rejects an archive junction before creating a machine directory outside the root', async () => {
      const root = path.join(tmpDir, 'archive-root');
      const outside = path.join(tmpDir, 'archive-outside');
      await fs.mkdir(root);
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(root, 'archive'), process.platform === 'win32' ? 'junction' : 'dir');
      const snap = buildMachineSnapshot({ enabled: true, machineLabel: 'desktop', path: '' }, [mockState()]);
      snap.providerUsage![0].historyBuckets = [{ dateKey: '2026-05-01', inputTokens: 100 }];
      await assert.rejects(writeSnapshotHistoryArchives(root, snap, 'desktop'), /symbolic link directory/);
      assert.deepEqual(await fs.readdir(outside), []);
    });

    it('writes valid JSON to the given path', async () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState()]
      );
      const filePath = path.join(tmpDir, 'test-latest.json');
      await writeMachineSnapshotToPath(filePath, snap);

      const content = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(content);
      assert.equal(parsed.machineLabel, 'desktop');
    });

    it('uses atomic write: no temp files remain', async () => {
      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState()]
      );
      const dir = path.join(tmpDir, 'atomic');
      const filePath = path.join(dir, 'atomic-latest.json');
      await writeMachineSnapshotToPath(filePath, snap);

      const files = await fs.readdir(dir);
      const tmpFiles = files.filter(f => f.includes('.tmp.') || f.startsWith('.promptfuel-tmp.'));
      assert.equal(tmpFiles.length, 0);
    });

    it('retains a generic meter in the written and re-read payload even though the active policy hides it', async () => {
      const hiddenMeter = {
        id: 'nimbus-quill',
        label: 'Nimbus Quill',
        scope: 'model' as const,
        window: { usedPercentage: 12, resetsAtEpochSeconds: 1_810_000_000 }
      };
      // The default policy (empty visibleUsageMeters) hides this generic meter at display time.
      assert.equal(isMeterSelected(hiddenMeter), false);

      const snap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState({ meters: [hiddenMeter] })]
      );
      const dir = path.join(tmpDir, 'retention');
      const filePath = path.join(dir, 'retention-latest.json');
      await writeMachineSnapshotToPath(filePath, snap);

      const result = await readMachineSnapshots({ readEnabled: true, readPath: dir });
      assert.equal(result.errors.length, 0);
      const readMeter = result.snapshots[0]?.snapshot.providerUsage?.[0]?.meters?.[0];

      assert.ok(readMeter, 'hidden generic meter must still be present in the written and re-read snapshot');
      assert.equal(readMeter?.id, 'nimbus-quill');
      assert.equal(readMeter?.usedPercent, 12);
    });
  });

  describe('cleanupSnapshotFiles', () => {
    it('deletes expired owned snapshot temp files while preserving fresh owned temp files and real JSON', async () => {
      const now = Date.UTC(2026, 5, 4, 12, 0, 0);
      const root = path.join(tmpDir, 'cleanup-temp');
      const oldOwnedTemp = createSnapshotTempFilePath(path.join(root, 'desktop-latest.json'), { pid: 123, nowEpochMs: 1, nonce: 'a1b2c3d4' });
      const freshOwnedTemp = createSnapshotTempFilePath(path.join(root, 'desktop-latest.json'), { pid: 123, nowEpochMs: 2, nonce: 'b2c3d4e5' });
      const realJson = path.join(root, 'desktop-latest.json');
      const unrelatedTemp = path.join(root, 'notes.txt.tmp.123');

      await writeFileWithMtime(oldOwnedTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(freshOwnedTemp, '{}', now - 23 * 60 * 60 * 1000);
      await writeFileWithMtime(realJson, '{}', now - 30 * 24 * 60 * 60 * 1000);
      await writeFileWithMtime(unrelatedTemp, '{}', now - 30 * 24 * 60 * 60 * 1000);

      const result = await cleanupSnapshotFiles(root, { nowEpochMs: now });

      assert.deepEqual(result.deleted, [oldOwnedTemp]);
      assert.equal(await pathExists(oldOwnedTemp), false);
      assert.equal(await pathExists(freshOwnedTemp), true);
      assert.equal(await pathExists(realJson), true);
      assert.equal(await pathExists(unrelatedTemp), true);
    });

    it('preserves unrelated backups, unrelated temp files, user backups, and ambiguous legacy temp/backup files', async () => {
      const now = Date.UTC(2026, 5, 4, 12, 0, 0);
      const root = path.join(tmpDir, 'cleanup-preserve-unowned');
      const archiveDir = path.join(root, 'archive', 'desktop');
      const compactDir = path.join(root, 'compact');
      const preserved = [
        path.join(root, 'other.json.bak'),
        path.join(root, 'unrelated.json.tmp.extra'),
        path.join(root, 'desktop-latest.json.bak'),
        path.join(root, '2026-05.json.bak'),
        path.join(root, 'desktop-latest.json.tmp.123.1'),
        path.join(root, '.promptfuel-tmp.other.json.123.1.a1b2c3d4'),
        path.join(root, '.promptfuel-tmp.2026-05.json.123.1.a1b2c3d4'),
        path.join(archiveDir, '2026-05.json.bak'),
        path.join(archiveDir, '2026-05.json.tmp.123.1'),
        path.join(archiveDir, 'other.json.bak'),
        path.join(archiveDir, '.promptfuel-tmp.desktop-latest.json.123.1.a1b2c3d4'),
        path.join(compactDir, 'desktop.usage.json.bak'),
        path.join(compactDir, 'desktop.usage.json.tmp.123.1'),
        path.join(compactDir, 'other.json.tmp.extra')
      ];

      for (const filePath of preserved) {
        await writeFileWithMtime(filePath, '{"keep":true}', now - 30 * 24 * 60 * 60 * 1000);
      }

      const result = await cleanupSnapshotFiles(root, { nowEpochMs: now });

      assert.deepEqual(result.deleted, []);
      for (const filePath of preserved) {
        assert.equal(await pathExists(filePath), true, `expected unowned or ambiguous file to be preserved: ${filePath}`);
      }
    });

    it('cleans expired owned temp files in archive and compact folders while preserving active artifacts and nested legacy dirs', async () => {
      const now = Date.UTC(2026, 5, 4, 12, 0, 0);
      const root = path.join(tmpDir, 'cleanup-archive');
      const machineArchiveDir = path.join(root, 'archive', 'desktop');
      const yearArchiveDir = path.join(machineArchiveDir, '2026');
      const compactDir = path.join(root, 'compact');
      const archiveTemp = createSnapshotTempFilePath(path.join(machineArchiveDir, '2026-05.json'), { pid: 123, nowEpochMs: 1, nonce: '11223344' });
      const compactTemp = createSnapshotTempFilePath(path.join(compactDir, 'desktop.usage.json'), { pid: 123, nowEpochMs: 1, nonce: '55667788' });
      const nestedLegacyTemp = path.join(yearArchiveDir, '2026-06.json.tmp.123.2');
      const archiveJson = path.join(machineArchiveDir, '2026-05.json');
      const compactJson = path.join(compactDir, 'desktop.usage.json');

      await writeFileWithMtime(archiveTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(compactTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(nestedLegacyTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(archiveJson, '{}', now - 30 * 24 * 60 * 60 * 1000);
      await writeFileWithMtime(compactJson, '{}', now - 30 * 24 * 60 * 60 * 1000);

      const result = await cleanupSnapshotFiles(root, { nowEpochMs: now });

      assert.ok(result.deleted.includes(archiveTemp));
      assert.ok(result.deleted.includes(compactTemp));
      assert.equal(await pathExists(archiveTemp), false);
      assert.equal(await pathExists(compactTemp), false);
      assert.equal(await pathExists(nestedLegacyTemp), true);
      assert.equal(await pathExists(archiveJson), true);
      assert.equal(await pathExists(compactJson), true);
    });

    it('validates owned temp filenames strictly by directory role', () => {
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.desktop-latest.json.10.20.deadbeef', 'root'), true);
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.desktop-latest.json.10.20.DEADBEEF', 'root'), false);
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.2026-05.json.10.20.deadbeef', 'root'), false);
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.2026-05.json.10.20.deadbeef', 'archive'), true);
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.2026-13.json.10.20.deadbeef', 'archive'), false);
      assert.equal(isOwnedSnapshotTempFileName('.promptfuel-tmp.desktop.usage.json.10.20.deadbeef', 'compact'), true);
      assert.equal(isOwnedSnapshotTempFileName('desktop-latest.json.tmp.10.20', 'root'), false);
      assert.equal(isOwnedSnapshotTempFileName('other.json.bak', 'root'), false);
    });

    it('refuses symlinked roots, symlinked subdirectories, and symlinked candidate files', async () => {
      const now = Date.UTC(2026, 5, 4, 12, 0, 0);
      const outsideDir = path.join(tmpDir, 'cleanup-outside');
      const realRoot = path.join(tmpDir, 'cleanup-symlink-root');
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.mkdir(realRoot, { recursive: true });

      const outsideOwnedName = createSnapshotTempFilePath(path.join(outsideDir, '2026-05.json'), { pid: 1, nowEpochMs: 1, nonce: 'abcdef01' });
      const outsideVictimFile = path.join(outsideDir, 'important.json');
      await writeFileWithMtime(outsideOwnedName, '{}', now - 48 * 60 * 60 * 1000);
      await writeFileWithMtime(outsideVictimFile, '{"secret":false}', now - 48 * 60 * 60 * 1000);

      const archiveLink = path.join(realRoot, 'archive');
      const fileLink = createSnapshotTempFilePath(path.join(realRoot, 'desktop-latest.json'), { pid: 1, nowEpochMs: 1, nonce: 'abcdef02' });
      const rootLink = path.join(tmpDir, 'cleanup-root-link');
      try {
        await fs.symlink(outsideDir, archiveLink, 'dir');
        await fs.symlink(outsideVictimFile, fileLink, 'file');
        await fs.symlink(realRoot, rootLink, 'dir');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          return;
        }
        throw err;
      }

      const viaRootLink = await cleanupSnapshotFiles(rootLink, { nowEpochMs: now });
      assert.deepEqual(viaRootLink.deleted, []);

      const viaRealRoot = await cleanupSnapshotFiles(realRoot, { nowEpochMs: now });
      assert.deepEqual(viaRealRoot.deleted, []);
      assert.equal(await pathExists(outsideOwnedName), true);
      assert.equal(await pathExists(outsideVictimFile), true);
    });
  });

  describe('writeMachineSnapshotIfEnabled', () => {
    it('does not write or clean up when disabled', async () => {
      const stateDir = path.join(tmpDir, 'disabled-test');
      const syncDir = path.join(tmpDir, 'disabled-sync');
      const expiredOwned = createSnapshotTempFilePath(path.join(syncDir, 'desktop-latest.json'), { pid: 1, nowEpochMs: 1, nonce: '12345678' });
      await writeFileWithMtime(expiredOwned, '{}', Date.now() - 48 * 60 * 60 * 1000);
      await writeMachineSnapshotIfEnabled(
        { enabled: false, machineLabel: 'desktop', path: syncDir },
        stateDir,
        [mockState()]
      );
      const snapPath = path.join(stateDir, 'snapshots', 'desktop-latest.json');
      await assert.rejects(() => fs.access(snapPath));
      assert.equal(await pathExists(expiredOwned), true);
    });

    it('writes to stateDirectory/snapshots and syncPath when enabled', async () => {
      const stateDir = path.join(tmpDir, 'sync-state');
      const syncDir = path.join(tmpDir, 'sync-target');
      await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'desktop', path: syncDir },
        stateDir,
        [mockState()]
      );

      const localPath = path.join(stateDir, 'snapshots', 'desktop-latest.json');
      const syncPath = path.join(syncDir, 'desktop-latest.json');
      const localContent = JSON.parse(await fs.readFile(localPath, 'utf-8'));
      const syncContent = JSON.parse(await fs.readFile(syncPath, 'utf-8'));
      assert.equal(localContent.machineLabel, 'desktop');
      assert.equal(syncContent.machineLabel, 'desktop');
    });

    it('cleans stale owned temp files in state and sync snapshot roots before writing while leaving unrelated backups intact', async () => {
      const now = Date.now();
      const stateDir = path.join(tmpDir, 'writer-cleanup-state');
      const syncDir = path.join(tmpDir, 'writer-cleanup-sync');
      const localStaleTemp = createSnapshotTempFilePath(path.join(stateDir, 'snapshots', 'desktop-latest.json'), { pid: 123, nowEpochMs: 1, nonce: 'aaaa1111' });
      const syncStaleTemp = createSnapshotTempFilePath(path.join(syncDir, 'desktop-latest.json'), { pid: 123, nowEpochMs: 2, nonce: 'bbbb2222' });
      const syncUnrelatedBackup = path.join(syncDir, 'other.json.bak');
      const syncLegacyTemp = path.join(syncDir, 'unrelated.json.tmp.extra');

      await writeFileWithMtime(localStaleTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(syncStaleTemp, '{}', now - 25 * 60 * 60 * 1000);
      await writeFileWithMtime(syncUnrelatedBackup, '{"user":1}', now - 30 * 24 * 60 * 60 * 1000);
      await writeFileWithMtime(syncLegacyTemp, '{"other":1}', now - 30 * 24 * 60 * 60 * 1000);

      await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'desktop', path: syncDir },
        stateDir,
        [mockState()]
      );

      assert.equal(await pathExists(localStaleTemp), false);
      assert.equal(await pathExists(syncStaleTemp), false);
      assert.equal(await pathExists(syncUnrelatedBackup), true);
      assert.equal(await pathExists(syncLegacyTemp), true);
      assert.equal(await pathExists(path.join(stateDir, 'snapshots', 'desktop-latest.json')), true);
      assert.equal(await pathExists(path.join(syncDir, 'desktop-latest.json')), true);
    });

    it('skips unsafe export destinations without deleting files while still writing internal snapshots', async () => {
      const stateDir = path.join(tmpDir, 'unsafe-dest-state');
      for (const badPath of ['relative-snapshots', './nested', `${tmpDir}${path.sep}a${path.sep}..${path.sep}b`, '~', os.homedir(), os.tmpdir(), path.parse(tmpDir).root]) {
        const diagnostics = await writeMachineSnapshotIfEnabled(
          { enabled: true, machineLabel: 'desktop', path: badPath },
          stateDir,
          [mockState()]
        );
        assert.ok(diagnostics.some(d => d.includes('Snapshot export skipped')), `expected diagnostic for unsafe path ${badPath}`);
      }
      assert.equal(await pathExists(path.join(stateDir, 'snapshots', 'desktop-latest.json')), true);
    });

    it('preserves existing snapshot and unrelated files when a write fails mid-flight', async () => {
      const dir = path.join(tmpDir, 'write-failure-safety');
      const target = path.join(dir, 'desktop-latest.json');
      const unrelated = path.join(dir, 'other.json.bak');
      await writeFileWithMtime(target, '{"prior":true}', Date.now() - 10_000);
      await writeFileWithMtime(unrelated, '{"backup":true}', Date.now() - 10 * 24 * 60 * 60 * 1000);

      const creditSnap = buildMachineSnapshot(
        { enabled: true, machineLabel: 'desktop', path: '' },
        [mockState({ provider: 'codex', openAiCredits: { availability: 'live', balance: 50, observedAtEpochMs: Date.now() } })]
      );
      await assert.rejects(
        () => writeMachineSnapshotToPath(target, creditSnap, async () => { throw new Error('simulated failure'); }),
        /simulated failure/
      );

      assert.equal(await fs.readFile(target, 'utf-8'), '{"prior":true}');
      assert.equal(await fs.readFile(unrelated, 'utf-8'), '{"backup":true}');
      const entries = await fs.readdir(dir);
      assert.deepEqual(entries.sort(), ['desktop-latest.json', 'other.json.bak']);
    });

    it('writes canonical monthly archive files under state and sync roots', async () => {
      const stateDir = path.join(tmpDir, 'archive-rollover-state');
      const syncDir = path.join(tmpDir, 'archive-rollover-sync');
      await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'desktop', path: syncDir },
        stateDir,
        [mockState(), mockState({ provider: 'codex' })],
        undefined,
        {
          claude: {
            buckets: [{
              dateKey: '2026-05-31',
              inputTokens: 1000,
              outputTokens: 500,
              cacheCreationTokens: 250,
              cacheReadTokens: 100,
              messages: 2,
              modelUsage: [{
                model: 'claude-sonnet-4-20250514',
                totalTokens: 1850,
                inputTokens: 1000,
                outputTokens: 500,
                cacheCreationTokens: 250,
                cacheReadTokens: 100,
                assistantMessages: 2
              }]
            }, {
              dateKey: '2026-06-01',
              inputTokens: 2000,
              outputTokens: 600,
              messages: 3,
              modelUsage: [{
                model: 'claude-opus-4-20250514',
                totalTokens: 2600,
                inputTokens: 2000,
                outputTokens: 600,
                assistantMessages: 3
              }]
            }]
          },
          codex: {
            buckets: [{
              dateKey: '2026-05-30',
              inputTokens: 300,
              outputTokens: 125,
              reasoningOutputTokens: 40,
              turns: 1,
              modelUsage: [{
                model: 'gpt-5.5',
                totalTokens: 465,
                inputTokens: 300,
                outputTokens: 125,
                reasoningOutputTokens: 40,
                turns: 1
              }]
            }]
          }
        }
      );

      for (const root of [path.join(stateDir, 'snapshots'), syncDir]) {
        const mayPath = path.join(root, 'archive', 'desktop', '2026-05.json');
        const junePath = path.join(root, 'archive', 'desktop', '2026-06.json');
        const mayArchive = JSON.parse(await fs.readFile(mayPath, 'utf-8'));
        const juneArchive = JSON.parse(await fs.readFile(junePath, 'utf-8'));

        assertArchiveSchemaCanonical(mayArchive);
        assertArchiveSchemaCanonical(juneArchive);
        assert.equal(mayArchive.machineLabel, 'desktop');
        assert.equal(mayArchive.month, '2026-05');
        assert.equal(juneArchive.month, '2026-06');
        assert.deepEqual(mayArchive.providers.map((p: any) => p.provider).sort(), ['claude', 'codex']);
        assert.equal(mayArchive.providers.find((p: any) => p.provider === 'claude').historyBuckets[0].dateKey, '2026-05-31');
        assert.equal(mayArchive.providers.find((p: any) => p.provider === 'codex').historyBuckets[0].dateKey, '2026-05-30');
        assert.equal(juneArchive.providers[0].historyBuckets[0].dateKey, '2026-06-01');
        await assert.rejects(() => fs.access(path.join(root, 'archive', 'desktop', '2026')));
      }
    });

    it('replaces duplicate archive buckets idempotently by provider and dateKey', async () => {
      const stateDir = path.join(tmpDir, 'archive-idempotent-state');
      const config = { enabled: true, machineLabel: 'desktop', path: '' };
      const archivePath = path.join(stateDir, 'snapshots', 'archive', 'desktop', '2026-05.json');

      await writeMachineSnapshotIfEnabled(
        config,
        stateDir,
        [mockState()],
        undefined,
        {
          claude: {
            buckets: [{
              dateKey: '2026-05-20',
              inputTokens: 100,
              outputTokens: 50
            }]
          }
        }
      );
      await writeMachineSnapshotIfEnabled(
        config,
        stateDir,
        [mockState()],
        undefined,
        {
          claude: {
            buckets: [{
              dateKey: '2026-05-20',
              inputTokens: 200,
              outputTokens: 75,
              cacheReadTokens: 25,
              messages: 2,
              modelUsage: [{
                model: 'claude-sonnet-4-20250514',
                totalTokens: 300,
                inputTokens: 200,
                outputTokens: 75,
                cacheReadTokens: 25,
                assistantMessages: 2
              }]
            }]
          }
        }
      );
      await writeMachineSnapshotIfEnabled(
        config,
        stateDir,
        [mockState()],
        undefined,
        {
          claude: {
            buckets: [{
              dateKey: '2026-05-20',
              inputTokens: 200,
              outputTokens: 75,
              cacheReadTokens: 25,
              messages: 2,
              modelUsage: [{
                model: 'claude-sonnet-4-20250514',
                totalTokens: 300,
                inputTokens: 200,
                outputTokens: 75,
                cacheReadTokens: 25,
                assistantMessages: 2
              }]
            }]
          }
        }
      );

      const archive = JSON.parse(await fs.readFile(archivePath, 'utf-8'));
      const claudeProvider = archive.providers.find((p: any) => p.provider === 'claude');
      assert.equal(claudeProvider.historyBuckets.length, 1);
      assert.equal(claudeProvider.historyBuckets[0].dateKey, '2026-05-20');
      assert.equal(claudeProvider.historyBuckets[0].inputTokens, 200);
      assert.equal(claudeProvider.historyBuckets[0].cacheReadTokens, 25);
      assert.equal(claudeProvider.historyBuckets[0].models.length, 1);
      assertArchiveSchemaCanonical(archive);
    });
  });

  describe('isMachineSnapshotPayload', () => {
    it('accepts valid v1 payload and rejects unsupported schemas', () => {
      assert.ok(isMachineSnapshotPayload({
        schemaVersion: SNAPSHOT_SCHEMA_V1,
        writerVersion: '0.6.0',
        generatedAtEpochMs: Date.now(),
        machineLabel: 'desktop',
      }));
      assert.ok(!isMachineSnapshotPayload({
        schemaVersion: 99,
        generatedAtEpochMs: Date.now(),
        machineLabel: 'desktop'
      }));
      assert.ok(!isMachineSnapshotPayload({
        schemaVersion: SNAPSHOT_SCHEMA_V1,
        writerVersion: '0.6.0',
        generatedAtEpochMs: Date.now(),
        machineLabel: '',
      }));
      assert.ok(!isMachineSnapshotPayload({
        schemaVersion: SNAPSHOT_SCHEMA_V1,
        writerVersion: '',
        generatedAtEpochMs: Date.now(),
        machineLabel: 'desktop',
      }));
      assert.ok(!isMachineSnapshotPayload(null));
    });
  });
});

it('declares the producer polling interval and keeps each imported value', async () => {
  const nodeFs = await import('node:fs/promises');
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  const { buildMachineSnapshot: build } = await import('../snapshot/writeMachineSnapshot');
  const { readMachineSnapshots: read } = await import('../snapshot/readMachineSnapshots');
  const dir = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'pf-cadence-'));
  const make = (machineLabel: string, refreshIntervalMinutes?: number) =>
    build({ enabled: true, machineLabel, path: '', refreshIntervalMinutes }, []);
  const files = [make('two', 2), make('five', 5), make('legacy'), { ...make('bad'), refreshIntervalSeconds: 'soon' }];
  for (const [index, snapshot] of files.entries()) {
    await nodeFs.writeFile(nodePath.join(dir, `m${index}-latest.json`), JSON.stringify(snapshot));
  }
  const result = await read({ readEnabled: true, readPath: dir });
  const byLabel = Object.fromEntries(result.snapshots.map(v => [v.snapshot.machineLabel, v.snapshot.refreshIntervalSeconds]));
  assert.deepEqual(byLabel, { two: 120, five: 300, legacy: undefined, bad: undefined });
  assert.equal('refreshIntervalSeconds' in files[2], false);
  await nodeFs.rm(dir, { recursive: true, force: true });
});
