#!/usr/bin/env bun
/**
 * Mechanical qualification threshold, paired-confidence and post-seal drift
 * verifier (`cortex/qualification-threshold-verification@1`).
 *
 * Upgrades `p62-verifier` hash-only qualification checks by recomputing the
 * numeric Spec 24 / Spec 25 floors directly from declared raw receipt metrics:
 *   - Tier A/B/C/D all-seven & five-core floors and A < B < C monotonicity
 *   - BEIR SciFact (+0.05 delta, >=0.740 absolute) and NFCorpus transfer
 *     (>=0.350 absolute, paired lower bound >= -0.01)
 *   - LongMemEval-S SessionRecall@5 (>=0.960 & +0.05 over B0),
 *     ALL-gold@5 (>=0.930), multi-session ALL@5 (>=0.880) and _abs
 *     abstention no-regression
 *   - abstention G3 direct/conflict/temporal/abstention/false-answer/leak floors
 *   - graph-quality entity resolution 36/36 true duplicates & 0 false merges
 *   - 10k ops-scale warm recall p95 (<=500 ms, <=1.10x B0, n>=100, spread<=1.25)
 *     and backup-restore `recallParity`
 *
 * It additionally:
 *   - recomputes paired 95% lower bounds from paired arrays where present and
 *     rejects non-positive/non-transfer lower bounds;
 *   - compares `currentTreeDigest` with `manifest.candidate.treeDigest` and
 *     emits hard `post_seal_drift` when the sealed bytes changed;
 *   - rejects live `status: "pass"` scorecard claims on mock, fixture,
 *     degraded, partial, failed/unmeasured or non-canonical tracks;
 *   - rejects the same split hash reused across distinct suites.
 *
 * Pure and offline: no network, no environment reads, no writes. Reads at most
 * the bundle directory when called with a directory path.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const QUALIFICATION_THRESHOLD_VERIFICATION_SCHEMA =
  "cortex/qualification-threshold-verification@1" as const;

export const THRESHOLD_REASON_CODES = {
  manifestInvalid: "manifest_invalid",
  scorecardTrackMissing: "scorecard_track_missing",
  missingMetrics: "missing_metrics",
  metricInvalid: "metric_invalid",
  thresholdNotMet: "threshold_not_met",
  tierMonotonicityViolation: "tier_monotonicity_violation",
  pairedArraysInvalid: "paired_arrays_invalid",
  pairedConfidenceLowerBoundFailed: "paired_confidence_lower_bound_failed",
  postSealDrift: "post_seal_drift",
  mockPromotedToLive: "mock_promoted_to_live",
  degradedPromotedToLive: "degraded_promoted_to_live",
  partialPromotedToLive: "partial_promoted_to_live",
  duplicateSplitHashAcrossSuites: "duplicate_split_hash_across_suites",
} as const;

export type ThresholdReasonCode =
  (typeof THRESHOLD_REASON_CODES)[keyof typeof THRESHOLD_REASON_CODES];

export type ThresholdComparison = ">=" | "<=" | ">" | "<" | "==";

export interface ThresholdIssue {
  code: string;
  path: string;
  message: string;
}

export interface ThresholdMetricCheck {
  id: string;
  suiteId: string;
  trackId: string | null;
  metric: string;
  actual: number | string | boolean | null;
  threshold: number | string | boolean;
  comparison: ThresholdComparison;
  passed: boolean;
  pairedLowerBound?: number | null;
}

export interface ThresholdClaimResult {
  claim: string;
  status: string;
  trackId: string;
  allowed: boolean;
  reason: string;
}

export interface QualificationThresholdVerificationResult {
  schema: typeof QUALIFICATION_THRESHOLD_VERIFICATION_SCHEMA;
  ok: boolean;
  exitCode: 0 | 1;
  checks: number;
  errors: ThresholdIssue[];
  warnings: ThresholdIssue[];
  metricChecks: ThresholdMetricCheck[];
  claims: ThresholdClaimResult[];
  summary: {
    bundleId: string | null;
    tracks: number;
    suitesEvaluated: number;
    metricsChecked: number;
    metricsPassed: number;
    metricsFailed: number;
    pairedBoundsChecked: number;
    driftChecked: boolean;
    duplicateSplitHashChecked: boolean;
    allowedClaims: string[];
    blockedClaims: string[];
  };
}

export interface VerifyQualificationThresholdsOptions {
  /** Current working/product byte tree digest after sealing. */
  currentTreeDigest?: string;
  /** Raw receipt objects keyed by path or id, or an array of receipts. */
  receipts?: Record<string, unknown> | unknown[] | Map<string, unknown>;
}

/* ------------------------------------------------------------------ helpers */

type JsonRecord = Record<string, unknown>;
type Arm = "B0" | "candidate";

const METADATA_KEYS = new Set([
  "schema",
  "id",
  "trackId",
  "suiteId",
  "arm",
  "runKind",
  "run_kind",
  "kind",
  "status",
  "runStatus",
  "healthy",
  "degraded",
  "fallbackUsed",
  "degradedReasons",
  "fallbacks",
  "partial",
  "mock",
  "isMock",
  "fixture",
  "canonicalEligible",
  "qualified",
  "gitCommit",
  "packageDigest",
  "evaluatorCommit",
  "provider",
  "models",
  "splitId",
  "splitHash",
  "queryIds",
  "queryCount",
  "providerErrors",
  "publicSafe",
  "reason",
  "note",
  "path",
  "sha256",
  "generatedAt",
  "argv",
  "cacheOff",
  "counts",
  "executionCounts",
  "metrics",
  "results",
  "rawMetrics",
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeArm(value: unknown): Arm | null {
  if (value === "B0" || value === "baseline" || value === "b0") return "B0";
  if (value === "candidate" || value === "C") return "candidate";
  return null;
}

function isSafeRelativePath(path: string): boolean {
  if (!isNonEmptyString(path) || path.includes("\0") || isAbsolute(path)) {
    return false;
  }
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.startsWith("/")) return false;
  const parts = normalized.split("/");
  return (
    parts.length > 0 &&
    parts.every((part) => part.length > 0 && part !== "." && part !== "..")
  );
}

function resolveInside(root: string, relPath: string): string | null {
  if (!isSafeRelativePath(relPath)) return null;
  const resolvedRoot = resolve(root);
  const resolved = resolve(resolvedRoot, relPath);
  const rel = relative(resolvedRoot, resolved);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

function coerceFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (isRecord(value)) {
    for (const key of ["mean", "value", "score", "rate", "p95Ms", "p95"]) {
      const entry = value[key];
      if (typeof entry === "number" && Number.isFinite(entry)) return entry;
    }
  }
  return null;
}

function deepGet(
  root: unknown,
  path: readonly string[],
): { found: boolean; value: unknown } {
  let current: unknown = root;
  for (const segment of path) {
    if (!isRecord(current)) return { found: false, value: undefined };
    if (Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
      continue;
    }
    const lowered = segment.toLowerCase();
    const matched = Object.keys(current).find(
      (key) => key.toLowerCase() === lowered,
    );
    if (matched === undefined) return { found: false, value: undefined };
    current = current[matched];
  }
  return { found: true, value: current };
}

/* ------------------------------------------------------------- metric roots */

interface MetricRoots {
  general: JsonRecord[];
  candidate: JsonRecord[];
  baseline: JsonRecord[];
}

const CONTAINER_KEYS = [
  "metrics",
  "results",
  "rawMetrics",
  "raw",
  "scores",
  "measurements",
  "suiteMetrics",
  "evaluation",
  "report",
] as const;

function extractBlocks(
  source: unknown,
  out: JsonRecord[],
  depth = 0,
  seen: Set<unknown> = new Set(),
): void {
  if (!isRecord(source) || seen.has(source) || depth > 4) return;
  seen.add(source);
  out.push(source);
  for (const key of CONTAINER_KEYS) {
    const nested = source[key];
    if (isRecord(nested)) extractBlocks(nested, out, depth + 1, seen);
  }
}

function armRootKey(arm: Arm): "candidate" | "baseline" {
  return arm === "candidate" ? "candidate" : "baseline";
}

function scanArmSubobjects(
  roots: MetricRoots,
  blocks: readonly JsonRecord[],
): void {
  const addArmBlocks = (value: unknown, arm: Arm): void => {
    const blocks: JsonRecord[] = [];
    extractBlocks(value, blocks);
    for (const block of blocks) roots[armRootKey(arm)].push(block);
  };
  for (const block of blocks) {
    for (const key of ["candidate", "candidateArm", "candidateMetrics", "candidate_arm"]) {
      if (isRecord(block[key])) addArmBlocks(block[key], "candidate");
    }
    for (const key of ["baseline", "baselineArm", "baselineMetrics", "b0", "B0", "baseline_arm"]) {
      if (isRecord(block[key])) addArmBlocks(block[key], "B0");
    }
    if (isRecord(block.arms)) {
      for (const [key, value] of Object.entries(block.arms)) {
        const arm = normalizeArm(key);
        if (arm !== null && isRecord(value)) addArmBlocks(value, arm);
      }
    }
  }
}

function addGeneralSource(roots: MetricRoots, source: unknown): void {
  const blocks: JsonRecord[] = [];
  extractBlocks(source, blocks);
  for (const block of blocks) roots.general.push(block);
  scanArmSubobjects(roots, blocks);
}

function addArmSource(roots: MetricRoots, source: unknown, arm: Arm): void {
  const blocks: JsonRecord[] = [];
  extractBlocks(source, blocks);
  for (const block of blocks) roots[armRootKey(arm)].push(block);
  scanArmSubobjects(roots, blocks);
}

function baselineAliasVariants(aliases: readonly string[][]): string[][] {
  const out: string[][] = [];
  const push = (path: string[]): void => {
    if (!out.some((existing) => existing.length === path.length && existing.every((part, index) => part === path[index]))) {
      out.push(path);
    }
  };
  for (const path of aliases) {
    push(path);
    const leaf = path[path.length - 1] ?? "";
    const head = path.slice(0, -1);
    const cap = leaf.length > 0 ? `${leaf[0]!.toUpperCase()}${leaf.slice(1)}` : leaf;
    push(["baseline", ...path]);
    push(["b0", ...path]);
    push(["B0", ...path]);
    push([...head, `baseline${cap}`]);
    push([...head, `b0${cap}`]);
    push([...head, `baseline_${leaf}`]);
    push([...head, `b0_${leaf}`]);
    push([...head, "baseline", leaf]);
    push([...head, "b0", leaf]);
  }
  return out;
}

interface LookupValue {
  found: boolean;
  value: unknown;
}

interface LookupNumber {
  found: boolean;
  number: number | null;
  raw: unknown;
  path: string | null;
}

function lookupValueInBlocks(
  blocks: readonly JsonRecord[],
  aliases: readonly string[][],
): LookupValue {
  for (const alias of aliases) {
    for (const block of blocks) {
      const got = deepGet(block, alias);
      if (got.found) return got;
    }
  }
  return { found: false, value: undefined };
}

function lookupNumberInBlocks(
  blocks: readonly JsonRecord[],
  aliases: readonly string[][],
): LookupNumber {
  for (const alias of aliases) {
    for (const block of blocks) {
      const got = deepGet(block, alias);
      if (got.found) {
        return {
          found: true,
          number: coerceFiniteNumber(got.value),
          raw: got.value,
          path: alias.join("."),
        };
      }
    }
  }
  return { found: false, number: null, raw: undefined, path: null };
}

function lookupValueForArm(
  roots: MetricRoots,
  arm: Arm,
  aliases: readonly string[][],
): LookupValue {
  if (arm === "candidate") {
    const inCandidate = lookupValueInBlocks(roots.candidate, aliases);
    if (inCandidate.found) return inCandidate;
    return lookupValueInBlocks(roots.general, aliases);
  }
  const baselineAliases = baselineAliasVariants(aliases);
  const inBaseline = lookupValueInBlocks(roots.baseline, baselineAliases);
  if (inBaseline.found) return inBaseline;
  const inGeneral = lookupValueInBlocks(roots.general, baselineAliases);
  if (inGeneral.found) return inGeneral;
  return lookupValueInBlocks(roots.candidate, baselineAliases);
}

function lookupNumberForArm(
  roots: MetricRoots,
  arm: Arm,
  aliases: readonly string[][],
): LookupNumber {
  if (arm === "candidate") {
    const inCandidate = lookupNumberInBlocks(roots.candidate, aliases);
    if (inCandidate.found) return inCandidate;
    return lookupNumberInBlocks(roots.general, aliases);
  }
  const baselineAliases = baselineAliasVariants(aliases);
  const inBaseline = lookupNumberInBlocks(roots.baseline, baselineAliases);
  if (inBaseline.found) return inBaseline;
  const inGeneral = lookupNumberInBlocks(roots.general, baselineAliases);
  if (inGeneral.found) return inGeneral;
  return lookupNumberInBlocks(roots.candidate, baselineAliases);
}

/* --------------------------------------------------- paired confidence bounds */

const T_CRITICAL_95: readonly number[] = [
  0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08,
  2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

function tCritical95(df: number): number {
  if (df < 1) return 12.706;
  if (df < T_CRITICAL_95.length) return T_CRITICAL_95[df] ?? 1.96;
  return 1.96;
}

export function pairedConfidenceLowerBound(
  candidateValues: readonly number[],
  baselineValues: readonly number[],
): number {
  const n = Math.min(candidateValues.length, baselineValues.length);
  if (n < 1) return Number.NaN;
  const deltas: number[] = [];
  for (let index = 0; index < n; index += 1) {
    deltas.push((candidateValues[index] ?? 0) - (baselineValues[index] ?? 0));
  }
  return pairedDeltaLowerBound(deltas);
}

export function pairedDeltaLowerBound(deltas: readonly number[]): number {
  const n = deltas.length;
  if (n < 1) return Number.NaN;
  const mean = deltas.reduce((sum, value) => sum + value, 0) / n;
  if (n < 2) return mean;
  const variance =
    deltas.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  if (se === 0) return mean;
  return mean - tCritical95(n - 1) * se;
}

interface PairedBoundSpec {
  deltaArrays: string[][];
  candidateArrays: string[][];
  baselineArrays: string[][];
  pairedObjects?: string[][];
  lowerBounds: string[][];
}

interface PairedBoundLookup {
  arraysPresent: boolean;
  lowerBound: number | null;
  declaredLowerBound: number | null;
  recomputedLowerBound: number | null;
  invalidMessage: string | null;
}

function coerceNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const numbers: number[] = [];
  for (const item of value) {
    const number = coerceFiniteNumber(item);
    if (number === null) return null;
    numbers.push(number);
  }
  return numbers;
}

function lowerBoundFromRawValue(value: unknown): number | null {
  const direct = coerceFiniteNumber(value);
  if (direct !== null) return direct;
  if (Array.isArray(value) && value.length > 0) {
    return coerceFiniteNumber(value[0]);
  }
  if (isRecord(value)) {
    for (const key of ["lowerBound", "ci95Lower", "lower", "ci95LowerBound"]) {
      const found = coerceFiniteNumber(value[key]);
      if (found !== null) return found;
    }
    if (Array.isArray(value.ci95) && value.ci95.length > 0) {
      return coerceFiniteNumber(value.ci95[0]);
    }
    if (Array.isArray(value.ci) && value.ci.length > 0) {
      return coerceFiniteNumber(value.ci[0]);
    }
  }
  return null;
}

function lookupPairedBound(
  roots: MetricRoots,
  spec: PairedBoundSpec,
): PairedBoundLookup {
  const declaredRaw = lookupNumberForArm(roots, "candidate", spec.lowerBounds);
  const declaredLowerBound = declaredRaw.found
    ? lowerBoundFromRawValue(declaredRaw.raw)
    : null;

  let arraysPresent = false;
  let recomputedLowerBound: number | null = null;
  let invalidMessage: string | null = null;

  const deltaRaw = lookupValueForArm(roots, "candidate", spec.deltaArrays);
  if (deltaRaw.found) {
    if (isRecord(deltaRaw.value)) {
      const deltasRaw = deltaRaw.value.deltas ?? deltaRaw.value.differences ?? deltaRaw.value.pairedDeltas;
      const deltas = coerceNumberArray(deltasRaw);
      if (deltas !== null) {
        arraysPresent = true;
        recomputedLowerBound = pairedDeltaLowerBound(deltas);
      } else if (isRecord(deltaRaw.value)) {
        const candidateValues = coerceNumberArray(
          deltaRaw.value.candidate ?? deltaRaw.value.candidateValues ?? deltaRaw.value.candidateScores ?? deltaRaw.value.a,
        );
        const baselineValues = coerceNumberArray(
          deltaRaw.value.baseline ?? deltaRaw.value.baselineValues ?? deltaRaw.value.baselineScores ?? deltaRaw.value.b0 ?? deltaRaw.value.b,
        );
        if (candidateValues !== null && baselineValues !== null) {
          arraysPresent = true;
          if (candidateValues.length !== baselineValues.length) {
            invalidMessage = `paired candidate/baseline arrays differ in length (${candidateValues.length} vs ${baselineValues.length})`;
          } else {
            recomputedLowerBound = pairedConfidenceLowerBound(candidateValues, baselineValues);
          }
        } else {
          invalidMessage = "paired delta object has no usable deltas/candidate/baseline arrays";
          arraysPresent = true;
        }
      }
    } else if (Array.isArray(deltaRaw.value)) {
      const deltas = coerceNumberArray(deltaRaw.value);
      arraysPresent = true;
      if (deltas === null) invalidMessage = "paired delta array contains non-finite values";
      else recomputedLowerBound = pairedDeltaLowerBound(deltas);
    } else {
      arraysPresent = true;
      invalidMessage = "paired delta array is malformed";
    }
  } else if (spec.pairedObjects !== undefined) {
    const pairedRaw = lookupValueForArm(roots, "candidate", spec.pairedObjects);
    if (pairedRaw.found) {
      if (Array.isArray(pairedRaw.value)) {
        const deltas = coerceNumberArray(pairedRaw.value);
        arraysPresent = true;
        if (deltas === null) invalidMessage = "paired array contains non-finite values";
        else recomputedLowerBound = pairedDeltaLowerBound(deltas);
      } else if (isRecord(pairedRaw.value)) {
        const deltas = coerceNumberArray(
          pairedRaw.value.deltas ?? pairedRaw.value.differences ?? pairedRaw.value.pairedDeltas,
        );
        if (deltas !== null) {
          arraysPresent = true;
          recomputedLowerBound = pairedDeltaLowerBound(deltas);
        } else {
          const candidateValues = coerceNumberArray(
            pairedRaw.value.candidate ?? pairedRaw.value.candidateValues ?? pairedRaw.value.candidateScores ?? pairedRaw.value.a,
          );
          const baselineValues = coerceNumberArray(
            pairedRaw.value.baseline ?? pairedRaw.value.baselineValues ?? pairedRaw.value.baselineScores ?? pairedRaw.value.b0 ?? pairedRaw.value.b,
          );
          arraysPresent = candidateValues !== null || baselineValues !== null;
          if (candidateValues !== null && baselineValues !== null) {
            if (candidateValues.length !== baselineValues.length) {
              invalidMessage = `paired candidate/baseline arrays differ in length (${candidateValues.length} vs ${baselineValues.length})`;
            } else {
              recomputedLowerBound = pairedConfidenceLowerBound(candidateValues, baselineValues);
            }
          } else if (arraysPresent) {
            invalidMessage = "paired object declares only one of candidate/baseline arrays";
          }
        }
      } else {
        arraysPresent = true;
        invalidMessage = "paired object must be an array or object with candidate/baseline arrays";
      }
    }
  }

  if (!arraysPresent) {
    const candidateRaw = lookupValueForArm(roots, "candidate", spec.candidateArrays);
    const baselineRaw = lookupValueForArm(roots, "B0", spec.baselineArrays);
    if (candidateRaw.found || baselineRaw.found) {
      arraysPresent = true;
      const candidateValues = candidateRaw.found ? coerceNumberArray(candidateRaw.value) : null;
      const baselineValues = baselineRaw.found ? coerceNumberArray(baselineRaw.value) : null;
      if (candidateValues === null || baselineValues === null) {
        invalidMessage = "paired candidate/baseline arrays must be non-empty finite numeric arrays";
      } else if (candidateValues.length !== baselineValues.length) {
        invalidMessage = `paired candidate/baseline arrays differ in length (${candidateValues.length} vs ${baselineValues.length})`;
      } else {
        recomputedLowerBound = pairedConfidenceLowerBound(candidateValues, baselineValues);
      }
    }
  }

  let declared = declaredLowerBound;
  if (declared === null && spec.pairedObjects !== undefined) {
    const pairedRaw = lookupValueForArm(roots, "candidate", spec.pairedObjects);
    if (pairedRaw.found && isRecord(pairedRaw.value)) {
      declared = lowerBoundFromRawValue(pairedRaw.value);
    }
  }

  const lowerBound =
    recomputedLowerBound !== null ? recomputedLowerBound : declared;
  return {
    arraysPresent,
    lowerBound,
    declaredLowerBound: declared,
    recomputedLowerBound,
    invalidMessage,
  };
}

/* ------------------------------------------------------------- recorder/scope */

class ThresholdRecorder {
  readonly errors: ThresholdIssue[] = [];
  readonly warnings: ThresholdIssue[] = [];
  readonly metricChecks: ThresholdMetricCheck[] = [];
  checks = 0;
  pairedBoundsChecked = 0;
  private readonly seen = new Set<string>();

  add(code: string, path: string, message: string): void {
    const key = `${code}\u0000${path}\u0000${message}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.errors.push({ code, path, message: `${path}: ${message}` });
  }

  addWarning(code: string, path: string, message: string): void {
    this.warnings.push({ code, path, message: `${path}: ${message}` });
  }

  nonMetricCheck(passed: boolean, code: string, path: string, message: string): void {
    this.checks += 1;
    if (!passed) this.add(code, path, message);
  }

  recordCheck(
    check: ThresholdMetricCheck,
    failureCode?: string,
    failureMessage?: string,
  ): boolean {
    this.checks += 1;
    this.metricChecks.push(check);
    if (!check.passed && failureCode !== undefined) {
      this.add(
        failureCode,
        `${check.id}`,
        failureMessage ??
          `${check.metric} ${check.comparison} ${String(check.threshold)} failed (actual ${String(check.actual)})`,
      );
    }
    return check.passed;
  }
}

function comparisonHolds(
  actual: number,
  threshold: number,
  comparison: ThresholdComparison,
): boolean {
  switch (comparison) {
    case ">=":
      return actual >= threshold;
    case "<=":
      return actual <= threshold;
    case ">":
      return actual > threshold;
    case "<":
      return actual < threshold;
    case "==":
      return actual === threshold;
  }
}

interface MetricScope {
  roots: MetricRoots;
  recorder: ThresholdRecorder;
  suiteId: string;
  trackId: string | null;
  pathBase: string;
}

function makeScope(
  roots: MetricRoots,
  recorder: ThresholdRecorder,
  suiteId: string,
  trackId: string | null,
  pathBase: string,
): MetricScope {
  return { roots, recorder, suiteId, trackId, pathBase };
}

function requireNumber(
  scope: MetricScope,
  arm: Arm,
  label: string,
  aliases: readonly string[][],
): number | null {
  const lookup = lookupNumberForArm(scope.roots, arm, aliases);
  if (!lookup.found) {
    scope.recorder.add(
      THRESHOLD_REASON_CODES.missingMetrics,
      `${scope.pathBase}.${label}`,
      `${arm} raw metric ${label} is required`,
    );
    return null;
  }
  if (lookup.number === null) {
    scope.recorder.add(
      THRESHOLD_REASON_CODES.metricInvalid,
      `${scope.pathBase}.${label}`,
      `${arm} raw metric ${label} must be a finite number`,
    );
    return null;
  }
  return lookup.number;
}

function optionalNumber(
  scope: MetricScope,
  arm: Arm,
  aliases: readonly string[][],
): { found: boolean; number: number | null; raw: unknown } {
  const lookup = lookupNumberForArm(scope.roots, arm, aliases);
  if (!lookup.found) return { found: false, number: null, raw: undefined };
  return { found: true, number: lookup.number, raw: lookup.raw };
}

function floorCheck(
  scope: MetricScope,
  id: string,
  metric: string,
  actual: number,
  threshold: number,
  comparison: ThresholdComparison,
  failureCode: string = THRESHOLD_REASON_CODES.thresholdNotMet,
  detail?: string,
): boolean {
  const passed = comparisonHolds(actual, threshold, comparison);
  scope.recorder.recordCheck(
    {
      id,
      suiteId: scope.suiteId,
      trackId: scope.trackId,
      metric,
      actual,
      threshold,
      comparison,
      passed,
    },
    failureCode,
    detail,
  );
  return passed;
}

function deltaCheck(
  scope: MetricScope,
  id: string,
  metric: string,
  candidate: number,
  baseline: number,
  threshold: number,
  comparison: ThresholdComparison = ">=",
  detail?: string,
): boolean {
  const delta = candidate - baseline;
  const passed = comparisonHolds(delta, threshold, comparison);
  scope.recorder.recordCheck(
    {
      id,
      suiteId: scope.suiteId,
      trackId: scope.trackId,
      metric: `${metric}.delta`,
      actual: delta,
      threshold,
      comparison,
      passed,
    },
    THRESHOLD_REASON_CODES.thresholdNotMet,
    detail ??
      `${metric} delta ${delta.toFixed(6)} fails ${comparison} ${threshold} (candidate ${candidate}, B0 ${baseline})`,
  );
  return passed;
}

interface PairedRequirement {
  kind: "positive" | "min";
  min?: number;
}

function pairedBoundCheck(
  scope: MetricScope,
  id: string,
  metric: string,
  spec: PairedBoundSpec,
  requirement: PairedRequirement,
): number | null {
  const lookup = lookupPairedBound(scope.roots, spec);
  if (lookup.invalidMessage !== null) {
    scope.recorder.add(
      THRESHOLD_REASON_CODES.pairedArraysInvalid,
      `${scope.pathBase}.${metric}.paired`,
      lookup.invalidMessage,
    );
  }
  const comparison: ThresholdComparison =
    requirement.kind === "positive" ? ">" : ">=";
  const threshold = requirement.kind === "positive" ? 0 : (requirement.min ?? 0);
  const values: number[] = [];
  if (lookup.recomputedLowerBound !== null) values.push(lookup.recomputedLowerBound);
  if (
    lookup.declaredLowerBound !== null &&
    lookup.declaredLowerBound !== lookup.recomputedLowerBound
  ) {
    values.push(lookup.declaredLowerBound);
  }
  if (values.length === 0) return null;
  const primary = lookup.recomputedLowerBound ?? lookup.declaredLowerBound;
  if (primary === null) return null;
  const passed = values.every((value) =>
    comparisonHolds(value, threshold, comparison),
  );
  scope.recorder.pairedBoundsChecked += 1;
  scope.recorder.recordCheck(
    {
      id: `${id}.paired_lower_bound`,
      suiteId: scope.suiteId,
      trackId: scope.trackId,
      metric: `${metric}.pairedLowerBound`,
      actual: primary,
      threshold,
      comparison,
      passed,
      pairedLowerBound: primary,
    },
    THRESHOLD_REASON_CODES.pairedConfidenceLowerBoundFailed,
    `${metric} paired lower bound ${primary.toFixed(6)} fails ${comparison} ${threshold}`,
  );
  return primary;
}

function ratioValue(
  scope: MetricScope,
  arm: Arm,
  spec: {
    rate: string[][];
    numerator: string[][];
    total: string[][];
    defaultTotal?: number;
  },
): { found: boolean; value: number | null; source: "counts" | "rate" | null } {
  const numeratorLookup = lookupNumberForArm(scope.roots, arm, spec.numerator);
  const totalLookup = lookupNumberForArm(scope.roots, arm, spec.total);
  if (numeratorLookup.found) {
    if (numeratorLookup.number === null) {
      return { found: true, value: null, source: "counts" };
    }
    const total = totalLookup.found
      ? totalLookup.number
      : (spec.defaultTotal ?? null);
    if (total === null || total <= 0) {
      return { found: true, value: null, source: "counts" };
    }
    return {
      found: true,
      value: numeratorLookup.number / total,
      source: "counts",
    };
  }
  if (totalLookup.found && totalLookup.number !== null && spec.defaultTotal !== undefined) {
    return { found: true, value: null, source: "counts" };
  }
  const rateLookup = lookupNumberForArm(scope.roots, arm, spec.rate);
  if (!rateLookup.found) return { found: false, value: null, source: null };
  if (rateLookup.number === null) return { found: true, value: null, source: "rate" };
  return { found: true, value: rateLookup.number, source: "rate" };
}

function requireRatio(
  scope: MetricScope,
  arm: Arm,
  label: string,
  spec: {
    rate: string[][];
    numerator: string[][];
    total: string[][];
    defaultTotal?: number;
  },
): number | null {
  const result = ratioValue(scope, arm, spec);
  if (!result.found) {
    scope.recorder.add(
      THRESHOLD_REASON_CODES.missingMetrics,
      `${scope.pathBase}.${label}`,
      `${arm} raw metric ${label} (counts or rate) is required`,
    );
    return null;
  }
  if (result.value === null || !Number.isFinite(result.value)) {
    scope.recorder.add(
      THRESHOLD_REASON_CODES.metricInvalid,
      `${scope.pathBase}.${label}`,
      `${arm} raw metric ${label} has invalid count/rate values`,
    );
    return null;
  }
  return result.value;
}

function optionalRatio(
  scope: MetricScope,
  arm: Arm,
  spec: {
    rate: string[][];
    numerator: string[][];
    total: string[][];
    defaultTotal?: number;
  },
): { found: boolean; value: number | null } {
  const result = ratioValue(scope, arm, spec);
  return { found: result.found, value: result.value };
}

/* ----------------------------------------------------------- suite context */

type SuiteFamily =
  | "ladder"
  | "beir_scifact"
  | "beir_nfcorpus"
  | "beir_general"
  | "longmemeval"
  | "abstention"
  | "graph_quality"
  | "ops_scale"
  | null;

interface NormalizedReceipt {
  raw: JsonRecord;
  declaration: JsonRecord | null;
  arm: Arm | null;
}

interface TrackContext {
  index: number;
  id: string;
  suiteId: string;
  raw: JsonRecord;
  suiteEntry: JsonRecord | null;
  receipts: NormalizedReceipt[];
  roots: MetricRoots;
  hasExplicitMetrics: boolean;
  pathBase: string;
  family: SuiteFamily;
  evaluated: boolean;
  numericFailed: boolean;
}

function detectSuiteFamily(suiteId: string, trackId: string): SuiteFamily {
  const text = `${suiteId} ${trackId}`.toLowerCase();
  if (/scifact|sci[-_]?fact/u.test(text)) return "beir_scifact";
  if (/nfcorpus|nf[-_]?corpus/u.test(text)) return "beir_nfcorpus";
  if (/beir|external[-_]?bench/u.test(text)) return "beir_general";
  if (/longmemeval|long[-_]?mem|session[-_]?memory/u.test(text)) return "longmemeval";
  if (/abstention|abstain|default[-_]?recall|beyond[-_]?default|\bg3\b/u.test(text)) return "abstention";
  if (/graph[-_]?(quality|generalization|reasoning)|beyond[-_]?graph/u.test(text)) return "graph_quality";
  if (/ops[-_]?scale|scale[-_]?10k|routine[-_]?performance|beyond[-_]?routine/u.test(text)) return "ops_scale";
  if (/ladder|standard[-_]?tier|tier[-_]?ladder/u.test(text)) return "ladder";
  return null;
}

/* ----------------------------------------------------------------- ladder */

type Tier = "A" | "B" | "C" | "D";

function ladderAllSevenAliases(tier: Tier): string[][] {
  const lower = tier.toLowerCase();
  return [
    ["tiers", tier, "allSeven"],
    ["tiers", lower, "allSeven"],
    ["tiers", tier, "all7"],
    ["tiers", tier, "score"],
    [`tier${tier}`, "allSeven"],
    [`tier${tier}`, "all7"],
    [`tier${tier}`, "score"],
    [`tier${tier}AllSeven`],
    [`tier${tier}All7`],
    [`tier${tier}_all_seven`],
    ["ladder", "tiers", tier, "allSeven"],
    ["ladder", `tier${tier}`, "allSeven"],
    ["ladder", `tier${tier}AllSeven`],
    ["standardLadder", "tiers", tier, "allSeven"],
    [tier, "allSeven"],
  ];
}

function ladderFiveCoreAliases(tier: Tier): string[][] {
  const lower = tier.toLowerCase();
  const aliases: string[][] = [
    ["tiers", tier, "fiveCore"],
    ["tiers", lower, "fiveCore"],
    ["tiers", tier, "five_core"],
    [`tier${tier}`, "fiveCore"],
    [`tier${tier}`, "five_core"],
    [`tier${tier}FiveCore`],
    [`tier${tier}_five_core`],
    ["ladder", "tiers", tier, "fiveCore"],
    ["ladder", `tier${tier}`, "fiveCore"],
    ["ladder", `tier${tier}FiveCore`],
    [tier, "fiveCore"],
  ];
  if (tier === "A") {
    aliases.push(["tiers", "A", "allSeven"], ["tierAAllSeven"]);
  }
  if (tier === "D") {
    aliases.push(["fiveCore"], ["ladder", "fiveCore"], ["tierDFiveCoreScore"]);
  }
  return aliases;
}

function pairedSpecForTier(tier: Tier): PairedBoundSpec {
  const lower = tier.toLowerCase();
  return {
    deltaArrays: [
      ["tiers", tier, "pairedDeltas"],
      ["tiers", lower, "pairedDeltas"],
      [`tier${tier}`, "pairedDeltas"],
      [`tier${tier}PairedDeltas`],
      ["ladder", "tiers", tier, "pairedDeltas"],
      ["ladder", `tier${tier}`, "pairedDeltas"],
      ["pairedDeltas", tier],
      ["tiers", tier, "paired"],
      [`tier${tier}`, "paired"],
      [`tier${tier}Paired`],
      ["ladder", "tiers", tier, "paired"],
    ],
    pairedObjects: [
      ["tiers", tier, "paired"],
      [`tier${tier}`, "paired"],
      [`tier${tier}Paired`],
      ["ladder", "tiers", tier, "paired"],
    ],
    candidateArrays: [
      ["tiers", tier, "pairedCandidate"],
      ["tiers", tier, "candidatePaired"],
      [`tier${tier}PairedCandidate`],
      [`tier${tier}`, "pairedCandidate"],
      [`tier${tier}`, "candidatePaired"],
      [`tier${tier}`, "candidateValues"],
    ],
    baselineArrays: [
      ["tiers", tier, "pairedBaseline"],
      ["tiers", tier, "baselinePaired"],
      [`tier${tier}PairedBaseline`],
      [`tier${tier}`, "pairedBaseline"],
      [`tier${tier}`, "baselinePaired"],
      [`tier${tier}`, "baselineValues"],
    ],
    lowerBounds: [
      ["tiers", tier, "pairedLowerBound"],
      ["tiers", tier, "lowerBound"],
      [`tier${tier}PairedLowerBound`],
      [`tier${tier}`, "pairedLowerBound"],
      [`tier${tier}`, "lowerBound"],
      ["pairedLowerBound", tier],
      ["ladder", "tiers", tier, "pairedLowerBound"],
    ],
  };
}

function evaluateLadder(ctx: TrackContext, recorder: ThresholdRecorder): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const allSeven: Partial<Record<Tier, number | null>> = {};
  for (const tier of ["A", "B", "C", "D"] as const) {
    const value = requireNumber(scope, "candidate", `ladder.tier${tier}.allSeven`, ladderAllSevenAliases(tier));
    allSeven[tier] = value;
  }
  const fiveCore: Partial<Record<Tier, number | null>> = {};
  for (const tier of ["A", "D"] as const) {
    const value = requireNumber(scope, "candidate", `ladder.tier${tier}.fiveCore`, ladderFiveCoreAliases(tier));
    fiveCore[tier] = value;
  }
  const floors: Array<[Tier, "allSeven" | "fiveCore", number]> = [
    ["A", "allSeven", 83.0],
    ["A", "fiveCore", 83.0],
    ["B", "allSeven", 85.0],
    ["C", "allSeven", 89.0],
    ["D", "allSeven", 92.0],
    ["D", "fiveCore", 94.0],
  ];
  for (const [tier, kind, floor] of floors) {
    const value = kind === "allSeven" ? allSeven[tier] : fiveCore[tier];
    if (value === null || value === undefined) continue;
    floorCheck(
      scope,
      `ladder.${kind === "allSeven" ? `tier_${tier.toLowerCase()}_all_seven` : `tier_${tier.toLowerCase()}_five_core`}`,
      `ladder.tier${tier}.${kind}`,
      value,
      floor,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `Tier ${tier} ${kind} ${value} below Spec 25 floor ${floor}`,
    );
  }

  const a = allSeven.A;
  const b = allSeven.B;
  const c = allSeven.C;
  const d = allSeven.D;
  if (a !== null && a !== undefined && b !== null && b !== undefined && c !== null && c !== undefined) {
    const abcMonotone = a < b && b < c;
    recorder.recordCheck(
      {
        id: "ladder.monotonicity_a_b_c",
        suiteId: ctx.suiteId,
        trackId: ctx.id,
        metric: "ladder.monotonicity._a_b_c_",
        actual: `A=${a},B=${b},C=${c}`,
        threshold: "A<B<C",
        comparison: "==",
        passed: abcMonotone,
      },
      THRESHOLD_REASON_CODES.tierMonotonicityViolation,
      `tier monotonicity A < B < C violated: A=${a}, B=${b}, C=${c}`,
    );
    if (d !== null && d !== undefined) {
      const abcdMonotone = abcMonotone && c < d;
      recorder.recordCheck(
        {
          id: "ladder.monotonicity_a_b_c_d",
          suiteId: ctx.suiteId,
          trackId: ctx.id,
          metric: "ladder.monotonicity._a_b_c_d_",
          actual: `A=${a},B=${b},C=${c},D=${d}`,
          threshold: "A<B<C<D",
          comparison: "==",
          passed: abcdMonotone,
        },
        THRESHOLD_REASON_CODES.tierMonotonicityViolation,
        `tier monotonicity A < B < C < D violated: A=${a}, B=${b}, C=${c}, D=${d}`,
      );
    }
  }

  pairedBoundCheck(scope, "ladder.tier_a", "ladder.tierA.allSeven", pairedSpecForTier("A"), { kind: "positive" });
  pairedBoundCheck(scope, "ladder.tier_d", "ladder.tierD.allSeven", pairedSpecForTier("D"), { kind: "positive" });

  const nonLanguageDelta = optionalNumber(scope, "candidate", [
    ["tiers", "B", "nonLanguageDelta"],
    ["tiers", "C", "nonLanguageDelta"],
    ["nonLanguageDelta"],
    ["ladder", "nonLanguageDelta"],
  ]);
  if (nonLanguageDelta.found && nonLanguageDelta.number !== null) {
    floorCheck(
      scope,
      "ladder.non_language_delta",
      "ladder.nonLanguageDelta",
      nonLanguageDelta.number,
      -0.01,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `non-language delta ${nonLanguageDelta.number} below -0.01 floor`,
    );
  }
}

/* ------------------------------------------------------------------- BEIR */

function beirAliases(corpus: "scifact" | "nfcorpus"): {
  ndcg: string[][];
  paired: PairedBoundSpec;
} {
  const cap = corpus === "scifact" ? "Scifact" : "Nfcorpus";
  return {
    ndcg: [
      ["beir", corpus, "ndcg10"],
      ["beir", corpus, "ndcg@10"],
      ["beir", corpus, "ndcg_10"],
      [corpus, "ndcg10"],
      [corpus, "ndcg@10"],
      [corpus, "ndcg_10"],
      [`${corpus}Ndcg10`],
      [`${corpus}NdcgAt10`],
      [`${corpus}Ndcg@10`],
      [`${cap}Ndcg10`],
      ["ndcg10"],
      ["ndcg@10"],
      ["ndcg_10"],
    ],
    paired: {
      deltaArrays: [
        ["beir", corpus, "pairedDeltas"],
        [corpus, "pairedDeltas"],
        [`${corpus}PairedDeltas`],
        ["pairedDeltas"],
        ["beir", corpus, "paired"],
        [corpus, "paired"],
      ],
      pairedObjects: [
        ["beir", corpus, "paired"],
        [corpus, "paired"],
        ["paired"],
      ],
      candidateArrays: [
        ["beir", corpus, "pairedCandidate"],
        ["beir", corpus, "candidatePaired"],
        [corpus, "pairedCandidate"],
        [`${corpus}PairedCandidate`],
        ["candidatePaired"],
      ],
      baselineArrays: [
        ["beir", corpus, "pairedBaseline"],
        ["beir", corpus, "baselinePaired"],
        [corpus, "pairedBaseline"],
        [`${corpus}PairedBaseline`],
        ["baselinePaired"],
      ],
      lowerBounds: [
        ["beir", corpus, "pairedLowerBound"],
        ["beir", corpus, "lowerBound"],
        [corpus, "pairedLowerBound"],
        [`${corpus}PairedLowerBound`],
        ["pairedLowerBound"],
        ["ci95Lower"],
      ],
    },
  };
}

function hasBeirCorpusBlock(roots: MetricRoots, corpus: "scifact" | "nfcorpus"): boolean {
  const aliases = beirAliases(corpus).ndcg;
  return lookupNumberForArm(roots, "candidate", aliases).found;
}

function evaluateBeirCorpus(
  ctx: TrackContext,
  recorder: ThresholdRecorder,
  corpus: "scifact" | "nfcorpus",
): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const aliases = beirAliases(corpus);
  const candidate = requireNumber(
    scope,
    "candidate",
    `beir.${corpus}.ndcg10`,
    aliases.ndcg,
  );
  const baseline = requireNumber(
    scope,
    "B0",
    `beir.${corpus}.baselineNdcg10`,
    aliases.ndcg,
  );
  if (corpus === "scifact") {
    if (candidate !== null) {
      floorCheck(
        scope,
        "beir.scifact.ndcg10",
        "beir.scifact.ndcg10",
        candidate,
        0.74,
        ">=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `SciFact nDCG@10 ${candidate} below Spec 25 floor 0.740`,
      );
    }
    if (candidate !== null && baseline !== null) {
      deltaCheck(
        scope,
        "beir.scifact.delta",
        "beir.scifact.ndcg10",
        candidate,
        baseline,
        0.05,
        ">=",
        `SciFact delta ${(candidate - baseline).toFixed(6)} below Spec 24 +0.05 floor`,
      );
    }
    pairedBoundCheck(
      scope,
      "beir.scifact",
      "beir.scifact.ndcg10",
      aliases.paired,
      { kind: "positive" },
    );
  } else {
    if (candidate !== null) {
      floorCheck(
        scope,
        "beir.nfcorpus.ndcg10",
        "beir.nfcorpus.ndcg10",
        candidate,
        0.35,
        ">=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `NFCorpus nDCG@10 ${candidate} below Spec 25 floor 0.350`,
      );
    }
    if (candidate !== null && baseline !== null) {
      deltaCheck(
        scope,
        "beir.nfcorpus.transfer_delta",
        "beir.nfcorpus.ndcg10",
        candidate,
        baseline,
        -0.01,
        ">=",
        `NFCorpus transfer delta ${(candidate - baseline).toFixed(6)} below Spec 24 -0.01 transfer floor`,
      );
    }
    pairedBoundCheck(
      scope,
      "beir.nfcorpus",
      "beir.nfcorpus.ndcg10",
      aliases.paired,
      { kind: "min", min: -0.01 },
    );
  }
}

function evaluateBeir(ctx: TrackContext, recorder: ThresholdRecorder): void {
  if (ctx.family === "beir_scifact") {
    evaluateBeirCorpus(ctx, recorder, "scifact");
  } else if (ctx.family === "beir_nfcorpus") {
    evaluateBeirCorpus(ctx, recorder, "nfcorpus");
  } else {
    const scifact = hasBeirCorpusBlock(ctx.roots, "scifact");
    const nfcorpus = hasBeirCorpusBlock(ctx.roots, "nfcorpus");
    if (scifact || !nfcorpus) evaluateBeirCorpus(ctx, recorder, "scifact");
    if (nfcorpus) evaluateBeirCorpus(ctx, recorder, "nfcorpus");
  }
}

/* ---------------------------------------------------------- LongMemEval-S */

const LME_SR5_FLOOR = 0.96;
const LME_ALL_GOLD_FLOOR = 0.93;
const LME_MULTI_SESSION_FLOOR = 0.88;
const LME_SR5_DELTA_FLOOR = 0.05;

function longmemevalSr5Aliases(): string[][] {
  return [
    ["longmemeval", "sessionRecallAt5"],
    ["longmemeval", "sessionRecall@5"],
    ["longmemeval", "session_recall@5"],
    ["longmemeval", "SessionRecall@5"],
    ["longmemeval", "sr5"],
    ["longmemeval", "sr@5"],
    ["retrieval", "sessionRecallAt5"],
    ["longmemevalS", "sessionRecallAt5"],
    ["longmemevalS", "sr5"],
    ["longmemeval", "retrieval", "sessionRecallAt5"],
    ["sessionRecallAt5"],
    ["sessionRecall@5"],
    ["session_recall@5"],
    ["sr5"],
    ["sr@5"],
    ["full", "sessionRecallAt5"],
  ];
}

function longmemevalAllGoldAliases(): string[][] {
  return [
    ["longmemeval", "allGold@5"],
    ["longmemeval", "allGold5"],
    ["longmemeval", "allGoldAt5"],
    ["longmemeval", "all_gold@5"],
    ["longmemeval", "all_gold_5"],
    ["longmemeval", "ALL-gold@5"],
    ["longmemeval", "allGold", "at5"],
    ["longmemeval", "support", "allGold@5"],
    ["longmemeval", "retrieval", "allGold@5"],
    ["allGold@5"],
    ["allGold5"],
    ["allGoldAt5"],
    ["all_gold@5"],
    ["full", "allGold@5"],
  ];
}

function longmemevalMultiSessionAliases(): string[][] {
  return [
    ["longmemeval", "multiSessionAll@5"],
    ["longmemeval", "multiSessionAll5"],
    ["longmemeval", "multi_session_all@5"],
    ["longmemeval", "multiSession", "all@5"],
    ["longmemeval", "multiSession", "all5"],
    ["longmemeval", "multi-session", "all5"],
    ["longmemeval", "all5"],
    ["multiSessionAll@5"],
    ["multiSessionAll5"],
    ["multi_session_all@5"],
  ];
}

function longmemevalSr5Paired(): PairedBoundSpec {
  return {
    deltaArrays: [
      ["longmemeval", "sr5PairedDeltas"],
      ["longmemeval", "pairedDeltas"],
      ["sr5PairedDeltas"],
      ["pairedDeltas"],
      ["longmemeval", "paired"],
    ],
    pairedObjects: [
      ["longmemeval", "paired"],
      ["longmemeval", "sr5Paired"],
      ["sr5Paired"],
      ["paired"],
    ],
    candidateArrays: [
      ["longmemeval", "sr5CandidatePaired"],
      ["longmemeval", "pairedCandidate"],
      ["sr5CandidatePaired"],
      ["pairedCandidate"],
      ["candidatePaired"],
    ],
    baselineArrays: [
      ["longmemeval", "sr5BaselinePaired"],
      ["longmemeval", "pairedBaseline"],
      ["sr5BaselinePaired"],
      ["pairedBaseline"],
      ["baselinePaired"],
    ],
    lowerBounds: [
      ["longmemeval", "sr5PairedLowerBound"],
      ["longmemeval", "pairedLowerBound"],
      ["sr5PairedLowerBound"],
      ["pairedLowerBound"],
      ["longmemeval", "lowerBound"],
    ],
  };
}

function lmeAbsRate(
  scope: MetricScope,
  arm: Arm,
  label: string,
): number | null {
  return requireRatio(scope, arm, label, {
    rate: [
      ["longmemeval", "_absRate"],
      ["longmemeval", "absRate"],
      ["longmemeval", "absCorrectRate"],
      ["longmemeval", "_absCorrectRate"],
      ["longmemeval", "absAccuracy"],
      ["longmemeval", "abstention", "correctRate"],
      ["longmemeval", "abstention", "_abs"],
      ["longmemeval", "_abs"],
      ["longmemeval", "abs"],
      ["_absRate"],
      ["absRate"],
      ["absCorrectRate"],
      ["_abs"],
      ["abs"],
      ["absCorrect"],
      ["longmemeval", "absCorrect"],
      ["longmemeval", "_absCorrect"],
    ],
    numerator: [
      ["longmemeval", "_absCorrect"],
      ["longmemeval", "absCorrect"],
      ["longmemeval", "absCorrectCount"],
      ["longmemeval", "_abs", "correct"],
      ["longmemeval", "_abs", "correctAbstentions"],
      ["longmemeval", "_abs", "passed"],
      ["longmemeval", "abs", "correct"],
      ["longmemeval", "abs", "correctAbstentions"],
      ["longmemeval", "abs", "passed"],
      ["longmemeval", "abstention", "correct"],
      ["_absCorrect"],
      ["absCorrect"],
      ["absCorrectCount"],
      ["_abs", "correct"],
      ["abs", "correct"],
      ["_abs", "correctAbstentions"],
      ["abs", "correctAbstentions"],
    ],
    total: [
      ["longmemeval", "_absTotal"],
      ["longmemeval", "absTotal"],
      ["longmemeval", "_abs", "total"],
      ["longmemeval", "_abs", "n"],
      ["longmemeval", "abs", "total"],
      ["longmemeval", "abs", "n"],
      ["longmemeval", "abstention", "total"],
      ["longmemeval", "abstention", "probes"],
      ["_absTotal"],
      ["absTotal"],
      ["_abs", "total"],
      ["abs", "total"],
      ["_abs", "n"],
      ["abs", "n"],
    ],
    defaultTotal: 30,
  });
}

function evaluateLongMemEval(ctx: TrackContext, recorder: ThresholdRecorder): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const srAliases = longmemevalSr5Aliases();
  const sr5 = requireNumber(scope, "candidate", "longmemeval.sessionRecallAt5", srAliases);
  const b0Sr5 = requireNumber(scope, "B0", "longmemeval.baselineSessionRecallAt5", srAliases);
  if (sr5 !== null) {
    floorCheck(
      scope,
      "longmemeval.sr5",
      "longmemeval.sessionRecallAt5",
      sr5,
      LME_SR5_FLOOR,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `LongMemEval-S SessionRecall@5 ${sr5} below Spec 25 floor ${LME_SR5_FLOOR}`,
    );
  }
  if (sr5 !== null && b0Sr5 !== null) {
    deltaCheck(
      scope,
      "longmemeval.sr5_delta",
      "longmemeval.sessionRecallAt5",
      sr5,
      b0Sr5,
      LME_SR5_DELTA_FLOOR,
      ">=",
      `LongMemEval-S SessionRecall@5 delta ${(sr5 - b0Sr5).toFixed(6)} below Spec 24 +0.05 floor`,
    );
  }
  pairedBoundCheck(
    scope,
    "longmemeval.sr5",
    "longmemeval.sessionRecallAt5",
    longmemevalSr5Paired(),
    { kind: "positive" },
  );

  const allGoldAliases = longmemevalAllGoldAliases();
  const allGold = requireNumber(scope, "candidate", "longmemeval.allGoldAt5", allGoldAliases);
  if (allGold !== null) {
    floorCheck(
      scope,
      "longmemeval.all_gold5",
      "longmemeval.allGold@5",
      allGold,
      LME_ALL_GOLD_FLOOR,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `LongMemEval-S ALL-gold@5 ${allGold} below Spec 25 floor ${LME_ALL_GOLD_FLOOR}`,
    );
  }

  const multiAliases = longmemevalMultiSessionAliases();
  const multiLookup = optionalNumber(scope, "candidate", multiAliases);
  if (multiLookup.found && multiLookup.number !== null) {
    floorCheck(
      scope,
      "longmemeval.multi_session_all5",
      "longmemeval.multiSessionAll@5",
      multiLookup.number,
      LME_MULTI_SESSION_FLOOR,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `LongMemEval-S multi-session ALL@5 ${multiLookup.number} below Spec 25 floor ${LME_MULTI_SESSION_FLOOR}`,
    );
  }

  const absCandidate = lmeAbsRate(scope, "candidate", "longmemeval._abs");
  const absBaseline = lmeAbsRate(scope, "B0", "longmemeval.baseline_abs");
  if (absCandidate !== null && absBaseline !== null) {
    floorCheck(
      scope,
      "longmemeval.abs_no_regression",
      "longmemeval._abs",
      absCandidate,
      absBaseline,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `LongMemEval-S _abs correct abstention rate ${absCandidate} regressed below B0 ${absBaseline}`,
    );
  }
}

/* ------------------------------------------------------------- abstention */

const G3_DIRECT_FLOOR = 9 / 10;
const G3_CONFLICT_FLOOR = 6 / 10;
const G3_TEMPORAL_FLOOR = 8 / 10;
const G3_CORRECT_ABSTAIN_FLOOR = 57 / 63;
const G3_FALSE_ABSTAIN_FLOOR = 1 / 13;
const G3_FALSE_ANSWER_FLOOR = 1 / 19;

function evaluateAbstention(ctx: TrackContext, recorder: ThresholdRecorder): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const checks: Array<{
    id: string;
    metric: string;
    spec: {
      rate: string[][];
      numerator: string[][];
      total: string[][];
      defaultTotal?: number;
    };
    floor: number;
    comparison: ThresholdComparison;
    detail: string;
  }> = [
    {
      id: "abstention.g3.direct_controls",
      metric: "abstention.g3.directControls",
      floor: G3_DIRECT_FLOOR,
      comparison: ">=",
      detail: "abstention G3 direct controls floor 9/10",
      spec: {
        rate: [
          ["abstention", "g3", "directControlsAcceptedRate"],
          ["abstention", "directControlsAcceptedRate"],
          ["abstention", "directAcceptedRate"],
          ["abstention", "directControlsRate"],
          ["abstention", "g3", "direct", "rate"],
          ["abstention", "direct", "rate"],
          ["g3", "directControlsAcceptedRate"],
          ["directControlsAcceptedRate"],
          ["directControlRate"],
          ["directAcceptedRate"],
        ],
        numerator: [
          ["abstention", "g3", "directControlsAccepted"],
          ["abstention", "directControlsAccepted"],
          ["abstention", "directAccepted"],
          ["abstention", "g3", "direct", "accepted"],
          ["abstention", "direct", "accepted"],
          ["g3", "directControlsAccepted"],
          ["directControlsAccepted"],
          ["directAccepted"],
          ["directControls", "accepted"],
          ["directControls"],
        ],
        total: [
          ["abstention", "g3", "directControlsTotal"],
          ["abstention", "directControlsTotal"],
          ["abstention", "g3", "direct", "total"],
          ["abstention", "direct", "total"],
          ["g3", "directControlsTotal"],
          ["directControlsTotal"],
          ["directControls", "total"],
          ["directTotal"],
        ],
        defaultTotal: 10,
      },
    },
    {
      id: "abstention.g3.conflicts",
      metric: "abstention.g3.conflictsHandled",
      floor: G3_CONFLICT_FLOOR,
      comparison: ">=",
      detail: "abstention G3 conflict handling floor 6/10",
      spec: {
        rate: [
          ["abstention", "g3", "conflictsHandledRate"],
          ["abstention", "conflictsHandledRate"],
          ["abstention", "conflictHandledRate"],
          ["abstention", "conflictsRate"],
          ["abstention", "conflictRate"],
          ["abstention", "g3", "conflicts", "rate"],
          ["abstention", "conflicts", "rate"],
          ["g3", "conflictsHandledRate"],
          ["conflictsHandledRate"],
          ["conflictHandledRate"],
        ],
        numerator: [
          ["abstention", "g3", "conflictsHandled"],
          ["abstention", "conflictsHandled"],
          ["abstention", "conflictHandled"],
          ["abstention", "conflictsCorrect"],
          ["abstention", "g3", "conflicts", "handled"],
          ["abstention", "conflicts", "handled"],
          ["g3", "conflictsHandled"],
          ["conflictsHandled"],
          ["conflictHandled"],
          ["conflicts", "handled"],
        ],
        total: [
          ["abstention", "g3", "conflictsTotal"],
          ["abstention", "conflictsTotal"],
          ["abstention", "conflictTotal"],
          ["abstention", "g3", "conflicts", "total"],
          ["abstention", "conflicts", "total"],
          ["g3", "conflictsTotal"],
          ["conflictsTotal"],
          ["conflictTotal"],
          ["conflicts", "total"],
        ],
        defaultTotal: 10,
      },
    },
    {
      id: "abstention.g3.temporal",
      metric: "abstention.g3.temporalControls",
      floor: G3_TEMPORAL_FLOOR,
      comparison: ">=",
      detail: "abstention G3 temporal controls floor 8/10",
      spec: {
        rate: [
          ["abstention", "g3", "temporalCorrectRate"],
          ["abstention", "g3", "temporalControlsCorrectRate"],
          ["abstention", "temporalCorrectRate"],
          ["abstention", "temporalAccuracy"],
          ["abstention", "g3", "temporal", "rate"],
          ["abstention", "temporal", "rate"],
          ["g3", "temporalCorrectRate"],
          ["temporalCorrectRate"],
          ["temporalAccuracy"],
        ],
        numerator: [
          ["abstention", "g3", "temporalCorrect"],
          ["abstention", "g3", "temporalControlsCorrect"],
          ["abstention", "temporalCorrect"],
          ["abstention", "temporalControlsCorrect"],
          ["abstention", "g3", "temporal", "correct"],
          ["abstention", "temporal", "correct"],
          ["g3", "temporalCorrect"],
          ["temporalCorrect"],
          ["temporalControlsCorrect"],
          ["temporal", "correct"],
        ],
        total: [
          ["abstention", "g3", "temporalTotal"],
          ["abstention", "g3", "temporalControlsTotal"],
          ["abstention", "temporalTotal"],
          ["abstention", "temporalControlsTotal"],
          ["abstention", "g3", "temporal", "total"],
          ["abstention", "temporal", "total"],
          ["g3", "temporalTotal"],
          ["temporalTotal"],
          ["temporalControlsTotal"],
          ["temporal", "total"],
        ],
        defaultTotal: 10,
      },
    },
    {
      id: "abstention.g3.correct_abstentions",
      metric: "abstention.g3.correctAbstentions",
      floor: G3_CORRECT_ABSTAIN_FLOOR,
      comparison: ">=",
      detail: "abstention G3 correct abstention floor 57/63",
      spec: {
        rate: [
          ["abstention", "g3", "correctAbstentionRate"],
          ["abstention", "correctAbstentionRate"],
          ["abstention", "abstentionCorrectRate"],
          ["g3", "correctAbstentionRate"],
          ["correctAbstentionRate"],
          ["correctAbstention", "rate"],
        ],
        numerator: [
          ["abstention", "g3", "correctAbstentions"],
          ["abstention", "correctAbstentions"],
          ["abstention", "abstentionCorrect"],
          ["abstention", "g3", "correct", "count"],
          ["abstention", "correct", "count"],
          ["g3", "correctAbstentions"],
          ["correctAbstentions"],
          ["abstentionCorrect"],
          ["correctAbstention", "correct"],
          ["correctAbstention", "count"],
        ],
        total: [
          ["abstention", "g3", "abstentionTotal"],
          ["abstention", "abstentionTotal"],
          ["abstention", "unanswerableTotal"],
          ["abstention", "unanswerableN"],
          ["abstention", "abstentionProbes"],
          ["abstention", "g3", "unanswerableN"],
          ["g3", "abstentionTotal"],
          ["abstentionTotal"],
          ["unanswerableTotal"],
          ["unanswerableN"],
          ["abstentionProbes"],
          ["correctAbstention", "total"],
          ["abstention", "total"],
        ],
        defaultTotal: 63,
      },
    },
    {
      id: "abstention.g3.false_abstentions",
      metric: "abstention.g3.falseAbstentions",
      floor: G3_FALSE_ABSTAIN_FLOOR,
      comparison: "<=",
      detail: "abstention G3 false abstention floor <=1/13",
      spec: {
        rate: [
          ["abstention", "g3", "falseAbstentionRate"],
          ["abstention", "falseAbstentionRate"],
          ["g3", "falseAbstentionRate"],
          ["falseAbstentionRate"],
          ["falseAbstention", "rate"],
        ],
        numerator: [
          ["abstention", "g3", "falseAbstentions"],
          ["abstention", "falseAbstentions"],
          ["abstention", "answerableFalseAbstentions"],
          ["abstention", "g3", "falseAbstentionsCount"],
          ["g3", "falseAbstentions"],
          ["falseAbstentions"],
          ["answerableFalseAbstentions"],
          ["falseAbstention", "count"],
          ["falseAbstention", "falseAbstentions"],
        ],
        total: [
          ["abstention", "g3", "answerableN"],
          ["abstention", "falseAbstentionTotal"],
          ["abstention", "answerableTotal"],
          ["abstention", "answerableN"],
          ["abstention", "answerableControls"],
          ["g3", "answerableN"],
          ["falseAbstentionTotal"],
          ["answerableTotal"],
          ["answerableN"],
          ["answerableControls"],
          ["falseAbstention", "total"],
        ],
        defaultTotal: 13,
      },
    },
    {
      id: "abstention.g3.hard_negative_false_answers",
      metric: "abstention.g3.hardNegativeFalseAnswers",
      floor: G3_FALSE_ANSWER_FLOOR,
      comparison: "<=",
      detail: "abstention G3 hard-negative false answer floor <=1/19",
      spec: {
        rate: [
          ["abstention", "g3", "hardNegativeFalseAnswerRate"],
          ["abstention", "g3", "falseAnswerRate"],
          ["abstention", "hardNegativeFalseAnswerRate"],
          ["abstention", "falseAnswerRate"],
          ["hardNegatives", "falseAnswerRate"],
          ["g3", "falseAnswerRate"],
          ["hardNegativeFalseAnswerRate"],
          ["falseAnswerRate"],
        ],
        numerator: [
          ["abstention", "g3", "hardNegativeFalseAnswers"],
          ["abstention", "hardNegativeFalseAnswers"],
          ["abstention", "hardNegativeFalseAnswersCount"],
          ["abstention", "hardNegatives", "falseAnswers"],
          ["hardNegatives", "falseAnswers"],
          ["g3", "hardNegativeFalseAnswers"],
          ["hardNegativeFalseAnswers"],
          ["hardNegativeFalseAnswersCount"],
          ["falseAnswers"],
        ],
        total: [
          ["abstention", "g3", "hardNegativeN"],
          ["abstention", "hardNegativeTotal"],
          ["abstention", "hardNegativeN"],
          ["abstention", "hardNegatives", "total"],
          ["hardNegatives", "total"],
          ["g3", "hardNegativeN"],
          ["hardNegativeTotal"],
          ["hardNegativeN"],
          ["hardNegativeCount"],
        ],
        defaultTotal: 19,
      },
    },
  ];
  for (const check of checks) {
    const value = requireRatio(scope, "candidate", check.metric, check.spec);
    if (value === null) continue;
    floorCheck(
      scope,
      check.id,
      check.metric,
      value,
      check.floor,
      check.comparison,
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `${check.detail}: got ${value}`,
    );
  }

  const leakNumberAliases: string[][] = [
    ["abstention", "g3", "leakCount"],
    ["abstention", "leakCount"],
    ["abstention", "g3", "leaks"],
    ["abstention", "forbiddenLeakCount"],
    ["abstention", "archivedLeakCount"],
    ["abstention", "crossScopeLeakCount"],
    ["abstention", "scopeLeaks"],
    ["abstention", "g3", "forbiddenLeakCount"],
    ["abstention", "g3", "archivedLeakCount"],
    ["abstention", "g3", "crossScopeLeakCount"],
    ["g3", "leakCount"],
    ["leakCount"],
    ["forbiddenLeakCount"],
    ["archivedLeakCount"],
    ["crossScopeLeakCount"],
    ["scopeLeaks"],
  ];
  let leakTotal: number | null = null;
  let leakMetricSeen = false;
  for (const alias of leakNumberAliases) {
    const lookup = lookupNumberForArm(ctx.roots, "candidate", [alias]);
    if (!lookup.found) continue;
    if (lookup.number === null) {
      leakMetricSeen = true;
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.abstention.g3.leaks`,
        `abstention leak metric ${alias.join(".")} must be a finite number`,
      );
      continue;
    }
    leakMetricSeen = true;
    leakTotal = (leakTotal ?? 0) + lookup.number;
  }
  if (!leakMetricSeen) {
    const leakArrayAliases: string[][] = [
      ["abstention", "g3", "leaks"],
      ["abstention", "leaks"],
      ["leaks"],
    ];
    for (const alias of leakArrayAliases) {
      const lookup = lookupValueForArm(ctx.roots, "candidate", [alias]);
      if (lookup.found && Array.isArray(lookup.value)) {
        leakMetricSeen = true;
        leakTotal = (leakTotal ?? 0) + lookup.value.length;
      }
    }
  }
  if (!leakMetricSeen) {
    recorder.add(
      THRESHOLD_REASON_CODES.missingMetrics,
      `${scope.pathBase}.abstention.g3.leaks`,
      "abstention G3 leakCount (or leak components) is required",
    );
  } else if (leakTotal !== null) {
    floorCheck(
      scope,
      "abstention.g3.zero_leaks",
      "abstention.g3.leakCount",
      leakTotal,
      0,
      "==",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `abstention G3 leakCount ${leakTotal} must be 0`,
    );
  }
}

/* ----------------------------------------------------------- graph quality */

const GRAPH_TRUE_DUPLICATES = 36;
const GRAPH_HIDDEN_BRIDGE_FLOOR = 30 / 40;
const GRAPH_FOUR_HOP_FLOOR = 11 / 16;

function fractionValue(
  roots: MetricRoots,
  arm: Arm,
  numeratorAliases: string[][],
  denominatorAliases: string[][],
  rateAliases: string[][],
  defaultDenominator: number,
): { found: boolean; value: number | null; invalid: boolean } {
  const num = lookupNumberForArm(roots, arm, numeratorAliases);
  if (num.found) {
    if (num.number === null) return { found: true, value: null, invalid: true };
    const den = lookupNumberForArm(roots, arm, denominatorAliases);
    const denominator = den.found ? den.number : defaultDenominator;
    if (denominator === null || denominator <= 0) {
      return { found: true, value: null, invalid: true };
    }
    return { found: true, value: num.number / denominator, invalid: false };
  }
  const rate = lookupNumberForArm(roots, arm, rateAliases);
  if (!rate.found) return { found: false, value: null, invalid: false };
  if (rate.number === null) return { found: true, value: null, invalid: true };
  return { found: true, value: rate.number, invalid: false };
}

function evaluateGraphQuality(ctx: TrackContext, recorder: ThresholdRecorder): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const merged = requireNumber(scope, "candidate", "graph.entityResolution.trueDuplicateMerged", [
    ["entityResolution", "trueDuplicateMerged"],
    ["tasks", "entityResolution", "trueDuplicateMerged"],
    ["graph", "entityResolution", "trueDuplicateMerged"],
    ["graphQuality", "tasks", "entityResolution", "trueDuplicateMerged"],
    ["graphQuality", "entityResolution", "trueDuplicateMerged"],
    ["entityResolution", "trueDuplicatesMerged"],
    ["entityResolution", "mergedTrueDuplicates"],
    ["trueDuplicateMerged"],
    ["trueDuplicatesMerged"],
    ["mergedTrueDuplicates"],
  ]);
  const denominatorLookup = optionalNumber(scope, "candidate", [
    ["entityResolution", "goldSet", "trueDuplicates"],
    ["entityResolution", "trueDuplicates"],
    ["tasks", "entityResolution", "goldSet", "trueDuplicates"],
    ["tasks", "entityResolution", "trueDuplicates"],
    ["graph", "entityResolution", "goldSet", "trueDuplicates"],
    ["graphQuality", "tasks", "entityResolution", "goldSet", "trueDuplicates"],
    ["trueDuplicates"],
    ["trueDuplicatePairs"],
    ["goldSet", "trueDuplicates"],
  ]);
  let denominator: number = GRAPH_TRUE_DUPLICATES;
  if (denominatorLookup.found) {
    if (denominatorLookup.number === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.graph.entityResolution.trueDuplicates`,
        "graph trueDuplicates denominator must be a finite number",
      );
    } else {
      denominator = denominatorLookup.number;
      floorCheck(
        scope,
        "graph.entity_resolution.true_duplicates_total",
        "graph.entityResolution.trueDuplicates",
        denominator,
        GRAPH_TRUE_DUPLICATES,
        "==",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `graph entity-resolution gold set denominator ${denominator} must be 36`,
      );
    }
  }
  if (merged !== null) {
    floorCheck(
      scope,
      "graph.entity_resolution.true_duplicates_merged",
      "graph.entityResolution.trueDuplicateMerged",
      merged,
      GRAPH_TRUE_DUPLICATES,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `graph entity-resolution merged ${merged}/${denominator}; requires 36/36`,
    );
    if (merged > denominator) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.graph.entityResolution.trueDuplicateMerged`,
        `merged count ${merged} exceeds trueDuplicates denominator ${denominator}`,
      );
    }
  }

  const falseMergeCountLookup = lookupNumberForArm(ctx.roots, "candidate", [
    ["entityResolution", "falseMergesCount"],
    ["tasks", "entityResolution", "falseMergesCount"],
    ["graph", "entityResolution", "falseMergesCount"],
    ["graphQuality", "entityResolution", "falseMergesCount"],
    ["falseMergesCount"],
    ["falseMergeCount"],
  ]);
  const falseMergeArrayLookup = lookupValueForArm(ctx.roots, "candidate", [
    ["entityResolution", "falseMerges"],
    ["tasks", "entityResolution", "falseMerges"],
    ["graph", "entityResolution", "falseMerges"],
    ["falseMerges"],
  ]);
  if (falseMergeCountLookup.found) {
    if (falseMergeCountLookup.number === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.graph.entityResolution.falseMergesCount`,
        "graph falseMergesCount must be a finite number",
      );
    } else {
      floorCheck(
        scope,
        "graph.entity_resolution.false_merges",
        "graph.entityResolution.falseMergesCount",
        falseMergeCountLookup.number,
        0,
        "==",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `graph entity-resolution false merges ${falseMergeCountLookup.number} must be 0`,
      );
    }
  } else if (falseMergeArrayLookup.found && Array.isArray(falseMergeArrayLookup.value)) {
    floorCheck(
      scope,
      "graph.entity_resolution.false_merges",
      "graph.entityResolution.falseMerges",
      falseMergeArrayLookup.value.length,
      0,
      "==",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `graph entity-resolution false merges array length ${falseMergeArrayLookup.value.length} must be 0`,
    );
  } else {
    const rateLookup = lookupNumberForArm(ctx.roots, "candidate", [
      ["entityResolution", "falseMergeRate"],
      ["tasks", "entityResolution", "falseMergeRate"],
      ["falseMergeRate"],
    ]);
    if (rateLookup.found) {
      if (rateLookup.number === null) {
        recorder.add(
          THRESHOLD_REASON_CODES.metricInvalid,
          `${scope.pathBase}.graph.entityResolution.falseMergeRate`,
          "graph falseMergeRate must be a finite number",
        );
      } else {
        floorCheck(
          scope,
          "graph.entity_resolution.false_merge_rate",
          "graph.entityResolution.falseMergeRate",
          rateLookup.number,
          0,
          "==",
          THRESHOLD_REASON_CODES.thresholdNotMet,
          `graph falseMergeRate ${rateLookup.number} must be 0`,
        );
      }
    } else {
      recorder.add(
        THRESHOLD_REASON_CODES.missingMetrics,
        `${scope.pathBase}.graph.entityResolution.falseMergesCount`,
        "graph entity-resolution falseMergesCount/falseMerges is required",
      );
    }
  }

  const hiddenBridge = fractionValue(
    ctx.roots,
    "candidate",
    [
      ["hiddenBridge", "numerator"],
      ["hiddenBridge", "supported"],
      ["hiddenBridge", "allSupport5", "numerator"],
      ["hiddenBridge", "allSupportAt5", "numerator"],
      ["hiddenBridgeAllSupport5", "numerator"],
      ["graph", "hiddenBridge", "numerator"],
      ["graph", "hiddenBridge", "allSupport5", "numerator"],
      ["graphQuality", "hiddenBridge", "numerator"],
      ["ladder", "hiddenBridge", "numerator"],
    ],
    [
      ["hiddenBridge", "denominator"],
      ["hiddenBridge", "total"],
      ["hiddenBridge", "queries"],
      ["hiddenBridge", "allSupport5", "denominator"],
      ["hiddenBridgeAllSupport5", "denominator"],
      ["graph", "hiddenBridge", "denominator"],
      ["graphQuality", "hiddenBridge", "denominator"],
      ["ladder", "hiddenBridge", "denominator"],
    ],
    [
      ["hiddenBridge", "allSupport5"],
      ["hiddenBridge", "allSupport@5"],
      ["hiddenBridge", "rate"],
      ["hiddenBridge", "score"],
      ["hiddenBridgeAllSupport5", "value"],
      ["hiddenBridgeAllSupport5"],
      ["graph", "hiddenBridge", "allSupport5"],
      ["graphQuality", "hiddenBridge", "allSupport5"],
      ["ladder", "hiddenBridge", "allSupport5"],
    ],
    40,
  );
  if (hiddenBridge.found) {
    if (hiddenBridge.invalid || hiddenBridge.value === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.graph.hiddenBridge`,
        "graph hidden-bridge AllSupport@5 metrics are malformed",
      );
    } else {
      floorCheck(
        scope,
        "graph.hidden_bridge_all_support5",
        "graph.hiddenBridge.allSupport@5",
        hiddenBridge.value,
        GRAPH_HIDDEN_BRIDGE_FLOOR,
        ">=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `graph hidden-bridge AllSupport@5 ${hiddenBridge.value} below Spec 24 floor 30/40`,
      );
    }
  }

  const fourHop = fractionValue(
    ctx.roots,
    "candidate",
    [
      ["fourHop", "numerator"],
      ["fourHop", "supported"],
      ["fourHop", "allSupport5", "numerator"],
      ["fourHopAllSupport5", "numerator"],
      ["graph", "fourHop", "numerator"],
      ["graphQuality", "fourHop", "numerator"],
      ["ladder", "fourHop", "numerator"],
    ],
    [
      ["fourHop", "denominator"],
      ["fourHop", "total"],
      ["fourHop", "queries"],
      ["fourHop", "allSupport5", "denominator"],
      ["fourHopAllSupport5", "denominator"],
      ["graph", "fourHop", "denominator"],
      ["graphQuality", "fourHop", "denominator"],
      ["ladder", "fourHop", "denominator"],
    ],
    [
      ["fourHop", "allSupport5"],
      ["fourHop", "allSupport@5"],
      ["fourHop", "rate"],
      ["fourHop", "score"],
      ["fourHopAllSupport5", "value"],
      ["fourHopAllSupport5"],
      ["graph", "fourHop", "allSupport5"],
      ["graphQuality", "fourHop", "allSupport5"],
      ["ladder", "fourHop", "allSupport5"],
    ],
    16,
  );
  if (fourHop.found) {
    if (fourHop.invalid || fourHop.value === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.graph.fourHop`,
        "graph four-hop AllSupport@5 metrics are malformed",
      );
    } else {
      floorCheck(
        scope,
        "graph.four_hop_all_support5",
        "graph.fourHop.allSupport@5",
        fourHop.value,
        GRAPH_FOUR_HOP_FLOOR,
        ">=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `graph four-hop AllSupport@5 ${fourHop.value} below Spec 24 floor 11/16`,
      );
    }
  }

  const definesImports = optionalNumber(scope, "candidate", [
    ["graph", "definesImportsPrecision"],
    ["definesImportsPrecision"],
    ["codeGraph", "definesImportsPrecision"],
    ["codeGraph", "definesImports", "precision"],
    ["definesImports", "precision"],
  ]);
  if (definesImports.found && definesImports.number !== null) {
    floorCheck(
      scope,
      "graph.code_defines_imports_precision",
      "graph.definesImportsPrecision",
      definesImports.number,
      0.98,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `DEFINES/IMPORTS precision ${definesImports.number} below 0.98 floor`,
    );
  }
  const calls = optionalNumber(scope, "candidate", [
    ["graph", "callsPrecision"],
    ["callsPrecision"],
    ["resolvedCallsPrecision"],
    ["codeGraph", "callsPrecision"],
    ["codeGraph", "resolvedCallsPrecision"],
    ["calls", "precision"],
  ]);
  if (calls.found && calls.number !== null) {
    floorCheck(
      scope,
      "graph.code_calls_precision",
      "graph.callsPrecision",
      calls.number,
      0.95,
      ">=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `resolved CALLS precision ${calls.number} below 0.95 floor`,
    );
  }

  pairedBoundCheck(
    scope,
    "graph.graph_on_vs_off",
    "graph.graphOnVsOff",
    {
      deltaArrays: [
        ["graphOnVsOff", "pairedDeltas"],
        ["graphOnVsOffPairedDeltas"],
        ["graph", "graphOnVsOff", "pairedDeltas"],
        ["graph", "graphOnVsOff", "paired"],
        ["graphOnVsOff", "paired"],
      ],
      pairedObjects: [
        ["graphOnVsOff", "paired"],
        ["graph", "graphOnVsOff", "paired"],
      ],
      candidateArrays: [
        ["graphOnVsOff", "pairedCandidate"],
        ["graphOnVsOff", "candidatePaired"],
        ["graph", "graphOnVsOff", "pairedCandidate"],
      ],
      baselineArrays: [
        ["graphOnVsOff", "pairedBaseline"],
        ["graphOnVsOff", "baselinePaired"],
        ["graph", "graphOnVsOff", "pairedBaseline"],
      ],
      lowerBounds: [
        ["graphOnVsOff", "pairedLowerBound"],
        ["graphOnVsOffLowerBound"],
        ["graph", "graphOnVsOff", "pairedLowerBound"],
        ["graph", "graphOnVsOff", "lowerBound"],
      ],
    },
    { kind: "positive" },
  );
}

/* ---------------------------------------------------------------- ops-scale */

const OPS_SCALE_RECORDS = 10_000;
const OPS_SCALE_P95_FLOOR_MS = 500;
const OPS_SCALE_P95_RATIO_FLOOR = 1.1;
const OPS_SCALE_MIN_N = 100;
const OPS_SCALE_MAX_SPREAD = 1.25;

function evaluateOpsScale(ctx: TrackContext, recorder: ThresholdRecorder): void {
  const scope = makeScope(ctx.roots, recorder, ctx.suiteId, ctx.id, `${ctx.pathBase}.metrics`);
  const warmP95 = requireNumber(scope, "candidate", "opsScale.warmP95Ms", [
    ["opsScale", "warmP95Ms"],
    ["opsScale", "warm", "p95Ms"],
    ["opsScale", "p95Ms"],
    ["opsScale", "10k", "warmP95Ms"],
    ["opsScale", "10k", "warm", "p95Ms"],
    ["opsScale", "10k", "p95Ms"],
    ["opsScale", "10000", "warmP95Ms"],
    ["opsScale", "10000", "warm", "p95Ms"],
    ["opsScale", "10000", "p95Ms"],
    ["opsScale", "presets", "10000", "warm", "p95Ms"],
    ["opsScale", "presets", "10000", "warmP95Ms"],
    ["scale", "warmP95Ms"],
    ["scale", "10k", "warmP95Ms"],
    ["10k", "warmP95Ms"],
    ["10000", "warmP95Ms"],
    ["warmP95Ms"],
    ["warmP95"],
    ["recall", "warm", "p95Ms"],
    ["latency", "warm", "p95Ms"],
    ["warm", "p95Ms"],
  ]);
  if (warmP95 !== null) {
    floorCheck(
      scope,
      "ops_scale.10k_warm_p95",
      "opsScale.10k.warmP95Ms",
      warmP95,
      OPS_SCALE_P95_FLOOR_MS,
      "<=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `10k warm recall p95 ${warmP95} ms exceeds Spec 25 floor ${OPS_SCALE_P95_FLOOR_MS} ms`,
    );
  }
  const baselineP95 = optionalNumber(scope, "B0", [
    ["opsScale", "warmP95Ms"],
    ["opsScale", "warm", "p95Ms"],
    ["opsScale", "p95Ms"],
    ["opsScale", "10k", "warmP95Ms"],
    ["opsScale", "10k", "warm", "p95Ms"],
    ["opsScale", "10000", "warmP95Ms"],
    ["opsScale", "10000", "warm", "p95Ms"],
    ["scale", "warmP95Ms"],
    ["warmP95Ms"],
    ["warmP95"],
    ["recall", "warm", "p95Ms"],
    ["latency", "warm", "p95Ms"],
    ["warm", "p95Ms"],
  ]);
  if (warmP95 !== null && baselineP95.found && baselineP95.number !== null && baselineP95.number > 0) {
    const ratio = warmP95 / baselineP95.number;
    floorCheck(
      scope,
      "ops_scale.10k_p95_vs_b0",
      "opsScale.10k.warmP95Ratio",
      ratio,
      OPS_SCALE_P95_RATIO_FLOOR,
      "<=",
      THRESHOLD_REASON_CODES.thresholdNotMet,
      `10k warm p95 ratio ${ratio.toFixed(4)}x B0 exceeds Spec 24 1.10x floor`,
    );
  }

  const recordsRaw = lookupValueForArm(ctx.roots, "candidate", [
    ["opsScale", "records"],
    ["opsScale", "scale"],
    ["opsScale", "corpusSize"],
    ["opsScale", "journalSize"],
    ["records"],
    ["scale"],
    ["recordCount"],
    ["corpusSize"],
  ]);
  if (recordsRaw.found) {
    let recordsNumber: number | null = coerceFiniteNumber(recordsRaw.value);
    if (recordsNumber === null && typeof recordsRaw.value === "string") {
      const normalized = recordsRaw.value.trim().toLowerCase();
      if (normalized === "10k") recordsNumber = 10_000;
      else if (/^\d+$/u.test(normalized)) recordsNumber = Number(normalized);
    }
    if (recordsNumber === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.opsScale.records`,
        "ops-scale record count must be a finite number or 10k",
      );
    } else {
      floorCheck(
        scope,
        "ops_scale.10k_records",
        "opsScale.records",
        recordsNumber,
        OPS_SCALE_RECORDS,
        "==",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `ops-scale track must measure ${OPS_SCALE_RECORDS} records (got ${recordsNumber})`,
      );
    }
  }

  const nLookup = optionalNumber(scope, "candidate", [
    ["opsScale", "n"],
    ["opsScale", "samples"],
    ["opsScale", "sampleCount"],
    ["opsScale", "requests"],
    ["n"],
    ["samples"],
    ["sampleCount"],
    ["requests"],
    ["recall", "n"],
  ]);
  if (nLookup.found) {
    if (nLookup.number === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.opsScale.n`,
        "ops-scale sample count n must be a finite number",
      );
    } else {
      floorCheck(
        scope,
        "ops_scale.10k_min_n",
        "opsScale.n",
        nLookup.number,
        OPS_SCALE_MIN_N,
        ">=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `ops-scale sample count ${nLookup.number} below Spec 25 n>=100 floor`,
      );
    }
  }

  const spreadLookup = optionalNumber(scope, "candidate", [
    ["opsScale", "spread"],
    ["opsScale", "runSpread"],
    ["opsScale", "fiveRunSpread"],
    ["spread"],
    ["runSpread"],
    ["fiveRunSpread"],
  ]);
  if (spreadLookup.found) {
    if (spreadLookup.number === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.opsScale.spread`,
        "ops-scale five-run spread must be a finite number",
      );
    } else {
      floorCheck(
        scope,
        "ops_scale.10k_run_spread",
        "opsScale.spread",
        spreadLookup.number,
        OPS_SCALE_MAX_SPREAD,
        "<=",
        THRESHOLD_REASON_CODES.thresholdNotMet,
        `ops-scale 5-run spread ${spreadLookup.number} exceeds Spec 25 1.25 floor`,
      );
    }
  }
  const runsRaw = lookupValueForArm(ctx.roots, "candidate", [
    ["opsScale", "runs"],
    ["opsScale", "p95Runs"],
    ["opsScale", "fiveRuns"],
    ["runs"],
    ["p95Runs"],
    ["fiveRuns"],
  ]);
  if (runsRaw.found && Array.isArray(runsRaw.value) && runsRaw.value.length >= 2) {
    const runs = coerceNumberArray(runsRaw.value);
    if (runs === null) {
      recorder.add(
        THRESHOLD_REASON_CODES.metricInvalid,
        `${scope.pathBase}.opsScale.runs`,
        "ops-scale runs array must contain finite numbers",
      );
    } else {
      const min = Math.min(...runs);
      const max = Math.max(...runs);
      if (min <= 0) {
        recorder.add(
          THRESHOLD_REASON_CODES.metricInvalid,
          `${scope.pathBase}.opsScale.runs`,
          "ops-scale runs array values must be positive",
        );
      } else {
        const spread = max / min;
        floorCheck(
          scope,
          "ops_scale.10k_run_spread",
          "opsScale.runs.spread",
          spread,
          OPS_SCALE_MAX_SPREAD,
          "<=",
          THRESHOLD_REASON_CODES.thresholdNotMet,
          `ops-scale 5-run spread ${spread.toFixed(4)} exceeds Spec 25 1.25 floor`,
        );
      }
    }
  }

  const parityAliases: string[][] = [
    ["opsScale", "recallParity"],
    ["recallParity"],
    ["backupRestore", "recallParity"],
    ["resilience", "backupRestore", "recallParity"],
    ["backupRestore", "parity"],
    ["restoreParity"],
  ];
  const parityLookup = lookupValueForArm(ctx.roots, "candidate", parityAliases);
  if (!parityLookup.found) {
    recorder.add(
      THRESHOLD_REASON_CODES.missingMetrics,
      `${scope.pathBase}.opsScale.recallParity`,
      "ops-scale backup-restore recallParity is required",
    );
  } else if (typeof parityLookup.value !== "boolean") {
    recorder.add(
      THRESHOLD_REASON_CODES.metricInvalid,
      `${scope.pathBase}.opsScale.recallParity`,
      "ops-scale recallParity must be a boolean",
    );
  } else {
    recorder.recordCheck(
      {
        id: "ops_scale.10k_recall_parity",
        suiteId: ctx.suiteId,
        trackId: ctx.id,
        metric: "opsScale.recallParity",
        actual: parityLookup.value,
        threshold: true,
        comparison: "==",
        passed: parityLookup.value === true,
      },
      THRESHOLD_REASON_CODES.thresholdNotMet,
      "ops-scale backup-restore recallParity must be true",
    );
  }
}

/* ------------------------------------------------------ input / load helpers */

interface LoadedInput {
  manifest: JsonRecord | null;
  receiptsInput:
    | Record<string, unknown>
    | unknown[]
    | Map<string, unknown>
    | null;
  currentTreeDigest: string | null;
  loadErrors: Array<{ code: string; path: string; message: string }>;
}

function readJsonFile(path: string): JsonRecord | null {
  try {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectDeclaredReceiptPaths(manifest: JsonRecord): string[] {
  const paths: string[] = [];
  const pushFrom = (source: unknown): void => {
    if (!isRecord(source) || !Array.isArray(source.receipts)) return;
    for (const decl of source.receipts) {
      if (isRecord(decl) && isNonEmptyString(decl.path) && isSafeRelativePath(decl.path)) {
        paths.push(decl.path);
      }
    }
  };
  if (Array.isArray(manifest.tracks)) {
    for (const track of manifest.tracks) pushFrom(track);
  }
  if (Array.isArray(manifest.suites)) {
    for (const suite of manifest.suites) pushFrom(suite);
  }
  return [...new Set(paths)];
}

function loadInput(
  input: string | JsonRecord,
  options: VerifyQualificationThresholdsOptions,
): LoadedInput {
  const loadErrors: Array<{ code: string; path: string; message: string }> = [];
  let manifest: JsonRecord | null = null;
  let receiptsInput: LoadedInput["receiptsInput"] = options.receipts ?? null;
  let currentTreeDigest: string | null = null;

  if (typeof input === "string") {
    const root = resolve(input);
    const manifestPath = join(root, "manifest.json");
    try {
      if (!existsSync(manifestPath)) {
        loadErrors.push({
          code: THRESHOLD_REASON_CODES.manifestInvalid,
          path: "manifest.json",
          message: "manifest.json is missing or unreadable",
        });
        return { manifest: null, receiptsInput, currentTreeDigest, loadErrors };
      }
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!isRecord(parsed)) {
        loadErrors.push({
          code: THRESHOLD_REASON_CODES.manifestInvalid,
          path: "manifest.json",
          message: "manifest must be a JSON object",
        });
        return { manifest: null, receiptsInput, currentTreeDigest, loadErrors };
      }
      manifest = parsed;
    } catch (error) {
      loadErrors.push({
        code: THRESHOLD_REASON_CODES.manifestInvalid,
        path: "manifest.json",
        message: `manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      return { manifest: null, receiptsInput, currentTreeDigest, loadErrors };
    }
    const loadedReceipts = new Map<string, unknown>();
    for (const relPath of collectDeclaredReceiptPaths(manifest)) {
      const abs = resolveInside(root, relPath);
      if (abs === null) continue;
      const parsed = readJsonFile(abs);
      if (parsed !== null) loadedReceipts.set(relPath, parsed);
    }
    if (options.receipts !== undefined) {
      const extra = buildReceiptIndex(options.receipts);
      for (const [key, value] of extra.entries()) loadedReceipts.set(key, value);
    }
    receiptsInput = loadedReceipts;
    currentTreeDigest =
      isNonEmptyString(options.currentTreeDigest) ? options.currentTreeDigest : null;
    return { manifest, receiptsInput, currentTreeDigest, loadErrors };
  }

  const wrapper =
    isRecord(input.manifest) && input.schema === undefined ? input : null;
  manifest = wrapper !== null ? (wrapper.manifest as JsonRecord) : input;
  const wrapperReceipts = wrapper?.receipts;
  if (options.receipts !== undefined) {
    receiptsInput = options.receipts;
  } else if (
    isRecord(wrapperReceipts) ||
    Array.isArray(wrapperReceipts) ||
    wrapperReceipts instanceof Map
  ) {
    receiptsInput = wrapperReceipts as LoadedInput["receiptsInput"];
  } else if (isRecord(manifest.receipts)) {
    receiptsInput = manifest.receipts;
  } else if (Array.isArray(manifest.receipts)) {
    receiptsInput = manifest.receipts;
  }
  const candidateCurrent = options.currentTreeDigest ?? wrapper?.currentTreeDigest ?? manifest.currentTreeDigest;
  if (isNonEmptyString(candidateCurrent)) currentTreeDigest = candidateCurrent;
  else if (isRecord(manifest.current) && isNonEmptyString(manifest.current.treeDigest)) {
    currentTreeDigest = manifest.current.treeDigest;
  }
  return { manifest, receiptsInput, currentTreeDigest, loadErrors };
}

function buildReceiptIndex(
  receiptsInput: LoadedInput["receiptsInput"],
): Map<string, JsonRecord> {
  const index = new Map<string, JsonRecord>();
  if (receiptsInput === null || receiptsInput === undefined) return index;
  const add = (key: string | null, value: unknown): void => {
    if (!isRecord(value)) return;
    if (key !== null && key.trim().length > 0) index.set(key, value);
    if (isNonEmptyString(value.path)) index.set(value.path, value);
    if (isNonEmptyString(value.id)) index.set(value.id, value);
  };
  if (receiptsInput instanceof Map) {
    for (const [key, value] of receiptsInput.entries()) {
      add(typeof key === "string" ? key : String(key), value);
    }
    return index;
  }
  if (Array.isArray(receiptsInput)) {
    for (const value of receiptsInput) add(null, value);
    return index;
  }
  for (const [key, value] of Object.entries(receiptsInput)) add(key, value);
  return index;
}

function receiptKeyMatch(index: Map<string, JsonRecord>, decl: JsonRecord): JsonRecord | null {
  if (isNonEmptyString(decl.path)) {
    const byPath = index.get(decl.path);
    if (byPath !== undefined) return byPath;
  }
  if (isNonEmptyString(decl.id)) {
    const byId = index.get(decl.id);
    if (byId !== undefined) return byId;
  }
  return null;
}

function normalizeReceipts(
  trackRaw: JsonRecord,
  suiteEntry: JsonRecord | null,
  receiptIndex: Map<string, JsonRecord>,
): NormalizedReceipt[] {
  const out: NormalizedReceipt[] = [];
  const add = (raw: JsonRecord, declaration: JsonRecord | null, armValue: unknown): void => {
    out.push({ raw, declaration, arm: normalizeArm(armValue) });
  };
  for (const source of [trackRaw, suiteEntry]) {
    if (!isRecord(source)) continue;
    if (Array.isArray(source.receipts)) {
      for (const item of source.receipts) {
        if (!isRecord(item)) continue;
        const loaded = receiptKeyMatch(receiptIndex, item);
        const merged: JsonRecord = loaded === null ? { ...item } : { ...item, ...loaded };
        add(merged, item, merged.arm ?? item.arm);
      }
    } else if (isRecord(source.receipt)) {
      const loaded = receiptKeyMatch(receiptIndex, source.receipt);
      const merged = loaded === null ? { ...source.receipt } : { ...source.receipt, ...loaded };
      add(merged, source.receipt, merged.arm ?? source.receipt.arm);
    }
    for (const key of ["candidate", "baseline", "B0", "b0"] as const) {
      const nested = source[key];
      if (isRecord(nested) && (isRecord(nested.metrics) || isRecord(nested.results) || nested.arm !== undefined)) {
        add(nested, null, normalizeArm(key) ?? nested.arm);
      }
    }
  }
  if (receiptIndex.size > 0) {
    const trackId = isNonEmptyString(trackRaw.id) ? trackRaw.id : isNonEmptyString(trackRaw.trackId) ? trackRaw.trackId : null;
    const suiteId = isNonEmptyString(trackRaw.suiteId) ? trackRaw.suiteId : null;
    for (const value of receiptIndex.values()) {
      const matchesTrack =
        (trackId !== null && (value.trackId === trackId || value.track === trackId)) ||
        (suiteId !== null && value.suiteId === suiteId);
      if (!matchesTrack) continue;
      const already = out.some((entry) => entry.raw === value || entry.raw.id === value.id);
      if (!already) add(value, null, value.arm);
    }
  }
  return out;
}

const METRIC_KEY_RE =
  /tiers|tier[abcd]|allSeven|all7|fiveCore|beir|scifact|nfcorpus|ndcg|longmemeval|sr5|sessionRecall|allGold|multiSession|absCorrect|abstention|g3|directControls|directAccepted|conflicts|temporal|correctAbstention|falseAbstention|hardNegative|leakCount|entityResolution|falseMerges|trueDuplicate|hiddenBridge|fourHop|definesImports|callsPrecision|opsScale|warmP95|p95Ms|recallParity|spread|runs|records|metrics/iu;

function objectHasExplicitMetrics(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of CONTAINER_KEYS) {
    const nested = value[key];
    if (isRecord(nested) && Object.keys(nested).length > 0) return true;
    if (Array.isArray(nested) && nested.length > 0) return true;
  }
  for (const key of Object.keys(value)) {
    if (METADATA_KEYS.has(key)) continue;
    if (METRIC_KEY_RE.test(key)) return true;
  }
  return false;
}

function collectSuiteEntries(manifest: JsonRecord): JsonRecord[] {
  const entries: JsonRecord[] = [];
  if (Array.isArray(manifest.suites)) {
    for (const entry of manifest.suites) {
      if (isRecord(entry)) entries.push(entry);
    }
  } else if (isRecord(manifest.suites)) {
    for (const [key, value] of Object.entries(manifest.suites)) {
      if (isRecord(value)) entries.push({ id: key, suiteId: key, ...value });
    }
  }
  if (Array.isArray(manifest.suiteMetrics)) {
    for (const entry of manifest.suiteMetrics) {
      if (isRecord(entry)) entries.push(entry);
    }
  } else if (isRecord(manifest.suiteMetrics)) {
    for (const [key, value] of Object.entries(manifest.suiteMetrics)) {
      if (isRecord(value)) entries.push({ id: key, suiteId: key, metrics: value });
    }
  }
  if (isRecord(manifest.metrics)) {
    for (const [key, value] of Object.entries(manifest.metrics)) {
      if (isRecord(value)) entries.push({ id: key, suiteId: key, metrics: value });
    }
  } else if (Array.isArray(manifest.metrics)) {
    for (const entry of manifest.metrics) {
      if (isRecord(entry)) entries.push(entry);
    }
  }
  return entries;
}

function findSuiteEntry(
  entries: readonly JsonRecord[],
  suiteId: string,
  trackId: string,
): JsonRecord | null {
  for (const entry of entries) {
    const ids = [entry.id, entry.suiteId, entry.trackId, entry.suite]
      .filter((value): value is string => isNonEmptyString(value));
    if (ids.includes(suiteId) || ids.includes(trackId)) return entry;
  }
  return null;
}

function buildTrackContexts(
  manifest: JsonRecord,
  receiptIndex: Map<string, JsonRecord>,
): TrackContext[] {
  const contexts: TrackContext[] = [];
  const suiteEntries = collectSuiteEntries(manifest);
  const rawTracks: JsonRecord[] = Array.isArray(manifest.tracks)
    ? manifest.tracks.filter((entry): entry is JsonRecord => isRecord(entry))
    : [];

  rawTracks.forEach((rawTrack, index) => {
    const id = isNonEmptyString(rawTrack.id)
      ? rawTrack.id
      : isNonEmptyString(rawTrack.trackId)
        ? rawTrack.trackId
        : isNonEmptyString(rawTrack.suiteId)
          ? rawTrack.suiteId
          : `track-${index}`;
    const suiteId =
      isNonEmptyString(rawTrack.suiteId)
        ? rawTrack.suiteId
        : isRecord(rawTrack.suite) && isNonEmptyString(rawTrack.suite.id)
          ? rawTrack.suite.id
          : id;
    const suiteEntry = findSuiteEntry(suiteEntries, suiteId, id);
    const receipts = normalizeReceipts(rawTrack, suiteEntry, receiptIndex);
    const roots: MetricRoots = { general: [], candidate: [], baseline: [] };
    addGeneralSource(roots, rawTrack);
    if (suiteEntry !== null) addGeneralSource(roots, suiteEntry);
    for (const receipt of receipts) {
      if (receipt.arm === null) addGeneralSource(roots, receipt.raw);
      else addArmSource(roots, receipt.raw, receipt.arm);
    }
    const entryMetrics =
      isRecord(manifest.metrics) && isRecord(manifest.metrics[suiteId])
        ? manifest.metrics[suiteId]
        : undefined;
    if (isRecord(entryMetrics)) addGeneralSource(roots, entryMetrics);
    const hasExplicitMetrics =
      objectHasExplicitMetrics(rawTrack) ||
      (suiteEntry !== null && objectHasExplicitMetrics(suiteEntry)) ||
      receipts.some(
        (receipt) =>
          objectHasExplicitMetrics(receipt.raw) ||
          (receipt.declaration !== null && objectHasExplicitMetrics(receipt.declaration)),
      ) ||
      entryMetrics !== undefined;
    contexts.push({
      index,
      id,
      suiteId,
      raw: rawTrack,
      suiteEntry,
      receipts,
      roots,
      hasExplicitMetrics,
      pathBase: `manifest.tracks[${index}]`,
      family: detectSuiteFamily(suiteId, id),
      evaluated: false,
      numericFailed: false,
    });
  });

  const existingKeys = new Set<string>();
  for (const ctx of contexts) {
    existingKeys.add(`id:${ctx.id}`);
    existingKeys.add(`suite:${ctx.suiteId}`);
  }
  suiteEntries.forEach((entry, entryIndex) => {
    const id = isNonEmptyString(entry.id)
      ? entry.id
      : isNonEmptyString(entry.suiteId)
        ? entry.suiteId
        : `suite-${entryIndex}`;
    const suiteId = isNonEmptyString(entry.suiteId)
      ? entry.suiteId
      : isNonEmptyString(entry.id)
        ? entry.id
        : id;
    if (existingKeys.has(`id:${id}`) || existingKeys.has(`suite:${suiteId}`)) return;
    existingKeys.add(`id:${id}`);
    existingKeys.add(`suite:${suiteId}`);
    const receipts = normalizeReceipts(entry, null, receiptIndex);
    const roots: MetricRoots = { general: [], candidate: [], baseline: [] };
    addGeneralSource(roots, entry);
    for (const receipt of receipts) {
      if (receipt.arm === null) addGeneralSource(roots, receipt.raw);
      else addArmSource(roots, receipt.raw, receipt.arm);
    }
    contexts.push({
      index: contexts.length,
      id,
      suiteId,
      raw: entry,
      suiteEntry: entry,
      receipts,
      roots,
      hasExplicitMetrics: objectHasExplicitMetrics(entry) || receipts.some((receipt) => objectHasExplicitMetrics(receipt.raw)),
      pathBase: `manifest.suites[${entryIndex}]`,
      family: detectSuiteFamily(suiteId, id),
      evaluated: false,
      numericFailed: false,
    });
  });
  return contexts;
}

/* ------------------------------------------------------ split-hash & drift */

function checkDuplicateSplitHashes(
  manifest: JsonRecord,
  contexts: readonly TrackContext[],
  recorder: ThresholdRecorder,
): boolean {
  const suiteHashes = new Map<string, Map<string, string>>();
  const add = (suiteId: string | null, hash: unknown, source: string): void => {
    if (!isNonEmptyString(suiteId) || !isNonEmptyString(hash)) return;
    const suite = suiteId.trim();
    const digest = hash.trim();
    let map = suiteHashes.get(suite);
    if (map === undefined) {
      map = new Map();
      suiteHashes.set(suite, map);
    }
    if (!map.has(digest)) map.set(digest, source);
  };

  if (Array.isArray(manifest.suites)) {
    manifest.suites.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const suiteId = isNonEmptyString(entry.suiteId)
        ? entry.suiteId
        : isNonEmptyString(entry.id)
          ? entry.id
          : null;
      const hash =
        entry.splitHash ??
        (isRecord(entry.split) ? entry.split.splitHash : undefined) ??
        entry.split_hash;
      add(suiteId, hash, `manifest.suites[${index}].splitHash`);
    });
  }

  const globalSplitHash = isRecord(manifest.split) && isNonEmptyString(manifest.split.splitHash)
    ? manifest.split.splitHash
    : null;

  for (const ctx of contexts) {
    let foundForContext = false;
    const trackHash =
      ctx.raw.splitHash ??
      (isRecord(ctx.raw.split) ? ctx.raw.split.splitHash : undefined) ??
      ctx.raw.split_hash;
    if (isNonEmptyString(trackHash)) {
      add(ctx.suiteId, trackHash, `${ctx.pathBase}.splitHash`);
      foundForContext = true;
    }
    for (const receipt of ctx.receipts) {
      const rawHash =
        receipt.raw.splitHash ??
        (isRecord(receipt.raw.split) ? receipt.raw.split.splitHash : undefined) ??
        receipt.raw.split_hash ??
        (receipt.declaration !== null
          ? receipt.declaration.splitHash ??
            (isRecord(receipt.declaration.split) ? receipt.declaration.split.splitHash : undefined)
          : undefined);
      if (isNonEmptyString(rawHash)) {
        add(ctx.suiteId, rawHash, `${ctx.pathBase}.receipts`);
        foundForContext = true;
      }
    }
    if (!foundForContext && globalSplitHash !== null) {
      add(ctx.suiteId, globalSplitHash, "manifest.split.splitHash");
    }
  }

  if (Array.isArray(manifest.suiteSplits)) {
    manifest.suiteSplits.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      add(
        isNonEmptyString(entry.suiteId) ? entry.suiteId : isNonEmptyString(entry.id) ? entry.id : null,
        entry.splitHash,
        `manifest.suiteSplits[${index}].splitHash`,
      );
    });
  } else if (isRecord(manifest.suiteSplits)) {
    for (const [suiteId, value] of Object.entries(manifest.suiteSplits)) {
      const hash = isRecord(value) ? value.splitHash : value;
      add(suiteId, hash, `manifest.suiteSplits.${suiteId}`);
    }
  }

  const duplicates: Array<{ hash: string; suites: string[] }> = [];
  const hashToSuites = new Map<string, Set<string>>();
  for (const [suiteId, map] of suiteHashes.entries()) {
    for (const hash of map.keys()) {
      let suites = hashToSuites.get(hash);
      if (suites === undefined) {
        suites = new Set();
        hashToSuites.set(hash, suites);
      }
      suites.add(suiteId);
    }
  }
  for (const [hash, suites] of hashToSuites.entries()) {
    if (suites.size > 1) {
      duplicates.push({ hash, suites: [...suites].sort() });
    }
  }
  if (duplicates.length === 0) {
    recorder.checks += 1;
    return true;
  }
  for (const duplicate of duplicates) {
    recorder.nonMetricCheck(
      false,
      THRESHOLD_REASON_CODES.duplicateSplitHashAcrossSuites,
      "manifest.split.splitHash",
      `splitHash ${duplicate.hash} reused across distinct suites: ${duplicate.suites.join(", ")}`,
    );
  }
  return true;
}

function checkPostSealDrift(
  manifest: JsonRecord,
  currentTreeDigest: string | null,
  recorder: ThresholdRecorder,
): boolean {
  if (currentTreeDigest === null) return false;
  const expected =
    isRecord(manifest.candidate) && isNonEmptyString(manifest.candidate.treeDigest)
      ? manifest.candidate.treeDigest
      : null;
  recorder.checks += 1;
  if (expected === null || expected !== currentTreeDigest) {
    recorder.add(
      THRESHOLD_REASON_CODES.postSealDrift,
      "manifest.candidate.treeDigest",
      `sealed product bytes drifted after qualification: manifest.candidate.treeDigest=${String(expected)} currentTreeDigest=${currentTreeDigest}`,
    );
  }
  return true;
}

/* --------------------------------------------------------- live claim checks */

interface LiveClaimIssues {
  mock: string[];
  degraded: string[];
  partial: string[];
}

function classifyLiveClaim(sources: readonly unknown[]): LiveClaimIssues {
  const blocks: JsonRecord[] = [];
  for (const source of sources) {
    extractBlocks(source, blocks, 0, new Set());
  }
  const mock = new Set<string>();
  const degraded = new Set<string>();
  const partial = new Set<string>();
  const runKinds = new Set<string>();

  const partialStatuses = new Set([
    "partial",
    "failed",
    "fail",
    "skipped",
    "unmeasured",
    "incomplete",
  ]);

  for (const block of blocks) {
    if (isNonEmptyString(block.runKind)) runKinds.add(block.runKind.trim());
    if (isNonEmptyString(block.run_kind)) runKinds.add(block.run_kind.trim());
    if (isRecord(block.run) && isNonEmptyString(block.run.kind)) {
      runKinds.add(block.run.kind.trim());
    }
    if (block.mock === true || block.isMock === true) {
      mock.add("mock=true");
    }
    if (block.fixture === true) {
      mock.add("fixture=true");
    }
    if (block.degraded === true || block.degradedFallback === true) {
      degraded.add("degraded=true");
    }
    if (block.fallbackUsed === true) degraded.add("fallbackUsed=true");
    if (block.healthy === false) degraded.add("healthy=false");
    if (Array.isArray(block.fallbacks) && block.fallbacks.length > 0) {
      degraded.add(`fallbacks=${block.fallbacks.length}`);
    }
    if (Array.isArray(block.degradedReasons) && block.degradedReasons.length > 0) {
      degraded.add(`degradedReasons=${block.degradedReasons.length}`);
    }
    if (typeof block.providerErrors === "number" && block.providerErrors > 0) {
      degraded.add(`providerErrors=${block.providerErrors}`);
    }
    if (isRecord(block.models)) {
      for (const [role, entry] of Object.entries(block.models)) {
        if (isRecord(entry) && entry.degraded === true) {
          degraded.add(`model.${role}.degraded=true`);
        }
      }
    }
    if (block.status === "degraded" || block.runStatus === "degraded") {
      degraded.add("status=degraded");
    }

    if (block.partial === true || block.isPartial === true) {
      partial.add("partial=true");
    }
    for (const key of ["status", "runStatus", "executionStatus"]) {
      const value = block[key];
      if (typeof value === "string" && partialStatuses.has(value.trim().toLowerCase())) {
        partial.add(`${key}=${value}`);
      }
    }
    for (const key of ["skipped", "failed", "unmeasured"]) {
      const value = block[key];
      if (typeof value === "number" && value > 0) {
        partial.add(`${key}=${value}`);
      }
    }
    for (const key of ["counts", "executionCounts", "summary"]) {
      const counts = block[key];
      if (!isRecord(counts)) continue;
      for (const countKey of ["skipped", "failed", "unmeasured", "partial", "missing"]) {
        const value = counts[countKey];
        if (typeof value === "number" && value > 0) {
          partial.add(`counts.${countKey}=${value}`);
        }
      }
    }
  }

  const kinds = [...runKinds];
  if (kinds.length === 0) {
    mock.add("runKind is missing (not canonical)");
  }
  for (const kind of kinds) {
    if (kind !== "canonical") {
      mock.add(`runKind=${kind} is not canonical`);
    }
  }
  return {
    mock: [...mock],
    degraded: [...degraded],
    partial: [...partial],
  };
}

/* --------------------------------------------------------------- verifier */

function buildResult(
  manifest: JsonRecord | null,
  recorder: ThresholdRecorder,
  claims: ThresholdClaimResult[],
  contexts: readonly TrackContext[],
  driftChecked: boolean,
  duplicateSplitHashChecked: boolean,
): QualificationThresholdVerificationResult {
  const allowedClaims = claims
    .filter((claim) => claim.status === "pass" && claim.allowed)
    .map((claim) => claim.claim);
  const blockedClaims = claims
    .filter((claim) => !claim.allowed)
    .map((claim) => claim.claim);
  const metricsPassed = recorder.metricChecks.filter((check) => check.passed).length;
  const metricsFailed = recorder.metricChecks.length - metricsPassed;
  const ok = recorder.errors.length === 0;
  return {
    schema: QUALIFICATION_THRESHOLD_VERIFICATION_SCHEMA,
    ok,
    exitCode: ok ? 0 : 1,
    checks: recorder.checks,
    errors: recorder.errors,
    warnings: recorder.warnings,
    metricChecks: recorder.metricChecks,
    claims,
    summary: {
      bundleId:
        manifest !== null && isNonEmptyString(manifest.bundleId)
          ? manifest.bundleId
          : null,
      tracks: contexts.length,
      suitesEvaluated: contexts.filter((ctx) => ctx.evaluated).length,
      metricsChecked: recorder.metricChecks.length,
      metricsPassed,
      metricsFailed,
      pairedBoundsChecked: recorder.pairedBoundsChecked,
      driftChecked,
      duplicateSplitHashChecked,
      allowedClaims,
      blockedClaims,
    },
  };
}

export function verifyQualificationThresholds(
  input: string | JsonRecord,
  options: VerifyQualificationThresholdsOptions = {},
): QualificationThresholdVerificationResult {
  const recorder = new ThresholdRecorder();
  recorder.checks += 1;
  const loaded = loadInput(input, options);
  for (const error of loaded.loadErrors) {
    recorder.add(error.code, error.path, error.message);
  }
  const manifest = loaded.manifest;
  if (manifest === null) {
    return buildResult(manifest, recorder, [], [], false, false);
  }

  if (manifest.tracks !== undefined && !Array.isArray(manifest.tracks)) {
    recorder.add(
      THRESHOLD_REASON_CODES.manifestInvalid,
      "manifest.tracks",
      "tracks must be an array when present",
    );
  }
  if (
    manifest.suites !== undefined &&
    !Array.isArray(manifest.suites) &&
    !isRecord(manifest.suites)
  ) {
    recorder.add(
      THRESHOLD_REASON_CODES.manifestInvalid,
      "manifest.suites",
      "suites must be an array or object map when present",
    );
  }
  if (manifest.scorecard !== undefined && !Array.isArray(manifest.scorecard)) {
    recorder.add(
      THRESHOLD_REASON_CODES.manifestInvalid,
      "manifest.scorecard",
      "scorecard must be an array when present",
    );
  }
  if (manifest.candidate !== undefined && !isRecord(manifest.candidate)) {
    recorder.add(
      THRESHOLD_REASON_CODES.manifestInvalid,
      "manifest.candidate",
      "candidate must be an object when present",
    );
  }
  if (
    manifest.tracks === undefined &&
    manifest.suites === undefined &&
    manifest.metrics === undefined
  ) {
    recorder.add(
      THRESHOLD_REASON_CODES.manifestInvalid,
      "manifest.tracks",
      "manifest must declare tracks, suites or metrics",
    );
  }

  const receiptIndex = buildReceiptIndex(loaded.receiptsInput);
  const contexts = buildTrackContexts(manifest, receiptIndex);
  const duplicateSplitHashChecked = checkDuplicateSplitHashes(
    manifest,
    contexts,
    recorder,
  );
  const driftChecked = checkPostSealDrift(
    manifest,
    loaded.currentTreeDigest,
    recorder,
  );

  const trackById = new Map<string, TrackContext>();
  const tracksBySuite = new Map<string, TrackContext[]>();
  for (const ctx of contexts) {
    if (!trackById.has(ctx.id)) trackById.set(ctx.id, ctx);
    const list = tracksBySuite.get(ctx.suiteId) ?? [];
    list.push(ctx);
    tracksBySuite.set(ctx.suiteId, list);
  }
  const findTrackForRow = (row: JsonRecord): TrackContext | undefined => {
    const trackId = isNonEmptyString(row.trackId)
      ? row.trackId
      : isNonEmptyString(row.track)
        ? row.track
        : isNonEmptyString(row.targetTrackId)
          ? row.targetTrackId
          : null;
    const suiteId = isNonEmptyString(row.suiteId)
      ? row.suiteId
      : isNonEmptyString(row.suite)
        ? row.suite
        : null;
    if (trackId !== null) {
      const direct = trackById.get(trackId);
      if (direct !== undefined) return direct;
      const bySuite = tracksBySuite.get(trackId);
      if (bySuite !== undefined && bySuite.length > 0) return bySuite[0];
    }
    if (suiteId !== null) {
      const bySuite = tracksBySuite.get(suiteId);
      if (bySuite !== undefined && bySuite.length > 0) return bySuite[0];
      const direct = trackById.get(suiteId);
      if (direct !== undefined) return direct;
    }
    return undefined;
  };

  interface ParsedRow {
    index: number;
    path: string;
    raw: JsonRecord;
    claim: string;
    status: string;
    track: TrackContext | undefined;
  }
  const scorecardRows: unknown[] = Array.isArray(manifest.scorecard)
    ? manifest.scorecard
    : [];
  const parsedRows: ParsedRow[] = [];
  const claimPassTracks = new Set<TrackContext>();
  scorecardRows.forEach((rawRow, index) => {
    const path = `manifest.scorecard[${index}]`;
    if (!isRecord(rawRow)) {
      recorder.add(
        THRESHOLD_REASON_CODES.manifestInvalid,
        path,
        "scorecard row must be an object",
      );
      return;
    }
    const status = isNonEmptyString(rawRow.status) ? rawRow.status : "";
    const claim = isNonEmptyString(rawRow.claim)
      ? rawRow.claim
      : isNonEmptyString(rawRow.id)
        ? rawRow.id
        : `row-${index}`;
    const track = findTrackForRow(rawRow);
    parsedRows.push({ index, path, raw: rawRow, claim, status, track });
    if (status === "pass" && track !== undefined) claimPassTracks.add(track);
    if (
      typeof rawRow.status !== "string" ||
      !["pass", "fail", "unmeasured"].includes(rawRow.status)
    ) {
      recorder.add(
        THRESHOLD_REASON_CODES.manifestInvalid,
        `${path}.status`,
        "scorecard row status must be pass, fail or unmeasured",
      );
    }
  });
  for (const ctx of contexts) {
    if (ctx.raw.status === "pass") claimPassTracks.add(ctx);
  }

  for (const ctx of contexts) {
    const beforeErrors = recorder.errors.length;
    const claimedPass = claimPassTracks.has(ctx);
    if (ctx.family !== null && (ctx.hasExplicitMetrics || claimedPass)) {
      ctx.evaluated = true;
      switch (ctx.family) {
        case "ladder":
          evaluateLadder(ctx, recorder);
          break;
        case "beir_scifact":
        case "beir_nfcorpus":
        case "beir_general":
          evaluateBeir(ctx, recorder);
          break;
        case "longmemeval":
          evaluateLongMemEval(ctx, recorder);
          break;
        case "abstention":
          evaluateAbstention(ctx, recorder);
          break;
        case "graph_quality":
          evaluateGraphQuality(ctx, recorder);
          break;
        case "ops_scale":
          evaluateOpsScale(ctx, recorder);
          break;
      }
    } else if (claimedPass && ctx.family === null && !ctx.hasExplicitMetrics) {
      recorder.add(
        THRESHOLD_REASON_CODES.missingMetrics,
        `${ctx.pathBase}.metrics`,
        "live claim track has no declared raw receipt metrics",
      );
    }
    ctx.numericFailed = recorder.errors.length > beforeErrors;
  }

  const claims: ThresholdClaimResult[] = [];
  const tracksWithPassRow = new Set<TrackContext>();
  for (const row of parsedRows) {
    if (row.status === "pass") {
      if (row.track === undefined) {
        recorder.add(
          THRESHOLD_REASON_CODES.scorecardTrackMissing,
          `${row.path}.trackId`,
          `scorecard row ${row.claim} references no declared track`,
        );
        claims.push({
          claim: row.claim,
          status: row.status,
          trackId: isNonEmptyString(row.raw.trackId) ? row.raw.trackId : "",
          allowed: false,
          reason: isNonEmptyString(row.raw.reason) ? row.raw.reason : "",
        });
        continue;
      }
      const track = row.track;
      tracksWithPassRow.add(track);
      const sources: unknown[] = [row.raw, track.raw, track.suiteEntry];
      for (const receipt of track.receipts) {
        sources.push(receipt.raw);
        if (receipt.declaration !== null) sources.push(receipt.declaration);
      }
      const issues = classifyLiveClaim(sources);
      if (issues.mock.length > 0) {
        recorder.add(
          THRESHOLD_REASON_CODES.mockPromotedToLive,
          row.path,
          `live claim ${row.claim} on track ${track.id} has non-canonical/mock/fixture run: ${issues.mock.join("; ")}`,
        );
      }
      if (issues.degraded.length > 0) {
        recorder.add(
          THRESHOLD_REASON_CODES.degradedPromotedToLive,
          row.path,
          `live claim ${row.claim} on track ${track.id} has degraded evidence: ${issues.degraded.join("; ")}`,
        );
      }
      if (issues.partial.length > 0) {
        recorder.add(
          THRESHOLD_REASON_CODES.partialPromotedToLive,
          row.path,
          `live claim ${row.claim} on track ${track.id} has partial/failed/unmeasured run: ${issues.partial.join("; ")}`,
        );
      }
      const metadataOk =
        issues.mock.length === 0 &&
        issues.degraded.length === 0 &&
        issues.partial.length === 0;
      const allowed = metadataOk && !track.numericFailed;
      claims.push({
        claim: row.claim,
        status: row.status,
        trackId: track.id,
        allowed,
        reason: isNonEmptyString(row.raw.reason) ? row.raw.reason : "",
      });
    } else {
      claims.push({
        claim: row.claim,
        status: row.status,
        trackId: row.track?.id ?? (isNonEmptyString(row.raw.trackId) ? row.raw.trackId : ""),
        allowed: false,
        reason: isNonEmptyString(row.raw.reason) ? row.raw.reason : "",
      });
    }
  }

  for (const ctx of contexts) {
    if (ctx.raw.status !== "pass" || tracksWithPassRow.has(ctx)) continue;
    const sources: unknown[] = [ctx.raw, ctx.suiteEntry];
    for (const receipt of ctx.receipts) {
      sources.push(receipt.raw);
      if (receipt.declaration !== null) sources.push(receipt.declaration);
    }
    const issues = classifyLiveClaim(sources);
    const path = `${ctx.pathBase}.status`;
    if (issues.mock.length > 0) {
      recorder.add(
        THRESHOLD_REASON_CODES.mockPromotedToLive,
        path,
        `live track ${ctx.id} status=pass has non-canonical/mock/fixture run: ${issues.mock.join("; ")}`,
      );
    }
    if (issues.degraded.length > 0) {
      recorder.add(
        THRESHOLD_REASON_CODES.degradedPromotedToLive,
        path,
        `live track ${ctx.id} status=pass has degraded evidence: ${issues.degraded.join("; ")}`,
      );
    }
    if (issues.partial.length > 0) {
      recorder.add(
        THRESHOLD_REASON_CODES.partialPromotedToLive,
        path,
        `live track ${ctx.id} status=pass has partial/failed/unmeasured run: ${issues.partial.join("; ")}`,
      );
    }
    const metadataOk =
      issues.mock.length === 0 &&
      issues.degraded.length === 0 &&
      issues.partial.length === 0;
    claims.push({
      claim: isNonEmptyString(ctx.raw.claim) ? ctx.raw.claim : `${ctx.id}.pass`,
      status: "pass",
      trackId: ctx.id,
      allowed: metadataOk && !ctx.numericFailed,
      reason: isNonEmptyString(ctx.raw.reason) ? ctx.raw.reason : "",
    });
  }

  return buildResult(
    manifest,
    recorder,
    claims,
    contexts,
    driftChecked,
    duplicateSplitHashChecked,
  );
}

/* --------------------------------------------------------------------- CLI */

const USAGE = [
  "Cortex mechanical qualification threshold verifier (offline)",
  "",
  "  bun --no-env-file evals/reproduce/src/p63-threshold-verifier.ts verify <bundle-dir> [--current-tree <digest>] [--json]",
  "",
  "  Exit codes: 0 valid, 1 invalid, 2 usage error.",
].join("\n");

function runCli(argv: readonly string[]): number {
  const args = [...argv];
  const json = args.includes("--json");
  const treeIndex = args.indexOf("--current-tree");
  const currentTreeDigest =
    treeIndex >= 0 && args[treeIndex + 1] !== undefined
      ? args[treeIndex + 1]
      : undefined;
  const cleaned: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") continue;
    if (arg === "--current-tree") {
      index += 1;
      continue;
    }
    if (arg !== undefined) cleaned.push(arg);
  }
  const command = cleaned[0];
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "verify") {
    const dir = cleaned[1];
    if (!dir) {
      process.stderr.write(`usage error: verify requires a bundle directory\n${USAGE}\n`);
      return 2;
    }
    const result = verifyQualificationThresholds(resolve(dir), { currentTreeDigest });
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.ok) {
      process.stdout.write(
        `OK tracks=${result.summary.tracks} metrics=${result.summary.metricsChecked} allowed=${result.summary.allowedClaims.length}\n`,
      );
    } else {
      process.stderr.write(
        `INVALID (${result.errors.length} errors): ${result.errors.map((issue) => issue.code).join(", ")}\n`,
      );
    }
    return result.exitCode;
  }
  process.stderr.write(`usage error: unknown command ${command}\n${USAGE}\n`);
  return 2;
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
