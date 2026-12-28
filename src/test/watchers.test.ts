import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';

// `vscode` is stubbed. Several windows or machines watch one shared snapshot folder.
describe('snapshot folder watchers', () => {
  it('ask for a read-only refresh unless something local changed too', async () => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const shared = path.join(os.tmpdir(), 'promptfuel-shared-folder');
    const watchers: { base: string; glob: string; change: (uri: { fsPath: string }) => void }[] = [];
    const vscodeStub = {
      Uri: { file: (fsPath: string) => ({ fsPath }) },
      RelativePattern: class { constructor(readonly baseUri: { fsPath: string }, readonly pattern: string) {} },
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({ get: (key: string) => key === 'snapshot.path' ? shared : undefined, inspect: (key: string) => key === 'snapshot.path' ? { globalValue: shared } : undefined }),
        createFileSystemWatcher: (pattern: { baseUri: { fsPath: string }; pattern: string }) => {
          const watcher = { base: pattern.baseUri.fsPath, glob: pattern.pattern, change: (_uri: { fsPath: string }) => {} };
          watchers.push(watcher);
          return {
            onDidCreate: () => {},
            onDidChange: (handler: (uri: { fsPath: string }) => void) => { watcher.change = handler; },
            onDidDelete: () => {},
            dispose: () => {}
          };
        }
      }
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 800));
    try {
      Module._load = function (request: string, ...args: unknown[]) {
        return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...args);
      };
      const config = require('../config') as typeof import('../config');
      const module = require('../watchers') as typeof import('../watchers');
      config.setInternalStateDirectory(path.join(os.tmpdir(), 'promptfuel-watcher-state'));
      const requests: unknown[][] = [];
      module.configureWatchers({} as never, { onRefresh: (...request) => requests.push(request), onClearResetRefresh: () => {} });
      const other = watchers.find(item => item.glob === '*-latest.json');
      const archive = watchers.find(item => item.glob === '**/*.json');
      const local = watchers.find(item => item.glob === '**/*.jsonl');
      assert.ok(other && archive && local);

      other.change({ fsPath: path.join(shared, 'OTHER-latest.json') });
      archive.change({ fsPath: path.join(shared, 'archive', 'OTHER', '2026-01.json') });
      await settle();
      assert.deepEqual(requests, [['watcher', true]]);

      local.change({ fsPath: path.join(local.base, 'session.jsonl') });
      other.change({ fsPath: path.join(shared, 'OTHER-latest.json') });
      await settle();
      assert.deepEqual(requests[1], ['watcher', false]);

      other.change({ fsPath: path.join(shared, 'OTHER-latest.json') });
      await settle();
      assert.deepEqual(requests[2], ['watcher', true]);
      module.disposeWatchers();
      module.clearRefreshTimers();
    } finally {
      Module._load = originalLoad;
    }
  });
});
