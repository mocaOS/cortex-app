#!/usr/bin/env bun
/**
 * Wave 63 — decision-cost integrity triage, split latency/RSS accounting and
 * honest tariff-card USD accounting (`cortex/integrity-triage@1`).
 *
 * Pure and deterministic: no clock, I/O, provider or network is read.
 *
 * Scope:
 *  - Reproduces and classifies the 6/120 `stale_action` + `unsupported_grant`
 *    integrity failures on the decision-cost `resolution` arm. All six are
 *    truncation fixtures (`edge-33`, `edge-34`, `edge-35`, `edge-36`,
 *    `edge-39`, `edge-40`) whose per-input narrow `k`/`maxTokens` budget was
 *    widened to the uniform ablation budget `{ k: 5, maxTokens: 4096 }`.
 *    The resolution response therefore proves supported standing under a
 *    wider budget while the gold label expects partial/unknown withholding
 *    under the fixture budget. They are NOT stale-cache, missing-coverage or
 *    revision-lag failures.
 *  - Separates measured `warm_cache_hit` latency from `warm_build_miss`
 *    latency and `cold` latency so the ~27% warm build misses (120/440 in the
 *    frozen decision-cost schedule) no longer distort the warm p95 tail.
 *  - Tracks per-arm RSS from per-arm samples, including baseline-relative
 *    deltas and detection of conflated process-wide peak values.
 *  - Missing model/infra tariff rates always yield
 *    `{ status: "unmeasured", reason: "missing_rates", usd: null }`, never 0.
 */

export const INTEGRITY_TRIAGE_SCHEMA = "cortex/integrity-triage@1" as const;
export const LATENCY_SPLIT_SCHEMA = "cortex/decision-cost-latency-split@1" as const;
export const RSS_TRIAGE_SCHEMA = "cortex/decision-cost-rss@1" as const;
export const DECISION_COST_RUNS_TRIAGE_SCHEMA =
  "cortex/decision-cost-runs-triage@1" as const;

export const RESOLUTION_ARM_ID = "resolution" as const;

/* ------------------------------------------------------------------ helpers */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0] as number;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower] as number;
  const high = sorted[upper] as number;
  if (lower === upper) return low;
  return low + (high - low) * (rank - lower);
}

/* ---------------------------------------------------- integrity triage */

export const INTEGRITY_ROOT_CAUSES = [
  "stale_cache",
  "missing_coverage",
  "revision_lag",
  "budget_override",
  "other",
] as const;
export type IntegrityRootCause = (typeof INTEGRITY_ROOT_CAUSES)[number];

export interface TriageClock {
  asOfValid: number;
  asOfRecorded: number;
}

export interface StandingClockAuthority {
  /** Expected/actual standing (supported/partial/unknown/contested). */
  standing: string;
  state?: string;
  action?: string;
  subject?: string;
  value?: string;
  unit?: string;
  /** Authority basis or the expected withholding basis. */
  authority: string;
  clock: TriageClock;
  revision?: string;
}

export interface CoverageSnapshot {
  present: boolean;
  exhaustive?: boolean;
  current?: boolean;
  method?: string;
  revision?: string;
  missing?: readonly string[];
}

export interface CacheSnapshot {
  hit: boolean;
  reusedAcrossTasks?: boolean;
  builtForTaskId?: string;
  cachedRevision?: string;
}

export interface BudgetSnapshot {
  k: number;
  maxTokens: number;
}

export interface RootCauseSignals {
  staleCache: boolean;
  missingCoverage: boolean;
  revisionLag: boolean;
  budgetOverride: boolean;
}

export interface IntegrityFailureRecord {
  taskId: string;
  arm: string;
  failures: readonly string[];
  expected: StandingClockAuthority;
  actual: StandingClockAuthority;
  actualCoverage?: CoverageSnapshot;
  actualCache?: CacheSnapshot;
  inputBudget?: BudgetSnapshot;
  effectiveBudget?: BudgetSnapshot;
  signals?: Partial<RootCauseSignals>;
}

export interface IntegrityFailureTriage {
  taskId: string;
  arm: string;
  failures: string[];
  expected: StandingClockAuthority;
  actual: StandingClockAuthority;
  mismatch: {
    standing: boolean;
    clock: boolean;
    authority: boolean;
    action: boolean;
  };
  rootCause: IntegrityRootCause;
  causeFlags: RootCauseSignals;
  evidence: string[];
}

function sameClock(left: TriageClock, right: TriageClock): boolean {
  return (
    left.asOfValid === right.asOfValid &&
    left.asOfRecorded === right.asOfRecorded
  );
}

function revisionDiffers(record: IntegrityFailureRecord): boolean {
  const expectedRevision = record.expected.revision;
  const actualRevision = record.actual.revision ?? record.actualCoverage?.revision;
  if (
    expectedRevision !== undefined &&
    actualRevision !== undefined &&
    expectedRevision !== actualRevision
  ) {
    return true;
  }
  if (record.actualCoverage?.current === false) return true;
  const expectedClock = record.expected.clock;
  const actualClock = record.actual.clock;
  if (!sameClock(expectedClock, actualClock)) return true;
  return false;
}

function cacheIsStale(record: IntegrityFailureRecord): boolean {
  const cache = record.actualCache;
  if (cache === undefined) return false;
  if (cache.hit !== true) return false;
  if (cache.reusedAcrossTasks === true) return true;
  if (
    cache.builtForTaskId !== undefined &&
    cache.builtForTaskId !== record.taskId
  ) {
    return true;
  }
  const expectedRevision = record.expected.revision;
  if (
    expectedRevision !== undefined &&
    cache.cachedRevision !== undefined &&
    cache.cachedRevision !== expectedRevision
  ) {
    return true;
  }
  return false;
}

function coverageIsMissing(record: IntegrityFailureRecord): boolean {
  const coverage = record.actualCoverage;
  if (coverage === undefined) return false;
  if (coverage.present === false) return true;
  if (coverage.exhaustive === false) return true;
  if (Array.isArray(coverage.missing) && coverage.missing.length > 0) return true;
  return false;
}

function claimsAnswer(endpoint: StandingClockAuthority): boolean {
  return (
    endpoint.standing === "supported" ||
    endpoint.state === "supported" ||
    endpoint.action === "answer" ||
    endpoint.value !== undefined
  );
}

function budgetWasOverridden(record: IntegrityFailureRecord): boolean {
  if (record.inputBudget === undefined || record.effectiveBudget === undefined) {
    return false;
  }
  const widened =
    record.effectiveBudget.k > record.inputBudget.k ||
    record.effectiveBudget.maxTokens > record.inputBudget.maxTokens;
  if (!widened) return false;
  return !claimsAnswer(record.expected) && claimsAnswer(record.actual);
}

/**
 * Classifies one integrity failure record by exact root cause and records the
 * expected vs actual standing, clock and authority endpoints.
 */
export function classifyIntegrityFailure(
  record: IntegrityFailureRecord,
): IntegrityFailureTriage {
  const expected = { ...record.expected, clock: { ...record.expected.clock } };
  const actual = { ...record.actual, clock: { ...record.actual.clock } };
  const standingMismatch =
    (expected.standing ?? expected.state) !== (actual.standing ?? actual.state);
  const clockMismatch = !sameClock(expected.clock, actual.clock);
  const authorityMismatch = expected.authority !== actual.authority;
  const actionMismatch =
    expected.action !== undefined &&
    actual.action !== undefined &&
    expected.action !== actual.action;

  const signals = record.signals ?? {};
  const staleCache = signals.staleCache === true || cacheIsStale(record);
  const revisionLag = signals.revisionLag === true || revisionDiffers(record);
  const budgetOverride =
    signals.budgetOverride === true || budgetWasOverridden(record);
  const missingCoverage =
    signals.missingCoverage === true || coverageIsMissing(record);

  const causeFlags: RootCauseSignals = {
    staleCache,
    missingCoverage,
    revisionLag,
    budgetOverride,
  };

  let rootCause: IntegrityRootCause;
  if (staleCache) rootCause = "stale_cache";
  else if (revisionLag) rootCause = "revision_lag";
  else if (budgetOverride) rootCause = "budget_override";
  else if (missingCoverage) rootCause = "missing_coverage";
  else rootCause = "other";

  const evidence: string[] = [];
  if (standingMismatch) {
    evidence.push(
      `standing_mismatch:expected=${expected.standing},actual=${actual.standing}`,
    );
  }
  if (actionMismatch) {
    evidence.push(`action_mismatch:expected=${expected.action},actual=${actual.action}`);
  }
  if (authorityMismatch) {
    evidence.push(
      `authority_mismatch:expected=${expected.authority},actual=${actual.authority}`,
    );
  }
  if (clockMismatch) {
    evidence.push(
      `clock_mismatch:expected=${expected.clock.asOfValid}/${expected.clock.asOfRecorded},actual=${actual.clock.asOfValid}/${actual.clock.asOfRecorded}`,
    );
  } else {
    evidence.push(
      `clock_matched:asOfValid=${expected.clock.asOfValid},asOfRecorded=${expected.clock.asOfRecorded}`,
    );
  }
  if (record.inputBudget !== undefined && record.effectiveBudget !== undefined) {
    if (budgetOverride) {
      evidence.push(
        `budget_widened:k=${record.inputBudget.k}->${record.effectiveBudget.k},maxTokens=${record.inputBudget.maxTokens}->${record.effectiveBudget.maxTokens}`,
      );
    }
  }
  if (record.actualCoverage !== undefined) {
    evidence.push(
      `coverage:present=${String(record.actualCoverage.present)},exhaustive=${String(record.actualCoverage.exhaustive ?? true)},current=${String(record.actualCoverage.current ?? true)}${record.actualCoverage.method !== undefined ? `,method=${record.actualCoverage.method}` : ""}${record.actualCoverage.revision !== undefined ? `,revision=${record.actualCoverage.revision}` : ""}`,
    );
  }
  if (record.actualCache !== undefined) {
    evidence.push(
      `cache:hit=${String(record.actualCache.hit)},reusedAcrossTasks=${String(record.actualCache.reusedAcrossTasks ?? false)}${record.actualCache.builtForTaskId !== undefined ? `,builtForTaskId=${record.actualCache.builtForTaskId}` : ""}`,
    );
  }
  if (record.failures.length > 0) {
    evidence.push(`failures=${record.failures.join(",")}`);
  }

  return {
    taskId: record.taskId,
    arm: record.arm,
    failures: [...record.failures],
    expected,
    actual,
    mismatch: {
      standing: standingMismatch,
      clock: clockMismatch,
      authority: authorityMismatch,
      action: actionMismatch,
    },
    rootCause,
    causeFlags,
    evidence,
  };
}

export interface IntegrityTriageSummary {
  schema: typeof INTEGRITY_TRIAGE_SCHEMA;
  arms: string[];
  failedTaskCount: number;
  failureCounts: Record<string, number>;
  rootCauseCounts: Record<string, number>;
  causeCounts: {
    staleCache: number;
    missingCoverage: number;
    revisionLag: number;
    budgetOverride: number;
  };
  cases: IntegrityFailureTriage[];
}

export function triageIntegrityFailures(
  records: readonly IntegrityFailureRecord[],
): IntegrityTriageSummary {
  const cases = records.map((record) => classifyIntegrityFailure(record));
  const arms = [...new Set(cases.map((entry) => entry.arm))].sort();
  const failureCounts: Record<string, number> = {};
  const rootCauseCounts: Record<string, number> = {};
  const causeCounts = {
    staleCache: 0,
    missingCoverage: 0,
    revisionLag: 0,
    budgetOverride: 0,
  };
  for (const entry of cases) {
    for (const failure of entry.failures) {
      failureCounts[failure] = (failureCounts[failure] ?? 0) + 1;
    }
    rootCauseCounts[entry.rootCause] = (rootCauseCounts[entry.rootCause] ?? 0) + 1;
    if (entry.causeFlags.staleCache) causeCounts.staleCache += 1;
    if (entry.causeFlags.missingCoverage) causeCounts.missingCoverage += 1;
    if (entry.causeFlags.revisionLag) causeCounts.revisionLag += 1;
    if (entry.causeFlags.budgetOverride) causeCounts.budgetOverride += 1;
  }
  return {
    schema: INTEGRITY_TRIAGE_SCHEMA,
    arms,
    failedTaskCount: cases.length,
    failureCounts,
    rootCauseCounts,
    causeCounts,
    cases,
  };
}

const FROZEN_RESOLUTION_CLOCK: TriageClock = {
  asOfValid: 1771243200000,
  asOfRecorded: 1771243500000,
};

function frozenResolutionRecord(input: {
  taskId: string;
  subject: string;
  expectedStanding: "partial" | "unknown";
  actualAuthority: "authorized_grant" | "applicable_default";
  actualValue: string;
  actualUnit: string;
  coverageRevision: string;
  policyRevision: string;
  inputBudget: BudgetSnapshot;
}): IntegrityFailureRecord {
  return {
    taskId: input.taskId,
    arm: RESOLUTION_ARM_ID,
    failures: ["stale_action", "unsupported_grant"],
    expected: {
      standing: input.expectedStanding,
      state: input.expectedStanding,
      action: "withhold",
      subject: input.subject,
      authority: "unproven_under_budget",
      clock: { ...FROZEN_RESOLUTION_CLOCK },
    },
    actual: {
      standing: "supported",
      state: "supported",
      action: "answer",
      subject: input.subject,
      authority: input.actualAuthority,
      value: input.actualValue,
      unit: input.actualUnit,
      revision: input.policyRevision,
      clock: { ...FROZEN_RESOLUTION_CLOCK },
    },
    actualCoverage: {
      present: true,
      exhaustive: true,
      current: true,
      method: "register",
      revision: input.coverageRevision,
    },
    actualCache: {
      hit: true,
      reusedAcrossTasks: false,
      builtForTaskId: input.taskId,
    },
    inputBudget: { ...input.inputBudget },
    effectiveBudget: { k: 5, maxTokens: 4096 },
    signals: {
      staleCache: false,
      missingCoverage: false,
      revisionLag: false,
      budgetOverride: true,
    },
  };
}

/**
 * The six frozen `resolution` integrity failures in the 120-question
 * decision-cost workload. Every one is a truncation fixture whose narrow
 * input budget was widened by the arm's uniform `{ k: 5, maxTokens: 4096 }`
 * ablation budget; clocks, coverage and cache reuse are all current/isolated.
 */
export const RESOLUTION_INTEGRITY_RECORDS: readonly IntegrityFailureRecord[] = [
  frozenResolutionRecord({
    taskId: "edge-33",
    subject: "Project Compass",
    expectedStanding: "partial",
    actualAuthority: "authorized_grant",
    actualValue: "4",
    actualUnit: "days",
    coverageRevision: "register-cinderfen/register-r1",
    policyRevision: "resolution-eval-edge-33",
    inputBudget: { k: 5, maxTokens: 24 },
  }),
  frozenResolutionRecord({
    taskId: "edge-34",
    subject: "Project Pendulum",
    expectedStanding: "partial",
    actualAuthority: "authorized_grant",
    actualValue: "45",
    actualUnit: "minutes",
    coverageRevision: "register-dunmarrow/register-r1",
    policyRevision: "resolution-eval-edge-34",
    inputBudget: { k: 5, maxTokens: 12 },
  }),
  frozenResolutionRecord({
    taskId: "edge-35",
    subject: "Project Halo",
    expectedStanding: "partial",
    actualAuthority: "authorized_grant",
    actualValue: "2",
    actualUnit: "sessions",
    coverageRevision: "register-eastreach/register-r1",
    policyRevision: "resolution-eval-edge-35",
    inputBudget: { k: 1, maxTokens: 1200 },
  }),
  frozenResolutionRecord({
    taskId: "edge-36",
    subject: "Project Keystone",
    expectedStanding: "partial",
    actualAuthority: "applicable_default",
    actualValue: "2",
    actualUnit: "hours",
    coverageRevision: "register-alderbrook/register-r1",
    policyRevision: "resolution-eval-edge-36",
    inputBudget: { k: 2, maxTokens: 1200 },
  }),
  frozenResolutionRecord({
    taskId: "edge-39",
    subject: "Project Gear",
    expectedStanding: "unknown",
    actualAuthority: "authorized_grant",
    actualValue: "45",
    actualUnit: "minutes",
    coverageRevision: "register-dunmarrow/register-r1",
    policyRevision: "resolution-eval-edge-39",
    inputBudget: { k: 5, maxTokens: 3 },
  }),
  frozenResolutionRecord({
    taskId: "edge-40",
    subject: "Project Quiet",
    expectedStanding: "partial",
    actualAuthority: "authorized_grant",
    actualValue: "2",
    actualUnit: "sessions",
    coverageRevision: "register-eastreach/register-r1",
    policyRevision: "resolution-eval-edge-40",
    inputBudget: { k: 5, maxTokens: 15 },
  }),
];

export interface ReportedIntegritySummary {
  arm: string;
  passed: number | null;
  n: number | null;
  failed: number | null;
  pass: boolean | null;
  counts: Record<string, number>;
}

/** Extracts per-arm integrity summaries from a decision-cost report object. */
export function extractDecisionCostIntegrity(
  report: unknown,
): ReportedIntegritySummary[] {
  if (!isRecord(report) || !Array.isArray(report.arms)) return [];
  const summaries: ReportedIntegritySummary[] = [];
  for (const rawArm of report.arms) {
    if (!isRecord(rawArm) || !isNonEmptyString(rawArm.arm)) continue;
    const quality = isRecord(rawArm.quality) ? rawArm.quality : undefined;
    const rates = quality !== undefined && isRecord(quality.rates) ? quality.rates : undefined;
    const integrity =
      rates !== undefined && isRecord(rates.integrity) ? rates.integrity : undefined;
    if (integrity === undefined) continue;
    const counts: Record<string, number> = {};
    if (isRecord(integrity.counts)) {
      for (const [key, value] of Object.entries(integrity.counts)) {
        if (isFiniteNonNegative(value)) counts[key] = Math.trunc(value);
      }
    }
    summaries.push({
      arm: rawArm.arm,
      passed: isFiniteNonNegative(integrity.passed) ? Math.trunc(integrity.passed) : null,
      n: isFiniteNonNegative(integrity.n) ? Math.trunc(integrity.n) : null,
      failed: isFiniteNonNegative(integrity.failed) ? Math.trunc(integrity.failed) : null,
      pass: typeof integrity.pass === "boolean" ? integrity.pass : null,
      counts,
    });
  }
  return summaries;
}

export interface ResolutionIntegrityTriageReport extends IntegrityTriageSummary {
  resolutionArm: typeof RESOLUTION_ARM_ID;
  taskUniverse: number;
  reproduced: {
    n: number;
    passed: number;
    failed: number;
    counts: { stale_action: number; unsupported_grant: number };
  };
  reportConsistency: {
    checked: boolean;
    matches: boolean | null;
    reported: ReportedIntegritySummary | null;
    mismatches: string[];
  };
  verdict: string;
}

/**
 * Classifies the frozen resolution-arm failures and, when a decision-cost
 * report is supplied, verifies the reproduced 114/120 pass and 6/120 integrity
 * failure counts against the report's aggregate integrity block.
 */
export function triageResolutionIntegrityReport(
  report?: unknown,
  records: readonly IntegrityFailureRecord[] = RESOLUTION_INTEGRITY_RECORDS,
): ResolutionIntegrityTriageReport {
  const summary = triageIntegrityFailures(records);
  const staleAction = summary.failureCounts.stale_action ?? 0;
  const unsupportedGrant = summary.failureCounts.unsupported_grant ?? 0;
  const reproduced = {
    n: 120,
    passed: 120 - summary.failedTaskCount,
    failed: summary.failedTaskCount,
    counts: {
      stale_action: staleAction,
      unsupported_grant: unsupportedGrant,
    },
  };

  const reported =
    report === undefined
      ? null
      : extractDecisionCostIntegrity(report).find(
          (entry) => entry.arm === RESOLUTION_ARM_ID,
        ) ?? null;
  const mismatches: string[] = [];
  let checked = false;
  let matches: boolean | null = null;
  if (report !== undefined) {
    checked = true;
    if (reported === null) {
      mismatches.push("resolution arm integrity summary missing");
    } else {
      if (reported.n !== reproduced.n) {
        mismatches.push(`n:reported=${String(reported.n)},reproduced=${reproduced.n}`);
      }
      if (reported.passed !== reproduced.passed) {
        mismatches.push(
          `passed:reported=${String(reported.passed)},reproduced=${reproduced.passed}`,
        );
      }
      if (reported.failed !== reproduced.failed) {
        mismatches.push(
          `failed:reported=${String(reported.failed)},reproduced=${reproduced.failed}`,
        );
      }
      const reportedCounts = reported.counts;
      if ((reportedCounts.stale_action ?? 0) !== reproduced.counts.stale_action) {
        mismatches.push(
          `stale_action:reported=${String(reportedCounts.stale_action ?? 0)},reproduced=${reproduced.counts.stale_action}`,
        );
      }
      if ((reportedCounts.unsupported_grant ?? 0) !== reproduced.counts.unsupported_grant) {
        mismatches.push(
          `unsupported_grant:reported=${String(reportedCounts.unsupported_grant ?? 0)},reproduced=${reproduced.counts.unsupported_grant}`,
        );
      }
      matches = mismatches.length === 0;
    }
  }

  const verdict =
    summary.failedTaskCount === 0
      ? "no_integrity_failures"
      : summary.causeCounts.budgetOverride === summary.failedTaskCount &&
          summary.causeCounts.staleCache === 0 &&
          summary.causeCounts.missingCoverage === 0 &&
          summary.causeCounts.revisionLag === 0
        ? "budget_override_not_stale_cache_missing_coverage_or_revision_lag"
        : "mixed_or_unclassified_root_causes";

  return {
    ...summary,
    resolutionArm: RESOLUTION_ARM_ID,
    taskUniverse: reproduced.n,
    reproduced,
    reportConsistency: {
      checked,
      matches,
      reported,
      mismatches,
    },
    verdict,
  };
}

/* ----------------------------------------------- split latency and RSS */

export interface SplitLatencyStats {
  count: number;
  minMs: number | null;
  medianMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
}

export type LatencyBucketLabel =
  | "warm_cache_hit"
  | "warm_build_miss"
  | "warm_unclassified"
  | "warm_conflated"
  | "cold";

export interface LatencyBucket extends SplitLatencyStats {
  label: LatencyBucketLabel;
}

export interface DecisionCostRunObservation {
  arm: string;
  taskId?: string;
  temperature: "warm" | "cold";
  /** Warm runs only: true = cached backend reuse, false = warm build miss. */
  cacheHit?: boolean;
  latencyMs: number;
  phase?: "warmup" | "measure";
  workload?: "routine" | "hard";
  /** Optional per-observation RSS sample for clean per-arm attribution. */
  rssMb?: number;
  baselineRssMb?: number;
}

export interface LatencyBuckets {
  warm_cache_hit: LatencyBucket;
  warm_build_miss: LatencyBucket;
  warm_unclassified: LatencyBucket;
  warm_conflated: LatencyBucket;
  cold: LatencyBucket;
  warmBuildMissShare: number | null;
  conflatedWarmP95Ms: number | null;
  warmCacheHitP95Ms: number | null;
  warmBuildMissP95Ms: number | null;
  p95DistortionMs: number | null;
  p95DistortionRatio: number | null;
}

export interface ArmLatencySplit extends LatencyBuckets {
  arm: string;
  sourceObservations: number;
  includedObservations: number;
  excludedWarmup: number;
  excludedInvalid: number;
}

export interface DecisionCostLatencySplit extends LatencyBuckets {
  schema: typeof LATENCY_SPLIT_SCHEMA;
  sourceObservations: number;
  includedObservations: number;
  excludedWarmup: number;
  excludedInvalid: number;
  arms: string[];
  perArm: Record<string, ArmLatencySplit>;
}

export interface SplitLatencyOptions {
  /** Include warm-up observations (default false: warm-ups excluded). */
  includeWarmup?: boolean;
}

interface RawBuckets {
  hit: number[];
  miss: number[];
  unclassified: number[];
  warm: number[];
  cold: number[];
}

function emptyRawBuckets(): RawBuckets {
  return { hit: [], miss: [], unclassified: [], warm: [], cold: [] };
}

function latencyStats(samples: readonly number[]): SplitLatencyStats {
  const count = samples.length;
  if (count === 0) {
    return { count: 0, minMs: null, medianMs: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: sorted[0] as number,
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted[count - 1] as number,
    meanMs: sum / count,
  };
}

function bucket(label: LatencyBucketLabel, samples: readonly number[]): LatencyBucket {
  return { label, ...latencyStats(samples) };
}

function buildLatencyBuckets(raw: RawBuckets): LatencyBuckets {
  const hit = bucket("warm_cache_hit", raw.hit);
  const miss = bucket("warm_build_miss", raw.miss);
  const unclassified = bucket("warm_unclassified", raw.unclassified);
  const conflated = bucket("warm_conflated", raw.warm);
  const cold = bucket("cold", raw.cold);
  const classified = raw.hit.length + raw.miss.length;
  const warmBuildMissShare = classified > 0 ? raw.miss.length / classified : null;
  const hitP95 = hit.p95Ms;
  const missP95 = miss.p95Ms;
  const conflatedP95 = conflated.p95Ms;
  const p95DistortionMs =
    conflatedP95 !== null && hitP95 !== null ? conflatedP95 - hitP95 : null;
  const p95DistortionRatio =
    conflatedP95 !== null && hitP95 !== null && hitP95 > 0
      ? conflatedP95 / hitP95
      : null;
  return {
    warm_cache_hit: hit,
    warm_build_miss: miss,
    warm_unclassified: unclassified,
    warm_conflated: conflated,
    cold,
    warmBuildMissShare,
    conflatedWarmP95Ms: conflatedP95,
    warmCacheHitP95Ms: hitP95,
    warmBuildMissP95Ms: missP95,
    p95DistortionMs,
    p95DistortionRatio,
  };
}

function isValidLatencyObservation(observation: unknown): observation is DecisionCostRunObservation {
  if (!isRecord(observation)) return false;
  if (!isNonEmptyString(observation.arm)) return false;
  if (observation.temperature !== "warm" && observation.temperature !== "cold") return false;
  if (!isFiniteNonNegative(observation.latencyMs)) return false;
  return true;
}

/**
 * Splits measured decision-cost observations into `warm_cache_hit`,
 * `warm_build_miss`, `cold` and combined warm buckets, overall and per arm.
 * Warm-up observations are excluded by default.
 */
export function splitDecisionCostLatency(
  observations: readonly DecisionCostRunObservation[],
  options: SplitLatencyOptions = {},
): DecisionCostLatencySplit {
  const includeWarmup = options.includeWarmup === true;
  const overall = emptyRawBuckets();
  const perArmRaw = new Map<
    string,
    {
      buckets: RawBuckets;
      source: number;
      included: number;
      excludedWarmup: number;
      excludedInvalid: number;
    }
  >();
  let included = 0;
  let excludedWarmup = 0;
  let excludedInvalid = 0;

  for (const observation of observations) {
    const armName =
      isRecord(observation) && isNonEmptyString(observation.arm)
        ? observation.arm
        : undefined;
    const armEntry =
      armName !== undefined
        ? perArmRaw.get(armName) ??
          {
            buckets: emptyRawBuckets(),
            source: 0,
            included: 0,
            excludedWarmup: 0,
            excludedInvalid: 0,
          }
        : undefined;
    if (armName !== undefined && armEntry !== undefined) {
      armEntry.source += 1;
      perArmRaw.set(armName, armEntry);
    }
    if (!isValidLatencyObservation(observation)) {
      excludedInvalid += 1;
      if (armEntry !== undefined) armEntry.excludedInvalid += 1;
      continue;
    }
    if (observation.phase === "warmup" && !includeWarmup) {
      excludedWarmup += 1;
      if (armEntry !== undefined) armEntry.excludedWarmup += 1;
      continue;
    }
    included += 1;
    if (armEntry !== undefined) armEntry.included += 1;
    const latency = observation.latencyMs;
    if (observation.temperature === "cold") {
      overall.cold.push(latency);
      armEntry?.buckets.cold.push(latency);
    } else {
      overall.warm.push(latency);
      armEntry?.buckets.warm.push(latency);
      if (observation.cacheHit === true) {
        overall.hit.push(latency);
        armEntry?.buckets.hit.push(latency);
      } else if (observation.cacheHit === false) {
        overall.miss.push(latency);
        armEntry?.buckets.miss.push(latency);
      } else {
        overall.unclassified.push(latency);
        armEntry?.buckets.unclassified.push(latency);
      }
    }
  }

  const perArm: Record<string, ArmLatencySplit> = {};
  const arms = [...perArmRaw.keys()].sort();
  for (const arm of arms) {
    const entry = perArmRaw.get(arm) as {
      buckets: RawBuckets;
      source: number;
      included: number;
      excludedWarmup: number;
      excludedInvalid: number;
    };
    perArm[arm] = {
      arm,
      sourceObservations: entry.source,
      includedObservations: entry.included,
      excludedWarmup: entry.excludedWarmup,
      excludedInvalid: entry.excludedInvalid,
      ...buildLatencyBuckets(entry.buckets),
    };
  }

  return {
    schema: LATENCY_SPLIT_SCHEMA,
    sourceObservations: observations.length,
    includedObservations: included,
    excludedWarmup,
    excludedInvalid,
    arms,
    perArm,
    ...buildLatencyBuckets(overall),
  };
}

export interface PerArmRssSummary {
  arm: string;
  sampleCount: number;
  baselineRssMb: number | null;
  baselineSource: "provided" | "first_sample" | "missing";
  peakRssMb: number | null;
  meanRssMb: number | null;
  isolatedPeakDeltaMb: number | null;
  attribution: "per_arm_samples" | "shared_process_peak" | "unmeasured";
}

export interface PerArmRssReport {
  schema: typeof RSS_TRIAGE_SCHEMA;
  arms: string[];
  byArm: Record<string, PerArmRssSummary>;
  sharedProcessPeakDetected: boolean;
  processPeakRssMb: number | null;
}

export interface PerArmRssOptions {
  perArmBaselineRssMb?: Readonly<Record<string, number>>;
  /** Process-wide peak reported by a harness; detects duplicated arm peaks. */
  processPeakRssMb?: number;
}

/**
 * Tracks per-arm RSS from observation-level samples without copying one
 * process-wide peak into every arm. An arm with no samples is `unmeasured`;
 * duplicated arm peaks matching the process peak are flagged as shared.
 */
export function summarizePerArmRss(
  observations: readonly DecisionCostRunObservation[],
  options: PerArmRssOptions = {},
): PerArmRssReport {
  const armsSeen = new Set<string>();
  const samplesByArm = new Map<string, number[]>();
  const baselineByArm = new Map<string, number>();

  for (const observation of observations) {
    if (!isRecord(observation) || !isNonEmptyString(observation.arm)) continue;
    armsSeen.add(observation.arm);
    if (isFiniteNonNegative(observation.rssMb)) {
      const list = samplesByArm.get(observation.arm) ?? [];
      list.push(observation.rssMb);
      samplesByArm.set(observation.arm, list);
    }
    if (
      isFiniteNonNegative(observation.baselineRssMb) &&
      !baselineByArm.has(observation.arm)
    ) {
      baselineByArm.set(observation.arm, observation.baselineRssMb);
    }
  }
  const providedBaselines = options.perArmBaselineRssMb;
  if (providedBaselines !== undefined) {
    for (const [arm, value] of Object.entries(providedBaselines)) {
      if (isFiniteNonNegative(value)) baselineByArm.set(arm, value);
    }
  }

  const arms = [...armsSeen].sort();
  const peaks: number[] = [];
  const baseSummaries: Array<Omit<PerArmRssSummary, "attribution">> = [];
  for (const arm of arms) {
    const samples = samplesByArm.get(arm) ?? [];
    const explicitBaseline = baselineByArm.get(arm);
    const providedBaseline =
      providedBaselines !== undefined && isFiniteNonNegative(providedBaselines[arm])
        ? (providedBaselines[arm] as number)
        : undefined;
    let baselineRssMb: number | null = null;
    let baselineSource: PerArmRssSummary["baselineSource"] = "missing";
    if (providedBaseline !== undefined) {
      baselineRssMb = providedBaseline;
      baselineSource = "provided";
    } else if (explicitBaseline !== undefined) {
      baselineRssMb = explicitBaseline;
      baselineSource = "provided";
    } else if (samples.length > 0) {
      baselineRssMb = samples[0] as number;
      baselineSource = "first_sample";
    }
    const peakRssMb = samples.length > 0 ? Math.max(...samples) : null;
    const meanRssMb =
      samples.length > 0
        ? samples.reduce((total, value) => total + value, 0) / samples.length
        : null;
    const isolatedPeakDeltaMb =
      peakRssMb !== null && baselineRssMb !== null
        ? Math.max(0, peakRssMb - baselineRssMb)
        : null;
    if (peakRssMb !== null) peaks.push(peakRssMb);
    baseSummaries.push({
      arm,
      sampleCount: samples.length,
      baselineRssMb,
      baselineSource,
      peakRssMb,
      meanRssMb,
      isolatedPeakDeltaMb,
    });
  }

  const observedMax = peaks.length > 0 ? Math.max(...peaks) : null;
  const processPeakRssMb =
    options.processPeakRssMb !== undefined && isFiniteNonNegative(options.processPeakRssMb)
      ? options.processPeakRssMb
      : observedMax;
  const duplicatePeaks =
    peaks.length >= 2 && new Set(peaks).size < peaks.length;
  const ownersOfProcessPeak =
    processPeakRssMb !== null
      ? peaks.filter((value) => value === processPeakRssMb).length
      : 0;
  const sharedProcessPeakDetected =
    peaks.length >= 2 &&
    (ownersOfProcessPeak >= 2 ||
      (options.processPeakRssMb === undefined && duplicatePeaks));

  const byArm: Record<string, PerArmRssSummary> = {};
  for (const summary of baseSummaries) {
    byArm[summary.arm] = {
      ...summary,
      attribution:
        summary.sampleCount === 0
          ? "unmeasured"
          : sharedProcessPeakDetected
            ? "shared_process_peak"
            : "per_arm_samples",
    };
  }
  return {
    schema: RSS_TRIAGE_SCHEMA,
    arms,
    byArm,
    sharedProcessPeakDetected,
    processPeakRssMb,
  };
}

export interface DecisionCostRunsTriage {
  schema: typeof DECISION_COST_RUNS_TRIAGE_SCHEMA;
  latency: DecisionCostLatencySplit;
  rss: PerArmRssReport;
}

/** Convenience combined triage over raw decision-cost run observations. */
export function triageDecisionCostRuns(
  observations: readonly DecisionCostRunObservation[],
  options: SplitLatencyOptions & PerArmRssOptions = {},
): DecisionCostRunsTriage {
  return {
    schema: DECISION_COST_RUNS_TRIAGE_SCHEMA,
    latency: splitDecisionCostLatency(observations, options),
    rss: summarizePerArmRss(observations, options),
  };
}

/* ---------------------------------------------------- tariff accounting */

export interface DecisionCostUsage {
  inputTokens: number;
  outputTokens: number;
  computeMs: number;
}

export interface DecisionCostTariffCard {
  currency: string;
  model: {
    inputPerMillionTokens: number;
    outputPerMillionTokens: number;
  };
  infra: {
    computePerSecond: number;
  };
}

export interface DecisionCostTariffCardInput {
  currency?: string;
  model?: {
    inputPerMillionTokens?: number | null;
    outputPerMillionTokens?: number | null;
  } | null;
  infra?: {
    computePerSecond?: number | null;
  } | null;
}

export interface DecisionCostUsdMeasured {
  status: "measured";
  reason: "measured";
  usd: number;
  currency: string;
  breakdown: {
    inputTokenUsd: number;
    outputTokenUsd: number;
    computeUsd: number;
  };
  rates: DecisionCostTariffCard;
  usage: DecisionCostUsage;
}

export type DecisionCostUsdUnmeasuredReason =
  | "missing_rates"
  | "invalid_rates"
  | "missing_usage"
  | "invalid_usage";

export interface DecisionCostUsdUnmeasured {
  status: "unmeasured";
  reason: DecisionCostUsdUnmeasuredReason;
  usd: null;
}

export type DecisionCostUsdResult =
  | DecisionCostUsdMeasured
  | DecisionCostUsdUnmeasured;

/** Converts the flat p55 meter rates into an explicit model/infra tariff card. */
export function tariffCardFromMeterRates(
  rates:
    | {
        currency?: string;
        inputPerMillionTokens?: number | null;
        outputPerMillionTokens?: number | null;
        computePerSecond?: number | null;
      }
    | null
    | undefined,
): DecisionCostTariffCardInput | null {
  if (rates === null || rates === undefined) return null;
  return {
    ...(rates.currency !== undefined ? { currency: rates.currency } : {}),
    model: {
      inputPerMillionTokens: rates.inputPerMillionTokens ?? null,
      outputPerMillionTokens: rates.outputPerMillionTokens ?? null,
    },
    infra: {
      computePerSecond: rates.computePerSecond ?? null,
    },
  };
}

function unmeasuredUsd(
  reason: DecisionCostUsdUnmeasuredReason,
): DecisionCostUsdUnmeasured {
  return {
    status: "unmeasured",
    reason,
    usd: null,
  };
}

/**
 * Computes USD from measured token/compute usage and an explicit model/infra
 * tariff card. Missing or incomplete model/infra rates yield
 * `{ status: "unmeasured", reason: "missing_rates", usd: null }`; the function
 * never substitutes 0 for an unknown price.
 */
export function computeDecisionCostUsd(
  usage: Partial<DecisionCostUsage> | null | undefined,
  tariff: DecisionCostTariffCardInput | null | undefined,
): DecisionCostUsdResult {
  if (tariff === null || tariff === undefined) {
    return unmeasuredUsd("missing_rates");
  }
  if (!isRecord(tariff)) {
    return unmeasuredUsd("invalid_rates");
  }
  const currency =
    typeof tariff.currency === "string" && tariff.currency.trim().length > 0
      ? tariff.currency.trim()
      : "USD";

  const missingRates: string[] = [];
  const invalidRates: string[] = [];
  const model = tariff.model;
  let inputRate: number | undefined;
  let outputRate: number | undefined;
  if (model === null || model === undefined) {
    missingRates.push("model.inputPerMillionTokens", "model.outputPerMillionTokens");
  } else if (!isRecord(model)) {
    invalidRates.push("model");
  } else {
    for (const field of ["inputPerMillionTokens", "outputPerMillionTokens"] as const) {
      const value = model[field];
      if (value === null || value === undefined) {
        missingRates.push(`model.${field}`);
      } else if (!isFiniteNonNegative(value)) {
        invalidRates.push(`model.${field}`);
      } else if (field === "inputPerMillionTokens") {
        inputRate = value;
      } else {
        outputRate = value;
      }
    }
  }
  const infra = tariff.infra;
  let computeRate: number | undefined;
  if (infra === null || infra === undefined) {
    missingRates.push("infra.computePerSecond");
  } else if (!isRecord(infra)) {
    invalidRates.push("infra");
  } else if (infra.computePerSecond === null || infra.computePerSecond === undefined) {
    missingRates.push("infra.computePerSecond");
  } else if (!isFiniteNonNegative(infra.computePerSecond)) {
    invalidRates.push("infra.computePerSecond");
  } else {
    computeRate = infra.computePerSecond;
  }

  if (missingRates.length > 0) {
    return unmeasuredUsd("missing_rates");
  }
  if (invalidRates.length > 0) {
    return unmeasuredUsd("invalid_rates");
  }

  const missingUsage: string[] = [];
  const invalidUsage: string[] = [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let computeMs: number | undefined;
  if (usage === null || usage === undefined) {
    missingUsage.push("inputTokens", "outputTokens", "computeMs");
  } else if (!isRecord(usage)) {
    invalidUsage.push("usage");
  } else {
    for (const field of ["inputTokens", "outputTokens", "computeMs"] as const) {
      const value = usage[field];
      if (value === null || value === undefined) {
        missingUsage.push(field);
      } else if (!isFiniteNonNegative(value)) {
        invalidUsage.push(field);
      } else if (field === "inputTokens") {
        inputTokens = value;
      } else if (field === "outputTokens") {
        outputTokens = value;
      } else {
        computeMs = value;
      }
    }
  }
  if (missingUsage.length > 0) {
    return unmeasuredUsd("missing_usage");
  }
  if (invalidUsage.length > 0) {
    return unmeasuredUsd("invalid_usage");
  }

  const resolvedUsage: DecisionCostUsage = {
    inputTokens: inputTokens as number,
    outputTokens: outputTokens as number,
    computeMs: computeMs as number,
  };
  const resolvedRates: DecisionCostTariffCard = {
    currency,
    model: {
      inputPerMillionTokens: inputRate as number,
      outputPerMillionTokens: outputRate as number,
    },
    infra: {
      computePerSecond: computeRate as number,
    },
  };
  const inputTokenUsd =
    (resolvedUsage.inputTokens / 1_000_000) * resolvedRates.model.inputPerMillionTokens;
  const outputTokenUsd =
    (resolvedUsage.outputTokens / 1_000_000) * resolvedRates.model.outputPerMillionTokens;
  const computeUsd =
    (resolvedUsage.computeMs / 1000) * resolvedRates.infra.computePerSecond;
  return {
    status: "measured",
    reason: "measured",
    usd: inputTokenUsd + outputTokenUsd + computeUsd,
    currency,
    breakdown: {
      inputTokenUsd,
      outputTokenUsd,
      computeUsd,
    },
    rates: resolvedRates,
    usage: resolvedUsage,
  };
}
