/**
 * q53-focus — keyboard-only DOM contracts for the accessible relationship
 * table, impact preview and live status announcements (Wave 53 §5).
 *
 * The suite renders the shipped `/ui` document, evaluates the exact inline
 * client bundle against a deterministic mocked daemon and drives every flow
 * with keyboard events only (no canvas pointer events, no `.click()` calls).
 *
 * Test doubles live at the fetch/DOM seam. The assertions describe the W53
 * contract: DOM ids `relationship-table`, `impact-preview`, `impact-confirm`,
 * `impact-cancel` and `impact-status`, focus restoration on dialog return,
 * stale-data clearing on scope change, superseded late replies and nonvisual
 * live-region updates.
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";

// ---------------------------------------------------------------------------
// A zero-dependency DOM shim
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

function decodeEntities(value: string): string {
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
// Harness additions: dialog semantics, keyboard activation and mocked daemon
// ---------------------------------------------------------------------------

type MockResponse = Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
}>;

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

const WORKSHOP_A = "scope:workshop-a";
const WORKSHOP_B = "scope:workshop-b";
const VALID_AT = 1_700_000_000_000;
const DAY_MS = 86_400_000;

function jsonResponse(data: unknown, status = 200): MockResponse {
  const text = JSON.stringify(data);
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  });
}

function slugOf(scope: string): string {
  return scope.replace(/^scope:/u, "").replace(/[^a-z0-9]+/giu, "-").toLowerCase() || "scope";
}

function subjectForScope(scope: string, override?: string): string {
  if (override) return override;
  const slug = slugOf(scope);
  if (slug === "workshop-a") return "Workshop A";
  if (slug === "workshop-b") return "Workshop B";
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function scopeOfUrl(url: string): string | null {
  const match = /[?&](?:scope|scopeId|scope_id)=([^&#]+)/u.exec(url);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function scopeOfBody(body: unknown, url: string): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    for (const key of ["scopeId", "scope", "scope_id"]) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return scopeOfUrl(url) ?? WORKSHOP_A;
}

/**
 * A rich bounded projection. It includes the existing `/v1/graph/core`
 * envelope, the full-graph entities/relations/beliefs shape and a canonical
 * row list so the table can consume whichever bounded projection the daemon
 * returns, always with the same subject, relationship, source, standing and
 * dates.
 */
function datasetForScope(scope: string, subjectOverride?: string): Record<string, unknown> {
  const slug = slugOf(scope);
  const subject = subjectForScope(scope, subjectOverride);
  const otherSubject = "Other project";
  const handbook = `${subject} handbook`;

  const rows = [
    {
      id: `rel_${slug}_other`,
      beliefId: `belief_${slug}_other`,
      evidenceId: `ev_${slug}_other`,
      scopeId: scope,
      subject: otherSubject,
      relationship: "allowance",
      predicate: "allowance",
      object: "2 hours",
      value: "2",
      unit: "hours",
      source: "file:///handbook.md",
      sourceUri: "file:///handbook.md",
      sourceLabel: "handbook.md",
      standing: "supported",
      state: "supported",
      status: "supported",
      validAt: VALID_AT,
      recordedAt: VALID_AT,
      invalidAt: VALID_AT + DAY_MS,
      quote: "Two hours for other projects.",
      actions: ["correct", "expire", "archive", "forget"],
      allowedActions: ["correct", "expire", "archive", "forget"],
    },
    {
      id: `rel_${slug}_target`,
      beliefId: `belief_${slug}_target`,
      evidenceId: `ev_${slug}_target`,
      scopeId: scope,
      subject,
      relationship: "allowance",
      predicate: "allowance",
      object: "4 hours",
      value: "4",
      unit: "hours",
      source: `file:///${slug}-grant.md`,
      sourceUri: `file:///${slug}-grant.md`,
      sourceLabel: `${slug}-grant.md`,
      standing: "supported",
      state: "supported",
      status: "supported",
      validAt: VALID_AT,
      recordedAt: VALID_AT,
      invalidAt: VALID_AT + DAY_MS,
      quote: `Four hours for ${subject}.`,
      approver: "human:lead",
      approval: { approver: "human:lead", approvedAt: VALID_AT },
      actions: ["correct", "expire", "revoke", "forget"],
      allowedActions: ["correct", "expire", "revoke", "forget"],
    },
  ];

  const nodes = [
    {
      id: `ent_${slug}_other`,
      name: otherSubject,
      kind: "project",
      degree: 1,
      docFreq: 1,
      scopeId: scope,
    },
    {
      id: `ent_${slug}_target`,
      name: subject,
      kind: "project",
      degree: 1,
      docFreq: 1,
      scopeId: scope,
    },
    {
      id: `ent_${slug}_handbook`,
      name: handbook,
      kind: "policy",
      degree: 2,
      docFreq: 1,
      scopeId: scope,
    },
  ];

  const edgeBase = (index: number, sourceEntity: string, row: (typeof rows)[number]) => ({
    id: row.id,
    source: sourceEntity,
    target: `ent_${slug}_handbook`,
    predicate: row.predicate,
    weight: Number(row.value),
    description: row.object,
    scopeId: scope,
    subject: row.subject,
    relationship: row.relationship,
    object: row.object,
    value: row.value,
    unit: row.unit,
    sourceUri: row.sourceUri,
    sourceLabel: row.sourceLabel,
    standing: row.standing,
    state: row.state,
    status: row.status,
    validAt: row.validAt,
    recordedAt: row.recordedAt,
    invalidAt: row.invalidAt,
    beliefId: row.beliefId,
    evidenceId: row.evidenceId,
    quote: row.quote,
    actions: row.actions,
  });
  const edges = [
    edgeBase(0, `ent_${slug}_other`, rows[0]!),
    edgeBase(1, `ent_${slug}_target`, rows[1]!),
  ];

  const stats = {
    documents: 2,
    evidence: 4,
    beliefs: 2,
    entities: nodes.length,
    relations: edges.length,
    connectedEntities: nodes.length,
    embeddedEvidence: 0,
    enrichedEvidence: 0,
    skippedLowSignalEvidence: 0,
    unenrichedEvidence: 0,
    enrichedDocuments: 0,
    unenrichedDocuments: 2,
    graphComplete: false,
    communities: 1,
  };

  return {
    ok: true,
    success: true,
    scopeId: scope,
    scope,
    mode: "table",
    connectedOnly: true,
    limit: 100,
    nodes,
    edges,
    links: edges,
    entities: nodes.map((node) => ({
      id: node.id,
      scopeId: scope,
      name: node.name,
      normalizedName: node.name.toLowerCase(),
      kind: node.kind,
      createdAt: VALID_AT,
      createdBy: "human:author",
    })),
    relations: edges.map((edge) => ({
      id: edge.id,
      scopeId: scope,
      fromEntityId: edge.source,
      toEntityId: edge.target,
      predicate: edge.predicate,
      beliefId: edge.beliefId,
      weight: edge.weight,
      createdAt: VALID_AT,
    })),
    beliefs: rows.map((row) => ({
      id: row.beliefId,
      scopeId: scope,
      claimKey: `workshop:${slug}:allowance`,
      content: `${row.subject} has a ${row.relationship} of ${row.object}.`,
      kind: "procedure",
      standing: row.standing,
      validFrom: row.validAt,
      validTo: row.invalidAt,
      recordedAt: row.recordedAt,
      evidenceId: row.evidenceId,
      subject: row.subject,
      relationship: row.relationship,
      value: row.value,
      unit: row.unit,
      quote: row.quote,
    })),
    rows,
    relationships: rows,
    items: rows,
    recordRows: rows,
    stats,
    communities: [],
    resolution: {
      schema: "cortex/resolution@1",
      state: "supported",
      reason: "authorized_grant",
      asOfValid: VALID_AT,
      asOfRecorded: VALID_AT,
      policyRevision: "rev-workshop-policy@1",
      coverage: { method: "register", revision: `register-${slug}` },
      basis: [
        {
          scopeId: scope,
          evidenceId: `ev_${slug}_target`,
          contentHash: `sha256:${slug}-target`,
          quote: rows[1]!.quote,
          beliefId: rows[1]!.beliefId,
        },
      ],
      alternatives: [],
      missing: [],
      conclusion: { value: "4", unit: "hours", validAt: VALID_AT, invalidAt: VALID_AT + DAY_MS },
      instruction: false,
    },
  };
}

function previewPayload(scope: string): Record<string, unknown> {
  const slug = slugOf(scope);
  const subject = subjectForScope(scope);
  const target = {
    id: `belief_${slug}_target`,
    beliefId: `belief_${slug}_target`,
    evidenceId: `ev_${slug}_target`,
    subject,
    relationship: "allowance",
    kind: "correction",
    value: "4",
    unit: "hours",
    from: "4 hours",
    to: "4 hours",
  };
  const retained = [
    {
      id: `page_${slug}_handbook`,
      kind: "knowledge_page",
      label: `${subject} handbook`,
      title: `${subject} handbook`,
      status: "retained",
      state: "retained",
      reason: "independently_supported",
    },
  ];
  const withdrawn = [
    {
      id: `skill_${slug}_allowance`,
      kind: "skill",
      label: `${subject} allowance skill`,
      title: `${subject} allowance skill`,
      status: "withdrawn",
      state: "withdrawn",
      reason: "depends_on_corrected_belief",
    },
  ];
  return {
    ok: true,
    success: true,
    schema: "cortex/impact-preview@1",
    previewId: `preview_${slug}`,
    revision: `rev-${slug}`,
    digest: `sha256:${slug}-digest`,
    scopeId: scope,
    scope,
    action: "correct",
    kind: "correction",
    target,
    before: { subject, value: "4", unit: "hours" },
    after: { subject, value: "4", unit: "hours" },
    summary: `Correct allowance for ${subject}`,
    lines: [
      `Correction for ${subject}: allowance becomes 4 hours.`,
      "Verified local changes: 1 · acknowledged copies: 0 · unknown copies: 1",
    ],
    retained,
    withdrawn,
    affected: [...retained, ...withdrawn],
    localChanges: retained,
    verifiedLocal: retained,
    acknowledged: [],
    acknowledgedCopies: [],
    unknown: [{ id: `peer_${slug}_offline`, label: "Offline peer", state: "unknown" }],
    unknownCopies: [{ id: `peer_${slug}_offline`, label: "Offline peer", state: "unknown" }],
    copies: { verifiedLocal: 1, acknowledged: 0, unknown: 1 },
  };
}

function commitPayload(scope: string): Record<string, unknown> {
  const preview = previewPayload(scope);
  const slug = slugOf(scope);
  return {
    ...preview,
    committed: true,
    applied: true,
    state: "committed",
    status: "applied",
    revision: `rev-${slug}-committed`,
    result: {
      state: "committed",
      status: "applied",
      scopeId: scope,
      localChanges: preview["localChanges"],
      acknowledgedCopies: [],
      unknownCopies: preview["unknownCopies"],
    },
  };
}

function isPreviewCall(call: FetchCall): boolean {
  if (call.method === "GET" || call.method === "HEAD") return false;
  if (/preview/iu.test(call.url)) return true;
  const body = call.body && typeof call.body === "object" ? (call.body as Record<string, unknown>) : null;
  if (body) {
    if (body["preview"] === true || body["dryRun"] === true) return true;
    if (body["mode"] === "preview" || body["action"] === "preview") return true;
    if (body["preview"] === false || body["confirm"] === true || body["commit"] === true) return false;
    if (typeof body["previewId"] === "string" && body["previewId"].length > 0) return false;
  }
  return /\/v1\/(?:impact|correct|corrections?)(?:\?|$)/iu.test(call.url);
}

interface HarnessOptions {
  deferScopes?: string[];
}

interface Harness {
  document: ShimDocument;
  errors: unknown[];
  calls: FetchCall[];
  flush: (rounds?: number, delayMs?: number) => Promise<void>;
  cleanup: () => void;
  deferScope: (scope: string) => void;
  resolveScope: (scope: string, subjectOverride?: string) => void;
  pendingCount: (scope: string) => number;
  mutations: () => FetchCall[];
  previewCalls: () => FetchCall[];
  canvasEvents: () => number;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const html = renderInspectorHtml({ nonce: "nonce-q53-focus", defaultScope: WORKSHOP_A });
  const document = new ShimDocument(html);
  const errors: unknown[] = [];
  const calls: FetchCall[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const frames: Array<() => void> = [];
  const deferredScopes = new Set(options.deferScopes ?? []);
  const pendingByScope = new Map<string, Array<(subjectOverride?: string) => void>>();
  let canvasEventCount = 0;
  const canvasNode = document.getElementById("graph-canvas");
  if (canvasNode) {
    for (const type of ["pointerdown", "pointerup", "click", "keydown", "dblclick", "wheel"]) {
      canvasNode.addEventListener(type, () => {
        canvasEventCount += 1;
      });
    }
  }

  const record = (error: unknown): void => {
    errors.push(error);
  };
  const runGuarded = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      record(error);
    }
  };
  const scheduleTimeout = (callback: () => void, milliseconds?: number): ReturnType<typeof setTimeout> => {
    const handle = setTimeout(() => {
      timers.delete(handle);
      runGuarded(callback);
    }, Number(milliseconds ?? 0));
    timers.add(handle);
    return handle;
  };
  const clearTimer = (handle?: ReturnType<typeof setTimeout> | number): void => {
    if (handle === undefined) return;
    timers.delete(handle as ReturnType<typeof setTimeout>);
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  };
  const scheduleInterval = (callback: () => void, milliseconds?: number): ReturnType<typeof setInterval> => {
    const handle = setInterval(() => runGuarded(callback), Number(milliseconds ?? 0));
    intervals.add(handle);
    return handle;
  };
  const clearIntervalHandle = (handle?: ReturnType<typeof setInterval> | number): void => {
    if (handle === undefined) return;
    clearInterval(handle as ReturnType<typeof setInterval>);
    for (const entry of [...intervals]) {
      if (entry === handle) intervals.delete(entry);
    }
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
  const flush = async (rounds = 10, delayMs = 4): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    flushFrames(24);
  };

  const onUnhandled = (reason: unknown): void => record(reason);
  process.on("unhandledRejection", onUnhandled);

  const fetchImpl = (async (input: unknown, init?: FetchInit): MockResponse => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (init?.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url, method, body });
    const path = url.split("?")[0] ?? url;

    if (path === "/health") {
      return jsonResponse({
        version: "2.3.1",
        driver: "sqlite",
        models: { embedder: "cortex-hash", reranker: "off", decisionModel: "off" },
        jobs: { busy: false, running: [], queued: 0, interrupted: 0 },
      });
    }
    if (path === "/v1/scopes") {
      return jsonResponse({
        scopes: [
          { id: WORKSHOP_A, name: "Workshop A", kind: "private" },
          { id: WORKSHOP_B, name: "Workshop B", kind: "private" },
        ],
      });
    }
    if (path === "/v1/scopes/stats") {
      return jsonResponse({
        scopes: [
          { id: WORKSHOP_A, name: "Workshop A", kind: "private", counts: { evidence: 4, beliefs: 2, entities: 3, relations: 2 } },
          { id: WORKSHOP_B, name: "Workshop B", kind: "private", counts: { evidence: 4, beliefs: 2, entities: 3, relations: 2 } },
        ],
      });
    }
    if (path === "/v1/keys") {
      return jsonResponse({ keys: [] });
    }
    if (path === "/v1/curator/pending") {
      return jsonResponse({ beliefs: [] });
    }

    const scope = scopeOfUrl(url) ?? WORKSHOP_A;
    const graphish = /graph|relationships?|resolution|table|impact|entities/iu.test(path);
    if (graphish && (method === "GET" || method === "HEAD")) {
      if (/\/v1\/impact/u.test(path)) {
        return jsonResponse(previewPayload(scope));
      }
      if (/\/timeline$/u.test(path)) {
        return jsonResponse({ timeline: { events: [] } });
      }
      if (/\/v1\/graph\/neighborhood/u.test(path)) {
        const dataset = datasetForScope(scope);
        return jsonResponse({
          scopeId: scope,
          center: (dataset["nodes"] as unknown[])[0] ?? null,
          nodes: dataset["nodes"],
          edges: dataset["edges"],
          documents: [],
        });
      }
      if (/\/v1\/graph\/entity/u.test(path)) {
        return jsonResponse({ entities: [], matches: [] });
      }
      if (/\/v1\/graph\/core/u.test(path) && /[?&]limit=1(?:&|$)/u.test(url)) {
        return jsonResponse(datasetForScope(scope));
      }
      if (deferredScopes.has(scope)) {
        return new Promise((resolve) => {
          const queue = pendingByScope.get(scope) ?? [];
          queue.push((subjectOverride?: string) => {
            resolve(jsonResponse(datasetForScope(scope, subjectOverride)));
          });
          pendingByScope.set(scope, queue);
        });
      }
      return jsonResponse(datasetForScope(scope));
    }

    if (method !== "GET" && method !== "HEAD") {
      const bodyScope = scopeOfBody(body, url);
      const looksImpact =
        /impact|preview|correct|approve|forget|revoke|expire|archive|resolve/iu.test(url) ||
        (body !== null && typeof body === "object" && Object.keys(body as Record<string, unknown>).length > 0);
      if (looksImpact) {
        const recordBody = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
        const confirming =
          /confirm|commit|apply|execute/iu.test(url) ||
          recordBody["confirm"] === true ||
          recordBody["commit"] === true ||
          recordBody["state"] === "confirm" ||
          recordBody["action"] === "confirm" ||
          recordBody["action"] === "commit" ||
          (typeof recordBody["previewId"] === "string" && recordBody["preview"] !== true);
        if (confirming) return jsonResponse(commitPayload(bodyScope));
        return jsonResponse(previewPayload(bodyScope));
      }
      return jsonResponse({ ok: true, success: true });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;

  const location = {
    href: "http://localhost/ui",
    origin: "http://localhost",
    protocol: "http:",
    host: "localhost",
    hostname: "localhost",
    port: "",
    pathname: "/ui",
    search: "",
    hash: "",
    toString: () => "http://localhost/ui",
  };
  const history = {
    state: null as unknown,
    length: 1,
    pushState: () => undefined,
    replaceState: () => undefined,
    back: () => undefined,
    forward: () => undefined,
  };
  const navigator = { userAgent: "cortex-inspector-q53-focus", clipboard: undefined };
  const sessionStorage = new ShimStorage();
  const localStorage = new ShimStorage();
  const windowListeners = new Map<string, EventListener[]>();
  const windowShim: Record<string, unknown> = {
    document,
    location,
    history,
    navigator,
    localStorage,
    sessionStorage,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: scheduleTimeout,
    clearTimeout: clearTimer,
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
    URL,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };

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
      `${INSPECTOR_CLIENT_JS}\n//# sourceURL=cortex-inspector-q53-focus.js\n`,
    );
    factory(
      windowShim,
      document,
      navigator,
      location,
      history,
      localStorage,
      sessionStorage,
      fetchImpl,
      ShimEventBase,
      ShimEventBase,
      URL,
      requestFrame,
      () => undefined,
      scheduleTimeout,
      clearTimer,
      scheduleInterval,
      clearIntervalHandle,
      globalThis.FormData,
      globalThis.File,
    );
  } catch (error) {
    record(error);
  }

  const harness: Harness = {
    document,
    errors,
    calls,
    flush,
    deferScope: (scope: string) => {
      deferredScopes.add(scope);
    },
    resolveScope: (scope: string, subjectOverride?: string) => {
      deferredScopes.delete(scope);
      const pending = pendingByScope.get(scope) ?? [];
      pendingByScope.delete(scope);
      for (const deliver of pending) deliver(subjectOverride);
    },
    pendingCount: (scope: string) => (pendingByScope.get(scope) ?? []).length,
    mutations: () =>
      calls.filter(
        (call) => call.method !== "GET" && call.method !== "HEAD" && !isPreviewCall(call),
      ),
    previewCalls: () => calls.filter(isPreviewCall),
    canvasEvents: () => canvasEventCount,
    cleanup: () => {
      process.off("unhandledRejection", onUnhandled);
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
      for (const handle of intervals) clearInterval(handle);
      intervals.clear();
      frames.length = 0;
      document.activeElement = null;
    },
  };
  return harness;
}

// ---------------------------------------------------------------------------
// Keyboard and query helpers (no .click() call sites below)
// ---------------------------------------------------------------------------

function byId(h: Harness, id: string): ShimNode {
  const node = h.document.getElementById(id);
  if (!node) throw new Error(`rendered /ui document is missing #${id}`);
  return node;
}

function nodeText(node: ShimNode | null | undefined): string {
  return node ? node.textContent : "";
}

function isVisible(node: ShimNode | null | undefined): boolean {
  let current: ShimNode | null = node ?? null;
  while (current) {
    if (current.hidden || current.hasAttribute("hidden")) return false;
    if (String(current.style["display"] ?? "") === "none") return false;
    if (String(current.style["visibility"] ?? "") === "hidden") return false;
    if (current.localName === "dialog" && !current.hasAttribute("open")) return false;
    current = current.parentNode;
  }
  return Boolean(node);
}

function relationshipRows(table: ShimNode): ShimNode[] {
  const tableRows = table
    .querySelectorAll("tr")
    .filter((row) => row.querySelectorAll("td").length > 0 || row.getAttribute("role") === "row");
  const candidates = tableRows.length > 0 ? tableRows : table.querySelectorAll('[role="row"]');
  return candidates.filter((row) => {
    if (!isVisible(row)) return false;
    if (row.querySelectorAll("th").length > 0 && row.querySelectorAll("td").length === 0) return false;
    return true;
  });
}

function visibleRowText(table: ShimNode): string {
  return relationshipRows(table)
    .map((row) => nodeText(row))
    .join(" ");
}

function focusableNodes(root: ShimDocument | ShimNode): ShimNode[] {
  const nodes = root.querySelectorAll('button, [role="button"], a, input, select, textarea, [tabindex]');
  const seen = new Set<ShimNode>();
  const out: ShimNode[] = [];
  for (const node of nodes) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (!isVisible(node) || node.disabled) continue;
    const tabIndexRaw = node.getAttribute("tabindex");
    if (tabIndexRaw !== null && Number(tabIndexRaw) < 0) continue;
    out.push(node);
  }
  return out;
}

function pressable(node: ShimNode): boolean {
  if (node.localName === "button" || node.localName === "a") return !node.disabled;
  const role = String(node.getAttribute("role") ?? "").toLowerCase();
  return ["button", "link", "menuitem", "option", "tab", "checkbox", "radio", "switch"].includes(role);
}

function moveFocusByTab(h: Harness, backwards: boolean): void {
  const list = focusableNodes(h.document);
  if (list.length === 0) return;
  const active = h.document.activeElement;
  const index = active ? list.indexOf(active) : -1;
  const nextIndex =
    index < 0
      ? backwards
        ? list.length - 1
        : 0
      : (index + (backwards ? -1 : 1) + list.length) % list.length;
  list[nextIndex]?.focus();
}

function pressKey(
  h: Harness,
  node: ShimNode,
  key: string,
  extra: Record<string, unknown> = {},
): void {
  node.focus();
  const event = h.document.createEvent("keydown", { key, target: node, ...extra });
  node.dispatchEvent(event);
  if (event.defaultPrevented) return;
  if ((key === "Enter" || key === " " || key === "Spacebar") && pressable(node)) {
    node.click();
  }
  if (key === "Tab") moveFocusByTab(h, Boolean(extra["shiftKey"]));
}

function triggerInRow(h: Harness, row: ShimNode, table: ShimNode): ShimNode | null {
  const candidates = row.querySelectorAll('button, [role="button"], a');
  const visible = candidates.filter((node) => isVisible(node) && !node.disabled);
  if (visible.length === 0) return null;
  const labelOf = (node: ShimNode): string =>
    `${nodeText(node)} ${node.getAttribute("aria-label") ?? ""} ${node.getAttribute("title") ?? ""} ${node.getAttribute("data-action") ?? ""}`;
  const impact = visible.find((node) => /correct|preview|impact|edit|revise|change|expire|revoke|archive|forget/iu.test(labelOf(node)));
  if (impact) return impact;
  const inTable = table.querySelectorAll('button, [role="button"]').filter((node) => isVisible(node));
  const labelled = inTable.find((node) => /correct|preview|impact|edit|revise/iu.test(labelOf(node)));
  return labelled ?? visible[0] ?? null;
}

function inside(node: ShimNode | null, ancestor: ShimNode | null): boolean {
  if (!node || !ancestor) return false;
  return node === ancestor || ancestor.contains(node);
}

function previewOpen(h: Harness): boolean {
  return isVisible(h.document.getElementById("impact-preview"));
}

async function navigateToSubjectRow(
  h: Harness,
  table: ShimNode,
  subject: string,
): Promise<{ row: ShimNode; trigger: ShimNode }> {
  const rows = relationshipRows(table);
  const row = rows.find((entry) => nodeText(entry).includes(subject));
  if (!row) {
    throw new Error(`no relationship row for ${subject}; table shows: ${visibleRowText(table)}`);
  }
  const firstRow = rows.find((entry) => entry !== row) ?? rows[0]!;
  const firstTrigger = triggerInRow(h, firstRow, table);
  if (firstTrigger) firstTrigger.focus();
  else {
    const focusables = focusableNodes(firstRow);
    if (focusables[0]) focusables[0].focus();
    else firstRow.focus();
  }
  if (!inside(h.document.activeElement, row)) {
    const start = h.document.activeElement ?? table;
    pressKey(h, start, "ArrowDown");
    if (!inside(h.document.activeElement, row)) {
      for (let step = 0; step < 24 && !inside(h.document.activeElement, row); step += 1) {
        pressKey(h, h.document.activeElement ?? start, "Tab");
      }
    }
  }
  if (!inside(h.document.activeElement, row)) {
    throw new Error(
      `keyboard navigation never reached the ${subject} row; active=${nodeText(h.document.activeElement)}`,
    );
  }
  let trigger = triggerInRow(h, row, table);
  if (!trigger) {
    trigger = h.document.activeElement ?? row;
  } else if (!inside(h.document.activeElement, trigger)) {
    // If arrow navigation landed on the row or another action, Tab to the
    // correction action rather than clicking it.
    for (let step = 0; step < 12 && h.document.activeElement !== trigger; step += 1) {
      const activeInRow = inside(h.document.activeElement, row);
      if (!activeInRow) break;
      pressKey(h, h.document.activeElement!, "Tab");
    }
    if (h.document.activeElement !== trigger) trigger.focus();
  }
  return { row, trigger };
}

async function openImpactPreview(
  h: Harness,
): Promise<{ table: ShimNode; row: ShimNode; trigger: ShimNode; preview: ShimNode }> {
  const table = byId(h, "relationship-table");
  expect(isVisible(table)).toBe(true);
  const { row, trigger } = await navigateToSubjectRow(h, table, "Workshop A");
  pressKey(h, trigger, "Enter");
  await h.flush();
  if (!previewOpen(h)) {
    pressKey(h, trigger, " ");
    await h.flush();
  }
  const preview = byId(h, "impact-preview");
  expect(previewOpen(h)).toBe(true);
  return { table, row, trigger, preview };
}

async function cancelImpactPreview(h: Harness): Promise<void> {
  const cancel = byId(h, "impact-cancel");
  expect(isVisible(cancel)).toBe(true);
  pressKey(h, cancel, "Enter");
  await h.flush();
}

async function confirmImpactPreview(h: Harness): Promise<void> {
  const preview = byId(h, "impact-preview");
  for (const field of preview.querySelectorAll("input, textarea, select")) {
    if (!isVisible(field) || field.disabled) continue;
    if (!field.value) {
      const tag = field.localName;
      field.value = tag === "select" ? "4" : "4 hours";
      field.dispatchEvent(h.document.createEvent("input", { target: field }));
      field.dispatchEvent(h.document.createEvent("change", { target: field }));
    }
  }
  await h.flush(2);
  const confirm = byId(h, "impact-confirm");
  expect(isVisible(confirm)).toBe(true);
  pressKey(h, confirm, "Enter");
  await h.flush(14);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("W53 keyboard-only relationship table and impact preview", () => {
  test("document contract exposes the table, impact dialog and nonvisual status ids", () => {
    const html = renderInspectorHtml({ nonce: "nonce-q53-contract" });
    const tagFor = (id: string): string => {
      const match = new RegExp(`<[^>]*\\bid="${id}"[^>]*>`, "u").exec(html);
      if (!match) throw new Error(`rendered /ui document is missing #${id}`);
      return match[0];
    };

    const tableTag = tagFor("relationship-table");
    expect(tableTag).toMatch(/aria-label|aria-labelledby|role="(?:table|grid)"/u);
    const previewTag = tagFor("impact-preview");
    expect(previewTag).toMatch(/<(?:dialog|section|aside|div|region)\b/u);
    expect(previewTag).toMatch(/aria-label|aria-labelledby/u);
    const confirmTag = tagFor("impact-confirm");
    expect(confirmTag).toMatch(/^<button\b|role="button"/u);
    const cancelTag = tagFor("impact-cancel");
    expect(cancelTag).toMatch(/^<button\b|role="button"/u);
    const statusTag = tagFor("impact-status");
    expect(statusTag).toMatch(/role="(?:status|alert)"/u);
    expect(statusTag).toMatch(/aria-live="(?:polite|assertive)"/u);

    for (const id of [
      "relationship-table",
      "impact-preview",
      "impact-confirm",
      "impact-cancel",
      "impact-status",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(id);
    }
    expect(INSPECTOR_CLIENT_JS).toMatch(/keydown/u);
    expect(INSPECTOR_CLIENT_JS).toMatch(/Escape/u);
    expect(INSPECTOR_CLIENT_JS).toMatch(/\.focus\(/u);
  });

  test("keyboard navigation reaches a row beyond the first and opens the preview without the canvas", async () => {
    const h = createHarness();
    try {
      await h.flush();
      expect(h.errors).toEqual([]);
      const canvas = byId(h, "graph-canvas");
      const { row, preview } = await openImpactPreview(h);
      expect(nodeText(row)).toContain("Workshop A");
      expect(previewOpen(h)).toBe(true);
      const active = h.document.activeElement;
      expect(active).not.toBeNull();
      expect(inside(active, preview)).toBe(true);
      expect(active).not.toBe(canvas);
      expect(h.canvasEvents()).toBe(0);
      expect(nodeText(byId(h, "impact-status")).trim().length).toBeGreaterThan(0);
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("cancel is keyboard-only, sends no mutation, restores focus and updates the live status", async () => {
    const h = createHarness();
    try {
      await h.flush();
      const { table, row, trigger } = await openImpactPreview(h);
      const status = byId(h, "impact-status");
      const beforeStatus = nodeText(status).trim();
      const mutationsBefore = h.mutations().length;

      await cancelImpactPreview(h);

      expect(previewOpen(h)).toBe(false);
      expect(h.mutations().length).toBe(mutationsBefore);
      const restored = h.document.activeElement;
      expect(restored).not.toBeNull();
      expect(inside(restored, h.document.documentElement)).toBe(true);
      expect(restored === trigger || inside(restored, trigger)).toBe(true);
      expect(restored).not.toBe(byId(h, "graph-canvas"));
      expect(h.canvasEvents()).toBe(0);
      const afterStatus = nodeText(status).trim();
      expect(afterStatus.length).toBeGreaterThan(0);
      expect(afterStatus).not.toBe(beforeStatus);
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("Escape cancels the preview and returns focus to the invoking table control", async () => {
    const h = createHarness();
    try {
      await h.flush();
      const { table, row, trigger } = await openImpactPreview(h);
      const active = h.document.activeElement ?? byId(h, "impact-preview");
      pressKey(h, active, "Escape");
      await h.flush();
      expect(previewOpen(h)).toBe(false);
      const restored = h.document.activeElement;
      expect(restored).not.toBeNull();
      expect(inside(restored, h.document.documentElement)).toBe(true);
      expect(restored === trigger || inside(restored, trigger)).toBe(true);
      expect(h.canvasEvents()).toBe(0);
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("confirmation is keyboard-only, submits under the row scope, restores focus and announces status", async () => {
    const h = createHarness();
    try {
      await h.flush();
      const { table, row, trigger } = await openImpactPreview(h);
      const status = byId(h, "impact-status");
      const beforeStatus = nodeText(status).trim();
      const mutationsBefore = h.mutations().length;

      await confirmImpactPreview(h);

      const mutations = h.mutations();
      expect(mutations.length).toBeGreaterThan(mutationsBefore);
      const submitted = mutations.slice(mutationsBefore);
      expect(
        submitted.some((call) => /workshop-a|preview_workshop-a/iu.test(`${call.url} ${JSON.stringify(call.body)}`)),
      ).toBe(true);
      expect(previewOpen(h)).toBe(false);
      const restored = h.document.activeElement;
      expect(restored).not.toBeNull();
      expect(inside(restored, h.document.documentElement)).toBe(true);
      expect(inside(restored, row) || inside(restored, table) || inside(restored, trigger)).toBe(true);
      expect(restored).not.toBe(byId(h, "graph-canvas"));
      expect(h.canvasEvents()).toBe(0);
      const afterStatus = nodeText(status).trim();
      expect(afterStatus.length).toBeGreaterThan(0);
      expect(afterStatus).not.toBe(beforeStatus);
      expect(afterStatus).not.toMatch(/^[—–-]+$/u);
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a scope change clears stale rows before the new scope replies", async () => {
    const h = createHarness();
    try {
      await h.flush();
      const table = byId(h, "relationship-table");
      expect(visibleRowText(table)).toContain("Workshop A");

      h.deferScope(WORKSHOP_B);
      const scopeInput = byId(h, "scope-input");
      scopeInput.value = WORKSHOP_B;
      scopeInput.dispatchEvent(h.document.createEvent("change", { target: scopeInput }));
      await h.flush(4);

      expect(visibleRowText(table)).not.toContain("Workshop A");
      expect(h.pendingCount(WORKSHOP_B)).toBeGreaterThan(0);

      h.resolveScope(WORKSHOP_B);
      await h.flush(12);
      expect(visibleRowText(table)).toContain("Workshop B");
      expect(visibleRowText(table)).not.toContain("Workshop A");
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a late reply from the previous scope never overwrites the current scope", async () => {
    const h = createHarness({ deferScopes: [WORKSHOP_A] });
    try {
      await h.flush(4);
      const table = byId(h, "relationship-table");
      expect(visibleRowText(table)).not.toContain("Workshop A");

      h.deferScope(WORKSHOP_B);
      const scopeInput = byId(h, "scope-input");
      scopeInput.value = WORKSHOP_B;
      scopeInput.dispatchEvent(h.document.createEvent("change", { target: scopeInput }));
      await h.flush(4);
      expect(h.pendingCount(WORKSHOP_B)).toBeGreaterThan(0);

      h.resolveScope(WORKSHOP_B);
      await h.flush(12);
      expect(visibleRowText(table)).toContain("Workshop B");

      expect(h.pendingCount(WORKSHOP_A)).toBeGreaterThan(0);
      h.resolveScope(WORKSHOP_A, "Late Workshop A");
      await h.flush(12);

      const text = visibleRowText(table);
      expect(text).toContain("Workshop B");
      expect(text).not.toContain("Late Workshop A");
      expect(text).not.toContain("Workshop A");
      expect(h.errors).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});
