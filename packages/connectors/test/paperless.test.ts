/**
 * Paperless-ngx reference connector against a hermetic mock server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Paperless-ngx
 * REST API the connector uses (`/api/documents/`, `/api/correspondents/`,
 * `/api/document_types/`, `/api/tags/`), including pagination, `modified__gt`,
 * `fields=id`, id filters and token auth — so the tests exercise the real HTTP
 * and pagination paths, not a stubbed `fetch`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  abortConnectorSync,
  createPaperlessNgxPlugin,
  isConnectorSyncActive,
  normalizePaperlessBaseUrl,
  parseNumericIdList,
  parsePaperlessDate,
  syncConnectorSource,
} from "../src/index.ts";
import type { PaperlessConfig } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

interface MockDoc {
  id: number;
  title: string;
  content: string;
  modified: string;
  created: string;
  created_date: string;
  correspondent: number | null;
  document_type: number | null;
  storage_path: number | null;
  tags: number[];
  archive_serial_number?: number | null;
}

interface MockState {
  docs: MockDoc[];
  correspondents: Array<{ id: number; name: string }>;
  documentTypes: Array<{ id: number; name: string }>;
  tags: Array<{ id: number; name: string }>;
  token: string;
  denyLookups: boolean;
  /** When set, `/api/documents/` answers with this HTTP status. */
  documentsStatus?: number;
  delayMs: number;
  requests: string[];
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  close: () => void;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function paginate(url: URL, items: unknown[]): { count: number; next: string | null; results: unknown[] } {
  const rawSize = Number(url.searchParams.get("page_size") ?? "50");
  const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 50;
  const rawPage = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  const start = (page - 1) * pageSize;
  const results = items.slice(start, start + pageSize);
  let next: string | null = null;
  if (start + pageSize < items.length) {
    const params = new URLSearchParams(url.searchParams);
    params.set("page", String(page + 1));
    next = `${url.origin}${url.pathname}?${params.toString()}`;
  }
  return { count: items.length, next, results };
}

function parseIdFilter(value: string | null): number[] | undefined {
  if (value === null || value.length === 0) return undefined;
  return value
    .split(",")
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isFinite(entry));
}

function filterDocs(docs: MockDoc[], url: URL): MockDoc[] {
  let filtered = docs.slice();
  const modifiedGt = url.searchParams.get("modified__gt");
  if (modifiedGt) {
    const threshold = Date.parse(modifiedGt);
    if (Number.isFinite(threshold)) {
      filtered = filtered.filter((doc) => Date.parse(doc.modified) > threshold);
    }
  }
  const tags = parseIdFilter(url.searchParams.get("tags__id__in"));
  if (tags) filtered = filtered.filter((doc) => doc.tags.some((tag) => tags.includes(tag)));
  const correspondents = parseIdFilter(url.searchParams.get("correspondent__id__in"));
  if (correspondents) {
    filtered = filtered.filter(
      (doc) => doc.correspondent !== null && correspondents.includes(doc.correspondent),
    );
  }
  const documentTypes = parseIdFilter(url.searchParams.get("document_type__id__in"));
  if (documentTypes) {
    filtered = filtered.filter(
      (doc) => doc.document_type !== null && documentTypes.includes(doc.document_type),
    );
  }
  const storagePaths = parseIdFilter(url.searchParams.get("storage_path__id__in"));
  if (storagePaths) {
    filtered = filtered.filter(
      (doc) => doc.storage_path !== null && storagePaths.includes(doc.storage_path),
    );
  }
  return filtered.sort((a, b) => Date.parse(a.modified) - Date.parse(b.modified));
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    docs: [],
    correspondents: [
      { id: 1, name: "Acme GmbH" },
      { id: 2, name: "Globex" },
    ],
    documentTypes: [
      { id: 10, name: "Invoice" },
      { id: 11, name: "Contract" },
    ],
    tags: [
      { id: 3, name: "finance" },
      { id: 4, name: "archive" },
    ],
    token: "good-token",
    denyLookups: false,
    delayMs: 0,
    requests: [],
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      const authorization = request.headers.get("authorization") ?? "";
      if (authorization !== `Token ${state.token}`) {
        return json({ detail: "Invalid token." }, 401);
      }

      if (url.pathname === "/api/correspondents/") {
        if (state.denyLookups) return json({ detail: "forbidden" }, 403);
        return json(paginate(url, state.correspondents));
      }
      if (url.pathname === "/api/document_types/") {
        if (state.denyLookups) return json({ detail: "forbidden" }, 403);
        return json(paginate(url, state.documentTypes));
      }
      if (url.pathname === "/api/tags/") {
        if (state.denyLookups) return json({ detail: "forbidden" }, 403);
        return json(paginate(url, state.tags));
      }
      if (url.pathname === "/api/documents/") {
        if (state.documentsStatus !== undefined) {
          return json({ detail: "mock documents failure" }, state.documentsStatus);
        }
        const docs = filterDocs(state.docs, url);
        if (url.searchParams.get("fields") === "id") {
          return json(paginate(url, docs.map((doc) => ({ id: doc.id }))));
        }
        return json(paginate(url, docs));
      }
      return json({ detail: "not found" }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

function doc(overrides: Partial<MockDoc> & { id: number }): MockDoc {
  return {
    title: `Document ${overrides.id}`,
    content: `Body of document ${overrides.id}.`,
    modified: "2024-03-01T10:00:00Z",
    created: "2024-03-01T09:00:00Z",
    created_date: "2024-03-01",
    correspondent: null,
    document_type: null,
    storage_path: null,
    tags: [],
    ...overrides,
  };
}

function engineSetup(mock: MockServer, config: PaperlessConfig, secrets = { token: mock.state.token }) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:paperless", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("paperless-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createPaperlessNgxPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "paperless-ngx",
    scopeId,
    name: "Paperless",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("Paperless-ngx config helpers", () => {
  test("parseNumericIdList accepts UI csv strings and number arrays", () => {
    expect(parseNumericIdList(undefined)).toEqual([]);
    expect(parseNumericIdList(null)).toEqual([]);
    expect(parseNumericIdList("")).toEqual([]);
    expect(parseNumericIdList(12)).toEqual([12]);
    expect(parseNumericIdList("12, 34,7")).toEqual([12, 34, 7]);
    expect(parseNumericIdList([3, "4"])).toEqual([3, 4]);
    expect(parseNumericIdList([3, 3, "3"])).toEqual([3]);
    expect(() => parseNumericIdList("12,abc")).toThrow(/not numeric/);
    expect(() => parseNumericIdList([-1])).toThrow(/non-negative/);
    expect(() => parseNumericIdList([1.5])).toThrow(/non-negative integer/);
  });

  test("base URLs are normalized and validated", () => {
    expect(normalizePaperlessBaseUrl("https://paperless.example.org/")).toBe(
      "https://paperless.example.org",
    );
    expect(normalizePaperlessBaseUrl("http://192.168.1.10:8000/paperless/")).toBe(
      "http://192.168.1.10:8000/paperless",
    );
    expect(() => normalizePaperlessBaseUrl("ftp://paperless.example.org")).toThrow(/http:\/\//);
    expect(() => normalizePaperlessBaseUrl("paperless.example.org")).toThrow(/http:\/\//);
    expect(() => normalizePaperlessBaseUrl("https://host/?q=1")).toThrow(/query/);
  });

  test("validateConfig accepts csv ids and rejects bad values", () => {
    const plugin = createPaperlessNgxPlugin();
    expect(() =>
      plugin.validateConfig({
        baseUrl: "http://localhost:8000",
        tagIds: "1, 2" as unknown as number[],
        pageSize: 50,
      }),
    ).not.toThrow();
    expect(() => plugin.validateConfig({ baseUrl: "ftp://host" })).toThrow(/http:\/\//);
    expect(() =>
      plugin.validateConfig({ baseUrl: "http://host", tagIds: "x" as unknown as number[] }),
    ).toThrow(/not numeric/);
    expect(() => plugin.validateConfig({ baseUrl: "http://host", pageSize: 0 })).toThrow(
      /positive integer/,
    );
  });

  test("a plaintext token in config is rejected (secrets only)", () => {
    const plugin = createPaperlessNgxPlugin();
    expect(() =>
      plugin.validateConfig({ baseUrl: "http://host", token: "plaintext" } as unknown as PaperlessConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ baseUrl: "http://host", apiKey: "plaintext" } as unknown as PaperlessConfig),
    ).toThrow(/apiKey must be supplied in secrets, not config/);
    // Untouched empty form fields are tolerated.
    expect(() =>
      plugin.validateConfig({ baseUrl: "http://host", token: "" } as unknown as PaperlessConfig),
    ).not.toThrow();
  });

  test("document dates become epoch ms and stay UTC-stable", () => {
    expect(parsePaperlessDate("2024-03-05")).toBe(Date.parse("2024-03-05T00:00:00Z"));
    expect(parsePaperlessDate("2024-03-05T08:30:00Z")).toBe(
      Date.parse("2024-03-05T08:30:00Z"),
    );
    expect(parsePaperlessDate(1_700_000_000)).toBe(1_700_000_000_000);
    expect(parsePaperlessDate("not a date")).toBeUndefined();
    expect(parsePaperlessDate(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Paperless-ngx verify", () => {
  test("reports the visible document count with a read-only token", async () => {
    const mock = startMock({ docs: [doc({ id: 1 }), doc({ id: 2 })] });
    const plugin = createPaperlessNgxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify({ baseUrl: mock.baseUrl }, { token: "good-token" });
    expect(result.ok).toBe(true);
    expect(result.message).toBe("Connected to Paperless-ngx (2 documents visible)");
    expect(mock.state.requests.some((url) => url.startsWith("/api/documents/?page_size=1"))).toBe(true);
  });

  test("maps 401 to a plain-language rejection", async () => {
    const mock = startMock();
    const plugin = createPaperlessNgxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify({ baseUrl: mock.baseUrl }, { token: "bad-token" });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toBe("Paperless-ngx rejected the API token (HTTP 401).");
  });

  test("maps 403 and 404 to actionable diagnostics", async () => {
    const plugin = createPaperlessNgxPlugin({ timeoutMs: 5_000 });
    const forbidden = startMock({ documentsStatus: 403 });
    const denied = await plugin.verify({ baseUrl: forbidden.baseUrl }, { token: "good-token" });
    expect(denied.ok).toBe(false);
    expect(denied.statusCode).toBe(403);
    expect(denied.message).toMatch(/denied document access/);

    const missing = startMock({ documentsStatus: 404 });
    const notFound = await plugin.verify({ baseUrl: missing.baseUrl }, { token: "good-token" });
    expect(notFound.ok).toBe(false);
    expect(notFound.statusCode).toBe(404);
    expect(notFound.message).toMatch(/not found/);
  });

  test("network errors never echo the token", async () => {
    const plugin = createPaperlessNgxPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED with token secret-token-value");
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify(
      { baseUrl: "http://127.0.0.1:9" },
      { token: "secret-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("secret-token-value");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Incremental sync
// ---------------------------------------------------------------------------

describe("Paperless-ngx delta sync", () => {
  test("ingests contextual Markdown, taxonomy and validAt, then skips unchanged docs", async () => {
    const mock = startMock({
      docs: [
        doc({
          id: 1,
          title: "Invoice Acme 2024",
          content: "Acme invoice total 42 EUR.",
          created: "2024-03-05T08:30:00Z",
          created_date: "2024-03-05",
          correspondent: 1,
          document_type: 10,
          tags: [3],
          modified: "2024-03-05T09:00:00Z",
        }),
        doc({ id: 2, title: "Globex contract", correspondent: 2, document_type: 11, tags: [4] }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(2);
    expect(result.evidenceCount).toBeGreaterThanOrEqual(2);

    const uri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/1`;
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("# Invoice Acme 2024");
    expect(content).toContain("Correspondent: Acme GmbH");
    expect(content).toContain("Type: Invoice");
    expect(content).toContain("Tags: finance");
    expect(content).toContain("Date: 2024-03-05");
    expect(content).toContain("Acme invoice total 42 EUR.");
    expect(records[0]?.validAt).toBe(Date.parse("2024-03-05T00:00:00Z"));
    expect(records[0]?.sourceClass).toBe("paperless-ngx");
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("1");
    expect(metadata.correspondent).toBe("Acme GmbH");
    expect(metadata.tags).toEqual(["finance"]);
    expect(metadata.paperlessId).toBe(1);

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(2);
    const cursor = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(["1", "2"]);
    expect(cursor.cursor).toBe("2024-03-05T09:00:00Z");

    // Second run: everything unchanged, and the query is incremental.
    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    const incremental = mock.state.requests.filter(
      (url) => url.startsWith("/api/documents/") && url.includes("modified__gt="),
    );
    expect(incremental.length).toBeGreaterThan(0);
    expect(incremental[0]).toContain(encodeURIComponent("2024-03-05T09:00:00Z"));
  });

  test("follows pagination until every matching document is ingested", async () => {
    const docs = Array.from({ length: 5 }, (_value, index) =>
      doc({ id: index + 1, title: `Doc ${index + 1}`, modified: `2024-03-0${index + 1}T10:00:00Z` }),
    );
    const mock = startMock({ docs });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, pageSize: 2 });
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(5);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toHaveLength(5);
    expect(mock.state.requests.some((url) => url.includes("page=2"))).toBe(true);
    expect(mock.state.requests.some((url) => url.includes("page=3"))).toBe(true);
  });

  test("applies tag filters and retracts documents that stop matching (untagged)", async () => {
    const mock = startMock({
      docs: [
        doc({ id: 1, title: "Tagged invoice", tags: [3], content: "tagged finance content" }),
        doc({ id: 2, title: "Other doc", tags: [4], content: "other archive content" }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, tagIds: [3] });
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual(["1"]);
    const uri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/1`;
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri, 50).length).toBeGreaterThan(0);

    // Untag the document upstream: it no longer matches the configured filter.
    mock.state.docs[0]!.tags = [];
    mock.state.docs[0]!.modified = "2024-03-10T10:00:00Z";
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri, 50)).toHaveLength(0);
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({});
  });

  test("adds a tag upstream and RETAINS every body chunk of a multi-chunk document", async () => {
    const paragraph = (index: number) =>
      `Paragraph ${index} marker: ${"invoice body text kept across retags. ".repeat(33)}`.trim();
    const body = Array.from({ length: 7 }, (_value, index) => paragraph(index + 1)).join("\n\n");
    const mock = startMock({
      docs: [
        doc({
          id: 7,
          title: "Long invoice",
          content: body,
          tags: [3],
          correspondent: 1,
          document_type: 10,
          modified: "2024-06-01T10:00:00Z",
        }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const uri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/7`;
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const before = harness.engine.listEvidenceBySource(harness.scopeId, uri, 500);
    expect(before.length).toBeGreaterThanOrEqual(7);

    // Metadata-only change upstream: one extra tag, no body change.
    mock.state.docs[0]!.tags = [3, 4];
    mock.state.docs[0]!.modified = "2024-06-02T10:00:00Z";
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(result.itemsBlocked).toBe(0);

    const after = harness.engine.listEvidenceBySource(harness.scopeId, uri, 500);
    expect(after.length).toBe(before.length);
    for (let index = 1; index <= 7; index += 1) {
      expect(after.some((record) => record.content?.includes(`Paragraph ${index} marker`))).toBe(true);
    }
    expect(after.some((record) => record.content?.includes("Tags: finance, archive"))).toBe(true);
    expect(after.some((record) => record.content?.includes("Tags: finance ·"))).toBe(false);
    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Paragraph 5 marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("Paragraph 5 marker"))).toBe(true);
  });

  test("updating or deleting documents/42 never clobbers documents/420", async () => {
    const body = (name: string) =>
      [
        `# ${name}`,
        "",
        `${name} opening line.`,
        "",
        `${name} middle detail with unique marker.`,
        "",
        `${name} closing detail.`,
      ].join("\n");
    const mock = startMock({
      docs: [
        doc({ id: 42, title: "Doc 42", content: body("Doc forty-two"), modified: "2024-07-01T10:00:00Z" }),
        doc({ id: 420, title: "Doc 420", content: body("Doc four-twenty"), modified: "2024-07-01T10:00:00Z" }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const host = `127.0.0.1:${new URL(mock.baseUrl).port}`;
    const uri420 = `paperless://${host}/documents/420`;
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const before420 = harness.engine.listEvidenceBySource(harness.scopeId, uri420, 500);
    expect(before420.length).toBeGreaterThan(0);

    // Update 42: 420 must keep every chunk (substring prefix would clobber it).
    mock.state.docs[0]!.content = body("Doc forty-two updated");
    mock.state.docs[0]!.modified = "2024-07-02T10:00:00Z";
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri420, 500).map((record) => record.id).sort()).toEqual(
      before420.map((record) => record.id).sort(),
    );

    // Delete 42: 420 must keep 100% of its chunks and stay recallable.
    mock.state.docs = mock.state.docs.filter((entry) => entry.id !== 42);
    const deleted = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(deleted.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, `paperless://${host}/documents/42`, 500)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri420, 500).map((record) => record.id).sort()).toEqual(
      before420.map((record) => record.id).sort(),
    );
    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "Doc four-twenty unique marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("Doc four-twenty"))).toBe(true);
  });

  test("storagePathIds filters documents upstream", async () => {
    const mock = startMock({
      docs: [
        doc({ id: 1, title: "In path 7", storage_path: 7, content: "path seven marker" }),
        doc({ id: 2, title: "In path 8", storage_path: 8, content: "path eight marker" }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, storagePathIds: [7] });
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual(["1"]);
    expect(
      mock.state.requests.some((url) => url.includes("storage_path__id__in=7")),
    ).toBe(true);
  });

  test("a changed document replaces its previous chunks", async () => {
    const mock = startMock({
      docs: [doc({ id: 1, title: "Note", content: "old paperless marker text" })],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const uri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/1`;
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, uri, 50)
        .some((record) => record.content?.includes("old paperless marker")),
    ).toBe(true);

    mock.state.docs[0]!.content = "new paperless marker text";
    mock.state.docs[0]!.modified = "2024-04-01T10:00:00Z";
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.some((record) => record.content?.includes("old paperless marker"))).toBe(false);
    expect(records.some((record) => record.content?.includes("new paperless marker"))).toBe(true);
  });

  test("a document deleted upstream is retracted by the id reconciliation sweep", async () => {
    const mock = startMock({
      docs: [
        doc({ id: 1, title: "Keep", content: "keep paperless content" }),
        doc({ id: 2, title: "Remove", content: "remove paperless content" }),
      ],
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const removedUri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/2`;
    expect(harness.engine.listEvidenceBySource(harness.scopeId, removedUri, 50).length).toBeGreaterThan(0);

    mock.state.docs = mock.state.docs.filter((entry) => entry.id !== 2);
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, removedUri, 50)).toHaveLength(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual(["1"]);
  });

  test("taxonomy lookups fail open (403) and still ingest documents", async () => {
    const mock = startMock({
      docs: [doc({ id: 1, title: "Tagless", tags: [3], correspondent: 1, document_type: 10 })],
      denyLookups: true,
    });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl });
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    const uri = `paperless://127.0.0.1:${new URL(mock.baseUrl).port}/documents/1`;
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    // Names fall back to ids instead of failing the sync.
    expect(records[0]?.content).toContain("Tags: 3");
  });

  test("a rejected token fails the sync with a scrubbed error", async () => {
    const mock = startMock({ docs: [doc({ id: 1 })] });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl }, { token: "revoked-token-value" });
    // Server expects `good-token`; the source stores a revoked token.
    let error: unknown;
    try {
      await syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toContain("rejected the API token");
    expect((error as Error).message).not.toContain("revoked-token-value");
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).not.toContain("revoked-token-value");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
  });

  test("abort mid-sync unlocks immediately and keeps the cursor", async () => {
    const docs = Array.from({ length: 10 }, (_value, index) =>
      doc({ id: index + 1, title: `Doc ${index + 1}`, modified: `2024-05-0${(index % 9) + 1}T10:00:00Z` }),
    );
    const mock = startMock({ docs, delayMs: 40 });
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, pageSize: 1 });
    const controller = new AbortController();
    const running = syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
      signal: controller.signal,
    });
    await waitFor(() => isConnectorSyncActive(harness.source.id));
    await waitFor(() => mock.state.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toBe("Sync aborted");
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({});
    expect(abortConnectorSync(harness.source.id, harness.store)).toBe(false);
  });
});
