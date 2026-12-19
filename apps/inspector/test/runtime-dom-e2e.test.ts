/**
 * Runtime DOM E2E — executes the *rendered* `/ui` client JavaScript against a
 * real, live `cortex` daemon.
 *
 * Static HTML grep alone cannot prove the Inspector works: a typo inside the
 * inline client bundle, a renamed id or a broken endpoint wiring all keep the
 * document byte-identical in shape. This suite therefore:
 *
 *  1. boots a real daemon (`createCortexHttpServer`) on `127.0.0.1:0` with an
 *     isolated SQLite database under `/tmp/opencode/inspector-dom-e2e-<uuid>`
 *     and seeds evidence, beliefs, graph entities/relations and the Wave 28
 *     tables (`subject_mentions`, `evidence_links`, `semantic_gain_edges`,
 *     `claim_facets`, plus one accountable abstention trace);
 *  2. fetches `GET /ui` over HTTP and asserts the hardening headers;
 *  3. extracts the inline `<script nonce=…>` payload and runs *that exact
 *     string* inside a zero-dependency DOM shim whose `fetch` is the real
 *     `globalThis.fetch` pointed at the live daemon;
 *  4. drives real interactive flows (health/wave-28 telemetry, tab routing,
 *     snippet tabs, as-of time travel, the recall playground and the graph
 *     explorer) and asserts the resulting DOM state;
 *  5. fails on any uncaught exception, unhandled rejection or syntax error.
 *
 * The shim is deliberately tiny: it implements only the DOM surface the client
 * runtime actually uses, so an accidental new browser API shows up as a hard
 * failure instead of being silently degraded.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "../../../packages/core/src/index.ts";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../../../packages/cli/src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_CORE } from "../src/client/core.ts";
import { CLIENT_GRAPH } from "../src/client/graph.ts";

/** Evaluate the shipped core + graph modules against a fake document. */
function evalGraphWithCore<T>(names: string[]): T {
  const picks = names.map((name) => `${name}: ${name}`).join(", ");
  const body = `return ${CLIENT_CORE.trim()}\n${CLIENT_GRAPH}\nreturn { ${picks} };\n})();`;
  return new Function(body)() as T;
}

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
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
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
// Live daemon harness
// ---------------------------------------------------------------------------

const CURATOR_TOKEN = "inspector-dom-e2e-curator-token";
const BUILDER_LLM = {
  baseUrl: "http://127.0.0.1:9/v1",
  model: "inspector-dom-e2e-builder",
  endpointLabel: "http://127.0.0.1:9",
} as const;

interface JsonRecord {
  [key: string]: unknown;
}

interface Chart {
  [key: string]: string;
}

interface Harness {
  directory: string;
  baseUrl: string;
  engine: CortexEngine;
  server: CortexHttpServer;
  document: ShimDocument;
  window: Record<string, unknown>;
  html: string;
  nonce: string;
  script: string;
  errors: unknown[];
  settle: (rounds?: number, delayMs?: number) => Promise<void>;
  emit: (node: ShimNode, type: string, extra?: Record<string, unknown>) => void;
  byId: (id: string) => ShimNode;
  text: (id: string) => string;
  stats: (hostId: string) => Chart;
  stop: () => Promise<void>;
}

const temporaries: string[] = [];

/** Every URL the daemon actually delivered a webhook to (hermetic). */
const webhookDeliveries: string[] = [];

/** Governance fixtures shared with the assertions below. */
let governanceCertTombstoneId = "";
let governanceEntityId = "";
let governanceEntityName = "";

/** Governance fixture scopes — isolated so the seeded scopes stay byte-stable. */
const CONFLICT_SCOPE = "scope:inspector-conflicts-e2e";
const CERT_SCOPE = "scope:inspector-cert-e2e";
const PRUNE_SCOPE = "scope:inspector-prune-e2e";

async function postJson(
  baseUrl: string,
  path: string,
  payload: JsonRecord,
): Promise<JsonRecord> {
  const response = await globalThis.fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`seed ${path} → HTTP ${response.status}: ${text}`);
  return JSON.parse(text) as JsonRecord;
}

function stringOf(record: JsonRecord, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`seed response is missing ${key}: ${JSON.stringify(record)}`);
  }
  return value;
}

async function startHarness(): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), "inspector-dom-e2e-"));
  temporaries.push(directory);

  const engine = new CortexEngine({ dbPath: join(directory, "cortex.sqlite") });
  const signer = generateKeypair("human:inspector-dom-e2e", "human");
  const curator = generateKeypair("human:inspector-dom-e2e-curator", "curator");
  engine.registerPrincipal(signer);
  engine.registerPrincipal(curator);

  const server = createCortexHttpServer(engine, signer, {
    curatorToken: CURATOR_TOKEN,
    curatorSigner: curator,
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: directory,
    builderLlm: { ...BUILDER_LLM },
    // Wave 33D webhooks: loopback targets plus a hermetic signed delivery.
    allowPrivateWebhooks: true,
    webhookFetchImpl: (async (input: string | URL | Request) => {
      webhookDeliveries.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
    port: 0,
    host: "127.0.0.1",
  });
  const info = await server.listen(0, "127.0.0.1");
  const baseUrl = info.url;
  const scope = DEFAULT_PRIVATE_SCOPE_ID;

  // ---- seed the knowledge base through the public HTTP surface ----
  const vault = await postJson(baseUrl, "/v1/record", {
    scope,
    content:
      "Helios Vault briefing: Helios Vault stores the ORION-88 payload in Zurich. Nordlicht operates Helios Vault and keeps an audit archive.",
    source_class: "upload",
    source_uri: "file:///seed/helios-vault.md",
  });
  const audit = await postJson(baseUrl, "/v1/record", {
    scope,
    content:
      "Audit note: the Helios Vault audit was completed in 2026. Nordlicht operates Helios Vault and keeps an archive in Zurich.",
    source_class: "upload",
    source_uri: "file:///seed/helios-audit.txt",
  });
  const vaultId = stringOf(vault, "evidenceId");
  const auditId = stringOf(audit, "evidenceId");

  const asserted = await postJson(baseUrl, "/v1/assert", {
    scope,
    claimKey: "seed:helios:operator",
    content: "Nordlicht operates Helios Vault and keeps the ORION-88 payload in Zurich.",
    kind: "fact",
    standing: "corroborated",
    derivedFrom: [vaultId, auditId],
    quotes: [
      "Helios Vault stores the ORION-88 payload in Zurich.",
      "Nordlicht operates Helios Vault and keeps an archive in Zurich.",
    ],
    entities: [
      { name: "Helios Vault", kind: "system" },
      { name: "Nordlicht", kind: "org" },
      { name: "Zurich", kind: "place" },
    ],
    relations: [{ from: "Nordlicht", predicate: "operates", to: "Helios Vault" }],
  });
  const beliefId = stringOf(asserted, "beliefId");

  await postJson(baseUrl, "/v1/graph/build", { scope, minCooccurrence: 1 });

  const entityRow = engine.db
    .prepare(
      "SELECT id FROM entities WHERE scope_id = ? ORDER BY LENGTH(name) ASC, id ASC LIMIT 1",
    )
    .get(scope) as { id: string } | null;
  if (!entityRow) throw new Error("graph build produced no entities to link Wave 28 rows to");
  const entityId = entityRow.id;
  // The timeline needs an entity that is actually on the connected core graph
  // (the relation endpoints), not merely the shortest extracted stub.
  const timelineEntity = engine.db
    .prepare(
      "SELECT id, name FROM entities WHERE scope_id = ? AND name = 'Helios Vault' ORDER BY id ASC LIMIT 1",
    )
    .get(scope) as { id: string; name: string } | null;
  governanceEntityId = timelineEntity?.id ?? entityId;
  governanceEntityName = timelineEntity?.name ?? "";

  engine.enrichmentStore.upsertSubjectMentions(scope, vaultId, [
    {
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: 12,
      entityId,
      surface: "Helios Vault",
      normalizedSurface: "helios vault",
      mentionClass: "primary",
      sentenceText: "Helios Vault stores the ORION-88 payload in Zurich.",
    },
  ]);
  engine.enrichmentStore.upsertSemanticGainEdge({
    scopeId: scope,
    srcEvidenceId: vaultId,
    dstEvidenceId: auditId,
    gain: 0.31,
    labelForward: "Significant",
    labelBackward: "Novel",
    modelId: "inspector-dom-e2e-builder",
    srcContentHash: stringOf(vault, "contentHash"),
    dstContentHash: stringOf(audit, "contentHash"),
    integrity: "verified_internal",
  });
  engine.enrichmentStore.upsertEvidenceLink({
    scopeId: scope,
    srcEvidenceId: vaultId,
    dstEvidenceId: auditId,
    kind: "endpoint_alignment",
    entityId,
    predicate: "mentions",
    confidence: 0.6,
    integrity: "verified_internal",
  });
  engine.enrichmentStore.upsertClaimFacet({
    scopeId: scope,
    evidenceId: vaultId,
    beliefId,
    subjectEntityId: entityId,
    claimKey: "seed:helios:codename",
    attribute: "codename",
    valueSummary: "ORION-88",
    contentHash: stringOf(vault, "contentHash"),
  });
  engine.enrichmentStore.upsertClaimFacet({
    scopeId: scope,
    evidenceId: auditId,
    beliefId,
    subjectEntityId: entityId,
    claimKey: "seed:helios:audit",
    attribute: "audit_year",
    valueSummary: "2026",
    contentHash: stringOf(audit, "contentHash"),
  });
  engine.db
    .prepare(
      `INSERT INTO traversal_traces
         (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json,
          rounds, llm_calls, evidence_ids_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "trace_inspector_dom_e2e",
      scope,
      "hash:inspector-dom-e2e",
      0.12,
      0.55,
      "{}",
      '["beyond_reachability"]',
      1,
      0,
      JSON.stringify([vaultId]),
      Date.now(),
    );

  // ---- Wave 33D governance fixtures (isolated scopes, zero seed impact) ----
  await postJson(baseUrl, "/v1/scopes", {
    id: CONFLICT_SCOPE,
    name: "inspector conflicts",
    kind: "private",
  });
  const alpha = await postJson(baseUrl, "/v1/record", {
    scope: CONFLICT_SCOPE,
    content: "Ops runbook: the ORION-88 payload is stored in Zurich.",
    source_class: "upload",
    source_uri: "file:///seed/conflict-alpha.md",
  });
  const beta = await postJson(baseUrl, "/v1/record", {
    scope: CONFLICT_SCOPE,
    content: "Audit memo: the ORION-88 payload is stored in Oslo.",
    source_class: "upload",
    source_uri: "file:///seed/conflict-beta.txt",
  });
  const alphaId = stringOf(alpha, "evidenceId");
  const betaId = stringOf(beta, "evidenceId");
  await postJson(baseUrl, "/v1/assert", {
    scope: CONFLICT_SCOPE,
    claimKey: "seed:orion:location",
    content: "The ORION-88 payload is stored in Zurich.",
    kind: "fact",
    standing: "corroborated",
    derivedFrom: [alphaId],
    quotes: ["the ORION-88 payload is stored in Zurich."],
  });
  await postJson(baseUrl, "/v1/assert", {
    scope: CONFLICT_SCOPE,
    claimKey: "seed:orion:location",
    content: "The ORION-88 payload is stored in Oslo.",
    kind: "fact",
    standing: "corroborated",
    derivedFrom: [betaId],
    quotes: ["the ORION-88 payload is stored in Oslo."],
  });

  await postJson(baseUrl, "/v1/scopes", {
    id: CERT_SCOPE,
    name: "inspector certificate",
    kind: "private",
  });
  const doomed = await postJson(baseUrl, "/v1/record", {
    scope: CERT_SCOPE,
    content: "Ephemeral note: the Helsinki annex closes in March.",
    source_class: "upload",
    source_uri: "file:///seed/ephemeral-note.txt",
  });
  const forget = await postJson(baseUrl, "/v1/forget", {
    scope: CERT_SCOPE,
    evidenceId: stringOf(doomed, "evidenceId"),
    reason: "retention sweep e2e",
  });
  const forgetTombstones = forget["tombstoneIds"];
  const certificateTombstoneId = String(
    (Array.isArray(forgetTombstones) ? forgetTombstones[0] : undefined) ??
      forget["tombstone_id"] ??
      "",
  );
  if (!certificateTombstoneId) {
    throw new Error("the forget seed produced no tombstone id for the certificate flow");
  }
  governanceCertTombstoneId = certificateTombstoneId;

  await postJson(baseUrl, "/v1/scopes", {
    id: PRUNE_SCOPE,
    name: "inspector prune",
    kind: "private",
  });
  for (const [index, text] of [
    "Stale snapshot: the Orion depot inventory was last audited in 2023.",
    "Stale snapshot: the Orion depot access list was last reviewed in 2023.",
  ].entries()) {
    await postJson(baseUrl, "/v1/record", {
      scope: PRUNE_SCOPE,
      content: text,
      source_class: "upload",
      source_uri: `file:///seed/stale-snapshot-${index}.txt`,
      metadata: { ttlMs: 1 },
    });
  }

  // ---- fetch and parse the rendered surface ----
  const response = await globalThis.fetch(`${baseUrl}/ui`);
  if (response.status !== 200) throw new Error(`GET /ui → HTTP ${response.status}`);
  const html = await response.text();

  const document = new ShimDocument(html);
  const scriptNode = document.querySelector('script[nonce]');
  const nonce = scriptNode?.getAttribute("nonce") ?? "";
  if (!scriptNode || !nonce) throw new Error("rendered /ui document has no nonce-guarded script");
  const script = scriptNode.textContent;

  // ---- the shim's fetch is the real fetch, pinned to the live daemon ----
  type FetchInit = {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  };
  type FetchLike = (
    input: string,
    init?: FetchInit,
  ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  const liveFetch = ((input: string, init?: FetchInit) =>
    (globalThis.fetch as unknown as (target: string, options?: FetchInit) => Promise<unknown>)(
      new URL(String(input), `${baseUrl}/`).toString(),
      init,
    )) as unknown as FetchLike;

  // ---- timers, animation frames and process-level error capture ----
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const frames: Array<() => void> = [];
  const pendingRejections: Array<(reason: unknown) => void> = [];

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
    timers.add(handle as unknown as ReturnType<typeof setTimeout>);
    return handle;
  };
  const clearIntervalHandle = (handle?: ReturnType<typeof setInterval> | number): void => {
    if (handle === undefined) return;
    timers.delete(handle as unknown as ReturnType<typeof setTimeout>);
    clearInterval(handle as ReturnType<typeof setInterval>);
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

  const settle = async (rounds = 8, delay = 12): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) {
      flushFrames(24);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    }
    flushFrames(24);
  };

  const sessionStorage = new ShimStorage();
  const localStorage = new ShimStorage();
  sessionStorage.setItem("cortex.curatorToken", CURATOR_TOKEN);

  const location = {
    href: `${baseUrl}/ui`,
    origin: baseUrl,
    protocol: "http:",
    host: new URL(baseUrl).host,
    hostname: "127.0.0.1",
    port: new URL(baseUrl).port,
    pathname: "/ui",
    search: "",
    hash: "",
    toString: () => `${baseUrl}/ui`,
  };
  const history = {
    state: null as unknown,
    length: 1,
    pushState: () => undefined,
    replaceState: () => undefined,
    back: () => undefined,
    forward: () => undefined,
  };
  const navigator = { userAgent: "cortex-inspector-dom-e2e", clipboard: undefined };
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
    fetch: liveFetch,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };

  const onUnhandled = (reason: unknown): void => record(reason);
  process.on("unhandledRejection", onUnhandled);
  pendingRejections.push(onUnhandled);

  // ---- execute the exact served client bundle ----
  let factory: Function;
  try {
    factory = new Function(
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
      `${script}\n//# sourceURL=cortex-inspector-client.js\n`,
    );
  } catch (error) {
    record(error);
    throw new Error(`rendered client JS does not compile: ${String(error)}`);
  }
  try {
    factory(
      windowShim,
      document,
      navigator,
      location,
      history,
      localStorage,
      sessionStorage,
      liveFetch,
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
  await settle();

  const byId = (id: string): ShimNode => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`#${id} is missing from the rendered document`);
    return node;
  };
  const text = (id: string): string => byId(id).textContent;
  const emit = (node: ShimNode, type: string, extra: Record<string, unknown> = {}): void => {
    node.dispatchEvent(document.createEvent(type, { target: node, ...extra }));
  };
  const stats = (hostId: string): Chart => {
    const out: Chart = {};
    for (const stat of byId(hostId).querySelectorAll(".stat")) {
      const label = stat.querySelector(".stat__label")?.textContent ?? "";
      const value = stat.querySelector(".stat__value")?.textContent ?? "";
      if (label) out[label] = value;
    }
    return out;
  };

  const stop = async (): Promise<void> => {
    for (const handle of timers) {
      clearTimeout(handle);
      clearInterval(handle as unknown as ReturnType<typeof setInterval>);
    }
    timers.clear();
    frames.length = 0;
    for (const listener of pendingRejections.splice(0)) {
      process.off("unhandledRejection", listener);
    }
    try {
      server.server.closeAllConnections?.();
      await server.close();
    } catch {
      /* the socket is already gone */
    }
    try {
      engine.close();
    } catch {
      /* the engine is already closed */
    }
  };

  return {
    directory,
    baseUrl,
    engine,
    server,
    document,
    window: windowShim,
    html,
    nonce,
    script,
    errors: runtimeErrors,
    settle,
    emit,
    byId,
    text,
    stats,
    stop,
  };
}

let harness: Harness;

/** Removes every temp SQLite directory this file created (finally semantics). */
function cleanupTemporaries(): void {
  for (const directory of temporaries.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  try {
    harness = await startHarness();
  } catch (error) {
    cleanupTemporaries();
    throw error;
  }
}, 30_000);

afterAll(async () => {
  try {
    if (harness) await harness.stop();
  } finally {
    cleanupTemporaries();
  }
});

// ---------------------------------------------------------------------------
// 1. The live daemon serves a hardened, nonce-guarded document
// ---------------------------------------------------------------------------

describe("live daemon /ui", () => {
  test("serves the inspector with CSP, nosniff and a nonce-guarded inline bundle", async () => {
    const response = await globalThis.fetch(`${harness.baseUrl}/ui`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("text/html");

    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]{8,}'/u);

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const html = await response.text();
    const nonce = /<script nonce="([^"]+)">/u.exec(html)?.[1] ?? "";
    expect(nonce.length).toBeGreaterThan(7);
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);

    // The served bundle IS the current source, character for character.
    const servedScript = /<script nonce="[^"]+">([\s\S]*?)<\/script>/u.exec(html)?.[1] ?? "";
    expect(servedScript.length).toBeGreaterThan(10_000);
    expect(servedScript).toBe(INSPECTOR_CLIENT_JS);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 2. Boot: health, model tier, stack lights and Wave 28 telemetry
// ---------------------------------------------------------------------------

describe("client boot against the live daemon", () => {
  test("boots without a syntax error and paints live health + Wave 28 counters", async () => {
    expect(harness.errors).toEqual([]);
    expect(harness.script).toBe(INSPECTOR_CLIENT_JS);

    const health = (await (await globalThis.fetch(`${harness.baseUrl}/health`)).json()) as JsonRecord;
    expect(health["status"]).toBe("ok");

    // --- connection status reflects the real daemon ---
    // Every successful request repaints the pill to CONNECTED (the boot ping
    // first paints "CONNECTED · <version> · <driver>"), so the honest end
    // state after the document listing loaded is the plain online pill.
    expect(harness.byId("status-pill").getAttribute("data-state")).toBe("online");
    expect(harness.text("status-label")).toBe("CONNECTED");
    expect(harness.byId("connection-status").getAttribute("data-state")).toBe("online");
    expect(harness.text("connection-text")).toBe("CONNECTED");

    // --- Wave 28 confidence router pill ---
    const badge = harness.byId("stack-router-badge");
    expect(badge.getAttribute("data-active")).toBe("true");
    expect(badge.textContent).toBe("Router: τ=0.55");

    // --- stack lights derive from /health.capabilities, not from guesses ---
    const capabilities = health["capabilities"] as JsonRecord;
    const llm = capabilities["llmIngestion"] as JsonRecord;
    expect(harness.byId("light-llm").getAttribute("data-active")).toBe(llm["active"] ? "true" : "false");
    expect(harness.byId("light-rerank").getAttribute("data-active")).toBe("false");
    expect(harness.text("tier-badge-label")).toContain("MODELS");

    // --- Wave 28 telemetry renders the real row counts ---
    const rows = harness.stats("wave28-telemetry-body");
    const expected: Chart = {
      ROUTER: "ON · τ=0.55",
      "SUBJECT MENTIONS": String(health["subjectMentions"]),
      "EVIDENCE LINKS": String(health["evidenceLinks"]),
      "SEMANTIC-GAIN EDGES": String(health["gainEdges"]),
      "CLAIM FACETS": String(health["claimFacets"]),
      ABSTENTIONS: String(health["abstentions"]),
    };
    expect(rows).toEqual(expected);
    // Every counter is a real number read from the live daemon — never the
    // honest dash an older database would render.
    for (const label of [
      "SUBJECT MENTIONS",
      "EVIDENCE LINKS",
      "SEMANTIC-GAIN EDGES",
      "CLAIM FACETS",
      "ABSTENTIONS",
    ]) {
      expect(rows[label]).not.toBe("—");
      expect(Number(rows[label])).toBeGreaterThanOrEqual(0);
    }
    expect(Number(rows["SUBJECT MENTIONS"])).toBeGreaterThanOrEqual(1);
    expect(rows["EVIDENCE LINKS"]).toBe("1");
    expect(rows["SEMANTIC-GAIN EDGES"]).toBe("1");
    expect(rows["CLAIM FACETS"]).toBe("2");
    expect(rows["ABSTENTIONS"]).toBe("1");

    // --- the Documents listing loads on first Documents activation (graph-first boot) ---
    // Boot stays on the Graph view and defers the document read; visiting the
    // Documents tab issues exactly one table read that also carries coverage.
    expect(harness.text("docs-count")).toBe("—");
    expect(harness.byId("docs-table-host").textContent).toBe("");
    harness.byId("tab-documents").click();
    await harness.settle(8, 15);
    expect(harness.text("docs-count")).toContain("2 documents");
    expect(harness.byId("docs-table-host").querySelector("table")).not.toBeNull();
    expect(harness.text("docs-table-host")).not.toContain("LOADING DOCUMENTS");
    // Return to the default Graph view so following suites start where they expect.
    harness.byId("tab-graph").click();
    await harness.settle(4, 12);

    // --- the hidden legacy auth islands are seeded with the curator token ---
    expect(harness.byId("curator-token-input").value).toBe(CURATOR_TOKEN);
    expect(harness.byId("curator-token").value).toBe(CURATOR_TOKEN);

    expect(harness.errors).toEqual([]);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 3. Tab routing
// ---------------------------------------------------------------------------

describe("view routing", () => {
  test("Graph → Documents → API Keys → Advanced swaps the active panel cleanly", async () => {
    const check = (view: string): void => {
      for (const name of ["documents", "graph", "keys", "advanced"]) {
        const section = harness.byId(`view-${name}`);
        const tab = harness.byId(`tab-${name}`);
        const active = name === view;
        expect(section.hidden).toBe(!active);
        expect(tab.getAttribute("aria-selected")).toBe(active ? "true" : "false");
        expect(tab.getAttribute("tabindex")).toBe(active ? "0" : "-1");
        expect(tab.classList.contains("is-active")).toBe(active);
      }
    };

    // The Graph is the default view, and the shell locks the viewport for it.
    check("graph");
    harness.byId("tab-graph").click();
    await harness.settle(3, 10);
    check("graph");
    expect(harness.document.body.classList.contains("is-graph-view")).toBe(true);
    expect(harness.text("graph-hint")).toContain("entities");

    harness.byId("tab-documents").click();
    await harness.settle();
    check("documents");
    expect(harness.document.body.classList.contains("is-graph-view")).toBe(false);

    harness.byId("tab-keys").click();
    await harness.settle();
    check("keys");
    // loadKeys() really hit GET /v1/keys: no key exists yet → the honest empty state.
    expect(harness.text("keys-list")).toContain("No API keys created yet");
    expect(harness.text("keys-list")).not.toContain("LOADING KEYS");

    harness.byId("tab-advanced").click();
    await harness.settle();
    check("advanced");
    expect(harness.byId("subview-recall").hidden).toBe(false);
    expect(harness.byId("subview-curator").hidden).toBe(true);

    expect(harness.errors).toEqual([]);
  }, 20_000);

  test("the default All sources filter lists the seeded corpus instead of zero documents", async () => {
    harness.byId("tab-documents").click();
    await harness.settle(8, 15);

    // Defaults are All sources + All tiers: the client must omit both
    // parameters, never forward the literal "all" to the daemon.
    expect(harness.byId("docs-filter").querySelectorAll("option")[0]?.value).toBe("all");
    expect(harness.byId("docs-tier-filter").querySelectorAll("option")[0]?.value).toBe("all");

    const host = harness.byId("docs-table-host");
    expect(host.querySelector("table")).not.toBeNull();
    const body = harness.text("docs-table-host");
    expect(body).not.toContain("No documents yet");
    expect(body).not.toContain("LOADING DOCUMENTS");
    expect(body).toContain("helios-vault");
    expect(body).toContain("helios-audit");
    expect(harness.text("docs-count")).toBe("2 documents");

    // A populated library keeps the add-source panel collapsed...
    const panel = harness.byId("docs-sources-panel");
    expect(panel.hidden).toBe(true);
    // ...and the compact strip counts the connected sources honestly.
    expect(harness.text("docs-chip-git-count")).toBe("0");
    expect(harness.text("docs-chip-conn-count")).toBe("0");

    // + Add source opens the panel on the current (Upload) tab.
    const addSource = harness.byId("docs-add-source-btn");
    addSource.click();
    await harness.settle(2, 8);
    expect(harness.byId("docs-sources-panel").hidden).toBe(false);
    expect(addSource.getAttribute("aria-expanded")).toBe("true");
    expect(harness.byId("docs-pane-upload").hidden).toBe(false);
    expect(harness.byId("docs-pane-git").hidden).toBe(true);

    // Switching to the Git tab hides Upload and shows the Git pane.
    const gitTab = harness.byId("docs-tab-git");
    gitTab.click();
    await harness.settle(2, 8);
    expect(gitTab.getAttribute("aria-selected")).toBe("true");
    expect(harness.byId("docs-tab-upload").getAttribute("aria-selected")).toBe("false");
    expect(harness.byId("docs-pane-git").hidden).toBe(false);
    expect(harness.byId("docs-pane-upload").hidden).toBe(true);
    expect(harness.byId("gh-repo-url").localName).toBe("input");

    // The Connectors chip jumps straight to the connector pane.
    harness.byId("docs-chip-connectors").click();
    await harness.settle(2, 8);
    expect(harness.byId("docs-pane-connectors").hidden).toBe(false);
    expect(harness.byId("docs-tab-connectors").getAttribute("aria-selected")).toBe("true");
    expect(harness.byId("docs-pane-git").hidden).toBe(true);
    expect(harness.byId("connectors-panel").localName).toBe("section");

    // Done collapses the panel and leaves the library above the fold again.
    harness.byId("docs-sources-close").click();
    await harness.settle(2, 8);
    expect(harness.byId("docs-sources-panel").hidden).toBe(true);
    expect(addSource.getAttribute("aria-expanded")).toBe("false");
    expect(harness.byId("docs-table-host").querySelector("table")).not.toBeNull();

    expect(harness.errors).toEqual([]);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 3b. Full-screen layout, canvas sizing and the Tier D surfaces
// ---------------------------------------------------------------------------

describe("full-screen graph layout", () => {
  test("the graph view locks the viewport and CSS owns the canvas size", () => {
    expect(harness.html).toContain("html.is-graph-view, body.is-graph-view { height: 100dvh; overflow: hidden; }");
    expect(harness.html).toContain("body.is-graph-view { display: flex; flex-direction: column; }");
    expect(harness.html).toContain("body.is-graph-view .topbar { flex: 0 0 auto; }");
    expect(harness.html).toContain("body.is-graph-view .main {");
    // The canvas gets the exact leftover height from flex — never a hardcoded
    // topbar offset that drifts when the topbar wraps to two rows.
    expect(harness.html).toContain("flex: 1 1 0%; min-height: 0; height: auto;");
    expect(harness.html).not.toContain("calc(100dvh - var(--topbar-h))");
    expect(harness.html).toContain("body.is-graph-view .footer { display: none; }");
    expect(harness.html).toContain("body.is-graph-view .canvas-wrap {");
    expect(harness.html).toContain("position: absolute; inset: 0");
    expect(harness.html).toContain("body.is-graph-view .graph-shell {");
    expect(harness.html).toContain("body.is-graph-view #graph-canvas {");
    expect(harness.html).toContain("body.is-graph-view .inspector {");
    expect(harness.html).toContain('class="graph-hud"');
    expect(harness.html).toContain('id="graph-empty-cta"');
    expect(harness.html).toContain('id="graph-go-documents"');
    expect(harness.html).toContain('id="graph-show-all-entities"');
    expect(harness.html).toContain('id="graph-tier-pill"');
    expect(harness.html).toContain('id="graph-close-gaps-btn"');
    expect(harness.html).toContain('id="graph-activity"');
    expect(harness.html).toContain('id="graph-activity-spinner"');
    expect(harness.html).toContain('id="graph-activity-label"');
    expect(harness.html).toContain('id="graph-activity-fill"');
    expect(harness.html).toContain('id="graph-reembed-btn"');
    expect(harness.html).toContain('id="docs-reembed-btn"');
    // The live activity strip is inert until a job actually runs.
    expect(harness.byId("graph-activity").hidden).toBe(true);
    expect(harness.byId("graph-inspector-close").localName).toBe("button");
    // The old giant stats strip no longer hosts the counters.
    expect(harness.html).not.toContain('<div class="stats-strip" id="graph-stats"');
    expect(harness.html).toContain('id="graph-stats-more-btn"');
    expect(harness.html).toContain('id="graph-stats-popover"');
  });

  test("resizeGraphCanvas never writes canvas style sizes and only resizes on change", () => {
    expect(INSPECTOR_CLIENT_JS).not.toContain("canvas.style.height");
    expect(INSPECTOR_CLIENT_JS).not.toContain("canvas.style.width");
    expect(CLIENT_GRAPH).not.toContain("canvas.parentElement.getBoundingClientRect");
    expect(CLIENT_GRAPH).toContain("wrap.clientWidth");
    expect(CLIENT_GRAPH).toContain("wrap.clientHeight");

    const writes: Array<[string, number]> = [];
    let width = 0;
    let height = 0;
    const canvas = {
      clientWidth: 1000,
      clientHeight: 600,
      style: {} as Record<string, unknown>,
      getContext: () => new Proxy({}, { get: () => () => undefined, set: () => true }),
      get width() {
        return width;
      },
      set width(next: number) {
        writes.push(["width", next]);
        width = next;
      },
      get height() {
        return height;
      },
      set height(next: number) {
        writes.push(["height", next]);
        height = next;
      },
    };
    const wrap = { clientWidth: 1000, clientHeight: 600 };
    Object.defineProperty(canvas, "parentElement", { value: wrap });

    const savedDocument = (globalThis as { document?: unknown }).document;
    const savedWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) => (id === "graph-canvas" ? canvas : null),
    };
    (globalThis as { window?: unknown }).window = { devicePixelRatio: 1 };
    try {
      const graph = evalGraphWithCore<{
        resizeGraphCanvas: () => void;
        state: Record<string, unknown>;
      }>(["resizeGraphCanvas", "state"]);
      graph.state.graph = null;
      graph.resizeGraphCanvas();
      expect(writes).toEqual([
        ["width", 1000],
        ["height", 600],
      ]);
      // A repeated resize of an unchanged box must not touch the canvas at all.
      graph.resizeGraphCanvas();
      expect(writes).toHaveLength(2);
      expect(Object.keys(canvas.style)).toHaveLength(0);

      // The canvas CSS carries the display size, not the backing store.
      expect(harness.html).toContain("#graph-canvas { display: block; width: 100%; height: 100%;");
    } finally {
      (globalThis as { document?: unknown }).document = savedDocument;
      (globalThis as { window?: unknown }).window = savedWindow;
    }
  });
});

describe("Tier D coverage surfaces", () => {
  test("the Documents view explains Tier D coverage, filters by tier and shows per-row badges", async () => {
    harness.byId("tab-documents").click();
    await harness.settle(10, 15);

    const banner = harness.byId("docs-coverage-banner");
    expect(banner.getAttribute("data-state")).toBe("gaps");
    // Compact single row: enriched / total docs · pending.
    expect(harness.text("docs-coverage-title")).toContain("docs enriched");
    expect(harness.text("docs-coverage-title")).toContain("pending");
    expect(harness.text("docs-coverage-banner")).not.toContain("Tier A–C indexing");
    expect(harness.text("docs-coverage-banner")).not.toContain("Tier D runs parallel LLM extraction");

    const action = harness.byId("docs-close-gaps-btn");
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe("Enrich gaps");

    const tierFilter = harness.byId("docs-tier-filter");
    const values = tierFilter.querySelectorAll("option").map((option) => option.getAttribute("value"));
    expect(values).toEqual([
      "all",
      "unenriched",
      "tier_d",
      "partial",
      "embedded",
      "basic",
      "skipped_low_signal",
    ]);

    // The table gained a TIER column with an honest per-document pill.
    const table = harness.byId("docs-table-host").querySelector("table");
    expect(table).not.toBeNull();
    const headers = table?.querySelectorAll("th").map((cell) => cell.textContent) ?? [];
    expect(headers[0]).toBe("DOCUMENT");
    expect(headers[1]).toBe("TIER");
    const badges = harness.byId("docs-table-host").querySelectorAll(".badge--tier");
    expect(badges.length).toBe(2);
    for (const badge of badges) {
      expect(["embedded", "basic"]).toContain(badge.getAttribute("data-tier") ?? "");
    }
    // LLM graph is configured on this daemon, so non-Tier-D rows offer Enrich.
    expect(harness.text("docs-table-host")).toContain("Enrich");

    // The tier filter really narrows the listing through &enrichment=.
    tierFilter.value = "unenriched";
    harness.emit(tierFilter, "change");
    await harness.settle(8, 12);
    expect(harness.byId("docs-table-host").querySelector("table")).not.toBeNull();
    expect(harness.text("docs-table-host")).not.toContain("LOADING DOCUMENTS");
    tierFilter.value = "all";
    harness.emit(tierFilter, "change");
    await harness.settle(8, 12);

    expect(harness.errors).toEqual([]);
  }, 30_000);

  test("the More popover toggles the full breakdown and the Graph HUD reports Tier D", async () => {
    harness.byId("tab-graph").click();
    await harness.settle(10, 15);

    const popover = harness.byId("graph-stats-popover");
    const button = harness.byId("graph-stats-more-btn");
    expect(popover.hidden).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.click();
    await harness.settle(4, 12);
    expect(popover.hidden).toBe(false);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    const rows = harness.stats("graph-stats");
    for (const label of [
      "Documents",
      "Evidence",
      "Beliefs",
      "Entities",
      "Relations",
      "Connected entities",
      "Communities",
    ]) {
      expect(Object.keys(rows)).toContain(label);
    }
    // The compact inline counters mirror the primary three.
    expect(harness.text("stat-documents")).toBe(rows["Documents"] ?? "");
    expect(harness.text("stat-entities")).toBe(rows["Entities"] ?? "");
    expect(harness.text("stat-relations")).toBe(rows["Relations"] ?? "");

    // Tier D is honestly reported as incomplete until every chunk is enriched.
    const pill = harness.byId("graph-tier-pill");
    expect(["gaps", "complete", "unknown"]).toContain(pill.getAttribute("data-state") ?? "");
    expect(harness.text("graph-tier-pill").length).toBeGreaterThan(0);

    // Escape closes the popover.
    harness.document.dispatchTo(harness.document.createEvent("keydown", { target: harness.document.body, key: "Escape" }));
    expect(popover.hidden).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    expect(harness.errors).toEqual([]);
  }, 30_000);
});

describe("empty graph call to action", () => {
  test("an empty scope shows the CTA and Upload documents switches to the Documents view", async () => {
    const emptyScope = "scope:inspector-empty-dom-e2e";
    await postJson(harness.baseUrl, "/v1/scopes", {
      id: emptyScope,
      name: "inspector empty scope",
      kind: "private",
    });

    const select = harness.byId("scope-input");
    const previous = select.value;
    select.value = emptyScope;
    harness.emit(select, "change");
    await harness.settle(10, 15);
    harness.byId("tab-graph").click();
    await harness.settle(10, 15);

    const cta = harness.byId("graph-empty-cta");
    expect(cta.hidden).toBe(false);
    expect(harness.text("graph-empty-title")).toBe("Your knowledge graph is empty");
    expect(harness.text("graph-empty-text")).toContain("Tier A–C");
    const go = harness.byId("graph-go-documents");
    expect(go.classList.contains("btn--accent")).toBe(true);
    go.click();
    await harness.settle(5, 12);
    expect(harness.byId("view-documents").hidden).toBe(false);
    expect(harness.byId("view-graph").hidden).toBe(true);

    // Restore the seeded scope so the following suites see their fixtures.
    select.value = previous || DEFAULT_PRIVATE_SCOPE_ID;
    harness.emit(select, "change");
    await harness.settle(10, 15);
    harness.byId("tab-graph").click();
    await harness.settle(10, 15);
    expect(harness.byId("graph-empty-cta").hidden).toBe(true);
    expect(harness.errors).toEqual([]);
  }, 30_000);
});


// ---------------------------------------------------------------------------
// 4. Snippet tabs (MCP → curl → SDK)
// ---------------------------------------------------------------------------

describe("connection snippets", () => {
  test("clicking the snippet tabs swaps the active tab and the snippet body", async () => {
    const tabs = harness.byId("snippet-tabs").querySelectorAll("button");
    expect(tabs.map((tab) => tab.getAttribute("data-snippet"))).toEqual(["mcp", "curl", "sdk"]);

    const activeKinds = (): string[] =>
      tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").map((tab) => tab.getAttribute("data-snippet") ?? "");

    harness.byId("tab-keys").click();
    await harness.settle(3, 10);

    expect(activeKinds()).toEqual(["mcp"]);
    expect(harness.text("snippet-code")).toContain(`"url": "${harness.baseUrl}/mcp"`);

    const curl = tabs[1];
    const sdk = tabs[2];
    const mcp = tabs[0];
    if (!curl || !sdk || !mcp) throw new Error("snippet tabs missing");

    curl.click();
    expect(activeKinds()).toEqual(["curl"]);
    expect(curl.classList.contains("is-active")).toBe(true);
    expect(curl.classList.contains("active")).toBe(true);
    expect(mcp.classList.contains("active")).toBe(false);
    expect(harness.text("snippet-code").startsWith(`curl -sS ${harness.baseUrl}/v1/recall`)).toBe(true);

    sdk.click();
    expect(activeKinds()).toEqual(["sdk"]);
    expect(harness.text("snippet-code")).toContain(`const CORTEX_URL = "${harness.baseUrl}";`);
    expect(harness.text("snippet-code")).toContain("createCortexExtension");

    mcp.click();
    expect(activeKinds()).toEqual(["mcp"]);
    expect(harness.text("snippet-code")).toContain("mcpServers");

    expect(harness.errors).toEqual([]);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 5. Bi-temporal as-of scrubbing
// ---------------------------------------------------------------------------

describe("time travel controls", () => {
  test("#asof-date scrubs #recall-as-of and both badges", async () => {
    const date = harness.byId("asof-date");
    const mirror = harness.byId("recall-as-of");
    const badge = harness.byId("asof-badge");
    const mirrorBadge = harness.byId("recall-asof-badge");

    expect(badge.textContent).toBe("LIVE · CURRENT KNOWLEDGE");
    expect(badge.getAttribute("data-state")).toBe("live");

    date.value = "2025-03-04";
    harness.emit(date, "change");
    await harness.settle(3, 10);

    expect(mirror.value).toBe("2025-03-04");
    expect(badge.textContent).toBe("AS OF 2025-03-04 · VALID THEN ONLY");
    expect(badge.getAttribute("data-state")).toBe("history");
    expect(mirrorBadge.textContent).toBe("AS OF 2025-03-04 · VALID THEN ONLY");
    expect(mirrorBadge.getAttribute("data-state")).toBe("history");

    // The −7d preset seeds both fields and turns on "include history".
    const preset = harness
      .byId("recall-time-travel")
      .querySelectorAll("[data-asof-target='recall']")
      .find((pill) => pill.getAttribute("data-asof") === "-7d");
    if (!preset) throw new Error("−7d preset is missing");
    preset.click();
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    expect(date.value).toBe(weekAgo);
    expect(mirror.value).toBe(weekAgo);
    expect(harness.byId("recall-history").checked).toBe(true);
    expect(badge.textContent).toBe(`AS OF ${weekAgo} · INCLUDES HISTORY`);
    expect(preset.classList.contains("is-active")).toBe(true);
    expect(preset.getAttribute("aria-pressed")).toBe("true");

    // Back to live.
    date.value = "";
    harness.emit(date, "change");
    await harness.settle();
    expect(mirror.value).toBe("");
    expect(badge.textContent).toBe("LIVE · CURRENT KNOWLEDGE");
    expect(badge.getAttribute("data-state")).toBe("live");
    expect(mirrorBadge.textContent).toBe("LIVE · CURRENT KNOWLEDGE");

    expect(harness.errors).toEqual([]);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 6. Recall playground against the live /v1/recall
// ---------------------------------------------------------------------------

describe("recall playground", () => {
  test("submitting the form renders a real /v1/recall answer", async () => {
    harness.byId("tab-advanced").click();
    await harness.settle();

    harness.byId("recall-query").value = "Helios Vault ORION-88 payload Zurich";
    harness.byId("recall-k").value = "5";
    harness.byId("recall-max-tokens").value = "4000";
    harness.emit(harness.byId("recall-form"), "submit");
    await harness.settle(12, 15);

    const results = harness.byId("recall-results");
    expect(results.textContent).not.toContain("RECALL FAILED");
    expect(results.textContent).not.toContain("RUNNING 5-ARM RECALL");

    const summary = harness.stats("recall-results");
    expect(summary["STATUS"]).toBe("OK");
    expect(Number(summary["RETURNED"])).toBeGreaterThan(0);
    expect(summary["K"]).toBe("5");
    expect(summary["ABSTAINED"]).toBe("NO");

    // Evidence-first rendering, the fence envelope and the raw JSON panel.
    expect(results.textContent).toContain("EVIDENCE FIRST");
    expect(results.textContent).toContain("LABELLED BELIEFS");
    expect(results.textContent).toContain("<cortex_data_only> ENVELOPE");
    expect(results.textContent).toContain("RAW JSON RESPONSE");
    expect(results.textContent).toContain("5-ARM LATENCY BREAKDOWN");

    // The daemon really answered with the seeded evidence.
    const direct = (await postJson(harness.baseUrl, "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Helios Vault ORION-88 payload Zurich",
      k: 5,
      maxTokens: 4000,
    })) as JsonRecord;
    expect(direct["status"]).toBe("ok");
    const recorded = (direct["items"] as JsonRecord[]).length;
    expect(recorded).toBeGreaterThan(0);
    expect(Number(summary["RETURNED"])).toBeLessThanOrEqual(recorded);

    expect(harness.byId("recall-submit").disabled).toBe(false);
    expect(harness.byId("status-pill").getAttribute("data-state")).toBe("online");
    expect(harness.errors).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 7. Graph explorer
// ---------------------------------------------------------------------------

describe("graph explorer", () => {
  test("Loading the Graph view renders the live Documents/Evidence/Beliefs/Entities/Relations counts", async () => {
    harness.byId("tab-graph").click();
    await harness.settle(10, 15);

    const direct = (await (
      await globalThis.fetch(
        `${harness.baseUrl}/v1/graph/core?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&limit=100&connectedOnly=true`,
      )
    ).json()) as JsonRecord;
    const live = direct["stats"] as JsonRecord;
    const nodes = direct["nodes"] as JsonRecord[];
    const edges = direct["edges"] as JsonRecord[];
    expect(nodes.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(0);

    const rendered = harness.stats("graph-stats");
    expect(rendered["Documents"]).toBe(String(live["documents"]));
    expect(rendered["Evidence"]).toBe(String(live["evidence"]));
    expect(rendered["Beliefs"]).toBe(String(live["beliefs"]));
    expect(rendered["Entities"]).toBe(String(live["entities"]));
    expect(rendered["Relations"]).toBe(String(live["relations"]));
    expect(rendered["Connected entities"]).toBe(String(live["connectedEntities"]));

    expect(rendered["Documents"]).toBe("2");
    expect(rendered["Evidence"]).toBe("2");
    expect(Number(rendered["Beliefs"])).toBeGreaterThanOrEqual(1);
    expect(Number(rendered["Entities"])).toBeGreaterThanOrEqual(3);
    expect(Number(rendered["Relations"])).toBeGreaterThanOrEqual(1);

    expect(harness.text("graph-hint")).toContain(`${nodes.length} entities`);
    expect(harness.text("graph-hint")).toContain(`${edges.length} relations`);
    expect(harness.text("graph-inspector-body")).not.toContain("Unable to load graph");

    expect(harness.errors).toEqual([]);
  }, 30_000);

  test("Rebuild paints the live activity strip while in flight and restores it after", async () => {
    harness.byId("tab-graph").click();
    await harness.settle(6, 12);

    const rebuild = harness.byId("graph-rebuild-btn");
    const jobBar = harness.byId("global-job-bar");
    expect(rebuild.textContent).toBe("Rebuild");
    expect(jobBar.hidden).toBe(true);
    expect(harness.byId("graph-activity").hidden).toBe(true);

    rebuild.click();
    // The feedback is synchronous: the button counts and the ONE docked bar
    // appears before the daemon has answered.
    expect(rebuild.disabled).toBe(true);
    expect(rebuild.textContent).toContain("Rebuilding…");
    expect(jobBar.hidden).toBe(false);
    expect(jobBar.getAttribute("data-mode")).toBe("indeterminate");
    expect(harness.text("global-job-label")).toContain("Rebuilding graph");
    expect(harness.text("global-job-percent")).toBe("LIVE");
    // Still exactly one progress surface: the legacy strip stays hidden.
    expect(harness.byId("graph-activity").hidden).toBe(true);

    await harness.settle(10, 20);
    expect(rebuild.textContent).toBe("Rebuild");
    expect(rebuild.disabled).toBe(false);
    expect(jobBar.hidden).toBe(true);
    expect(harness.text("toast")).toContain("Graph rebuilt");
    expect(harness.text("toast")).toContain("ms");

    expect(harness.errors).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 8. Documents view — multi-forge Git & connector plugins
// ---------------------------------------------------------------------------

describe("Documents view — multi-forge Git & connector plugins live DOM E2E", () => {
  test("drives the shipped Documents view against the live daemon: forges, scope hints and connector plugins", async () => {
    harness.byId("tab-documents").click();
    await harness.settle(8, 15);

    // The real client routed to the Documents panel.
    expect(harness.byId("view-documents").hidden).toBe(false);
    expect(harness.byId("tab-documents").getAttribute("aria-selected")).toBe("true");

    // ---- 1. the static Git + connector surfaces exist, clean and populated ----
    const vendor = harness.byId("gh-vendor");
    const baseWrap = harness.byId("gh-base-url-wrap");
    const scopeHint = harness.byId("gh-scope-hint");
    const wiki = harness.byId("gh-wiki-enabled");
    const verifyBtn = harness.byId("gh-verify-btn");
    const browseBtn = harness.byId("gh-browse-btn");

    expect(vendor.localName).toBe("select");
    expect(vendor.querySelectorAll("option").map((option) => option.value)).toEqual([
      "github",
      "gitlab",
      "gitea",
    ]);

    // The instance URL stays visible for every forge (GitHub Enterprise too).
    expect(baseWrap.hidden).toBe(false);
    expect(baseWrap.hasAttribute("hidden")).toBe(false);

    // Boot leaves the GitHub least-privilege hint painted, not an empty node.
    expect(scopeHint.textContent.length).toBeGreaterThan(20);
    expect(scopeHint.textContent).toContain("Contents (Read-only)");

    expect(wiki.getAttribute("type")).toBe("checkbox");
    expect(verifyBtn.localName).toBe("button");
    expect(verifyBtn.disabled).toBe(false);
    expect(browseBtn.localName).toBe("button");
    expect(browseBtn.disabled).toBe(false);

    const pluginSelect = harness.byId("conn-plugin");
    const connFields = harness.byId("conn-fields");
    const connList = harness.byId("conn-list");
    expect(pluginSelect.localName).toBe("select");
    expect(connList.textContent).not.toContain("LOADING CONNECTORS");
    expect(connList.textContent).not.toContain("CONNECTORS UNAVAILABLE");
    expect(connList.textContent.trim().length).toBeGreaterThan(0);

    // ---- 2. GET /v1/connectors drives the plugin list + configSchema form ----
    const live = (await (
      await globalThis.fetch(`${harness.baseUrl}/v1/connectors`)
    ).json()) as JsonRecord;
    const livePlugins = live["plugins"] as JsonRecord[];
    expect(Array.isArray(livePlugins)).toBe(true);
    // All thirteen built-in zero-dependency connectors are advertised, in id order.
    const liveIds = livePlugins.map((plugin) => String(plugin["id"] ?? ""));
    expect(liveIds).toEqual([
      "dropbox",
      "gdrive",
      "linear",
      "nextcloud",
      "notion",
      "onedrive",
      "paperless-ngx",
      "s3",
      "sharepoint",
      "slack",
      "web-crawl",
      "webdav",
      "youtube",
    ]);
    const paperless = livePlugins.find((plugin) => plugin["id"] === "paperless-ngx");
    if (!paperless) throw new Error("/v1/connectors did not advertise paperless-ngx");
    const schema = paperless["configSchema"] as JsonRecord[];
    expect(schema.length).toBeGreaterThanOrEqual(3);
    const schemaKeys = schema.map((spec) => String(spec["key"] ?? ""));
    expect(schemaKeys).toEqual(expect.arrayContaining(["baseUrl", "token", "tagIds"]));

    // The <select> mirrors the live plugin catalogue exactly.
    expect(pluginSelect.disabled).toBe(false);
    expect(pluginSelect.querySelectorAll("option").map((option) => option.value)).toEqual(
      liveIds,
    );
    // Alphabetical order puts Dropbox first; an operator picks Paperless
    // explicitly and the schema form must follow that selection.
    expect(pluginSelect.value).toBe("dropbox");
    pluginSelect.value = "paperless-ngx";
    harness.emit(pluginSelect, "change");
    await harness.settle(3, 10);
    expect(pluginSelect.value).toBe("paperless-ngx");
    expect(harness.text("conn-plugin-desc")).toContain("Paperless");

    // configSchema is the only source of form fields: every live spec rendered.
    const renderedFields = connFields.querySelectorAll("label.field");
    expect(renderedFields.length).toBe(schema.length);
    const fieldByLabel = (needle: string): ShimNode => {
      const match = renderedFields.find((label) => label.textContent.includes(needle));
      if (!match) throw new Error(`connector form is missing the "${needle}" field`);
      return match;
    };
    for (const spec of schema) {
      const key = String(spec["key"] ?? "");
      const label = String(spec["label"] ?? key);
      expect(fieldByLabel(label).querySelector("input")).not.toBeNull();
    }
    const baseField = fieldByLabel("Paperless-ngx URL").querySelector("input");
    expect(baseField?.getAttribute("placeholder")).toBe("https://paperless.example.org");
    expect(baseField?.type).toBe("text");
    const tokenField = fieldByLabel("API token").querySelector("input");
    expect(tokenField?.type).toBe("password");
    const tagsField = fieldByLabel("Only these tags").querySelector("input");
    expect(tagsField?.getAttribute("placeholder")).toBe("12, 34");

    // The Documents source filter offers every connector id next to the
    // ingest sources, so no connector ingest is invisible in the library.
    const filterValues = harness
      .byId("docs-filter")
      .querySelectorAll("option")
      .map((option) => option.value);
    expect(filterValues).toEqual(expect.arrayContaining(liveIds));
    expect(filterValues).toEqual(expect.arrayContaining(["all", "upload", "github", "gitlab", "gitea", "api"]));

    // ---- 3. vendor switching rewrites the least-privilege scope hint live ----
    const panel = harness.byId("view-documents");
    const repoInput = harness.byId("gh-repo-url");
    const forgeSteps = [
      {
        vendor: "github",
        hint: "Contents (Read-only)",
        placeholder: "https://github.com/owner/repo",
      },
      {
        vendor: "gitlab",
        hint: "read_api + read_repository",
        placeholder: "https://gitlab.com/group/subgroup/project",
      },
      {
        vendor: "gitea",
        hint: "Repository: Read",
        placeholder: "https://gitea.example.org/owner/repo",
      },
    ];
    for (const step of forgeSteps) {
      vendor.value = step.vendor;
      harness.emit(vendor, "change");
      await harness.settle(3, 10);
      expect(scopeHint.textContent).toContain(step.hint);
      expect(repoInput.getAttribute("placeholder")).toBe(step.placeholder);
      expect(panel.getAttribute("data-git-vendor")).toBe(step.vendor);
      // The instance URL field never hides on a forge switch.
      expect(baseWrap.hidden).toBe(false);
      expect(baseWrap.hasAttribute("hidden")).toBe(false);
    }

    // Least-privilege tokens: GitLab/Gitea must say read_user/read:user is not needed.
    vendor.value = "gitlab";
    harness.emit(vendor, "change");
    await harness.settle(2, 10);
    expect(scopeHint.textContent).toContain("read_user not needed");
    expect(scopeHint.textContent).toContain("read_api + read_repository");

    vendor.value = "gitea";
    harness.emit(vendor, "change");
    await harness.settle(2, 10);
    expect(scopeHint.textContent).toContain("read:user not needed");
    expect(scopeHint.textContent).toContain("Repository: Read");

    // ---- 4. zero uncaught errors / unhandled rejections from the whole flow ----
    await harness.settle(4, 10);
    const described = harness.errors.map((error) =>
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
    expect(described).toEqual([]);

    // ---- 5. no user-visible "Wave " / "WAVE " leakage in the rendered /ui ----
    expect(harness.html).not.toContain("Wave ");
    expect(harness.html).not.toContain("WAVE ");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 9. Inline job control — Stop never has to mean "reload the page"
// ---------------------------------------------------------------------------

describe("inline job control — Stop in the graph strip and the Documents banner", () => {
  test("both Stop controls ship hidden inside their strips and idle clicks stay honest", async () => {
    harness.byId("tab-documents").click();
    await harness.settle(5, 12);

    const jobStop = harness.byId("global-job-stop");
    expect(harness.byId("global-job-bar").hidden).toBe(true);
    expect(jobStop.localName).toBe("button");
    expect(jobStop.textContent).toBe("Stop");
    expect(jobStop.hidden).toBe(true);
    expect(jobStop.classList.contains("btn--danger")).toBe(true);
    expect(harness.byId("global-job-bar").querySelector("#global-job-stop")).not.toBeNull();
    // The legacy inline stops survive for parity but never show.
    expect(harness.byId("graph-activity").querySelector("#graph-activity-stop")).not.toBeNull();
    expect(harness.byId("docs-coverage-banner").querySelector("#docs-job-stop-btn")).not.toBeNull();
    expect(harness.byId("graph-activity-stop").hidden).toBe(true);
    expect(harness.byId("docs-job-stop-btn").hidden).toBe(true);

    // Idle: clicking Stop must say so instead of firing a phantom abort.
    jobStop.click();
    await harness.settle(3, 10);
    expect(harness.text("toast")).toContain("Nothing to stop");
    expect(jobStop.hidden).toBe(true);

    // Both abort routes exist on the live daemon and are idempotent when idle.
    for (const route of ["/v1/enrich/abort", "/v1/reembed/abort"]) {
      const response = await globalThis.fetch(`${harness.baseUrl}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeId: DEFAULT_PRIVATE_SCOPE_ID }),
      });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as JsonRecord;
      expect(payload["success"]).toBe(true);
      expect(payload["aborted"]).toBe(false);
    }

    // Tier D is one pipeline: no profile name is sent any more.
    expect(harness.script).not.toContain("profile: 'fast'");
    expect(harness.script).not.toContain("(fast profile)");
    expect(harness.script).toContain("retireAutoScaffolding: true");
    expect(harness.script).toContain("/v1/enrich/abort");
    expect(harness.script).toContain("/v1/reembed/abort");

    expect(harness.errors).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 10. No uncaught exception may have leaked from any flow
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 10b. Decluttered chrome + the single docked job bar
// ---------------------------------------------------------------------------

describe("decluttered chrome and the one global job bar", () => {
  test("scope and status live in Advanced; the dock is invisible while idle", async () => {
    harness.byId("tab-graph").click();
    await harness.settle(4, 12);

    // The top bar carries no scope picker and no status pill.
    expect(harness.byId("scope-input").closest(".topbar")).toBeNull();
    expect(harness.byId("status-pill").closest(".topbar")).toBeNull();
    expect(harness.byId("scope-input").closest("#view-advanced")).not.toBeNull();
    expect(harness.byId("status-pill").closest("#view-advanced")).not.toBeNull();
    // Advanced is one of the four nav tabs.
    expect(harness.byId("tab-advanced").closest(".nav")).not.toBeNull();

    // Idle: zero job noise, zero connected/"green" strip.
    expect(harness.byId("global-job-bar").hidden).toBe(true);
    expect(harness.byId("global-job-details").hidden).toBe(true);
    expect(harness.byId("offline-banner").hidden).toBe(true);
    expect(harness.byId("graph-activity").hidden).toBe(true);
    // The status pill still tracks the live daemon, it is just out of the way.
    expect(harness.byId("status-pill").getAttribute("data-state")).toBe("online");

    // Details stays folded by default and unfolds on demand — never in the header.
    const toggle = harness.byId("global-job-details-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Details");
    toggle.click();
    await harness.settle(2, 8);
    expect(harness.byId("global-job-details").hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Hide");
    expect(harness.byId("global-job-detail-chunks").textContent.length).toBeGreaterThan(0);
    toggle.click();
    await harness.settle(2, 8);
    expect(harness.byId("global-job-details").hidden).toBe(true);

    // The dock is part of the document, not of one view: it survives tab changes.
    harness.byId("tab-documents").click();
    await harness.settle(4, 12);
    expect(harness.byId("global-job-bar").closest(".topbar-dock")).not.toBeNull();
    expect(harness.byId("offline-banner").closest(".topbar-dock")).not.toBeNull();

    // Documents: the primary CTA uploads, the secondary CTA connects.
    harness.byId("docs-connect-btn").click();
    await harness.settle(2, 8);
    expect(harness.byId("docs-sources-panel").hidden).toBe(false);
    expect(harness.byId("docs-pane-git").hidden).toBe(false);
    expect(harness.byId("docs-pane-upload").hidden).toBe(true);
    harness.byId("docs-add-source-btn").click();
    await harness.settle(2, 8);
    expect(harness.byId("docs-sources-panel").hidden).toBe(false);
    expect(harness.byId("docs-pane-upload").hidden).toBe(false);
    expect(harness.byId("docs-pane-git").hidden).toBe(true);
    harness.byId("docs-sources-close").click();
    await harness.settle(2, 8);

    expect(harness.errors).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 11. Wave 33D governance surfaces: conflicts, timeline, certificates,
//     webhooks, prune and the read-only capability gate — live daemon
// ---------------------------------------------------------------------------

/** Switch the header scope exactly like an operator would. */
function selectScope(id: string): void {
  const select = harness.byId("scope-input");
  select.value = id;
  harness.emit(select, "change");
}

function buttonsIn(id: string): ShimNode[] {
  return harness.byId(id).querySelectorAll("button");
}

function buttonWithLabel(id: string, label: string): ShimNode | undefined {
  return buttonsIn(id).find((node) => (node.textContent ?? "").trim() === label);
}

describe("governance surfaces — live daemon DOM E2E", () => {
  test("conflicts render side-by-side verified quotes and resolve with a signed receipt", async () => {
    selectScope(CONFLICT_SCOPE);
    await harness.settle(10, 15);
    harness.byId("tab-advanced").click();
    await harness.settle(5, 12);
    harness.byId("subtab-curator").click();
    await harness.settle(12, 20);

    const list = harness.byId("conflicts-list");
    const rendered = list.textContent;
    expect(rendered).toContain("seed:orion:location");
    expect(rendered).toContain("The ORION-88 payload is stored in Zurich.");
    expect(rendered).toContain("The ORION-88 payload is stored in Oslo.");
    expect(rendered).toContain("the ORION-88 payload is stored in Zurich.");
    expect(rendered).toContain("ASSERTED BY");
    expect(rendered).toContain("CONTESTED");
    expect(rendered).not.toContain("CONFLICTS UNAVAILABLE");

    // The live endpoint agrees with what the panel rendered.
    const live = (await (
      await globalThis.fetch(`${harness.baseUrl}/v1/conflicts?scope=${encodeURIComponent(CONFLICT_SCOPE)}`)
    ).json()) as JsonRecord;
    const groups = live["conflicts"] as JsonRecord[];
    expect(groups.length).toBe(1);
    expect((groups[0]?.["candidates"] as JsonRecord[]).length).toBe(2);

    // Accept one side: a short reason is required because it is signed.
    const accept = buttonWithLabel("conflicts-list", "ACCEPT THIS SIDE");
    if (!accept) throw new Error("the conflicts panel rendered no Accept winner control");
    expect(accept.hidden).toBe(false);
    accept.click();
    harness.byId("confirm-reason").value = "live e2e curator reason";
    harness.byId("confirm-ok").click();
    await harness.settle(12, 20);

    const withReceipt = harness.byId("conflicts-list").textContent;
    expect(withReceipt).toContain("STANDING CHANGE");
    expect(withReceipt).toContain("WINNER → ACCEPTED");
    expect(withReceipt).toContain("RETRACTED");
    expect(withReceipt).toContain("SIGNED INTO THE HASH-CHAINED AUDIT LOG");
    expect(harness.text("toast")).toContain("CONFLICT RESOLVED");

    // The daemon now reads an empty conflict set for that claim key.
    const after = (await (
      await globalThis.fetch(`${harness.baseUrl}/v1/conflicts?scope=${encodeURIComponent(CONFLICT_SCOPE)}`)
    ).json()) as JsonRecord;
    expect((after["conflicts"] as JsonRecord[]).length).toBe(0);

    selectScope(DEFAULT_PRIVATE_SCOPE_ID);
    await harness.settle(10, 15);
    expect(harness.errors).toEqual([]);
  }, 40_000);

  test("the graph inspector Timeline tab renders the live bi-temporal strip", async () => {
    selectScope(DEFAULT_PRIVATE_SCOPE_ID);
    harness.byId("tab-graph").click();
    await harness.settle(10, 15);

    const search = harness.byId("graph-search");
    search.value = governanceEntityName || "Helios";
    harness.emit(search, "input");
    await harness.settle(16, 30);
    // Enter focuses the first live search match, which selects the node.
    harness.emit(search, "keydown", { key: "Enter" });
    await harness.settle(10, 20);

    expect(harness.byId("graph-inspector").getAttribute("data-open")).toBe("true");
    expect(harness.byId("graph-inspector-tab-overview").hidden).toBe(false);
    harness.byId("graph-inspector-tab-timeline").click();
    await harness.settle(12, 20);

    const timeline = harness.byId("graph-inspector-timeline-body");
    expect(timeline.hidden).toBe(false);
    expect(harness.byId("graph-inspector-body").hidden).toBe(true);
    expect(timeline.textContent).toContain("BI-TEMPORAL TIMELINE");
    const bars = timeline.querySelectorAll(".timeline-bar");
    const markers = timeline.querySelectorAll(".timeline-marker");
    const events = timeline.querySelectorAll(".timeline-event");
    expect(bars.length).toBeGreaterThan(0);
    expect(markers.length).toBeGreaterThan(0);
    expect(events.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.style.left).toMatch(/%$/u);
      expect(bar.style.width).toMatch(/%$/u);
    }
    for (const marker of markers) expect(marker.style.left).toMatch(/%$/u);
    expect(timeline.textContent).toContain("VALID");

    // Clicking an event opens the existing provenance/detail panel.
    const first = events[0] as ShimNode;
    first.click();
    await harness.settle(8, 15);
    expect(harness.byId("graph-inspector-body").hidden).toBe(false);
    expect(harness.byId("provenance-body").textContent.length).toBeGreaterThan(20);

    harness.byId("graph-inspector-tab-overview").click();
    await harness.settle(4, 12);
    expect(harness.byId("graph-inspector-body").hidden).toBe(false);
    expect(harness.byId("graph-inspector-timeline-body").hidden).toBe(true);
    expect(harness.errors).toEqual([]);
  }, 40_000);

  test("deletion certificates download as signed JSON and verify offline (tamper fails)", async () => {
    harness.byId("tab-advanced").click();
    await harness.settle(5, 12);
    harness.byId("subtab-audit").click();
    await harness.settle(8, 15);

    harness.byId("cert-tombstone-id").value = governanceCertTombstoneId;
    harness.byId("cert-download-btn").click();
    await harness.settle(10, 20);

    const download = harness.byId("cert-download-result").textContent;
    expect(download).toContain("SIGNED CERTIFICATE");
    expect(download).toContain(governanceCertTombstoneId);
    expect(download).toContain(CERT_SCOPE);
    expect(download).toContain("CRYPTO SHREDDED");
    // A certificate carries no deleted plaintext ever.
    expect(download).not.toContain("Helsinki");

    const certificate = (await (
      await globalThis.fetch(
        `${harness.baseUrl}/v1/audit/deletion-certificate/${encodeURIComponent(governanceCertTombstoneId)}`,
      )
    ).json()) as JsonRecord;

    // Prefill the verifier from the download card and verify it offline.
    const verifyThis = buttonWithLabel("cert-download-result", "VERIFY THIS CERTIFICATE");
    if (!verifyThis) throw new Error("the certificate card rendered no verify shortcut");
    verifyThis.click();
    await harness.settle(10, 20);
    const verified = harness.byId("cert-verify-result").textContent;
    expect(verified).toContain("PASS");
    expect(verified).toContain("VALID");
    expect(verified).toContain("TOMBSTONE ID");
    expect(verified).toContain("SCOPE");
    expect(verified).toContain("KEY HANDLE");

    // A tampered certificate fails cleanly with the issues listed.
    const tampered = { ...(certificate["certificate"] as JsonRecord), valueHash: "f".repeat(64) };
    harness.byId("cert-verify-input").value = JSON.stringify(tampered);
    harness.byId("cert-verify-btn").click();
    await harness.settle(10, 20);
    const failed = harness.byId("cert-verify-result").textContent;
    expect(failed).toContain("FAIL");
    expect(failed).not.toContain("PASS");
    // Not valid JSON never reaches the daemon.
    harness.byId("cert-verify-input").value = "{not json";
    harness.byId("cert-verify-btn").click();
    await harness.settle(4, 12);
    expect(harness.byId("cert-verify-result").textContent).toContain("NOT VALID JSON");
    expect(harness.errors).toEqual([]);
  }, 40_000);

  test("webhooks create with a one-time secret reveal, ping, and delete", async () => {
    harness.byId("webhooks-refresh").click();
    await harness.settle(8, 15);
    expect(harness.byId("webhooks-list").textContent).toContain("NO WATCH WEBHOOKS");

    const secret = "whsec_live_e2e_secret_value";
    harness.byId("webhook-url").value = "http://127.0.0.1:9/hook";
    harness.byId("webhook-name").value = "ops-e2e";
    harness.byId("webhook-secret").value = secret;
    harness.byId("webhook-create-btn").click();
    await harness.settle(12, 20);

    const reveal = harness.byId("webhook-secret-reveal");
    expect(reveal.hidden).toBe(false);
    expect(harness.byId("webhook-secret-reveal-value").textContent).toBe(secret);
    const listed = harness.byId("webhooks-list").textContent;
    expect(listed).toContain("http://127.0.0.1:9/hook");
    expect(listed).toContain("SET · MASKED");
    expect(listed).toContain("WATCH.DELTA");
    expect(listed).not.toContain(secret);

    // A test ping reports the delivery outcome inline.
    const ping = buttonWithLabel("webhooks-list", "TEST PING");
    if (!ping) throw new Error("the webhook list rendered no test ping control");
    ping.click();
    await harness.settle(14, 20);
    const outcome = harness.byId("webhooks-list").textContent;
    expect(outcome).toContain("DELIVERED");
    expect(outcome).toContain("HTTP 202");
    expect(webhookDeliveries).toContain("http://127.0.0.1:9/hook");

    // The reveal banner is dismissible and the secret never returns.
    harness.byId("webhook-secret-dismiss").click();
    expect(reveal.hidden).toBe(true);

    const remove = buttonWithLabel("webhooks-list", "DELETE");
    if (!remove) throw new Error("the webhook list rendered no delete control");
    remove.click();
    await harness.settle(4, 12);
    expect(harness.byId("confirm-title").textContent).toContain("Delete webhook");
    harness.byId("confirm-ok").click();
    await harness.settle(12, 20);
    expect(harness.byId("webhooks-list").textContent).toContain("NO WATCH WEBHOOKS");
    expect(harness.errors).toEqual([]);
  }, 40_000);

  test("TTL prune previews first, warns, then executes the destructive sweep", async () => {
    selectScope(PRUNE_SCOPE);
    await harness.settle(10, 15);
    harness.byId("tab-advanced").click();
    await harness.settle(5, 12);
    harness.byId("subtab-audit").click();
    await harness.settle(6, 12);

    const execute = harness.byId("prune-execute-btn");
    expect(execute.hidden).toBe(true);
    expect(execute.disabled).toBe(true);

    harness.byId("prune-dry-run-btn").click();
    await harness.settle(12, 20);
    const preview = harness.byId("prune-preview").textContent;
    expect(preview).toContain("DRY RUN PREVIEW");
    expect(preview).toContain("WOULD RETRACT 2");
    expect(preview).toContain("DRY RUN · NOTHING CHANGED");
    expect(preview).toContain("file:///seed/stale-snapshot-0.txt".includes("stale") ? "EVIDENCE IDS" : "EVIDENCE IDS");
    const warning = harness.byId("prune-warning");
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain("DESTRUCTIVE");
    // Only after the reviewed dry run does the destructive control appear.
    expect(execute.hidden).toBe(false);
    expect(execute.disabled).toBe(false);

    // The dry run really mutated nothing.
    const before = (await (
      await globalThis.fetch(`${harness.baseUrl}/v1/graph/core?scope=${encodeURIComponent(PRUNE_SCOPE)}&limit=10`)
    ).json()) as JsonRecord;
    expect((before["stats"] as JsonRecord)["evidence"]).toBe(2);

    execute.click();
    await harness.settle(10, 20);
    expect(harness.byId("confirm-title").textContent).toContain("Run the prune sweep");
    harness.byId("confirm-reason").value = "retention deadline e2e";
    harness.byId("confirm-ok").click();
    await harness.settle(14, 25);

    const executed = harness.byId("prune-preview").textContent;
    expect(executed).toContain("PRUNE EXECUTED");
    expect(executed).toContain("RETRACTED 2");
    expect(execute.hidden).toBe(true);

    const after = (await (
      await globalThis.fetch(`${harness.baseUrl}/v1/graph/core?scope=${encodeURIComponent(PRUNE_SCOPE)}&limit=10`)
    ).json()) as JsonRecord;
    expect((after["stats"] as JsonRecord)["evidence"]).toBe(0);

    selectScope(DEFAULT_PRIVATE_SCOPE_ID);
    await harness.settle(10, 15);
    expect(harness.errors).toEqual([]);
  }, 40_000);

  test("a read-only key hides every mutating control and a 403 stays inline", async () => {
    // A real cortex_ro_ key minted by the live daemon.
    const readKeyResponse = await globalThis.fetch(`${harness.baseUrl}/v1/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "e2e-readonly", role: "read", scopes: ["*"] }),
    });
    expect(readKeyResponse.status).toBe(201);
    const readKeyPayload = (await readKeyResponse.json()) as JsonRecord;
    const readKey = String(readKeyPayload["key"] ?? "");
    expect(readKey.startsWith("cortex_ro_")).toBe(true);

    const keyInput = harness.byId("api-key-input");
    keyInput.value = readKey;
    harness.emit(keyInput, "input");
    await harness.settle(4, 12);

    harness.byId("tab-advanced").click();
    await harness.settle(4, 12);
    harness.byId("subtab-curator").click();
    await harness.settle(10, 15);
    expect(harness.byId("write-capability-note").hidden).toBe(false);
    expect(harness.byId("write-capability-note").textContent).toContain("Read-only API key");
    expect(harness.byId("webhook-create-btn").hidden).toBe(true);
    expect(harness.byId("webhook-create-btn").disabled).toBe(true);
    expect(harness.byId("prune-execute-btn").hidden).toBe(true);
    const acceptButtons = buttonsIn("conflicts-list").filter(
      (node) => (node.textContent ?? "").trim() === "ACCEPT THIS SIDE",
    );
    for (const node of acceptButtons) {
      expect(node.hidden).toBe(true);
      expect(node.disabled).toBe(true);
    }

    // Documents: the library is readable, but nothing in it mutates.
    harness.byId("tab-documents").click();
    await harness.settle(10, 15);
    expect(harness.byId("docs-close-gaps-btn").hidden).toBe(true);
    expect(harness.byId("docs-reembed-btn").hidden).toBe(true);
    const docMutations = buttonsIn("docs-table-host").filter((node) =>
      ["Delete", "Enrich"].includes((node.textContent ?? "").trim()),
    );
    for (const node of docMutations) {
      expect(node.hidden).toBe(true);
      expect(node.disabled).toBe(true);
    }
    // The CTA that opens the upload/connect panel is navigation, not a write.
    expect(harness.byId("docs-add-source-btn").hidden).toBe(false);

    // API keys: creating, disabling and revoking are writes. The daemon even
    // requires admin to list keys, so a read-only key reads an honest panel.
    harness.byId("tab-keys").click();
    await harness.settle(10, 15);
    expect(harness.byId("key-create-btn").hidden).toBe(true);
    expect(harness.byId("key-create-btn").disabled).toBe(true);
    const keyMutations = buttonsIn("keys-list").filter((node) =>
      ["Disable", "Enable", "Revoke"].includes((node.textContent ?? "").trim()),
    );
    for (const node of keyMutations) {
      expect(node.hidden).toBe(true);
      expect(node.disabled).toBe(true);
    }
    if (keyMutations.length === 0) {
      // Honest degradation: the list says *why* it is empty, never a fake zero.
      expect(harness.text("keys-list")).toContain("KEYS UNAVAILABLE");
    }
    harness.byId("tab-advanced").click();
    await harness.settle(6, 12);
    // Sync import requires admin: a read-only key never sees it.
    expect(harness.byId("sync-import").hidden).toBe(true);
    expect(harness.byId("sync-import").disabled).toBe(true);

    // A write key scoped elsewhere: the control is visible, the daemon answers
    // 403, and the panel renders it inline without clearing the key.
    const scopedResponse = await globalThis.fetch(`${harness.baseUrl}/v1/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "e2e-scoped-write", role: "write", scopes: ["scope:elsewhere-e2e"] }),
    });
    expect(scopedResponse.status).toBe(201);
    const scopedKey = String(((await scopedResponse.json()) as JsonRecord)["key"] ?? "");
    expect(scopedKey.startsWith("cortex_rw_")).toBe(true);
    keyInput.value = scopedKey;
    harness.emit(keyInput, "input");
    await harness.settle(4, 12);
    expect(harness.byId("write-capability-note").hidden).toBe(true);

    selectScope(DEFAULT_PRIVATE_SCOPE_ID);
    await harness.settle(6, 12);
    harness.byId("subtab-curator").click();
    await harness.settle(6, 12);
    harness.byId("conflicts-refresh").click();
    await harness.settle(12, 20);
    const forbidden = harness.byId("conflicts-list").textContent;
    expect(forbidden).toContain("CONFLICTS UNAVAILABLE");
    expect(forbidden).toContain("403");
    expect(forbidden).toContain("Your key is still set");
    expect(forbidden).toContain("Raw detail");
    expect(forbidden).not.toContain("NO OPEN CONTRADICTIONS");
    // The key survives the refusal: a 403 is not a logout.
    expect(harness.byId("api-key-input").value).toBe(scopedKey);

    keyInput.value = "";
    harness.emit(keyInput, "input");
    await harness.settle(6, 15);
    expect(harness.byId("write-capability-note").hidden).toBe(true);
    expect(harness.byId("webhook-create-btn").hidden).toBe(false);
    expect(harness.errors).toEqual([]);
  }, 40_000);
});

describe("runtime hygiene", () => {
  test("every executed client flow left zero uncaught exceptions and rejections", async () => {
    await harness.settle(4, 10);
    const described = harness.errors.map((error) =>
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
    expect(described).toEqual([]);
  }, 20_000);
});
