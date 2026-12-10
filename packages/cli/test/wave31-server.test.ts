/**
 * Wave 31 Slice E1 — daemon wiring for multi-forge git, connector plugins,
 * knowledge pages, the skill compiler and code-as-graph ingest.
 *
 * Everything runs against a real `createCortexHttpServer` over an in-memory
 * engine, a real temp git repository and hermetic mock forge/connector
 * transports (injected through `gitFetchImpl` / `connectorRegistry`, never an
 * env variable). The product invariants pinned here:
 *
 *  - an upstream forge `401` becomes HTTP **403** `forge_auth_failed` (a bad
 *    PAT never logs a browser/session caller out) and a least-privilege `403`
 *    verifies as valid;
 *  - `/v1/sources/github*` stays a 100% working alias of `/v1/sources/git*`;
 *  - connector verification maps a `401` to `403 connector_auth_failed`, a
 *    connector sync writes signed evidence and `?purgeDocuments=true` leaves
 *    zero stale recall hits;
 *  - knowledge pages are authored through `PATCH /v1/pages/:slug` and report
 *    surgical freshness after a cited evidence record is forgotten;
 *  - a `.ts` upload produces Code-as-Graph metadata and symbol recall;
 *  - the CLI routes `import-cogx`, `import-mem0` and `compile-skill`
 *    (`--skill-version`, `--check` on the `--json` envelope).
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
  cogxRecordChecksum,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { ConnectorRegistry, type ConnectorPlugin } from "@mocaos/cortex-connectors";

import { requiredRoleForHttp } from "../src/auth.ts";
import { UsageError, httpStatusForCode } from "../src/errors.ts";
import { runCli } from "../src/commands.ts";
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

function tempDir(prefix = "cortex-wave31-"): string {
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
  const signer = generateKeypair("human:wave31-server-test", "human");
  engine.registerPrincipal(signer);
  const dataDir = tempDir();
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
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

/** A local git repository with one Markdown file, for real sync tests. */
function seedLocalRepo(): string {
  const root = tempDir("cortex-wave31-repo-");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "wave31@example.org"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Wave31"]);
  writeFileSync(
    join(repoDir, "README.md"),
    "# Wave31 repo\n\nMulti-forge operator documentation for GitLab and Gitea.\n",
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

/**
 * Mock `fetch` for the forge REST layer. The handler returns a `Response` for a
 * route it owns and `undefined` for everything else (answered with a 404).
 */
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
    const response = handler(url, requestCall);
    if (response) return response;
    return jsonResponse(404, { message: "Not Found" });
  }) as typeof fetch;
  return { impl, calls };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A local smart-HTTP git server that always answers `401 Unauthorized`. */
async function startAuthDeniedServer(): Promise<{ port: number }> {
  const server = createServer((_request, response) => {
    response.writeHead(401, {
      "www-authenticate": 'Basic realm="wave31"',
      "content-type": "text/plain",
    });
    response.end("Unauthorized");
  });
  httpServers.push(server);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address !== null ? address.port : 0,
  };
}

// ---------------------------------------------------------------------------
// Multi-forge git endpoints
// ---------------------------------------------------------------------------

describe("wave31 /v1/sources/git — credential verify & browse", () => {
  test("least-privilege 403 verifies as valid; a rejected PAT is 403 forge_auth_failed", async () => {
    const { impl, calls } = forgeFetch((url) => {
      if (url.hostname === "gitea.example.org" && url.pathname === "/api/v1/user") {
        return jsonResponse(403, { message: "token does not have required scope" });
      }
      if (url.hostname === "gitlab.example.org" && url.pathname === "/api/v4/user") {
        return jsonResponse(200, { username: "wave31-operator" });
      }
      if (url.hostname === "api.github.com" && url.pathname === "/user") {
        return jsonResponse(401, { message: "Bad credentials" });
      }
      return undefined;
    });
    const runtime = await startServer({ gitFetchImpl: impl });

    const least = await call(runtime.url, "POST", "/v1/sources/git/verify", {
      vendor: "gitea",
      baseUrl: "https://gitea.example.org",
      token: "gitea-pat-123",
    });
    expect(least.status).toBe(200);
    expect(least.json.valid).toBe(true);
    expect(least.json.login).toBeNull();
    expect(String(least.json.message)).toContain("profile read not granted");
    // Per-vendor auth scheme, verified on the wire.
    expect(calls[0]?.authorization).toBe("token gitea-pat-123");

    const gitlab = await call(runtime.url, "POST", "/v1/sources/git/verify", {
      vendor: "gitlab",
      baseUrl: "https://gitlab.example.org",
      token: "gitlab-pat-456",
    });
    expect(gitlab.status).toBe(200);
    expect(gitlab.json.valid).toBe(true);
    expect(gitlab.json.login).toBe("wave31-operator");
    expect(calls[1]?.authorization).toBe("Bearer gitlab-pat-456");

    const rejected = await call(runtime.url, "POST", "/v1/sources/git/verify", {
      vendor: "github",
      token: "bad-pat",
    });
    // NEVER 401: a forge credential failure must not end the caller's session.
    expect(rejected.status).toBe(403);
    expect(rejected.status).not.toBe(401);
    expect(rejected.json.error.code).toBe("forge_auth_failed");
    expect(rejected.json.error.explained.title).toBeTruthy();
    expect(String(rejected.json.error.explained.fix).length).toBeGreaterThan(0);
    expect(JSON.stringify(rejected.json)).not.toContain("bad-pat");
  });

  test("browse lists repositories with the provider's clone metadata", async () => {
    const { impl, calls } = forgeFetch((url) => {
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
      if (url.hostname === "gitea.example.org" && url.pathname === "/api/v1/user/repos") {
        return jsonResponse(401, { message: "Unauthorized" });
      }
      return undefined;
    });
    const runtime = await startServer({ gitFetchImpl: impl });

    const listed = await call(runtime.url, "POST", "/v1/sources/git/browse", {
      vendor: "gitlab",
      baseUrl: "https://gitlab.example.org",
      token: "gitlab-pat",
      page: 2,
    });
    expect(listed.status).toBe(200);
    expect(listed.json.vendor).toBe("gitlab");
    expect(listed.json.page).toBe(2);
    expect(listed.json.repos).toHaveLength(1);
    expect(listed.json.repos[0].fullName).toBe("acme/platform/core");
    expect(listed.json.repos[0].defaultBranch).toBe("trunk");
    expect(calls[0]?.url).toContain("page=2");

    const rejected = await call(runtime.url, "POST", "/v1/sources/git/browse", {
      vendor: "gitea",
      baseUrl: "https://gitea.example.org",
      token: "stale-pat",
    });
    expect(rejected.status).toBe(403);
    expect(rejected.json.error.code).toBe("forge_auth_failed");
  });
});

describe("wave31 /v1/sources/git — connections", () => {
  test("resolves the default branch, fails open offline and honours a hard 401", async () => {
    const { impl, calls } = forgeFetch((url) => {
      if (url.hostname === "api.github.com" && url.pathname === "/repos/acme/defaultdemo") {
        return jsonResponse(200, { default_branch: "trunk" });
      }
      if (url.hostname === "api.github.com" && url.pathname === "/repos/acme/locked") {
        return jsonResponse(401, { message: "Bad credentials" });
      }
      return undefined;
    });
    const runtime = await startServer({ gitFetchImpl: impl });

    const resolved = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      repoUrl: "https://github.com/acme/defaultdemo.git",
      name: "default branch repo",
    });
    expect(resolved.status).toBe(201);
    expect(resolved.json.connection.vendor).toBe("github");
    expect(resolved.json.connection.branch).toBe("trunk");
    expect(calls.some((entry) => entry.url.endsWith("/repos/acme/defaultdemo"))).toBe(true);

    // Auto-detected vendor, full GitLab subgroup namespace preserved.
    const gitlab = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      repoUrl: "https://gitlab.com/acme/platform/core.git",
      branch: "main",
    });
    expect(gitlab.status).toBe(201);
    expect(gitlab.json.connection.vendor).toBe("gitlab");
    expect(gitlab.json.connection.name).toBe("acme/platform/core");

    // A 401 during the default-branch lookup is a credential failure.
    const locked = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      repoUrl: "https://github.com/acme/locked.git",
    });
    expect(locked.status).toBe(403);
    expect(locked.json.error.code).toBe("forge_auth_failed");

    // Offline forge: the create still succeeds and keeps `main`.
    const offline = await startServer({
      gitFetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const fallback = await call(offline.url, "POST", "/v1/sources/git", {
      scopeId: offline.scopeId,
      repoUrl: "https://github.com/acme/offline.git",
    });
    expect(fallback.status).toBe(201);
    expect(fallback.json.connection.branch).toBe("main");
  });

  test("CRUD, sync, abort and DELETE ?purgeDocuments=true", async () => {
    const runtime = await startServer();
    const repoDir = seedLocalRepo();

    const created = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      vendor: "github",
      name: "wave31 local repo",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      allowLocalRepo: true,
      autoSyncMinutes: 0,
    });
    expect(created.status).toBe(201);
    expect(created.json.connection.hasToken).toBe(false);
    const connectionId = created.json.connection.id as string;

    const list = await call(
      runtime.url,
      "GET",
      `/v1/sources/git?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(list.status).toBe(200);
    expect(list.json.connections).toHaveLength(1);
    // `sources` is the same list under its Wave 31 name.
    expect(list.json.sources).toHaveLength(1);

    const fetched = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json.connection.id).toBe(connectionId);

    const patched = await call(runtime.url, "PATCH", `/v1/sources/git/${connectionId}`, {
      name: "renamed wave31 repo",
      wikiEnabled: true,
      autoSyncMinutes: 15,
      globs: ["**/*.md", "**/*.mdx"],
    });
    expect(patched.status).toBe(200);
    expect(patched.json.connection.name).toBe("renamed wave31 repo");
    expect(patched.json.connection.wikiEnabled).toBe(true);
    expect(patched.json.connection.globs).toEqual(["**/*.md", "**/*.mdx"]);

    const synced = await call(runtime.url, "POST", `/v1/sources/git/${connectionId}/sync`);
    expect(synced.status).toBe(200);
    expect(synced.json.result.filesIngested).toBeGreaterThan(0);
    expect(synced.json.connection.lastStatus).toBe("ok");

    const aborted = await call(runtime.url, "POST", `/v1/sources/git/${connectionId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.json.aborted).toBe(false);
    expect(aborted.json.connection.id).toBe(connectionId);

    // Evidence recorded under the connection's own prefix is purged exactly.
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: runtime.scopeId,
        content: "Wave31 purge probe: unique token zx91 must not survive deletion.",
        sourceUri: "github://repo/README.md",
        sourceClass: "github",
      },
      runtime.signer,
    );
    const removed = await call(
      runtime.url,
      "DELETE",
      `/v1/sources/git/${connectionId}?purgeDocuments=true`,
    );
    expect(removed.status).toBe(200);
    expect(removed.json.deleted).toBe(true);
    expect(removed.json.purgedEvidenceCount).toBeGreaterThan(0);
    expect(runtime.engine.getEvidence(evidence.id)?.status).toBe("retracted");

    const gone = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`);
    expect(gone.status).toBe(404);
    const missingAbort = await call(runtime.url, "POST", "/v1/sources/git/gitc_missing/abort");
    expect(missingAbort.status).toBe(404);
  });

  test("a sync auth failure is 403 forge_auth_failed with a plain-language fix", async () => {
    const runtime = await startServer();
    const authServer = await startAuthDeniedServer();
    // Plain `http://` (self-hosted LAN forge) must authenticate the clone.
    const created = await call(runtime.url, "POST", "/v1/sources/git", {
      scopeId: runtime.scopeId,
      vendor: "github",
      repoUrl: `http://127.0.0.1:${authServer.port}/acme/private.git`,
      branch: "main",
      token: "bad-pat-xyz",
    });
    expect(created.status).toBe(201);
    expect(created.json.connection.hasToken).toBe(true);
    const connectionId = created.json.connection.id as string;

    const synced = await call(runtime.url, "POST", `/v1/sources/git/${connectionId}/sync`);
    expect(synced.status).toBe(403);
    expect(synced.status).not.toBe(401);
    expect(synced.json.error.code).toBe("forge_auth_failed");
    expect(String(synced.json.error.explained.title).length).toBeGreaterThan(0);
    expect(String(synced.json.error.explained.fix)).toContain("read");
    // The PAT never reaches the response or the stored row.
    expect(JSON.stringify(synced.json)).not.toContain("bad-pat-xyz");
    expect(runtime.engine.listEvidence(runtime.scopeId)).toHaveLength(0);
    const stored = await call(runtime.url, "GET", `/v1/sources/git/${connectionId}`);
    expect(stored.json.connection.lastStatus).toBe("error");
    expect(String(stored.json.connection.lastError)).not.toContain("bad-pat-xyz");
  });

  test("/v1/sources/github stays a fully working alias", async () => {
    const runtime = await startServer();
    const repoDir = seedLocalRepo();

    const created = await call(runtime.url, "POST", "/v1/sources/github", {
      scopeId: runtime.scopeId,
      name: "legacy github alias",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      allowLocalRepo: true,
    });
    expect(created.status).toBe(201);
    expect(created.json.connection.vendor).toBe("github");
    const connectionId = created.json.connection.id as string;

    const list = await call(
      runtime.url,
      "GET",
      `/v1/sources/github?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(list.json.connections).toHaveLength(1);

    const patched = await call(runtime.url, "PATCH", `/v1/sources/github/${connectionId}`, {
      name: "legacy renamed",
    });
    expect(patched.status).toBe(200);
    expect(patched.json.connection.name).toBe("legacy renamed");

    const synced = await call(runtime.url, "POST", `/v1/sources/github/${connectionId}/sync`);
    expect(synced.status).toBe(200);
    expect(synced.json.result.filesIngested).toBeGreaterThan(0);

    const removed = await call(runtime.url, "DELETE", `/v1/sources/github/${connectionId}`);
    expect(removed.status).toBe(200);
    expect(removed.json.deleted).toBe(true);
    const empty = await call(runtime.url, "GET", "/v1/sources/github");
    expect(empty.json.connections).toHaveLength(0);
  });

  test("a scoped read key sees only its own connections and cannot create", async () => {
    const runtime = await startServer();
    const scopeA = runtime.engine.createScope(
      { id: "scope:wave31-a", name: "Wave31 A", kind: "team" },
      runtime.signer,
    );
    const scopeB = runtime.engine.createScope(
      { id: "scope:wave31-b", name: "Wave31 B", kind: "team" },
      runtime.signer,
    );
    for (const scope of [scopeA, scopeB]) {
      const created = await call(runtime.url, "POST", "/v1/sources/git", {
        scopeId: scope.id,
        repoUrl: `https://github.com/acme/${scope.id.replace(/[^a-z0-9]/giu, "-")}.git`,
        branch: "main",
      });
      expect(created.status).toBe(201);
    }

    const keyStore = new ApiKeyStore(runtime.engine.db);
    const minted = keyStore.create({
      name: "wave31 scoped reader",
      role: "read",
      scopes: [scopeA.id],
    });

    const list = await call(runtime.url, "GET", "/v1/sources/git", undefined, {
      "x-api-key": minted.key,
    });
    expect(list.status).toBe(200);
    expect(list.json.connections).toHaveLength(1);
    expect(list.json.connections[0].scopeId).toBe(scopeA.id);

    const denied = await call(
      runtime.url,
      "POST",
      "/v1/sources/git",
      { scopeId: scopeA.id, repoUrl: "https://github.com/acme/other.git", branch: "main" },
      { "x-api-key": minted.key },
    );
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("insufficient_role");
  });
});

// ---------------------------------------------------------------------------
// Connector plugin endpoints
// ---------------------------------------------------------------------------

const MEMORY_DOC_TEXT = "Paperless invoice 42 from Acme GmbH, due 2026-01-31.";

/** A hermetic connector plugin: deterministic delta, injectable failure modes. */
function createMemoryPlugin(): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "memory-test",
    label: "Memory Test",
    description: "Hermetic connector plugin used by the daemon tests.",
    configSchema: [
      { key: "baseUrl", label: "Base URL", type: "url", required: true },
    ],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config["baseUrl"] !== "string" || (config["baseUrl"] as string).length === 0) {
        throw new Error("baseUrl is required");
      }
    },
    async verify(_config, secrets) {
      if (secrets["token"] === "bad") {
        return { ok: false, statusCode: 401, message: "Token rejected by upstream." };
      }
      return { ok: true, statusCode: 200, message: "Connected to the test system." };
    },
    async *fetchDelta(config) {
      const host = String(config["baseUrl"] ?? "memory.test").replace(/^https?:\/\//u, "");
      yield {
        kind: "upsert" as const,
        doc: {
          externalId: "42",
          sourceUri: `memory-test://${host}/documents/42`,
          title: "Invoice 42",
          content: `# Invoice 42\n\n${MEMORY_DOC_TEXT}`,
          contentHash: "hash-42",
          metadata: { correspondent: "Acme GmbH" },
        },
      };
    },
  };
}

/** A plugin whose delta blocks until the sync is aborted. */
function createBlockingPlugin(): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "blocking-test",
    label: "Blocking Test",
    description: "Hermetic connector plugin that waits for an abort.",
    configSchema: [{ key: "baseUrl", label: "Base URL", type: "url", required: true }],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config["baseUrl"] !== "string") throw new Error("baseUrl is required");
    },
    async verify() {
      return { ok: true, message: "ready" };
    },
    async *fetchDelta(_config, _secrets, _cursor, signal) {
      await new Promise<void>((resolvePromise) => {
        if (signal.aborted) {
          resolvePromise();
          return;
        }
        signal.addEventListener("abort", () => resolvePromise(), { once: true });
      });
    },
  };
}

function testRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.register(createMemoryPlugin());
  registry.register(createBlockingPlugin());
  return registry;
}

describe("wave31 /v1/connectors — plugin catalogue & sources", () => {
  test("the default registry ships Paperless-ngx (id, label, config schema)", async () => {
    const runtime = await startServer();
    const listed = await call(runtime.url, "GET", "/v1/connectors");
    expect(listed.status).toBe(200);
    const paperless = (listed.json.plugins as Json[]).find(
      (plugin) => plugin.id === "paperless-ngx",
    );
    expect(paperless).toBeDefined();
    expect(paperless?.label).toBe("Paperless-ngx");
    expect((paperless?.configSchema as Json[]).length).toBeGreaterThan(0);
  });

  test("verify: ok, upstream 401 becomes 403 connector_auth_failed, unknown plugin 400", async () => {
    const runtime = await startServer({ connectorRegistry: testRegistry() });

    const ok = await call(runtime.url, "POST", "/v1/connectors/memory-test/verify", {
      config: { baseUrl: "https://memory.example.org" },
      secrets: { token: "good" },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(String(ok.json.message)).toContain("Connected");

    const rejected = await call(runtime.url, "POST", "/v1/connectors/memory-test/verify", {
      config: { baseUrl: "https://memory.example.org" },
      secrets: { token: "bad" },
    });
    expect(rejected.status).toBe(403);
    expect(rejected.status).not.toBe(401);
    expect(rejected.json.error.code).toBe("connector_auth_failed");

    const invalid = await call(runtime.url, "POST", "/v1/connectors/memory-test/verify", {
      config: {},
    });
    expect(invalid.status).toBe(400);

    const unknown = await call(runtime.url, "POST", "/v1/connectors/nope/verify", {
      config: {},
    });
    expect(unknown.status).toBe(400);
    expect(String(unknown.json.error)).toContain("unknown connector plugin");
  });

  test("create, list, patch, sync, abort and purge a source", async () => {
    const runtime = await startServer({ connectorRegistry: testRegistry() });

    const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "memory-test",
      scopeId: runtime.scopeId,
      name: "Memory invoices",
      config: { baseUrl: "https://memory.example.org" },
      secrets: { token: "secret-token-value" },
      autoSyncMinutes: 0,
    });
    expect(created.status).toBe(201);
    expect(created.json.source.pluginId).toBe("memory-test");
    expect(created.json.source.hasSecrets).toBe(true);
    expect(created.json.source.secretKeys).toEqual(["token"]);
    expect(JSON.stringify(created.json)).not.toContain("secret-token-value");
    const sourceId = created.json.source.id as string;

    const list = await call(
      runtime.url,
      "GET",
      `/v1/sources/connectors?scope=${encodeURIComponent(runtime.scopeId)}&pluginId=memory-test`,
    );
    expect(list.json.sources).toHaveLength(1);
    const otherPlugin = await call(
      runtime.url,
      "GET",
      `/v1/sources/connectors?pluginId=paperless-ngx`,
    );
    expect(otherPlugin.json.sources).toHaveLength(0);

    const fetched = await call(runtime.url, "GET", `/v1/sources/connectors/${sourceId}`);
    expect(fetched.json.source.id).toBe(sourceId);

    const invalidPatch = await call(runtime.url, "PATCH", `/v1/sources/connectors/${sourceId}`, {
      config: {},
    });
    expect(invalidPatch.status).toBe(400);

    const patched = await call(runtime.url, "PATCH", `/v1/sources/connectors/${sourceId}`, {
      name: "Memory invoices renamed",
      config: { baseUrl: "https://memory.example.org" },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.source.name).toBe("Memory invoices renamed");

    const unknownPlugin = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "nope",
      scopeId: runtime.scopeId,
      name: "nope",
      config: {},
    });
    expect(unknownPlugin.status).toBe(400);

    const synced = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(synced.status).toBe(200);
    expect(synced.json.result.itemsUpserted).toBe(1);
    expect(synced.json.source.documentCount).toBe(1);
    expect(synced.json.source.lastStatus).toBe("ok");

    const evidence = runtime.engine
      .listEvidence(runtime.scopeId)
      .filter((record) => (record.metadata as Json)?.connectorId === sourceId);
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence[0]?.sourceClass).toBe("memory-test");

    const aborted = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.json.aborted).toBe(false);

    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: runtime.scopeId,
      query: "Paperless invoice Acme",
    });
    expect((recalled.json.items as Json[]).length).toBeGreaterThan(0);

    const removed = await call(
      runtime.url,
      "DELETE",
      `/v1/sources/connectors/${sourceId}?purgeDocuments=true`,
    );
    expect(removed.status).toBe(200);
    expect(removed.json.deleted).toBe(true);
    expect(removed.json.purgedEvidenceCount).toBeGreaterThan(0);

    const after = await call(runtime.url, "POST", "/v1/recall", {
      scope: runtime.scopeId,
      query: "Paperless invoice Acme",
    });
    expect((after.json.items as Json[]).length).toBe(0);
    const gone = await call(runtime.url, "GET", `/v1/sources/connectors/${sourceId}`);
    expect(gone.status).toBe(404);
  });

  test("a concurrent sync is a 409 and abort unlocks it immediately", async () => {
    const runtime = await startServer({ connectorRegistry: testRegistry() });
    const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "blocking-test",
      scopeId: runtime.scopeId,
      name: "Blocking source",
      config: { baseUrl: "https://blocking.example.org" },
    });
    const sourceId = created.json.source.id as string;

    const running = call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    await Bun.sleep(25);
    const conflict = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(conflict.status).toBe(409);

    const aborted = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.json.aborted).toBe(true);
    expect(aborted.json.source.lastStatus).toBe("error");

    const first = await running;
    expect(first.status).toBe(409);
    expect(runtime.engine.listEvidence(runtime.scopeId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Knowledge pages
// ---------------------------------------------------------------------------

describe("wave31 /v1/pages", () => {
  const EVIDENCE_TEXT =
    "Cortex stores evidence with Ed25519 provenance inside embedded SQLite.";
  const QUOTE = "with Ed25519 provenance";

  test("create, read, delta-edit and report surgical freshness", async () => {
    const runtime = await startServer();
    const evidence = await runtime.engine.recordEvidence(
      { scopeId: runtime.scopeId, content: EVIDENCE_TEXT, sourceUri: "doc://wave31/pages" },
      runtime.signer,
    );

    const created = await call(runtime.url, "POST", "/v1/pages", {
      scopeId: runtime.scopeId,
      slug: "cortex-architecture",
      title: "Cortex Architecture",
      sections: [
        {
          sectionKey: "storage",
          heading: "Storage",
          body: "Cortex stores signed evidence inside embedded SQLite.",
          derivedFromIds: [evidence.id],
          quotes: [{ evidenceId: evidence.id, quote: QUOTE }],
        },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.json.page.slug).toBe("cortex-architecture");
    expect(created.json.page.version).toBe(1);
    expect(String(created.json.markdown)).toContain("# Cortex Architecture");
    expect(String(created.json.markdown)).toContain("proof:");

    const list = await call(
      runtime.url,
      "GET",
      `/v1/pages?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(list.status).toBe(200);
    expect(list.json.scopeId).toBe(runtime.scopeId);
    expect((list.json.pages as Json[]).map((page) => page.slug)).toEqual([
      "cortex-architecture",
    ]);

    const read = await call(
      runtime.url,
      "GET",
      `/v1/pages/cortex-architecture?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(read.status).toBe(200);
    expect(read.json.page.sections[0].proofCount.distinctPrincipals).toBe(1);

    const patched = await call(runtime.url, "PATCH", "/v1/pages/cortex-architecture", {
      scopeId: runtime.scopeId,
      reason: "wave31 daemon test",
      ops: [
        { op: "rename_title", title: "Cortex Architecture (v2)" },
        {
          op: "upsert_section",
          sectionKey: "recall",
          heading: "Recall",
          body: "Recall is evidence-first and fenced.",
          derivedFromIds: [evidence.id],
          quotes: [{ evidenceId: evidence.id, quote: "Ed25519 provenance" }],
        },
      ],
    });
    expect(patched.status).toBe(200);
    expect(patched.json.page.title).toBe("Cortex Architecture (v2)");
    expect(patched.json.page.sections).toHaveLength(2);
    expect(String(patched.json.markdown)).toContain("## Recall");

    const fresh = await call(
      runtime.url,
      "GET",
      `/v1/pages/cortex-architecture/freshness?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(fresh.status).toBe(200);
    expect(fresh.json.freshness.fresh).toBe(true);

    runtime.engine.forget(
      { evidenceId: evidence.id, reason: "wave31 freshnes probe" },
      runtime.signer,
    );
    const stale = await call(
      runtime.url,
      "GET",
      `/v1/pages/cortex-architecture/freshness?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(stale.json.freshness.fresh).toBe(false);
    const staleKeys = (stale.json.freshness.staleSections as Json[]).map(
      (section) => section.sectionKey,
    );
    expect(staleKeys).toContain("storage");
    expect(staleKeys).toContain("recall");

    const invalidSlug = await call(runtime.url, "POST", "/v1/pages", {
      scopeId: runtime.scopeId,
      slug: "Bad Slug",
      title: "Bad",
      sections: [
        { sectionKey: "a", heading: "A", body: "A body.", derivedFromIds: [evidence.id] },
      ],
    });
    expect(invalidSlug.status).toBe(400);
    expect(invalidSlug.json.code).toBe("page.invalid_slug");

    const missing = await call(
      runtime.url,
      "GET",
      `/v1/pages/no-such-page?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(missing.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Skill compiler + scope ontology
// ---------------------------------------------------------------------------

describe("wave31 /v1/skills/compile", () => {
  test("compiles the graph into a traceable artifact and rejects a bad semver", async () => {
    const runtime = await startServer();
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: runtime.scopeId,
        content: "Cortex abstains when evidence is missing. Unsupported claims abstain honestly.",
        sourceUri: "doc://wave31/skill",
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

    const compiled = await call(
      runtime.url,
      "GET",
      "/v1/skills/compile?" +
        new URLSearchParams({
          scope: runtime.scopeId,
          name: "Wave31 Skill",
          description: "Compiled from signed evidence so every rule cites its provenance.",
          version: "2.1.0",
        }).toString(),
    );
    expect(compiled.status).toBe(200);
    const artifact = compiled.json.artifact as Json;
    expect(artifact.version).toBe("2.1.0");
    expect(artifact.counts.rules).toBe(1);
    expect(artifact.rules[0].beliefId).toBe(belief.id);
    expect(artifact.provenance.evidenceIds).toContain(evidence.id);
    expect(String(artifact.markdown)).toContain("## Provenance");

    const badVersion = await call(
      runtime.url,
      "GET",
      "/v1/skills/compile?" +
        new URLSearchParams({
          scope: runtime.scopeId,
          name: "Wave31 Skill",
          description: "Compiled from signed evidence so every rule cites its provenance.",
          version: "not-semver",
        }).toString(),
    );
    expect(badVersion.status).toBe(400);
    expect(badVersion.json.code).toBe("skill.invalid_version");

    const badCategory = await call(
      runtime.url,
      "GET",
      "/v1/skills/compile?" +
        new URLSearchParams({
          scope: runtime.scopeId,
          name: "Wave31 Skill",
          description: "Compiled from signed evidence so every rule cites its provenance.",
          category: "nonsense",
        }).toString(),
    );
    expect(badCategory.status).toBe(400);
    expect(badCategory.json.code).toBe("skill.invalid_category");
  });
});

describe("wave31 scope ontology", () => {
  const ontology = {
    schemaVersion: "cortex/ontology@1",
    entityTypes: {
      Person: { description: "A human being acting as an individual." },
      Project: { description: "A bounded piece of work." },
    },
    edgeTypes: { WORKS_FOR: { description: "A person works for an organisation." } },
    edgeTypeMap: [{ sourceType: "Person", targetType: "Project", allowedPredicates: ["WORKS_FOR"] }],
  };

  test("POST /v1/scopes accepts an ontology, GET reads it, PATCH replaces and removes it", async () => {
    const runtime = await startServer();
    const created = await call(runtime.url, "POST", "/v1/scopes", {
      id: "scope:wave31-ontology",
      name: "Wave31 Ontology",
      kind: "team",
      ontology,
    });
    expect(created.status).toBe(200);
    expect(created.json.scope.ontology.schemaVersion).toBe("cortex/ontology@1");
    expect(Object.keys(created.json.scope.ontology.entityTypes).sort()).toEqual([
      "Person",
      "Project",
    ]);

    const read = await call(runtime.url, "GET", "/v1/scopes/scope:wave31-ontology");
    expect(read.status).toBe(200);
    expect(read.json.scope.id).toBe("scope:wave31-ontology");
    expect(read.json.scope.ontology).toBeDefined();

    const patched = await call(runtime.url, "PATCH", "/v1/scopes/scope:wave31-ontology", {
      name: "Wave31 Ontology v2",
      requireHumanApproval: false,
      ontology: {
        schemaVersion: "cortex/ontology@1",
        entityTypes: { Person: { description: "A human being." } },
        edgeTypes: { WORKS_FOR: { description: "Employment." } },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.scope.name).toBe("Wave31 Ontology v2");
    expect(Object.keys(patched.json.scope.ontology.entityTypes)).toEqual(["Person"]);

    const removed = await call(runtime.url, "PATCH", "/v1/scopes/scope:wave31-ontology", {
      ontology: null,
    });
    expect(removed.status).toBe(200);
    expect(removed.json.scope.ontology).toBeUndefined();

    const invalid = await call(runtime.url, "PATCH", "/v1/scopes/scope:wave31-ontology", {
      ontology: { schemaVersion: "cortex/ontology@1", entityTypes: {}, edgeTypes: {} },
    });
    expect(invalid.status).toBe(400);

    const missing = await call(runtime.url, "GET", "/v1/scopes/scope:does-not-exist");
    expect(missing.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Code-as-Graph ingest
// ---------------------------------------------------------------------------

const TS_SOURCE = `export interface Wave31Widget {
  id: string;
}

export function wave31SymbolRecall(widget: Wave31Widget): string {
  return \`widget-\${widget.id}\`;
}

export class Wave31Service {
  run(widget: Wave31Widget): string {
    return wave31SymbolRecall(widget);
  }
}
`;

describe("wave31 POST /v1/ingest/batch — code as graph", () => {
  test("a .ts upload produces Code-as-Graph metadata and symbol recall", async () => {
    const runtime = await startServer();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: runtime.scopeId,
      files: [{ name: "wave31-widget.ts", text: TS_SOURCE }],
    });
    expect(accepted.status).toBe(202);
    const jobId = accepted.json.jobId as string;

    let job: Json = {};
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await call(runtime.url, "GET", `/v1/ingest/status?jobId=${jobId}`);
      job = status.json;
      if (job.status === "completed" || job.status === "failed") break;
      await Bun.sleep(10);
    }
    expect(job.status).toBe("completed");

    const evidence = runtime.engine
      .listEvidence(runtime.scopeId)
      .filter((record) => record.sourceUri === "upload://wave31-widget.ts");
    expect(evidence.length).toBeGreaterThan(0);
    const metadata = evidence[0]?.metadata as Json;
    expect(metadata.codeLanguage).toBe("typescript");
    expect(metadata.codeSymbolCount).toBeGreaterThanOrEqual(2);
    expect(metadata.codeSymbols.some((entry: string) => entry.includes("wave31SymbolRecall"))).toBe(
      true,
    );
    expect(String(evidence[0]?.content)).toContain("wave31SymbolRecall");

    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: runtime.scopeId,
      query: "wave31SymbolRecall",
    });
    expect((recalled.json.items as Json[]).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// CLI wiring: import-cogx / import-mem0 / compile-skill
// ---------------------------------------------------------------------------

function writeCogxArchive(dir: string): void {
  const document = {
    id: "doc-1",
    text: "Apollo 11 mission log: the moon landing happened in 1969.",
    created_at: 1_700_000_000_000,
  };
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ format: "cogx", version: "0.2", name: "wave31 cli" }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "documents.jsonl"),
    `${JSON.stringify({ ...document, checksum: cogxRecordChecksum(document) })}\n`,
  );
}

describe("wave31 CLI wiring", () => {
  test("import-cogx, import-mem0 and compile-skill run through runCli", async () => {
    const dataDir = tempDir("cortex-wave31-cli-");
    const init = await runCli(["init", "--dir", dataDir, "--json"]);
    expect(init.exitCode).toBe(0);

    const archiveDir = tempDir("cortex-wave31-cogx-");
    writeCogxArchive(archiveDir);
    const cogx = await runCli(["import-cogx", archiveDir, "--dir", dataDir, "--json"]);
    expect(cogx.exitCode).toBe(0);
    const cogxData = JSON.parse(cogx.stdout.trim()) as Json;
    expect(cogxData.command).toBe("import-cogx");
    expect(cogxData.evidenceImported).toBe(1);
    expect(cogxData.success).toBe(true);

    const mem0File = join(tempDir("cortex-wave31-mem0-"), "memory.json");
    writeFileSync(
      mem0File,
      `${JSON.stringify(
        {
          memories: [
            { id: "mem-1", memory: "Cortex compiles traceable skills from beliefs.", user_id: "u-1" },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const mem0 = await runCli(["import-mem0", mem0File, "--dir", dataDir, "--json"]);
    expect(mem0.exitCode).toBe(0);
    const mem0Data = JSON.parse(mem0.stdout.trim()) as Json;
    expect(mem0Data.command).toBe("import-mem0");
    expect(mem0Data.memoriesImported).toBe(1);
    expect(mem0Data.beliefsImported).toBe(1);

    const compiled = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 CLI Skill",
      "--skill-version",
      "2.1.0",
      "--include-contested",
      "--json",
    ]);
    expect(compiled.exitCode).toBe(0);
    const compiledData = JSON.parse(compiled.stdout.trim()) as Json;
    expect(compiledData.command).toBe("compile-skill");
    const artifact = compiledData.artifact as Json;
    expect(artifact.version).toBe("2.1.0");
    expect(artifact.counts.rules).toBeGreaterThan(0);

    // `--check` accepts the exact `--json` output envelope.
    const envelopePath = join(tempDir("cortex-wave31-envelope-"), "artifact.json");
    writeFileSync(envelopePath, compiled.stdout);
    const checked = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 CLI Skill",
      "--check",
      envelopePath,
      "--json",
    ]);
    expect(checked.exitCode).toBe(0);
    const checkedData = JSON.parse(checked.stdout.trim()) as Json;
    expect(checkedData.check.fresh).toBe(true);

    // `--version=<semver>` (the `=` form) still sets the skill version.
    const equalsForm = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 Equals Skill",
      "--version=1.4.2",
      "--json",
    ]);
    expect(equalsForm.exitCode).toBe(0);
    expect((JSON.parse(equalsForm.stdout.trim()) as Json).artifact.version).toBe("1.4.2");

    // A malformed provenance item is rejected with a UsageError.
    const malformedPath = join(tempDir("cortex-wave31-bad-"), "bad.json");
    writeFileSync(
      malformedPath,
      JSON.stringify({
        artifact: {
          ...artifact,
          provenance: { ...artifact.provenance, evidence: ["not-an-item"] },
        },
      }),
    );
    const malformed = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 CLI Skill",
      "--check",
      malformedPath,
      "--json",
    ]);
    expect(malformed.exitCode).toBe(2);
    expect((JSON.parse(malformed.stdout.trim()) as Json).error).toContain(
      "malformed provenance.evidence",
    );

    // `--out` and `--check` on one invocation is a usage error.
    const both = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 CLI Skill",
      "--out",
      join(dataDir, "SKILL.md"),
      "--check",
      envelopePath,
      "--json",
    ]);
    expect(both.exitCode).toBe(2);
    expect((JSON.parse(both.stdout.trim()) as Json).error).toContain("not both");

    // A fractional --max-beliefs is rejected instead of silently truncated.
    const fractional = await runCli([
      "compile-skill",
      "--dir",
      dataDir,
      "--name",
      "Wave31 CLI Skill",
      "--max-beliefs",
      "2.9",
      "--json",
    ]);
    expect(fractional.exitCode).toBe(2);
    expect((JSON.parse(fractional.stdout.trim()) as Json).error).toContain("integer");
  });
});

// ---------------------------------------------------------------------------
// RBAC + error mapping
// ---------------------------------------------------------------------------

describe("wave31 RBAC and HTTP status mapping", () => {
  test("new routes carry read / ingest / write / admin roles", () => {
    const cases: Array<[string, string, string]> = [
      ["GET", "/v1/sources/git", "read"],
      ["POST", "/v1/sources/git", "admin"],
      ["PATCH", "/v1/sources/git/gitc_1", "admin"],
      ["DELETE", "/v1/sources/git/gitc_1", "admin"],
      ["GET", "/v1/sources/git/gitc_1", "read"],
      ["POST", "/v1/sources/git/verify", "admin"],
      ["POST", "/v1/sources/git/browse", "admin"],
      ["POST", "/v1/sources/git/gitc_1/sync", "ingest"],
      ["POST", "/v1/sources/git/gitc_1/abort", "ingest"],
      // The legacy GitHub aliases keep their original roles.
      ["GET", "/v1/sources/github", "read"],
      ["POST", "/v1/sources/github", "admin"],
      ["POST", "/v1/sources/github/gitc_1/sync", "ingest"],
      ["PATCH", "/v1/sources/github/gitc_1", "admin"],
      ["GET", "/v1/connectors", "read"],
      ["POST", "/v1/connectors/paperless-ngx/verify", "admin"],
      ["GET", "/v1/sources/connectors", "read"],
      ["POST", "/v1/sources/connectors", "admin"],
      ["GET", "/v1/sources/connectors/conn_1", "read"],
      ["PATCH", "/v1/sources/connectors/conn_1", "admin"],
      ["POST", "/v1/sources/connectors/conn_1/sync", "ingest"],
      ["POST", "/v1/sources/connectors/conn_1/abort", "ingest"],
      ["DELETE", "/v1/sources/connectors/conn_1", "admin"],
      ["GET", "/v1/pages", "read"],
      ["POST", "/v1/pages", "write"],
      ["PATCH", "/v1/pages/cortex-architecture", "write"],
      ["GET", "/v1/pages/cortex-architecture/freshness", "read"],
      ["GET", "/v1/skills/compile", "read"],
      ["GET", "/v1/scopes/scope:private", "read"],
      ["PATCH", "/v1/scopes/scope:private", "write"],
    ];
    for (const [method, path, role] of cases) {
      expect([method, path, requiredRoleForHttp(method, path)]).toEqual([method, path, role]);
    }
  });

  test("forge/connector/skill codes map onto the right HTTP status", () => {
    expect(httpStatusForCode("forge_auth_failed")).toBe(403);
    expect(httpStatusForCode("conflict")).toBe(409);
    expect(httpStatusForCode("git_sync_conflict")).toBe(409);
    expect(httpStatusForCode("git_sync_failed")).toBe(502);
    expect(httpStatusForCode("connector_sync_failed")).toBe(502);
    expect(httpStatusForCode("page.cyclic_or_nested_page")).toBe(400);
    expect(httpStatusForCode("page.invalid_slug")).toBe(400);
    expect(httpStatusForCode("page.not_found")).toBe(404);
    expect(httpStatusForCode("skill.invalid_version")).toBe(400);
    expect(httpStatusForCode("skill.scope_not_found")).toBe(404);
    expect(new UsageError("x").code).toBe("invalid_request");
  });

  test("a scoped reader sees the documented role split on connector sources", async () => {
    const runtime = await startServer({ connectorRegistry: testRegistry() });
    const keyStore = new ApiKeyStore(runtime.engine.db);
    const ingestKey = keyStore.create({
      name: "wave31 ingest",
      role: "ingest",
      scopes: ["*"],
    });
    const created = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "memory-test",
      scopeId: runtime.scopeId,
      name: "Scoped source",
      config: { baseUrl: "https://memory.example.org" },
    });
    const sourceId = created.json.source.id as string;

    // `ingest` may sync…
    const synced = await call(
      runtime.url,
      "POST",
      `/v1/sources/connectors/${sourceId}/sync`,
      undefined,
      { "x-api-key": ingestKey.key },
    );
    expect(synced.status).toBe(200);
    // …but may not delete the source (admin).
    const denied = await call(
      runtime.url,
      "DELETE",
      `/v1/sources/connectors/${sourceId}`,
      undefined,
      { "x-api-key": ingestKey.key },
    );
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("insufficient_role");
  });
});
