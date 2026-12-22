import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

// Drives the real controller against a loopback server. `vscode` and `https` are stubbed before any
// application module loads; HOME and the credential are synthetic temporary files.
describe('refresh cycle after an interrupted quota response', () => {
  it('recovers, keeps one request at a time and waits out backoff', { timeout: 20000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-recover-'));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    await fs.mkdir(path.join(root, '.claude'), { recursive: true });
    await fs.writeFile(path.join(root, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-token' } }));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.CODEX_HOME = path.join(root, 'codex');
    delete process.env.CLAUDE_CONFIG_DIR;

    let cut = true;
    let requests = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      res.on('close', () => { inFlight--; });
      if (cut) {
        res.writeHead(200, { 'content-length': '1000' });
        res.write('{');
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      }
      res.end(JSON.stringify({ five_hour: { utilization: 30, resets_at: new Date(Date.now() + 3600000).toISOString() } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };

    const disposable = { dispose() {} };
    const settings: Record<string, unknown> = { sources: { claude: { enabled: true, label: 'Claude', shortLabel: 'CL' } } };
    const vscodeStub = {
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({ get: (key: string) => settings[key], inspect: (key: string) => ({ globalValue: settings[key] }) }),
        createFileSystemWatcher: () => ({ onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} })
      },
      Uri: { file: (fsPath: string) => ({ fsPath }) },
      RelativePattern: class { constructor(readonly base: unknown, readonly pattern: string) {} },
      MarkdownString: class { constructor(public value: string) {} appendMarkdown(v: string) { this.value += v; } appendText() {} }
    };
    const Module = require('node:module');
    const originalLoad = Module._load;
    const realNow = Date.now;
    let dispose = () => {};
    try {
      Module._load = function (request: string, ...args: unknown[]) {
        if (request === 'vscode') { return vscodeStub; }
        if (request === 'node:https' || request === 'https') {
          return { request: (_url: string, options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void) =>
            http.request(`http://127.0.0.1:${port}/`, { ...options, agent: false }, onResponse) };
        }
        return originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const controller = require('../refreshController') as typeof import('../refreshController');
      config.setInternalStateDirectory(path.join(root, 'state'));
      let text = '';
      controller.initRefreshController({ onStatusUpdate: value => { text = value; } });
      dispose = () => { controller.clearResetRefreshTimer(); controller.disposeRefreshController(); };

      // Callers arriving while the request is failing share the cycle rather than opening requests.
      await Promise.all([1, 2, 3].map(() => controller.refreshNow({ allowAuthenticated: true })));
      assert.equal(requests, 1);

      cut = false;
      await controller.refreshNow({ allowAuthenticated: true });
      assert.equal(requests, 1, 'still inside the poll delay and backoff');

      Date.now = () => realNow() + 10 * 60_000;
      await controller.refreshNow({ allowAuthenticated: true });
      assert.equal(requests, 2);
      assert.equal(maxInFlight, 1);
      assert.match(text, /70%/);
    } finally {
      Date.now = realNow;
      Module._load = originalLoad;
      dispose();
      server.closeAllConnections();
      server.close();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
