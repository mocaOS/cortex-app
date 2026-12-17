/**
 * Wave 47 / Group E-19 — citation conformance eval tests.
 */

import { beforeAll, describe, expect, test } from "bun:test";

import { wilsonCi95 } from "../../credibility/src/stats.ts";
import {
  BENCHMARK_MANIFEST_SCHEMA as MANIFEST_SCHEMA,
  verifyBenchmarkManifest,
} from "../../credibility/src/manifest.ts";
import {
  BENCHMARK_MANIFEST_SCHEMA,
  CITATION_CAUSES,
  quoteDroppedDenominator,
  rateStat,
  runCitationConformanceEval,
  type CitationConformanceRun,
} from "../src/runner.ts";

let run: CitationConformanceRun;

beforeAll(async () => {
  run = await runCitationConformanceEval({
    generatedAt: "2026-12-17T12:34:56.789Z",
    gitCommit: "0123456789abcdef0123456789abcdef01234567",
  });
});

describe("citation conformance eval", () => {
  test("emits a verified cortex/benchmark-manifest@1 receipt with Wilson CIs", () => {
    expect(run.verification.ok).toBe(true);
    expect(run.verification.errors).toEqual([]);
    expect(run.verification.authoredSuites.length).toBeGreaterThan(0);
    expect(run.verification.externalSuites).toEqual([]);
    expect(run.manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(run.manifest.schema).toBe(MANIFEST_SCHEMA);
    expect(run.manifest.datasets[0]?.id).toBe("citation_conformance_v1");
    expect(run.manifest.datasets[0]?.origin).toBe("cortex_authored");
    expect(run.manifest.datasets[0]?.contentSha256).toBe(run.corpus.contentSha256);
    expect(run.manifest.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
    const recheck = verifyBenchmarkManifest(run.manifest);
    expect(recheck.ok).toBe(true);
    const suiteIds = run.manifest.suites.map((entry) => entry.id);
    expect(suiteIds).toContain("citation_evidence_resolution_rate");
    expect(suiteIds).toContain("citation_verbatim_quote_coverage");
    expect(suiteIds).toContain("citation_unresolved_rate");
    expect(suiteIds).toContain("citation_misattribution_rejection_rate");
    expect(suiteIds).toContain("citation_non_verbatim_rejection_rate");
    expect(suiteIds).toContain("citation_stale_rate");
    for (const cause of CITATION_CAUSES) {
      expect(suiteIds).toContain(`citation_unresolved_cause_${cause}`);
    }
    // Every binary rate carries the exact Wilson 95% interval.
    const resolutionSuite = run.manifest.suites.find(
      (entry) => entry.id === "citation_evidence_resolution_rate",
    );
    expect(resolutionSuite?.ci95).toEqual(
      wilsonCi95(
        run.metrics.evidenceResolutionRate.passed,
        run.metrics.evidenceResolutionRate.n,
      ),
    );
  });

  test("computes coverage, unquoted rate and cause taxonomy from real verifier outcomes", () => {
    const { metrics } = run;
    expect(run.corpus.evidenceDerivedBeliefs).toBe(9);
    expect(metrics.verbatimQuoteCoverage.n).toBe(9);
    expect(metrics.verbatimQuoteCoverage.passed).toBe(7);
    expect(metrics.verbatimQuoteCoverage.rate).toBeCloseTo(7 / 9, 12);
    expect(metrics.unquotedBeliefRate.passed).toBe(2);
    expect(metrics.unquotedBeliefRate.rate).toBeCloseTo(2 / 9, 12);
    expect(metrics.unquotedBeliefRate.rate + metrics.verbatimQuoteCoverage.rate).toBeCloseTo(1, 12);

    // All six causes are represented and every failure is classified.
    expect(metrics.unresolvedCauses.map((entry) => entry.cause)).toEqual([...CITATION_CAUSES]);
    for (const entry of metrics.unresolvedCauses) {
      expect(entry.count).toBeGreaterThan(0);
      expect(entry.rateOfAttempts.ci95).toEqual(
        wilsonCi95(entry.count, metrics.unresolvedCitationRate.n),
      );
    }
    const failedSum = metrics.unresolvedCauses.reduce((sum, entry) => sum + entry.count, 0);
    expect(failedSum).toBe(metrics.unresolvedCitationRate.passed);
    expect(metrics.unresolvedCitationRate.passed).toBeGreaterThan(0);
    expect(metrics.unresolvedCitationRate.rate).toBeCloseTo(
      failedSum / metrics.unresolvedCitationRate.n,
      12,
    );
    expect(
      metrics.unresolvedCauses.reduce((sum, entry) => sum + entry.shareOfUnresolved, 0),
    ).toBeCloseTo(1, 12);

    for (const attempt of run.attempts) {
      if (attempt.expected === "accept") {
        expect(attempt.accepted).toBe(true);
      } else {
        expect(attempt.accepted).toBe(false);
        expect(attempt.actualCause).toBe(attempt.expectedCause);
      }
    }
  });

  test("requires 100% misattribution and non-verbatim rejection with passing positive controls", () => {
    const { metrics, controls } = run;
    expect(metrics.misattributionRejectionRate.rate).toBe(1);
    expect(metrics.misattributionRejectionRate.passed).toBe(
      metrics.misattributionRejectionRate.n,
    );
    expect(metrics.misattributionRejectionRate.n).toBeGreaterThanOrEqual(2);
    expect(controls.misattributionPositiveControl.passed).toBe(true);

    expect(metrics.nonVerbatimRejectionRate.rate).toBe(1);
    expect(metrics.nonVerbatimRejectionRate.passed).toBe(
      metrics.nonVerbatimRejectionRate.n,
    );
    expect(metrics.nonVerbatimRejectionRate.n).toBeGreaterThanOrEqual(2);
    expect(controls.nonVerbatimPositiveControl.passed).toBe(true);
  });

  test("reports stale citations after retraction/deletion and as_of filtering with a fresh positive control", () => {
    const { metrics, controls } = run;
    expect(metrics.staleCitationRate.n).toBe(7);
    expect(metrics.staleCitationRate.passed).toBe(2);
    expect(metrics.staleBreakdown.retracted_or_deleted).toBe(1);
    expect(metrics.staleBreakdown.as_of_filtered).toBe(1);
    expect(controls.staleCitationPositiveControl.freshCount).toBe(5);
    expect(controls.staleCitationPositiveControl.passed).toBe(true);
    expect(metrics.staleCitationRate.ci95).toEqual(wilsonCi95(2, 7));
  });

  test("exposes the quoteDropped / extracted denominator helper", () => {
    const ratio = quoteDroppedDenominator(15, 8);
    expect(ratio).toEqual({
      extracted: 15,
      dropped: 8,
      retained: 7,
      droppedRatio: 8 / 15,
      retainedRatio: 7 / 15,
    });
    expect(run.metrics.quoteDroppedDenominator).toEqual(
      quoteDroppedDenominator(
        run.metrics.unresolvedCitationRate.n,
        run.metrics.unresolvedCitationRate.passed,
      ),
    );
    expect(() => quoteDroppedDenominator(-1, 0)).toThrow();
    expect(() => quoteDroppedDenominator(3, 4)).toThrow();
    expect(() => quoteDroppedDenominator(1.5, 1)).toThrow();
  });

  test("rateStat handles empty denominators honestly", () => {
    const empty = rateStat(0, 0);
    expect(empty.rate).toBe(0);
    expect(empty.ci95).toEqual([0, 1]);
    expect(empty.lowSampleWarning).toBe(true);
    const small = rateStat(2, 7);
    expect(small.rate).toBeCloseTo(2 / 7, 12);
    expect(small.lowSampleWarning).toBe(true);
    expect(small.ci95).toEqual(wilsonCi95(2, 7));
  });
});
