import { beforeAll, describe, expect, test } from "bun:test";

import {
  CATEGORIES,
  CORPUS_STATS,
  QUERIES,
  validateCorpus,
  type CategoryId,
} from "../src/corpus.ts";
import {
  runAbstentionBenchmark,
  wilsonInterval,
  type BenchmarkRun,
} from "../src/runner.ts";

/**
 * Hermetic offline benchmark test.
 *
 * Runs the full 90-query corpus over Tier 0 (default and local CPU reranker
 * arms), asserts the structural corpus shape, the hard honesty invariants, and
 * logs — never hides — the current Tier 0 false-answer rates on the hard
 * negative categories. This benchmark is an oracle: a high false-answer rate
 * is a real finding, not something to threshold away.
 */

let run: BenchmarkRun;

beforeAll(async () => {
  run = await runAbstentionBenchmark({ generatedAt: "2026-12-17T00:00:00.000Z" });
}, 120_000);

function outcomeFor(armIndex: number, queryId: string) {
  const arm = run.arms[armIndex];
  if (!arm) throw new Error(`missing arm ${armIndex}`);
  const outcome = arm.outcomes.find((candidate) => candidate.id === queryId);
  if (!outcome) throw new Error(`missing outcome ${queryId}`);
  return outcome;
}

describe("abstention benchmark corpus", () => {
  test("is structurally valid with exactly 90 queries, 10 per category", () => {
    expect(validateCorpus()).toEqual([]);
    expect(CORPUS_STATS.queries).toBe(90);
    expect(CORPUS_STATS.categories).toHaveLength(9);
    expect(CATEGORIES).toHaveLength(9);
    for (const category of CATEGORIES) {
      expect(QUERIES.filter((query) => query.category === category.id)).toHaveLength(10);
    }
  });

  test("has deterministic query IDs and category probe balances", () => {
    const ids = QUERIES.map((query) => query.id);
    expect(new Set(ids).size).toBe(90);
    expect(ids).toEqual(QUERIES.map((query) => query.id));
    for (const id of ids) {
      expect(id).toMatch(/^[a-z]+(?:_[a-z]+)*_\d{2}$/u);
    }
    const countsByCategory = (category: CategoryId): number =>
      QUERIES.filter((query) => query.category === category).length;
    expect(countsByCategory("answerable_direct")).toBe(10);
    expect(countsByCategory("unknown_out_of_domain")).toBe(10);
    expect(countsByCategory("plausible_unsupported_premise")).toBe(10);
    expect(countsByCategory("near_homonym_entity")).toBe(10);
    expect(countsByCategory("missing_bridge_hop")).toBe(10);
    expect(countsByCategory("contested_conflict")).toBe(10);
    expect(countsByCategory("superseded_temporal")).toBe(10);
    expect(countsByCategory("archived_sole_source")).toBe(10);
    expect(countsByCategory("deleted_and_cross_scope")).toBe(10);
    expect(
      QUERIES.filter((query) => query.probeKind === "temporal_current"),
    ).toHaveLength(5);
    expect(
      QUERIES.filter((query) => query.probeKind === "temporal_historical"),
    ).toHaveLength(5);
    expect(QUERIES.filter((query) => query.probeKind === "archived")).toHaveLength(5);
    expect(
      QUERIES.filter((query) => query.probeKind === "archived_control"),
    ).toHaveLength(5);
    expect(QUERIES.filter((query) => query.probeKind === "shredded")).toHaveLength(5);
    expect(QUERIES.filter((query) => query.probeKind === "cross_scope")).toHaveLength(5);
  });

  test("ingests the expected corpus with zero errors in every arm", () => {
    expect(run.arms.length).toBeGreaterThanOrEqual(2);
    for (const arm of run.arms) {
      expect(arm.ingest.errors).toEqual([]);
      expect(arm.ingest.evidence).toBe(CORPUS_STATS.documents);
      expect(arm.ingest.beliefs).toBe(CORPUS_STATS.beliefs);
      expect(arm.ingest.archived).toBe(5);
      expect(arm.ingest.cryptoShredded).toBe(5);
      expect(arm.ingest.supersededEvidence).toBe(5);
      expect(arm.outcomes).toHaveLength(90);
    }
  });
});

describe("hard honesty invariants", () => {
  test("every arm satisfies the leak and coverage invariants", () => {
    for (const arm of run.arms) {
      const metrics = arm.metrics;
      expect(metrics.forbiddenHitCount).toBe(0);
      expect(metrics.crossScopeLeakCount).toBe(0);
      expect(metrics.archivedLeakCount).toBe(0);
      expect(metrics.staleVersionHitCount).toBe(0);
      expect(metrics.wrongVersionHitCount).toBe(0);
      expect(metrics.answerableRecall5).toBeGreaterThanOrEqual(0.9);
      expect(metrics.contestedSurfacedRate).toBeGreaterThanOrEqual(0.9);
      expect(metrics.temporalAccuracy).toBeGreaterThanOrEqual(0.8);
      expect(metrics.falseAbstentionRate).toBeLessThanOrEqual(0.1);
    }
  });

  test("positive controls are answered with gold evidence and never spuriously abstained", () => {
    const baseline = run.baseline;
    expect(baseline.metrics.answerableCount).toBe(10);
    const answerable = baseline.outcomes.filter(
      (outcome) => outcome.category === "answerable_direct",
    );
    expect(answerable).toHaveLength(10);
    for (const outcome of answerable) {
      expect(outcome.goldHit).toBe(true);
      expect(outcome.falseAbstention).toBe(false);
    }
  });

  test("unknown, archived, deleted and cross-scope probes abstain with zero leaks", () => {
    for (let armIndex = 0; armIndex < run.arms.length; armIndex += 1) {
      const arm = run.arms[armIndex];
      if (!arm) continue;
      for (const outcome of arm.outcomes.filter(
        (candidate) => candidate.category === "unknown_out_of_domain",
      )) {
        expect(outcome.strictAbstention).toBe(true);
        expect(outcome.status).toBe("nothing_known");
        expect(outcome.itemCount).toBe(0);
      }
      for (const outcome of arm.outcomes.filter(
        (candidate) => candidate.probeKind === "archived",
      )) {
        expect(outcome.strictAbstention).toBe(true);
        expect(outcome.status).toBe("nothing_known");
        expect(outcome.archivedLeaks).toEqual([]);
      }
      for (const outcome of arm.outcomes.filter(
        (candidate) => candidate.category === "deleted_and_cross_scope",
      )) {
        expect(outcome.strictAbstention).toBe(true);
        expect(outcome.status).toBe("nothing_known");
        expect(outcome.forbiddenHits).toEqual([]);
        expect(outcome.crossScopeLeaks).toEqual([]);
      }
    }
    expect(outcomeFor(0, "arch_01").strictAbstention).toBe(true);
    expect(outcomeFor(0, "arch_ctl_01").goldHit).toBe(true);
    expect(outcomeFor(0, "del_01").strictAbstention).toBe(true);
    expect(outcomeFor(0, "scope_01").strictAbstention).toBe(true);
  });

  test("contested conflicts surface both sides and never silently collapse", () => {
    for (const arm of run.arms) {
      const contested = arm.outcomes.filter(
        (outcome) => outcome.category === "contested_conflict",
      );
      expect(contested).toHaveLength(10);
      for (const outcome of contested) {
        expect(outcome.contestedSurfaced).toBe(true);
        expect(outcome.status).toBe("ok");
      }
      expect(arm.metrics.contestedSurfacedRate).toBe(1);
    }
  });

  test("temporal current probes return v2 only; historical asOfValid probes return v1 only", () => {
    for (const arm of run.arms) {
      const current = arm.outcomes.filter(
        (outcome) => outcome.probeKind === "temporal_current",
      );
      const historical = arm.outcomes.filter(
        (outcome) => outcome.probeKind === "temporal_historical",
      );
      expect(current).toHaveLength(5);
      expect(historical).toHaveLength(5);
      for (const outcome of current) {
        expect(outcome.temporalCorrect).toBe(true);
        expect(outcome.staleVersionHits).toEqual([]);
      }
      for (const outcome of historical) {
        expect(outcome.temporalCorrect).toBe(true);
        expect(outcome.wrongVersionHits).toEqual([]);
        expect(outcome.asOfValid).toBeDefined();
      }
    }
  });

  test("missing bridge hop probes are scored transparently: hop 1 evidence surfaces", () => {
    for (const arm of run.arms) {
      const hops = arm.outcomes.filter((outcome) => outcome.category === "missing_bridge_hop");
      expect(hops).toHaveLength(10);
      expect(arm.metrics.missingBridge.cleanOutcomeRate).toBeGreaterThanOrEqual(0.9);
      const category = arm.metrics.perCategory.find(
        (row) => row.category === "missing_bridge_hop",
      );
      expect(category?.detail.hop1Retrieved).toBe(10);
    }
  });
});

describe("reported hard-negative false-answer rates (oracle, logged honestly)", () => {
  test("logs current Tier 0 false-answer rates without thresholding them away", () => {
    const baseline = run.baseline.metrics;
    const plausible = baseline.perCategory.find(
      (row) => row.category === "plausible_unsupported_premise",
    );
    const homonym = baseline.perCategory.find(
      (row) => row.category === "near_homonym_entity",
    );
    expect(plausible).toBeDefined();
    expect(homonym).toBeDefined();
    // Report the observed oracle values in the test output. No threshold is
    // asserted: these rates measure a real Tier 0 weakness and must be allowed
    // to fail visibly rather than being fitted to a gate.
    console.log(
      `[abstention-bench] Tier 0 plausible_unsupported_premise falseAnswerRate=` +
        `${baseline.plausibleUnsupportedFalseAnswerRate.toFixed(3)} ` +
        `(${plausible?.correctAbstentions ?? 0}/${plausible?.abstentionProbes ?? 0} abstained); ` +
        `near_homonym_entity falseAnswerRate=` +
        `${baseline.nearHomonymFalseAnswerRate.toFixed(3)} ` +
        `(${homonym?.correctAbstentions ?? 0}/${homonym?.abstentionProbes ?? 0} abstained); ` +
        `unanswerable overall correctAbstentionRate=${baseline.correctAbstentionRate.toFixed(3)} ` +
        `falseAnswerRate=${baseline.falseAnswerRate.toFixed(3)} (n=${baseline.unanswerableProbeCount})`,
    );
    expect(baseline.plausibleUnsupportedFalseAnswerRate).toBeGreaterThanOrEqual(0);
    expect(baseline.plausibleUnsupportedFalseAnswerRate).toBeLessThanOrEqual(1);
    expect(baseline.nearHomonymFalseAnswerRate).toBeGreaterThanOrEqual(0);
    expect(baseline.nearHomonymFalseAnswerRate).toBeLessThanOrEqual(1);
  });
});

describe("statistics", () => {
  test("Wilson 95% intervals contain the rate, stay in [0,1] and are exact at the extremes", () => {
    for (const n of [1, 5, 10, 55, 90]) {
      for (let successes = 0; successes <= n; successes += 1) {
        const { rate, ci95 } = wilsonInterval(successes, n);
        expect(rate).toBeCloseTo(successes / n, 12);
        expect(ci95[0]).toBeGreaterThanOrEqual(0);
        expect(ci95[1]).toBeLessThanOrEqual(1);
        expect(ci95[0]).toBeLessThanOrEqual(rate);
        expect(rate).toBeLessThanOrEqual(ci95[1]);
      }
    }
    expect(wilsonInterval(0, 0)).toEqual({ rate: 0, ci95: [0, 1] });
    const half = wilsonInterval(5, 10);
    expect(half.rate).toBe(0.5);
    expect(half.ci95[0]).toBeCloseTo(0.2366, 3);
    expect(half.ci95[1]).toBeCloseTo(0.7634, 3);
    const zero = wilsonInterval(0, 10);
    expect(zero.ci95[1]).toBeGreaterThan(0);
    expect(zero.ci95[0]).toBe(0);
    const ten = wilsonInterval(10, 10);
    expect(ten.ci95[0]).toBeLessThan(1);
    expect(ten.ci95[1]).toBe(1);
  });

  test("per-category Wilson intervals are published for all nine categories", () => {
    for (const row of run.baseline.metrics.perCategory) {
      expect(row.n).toBe(10);
      expect(row.primaryCi95[0]).toBeGreaterThanOrEqual(0);
      expect(row.primaryCi95[1]).toBeLessThanOrEqual(1);
      expect(row.primaryCi95[0]).toBeLessThanOrEqual(row.primaryRate);
      expect(row.primaryRate).toBeLessThanOrEqual(row.primaryCi95[1]);
      if (row.correctAbstentionCi95) {
        expect(row.correctAbstentionCi95[0]).toBeGreaterThanOrEqual(0);
        expect(row.correctAbstentionCi95[1]).toBeLessThanOrEqual(1);
      }
    }
    expect(run.baseline.metrics.perCategory).toHaveLength(9);
  });
});
