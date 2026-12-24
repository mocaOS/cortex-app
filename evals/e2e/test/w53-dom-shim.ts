/**
 * Zero-dependency DOM shim shared by the Wave 53 real-daemon E2E and DOM
 * tests. Extracted from the Inspector q53-focus simulation; it parses the
 * shipped single-document `/ui` HTML and evaluates the real inline client
 * bundle without claiming to be a browser or WCAG conformance.
 */

// ---------------------------------------------------------------------------
// A zero-dependency DOM shim
// ---------------------------------------------------------------------------

export type EventListener = (event: ShimEvent) => void;

export interface ShimEvent {
  type: string;
  target: ShimNode | null;
  currentTarget: ShimNode | null;
  defaultPrevented: boolean;
  stopped: boolean;
  [key: string]: unknown;
}

/** Errors captured from timers, animation frames, listeners and rejections. */
const runtimeErrors: unknown[] = [];

function record(error: unknown): void {
  runtimeErrors.push(error);
}

function runGuarded(run: () => void): void {
  try {
    run();
  } catch (error) {
    record(error);
  }
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
  "#96": "`",
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#?[A-Za-z0-9]+);/gu, (whole, name: string) => HTML_ENTITIES[name] ?? whole);
}

/** Matches the subset of CSS selectors the Inspector client actually uses. */
function matchesSelector(node: ShimNode, selector: string): boolean {
  for (const part of selector.split(",")) {
    const single = part.trim();
    if (single && matchesSimple(node, single)) return true;
  }
  return false;
}

function matchesSimple(node: ShimNode, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  let rest = selector;
  const tag = /^[A-Za-z][A-Za-z0-9-]*/u.exec(rest);
  if (tag) {
    if (node.localName !== tag[0].toLowerCase()) return false;
    rest = rest.slice(tag[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const match = /^\.([A-Za-z0-9_-]+)/u.exec(rest);
      if (!match) return false;
      if (!node.classList.contains(match[1] ?? "")) return false;
      rest = rest.slice(match[0].length);
      continue;
    }
    if (rest.startsWith("#")) {
      const match = /^#([A-Za-z0-9_-]+)/u.exec(rest);
      if (!match) return false;
      if (node.id !== (match[1] ?? "")) return false;
      rest = rest.slice(match[0].length);
      continue;
    }
    if (rest.startsWith("[")) {
      const close = rest.indexOf("]");
      if (close < 0) return false;
      const body = rest.slice(1, close);
      const eq = body.indexOf("=");
      if (eq < 0) {
        if (!node.hasAttribute(body.trim())) return false;
      } else {
        const name = body.slice(0, eq).trim();
        let raw = body.slice(eq + 1).trim();
        if (
          raw.length >= 2 &&
          ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
        ) {
          raw = raw.slice(1, -1);
        }
        if (node.getAttribute(name) !== raw) return false;
      }
      rest = rest.slice(close + 1);
      continue;
    }
    return false;
  }
  return true;
}

export class ShimClassList {
  constructor(private readonly node: ShimNode) {}

  private list(): string[] {
    return (this.node.getAttribute("class") ?? "").split(/\s+/u).filter((entry) => entry.length > 0);
  }

  private write(values: string[]): void {
    if (values.length > 0) this.node.setAttribute("class", values.join(" "));
    else this.node.removeAttribute("class");
  }

  add(...names: string[]): void {
    const values = this.list();
    for (const name of names) if (name && !values.includes(name)) values.push(name);
    this.write(values);
  }

  remove(...names: string[]): void {
    this.write(this.list().filter((entry) => !names.includes(entry)));
  }

  contains(name: string): boolean {
    return this.list().includes(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const active = this.contains(name);
    const next = force === undefined ? !active : Boolean(force);
    if (next && !active) this.add(name);
    if (!next && active) this.remove(name);
    return next;
  }

  get length(): number {
    return this.list().length;
  }

  item(index: number): string | null {
    return this.list()[index] ?? null;
  }

  get value(): string {
    return this.list().join(" ");
  }

  toString(): string {
    return this.value;
  }
}

export function createStyle(): Record<string, unknown> {
  const style: Record<string, unknown> = {};
  style["setProperty"] = (name: string, value: string): void => {
    style[String(name)] = String(value);
  };
  style["removeProperty"] = (name: string): void => {
    delete style[String(name)];
  };
  return style;
}

function createCanvasContext(): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  const noop = (): void => undefined;
  return new Proxy(state, {
    get(target, property) {
      if (typeof property === "symbol") return undefined;
      if (property in target) return target[property];
      return noop;
    },
    set(target, property, value) {
      if (typeof property === "string") target[property] = value;
      return true;
    },
  });
}

export class ShimNode {
  readonly nodeType: number;
  readonly localName: string;
  readonly ownerDocument: ShimDocument;
  readonly childNodes: ShimNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, EventListener[]>();
  readonly classList: ShimClassList;
  readonly style: Record<string, unknown> = createStyle();
  parentNode: ShimNode | null = null;
  data = "";
  returnValue = "";
  private returnFocus: ShimNode | null = null;
  private valueStore: string | null = null;
  private checkedStore: boolean | null = null;
  private context: Record<string, unknown> | null = null;

  constructor(ownerDocument: ShimDocument, localName: string, nodeType = 1) {
    this.ownerDocument = ownerDocument;
    this.localName = localName.toLowerCase();
    this.nodeType = nodeType;
    this.classList = new ShimClassList(this);
  }

  // ---- identity ---------------------------------------------------------

  get tagName(): string {
    return this.localName.toUpperCase();
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(value: string) {
    this.setAttribute("id", value);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(value: string) {
    this.setAttribute("class", value);
  }

  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of this.attributes) {
      if (!key.startsWith("data-")) continue;
      const name = key.slice(5).replace(/-([a-z])/gu, (_whole, char: string) => char.toUpperCase());
      out[name] = value;
    }
    return out;
  }

  set dataset(values: Record<string, string>) {
    for (const [key, value] of Object.entries(values)) {
      const attr = `data-${key.replace(/[A-Z]/gu, (char) => `-${char.toLowerCase()}`)}`;
      this.setAttribute(attr, value);
    }
  }

  get open(): boolean {
    return this.hasAttribute("open");
  }

  set open(next: boolean) {
    if (next) this.setAttribute("open", "open");
    else this.removeAttribute("open");
  }

  get tabIndex(): number {
    const raw = this.getAttribute("tabindex");
    return raw === null ? (this.localName === "button" || this.localName === "a" ? 0 : -1) : Number(raw);
  }

  set tabIndex(next: number) {
    this.setAttribute("tabindex", String(next));
  }

  // ---- structure --------------------------------------------------------

  get parentElement(): ShimNode | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get firstChild(): ShimNode | null {
    return this.childNodes[0] ?? null;
  }

  get children(): ShimNode[] {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  appendChild<T extends ShimNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends ShimNode>(child: T, reference: ShimNode | null): T {
    if (!reference) return this.appendChild(child);
    const index = this.childNodes.indexOf(reference);
    if (index < 0) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }

  removeChild<T extends ShimNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  // ---- attributes -------------------------------------------------------

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(String(name).toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(String(name).toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(String(name).toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attributes.delete(String(name).toLowerCase());
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const present = this.hasAttribute(name);
    const next = force === undefined ? !present : Boolean(force);
    if (next) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return next;
  }

  // ---- form + presentational properties ---------------------------------

  get textContent(): string {
    if (this.nodeType === 3) return this.data;
    let out = "";
    for (const child of this.childNodes) out += child.textContent;
    return out;
  }

  set textContent(value: string | null) {
    this.childNodes.length = 0;
    if (value !== null && value !== undefined && String(value).length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }

  get value(): string {
    if (this.valueStore !== null) return this.valueStore;
    return this.attributes.get("value") ?? "";
  }

  set value(next: string) {
    this.valueStore = String(next ?? "");
  }

  get checked(): boolean {
    if (this.checkedStore !== null) return this.checkedStore;
    return this.hasAttribute("checked");
  }

  set checked(next: boolean) {
    this.checkedStore = Boolean(next);
  }

  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }

  set hidden(next: boolean) {
    if (next) this.setAttribute("hidden", "hidden");
    else this.removeAttribute("hidden");
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(next: boolean) {
    if (next) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get type(): string {
    return this.attributes.get("type") ?? "";
  }

  set type(next: string) {
    this.setAttribute("type", next);
  }

  get title(): string {
    return this.attributes.get("title") ?? "";
  }

  set title(next: string) {
    this.setAttribute("title", next);
  }

  get placeholder(): string {
    return this.attributes.get("placeholder") ?? "";
  }

  set placeholder(next: string) {
    this.setAttribute("placeholder", next);
  }

  get files(): unknown[] {
    return [];
  }

  get clientWidth(): number {
    return 800;
  }

  get clientHeight(): number {
    return 560;
  }

  get width(): number {
    return Number(this.attributes.get("width") ?? 800);
  }

  set width(next: number) {
    this.setAttribute("width", String(next));
  }

  get height(): number {
    return Number(this.attributes.get("height") ?? 560);
  }

  set height(next: number) {
    this.setAttribute("height", String(next));
  }

  // ---- events -----------------------------------------------------------

  addEventListener(type: string, listener: EventListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: EventListener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    );
  }

  dispatchEvent(event: ShimEvent): boolean {
    this.dispatchTo(event);
    return !event.defaultPrevented;
  }

  dispatchTo(event: ShimEvent): void {
    event.currentTarget = this;
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      runGuarded(() => listener(event));
      if (event.stopped) return;
    }
    if (event.stopped) return;
    if (this.parentNode) this.parentNode.dispatchTo(event);
    else if (this.nodeType === 1) this.ownerDocument.dispatchTo(event);
  }

  click(): void {
    this.dispatchEvent(this.ownerDocument.createEvent("click", { target: this }));
  }

  focus(): void {
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  /**
   * Native `<dialog>` opening behaviour: remember the invoker, expose the
   * dialog and move focus to its first focusable control (or the dialog).
   */
  showModal(): void {
    this.returnFocus = this.ownerDocument.activeElement;
    this.setAttribute("open", "open");
    const focusable = this.querySelectorAll("button, input, select, textarea, a, [tabindex]").find(
      (node) => !node.disabled && !node.hidden && node.getAttribute("tabindex") !== "-1",
    );
    (focusable ?? this).focus();
  }

  /** Native `<dialog>` close: emit `close` and return focus to the invoker. */
  close(returnValue?: string): void {
    if (returnValue !== undefined) this.returnValue = String(returnValue);
    this.removeAttribute("open");
    const event = this.ownerDocument.createEvent("close", { target: this });
    this.dispatchEvent(event);
    const active = this.ownerDocument.activeElement;
    if (this.returnFocus && (active === this || this.contains(active)) && this.returnFocus.ownerDocument === this.ownerDocument) {
      this.returnFocus.focus();
    }
    this.returnFocus = null;
  }

  select(): void {
    /* no-op: the clipboard fallback path only needs the call to exist */
  }

  setPointerCapture(): void {
    /* no-op */
  }

  releasePointerCapture(): void {
    /* no-op */
  }

  // ---- queries ----------------------------------------------------------

  contains(node: ShimNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.childNodes.some((child) => child.contains(node));
  }

  closest(selector: string): ShimNode | null {
    let current: ShimNode | null = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  querySelector(selector: string): ShimNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): ShimNode[] {
    const out: ShimNode[] = [];
    const visit = (node: ShimNode): void => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  getBoundingClientRect(): {
    x: number;
    y: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } {
    const width = this.clientWidth;
    const height = this.clientHeight;
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height };
  }

  getContext(): Record<string, unknown> {
    this.context ??= createCanvasContext();
    return this.context;
  }
}

export class ShimDocument {
  readonly readyState = "complete";
  readonly localName = "#document";
  readonly nodeType = 9;
  readonly listeners = new Map<string, EventListener[]>();
  readonly documentElement: ShimNode;
  readonly body: ShimNode;
  activeElement: ShimNode | null = null;

  constructor(html: string) {
    const fragment = new ShimNode(this, "#fragment");
    parseInto(html, this, fragment);
    const htmlNode = fragment.children.find((child) => child.localName === "html");
    const bodyNode =
      (htmlNode ? findFirst(htmlNode, "body") : undefined) ?? findFirst(fragment, "body");
    if (!htmlNode || !bodyNode) throw new Error("rendered /ui document has no <html>/<body>");
    this.documentElement = htmlNode;
    this.body = bodyNode;
  }

  getElementById(id: string): ShimNode | null {
    return findById(this.documentElement, id);
  }

  createElement(tagName: string): ShimNode {
    return new ShimNode(this, tagName);
  }

  createTextNode(text: string): ShimNode {
    const node = new ShimNode(this, "#text", 3);
    node.data = String(text);
    return node;
  }

  createDocumentFragment(): ShimNode {
    return new ShimNode(this, "#fragment");
  }

  querySelector(selector: string): ShimNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): ShimNode[] {
    const out: ShimNode[] = [];
    const visit = (node: ShimNode): void => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this.documentElement);
    return out;
  }

  addEventListener(type: string, listener: EventListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: EventListener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    );
  }

  dispatchTo(event: ShimEvent): void {
    event.currentTarget = null;
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      runGuarded(() => listener(event));
      if (event.stopped) return;
    }
  }

  createEvent(type: string, extra: Record<string, unknown> = {}): ShimEvent {
    const event: ShimEvent = {
      type,
      target: (extra["target"] as ShimNode | undefined) ?? null,
      currentTarget: null,
      defaultPrevented: false,
      stopped: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {
        event.stopped = true;
      },
      stopImmediatePropagation() {
        event.stopped = true;
      },
      ...extra,
    };
    return event;
  }

  execCommand(): boolean {
    return false;
  }
}

function findFirst(node: ShimNode, localName: string): ShimNode | undefined {
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue;
    if (child.localName === localName) return child;
    const nested = findFirst(child, localName);
    if (nested) return nested;
  }
  return undefined;
}

function findById(node: ShimNode, id: string): ShimNode | null {
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue;
    if (child.id === id) return child;
    const nested = findById(child, id);
    if (nested) return nested;
  }
  return null;
}

/**
 * Tolerant HTML parser for the Inspector document: handles comments, doctype,
 * quoted attributes, void elements, `<script>`/`<style>` raw text (the inline
 * client bundle contains `<` and `>`), and self-closing markup.
 */
function parseInto(html: string, document: ShimDocument, root: ShimNode): void {
  const stack: ShimNode[] = [root];
  let index = 0;

  const appendText = (text: string): void => {
    if (!text) return;
    const parent = stack[stack.length - 1];
    if (!parent) return;
    parent.appendChild(document.createTextNode(decodeEntities(text)));
  };

  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt < 0) {
      appendText(html.slice(index));
      break;
    }
    if (lt > index) appendText(html.slice(index, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt)) {
      const end = html.indexOf(">", lt);
      index = end < 0 ? html.length : end + 1;
      continue;
    }
    const closing = html.startsWith("</", lt);
    let cursor = lt + (closing ? 2 : 1);
    let name = "";
    while (cursor < html.length && /[A-Za-z0-9:_-]/u.test(html.charAt(cursor))) {
      name += html.charAt(cursor);
      cursor += 1;
    }
    if (!name) {
      appendText("<");
      index = lt + 1;
      continue;
    }
    const localName = name.toLowerCase();
    if (closing) {
      const end = html.indexOf(">", cursor);
      index = end < 0 ? html.length : end + 1;
      for (let depth = stack.length - 1; depth >= 1; depth -= 1) {
        if (stack[depth]?.localName === localName) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }

    const node = document.createElement(localName);
    let selfClosing = false;
    while (cursor < html.length) {
      while (cursor < html.length && /\s/u.test(html.charAt(cursor))) cursor += 1;
      const char = html.charAt(cursor);
      if (char === ">") {
        cursor += 1;
        break;
      }
      if (char === "/" && html.charAt(cursor + 1) === ">") {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (char === "/") {
        cursor += 1;
        continue;
      }
      let attributeName = "";
      while (cursor < html.length && !/[\s=/>]/u.test(html.charAt(cursor))) {
        attributeName += html.charAt(cursor);
        cursor += 1;
      }
      while (cursor < html.length && /\s/u.test(html.charAt(cursor))) cursor += 1;
      let attributeValue = "";
      if (html.charAt(cursor) === "=") {
        cursor += 1;
        while (cursor < html.length && /\s/u.test(html.charAt(cursor))) cursor += 1;
        const quote = html.charAt(cursor);
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const end = html.indexOf(quote, cursor);
          attributeValue = html.slice(cursor, end < 0 ? html.length : end);
          cursor = end < 0 ? html.length : end + 1;
        } else {
          while (cursor < html.length && !/[\s>]/u.test(html.charAt(cursor))) {
            attributeValue += html.charAt(cursor);
            cursor += 1;
          }
        }
      }
      if (attributeName) node.setAttribute(attributeName, decodeEntities(attributeValue));
    }
    index = cursor;
    stack[stack.length - 1]?.appendChild(node);

    if (RAW_TEXT_ELEMENTS.has(localName)) {
      const end = html.toLowerCase().indexOf(`</${localName}`, index);
      const raw = html.slice(index, end < 0 ? html.length : end);
      if (raw.length > 0) node.appendChild(document.createTextNode(raw));
      const gt = end < 0 ? -1 : html.indexOf(">", end);
      index = gt < 0 ? html.length : gt + 1;
      continue;
    }
    if (!VOID_ELEMENTS.has(localName) && !selfClosing) stack.push(node);
  }
}

// ---------------------------------------------------------------------------
// Storage, location, events and timers
// ---------------------------------------------------------------------------

export class ShimStorage {
  private readonly entries = new Map<string, string>();

  get length(): number {
    return this.entries.size;
  }

  getItem(key: string): string | null {
    return this.entries.get(String(key)) ?? null;
  }

  setItem(key: string, value: string): void {
    this.entries.set(String(key), String(value));
  }

  removeItem(key: string): void {
    this.entries.delete(String(key));
  }

  clear(): void {
    this.entries.clear();
  }

  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }
}

export class ShimEventBase {
  readonly type: string;
  readonly detail: unknown;
  defaultPrevented = false;

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = String(type);
    this.detail = init["detail"];
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    /* no-op */
  }
}
