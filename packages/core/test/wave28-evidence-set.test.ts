/**
 * Wave 28 / Lever L8 — CHASE calibrated conformal evidence-set sizing.
 *
 * Pins the four promises of `evidence-set.ts`: the exact widest-path bottleneck
 * DP over the bounded search graph (`null` past the H-hop ceiling), the
 * split-conformal quantile with unreachable questions capped by `+Infinity`,
 * accountable `beyond_reachability` abstention (against a positive control that
 * certifies), and a hard `evidence_budget`/contested-sibling invariant.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_CONFORMAL_ALPHA,
  MIN_CALIBRATION_SAMPLES,
  calibrateConformalThreshold,
  computeBottleneckNonconformity,
  selectEvidenceSet,
  type ConformalCalibration,
  type EvidenceSetCandidate,
  type SearchStateNode,
} from "../src/evidence-set.ts";

function calibration(overrides: Partial<ConformalCalibration> = {}): ConformalCalibration {
  return {
    alpha: DEFAULT_CONFORMAL_ALPHA,
    sampleSize: 100,
    threshold: 0.25,
    reachableRate: 0.95,
    empiricalCoverage: 0.81,
    reducedGuarantee: false,
    ...overrides,
  };
}

/** 100 distinct nonconformity scores; `41` is coprime with `100`. */
function syntheticScores(count = 100): number[] {
  return Array.from({ length: count }, (_, index) => ((index * 41 + 7) % 100) / 100);
}

describe("computeBottleneckNonconformity — widest-path DP", () => {
  test("2-hop graph: widest-path bottleneck beats the widest first hop", () => {
    const states: SearchStateNode[] = [
      {
        id: "q",
        depth: 0,
        score: 1,
        neighbors: [
          { toId: "a", score: 0.62 },
          { toId: "b", score: 0.95 },
        ],
      },
      { id: "a", depth: 1, score: 0.9, neighbors: [{ toId: "gold", score: 0.85 }] },
      { id: "b", depth: 1, score: 0.95, neighbors: [{ toId: "gold", score: 0.55 }] },
      { id: "gold", depth: 2, score: 0.9 },
    ];

    const score = computeBottleneckNonconformity(states, new Set(["gold"]), 2);

    // Path q -> a -> gold bottlenecks at min(1, 0.62, 0.9, 0.85, 0.9) = 0.62.
    // Path q -> b -> gold bottlenecks at min(1, 0.95, 0.95, 0.55, 0.9) = 0.55.
    // A greedy first-hop choice (b, the widest edge) loses; the DP must not.
    expect(score).toBeCloseTo(0.38, 10);
    expect(score).not.toBeCloseTo(0.45, 6);
  });

  test("3-hop graph: null when gold sits one hop past the reachability ceiling", () => {
    const states: SearchStateNode[] = [
      { id: "q", depth: 0, score: 1, neighbors: [{ toId: "m1", score: 0.8 }] },
      { id: "m1", depth: 1, score: 0.9, neighbors: [{ toId: "m2", score: 0.7 }] },
      { id: "m2", depth: 2, score: 0.85, neighbors: [{ toId: "gold", score: 0.9 }] },
      { id: "gold", depth: 3, score: 0.95 },
    ];

    expect(computeBottleneckNonconformity(states, new Set(["gold"]), 2)).toBeNull();
  });

  test("3-hop graph: finite nonconformity inside a 3-hop ceiling", () => {
    const states: SearchStateNode[] = [
      { id: "q", depth: 0, score: 1, neighbors: [{ toId: "m1", score: 0.8 }] },
      { id: "m1", depth: 1, score: 0.9, neighbors: [{ toId: "m2", score: 0.7 }] },
      { id: "m2", depth: 2, score: 0.85, neighbors: [{ toId: "gold", score: 0.9 }] },
      { id: "gold", depth: 3, score: 0.95 },
    ];

    const score = computeBottleneckNonconformity(states, new Set(["gold"]), 3);

    // min(1, 0.8, 0.9, 0.7, 0.85, 0.9, 0.95) = 0.7.
    expect(score).toBeCloseTo(0.3, 10);
  });

  test("scores outside [0, 1] are clamped before the minimax", () => {
    const states: SearchStateNode[] = [
      { id: "q", depth: 0, score: 1.7, neighbors: [{ toId: "gold", score: -0.5 }] },
      { id: "gold", depth: 1, score: 0.9 },
    ];

    // clamp01(score q) = 1, clamp01(edge) = 0 -> bottleneck 0 -> nonconformity 1.
    expect(computeBottleneckNonconformity(states, new Set(["gold"]), 1)).toBeCloseTo(1, 10);
  });

  test("multiple golds: the easiest reachable gold wins (smallest nonconformity)", () => {
    const states: SearchStateNode[] = [
      {
        id: "q",
        depth: 0,
        score: 1,
        neighbors: [
          { toId: "hard", score: 0.2 },
          { toId: "easy", score: 0.85 },
        ],
      },
      { id: "hard", depth: 1, score: 0.3 },
      { id: "easy", depth: 1, score: 0.9 },
    ];

    const score = computeBottleneckNonconformity(states, new Set(["hard", "easy"]), 1);

    // max(dp[hard] = 0.2, dp[easy] = 0.85) = 0.85 -> nonconformity 0.15.
    expect(score).toBeCloseTo(0.15, 10);
  });

  test("null when no gold node is reachable (disconnected graph or empty gold set)", () => {
    const states: SearchStateNode[] = [
      { id: "q", depth: 0, score: 1, neighbors: [] },
      { id: "gold", depth: 1, score: 0.9 },
    ];

    expect(computeBottleneckNonconformity(states, new Set(["gold"]), 3)).toBeNull();
    expect(computeBottleneckNonconformity(states, new Set(), 3)).toBeNull();
  });
});

describe("calibrateConformalThreshold — split-conformal quantile", () => {
  test("100 synthetic questions at alpha = 0.20: empirical coverage lands near 0.80", () => {
    const scores = syntheticScores(100);
    const result = calibrateConformalThreshold(scores, 0.20);
    const sorted = [...scores].sort((a, b) => a - b);

    // k = ceil((100 + 1) * 0.8) = 81 -> qHat is the 81st smallest score.
    expect(result.sampleSize).toBe(100);
    expect(result.alpha).toBe(0.20);
    expect(result.threshold).toBeCloseTo(1 - (sorted[80] as number), 10);
    expect(result.reachableRate).toBe(1);
    expect(result.empiricalCoverage).toBeGreaterThanOrEqual(0.77);
    expect(result.empiricalCoverage).toBeLessThanOrEqual(0.83);
    expect(result.empiricalCoverage).toBeCloseTo(0.81, 10);
    expect(result.reducedGuarantee).toBe(false);
  });

  test("zero calibration samples returns the conservative default", () => {
    expect(calibrateConformalThreshold([], 0.20)).toEqual({
      alpha: 0.20,
      sampleSize: 0,
      threshold: 0.35,
      reachableRate: 0,
      empiricalCoverage: 0,
      reducedGuarantee: true,
    });
  });

  test("unreachable (null) questions become +Infinity and cap reachableRate", () => {
    const scores: Array<number | null> = [
      ...Array.from({ length: 40 }, (_, index) => (index + 1) / 100),
      ...Array.from({ length: 10 }, () => null),
    ];
    const result = calibrateConformalThreshold(scores, 0.20);

    // k = ceil(51 * 0.8) = 41; only 40 finite scores exist, so qHat = Infinity.
    expect(result.sampleSize).toBe(50);
    expect(result.threshold).toBe(0);
    expect(result.reachableRate).toBe(0.8);
    expect(result.empiricalCoverage).toBe(0.8);
    expect(result.reducedGuarantee).toBe(true);
  });

  test("50 all-finite questions: qHat is the 41st order statistic", () => {
    const scores = Array.from({ length: 50 }, (_, index) => index / 50);
    const result = calibrateConformalThreshold(scores, 0.20);

    expect(result.threshold).toBeCloseTo(0.2, 10);
    expect(result.empiricalCoverage).toBeCloseTo(0.82, 10);
    expect(result.reachableRate).toBe(1);
  });

  test("a stricter alpha = 0.10 raises the retained score threshold", () => {
    const result = calibrateConformalThreshold(syntheticScores(100), 0.10);

    expect(result.threshold).toBeCloseTo(0.1, 10);
    expect(result.empiricalCoverage).toBeCloseTo(0.91, 10);
  });

  test("an out-of-range alpha falls back to the documented default", () => {
    expect(calibrateConformalThreshold([0.1, 0.2], 0).alpha).toBe(DEFAULT_CONFORMAL_ALPHA);
    expect(MIN_CALIBRATION_SAMPLES).toBe(10);
  });

  test("nonconformity above 1 collapses the threshold to 0", () => {
    const result = calibrateConformalThreshold([1.5, 1.4, 1.3, 1.2], 0.20);
    expect(result.threshold).toBe(0);
  });
});

describe("selectEvidenceSet — budget, reachability and abstention", () => {
  const budgetCandidates: EvidenceSetCandidate[] = [
    { id: "c1", score: 0.9 },
    { id: "c2", score: 0.8 },
    { id: "c3", score: 0.7 },
    { id: "c4", score: 0.6 },
    { id: "c5", score: 0.5 },
  ];

  test("never exceeds the requested budget (no silent inflation)", () => {
    for (const budget of [0, 1, 2, 3, 9]) {
      const result = selectEvidenceSet({ candidates: budgetCandidates, budget, maxDepth: 2 });
      expect(result.effectiveBudget).toBe(budget);
      expect(result.items.length).toBeLessThanOrEqual(budget);
      expect(result.items.length).toBe(Math.min(budget, budgetCandidates.length));
    }

    const fractional = selectEvidenceSet({ candidates: budgetCandidates, budget: 2.9, maxDepth: 2 });
    expect(fractional.effectiveBudget).toBe(2);
    expect(fractional.items.map((item) => item.id)).toEqual(["c1", "c2"]);

    const negative = selectEvidenceSet({ candidates: budgetCandidates, budget: -5, maxDepth: 2 });
    expect(negative.effectiveBudget).toBe(0);
    expect(negative.items).toEqual([]);
  });

  test("candidates past the H-hop ceiling are filtered before sizing", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "deep", score: 0.99, hopDepth: 3 },
        { id: "near", score: 0.4, hopDepth: 1 },
      ],
      budget: 5,
      maxDepth: 2,
    });

    expect(result.items.map((item) => item.id)).toEqual(["near"]);
    expect(result.certified).toBe(true);
  });

  test("abstains beyond_reachability when nothing survives the ceiling", () => {
    const result = selectEvidenceSet({
      candidates: [{ id: "deep", score: 0.9, hopDepth: 4 }],
      budget: 5,
      maxDepth: 2,
    });

    expect(result.abstained).toBe(true);
    expect(result.certified).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.reachabilityCeilingHit).toBe(true);
    expect(result.reasonCodes).toEqual(["beyond_reachability"]);
  });

  test("abstains beyond_reachability when the calibration cannot certify the level", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "x1", score: 0.4, hopDepth: 1 },
        { id: "x2", score: 0.3, hopDepth: 2 },
      ],
      budget: 5,
      maxDepth: 2,
      alpha: 0.20,
      calibration: calibration({ threshold: 0.45, reachableRate: 0.3, sampleSize: 60 }),
    });

    expect(result.abstained).toBe(true);
    expect(result.certified).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.thresholdUsed).toBe(0.45);
    expect(result.reachabilityCeilingHit).toBe(true);
    expect(result.reasonCodes).toEqual(["beyond_reachability"]);
  });

  test("positive control: a reachable candidate above threshold certifies the set", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "y1", score: 0.8, hopDepth: 1 },
        { id: "y2", score: 0.5, hopDepth: 2 },
        { id: "y3", score: 0.4, hopDepth: 2 },
      ],
      budget: 5,
      maxDepth: 2,
      alpha: 0.20,
      calibration: calibration({ threshold: 0.45, reachableRate: 0.9, sampleSize: 60 }),
    });

    expect(result.abstained).toBe(false);
    expect(result.certified).toBe(true);
    expect(result.reachabilityCeilingHit).toBe(false);
    expect(result.items.map((item) => item.id)).toEqual(["y1", "y2"]);
    expect(result.reasonCodes).toContain("certified");
  });

  test("end-to-end: a real calibration on synthetic data certifies an in-domain set", () => {
    const calibrated = calibrateConformalThreshold(syntheticScores(100), 0.20);
    const result = selectEvidenceSet({
      candidates: [
        { id: "hi", score: 0.9, hopDepth: 0 },
        { id: "mid", score: 0.3, hopDepth: 1 },
        { id: "lo", score: 0.1, hopDepth: 2 },
      ],
      budget: 4,
      maxDepth: 2,
      alpha: 0.20,
      calibration: calibrated,
    });

    expect(calibrated.threshold).toBeCloseTo(0.2, 10);
    expect(result.abstained).toBe(false);
    expect(result.certified).toBe(true);
    expect(result.items.map((item) => item.id)).toEqual(["hi", "mid"]);
  });

  test("a degenerate threshold with a tiny top score abstains", () => {
    const result = selectEvidenceSet({
      candidates: [{ id: "weak", score: 0.1, hopDepth: 1 }],
      budget: 3,
      maxDepth: 2,
      alpha: 0.20,
      calibration: calibration({ threshold: 0, reachableRate: 0.95, sampleSize: 100 }),
    });

    expect(result.abstained).toBe(true);
    expect(result.items).toEqual([]);
    expect(result.reasonCodes).toEqual(["beyond_reachability"]);
    expect(result.reachabilityCeilingHit).toBe(true);
  });

  test("a degenerate threshold with a credible top score still returns a set", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "ok", score: 0.2, hopDepth: 1 },
        { id: "second", score: 0.05, hopDepth: 1 },
        { id: "third", score: 0.01, hopDepth: 1 },
      ],
      budget: 2,
      maxDepth: 2,
      alpha: 0.20,
      calibration: calibration({ threshold: 0, reachableRate: 0.95, sampleSize: 100 }),
    });

    expect(result.abstained).toBe(false);
    expect(result.items.length).toBeLessThanOrEqual(2);
    expect(result.items.map((item) => item.id)).toEqual(["ok", "second"]);
  });

  test("minReachableCandidates is honoured as a reachability floor", () => {
    const result = selectEvidenceSet({
      candidates: [{ id: "only", score: 0.9 }],
      budget: 5,
      maxDepth: 2,
      minReachableCandidates: 3,
    });

    expect(result.abstained).toBe(true);
    expect(result.reasonCodes).toEqual(["beyond_reachability"]);
    expect(result.reachabilityCeilingHit).toBe(true);
  });

  test("backfills exactly one item below threshold instead of spuriously abstaining", () => {
    const result = selectEvidenceSet({
      candidates: [{ id: "low", score: 0.1 }],
      budget: 2,
      maxDepth: 2,
    });

    expect(result.abstained).toBe(false);
    expect(result.items.map((item) => item.id)).toEqual(["low"]);
    expect(result.certified).toBe(false);
    expect(result.reasonCodes).toEqual(["below_threshold_backfill"]);
  });

  test("deterministic ordering: score descending, id ascending on ties", () => {
    const forward = selectEvidenceSet({
      candidates: [
        { id: "cand-z", score: 0.5 },
        { id: "cand-a", score: 0.5 },
        { id: "cand-m", score: 0.9 },
      ],
      budget: 3,
      maxDepth: 2,
    });
    const reversed = selectEvidenceSet({
      candidates: [
        { id: "cand-m", score: 0.9 },
        { id: "cand-a", score: 0.5 },
        { id: "cand-z", score: 0.5 },
      ],
      budget: 3,
      maxDepth: 2,
    });

    expect(forward.items.map((item) => item.id)).toEqual(["cand-m", "cand-a", "cand-z"]);
    expect(reversed.items.map((item) => item.id)).toEqual(forward.items.map((item) => item.id));
  });
});

describe("selectEvidenceSet — governance contested-sibling tie-break", () => {
  test("preserves the contested sibling by replacing the non-contested tail item", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "anchor", score: 0.9, contestedGroupKey: "policy.x" },
        { id: "filler", score: 0.5 },
        { id: "sibling", score: 0.3, contestedGroupKey: "policy.x" },
        { id: "low", score: 0.1 },
      ],
      budget: 2,
      maxDepth: 2,
    });

    expect(result.items.map((item) => item.id)).toEqual(["anchor", "sibling"]);
    expect(result.items.length).toBe(2);
    expect(result.items.length).toBeLessThanOrEqual(result.effectiveBudget);
    expect(result.certified).toBe(true);
    expect(result.reasonCodes).toContain("contested_sibling_preserved");
  });

  test("adds the contested sibling without displacing anything when budget remains", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "anchor", score: 0.9, contestedGroupKey: "policy.x" },
        { id: "filler", score: 0.5 },
        // Below the 0.25 pruning threshold: only the governance rule keeps it.
        { id: "sibling", score: 0.2, contestedGroupKey: "policy.x" },
      ],
      budget: 3,
      maxDepth: 2,
    });

    const ids = result.items.map((item) => item.id);
    expect(ids).toEqual(["anchor", "filler", "sibling"]);
    expect(result.items.length).toBeLessThanOrEqual(result.effectiveBudget);
    expect(result.reasonCodes).toContain("contested_sibling_preserved");
  });

  test("never inflates the budget when no non-contested item can be displaced", () => {
    const result = selectEvidenceSet({
      candidates: [
        { id: "a1", score: 0.9, contestedGroupKey: "policy.x" },
        { id: "a2", score: 0.85, contestedGroupKey: "policy.y" },
        { id: "sibling", score: 0.3, contestedGroupKey: "policy.x" },
      ],
      budget: 2,
      maxDepth: 2,
    });

    expect(result.items.map((item) => item.id)).toEqual(["a1", "a2"]);
    expect(result.items.length).toBe(2);
    expect(result.reasonCodes).not.toContain("contested_sibling_preserved");
  });
});
