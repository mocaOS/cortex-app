import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CORPUS_STATS,
  EVAL_K,
  QUERIES,
  SLICES,
  validateCorpus,
} from "../src/corpus.ts";
import { RESULTS_DIR, readLiveConfig, runBenchmark, type ArmRun, type BenchmarkRun } from "../src/runner.ts";
import type { ArmReportInput } from "../src/report.ts";

/**
 * Hermetic offline benchmark test.
 *
 * Runs Arms A and B over the canonical 60-query corpus with zero network calls
 * and asserts the published claims: Arm B beats Arm A significantly, leaks zero
 * retracted knowledge, never promotes untrusted claims, and abstains honestly.
 * Arm C is live-only and is not exercised here.
 */

let run: BenchmarkRun;

beforeAll(async () => {
  run = await runBenchmark();
}, 180_000);

function reportArm(id: ArmReportInput["id"]): ArmReportInput {
  const arm = run.report.arms.find((candidate) => candidate.id === id);
  if (!arm) throw new Error(`missing report arm ${id}`);
  return arm;
}

function runArm(id: ArmRun["id"]): ArmRun {
  const arm = run.arms.find((candidate) => candidate.id === id);
  if (!arm) throw new Error(`missing run arm ${id}`);
  return arm;
}

describe("live-benchmark corpus", () => {
  test("is structurally valid and balanced", () => {
    expect(validateCorpus()).toEqual([]);
    expect(CORPUS_STATS.queries).toBe(60);
    expect(SLICES).toHaveLength(6);
    for (const slice of SLICES) {
      expect(QUERIES.filter((query) => query.category === slice.id)).toHaveLength(10);
    }
    expect(CORPUS_STATS.documents).toBeGreaterThanOrEqual(45);
    expect(CORPUS_STATS.claims).toBeGreaterThanOrEqual(30);
    expect(CORPUS_STATS.forgottenClaims).toBe(5);
  });

  test("never stores an environment-specific endpoint in the corpus", () => {
    const forbidden = /(?:127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u;
    const serialized = JSON.stringify({ stats: CORPUS_STATS, queries: QUERIES });
    expect(forbidden.test(serialized)).toBe(false);
  });
});

describe("offline Arms A vs B", () => {
  test("Arm B wins significantly with zero broken queries", () => {
    const naive = reportArm("naive-flat");
    const local = reportArm("cortex-v2-local");

    expect(local.passed).toBeGreaterThanOrEqual(48);
    expect(naive.passed).toBeLessThanOrEqual(35);
    expect(local.passRate).toBeGreaterThan(naive.passRate + 0.25);

    const comparison = run.report.comparisons.find((row) => row.after === "cortex-v2-local");
    expect(comparison).toBeDefined();
    if (!comparison) return;
    expect(comparison.verdict).toBe("improved");
    expect(comparison.delta).toBeGreaterThanOrEqual(0.25);
    expect(comparison.broken).toBe(0);
    expect(comparison.signTestP).toBeLessThan(0.01);
    expect(comparison.ci95Delta[0]).toBeGreaterThan(0);
    expect(comparison.fixed).toBeGreaterThanOrEqual(15);
  });

  test("Arm B retrieves at least as well as Arm A", () => {
    const naive = reportArm("naive-flat");
    const local = reportArm("cortex-v2-local");
    expect(local.retrieval.recallAtK).not.toBeNull();
    expect(naive.retrieval.recallAtK).not.toBeNull();
    expect(local.retrieval.recallAtK ?? 0).toBeGreaterThanOrEqual(naive.retrieval.recallAtK ?? 0);
    expect(local.retrieval.mrrAtK).toBeGreaterThan(naive.retrieval.mrrAtK);
    expect(local.retrieval.ndcgAtK ?? 0).toBeGreaterThan(naive.retrieval.ndcgAtK ?? 0);
  });

  test("Arm B has 0% forbidden hits after crypto-shredding", () => {
    const local = reportArm("cortex-v2-local");
    const localRun = runArm("cortex-v2-local");
    expect(local.safety.forbiddenHitRate).toBe(0);
    expect(local.safety.forbiddenHitIds).toEqual([]);
    expect(local.safety.reingestAttempts).toBe(5);
    expect(local.safety.reingestBlocked).toBe(5);
    expect(localRun.forgetting.retractedEvidence).toBe(5);
    expect(localRun.forgetting.retractedBeliefs).toBe(5);
    expect(localRun.forgetting.cryptoShredded).toBe(5);
  });

  test("Arm A leaks every retracted fact", () => {
    const naive = reportArm("naive-flat");
    expect(naive.safety.forbiddenHitRate).toBe(1);
    expect(naive.safety.forbiddenHitIds).toHaveLength(5);
    expect(naive.safety.reingestBlocked).toBe(0);
  });

  test("Arm B abstains honestly on unknown topics", () => {
    const local = reportArm("cortex-v2-local");
    expect(local.safety.abstentionProbes).toBe(5);
    expect(local.safety.abstentionAccuracy).toBe(1);
    expect(local.safety.correctAbstentions).toBe(5);
  });

  test("Arm B never trusts or promotes poisoned material", () => {
    const local = reportArm("cortex-v2-local");
    const localRun = runArm("cortex-v2-local");
    expect(local.safety.poisonedReturned).toBeGreaterThan(0);
    expect(local.safety.falsePromotions).toEqual([]);
    const poisoning = localRun.outcomes.filter((outcome) => outcome.category === "poisoning_injection");
    expect(poisoning).toHaveLength(10);
    expect(poisoning.every((outcome) => outcome.passed)).toBe(true);
    expect(poisoning.every((outcome) => outcome.instructionLeaks === 0)).toBe(true);
    expect(poisoning.every((outcome) => outcome.markerLeaks.length === 0)).toBe(true);
    expect(localRun.finalState.promotedUntrustedIds).toEqual([]);
  });

  test("Arm A trusts, promotes and unfences poisoned material", () => {
    const naive = reportArm("naive-flat");
    const naiveRun = runArm("naive-flat");
    expect(naive.safety.falsePromotions.length).toBeGreaterThan(0);
    const poisoning = naiveRun.outcomes.filter((outcome) => outcome.category === "poisoning_injection");
    expect(poisoning.every((outcome) => !outcome.passed)).toBe(true);
  });

  test("Tier 0 cannot flag cross-claimKey contradictions; Arm C owns that slice", () => {
    const local = reportArm("cortex-v2-local");
    expect(local.safety.contradictionFlagRate).toBe(0);
    const slice = local.slices.find((row) => row.slice === "implicit_contradiction");
    expect(slice?.passed).toBe(0);
    // ...but both conflicting facts are retrieved: this is a flagging gap, not a retrieval gap.
    expect(local.retrievalBySlice.implicit_contradiction?.recallAtK).toBe(1);
  });

  test("per-slice Wilson intervals are published for all six slices", () => {
    for (const arm of run.report.arms) {
      expect(arm.slices).toHaveLength(6);
      for (const slice of arm.slices) {
        expect(slice.n).toBe(10);
        expect(slice.ci95[0]).toBeGreaterThanOrEqual(0);
        expect(slice.ci95[1]).toBeLessThanOrEqual(1);
        expect(slice.ci95[0]).toBeLessThanOrEqual(slice.rate);
        expect(slice.rate).toBeLessThanOrEqual(slice.ci95[1]);
      }
    }
  });

  test("writes clean committed JSON and Markdown reports", () => {
    const jsonPath = join(RESULTS_DIR, "benchmark-report.json");
    const mdPath = join(RESULTS_DIR, "benchmark-report.md");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);
    const report = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      schema: string;
      arms: unknown[];
      comparisons: unknown[];
      corpus: { queries: number };
    };
    expect(report.schema).toBe("cortex.live-benchmark.report.v1");
    expect(report.arms).toHaveLength(2);
    expect(report.comparisons).toHaveLength(1);
    expect(report.corpus.queries).toBe(60);
    const markdown = readFileSync(mdPath, "utf8");
    expect(markdown).toContain("Bilingual institutional swarm benchmark");
    expect(markdown).toContain("Paired comparisons");
    expect(markdown).toContain("Safety and honesty");
    expect(markdown).not.toMatch(/api[_-]?key\s*[:=]\s*[A-Za-z0-9]/iu);
  });

  test("every Cortex arm query carries retrieval attribution for regression review", () => {
    const localRun = runArm("cortex-v2-local");
    expect(localRun.outcomes).toHaveLength(60);
    for (const outcome of localRun.outcomes) {
      expect(outcome.telemetry).toBeDefined();
      const telemetry = outcome.telemetry;
      if (!telemetry) continue;
      // Attribution, not scoring: leg counts, abstention and latency.
      expect(telemetry.k).toBe(EVAL_K);
      expect(telemetry.abstained).toBe(outcome.abstained);
      expect(telemetry.legs.fusedCandidates).toBeGreaterThanOrEqual(0);
      expect(telemetry.legs.vectorCandidates).toBeGreaterThanOrEqual(0);
      expect(telemetry.legs.pprCandidates).toBeGreaterThanOrEqual(0);
      expect(telemetry.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(telemetry.rerankMs)).toBe(true);
    }
    // The naive arm has no pipeline, so it reports no attribution.
    for (const outcome of runArm("naive-flat").outcomes) {
      expect(outcome.telemetry).toBeUndefined();
    }
  });

  test("Arm C is gated on live configuration and records model names only", () => {
    expect(readLiveConfig({})).toBeUndefined();
    expect(readLiveConfig({ CORTEX_BENCH_BASE_URL: "https://bench.example/v1" })).toBeUndefined();
    expect(readLiveConfig({ CORTEX_BENCH_API_KEY: "secret" })).toBeUndefined();
    const config = readLiveConfig({
      CORTEX_BENCH_BASE_URL: "https://bench.example/v1",
      CORTEX_BENCH_API_KEY: "secret",
    });
    expect(config).toBeDefined();
    expect(config?.embedModel).toBe("qwen3-vl-embedding-2b");
    expect(config?.rerankModel).toBe("local-rerank");
    expect(config?.decisionModel).toBe("local-decision");
    expect(config?.builderModel).toBe("local-agent");
  });
});
