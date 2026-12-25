import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/** One answer from the stubbed quota service: an HTTP reply, or a connection that drops without one. */
export type QuotaReply = { status: number; body?: unknown; headers?: Record<string, string> } | 'drop';

export interface QuotaRequest {
  url: string;
  authorization: string;
}

export interface ControllerHarness {
  root: string;
  controller: typeof import('../../refreshController');
  /** Requests that reached the network layer, in order. */
  requests: QuotaRequest[];
  /** Everything written to the output channel. */
  logs: string[];
  /** Latest status bar text and tooltip. */
  status: { text: string; tooltip: string };
  /** Every status bar text, in the order it was shown. */
  shown: string[];
  settings: Record<string, unknown>;
  setReply(reply: QuotaReply | ((request: QuotaRequest) => QuotaReply)): void;
  /** Moves the clock forward. */
  advance(ms: number): void;
  now(): number;
  writeClaudeCredentials(content: unknown): Promise<void>;
  removeClaudeCredentials(): Promise<void>;
  state(provider: string): import('../../types').ProviderUsageState | undefined;
  /** Drops every loaded application module and loads the controller again, as a VS Code restart does. */
  restart(): void;
  dispose(): Promise<void>;
}

export interface HarnessOptions {
  settings?: Record<string, unknown>;
  /** Added to, or replacing, the minimal `vscode` stub. */
  vscode?: Record<string, unknown>;
  /** Replaces modules by the exact string used to import them. */
  modules?: Record<string, (original: () => unknown) => unknown>;
}

export const CLAUDE_ONLY = { claude: { enabled: true, label: 'Claude', shortLabel: 'C' } };

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;
const APP_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Runs the real refresh controller against a temporary home, a stubbed `vscode` and a stubbed
 * network, so behavior is checked end to end without reading a real sign-in.
 */
export async function createControllerHarness(options: HarnessOptions = {}): Promise<ControllerHarness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-controller-'));
  const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.CODEX_HOME = path.join(root, 'codex');
  delete process.env.CLAUDE_CONFIG_DIR;
  await fs.mkdir(path.join(root, '.claude'), { recursive: true });

  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;

  const requests: QuotaRequest[] = [];
  const logs: string[] = [];
  const status = { text: '', tooltip: '' };
  const shown: string[] = [];
  const settings: Record<string, unknown> = { sources: CLAUDE_ONLY, ...options.settings };
  let reply: (request: QuotaRequest) => QuotaReply = () => ({ status: 500 });

  const disposable = { dispose() {} };
  const vscodeStub = {
    window: { createOutputChannel: () => ({ appendLine: (line: string) => { logs.push(line); }, dispose() {} }) },
    workspace: {
      getConfiguration: () => ({
        get: (key: string) => settings[key],
        inspect: (key: string) => ({ globalValue: settings[key] }),
        update: async (key: string, value: unknown) => { settings[key] = value; }
      }),
      onDidChangeConfiguration: () => disposable,
      createFileSystemWatcher: () => ({ onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} })
    },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    RelativePattern: class { constructor(readonly base: unknown, readonly pattern: string) {} },
    MarkdownString: class { constructor(public value: string) {} appendMarkdown(text: string) { this.value += text; } appendText() {} },
    ...options.vscode
  };
  const httpsStub = {
    request: (url: string, requestOptions: { headers: Record<string, string> }, onResponse: (response: EventEmitter) => void) => {
      const request = { url, authorization: requestOptions.headers.Authorization };
      requests.push(request);
      const answer = reply(request);
      return Object.assign(new EventEmitter(), {
        destroy() {},
        end(this: EventEmitter) {
          if (answer === 'drop') {
            setImmediate(() => this.emit('error', new Error('connection dropped')));
            return;
          }
          const response = Object.assign(new EventEmitter(), { statusCode: answer.status, headers: answer.headers ?? {}, resume() {}, destroy() {} });
          onResponse(response);
          setImmediate(() => {
            response.emit('data', Buffer.from(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {})));
            response.emit('end');
          });
        }
      });
    }
  };

  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, ...args: unknown[]) {
    if (request === 'vscode') return vscodeStub;
    if (request === 'node:https' || request === 'https') return httpsStub;
    const replacement = options.modules?.[request];
    const original = () => originalLoad.call(this, request, ...args);
    return replacement ? replacement(original) : original();
  };

  let controller!: typeof import('../../refreshController');
  const unload = () => {
    controller?.clearResetRefreshTimer();
    controller?.disposeRefreshController();
    for (const file of Object.keys(require.cache)) {
      if (file.startsWith(APP_ROOT + path.sep) && !file.startsWith(path.join(APP_ROOT, 'test') + path.sep)) {
        delete require.cache[file];
      }
    }
  };
  const load = () => {
    const config = require('../../config') as typeof import('../../config');
    config.setInternalStateDirectory(path.join(root, 'state'));
    controller = require('../../refreshController') as typeof import('../../refreshController');
    controller.initRefreshController({ onStatusUpdate: (text, tooltip) => { status.text = text; status.tooltip = tooltip; shown.push(text); } });
  };
  unload();
  load();

  const credentialsPath = path.join(root, '.claude', '.credentials.json');
  return {
    root,
    get controller() { return controller; },
    requests,
    logs,
    status,
    shown,
    settings,
    setReply(next) { reply = typeof next === 'function' ? next : () => next; },
    advance(ms) { offset += ms; },
    now: () => Date.now(),
    writeClaudeCredentials: content => fs.writeFile(credentialsPath, typeof content === 'string' ? content : JSON.stringify(content)),
    removeClaudeCredentials: () => fs.rm(credentialsPath, { force: true }),
    state: provider => controller.getLatestUsageState().providerStates.find(entry => entry.provider === provider),
    restart() { unload(); load(); },
    async dispose() {
      unload();
      Module._load = originalLoad;
      Date.now = realNow;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}
