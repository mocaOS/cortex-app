/**
 * WebDAV Sync connector against a hermetic mock WebDAV server.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of WebDAV the
 * connector uses — `PROPFIND Depth: 0/1` with `207 Multi-Status` XML (nested
 * collections, ETags, RFC 1123 mtimes, XML entities), `GET`, `OPTIONS`, `HEAD`
 * and Basic/Bearer auth — so the tests exercise the real HTTP, XML and
 * traversal paths instead of a stubbed `fetch`.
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
  buildWebDavAuthHeader,
  createWebDavPlugin,
  normalizeWebDavBaseUrl,
  parseWebDavExtensions,
  parseWebDavFolders,
  parseWebDavMultistatus,
  webDavFileFingerprint,
} from "../src/webdav.ts";
import type { WebDavConfig, WebDavResource } from "../src/webdav.ts";
import type { ConnectorDeltaEvent, ConnectorDocument } from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock WebDAV server
// ---------------------------------------------------------------------------

const DEFAULT_MTIME = Date.parse("2024-03-04T10:00:00Z");

interface MockFile {
  content: Uint8Array;
  mtime: number;
  etag: string;
}

interface MockRequest {
  method: string;
  path: string;
  depth: string | null;
}

interface MockState {
  files: Map<string, MockFile>;
  /** Collections stay on the server even when their last file is deleted. */
  directories: Set<string>;
  username: string;
  password: string;
  bearerToken?: string;
  requireAuth: boolean;
  /** When set, every PROPFIND answers with this status (fallback tests). */
  propfindStatus?: number;
  delayMs: number;
  requests: MockRequest[];
  getCount: number;
  addFile: (path: string, content: string, mtime?: number, etag?: string) => MockFile;
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  host: string;
  close: () => void;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function encodeHref(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function pathParent(path: string): string {
  if (path === "/") return "/";
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function knownDirectory(state: MockState, path: string): boolean {
  if (path === "/") return true;
  if (state.directories.has(path)) return true;
  const prefix = `${path}/`;
  for (const filePath of state.files.keys()) {
    if (filePath.startsWith(prefix)) return true;
  }
  return false;
}

function directoryChildren(state: MockState, directory: string): WebDavResource[] {
  const children: WebDavResource[] = [];
  for (const dir of state.directories) {
    if (dir !== directory && pathParent(dir) === directory) {
      children.push({
        href: dir,
        path: dir,
        name: dir.slice(dir.lastIndexOf("/") + 1),
        isCollection: true,
      });
    }
  }
  for (const filePath of state.files.keys()) {
    if (pathParent(filePath) === directory) {
      children.push({
        href: filePath,
        path: filePath,
        name: filePath.slice(filePath.lastIndexOf("/") + 1),
        isCollection: false,
      });
    }
  }
  return children.sort((a, b) => a.path.localeCompare(b.path));
}

function responseEntry(state: MockState, resource: WebDavResource): string {
  const file = state.files.get(resource.path);
  const mtime = file?.mtime ?? DEFAULT_MTIME;
  const props = [
    `<D:getlastmodified>${new Date(mtime).toUTCString()}</D:getlastmodified>`,
    resource.isCollection
      ? "<D:resourcetype><D:collection/></D:resourcetype>"
      : "<D:resourcetype/>",
  ];
  if (file !== undefined) {
    props.unshift(`<D:getetag>"${escapeXml(file.etag)}"</D:getetag>`);
    props.push(`<D:getcontentlength>${file.content.byteLength}</D:getcontentlength>`);
  }
  return (
    "<D:response>" +
    `<D:href>${encodeHref(resource.path)}</D:href>` +
    "<D:propstat><D:prop>" +
    props.join("") +
    "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
    "</D:response>"
  );
}

function multistatus(state: MockState, resources: WebDavResource[]): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:multistatus xmlns:D="DAV:" xmlns:nc="http://nextcloud.org/ns">' +
    resources.map((resource) => responseEntry(state, resource)).join("") +
    "</D:multistatus>"
  );
}

function xml(body: string, status = 207): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function authorized(request: Request, state: MockState): boolean {
  const header = request.headers.get("authorization") ?? "";
  if (state.bearerToken !== undefined && header === `Bearer ${state.bearerToken}`) return true;
  const expected = `Basic ${Buffer.from(`${state.username}:${state.password}`, "utf8").toString("base64")}`;
  return header === expected;
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const files = new Map<string, MockFile>();
  const directories = new Set<string>(["/"]);
  let counter = 0;
  const state: MockState = {
    files,
    directories,
    username: "alice",
    password: "app-password",
    requireAuth: true,
    delayMs: 0,
    requests: [],
    getCount: 0,
    addFile(
      filePath: string,
      content: string,
      mtime: number = DEFAULT_MTIME,
      etag?: string,
    ): MockFile {
      counter += 1;
      const file: MockFile = {
        content: new TextEncoder().encode(content),
        mtime,
        etag: etag ?? `v${counter}`,
      };
      files.set(filePath, file);
      let parent = pathParent(filePath);
      while (!directories.has(parent)) {
        directories.add(parent);
        parent = pathParent(parent);
      }
      return file;
    },
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const path = decodeURIComponent(url.pathname).replace(/\/+$/, "") || "/";
      state.requests.push({ method, path, depth: request.headers.get("depth") });
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      if (state.requireAuth && !authorized(request, state)) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="webdav"' },
        });
      }

      if (method === "PROPFIND") {
        if (state.propfindStatus !== undefined) {
          return new Response("method not allowed", { status: state.propfindStatus });
        }
        const file = state.files.get(path);
        if (file === undefined && !knownDirectory(state, path)) {
          return new Response("not found", { status: 404 });
        }
        if (file !== undefined) {
          return xml(
            multistatus(state, [
              { href: path, path, name: path.slice(path.lastIndexOf("/") + 1), isCollection: false },
            ]),
          );
        }
        const self: WebDavResource = {
          href: path,
          path,
          name: path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1),
          isCollection: true,
        };
        const depth = request.headers.get("depth") ?? "0";
        const entries =
          depth === "1" ? [self, ...directoryChildren(state, path)] : [self];
        return xml(multistatus(state, entries));
      }

      if (method === "GET") {
        state.getCount += 1;
        const file = state.files.get(path);
        if (file === undefined) return new Response("not found", { status: 404 });
        return new Response(file.content, {
          status: 200,
          headers: {
            etag: `"${file.etag}"`,
            "content-type": "application/octet-stream",
          },
        });
      }

      if (method === "OPTIONS") {
        return new Response(null, { status: 200, headers: { DAV: "1, 2" } });
      }
      if (method === "HEAD") {
        return new Response(null, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, host: `127.0.0.1:${server.port}`, close };
}

function seedMock(mock: MockServer): void {
  mock.state.addFile("/docs/readme.md", "# Readme\n\nHello WebDAV docs.");
  mock.state.addFile("/docs/nested/deep.txt", "deep note from a nested folder");
  mock.state.addFile("/notes/plan.md", "# Plan\n\nQ3 notes.");
  mock.state.addFile("/docs/raw.bin", "\u0000\u0001binary");
  mock.state.addFile("/docs/photo.png", "not-an-image-but-filtered-by-extension");
  mock.state.addFile("/elsewhere/ignored.md", "# Elsewhere\n\nOutside the configured folders.");
}

function mutateFile(mock: MockServer, path: string, content: string): void {
  const existing = mock.state.files.get(path);
  mock.state.files.set(path, {
    content: new TextEncoder().encode(content),
    mtime: DEFAULT_MTIME + 3_600_000,
    etag: `${existing?.etag ?? "v"}-edited`,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function collect(events: AsyncIterable<ConnectorDeltaEvent>): Promise<ConnectorDeltaEvent[]> {
  const out: ConnectorDeltaEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function upserts(events: ConnectorDeltaEvent[]): ConnectorDocument[] {
  return events.filter((event) => event.kind === "upsert").map((event) => event.doc);
}

function deletes(events: ConnectorDeltaEvent[]): Array<{ externalId: string; sourceUri: string }> {
  return events
    .filter((event): event is { kind: "delete"; externalId: string; sourceUri: string } => event.kind === "delete")
    .map((event) => ({ externalId: event.externalId, sourceUri: event.sourceUri }));
}

function plugin(): ReturnType<typeof createWebDavPlugin> {
  return createWebDavPlugin({ timeoutMs: 5_000 });
}

function engineSetup(mock: MockServer, config: WebDavConfig, secrets: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:webdav", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("webdav-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createWebDavPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "webdav",
    scopeId,
    name: "WebDAV",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, source };
}

// ---------------------------------------------------------------------------
// Multi-Status XML parser
// ---------------------------------------------------------------------------

describe("parseWebDavMultistatus", () => {
  test("is namespace-agnostic and decodes entities and percent-encoded hrefs", () => {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:nc="http://nextcloud.org/ns">
  <D:response>
    <D:href>/dav/docs/</D:href>
    <D:propstat>
      <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <d:response>
    <d:href>/dav/docs/a%20b.md</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>W/"abc-123"</d:getetag>
        <d:getlastmodified>Mon, 04 Mar 2024 10:00:00 GMT</d:getlastmodified>
        <d:getcontentlength>42</d:getcontentlength>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><d:getcontenttype/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
  <response>
    <href>http://example.test/dav/docs/&amp;more.txt</href>
    <propstat><prop><getetag>"e2"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>
  </response>
</D:multistatus>`;

    const resources = parseWebDavMultistatus(body, "http://example.test/dav");
    expect(resources).toHaveLength(3);

    const collection = resources[0] as WebDavResource;
    expect(collection.path).toBe("/dav/docs");
    expect(collection.isCollection).toBe(true);
    expect(collection.name).toBe("docs");

    const file = resources[1] as WebDavResource;
    expect(file.path).toBe("/dav/docs/a b.md");
    expect(file.name).toBe("a b.md");
    expect(file.isCollection).toBe(false);
    expect(file.etag).toBe('W/"abc-123"');
    expect(file.contentLength).toBe(42);
    expect(file.lastModified).toBe(Date.parse("2024-03-04T10:00:00Z"));

    const unquoted = resources[2] as WebDavResource;
    expect(unquoted.path).toBe("/dav/docs/&more.txt");
    expect(unquoted.etag).toBe('"e2"');
  });

  test("returns [] for junk instead of throwing", () => {
    expect(parseWebDavMultistatus("", "http://host")).toEqual([]);
    expect(parseWebDavMultistatus("not xml at all", "http://host")).toEqual([]);
  });

  test("resolves relative hrefs against the base URL and skips empty ones", () => {
    const body =
      "<multistatus>" +
      "<response><href>docs/a.md</href></response>" +
      "<response><href></href></response>" +
      "<response><href>/dav/b.md?download=1</href></response>" +
      "</multistatus>";
    const resources = parseWebDavMultistatus(body, "http://host/dav/");
    expect(resources.map((resource) => resource.path)).toEqual(["/dav/docs/a.md", "/dav/b.md"]);
  });
});

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

describe("WebDAV config helpers", () => {
  test("normalizes base URLs and rejects bad schemes/queries", () => {
    expect(normalizeWebDavBaseUrl("https://cloud.example.org/")).toBe("https://cloud.example.org");
    expect(normalizeWebDavBaseUrl("http://nuc:5005/webdav/")).toBe("http://nuc:5005/webdav");
    expect(normalizeWebDavBaseUrl("https://user:pass@host/dav")).toBe("https://host/dav");
    expect(() => normalizeWebDavBaseUrl("ftp://host")).toThrow(/http:\/\//);
    expect(() => normalizeWebDavBaseUrl("host/dav")).toThrow(/http:\/\//);
    expect(() => normalizeWebDavBaseUrl("https://host/dav?x=1")).toThrow(/query/);
  });

  test("folders accept csv strings, absolute URLs and numbers", () => {
    expect(parseWebDavFolders(undefined)).toEqual(["/"]);
    expect(parseWebDavFolders("")).toEqual(["/"]);
    expect(parseWebDavFolders("/docs, /notes/")).toEqual(["/docs", "/notes"]);
    expect(parseWebDavFolders(["docs", "/docs"])).toEqual(["/docs"]);
    expect(parseWebDavFolders("https://host/dav/files/alice/Projects")).toEqual([
      "/dav/files/alice/Projects",
    ]);
    expect(parseWebDavFolders("https://host/dav/Meine%20Dokumente/%C3%9Cbersicht")).toEqual([
      "/dav/Meine Dokumente/Übersicht",
    ]);
    expect(() => parseWebDavFolders("/../etc")).toThrow(/\.\./);
    expect(() => parseWebDavFolders("/docs?x=1")).toThrow(/query/);
  });

  test("extensions are lower-cased, dotless and defaulted", () => {
    expect(parseWebDavExtensions(undefined)).toEqual([
      "md",
      "txt",
      "pdf",
      "docx",
      "pptx",
      "html",
      "csv",
      "json",
      "yaml",
    ]);
    expect(parseWebDavExtensions(" .MD, txt ,.Pdf")).toEqual(["md", "txt", "pdf"]);
    expect(() => parseWebDavExtensions("md,??")).toThrow(/not valid/);
  });

  test("validateConfig accepts UI csv strings and rejects plaintext secrets", () => {
    const webdav = plugin();
    expect(() =>
      webdav.validateConfig({
        baseUrl: "http://host/dav",
        folders: "/docs, /notes" as unknown as string[],
        extensions: ".md,.txt" as unknown as string[],
        username: "alice",
        maxFileBytes: "2048" as unknown as number,
      }),
    ).not.toThrow();

    expect(() => webdav.validateConfig({ baseUrl: "ftp://host" })).toThrow(/http:\/\//);
    expect(() =>
      webdav.validateConfig({ baseUrl: "http://host", password: "secret" } as unknown as WebDavConfig),
    ).toThrow(/password must be supplied in secrets/);
    expect(() =>
      webdav.validateConfig({ baseUrl: "http://host", secret: "secret" } as unknown as WebDavConfig),
    ).toThrow(/secret must be supplied in secrets/);
    expect(() =>
      webdav.validateConfig({ baseUrl: "http://host", token: "t" } as unknown as WebDavConfig),
    ).toThrow(/token must be supplied in secrets/);
    // Untouched empty form fields are tolerated.
    expect(() =>
      webdav.validateConfig({ baseUrl: "http://host", password: "" } as unknown as WebDavConfig),
    ).not.toThrow();
  });

  test("auth prefers a Bearer token and otherwise uses Basic", () => {
    expect(
      buildWebDavAuthHeader({ baseUrl: "http://host", username: "alice" }, { password: "pw" }),
    ).toBe(`Basic ${Buffer.from("alice:pw", "utf8").toString("base64")}`);
    expect(
      buildWebDavAuthHeader({ baseUrl: "http://host", username: "alice" }, { token: "tok" }),
    ).toBe("Bearer tok");
    expect(buildWebDavAuthHeader({ baseUrl: "http://host" }, {})).toBeUndefined();
    expect(buildWebDavAuthHeader({ baseUrl: "http://host", username: "u" }, {})).toBe(
      `Basic ${Buffer.from("u:", "utf8").toString("base64")}`,
    );
  });

  test("fingerprints prefer ETag and fall back to mtime + size", () => {
    expect(webDavFileFingerprint({ etag: 'W/"abc"' })).toBe("abc");
    expect(webDavFileFingerprint({ etag: '"plain"' })).toBe("plain");
    expect(webDavFileFingerprint({ lastModified: 1234, contentLength: 99 })).toBe("stat:1234:99");
    expect(webDavFileFingerprint({})).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// verify()
// ---------------------------------------------------------------------------

describe("WebDAV verify", () => {
  test("PROPFIND Depth: 0 succeeds with credentials", async () => {
    const mock = startMock();
    const result = await plugin().verify(
      { baseUrl: mock.baseUrl, username: "alice" },
      { password: "app-password" },
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(207);
    expect(result.message).toContain(mock.host);
    const propfind = mock.state.requests.find((entry) => entry.method === "PROPFIND");
    expect(propfind?.depth).toBe("0");
  });

  test("maps 401 to a credential diagnostic and never echoes the password", async () => {
    const mock = startMock();
    const result = await plugin().verify(
      { baseUrl: mock.baseUrl, username: "alice" },
      { password: "wrong-password" },
    );
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toMatch(/rejected the credentials/);
    expect(result.message).not.toContain("wrong-password");
  });

  test("falls back to OPTIONS/HEAD only when PROPFIND is method-blocked", async () => {
    const mock = startMock({ propfindStatus: 405 });
    const result = await plugin().verify(
      { baseUrl: mock.baseUrl, username: "alice" },
      { password: "app-password" },
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain("OPTIONS probe");
    expect(mock.state.requests.some((entry) => entry.method === "OPTIONS")).toBe(true);
  });

  test("does not mask 403/404 collection answers with an OPTIONS probe", async () => {
    for (const status of [404, 403] as const) {
      const mock = startMock({ propfindStatus: status });
      const result = await plugin().verify(
        { baseUrl: mock.baseUrl, username: "alice" },
        { password: "app-password" },
      );
      expect(result.ok).toBe(false);
      expect(result.statusCode).toBe(status);
      expect(result.message).toContain(String(status));
      // The OPTIONS-less assertion is the regression: a 404/403 must be
      // reported, never converted into "connected" by a fallback probe.
      expect(
        mock.state.requests.some(
          (entry) => entry.method === "OPTIONS" || entry.method === "HEAD",
        ),
      ).toBe(false);
      expect(result.message).not.toContain("probe");
    }
  });

  test("a percent-encoded base path is encoded exactly once", async () => {
    const mock = startMock();
    mock.state.addFile("/dav/Meine Dokumente/über.md", "# Über\n\nNotiz.");
    const baseUrl = `${mock.baseUrl}/dav/Meine%20Dokumente`;

    const verified = await plugin().verify(
      { baseUrl, username: "alice" },
      { password: "app-password" },
    );
    expect(verified.ok).toBe(true);

    const cursor = { itemHashes: {} as Record<string, string> };
    const events = await collect(
      plugin().fetchDelta(
        { baseUrl, username: "alice" },
        { password: "app-password" },
        cursor,
        new AbortController().signal,
      ),
    );
    const docs = upserts(events);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.externalId).toBe("/dav/Meine Dokumente/über.md");
    expect(docs[0]?.sourceUri).toBe(`webdav://${mock.host}/dav/Meine Dokumente/über.md`);

    // The mock decodes the request path once, so double encoding would show up
    // as `/dav/Meine%20Dokumente`.
    const propfinds = mock.state.requests.filter((entry) => entry.method === "PROPFIND");
    expect(propfinds.map((entry) => entry.path)).toEqual([
      "/dav/Meine Dokumente",
      "/dav/Meine Dokumente",
    ]);
  });

  test("network errors are scrubbed of secrets", async () => {
    const result = await createWebDavPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED with app-password");
      }) as unknown as typeof fetch,
    }).verify({ baseUrl: "http://127.0.0.1:9" }, { password: "app-password" });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("app-password");
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// fetchDelta()
// ---------------------------------------------------------------------------

describe("WebDAV delta sync", () => {
  test("walks nested folders Depth: 1, filters extensions and converts documents", async () => {
    const mock = startMock();
    seedMock(mock);
    const cursor = { itemHashes: {} as Record<string, string> };
    const events = await collect(
      plugin().fetchDelta(
        { baseUrl: mock.baseUrl, folders: "/docs, /notes", username: "alice" },
        { password: "app-password" },
        cursor,
        new AbortController().signal,
      ),
    );

    const docs = upserts(events);
    expect(docs.map((doc) => doc.externalId).sort()).toEqual([
      "/docs/nested/deep.txt",
      "/docs/readme.md",
      "/notes/plan.md",
    ]);
    expect(deletes(events)).toEqual([]);

    const readme = docs.find((doc) => doc.externalId === "/docs/readme.md") as ConnectorDocument;
    expect(readme.sourceUri).toBe(`webdav://${mock.host}/docs/readme.md`);
    expect(readme.title).toBe("Readme");
    expect(readme.content).toContain("Hello WebDAV docs.");
    expect(readme.validAt).toBe(DEFAULT_MTIME);
    expect(readme.contentHash).toBe(sha256Hex("# Readme\n\nHello WebDAV docs."));
    expect(readme.metadata.path).toBe("/docs/readme.md");
    expect(readme.metadata.provider).toBe("webdav");
    expect(readme.metadata.lastModified).toBe(DEFAULT_MTIME);

    // Real recursion: nested folder + both configured roots were listed.
    const propfinds = mock.state.requests.filter((entry) => entry.method === "PROPFIND");
    expect(propfinds.every((entry) => entry.depth === "1")).toBe(true);
    expect(propfinds.some((entry) => entry.path === "/docs/nested")).toBe(true);
    expect(propfinds.some((entry) => entry.path === "/notes")).toBe(true);
    // Files outside the configured folders were never fetched.
    expect(mock.state.getCount).toBe(3);
    expect(cursor.itemHashes["/docs/readme.md"]).toBe("v1");
  });

  test("skips unchanged files by ETag BEFORE downloading the body", async () => {
    const mock = startMock();
    seedMock(mock);
    const webdav = plugin();
    const cursor = { itemHashes: {} as Record<string, string> };
    const config: WebDavConfig = { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" };

    const first = await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    expect(upserts(first)).toHaveLength(2);
    const getCountAfterFirst = mock.state.getCount;
    expect(getCountAfterFirst).toBe(2);

    // Second run: nothing changed, zero GETs, fingerprints preserved.
    const second = await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    expect(upserts(second)).toHaveLength(0);
    expect(mock.state.getCount).toBe(getCountAfterFirst);
    expect(cursor.itemHashes["/docs/readme.md"]).toBe("v1");
  });

  test("downloads and re-emits only the edited file", async () => {
    const mock = startMock();
    seedMock(mock);
    const webdav = plugin();
    const cursor = { itemHashes: {} as Record<string, string> };
    const config: WebDavConfig = { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" };
    await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    const before = mock.state.getCount;

    mutateFile(mock, "/docs/readme.md", "# Readme\n\nRewritten body.");
    const events = await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    const docs = upserts(events);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.externalId).toBe("/docs/readme.md");
    expect(docs[0]?.content).toContain("Rewritten body.");
    expect(mock.state.getCount).toBe(before + 1);
    expect(cursor.itemHashes["/docs/readme.md"]).toBe("v1-edited");
  });

  test("emits delete for files that vanished upstream", async () => {
    const mock = startMock();
    seedMock(mock);
    const webdav = plugin();
    const cursor = { itemHashes: {} as Record<string, string> };
    const config: WebDavConfig = { baseUrl: mock.baseUrl, folders: "/docs, /notes", username: "alice" };
    await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    expect(Object.keys(cursor.itemHashes)).toHaveLength(3);

    mock.state.files.delete("/notes/plan.md");
    const events = await collect(
      webdav.fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    expect(upserts(events)).toHaveLength(0);
    const removed = deletes(events);
    expect(removed).toEqual([
      {
        externalId: "/notes/plan.md",
        sourceUri: `webdav://${mock.host}/notes/plan.md`,
      },
    ]);
    expect(cursor.itemHashes["/notes/plan.md"]).toBeUndefined();
    expect(cursor.itemHashes["/docs/readme.md"]).toBe("v1");
  });

  test("honours maxFileBytes without leaving a poisoned fingerprint", async () => {
    const mock = startMock();
    mock.state.addFile("/docs/small.md", "# Small\n\nok");
    mock.state.addFile("/docs/big.md", `# Big\n\n${"x".repeat(500)}`);
    const cursor = { itemHashes: {} as Record<string, string> };
    const config: WebDavConfig = {
      baseUrl: mock.baseUrl,
      folders: "/docs",
      username: "alice",
      maxFileBytes: 100,
    };

    const events = await collect(
      plugin().fetchDelta(config, { password: "app-password" }, cursor, new AbortController().signal),
    );
    expect(upserts(events).map((doc) => doc.externalId)).toEqual(["/docs/small.md"]);
    expect(cursor.itemHashes["/docs/big.md"]).toBeUndefined();
    // Only the small file was downloaded.
    expect(mock.state.getCount).toBe(1);
  });

  test("honours maxFiles as a download budget", async () => {
    const mock = startMock();
    seedMock(mock);
    const cursor = { itemHashes: {} as Record<string, string> };
    const events = await collect(
      plugin().fetchDelta(
        { baseUrl: mock.baseUrl, folders: "/docs", username: "alice", maxFiles: 1 },
        { password: "app-password" },
        cursor,
        new AbortController().signal,
      ),
    );
    expect(upserts(events)).toHaveLength(1);
    expect(mock.state.getCount).toBe(1);
  });

  test("full-URL folders reuse the base prefix instead of duplicating it", async () => {
    const mock = startMock();
    mock.state.addFile("/dav/docs/a.md", "# A\n\nbody");
    mock.state.addFile("/dav/notes/b.txt", "note body");
    const config: WebDavConfig = {
      baseUrl: `${mock.baseUrl}/dav`,
      folders: `${mock.baseUrl}/dav/docs, ${mock.baseUrl}/dav`,
      username: "alice",
    };
    const events = await collect(
      plugin().fetchDelta(
        config,
        { password: "app-password" },
        { itemHashes: {} },
        new AbortController().signal,
      ),
    );
    expect(upserts(events).map((doc) => doc.externalId).sort()).toEqual([
      "/dav/docs/a.md",
      "/dav/notes/b.txt",
    ]);
    const propfinds = mock.state.requests.filter((entry) => entry.method === "PROPFIND");
    expect(propfinds.some((entry) => entry.path === "/dav/docs")).toBe(true);
    expect(propfinds.some((entry) => entry.path === "/dav")).toBe(true);
    expect(propfinds.every((entry) => !entry.path.includes("/dav/dav"))).toBe(true);
  });

  test("tolerates undefined secrets on anonymous servers", async () => {
    const mock = startMock({ requireAuth: false });
    mock.state.addFile("/docs/anon.md", "# Anon\n\nok");
    const events = await collect(
      plugin().fetchDelta(
        { baseUrl: mock.baseUrl, folders: "/docs" },
        undefined as unknown as Record<string, string>,
        { itemHashes: {} },
        new AbortController().signal,
      ),
    );
    expect(upserts(events)).toHaveLength(1);
  });

  test("turns a 401 into a scrubbed connector failure", async () => {
    const mock = startMock();
    seedMock(mock);
    let caught: unknown;
    try {
      await collect(
        plugin().fetchDelta(
          { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" },
          { password: "wrong-password" },
          { itemHashes: {} },
          new AbortController().signal,
        ),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CortexError);
    expect((caught as CortexError).code).toBe("connector_sync_failed");
    expect((caught as Error).message).toMatch(/401/);
    expect((caught as Error).message).not.toContain("wrong-password");
  });

  test("stops on an abort signal before and during the stream", async () => {
    const mock = startMock();
    seedMock(mock);

    const pre = new AbortController();
    pre.abort();
    await expect(
      collect(
        plugin().fetchDelta(
          { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" },
          { password: "app-password" },
          { itemHashes: {} },
          pre.signal,
        ),
      ),
    ).rejects.toThrow(/aborted/i);

    mock.state.delayMs = 20;
    const controller = new AbortController();
    const iterator = plugin()
      .fetchDelta(
        { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" },
        { password: "app-password" },
        { itemHashes: {} },
        controller.signal,
      )
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toThrow(/aborted/i);
  });
});

// ---------------------------------------------------------------------------
// Full sync through the engine
// ---------------------------------------------------------------------------

describe("syncConnectorSource with WebDAV", () => {
  test("ingests, skips, retracts and rewrites evidence end to end", async () => {
    const mock = startMock();
    seedMock(mock);
    const harness = engineSetup(
      mock,
      { baseUrl: mock.baseUrl, folders: "/docs", username: "alice" },
      { password: "app-password" },
    );

    const first = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(first.itemsUpserted).toBe(2);
    expect(first.itemsDeleted).toBe(0);
    expect(first.evidenceCount).toBeGreaterThanOrEqual(2);

    const uri = `webdav://${mock.host}/docs/readme.md`;
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("Hello WebDAV docs.");
    expect(records[0]?.sourceClass).toBe("webdav");
    expect(records[0]?.validAt).toBe(DEFAULT_MTIME);
    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("/docs/readme.md");
    expect(metadata.provider).toBe("webdav");
    expect(metadata.path).toBe("/docs/readme.md");

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(2);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes).sort()).toEqual([
      "/docs/nested/deep.txt",
      "/docs/readme.md",
    ]);

    // Second run: nothing changed upstream, no body is downloaded.
    const getsBefore = mock.state.getCount;
    const second = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(mock.state.getCount).toBe(getsBefore);

    // Edit upstream: only the changed document is re-recorded.
    mutateFile(mock, "/docs/readme.md", "# Readme\n\nSecond version of the body.");
    const third = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(third.itemsUpserted).toBe(1);
    const updated = harness.engine
      .listEvidenceBySource(harness.scopeId, uri, 50)
      .map((record) => record.content ?? "")
      .join("\n");
    expect(updated).toContain("Second version of the body.");

    // Delete upstream: evidence is retracted exactly and the cursor shrinks.
    mock.state.files.delete("/docs/readme.md");
    const fourth = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(fourth.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, uri, 50)).toHaveLength(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "/docs/nested/deep.txt",
    ]);
  });

  test("Bearer token auth works through the same PROPFIND/GET path", async () => {
    const mock = startMock({ requireAuth: true });
    mock.state.bearerToken = "tok_123";
    mock.state.addFile("/docs/token.md", "# Token doc\n\nBearer auth works.");
    const cursor = { itemHashes: {} as Record<string, string> };
    const events = await collect(
      plugin().fetchDelta(
        { baseUrl: mock.baseUrl, folders: "/docs" },
        { token: "tok_123" },
        cursor,
        new AbortController().signal,
      ),
    );
    expect(upserts(events)).toHaveLength(1);
    expect(cursor.itemHashes["/docs/token.md"]).toBe("v1");
  });
});
