/**
 * Paired statistics for correction-aware first-action trials.
 *
 * Connects the existing p56 statistics primitives to the trial-outcome rows
 * produced by the agent-retrieval harness:
 *   - pass@k is computed per task over the first k distinct trials, requiring
 *     all k to pass, with distinct task and cluster counts and a Wilson 95%
 *     interval;
 *   - two-arm comparisons pair strictly on exact task-ID sets, average trials
 *     inside each task, and resample whole clusters stratified by family using
 *     the seeded p56 bootstrap (default seed 42, >= 2000 resamples);
 *   - Holm-Bonferroni step-down adjustment preserves input order and caps
 *     adjusted p-values at 1.
 *
 * Repeated trials never inflate task or cluster counts, and mismatched task
 * sets fail loudly rather than being dropped.
 */

import {
  P56_STATS_ALPHA,
  P56_STATS_MIN_CLASS_N,
  P56_STATS_MIN_RESAMPLES,
  P56_STATS_SEED,
  exactSignTestP,
  pairedClusterBootstrap,
  wilsonCi95,
  type ArmObservation,
} from "./p56-stats.ts";

export const P73_PAIRED_STATS_SCHEMA = "cortex/p73-paired-stats@1" as const;

export interface TrialOutcomeRow {
  taskId: string;
  clusterId: string;
  family: string;
  arm: string;
  budget: number;
  trial: number;
  firstActionCorrect: boolean;
  score?: number;
}

export interface PassKResult {
  arm: string;
  budget: number;
  k: number;
  tasks: number;
  clusters: number;
  pass1Rate: number;
  passKRate: number;
  passKWilson: { lower: number; upper: number };
}

export interface PairedClusterComparison {
  candidateArm: string;
  comparatorArm: string;
  budget: number;
  pairedTasks: number;
  independentClusters: number;
  wins: number;
  losses: number;
  ties: number;
  meanDelta: number;
  ci95: { lower: number; upper: number };
  exactSignP: number;
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
}

export interface HolmAdjustedResult {
  label: string;
  rawP: number;
  adjustedP: number;
  significant: boolean;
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

function round12(value: number): number {
  const rounded = Number(value.toPrecision(12));
  return rounded === 0 ? 0 : rounded;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function requireBudget(value: unknown, label: string): number {
  return requireFiniteNumber(value, label);
}

interface NormalizedTrialOutcomeRow {
  taskId: string;
  clusterId: string;
  family: string;
  arm: string;
  budget: number;
  trial: number;
  firstActionCorrect: boolean;
  score: number | undefined;
}

function normalizeTrialRows(
  rows: readonly TrialOutcomeRow[],
): NormalizedTrialOutcomeRow[] {
  if (!Array.isArray(rows)) {
    throw new Error("rows must be an array of trial outcome rows");
  }
  return rows.map((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`rows[${index}] must be an object record`);
    }
    const row = raw as unknown as Record<string, unknown>;
    const context = `rows[${index}]`;
    const taskId = requireNonEmptyString(row.taskId, `${context} taskId`);
    const clusterId = requireNonEmptyString(
      row.clusterId,
      `${context} clusterId`,
    );
    const family = requireNonEmptyString(row.family, `${context} family`);
    const arm = requireNonEmptyString(row.arm, `${context} arm`);
    const budget = requireFiniteNumber(row.budget, `${context} budget`);
    if (typeof row.trial !== "number" || !Number.isInteger(row.trial)) {
      throw new Error(`${context} trial must be an integer`);
    }
    if (typeof row.firstActionCorrect !== "boolean") {
      throw new Error(`${context} firstActionCorrect must be a boolean`);
    }
    let score: number | undefined;
    if (row.score !== undefined) {
      score = requireFiniteNumber(row.score, `${context} score`);
    }
    return {
      taskId,
      clusterId,
      family,
      arm,
      budget,
      trial: row.trial,
      firstActionCorrect: row.firstActionCorrect,
      score,
    };
  });
}

interface PassKTask {
  taskId: string;
  clusterId: string;
  family: string;
  trials: Map<number, boolean>;
}

/**
 * Compute pass@1 and pass@k for one arm at one budget.
 *
 * Rows are filtered to the requested arm and budget, then grouped by taskId.
 * `tasks` counts distinct task IDs and `clusters` distinct clusterIds, so
 * repeated trials never inflate either denominator. `pass1Rate` is the mean
 * per-task trial pass rate across available trials 1..k. pass@k requires all
 * first k distinct trials (trials 1..k when present, otherwise the earliest k
 * distinct trial numbers) to pass. The Wilson 95% interval covers passKRate.
 */
export function computePassK(
  rows: readonly TrialOutcomeRow[],
  arm: string,
  budget: number,
  k: number,
): PassKResult {
  const armValue = requireNonEmptyString(arm, "arm");
  const budgetValue = requireBudget(budget, "budget");
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("k must be a positive integer");
  }
  const normalized = normalizeTrialRows(rows);
  const byTask = new Map<string, PassKTask>();
  for (const row of normalized) {
    if (row.arm !== armValue || row.budget !== budgetValue) continue;
    const existing = byTask.get(row.taskId);
    if (existing) {
      if (existing.clusterId !== row.clusterId) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} changed clusterId in arm ` +
            `${JSON.stringify(armValue)}: ${JSON.stringify(existing.clusterId)} ` +
            `vs ${JSON.stringify(row.clusterId)}`,
        );
      }
      if (existing.family !== row.family) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} changed family in arm ` +
            `${JSON.stringify(armValue)}: ${JSON.stringify(existing.family)} ` +
            `vs ${JSON.stringify(row.family)}`,
        );
      }
      const prior = existing.trials.get(row.trial);
      if (prior !== undefined && prior !== row.firstActionCorrect) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} has conflicting outcomes for ` +
            `trial ${row.trial} in arm ${JSON.stringify(armValue)}`,
        );
      }
      existing.trials.set(row.trial, row.firstActionCorrect);
    } else {
      byTask.set(row.taskId, {
        taskId: row.taskId,
        clusterId: row.clusterId,
        family: row.family,
        trials: new Map([[row.trial, row.firstActionCorrect]]),
      });
    }
  }

  const tasks = [...byTask.values()].sort((left, right) =>
    compareStrings(left.taskId, right.taskId),
  );
  const clusters = new Set(tasks.map((task) => task.clusterId)).size;
  let pass1RateSum = 0;
  let passKCount = 0;
  for (const task of tasks) {
    const trialNumbers = [...task.trials.keys()].sort((left, right) => left - right);
    let contiguous = true;
    for (let trial = 1; trial <= k; trial += 1) {
      if (!task.trials.has(trial)) {
        contiguous = false;
        break;
      }
    }
    let selected: boolean[];
    if (contiguous) {
      selected = [];
      for (let trial = 1; trial <= k; trial += 1) {
        selected.push(task.trials.get(trial) === true);
      }
    } else {
      selected = trialNumbers
        .slice(0, k)
        .map((trial) => task.trials.get(trial) === true);
    }
    const availablePasses: boolean[] = [];
    for (let trial = 1; trial <= k; trial += 1) {
      if (task.trials.has(trial)) {
        availablePasses.push(task.trials.get(trial) === true);
      }
    }
    const trialPassRate =
      availablePasses.length > 0
        ? availablePasses.filter((passed) => passed).length /
          availablePasses.length
        : selected.length > 0
          ? selected.filter((passed) => passed).length / selected.length
          : 0;
    pass1RateSum += trialPassRate;
    if (selected.length === k && selected.every((passed) => passed)) {
      passKCount += 1;
    }
  }

  if (tasks.length === 0) {
    return {
      arm: armValue,
      budget: budgetValue,
      k,
      tasks: 0,
      clusters: 0,
      pass1Rate: 0,
      passKRate: 0,
      passKWilson: { lower: 0, upper: 1 },
    };
  }
  const [lower, upper] = wilsonCi95(passKCount, tasks.length);
  return {
    arm: armValue,
    budget: budgetValue,
    k,
    tasks: tasks.length,
    clusters,
    pass1Rate: round6(pass1RateSum / tasks.length),
    passKRate: round6(passKCount / tasks.length),
    passKWilson: { lower, upper },
  };
}

interface ArmTaskAccumulator {
  taskId: string;
  clusterId: string;
  family: string;
  trials: Map<number, { value: number; correct: boolean }>;
}

function normalizeArmTasks(
  normalized: readonly NormalizedTrialOutcomeRow[],
  arm: string,
  budget: number,
): Map<string, ArmTaskAccumulator> {
  const byTask = new Map<string, ArmTaskAccumulator>();
  for (const row of normalized) {
    if (row.arm !== arm || row.budget !== budget) continue;
    const value =
      row.score !== undefined ? row.score : row.firstActionCorrect ? 1 : 0;
    const existing = byTask.get(row.taskId);
    if (existing) {
      if (existing.clusterId !== row.clusterId) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} changed clusterId in arm ` +
            `${JSON.stringify(arm)}: ${JSON.stringify(existing.clusterId)} ` +
            `vs ${JSON.stringify(row.clusterId)}`,
        );
      }
      if (existing.family !== row.family) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} changed family in arm ` +
            `${JSON.stringify(arm)}: ${JSON.stringify(existing.family)} ` +
            `vs ${JSON.stringify(row.family)}`,
        );
      }
      const prior = existing.trials.get(row.trial);
      if (
        prior !== undefined &&
        (prior.value !== value || prior.correct !== row.firstActionCorrect)
      ) {
        throw new Error(
          `task ${JSON.stringify(row.taskId)} has conflicting outcomes for ` +
            `trial ${row.trial} in arm ${JSON.stringify(arm)}`,
        );
      }
      existing.trials.set(row.trial, {
        value,
        correct: row.firstActionCorrect,
      });
    } else {
      byTask.set(row.taskId, {
        taskId: row.taskId,
        clusterId: row.clusterId,
        family: row.family,
        trials: new Map([
          [row.trial, { value, correct: row.firstActionCorrect }],
        ]),
      });
    }
  }
  return byTask;
}

function armTaskObservations(
  armTasks: ReadonlyMap<string, ArmTaskAccumulator>,
): ArmObservation[] {
  const taskIds = [...armTasks.keys()].sort(compareStrings);
  return taskIds.map((taskId) => {
    const task = armTasks.get(taskId);
    if (!task) throw new Error(`missing task rows for ${JSON.stringify(taskId)}`);
    let total = 0;
    for (const trial of task.trials.values()) total += trial.value;
    return {
      taskId: task.taskId,
      family: task.family,
      cluster: task.clusterId,
      score: total / task.trials.size,
    };
  });
}

/**
 * Paired cluster comparison of candidate vs comparator at one budget.
 *
 * Exact matching task-ID sets are required; any missing or extra task throws.
 * Trials are averaged per task (using `score` when present, otherwise
 * `firstActionCorrect` as 1/0), then whole clusterIds are resampled within
 * family with the seeded p56 bootstrap (default seed 42 and at least 2000
 * resamples). Wins/losses/ties and the exact two-sided sign test are computed
 * at the cluster unit; <30 paired tasks and <30 independent clusters are
 * flagged.
 */
export function compareArmsByCluster(
  rows: readonly TrialOutcomeRow[],
  candidateArm: string,
  comparatorArm: string,
  budget: number,
  options?: { seed?: number; resamples?: number },
): PairedClusterComparison {
  const candidateValue = requireNonEmptyString(candidateArm, "candidateArm");
  const comparatorValue = requireNonEmptyString(
    comparatorArm,
    "comparatorArm",
  );
  const budgetValue = requireBudget(budget, "budget");
  const rawOptions = options ?? {};
  if (!isPlainRecord(rawOptions)) {
    throw new Error("compareArmsByCluster options must be an object");
  }
  const seed = rawOptions.seed ?? P56_STATS_SEED;
  if (!Number.isInteger(seed)) {
    throw new Error("seed must be an integer");
  }
  const resamplesRaw = rawOptions.resamples ?? P56_STATS_MIN_RESAMPLES;
  if (typeof resamplesRaw !== "number" || !Number.isFinite(resamplesRaw)) {
    throw new Error("resamples must be a finite integer");
  }
  const resamples = Math.max(P56_STATS_MIN_RESAMPLES, resamplesRaw);
  if (!Number.isInteger(resamples)) {
    throw new Error(
      `resamples must be an integer of at least ${P56_STATS_MIN_RESAMPLES}`,
    );
  }

  const normalized = normalizeTrialRows(rows);
  const candidateTasks = normalizeArmTasks(
    normalized,
    candidateValue,
    budgetValue,
  );
  const comparatorTasks = normalizeArmTasks(
    normalized,
    comparatorValue,
    budgetValue,
  );
  const onlyCandidate = [...candidateTasks.keys()]
    .filter((taskId) => !comparatorTasks.has(taskId))
    .sort(compareStrings);
  const onlyComparator = [...comparatorTasks.keys()]
    .filter((taskId) => !candidateTasks.has(taskId))
    .sort(compareStrings);
  if (onlyCandidate.length > 0 || onlyComparator.length > 0) {
    const named = [
      ...onlyCandidate.map((taskId) => `${taskId} (candidate)`),
      ...onlyComparator.map((taskId) => `${taskId} (comparator)`),
    ];
    let summary = named.slice(0, 5).join(", ");
    if (named.length > 5) summary += `, ... (+${named.length - 5} more)`;
    throw new Error(
      `mismatched taskId sets between candidate ${JSON.stringify(candidateValue)} ` +
        `and comparator ${JSON.stringify(comparatorValue)} at budget ${budgetValue}: ${summary}`,
    );
  }

  const candidateObservations = armTaskObservations(candidateTasks);
  const comparatorObservations = armTaskObservations(comparatorTasks);
  // p56 deltas are after - before, so pass comparator first and candidate
  // second to make a positive delta a candidate win.
  const comparison = pairedClusterBootstrap(
    comparatorObservations,
    candidateObservations,
    { seed, resamples },
  );
  const wins = comparison.unitWins;
  const losses = comparison.unitLosses;
  const ties = comparison.unitTies;
  const pairedTasks = comparison.nTasks;
  const independentClusters = comparison.nClusters;
  return {
    candidateArm: candidateValue,
    comparatorArm: comparatorValue,
    budget: budgetValue,
    pairedTasks,
    independentClusters,
    wins,
    losses,
    ties,
    meanDelta: comparison.meanDelta,
    ci95: {
      lower: comparison.ci95Delta[0],
      upper: comparison.ci95Delta[1],
    },
    exactSignP: exactSignTestP(wins, losses),
    lowSampleWarning: pairedTasks < P56_STATS_MIN_CLASS_N,
    lowClusterWarning: independentClusters < P56_STATS_MIN_CLASS_N,
  };
}

/**
 * Holm-Bonferroni step-down adjustment preserving original input order.
 * Adjusted p-values are monotone, capped at 1, and significant when strictly
 * less than alpha (default 0.05).
 */
export function holmBonferroniAdjust(
  items: ReadonlyArray<{ label: string; p: number }>,
  alpha?: number,
): HolmAdjustedResult[] {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array of {label, p} records");
  }
  const alphaValue = alpha ?? P56_STATS_ALPHA;
  if (
    typeof alphaValue !== "number" ||
    !Number.isFinite(alphaValue) ||
    !(alphaValue > 0 && alphaValue < 1)
  ) {
    throw new Error("alpha must be in (0, 1)");
  }
  const seenLabels = new Set<string>();
  const parsed = items.map((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`items[${index}] must be an object record`);
    }
    const label = requireNonEmptyString(raw.label, `items[${index}] label`);
    if (seenLabels.has(label)) {
      throw new Error(`duplicate label ${JSON.stringify(label)}`);
    }
    seenLabels.add(label);
    const rawP = requireFiniteNumber(raw.p, `items[${index}] p`);
    if (rawP < 0 || rawP > 1) {
      throw new Error(
        `items[${index}] p must be a finite number in [0, 1]`,
      );
    }
    return { label, p: rawP, index };
  });

  const ordered = [...parsed].sort((left, right) => {
    if (left.p !== right.p) return left.p - right.p;
    return left.index - right.index;
  });
  const familySize = ordered.length;
  const adjustedByIndex = new Map<number, number>();
  let runningMax = 0;
  ordered.forEach((entry, position) => {
    const rank = position + 1;
    const multiplier = familySize - rank + 1;
    runningMax = Math.max(runningMax, entry.p * multiplier);
    adjustedByIndex.set(entry.index, round12(Math.min(1, runningMax)));
  });

  return parsed.map((entry) => {
    const adjustedP = adjustedByIndex.get(entry.index) ?? 1;
    return {
      label: entry.label,
      rawP: entry.p,
      adjustedP,
      significant: adjustedP < alphaValue,
    };
  });
}
