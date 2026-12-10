/**
 * Wave 35-1 — Leaf Tier A/B/C retrieval modules.
 *
 * Pins the six modules added by this wave plus the Wave 34 ablation revert:
 *
 *  1. `query-prf.ts`: IDF-aware selective BM25 token retention and gated RM3
 *     pseudo-relevance feedback.
 *  2. `window-coverage.ts`: eight-bucket temporal window coverage,
 *     aspect-covered cosine dedup with tail backfill, and the lexical
 *     coverage-shaped ordering.
 *  3. `facet-coverage.ts`: optional `noveltyWeight`/`noveltyOf` on the
 *     noisy-OR selector, byte-identical when omitted.
 *  4. `dense-prf.ts`: fail-closed query-centroid blending.
 *  5. `context-header.ts`: deterministic `<title> — <section> — <date>.`
 *     headers with neighbour-sentence dedup.
 *  6. `mention-activation.ts`: LinearRAG sentence↔entity bridge activation.
 *
 * The graph-queries bridge-ordering revert is pinned in
 * `wave34-leaf-abc.test.ts` (the two capped-head tests it changed).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { selectNoisyOrFacetSet } from "../src/facet-coverage.ts";
import {
  DEFAULT_CENTROID_BETA,
  blendQueryCentroid,
} from "../src/dense-prf.ts";
import {
  DEFAULT_CONTEXT_HEADER_MAX_CHARS,
  buildDeterministicContextHeader,
} from "../src/context-header.ts";
import {
  activateMentionBridges,
  type SentenceMention,
} from "../src/mention-activation.ts";
import {
  buildRm3Expansion,
  selectSelectiveBm25Tokens,
} from "../src/query-prf.ts";
import {
  DAY_MS,
  hasTemporalCue,
  selectAspectCoveredWithDedup,
  selectCoverageShaped,
  selectWithTemporalCoverage,
} from "../src/window-coverage.ts";

// ---------------------------------------------------------------------------
// 1. Selective BM25 token retention
// ---------------------------------------------------------------------------

function docFreqOf(table: Record<string, number>): (token: string) => number {
  return (token) => table[token] ?? 0;
}

describe("selectSelectiveBm25Tokens", () => {
  test("retains short queries unchanged (nothing to trade against)", () => {
    const result = selectSelectiveBm25Tokens({
      tokens: ["alpha", "beta", "gamma"],
      docFreqFor: () => 9,
      totalDocs: 10,
    });
    expect(result.retained).toEqual(["alpha", "beta", "gamma"]);
    expect(result.dropped).toEqual([]);
  });

  test("retains everything when the corpus size is unusable", () => {
    for (const totalDocs of [0, -5, Number.NaN]) {
      const result = selectSelectiveBm25Tokens({
        tokens: ["alpha", "beta", "gamma", "delta"],
        docFreqFor: () => 1,
        totalDocs,
      });
      expect(result.retained).toHaveLength(4);
      expect(result.dropped).toEqual([]);
    }
  });

  test("drops high-df tokens but keeps the highest-IDF token and the floor", () => {
    const docFreq = docFreqOf({ alpha: 9, beta: 1, gamma: 8, delta: 0 });
    const result = selectSelectiveBm25Tokens({
      tokens: ["alpha", "beta", "gamma", "delta"],
      docFreqFor: docFreq,
      totalDocs: 10,
    });
    // alpha 0.9 and gamma 0.8 are dropped; beta is discriminative and delta is
    // the single lowest-df token, so both survive.
    expect(result.retained).toEqual(["beta", "delta"]);
    expect(result.dropped.map((entry) => entry.token)).toEqual(["alpha", "gamma"]);
    expect(result.dropped[0]?.df).toBe(9);
    expect(result.dropped[0]?.share).toBeCloseTo(0.9, 10);
    expect(result.dropped[1]?.share).toBeCloseTo(0.8, 10);
  });

  test("protects the first lowest-df token and never drops below max(2, minRetained)", () => {
    const result = selectSelectiveBm25Tokens({
      tokens: ["one", "two", "three", "four"],
      docFreqFor: () => 1,
      totalDocs: 2,
    });
    // All shares are 0.5; the protected first token plus the floor of 2 survive.
    expect(result.retained).toEqual(["one", "four"]);
    expect(result.dropped.map((entry) => entry.token)).toEqual(["two", "three"]);
    expect(result.retained.length).toBeGreaterThanOrEqual(2);
  });

  test("honours a higher minRetained floor", () => {
    const result = selectSelectiveBm25Tokens({
      tokens: ["one", "two", "three", "four", "five"],
      docFreqFor: () => 5,
      totalDocs: 5,
      minRetained: 3,
    });
    expect(result.retained).toHaveLength(3);
    expect(result.dropped).toHaveLength(2);
  });

  test("keeps a discriminative query untouched (positive control)", () => {
    const result = selectSelectiveBm25Tokens({
      tokens: ["photosynthesis", "chloroplast", "glucose", "enzyme"],
      docFreqFor: docFreqOf({
        photosynthesis: 1,
        chloroplast: 1,
        glucose: 2,
        enzyme: 2,
      }),
      totalDocs: 100,
    });
    expect(result.retained).toEqual([
      "photosynthesis",
      "chloroplast",
      "glucose",
      "enzyme",
    ]);
    expect(result.dropped).toEqual([]);
  });

  test("respects a custom highDfShare threshold", () => {
    const kept = selectSelectiveBm25Tokens({
      tokens: ["alpha", "beta", "gamma", "delta"],
      docFreqFor: docFreqOf({ alpha: 8, beta: 1, gamma: 1, delta: 0 }),
      totalDocs: 10,
      highDfShare: 0.9,
    });
    expect(kept.retained).toEqual(["alpha", "beta", "gamma", "delta"]);

    const dropped = selectSelectiveBm25Tokens({
      tokens: ["alpha", "beta", "gamma", "delta"],
      docFreqFor: docFreqOf({ alpha: 8, beta: 1, gamma: 7, delta: 0 }),
      totalDocs: 10,
      highDfShare: 0.5,
    });
    expect(dropped.retained).toEqual(["beta", "delta"]);
  });

  test("treats non-finite document frequencies as zero and does not mutate input", () => {
    const tokens = ["alpha", "beta", "gamma", "delta"];
    const result = selectSelectiveBm25Tokens({
      tokens,
      docFreqFor: (token) => (token === "alpha" ? Number.NaN : 9),
      totalDocs: 10,
    });
    // alpha's NaN df makes it the protected lowest-df token.
    expect(result.retained).toContain("alpha");
    expect(tokens).toEqual(["alpha", "beta", "gamma", "delta"]);

    const first = selectSelectiveBm25Tokens({
      tokens,
      docFreqFor: docFreqOf({ alpha: 9, beta: 1, gamma: 8, delta: 0 }),
      totalDocs: 10,
    });
    const second = selectSelectiveBm25Tokens({
      tokens,
      docFreqFor: docFreqOf({ alpha: 9, beta: 1, gamma: 8, delta: 0 }),
      totalDocs: 10,
    });
    expect(first).toEqual(second);
  });
});

// ---------------------------------------------------------------------------
// 2. Gated RM3 expansion
// ---------------------------------------------------------------------------

const RM3_HEAD = [
  { content: "zebra stripe pattern camouflage", score: 1 },
  { content: "stripe pattern predator herd", score: 0.7 },
  { content: "camouflage predator grassland", score: 0.4 },
];

const RM3_QUERY = ["kangaroo"];

const RM3_DF = docFreqOf({
  zebra: 5,
  stripe: 3,
  pattern: 3,
  camouflage: 3,
  predator: 3,
  herd: 2,
  grassland: 2,
});

function rm3(input: Partial<Parameters<typeof buildRm3Expansion>[0]> = {}) {
  return buildRm3Expansion({
    queryTokens: RM3_QUERY,
    head: RM3_HEAD,
    docFreqFor: RM3_DF,
    totalDocs: 10,
    hasAnchorSurface: false,
    hasMatchedEntity: false,
    isDeclarativeClaim: false,
    ...input,
  });
}

describe("buildRm3Expansion", () => {
  test("gates on a short head", () => {
    const result = rm3({ head: RM3_HEAD.slice(0, 2) });
    expect(result.expansionTerms).toEqual([]);
    expect(result.gated).toBe(false);
    expect(result.reason).toBe("head_too_small");
    expect(result.coverage1).toBe(0);
  });

  test("gates when there is no corpus to score against", () => {
    for (const totalDocs of [0, -1, Number.NaN]) {
      const result = rm3({ totalDocs });
      expect(result.expansionTerms).toEqual([]);
      expect(result.gated).toBe(false);
      expect(result.reason).toBe("no_corpus");
    }
  });

  test("gates on an anchored surface, a matched entity or a declarative claim", () => {
    const anchor = rm3({ hasAnchorSurface: true });
    expect([anchor.gated, anchor.reason, anchor.expansionTerms]).toEqual([
      false,
      "anchor_surface",
      [],
    ]);
    const entity = rm3({ hasMatchedEntity: true });
    expect([entity.gated, entity.reason, entity.expansionTerms]).toEqual([
      false,
      "matched_entity",
      [],
    ]);
    const claim = rm3({ isDeclarativeClaim: true });
    expect([claim.gated, claim.reason, claim.expansionTerms]).toEqual([
      false,
      "declarative_claim",
      [],
    ]);
  });

  test("computes coverage1 and gates when the first result already covers the query", () => {
    const head = [
      { content: "alpha beta gamma delta", score: 1 },
      { content: "unrelated passage", score: 0.5 },
      { content: "another passage", score: 0.2 },
    ];
    const result = rm3({
      queryTokens: ["alpha", "beta", "gamma", "delta"],
      head,
    });
    expect(result.coverage1).toBe(1);
    expect(result.gated).toBe(false);
    expect(result.reason).toBe("query_coverage");

    const partial = rm3({
      queryTokens: ["alpha", "beta", "epsilon", "zeta"],
      head,
    });
    expect(partial.coverage1).toBe(0.5);
    expect(partial.gated).toBe(true);
    expect(partial.reason).toBe("expanded");
  });

  test("expands with length-normalized relevance and IDF weighting (positive control)", () => {
    const result = rm3();
    expect(result.gated).toBe(true);
    expect(result.reason).toBe("expanded");
    expect(result.coverage1).toBe(0);
    expect(result.expansionTerms).toEqual([
      "pattern",
      "stripe",
      "camouflage",
      "predator",
      "herd",
      "grassland",
    ]);
  });

  test("never leaks a hyphenated query token's pieces into the expansion", () => {
    const head = [
      { content: "state art zebra stripe pattern", score: 1 },
      { content: "state art stripe pattern", score: 0.7 },
      { content: "state art pattern herd", score: 0.4 },
    ];
    const table = docFreqOf({
      state: 2,
      art: 2,
      zebra: 2,
      stripe: 3,
      pattern: 3,
      herd: 2,
    });
    const dotted = rm3({ queryTokens: ["state-of-the-art"], head, docFreqFor: table });
    expect(dotted.gated).toBe(true);
    expect(dotted.expansionTerms).not.toContain("state");
    expect(dotted.expansionTerms).not.toContain("art");
    expect(dotted.expansionTerms).toContain("stripe");
    expect(dotted.expansionTerms).toContain("pattern");

    // The same rule covers an internal dash: "zebra-stripe" must not leak
    // "zebra" or "stripe" after tokenization splits the compound.
    const compound = rm3({ queryTokens: ["zebra-stripe"], head, docFreqFor: table });
    expect(compound.expansionTerms).not.toContain("zebra");
    expect(compound.expansionTerms).not.toContain("stripe");
    expect(compound.expansionTerms).toContain("pattern");
  });

  test("excludes query tokens, stopwords, short tokens, singletons and ubiquitous terms", () => {
    const head = [
      {
        content: "kangaroo stripe pattern ubiquitous ok an rareterm herd",
        score: 1,
      },
      { content: "stripe pattern ubiquitous rareterm2", score: 0.6 },
      { content: "ubiquitous stripe pattern", score: 0.3 },
    ];
    const result = rm3({
      queryTokens: ["kangaroo", "marsupial", "outback", "wildlife"],
      head,
      docFreqFor: docFreqOf({
        stripe: 3,
        pattern: 3,
        ubiquitous: 9,
        ok: 5,
        an: 5,
        rareterm: 1,
        rareterm2: 1,
        herd: 2,
      }),
    });
    expect(result.expansionTerms).not.toContain("kangaroo");
    expect(result.expansionTerms).not.toContain("ubiquitous");
    expect(result.expansionTerms).not.toContain("ok");
    expect(result.expansionTerms).not.toContain("an");
    expect(result.expansionTerms).not.toContain("rareterm");
    expect(result.expansionTerms).not.toContain("rareterm2");
    expect(result.expansionTerms).toContain("stripe");
    expect(result.expansionTerms).toContain("pattern");
  });

  test("lambda = 0 collapses the expansion to the query model", () => {
    const result = rm3({ options: { lambda: 0 } });
    expect(result.gated).toBe(true);
    expect(result.expansionTerms).toEqual([]);
  });

  test("m limits the relevance model to the top head documents", () => {
    const head = [
      { content: "zebra stripe pattern camouflage", score: 1 },
      { content: "middleterm stripe pattern", score: 0.6 },
      { content: "predator grassland herd", score: 0.4 },
    ];
    const table = docFreqOf({
      ...{
        zebra: 5,
        stripe: 3,
        pattern: 3,
        camouflage: 3,
        predator: 3,
        herd: 2,
        grassland: 2,
      },
      middleterm: 2,
    });
    const topOnly = rm3({ head, docFreqFor: table, options: { m: 1 } });
    expect(topOnly.expansionTerms).not.toContain("middleterm");
    const multi = rm3({ head, docFreqFor: table });
    expect(multi.expansionTerms).toContain("middleterm");

    // `m` is clamped to at most 3: a larger value must not change the result.
    const clamped = rm3({ head, docFreqFor: table, options: { m: 9 } });
    expect(clamped.expansionTerms).toEqual(multi.expansionTerms);
  });

  test("maxTerms caps the emitted terms", () => {
    const result = rm3({ options: { maxTerms: 2 } });
    expect(result.expansionTerms).toHaveLength(2);
    expect(result.gated).toBe(true);
    const none = rm3({ options: { maxTerms: 0 } });
    expect(none.expansionTerms).toEqual([]);
  });

  test("a non-positive head still produces a uniform relevance model", () => {
    const head = [
      { content: "zebra stripe pattern camouflage", score: 0 },
      { content: "stripe pattern predator herd", score: 0 },
      { content: "camouflage predator grassland", score: 0 },
    ];
    const result = rm3({ head });
    expect(result.gated).toBe(true);
    expect(result.expansionTerms.length).toBeGreaterThan(0);
  });

  test("interpolates the query model (non-zero term score from p(w|Q))", () => {
    // A query term that also appears in the head cannot be emitted (query
    // tokens are excluded), but a term shared between the query model and the
    // relevance model is scored by the mixture. Here "stripe" stays a query
    // token, and "kangaroo" only exists in the query, so the emitted set must
    // still exclude the query tokens.
    const result = rm3({
      queryTokens: ["kangaroo", "stripe", "marsupial", "outback"],
      options: { lambda: 0.6 },
    });
    expect(result.coverage1).toBe(0.25);
    expect(result.gated).toBe(true);
    expect(result.expansionTerms).not.toContain("stripe");
  });

  test("is deterministic and leaves the input head untouched", () => {
    const first = rm3();
    const second = rm3();
    expect(first).toEqual(second);
    expect(RM3_HEAD.map((document) => document.content)).toEqual([
      "zebra stripe pattern camouflage",
      "stripe pattern predator herd",
      "camouflage predator grassland",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. Temporal cue detection
// ---------------------------------------------------------------------------

describe("hasTemporalCue", () => {
  test("an explicit intent opens the window", () => {
    const intent = {
      preferRecent: true,
      preferOlder: false,
      hasCue: true,
    };
    expect(hasTemporalCue({ intent, query: "" })).toBe(true);
    expect(hasTemporalCue({ intent, decompositionKind: "temporal", query: "" })).toBe(
      true,
    );
  });

  test("recognises English and German evolution cues", () => {
    for (const query of [
      "How has the pricing changed since 2020?",
      "What did it used to cost before the update?",
      "Give me the timeline of the rollout",
      "What is the current policy?",
      "Wie war das früher geregelt?",
      "Was ist aktuell die Frist?",
      "Zeig mir den Verlauf der Kündigung",
      "Welche Entwicklung gab es seit 2019?",
    ]) {
      expect(hasTemporalCue({ intent: null, query })).toBe(true);
    }
  });

  test("leaves ordinary factoid queries closed", () => {
    for (const query of [
      "What is the capital of France?",
      "Who wrote the report?",
      "lastly, summarise the budget",
      "Was ist die Hauptstadt von Frankreich?",
    ]) {
      expect(hasTemporalCue({ intent: null, query })).toBe(false);
    }
    expect(hasTemporalCue({ intent: undefined, query: undefined as unknown as string })).toBe(
      false,
    );
  });

  test("a decomposition kind alone does not open the window", () => {
    expect(
      hasTemporalCue({
        intent: null,
        decompositionKind: "temporal",
        query: "Who wrote the report?",
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Eight-bucket temporal window coverage
// ---------------------------------------------------------------------------

const DAY_ZERO = Date.UTC(2024, 0, 1);
const HOUR = 3_600_000;

interface DatedItem {
  id: string;
  score: number;
  anchorMs?: number;
}

function datedFixture(): DatedItem[] {
  return [
    { id: "a", score: 0.9, anchorMs: DAY_ZERO + HOUR },
    { id: "b", score: 0.8, anchorMs: DAY_ZERO + 25 * HOUR },
    { id: "c", score: 0.7, anchorMs: DAY_ZERO + 49 * HOUR },
    { id: "d", score: 0.95, anchorMs: DAY_ZERO + 2 * HOUR },
    { id: "e", score: 0.99 },
  ];
}

describe("selectWithTemporalCoverage", () => {
  test("passes through an undated list unchanged (gated false, zero stats)", () => {
    const candidates = [
      { id: "x", score: 0.9 },
      { id: "y", score: 0.8 },
    ];
    const result = selectWithTemporalCoverage(candidates, 2);
    expect(result.order).toEqual(candidates);
    expect(result.gated).toBe(false);
    expect(result.buckets).toBe(0);
    expect(result.filled).toBe(0);
    expect(result.emptyBuckets).toBe(0);
    expect(result.spanMs).toBe(0);
  });

  test("passes through when fewer than two candidates carry a date", () => {
    const result = selectWithTemporalCoverage(
      [
        { id: "dated", score: 1, anchorMs: DAY_ZERO },
        { id: "undated", score: 0.9 },
        { id: "also-undated", score: 0.8 },
      ],
      3,
    );
    expect(result.gated).toBe(false);
    expect(result.order.map((item) => item.id)).toEqual([
      "dated",
      "undated",
      "also-undated",
    ]);
  });

  test("passes through a single-day span and a span below minSpanMs", () => {
    const sameDay = selectWithTemporalCoverage(
      [
        { id: "morning", score: 0.9, anchorMs: DAY_ZERO + HOUR },
        { id: "evening", score: 0.8, anchorMs: DAY_ZERO + 20 * HOUR },
      ],
      2,
    );
    expect(sameDay.gated).toBe(false);

    const tooShort = selectWithTemporalCoverage(
      [
        { id: "first", score: 0.9, anchorMs: DAY_ZERO },
        { id: "later", score: 0.8, anchorMs: DAY_ZERO + 2 * DAY_MS },
      ],
      2,
      { minSpanMs: 3 * DAY_MS },
    );
    expect(tooShort.gated).toBe(false);
    expect(tooShort.order.map((item) => item.id)).toEqual(["first", "later"]);
  });

  test("takes one best item per non-empty bucket in chronological order", () => {
    const candidates = datedFixture();
    const result = selectWithTemporalCoverage(candidates, 3);
    expect(result.gated).toBe(true);
    expect(result.buckets).toBe(8);
    expect(result.filled).toBe(3);
    expect(result.emptyBuckets).toBe(5);
    expect(result.spanMs).toBe(48 * HOUR);
    // Bucket 0 keeps d (0.95 > 0.9), then bucket 4 (b), then bucket 7 (c).
    expect(result.order.map((item) => item.id)).toEqual(["d", "b", "c"]);
  });

  test("fills the rest of the window from the original score order", () => {
    const candidates = datedFixture();
    const result = selectWithTemporalCoverage(candidates, 5);
    expect(result.order.map((item) => item.id)).toEqual(["d", "b", "c", "a", "e"]);
  });

  test("deduplicates by id and never exceeds slots", () => {
    const duplicate: DatedItem = {
      id: "d",
      score: 0.94,
      anchorMs: DAY_ZERO + 3 * HOUR,
    };
    const candidates = [...datedFixture(), duplicate];
    const result = selectWithTemporalCoverage(candidates, 3);
    expect(result.order).toHaveLength(3);
    expect(new Set(result.order.map((item) => item.id)).size).toBe(3);
    expect(result.order.filter((item) => item.id === "d")).toHaveLength(1);
  });

  test("a duplicate id at the top of a bucket does not starve its next candidate", () => {
    // `b` appears in bucket 0 (best) and again in bucket 4 (best there too).
    // The second `b` must be skipped inside the bucket, letting `g` fill the
    // bucket instead of leaving bucket 4 empty for the tail.
    const candidates: DatedItem[] = [
      { id: "b", score: 0.99, anchorMs: DAY_ZERO + HOUR },
      { id: "b", score: 0.98, anchorMs: DAY_ZERO + 25 * HOUR },
      { id: "g", score: 0.5, anchorMs: DAY_ZERO + 26 * HOUR },
      { id: "c", score: 0.7, anchorMs: DAY_ZERO + 49 * HOUR },
    ];
    const result = selectWithTemporalCoverage(candidates, 3);
    expect(result.gated).toBe(true);
    expect(result.order.map((item) => item.id)).toEqual(["b", "g", "c"]);
    expect(new Set(result.order.map((item) => item.id)).size).toBe(3);
  });

  test("honours a custom bucket count", () => {
    const result = selectWithTemporalCoverage(datedFixture(), 3, { buckets: 2 });
    expect(result.buckets).toBe(2);
    expect(result.filled).toBe(2);
    expect(result.emptyBuckets).toBe(0);
    // Bucket 0 has a/d (d best); bucket 1 has b/c (b best).
    expect(result.order.map((item) => item.id)).toEqual(["d", "b", "a"]);
  });

  test("returns nothing for zero slots", () => {
    const result = selectWithTemporalCoverage(datedFixture(), 0);
    expect(result.order).toEqual([]);
    expect(result.gated).toBe(false);
  });

  test("is deterministic and does not reorder the caller's array", () => {
    const candidates = datedFixture();
    const original = candidates.map((item) => item.id);
    const first = selectWithTemporalCoverage(candidates, 5);
    const second = selectWithTemporalCoverage(candidates, 5);
    expect(first).toEqual(second);
    expect(candidates.map((item) => item.id)).toEqual(original);
  });
});

// ---------------------------------------------------------------------------
// 5. Aspect-covered dedup with tail backfill
// ---------------------------------------------------------------------------

interface VectorItem {
  id: string;
  score: number;
  content: string;
  vector?: Float32Array;
}

const FACETS = [{ tokens: ["pricing"] }, { tokens: ["refund"] }];

describe("selectAspectCoveredWithDedup", () => {
  test("skips a near-duplicate of an already selected item", () => {
    const items: VectorItem[] = [
      {
        id: "a",
        score: 0.9,
        content: "pricing tier enterprise",
        vector: new Float32Array([1, 0]),
      },
      {
        id: "b",
        score: 0.88,
        content: "pricing tier enterprise",
        vector: new Float32Array([0.999, 0.001]),
      },
      {
        id: "c",
        score: 0.7,
        content: "refund policy window",
        vector: new Float32Array([0, 1]),
      },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      2,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["a", "c"]);
    expect(result.deduped).toBe(1);
    expect(result.backfilled).toBe(0);
  });

  test("backfills from the tail so dedup never shrinks the window", () => {
    const items: VectorItem[] = [
      {
        id: "a",
        score: 0.9,
        content: "pricing tier enterprise",
        vector: new Float32Array([1, 0]),
      },
      {
        id: "b",
        score: 0.88,
        content: "pricing tier enterprise",
        vector: new Float32Array([0.999, 0.001]),
      },
      {
        id: "c",
        score: 0.7,
        content: "refund policy window",
        vector: new Float32Array([0, 1]),
      },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      3,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(result.selected).toHaveLength(3);
    expect(result.selected.map((item) => item.id)).toEqual(["a", "c", "b"]);
    expect(result.backfilled).toBe(1);
    expect(result.deduped).toBe(1);
  });

  test("marginal facet coverage beats a higher-scored paraphrase (positive control)", () => {
    const items: VectorItem[] = [
      {
        id: "a",
        score: 0.9,
        content: "pricing tier enterprise",
        vector: new Float32Array([1, 0]),
      },
      {
        id: "b",
        score: 0.89,
        content: "pricing tier enterprise",
        vector: new Float32Array([1, 1]),
      },
      {
        id: "c",
        score: 0.6,
        content: "refund policy window",
        vector: new Float32Array([0, 1]),
      },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      2,
      (item) => item.vector,
      0.93,
      {
        facets: FACETS,
        contentOf: (item) => item.content,
        coverageWeight: 0.8,
        relevanceWeight: 0.1,
        noveltyWeight: 0.1,
      },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["a", "c"]);
  });

  test("zero-norm and missing vectors never count as duplicates", () => {
    const items: VectorItem[] = [
      {
        id: "a",
        score: 0.9,
        content: "pricing tier",
        vector: new Float32Array([0, 0]),
      },
      {
        id: "b",
        score: 0.8,
        content: "pricing tier",
        vector: new Float32Array([0, 0]),
      },
      { id: "c", score: 0.7, content: "refund policy" },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      3,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(result.deduped).toBe(0);
  });

  test("vectors of different dimensions are never cosine duplicates", () => {
    // A 2-d and a 3-d vector share a prefix; truncating to the shorter length
    // would fabricate cosine 1 and drop the second item as a duplicate.
    const items: VectorItem[] = [
      {
        id: "a",
        score: 0.9,
        content: "pricing tier",
        vector: new Float32Array([1, 0]),
      },
      {
        id: "b",
        score: 0.8,
        content: "pricing tier",
        vector: new Float32Array([1, 0, 0]),
      },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      2,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["a", "b"]);
    expect(result.deduped).toBe(0);
  });

  test("falls back to relevance order when there are no facets", () => {
    const items: VectorItem[] = [
      { id: "a", score: 0.2, content: "one", vector: new Float32Array([1, 0]) },
      { id: "b", score: 0.9, content: "two", vector: new Float32Array([0, 1]) },
      { id: "c", score: 0.5, content: "three", vector: new Float32Array([1, 1]) },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      2,
      (item) => item.vector,
      0.99,
      { facets: [], contentOf: (item) => item.content },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["b", "c"]);
  });

  test("supports a custom score accessor and a disabled threshold", () => {
    const items = [
      { id: "a", content: "pricing", rank: 1, vector: new Float32Array([1, 0]) },
      { id: "b", content: "pricing", rank: 2, vector: new Float32Array([1, 0.01]) },
    ];
    const result = selectAspectCoveredWithDedup(
      items,
      2,
      (item) => item.vector,
      Number.POSITIVE_INFINITY,
      {
        facets: FACETS,
        contentOf: (item) => item.content,
        scoreOf: (item) => 1 / item.rank,
      },
    );
    expect(result.selected.map((item) => item.id)).toEqual(["a", "b"]);
    expect(result.deduped).toBe(0);
  });

  test("handles k = 0, k > length and an empty input", () => {
    const empty = selectAspectCoveredWithDedup([], 3, () => undefined, 0.93, {
      facets: FACETS,
      contentOf: () => "",
    });
    expect(empty).toEqual({ selected: [], backfilled: 0, deduped: 0 });

    const items: VectorItem[] = [
      { id: "a", score: 0.9, content: "pricing", vector: new Float32Array([1, 0]) },
      { id: "b", score: 0.8, content: "refund", vector: new Float32Array([0, 1]) },
    ];
    expect(
      selectAspectCoveredWithDedup(items, 0, (item) => item.vector, 0.93, {
        facets: FACETS,
        contentOf: (item) => item.content,
      }).selected,
    ).toEqual([]);
    const all = selectAspectCoveredWithDedup(
      items,
      10,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(all.selected.map((item) => item.id)).toEqual(["a", "b"]);
  });

  test("is deterministic on ties", () => {
    const items: VectorItem[] = [
      { id: "a", score: 0.9, content: "pricing", vector: new Float32Array([1, 0]) },
      { id: "b", score: 0.9, content: "pricing", vector: new Float32Array([0, 1]) },
    ];
    const first = selectAspectCoveredWithDedup(
      items,
      1,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    const second = selectAspectCoveredWithDedup(
      items,
      1,
      (item) => item.vector,
      0.93,
      { facets: FACETS, contentOf: (item) => item.content },
    );
    expect(first).toEqual(second);
    expect(first.selected.map((item) => item.id)).toEqual(["a"]);
  });
});

// ---------------------------------------------------------------------------
// 6. Coverage-shaped ordering
// ---------------------------------------------------------------------------

describe("selectCoverageShaped", () => {
  const candidates = [
    { id: "a", score: 1, content: "pricing tier enterprise" },
    { id: "b", score: 0.9, content: "pricing tier enterprise" },
    { id: "c", score: 0.5, content: "refund policy window" },
  ];

  test("orders by marginal facet coverage (positive control)", () => {
    const result = selectCoverageShaped({
      candidates,
      facets: FACETS,
      slots: 2,
      relevanceWeight: 0.1,
      coverageWeight: 0.8,
      noveltyWeight: 0.1,
    });
    expect(result.order).toEqual(["a", "c"]);
    expect(result.coverageGain).toBeCloseTo(1, 10);
  });

  test("reports partial coverage and honours facet weights", () => {
    const result = selectCoverageShaped({
      candidates,
      facets: [
        { tokens: ["pricing"], weight: 1 },
        { tokens: ["refund"], weight: 3 },
      ],
      slots: 1,
      relevanceWeight: 0.1,
      coverageWeight: 0.8,
      noveltyWeight: 0.1,
    });
    expect(result.order).toEqual(["a"]);
    expect(result.coverageGain).toBeCloseTo(0.25, 10);
  });

  test("falls back to relevance order when there are no facets", () => {
    const result = selectCoverageShaped({
      candidates,
      facets: [],
      slots: 3,
    });
    expect(result.order).toEqual(["a", "b", "c"]);
    expect(result.coverageGain).toBe(0);
  });

  test("handles slots <= 0, duplicate ids and explicit tokens", () => {
    expect(
      selectCoverageShaped({ candidates, facets: FACETS, slots: 0 }),
    ).toEqual({ order: [], coverageGain: 0 });

    const withTokenOverride = selectCoverageShaped({
      candidates: [
        { id: "a", score: 1, tokens: ["pricing"] },
        { id: "a", score: 0.9, tokens: ["refund"] },
        { id: "b", score: 0.8, tokens: ["refund"] },
      ],
      facets: FACETS,
      slots: 2,
    });
    expect(withTokenOverride.order).toHaveLength(2);
    expect(new Set(withTokenOverride.order).size).toBe(2);
  });

  test("is deterministic on ties", () => {
    const tied = [
      { id: "b", score: 0.5, content: "delta" },
      { id: "a", score: 0.5, content: "delta" },
    ];
    const first = selectCoverageShaped({ candidates: tied, facets: [], slots: 2 });
    const second = selectCoverageShaped({ candidates: tied, facets: [], slots: 2 });
    expect(first).toEqual(second);
    // Equal score and equal content: ids resolve the tie lexically.
    expect(first.order).toEqual(["a", "b"]);
  });
});

// ---------------------------------------------------------------------------
// 7. facet-coverage novelty term (backwards compatibility)
// ---------------------------------------------------------------------------

describe("selectNoisyOrFacetSet novelty term", () => {
  const facets = [
    { id: "facet:0", label: "pricing", tokens: ["pricing"], weight: 1 },
    { id: "facet:1", label: "refund", tokens: ["refund"], weight: 1 },
  ];

  function noisy(extra: {
    noveltyWeight?: number;
    noveltyOf?: (id: string, selectedIds: readonly string[]) => number;
  }) {
    return selectNoisyOrFacetSet({
      query: "pricing and refund",
      candidates: [
        {
          id: "a",
          score: 1,
          content: "pricing tier",
          facetProbabilities: { "facet:0": 1, "facet:1": 0 },
        },
        {
          id: "b",
          score: 0.95,
          content: "pricing tier",
          facetProbabilities: { "facet:0": 1, "facet:1": 0 },
        },
        {
          id: "c",
          score: 0.6,
          content: "refund window",
          facetProbabilities: { "facet:0": 0, "facet:1": 1 },
        },
      ],
      facets,
      budget: 2,
      ...extra,
    });
  }

  test("omitted noveltyWeight is byte-identical to an explicit 0", () => {
    const baseline = noisy({});
    const explicitZero = noisy({
      noveltyWeight: 0,
      noveltyOf: () => 1,
    });
    expect(JSON.stringify(explicitZero)).toBe(JSON.stringify(baseline));
    expect(explicitZero.selectedIds).toEqual(["a", "c"]);
  });

  test("a novelty term can promote a lower-coverage candidate", () => {
    const calls: Array<readonly string[]> = [];
    const result = noisy({
      noveltyWeight: 1,
      noveltyOf: (id, selectedIds) => {
        calls.push(selectedIds);
        return id === "c" ? 1 : 0;
      },
    });
    // Without novelty the set is [a, c]; with c novelty-boosted, c is taken
    // first and the pricing facet is filled by a afterwards.
    expect(result.selectedIds).toEqual(["c", "a"]);
    // The novelty callback sees the ids selected so far; the first call is empty.
    expect(calls[0]).toEqual([]);
    expect(calls).toContainEqual(["c"]);
  });

  test("clamps novelty values and tolerates non-finite values", () => {
    const baseline = noisy({});
    const nan = noisy({ noveltyWeight: 1, noveltyOf: () => Number.NaN });
    expect(nan.selectedIds).toEqual(baseline.selectedIds);
    // 99 clamps to 1 for every candidate, so the ordering cannot change.
    const huge = noisy({ noveltyWeight: 1, noveltyOf: () => 99 });
    expect(huge.selectedIds).toEqual(baseline.selectedIds);
    const negativeWeight = noisy({ noveltyWeight: -1, noveltyOf: () => 1 });
    expect(negativeWeight.selectedIds).toEqual(baseline.selectedIds);
  });
});

// ---------------------------------------------------------------------------
// 8. Dense query-centroid blending
// ---------------------------------------------------------------------------

function l2(vector: Float32Array): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

function cosine(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

describe("blendQueryCentroid", () => {
  test("blends toward the centroid mean and L2-normalizes (positive control)", () => {
    const queryVector = new Float32Array([1, 0, 0]);
    const result = blendQueryCentroid({
      queryVector,
      centroid: new Float32Array([0.5, 0.5, 0]),
    });
    expect(result.applied).toBe(true);
    expect(l2(result.vector)).toBeCloseTo(1, 6);
    expect(result.vector[0]).toBeGreaterThan(0.9);
    expect(result.vector[1]).toBeGreaterThan(0);
    expect(result.vector[1]).toBeCloseTo(result.vector[2] ?? 0, 6);
    expect(cosine(result.vector, queryVector)).toBeGreaterThan(0.99);
  });

  test("uses the default beta when beta is omitted or non-finite", () => {
    const queryVector = new Float32Array([1, 0, 0]);
    const centroid = new Float32Array([0.5, 0.5, 0]);
    const explicit = blendQueryCentroid({ queryVector, centroid, beta: DEFAULT_CENTROID_BETA });
    const omitted = blendQueryCentroid({ queryVector, centroid });
    const nan = blendQueryCentroid({ queryVector, centroid, beta: Number.NaN });
    expect(omitted).toEqual(explicit);
    expect(nan).toEqual(explicit);
  });

  test("beta = 0 normalizes the query without shifting it", () => {
    const result = blendQueryCentroid({
      queryVector: [3, 4],
      centroid: [10, 10],
      beta: 0,
    });
    expect(result.applied).toBe(true);
    expect(result.vector[0]).toBeCloseTo(0.6, 6);
    expect(result.vector[1]).toBeCloseTo(0.8, 6);
  });

  test("a negative beta moves the query away from the centroid", () => {
    const queryVector = new Float32Array([1, 0, 0]);
    const centroid = new Float32Array([0.5, 0.5, 0]);
    const toward = blendQueryCentroid({ queryVector, centroid });
    const away = blendQueryCentroid({ queryVector, centroid, beta: -0.25 });
    expect(cosine(toward.vector, [0.5, 0.5, 0])).toBeGreaterThan(
      cosine(away.vector, [0.5, 0.5, 0]),
    );
  });

  test("fails closed on mismatched dimensions", () => {
    const queryVector = new Float32Array([1, 0]);
    const result = blendQueryCentroid({
      queryVector,
      centroid: new Float32Array([0.5, 0.5, 0.5]),
    });
    expect(result.applied).toBe(false);
    expect(result.used).toBe(0);
    expect(Array.from(result.vector)).toEqual([1, 0]);
  });

  test("fails closed on an empty centroid", () => {
    const result = blendQueryCentroid({ queryVector: [1, 0], centroid: [] });
    expect(result.applied).toBe(false);
    expect(Array.from(result.vector)).toEqual([1, 0]);
  });

  test("fails closed on a zero query vector and on non-finite components", () => {
    const zero = blendQueryCentroid({
      queryVector: [0, 0],
      centroid: [1, 1],
    });
    expect(zero.applied).toBe(false);
    expect(Array.from(zero.vector)).toEqual([0, 0]);

    const badQuery = blendQueryCentroid({
      queryVector: [1, Number.NaN],
      centroid: [1, 1],
    });
    expect(badQuery.applied).toBe(false);

    const badCentroid = blendQueryCentroid({
      queryVector: [1, 0],
      centroid: [1, Number.POSITIVE_INFINITY],
    });
    expect(badCentroid.applied).toBe(false);
  });

  test("fails closed on a zero-norm centroid instead of pretending a blend", () => {
    const result = blendQueryCentroid({
      queryVector: [3, 4],
      centroid: [0, 0],
      beta: 0.5,
    });
    expect(result.applied).toBe(false);
    expect(result.used).toBe(0);
    expect(result.beta).toBe(0.5);
    expect(Array.from(result.vector)).toEqual([3, 4]);
  });

  test("a zero centroid mean on a non-zero centroid still normalizes the query", () => {
    const result = blendQueryCentroid({
      queryVector: [3, 4],
      centroid: [2, -2],
    });
    expect(result.applied).toBe(true);
    expect(result.used).toBe(2);
    expect(result.beta).toBe(DEFAULT_CENTROID_BETA);
    expect(result.vector[0]).toBeCloseTo(0.6, 6);
    expect(result.vector[1]).toBeCloseTo(0.8, 6);
  });

  test("returns a copy and is deterministic", () => {
    const queryVector = new Float32Array([1, 0, 0]);
    const centroid = new Float32Array([0.5, 0.5, 0]);
    const first = blendQueryCentroid({ queryVector, centroid });
    const second = blendQueryCentroid({ queryVector, centroid });
    expect(first).toEqual(second);
    expect(queryVector[0]).toBe(1);
    expect(centroid[1]).toBe(0.5);
    expect(first.vector).not.toBe(queryVector);
  });
});

// ---------------------------------------------------------------------------
// 9. Deterministic context headers
// ---------------------------------------------------------------------------

describe("buildDeterministicContextHeader", () => {
  test("builds the full header (positive control)", () => {
    const header = buildDeterministicContextHeader({
      title: "Pricing",
      section: "Enterprise",
      assertedDateMs: Date.UTC(2024, 4, 17),
      neighborSentence: "It costs 40 euros per seat.",
      chunkContent: "The clause takes effect in July.",
    });
    expect(header).toBe(
      "Pricing — Enterprise — 2024-05-17. It costs 40 euros per seat.",
    );
  });

  test("omits empty fields and only joins the present ones", () => {
    expect(
      buildDeterministicContextHeader({
        title: "Pricing",
        section: "Enterprise",
        neighborSentence: "It costs 40 euros.",
      }),
    ).toBe("Pricing — Enterprise. It costs 40 euros.");
    expect(
      buildDeterministicContextHeader({
        title: "Pricing",
        chunkContent: "Unrelated text.",
      }),
    ).toBe("Pricing");
    expect(
      buildDeterministicContextHeader({
        assertedDateMs: Date.UTC(2024, 0, 5),
        chunkContent: "Unrelated text.",
      }),
    ).toBe("2024-01-05");
    expect(
      buildDeterministicContextHeader({
        neighborSentence: "It costs 40 euros.",
        chunkContent: "Unrelated text.",
      }),
    ).toBe("It costs 40 euros.");
  });

  test("drops a neighbour sentence that is already verbatim in the chunk", () => {
    const header = buildDeterministicContextHeader({
      title: "Pricing",
      neighborSentence: "It costs  40 euros.",
      chunkContent: "The clause: It costs 40 euros. Then it changes.",
    });
    expect(header).toBe("Pricing");

    const onlyNeighbour = buildDeterministicContextHeader({
      neighborSentence: "It costs 40 euros.",
      chunkContent: "It costs 40 euros.",
    });
    expect(onlyNeighbour).toBeUndefined();
  });

  test("returns undefined when nothing meaningful can be added", () => {
    expect(buildDeterministicContextHeader({})).toBeUndefined();
    expect(
      buildDeterministicContextHeader({
        title: "   ",
        section: "",
        neighborSentence: "   ",
        chunkContent: "content",
      }),
    ).toBeUndefined();
    expect(
      buildDeterministicContextHeader({
        assertedDateMs: Number.NaN,
        chunkContent: "content",
      }),
    ).toBeUndefined();
  });

  test("omits implausible dates", () => {
    expect(
      buildDeterministicContextHeader({
        title: "Pricing",
        assertedDateMs: Date.UTC(12000, 0, 1),
        chunkContent: "content",
      }),
    ).toBe("Pricing");
    expect(
      buildDeterministicContextHeader({
        title: "Pricing",
        assertedDateMs: Number.POSITIVE_INFINITY,
        chunkContent: "content",
      }),
    ).toBe("Pricing");
  });

  test("trims to maxChars at a word boundary", () => {
    const header = buildDeterministicContextHeader({
      title: "Quarterly enterprise pricing review",
      maxChars: 20,
      chunkContent: "content",
    });
    expect(header).toBe("Quarterly enterprise");
    expect((header ?? "").length).toBeLessThanOrEqual(20);
  });

  test("uses the default cap for unusable maxChars values", () => {
    for (const maxChars of [0, -10, Number.NaN]) {
      const header = buildDeterministicContextHeader({
        title: "Pricing",
        maxChars,
        chunkContent: "content",
      });
      expect(header).toBe("Pricing");
    }
    expect(DEFAULT_CONTEXT_HEADER_MAX_CHARS).toBe(240);
  });

  test("collapses whitespace, pads dates and is deterministic", () => {
    const input = {
      title: "  Pricing   policy ",
      section: "Enterprise\tterms",
      assertedDateMs: Date.UTC(2024, 0, 5),
      neighborSentence: " It   costs 40 euros. ",
      chunkContent: "Unrelated content.",
    };
    const first = buildDeterministicContextHeader(input);
    const second = buildDeterministicContextHeader(input);
    expect(first).toBe(
      "Pricing policy — Enterprise terms — 2024-01-05. It costs 40 euros.",
    );
    expect(second).toBe(first);
  });
});

// ---------------------------------------------------------------------------
// 10. Sentence↔entity bridge activation
// ---------------------------------------------------------------------------

function mention(
  entityId: string,
  sentenceIndex: number,
  kind: SentenceMention["kind"] = "explicit",
): SentenceMention {
  return { evidenceId: "ev1", sentenceIndex, entityId, kind };
}

describe("activateMentionBridges", () => {
  test("seeds primary/explicit/incidental class weights", () => {
    const result = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0, weight: 1 }],
      mentions: [
        mention("subject", 0, "primary"),
        mention("object", 0, "explicit"),
        mention("aside", 0, "incidental"),
      ],
    });
    const byId = new Map(result.map((entry) => [entry.entityId, entry.activation]));
    expect(byId.get("subject")).toBeCloseTo(1, 6);
    expect(byId.get("object")).toBeCloseTo(0.8, 6);
    expect(byId.get("aside")).toBeCloseTo(0.4, 6);
    expect(result.map((entry) => entry.entityId)).toEqual([
      "subject",
      "object",
      "aside",
    ]);
  });

  test("propagates activation across bridging sentences (positive control)", () => {
    const mentions = [
      mention("alpha", 0, "primary"),
      mention("beta", 0, "explicit"),
      mention("beta", 1, "explicit"),
      mention("gamma", 1, "incidental"),
    ];
    const oneRound = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions,
      iterations: 1,
    });
    const twoRounds = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions,
      iterations: 2,
    });
    const gammaOne = oneRound.find((entry) => entry.entityId === "gamma");
    const gammaTwo = twoRounds.find((entry) => entry.entityId === "gamma");
    // One round already reaches the bridge sentence (0.85 · 0.4 · 0.8 · 0.8);
    // a second round strengthens it through the beta activation it earned.
    expect(gammaOne?.activation).toBeCloseTo(0.2176, 4);
    expect(gammaTwo?.activation).toBeCloseTo(0.3033344, 4);
    expect(gammaTwo?.activation ?? 0).toBeGreaterThan(gammaOne?.activation ?? 0);

    const betaTwo = twoRounds.find((entry) => entry.entityId === "beta");
    expect(betaTwo?.activation).toBeGreaterThan(0.8);
    expect(twoRounds.map((entry) => entry.entityId)).toEqual([
      "beta",
      "alpha",
      "gamma",
    ]);
  });

  test("never loses activation: more iterations are monotone", () => {
    const mentions = [
      mention("alpha", 0, "primary"),
      mention("beta", 0, "explicit"),
      mention("beta", 1, "explicit"),
      mention("gamma", 1, "incidental"),
    ];
    const activations = [1, 2, 3].map((iterations) => {
      const result = activateMentionBridges({
        seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
        mentions,
        iterations,
      });
      return new Map(result.map((entry) => [entry.entityId, entry.activation]));
    });
    for (const entityId of ["alpha", "beta", "gamma"]) {
      const one = activations[0]?.get(entityId) ?? 0;
      const two = activations[1]?.get(entityId) ?? 0;
      const three = activations[2]?.get(entityId) ?? 0;
      expect(two).toBeGreaterThanOrEqual(one);
      expect(three).toBeGreaterThanOrEqual(two);
    }
  });

  test("minActivation only prunes: every requested round runs first", () => {
    const mentions = [
      mention("alpha", 0, "primary"),
      mention("beta", 0, "explicit"),
      mention("beta", 1, "explicit"),
      mention("gamma", 1, "incidental"),
    ];
    const seeds = [{ evidenceId: "ev1", sentenceIndex: 0 }];
    const twoRounds = activateMentionBridges({
      seeds,
      mentions,
      iterations: 2,
      minActivation: 0.6,
    });
    const threeRounds = activateMentionBridges({
      seeds,
      mentions,
      iterations: 3,
      minActivation: 0.6,
    });
    const betaTwo = twoRounds.find((entry) => entry.entityId === "beta");
    const betaThree = threeRounds.find((entry) => entry.entityId === "beta");
    // `minActivation: 0.6` must not act as a convergence threshold (which would
    // stop after round 1 at beta ≈ 1.115). All three rounds run, then gamma
    // (0.35) is pruned from the output.
    expect(betaTwo?.activation).toBeCloseTo(1.2866688, 4);
    expect(betaThree?.activation).toBeCloseTo(1.3998956, 4);
    expect(betaThree?.activation ?? 0).toBeGreaterThan(betaTwo?.activation ?? 0);
    expect(threeRounds.map((entry) => entry.entityId)).toEqual(["beta", "alpha"]);
    expect(threeRounds.some((entry) => entry.entityId === "gamma")).toBe(false);
  });

  test("damping 0 disables propagation", () => {
    const result = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions: [
        mention("alpha", 0, "primary"),
        mention("beta", 0, "explicit"),
        mention("beta", 1, "explicit"),
        mention("gamma", 1, "incidental"),
      ],
      damping: 0,
      iterations: 3,
    });
    expect(result.map((entry) => entry.entityId)).toEqual(["alpha", "beta"]);
    expect(result.some((entry) => entry.entityId === "gamma")).toBe(false);
  });

  test("prunes below minActivation and caps at maxEntities", () => {
    const mentions = [
      mention("alpha", 0, "primary"),
      mention("beta", 0, "explicit"),
      mention("beta", 1, "explicit"),
      mention("gamma", 1, "incidental"),
    ];
    const pruned = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions,
      minActivation: 0.5,
    });
    // beta's bridge activation outranks its 0.8 seed; gamma (0.30) is pruned.
    expect(pruned.map((entry) => entry.entityId)).toEqual(["beta", "alpha"]);

    const capped = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions,
      maxEntities: 1,
    });
    expect(capped).toHaveLength(1);
    expect(capped[0]?.entityId).toBe("beta");
  });

  test("returns an empty list without seeds, mentions or a matching seed sentence", () => {
    expect(activateMentionBridges({ seeds: [], mentions: [mention("a", 0)] })).toEqual([]);
    expect(
      activateMentionBridges({
        seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
        mentions: [],
      }),
    ).toEqual([]);
    expect(
      activateMentionBridges({
        seeds: [{ evidenceId: "missing", sentenceIndex: 9 }],
        mentions: [mention("a", 0)],
      }),
    ).toEqual([]);
    expect(
      activateMentionBridges({
        seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
        mentions: [mention("a", 0)],
        maxEntities: 0,
      }),
    ).toEqual([]);
  });

  test("honours explicit weights, unknown classes and duplicate mentions", () => {
    const result = activateMentionBridges({
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0, weight: 0.5 }],
      mentions: [
        { evidenceId: "ev1", sentenceIndex: 0, entityId: "override", weight: 0.2 },
        { evidenceId: "ev1", sentenceIndex: 0, entityId: "unknown", kind: "mystery" as never },
        mention("duplicate", 0, "incidental"),
        { evidenceId: "ev1", sentenceIndex: 0, entityId: "duplicate", kind: "explicit" },
      ],
    });
    const byId = new Map(result.map((entry) => [entry.entityId, entry.activation]));
    expect(byId.get("override")).toBeCloseTo(0.1, 6);
    expect(byId.get("unknown")).toBeCloseTo(0.4, 6);
    // The stronger duplicate mention wins: 0.5 seed × 0.8 explicit.
    expect(byId.get("duplicate")).toBeCloseTo(0.4, 6);
  });

  test("breaks ties by entity id and is deterministic", () => {
    const input = {
      seeds: [{ evidenceId: "ev1", sentenceIndex: 0 }],
      mentions: [mention("zebra", 0, "explicit"), mention("alpha", 0, "explicit")],
    };
    const first = activateMentionBridges(input);
    const second = activateMentionBridges(input);
    expect(first).toEqual(second);
    expect(first.map((entry) => entry.entityId)).toEqual(["alpha", "zebra"]);
    expect(first[0]?.activation).toBeCloseTo(first[1]?.activation ?? 0, 10);
  });
});

// ---------------------------------------------------------------------------
// 11. Purity invariants (no env-var or dataset gating in the new modules)
// ---------------------------------------------------------------------------

describe("Wave 35 leaf modules are pure", () => {
  const modules = [
    "query-prf.ts",
    "window-coverage.ts",
    "dense-prf.ts",
    "context-header.ts",
    "mention-activation.ts",
  ];

  test("no module reads process.env, the wall clock or randomness", () => {
    for (const moduleName of modules) {
      const source = readFileSync(new URL(`../src/${moduleName}`, import.meta.url), "utf8");
      expect(source).not.toContain("process.env");
      expect(source).not.toContain("Date.now");
      expect(source).not.toContain("Math.random");
      expect(source).not.toContain("CORTEX_");
    }
  });
});
