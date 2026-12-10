/**
 * Wave 31 Slice 31G-2 — connector end-to-end suite (Paperless-ngx).
 *
 * Every assertion below runs through the *real product surfaces*:
 *
 *   - a real `Bun.serve` mock **Paperless-ngx** instance on `127.0.0.1:0` that
 *     implements the slice of the REST API the connector uses (strict
 *     `Authorization: Token <token>`, correspondents / document types / tags
 *     lookups, `/api/documents/` with `page_size` + `page` + `ordering=modified`
 *     + `modified__gt` + `tags__id__in` + `correspondent__id__in` +
 *     `document_type__id__in` + `storage_path__id__in` + `fields=id`, realistic
 *     absolute `next`/`previous` pagination URLs), with live upstream mutation
 *     (add / retag / delete / untag) and a slow mode used for abort;
 *   - a real live Cortex v2 HTTP daemon (`createCortexHttpServer` on
 *     `127.0.0.1:0`) with its own isolated SQLite database under
 *     `/tmp/opencode/cortex-connectors-e2e-<uuid>`.
 *
 * Nothing touches the internet: the mock is bound to loopback, the daemon's
 * default hash embedder is CPU-only, and no builder LLM is configured.
 *
 * One note on `validAt`: `/v1/recall` proves bi-temporal fidelity behaviourally
 * (an `asOfValid` before the upstream creation date excludes the document,
 * after it includes it), and `/v1/evidence/by-source` exposes the recorded
 * `validAt` epoch milliseconds itself. `/v1/documents?sourceType=paperless-ngx`
 * proves the documents are classified as the connector's own source type.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "@mocaos/cortex";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixture constants
// ---------------------------------------------------------------------------

const RUN_DIR = join("/tmp/opencode", `cortex-connectors-e2e-${randomUUID()}`);
const DATA_DIR = join(RUN_DIR, "daemon-data");
const DB_PATH = join(RUN_DIR, "connectors.sqlite");

const ADMIN_KEY = "cortex_connectors_e2e_admin_key";
/** Read-only Paperless-ngx token the mock accepts. */
const PAPERLESS_TOKEN = "paperless-e2e-token-7c1f9a4e2b";
/** Token the mock rejects with HTTP 401. */
const BAD_TOKEN = "paperless-e2e-revoked-token-1d0b93f5";

const SCOPE = DEFAULT_PRIVATE_SCOPE_ID;
const ENTITY_PATH = "/v1/sources/connectors";
const PARAGRAPH_MARKERS = Array.from({ length: 7 }, (_value, index) => `Paragraph ${index + 1} marker`);

/** One paragraph of the multi-chunk document: long enough to stay a section. */
function invoiceParagraph(index: number): string {
  const filler = "invoice body text kept across retags. ".repeat(30);
  return `Paragraph ${index} marker: beryllium ledger line ${index}. ${filler}`.trim();
}

const LONG_INVOICE_BODY = Array.from({ length: 7 }, (_value, index) => invoiceParagraph(index + 1)).join(
  "\n\n",
);

// ---------------------------------------------------------------------------
// Mock Paperless-ngx
// ---------------------------------------------------------------------------

interface MockDoc {
  id: number;
  title: string;
  content: string;
  modified: string;
  created: string;
  created_date: string;
  added: string;
  correspondent: number | null;
  document_type: number | null;
  storage_path: number | null;
  tags: number[];
  archive_serial_number: number | null;
}

/** One received request, so tests can assert the exact query the connector sent. */
interface MockRequest {
  url: string;
  pathname: string;
  query: URLSearchParams;
  authorization: string;
}

interface MockState {
  docs: MockDoc[];
  correspondents: Array<{ id: number; name: string }>;
  documentTypes: Array<{ id: number; name: string }>;
  tags: Array<{ id: number; name: string }>;
  token: string;
  /** Per-request latency: `> 0` simulates a slow upstream (abort testing). */
  slowMs: number;
  requests: MockRequest[];
  /** How many absolute `next` links the mock handed out. */
  nextUrls: number;
}

interface MockPaperless {
  state: MockState;
  baseUrl: string;
  /** `127.0.0.1:<port>` — the authority a `paperless://` source URI carries. */
  host: string;
  close: () => void;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Paperless-shaped page envelope with absolute `next`/`previous` URLs. */
function paginate(
  url: URL,
  items: unknown[],
  state: MockState,
): { count: number; next: string | null; previous: string | null; results: unknown[] } {
  const rawSize = Number(url.searchParams.get("page_size") ?? "100");
  const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 100;
  const rawPage = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  const start = (page - 1) * pageSize;
  const results = items.slice(start, start + pageSize);

  const link = (target: number): string => {
    const params = new URLSearchParams(url.searchParams);
    params.set("page", String(target));
    return `${url.origin}${url.pathname}?${params.toString()}`;
  };
  const hasNext = start + pageSize < items.length;
  if (hasNext) state.nextUrls += 1;
  return {
    count: items.length,
    next: hasNext ? link(page + 1) : null,
    previous: page > 1 ? link(page - 1) : null,
    results,
  };
}

function parseIdFilter(value: string | null): number[] | undefined {
  if (value === null || value.length === 0) return undefined;
  const ids = value
    .split(",")
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isFinite(entry));
  return ids.length > 0 ? ids : undefined;
}

/** Apply the document filters the connector can send, then order by `modified`. */
function filterDocs(docs: readonly MockDoc[], url: URL): MockDoc[] {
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
  const ordering = url.searchParams.get("ordering");
  if (ordering === "modified" || ordering === "-modified") {
    const direction = ordering.startsWith("-") ? -1 : 1;
    filtered.sort((a, b) => direction * (Date.parse(a.modified) - Date.parse(b.modified)));
  }
  return filtered;
}

function baseDoc(id: number, overrides: Partial<MockDoc> = {}): MockDoc {
  return {
    id,
    title: `Document ${id}`,
    content: `Body of document ${id}.`,
    modified: "2024-01-01T10:00:00Z",
    created: "2024-01-01T08:00:00Z",
    created_date: "2024-01-01",
    added: "2024-01-01T09:00:00Z",
    correspondent: null,
    document_type: null,
    storage_path: null,
    tags: [],
    archive_serial_number: null,
    ...overrides,
  };
}

function startMockPaperless(docs: MockDoc[]): MockPaperless {
  const state: MockState = {
    docs,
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
    token: PAPERLESS_TOKEN,
    slowMs: 0,
    requests: [],
    nextUrls: 0,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "";
      state.requests.push({
        url: request.url,
        pathname: url.pathname,
        query: new URLSearchParams(url.searchParams),
        authorization,
      });
      if (state.slowMs > 0) await Bun.sleep(state.slowMs);

      // Strict Paperless auth: `Token <token>` or 401. Anything else (missing,
      // `Bearer`, wrong token) is rejected, never silently accepted.
      if (authorization !== `Token ${state.token}`) {
        return jsonResponse({ detail: "Invalid token." }, 401);
      }

      if (url.pathname === "/api/correspondents/") {
        return jsonResponse(paginate(url, state.correspondents, state));
      }
      if (url.pathname === "/api/document_types/") {
        return jsonResponse(
          paginate(url, state.documentTypes.map((entry) => ({ ...entry, slug: entry.name.toLowerCase() })), state),
        );
      }
      if (url.pathname === "/api/tags/") {
        return jsonResponse(paginate(url, state.tags, state));
      }
      if (url.pathname === "/api/documents/") {
        const matching = filterDocs(state.docs, url);
        if (url.searchParams.get("fields") === "id") {
          return jsonResponse(
            paginate(url, matching.map((doc) => ({ id: doc.id })), state),
          );
        }
        return jsonResponse(paginate(url, matching, state));
      }
      return jsonResponse({ detail: "Not found." }, 404);
    },
  });

  const port = server.port;
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    close: () => {
      server.stop(true);
    },
  };
}

// ---------------------------------------------------------------------------
// Hermetic daemon + HTTP helpers
// ---------------------------------------------------------------------------

interface Daemon {
  engine: CortexEngine;
  server: CortexHttpServer;
  baseUrl: string;
  dbPath: string;
}

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Json;
}

async function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  init: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const requestInit: RequestInit = { method, headers };
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    requestInit.body = JSON.stringify(init.body);
  }
  if (init.signal) requestInit.signal = init.signal;
  const response = await fetch(`${baseUrl}${path}`, requestInit);
  const text = await response.text();
  let json: Json = {};
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

let mock: MockPaperless;
let daemon: Daemon;
/** Admin-authenticated call to the live daemon. */
let api: (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<HttpResult>;

let sourceId = "";
let uri7 = "";
let uri42 = "";
let uri420 = "";
let uri100 = "";
let uri88 = "";
let validAt7 = 0;
/** Evidence ids of document 7 / 420, for chunk-retention proofs. */
let chunkIds7: string[] = [];
let chunkIds420: string[] = [];

async function evidenceBySource(sourceUri: string): Promise<Json[]> {
  const response = await api(
    "GET",
    `/v1/evidence/by-source?scope=${encodeURIComponent(SCOPE)}&sourceUri=${encodeURIComponent(
      sourceUri,
    )}&limit=500`,
  );
  expect(response.status).toBe(200);
  return (response.json.items ?? []) as Json[];
}

async function recallBody(query: string, extra: Json = {}): Promise<Json> {
  const response = await api("POST", "/v1/recall", {
    scope: SCOPE,
    query,
    k: 8,
    maxTokens: 100_000,
    ...extra,
  });
  expect(response.status).toBe(200);
  return response.json;
}

async function recallItems(query: string, extra: Json = {}): Promise<Json[]> {
  const body = await recallBody(query, extra);
  return (body.items ?? []) as Json[];
}

function requireDoc(id: number): MockDoc {
  const found = mock.state.docs.find((doc) => doc.id === id);
  if (!found) throw new Error(`mock Paperless document ${id} is missing`);
  return found;
}

function chunkIds(records: readonly Json[]): string[] {
  return records.map((record) => String(record.id)).sort();
}

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });

  mock = startMockPaperless([
    baseDoc(7, {
      title: "Long invoice",
      content: LONG_INVOICE_BODY,
      created: "2024-06-01T08:00:00Z",
      created_date: "2024-06-01",
      added: "2024-06-01T09:00:00Z",
      modified: "2024-06-01T10:00:00Z",
      correspondent: 1,
      document_type: 10,
      tags: [3],
      archive_serial_number: 7,
    }),
    baseDoc(42, {
      title: "Quartzite filing",
      content: "Quartzite-42 filing: the quartzite ledger is closed.",
      created: "2024-07-01T08:00:00Z",
      created_date: "2024-07-01",
      added: "2024-07-01T09:00:00Z",
      modified: "2024-07-01T10:00:00Z",
      correspondent: 2,
      document_type: 11,
      tags: [3],
    }),
    baseDoc(100, {
      title: "Cobalt memo",
      content: "Cobalt bloom memo: cobaltbloom is the marker of this note.",
      created: "2024-07-01T10:00:00Z",
      created_date: "2024-07-01",
      added: "2024-07-01T11:00:00Z",
      modified: "2024-07-01T12:00:00Z",
      correspondent: 1,
      tags: [3],
    }),
    baseDoc(420, {
      title: "Wolframite filing",
      content: "Wolframite-420 filing: the wolframite ledger stays open.",
      created: "2024-07-02T08:00:00Z",
      created_date: "2024-07-02",
      added: "2024-07-02T09:00:00Z",
      modified: "2024-07-02T10:00:00Z",
      correspondent: 2,
      document_type: 11,
      tags: [3],
    }),
    // Tagged only `archive` (4): excluded by the source's `tagIds: [3]` filter.
    // It is the only document with a storage path, so the filtered-source test
    // below can prove every id filter the connector sends.
    baseDoc(200, {
      title: "Archive only",
      content: "This document carries the archive tag but not finance.",
      created: "2024-07-04T08:00:00Z",
      created_date: "2024-07-04",
      modified: "2024-07-04T10:00:00Z",
      correspondent: 1,
      document_type: 10,
      storage_path: 2,
      tags: [4],
    }),
  ]);

  const engine = new CortexEngine({ dbPath: DB_PATH });
  const signer = generateKeypair("human:connectors-e2e", "human");
  engine.registerPrincipal(signer);

  const server = createCortexHttpServer(engine, signer, {
    apiKey: ADMIN_KEY,
    defaultScopeId: SCOPE,
    dataDir: DATA_DIR,
    port: 0,
    host: "127.0.0.1",
  });
  const info = await server.listen(0, "127.0.0.1");
  daemon = { engine, server, baseUrl: info.url, dbPath: DB_PATH };

  api = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    httpRequest(daemon.baseUrl, method, path, {
      ...(body !== undefined ? { body } : {}),
      headers: { "x-api-key": ADMIN_KEY, ...(headers ?? {}) },
    });

  uri7 = `paperless://${mock.host}/documents/7`;
  uri42 = `paperless://${mock.host}/documents/42`;
  uri420 = `paperless://${mock.host}/documents/420`;
  uri100 = `paperless://${mock.host}/documents/100`;
  uri88 = `paperless://${mock.host}/documents/88`;
  validAt7 = Date.parse("2024-06-01T00:00:00Z");
}, 60_000);

afterAll(async () => {
  try {
    daemon.server.server.closeAllConnections?.();
    await daemon.server.close().catch(() => undefined);
  } catch {
    /* daemon already closed */
  }
  try {
    daemon.engine.close();
  } catch {
    /* engine already closed */
  }
  try {
    mock.close();
  } catch {
    /* mock already stopped */
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1 — dynamic plugin discovery (`GET /v1/connectors`)
// ---------------------------------------------------------------------------

describe("Cortex v2 connector E2E — Paperless-ngx", () => {
  test("discovers the paperless-ngx plugin with the complete config schema", async () => {
    const discovered = await api("GET", "/v1/connectors");
    expect(discovered.status).toBe(200);
    expect(discovered.json.success).toBe(true);

    const plugins = discovered.json.plugins as Json[];
    expect(Array.isArray(plugins)).toBe(true);
    const paperless = plugins.find((plugin) => plugin.id === "paperless-ngx");
    expect(paperless).toBeDefined();
    expect(paperless?.label).toBe("Paperless-ngx");
    expect(String(paperless?.description ?? "").length).toBeGreaterThan(20);

    // The schema is what drives the generic `/ui` form: every field carries the
    // key, label and type the form renderer needs — no per-connector UI code.
    const schema = (paperless?.configSchema ?? []) as Json[];
    expect(schema.map((field) => field.key)).toEqual([
      "baseUrl",
      "token",
      "tagIds",
      "correspondentIds",
      "documentTypeIds",
      "storagePathIds",
    ]);
    for (const field of schema) {
      expect(typeof field.key).toBe("string");
      expect(typeof field.label).toBe("string");
      expect(["text", "url", "secret", "number", "boolean", "csv"]).toContain(field.type);
    }
    const baseUrlField = schema.find((field) => field.key === "baseUrl");
    expect(baseUrlField?.type).toBe("url");
    expect(baseUrlField?.required).toBe(true);
    expect(String(baseUrlField?.description ?? "")).toContain("/api");

    const tokenField = schema.find((field) => field.key === "token");
    expect(tokenField?.type).toBe("secret");
    expect(tokenField?.required).toBe(true);

    const tagField = schema.find((field) => field.key === "tagIds");
    expect(tagField?.type).toBe("csv");
    expect(tagField?.required).toBeUndefined();

    // Discovery is metadata only: no credential can travel in it.
    expect(discovered.text).not.toContain(PAPERLESS_TOKEN);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 2 — credential verify (read-only token, 403 on a bad one, secrets only)
  // -------------------------------------------------------------------------

  test("verifies a read-only token, maps a bad token to 403 and rejects a token in config", async () => {
    const config = { baseUrl: mock.baseUrl };

    const valid = await api("POST", "/v1/connectors/paperless-ngx/verify", {
      config,
      secrets: { token: PAPERLESS_TOKEN },
    });
    expect(valid.status).toBe(200);
    expect(valid.json.ok).toBe(true);
    expect(String(valid.json.message)).toContain("Connected to Paperless-ngx");
    expect(valid.text).not.toContain(PAPERLESS_TOKEN);
    // Verify is one cheap authenticated read, exactly as Paperless expects.
    const probe = mock.state.requests.find(
      (entry) =>
        entry.pathname === "/api/documents/" &&
        entry.authorization === `Token ${PAPERLESS_TOKEN}`,
    );
    expect(probe?.query.get("page_size")).toBe("1");

    const rejectedToken = await api("POST", "/v1/connectors/paperless-ngx/verify", {
      config,
      secrets: { token: BAD_TOKEN },
    });
    // A rejected upstream credential must never surface as HTTP 401 (that would
    // log an operator out of their browser session).
    expect(rejectedToken.status).toBe(403);
    expect(rejectedToken.status).not.toBe(401);
    expect(rejectedToken.json.success).toBe(false);
    expect(rejectedToken.json.ok).toBe(false);
    expect(rejectedToken.json.error?.code).toBe("connector_auth_failed");
    expect(String(rejectedToken.json.error?.message ?? "")).toContain("rejected the API token");
    expect(rejectedToken.text).not.toContain(BAD_TOKEN);
    expect(rejectedToken.text).not.toContain("Token " + BAD_TOKEN);

    // The mock really used strict `Authorization: Token <token>` auth.
    const rejected = mock.state.requests.find(
      (entry) =>
        entry.pathname === "/api/documents/" && entry.authorization === `Token ${BAD_TOKEN}`,
    );
    expect(rejected).toBeDefined();

    // A secret in `config` is a caller error (400) and is never echoed back.
    const smuggled = await api("POST", "/v1/connectors/paperless-ngx/verify", {
      config: { baseUrl: mock.baseUrl, token: PAPERLESS_TOKEN },
      secrets: {},
    });
    expect(smuggled.status).toBe(400);
    expect(smuggled.json.success).toBe(false);
    expect(String(smuggled.json.error ?? "")).toContain("secrets");
    expect(smuggled.text).not.toContain(PAPERLESS_TOKEN);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 3 — create the source (encrypted at rest, never echoed) + initial sync
  // -------------------------------------------------------------------------

  test("creates the source with encrypted secrets only — never in responses or SQLite", async () => {
    const created = await api("POST", ENTITY_PATH, {
      pluginId: "paperless-ngx",
      scope: SCOPE,
      name: "Paperless E2E",
      config: { baseUrl: mock.baseUrl, pageSize: 3, tagIds: [3] },
      secrets: { token: PAPERLESS_TOKEN },
    });
    expect(created.status).toBe(201);
    expect(created.json.success).toBe(true);

    const source = created.json.source as Json;
    expect(typeof source.id).toBe("string");
    sourceId = String(source.id);
    expect(source.pluginId).toBe("paperless-ngx");
    expect(source.scopeId).toBe(SCOPE);
    expect(source.name).toBe("Paperless E2E");
    expect(source.config.baseUrl).toBe(mock.baseUrl);
    expect(source.config.pageSize).toBe(3);
    expect(source.config.tagIds).toEqual([3]);
    expect(source.hasSecrets).toBe(true);
    expect(source.secretKeys).toEqual(["token"]);
    expect(source.lastStatus).toBe("idle");
    expect(source.documentCount).toBe(0);
    expect(source.config.token).toBeUndefined();
    expect(source).not.toHaveProperty("secrets");
    expect(source).not.toHaveProperty("secretsCiphertext");

    // The response never carries the plaintext token or any ciphertext column.
    expect(created.text).not.toContain(PAPERLESS_TOKEN);
    expect(created.text).not.toContain("ciphertext");
    expect(created.text).not.toContain("secrets_iv");
    expect(created.text).not.toContain("secrets_tag");

    const listed = await api("GET", `${ENTITY_PATH}?pluginId=paperless-ngx&scope=${encodeURIComponent(SCOPE)}`);
    expect(listed.status).toBe(200);
    expect((listed.json.sources as Json[]).map((entry) => entry.id)).toContain(sourceId);
    expect(listed.text).not.toContain(PAPERLESS_TOKEN);

    // Open SQLite directly: the plaintext token lives in no column at all.
    const db = new Database(daemon.dbPath, { readonly: true });
    try {
      const rows = db.prepare("SELECT * FROM connector_sources").all() as Json[];
      expect(rows.length).toBe(1);
      const row = rows[0] as Json;
      expect(row.id).toBe(sourceId);
      expect(row.plugin_id).toBe("paperless-ngx");
      expect(row.secret_keys_json).toBe('["token"]');
      expect(typeof row.secrets_ciphertext).toBe("string");
      expect(String(row.secrets_ciphertext).length).toBeGreaterThan(20);
      expect(String(row.secrets_iv).length).toBeGreaterThan(0);
      expect(String(row.secrets_tag).length).toBeGreaterThan(0);
      expect(String(row.config_json)).toContain(mock.baseUrl);
      expect(String(row.config_json)).not.toContain(PAPERLESS_TOKEN);
      for (const [column, value] of Object.entries(row)) {
        expect(`${column}:${String(value ?? "").includes(PAPERLESS_TOKEN)}`).toBe(`${column}:false`);
      }
    } finally {
      db.close();
    }
  }, 30_000);

  test("ingests multi-page documents as structured, bi-temporally valid evidence", async () => {
    const sync = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(sync.status).toBe(200);
    expect(sync.json.success).toBe(true);

    const result = sync.json.result as Json;
    // Four documents match the `tagIds: [3]` filter (200 carries only tag 4).
    expect(result.itemsUpserted).toBe(4);
    expect(result.itemsSkipped).toBe(0);
    expect(result.itemsDeleted).toBe(0);
    expect(result.itemsBlocked).toBe(0);
    expect(Number(result.evidenceCount)).toBeGreaterThanOrEqual(10);
    expect(result.pluginId).toBe("paperless-ngx");
    expect(result.scopeId).toBe(SCOPE);

    const source = sync.json.source as Json;
    expect(source.lastStatus).toBe("ok");
    expect(source.documentCount).toBe(4);
    expect(sync.text).not.toContain(PAPERLESS_TOKEN);

    // The connector really paged through `/api/documents/` with the documented
    // query shape, following the mock's absolute `next` links.
    const documentRequests = mock.state.requests.filter(
      (entry) => entry.pathname === "/api/documents/",
    );
    expect(documentRequests.some((entry) => entry.query.get("page_size") === "3")).toBe(true);
    expect(documentRequests.some((entry) => entry.query.get("page") === "2")).toBe(true);
    expect(documentRequests.some((entry) => entry.query.get("ordering") === "modified")).toBe(true);
    expect(documentRequests.some((entry) => entry.query.get("tags__id__in") === "3")).toBe(true);
    expect(documentRequests.some((entry) => entry.query.get("fields") === "id")).toBe(true);
    expect(mock.state.nextUrls).toBeGreaterThan(0);

    // The multi-chunk document: 7+ structural chunks, each keeping the
    // contextual Markdown header and every section marker.
    const chunks7 = await evidenceBySource(uri7);
    expect(chunks7.length).toBeGreaterThanOrEqual(7);
    chunkIds7 = chunkIds(chunks7);

    const headerChunk = chunks7.find((chunk) => String(chunk.content ?? "").includes("# Long invoice"));
    expect(headerChunk).toBeDefined();
    const header = String(headerChunk?.content ?? "");
    expect(header).toContain("Correspondent: Acme GmbH");
    expect(header).toContain("Type: Invoice");
    expect(header).toContain("Tags: finance");
    expect(header).toContain("Date: 2024-06-01");
    expect(headerChunk?.sourceClass).toBe("paperless-ngx");
    expect(headerChunk?.validAt).toBe(validAt7);
    expect(headerChunk?.status).toBe("active");
    expect(headerChunk?.sourceUri).toBe(uri7);

    for (const marker of PARAGRAPH_MARKERS) {
      expect(chunks7.some((chunk) => String(chunk.content ?? "").includes(marker))).toBe(true);
    }

    // Adjacent ids 42 and 420 are both ingested, independently.
    expect((await evidenceBySource(uri42)).length).toBeGreaterThan(0);
    const chunks420 = await evidenceBySource(uri420);
    expect(chunks420.length).toBeGreaterThan(0);
    chunkIds420 = chunkIds(chunks420);
    // The filtered document (tag 4 only) never entered the corpus.
    expect(await evidenceBySource(`paperless://${mock.host}/documents/200`)).toHaveLength(0);

    // `/v1/recall` returns the structured header with an untrusted-data marker.
    const recall = await recallItems("Long invoice");
    const recalledHeader = recall.find((item) => item.sourceUri === uri7);
    expect(recalledHeader).toBeDefined();
    expect(String(recalledHeader?.content ?? "")).toContain("# Long invoice");
    expect(String(recalledHeader?.content ?? "")).toContain("Correspondent: Acme GmbH");
    expect(String(recalledHeader?.content ?? "")).toContain("Type: Invoice");
    expect(String(recalledHeader?.content ?? "")).toContain("Tags: finance");
    expect(recalledHeader?.instruction).toBe(false);

    // Bi-temporal fidelity: the upstream `created_date` is the validity instant,
    // so an `asOfValid` before it excludes the document and one after includes it.
    const beforeValidity = await recallItems("beryllium", { asOfValid: "2020-01-01T00:00:00.000Z" });
    expect(beforeValidity.some((item) => item.sourceUri === uri7)).toBe(false);
    expect(beforeValidity.some((item) => String(item.content ?? "").includes("beryllium"))).toBe(
      false,
    );
    const afterValidity = await recallItems("beryllium", { asOfValid: "2025-01-01T00:00:00.000Z" });
    expect(afterValidity.some((item) => item.sourceUri === uri7)).toBe(true);
    expect(
      afterValidity.some(
        (item) => item.sourceUri === uri7 && String(item.content ?? "").includes("beryllium"),
      ),
    ).toBe(true);

    // `/v1/documents?sourceType=paperless-ngx` classifies the ingress.
    const documents = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(SCOPE)}&sourceType=paperless-ngx&limit=50`,
    );
    expect(documents.status).toBe(200);
    expect(documents.json.total).toBe(4);
    const summaries = documents.json.documents as Json[];
    const summary7 = summaries.find((entry) => entry.sourceUri === uri7);
    expect(summary7).toBeDefined();
    expect(summary7?.sourceType).toBe("paperless-ngx");
    expect(summary7?.title).toBe("Long invoice");
    expect(summary7?.chunkCount).toBe(chunks7.length);
    expect(summaries.some((entry) => entry.sourceUri === uri420)).toBe(true);
    expect(summaries.some((entry) => entry.sourceUri === uri42)).toBe(true);

    const otherType = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(SCOPE)}&sourceType=github&limit=50`,
    );
    expect(otherType.status).toBe(200);
    expect(otherType.json.total).toBe(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 4 — incremental skip + multi-chunk tag update (modified__gt)
  // -------------------------------------------------------------------------

  test("re-sync of unchanged content skips instead of re-ingesting, and never regresses", async () => {
    // Paperless bumps `modified` when it re-indexes a document; the canonical
    // content hash is unchanged, so the engine must skip it before chunking.
    requireDoc(420).modified = "2024-07-02T12:00:00Z";

    const resync = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(resync.status).toBe(200);
    const result = resync.json.result as Json;
    expect(result.itemsUpserted).toBe(0);
    expect(result.itemsSkipped).toBe(1);
    expect(result.itemsDeleted).toBe(0);
    expect(result.itemsBlocked).toBe(0);
    expect(result.evidenceCount).toBe(0);
    expect((resync.json.source as Json).documentCount).toBe(4);

    // The skip is incremental: `modified__gt` carried the previous watermark.
    const incremental = mock.state.requests.filter(
      (entry) => entry.pathname === "/api/documents/" && entry.query.get("modified__gt") !== null,
    );
    expect(incremental.length).toBeGreaterThan(0);
    expect(
      incremental.some((entry) => entry.query.get("modified__gt") === "2024-07-02T10:00:00Z"),
    ).toBe(true);

    // Nothing was rewritten: document 420 keeps exactly the same chunks.
    expect(chunkIds(await evidenceBySource(uri420))).toEqual(chunkIds420);

    // A second run with no upstream change at all reads zero documents.
    const idle = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(idle.status).toBe(200);
    const idleResult = idle.json.result as Json;
    expect(idleResult.itemsUpserted).toBe(0);
    expect(idleResult.itemsSkipped).toBe(0);
    expect(idleResult.itemsDeleted).toBe(0);
    expect(idleResult.evidenceCount).toBe(0);
    expect((idle.json.source as Json).lastStatus).toBe("ok");
  }, 120_000);

  test("a document added upstream and a tag update both ingest incrementally, retaining all 7 chunks", async () => {
    // Upstream moves between syncs: one brand-new document and one retagged,
    // already-ingested multi-chunk document.
    mock.state.docs.push(
      baseDoc(88, {
        title: "New arrival",
        content: "Sodalite arrival note: the sodalite parcel is registered.",
        created: "2024-07-05T08:00:00Z",
        created_date: "2024-07-05",
        added: "2024-07-05T08:30:00Z",
        modified: "2024-07-05T09:00:00Z",
        correspondent: 1,
        document_type: 10,
        tags: [3],
      }),
    );
    const target = requireDoc(7);
    target.tags = [3, 4];
    target.modified = "2024-07-05T10:00:00Z";

    const resync = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(resync.status).toBe(200);
    const result = resync.json.result as Json;
    expect(result.itemsUpserted).toBe(2);
    expect(result.itemsSkipped).toBe(0);
    expect(result.itemsDeleted).toBe(0);
    // Metadata-only change: no chunk may be blocked by a stale value tombstone.
    expect(result.itemsBlocked).toBe(0);
    expect((resync.json.source as Json).lastStatus).toBe("ok");
    expect((resync.json.source as Json).documentCount).toBe(5);

    // The incremental query used the previous watermark, not a full re-read.
    const incremental = mock.state.requests.filter(
      (entry) => entry.pathname === "/api/documents/" && entry.query.get("modified__gt") !== null,
    );
    expect(
      incremental.some((entry) => entry.query.get("modified__gt") === "2024-07-02T12:00:00Z"),
    ).toBe(true);

    // The newly added document landed as first-class evidence.
    const newChunks = await evidenceBySource(uri88);
    expect(newChunks.length).toBeGreaterThan(0);
    expect(String(newChunks[0]?.content ?? "")).toContain("# New arrival");
    expect(String(newChunks[0]?.content ?? "")).toContain("Correspondent: Acme GmbH");
    expect(String(newChunks[0]?.content ?? "")).toContain("Date: 2024-07-05");
    expect(newChunks[0]?.validAt).toBe(Date.parse("2024-07-05T00:00:00Z"));

    const chunks = await evidenceBySource(uri7);
    expect(chunks.length).toBe(chunkIds7.length);
    expect(chunks.length).toBeGreaterThanOrEqual(7);

    // Every section survived the metadata update.
    for (const marker of PARAGRAPH_MARKERS) {
      expect(chunks.some((chunk) => String(chunk.content ?? "").includes(marker))).toBe(true);
    }
    expect(
      chunks.some((chunk) => String(chunk.content ?? "").includes("Tags: finance, archive")),
    ).toBe(true);
    expect(
      chunks.some((chunk) => String(chunk.content ?? "").includes("Tags: finance ·")),
    ).toBe(false);

    // The new tag is searchable through recall.
    const tagRecall = await recallItems("archive beryllium");
    expect(
      tagRecall.some(
        (item) =>
          item.sourceUri === uri7 && String(item.content ?? "").includes("Tags: finance, archive"),
      ),
    ).toBe(true);

    // And each of the 7 sections is still recallable end-to-end.
    for (const marker of PARAGRAPH_MARKERS) {
      const items = await recallItems(marker);
      expect(
        items.some(
          (item) => item.sourceUri === uri7 && String(item.content ?? "").includes(marker),
        ),
      ).toBe(true);
    }

    // The header chunk legitimately changed id (its text now names the new
    // tag); every later phase must leave this post-retag set untouched.
    chunkIds7 = chunkIds(chunks);
  }, 180_000);

  // -------------------------------------------------------------------------
  // 5 — exact deletion + untag retraction (adjacent id safety)
  // -------------------------------------------------------------------------

  test("deleting document 42 and untagging a filtered document retract exactly, sparing 420", async () => {
    expect(chunkIds420.length).toBeGreaterThan(0);
    const idsBefore = chunkIds(await evidenceBySource(uri420));
    expect(idsBefore).toEqual(chunkIds420);

    mock.state.docs = mock.state.docs.filter((doc) => doc.id !== 42);
    const untagged = requireDoc(100);
    untagged.tags = [];
    untagged.modified = "2024-07-06T10:00:00Z";

    const resync = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(resync.status).toBe(200);
    const result = resync.json.result as Json;
    expect(result.itemsDeleted).toBe(2);
    expect(result.itemsUpserted).toBe(0);
    expect(result.itemsBlocked).toBe(0);
    expect((resync.json.source as Json).documentCount).toBe(3);

    // Both removed documents are fully retracted — zero active chunks.
    expect(await evidenceBySource(uri42)).toHaveLength(0);
    expect(await evidenceBySource(uri100)).toHaveLength(0);

    // Zero stale recall hits: the erased text and URIs never surface again.
    const deletedRecall = await recallItems("quartzite");
    expect(deletedRecall.some((item) => item.sourceUri === uri42)).toBe(false);
    expect(deletedRecall.some((item) => String(item.content ?? "").includes("quartzite"))).toBe(
      false,
    );
    const untaggedRecall = await recallItems("cobaltbloom");
    expect(untaggedRecall.some((item) => item.sourceUri === uri100)).toBe(false);
    expect(
      untaggedRecall.some((item) => String(item.content ?? "").includes("cobaltbloom")),
    ).toBe(false);

    // Adjacent id safety: `documents/42` never clobbers `documents/420`.
    const idsAfter = chunkIds(await evidenceBySource(uri420));
    expect(idsAfter).toEqual(idsBefore);
    expect(chunkIds(await evidenceBySource(uri7))).toEqual(chunkIds7);
    const survivor = await recallItems("wolframite");
    expect(
      survivor.some(
        (item) =>
          item.sourceUri === uri420 && String(item.content ?? "").includes("wolframite"),
      ),
    ).toBe(true);

    const documents = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(SCOPE)}&sourceType=paperless-ngx&limit=50`,
    );
    expect(documents.status).toBe(200);
    expect(documents.json.total).toBe(3);
    const uris = (documents.json.documents as Json[]).map((entry) => entry.sourceUri);
    expect(uris).toContain(uri420);
    expect(uris).toContain(uri7);
    expect(uris).toContain(uri88);
    expect(uris).not.toContain(uri42);
    expect(uris).not.toContain(uri100);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 6 — abort / unlock mid-sync, then an immediate successful retry
  // -------------------------------------------------------------------------

  test("aborts a slow sync, unlocks immediately and lets an immediate retry succeed", async () => {
    const requestsBefore = mock.state.requests.length;
    mock.state.slowMs = 400;

    try {
      const syncPromise = api("POST", `${ENTITY_PATH}/${sourceId}/sync`);

      await waitFor(
        async () => {
          if (mock.state.requests.length <= requestsBefore) return false;
          const status = await api("GET", `${ENTITY_PATH}/${sourceId}`);
          return (status.json.source as Json)?.lastStatus === "syncing";
        },
        "an in-flight connector sync",
      );

      const abortStarted = Date.now();
      const abort = await api("POST", `${ENTITY_PATH}/${sourceId}/abort`);
      const abortElapsed = Date.now() - abortStarted;
      expect(abort.status).toBe(200);
      expect(abort.json.success).toBe(true);
      expect(abort.json.aborted).toBe(true);
      // The lock is released synchronously: the row is already `error`.
      const abortedSource = abort.json.source as Json;
      expect(abortedSource.lastStatus).toBe("error");
      expect(abortedSource.lastError).toBe("Sync aborted");
      // Immediate, not "after the stuck request timed out".
      expect(abortElapsed).toBeLessThan(3_000);

      const outcome = await syncPromise;
      expect(outcome.status).toBe(409);
      expect(outcome.json.code).toBe("aborted");

      // Re-aborting proves the lock is already gone (no second abort to make).
      const again = await api("POST", `${ENTITY_PATH}/${sourceId}/abort`);
      expect(again.status).toBe(200);
      expect(again.json.aborted).toBe(false);

      const status = await api("GET", `${ENTITY_PATH}/${sourceId}`);
      const row = status.json.source as Json;
      expect(row.lastStatus).toBe("error");
      expect(row.lastError).toBe("Sync aborted");
      // An aborted attempt is not a sync: no watermark, no document count move.
      expect(row.documentCount).toBe(3);
      expect(status.text).not.toContain(PAPERLESS_TOKEN);
    } finally {
      mock.state.slowMs = 0;
    }

    const retry = await api("POST", `${ENTITY_PATH}/${sourceId}/sync`);
    expect(retry.status).toBe(200);
    const result = retry.json.result as Json;
    expect(result.itemsBlocked).toBe(0);
    const source = retry.json.source as Json;
    expect(source.lastStatus).toBe("ok");
    expect(source.lastError).toBeUndefined();
    expect(source.documentCount).toBe(3);
    expect(await evidenceBySource(uri420)).not.toHaveLength(0);
    expect(chunkIds(await evidenceBySource(uri7))).toEqual(chunkIds7);
  }, 120_000);

  // -------------------------------------------------------------------------
  // 7 — delete the source with `?purgeDocuments=true`
  // -------------------------------------------------------------------------

  test("deletes the source with purgeDocuments=true and retracts its remaining documents", async () => {
    expect(chunkIds(await evidenceBySource(uri420))).not.toHaveLength(0);
    expect(chunkIds(await evidenceBySource(uri7))).not.toHaveLength(0);

    const deleted = await api(
      "DELETE",
      `${ENTITY_PATH}/${sourceId}?purgeDocuments=true`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.json.success).toBe(true);
    expect(deleted.json.deleted).toBe(true);
    expect(deleted.json.id).toBe(sourceId);
    expect(Number(deleted.json.purgedEvidenceCount)).toBeGreaterThanOrEqual(2);
    expect(deleted.text).not.toContain(PAPERLESS_TOKEN);

    // The source itself is gone.
    const gone = await api("GET", `${ENTITY_PATH}/${sourceId}`);
    expect(gone.status).toBe(404);
    expect(gone.json.code).toBe("not_found");
    const listing = await api("GET", `${ENTITY_PATH}?pluginId=paperless-ngx`);
    expect(listing.status).toBe(200);
    expect(listing.json.sources as Json[]).toHaveLength(0);

    // Its documents are retracted: zero active chunks, zero stale recall hits.
    expect(await evidenceBySource(uri420)).toHaveLength(0);
    expect(await evidenceBySource(uri7)).toHaveLength(0);
    const stale = await recallItems("wolframite");
    expect(stale.some((item) => item.sourceUri === uri420)).toBe(false);
    expect(stale.some((item) => String(item.content ?? "").includes("wolframite"))).toBe(false);
    const bodyStale = await recallItems("beryllium");
    expect(bodyStale.some((item) => item.sourceUri === uri7)).toBe(false);

    const documents = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(SCOPE)}&sourceType=paperless-ngx&limit=50`,
    );
    expect(documents.status).toBe(200);
    expect(documents.json.total).toBe(0);

    const db = new Database(daemon.dbPath, { readonly: true });
    try {
      const rows = db.prepare("SELECT id FROM connector_sources").all() as Json[];
      expect(rows).toHaveLength(0);
    } finally {
      db.close();
    }
  }, 60_000);

  // -------------------------------------------------------------------------
  // 8 — every configured id filter really reaches the upstream query
  // -------------------------------------------------------------------------

  test("sends the configured correspondent, document-type and storage-path filters upstream", async () => {
    const requestsBefore = mock.state.requests.length;
    const created = await api("POST", ENTITY_PATH, {
      pluginId: "paperless-ngx",
      scope: SCOPE,
      name: "Paperless filtered",
      config: {
        baseUrl: mock.baseUrl,
        correspondentIds: [1],
        documentTypeIds: [10],
        storagePathIds: [2],
      },
      secrets: { token: PAPERLESS_TOKEN },
    });
    expect(created.status).toBe(201);
    const filteredId = String((created.json.source as Json).id);
    expect((created.json.source as Json).hasSecrets).toBe(true);

    const sync = await api("POST", `${ENTITY_PATH}/${filteredId}/sync`);
    expect(sync.status).toBe(200);
    const result = sync.json.result as Json;
    // Exactly the one document that matches all three filters.
    expect(result.itemsUpserted).toBe(1);
    expect(result.itemsDeleted).toBe(0);
    expect(result.itemsBlocked).toBe(0);

    const documentRequests = mock.state.requests
      .slice(requestsBefore)
      .filter((entry) => entry.pathname === "/api/documents/");
    expect(
      documentRequests.some((entry) => entry.query.get("correspondent__id__in") === "1"),
    ).toBe(true);
    expect(
      documentRequests.some((entry) => entry.query.get("document_type__id__in") === "10"),
    ).toBe(true);
    expect(
      documentRequests.some((entry) => entry.query.get("storage_path__id__in") === "2"),
    ).toBe(true);

    const uri200 = `paperless://${mock.host}/documents/200`;
    const chunks = await evidenceBySource(uri200);
    expect(chunks.length).toBeGreaterThan(0);
    const header = String(chunks[0]?.content ?? "");
    expect(header).toContain("# Archive only");
    expect(header).toContain("Correspondent: Acme GmbH");
    expect(header).toContain("Type: Invoice");
    expect(header).toContain("Tags: archive");
    expect(header).toContain("Date: 2024-07-04");
    expect(chunks[0]?.sourceClass).toBe("paperless-ngx");
    expect(chunks[0]?.validAt).toBe(Date.parse("2024-07-04T00:00:00Z"));

    // Leave nothing behind.
    const purged = await api("DELETE", `${ENTITY_PATH}/${filteredId}?purgeDocuments=true`);
    expect(purged.status).toBe(200);
    expect(purged.json.deleted).toBe(true);
    expect(await evidenceBySource(uri200)).toHaveLength(0);
    const documents = await api(
      "GET",
      `/v1/documents?scope=${encodeURIComponent(SCOPE)}&sourceType=paperless-ngx&limit=50`,
    );
    expect(documents.json.total).toBe(0);
  }, 60_000);
});
