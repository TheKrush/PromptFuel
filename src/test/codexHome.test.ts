import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  cacheMatchesCodexHome,
  codexHomeFingerprint,
  defaultCodexHome,
  nonDefaultCodexHome,
  resolveCodexAuthPath,
  resolveCodexHome,
  resolveCodexSessionsPath
} from '../codexHome';

describe('local Codex home diagnostic', () => {
  it('names the home only when it is not the default', () => {
    for (const env of [{}, { CODEX_HOME: '  ' }, { CODEX_HOME: defaultCodexHome() }, { CODEX_HOME: defaultCodexHome() + path.sep }]) {
      assert.equal(nonDefaultCodexHome(env), undefined);
    }
    const env = { CODEX_HOME: path.join('synthetic', 'isolated-home') };
    assert.equal(nonDefaultCodexHome(env), resolveCodexHome(env));
  });
});
import { getEnabledProvidersFromSources, resolveSourcesFromRaw } from '../configSources';
import {
  fetchAuthenticatedQuota,
  readAuthenticatedQuotaCache,
  writeAuthenticatedQuotaCache
} from '../providers/authenticatedQuota';
import {
  defaultCodexSessionsPath,
  readCodexCorrelatedTodayBucket
} from '../providers/codexCorrelatedDayBucketScanner';
import { readCodexUsageState } from '../providers/codexSessionScanner';
import {
  fetchOpenAiAnalytics,
  readAnalyticsCache,
  writeAnalyticsCache,
  type OpenAiAnalyticsSnapshot
} from '../providers/openAiAnalytics';
import { readMachineSnapshots } from '../snapshot/readMachineSnapshots';
import { supplementLocalHistoryWithSelfArchives } from '../snapshot/selfArchiveSupplement';
import { SNAPSHOT_SCHEMA_V1, type SanitizedHistorySource } from '../snapshot/types';
import { writeMachineSnapshotIfEnabled } from '../snapshot/writeMachineSnapshot';
import type { ProviderUsageState } from '../types';

// Environment-level Codex home isolation. Every credential in this file is a
// synthetic fixture value, every path is a temporary directory, and every
// network-shaped call is intercepted by an injected request implementation —
// no real auth file, account, or endpoint is ever touched.

const originalCodexHome = process.env.CODEX_HOME;

function setCodexHome(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = value;
  }
}

interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

const ZERO_USAGE: TokenUsage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };

/**
 * One home's synthetic Codex session: a correlated turn (real rollout event
 * shape) plus a turn_complete carrying rate_limits, so both the day-bucket
 * scanner and the session scanner have distinct per-home values to read.
 */
function sessionLines(options: {
  marker: string;
  usedPercent: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
}): string[] {
  const now = Date.now();
  const ts = new Date(now).toISOString();
  const last: TokenUsage = {
    input_tokens: options.inputTokens,
    output_tokens: options.outputTokens,
    cached_input_tokens: options.cachedInputTokens,
    reasoning_output_tokens: options.reasoningTokens,
    total_tokens: options.total
  };
  const resetEpoch = Math.floor(now / 1000) + 5 * 3600;
  return [
    JSON.stringify({ type: 'turn_context', timestamp: ts, payload: { turn_id: 't1', model: options.marker } }),
    JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: ZERO_USAGE } } }),
    JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'task_started', turn_id: 't1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: last } } }),
    JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'task_complete', turn_id: 't1', completed_at: now / 1000 } }),
    JSON.stringify({
      type: 'turn_complete',
      timestamp: ts,
      payload: {
        model: options.marker,
        rate_limits: {
          primary: { used_percent: options.usedPercent, window_minutes: 300, resets_at: resetEpoch },
          secondary: { used_percent: 5, window_minutes: 10080, resets_at: resetEpoch + 604800 }
        },
        info: { last_token_usage: last }
      }
    })
  ];
}

async function writeCodexHome(home: string, lines: string[]): Promise<void> {
  const sessionsDir = path.join(home, 'sessions');
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(path.join(sessionsDir, 'rollout-test.jsonl'), lines.join('\n') + '\n', 'utf8');
}

async function writeCodexAuth(home: string, token: string, accountId: string): Promise<void> {
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, 'auth.json'),
    JSON.stringify({ tokens: { access_token: token, account_id: accountId } }),
    'utf8'
  );
}

function codexQuotaBody(usedPercent: number): Record<string, unknown> {
  return {
    rate_limit: {
      primary: { used_percent: usedPercent, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 },
      secondary: { used_percent: 7, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 604800 }
    }
  };
}

function codexQuotaState(usedPercent: number): ProviderUsageState {
  return {
    provider: 'codex',
    fiveHour: { usedPercentage: usedPercent, resetsAtEpochSeconds: 1_800_000_000, sourceKind: 'authenticated' },
    sevenDay: { usedPercentage: 65, resetsAtEpochSeconds: 1_900_000_000, sourceKind: 'authenticated' },
    model: 'gpt-5.4-codex',
    lastUpdatedEpochMs: Date.now(),
    stale: false,
    authenticatedStatus: 'success'
  };
}

describe('Codex home environment isolation', () => {
  let tmpDir = '';
  let homeA = '';
  let homeB = '';

  const tokenA = 'synthetic-token-home-a';
  const tokenB = 'synthetic-token-home-b';

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-codex-home-'));
    // Directory names deliberately contain spaces to cover space-safe joins.
    homeA = path.join(tmpDir, 'codex home a');
    homeB = path.join(tmpDir, 'codex home b');

    await writeCodexHome(homeA, sessionLines({
      marker: 'model-home-a', usedPercent: 11, total: 1000,
      inputTokens: 800, outputTokens: 200, cachedInputTokens: 100, reasoningTokens: 50
    }));
    await writeCodexHome(homeB, sessionLines({
      marker: 'model-home-b', usedPercent: 22, total: 2000,
      inputTokens: 1600, outputTokens: 400, cachedInputTokens: 200, reasoningTokens: 100
    }));
    await writeCodexAuth(homeA, tokenA, 'synthetic-account-a');
    await writeCodexAuth(homeB, tokenB, 'synthetic-account-b');
  });

  after(async () => {
    setCodexHome(originalCodexHome);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe('resolver', () => {
    it('keeps the historical ~/.codex default when CODEX_HOME is unset', () => {
      assert.equal(resolveCodexHome({}), defaultCodexHome());
      assert.equal(resolveCodexHome({}), path.join(os.homedir(), '.codex'));
      assert.equal(resolveCodexSessionsPath({}), path.join(defaultCodexHome(), 'sessions'));
      assert.equal(resolveCodexAuthPath({}), path.join(defaultCodexHome(), 'auth.json'));
    });

    it('treats empty or whitespace-only CODEX_HOME as unset', () => {
      assert.equal(resolveCodexHome({ CODEX_HOME: '' }), defaultCodexHome());
      assert.equal(resolveCodexHome({ CODEX_HOME: '   ' }), defaultCodexHome());
      assert.equal(resolveCodexHome({ CODEX_HOME: '\t\n' }), defaultCodexHome());
    });

    it('uses an explicit CODEX_HOME verbatim, including paths with spaces', () => {
      const configured = path.join(os.tmpdir(), 'pf configured codex home');
      assert.equal(resolveCodexHome({ CODEX_HOME: configured }), configured);
      assert.equal(resolveCodexSessionsPath({ CODEX_HOME: configured }), path.join(configured, 'sessions'));
      assert.equal(resolveCodexAuthPath({ CODEX_HOME: configured }), path.join(configured, 'auth.json'));
    });

    it('keeps a configured-but-missing home instead of falling back to the default', () => {
      const missing = path.join(tmpDir, 'missing home');
      assert.equal(resolveCodexHome({ CODEX_HOME: missing }), missing);
      assert.notEqual(resolveCodexHome({ CODEX_HOME: missing }), defaultCodexHome());
      assert.equal(resolveCodexAuthPath({ CODEX_HOME: missing }), path.join(missing, 'auth.json'));
    });

    it('defaultCodexSessionsPath follows the active process CODEX_HOME', () => {
      setCodexHome(homeA);
      try {
        assert.equal(defaultCodexSessionsPath(), path.join(homeA, 'sessions'));
        assert.equal(defaultCodexSessionsPath(), resolveCodexSessionsPath());
        setCodexHome(undefined);
        assert.equal(defaultCodexSessionsPath(), path.join(defaultCodexHome(), 'sessions'));
      } finally {
        setCodexHome(originalCodexHome);
      }
    });
  });

  describe('session scanning and day-bucket accounting follow the selected home', () => {
    it('reads each home\'s sessions independently with no cross-home leakage', async () => {
      setCodexHome(homeA);
      try {
        const stateA = await readCodexUsageState(resolveCodexSessionsPath());
        assert.equal(stateA.fiveHour?.usedPercentage, 11, 'home A quota percentages come from home A sessions');

        const bucketA = await readCodexCorrelatedTodayBucket(undefined, new Date());
        assert.equal(bucketA.available, true);
        assert.equal(bucketA.totalTokens, 1000, 'home A token totals come from home A sessions');
        assert.equal(bucketA.correlatedTurns, 1);
        assert.ok(bucketA.models.includes('model-home-a'), 'home A model marker present');
        assert.equal(bucketA.models.includes('model-home-b'), false, 'home B model marker must not leak into home A');
      } finally {
        setCodexHome(homeB);
      }

      try {
        const stateB = await readCodexUsageState(resolveCodexSessionsPath());
        assert.equal(stateB.fiveHour?.usedPercentage, 22, 'home B quota percentages come from home B sessions');

        const bucketB = await readCodexCorrelatedTodayBucket(undefined, new Date());
        assert.equal(bucketB.available, true);
        assert.equal(bucketB.totalTokens, 2000, 'home B token totals come from home B sessions');
        assert.ok(bucketB.models.includes('model-home-b'), 'home B model marker present');
        assert.equal(bucketB.models.includes('model-home-a'), false, 'home A model marker must not leak into home B');
      } finally {
        setCodexHome(originalCodexHome);
      }
    });
  });

  describe('quota and OpenAI Analytics authentication follow the same selected home', () => {
    it('reads Codex quota auth from CODEX_HOME and issues the wham usage request', async () => {
      setCodexHome(homeA);
      const calls: Array<{ endpoint: string; authorization: string | undefined }> = [];
      try {
        const outcome = await fetchAuthenticatedQuota('codex', {
          requestImpl: async (endpoint, headers) => {
            calls.push({ endpoint, authorization: headers.Authorization });
            return { ok: true, statusCode: 200, body: codexQuotaBody(11) };
          }
        });
        assert.equal(outcome.success, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].endpoint, 'https://chatgpt.com/backend-api/wham/usage');
        // assert.ok (not assert.equal) so a failure can never print a captured
        // bearer value — only the synthetic expectation appears in output.
        assert.ok(calls[0].authorization === `Bearer ${tokenA}`, 'quota bearer comes from the CODEX_HOME-selected auth file');
      } finally {
        setCodexHome(originalCodexHome);
      }
    });

    it('reports only fixed credit diagnostic categories for a quota response', async () => {
      setCodexHome(homeA);
      try {
        for (const [credits, expected] of [[undefined, 'absent'], [null, 'invalid'], [[], 'invalid'], [{ balance: 'invalid' }, 'invalid'], [{ balance: '2.75' }, 'valid']] as const) {
          const outcome = await fetchAuthenticatedQuota('codex', {
            requestImpl: async () => ({ ok: true, statusCode: 200, body: { ...codexQuotaBody(11), credits } })
          });
          assert.equal(outcome.creditObservation, expected);
        }
      } finally {
        setCodexHome(originalCodexHome);
      }
    });

    it('reads OpenAI Analytics auth from the same selected home as quota', async () => {
      setCodexHome(homeB);
      const calls: Array<{ endpoint: string; authorization: string | undefined }> = [];
      try {
        const snapshot = await fetchOpenAiAnalytics({
          requestImpl: async (endpoint, headers) => {
            calls.push({ endpoint, authorization: headers.Authorization });
            return { ok: false, statusCode: 500 };
          }
        });
        assert.equal(calls.length, 3, 'one intercepted request per analytics endpoint');
        for (const call of calls) {
          assert.ok(call.authorization === `Bearer ${tokenB}`, 'analytics bearer comes from the CODEX_HOME-selected auth file');
        }
        assert.equal(snapshot.endpoints.planLimitHistory.status, 'http_error');
      } finally {
        setCodexHome(originalCodexHome);
      }
    });

    it('keeps an explicit authPath override ahead of the environment default', async () => {
      setCodexHome(homeB);
      const calls: Array<{ authorization: string | undefined }> = [];
      try {
        await fetchOpenAiAnalytics({
          authPath: path.join(homeA, 'auth.json'),
          requestImpl: async (_endpoint, headers) => {
            calls.push({ authorization: headers.Authorization });
            return { ok: false, statusCode: 500 };
          }
        });
        assert.equal(calls.length, 3);
        for (const call of calls) {
          assert.ok(call.authorization === `Bearer ${tokenA}`, 'explicit authPath wins over CODEX_HOME');
        }
      } finally {
        setCodexHome(originalCodexHome);
      }
    });

    it('degrades to not_configured for a missing home without fallback or any request', async () => {
      const missing = path.join(tmpDir, 'absent home');
      setCodexHome(missing);
      let requests = 0;
      try {
        assert.equal(resolveCodexAuthPath(), path.join(missing, 'auth.json'), 'the missing home stays selected');

        const outcome = await fetchAuthenticatedQuota('codex', {
          requestImpl: async () => {
            requests += 1;
            return { ok: true, statusCode: 200, body: codexQuotaBody(1) };
          }
        });
        assert.equal(outcome.success, false);
        assert.equal(outcome.state.authenticatedStatus, 'not_configured');

        const snapshot = await fetchOpenAiAnalytics({
          requestImpl: async () => {
            requests += 1;
            return { ok: true, statusCode: 200, body: {} };
          }
        });
        assert.equal(snapshot.endpoints.planLimitHistory.status, 'auth_expired');
        assert.equal(requests, 0, 'no request may be issued when the selected home has no auth');
      } finally {
        setCodexHome(originalCodexHome);
      }
    });
  });

  describe('Codex-only source configuration isolates Claude', () => {
    it('omits claude from enabled local providers when only codex is configured', () => {
      const codexOnly = resolveSourcesFromRaw({ codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true } });
      assert.deepEqual(getEnabledProvidersFromSources(codexOnly), ['codex']);
      assert.equal(getEnabledProvidersFromSources(codexOnly).includes('claude'), false);
    });

    it('excludes an explicitly disabled claude entry as well', () => {
      const sources = resolveSourcesFromRaw({
        claude: { enabled: false, label: 'Claude', shortLabel: 'C', statusBar: true },
        codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
      });
      assert.deepEqual(getEnabledProvidersFromSources(sources), ['codex']);
    });

    it('never resurrects Claude history from a self archive when Claude is not in the source set', () => {
      // A retained logical identity can have Claude buckets in its archive; with
      // Claude disabled no Claude history is scanned, so there is nothing to
      // supplement and nothing for a snapshot to publish.
      const archivedClaude: SanitizedHistorySource = {
        provider: 'claude',
        sourceLabel: 'Claude',
        machineLabel: 'WATCHER',
        schemaVersion: SNAPSHOT_SCHEMA_V1,
        quotaOnly: false,
        stale: false,
        historyBuckets: [{
          dateKey: '2026-12-01',
          inputTokens: 5000,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          messages: 1,
          models: []
        }]
      };
      const result = supplementLocalHistoryWithSelfArchives({
        machineLabel: 'WATCHER',
        archiveSources: [archivedClaude],
        claudeUsageHistory: undefined,
        codexCorrelatedHistory: undefined
      });
      assert.equal(result.claudeUsageHistory, undefined);
      assert.equal(result.codexCorrelatedHistory, undefined);
    });

    it('keeps both local providers under default configuration (control)', () => {
      assert.deepEqual(getEnabledProvidersFromSources(resolveSourcesFromRaw(undefined)), ['claude', 'codex']);
    });
  });

  describe('labeled snapshot aggregation across two homes', () => {
    it('writes and reads back two distinct labeled sources without merging them', async () => {
      const stateDirA = path.join(tmpDir, 'state a');
      const stateDirB = path.join(tmpDir, 'state b');
      const sharedDir = path.join(tmpDir, 'shared snapshots');

      await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'home-a', path: sharedDir },
        stateDirA,
        [codexQuotaState(11)]
      );
      await writeMachineSnapshotIfEnabled(
        { enabled: true, machineLabel: 'home-b', path: sharedDir },
        stateDirB,
        [codexQuotaState(22)]
      );

      const read = await readMachineSnapshots({ readEnabled: true, readPath: sharedDir });
      assert.deepEqual(read.errors, []);
      assert.equal(read.snapshots.length, 2, 'both labeled sources remain visible side by side');

      const labels = read.snapshots.map(entry => entry.snapshot.machineLabel).sort();
      assert.deepEqual(labels, ['home-a', 'home-b']);

      const percentByLabel = new Map(
        read.snapshots.map(entry => [entry.snapshot.machineLabel, entry.snapshot.providerUsage?.[0]?.fiveHourUsedPercent])
      );
      assert.equal(percentByLabel.get('home-a'), 11, 'home A keeps its own values');
      assert.equal(percentByLabel.get('home-b'), 22, 'home B keeps its own values — aggregation never folds distinct accounts');
    });
  });
});

describe('Codex-derived caches are bound to the selected Codex home', () => {
  let tmpDir = '';
  const homeA = () => path.join(tmpDir, 'home a');
  const homeB = () => path.join(tmpDir, 'home b');

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-codex-cache-'));
  });

  afterEach(() => {
    setCodexHome(originalCodexHome);
  });

  after(async () => {
    setCodexHome(originalCodexHome);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function analyticsSnapshot(): OpenAiAnalyticsSnapshot {
    return {
      fetchedAtEpochMs: Date.now(),
      freshness: 'live',
      endpoints: {
        planLimitHistory: { status: 'ok' },
        dailyTokenUsage: { status: 'ok' },
        workspaceUsage: { status: 'ok' }
      }
    };
  }

  it('fingerprints the directory only, distinguishes homes, and matches the default home for unstamped caches', () => {
    const a = codexHomeFingerprint({ CODEX_HOME: homeA() });
    const b = codexHomeFingerprint({ CODEX_HOME: homeB() });
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.notEqual(a, b);
    assert.equal(a, codexHomeFingerprint({ CODEX_HOME: homeA() }), 'stable for a given home');
    assert.equal(
      codexHomeFingerprint({}),
      codexHomeFingerprint({ CODEX_HOME: '   ' }),
      'a blank CODEX_HOME is the default home'
    );
    assert.equal(cacheMatchesCodexHome(undefined, {}), true, 'a legacy unstamped cache belongs to the default home');
    assert.equal(cacheMatchesCodexHome(undefined, { CODEX_HOME: homeA() }), false, 'and never to an explicit home');
    assert.equal(cacheMatchesCodexHome(a, { CODEX_HOME: homeA() }), true);
    assert.equal(cacheMatchesCodexHome(a, { CODEX_HOME: homeB() }), false);
  });

  it('does not show one home\'s cached Codex quota under another home', async () => {
    const dir = path.join(tmpDir, 'quota-state');
    setCodexHome(homeA());
    await writeAuthenticatedQuotaCache(dir, { codex: codexQuotaState(61) });

    setCodexHome(homeA());
    assert.equal((await readAuthenticatedQuotaCache(dir)).codex?.fiveHour?.usedPercentage, 61, 'same home reads its own cache');

    setCodexHome(homeB());
    assert.equal((await readAuthenticatedQuotaCache(dir)).codex, undefined, 'a different home never inherits the cache');

    setCodexHome(undefined);
    assert.equal((await readAuthenticatedQuotaCache(dir)).codex, undefined, 'nor does the default home');
  });

  it('keeps reading a legacy unstamped quota cache for the default home only', async () => {
    const dir = path.join(tmpDir, 'quota-legacy');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'authenticated-quota-cache.json'), JSON.stringify({ providers: [codexQuotaState(33)] }), 'utf8');

    setCodexHome(undefined);
    assert.equal((await readAuthenticatedQuotaCache(dir)).codex?.fiveHour?.usedPercentage, 33);

    setCodexHome(homeB());
    assert.equal((await readAuthenticatedQuotaCache(dir)).codex, undefined);
  });

  it('does not show one home\'s cached analytics under another home', async () => {
    const dir = path.join(tmpDir, 'analytics-state');
    setCodexHome(homeA());
    await writeAnalyticsCache(dir, analyticsSnapshot());
    assert.equal((await readAnalyticsCache(dir))?.freshness, 'live');

    setCodexHome(homeB());
    assert.equal(await readAnalyticsCache(dir), undefined);

    const raw = JSON.parse(await fs.readFile(path.join(dir, 'openai-analytics-cache.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(typeof raw.codexHomeId, 'string', 'the stamp is a fingerprint string');
    assert.equal(JSON.stringify(raw).includes(homeA()), false, 'the cache never stores the home path itself');
  });

  it('rejects a structurally invalid analytics cache instead of handing it to the dashboard', async () => {
    const dir = path.join(tmpDir, 'analytics-corrupt');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'openai-analytics-cache.json');
    setCodexHome(undefined);
    for (const body of [
      { fetchedAtEpochMs: Date.now() },
      { fetchedAtEpochMs: Date.now(), endpoints: { planLimitHistory: {}, dailyTokenUsage: {}, workspaceUsage: {} } },
      { ...analyticsSnapshot(), workspaceDaily: 'not-an-array' },
      { ...analyticsSnapshot(), allowanceHistory: { days: 7, windows: 'nope' } }
    ]) {
      await fs.writeFile(file, JSON.stringify(body), 'utf8');
      assert.equal(await readAnalyticsCache(dir), undefined);
    }
    await fs.writeFile(file, JSON.stringify(analyticsSnapshot()), 'utf8');
    assert.ok(await readAnalyticsCache(dir), 'a well-formed legacy cache for the default home is still read');
  });
});
