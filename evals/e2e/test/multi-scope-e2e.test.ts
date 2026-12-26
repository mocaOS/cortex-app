/**
 * Slice W3 — full-product multi-scope E2E (`cortex/multi-scope@1` §6 `e2e_surfaces`).
 *
 * One hermetic, zero-network store with three repo scopes
 * (`scope:repo-auth`, `scope:repo-billing`, `scope:repo-secret`) is reached
 * through *every* integrated surface, each of which must enforce rules R1–R5
 * identically:
 *
 *   1. REST (`/v1/recall`, `/v1/documents`, `/v1/graph/*`, `/v1/graph`,
 *      `/v1/scopes`, `/v1/scopes/stats`);
 *   2. the daemon's built-in `/mcp` endpoint;
 *   3. the standalone 8-tool MCP server (`createMcpHttpHandler`);
 *   4. the TypeScript SDK (`CortexHttpClient`);
 *   5. the CLI (`runCli`);
 *   6. the Inspector `/ui` surface.
 *
 * The "AuthService" entity deliberately exists in every scope (and a real
 * relation links it inside each scope), so the merged graph proves there is no
 * synthetic cross-scope edge. The restricted key is scoped to
 * `["scope:repo-auth", "scope:repo-billing"]`; `scope:repo-secret` must never
 * leak through a default, wildcard or discovery read, and an explicit request
 * for it must fail closed with `403 scope_forbidden` *before* existence is
 * checked.
 *
 * The runner creates `/tmp/opencode/cortex-ms-w3-e2e-<uuid>` and removes it in
 * an `afterAll` hook, so the suite leaves nothing behind and reruns are
 * byte-for-byte repeatable.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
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
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "@mocaos/cortex";
import { CortexHttpClient } from "@mocaos/cortex-client";
import {
  PRIMARY_PROTOCOL_VERSION,
  TOOL_NAMES,
  createMcpHttpHandler,
} from "@mocaos/cortex-mcp";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const RUN_ROOT = "/tmp/opencode";
const RUN_DIR = join(RUN_ROOT, `cortex-ms-w3-e2e-${randomUUID()}`);
const DATA_DIR = join(RUN_DIR, "daemon-data");
const DB_PATH = join(RUN_DIR, "multi-scope.sqlite");
const ADMIN_KEY = "cortex_ms_w3_e2e_admin_key";

const SCOPE_AUTH = "scope:repo-auth";
const SCOPE_BILLING = "scope:repo-billing";
const SCOPE_SECRET = "scope:repo-secret";
const SCOPES = [SCOPE_AUTH, SCOPE_BILLING, SCOPE_SECRET] as const;
const QUERY = "orchid protocol budget approval";

let engine: CortexEngine;
let server: CortexHttpServer;
let baseUrl: string;
let signer: PrincipalKeypair;
let restrictedAB: string;
let restrictedA: string;

function createScopedKey(name: string, scopes: string[]): string {
  return new ApiKeyStore(engine.db).create({ name, role: "read", scopes }).key;
}

async function seedGraph(scopeId: string, otherEntity: string, nodePrefix: string) {
  const now = engine.now();
  const norm = (value: string) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, " ")
      .trim();
  engine.writeGateway.upsertEntity({
    id: `ent:${nodePrefix}:auth`,
    scopeId,
    name: "AuthService",
    normalizedName: norm("AuthService"),
    kind: "manual",
    createdAt: now,
    createdBy: signer.principalId,
  });
  engine.writeGateway.upsertEntity({
    id: `ent:${nodePrefix}:other`,
    scopeId,
    name: otherEntity,
    normalizedName: norm(otherEntity),
    kind: "manual",
    createdAt: now,
    createdBy: signer.principalId,
  });
  engine.writeGateway.insertRelation({
    id: `rel:${nodePrefix}:auth-other`,
    scopeId,
    fromEntityId: `ent:${nodePrefix}:auth`,
    toEntityId: `ent:${nodePrefix}:other`,
    predicate: "relates_to",
    weight: 1,
    createdAt: now,
  });
}

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  engine = new CortexEngine({ dbPath: DB_PATH });
  signer = generateKeypair("human:ms-w3-e2e", "human");
  engine.registerPrincipal(signer);

  for (const scopeId of SCOPES) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, signer);
  }

  const corpus: Array<[string, string, string, string]> = [
    [SCOPE_AUTH, "Auth token rotation policy", "repo://repo-auth/auth.md", "repo-auth"],
    [SCOPE_BILLING, "Billing invoice archive", "repo://repo-billing/billing.md", "repo-billing"],
    [SCOPE_SECRET, "Sealed vault runbook", "repo://repo-secret/secret.md", "repo-secret"],
  ];
  for (const [scopeId, subject, sourceUri, prefix] of corpus) {
    await engine.recordEvidence(
      {
        scopeId,
        content: `${subject}: the ${QUERY} document is owned by ${scopeId}.`,
        sourceUri,
        sourceClass: "e2e_test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    await seedGraph(
      scopeId,
      prefix === "repo-auth" ? "Postgres" : prefix === "repo-billing" ? "Redis" : "SecretVault",
      prefix,
    );
  }

  restrictedAB = createScopedKey("restricted A+B", [SCOPE_AUTH, SCOPE_BILLING]);
  restrictedA = createScopedKey("restricted A", [SCOPE_AUTH]);

  server = createCortexHttpServer(engine, signer, {
    apiKey: ADMIN_KEY,
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: DATA_DIR,
    port: 0,
    host: "127.0.0.1",
  });
  const info = await server.listen(0, "127.0.0.1");
  baseUrl = info.url;
}, 60_000);

afterAll(async () => {
  try {
    server?.server.closeAllConnections?.();
    await server?.close();
  } catch {
    /* already closed */
  }
  try {
    engine?.close();
  } catch {
    /* already closed */
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ApiResult {
  status: number;
  headers: Headers;
  text: string;
  json: Json;
}

async function api(
  method: string,
  path: string,
  body?: unknown,
  apiKey: string = ADMIN_KEY,
): Promise<ApiResult> {
  const headers: Record<string, string> = { "x-api-key": apiKey };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  let json: Json = {};
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

function itemScopes(body: Json): string[] {
  return (body.items as Json[]).map((item) => String(item.scopeId));
}

function facetScopes(body: Json): string[] {
  return (body.scopeFacets as Json[]).map((facet) => String(facet.scopeId));
}

function expectNoCrossScopeEdges(nodes: Json[], edges: Json[]): void {
  const nodeScope = new Map<string, string>();
  for (const node of nodes) nodeScope.set(String(node.id), String(node.scopeId));
  for (const edge of edges) {
    const sourceScope = nodeScope.get(String(edge.source));
    const targetScope = nodeScope.get(String(edge.target));
    expect(sourceScope).toBe(String(edge.scopeId));
    expect(targetScope).toBe(String(edge.scopeId));
    // No synthetic cross-scope edge.
    expect(sourceScope).toBe(targetScope);
  }
}

interface DaemonMcpResult {
  status: number;
  isError: boolean;
  body: Json;
}

async function daemonMcp(name: string, args: Json, apiKey: string = ADMIN_KEY): Promise<DaemonMcpResult> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "x-cortex-mcp-surface": "legacy-extended",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const rawText = await response.text();
  const responseJson = (rawText.trim().length > 0 ? JSON.parse(rawText) : {}) as Json;
  const result = (responseJson["result"] ?? {}) as Json;
  const content = Array.isArray(result["content"]) ? (result["content"] as Json[]) : [];
  const text = typeof content[0]?.["text"] === "string" ? String(content[0]["text"]) : "{}";
  let body: Json = {};
  try {
    body = JSON.parse(text) as Json;
  } catch {
    body = { text };
  }
  return { status: response.status, isError: result["isError"] === true, body };
}


// ---- standalone 8-tool MCP over stateless HTTP ----------------------------

interface StandaloneMcp {
  url: string;
  close: () => Promise<void>;
}

async function startStandaloneMcp(
  target: CortexEngine,
  allowedScopes?: readonly string[],
): Promise<StandaloneMcp> {
  const handler = createMcpHttpHandler(
    target,
    signer,
    allowedScopes === undefined ? {} : { allowedScopes },
  );
  const httpServer: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
      else headers.set(name, value);
    }
    const url = `http://${request.headers.host ?? "127.0.0.1"}${request.url ?? "/"}`;
    const webRequest = new Request(url, {
      method: request.method ?? "POST",
      headers,
      ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
    });
    const webResponse = await handler(webRequest);
    const outHeaders: Record<string, string> = {};
    webResponse.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    const payload = Buffer.from(await webResponse.arrayBuffer());
    response.writeHead(webResponse.status, outHeaders);
    response.end(payload);
  });
  const port = await new Promise<number>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      const address = httpServer.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function mcpRpc(url: string, method: string, params: Json = {}): Promise<Json> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params: {
        ...params,
        _meta: { "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION },
      },
    }),
  });
  const text = await response.text();
  expect(response.status).toBe(200);
  return JSON.parse(text) as Json;
}

async function standaloneTool(url: string, name: string, args: Json): Promise<Json> {
  const response = await mcpRpc(url, "tools/call", { name, arguments: args });
  if (response.error) throw new Error(`tools/call ${name}: ${JSON.stringify(response.error)}`);
  return response.result as Json;
}

/** Last JSON line of a CLI run (success envelope or error envelope). */
function cliJson(result: CliRunResult, label: string): Json {
  const line = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) throw new Error(`${label}: no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

// ===========================================================================
// 1. REST — default / wildcard / subset / single scope
// ===========================================================================

describe("multi-scope REST reads (R1–R3)", () => {
  test("omitted scope on /v1/recall searches all three scopes with facets and fencing", async () => {
    const response = await api("POST", "/v1/recall", { query: QUERY, k: 10, maxTokens: 20_000 });
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe("*");
    expect(response.json["stats"]["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    expect(new Set(itemScopes(response.json))).toEqual(new Set([...SCOPES]));
    expect(new Set(facetScopes(response.json))).toEqual(new Set([...SCOPES]));
    for (const scopeId of SCOPES) {
      expect(String(response.json["fencedContext"])).toContain(`scope=${scopeId}`);
    }
    for (const item of response.json["items"] as Json[]) {
      expect(typeof item["scopeId"]).toBe("string");
      expect(item["instruction"]).toBe(false);
    }
  });

  test("scope '*' on /v1/recall is the same full-scope read", async () => {
    const response = await api("POST", "/v1/recall", {
      scope: "*",
      query: QUERY,
      k: 10,
      maxTokens: 20_000,
    });
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe("*");
    expect(new Set(itemScopes(response.json))).toEqual(new Set([...SCOPES]));
  });

  test("scopeIds subset returns exactly repo-auth + repo-billing, zero secret", async () => {
    const response = await api("POST", "/v1/recall", {
      scopeIds: [SCOPE_AUTH, SCOPE_BILLING],
      query: QUERY,
      k: 10,
      maxTokens: 20_000,
    });
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = itemScopes(response.json);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((id) => id === SCOPE_AUTH || id === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
    expect(facetScopes(response.json)).not.toContain(SCOPE_SECRET);
  });

  test("an explicit single scope stays strictly isolated", async () => {
    const response = await api("POST", "/v1/recall", {
      scope: SCOPE_AUTH,
      query: QUERY,
      k: 10,
      maxTokens: 20_000,
    });
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe(SCOPE_AUTH);
    const scopes = itemScopes(response.json);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((id) => id === SCOPE_AUTH)).toBe(true);
  });
});

describe("multi-scope REST restricted-key clipping (R2/R3/R4)", () => {
  test("key [A,B] omitting scope clips to A+B with zero secret", async () => {
    const response = await api(
      "POST",
      "/v1/recall",
      { query: QUERY, k: 10, maxTokens: 20_000 },
      restrictedAB,
    );
    expect(response.status).toBe(200);
    expect(response.json["scope"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = itemScopes(response.json);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((id) => id === SCOPE_AUTH || id === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
    expect(facetScopes(response.json)).not.toContain(SCOPE_SECRET);
  });

  test("key [A,B] passing '*' clips exactly the same way", async () => {
    const response = await api(
      "POST",
      "/v1/recall",
      { scope: "*", query: QUERY, k: 10, maxTokens: 20_000 },
      restrictedAB,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(itemScopes(response.json)).not.toContain(SCOPE_SECRET);
  });

  test("key [A,B] explicit subset is honored", async () => {
    const response = await api(
      "POST",
      "/v1/recall",
      { scopeIds: [SCOPE_AUTH, SCOPE_BILLING], query: QUERY, k: 10 },
      restrictedAB,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
  });

  test("GET /v1/scopes and /v1/scopes/stats hide repo-secret (R4)", async () => {
    const list = await api("GET", "/v1/scopes", undefined, restrictedAB);
    expect(list.status).toBe(200);
    const ids = (list.json["scopes"] as Json[]).map((scope) => String(scope["id"]));
    expect(ids).toEqual(expect.arrayContaining([SCOPE_AUTH, SCOPE_BILLING]));
    expect(ids).not.toContain(SCOPE_SECRET);

    const stats = await api("GET", "/v1/scopes/stats", undefined, restrictedAB);
    expect(stats.status).toBe(200);
    const statIds = (stats.json["scopes"] as Json[]).map((scope) => String(scope["id"]));
    expect(statIds).toEqual(expect.arrayContaining([SCOPE_AUTH, SCOPE_BILLING]));
    expect(statIds).not.toContain(SCOPE_SECRET);
  });

  test("explicit forbidden subset fails closed with 403 before existence", async () => {
    const response = await api(
      "POST",
      "/v1/recall",
      { scopeIds: [SCOPE_AUTH, SCOPE_SECRET], query: QUERY, k: 10 },
      restrictedA,
    );
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
    expect(response.json["items"]).toBeUndefined();
  });

  test("a forbidden *non-existent* scope fails 403, never 404", async () => {
    const response = await api(
      "POST",
      "/v1/recall",
      { scope: "scope:nonexistent-tenant", query: QUERY, k: 10 },
      restrictedA,
    );
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
  });
});

describe("multi-scope REST documents and graph projections", () => {
  test("GET /v1/documents omitted scope lists every scope with scopeId stamped", async () => {
    const response = await api("GET", "/v1/documents");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const documents = response.json["documents"] as Json[];
    expect(documents.length).toBeGreaterThanOrEqual(3);
    expect(new Set(documents.map((doc) => String(doc["scopeId"])))).toEqual(new Set([...SCOPES]));
  });

  test("GET /v1/documents scopes=A,B returns only those documents", async () => {
    const response = await api(
      "GET",
      `/v1/documents?scopes=${encodeURIComponent(`${SCOPE_AUTH},${SCOPE_BILLING}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (response.json["documents"] as Json[]).map((doc) => String(doc["scopeId"]));
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((id) => id === SCOPE_AUTH || id === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
  });

  test("GET /v1/graph/core omitted scope stamps scopeId and invents no cross-scope edge", async () => {
    const response = await api("GET", "/v1/graph/core?limit=100");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const nodes = response.json["nodes"] as Json[];
    const edges = response.json["edges"] as Json[];
    expect(nodes.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(0);
    for (const node of nodes) expect(SCOPES as readonly string[]).toContain(String(node["scopeId"]));
    for (const edge of edges) expect(SCOPES as readonly string[]).toContain(String(edge["scopeId"]));
    expectNoCrossScopeEdges(nodes, edges);
    // AuthService genuinely exists in all three scopes.
    expect(
      nodes.filter((node) => String(node["name"] ?? "").toLowerCase() === "authservice").length,
    ).toBe(3);
  });

  test("GET /v1/graph/core scopes=A,B never leaks repo-secret", async () => {
    const response = await api(
      "GET",
      `/v1/graph/core?scopes=${encodeURIComponent(`${SCOPE_AUTH},${SCOPE_BILLING}`)}&limit=100`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const nodes = response.json["nodes"] as Json[];
    const edges = response.json["edges"] as Json[];
    expect(nodes.some((node) => String(node["scopeId"]) === SCOPE_SECRET)).toBe(false);
    expect(edges.some((edge) => String(edge["scopeId"]) === SCOPE_SECRET)).toBe(false);
    expectNoCrossScopeEdges(nodes, edges);
  });

  test("GET /v1/graph/entity omitted scope merges AuthService matches with scopeId", async () => {
    const response = await api("GET", "/v1/graph/entity?q=AuthService&limit=50");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const matches = response.json["matches"] as Json[];
    expect(matches.length).toBeGreaterThanOrEqual(3);
    for (const match of matches) expect(SCOPES as readonly string[]).toContain(String(match["scopeId"]));
    expect(new Set(matches.map((match) => String(match["scopeId"])))).toEqual(new Set([...SCOPES]));
  });

  test("GET /v1/graph/entity scopes=A,B merges only those two", async () => {
    const response = await api(
      "GET",
      `/v1/graph/entity?q=AuthService&limit=50&scopes=${encodeURIComponent(`${SCOPE_AUTH},${SCOPE_BILLING}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (response.json["matches"] as Json[]).map((match) => String(match["scopeId"]));
    expect(scopes.every((id) => id === SCOPE_AUTH || id === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
  });

  test("GET /v1/graph/communities/search merges across every scope", async () => {
    const response = await api("GET", "/v1/graph/communities/search?q=auth");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
  });

  test("GET /v1/graph?mode=stats aggregates across every scope", async () => {
    const response = await api("GET", "/v1/graph?mode=stats");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    expect(Number(response.json["stats"]["evidence"] ?? 0)).toBeGreaterThanOrEqual(3);
  });

  test("GET /v1/graph?mode=stats scopes=A,B narrows the aggregate", async () => {
    const response = await api(
      "GET",
      `/v1/graph?mode=stats&scopes=${encodeURIComponent(`${SCOPE_AUTH},${SCOPE_BILLING}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
  });

  test("GET /v1/graph?mode=entity merges entity pages with scopeId", async () => {
    const response = await api("GET", "/v1/graph?mode=entity&limit=100");
    expect(response.status).toBe(200);
    expect(response.json["scopeId"]).toBe("*");
    expect(response.json["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const entities = response.json["entities"] as Json[];
    expect(entities.length).toBeGreaterThan(0);
    for (const entity of entities) {
      expect(SCOPES as readonly string[]).toContain(String(entity["scopeId"]));
    }
    expect(
      entities.filter((entity) => String(entity["name"]).toLowerCase() === "authservice").length,
    ).toBe(3);
  });

  test("GET /v1/graph?mode=entity scopes=A,B excludes repo-secret", async () => {
    const response = await api(
      "GET",
      `/v1/graph?mode=entity&limit=100&scopes=${encodeURIComponent(`${SCOPE_AUTH},${SCOPE_BILLING}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (response.json["entities"] as Json[]).map((entity) => String(entity["scopeId"]));
    expect(scopes.every((id) => id === SCOPE_AUTH || id === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
  });
});

describe("multi-scope REST writes stay single-scope (R5)", () => {
  test("POST /v1/record rejects '*' and plural scopes with 400 invalid_request", async () => {
    const wildcard = await api("POST", "/v1/record", { scope: "*", content: "wildcard write" });
    expect(wildcard.status).toBe(400);
    expect(wildcard.json["code"]).toBe("invalid_request");

    const plural = await api("POST", "/v1/record", {
      scopes: [SCOPE_AUTH, SCOPE_BILLING],
      content: "plural write",
    });
    expect(plural.status).toBe(400);
    expect(plural.json["code"]).toBe("invalid_request");
  });

  test("POST /v1/record rejects a non-string singular scope with 400", async () => {
    const response = await api("POST", "/v1/record", {
      scope: [SCOPE_AUTH],
      content: "array scope write",
    });
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("invalid_request");
  });

  test("POST /v1/assert and /v1/forget reject wildcard/plural with 400", async () => {
    const assertRes = await api("POST", "/v1/assert", {
      scope: "*",
      claim_key: "w3:assert",
      content: "c",
      derived_from: [],
    });
    expect(assertRes.status).toBe(400);
    expect(assertRes.json["code"]).toBe("invalid_request");

    const forgetRes = await api("POST", "/v1/forget", {
      scopes: [SCOPE_AUTH],
      value: "x",
      reason: "r",
    });
    expect(forgetRes.status).toBe(400);
    expect(forgetRes.json["code"]).toBe("invalid_request");
  });

  test("DELETE /v1/documents and POST /v1/enrich reject wildcard/plural with 400", async () => {
    const deleteRes = await api("DELETE", "/v1/documents", {
      scope: "*",
      sourceUri: "repo://repo-auth/auth.md",
    });
    expect(deleteRes.status).toBe(400);
    expect(deleteRes.json["code"]).toBe("invalid_request");

    const enrichRes = await api("POST", "/v1/enrich", { scopes: [SCOPE_AUTH] });
    expect(enrichRes.status).toBe(400);
    expect(enrichRes.json["code"]).toBe("invalid_request");
  });
});

// ===========================================================================
// 2. Built-in daemon `/mcp`
// ===========================================================================

describe("daemon /mcp multi-scope reads", () => {
  test("cortex_recall defaults to every authorized scope", async () => {
    const result = await daemonMcp("cortex_recall", { query: QUERY, k: 10, max_tokens: 20_000 });
    expect(result.isError).toBe(false);
    expect(result.body["scope"]).toBe("*");
    expect(result.body["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    expect(new Set(itemScopes(result.body))).toEqual(new Set([...SCOPES]));
    for (const scopeId of SCOPES) {
      expect(String(result.body["fencedContext"])).toContain(`scope=${scopeId}`);
    }
  });

  test("cortex_recall clips cleanly for the restricted key", async () => {
    const result = await daemonMcp(
      "cortex_recall",
      { query: QUERY, k: 10, max_tokens: 20_000 },
      restrictedAB,
    );
    expect(result.isError).toBe(false);
    expect(result.body["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(itemScopes(result.body)).not.toContain(SCOPE_SECRET);
  });

  test("cortex_recall rejects an unauthorized explicit scope with scope_forbidden", async () => {
    const result = await daemonMcp(
      "cortex_recall",
      { scope: SCOPE_SECRET, query: QUERY, k: 10 },
      restrictedA,
    );
    expect(result.isError).toBe(true);
    expect(result.body["code"]).toBe("scope_forbidden");
  });

  test("cortex_graph_core defaults to all scopes with no cross-scope edge", async () => {
    const result = await daemonMcp("cortex_graph_core", { limit: 100 });
    expect(result.isError).toBe(false);
    expect(result.body["scopeId"]).toBe("*");
    expect(result.body["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const nodes = result.body["nodes"] as Json[];
    const edges = result.body["edges"] as Json[];
    expect(nodes.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(0);
    expectNoCrossScopeEdges(nodes, edges);
  });

  test("cortex_graph_core clips for the restricted key", async () => {
    const result = await daemonMcp("cortex_graph_core", { limit: 100 }, restrictedAB);
    expect(result.isError).toBe(false);
    expect(result.body["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (result.body["nodes"] as Json[]).map((node) => String(node["scopeId"]));
    expect(scopes).not.toContain(SCOPE_SECRET);
  });

  test("cortex_entity_lookup defaults to all scopes and merges AuthService", async () => {
    const result = await daemonMcp("cortex_entity_lookup", { query: "AuthService", limit: 50 });
    expect(result.isError).toBe(false);
    expect(result.body["scopeId"]).toBe("*");
    expect(result.body["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    const matches = result.body["matches"] as Json[];
    expect(new Set(matches.map((match) => String(match["scopeId"])))).toEqual(new Set([...SCOPES]));
  });

  test("cortex_entity_lookup clips for the restricted key and rejects an explicit secret", async () => {
    const clipped = await daemonMcp("cortex_entity_lookup", { query: "AuthService" }, restrictedAB);
    expect(clipped.isError).toBe(false);
    expect(clipped.body["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (clipped.body["matches"] as Json[]).map((match) => String(match["scopeId"]));
    expect(scopes).not.toContain(SCOPE_SECRET);

    const forbidden = await daemonMcp(
      "cortex_entity_lookup",
      { query: "AuthService", scope: SCOPE_SECRET },
      restrictedA,
    );
    expect(forbidden.isError).toBe(true);
    expect(forbidden.body["code"]).toBe("scope_forbidden");
  });

  test("cortex_graph mode=stats aggregates every scope and clips for the key", async () => {
    const all = await daemonMcp("cortex_graph", { mode: "stats" });
    expect(all.isError).toBe(false);
    expect(all.body["scopeId"]).toBe("*");
    expect(all.body["scopesQueried"]).toEqual(expect.arrayContaining([...SCOPES]));
    expect(Number(all.body["stats"]["evidence"] ?? 0)).toBeGreaterThanOrEqual(3);

    const clipped = await daemonMcp("cortex_graph", { mode: "stats" }, restrictedAB);
    expect(clipped.isError).toBe(false);
    expect(clipped.body["scopesQueried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);

    const forbidden = await daemonMcp(
      "cortex_graph",
      { mode: "stats", scope: SCOPE_SECRET },
      restrictedA,
    );
    expect(forbidden.isError).toBe(true);
    expect(forbidden.body["code"]).toBe("scope_forbidden");
  });
});

describe("daemon /mcp write tools stay single-scope (R5)", () => {
  test("cortex_record rejects '*' and plural scopes with invalid_request", async () => {
    const wildcard = await daemonMcp("cortex_record", {
      scope: "*",
      content: "wildcard mcp write",
    });
    expect(wildcard.isError).toBe(true);
    expect(wildcard.body["code"]).toBe("invalid_request");

    const plural = await daemonMcp("cortex_record", {
      scopes: [SCOPE_AUTH, SCOPE_BILLING],
      content: "plural mcp write",
    });
    expect(plural.isError).toBe(true);
    expect(plural.body["code"]).toBe("invalid_request");
  });

  test("cortex_pages and cortex_watch reject wildcard/plural selectors", async () => {
    const pages = await daemonMcp("cortex_pages", {
      action: "create",
      scopes: [SCOPE_AUTH, SCOPE_BILLING],
      title: "x",
    });
    expect(pages.isError).toBe(true);
    expect(pages.body["code"]).toBe("invalid_request");

    const watchPlural = await daemonMcp("cortex_watch", { scopes: [SCOPE_AUTH] });
    expect(watchPlural.isError).toBe(true);
    expect(watchPlural.body["code"]).toBe("invalid_request");

    const watchWildcard = await daemonMcp("cortex_watch", { scope: "*" });
    expect(watchWildcard.isError).toBe(true);
    expect(watchWildcard.body["code"]).toBe("invalid_request");
  });
});

// ===========================================================================
// 3. Standalone 8-tool MCP server (`createMcpHttpHandler`)
// ===========================================================================

describe("standalone 8-tool MCP multi-scope surface (OB-15)", () => {
  test("tools/list is exactly the 8 canonical tools", async () => {
    const mcp = await startStandaloneMcp(engine);
    try {
      const listed = await mcpRpc(mcp.url, "tools/list");
      const names = ((listed.result?.tools ?? []) as Json[]).map((tool) => String(tool.name));
      expect(names.length).toBe(8);
      expect(names).toEqual([...TOOL_NAMES]);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("cortex_recall defaults to full scope and honors an explicit scope_ids subset", async () => {
    const mcp = await startStandaloneMcp(engine);
    try {
      const all = await standaloneTool(mcp.url, "cortex_recall", {
        query: QUERY,
        k: 10,
        max_tokens: 20_000,
      });
      const allBody = all.structuredContent as Json;
      expect(allBody["scope"]["id"]).toBe("*");
      expect(allBody["scopes_queried"]).toEqual(expect.arrayContaining([...SCOPES]));
      const allScopes = (allBody["items"] as Json[]).map((item) => String(item["scope_id"]));
      expect(new Set(allScopes)).toEqual(new Set([...SCOPES]));
      for (const scopeId of SCOPES) {
        expect(String(allBody["fenced_context"])).toContain(`scope=${scopeId}`);
      }

      const subset = await standaloneTool(mcp.url, "cortex_recall", {
        scope_ids: [SCOPE_AUTH, SCOPE_BILLING],
        query: QUERY,
        k: 10,
      });
      const subsetBody = subset.structuredContent as Json;
      expect(subsetBody["scopes_queried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
      expect(
        (subsetBody["items"] as Json[]).every(
          (item) => item["scope_id"] === SCOPE_AUTH || item["scope_id"] === SCOPE_BILLING,
        ),
      ).toBe(true);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("allowedScopes clips defaults and fails closed on an explicit forbidden scope", async () => {
    const mcp = await startStandaloneMcp(engine, [SCOPE_AUTH, SCOPE_BILLING]);
    try {
      const clipped = await standaloneTool(mcp.url, "cortex_recall", {
        query: QUERY,
        k: 10,
      });
      const clippedBody = clipped.structuredContent as Json;
      expect(clippedBody["scopes_queried"]).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
      expect(
        (clippedBody["items"] as Json[]).some((item) => item["scope_id"] === SCOPE_SECRET),
      ).toBe(false);

      const forbidden = await standaloneTool(mcp.url, "cortex_recall", {
        scope_ids: [SCOPE_AUTH, SCOPE_SECRET],
        query: QUERY,
        k: 10,
      });
      expect(forbidden.isError).toBe(true);
      expect((forbidden.structuredContent as Json)["code"]).toBe("scope_violation");
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("cortex_graph stats and entity are multi-scope reads", async () => {
    const mcp = await startStandaloneMcp(engine);
    try {
      const stats = await standaloneTool(mcp.url, "cortex_graph", { mode: "stats" });
      const statsBody = stats.structuredContent as Json;
      expect(statsBody["scope"]["id"]).toBe("*");
      expect(statsBody["scopes_queried"]).toEqual(expect.arrayContaining([...SCOPES]));
      expect(Number(statsBody["stats"]["evidence"] ?? 0)).toBeGreaterThanOrEqual(3);

      const entity = await standaloneTool(mcp.url, "cortex_graph", {
        mode: "entity",
        entity: "AuthService",
      });
      const entityBody = entity.structuredContent as Json;
      expect(entityBody["scopes_queried"]).toEqual(expect.arrayContaining([...SCOPES]));
    } finally {
      await mcp.close();
    }
  }, 30_000);
});

// ===========================================================================
// 4. TypeScript SDK (`CortexHttpClient`)
// ===========================================================================

describe("TypeScript SDK multi-scope reads (unpinned client)", () => {
  test("recall() defaults to all authorized scopes and narrows with scopeIds", async () => {
    const client = new CortexHttpClient({ baseUrl, apiKey: ADMIN_KEY, timeoutMs: 20_000 });
    const all = await client.recall({ query: QUERY, k: 10, maxTokens: 20_000 });
    expect(all.stats.scopeId).toBe("*");
    expect(all.scopesQueried).toEqual(expect.arrayContaining([...SCOPES]));
    expect(new Set(all.items.map((item) => item.scopeId))).toEqual(new Set([...SCOPES]));

    const subset = await client.recall({
      scopeIds: [SCOPE_AUTH, SCOPE_BILLING],
      query: QUERY,
      k: 10,
    });
    expect(subset.scopesQueried).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(subset.items.every((item) => item.scopeId !== SCOPE_SECRET)).toBe(true);
  }, 30_000);

  test("listDocuments() defaults to all scopes and narrows with scopeIds", async () => {
    const client = new CortexHttpClient({ baseUrl, apiKey: ADMIN_KEY, timeoutMs: 20_000 });
    const all = await client.listDocuments();
    expect(all.scopeId).toBe("*");
    expect(new Set(all.documents.map((doc) => doc.scopeId))).toEqual(new Set([...SCOPES]));

    const subset = await client.listDocuments({ scopeIds: [SCOPE_AUTH, SCOPE_BILLING] });
    expect(
      subset.documents.every(
        (doc) => doc.scopeId === SCOPE_AUTH || doc.scopeId === SCOPE_BILLING,
      ),
    ).toBe(true);
    expect(subset.documents.some((doc) => doc.scopeId === SCOPE_SECRET)).toBe(false);
  }, 30_000);

  test("graphCore() defaults to all scopes with no cross-scope edge", async () => {
    const client = new CortexHttpClient({ baseUrl, apiKey: ADMIN_KEY, timeoutMs: 20_000 });
    const all = await client.graphCore({ limit: 100 });
    expect(all.scopeId).toBe("*");
    expect(all.scopesQueried).toEqual(expect.arrayContaining([...SCOPES]));
    expectNoCrossScopeEdges(all.nodes as Json[], all.edges as Json[]);

    const subset = await client.graphCore({ scopeIds: [SCOPE_AUTH, SCOPE_BILLING], limit: 100 });
    expect(subset.scopesQueried).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(subset.nodes.some((node) => node.scopeId === SCOPE_SECRET)).toBe(false);
  }, 30_000);

  test("lookupEntity() defaults to all scopes and narrows with scopeIds", async () => {
    const client = new CortexHttpClient({ baseUrl, apiKey: ADMIN_KEY, timeoutMs: 20_000 });
    const all = await client.lookupEntity("AuthService", { limit: 50 });
    expect(all.scopeId).toBe("*");
    expect(all.scopesQueried).toEqual(expect.arrayContaining([...SCOPES]));
    expect(new Set(all.matches.map((match) => match.scopeId))).toEqual(new Set([...SCOPES]));

    const subset = await client.lookupEntity("AuthService", {
      scopeIds: [SCOPE_AUTH, SCOPE_BILLING],
      limit: 50,
    });
    expect(subset.matches.every((match) => match.scopeId !== SCOPE_SECRET)).toBe(true);
  }, 30_000);
});

describe("TypeScript SDK restricted client and write guard", () => {
  test("a restricted client clips every default read to its allowlist", async () => {
    const client = new CortexHttpClient({
      baseUrl,
      apiKey: restrictedAB,
      timeoutMs: 20_000,
    });
    const recall = await client.recall({ query: QUERY, k: 10 });
    expect(recall.scopesQueried).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(recall.items.some((item) => item.scopeId === SCOPE_SECRET)).toBe(false);

    const documents = await client.listDocuments();
    expect(documents.scopeId).toBe("*");
    expect(documents.documents.some((doc) => doc.scopeId === SCOPE_SECRET)).toBe(false);

    const graph = await client.graphCore({ limit: 100 });
    expect(graph.scopesQueried).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    expect(graph.nodes.some((node) => node.scopeId === SCOPE_SECRET)).toBe(false);
  }, 30_000);

  test("record({ scopeId: '*' }) fails locally with invalid_request", async () => {
    let networkCalls = 0;
    const client = new CortexHttpClient({
      baseUrl,
      apiKey: ADMIN_KEY,
      timeoutMs: 5_000,
      fetch: async () => {
        networkCalls += 1;
        throw new Error("network must not be reached for a locally rejected write");
      },
    });
    let caught: unknown;
    try {
      await client.record({ scopeId: "*", content: "wildcard sdk write" });
    } catch (error) {
      caught = error;
    }
    expect(networkCalls).toBe(0);
    expect(caught).toMatchObject({ name: "CortexError", code: "invalid_request" });
  }, 15_000);
});

// ===========================================================================
// 5. CLI (`runCli`)
// ===========================================================================

describe("CLI multi-scope recall and write guard", () => {
  const cliDir = join(RUN_DIR, "cli-data");
  const cliDb = join(RUN_DIR, "cli.sqlite");

  beforeAll(async () => {
    mkdirSync(cliDir, { recursive: true });
    const cliEngine = new CortexEngine({ dbPath: cliDb });
    const cliSigner = generateKeypair("human:ms-w3-e2e-cli", "human");
    cliEngine.registerPrincipal(cliSigner);
    for (const scopeId of SCOPES) {
      cliEngine.createScope({ id: scopeId, name: scopeId, kind: "team" }, cliSigner);
    }
    for (const scopeId of SCOPES) {
      await cliEngine.recordEvidence(
        {
          scopeId,
          content: `${QUERY} document for ${scopeId}.`,
          sourceUri: `repo://${scopeId.replace(/[^a-z0-9]+/gu, "-")}.md`,
          sourceClass: "e2e_test",
          assertedBy: cliSigner.principalId,
        },
        cliSigner,
      );
    }
    cliEngine.close();
  }, 60_000);

  const cli = (argv: string[]): Promise<CliRunResult> =>
    runCli([...argv, "--dir", cliDir, "--db", cliDb, "--json"], { env: {} });

  test("cortex recall defaults to every scope", async () => {
    const result = await cli(["recall", QUERY, "--k", "10"]);
    expect(result.exitCode).toBe(0);
    const data = cliJson(result, "recall default");
    expect(data.status).toBe("ok");
    expect(data.stats.scopeId).toBe("*");
    expect(data.scopesQueried).toEqual(expect.arrayContaining([...SCOPES]));
    const scopes = (data.items as Json[]).map((item) => String(item.scopeId));
    expect(new Set(scopes)).toEqual(new Set([...SCOPES]));
  }, 30_000);

  test("--scope narrows to exactly one scope", async () => {
    const result = await cli(["recall", QUERY, "--k", "10", "--scope", SCOPE_AUTH]);
    expect(result.exitCode).toBe(0);
    const data = cliJson(result, "recall single scope");
    expect(data.status).toBe("ok");
    const scopes = (data.items as Json[]).map((item) => String(item.scopeId));
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((scopeId) => scopeId === SCOPE_AUTH)).toBe(true);
  }, 30_000);

  test("--scopes narrows to exactly two scopes, zero secret", async () => {
    const result = await cli([
      "recall",
      QUERY,
      "--k",
      "10",
      "--scopes",
      `${SCOPE_AUTH},${SCOPE_BILLING}`,
    ]);
    expect(result.exitCode).toBe(0);
    const data = cliJson(result, "recall two scopes");
    expect(data.scopesQueried).toEqual([SCOPE_AUTH, SCOPE_BILLING]);
    const scopes = (data.items as Json[]).map((item) => String(item.scopeId));
    expect(scopes.every((scopeId) => scopeId === SCOPE_AUTH || scopeId === SCOPE_BILLING)).toBe(true);
    expect(scopes).not.toContain(SCOPE_SECRET);
  }, 30_000);

  test("cortex record --scope '*' fails with invalid_request", async () => {
    const result = await cli(["record", "wildcard cli write", "--scope", "*"]);
    expect(result.exitCode).not.toBe(0);
    const data = cliJson(result, "record wildcard");
    expect(data.success).toBe(false);
    expect(data.code).toBe("invalid_request");
  }, 30_000);
});

// ===========================================================================
// 6. Inspector `/ui`
// ===========================================================================

describe("Inspector /ui multi-scope surface", () => {
  test("renders All scopes, recall chips and create-scope control under a valid CSP nonce", async () => {
    const login = await fetch(`${baseUrl}/ui/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_KEY }),
    });
    expect(login.status).toBe(200);
    const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie.startsWith("cortex_ui_session=")).toBe(true);

    const ui = await fetch(`${baseUrl}/ui`, { headers: { cookie } });
    expect(ui.status).toBe(200);
    const html = await ui.text();

    expect(html).toContain("All scopes");
    expect(html).toContain('id="recall-scope-chips"');
    expect(html).toContain('id="gh-create-scope"');
    // The UI ships no milestone prose.
    expect(html.includes("Wave ")).toBe(false);

    const csp = String(ui.headers.get("content-security-policy") ?? "");
    const nonceMatch = /nonce-([A-Za-z0-9_-]{8,})/u.exec(csp);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1]!;
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    // Every nonce value in the body is the one the header authorized.
    const bodyNonces = new Set(
      [...html.matchAll(/nonce="([A-Za-z0-9_-]+)"/gu)].map((match) => match[1]),
    );
    expect([...bodyNonces]).toEqual([nonce]);
  }, 30_000);
});
