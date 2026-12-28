/**
 * P99 cost summary — independent positive consumer control.
 *
 * Reconciles disjoint paired pilot rows pooled from two matched strata, each
 * with two matched clusters. Every cell carries:
 *   - a retried world: failed attempt 1 plus successful attempt 2;
 *   - a repeat-success world: attempts 1 and 2 both succeed;
 *   - a failed-only control world.
 *
 * All attempts are costed, but per-success cost divides by the number of
 * distinct worlds with at least one success (8), not successful attempts (12)
 * or all worlds (12). Every usd value is an exact dyadic fraction.
 */

import { describe, expect, test } from "bun:test";

import { summarizeCosts, type CostRow } from "../src/p99-cost.ts";

const STRATA = ["pilot", "control"] as const;
const CLUSTERS = ["cluster-a", "cluster-b"] as const;

function cellRows(stratum: string, cluster: string): CostRow[] {
  const prefix = `${stratum}/${cluster}`;
  return [
    {
      world: `${prefix}/retry`,
      cluster,
      stratum,
      attempt: 1,
      success: false,
      usd: 0.0625,
      rssBytes: 1000,
      calls: 1,
      elapsedMs: 10,
    },
    {
      world: `${prefix}/retry`,
      cluster,
      stratum,
      attempt: 2,
      success: true,
      usd: 0.125,
      rssBytes: 2000,
      calls: 2,
      elapsedMs: 20,
    },
    {
      world: `${prefix}/repeat`,
      cluster,
      stratum,
      attempt: 1,
      success: true,
      usd: 0.25,
      rssBytes: 3000,
      calls: 3,
      elapsedMs: 30,
    },
    {
      world: `${prefix}/repeat`,
      cluster,
      stratum,
      attempt: 2,
      success: true,
      usd: 0.125,
      rssBytes: 4000,
      calls: 1,
      elapsedMs: 40,
    },
    {
      world: `${prefix}/failed`,
      cluster,
      stratum,
      attempt: 1,
      success: false,
      usd: 0.0625,
      rssBytes: 1500,
      calls: 2,
      elapsedMs: 50,
    },
  ];
}

function buildRows(): CostRow[] {
  return STRATA.flatMap((stratum) =>
    CLUSTERS.flatMap((cluster) => cellRows(stratum, cluster)),
  );
}

// Independent hand-computed totals for one matched cell (5 attempts, 3 worlds):
//   total usd    = 0.0625 + 0.125 + 0.25 + 0.125 + 0.0625 = 0.625
//   successes    = 2 distinct worlds (retry attempt 2, repeat attempts 1-2)
//   peak RSS     = 4000
//   calls        = 1 + 2 + 3 + 1 + 2 = 9
//   elapsedMs    = 10 + 20 + 30 + 40 + 50 = 150
// Four matched cells (2 strata x 2 clusters):
//   total usd = 2.5; distinct successful worlds = 8; per success = 2.5/8 = 0.3125
//   peak RSS = 4000; calls = 36; elapsedMs = 600; eligibleForInference = true
const EXPECTED = {
  totalUsd: 2.5,
  perSuccessUsd: 0.3125,
  peakRssBytes: 4000,
  calls: 36,
  elapsedMs: 600,
  eligibleForInference: true,
} as const;

describe("p99 cost summary positive control", () => {
  test("reconciles disjoint paired pilot rows across matched multi-cluster strata", () => {
    const rows = buildRows();

    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((row) => `${row.world}#${row.attempt}`)).size).toBe(
      rows.length,
    );
    expect(rows.filter((row) => row.success)).toHaveLength(12);
    expect(
      new Set(rows.filter((row) => row.success).map((row) => row.world)).size,
    ).toBe(8);
    expect(new Set(rows.map((row) => row.cluster)).size).toBe(2);

    const summary = summarizeCosts(rows);

    expect(summary.totalUsd).toBe(EXPECTED.totalUsd);
    expect(summary.perSuccessUsd).toBe(EXPECTED.perSuccessUsd);
    expect(summary.peakRssBytes).toBe(EXPECTED.peakRssBytes);
    expect(summary.calls).toBe(EXPECTED.calls);
    expect(summary.elapsedMs).toBe(EXPECTED.elapsedMs);
    expect(summary.eligibleForInference).toBe(
      EXPECTED.eligibleForInference,
    );
    expect(summary).toEqual(EXPECTED);
  });

  test("row order and repeated reads leave the summary and input unchanged", () => {
    const rows = buildRows();
    const before = JSON.stringify(rows);

    const forward = summarizeCosts(rows);
    const reversed = summarizeCosts([...rows].reverse());

    expect(forward).toEqual(EXPECTED);
    expect(reversed).toEqual(EXPECTED);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
