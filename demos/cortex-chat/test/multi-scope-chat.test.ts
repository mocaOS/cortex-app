/**
 * Multi-scope support for Cortex Chat (`cortex/multi-scope@1` §5, Cortex Chat).
 *
 * Local embedded mode federates through `engine.recall({ scopeIds })`; the
 * remote server forwards `scopeId: "*"` / `scopeIds: [...]` to the daemon and
 * resolves each citation's own scope. Every test is hermetic: in-memory engine
 * or a loopback mock daemon, no keys, no disk, no external network.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { createChatApp, type ChatApp } from "../src/server.ts";
import { TEAM_SCOPE, EXEC_SCOPE } from "../src/seed.ts";
import { runRemoteResearch } from "../src/researcher.ts";
import { createRemoteChatHandler, remoteOptionsFromEnv } from "../src/remote-server.ts";
import { createFakeDom, type FakeNode } from "./helpers/fake-dom.ts";

type Frame = Record<string, any>;
type Json = Record<string, any>;

interface Harness {
  url: string;
  stop: () => void;
}

const running: Harness[] = [];

afterEach(() => {
  while (running.length > 0) running.pop()?.stop();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readSse(response: Response): Promise<Frame[]> {
  const text = await response.text();
  const frames: Frame[] = [];
  for (const block of text.split("\n\n")) {
    const payload = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("");
    if (payload.trim().length === 0) continue;
    frames.push(JSON.parse(payload) as Frame);
  }
  return frames;
}

async function localAsk(app: ChatApp, body: Json): Promise<{
  frames: Frame[];
  content: string;
  sources: Json[];
  status: number;
}> {
  const response = await app.handler(
    new Request("http://chat.local/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const frames = await readSse(response);
  return {
    frames,
    content: frames.map((frame) => frame.content ?? "").join(""),
    sources: (frames.find((frame) => frame.sources)?.sources ?? []) as Json[],
    status: response.status,
  };
}

// ---------------------------------------------------------------------------
// Local embedded mode
// ---------------------------------------------------------------------------

const CROSS_SCOPE_QUESTION =
  "Aurora payment gateway architecture and failover runbook";

describe("local embedded chat answers across scopes", () => {
  test('scopeId "*" recalls TEAM and EXEC evidence and stamps each citation with its own scopeId', async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const result = await localAsk(app, {
        query: CROSS_SCOPE_QUESTION,
        scopeId: "*",
        mode: "chat",
      });
      expect(result.status).toBe(200);
      expect(result.sources.length).toBeGreaterThan(1);

      const citedScopes = new Set(result.sources.map((source) => String(source.scopeId)));
      expect(citedScopes.has(TEAM_SCOPE)).toBe(true);
      expect(citedScopes.has(EXEC_SCOPE)).toBe(true);

      // Every citation names the scope that actually owns the record, so the
      // inspector opens the right evidence from a federated answer.
      for (const source of result.sources) {
        const record =
          source.type === "belief"
            ? app.engine.getBelief(String(source.id))
            : app.engine.getEvidence(String(source.id));
        expect(record).toBeDefined();
        expect(record!.scopeId).toBe(source.scopeId);
      }

      const trace = result.frames.find((frame) => frame.cortex_trace)?.cortex_trace;
      expect(trace.scopeId).toBe("*");
      expect(result.frames.some((frame) => frame.tool_call?.tool === "cortex_recall")).toBe(true);
      const recallCall = result.frames.find(
        (frame) => frame.tool_call?.tool === "cortex_recall",
      )?.tool_call;
      expect(recallCall.args.scope_id).toBe("*");
      expect(result.content.length).toBeGreaterThan(0);
    } finally {
      app.close();
    }
  });

  test("scopeIds: [TEAM_SCOPE] recalls ONLY that scope's items", async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const result = await localAsk(app, {
        query: CROSS_SCOPE_QUESTION,
        scopeIds: [TEAM_SCOPE],
        mode: "chat",
      });
      expect(result.status).toBe(200);
      expect(result.sources.length).toBeGreaterThan(0);
      for (const source of result.sources) {
        expect(source.scopeId).toBe(TEAM_SCOPE);
      }
      // The EXEC contract belief must never leak into a TEAM-only answer.
      const execIds = new Set(
        app.engine
          .listBeliefs(EXEC_SCOPE)
          .map((belief) => belief.id)
          .concat(app.engine.listEvidence(EXEC_SCOPE).map((record) => record.id)),
      );
      expect(result.sources.some((source) => execIds.has(String(source.id)))).toBe(false);

      const trace = result.frames.find((frame) => frame.cortex_trace)?.cortex_trace;
      expect(trace.scopeId).toBe("*");
      const recallCall = result.frames.find(
        (frame) => frame.tool_call?.tool === "cortex_recall",
      )?.tool_call;
      expect(recallCall.args.scope_ids).toEqual([TEAM_SCOPE]);
      expect(recallCall.args.scope_id).toBeUndefined();
    } finally {
      app.close();
    }
  });

  test("/api/graph?scope=* aggregates both scopes without inventing cross-scope edges", async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const response = await app.handler(
        new Request("http://chat.local/api/graph?scope=*"),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(body.scope.id).toBe("*");
      expect(body.scope.name).toBe("All scopes");
      expect(body.entities.length).toBeGreaterThan(0);
      expect(body.stats.evidence).toBe(8);
      expect(body.stats.beliefs).toBe(6);
      expect(body.contested.length).toBe(2);
      expect(body.audit.ok).toBe(true);
      const scopes = new Set(body.entities.map((entity: Json) => entity.scopeId));
      expect(scopes.has(TEAM_SCOPE)).toBe(true);
      expect(scopes.has(EXEC_SCOPE)).toBe(true);
    } finally {
      app.close();
    }
  });

  test('/api/scopes exposes allScopesSupported + an "All scopes" summary without touching scopes[]', async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const response = await app.handler(
        new Request("http://chat.local/api/scopes"),
      );
      const body = (await response.json()) as Json;
      expect(body.allScopesSupported).toBe(true);
      expect(body.allScopes.id).toBe("*");
      expect(body.allScopes.name).toBe("All scopes");
      expect(body.allScopes.counts.evidence).toBe(8);
      expect(body.allScopes.counts.beliefs).toBe(6);
      const scopeIds = body.scopes.map((scope: Json) => scope.id);
      expect(scopeIds).toContain(TEAM_SCOPE);
      expect(scopeIds).toContain(EXEC_SCOPE);
      expect(scopeIds).not.toContain("*");
      // Local chat now opens on All scopes; a concrete scope stays selectable.
      expect(body.defaultScopeId).toBe("*");
    } finally {
      app.close();
    }
  });

  test("omitted /api/ask scope defaults to All scopes", async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const result = await localAsk(app, {
        query: CROSS_SCOPE_QUESTION,
        mode: "chat",
      });
      expect(result.status).toBe(200);
      const trace = result.frames.find((frame) => frame.cortex_trace)?.cortex_trace;
      expect(trace.scopeId).toBe("*");
      const citedScopes = new Set(result.sources.map((source) => String(source.scopeId)));
      expect(citedScopes.has(TEAM_SCOPE)).toBe(true);
      expect(citedScopes.has(EXEC_SCOPE)).toBe(true);
    } finally {
      app.close();
    }
  });

  test("R1 scope forms are rejected instead of silently widened", async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const askWith = async (body: Json): Promise<{ status: number; code?: string }> => {
        const response = await app.handler(
          new Request("http://chat.local/api/ask", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: "anything", ...body }),
          }),
        );
        if (response.status === 200) {
          await response.text();
          return { status: 200 };
        }
        const payload = (await response.json()) as Json;
        return { status: response.status, code: payload.error?.code };
      };

      // Mixed wildcard arrays are not wildcard: exactly ["*"] is.
      expect(await askWith({ scopeIds: [TEAM_SCOPE, "*"] })).toEqual({
        status: 400,
        code: "invalid_request",
      });
      expect(await askWith({ scopeIds: ["*", TEAM_SCOPE] })).toEqual({
        status: 400,
        code: "invalid_request",
      });
      // Any singular + plural combination is rejected, including "*" + list.
      expect(
        await askWith({ scopeId: "*", scopeIds: [TEAM_SCOPE] }),
      ).toEqual({ status: 400, code: "invalid_request" });
      // Blank or non-string array entries are rejected, never skipped.
      expect(await askWith({ scopeIds: [""] })).toEqual({
        status: 400,
        code: "invalid_request",
      });
      expect(await askWith({ scopeIds: [TEAM_SCOPE, 5] })).toEqual({
        status: 400,
        code: "invalid_request",
      });
      // A dotted/comma string is a query form, not a JSON plural payload.
      expect(await askWith({ scopeIds: `${TEAM_SCOPE},${EXEC_SCOPE}` })).toEqual({
        status: 400,
        code: "invalid_request",
      });
      // The pure forms still work.
      expect((await askWith({ scopeIds: ["*"] })).status).toBe(200);
      expect((await askWith({ scopeId: TEAM_SCOPE })).status).toBe(200);
    } finally {
      app.close();
    }
  });

  test('R5 writes reject scopeId "*" and plural scopeIds', async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const post = async (path: string, body: Json): Promise<{ status: number; code?: string }> => {
        const response = await app.handler(
          new Request(`http://chat.local${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
        const payload = (await response.json()) as Json;
        return { status: response.status, code: payload.error?.code };
      };

      expect(
        await post("/api/record", {
          scopeId: "*",
          content: "Evidence that must never be recorded into a wildcard scope.",
        }),
      ).toEqual({ status: 400, code: "invalid_request" });
      expect(
        await post("/api/record", {
          scopeIds: [TEAM_SCOPE],
          content: "Evidence that must never be recorded into a plural scope list.",
        }),
      ).toEqual({ status: 400, code: "invalid_request" });
      expect(
        await post("/api/assert", {
          scopeId: "*",
          claimKey: "wildcard.assert",
          content: "A belief that must never be asserted across all scopes.",
          derivedFrom: ["ev_missing"],
        }),
      ).toEqual({ status: 400, code: "invalid_request" });
      expect(
        await post("/api/assert", {
          scopeIds: [TEAM_SCOPE],
          claimKey: "plural.assert",
          content: "A belief that must never be asserted into a plural scope list.",
          derivedFrom: ["ev_missing"],
        }),
      ).toEqual({ status: 400, code: "invalid_request" });
    } finally {
      app.close();
    }
  });

  test('unknown plural scopes are a clean 404 and both forms together are 400', async () => {
    const app = await createChatApp({ env: {} });
    try {
      await app.ready;
      const missing = await app.handler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: "anything",
            scopeIds: [TEAM_SCOPE, "scope:nope"],
          }),
        }),
      );
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as Json).error.code).toBe("scope.not_found");

      const both = await app.handler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: "anything",
            scopeId: TEAM_SCOPE,
            scopeIds: [EXEC_SCOPE],
          }),
        }),
      );
      expect(both.status).toBe(400);
      expect(((await both.json()) as Json).error.code).toBe("invalid_request");

      const empty = await app.handler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: "anything", scopeIds: [] }),
        }),
      );
      expect(empty.status).toBe(400);
      expect(((await empty.json()) as Json).error.code).toBe("invalid_request");
    } finally {
      app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Mock Cortex daemon + LLM
// ---------------------------------------------------------------------------

const ALPHA_URI = "upload://docs/alpha.md";
const BETA_URI = "upload://docs/beta.md";

function recallRow(
  id: string,
  scopeId: string,
  sourceUri: string,
  content: string,
  overrides: Json = {},
): Json {
  return {
    id,
    type: "evidence",
    scopeId,
    score: 0.85,
    content,
    instruction: false,
    contentHash: `hash_${id}`,
    integrity: "verified_internal",
    recordedAt: Date.UTC(2026, 0, 1),
    sourceUri,
    ...overrides,
  };
}

const RECALL_ITEMS: Json[] = [
  recallRow(
    "ev_alpha",
    "scope:a",
    ALPHA_URI,
    "Alpha scope records describe how Aurora reconciliation settles payments and keeps the ledger consistent.",
  ),
  recallRow(
    "ev_beta",
    "scope:b",
    BETA_URI,
    "Beta scope records describe the Aurora failover runbook and the regional settlement window.",
  ),
  recallRow(
    "belief_beta",
    "scope:b",
    BETA_URI,
    "Beta scope believes the Aurora failover target is fifteen minutes with a five minute RPO.",
    { type: "belief", standing: "corroborated", claimKey: "beta.aurora.failover" },
  ),
];

async function startMockCortex(
  options: { coreSupported?: boolean } = {},
): Promise<
  Harness & {
    recallBodies: Json[];
    entityUrls: string[];
    communityUrls: string[];
    bySourceUrls: string[];
    graphCoreUrls: string[];
    graphUrls: string[];
    verifyCalls: number;
  }
> {
  const seen = {
    recallBodies: [] as Json[],
    entityUrls: [] as string[],
    communityUrls: [] as string[],
    bySourceUrls: [] as string[],
    graphCoreUrls: [] as string[],
    graphUrls: [] as string[],
    verifyCalls: 0,
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/v1/scopes/stats") {
        return jsonResponse({
          success: true,
          scopes: [
            {
              id: "scope:a",
              name: "Scope A",
              kind: "team",
              counts: { evidence: 2, beliefs: 0, contested: 0, entities: 3, relations: 4 },
            },
            {
              id: "scope:b",
              name: "Scope B",
              kind: "org",
              counts: { evidence: 1, beliefs: 1, contested: 1, entities: 2, relations: 2 },
            },
          ],
        });
      }
      if (path === "/v1/recall" && req.method === "POST") {
        seen.recallBodies.push((await req.json()) as Json);
        return jsonResponse({ status: "ok", items: RECALL_ITEMS });
      }
      if (path === "/v1/graph/entity") {
        seen.entityUrls.push(url.toString());
        return jsonResponse({
          matches: [
            {
              id: "ent_aurora",
              name: "Aurora",
              kind: "System",
              description: "The Aurora payment gateway used across both scopes.",
            },
          ],
          evidence: [
            recallRow(
              "ev_beta_entity",
              "scope:b",
              BETA_URI,
              "Beta scope entity evidence describes the Aurora failover runbook in detail.",
              { score: 0.8 },
            ),
          ],
        });
      }
      if (path === "/v1/graph/communities/search") {
        seen.communityUrls.push(url.toString());
        return jsonResponse({
          success: true,
          matches: [
            {
              id: "community:aurora",
              label: "Aurora operations",
              size: 4,
              summary:
                "Operators who run the Aurora gateway, its reconciliation and its regional failover.",
              entityNames: ["Aurora", "Scope A", "Scope B"],
            },
          ],
        });
      }
      if (path === "/v1/evidence/by-source") {
        seen.bySourceUrls.push(url.toString());
        const sourceUri = url.searchParams.get("sourceUri") ?? "";
        const scopeId = url.searchParams.get("scope") ?? "";
        return jsonResponse({
          success: true,
          scope: scopeId,
          sourceUri,
          items: [
            recallRow(
              "ev_beta_chunk",
              scopeId,
              sourceUri,
              "The substantive body of the requested document explains the Aurora failover runbook, its RPO and its regional settlement window.",
              { score: 0.9 },
            ),
          ],
        });
      }
      if (path === "/v1/evidence") {
        const id = url.searchParams.get("id") ?? "";
        if (id === "ev_alpha") {
          return jsonResponse({
            evidence: {
              id,
              scopeId: "scope:a",
              content: "Alpha evidence content about Aurora reconciliation and settlement.",
              contentHash: "hash_alpha",
              sourceUri: ALPHA_URI,
              sourceClass: "document",
              integrity: "verified_internal",
              status: "active",
              recordedAt: Date.UTC(2026, 0, 1),
              metadata: { title: "Alpha doc" },
            },
          });
        }
        if (id === "ev_beta") {
          return jsonResponse({
            evidence: {
              id,
              scopeId: "scope:b",
              content: "Beta evidence content about the Aurora failover runbook.",
              contentHash: "hash_beta",
              sourceUri: BETA_URI,
              sourceClass: "document",
              integrity: "verified_internal",
              status: "active",
              recordedAt: Date.UTC(2026, 0, 1),
              metadata: { title: "Beta doc" },
            },
          });
        }
        return jsonResponse({ error: "evidence not found" }, 404);
      }
      if (path === "/v1/graph/core") {
        seen.graphCoreUrls.push(url.toString());
        if (options.coreSupported === false) {
          return jsonResponse({ error: "route not found" }, 404);
        }
        return jsonResponse({
          success: true,
          stats: { evidence: 3, beliefs: 1, entities: 5, relations: 6 },
          nodes: [
            { id: "ent_a", name: "Aurora", kind: "System", scopeId: "scope:a" },
            { id: "ent_b", name: "Runbook", kind: "Document", scopeId: "scope:b" },
          ],
          edges: [],
          communities: [],
        });
      }
      if (path === "/v1/graph") {
        seen.graphUrls.push(url.toString());
        const scope = url.searchParams.get("scope") ?? "";
        const beliefId = url.searchParams.get("belief_id") ?? "";
        if (beliefId && scope === "scope:b") {
          return jsonResponse({
            why: {
              beliefId,
              claimKey: beliefId,
              standing: "corroborated",
              derivedFrom: [],
            },
            contested: [],
          });
        }
        if (beliefId) return jsonResponse({ contested: [] });
        return jsonResponse({
          stats: { evidence: scope === "scope:a" ? 2 : 1, beliefs: scope === "scope:b" ? 1 : 0 },
          entities: [{ id: `ent_${scope}`, name: `Entity of ${scope}`, kind: "System" }],
          communities: [{ id: `community:${scope}`, label: `Community ${scope}`, size: 2, cohesion: 0.5 }],
          contested:
            scope === "scope:b"
              ? [{ id: "belief_beta", claimKey: "beta.aurora.failover", content: "…", standing: "contested" }]
              : [],
        });
      }
      if (path === "/v1/verify") {
        seen.verifyCalls += 1;
        return jsonResponse({ ok: true, auditEntries: 1 });
      }
      return jsonResponse({ error: { code: "route.not_found", message: path } }, 404);
    },
  });
  const harness = {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    ...seen,
  };
  running.push(harness);
  return harness;
}

async function startMockLlm(): Promise<Harness & { researchRequests: Json[] }> {
  const researchRequests: Json[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/chat/completions" || req.method !== "POST") {
        return jsonResponse({ error: "not found" }, 404);
      }
      const body = (await req.json()) as Json;
      researchRequests.push(body);
      const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
      const usedTool = messages.some((message) => message.role === "tool");
      const call = (name: string, args: Json) => ({
        id: `call_${name}_${Math.random().toString(16).slice(2)}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });
      const toolCalls = usedTool
        ? [
            call("read_document", { source_uri: BETA_URI, focus: "Aurora failover runbook" }),
            call("done", { summary: "Read the beta runbook." }),
          ]
        : [
            call("knowledge_search", { queries: ["Aurora reconciliation settlement"] }),
            call("entity_lookup", { names: ["Aurora"] }),
            call("community_search", { query: "Aurora operations" }),
          ];
      return jsonResponse({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: usedTool ? "Evidence bank is rich enough." : "Searching across scopes.",
              tool_calls: toolCalls,
            },
          },
        ],
      });
    },
  });
  const harness = {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    researchRequests,
  };
  running.push(harness);
  return harness;
}

// ---------------------------------------------------------------------------
// Researcher scope payloads
// ---------------------------------------------------------------------------

describe("researcher multi-scope payloads", () => {
  test('scopeId "*" sends scope=* / scopeId "*" to recall, entity and community reads', async () => {
    const cortex = await startMockCortex();
    const llm = await startMockLlm();
    const frames: Frame[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: cortex.url,
      scopeId: "*",
      scopeName: "All scopes",
      query: "How does Aurora reconcile and fail over?",
      mode: "chat",
      history: [],
      env: {
        CORTEX_CHAT_BASE_URL: llm.url,
        CORTEX_CHAT_API_KEY: "test-key",
        CORTEX_CHAT_MODEL: "test-model",
      },
    })) {
      frames.push(frame as Frame);
    }

    expect(cortex.recallBodies.length).toBeGreaterThan(0);
    for (const body of cortex.recallBodies) {
      expect(body.scopeId).toBe("*");
      expect(body.scopeIds).toBeUndefined();
    }
    expect(cortex.entityUrls.length).toBeGreaterThan(0);
    for (const requestUrl of cortex.entityUrls) {
      const url = new URL(requestUrl);
      expect(url.searchParams.get("scope")).toBe("*");
      expect(url.searchParams.get("scopes")).toBeNull();
    }
    expect(cortex.communityUrls.length).toBeGreaterThan(0);
    for (const requestUrl of cortex.communityUrls) {
      const url = new URL(requestUrl);
      expect(url.searchParams.get("scope")).toBe("*");
      expect(url.searchParams.get("scopes")).toBeNull();
    }

    // read_document resolves the passage's own scope even under a wildcard, so
    // the strictly single-scope /v1/evidence/by-source route is called with it.
    expect(cortex.bySourceUrls.length).toBeGreaterThan(0);
    const bySource = new URL(cortex.bySourceUrls[0] as string);
    expect(bySource.searchParams.get("scope")).toBe("scope:b");
    expect(bySource.searchParams.get("sourceUri")).toBe(BETA_URI);

    const tools = frames.filter((frame) => frame.tool_call).map((frame) => frame.tool_call.tool);
    for (const expected of ["knowledge_search", "entity_lookup", "community_search", "read_document", "done"]) {
      expect(tools).toContain(expected);
    }
  });

  test("scopeIds subset sends the plural payloads and keeps each citation's scope", async () => {
    const cortex = await startMockCortex();
    const llm = await startMockLlm();
    const frames: Frame[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: cortex.url,
      scopeId: "*",
      scopeIds: ["scope:a", "scope:b"],
      scopeName: "Scope A · Scope B",
      query: "How does Aurora reconcile and fail over?",
      mode: "chat",
      history: [],
      env: {
        CORTEX_CHAT_BASE_URL: llm.url,
        CORTEX_CHAT_API_KEY: "test-key",
        CORTEX_CHAT_MODEL: "test-model",
      },
    })) {
      frames.push(frame as Frame);
    }

    expect(cortex.recallBodies.length).toBeGreaterThan(0);
    for (const body of cortex.recallBodies) {
      expect(body.scopeIds).toEqual(["scope:a", "scope:b"]);
      expect(body.scopeId).toBeUndefined();
    }
    for (const requestUrl of cortex.entityUrls) {
      const url = new URL(requestUrl);
      expect(url.searchParams.get("scopes")).toBe("scope:a,scope:b");
      expect(url.searchParams.get("scope")).toBeNull();
    }
    for (const requestUrl of cortex.communityUrls) {
      const url = new URL(requestUrl);
      expect(url.searchParams.get("scopes")).toBe("scope:a,scope:b");
      expect(url.searchParams.get("scope")).toBeNull();
    }
    // The recalled beta passage resolves read_document to scope:b inside the subset.
    const bySource = new URL(cortex.bySourceUrls[0] as string);
    expect(bySource.searchParams.get("scope")).toBe("scope:b");

    const sourceFrame = frames.find((frame) => frame.sources);
    expect(sourceFrame).toBeDefined();
    const sources = sourceFrame!.sources as Json[];
    expect(sources.length).toBeGreaterThan(1);
    // Every emitted citation carries the owning scope of the mocked record.
    const owningScope: Record<string, string> = {
      ev_alpha: "scope:a",
      ev_beta: "scope:b",
      belief_beta: "scope:b",
      ev_beta_entity: "scope:b",
      ev_beta_chunk: "scope:b",
    };
    const citedScopes = new Set<string>();
    for (const source of sources) {
      const expected = owningScope[String(source.id)];
      expect(expected).toBeDefined();
      expect(source.scopeId).toBe(expected);
      citedScopes.add(String(source.scopeId));
    }
    expect(citedScopes.has("scope:a")).toBe(true);
    expect(citedScopes.has("scope:b")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Remote server
// ---------------------------------------------------------------------------

function remoteHandler(cortexUrl: string, env: Record<string, string | undefined> = {}) {
  return createRemoteChatHandler({
    cortexUrl,
    defaultScopeId: "*",
    env,
  });
}

async function remoteAsk(
  handler: (req: Request) => Promise<Response>,
  body: Json,
): Promise<{ status: number; frames: Frame[] }> {
  const response = await handler(
    new Request("http://chat.local/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, frames: response.status === 200 ? await readSse(response) : [] };
}

describe("remote chat forwards scope selections", () => {
  test("remote default scope is all scopes; CORTEX_CHAT_DEFAULT_SCOPE pins one", () => {
    const unpinned = remoteOptionsFromEnv({
      CORTEX_CHAT_CORTEX_URL: "http://cortex.local",
    });
    expect(unpinned.defaultScopeId).toBe("*");
    const pinned = remoteOptionsFromEnv({
      CORTEX_CHAT_CORTEX_URL: "http://cortex.local",
      CORTEX_CHAT_DEFAULT_SCOPE: "scope:pinned",
    });
    expect(pinned.defaultScopeId).toBe("scope:pinned");
  });

  test("/api/scopes exposes All scopes metadata without changing scopes[]", async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    const response = await handler(new Request("http://chat.local/api/scopes"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.defaultScopeId).toBe("*");
    expect(body.allScopesSupported).toBe(true);
    expect(body.allScopes.id).toBe("*");
    expect(body.allScopes.name).toBe("All scopes");
    expect(body.allScopes.counts.evidence).toBe(3);
    expect(body.allScopes.counts.beliefs).toBe(1);
    expect(body.scopes.map((scope: Json) => scope.id)).toEqual(["scope:a", "scope:b"]);
  });

  test('forwards scopeId "*" and scopeIds to the daemon recall', async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);

    const wildcard = await remoteAsk(handler, {
      query: "How does Aurora reconcile?",
      scopeId: "*",
      mode: "chat",
    });
    expect(wildcard.status).toBe(200);
    expect(wildcard.frames.some((frame) => frame.sources)).toBe(true);
    expect(cortex.recallBodies.every((body) => body.scopeId === "*")).toBe(true);

    const recallBefore = cortex.recallBodies.length;
    const subset = await remoteAsk(handler, {
      query: "How does Aurora reconcile?",
      scopeIds: ["scope:a", "scope:b"],
      mode: "chat",
    });
    expect(subset.status).toBe(200);
    const subsetBodies = cortex.recallBodies.slice(recallBefore);
    expect(subsetBodies.length).toBeGreaterThan(0);
    for (const body of subsetBodies) {
      expect(body.scopeIds).toEqual(["scope:a", "scope:b"]);
      expect(body.scopeId).toBeUndefined();
    }

    // R1: both forms together, mixed wildcard arrays, blank entries and an
    // empty list are 400 invalid_request.
    const both = await remoteAsk(handler, {
      query: "anything",
      scopeId: "scope:a",
      scopeIds: ["scope:b"],
    });
    expect(both.status).toBe(400);
    const wildcardPlusConcrete = await remoteAsk(handler, {
      query: "anything",
      scopeId: "*",
      scopeIds: ["scope:a"],
    });
    expect(wildcardPlusConcrete.status).toBe(400);
    for (const scopeIds of [["scope:a", "*"], ["*", "scope:b"], [""], [5]]) {
      const rejected = await remoteAsk(handler, { query: "anything", scopeIds });
      expect(rejected.status).toBe(400);
      const response = await handler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: "anything", scopeIds }),
        }),
      );
      const payload = (await response.json()) as Json;
      expect(payload.error.code).toBe("invalid_request");
    }
    const empty = await remoteAsk(handler, { query: "anything", scopeIds: [] });
    expect(empty.status).toBe(400);
  });

  test('R5 remote writes reject scopeId "*" before touching the daemon', async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    for (const path of ["/api/record", "/api/assert"]) {
      const response = await handler(
        new Request(`http://chat.local${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scopeId: "*",
            content: "A wildcard write must be rejected by the chat, not the daemon.",
            claimKey: "wildcard.write",
            derivedFrom: ["ev_missing"],
          }),
        }),
      );
      expect(response.status).toBe(400);
      expect(((await response.json()) as Json).error.code).toBe("invalid_request");
    }
  });

  test("/api/evidence/:id resolves citations from different scopes", async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    for (const [id, scopeId, uri] of [
      ["ev_alpha", "scope:a", ALPHA_URI],
      ["ev_beta", "scope:b", BETA_URI],
    ] as const) {
      const before = cortex.bySourceUrls.length;
      const response = await handler(
        new Request(`http://chat.local/api/evidence/${id}`),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(body.id).toBe(id);
      expect(body.scopeId).toBe(scopeId);
      const calls = cortex.bySourceUrls.slice(before).map((entry) => new URL(entry));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((url) => url.searchParams.get("scope") === scopeId)).toBe(true);
      expect(calls.every((url) => url.searchParams.get("sourceUri") === uri)).toBe(true);
    }
  });

  test("/api/why/:id?scope=… resolves a belief from a multi-scope answer", async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    const response = await handler(
      new Request("http://chat.local/api/why/belief_beta?scope=scope:b"),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.belief.scopeId).toBe("scope:b");
    expect(body.why).toBeDefined();
    expect(cortex.graphUrls.some((entry) => entry.includes("scope=scope%3Ab"))).toBe(true);

    const unknown = await handler(
      new Request("http://chat.local/api/why/belief_missing?scope=scope:a"),
    );
    expect(unknown.status).toBe(404);
  });

  test("remote document defaults the selector to All scopes without touching the concrete list", async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    const response = await handler(new Request("http://chat.local/"));
    expect(response.status).toBe(200);
    const html = await response.text();
    const island =
      /<script type="application\/json" id="cortex-chat-config">([\s\S]*?)<\/script>/u.exec(html)?.[1] ?? "";
    expect(island.length).toBeGreaterThan(0);
    const config = JSON.parse(island) as Json;
    expect(config.defaultScopeId).toBe("*");
    expect(config.allScopesSupported).toBe(true);
    expect(config.allScopes.id).toBe("*");
    expect(config.allScopes.name).toBe("All scopes");
    expect(config.scopes.map((scope: Json) => scope.id)).toEqual(["scope:a", "scope:b"]);
    expect(html).toContain("All scopes");
    expect(html).not.toContain("Wave ");
  });

  test('route /api/graph wildcard uses the daemon core subgraph and skips single-scope verify', async () => {
    const cortex = await startMockCortex();
    const handler = remoteHandler(cortex.url);
    const response = await handler(
      new Request("http://chat.local/api/graph?scope=*"),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.scope.id).toBe("*");
    expect(body.scope.name).toBe("All scopes");
    expect(body.entities.length).toBe(2);
    expect(body.entities.map((entity: Json) => entity.scopeId).sort()).toEqual([
      "scope:a",
      "scope:b",
    ]);
    expect(cortex.graphCoreUrls.some((entry) => entry.includes("scope=*"))).toBe(true);
    expect(cortex.verifyCalls).toBe(0);
    // No single chain was verified: the drawer must never claim CHAIN VERIFIED.
    expect(body.audit.ok).not.toBe(true);
    expect(body.audit.ok).toBeNull();
    expect(body.audit.skipped).toBe(true);
    expect(body.audit.auditEntries).toBe(0);
    expect(body.audit.multiScope).toBe(true);

    // Omitted scope uses the same `*` default as the rest of the multi-scope reads.
    const omitted = await handler(new Request("http://chat.local/api/graph"));
    expect(omitted.status).toBe(200);
    const omittedBody = (await omitted.json()) as Json;
    expect(omittedBody.scope.id).toBe("*");
    expect(omittedBody.audit.ok).not.toBe(true);
    expect(omittedBody.audit.skipped).toBe(true);
    expect(cortex.verifyCalls).toBe(0);
  });

  test("graph wildcard aggregates per-scope reads when the daemon lacks a core subgraph", async () => {
    const cortex = await startMockCortex({ coreSupported: false });
    const handler = remoteHandler(cortex.url);
    const response = await handler(
      new Request("http://chat.local/api/graph?scope=*"),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.scope.id).toBe("*");
    const entities = body.entities as Json[];
    expect(entities.map((entity) => entity.id).sort()).toEqual(["ent_scope:a", "ent_scope:b"]);
    expect(entities.map((entity) => entity.scopeId).sort()).toEqual(["scope:a", "scope:b"]);
    expect((body.communities as Json[]).length).toBe(2);
    expect((body.contested as Json[]).length).toBe(1);
    expect(body.audit.multiScope).toBe(true);
    expect(body.audit.ok).not.toBe(true);
    expect(body.audit.skipped).toBe(true);
    expect(body.audit.auditEntries).toBe(0);
    expect(cortex.verifyCalls).toBe(0);
    expect(cortex.graphUrls.filter((entry) => entry.includes("scope=scope%3Aa")).length).toBeGreaterThan(0);
    expect(cortex.graphUrls.filter((entry) => entry.includes("scope=scope%3Ab")).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Client behaviour under All scopes
// ---------------------------------------------------------------------------

function textOf(node: FakeNode): string {
  return [node.textContent, ...node.children.map(textOf)].join(" ");
}

describe("client under All scopes", () => {
  test("Record/Assert target the first concrete scope, never *", () => {
    const dom = createFakeDom();
    const state = dom.hooks.state;
    state.scopeId = "*";
    state.scopes = [
      { id: "*", name: "All scopes", kind: "all", counts: {} },
      { id: "scope:a", name: "Scope A", kind: "team", counts: {} },
      { id: "scope:b", name: "Scope B", kind: "org", counts: {} },
    ];
    expect(dom.hooks.concreteWriteScopeId()).toBe("scope:a");
    state.scopeId = "scope:b";
    expect(dom.hooks.concreteWriteScopeId()).toBe("scope:b");
  });

  test("graph drawer renders the honest multi-scope audit state, never CHAIN VERIFIED", async () => {
    const dom = createFakeDom();
    dom.setFetch(() => ({
      scope: { id: "*", name: "All scopes", kind: "all" },
      audit: { ok: null, skipped: true, auditEntries: 0, evidenceChecked: 0, failures: [], multiScope: true },
      stats: {},
      entities: [],
      communities: [],
      contested: [],
    }));
    dom.nodeById("graph-btn").click();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const text = textOf(dom.nodeById("graph-body"));
    expect(text).toContain("MULTI-SCOPE · PICK ONE SCOPE TO VERIFY");
    expect(text).toContain("verification skipped");
    expect(text).not.toContain("CHAIN VERIFIED");
  });
});
