/**
 * Tests for W55 §8 clustered task-family paired statistics.
 *
 * Hand-scored controls cover missing IDs, duplicated pairs, all ties, small
 * classes/families and seeded reproduction against the existing credibility
 * toolkit and independent Python statistics.
 */

import { describe, expect, test } from "bun:test";

import {
  compareTaskFamilyPairs,
  summarizeClassRates,
  wilsonRate,
  TASK_STATS_LOW_CLUSTER_THRESHOLD,
  TASK_STATS_LOW_SAMPLE_THRESHOLD,
  TASK_STATS_MIN_RESAMPLES,
  TASK_STATS_SEED,
  type ClassOutcomeRecord,
  type TaskFamilyScore,
} from "../src/p55-stats.ts";
import {
  pairedContinuousCompare,
  wilsonCi95,
} from "../../credibility/src/stats.ts";

function observations(
  rows: ReadonlyArray<readonly [taskId: string, family: string, score: number]>,
): TaskFamilyScore[] {
  return rows.map(([taskId, family, score]) => ({ taskId, family, score }));
}

describe("compareTaskFamilyPairs hand-scored controls", () => {
  // family workshop: 3 wins (+1 each); family equipment: 3 ties (0 each).
  const beforeA = observations([
    ["t01", "workshop", 0],
    ["t02", "workshop", 0],
    ["t03", "workshop", 0],
    ["t04", "equipment", 0],
    ["t05", "equipment", 0],
    ["t06", "equipment", 0],
  ]);
  const afterA = observations([
    ["t01", "workshop", 1],
    ["t02", "workshop", 1],
    ["t03", "workshop", 1],
    ["t04", "equipment", 0],
    ["t05", "equipment", 0],
    ["t06", "equipment", 0],
  ]);

  test("pairs exact IDs, counts wins/losses/ties and clusters the interval by family", () => {
    const result = compareTaskFamilyPairs(beforeA, afterA);
    expect(result.n).toBe(6);
    expect(result.nFamilies).toBe(2);
    expect(result.beforeMean).toBe(0);
    expect(result.afterMean).toBe(0.5);
    expect(result.meanDelta).toBe(0.5);
    expect(result.wins).toBe(3);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(3);
    // Exact two-sided sign test: 2 * C(3,0) / 2^3 = 0.25.
    expect(result.signTestP).toBe(0.25);
    // Family-clustered bootstrap (Python cluster_bootstrap_ci parity at
    // seed=42, resamples=2000) sees the between-family split and is wider
    // than the unclustered task bootstrap.
    expect(result.ci95Delta).toEqual([0, 1]);
    expect(result.unclusteredCi95Delta).toEqual([0.166667, 0.833333]);
    const clusteredWidth = result.ci95Delta[1] - result.ci95Delta[0];
    const unclusteredWidth =
      result.unclusteredCi95Delta[1] - result.unclusteredCi95Delta[0];
    expect(clusteredWidth).toBeGreaterThan(unclusteredWidth);
    expect(result.verdict).toBe("inconclusive");
    expect(result.improvementClaim).toBe(false);
    expect(result.integrityRegressions).toBe(0);
    expect(result.integrityRegression).toBe(false);
    expect(result.lowSampleWarning).toBe(true);
    expect(result.lowClusterWarning).toBe(true);
    expect(result.seed).toBe(TASK_STATS_SEED);
    expect(result.seed).toBe(42);
    expect(result.resamples).toBe(TASK_STATS_MIN_RESAMPLES);
    expect(result.resamples).toBe(2000);

    expect(result.perFamily["workshop"]).toEqual({
      family: "workshop",
      n: 3,
      beforeMean: 0,
      afterMean: 1,
      meanDelta: 1,
      wins: 3,
      losses: 0,
      ties: 0,
      lowSampleWarning: true,
    });
    expect(result.perFamily["equipment"]).toEqual({
      family: "equipment",
      n: 3,
      beforeMean: 0,
      afterMean: 0,
      meanDelta: 0,
      wins: 0,
      losses: 0,
      ties: 3,
      lowSampleWarning: true,
    });
  });

  test("is deterministic at the fixed seed and ignores input ordering", () => {
    const first = compareTaskFamilyPairs(beforeA, afterA);
    const second = compareTaskFamilyPairs(beforeA, afterA);
    expect(first).toEqual(second);
    const reversed = compareTaskFamilyPairs(
      [...beforeA].reverse(),
      [...afterA].reverse(),
    );
    expect(reversed).toEqual(first);
  });

  test("hand-scored balanced control stays inconclusive with exact sign p=1", () => {
    const before = observations([
      ["t1", "workshop", 0],
      ["t2", "workshop", 0],
      ["t3", "workshop", 1],
      ["t4", "equipment", 1],
      ["t5", "equipment", 0],
      ["t6", "equipment", 1],
    ]);
    // Deltas: workshop +1,+1,-1; equipment -1,0,0.
    const after = observations([
      ["t1", "workshop", 1],
      ["t2", "workshop", 1],
      ["t3", "workshop", 0],
      ["t4", "equipment", 0],
      ["t5", "equipment", 0],
      ["t6", "equipment", 1],
    ]);
    const result = compareTaskFamilyPairs(before, after);
    expect(result.n).toBe(6);
    expect(result.beforeMean).toBe(0.5);
    expect(result.afterMean).toBe(0.5);
    expect(result.meanDelta).toBe(0);
    expect(result.wins).toBe(2);
    expect(result.losses).toBe(2);
    expect(result.ties).toBe(2);
    expect(result.signTestP).toBe(1);
    expect(result.ci95Delta).toEqual([-0.333333, 0.333333]);
    expect(result.verdict).toBe("inconclusive");
    expect(result.improvementClaim).toBe(false);
    expect(result.perFamily["workshop"]?.meanDelta).toBe(0.333333);
    expect(result.perFamily["workshop"]?.wins).toBe(2);
    expect(result.perFamily["workshop"]?.losses).toBe(1);
    expect(result.perFamily["equipment"]?.meanDelta).toBe(-0.333333);
    expect(result.perFamily["equipment"]?.losses).toBe(1);
    expect(result.perFamily["equipment"]?.ties).toBe(2);
  });

  test("hand-scored all-loss control regresses and never claims improvement", () => {
    const before = observations([
      ["r1", "maintenance", 1],
      ["r2", "maintenance", 1],
      ["r3", "maintenance", 1],
      ["r4", "equipment", 1],
      ["r5", "equipment", 1],
      ["r6", "equipment", 1],
    ]);
    const after = observations([
      ["r1", "maintenance", 0],
      ["r2", "maintenance", 0],
      ["r3", "maintenance", 0],
      ["r4", "equipment", 0],
      ["r5", "equipment", 0],
      ["r6", "equipment", 0],
    ]);
    const result = compareTaskFamilyPairs(before, after);
    expect(result.meanDelta).toBe(-1);
    expect(result.wins).toBe(0);
    expect(result.losses).toBe(6);
    expect(result.ties).toBe(0);
    // Two-sided sign test: 2 * C(6,0) / 2^6 = 0.03125.
    expect(result.signTestP).toBe(0.03125);
    expect(result.ci95Delta).toEqual([-1, -1]);
    expect(result.verdict).toBe("regressed");
    expect(result.improvementClaim).toBe(false);
  });

  test("hand-scored 40-task one-family-per-task control matches existing paired stats", () => {
    const before: TaskFamilyScore[] = [];
    const after: TaskFamilyScore[] = [];
    const beforeMap = new Map<string, number>();
    const afterMap = new Map<string, number>();
    for (let i = 1; i <= 40; i += 1) {
      const taskId = `task-${String(i).padStart(2, "0")}`;
      const afterScore = i <= 20 ? 1 : 0;
      before.push({ taskId, family: taskId, score: 0 });
      after.push({ taskId, family: taskId, score: afterScore });
      beforeMap.set(taskId, 0);
      afterMap.set(taskId, afterScore);
    }
    const result = compareTaskFamilyPairs(before, after);
    expect(result.n).toBe(40);
    expect(result.nFamilies).toBe(40);
    expect(result.meanDelta).toBe(0.5);
    expect(result.wins).toBe(20);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(20);
    // 2 * C(20,0) / 2^20 = 1.9073486328125e-6 -> rounded 6 decimals.
    expect(result.signTestP).toBe(0.000002);
    expect(result.ci95Delta).toEqual([0.35, 0.65]);
    expect(result.lowSampleWarning).toBe(false);
    expect(result.lowClusterWarning).toBe(false);
    expect(result.verdict).toBe("improved");
    expect(result.improvementClaim).toBe(true);

    // One task per family makes the family-cluster bootstrap identical to
    // the existing unclustered paired bootstrap.
    const existing = pairedContinuousCompare(beforeMap, afterMap, {
      seed: 42,
      resamples: 2000,
    });
    expect(result.ci95Delta).toEqual(existing.ci95Delta);
    expect(result.unclusteredCi95Delta).toEqual(existing.ci95Delta);
    expect(result.verdict).toBe(existing.verdict);
    expect(result.wins).toBe(existing.wins);
    expect(result.losses).toBe(existing.losses);
    expect(result.ties).toBe(existing.ties);
    expect(result.signTestP).toBe(existing.signTestP);
    expect(result.beforeMean).toBe(existing.beforeMean);
    expect(result.afterMean).toBe(existing.afterMean);
    expect(result.meanDelta).toBe(existing.meanDelta);

    const withRegression = compareTaskFamilyPairs(before, after, {
      integrityRegressions: 1,
    });
    expect(withRegression.verdict).toBe("improved");
    expect(withRegression.integrityRegression).toBe(true);
    expect(withRegression.integrityRegressions).toBe(1);
    expect(withRegression.improvementClaim).toBe(false);
  });

  test("flags small families and small cluster counts separately from sample size", () => {
    const before: TaskFamilyScore[] = [];
    const after: TaskFamilyScore[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const family = i <= 15 ? "family-a" : "family-b";
      before.push({ taskId: `small-${i}`, family, score: 0 });
      after.push({ taskId: `small-${i}`, family, score: i % 2 === 0 ? 1 : 0 });
    }
    const result = compareTaskFamilyPairs(before, after);
    expect(result.n).toBe(30);
    expect(result.nFamilies).toBe(2);
    expect(result.lowSampleWarning).toBe(false);
    expect(result.lowClusterWarning).toBe(true);
    expect(result.perFamily["family-a"]?.n).toBe(15);
    expect(result.perFamily["family-a"]?.lowSampleWarning).toBe(true);
    expect(TASK_STATS_LOW_SAMPLE_THRESHOLD).toBe(30);
    expect(TASK_STATS_LOW_CLUSTER_THRESHOLD).toBe(30);
  });
});

describe("compareTaskFamilyPairs refusal and edge controls", () => {
  test("missing IDs fail loudly on both sides and cap the named offenders at five", () => {
    const before = observations([
      ["task-a", "f1", 1],
      ["task-b", "f1", 1],
    ]);
    const after = observations([
      ["task-a", "f1", 1],
      ["task-c", "f1", 0],
    ]);
    expect(() => compareTaskFamilyPairs(before, after)).toThrow(
      /mismatched task ids between before and after: task-b \(before\), task-c \(after\)/,
    );

    const manyBefore = observations([
      ["b1", "f1", 1],
      ["b2", "f1", 1],
      ["b3", "f1", 1],
      ["b4", "f1", 1],
    ]);
    const manyAfter = observations([
      ["a1", "f1", 1],
      ["a2", "f1", 1],
      ["a3", "f1", 1],
      ["a4", "f1", 1],
    ]);
    let caught: unknown;
    try {
      compareTaskFamilyPairs(manyBefore, manyAfter);
    } catch (error) {
      caught = error;
    }
    const message = (caught as Error).message;
    expect(message).toContain("mismatched task ids");
    expect(message.match(/\((?:before|after)\)/gu)?.length).toBe(5);
    expect(message).toContain("b1 (before)");
    expect(message).toContain("a1 (after)");
    expect(message).toContain("(+3 more)");
  });

  test("duplicated pairs fail loudly instead of double counting", () => {
    const duplicateBefore = observations([
      ["task-1", "f1", 1],
      ["task-1", "f1", 1],
    ]);
    const after = observations([["task-1", "f1", 1]]);
    expect(() => compareTaskFamilyPairs(duplicateBefore, after)).toThrow(
      /before contains duplicate taskId "task-1"/,
    );

    const before = observations([["task-1", "f1", 1]]);
    const duplicateAfter = observations([
      ["task-1", "f1", 1],
      ["task-1", "f1", 0],
    ]);
    expect(() => compareTaskFamilyPairs(before, duplicateAfter)).toThrow(
      /after contains duplicate taskId "task-1"/,
    );
  });

  test("rejects malformed records and inconsistent family assignments", () => {
    const validBefore = observations([["task-1", "f1", 1]]);
    expect(() =>
      compareTaskFamilyPairs(
        [{ family: "f1", score: 1 } as unknown as TaskFamilyScore],
        validBefore,
      ),
    ).toThrow(/non-empty taskId/);
    expect(() =>
      compareTaskFamilyPairs(
        [{ taskId: "task-1", family: "  ", score: 1 }],
        validBefore,
      ),
    ).toThrow(/non-empty family/);
    expect(() =>
      compareTaskFamilyPairs(
        [{ taskId: "task-1", family: "f1", score: Number.NaN }],
        validBefore,
      ),
    ).toThrow(/finite number/);
    expect(() =>
      compareTaskFamilyPairs(
        [{ taskId: "task-1", id: "other", family: "f1", score: 1 }],
        validBefore,
      ),
    ).toThrow(/conflicting taskId/);
    expect(() =>
      compareTaskFamilyPairs(validBefore, [
        { taskId: "task-1", family: "f2", score: 1 },
      ]),
    ).toThrow(/changed family/);

    // `id` is accepted as an alias for `taskId`.
    const byAlias = compareTaskFamilyPairs(
      [{ id: "task-1", family: "f1", score: 0 }],
      [{ taskId: "task-1", family: "f1", score: 1 }],
    );
    expect(byAlias.n).toBe(1);
    expect(byAlias.meanDelta).toBe(1);
    expect(byAlias.verdict).toBe("improved");
  });

  test("all ties collapse to a zero-width inconclusive interval", () => {
    const before = observations([
      ["tie-1", "workshop", 0.3],
      ["tie-2", "workshop", 0.3],
      ["tie-3", "equipment", 0.7],
      ["tie-4", "equipment", 0.7],
    ]);
    const after = observations([
      ["tie-1", "workshop", 0.3],
      ["tie-2", "workshop", 0.3],
      ["tie-3", "equipment", 0.7],
      ["tie-4", "equipment", 0.7],
    ]);
    const result = compareTaskFamilyPairs(before, after);
    expect(result.wins).toBe(0);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(4);
    expect(result.meanDelta).toBe(0);
    expect(result.signTestP).toBe(1);
    expect(result.ci95Delta).toEqual([0, 0]);
    expect(result.unclusteredCi95Delta).toEqual([0, 0]);
    expect(result.verdict).toBe("inconclusive");
    expect(result.improvementClaim).toBe(false);
    expect(result.lowSampleWarning).toBe(true);
    expect(result.lowClusterWarning).toBe(true);

    // Deltas within tieEps count as ties for wins/losses/ties.
    const nearTie = compareTaskFamilyPairs(
      [{ taskId: "near", family: "f1", score: 0.5 }],
      [{ taskId: "near", family: "f1", score: 0.5 + 5e-7 }],
    );
    expect(nearTie.wins).toBe(0);
    expect(nearTie.losses).toBe(0);
    expect(nearTie.ties).toBe(1);
    expect(nearTie.verdict).toBe("inconclusive");
  });

  test("handles empty matched sides and validates options", () => {
    const empty = compareTaskFamilyPairs([], []);
    expect(empty.n).toBe(0);
    expect(empty.nFamilies).toBe(0);
    expect(empty.meanDelta).toBe(0);
    expect(empty.signTestP).toBe(1);
    expect(empty.ci95Delta).toEqual([0, 0]);
    expect(empty.verdict).toBe("inconclusive");
    expect(empty.improvementClaim).toBe(false);
    expect(empty.lowSampleWarning).toBe(true);
    expect(empty.lowClusterWarning).toBe(true);

    const before = observations([["t1", "f1", 0]]);
    const after = observations([["t1", "f1", 1]]);
    expect(() => compareTaskFamilyPairs(before, after, { resamples: 1999 })).toThrow(
      /at least 2000/,
    );
    expect(() =>
      compareTaskFamilyPairs(before, after, { resamples: 2000.5 }),
    ).toThrow(/integer/);
    expect(() =>
      compareTaskFamilyPairs(before, after, {
        seed: 1.5,
      }),
    ).toThrow(/seed must be an integer/);
    expect(() =>
      compareTaskFamilyPairs(before, after, { tieEps: -1 }),
    ).toThrow(/tieEps/);
    expect(() =>
      compareTaskFamilyPairs(before, after, { integrityRegressions: -1 }),
    ).toThrow(/integrityRegressions/);
  });
});

describe("wilsonRate and summarizeClassRates", () => {
  test("hand-scored small class flags and Wilson intervals", () => {
    const records: ClassOutcomeRecord[] = [];
    for (let i = 0; i < 3; i += 1) {
      records.push({ class: "abstain", correct: i < 2 });
    }
    for (let i = 0; i < 30; i += 1) {
      records.push({ class: "supported", correct: i < 27 });
    }
    const summary = summarizeClassRates(records);
    expect(summary.n).toBe(33);
    expect(summary.correct).toBe(29);
    expect(summary.rate).toBe(0.878788);
    // Python wilson_ci95(29, 33) = [0.726745, 0.951838].
    expect(summary.ci95).toEqual([0.726745, 0.951838]);
    expect(summary.lowSampleWarning).toBe(false);
    expect(summary.classes).toBe(2);
    expect(Object.keys(summary.perClass)).toEqual(["abstain", "supported"]);
    expect(summary.lowSampleClasses).toEqual(["abstain"]);

    expect(summary.perClass["abstain"]).toEqual({
      class: "abstain",
      n: 3,
      correct: 2,
      rate: 0.666667,
      ci95: [0.20766, 0.938508],
      lowSampleWarning: true,
    });
    expect(summary.perClass["abstain"]?.ci95).toEqual(wilsonCi95(2, 3));
    expect(summary.perClass["supported"]).toEqual({
      class: "supported",
      n: 30,
      correct: 27,
      rate: 0.9,
      ci95: [0.743789, 0.9654],
      lowSampleWarning: false,
    });
    expect(wilsonRate(29, 33)).toEqual({
      n: 33,
      correct: 29,
      rate: 0.878788,
      ci95: [0.726745, 0.951838],
      lowSampleWarning: false,
    });
  });

  test("small-class boundary, empty summary and invalid inputs", () => {
    expect(wilsonRate(1, 29).lowSampleWarning).toBe(true);
    expect(wilsonRate(1, 30).lowSampleWarning).toBe(false);
    const empty = summarizeClassRates([]);
    expect(empty).toEqual({
      n: 0,
      correct: 0,
      rate: 0,
      ci95: [0, 0],
      lowSampleWarning: true,
      classes: 0,
      perClass: {},
      lowSampleClasses: [],
    });
    expect(() => wilsonRate(2, 0)).toThrow(/total >= 1/);
    expect(() => wilsonRate(4, 3)).toThrow(/0 <= correct <= total/);
    expect(() =>
      summarizeClassRates([{ class: "", correct: true }]),
    ).toThrow(/non-empty class/);
    expect(() =>
      summarizeClassRates([
        { class: "supported", correct: "yes" } as unknown as ClassOutcomeRecord,
      ]),
    ).toThrow(/boolean correct/);
  });
});
