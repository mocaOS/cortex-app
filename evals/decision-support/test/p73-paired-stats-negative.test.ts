/**
 * Independent negative/failure controls for p73-paired-stats.
 *
 * These tests exercise only the frozen consumer contract:
 *   - repeated trials on the same cluster never inflate the independent unit
 *     count and small cluster/sample counts still raise warnings;
 *   - mismatched candidate/comparator taskId sets fail loudly;
 *   - Holm-Bonferroni removes borderline raw significance across a family of
 *     three comparisons;
 *   - a stochastic arm passing 2 of 3 trials scores pass1Rate ~ 0.67 while
 *     passKRate (all k trials pass per task) collapses to 0.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_PAIRED_STATS_SCHEMA,
  compareArmsByCluster,
  computePassK,
  holmBonferroniAdjust,
  type TrialOutcomeRow,
} from "../src/p73-paired-stats.ts";

const BUDGET = 4000;

interface TaskCluster {
  taskId: string;
  clusterId: string;
  family: string;
}

function makeTasks(count: number): TaskCluster[] {
  return Array.from({ length: count }, (_, index) => ({
    taskId: `task-${index + 1}`,
    clusterId: `cluster-${index + 1}`,
    family: `family-${(index % 3) + 1}`,
  }));
}

function makeRows(options: {
  arm: string;
  tasks: readonly TaskCluster[];
  trials: number;
  passesFor: (taskIndex: number, trial: number) => boolean;
}): TrialOutcomeRow[] {
  const rows: TrialOutcomeRow[] = [];
  for (let taskIndex = 0; taskIndex < options.tasks.length; taskIndex += 1) {
    const task = options.tasks[taskIndex]!;
    for (let trial = 1; trial <= options.trials; trial += 1) {
      const passed = options.passesFor(taskIndex, trial);
      rows.push({
        taskId: task.taskId,
        clusterId: task.clusterId,
        family: task.family,
        arm: options.arm,
        budget: BUDGET,
        trial,
        firstActionCorrect: passed,
        score: passed ? 1 : 0,
      });
    }
  }
  return rows;
}

/** Accepts either a synchronous throw or a rejected promise as a loud failure. */
async function expectLoudFailure(fn: () => unknown): Promise<void> {
  let failed = false;
  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      await result;
    }
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
}

describe("p73-paired-stats negative controls", () => {
  test("10 repeated trials on 6 clusters keep independentClusters at 6 and raise warnings", () => {
    const tasks = makeTasks(6);
    const rows = [
      ...makeRows({
        arm: "candidate",
        tasks,
        trials: 10,
        passesFor: () => true,
      }),
      ...makeRows({
        arm: "comparator",
        tasks,
        trials: 10,
        passesFor: () => false,
      }),
    ];

    const comparison = compareArmsByCluster(
      rows,
      "candidate",
      "comparator",
      BUDGET,
      { seed: 73, resamples: 2000 },
    );

    expect(P73_PAIRED_STATS_SCHEMA).toBe("cortex/p73-paired-stats@1");
    expect(comparison.independentClusters).toBe(6);
    expect(comparison.independentClusters).not.toBe(60);
    expect(comparison.pairedTasks).toBe(6);
    expect(comparison.lowClusterWarning).toBe(true);
    expect(comparison.lowSampleWarning).toBe(true);
    expect(comparison.wins).toBe(6);
    expect(comparison.losses).toBe(0);
  });

  test("compareArmsByCluster fails loudly when taskId sets differ", async () => {
    const candidateTasks = makeTasks(6);

    // Comparator is missing the sixth task.
    const missingTaskComparator = candidateTasks.slice(0, 5);
    const missingRows = [
      ...makeRows({
        arm: "candidate",
        tasks: candidateTasks,
        trials: 3,
        passesFor: () => true,
      }),
      ...makeRows({
        arm: "comparator",
        tasks: missingTaskComparator,
        trials: 3,
        passesFor: () => false,
      }),
    ];
    await expectLoudFailure(() =>
      compareArmsByCluster(missingRows, "candidate", "comparator", BUDGET, {
        seed: 73,
        resamples: 2000,
      }),
    );

    // Comparator has the same cardinality but swaps a taskId.
    const swappedTasks: TaskCluster[] = [
      ...candidateTasks.slice(0, 5),
      {
        taskId: "task-unmatched",
        clusterId: "cluster-unmatched",
        family: "family-1",
      },
    ];
    const swappedRows = [
      ...makeRows({
        arm: "candidate",
        tasks: candidateTasks,
        trials: 3,
        passesFor: () => true,
      }),
      ...makeRows({
        arm: "comparator",
        tasks: swappedTasks,
        trials: 3,
        passesFor: () => false,
      }),
    ];
    await expectLoudFailure(() =>
      compareArmsByCluster(swappedRows, "candidate", "comparator", BUDGET, {
        seed: 73,
        resamples: 2000,
      }),
    );
  });

  test("Holm-Bonferroni makes borderline raw p-values non-significant for 3 comparisons", () => {
    const rawItems = [
      { label: "slice-a", p: 0.03 },
      { label: "slice-b", p: 0.04 },
      { label: "slice-c", p: 0.045 },
    ];

    // Each raw p-value is below 0.05 on its own.
    for (const item of rawItems) {
      expect(item.p).toBeLessThan(0.05);
    }

    const adjusted = holmBonferroniAdjust(rawItems, 0.05);
    expect(adjusted).toHaveLength(3);

    for (const item of rawItems) {
      const entry = adjusted.find((candidate) => candidate.label === item.label);
      expect(entry).toBeDefined();
      expect(entry!.rawP).toBeCloseTo(item.p, 10);
      expect(entry!.adjustedP).toBeGreaterThan(0.05);
      expect(entry!.significant).toBe(false);
    }

    const smallest = adjusted.find((entry) => entry.label === "slice-a");
    expect(smallest).toBeDefined();
    expect(smallest!.adjustedP).toBeCloseTo(3 * 0.03, 6);
  });

  test("stochastic arm passing 2 of 3 trials has pass1Rate ~ 0.67 and passKRate(k=3) === 0", () => {
    const tasks = makeTasks(6);
    const rows = makeRows({
      arm: "stochastic",
      tasks,
      trials: 3,
      passesFor: (_taskIndex, trial) => trial <= 2,
    });

    const result = computePassK(rows, "stochastic", BUDGET, 3);

    expect(result.arm).toBe("stochastic");
    expect(result.budget).toBe(BUDGET);
    expect(result.k).toBe(3);
    expect(result.tasks).toBe(6);
    expect(result.clusters).toBe(6);
    expect(result.pass1Rate).toBeCloseTo(2 / 3, 2);
    expect(result.pass1Rate).toBeGreaterThan(0.6);
    expect(result.pass1Rate).toBeLessThan(0.7);
    expect(result.passKRate).toBe(0);
    expect(result.passKWilson.lower).toBe(0);
    expect(result.passKWilson.upper).toBeGreaterThan(0);
  });
});
