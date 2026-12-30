/**
 * Nextcloud Sync connector against a hermetic mock Nextcloud server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of Nextcloud this
 * connector uses — the OCS user endpoint (`/ocs/v2.php/cloud/user`) and the
 * WebDAV files root (`/remote.php/dav/files/<user>/…` with `PROPFIND Depth:
 * 0|1`, `207 Multi-Status` bodies, `GET` downloads and HTTP Basic auth) — so
 * the tests exercise the real HTTP, XML-parsing and walk paths instead of a
 * stubbed `fetch`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  syncConnectorSource,
} from "../src/index.ts";
import {
  createNextcloudPlugin,
  normalizeNextcloudBaseUrl,
  normalizeNextcloudFolder,
  parseCsvList,
  parseHttpDate,
  parseMultiStatus,
  relPathFromDavHref,
  type NextcloudConfig,
} from "../src/nextcloud.ts";
import type { ConnectorDeltaEvent, ConnectorSyncCursor } from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock Nextcloud server
// ---------------------------------------------------------------------------

const DEFAULT_MODIFIED = "Tue, 05 Mar 2024 08:30:00 GMT";

interface MockFile {
  content: string;
  /** RFC 1123 `getlastmodified` value. */
  modified: string;
  etag: string;
  ocId: string;
}

interface MockState {
  username: string;
  appPassword: string;
  files: Map<string, MockFile>;
  /** When set, `/ocs/v2.php/cloud/user` answers with this status. */
  ocsStatus?: number;
  /** When set, every WebDAV request answers with this status. */
  davStatus?: number;
  delayMs: number;
  /** `"METHOD /path"` for every request the server saw. */
  requests: string[];
  /** Folder-relative paths of every body (GET) download. */
  downloads: string[];
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  close: () => void;
  host: string;
}

function putFile(
  state: MockState,
  path: string,
  content: string,
  modified = DEFAULT_MODIFIED,
): MockFile {
  const file: MockFile = {
    content,
    modified,
    etag: `"${sha256Hex(content).slice(0, 16)}"`,
    ocId: `oc-${sha256Hex(path).slice(0, 8)}`,
  };
  state.files.set(path, file);
  return file;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function xml(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function decodeBasic(header: string | null): { username: string; password: string } | undefined {
  if (header === null || !header.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  const index = decoded.indexOf(":");
  if (index < 0) return undefined;
  return { username: decoded.slice(0, index), password: decoded.slice(index + 1) };
}

function davHref(username: string, relPath: string, isCollection: boolean): string {
  const root = `/remote.php/dav/files/${encodeURIComponent(username)}`;
  if (relPath.length === 0) return `${root}/`;
  const encoded = relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${root}/${encoded}${isCollection ? "/" : ""}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function multiStatus(state: MockState, relPath: string, withChildren: boolean): Response {
  const entries: Array<{ relPath: string; isCollection: boolean; file?: MockFile }> = [
    { relPath, isCollection: true },
  ];
  if (withChildren) {
    const prefix = relPath.length === 0 ? "" : `${relPath}/`;
    const collections = new Set<string>();
    for (const [path, file] of state.files) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.length === 0) continue;
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        collections.add(rest.slice(0, slash));
        continue;
      }
      entries.push({ relPath: path, isCollection: false, file });
    }
    for (const name of [...collections].sort()) {
      entries.push({ relPath: `${prefix}${name}`, isCollection: true });
    }
  }

  const responses = entries.map((entry) => {
    const href = escapeXml(davHref(state.username, entry.relPath, entry.isCollection));
    const props: string[] = [];
    props.push(
      entry.isCollection
        ? "<d:resourcetype><d:collection/></d:resourcetype>"
        : "<d:resourcetype/>",
    );
    if (entry.file) {
      props.push(`<d:getetag>${escapeXml(entry.file.etag)}</d:getetag>`);
      props.push(`<d:getlastmodified>${escapeXml(entry.file.modified)}</d:getlastmodified>`);
      props.push(`<d:getcontentlength>${entry.file.content.length}</d:getcontentlength>`);
      props.push(`<oc:id>${escapeXml(entry.file.ocId)}</oc:id>`);
    } else {
      props.push(`<d:getetag>"dir-${escapeXml(sha256Hex(entry.relPath).slice(0, 8))}"</d:getetag>`);
    }
    return [
      "  <d:response>",
      `    <d:href>${href}</d:href>`,
      "    <d:propstat>",
      "      <d:prop>",
      ...props.map((prop) => `        ${prop}`),
      "      </d:prop>",
      "      <d:status>HTTP/1.1 200 OK</d:status>",
      "    </d:propstat>",
      "  </d:response>",
    ].join("\n");
  });

  const body = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">',
    ...responses,
    "</d:multistatus>",
  ].join("\n");
  return xml(body, 207);
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    username: "alice",
    appPassword: "app-pass",
    files: new Map<string, MockFile>(),
    delayMs: 0,
    requests: [],
    downloads: [],
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${request.method} ${url.pathname}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      const credentials = decodeBasic(request.headers.get("authorization"));
      if (
        credentials === undefined ||
        credentials.username !== state.username ||
        credentials.password !== state.appPassword
      ) {
        return xml("<d:error><s:message>Unauthorized</s:message></d:error>", 401);
      }

      if (url.pathname === "/ocs/v2.php/cloud/user") {
        if (state.ocsStatus !== undefined) {
          return xml(
            `<?xml version="1.0"?><ocs><meta><statuscode>${state.ocsStatus}</statuscode></meta></ocs>`,
            state.ocsStatus,
          );
        }
        return json({
          ocs: {
            meta: { status: "ok", statuscode: 200, message: "OK" },
            data: {
              id: state.username,
              "display-name": "Alice Example",
              email: "alice@example.org",
            },
          },
        });
      }

      const marker = "/remote.php/dav/files/";
      if (url.pathname.startsWith(marker)) {
        if (state.davStatus !== undefined) {
          return xml("<d:error/>", state.davStatus);
        }
        const segments = url.pathname
          .slice(marker.length)
          .split("/")
          .map((segment) => {
            try {
              return decodeURIComponent(segment);
            } catch {
              return segment;
            }
          });
        if ((segments[0] ?? "") !== state.username) {
          return xml("<d:error><s:message>Forbidden</s:message></d:error>", 403);
        }
        const relPath = segments.slice(1).join("/").replace(/\/+$/, "");

        if (request.method === "PROPFIND") {
          const depth = request.headers.get("depth") ?? "0";
          return multiStatus(state, relPath, depth === "1");
        }
        if (request.method === "GET") {
          const file = state.files.get(relPath);
          if (!file) return xml("<d:error/>", 404);
          state.downloads.push(relPath);
          return new Response(file.content, {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return xml("<d:error/>", 405);
      }

      return xml("<d:error><s:message>Not found</s:message></d:error>", 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, host: `127.0.0.1:${server.port}`, close };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type UpsertEvent = Extract<ConnectorDeltaEvent, { kind: "upsert" }>;
type DeleteEvent = Extract<ConnectorDeltaEvent, { kind: "delete" }>;

function upserts(events: ConnectorDeltaEvent[]): UpsertEvent[] {
  return events.filter((event): event is UpsertEvent => event.kind === "upsert");
}

function deletes(events: ConnectorDeltaEvent[]): DeleteEvent[] {
  return events.filter((event): event is DeleteEvent => event.kind === "delete");
}

/** Mirror the engine's cursor bookkeeping so the plugin sees real state. */
function applyEvents(cursor: ConnectorSyncCursor, events: ConnectorDeltaEvent[]): void {
  for (const event of events) {
    if (event.kind === "upsert") {
      cursor.itemHashes[event.doc.externalId] = event.doc.contentHash;
      continue;
    }
    if (event.kind === "delete") delete cursor.itemHashes[event.externalId];
  }
}

async function collect(
  plugin: ReturnType<typeof createNextcloudPlugin>,
  config: NextcloudConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal = new AbortController().signal,
): Promise<ConnectorDeltaEvent[]> {
  const events: ConnectorDeltaEvent[] = [];
  for await (const event of plugin.fetchDelta(config, secrets, cursor, signal)) {
    events.push(event);
  }
  return events;
}

function nextcloudConfig(baseUrl: string, extra: Partial<NextcloudConfig> = {}): NextcloudConfig {
  return { baseUrl, username: "alice", ...extra };
}

const SECRETS = { appPassword: "app-pass" };

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

describe("Nextcloud config", () => {
  test("describes the Nextcloud Sync plugin and its form", () => {
    const plugin = createNextcloudPlugin();
    expect(plugin.id).toBe("nextcloud");
    expect(plugin.label).toBe("Nextcloud Sync");
    expect(plugin.description).toMatch(/Nextcloud folders/i);
    expect(plugin.description).toMatch(/app password/i);

    const fields = new Map(plugin.configSchema.map((field) => [field.key, field]));
    expect(fields.get("baseUrl")?.type).toBe("url");
    expect(fields.get("baseUrl")?.required).toBe(true);
    expect(fields.get("baseUrl")?.placeholder).toBe("https://cloud.example.org");
    expect(fields.get("username")?.type).toBe("text");
    expect(fields.get("username")?.required).toBe(true);
    expect(fields.get("appPassword")?.type).toBe("secret");
    expect(fields.get("appPassword")?.required).toBe(true);
    expect(fields.get("appPassword")?.description).toBe(
      "Nextcloud Settings → Security → App passwords",
    );
    expect(fields.get("folders")?.type).toBe("csv");
    expect(fields.get("folders")?.placeholder).toBe("/Documents, /Notes");
    expect(fields.get("extensions")?.type).toBe("csv");
  });

  test("parseCsvList / folder normalization accept UI csv strings", () => {
    expect(parseCsvList(undefined)).toEqual([]);
    expect(parseCsvList(null)).toEqual([]);
    expect(parseCsvList("")).toEqual([]);
    expect(parseCsvList("/Documents, /Notes ,, /Documents")).toEqual(["/Documents", "/Notes"]);
    expect(parseCsvList(["pdf", " .md "])).toEqual(["pdf", ".md"]);
    expect(() => parseCsvList([{ nope: true }])).toThrow(/must be strings/);

    expect(normalizeNextcloudFolder("/Documents/")).toBe("Documents");
    expect(normalizeNextcloudFolder("Notes//Sub/")).toBe("Notes/Sub");
    expect(normalizeNextcloudFolder("./Notes")).toBe("Notes");
    expect(normalizeNextcloudFolder("/")).toBe("");
    expect(() => normalizeNextcloudFolder("../etc")).toThrow(/\.\./);

    expect(parseHttpDate("Tue, 05 Mar 2024 08:30:00 GMT")).toBe(
      Date.parse("2024-03-05T08:30:00Z"),
    );
    expect(parseHttpDate("not a date")).toBeUndefined();
    expect(parseHttpDate(undefined)).toBeUndefined();
  });

  test("base URLs and usernames are validated", () => {
    expect(normalizeNextcloudBaseUrl("https://cloud.example.org/")).toBe(
      "https://cloud.example.org",
    );
    expect(normalizeNextcloudBaseUrl("http://192.168.1.10:8080/nc/")).toBe(
      "http://192.168.1.10:8080/nc",
    );
    expect(() => normalizeNextcloudBaseUrl("cloud.example.org")).toThrow(/http:\/\//);
    expect(() => normalizeNextcloudBaseUrl("ftp://cloud.example.org")).toThrow(/http:\/\//);
    expect(() => normalizeNextcloudBaseUrl("https://host/?q=1")).toThrow(/query/);
    expect(() => normalizeNextcloudBaseUrl("")).toThrow(/required/);

    const plugin = createNextcloudPlugin();
    expect(() =>
      plugin.validateConfig({ baseUrl: "https://cloud.example.org", username: "alice" }),
    ).not.toThrow();
    expect(() =>
      plugin.validateConfig({
        baseUrl: "https://cloud.example.org",
        username: " alice ",
        folders: "/Documents, /Notes",
        extensions: "pdf, md",
        maxFileBytes: 1024,
        maxFiles: 10,
      }),
    ).not.toThrow();
    expect(() => plugin.validateConfig({ baseUrl: "ftp://cloud.example.org", username: "alice" })).toThrow(
      /http:\/\//,
    );
    expect(() =>
      plugin.validateConfig({ baseUrl: "https://cloud.example.org", username: "al/ice" }),
    ).toThrow(/slash/);
    expect(() => plugin.validateConfig({ baseUrl: "https://cloud.example.org" } as NextcloudConfig)).toThrow(
      /username is required/,
    );
    expect(() =>
      plugin.validateConfig({
        baseUrl: "https://cloud.example.org",
        username: "alice",
        folders: "../secrets",
      }),
    ).toThrow(/\.\./);
    expect(() =>
      plugin.validateConfig({ baseUrl: "https://cloud.example.org", username: "alice", maxFiles: 0 }),
    ).toThrow(/positive integer/);
    expect(() =>
      plugin.validateConfig({
        baseUrl: "https://cloud.example.org",
        username: "alice",
        maxFileBytes: "huge" as unknown as number,
      }),
    ).toThrow(/positive integer/);
  });

  test("a plaintext appPassword or any other credential in config is rejected", () => {
    const plugin = createNextcloudPlugin();
    const base = { baseUrl: "https://cloud.example.org", username: "alice" };
    const bad = (extra: Record<string, unknown>): NextcloudConfig =>
      ({ ...base, ...extra }) as unknown as NextcloudConfig;

    expect(() => plugin.validateConfig(bad({ appPassword: "plaintext" }))).toThrow(
      /appPassword must be supplied in secrets, not config/,
    );
    expect(() => plugin.validateConfig(bad({ app_password: "plaintext" }))).toThrow(
      /app_password must be supplied in secrets, not config/,
    );
    expect(() => plugin.validateConfig(bad({ password: "plaintext" }))).toThrow(
      /password must be supplied in secrets, not config/,
    );
    expect(() => plugin.validateConfig(bad({ token: "plaintext" }))).toThrow(
      /token must be supplied in secrets, not config/,
    );
    expect(() => plugin.validateConfig(bad({ secret: "plaintext" }))).toThrow(
      /secret must be supplied in secrets, not config/,
    );
    // Untouched form fields round-trip as empty strings and are tolerated.
    expect(() => plugin.validateConfig(bad({ appPassword: "" }))).not.toThrow();
  });

  test("parseMultiStatus reads Multi-Status XML without an XML library", () => {
    const body = [
      '<?xml version="1.0"?>',
      '<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">',
      "  <d:response>",
      "    <d:href>/remote.php/dav/files/alice/</d:href>",
      "    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>",
      "  </d:response>",
      "  <d:response>",
      "    <d:href>/remote.php/dav/files/alice/Notes/My%20Note.md</d:href>",
      "    <d:propstat>",
      "      <d:prop>",
      "        <d:getetag>&quot;abc123&quot;</d:getetag>",
      "        <d:getlastmodified>Tue, 05 Mar 2024 08:30:00 GMT</d:getlastmodified>",
      "        <d:getcontentlength>42</d:getcontentlength>",
      "        <d:resourcetype/>",
      "        <oc:id>00000042oc</oc:id>",
      "      </d:prop>",
      "      <d:status>HTTP/1.1 200 OK</d:status>",
      "    </d:propstat>",
      "  </d:response>",
      "  <d:response>",
      "    <d:href>https://cloud.example.org/remote.php/dav/files/bob/Other.md</d:href>",
      "    <d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat>",
      "  </d:response>",
      "</d:multistatus>",
    ].join("\n");

    const resources = parseMultiStatus(body, "alice");
    // The foreign (`bob`) response is ignored, never ingested under `alice`.
    expect(resources).toHaveLength(2);
    expect(resources[0]).toMatchObject({ relPath: "", isCollection: true });
    expect(resources[1]).toMatchObject({
      relPath: "Notes/My Note.md",
      isCollection: false,
      etag: '"abc123"',
      ocId: "00000042oc",
      contentLength: 42,
    });
    expect(resources[1]?.lastModified).toBe("Tue, 05 Mar 2024 08:30:00 GMT");

    // Prefix-free namespaces are accepted too.
    expect(
      parseMultiStatus(
        "<multistatus><response><href>/remote.php/dav/files/alice/A.txt</href><propstat><prop><resourcetype/><getetag>e1</getetag></prop></propstat></response></multistatus>",
        "alice",
      ),
    ).toEqual([
      expect.objectContaining({ relPath: "A.txt", isCollection: false, etag: "e1" }),
    ]);

    expect(relPathFromDavHref("/remote.php/dav/files/alice/A/B/", "alice")).toBe("A/B");
    expect(relPathFromDavHref("/elsewhere/alice/A.txt", "alice")).toBeUndefined();
    expect(relPathFromDavHref("", "alice")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("Nextcloud verify", () => {
  test("reads the OCS user record and reports the display name", async () => {
    const mock = startMock();
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(nextcloudConfig(mock.baseUrl), SECRETS);
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.message).toBe("Connected to Nextcloud as Alice Example (alice)");
    expect(mock.state.requests).toContain("GET /ocs/v2.php/cloud/user");
  });

  test("maps 401 to a plain-language rejection and never echoes the secret", async () => {
    const mock = startMock();
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(nextcloudConfig(mock.baseUrl), {
      appPassword: "wrong-app-password-value",
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toContain("HTTP 401");
    expect(result.message).not.toContain("wrong-app-password-value");
  });

  test("falls back to PROPFIND Depth: 0 when the OCS API is restricted (403)", async () => {
    const mock = startMock({ ocsStatus: 403 });
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(nextcloudConfig(mock.baseUrl), SECRETS);
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(207);
    expect(result.message).toBe("Connected to Nextcloud WebDAV as alice");
    expect(mock.state.requests).toContain("PROPFIND /remote.php/dav/files/alice/");
  });

  test("a 401 from the WebDAV fallback still fails with statusCode 401", async () => {
    const mock = startMock({ ocsStatus: 403, davStatus: 401 });
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(nextcloudConfig(mock.baseUrl), SECRETS);
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toContain("HTTP 401");
  });

  test("accepts password/token secret names and requires a credential", async () => {
    const mock = startMock();
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    expect((await plugin.verify(nextcloudConfig(mock.baseUrl), { password: "app-pass" })).ok).toBe(true);
    expect((await plugin.verify(nextcloudConfig(mock.baseUrl), { token: "app-pass" })).ok).toBe(true);

    const missing = await plugin.verify(nextcloudConfig(mock.baseUrl), {});
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(/app password is required/i);

    const invalid = await plugin.verify(
      { baseUrl: "ftp://cloud.example.org", username: "alice" },
      SECRETS,
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toMatch(/http:\/\//);
  });

  test("network errors are scrubbed of the secret", async () => {
    const plugin = createNextcloudPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED with secret-app-password");
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify(
      { baseUrl: "http://127.0.0.1:9", username: "alice" },
      { appPassword: "secret-app-password" },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("secret-app-password");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Delta sync
// ---------------------------------------------------------------------------

describe("Nextcloud delta sync", () => {
  test("walks nested folders and emits provenance-rich upserts", async () => {
    const mock = startMock();
    const rootFile = putFile(mock.state, "Notes.md", "# Notes\n\nroot marker alpha");
    putFile(
      mock.state,
      "Documents/Invoice.txt",
      "nested invoice marker beta",
      "Wed, 06 Mar 2024 09:15:00 GMT",
    );
    const deepFile = putFile(
      mock.state,
      "Documents/Sub/Deep.md",
      "# Deep\n\ndeep marker gamma",
      "Thu, 07 Mar 2024 10:45:00 GMT",
    );

    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);

    const ingested = upserts(events);
    expect(ingested.map((event) => event.doc.externalId)).toEqual([
      "Documents/Invoice.txt",
      "Documents/Sub/Deep.md",
      "Notes.md",
    ]);
    expect(deletes(events)).toHaveLength(0);

    const deep = ingested.find((event) => event.doc.externalId === "Documents/Sub/Deep.md");
    expect(deep).toBeDefined();
    const doc = deep!.doc;
    expect(doc.sourceUri).toBe(`nextcloud://${mock.host}/alice/Documents/Sub/Deep.md`);
    expect(doc.title).toBe("Deep");
    expect(doc.content).toContain("deep marker gamma");
    expect(doc.content).toContain("Folder: /Documents/Sub");
    expect(doc.content).toContain("File: Deep.md");
    expect(doc.content).toContain("Modified: Thu, 07 Mar 2024 10:45:00 GMT");
    expect(doc.validAt).toBe(Date.parse("2024-03-07T10:45:00Z"));
    expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.metadata.ocId).toBe(deepFile.ocId);
    expect(doc.metadata.folder).toBe("/Documents/Sub");
    expect(doc.metadata.etag).toContain(deepFile.etag);
    expect(doc.metadata.path).toBe("Documents/Sub/Deep.md");
    expect(doc.metadata.filename).toBe("Deep.md");
    expect(doc.metadata.format).toBe("markdown");
    expect(doc.metadata.lastModified).toBe("Thu, 07 Mar 2024 10:45:00 GMT");

    const root = ingested.find((event) => event.doc.externalId === "Notes.md");
    expect(root?.doc.sourceUri).toBe(`nextcloud://${mock.host}/alice/Notes.md`);
    expect(root?.doc.metadata.ocId).toBe(rootFile.ocId);
    expect(root?.doc.metadata.folder).toBe("/");
    // A file whose Markdown already opens with its own heading keeps it once.
    expect(root?.doc.content.match(/^# Notes$/gm)).toHaveLength(1);

    // Nested folders were listed with Depth: 1 (root, Documents, Documents/Sub).
    const propfinds = mock.state.requests.filter((entry) => entry.startsWith("PROPFIND"));
    expect(propfinds).toHaveLength(3);
    expect(cursor.cursor).toContain("fingerprints");
  });

  test("skips unchanged files by ETag before downloading the body", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "# Notes\n\nbody");
    putFile(mock.state, "Documents/A.txt", "alpha body");

    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };

    const first = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);
    expect(upserts(first)).toHaveLength(2);
    expect(mock.state.downloads).toEqual(["Documents/A.txt", "Notes.md"]);
    applyEvents(cursor, first);

    const second = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);
    expect(upserts(second)).toHaveLength(0);
    expect(deletes(second)).toHaveLength(0);
    // No body was downloaded again: the ETags matched.
    expect(mock.state.downloads).toEqual(["Documents/A.txt", "Notes.md"]);
    // The listings still ran, so a new or vanished file is still detected.
    expect(mock.state.requests.filter((entry) => entry.startsWith("PROPFIND"))).toHaveLength(4);
  });

  test("re-downloads a modified file and emits a new contentHash", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "# Notes\n\nold nextcloud marker");
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };

    const first = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);
    const before = upserts(first)[0]!;
    applyEvents(cursor, first);

    putFile(mock.state, "Notes.md", "# Notes\n\nnew nextcloud marker");
    const second = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);
    const after = upserts(second)[0]!;
    expect(after.doc.content).toContain("new nextcloud marker");
    expect(after.doc.content).not.toContain("old nextcloud marker");
    expect(after.doc.contentHash).not.toBe(before.doc.contentHash);
    expect(mock.state.downloads).toEqual(["Notes.md", "Notes.md"]);
  });

  test("emits delete events for removed and moved files", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "root body");
    putFile(mock.state, "Documents/Old.txt", "old location body");

    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    applyEvents(cursor, await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor));
    expect(Object.keys(cursor.itemHashes).sort()).toEqual(["Documents/Old.txt", "Notes.md"]);

    // Notes.md is deleted; Old.txt moves to Documents/New.txt.
    mock.state.files.delete("Notes.md");
    mock.state.files.delete("Documents/Old.txt");
    putFile(mock.state, "Documents/New.txt", "new location body");

    const events = await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, cursor);
    expect(deletes(events).map((event) => event.externalId).sort()).toEqual([
      "Documents/Old.txt",
      "Notes.md",
    ]);
    expect(deletes(events).every((event) => event.sourceUri.startsWith(`nextcloud://${mock.host}/alice/`))).toBe(
      true,
    );
    expect(
      deletes(events).find((event) => event.externalId === "Notes.md")?.sourceUri,
    ).toBe(`nextcloud://${mock.host}/alice/Notes.md`);
    expect(upserts(events).map((event) => event.doc.externalId)).toEqual(["Documents/New.txt"]);
  });

  test("honours the extension filter and the per-file byte ceiling", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "# Notes\n\nkept");
    putFile(mock.state, "Documents/Archive.zip", "PK\u0003\u0004 binary-ish");
    putFile(mock.state, "Documents/Big.txt", "x".repeat(64));

    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collect(
      plugin,
      nextcloudConfig(mock.baseUrl, { extensions: "md, .txt", maxFileBytes: 32 }),
      SECRETS,
      cursor,
    );

    expect(upserts(events).map((event) => event.doc.externalId)).toEqual(["Notes.md"]);
    // Filtered out before download; too large is skipped before download.
    expect(mock.state.downloads).toEqual(["Notes.md"]);
    expect(cursor.cursor).not.toContain("Big.txt");
  });

  test("restricts the walk to the configured folders", async () => {
    const mock = startMock();
    putFile(mock.state, "Documents/In.txt", "inside folder");
    putFile(mock.state, "Photos/Out.txt", "outside folder");

    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });
    const cursor: ConnectorSyncCursor = { itemHashes: {} };
    const events = await collect(
      plugin,
      nextcloudConfig(mock.baseUrl, { folders: "/Documents" }),
      SECRETS,
      cursor,
    );
    expect(upserts(events).map((event) => event.doc.externalId)).toEqual(["Documents/In.txt"]);
    expect(mock.state.requests.some((entry) => entry.includes("Photos"))).toBe(false);
  });

  test("honours an abort signal before and during the walk", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "body");
    const plugin = createNextcloudPlugin({ timeoutMs: 5_000 });

    const pre = new AbortController();
    pre.abort();
    let preError: unknown;
    try {
      await collect(plugin, nextcloudConfig(mock.baseUrl), SECRETS, { itemHashes: {} }, pre.signal);
    } catch (caught) {
      preError = caught;
    }
    expect(preError).toBeInstanceOf(CortexError);
    expect((preError as CortexError).code).toBe("aborted");
    expect(mock.state.requests).toHaveLength(0);

    const slow = startMock({ delayMs: 30 });
    putFile(slow.state, "Notes.md", "body");
    const controller = new AbortController();
    const running = collect(
      plugin,
      nextcloudConfig(slow.baseUrl),
      SECRETS,
      { itemHashes: {} },
      controller.signal,
    );
    await waitFor(() => slow.state.requests.length > 0);
    controller.abort();
    let midError: unknown;
    try {
      await running;
    } catch (caught) {
      midError = caught;
    }
    expect((midError as CortexError).code).toBe("aborted");
  });
});

// ---------------------------------------------------------------------------
// Engine integration
// ---------------------------------------------------------------------------

function engineSetup(
  mock: MockServer,
  config: NextcloudConfig,
  secrets: Record<string, string> = { appPassword: mock.state.appPassword },
) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:nextcloud", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("nextcloud-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createNextcloudPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "nextcloud",
    scopeId,
    name: "Nextcloud",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

describe("Nextcloud sync integration", () => {
  test("ingests Nextcloud files as signed evidence, then skips unchanged runs", async () => {
    const mock = startMock();
    const file = putFile(
      mock.state,
      "Documents/Plan.md",
      "# Plan\n\nquarterly plan marker delta",
      "Fri, 08 Mar 2024 11:00:00 GMT",
    );
    const harness = engineSetup(mock, {
      baseUrl: mock.baseUrl,
      username: "alice",
      folders: "/Documents",
      extensions: "md",
    });

    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(result.itemsDeleted).toBe(0);
    expect(result.evidenceCount).toBeGreaterThanOrEqual(1);

    const uri = `nextcloud://${mock.host}/alice/Documents/Plan.md`;
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]?.sourceClass).toBe("nextcloud");
    expect(records[0]?.validAt).toBe(Date.parse("2024-03-08T11:00:00Z"));
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("# Plan");
    expect(content).toContain("Folder: /Documents");
    expect(content).toContain("quarterly plan marker delta");

    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("Documents/Plan.md");
    expect(metadata.ocId).toBe(file.ocId);
    expect(metadata.folder).toBe("/Documents");
    expect(String(metadata.etag)).toContain(file.etag);

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(1);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "Documents/Plan.md",
    ]);

    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(harness.store.get(harness.source.id)?.lastStatus).toBe("ok");
  });

  test("a file deleted upstream is retracted exactly (never its path-prefixed sibling)", async () => {
    const mock = startMock();
    putFile(mock.state, "Documents/Plan.md", "plan marker text");
    putFile(mock.state, "Documents/Plan.md.bak", "backup marker text");
    const harness = engineSetup(mock, { baseUrl: mock.baseUrl, username: "alice" });

    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    const planUri = `nextcloud://${mock.host}/alice/Documents/Plan.md`;
    const backupUri = `${planUri}.bak`;
    const backupBefore = harness.engine.listEvidenceBySource(harness.scopeId, backupUri, 50);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, planUri, 50).length).toBeGreaterThan(0);
    expect(backupBefore.length).toBeGreaterThan(0);

    mock.state.files.delete("Documents/Plan.md");
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, planUri, 500)).toHaveLength(0);
    expect(
      harness.engine
        .listEvidenceBySource(harness.scopeId, backupUri, 500)
        .map((record) => record.id)
        .sort(),
    ).toEqual(backupBefore.map((record) => record.id).sort());
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "Documents/Plan.md.bak",
    ]);
  });

  test("a rejected app password fails the sync with a scrubbed error", async () => {
    const mock = startMock();
    putFile(mock.state, "Notes.md", "body");
    const harness = engineSetup(
      mock,
      { baseUrl: mock.baseUrl, username: "alice" },
      { appPassword: "revoked-app-password-value" },
    );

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
    expect((error as Error).message).toContain("HTTP 401");
    expect((error as Error).message).not.toContain("revoked-app-password-value");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toContain("HTTP 401");
    expect(row?.lastError).not.toContain("revoked-app-password-value");
  });
});
