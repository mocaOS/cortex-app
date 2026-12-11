/**
 * Wave 38.1 P1 — Venice Mode core.
 *
 * Four contracts, each pinned at the seam that would silently regress:
 *
 *  1. Venice catalogue embedding ids (`text-embedding-qwen3-8b`,
 *     `text-embedding-qwen3-0-6b`) are qwen3 *text* embedders and receive the
 *     asymmetric `Instruct: ...\nQuery:` prefix; the `-vl-` multimodal models
 *     keep `"none"`.
 *  2. `CORTEX_EMBEDDING_DIM` becomes a real Matryoshka request (`dimensions`),
 *     with a remembered one-shot fallback on a fixed-width server that answers
 *     HTTP 400/422 blaming `dimensions`.
 *  3. Venice chat endpoints reject `chat_template_kwargs` and inject a persona
 *     system prompt by default, so both the decomposer and the recognition
 *     filter send `venice_parameters: { include_venice_system_prompt: false }`
 *     plus `reasoning_effort: "none"` and never the vLLM knob; a self-hosted
 *     loopback endpoint keeps its byte-identical old body.
 *  4. Venice Mode fusion: a calibrated dense embedder (minCosine defined) plus
 *     the *built-in CPU* reranker must let an 8B neural paraphrase beat three
 *     exact-keyword distractors on rank #1. The pre-fix `CPU_SIMPLE_*` profile
 *     let the lexical CPU rerank outvote the calibrated cosine.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  HttpOpenAIEmbedder,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  HttpQueryDecomposer,
  isVeniceEndpointUrl,
} from "../src/decompose.ts";
import {
  detectEmbedderFamily,
  formatQueryForEmbedder,
} from "../src/query-prefix.ts";
import { HttpRecognitionFilter, type CandidateFact } from "../src/recognition-filter.ts";

const NOW = 1_700_000_000_000;

/** Parsed request bodies recorded by a scripted fetch. */
interface RecordedCall {
  url: string;
  body: Record<string, unknown>;
}

function recordFetch(
  respond: (body: Record<string, unknown>, callIndex: number) => Response,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    return respond(body, calls.length - 1);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// 1. Venice catalogue embedding ids
// ---------------------------------------------------------------------------

describe("Wave 38.1 Venice query prefix", () => {
  test("Venice text-embedding-qwen3 ids are the qwen3 family", () => {
    expect(detectEmbedderFamily("text-embedding-qwen3-8b")).toBe("qwen3");
    expect(detectEmbedderFamily("text-embedding-qwen3-0-6b")).toBe("qwen3");
    expect(detectEmbedderFamily("text-embedding-qwen3-8b@2048")).toBe("qwen3");

    const formatted = formatQueryForEmbedder("hello", "text-embedding-qwen3-8b");
    expect(formatted.startsWith("Instruct: Given a web search query")).toBe(true);
    expect(formatted).toContain("\nQuery: hello");

    // Idempotent: a query already carrying its family prefix is untouched.
    expect(formatQueryForEmbedder(formatted, "text-embedding-qwen3-0-6b")).toBe(formatted);
  });

  test("multimodal -vl- embedders stay unprefixed", () => {
    expect(detectEmbedderFamily("qwen3-vl-embedding-2b")).toBe("none");
    expect(formatQueryForEmbedder("hello", "qwen3-vl-embedding-2b")).toBe("hello");
  });
});

// ---------------------------------------------------------------------------
// 2. Matryoshka dimensions + fixed-width fallback
// ---------------------------------------------------------------------------

function embeddingVector(dim: number, seed = 0.1): number[] {
  return Array.from({ length: dim }, (_, index) => Math.sin(index * seed) + 0.5);
}

describe("Wave 38.1 CORTEX_EMBEDDING_DIM Matryoshka request", () => {
  test("sendDimensions requests the operator width and keeps it", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse({ data: [{ index: 0, embedding: embeddingVector(2048) }] }),
    );
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "text-embedding-qwen3-8b",
      dim: 2048,
      sendDimensions: true,
      fetch: fetchImpl,
    });

    const vector = await embedder.embed("hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.dimensions).toBe(2048);
    expect(vector.length).toBe(2048);
    expect(embedder.dim).toBe(2048);
  });

  test("a fixed-width server rejecting dimensions is retried once and remembered", async () => {
    // vLLM-style endpoint: `dimensions` present => HTTP 400 blaming the field.
    const { fetchImpl, calls } = recordFetch((body) =>
      body.dimensions === undefined
        ? jsonResponse({ data: [{ index: 0, embedding: embeddingVector(2048, 0.2) }] })
        : jsonResponse(
            { error: { message: "unknown field: dimensions is not supported" } },
            400,
          ),
    );
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "qwen3-vl-embedding-2b",
      dim: 2048,
      sendDimensions: true,
      fetch: fetchImpl,
    });

    const first = await embedder.embed("hello");
    expect(first.length).toBe(2048);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.dimensions).toBe(2048);
    expect("dimensions" in calls[1]!.body).toBe(false);

    // Remembered: later batches skip the failed round-trip entirely.
    const second = await embedder.embed("again");
    expect(second.length).toBe(2048);
    expect(calls).toHaveLength(3);
    expect("dimensions" in calls[2]!.body).toBe(false);
  });

  test("a 400 that does not blame dimensions is not retried", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse({ error: { message: "bad model name" } }, 400),
    );
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "text-embedding-qwen3-8b",
      dim: 2048,
      sendDimensions: true,
      fetch: fetchImpl,
    });

    await expect(embedder.embed("hello")).rejects.toThrow(/HTTP 400/);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Venice chat-endpoint compatibility
// ---------------------------------------------------------------------------

const VENICE_BASE = "https://api.venice.ai/api/v1";
const LOCAL_BASE = "http://127.0.0.1:8000/v1";

function completion(content: string): unknown {
  return { choices: [{ message: { content } }] };
}

const FACTS: CandidateFact[] = [
  { id: "fact-a", text: "Alpha was directed by Alder in 1975." },
  { id: "fact-b", text: "Beta is an unrelated logistics bulletin." },
];

describe("Wave 38.1 isVeniceEndpointUrl", () => {
  test("matches only the Venice hosts and never throws", () => {
    expect(isVeniceEndpointUrl("https://api.venice.ai/api/v1")).toBe(true);
    expect(isVeniceEndpointUrl("https://api.venice.ai/api/v1/chat/completions")).toBe(true);
    expect(isVeniceEndpointUrl("https://private.venice.ai/v1")).toBe(true);
    expect(isVeniceEndpointUrl("HTTPS://API.VENICE.AI/api/v1")).toBe(true);
    expect(isVeniceEndpointUrl("http://127.0.0.1:8000/v1")).toBe(false);
    expect(isVeniceEndpointUrl("https://venice.ai.evil.example/v1")).toBe(false);
    expect(isVeniceEndpointUrl("https://evilvenice.ai/v1")).toBe(false);
    expect(isVeniceEndpointUrl("not a url")).toBe(false);
    expect(isVeniceEndpointUrl("")).toBe(false);
  });
});

describe("Wave 38.1 Venice decomposer wire", () => {
  test("sends venice_parameters + reasoning_effort and no chat_template_kwargs", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse(completion('{"sub_queries":["alpha","beta"],"synonyms":[]}')),
    );
    const decomposer = new HttpQueryDecomposer({
      baseUrl: VENICE_BASE,
      model: "deepseek-v4-1-flash-1017-uncensored",
      fetch: fetchImpl,
    });

    expect(await decomposer.decompose("Which film, Alpha or Beta?")).toEqual([
      "alpha",
      "beta",
    ]);
    expect(calls).toHaveLength(1);
    const body = calls[0]!.body;
    expect(body.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(body.reasoning_effort).toBe("none");
    expect("chat_template_kwargs" in body).toBe(false);
  });

  test("a rejected reasoning_effort is retried once and remembered", async () => {
    const { fetchImpl, calls } = recordFetch((body) =>
      body.reasoning_effort !== undefined
        ? jsonResponse({ error: { message: "unsupported parameter: reasoning_effort" } }, 400)
        : jsonResponse(completion('{"sub_queries":[],"synonyms":[]}')),
    );
    const decomposer = new HttpQueryDecomposer({
      baseUrl: VENICE_BASE,
      model: "qwen-4-35b-a3b",
      fetch: fetchImpl,
    });

    await decomposer.expand("Which film?");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.reasoning_effort).toBe("none");
    expect(calls[1]!.body.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
    expect("reasoning_effort" in calls[1]!.body).toBe(false);

    await decomposer.expand("Which film again?");
    expect(calls).toHaveLength(3);
    expect("reasoning_effort" in calls[2]!.body).toBe(false);
    expect(calls[2]!.body.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
  });

  test("a self-hosted loopback endpoint keeps chat_template_kwargs only", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse(completion('{"sub_queries":[],"synonyms":[]}')),
    );
    const decomposer = new HttpQueryDecomposer({
      baseUrl: LOCAL_BASE,
      model: "local-model",
      fetch: fetchImpl,
    });

    await decomposer.expand("Which film?");
    const body = calls[0]!.body;
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect("venice_parameters" in body).toBe(false);
    expect("reasoning_effort" in body).toBe(false);
  });
});

describe("Wave 38.1 Venice recognition-filter wire", () => {
  test("sends venice_parameters + reasoning_effort and no chat_template_kwargs", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse(completion('{"relevant_indices":[0]}')),
    );
    const filter = new HttpRecognitionFilter({
      baseUrl: VENICE_BASE,
      model: "qwen-4-35b-a3b",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS);
    expect(result.skipped).toBe(false);
    expect(result.keptIds).toEqual(["fact-a"]);
    expect(calls).toHaveLength(1);
    const body = calls[0]!.body;
    expect(body.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(body.reasoning_effort).toBe("none");
    expect("chat_template_kwargs" in body).toBe(false);
  });

  test("a rejected reasoning_effort is retried once and remembered", async () => {
    const { fetchImpl, calls } = recordFetch((body) =>
      body.reasoning_effort !== undefined
        ? jsonResponse({ error: { message: "reasoning_effort is not supported" } }, 422)
        : jsonResponse(completion('{"relevant_indices":[1]}')),
    );
    const filter = new HttpRecognitionFilter({
      baseUrl: VENICE_BASE,
      model: "qwen-4-35b-a3b",
      fetch: fetchImpl,
    });

    const result = await filter.filterFacts("Who directed Alpha?", FACTS);
    expect(result.keptIds).toEqual(["fact-b"]);
    expect(calls).toHaveLength(2);
    expect("reasoning_effort" in calls[1]!.body).toBe(false);
    expect(calls[1]!.body.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });

    await filter.filterFacts("Who directed Alpha again?", FACTS);
    expect(calls).toHaveLength(3);
    expect("reasoning_effort" in calls[2]!.body).toBe(false);
    expect("chat_template_kwargs" in calls[2]!.body).toBe(false);
  });

  test("a self-hosted loopback endpoint keeps chat_template_kwargs only", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      jsonResponse(completion('{"relevant_indices":[0]}')),
    );
    const filter = new HttpRecognitionFilter({
      baseUrl: LOCAL_BASE,
      model: "local-model",
      fetch: fetchImpl,
    });

    await filter.filterFacts("Who directed Alpha?", FACTS);
    const body = calls[0]!.body;
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect("venice_parameters" in body).toBe(false);
    expect("reasoning_effort" in body).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Venice Mode fusion (calibrated dense + built-in CPU reranker)
// ---------------------------------------------------------------------------

function normalizeKey(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

const GOLD_QUERY = "Which country funds the glacier research secretariat?";

/**
 * A calibrated dense embedder whose vectors encode the measured failure: the
 * cross-lingual/paraphrase gold passage sits at cosine `0.88` to the query with
 * *zero* surface overlap, while the exact-keyword distractors sit at `0.35`
 * (below the calibrated `0.5` floor, so they are lexical-only candidates).
 */
class ParaphraseGoldEmbedder implements Embedder {
  readonly id: string;
  readonly dim = 4;
  /** Calibrated: Tier C/D semantics, and the Venice Mode trigger. */
  readonly minCosine: number | undefined;

  constructor(calibrated = true) {
    this.id = calibrated ? "test:venice-qwen3-8b@4" : "test:hash@4";
    this.minCosine = calibrated ? 0.5 : undefined;
  }

  private vectorFor(text: string): Float32Array {
    const key = normalizeKey(text);
    if (key === normalizeKey(GOLD_QUERY)) {
      return Float32Array.from([1, 0, 0, 0]);
    }
    if (key === "the permanent bureau in bern administers the ice-study grants.") {
      // cos = 0.88 with the query, no shared token.
      return Float32Array.from([0.88, Math.sqrt(1 - 0.88 * 0.88), 0, 0]);
    }
    if (
      key.includes("glacier") ||
      key.includes("secretariat") ||
      key.includes("research")
    ) {
      // cos = 0.35: exact keyword overlap but below the dense floor.
      return Float32Array.from([0.35, Math.sqrt(1 - 0.35 * 0.35), 0, 0]);
    }
    return Float32Array.from([0, 0, 1, 0]);
  }

  async embed(text: string): Promise<Float32Array> {
    return this.vectorFor(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.vectorFor(text));
  }
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(scopeId: string, embedder: Embedder): Fixture {
  const engine = new CortexEngine({
    now: () => NOW,
    embedder,
    reranker: new CpuCrossFeatureReranker(),
  });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave38 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
): Promise<string> {
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
    },
    fixture.human,
  );
  return evidence.id;
}

describe("Wave 38.1 Venice Mode fusion", () => {
  /**
   * Keyword-distractor count for the red-proof window.
   *
   * Three distractors reproduce the live failure shape (exact keyword heads
   * versus a zero-overlap paraphrase gold); the fourth lexical head is what
   * makes the pre-fix regression *observable*: in a 4-document rank-only window
   * the gold's calibrated dense hit seeds PPR rank 0, whose echo term (0.00238)
   * covers the 0.0004 gap that CPU_SIMPLE leaves — the gold only falls once a
   * fourth rerank slot sits above it. The post-fix calibrated pre-blend owns
   * the preScore regardless of window width.
   */
  const KEYWORD_DISTRACTORS = 4;

  async function recordContest(fixture: Fixture): Promise<{ gold: string; distractors: string[] }> {
    const gold = await record(
      fixture,
      "ev-w38-gold",
      "The permanent bureau in Bern administers the ice-study grants.",
    );
    const distractors: string[] = [];
    for (let index = 0; index < KEYWORD_DISTRACTORS; index += 1) {
      distractors.push(
        await record(
          fixture,
          `ev-w38-distractor${index}`,
          `Glacier research secretariat country funding bulletin ${index}.`,
        ),
      );
    }
    return { gold, distractors };
  }

  test("calibrated dense + CPU rerank keeps the paraphrase gold at rank #1", async () => {
    const fixture = setup("scope:w38-venice-mode", new ParaphraseGoldEmbedder());
    try {
      const { gold, distractors } = await recordContest(fixture);

      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: GOLD_QUERY,
        k: 8,
        rerank: true,
      });

      const ids = response.items.map((item) => item.id);
      expect(response.stats.reranked).toBe(true);
      // Every distractor is in the window: this is a ranking contest, not a
      // recall gate.
      for (const id of distractors) expect(ids).toContain(id);
      // Venice Mode: the 0.88 dense cosine outranks the lexical CPU heads.
      // Pre-fix (`CPU_SIMPLE_RERANK_WEIGHT`) the first keyword head owned rank
      // #1 and the gold sat at #1-after-distractor0.
      expect(ids[0]).toBe(gold);
    } finally {
      fixture.engine.close();
    }
  });

  test("uncalibrated Tier A keeps the CPU profile (no calibrated branch)", async () => {
    // Same lexical shape, but the embedder publishes no `minCosine`: this is
    // Tier A and `calibratedDenseCpuMode` must stay false.
    const fixture = setup("scope:w38-tier-a-control", new ParaphraseGoldEmbedder(false));
    try {
      await recordContest(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: GOLD_QUERY,
        k: 8,
        rerank: true,
      });
      // Tier A stays lexical: a keyword distractor owns rank #1, proving the
      // Venice profile is scoped to calibrated embedders.
      expect(response.items[0]?.id).toContain("ev-w38-distractor");
    } finally {
      fixture.engine.close();
    }
  });
});
