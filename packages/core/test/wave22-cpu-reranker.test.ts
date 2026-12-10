/**
 * Wave 22B — built-in CPU reranker and optional local ONNX cross-encoder.
 *
 * The CPU reranker is exercised on a realistic "who is this person?" mix: a
 * substantive biography, a scattered distant mention, a tiny image caption and
 * garbled symbol soup. The ONNX reranker runs with an injected mock pipeline
 * (zero network downloads) plus the missing-dependency fallback paths.
 */

import { describe, expect, test } from "bun:test";

import {
  CpuCrossFeatureReranker,
  isCpuRerankerId,
  ONNX_RERANKER_PRESETS,
  OnnxLocalReranker,
  type OnnxRerankerPipelineFactory,
} from "../src/cpu-reranker.ts";
import { extractQueryFocusedExcerpt, HttpReranker } from "../src/reranker.ts";

const QUERY = "Colborn Bell founder of the Museum of Crypto Art";

const BIOGRAPHY =
  "## Colborn Bell\n\n" +
  "Colborn Bell is the founder and director of the Museum of Crypto Art (MOCA), " +
  "a digital museum that curates and exhibits crypto art. He has spent more than " +
  "a decade building a public collection and writing about the cultural value of " +
  "on-chain art.";

const FILLER =
  "The panel drifted through scheduling, catering, travel logistics and seating. ".repeat(20);

const SCATTERED =
  "## Meeting notes\n\n" +
  "Colborn Bell appears once at the very top of these notes. " +
  FILLER +
  "Much later the notes mention the Museum of Crypto Art and its founder, " +
  "without any further context about the person behind it.";

const CAPTION = "*SHITTY ART, courtesy of Colborn Bell*";

const SOUP =
  "@@@ ### !!! $$$ %%% ^^^ &&& *** ".repeat(10) +
  " colborn " +
  "@@@ ### !!! $$$ ".repeat(2) +
  " bell museum crypto art founder " +
  "^^^ &&& *** ??? ".repeat(2);

function docs(): string[] {
  return [BIOGRAPHY, SCATTERED, CAPTION, SOUP];
}

/** `chars` characters of repeated `filler`, for padding long-session fixtures. */
function fillerOf(chars: number, filler: string): string {
  if (chars <= 0) return "";
  return filler.repeat(Math.ceil(chars / filler.length) + 1).slice(0, chars);
}

describe("CpuCrossFeatureReranker", () => {
  test("ranks the exact-phrase, tight-proximity biography above scattered mentions and captions", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const results = await reranker.rerank(QUERY, docs());

    expect(results).toHaveLength(4);
    // Bio first; scattered and caption both strictly below it.
    expect(results[0]?.index).toBe(0);
    const score = (index: number): number =>
      results.find((result) => result.index === index)?.score ?? 0;
    expect(score(0)).toBeGreaterThan(score(1));
    expect(score(0)).toBeGreaterThan(score(2));
    // Garbled symbol soup is demoted to the bottom.
    expect(results.at(-1)?.index).toBe(3);
    expect(score(3)).toBeLessThan(score(2));
  });

  test("is deterministic and honors topN", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const first = await reranker.rerank(QUERY, docs());
    const second = await reranker.rerank(QUERY, docs());
    expect(second).toEqual(first);

    const topTwo = await reranker.rerank(QUERY, docs(), 2);
    expect(topTwo).toHaveLength(2);
    expect(topTwo).toEqual(first.slice(0, 2));
  });

  test("returns an empty result for no documents and stable scores for a stopword-only query", async () => {
    const reranker = new CpuCrossFeatureReranker();
    expect(await reranker.rerank(QUERY, [])).toEqual([]);

    const results = await reranker.rerank("what is it?", ["first", "second"]);
    expect(results.map((result) => result.index)).toEqual([0, 1]);
    expect(results.every((result) => result.score === 0)).toBe(true);
  });

  test("reranks 40 realistic 1,200-char passages in under 50 ms", async () => {
    const words = [
      "policy",
      "governance",
      "registry",
      "evidence",
      "citation",
      "decision",
      "meeting",
      "approval",
      "ownership",
      "timeline",
      "context",
      "artifact",
      "review",
      "scope",
      "audit",
    ];
    const passages: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      let text = `## Passage ${index}\n\n`;
      let cursor = index;
      while (text.length < 1_200) {
        cursor = (cursor * 7 + 11 + text.length) % words.length;
        text += `${words[cursor] ?? "evidence"} `;
      }
      passages.push(text.slice(0, 1_200));
    }

    const reranker = new CpuCrossFeatureReranker();
    const started = performance.now();
    const results = await reranker.rerank(QUERY, passages);
    const elapsed = performance.now() - started;

    expect(results).toHaveLength(40);
    expect(elapsed).toBeLessThan(50);
  });

  test("scores a long session's best local window instead of diluting across distant turns", async () => {
    const query = "How much did I spend on each coffee mug for my coworkers?";
    const filler = "The panel drifted through scheduling, catering, travel logistics and seating. ";
    const header = "## Session 2023-05-21 — coworker birthday gifts\n\n";
    const answer = "Coffee mug spend for the team: $18 each, $72 total.";

    // A real multi-session transcript: unrelated turns, then one tight answer
    // late in the session (~char 14,000), then more unrelated turns.
    const answerSession =
      header +
      fillerOf(14_000 - header.length, filler) +
      `\n\n${answer}\n\n` +
      fillerOf(4_000, filler);

    // The distractor mentions each query term alone, in a different distant
    // turn, three times over. Document-wide coverage climbs to ~0.71 while
    // phrase and proximity stay near zero, so the whole-document score alone
    // ranks it *above* the answer session (0.40 vs 0.39).
    const labels = ["spend", "coffee", "mug", "coworker"];
    const mentionCount = labels.length * 3;
    const distractorSession = (() => {
      let text = "## Session 2024-02-03 — planning notes\n\n";
      for (let index = 0; index < mentionCount; index += 1) {
        const at = 600 + Math.round((index * 16_400) / mentionCount);
        text += fillerOf(Math.max(0, at - text.length), filler);
        text += `\n\n(${labels[index % labels.length]})\n\n`;
      }
      return text + fillerOf(Math.max(0, 17_900 - text.length), filler);
    })();

    expect(answerSession.length).toBeGreaterThanOrEqual(18_000);
    const answerOffset = answerSession.indexOf(answer);
    expect(answerOffset).toBeGreaterThanOrEqual(13_000);
    expect(answerOffset).toBeLessThan(15_000);
    expect(distractorSession.length).toBeGreaterThanOrEqual(17_000);

    const reranker = new CpuCrossFeatureReranker();
    const results = await reranker.rerank(query, [answerSession, distractorSession]);

    // The tight late answer wins on its ~1,500-char window, not on the whole
    // 18,000-char document.
    expect(results[0]?.index).toBe(0);
    expect(results[1]?.index).toBe(1);
    const answerScore = results[0]?.score ?? 0;
    const distractorScore = results[1]?.score ?? 0;
    expect(answerScore - distractorScore).toBeGreaterThan(0.05);
    expect(answerScore).toBeGreaterThan(0.5);
    expect(distractorScore).toBeLessThan(0.5);
  });

  test("reranks 40 long 15,000-char documents in well under 150 ms", async () => {
    const words = [
      "policy",
      "governance",
      "registry",
      "evidence",
      "citation",
      "decision",
      "meeting",
      "approval",
      "ownership",
      "timeline",
      "context",
      "artifact",
      "review",
      "scope",
      "audit",
      "spend",
      "coffee",
      "mug",
      "coworker",
      "budget",
    ];
    const passages: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      let text = `## Passage ${index}\n\n`;
      let cursor = index;
      while (text.length < 15_000) {
        cursor = (cursor * 7 + 11 + text.length) % words.length;
        text += `${words[cursor] ?? "evidence"} `;
      }
      passages.push(text.slice(0, 15_000));
    }

    const query = "How much did I spend on each coffee mug for my coworkers?";
    const reranker = new CpuCrossFeatureReranker();
    // Warm the module-level stem cache the way a real batch would.
    await reranker.rerank(query, passages);
    const started = performance.now();
    const results = await reranker.rerank(query, passages);
    const elapsed = performance.now() - started;

    expect(results).toHaveLength(40);
    expect(elapsed).toBeLessThan(150);
  });

  test("keeps a floor on batch-local IDF so the core-term answer beats a batch-rare word", async () => {
    // Every one of the 20 candidates mentions "myocardial" and "aspirin", so
    // their document frequency is 20/20 and a plain IDF collapses to ~0.01.
    // "reduces" appears in exactly one candidate (df = 1/20). Without the
    // BM25+ floor the batch-rare word carries ~190x the weight of the actual
    // query subject and the off-topic pharmacy note outranks the answer.
    const wardFiller =
      "The ward round covered scheduling, catering, travel logistics and seating for the trial team. ";
    const batch: string[] = [
      // 0: answer — heavy "myocardial aspirin", one "mortality" endpoint.
      "## Cardiology trial\n\n" +
        "Myocardial aspirin therapy: myocardial aspirin was started, myocardial aspirin was " +
        "continued, myocardial aspirin was titrated, and myocardial aspirin was restarted " +
        "after the event. One-year mortality was the primary endpoint.",
      // 1: distractor — the same core terms once, plus the batch-rare "reduces".
      "## Pharmacy note\n\n" +
        "The myocardial service logged one aspirin order. The new vial reduces waste, the " +
        "label reduces errors, the box reduces shelf space and the leaflet reduces printing.",
    ];
    for (let index = 0; index < 18; index += 1) {
      batch.push(
        `## Ward note ${index}\n\n` +
          `The myocardial service logged one aspirin order and ${wardFiller.repeat(2)}` +
          "nothing else of note for this patient.",
      );
    }

    const reranker = new CpuCrossFeatureReranker();
    const results = await reranker.rerank("myocardial aspirin reduces mortality", batch);
    const answerScore = results.find((result) => result.index === 0)?.score ?? 0;
    const distractorScore = results.find((result) => result.index === 1)?.score ?? 0;

    expect(results[0]?.index).toBe(0);
    expect(answerScore).toBeGreaterThan(distractorScore);
  });

  test("weights proximity by query-term participation so coverage beats a partial bigram", async () => {
    // The gold document covers 5 of the 6 query concepts, cleanly, across two
    // sentences (but never adjacent). The distractor matches only the
    // "coffee mug" bigram next to each other. An unweighted proximity score
    // would give the distractor proximity 1.0 and let two incidental words
    // outrank a document that answers almost the whole question.
    const documents = [
      "## Finance note\n\n" +
        "The annual plan for the team sets the budget envelope for every squad, and the " +
        "quarterly review will confirm the numbers. Every receipt for the new mug order " +
        "was filed under coffee supplies on the same day.",
      "Coffee mug. The rest of this note is about parking permits, visitor badges, and the " +
        "queue at the front desk.",
    ];

    const reranker = new CpuCrossFeatureReranker();
    const results = await reranker.rerank("annual budget review coffee mug receipt", documents);
    const coveredScore = results.find((result) => result.index === 0)?.score ?? 0;
    const bigramScore = results.find((result) => result.index === 1)?.score ?? 0;

    expect(results[0]?.index).toBe(0);
    expect(coveredScore).toBeGreaterThan(bigramScore);
  });

  test("reranks 40 long 6,000-char documents in under 15 ms", async () => {
    const words = [
      "policy",
      "governance",
      "registry",
      "evidence",
      "citation",
      "decision",
      "meeting",
      "approval",
      "ownership",
      "timeline",
      "context",
      "artifact",
      "review",
      "scope",
      "audit",
      "spend",
      "coffee",
      "mug",
      "coworker",
      "budget",
    ];
    const passages: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      let text = `## Passage ${index}\n\n`;
      let cursor = index;
      while (text.length < 6_000) {
        cursor = (cursor * 7 + 11 + text.length) % words.length;
        text += `${words[cursor] ?? "evidence"} `;
      }
      passages.push(text.slice(0, 6_000));
    }

    const query = "How much did I spend on each coffee mug for my coworkers?";
    const reranker = new CpuCrossFeatureReranker();
    // Warm the JIT and the module-level stem cache the way a real batch would;
    // the gate is on steady-state Tier A rerank latency (Gate I8/G7), so take
    // the best of seven measured passes rather than the noisy first few.
    for (let warmup = 0; warmup < 3; warmup += 1) await reranker.rerank(query, passages);
    const timings: number[] = [];
    for (let run = 0; run < 7; run += 1) {
      const started = performance.now();
      const results = await reranker.rerank(query, passages);
      timings.push(performance.now() - started);
      expect(results).toHaveLength(40);
    }

    expect(Math.min(...timings)).toBeLessThan(15);
  });
});

function overlapPipeline(): OnnxRerankerPipelineFactory {
  return async () =>
    async (pairs) =>
      pairs.map(([query, document]) => {
        const queryTokens = new Set(query.toLowerCase().split(/\s+/u).filter(Boolean));
        const hits = document
          .toLowerCase()
          .split(/\s+/u)
          .filter((token) => queryTokens.has(token)).length;
        const relevance = Math.min(1, hits / Math.max(1, queryTokens.size));
        return [
          { label: "LABEL_0", score: 1 - relevance },
          { label: "LABEL_1", score: relevance },
        ];
      });
}

describe("OnnxLocalReranker", () => {
  test("scores through an injected mock pipeline and respects topN", async () => {
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: overlapPipeline(),
    });
    expect(reranker.id).toBe("onnx-rerank:Xenova/ms-marco-MiniLM-L-6-v2");
    expect(ONNX_RERANKER_PRESETS["ms-marco-minilm"]?.model).toBe(
      "Xenova/ms-marco-MiniLM-L-6-v2",
    );

    const documents = ["alpha beta gamma", "alpha", "beta", "unrelated"];
    const all = await reranker.rerank("alpha beta gamma", documents);
    expect(all[0]?.index).toBe(0);
    expect(all.map((result) => result.score)).toEqual([...all.map((result) => result.score)].sort((a, b) => b - a));

    const topTwo = await reranker.rerank("alpha beta gamma", documents, 2);
    expect(topTwo).toHaveLength(2);
    expect(topTwo[0]?.index).toBe(0);
  });

  test("falls back to the CPU reranker when @huggingface/transformers is missing", async () => {
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      loadModule: async () => {
        throw new Error("Cannot find module '@huggingface/transformers'");
      },
    });
    const cpu = new CpuCrossFeatureReranker();
    const [onnxResults, cpuResults] = await Promise.all([
      reranker.rerank(QUERY, docs()),
      cpu.rerank(QUERY, docs()),
    ]);
    expect(onnxResults).toEqual(cpuResults);
    expect(onnxResults[0]?.index).toBe(0);
  });

  test("throws one actionable error when fallbackToCpu is disabled", async () => {
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      fallbackToCpu: false,
      loadModule: async () => {
        throw new Error("Cannot find module '@huggingface/transformers'");
      },
    });
    try {
      await reranker.rerank(QUERY, docs());
      throw new Error("expected rerank to reject");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("@huggingface/transformers");
      expect(message).toContain("fallbackToCpu");
    }
  });

  test("requires a preset or model id", () => {
    expect(() => new OnnxLocalReranker()).toThrow(/preset or model id/u);
  });
});

describe("isCpuRerankerId", () => {
  test("recognizes local CPU and ONNX reranker ids only", () => {
    expect(isCpuRerankerId("rerank:cpu-cross-v1")).toBe(true);
    expect(isCpuRerankerId("onnx-rerank:Xenova/ms-marco-MiniLM-L-6-v2")).toBe(true);
    expect(isCpuRerankerId("rerank:cross-encoder/ms-marco")).toBe(false);
    expect(isCpuRerankerId("")).toBe(false);
    expect(isCpuRerankerId(null)).toBe(false);
    expect(isCpuRerankerId(undefined)).toBe(false);
  });
});

describe("HttpReranker length guard & query-focused excerpt", () => {
  test("extractQueryFocusedExcerpt preserves header and surfaces a late-session match", () => {
    const header = "Session 2023-05-21 — coworker birthday planning.\n";
    const filler = "General unrelated chit-chat about weather and errands. ".repeat(220);
    const needle = "I bought four stoneware coffee mugs for my coworkers at $18 each.";
    const longDoc = `${header}${filler}${needle} ${filler.slice(0, 1000)}`;
    expect(longDoc.length).toBeGreaterThan(10_000);

    const excerpt = extractQueryFocusedExcerpt(
      "How much did I spend on each coffee mug for my coworkers?",
      longDoc,
      3_200,
    );
    expect(excerpt.length).toBeLessThanOrEqual(3_200);
    expect(excerpt).toContain("Session 2023-05-21");
    expect(excerpt).toContain("$18 each");
  });

  test("HttpReranker clamps oversized docs and retries once tighter on 502/400", async () => {
    const sentLengths: number[][] = [];
    let attempt = 0;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      attempt += 1;
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      sentLengths.push(body.documents.map((doc) => doc.length));
      if (attempt === 1) {
        return new Response("context overflow", { status: 502 });
      }
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.22 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const reranker = new HttpReranker({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-rerank",
      maxDocChars: 3_200,
      fetch: fakeFetch,
    });
    const docsIn = ["short filler ".repeat(1_000), "coffee mug price $18 ".repeat(500)];
    const results = await reranker.rerank("coffee mug price", docsIn);
    expect(attempt).toBe(2);
    expect(sentLengths[0]!.every((len) => len <= 3_200)).toBe(true);
    expect(sentLengths[1]!.every((len) => len <= 1_600)).toBe(true);
    expect(results[0]?.index).toBe(1);
  });
});
