import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

// Drives the real refresh controller with stubbed `vscode` and `https` and a synthetic CODEX_HOME.
describe('Codex account switch', () => {
  it('asks for a refill rebaseline once per change of account id', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-account-switch-'));
    const Module = require('node:module');
    const originalLoad = Module._load;
    const originalHome = process.env.CODEX_HOME;
    let signIn = 0;
    const writeAuth = (account?: string) => fs.writeFile(path.join(root, 'auth.json'), JSON.stringify({
      tokens: { access_token: `synthetic-${'x'.repeat(++signIn)}`, ...(account ? { account_id: account } : {}) }
    }));
    const settings: Record<string, unknown> = { sources: { codex: { enabled: true, label: 'Codex', shortLabel: 'CX' } } };
    const vscodeStub = {
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({ get: (key: string) => settings[key], inspect: (key: string) => ({ globalValue: settings[key] }) })
      }
    };
    const httpsStub = {
      request: (_url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => Object.assign(new EventEmitter(), {
        destroy() {},
        end() {
          const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
          onResponse(res);
          res.emit('data', Buffer.from(JSON.stringify({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } }, credits: { balance: '10' } })));
          res.emit('end');
        }
      })
    };
    let dispose = () => {};
    try {
      process.env.CODEX_HOME = root;
      Module._load = function (request: string, ...args: unknown[]) {
        if (request === 'vscode') return vscodeStub;
        if (request === 'node:https' || request === 'https') return httpsStub;
        return originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const controller = require('../refreshController') as typeof import('../refreshController');
      config.setInternalStateDirectory(path.join(root, 'state'));
      const rebaselines: boolean[] = [];
      controller.initRefreshController({
        onStatusUpdate: () => {},
        onLiveQuota: async (_provider, _state, accountChanged) => { rebaselines.push(accountChanged); }
      });
      dispose = controller.disposeRefreshController;
      const refresh = async (account?: string) => {
        await writeAuth(account);
        await controller.refreshNow({ allowAuthenticated: true, manual: true });
      };

      await refresh();
      await refresh();
      await refresh('synthetic-a');
      await refresh('synthetic-a');
      await refresh('synthetic-b');
      await refresh('synthetic-b');
      // No account id at first: no rebaseline; gaining one and switching each count once.
      assert.deepEqual(rebaselines, [false, false, true, false, true, false]);
    } finally {
      dispose();
      Module._load = originalLoad;
      if (originalHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalHome;
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
