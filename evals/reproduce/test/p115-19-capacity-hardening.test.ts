import { describe, expect, test } from "bun:test";

import {
  P110_LIMITS,
  evaluateP110Capacity,
  exceedsStrictRatio,
  validateFitClaimSeparation,
  validatePostChurnAudit,
  validateSlabPeakAccounting,
} from "../src/p110-capacity.ts";
import { VectorSlabAccountant } from "../../../packages/core/src/vector-slab-accountant.ts";

describe("p115-19 capacity strict ratio, fit-claim separation, post-churn and slab accounting", () => {
  test("enforces strict multiplicative 1.25x boundary with zero additive tolerance", () => {
    expect(P110_LIMITS.maxChurnRatio).toBe(1.25);
    expect(exceedsStrictRatio(10, 8, 1.25)).toBe(false);
    expect(exceedsStrictRatio(15, 8, 1.25)).toBe(true);
    expect(exceedsStrictRatio(8.0001, 8, 1)).toBe(true);
    expect(exceedsStrictRatio(8, 0, 1.25)).toBe(true);
    expect(exceedsStrictRatio(Number.NaN, 8, 1.25)).toBe(true);
    expect(exceedsStrictRatio(8, Number.NaN, 1.25)).toBe(true);
  });

  test("separates honest fastPreviewOk from full-contract fitClaim", () => {
    expect(
      validateFitClaimSeparation(
        { fitClaim: false, fastPreviewOk: true, fitReasons: ["paced_window_below_contract"] },
        "preview",
      ),
    ).toEqual([]);
    expect(
      validateFitClaimSeparation(
        { fitClaim: true, fastPreviewOk: true, fitReasons: ["paced_window_below_contract"] },
        "overlap",
      ).join(" "),
    ).toMatch(/fitClaim|paced_window_below_contract|overlap/i);
    expect(
      validateFitClaimSeparation(
        { fitClaim: true, pacedWindowMs: 600000, requiredPacedWindowMs: 1800000 },
        "short-window",
      ).join(" "),
    ).toMatch(/paced_window_below_contract/i);
    expect(validateFitClaimSeparation({}, "absent")).toEqual([]);
  });

  test("rejects stale hits, tautological empty checks, and >1.25x post-churn ratios", () => {
    const boundary = validatePostChurnAudit(
      {
        cleanP95Ms: 8,
        postChurnP95Ms: 10,
        p95RatioVsClean: 1.25,
        staleHitCount: 0,
        checks: [{ targetId: "deleted", expectedState: "absent", observedState: "absent" }],
      },
      "boundary",
    );
    expect(boundary).toEqual([]);
    expect(
      validatePostChurnAudit(
        {
          cleanP95Ms: 8,
          postChurnP95Ms: 15,
          p95RatioVsClean: 1.875,
          staleHitCount: 0,
          checks: [{ targetId: "deleted", expectedState: "absent", observedState: "absent" }],
        },
        "slow",
      ).join(" "),
    ).toMatch(/exceeds|1\.25/);
    expect(
      validatePostChurnAudit(
        { staleHitCount: 1, ok: true, checks: [{ expectedState: "absent", observedState: "present" }] },
        "stale",
      ).join(" "),
    ).toMatch(/staleHitCount/i);
    expect(
      validatePostChurnAudit({ staleHitCount: 0, ok: true, checks: [] }, "empty").join(" "),
    ).toMatch(/tautological|empty/i);
  });

  test("rejects fitClaim=true with paced_window_below_contract at evidence evaluation", () => {
    const base = {
      schema: "cortex/p110-capacity@1",
      loadEnabled: true,
      idle: false,
      corpusSize: "60k",
      targetCorpusSize: "60k",
      observedCorpusSize: "60k",
      reportedPeakRss: { pid: 1001, bytes: 180 * 1024 * 1024 },
      reportedP95Ms: 30,
      rawTimingsMs: Array.from({ length: 200 }, () => 30),
      workload: {
        mode: "stress",
        loadEnabled: true,
        idle: false,
        requestsCompleted: 600,
        requestedCorpusSize: "60k",
        observedCorpusSize: "60k",
        recordsLoaded: 60000,
      },
      processes: { servicePid: 1001, fixturePid: 1002, harnessPid: 1002 },
      rss: {
        servicePid: 1001,
        limitBytes: 512 * 1024 * 1024,
        reportedPeak: { pid: 1001, bytes: 180 * 1024 * 1024 },
        samples: [{ pid: 1001, phase: "load", rssBytes: 180 * 1024 * 1024, timestampMs: 1 }],
      },
      latency: { limitMs: 500, rawTimingsMs: Array.from({ length: 200 }, () => 30), reportedP95Ms: 30, requestsTimed: 200 },
      limits: { maxPeakRssBytes: 512 * 1024 * 1024, maxP95Ms: 500, requiredCorpusSize: "60k", requiredRecords: 60000, requireLoadEnabled: true },
    };
    expect(evaluateP110Capacity(base).qualified).toBe(true);
    const contradictory = evaluateP110Capacity({
      ...base,
      fitClaim: true,
      fastPreviewOk: true,
      fitReasons: ["paced_window_below_contract"],
    });
    expect(contradictory.qualified).toBe(false);
    expect(contradictory.reasons.join(" ")).toMatch(/fitClaim|paced_window_below_contract/i);
  });

  test("enforces VectorSlabAccountant peak <= cap and slab formula/peak reconciliation", () => {
    const accountant = new VectorSlabAccountant(1024);
    const token = accountant.reserve({ category: "binaryPartitions", bytes: 700, label: "base" });
    expect(token).toBeDefined();
    const ok = validateSlabPeakAccounting(
      {
        slab: {
          reservedSlabBytes: 700,
          maxSlabBytes: 1024,
          expectedSlabBytes: 700,
          rows: 7,
          dimensions: 10,
          bytesPerElement: 10,
          coldPeakRssBytes: 700,
          warmPeakRssBytes: 720,
          reportedPeakRssBytes: 1000,
          measuredPeakRssBytes: 1000,
          accountant,
        },
        measuredPeakBytes: 1000,
        maxAllowedBytes: 1024,
      },
      "slab-ok",
    );
    expect(ok).toEqual([]);
    const overCap = validateSlabPeakAccounting(
      {
        slab: {
          reservedSlabBytes: 2000,
          maxSlabBytes: 1024,
          expectedSlabBytes: 2000,
          accountant: { peakReservedBytes: 2048, capBytes: 1024 },
        },
      },
      "slab-over",
    );
    expect(overCap.join(" ")).toMatch(/cap|maxSlabBytes/i);
    const badFormula = validateSlabPeakAccounting(
      {
        slab: {
          reservedSlabBytes: 700,
          expectedSlabBytes: 700,
          rows: 7,
          dimensions: 10,
          bytesPerElement: 11,
        },
      },
      "slab-formula",
    );
    expect(badFormula.join(" ")).toMatch(/formula/i);
  });
});
