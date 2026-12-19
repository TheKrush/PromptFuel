import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  bridgeMatchesClaudeHome, claudeHomeFingerprint, defaultClaudeHome, nonDefaultClaudeHome,
  resolveClaudeCredentialsPath, resolveClaudeHome, resolveClaudeProjectsPath
} from '../claudeHome';
import { readAuthenticatedQuotaCache, writeAuthenticatedQuotaCache } from '../providers/authenticatedQuota';
import { readClaudeBridgeState } from '../providers/claudeBridge';
import { defaultClaudeProjectsPath } from '../providers/claudeDayBucketScanner';
import { makeClaudeHistoryCache, readClaudeHistoryIncremental } from '../providers/historyCache';
import type { ProviderUsageState } from '../types';

// Every directory, transcript and credential here is synthetic. HOME is redirected too, so the
// "default" directory is a temporary one, and nothing here makes a request.
describe('Claude configuration directory isolation', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  let root = '';
  let alternate = '';

  const select = (dir: string | undefined) => {
    if (dir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = dir;
  };
  const seed = async (claudeHome: string, token: string, inputTokens: number) => {
    await fs.mkdir(path.join(claudeHome, 'projects', 'synthetic'), { recursive: true });
    await fs.writeFile(path.join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
    await fs.writeFile(path.join(claudeHome, 'projects', 'synthetic', 'session.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(),
      message: { model: 'claude-synthetic', usage: { input_tokens: inputTokens, output_tokens: 0 } }
    }) + '\n');
  };

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-claude-home-'));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.CODEX_HOME = path.join(root, 'codex');
    alternate = path.join(root, 'claude-work');
    await seed(path.join(root, '.claude'), 'synthetic-default-token', 100);
    await seed(alternate, 'synthetic-alternate-token', 7);
  });

  after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('resolves the default, an explicit directory, and a missing one without fallback', () => {
    for (const unset of [undefined, '  ']) {
      select(unset);
      assert.equal(resolveClaudeHome(), path.join(root, '.claude'));
      assert.equal(nonDefaultClaudeHome(), undefined);
    }
    select(defaultClaudeHome() + path.sep);
    assert.equal(nonDefaultClaudeHome(), undefined);
    for (const dir of [alternate, path.join(root, 'missing')]) {
      select(dir);
      assert.equal(resolveClaudeHome(), dir);
      assert.equal(nonDefaultClaudeHome(), dir);
      assert.equal(defaultClaudeProjectsPath(), path.join(dir, 'projects'));
      assert.equal(resolveClaudeProjectsPath(), path.join(dir, 'projects'));
      assert.equal(resolveClaudeCredentialsPath(), path.join(dir, '.credentials.json'));
    }
  });

  it('scans only the selected directory and discards cached history when it changes', async () => {
    const cache = makeClaudeHistoryCache();
    const read = async (dir: string | undefined) => {
      select(dir);
      return readClaudeHistoryIncremental(resolveClaudeProjectsPath(), 7, cache);
    };
    assert.equal((await read(undefined)).totalTokens, 100);
    assert.equal((await read(alternate)).totalTokens, 7);
    const missing = await read(path.join(root, 'missing'));
    assert.equal(missing.totalTokens, 0);
    assert.equal(missing.filesFound, 0);
    assert.equal((await read(undefined)).totalTokens, 100);
  });

  it('never serves cached quota to another directory and keeps legacy caches for the default', async () => {
    const stateDir = path.join(root, 'quota-state');
    const claude: ProviderUsageState = { provider: 'claude', source: 'synthetic', fiveHour: { usedPercentage: 12 }, lastUpdatedEpochMs: Date.now() };
    const read = async (dir: string | undefined) => {
      select(dir);
      return (await readAuthenticatedQuotaCache(stateDir)).claude;
    };
    select(alternate);
    await writeAuthenticatedQuotaCache(stateDir, { claude });
    assert.ok(await read(alternate));
    assert.equal(await read(undefined), undefined);
    assert.equal(await read(path.join(root, 'missing')), undefined);

    await fs.writeFile(path.join(stateDir, 'authenticated-quota-cache.json'), JSON.stringify({ providers: [claude] }));
    assert.ok(await read(undefined));
    assert.equal(await read(alternate), undefined);
  });

  it('accepts an unstamped bridge file only for the default and a stamped one only for its own directory', async () => {
    const stateDir = path.join(root, 'bridge-state');
    await fs.mkdir(stateDir, { recursive: true });
    const read = async (dir: string | undefined, stamp: unknown) => {
      select(dir);
      await fs.writeFile(path.join(stateDir, 'claude.json'), JSON.stringify({ fiveHour: { usedPercentage: 42 }, lastUpdatedEpochMs: Date.now(), claudeConfigDir: stamp }));
      return readClaudeBridgeState(stateDir);
    };
    assert.equal((await read(undefined, undefined)).fiveHour?.usedPercentage, 42);
    assert.equal((await read(alternate, alternate)).fiveHour?.usedPercentage, 42);
    assert.equal((await read(undefined, path.join(root, '.claude'))).fiveHour?.usedPercentage, 42);
    for (const [dir, stamp] of [[alternate, undefined], [undefined, alternate], [alternate, path.join(root, '.claude')], [undefined, 7], [undefined, '']] as const) {
      const state = await read(dir, stamp);
      assert.equal(state.fiveHour, undefined, `selected=${dir} stamp=${stamp}`);
      assert.ok(!JSON.stringify(state).includes(root), 'a rejected bridge does not echo directories');
    }
    assert.ok(!('claudeConfigDir' in await read(alternate, alternate)));
    assert.equal(bridgeMatchesClaudeHome(alternate + path.sep, { CLAUDE_CONFIG_DIR: alternate }), true);
    assert.notEqual(claudeHomeFingerprint({ CLAUDE_CONFIG_DIR: alternate }), claudeHomeFingerprint({}));
  });
});
