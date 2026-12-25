import * as path from 'node:path';
import { createControllerHarness, type ControllerHarness, type HarnessOptions } from './controllerHarness';

type Listener = (message: unknown) => unknown;

/** A webview that records what the extension posts and lets a test speak as the page. */
export class FakeWebview {
  html = '';
  options: unknown;
  cspSource = 'vscode-webview:';
  readonly posted: Array<Record<string, any>> = [];
  private readonly listeners: Listener[] = [];
  asWebviewUri(uri: { fsPath: string }) { return { toString: () => uri.fsPath }; }
  onDidReceiveMessage(listener: Listener) { this.listeners.push(listener); return { dispose() {} }; }
  async postMessage(message: Record<string, any>) { this.posted.push(message); return true; }
  async send(message: unknown): Promise<void> { for (const listener of this.listeners) await listener(message); }
  last(command: string): Record<string, any> | undefined { return [...this.posted].reverse().find(message => message.command === command); }
}

export interface ExtensionHarness extends ControllerHarness {
  /** Runs a contributed command. */
  run(command: string): Promise<unknown>;
  /** Commands run through `vscode.commands.executeCommand`. */
  executed: string[];
  /** Webview panels by view type, most recent first. */
  panel(viewType: string): FakeWebview;
  sidebar: FakeWebview;
  /** Chooses the quick pick entry with this label the next time one opens. */
  pickNext(label: string): void;
  /** Reasons given to refreshManually and options given to refreshNow, in order. */
  refreshes: Array<{ manual?: string; options?: Record<string, unknown> }>;
}

/** Activates the real extension on top of the controller harness. */
export async function activateExtension(options: HarnessOptions & { trackRefreshes?: boolean } = {}): Promise<ExtensionHarness> {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const executed: string[] = [];
  const panels: Array<{ viewType: string; webview: FakeWebview }> = [];
  const sidebar = new FakeWebview();
  const refreshes: ExtensionHarness['refreshes'] = [];
  let pick: string | undefined;
  let resolveSidebar: ((view: unknown) => void) | undefined;
  const disposable = { dispose() {} };
  const uri = (fsPath: string) => ({ fsPath, toString: () => fsPath });

  const harness = await createControllerHarness({
    ...options,
    vscode: {
      window: {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
        registerWebviewViewProvider: (_id: string, provider: { resolveWebviewView(view: unknown): void }) => {
          resolveSidebar = view => provider.resolveWebviewView(view);
          return disposable;
        },
        createWebviewPanel: (viewType: string) => {
          const webview = new FakeWebview();
          panels.unshift({ viewType, webview });
          return { webview, viewType, visible: true, active: true, reveal() {}, dispose() {}, onDidDispose: () => disposable, onDidChangeViewState: () => disposable };
        },
        showQuickPick: async (items: Array<{ label: string }>) => items.find(item => item.label === pick),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async (message: string) => { throw new Error(message); }
      },
      commands: {
        registerCommand: (id: string, run: (...args: unknown[]) => unknown) => { commands.set(id, run); return disposable; },
        executeCommand: async (id: string, ...args: unknown[]) => { executed.push(id); return commands.get(id)?.(...args); }
      },
      env: { clipboard: { writeText: async () => {} }, openExternal: async () => true },
      Uri: { file: uri, joinPath: (base: { fsPath: string }, ...parts: string[]) => uri(path.join(base.fsPath, ...parts)), parse: uri },
      ViewColumn: { Active: -1, One: 1 },
      StatusBarAlignment: { Left: 1, Right: 2 },
      ExtensionMode: { Production: 1, Development: 2, Test: 3 },
      ConfigurationTarget: { Global: 1 },
      QuickPickItemKind: { Separator: -1, Default: 0 },
      ThemeColor: class { constructor(readonly id: string) {} },
      ...options.vscode
    },
    modules: {
      ...options.modules,
      ...(options.trackRefreshes ? {
        './refreshController': (load: () => unknown) => {
          const original = load() as typeof import('../../refreshController');
          return {
            ...original,
            refreshManually: (manual: 'manual' | 'dashboard' = 'manual') => { refreshes.push({ manual }); return original.refreshManually(manual); },
            refreshNow: (given: Record<string, unknown>) => { refreshes.push({ options: given }); return original.refreshNow(given); }
          };
        }
      } : {})
    }
  });

  const extension = require('../../extension') as typeof import('../../extension');
  const projectRoot = path.resolve(__dirname, '..', '..', '..');
  const memento = () => {
    const values = new Map<string, unknown>();
    return { get: (key: string) => values.get(key), update: async (key: string, value: unknown) => { values.set(key, value); }, keys: () => [...values.keys()] };
  };
  await extension.activate({
    subscriptions: [],
    extensionPath: projectRoot,
    extensionUri: uri(projectRoot),
    extensionMode: 3,
    globalStorageUri: uri(path.join(harness.root, 'state')),
    globalState: memento(),
    workspaceState: memento(),
    extension: { packageJSON: { version: '0.0.0-test' } }
  } as never);
  resolveSidebar?.({ webview: sidebar, visible: true, onDidDispose: () => disposable, onDidChangeVisibility: () => disposable });

  const disposeHarness = harness.dispose.bind(harness);
  return Object.assign(Object.create(harness) as ControllerHarness, {
    run: async (command: string) => {
      const handler = commands.get(command);
      if (!handler) throw new Error(`command ${command} is not registered`);
      return handler();
    },
    executed,
    panel: (viewType: string) => {
      const found = panels.find(entry => entry.viewType === viewType);
      if (!found) throw new Error(`no ${viewType} panel; open: ${panels.map(entry => entry.viewType).join(', ')}`);
      return found.webview;
    },
    sidebar,
    pickNext: (label: string) => { pick = label; },
    refreshes,
    dispose: async () => { extension.deactivate(); await disposeHarness(); }
  });
}
