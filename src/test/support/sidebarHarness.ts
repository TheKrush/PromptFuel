import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import type { FuelSidebarModel } from '../../sidebar/fuelSidebarModel';
import { FakeElement } from './fakeDom';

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
