import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { buildPromptFuelPanelHtml } from '../../panel/promptFuelPanelView';
import type { UsageDashboardModel } from '../../panel/usageDashboardModel';

class PageNode {
  innerHTML = '';
  textContent = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  private readonly attributes: Record<string, string> = {};
  private readonly clicks: Array<() => void> = [];
  readonly classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  constructor(readonly id: string, attributes: Record<string, string> = {}) { Object.assign(this.attributes, attributes); }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(name: string, listener: () => void) { if (name === 'click') this.clicks.push(listener); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  click() { for (const listener of this.clicks) listener(); }
}

export interface DashboardPage {
  show(model: UsageDashboardModel): void;
  /** Keys of the tabs a person can see. */
  tabs(): string[];
  /** Clicks a visible tab. */
  open(tab: string): void;
  /** Markup of everything now on the page. */
  html(): string;
  /** The same as a person reads it, on one line. */
  text(): string;
  posted: Array<{ command: string }>;
  click(id: string): void;
}

/** Executes the shipped dashboard script against the elements that the shipped HTML declares. */
export function openDashboardPage(): DashboardPage {
  const markup = buildPromptFuelPanelHtml('panel.css', 'panel.js', 'vscode-webview:');
  const nodes = new Map([...markup.matchAll(/<\w+[^>]*\sid="([^"]+)"/g)].map(([, id]) => [id, new PageNode(id)]));
  const tabs = [...markup.matchAll(/data-provider-tab="([^"]+)"/g)].map(([, key]) => new PageNode(key, { 'data-provider-tab': key }));
  const posted: Array<{ command: string }> = [];
  let onMessage: (event: { data: unknown }) => void = () => {};
  const script = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'media', 'promptFuelPanel.js'), 'utf8');
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: (message: { command: string }) => { posted.push(JSON.parse(JSON.stringify(message))); }, getState: () => undefined, setState() {} }),
    document: {
      body: new PageNode('body'),
      getElementById: (id: string) => nodes.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: (selector: string) => selector === '.tab' ? tabs : []
    },
    window: { addEventListener: (name: string, listener: typeof onMessage) => { if (name === 'message') onMessage = listener; } },
    setTimeout: () => undefined, clearTimeout: () => undefined
  });
  const html = () => [...nodes.values()].filter(node => !node.hidden).map(node => node.innerHTML).join('\n');
  return {
    show: model => onMessage({ data: { command: 'usageDashboardModel', model: JSON.parse(JSON.stringify(model)) } }),
    tabs: () => tabs.filter(tab => !tab.hidden).map(tab => tab.id),
    open: key => {
      const tab = tabs.find(entry => entry.id === key && !entry.hidden);
      if (!tab) throw new Error(`no visible tab "${key}"`);
      tab.click();
    },
    html,
    text: () => html().replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(),
    posted,
    click: id => nodes.get(id)?.click()
  };
}
