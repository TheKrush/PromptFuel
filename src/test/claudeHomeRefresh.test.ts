import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Drives the real controller and watchers. No application module may be imported statically here:
// `vscode` and `https` have to be stubbed before anything loads them. HOME, CLAUDE_CONFIG_DIR,
// CODEX_HOME, the credential and the transcripts are all synthetic temporary files.
describe('Claude configuration directory across a refresh', () => {
  it('drives quota, history, watchers and tooltip from the selected directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-claude-refresh-'));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    const alternate = path.join(root, 'claude-work');
    for (const [dir, token, inputTokens] of [[path.join(root, '.claude'), 'synthetic-default-token', 100], [alternate, 'synthetic-alternate-token', 7]] as const) {
      await fs.mkdir(path.join(dir, 'projects', 'synthetic'), { recursive: true });
      await fs.writeFile(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
      await fs.writeFile(path.join(dir, 'projects', 'synthetic', 'session.jsonl'), JSON.stringify({
        type: 'assistant', timestamp: new Date().toISOString(),
        message: { model: 'claude-synthetic', usage: { input_tokens: inputTokens, output_tokens: 0 } }
      }) + '\n');
    }
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.CODEX_HOME = path.join(root, 'codex');
    const Module = require('node:module');
    const originalLoad = Module._load;
    const tokens: string[] = [];
    const watched: string[] = [];
    const disposable = { dispose() {} };
    const settings: Record<string, unknown> = { sources: { claude: { enabled: true, label: 'Claude', shortLabel: 'CL' } } };
    const vscodeStub = {
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({ get: (key: string) => settings[key], inspect: (key: string) => ({ globalValue: settings[key] }) }),
        createFileSystemWatcher: (pattern: { base: string; pattern: string }) => {
          watched.push(path.join(pattern.base, pattern.pattern));
          return { onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} };
        }
      },
      Uri: { file: (fsPath: string) => ({ fsPath }) },
      RelativePattern: class { base: string; constructor(base: { fsPath: string }, readonly pattern: string) { this.base = base.fsPath; } },
      MarkdownString: class { text: string[] = []; constructor(public value: string) {} appendMarkdown(v: string) { this.value += v; } appendText(v: string) { this.text.push(v); } }
    };
    const httpsStub = {
      request: (_url: string, options: { headers: Record<string, string> }, onResponse: (res: EventEmitter) => void) => {
        tokens.push(options.headers.Authorization);
        return Object.assign(new EventEmitter(), {
          destroy() {},
          end() {
            const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
            onResponse(res);
            res.emit('data', Buffer.from(JSON.stringify({ five_hour: { utilization: 30, resets_at: new Date(Date.now() + 3600000).toISOString() } })));
            res.emit('end');
          }
        });
      }
    };
    let dispose = () => {};
    let stopWatchers = () => {};
    try {
      process.env.CLAUDE_CONFIG_DIR = alternate;
      Module._load = function (request: string, ...args: unknown[]) {
        if (request === 'vscode') return vscodeStub;
        if (request === 'node:https' || request === 'https') return httpsStub;
        return originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const controller = require('../refreshController') as typeof import('../refreshController');
      const watchers = require('../watchers') as typeof import('../watchers');
      const statusBar = require('../statusBar') as typeof import('../statusBar');
      config.setInternalStateDirectory(path.join(root, 'controller-state'));

      stopWatchers = () => { watchers.disposeWatchers(); watchers.clearRefreshTimers(); };
      watchers.configureWatchers({ subscriptions: [] } as never, { onRefresh() {}, onClearResetRefresh() {} });
      assert.ok(watched.includes(path.join(alternate, 'projects', '**/*.jsonl')));
      assert.ok(!watched.some(entry => entry.startsWith(path.join(root, '.claude'))));

      let text = '';
      controller.initRefreshController({ onStatusUpdate: value => { text = value; } });
      dispose = () => { controller.clearResetRefreshTimer(); controller.disposeRefreshController(); };
      await controller.refreshNow({ allowAuthenticated: true });
      assert.deepEqual(tokens, ['Bearer synthetic-alternate-token']);
      assert.match(text, /70%/);
      const deadline = Date.now() + 5000;
      while (!controller.getHistoryViews().claudeUsageHistory?.available && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(controller.getHistoryViews().claudeUsageHistory?.totalTokens, 7);

      const item = { show() {} } as never as { show(): void; tooltip: { text: string[] } };
      statusBar.applyStatusBarItem(item as never, 'status', 'tooltip', false, true);
      assert.deepEqual(item.tooltip.text, [`Claude home: ${alternate}`]);
      delete process.env.CLAUDE_CONFIG_DIR;
      statusBar.applyStatusBarItem(item as never, 'status', 'tooltip', false, true);
      assert.deepEqual(item.tooltip.text, []);
    } finally {
      stopWatchers();
      dispose();
      Module._load = originalLoad;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
