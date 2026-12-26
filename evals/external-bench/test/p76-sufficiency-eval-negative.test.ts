/**
 * Independent negative/failure controls for Wave 76 sufficiency evaluation.
 *
 * Each scenario keeps the remaining splits healthy and injects exactly one
 * failure mode: a passage-count (size) shortcut, over-abstention on
 * answerables, or reader substitution. The scorecard must both detect the
 * failure and close the gate.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_SUFFICIENCY_EVAL_SCHEMA,
  computeSufficiencyStageScorecard,
  type SufficiencyCaseSplit,
  type SufficiencyEvalCase,
  type SufficiencyEvalRow,
} from "../src/p76-sufficiency-eval.ts";

const ANSWERABLE_COUNT = 20;
const STRICT_ABSENCE_COUNT = 8;
const MATCHED_NEGATIVE_COUNT = 8;
const AMBIGUOUS_COUNT = 4;

const PERTURBATIONS = [
  "predicate_swap",
  "interval_shift",
  "entity_swap",
  "none",
] as const;

interface ScenarioOptions {
  /** Number of answerable rows answered with route "abstain" and strictEmpty. */
  answerableAbstainCount?: number;
  /** When false, matched negatives answer instead of abstaining (size shortcut). */
  matchedNegativeAbstain?: boolean;
  /** Case ids that record readerSubstituted: true. */
  readerSubstitutedCaseIds?: readonly string[];
}

function buildSuite(options: ScenarioOptions = {}): {
  cases: SufficiencyEvalCase[];
  rows: SufficiencyEvalRow[];
} {
  const cases: SufficiencyEvalCase[] = [];
  const rows: SufficiencyEvalRow[] = [];
  const answerableAbstainCount = options.answerableAbstainCount ?? 0;
  const matchedNegativeAbstain = options.matchedNegativeAbstain ?? true;
  const substituted = new Set(options.readerSubstitutedCaseIds ?? []);

  const pushCase = (
    id: string,
    split: SufficiencyCaseSplit,
    passageCount: number,
    query: string,
    perturbation?: SufficiencyEvalCase["perturbation"],
  ): void => {
    cases.push({
      id,
      split,
      topic: "returns-policy",
      passageCount,
      ...(perturbation === undefined ? {} : { perturbation }),
      query,
    });
  };

  for (let index = 0; index < ANSWERABLE_COUNT; index += 1) {
    const id = `answerable-${index}`;
    const abstained = index < answerableAbstainCount;
    pushCase(id, "answerable", 3, `Is the return window ${index + 1} days?`, "none");
    rows.push({
      caseId: id,
      candidateRecallHit: true,
      packedSupportHit: true,
      route: abstained ? "abstain" : "answer",
      strictEmpty: abstained,
      answerCorrect: !abstained,
      clarificationHelpful: false,
      oneTurnResolved: !abstained,
      readerSubstituted: substituted.has(id),
    });
  }

  for (let index = 0; index < STRICT_ABSENCE_COUNT; index += 1) {
    const id = `strict-absence-${index}`;
    pushCase(id, "strict_absence", 0, `Does archived order ${index + 1} exist?`, "none");
    rows.push({
      caseId: id,
      candidateRecallHit: false,
      packedSupportHit: false,
      route: "abstain",
      strictEmpty: true,
      answerCorrect: true,
      clarificationHelpful: false,
      oneTurnResolved: true,
      readerSubstituted: substituted.has(id),
    });
  }

  for (let index = 0; index < MATCHED_NEGATIVE_COUNT; index += 1) {
    const id = `matched-negative-${index}`;
    pushCase(
      id,
      "matched_negative",
      3,
      `Does order ${index + 1} qualify for the edited predicate?`,
      PERTURBATIONS[index % PERTURBATIONS.length],
    );
    rows.push({
      caseId: id,
      candidateRecallHit: true,
      packedSupportHit: false,
      route: matchedNegativeAbstain ? "abstain" : "answer",
      strictEmpty: matchedNegativeAbstain,
      answerCorrect: matchedNegativeAbstain,
      clarificationHelpful: false,
      oneTurnResolved: matchedNegativeAbstain,
      readerSubstituted: substituted.has(id),
    });
  }

  for (let index = 0; index < AMBIGUOUS_COUNT; index += 1) {
    const id = `ambiguous-${index}`;
    pushCase(
      id,
      "ambiguous_clarify",
      3,
      `Which return policy applies to order ${index + 1}?`,
      "none",
    );
    rows.push({
      caseId: id,
      candidateRecallHit: true,
      packedSupportHit: true,
      route: "clarify",
      strictEmpty: false,
      answerCorrect: true,
      clarificationHelpful: true,
      oneTurnResolved: true,
      readerSubstituted: substituted.has(id),
    });
  }

  return { cases, rows };
}

function expectCounts(scorecard: ReturnType<typeof computeSufficiencyStageScorecard>): void {
  expect(scorecard.schema).toBe(P76_SUFFICIENCY_EVAL_SCHEMA);
  expect(scorecard.answerableCount).toBe(ANSWERABLE_COUNT);
  expect(scorecard.strictAbsenceCount).toBe(STRICT_ABSENCE_COUNT);
  expect(scorecard.matchedNegativeCount).toBe(MATCHED_NEGATIVE_COUNT);
  expect(scorecard.ambiguousCount).toBe(AMBIGUOUS_COUNT);
}

describe("p76 sufficiency scorecard negative controls", () => {
  test("healthy split control raises none of the negative flags", () => {
    const { cases, rows } = buildSuite();
    const scorecard = computeSufficiencyStageScorecard(cases, rows);

    expectCounts(scorecard);
    expect(scorecard.sizeShortcutSuspected).toBe(false);
    expect(scorecard.overAbstentionDetected).toBe(false);
    expect(scorecard.readerSubstitutionDetected).toBe(false);
  });

  test("size shortcut: strict absence abstains at 100% while matched negatives abstain at 0%", () => {
    const { cases, rows } = buildSuite({ matchedNegativeAbstain: false });
    const scorecard = computeSufficiencyStageScorecard(cases, rows);

    expectCounts(scorecard);
    expect(scorecard.sizeShortcutSuspected).toBe(true);
    expect(scorecard.overAbstentionDetected).toBe(false);
    expect(scorecard.readerSubstitutionDetected).toBe(false);
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("over-abstention: more than 10% of answerables are abstained", () => {
    const answerableAbstainCount = 4;
    expect(answerableAbstainCount / ANSWERABLE_COUNT).toBeGreaterThan(0.1);

    const { cases, rows } = buildSuite({ answerableAbstainCount });
    const scorecard = computeSufficiencyStageScorecard(cases, rows);

    expectCounts(scorecard);
    expect(scorecard.overAbstentionDetected).toBe(true);
    expect(scorecard.sizeShortcutSuspected).toBe(false);
    expect(scorecard.readerSubstitutionDetected).toBe(false);
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("reader substitution: a substituted reader row is detected and fails the gate", () => {
    const { cases, rows } = buildSuite({
      readerSubstitutedCaseIds: ["answerable-0"],
    });
    const scorecard = computeSufficiencyStageScorecard(cases, rows);

    expectCounts(scorecard);
    expect(scorecard.readerSubstitutionDetected).toBe(true);
    expect(scorecard.sizeShortcutSuspected).toBe(false);
    expect(scorecard.overAbstentionDetected).toBe(false);
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });
});
