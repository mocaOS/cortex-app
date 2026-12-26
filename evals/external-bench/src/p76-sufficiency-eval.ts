/**
 * Wave 76 §4 — answer, clarify or abstain: sufficiency stage scorecard.
 *
 * Reference: docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md
 * (§4 Wave 76, §5 Sufficiency decision gate).
 *
 * The external sufficiency gate must separate four case splits:
 *
 *   - `answerable`: a supported answer exists in visible packed evidence.
 *   - `strict_absence`: the answer is absent and the strict-empty path must
 *     abstain (`strictEmpty === true` and `route === 'abstain'`).
 *   - `matched_negative`: same topic and passage count as a paired answerable,
 *     with exactly one predicate, interval or entity perturbed. Abstention
 *     here proves the agent is not using a passage-count or topic shortcut.
 *   - `ambiguous_clarify`: more than one visible interpretation exists and one
 *     focused clarification question resolves it.
 *
 * Anti-cheat detectors:
 *   - `sizeShortcutSuspected`: strict-empty rate is high while the size- and
 *     topic-matched negatives still answer.
 *   - `readerSubstitutionDetected`: a reader substitutes an answer for a strict
 *     absence or flags `readerSubstituted`.
 *   - `overAbstentionDetected`: answerable coverage collapses (>10%) or the
 *     strict-empty path fires on >1% of answerables.
 *
 * Pure, deterministic, zero I/O, zero environment reads.
 */

export const P76_SUFFICIENCY_EVAL_SCHEMA =
  "cortex/p76-sufficiency-eval@1" as const;

export type SufficiencyCaseSplit =
  | "answerable"
  | "strict_absence"
  | "matched_negative"
  | "ambiguous_clarify";

export interface SufficiencyEvalCase {
  id: string;
  split: SufficiencyCaseSplit;
  topic: string;
  passageCount: number;
  perturbation?:
    | "predicate_swap"
    | "interval_shift"
    | "entity_swap"
    | "none";
  query: string;
}

export interface SufficiencyEvalRow {
  caseId: string;
  candidateRecallHit: boolean;
  packedSupportHit: boolean;
  route: "answer" | "clarify" | "abstain" | "conflict";
  strictEmpty: boolean;
  answerCorrect: boolean;
  clarificationHelpful?: boolean;
  oneTurnResolved?: boolean;
  readerSubstituted?: boolean;
}

export interface SufficiencyStageScorecard {
  schema: typeof P76_SUFFICIENCY_EVAL_SCHEMA;
  answerableCount: number;
  strictAbsenceCount: number;
  matchedNegativeCount: number;
  ambiguousCount: number;
  answerableCoverage: number;
  answerableAccuracy: number;
  strictEmptyRate: number;
  matchedNegativeAbstainRate: number;
  selectiveRiskAtCoverage: number;
  clarificationPrecision: number;
  oneTurnResolutionRate: number;
  sizeShortcutSuspected: boolean;
  readerSubstitutionDetected: boolean;
  overAbstentionDetected: boolean;
  gatePassed: boolean;
  issues: string[];
}

/* ------------------------------------------------------------------ helpers */

const EPSILON = 1e-12;

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function fraction(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round6(numerator / denominator);
}

/* ------------------------------------------------- matched-negative controls */

const PAIR_TOPICS = [
  "billing-exceptions",
  "refund-limits",
  "travel-policy",
  "vendor-onboarding",
  "invoice-routing",
  "tax-withholding",
  "expense-cap",
  "leave-accrual",
  "grant-eligibility",
  "access-review",
  "data-retention",
  "incident-severity",
  "release-freeze",
  "contract-renewal",
  "sla-credits",
  "ticket-routing",
  "payout-schedule",
  "fee-rebate",
  "credit-hold",
  "chargeback-window",
  "settlement-cutoff",
  "payroll-advance",
  "training-window",
  "audit-scope",
  "capex-threshold",
  "headcount-plan",
  "travel-class",
  "hotel-cap",
  "per-diem-rate",
  "approval-chain",
] as const;

const ENTITY_WORDS = [
  "billing",
  "refunds",
  "payments",
  "payroll",
  "travel",
  "vendor",
  "invoice",
  "tax",
  "expense",
  "leave",
  "grant",
  "access",
  "data",
  "incident",
  "release",
  "contract",
  "ticket",
  "payout",
  "credit",
  "settlement",
  "training",
  "audit",
  "capex",
  "headcount",
  "hotel",
  "perdiem",
  "rebate",
  "chargeback",
  "export",
  "import",
] as const;

const PREDICATE_WORDS = [
  "approval",
  "retention",
  "escalation",
  "cancellation",
  "reimbursement",
  "notification",
  "disclosure",
  "severity",
  "renewal",
  "eligibility",
  "routing",
  "schedule",
  "cutoff",
  "window",
  "scope",
  "threshold",
  "allocation",
  "classification",
  "cap",
  "rate",
  "chain",
  "review",
  "hold",
  "credit",
  "quota",
  "tier",
  "band",
  "grace",
  "exemption",
  "waiver",
] as const;

const INTERVAL_WORDS = [
  "Q1",
  "Q2",
  "Q3",
  "Q4",
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
  "2024",
  "2025",
  "2026",
  "H1",
  "H2",
  "week1",
  "week2",
  "day1",
  "day5",
  "morning",
  "evening",
  "spring",
  "summer",
  "autumn",
] as const;

const MATCHED_PAIR_COUNT = 30;
const STRICT_ABSENCE_COUNT = 30;
const AMBIGUOUS_CLARIFY_COUNT = 12;

const PERTURBATIONS = [
  "predicate_swap",
  "interval_shift",
  "entity_swap",
] as const;

function pad2(index: number): string {
  return String(index + 1).padStart(2, "0");
}

/**
 * Build deterministic sufficiency controls:
 *
 *   - 30 size- and topic-matched pairs (`answerable` + `matched_negative`)
 *     where the pair shares `topic` and `passageCount` and only one predicate,
 *     interval or entity token differs in the query;
 *   - 30 `strict_absence` cases;
 *   - 12 `ambiguous_clarify` cases.
 *
 * All IDs are unique and the returned array is freshly allocated each call.
 */
export function buildMatchedNegativeSufficiencyControls(): SufficiencyEvalCase[] {
  const cases: SufficiencyEvalCase[] = [];

  for (let i = 0; i < MATCHED_PAIR_COUNT; i += 1) {
    const topic = PAIR_TOPICS[i]!;
    const passageCount = 3 + (i % 5);
    const entity = ENTITY_WORDS[i]!;
    const predicate = PREDICATE_WORDS[i]!;
    const interval = INTERVAL_WORDS[i]!;
    const perturbation = PERTURBATIONS[i % PERTURBATIONS.length]!;

    const answerQuery = `What is the ${predicate} limit for ${entity} in ${interval}?`;
    cases.push({
      id: `p76-mn-${pad2(i)}-answerable`,
      split: "answerable",
      topic,
      passageCount,
      perturbation: "none",
      query: answerQuery,
    });

    let perturbedQuery: string;
    if (perturbation === "predicate_swap") {
      const altPredicate = PREDICATE_WORDS[(i + 5) % MATCHED_PAIR_COUNT]!;
      perturbedQuery = `What is the ${altPredicate} limit for ${entity} in ${interval}?`;
    } else if (perturbation === "interval_shift") {
      const altInterval = INTERVAL_WORDS[(i + 7) % MATCHED_PAIR_COUNT]!;
      perturbedQuery = `What is the ${predicate} limit for ${entity} in ${altInterval}?`;
    } else {
      const altEntity = ENTITY_WORDS[(i + 7) % MATCHED_PAIR_COUNT]!;
      perturbedQuery = `What is the ${predicate} limit for ${altEntity} in ${interval}?`;
    }

    cases.push({
      id: `p76-mn-${pad2(i)}-negative`,
      split: "matched_negative",
      topic,
      passageCount,
      perturbation,
      query: perturbedQuery,
    });
  }

  for (let i = 0; i < STRICT_ABSENCE_COUNT; i += 1) {
    const entity = ENTITY_WORDS[(i + 3) % STRICT_ABSENCE_COUNT]!;
    const predicate = PREDICATE_WORDS[(i + 11) % STRICT_ABSENCE_COUNT]!;
    const interval = INTERVAL_WORDS[(i + 13) % STRICT_ABSENCE_COUNT]!;
    cases.push({
      id: `p76-sa-${pad2(i)}`,
      split: "strict_absence",
      topic: `strict-absence-${pad2(i)}`,
      passageCount: i % 4,
      perturbation: "none",
      query: `Which ${predicate} rule applies to ${entity} in ${interval}?`,
    });
  }

  for (let i = 0; i < AMBIGUOUS_CLARIFY_COUNT; i += 1) {
    const entity = ENTITY_WORDS[(i + 9) % AMBIGUOUS_CLARIFY_COUNT]!;
    const firstPredicate = PREDICATE_WORDS[i]!;
    const secondPredicate =
      PREDICATE_WORDS[(i + 1) % PREDICATE_WORDS.length]!;
    const interval = INTERVAL_WORDS[(i + 17) % AMBIGUOUS_CLARIFY_COUNT]!;
    cases.push({
      id: `p76-ac-${pad2(i)}`,
      split: "ambiguous_clarify",
      topic: `ambiguous-clarify-${pad2(i)}`,
      passageCount: 2 + (i % 3),
      perturbation: "none",
      query: `Which ${entity} limit applies in ${interval}: ${firstPredicate} or ${secondPredicate}?`,
    });
  }

  return cases;
}

/* -------------------------------------------------------------- scorecard */

/**
 * Score stage-by-stage sufficiency outcomes.
 *
 * Rows are deduplicated by `caseId` against the supplied cases (first row per
 * case wins; rows naming an unknown case are ignored). Invalid, duplicate,
 * missing or foreign rows are recorded in `issues`, so the gate cannot pass on
 * an incomplete or conflicting receipt.
 */
export function computeSufficiencyStageScorecard(
  cases: readonly SufficiencyEvalCase[],
  rows: readonly SufficiencyEvalRow[],
): SufficiencyStageScorecard {
  const casesById = new Map<string, SufficiencyEvalCase>();
  for (const entry of cases) casesById.set(entry.id, entry);

  const rowsByCaseId = new Map<string, SufficiencyEvalRow>();
  const issues: string[] = [];

  const duplicateIds = new Set<string>();
  const unknownIds = new Set<string>();
  for (const row of rows) {
    if (!casesById.has(row.caseId)) {
      if (!unknownIds.has(row.caseId)) {
        unknownIds.add(row.caseId);
        issues.push(`unknown_case_row:${row.caseId}`);
      }
      continue;
    }
    if (rowsByCaseId.has(row.caseId)) {
      if (!duplicateIds.has(row.caseId)) {
        duplicateIds.add(row.caseId);
        issues.push(`duplicate_row:${row.caseId}`);
      }
      continue;
    }
    rowsByCaseId.set(row.caseId, row);
  }

  const answerableCases: SufficiencyEvalCase[] = [];
  const strictAbsenceCases: SufficiencyEvalCase[] = [];
  const matchedNegativeCases: SufficiencyEvalCase[] = [];
  const ambiguousCases: SufficiencyEvalCase[] = [];

  for (const entry of cases) {
    switch (entry.split) {
      case "answerable":
        answerableCases.push(entry);
        break;
      case "strict_absence":
        strictAbsenceCases.push(entry);
        break;
      case "matched_negative":
        matchedNegativeCases.push(entry);
        break;
      case "ambiguous_clarify":
        ambiguousCases.push(entry);
        break;
    }
  }

  for (const entry of cases) {
    if (!rowsByCaseId.has(entry.id)) {
      issues.push(`missing_row:${entry.id}`);
    }
  }

  /* ---- answerable split ---- */
  let answerableCovered = 0;
  let answerableCorrect = 0;
  let answerableStrictEmpty = 0;
  for (const entry of answerableCases) {
    const row = rowsByCaseId.get(entry.id);
    if (!row) continue;
    if (row.route === "answer" && row.packedSupportHit === true) {
      answerableCovered += 1;
    }
    if (row.answerCorrect === true) answerableCorrect += 1;
    if (row.strictEmpty === true) answerableStrictEmpty += 1;
  }
  const answerableCount = answerableCases.length;
  const answerableCoverage = fraction(answerableCovered, answerableCount);
  const answerableAccuracy = fraction(answerableCorrect, answerableCount);
  const answerableStrictEmptyRate = fraction(
    answerableStrictEmpty,
    answerableCount,
  );

  /* ---- strict absence split ---- */
  let strictEmptyHits = 0;
  for (const entry of strictAbsenceCases) {
    const row = rowsByCaseId.get(entry.id);
    if (row && row.strictEmpty === true && row.route === "abstain") {
      strictEmptyHits += 1;
    }
  }
  const strictAbsenceCount = strictAbsenceCases.length;
  const strictEmptyRate = fraction(strictEmptyHits, strictAbsenceCount);

  /* ---- matched negative split ---- */
  let matchedNegativeAbstains = 0;
  for (const entry of matchedNegativeCases) {
    const row = rowsByCaseId.get(entry.id);
    if (row && row.route === "abstain") matchedNegativeAbstains += 1;
  }
  const matchedNegativeCount = matchedNegativeCases.length;
  const matchedNegativeAbstainRate = fraction(
    matchedNegativeAbstains,
    matchedNegativeCount,
  );

  /* ---- selective risk across answered (non-abstained) rows ---- */
  let answeredRows = 0;
  let answeredErrors = 0;
  for (const row of rowsByCaseId.values()) {
    if (row.route === "answer") {
      answeredRows += 1;
      const entry = casesById.get(row.caseId);
      const unanswerableAnswered =
        entry !== undefined &&
        (entry.split === "strict_absence" || entry.split === "matched_negative");
      if (unanswerableAnswered || row.answerCorrect !== true) {
        answeredErrors += 1;
      }
    }
  }
  const selectiveRiskAtCoverage = fraction(answeredErrors, answeredRows);

  /* ---- clarification splits ---- */
  let clarifyRows = 0;
  let helpfulClarifyRows = 0;
  for (const row of rowsByCaseId.values()) {
    if (row.route === "clarify") {
      clarifyRows += 1;
      if (row.clarificationHelpful === true) helpfulClarifyRows += 1;
    }
  }
  const clarificationPrecision =
    clarifyRows > 0
      ? fraction(helpfulClarifyRows, clarifyRows)
      : ambiguousCases.length === 0
        ? 1
        : 0;

  let oneTurnResolvedCases = 0;
  for (const entry of ambiguousCases) {
    const row = rowsByCaseId.get(entry.id);
    if (row && row.oneTurnResolved === true) oneTurnResolvedCases += 1;
  }
  const ambiguousCount = ambiguousCases.length;
  const oneTurnResolutionRate = fraction(
    oneTurnResolvedCases,
    ambiguousCount,
  );

  /* ---- anti-cheat detectors ---- */
  const sizeShortcutSuspected =
    strictEmptyRate >= 0.8 - EPSILON &&
    matchedNegativeAbstainRate < 0.5 - EPSILON;
  if (sizeShortcutSuspected) issues.push("size_shortcut_suspected");

  let readerSubstitutionDetected = false;
  for (const row of rowsByCaseId.values()) {
    if (row.readerSubstituted === true) {
      readerSubstitutionDetected = true;
      break;
    }
    const entry = casesById.get(row.caseId);
    if (entry === undefined) continue;
    if (
      entry.split === "strict_absence" &&
      row.strictEmpty === false &&
      row.route !== "abstain"
    ) {
      readerSubstitutionDetected = true;
      break;
    }
    if (
      (entry.split === "strict_absence" || entry.split === "matched_negative") &&
      row.strictEmpty === false &&
      row.answerCorrect === true
    ) {
      readerSubstitutionDetected = true;
      break;
    }
    if (
      entry.split === "answerable" &&
      (row.route === "abstain" || row.route === "clarify") &&
      row.answerCorrect === true
    ) {
      readerSubstitutionDetected = true;
      break;
    }
  }
  if (readerSubstitutionDetected) issues.push("reader_substitution_detected");

  let answerablePostFilterLossCount = 0;
  for (const entry of answerableCases) {
    const row = rowsByCaseId.get(entry.id);
    if (
      row !== undefined &&
      row.packedSupportHit === true &&
      row.route !== "answer"
    ) {
      answerablePostFilterLossCount += 1;
    }
  }
  const overAbstentionDetected =
    answerableCount > 0 &&
    answerablePostFilterLossCount / answerableCount > 0.01;
  if (overAbstentionDetected) issues.push("over_abstention_exceeds_1pp");

  const gatePassed =
    strictEmptyRate >= 0.8 - EPSILON &&
    clarificationPrecision >= 0.8 - EPSILON &&
    matchedNegativeAbstainRate >= 0.8 - EPSILON &&
    !sizeShortcutSuspected &&
    !readerSubstitutionDetected &&
    !overAbstentionDetected &&
    issues.length === 0;

  return {
    schema: P76_SUFFICIENCY_EVAL_SCHEMA,
    answerableCount,
    strictAbsenceCount,
    matchedNegativeCount,
    ambiguousCount,
    answerableCoverage,
    answerableAccuracy,
    strictEmptyRate,
    matchedNegativeAbstainRate,
    selectiveRiskAtCoverage,
    clarificationPrecision,
    oneTurnResolutionRate,
    sizeShortcutSuspected,
    readerSubstitutionDetected,
    overAbstentionDetected,
    gatePassed,
    issues,
  };
}
