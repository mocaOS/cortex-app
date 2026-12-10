/**
 * Dropbox Sync connector against a hermetic mock Dropbox API.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of the Dropbox HTTP
 * API the connector uses:
 *
 * - `/oauth2/token` (PKCE refresh-token grant, `client_id` only),
 * - `/2/users/get_current_account`,
 * - `/2/files/list_folder` + `/2/files/list_folder/continue` with pagination,
 *   an append-only change journal and per-folder cursors,
 * - `/2/files/download` keyed by the `Dropbox-API-Arg` header.
 *
 * The tests therefore exercise the real HTTP, cursor, pagination and download
 * paths — not a stubbed `fetch`.
 */

import { createHash } from "node:crypto";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import { ConnectorRegistry, ConnectorSourceStore, syncConnectorSource } from "../src/index.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorPlugin,
  ConnectorSyncCursor,
} from "../src/index.ts";
import {
  createDropboxPlugin,
  parseDropboxExtensions,
  parseDropboxFolders,
} from "../src/dropbox.ts";
import type { DropboxConfig } from "../src/dropbox.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock Dropbox
// ---------------------------------------------------------------------------

interface MockFile {
  pathLower: string;
  pathDisplay: string;
  name: string;
  content: string;
  rev: string;
  contentHash: string;
  serverModified: string;
  clientModified?: string;
  size: number;
  isDownloadable: boolean;
}

interface FeedEvent {
  seq: number;
  entry: Record<string, unknown>;
}

type MockCursorMode = "snapshot" | "events";

interface MockCursor {
  mode: MockCursorMode;
  folder: string;
  since: number;
  offset: number;
}

interface MockState {
  token: string;
  refreshToken: string;
  appKey: string;
  accountName: string;
  accountEmail: string;
  files: MockFile[];
  events: FeedEvent[];
  lastEventSeq: number;
  pageSize: number;
  delayMs: number;
  requests: string[];
  authorization: string[];
  tokenRequests: URLSearchParams[];
  downloadArgs: string[];
  listFolderArgs: Array<{ path: string; recursive: boolean; includeDeleted: boolean }>;
  continueCursors: string[];
  accountStatus?: number;
  resetNextContinue: boolean;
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

function mockFile(input: {
  path: string;
  content?: string;
  rev?: string;
  serverModified?: string;
  clientModified?: string;
  size?: number;
  isDownloadable?: boolean;
}): MockFile {
  const path = input.path.startsWith("/") ? input.path : `/${input.path}`;
  const content = input.content ?? `Content of ${path}`;
  const digest = createHash("sha256").update(content).digest("hex");
  return {
    pathLower: path.toLowerCase(),
    pathDisplay: path,
    name: path.split("/").pop() ?? path,
    content,
    rev: input.rev ?? `01${digest.slice(0, 10)}`,
    contentHash: digest.slice(0, 32),
    serverModified: input.serverModified ?? "2024-06-01T10:00:00Z",
    ...(input.clientModified !== undefined ? { clientModified: input.clientModified } : {}),
    size: input.size ?? content.length,
    isDownloadable: input.isDownloadable ?? true,
  };
}

function fileEntry(file: MockFile): Record<string, unknown> {
  return {
    ".tag": "file",
    name: file.name,
    path_lower: file.pathLower,
    path_display: file.pathDisplay,
    id: `id:${file.contentHash.slice(0, 12)}`,
    rev: file.rev,
    size: file.size,
    content_hash: file.contentHash,
    server_modified: file.serverModified,
    client_modified: file.clientModified ?? file.serverModified,
    is_downloadable: file.isDownloadable,
  };
}

function normalizeFolder(raw: string): string {
  let folder = raw.trim().replace(/\/+$/, "");
  if (folder === "/") folder = "";
  if (folder.length > 0 && !folder.startsWith("/")) folder = `/${folder}`;
  return folder;
}

function inFolder(entry: Record<string, unknown>, folder: string): boolean {
  if (folder.length === 0) return true;
  const path = String(entry.path_lower ?? "").toLowerCase();
  const prefix = folder.toLowerCase();
  return path === prefix || path.startsWith(`${prefix}/`);
}

function snapshotEntries(state: MockState, folder: string): Record<string, unknown>[] {
  return state.files
    .filter((file) => inFolder({ path_lower: file.pathLower }, folder))
    .slice()
    .sort((left, right) => left.pathLower.localeCompare(right.pathLower))
    .map((file) => fileEntry(file));
}

function eventEntries(
  state: MockState,
  folder: string,
  since: number,
): Record<string, unknown>[] {
  return state.events
    .filter((event) => event.seq > since)
    .filter((event) => inFolder(event.entry, folder))
    .map((event) => event.entry);
}

function encodeMockCursor(cursor: MockCursor): string {
  return `mock:${Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url")}`;
}

function decodeMockCursor(raw: string): MockCursor | undefined {
  if (!raw.startsWith("mock:")) return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw.slice("mock:".length), "base64url").toString("utf8"),
    ) as Partial<MockCursor>;
    if (parsed.mode !== "snapshot" && parsed.mode !== "events") return undefined;
    if (typeof parsed.folder !== "string") return undefined;
    if (typeof parsed.since !== "number" || typeof parsed.offset !== "number") return undefined;
    return {
      mode: parsed.mode,
      folder: parsed.folder,
      since: parsed.since,
      offset: parsed.offset,
    };
  } catch {
    return undefined;
  }
}

function feedResponse(
  state: MockState,
  entries: Record<string, unknown>[],
  cursor: MockCursor,
): Response {
  const start = Math.max(0, cursor.offset);
  const slice = entries.slice(start, start + state.pageSize);
  const hasMore = start + state.pageSize < entries.length;
  let next: MockCursor;
  if (hasMore) {
    next = { ...cursor, offset: start + slice.length };
  } else if (cursor.mode === "snapshot") {
    next = { mode: "events", folder: cursor.folder, since: cursor.since, offset: 0 };
  } else {
    next = { mode: "events", folder: cursor.folder, since: state.lastEventSeq, offset: 0 };
  }
  return json({ entries: slice, cursor: encodeMockCursor(next), has_more: hasMore });
}

function putFile(state: MockState, file: MockFile): void {
  state.files = state.files.filter((entry) => entry.pathLower !== file.pathLower);
  state.files.push(file);
  state.lastEventSeq += 1;
  state.events.push({ seq: state.lastEventSeq, entry: fileEntry(file) });
}

function deleteFile(state: MockState, pathLower: string): void {
  const existing = state.files.find((file) => file.pathLower === pathLower);
  if (existing === undefined) return;
  state.files = state.files.filter((file) => file.pathLower !== pathLower);
  state.lastEventSeq += 1;
  state.events.push({
    seq: state.lastEventSeq,
    entry: {
      ".tag": "deleted",
      name: existing.name,
      path_lower: existing.pathLower,
      path_display: existing.pathDisplay,
    },
  });
}

/**
 * Dropbox reports deleting a folder as a single `deleted` entry for the folder
 * path — the contained files are not journaled individually.
 */
function deleteFolder(state: MockState, pathLower: string): void {
  const prefix = `${pathLower}/`;
  const removed = state.files.filter(
    (file) => file.pathLower === pathLower || file.pathLower.startsWith(prefix),
  );
  if (removed.length === 0) return;
  state.files = state.files.filter((file) => !removed.includes(file));
  state.lastEventSeq += 1;
  state.events.push({
    seq: state.lastEventSeq,
    entry: {
      ".tag": "deleted",
      name: pathLower.split("/").pop() ?? pathLower,
      path_lower: pathLower,
      path_display: pathLower,
    },
  });
}

/** Remove a file without journaling a change (models change-feed compaction). */
function dropFileSilently(state: MockState, pathLower: string): void {
  state.files = state.files.filter((file) => file.pathLower !== pathLower);
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    token: "dropbox-access-token",
    refreshToken: "dropbox-refresh-token",
    appKey: "dropbox-app-key",
    accountName: "Ada Lovelace",
    accountEmail: "ada@example.org",
    files: [],
    events: [],
    lastEventSeq: 0,
    pageSize: 2,
    delayMs: 0,
    requests: [],
    authorization: [],
    tokenRequests: [],
    downloadArgs: [],
    listFolderArgs: [],
    continueCursors: [],
    resetNextContinue: false,
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${request.method} ${url.pathname}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      if (url.pathname === "/oauth2/token") {
        const params = new URLSearchParams(await request.text());
        state.tokenRequests.push(params);
        if (params.get("grant_type") !== "refresh_token") {
          return json({ error: "unsupported_grant_type" }, 400);
        }
        if (params.get("client_id") !== state.appKey) {
          return json({ error: "invalid_client" }, 400);
        }
        if (params.get("refresh_token") !== state.refreshToken) {
          return json(
            { error: "invalid_grant", error_description: "refresh token revoked" },
            400,
          );
        }
        return json({
          access_token: state.token,
          token_type: "bearer",
          expires_in: 14_400,
          account_id: "dbid:mock",
        });
      }

      if (!url.pathname.startsWith("/2/")) {
        return json({ error_summary: "not_found/.." }, 404);
      }

      const authorization = request.headers.get("authorization") ?? "";
      state.authorization.push(authorization);
      if (authorization !== `Bearer ${state.token}`) {
        return json({ error_summary: "invalid_access_token/.." }, 401);
      }

      if (url.pathname === "/2/users/get_current_account") {
        if (state.accountStatus !== undefined) {
          return json({ error_summary: "forced account failure" }, state.accountStatus);
        }
        return json({
          account_id: "dbid:mock",
          email: state.accountEmail,
          name: { display_name: state.accountName, given_name: "Ada" },
        });
      }

      if (url.pathname === "/2/files/list_folder") {
        const body = JSON.parse(await request.text()) as {
          path?: unknown;
          recursive?: unknown;
          include_deleted?: unknown;
        };
        const folder = normalizeFolder(typeof body.path === "string" ? body.path : "");
        state.listFolderArgs.push({
          path: folder,
          recursive: body.recursive === true,
          includeDeleted: body.include_deleted === true,
        });
        return feedResponse(state, snapshotEntries(state, folder), {
          mode: "snapshot",
          folder,
          since: state.lastEventSeq,
          offset: 0,
        });
      }

      if (url.pathname === "/2/files/list_folder/continue") {
        const body = JSON.parse(await request.text()) as { cursor?: unknown };
        const raw = typeof body.cursor === "string" ? body.cursor : "";
        state.continueCursors.push(raw);
        if (state.resetNextContinue) {
          state.resetNextContinue = false;
          return json(
            { error_summary: "reset/..", error: { ".tag": "reset" } },
            409,
          );
        }
        const cursor = decodeMockCursor(raw);
        if (cursor === undefined) {
          return json({ error_summary: "invalid_cursor/.." }, 409);
        }
        const entries =
          cursor.mode === "snapshot"
            ? snapshotEntries(state, cursor.folder)
            : eventEntries(state, cursor.folder, cursor.since);
        return feedResponse(state, entries, cursor);
      }

      if (url.pathname === "/2/files/download") {
        const arg = request.headers.get("dropbox-api-arg") ?? "{}";
        let path = "";
        try {
          path = String((JSON.parse(arg) as { path?: unknown }).path ?? "");
        } catch {
          path = "";
        }
        state.downloadArgs.push(path);
        const file = state.files.find((entry) => entry.pathLower === path.toLowerCase());
        if (file === undefined) {
          return json(
            {
              error_summary: "path/not_found/..",
              error: { ".tag": "path", path: { ".tag": "not_found" } },
            },
            409,
          );
        }
        return new Response(file.content, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }

      return json({ error_summary: "not_found/.." }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

function dropboxConfig(mock: MockServer, overrides: Partial<DropboxConfig> = {}): DropboxConfig {
  return {
    folders: ["/Knowledge"],
    apiBaseUrl: mock.baseUrl,
    contentBaseUrl: mock.baseUrl,
    ...overrides,
  };
}

async function collectDelta(options: {
  plugin?: ConnectorPlugin<DropboxConfig>;
  config: DropboxConfig;
  secrets: Record<string, string>;
  cursor: ConnectorSyncCursor;
  signal?: AbortSignal;
}): Promise<ConnectorDeltaEvent[]> {
  const plugin = options.plugin ?? createDropboxPlugin({ timeoutMs: 5_000 });
  const events: ConnectorDeltaEvent[] = [];
  const signal = options.signal ?? new AbortController().signal;
  for await (const event of plugin.fetchDelta(
    options.config,
    options.secrets,
    options.cursor,
    signal,
  )) {
    events.push(event);
  }
  return events;
}

function upserts(events: ConnectorDeltaEvent[]): Array<Extract<ConnectorDeltaEvent, { kind: "upsert" }>> {
  return events.filter(
    (event): event is Extract<ConnectorDeltaEvent, { kind: "upsert" }> => event.kind === "upsert",
  );
}

function deletes(events: ConnectorDeltaEvent[]): string[] {
  return events
    .filter((event): event is Extract<ConnectorDeltaEvent, { kind: "delete" }> => event.kind === "delete")
    .map((event) => event.externalId);
}

function engineSetup(config: DropboxConfig, secrets: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:dropbox", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("dropbox-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createDropboxPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "dropbox",
    scopeId,
    name: "Dropbox",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

describe("Dropbox config", () => {
  test("folders and extensions normalize UI csv strings", () => {
    expect(parseDropboxFolders("/Knowledge, /Specs/")).toEqual(["/Knowledge", "/Specs"]);
    expect(parseDropboxFolders("Knowledge/, /Knowledge, /")).toEqual(["/Knowledge", ""]);
    expect(parseDropboxFolders(undefined)).toEqual([]);
    expect(parseDropboxExtensions("*.md, .PDF, md")).toEqual(["md", "pdf"]);
    expect(parseDropboxExtensions([".docx", "TXT"])).toEqual(["docx", "txt"]);
    expect(() => parseDropboxFolders([1] as unknown as string[])).toThrow(/must be strings/);
  });

  test("validateConfig accepts lists and rejects plaintext secrets", () => {
    const plugin = createDropboxPlugin();
    expect(() =>
      plugin.validateConfig({
        folders: "/Knowledge, /Specs" as unknown as string[],
        extensions: "md, pdf" as unknown as string[],
        appKey: "app-key",
        maxFileBytes: 1024,
      }),
    ).not.toThrow();

    expect(() =>
      plugin.validateConfig({ accessToken: "plaintext" } as unknown as DropboxConfig),
    ).toThrow(/accessToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ refreshToken: "plaintext" } as unknown as DropboxConfig),
    ).toThrow(/refreshToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ token: "plaintext" } as unknown as DropboxConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    // Untouched empty form fields are tolerated.
    expect(() =>
      plugin.validateConfig({ accessToken: "" } as unknown as DropboxConfig),
    ).not.toThrow();

    expect(() => plugin.validateConfig({ maxFileBytes: 0 })).toThrow(/positive integer/);
    expect(() =>
      plugin.validateConfig({ apiBaseUrl: "ftp://dropbox.example.org" }),
    ).toThrow(/http:\/\//);
    expect(() =>
      plugin.validateConfig({ contentBaseUrl: "https://host/?q=1" }),
    ).toThrow(/query string/);
  });

  test("describes itself for the generic connector form", () => {
    const plugin = createDropboxPlugin();
    expect(plugin.id).toBe("dropbox");
    expect(plugin.label).toBe("Dropbox Sync");
    expect(plugin.description).toContain("incremental change feed");
    const keys = plugin.configSchema.map((field) => field.key);
    expect(keys).toEqual(["folders", "appKey", "accessToken", "refreshToken", "extensions"]);
    expect(plugin.configSchema[0]?.placeholder).toBe("/Knowledge, /Specs");
    expect(plugin.configSchema.filter((field) => field.type === "secret")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Dropbox verify", () => {
  test("reports the connected Dropbox account", async () => {
    const mock = startMock();
    const plugin = createDropboxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { apiBaseUrl: mock.baseUrl },
      { accessToken: mock.state.token },
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to Dropbox (Ada Lovelace)");
    expect(mock.state.authorization).toEqual([`Bearer ${mock.state.token}`]);
    expect(mock.state.tokenRequests).toHaveLength(0);
  });

  test("a rejected token returns 401 with a scrubbed message", async () => {
    const mock = startMock();
    const plugin = createDropboxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { apiBaseUrl: mock.baseUrl },
      { accessToken: "revoked-access-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toContain("rejected the access token");
    expect(result.message).not.toContain("revoked-access-token-value");
  });

  test("exchanges a PKCE refresh token with the app key and no client secret", async () => {
    const mock = startMock();
    const plugin = createDropboxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { appKey: mock.state.appKey, apiBaseUrl: mock.baseUrl },
      { refreshToken: mock.state.refreshToken },
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Connected to Dropbox (Ada Lovelace)");
    expect(mock.state.tokenRequests).toHaveLength(1);
    const exchange = mock.state.tokenRequests[0] as URLSearchParams;
    expect(exchange.get("grant_type")).toBe("refresh_token");
    expect(exchange.get("client_id")).toBe(mock.state.appKey);
    expect(exchange.get("client_secret")).toBeNull();
    expect(exchange.get("refresh_token")).toBe(mock.state.refreshToken);
  });

  test("a revoked refresh token fails with a scrubbed message", async () => {
    const mock = startMock();
    const plugin = createDropboxPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(
      { appKey: mock.state.appKey, apiBaseUrl: mock.baseUrl },
      { refreshToken: "revoked-refresh-token-value" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("token refresh failed");
    expect(result.message).toContain("HTTP 400");
    expect(result.message).not.toContain("revoked-refresh-token-value");
  });
});

// ---------------------------------------------------------------------------
// fetchDelta
// ---------------------------------------------------------------------------

describe("Dropbox fetchDelta", () => {
  test("pages through the initial list_folder and downloads every file", async () => {
    const files = [1, 2, 3, 4, 5].map((index) =>
      mockFile({
        path: `/Knowledge/doc-${index}.md`,
        content: `# Doc ${index}\n\nDropbox body ${index}.`,
      }),
    );
    const mock = startMock({ files, pageSize: 2 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });

    expect(upserts(events)).toHaveLength(5);
    expect(mock.state.downloadArgs.sort()).toEqual(
      files.map((file) => file.pathLower).sort(),
    );
    expect(mock.state.listFolderArgs).toEqual([
      { path: "/Knowledge", recursive: true, includeDeleted: true },
    ]);
    // 5 files at 2 per page => initial call + 2 continues.
    expect(mock.state.continueCursors).toHaveLength(2);
    expect(Object.keys(cursor.itemHashes)).toHaveLength(5);
    expect(typeof cursor.cursor).toBe("string");
    expect(cursor.cursor?.startsWith("mock:")).toBe(true);

    const first = upserts(events)[0];
    expect(first?.doc.sourceUri).toBe("dropbox:///knowledge/doc-1.md");
    expect(first?.doc.externalId).toBe("/knowledge/doc-1.md");
    expect(first?.doc.title).toBe("Doc 1");
    expect(first?.doc.content).toContain("Dropbox body 1.");
    expect(first?.doc.validAt).toBe(Date.parse("2024-06-01T10:00:00Z"));
    expect(first?.doc.metadata.pathLower).toBe("/knowledge/doc-1.md");
    expect(first?.doc.metadata.format).toBe("markdown");
  });

  test("resumes with list_folder/continue and retracts deletions", async () => {
    const mock = startMock({
      files: [
        mockFile({ path: "/Knowledge/a.md", content: "alpha body" }),
        mockFile({ path: "/Knowledge/b.md", content: "beta body" }),
      ],
    });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const first = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    expect(upserts(first)).toHaveLength(2);
    const firstCursor = cursor.cursor;
    expect(firstCursor).toBeDefined();

    // One file changes, one disappears, one appears.
    putFile(mock.state, mockFile({ path: "/Knowledge/b.md", content: "beta body v2" }));
    deleteFile(mock.state, "/knowledge/a.md");
    putFile(mock.state, mockFile({ path: "/Knowledge/c.md", content: "gamma body" }));

    mock.state.requests.length = 0;
    mock.state.downloadArgs.length = 0;
    mock.state.continueCursors.length = 0;

    const second = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });

    // Only the incremental feed is called: no second initial listing.
    expect(
      mock.state.requests.filter((entry) => entry === "POST /2/files/list_folder"),
    ).toHaveLength(0);
    expect(mock.state.continueCursors[0]).toBe(firstCursor as string);

    const deletions = deletes(second);
    expect(deletions).toEqual(["/knowledge/a.md"]);
    const changed = upserts(second);
    expect(changed.map((event) => event.doc.externalId).sort()).toEqual([
      "/knowledge/b.md",
      "/knowledge/c.md",
    ]);
    // The unchanged-elsewhere files are not downloaded again.
    expect(mock.state.downloadArgs.sort()).toEqual([
      "/knowledge/b.md",
      "/knowledge/c.md",
    ]);
    expect(cursor.cursor).not.toBe(firstCursor);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([
      "/knowledge/b.md",
      "/knowledge/c.md",
    ]);
  });

  test("keeps one cursor per folder and resumes all of them with continue", async () => {
    const mock = startMock({
      files: [
        mockFile({ path: "/Knowledge/a.md", content: "knowledge body" }),
        mockFile({ path: "/Specs/spec.md", content: "spec body" }),
      ],
    });
    const config = dropboxConfig(mock, { folders: ["/Knowledge", "/Specs"] });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const first = await collectDelta({
      config,
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    expect(upserts(first)).toHaveLength(2);

    // With several folders the watermark is a versioned per-folder envelope.
    const envelope = JSON.parse(cursor.cursor as string) as {
      v: number;
      cursors: Record<string, string>;
    };
    expect(envelope.v).toBe(1);
    expect(Object.keys(envelope.cursors).sort()).toEqual(["/Knowledge", "/Specs"]);

    mock.state.requests.length = 0;
    mock.state.continueCursors.length = 0;
    const second = await collectDelta({
      config,
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    expect(second).toHaveLength(0);
    // Both folders resume the native feed; no folder is re-listed from scratch.
    expect(mock.state.continueCursors).toHaveLength(2);
    expect(
      mock.state.requests.filter((entry) => entry === "POST /2/files/list_folder"),
    ).toHaveLength(0);
  });

  test("deletions of untracked paths are ignored", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/a.md", content: "alpha body" })],
    });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    deleteFile(mock.state, "/knowledge/never-seen.md");
    const events = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    expect(events).toHaveLength(0);
  });

  test("applies the extension allowlist and the download ceiling", async () => {
    const mock = startMock({
      files: [
        mockFile({ path: "/Knowledge/a.md", content: "markdown a" }),
        mockFile({ path: "/Knowledge/picture.png", content: "not really png" }),
        mockFile({ path: "/Knowledge/big.md", content: "x".repeat(500) }),
      ],
    });
    const events = await collectDelta({
      config: dropboxConfig(mock, {
        extensions: "md" as unknown as string[],
        maxFileBytes: 200,
      }),
      secrets: { accessToken: mock.state.token },
      cursor: { itemHashes: {} },
    });
    expect(upserts(events).map((event) => event.doc.externalId)).toEqual([
      "/knowledge/a.md",
    ]);
    expect(mock.state.downloadArgs).toEqual(["/knowledge/a.md"]);
  });

  test("restarts a folder when Dropbox resets the cursor", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/a.md", content: "alpha body" })],
    });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const first = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    expect(upserts(first)).toHaveLength(1);

    mock.state.resetNextContinue = true;
    mock.state.requests.length = 0;
    mock.state.downloadArgs.length = 0;
    const second = await collectDelta({
      config: dropboxConfig(mock),
      secrets: { accessToken: mock.state.token },
      cursor,
    });
    // Reset re-lists the folder, but the unchanged file is not re-downloaded.
    expect(upserts(second)).toHaveLength(0);
    expect(mock.state.downloadArgs).toHaveLength(0);
    expect(
      mock.state.requests.some((entry) => entry === "POST /2/files/list_folder"),
    ).toBe(true);
  });

  test("mints an access token from an encrypted refresh token during a sync", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/a.md", content: "refreshed body" })],
    });
    const events = await collectDelta({
      config: dropboxConfig(mock, { appKey: mock.state.appKey }),
      secrets: { refreshToken: mock.state.refreshToken },
      cursor: { itemHashes: {} },
    });
    expect(upserts(events)).toHaveLength(1);
    expect(mock.state.tokenRequests).toHaveLength(1);
    expect(mock.state.authorization.length).toBeGreaterThan(0);
    for (const header of mock.state.authorization) {
      expect(header).toBe(`Bearer ${mock.state.token}`);
    }
  });

  test("a rejected token becomes a scrubbed connector error", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/a.md" })],
    });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    let error: unknown;
    try {
      await collectDelta({
        config: dropboxConfig(mock),
        secrets: { accessToken: "revoked-access-token-value" },
        cursor,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).toContain("rejected the access token");
    expect((error as Error).message).not.toContain("revoked-access-token-value");
  });

  test("an abort stops the change feed and leaves the cursor untouched", async () => {
    const mock = startMock({
      files: [1, 2, 3].map((index) =>
        mockFile({ path: `/Knowledge/doc-${index}.md`, content: `body ${index}` }),
      ),
      delayMs: 30,
      pageSize: 1,
    });
    const plugin = createDropboxPlugin({ timeoutMs: 5_000 });
    const controller = new AbortController();
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events: ConnectorDeltaEvent[] = [];

    const running = (async () => {
      for await (const event of plugin.fetchDelta(
        dropboxConfig(mock),
        { accessToken: mock.state.token },
        cursor,
        controller.signal,
      )) {
        events.push(event);
      }
    })();

    await waitFor(() => mock.state.requests.length > 0);
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    expect(cursor.itemHashes).toEqual({});
    expect(cursor.cursor).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Full sync through the engine
// ---------------------------------------------------------------------------

describe("Dropbox syncConnectorSource", () => {
  test("ingests Dropbox files, resumes incrementally and retracts deletions", async () => {
    const mock = startMock({
      files: [
        mockFile({
          path: "/Knowledge/alpha.md",
          content: "# Alpha\n\nAlpha dropbox body.",
          serverModified: "2024-06-05T08:30:00Z",
        }),
        mockFile({ path: "/Knowledge/beta.txt", content: "Beta dropbox body." }),
      ],
      pageSize: 1,
    });
    const harness = engineSetup(dropboxConfig(mock), {
      accessToken: mock.state.token,
    });

    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(2);
    expect(result.itemsDeleted).toBe(0);
    expect(result.evidenceCount).toBeGreaterThanOrEqual(2);

    const alphaUri = "dropbox:///knowledge/alpha.md";
    const records = harness.engine.listEvidenceBySource(harness.scopeId, alphaUri, 50);
    expect(records.length).toBeGreaterThan(0);
    expect(records.map((record) => record.content ?? "").join("\n")).toContain(
      "Alpha dropbox body.",
    );
    expect(records[0]?.sourceClass).toBe("dropbox");
    expect(records[0]?.validAt).toBe(Date.parse("2024-06-05T08:30:00Z"));
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("/knowledge/alpha.md");
    expect(metadata.pathLower).toBe("/knowledge/alpha.md");
    expect(metadata.format).toBe("markdown");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(2);
    const cursor = harness.store.getCursor(harness.source.id);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([
      "/knowledge/alpha.md",
      "/knowledge/beta.txt",
    ]);
    expect(cursor.cursor?.length).toBeGreaterThan(0);

    // Second run: the change feed is resumed, nothing is downloaded.
    mock.state.requests.length = 0;
    mock.state.downloadArgs.length = 0;
    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.itemsDeleted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(mock.state.downloadArgs).toHaveLength(0);
    expect(
      mock.state.requests.some((entry) => entry === "POST /2/files/list_folder/continue"),
    ).toBe(true);
    expect(
      mock.state.requests.some((entry) => entry === "POST /2/files/list_folder"),
    ).toBe(false);

    // beta.txt is deleted in Dropbox: the engine retracts exactly that URI.
    deleteFile(mock.state, "/knowledge/beta.txt");
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsDeleted).toBe(1);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "dropbox:///knowledge/beta.txt",
        50,
      ),
    ).toHaveLength(0);
    expect(
      Object.keys(harness.store.getCursor(harness.source.id).itemHashes),
    ).toEqual(["/knowledge/alpha.md"]);
  });

  test("a deleted folder retracts every tracked descendant", async () => {
    const mock = startMock({
      files: [
        mockFile({ path: "/Knowledge/old/a.md", content: "old a body" }),
        mockFile({ path: "/Knowledge/old/sub/b.md", content: "old b body" }),
        mockFile({ path: "/Knowledge/keep/c.md", content: "keep c body" }),
      ],
      pageSize: 5,
    });
    const harness = engineSetup(dropboxConfig(mock), {
      accessToken: mock.state.token,
    });
    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(3);

    // Dropbox reports a folder deletion as ONE deleted entry for the folder;
    // the contained files are not journaled individually.
    deleteFolder(mock.state, "/knowledge/old");

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsDeleted).toBe(2);
    expect(second.itemsUpserted).toBe(0);
    for (const path of ["/knowledge/old/a.md", "/knowledge/old/sub/b.md"]) {
      expect(
        harness.engine.listEvidenceBySource(
          harness.scopeId,
          `dropbox://${path}`,
          50,
        ),
      ).toHaveLength(0);
    }
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "dropbox:///knowledge/keep/c.md",
        50,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      Object.keys(harness.store.getCursor(harness.source.id).itemHashes),
    ).toEqual(["/knowledge/keep/c.md"]);
  });

  test("a 409 reset reconciles files that vanished while the cursor was invalid", async () => {
    const mock = startMock({
      files: [
        mockFile({ path: "/Knowledge/keep.md", content: "keep body" }),
        mockFile({ path: "/Knowledge/gone.md", content: "gone body" }),
      ],
      pageSize: 5,
    });
    const harness = engineSetup(dropboxConfig(mock), {
      accessToken: mock.state.token,
    });
    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(2);

    // The file is permanently removed without a deletion event the saved
    // cursor can consume, and Dropbox invalidates the cursor.
    dropFileSilently(mock.state, "/knowledge/gone.md");
    mock.state.resetNextContinue = true;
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
    // Proof the reset actually restarted from a fresh list_folder snapshot.
    expect(
      mock.state.requests.some((entry) => entry === "POST /2/files/list_folder"),
    ).toBe(true);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "dropbox:///knowledge/gone.md",
        50,
      ),
    ).toHaveLength(0);
    expect(
      harness.engine.listEvidenceBySource(
        harness.scopeId,
        "dropbox:///knowledge/keep.md",
        50,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      Object.keys(harness.store.getCursor(harness.source.id).itemHashes),
    ).toEqual(["/knowledge/keep.md"]);
  });

  test("an updated file replaces its evidence text", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/alpha.md", content: "old dropbox marker" })],
    });
    const harness = engineSetup(dropboxConfig(mock), {
      accessToken: mock.state.token,
    });
    const uri = "dropbox:///knowledge/alpha.md";

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, uri, 50)
        .some((record) => record.content?.includes("old dropbox marker")),
    ).toBe(true);

    putFile(mock.state, mockFile({ path: "/Knowledge/alpha.md", content: "new dropbox marker" }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(mock.state.downloadArgs).toContain("/knowledge/alpha.md");
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.some((record) => record.content?.includes("old dropbox marker"))).toBe(false);
    expect(records.some((record) => record.content?.includes("new dropbox marker"))).toBe(true);
  });

  test("a rejected token fails the sync with a stored scrubbed error", async () => {
    const mock = startMock({
      files: [mockFile({ path: "/Knowledge/alpha.md" })],
    });
    const harness = engineSetup(dropboxConfig(mock), {
      accessToken: "revoked-access-token-value",
    });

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
    expect((error as Error).message).toContain("rejected the access token");
    expect((error as Error).message).not.toContain("revoked-access-token-value");
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).not.toContain("revoked-access-token-value");
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({});
  });
});
