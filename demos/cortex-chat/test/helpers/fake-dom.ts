/**
 * Minimal, dependency-free DOM stand-in for the Cortex Chat client tests.
 *
 * The client ships as a string (`CLIENT_JS`) so it can be inlined under a CSP
 * nonce with zero bundler. These tests evaluate that exact string against this
 * harness and drive the real click handlers — no jsdom, no network.
 */

import { CLIENT_JS } from "../../src/ui/client.ts";

export class FakeNode {
  tagName: string;
  className = "";
  id = "";
  hidden = false;
  disabled = false;
  value = "";
  type = "";
  title = "";
  href = "";
  download = "";
  scrollTop = 0;
  scrollHeight = 0;
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners: Record<string, Array<(event: any) => void>> = {};
  scrollCalls: unknown[] = [];
  html = "";
  private text = "";

  constructor(tag: string) {
    this.tagName = tag;
  }

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.text = String(value ?? "");
    this.children = [];
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = String(value ?? "");
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
    if (name === "id") this.id = String(value);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? (this.attributes[name] as string)
      : null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeNode, reference: FakeNode | null): FakeNode {
    child.parent = this;
    const at = reference ? this.children.indexOf(reference) : -1;
    if (at >= 0) this.children.splice(at, 0, child);
    else this.children.unshift(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    this.children = this.children.filter((entry) => entry !== child);
    child.parent = null;
    return child;
  }

  remove(): void {
    if (this.parent) this.parent.removeChild(this);
  }

  replaceWith(next: FakeNode): void {
    if (!this.parent) return;
    const at = this.parent.children.indexOf(this);
    next.parent = this.parent;
    if (at >= 0) this.parent.children.splice(at, 1, next);
    else this.parent.children.push(next);
    this.parent = null;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(): void {
    /* no-op */
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners[type] ?? []) listener({ target: this, ...event });
  }

  click(): void {
    this.dispatch("click", {});
  }

  focus(): void {
    /* no-op */
  }

  select(): void {
    /* no-op */
  }

  scrollIntoView(options?: unknown): void {
    this.scrollCalls.push(options ?? null);
  }

  closest(selector: string): FakeNode | null {
    let node: FakeNode | null = this;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parent;
    }
    return null;
  }

  querySelector(selector: string): FakeNode | null {
    return findFirst(this.children, selector);
  }

  querySelectorAll(selector: string): FakeNode[] {
    return find(this.children, selector);
  }

  contains(node: FakeNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
}

function matches(node: FakeNode, selector: string): boolean {
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  if (selector.startsWith(".")) {
    return node.className.split(/\s+/u).filter(Boolean).includes(selector.slice(1));
  }
  const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(selector);
  if (attribute) {
    const name = attribute[1] as string;
    const value = node.attributes[name] ?? (name === "id" ? node.id : undefined);
    if (value === undefined) return false;
    return attribute[2] === undefined || String(value) === attribute[2];
  }
  return node.tagName === selector;
}

export function find(nodes: readonly FakeNode[], selector: string): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    if (matches(node, selector)) found.push(node);
    node.children.forEach(visit);
  };
  nodes.forEach(visit);
  return found;
}

function findFirst(nodes: readonly FakeNode[], selector: string): FakeNode | null {
  return find(nodes, selector)[0] ?? null;
}

/** All descendants of `root` matching a predicate (depth-first, document order). */
export function collect(
  root: FakeNode,
  predicate: (node: FakeNode) => boolean,
): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    if (predicate(node)) found.push(node);
    node.children.forEach(visit);
  };
  root.children.forEach(visit);
  return found;
}

export const byClass = (className: string) => (node: FakeNode): boolean =>
  node.className.split(/\s+/u).filter(Boolean).includes(className);

export interface FakeDom {
  window: any;
  document: any;
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  fetchCalls: string[];
  setFetch(handler: (url: string) => unknown): void;
  clickHandlers: Array<(event: any) => void>;
  hooks: any;
  nodeById(id: string): FakeNode;
}

export function createFakeDom(): FakeDom {
  const registry: FakeNode[] = [];
  const byId = new Map<string, FakeNode>();
  const clickHandlers: Array<(event: any) => void> = [];
  const fetchCalls: string[] = [];
  let fetchHandler: (url: string) => unknown = () => ({});

  const body = new FakeNode("body");
  const documentElement = new FakeNode("html");

  const document: any = {
    body,
    documentElement,
    getElementById(id: string): FakeNode {
      for (const node of registry) {
        if (node.id === id) return node;
      }
      let node = byId.get(id);
      if (!node) {
        node = new FakeNode("div");
        node.id = id;
        byId.set(id, node);
        registry.push(node);
      }
      return node;
    },
    createElement(tag: string): FakeNode {
      const node = new FakeNode(tag);
      registry.push(node);
      return node;
    },
    createTextNode(text: string): FakeNode {
      const node = new FakeNode("#text");
      node.textContent = text;
      return node;
    },
    querySelector(selector: string): FakeNode {
      return find(registry, selector)[0] ?? new FakeNode("div");
    },
    querySelectorAll(selector: string): FakeNode[] {
      return find(registry, selector);
    },
    addEventListener(type: string, listener: (event: any) => void): void {
      if (type === "click") clickHandlers.push(listener);
    },
    removeEventListener(): void {
      /* no-op */
    },
    execCommand(): boolean {
      return true;
    },
  };

  const window: any = {
    location: { href: "http://localhost:3030/" },
    history: { replaceState: () => undefined },
    open: () => undefined,
    __CORTEX_CHAT_HOOKS__: true,
  };

  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? (store.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };

  const navigator = { clipboard: { writeText: async () => undefined } };

  const fetchStub = async (input: unknown): Promise<any> => {
    const url = typeof input === "string" ? input : String((input as any)?.url ?? input);
    fetchCalls.push(url);
    const payload = fetchHandler(url);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payload,
      text: async () => JSON.stringify(payload ?? {}),
    };
  };

  const requestAnimationFrame = (callback: (time: number) => void): number => {
    callback(0);
    return 1;
  };

  const runner = new Function(
    "window",
    "document",
    "localStorage",
    "fetch",
    "navigator",
    "performance",
    "requestAnimationFrame",
    CLIENT_JS,
  );
  runner(window, document, localStorage, fetchStub, navigator, performance, requestAnimationFrame);

  if (!window.CortexChatTest) {
    throw new Error("client did not expose its test hooks");
  }

  return {
    window,
    document,
    localStorage,
    fetchCalls,
    setFetch(handler: (url: string) => unknown) {
      fetchHandler = handler;
    },
    clickHandlers,
    hooks: window.CortexChatTest,
    nodeById(id: string) {
      return document.getElementById(id);
    },
  };
}
