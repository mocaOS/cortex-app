import { describe, expect, test } from "bun:test";

import { runMultiScopeConformance } from "../src/multi-scope.ts";
import type { SuiteReport } from "../src/_harness.ts";

function expectGreen(report: SuiteReport, expectedTotal: number): void {
  const failures = report.checks
    .filter((entry) => !entry.passed)
    .map((entry) => `${entry.id}: ${entry.detail}`);
  expect(failures).toEqual([]);
  expect(report.total).toBe(expectedTotal);
  expect(report.passed).toBe(expectedTotal);
  expect(report.negativePassed).toBe(expectedTotal);
  expect(report.positiveControls).toBe(expectedTotal);
  expect(report.positiveControlsPassed).toBe(expectedTotal);
}

describe("multi-scope conformance", () => {
  test(
    "9/9 multi-scope checks, each negative paired with a positive control",
    async () => {
      const report = await runMultiScopeConformance();
      expectGreen(report, 9);
      expect(report.checks.map((entry) => entry.id)).toEqual([
        "multi_scope.explicit_single_never_leaks",
        "multi_scope.subset_strictly_bounded",
        "multi_scope.global_score_beats_weak_local_rank1",
        "multi_scope.abstained_scope_silent",
        "multi_scope.k_upper_bound_and_fencing",
        "multi_scope.prescreen_scales_many_scopes",
        "multi_scope.graph_core_no_synthetic_cross_edges",
        "multi_scope.documents_exact_pagination_and_coverage",
        "multi_scope.tombstone_and_deletion_respected",
      ]);
      for (const entry of report.checks) {
        expect(entry.positiveControl?.passed).toBe(true);
        expect(entry.negativePassed).toBe(true);
      }
    },
    180_000,
  );
});
