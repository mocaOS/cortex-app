/**
 * Hand-computed checks for p73 paired trial statistics:
 * pass@k grouping and non-inflation, exact paired task/cluster comparison with
 * a seeded stratified bootstrap, and Holm-Bonferroni step-down adjustment.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_PAIRED_STATS_SCHEMA,
  compareArmsByCluster,
  computePassK,
  holmBonferroniAdjust,
  type TrialOutcomeRow,
} from "../src/p73-paired-stats.ts";
import { exactSignTestP, wilsonCi95 } from "../src/p56-stats.ts";

function outcome(
  taskId: string,
  clusterId: string,
  family: string,
  arm: string,
  budget: number,
  trial: number,
  firstActionCorrect: boolean,
  score?: number,
): TrialOutcomeRow {
  return {
    taskId,
    clusterId,
    family,
    arm,
    budget,
    trial,
    firstActionCorrect,
    ...(score !== undefined ? { score } : {}),
  };
}

describe("computePassK", () => {
  const rows: TrialOutcomeRow[] = [
    // t1 passes all three trials.
    outcome("t1", "c1", "f1", "candidate", 1024, 1, true),
    outcome("t1", "c1", "f1", "candidate", 1024, 2, true),
    outcome("t1", "c1", "f1", "candidate", 1024, 3, true),
    // t2 passes trials 1 and 3, fails trial 2.
    outcome("t2", "c1", "f1", "candidate", 1024, 1, true),
    outcome("t2", "c1", "f1", "candidate", 1024, 2, false),
    outcome("t2", "c1", "f1", "candidate", 1024, 3, true),
    // t3 fails trial 1, passes trials 2 and 3.
    outcome("t3", "c2", "f2", "candidate", 1024, 1, false),
    outcome("t3", "c2", "f2", "candidate", 1024, 2, true),
    outcome("t3", "c2", "f2", "candidate", 1024, 3, true),
    // Distractor rows for another arm and budget.
    outcome("t1", "c1", "f1", "comparator", 1024, 1, false),
    outcome("t2", "c1", "f1", "comparator", 1024, 1, false),
    outcome("t3", "c2", "f2", "comparator", 1024, 1, true),
    outcome("t1", "c1", "f1", "candidate", 4096, 1, false),
  ];

  test("groups by taskId and clusterId with exact Wilson interval on passKRate", () => {
    expect(P73_PAIRED_STATS_SCHEMA).toBe("cortex/p73-paired-stats@1");
    const result = computePassK(rows, "candidate", 1024, 3);
    expect(result.arm).toBe("candidate");
    expect(result.budget).toBe(1024);
    expect(result.k).toBe(3);
    expect(result.tasks).toBe(3);
    expect(result.clusters).toBe(2);
    // pass@1: mean per-task trial pass rate across trials 1..3:
    // t1 = 3/3, t2 = 2/3, t3 = 2/3 -> 7/9.
    expect(result.pass1Rate).toBe(0.777778);
    // pass^3: only t1 passes all three trials -> 1/3.
    expect(result.passKRate).toBe(0.333333);
    const [lower, upper] = wilsonCi95(1, 3);
    expect(result.passKWilson).toEqual({ lower, upper });

    const k1 = computePassK(rows, "candidate", 1024, 1);
    expect(k1.pass1Rate).toBe(0.666667);
    expect(k1.passKRate).toBe(0.666667);
    const [lower1, upper1] = wilsonCi95(2, 3);
    expect(k1.passKWilson).toEqual({ lower: lower1, upper: upper1 });
  });

  test("uses first k distinct trials, ignores later trials and fails when fewer than k exist", () => {
    const distinctRows: TrialOutcomeRow[] = [
      // Non-contiguous trials: first two distinct are trials 2 and 4.
      outcome("x", "cx", "f", "arm", 100, 2, false),
      outcome("x", "cx", "f", "arm", 100, 4, true),
      outcome("x", "cx", "f", "arm", 100, 5, true),
      outcome("y", "cy", "f", "arm", 100, 2, true),
      outcome("y", "cy", "f", "arm", 100, 4, true),
      outcome("y", "cy", "f", "arm", 100, 5, false),
      // Fewer than k trials: counts as a passK failure but pass1 success.
      outcome("z", "cz", "f", "arm", 100, 1, true),
    ];
    const result = computePassK(distinctRows, "arm", 100, 2);
    expect(result.tasks).toBe(3);
    expect(result.clusters).toBe(3);
    expect(result.pass1Rate).toBe(0.666667);
    expect(result.passKRate).toBe(0.333333);

    const laterTrials: TrialOutcomeRow[] = [
      outcome("ok", "c1", "f", "arm", 100, 1, true),
      outcome("ok", "c1", "f", "arm", 100, 2, true),
      outcome("ok", "c1", "f", "arm", 100, 3, false),
    ];
    const k2 = computePassK(laterTrials, "arm", 100, 2);
    expect(k2.passKRate).toBe(1);
    expect(k2.passKWilson).toEqual({
      lower: wilsonCi95(1, 1)[0],
      upper: wilsonCi95(1, 1)[1],
    });
  });

  test("repeated trial rows never inflate task or cluster counts", () => {
    const repeated: TrialOutcomeRow[] = [
      outcome("t1", "c1", "f", "arm", 100, 1, true),
      outcome("t1", "c1", "f", "arm", 100, 1, true),
      outcome("t1", "c1", "f", "arm", 100, 2, true),
      outcome("t1", "c1", "f", "arm", 100, 3, true),
      outcome("t1", "c1", "f", "arm", 100, 4, true),
      outcome("t2", "c1", "f", "arm", 100, 1, false),
      outcome("t2", "c1", "f", "arm", 100, 2, false),
      outcome("t3", "c2", "f", "arm", 100, 1, true),
    ];
    const result = computePassK(repeated, "arm", 100, 3);
    expect(result.tasks).toBe(3);
    expect(result.clusters).toBe(2);
    expect(result.pass1Rate).toBe(0.666667);
    expect(result.passKRate).toBe(0.333333);
  });

  test("returns zero counts and conservative interval for an empty selection and rejects bad input", () => {
    const empty = computePassK(rows, "missing", 1024, 3);
    expect(empty).toEqual({
      arm: "missing",
      budget: 1024,
      k: 3,
      tasks: 0,
      clusters: 0,
      pass1Rate: 0,
      passKRate: 0,
      passKWilson: { lower: 0, upper: 1 },
    });
    expect(() => computePassK(rows, "candidate", 1024, 0)).toThrow(/positive integer/);
    expect(() => computePassK(rows, "", 1024, 1)).toThrow(/arm/);
    expect(() =>
      computePassK(
        [
          outcome("t", "c", "f", "arm", 100, 1, true),
          outcome("t", "c", "f", "arm", 100, 2, false),
        ],
        "arm",
        100,
        1,
      ),
    ).not.toThrow();
    expect(() =>
      computePassK(
        [
          outcome("t", "c", "f", "arm", 100, 1, true),
          outcome("t", "c", "f", "arm", 100, 1, false),
        ],
        "arm",
        100,
        1,
      ),
    ).toThrow(/conflicting outcomes/);
    expect(() =>
      computePassK(
        [
          outcome("t", "c1", "f", "arm", 100, 1, true),
          outcome("t", "c2", "f", "arm", 100, 2, true),
        ],
        "arm",
        100,
        2,
      ),
    ).toThrow(/clusterId/);
  });
});

describe("compareArmsByCluster", () => {
  function pairedBaseRows(trialsPerTask = 1): TrialOutcomeRow[] {
    const rows: TrialOutcomeRow[] = [];
    const specs: Array<{
      taskId: string;
      clusterId: string;
      family: string;
      candidate: boolean;
      comparator: boolean;
    }> = [
      {
        taskId: "t1",
        clusterId: "repo-a",
        family: "workshop",
        candidate: true,
        comparator: true,
      },
      {
        taskId: "t2",
        clusterId: "repo-b",
        family: "workshop",
        candidate: true,
        comparator: false,
      },
      {
        taskId: "t3",
        clusterId: "repo-c",
        family: "equipment",
        candidate: false,
        comparator: false,
      },
      {
        taskId: "t4",
        clusterId: "repo-d",
        family: "equipment",
        candidate: false,
        comparator: false,
      },
    ];
    for (const spec of specs) {
      for (let trial = 1; trial <= trialsPerTask; trial += 1) {
        rows.push(
          outcome(
            spec.taskId,
            spec.clusterId,
            spec.family,
            "candidate",
            1024,
            trial,
            spec.candidate,
          ),
          outcome(
            spec.taskId,
            spec.clusterId,
            spec.family,
            "comparator",
            1024,
            trial,
            spec.comparator,
          ),
        );
      }
    }
    return rows;
  }

  test("recovers known cluster-level wins, ties, interval and sign test", () => {
    const result = compareArmsByCluster(
      pairedBaseRows(2),
      "candidate",
      "comparator",
      1024,
    );
    expect(result.candidateArm).toBe("candidate");
    expect(result.comparatorArm).toBe("comparator");
    expect(result.budget).toBe(1024);
    expect(result.pairedTasks).toBe(4);
    expect(result.independentClusters).toBe(4);
    // Cluster deltas are 0, +1, 0, 0.
    expect(result.wins).toBe(1);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(3);
    expect(result.meanDelta).toBe(0.25);
    expect(result.ci95).toEqual({ lower: 0, upper: 0.5 });
    expect(result.exactSignP).toBe(exactSignTestP(1, 0));
    expect(result.exactSignP).toBe(1);
    expect(result.lowSampleWarning).toBe(true);
    expect(result.lowClusterWarning).toBe(true);
  });

  test("averages trials inside a task and uses score when supplied", () => {
    const rows: TrialOutcomeRow[] = [
      // Candidate t1 mean = (1 + 0) / 2 = 0.5; comparator t1 mean = 0.
      outcome("t1", "c1", "f", "candidate", 1024, 1, true),
      outcome("t1", "c1", "f", "candidate", 1024, 2, false),
      outcome("t1", "c1", "f", "comparator", 1024, 1, false),
      outcome("t1", "c1", "f", "comparator", 1024, 2, false),
      // Candidate t2 mean = 0; comparator t2 mean = 0.5.
      outcome("t2", "c2", "f", "candidate", 1024, 1, false),
      outcome("t2", "c2", "f", "candidate", 1024, 2, false),
      outcome("t2", "c2", "f", "comparator", 1024, 1, true),
      outcome("t2", "c2", "f", "comparator", 1024, 2, false),
    ];
    const result = compareArmsByCluster(rows, "candidate", "comparator", 1024);
    expect(result.pairedTasks).toBe(2);
    expect(result.independentClusters).toBe(2);
    expect(result.wins).toBe(1);
    expect(result.losses).toBe(1);
    expect(result.ties).toBe(0);
    expect(result.meanDelta).toBe(0);
    expect(result.exactSignP).toBe(1);

    const scored: TrialOutcomeRow[] = [
      outcome("s1", "c1", "f", "candidate", 1024, 1, false, 0.8),
      outcome("s1", "c1", "f", "candidate", 1024, 2, false, 0.6),
      outcome("s1", "c1", "f", "comparator", 1024, 1, true, 0.2),
      outcome("s1", "c1", "f", "comparator", 1024, 2, true, 0.2),
    ];
    const scoredResult = compareArmsByCluster(
      scored,
      "candidate",
      "comparator",
      1024,
    );
    expect(scoredResult.pairedTasks).toBe(1);
    expect(scoredResult.independentClusters).toBe(1);
    expect(scoredResult.wins).toBe(1);
    expect(scoredResult.meanDelta).toBe(0.5);
  });

  test("aggregates multiple tasks within one cluster without inflating clusters", () => {
    const rows: TrialOutcomeRow[] = [
      outcome("t1", "c1", "f", "candidate", 1024, 1, true),
      outcome("t1", "c1", "f", "comparator", 1024, 1, false),
      outcome("t2", "c1", "f", "candidate", 1024, 1, false),
      outcome("t2", "c1", "f", "comparator", 1024, 1, false),
      outcome("t3", "c2", "f", "candidate", 1024, 1, false),
      outcome("t3", "c2", "f", "comparator", 1024, 1, false),
    ];
    const result = compareArmsByCluster(rows, "candidate", "comparator", 1024);
    expect(result.pairedTasks).toBe(3);
    expect(result.independentClusters).toBe(2);
    // Cluster c1 delta = (+1 + 0) / 2 = 0.5; cluster c2 delta = 0.
    expect(result.wins).toBe(1);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(1);
    expect(result.meanDelta).toBe(0.25);
    expect(result.exactSignP).toBe(1);
  });

  test("throws loudly on mismatched task sets and cross-arm metadata changes", () => {
    const rows: TrialOutcomeRow[] = [
      outcome("t1", "c1", "f", "candidate", 1024, 1, true),
      outcome("t1", "c1", "f", "comparator", 1024, 1, false),
      outcome("t2", "c2", "f", "candidate", 1024, 1, true),
    ];
    expect(() =>
      compareArmsByCluster(rows, "candidate", "comparator", 1024),
    ).toThrow(/mismatched taskId sets/);

    const familyChanged: TrialOutcomeRow[] = [
      outcome("t1", "c1", "f1", "candidate", 1024, 1, true),
      outcome("t1", "c1", "f2", "comparator", 1024, 1, false),
    ];
    expect(() =>
      compareArmsByCluster(familyChanged, "candidate", "comparator", 1024),
    ).toThrow(/changed family/);

    const clusterChanged: TrialOutcomeRow[] = [
      outcome("t1", "c1", "f", "candidate", 1024, 1, true),
      outcome("t1", "c2", "f", "comparator", 1024, 1, false),
    ];
    expect(() =>
      compareArmsByCluster(clusterChanged, "candidate", "comparator", 1024),
    ).toThrow(/changed cluster/);

    const conflictingFamilyCluster: TrialOutcomeRow[] = [
      outcome("t1", "same", "f1", "candidate", 1024, 1, true),
      outcome("t1", "same", "f1", "comparator", 1024, 1, false),
      outcome("t2", "same", "f2", "candidate", 1024, 1, true),
      outcome("t2", "same", "f2", "comparator", 1024, 1, false),
    ];
    expect(() =>
      compareArmsByCluster(
        conflictingFamilyCluster,
        "candidate",
        "comparator",
        1024,
      ),
    ).toThrow(/conflicting families/);
  });

  test("clamps resamples to at least 2000 and is deterministic for a fixed seed", () => {
    const rows = pairedBaseRows(1);
    const first = compareArmsByCluster(rows, "candidate", "comparator", 1024, {
      seed: 7,
      resamples: 10,
    });
    const second = compareArmsByCluster(rows, "candidate", "comparator", 1024, {
      seed: 7,
      resamples: 10,
    });
    expect(first).toEqual(second);
    expect(first.ci95).toEqual({ lower: 0, upper: 0.5 });
  });

  test("flags low sample at 29 paired tasks and clears it at 30 independent clusters", () => {
    const smallRows: TrialOutcomeRow[] = [];
    for (let index = 0; index < 29; index += 1) {
      smallRows.push(
        outcome(`t${index}`, `c${index}`, "f", "candidate", 1024, 1, true),
        outcome(`t${index}`, `c${index}`, "f", "comparator", 1024, 1, false),
      );
    }
    const small = compareArmsByCluster(
      smallRows,
      "candidate",
      "comparator",
      1024,
    );
    expect(small.pairedTasks).toBe(29);
    expect(small.independentClusters).toBe(29);
    expect(small.lowSampleWarning).toBe(true);
    expect(small.lowClusterWarning).toBe(true);

    const boundaryRows: TrialOutcomeRow[] = [];
    for (let index = 0; index < 30; index += 1) {
      boundaryRows.push(
        outcome(`t${index}`, `c${index}`, "f", "candidate", 1024, 1, true),
        outcome(`t${index}`, `c${index}`, "f", "comparator", 1024, 1, false),
      );
    }
    const boundary = compareArmsByCluster(
      boundaryRows,
      "candidate",
      "comparator",
      1024,
    );
    expect(boundary.pairedTasks).toBe(30);
    expect(boundary.independentClusters).toBe(30);
    expect(boundary.lowSampleWarning).toBe(false);
    expect(boundary.lowClusterWarning).toBe(false);
    expect(boundary.wins).toBe(30);
    expect(boundary.exactSignP).toBe(exactSignTestP(30, 0));
  });
});

describe("holmBonferroniAdjust", () => {
  test("applies exact step-down ordering in original order", () => {
    const result = holmBonferroniAdjust([
      { label: "a", p: 0.01 },
      { label: "b", p: 0.04 },
      { label: "c", p: 0.03 },
      { label: "d", p: 0.005 },
    ]);
    // Sorted p: d=.005 (rank1, x4=.02), a=.01 (rank2, x3=.03),
    // c=.03 (rank3, x2=.06), b=.04 (rank4, x1=.04 -> monotone .06).
    expect(result).toEqual([
      { label: "a", rawP: 0.01, adjustedP: 0.03, significant: true },
      { label: "b", rawP: 0.04, adjustedP: 0.06, significant: false },
      { label: "c", rawP: 0.03, adjustedP: 0.06, significant: false },
      { label: "d", rawP: 0.005, adjustedP: 0.02, significant: true },
    ]);
  });

  test("caps adjusted p-values at 1 and uses strict significance", () => {
    const capped = holmBonferroniAdjust([
      { label: "x", p: 0.9 },
      { label: "y", p: 0.45 },
      { label: "z", p: 0.6 },
    ]);
    expect(capped.map((entry) => entry.adjustedP)).toEqual([1, 1, 1]);
    expect(capped.every((entry) => !entry.significant)).toBe(true);

    const edge = holmBonferroniAdjust([{ label: "edge", p: 0.05 }]);
    expect(edge).toEqual([
      { label: "edge", rawP: 0.05, adjustedP: 0.05, significant: false },
    ]);
    const customAlpha = holmBonferroniAdjust(
      [{ label: "edge", p: 0.05 }],
      0.06,
    );
    expect(customAlpha[0]?.significant).toBe(true);
  });

  test("supports empty input and rejects malformed items", () => {
    expect(holmBonferroniAdjust([])).toEqual([]);
    expect(() => holmBonferroniAdjust([{ label: "a", p: 1.2 }])).toThrow(
      /\[0, 1\]/,
    );
    expect(() => holmBonferroniAdjust([{ label: "a", p: -0.1 }])).toThrow(
      /\[0, 1\]/,
    );
    expect(() => holmBonferroniAdjust([{ label: "a", p: 0.1 }, { label: "a", p: 0.2 }])).toThrow(
      /duplicate label/,
    );
    expect(() => holmBonferroniAdjust([{ label: "a", p: 0.1 }], 0)).toThrow(
      /alpha/,
    );
    expect(() => holmBonferroniAdjust([{ label: "a", p: 0.1 }], 1)).toThrow(
      /alpha/,
    );
  });
});
