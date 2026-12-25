import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import type { FuelSidebarModel } from '../../sidebar/fuelSidebarModel';

/** The small part of the DOM that media/fuelSidebar.js uses. */
export class FakeElement {
  className = '';
  type = '';
  title = '';
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  readonly attributes: Record<string, string> = {};
  private ownText = '';
  private readonly listeners: Record<string, Array<() => void>> = {};
  readonly classList = {
    add: (name: string) => { this.className = [...this.classes, name].join(' '); },
    contains: (name: string) => this.classes.includes(name)
  };

  constructor(readonly tagName: string) {}

  get classes(): string[] { return this.className.split(/\s+/).filter(Boolean); }
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.children = []; this.ownText = String(value); }
  set innerHTML(_value: string) { throw new Error('the sidebar must build its DOM without parsing HTML'); }

  appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  addEventListener(name: string, listener: () => void): void { (this.listeners[name] ??= []).push(listener); }
  click(): void { for (const listener of this.listeners.click ?? []) listener(); }

  /** Every descendant carrying the class, in document order. */
  all(className: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.classList.contains(className) ? [child] : []), ...child.all(className)]);
  }

  one(className: string): FakeElement {
    const found = this.all(className);
    if (found.length !== 1) throw new Error(`expected one .${className}, found ${found.length}`);
    return found[0];
  }
}

export interface SidebarPage {
  root: FakeElement;
  posted: Array<{ command: string }>;
  savedState(): unknown;
  button(id: 'fuelRefreshBtn' | 'fuelDashboardBtn' | 'fuelSettingsBtn'): FakeElement;
  show(model: FuelSidebarModel): void;
  /** Rendered source sections, in order. */
  sources(): FakeElement[];
}

/** Executes the shipped sidebar script against the fake DOM. */
export function openSidebar(initialState?: unknown): SidebarPage {
  const script = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'media', 'fuelSidebar.js'), 'utf8');
  const elements: Record<string, FakeElement> = {};
  for (const id of ['fuelSidebar', 'fuelRefreshBtn', 'fuelDashboardBtn', 'fuelSettingsBtn']) {
    elements[id] = new FakeElement('div');
  }
  const posted: Array<{ command: string }> = [];
  let saved = initialState;
  let onMessage: (event: { data: unknown }) => void = () => {};
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({
      getState: () => saved,
      setState: (value: unknown) => { saved = JSON.parse(JSON.stringify(value)); },
      postMessage: (message: { command: string }) => { posted.push(JSON.parse(JSON.stringify(message))); }
    }),
    document: {
      getElementById: (id: string) => elements[id],
      createElement: (tag: string) => new FakeElement(tag)
    },
    window: { addEventListener: (name: string, listener: typeof onMessage) => { if (name === 'message') onMessage = listener; } },
    Date, Math, Number, String, Object, Array
  });
  return {
    root: elements.fuelSidebar,
    posted,
    savedState: () => saved,
    button: id => elements[id],
    show: model => onMessage({ data: { command: 'fuelSidebarModel', model: JSON.parse(JSON.stringify(model)) } }),
    sources: () => elements.fuelSidebar.all('fuel-group')
  };
}
