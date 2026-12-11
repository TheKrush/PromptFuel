import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeSnapshotHistoryArchives } from '../snapshot/historyArchive';
import { historyBucketHasLessUsage, mergeHistoryBucketsByDate } from '../snapshot/historyBucketMerge';
import { writeMachineSnapshotIfEnabled } from '../snapshot/writeMachineSnapshot';
import type { ProviderUsageState } from '../types';
import {
  SNAPSHOT_SCHEMA_V1,
  type PromptFuelMachineSnapshotV2,
  type SnapshotHistoryBucket,
  type SnapshotProviderName
} from '../snapshot/types';

// Synthetic fixtures in disposable temp directories only. No real usage data is read or written.

function bucket(dateKey: string, tokens: { input?: number; output?: number }, messages: number, model = 'claude-test'): SnapshotHistoryBucket {
  const fields = { inputTokens: tokens.input ?? 0, outputTokens: tokens.output ?? 0, cacheCreationTokens: 0, cacheReadTokens: 0, messages };
  return { dateKey, ...fields, models: [{ model, ...fields }] };
}

function snapshot(provider: SnapshotProviderName, buckets: SnapshotHistoryBucket[], label = 'BOX'): PromptFuelMachineSnapshotV2 {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_V1,
    writerVersion: 'test',
    generatedAtEpochMs: Date.now(),
    machineLabel: label,
    providerUsage: [{ provider, sourceLabel: provider, stale: false, source: 'localSession', sourceConfidence: 'apiEquivalentEstimate', historyBuckets: buckets }]
  };
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-persist-test-'));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function archivePath(root: string, month: string): string {
  return path.join(root, 'archive', 'BOX', `${month}.json`);
}

async function readArchive(root: string, month: string): Promise<{ providers: Array<{ provider: string; historyBuckets: SnapshotHistoryBucket[] }> }> {
  return JSON.parse(await fs.readFile(archivePath(root, month), 'utf-8'));
}

function archivedBucket(archive: Awaited<ReturnType<typeof readArchive>>, provider: string, dateKey: string): SnapshotHistoryBucket | undefined {
  return archive.providers.find(p => p.provider === provider)?.historyBuckets.find(b => b.dateKey === dateKey);
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { await walk(full); } else { out.push(path.relative(dir, full)); }
    }
  }
  await walk(dir);
  return out.sort();
}

describe('archive persistence: H2 existing invalid or unreadable archives', () => {
  const SECRET = 'SECRET-CONTENT-MARKER-12345';

  const INVALID_FILES: Array<[string, string]> = [
    ['truncated JSON', `{"schemaVersion": 1, "providers": [ "${SECRET}`],
    ['empty file', ''],
    ['not an object', '[1,2,3]'],
    ['unknown additive field from a newer writer', JSON.stringify({
      schemaVersion: SNAPSHOT_SCHEMA_V1, archiveSchemaVersion: 1, writerVersion: '9.9.9', generatedAtEpochMs: 1,
      machineLabel: 'BOX', month: '2026-12', futureField: SECRET,
      providers: [{ provider: 'claude', historyBuckets: [{ dateKey: '2026-12-01', inputTokens: 5, messages: 1 }] }]
    })]
  ];

  for (const [name, content] of INVALID_FILES) {
    it(`leaves an existing archive byte-identical and reports it: ${name}`, async () => {
      await withTempDir(async root => {
        await fs.mkdir(path.dirname(archivePath(root, '2026-12')), { recursive: true });
        await fs.writeFile(archivePath(root, '2026-12'), content, 'utf-8');
        const before = await fs.readFile(archivePath(root, '2026-12'));

        const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 100 }, 2)]), 'BOX');

        assert.deepEqual(await fs.readFile(archivePath(root, '2026-12')), before);
        assert.equal(diagnostics.length, 1);
        assert.ok(diagnostics[0].includes('archive/BOX/2026-12.json'));
        assert.ok(!diagnostics[0].includes(SECRET), 'diagnostics never echo file content');
        assert.ok(!diagnostics[0].includes(root), 'diagnostics do not expose the absolute path');
        assert.deepEqual(await listFiles(root), [path.join('archive', 'BOX', '2026-12.json')], 'no temp or backup files left');
      });
    });
  }

  it('does not replace an archive that cannot be read', async () => {
    await withTempDir(async root => {
      // A directory where the file should be makes readFile fail with a non-ENOENT error.
      await fs.mkdir(archivePath(root, '2026-12'), { recursive: true });
      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 100 }, 2)]), 'BOX');
      assert.equal((await fs.stat(archivePath(root, '2026-12'))).isDirectory(), true);
      assert.equal(diagnostics.length, 1);
      assert.ok(diagnostics[0].includes('unreadable'));
    });
  });

  it('does not replace a valid archive that records a different month', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-11-05', { input: 100 }, 2)]), 'BOX');
      await fs.rename(archivePath(root, '2026-11'), archivePath(root, '2026-12'));
      const before = await fs.readFile(archivePath(root, '2026-12'));
      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 900 }, 2)]), 'BOX');
      assert.deepEqual(await fs.readFile(archivePath(root, '2026-12')), before);
      assert.equal(diagnostics.length, 1);
    });
  });

  it('keeps processing unaffected months and creates a missing archive normally', async () => {
    await withTempDir(async root => {
      await fs.mkdir(path.dirname(archivePath(root, '2026-11')), { recursive: true });
      await fs.writeFile(archivePath(root, '2026-11'), 'not json', 'utf-8');
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-10-01', { input: 7 }, 1)]), 'BOX');
      const october = await fs.readFile(archivePath(root, '2026-10'));

      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [
        bucket('2026-10-01', { input: 7 }, 1),
        bucket('2026-11-02', { input: 50 }, 1),
        bucket('2026-12-03', { input: 60 }, 1)
      ]), 'BOX');

      assert.equal(await fs.readFile(archivePath(root, '2026-11'), 'utf-8'), 'not json');
      assert.equal(diagnostics.length, 1);
      assert.equal(archivedBucket(await readArchive(root, '2026-12'), 'claude', '2026-12-03')?.inputTokens, 60, 'a missing archive is created');
      const octoberAfter = JSON.parse((await fs.readFile(archivePath(root, '2026-10'))).toString());
      assert.equal(octoberAfter.providers[0].historyBuckets[0].inputTokens, 7);
      assert.equal(JSON.parse(october.toString()).providers[0].historyBuckets[0].inputTokens, 7);
    });
  });

  it('leaves a historical month with no incoming data untouched', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-09-10', { input: 11 }, 1)]), 'BOX');
      const before = await fs.readFile(archivePath(root, '2026-09'));
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-03', { input: 60 }, 1)]), 'BOX');
      assert.deepEqual(await fs.readFile(archivePath(root, '2026-09')), before);
    });
  });
});

describe('archive persistence: H1 smaller buckets never replace fuller history', () => {
  it('keeps a fuller archived day when the local scan is partial, and reports it once per refresh', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 1000, output: 4000 }, 20)]), 'BOX');
      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 2500, output: 500 }, 8)]), 'BOX');

      const kept = archivedBucket(await readArchive(root, '2026-12'), 'claude', '2026-12-05')!;
      // The whole archived bucket is kept: fields are not mixed from the two buckets.
      assert.equal(kept.inputTokens, 1000);
      assert.equal(kept.outputTokens, 4000);
      assert.equal(kept.messages, 20);
      assert.equal(diagnostics.length, 1);
      assert.ok(diagnostics[0].includes('claude 2026-12-05'));
    });
  });

  it('accumulates normal growth and does not duplicate usage across repeated refreshes', async () => {
    await withTempDir(async root => {
      for (const total of [100, 300, 300, 300, 900]) {
        const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: total }, total / 100)]), 'BOX');
        assert.deepEqual(diagnostics, []);
        const day = archivedBucket(await readArchive(root, '2026-12'), 'claude', '2026-12-05')!;
        assert.equal(day.inputTokens, total);
        assert.equal(day.messages, total / 100);
      }
      const archive = await readArchive(root, '2026-12');
      assert.equal(archive.providers[0].historyBuckets.length, 1);
    });
  });

  it('protects each provider independently and keeps other days', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('codex', [bucket('2026-12-05', { input: 500 }, 5, 'gpt-test'), bucket('2026-12-06', { input: 40 }, 1, 'gpt-test')]), 'BOX');
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 10 }, 1)]), 'BOX');
      await writeSnapshotHistoryArchives(root, snapshot('codex', [bucket('2026-12-05', { input: 90 }, 2, 'gpt-test')]), 'BOX');
      const archive = await readArchive(root, '2026-12');
      assert.equal(archivedBucket(archive, 'codex', '2026-12-05')?.inputTokens, 500);
      assert.equal(archivedBucket(archive, 'codex', '2026-12-06')?.inputTokens, 40);
      assert.equal(archivedBucket(archive, 'claude', '2026-12-05')?.inputTokens, 10);
    });
  });

  it('does not report an empty placeholder day as a shrink', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('claude', [bucket('2026-12-05', { input: 100 }, 2)]), 'BOX');
      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('claude', [{ dateKey: '2026-12-05' }]), 'BOX');
      assert.deepEqual(diagnostics, []);
      assert.equal(archivedBucket(await readArchive(root, '2026-12'), 'claude', '2026-12-05')?.inputTokens, 100);
    });
  });

  it('compares tokens first, then activity, and treats model-only buckets by their models', () => {
    const base = bucket('2026-12-05', { input: 100 }, 5);
    assert.equal(historyBucketHasLessUsage(bucket('2026-12-05', { input: 99 }, 50), base), true);
    assert.equal(historyBucketHasLessUsage(bucket('2026-12-05', { input: 100 }, 4), base), true);
    assert.equal(historyBucketHasLessUsage(bucket('2026-12-05', { input: 100 }, 5), base), false);
    assert.equal(historyBucketHasLessUsage(bucket('2026-12-05', { input: 101 }, 1), base), false);
    const modelOnly: SnapshotHistoryBucket = { dateKey: '2026-12-05', models: [{ model: 'm', inputTokens: 400 }] };
    assert.equal(historyBucketHasLessUsage(base, modelOnly), true);
    assert.equal(historyBucketHasLessUsage(modelOnly, base), false);
  });

  it('still replaces equal-usage buckets by completeness and calls back only for kept days', () => {
    const kept: string[] = [];
    const merged = mergeHistoryBucketsByDate(
      [bucket('2026-12-05', { input: 100 }, 5), bucket('2026-12-06', { input: 100 }, 5)],
      [bucket('2026-12-05', { input: 100 }, 5, 'claude-newer'), bucket('2026-12-06', { input: 5 }, 1)],
      dateKey => kept.push(dateKey)
    );
    assert.deepEqual(kept, ['2026-12-06']);
    assert.equal(merged.find(b => b.dateKey === '2026-12-05')?.models?.[0].model, 'claude-newer');
    assert.equal(merged.find(b => b.dateKey === '2026-12-06')?.inputTokens, 100);
  });
});

describe('archive persistence: writeMachineSnapshotIfEnabled', () => {
  it('returns diagnostics for both roots, keeps invalid archives, and still writes the latest snapshot', async () => {
    await withTempDir(async dir => {
      const stateDir = path.join(dir, 'state');
      const syncDir = path.join(dir, 'sync');
      const now = new Date();
      const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const today = `${month}-${String(now.getDate()).padStart(2, '0')}`;
      for (const root of [path.join(stateDir, 'snapshots'), syncDir]) {
        await fs.mkdir(path.join(root, 'archive', 'BOX'), { recursive: true });
        await fs.writeFile(path.join(root, 'archive', 'BOX', `${month}.json`), '{ broken', 'utf-8');
      }
      const state = { provider: 'claude', fiveHour: { usedPercentage: 10, sourceKind: 'localSession' } } as unknown as ProviderUsageState;

      const diagnostics = await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'BOX', path: syncDir },
        stateDir,
        [state],
        undefined,
        { claude: { buckets: [{ dateKey: today, inputTokens: 10, messages: 1 }] } }
      );

      assert.equal(diagnostics.length, 2);
      for (const root of [path.join(stateDir, 'snapshots'), syncDir]) {
        assert.equal(await fs.readFile(path.join(root, 'archive', 'BOX', `${month}.json`), 'utf-8'), '{ broken');
        assert.ok((await fs.stat(path.join(root, 'BOX-latest.json'))).isFile());
      }
    });
  });

  it('returns no diagnostics when disabled', async () => {
    await withTempDir(async dir => {
      assert.deepEqual(await writeMachineSnapshotIfEnabled({ enabled: false, machineLabel: 'BOX', path: '' }, dir, []), []);
    });
  });
});

describe('archive persistence: old Codex token-only gauge buckets', () => {
  it('does not freeze an evidence-free Codex bucket against real correlated history', async () => {
    await withTempDir(async root => {
      await writeSnapshotHistoryArchives(root, snapshot('codex', [{ dateKey: '2026-12-05', inputTokens: 9000 }]), 'BOX');
      const diagnostics = await writeSnapshotHistoryArchives(root, snapshot('codex', [bucket('2026-12-05', { input: 100 }, 2, 'gpt-test')]), 'BOX');
      assert.deepEqual(diagnostics, []);
      assert.equal(archivedBucket(await readArchive(root, '2026-12'), 'codex', '2026-12-05')?.inputTokens, 100);
    });
  });
});