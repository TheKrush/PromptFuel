import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// `vscode` is stubbed; the state directory is a synthetic temporary directory.
describe('state shared by several windows', () => {
  it('alerts for a refill another window recorded, and ignores workspace sources for Bonus Fuel', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-windows-'));
    const Module = require('node:module');
    const originalLoad = Module._load;
    const messages: string[] = [];
    let muted = true;
    const values: Record<string, unknown> = { 'refills.notifyFiveHour': true };
    const vscodeStub = {
      window: {
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        showInformationMessage: async (message: string) => { messages.push(message); return undefined; }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key: string) => values[key],
          // The workspace turns Codex off; the user level says nothing.
          inspect: (key: string) => key === 'sources' ? { workspaceValue: { codex: { enabled: false } } } : undefined
        })
      }
    };
    try {
      Module._load = function (request: string, ...args: unknown[]) {
        return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const service = require('../refills/service') as typeof import('../refills/service');
      const ledger = require('../refills/ledger') as typeof import('../refills/ledger');
      const claudeHome = require('../claudeHome') as typeof import('../claudeHome');
      const bonus = require('../bonusFuel/register') as typeof import('../bonusFuel/register');
      config.setInternalStateDirectory(root);
      service.initRefillService({ workspaceState: { get: () => muted, update: async () => {} } } as never);

      // Another window records the refill.
      const now = Date.now();
      const reset = Math.floor(now / 1000) - 60;
      const observe = (home: string, used: number, atMs: number, resetsAt: number) => ledger.observeLiveQuota(root, {
        provider: 'claude',
        home,
        readings: [{ provider: 'claude', windowId: '5h', windowSeconds: 18000, used, resetsAt, observedAtMs: atMs }]
      }, atMs);
      const nothingNew = { provider: 'claude' as const };

      // A window on a different provider home recorded a refill; it is not this window's.
      await observe('another-home', 80, now - 3_600_000, reset);
      assert.equal((await observe('another-home', 2, now - 1000, reset + 18000)).length, 1);
      muted = false;
      await service.observeRefills('claude', nothingNew, false);
      assert.equal(messages.length, 0);
      assert.equal(service.getRefillContext().events.length, 0);
      muted = true;

      const own = claudeHome.claudeHomeFingerprint();
      await observe(own, 80, now - 3_600_000, reset);
      assert.equal((await observe(own, 2, now - 1000, reset + 18000)).length, 1);
      await service.observeRefills('claude', nothingNew, false);
      assert.equal(messages.length, 0, 'a muted window shows nothing and claims nothing');
      muted = false;
      await service.observeRefills('claude', nothingNew, false);
      await service.observeRefills('claude', nothingNew, false);
      assert.equal(messages.length, 1);
      assert.equal(service.getRefillContext().events.length, 1);

      assert.deepEqual(bonus.readBonusFuelConfig().providers.sort(), ['anthropic', 'openai']);
    } finally {
      Module._load = originalLoad;
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
