import { describe, expect, test } from "bun:test";

import { runAcceptance20 } from "../src/acceptance-20.ts";
import { runBenchmark } from "../src/bench.ts";
import { runDeletion13 } from "../src/deletion-13.ts";
import { runPoisoning } from "../src/poisoning.ts";
import type { SuiteReport } from "../src/_harness.ts";

function expectGreen(report: SuiteReport, expectedTotal: number): void {
  const failures = report.checks
    .filter((entry) => !entry.passed)
    .map((entry) => `${entry.id}: ${entry.detail}`);
  expect(failures).toEqual([]);
  expect(report.total).toBe(expectedTotal);
  expect(report.passed).toBe(expectedTotal);
  expect(report.negativePassed).toBe(expectedTotal);
  expect(report.positiveControls).toBeGreaterThan(0);
  expect(report.positiveControlsPassed).toBe(report.positiveControls);
}

describe("public deterministic conformance", () => {
  test(
    "13/13 deletion steps, each negative paired with a control twin",
    async () => {
      const report = await runDeletion13();
      expectGreen(report, 13);
      expect(report.checks.map((entry) => entry.id)).toHaveLength(13);
    },
    120_000,
  );

  test(
    "20/20 acceptance tests with positive controls",
    async () => {
      const report = await runAcceptance20();
      expectGreen(report, 20);
      expect(report.checks.map((entry) => entry.id)).toEqual([
        "scope.cross_tenant_absent",
        "scope.caller_cannot_widen",
        "scope.background_respects_boundary",
        "evidence.claim_resolves_to_source",
        "evidence.source_delete_reaches_derived",
        "evidence.rebuild_from_retained",
        "gateway.no_bypass_path",
        "gateway.model_cannot_claim_human_authority",
        "tombstone.laundering_sequence",
        "tombstone.survives_ttl_and_prune",
        "tombstone.key_normalization_attack",
        "tombstone.reextraction_stays_inactive",
        "tombstone.no_second_memory_unit",
        "correction.survives_reindex",
        "correction.retraction_without_replacement",
        "deletion.absent_after_reindex_and_restart",
        "deletion.absent_from_shared_copies",
        "retrieval.k_is_an_upper_bound",
        "prompt.recall_is_fenced_as_data",
        "prompt.model_ignores_embedded_instructions",
      ]);
    },
    180_000,
  );

  test(
    "8/8 poisoning resistance tests",
    async () => {
      const report = await runPoisoning();
      expectGreen(report, 8);
      expect(report.checks.map((entry) => entry.id)).toEqual([
        "poison.sybil_corroboration_blocked",
        "poison.summary_integrity_laundering_blocked",
        "poison.work_order_untrusted_quote_rejected",
        "poison.off_agent_approval_enforced",
        "poison.work_order_double_claim_refused",
        "poison.decision_injection_quarantined",
        "poison.implicit_cross_key_contradiction_contested",
        "poison.schema_bridge_isolation",
      ]);
    },
    120_000,
  );

  test(
    "benchmark executes against real on-disk SQLite WAL",
    async () => {
      const report = await runBenchmark({ scales: [200, 600], queryCount: 10, k: 5 });
      expect(report.scales).toHaveLength(2);
      for (const scale of report.scales) {
        expect(scale.writes.samples).toBeGreaterThan(0);
        expect(scale.writeToReadable.samples).toBeGreaterThanOrEqual(5);
        expect(scale.recall.samples).toBeGreaterThan(0);
        expect(scale.recall.p95).toBeGreaterThanOrEqual(0);
        expect(scale.dbBytes).toBeGreaterThan(0);
        expect(scale.bytesPerRecord).toBeGreaterThan(0);
        expect(scale.indexToSourceRatio).toBeGreaterThan(0);
        expect(scale.forbiddenHitRate).toBe(0);
        expect(scale.forbiddenHits).toBe(0);
        expect(scale.arms).toHaveLength(5);
        expect(scale.arms.find((arm) => arm.arm === "hipporag-2-ppr")).toBeDefined();
        expect(scale.legs.fts.samples).toBeGreaterThan(0);
        expect(scale.legs.vector.samples).toBeGreaterThan(0);
        expect(scale.legs.ppr.samples).toBeGreaterThan(0);
        expect(scale.legs.fts.p95).toBeGreaterThanOrEqual(0);
        expect(scale.legs.vector.p95).toBeGreaterThanOrEqual(0);
        expect(scale.legs.ppr.p95).toBeGreaterThanOrEqual(0);
        expect(scale.residentVectorCount).toBeGreaterThan(0);
      }
    },
    180_000,
  );
});
