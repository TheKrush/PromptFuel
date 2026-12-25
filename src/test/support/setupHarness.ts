import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { FakeElement } from './fakeDom';

export interface SetupPage {
  root: FakeElement;
  posted: Array<Record<string, unknown>>;
  receive(message: unknown): void;
  text(): string;
  button(label: string): FakeElement;
  hasButton(label: string): boolean;
  /** The input or select inside the label with this text. */
  control(label: string, within?: FakeElement): FakeElement;
  /** Changes a control the way a person does, and returns what the page then asked for. */
  change(control: FakeElement, value: unknown): Record<string, unknown> | undefined;
}

/** Executes the shipped settings and setup script against the fake DOM. */
export function openSetupPage(): SetupPage {
  const script = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'media', 'setupPanel.js'), 'utf8');
  const root = new FakeElement('main');
  const posted: Array<Record<string, unknown>> = [];
  let onMessage: (event: { data: unknown }) => void = () => {};
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: (message: Record<string, unknown>) => { posted.push(JSON.parse(JSON.stringify(message))); } }),
    document: { getElementById: () => root, createElement: (tag: string) => new FakeElement(tag) },
    window: { addEventListener: (_name: string, listener: typeof onMessage) => { onMessage = listener; } },
    setTimeout, clearTimeout
  });
  const buttons = () => root.descendants().filter(node => node.tagName === 'button');
  return {
    root,
    posted,
    receive: message => onMessage({ data: JSON.parse(JSON.stringify(message)) }),
    text: () => root.textContent,
    hasButton: label => buttons().some(node => node.textContent === label),
    button: label => {
      const found = buttons().find(node => node.textContent === label);
      if (!found) throw new Error(`no button "${label}"; have: ${buttons().map(node => node.textContent).join(' | ')}`);
      return found;
    },
    control: (label, within = root) => {
      const holder = within.descendants().find(node => node.tagName === 'label' && node.children.some(child => child.tagName === 'span' && child.textContent === label));
      const input = holder?.children.find(child => child.tagName !== 'span');
      if (!input) throw new Error(`no control "${label}"`);
      return input;
    },
    change: (control, value) => {
      const before = posted.length;
      if (control.type === 'checkbox') control.checked = Boolean(value);
      else control.value = value;
      control.fire('change');
      return posted[before];
    }
  };
}
