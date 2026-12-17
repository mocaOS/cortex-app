/**
 * Wave 41 — additive diagnostics & causal attribution for the 4-tier ladder.
 *
 * Pins four additive capabilities without changing the default ladder:
 *
 *  1. 2×2 causal decomposition: `disableDecomposer` gives Tier D the enriched
 *     graph with 0 query-time decomposer / heavy LLM calls; `enableDecomposerOnC`
 *     attaches the decomposer on Tier C without graph enrichment.
 *  2. Missing-support failure-stage attribution (`supportAttribution`).
 *  3. Paired D-vs-C statistics (`pairedVsC`): exact wins/losses/ties, exact
 *     two-sided sign test, deterministic seeded bootstrap CI.
 *  4. Honest execution metadata (`executedAt`) beside deterministic `generatedAt`.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RunEmbeddingCache,
  createMockFetch,
  createTierStack,
  freshMockStats,
  freshUsage,
  parseCliArgs,
  readLadderEnv,
  runTierLadder,
  usageText,
} from "../src/run.ts";
import {
  estimateContentTokens,
  findLeaks,
  renderComparisonMarkdown,
  signTestTwoSided,
  summarizePairedComparison,
  summarizeSupportAttribution,
  supportStage,
  type PairedQueryScore,
  type SupportSample,
} from "../src/report.ts";

const cacheDir = mkdtempSync(join(tmpdir(), "cortex-w41-cache-"));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

function tierDStack(disableDecomposer: boolean) {
  const usage = freshUsage();
  const cache = new RunEmbeddingCache(usage);
  const mockStats = freshMockStats();
  return createTierStack("tier-d-full", {
    mock: true,
    envConfig: readLadderEnv({}),
    usage,
    cache,
    mockFetch: createMockFetch(mockStats),
    mockStats,
    ...(disableDecomposer ? { disableDecomposer: true } : {}),
  });
}

const mockBase = {
  scale: "quick" as const,
  mock: true,
  write: false,
  cacheDir,
  now: Date.UTC(2026, 0, 1),
};

describe("wave 41 — 2×2 causal decomposition", () => {
  test("disableDecomposer enriches Tier D's graph with zero query-time LLM calls", async () => {
    const baseline = await runTierLadder({
      ...mockBase,
      tiers: ["tier-d-full"],
      suites: ["crosslingual_semantic"],
    });
    const graphOnly = await runTierLadder({
      ...mockBase,
      tiers: ["tier-d-full"],
      suites: ["crosslingual_semantic"],
      disableDecomposer: true,
    });
    const baselineTier = baseline.tiers[0];
    const tier = graphOnly.tiers[0];
    expect(baselineTier).toBeDefined();
    expect(tier).toBeDefined();

    // Positive control: default Tier D recalls with the decomposer + router.
    expect(baselineTier?.mode.decomposer).toBe("mock-ingest-v1");
    expect(baselineTier?.usage.decomposerCalls).toBeGreaterThan(0);
    expect(baselineTier?.usage.heavyLlmCalls ?? 0).toBeGreaterThan(0);
    expect(baselineTier?.routerStats).toBeDefined();

    // D graph-only arm: same enriched graph, zero query-time decomposer/LLM.
    expect(tier?.mode.decomposer).toBeNull();
    expect(tier?.mode.ingestModel).toBe("mock-ingest-v1");
    expect(tier?.graph.beliefs).toBeGreaterThan(0);
    expect(tier?.graph.typedEntities).toBeGreaterThan(0);
    expect(tier?.graph.beliefs).toBe(baselineTier?.graph.beliefs);
    expect(tier?.usage.llmCalls).toBeGreaterThan(0);
    expect(tier?.usage.decomposerCalls).toBe(0);
    expect(tier?.usage.heavyLlmCalls).toBe(0);
    expect(tier?.routerStats).toBeUndefined();
    // Default mock runs stay deterministic: no executedAt unless requested.
    expect(graphOnly.executedAt).toBeUndefined();

    // The recognition filter is an LLM leg too: the graph-only arm omits it
    // entirely so query time spends literally zero LLM calls.
    const defaultStack = tierDStack(false);
    const graphOnlyStack = tierDStack(true);
    expect(defaultStack.recognitionFilter).toBeDefined();
    expect(defaultStack.decomposer).toBeDefined();
    expect(graphOnlyStack.recognitionFilter).toBeUndefined();
    expect(graphOnlyStack.decomposer).toBeUndefined();
    expect(graphOnlyStack.labels.decomposer).toBeNull();
    expect(graphOnly.mockStats?.recognitions ?? 0).toBe(0);
    expect(graphOnly.mockStats?.heavyRounds ?? 0).toBe(0);
    expect(graphOnly.mockStats?.decompositions ?? 0).toBe(0);
  });

  test("enableDecomposerOnC attaches the decomposer on Tier C without graph enrichment", async () => {
    const plain = await runTierLadder({
      ...mockBase,
      tiers: ["tier-c-embeddings"],
      suites: ["multihop_hidden_bridge"],
    });
    const reasoningC = await runTierLadder({
      ...mockBase,
      tiers: ["tier-c-embeddings"],
      suites: ["multihop_hidden_bridge"],
      enableDecomposerOnC: true,
    });
    const plainTier = plain.tiers[0];
    const tier = reasoningC.tiers[0];
    expect(plainTier).toBeDefined();
    expect(tier).toBeDefined();

    expect(plainTier?.mode.decomposer).toBeNull();
    expect(plainTier?.usage.decomposerCalls).toBe(0);

    expect(tier?.mode.decomposer).toBe("mock-ingest-v1");
    expect(tier?.mode.ingestModel).toBeNull();
    // No graph enrichment on Tier C: zero beliefs / typed entities.
    expect(tier?.graph.beliefs).toBe(0);
    expect(tier?.graph.typedEntities).toBe(0);
    expect(tier?.usage.llmCalls).toBe(0);
    // The attached decomposer is exercised on the query path (the router only
    // activates when the engine carries a decomposer and recall asks for it).
    expect(tier?.routerStats).toBeDefined();
    expect(tier?.usage.decomposerCalls).toBeGreaterThan(0);
    expect(plainTier?.routerStats).toBeUndefined();
  });

  test("--no-decomposer and --decomposer-on-c parse, default off", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.disableDecomposer).toBe(false);
    expect(defaults.enableDecomposerOnC).toBe(false);
    const parsed = parseCliArgs(["--no-decomposer", "--decomposer-on-c"]);
    expect(parsed.disableDecomposer).toBe(true);
    expect(parsed.enableDecomposerOnC).toBe(true);
    expect(usageText()).toContain("--no-decomposer");
    expect(usageText()).toContain("--decomposer-on-c");
  });
});

describe("wave 41 — missing-support failure-stage attribution", () => {
  test("categorises synthetic outcomes and matches totals per suite", () => {
    const shortContent = "x".repeat(400); // ceil(400/4) = 100 tokens
    const fullContent = "y".repeat(4096); // ceil(4096/4) = 1024 tokens
    const samples: SupportSample[] = [
      {
        suite: "suite_a",
        supportIds: ["d1", "d2"],
        ranked: ["d1", "d2", "d3"],
        rankedContents: [shortContent, shortContent, shortContent],
      },
      {
        suite: "suite_a",
        supportIds: ["d1", "d2"],
        ranked: ["x1", "x2", "x3", "x4", "x5", "d1", "d2", "x6"],
        rankedContents: [
          shortContent,
          shortContent,
          shortContent,
          shortContent,
          shortContent,
          shortContent,
          shortContent,
          shortContent,
        ],
      },
      {
        suite: "suite_a",
        supportIds: ["d1", "d2"],
        ranked: ["d1", "x1"],
        rankedContents: [shortContent, shortContent],
      },
      {
        suite: "suite_b",
        supportIds: ["d9"],
        ranked: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"],
        rankedContents: Array.from({ length: 10 }, () => shortContent),
      },
      {
        suite: "suite_b",
        supportIds: ["b1", "b2"],
        ranked: ["b1", "b2"],
        rankedContents: [fullContent, fullContent], // 2048 tokens total
      },
      {
        suite: "suite_b",
        supportIds: [],
        ranked: ["a"],
        rankedContents: [shortContent],
      },
    ];

    expect(supportStage(["d1"], ["d1"])).toBe("allInTop5");
    expect(supportStage(["d1"], ["x", "x", "x", "x", "x", "d1"])).toBe("allInTop10NotTop5");
    expect(supportStage(["d1"], ["x"])).toBe("missingFromTop10");
    expect(supportStage([], ["x"])).toBeUndefined();

    const summary = summarizeSupportAttribution(samples);
    expect(summary).toBeDefined();
    if (!summary) return;

    expect(summary.totalQueries).toBe(5);
    expect(summary.allInTop5).toBe(2);
    expect(summary.allInTop10NotTop5).toBe(1);
    expect(summary.missingFromTop10).toBe(2);
    expect(summary.allInTop5 + summary.allInTop10NotTop5 + summary.missingFromTop10).toBe(
      summary.totalQueries,
    );

    expect(summary.bySuite.map((entry) => entry.suite)).toEqual(["suite_a", "suite_b"]);
    const suiteA = summary.bySuite[0];
    const suiteB = summary.bySuite[1];
    expect(suiteA).toEqual({
      suite: "suite_a",
      totalQueries: 3,
      allInTop5: 1,
      allInTop10NotTop5: 1,
      missingFromTop10: 1,
    });
    expect(suiteB).toEqual({
      suite: "suite_b",
      totalQueries: 2,
      allInTop5: 1,
      allInTop10NotTop5: 0,
      missingFromTop10: 1,
    });
    expect(summary.bySuite.reduce((sum, entry) => sum + entry.totalQueries, 0)).toBe(
      summary.totalQueries,
    );

    // 512/1024: two 200-token queries fit (2/5); 2048/4096: the 2048-token query fits too (3/5).
    expect(summary.completeGroundedContextAtBudgets).toEqual({
      "512": 0.4,
      "1024": 0.4,
      "2048": 0.6,
      "4096": 0.6,
    });
  });

  test("empty, whitespace-only or missing content is never counted as complete", () => {
    // Matches packages/core/src/excerpt.ts: at least 1 token for any string.
    expect(estimateContentTokens("")).toBe(1);
    expect(estimateContentTokens("a")).toBe(1);
    expect(estimateContentTokens("abcde")).toBe(2);

    const summary = summarizeSupportAttribution([
      { suite: "s", supportIds: ["e1"], ranked: ["e1"], rankedContents: [""] },
      { suite: "s", supportIds: ["e2"], ranked: ["e2"], rankedContents: ["   \n\t "] },
      { suite: "s", supportIds: ["e3"], ranked: ["e3"] }, // content missing entirely
    ]);
    expect(summary).toBeDefined();
    if (!summary) return;
    expect(summary.totalQueries).toBe(3);
    expect(summary.allInTop5).toBe(3);
    expect(summary.completeGroundedContextAtBudgets).toEqual({
      "512": 0,
      "1024": 0,
      "2048": 0,
      "4096": 0,
    });
  });
});

describe("wave 41 — paired D-vs-C statistics", () => {
  test("hand-calculated small fixture: exact wins/losses/ties, sign-test p and seeded CI", () => {
    const baseline: PairedQueryScore[] = [
      { suite: "beir_scifact", queryId: "q1", score: 0.5 },
      { suite: "beir_scifact", queryId: "q2", score: 0.5 },
      { suite: "beir_scifact", queryId: "q3", score: 0.5 },
      { suite: "beir_scifact", queryId: "q4", score: 0.5 },
      { suite: "beir_scifact", queryId: "only-baseline", score: 0.9 },
      { suite: "other_suite", queryId: "unmatched", score: 0.5 },
    ];
    const candidate: PairedQueryScore[] = [
      { suite: "beir_scifact", queryId: "q1", score: 0.6 },
      { suite: "beir_scifact", queryId: "q2", score: 0.7 },
      { suite: "beir_scifact", queryId: "q3", score: 0.8 },
      { suite: "beir_scifact", queryId: "q4", score: 0.4 },
      { suite: "beir_scifact", queryId: "only-candidate", score: 0.9 },
    ];

    const first = summarizePairedComparison(baseline, candidate);
    expect(first).toBeDefined();
    if (!first) return;

    expect(first.n).toBe(4);
    expect(first.wins).toBe(3);
    expect(first.losses).toBe(1);
    expect(first.ties).toBe(0);
    // Hand-calculated: (0.1 + 0.2 + 0.3 - 0.1) / 4 = 0.125.
    expect(first.meanDelta).toBe(0.125);
    // Exact two-sided sign test for 3 wins / 1 loss: 2*(C(4,0)+C(4,1))/16 = 0.625.
    expect(first.signTestP).toBe(0.625);
    expect(first.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(first.bySuite).toHaveLength(1);
    expect(first.bySuite[0]).toMatchObject({
      suite: "beir_scifact",
      n: 4,
      wins: 3,
      losses: 1,
      ties: 0,
      meanDelta: 0.125,
      signTestP: 0.625,
    });
    expect(first.bySuite[0]?.ci95Delta).toEqual(first.ci95Delta);

    // Repeatable across calls (seeded bootstrap, deterministic ordering).
    const second = summarizePairedComparison(baseline, candidate);
    expect(second).toEqual(first);

    // Ties are excluded from the sign test and reported separately.
    const ties = summarizePairedComparison(
      [0.5, 0.5, 0.5].map((score, index) => ({
        suite: "s",
        queryId: `t${index}`,
        score,
      })),
      [0.5, 1.0, 0.0].map((score, index) => ({
        suite: "s",
        queryId: `t${index}`,
        score,
      })),
    );
    expect(ties?.n).toBe(3);
    expect(ties?.wins).toBe(1);
    expect(ties?.losses).toBe(1);
    expect(ties?.ties).toBe(1);
    expect(ties?.meanDelta).toBe(0);
    expect(ties?.signTestP).toBe(1);

    // Constant deltas: hand-calculated bootstrap CI collapses to [0.2, 0.2]
    // and the exact sign test for 3 wins / 0 losses is 2/8 = 0.25.
    const constant = summarizePairedComparison(
      [0.1, 0.2, 0.3].map((score, index) => ({
        suite: "s",
        queryId: `c${index}`,
        score,
      })),
      [0.3, 0.4, 0.5].map((score, index) => ({
        suite: "s",
        queryId: `c${index}`,
        score,
      })),
    );
    expect(constant?.n).toBe(3);
    expect(constant?.wins).toBe(3);
    expect(constant?.meanDelta).toBe(0.2);
    expect(constant?.signTestP).toBe(0.25);
    expect(constant?.ci95Delta).toEqual([0.2, 0.2]);

    // Per-suite breakdown splits the matched pairs without losing any.
    const multi = summarizePairedComparison(
      [
        { suite: "alpha", queryId: "a1", score: 0.5 },
        { suite: "beta", queryId: "b1", score: 0.5 },
      ],
      [
        { suite: "alpha", queryId: "a1", score: 0.7 },
        { suite: "beta", queryId: "b1", score: 0.4 },
      ],
    );
    expect(multi?.n).toBe(2);
    expect(multi?.wins).toBe(1);
    expect(multi?.losses).toBe(1);
    expect(multi?.signTestP).toBe(1);
    expect(multi?.bySuite.map((entry) => [entry.suite, entry.n, entry.wins, entry.losses])).toEqual([
      ["alpha", 1, 1, 0],
      ["beta", 1, 0, 1],
    ]);
    expect(multi?.bySuite.reduce((sum, entry) => sum + entry.n, 0)).toBe(multi?.n);
  });

  test("signTestTwoSided stays exact in log space for large n", () => {
    // n = 2000 balanced: mathematically 1 (previously 0.5^2000 underflowed to 0).
    expect(signTestTwoSided(1000, 1000)).toBe(1);
    // n = 280, 160 wins / 120 losses: exact two-sided binomial p = 0.0196067…
    const p = signTestTwoSided(160, 120);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeCloseTo(0.01960672729028148, 10);
    // Extreme imbalance stays non-zero in log space instead of underflowing.
    expect(signTestTwoSided(2000, 0)).toBeGreaterThan(0);
  });

  test("pairedVsC per-suite mean delta matches the suite primary score difference", async () => {
    const report = await runTierLadder({
      ...mockBase,
      tiers: ["tier-c-embeddings", "tier-d-full"],
      suites: ["multihop_hidden_bridge", "crossdoc_synthesis"],
    });
    const tierC = report.tiers.find((tier) => tier.tier === "C");
    const tierD = report.tiers.find((tier) => tier.tier === "D");
    const paired = tierD?.pairedVsC;
    expect(tierC).toBeDefined();
    expect(tierD).toBeDefined();
    expect(paired).toBeDefined();
    if (!tierC || !tierD || !paired) return;
    for (const suiteId of ["multihop_hidden_bridge", "crossdoc_synthesis"] as const) {
      const cScore = tierC.suites.find((suite) => suite.suite === suiteId)?.score;
      const dScore = tierD.suites.find((suite) => suite.suite === suiteId)?.score;
      const bucket = paired.bySuite.find((entry) => entry.suite === suiteId);
      expect(cScore).toBeDefined();
      expect(dScore).toBeDefined();
      expect(bucket).toBeDefined();
      expect(bucket?.n).toBeGreaterThan(0);
      expect(bucket?.meanDelta ?? Number.NaN).toBeCloseTo((dScore ?? 0) - (cScore ?? 0), 4);
    }
  });

  test("a real C+D mock ladder attaches pairedVsC to Tier D, repeatably", async () => {
    const options = {
      ...mockBase,
      tiers: ["tier-c-embeddings", "tier-d-full"] as const,
      suites: ["beir_scifact"] as const,
    };
    const first = await runTierLadder(options);
    const second = await runTierLadder(options);
    const d1 = first.tiers.find((tier) => tier.tier === "D");
    const d2 = second.tiers.find((tier) => tier.tier === "D");
    const c1 = first.tiers.find((tier) => tier.tier === "C");
    expect(d1).toBeDefined();
    expect(d2).toBeDefined();
    expect(c1).toBeDefined();

    expect(c1?.pairedVsC).toBeUndefined();
    expect(d1?.pairedVsC).toBeDefined();
    const paired = d1?.pairedVsC;
    if (!paired) return;
    expect(paired.n).toBeGreaterThan(0);
    expect(paired.wins + paired.losses + paired.ties).toBe(paired.n);
    expect(paired.bySuite.reduce((sum, entry) => sum + entry.n, 0)).toBe(paired.n);
    expect(paired.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(Number.isFinite(paired.signTestP)).toBe(true);
    expect(paired.signTestP).toBeGreaterThanOrEqual(0);
    expect(paired.signTestP).toBeLessThanOrEqual(1);
    expect(paired.ci95Delta[0]).toBeLessThanOrEqual(paired.ci95Delta[1]);
    // Repeated runs on the identical frozen slice produce identical statistics.
    expect(d2?.pairedVsC).toEqual(paired);
  });
});

describe("wave 41 — markdown rendering & honest execution metadata", () => {
  test("renders the new sections cleanly with zero public-safety leaks", async () => {
    const report = await runTierLadder({
      ...mockBase,
      tiers: ["tier-c-embeddings", "tier-d-full"],
      suites: ["beir_scifact"],
      recordExecutedAt: true,
    });

    // generatedAt stays the deterministic engine clock; executedAt is real.
    expect(report.generatedAt).toBe(new Date(Date.UTC(2026, 0, 1)).toISOString());
    expect(report.executedAt).toBeDefined();
    expect(report.executedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isFinite(Date.parse(report.executedAt as string))).toBe(true);

    const markdown = renderComparisonMarkdown(report);
    expect(markdown).toContain("## Missing-support failure-stage attribution");
    expect(markdown).toContain("## Paired D vs C per-query comparison");
    expect(markdown).toContain("Context ≤512");
    expect(markdown).toContain("returned (packed) supporting excerpts");
    expect(markdown).toContain("max(1, ceil(len/4))");
    expect(markdown).toContain("Bootstrap 95% CI");
    expect(markdown).toContain(`executed ${report.executedAt}`);
    expect(markdown).not.toContain("executed undefined");

    // Support attribution present on every tier and internally consistent.
    for (const tier of report.tiers) {
      const support = tier.supportAttribution;
      expect(support).toBeDefined();
      if (!support) continue;
      expect(support.allInTop5 + support.allInTop10NotTop5 + support.missingFromTop10).toBe(
        support.totalQueries,
      );
      expect(support.bySuite.reduce((sum, entry) => sum + entry.totalQueries, 0)).toBe(
        support.totalQueries,
      );
      for (const budget of ["512", "1024", "2048", "4096"] as const) {
        const coverage = support.completeGroundedContextAtBudgets[budget];
        expect(coverage).toBeGreaterThanOrEqual(0);
        expect(coverage).toBeLessThanOrEqual(1);
      }
    }

    expect(findLeaks(markdown)).toEqual([]);
    expect(findLeaks(JSON.stringify(report))).toEqual([]);
    expect(markdown).not.toContain("http");
    expect(markdown).not.toContain("Bearer ");
  });

  test("a deterministic mock run omits executedAt unless requested", async () => {
    const report = await runTierLadder({
      ...mockBase,
      tiers: ["tier-c-embeddings"],
      suites: ["beir_scifact"],
    });
    expect(report.generatedAt).toBe(new Date(Date.UTC(2026, 0, 1)).toISOString());
    expect(report.executedAt).toBeUndefined();
    const markdown = renderComparisonMarkdown(report);
    expect(markdown).not.toContain("· executed ");
    expect(findLeaks(markdown)).toEqual([]);
  });
});
