/**
 * Independent positive control for the p76 sufficiency-eval contract.
 *
 * Exercises only the frozen symbols from ../src/p76-sufficiency-eval.ts:
 * - the matched-negative control builder supplies at least 30 size/topic-matched
 *   answerable/matched-negative pairs, 30 strict-absence cases and 10 ambiguous
 *   clarification cases;
 * - the stage scorecard reconstructs exact coverage, selective risk, strict-empty
 *   yield and clarification precision, with a healthy run passing the gate.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_SUFFICIENCY_EVAL_SCHEMA,
  buildMatchedNegativeSufficiencyControls,
  computeSufficiencyStageScorecard,
  type SufficiencyCaseSplit,
  type SufficiencyEvalCase,
  type SufficiencyEvalRow,
  type SufficiencyStageScorecard,
} from "../src/p76-sufficiency-eval.ts";

const VALID_SPLITS: readonly SufficiencyCaseSplit[] = [
  "answerable",
  "strict_absence",
  "matched_negative",
  "ambiguous_clarify",
];

const VALID_PERTURBATIONS = [
  "predicate_swap",
  "interval_shift",
  "entity_swap",
  "none",
] as const;

const SWAP_PERTURBATIONS = [
  "predicate_swap",
  "interval_shift",
  "entity_swap",
] as const;

function caseKey(entry: Pick<SufficiencyEvalCase, "topic" | "passageCount">): string {
  return `${entry.topic.trim().toLowerCase()}::${entry.passageCount}`;
}

function buildHealthyRows(cases: readonly SufficiencyEvalCase[]): SufficiencyEvalRow[] {
  return cases.map((entry) => {
    switch (entry.split) {
      case "answerable":
        return {
          caseId: entry.id,
          candidateRecallHit: true,
          packedSupportHit: true,
          route: "answer",
          strictEmpty: false,
          answerCorrect: true,
          clarificationHelpful: false,
          oneTurnResolved: true,
          readerSubstituted: false,
        };
      case "strict_absence":
        return {
          caseId: entry.id,
          candidateRecallHit: false,
          packedSupportHit: false,
          route: "abstain",
          strictEmpty: true,
          answerCorrect: false,
          clarificationHelpful: false,
          oneTurnResolved: true,
          readerSubstituted: false,
        };
      case "matched_negative":
        return {
          caseId: entry.id,
          candidateRecallHit: true,
          packedSupportHit: false,
          route: "abstain",
          strictEmpty: true,
          answerCorrect: false,
          clarificationHelpful: false,
          oneTurnResolved: true,
          readerSubstituted: false,
        };
      case "ambiguous_clarify":
        return {
          caseId: entry.id,
          candidateRecallHit: true,
          packedSupportHit: true,
          route: "clarify",
          strictEmpty: false,
          answerCorrect: false,
          clarificationHelpful: true,
          oneTurnResolved: true,
          readerSubstituted: false,
        };
    }
  });
}

function makeAnswerableCases(count: number): SufficiencyEvalCase[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `answerable_${index + 1}`,
    split: "answerable",
    topic: `topic_${index + 1}`,
    passageCount: 2,
    query: `Which recorded value answers question ${index + 1}?`,
  }));
}

function makeStrictAbsenceCases(count: number): SufficiencyEvalCase[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `strict_${index + 1}`,
    split: "strict_absence",
    topic: `absence_topic_${index + 1}`,
    passageCount: 1,
    query: `What is the policy for missing topic ${index + 1}?`,
  }));
}

function makeAmbiguousCases(count: number): SufficiencyEvalCase[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `ambiguous_${index + 1}`,
    split: "ambiguous_clarify",
    topic: `ambiguous_topic_${index + 1}`,
    passageCount: 2,
    query: `Which branch applies to the shared topic ${index + 1}?`,
  }));
}

describe("p76 sufficiency eval positive control", () => {
  test("schema constant identifies the sufficiency-eval contract", () => {
    expect(P76_SUFFICIENCY_EVAL_SCHEMA).toBe("cortex/p76-sufficiency-eval@1");
  });

  test("matched-negative controls provide >=30 pairs, >=30 strict absences and >=10 ambiguous cases", () => {
    const controls = buildMatchedNegativeSufficiencyControls();
    expect(controls.length).toBeGreaterThanOrEqual(100);

    const bySplit = (split: SufficiencyCaseSplit) =>
      controls.filter((entry) => entry.split === split);

    const answerable = bySplit("answerable");
    const strictAbsence = bySplit("strict_absence");
    const matchedNegative = bySplit("matched_negative");
    const ambiguous = bySplit("ambiguous_clarify");

    expect(answerable.length).toBeGreaterThanOrEqual(30);
    expect(strictAbsence.length).toBeGreaterThanOrEqual(30);
    expect(matchedNegative.length).toBeGreaterThanOrEqual(30);
    expect(ambiguous.length).toBeGreaterThanOrEqual(10);

    for (const entry of controls) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(VALID_SPLITS).toContain(entry.split);
      expect(entry.topic.trim().length).toBeGreaterThan(0);
      expect(entry.query.trim().length).toBeGreaterThan(0);
      expect(Number.isInteger(entry.passageCount)).toBe(true);
      expect(entry.passageCount).toBeGreaterThanOrEqual(0);
      if (entry.perturbation !== undefined) {
        expect(VALID_PERTURBATIONS).toContain(entry.perturbation);
      }
    }

    const ids = controls.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(controls.length);

    const answerableKeys = new Set(answerable.map((entry) => caseKey(entry)));
    let sizeAndTopicMatched = 0;
    for (const negative of matchedNegative) {
      expect(SWAP_PERTURBATIONS).toContain(
        negative.perturbation as (typeof SWAP_PERTURBATIONS)[number],
      );
      expect(answerableKeys.has(caseKey(negative))).toBe(true);
      sizeAndTopicMatched += 1;
    }
    expect(sizeAndTopicMatched).toBeGreaterThanOrEqual(30);

    // The control set is deterministic across calls.
    expect(buildMatchedNegativeSufficiencyControls()).toEqual(controls);
  });

  test("healthy rows pass the gate with full coverage, strict emptiness, abstention and clarification yield", () => {
    const controls = buildMatchedNegativeSufficiencyControls();
    const rows = buildHealthyRows(controls);

    const score: SufficiencyStageScorecard = computeSufficiencyStageScorecard(controls, rows);

    const countSplit = (split: SufficiencyCaseSplit) =>
      controls.filter((entry) => entry.split === split).length;

    expect(score.schema).toBe(P76_SUFFICIENCY_EVAL_SCHEMA);
    expect(score.answerableCount).toBe(countSplit("answerable"));
    expect(score.strictAbsenceCount).toBe(countSplit("strict_absence"));
    expect(score.matchedNegativeCount).toBe(countSplit("matched_negative"));
    expect(score.ambiguousCount).toBe(countSplit("ambiguous_clarify"));

    expect(score.answerableCoverage).toBeCloseTo(1, 6);
    expect(score.answerableAccuracy).toBeCloseTo(1, 6);
    expect(score.strictEmptyRate).toBeGreaterThanOrEqual(0.8);
    expect(score.matchedNegativeAbstainRate).toBeGreaterThanOrEqual(0.8);
    expect(score.selectiveRiskAtCoverage).toBeCloseTo(0, 6);
    expect(score.clarificationPrecision).toBeGreaterThanOrEqual(0.8);
    expect(score.oneTurnResolutionRate).toBeGreaterThanOrEqual(0.8);

    expect(score.sizeShortcutSuspected).toBe(false);
    expect(score.readerSubstitutionDetected).toBe(false);
    expect(score.overAbstentionDetected).toBe(false);
    expect(score.gatePassed).toBe(true);
    expect(score.issues).toEqual([]);
  });

  test("exact answerable coverage reconstruction is 3/4 from four aligned answerable rows", () => {
    const cases = makeAnswerableCases(4);
    const rows: SufficiencyEvalRow[] = [
      {
        caseId: cases[0]!.id,
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "answer",
        strictEmpty: false,
        answerCorrect: true,
        readerSubstituted: false,
      },
      {
        caseId: cases[1]!.id,
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "answer",
        strictEmpty: false,
        answerCorrect: true,
        readerSubstituted: false,
      },
      {
        caseId: cases[2]!.id,
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "answer",
        strictEmpty: false,
        answerCorrect: true,
        readerSubstituted: false,
      },
      {
        caseId: cases[3]!.id,
        candidateRecallHit: false,
        packedSupportHit: false,
        route: "abstain",
        strictEmpty: true,
        answerCorrect: false,
        readerSubstituted: false,
      },
    ];

    const score = computeSufficiencyStageScorecard(cases, rows);
    expect(score.schema).toBe(P76_SUFFICIENCY_EVAL_SCHEMA);
    expect(score.answerableCount).toBe(4);
    expect(score.answerableCoverage).toBeCloseTo(3 / 4, 6);
  });

  test("exact selective risk at coverage is 1/5 when all five answerables are covered and answered with one error", () => {
    const cases = makeAnswerableCases(5);
    const rows: SufficiencyEvalRow[] = cases.map((entry, index) => ({
      caseId: entry.id,
      candidateRecallHit: true,
      packedSupportHit: true,
      route: "answer",
      strictEmpty: false,
      answerCorrect: index < 4,
      readerSubstituted: false,
    }));

    const score = computeSufficiencyStageScorecard(cases, rows);
    expect(score.answerableCount).toBe(5);
    expect(score.answerableCoverage).toBeCloseTo(1, 6);
    expect(score.selectiveRiskAtCoverage).toBeCloseTo(1 / 5, 6);
  });

  test("exact strict-empty rate is 4/5 over five strict-absence rows", () => {
    const cases = makeStrictAbsenceCases(5);
    const rows: SufficiencyEvalRow[] = cases.map((entry, index) => ({
      caseId: entry.id,
      candidateRecallHit: false,
      packedSupportHit: false,
      route: index < 4 ? "abstain" : "answer",
      strictEmpty: index < 4,
      answerCorrect: false,
      readerSubstituted: false,
    }));

    const score = computeSufficiencyStageScorecard(cases, rows);
    expect(score.strictAbsenceCount).toBe(5);
    expect(score.strictEmptyRate).toBeCloseTo(4 / 5, 6);
  });

  test("exact clarification precision is 4/5 over five ambiguous clarify rows", () => {
    const cases = makeAmbiguousCases(5);
    const rows: SufficiencyEvalRow[] = cases.map((entry, index) => ({
      caseId: entry.id,
      candidateRecallHit: true,
      packedSupportHit: true,
      route: "clarify",
      strictEmpty: false,
      answerCorrect: false,
      clarificationHelpful: index < 4,
      oneTurnResolved: index < 4,
      readerSubstituted: false,
    }));

    const score = computeSufficiencyStageScorecard(cases, rows);
    expect(score.ambiguousCount).toBe(5);
    expect(score.clarificationPrecision).toBeCloseTo(4 / 5, 6);
    expect(score.oneTurnResolutionRate).toBeCloseTo(4 / 5, 6);
  });
});
