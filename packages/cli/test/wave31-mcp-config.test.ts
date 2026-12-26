/**
 * Wave 31 Slice E-MCP — seamless self-configuration over the daemon `/mcp`.
 *
 * Every test runs against a real `createCortexHttpServer` (in-memory engine),
 * a real temp git repository and hermetic transports: a mock forge `fetch` and
 * a real local HTTP server impersonating Paperless-ngx. The product invariants
 * pinned here:
 *
 *  - `tools/list` advertises the four self-configuration tools;
 *  - `cortex_sources { action: "catalog" }` is the complete, live connectable
 *    menu: three Git forges with least-privilege scope guidance (User: Read is
 *    NOT needed) and every registered connector plugin with its real schema;
 *  - the full Git and Connector lifecycles work over MCP and never leak a
 *    token or a connector secret — not even inside an error;
 *  - `cortex_pages`, `cortex_compile_skill` and `cortex_scope_ontology` are
 *    parity views of the REST routes;
 *  - RBAC is action-aware: a `read` key may browse the catalogue but not
 *    connect, an `ingest` key may sync but not connect, an `admin` key may do
 *    everything;
 *  - `GET /v1/skills/compile` accepts repeated `claimKey`, CSV `claimKeys`,
 *    `standings` and a deterministic `compiledAt`;
 *  - `DELETE /v1/sources/connectors/:id?purgeDocuments=true` retracts by exact
 *    source URI, so deleting one source cannot clobber an adjacent one.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { ConnectorRegistry, type ConnectorPlugin } from "@mocaos/cortex-connectors";

import { requiredRoleForHttp, requiredRoleForMcpTool } from "../src/auth.ts";
import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const server of httpServers.splice(0)) {
    server.closeAllConnections?.();
    server.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-wave31-mcp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
  scopeId: string;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:wave31-mcp-test", "human");
  engine.registerPrincipal(signer);
  const dataDir = tempDir();
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir,
    reposDir: join(dataDir, "repos"),
    allowLocalRepos: true,
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url, signer, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

async function call(
  url: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

let rpcId = 1;

/** One JSON-RPC `tools/call` (or any method) over the stateless `/mcp`. */
async function mcp(
  url: string,
  method: string,
  params: Json,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  return call(
    url,
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: rpcId++, method, params },
    headers,
  );
}

interface ToolOutcome {
  isError: boolean;
  payload: Json;
}

/** Unwrap the single text-content envelope a `tools/call` returns. */
function outcome(response: { status: number; json: Json }): ToolOutcome {
  const result = response.json.result as Json | undefined;
  expect(result).toBeDefined();
  const content = result?.content as Json[];
  expect(Array.isArray(content)).toBe(true);
  const text = String(content?.[0]?.text ?? "");
  expect(text.length).toBeGreaterThan(0);
  return { isError: Boolean(result?.isError), payload: JSON.parse(text) as Json };
}

async function tool(
  url: string,
  name: string,
  args: Json,
  headers: Record<string, string> = {},
): Promise<ToolOutcome> {
  return outcome(await mcp(url, "tools/call", { name, arguments: args }, headers));
}

/** A local git repository with one Markdown file, for real sync tests. */
function seedLocalRepo(): string {
  const root = tempDir("cortex-wave31-mcp-repo-");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "wave31@example.org"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Wave31"]);
  writeFileSync(
    join(repoDir, "README.md"),
    "# Wave31 MCP repo\n\nSelf-configuration over the daemon MCP surface.\n",
  );
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "seed docs"]);
  return repoDir;
}

// ---------------------------------------------------------------------------
// Hermetic forge transport
// ---------------------------------------------------------------------------

interface ForgeCall {
  url: string;
  method: string;
  authorization: string | null;
}

type ForgeHandler = (url: URL, call: ForgeCall) => Response | undefined;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Mock `fetch` for the forge REST layer (404 for anything unowned). */
function forgeFetch(handler: ForgeHandler): { impl: typeof fetch; calls: ForgeCall[] } {
  const calls: ForgeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const url = new URL(raw);
    const headers = new Headers(
      init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    const requestCall: ForgeCall = {
      url: raw,
      method: (init?.method ?? "GET").toUpperCase(),
      authorization: headers.get("authorization"),
    };
    calls.push(requestCall);
    return handler(url, requestCall) ?? jsonResponse(404, { message: "Not Found" });
  }) as typeof fetch;
  return { impl, calls };
}

// ---------------------------------------------------------------------------
// tools/list + catalogue
// ---------------------------------------------------------------------------

describe("wave31 /mcp — self-configuration tools are advertised", () => {
  test("tools/list includes cortex_sources, cortex_pages, cortex_compile_skill, cortex_scope_ontology", async () => {
    const runtime = await startServer();
    const listed = await mcp(runtime.url, "tools/list", {});
    expect(listed.status).toBe(200);
    const names = ((listed.json.result as Json).tools as Json[]).map((entry) => entry.name);
    expect(names).toContain("cortex_sources");
    expect(names).toContain("cortex_pages");
    expect(names).toContain("cortex_compile_skill");
    expect(names).toContain("cortex_scope_ontology");
    // The historical tools are still there: this is additive, never a swap.
    expect(names).toContain("cortex_recall");
    expect(names).toContain("cortex_record");
  });

  test("catalog lists all three forges with least-privilege guidance and the live Paperless schema", async () => {
    const runtime = await startServer();
    const { payload } = await tool(runtime.url, "cortex_sources", { action: "catalog" });

    const forges = payload.gitForges as Json[];
    expect(forges.map((forge) => forge.vendor).sort()).toEqual(["gitea", "github", "gitlab"]);
    for (const forge of forges) {
      expect(forge.supportsSelfHostedHttp).toBe(true);
      expect(forge.supportsWiki).toBe(true);
      expect(typeof forge.supportsSubgroups).toBe("boolean");
      // Least privilege: the human guide must say User: Read is NOT needed.
      expect(String(forge.requiredScopes.note)).toContain("read_user");
      expect(String(forge.requiredScopes.note)).toContain("NOT needed");
      expect(Array.isArray(forge.requiredScopes.minimal)).toBe(true);
      // The agent learns exactly what to ask the user for.
      const tokenField = (forge.fields as Json[]).find((field) => field.key === "token");
      expect(tokenField).toBeDefined();
      expect(tokenField?.type).toBe("secret");
      expect(tokenField?.required).toBe(true);
      expect(String(tokenField?.ask).length).toBeGreaterThan(10);
    }
    const gitlab = forges.find((forge) => forge.vendor === "gitlab");
    expect(gitlab?.supportsSubgroups).toBe(true);

    // The connector menu is live: Paperless-ngx ships its real schema.
    const plugins = payload.connectorPlugins as Json[];
    const paperless = plugins.find((plugin) => plugin.id === "paperless-ngx");
    expect(paperless).toBeDefined();
    expect(paperless?.label).toBe("Paperless-ngx");
    const schema = paperless?.configSchema as Json[];
    expect(schema.some((field) => field.key === "baseUrl")).toBe(true);
    expect(schema.some((field) => field.key === "token" && field.type === "secret")).toBe(true);

    // Local/import paths and the MCP tool menu are described too.
    const imports = payload.localAndImports as Json[];
    const haystack = JSON.stringify(imports);
    expect(haystack).toContain("/v1/ingest/batch");
    expect(haystack).toContain("/v1/ingest/dir");
    expect(haystack).toContain("cortex watch-dir");
    expect(haystack).toContain("cortex import-cogx");
    expect(haystack).toContain("cortex import-mem0");
    expect(haystack).toContain("cortex import-v1");
    expect(payload.mcpTools).toContain("cortex_sources");
    expect(payload.mcpTools).toContain("cortex_compile_skill");
  });

  test("catalog includes a dynamically registered plugin with its own exact configSchema", async () => {
    const plugin: ConnectorPlugin<Record<string, unknown>> = {
      id: "wave31-custom",
      label: "Wave31 Custom",
      description: "Dynamically registered connector used by the catalogue test.",
      configSchema: [
        { key: "endpoint", label: "Endpoint", type: "url", required: true },
        { key: "apiKey", label: "API key", type: "secret", required: true },
      ],
      validateConfig(config: Record<string, unknown>): void {
        if (typeof config["endpoint"] !== "string") throw new Error("endpoint is required");
      },
      async verify() {
        return { ok: true, message: "ready" };
      },
      async *fetchDelta() {
        /* no documents in this test */
      },
    };
    const registry = new ConnectorRegistry();
    registry.register(plugin);
    const runtime = await startServer({ connectorRegistry: registry });

    const { payload } = await tool(runtime.url, "cortex_sources", { action: "catalog" });
    const custom = (payload.connectorPlugins as Json[]).find((entry) => entry.id === "wave31-custom");
    expect(custom).toBeDefined();
    expect((custom?.configSchema as Json[]).map((field) => field.key)).toEqual([
      "endpoint",
      "apiKey",
    ]);
  });
});

// ---------------------------------------------------------------------------
// cortex_sources — Git lifecycle
// ---------------------------------------------------------------------------

const GIT_TOKEN = "ghp_wave31SecretTokenValue123456";

describe("wave31 /mcp cortex_sources — Git lifecycle", () => {
  test("verify, browse, connect, list, update, sync, abort and delete without leaking a token", async () => {
    const { impl, calls } = forgeFetch((url) => {
      if (url.hostname === "gitlab.example.org" && url.pathname === "/api/v4/user") {
        return jsonResponse(200, { username: "wave31-operator" });
      }
      if (url.hostname === "gitlab.example.org" && url.pathname === "/api/v4/projects") {
        return jsonResponse(200, [
          {
            path_with_namespace: "acme/platform/core",
            default_branch: "trunk",
            visibility: "private",
            web_url: "https://gitlab.example.org/acme/platform/core",
            http_url_to_repo: "https://gitlab.example.org/acme/platform/core.git",
          },
        ]);
      }
      if (url.hostname === "gitea.example.org" && url.pathname === "/api/v1/user") {
        return jsonResponse(403, { message: "token does not have required scope" });
      }
      if (url.hostname === "api.github.com" && url.pathname === "/user") {
        return jsonResponse(401, { message: "Bad credentials" });
      }
      return undefined;
    });
    const runtime = await startServer({ gitFetchImpl: impl });
    const seen: string[] = [];

    // 1. A valid PAT verifies with the login.
    const verified = await tool(runtime.url, "cortex_sources", {
      action: "git_verify",
      vendor: "gitlab",
      baseUrl: "https://gitlab.example.org",
      token: GIT_TOKEN,
    });
    seen.push(JSON.stringify(verified.payload));
    expect(verified.isError).toBe(false);
    expect(verified.payload.valid).toBe(true);
    expect(verified.payload.login).toBe("wave31-operator");
    expect(calls[0]?.authorization).toBe(`Bearer ${GIT_TOKEN}`);

    // 2. A least-privilege 403 is still a VALID credential.
    const least = await tool(runtime.url, "cortex_sources", {
      action: "git_verify",
      vendor: "gitea",
      baseUrl: "https://gitea.example.org",
      token: "gitea-wave31-pat",
    });
    seen.push(JSON.stringify(least.payload));
    expect(least.payload.valid).toBe(true);
    expect(least.payload.login).toBeNull();
    expect(String(least.payload.message)).toContain("profile read not granted");

    // 3. A rejected PAT is a diagnosable forge_auth_failed — never a 401 and
    //    never an echo of the token.
    const rejected = await tool(runtime.url, "cortex_sources", {
      action: "git_verify",
      vendor: "github",
      token: GIT_TOKEN,
    });
    seen.push(JSON.stringify(rejected.payload));
    expect(rejected.payload.valid).toBe(false);
    expect(rejected.payload.code).toBe("forge_auth_failed");
    expect(String(rejected.payload.explained.title).length).toBeGreaterThan(0);
    expect(String(rejected.payload.explained.fix).length).toBeGreaterThan(0);

    // 4. Browse the forge's accessible repositories.
    const browsed = await tool(runtime.url, "cortex_sources", {
      action: "git_browse",
      vendor: "gitlab",
      baseUrl: "https://gitlab.example.org",
      token: GIT_TOKEN,
      page: 1,
    });
    seen.push(JSON.stringify(browsed.payload));
    expect(browsed.payload.success).toBe(true);
    expect(browsed.payload.repos[0].fullName).toBe("acme/platform/core");
    expect(browsed.payload.repos[0].defaultBranch).toBe("trunk");

    // 5. Connect a real local repository with a stored (encrypted) token.
    const repoDir = seedLocalRepo();
    const connected = await tool(runtime.url, "cortex_sources", {
      action: "git_connect",
      scopeId: runtime.scopeId,
      vendor: "github",
      name: "mcp local repo",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      token: GIT_TOKEN,
      allowLocalRepo: true,
      autoSyncMinutes: 0,
    });
    seen.push(JSON.stringify(connected.payload));
    expect(connected.payload.success).toBe(true);
    expect(connected.payload.connection.hasToken).toBe(true);
    const connectionId = connected.payload.connection.id as string;

    // 6. List (and the `sources` alias) shows it.
    const listed = await tool(runtime.url, "cortex_sources", {
      action: "git_list",
      scopeId: runtime.scopeId,
    });
    seen.push(JSON.stringify(listed.payload));
    expect(listed.payload.connections).toHaveLength(1);
    expect(listed.payload.sources).toHaveLength(1);
    expect(listed.payload.connections[0].id).toBe(connectionId);

    // 7. Update without ever receiving the old token back.
    const updated = await tool(runtime.url, "cortex_sources", {
      action: "git_update",
      id: connectionId,
      name: "mcp local repo renamed",
      wikiEnabled: true,
      autoSyncMinutes: 15,
    });
    seen.push(JSON.stringify(updated.payload));
    expect(updated.payload.connection.name).toBe("mcp local repo renamed");
    expect(updated.payload.connection.wikiEnabled).toBe(true);

    // 8. Sync writes real evidence and promotes the Auto-KG layer.
    const synced = await tool(runtime.url, "cortex_sources", {
      action: "git_sync",
      id: connectionId,
    });
    seen.push(JSON.stringify(synced.payload));
    expect(synced.isError).toBe(false);
    expect(synced.payload.result.filesIngested).toBeGreaterThan(0);
    expect(synced.payload.connection.lastStatus).toBe("ok");

    // 9. Abort on an idle connection unlocks cleanly.
    const aborted = await tool(runtime.url, "cortex_sources", {
      action: "git_abort",
      id: connectionId,
    });
    seen.push(JSON.stringify(aborted.payload));
    expect(aborted.payload.aborted).toBe(false);
    expect(aborted.payload.connection.id).toBe(connectionId);

    // 10. Delete (documents kept).
    const deleted = await tool(runtime.url, "cortex_sources", {
      action: "git_delete",
      id: connectionId,
    });
    seen.push(JSON.stringify(deleted.payload));
    expect(deleted.payload.deleted).toBe(true);
    const after = await tool(runtime.url, "cortex_sources", { action: "git_list" });
    expect(after.payload.connections).toHaveLength(0);

    // ZERO token leaks across the entire lifecycle.
    for (const body of seen) {
      expect(body).not.toContain(GIT_TOKEN);
    }
    // The stored row never carries the plaintext either.
    expect(JSON.stringify(runtime.engine.db)).not.toContain(GIT_TOKEN);
  });

  test("an unknown action is a caller error, not a silent no-op", async () => {
    const runtime = await startServer();
    const bad = await tool(runtime.url, "cortex_sources", { action: "nonsense" });
    expect(bad.isError).toBe(true);
    expect(bad.payload.code).toBe("invalid_request");
    expect(String(bad.payload.error)).toContain("cortex_sources");
  });
});

// ---------------------------------------------------------------------------
// cortex_sources — Connector lifecycle against a real mock Paperless server
// ---------------------------------------------------------------------------

const PAPERLESS_TOKEN = "paperless-wave31-secret-token";

interface PaperlessDoc {
  id: number;
  title: string;
  content: string;
  tags: number[];
  correspondent: number;
  modified: string;
}

function paperlessDoc(id: number, title: string, note: string): PaperlessDoc {
  return {
    id,
    title,
    content: `${title}. Unique note for this document: ${note}.`,
    tags: [id === 420 ? 2 : 1],
    correspondent: 7,
    modified: "2026-01-03T00:00:00Z",
  };
}

const DOC_42 = paperlessDoc(42, "Invoice 42 from Acme GmbH", "wave31-doc-42");
const DOC_420 = paperlessDoc(420, "Contract 420 with Acme GmbH", "wave31-doc-420");

/** A real local HTTP server impersonating a Paperless-ngx instance. */
async function startPaperlessMock(): Promise<{ baseUrl: string }> {
  const respond = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const handler = (requestUrl: string, authorization: string | undefined): Response => {
    if (authorization !== `Token ${PAPERLESS_TOKEN}`) {
      return respond(401, { detail: "Invalid token" });
    }
    const url = new URL(requestUrl, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/correspondents")) {
      return respond(200, { count: 1, next: null, results: [{ id: 7, name: "Acme GmbH" }] });
    }
    if (url.pathname.startsWith("/api/document_types")) {
      return respond(200, { count: 0, next: null, results: [] });
    }
    if (url.pathname.startsWith("/api/tags")) {
      return respond(200, {
        count: 2,
        next: null,
        results: [
          { id: 1, name: "invoices" },
          { id: 2, name: "contracts" },
        ],
      });
    }
    if (url.pathname === "/api/documents/" || url.pathname === "/api/documents") {
      const tagFilter = url.searchParams.get("tags__id__in");
      const documents =
        tagFilter === "1" ? [DOC_42] : tagFilter === "2" ? [DOC_420] : [DOC_42, DOC_420];
      const fields = url.searchParams.get("fields");
      const results =
        fields === "id" ? documents.map((doc) => ({ id: doc.id })) : documents;
      return respond(200, { count: results.length, next: null, results });
    }
    return respond(404, { detail: "not found" });
  };

  const server = createServer((request, response) => {
    const result = handler(
      request.url ?? "/",
      typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
    );
    response.writeHead(result.status, { "content-type": "application/json" });
    void result.text().then((text) => response.end(text));
  });
  httpServers.push(server);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe("wave31 /mcp cortex_sources — Connector lifecycle", () => {
  test("verify, connect, list, sync, abort and purge delete with zero secret leaks", async () => {
    const runtime = await startServer();
    const { baseUrl } = await startPaperlessMock();
    const seen: string[] = [];

    // 1. Verify a good token through the real Paperless plugin.
    const verified = await tool(runtime.url, "cortex_sources", {
      action: "connector_verify",
      pluginId: "paperless-ngx",
      config: { baseUrl },
      secrets: { token: PAPERLESS_TOKEN },
    });
    seen.push(JSON.stringify(verified.payload));
    expect(verified.payload.ok).toBe(true);
    expect(String(verified.payload.message)).toContain("Connected to Paperless-ngx");

    // 2. A rejected token is connector_auth_failed and never echoes the secret.
    const rejectedToken = "paperless-rejected-secret-value";
    const rejected = await tool(runtime.url, "cortex_sources", {
      action: "connector_verify",
      pluginId: "paperless-ngx",
      config: { baseUrl },
      secrets: { token: rejectedToken },
    });
    seen.push(JSON.stringify(rejected.payload));
    expect(rejected.payload.code).toBe("connector_auth_failed");
    expect(JSON.stringify(rejected.payload)).not.toContain(rejectedToken);

    // 3. Connect two sources that share one upstream document directory but
    //    own disjoint documents — the adjacency probe for exact-URI purge.
    const connectA = await tool(runtime.url, "cortex_sources", {
      action: "connector_connect",
      pluginId: "paperless-ngx",
      scopeId: runtime.scopeId,
      name: "Paperless invoices",
      config: { baseUrl, tagIds: [1] },
      secrets: { token: PAPERLESS_TOKEN },
      autoSyncMinutes: 0,
    });
    seen.push(JSON.stringify(connectA.payload));
    expect(connectA.payload.source.hasSecrets).toBe(true);
    expect(connectA.payload.source.secretKeys).toEqual(["token"]);
    const sourceA = connectA.payload.source.id as string;

    const connectB = await tool(runtime.url, "cortex_sources", {
      action: "connector_connect",
      pluginId: "paperless-ngx",
      scopeId: runtime.scopeId,
      name: "Paperless contracts",
      config: { baseUrl, tagIds: [2] },
      secrets: { token: PAPERLESS_TOKEN },
      autoSyncMinutes: 0,
    });
    seen.push(JSON.stringify(connectB.payload));
    const sourceB = connectB.payload.source.id as string;
    expect(sourceB).not.toBe(sourceA);

    // 4. List both.
    const listed = await tool(runtime.url, "cortex_sources", {
      action: "connector_list",
      scopeId: runtime.scopeId,
      pluginId: "paperless-ngx",
    });
    seen.push(JSON.stringify(listed.payload));
    expect(listed.payload.sources).toHaveLength(2);

    // 5. Sync both against the real mock server; evidence is signed and real.
    const syncedA = await tool(runtime.url, "cortex_sources", {
      action: "connector_sync",
      id: sourceA,
    });
    seen.push(JSON.stringify(syncedA.payload));
    expect(syncedA.payload.result.itemsUpserted).toBe(1);
    expect(syncedA.payload.source.lastStatus).toBe("ok");
    expect(syncedA.payload.source.documentCount).toBe(1);

    const syncedB = await tool(runtime.url, "cortex_sources", {
      action: "connector_sync",
      id: sourceB,
    });
    seen.push(JSON.stringify(syncedB.payload));
    expect(syncedB.payload.result.itemsUpserted).toBe(1);

    const evidenceFor = (suffix: string): Json[] =>
      runtime.engine
        .listEvidence(runtime.scopeId)
        .filter((record) => String(record.sourceUri).endsWith(suffix))
        .map((record) => record as unknown as Json);
    expect(evidenceFor("/documents/42").length).toBeGreaterThan(0);
    expect(evidenceFor("/documents/420").length).toBeGreaterThan(0);

    // 6. Abort on an idle source is a clean no-op.
    const aborted = await tool(runtime.url, "cortex_sources", {
      action: "connector_abort",
      id: sourceA,
    });
    seen.push(JSON.stringify(aborted.payload));
    expect(aborted.payload.aborted).toBe(false);

    // 7. Delete source A WITH purgeDocuments: its documents go, B's stay.
    const deleted = await tool(runtime.url, "cortex_sources", {
      action: "connector_delete",
      id: sourceA,
      purgeDocuments: true,
    });
    seen.push(JSON.stringify(deleted.payload));
    expect(deleted.payload.deleted).toBe(true);
    expect(deleted.payload.purgedEvidenceCount).toBeGreaterThan(0);
    expect(evidenceFor("/documents/42")).toHaveLength(0);
    // `…/documents/420` must survive a purge of `…/documents/42`.
    expect(evidenceFor("/documents/420").length).toBeGreaterThan(0);

    const remaining = await tool(runtime.url, "cortex_sources", {
      action: "connector_list",
    });
    expect(remaining.payload.sources).toHaveLength(1);
    expect(remaining.payload.sources[0].id).toBe(sourceB);

    // ZERO secret leaks: tokens never travel in any response.
    for (const body of seen) {
      expect(body).not.toContain(PAPERLESS_TOKEN);
    }
  });

  test("HTTP DELETE /v1/sources/connectors/:id?purgeDocuments=true also retracts exactly", async () => {
    const runtime = await startServer();
    const { baseUrl } = await startPaperlessMock();

    for (const [name, tagIds] of [
      ["Invoice source", [1]],
      ["Contract source", [2]],
    ] as const) {
      const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
        pluginId: "paperless-ngx",
        scopeId: runtime.scopeId,
        name,
        config: { baseUrl, tagIds },
        secrets: { token: PAPERLESS_TOKEN },
        autoSyncMinutes: 0,
      });
      expect(created.status).toBe(201);
      const id = created.json.source.id as string;
      const synced = await call(runtime.url, "POST", `/v1/sources/connectors/${id}/sync`);
      expect(synced.status).toBe(200);
      if (name === "Invoice source") {
        const removed = await call(
          runtime.url,
          "DELETE",
          `/v1/sources/connectors/${id}?purgeDocuments=true`,
        );
        expect(removed.status).toBe(200);
        expect(removed.json.purgedEvidenceCount).toBeGreaterThan(0);
      }
    }

    const active = runtime.engine
      .listEvidence(runtime.scopeId)
      .filter((record) => String(record.sourceUri).includes("/documents/"));
    expect(
      active.some((record) => String(record.sourceUri).endsWith("/documents/42")),
    ).toBe(false);
    expect(
      active.some((record) => String(record.sourceUri).endsWith("/documents/420")),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// cortex_pages / cortex_compile_skill / cortex_scope_ontology
// ---------------------------------------------------------------------------

describe("wave31 /mcp — pages, compiled skills and scope ontology", () => {
  const EVIDENCE_TEXT =
    "Cortex stores evidence with Ed25519 provenance inside embedded SQLite.";

  test("cortex_pages create, list, get, patch and freshness", async () => {
    const runtime = await startServer();
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: runtime.scopeId,
        content: EVIDENCE_TEXT,
        sourceUri: "doc://wave31/mcp-pages",
      },
      runtime.signer,
    );

    const created = await tool(runtime.url, "cortex_pages", {
      action: "create",
      scopeId: runtime.scopeId,
      slug: "mcp-architecture",
      title: "MCP Architecture",
      sections: [
        {
          sectionKey: "storage",
          heading: "Storage",
          body: "Cortex stores signed evidence inside embedded SQLite.",
          derivedFromIds: [evidence.id],
          quotes: [{ evidenceId: evidence.id, quote: "with Ed25519 provenance" }],
        },
      ],
    });
    expect(created.isError).toBe(false);
    expect(created.payload.page.slug).toBe("mcp-architecture");
    expect(created.payload.page.version).toBe(1);
    expect(String(created.payload.markdown)).toContain("# MCP Architecture");

    const listed = await tool(runtime.url, "cortex_pages", {
      action: "list",
      scopeId: runtime.scopeId,
    });
    expect((listed.payload.pages as Json[]).map((page) => page.slug)).toEqual([
      "mcp-architecture",
    ]);

    const fetched = await tool(runtime.url, "cortex_pages", {
      action: "get",
      scopeId: runtime.scopeId,
      slug: "mcp-architecture",
    });
    expect(fetched.payload.page.sections[0].proofCount.distinctPrincipals).toBe(1);
    expect(String(fetched.payload.markdown)).toContain("proof:");

    const patched = await tool(runtime.url, "cortex_pages", {
      action: "patch",
      scopeId: runtime.scopeId,
      slug: "mcp-architecture",
      reason: "wave31 mcp test",
      ops: [
        { op: "rename_title", title: "MCP Architecture (v2)" },
        {
          op: "upsert_section",
          sectionKey: "recall",
          heading: "Recall",
          body: "Recall is evidence-first and fenced.",
          derivedFromIds: [evidence.id],
        },
      ],
    });
    expect(patched.payload.page.title).toBe("MCP Architecture (v2)");
    expect(patched.payload.page.sections).toHaveLength(2);

    const fresh = await tool(runtime.url, "cortex_pages", {
      action: "freshness",
      scopeId: runtime.scopeId,
      slug: "mcp-architecture",
    });
    expect(fresh.payload.freshness.fresh).toBe(true);

    runtime.engine.forget(
      { evidenceId: evidence.id, reason: "wave31 mcp freshness probe" },
      runtime.signer,
    );
    const stale = await tool(runtime.url, "cortex_pages", {
      action: "freshness",
      scopeId: runtime.scopeId,
      slug: "mcp-architecture",
    });
    expect(stale.payload.freshness.fresh).toBe(false);
    const staleKeys = (stale.payload.freshness.staleSections as Json[]).map(
      (section) => section.sectionKey,
    );
    expect(staleKeys).toContain("storage");
    expect(staleKeys).toContain("recall");
  });

  test("cortex_compile_skill returns a traceable artifact from verified beliefs", async () => {
    const runtime = await startServer();
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: runtime.scopeId,
        content: "Cortex abstains when evidence is missing. Unsupported claims abstain honestly.",
        sourceUri: "doc://wave31/mcp-skill",
      },
      runtime.signer,
    );
    const belief = await runtime.engine.assertBelief(
      {
        scopeId: runtime.scopeId,
        kind: "fact",
        claimKey: "answer.abstention",
        content: "Cortex abstains when evidence is missing.",
        derivedFrom: [evidence.id],
        quotes: ["Unsupported claims abstain honestly."],
      },
      runtime.signer,
    );

    const compiled = await tool(runtime.url, "cortex_compile_skill", {
      scopeId: runtime.scopeId,
      name: "Wave31 MCP Skill",
      description: "Compiled over MCP from signed evidence so every rule cites its provenance.",
      version: "2.3.1",
      claimKeys: ["answer.abstention"],
      compiledAt: 1_700_000_000_000,
    });
    expect(compiled.isError).toBe(false);
    const artifact = compiled.payload.artifact as Json;
    expect(artifact.version).toBe("2.3.1");
    expect(artifact.counts.rules).toBe(1);
    expect(artifact.rules[0].beliefId).toBe(belief.id);
    expect(artifact.provenance.evidenceIds).toContain(evidence.id);
    expect(artifact.provenance.compiledAt).toBe(1_700_000_000_000);
    expect(String(artifact.markdown)).toContain("## Provenance");

    // Unknown standings are rejected loudly instead of silently compiling.
    const bad = await tool(runtime.url, "cortex_compile_skill", {
      scopeId: runtime.scopeId,
      name: "Wave31 MCP Skill",
      description: "Compiled over MCP from signed evidence so every rule cites its provenance.",
      standings: ["nonsense"],
    });
    expect(bad.isError).toBe(true);
    expect(bad.payload.code).toBe("invalid_request");
  });

  test("cortex_scope_ontology get, set and clear", async () => {
    const runtime = await startServer();
    const scope = runtime.engine.createScope(
      { id: "scope:wave31-mcp-ontology", name: "Wave31 MCP Ontology", kind: "team" },
      runtime.signer,
    );
    const ontology = {
      schemaVersion: "cortex/ontology@1",
      entityTypes: {
        Person: { description: "A human being acting as an individual." },
        Project: { description: "A bounded piece of work." },
      },
      edgeTypes: { WORKS_FOR: { description: "A person works for an organisation." } },
    };

    const empty = await tool(runtime.url, "cortex_scope_ontology", {
      action: "get",
      scopeId: scope.id,
    });
    expect(empty.payload.ontology).toBeNull();

    const set = await tool(runtime.url, "cortex_scope_ontology", {
      action: "set",
      scopeId: scope.id,
      ontology,
    });
    expect(set.payload.ontology.schemaVersion).toBe("cortex/ontology@1");
    expect(Object.keys(set.payload.ontology.entityTypes).sort()).toEqual([
      "Person",
      "Project",
    ]);

    const get = await tool(runtime.url, "cortex_scope_ontology", {
      action: "get",
      scopeId: scope.id,
    });
    expect(get.payload.ontology).toBeDefined();
    expect(get.payload.ontology.schemaVersion).toBe("cortex/ontology@1");

    const cleared = await tool(runtime.url, "cortex_scope_ontology", {
      action: "clear",
      scopeId: scope.id,
    });
    expect(cleared.payload.ontology).toBeNull();
    expect(runtime.engine.getScope(scope.id)?.ontology).toBeUndefined();

    const badOntology = await tool(runtime.url, "cortex_scope_ontology", {
      action: "set",
      scopeId: scope.id,
      ontology: { schemaVersion: "cortex/ontology@1", entityTypes: {}, edgeTypes: {} },
    });
    expect(badOntology.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Action-aware RBAC
// ---------------------------------------------------------------------------

describe("wave31 /mcp — action-aware RBAC", () => {
  test("requiredRoleForMcpTool is action-aware but backwards compatible", () => {
    // Backwards-compatible default (no args): the tool-level rung.
    expect(requiredRoleForMcpTool("cortex_sources")).toBe("admin");
    expect(requiredRoleForMcpTool("cortex_recall")).toBe("read");
    expect(requiredRoleForMcpTool("unknown_tool")).toBe("write");
    // Action-aware ladder.
    expect(requiredRoleForMcpTool("cortex_sources", { action: "catalog" })).toBe("read");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "git_list" })).toBe("read");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "connector_list" })).toBe("read");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "git_sync" })).toBe("ingest");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "connector_abort" })).toBe("ingest");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "git_connect" })).toBe("admin");
    expect(requiredRoleForMcpTool("cortex_sources", { action: "git_verify" })).toBe("admin");
    expect(requiredRoleForMcpTool("cortex_sources", {})).toBe("admin");
    expect(requiredRoleForMcpTool("cortex_pages", { action: "list" })).toBe("read");
    expect(requiredRoleForMcpTool("cortex_pages", { action: "patch" })).toBe("write");
    expect(requiredRoleForMcpTool("cortex_compile_skill", {})).toBe("read");
    expect(requiredRoleForMcpTool("cortex_scope_ontology", { action: "get" })).toBe("read");
    expect(requiredRoleForMcpTool("cortex_scope_ontology", { action: "clear" })).toBe("write");
  });

  test("read, ingest and admin keys each get exactly the actions their role allows", async () => {
    const runtime = await startServer();
    const repoDir = seedLocalRepo();
    const keyStore = new ApiKeyStore(runtime.engine.db);
    const readKey = keyStore.create({ name: "wave31 read", role: "read", scopes: ["*"] });
    const ingestKey = keyStore.create({ name: "wave31 ingest", role: "ingest", scopes: ["*"] });
    const adminKey = keyStore.create({ name: "wave31 admin", role: "admin", scopes: ["*"] });
    const asRead = { "x-api-key": readKey.key };
    const asIngest = { "x-api-key": ingestKey.key };
    const asAdmin = { "x-api-key": adminKey.key };

    // `read`: the catalogue, listing and a compile all pass.
    const catalog = await tool(runtime.url, "cortex_sources", { action: "catalog" }, asRead);
    expect(catalog.isError).toBe(false);
    expect((catalog.payload.gitForges as Json[]).length).toBe(3);
    const list = await tool(runtime.url, "cortex_sources", { action: "git_list" }, asRead);
    expect(list.isError).toBe(false);
    const compile = await tool(
      runtime.url,
      "cortex_compile_skill",
      {
        scopeId: runtime.scopeId,
        name: "Wave31 RBAC Skill",
        description: "Compiled by a read-role key: compiling never mutates the graph.",
      },
      asRead,
    );
    expect(compile.isError).toBe(false);

    // `read` cannot sync or connect.
    const readSync = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_sync", id: "gitc_any" },
      asRead,
    );
    expect(readSync.isError).toBe(true);
    expect(readSync.payload.code).toBe("insufficient_role");
    const readConnect = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_connect", repoUrl: repoDir, branch: "main", allowLocalRepo: true },
      asRead,
    );
    expect(readConnect.isError).toBe(true);
    expect(readConnect.payload.code).toBe("insufficient_role");

    // An admin connects a real local repository.
    const connected = await tool(
      runtime.url,
      "cortex_sources",
      {
        action: "git_connect",
        scopeId: runtime.scopeId,
        vendor: "github",
        name: "rbac repo",
        repoUrl: repoDir,
        branch: "main",
        globs: ["**/*.md"],
        allowLocalRepo: true,
        autoSyncMinutes: 0,
      },
      asAdmin,
    );
    expect(connected.isError).toBe(false);
    expect(connected.payload.success).toBe(true);
    const connectionId = connected.payload.connection.id as string;

    // `ingest` may sync (it writes evidence) but still not connect.
    const ingestSync = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_sync", id: connectionId },
      asIngest,
    );
    expect(ingestSync.isError).toBe(false);
    expect(ingestSync.payload.result.filesIngested).toBeGreaterThan(0);

    const ingestConnect = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_connect", repoUrl: repoDir, branch: "main", allowLocalRepo: true },
      asIngest,
    );
    expect(ingestConnect.isError).toBe(true);
    expect(ingestConnect.payload.code).toBe("insufficient_role");

    const aborted = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_abort", id: connectionId },
      asIngest,
    );
    expect(aborted.isError).toBe(false);

    // `cortex_pages` create needs `write`; a read key is refused.
    const readPage = await tool(
      runtime.url,
      "cortex_pages",
      { action: "create", scopeId: runtime.scopeId, slug: "rbac-page", title: "RBAC", sections: [] },
      asRead,
    );
    expect(readPage.isError).toBe(true);
    expect(readPage.payload.code).toBe("insufficient_role");

    const clean = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_delete", id: connectionId },
      asAdmin,
    );
    expect(clean.payload.deleted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GET /v1/skills/compile query parity
// ---------------------------------------------------------------------------

describe("wave31 GET /v1/skills/compile — claimKey, standings and compiledAt", () => {
  test("repeated claimKey, CSV claimKeys, standings and compiledAt are all honoured", async () => {
    const runtime = await startServer();
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: runtime.scopeId,
        content:
          "Cortex abstains when evidence is missing. Every compiled rule cites its provenance.",
        sourceUri: "doc://wave31/compile-query",
      },
      runtime.signer,
    );
    for (const claimKey of ["answer.abstention", "answer.provenance"]) {
      await runtime.engine.assertBelief(
        {
          scopeId: runtime.scopeId,
          kind: "fact",
          claimKey,
          content: `Claim ${claimKey} is compiled with provenance.`,
          derivedFrom: [evidence.id],
        },
        runtime.signer,
      );
    }

    const base = {
      scope: runtime.scopeId,
      name: "Wave31 Query Skill",
      description: "Compiled from query parameters with claim keys, standings and a fixed clock.",
      version: "2.3.1",
    };

    // CSV `claimKeys`: exactly one claim key.
    const csv = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({ ...base, claimKeys: "answer.abstention" }).toString()}`,
    );
    expect(csv.status).toBe(200);
    const csvRules = (csv.json.artifact as Json).rules as Json[];
    expect(csvRules).toHaveLength(1);
    expect(csvRules[0]?.claimKey).toBe("answer.abstention");

    // Repeated `claimKey` selects both claim keys.
    const repeated = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams(base).toString()}` +
        "&claimKey=answer.abstention&claimKey=answer.provenance",
    );
    expect(repeated.status).toBe(200);
    const repeatedRules = (repeated.json.artifact as Json).rules as Json[];
    expect(repeatedRules.map((rule) => rule.claimKey).sort()).toEqual([
      "answer.abstention",
      "answer.provenance",
    ]);

    // CSV `claimKeys` with two keys if the caller uses the plural form.
    const pluralCsv = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({
        ...base,
        claimKeys: "answer.abstention,answer.provenance",
      }).toString()}`,
    );
    expect(pluralCsv.status).toBe(200);
    expect(((pluralCsv.json.artifact as Json).rules as Json[]).length).toBe(2);

    // `standings=proposed` excludes the accepted default rules.
    const proposed = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({ ...base, standings: "proposed" }).toString()}`,
    );
    expect(proposed.status).toBe(200);
    expect(((proposed.json.artifact as Json).rules as Json[]).length).toBe(0);

    // `standings=accepted,corroborated` keeps them.
    const accepted = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({
        ...base,
        standings: "accepted,corroborated",
      }).toString()}`,
    );
    expect(accepted.status).toBe(200);
    expect(((accepted.json.artifact as Json).rules as Json[]).length).toBe(2);

    // An unknown standing is a caller error, never a silent filter.
    const invalid = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({ ...base, standings: "nonsense" }).toString()}`,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe("invalid_request");

    // `compiledAt` pins the compile clock (deterministic artifacts).
    const deterministic = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({
        ...base,
        compiledAt: "1700000000000",
      }).toString()}`,
    );
    expect(deterministic.status).toBe(200);
    expect((deterministic.json.artifact as Json).provenance.compiledAt).toBe(1_700_000_000_000);

    const badClock = await call(
      runtime.url,
      "GET",
      `/v1/skills/compile?${new URLSearchParams({ ...base, compiledAt: "not-a-clock" }).toString()}`,
    );
    expect(badClock.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Scope isolation, connector auth mapping and forge baseUrl validation
// ---------------------------------------------------------------------------

/** A hermetic connector plugin used by the scope-isolation and 401 tests. */
function memoryPlugin(): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "memory-test",
    label: "Memory Test",
    description: "Hermetic connector plugin used by the scope-isolation tests.",
    configSchema: [{ key: "baseUrl", label: "Base URL", type: "url", required: true }],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config["baseUrl"] !== "string") throw new Error("baseUrl is required");
    },
    async verify() {
      return { ok: true, message: "ready" };
    },
    async *fetchDelta() {
      /* no documents in these tests */
    },
  };
}

/** A plugin whose delta stream reports a rejected upstream credential. */
function authFailingPlugin(secretEcho: string): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "auth-failing-test",
    label: "Auth Failing Test",
    description: "Hermetic connector plugin that fails its delta with an upstream 401.",
    configSchema: [{ key: "baseUrl", label: "Base URL", type: "url", required: true }],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config["baseUrl"] !== "string") throw new Error("baseUrl is required");
    },
    async verify() {
      return { ok: true, message: "ready" };
    },
    async *fetchDelta() {
      throw new Error(`Paperless-ngx rejected the API token (HTTP 401) token ${secretEcho}`);
    },
  };
}

function memoryRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.register(memoryPlugin());
  return registry;
}

describe("wave31 scope isolation — scoped API keys cannot touch another scope's source", () => {
  test("HTTP git :id routes answer 403 scope_forbidden for another scope's connection", async () => {
    const runtime = await startServer();
    const scopeA = runtime.engine.createScope(
      { id: "scope:wave31-iso-a", name: "Iso A", kind: "team" },
      runtime.signer,
    );
    const scopeB = runtime.engine.createScope(
      { id: "scope:wave31-iso-b", name: "Iso B", kind: "team" },
      runtime.signer,
    );
    const repoDir = seedLocalRepo();
    const created = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: scopeB.id,
      vendor: "github",
      name: "scope B repo",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      allowLocalRepo: true,
    });
    expect(created.status).toBe(201);
    const connectionId = created.json.connection.id as string;

    const keyStore = new ApiKeyStore(runtime.engine.db);
    const scopedA = keyStore.create({
      name: "scope A admin",
      role: "admin",
      scopes: [scopeA.id],
    });
    const asA = { "x-api-key": scopedA.key };

    for (const [method, path] of [
      ["GET", `/v1/sources/git/${connectionId}`],
      ["PATCH", `/v1/sources/git/${connectionId}`],
      ["POST", `/v1/sources/git/${connectionId}/sync`],
      ["POST", `/v1/sources/git/${connectionId}/abort`],
      ["DELETE", `/v1/sources/git/${connectionId}`],
    ] as const) {
      const response = await call(
        runtime.url,
        method,
        path,
        method === "PATCH" ? { name: "hijacked" } : undefined,
        asA,
      );
      expect(response.status).toBe(403);
      expect(response.json.code).toBe("scope_forbidden");
    }

    // The connection survived every rejected call, untouched.
    const still = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`);
    expect(still.status).toBe(200);
    expect(still.json.connection.name).toBe("scope B repo");
    expect(still.json.connection.scopeId).toBe(scopeB.id);

    // A key scoped to B itself is allowed (the guard is not over-broad).
    const scopedB = keyStore.create({ name: "scope B admin", role: "admin", scopes: [scopeB.id] });
    const own = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`, undefined, {
      "x-api-key": scopedB.key,
    });
    expect(own.status).toBe(200);
    expect(own.json.connection.id).toBe(connectionId);
  });

  test("HTTP connector :id routes answer 403 scope_forbidden and lists hide other scopes", async () => {
    const runtime = await startServer({ connectorRegistry: memoryRegistry() });
    const scopeA = runtime.engine.createScope(
      { id: "scope:wave31-iso-a", name: "Iso A", kind: "team" },
      runtime.signer,
    );
    const scopeB = runtime.engine.createScope(
      { id: "scope:wave31-iso-b", name: "Iso B", kind: "team" },
      runtime.signer,
    );
    const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "memory-test",
      scopeId: scopeB.id,
      name: "scope B connector",
      config: { baseUrl: "https://memory.example.org" },
      autoSyncMinutes: 0,
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.source.id as string;

    const keyStore = new ApiKeyStore(runtime.engine.db);
    const scopedA = keyStore.create({
      name: "scope A admin",
      role: "admin",
      scopes: [scopeA.id],
    });
    const asA = { "x-api-key": scopedA.key };

    // A scope:A key NEVER sees scope:B's connectors in either list form.
    const listed = await call(runtime.url, "GET", "/v1/sources/connectors", undefined, asA);
    expect(listed.status).toBe(200);
    expect(listed.json.sources).toEqual([]);
    const listedExplicit = await call(
      runtime.url,
      "GET",
      `/v1/sources/connectors?scope=${encodeURIComponent(scopeB.id)}`,
      undefined,
      asA,
    );
    // Asking for another scope's list explicitly is a 403, never a partial list.
    expect(listedExplicit.status).toBe(403);
    expect(listedExplicit.json.code).toBe("scope_forbidden");

    for (const [method, path] of [
      ["GET", `/v1/sources/connectors/${sourceId}`],
      ["PATCH", `/v1/sources/connectors/${sourceId}`],
      ["POST", `/v1/sources/connectors/${sourceId}/sync`],
      ["POST", `/v1/sources/connectors/${sourceId}/abort`],
      ["DELETE", `/v1/sources/connectors/${sourceId}`],
    ] as const) {
      const response = await call(
        runtime.url,
        method,
        path,
        method === "PATCH" ? { name: "hijacked" } : undefined,
        asA,
      );
      expect(response.status).toBe(403);
      expect(response.json.code).toBe("scope_forbidden");
    }

    const still = await call(runtime.url, "GET", `/v1/sources/connectors/${sourceId}`);
    expect(still.status).toBe(200);
    expect(still.json.source.name).toBe("scope B connector");
    expect(still.json.source.scopeId).toBe(scopeB.id);
  });

  test("MCP cortex_sources single-resource actions answer scope_forbidden for another scope", async () => {
    const runtime = await startServer({
      connectorRegistry: memoryRegistry(),
    });
    const scopeA = runtime.engine.createScope(
      { id: "scope:wave31-iso-a", name: "Iso A", kind: "team" },
      runtime.signer,
    );
    const scopeB = runtime.engine.createScope(
      { id: "scope:wave31-iso-b", name: "Iso B", kind: "team" },
      runtime.signer,
    );
    const repoDir = seedLocalRepo();
    const gitConnection = await tool(runtime.url, "cortex_sources", {
      action: "git_connect",
      scopeId: scopeB.id,
      vendor: "github",
      name: "scope B repo",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      allowLocalRepo: true,
      autoSyncMinutes: 0,
    });
    expect(gitConnection.payload.success).toBe(true);
    const connectionId = gitConnection.payload.connection.id as string;

    const connector = await tool(runtime.url, "cortex_sources", {
      action: "connector_connect",
      pluginId: "memory-test",
      scopeId: scopeB.id,
      name: "scope B connector",
      config: { baseUrl: "https://memory.example.org" },
      autoSyncMinutes: 0,
    });
    expect(connector.payload.success).toBe(true);
    const sourceId = connector.payload.source.id as string;

    const keyStore = new ApiKeyStore(runtime.engine.db);
    const scopedA = keyStore.create({
      name: "scope A admin",
      role: "admin",
      scopes: [scopeA.id],
    });
    const asA = { "x-api-key": scopedA.key };

    // Lists are filtered, never a cross-scope leak.
    const gitList = await tool(runtime.url, "cortex_sources", { action: "git_list" }, asA);
    expect(gitList.isError).toBe(false);
    expect(gitList.payload.connections).toEqual([]);
    const connectorList = await tool(
      runtime.url,
      "cortex_sources",
      { action: "connector_list" },
      asA,
    );
    expect(connectorList.payload.sources).toEqual([]);

    for (const args of [
      { action: "git_update", id: connectionId, name: "hijacked" },
      { action: "git_sync", id: connectionId },
      { action: "git_abort", id: connectionId },
      { action: "connector_update", id: sourceId, name: "hijacked" },
      { action: "connector_sync", id: sourceId },
      { action: "connector_abort", id: sourceId },
      { action: "connector_delete", id: sourceId, purgeDocuments: true },
      { action: "git_delete", id: connectionId, purgeDocuments: true },
    ] as const) {
      const denied = await tool(runtime.url, "cortex_sources", args, asA);
      expect(denied.isError).toBe(true);
      expect(denied.payload.code).toBe("scope_forbidden");
    }

    // Nothing was mutated or deleted by the rejected calls.
    const stillGit = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`);
    expect(stillGit.status).toBe(200);
    expect(stillGit.json.connection.name).toBe("scope B repo");
    const stillConnector = await call(runtime.url, "GET", `/v1/sources/connectors/${sourceId}`);
    expect(stillConnector.status).toBe(200);

    // A scope:B key sees and can abort its own resources (not over-broad).
    const scopedB = keyStore.create({ name: "scope B admin", role: "admin", scopes: [scopeB.id] });
    const ownList = await tool(runtime.url, "cortex_sources", { action: "git_list" }, {
      "x-api-key": scopedB.key,
    });
    expect(ownList.payload.connections).toHaveLength(1);
    const ownAbort = await tool(
      runtime.url,
      "cortex_sources",
      { action: "git_abort", id: connectionId },
      { "x-api-key": scopedB.key },
    );
    expect(ownAbort.isError).toBe(false);
    expect(ownAbort.payload.aborted).toBe(false);

    // A scoped key also cannot CREATE into another scope.
    const crossCreate = await tool(
      runtime.url,
      "cortex_sources",
      {
        action: "git_connect",
        scopeId: scopeB.id,
        repoUrl: repoDir,
        branch: "main",
        allowLocalRepo: true,
      },
      asA,
    );
    expect(crossCreate.isError).toBe(true);
    expect(crossCreate.payload.code).toBe("scope_forbidden");
  });
});

describe("wave31 connector sync — upstream 401 maps to 403 connector_auth_failed", () => {
  const SECRET = "supersecretvaluetoken";

  test("HTTP sync returns 403 connector_auth_failed with the secret scrubbed", async () => {
    const registry = new ConnectorRegistry();
    registry.register(authFailingPlugin(SECRET));
    const runtime = await startServer({ connectorRegistry: registry });

    const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "auth-failing-test",
      scopeId: runtime.scopeId,
      name: "401 source",
      config: { baseUrl: "https://memory.example.org" },
      secrets: { token: SECRET },
      autoSyncMinutes: 0,
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.source.id as string;

    const synced = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(synced.status).toBe(403);
    expect(synced.status).not.toBe(401);
    expect(synced.json.error.code).toBe("connector_auth_failed");
    expect(JSON.stringify(synced.json)).not.toContain(SECRET);
  });

  test("MCP connector_sync returns connector_auth_failed with the secret scrubbed", async () => {
    const registry = new ConnectorRegistry();
    registry.register(authFailingPlugin(SECRET));
    const runtime = await startServer({ connectorRegistry: registry });

    const created = await tool(runtime.url, "cortex_sources", {
      action: "connector_connect",
      pluginId: "auth-failing-test",
      scopeId: runtime.scopeId,
      name: "401 source",
      config: { baseUrl: "https://memory.example.org" },
      secrets: { token: SECRET },
      autoSyncMinutes: 0,
    });
    const sourceId = created.payload.source.id as string;

    const synced = await tool(runtime.url, "cortex_sources", {
      action: "connector_sync",
      id: sourceId,
    });
    expect(synced.isError).toBe(true);
    expect(synced.payload.code).toBe("connector_auth_failed");
    expect(JSON.stringify(synced.payload)).not.toContain(SECRET);
  });
});

describe("wave31 forge baseUrl — caller errors are 400 invalid_request", () => {
  test("verify, browse and create reject a malformed baseUrl with 400", async () => {
    const runtime = await startServer();
    const badBaseUrl = "ftp://forge.example.org";

    const verified = await call(runtime.url, "POST", "/v1/sources/git/verify", {
      vendor: "github",
      baseUrl: badBaseUrl,
      token: "some-pat",
    });
    expect(verified.status).toBe(400);
    expect(verified.json.error.code).toBe("invalid_request");

    const browsed = await call(runtime.url, "POST", "/v1/sources/git/browse", {
      vendor: "gitlab",
      baseUrl: badBaseUrl,
      token: "some-pat",
    });
    expect(browsed.status).toBe(400);
    expect(browsed.json.error.code).toBe("invalid_request");

    const created = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      vendor: "gitea",
      repoUrl: "https://gitea.example.org/acme/docs.git",
      branch: "main",
      baseUrl: badBaseUrl,
    });
    expect(created.status).toBe(400);
    expect(created.json.code).toBe("invalid_request");
  });

  test("MCP git_connect surfaces the same invalid_request code", async () => {
    const runtime = await startServer();
    const created = await tool(runtime.url, "cortex_sources", {
      action: "git_connect",
      scopeId: runtime.scopeId,
      vendor: "gitea",
      repoUrl: "https://gitea.example.org/acme/docs.git",
      branch: "main",
      baseUrl: "ftp://forge.example.org",
    });
    expect(created.isError).toBe(true);
    expect(created.payload.code).toBe("invalid_request");
  });
});

describe("wave31 auth — /v1/sources/github/:id/abort is an ingest unlock", () => {
  test("abort matches the canonical git route role", () => {
    expect(requiredRoleForHttp("POST", "/v1/sources/git/abc/abort")).toBe("ingest");
    expect(requiredRoleForHttp("POST", "/v1/sources/github/abc/abort")).toBe("ingest");
    expect(requiredRoleForHttp("POST", "/v1/sources/github/abc/sync")).toBe("ingest");
    // Everything else on a connection stays admin.
    expect(requiredRoleForHttp("PATCH", "/v1/sources/github/abc")).toBe("admin");
  });
});
