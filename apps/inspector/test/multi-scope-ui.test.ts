/**
 * Multi-scope Inspector `/ui` — static contract plus a DOM harness that runs
 * the shipped inline client against a mocked daemon fetch.
 *
 * The harness deliberately mirrors the zero-dependency DOM shim used by
 * `runtime-dom-e2e.test.ts`: only the DOM surface the client actually touches
 * is implemented, so an accidental new browser API fails loudly.
 */

import { describe, expect, test } from "bun:test";

import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_AUDIT } from "../src/client/audit.ts";
import { CLIENT_CORE } from "../src/client/core.ts";
import { CLIENT_CURATOR } from "../src/client/curator.ts";
import { CLIENT_DOCUMENTS } from "../src/client/documents.ts";
import { CLIENT_GOVERNANCE } from "../src/client/governance.ts";
import { CLIENT_GRAPH } from "../src/client/graph.ts";
import { CLIENT_PROVENANCE } from "../src/client/provenance.ts";
import { CLIENT_RECALL } from "../src/client/recall.ts";
import { inspectorContentSecurityPolicy, renderInspectorHtml } from "../src/index.ts";

// ---------------------------------------------------------------------------
// A tiny DOM shim
// ---------------------------------------------------------------------------

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  type: string;
  target: FakeNode | null;
  defaultPrevented: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

class FakeClassList {
  private readonly names = new Set<string>();

  constructor(private readonly node: FakeNode, initial = "") {
    for (const name of initial.split(/\s+/u)) {
      if (name) this.names.add(name);
    }
  }

  private sync(): void {
    this.node.className = [...this.names].join(" ");
  }

  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
    this.sync();
  }

  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
    this.sync();
  }

  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.names.has(name) : force;
    if (next) this.names.add(name);
    else this.names.delete(name);
    this.sync();
    return next;
  }

  contains(name: string): boolean {
    return this.names.has(name);
  }
}

function matchesSelector(node: FakeNode, selector: string): boolean {
  const value = selector.trim();
  if (!value) return false;
  if (value.startsWith(".")) {
    const name = value.slice(1);
    return node.className.split(/\s+/u).includes(name) || node.classList.contains(name);
  }
  return node.tagName.toLowerCase() === value.toLowerCase();
}

function collectMatches(node: FakeNode, selector: string, out: FakeNode[]): void {
  for (const child of node.children) {
    if (matchesSelector(child, selector)) out.push(child);
    collectMatches(child, selector, out);
  }
}

class FakeNode {
  readonly tagName: string;
  id = "";
  className = "";
  textContent = "";
  value = "";
  hidden = false;
  checked = false;
  disabled = false;
  title = "";
  placeholder = "";
  type = "";
  style: Record<string, string> = {};
  readonly attrs: Record<string, string> = {};
  readonly children: FakeNode[] = [];
  readonly classList: FakeClassList;
  private readonly listeners = new Map<string, Listener[]>();
  returnValue = "";

  constructor(tag: string, seed: Partial<FakeNode> = {}) {
    this.tagName = tag;
    this.classList = new FakeClassList(this);
    Object.assign(this, seed);
    if (seed.className) {
      for (const name of seed.className.split(/\s+/u)) {
        if (name) this.classList.add(name);
      }
    }
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  }

  append(node: FakeNode | string): void {
    if (typeof node === "string") this.textContent += node;
    else this.appendChild(node);
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value);
    if (name === "value") this.value = String(value);
    if (name === "hidden") this.hidden = true;
    if (name === "class") this.className = String(value);
  }

  getAttribute(name: string): string | null {
    if (name === "value" && this.value) return this.value;
    return this.attrs[name] ?? null;
  }

  removeAttribute(name: string): void {
    delete this.attrs[name];
    if (name === "hidden") this.hidden = false;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = (this.listeners.get(type) ?? []).filter((entry) => entry !== listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: FakeEvent): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }

  click(): void {
    let defaultPrevented = false;
    this.dispatchEvent({
      type: "click",
      target: this,
      defaultPrevented,
      preventDefault: () => {
        defaultPrevented = true;
      },
      stopPropagation: () => undefined,
    });
  }

  showModal(): void {
    this.attrs["open"] = "open";
  }

  close(): void {
    delete this.attrs["open"];
  }

  focus(): void {
    /* no-op */
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    collectMatches(this, selector, out);
    return out;
  }
}

class FakeDocument {
  readonly nodes = new Map<string, FakeNode>();
  readonly body = new FakeNode("body");
  readonly documentElement = new FakeNode("html");
  activeElement: FakeNode | null = null;

  add(id: string, seed: Partial<FakeNode> = {}): FakeNode {
    const node = new FakeNode("div", seed);
    node.id = id;
    this.nodes.set(id, node);
    return node;
  }

  getElementById(id: string): FakeNode | null {
    return this.nodes.get(id) ?? null;
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(tag);
  }

  addEventListener(): void {
    /* no-op */
  }

  querySelector(selector: string): FakeNode | null {
    for (const node of this.nodes.values()) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  }

  querySelectorAll(): FakeNode[] {
    return [];
  }
}

function textOf(node: FakeNode | null | undefined): string {
  if (!node) return "";
  return [node.textContent, ...node.children.map((child) => textOf(child))].join(" ");
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

type MockResponse = Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

function jsonResponse(data: unknown): MockResponse {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(data),
  });
}

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  } as Storage;
}

function windowShim(document: FakeDocument): Record<string, unknown> {
  return {
    document,
    location: {
      origin: "http://localhost",
      href: "http://localhost/ui",
      protocol: "http:",
      host: "localhost",
      hostname: "localhost",
      port: "",
      pathname: "/ui",
      search: "",
      hash: "",
      toString: () => "http://localhost/ui",
    },
    sessionStorage: makeStorage(),
    localStorage: makeStorage(),
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    confirm: () => true,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
}

/**
 * Evaluate the shipped client modules inside one IIFE, exactly like the
 * rendered document does, and expose the requested symbols.
 */
function evalClient<T>(
  document: FakeDocument,
  fetchImpl: typeof fetch,
  modules: string[],
  names: string[],
): T {
  const picks = names.map((name) => `${name}: ${name}`).join(", ");
  const body = `return ${CLIENT_CORE.trim()}\n${modules.join("\n")}\nreturn { ${picks} };\n})();`;
  const factory = new Function("window", "document", "fetch", "URL", body);
  return factory(windowShim(document), document, fetchImpl, URL) as T;
}

function makeFetch(handler: (url: string, init?: { method?: string; body?: string }) => MockResponse) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

// ---------------------------------------------------------------------------
// 1. Static document contract
// ---------------------------------------------------------------------------

describe("multi-scope /ui surface", () => {
  test("always offers All scopes and the multi-scope controls", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ms-ui" });
    expect(html).toContain('<option value="*"');
    expect(html).toContain(">All scopes</option>");
    expect(html).toContain('id="scope-indicator"');
    expect(html).toContain('id="recall-scope-chips"');
    expect(html).toContain('id="write-scope-input"');
    expect(html).toContain('id="upload-target-scope"');
    expect(html).toContain('id="git-target-scope"');
    expect(html).toContain('id="gh-create-scope"');
    expect(html).toContain('id="gh-create-scope-btn"');
    expect(html).toContain("Auto-create scope on connect");
    expect(html).toContain("Create scope now");
  });

  test("marks the pinned default scope selected in the active-scope select", () => {
    const pinned = renderInspectorHtml({ nonce: "nonce-ms-pinned-selected", defaultScope: "scope:private" });
    expect(pinned).toContain('<option value="scope:private" selected>scope:private</option>');
    expect(pinned).toContain('<option value="*">All scopes</option>');
    expect(pinned).not.toContain('<option value="*" selected>');

    const all = renderInspectorHtml({ nonce: "nonce-ms-all-selected" });
    expect(all).toContain('<option value="*" selected>All scopes</option>');
  });

  test("stays calm, monochrome and free of internal wave jargon", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ms-calm" });
    expect(html).not.toContain("Wave ");
    expect(html).not.toContain("WAVE ");
    expect(INSPECTOR_CLIENT_JS).not.toContain("Wave ");
    expect(INSPECTOR_CLIENT_JS).not.toContain("WAVE ");
  });

  test("ships a strict nonce-guarded CSP", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ms-csp" });
    expect(html).toContain('<script nonce="nonce-ms-csp">');
    const csp = inspectorContentSecurityPolicy({ nonce: "nonce-ms-csp" });
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'nonce-nonce-ms-csp'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test("defaults the active scope to All scopes unless an embedder pins one", () => {
    const readDefault = (html: string): unknown => {
      const match = /<script type="application\/json" id="cortex-inspector-config">([\s\S]*?)<\/script>/u.exec(html);
      if (!match) throw new Error("the inspector config island is missing");
      return (JSON.parse(match[1] ?? "{}") as { defaultScope?: unknown }).defaultScope;
    };
    expect(readDefault(renderInspectorHtml({ nonce: "nonce-ms-default" }))).toBe("*");
    expect(
      readDefault(renderInspectorHtml({ nonce: "nonce-ms-pinned", defaultScope: "scope:private" })),
    ).toBe("scope:private");
  });
});

// ---------------------------------------------------------------------------
// 2. Recall Playground scope chips
// ---------------------------------------------------------------------------

describe("recall playground multi-scope payloads", () => {
  test("All scopes → scope '*', one chip → scope, two chips → scopeIds", () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("recall-query", { value: "ORION-88" });
    dom.add("recall-k", { value: "8" });
    dom.add("recall-max-tokens", { value: "2000" });
    dom.add("asof-date", { value: "" });
    dom.add("recall-as-of", { value: "" });
    dom.add("recall-scope-chips");
    const { fetchImpl } = makeFetch(() => jsonResponse({}));

    const api = evalClient<{
      state: { scopes: Array<{ id: string }> };
      renderRecallScopeChips: () => void;
      recallPayload: () => Record<string, unknown>;
    }>(dom, fetchImpl, [CLIENT_RECALL], ["state", "renderRecallScopeChips", "recallPayload"]);

    api.state.scopes = [{ id: "scope:repo-a" }, { id: "scope:repo-b" }, { id: "scope:private" }];
    api.renderRecallScopeChips();

    // All scopes is the default when the top bar is the wildcard.
    expect(api.recallPayload()).toMatchObject({ scope: "*", query: "ORION-88" });

    const chips = (): FakeNode => dom.getElementById("recall-scope-chips") as FakeNode;
    const chip = (scope: string): FakeNode | undefined =>
      chips().children.find((node) => node.getAttribute("data-scope") === scope);

    chip("scope:repo-a")?.click();
    expect(api.recallPayload()).toMatchObject({ scope: "scope:repo-a" });

    chip("scope:repo-b")?.click();
    const multi = api.recallPayload();
    expect(multi["scope"]).toBeUndefined();
    expect(multi["scopeIds"]).toEqual(["scope:repo-a", "scope:repo-b"]);

    chip("*")?.click();
    expect(api.recallPayload()).toMatchObject({ scope: "*" });
  });

  test("renders scope facets and per-item scope badges", () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("recall-query", { value: "q" });
    dom.add("recall-k", { value: "8" });
    dom.add("recall-max-tokens", { value: "2000" });
    dom.add("asof-date", { value: "" });
    dom.add("recall-as-of", { value: "" });
    dom.add("recall-scope-chips");
    dom.add("recall-results");
    dom.add("recall-router-summary");
    const { fetchImpl } = makeFetch(() => jsonResponse({}));

    const api = evalClient<{
      state: { scopes: Array<{ id: string }> };
      renderRecall: (data: unknown, echo: unknown) => void;
    }>(dom, fetchImpl, [CLIENT_RECALL], ["state", "renderRecall"]);

    api.renderRecall(
      {
        status: "ok",
        items: [
          {
            type: "evidence",
            id: "ev_1",
            scopeId: "scope:repo-a",
            content: "ORION-88 is stored in Zurich.",
            score: 0.9,
            integrity: "partial",
          },
        ],
        stats: { k: 1, elapsedMs: 4 },
        scopeFacets: [
          { scopeId: "scope:repo-a", count: 3 },
          { scopeId: "scope:repo-b", count: 2 },
        ],
        fencedContext: "",
      },
      { query: "q", scope: "*", k: 1 },
    );

    const results = dom.getElementById("recall-results") as FakeNode;
    expect(textOf(results)).toContain("SCOPE FACETS");
    expect(textOf(results)).toContain("scope:repo-a · 3");
    expect(textOf(results)).toContain("scope:repo-b · 2");
    const badges = results.querySelectorAll(".badge--scope").map((node) => node.textContent);
    expect(badges).toContain("scope:repo-a");
  });
});

// ---------------------------------------------------------------------------
// 3. Graph explorer in All scopes
// ---------------------------------------------------------------------------

describe("graph explorer node-scoped reads", () => {
  test("neighborhood and timeline reads use node.scopeId, never scope=*", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("graph-hint");
    dom.add("graph-inspector-timeline-body");
    dom.add("toast", { className: "" });
    dom.add("status-pill");
    dom.add("status-label");
    dom.add("connection-status");
    dom.add("connection-text");
    dom.add("offline-banner");

    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes("/v1/graph/neighborhood")) return jsonResponse({ center: null });
      if (url.includes("/timeline")) return jsonResponse({});
      return jsonResponse({ documents: [] });
    });

    const api = evalClient<{
      state: {
        scope: string;
        graph: unknown;
        selected: unknown;
      };
      graphEnsureDocs: (node: unknown) => void;
      graphLoadNeighborhood: (options: unknown) => Promise<unknown>;
      graphLoadTimeline: (node: unknown) => Promise<unknown>;
    }>(dom, fetchImpl, [CLIENT_GRAPH], [
      "state",
      "graphEnsureDocs",
      "graphLoadNeighborhood",
      "graphLoadTimeline",
    ]);

    const node = {
      id: "ent_orion",
      name: "ORION-88",
      kind: "entity",
      scopeId: "scope:repo-a",
      degree: 2,
      docFreq: 1,
      aliases: [],
    };
    api.state.graph = {
      nodes: [node],
      nodeById: { ent_orion: node },
      links: [],
    };

    api.graphEnsureDocs(node);
    await flush(2);
    await api.graphLoadNeighborhood({ entityId: "ent_orion", limit: 5 });
    await api.graphLoadTimeline(node);

    const neighborhood = calls.filter((call) => call.url.includes("/v1/graph/neighborhood"));
    expect(neighborhood.length).toBeGreaterThanOrEqual(2);
    for (const call of neighborhood) {
      expect(call.url).toContain("scope=scope%3Arepo-a");
      expect(call.url).not.toContain("scope=*");
    }
    const timeline = calls.filter((call) => call.url.includes("/timeline"));
    expect(timeline.length).toBe(1);
    expect(timeline[0]?.url).toContain("scope=scope%3Arepo-a");
    expect(timeline[0]?.url).not.toContain("scope=*");
  });
});

// ---------------------------------------------------------------------------
// 4. Documents view in All scopes
// ---------------------------------------------------------------------------

function buildDocumentsDom(): FakeDocument {
  const dom = new FakeDocument();
  dom.add("scope-input", { value: "*" });
  dom.add("write-scope-input", { value: "scope:repo-a" });
  dom.add("git-target-scope", { value: "scope:repo-a" });
  dom.add("upload-target-scope", { value: "scope:repo-a" });
  dom.add("docs-table-host");
  dom.add("docs-count");
  dom.add("docs-pagination");
  dom.add("docs-search", { value: "" });
  dom.add("docs-filter", { value: "all" });
  dom.add("docs-tier-filter", { value: "all" });
  dom.add("docs-coverage-banner");
  dom.add("docs-coverage-title");
  dom.add("docs-coverage-hint");
  dom.add("docs-coverage-percent");
  dom.add("docs-coverage-bar");
  dom.add("docs-coverage-bar-fill");
  dom.add("docs-close-gaps-btn");
  dom.add("docs-reembed-btn");
  dom.add("doc-upload-start");
  dom.add("stack-enrich-concurrency", { value: "2" });
  dom.add("stack-job-status");
  dom.add("global-job-bar");
  dom.add("global-job-label");
  dom.add("global-job-percent");
  dom.add("global-job-fill");
  dom.add("global-job-track");
  dom.add("global-job-stop");
  dom.add("global-job-details");
  dom.add("global-job-details-toggle");
  dom.add("global-job-detail-chunks");
  dom.add("global-job-detail-entities");
  dom.add("global-job-detail-relations");
  dom.add("global-job-detail-beliefs");
  dom.add("global-job-detail-skipped");
  dom.add("global-job-detail-errors");
  dom.add("graph-activity");
  dom.add("toast", { className: "" });
  dom.add("status-pill");
  dom.add("status-label");
  dom.add("connection-status");
  dom.add("connection-text");
  dom.add("offline-banner");
  dom.add("confirm-dialog");
  dom.add("confirm-title");
  dom.add("confirm-eyebrow");
  dom.add("confirm-body");
  dom.add("confirm-ok");
  dom.add("confirm-cancel");
  dom.add("confirm-reason-label");
  dom.add("confirm-reason-wrap");
  dom.add("confirm-reason", { value: "" });
  return dom;
}

describe("documents view in All scopes", () => {
  const document = {
    sourceUri: "file:///repo-a/readme.md",
    filename: "readme.md",
    scopeId: "scope:repo-a",
    sourceType: "upload",
    chunkCount: 2,
    totalBytes: 128,
    recordedAt: 1_700_000_000_000,
    enrichment: "basic",
  };

  test("renders a Scope column and per-row scope badges", async () => {
    const dom = buildDocumentsDom();
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes("/v1/documents")) {
        return jsonResponse({ documents: [document], total: 1, offset: 0, limit: 50 });
      }
      return jsonResponse({});
    });

    const api = evalClient<{ loadDocuments: (offset: number) => Promise<unknown> }>(
      dom,
      fetchImpl,
      [CLIENT_DOCUMENTS],
      ["loadDocuments"],
    );
    await api.loadDocuments(0);

    const host = dom.getElementById("docs-table-host") as FakeNode;
    const table = host.querySelector("table");
    expect(table).not.toBeNull();
    const headers = (table as FakeNode).children[0]?.children.map((cell) => cell.textContent) ?? [];
    expect(headers[0]).toBe("DOCUMENT");
    expect(headers[1]).toBe("SCOPE");
    const badges = host.querySelectorAll(".badge--scope").map((node) => node.textContent);
    expect(badges).toEqual(["scope:repo-a"]);
  });

  test("delete and per-document enrich target the document's own scope", async () => {
    const dom = buildDocumentsDom();
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes("/v1/documents")) {
        return jsonResponse({ documents: [document], total: 1, offset: 0, limit: 50 });
      }
      if (url.includes("/v1/enrich")) return jsonResponse({ success: true, jobId: "job_1", state: "running" });
      return jsonResponse({});
    });

    const api = evalClient<{
      state: { capabilities: unknown };
      bindDialog: () => void;
      docDeleteDocument: (doc: unknown) => void;
      docStartDocEnrichment: (doc: unknown) => void;
    }>(dom, fetchImpl, [CLIENT_DOCUMENTS], [
      "state",
      "bindDialog",
      "docDeleteDocument",
      "docStartDocEnrichment",
    ]);

    api.bindDialog();
    api.docDeleteDocument(document);
    (dom.getElementById("confirm-ok") as FakeNode).click();
    await flush(3);

    const deletes = calls.filter((call) => call.method === "DELETE" && call.url.includes("/v1/documents"));
    expect(deletes.length).toBe(1);
    expect(deletes[0]?.body).toMatchObject({
      scopeId: "scope:repo-a",
      sourceUri: document.sourceUri,
    });

    api.state.capabilities = { llm: { active: true } };
    api.docStartDocEnrichment(document);
    await flush(3);

    const enrich = calls.filter((call) => call.method === "POST" && call.url === "/v1/enrich");
    expect(enrich.length).toBe(1);
    expect(enrich[0]?.body).toMatchObject({
      scopeId: "scope:repo-a",
      sourceUri: document.sourceUri,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Git repo "+ Create new scope for this repo"
// ---------------------------------------------------------------------------

describe("Git repo one-click scope creation", () => {
  test("derives scope:repo-<slug> and creates a private scope before connecting", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("write-scope-input", { value: "scope:private" });
    dom.add("git-target-scope", { value: "scope:private" });
    dom.add("upload-target-scope", { value: "scope:private" });
    dom.add("gh-vendor", { value: "github" });
    dom.add("gh-base-url", { value: "" });
    dom.add("gh-base-url-wrap");
    dom.add("gh-scope-hint");
    dom.add("gh-repo-url", { value: "https://github.com/owner/my-repo" });
    dom.add("gh-branch", { value: "" });
    dom.add("gh-globs", { value: "**/*.md" });
    dom.add("gh-token", { value: "" });
    dom.add("gh-interval", { value: "0" });
    dom.add("gh-wiki-enabled");
    dom.add("gh-create-scope", { checked: true });
    dom.add("gh-create-scope-btn");
    dom.add("gh-connect-btn");
    dom.add("gh-error-notice");
    dom.add("gh-verify-status");
    dom.add("gh-list");
    dom.add("view-documents");
    dom.add("confirm-dialog");
    dom.add("confirm-title");
    dom.add("confirm-eyebrow");
    dom.add("confirm-body");
    dom.add("confirm-ok");
    dom.add("confirm-cancel");
    dom.add("confirm-reason-label");
    dom.add("confirm-reason-wrap");
    dom.add("confirm-reason", { value: "" });
    dom.add("toast", { className: "" });
    dom.add("status-pill");
    dom.add("status-label");
    dom.add("connection-status");
    dom.add("connection-text");
    dom.add("offline-banner");

    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/v1/scopes") {
        return jsonResponse({ scopes: [{ id: "scope:private", name: "private", kind: "private" }] });
      }
      if (url === "/v1/sources/git") {
        return jsonResponse({ connection: { id: "git_1", repoUrl: "https://github.com/owner/my-repo" } });
      }
      if (url.includes("/v1/sources/git?")) return jsonResponse({ connections: [] });
      if (url.includes("/v1/sources/github?")) return jsonResponse({ connections: [] });
      if (url.includes("/v1/documents")) return jsonResponse({ documents: [], total: 0, offset: 0, limit: 50 });
      return jsonResponse({});
    });

    const api = evalClient<{ docConnectGit: () => void }>(dom, fetchImpl, [CLIENT_DOCUMENTS], [
      "docConnectGit",
    ]);

    api.docConnectGit();
    await flush(10);

    const scopePosts = calls.filter((call) => call.method === "POST" && call.url === "/v1/scopes");
    expect(scopePosts.length).toBe(1);
    expect(scopePosts[0]?.body).toEqual({
      id: "scope:repo-my-repo",
      name: "repo-my-repo",
      kind: "private",
    });

    const gitPosts = calls.filter((call) => call.method === "POST" && call.url === "/v1/sources/git");
    expect(gitPosts.length).toBe(1);
    expect(gitPosts[0]?.body).toMatchObject({ scopeId: "scope:repo-my-repo" });

    const scopeIndex = calls.findIndex((call) => call.method === "POST" && call.url === "/v1/scopes");
    const gitIndex = calls.findIndex((call) => call.method === "POST" && call.url === "/v1/sources/git");
    expect(scopeIndex).toBeGreaterThanOrEqual(0);
    expect(gitIndex).toBeGreaterThan(scopeIndex);
  });
});

// ---------------------------------------------------------------------------
// 6. Strict single-scope routes in All scopes mode
// ---------------------------------------------------------------------------

function addStatusDom(dom: FakeDocument): void {
  dom.add("toast", { className: "" });
  dom.add("status-pill");
  dom.add("status-label");
  dom.add("connection-status");
  dom.add("connection-text");
  dom.add("offline-banner");
}

function addConfirmDom(dom: FakeDocument): void {
  dom.add("confirm-dialog");
  dom.add("confirm-title");
  dom.add("confirm-eyebrow");
  dom.add("confirm-body");
  dom.add("confirm-ok");
  dom.add("confirm-cancel");
  dom.add("confirm-reason-label");
  dom.add("confirm-reason-wrap");
  dom.add("confirm-reason", { value: "because" });
}

const emptyFetch = makeFetch(() => jsonResponse({})).fetchImpl;

describe("All scopes never reaches strictly single-scope routes", () => {
  test("provenance why prefers the node scope and never sends scope=*", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    addStatusDom(dom);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ why: null }));
    const api = evalClient<{ loadWhy: (node: unknown, host: FakeNode) => void }>(
      dom,
      fetchImpl,
      [CLIENT_PROVENANCE],
      ["loadWhy"],
    );

    api.loadWhy({ id: "bl_1", scopeId: "scope:repo-a" }, dom.createElement("div"));
    await flush(3);
    api.loadWhy({ id: "bl_2" }, dom.createElement("div"));
    await flush(3);

    const why = calls.filter((call) => call.url.includes("/v1/graph?"));
    expect(why.length).toBe(2);
    expect(why[0]?.url).toContain("scope=scope%3Arepo-a");
    expect(why[1]?.url).toContain("scope=scope%3Aprivate");
    for (const call of why) expect(call.url).not.toContain("scope=*");
  });

  test("sync export and webhooks use a concrete target and omit the wildcard", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("sync-export-result");
    dom.add("sync-since", { value: "0" });
    dom.add("webhooks-list");
    dom.add("webhooks-note");
    addStatusDom(dom);
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes("/v1/sync/export")) return jsonResponse({ evidence: [], beliefs: [], tombstones: [] });
      if (url === "/v1/webhooks") return jsonResponse({ webhooks: [] });
      return jsonResponse({});
    });

    const audit = evalClient<{ previewSync: () => void }>(dom, fetchImpl, [CLIENT_AUDIT], ["previewSync"]);
    audit.previewSync();
    await flush(4);

    const gov = evalClient<{ governanceLoadWebhooks: () => Promise<unknown> }>(
      dom,
      fetchImpl,
      [CLIENT_GOVERNANCE],
      ["governanceLoadWebhooks"],
    );
    await gov.governanceLoadWebhooks();
    await flush(3);

    const exportCall = calls.find((call) => call.url.includes("/v1/sync/export"));
    expect(exportCall?.url).toContain("scope=scope%3Aprivate");
    expect(exportCall?.url).not.toContain("scope=*");

    const webhookCall = calls.find((call) => call.url === "/v1/webhooks");
    expect(webhookCall).toBeDefined();
    expect(webhookCall?.url).not.toContain("scope=*");
    expect(calls.some((call) => call.url.includes("/v1/webhooks?scope="))).toBe(false);
  });

  test("conflicts and the curator graph fallback use writeScopeValue", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("conflicts-list");
    dom.add("conflicts-note");
    dom.add("curator-groups");
    addStatusDom(dom);
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/v1/curator/pending") {
        return Promise.resolve({ ok: false, status: 404, text: async () => JSON.stringify({ error: "missing" }) });
      }
      if (url.includes("/v1/conflicts?")) return jsonResponse({ conflicts: [] });
      if (url.includes("/v1/recall")) return jsonResponse({ items: [] });
      if (url.includes("/v1/graph?")) return jsonResponse({ contested: [] });
      return jsonResponse({});
    });

    const api = evalClient<{ loadConflicts: () => Promise<unknown>; loadCurator: () => void }>(
      dom,
      fetchImpl,
      [CLIENT_CURATOR],
      ["loadConflicts", "loadCurator"],
    );
    await api.loadConflicts();
    api.loadCurator();
    await flush(12);

    const conflictCalls = calls.filter((call) => call.url.includes("/v1/conflicts?"));
    expect(conflictCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of conflictCalls) {
      expect(call.url).toContain("scope=scope%3Aprivate");
      expect(call.url).not.toContain("scope=*");
    }
    const graphCall = calls.find((call) => call.url.includes("/v1/graph?"));
    expect(graphCall?.url).toContain("scope=scope%3Aprivate");
    expect(graphCall?.url).not.toContain("scope=*");
  });

  test("curator mutations target the item's own scope", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    dom.add("conflicts-list");
    dom.add("conflicts-note");
    dom.add("curator-groups");
    addConfirmDom(dom);
    addStatusDom(dom);
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/v1/curator/pending") return jsonResponse({ beliefs: [] });
      if (url.includes("/v1/conflicts?")) return jsonResponse({ conflicts: [] });
      if (url === "/v1/conflicts/resolve") return jsonResponse({ result: {} });
      if (url === "/v1/approve") return jsonResponse({ approvedBy: "curator" });
      if (url === "/v1/forget") return jsonResponse({ retracted_belief_ids: [] });
      return jsonResponse({});
    });

    const api = evalClient<{
      bindDialog: () => void;
      resolveConflict: (group: unknown, action: string, winnerId: string) => void;
      approveBelief: (belief: unknown) => void;
      retractBeliefFromQueue: (belief: unknown) => void;
    }>(dom, fetchImpl, [CLIENT_CURATOR], [
      "bindDialog",
      "resolveConflict",
      "approveBelief",
      "retractBeliefFromQueue",
    ]);
    api.bindDialog();
    const confirmOk = dom.getElementById("confirm-ok") as FakeNode;
    const reason = dom.getElementById("confirm-reason") as FakeNode;

    api.resolveConflict(
      { scopeId: "scope:repo-b", claimKey: "claim:orion", candidates: [], detectedAt: 0 },
      "accept_winner",
      "bl_1",
    );
    reason.value = "because";
    confirmOk.click();
    await flush(5);

    api.approveBelief({ id: "bl_2", scopeId: "scope:repo-c", payloadHash: "hash", claimKey: "claim:x" });
    reason.value = "because";
    confirmOk.click();
    await flush(5);

    api.retractBeliefFromQueue({ id: "bl_3", scopeId: "scope:repo-d", claimKey: "claim:y" });
    reason.value = "because";
    confirmOk.click();
    await flush(5);

    const resolve = calls.find((call) => call.url === "/v1/conflicts/resolve");
    expect(resolve?.body).toMatchObject({ scopeId: "scope:repo-b" });
    const approve = calls.find((call) => call.url === "/v1/approve");
    expect(approve?.body).toMatchObject({ scope: "scope:repo-c" });
    const forget = calls.find((call) => call.url === "/v1/forget");
    expect(forget?.body).toMatchObject({ scope: "scope:repo-d" });
    for (const call of calls) expect(call.url).not.toContain("scope=*");
  });
});

// ---------------------------------------------------------------------------
// 7. Explicit target pickers and the pinned default
// ---------------------------------------------------------------------------

describe("write target precedence", () => {
  test("an explicit upload/git target scope overrides a concrete top-bar scope", () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "scope:repo-a" });
    dom.add("upload-target-scope", { value: "scope:repo-b" });
    dom.add("git-target-scope", { value: "scope:repo-c" });
    const api = evalClient<{ writeTargetScope: (id: string) => string }>(dom, emptyFetch, [], [
      "writeTargetScope",
    ]);

    expect(api.writeTargetScope("upload-target-scope")).toBe("scope:repo-b");
    expect(api.writeTargetScope("git-target-scope")).toBe("scope:repo-c");

    (dom.getElementById("upload-target-scope") as FakeNode).value = "";
    expect(api.writeTargetScope("upload-target-scope")).toBe("scope:repo-a");
  });

  test("createScope falls back to scope:new when All scopes is active", async () => {
    const dom = new FakeDocument();
    dom.add("scope-input", { value: "*" });
    addStatusDom(dom);
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/v1/scopes") return jsonResponse({ scopes: [{ id: "scope:private" }] });
      return jsonResponse({});
    });
    const api = evalClient<{ createScope: () => void }>(dom, fetchImpl, [], ["createScope"]);

    api.createScope();
    await flush(6);

    const post = calls.find((call) => call.method === "POST" && call.url === "/v1/scopes");
    expect(post?.body).toMatchObject({ id: "scope:new", kind: "private" });
    expect(JSON.stringify(post?.body)).not.toContain("*");
  });
});

// ---------------------------------------------------------------------------
// 8. Document archive, durable bulk forget and /health jobs telemetry
// ---------------------------------------------------------------------------

describe("source lifecycle controls", () => {
  const document = {
    sourceUri: "file:///repo-a/readme.md",
    filename: "readme.md",
    scopeId: "scope:repo-a",
    sourceType: "upload",
    chunkCount: 2,
    totalBytes: 128,
    recordedAt: 1_700_000_000_000,
    enrichment: "basic",
  };

  test("archive hides the document through /v1/archive/by-source with a reversible confirmation", async () => {
    const dom = buildDocumentsDom();
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes("/v1/documents")) {
        return jsonResponse({ documents: [document], total: 1, offset: 0, limit: 50 });
      }
      if (url === "/v1/archive/by-source") {
        return jsonResponse({ success: true, archived: 2, evidenceIds: ["ev_1", "ev_2"] });
      }
      return jsonResponse({});
    });

    const api = evalClient<{
      bindDialog: () => void;
      docArchiveDocument: (doc: unknown) => void;
    }>(dom, fetchImpl, [CLIENT_DOCUMENTS], ["bindDialog", "docArchiveDocument"]);

    api.bindDialog();
    api.docArchiveDocument(document);

    // Plain language: reversible, still a citation anchor, zero deletion.
    const copy = textOf(dom.getElementById("confirm-body"));
    expect(copy).toContain("recall, search and this document list");
    expect(copy).toContain("citation anchor");
    expect(copy).toContain("reversible");
    expect((dom.getElementById("confirm-ok") as FakeNode).textContent).toBe("Archive");

    (dom.getElementById("confirm-ok") as FakeNode).click();
    await flush(3);

    const posts = calls.filter((call) => call.method === "POST" && call.url === "/v1/archive/by-source");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({
      scope: "scope:repo-a",
      sourcePrefix: document.sourceUri,
      reason: "archived from UI",
    });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(dom.getElementById("toast")?.textContent).toContain("DOCUMENT ARCHIVED");
    expect(dom.getElementById("toast")?.textContent).toContain("citation anchor");
  });

  test("a read-only key never sees the Archive or Delete control live", async () => {
    const dom = buildDocumentsDom();
    dom.add("api-key-input", { value: "cortex_ro_demo" });
    dom.add("write-capability-note");
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes("/v1/documents")) {
        return jsonResponse({ documents: [document], total: 1, offset: 0, limit: 50 });
      }
      return jsonResponse({});
    });

    const api = evalClient<{
      applyWriteCapability: () => boolean;
      loadDocuments: (offset: number) => Promise<unknown>;
    }>(dom, fetchImpl, [CLIENT_DOCUMENTS], ["applyWriteCapability", "loadDocuments"]);

    expect(api.applyWriteCapability()).toBe(false);
    await api.loadDocuments(0);

    const host = dom.getElementById("docs-table-host") as FakeNode;
    const mutations = host
      .querySelectorAll("button")
      .filter((node) => /^(Archive|Delete)$/u.test(node.textContent));
    expect(mutations.map((node) => node.textContent).sort()).toEqual(["Archive", "Delete"]);
    for (const node of mutations) {
      expect(node.getAttribute("data-requires-write")).not.toBeNull();
      expect(node.hidden).toBe(true);
      expect(node.disabled).toBe(true);
    }

    // Positive control: an admin key sees the same controls live on the next render.
    (dom.getElementById("api-key-input") as FakeNode).value = "cortex_ad_demo";
    expect(api.applyWriteCapability()).toBe(true);
    await api.loadDocuments(0);
    const adminMutations = (dom.getElementById("docs-table-host") as FakeNode)
      .querySelectorAll("button")
      .filter((node) => /^(Archive|Delete)$/u.test(node.textContent));
    expect(adminMutations).toHaveLength(2);
    for (const node of adminMutations) {
      expect(node.hidden).toBe(false);
      expect(node.disabled).toBe(false);
    }
  });

  test("a running bulk forget takes the global bar and stops through /v1/forget/abort", async () => {
    const dom = buildDocumentsDom();
    const job = {
      success: true,
      jobId: "fjob_1",
      scopeId: "scope:repo-a",
      sourcePrefix: "upload://retired/",
      status: "running",
      matched: 100,
      processed: 20,
      retracted: 20,
      failed: 0,
      evidenceIds: [],
    };
    const { fetchImpl, calls } = makeFetch((url) => {
      // D4b returns the flat view, never nested under `job`.
      if (url.startsWith("/v1/forget/status")) return jsonResponse(job);
      if (url === "/v1/forget/abort") return jsonResponse({ success: true, aborted: true, status: "aborted" });
      return jsonResponse({});
    });

    const api = evalClient<{
      stackResumeForget: (report?: unknown) => void;
      abortActiveJob: (kind?: string) => Promise<{ ok: boolean; aborted?: boolean; jobId?: string }>;
    }>(dom, fetchImpl, [], ["stackResumeForget", "abortActiveJob"]);

    api.stackResumeForget({
      busy: true,
      running: [{ id: "fjob_1", jobId: "fjob_1", kind: "forget", scopeId: "scope:repo-a" }],
      queued: 0,
      interrupted: 0,
    });
    await flush(4);

    expect(dom.getElementById("global-job-bar")?.hidden).toBe(false);
    expect(dom.getElementById("global-job-label")?.textContent).toBe("Forgetting");
    expect(dom.getElementById("global-job-percent")?.textContent).toBe("20%");
    expect(dom.getElementById("global-job-stop")?.hidden).toBe(false);
    expect(dom.getElementById("global-job-stop")?.getAttribute("data-job")).toBe("forget");
    expect(dom.getElementById("global-job-detail-chunks")?.textContent).toContain("20 / 100 rows scanned");
    expect(dom.getElementById("global-job-detail-beliefs")?.textContent).toContain("20 retracted");

    const result = await api.abortActiveJob("forget");
    expect(result).toEqual({ ok: true, aborted: true, jobId: "fjob_1" });
    const abort = calls.find((call) => call.url === "/v1/forget/abort");
    expect(abort?.method).toBe("POST");
    expect(abort?.body).toEqual({ scopeId: "scope:repo-a", jobId: "fjob_1" });
    expect(dom.getElementById("global-job-bar")?.hidden).toBe(true);
    expect(dom.getElementById("toast")?.textContent).toBe("Forget stopped");
  });

  test("health.jobs.busy without a named job is an honest indeterminate bar with no Stop", async () => {
    const dom = buildDocumentsDom();
    const { fetchImpl } = makeFetch((url) => {
      if (url.startsWith("/v1/forget/status")) return jsonResponse({ success: true });
      return jsonResponse({});
    });

    const api = evalClient<{ stackResumeForget: (report?: unknown) => void }>(
      dom,
      fetchImpl,
      [],
      ["stackResumeForget"],
    );

    api.stackResumeForget({
      busy: true,
      running: [{ id: "job_1" }, { id: "job_2" }],
      queued: 0,
      interrupted: 0,
    });
    await flush(4);

    expect(dom.getElementById("global-job-bar")?.hidden).toBe(false);
    expect(dom.getElementById("global-job-bar")?.getAttribute("data-mode")).toBe("indeterminate");
    expect(dom.getElementById("global-job-label")?.textContent).toBe("Background job");
    expect(dom.getElementById("global-job-percent")?.textContent).toBe("LIVE");
    expect(dom.getElementById("global-job-stop")?.hidden).toBe(true);
    expect(dom.getElementById("global-job-detail-chunks")?.textContent).toBe("2 jobs busy");
  });

  test("the Stop control honours hasWriteCapability, so a read-only key cannot abort", async () => {
    const dom = buildDocumentsDom();
    dom.add("api-key-input", { value: "cortex_ro_demo" });
    dom.add("write-capability-note");
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.startsWith("/v1/forget/status")) {
        return jsonResponse({
          success: true,
          jobId: "fjob_ro",
          status: "running",
          matched: 10,
          processed: 4,
          retracted: 4,
          failed: 0,
          evidenceIds: [],
        });
      }
      return jsonResponse({});
    });

    const api = evalClient<{
      stackResumeForget: (report?: unknown) => void;
      abortActiveJob: (kind?: string) => Promise<{ ok: boolean; reason?: string }>;
    }>(dom, fetchImpl, [], ["stackResumeForget", "abortActiveJob"]);

    api.stackResumeForget({ busy: true, running: [{ id: "fjob_ro" }], queued: 0, interrupted: 0 });
    await flush(4);

    expect(dom.getElementById("global-job-bar")?.hidden).toBe(false);
    expect(dom.getElementById("global-job-stop")?.hidden).toBe(true);
    expect(dom.getElementById("global-job-stop")?.getAttribute("data-job")).toBeNull();

    const result = await api.abortActiveJob("forget");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("read-only");
    expect(calls.some((call) => call.url === "/v1/forget/abort")).toBe(false);
  });

  test("aborted and interrupted forget jobs stop polling immediately", async () => {
    const dom = buildDocumentsDom();
    let state = "aborted";
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.startsWith("/v1/forget/status")) {
        return jsonResponse({
          success: true,
          jobId: "fjob_terminal",
          scopeId: "scope:repo-a",
          sourcePrefix: "upload://retired/",
          status: state,
          matched: 10,
          processed: 4,
          retracted: 4,
          failed: 0,
          evidenceIds: ["ev_1"],
        });
      }
      return jsonResponse({});
    });

    const api = evalClient<{
      stackJobFinished: (data: unknown) => boolean;
      stackPollForget: (jobId?: string) => void;
      stackResumeForget: (report?: unknown) => void;
      stackJobs: { forget: { id: string; timer: number } };
    }>(dom, fetchImpl, [], [
      "stackJobFinished",
      "stackPollForget",
      "stackResumeForget",
      "stackJobs",
    ]);

    // Both terminal states are finished, so neither can schedule another poll.
    expect(api.stackJobFinished({ status: "aborted" })).toBe(true);
    expect(api.stackJobFinished({ status: "interrupted" })).toBe(true);

    api.stackPollForget("fjob_terminal");
    await flush(4);
    expect(calls.filter((call) => call.url.startsWith("/v1/forget/status"))).toHaveLength(1);
    expect(api.stackJobs.forget.timer).toBe(0);
    expect(api.stackJobs.forget.id).toBe("");
    expect(dom.getElementById("global-job-bar")?.hidden).toBe(true);
    expect(dom.getElementById("toast")?.textContent).toContain("ABORTED");

    // An interrupted job must never be resumed into the poll loop.
    state = "interrupted";
    calls.length = 0;
    api.stackResumeForget({ busy: true, running: [{ id: "fjob_terminal" }], queued: 0, interrupted: 1 });
    await flush(4);
    const statusCalls = calls.filter((call) => call.url.startsWith("/v1/forget/status"));
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]?.url).toBe("/v1/forget/status?scope=scope%3Arepo-a");
    expect(calls.some((call) => call.url.includes("/v1/forget/status?jobId="))).toBe(false);
    expect(api.stackJobs.forget.timer).toBe(0);
    expect(api.stackJobs.forget.id).toBe("");
  });

  test("the shipped client owns the archive and forget routes with no internal jargon", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/archive/by-source");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/forget/status");
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/forget/abort");
    expect(INSPECTOR_CLIENT_JS).toContain("docArchiveDocument");
    expect(INSPECTOR_CLIENT_JS).not.toContain("Wave ");
  });
});
