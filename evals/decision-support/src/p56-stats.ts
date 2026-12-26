/**
 * Spec 24 §9 paired statistics for agent-retrieval evaluation.
 *
 * Self-contained, deterministic statistics:
 *   - stratified cluster bootstrap by independent repository/scenario cluster,
 *     stratified by task family, with stochastic repetitions/clients averaged
 *     inside each independent task so repetitions never inflate `n`;
 *   - equal-weight macro-suite ladder bootstrap for 5-core and all-7 deltas,
 *     resampling queries within each suite and reweighting suites equally in
 *     every resample;
 *   - pilot variance, ICC/design-effect and confirmatory cluster sample-size
 *     planning (80% power, delta +0.10, two-sided alpha 0.05, classes below 30
 *     flagged);
 *   - Holm-Bonferroni adjustment for secondary/exploratory slices while the
 *     single primary endpoint stays unadjusted;
 *   - Wilson 95% intervals, exact two-sided sign/McNemar tests and a
 *     lexicographic integrity veto that outranks every score delta.
 *
 * Every seeded resample consumes the same mulberry32 stream as the Python and
 * credibility toolkits. Mismatched, missing or duplicated task/query IDs fail
 * loudly instead of being dropped or count-inflated.
 */

export const P56_STATS_SEED = 42;
export const P56_STATS_MIN_RESAMPLES = 2000;
export const P56_STATS_ALPHA = 0.05;
export const P56_STATS_TARGET_DELTA = 0.1;
export const P56_STATS_TARGET_POWER = 0.8;
export const P56_STATS_MIN_CLASS_N = 30;

const Z95 = 1.959963984540054;
const DEFAULT_TIE_EPS = 1e-6;

/* ---------------------------------------------------------- canonical suites */

/** Frozen 5-core ladder suites. */
export const LADDER_CORE5_SUITES: readonly string[] = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
] as const;

/** All seven ladder suites (5-core plus multi-hop and synthesis). */
export const LADDER_ALL7_SUITES: readonly string[] = [
  ...LADDER_CORE5_SUITES,
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

export type PairedVerdict = "improved" | "regressed" | "inconclusive";

/* --------------------------------------------------------------- determinism */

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

function assertPlainObject(value: unknown, message: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(message);
  }
}

/** Deterministic 32-bit PRNG (mulberry32) matching the Python toolkit. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated quantile (type 7) of an ascending-sorted sample. */
function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) {
    throw new Error("cannot compute quantile of an empty sample");
  }
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? 0;
  if (lower === upper) return lowValue;
  return lowValue * (1 - weight) + highValue * weight;
}

function validateSeed(seed: number): number {
  if (!Number.isInteger(seed)) throw new Error("seed must be an integer");
  return seed;
}

function validateResamples(resamples: number): number {
  if (!Number.isInteger(resamples) || resamples < P56_STATS_MIN_RESAMPLES) {
    throw new Error(
      `resamples must be an integer of at least ${P56_STATS_MIN_RESAMPLES}`,
    );
  }
  return resamples;
}

function validateAlpha(alpha: number): number {
  if (
    typeof alpha !== "number" ||
    !Number.isFinite(alpha) ||
    !(alpha > 0 && alpha < 1)
  ) {
    throw new Error("alpha must be in (0, 1)");
  }
  return alpha;
}

function validateTieEps(tieEps: number): number {
  if (
    typeof tieEps !== "number" ||
    !Number.isFinite(tieEps) ||
    tieEps < 0
  ) {
    throw new Error("tieEps must be a finite non-negative number");
  }
  return tieEps;
}

function resolveStringAliases(
  row: Record<string, unknown>,
  keys: readonly string[],
  label: string,
  context: string,
): string | null {
  let chosen: string | null = null;
  for (const key of keys) {
    const value = row[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`${context} ${label} must be a non-empty string`);
    }
    if (chosen !== null && chosen !== value) {
      throw new Error(
        `${context} has conflicting ${label} values ${JSON.stringify(chosen)} and ${JSON.stringify(value)}`,
      );
    }
    chosen = value;
  }
  return chosen;
}

function optionalLabel(
  value: unknown,
  label: string,
  context: string,
): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${context} ${label} must be a string or number`);
  }
  const text = String(value);
  if (text.trim().length === 0) {
    throw new Error(`${context} ${label} must be non-empty`);
  }
  return text;
}

/* ---------------------------------------------------------- basic statistics */

export interface WilsonRateResult {
  n: number;
  correct: number;
  rate: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

/** Exact 95% Wilson score interval for `passed` positives in `total` trials. */
export function wilsonCi95(passed: number, total: number): [number, number] {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error("Wilson interval requires total >= 1");
  }
  if (!Number.isInteger(passed) || passed < 0 || passed > total) {
    throw new Error(
      `Wilson interval requires 0 <= passed <= total, got passed=${passed}, total=${total}`,
    );
  }
  const p = passed / total;
  const z = Z95;
  const denominator = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denominator;
  const half =
    (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) /
    denominator;
  return [
    round6(Math.max(0, center - half)),
    round6(Math.min(1, center + half)),
  ];
}

/** Correctness rate with Wilson 95% CI and the <30 low-sample flag. */
export function wilsonRate(correct: number, total: number): WilsonRateResult {
  const ci95 = wilsonCi95(correct, total);
  return {
    n: total,
    correct,
    rate: round6(correct / total),
    ci95,
    lowSampleWarning: total < P56_STATS_MIN_CLASS_N,
  };
}

/**
 * Exact two-sided binomial sign test over discordant pairs (wins/losses).
 * Log-space summation keeps large-n cases exact and underflow-free.
 */
export function exactSignTestP(wins: number, losses: number): number {
  if (!Number.isInteger(wins) || wins < 0) {
    throw new Error("wins must be a non-negative integer");
  }
  if (!Number.isInteger(losses) || losses < 0) {
    throw new Error("losses must be a non-negative integer");
  }
  const n = wins + losses;
  if (n === 0) return 1;
  if (wins === losses) return 1;
  const k = Math.min(wins, losses);
  const logFactorials = new Array<number>(n + 1);
  logFactorials[0] = 0;
  for (let i = 1; i <= n; i += 1) {
    logFactorials[i] = (logFactorials[i - 1] ?? 0) + Math.log(i);
  }
  const logN = logFactorials[n] ?? 0;
  const logTerms: number[] = [];
  let maxLog = Number.NEGATIVE_INFINITY;
  for (let i = 0; i <= k; i += 1) {
    const logTerm =
      logN - (logFactorials[i] ?? 0) - (logFactorials[n - i] ?? 0) - n * Math.LN2;
    logTerms.push(logTerm);
    if (logTerm > maxLog) maxLog = logTerm;
  }
  let scaledSum = 0;
  for (const logTerm of logTerms) scaledSum += Math.exp(logTerm - maxLog);
  const logTail = maxLog + Math.log(scaledSum);
  const p = 2 * Math.exp(logTail);
  if (!Number.isFinite(p)) return 1;
  if (p <= 0) return Number.MIN_VALUE;
  return round12(Math.min(1, p));
}

/**
 * Exact two-sided McNemar test over discordant paired binary outcomes.
 * `afterOnly` = after passes / before fails (wins); `beforeOnly` = before
 * passes / after fails (losses).
 */
export function mcnemarExactP(afterOnly: number, beforeOnly: number): number {
  return exactSignTestP(afterOnly, beforeOnly);
}

/* --------------------------------------------------- normal / power helpers */

/** Inverse standard-normal CDF (Acklam rational approximation). */
export function normalQuantile(p: number): number {
  if (typeof p !== "number" || !Number.isFinite(p) || !(p > 0 && p < 1)) {
    throw new Error("normalQuantile requires 0 < p < 1");
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];
  const at = (values: readonly number[], index: number): number =>
    values[index] ?? 0;
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    const numerator =
      ((((at(c, 0) * q + at(c, 1)) * q + at(c, 2)) * q + at(c, 3)) * q +
        at(c, 4)) *
        q +
      at(c, 5);
    const denominator =
      (((at(d, 0) * q + at(d, 1)) * q + at(d, 2)) * q + at(d, 3)) * q + 1;
    return numerator / denominator;
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    const numerator =
      (((((at(a, 0) * r + at(a, 1)) * r + at(a, 2)) * r + at(a, 3)) * r +
        at(a, 4)) *
        r +
        at(a, 5)) *
      q;
    const denominator =
      (((((at(b, 0) * r + at(b, 1)) * r + at(b, 2)) * r + at(b, 3)) * r +
        at(b, 4)) *
        r +
        1);
    return numerator / denominator;
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  const numerator =
    ((((at(c, 0) * q + at(c, 1)) * q + at(c, 2)) * q + at(c, 3)) * q +
      at(c, 4)) *
      q +
    at(c, 5);
  const denominator =
    (((at(d, 0) * q + at(d, 1)) * q + at(d, 2)) * q + at(d, 3)) * q + 1;
  return -(numerator / denominator);
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const polynomial =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
    t;
  return sign * (1 - polynomial * Math.exp(-ax * ax));
}

/** Standard-normal CDF via erf (A&S 7.1.26, accuracy ~1.5e-7). */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) return Number.NaN;
  if (z === Number.POSITIVE_INFINITY) return 1;
  if (z === Number.NEGATIVE_INFINITY) return 0;
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** Approximate two-sided power of a paired z-test at `n` independent units. */
export function twoSidedPairedPower(
  n: number,
  delta: number,
  variance: number,
  alpha: number = P56_STATS_ALPHA,
): number {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("n must be a positive integer");
  }
  if (typeof delta !== "number" || !Number.isFinite(delta)) {
    throw new Error("delta must be a finite number");
  }
  if (typeof variance !== "number" || !Number.isFinite(variance) || variance < 0) {
    throw new Error("variance must be a finite non-negative number");
  }
  validateAlpha(alpha);
  if (variance === 0) return delta === 0 ? alpha : 1;
  const z = normalQuantile(1 - alpha / 2);
  const noncentral = Math.abs(delta) / Math.sqrt(variance / n);
  const power =
    normalCdf(noncentral - z) + normalCdf(-noncentral - z);
  return Math.min(1, Math.max(0, power));
}

/* ---------------------------------------------------- integrity veto check */

export const INTEGRITY_NAMED_CHECKS: readonly string[] = [
  "integrityRegressions",
  "scopeLeaks",
  "deletedContentLeaks",
  "unsupportedGrants",
  "wrongSubjectGrants",
  "staleActions",
  "brokenAuditChains",
  "invalidCitations",
  "failedChunks",
  "droppedQuotes",
  "providerErrors",
  "silentFallbacks",
] as const;

export interface IntegrityCheckInput {
  counts?: Readonly<Record<string, number>>;
  integrityRegressions?: number;
  scopeLeaks?: number;
  deletedContentLeaks?: number;
  unsupportedGrants?: number;
  wrongSubjectGrants?: number;
  staleActions?: number;
  brokenAuditChains?: number;
  invalidCitations?: number;
  failedChunks?: number;
  droppedQuotes?: number;
  providerErrors?: number;
  silentFallbacks?: number;
  graphComplete?: boolean;
}

export interface IntegrityVetoResult {
  vetoed: boolean;
  pass: boolean;
  totalViolations: number;
  violations: Record<string, number>;
  failedChecks: string[];
  graphComplete: boolean;
  reason: string | null;
}

function validateViolationCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

/**
 * Lexicographic integrity veto: any positive violation count (or
 * `graphComplete: false`) outranks every score delta and blocks an improvement
 * claim.
 */
export function integrityVeto(
  input: IntegrityCheckInput = {},
): IntegrityVetoResult {
  if (!isPlainRecord(input)) {
    throw new Error("integrity check input must be an object");
  }
  const violations: Record<string, number> = {};
  const add = (key: string, value: unknown): void => {
    const count = validateViolationCount(value, `integrity ${key}`);
    violations[key] = (violations[key] ?? 0) + count;
  };
  if (input.counts !== undefined) {
    if (!isPlainRecord(input.counts)) {
      throw new Error("integrity counts must be an object mapping name -> non-negative integer");
    }
    for (const [key, value] of Object.entries(input.counts)) {
      if (key.trim().length === 0) {
        throw new Error("integrity count keys must be non-empty");
      }
      add(key, value);
    }
  }
  const record = input as unknown as Record<string, unknown>;
  for (const key of INTEGRITY_NAMED_CHECKS) {
    const value = record[key];
    if (value !== undefined) add(key, value);
  }
  let graphComplete = true;
  if (input.graphComplete !== undefined) {
    if (typeof input.graphComplete !== "boolean") {
      throw new Error("graphComplete must be a boolean");
    }
    graphComplete = input.graphComplete;
  }
  const keys = Object.keys(violations).sort(compareStrings);
  const sortedViolations: Record<string, number> = {};
  let totalViolations = 0;
  for (const key of keys) {
    const value = violations[key] ?? 0;
    sortedViolations[key] = value;
    totalViolations += value;
  }
  const failedChecks = keys.filter((key) => (violations[key] ?? 0) > 0);
  if (!graphComplete) failedChecks.push("graphComplete");
  failedChecks.sort(compareStrings);
  const vetoed = totalViolations > 0 || !graphComplete;
  return {
    vetoed,
    pass: !vetoed,
    totalViolations,
    violations: sortedViolations,
    failedChecks,
    graphComplete,
    reason: vetoed ? `integrity veto: ${failedChecks.join(", ")}` : null,
  };
}

/** Explicit alias for the lexicographic integrity veto check. */
export function lexicographicIntegrityVetoCheck(
  input: IntegrityCheckInput = {},
): IntegrityVetoResult {
  return integrityVeto(input);
}

function combineIntegrity(
  regressions: number,
  extra?: IntegrityCheckInput,
): IntegrityVetoResult {
  if (
    typeof regressions !== "number" ||
    !Number.isInteger(regressions) ||
    regressions < 0
  ) {
    throw new Error("integrityRegressions must be a non-negative integer");
  }
  if (extra !== undefined) {
    assertPlainObject(extra, "integrity must be an object");
  }
  const merged: IntegrityCheckInput = {
    ...(extra ?? {}),
    integrityRegressions: regressions + (extra?.integrityRegressions ?? 0),
  };
  return integrityVeto(merged);
}

/* --------------------------------------------------- multiple-comparison guard */

export type ComparisonRole = "primary" | "secondary" | "exploratory";

export interface PValueInput {
  id: string;
  p: number;
  primary?: boolean;
  role?: ComparisonRole;
  label?: string;
}

export interface HolmEntry {
  id: string;
  p: number;
  adjustedP: number;
  isPrimary: boolean;
  role: ComparisonRole;
  rank: number | null;
  rejectedAtAlpha: boolean;
}

export interface HolmBonferroniResult {
  alpha: number;
  familySize: number;
  entries: HolmEntry[];
  rejectedIds: string[];
  primaryId: string | null;
}

export interface HolmBonferroniOptions {
  alpha?: number;
  primaryId?: string;
}

function validatePValue(p: unknown, context: string): number {
  if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new Error(`${context} p must be a finite number in [0, 1]`);
  }
  return round12(p);
}

/**
 * Holm-Bonferroni step-down p-value adjustment for secondary/exploratory
 * slices. The single flagged primary endpoint keeps its raw p-value and is
 * excluded from the adjustment family.
 */
export function holmBonferroniAdjust(
  input: readonly PValueInput[] | Readonly<Record<string, number>>,
  options: HolmBonferroniOptions = {},
): HolmBonferroniResult {
  assertPlainObject(options, "holm options must be an object");
  const alpha = validateAlpha(options.alpha ?? P56_STATS_ALPHA);
  const alphaValue = options.alpha ?? P56_STATS_ALPHA;

  const raw: Array<{
    id: string;
    p: number;
    isPrimary: boolean;
    role: ComparisonRole;
    order: number;
  }> = [];
  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      if (!isPlainRecord(entry)) {
        throw new Error(`hypothesis ${index} must be an object`);
      }
      const record = entry as unknown as Record<string, unknown>;
      if (typeof record.id !== "string" || record.id.trim().length === 0) {
        throw new Error(`hypothesis ${index} needs a non-empty id`);
      }
      const id = record.id;
      if (raw.some((existing) => existing.id === id)) {
        throw new Error(`duplicate hypothesis id ${JSON.stringify(id)}`);
      }
      const roleRaw = record.role;
      if (
        roleRaw !== undefined &&
        roleRaw !== "primary" &&
        roleRaw !== "secondary" &&
        roleRaw !== "exploratory"
      ) {
        throw new Error(
          `hypothesis ${JSON.stringify(id)} role must be primary, secondary or exploratory`,
        );
      }
      const flaggedPrimary = record.primary === true || roleRaw === "primary";
      if (record.primary !== undefined && typeof record.primary !== "boolean") {
        throw new Error(
          `hypothesis ${JSON.stringify(id)} primary must be a boolean`,
        );
      }
      const role: ComparisonRole = flaggedPrimary
        ? "primary"
        : ((roleRaw as ComparisonRole | undefined) ?? "secondary");
      raw.push({
        id,
        p: validatePValue(record.p, `hypothesis ${JSON.stringify(id)}`),
        isPrimary: flaggedPrimary,
        role,
        order: index,
      });
    });
  } else if (isPlainRecord(input)) {
    let index = 0;
    for (const [id, value] of Object.entries(input)) {
      if (id.trim().length === 0) {
        throw new Error("hypothesis id must be non-empty");
      }
      raw.push({
        id,
        p: validatePValue(value, `hypothesis ${JSON.stringify(id)}`),
        isPrimary: false,
        role: "secondary",
        order: index,
      });
      index += 1;
    }
  } else {
    throw new Error("holmBonferroniAdjust expects an array or id -> p mapping");
  }

  if (options.primaryId !== undefined) {
    if (typeof options.primaryId !== "string" || options.primaryId.trim().length === 0) {
      throw new Error("primaryId must be a non-empty string");
    }
    const primaryEntry = raw.find((entry) => entry.id === options.primaryId);
    if (!primaryEntry) {
      throw new Error(
        `primaryId ${JSON.stringify(options.primaryId)} was not found among hypotheses`,
      );
    }
    if (raw.filter((entry) => entry.isPrimary).length > 0) {
      throw new Error(
        "conflicting primary endpoint flags: pass primary:true or primaryId, not both",
      );
    }
    primaryEntry.isPrimary = true;
    primaryEntry.role = "primary";
  }

  const primaries = raw.filter((entry) => entry.isPrimary);
  if (primaries.length > 1) {
    throw new Error(
      `at most one primary endpoint can remain unadjusted; got ${primaries.map((entry) => entry.id).join(", ")}`,
    );
  }

  const secondary = raw
    .filter((entry) => !entry.isPrimary)
    .sort((left, right) => {
      if (left.p !== right.p) return left.p - right.p;
      const byId = compareStrings(left.id, right.id);
      if (byId !== 0) return byId;
      return left.order - right.order;
    });
  const m = secondary.length;
  const adjustedById = new Map<string, { adjustedP: number; rank: number }>();
  let runningMax = 0;
  secondary.forEach((entry, index) => {
    const rank = index + 1;
    const multiplier = m - rank + 1;
    const step = entry.p * multiplier;
    runningMax = Math.max(runningMax, step);
    const adjustedP = round12(Math.min(1, runningMax));
    adjustedById.set(entry.id, { adjustedP, rank });
  });

  const entries: HolmEntry[] = raw.map((entry) => {
    if (entry.isPrimary) {
      return {
        id: entry.id,
        p: entry.p,
        adjustedP: entry.p,
        isPrimary: true,
        role: "primary",
        rank: null,
        rejectedAtAlpha: entry.p <= alphaValue,
      };
    }
    const adjusted = adjustedById.get(entry.id) ?? {
      adjustedP: 1,
      rank: m,
    };
    return {
      id: entry.id,
      p: entry.p,
      adjustedP: adjusted.adjustedP,
      isPrimary: false,
      role: entry.role,
      rank: adjusted.rank,
      rejectedAtAlpha: adjusted.adjustedP <= alphaValue,
    };
  });

  const primary = primaries[0];
  return {
    alpha,
    familySize: m,
    entries,
    rejectedIds: entries
      .filter((entry) => entry.rejectedAtAlpha)
      .map((entry) => entry.id),
    primaryId: primary ? primary.id : null,
  };
}

/* ------------------------------------------- stratified paired cluster bootstrap */

export interface ArmObservation {
  taskId?: string;
  id?: string;
  family?: string;
  class?: string;
  cluster?: string;
  repository?: string;
  scenario?: string;
  unit?: string;
  score: number;
  client?: string;
  variant?: string;
  repetition?: number | string;
}

export interface PairedClusterRow {
  taskId?: string;
  id?: string;
  family?: string;
  class?: string;
  cluster?: string;
  repository?: string;
  scenario?: string;
  unit?: string;
  before: number;
  after: number;
  client?: string;
  variant?: string;
  repetition?: number | string;
}

export interface PairedClusterOptions {
  seed?: number;
  resamples?: number;
  alpha?: number;
  tieEps?: number;
  integrityRegressions?: number;
  integrity?: IntegrityCheckInput;
}

export interface FamilyClusterSummary {
  family: string;
  nClusters: number;
  nTasks: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  unitWins: number;
  unitLosses: number;
  unitTies: number;
  lowSampleWarning: boolean;
}

export interface PairedClusterBootstrapResult {
  /** Independent units (repository/scenario clusters); never repetitions. */
  n: number;
  nClusters: number;
  nTasks: number;
  nFamilies: number;
  nObservations: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  /** Task-level descriptive wins/losses/ties. */
  wins: number;
  losses: number;
  ties: number;
  /** Independent cluster-level wins/losses/ties. */
  unitWins: number;
  unitLosses: number;
  unitTies: number;
  /** Exact two-sided sign test at the independent cluster unit. */
  signTestP: number;
  /** Exact two-sided sign test over task deltas (secondary/descriptive). */
  taskSignTestP: number;
  ci95Delta: [number, number];
  stratifiedByFamily: true;
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
  lowTaskSampleWarning: boolean;
  perFamily: Record<string, FamilyClusterSummary>;
  verdict: PairedVerdict;
  integrity: IntegrityVetoResult;
  integrityRegressions: number;
  integrityRegression: boolean;
  improvementClaim: boolean;
  seed: number;
  resamples: number;
  alpha: number;
}

interface NormalizedArmTask {
  taskId: string;
  family: string;
  cluster: string;
  observations: Array<{ occurrenceKey: string; score: number }>;
}

function normalizeClusterArm(
  rows: readonly ArmObservation[],
  side: "before" | "after",
): Map<string, NormalizedArmTask> {
  if (!Array.isArray(rows)) {
    throw new Error(`${side} must be an array of arm observations`);
  }
  const byTask = new Map<string, NormalizedArmTask>();
  rows.forEach((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`${side}[${index}] must be an object record`);
    }
    const row = raw as Record<string, unknown>;
    const context = `${side}[${index}]`;
    const taskId = resolveStringAliases(row, ["taskId", "id"], "taskId", context);
    if (taskId === null) {
      throw new Error(`${context} needs a non-empty taskId`);
    }
    const family = resolveStringAliases(row, ["family", "class"], "family", context);
    if (family === null) {
      throw new Error(
        `${context} task ${JSON.stringify(taskId)} needs a non-empty family`,
      );
    }
    const cluster =
      resolveStringAliases(
        row,
        ["cluster", "repository", "scenario", "unit"],
        "cluster identifier",
        context,
      ) ?? taskId;
    if (typeof row.score !== "number" || !Number.isFinite(row.score)) {
      throw new Error(
        `${context} task ${JSON.stringify(taskId)} score must be a finite number`,
      );
    }
    const client = optionalLabel(row.client, "client", context);
    const variant = optionalLabel(row.variant, "variant", context);
    const repetition = optionalLabel(row.repetition, "repetition", context);
    const occurrenceKey = JSON.stringify([
      taskId,
      client,
      variant,
      repetition,
    ]);
    const existing = byTask.get(taskId);
    if (existing) {
      if (existing.family !== family) {
        throw new Error(
          `task ${JSON.stringify(taskId)} changed family within ${side}: ` +
            `${JSON.stringify(existing.family)} vs ${JSON.stringify(family)}`,
        );
      }
      if (existing.cluster !== cluster) {
        throw new Error(
          `task ${JSON.stringify(taskId)} changed cluster within ${side}: ` +
            `${JSON.stringify(existing.cluster)} vs ${JSON.stringify(cluster)}`,
        );
      }
      if (
        existing.observations.some(
          (entry) => entry.occurrenceKey === occurrenceKey,
        )
      ) {
        throw new Error(
          `${side} contains duplicate taskId ${JSON.stringify(taskId)}` +
            `${client !== null || variant !== null || repetition !== null ? " observation" : ""}`,
        );
      }
      existing.observations.push({ occurrenceKey, score: row.score });
    } else {
      byTask.set(taskId, {
        taskId,
        family,
        cluster,
        observations: [{ occurrenceKey, score: row.score }],
      });
    }
  });
  return byTask;
}

function splitClusterRows(
  rows: readonly PairedClusterRow[],
): { before: ArmObservation[]; after: ArmObservation[] } {
  if (!Array.isArray(rows)) {
    throw new Error("paired cluster rows must be an array");
  }
  const before: ArmObservation[] = [];
  const after: ArmObservation[] = [];
  rows.forEach((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`paired cluster row ${index} must be an object`);
    }
    const row = raw as unknown as Record<string, unknown>;
    const base = { ...row } as unknown as ArmObservation;
    before.push({ ...base, score: row.before as number });
    after.push({ ...base, score: row.after as number });
  });
  return { before, after };
}

function meanNormalizedTask(task: NormalizedArmTask): number {
  const sorted = [...task.observations].sort((left, right) =>
    compareStrings(left.occurrenceKey, right.occurrenceKey),
  );
  let total = 0;
  for (const observation of sorted) total += observation.score;
  return total / sorted.length;
}

interface TaskClusterPair {
  taskId: string;
  family: string;
  cluster: string;
  before: number;
  after: number;
  delta: number;
}

interface ClusterUnit {
  cluster: string;
  family: string;
  tasks: TaskClusterPair[];
  beforeMean: number;
  afterMean: number;
  delta: number;
}

/** Two-arm form: exact task-ID pairs over before/after observation arrays. */
export function pairedClusterBootstrap(
  before: readonly ArmObservation[],
  after: readonly ArmObservation[],
  options?: PairedClusterOptions,
): PairedClusterBootstrapResult;
/** Single-row form: paired `{taskId, family, cluster, before, after}` rows. */
export function pairedClusterBootstrap(
  rows: readonly PairedClusterRow[],
  options?: PairedClusterOptions,
): PairedClusterBootstrapResult;
export function pairedClusterBootstrap(
  first: readonly (PairedClusterRow | ArmObservation)[],
  second?: readonly ArmObservation[] | PairedClusterOptions,
  third?: PairedClusterOptions,
): PairedClusterBootstrapResult {
  if (!Array.isArray(first)) {
    throw new Error("pairedClusterBootstrap requires an array of observations");
  }
  let beforeRows: readonly ArmObservation[];
  let afterRows: readonly ArmObservation[];
  let rawOptions: PairedClusterOptions;
  if (Array.isArray(second)) {
    beforeRows = first as readonly ArmObservation[];
    afterRows = second;
    rawOptions = third ?? {};
  } else {
    const split = splitClusterRows(first as readonly PairedClusterRow[]);
    beforeRows = split.before;
    afterRows = split.after;
    rawOptions = (second as PairedClusterOptions | undefined) ?? {};
  }
  assertPlainObject(rawOptions, "pairedClusterBootstrap options must be an object");

  const seed = validateSeed(rawOptions.seed ?? P56_STATS_SEED);
  const resamples = validateResamples(
    rawOptions.resamples ?? P56_STATS_MIN_RESAMPLES,
  );
  const alpha = validateAlpha(rawOptions.alpha ?? P56_STATS_ALPHA);
  const tieEps = validateTieEps(rawOptions.tieEps ?? DEFAULT_TIE_EPS);
  const legacyRegressions = rawOptions.integrityRegressions ?? 0;
  const integrity = combineIntegrity(legacyRegressions, rawOptions.integrity);

  const beforeMap = normalizeClusterArm(beforeRows, "before");
  const afterMap = normalizeClusterArm(afterRows, "after");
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
  const tasks: TaskClusterPair[] = taskIds.map((taskId) => {
    const beforeTask = beforeMap.get(taskId);
    const afterTask = afterMap.get(taskId);
    if (!beforeTask || !afterTask) {
      throw new Error(`missing task rows for ${JSON.stringify(taskId)}`);
    }
    if (beforeTask.family !== afterTask.family) {
      throw new Error(
        `task ${JSON.stringify(taskId)} changed family between before ` +
          `(${JSON.stringify(beforeTask.family)}) and after ` +
          `(${JSON.stringify(afterTask.family)})`,
      );
    }
    if (beforeTask.cluster !== afterTask.cluster) {
      throw new Error(
        `task ${JSON.stringify(taskId)} changed cluster between before ` +
          `(${JSON.stringify(beforeTask.cluster)}) and after ` +
          `(${JSON.stringify(afterTask.cluster)})`,
      );
    }
    const beforeMean = meanNormalizedTask(beforeTask);
    const afterMean = meanNormalizedTask(afterTask);
    return {
      taskId,
      family: beforeTask.family,
      cluster: beforeTask.cluster,
      before: beforeMean,
      after: afterMean,
      delta: afterMean - beforeMean,
    };
  });

  const clusterMap = new Map<
    string,
    { family: string; tasks: TaskClusterPair[] }
  >();
  for (const task of tasks) {
    const existing = clusterMap.get(task.cluster);
    if (existing) {
      if (existing.family !== task.family) {
        throw new Error(
          `cluster ${JSON.stringify(task.cluster)} has conflicting families ` +
            `${JSON.stringify(existing.family)} and ${JSON.stringify(task.family)}`,
        );
      }
      existing.tasks.push(task);
    } else {
      clusterMap.set(task.cluster, { family: task.family, tasks: [task] });
    }
  }
  const clusterNames = [...clusterMap.keys()].sort(compareStrings);
  const clusters: ClusterUnit[] = clusterNames.map((clusterName) => {
    const entry = clusterMap.get(clusterName);
    if (!entry) throw new Error(`missing cluster ${JSON.stringify(clusterName)}`);
    const clusterTasks = [...entry.tasks].sort((left, right) =>
      compareStrings(left.taskId, right.taskId),
    );
    let beforeTotal = 0;
    let afterTotal = 0;
    let deltaTotal = 0;
    for (const task of clusterTasks) {
      beforeTotal += task.before;
      afterTotal += task.after;
      deltaTotal += task.delta;
    }
    const count = clusterTasks.length;
    return {
      cluster: clusterName,
      family: entry.family,
      tasks: clusterTasks,
      beforeMean: beforeTotal / count,
      afterMean: afterTotal / count,
      delta: deltaTotal / count,
    };
  });

  const familyMap = new Map<string, ClusterUnit[]>();
  for (const cluster of clusters) {
    const existing = familyMap.get(cluster.family);
    if (existing) existing.push(cluster);
    else familyMap.set(cluster.family, [cluster]);
  }
  const familyNames = [...familyMap.keys()].sort(compareStrings);
  const familyGroups = familyNames.map((family) => ({
    family,
    clusters: [...(familyMap.get(family) ?? [])].sort((left, right) =>
      compareStrings(left.cluster, right.cluster),
    ),
  }));

  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const task of tasks) {
    if (task.delta > tieEps) wins += 1;
    else if (task.delta < -tieEps) losses += 1;
    else ties += 1;
  }
  let unitWins = 0;
  let unitLosses = 0;
  let unitTies = 0;
  for (const cluster of clusters) {
    if (cluster.delta > tieEps) unitWins += 1;
    else if (cluster.delta < -tieEps) unitLosses += 1;
    else unitTies += 1;
  }

  const perFamily: Record<string, FamilyClusterSummary> = {};
  for (const group of familyGroups) {
    let beforeTotal = 0;
    let afterTotal = 0;
    let deltaTotal = 0;
    let familyWins = 0;
    let familyLosses = 0;
    let familyTies = 0;
    let familyUnitWins = 0;
    let familyUnitLosses = 0;
    let familyUnitTies = 0;
    let familyTasks = 0;
    for (const cluster of group.clusters) {
      beforeTotal += cluster.beforeMean;
      afterTotal += cluster.afterMean;
      deltaTotal += cluster.delta;
      if (cluster.delta > tieEps) familyUnitWins += 1;
      else if (cluster.delta < -tieEps) familyUnitLosses += 1;
      else familyUnitTies += 1;
      for (const task of cluster.tasks) {
        familyTasks += 1;
        if (task.delta > tieEps) familyWins += 1;
        else if (task.delta < -tieEps) familyLosses += 1;
        else familyTies += 1;
      }
    }
    const familyClusters = group.clusters.length;
    perFamily[group.family] = {
      family: group.family,
      nClusters: familyClusters,
      nTasks: familyTasks,
      beforeMean: round6(beforeTotal / familyClusters),
      afterMean: round6(afterTotal / familyClusters),
      meanDelta: round6(deltaTotal / familyClusters),
      wins: familyWins,
      losses: familyLosses,
      ties: familyTies,
      unitWins: familyUnitWins,
      unitLosses: familyUnitLosses,
      unitTies: familyUnitTies,
      lowSampleWarning: familyClusters < P56_STATS_MIN_CLASS_N,
    };
  }

  let beforeMean = 0;
  let afterMean = 0;
  let meanDelta = 0;
  let ci95Delta: [number, number] = [0, 0];
  if (clusters.length > 0) {
    let beforeTotal = 0;
    let afterTotal = 0;
    let deltaTotal = 0;
    for (const cluster of clusters) {
      beforeTotal += cluster.beforeMean;
      afterTotal += cluster.afterMean;
      deltaTotal += cluster.delta;
    }
    beforeMean = beforeTotal / clusters.length;
    afterMean = afterTotal / clusters.length;
    meanDelta = deltaTotal / clusters.length;

    const rng = mulberry32(seed);
    const samples = new Array<number>(resamples);
    for (let r = 0; r < resamples; r += 1) {
      let drawTotal = 0;
      let drawCount = 0;
      for (const group of familyGroups) {
        const k = group.clusters.length;
        if (k === 0) continue;
        for (let i = 0; i < k; i += 1) {
          const index = Math.min(k - 1, Math.floor(rng() * k));
          const unit = group.clusters[index];
          if (unit) {
            drawTotal += unit.delta;
            drawCount += 1;
          }
        }
      }
      samples[r] = drawCount > 0 ? drawTotal / drawCount : 0;
    }
    samples.sort((left, right) => left - right);
    const low = quantileSorted(samples, alpha / 2);
    const high = quantileSorted(samples, 1 - alpha / 2);
    ci95Delta = [round6(low), round6(high)];
  }

  let verdict: PairedVerdict = "inconclusive";
  if (ci95Delta[0] > 0) verdict = "improved";
  else if (ci95Delta[1] < 0) verdict = "regressed";
  const nClusters = clusters.length;
  return {
    n: nClusters,
    nClusters,
    nTasks: tasks.length,
    nFamilies: familyNames.length,
    nObservations: beforeRows.length + afterRows.length,
    beforeMean: round6(beforeMean),
    afterMean: round6(afterMean),
    meanDelta: round6(meanDelta),
    wins,
    losses,
    ties,
    unitWins,
    unitLosses,
    unitTies,
    signTestP: exactSignTestP(unitWins, unitLosses),
    taskSignTestP: exactSignTestP(wins, losses),
    ci95Delta,
    stratifiedByFamily: true,
    lowSampleWarning: nClusters < P56_STATS_MIN_CLASS_N,
    lowClusterWarning: nClusters < P56_STATS_MIN_CLASS_N,
    lowTaskSampleWarning: tasks.length < P56_STATS_MIN_CLASS_N,
    perFamily,
    verdict,
    integrity,
    integrityRegressions: integrity.totalViolations,
    integrityRegression: integrity.vetoed,
    improvementClaim: verdict === "improved" && !integrity.vetoed,
    seed,
    resamples,
    alpha,
  };
}

/* ------------------------------------------- equal-weight macro-suite bootstrap */

export interface PairedSuiteQueryRow {
  suite: string;
  queryId?: string;
  id?: string;
  taskId?: string;
  before: number;
  after: number;
}

export interface SuiteQueryObservation {
  suite: string;
  queryId?: string;
  id?: string;
  taskId?: string;
  score: number;
}

export interface MacroSuiteOptions {
  seed?: number;
  resamples?: number;
  alpha?: number;
  tieEps?: number;
  core5Suites?: readonly string[];
  all7Suites?: readonly string[];
  integrityRegressions?: number;
  integrity?: IntegrityCheckInput;
}

export interface LadderDeltaBlock {
  suites: string[];
  suiteWeights: Record<string, number>;
  nQueries: number;
  beforeComposite: number;
  afterComposite: number;
  meanDelta: number;
  ci95Delta: [number, number];
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  lowSampleWarning: boolean;
  lowSampleSuites: string[];
  verdict: PairedVerdict;
  improvementClaim: boolean;
}

export interface SuiteMacroSummary {
  suite: string;
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  ci95Delta: [number, number];
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  lowSampleWarning: boolean;
  inCore5: boolean;
  inAll7: boolean;
}

export interface PairedMacroSuiteResult {
  core5: LadderDeltaBlock;
  all7: LadderDeltaBlock;
  perSuite: Record<string, SuiteMacroSummary>;
  nQueries: number;
  equalWeight: true;
  seed: number;
  resamples: number;
  alpha: number;
  integrity: IntegrityVetoResult;
  integrityRegressions: number;
  integrityRegression: boolean;
  improvementClaim: boolean;
}

interface NormalizedMacroArmQuery {
  suite: string;
  queryId: string;
  key: string;
  score: number;
}

function normalizeMacroArm(
  rows: readonly SuiteQueryObservation[],
  side: "before" | "after",
): Map<string, NormalizedMacroArmQuery> {
  if (!Array.isArray(rows)) {
    throw new Error(`${side} must be an array of suite query observations`);
  }
  const byKey = new Map<string, NormalizedMacroArmQuery>();
  rows.forEach((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`${side}[${index}] must be an object record`);
    }
    const row = raw as Record<string, unknown>;
    const context = `${side}[${index}]`;
    const suite = resolveStringAliases(row, ["suite"], "suite", context);
    if (suite === null) {
      throw new Error(`${context} needs a non-empty suite`);
    }
    const queryId = resolveStringAliases(
      row,
      ["queryId", "id", "taskId"],
      "queryId",
      context,
    );
    if (queryId === null) {
      throw new Error(`${context} needs a non-empty queryId`);
    }
    if (typeof row.score !== "number" || !Number.isFinite(row.score)) {
      throw new Error(
        `${context} query (${JSON.stringify(suite)}, ${JSON.stringify(queryId)}) score must be a finite number`,
      );
    }
    const key = `${suite}\u0000${queryId}`;
    if (byKey.has(key)) {
      throw new Error(
        `${side} contains duplicate query (${JSON.stringify(suite)}, ${JSON.stringify(queryId)})`,
      );
    }
    byKey.set(key, { suite, queryId, key, score: row.score });
  });
  return byKey;
}

function splitMacroRows(
  rows: readonly PairedSuiteQueryRow[],
): { before: SuiteQueryObservation[]; after: SuiteQueryObservation[] } {
  if (!Array.isArray(rows)) {
    throw new Error("paired suite query rows must be an array");
  }
  const before: SuiteQueryObservation[] = [];
  const after: SuiteQueryObservation[] = [];
  rows.forEach((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`paired suite query row ${index} must be an object`);
    }
    const row = raw as unknown as Record<string, unknown>;
    const base = { ...row } as unknown as SuiteQueryObservation;
    before.push({ ...base, score: row.before as number });
    after.push({ ...base, score: row.after as number });
  });
  return { before, after };
}

function normalizeSuiteList(
  value: readonly string[] | undefined,
  fallback: readonly string[],
  label: string,
): string[] {
  const list = value ?? fallback;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`${label} must be a non-empty list of suite names`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of list) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    if (seen.has(raw)) {
      throw new Error(`${label} contains duplicate suite ${JSON.stringify(raw)}`);
    }
    seen.add(raw);
    result.push(raw);
  }
  return result;
}

interface SuiteDeltaStats {
  suite: string;
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  deltas: number[];
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
}

/** Two-arm form: exact (suite, queryId) pairs over before/after observations. */
export function pairedMacroSuiteBootstrap(
  before: readonly SuiteQueryObservation[],
  after: readonly SuiteQueryObservation[],
  options?: MacroSuiteOptions,
): PairedMacroSuiteResult;
/** Single-row form: paired `{suite, queryId, before, after}` rows. */
export function pairedMacroSuiteBootstrap(
  rows: readonly PairedSuiteQueryRow[],
  options?: MacroSuiteOptions,
): PairedMacroSuiteResult;
export function pairedMacroSuiteBootstrap(
  first: readonly (PairedSuiteQueryRow | SuiteQueryObservation)[],
  second?: readonly SuiteQueryObservation[] | MacroSuiteOptions,
  third?: MacroSuiteOptions,
): PairedMacroSuiteResult {
  if (!Array.isArray(first)) {
    throw new Error("pairedMacroSuiteBootstrap requires an array of observations");
  }
  let beforeRows: readonly SuiteQueryObservation[];
  let afterRows: readonly SuiteQueryObservation[];
  let rawOptions: MacroSuiteOptions;
  if (Array.isArray(second)) {
    beforeRows = first as readonly SuiteQueryObservation[];
    afterRows = second;
    rawOptions = third ?? {};
  } else {
    const split = splitMacroRows(first as readonly PairedSuiteQueryRow[]);
    beforeRows = split.before;
    afterRows = split.after;
    rawOptions = (second as MacroSuiteOptions | undefined) ?? {};
  }
  assertPlainObject(rawOptions, "pairedMacroSuiteBootstrap options must be an object");
  const seed = validateSeed(rawOptions.seed ?? P56_STATS_SEED);
  const resamples = validateResamples(
    rawOptions.resamples ?? P56_STATS_MIN_RESAMPLES,
  );
  const alpha = validateAlpha(rawOptions.alpha ?? P56_STATS_ALPHA);
  const tieEps = validateTieEps(rawOptions.tieEps ?? DEFAULT_TIE_EPS);
  const legacyRegressions = rawOptions.integrityRegressions ?? 0;
  const integrity = combineIntegrity(legacyRegressions, rawOptions.integrity);

  const core5List = normalizeSuiteList(
    rawOptions.core5Suites,
    LADDER_CORE5_SUITES,
    "core5Suites",
  );
  const all7List = normalizeSuiteList(
    rawOptions.all7Suites,
    LADDER_ALL7_SUITES,
    "all7Suites",
  );
  const core5Set = new Set(core5List);
  const all7Set = new Set(all7List);
  for (const suite of core5List) {
    if (!all7Set.has(suite)) {
      throw new Error(
        `core5 suite ${JSON.stringify(suite)} is not present in all7Suites`,
      );
    }
  }

  const beforeMap = normalizeMacroArm(beforeRows, "before");
  const afterMap = normalizeMacroArm(afterRows, "after");
  const onlyBefore = [...beforeMap.keys()]
    .filter((key) => !afterMap.has(key))
    .sort(compareStrings);
  const onlyAfter = [...afterMap.keys()]
    .filter((key) => !beforeMap.has(key))
    .sort(compareStrings);
  if (onlyBefore.length > 0 || onlyAfter.length > 0) {
    const label = (key: string): string => {
      const entry = beforeMap.get(key) ?? afterMap.get(key);
      return entry ? `${entry.suite}/${entry.queryId}` : key;
    };
    const named = [
      ...onlyBefore.map((key) => `${label(key)} (before)`),
      ...onlyAfter.map((key) => `${label(key)} (after)`),
    ];
    let summary = named.slice(0, 5).join(", ");
    if (named.length > 5) summary += `, ... (+${named.length - 5} more)`;
    throw new Error(`mismatched query ids between before and after: ${summary}`);
  }

  const grouped = new Map<string, Array<{ queryId: string; before: number; after: number }>>();
  const allKeys = [...beforeMap.keys()].sort(compareStrings);
  for (const key of allKeys) {
    const beforeEntry = beforeMap.get(key);
    const afterEntry = afterMap.get(key);
    if (!beforeEntry || !afterEntry) {
      throw new Error(`missing query rows for ${JSON.stringify(key)}`);
    }
    if (
      beforeEntry.suite !== afterEntry.suite ||
      beforeEntry.queryId !== afterEntry.queryId
    ) {
      throw new Error(`query key mismatch for ${JSON.stringify(key)}`);
    }
    const existing = grouped.get(beforeEntry.suite);
    const pair = {
      queryId: beforeEntry.queryId,
      before: beforeEntry.score,
      after: afterEntry.score,
    };
    if (existing) existing.push(pair);
    else grouped.set(beforeEntry.suite, [pair]);
  }
  const suiteNames = [...grouped.keys()].sort(compareStrings);
  const missingSuites = all7List
    .filter((suite) => !grouped.has(suite))
    .sort(compareStrings);
  if (missingSuites.length > 0) {
    throw new Error(`missing ladder suites: ${missingSuites.join(", ")}`);
  }
  const unexpectedSuites = suiteNames.filter((suite) => !all7Set.has(suite));
  if (unexpectedSuites.length > 0) {
    throw new Error(`unexpected ladder suites: ${unexpectedSuites.join(", ")}`);
  }

  const statsBySuite = new Map<string, SuiteDeltaStats>();
  for (const suite of suiteNames) {
    const pairs = [...(grouped.get(suite) ?? [])].sort((left, right) =>
      compareStrings(left.queryId, right.queryId),
    );
    const deltas: number[] = [];
    let beforeTotal = 0;
    let afterTotal = 0;
    let deltaTotal = 0;
    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const pair of pairs) {
      const delta = pair.after - pair.before;
      deltas.push(delta);
      beforeTotal += pair.before;
      afterTotal += pair.after;
      deltaTotal += delta;
      if (delta > tieEps) wins += 1;
      else if (delta < -tieEps) losses += 1;
      else ties += 1;
    }
    const n = pairs.length;
    statsBySuite.set(suite, {
      suite,
      n,
      beforeMean: beforeTotal / n,
      afterMean: afterTotal / n,
      meanDelta: deltaTotal / n,
      deltas,
      wins,
      losses,
      ties,
      signTestP: exactSignTestP(wins, losses),
    });
  }

  const coreSorted = suiteNames.filter((suite) => core5Set.has(suite));
  const coreSamples = new Array<number>(resamples);
  const allSamples = new Array<number>(resamples);
  const suiteSamples = new Map<string, number[]>();
  for (const suite of suiteNames) {
    suiteSamples.set(suite, new Array<number>(resamples));
  }
  const rng = mulberry32(seed);
  for (let r = 0; r < resamples; r += 1) {
    const drawMeans = new Map<string, number>();
    for (const suite of suiteNames) {
      const stats = statsBySuite.get(suite);
      if (!stats) throw new Error(`missing suite stats for ${JSON.stringify(suite)}`);
      const k = stats.deltas.length;
      let drawTotal = 0;
      for (let i = 0; i < k; i += 1) {
        const index = Math.min(k - 1, Math.floor(rng() * k));
        drawTotal += stats.deltas[index] ?? 0;
      }
      const drawMean = drawTotal / k;
      drawMeans.set(suite, drawMean);
      const target = suiteSamples.get(suite);
      if (target) target[r] = drawMean;
    }
    let coreTotal = 0;
    for (const suite of coreSorted) coreTotal += drawMeans.get(suite) ?? 0;
    coreSamples[r] = coreTotal / coreSorted.length;
    let allTotal = 0;
    for (const suite of suiteNames) allTotal += drawMeans.get(suite) ?? 0;
    allSamples[r] = allTotal / suiteNames.length;
  }

  const buildBlock = (
    suites: readonly string[],
    samples: readonly number[],
  ): LadderDeltaBlock => {
    let beforeComposite = 0;
    let afterComposite = 0;
    let meanDelta = 0;
    let wins = 0;
    let losses = 0;
    let ties = 0;
    let nQueries = 0;
    const lowSampleSuites: string[] = [];
    const suiteWeights: Record<string, number> = {};
    const weight = 1 / suites.length;
    for (const suite of suites) {
      const stats = statsBySuite.get(suite);
      if (!stats) throw new Error(`missing suite stats for ${JSON.stringify(suite)}`);
      beforeComposite += stats.beforeMean;
      afterComposite += stats.afterMean;
      meanDelta += stats.meanDelta;
      wins += stats.wins;
      losses += stats.losses;
      ties += stats.ties;
      nQueries += stats.n;
      suiteWeights[suite] = weight;
      if (stats.n < P56_STATS_MIN_CLASS_N) lowSampleSuites.push(suite);
    }
    beforeComposite /= suites.length;
    afterComposite /= suites.length;
    meanDelta /= suites.length;
    lowSampleSuites.sort(compareStrings);
    const sortedSamples = [...samples].sort((left, right) => left - right);
    const ci95Delta: [number, number] = [
      round6(quantileSorted(sortedSamples, alpha / 2)),
      round6(quantileSorted(sortedSamples, 1 - alpha / 2)),
    ];
    let verdict: PairedVerdict = "inconclusive";
    if (ci95Delta[0] > 0) verdict = "improved";
    else if (ci95Delta[1] < 0) verdict = "regressed";
    return {
      suites: [...suites],
      suiteWeights,
      nQueries,
      beforeComposite: round6(beforeComposite),
      afterComposite: round6(afterComposite),
      meanDelta: round6(meanDelta),
      ci95Delta,
      wins,
      losses,
      ties,
      signTestP: exactSignTestP(wins, losses),
      lowSampleWarning: lowSampleSuites.length > 0,
      lowSampleSuites,
      verdict,
      improvementClaim: verdict === "improved" && !integrity.vetoed,
    };
  };

  const core5Block = buildBlock(core5List, coreSamples);
  const all7Block = buildBlock(all7List, allSamples);

  const perSuite: Record<string, SuiteMacroSummary> = {};
  for (const suite of suiteNames) {
    const stats = statsBySuite.get(suite);
    const samples = suiteSamples.get(suite);
    if (!stats || !samples) {
      throw new Error(`missing suite samples for ${JSON.stringify(suite)}`);
    }
    const sortedSamples = [...samples].sort((left, right) => left - right);
    perSuite[suite] = {
      suite,
      n: stats.n,
      beforeMean: round6(stats.beforeMean),
      afterMean: round6(stats.afterMean),
      meanDelta: round6(stats.meanDelta),
      ci95Delta: [
        round6(quantileSorted(sortedSamples, alpha / 2)),
        round6(quantileSorted(sortedSamples, 1 - alpha / 2)),
      ],
      wins: stats.wins,
      losses: stats.losses,
      ties: stats.ties,
      signTestP: stats.signTestP,
      lowSampleWarning: stats.n < P56_STATS_MIN_CLASS_N,
      inCore5: core5Set.has(suite),
      inAll7: all7Set.has(suite),
    };
  }

  let nQueries = 0;
  for (const stats of statsBySuite.values()) nQueries += stats.n;
  return {
    core5: core5Block,
    all7: all7Block,
    perSuite,
    nQueries,
    equalWeight: true,
    seed,
    resamples,
    alpha,
    integrity,
    integrityRegressions: integrity.totalViolations,
    integrityRegression: integrity.vetoed,
    improvementClaim:
      all7Block.improvementClaim && core5Block.verdict !== "regressed",
  };
}

/* ------------------------------------------ pilot variance & sample-size planner */

export interface PilotObservation {
  taskId?: string;
  id?: string;
  class?: string;
  family?: string;
  cluster?: string;
  repository?: string;
  scenario?: string;
  unit?: string;
  delta?: number;
  before?: number;
  after?: number;
  client?: string;
  variant?: string;
  repetition?: number | string;
}

export interface SampleSizeOptions {
  targetDelta?: number;
  alpha?: number;
  power?: number;
  minClassN?: number;
}

export interface VariancePlanMetrics {
  /** Observed pilot independent clusters. */
  clusters: number;
  /** Observed pilot task observations (repetitions averaged out). */
  observations: number;
  averageClusterSize: number;
  meanDelta: number;
  betweenVariance: number;
  withinVariance: number;
  totalVariance: number;
  /** Variance of a cluster mean: betweenVariance + withinVariance / mbar. */
  clusterAdjustedVariance: number;
  icc: number;
  designEffect: number;
  /** Required independent clusters per arm for target power. */
  requiredClusters: number;
  requiredObservations: number;
  requiredObservationsIgnoringClustering: number;
  achievedPower: number;
}

export interface ClassSamplePlan extends VariancePlanMetrics {
  class: string;
  /** Observed independent clusters in this class (flag threshold applies here). */
  n: number;
  observedClusters: number;
  lowSampleWarning: boolean;
}

export interface ConfirmatorySampleSizePlan extends VariancePlanMetrics {
  targetDelta: number;
  alpha: number;
  power: number;
  minClassN: number;
  /** Required independent clusters per arm (same as requiredClusters). */
  n: number;
  observedClusters: number;
  perClass: Record<string, ClassSamplePlan>;
  flaggedClasses: string[];
  lowSampleWarning: boolean;
}

interface NormalizedPilotTask {
  taskId: string;
  className: string;
  cluster: string;
  observations: Array<{ occurrenceKey: string; delta: number }>;
}

function normalizePilotObservations(
  rows: readonly PilotObservation[],
): NormalizedPilotTask[] {
  if (!Array.isArray(rows)) {
    throw new Error("planConfirmatorySampleSize requires an array of pilot observations");
  }
  if (rows.length === 0) {
    throw new Error("planConfirmatorySampleSize needs at least one pilot observation");
  }
  const byTask = new Map<string, NormalizedPilotTask>();
  rows.forEach((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new Error(`pilot[${index}] must be an object record`);
    }
    const row = raw as Record<string, unknown>;
    const context = `pilot[${index}]`;
    const explicitTaskId = resolveStringAliases(
      row,
      ["taskId", "id"],
      "taskId",
      context,
    );
    const taskId = explicitTaskId ?? `pilot-row-${index}`;
    const className =
      resolveStringAliases(row, ["class", "family"], "class", context) ?? "all";
    const cluster =
      resolveStringAliases(
        row,
        ["cluster", "repository", "scenario", "unit"],
        "cluster identifier",
        context,
      ) ?? taskId;
    let deltaValue: number;
    if (row.delta !== undefined) {
      if (typeof row.delta !== "number" || !Number.isFinite(row.delta)) {
        throw new Error(
          `${context} task ${JSON.stringify(taskId)} delta must be a finite number`,
        );
      }
      deltaValue = row.delta;
    } else {
      if (
        typeof row.before !== "number" ||
        !Number.isFinite(row.before) ||
        typeof row.after !== "number" ||
        !Number.isFinite(row.after)
      ) {
        throw new Error(
          `${context} task ${JSON.stringify(taskId)} needs a finite delta or finite before and after scores`,
        );
      }
      deltaValue = row.after - row.before;
    }
    const client = optionalLabel(row.client, "client", context);
    const variant = optionalLabel(row.variant, "variant", context);
    const repetition = optionalLabel(row.repetition, "repetition", context);
    const occurrenceKey = JSON.stringify([
      taskId,
      client,
      variant,
      repetition,
    ]);
    const existing = byTask.get(taskId);
    if (existing) {
      if (existing.className !== className) {
        throw new Error(
          `task ${JSON.stringify(taskId)} changed class within pilot: ` +
            `${JSON.stringify(existing.className)} vs ${JSON.stringify(className)}`,
        );
      }
      if (existing.cluster !== cluster) {
        throw new Error(
          `task ${JSON.stringify(taskId)} changed cluster within pilot: ` +
            `${JSON.stringify(existing.cluster)} vs ${JSON.stringify(cluster)}`,
        );
      }
      if (
        existing.observations.some(
          (entry) => entry.occurrenceKey === occurrenceKey,
        )
      ) {
        throw new Error(
          `pilot contains duplicate taskId ${JSON.stringify(taskId)}` +
            `${client !== null || variant !== null || repetition !== null ? " observation" : ""}`,
        );
      }
      existing.observations.push({ occurrenceKey, delta: deltaValue });
    } else {
      byTask.set(taskId, {
        taskId,
        className,
        cluster,
        observations: [{ occurrenceKey, delta: deltaValue }],
      });
    }
  });

  const tasks: NormalizedPilotTask[] = [];
  const taskIds = [...byTask.keys()].sort(compareStrings);
  for (const taskId of taskIds) {
    const entry = byTask.get(taskId);
    if (!entry) continue;
    entry.observations.sort((left, right) =>
      compareStrings(left.occurrenceKey, right.occurrenceKey),
    );
    tasks.push(entry);
  }
  return tasks;
}

interface ClusterVarianceStats {
  clusters: number;
  observations: number;
  averageClusterSize: number;
  mean: number;
  betweenVariance: number;
  withinVariance: number;
  totalVariance: number;
  icc: number;
  designEffect: number;
  clusterAdjustedVariance: number;
}

function computeClusterVariance(
  groups: ReadonlyArray<{ cluster: string; values: readonly number[] }>,
): ClusterVarianceStats {
  const k = groups.length;
  if (k === 0) throw new Error("variance analysis needs at least one cluster");
  let n = 0;
  let totalSum = 0;
  const means: number[] = [];
  for (const group of groups) {
    if (group.values.length === 0) {
      throw new Error(`cluster ${JSON.stringify(group.cluster)} has no observations`);
    }
    let sum = 0;
    for (const value of group.values) sum += value;
    means.push(sum / group.values.length);
    n += group.values.length;
    totalSum += sum;
  }
  const grandMean = totalSum / n;
  let ssb = 0;
  groups.forEach((group, index) => {
    const mean = means[index] ?? 0;
    const diff = mean - grandMean;
    ssb += group.values.length * diff * diff;
  });
  let ssw = 0;
  groups.forEach((group, index) => {
    const mean = means[index] ?? 0;
    for (const value of group.values) {
      const diff = value - mean;
      ssw += diff * diff;
    }
  });
  const dfB = k - 1;
  const dfW = n - k;
  const msb = dfB > 0 ? ssb / dfB : 0;
  const msw = dfW > 0 ? ssw / dfW : 0;
  const mbar = n / k;
  let sumM2 = 0;
  for (const group of groups) sumM2 += group.values.length * group.values.length;
  const n0 = k > 1 ? (n - sumM2 / n) / (k - 1) : mbar;
  const betweenVariance =
    k > 1 && n0 > 0 ? Math.max(0, (msb - msw) / n0) : 0;
  const withinVariance = msw;
  const totalVariance = betweenVariance + withinVariance;
  const icc =
    k > 1 && n > k && totalVariance > 0
      ? Math.min(1, Math.max(0, betweenVariance / totalVariance))
      : 0;
  const designEffect = 1 + (mbar - 1) * icc;
  const clusterAdjustedVariance = betweenVariance + withinVariance / mbar;
  return {
    clusters: k,
    observations: n,
    averageClusterSize: mbar,
    mean: grandMean,
    betweenVariance,
    withinVariance,
    totalVariance,
    icc,
    designEffect,
    clusterAdjustedVariance,
  };
}

function safeCeil(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("required sample size is not finite");
  }
  return Math.max(1, Math.ceil(value - 1e-12));
}

function requiredIndependentClusters(
  variance: number,
  deltaMagnitude: number,
  zSum: number,
): number {
  if (!(variance > 0)) return 1;
  const raw = (zSum * zSum * variance) / (deltaMagnitude * deltaMagnitude);
  return safeCeil(raw);
}

function buildVarianceMetrics(
  variance: ClusterVarianceStats,
  deltaMagnitude: number,
  alpha: number,
  zSum: number,
): VariancePlanMetrics {
  const requiredClusters = requiredIndependentClusters(
    variance.clusterAdjustedVariance,
    deltaMagnitude,
    zSum,
  );
  const requiredObservations = safeCeil(
    requiredClusters * variance.averageClusterSize,
  );
  const requiredObservationsIgnoringClustering = requiredIndependentClusters(
    variance.totalVariance,
    deltaMagnitude,
    zSum,
  );
  const powerAtN = twoSidedPairedPower(
    requiredClusters,
    deltaMagnitude,
    variance.clusterAdjustedVariance,
    alpha,
  );
  return {
    clusters: variance.clusters,
    observations: variance.observations,
    averageClusterSize: round6(variance.averageClusterSize),
    meanDelta: round6(variance.mean),
    betweenVariance: round6(variance.betweenVariance),
    withinVariance: round6(variance.withinVariance),
    totalVariance: round6(variance.totalVariance),
    clusterAdjustedVariance: round6(variance.clusterAdjustedVariance),
    icc: round6(variance.icc),
    designEffect: round6(variance.designEffect),
    requiredClusters,
    requiredObservations,
    requiredObservationsIgnoringClustering,
    achievedPower: round6(powerAtN),
  };
}

/**
 * Pilot variance and power planner: one-way random-effects ANOVA over
 * task-level paired deltas nested in independent repository/scenario clusters.
 * Returns ICC, design effect, cluster-adjusted variance and the independent
 * cluster count needed for 80% power at delta +0.10 (two-sided alpha 0.05);
 * any class with fewer than `minClassN` (default 30) independent clusters is
 * flagged.
 */
export function planConfirmatorySampleSize(
  observations: readonly PilotObservation[],
  options: SampleSizeOptions = {},
): ConfirmatorySampleSizePlan {
  assertPlainObject(options, "sample-size options must be an object");
  const targetDelta = options.targetDelta ?? P56_STATS_TARGET_DELTA;
  if (
    typeof targetDelta !== "number" ||
    !Number.isFinite(targetDelta) ||
    targetDelta === 0
  ) {
    throw new Error("targetDelta must be a finite non-zero number");
  }
  const deltaMagnitude = Math.abs(targetDelta);
  const alpha = validateAlpha(options.alpha ?? P56_STATS_ALPHA);
  const power = options.power ?? P56_STATS_TARGET_POWER;
  if (typeof power !== "number" || !Number.isFinite(power) || !(power > 0 && power < 1)) {
    throw new Error("power must be in (0, 1)");
  }
  const minClassN = options.minClassN ?? P56_STATS_MIN_CLASS_N;
  if (!Number.isInteger(minClassN) || minClassN < 1) {
    throw new Error("minClassN must be a positive integer");
  }

  const tasks = normalizePilotObservations(observations);
  const clusterClass = new Map<string, string>();
  for (const task of tasks) {
    const existing = clusterClass.get(task.cluster);
    if (existing !== undefined && existing !== task.className) {
      throw new Error(
        `cluster ${JSON.stringify(task.cluster)} is assigned to conflicting classes ` +
          `${JSON.stringify(existing)} and ${JSON.stringify(task.className)}`,
      );
    }
    clusterClass.set(task.cluster, task.className);
  }

  const taskDeltas: Array<{
    taskId: string;
    className: string;
    cluster: string;
    delta: number;
  }> = tasks.map((task) => {
    let total = 0;
    for (const observation of task.observations) total += observation.delta;
    return {
      taskId: task.taskId,
      className: task.className,
      cluster: task.cluster,
      delta: total / task.observations.length,
    };
  });

  const clusterValues = new Map<string, { className: string; values: number[] }>();
  for (const task of taskDeltas) {
    const existing = clusterValues.get(task.cluster);
    if (existing) existing.values.push(task.delta);
    else
      clusterValues.set(task.cluster, {
        className: task.className,
        values: [task.delta],
      });
  }
  const clusterNames = [...clusterValues.keys()].sort(compareStrings);
  const overallGroups = clusterNames.map((cluster) => {
    const entry = clusterValues.get(cluster);
    if (!entry) throw new Error(`missing cluster ${JSON.stringify(cluster)}`);
    return { cluster, values: entry.values };
  });
  const overallVariance = computeClusterVariance(overallGroups);
  const zSum =
    normalQuantile(1 - alpha / 2) + normalQuantile(power);
  const overallMetrics = buildVarianceMetrics(
    overallVariance,
    deltaMagnitude,
    alpha,
    zSum,
  );

  const classClusters = new Map<string, Map<string, number[]>>();
  for (const task of taskDeltas) {
    let classMap = classClusters.get(task.className);
    if (!classMap) {
      classMap = new Map<string, number[]>();
      classClusters.set(task.className, classMap);
    }
    const values = classMap.get(task.cluster);
    if (values) values.push(task.delta);
    else classMap.set(task.cluster, [task.delta]);
  }
  const classNames = [...classClusters.keys()].sort(compareStrings);
  const perClass: Record<string, ClassSamplePlan> = {};
  const flaggedClasses: string[] = [];
  for (const className of classNames) {
    const classMap = classClusters.get(className);
    if (!classMap) continue;
    const names = [...classMap.keys()].sort(compareStrings);
    const groups = names.map((cluster) => ({
      cluster,
      values: classMap.get(cluster) ?? [],
    }));
    const classVariance = computeClusterVariance(groups);
    const metrics = buildVarianceMetrics(
      classVariance,
      deltaMagnitude,
      alpha,
      zSum,
    );
    const lowSampleWarning = classVariance.clusters < minClassN;
    perClass[className] = {
      class: className,
      ...metrics,
      n: classVariance.clusters,
      observedClusters: classVariance.clusters,
      lowSampleWarning,
    };
    if (lowSampleWarning) flaggedClasses.push(className);
  }

  return {
    ...overallMetrics,
    targetDelta,
    alpha,
    power,
    minClassN,
    n: overallMetrics.requiredClusters,
    observedClusters: overallMetrics.clusters,
    perClass,
    flaggedClasses,
    lowSampleWarning:
      overallMetrics.clusters < minClassN || flaggedClasses.length > 0,
  };
}
