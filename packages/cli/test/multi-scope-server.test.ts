/**
 * Wave 2A — Daemon HTTP server, scoped auth & built-in `/mcp` multi-scope reads.
 *
 * Real `createCortexHttpServer` over an in-memory engine with three scopes
 * (`scope:repo-a`, `scope:repo-b`, `scope:repo-c`). Every surface pins the
 * `cortex/multi-scope@1` R1–R5 contract:
 *
 *  - omitting scope (or `"*"`) searches every *authorized* scope;
 *  - a concrete single scope stays strictly isolated;
 *  - an explicit subset touches exactly its scopes;
 *  - a scoped API key is clipped to its allowlist and fails closed (`403
 *    scope_forbidden`) on an explicit unauthorized scope — before existence;
 *  - scope-discovery routes filter to the key's allowlist;
 *  - writes reject `"*"` and plural scope lists with `400 invalid_request`;
 *  - the multi-scope graph core never invents a cross-scope edge.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-ms-w2a-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:ms-w2a-server", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url, signer };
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

interface McpResult {
  status: number;
  isError: boolean;
  body: Json;
  raw: Json;
}

async function mcpCall(
  url: string,
  name: string,
  args: Json = {},
  headers: Record<string, string> = {},
): Promise<McpResult> {
  const response = await call(
    url,
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    headers,
  );
  const result = (response.json["result"] ?? {}) as Json;
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const text = typeof content[0]?.["text"] === "string" ? content[0]["text"] : "{}";
  return { status: response.status, isError: result["isError"] === true, body: JSON.parse(text) as Json, raw: result };
}

const REPO_A = "scope:repo-a";
const REPO_B = "scope:repo-b";
const REPO_C = "scope:repo-c";

interface Seeded extends Runtime {
  a: string;
  b: string;
  c: string;
}

/** Three scopes, each with one document that answers a shared query. */
async function seedThreeScopes(options: CortexHttpOptions = {}): Promise<Seeded> {
  const runtime = await startServer(options);
  const { engine, signer } = runtime;
  const a = engine.createScope({ id: REPO_A, name: REPO_A, kind: "team" }, signer).id;
  const b = engine.createScope({ id: REPO_B, name: REPO_B, kind: "team" }, signer).id;
  const c = engine.createScope({ id: REPO_C, name: REPO_C, kind: "team" }, signer).id;
  for (const [scopeId, sourceUri] of [
    [a, "repo://repo-a/doc.md"],
    [b, "repo://repo-b/doc.md"],
    [c, "repo://repo-c/doc.md"],
  ] as const) {
    await engine.recordEvidence(
      {
        scopeId,
        content: `Orchid protocol budget approval document for ${scopeId}.`,
        sourceUri,
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
  }
  return { ...runtime, a, b, c };
}

/** FTS-only recall keeps the fixture hermetic and lexically deterministic. */
const FTS_ONLY = { embedderId: "test:fts-only" } as const;

function keyFor(
  engine: CortexEngine,
  name: string,
  scopes: string[],
  role: "read" | "write" | "ingest" | "admin" = "read",
): Record<string, string> {
  const created = new ApiKeyStore(engine.db).create({ name, role, scopes });
  return { "x-api-key": created.key };
}

function itemScopes(body: Json): string[] {
  return (body["items"] as Json[]).map((item) => String(item["scopeId"]));
}

// ---------------------------------------------------------------------------
// R3 — default / wildcard reads search every authorized scope
// ---------------------------------------------------------------------------

describe("multi-scope default recall", () => {
  test("POST /v1/recall with an omitted scope searches every scope", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/recall", {
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    expect(response.json["status"]).toBe("ok");
    expect(response.json["scope"]).toBe("*");
    const scopes = new Set(itemScopes(response.json));
    expect(scopes.has(seed.a)).toBe(true);
    expect(scopes.has(seed.b)).toBe(true);
    expect(scopes.has(seed.c)).toBe(true);
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b, seed.c]));
    expect(response.json["scopeFacets"].length).toBeGreaterThanOrEqual(3);
  });

  test("POST /v1/recall with scope '*' searches every scope", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/recall", {
      scope: "*",
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    const scopes = new Set(itemScopes(response.json));
    expect(scopes.has(seed.a)).toBe(true);
    expect(scopes.has(seed.b)).toBe(true);
    expect(scopes.has(seed.c)).toBe(true);
  });

  test("daemon /mcp cortex_recall omitted scope searches every scope", async () => {
    const seed = await seedThreeScopes();
    const result = await mcpCall(seed.url, "cortex_recall", {
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(result.isError).toBe(false);
    expect(result.body["scope"]).toBe("*");
    const scopes = new Set(itemScopes(result.body));
    expect(scopes.has(seed.a)).toBe(true);
    expect(scopes.has(seed.b)).toBe(true);
    expect(scopes.has(seed.c)).toBe(true);
  });

  test("GET /v1/documents with no scope lists documents across every scope", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "GET", "/v1/documents");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    const scopes = new Set(
      (response.json["documents"] as Json[]).map((doc) => String(doc["scopeId"])),
    );
    expect(scopes.has(seed.a)).toBe(true);
    expect(scopes.has(seed.b)).toBe(true);
    expect(scopes.has(seed.c)).toBe(true);
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b, seed.c]));
  });

  test("GET /v1/graph/entity with no scope merges matches across scopes", async () => {
    const seed = await seedThreeScopes();
    // Graph core uses entities; none are seeded here, so the merge may be empty
    // but the envelope must still advertise the queried scopes.
    const response = await call(seed.url, "GET", "/v1/graph/entity?query=authservice");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b, seed.c]));
  });

  test("GET /v1/graph/communities/search with no scope merges across scopes", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "GET", "/v1/graph/communities/search?query=orchid");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b, seed.c]));
    expect(response.json["totalCommunities"]).toBe(0);
  });

  test("GET /v1/graph?mode=stats aggregates counters across every scope", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "GET", "/v1/graph?mode=stats");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b, seed.c]));
    // Three evidence rows aggregated across the queried scopes.
    expect(response.json["stats"]["evidence"]).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// R2 — explicit single scope & explicit subset
// ---------------------------------------------------------------------------

describe("multi-scope explicit selection", () => {
  test("a concrete singular scope returns strictly that scope (zero leakage)", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/recall", {
      scope: seed.a,
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe(seed.a);
    expect(response.json["items"].length).toBeGreaterThan(0);
    expect(itemScopes(response.json).every((scopeId) => scopeId === seed.a)).toBe(true);
    expect(itemScopes(response.json)).not.toContain(seed.b);
    expect(itemScopes(response.json)).not.toContain(seed.c);
  });

  test("an explicit subset returns A+B only, zero from C", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/recall", {
      scopes: [seed.a, seed.b],
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe("*");
    const scopes = itemScopes(response.json);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((scopeId) => scopeId === seed.a || scopeId === seed.b)).toBe(true);
    expect(scopes).not.toContain(seed.c);
    expect(response.json["scopesQueried"]).toEqual([seed.a, seed.b]);
  });

  test("GET /v1/documents with a singular scope stays strictly single-scope", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "GET", `/v1/documents?scope=${encodeURIComponent(seed.a)}`);
    expect(response.status).toBe(200);
    const scopes = new Set(
      (response.json["documents"] as Json[]).map((doc) => String(doc["scopeId"] ?? seed.a)),
    );
    // The single-scope reader does not stamp `scopeId`; every row is A by construction.
    expect((response.json["documents"] as Json[]).length).toBeGreaterThan(0);
    expect(scopes.has(seed.b)).toBe(false);
    expect(scopes.has(seed.c)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// R2 / R3 — scoped API-key clipping and fail-closed widening
// ---------------------------------------------------------------------------

describe("scoped key multi-scope reads", () => {
  test("key [A,B] omitting scope returns only A+B", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "read A+B", [seed.a, seed.b]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { query: "orchid protocol budget approval", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe("*");
    const scopes = itemScopes(response.json);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((scopeId) => scopeId === seed.a || scopeId === seed.b)).toBe(true);
    expect(scopes).not.toContain(seed.c);
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([seed.a, seed.b]));
    expect(response.json["scopesQueried"]).not.toContain(seed.c);
  });

  test("key [A,B] passing scope '*' still returns only A+B", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "read A+B wildcard", [seed.a, seed.b]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { scope: "*", query: "orchid protocol budget approval", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(response.status).toBe(200);
    const scopes = itemScopes(response.json);
    expect(scopes.every((scopeId) => scopeId === seed.a || scopeId === seed.b)).toBe(true);
    expect(scopes).not.toContain(seed.c);
  });

  test("key [A] requesting scopeIds [A,B] fails closed with 403 before returning data", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "read A only", [seed.a]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { scopes: [seed.a, seed.b], query: "orchid", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
    expect(response.json["items"]).toBeUndefined();
  });

  test("key [A] requesting a concrete forbidden scope B fails closed with 403", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "read A only 2", [seed.a]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { scope: seed.b, query: "orchid", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
  });

  test("key [A] requesting an unauthorized *non-existent* scope fails 403, never 404", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "read A only 3", [seed.a]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { scopes: [seed.a, "scope:never-existed"], query: "orchid", k: 10, ...FTS_ONLY },
      headers,
    );
    // Authorization runs before existence: the forbidden scope never leaks a 404.
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
  });

  test("key [A] SEEs only its own scope on GET /v1/scopes and /v1/scopes/stats", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "discovery A only", [seed.a]);
    const list = await call(seed.url, "GET", "/v1/scopes", undefined, headers);
    expect(list.status).toBe(200);
    const ids = (list.json["scopes"] as Json[]).map((scope) => String(scope["id"]));
    expect(ids).toContain(seed.a);
    expect(ids).not.toContain(seed.b);
    expect(ids).not.toContain(seed.c);

    const stats = await call(seed.url, "GET", "/v1/scopes/stats", undefined, headers);
    expect(stats.status).toBe(200);
    const statIds = (stats.json["scopes"] as Json[]).map((scope) => String(scope["id"]));
    expect(statIds).toContain(seed.a);
    expect(statIds).not.toContain(seed.b);
    expect(statIds).not.toContain(seed.c);

    // A forbidden `:id` is 403 before its existence is checked.
    const foreign = await call(seed.url, "GET", `/v1/scopes/${encodeURIComponent(seed.b)}`, undefined, headers);
    expect(foreign.status).toBe(403);
    expect(foreign.json["code"]).toBe("scope_forbidden");
  });

  test("key whose allowlisted scope does not exist gets an honest empty recall", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "ghost scope", ["scope:ghost"]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/recall",
      { query: "orchid protocol budget approval", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(response.status).toBe(200);
    expect(response.json["status"]).toBe("nothing_known");
    expect(response.json["abstentionReason"]).toBe("scope_empty");
    expect(response.json["items"]).toEqual([]);
    expect(response.json["scopesQueried"]).toEqual([]);
    expect(response.json["scopeFacets"]).toEqual([]);
  });

  test("daemon /mcp recall for key [A] omitting scope clips to A and forbids B", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "mcp A only", [seed.a]);
    const allowed = await mcpCall(
      seed.url,
      "cortex_recall",
      { query: "orchid protocol budget approval", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(allowed.isError).toBe(false);
    expect(itemScopes(allowed.body).every((scopeId) => scopeId === seed.a)).toBe(true);
    expect(allowed.body["scopesQueried"]).toEqual([seed.a]);

    const forbidden = await mcpCall(
      seed.url,
      "cortex_recall",
      { scope: seed.b, query: "orchid", k: 10, ...FTS_ONLY },
      headers,
    );
    expect(forbidden.isError).toBe(true);
    expect(forbidden.body["code"]).toBe("scope_forbidden");
  });
});

// ---------------------------------------------------------------------------
// R5 — writes stay strictly single-scope
// ---------------------------------------------------------------------------

describe("write wildcard / plural rejection", () => {
  test("POST /v1/record rejects scope '*' and plural scopes with 400", async () => {
    const seed = await seedThreeScopes();
    const wildcard = await call(seed.url, "POST", "/v1/record", {
      scope: "*",
      content: "wildcard write",
    });
    expect(wildcard.status).toBe(400);
    expect(wildcard.json["code"]).toBe("invalid_request");

    const plural = await call(seed.url, "POST", "/v1/record", {
      scopes: [seed.a, seed.b],
      content: "plural write",
    });
    expect(plural.status).toBe(400);
    expect(plural.json["code"]).toBe("invalid_request");
  });

  test("POST /v1/assert, /v1/forget, DELETE /v1/documents and /v1/enrich reject wildcards", async () => {
    const seed = await seedThreeScopes();
    const assertRes = await call(seed.url, "POST", "/v1/assert", {
      scope: "*",
      claim_key: "k1",
      content: "c",
      derived_from: [],
    });
    expect(assertRes.status).toBe(400);
    expect(assertRes.json["code"]).toBe("invalid_request");

    const forgetRes = await call(seed.url, "POST", "/v1/forget", {
      scopes: [seed.a],
      value: "x",
      reason: "r",
    });
    expect(forgetRes.status).toBe(400);
    expect(forgetRes.json["code"]).toBe("invalid_request");

    const deleteRes = await call(seed.url, "DELETE", "/v1/documents", {
      scope: "*",
      sourceUri: "repo://repo-a/doc.md",
    });
    expect(deleteRes.status).toBe(400);
    expect(deleteRes.json["code"]).toBe("invalid_request");

    const enrichRes = await call(seed.url, "POST", "/v1/enrich", { scopes: [seed.a] });
    expect(enrichRes.status).toBe(400);
    expect(enrichRes.json["code"]).toBe("invalid_request");
  });

  test("daemon /mcp write tools reject plural scopes with 400", async () => {
    const seed = await seedThreeScopes();
    const result = await mcpCall(seed.url, "cortex_record", {
      scopes: [seed.a],
      content: "plural mcp write",
    });
    expect(result.isError).toBe(true);
    expect(result.body["code"]).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// R1 — malformed read inputs
// ---------------------------------------------------------------------------

describe("R1 malformed scope input", () => {
  test("empty scopeIds, singular+plural, and a mixed wildcard array are 400", async () => {
    const seed = await seedThreeScopes();
    const empty = await call(seed.url, "POST", "/v1/recall", {
      scopeIds: [],
      query: "orchid",
      ...FTS_ONLY,
    });
    expect(empty.status).toBe(400);
    expect(empty.json["code"]).toBe("invalid_request");

    const mixed = await call(seed.url, "POST", "/v1/recall", {
      scope: seed.a,
      scopeIds: [seed.a],
      query: "orchid",
      ...FTS_ONLY,
    });
    expect(mixed.status).toBe(400);
    expect(mixed.json["code"]).toBe("invalid_request");

    const wildcardMix = await call(seed.url, "POST", "/v1/recall", {
      scopeIds: [seed.a, "*"],
      query: "orchid",
      ...FTS_ONLY,
    });
    expect(wildcardMix.status).toBe(400);
    expect(wildcardMix.json["code"]).toBe("invalid_request");
  });

  test("a comma-separated scopes query string is accepted on GET /v1/documents", async () => {
    const seed = await seedThreeScopes();
    const response = await call(
      seed.url,
      "GET",
      `/v1/documents?scopes=${encodeURIComponent(`${seed.a},${seed.b}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([seed.a, seed.b]);
  });
});

// ---------------------------------------------------------------------------
// §4 — multi-scope graph core: no synthetic cross-scope edges
// ---------------------------------------------------------------------------

describe("multi-scope graph core", () => {
  test("stamps scopeId on every node/edge and never links nodes across scopes", async () => {
    const seed = await seedThreeScopes();
    const { engine, signer } = seed;
    const now = engine.now();
    const norm = (value: string) =>
      value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, " ")
        .trim();

    const addEntity = (scopeId: string, id: string, name: string) =>
      engine.writeGateway.upsertEntity({
        id,
        scopeId,
        name,
        normalizedName: norm(name),
        kind: "manual",
        createdAt: now,
        createdBy: signer.principalId,
      });
    const addRelation = (
      scopeId: string,
      id: string,
      fromEntityId: string,
      toEntityId: string,
    ) =>
      engine.writeGateway.insertRelation({
        id,
        scopeId,
        fromEntityId,
        toEntityId,
        predicate: "relates_to",
        weight: 1,
        createdAt: now,
      });

    // The same entity name lives independently in A and B (and C is excluded).
    addEntity(seed.a, "ent:a:auth", "AuthService");
    addEntity(seed.a, "ent:a:db", "Postgres");
    addEntity(seed.b, "ent:b:auth", "AuthService");
    addEntity(seed.b, "ent:b:redis", "Redis");
    addEntity(seed.c, "ent:c:auth", "AuthService");
    addRelation(seed.a, "rel:a:auth-db", "ent:a:auth", "ent:a:db");
    addRelation(seed.b, "rel:b:auth-redis", "ent:b:auth", "ent:b:redis");
    addRelation(seed.c, "rel:c:auth-other", "ent:c:auth", "ent:c:auth");

    const response = await call(
      seed.url,
      "GET",
      `/v1/graph/core?scopes=${encodeURIComponent(`${seed.a},${seed.b}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual([seed.a, seed.b]);

    const nodes = response.json["nodes"] as Json[];
    const edges = response.json["edges"] as Json[];
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect([seed.a, seed.b]).toContain(node["scopeId"]);
    }
    for (const edge of edges) {
      expect([seed.a, seed.b]).toContain(edge["scopeId"]);
    }

    const nodeScope = new Map<string, string>();
    for (const node of nodes) nodeScope.set(String(node["id"]), String(node["scopeId"]));
    for (const edge of edges) {
      const sourceScope = nodeScope.get(String(edge["source"]));
      const targetScope = nodeScope.get(String(edge["target"]));
      expect(sourceScope).toBe(edge["scopeId"]);
      expect(targetScope).toBe(edge["scopeId"]);
      // No synthetic cross-scope edge.
      expect(sourceScope).toBe(targetScope);
    }
    // repo-c was never requested: no node/edge leaks from it.
    expect(nodes.some((node) => String(node["scopeId"]) === seed.c)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// F1 — non-string singular scope never falls back to the daemon default
// ---------------------------------------------------------------------------

describe("F1 non-string singular scope", () => {
  test("restricted key POST /v1/record with an array scope is 400 and writes nothing", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "f1 record key", [seed.a]);
    const response = await call(
      seed.url,
      "POST",
      "/v1/record",
      { scope: [seed.a], content: "f1-bypass" },
      headers,
    );
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");

    const leaked = seed.engine.db
      .prepare("SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND content = ?")
      .get<{ n: number }>(DEFAULT_PRIVATE_SCOPE_ID, "f1-bypass");
    expect(leaked?.n ?? 0).toBe(0);
  });

  test("a numeric singular scope is rejected on a write", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/record", {
      scope: 123,
      content: "f1-number",
    });
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// F2 — rebuilt multi-scope fencedContext keeps scope= on every line
// ---------------------------------------------------------------------------

describe("F2 rebuilt fence keeps scope", () => {
  test("includeEvidence:false keeps scope= on a rebuilt belief line", async () => {
    const seed = await seedThreeScopes();
    const evidence = await seed.engine.recordEvidence(
      {
        scopeId: seed.a,
        content: "Orchid protocol budget approval belief source document.",
        sourceUri: "repo://repo-a/belief.md",
        sourceClass: "test",
        assertedBy: seed.signer.principalId,
      },
      seed.signer,
    );
    const belief = await seed.engine.assertBelief(
      {
        scopeId: seed.a,
        kind: "fact",
        claimKey: "f2-belief",
        content: "Orchid protocol budget approval belief for repo-a.",
        derivedFrom: [evidence.id],
      },
      seed.signer,
    );

    const response = await call(seed.url, "POST", "/v1/recall", {
      query: "orchid protocol budget approval",
      k: 10,
      includeEvidence: false,
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    const fenced = String(response.json["fencedContext"]);
    expect(fenced).toContain(`[belief ${belief.id} scope=${seed.a}`);
    expect(fenced).not.toContain(`[belief ${belief.id} standing=`);
  });

  test("a sourcePrefix-narrowed rebuild keeps scope= on evidence lines", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "POST", "/v1/recall", {
      query: "orchid protocol budget approval",
      k: 10,
      sourcePrefix: "repo://repo-a",
      ...FTS_ONLY,
    });
    expect(response.status).toBe(200);
    const fenced = String(response.json["fencedContext"]);
    expect(fenced).toContain(`scope=${seed.a}`);
    expect(fenced).not.toContain(`scope=${seed.b}`);
  });
});

// ---------------------------------------------------------------------------
// F3 — centralized R5 guard for every non-multi-scope /mcp tool
// ---------------------------------------------------------------------------

describe("F3 /mcp single-scope tool rejection", () => {
  test("plural scopes and wildcard scope are invalid_request on non-multi tools", async () => {
    const seed = await seedThreeScopes();
    const cases: Array<{ name: string; args: Json }> = [
      { name: "cortex_pages", args: { action: "create", scopes: [seed.a, seed.b], title: "x" } },
      { name: "cortex_sources", args: { action: "git_connect", scopes: [seed.a, seed.b] } },
      { name: "cortex_watch", args: { scopes: [seed.a, seed.b] } },
      { name: "cortex_scope_ontology", args: { action: "get", scope: "*" } },
    ];
    for (const entry of cases) {
      const result = await mcpCall(seed.url, entry.name, entry.args);
      expect(result.isError).toBe(true);
      expect(result.body["code"]).toBe("invalid_request");
    }
  });
});

// ---------------------------------------------------------------------------
// F4 — a blank ?scopes= on GET /v1/graph is rejected, never widened
// ---------------------------------------------------------------------------

describe("F4 blank plural query", () => {
  test("GET /v1/graph?mode=stats&scopes= is 400", async () => {
    const seed = await seedThreeScopes();
    const response = await call(seed.url, "GET", "/v1/graph?mode=stats&scopes=");
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// F5 — a comma query mixing a wildcard and a concrete scope is 400
// ---------------------------------------------------------------------------

describe("F5 mixed wildcard comma list", () => {
  test("GET /v1/documents?scopes=scope:repo-a,* is 400", async () => {
    const seed = await seedThreeScopes();
    const response = await call(
      seed.url,
      "GET",
      `/v1/documents?scopes=${encodeURIComponent(`${seed.a},*`)}`,
    );
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// F6 — POST /v1/recall forwards a query-string scope selector
// ---------------------------------------------------------------------------

describe("F6 recall query-string scope", () => {
  test("?scopes=scope:repo-a narrows the recall to repo-a", async () => {
    const seed = await seedThreeScopes();
    const response = await call(
      seed.url,
      "POST",
      `/v1/recall?scopes=${encodeURIComponent(seed.a)}`,
      { query: "orchid protocol budget approval", k: 10, ...FTS_ONLY },
    );
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe(seed.a);
    expect(response.json["scopesQueried"]).toEqual([seed.a]);
    expect(itemScopes(response.json).every((scopeId) => scopeId === seed.a)).toBe(true);
  });

  test("a query selector combined with a body selector is 400", async () => {
    const seed = await seedThreeScopes();
    const response = await call(
      seed.url,
      "POST",
      `/v1/recall?scopes=${encodeURIComponent(seed.a)}`,
      { scope: seed.b, query: "orchid", ...FTS_ONLY },
    );
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// F8 — unparameterized graph read never leaks the daemon default scope
// ---------------------------------------------------------------------------

describe("F8 unparameterized graph scope auth", () => {
  test("restricted key [repo-a] GET /v1/graph without scope is 403", async () => {
    const seed = await seedThreeScopes();
    const headers = keyFor(seed.engine, "f8 graph key", [seed.a]);
    const response = await call(seed.url, "GET", "/v1/graph", undefined, headers);
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
    expect(response.json["entities"]).toBeUndefined();
  });
});
