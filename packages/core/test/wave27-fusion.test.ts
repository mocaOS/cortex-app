/**
 * Wave 27A — score-calibrated convex-combination fusion.
 *
 * Bruch, Gai & Ingber (ACM TOIS 2023, arXiv:2210.11934) show the convex
 * combination of calibrated retrieval and rerank scores beats rank-only RRF,
 * and that the opposite holds when scores are uncalibrated. These tests pin
 * that split: a neural (GPU/ONNX) cross-encoder must be allowed to override a
 * stale pre-rerank head, the CPU reranker must stay on the exact rank-only RRF
 * weights, and neither path may mutate `candidate.score` (the `minRelevance`
 * abstention floor reads it).
 */

import { describe, expect, test } from "bun:test";

import {
  blendPostRerank,
  computeConvexHybridBonus,
  minMaxNormalize,
  normalizeRerankScores,
  rerankerFusionProfile,
  type PostRerankCandidate,
} from "../src/fusion.ts";

const ids = (candidates: PostRerankCandidate[]): string[] => candidates.map((c) => c.id);

/** Independent reference implementation of the engine's rank-only RRF blend. */
function rankOnlyReference(
  window: PostRerankCandidate[],
  rerankResults: Array<{ index: number; score: number }>,
  pprRankById: Map<string, number>,
  hopDiscoveryRank: Map<string, number>,
): Array<{ id: string; blended: number }> {
  const k = 20;
  const rrfTerm = (rank: number): number => 1 / (k + rank + 1);
  const pprWeightFor = (rank: number): number => (rank < 3 ? 0.25 : rank < 8 ? 0.1 : 0);
  const order = new Map<number, number>();
  rerankResults.forEach((entry, rank) => {
    if (!order.has(entry.index)) order.set(entry.index, rank);
  });
  return window
    .map((candidate, preRank) => {
      let blended =
        0.4 * rrfTerm(order.get(preRank) ?? window.length) + 0.35 * rrfTerm(preRank);
      const pprRank = pprRankById.get(candidate.id);
      if (pprRank !== undefined) blended += pprWeightFor(pprRank) * rrfTerm(pprRank);
      const hopRank = hopDiscoveryRank.get(candidate.id);
      if (hopRank !== undefined) blended += 0.25 * rrfTerm(hopRank);
      return { id: candidate.id, preRank, blended };
    })
    .sort((a, b) => b.blended - a.blended || a.preRank - b.preRank)
    .map(({ id, blended }) => ({ id, blended }));
}

describe("rerankerFusionProfile", () => {
  test("neural GPU and ONNX profiles trust calibrated scores", () => {
    for (const mode of ["gpu", "onnx"] as const) {
      const profile = rerankerFusionProfile(mode);
      expect(profile.mode).toBe(mode);
      expect(profile.useCalibratedScores).toBe(true);
      expect(profile.rerankWeight).toBe(0.68);
      expect(profile.preWeight).toBe(0.2);
      expect(profile.pprWeight).toBe(0.14);
      expect(profile.pprSupportWeight).toBe(0.06);
      expect(profile.hopWeight).toBe(0.18);
      expect(profile.pprBridgeTopRank).toBe(3);
      expect(profile.pprBridgeSupportRank).toBe(8);
      expect(profile.rrfK).toBe(20);
    }
  });

  test("CPU and unset modes stay on the rank-only RRF weights", () => {
    for (const profile of [rerankerFusionProfile("cpu"), rerankerFusionProfile(undefined)]) {
      expect(profile.mode).toBe("cpu");
      expect(profile.useCalibratedScores).toBe(false);
      expect(profile.rerankWeight).toBe(0.4);
      expect(profile.preWeight).toBe(0.35);
      expect(profile.pprWeight).toBe(0.25);
      expect(profile.pprSupportWeight).toBe(0.1);
      expect(profile.hopWeight).toBe(0.25);
      expect(profile.rrfK).toBe(20);
    }
  });
});

describe("minMaxNormalize", () => {
  test("empty map stays empty", () => {
    expect(minMaxNormalize(new Map()).size).toBe(0);
  });

  test("maps a span onto [0, 1]", () => {
    const out = minMaxNormalize(
      new Map([
        ["low", -2],
        ["mid", 0],
        ["high", 2],
      ]),
    );
    expect(out.get("low")).toBe(0);
    expect(out.get("mid")).toBe(0.5);
    expect(out.get("high")).toBe(1);
  });

  test("flat positive constant maps to 1, zero/negative to 0", () => {
    expect(minMaxNormalize(new Map([["a", 3], ["b", 3]])).get("a")).toBe(1);
    expect(minMaxNormalize(new Map([["a", 0], ["b", 0]])).get("a")).toBe(0);
    expect(minMaxNormalize(new Map([["a", -3], ["b", -3]])).get("a")).toBe(0);
  });

  test("non-finite entries map to 0 without poisoning the span", () => {
    const out = minMaxNormalize(
      new Map([
        ["nan", Number.NaN],
        ["inf", Number.POSITIVE_INFINITY],
        ["low", 1],
        ["high", 5],
      ]),
    );
    expect(out.get("nan")).toBe(0);
    expect(out.get("inf")).toBe(0);
    expect(out.get("low")).toBe(0);
    expect(out.get("high")).toBe(1);
    // A map of only non-finite values never produces NaN.
    const poison = minMaxNormalize(new Map([["x", Number.NaN]]));
    expect(poison.get("x")).toBe(0);
  });
});

describe("normalizeRerankScores", () => {
  test("empty and all-non-finite inputs yield an empty map", () => {
    expect(normalizeRerankScores([]).size).toBe(0);
    expect(
      normalizeRerankScores([
        { index: 0, score: Number.NaN },
        { index: 1, score: Number.POSITIVE_INFINITY },
      ]).size,
    ).toBe(0);
  });

  test("probability-calibrated scores stay bounded and order-preserving", () => {
    const out = normalizeRerankScores([
      { index: 0, score: 0.95 },
      { index: 1, score: 0.1 },
    ]);
    const strong = out.get(0) ?? Number.NaN;
    const weak = out.get(1) ?? Number.NaN;
    // 0.70 * raw + 0.30 * min-max keeps both absolute and relative confidence.
    expect(strong).toBeCloseTo(0.7 * 0.95 + 0.3, 10);
    expect(weak).toBeCloseTo(0.7 * 0.1, 10);
    for (const value of out.values()) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  test("raw logits (+6.2 vs -4.1) normalize cleanly into [0, 1]", () => {
    const out = normalizeRerankScores([
      { index: 0, score: 6.2 },
      { index: 1, score: -4.1 },
      { index: 2, score: 0 },
    ]);
    const positive = out.get(0) ?? Number.NaN;
    const negative = out.get(1) ?? Number.NaN;
    const neutral = out.get(2) ?? Number.NaN;
    expect(positive).toBeGreaterThan(0.99);
    expect(negative).toBeLessThan(0.02);
    expect(neutral).toBeGreaterThan(negative);
    expect(neutral).toBeLessThan(positive);
    for (const value of out.values()) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    // Deterministic across calls.
    expect([...normalizeRerankScores([{ index: 0, score: 6.2 }]).values()]).toEqual([
      ...normalizeRerankScores([{ index: 0, score: 6.2 }]).values(),
    ]);
  });

  test("duplicate indices keep the first occurrence", () => {
    const out = normalizeRerankScores([
      { index: 0, score: 0.9 },
      { index: 0, score: 0.1 },
    ]);
    expect(out.size).toBe(1);
    expect(out.get(0)).toBeCloseTo(0.7 * 0.9 + 0.3, 10);
  });
});

describe("blendPostRerank — neural GPU trust calibration", () => {
  const weakHead: PostRerankCandidate = { id: "weak-pre-head", score: 0.5 };
  const confident: PostRerankCandidate = { id: "confident-hit", score: 0.48 };
  const window = [weakHead, confident];
  // Rank-only cross-encoder output: the head arrives first, the real answer
  // second, but the model is certain about the second passage.
  const rerankResults = [
    { index: 0, score: 0.1 },
    { index: 1, score: 0.95 },
  ];
  const pprRankById = new Map<string, number>();
  const hopDiscoveryRank = new Map<string, number>();

  test("high-confidence cross-encoder hit overrides a weak pre-rerank rank #1", () => {
    const ordered = blendPostRerank({
      window,
      rerankResults,
      pprRankById,
      hopDiscoveryRank,
      mode: "gpu",
    });
    expect(ids(ordered)).toEqual(["confident-hit", "weak-pre-head"]);
  });

  test("the same window under rank-only RRF 0.40 keeps the pre-rank head", () => {
    const ordered = blendPostRerank({
      window,
      rerankResults,
      pprRankById,
      hopDiscoveryRank,
      mode: "cpu",
    });
    expect(ids(ordered)).toEqual(["weak-pre-head", "confident-hit"]);
  });

  test("ONNX behaves like the GPU profile", () => {
    const ordered = blendPostRerank({
      window,
      rerankResults,
      pprRankById,
      hopDiscoveryRank,
      mode: "onnx",
    });
    expect(ids(ordered)).toEqual(["confident-hit", "weak-pre-head"]);
  });

  test("top-1 PPR bridge survives a tight cross-encoder cluster", () => {
    const direct: PostRerankCandidate = { id: "direct", score: 0.9 };
    const bridge: PostRerankCandidate = { id: "bridge", score: 0.89 };
    const meh: PostRerankCandidate = { id: "meh", score: 0.88 };
    const distant: PostRerankCandidate = { id: "distant", score: 0.5 };
    const ordered = blendPostRerank({
      window: [direct, bridge, meh, distant],
      // 0.700 / 0.699 / 0.698 are effectively tied for a cross-encoder; the
      // 4th is clearly irrelevant. A single-passage model cannot see the
      // entity→relation→entity path that PPR ranked first.
      rerankResults: [
        { index: 0, score: 0.7 },
        { index: 1, score: 0.699 },
        { index: 2, score: 0.698 },
        { index: 3, score: 0.6 },
      ],
      pprRankById: new Map([["bridge", 0]]),
      hopDiscoveryRank: new Map(),
      mode: "gpu",
    });
    expect(ids(ordered)).toEqual(["bridge", "direct", "meh", "distant"]);
  });

  test("top-1 hop discovery survives a tight cross-encoder cluster", () => {
    const direct: PostRerankCandidate = { id: "direct", score: 0.9 };
    const hop: PostRerankCandidate = { id: "hop", score: 0.89 };
    const meh: PostRerankCandidate = { id: "meh", score: 0.88 };
    const ordered = blendPostRerank({
      window: [direct, hop, meh],
      rerankResults: [
        { index: 0, score: 0.7 },
        { index: 1, score: 0.699 },
        { index: 2, score: 0.698 },
      ],
      pprRankById: new Map(),
      hopDiscoveryRank: new Map([["hop", 0]]),
      mode: "gpu",
    });
    expect(ids(ordered)[0]).toBe("hop");
  });

  test("PPR bridge weight decays with rank instead of switching on/off", () => {
    const topBridge: PostRerankCandidate = { id: "top", score: 0.8 };
    const midBridge: PostRerankCandidate = { id: "mid", score: 0.8 };
    const lateBridge: PostRerankCandidate = { id: "late", score: 0.8 };
    const none: PostRerankCandidate = { id: "none", score: 0.8 };
    const window = [none, lateBridge, midBridge, topBridge];
    const rerankResults = [
      { index: 0, score: 0.7 },
      { index: 1, score: 0.7 },
      { index: 2, score: 0.7 },
      { index: 3, score: 0.7 },
    ];
    const ordered = blendPostRerank({
      window,
      rerankResults,
      pprRankById: new Map([
        ["top", 0],
        ["mid", 4],
        ["late", 12],
      ]),
      hopDiscoveryRank: new Map(),
      mode: "gpu",
    });
    // Rank-decayed: the rank-0 bridge wins, the rank-4 bridge is a weaker
    // tie-breaker than plain pre-rank order, and the rank-12 bridge is gone.
    expect(ids(ordered)).toEqual(["top", "none", "mid", "late"]);
  });

  test("profileOverride can push the model to dominate the blend", () => {
    const ordered = blendPostRerank({
      window: [weakHead, confident],
      rerankResults,
      pprRankById,
      hopDiscoveryRank,
      mode: "gpu",
      profileOverride: { rerankWeight: 0.9, preWeight: 0.05 },
    });
    expect(ids(ordered)[0]).toBe("confident-hit");
  });

  test("empty window yields an empty result", () => {
    expect(blendPostRerank({ window: [], rerankResults: [], pprRankById: new Map(), hopDiscoveryRank: new Map(), mode: "gpu" })).toEqual([]);
  });
});

describe("blendPostRerank — CPU rank-only path", () => {
  const window: PostRerankCandidate[] = [
    { id: "pre-top", score: 0.9 },
    { id: "rr-top", score: 0.5 },
    { id: "third", score: 0.4 },
  ];
  const rerankResults = [
    { index: 1, score: 0.95 },
    { index: 0, score: 0.1 },
  ];
  const pprRankById = new Map([
    ["third", 1],
    ["pre-top", 4],
  ]);
  const hopDiscoveryRank = new Map([["rr-top", 0]]);

  test("matches the exact Graph-Bridge-Aware RRF weights", () => {
    const ordered = blendPostRerank({
      window,
      rerankResults,
      pprRankById,
      hopDiscoveryRank,
      mode: "cpu",
    });
    const reference = rankOnlyReference(window, rerankResults, pprRankById, hopDiscoveryRank);
    expect(ids(ordered)).toEqual(reference.map((entry) => entry.id));

    // Pin the arithmetic itself, not only the order: a silent weight change
    // would keep the order intact but break the engine's tuned behaviour.
    const expected = new Map<string, number>([
      // 0.40 * rrf(0) + 0.35 * rrf(1) + 0.25 * rrf(0)
      ["rr-top", 0.4 / 21 + 0.35 / 22 + 0.25 / 21],
      // 0.40 * rrf(unranked=3) + 0.35 * rrf(2) + 0.25 * rrf(1)
      ["third", 0.4 / 24 + 0.35 / 23 + 0.25 / 22],
      // 0.40 * rrf(1) + 0.35 * rrf(0) + 0.10 * rrf(4)
      ["pre-top", 0.4 / 22 + 0.35 / 21 + 0.1 / 25],
    ]);
    for (const entry of reference) {
      expect(entry.blended).toBeCloseTo(expected.get(entry.id) ?? Number.NaN, 12);
    }
    expect(reference.map((entry) => entry.id)).toEqual(["rr-top", "third", "pre-top"]);
  });

  test("is deterministic across repeated calls", () => {
    const run = () =>
      blendPostRerank({ window, rerankResults, pprRankById, hopDiscoveryRank, mode: "cpu" });
    expect(ids(run())).toEqual(ids(run()));
    expect(run().map((c) => c.score)).toEqual(run().map((c) => c.score));
  });

  test("mode undefined takes the CPU path", () => {
    const explicit = blendPostRerank({ window, rerankResults, pprRankById, hopDiscoveryRank, mode: "cpu" });
    const implicit = blendPostRerank({ window, rerankResults, pprRankById, hopDiscoveryRank });
    expect(ids(implicit)).toEqual(ids(explicit));
  });
});

describe("blendPostRerank — abstention safety", () => {
  test("never mutates candidate.score", () => {
    const window: PostRerankCandidate[] = [
      { id: "a", score: 0.42 },
      { id: "b", score: 0.31 },
      { id: "c", score: 0.05 },
    ];
    const snapshot = window.map((candidate) => ({ ...candidate }));
    const ordered = blendPostRerank({
      window,
      rerankResults: [
        { index: 0, score: 0.1 },
        { index: 1, score: 0.9 },
      ],
      pprRankById: new Map([["c", 0]]),
      hopDiscoveryRank: new Map([["b", 0]]),
      mode: "gpu",
    });
    // Reordered without mutating the input array or the candidate objects.
    expect(window).toEqual(snapshot);
    expect(ordered[0]?.id).toBe("b");
    for (const candidate of ordered) {
      const original = snapshot.find((entry) => entry.id === candidate.id);
      expect(candidate.score).toBe(original?.score ?? Number.NaN);
    }
    // The pre-rerank score, not the cross-encoder probability, stays visible.
    expect(window.find((c) => c.id === "b")?.score).toBe(0.31);
  });
});

describe("computeConvexHybridBonus", () => {
  test("returns an empty map when the dense arm is uncalibrated", () => {
    const bonus = computeConvexHybridBonus({
      bm25Scores: new Map([["a", 12]]),
      denseScores: new Map([["a", 0.93]]),
      denseCalibrated: false,
    });
    expect(bonus.size).toBe(0);
  });

  test("returns an empty map when there are no dense scores", () => {
    const bonus = computeConvexHybridBonus({
      bm25Scores: new Map([["a", 12]]),
      denseScores: new Map(),
      denseCalibrated: true,
    });
    expect(bonus.size).toBe(0);
  });

  test("rewards sharp dense + BM25 agreement over single-leg matches", () => {
    const bonus = computeConvexHybridBonus({
      bm25Scores: new Map([
        ["strong", 10],
        ["bm25-only", 8.9],
        ["weak", 2],
      ]),
      denseScores: new Map([
        ["strong", 0.95],
        ["dense-only", 0.31],
      ]),
      denseCalibrated: true,
    });
    // Both legs present, so every candidate in either map gets a term.
    expect([...bonus.keys()].sort()).toEqual(["bm25-only", "dense-only", "strong", "weak"]);
    const strong = bonus.get("strong") ?? Number.NaN;
    const bm25Only = bonus.get("bm25-only") ?? Number.NaN;
    const denseOnly = bonus.get("dense-only") ?? Number.NaN;
    expect(strong).toBeGreaterThan(bm25Only);
    expect(strong).toBeGreaterThan(denseOnly);
    expect(bm25Only).toBeGreaterThan(denseOnly);
    // Bounded on the RRF scale — a tie-breaker, never a dominant leg.
    expect(strong).toBeLessThan(0.05);
    expect(strong).toBeGreaterThan(0);
  });

  test("clamps negative cosines and honours alpha/scale overrides", () => {
    const defaultBonus = computeConvexHybridBonus({
      bm25Scores: new Map([
        ["pos", 10],
        ["neg", 2],
      ]),
      denseScores: new Map([
        ["pos", 0.85],
        ["neg", -0.4],
      ]),
      denseCalibrated: true,
    });
    const neg = defaultBonus.get("neg") ?? Number.NaN;
    expect(neg).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(neg)).toBe(true);
    expect(defaultBonus.get("pos") ?? 0).toBeGreaterThan(neg);

    const bm25OnlyWeight = computeConvexHybridBonus({
      bm25Scores: new Map([["pos", 10]]),
      denseScores: new Map([["pos", 0.85]]),
      denseCalibrated: true,
      alphaDense: 0,
      scale: 0.1,
    });
    // alpha 0 -> pure BM25 norm (single entry => max => 1).
    expect(bm25OnlyWeight.get("pos")).toBeCloseTo(0.1, 12);

    const scaled = computeConvexHybridBonus({
      bm25Scores: new Map([["pos", 10]]),
      denseScores: new Map([["pos", 0.85]]),
      denseCalibrated: true,
      scale: 0.08,
    });
    const base = computeConvexHybridBonus({
      bm25Scores: new Map([["pos", 10]]),
      denseScores: new Map([["pos", 0.85]]),
      denseCalibrated: true,
    });
    expect(scaled.get("pos") ?? 0).toBeCloseTo(2 * (base.get("pos") ?? 0), 12);
  });
});
