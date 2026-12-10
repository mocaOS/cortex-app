/**
 * SharePoint Sync connector against a hermetic mock Microsoft Graph + Azure AD.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the exact slices of the Graph
 * and Entra APIs the connector uses:
 *
 * - `POST /{tenant}/oauth2/v2.0/token` (app-only `client_credentials` grant),
 * - `GET /v1.0/sites/{host}:/sites/{name}` and `/v1.0/sites/{id}/drives`,
 * - drive delta feeds (`/root/delta` and `/root:/<folder>:/delta`) with
 *   `@odata.nextLink` pagination and `@odata.deltaLink` resume tokens,
 * - file downloads through both `@microsoft.graph.downloadUrl` and
 *   `/drives/{id}/items/{id}/content`.
 *
 * The tests therefore exercise the real HTTP, pagination and resume paths
 * rather than a stubbed `fetch`.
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
  isConnectorSyncActive,
  syncConnectorSource,
} from "../src/index.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  createSharePointPlugin,
  parseSharePointSiteUrl,
  parseStringList,
  renderSharePointDocument,
} from "../src/sharepoint.ts";
import type { SharePointConfig } from "../src/sharepoint.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

const TENANT_ID = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const CLIENT_SECRET = "super-secret-client-value";
const ACCESS_TOKEN = "graph-access-token-value";

interface MockFile {
  id: string;
  name: string;
  content: string;
  eTag: string;
  lastModified: string;
  /** Folder path relative to the library root, e.g. `Contracts`. */
  folder?: string;
  deleted?: boolean;
  /** Default true: hand the bytes out through `@microsoft.graph.downloadUrl`. */
  useDownloadUrl?: boolean;
  size?: number;
}

interface MockDrive {
  id: string;
  name: string;
  files: MockFile[];
}

interface MockState {
  siteDisplayName: string;
  siteId: string;
  drives: MockDrive[];
  clientSecret: string;
  /** When set, the token endpoint answers with this HTTP status. */
  tokenStatus?: number;
  /** When set, every Graph request answers with this HTTP status. */
  graphStatus?: number;
  /** Items per delta page (forces `@odata.nextLink` pagination). */
  deltaPageSize: number;
  delayMs: number;
  requests: string[];
  /**
   * `Authorization` header value of every `@microsoft.graph.downloadUrl` hit.
   * The pre-authenticated URL must never receive the bearer token, so every
   * entry has to stay `null`.
   */
  downloadAuthorization: Array<string | null>;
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

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function toDeltaItem(file: MockFile, driveId: string, origin: string): unknown {
  if (file.deleted) {
    return { id: file.id, deleted: { state: "deleted" } };
  }
  const parentPath =
    file.folder !== undefined ? `/drives/${driveId}/root:/${file.folder}` : `/drives/${driveId}/root:`;
  const item: Record<string, unknown> = {
    id: file.id,
    name: file.name,
    size: file.size ?? file.content.length,
    eTag: file.eTag,
    cTag: `"c:${file.eTag}"`,
    lastModifiedDateTime: file.lastModified,
    webUrl: `${origin}/sites/Engineering/${file.name}`,
    file: { mimeType: "text/markdown" },
    parentReference: { driveId, path: parentPath },
  };
  if (file.useDownloadUrl !== false) {
    item["@microsoft.graph.downloadUrl"] = `${origin}/download/${driveId}/${file.id}`;
  }
  return item;
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    siteDisplayName: "Engineering",
    siteId: "contoso.sharepoint.com,11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222",
    drives: [
      { id: "drive-documents", name: "Documents", files: [] },
      { id: "drive-architecture", name: "Architecture", files: [] },
    ],
    clientSecret: CLIENT_SECRET,
    deltaPageSize: 200,
    delayMs: 0,
    requests: [],
    downloadAuthorization: [],
    ...overrides,
  };

  const origin = (): string => `http://127.0.0.1:${server.port}`;

  const deltaBody = (
    url: URL,
    drive: MockDrive,
    folder: string | undefined,
    startIndex: number,
  ): Record<string, unknown> => {
    const files = drive.files.filter(
      (entry) =>
        folder === undefined ||
        (entry.folder ?? "") === folder ||
        (entry.folder ?? "").startsWith(`${folder}/`),
    );
    const slice = files.slice(startIndex, startIndex + state.deltaPageSize);
    const body: Record<string, unknown> = {
      value: slice.map((entry) => toDeltaItem(entry, drive.id, origin())),
    };
    const next = startIndex + state.deltaPageSize;
    if (next < files.length) {
      const pageUrl = new URL(url.href);
      pageUrl.searchParams.set("start", String(next));
      body["@odata.nextLink"] = pageUrl.toString();
      return body;
    }
    const deltaUrl = new URL(url.href);
    deltaUrl.search = "";
    deltaUrl.searchParams.set("token", `delta-${files.length}`);
    body["@odata.deltaLink"] = deltaUrl.toString();
    return body;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      state.requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);

      // --- Azure AD token endpoint -------------------------------------
      if (url.pathname === `/${TENANT_ID}/oauth2/v2.0/token`) {
        if (request.method !== "POST") return json({ error: "invalid_request" }, 405);
        const form = new URLSearchParams(await request.text());
        if (state.tokenStatus !== undefined) {
          return json(
            { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." },
            state.tokenStatus,
          );
        }
        if (form.get("grant_type") !== "client_credentials") {
          return json({ error: "unsupported_grant_type" }, 400);
        }
        if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== state.clientSecret) {
          return json(
            { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." },
            401,
          );
        }
        if (form.get("scope") !== "https://graph.microsoft.com/.default") {
          return json({ error: "invalid_scope" }, 400);
        }
        return json({ token_type: "Bearer", expires_in: 3599, access_token: ACCESS_TOKEN });
      }

      // --- Pre-authenticated download URL ------------------------------
      const download = /^\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (download) {
        // The download URL is pre-authenticated: sending the Graph bearer token
        // to it would leak the credential to a foreign URL, so record the header
        // and let the tests assert it stays absent.
        state.downloadAuthorization.push(request.headers.get("authorization"));
        const drive = state.drives.find((entry) => entry.id === decodeURIComponent(download[1] as string));
        const file = drive?.files.find((entry) => entry.id === decodeURIComponent(download[2] as string));
        if (!file) return text("not found", 404);
        return text(file.content);
      }

      // --- Everything below is Microsoft Graph -------------------------
      if (request.headers.get("authorization") !== `Bearer ${ACCESS_TOKEN}`) {
        return json({ error: { code: "InvalidAuthenticationToken" } }, 401);
      }
      if (state.graphStatus !== undefined) {
        return json({ error: { code: "mock graph failure" } }, state.graphStatus);
      }

      // Exact shapes on purpose: `/sites/{hostname}:{site-path}` is the one
      // addressing form Graph accepts, and the drive list hangs off the
      // resolved site id.
      if (url.pathname === `/v1.0/sites/${state.siteId}/drives`) {
        return json({
          value: state.drives.map((drive) => ({
            id: drive.id,
            name: drive.name,
            driveType: "documentLibrary",
            webUrl: `${origin()}/sites/Engineering/${drive.name}`,
          })),
        });
      }

      if (url.pathname === `/v1.0/sites/${url.hostname}:/sites/Engineering`) {
        return json({
          id: state.siteId,
          displayName: state.siteDisplayName,
          name: "Engineering",
          webUrl: `${origin()}/sites/Engineering`,
        });
      }

      if (url.pathname.startsWith("/v1.0/sites/")) {
        return json({ error: { code: "itemNotFound", message: `unexpected site path ${url.pathname}` } }, 404);
      }

      const delta =
        /^\/v1\.0\/drives\/([^/]+)\/(?:root\/delta|root:\/(.+):\/delta)$/.exec(url.pathname);
      if (delta) {
        const drive = state.drives.find((entry) => entry.id === decodeURIComponent(delta[1] as string));
        if (!drive) return json({ error: { code: "itemNotFound" } }, 404);
        const folder = delta[2] !== undefined ? decodeURIComponent(delta[2]) : undefined;
        // A resumed feed replays the library from its saved watermark; the
        // connector must then skip unchanged items by comparing `cTag`/`eTag`.
        // (`start` only drives `@odata.nextLink` pagination within a page set.)
        const start = Number(url.searchParams.get("start") ?? "0") || 0;
        return json(deltaBody(url, drive, folder, start));
      }

      const content = /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)\/content$/.exec(url.pathname);
      if (content) {
        const drive = state.drives.find((entry) => entry.id === decodeURIComponent(content[1] as string));
        const file = drive?.files.find((entry) => entry.id === decodeURIComponent(content[2] as string));
        if (!file) return json({ error: { code: "itemNotFound" } }, 404);
        return text(file.content);
      }

      return json({ error: { code: "not found" } }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

function config(mock: MockServer, overrides: Partial<SharePointConfig> = {}): SharePointConfig {
  return {
    tenantId: TENANT_ID,
    clientId: CLIENT_ID,
    siteUrl: `${mock.baseUrl}/sites/Engineering`,
    graphBaseUrl: `${mock.baseUrl}/v1.0`,
    authBaseUrl: mock.baseUrl,
    ...overrides,
  };
}

function file(overrides: Partial<MockFile> & { id: string; name: string; content: string }): MockFile {
  return {
    eTag: `"{${overrides.id}},3"`,
    lastModified: "2024-05-01T10:00:00Z",
    ...overrides,
  };
}

function engineSetup(pluginConfig: SharePointConfig, secrets?: Record<string, string>) {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:sharepoint", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("sharepoint-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createSharePointPlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "sharepoint",
    scopeId,
    name: "SharePoint",
    config: pluginConfig as unknown as Record<string, unknown>,
    secrets: secrets ?? { clientSecret: CLIENT_SECRET },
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

function evidenceUri(mock: MockServer, driveId: string, itemId: string): string {
  const host = new URL(mock.baseUrl).hostname;
  return `sharepoint://${host}/drives/${driveId}/items/${itemId}`;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("SharePoint config helpers", () => {
  test("parseStringList accepts csv strings and arrays", () => {
    expect(parseStringList(undefined)).toEqual([]);
    expect(parseStringList(null)).toEqual([]);
    expect(parseStringList("")).toEqual([]);
    expect(parseStringList("Documents, Architecture")).toEqual(["Documents", "Architecture"]);
    expect(parseStringList(["Documents", " Architecture ", ""])).toEqual(["Documents", "Architecture"]);
    expect(parseStringList("Documents,documents")).toEqual(["Documents"]);
    expect(() => parseStringList([{}])).toThrow(/must be strings/);
  });

  test("site URLs split into hostname and site path", () => {
    expect(parseSharePointSiteUrl("https://contoso.sharepoint.com/sites/Engineering")).toEqual({
      hostname: "contoso.sharepoint.com",
      sitePath: "/sites/Engineering",
    });
    expect(parseSharePointSiteUrl("https://contoso.sharepoint.com/")).toEqual({
      hostname: "contoso.sharepoint.com",
      sitePath: "/",
    });
    expect(parseSharePointSiteUrl("https://contoso.sharepoint.com/sites/Engineering/")).toEqual({
      hostname: "contoso.sharepoint.com",
      sitePath: "/sites/Engineering",
    });
    expect(() => parseSharePointSiteUrl("contoso.sharepoint.com")).toThrow(/https:\/\//);
    expect(() => parseSharePointSiteUrl("https://host/sites/x?q=1")).toThrow(/query/);
  });

  test("validateConfig requires the app-only fields and accepts csv filters", () => {
    const plugin = createSharePointPlugin();
    expect(() =>
      plugin.validateConfig({
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
        siteUrl: "https://contoso.sharepoint.com/sites/Engineering",
        driveNames: "Documents, Architecture" as unknown as string[],
        folders: "/Documents/Contracts/, Documents/Policies" as unknown as string[],
        extensions: ".PDF, docx" as unknown as string[],
      }),
    ).not.toThrow();

    expect(() =>
      plugin.validateConfig({ tenantId: "", clientId: CLIENT_ID, siteUrl: "https://h/sites/x" }),
    ).toThrow(/tenantId is required/);
    expect(() =>
      plugin.validateConfig({ tenantId: TENANT_ID, clientId: "", siteUrl: "https://h/sites/x" }),
    ).toThrow(/clientId is required/);
    expect(() =>
      plugin.validateConfig({ tenantId: TENANT_ID, clientId: CLIENT_ID, siteUrl: "" }),
    ).toThrow(/siteUrl is required/);
    expect(() =>
      plugin.validateConfig({
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
        siteUrl: "https://h/sites/x",
        maxFileBytes: 0,
      }),
    ).toThrow(/positive integer/);
    expect(() =>
      plugin.validateConfig({
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
        siteUrl: "https://h/sites/x",
        extensions: "p df" as unknown as string[],
      }),
    ).toThrow(/not valid/);
  });

  test("credentials in config are rejected", () => {
    const plugin = createSharePointPlugin();
    const base = { tenantId: TENANT_ID, clientId: CLIENT_ID, siteUrl: "https://h/sites/x" };
    expect(() =>
      plugin.validateConfig({ ...base, clientSecret: "plaintext" } as unknown as SharePointConfig),
    ).toThrow(/clientSecret must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ ...base, accessToken: "plaintext" } as unknown as SharePointConfig),
    ).toThrow(/accessToken must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({ ...base, token: "plaintext" } as unknown as SharePointConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    // Untouched empty form fields are tolerated.
    expect(() =>
      plugin.validateConfig({ ...base, clientSecret: "" } as unknown as SharePointConfig),
    ).not.toThrow();
  });

  test("renders a contextual Markdown header", () => {
    const markdown = renderSharePointDocument({
      title: "Policy",
      fileName: "policy.md",
      siteName: "Engineering",
      driveName: "Documents",
      folderPath: "Documents/Policies",
      lastModified: "2024-05-01T10:00:00Z",
      webUrl: "https://contoso.sharepoint.com/sites/Engineering/policy.md",
      content: "Body text.",
    });
    expect(markdown).toContain("# Policy");
    expect(markdown).toContain("Site: Engineering");
    expect(markdown).toContain("Library: Documents");
    expect(markdown).toContain("Path: Documents/Policies");
    expect(markdown).toContain("File: policy.md");
    expect(markdown).toContain("Modified: 2024-05-01T10:00:00Z");
    expect(markdown).toContain("Source: https://contoso.sharepoint.com/sites/Engineering/policy.md");
    expect(markdown).toContain("Body text.");
  });

  test("the plugin advertises the Cortex v1 SharePoint Sync identity", () => {
    const plugin = createSharePointPlugin();
    expect(plugin.id).toBe("sharepoint");
    expect(plugin.label).toBe("SharePoint Sync");
    expect(plugin.description).toMatch(/app-only/);
    expect(plugin.description).toMatch(/Microsoft Graph/);
    const keys = plugin.configSchema.map((field) => field.key);
    expect(keys).toEqual([
      "tenantId",
      "clientId",
      "clientSecret",
      "siteUrl",
      "driveNames",
      "folders",
      "extensions",
    ]);
    expect(plugin.configSchema.find((field) => field.key === "clientSecret")?.type).toBe("secret");
    expect(plugin.configSchema.find((field) => field.key === "siteUrl")?.placeholder).toBe(
      "https://contoso.sharepoint.com/sites/Engineering",
    );
    expect(plugin.configSchema.find((field) => field.key === "driveNames")?.placeholder).toBe(
      "Documents, Architecture",
    );
    expect(DEFAULT_MAX_FILE_BYTES).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

describe("SharePoint verify", () => {
  test("acquires an app-only token and reports the library count", async () => {
    const mock = startMock();
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock), { clientSecret: CLIENT_SECRET });
    expect(result.ok).toBe(true);
    expect(result.message).toBe("Connected to SharePoint site 'Engineering' (2 libraries)");
    // The grant is app-only: a client_credentials token request, no user flow.
    expect(
      mock.state.requests.some((entry) =>
        entry.startsWith(`POST /${TENANT_ID}/oauth2/v2.0/token`),
      ),
    ).toBe(true);
    expect(mock.state.requests.some((entry) => entry.includes("/v1.0/sites/"))).toBe(true);
    expect(mock.state.requests.some((entry) => entry.endsWith("/drives"))).toBe(true);
    // Graph addresses a site as `/sites/{hostname}:{site-relative-path}`; the
    // mock only answers that exact shape, so a wrong form would 404 here.
    expect(
      mock.state.requests.filter((entry) => entry === "GET /v1.0/sites/127.0.0.1:/sites/Engineering"),
    ).toHaveLength(1);
  });

  test("a bad client secret maps to a scrubbed 401 diagnostic", async () => {
    const mock = startMock();
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock), { clientSecret: "wrong-client-secret-value" });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.message).toContain("Azure AD rejected the app credentials (HTTP 401)");
    expect(result.message).toContain("admin consent");
    expect(result.message).not.toContain("wrong-client-secret-value");
    expect(result.message).not.toContain(CLIENT_SECRET);
  });

  test("a missing admin grant (403 from Graph) is explained, never leaked", async () => {
    const mock = startMock({ graphStatus: 403 });
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock), { clientSecret: CLIENT_SECRET });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.message).toMatch(/Sites\.Selected/);
    expect(result.message).not.toContain(CLIENT_SECRET);
  });

  test("an unknown site maps to a 404 with siteUrl guidance", async () => {
    const mock = startMock({ graphStatus: 404 });
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock), { clientSecret: CLIENT_SECRET });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(404);
    expect(result.message).toMatch(/Check siteUrl/);
    expect(result.message).not.toContain(CLIENT_SECRET);
  });

  test("a pre-acquired accessToken skips the Azure AD call", async () => {
    const mock = startMock();
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock), { accessToken: ACCESS_TOKEN });
    expect(result.ok).toBe(true);
    expect(mock.state.requests.some((entry) => entry.includes("/oauth2/v2.0/token"))).toBe(false);
  });

  test("driveNames narrows the reported libraries and are matched case-insensitively", async () => {
    const mock = startMock();
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock, { driveNames: ["documents"] }), {
      clientSecret: CLIENT_SECRET,
    });
    expect(result.ok).toBe(true);
    expect(result.message).toBe("Connected to SharePoint site 'Engineering' (1 libraries)");
  });

  test("an unmatched driveNames entry is a hard error, not a silent zero-library sync", async () => {
    const mock = startMock();
    const plugin = createSharePointPlugin({ timeoutMs: 5_000 });
    const result = await plugin.verify(config(mock, { driveNames: ["Nope"] }), {
      clientSecret: CLIENT_SECRET,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("None of the configured libraries (Nope) exist");
    expect(result.message).toContain("Documents");
  });

  test("network errors never echo the client secret", async () => {
    const plugin = createSharePointPlugin({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED with ${CLIENT_SECRET}`);
      }) as unknown as typeof fetch,
    });
    const result = await plugin.verify(
      {
        tenantId: TENANT_ID,
        clientId: CLIENT_ID,
        siteUrl: "https://contoso.sharepoint.com/sites/Engineering",
      },
      { clientSecret: CLIENT_SECRET },
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(CLIENT_SECRET);
    expect(result.message).toContain("***");
  });
});

// ---------------------------------------------------------------------------
// Delta sync
// ---------------------------------------------------------------------------

describe("SharePoint delta sync", () => {
  test("ingests parsed documents with provenance, metadata and validAt", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({
              id: "01AAA",
              name: "policy.md",
              content: "# Leave policy\n\nEmployees get 30 days of leave per year.",
              lastModified: "2024-03-05T08:30:00Z",
              folder: "Policies",
            }),
          ],
        },
        { id: "drive-architecture", name: "Architecture", files: [] },
      ],
    });
    const harness = engineSetup(config(mock));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(result.evidenceCount).toBeGreaterThanOrEqual(1);

    const uri = evidenceUri(mock, "drive-documents", "01AAA");
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.length).toBeGreaterThan(0);
    const content = records.map((record) => record.content ?? "").join("\n");
    expect(content).toContain("# Leave policy");
    expect(content).toContain("Library: Documents");
    expect(content).toContain("Path: Policies");
    expect(content).toContain("File: policy.md");
    expect(content).toContain("Employees get 30 days of leave per year.");
    expect(records[0]?.validAt).toBe(Date.parse("2024-03-05T08:30:00Z"));
    expect(records[0]?.sourceClass).toBe("sharepoint");

    const metadata = records[0]?.metadata as Record<string, unknown>;
    expect(metadata.externalId).toBe("drive-documents:01AAA");
    expect(metadata.siteId).toBe(mock.state.siteId);
    expect(metadata.driveId).toBe("drive-documents");
    expect(metadata.driveName).toBe("Documents");
    expect(metadata.webUrl).toContain("/sites/Engineering/policy.md");
    expect(metadata.fileName).toBe("policy.md");

    // The pre-authenticated download URL must never receive the Graph token.
    expect(mock.state.downloadAuthorization).toHaveLength(1);
    expect(mock.state.downloadAuthorization.every((value) => value === null)).toBe(true);

    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.documentCount).toBe(1);
    // The cursor carries the resume link, never the client secret.
    const cursor = harness.store.getCursor(harness.source.id);
    expect(cursor.cursor).toContain("delta-");
    expect(cursor.cursor).not.toContain(CLIENT_SECRET);
    expect(Object.keys(cursor.itemHashes)).toEqual(["drive-documents:01AAA"]);
  });

  test("polls every configured library and honours a folder prefix", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({ id: "01IN", name: "inside.md", content: "inside the contracts folder", folder: "Contracts" }),
            file({ id: "01OUT", name: "outside.md", content: "outside the contracts folder" }),
          ],
        },
        {
          id: "drive-architecture",
          name: "Architecture",
          files: [file({ id: "02A", name: "adr.md", content: "ADR one: use a hub", folder: "Contracts" })],
        },
      ],
    });
    const harness = engineSetup(config(mock, { folders: ["Contracts"] }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    // Folder-scoped feeds: only the contracts file in Documents, all of Architecture.
    expect(result.itemsUpserted).toBe(2);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes).sort()).toEqual([
      "drive-architecture:02A",
      "drive-documents:01IN",
    ]);
    expect(mock.state.requests.some((entry) => entry.includes("/root:/Contracts:/delta"))).toBe(true);
  });

  test("driveNames filters which libraries are polled", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [file({ id: "01A", name: "a.md", content: "documents content" })],
        },
        {
          id: "drive-architecture",
          name: "Architecture",
          files: [file({ id: "02A", name: "b.md", content: "architecture content" })],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Architecture"] }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "drive-architecture:02A",
    ]);
    expect(mock.state.requests.some((entry) => entry.includes("drive-documents/root/delta"))).toBe(
      false,
    );
  });

  test("follows @odata.nextLink pagination across a library", async () => {
    const files = Array.from({ length: 5 }, (_value, index) =>
      file({
        id: `0${index + 1}`,
        name: `doc-${index + 1}.md`,
        content: `body of doc ${index + 1}`,
        eTag: `"{tag-${index + 1}},1"`,
      }),
    );
    const mock = startMock({
      drives: [{ id: "drive-documents", name: "Documents", files }],
      deltaPageSize: 2,
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(5);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toHaveLength(5);
    expect(mock.state.requests.some((entry) => entry.includes("start=2"))).toBe(true);
    expect(mock.state.requests.some((entry) => entry.includes("start=4"))).toBe(true);
  });

  test("resumes from the saved delta link and downloads only changed items", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [file({ id: "01A", name: "a.md", content: "first version marker" })],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
    const run = () =>
      syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
      });

    await run();
    const saved = harness.store.getCursor(harness.source.id).cursor ?? "";
    expect(saved).toContain("delta-");
    const downloadsAfterFirst = mock.state.requests.filter((entry) => entry.startsWith("GET /download/")).length;
    expect(downloadsAfterFirst).toBe(1);

    // Second run: same etag → the delta is resumed and the bytes are not refetched.
    const second = await run();
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(
      mock.state.requests.some((entry) => entry.includes("token=delta-1")),
    ).toBe(true);
    const downloadsAfterSecond = mock.state.requests.filter((entry) => entry.startsWith("GET /download/")).length;
    expect(downloadsAfterSecond).toBe(downloadsAfterFirst);
    // No download ever carried the bearer token to the pre-authenticated URL.
    expect(mock.state.downloadAuthorization).toHaveLength(downloadsAfterFirst);
    expect(mock.state.downloadAuthorization.every((value) => value === null)).toBe(true);

    // Upstream change: new etag, new page must be picked up.
    mock.state.drives[0]!.files[0]!.content = "second version marker";
    mock.state.drives[0]!.files[0]!.eTag = '"{changed-etag},2"';
    const third = await run();
    expect(third.itemsUpserted).toBe(1);
    const uri = evidenceUri(mock, "drive-documents", "01A");
    const records = harness.engine.listEvidenceBySource(harness.scopeId, uri, 50);
    expect(records.some((record) => record.content?.includes("second version marker"))).toBe(true);
    expect(records.some((record) => record.content?.includes("first version marker"))).toBe(false);
  });

  test("a deleted item is retracted exactly, leaving siblings intact", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({ id: "01A", name: "a.md", content: "keep this marker" }),
            file({ id: "01B", name: "b.md", content: "remove this marker" }),
          ],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
    const run = () =>
      syncConnectorSource({
        engine: harness.engine,
        signer: harness.human,
        store: harness.store,
        registry: harness.registry,
        sourceId: harness.source.id,
      });
    await run();
    const keptUri = evidenceUri(mock, "drive-documents", "01A");
    const removedUri = evidenceUri(mock, "drive-documents", "01B");
    expect(harness.engine.listEvidenceBySource(harness.scopeId, removedUri, 50).length).toBeGreaterThan(0);

    // SharePoint reports a `deleted` facet in the next delta page.
    mock.state.drives[0]!.files[1]!.deleted = true;
    const result = await run();
    expect(result.itemsDeleted).toBe(1);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, removedUri, 50)).toHaveLength(0);
    expect(harness.engine.listEvidenceBySource(harness.scopeId, keptUri, 50).length).toBeGreaterThan(0);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "drive-documents:01A",
    ]);
    const recalled = await harness.engine.recall({
      scopeId: harness.scopeId,
      query: "keep this marker",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("keep this marker"))).toBe(true);
  });

  test("downloads through the authenticated content endpoint when no downloadUrl is present", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({
              id: "01A",
              name: "a.md",
              content: "content endpoint marker",
              useDownloadUrl: false,
            }),
          ],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
    await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(
      mock.state.requests.some((entry) =>
        entry.startsWith("GET /v1.0/drives/drive-documents/items/01A/content"),
      ),
    ).toBe(true);
    const records = harness.engine.listEvidenceBySource(
      harness.scopeId,
      evidenceUri(mock, "drive-documents", "01A"),
      50,
    );
    expect(records.some((record) => record.content?.includes("content endpoint marker"))).toBe(true);
  });

  test("applies the extensions filter", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({ id: "01MD", name: "notes.md", content: "markdown marker" }),
            file({ id: "02TXT", name: "notes.txt", content: "text marker" }),
          ],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"], extensions: [".MD"] }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(Object.keys(harness.store.getCursor(harness.source.id).itemHashes)).toEqual([
      "drive-documents:01MD",
    ]);
  });

  test("skips files above maxFileBytes without failing the sync", async () => {
    const mock = startMock({
      drives: [
        {
          id: "drive-documents",
          name: "Documents",
          files: [
            file({ id: "01A", name: "small.md", content: "small marker", size: 12 }),
            file({ id: "02B", name: "huge.md", content: "huge marker", size: 10_000 }),
          ],
        },
      ],
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"], maxFileBytes: 1_000 }));
    const result = await syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(
      mock.state.requests.some((entry) => entry.startsWith("GET /download/drive-documents/02B")),
    ).toBe(false);
  });

  test("a 401 on the delta feed fails the sync with a scrubbed error", async () => {
    const mock = startMock({
      drives: [
        { id: "drive-documents", name: "Documents", files: [file({ id: "01A", name: "a.md", content: "x" })] },
      ],
    });
    const harness = engineSetup(
      config(mock, { driveNames: ["Documents"] }),
      // The mock only accepts its own token; this one is rejected by Graph and
      // must never appear in the stored error.
      { accessToken: "revoked-graph-token-value" },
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
    expect((error as Error).message).toContain("rejected the app-only token");
    expect((error as Error).message).not.toContain("revoked-graph-token-value");
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).not.toContain("revoked-graph-token-value");
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
  });

  test("abort mid-sync unlocks immediately and keeps the cursor", async () => {
    const files = Array.from({ length: 6 }, (_value, index) =>
      file({
        id: `0${index + 1}`,
        name: `doc-${index + 1}.md`,
        content: `body ${index + 1}`,
        eTag: `"{tag-${index + 1}},1"`,
      }),
    );
    const mock = startMock({
      drives: [{ id: "drive-documents", name: "Documents", files }],
      deltaPageSize: 1,
      delayMs: 40,
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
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

  test("abort mid-delta (between delta pages) stops the feed and keeps the cursor", async () => {
    // Six pages of one item each: the abort lands on a `/delta` request, i.e.
    // after the token was acquired and the site/drive resolution succeeded.
    const files = Array.from({ length: 6 }, (_value, index) =>
      file({
        id: `0${index + 1}`,
        name: `page-${index + 1}.md`,
        content: `page ${index + 1} body`,
        eTag: `"{page-${index + 1}},1"`,
      }),
    );
    const mock = startMock({
      drives: [{ id: "drive-documents", name: "Documents", files }],
      deltaPageSize: 1,
      delayMs: 40,
    });
    const harness = engineSetup(config(mock, { driveNames: ["Documents"] }));
    const controller = new AbortController();
    const running = syncConnectorSource({
      engine: harness.engine,
      signer: harness.human,
      store: harness.store,
      registry: harness.registry,
      sourceId: harness.source.id,
      signal: controller.signal,
    });
    // Wait for the token exchange AND the first delta page request to be in
    // flight, then abort while the feed is still paginating.
    await waitFor(() =>
      mock.state.requests.some((entry) => entry.includes("/drive-documents/root/delta")),
    );
    controller.abort();

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect((error as CortexError).code).toBe("aborted");
    // The run did reach the delta stage: the token and site were resolved.
    expect(mock.state.requests.some((entry) => entry.includes("/oauth2/v2.0/token"))).toBe(true);
    expect(mock.state.requests.some((entry) => entry.includes("/v1.0/sites/"))).toBe(true);
    expect(isConnectorSyncActive(harness.source.id)).toBe(false);
    const row = harness.store.get(harness.source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.lastError).toBe("Sync aborted");
    // An aborted pass never advances the watermark, not even partially.
    expect(harness.store.getCursor(harness.source.id).itemHashes).toEqual({});
    expect(harness.store.getCursor(harness.source.id).cursor).toBeUndefined();
    expect(abortConnectorSync(harness.source.id, harness.store)).toBe(false);
  });
});
