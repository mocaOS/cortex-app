/**
 * W55 §8 paired task statistics over clustered task families.
 *
 * Adapts the existing credibility statistics (`evals/credibility/src/stats.ts`)
 * to W55's paired task trials: arms are matched by exact task ID, correlated
 * tasks are resampled by whole `family` clusters, and rates carry Wilson 95%
 * intervals rather than a single headline number.
 *
 * The statistical contract matches the existing toolkit:
 *   - exact ID matching; missing or duplicated task IDs fail loudly;
 *   - wins/losses/ties over task deltas, with an exact two-sided sign test;
 *   - seeded paired cluster bootstrap by family (default seed 42, >= 2000
 *     resamples), using the same mulberry32 stream as the Python toolkit;
 *   - honest verdicts from the 95% interval and an explicit improvement claim
 *     only when the lower bound is positive and there is no integrity
 *     regression;
 *   - per-class rates with exact Wilson 95% intervals and low-sample flags.
 */

import {
  clusterBootstrapCi95,
  lowSampleWarning,
  pairedContinuousCompare,
  wilsonCi95,
} from "../../credibility/src/stats.ts";

export const TASK_STATS_SEED = 42;
export const TASK_STATS_MIN_RESAMPLES = 2000;
export const TASK_STATS_LOW_SAMPLE_THRESHOLD = 30;
export const TASK_STATS_LOW_CLUSTER_THRESHOLD = 30;

export type PairedVerdict = "improved" | "regressed" | "inconclusive";

/**
 * One arm's per-task score. `taskId` is canonical; `id` is accepted as an
 * alias so task fixtures keyed by `id` can be passed directly.
 */
export type TaskFamilyScore =
  | { taskId: string; id?: string; family: string; score: number }
  | { id: string; taskId?: string; family: string; score: number };

export interface FamilyPairedSummary {
  family: string;
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  lowSampleWarning: boolean;
}

export interface ClusteredPairedOptions {
  seed?: number;
  resamples?: number;
  tieEps?: number;
  /**
   * Count of observed integrity regressions (unauthorized disclosures, stale
   * actionable results, unsupported grants, ...). Any value above zero blocks
   * an improvement claim even when the paired interval is positive.
   */
  integrityRegressions?: number;
}

export interface ClusteredPairedResult {
  n: number;
  nFamilies: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  /** Paired cluster bootstrap 95% CI for the mean task delta by family. */
  ci95Delta: [number, number];
  /** Unclustered paired bootstrap 95% CI, exposed for width diagnostics. */
  unclusteredCi95Delta: [number, number];
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
  perFamily: Record<string, FamilyPairedSummary>;
  verdict: PairedVerdict;
  integrityRegressions: number;
  integrityRegression: boolean;
  improvementClaim: boolean;
  seed: number;
  resamples: number;
}

interface TaskPair {
  taskId: string;
  family: string;
  before: number;
  after: number;
  delta: number;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function normalizeTaskRows(
  rows: readonly TaskFamilyScore[],
  side: "before" | "after",
): Map<string, { taskId: string; family: string; score: number }> {
  if (!Array.isArray(rows)) {
    throw new Error(`${side} must be an array of {taskId, family, score} records`);
  }
  const byId = new Map<string, { taskId: string; family: string; score: number }>();
  rows.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${side}[${index}] must be an object record`);
    }
    const row = raw as Record<string, unknown>;
    if (
      row.taskId !== undefined &&
      row.id !== undefined &&
      row.taskId !== row.id
    ) {
      throw new Error(
        `${side}[${index}] has conflicting taskId ${JSON.stringify(row.taskId)} and id ${JSON.stringify(row.id)}`,
      );
    }
    const rawTaskId = row.taskId ?? row.id;
    if (typeof rawTaskId !== "string" || rawTaskId.trim().length === 0) {
      throw new Error(`${side}[${index}] needs a non-empty taskId`);
    }
    const taskId = rawTaskId;
    if (byId.has(taskId)) {
      throw new Error(`${side} contains duplicate taskId ${JSON.stringify(taskId)}`);
    }
    if (typeof row.family !== "string" || row.family.trim().length === 0) {
      throw new Error(
        `${side}[${index}] task ${JSON.stringify(taskId)} needs a non-empty family`,
      );
    }
    if (
      typeof row.score !== "number" ||
      !Number.isFinite(row.score)
    ) {
      throw new Error(
        `${side}[${index}] task ${JSON.stringify(taskId)} score must be a finite number`,
      );
    }
    byId.set(taskId, {
      taskId,
      family: row.family,
      score: row.score,
    });
  });
  return byId;
}

/**
 * Paired comparison of task scores keyed by exact task ID and clustered by
 * task family. Missing or duplicated task IDs throw loudly instead of being
 * silently dropped. The point estimate is the task-weighted mean delta; the
 * 95% interval resamples whole families with replacement so correlated tasks
 * within a family widen the interval honestly.
 */
export function compareTaskFamilyPairs(
  before: readonly TaskFamilyScore[],
  after: readonly TaskFamilyScore[],
  options: ClusteredPairedOptions = {},
): ClusteredPairedResult {
  const seed = options.seed ?? TASK_STATS_SEED;
  if (!Number.isInteger(seed)) {
    throw new Error("seed must be an integer");
  }
  const resamples = options.resamples ?? TASK_STATS_MIN_RESAMPLES;
  if (!Number.isInteger(resamples) || resamples < TASK_STATS_MIN_RESAMPLES) {
    throw new Error(
      `resamples must be an integer of at least ${TASK_STATS_MIN_RESAMPLES}`,
    );
  }
  const tieEps = options.tieEps ?? 1e-6;
  if (
    typeof tieEps !== "number" ||
    !Number.isFinite(tieEps) ||
    tieEps < 0
  ) {
    throw new Error("tieEps must be a finite non-negative number");
  }
  const integrityRegressions = options.integrityRegressions ?? 0;
  if (!Number.isInteger(integrityRegressions) || integrityRegressions < 0) {
    throw new Error("integrityRegressions must be a non-negative integer");
  }

  const beforeMap = normalizeTaskRows(before, "before");
  const afterMap = normalizeTaskRows(after, "after");
  const onlyBefore = [...beforeMap.keys()]
    .filter((taskId) => !afterMap.has(taskId))
    .sort(compareStrings);
  const onlyAfter = [...afterMap.keys()]
    .filter((taskId) => !beforeMap.has(taskId))
    .sort(compareStrings);
  if (onlyBefore.length > 0 || onlyAfter.length > 0) {
    const named = [
      ...onlyBefore.map((taskId) => `${taskId} (before)`),
      ...onlyAfter.map((taskId) => `${taskId} (after)`),
    ];
    let summary = named.slice(0, 5).join(", ");
    if (named.length > 5) summary += `, ... (+${named.length - 5} more)`;
    throw new Error(`mismatched task ids between before and after: ${summary}`);
  }

  const taskIds = [...beforeMap.keys()].sort(compareStrings);
  const tasks: TaskPair[] = taskIds.map((taskId) => {
    const beforeRow = beforeMap.get(taskId);
    const afterRow = afterMap.get(taskId);
    if (!beforeRow || !afterRow) {
      throw new Error(`missing task rows for ${JSON.stringify(taskId)}`);
    }
    if (beforeRow.family !== afterRow.family) {
      throw new Error(
        `task ${JSON.stringify(taskId)} changed family between before ` +
          `(${JSON.stringify(beforeRow.family)}) and after ` +
          `(${JSON.stringify(afterRow.family)})`,
      );
    }
    return {
      taskId,
      family: beforeRow.family,
      before: beforeRow.score,
      after: afterRow.score,
      delta: afterRow.score - beforeRow.score,
    };
  });

  const familyGroups = new Map<string, TaskPair[]>();
  for (const task of tasks) {
    const group = familyGroups.get(task.family);
    if (group) group.push(task);
    else familyGroups.set(task.family, [task]);
  }
  const familyNames = [...familyGroups.keys()].sort(compareStrings);
  const perFamily: Record<string, FamilyPairedSummary> = {};
  for (const family of familyNames) {
    const group = familyGroups.get(family) ?? [];
    let beforeTotal = 0;
    let afterTotal = 0;
    let deltaTotal = 0;
    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const task of group) {
      beforeTotal += task.before;
      afterTotal += task.after;
      deltaTotal += task.delta;
      if (task.delta > tieEps) wins += 1;
      else if (task.delta < -tieEps) losses += 1;
      else ties += 1;
    }
    const n = group.length;
    perFamily[family] = {
      family,
      n,
      beforeMean: round6(beforeTotal / n),
      afterMean: round6(afterTotal / n),
      meanDelta: round6(deltaTotal / n),
      wins,
      losses,
      ties,
      lowSampleWarning: lowSampleWarning(n),
    };
  }

  const beforeScores = new Map<string, number>();
  const afterScores = new Map<string, number>();
  for (const task of tasks) {
    beforeScores.set(task.taskId, task.before);
    afterScores.set(task.taskId, task.after);
  }
  const paired = pairedContinuousCompare(beforeScores, afterScores, {
    seed,
    resamples,
    tieEps,
  });

  let nFamilies = familyNames.length;
  let clusterCi: [number, number] = [0, 0];
  if (tasks.length > 0) {
    const clustered = clusterBootstrapCi95(
      tasks.map((task) => ({ cluster: task.family, value: task.delta })),
      { seed, resamples },
    );
    nFamilies = clustered.nClusters;
    clusterCi = clustered.ci95;
  }
  const lowClusterWarning =
    nFamilies < TASK_STATS_LOW_CLUSTER_THRESHOLD;

  let verdict: PairedVerdict = "inconclusive";
  if (clusterCi[0] > 0) verdict = "improved";
  else if (clusterCi[1] < 0) verdict = "regressed";

  return {
    n: paired.n,
    nFamilies,
    beforeMean: paired.beforeMean,
    afterMean: paired.afterMean,
    meanDelta: paired.meanDelta,
    wins: paired.wins,
    losses: paired.losses,
    ties: paired.ties,
    signTestP: paired.signTestP,
    ci95Delta: clusterCi,
    unclusteredCi95Delta: paired.ci95Delta,
    lowSampleWarning: paired.lowSampleWarning,
    lowClusterWarning,
    perFamily,
    verdict,
    integrityRegressions,
    integrityRegression: integrityRegressions > 0,
    improvementClaim: verdict === "improved" && integrityRegressions === 0,
    seed,
    resamples,
  };
}

export interface WilsonRateResult {
  n: number;
  correct: number;
  rate: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

/** Correctness rate with an exact Wilson 95% interval and low-sample flag. */
export function wilsonRate(correct: number, total: number): WilsonRateResult {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error("wilsonRate requires total >= 1");
  }
  if (!Number.isInteger(correct) || correct < 0 || correct > total) {
    throw new Error(
      `wilsonRate requires 0 <= correct <= total, got correct=${correct}, total=${total}`,
    );
  }
  return {
    n: total,
    correct,
    rate: round6(correct / total),
    ci95: wilsonCi95(correct, total),
    lowSampleWarning: lowSampleWarning(total),
  };
}

export interface ClassOutcomeRecord {
  id?: string;
  class: string;
  correct: boolean;
}

export interface ClassRateResult extends WilsonRateResult {
  class: string;
}

export interface ClassRatesSummary extends WilsonRateResult {
  classes: number;
  perClass: Record<string, ClassRateResult>;
  lowSampleClasses: string[];
}

/**
 * Overall and per-class correctness rates with Wilson 95% intervals. Any
 * reported class with fewer than 30 observations is flagged in
 * `lowSampleClasses` (and via its own `lowSampleWarning`) instead of being
 * hidden in a blended headline.
 */
export function summarizeClassRates(
  records: readonly ClassOutcomeRecord[],
): ClassRatesSummary {
  if (!Array.isArray(records)) {
    throw new Error("class outcome records must be an array");
  }
  const counts = new Map<string, { n: number; correct: number }>();
  let total = 0;
  let totalCorrect = 0;
  records.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`class outcome record ${index} must be an object`);
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.class !== "string" || row.class.trim().length === 0) {
      throw new Error(`class outcome record ${index} needs a non-empty class`);
    }
    if (typeof row.correct !== "boolean") {
      throw new Error(
        `class outcome record ${index} (${JSON.stringify(row.class)}) needs boolean correct`,
      );
    }
    const entry = counts.get(row.class);
    if (entry) {
      entry.n += 1;
      if (row.correct) entry.correct += 1;
    } else {
      counts.set(row.class, { n: 1, correct: row.correct ? 1 : 0 });
    }
    total += 1;
    if (row.correct) totalCorrect += 1;
  });

  const classNames = [...counts.keys()].sort(compareStrings);
  const perClass: Record<string, ClassRateResult> = {};
  const lowSampleClasses: string[] = [];
  for (const className of classNames) {
    const entry = counts.get(className);
    if (!entry) continue;
    const rate = wilsonRate(entry.correct, entry.n);
    perClass[className] = { class: className, ...rate };
    if (rate.lowSampleWarning) lowSampleClasses.push(className);
  }

  if (total === 0) {
    return {
      n: 0,
      correct: 0,
      rate: 0,
      ci95: [0, 0],
      lowSampleWarning: true,
      classes: 0,
      perClass,
      lowSampleClasses,
    };
  }
  const overall = wilsonRate(totalCorrect, total);
  return {
    ...overall,
    classes: classNames.length,
    perClass,
    lowSampleClasses,
  };
}
