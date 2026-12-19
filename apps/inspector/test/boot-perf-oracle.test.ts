/**
 * Wave U — Inspector graph-first boot and lifecycle oracle.
 *
 * This is a hermetic runtime DOM oracle: it renders the shipped `/ui`
 * document, parses it with a tiny zero-dependency DOM shim, evaluates the exact
 * served inline client bundle against a mocked daemon `fetch`, and drives real
 * UI interactions (tab clicks, scope/search changes, sign-out, file picks).
 *
 * It codifies the Wave U contract from
 * `plans/2026-12-19-large-ingest.md` (§ U) and
 * `.cortex/runs/large-ingest-2026-12-19/jpu-contract.json`:
 *
 *  1. Idle graph-first boot: health + scopes + bounded graph core only.
 *     0 documents, 0 unbounded `/v1/graph`, 0 conflicts, 0 connector/git/
 *     webhook/key reads and 0 idle enrich/reembed/vision status reads.
 *  2. Live-job resume: a health report naming a running enrich, vision or
 *     reembed job (or an older daemon omitting `jobs`) resumes status polling
 *     promptly.
 *  3. First Documents activation: exactly ONE `GET /v1/documents` (limit=30),
 *     zero `limit=1` coverage follow-ups, in forced health/table response
 *     orders; the banner renders from that one response.
 *  4. Guards: stale scope/search responses never overwrite newer rows;
 *     sign-out cancels active polls; auth changes discard late replies.
 *  5. Curator fallback: 404/405/501 → bounded `/v1/graph?mode=contested&limit`,
 *     never unbounded; 401/403 → no fallback at all.
 *  6. Conflicts paging: explicit limit=50&offset=0, honest `totalGroups` /
 *     `hasMore` totals and a working next page.
 *  7. Upload cap boundary: 100,000,000 bytes accepted, 100,000,001 rejected
 *     client-side with a clear limit notice.
 *
 * On v2.1.1 these tests are red proofs: eager document/connector/key/webhook
 * reads, idle status reads, duplicate document reads, missing generation
 * guards, unbounded curator fallback and unpaged conflicts all fail.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";

// ---------------------------------------------------------------------------
// A tiny zero-dependency DOM shim (subset the Inspector actually touches)
// ---------------------------------------------------------------------------

type EventListener = (event: ShimEvent) => void;

interface ShimEvent {
  type: string;
  target: ShimNode | null;
  currentTarget: ShimNode | null;
  defaultPrevented: boolean;
  stopped: boolean;
  [key: string]: unknown;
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

function decodeEntities(value: string): string {
  return value.replace(/&(#?[A-Za-z0-9]+);/gu, (whole, name: string) => HTML_ENTITIES[name] ?? whole);
}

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

class ShimClassList {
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

  get value(): string {
    return this.list().join(" ");
  }

  toString(): string {
    return this.value;
  }
}

function createStyle(): Record<string, unknown> {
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

class ShimNode {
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
  private valueStore: string | null = null;
  private checkedStore: boolean | null = null;
  private context: Record<string, unknown> | null = null;
  private filesStore: unknown[] = [];

  constructor(ownerDocument: ShimDocument, localName: string, nodeType = 1) {
    this.ownerDocument = ownerDocument;
    this.localName = localName.toLowerCase();
    this.nodeType = nodeType;
    this.classList = new ShimClassList(this);
  }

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
    return this.filesStore;
  }

  set files(next: unknown[]) {
    this.filesStore = Array.isArray(next) ? next : [];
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
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  select(): void {
    /* no-op */
  }

  setPointerCapture(): void {
    /* no-op */
  }

  releasePointerCapture(): void {
    /* no-op */
  }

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

class ShimDocument {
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

class ShimStorage {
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

class ShimEventBase {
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

// ---------------------------------------------------------------------------
// Fake timers (deterministic polling / debounce control)
// ---------------------------------------------------------------------------

class FakeClock {
  private now = 0;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { due: number; callback: () => void; interval: number | null }
  >();

  setTimeout(callback: () => void, milliseconds?: number): number {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, {
      due: this.now + Math.max(0, Number(milliseconds ?? 0)),
      callback,
      interval: null,
    });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers.delete(Number(id));
  }

  setInterval(callback: () => void, milliseconds?: number): number {
    const id = this.nextId;
    this.nextId += 1;
    const interval = Math.max(1, Number(milliseconds ?? 0));
    this.timers.set(id, { due: this.now + interval, callback, interval });
    return id;
  }

  clearInterval(id: number): void {
    this.timers.delete(Number(id));
  }

  advance(milliseconds: number): void {
    const target = this.now + Math.max(0, milliseconds);
    let guard = 0;
    while (guard < 500) {
      guard += 1;
      let nextId = -1;
      let nextDue = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextDue = timer.due;
          nextId = id;
        }
      }
      if (nextId < 0) break;
      const timer = this.timers.get(nextId);
      if (!timer) break;
      this.now = timer.due;
      if (timer.interval !== null) {
        timer.due = this.now + timer.interval;
      } else {
        this.timers.delete(nextId);
      }
      try {
        timer.callback();
      } catch (error) {
        recordError(error);
      }
    }
    this.now = target;
  }

  pendingCount(): number {
    return this.timers.size;
  }

  clearAll(): void {
    this.timers.clear();
  }
}

// ---------------------------------------------------------------------------
// Mock daemon + harness
// ---------------------------------------------------------------------------

interface FetchCall {
  raw: string;
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface MockResponse {
  status?: number;
  body?: unknown;
  rawText?: string;
  delayMs?: number;
  headers?: Record<string, string>;
}

type RouteFn = (call: FetchCall) => MockResponse | Promise<MockResponse>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function respond(body: unknown, status = 200): MockResponse {
  return { status, body };
}

function errorResponse(status: number, error: string): MockResponse {
  return { status, body: { success: false, error } };
}

const clockErrors: unknown[] = [];

function recordError(error: unknown): void {
  clockErrors.push(error);
}

function runGuarded(run: () => void): void {
  try {
    run();
  } catch (error) {
    recordError(error);
  }
}

function normalizeHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object") return out;
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0]).toLowerCase()] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof (input as { forEach?: unknown }).forEach === "function") {
    (input as { forEach: (fn: (value: string, key: string) => void) => void }).forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[key.toLowerCase()] = String(value);
  }
  return out;
}

interface HealthOptions {
  jobs?: unknown;
  apiKeyRequired?: boolean;
  session?: unknown;
  ingest?: Record<string, unknown>;
}

function buildHealth(options: HealthOptions = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    status: "ok",
    version: "2.1.1",
    driver: "sqlite",
    apiKeyRequired: options.apiKeyRequired ?? false,
    models: { embedder: "hash-8", reranker: null, decisionModel: null },
    capabilities: {
      rerank: { active: false, mode: "off" },
      embeddings: { active: false, on: false },
      llmIngestion: { active: false, on: false },
      llmGraph: { active: false, on: false },
      vision: { active: false, on: false, mode: "off", reason: "vision_unconfigured" },
    },
    ingest: {
      maxFileBytes: 100_000_000,
      maxImageBytes: 10 * 1024 * 1024,
      maxBatchBytes: 250 * 1024 * 1024,
      maxFiles: 2_000,
      ...(options.ingest ?? {}),
    },
    jobs: options.jobs ?? { busy: false, running: [], queued: 0, interrupted: 0 },
    router: { enabled: false, defaultTau: 0.55 },
    gainEdges: 0,
    evidenceLinks: 0,
    subjectMentions: 0,
    claimFacets: 0,
    abstentions: 0,
  };
  if (options.jobs === undefined && "jobs" in options) {
    delete base["jobs"];
  }
  if (options.session !== undefined) base["session"] = options.session;
  return base;
}

const SCOPES = [
  { id: "scope:alpha", name: "alpha", kind: "private" },
  { id: "scope:beta", name: "beta", kind: "private" },
];

function graphCorePayload(scope: string): Record<string, unknown> {
  return {
    success: true,
    scopeId: scope,
    limit: 100,
    connectedOnly: true,
    stats: {
      documents: 7,
      evidence: 9,
      beliefs: 3,
      entities: 11,
      relations: 13,
      connectedEntities: 11,
      communities: 1,
      graphComplete: true,
      enrichedDocuments: 7,
      unenrichedDocuments: 0,
      enrichedEvidence: 9,
      unenrichedEvidence: 0,
      embeddedEvidence: 9,
    },
    communities: 1,
    nodes: [
      { id: "ent_alpha", name: "Alpha", kind: "entity", scopeId: scope, degree: 2, docFreq: 1, aliases: [] },
      { id: "ent_beta", name: "Beta", kind: "entity", scopeId: scope, degree: 1, docFreq: 1, aliases: [] },
    ],
    edges: [{ source: "ent_alpha", target: "ent_beta", predicate: "relates", weight: 1 }],
  };
}

function coveragePayload(total = 1): Record<string, unknown> {
  return {
    totalDocuments: total,
    tierDDocuments: total,
    partialDocuments: 0,
    embeddedDocuments: 0,
    basicDocuments: 0,
    skippedLowSignalDocuments: 0,
    skippedLowSignalChunks: 0,
    enrichedDocuments: total,
    unenrichedDocuments: 0,
    totalChunks: total * 2,
    enrichedChunks: total * 2,
    embeddedChunks: total * 2,
    unenrichedChunks: 0,
    graphComplete: true,
    vision: {
      documentsWithImages: 0,
      imagesTotal: 0,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesPending: 0,
      visionComplete: false,
    },
  };
}

function documentRow(scope: string, name: string): Record<string, unknown> {
  return {
    sourceUri: `file:///${scope.replace(/[^a-z0-9]+/giu, "-")}/${name}`,
    filename: name,
    title: name,
    scopeId: scope,
    sourceType: "upload",
    chunkCount: 2,
    totalBytes: 128,
    recordedAt: 1_700_000_000_000,
    enrichmentStatus: "tier_d",
    enrichedChunks: 2,
    embeddedChunks: 2,
  };
}

function documentsPayload(scope: string, documents: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    success: true,
    scopeId: scope,
    total: documents.length,
    offset: 0,
    limit: 30,
    documents,
    coverage: coveragePayload(documents.length),
  };
}

function makeDaemon(overrides: Record<string, RouteFn> = {}): RouteFn {
  return (call: FetchCall): MockResponse | Promise<MockResponse> => {
    const path = call.url.pathname;
    const override = overrides[path];
    if (override) return override(call);
    switch (path) {
      case "/health":
        return respond(buildHealth());
      case "/v1/scopes":
        return respond({ success: true, scopes: SCOPES });
      case "/v1/graph/core":
        return respond(graphCorePayload(call.url.searchParams.get("scope") ?? "scope:alpha"));
      case "/v1/documents": {
        const scope = call.url.searchParams.get("scope") ?? "scope:alpha";
        return respond(documentsPayload(scope, [documentRow(scope, `${scope.replace(/^scope:/u, "")}-doc.md`)]));
      }
      case "/v1/curator/pending":
        return respond({ success: true, pending: [] });
      case "/v1/conflicts":
        return respond({ success: true, conflicts: [], totalGroups: 0, offset: 0, limit: 50, hasMore: false });
      case "/v1/recall":
        return respond({ success: true, items: [] });
      case "/v1/graph":
        return respond({
          success: true,
          mode: "contested",
          scopeId: call.url.searchParams.get("scope") ?? "scope:alpha",
          total: 0,
          limit: 50,
          offset: 0,
          hasMore: false,
          contested: [],
          entities: [],
        });
      case "/v1/graph/neighborhood":
        return respond({ success: true, center: null });
      case "/v1/keys":
        return respond({ success: true, keys: [] });
      case "/v1/webhooks":
        return respond({ success: true, webhooks: [] });
      case "/v1/sources/git":
      case "/v1/sources/github":
        return respond({ success: true, connections: [] });
      case "/v1/connectors":
        return respond({ success: true, plugins: [] });
      case "/v1/sources/connectors":
      case "/v1/connectors/sources":
        return respond({ success: true, sources: [] });
      case "/v1/enrich/status":
        return errorResponse(404, "no enrichment job");
      case "/v1/reembed/status":
        return errorResponse(404, "no reembed job");
      case "/v1/vision/status":
        return respond({ success: true, status: "idle", jobId: null });
      case "/v1/forget/status":
        return respond({ state: "idle" });
      case "/ui/logout":
        return respond({ success: true });
      default:
        return respond({ success: true });
    }
  };
}

interface HarnessOptions {
  defaultScope?: string;
  handler?: RouteFn;
  curatorToken?: string;
  sessionApiKey?: string;
  localStorageApiKey?: string;
}

interface Harness {
  document: ShimDocument;
  window: Record<string, unknown>;
  location: Record<string, unknown>;
  sessionStorage: ShimStorage;
  localStorage: ShimStorage;
  clock: FakeClock;
  calls: FetchCall[];
  errors: unknown[];
  reloads: () => number;
  settle: (rounds?: number, delayMs?: number) => Promise<void>;
  emit: (node: ShimNode, type: string, extra?: Record<string, unknown>) => void;
  byId: (id: string) => ShimNode;
  text: (id: string) => string;
  stop: () => void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const html = renderInspectorHtml({
    nonce: "nonce-boot-perf-oracle",
    defaultScope: options.defaultScope ?? "scope:alpha",
    ...(options.curatorToken ? { curatorToken: options.curatorToken } : {}),
  });
  const document = new ShimDocument(html);
  const scriptNode = document.querySelector("script[nonce]");
  const script = scriptNode?.textContent ?? "";
  const errors: unknown[] = [];
  const clock = new FakeClock();
  const frames: Array<() => void> = [];
  const calls: FetchCall[] = [];
  const handler = options.handler ?? makeDaemon();
  let reloadCount = 0;

  const fetchImpl = (input: string | URL, init: Record<string, unknown> = {}): Promise<unknown> => {
    const raw = String(input);
    const url = new URL(raw, "http://localhost");
    const method = String(init["method"] ?? "GET").toUpperCase();
    const headers = normalizeHeaders(init["headers"]);
    const body = init["body"];
    const call: FetchCall = { raw, url, method, headers, body };
    calls.push(call);
    return Promise.resolve()
      .then(() => handler(call))
      .then(async (mock) => {
        if (mock.delayMs !== undefined && mock.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const id = clock.setTimeout(resolve, mock.delayMs);
            void id;
          });
        }
        const status = mock.status ?? 200;
        const rawText = mock.rawText !== undefined ? mock.rawText : JSON.stringify(mock.body ?? {});
        return {
          ok: status >= 200 && status < 300,
          status,
          headers: mock.headers ?? {},
          text: async () => rawText,
        };
      });
  };

  const storage = new ShimStorage();
  const localStorage = new ShimStorage();
  if (options.sessionApiKey) storage.setItem("cortex.apiKey", options.sessionApiKey);
  if (options.localStorageApiKey) localStorage.setItem("cortex.apiKey", options.localStorageApiKey);

  const location: Record<string, unknown> = {
    href: "http://localhost/ui",
    origin: "http://localhost",
    protocol: "http:",
    host: "localhost",
    hostname: "localhost",
    port: "",
    pathname: "/ui",
    search: "",
    hash: "",
    reload: () => {
      reloadCount += 1;
    },
    toString: () => "http://localhost/ui",
  };

  const scheduleTimeout = (callback: () => void, milliseconds?: number): number => {
    return clock.setTimeout(() => runGuarded(callback), milliseconds);
  };
  const clearTimeoutHandle = (handle?: number): void => {
    if (handle !== undefined) clock.clearTimeout(handle);
  };
  const scheduleInterval = (callback: () => void, milliseconds?: number): number => {
    return clock.setInterval(() => runGuarded(callback), milliseconds);
  };
  const clearIntervalHandle = (handle?: number): void => {
    if (handle !== undefined) clock.clearInterval(handle);
  };
  const requestFrame = (callback: () => void): number => {
    frames.push(callback);
    return frames.length;
  };
  const flushFrames = (limit: number): void => {
    let drawn = 0;
    while (frames.length > 0 && drawn < limit) {
      const callback = frames.shift();
      drawn += 1;
      if (callback) runGuarded(callback);
    }
    if (frames.length > 512) frames.length = 0;
  };

  const navigator = { userAgent: "cortex-inspector-boot-oracle", clipboard: undefined };
  const windowListeners = new Map<string, EventListener[]>();
  const windowShim: Record<string, unknown> = {
    document,
    location,
    history: {
      state: null,
      length: 1,
      pushState: () => undefined,
      replaceState: () => undefined,
      back: () => undefined,
      forward: () => undefined,
    },
    navigator,
    localStorage,
    sessionStorage: storage,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: scheduleTimeout,
    clearTimeout: clearTimeoutHandle,
    setInterval: scheduleInterval,
    clearInterval: clearIntervalHandle,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: () => undefined,
    addEventListener: (type: string, listener: EventListener): void => {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, listener: EventListener): void => {
      const list = windowListeners.get(type) ?? [];
      windowListeners.set(
        type,
        list.filter((entry) => entry !== listener),
      );
    },
    confirm: () => true,
    fetch: fetchImpl,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };

  const onUnhandled = (reason: unknown): void => {
    errors.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const settle = async (rounds = 8, delay = 5): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    }
    flushFrames(24);
  };

  const emit = (node: ShimNode, type: string, extra: Record<string, unknown> = {}): void => {
    node.dispatchEvent(document.createEvent(type, { target: node, ...extra }));
  };

  const byId = (id: string): ShimNode => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`#${id} is missing from the rendered document`);
    return node;
  };
  const text = (id: string): string => byId(id).textContent;

  try {
    const factory = new Function(
      "window",
      "document",
      "navigator",
      "location",
      "history",
      "localStorage",
      "sessionStorage",
      "fetch",
      "Event",
      "CustomEvent",
      "URL",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "FormData",
      "File",
      `${script}\n//# sourceURL=cortex-inspector-boot-oracle.js\n`,
    );
    factory(
      windowShim,
      document,
      navigator,
      location,
      windowShim["history"],
      localStorage,
      storage,
      fetchImpl,
      ShimEventBase,
      ShimEventBase,
      URL,
      requestFrame,
      () => undefined,
      scheduleTimeout,
      clearTimeoutHandle,
      scheduleInterval,
      clearIntervalHandle,
      globalThis.FormData,
      globalThis.File,
    );
  } catch (error) {
    errors.push(error);
  }

  return {
    document,
    window: windowShim,
    location,
    sessionStorage: storage,
    localStorage,
    clock,
    calls,
    errors,
    reloads: () => reloadCount,
    settle,
    emit,
    byId,
    text,
    stop: () => {
      clock.clearAll();
      frames.length = 0;
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function callsTo(h: Harness, pathname: string): FetchCall[] {
  return h.calls.filter((call) => call.url.pathname === pathname);
}

function callsMatching(h: Harness, predicate: (call: FetchCall) => boolean): FetchCall[] {
  return h.calls.filter(predicate);
}

function isUnboundedGraphCall(call: FetchCall): boolean {
  if (call.url.pathname !== "/v1/graph") return false;
  return !call.url.searchParams.has("mode") && !call.url.searchParams.has("limit");
}

function isEagerConnectorOrWebhookCall(call: FetchCall): boolean {
  const path = call.url.pathname;
  if (path.startsWith("/v1/sources/git")) return true;
  if (path === "/v1/connectors" || path.startsWith("/v1/connectors/")) return true;
  if (path.startsWith("/v1/sources/connectors")) return true;
  if (path.startsWith("/v1/webhooks")) return true;
  return false;
}

function hasAnyParam(call: FetchCall, names: string[], expected?: string): boolean {
  for (const name of names) {
    const value = call.url.searchParams.get(name);
    if (value === null) continue;
    if (expected === undefined || value === expected) return true;
  }
  return false;
}

function buttonTexts(node: ShimNode): string[] {
  return node.querySelectorAll("button").map((button) => button.textContent.trim());
}

// ---------------------------------------------------------------------------
// 1. Idle graph-first boot
// ---------------------------------------------------------------------------

describe("Wave U · idle graph-first boot", () => {
  test("boots health + scopes + bounded graph core only (zero docs/graph/conflicts/eager/status reads)", async () => {
    const h = createHarness();
    try {
      await h.settle();
      expect(h.errors).toEqual([]);

      // Positive control: the authenticated graph rendered from core stats.
      expect(callsTo(h, "/health").length).toBeGreaterThanOrEqual(1);
      expect(callsTo(h, "/v1/scopes").length).toBeGreaterThanOrEqual(1);
      const graphCore = callsTo(h, "/v1/graph/core");
      expect(graphCore.length).toBeGreaterThanOrEqual(1);
      for (const call of graphCore) {
        expect(call.url.searchParams.has("limit")).toBe(true);
        expect(call.url.searchParams.get("scope")).toBe("scope:alpha");
      }
      expect(h.text("stat-documents")).toBe("7");
      expect(h.text("stat-entities")).toBe("11");
      expect(h.text("stat-relations")).toBe("13");
      expect(h.text("graph-hint")).toContain("entities");
      expect(h.text("graph-hint")).toContain("relations");
      expect(h.byId("graph-empty-cta").hidden).toBe(true);

      // Wave U idle-boot contract.
      expect(callsTo(h, "/v1/documents")).toEqual([]);
      expect(callsMatching(h, isUnboundedGraphCall)).toEqual([]);
      expect(callsTo(h, "/v1/conflicts")).toEqual([]);
      expect(callsMatching(h, isEagerConnectorOrWebhookCall)).toEqual([]);
      expect(callsTo(h, "/v1/sources/git")).toEqual([]);
      expect(callsTo(h, "/v1/connectors")).toEqual([]);
      expect(callsTo(h, "/v1/sources/connectors")).toEqual([]);
      expect(callsTo(h, "/v1/webhooks")).toEqual([]);
      // Hidden key reads defer to the Keys tab activation too.
      expect(callsTo(h, "/v1/keys")).toEqual([]);

      // Health says busy=false with no active job → no idle status reads.
      expect(callsTo(h, "/v1/enrich/status")).toEqual([]);
      expect(callsTo(h, "/v1/reembed/status")).toEqual([]);
      expect(callsTo(h, "/v1/vision/status")).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("positive control: a running enrich job from /health resumes status polling promptly", async () => {
    let ticks = 0;
    const h = createHarness({
      handler: makeDaemon({
        "/health": () =>
          respond(
            buildHealth({
              jobs: {
                busy: true,
                running: [{ id: "job_enrich_1", kind: "enrich", scopeId: "scope:alpha" }],
                queued: 0,
                interrupted: 0,
              },
            }),
          ),
        "/v1/enrich/status": () => {
          ticks += 1;
          return respond({
            state: "running",
            status: "running",
            jobId: "job_enrich_1",
            scopeId: "scope:alpha",
            totalChunks: 10,
            processedChunks: 2,
            enrichedChunks: 2,
            unenrichedChunks: 8,
            activeEvidence: 10,
            enrichedEvidence: 2,
            unenrichedEvidence: 8,
            graphComplete: false,
          });
        },
      }),
    });
    try {
      await h.settle();
      const initial = callsTo(h, "/v1/enrich/status");
      expect(initial.length).toBeGreaterThanOrEqual(1);
      expect(
        initial.some((call) =>
          hasAnyParam(call, ["jobId", "job_id"], "job_enrich_1") ||
          call.url.searchParams.get("scope") === "scope:alpha",
        ),
      ).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(1);

      const before = initial.length;
      h.clock.advance(2_100);
      await h.settle();
      expect(callsTo(h, "/v1/enrich/status").length).toBeGreaterThan(before);
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("positive control: a running vision job from /health resumes vision status polling promptly", async () => {
    const h = createHarness({
      handler: makeDaemon({
        "/health": () =>
          respond(
            buildHealth({
              jobs: {
                busy: true,
                running: [
                  { id: "job_vision_1", kind: "enrich", phase: "vision", scopeId: "scope:alpha" },
                ],
                queued: 0,
                interrupted: 0,
              },
            }),
          ),
        "/v1/vision/status": () =>
          respond({
            success: true,
            status: "running",
            state: "running",
            jobId: "job_vision_1",
            scopeId: "scope:alpha",
            imagesTotal: 5,
            imagesCaptioned: 1,
            imagesRemaining: 4,
            imagesPending: 4,
            imagesFailed: 0,
          }),
      }),
    });
    try {
      await h.settle();
      const initial = callsTo(h, "/v1/vision/status");
      expect(initial.length).toBeGreaterThanOrEqual(1);
      expect(
        initial.some(
          (call) =>
            hasAnyParam(call, ["jobId", "job_id"], "job_vision_1") ||
            call.url.searchParams.get("scope") === "scope:alpha",
        ),
      ).toBe(true);

      const before = initial.length;
      h.clock.advance(2_100);
      await h.settle();
      expect(callsTo(h, "/v1/vision/status").length).toBeGreaterThan(before);
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("positive control: a running reembed job from /health resumes reembed status polling promptly", async () => {
    const h = createHarness({
      handler: makeDaemon({
        "/health": () =>
          respond(
            buildHealth({
              jobs: {
                busy: true,
                running: [{ id: "job_reembed_1", kind: "reembed", scopeId: "scope:alpha" }],
                queued: 0,
                interrupted: 0,
              },
            }),
          ),
        "/v1/reembed/status": () =>
          respond({
            state: "running",
            status: "running",
            jobId: "job_reembed_1",
            scopeId: "scope:alpha",
            embedded: 1,
            total: 10,
            evidence: 10,
          }),
      }),
    });
    try {
      await h.settle();
      const initial = callsTo(h, "/v1/reembed/status");
      expect(initial.length).toBeGreaterThanOrEqual(1);
      expect(
        initial.some(
          (call) =>
            hasAnyParam(call, ["jobId", "job_id"], "job_reembed_1") ||
            call.url.searchParams.get("scope") === "scope:alpha",
        ),
      ).toBe(true);
      const before = initial.length;
      h.clock.advance(2_100);
      await h.settle();
      expect(callsTo(h, "/v1/reembed/status").length).toBeGreaterThan(before);
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("older daemon omitting /health.jobs still probes enrich and reembed status promptly", async () => {
    const h = createHarness({
      handler: makeDaemon({
        "/health": () => respond(buildHealth({ jobs: undefined })),
      }),
    });
    try {
      await h.settle();
      expect(callsTo(h, "/health").length).toBeGreaterThanOrEqual(1);
      const enrichCalls = callsTo(h, "/v1/enrich/status");
      const reembedCalls = callsTo(h, "/v1/reembed/status");
      expect(enrichCalls.length).toBeGreaterThanOrEqual(1);
      expect(reembedCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        enrichCalls.some((call) => call.url.searchParams.get("scope") === "scope:alpha"),
      ).toBe(true);
      expect(
        reembedCalls.some((call) => call.url.searchParams.get("scope") === "scope:alpha"),
      ).toBe(true);
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. First Documents tab activation
// ---------------------------------------------------------------------------

describe("Wave U · first Documents tab visit", () => {
  async function assertFirstVisitOrder(healthResolvesBeforeDocuments: boolean): Promise<void> {
    const healthGate = deferred<MockResponse>();
    const docsGate = deferred<MockResponse>();
    const h = createHarness({
      handler: makeDaemon({
        "/health": () => healthGate.promise,
        "/v1/documents": () => docsGate.promise,
      }),
    });
    try {
      // Boot the graph without resolving /health yet; Documents must stay unread.
      await h.settle();
      expect(callsTo(h, "/v1/documents")).toEqual([]);
      expect(callsTo(h, "/health").length).toBeGreaterThanOrEqual(1);

      h.byId("tab-documents").click();
      await h.settle();
      const duringVisit = callsTo(h, "/v1/documents");
      expect(duringVisit.length).toBe(1);
      expect(duringVisit[0]?.url.searchParams.get("limit")).toBe("30");
      expect(duringVisit[0]?.url.searchParams.get("offset")).toBe("0");
      expect(duringVisit[0]?.url.searchParams.get("scope")).toBe("scope:alpha");

      const docsResponse = respond(
        documentsPayload("scope:alpha", [documentRow("scope:alpha", "alpha-first-doc.md")]),
      );
      const healthResponse = respond(buildHealth());

      if (healthResolvesBeforeDocuments) {
        healthGate.resolve(healthResponse);
        await h.settle();
        // Health completing while Documents is in flight must coalesce, not
        // fire a coverage-only limit=1 read.
        expect(callsTo(h, "/v1/documents").length).toBe(1);
        docsGate.resolve(docsResponse);
        await h.settle();
      } else {
        docsGate.resolve(docsResponse);
        await h.settle();
        // The table response already carried coverage; health landing later
        // must never trigger a duplicate limit=1 read.
        expect(callsTo(h, "/v1/documents").length).toBe(1);
        healthGate.resolve(healthResponse);
        await h.settle();
      }

      const allDocsCalls = callsTo(h, "/v1/documents");
      expect(allDocsCalls.length).toBe(1);
      expect(
        allDocsCalls.filter((call) => call.url.searchParams.get("limit") === "1"),
      ).toEqual([]);
      expect(allDocsCalls[0]?.url.searchParams.get("limit")).toBe("30");

      // Coverage banner rendered from that single response.
      expect(h.byId("docs-coverage-banner").getAttribute("data-state")).toBe("complete");
      expect(h.text("docs-coverage-title")).toContain("Tier D");
      expect(h.text("docs-coverage-percent")).toBe("100%");
      expect(h.text("docs-count")).toContain("1 document");
      expect(h.text("docs-table-host")).toContain("alpha-first-doc.md");
      expect(h.text("docs-table-host")).not.toContain("LOADING DOCUMENTS");
      expect(h.errors).toEqual([]);
    } finally {
      healthGate.resolve(respond(buildHealth()));
      docsGate.resolve(respond(documentsPayload("scope:alpha", [])));
      await h.settle(2, 2);
      h.stop();
    }
  }

  test("health resolves before Documents: exactly one GET /v1/documents (limit=30), zero limit=1", async () => {
    await assertFirstVisitOrder(true);
  });

  test("health resolves after Documents: still exactly one GET /v1/documents (limit=30), zero limit=1", async () => {
    await assertFirstVisitOrder(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Stale response and lifecycle guards
// ---------------------------------------------------------------------------

describe("Wave U · stale response and lifecycle guards", () => {
  test("slow Scope A response arriving after switching to Scope B cannot overwrite Scope B rows", async () => {
    const alphaGate = deferred<MockResponse>();
    const h = createHarness({
      handler: makeDaemon({
        "/v1/documents": (call) => {
          const scope = call.url.searchParams.get("scope") ?? "scope:alpha";
          if (scope === "scope:alpha") return alphaGate.promise;
          return respond(
            documentsPayload(scope, [documentRow(scope, "beta-current-doc.md")]),
          );
        },
      }),
    });
    try {
      await h.settle();
      h.byId("tab-documents").click();
      await h.settle();
      expect(callsTo(h, "/v1/documents").length).toBeGreaterThanOrEqual(1);

      const scopeInput = h.byId("scope-input");
      scopeInput.value = "scope:beta";
      h.emit(scopeInput, "change");
      await h.settle();
      expect(h.text("docs-table-host")).toContain("beta-current-doc.md");

      alphaGate.resolve(
        respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "alpha-stale-doc.md")])),
      );
      await h.settle();

      const table = h.text("docs-table-host");
      expect(table).toContain("beta-current-doc.md");
      expect(table).not.toContain("alpha-stale-doc.md");
      expect(h.errors).toEqual([]);
    } finally {
      alphaGate.resolve(respond(documentsPayload("scope:alpha", [])));
      await h.settle(2, 2);
      h.stop();
    }
  });

  test("slow unfiltered response arriving after a search change cannot overwrite filtered rows", async () => {
    const initialGate = deferred<MockResponse>();
    const h = createHarness({
      handler: makeDaemon({
        "/v1/documents": (call) => {
          const q = call.url.searchParams.get("q") ?? "";
          if (q === "") return initialGate.promise;
          return respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "orion-filtered-doc.md")]));
        },
      }),
    });
    try {
      await h.settle();
      h.byId("tab-documents").click();
      await h.settle();
      expect(callsTo(h, "/v1/documents").length).toBeGreaterThanOrEqual(1);

      const search = h.byId("docs-search");
      search.value = "orion";
      h.emit(search, "input");
      h.clock.advance(300);
      await h.settle();
      expect(
        callsTo(h, "/v1/documents").some((call) => call.url.searchParams.get("q") === "orion"),
      ).toBe(true);
      expect(h.text("docs-table-host")).toContain("orion-filtered-doc.md");

      initialGate.resolve(
        respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "unfiltered-stale-doc.md")])),
      );
      await h.settle();

      const table = h.text("docs-table-host");
      expect(table).toContain("orion-filtered-doc.md");
      expect(table).not.toContain("unfiltered-stale-doc.md");
      expect(h.errors).toEqual([]);
    } finally {
      initialGate.resolve(respond(documentsPayload("scope:alpha", [])));
      await h.settle(2, 2);
      h.stop();
    }
  });

  test("sign-out clears stored keys, cancels active polls and discards late replies", async () => {
    const docsGate = deferred<MockResponse>();
    const h = createHarness({
      sessionApiKey: "cortex_rw_oracle",
      localStorageApiKey: "cortex_rw_oracle",
      handler: makeDaemon({
        "/health": () =>
          respond(
            buildHealth({
              session: { authenticated: true, role: "write" },
              jobs: {
                busy: true,
                running: [{ id: "job_enrich_signout", kind: "enrich", scopeId: "scope:alpha" }],
                queued: 0,
                interrupted: 0,
              },
            }),
          ),
        "/v1/enrich/status": () =>
          respond({
            state: "running",
            status: "running",
            jobId: "job_enrich_signout",
            scopeId: "scope:alpha",
            totalChunks: 10,
            processedChunks: 2,
            enrichedChunks: 2,
            unenrichedChunks: 8,
          }),
        "/v1/documents": () => docsGate.promise,
      }),
    });
    try {
      await h.settle();
      expect(callsTo(h, "/v1/enrich/status").length).toBeGreaterThanOrEqual(1);

      h.byId("tab-documents").click();
      await h.settle();
      expect(callsTo(h, "/v1/documents").length).toBeGreaterThanOrEqual(1);

      h.byId("ui-signout-btn").click();
      await h.settle();
      expect(callsTo(h, "/ui/logout").length).toBe(1);
      expect(h.reloads()).toBeGreaterThanOrEqual(1);
      expect(h.sessionStorage.getItem("cortex.apiKey")).toBeNull();
      expect(h.localStorage.getItem("cortex.apiKey")).toBeNull();

      const statusAfterSignOut = callsTo(h, "/v1/enrich/status").length;
      const docsAfterSignOut = callsTo(h, "/v1/documents").length;

      // Late in-flight reply from the signed-out session must not paint rows.
      docsGate.resolve(
        respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "signed-out-stale-doc.md")])),
      );
      await h.settle();
      expect(h.text("docs-table-host")).not.toContain("signed-out-stale-doc.md");

      // Active poll must be cancelled: advancing the clock fires nothing new.
      h.clock.advance(3_000);
      await h.settle();
      expect(callsTo(h, "/v1/enrich/status").length).toBe(statusAfterSignOut);
      expect(callsTo(h, "/v1/documents").length).toBe(docsAfterSignOut);
      expect(h.errors).toEqual([]);
    } finally {
      docsGate.resolve(respond(documentsPayload("scope:alpha", [])));
      await h.settle(2, 2);
      h.stop();
    }
  });

  test("changing the API key discards the previous session's slow document reply", async () => {
    const oldKeyGate = deferred<MockResponse>();
    const h = createHarness({
      handler: makeDaemon({
        "/v1/documents": (call) => {
          const key = call.headers["x-api-key"] ?? "";
          if (key === "cortex_rw_old" || key === "") return oldKeyGate.promise;
          return respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "new-key-doc.md")]));
        },
      }),
    });
    try {
      await h.settle();
      const keyInput = h.byId("api-key-input");
      keyInput.value = "cortex_rw_old";
      h.emit(keyInput, "change");
      h.byId("tab-documents").click();
      await h.settle();
      expect(callsTo(h, "/v1/documents").length).toBeGreaterThanOrEqual(1);

      keyInput.value = "cortex_rw_new";
      h.emit(keyInput, "change");
      await h.settle();

      oldKeyGate.resolve(
        respond(documentsPayload("scope:alpha", [documentRow("scope:alpha", "old-key-stale-doc.md")])),
      );
      await h.settle();
      expect(h.text("docs-table-host")).not.toContain("old-key-stale-doc.md");

      // A fresh Documents activation uses the new key and renders its rows.
      h.byId("tab-documents").click();
      await h.settle();
      const newKeyCalls = callsTo(h, "/v1/documents").filter(
        (call) => call.headers["x-api-key"] === "cortex_rw_new",
      );
      expect(newKeyCalls.length).toBeGreaterThanOrEqual(1);
      expect(h.text("docs-table-host")).toContain("new-key-doc.md");
      expect(h.errors).toEqual([]);
    } finally {
      oldKeyGate.resolve(respond(documentsPayload("scope:alpha", [])));
      await h.settle(2, 2);
      h.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Curator fallback and paged conflicts
// ---------------------------------------------------------------------------

function conflictGroup(claimKey: string): Record<string, unknown> {
  return {
    claimKey,
    scopeId: "scope:alpha",
    detectedAt: 1_700_000_000_000,
    candidates: [
      {
        beliefId: "bl_side_a",
        content: "The ORION-88 payload is stored in Zurich.",
        standing: "corroborated",
        kind: "fact",
        assertedBy: "human:alice",
        validAt: 1_700_000_000_000,
        derivedFrom: ["ev_a"],
        quotes: [{ evidenceId: "ev_a", quote: "stored in Zurich" }],
      },
      {
        beliefId: "bl_side_b",
        content: "The ORION-88 payload is stored in Oslo.",
        standing: "corroborated",
        kind: "fact",
        assertedBy: "human:bob",
        validAt: 1_700_000_000_000,
        derivedFrom: ["ev_b"],
        quotes: [{ evidenceId: "ev_b", quote: "stored in Oslo" }],
      },
    ],
  };
}

describe("Wave U · curator fallback and conflicts paging", () => {
  test("404 on /v1/curator/pending falls back to bounded mode=contested&limit, never unbounded", async () => {
    const h = createHarness({
      handler: makeDaemon({
        "/v1/curator/pending": () => errorResponse(404, "missing"),
        "/v1/graph": (call) => {
          return respond({
            success: true,
            mode: "contested",
            scopeId: "scope:alpha",
            total: 1,
            limit: Number(call.url.searchParams.get("limit") ?? "50"),
            offset: 0,
            hasMore: false,
            contested: [
              {
                id: "bl_contested_1",
                scopeId: "scope:alpha",
                claimKey: "claim:orion-location",
                content: "The ORION-88 payload is stored in Zurich.",
                standing: "contested",
                kind: "fact",
              },
            ],
          });
        },
      }),
    });
    try {
      await h.settle();
      h.byId("subtab-curator").click();
      await h.settle();

      expect(callsTo(h, "/v1/curator/pending").length).toBe(1);
      const graphCalls = callsTo(h, "/v1/graph");
      expect(graphCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of graphCalls) {
        expect(call.url.searchParams.get("scope")).toBe("scope:alpha");
        expect(call.url.searchParams.get("mode")).toBe("contested");
        const limit = Number(call.url.searchParams.get("limit"));
        expect(Number.isFinite(limit)).toBe(true);
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(50);
      }
      expect(callsMatching(h, isUnboundedGraphCall)).toEqual([]);
      expect(h.text("curator-groups")).toContain("claim:orion-location");
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("405 and 501 on /v1/curator/pending also use the bounded contested fallback", async () => {
    for (const status of [405, 501]) {
      const h = createHarness({
        handler: makeDaemon({
          "/v1/curator/pending": () => errorResponse(status, "unsupported"),
          "/v1/graph": (call) =>
            respond({
              success: true,
              mode: "contested",
              scopeId: "scope:alpha",
              total: 0,
              limit: Number(call.url.searchParams.get("limit") ?? "50"),
              offset: 0,
              hasMore: false,
              contested: [],
            }),
        }),
      });
      try {
        await h.settle();
        h.byId("subtab-curator").click();
        await h.settle();
        const graphCalls = callsTo(h, "/v1/graph");
        expect(graphCalls.length).toBeGreaterThanOrEqual(1);
        for (const call of graphCalls) {
          expect(call.url.searchParams.get("mode")).toBe("contested");
          const limit = Number(call.url.searchParams.get("limit"));
          expect(Number.isFinite(limit) && limit > 0 && limit <= 50).toBe(true);
        }
        expect(callsMatching(h, isUnboundedGraphCall)).toEqual([]);
        expect(h.errors).toEqual([]);
      } finally {
        h.stop();
      }
    }
  });

  test("401 and 403 on /v1/curator/pending never trigger the graph fallback", async () => {
    for (const status of [401, 403]) {
      const h = createHarness({
        handler: makeDaemon({
          "/v1/curator/pending": () => errorResponse(status, "forbidden"),
          "/v1/graph": () =>
            respond({ success: true, mode: "contested", contested: [], total: 0, limit: 50, offset: 0 }),
        }),
      });
      try {
        await h.settle();
        h.byId("subtab-curator").click();
        await h.settle();
        expect(callsTo(h, "/v1/curator/pending").length).toBe(1);
        expect(callsTo(h, "/v1/graph")).toEqual([]);
        expect(callsMatching(h, isUnboundedGraphCall)).toEqual([]);
        expect(h.text("curator-groups")).toContain("UNAVAILABLE");
        expect(h.errors).toEqual([]);
      } finally {
        h.stop();
      }
    }
  });

  test("conflicts panel sends explicit limit=50&offset=0 and displays honest totals and paging", async () => {
    const requestedOffsets: number[] = [];
    const h = createHarness({
      handler: makeDaemon({
        "/v1/curator/pending": () => respond({ success: true, pending: [] }),
        "/v1/conflicts": (call) => {
          const offset = Number(call.url.searchParams.get("offset") ?? "0");
          requestedOffsets.push(offset);
          const claimKey = offset === 0 ? "claim:orion-location" : "claim:second-page";
          return respond({
            success: true,
            scopeId: call.url.searchParams.get("scope") ?? "scope:alpha",
            totalGroups: 123,
            offset,
            limit: 50,
            hasMore: true,
            conflicts: [conflictGroup(claimKey)],
          });
        },
      }),
    });
    try {
      await h.settle();
      h.byId("subtab-curator").click();
      await h.settle();

      const conflictCalls = callsTo(h, "/v1/conflicts");
      expect(conflictCalls.length).toBeGreaterThanOrEqual(1);
      const first = conflictCalls[0];
      expect(first?.url.searchParams.get("scope")).toBe("scope:alpha");
      expect(first?.url.searchParams.get("limit")).toBe("50");
      expect(first?.url.searchParams.get("offset")).toBe("0");
      expect(requestedOffsets[0]).toBe(0);

      const host = h.byId("conflicts-list");
      const rendered = host.textContent;
      // Honest totals: totalGroups (123), never just the partial page size.
      expect(rendered).toContain("123");
      expect(rendered).not.toContain("NO OPEN CONTRADICTIONS");
      expect(rendered).toContain("claim:orion-location");
      const partialCue = /(showing|page|\bof\s+123|1\s*[–-]\s*1|more)/iu.test(rendered);
      const nextButton = host
        .querySelectorAll("button")
        .find((button) => /next|more|older|forward|›|→/iu.test(button.textContent.trim()));
      expect(partialCue || Boolean(nextButton)).toBe(true);
      expect(nextButton).toBeDefined();

      // Follow pagination: explicit limit + offset=50 on the next page.
      nextButton?.click();
      await h.settle();
      const second = callsTo(h, "/v1/conflicts").find(
        (call) => call.url.searchParams.get("offset") === "50",
      );
      expect(second).toBeDefined();
      expect(second?.url.searchParams.get("limit")).toBe("50");
      expect(h.byId("conflicts-list").textContent).toContain("claim:second-page");
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Upload cap boundary
// ---------------------------------------------------------------------------

describe("Wave U · upload cap boundary", () => {
  test("100,000,000 bytes is accepted and 100,000,001 bytes is rejected client-side with a limit notice", async () => {
    const h = createHarness({
      handler: makeDaemon({
        "/health": () =>
          respond(
            buildHealth({
              ingest: {
                maxFileBytes: 100_000_000,
                maxImageBytes: 10 * 1024 * 1024,
                maxBatchBytes: 250 * 1024 * 1024,
                maxFiles: 2_000,
              },
            }),
          ),
      }),
    });
    try {
      await h.settle();
      const input = h.byId("doc-file-input");

      input.files = [{ name: "boundary-at-limit.pdf", size: 100_000_000 }];
      h.emit(input, "change");
      await h.settle();
      expect(h.text("doc-selection")).toContain("1 FILE");
      expect(h.text("doc-selection")).not.toContain("SKIPPED OVER LIMIT");
      expect(h.byId("doc-upload-start").disabled).toBe(false);
      expect(h.text("toast")).not.toContain("SKIPPED OVER LIMIT");

      input.files = [{ name: "boundary-over-limit.pdf", size: 100_000_001 }];
      h.emit(input, "change");
      await h.settle();
      expect(h.text("doc-selection")).toContain("NO FILES SELECTED");
      expect(h.text("doc-selection")).toContain("SKIPPED OVER LIMIT");
      expect(h.text("doc-selection")).toContain("boundary-over-limit.pdf");
      expect(h.text("toast")).toContain("SKIPPED OVER LIMIT");
      expect(h.byId("doc-upload-start").disabled).toBe(true);
      // Client-side rejection must not have uploaded anything.
      expect(callsTo(h, "/v1/ingest/batch")).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally {
      h.stop();
    }
  });
});
