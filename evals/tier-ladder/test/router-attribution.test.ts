/**
 * Backlog B1 — router `reasonCodes` attribution in the tier-ladder receipt.
 *
 * `summarizeRouter()` already folded `routedFast` / `escalated` / abstentions
 * and the per-side latencies into `RouterTierStats`. What a receipt reader could
 * not see is *which suite* escalated and *why*: the engine stamps exact reason
 * codes (`chain_verification`, `escalated:deep_mediated`, `heavy_round:2`, …)
 * on every decision, and they were dropped on the floor.
 *
 * This file pins the additive breakdown:
 *
 *  1. `summarizeRouter()` derives `bySuite` and `byReason` from the same
 *     telemetry, and the breakdown sums to the headline (no double counting);
 *  2. every pre-existing field keeps its exact value — the additive fields are
 *     never a replacement;
 *  3. the codes are captured verbatim from `stats.router.reasonCodes` on the
 *     real recall path, so a mock tier-D run carries the engine's own words and
 *     not a label the ladder invented.
 */

import { describe, expect, test } from "bun:test";

import {
  freshRouterAccumulator,
  freshUsage,
  runTierLadder,
  summarizeRouter,
  type QueryTelemetry,
  type RouterSuiteAttribution,
  type SuiteRunResult,
} from "../src/run.ts";

function suiteResult(
  suite: SuiteRunResult["suite"],
  router: Partial<SuiteRunResult["router"]>,
  queryTelemetry: QueryTelemetry[],
): SuiteRunResult {
  return {
    suite,
    score: {
      suite,
      label: suite,
      primaryMetric: "ndcg10",
      score: 0.5,
      queries: queryTelemetry.length,
      documents: 4,
      metrics: { ndcg10: 0.5 },
    },
    ingestMs: 1,
    enrichMs: 0,
    autoGraphMs: 0,
    graph: {
      entities: 1,
      typedEntities: 0,
      relations: 1,
      typedRelations: 0,
      beliefs: 0,
      communitySummaries: 0,
    },
    latencies: queryTelemetry.map((sample) => sample.latencyMs),
    forbiddenHits: 0,
    forbiddenTokens: [],
    retractedEvidence: 0,
    documents: 4,
    queries: queryTelemetry.length,
    source: "authored",
    splitHash: "0".repeat(64),
    notes: [],
    router: { ...freshRouterAccumulator(), ...router },
    queryTelemetry,
  };
}

function sample(
  suite: QueryTelemetry["suite"],
  queryId: string,
  latencyMs: number,
  reasonCodes?: string[],
  route?: "routed_fast" | "escalated",
): QueryTelemetry {
  return {
    suite,
    queryId,
    latencyMs,
    ...(route ? { route } : {}),
    ...(reasonCodes ? { reasonCodes } : {}),
  };
}

describe("summarizeRouter attributes escalation per suite and per reason", () => {
  test("bySuite / byReason fold the same telemetry, strongest reason first", () => {
    const stats = summarizeRouter([
      suiteResult(
        "multihop_hidden_bridge",
        { routedFast: 1, escalated: 2, fastLatencies: [10], escalatedLatencies: [100, 120] },
        [
          sample("multihop_hidden_bridge", "q1", 10, ["routed_fast"], "routed_fast"),
          sample(
            "multihop_hidden_bridge",
            "q2",
            100,
            ["chain_verification", "escalated:deep_mediated"],
            "escalated",
          ),
          sample(
            "multihop_hidden_bridge",
            "q3",
            120,
            ["chain_verification", "heavy_round:2"],
            "escalated",
          ),
        ],
      ),
      suiteResult(
        "beir_scifact",
        { routedFast: 2, escalated: 0, fastLatencies: [4, 6] },
        [
          sample("beir_scifact", "b1", 4, ["routed_fast"], "routed_fast"),
          sample("beir_scifact", "b2", 6, ["routed_fast"], "routed_fast"),
        ],
      ),
    ]);
    expect(stats).toBeDefined();
    if (!stats) return;

    // Pre-existing fields are untouched by the additive block.
    expect(stats.routedFast).toBe(3);
    expect(stats.escalated).toBe(2);
    expect(stats.escalationRate).toBe(0.4);
    expect(stats.fastP50Ms).toBe(6);
    expect(stats.escalatedP50Ms).toBe(100);
    expect(stats.abstentions).toBe(0);
    expect(stats.beyondReachabilityAbstentions).toBe(0);

    // Per-suite attribution, in execution order.
    expect(stats.bySuite.map((entry) => entry.suite)).toEqual([
      "multihop_hidden_bridge",
      "beir_scifact",
    ]);
    const multihop = stats.bySuite[0] as RouterSuiteAttribution;
    expect(multihop).toEqual({
      suite: "multihop_hidden_bridge",
      routedFast: 1,
      escalated: 2,
      escalationRate: Number((2 / 3).toFixed(4)),
      abstentions: 0,
      decisions: 3,
      byReason: {
        chain_verification: 2,
        "escalated:deep_mediated": 1,
        "heavy_round:2": 1,
        routed_fast: 1,
      },
    });
    const beir = stats.bySuite[1] as RouterSuiteAttribution;
    expect(beir.byReason).toEqual({ routed_fast: 2 });
    expect(beir.escalationRate).toBe(0);

    // The union is exactly the sum of the per-suite counts, deduplicated.
    expect(stats.byReason).toEqual({
      chain_verification: 2,
      "escalated:deep_mediated": 1,
      "heavy_round:2": 1,
      routed_fast: 3,
    });
    expect(stats.attributedDecisions).toBe(5);
    // Every per-suite decision is accounted for: no fabricated rows.
    expect(stats.bySuite.reduce((sum, entry) => sum + entry.decisions, 0)).toBe(
      stats.routedFast + stats.escalated,
    );
  });

  test("a query with no router decision contributes no reason and no row", () => {
    const stats = summarizeRouter([
      suiteResult(
        "beir_scifact",
        { routedFast: 1, fastLatencies: [5] },
        [sample("beir_scifact", "b1", 5, ["routed_fast"], "routed_fast"), sample("beir_scifact", "b2", 7)],
      ),
      // A suite the router never touched (Tier A–C): abstention-only telemetry.
      suiteResult("crossdoc_synthesis", { abstentions: 1 }, [
        sample("crossdoc_synthesis", "c1", 9, ["beyond_reachability"]),
      ]),
    ]);
    expect(stats).toBeDefined();
    if (!stats) return;
    expect(stats.routedFast).toBe(1);
    expect(stats.abstentions).toBe(1);
    expect(stats.byReason).toEqual({ routed_fast: 1, beyond_reachability: 1 });
    expect(stats.bySuite.map((entry) => entry.suite)).toEqual([
      "beir_scifact",
      "crossdoc_synthesis",
    ]);
    expect(stats.bySuite[1]).toMatchObject({
      suite: "crossdoc_synthesis",
      decisions: 0,
      escalationRate: 0,
      abstentions: 1,
      byReason: { beyond_reachability: 1 },
    });
  });

  test("no decisions and no abstentions still means no telemetry at all", () => {
    expect(summarizeRouter([])).toBeUndefined();
    expect(
      summarizeRouter([
        suiteResult("beir_scifact", {}, [sample("beir_scifact", "b1", 5)]),
      ]),
    ).toBeUndefined();
  });

  test("a real mock tier-D run carries the engine's own reason codes", async () => {
    const report = await runTierLadder({
      scale: "quick",
      mock: true,
      tiers: ["tier-d-full"],
      suites: ["multihop_hidden_bridge"],
      write: false,
      now: Date.UTC(2026, 0, 1),
    });
    const tier = report.tiers[0];
    expect(tier).toBeDefined();
    // `TierReport.routerStats` admits both the pre-attribution `RouterTierStats`
    // and the wider attribution shape, so the narrowing is an honest `in`
    // check rather than a cast.
    const stats = tier?.routerStats;
    if (!stats || !("bySuite" in stats)) {
      throw new Error("a tier-D mock run must carry the router attribution block");
    }
    expect(stats.escalated + stats.routedFast).toBeGreaterThan(0);
    expect(stats.bySuite.length).toBeGreaterThan(0);
    expect(stats.bySuite[0]?.suite).toBe("multihop_hidden_bridge");
    expect(stats.bySuite[0]?.decisions).toBe(stats.bySuite[0]!.routedFast + stats.bySuite[0]!.escalated);
    // The engine's vocabulary, not the ladder's: escalation reasons name the
    // exact stage that spent the heavy call.
    expect(Object.keys(stats.byReason).length).toBeGreaterThan(0);
    expect(stats.attributedDecisions).toBeGreaterThan(0);
    expect(stats.attributedDecisions).toBe(stats.escalated + stats.routedFast);
    // And the receipt stays JSON-round-trippable (it is written to disk).
    const round = JSON.parse(JSON.stringify(stats)) as typeof stats;
    expect(round.byReason).toEqual(stats.byReason);
    expect(round.bySuite).toEqual(stats.bySuite);
  });
});
