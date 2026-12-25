/** The small part of the DOM that the shipped webview scripts use. */
export class FakeElement {
  className = '';
  type = '';
  title = '';
  value: unknown = '';
  checked = false;
  disabled = false;
  hidden = false;
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  readonly attributes: Record<string, string> = {};
  private ownText = '';
  private readonly listeners: Record<string, Array<(event: { target: FakeElement }) => void>> = {};
  readonly classList = {
    add: (name: string) => { this.className = [...this.classes, name].join(' '); },
    contains: (name: string) => this.classes.includes(name)
  };

  constructor(readonly tagName: string) {}

  get classes(): string[] { return this.className.split(/\s+/).filter(Boolean); }
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.children = []; this.ownText = String(value); }
  set innerHTML(_value: string) { throw new Error('the page must build its DOM without parsing HTML'); }

  appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node !== 'string') this.children.push(node);
      else if (node) this.children.push(Object.assign(new FakeElement('#text'), { textContent: node }));
    }
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void { this.children = []; this.ownText = ''; this.append(...nodes); }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'class') this.className = value;
    if (name === 'type') this.type = value;
  }
  addEventListener(name: string, listener: (event: { target: FakeElement }) => void): void { (this.listeners[name] ??= []).push(listener); }
  fire(name: string): void { for (const listener of this.listeners[name] ?? []) listener({ target: this }); }
  click(): void { this.fire('click'); }

  /** Every descendant carrying the class, in document order. */
  all(className: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.classList.contains(className) ? [child] : []), ...child.all(className)]);
  }

  /** Every descendant, in document order. */
  descendants(): FakeElement[] { return this.children.flatMap(child => [child, ...child.descendants()]); }

  one(className: string): FakeElement {
    const found = this.all(className);
    if (found.length !== 1) throw new Error(`expected one .${className}, found ${found.length}`);
    return found[0];
  }
}
