/**
 * P99 cost negative controls.
 *
 * Independent consumer suite: imports only summarizeCosts from the Cost lane
 * evaluator and proves that a single-cluster stratum cannot support inference
 * and that a missing attempt cost yields null totals instead of free/partial
 * totals. Every negative fixture is paired with a multi-cluster, known-cost
 * matched control that includes retries.
 */

import { describe, expect, test } from "bun:test";

import { summarizeCosts } from "../src/p99-cost.ts";

type CostRow = Parameters<typeof summarizeCosts>[0][number];

/**
 * Matched control: two strata, two clusters per stratum, two successful worlds
 * per cluster, and one failed-then-successful retry world. All attempts have
 * known cost; total usd is 1.90 across 8 distinct successful worlds.
 */
function cleanRows(): CostRow[] {
  return [
    {
      world: "w1",
      cluster: "cluster-a",
      stratum: "development",
      attempt: 1,
      success: false,
      usd: 0.25,
      rssBytes: 100,
      calls: 2,
      elapsedMs: 50,
    },
    {
      world: "w1",
      cluster: "cluster-a",
      stratum: "development",
      attempt: 2,
      success: true,
      usd: 0.5,
      rssBytes: 160,
      calls: 3,
      elapsedMs: 70,
    },
    {
      world: "w5",
      cluster: "cluster-a",
      stratum: "development",
      attempt: 1,
      success: true,
      usd: 0.1,
      rssBytes: 90,
      calls: 1,
      elapsedMs: 10,
    },
    {
      world: "w2",
      cluster: "cluster-b",
      stratum: "development",
      attempt: 1,
      success: true,
      usd: 0.25,
      rssBytes: 120,
      calls: 1,
      elapsedMs: 30,
    },
    {
      world: "w6",
      cluster: "cluster-b",
      stratum: "development",
      attempt: 1,
      success: true,
      usd: 0.15,
      rssBytes: 80,
      calls: 1,
      elapsedMs: 15,
    },
    {
      world: "w3",
      cluster: "cluster-c",
      stratum: "confirmation",
      attempt: 1,
      success: true,
      usd: 0.3,
      rssBytes: 140,
      calls: 2,
      elapsedMs: 40,
    },
    {
      world: "w7",
      cluster: "cluster-c",
      stratum: "confirmation",
      attempt: 1,
      success: true,
      usd: 0.1,
      rssBytes: 95,
      calls: 1,
      elapsedMs: 12,
    },
    {
      world: "w4",
      cluster: "cluster-d",
      stratum: "confirmation",
      attempt: 1,
      success: true,
      usd: 0.2,
      rssBytes: 110,
      calls: 1,
      elapsedMs: 20,
    },
    {
      world: "w8",
      cluster: "cluster-d",
      stratum: "confirmation",
      attempt: 1,
      success: true,
      usd: 0.05,
      rssBytes: 85,
      calls: 1,
      elapsedMs: 8,
    },
  ];
}

function withRow(
  rows: readonly CostRow[],
  index: number,
  overrides: Partial<CostRow>,
): CostRow[] {
  return rows.map((row, rowIndex) =>
    rowIndex === index ? { ...row, ...overrides } : row,
  );
}

describe("p99 cost negative controls", () => {
  test("accepts the matched multi-cluster control with retries and known costs", () => {
    const summary = summarizeCosts(cleanRows());

    expect(summary.totalUsd).toBeCloseTo(1.9, 12);
    expect(summary.perSuccessUsd).toBeCloseTo(0.2375, 12);
    expect(summary.peakRssBytes).toBe(160);
    expect(summary.calls).toBe(13);
    expect(summary.elapsedMs).toBe(255);
    expect(summary.eligibleForInference).toBe(true);
  });

  test("missing cost on any attempt yields null totals, never zero or a partial sum", () => {
    const control = summarizeCosts(cleanRows());
    expect(control.totalUsd).toBeCloseTo(1.9, 12);
    expect(control.perSuccessUsd).toBeCloseTo(0.2375, 12);

    // Index 0 is the failed retry attempt; index 1 is a successful attempt.
    // Missing cost on either must poison the aggregate, so a consumer that
    // drops failed attempts or treats null as zero cannot pass.
    for (const index of [0, 1]) {
      const rows = withRow(cleanRows(), index, { usd: null });
      const summary = summarizeCosts(rows);
      expect(summary.totalUsd).toBeNull();
      expect(summary.perSuccessUsd).toBeNull();
      expect(summary.totalUsd).not.toBe(0);
    }

    const allUnknown = cleanRows().map((row) => ({ ...row, usd: null }));
    const unknownSummary = summarizeCosts(allUnknown);
    expect(unknownSummary.totalUsd).toBeNull();
    expect(unknownSummary.perSuccessUsd).toBeNull();

    const knownFree = cleanRows().map((row) => ({ ...row, usd: 0 }));
    const freeSummary = summarizeCosts(knownFree);
    expect(freeSummary.totalUsd).toBe(0);
    expect(freeSummary.perSuccessUsd).toBe(0);
  });

  test("single-cluster stratum cannot support inference while the multi-cluster control can", () => {
    expect(summarizeCosts(cleanRows()).eligibleForInference).toBe(true);

    const collapsedDevelopment = cleanRows().map((row) =>
      row.stratum === "development" ? { ...row, cluster: "cluster-a" } : row,
    );
    const developmentSummary = summarizeCosts(collapsedDevelopment);
    expect(developmentSummary.eligibleForInference).toBe(false);
    expect(developmentSummary.totalUsd).toBeCloseTo(1.9, 12);

    const collapsedConfirmation = cleanRows().map((row) =>
      row.stratum === "confirmation"
        ? { ...row, cluster: "cluster-c" }
        : row,
    );
    expect(summarizeCosts(collapsedConfirmation).eligibleForInference).toBe(
      false,
    );

    const oneCluster = cleanRows().map((row) => ({
      ...row,
      cluster: "cluster-a",
    }));
    expect(summarizeCosts(oneCluster).eligibleForInference).toBe(false);
  });

  test("counts every attempt in aggregates but divides by distinct successful worlds", () => {
    const base: CostRow[] = [
      {
        world: "rw1",
        cluster: "c1",
        stratum: "s1",
        attempt: 1,
        success: true,
        usd: 0.5,
        rssBytes: 100,
        calls: 2,
        elapsedMs: 10,
      },
      {
        world: "rw2",
        cluster: "c2",
        stratum: "s1",
        attempt: 1,
        success: true,
        usd: 0.5,
        rssBytes: 110,
        calls: 3,
        elapsedMs: 20,
      },
    ];

    const baseSummary = summarizeCosts(base);
    expect(baseSummary.totalUsd).toBeCloseTo(1, 12);
    expect(baseSummary.perSuccessUsd).toBeCloseTo(0.5, 12);

    const repeatedSuccess: CostRow[] = [
      ...base,
      {
        world: "rw1",
        cluster: "c1",
        stratum: "s1",
        attempt: 2,
        success: true,
        usd: 0.25,
        rssBytes: 120,
        calls: 1,
        elapsedMs: 5,
      },
    ];
    const repeatedSummary = summarizeCosts(repeatedSuccess);
    expect(repeatedSummary.totalUsd).toBeCloseTo(1.25, 12);
    // 1.25 / 2 distinct successful worlds, not 1.25 / 3 successful attempts.
    expect(repeatedSummary.perSuccessUsd).toBeCloseTo(0.625, 12);
    expect(repeatedSummary.peakRssBytes).toBe(120);
    expect(repeatedSummary.calls).toBe(6);
    expect(repeatedSummary.elapsedMs).toBe(35);

    const failedRetry: CostRow[] = [
      {
        world: "fw1",
        cluster: "c1",
        stratum: "s1",
        attempt: 1,
        success: false,
        usd: 0.5,
        rssBytes: 100,
        calls: 2,
        elapsedMs: 10,
      },
      {
        world: "fw1",
        cluster: "c1",
        stratum: "s1",
        attempt: 2,
        success: true,
        usd: 0.5,
        rssBytes: 110,
        calls: 3,
        elapsedMs: 20,
      },
      {
        world: "fw2",
        cluster: "c2",
        stratum: "s1",
        attempt: 1,
        success: true,
        usd: 0.5,
        rssBytes: 120,
        calls: 1,
        elapsedMs: 5,
      },
    ];
    const failedRetrySummary = summarizeCosts(failedRetry);
    expect(failedRetrySummary.totalUsd).toBeCloseTo(1.5, 12);
    // Failed attempt 1 is included in cost; denominator is 2 worlds.
    expect(failedRetrySummary.perSuccessUsd).toBeCloseTo(0.75, 12);
    expect(failedRetrySummary.peakRssBytes).toBe(120);
    expect(failedRetrySummary.calls).toBe(6);
    expect(failedRetrySummary.elapsedMs).toBe(35);

    const allFailed: CostRow[] = [
      {
        world: "af1",
        cluster: "c1",
        stratum: "s1",
        attempt: 1,
        success: false,
        usd: 0.5,
        rssBytes: 100,
        calls: 2,
        elapsedMs: 10,
      },
      {
        world: "af1",
        cluster: "c1",
        stratum: "s1",
        attempt: 2,
        success: false,
        usd: 0.25,
        rssBytes: 110,
        calls: 1,
        elapsedMs: 5,
      },
    ];
    const noSuccessSummary = summarizeCosts(allFailed);
    expect(noSuccessSummary.totalUsd).toBeCloseTo(0.75, 12);
    expect(noSuccessSummary.perSuccessUsd).toBeNull();
  });

  test("throws on duplicate world+attempt and invalid values", () => {
    const duplicatePair = cleanRows();
    duplicatePair.push({
      ...duplicatePair[0]!,
      cluster: "cluster-b",
      success: true,
      usd: 0.4,
    });
    expect(() => summarizeCosts(duplicatePair)).toThrow();

    const exactDuplicate = [...cleanRows(), { ...cleanRows()[0]! }];
    expect(() => summarizeCosts(exactDuplicate)).toThrow();

    const invalidCases: Array<Partial<CostRow>> = [
      { usd: -0.01 },
      { usd: Number.NaN },
      { usd: Number.POSITIVE_INFINITY },
      { usd: Number.NEGATIVE_INFINITY },
      { rssBytes: -1 },
      { rssBytes: Number.NaN },
      { calls: -1 },
      { calls: Number.NaN },
      { elapsedMs: -1 },
      { elapsedMs: Number.NaN },
      { attempt: 0 },
      { attempt: -1 },
      { world: "" },
      { cluster: "" },
      { stratum: "" },
    ];

    for (const overrides of invalidCases) {
      const rows = withRow(cleanRows(), 0, overrides);
      expect(() => summarizeCosts(rows)).toThrow();
    }

    expect(() => summarizeCosts(cleanRows())).not.toThrow();
  });
});
