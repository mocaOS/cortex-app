/**
 * Wave 12: `POST /v1/graph/build`.
 *
 * A real `createCortexHttpServer` over an in-memory engine: seeded evidence is
 * promoted from the zero-LLM Auto-KG layer into the visible graph, the route is
 * advertised in the descriptor, repeat builds are idempotent, and the normal
 * `X-API-Key` auth gate applies.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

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
});

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  signer: PrincipalKeypair;
  url: string;
}

async function startServer(options: { apiKey?: string } = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:graph-build-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, signer, url: info.url };
}

async function seed(runtime: Runtime, docs = 12): Promise<string[]> {
  const batch = await runtime.engine.recordEvidenceBatch(
    Array.from({ length: docs }, (_, index) => ({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      content: [
        "# Vulcanquartz gateway",
        `Vulcanquartz gateway routes batch ${index} through Reykjavik on SQLite 3.46.`,
        `Reykjavik hosts the Vulcanquartz gateway and SQLite 3.46 replica.`,
      ].join("\n"),
      sourceClass: "test",
      assertedBy: runtime.signer.principalId,
      cryptoShred: false,
    })),
    runtime.signer,
  );
  return batch.records.map((record) => record.id);
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Json> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as Json;
}

describe("POST /v1/graph/build", () => {
  test("promotes Auto-KG entities into the graph served by /v1/graph", async () => {
    const runtime = await startServer();
    await seed(runtime);

    const before = await call(runtime.url, "GET", `/v1/graph?scope=${DEFAULT_PRIVATE_SCOPE_ID}`);
    expect(before.success).toBe(true);
    expect(before.stats.entities).toBe(0);
    expect(before.stats.autoEntities).toBeGreaterThan(0);

    const built = await call(runtime.url, "POST", "/v1/graph/build", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(built.success).toBe(true);
    expect(built.entities).toBeGreaterThan(0);
    expect(built.relations).toBeGreaterThan(0);
    expect(built.entitiesScanned).toBeGreaterThanOrEqual(2);
    expect(built.elapsedMs).toBeGreaterThanOrEqual(0);

    const after = await call(runtime.url, "GET", `/v1/graph?scope=${DEFAULT_PRIVATE_SCOPE_ID}`);
    expect(after.success).toBe(true);
    expect(after.stats.entities).toBeGreaterThan(0);
    expect(after.stats.relations).toBeGreaterThan(0);
    expect((after.entities as Json[]).length).toBe(after.stats.entities);
    expect(
      (after.entities as Json[]).some((entity) => entity.normalizedName === "vulcanquartz gateway"),
    ).toBe(true);

    const focused = await call(
      runtime.url,
      "GET",
      `/v1/graph?scope=${DEFAULT_PRIVATE_SCOPE_ID}&entity=Reykjavik&depth=1`,
    );
    expect((focused.neighborhood?.relationIds as string[]).length).toBeGreaterThan(0);
  });

  test("analyzes community size thresholds over the visible graph", async () => {
    const runtime = await startServer();
    await seed(runtime);
    await call(runtime.url, "POST", "/v1/graph/build", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    const analysis = await call(runtime.url, "POST", "/v1/graph/communities/analyze", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      minSizes: [2, 3, 10],
    });
    expect(analysis.success).toBe(true);
    expect(analysis.total).toBeGreaterThan(0);
    const thresholds = analysis.thresholds as Json[];
    expect(thresholds.map((entry) => entry.minSize)).toEqual([2, 3, 10]);
    expect(thresholds[0]?.communities).toBe(analysis.total);
    expect(thresholds[2]?.communities).toBeLessThanOrEqual(analysis.total);
  });

  test("is idempotent and respects the option bounds", async () => {
    const runtime = await startServer();
    await seed(runtime);

    const first = await call(runtime.url, "POST", "/v1/graph/build", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      maxEntities: 1,
      minCooccurrence: 2,
    });
    expect(first.entities).toBe(1);
    expect(first.entitiesScanned).toBe(1);
    expect(first.relations).toBe(0);

    const second = await call(runtime.url, "POST", "/v1/graph/build", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      maxEntities: 1,
      minCooccurrence: 2,
    });
    expect(second.entities).toBe(0);
    expect(second.relations).toBe(0);

    const listed = await call(runtime.url, "GET", "/");
    expect(listed.routes).toContain("POST /v1/graph/build");
  });

  test("MCP exposes the same build as cortex_graph_build", async () => {
    const runtime = await startServer();
    await seed(runtime);

    const listed = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const names = ((listed.result?.tools ?? []) as Json[]).map((tool) => tool.name);
    expect(names).toContain("cortex_graph_build");

    const built = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "cortex_graph_build", arguments: { scope: DEFAULT_PRIVATE_SCOPE_ID } },
    });
    expect(built.result?.isError).toBe(false);
    const body = JSON.parse(built.result?.content?.[0]?.text as string) as Json;
    expect(body.success).toBe(true);
    expect(body.entities).toBeGreaterThan(0);
    expect(runtime.engine.graphInspect(DEFAULT_PRIVATE_SCOPE_ID).stats.relations).toBeGreaterThan(0);
  });

  test("requires X-API-Key like every other /v1 route", async () => {
    const runtime = await startServer({ apiKey: "graph-build-secret" });
    await seed(runtime);

    const unauthorized = await fetch(`${runtime.url}/v1/graph/build`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId: DEFAULT_PRIVATE_SCOPE_ID }),
    });
    expect(unauthorized.status).toBe(401);

    const authorized = await call(
      runtime.url,
      "POST",
      "/v1/graph/build",
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID },
      { "x-api-key": "graph-build-secret" },
    );
    expect(authorized.success).toBe(true);
    expect(authorized.entities).toBeGreaterThan(0);
  });
});
