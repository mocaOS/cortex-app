/**
 * Wave 17C — SDK parity for the core/neighborhood graph, documents, scoped API
 * keys and GitHub sources.
 *
 * Two halves: the embedded client against a real in-memory engine (record →
 * promote → read back), and the remote client against a mocked `fetch` that
 * checks exact methods, URLs, query params, headers and JSON bodies.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { createLocalCortex, CortexHttpClient, type LocalCortexClient } from "../src/index.ts";
import type {
  ApiKeyRecord,
  GraphCoreResult,
  GraphNeighborhoodResult,
} from "../src/index.ts";

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    principalId: "agent:wave17-sdk",
  });
  clients.push(client);
  return client;
}

const NAMES = [
  "Aurora Alpha",
  "Bravo Ledger",
  "Cobalt Harbor",
  "Delta Foundry",
  "Ember Quarry",
  "Falcon Ridge",
];

function docText(index: number): string {
  const pair = index % (NAMES.length / 2);
  const first = NAMES[pair * 2] as string;
  const second = NAMES[pair * 2 + 1] as string;
  return [
    `# ${first}`,
    `${first} coordinates with ${second} on ledger batch ${index} in Frankfurt.`,
    `${first} reports quarterly telemetry to ${second} from the Frankfurt replica.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Embedded client
// ---------------------------------------------------------------------------

describe("LocalCortexClient — graph, documents and lookup parity", () => {
  test("reads core, neighborhood, entity, community and documents back after promotion", async () => {
    const client = newLocal();
    const scope = client.defaultScopeId;

    for (let index = 0; index < 6; index += 1) {
      await client.record({
        content: docText(index),
        sourceUri: `upload://wave17/doc-${index}.md`,
        sourceClass: "test",
      });
    }
    const promoted = client.engine.promoteAutoGraph(scope, { minCooccurrence: 2 });
    expect(promoted.entities).toBeGreaterThan(0);
    expect(promoted.relations).toBeGreaterThan(0);

    const core: GraphCoreResult = await client.graphCore({ limit: 50 });
    expect(core.scopeId).toBe("*");
    expect(core.scopesQueried).toEqual([scope]);
    expect(core.connectedOnly).toBe(true);
    expect(core.nodes.length).toBeGreaterThan(0);
    expect(core.edges.length).toBeGreaterThan(0);
    expect(core.stats.documents).toBe(6);
    for (const edge of core.edges) {
      const ids = new Set(core.nodes.map((node) => node.id));
      expect(ids.has(edge.source)).toBe(true);
      expect(ids.has(edge.target)).toBe(true);
    }

    const neighborhood: GraphNeighborhoodResult = await client.graphNeighborhood({
      entity: "Aurora Alpha",
      limit: 10,
    });
    expect(neighborhood.scopeId).toBe(scope);
    expect(neighborhood.center?.name).toBe("Aurora Alpha");
    expect(neighborhood.nodes.length).toBeGreaterThan(1);

    const byId = await client.graphNeighborhood({
      entityId: neighborhood.center?.id,
      existingIds: ["entity:not-on-canvas"],
    });
    expect(byId.center?.id).toBe(neighborhood.center?.id);

    const lookup = await client.lookupEntity("Aurora Alpha", { limit: 3 });
    expect(lookup.scopeId).toBe("*");
    expect(lookup.scopesQueried).toEqual([scope]);
    expect(lookup.matches.length).toBeGreaterThan(0);
    expect(lookup.matches[0]?.name).toBe("Aurora Alpha");

    const communities = await client.searchCommunities("Aurora", { limit: 5 });
    expect(communities.scopeId).toBe("*");
    expect(communities.scopesQueried).toEqual([scope]);
    expect(Array.isArray(communities.matches)).toBe(true);
    expect(typeof communities.totalCommunities).toBe("number");

    const docs = await client.listDocuments();
    expect(docs.scopeId).toBe("*");
    expect(docs.scopesQueried).toEqual([scope]);
    expect(docs.total).toBe(6);
    expect(docs.limit).toBe(50);
    expect(docs.documents.length).toBe(6);
    expect(docs.documents[0]?.sourceType).toBe("upload");
    expect(docs.documents[0]?.sourceUri).toStartWith("upload://wave17/doc-");

    const filtered = await client.listDocuments({ query: "doc-3", limit: 2 });
    expect(filtered.total).toBe(1);
    expect(filtered.documents[0]?.sourceUri).toBe("upload://wave17/doc-3.md");

    const removed = await client.deleteDocument("upload://wave17/doc-0.md", {
      reason: "wave17 sdk test",
    });
    expect(removed.retracted).toBe(1);
    expect(removed.failed).toBe(0);
    expect(removed.evidenceIds.length).toBe(1);

    const afterDelete = await client.listDocuments();
    expect(afterDelete.total).toBe(5);
    expect(afterDelete.documents.some((doc) => doc.sourceUri === "upload://wave17/doc-0.md")).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Remote client — mocked fetch
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

const API_KEY = "cortex_ad_wave17test";
const SCOPE = "scope:wave17";

const KEY_RECORD: ApiKeyRecord = {
  id: "key_1",
  name: "wave17",
  keyPrefix: "cortex_ad_abcdef...",
  role: "admin",
  scopes: ["*"],
  principalId: "agent:wave17-sdk",
  isActive: true,
  requestCount: 0,
  createdAt: 1_700_000_000_000,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function remote(): { client: CortexHttpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const rawBody = init?.body;
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
    });

    const path = url.pathname;
    const key = `${method} ${path}`;
    switch (key) {
      case "GET /v1/graph/core":
        return json({
          success: true,
          scopeId: SCOPE,
          connectedOnly: url.searchParams.get("connectedOnly") === "true",
          limit: Number(url.searchParams.get("limit") ?? 120),
          nodes: [{ id: "entity:a", name: "Aurora Alpha", normalizedName: "aurora alpha", degree: 2, docFreq: 3 }],
          edges: [],
          stats: { documents: 6, evidence: 6, beliefs: 0, entities: 1, relations: 0, connectedEntities: 1 },
        });
      case "GET /v1/graph/neighborhood":
        return json({
          success: true,
          scopeId: SCOPE,
          center: { id: "entity:a", name: "Aurora Alpha", normalizedName: "aurora alpha", degree: 2, docFreq: 3 },
          nodes: [],
          edges: [],
          documents: [],
        });
      case "GET /v1/graph/entity":
        return json({
          success: true,
          scopeId: SCOPE,
          query: url.searchParams.get("q") ?? "",
          matches: [],
        });
      case "GET /v1/graph/communities/search":
        return json({
          success: true,
          scopeId: SCOPE,
          query: url.searchParams.get("q") ?? "",
          totalCommunities: 4,
          matches: [],
        });
      case "GET /v1/documents":
        return json({
          success: true,
          scopeId: SCOPE,
          total: 1,
          offset: Number(url.searchParams.get("offset") ?? 0),
          limit: Number(url.searchParams.get("limit") ?? 50),
          documents: [
            {
              sourceUri: "upload://wave17/doc-0.md",
              filename: "doc-0.md",
              title: "doc-0",
              sourceType: "upload",
              format: "md",
              chunkCount: 1,
              totalBytes: 100,
              recordedAt: 1_700_000_000_000,
            },
          ],
        });
      case "DELETE /v1/documents":
        return json({
          success: true,
          scopeId: SCOPE,
          sourcePrefix: "upload://wave17/doc-0.md",
          matched: 1,
          retracted: 1,
          failed: 0,
          evidenceIds: ["ev_1"],
        });
      case "GET /v1/keys":
        return json({ success: true, keys: [KEY_RECORD] });
      case "POST /v1/keys":
        return json(
          { success: true, key: "cortex_ad_raw_once", record: KEY_RECORD },
          201,
        );
      case "PATCH /v1/keys/key_1":
        return json({ success: true, record: { ...KEY_RECORD, name: "renamed" } });
      case "DELETE /v1/keys/key_1":
        return json({ success: true, deleted: true });
      case "GET /v1/sources/github":
        return json({
          success: true,
          connections: [{ id: "gh_1", repoUrl: "https://github.com/acme/docs" }],
        });
      case "POST /v1/sources/github":
        return json(
          { success: true, connection: { id: "gh_1", repoUrl: "https://github.com/acme/docs" } },
          201,
        );
      case "POST /v1/sources/github/gh_1/sync":
        return json({
          success: true,
          result: { filesIngested: 2, filesForgotten: 0 },
          connection: { id: "gh_1" },
        });
      case "DELETE /v1/sources/github/gh_1":
        return json({ success: true, deleted: true });
      default:
        return json({ error: `unhandled ${key}` }, 404);
    }
  };

  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test/",
    apiKey: API_KEY,
    scopeId: SCOPE,
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 5_000,
  });
  return { client, calls };
}

describe("CortexHttpClient — wave 17 routes", () => {
  test("graph core sends GET /v1/graph/core with scope, limit and connectedOnly", async () => {
    const { client, calls } = remote();
    const result = await client.graphCore({ limit: 50, connectedOnly: false });

    expect(calls).toHaveLength(1);
    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/graph/core");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.get("limit")).toBe("50");
    expect(call.url.searchParams.get("connectedOnly")).toBe("false");
    expect(call.headers["X-API-Key"]).toBe(API_KEY);
    expect(call.body).toBeUndefined();

    expect(result.scopeId).toBe(SCOPE);
    expect(result.connectedOnly).toBe(false);
    expect(result.limit).toBe(50);
    expect(result.stats.entities).toBe(1);
  });

  test("graph neighborhood sends entityId, entity, limit and comma-joined existingIds", async () => {
    const { client, calls } = remote();
    await client.graphNeighborhood({
      entity: "Aurora Alpha",
      limit: 12,
      existingIds: ["entity:a", "entity:b"],
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/graph/neighborhood");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.get("entity")).toBe("Aurora Alpha");
    expect(call.url.searchParams.get("limit")).toBe("12");
    expect(call.url.searchParams.get("existingIds")).toBe("entity:a,entity:b");
    expect(call.url.searchParams.get("entityId")).toBeNull();
  });

  test("lookupEntity sends GET /v1/graph/entity?q= with lookup limits", async () => {
    const { client, calls } = remote();
    const result = await client.lookupEntity("Aurora Alpha", {
      limit: 3,
      neighborLimit: 10,
      evidenceLimit: 4,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/graph/entity");
    expect(call.url.searchParams.get("q")).toBe("Aurora Alpha");
    expect(call.url.searchParams.get("limit")).toBe("3");
    expect(call.url.searchParams.get("neighborLimit")).toBe("10");
    expect(call.url.searchParams.get("evidenceLimit")).toBe("4");
    expect(result.query).toBe("Aurora Alpha");
  });

  test("searchCommunities sends GET /v1/graph/communities/search?q=", async () => {
    const { client, calls } = remote();
    const result = await client.searchCommunities("Aurora", { limit: 5 });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/graph/communities/search");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.get("q")).toBe("Aurora");
    expect(call.url.searchParams.get("limit")).toBe("5");
    expect(result.totalCommunities).toBe(4);
  });

  test("listDocuments sends GET /v1/documents with q/sourceType/limit/offset", async () => {
    const { client, calls } = remote();
    const result = await client.listDocuments({
      query: "doc-0",
      sourceType: "upload",
      limit: 10,
      offset: 20,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/documents");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.get("q")).toBe("doc-0");
    expect(call.url.searchParams.get("sourceType")).toBe("upload");
    expect(call.url.searchParams.get("limit")).toBe("10");
    expect(call.url.searchParams.get("offset")).toBe("20");
    expect(result.total).toBe(1);
    expect(result.documents[0]?.sourceUri).toBe("upload://wave17/doc-0.md");
  });

  test("deleteDocument sends DELETE /v1/documents with a scoped JSON body", async () => {
    const { client, calls } = remote();
    const result = await client.deleteDocument("upload://wave17/doc-0.md", {
      reason: "retire stale copy",
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("DELETE");
    expect(call.url.pathname).toBe("/v1/documents");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({
      scopeId: SCOPE,
      sourceUri: "upload://wave17/doc-0.md",
      reason: "retire stale copy",
    });
    expect(result.retracted).toBe(1);
    expect(result.evidenceIds).toEqual(["ev_1"]);
  });

  test("API key CRUD sends exact methods, paths and camelCase bodies", async () => {
    const { client, calls } = remote();

    const listed = await client.listApiKeys({ includeRevoked: true });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("key_1");

    const created = await client.createApiKey({
      name: "wave17",
      role: "admin",
      scopes: [SCOPE],
      principalId: "agent:wave17-sdk",
    });
    expect(created.key).toBe("cortex_ad_raw_once");
    expect(created.record.id).toBe("key_1");

    const updated = await client.updateApiKey("key_1", {
      name: "renamed",
      isActive: false,
      scopes: ["*"],
    });
    expect(updated.name).toBe("renamed");

    const removed = await client.deleteApiKey("key_1");
    expect(removed.deleted).toBe(true);

    expect(calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "GET /v1/keys",
      "POST /v1/keys",
      "PATCH /v1/keys/key_1",
      "DELETE /v1/keys/key_1",
    ]);
    expect(calls[0]?.url.searchParams.get("includeRevoked")).toBe("true");
    expect(calls[1]?.body).toEqual({
      name: "wave17",
      role: "admin",
      scopes: [SCOPE],
      principalId: "agent:wave17-sdk",
    });
    expect(calls[2]?.body).toEqual({ name: "renamed", isActive: false, scopes: ["*"] });
    expect(calls[3]?.body).toBeUndefined();
    for (const call of calls) expect(call.headers["X-API-Key"]).toBe(API_KEY);
  });

  test("GitHub source lifecycle sends exact methods, paths and camelCase bodies", async () => {
    const { client, calls } = remote();

    const sources = await client.listGithubSources();
    expect(sources[0]?.id).toBe("gh_1");

    const connected = await client.connectGithubSource({
      name: "acme docs",
      repoUrl: "https://github.com/acme/docs",
      branch: "main",
      globs: ["**/*.md"],
      token: "ghp_secret",
      autoSyncMinutes: 15,
    });
    expect(connected.id).toBe("gh_1");

    const synced = await client.syncGithubSource("gh_1");
    expect(synced).toEqual({ filesIngested: 2, filesForgotten: 0 });

    const removed = await client.deleteGithubSource("gh_1");
    expect(removed.deleted).toBe(true);

    expect(calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "GET /v1/sources/github",
      "POST /v1/sources/github",
      "POST /v1/sources/github/gh_1/sync",
      "DELETE /v1/sources/github/gh_1",
    ]);
    expect(calls[0]?.url.searchParams.get("scope")).toBe(SCOPE);
    expect(calls[1]?.body).toEqual({
      scopeId: SCOPE,
      name: "acme docs",
      repoUrl: "https://github.com/acme/docs",
      branch: "main",
      globs: ["**/*.md"],
      token: "ghp_secret",
      autoSyncMinutes: 15,
    });
    expect(calls[2]?.body).toEqual({});
    expect(calls[3]?.body).toBeUndefined();
  });
});
