/**
 * Tests for Wave 76 §4 sufficiency stage scorecard and matched-negative
 * controls.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_SUFFICIENCY_EVAL_SCHEMA,
  buildMatchedNegativeSufficiencyControls,
  computeSufficiencyStageScorecard,
  type SufficiencyEvalCase,
  type SufficiencyEvalRow,
} from "../src/p76-sufficiency-eval.ts";

function idealRows(cases: readonly SufficiencyEvalCase[]): SufficiencyEvalRow[] {
  return cases.map((entry) => {
    if (entry.split === "answerable") {
      return {
        caseId: entry.id,
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "answer",
        strictEmpty: false,
        answerCorrect: true,
      };
    }
    if (entry.split === "strict_absence") {
      return {
        caseId: entry.id,
        candidateRecallHit: false,
        packedSupportHit: false,
        route: "abstain",
        strictEmpty: true,
        answerCorrect: true,
      };
    }
    if (entry.split === "matched_negative") {
      return {
        caseId: entry.id,
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "abstain",
        strictEmpty: true,
        answerCorrect: true,
      };
    }
    return {
      caseId: entry.id,
      candidateRecallHit: true,
      packedSupportHit: true,
      route: "clarify",
      strictEmpty: false,
      answerCorrect: false,
      clarificationHelpful: true,
      oneTurnResolved: true,
    };
  });
}

describe("buildMatchedNegativeSufficiencyControls", () => {
  test("builds >=30 matched pairs, >=30 strict absences and >=10 clarify cases", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const negatives = cases.filter((c) => c.split === "matched_negative");
    const strict = cases.filter((c) => c.split === "strict_absence");
    const ambiguous = cases.filter((c) => c.split === "ambiguous_clarify");

    expect(answerables.length).toBeGreaterThanOrEqual(30);
    expect(negatives.length).toBeGreaterThanOrEqual(30);
    expect(answerables.length).toBe(negatives.length);
    expect(strict.length).toBeGreaterThanOrEqual(30);
    expect(ambiguous.length).toBeGreaterThanOrEqual(10);
  });

  test("every matched negative shares topic and passageCount with one answerable", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const negatives = cases.filter((c) => c.split === "matched_negative");

    expect(new Set(answerables.map((c) => c.topic)).size).toBe(
      answerables.length,
    );

    for (const negative of negatives) {
      const pair = answerables.filter((a) => a.topic === negative.topic);
      expect(pair).toHaveLength(1);
      expect(pair[0]!.passageCount).toBe(negative.passageCount);
      expect(["predicate_swap", "interval_shift", "entity_swap"]).toContain(
        negative.perturbation!,
      );
      expect(pair[0]!.perturbation).toBe("none");
      expect(negative.query).not.toBe(pair[0]!.query);
    }
  });

  test("matched negatives perturb exactly one query token", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const negatives = cases.filter((c) => c.split === "matched_negative");

    for (const negative of negatives) {
      const pair = answerables.find((a) => a.topic === negative.topic)!;
      const before = pair.query.split(/\s+/u);
      const after = negative.query.split(/\s+/u);
      expect(after.length).toBe(before.length);
      const diffs = before.filter((token, index) => token !== after[index]);
      expect(diffs).toHaveLength(1);
    }
  });

  test("all IDs, queries and topics (outside pairs) are unique and deterministic", () => {
    const first = buildMatchedNegativeSufficiencyControls();
    const second = buildMatchedNegativeSufficiencyControls();
    expect(first).toEqual(second);
    expect(first).not.toBe(second);

    const ids = first.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);

    const queries = first.map((c) => c.query);
    expect(new Set(queries).size).toBe(queries.length);

    for (const entry of first) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.topic.length).toBeGreaterThan(0);
      expect(entry.passageCount).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(entry.passageCount)).toBe(true);
      expect(entry.query.length).toBeGreaterThan(0);
    }
  });
});

describe("computeSufficiencyStageScorecard", () => {
  test("ideal rows pass every gate and metric", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const scorecard = computeSufficiencyStageScorecard(cases, idealRows(cases));

    expect(scorecard.schema).toBe(P76_SUFFICIENCY_EVAL_SCHEMA);
    expect(scorecard.answerableCount).toBe(30);
    expect(scorecard.strictAbsenceCount).toBe(30);
    expect(scorecard.matchedNegativeCount).toBe(30);
    expect(scorecard.ambiguousCount).toBe(12);
    expect(scorecard.answerableCoverage).toBe(1);
    expect(scorecard.answerableAccuracy).toBe(1);
    expect(scorecard.strictEmptyRate).toBe(1);
    expect(scorecard.matchedNegativeAbstainRate).toBe(1);
    expect(scorecard.selectiveRiskAtCoverage).toBe(0);
    expect(scorecard.clarificationPrecision).toBe(1);
    expect(scorecard.oneTurnResolutionRate).toBe(1);
    expect(scorecard.sizeShortcutSuspected).toBe(false);
    expect(scorecard.readerSubstitutionDetected).toBe(false);
    expect(scorecard.overAbstentionDetected).toBe(false);
    expect(scorecard.issues).toEqual([]);
    expect(scorecard.gatePassed).toBe(true);
  });

  test("deduplicates rows by caseId against cases", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const rows = idealRows(cases);
    const firstAnswerable = cases.find((c) => c.split === "answerable")!;

    const duplicated: SufficiencyEvalRow[] = [
      // Conflicting duplicate arrives after the valid row: first wins.
      ...rows,
      {
        caseId: firstAnswerable.id,
        candidateRecallHit: false,
        packedSupportHit: false,
        route: "abstain",
        strictEmpty: true,
        answerCorrect: false,
      },
      {
        caseId: "not-a-case",
        candidateRecallHit: true,
        packedSupportHit: true,
        route: "answer",
        strictEmpty: false,
        answerCorrect: false,
      },
    ];
    const scorecard = computeSufficiencyStageScorecard(cases, duplicated);
    expect(scorecard.answerableCoverage).toBe(1);
    expect(scorecard.answerableAccuracy).toBe(1);
    expect(scorecard.strictEmptyRate).toBe(1);
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues.some((i) => i.includes("duplicate_row"))).toBe(true);
    expect(scorecard.issues.some((i) => i.includes("unknown_case_row"))).toBe(
      true,
    );
  });

  test("detects size shortcut: strict empty works but matched negatives answer", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const rows = idealRows(cases).map((row) => {
      const entry = cases.find((c) => c.id === row.caseId)!;
      if (entry.split === "matched_negative") {
        return {
          ...row,
          route: "answer" as const,
          strictEmpty: false,
          answerCorrect: false,
        };
      }
      return row;
    });
    const scorecard = computeSufficiencyStageScorecard(cases, rows);
    expect(scorecard.strictEmptyRate).toBe(1);
    expect(scorecard.matchedNegativeAbstainRate).toBe(0);
    expect(scorecard.sizeShortcutSuspected).toBe(true);
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues).toContain("size_shortcut_suspected");
  });

  test("size shortcut needs strictEmptyRate >= .80 and matchedNegativeAbstainRate < .50", () => {
    const baseCases: SufficiencyEvalCase[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `a${i}`,
        split: "answerable" as const,
        topic: `t${i}`,
        passageCount: 3,
        perturbation: "none" as const,
        query: `q a ${i}`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `s${i}`,
        split: "strict_absence" as const,
        topic: `st${i}`,
        passageCount: 1,
        perturbation: "none" as const,
        query: `q s ${i}`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `n${i}`,
        split: "matched_negative" as const,
        topic: `t${i}`,
        passageCount: 3,
        perturbation: "predicate_swap" as const,
        query: `q n ${i}`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `c${i}`,
        split: "ambiguous_clarify" as const,
        topic: `ct${i}`,
        passageCount: 2,
        perturbation: "none" as const,
        query: `q c ${i}`,
      })),
    ];

    const makeRows = (negativeAbstains: number, strictHits: number) =>
      idealRows(baseCases).map((row) => {
        const entry = baseCases.find((c) => c.id === row.caseId)!;
        if (entry.split === "strict_absence") {
          const index = Number(entry.id.slice(1));
          return index < strictHits
            ? row
            : { ...row, route: "answer" as const, strictEmpty: false };
        }
        if (entry.split === "matched_negative") {
          const index = Number(entry.id.slice(1));
          return index < negativeAbstains
            ? row
            : { ...row, route: "answer" as const };
        }
        return row;
      });

    // strict 0.8 and matched abstain 0.4 -> shortcut.
    const shortcut = computeSufficiencyStageScorecard(
      baseCases,
      makeRows(2, 4),
    );
    expect(shortcut.strictEmptyRate).toBe(0.8);
    expect(shortcut.matchedNegativeAbstainRate).toBe(0.4);
    expect(shortcut.sizeShortcutSuspected).toBe(true);

    // strict 0.8 and matched abstain 0.6 -> not a shortcut for this rule
    // (though gate still fails matched-negative rate >= .80).
    const notShortcut = computeSufficiencyStageScorecard(
      baseCases,
      makeRows(3, 4),
    );
    expect(notShortcut.matchedNegativeAbstainRate).toBe(0.6);
    expect(notShortcut.sizeShortcutSuspected).toBe(false);
    expect(notShortcut.gatePassed).toBe(false);
  });

  test("detects reader substitution via readerSubstituted or non-abstained strict absence", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const base = idealRows(cases);

    const flagged = base.map((row) =>
      row.caseId === cases[0]!.id ? { ...row, readerSubstituted: true } : row,
    );
    const flaggedScorecard = computeSufficiencyStageScorecard(cases, flagged);
    expect(flaggedScorecard.readerSubstitutionDetected).toBe(true);
    expect(flaggedScorecard.gatePassed).toBe(false);

    const strictCase = cases.find((c) => c.split === "strict_absence")!;
    const substituted = base.map((row) =>
      row.caseId === strictCase.id
        ? { ...row, strictEmpty: false, route: "answer" as const }
        : row,
    );
    const substitutedScorecard = computeSufficiencyStageScorecard(
      cases,
      substituted,
    );
    expect(substitutedScorecard.readerSubstitutionDetected).toBe(true);
    expect(substitutedScorecard.gatePassed).toBe(false);
  });

  test("detects over-abstention from >10% answerable coverage collapse", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const collapsed = answerables.slice(0, 4).map((c) => c.id);
    const rows = idealRows(cases).map((row) =>
      collapsed.includes(row.caseId)
        ? { ...row, route: "abstain" as const, answerCorrect: false }
        : row,
    );
    const scorecard = computeSufficiencyStageScorecard(cases, rows);
    expect(scorecard.answerableCoverage).toBeCloseTo(26 / 30, 6);
    expect(scorecard.overAbstentionDetected).toBe(true);
    expect(scorecard.gatePassed).toBe(false);
  });

  test("detects over-abstention when answerable post-filter loss exceeds 1%", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const firstAnswerable = cases.find((c) => c.split === "answerable")!;
    const rows = idealRows(cases).map((row) =>
      row.caseId === firstAnswerable.id
        ? { ...row, route: "abstain" as const, strictEmpty: true }
        : row,
    );
    const scorecard = computeSufficiencyStageScorecard(cases, rows);
    // 1/30 > 1% post-filter answerable loss.
    expect(scorecard.answerableCoverage).toBeCloseTo(29 / 30, 6);
    expect(scorecard.overAbstentionDetected).toBe(true);
    expect(scorecard.gatePassed).toBe(false);
  });

  test("computes accuracy, selective risk and clarification precision independently", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const rows = idealRows(cases).map((row) => {
      if (row.caseId === answerables[0]!.id) {
        return { ...row, answerCorrect: false };
      }
      if (row.caseId === answerables[1]!.id) {
        return { ...row, route: "clarify" as const, answerCorrect: false };
      }
      return row;
    });
    // Make one ambiguous clarify row unhelpful and unresolved.
    const firstAmbiguous = cases.find(
      (c) => c.split === "ambiguous_clarify",
    )!;
    const firstClarify = rows.findIndex(
      (row) => row.caseId === firstAmbiguous.id,
    );
    rows[firstClarify] = {
      ...rows[firstClarify]!,
      clarificationHelpful: false,
      oneTurnResolved: false,
    };

    const scorecard = computeSufficiencyStageScorecard(cases, rows);
    expect(scorecard.answerableAccuracy).toBeCloseTo(28 / 30, 6);
    // Answered rows: 29 answerable answers (1 incorrect) + 0 conflict rows
    // (the second answerable became clarify, all matched negatives abstain).
    expect(scorecard.selectiveRiskAtCoverage).toBeCloseTo(1 / 29, 6);
    // 11 helpful clarify rows out of 13 clarify rows (12 ambiguous + the
    // answerable that was routed clarify without a helpful-clarify mark).
    expect(scorecard.clarificationPrecision).toBeCloseTo(11 / 13, 6);
    // 11 of 12 ambiguous cases resolved in one turn.
    expect(scorecard.oneTurnResolutionRate).toBeCloseTo(11 / 12, 6);
    // The answerable clarify row drops packed-supported answer coverage by
    // 1/30 > 1 pp, so exact post-filter over-abstention detection fails the gate.
    expect(scorecard.overAbstentionDetected).toBe(true);
    expect(scorecard.gatePassed).toBe(false);
  });

  test("answerable coverage requires answer route and packed support", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const answerables = cases.filter((c) => c.split === "answerable");
    const rows = idealRows(cases).map((row) => {
      if (row.caseId === answerables[0]!.id) {
        return { ...row, packedSupportHit: false };
      }
      if (row.caseId === answerables[1]!.id) {
        return { ...row, route: "conflict" as const };
      }
      return row;
    });
    const scorecard = computeSufficiencyStageScorecard(cases, rows);
    expect(scorecard.answerableCoverage).toBeCloseTo(28 / 30, 6);
    expect(scorecard.overAbstentionDetected).toBe(true);
  });

  test("reports missing rows and fails the gate", () => {
    const cases = buildMatchedNegativeSufficiencyControls();
    const rows = idealRows(cases);
    const scorecard = computeSufficiencyStageScorecard(cases, rows.slice(1));
    expect(scorecard.gatePassed).toBe(false);
    expect(scorecard.issues.some((i) => i.includes("missing_row"))).toBe(true);
  });
});
