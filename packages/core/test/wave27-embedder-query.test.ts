/**
 * Wave 27 — asymmetric query embedding on the OpenAI-compatible embedder.
 *
 * Asymmetric retrieval models expect a *query-side* instruction/prefix while
 * their *document side* stays raw. These tests pin that split end to end over
 * the real HTTP request bodies: `embed()` / `embedBatch()` must never carry a
 * prefix, `embedQuery()` must carry exactly the family's prefix, and an
 * already-formatted query must not be double-instructed.
 *
 * Fetch is injected per instance so nothing here depends on a live server, and
 * one test patches `globalThis.fetch` *after* construction to pin the
 * call-time fallback that keeps older global-fetch mocks working.
 */

import { describe, expect, test } from "bun:test";

import {
  DeterministicMultilingualEmbedder,
  type Embedder,
  type HttpEmbedderOptions,
  HttpOpenAIEmbedder,
} from "../src/index.ts";
import {
  DEFAULT_QWEN3_EMBED_INSTRUCTION,
  formatQueryForEmbedder,
} from "../src/query-prefix.ts";

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

const VECTOR = [1, 0, 0, 0];

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Fetch stub that records every request body and answers with unit vectors. */
function capturingFetch(): { calls: CapturedRequest[]; fetchImpl: typeof fetch } {
  const calls: CapturedRequest[] = [];
  const impl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    const rawInput = body.input;
    const rows = Array.isArray(rawInput) ? rawInput.length : 1;
    return jsonResponse({
      data: Array.from({ length: rows }, (_, index) => ({
        index,
        embedding: VECTOR,
      })),
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl: impl };
}

type ExtraOptions = Omit<HttpEmbedderOptions, "baseUrl" | "model">;

function setup(
  model: string,
  extra: ExtraOptions = {},
): { embedder: HttpOpenAIEmbedder; calls: CapturedRequest[] } {
  const { calls, fetchImpl } = capturingFetch();
  const embedder = new HttpOpenAIEmbedder({
    baseUrl: "https://llm.example.test/v1",
    model,
    fetch: fetchImpl,
    ...extra,
  });
  return { embedder, calls };
}

/** The `input` field of one captured request body. */
function inputOf(call: CapturedRequest | undefined): unknown {
  return call?.body.input;
}

describe("HttpOpenAIEmbedder.embedQuery", () => {
  test("qwen3: query carries the instruction, documents stay raw", async () => {
    const { embedder, calls } = setup("qwen3-embedding-4b");
    const contract: Embedder = embedder;

    // The hook is part of the `Embedder` contract, not an ad-hoc member.
    expect(typeof contract.embedQuery).toBe("function");

    const queryVector = await embedder.embedQuery("my query");
    expect(queryVector).toHaveLength(VECTOR.length);

    await embedder.embed("doc text");
    const batchVectors = await embedder.embedBatch(["doc 1", "doc 2"]);
    expect(batchVectors).toHaveLength(2);

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe("https://llm.example.test/v1/embeddings");
    expect(inputOf(calls[0])).toEqual([
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: my query`,
    ]);
    expect(inputOf(calls[1])).toEqual(["doc text"]);
    expect(inputOf(calls[2])).toEqual(["doc 1", "doc 2"]);
    // No document body may contain the instruction or the Query: marker.
    expect(JSON.stringify(calls[1]?.body.input)).not.toContain("Instruct:");
    expect(JSON.stringify(calls[1]?.body.input)).not.toContain("Query:");
    expect(JSON.stringify(calls[2]?.body.input)).not.toContain("Instruct:");
  });

  test("qwen3-vl: multimodal VL embedders keep raw queries unprefixed", async () => {
    const { embedder, calls } = setup("qwen3-vl-embedding-2b");
    await embedder.embedQuery("my query");
    expect(inputOf(calls[0])).toEqual(["my query"]);
  });

  test("qwen3: an already-instructed query is not double-prefixed", async () => {
    const { embedder, calls } = setup("qwen3-embedding-4b");
    const preformatted = `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: my query`;

    await embedder.embedQuery(preformatted);

    expect(inputOf(calls[0])).toEqual([preformatted]);
  });

  test("queryPrefixEnabled: false sends the raw query", async () => {
    const { embedder, calls } = setup("qwen3-embedding-4b", { queryPrefixEnabled: false });

    await embedder.embedQuery("my query");

    expect(inputOf(calls[0])).toEqual(["my query"]);
  });

  test("queryPrefixEnabled: true is the default for recognized families", async () => {
    const { embedder, calls } = setup("e5-large");

    await embedder.embedQuery("my query");

    expect(inputOf(calls[0])).toEqual(["query: my query"]);
  });

  const familyCases: Array<{ model: string; expected: string }> = [
    { model: "e5-large", expected: "query: my query" },
    {
      model: "bge-m3",
      expected: "Represent this sentence for searching relevant passages: my query",
    },
    { model: "nomic-embed-text", expected: "search_query: my query" },
    { model: "text-embedding-3-small", expected: "my query" },
  ];

  for (const { model, expected } of familyCases) {
    test(`family formatting: ${model}`, async () => {
      const { embedder, calls } = setup(model);

      await embedder.embedQuery("my query");

      expect(inputOf(calls[0])).toEqual([expected]);
      // Cross-check against the shared formatter (it owns the convention).
      expect(expected).toBe(formatQueryForEmbedder("my query", model));
    });

    test(`documents stay unprefixed: ${model}`, async () => {
      const { embedder, calls } = setup(model);

      await embedder.embed("doc text");
      await embedder.embedBatch(["doc 1", "doc 2"]);

      expect(inputOf(calls[0])).toEqual(["doc text"]);
      expect(inputOf(calls[1])).toEqual(["doc 1", "doc 2"]);
    });
  }

  test("custom queryInstruction overrides the qwen3 default", async () => {
    const { embedder, calls } = setup("qwen3-embedding-4b", {
      queryInstruction: "Retrieve German tax passages",
    });

    await embedder.embedQuery("my query");

    expect(inputOf(calls[0])).toEqual([
      "Instruct: Retrieve German tax passages\nQuery: my query",
    ]);
  });

  test("blank custom queryInstruction falls back to the family default", async () => {
    const { embedder, calls } = setup("qwen3-embedding-4b", { queryInstruction: "   " });

    await embedder.embedQuery("my query");

    expect(inputOf(calls[0])).toEqual([
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: my query`,
    ]);
  });

  test("injected fetch is used instead of the global", async () => {
    const { calls, fetchImpl } = capturingFetch();
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: "https://llm.example.test/v1",
      model: "qwen3-embedding-0.6b",
      fetch: fetchImpl,
    });
    const original = globalThis.fetch;
    let globalCalls = 0;
    globalThis.fetch = (async () => {
      globalCalls += 1;
      return jsonResponse({ data: [{ index: 0, embedding: VECTOR }] });
    }) as unknown as typeof fetch;
    try {
      await embedder.embed("doc text");
      await embedder.embedQuery("my query");
    } finally {
      globalThis.fetch = original;
    }
    expect(globalCalls).toBe(0);
    expect(calls).toHaveLength(2);
    expect(inputOf(calls[0])).toEqual(["doc text"]);
    expect(inputOf(calls[1])).toEqual([
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: my query`,
    ]);
  });

  test("globalThis.fetch patched after construction still intercepts", async () => {
    const { calls, fetchImpl } = capturingFetch();
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: "https://llm.example.test/v1",
      model: "bge-m3",
    });
    const original = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      await embedder.embed("doc text");
      await embedder.embedQuery("my query");
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toHaveLength(2);
    expect(inputOf(calls[0])).toEqual(["doc text"]);
    expect(inputOf(calls[1])).toEqual([
      "Represent this sentence for searching relevant passages: my query",
    ]);
  });
});

describe("Embedder contract", () => {
  test("DeterministicMultilingualEmbedder still satisfies Embedder with no change", async () => {
    const embedder: Embedder = new DeterministicMultilingualEmbedder();

    // `embedQuery` is optional: the deterministic embedder omits it entirely.
    expect(embedder.embedQuery).toBeUndefined();

    const doc = await embedder.embed("Kündigungsfrist im Arbeitsvertrag");
    const batch = await embedder.embedBatch(["doc", "Kündigung"]);
    expect(doc).toHaveLength(256);
    expect(batch).toHaveLength(2);
    expect(embedder.id).toBe("cortex-ngram-hash-v2@256");
  });
});
