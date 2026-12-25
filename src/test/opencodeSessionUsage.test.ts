import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  OPENCODE_SESSION_AGGREGATE_SQL,
  OPENCODE_SESSION_TABLE,
  OPENCODE_SESSION_WINDOW_SQL,
  OPENCODE_UNAVAILABLE_REASONS,
  type NodeSqliteModuleLike,
  readOpenCodeSessionUsage,
  resolveOpenCodeDatabasePath
} from '../providers/opencodeSessionUsage';

// Fixture tests build synthetic SQLite databases and need node:sqlite; the
// injection tests below deliberately do not, so they stay portable to runtimes
// (and extension hosts) where the module does not exist.
const NODE_SQLITE_SPECIFIER = 'node:sqlite';
const nodeSqlite: NodeSqliteModuleLike | undefined = (() => {
  try {
    return require(NODE_SQLITE_SPECIFIER) as NodeSqliteModuleLike;
  } catch {
    return undefined;
  }
})();
const haveSqlite = Boolean(nodeSqlite?.Database ?? nodeSqlite?.DatabaseSync);
const sqliteCtor = nodeSqlite?.Database ?? nodeSqlite?.DatabaseSync;
const SQLITE_SKIP = haveSqlite ? false : 'node:sqlite is unavailable in this runtime';

const NOW = 1_790_000_000_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfuel-opencode-test-'));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface FixtureRow {
  id: string;
  parentId?: string | null;
  timeCreated?: number;
  timeArchived?: number | null;
  model?: string | null;
  cost?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface FixtureOptions {
  rows: FixtureRow[];
  legacyRows?: FixtureRow[];
  omitColumns?: readonly string[];
  nullableColumns?: readonly string[];
  skipSessionV2?: boolean;
  skipLegacyUnless?: boolean;
}

// Mirrors the live session_v2 shape: aggregate accounting columns are NOT NULL,
// parent/time-archived/model are nullable, and id is TEXT PRIMARY KEY (which
// PRAGMA table_info reports with notnull 0, exactly like the real database).
function sessionTableColumns(omit: readonly string[], nullable: readonly string[]): string {
  const all: Array<[string, string]> = [
    ['id', 'TEXT PRIMARY KEY'],
    ['parent_id', 'TEXT'],
    ['time_created', 'INTEGER NOT NULL'],
    ['time_archived', 'INTEGER'],
    ['model', 'TEXT'],
    ['cost', 'REAL NOT NULL DEFAULT 0'],
    ['tokens_input', 'INTEGER NOT NULL DEFAULT 0'],
    ['tokens_output', 'INTEGER NOT NULL DEFAULT 0'],
    ['tokens_reasoning', 'INTEGER NOT NULL DEFAULT 0'],
    ['tokens_cache_read', 'INTEGER NOT NULL DEFAULT 0'],
    ['tokens_cache_write', 'INTEGER NOT NULL DEFAULT 0']
  ];
  return all
    .filter(([name]) => !omit.includes(name))
    .map(([name, decl]) => `${name} ${nullable.includes(name) ? decl.replace(' NOT NULL', '') : decl}`)
    .join(', ');
}

/** Fixture-side view of a writable connection; the reader's own minimal typing intentionally has no `run`. */
type FixtureWriter = { prepare(sql: string): { run(...params: unknown[]): unknown } };

function asFixtureWriter(db: unknown): FixtureWriter {
  return db as FixtureWriter;
}

const ALL_INSERT_COLUMNS = [
  'id',
  'parent_id',
  'time_created',
  'time_archived',
  'model',
  'cost',
  'tokens_input',
  'tokens_output',
  'tokens_reasoning',
  'tokens_cache_read',
  'tokens_cache_write'
] as const;

function rowValue(column: string, row: FixtureRow): unknown {
  switch (column) {
    case 'id': return row.id;
    case 'parent_id': return row.parentId ?? null;
    case 'time_created': return row.timeCreated ?? NOW - HOUR_MS;
    case 'time_archived': return row.timeArchived ?? null;
    case 'model': return row.model ?? null;
    case 'cost': return row.cost ?? 0;
    case 'tokens_input': return row.input ?? 0;
    case 'tokens_output': return row.output ?? 0;
    case 'tokens_reasoning': return row.reasoning ?? 0;
    case 'tokens_cache_read': return row.cacheRead ?? 0;
    default: return row.cacheWrite ?? 0;
  }
}

function insertRows(db: FixtureWriter, table: string, rows: FixtureRow[], columns: readonly string[] = ALL_INSERT_COLUMNS): void {
  const placeholders = columns.map(() => '?').join(', ');
  const insert = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`);
  for (const row of rows) {
    insert.run(...columns.map(column => rowValue(column, row)));
  }
}

function createFixture(name: string, options: FixtureOptions): string {
  assert.ok(sqliteCtor, 'node:sqlite is required for fixture tests');
  const dbPath = path.join(tmpRoot, `${name}.db`);
  const db = new sqliteCtor(dbPath);
  try {
    if (!options.skipSessionV2) {
      const omit = options.omitColumns ?? [];
      db.exec(`CREATE TABLE ${OPENCODE_SESSION_TABLE} (${sessionTableColumns(omit, options.nullableColumns ?? [])})`);
      const present = ALL_INSERT_COLUMNS.filter(column => !omit.includes(column));
      insertRows(asFixtureWriter(db), OPENCODE_SESSION_TABLE, options.rows, present);
    }
    if (options.legacyRows) {
      db.exec(`CREATE TABLE session (${sessionTableColumns([], [])})`);
      insertRows(asFixtureWriter(db), 'session', options.legacyRows);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function fakeSqliteModule(behavior: 'ok' | 'fail-aggregate'): { module: NodeSqliteModuleLike; closes: string[] } {
  const closes: string[] = [];
  const schemaRows = [
    { name: 'id', notnull: 0 },
    { name: 'parent_id', notnull: 0 },
    { name: 'time_created', notnull: 1 },
    { name: 'time_archived', notnull: 0 },
    { name: 'model', notnull: 0 },
    { name: 'cost', notnull: 1 },
    { name: 'tokens_input', notnull: 1 },
    { name: 'tokens_output', notnull: 1 },
    { name: 'tokens_reasoning', notnull: 1 },
    { name: 'tokens_cache_read', notnull: 1 },
    { name: 'tokens_cache_write', notnull: 1 }
  ];
  const aggregateRow = {
    session_count: 2,
    parent_count: 1,
    subagent_count: 1,
    archived_count: 0,
    sessions_without_model_count: 0,
    input_tokens: 10,
    output_tokens: 20,
    reasoning_tokens: 30,
    cache_read_tokens: 40,
    cache_write_tokens: 50,
    reported_cost: 1.5,
    earliest_start: NOW - HOUR_MS,
    newest_start: NOW
  };
  function DatabaseSync(this: unknown, databasePath: string): void {
    const self = this as Record<string, unknown>;
    self.prepare = (sql: string) => ({
      all: () => {
        if (sql.startsWith('PRAGMA')) {
          return schemaRows;
        }
        return [];
      },
      get: (...params: unknown[]) => {
        if (behavior === 'fail-aggregate' && sql.includes('COUNT(*)')) {
          throw new Error('synthetic query failure');
        }
        assert.equal(params.length, 0, 'the base aggregate binds no parameters');
        return aggregateRow;
      }
    });
    self.close = () => {
      closes.push(databasePath);
    };
  }
  return { module: { DatabaseSync } as unknown as NodeSqliteModuleLike, closes };
}

describe('OpenCode session usage reader (D1)', () => {
  describe('database location contract', () => {
    it('uses OPENCODE_DB verbatim when set to a non-blank value', () => {
      assert.equal(resolveOpenCodeDatabasePath({ OPENCODE_DB: 'C:\\synthetic\\opencode.db' }), 'C:\\synthetic\\opencode.db');
    });

    it('falls back to the verified default location when OPENCODE_DB is unset or blank', () => {
      const expected = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
      assert.equal(resolveOpenCodeDatabasePath({}), expected);
      assert.equal(resolveOpenCodeDatabasePath({ OPENCODE_DB: '   ' }), expected);
    });
  });

  describe('runtime feature detection', () => {
    it('reports unsupported-runtime with a fixed reason when no usable constructor is exported', () => {
      const result = readOpenCodeSessionUsage({ sqliteModule: {}, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-runtime');
      assert.equal(result.reason, 'node-sqlite-unavailable');
    });

    it('rejects non-constructor exports rather than attempting an open', () => {
      const result = readOpenCodeSessionUsage({ sqliteModule: { DatabaseSync: 5 } as unknown as NodeSqliteModuleLike, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-runtime');
      assert.equal(result.reason, 'node-sqlite-unavailable');
    });

    it('checks the runtime before the database file', () => {
      const result = readOpenCodeSessionUsage({ databasePath: path.join(tmpRoot, 'never-created.db'), sqliteModule: {}, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-runtime');
      assert.ok(!fs.existsSync(path.join(tmpRoot, 'never-created.db')));
    });
  });

  describe('missing database', () => {
    it('reports unavailable without creating the database', () => {
      const missing = path.join(tmpRoot, 'missing.db');
      const result = readOpenCodeSessionUsage({ databasePath: missing, nowEpochMs: NOW });
      assert.equal(result.status, 'unavailable');
      assert.equal(result.reason, 'database-not-found');
      assert.ok(!fs.existsSync(missing));
    });
  });

  describe('schema compatibility', () => {
    it('never falls back to the legacy session table', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('legacy-only', {
        rows: [],
        legacyRows: [{ id: 'legacy-1', input: 999_999, cost: 99 }],
        skipSessionV2: true
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-schema');
      assert.equal(result.reason, 'session-table-missing');
      assert.equal('totals' in result, false, 'no aggregates are produced from the legacy table');
    });

    it('rejects a session_v2 that is missing a required column', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('missing-column', { rows: [{ id: 's1', input: 5 }], omitColumns: ['tokens_cache_write'] });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-schema');
      assert.equal(result.reason, 'session-schema-incompatible');
    });

    it('rejects a session_v2 whose accounting columns are nullable', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('nullable-accounting', { rows: [{ id: 's1', input: 5 }], nullableColumns: ['tokens_input'] });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'unsupported-schema');
      assert.equal(result.reason, 'session-schema-incompatible');
    });
  });

  describe('authoritative source and aggregate accounting', () => {
    it('reads session_v2 only, never combining the migrated legacy rows', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('authoritative', {
        rows: [
          { id: 'v2-1', input: 100, output: 10, reasoning: 1, cacheRead: 1000, cacheWrite: 5, cost: 0.5 },
          { id: 'v2-2', input: 75, output: 25, reasoning: 2, cacheRead: 500, cacheWrite: 7, cost: 0.25 }
        ],
        legacyRows: [
          { id: 'legacy-1', input: 1_750, output: 350, reasoning: 3, cacheRead: 15_000, cacheWrite: 120, cost: 7.5 }
        ]
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.sessionCount, 2);
      assert.equal(result.totals.inputTokens, 175, 'aggregate must match session_v2 only');
      assert.equal(result.totals.outputTokens, 35);
      assert.equal(result.totals.reasoningTokens, 3);
      assert.equal(result.totals.cacheReadTokens, 1500);
      assert.equal(result.totals.cacheWriteTokens, 12);
      assert.equal(result.totals.reportedCostUsd, 0.75);
    });

    it('counts parents, subagents, archived sessions, and missing model info independently', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('counts', {
        rows: [
          { id: 'parent-1', model: 'providerx/model-a', input: 100, cost: 0.5 },
          { id: 'parent-2', model: null, input: 0, cost: 0 },
          { id: 'sub-1', parentId: 'parent-1', model: 'providerx/model-a', input: 50, cost: 0 },
          { id: 'archived-1', timeArchived: NOW - HOUR_MS, model: 'providerx/model-b', input: 25, cost: 0.25, cacheWrite: 2 }
        ]
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.sessionCount, 4);
      assert.equal(result.parentSessionCount, 3, 'archived sessions are parents too; archived never excludes consumption');
      assert.equal(result.subagentSessionCount, 1);
      assert.equal(result.archivedSessionCount, 1);
      assert.equal(result.sessionsWithoutModelInfoCount, 1);
      assert.equal(result.totals.inputTokens, 175, 'archived and subagent consumption is counted');
      assert.equal(result.totals.reportedCostUsd, 0.75);
    });

    it('keeps token components independent and emits no combined total or model attribution', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('components', {
        rows: [{ id: 's1', input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5, cost: 6.5 }]
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.totals.inputTokens, 1);
      assert.equal(result.totals.outputTokens, 2);
      assert.equal(result.totals.reasoningTokens, 3);
      assert.equal(result.totals.cacheReadTokens, 4);
      assert.equal(result.totals.cacheWriteTokens, 5);
      assert.equal(result.totals.reportedCostUsd, 6.5);
      assert.equal('totalTokens' in result.totals, false, 'components are never summed into one value');
      const modelKeys = Object.keys(result).filter(key => /model|provider/i.test(key));
      assert.deepEqual(modelKeys, ['sessionsWithoutModelInfoCount'], 'no model or provider attribution is produced at session grain');
    });

    it('returns real zeros for an empty session table', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('empty', { rows: [] });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, sinceEpochMs: NOW - DAY_MS, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.sessionCount, 0);
      assert.equal(result.totals.inputTokens, 0);
      assert.equal(result.totals.reportedCostUsd, 0);
      assert.equal(result.earliestSessionStartEpochMs, undefined);
      assert.equal(result.newestSessionStartEpochMs, undefined);
      assert.equal(result.window?.sessionCount, 0);
      assert.equal(result.window?.totals.inputTokens, 0);
    });

    it('fails safe on invalid numeric telemetry', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('negative', { rows: [{ id: 's1', input: -5 }] });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'unavailable');
      assert.equal(result.reason, 'invalid-telemetry-values');
    });
  });

  describe('timestamp and window semantics', () => {
    it('validates caller-supplied cutoffs with the shared B1 validation', () => {
      for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 9e15]) {
        assert.throws(() => readOpenCodeSessionUsage({ databasePath: 'unused', sinceEpochMs: bad, sqliteModule: {}, nowEpochMs: NOW }), TypeError);
        assert.throws(() => readOpenCodeSessionUsage({ databasePath: 'unused', sqliteModule: {}, nowEpochMs: bad }), TypeError);
      }
    });

    it('keys windows by session start and bounds them against future timestamps', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('window', {
        rows: [
          { id: 'old-spanning', timeCreated: NOW - 3 * DAY_MS, input: 999 },
          { id: 'in-window', timeCreated: NOW - HOUR_MS, input: 100 },
          { id: 'future-clock', timeCreated: NOW + 10 * DAY_MS, input: 5000 }
        ]
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, sinceEpochMs: NOW - DAY_MS, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.totals.inputTokens, 6099, 'lifetime totals count recorded consumption regardless of timestamp sanity');
      assert.equal(result.window?.basis, 'session-start');
      assert.equal(result.window?.sessionCount, 1, 'only the session STARTED inside the window is counted');
      assert.equal(result.window?.totals.inputTokens, 100, 'a session spanning the window boundary is not partial-counted');
      assert.equal(result.newestSessionStartEpochMs, NOW + 10 * DAY_MS, 'range metadata reports the recorded maximum without clamping');
    });

    it('omits unparseable range metadata while keeping the consumption counted', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('bad-time', {
        rows: [
          { id: 'corrupt-time', timeCreated: -5, input: 7 },
          { id: 'fine', timeCreated: NOW, input: 3 }
        ]
      });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, sinceEpochMs: NOW - DAY_MS, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      if (result.status !== 'ok') {
        return;
      }
      assert.equal(result.totals.inputTokens, 10);
      assert.equal(result.earliestSessionStartEpochMs, undefined, 'the corrupt minimum is not exposed as valid metadata');
      assert.equal(result.newestSessionStartEpochMs, NOW);
      assert.equal(result.window?.sessionCount, 1, 'the corrupt-timestamp session is excluded from the window');
      assert.equal(result.window?.totals.inputTokens, 3);
    });
  });

  describe('read-only and concurrency behavior', () => {
    it('leaves the database byte-identical and creates no journal or sidecar files', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('readonly', { rows: [{ id: 's1', input: 10, cost: 0.5 }] });
      const before = fs.readFileSync(dbPath);
      const first = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      const second = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(first.status, 'ok');
      assert.equal(second.status, 'ok');
      assert.deepEqual(first, second, 'repeated acquisition is idempotent');
      assert.deepEqual(fs.readFileSync(dbPath), before, 'a read-only connection never mutates the database file');
      const sidecars = fs.readdirSync(tmpRoot).filter(name => name.startsWith('readonly.db-'));
      assert.deepEqual(sidecars, [], 'no journal, WAL, or shared-memory sidecar files are created');
    });

    it('reads committed data while a WAL writer connection is open', { skip: SQLITE_SKIP }, () => {
      assert.ok(sqliteCtor, 'node:sqlite is required');
      const dbPath = path.join(tmpRoot, 'wal.db');
      const writer = new sqliteCtor(dbPath);
      try {
        writer.exec(`CREATE TABLE ${OPENCODE_SESSION_TABLE} (${sessionTableColumns([], [])})`);
        writer.exec('PRAGMA journal_mode=WAL');
        insertRows(asFixtureWriter(writer), OPENCODE_SESSION_TABLE, [{ id: 'committed', input: 42 }]);
        const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
        assert.equal(result.status, 'ok');
        if (result.status !== 'ok') {
          return;
        }
        assert.equal(result.totals.inputTokens, 42, 'concurrent read sees the committed write without lock errors');
      } finally {
        writer.close();
      }
      const after = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(after.status, 'ok');
    });
  });

  describe('resource lifecycle', () => {
    it('closes the database exactly once on success', () => {
      const fake = fakeSqliteModule('ok');
      const marker = path.join(tmpRoot, 'lifecycle-ok.db');
      fs.writeFileSync(marker, '');
      const result = readOpenCodeSessionUsage({ databasePath: marker, sqliteModule: fake.module, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      assert.equal(fake.closes.length, 1);
    });

    it('closes the database exactly once when a query fails', () => {
      const fake = fakeSqliteModule('fail-aggregate');
      const marker = path.join(tmpRoot, 'lifecycle-fail.db');
      fs.writeFileSync(marker, '');
      const result = readOpenCodeSessionUsage({ databasePath: marker, sqliteModule: fake.module, nowEpochMs: NOW });
      assert.equal(result.status, 'unavailable');
      assert.equal(result.reason, 'database-query-failed');
      assert.equal(fake.closes.length, 1, 'disposal runs on failure paths');
    });
  });

  describe('query allowlist and privacy invariants', () => {
    it('queries only session_v2 aggregate columns', () => {
      for (const sql of [OPENCODE_SESSION_AGGREGATE_SQL, OPENCODE_SESSION_WINDOW_SQL]) {
        assert.ok(sql.includes(`FROM ${OPENCODE_SESSION_TABLE}`), 'aggregate SQL targets the authoritative table');
        assert.doesNotMatch(sql, /FROM\s+session\b(?!_v2)/, 'the migrated legacy table is never queried');
        for (const forbidden of ['title', 'directory', 'project_id', 'metadata', 'json_extract', 'sqlite_master', 'session_message', 'session_part', 'account', 'credential']) {
          assert.ok(!sql.includes(forbidden), `SQL must not reference ${forbidden}`);
        }
      }
    });

    it('keeps the compiled reader free of content-table and raw-blob access', () => {
      const compiledPath = path.join(__dirname, '..', 'providers', 'opencodeSessionUsage.js');
      const compiled = fs.readFileSync(compiledPath, 'utf8');
      assert.doesNotMatch(compiled, /sqlite_master|session_part|session_message|env_secret|control_account|json_extract/, 'no content, secret, or raw-JSON access exists in the shipped module');
      assert.doesNotMatch(compiled, /FROM\s+session\b(?!_v2)/, 'no legacy-table fallback exists in the shipped module');
    });

    it('emits only fixed-category diagnostics that cannot carry paths or records', () => {
      assert.equal(OPENCODE_UNAVAILABLE_REASONS.length, 7);
      for (const reason of OPENCODE_UNAVAILABLE_REASONS) {
        assert.match(reason, /^[a-z][a-z-]*$/, 'reasons are fixed category words');
      }
    });

    it('never includes the database path or identifiers in a result', { skip: SQLITE_SKIP }, () => {
      const dbPath = createFixture('privacy', { rows: [{ id: 'sensitive-session-id', input: 10 }] });
      const result = readOpenCodeSessionUsage({ databasePath: dbPath, nowEpochMs: NOW });
      assert.equal(result.status, 'ok');
      const serialized = JSON.stringify(result);
      assert.ok(!serialized.includes('sensitive-session-id'), 'session identifiers never survive into results');
      assert.ok(!serialized.includes(tmpRoot), 'resolved paths never survive into results');
      assert.ok(!serialized.includes(dbPath));
    });
  });
});
