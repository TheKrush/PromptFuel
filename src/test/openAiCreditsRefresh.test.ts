import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

// Drives the real refresh controller. `vscode` and `https` are stubbed, so nothing reaches the network,
// and CODEX_HOME plus the state directory are synthetic temporary directories.
describe('OpenAI credits across refreshes', () => {
  it('keeps the balance through skipped polls and drops it on a sign-in change or disabled provider', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-credit-refresh-'));
    const Module = require('node:module');
    const originalLoad = Module._load;
    const originalHome = process.env.CODEX_HOME;
    const authPath = path.join(root, 'auth.json');
    const writeAuth = (marker: string) => fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: marker, account_id: 'synthetic-account' } }));
    let requests = 0;
    let codexEnabled = true;
    const settings = () => ({ sources: { codex: { enabled: codexEnabled, label: 'Codex', shortLabel: 'CX' } } }) as Record<string, unknown>;
    const vscodeStub = {
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({
          get: (key: string) => settings()[key],
          inspect: (key: string) => ({ globalValue: settings()[key] })
        })
      }
    };
    const httpsStub = {
      request: (_url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => {
        requests++;
        const req = Object.assign(new EventEmitter(), {
          destroy() {},
          end() {
            const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
            onResponse(res);
            res.emit('data', Buffer.from(JSON.stringify({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } }, credits: { balance: '488.75' } })));
            res.emit('end');
          }
        });
        return req;
      }
    };
    let dispose = () => {};
    try {
      process.env.CODEX_HOME = root;
      await writeAuth('synthetic-first');
      Module._load = function (request: string, ...args: unknown[]) {
        if (request === 'vscode') return vscodeStub;
        if (request === 'node:https' || request === 'https') return httpsStub;
        return originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const controller = require('../refreshController') as typeof import('../refreshController');
      config.setInternalStateDirectory(path.join(root, 'state'));
      let text = '';
      controller.initRefreshController({ onStatusUpdate: value => { text = value; } });
      dispose = controller.disposeRefreshController;
      const refresh = () => controller.refreshNow({ allowAuthenticated: true });

      await refresh();
      assert.equal(requests, 1);
      assert.match(text, /488 cr/);

      // The same call the extension makes after a settings change: the poll is not due yet.
      await refresh();
      await controller.refreshNow();
      assert.equal(requests, 1);
      assert.match(text, /488 cr$/);

      await writeAuth('synthetic-second-sign-in');
      await refresh();
      assert.equal(requests, 1);
      assert.doesNotMatch(text, / cr\b/);

      await controller.refreshNow({ allowAuthenticated: true, manual: true });
      assert.match(text, /488 cr/);
      codexEnabled = false;
      await refresh();
      codexEnabled = true;
      await refresh();
      assert.doesNotMatch(text, / cr\b/);
    } finally {
      dispose();
      Module._load = originalLoad;
      if (originalHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalHome;
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
