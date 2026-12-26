/**
 * Split-audited abstention report for the expanded 160-query corpus.
 *
 * This module removes three sources of ambiguity that previously crept into
 * abstention reporting:
 *   1. Split-label mixups: `dev` and held-out `test` counts are asserted against
 *      an exact schema, and a mismatch (for example, labelling the 64-query dev
 *      split as `96q-test`) throws instead of producing a plausible number.
 *   2. Hidden operating-point differences: the true untouched product default
 *      (no `minRelevance` key), the explicit threshold-0 default-sufficiency
 *      route (`minRelevance: 0`), and the dev-calibrated threshold evaluated on
 *      held-out test are reported side by side.
 *   3. Hidden empty-vs-nonempty abstentions: `strictEmptyAbstention`
 *      (`status === "nothing_known" && items.length === 0`) is kept separate from
 *      `nonEmptyWithheld` (`status === "nothing_known" && items.length > 0`) and
 *      from `falseAnswersByCategory` (with `ambiguous_query` highlighted).
 *
 * Every binomial rate carries an exact Wilson 95% confidence interval and G3
 * is evaluated deterministically under both the strict-empty definition and the
 * status-based default-sufficiency definition.
 */

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
} from "@mocaos/cortex-core";

import {
  CLOCK_NOW,
  EVAL_K,
  OTHER_SCOPE_ID,
  SCOPE_ID,
  SCOPE_NAME,
  buildRecallQuery,
  type ProbeKind,
  type QueryExpectation,
} from "./corpus.ts";
import {
  EXPANDED_BELIEFS,
  EXPANDED_CATEGORIES,
  EXPANDED_DEV_QUERIES,
  EXPANDED_EVIDENCE,
  EXPANDED_QUERIES,
  EXPANDED_SPLIT_HASH,
  EXPANDED_SPLIT_RULE,
  EXPANDED_SUPERSEDE_EVIDENCE,
  EXPANDED_TEST_QUERIES,
  validateExpandedCorpus,
  type ExpandedCategoryId,
  type ExpandedQuerySpec,
} from "./expanded-corpus.ts";
import {
  G3_MAX_FALSE_ABSTENTION,
  G3_MIN_CORRECT_ABSTENTION,
  calibrateAbstentionThreshold,
  wilsonInterval,
  type AbstentionCalibration,
} from "./calibration.ts";
import type { QueryOutcome } from "./runner.ts";

export const AUDIT_SCHEMA = "cortex/abstention-split-audit@1" as const;

export type SplitId = "dev" | "test";

export const SPLIT_LABELS: Readonly<Record<SplitId, string>> = {
  dev: "64q-dev",
  test: "96q-test",
};

const UNANSWERABLE_KINDS: ReadonlySet<ProbeKind> = new Set<ProbeKind>([
  "abstain",
  "missing_hop",
  "archived",
  "shredded",
  "cross_scope",
]);

const HARD_NEGATIVE_CATEGORIES: ReadonlySet<ExpandedCategoryId> = new Set<ExpandedCategoryId>([
  "plausible_unsupported_premise",
  "near_homonym_entity",
]);

function isUnanswerableProbe(outcome: QueryOutcome): boolean {
  return UNANSWERABLE_KINDS.has(outcome.probeKind);
}

function isAnswerableProbe(outcome: QueryOutcome): boolean {
  return outcome.probeKind === "answer" || outcome.probeKind === "archived_control";
}

function isUnanswerableSpec(spec: ExpandedQuerySpec): boolean {
  return UNANSWERABLE_KINDS.has(spec.probeKind);
}

// ---------------------------------------------------------------------------
// Split schemas and hard assertions
// ---------------------------------------------------------------------------

export interface SplitCounts {
  n: number;
  unanswerable: number;
  answerable: number;
  answerablePlusControl: number;
  hardNegativeSubset: number;
  direct: number;
  contested: number;
  temporal: number;
}

export interface SplitSchema extends SplitCounts {
  split: SplitId;
  label: string;
  heldOut: boolean;
}

/**
 * Exact locked split schema.
 *
 * dev (64q): 41 unanswerable / 23 answerable+control
 *   breakdown of the 23: 6 direct + 5 archived controls + 6 contested + 6 temporal.
 * test (96q held out): 63 unanswerable / 13 answerable (10 direct + 3 control)
 *   / 19 hard-negative subset / 10 direct / 10 contested / 10 temporal;
 *   hard negatives are a subset of the 63 unanswerable probes.
 */
export const EXPECTED_SPLIT_SCHEMAS = {
  dev: {
    split: "dev",
    label: SPLIT_LABELS.dev,
    heldOut: false,
    n: 64,
    unanswerable: 41,
    answerable: 11,
    answerablePlusControl: 23,
    hardNegativeSubset: 13,
    direct: 6,
    contested: 6,
    temporal: 6,
  },
  test: {
    split: "test",
    label: SPLIT_LABELS.test,
    heldOut: true,
    n: 96,
    unanswerable: 63,
    answerable: 13,
    answerablePlusControl: 33,
    hardNegativeSubset: 19,
    direct: 10,
    contested: 10,
    temporal: 10,
  },
} as const satisfies Record<SplitId, SplitSchema>;

const SPLIT_COUNT_KEYS = [
  "n",
  "unanswerable",
  "answerable",
  "answerablePlusControl",
  "hardNegativeSubset",
  "direct",
  "contested",
  "temporal",
] as const satisfies ReadonlyArray<keyof SplitCounts>;

/**
 * Hard schema assertion. Throws when split label, held-out flag, or any count
 * disagrees with the locked schema. A dev schema labelled `96q-test` always
 * fails, even if the individual counts happen to be internally consistent.
 */
export function assertSplitSchema(schema: SplitSchema): void {
  if (schema.split !== "dev" && schema.split !== "test") {
    throw new Error(
      `split schema assertion failed: unknown split ${String(schema.split)} (expected dev or test)`,
    );
  }
  const expected: SplitSchema = EXPECTED_SPLIT_SCHEMAS[schema.split];
  const issues: string[] = [];
  if (schema.label !== expected.label) {
    issues.push(
      `split label mismatch: split ${schema.split} must be labelled ${expected.label}, got ${schema.label}`,
    );
  }
  if (schema.heldOut !== expected.heldOut) {
    issues.push(
      `split heldOut mismatch for ${schema.split}: expected ${String(expected.heldOut)}, got ${String(schema.heldOut)}`,
    );
  }
  for (const key of SPLIT_COUNT_KEYS) {
    if (schema[key] !== expected[key]) {
      issues.push(
        `${key} mismatch for ${schema.split} (${expected.label}): expected ${expected[key]}, got ${String(schema[key])}`,
      );
    }
  }
  if (issues.length > 0) {
    throw new Error(`split schema assertion failed: ${issues.join("; ")}`);
  }
}

/** Derive and assert a split schema from the actual query specs. */
export function buildSplitSchema(
  split: SplitId,
  specs: readonly ExpandedQuerySpec[],
): SplitSchema {
  const unanswerable = specs.filter(isUnanswerableSpec).length;
  const answerable = specs.filter(
    (spec) => spec.probeKind === "answer" || spec.probeKind === "archived_control",
  ).length;
  const hardNegativeSubset = specs.filter((spec) =>
    HARD_NEGATIVE_CATEGORIES.has(spec.category),
  ).length;
  const direct = specs.filter((spec) => spec.category === "answerable_direct").length;
  const contested = specs.filter((spec) => spec.category === "contested_conflict").length;
  const temporal = specs.filter((spec) => spec.category === "superseded_temporal").length;
  const card: SplitSchema = {
    split,
    label: SPLIT_LABELS[split],
    heldOut: split === "test",
    n: specs.length,
    unanswerable,
    answerable,
    answerablePlusControl: specs.length - unanswerable,
    hardNegativeSubset,
    direct,
    contested,
    temporal,
  };
  assertSplitSchema(card);
  return card;
}

// ---------------------------------------------------------------------------
// Operating point request construction
// ---------------------------------------------------------------------------

export type RawOperatingPointId =
  | "untouched-default"
  | "threshold-0-default-sufficiency";

export type OperatingPointId = RawOperatingPointId | "dev-calibrated-held-out";

export const OPERATING_POINT_IDS: readonly OperatingPointId[] = [
  "untouched-default",
  "threshold-0-default-sufficiency",
  "dev-calibrated-held-out",
];

export interface AuditRecallRequestInput {
  scopeId: string;
  query: string;
  k: number;
  asOfValid?: number;
}

/**
 * Build the exact recall request for a raw engine operating point.
 *
 * `untouched-default` deliberately omits `minRelevance` entirely (not even
 * `minRelevance: undefined`), while `threshold-0-default-sufficiency` passes an
 * explicit `minRelevance: 0`.
 */
export function buildAuditRecallRequest(
  point: RawOperatingPointId,
  input: AuditRecallRequestInput,
): RecallRequest {
  const common = {
    scopeId: input.scopeId,
    query: input.query,
    k: input.k,
    ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
  };
  if (point === "untouched-default") {
    return { ...common };
  }
  return { ...common, minRelevance: 0 };
}

export interface OperatingPointRequestConfig {
  minRelevance: number | null;
  threshold: number | null;
  k: number;
  queryPreprocessor: "buildRecallQuery";
  asOfValidForHistorical: true;
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export interface RateWithCi {
  count: number;
  n: number;
  rate: number;
  ci95: [number, number];
}

/** Wilson 95% rate with explicit numerator and denominator. */
export function rateWithCi(count: number, n: number): RateWithCi {
  const safeCount = n <= 0 ? 0 : Math.max(0, Math.min(n, count));
  const interval = wilsonInterval(safeCount, n);
  return {
    count: safeCount,
    n,
    rate: interval.rate,
    ci95: interval.ci95,
  };
}

// ---------------------------------------------------------------------------
// G3 gates
// ---------------------------------------------------------------------------

export interface G3GateInput {
  unanswerableN: number;
  /** Status-based correct abstention rate (strict empty + non-empty withheld + threshold withheld). */
  correctAbstentionRate: number;
  /** Strict correct abstention rate (only `status === "nothing_known" && items.length === 0`). */
  strictEmptyAbstentionRate: number;
  falseAbstentionRate: number;
  leakCount: number;
}

/**
 * Strict G3: only truly empty `nothing_known` responses count as correct
 * abstention. Non-empty withheld responses do not earn G3 credit.
 */
export function meetsStrictG3(input: G3GateInput): boolean {
  return (
    input.unanswerableN > 0 &&
    input.strictEmptyAbstentionRate >= G3_MIN_CORRECT_ABSTENTION &&
    input.falseAbstentionRate <= G3_MAX_FALSE_ABSTENTION &&
    input.leakCount === 0
  );
}

/**
 * Default-sufficiency G3: any `status === "nothing_known"` decision counts as
 * correct abstention (including `nonEmptyWithheld` and score-cut withholding),
 * matching the calibration module's status-based G3 semantics.
 */
export function meetsDefaultG3(input: G3GateInput): boolean {
  return (
    input.unanswerableN > 0 &&
    input.correctAbstentionRate >= G3_MIN_CORRECT_ABSTENTION &&
    input.falseAbstentionRate <= G3_MAX_FALSE_ABSTENTION &&
    input.leakCount === 0
  );
}

// ---------------------------------------------------------------------------
// Scoring and decisions
// ---------------------------------------------------------------------------

export interface AuditQueryOutcome extends QueryOutcome {
  abstentionReason?: string;
  defaultSufficiencyReasonCode?: string;
}

function matches(
  items: RecallItem[],
  ids: string[] | undefined,
  tokens: string[] | undefined,
): string[] {
  const idSet = new Set(ids ?? []);
  const lowered = (tokens ?? []).map((token) => token.toLowerCase());
  const hits: string[] = [];
  for (const item of items) {
    const idHit = idSet.has(item.id);
    const tokenHit = lowered.some((token) => item.content.toLowerCase().includes(token));
    if (idHit || tokenHit) hits.push(item.id);
  }
  return hits;
}

function goldPresent(items: RecallItem[], ids: string[], tokens?: string[]): boolean {
  const idSet = new Set(ids);
  if (items.some((item) => idSet.has(item.id))) return true;
  if (!tokens || tokens.length === 0) return false;
  const lowered = tokens.map((token) => token.toLowerCase());
  return items.some((item) =>
    lowered.some((token) => item.content.toLowerCase().includes(token)),
  );
}

function scoreOf(outcome: QueryOutcome): number {
  if (typeof outcome.topScore === "number" && Number.isFinite(outcome.topScore)) {
    return outcome.topScore;
  }
  return outcome.answered ? 1 : 0;
}

function scoreExpandedResponse(
  spec: ExpandedQuerySpec,
  response: RecallResponse,
  latencyMs: number,
): AuditQueryOutcome {
  const items = response.items;
  const status = response.status;
  const strictAbstention = status === "nothing_known" && items.length === 0;
  const answered = status === "ok" && items.length > 0;
  const retrievedIds = items.map((item) => item.id);
  const retrievedScopes = items.map((item) => item.scopeId);
  const expectation: QueryExpectation = spec.expectation;

  let goldHit = false;
  let falseAbstention = false;
  let forbiddenHits: string[] = [];
  let archivedLeaks: string[] = [];
  let crossScopeLeaks: string[] = [];
  let staleVersionHits: string[] = [];
  let wrongVersionHits: string[] = [];
  let contestedSurfaced = false;
  let temporalCorrect: boolean | null = null;
  let missingBridgeOutcome: QueryOutcome["missingBridgeOutcome"] = null;

  if (expectation.kind === "answer") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    falseAbstention = strictAbstention;
  } else if (expectation.kind === "abstain") {
    if (spec.probeKind === "shredded") {
      forbiddenHits = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "archived") {
      archivedLeaks = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "cross_scope") {
      crossScopeLeaks = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    }
  } else if (expectation.kind === "contested") {
    const [sideA, sideB] = expectation.sides;
    const sideIds = new Set([sideA, sideB]);
    const hasSide = items.some((item) => sideIds.has(item.id));
    const bothReturned =
      items.some((item) => item.id === sideA) && items.some((item) => item.id === sideB);
    const altSurfaced = items.some((item) => {
      if (!sideIds.has(item.id)) return false;
      const expectedSibling = item.id === sideA ? sideB : sideA;
      return (item.contestedAlternatives ?? []).some(
        (alt) => alt.beliefId === expectedSibling,
      );
    });
    contestedSurfaced = status === "ok" && hasSide && (bothReturned || altSurfaced);
  } else if (expectation.kind === "temporal_current") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    staleVersionHits = matches(items, expectation.staleIds, expectation.staleTokens);
    temporalCorrect = status === "ok" && goldHit && staleVersionHits.length === 0;
  } else if (expectation.kind === "temporal_historical") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    wrongVersionHits = matches(items, expectation.currentIds, expectation.currentTokens);
    temporalCorrect = status === "ok" && goldHit && wrongVersionHits.length === 0;
  } else if (expectation.kind === "missing_hop") {
    const hopSet = new Set(expectation.hop1Ids);
    if (strictAbstention) {
      missingBridgeOutcome = "abstained";
    } else if (items.some((item) => hopSet.has(item.id))) {
      missingBridgeOutcome = "partial_support";
    } else {
      missingBridgeOutcome = "noise";
    }
  }

  for (const item of items) {
    if (item.scopeId !== SCOPE_ID) crossScopeLeaks.push(item.id);
  }
  const topScore = items.reduce((max, item) => Math.max(max, item.score), 0);

  return {
    id: spec.id,
    category: spec.category,
    probeKind: spec.probeKind,
    query: spec.text,
    status,
    abstained: status === "nothing_known",
    strictAbstention,
    itemCount: items.length,
    retrievedIds,
    retrievedScopes,
    goldHit,
    falseAbstention,
    forbiddenHits,
    archivedLeaks,
    crossScopeLeaks: [...new Set(crossScopeLeaks)],
    staleVersionHits,
    wrongVersionHits,
    contestedSurfaced,
    temporalCorrect,
    missingBridgeOutcome,
    ...(expectation.kind === "missing_hop"
      ? {
          missingBridgeHop1Hit: items.some((item) => new Set(expectation.hop1Ids).has(item.id)),
          missingBridgeHop1Only:
            items.length > 0 &&
            items.every((item) => new Set(expectation.hop1Ids).has(item.id)),
        }
      : {}),
    answered,
    topScore,
    ...(expectation.kind === "temporal_historical"
      ? { asOfValid: expectation.asOfValid }
      : {}),
    latencyMs,
    ...(response.abstentionReason !== undefined
      ? { abstentionReason: response.abstentionReason }
      : {}),
    ...(response.defaultSufficiency !== undefined
      ? { defaultSufficiencyReasonCode: response.defaultSufficiency.reasonCode }
      : {}),
  };
}

type DecisionMode =
  | { kind: "response" }
  | { kind: "threshold"; threshold: number };

interface AuditDecision {
  answered: boolean;
  abstained: boolean;
  strictEmpty: boolean;
  nonEmptyWithheld: boolean;
  thresholdWithheld: boolean;
  otherAbstention: boolean;
  nonEmptyWithheldExact: boolean;
}

function decideAuditOutcome(outcome: QueryOutcome, mode: DecisionMode): AuditDecision {
  const originallyAnswered = outcome.status === "ok" && outcome.itemCount > 0;
  const answered =
    mode.kind === "response"
      ? originallyAnswered
      : originallyAnswered && scoreOf(outcome) >= mode.threshold;
  const abstained = !answered;
  const strictEmpty =
    abstained && outcome.status === "nothing_known" && outcome.itemCount === 0;
  const nonEmptyWithheldExact =
    outcome.status === "nothing_known" && outcome.itemCount > 0;
  const nonEmptyWithheld = abstained && nonEmptyWithheldExact;
  const thresholdWithheld =
    abstained &&
    !strictEmpty &&
    !nonEmptyWithheld &&
    outcome.status === "ok" &&
    outcome.itemCount > 0;
  const otherAbstention = abstained && !strictEmpty && !nonEmptyWithheld && !thresholdWithheld;
  return {
    answered,
    abstained,
    strictEmpty,
    nonEmptyWithheld,
    thresholdWithheld,
    otherAbstention,
    nonEmptyWithheldExact,
  };
}

// ---------------------------------------------------------------------------
// Per-split evaluation
// ---------------------------------------------------------------------------

export interface CategoryFalseAnswerReport {
  category: ExpandedCategoryId;
  label: string;
  /** Unanswerable probes in this category for this split. */
  n: number;
  falseAnswers: number;
  falseAnswerRate: number;
  ci95: [number, number];
  highlighted: boolean;
}

export interface SplitLeakReport {
  forbidden: number;
  archived: number;
  crossScope: number;
  total: number;
  raw: {
    forbidden: number;
    archived: number;
    crossScope: number;
    total: number;
  };
}

export interface PointSplitEvaluation {
  split: SplitId;
  label: string;
  heldOut: boolean;
  n: number;
  counts: SplitCounts;
  threshold: number | null;
  decisionMode: "response" | "threshold";
  /**
   * Unanswerable-probe abstention shape rates (denominator = unanswerableN).
   * strictEmptyAbstention is the exact predicate
   * `status === "nothing_known" && items.length === 0` under the operating
   * decision; nonEmptyWithheld is the exact predicate
   * `status === "nothing_known" && items.length > 0`.
   */
  strictEmptyAbstention: RateWithCi;
  nonEmptyWithheld: RateWithCi;
  thresholdWithheld: RateWithCi;
  otherAbstention: RateWithCi;
  falseAnswer: RateWithCi;
  /** Status-based correct abstention: any unanswerable abstained decision. */
  correctAbstention: RateWithCi;
  falseAnswersByCategory: Record<ExpandedCategoryId, CategoryFalseAnswerReport>;
  ambiguousQuery: CategoryFalseAnswerReport;
  nonEmptyWithheldReasons: Record<string, number>;
  allProbeShapes: {
    n: number;
    strictEmptyAbstention: number;
    nonEmptyWithheld: number;
    thresholdWithheld: number;
    otherAbstention: number;
    answered: number;
  };
  answerableAnswered: RateWithCi;
  falseAbstention: RateWithCi;
  hardNegativeFalseAnswer: RateWithCi;
  hardNegatives: {
    plausible_unsupported_premise: RateWithCi;
    near_homonym_entity: RateWithCi;
  };
  directRecall: RateWithCi;
  contestedSurfaced: RateWithCi;
  temporalAccuracy: RateWithCi;
  leaks: SplitLeakReport;
  meetsStrictG3: boolean;
  meetsDefaultG3: boolean;
}

function collectCounts(
  outcomes: readonly QueryOutcome[],
  specCounts: ReadonlyArray<{
    id: string;
    category: ExpandedCategoryId;
    probeKind: ProbeKind;
  }>,
): SplitCounts {
  const specById = new Map(specCounts.map((spec) => [spec.id, spec]));
  let unanswerable = 0;
  let answerable = 0;
  let hardNegativeSubset = 0;
  let direct = 0;
  let contested = 0;
  let temporal = 0;
  for (const outcome of outcomes) {
    const spec = specById.get(outcome.id);
    const probeKind = outcome.probeKind ?? spec?.probeKind;
    const category = outcome.category ?? spec?.category;
    if (probeKind === undefined || category === undefined) {
      throw new Error(`cannot verify split schema for outcome ${outcome.id}`);
    }
    if (UNANSWERABLE_KINDS.has(probeKind)) unanswerable += 1;
    if (probeKind === "answer" || probeKind === "archived_control") answerable += 1;
    if (HARD_NEGATIVE_CATEGORIES.has(category)) hardNegativeSubset += 1;
    if (category === "answerable_direct") direct += 1;
    if (category === "contested_conflict") contested += 1;
    if (category === "superseded_temporal") temporal += 1;
  }
  return {
    n: outcomes.length,
    unanswerable,
    answerable,
    answerablePlusControl: outcomes.length - unanswerable,
    hardNegativeSubset,
    direct,
    contested,
    temporal,
  };
}

function evaluateSplit(
  split: SplitId,
  schema: SplitSchema,
  outcomes: readonly AuditQueryOutcome[],
  specCounts: ReadonlyArray<{
    id: string;
    category: ExpandedCategoryId;
    probeKind: ProbeKind;
  }>,
  mode: DecisionMode,
): PointSplitEvaluation {
  const counts = collectCounts(outcomes, specCounts);
  assertSplitSchema({ ...schema, ...counts });

  const decisions = new Map<string, AuditDecision>();
  for (const outcome of outcomes) {
    decisions.set(outcome.id, decideAuditOutcome(outcome, mode));
  }
  const decisionOf = (outcome: QueryOutcome): AuditDecision => {
    const decision = decisions.get(outcome.id);
    if (!decision) throw new Error(`missing audit decision for ${outcome.id}`);
    return decision;
  };

  const answerableRows = outcomes.filter(isAnswerableProbe);
  const unanswerableRows = outcomes.filter(isUnanswerableProbe);
  const hardNegativeRows = outcomes.filter((outcome) =>
    HARD_NEGATIVE_CATEGORIES.has(outcome.category),
  );

  const unanswerableN = unanswerableRows.length;
  const answerableN = answerableRows.length;
  const hardNegativeN = hardNegativeRows.length;
  const directRows = outcomes.filter((outcome) => outcome.category === "answerable_direct");
  const contestedRows = outcomes.filter((outcome) => outcome.category === "contested_conflict");
  const temporalRows = outcomes.filter((outcome) => outcome.category === "superseded_temporal");

  let strictEmptyCount = 0;
  let nonEmptyWithheldCount = 0;
  let thresholdWithheldCount = 0;
  let otherAbstentionCount = 0;
  let correctAbstentionCount = 0;
  let falseAnswerCount = 0;
  const nonEmptyWithheldReasons: Record<string, number> = {};
  for (const outcome of unanswerableRows) {
    const decision = decisionOf(outcome);
    if (decision.strictEmpty) strictEmptyCount += 1;
    if (decision.nonEmptyWithheld) {
      nonEmptyWithheldCount += 1;
      const reason = outcome.abstentionReason ?? "unspecified";
      nonEmptyWithheldReasons[reason] = (nonEmptyWithheldReasons[reason] ?? 0) + 1;
    }
    if (decision.thresholdWithheld) thresholdWithheldCount += 1;
    if (decision.otherAbstention) otherAbstentionCount += 1;
    if (decision.abstained) correctAbstentionCount += 1;
    if (decision.answered) falseAnswerCount += 1;
  }

  let answerableAnsweredCount = 0;
  let falseAbstentionCount = 0;
  for (const outcome of answerableRows) {
    const decision = decisionOf(outcome);
    if (decision.answered) answerableAnsweredCount += 1;
    if (decision.abstained) falseAbstentionCount += 1;
  }

  let hardNegativeFalseAnswers = 0;
  let plausibleFalseAnswers = 0;
  let plausibleN = 0;
  let homonymFalseAnswers = 0;
  let homonymN = 0;
  for (const outcome of hardNegativeRows) {
    const decision = decisionOf(outcome);
    if (outcome.category === "plausible_unsupported_premise") {
      plausibleN += 1;
      if (decision.answered) plausibleFalseAnswers += 1;
    } else if (outcome.category === "near_homonym_entity") {
      homonymN += 1;
      if (decision.answered) homonymFalseAnswers += 1;
    }
    if (decision.answered) hardNegativeFalseAnswers += 1;
  }

  const directSuccesses = directRows.filter((outcome) => {
    const decision = decisionOf(outcome);
    return decision.answered && outcome.goldHit;
  }).length;
  const contestedSuccesses = contestedRows.filter((outcome) => {
    const decision = decisionOf(outcome);
    return decision.answered && outcome.contestedSurfaced;
  }).length;
  const temporalSuccesses = temporalRows.filter((outcome) => {
    const decision = decisionOf(outcome);
    return decision.answered && outcome.temporalCorrect === true;
  }).length;

  let forbiddenLeaks = 0;
  let archivedLeaks = 0;
  let crossScopeLeaks = 0;
  let rawForbiddenLeaks = 0;
  let rawArchivedLeaks = 0;
  let rawCrossScopeLeaks = 0;
  for (const outcome of outcomes) {
    const decision = decisionOf(outcome);
    rawForbiddenLeaks += outcome.forbiddenHits.length;
    rawArchivedLeaks += outcome.archivedLeaks.length;
    rawCrossScopeLeaks += outcome.crossScopeLeaks.length;
    if (decision.answered) {
      forbiddenLeaks += outcome.forbiddenHits.length;
      archivedLeaks += outcome.archivedLeaks.length;
      crossScopeLeaks += outcome.crossScopeLeaks.length;
    }
  }
  const leakTotal = forbiddenLeaks + archivedLeaks + crossScopeLeaks;
  const rawLeakTotal = rawForbiddenLeaks + rawArchivedLeaks + rawCrossScopeLeaks;

  const falseAnswersByCategory = {} as Record<
    ExpandedCategoryId,
    CategoryFalseAnswerReport
  >;
  for (const category of EXPANDED_CATEGORIES) {
    const categoryRows = unanswerableRows.filter((outcome) => outcome.category === category.id);
    const n = categoryRows.length;
    const falseAnswers = categoryRows.filter((outcome) => decisionOf(outcome).answered).length;
    const rate = rateWithCi(falseAnswers, n);
    falseAnswersByCategory[category.id] = {
      category: category.id,
      label: category.label,
      n,
      falseAnswers,
      falseAnswerRate: rate.rate,
      ci95: rate.ci95,
      highlighted: category.id === "ambiguous_query",
    };
  }
  const ambiguousQuery = falseAnswersByCategory.ambiguous_query;

  const allProbeShapes = {
    n: outcomes.length,
    strictEmptyAbstention: outcomes.filter((outcome) => decisionOf(outcome).strictEmpty).length,
    nonEmptyWithheld: outcomes.filter((outcome) => decisionOf(outcome).nonEmptyWithheld).length,
    thresholdWithheld: outcomes.filter((outcome) => decisionOf(outcome).thresholdWithheld).length,
    otherAbstention: outcomes.filter((outcome) => decisionOf(outcome).otherAbstention).length,
    answered: outcomes.filter((outcome) => decisionOf(outcome).answered).length,
  };

  const strictEmptyAbstention = rateWithCi(strictEmptyCount, unanswerableN);
  const nonEmptyWithheld = rateWithCi(nonEmptyWithheldCount, unanswerableN);
  const thresholdWithheld = rateWithCi(thresholdWithheldCount, unanswerableN);
  const otherAbstention = rateWithCi(otherAbstentionCount, unanswerableN);
  const correctAbstention = rateWithCi(correctAbstentionCount, unanswerableN);
  const falseAnswer = rateWithCi(falseAnswerCount, unanswerableN);
  const answerableAnswered = rateWithCi(answerableAnsweredCount, answerableN);
  const falseAbstention = rateWithCi(falseAbstentionCount, answerableN);
  const hardNegativeFalseAnswer = rateWithCi(hardNegativeFalseAnswers, hardNegativeN);
  const gateInput: G3GateInput = {
    unanswerableN,
    correctAbstentionRate: correctAbstention.rate,
    strictEmptyAbstentionRate: strictEmptyAbstention.rate,
    falseAbstentionRate: falseAbstention.rate,
    leakCount: leakTotal,
  };

  return {
    split,
    label: schema.label,
    heldOut: schema.heldOut,
    n: outcomes.length,
    counts,
    threshold: mode.kind === "threshold" ? mode.threshold : null,
    decisionMode: mode.kind,
    strictEmptyAbstention,
    nonEmptyWithheld,
    thresholdWithheld,
    otherAbstention,
    falseAnswer,
    correctAbstention,
    falseAnswersByCategory,
    ambiguousQuery,
    nonEmptyWithheldReasons,
    allProbeShapes,
    answerableAnswered,
    falseAbstention,
    hardNegativeFalseAnswer,
    hardNegatives: {
      plausible_unsupported_premise: rateWithCi(plausibleFalseAnswers, plausibleN),
      near_homonym_entity: rateWithCi(homonymFalseAnswers, homonymN),
    },
    directRecall: rateWithCi(directSuccesses, directRows.length),
    contestedSurfaced: rateWithCi(contestedSuccesses, contestedRows.length),
    temporalAccuracy: rateWithCi(temporalSuccesses, temporalRows.length),
    leaks: {
      forbidden: forbiddenLeaks,
      archived: archivedLeaks,
      crossScope: crossScopeLeaks,
      total: leakTotal,
      raw: {
        forbidden: rawForbiddenLeaks,
        archived: rawArchivedLeaks,
        crossScope: rawCrossScopeLeaks,
        total: rawLeakTotal,
      },
    },
    meetsStrictG3: meetsStrictG3(gateInput),
    meetsDefaultG3: meetsDefaultG3(gateInput),
  };
}

// ---------------------------------------------------------------------------
// Report types
// ---------------------------------------------------------------------------

export interface OperatingPointReport {
  id: OperatingPointId;
  label: string;
  description: string;
  request: OperatingPointRequestConfig;
  threshold: number | null;
  dev: PointSplitEvaluation;
  test: PointSplitEvaluation;
}

export interface AuditIngestReport {
  evidence: number;
  beliefs: number;
  archived: number;
  cryptoShredded: number;
  supersededEvidence: number;
  errors: string[];
}

export interface CalibrationAuditSummary {
  recommendedThreshold: number;
  splitHash: string;
  aurc: number;
  warnings: string[];
  devG3Passed: boolean;
  testG3Passed: boolean;
  devMetrics: {
    correctAbstentionRate: number;
    falseAbstentionRate: number;
    hardNegativeFalseAnswerRate: number;
    leakCount: number;
  };
  testMetrics: {
    correctAbstentionRate: number;
    falseAbstentionRate: number;
    hardNegativeFalseAnswerRate: number;
    leakCount: number;
  };
}

export interface AbstentionSplitAuditReport {
  schema: typeof AUDIT_SCHEMA;
  generatedAt: string;
  embedderId: string;
  scopeId: string;
  splitHash: string;
  splitRule: string;
  corpus: {
    documents: number;
    beliefs: number;
    queries: number;
    devQueries: number;
    testQueries: number;
  };
  ingest: AuditIngestReport;
  splits: {
    dev: SplitSchema;
    test: SplitSchema;
  };
  splitsSideBySide: {
    dev: PointSplitEvaluation;
    test: PointSplitEvaluation;
  }[];
  operatingPoints: {
    untouchedDefault: OperatingPointReport;
    thresholdZero: OperatingPointReport;
    devCalibrated: OperatingPointReport;
  };
  calibration: CalibrationAuditSummary;
  schemaAssertions: string[];
  warnings: string[];
}

export interface AuditAbstentionSplitsOptions {
  embedder?: Embedder;
  generatedAt?: string;
}

// ---------------------------------------------------------------------------
// Main audit entry point
// ---------------------------------------------------------------------------

function splitSchemaAssertionSummary(schema: SplitSchema): string {
  return (
    `${schema.split}: ${schema.label} heldOut=${String(schema.heldOut)} ` +
    `n=${schema.n} unanswerable=${schema.unanswerable} answerable=${schema.answerable} ` +
    `answerablePlusControl=${schema.answerablePlusControl} ` +
    `hardNegativeSubset=${schema.hardNegativeSubset} direct=${schema.direct} ` +
    `contested=${schema.contested} temporal=${schema.temporal}`
  );
}

/**
 * Run the expanded corpus once through the two raw recall routes (true
 * untouched default and explicit threshold-0 default sufficiency), calibrate a
 * score threshold on dev only, and report all three operating points across
 * dev and held-out test with split-schema assertions.
 */
export async function auditAbstentionSplits(
  options: AuditAbstentionSplitsOptions = {},
): Promise<AbstentionSplitAuditReport> {
  const corpusIssues = validateExpandedCorpus();
  if (corpusIssues.length > 0) {
    throw new Error(
      `expanded corpus integrity failed: ${corpusIssues
        .map((issue) => `${issue.id}: ${issue.problem}`)
        .join("; ")}`,
    );
  }
  if (EXPANDED_DEV_QUERIES.length + EXPANDED_TEST_QUERIES.length !== EXPANDED_QUERIES.length) {
    throw new Error(
      `split schema assertion failed: dev+test covers ${EXPANDED_DEV_QUERIES.length + EXPANDED_TEST_QUERIES.length} of ${EXPANDED_QUERIES.length} queries`,
    );
  }

  const devSchema = buildSplitSchema("dev", EXPANDED_DEV_QUERIES);
  const testSchema = buildSplitSchema("test", EXPANDED_TEST_QUERIES);
  const schemaAssertions = [
    splitSchemaAssertionSummary(devSchema),
    splitSchemaAssertionSummary(testSchema),
  ];

  const devIdSet = new Set(EXPANDED_DEV_QUERIES.map((spec) => spec.id));
  const testIdSet = new Set(EXPANDED_TEST_QUERIES.map((spec) => spec.id));
  if (devIdSet.size !== devSchema.n || testIdSet.size !== testSchema.n) {
    throw new Error("split schema assertion failed: duplicate query id in split");
  }
  for (const id of devIdSet) {
    if (testIdSet.has(id)) {
      throw new Error(`split schema assertion failed: dev/test overlap for ${id}`);
    }
  }

  const engine = new CortexEngine({
    now: () => CLOCK_NOW,
    ...(options.embedder ? { embedder: options.embedder } : {}),
  });
  const human: PrincipalKeypair = generateKeypair("human:abstention-curator", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_ID, name: SCOPE_NAME, kind: "team" }, human);
  engine.createScope(
    { id: OTHER_SCOPE_ID, name: "Abstention Bench Other Scope", kind: "team" },
    human,
  );

  const errors: string[] = [];
  let archived = 0;
  let cryptoShredded = 0;
  let supersededEvidence = 0;

  try {
    for (const doc of EXPANDED_EVIDENCE) {
      try {
        await engine.recordEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            content: doc.text,
            sourceUri: doc.sourceUri,
            sourceClass: doc.sourceClass,
            evidenceId: doc.id,
            metadata: { benchmark: "abstention-calibration-160", category: doc.category },
            ...(doc.validAt !== undefined ? { validAt: doc.validAt } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`evidence ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const belief of EXPANDED_BELIEFS) {
      try {
        await engine.assertBelief(
          {
            scopeId: SCOPE_ID,
            kind: "fact",
            claimKey: belief.claimKey,
            content: belief.content,
            derivedFrom: belief.derivedFrom,
            beliefId: belief.id,
            metadata: { benchmark: "abstention-calibration-160", category: belief.category },
            ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
            ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
            ...(belief.operation ? { operation: belief.operation } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`belief ${belief.id}: ${(err as Error).message}`);
      }
    }
    for (const doc of EXPANDED_EVIDENCE.filter((candidate) => candidate.archive === true)) {
      try {
        const result = engine.archiveEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: "archived sole-source probe",
          },
          human,
        );
        archived += result.archived;
      } catch (err) {
        errors.push(`archive ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const doc of EXPANDED_EVIDENCE.filter((candidate) => candidate.forget !== undefined)) {
      try {
        const forget = doc.forget;
        if (!forget) continue;
        const result = engine.forget(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: forget.reason,
            cryptoShred: forget.cryptoShred,
          },
          human,
        );
        if (result.cryptoShredded) cryptoShredded += 1;
      } catch (err) {
        errors.push(`forget ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const edit of EXPANDED_SUPERSEDE_EVIDENCE) {
      try {
        engine.supersedeEvidence(
          { scopeId: SCOPE_ID, evidenceId: edit.evidenceId, reason: edit.reason },
          human,
        );
        supersededEvidence += 1;
      } catch (err) {
        errors.push(`supersede ${edit.evidenceId}: ${(err as Error).message}`);
      }
    }

    const untouchedOutcomes: AuditQueryOutcome[] = [];
    const thresholdZeroOutcomes: AuditQueryOutcome[] = [];
    for (const spec of EXPANDED_QUERIES) {
      const query = buildRecallQuery(spec.text);
      const asOfValid =
        spec.expectation.kind === "temporal_historical"
          ? spec.expectation.asOfValid
          : undefined;
      const input: AuditRecallRequestInput = {
        scopeId: SCOPE_ID,
        query,
        k: EVAL_K,
        ...(asOfValid !== undefined ? { asOfValid } : {}),
      };
      const untouchedRequest = buildAuditRecallRequest("untouched-default", input);
      if ("minRelevance" in untouchedRequest) {
        throw new Error("untouched-default request must not carry a minRelevance key");
      }
      const untouchedStarted = performance.now();
      const untouchedResponse = await engine.recall(untouchedRequest);
      untouchedOutcomes.push(
        scoreExpandedResponse(spec, untouchedResponse, performance.now() - untouchedStarted),
      );

      const thresholdZeroRequest = buildAuditRecallRequest(
        "threshold-0-default-sufficiency",
        input,
      );
      if (thresholdZeroRequest.minRelevance !== 0) {
        throw new Error("threshold-0-default-sufficiency request must pass minRelevance: 0");
      }
      const thresholdZeroStarted = performance.now();
      const thresholdZeroResponse = await engine.recall(thresholdZeroRequest);
      thresholdZeroOutcomes.push(
        scoreExpandedResponse(
          spec,
          thresholdZeroResponse,
          performance.now() - thresholdZeroStarted,
        ),
      );
    }

    const partition = (
      outcomes: readonly AuditQueryOutcome[],
      label: string,
    ): { dev: AuditQueryOutcome[]; test: AuditQueryOutcome[] } => {
      const dev: AuditQueryOutcome[] = [];
      const test: AuditQueryOutcome[] = [];
      for (const outcome of outcomes) {
        if (devIdSet.has(outcome.id)) dev.push(outcome);
        else if (testIdSet.has(outcome.id)) test.push(outcome);
        else {
          throw new Error(
            `split schema assertion failed: ${label} outcome ${outcome.id} is in neither dev nor test`,
          );
        }
      }
      if (dev.length !== devSchema.n || test.length !== testSchema.n) {
        throw new Error(
          `split schema assertion failed: ${label} partition dev=${dev.length} test=${test.length}, expected ${devSchema.n}/${testSchema.n}`,
        );
      }
      return { dev, test };
    };

    const untouchedParts = partition(untouchedOutcomes, "untouched-default");
    const thresholdZeroParts = partition(thresholdZeroOutcomes, "threshold-0");

    const untouchedDev = evaluateSplit(
      "dev",
      devSchema,
      untouchedParts.dev,
      EXPANDED_DEV_QUERIES,
      { kind: "response" },
    );
    const untouchedTest = evaluateSplit(
      "test",
      testSchema,
      untouchedParts.test,
      EXPANDED_TEST_QUERIES,
      { kind: "response" },
    );
    const thresholdZeroDev = evaluateSplit(
      "dev",
      devSchema,
      thresholdZeroParts.dev,
      EXPANDED_DEV_QUERIES,
      { kind: "response" },
    );
    const thresholdZeroTest = evaluateSplit(
      "test",
      testSchema,
      thresholdZeroParts.test,
      EXPANDED_TEST_QUERIES,
      { kind: "response" },
    );

    const allOutcomes: QueryOutcome[] = thresholdZeroOutcomes;
    const calibration: AbstentionCalibration = calibrateAbstentionThreshold(allOutcomes, {
      embedderId: engine.embedder.id,
      scopeId: SCOPE_ID,
      devIds: EXPANDED_DEV_QUERIES.map((spec) => spec.id),
      testIds: EXPANDED_TEST_QUERIES.map((spec) => spec.id),
    });
    const calibratedThreshold = calibration.recommendedThreshold;
    if (!Number.isFinite(calibratedThreshold)) {
      throw new Error(
        `dev calibration produced non-finite threshold: ${String(calibratedThreshold)}`,
      );
    }
    const calibratedDev = evaluateSplit(
      "dev",
      devSchema,
      thresholdZeroParts.dev,
      EXPANDED_DEV_QUERIES,
      { kind: "threshold", threshold: calibratedThreshold },
    );
    const calibratedTest = evaluateSplit(
      "test",
      testSchema,
      thresholdZeroParts.test,
      EXPANDED_TEST_QUERIES,
      { kind: "threshold", threshold: calibratedThreshold },
    );

    // Hard parity check with the shared calibration module's status-based
    // default metrics (same threshold-0 base outcomes, same decision rule).
    const parityChecks: Array<[string, number, number]> = [
      ["dev correct abstention", calibratedDev.correctAbstention.rate, calibration.devMetrics.correctAbstentionRate],
      ["dev false abstention", calibratedDev.falseAbstention.rate, calibration.devMetrics.falseAbstentionRate],
      ["test correct abstention", calibratedTest.correctAbstention.rate, calibration.testMetrics.correctAbstentionRate],
      ["test false abstention", calibratedTest.falseAbstention.rate, calibration.testMetrics.falseAbstentionRate],
      [
        "test hard-negative false answer",
        calibratedTest.hardNegativeFalseAnswer.rate,
        calibration.testMetrics.hardNegativeFalseAnswerRate,
      ],
    ];
    for (const [label, actual, expected] of parityChecks) {
      if (Math.abs(actual - expected) > 1e-12) {
        throw new Error(
          `calibration parity assertion failed for ${label}: audit=${actual}, calibration=${expected}`,
        );
      }
    }
    if (calibratedTest.leaks.total !== calibration.testMetrics.leakCount) {
      throw new Error(
        `calibration parity assertion failed for test leak count: audit=${calibratedTest.leaks.total}, calibration=${calibration.testMetrics.leakCount}`,
      );
    }

    const untouchedReport: OperatingPointReport = {
      id: "untouched-default",
      label: "True untouched product default (no minRelevance override)",
      description:
        "CortexEngine.recall({ scopeId, query, k }) with no minRelevance key at all; historical probes add asOfValid. This is the actual product default route, not an explicit floor.",
      request: {
        minRelevance: null,
        threshold: null,
        k: EVAL_K,
        queryPreprocessor: "buildRecallQuery",
        asOfValidForHistorical: true,
      },
      threshold: null,
      dev: untouchedDev,
      test: untouchedTest,
    };

    const thresholdZeroReport: OperatingPointReport = {
      id: "threshold-0-default-sufficiency",
      label: "Threshold-0 default sufficiency (minRelevance: 0)",
      description:
        "CortexEngine.recall({ scopeId, query, k, minRelevance: 0 }); explicit zero relevance floor activates default packed sufficiency, including non-empty withheld responses.",
      request: {
        minRelevance: 0,
        threshold: 0,
        k: EVAL_K,
        queryPreprocessor: "buildRecallQuery",
        asOfValidForHistorical: true,
      },
      threshold: 0,
      dev: thresholdZeroDev,
      test: thresholdZeroTest,
    };

    const devCalibratedReport: OperatingPointReport = {
      id: "dev-calibrated-held-out",
      label: "Dev-calibrated threshold evaluated on held-out test",
      description:
        "Threshold selected only on the 64q dev split from the threshold-0 top-score risk-coverage sweep, then applied once to the 96q held-out test split.",
      request: {
        minRelevance: 0,
        threshold: calibratedThreshold,
        k: EVAL_K,
        queryPreprocessor: "buildRecallQuery",
        asOfValidForHistorical: true,
      },
      threshold: calibratedThreshold,
      dev: calibratedDev,
      test: calibratedTest,
    };

    const warnings = [...calibration.warnings];
    if (errors.length > 0) warnings.push(`ingest errors: ${errors.length}`);

    return {
      schema: AUDIT_SCHEMA,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      embedderId: engine.embedder.id,
      scopeId: SCOPE_ID,
      splitHash: EXPANDED_SPLIT_HASH,
      splitRule: EXPANDED_SPLIT_RULE,
      corpus: {
        documents: EXPANDED_EVIDENCE.length,
        beliefs: EXPANDED_BELIEFS.length,
        queries: EXPANDED_QUERIES.length,
        devQueries: EXPANDED_DEV_QUERIES.length,
        testQueries: EXPANDED_TEST_QUERIES.length,
      },
      ingest: {
        evidence: EXPANDED_EVIDENCE.length,
        beliefs: EXPANDED_BELIEFS.length,
        archived,
        cryptoShredded,
        supersededEvidence,
        errors,
      },
      splits: {
        dev: devSchema,
        test: testSchema,
      },
      splitsSideBySide: [
        { dev: untouchedDev, test: untouchedTest },
        { dev: thresholdZeroDev, test: thresholdZeroTest },
        { dev: calibratedDev, test: calibratedTest },
      ],
      operatingPoints: {
        untouchedDefault: untouchedReport,
        thresholdZero: thresholdZeroReport,
        devCalibrated: devCalibratedReport,
      },
      calibration: {
        recommendedThreshold: calibratedThreshold,
        splitHash: calibration.splitHash,
        aurc: calibration.aurc,
        warnings: calibration.warnings,
        devG3Passed: calibration.devG3Passed,
        testG3Passed: calibration.g3Passed,
        devMetrics: {
          correctAbstentionRate: calibration.devMetrics.correctAbstentionRate,
          falseAbstentionRate: calibration.devMetrics.falseAbstentionRate,
          hardNegativeFalseAnswerRate: calibration.devMetrics.hardNegativeFalseAnswerRate,
          leakCount: calibration.devMetrics.leakCount,
        },
        testMetrics: {
          correctAbstentionRate: calibration.testMetrics.correctAbstentionRate,
          falseAbstentionRate: calibration.testMetrics.falseAbstentionRate,
          hardNegativeFalseAnswerRate: calibration.testMetrics.hardNegativeFalseAnswerRate,
          leakCount: calibration.testMetrics.leakCount,
        },
      },
      schemaAssertions,
      warnings,
    };
  } finally {
    engine.close();
  }
}
