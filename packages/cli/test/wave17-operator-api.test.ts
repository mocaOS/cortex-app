/**
 * Wave 17: operator API surface.
 *
 * Real `createCortexHttpServer` over an in-memory engine (and one temp git
 * repo) covering the graph/document projections, scoped API-key lifecycle and
 * enforcement, and GitHub repository connection sync.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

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

function tempDir(prefix = "cortex-wave17-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: ReturnType<typeof generateKeypair>;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:wave17-test", "human");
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
  return { engine, server, url: info.url, signer };
}

async function call(
  url: string,
  method: string,
  path: string,
  body?: Json,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json; text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  let json: Json = {};
  try {
    json = text.length > 0 ? (JSON.parse(text) as Json) : {};
  } catch {
    json = {};
  }
  return { status: response.status, json, text };
}

/**
 * Two clusters bridged by Reykjavik. Every co-occurring pair appears in two
 * documents so the default `minCooccurrence: 2` promotion yields real edges.
 */
async function seedGraph(runtime: Runtime, scopeId = DEFAULT_PRIVATE_SCOPE_ID): Promise<void> {
  const lines = [
    "Vulcanquartz Gateway routes traffic through Reykjavik on SQLite.",
    "Vulcanquartz Gateway and Reykjavik replica share the SQLite catalog.",
    "Reykjavik bridges replication toward Mistral Storage in the Orkney Lab.",
    "Mistral Storage and Orkney Lab replicate nightly through Reykjavik.",
  ];
  const records = lines.flatMap((line, index) =>
    [0, 1].map((copy) => ({
      scopeId,
      content: `${line} Batch ${index}-${copy}.`,
      sourceClass: "test",
      sourceUri: `test://wave17/doc-${index}.md`,
      assertedBy: runtime.signer.principalId,
    })),
  );
  await runtime.engine.recordEvidenceBatch(records, runtime.signer);
}

describe("graph projections", () => {
  test("core, neighborhood, entity lookup and community search answer real data", async () => {
    const runtime = await startServer();
    await seedGraph(runtime);

    const built = await call(runtime.url, "POST", "/v1/graph/build", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(built.status).toBe(200);
    expect(built.json.entities).toBeGreaterThan(0);
    expect(built.json.relations).toBeGreaterThan(0);

    const core = await call(
      runtime.url,
      "GET",
      `/v1/graph/core?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&limit=50&connectedOnly=true`,
    );
    expect(core.status).toBe(200);
    expect(core.json.success).toBe(true);
    expect(Array.isArray(core.json.nodes)).toBe(true);
    expect(core.json.nodes.length).toBeGreaterThan(0);
    expect(core.json.edges.length).toBeGreaterThan(0);
    expect(core.json.stats.entities).toBeGreaterThan(0);
    expect(typeof core.json.communities).toBe("number");

    // connectedOnly=false is a superset (or equal) node view.
    const all = await call(
      runtime.url,
      "GET",
      `/v1/graph/core?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&connectedOnly=false`,
    );
    expect(all.json.nodes.length).toBeGreaterThanOrEqual(core.json.nodes.length);

    const nodes = core.json.nodes as Json[];
    const center = nodes.find((node) => String(node.name).toLowerCase().includes("vulcanquartz"));
    expect(center).toBeDefined();
    const centerId = String(center!.id);

    // Entities already on the caller's canvas come back as cross-edges only.
    const existing = nodes
      .map((node) => String(node.id))
      .filter((id) => id !== centerId);

    const neighborhood = await call(
      runtime.url,
      "GET",
      `/v1/graph/neighborhood?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&entityId=${encodeURIComponent(centerId)}&limit=10&existingIds=${encodeURIComponent(existing.join(","))}`,
    );
    expect(neighborhood.status).toBe(200);
    expect(neighborhood.json.center?.id).toBe(centerId);
    expect(neighborhood.json.nodes.length).toBeGreaterThan(1);
    expect(neighborhood.json.edges.length).toBeGreaterThan(0);
    const nodeIds = new Set(neighborhood.json.nodes.map((node: Json) => String(node.id)));
    for (const edge of neighborhood.json.edges as Json[]) {
      expect(nodeIds.has(edge.source) || nodeIds.has(edge.target)).toBe(true);
    }
    const crossEdge = (neighborhood.json.edges as Json[]).some(
      (edge) => nodeIds.has(edge.source) !== nodeIds.has(edge.target),
    );
    expect(crossEdge).toBe(true);
    expect(Array.isArray(neighborhood.json.documents)).toBe(true);

    const lookup = await call(
      runtime.url,
      "GET",
      `/v1/graph/entity?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&q=Reykjavik&limit=3&neighbor_limit=5`,
    );
    expect(lookup.status).toBe(200);
    expect(lookup.json.matches.length).toBeGreaterThan(0);
    expect(lookup.json.matches[0].name.toLowerCase()).toContain("reykjavik");

    const postedLookup = await call(runtime.url, "POST", "/v1/graph/entity", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Mistral",
    });
    expect(postedLookup.status).toBe(200);
    expect(postedLookup.json.matches.length).toBeGreaterThan(0);

    const communities = await call(
      runtime.url,
      "GET",
      `/v1/graph/communities/search?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&q=`,
    );
    expect(communities.status).toBe(200);
    expect(typeof communities.json.totalCommunities).toBe("number");
    expect(Array.isArray(communities.json.matches)).toBe(true);

    const postedCommunities = await call(runtime.url, "POST", "/v1/graph/communities/search", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Reykjavik",
    });
    expect(postedCommunities.status).toBe(200);

    // The route descriptor advertises the new surface.
    const root = await call(runtime.url, "GET", "/");
    expect(root.json.routes).toContain("GET /v1/graph/core");
    expect(root.json.routes).toContain("GET /v1/graph/neighborhood");
    expect(root.json.routes).toContain("GET /v1/documents");
    expect(root.json.routes).toContain("POST /v1/keys");
    expect(root.json.routes).toContain("POST /v1/sources/github/:id/sync");
  });
});

describe("documents browser", () => {
  test("lists grouped documents with search and pagination, then deletes by source", async () => {
    const runtime = await startServer();
    const signer = runtime.signer;

    const docs = [
      {
        sourceUri: "upload://wave17/alpha.md",
        chunks: [
          "Alpha release notes describe the Vulcanquartz Gateway rollout.",
          "Alpha follow-up covers the Reykjavik cutover window.",
        ],
      },
      {
        sourceUri: "upload://wave17/beta.md",
        chunks: ["Beta handbook documents Mistral Storage retention rules."],
      },
      {
        sourceUri: "upload://wave17/gamma.md",
        chunks: ["Gamma appendix lists Orkney Lab maintenance dates."],
      },
    ];
    for (const doc of docs) {
      await runtime.engine.recordEvidenceBatch(
        doc.chunks.map((content, index) => ({
          scopeId: DEFAULT_PRIVATE_SCOPE_ID,
          content,
          sourceClass: "bulk_upload",
          sourceUri: doc.sourceUri,
          metadata: { filename: doc.sourceUri.split("/").pop(), chunkId: index },
          assertedBy: signer.principalId,
        })),
        signer,
      );
    }

    const list = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(list.status).toBe(200);
    expect(list.json.success).toBe(true);
    expect(list.json.total).toBe(3);
    expect(list.json.documents).toHaveLength(3);
    const alpha = (list.json.documents as Json[]).find(
      (doc) => doc.sourceUri === "upload://wave17/alpha.md",
    );
    expect(alpha?.chunkCount).toBe(2);
    expect(alpha?.sourceType).toBe("upload");

    const search = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&q=beta`,
    );
    expect(search.json.total).toBe(1);
    expect(search.json.documents[0].sourceUri).toBe("upload://wave17/beta.md");

    const page1 = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&limit=1&offset=0`,
    );
    const page2 = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&limit=1&offset=1`,
    );
    expect(page1.json.documents).toHaveLength(1);
    expect(page2.json.documents).toHaveLength(1);
    expect(page1.json.documents[0].sourceUri).not.toBe(page2.json.documents[0].sourceUri);

    const deleted = await call(runtime.url, "DELETE", "/v1/documents", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUri: "upload://wave17/alpha.md",
      reason: "operator removed alpha notes",
    });
    expect(deleted.status).toBe(200);
    expect(deleted.json.retracted).toBe(2);

    const after = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(
      (after.json.documents as Json[]).some(
        (doc) => doc.sourceUri === "upload://wave17/alpha.md",
      ),
    ).toBe(false);

    const evidence = await call(
      runtime.url,
      "GET",
      `/v1/evidence/by-source?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&sourceUri=${encodeURIComponent("upload://wave17/alpha.md")}`,
    );
    expect(evidence.json.items).toHaveLength(0);
  });
});

describe("scoped api keys", () => {
  test("mint, enforce roles and scopes, disable, revoke, and mirror over MCP", async () => {
    const runtime = await startServer();

    // First-run openness: no keys exist and no legacy key is configured.
    const readKey = await call(runtime.url, "POST", "/v1/keys", {
      name: "public reader",
      role: "read",
    });
    expect(readKey.status).toBe(201);
    expect(readKey.json.key).toStartWith("cortex_ro_");
    const roKey = readKey.json.key as string;
    const roId = readKey.json.record.id as string;

    const writeKey = await call(runtime.url, "POST", "/v1/keys", {
      name: "ingest pipeline",
      role: "write",
    });
    expect(writeKey.status).toBe(201);
    const rwKey = writeKey.json.key as string;

    const bad = await call(runtime.url, "POST", "/v1/keys", {
      name: "bad role",
      role: "root",
    });
    expect(bad.status).toBe(400);

    const listed = await call(runtime.url, "GET", "/v1/keys");
    expect(listed.status).toBe(200);
    expect(listed.json.keys).toHaveLength(2);
    expect(JSON.stringify(listed.json)).not.toContain(roKey);

    // read role: recall + graph ok.
    const recall = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Vulcanquartz",
    }, { "x-api-key": roKey });
    expect(recall.status).toBe(200);
    const core = await call(
      runtime.url,
      "GET",
      `/v1/graph/core?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      undefined,
      { authorization: `Bearer ${roKey}` },
    );
    expect(core.status).toBe(200);

    // read role: writes are forbidden.
    const record = await call(runtime.url, "POST", "/v1/record", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      content: "read keys must not record",
    }, { "x-api-key": roKey });
    expect(record.status).toBe(403);
    expect(record.json.code).toBe("insufficient_role");
    const forget = await call(runtime.url, "POST", "/v1/forget", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      value: "nothing",
      reason: "read keys must not forget",
    }, { "x-api-key": roKey });
    expect(forget.status).toBe(403);

    // write role: ingest + corrections allowed.
    const writeRecord = await call(runtime.url, "POST", "/v1/record", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      content: "write keys may record",
    }, { "x-api-key": rwKey });
    expect(writeRecord.status).toBe(200);

    // Scope-restricted key: same role, other scope is forbidden.
    const team = runtime.engine.createScope({ name: "Team Wave17", kind: "team" });
    const scopedKey = await call(runtime.url, "POST", "/v1/keys", {
      name: "private scope only",
      role: "read",
      scopes: [DEFAULT_PRIVATE_SCOPE_ID],
    });
    const scoped = scopedKey.json.key as string;
    const allowed = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Vulcanquartz",
    }, { "x-api-key": scoped });
    expect(allowed.status).toBe(200);
    const forbidden = await call(runtime.url, "POST", "/v1/recall", {
      scope: team.id,
      query: "Vulcanquartz",
    }, { "x-api-key": scoped });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.code).toBe("scope_forbidden");

    // MCP enforces the same role lattice.
    const mcpRecord = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "cortex_record",
        arguments: { scope: DEFAULT_PRIVATE_SCOPE_ID, content: "mcp read attempt" },
      },
    }, { "x-api-key": roKey });
    expect(mcpRecord.json.result.isError).toBe(true);
    expect(mcpRecord.json.result.content[0].text).toContain("insufficient_role");
    const mcpRecall = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "cortex_graph_core",
        arguments: { scope: DEFAULT_PRIVATE_SCOPE_ID },
      },
    }, { "x-api-key": roKey });
    expect(mcpRecall.json.result.isError).toBe(false);
    const mcpScoped = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "cortex_recall", arguments: { scope: team.id, query: "x" } },
    }, { "x-api-key": scoped });
    expect(mcpScoped.json.result.isError).toBe(true);
    expect(mcpScoped.json.result.content[0].text).toContain("scope_forbidden");

    const tools = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    });
    const toolNames = (tools.json.result.tools as Json[]).map((tool) => tool.name);
    expect(toolNames).toContain("cortex_graph_core");
    expect(toolNames).toContain("cortex_entity_lookup");
    expect(toolNames).toContain("cortex_community_search");
    const recallTool = (tools.json.result.tools as Json[]).find(
      (tool) => tool.name === "cortex_recall",
    );
    expect(recallTool?.inputSchema.properties.rerank).toEqual({ type: "boolean" });

    // Invalid credential is an immediate 401.
    const invalid = await call(runtime.url, "GET", "/v1/scopes", undefined, {
      "x-api-key": "cortex_ro_deadbeef",
    });
    expect(invalid.status).toBe(401);

    // Disable → 401, re-enable → 200.
    const disabled = await call(runtime.url, "PATCH", `/v1/keys/${roId}`, { isActive: false });
    expect(disabled.status).toBe(200);
    const afterDisable = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Vulcanquartz",
    }, { "x-api-key": roKey });
    expect(afterDisable.status).toBe(401);

    // Revoke → 401 forever.
    const revoked = await call(runtime.url, "DELETE", `/v1/keys/${roId}`);
    expect(revoked.status).toBe(200);
    expect(revoked.json.deleted).toBe(true);
    const afterRevoke = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Vulcanquartz",
    }, { "x-api-key": roKey });
    expect(afterRevoke.status).toBe(401);

    // Enforcement switch: unauthenticated requests now 401.
    process.env.CORTEX_REQUIRE_API_KEY = "on";
    try {
      const enforced = await call(runtime.url, "GET", "/v1/scopes");
      expect(enforced.status).toBe(401);
      const stillOpen = await call(runtime.url, "GET", "/v1/scopes", undefined, {
        "x-api-key": rwKey,
      });
      expect(stillOpen.status).toBe(200);
    } finally {
      delete process.env.CORTEX_REQUIRE_API_KEY;
    }
  });
});

describe("github repository connections", () => {
  test("creates, syncs a real local repo, exposes documents, and deletes", async () => {
    const runtime = await startServer();
    const repoDir = tempDir("cortex-wave17-repo-");
    execFileSync("git", ["init", "-q", "-b", "main", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Wave17 Test"]);
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(
      join(repoDir, "docs", "guide.md"),
      "# Vulcanquartz Gateway\n\nReykjavik routes Vulcanquartz Gateway traffic through Mistral Storage.\n",
    );
    writeFileSync(join(repoDir, "README.md"), "# Wave17 repo\n\nOperator documentation.\n");
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "seed docs"]);

    const created = await call(runtime.url, "POST", "/v1/sources/github", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      name: "wave17 local repo",
      repoUrl: repoDir,
      branch: "main",
      globs: ["**/*.md"],
      allowLocalRepo: true,
      autoSyncMinutes: 0,
    });
    expect(created.status).toBe(201);
    expect(created.json.connection.hasToken).toBe(false);
    expect(created.json.connection.repoUrl).toBe(repoDir);
    const connectionId = created.json.connection.id as string;

    const list = await call(
      runtime.url,
      "GET",
      `/v1/sources/github?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(list.json.connections).toHaveLength(1);

    const patched = await call(runtime.url, "PATCH", `/v1/sources/github/${connectionId}`, {
      name: "renamed repo",
    });
    expect(patched.status).toBe(200);
    expect(patched.json.connection.name).toBe("renamed repo");

    const synced = await call(
      runtime.url,
      "POST",
      `/v1/sources/github/${connectionId}/sync`,
    );
    expect(synced.status).toBe(200);
    expect(synced.json.success).toBe(true);
    expect(synced.json.result.filesIngested).toBeGreaterThan(0);
    expect(synced.json.connection.lastStatus).toBe("ok");
    expect(synced.json.connection.documentCount).toBeGreaterThan(0);

    const documents = await call(
      runtime.url,
      "GET",
      `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&sourceType=github`,
    );
    expect(documents.status).toBe(200);
    expect(documents.json.total).toBeGreaterThanOrEqual(2);
    const uris = (documents.json.documents as Json[]).map((doc) => doc.sourceUri);
    expect(uris.every((uri: string) => uri.startsWith("github://"))).toBe(true);

    const recall = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Vulcanquartz Gateway traffic",
    });
    expect(recall.status).toBe(200);
    expect((recall.json.items as Json[]).length).toBeGreaterThan(0);

    // Repo sync refuses local paths unless the server opted in.
    const plain = await startServer({ allowLocalRepos: false });
    const refused = await call(plain.url, "POST", "/v1/sources/github", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      repoUrl: repoDir,
      allowLocalRepo: true,
    });
    expect(refused.status).toBe(400);

    const removed = await call(runtime.url, "DELETE", `/v1/sources/github/${connectionId}`);
    expect(removed.status).toBe(200);
    expect(removed.json.deleted).toBe(true);
    const empty = await call(runtime.url, "GET", "/v1/sources/github");
    expect(empty.json.connections).toHaveLength(0);
  });
});
