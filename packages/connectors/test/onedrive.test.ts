/**
 * OneDrive Sync connector against a hermetic mock Graph + OAuth server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of Microsoft Graph
 * the connector uses (`/v1.0/me/drive`, `/v1.0/me/drive/root:/<folder>:/delta`
 * with `@odata.nextLink`/`@odata.deltaLink`, item content download) plus the
 * public-client OAuth2 v2.0 refresh-token exchange — so the tests exercise the
 * real HTTP, pagination and delta-resume paths instead of a stubbed `fetch`.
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
  syncConnectorSource,
} from "../src/index.ts";
import {
  createOneDrivePlugin,
  oneDrivePlugin,
  parseOneDriveExtensions,
  parseOneDriveFolders,
} from "../src/onedrive.ts";
import type { OneDriveConfig } from "../src/onedrive.ts";
import type { ConnectorDeltaEvent } from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock Microsoft Graph + OAuth server
// ---------------------------------------------------------------------------

interface PageResponse {
  items: unknown[];
  next?: string;
  delta?: string;
  /** When set, the mock answers the delta request with this HTTP status. */
  status?: number;
}

interface MockState {
  token: string;
  refreshToken: string;
  clientId: string;
  drive: unknown;
  driveStatus?: number;
  /** Responses keyed by cursor token: "" (initial), "next:<n>", "delta:<key>". */
  responses: Record<string, PageResponse>;
  files: Record<string, Uint8Array>;
  requests: string[];
  /** Authorization header seen by the pre-authenticated downloadUrl handler. */
  downloadAuths: Array<string | null>;
  authRequests: number;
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

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    token: "good-token",
    refreshToken: "refresh-abc",
    clientId: "client-xyz",
    drive: {
      id: "drive-1",
      driveType: "business",
      owner: { user: { displayName: "Reneil", email: "rene@example.org" } },
    },
    responses: {},
    files: {},
    requests: [],
    downloadAuths: [],
    authRequests: 0,
    ...overrides,
  };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      state.requests.push(`${request.method} ${path}${url.search}`);

      // Public-client refresh-token exchange (no client secret).
      if (request.method === "POST" && path.endsWith("/oauth2/v2.0/token")) {
        state.authRequests += 1;
        const body = new URLSearchParams(await request.text());
        if (
          body.get("grant_type") !== "refresh_token" ||
          body.get("refresh_token") !== state.refreshToken ||
          body.get("client_id") !== state.clientId
        ) {
          return json({ error: "invalid_grant", error_description: "bad refresh token" }, 400);
        }
        return json({ access_token: state.token, token_type: "Bearer", expires_in: 3600 });
      }

      // Pre-authenticated download URL: no bearer header required.
      if (request.method === "GET" && path.startsWith("/download/")) {
        state.downloadAuths.push(request.headers.get("authorization"));
        const id = decodeURIComponent(path.slice("/download/".length));
        const bytes = state.files[id];
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(bytes, { status: 200 });
      }

      const auth = request.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${state.token}`) {
        return json({ error: { code: "InvalidAuthenticationToken" } }, 401);
      }

      if (request.method === "GET" && path === "/v1.0/me/drive") {
        if (state.driveStatus !== undefined) {
          return json({ error: { code: "Forbidden" } }, state.driveStatus);
        }
        return json(state.drive);
      }

      const content = /^\/v1\.0\/me\/drive\/items\/([^/]+)\/content$/.exec(path);
      if (request.method === "GET" && content !== null) {
        const id = decodeURIComponent(content[1] as string);
        const bytes = state.files[id];
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(bytes, { status: 200 });
      }

      if (request.method === "GET" && path.endsWith("/delta")) {
        const deltaParam = url.searchParams.get("delta");
        const nextParam = url.searchParams.get("next");
        const key =
          deltaParam !== null
            ? `delta:${deltaParam}`
            : nextParam !== null
              ? `next:${nextParam}`
              : "";
        const page = state.responses[key] ?? { items: [] };
        if (page.status !== undefined) {
          return json({ error: { code: "resyncRequired" } }, page.status);
        }
        const body: Record<string, unknown> = { value: page.items };
        if (page.next !== undefined) {
          body["@odata.nextLink"] =
            `${url.origin}${path}?next=${encodeURIComponent(page.next)}`;
        } else if (page.delta !== undefined) {
          body["@odata.deltaLink"] =
            `${url.origin}${path}?delta=${encodeURIComponent(page.delta)}`;
        }
        return json(body);
      }

      return json({ error: { code: "itemNotFound" } }, 404);
    },
  });
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl: `http://127.0.0.1:${server.port}`, close };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function fileItem(
  id: string,
  name: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name,
    file: { mimeType: "text/markdown" },
    size: 120,
    cTag: `c:${id}:1`,
    eTag: `e:${id}:1`,
    createdDateTime: "2024-04-01T09:00:00Z",
    lastModifiedDateTime: "2024-05-01T10:00:00Z",
    webUrl: `https://contoso.example/items/${id}`,
    parentReference: { id: "folder-1", path: "/drive/root:/Documents" },
    ...overrides,
  };
}

function deletedItem(id: string): Record<string, unknown> {
  return { id, deleted: { state: "deleted" } };
}

function markdown(body: string): Uint8Array {
  return encoder.encode(body);
}

function configFor(mock: MockServer, extra: Partial<OneDriveConfig> = {}): OneDriveConfig {
  return {
    folders: ["/Documents"],
    graphBaseUrl: `${mock.baseUrl}/v1.0`,
    authBaseUrl: mock.baseUrl,
    ...extra,
  };
}

async function readAll(iterable: AsyncIterable<ConnectorDeltaEvent>): Promise<ConnectorDeltaEvent[]> {
  const events: ConnectorDeltaEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function freshCursor(): { cursor?: string; itemHashes: Record<string, string> } {
  return { itemHashes: {} };
}

function engineSetup(config: OneDriveConfig, secrets: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:onedrive", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("onedrive-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createOneDrivePlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "onedrive",
    scopeId,
    name: "OneDrive",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("OneDrive config helpers", () => {
  test("folder lists accept csv strings and arrays and normalize paths", () => {
    expect(parseOneDriveFolders(undefined)).toEqual([]);
    expect(parseOneDriveFolders("")).toEqual([]);
    expect(parseOneDriveFolders("/")).toEqual([]);
    expect(parseOneDriveFolders(" /Documents , /Notes/, ")).toEqual(["/Documents", "/Notes"]);
    expect(parseOneDriveFolders(["/Documents", "/Documents/", "/Team/Shared"])).toEqual([
      "/Documents",
      "/Team/Shared",
    ]);
  });

  test("extension lists are lowercase, dot-less and deduped", () => {
    expect(parseOneDriveExtensions(undefined)).toEqual([]);
    expect(parseOneDriveExtensions("pdf, .DOCX, ,md")).toEqual(["pdf", "docx", "md"]);
    expect(parseOneDriveExtensions(["PDF", "pdf", "txt"])).toEqual(["pdf", "txt"]);
  });

  test("validateConfig accepts minimal config and rejects bad values", () => {
    const plugin = createOneDrivePlugin();
    expect(() => plugin.validateConfig({})).not.toThrow();
    expect(() =>
      plugin.validateConfig({ folders: ["/Documents"], clientId: "abc", tenantId: "common" }),
    ).not.toThrow();
    expect(() => plugin.validateConfig({ maxFileBytes: 0 })).toThrow(/positive integer/);
    expect(() => plugin.validateConfig({ graphBaseUrl: "ftp://host" })).toThrow(/http:\/\//);
    expect(() => plugin.validateConfig({ authBaseUrl: "https://host/?q=1" })).toThrow(/query/);
  });

  test("credentials in config are rejected (secrets only)", () => {
    const plugin = createOneDrivePlugin();
    expect(() =>
      plugin.validateConfig({ token: "plaintext" } as unknown as OneDriveConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ accessToken: "plaintext" } as unknown as OneDriveConfig),
    ).toThrow(/accessToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ refreshToken: "plaintext" } as unknown as OneDriveConfig),
    ).toThrow(/refreshToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ clientSecret: "plaintext" } as unknown as OneDriveConfig),
    ).toThrow(/clientSecret must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ client_secret: "plaintext" } as unknown as OneDriveConfig),
    ).toThrow(/client_secret must be supplied in secrets, not config/);
    // Empty untouched form fields are tolerated.
    expect(() =>
      plugin.validateConfig({ accessToken: "" } as unknown as OneDriveConfig),
    ).not.toThrow();
  });

  test("descriptor matches the Cortex v1 OneDrive Sync app", () => {
    expect(oneDrivePlugin.id).toBe("onedrive");
    expect(oneDrivePlugin.label).toBe("OneDrive Sync");
    expect(oneDrivePlugin.description).toMatch(/OneDrive folders/);
    expect(oneDrivePlugin.description).toMatch(/delta change feed/);
    const keys = oneDrivePlugin.configSchema.map((field) => field.key);
    expect(keys).toEqual([
      "folders",
      "clientId",
      "tenantId",
      "accessToken",
      "refreshToken",
      "extensions",
    ]);
  });

  test("default base URLs hit Microsoft Graph v1.0", async () => {
    const seen: string[] = [];
    const plugin = createOneDrivePlugin({
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        seen.push(String(input));
        return new Response(
          JSON.stringify({ driveType: "personal", owner: { user: { displayName: "X" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify({}, { accessToken: "t" });
    expect(result.ok).toBe(true);
    expect(seen[0]).toBe("https://graph.microsoft.com/v1.0/me/drive");
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("OneDrive verify", () => {
  test("reports the drive owner and type", async () => {
    const mock = startMock();
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(configFor(mock), { accessToken: mock.state.token });
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to OneDrive (Reneil/business)");
    expect(mock.state.requests.some((entry) => entry.startsWith("GET /v1.0/me/drive"))).toBe(true);
  });

  test("accepts the legacy secrets.token fallback", async () => {
    const mock = startMock();
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(configFor(mock), { token: mock.state.token });
    expect(result.ok).toBe(true);
  });

  test("maps 401 to a scrubbed plain-language rejection", async () => {
    const mock = startMock();
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(configFor(mock), { accessToken: "bad-token-value" });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).not.toContain("bad-token-value");
    expect(result.message).toMatch(/rejected the access token/);
  });

  test("exchanges a refresh token as a public client and connects", async () => {
    const mock = startMock();
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      configFor(mock, { clientId: mock.state.clientId, tenantId: "contoso" }),
      { refreshToken: mock.state.refreshToken },
    );
    expect(result.ok).toBe(true);
    expect(mock.state.authRequests).toBe(1);
    expect(
      mock.state.requests.some(
        (entry) => entry === "POST /contoso/oauth2/v2.0/token",
      ),
    ).toBe(true);
  });

  test("a rejected refresh token never leaks the credential", async () => {
    const mock = startMock();
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(configFor(mock, { clientId: mock.state.clientId }), {
      refreshToken: "wrong-refresh-value",
    });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("wrong-refresh-value");
    expect(result.message).toMatch(/token refresh failed/);
  });
});

// ---------------------------------------------------------------------------
// Delta sync (plugin level)
// ---------------------------------------------------------------------------

describe("OneDrive delta sync", () => {
  test("follows @odata.nextLink to the terminal @odata.deltaLink and persists it", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# Quarterly notes\n\nRevenue grew 12% in Q2.");
    mock.state.files["2"] = markdown("# Plan\n\nHire two engineers.");
    mock.state.files["3"] = markdown("# Appendix\n\nGlossary of terms.");
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md"), fileItem("2", "Plan.md")],
      next: "1",
    };
    mock.state.responses["next:1"] = {
      items: [fileItem("3", "Appendix.md")],
      delta: "initial",
    };
    mock.state.responses["delta:initial"] = { items: [], delta: "d1" };

    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const cursor = freshCursor();
    const events = await readAll(
      plugin.fetchDelta(configFor(mock), { accessToken: mock.state.token }, cursor, new AbortController().signal),
    );

    expect(events).toHaveLength(3);
    expect(events.every((event) => event.kind === "upsert")).toBe(true);
    if (events[0]?.kind === "upsert") {
      expect(events[0].doc.sourceUri).toBe("onedrive://items/1");
      expect(events[0].doc.content).toContain("Revenue grew 12%");
      expect(events[0].doc.validAt).toBe(Date.parse("2024-05-01T10:00:00Z"));
    }
    expect(mock.state.requests.some((entry) => entry.includes("?next=1"))).toBe(true);
    expect(cursor.cursor).toBeDefined();
    const saved = JSON.parse(cursor.cursor as string) as {
      deltaLinks: Record<string, string>;
    };
    expect(saved.deltaLinks["/Documents"]).toContain("/v1.0/me/drive/root:/Documents:/delta");
    expect(saved.deltaLinks["/Documents"]).toContain("?delta=initial");
  });

  test("honours the extension filter", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# Notes\n\nbody");
    mock.state.files["2"] = markdown("# Deck\n\nslides");
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md"), fileItem("2", "Deck.md")],
      delta: "initial",
    };

    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const events = await readAll(
      plugin.fetchDelta(
        configFor(mock, { extensions: ["pdf"] }),
        { accessToken: mock.state.token },
        freshCursor(),
        new AbortController().signal,
      ),
    );
    expect(events).toHaveLength(0);
    expect(mock.state.requests.some((entry) => entry.includes("/items/"))).toBe(false);
  });

  test("resumes from a saved deltaLink, applying updates and deletes", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# Notes v1\n\nold content");
    mock.state.files["2"] = markdown("# Plan\n\nkeep me");
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md"), fileItem("2", "Plan.md")],
      delta: "initial",
    };
    mock.state.responses["delta:initial"] = {
      items: [
        fileItem("1", "Notes.md", { cTag: "c:1:2", eTag: "e:1:2", lastModifiedDateTime: "2024-06-01T10:00:00Z" }),
        deletedItem("2"),
      ],
      delta: "d2",
    };

    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const cursor = freshCursor();
    const first = await readAll(
      plugin.fetchDelta(configFor(mock), { accessToken: mock.state.token }, cursor, new AbortController().signal),
    );
    expect(first).toHaveLength(2);

    mock.state.files["1"] = markdown("# Notes v2\n\nnew content");
    mock.state.requests.length = 0;

    const second = await readAll(
      plugin.fetchDelta(configFor(mock), { accessToken: mock.state.token }, cursor, new AbortController().signal),
    );

    const upserts = second.filter((event) => event.kind === "upsert");
    const deletes = second.filter((event) => event.kind === "delete");
    expect(upserts).toHaveLength(1);
    expect(deletes).toHaveLength(1);
    const updated = upserts[0];
    if (updated?.kind === "upsert") {
      expect(updated.doc.content).toContain("new content");
      expect(updated.doc.content).not.toContain("old content");
      expect(updated.doc.contentHash).toBe("c:1:2");
      expect(updated.doc.validAt).toBe(Date.parse("2024-06-01T10:00:00Z"));
    }
    const removed = deletes[0];
    if (removed?.kind === "delete") {
      expect(removed.externalId).toBe("2");
      expect(removed.sourceUri).toBe("onedrive://items/2");
    }

    // The second run resumed from the deltaLink, never re-enumerating the folder.
    expect(mock.state.requests[0]).toContain("?delta=initial");
    expect(mock.state.requests.some((entry) => entry.endsWith("/delta"))).toBe(false);
    const saved = JSON.parse(cursor.cursor as string) as {
      deltaLinks: Record<string, string>;
    };
    expect(saved.deltaLinks["/Documents"]).toContain("?delta=d2");
  });

  test("skips unchanged files by cTag before any download", async () => {
    const mock = startMock();
    mock.state.files["3"] = markdown("# Appendix\n\nunchanged");
    mock.state.responses[""] = {
      items: [fileItem("3", "Appendix.md", { cTag: "c:3:1" })],
      delta: "initial",
    };
    const cursor = { itemHashes: { "3": "c:3:1" } };

    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const events = await readAll(
      plugin.fetchDelta(configFor(mock), { accessToken: mock.state.token }, cursor, new AbortController().signal),
    );
    expect(events).toHaveLength(0);
    expect(mock.state.requests.some((entry) => entry.includes("/items/3/content"))).toBe(false);
  });

  test("downloads via @microsoft.graph.downloadUrl when present", async () => {
    const mock = startMock();
    mock.state.files["9"] = markdown("# Direct\n\nserved by download url");
    mock.state.responses[""] = {
      items: [
        fileItem("9", "Direct.md", { "@microsoft.graph.downloadUrl": `${mock.baseUrl}/download/9` }),
      ],
      delta: "initial",
    };
    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const events = await readAll(
      plugin.fetchDelta(configFor(mock), { accessToken: mock.state.token }, freshCursor(), new AbortController().signal),
    );
    expect(events).toHaveLength(1);
    if (events[0]?.kind === "upsert") {
      expect(events[0].doc.content).toContain("served by download url");
    }
    expect(mock.state.requests.some((entry) => entry.startsWith("GET /download/9"))).toBe(true);
    // A delta-provided downloadUrl is pre-authenticated: the token must never
    // be attached to it (it points at a different host in production).
    expect(mock.state.downloadAuths.length).toBeGreaterThan(0);
    expect(mock.state.downloadAuths.every((value) => value === null)).toBe(true);
  });

  test("respects an abort between pages", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# One\n\nfirst");
    mock.state.files["2"] = markdown("# Two\n\nsecond");
    mock.state.responses[""] = { items: [fileItem("1", "One.md")], next: "1" };
    mock.state.responses["next:1"] = { items: [fileItem("2", "Two.md")], delta: "initial" };

    const plugin = createOneDrivePlugin({ timeoutMs: 5_000 });
    const controller = new AbortController();
    const iterator = plugin
      .fetchDelta(configFor(mock), { accessToken: mock.state.token }, freshCursor(), controller.signal)
      [Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBe(false);

    controller.abort();
    let caught: unknown;
    try {
      await iterator.next();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CortexError);
    expect((caught as CortexError).code).toBe("aborted");
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the sync orchestrator
// ---------------------------------------------------------------------------

describe("OneDrive E2E sync", () => {
  test("ingests evidence, then updates, retracts and skips on incremental runs", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# Quarterly notes\n\nRevenue grew 12% in Q2.");
    mock.state.files["2"] = markdown("# Plan\n\nHire two engineers.");
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md"), fileItem("2", "Plan.md")],
      delta: "initial",
    };

    const harness = engineSetup(configFor(mock), { accessToken: mock.state.token });
    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(2);
    expect(first.evidenceCount).toBeGreaterThanOrEqual(2);

    const uri1 = "onedrive://items/1";
    const uri2 = "onedrive://items/2";
    const records1 = harness.engine.listEvidenceBySource(harness.scopeId, uri1, 50);
    expect(records1.length).toBeGreaterThan(0);
    const content1 = records1.map((record) => record.content ?? "").join("\n");
    expect(content1).toContain("Revenue grew 12%");
    expect(records1[0]?.sourceClass).toBe("onedrive");
    expect(records1[0]?.validAt).toBe(Date.parse("2024-05-01T10:00:00Z"));
    const metadata = records1[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("1");
    expect(metadata.onedriveItemId).toBe("1");
    expect(metadata.cTag).toBe("c:1:1");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(2);
    const cursor = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(["1", "2"]);
    expect(cursor.itemHashes["1"]).toBe("c:1:1");
    expect(cursor.cursor).toContain("?delta=initial");

    // Incremental run: file 1 changes content, file 2 is deleted upstream.
    mock.state.files["1"] = markdown("# Quarterly notes v2\n\nRevenue grew 18% in Q3.");
    mock.state.responses["delta:initial"] = {
      items: [
        fileItem("1", "Notes.md", { cTag: "c:1:2", eTag: "e:1:2", lastModifiedDateTime: "2024-07-01T10:00:00Z" }),
        deletedItem("2"),
      ],
      delta: "d2",
    };
    mock.state.requests.length = 0;

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(1);
    expect(second.itemsDeleted).toBe(1);

    const after1 = harness.engine.listEvidenceBySource(harness.scopeId, uri1, 50);
    const afterContent = after1.map((record) => record.content ?? "").join("\n");
    expect(afterContent).toContain("Revenue grew 18%");
    expect(afterContent).not.toContain("Revenue grew 12%");
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri2, 50)).toHaveLength(0);
    expect(harness.store.get(harness.source.id)?.documentCount).toBe(1);
    const afterCursor = harness.store.getCursor(harness.source.id);
    expect(afterCursor.itemHashes).toEqual({ "1": "c:1:2" });
    expect(afterCursor.cursor).toContain("?delta=d2");
    expect(mock.state.requests[0]).toContain("?delta=initial");

    // Third run: the delta feed replays the same item; the cTag matches, so the
    // plugin skips it before downloading and the engine records no new evidence.
    mock.state.responses["delta:d2"] = {
      items: [fileItem("1", "Notes.md", { cTag: "c:1:2", eTag: "e:1:2" })],
      delta: "d3",
    };
    mock.state.requests.length = 0;
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsUpserted).toBe(0);
    expect(third.evidenceCount).toBe(0);
    expect(mock.state.requests.some((entry) => entry.includes("/items/1/content"))).toBe(false);
    expect(mock.state.requests[0]).toContain("?delta=d2");
    expect(harness.store.getCursor(harness.source.id).cursor).toContain("?delta=d3");
  });

  test("recovers from an expired delta token (410) and retracts items deleted meanwhile", async () => {
    const mock = startMock();
    mock.state.files["1"] = markdown("# Notes\n\nstill here");
    mock.state.files["2"] = markdown("# Gone\n\ndeleted while the token was expired");
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md"), fileItem("2", "Gone.md")],
      delta: "initial",
    };
    const harness = engineSetup(configFor(mock), { accessToken: mock.state.token });

    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(2);
    const uri1 = "onedrive://items/1";
    const uri2 = "onedrive://items/2";
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri2, 50).length).toBeGreaterThan(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes).sort()).toEqual([
      "1",
      "2",
    ]);

    // The delta token expires. While it is expired item 2 is deleted upstream and
    // item 1 is untouched, so the resync snapshot is the only place the deletion
    // can be observed: no delta event will ever arrive for item 2.
    mock.state.responses["delta:initial"] = { status: 410, items: [] };
    mock.state.responses[""] = {
      items: [fileItem("1", "Notes.md")],
      delta: "resync1",
    };
    mock.state.requests.length = 0;

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsDeleted).toBe(1);

    // Delta recovery AND exact retraction of the vanished item.
    expect(second.itemsBlocked).toBe(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri2, 50)).toHaveLength(0);
    expect(
      harness.engine.listEvidenceBySource(harness.scopeId, uri1, 50).length,
    ).toBeGreaterThan(0);
    expect(harness.store.get(harness.source.id)?.documentCount).toBe(1);

    const cursor = harness.store.getCursor(harness.source.id);
    expect(cursor.itemHashes).toEqual({ "1": "c:1:1" });
    expect(cursor.cursor).toContain("?delta=resync1");
    const persisted = JSON.parse(cursor.cursor as string) as {
      deltaLinks: Record<string, string>;
      trackedItems: Record<string, string[]>;
    };
    expect(persisted.trackedItems["/Documents"]).toEqual(["1"]);

    // The expired link was hit, then the feed restarted from the fresh snapshot.
    expect(mock.state.requests.some((entry) => entry.includes("?delta=initial"))).toBe(true);
    expect(mock.state.requests.some((entry) => entry.endsWith("/delta"))).toBe(true);
  });

  test("syncs with a public-client refresh-token exchange (no client secret)", async () => {
    const mock = startMock();
    mock.state.files["5"] = markdown("# Refreshed\n\nfetched with a rotated token");
    mock.state.responses[""] = { items: [fileItem("5", "Refreshed.md")], delta: "initial" };

    const harness = engineSetup(
      configFor(mock, { clientId: mock.state.clientId, tenantId: "common" }),
      { refreshToken: mock.state.refreshToken },
    );
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(mock.state.authRequests).toBeGreaterThanOrEqual(1);
    const records = harness.engine.listEvidenceBySource(
      harness.scopeId,
      "onedrive://items/5",
      50,
    );
    expect(records.map((record) => record.content ?? "").join("\n")).toContain(
      "fetched with a rotated token",
    );
  });
});
