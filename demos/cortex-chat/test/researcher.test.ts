/**
 * Hermetic tests for the multi-turn Researcher + Streaming Writer.
 *
 * Two real loopback HTTP servers stand in for the Cortex daemon and an
 * OpenAI-compatible LLM. No keys, no disk, no network beyond 127.0.0.1.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  cleanSourceTitle,
  isUsablePassage,
  runRemoteResearch,
  selectDiverseSources,
  type EvidenceEntry,
  type HistoryMessage,
} from "../src/researcher.ts";
import { createRemoteChatHandler } from "../src/remote-server.ts";

type Frame = Record<string, any>;
type Json = Record<string, any>;

const TRANSCRIPT_URI = "upload://documents (1)/interviews/colborn-bell-transcript.md";
const FORTUNE_URI = "upload://documents (1)/fortune.com (7).md";
const NFTMAG_URI = "upload://documents (1)/www.thenftmag.io.md";
const MEDIUM_URI = "upload://documents (1)/annaseaman.medium.com.md";
const BROKEN_URI = "upload://documents (1)/broken-scan.pdf";

const CID_MARKER = "0451 6789 0123";
const CID_SOUP =
  "0451 6789 0123 4567 8901 2345 6789 0123 (cid:0451) 2299 8811 7766 5544 3322 1100 9988 7766 5544 3322 1100 9988 7766 5544";

const TRANSCRIPT_BODY =
  "Colborn Bell is the founder of the Museum of Crypto Art and one of the earliest serious collectors of NFT art. He started collecting CryptoPunks in 2017 and later built a museum-grade collection that anchors the scene.";
const TRANSCRIPT_SECOND =
  "In interviews Colborn Bell describes the Museum of Crypto Art as a public good, a place where early digital works are preserved and shown together rather than sold one by one to the highest bidder.";
const TRANSCRIPT_THIRD =
  "The transcript records Colborn Bell talking about the community around the museum, the artists he collected early (XCOPY, Coldie, Pak) and how the collection grew through relationships rather than auctions.";
const TRANSCRIPT_FOURTH =
  "A later segment of the transcript returns to Colborn Bell and the museum's curatorial line: physical shows, community grants and a long-term plan to keep early NFT art visible to new audiences.";

const FORTUNE_BODY =
  "Fortune profiles Colborn Bell as a collector who helped legitimize NFT art, describing how the Museum of Crypto Art grew from a personal collection into an institution with exhibitions and public programming.";
const NFTMAG_BODY =
  "The NFT Magazine interview with Colborn Bell covers the museum's collecting philosophy, the works he values most, and why he believes early on-chain art belongs in a permanent collection.";
const MEDIUM_BODY =
  "Anna Seaman writes that Colborn Bell assembled one of the strongest early collections of crypto art, and quotes him on the importance of provenance, artists and community.";

interface Harness {
  url: string;
  stop: () => void;
}

const running: Harness[] = [];

afterEach(() => {
  while (running.length > 0) running.pop()?.stop();
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

function recallItem(
  id: string,
  sourceUri: string,
  content: string,
  score = 0.8,
): Json {
  return {
    id,
    type: "evidence",
    scopeId: "scope:test",
    score,
    content,
    instruction: false,
    contentHash: `hash_${id}`,
    integrity: "verified_internal",
    recordedAt: Date.UTC(2026, 0, 1),
    sourceUri,
  };
}

const RECALL_ITEMS: Json[] = [
  recallItem("ev_t1", TRANSCRIPT_URI, TRANSCRIPT_BODY, 0.92),
  recallItem("ev_t2", TRANSCRIPT_URI, TRANSCRIPT_SECOND, 0.88),
  recallItem("ev_t3", TRANSCRIPT_URI, TRANSCRIPT_THIRD, 0.84),
  recallItem("ev_t4", TRANSCRIPT_URI, TRANSCRIPT_FOURTH, 0.8),
  recallItem("ev_f1", FORTUNE_URI, FORTUNE_BODY, 0.79),
  recallItem("ev_n1", NFTMAG_URI, NFTMAG_BODY, 0.74),
  recallItem("ev_m1", MEDIUM_URI, MEDIUM_BODY, 0.7),
  recallItem("ev_cid", BROKEN_URI, CID_SOUP, 0.99),
  recallItem("ev_stub", TRANSCRIPT_URI, "---", 0.6),
];

const ENTITY_DESCRIPTION =
  "Founder and director of the Museum of Crypto Art, and an early collector of on-chain art.";
const COMMUNITY_SUMMARY =
  "A close-knit scene of early crypto-art collectors, artists and curators. Colborn Bell and the Museum of Crypto Art sit at its centre, alongside artists such as XCOPY. The community grew through relationships, residencies and physical shows rather than auctions.";

const BELIEF_ITEM: Json = {
  id: "belief_moca",
  type: "belief",
  scopeId: "scope:test",
  score: 0.9,
  content: "Colborn Bell founded the Museum of Crypto Art.",
  instruction: false,
  contentHash: "hash_belief_moca",
  integrity: "verified_internal",
  recordedAt: Date.UTC(2026, 0, 1),
  standing: "corroborated",
  claimKey: "moca.founder",
};

async function startMockCortex(
  options: { recallItems?: Json[] } = {},
): Promise<Harness & {
  recallQueries: string[];
  entityQueries: string[];
  bySourceCalls: string[];
  communityQueries: string[];
}> {
  const seen = {
    recallQueries: [] as string[],
    entityQueries: [] as string[],
    bySourceCalls: [] as string[],
    communityQueries: [] as string[],
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/scopes/stats") {
        return jsonResponse({
          success: true,
          scopes: [
            {
              id: "scope:test",
              name: "Test Scope",
              kind: "team",
              counts: { evidence: 9, beliefs: 0, contested: 0 },
            },
          ],
        });
      }
      if (url.pathname === "/v1/recall" && req.method === "POST") {
        const body = (await req.json()) as Json;
        seen.recallQueries.push(String(body.query ?? ""));
        return jsonResponse({ status: "ok", items: options.recallItems ?? RECALL_ITEMS });
      }
      if (url.pathname === "/v1/graph/entity") {
        const q = url.searchParams.get("q") ?? "";
        seen.entityQueries.push(q);
        return jsonResponse({
          matches: [
            {
              id: "ent_colborn",
              name: "Colborn Bell",
              kind: "Person",
              description: ENTITY_DESCRIPTION,
              aliases: ["MOCA"],
              neighbors: [
                {
                  id: "ent_moca",
                  name: "Museum of Crypto Art",
                  weight: 0.82,
                  predicate: "FOUNDED",
                  description: "Co-founded MOCA in 2020.",
                },
                {
                  id: "ent_punks",
                  name: "CryptoPunks",
                  weight: 0.61,
                  predicate: "COLLECTED",
                  description: "Began collecting CryptoPunks in 2017.",
                },
              ],
            },
          ],
          documents: [
            { sourceUri: TRANSCRIPT_URI, evidenceCount: 4 },
            { sourceUri: FORTUNE_URI, evidenceCount: 1 },
          ],
          evidence: [
            recallItem("ev_ent1", TRANSCRIPT_URI, TRANSCRIPT_SECOND.replace("interviews", "entity graph"), 0.87),
          ],
        });
      }
      if (url.pathname === "/v1/evidence/by-source") {
        const sourceUri = url.searchParams.get("sourceUri") ?? "";
        seen.bySourceCalls.push(sourceUri);
        return jsonResponse({
          success: true,
          scope: "scope:test",
          sourceUri,
          items: [
            recallItem("ev_t1", TRANSCRIPT_URI, TRANSCRIPT_BODY, 0.92),
            recallItem("ev_t2", TRANSCRIPT_URI, TRANSCRIPT_SECOND, 0.88),
            recallItem("ev_t3", TRANSCRIPT_URI, TRANSCRIPT_THIRD, 0.84),
            recallItem("ev_short", TRANSCRIPT_URI, "Colborn Bell collects art.", 0.5),
            recallItem("ev_cid", BROKEN_URI, CID_SOUP, 0.99),
          ],
        });
      }
      if (url.pathname === "/v1/graph/communities/search") {
        seen.communityQueries.push(url.searchParams.get("q") ?? "");
        return jsonResponse({
          success: true,
          matches: [
            {
              id: "community:nft-art",
              label: "NFT art collecting",
              size: 12,
              summary: COMMUNITY_SUMMARY,
              entityNames: ["Colborn Bell", "Museum of Crypto Art", "XCOPY"],
            },
          ],
        });
      }
      return jsonResponse({ error: { code: "route.not_found", message: url.pathname } });
    },
  });
  const harness: Harness & typeof seen = {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    ...seen,
  };
  running.push(harness);
  return harness;
}

async function startMockLlm(): Promise<Harness & {
  researchRequests: Json[];
  writerRequests: Json[];
}> {
  const researchRequests: Json[] = [];
  const writerRequests: Json[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/chat/completions" || req.method !== "POST") {
        return jsonResponse({ error: "not found" });
      }
      const body = (await req.json()) as Json;
      const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
      const hasTools = Array.isArray(body.tools);
      if (hasTools) {
        researchRequests.push(body);
        const usedTool = messages.some((message) => message.role === "tool");
        const call = (name: string, args: Json) => ({
          id: `call_${name}_${Math.random().toString(16).slice(2)}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        });
        const toolCalls = usedTool
          ? [
              call("read_document", {
                source_uri: TRANSCRIPT_URI,
                focus: "Colborn Bell career museum collecting",
              }),
              call("done", { summary: "Colborn Bell: founder of MoCA, early NFT collector." }),
            ]
          : [
              call("entity_lookup", { names: ["Colborn Bell"] }),
              call("knowledge_search", {
                queries: ["Colborn Bell", "Museum of Crypto Art collecting"],
              }),
              call("community_search", { query: "NFT art collecting scene" }),
            ];
        return jsonResponse({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: usedTool ? "I have enough evidence." : "Resolving “him” to Colborn Bell.",
                tool_calls: toolCalls,
              },
            },
          ],
        });
      }
      writerRequests.push(body);
      if (body.stream === true && body.model !== "test-model-json") {
        const chunks = [
          "**Colborn Bell** is the founder of the Museum of Crypto Art",
          " and one of the earliest serious NFT art collectors. [1]",
          " His collection grew through relationships with early artists. [2][3]",
        ];
        const sse = chunks
          .map((chunk) => `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`)
          .join("");
        return new Response(`${sse}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({
        choices: [{ message: { role: "assistant", content: "Non-streaming writer answer. [1]" } }],
      });
    },
  });
  const harness: Harness & {
    researchRequests: Json[];
    writerRequests: Json[];
  } = {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    researchRequests,
    writerRequests,
  };
  running.push(harness);
  return harness;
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

const TURN_ONE_HISTORY: HistoryMessage[] = [
  { role: "user", content: "Who is Colborn Bell?" },
  {
    role: "assistant",
    content:
      "Colborn Bell is the founder of the Museum of Crypto Art and an early NFT art collector. [1]",
  },
];

describe("researcher source hygiene", () => {
  test("cleanSourceTitle strips URI schemes and folder noise", () => {
    expect(cleanSourceTitle("upload://documents (1)/fortune.com (7).md")).toBe(
      "fortune.com (7).md",
    );
    expect(cleanSourceTitle("upload://documents (1)/www.thenftmag.io.md")).toBe(
      "www.thenftmag.io.md",
    );
    expect(cleanSourceTitle("github://org/repo/docs/annaseaman.medium.com.md")).toBe(
      "annaseaman.medium.com.md",
    );
    expect(cleanSourceTitle(undefined, "---\n\nH1 > H2\n\nReal prose line")).toBe("Real prose line");
  });

  test("isUsablePassage rejects separators, images and CID soup", () => {
    expect(isUsablePassage("---")).toBe(false);
    expect(isUsablePassage("![](image.png)")).toBe(false);
    expect(isUsablePassage(CID_SOUP)).toBe(false);
    expect(isUsablePassage(TRANSCRIPT_BODY)).toBe(true);
  });

  test("selectDiverseSources caps per-source chunks and total sources", () => {
    const entries: EvidenceEntry[] = Array.from({ length: 8 }, (_, index) => ({
      id: `t${index}`,
      title: "transcript.md",
      content: `Transcript chunk ${index} with plenty of prose about the subject.`,
      score: 0.9,
      boost: 1,
      order: index,
      via: "test",
      integrity: "verified_internal",
      contentHash: "",
      recordedAt: Date.now(),
      sourceUri: TRANSCRIPT_URI,
    }));
    entries.push(
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `f${index}`,
        title: `article-${index}.md`,
        content: `Article ${index} with independent prose about the subject.`,
        score: 0.5,
        boost: 1,
        order: 20 + index,
        via: "test",
        integrity: "verified_internal",
        contentHash: "",
        recordedAt: Date.now(),
        sourceUri: `upload://articles/article-${index}.md`,
      })),
    );
    const chat = selectDiverseSources(entries, "chat");
    expect(chat.filter((entry) => entry.sourceUri === TRANSCRIPT_URI).length).toBe(2);
    expect(chat.length).toBeLessThanOrEqual(10);
    const deep = selectDiverseSources(entries, "deep");
    expect(deep.filter((entry) => entry.sourceUri === TRANSCRIPT_URI).length).toBe(3);
    expect(deep.length).toBeLessThanOrEqual(18);
  });
});

describe("multi-turn researcher + writer", () => {
  test("resolves “him” from history, runs the tool loop and streams writer tokens", async () => {
    const cortex = await startMockCortex();
    const llm = await startMockLlm();
    const handler = createRemoteChatHandler({
      cortexUrl: cortex.url,
      defaultScopeId: "scope:test",
      env: {
        CORTEX_CHAT_BASE_URL: llm.url,
        CORTEX_CHAT_API_KEY: "test-key",
        CORTEX_CHAT_MODEL: "test-model",
      },
    });
    const response = await handler(
      new Request("http://chat.local/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "tell me everything you know about him",
          scopeId: "scope:test",
          mode: "chat",
          history: TURN_ONE_HISTORY,
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const frames = await readSse(response);
    const content = frames.map((frame) => frame.content ?? "").join("");

    // The researcher LLM received the full conversation history.
    expect(llm.researchRequests.length).toBeGreaterThan(0);
    const first = llm.researchRequests[0]!;
    const firstMessages = first.messages as Json[];
    expect(
      firstMessages.some(
        (message) => message.role === "user" && String(message.content).includes("Colborn Bell"),
      ),
    ).toBe(true);

    // Every researcher tool ran and reported a tool_call frame.
    const tools = frames.filter((frame) => frame.tool_call).map((frame) => frame.tool_call.tool);
    for (const expected of ["entity_lookup", "knowledge_search", "read_document", "done"]) {
      expect(tools).toContain(expected);
    }
    expect(cortex.recallQueries.length).toBeGreaterThan(0);
    expect(cortex.entityQueries).toContain("Colborn Bell");
    expect(cortex.bySourceCalls).toContain(TRANSCRIPT_URI);

    // Sources carry clean filenames, never folder prefixes.
    const sourceFrame = frames.find((frame) => frame.sources);
    expect(sourceFrame).toBeDefined();
    const sources = sourceFrame!.sources as Json[];
    const titles = sources.map((source) => String(source.title));
    expect(titles).toContain("fortune.com (7).md");
    expect(titles).toContain("www.thenftmag.io.md");
    for (const title of titles) {
      expect(title).not.toContain("upload://");
      expect(title).not.toContain("documents (1)");
    }
    // One transcript never occupies the whole citation list.
    expect(
      sources.filter((source) => source.sourceUri === TRANSCRIPT_URI).length,
    ).toBeLessThanOrEqual(2);
    expect(sources.length).toBeLessThanOrEqual(10);

    // Garbled CID PDF soup never reaches the writer or the chips.
    expect(
      sources.some((source) => String(source.content).includes(CID_MARKER)),
    ).toBe(false);
    expect(titles).not.toContain("broken-scan.pdf");
    expect(llm.writerRequests.length).toBe(1);
    const writerRequest = llm.writerRequests[0]!;
    const writerContent = String((writerRequest.messages as Json[]).at(-1)?.content ?? "");
    expect(writerContent).not.toContain(CID_MARKER);
    expect(writerContent).toContain("=== Evidence ===");
    expect(writerContent).toContain("[1] Source: ");
    expect(writerContent).toContain("=== Entity Graph Context ===");
    expect(writerContent).toContain("Museum of Crypto Art");
    expect(writerRequest.stream).toBe(true);

    // Tier-D enrichment reaches the researcher tool loop deterministically.
    expect(llm.researchRequests.length).toBeGreaterThanOrEqual(2);
    const toolText = (llm.researchRequests[1]!.messages as Json[])
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content))
      .join("\n");
    expect(toolText).toContain("Entity match: Colborn Bell [Person]");
    expect(toolText).toContain("aliases: MOCA");
    expect(toolText).toContain("--[FOUNDED]--> Museum of Crypto Art");
    expect(toolText).toContain("NFT art collecting");
    expect(toolText).toContain(COMMUNITY_SUMMARY.slice(0, 40));

    // ... and the Streaming Writer receives rich graph + community blocks.
    expect(writerContent).toContain("=== Knowledge Graph Context ===");
    expect(writerContent).toContain("[Person]");
    expect(writerContent).toContain("aliases: MOCA");
    expect(writerContent).toContain("FOUNDED");
    expect(writerContent).toContain(ENTITY_DESCRIPTION.slice(0, 40));
    expect(writerContent).toContain("=== Thematic Communities ===");
    expect(writerContent).toContain(COMMUNITY_SUMMARY.slice(0, 40));
    const knowledgeBlock = writerContent.slice(
      writerContent.indexOf("=== Knowledge Graph Context ==="),
      writerContent.indexOf("=== Entity Graph Context ==="),
    );
    expect(knowledgeBlock.length).toBeLessThanOrEqual(2_401);
    const communityBlock = writerContent.slice(
      writerContent.indexOf("=== Thematic Communities ==="),
      writerContent.indexOf("=== Evidence ==="),
    );
    expect(communityBlock.length).toBeLessThanOrEqual(1_601);

    // Writer tokens streamed as content frames with inline citations.
    const contentFrames = frames.filter((frame) => typeof frame.content === "string");
    expect(contentFrames.length).toBeGreaterThan(1);
    expect(content).toContain("Colborn Bell");
    expect(content).toContain("[1]");
    const done = frames[frames.length - 1]!.done;
    expect(done.mode).toBe("remote");
    expect(done.requestId).toMatch(/^req_/u);
  });

  test("zero-key fallback resolves the pronoun, recalls and cites extractively", async () => {
    const cortex = await startMockCortex();
    const frames: Frame[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: cortex.url,
      scopeId: "scope:test",
      scopeName: "Test Scope",
      query: "tell me everything you know about him",
      mode: "deep",
      history: TURN_ONE_HISTORY,
      env: {},
    })) {
      frames.push(frame as Frame);
    }
    const content = frames.map((frame) => frame.content ?? "").join("");
    const tools = frames.filter((frame) => frame.tool_call).map((frame) => frame.tool_call.tool);
    expect(tools).toContain("knowledge_search");
    expect(tools).toContain("entity_lookup");

    // Coreference: the recall query carries the subject from turn one.
    expect(
      cortex.recallQueries.some((query) => query.includes("Colborn Bell")),
    ).toBe(true);
    expect(cortex.entityQueries.some((query) => query.includes("Colborn Bell"))).toBe(true);

    const sourceFrame = frames.find((frame) => frame.sources);
    expect(sourceFrame).toBeDefined();
    expect((sourceFrame!.sources as Json[]).length).toBeGreaterThan(0);
    expect(content).toContain("[1]");
    expect(content).toContain("fortune.com (7).md");
    const last = frames[frames.length - 1]!;
    expect(last.done.mode).toBe("remote");
    expect(last.done.nothingKnown).toBeUndefined();
  });

  test("recalled beliefs keep type and standing on emitted sources", async () => {
    const cortex = await startMockCortex({
      recallItems: [...RECALL_ITEMS, BELIEF_ITEM],
    });
    const frames: Frame[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: cortex.url,
      scopeId: "scope:test",
      scopeName: "Test Scope",
      query: "Who founded the Museum of Crypto Art?",
      mode: "deep",
      history: [],
      env: {},
    })) {
      frames.push(frame as Frame);
    }
    const sourceFrame = frames.find((frame) => frame.sources);
    expect(sourceFrame).toBeDefined();
    const sources = sourceFrame!.sources as Json[];
    const belief = sources.find((source) => source.id === "belief_moca");
    expect(belief).toBeDefined();
    expect(belief!.type).toBe("belief");
    expect(belief!.standing).toBe("corroborated");
    expect(belief!.claimKey).toBe("moca.founder");
    const trace = frames.find((frame) => frame.cortex_trace)!.cortex_trace;
    expect(trace.beliefCount).toBeGreaterThanOrEqual(1);
    expect(trace.evidenceCount).toBeGreaterThanOrEqual(1);
  });

  test("writer gracefully chunks a non-streaming JSON reply", async () => {
    const cortex = await startMockCortex();
    const llm = await startMockLlm();
    const frames: Frame[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: cortex.url,
      cortexApiKey: "daemon-key",
      scopeId: "scope:test",
      scopeName: "Test Scope",
      query: "Colborn Bell and his collecting",
      mode: "deep",
      history: [],
      env: {
        CORTEX_CHAT_BASE_URL: llm.url,
        CORTEX_CHAT_API_KEY: "test-key",
        CORTEX_CHAT_MODEL: "test-model-json",
      },
    })) {
      frames.push(frame as Frame);
    }
    const content = frames.map((frame) => frame.content ?? "").join("");
    expect(content).toContain("Non-streaming writer answer");
    expect(frames.filter((frame) => typeof frame.content === "string").length).toBeGreaterThan(1);
    expect(frames[frames.length - 1]!.done.mode).toBe("remote");
  });

  test("history parsing in the handler caps and validates entries", async () => {
    const cortex = await startMockCortex();
    const llm = await startMockLlm();
    const handler = createRemoteChatHandler({
      cortexUrl: cortex.url,
      defaultScopeId: "scope:test",
      env: {
        CORTEX_CHAT_BASE_URL: llm.url,
        CORTEX_CHAT_API_KEY: "test-key",
        CORTEX_CHAT_MODEL: "test-model",
      },
    });
    const history = [
      { role: "system", content: "should be dropped" },
      { role: "user", content: "" },
      ...Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `turn ${index} about Colborn Bell`,
      })),
    ];
    const response = await handler(
      new Request("http://chat.local/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "and his museum?",
          scopeId: "scope:test",
          mode: "chat",
          history,
        }),
      }),
    );
    expect(response.status).toBe(200);
    await readSse(response);
    const messages = llm.researchRequests[0]!.messages as Json[];
    const conversation = messages.filter((message) => message.role !== "system");
    // system prompt + at most 12 history + the new question.
    expect(conversation.length).toBeLessThanOrEqual(13);
    expect(conversation.some((message) => message.role === "system")).toBe(false);
    for (const message of conversation.slice(0, -1)) {
      expect(["user", "assistant", "tool"]).toContain(message.role);
    }
  });
});
