/**
 * Full-source evidence assembly: the demo server (`/api/evidence/:id`), the
 * remote server proxy and the Researcher's emitted `SourceRef`s.
 *
 * The inspector needs the whole document plus the exact cited passage — these
 * tests pin both, hermetically on loopback.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { createChatApp, type ChatApp } from "../src/server.ts";
import { TEAM_SCOPE } from "../src/seed.ts";
import { createRemoteChatHandler } from "../src/remote-server.ts";
import { runRemoteResearch } from "../src/researcher.ts";
import { byClass, collect, createFakeDom, type FakeNode } from "./helpers/fake-dom.ts";

type Json = Record<string, any>;

interface Harness {
  app: ChatApp;
  base: string;
  stop: () => void;
}

const running: Harness[] = [];
const servers: Array<{ stop: () => void }> = [];

afterEach(() => {
  while (running.length > 0) running.pop()?.stop();
  while (servers.length > 0) servers.pop()?.stop();
});

async function boot(): Promise<Harness> {
  const app = await createChatApp({ env: {} });
  await app.ready;
  const server = Bun.serve({ port: 0, fetch: app.handler, idleTimeout: 30 });
  const harness: Harness = {
    app,
    base: `http://127.0.0.1:${server.port}`,
    stop: () => {
      server.stop(true);
      app.close();
    },
  };
  running.push(harness);
  return harness;
}

async function getJson<T = Json>(base: string, path: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: (await response.json()) as T };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const CHUNKS = [
  "First chunk: the Aurora supply contract runs to December 2026.",
  "Second chunk: availability is 99.95% measured monthly.",
  "Third chunk: service credits are capped at 30% of the monthly fee.",
];
const MULTI_URI = "upload://docs/aurora-contract.md";

describe("demo server evidence assembly", () => {
  test("GET /api/evidence/:id reassembles every chunk in chunk order", async () => {
    const { app, base } = await boot();
    const ids: string[] = [];
    // Insert out of order: metadata.chunkIndex must drive reading order.
    for (const position of [2, 0, 1]) {
      const record = await app.engine.recordEvidence(
        {
          scopeId: TEAM_SCOPE,
          content: CHUNKS[position] as string,
          sourceUri: MULTI_URI,
          sourceClass: "document",
          metadata: { title: "aurora-contract.md", chunkIndex: position },
        },
        app.sessionPrincipal,
      );
      ids[position] = record.id;
    }

    const { status, body } = await getJson(
      base,
      `/api/evidence/${ids[1]}?q=${encodeURIComponent("AVAILABILITY IS 99.95%")}`,
    );
    expect(status).toBe(200);
    expect(body.chunkCount).toBe(3);
    expect(body.chunks.map((chunk: Json) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(body.chunks.map((chunk: Json) => chunk.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect(body.chunks.map((chunk: Json) => chunk.isMatch)).toEqual([false, true, false]);
    expect(body.chunks.map((chunk: Json) => chunk.content)).toEqual(CHUNKS);
    expect(body.matchedChunkId).toBe(ids[1]);
    expect(body.matchedChunkIndex).toBe(1);
    expect(body.matchedContent).toBe(CHUNKS[1]);
    expect(body.fullContent).toContain("First chunk");
    expect(body.fullContent).toContain("Third chunk");
    expect(body.fullContent).toBe(CHUNKS.join("\n\n"));
    // Verbatim, case-insensitive match returns the exact slice of the content.
    expect(body.matchedQuote).toBe("availability is 99.95%");
  });

  test("chunks without metadata fall back to seq order, and a lone chunk stays single", async () => {
    const { app, base } = await boot();
    const uri = `upload://docs/seq-only-${Date.now()}.md`;
    const ids: string[] = [];
    for (const content of ["Seq one passage about ledgers.", "Seq two passage about audits.", "Seq three passage about close."]) {
      const record = await app.engine.recordEvidence(
        { scopeId: TEAM_SCOPE, content, sourceUri: uri, sourceClass: "document" },
        app.sessionPrincipal,
      );
      ids.push(record.id);
    }
    const multi = await getJson(base, `/api/evidence/${ids[1]}`);
    expect(multi.status).toBe(200);
    expect(multi.body.chunks.map((chunk: Json) => chunk.id)).toEqual(ids);
    expect(multi.body.matchedChunkIndex).toBe(1);

    const soloContent = "A lone baseline memo about the retry budget.";
    const solo = await app.engine.recordEvidence(
      {
        scopeId: TEAM_SCOPE,
        content: soloContent,
        sourceUri: `upload://docs/solo-${Date.now()}.md`,
        sourceClass: "document",
      },
      app.sessionPrincipal,
    );
    const single = await getJson(base, `/api/evidence/${solo.id}`);
    expect(single.status).toBe(200);
    expect(single.body.chunkCount).toBe(1);
    expect(single.body.chunks).toEqual([
      { id: solo.id, chunkIndex: 0, content: soloContent, isMatch: true },
    ]);
    expect(single.body.fullContent).toBe(soloContent);
    expect(single.body.matchedChunkId).toBe(solo.id);
    expect(single.body.matchedChunkIndex).toBe(0);
  });
});

describe("remote server evidence assembly", () => {
  test("GET /api/evidence/:id joins /v1/evidence/by-source into one document", async () => {
    const items = [
      {
        id: "ev_c1",
        scopeId: "scope:test",
        content: CHUNKS[1],
        sourceUri: MULTI_URI,
        sourceClass: "document",
        integrity: "verified_internal",
        status: "active",
        seq: 2,
        recordedAt: 2,
        contentHash: "hash_c1",
        metadata: { title: "aurora-contract.md", chunkIndex: 1 },
      },
      {
        id: "ev_c2",
        scopeId: "scope:test",
        content: CHUNKS[2],
        sourceUri: MULTI_URI,
        sourceClass: "document",
        integrity: "verified_internal",
        status: "active",
        seq: 3,
        recordedAt: 3,
        contentHash: "hash_c2",
        metadata: { title: "aurora-contract.md", chunkIndex: 2 },
      },
      {
        id: "ev_c0",
        scopeId: "scope:test",
        content: CHUNKS[0],
        sourceUri: MULTI_URI,
        sourceClass: "document",
        integrity: "verified_internal",
        status: "active",
        seq: 1,
        recordedAt: 1,
        contentHash: "hash_c0",
        metadata: { title: "aurora-contract.md", chunkIndex: 0 },
      },
    ];
    const cortex = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/evidence") {
          return jsonResponse({ success: true, evidence: items[0] });
        }
        if (url.pathname === "/v1/evidence/by-source") {
          expect(url.searchParams.get("scope")).toBe("scope:test");
          expect(url.searchParams.get("sourceUri")).toBe(MULTI_URI);
          expect(url.searchParams.get("limit")).toBe("500");
          // Deliberately shuffled: the proxy must sort into reading order.
          return jsonResponse({ success: true, scope: "scope:test", items: [items[1], items[2], items[0]] });
        }
        return jsonResponse({ error: { code: "route.not_found", message: url.pathname } }, 404);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });

    const handler = createRemoteChatHandler({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      defaultScopeId: "scope:test",
      env: {},
    });
    const response = await handler(
      new Request(`http://chat.local/api/evidence/ev_c1?q=${encodeURIComponent("AVAILABILITY IS 99.95%")}`),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.chunkCount).toBe(3);
    expect(body.chunks.map((chunk: Json) => chunk.id)).toEqual(["ev_c0", "ev_c1", "ev_c2"]);
    expect(body.chunks.map((chunk: Json) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(body.chunks.map((chunk: Json) => chunk.isMatch)).toEqual([false, true, false]);
    expect(body.matchedChunkId).toBe("ev_c1");
    expect(body.matchedChunkIndex).toBe(1);
    expect(body.fullContent).toBe(CHUNKS.join("\n\n"));
    expect(body.matchedContent).toBe(CHUNKS[1]);
    expect(body.matchedQuote).toBe("availability is 99.95%");
    expect(body.title).toBe("aurora-contract.md");
    expect(body.sourceUri).toBe(MULTI_URI);
  });

  test("a failing /v1/evidence/by-source degrades to the single cited chunk", async () => {
    const record = {
      id: "ev_solo",
      scopeId: "scope:test",
      content: "Solo memo: the failover region is Frankfurt.",
      sourceUri: "upload://docs/solo-remote.md",
      sourceClass: "document",
      integrity: "agent_derived",
      status: "active",
      seq: 1,
      recordedAt: 1,
      contentHash: "hash_solo",
      metadata: { title: "solo-remote.md" },
    };
    const cortex = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/evidence") return jsonResponse({ evidence: record });
        if (url.pathname === "/v1/evidence/by-source") {
          return jsonResponse({ error: { code: "internal", message: "boom" } }, 500);
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });

    const handler = createRemoteChatHandler({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      defaultScopeId: "scope:test",
      env: {},
    });
    const response = await handler(new Request("http://chat.local/api/evidence/ev_solo"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.chunkCount).toBe(1);
    expect(body.chunks).toEqual([
      { id: "ev_solo", chunkIndex: 0, content: record.content, isMatch: true },
    ]);
    expect(body.fullContent).toBe(record.content);
    expect(body.matchedChunkIndex).toBe(0);
  });
  test("forwards x-api-key to /v1/evidence and /v1/evidence/by-source", async () => {
    const record = {
      id: "ev_key",
      scopeId: "scope:test",
      content: "Keyed memo: the failover region is Frankfurt.",
      sourceUri: "upload://docs/keyed.md",
      sourceClass: "document",
      integrity: "agent_derived",
      status: "active",
      seq: 1,
      recordedAt: 1,
      contentHash: "hash_key",
      metadata: { title: "keyed.md" },
    };
    const seen: Array<{ path: string; key: string | null }> = [];
    const cortex = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, key: req.headers.get("x-api-key") });
        if (url.pathname === "/v1/evidence") return jsonResponse({ evidence: record });
        if (url.pathname === "/v1/evidence/by-source") {
          return jsonResponse({ success: true, items: [record] });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });

    const handler = createRemoteChatHandler({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      cortexApiKey: "secret-key",
      defaultScopeId: "scope:test",
      env: {},
    });
    const response = await handler(new Request("http://chat.local/api/evidence/ev_key"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.id).toBe("ev_key");

    const bySource = seen.find((call) => call.path === "/v1/evidence/by-source");
    expect(bySource).toBeDefined();
    expect(bySource!.key).toBe("secret-key");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((call) => call.key === "secret-key")).toBe(true);
  });
});

describe("researcher SourceRef provenance", () => {
  test("every emitted source carries content, quote, sourceUri and scopeId", async () => {
    const longBody =
      "Colborn Bell founded the Museum of Crypto Art and collected early on-chain art. ".repeat(18) +
      "The final sentence closes the long passage.";
    const recallItems = [
      {
        id: "ev_short",
        type: "evidence",
        scopeId: "scope:test",
        score: 0.92,
        content: "Colborn Bell founded the Museum of Crypto Art.",
        instruction: false,
        contentHash: "hash_short",
        integrity: "verified_internal",
        recordedAt: Date.UTC(2026, 0, 1),
        sourceUri: "upload://documents/short.md",
      },
      {
        id: "ev_long",
        type: "evidence",
        scopeId: "scope:test",
        score: 0.9,
        content: longBody,
        instruction: false,
        contentHash: "hash_long",
        integrity: "verified_internal",
        recordedAt: Date.UTC(2026, 0, 2),
        sourceUri: "upload://documents/long.md",
      },
    ];
    const cortex = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/recall") {
          await req.text();
          return jsonResponse({ status: "ok", items: recallItems });
        }
        if (url.pathname === "/v1/graph/entity") {
          return jsonResponse({ matches: [], documents: [], evidence: [] });
        }
        return jsonResponse({}, 200);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });

    const frames: Json[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      scopeId: "scope:test",
      scopeName: "Test Scope",
      query: "Who founded the Museum of Crypto Art?",
      mode: "chat",
      history: [],
      env: {},
    })) {
      frames.push(frame as Json);
    }
    const sourceFrame = frames.find((frame) => frame.sources);
    expect(sourceFrame).toBeDefined();
    const sources = sourceFrame!.sources as Json[];
    expect(sources.length).toBeGreaterThanOrEqual(2);
    for (const source of sources) {
      expect(typeof source.content).toBe("string");
      expect(source.content.length).toBeGreaterThan(0);
      expect(typeof source.quote).toBe("string");
      expect(source.quote.length).toBeGreaterThan(0);
      expect(source.content.includes(source.quote)).toBe(true);
      expect(source.sourceUri).toMatch(/^upload:\/\//u);
      expect(source.scopeId).toBe("scope:test");
      expect(source.title.length).toBeGreaterThan(0);
    }
    const long = sources.find((source) => source.id === "ev_long");
    expect(long).toBeDefined();
    // Huge chunks are quoted at a safe, readable length — never the whole blob.
    expect((long!.quote as string).length).toBeLessThanOrEqual(600);
  });
});

describe("remote why() evidence hydration", () => {
  test("GET /api/why/:id hydrates evidence[parentId] from /v1/evidence", async () => {
    const record = {
      id: "ev_why",
      scopeId: "scope:test",
      content: "The why edge quote lives here.",
      sourceUri: "upload://docs/why.md",
      contentHash: "hash_why",
      status: "active",
      metadata: { title: "why.md" },
    };
    const why = {
      claimKey: "why.belief",
      standing: "accepted",
      derivedFrom: [
        {
          parentType: "belief",
          parentId: "belief_parent",
          edgeStrength: "strict",
          active: true,
          node: {
            claimKey: "why.parent",
            standing: "accepted",
            derivedFrom: [
              {
                parentType: "evidence",
                parentId: "ev_why",
                edgeStrength: "strict",
                active: true,
                evidence: { quoteVerified: true },
              },
            ],
          },
        },
        // Repeated at the top level: hydration must dedupe.
        { parentType: "evidence", parentId: "ev_why", edgeStrength: "strict", active: true },
      ],
    };
    const evidenceRequests: string[] = [];
    const cortex = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/graph") return jsonResponse({ why, contested: [] });
        if (url.pathname === "/v1/evidence") {
          evidenceRequests.push(url.searchParams.get("id") ?? "");
          return jsonResponse({ evidence: record });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });

    const handler = createRemoteChatHandler({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      defaultScopeId: "scope:test",
      env: {},
    });
    const response = await handler(new Request("http://chat.local/api/why/belief_1?scope=scope:test"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(evidenceRequests.filter((id) => id === "ev_why").length).toBe(1);
    expect(body.evidence.ev_why).toEqual({
      content: record.content,
      title: "why.md",
      contentHash: "hash_why",
      sourceUri: "upload://docs/why.md",
    });
  });

  test("a failed evidence hydration degrades to an empty map, not a failed why()", async () => {
    const cortex = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/graph") {
          return jsonResponse({
            why: {
              claimKey: "why.belief",
              standing: "accepted",
              derivedFrom: [{ parentType: "evidence", parentId: "ev_missing" }],
            },
          });
        }
        if (url.pathname === "/v1/evidence") return jsonResponse({ error: { message: "boom" } }, 500);
        return jsonResponse({}, 404);
      },
    });
    servers.push({ stop: () => cortex.stop(true) });
    const handler = createRemoteChatHandler({
      cortexUrl: `http://127.0.0.1:${cortex.port}`,
      defaultScopeId: "scope:test",
      env: {},
    });
    const response = await handler(new Request("http://chat.local/api/why/belief_1"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.evidence).toEqual({});
  });
});

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

describe("remote why() navigation", () => {
  test("a why() edge without a quote never sends the chat question as ?q=", async () => {
    const dom = createFakeDom();
    dom.setFetch((url) => {
      if (url.includes("/api/why/belief_1")) {
        return {
          kind: "belief",
          belief: {
            id: "belief_1",
            scopeId: "scope:test",
            claimKey: "why.belief",
            content: "Because the memo says so.",
            standing: "accepted",
            integrity: "verified_internal",
            kind_: "fact",
            authorPrincipalId: "human:test",
            recordedAt: 1,
            contentHash: "hash_belief",
            citations: [],
          },
          why: {
            claimKey: "why.belief",
            standing: "accepted",
            derivedFrom: [
              { parentType: "evidence", parentId: "ev_why", edgeStrength: "strict", active: true },
            ],
          },
          depth: 1,
          contested: [],
          evidence: {},
        };
      }
      if (url.includes("/api/evidence/ev_why")) {
        return {
          kind: "evidence",
          id: "ev_why",
          scopeId: "scope:test",
          title: "why.md",
          content: "The why edge quote lives here.",
          contentHash: "hash_why",
          sourceUri: "upload://docs/why.md",
          sourceClass: "document",
          integrity: "verified_internal",
          status: "active",
          recordedAt: 1,
          quotes: [],
          citingBeliefs: [],
          contestedAlternatives: [],
          chunks: [
            {
              id: "ev_why",
              chunkIndex: 0,
              content: "The why edge quote lives here.",
              isMatch: true,
            },
          ],
          fullContent: "The why edge quote lives here.",
          matchedChunkId: "ev_why",
          matchedChunkIndex: 0,
          chunkCount: 1,
          matchedContent: "The why edge quote lives here.",
          matchedQuote: "",
        };
      }
      return {};
    });

    const state = dom.hooks.state;
    state.lastQuestion = "a totally unrelated chat question";
    dom.hooks.openSource({ type: "belief", id: "belief_1", title: "why.belief" });
    await flush();

    const body = dom.nodeById("inspector-body") as FakeNode;
    const edgeRow = collect(body, byClass("why-row")).find(
      (node) => node.tagName === "button" && node.getAttribute("data-edge") !== null,
    );
    expect(edgeRow).toBeDefined();
    edgeRow!.dispatch("click");
    await flush();

    const evidenceCalls = dom.fetchCalls.filter((url) => url.includes("/api/evidence/ev_why"));
    expect(evidenceCalls.length).toBe(1);
    expect(evidenceCalls[0]!.endsWith("?q=")).toBe(true);
    expect(evidenceCalls[0]).not.toContain("unrelated");
  });
});

