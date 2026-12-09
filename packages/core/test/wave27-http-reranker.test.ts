/**
 * Wave 27 — HTTP reranker: mode advertisement, quote-anchored and multi-window
 * excerpting, opt-in qwen3 query prefixing, and the half-cap retry contract.
 *
 * Every test is hermetic: `fetch` is injected and the request body is captured
 * so assertions run against exactly what would go over the wire. No sockets,
 * no model downloads.
 */

import { describe, expect, test } from "bun:test";

import { extractMultiWindowExcerpt } from "../src/excerpt.ts";
import {
  extractQueryFocusedExcerpt,
  HttpReranker,
  type Reranker,
} from "../src/reranker.ts";

const FILLER_UNIT =
  "The team reviewed ordinary logistics and scheduling notes for the quarter. ";

/** Builds an exactly `length`-char neutral document with in-place insertions. */
function buildPaddedDocument(
  length: number,
  insertions: ReadonlyArray<{ at: number; text: string }> = [],
): string {
  let text = FILLER_UNIT.repeat(Math.ceil(length / FILLER_UNIT.length) + 1).slice(
    0,
    length,
  );
  for (const insertion of insertions) {
    expect(insertion.at + insertion.text.length).toBeLessThanOrEqual(length);
    text =
      text.slice(0, insertion.at) +
      insertion.text +
      text.slice(insertion.at + insertion.text.length);
  }
  expect(text.length).toBe(length);
  return text;
}

interface CapturedRequest {
  model: string;
  query: string;
  documents: string[];
  top_n: number;
}

interface Capture {
  fetchImpl: typeof fetch;
  requests: CapturedRequest[];
}

/**
 * Records every outgoing `/rerank` request. `responder` may return a custom
 * `Response` (e.g. a 413 to force the half-cap retry); otherwise the request is
 * answered with a well-formed ranking.
 */
function captureFetch(
  responder?: (attempt: number, body: CapturedRequest) => Response | undefined,
): Capture {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    requests.push(body);
    const custom = responder?.(requests.length, body);
    if (custom) return custom;
    return new Response(
      JSON.stringify({
        results: body.documents.map((_doc, index) => ({
          index,
          relevance_score: 1 - index * 0.1,
        })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function makeReranker(
  fetchImpl: typeof fetch,
  overrides: Partial<{
    model: string;
    maxDocChars: number;
    mode: "cpu" | "gpu" | "onnx";
    queryPrefixEnabled: boolean;
    queryInstruction: string;
  }> = {},
): HttpReranker {
  return new HttpReranker({
    baseUrl: "http://127.0.0.1:9/v1",
    model: overrides.model ?? "test-rerank",
    maxDocChars: overrides.maxDocChars,
    mode: overrides.mode,
    queryPrefixEnabled: overrides.queryPrefixEnabled,
    queryInstruction: overrides.queryInstruction,
    fetch: fetchImpl,
  });
}

const ZERO_OVERLAP_QUERY = "where does approval latency originate";
const ANCHOR_QUOTE =
  "We keep relearning that the bottleneck is never the model, it is the review loop.";

describe("HttpReranker mode", () => {
  test('advertises "gpu" by default and accepts an override', () => {
    const capture = captureFetch();
    const gpu = makeReranker(capture.fetchImpl);
    expect(gpu.mode).toBe("gpu");

    const onnx = makeReranker(capture.fetchImpl, { mode: "onnx" });
    expect(onnx.mode).toBe("onnx");

    const cpu = makeReranker(capture.fetchImpl, { mode: "cpu" });
    expect(cpu.mode).toBe("cpu");

    // The class still satisfies the (backward-compatible) Reranker contract.
    const asInterface: Reranker = gpu;
    expect(asInterface.mode).toBe("gpu");
    expect(asInterface.id).toBe("rerank:test-rerank");
  });

  test("mode is independent of the wire request shape", async () => {
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, { mode: "onnx" });
    await reranker.rerank("coffee mug price", ["short document"]);

    expect(reranker.mode).toBe("onnx");
    expect(capture.requests).toHaveLength(1);
    expect(capture.requests[0]?.model).toBe("test-rerank");
  });
});

describe("quote-anchored excerpting", () => {
  test("surfaces a verbatim quote that shares zero lexical query overlap", async () => {
    const document = buildPaddedDocument(15_000, [{ at: 9_000, text: ANCHOR_QUOTE }]);
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

    await reranker.rerank(ZERO_OVERLAP_QUERY, [document], undefined, {
      quotes: [[ANCHOR_QUOTE]],
    });

    const sent = capture.requests[0]?.documents[0] ?? "";
    expect(sent).toContain(ANCHOR_QUOTE);
    expect(sent.length).toBeLessThanOrEqual(3_200);
    // The quote lives past the plain prefix, so this is a real anchor.
    expect(document.slice(0, 3_200)).not.toContain(ANCHOR_QUOTE);
    expect(document.slice(0, 3_200)).not.toContain("bottleneck is never the model");
  });

  test("without quotes the very same document falls back to the prefix", async () => {
    const document = buildPaddedDocument(15_000, [{ at: 9_000, text: ANCHOR_QUOTE }]);
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

    await reranker.rerank(ZERO_OVERLAP_QUERY, [document]);

    const sent = capture.requests[0]?.documents[0] ?? "";
    expect(sent).not.toContain("bottleneck is never the model");
    expect(sent).toBe(document.slice(0, 3_200));
  });

  test("anchors quotes per document index and leaves others untouched", async () => {
    const quote = "The decision ledger is the source of truth for retries.";
    const anchored = buildPaddedDocument(9_000, [{ at: 6_000, text: quote }]);
    const plain = buildPaddedDocument(9_000, [{ at: 6_000, text: quote }]);
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

    await reranker.rerank(ZERO_OVERLAP_QUERY, [plain, anchored], undefined, {
      quotes: [undefined, [quote]],
    });

    const [firstDoc, secondDoc] = capture.requests[0]?.documents ?? [];
    expect(firstDoc).not.toContain("decision ledger is the source of truth");
    expect(secondDoc).toContain(quote);
  });
});

describe("multi-window excerpting", () => {
  test("two distant query needles in an 18k-char doc both reach /rerank", async () => {
    const earlyNeedle = "ALPHA quantum telemetry checkpoint logged";
    const lateNeedle = "BETA quantum telemetry checkpoint logged";
    const document = buildPaddedDocument(18_000, [
      { at: 2_500, text: earlyNeedle },
      { at: 14_000, text: lateNeedle },
    ]);
    expect(document.length).toBe(18_000);

    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

    await reranker.rerank("quantum telemetry checkpoint", [document]);

    const sent = capture.requests[0]?.documents[0] ?? "";
    expect(sent).toContain(earlyNeedle);
    expect(sent).toContain(lateNeedle);
    expect(sent.length).toBeLessThanOrEqual(3_200);
    // Header plus two windows, not one long slice.
    expect(sent.split("\n...\n").length).toBe(3);
  });
});

describe("query prefix formatting", () => {
  const QUERY = "coffee mug price";
  const NEEDLE = "Stoneware coffee mug price settled at $18 each for the four coworkers.";

  test("is off by default: the raw query goes over the wire", async () => {
    const document = buildPaddedDocument(12_000, [{ at: 8_000, text: NEEDLE }]);
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, {
      model: "Qwen/Qwen3-VL-Reranker-2B",
    });

    await reranker.rerank(QUERY, [document]);

    const request = capture.requests[0];
    expect(request?.query).toBe(QUERY);
    expect(request?.query).not.toContain("Instruct:");
    // Raw query terms still drive excerpt matching.
    expect(request?.documents[0]).toContain("coffee mug price settled at $18 each");
  });

  test("opt-in prefix formats the query while excerpts still match raw terms", async () => {
    const document = buildPaddedDocument(12_000, [{ at: 8_000, text: NEEDLE }]);
    const capture = captureFetch();
    const reranker = makeReranker(capture.fetchImpl, {
      model: "Qwen/Qwen3-VL-Reranker-2B",
      queryPrefixEnabled: true,
    });

    await reranker.rerank(QUERY, [document]);

    const request = capture.requests[0];
    expect(request?.query).toBe(
      `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ${QUERY}`,
    );
    // Instruction text never leaks into excerpt scoring or the documents.
    const sent = request?.documents[0] ?? "";
    expect(sent).toContain("coffee mug price settled at $18 each");
    expect(sent.toLowerCase()).not.toContain("instruct:");
    expect(sent).not.toContain("retrieve relevant passages");
  });

  test("honors a custom instruction and ignores the prefix for non-qwen3 models", async () => {
    const capture = captureFetch();
    const custom = makeReranker(capture.fetchImpl, {
      model: "Qwen/Qwen3-VL-Reranker-2B",
      queryPrefixEnabled: true,
      queryInstruction: "Rank passages by purchase cost",
    });
    await custom.rerank(QUERY, ["short"]);
    expect(capture.requests[0]?.query).toBe(
      `Instruct: Rank passages by purchase cost\nQuery: ${QUERY}`,
    );

    const plainCapture = captureFetch();
    const plain = makeReranker(plainCapture.fetchImpl, {
      model: "cross-encoder/ms-marco-MiniLM-L-6-v2",
      queryPrefixEnabled: true,
    });
    await plain.rerank(QUERY, ["short"]);
    expect(plainCapture.requests[0]?.query).toBe(QUERY);
  });
});

describe("half-cap retry", () => {
  for (const status of [400, 413, 502] as const) {
    test(`HTTP ${status} retries at half cap and keeps the anchored quote`, async () => {
      const document = buildPaddedDocument(15_000, [{ at: 9_000, text: ANCHOR_QUOTE }]);
      const capture = captureFetch((attempt) =>
        attempt === 1
          ? new Response("context overflow", { status })
          : undefined,
      );
      const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

      const results = await reranker.rerank(ZERO_OVERLAP_QUERY, [document], undefined, {
        quotes: [[ANCHOR_QUOTE]],
      });

      expect(capture.requests).toHaveLength(2);
      const [initial, retry] = capture.requests;
      expect(initial?.documents[0]).toContain(ANCHOR_QUOTE);
      expect(initial?.documents[0]?.length).toBeLessThanOrEqual(3_200);
      expect(retry?.documents[0]).toContain(ANCHOR_QUOTE);
      expect(retry?.documents[0]?.length).toBeLessThanOrEqual(1_600);
      expect(results).toHaveLength(1);
      expect(results[0]?.index).toBe(0);
    });
  }

  test("does not retry on a non-context HTTP status", async () => {
    const document = buildPaddedDocument(9_000, [{ at: 6_000, text: ANCHOR_QUOTE }]);
    const capture = captureFetch((attempt) =>
      attempt === 1 ? new Response("unauthorized", { status: 401 }) : undefined,
    );
    const reranker = makeReranker(capture.fetchImpl, { maxDocChars: 3_200 });

    try {
      await reranker.rerank(ZERO_OVERLAP_QUERY, [document]);
      throw new Error("expected rerank to reject");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("HTTP 401");
    }
    expect(capture.requests).toHaveLength(1);
  });
});

describe("extractQueryFocusedExcerpt backward compatibility", () => {
  test("delegates to the multi-window extractor and keeps its signature", () => {
    const document = buildPaddedDocument(18_000, [
      { at: 2_500, text: "ALPHA quantum telemetry checkpoint logged" },
      { at: 14_000, text: "BETA quantum telemetry checkpoint logged" },
    ]);
    const query = "quantum telemetry checkpoint";

    const legacyName = extractQueryFocusedExcerpt(query, document, 3_200);
    const upgraded = extractMultiWindowExcerpt(query, document, 3_200);
    expect(legacyName).toBe(upgraded);
    expect(legacyName.length).toBeLessThanOrEqual(3_200);

    // Default budget (3 200) applies when the caller omits `maxChars`.
    expect(extractQueryFocusedExcerpt(query, document)).toBe(
      extractMultiWindowExcerpt(query, document, 3_200),
    );
    // Documents already inside the budget stay verbatim.
    expect(extractQueryFocusedExcerpt(query, "short doc", 3_200)).toBe("short doc");
  });
});
