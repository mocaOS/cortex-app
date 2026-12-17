/**
 * Multi-scope relevance & tail-latency benchmark (`cortex/multi-scope-bench@1`).
 *
 * Pins the benchmark contract on the hermetic `quick` scale:
 *  - deterministic report schema and tier sweep (1, 6, 7, 20, 60);
 *  - zero cross-scope leaks and strong single-scope oracle recall (> 0.8);
 *  - pre-screen telemetry at N = 20 (above the 6-scope threshold);
 *  - accurate source-filtered wildcard starvation telemetry;
 *  - URL-free Markdown + parseable JSON CLI formatting.
 */

import { describe, expect, test } from "bun:test";

import {
  MULTI_SCOPE_MAX_ACTIVE,
  MULTI_SCOPE_PRESCREEN_THRESHOLD,
  type RecallPhaseStats,
  type RecallResponse,
} from "@mocaos/cortex-core";

import {
  BENCH_K,
  BENCH_RECALL_AT,
  BENCH_SEED,
  BENCH_SCALE_CONFIGS,
  MULTI_SCOPE_BENCH_SCHEMA,
  buildQueryPlans,
  formatMultiScopeBenchMarkdown,
  parseBenchArgs,
  recallAtK,
  runMultiScopeBench,
  sumNonOverlappingPhaseMs,
  type BenchScale,
  type MultiScopeBenchReport,
} from "../src/bench.ts";

let reportPromise: Promise<MultiScopeBenchReport> | undefined;

function quickReport(): Promise<MultiScopeBenchReport> {
  if (reportPromise === undefined) {
    reportPromise = runMultiScopeBench({ scale: "quick" });
  }
  return reportPromise;
}

const TEST_TIMEOUT_MS = 60_000;

function expectFiniteInRange(value: unknown, min: number, max: number): void {
  expect(typeof value).toBe("number");
  expect(Number.isFinite(value as number)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(min);
  expect(value as number).toBeLessThanOrEqual(max);
}

describe("multi-scope benchmark report", () => {
  test(
    "produces a deterministic schema for the quick-scale scope sweep",
    async () => {
      const report = await quickReport();

      expect(report.schema).toBe(MULTI_SCOPE_BENCH_SCHEMA);
      expect(report.scale).toBe("quick");
      expect(report.seed).toBe(BENCH_SEED);
      expect(report.k).toBe(BENCH_K);
      expect(report.k).toBe(10);
      expect(report.recallAt).toBe(BENCH_RECALL_AT);
      expect(report.recallAt).toBe(5);
      expect(report.prescreenThreshold).toBe(MULTI_SCOPE_PRESCREEN_THRESHOLD);
      expect(report.prescreenThreshold).toBe(6);
      expect(report.maxActiveScopes).toBe(MULTI_SCOPE_MAX_ACTIVE);
      expect(report.maxActiveScopes).toBe(8);

      expect(report.tiers.map((tier) => tier.scopeCount)).toEqual(
        [...BENCH_SCALE_CONFIGS.quick.tiers],
      );
      expect(report.tiers.map((tier) => tier.scopeCount)).toEqual([1, 6, 7, 20, 60]);

      for (const tier of report.tiers) {
        expect(tier.noisyScopeCount).toBeGreaterThanOrEqual(0);
        expect(tier.needleScopeCount).toBeGreaterThan(0);
        expect(tier.noisyScopeCount + tier.needleScopeCount).toBe(tier.scopeCount);
        expect(tier.documentCount).toBeGreaterThan(0);
        expect(tier.queryCount).toBeGreaterThan(0);
        expect(tier.queryCount).toBeLessThanOrEqual(
          BENCH_SCALE_CONFIGS.quick.queriesPerTier,
        );
        expectFiniteInRange(tier.oracleRecall5, 0, 1);
        expectFiniteInRange(tier.wildcardRecall5, 0, 1);
        expectFiniteInRange(tier.recallRetentionRatio, 0, 1);
        expectFiniteInRange(tier.wildcardMrr10, 0, 1);
        expectFiniteInRange(tier.wildcardNdcg10, 0, 1);
        expectFiniteInRange(tier.prescreenHitRate, 0, 1);
        expect(Number.isInteger(tier.prescreenHitCount)).toBe(true);
        expect(tier.prescreenHitCount).toBeGreaterThanOrEqual(0);
        expect(tier.prescreenHitCount).toBeLessThanOrEqual(tier.queryCount);
        expect(Number.isInteger(tier.scopesScreenedMax)).toBe(true);
        expect(tier.scopesScreenedMax).toBeGreaterThanOrEqual(0);
        expect(tier.scopesScreenedMax).toBeLessThanOrEqual(tier.scopeCount);
        expect(Number.isInteger(tier.maxScopesQueried)).toBe(true);
        expect(tier.maxScopesQueried).toBeGreaterThan(0);
        expect(tier.maxScopesQueried).toBeLessThanOrEqual(tier.scopeCount);
        expect(Number.isInteger(tier.crossScopeLeakCount)).toBe(true);
        expect(tier.crossScopeLeakCount).toBeGreaterThanOrEqual(0);
        expect(tier.p50Ms).toBeGreaterThanOrEqual(0);
        expect(tier.p95Ms).toBeGreaterThanOrEqual(tier.p50Ms);
        expect(tier.p99Ms).toBeGreaterThanOrEqual(tier.p95Ms);
        for (const key of ["visibilityMs", "ftsMs", "vectorMs", "pprMs", "dbMs"] as const) {
          expect(tier.phases[key]).toBeGreaterThanOrEqual(0);
          expect(Number.isFinite(tier.phases[key])).toBe(true);
        }
        expect(Number.isInteger(tier.phaseSumExceedsElapsedCount)).toBe(true);
        expect(tier.phaseSumExceedsElapsedCount).toBeGreaterThanOrEqual(0);
        expect(tier.phaseSumExceedsElapsedCount).toBeLessThanOrEqual(tier.queryCount);
      }

      expect(report.totals.queries).toBe(
        report.tiers.reduce((sum, tier) => sum + tier.queryCount, 0),
      );
      expect(report.totals.crossScopeLeakCount).toBe(
        report.tiers.reduce((sum, tier) => sum + tier.crossScopeLeakCount, 0),
      );
      expect(report.totals.phaseSumExceedsElapsedCount).toBe(
        report.tiers.reduce((sum, tier) => sum + tier.phaseSumExceedsElapsedCount, 0),
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "has zero cross-scope leaks and positive oracle recall (> 0.8)",
    async () => {
      const report = await quickReport();

      expect(report.totals.crossScopeLeakCount).toBe(0);
      for (const tier of report.tiers) {
        expect(tier.crossScopeLeakCount).toBe(0);
        expect(tier.oracleRecall5).toBeGreaterThan(0.8);
        expect(tier.oracleRecall5).toBeLessThanOrEqual(1);
        expect(tier.wildcardRecall5).toBeLessThanOrEqual(tier.oracleRecall5 + 1e-9);
        expect(tier.recallRetentionRatio).toBeCloseTo(
          tier.oracleRecall5 > 0 ? tier.wildcardRecall5 / tier.oracleRecall5 : 0,
          3,
        );
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "measures pre-screen hit rate above the 6-scope threshold at N = 20",
    async () => {
      const report = await quickReport();
      const tier20 = report.tiers.find((tier) => tier.scopeCount === 20);
      expect(tier20).toBeDefined();
      if (!tier20) return;

      // The tier really is above the pre-screen threshold (> 6 scopes).
      expect(tier20.scopeCount).toBeGreaterThan(MULTI_SCOPE_PRESCREEN_THRESHOLD);
      expect(tier20.scopesScreenedMax).toBe(20);
      // Active scopes stay bounded by MULTI_SCOPE_MAX_ACTIVE after pre-screen.
      expect(tier20.maxScopesQueried).toBeLessThanOrEqual(MULTI_SCOPE_MAX_ACTIVE);
      expect(tier20.maxScopesQueried).toBeLessThan(20);

      // Hit-rate telemetry is internally consistent and was actually measured.
      expect(tier20.prescreenHitRate).toBeGreaterThan(0);
      expect(tier20.prescreenHitRate).toBeLessThanOrEqual(1);
      expect(tier20.prescreenHitCount).toBe(
        Math.round(tier20.prescreenHitRate * tier20.queryCount),
      );
      expect(tier20.wildcardRecall5).toBeLessThanOrEqual(tier20.prescreenHitRate + 1e-9);

      // Six scopes do not trigger the pre-screen: every scope is queried.
      const tier6 = report.tiers.find((tier) => tier.scopeCount === 6);
      expect(tier6).toBeDefined();
      if (!tier6) return;
      expect(tier6.scopesScreenedMax).toBe(0);
      expect(tier6.prescreenHitRate).toBe(1);
      expect(tier6.maxScopesQueried).toBe(6);

      // Seven scopes is the first tier over the threshold.
      const tier7 = report.tiers.find((tier) => tier.scopeCount === 7);
      expect(tier7).toBeDefined();
      if (!tier7) return;
      expect(tier7.scopesScreenedMax).toBe(7);
      expect(tier7.maxScopesQueried).toBeLessThanOrEqual(MULTI_SCOPE_MAX_ACTIVE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "records source-filter starvation telemetry accurately",
    async () => {
      const report = await quickReport();
      const probe = report.sourceFilter;

      expect(probe.scopeCount).toBe(20);
      expect(probe.sourcePrefix).toBe("needle-source/");
      expect(probe.queries).toBeGreaterThan(0);
      expect(probe.queries).toBe(probe.perQuery.length);

      const computedHits = probe.perQuery.filter((entry) => entry.hit).length;
      const computedFiltered = probe.perQuery.filter((entry) => entry.filteredBySource).length;
      expect(probe.hits).toBe(computedHits);
      expect(probe.filteredBySourceCount).toBe(computedFiltered);
      expect(probe.recall5).toBeCloseTo(computedHits / probe.queries, 4);
      expect(probe.falseFilteredBySourceRate).toBeCloseTo(computedFiltered / probe.queries, 4);

      // The quick fixture exercises real starvation: at least one small-source
      // query abstains with `filtered_by_source` after a non-empty pre-filter.
      expect(probe.filteredBySourceCount).toBeGreaterThan(0);
      expect(probe.recall5).toBeLessThan(1);

      for (const entry of probe.perQuery) {
        expect(entry.queryId.length).toBeGreaterThan(0);
        expect(entry.returned).toBeGreaterThanOrEqual(0);
        expect(entry.returned).toBeLessThanOrEqual(BENCH_K);
        if (entry.filteredBySource) {
          expect(entry.hit).toBe(false);
          expect(entry.returned).toBe(0);
          expect(entry.abstentionReason).toBe("filtered_by_source");
        }
        if (entry.hit) {
          expect(entry.filteredBySource).toBe(false);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "query plans are strictly unique within every tier across quick, standard and full",
    () => {
      const scales: readonly BenchScale[] = ["quick", "standard", "full"];
      for (const scale of scales) {
        const config = BENCH_SCALE_CONFIGS[scale];
        for (const scopeCount of config.tiers) {
          const plans = buildQueryPlans(scopeCount, config.queriesPerTier);
          expect(plans.length).toBeGreaterThan(0);
          expect(new Set(plans.map((plan) => plan.query)).size).toBe(plans.length);
          expect(new Set(plans.map((plan) => plan.queryId)).size).toBe(plans.length);
          expect(new Set(plans.map((plan) => plan.token)).size).toBe(plans.length);
        }
      }
      // Full-scale maximum: 12 queries in a 100-scope tier must all differ.
      const fullPlans = buildQueryPlans(100, BENCH_SCALE_CONFIGS.full.queriesPerTier);
      expect(fullPlans).toHaveLength(12);
      expect(new Set(fullPlans.map((plan) => plan.query)).size).toBe(12);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "non-overlapping phase sum excludes dbMs, decryptMs and pprMs rollups",
    () => {
      const phases: RecallPhaseStats = {
        visibilityMs: 1,
        embedMs: 2,
        ftsMs: 3,
        vectorMs: 4,
        contextMs: 5,
        tripleMs: 6,
        propositionLiftMs: 7,
        fusionMs: 8,
        rerankHttpMs: 9,
        chainScoringMs: 10,
        excerptMs: 11,
        // Overlapping rollups / enclosed tails must not be added on top.
        pprMs: 500,
        decryptMs: 600,
        dbMs: 1_000,
        embedCacheHit: false,
        rerankCacheHits: 0,
      };
      const sum = sumNonOverlappingPhaseMs(phases);
      expect(sum).toBe(66);
      expect(sum).toBeLessThan(phases.dbMs ?? 0);
      expect(sumNonOverlappingPhaseMs(undefined)).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "recallAtK de-duplicates repeated returned IDs and stays bounded by 1",
    () => {
      const duplicateResponse = {
        items: [{ id: "ev_dup" }, { id: "ev_dup" }, { id: "ev_dup" }],
      } as unknown as RecallResponse;
      expect(recallAtK(duplicateResponse, ["ev_dup"], 5)).toBe(1);

      const mixedResponse = {
        items: [{ id: "ev_a" }, { id: "ev_a" }, { id: "ev_b" }],
      } as unknown as RecallResponse;
      expect(recallAtK(mixedResponse, ["ev_a", "ev_b"], 5)).toBe(1);

      const topFiveResponse = {
        items: [
          { id: "x1" },
          { id: "x2" },
          { id: "x3" },
          { id: "x4" },
          { id: "x5" },
          { id: "ev_a" },
        ],
      } as unknown as RecallResponse;
      expect(recallAtK(topFiveResponse, ["ev_a"], 5)).toBe(0);
      expect(recallAtK(topFiveResponse, ["ev_a"], 6)).toBe(1);
      expect(recallAtK(topFiveResponse, [], 5)).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "renders URL-free Markdown and serializes to JSON",
    async () => {
      const report = await quickReport();
      const markdown = formatMultiScopeBenchMarkdown(report);

      expect(markdown).toContain("# Multi-Scope Relevance & Tail-Latency Benchmark");
      expect(markdown).toContain("| scopes | queries | oracle R@5 |");
      expect(markdown).toContain("Source-filtered wildcard starvation probe");
      expect(markdown).not.toMatch(/https?:\/\//u);
      expect(markdown).not.toContain("gitlab://");
      expect(markdown).not.toContain("needle-repo");

      const serialized = JSON.stringify(report);
      expect(serialized).not.toMatch(/https?:\/\//u);
      expect(JSON.parse(serialized)).toEqual(report);

      const parsed = parseBenchArgs(["--scale", "full", "--json"]);
      expect(parsed).toEqual({ scale: "full", json: true, help: false });
      expect(() => parseBenchArgs(["--scale", "huge"])).toThrow();
    },
    TEST_TIMEOUT_MS,
  );
});
