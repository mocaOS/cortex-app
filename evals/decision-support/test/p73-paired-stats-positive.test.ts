/**
 * Independent positive controls for p73-paired-stats.
 *
 * Fixed hand-computed samples recover exact known effects:
 *   - pass^1 and all-k pass^3 rates over 36 tasks x 3 trials without letting
 *     repeated trials inflate the independent task or cluster count;
 *   - exact paired wins/losses/ties, mean delta, positive lower 95% bound and
 *     exact two-sided sign-test p-value, reproducible at seed 42;
 *   - textbook Holm-Bonferroni step-down adjusted p-values and significance.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_PAIRED_STATS_SCHEMA,
  compareArmsByCluster,
  computePassK,
  holmBonferroniAdjust,
  type HolmAdjustedResult,
  type PairedClusterComparison,
  type PassKResult,
  type TrialOutcomeRow,
} from "../src/p73-paired-stats.ts";

const BUDGET = 4000;

describe("p73-paired-stats positive controls", () => {
  test("computePassK recovers exact pass1Rate and passKRate on 36 tasks x 3 trials", () => {
    // 18 tasks pass all 3 trials, 9 tasks pass 2 of 3 (rotating failed trial),
    // and 9 tasks pass 0 of 3. Total pass events = 54 + 18 = 72 of 108 trials,
    // so pass^1 = 2/3; only 18 of 36 tasks pass all 3 trials, so pass^3 = 1/2.
    const rows: TrialOutcomeRow[] = [];
    for (let index = 0; index < 36; index += 1) {
      const taskId = `task-${String(index + 1).padStart(2, "0")}`;
      const clusterId = `cluster-${String(index + 1).padStart(2, "0")}`;
      const family = `family-${(index % 3) + 1}`;
      const failedTrial =
        index >= 18 && index < 27 ? ((index - 18) % 3) + 1 : 0;
      for (let trial = 1; trial <= 3; trial += 1) {
        const passed =
          index < 18 ? true : index < 27 ? trial !== failedTrial : false;
        rows.push({
          taskId,
          clusterId,
          family,
          arm: "candidate",
          budget: BUDGET,
          trial,
          firstActionCorrect: passed,
          score: passed ? 1 : 0,
        });
      }
    }

    const result: PassKResult = computePassK(rows, "candidate", BUDGET, 3);

    expect(P73_PAIRED_STATS_SCHEMA).toBe("cortex/p73-paired-stats@1");
    expect(result.arm).toBe("candidate");
    expect(result.budget).toBe(BUDGET);
    expect(result.k).toBe(3);
    expect(result.tasks).toBe(36);
    expect(result.clusters).toBe(36);
    expect(result.pass1Rate).toBeCloseTo(2 / 3, 6);
    expect(result.passKRate).toBeCloseTo(1 / 2, 9);
    // Wilson 95% interval on 18/36 independent tasks (not on 108 trials).
    expect(result.passKWilson.lower).toBeCloseTo(0.34474325409626827, 4);
    expect(result.passKWilson.upper).toBeCloseTo(0.6552567459037317, 4);
    expect(result.passKWilson.lower).toBeGreaterThan(0);
    expect(result.passKWilson.lower).toBeLessThan(result.passKRate);
    expect(result.passKWilson.upper).toBeGreaterThan(result.passKRate);
    expect(result.passKWilson.upper).toBeLessThanOrEqual(1);
  });

  test("compareArmsByCluster recovers exact wins/losses/ties, sign p-value and deterministic seed-42 CI", () => {
    // 12 tasks, one cluster each, 3 identical trials per arm:
    // 10 wins, 1 loss, 1 tie. Each family has 3 clusters, so stratified
    // cluster bootstrap resamples stay centered on the positive effect.
    const outcomes: ReadonlyArray<{
      family: string;
      candidate: boolean;
      comparator: boolean;
    }> = [
      { family: "family-a", candidate: true, comparator: false }, // win
      { family: "family-a", candidate: true, comparator: false }, // win
      { family: "family-a", candidate: true, comparator: true }, // tie
      { family: "family-b", candidate: true, comparator: false }, // win
      { family: "family-b", candidate: true, comparator: false }, // win
      { family: "family-b", candidate: false, comparator: true }, // loss
      { family: "family-c", candidate: true, comparator: false }, // win
      { family: "family-c", candidate: true, comparator: false }, // win
      { family: "family-c", candidate: true, comparator: false }, // win
      { family: "family-d", candidate: true, comparator: false }, // win
      { family: "family-d", candidate: true, comparator: false }, // win
      { family: "family-d", candidate: true, comparator: false }, // win
    ];

    const rows: TrialOutcomeRow[] = [];
    outcomes.forEach((outcome, index) => {
      const taskId = `pair-task-${index + 1}`;
      const clusterId = `pair-cluster-${index + 1}`;
      for (const arm of ["candidate", "comparator"] as const) {
        const passed =
          arm === "candidate" ? outcome.candidate : outcome.comparator;
        for (let trial = 1; trial <= 3; trial += 1) {
          rows.push({
            taskId,
            clusterId,
            family: outcome.family,
            arm,
            budget: BUDGET,
            trial,
            firstActionCorrect: passed,
            score: passed ? 1 : 0,
          });
        }
      }
    });

    const first: PairedClusterComparison = compareArmsByCluster(
      rows,
      "candidate",
      "comparator",
      BUDGET,
      { seed: 42, resamples: 2000 },
    );

    expect(first.candidateArm).toBe("candidate");
    expect(first.comparatorArm).toBe("comparator");
    expect(first.budget).toBe(BUDGET);
    expect(first.pairedTasks).toBe(12);
    expect(first.independentClusters).toBe(12);
    expect(first.wins).toBe(10);
    expect(first.losses).toBe(1);
    expect(first.ties).toBe(1);
    expect(first.meanDelta).toBeCloseTo(0.75, 10);
    // Exact two-sided sign test over 10 wins vs 1 loss:
    // 2 * (C(11,0) + C(11,1)) / 2^11 = 24 / 2048 = 0.01171875.
    expect(first.exactSignP).toBeCloseTo(0.01171875, 12);
    expect(first.ci95.lower).toBeGreaterThan(0);
    expect(first.ci95.upper).toBeGreaterThanOrEqual(first.ci95.lower);
    expect(first.ci95.upper).toBeLessThanOrEqual(1);
    expect(first.lowSampleWarning).toBe(true);
    expect(first.lowClusterWarning).toBe(true);

    const second: PairedClusterComparison = compareArmsByCluster(
      rows,
      "candidate",
      "comparator",
      BUDGET,
      { seed: 42, resamples: 2000 },
    );
    expect(second).toEqual(first);
  });

  test("holmBonferroniAdjust matches textbook step-down p-values at alpha 0.05", () => {
    const adjusted: HolmAdjustedResult[] = holmBonferroniAdjust(
      [
        { label: "a", p: 0.004 },
        { label: "b", p: 0.03 },
        { label: "c", p: 0.06 },
      ],
      0.05,
    );

    expect(adjusted).toHaveLength(3);
    expect(adjusted.map((entry) => entry.label)).toEqual(["a", "b", "c"]);

    const byLabel = new Map(adjusted.map((entry) => [entry.label, entry]));
    // Raw p-values are preserved for each hypothesis.
    expect(byLabel.get("a")!.rawP).toBeCloseTo(0.004, 12);
    expect(byLabel.get("b")!.rawP).toBeCloseTo(0.03, 12);
    expect(byLabel.get("c")!.rawP).toBeCloseTo(0.06, 12);

    // Textbook Holm step-down:
    // 0.004 * 3 = 0.012; 0.03 * 2 = 0.06; 0.06 * 1 = 0.06.
    expect(byLabel.get("a")!.adjustedP).toBeCloseTo(0.012, 12);
    expect(byLabel.get("b")!.adjustedP).toBeCloseTo(0.06, 12);
    expect(byLabel.get("c")!.adjustedP).toBeCloseTo(0.06, 12);

    expect(byLabel.get("a")!.significant).toBe(true);
    expect(byLabel.get("b")!.significant).toBe(false);
    expect(byLabel.get("c")!.significant).toBe(false);
    expect(
      adjusted
        .filter((entry) => entry.significant)
        .map((entry) => entry.label),
    ).toEqual(["a"]);
  });
});
