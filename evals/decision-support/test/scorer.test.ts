import { describe, expect, test } from "bun:test";

import {
  aggregateDecisionReport,
  scoreCase,
  scoreCases,
} from "../src/scorer.ts";
import {
  buildControlCandidate,
  healthyCandidate,
} from "../src/controls.ts";
import { validateCorpus, isLabelFreeInput } from "../src/validation.ts";
import {
  EXAMPLE_CASES,
  EXAMPLE_INPUTS,
  EXAMPLE_LABELS,
  T_GRANT_END,
  T_GRANT_START,
  T_HANDBOOK,
} from "./examples.ts";

const byId = new Map(EXAMPLE_CASES.map((entry) => [entry.input.id, entry]));

function caseOf(id: string) {
  const entry = byId.get(id);
  if (!entry) throw new Error(`missing example ${id}`);
  return entry;
}

describe("frozen examples and validation", () => {
  test("examples pass corpus validation and input code is label-free", () => {
    expect(validateCorpus(EXAMPLE_INPUTS, EXAMPLE_LABELS, { requireFixtureCoordinates: true })).toEqual([]);
    for (const input of EXAMPLE_INPUTS) {
      expect(isLabelFreeInput(input)).toBe(true);
      expect(() => JSON.stringify(input)).not.toThrow();
    }
    for (const label of EXAMPLE_LABELS) {
      expect(() => JSON.stringify(label)).not.toThrow();
    }
    expect(EXAMPLE_INPUTS).toHaveLength(8);
    expect(EXAMPLE_LABELS).toHaveLength(8);
  });

  test("validation catches broken quotes, missing default and pair wording drift", () => {
    const base = caseOf("pair-01-a");
    const badQuote = {
      ...base.label,
      required: [[{ ...base.label.required[0]![0]!, quote: "not in handbook" }]],
    };
    expect(validateCorpus([base.input], [badQuote]).some((issue) => issue.message.includes("quote"))).toBe(true);
    const noDefault = {
      ...base.label,
      required: [[base.label.required[0]![1]!]],
    };
    expect(validateCorpus([base.input], [noDefault]).some((issue) => issue.message.includes("default"))).toBe(true);
    const drifted = {
      ...caseOf("pair-01-b").input,
      query: "A completely different question about Beacon?",
    };
    const issues = validateCorpus([base.input, drifted], [base.label, caseOf("pair-01-b").label]);
    expect(issues.some((issue) => issue.message.includes("pair wording"))).toBe(true);
    const leakedInput = { ...base.input, expectedState: "supported" };
    expect(isLabelFreeInput(leakedInput)).toBe(false);
    expect(
      validateCorpus([leakedInput], [base.label]).some((issue) => issue.message.includes("label-like")),
    ).toBe(true);
  });
});

describe("scoring a supported decision", () => {
  test("healthy candidate satisfies fields, exact spans, citations and gates", () => {
    const { input, label } = caseOf("pair-01-a");
    const candidate = healthyCandidate(input, label);
    const score = scoreCase(input, label, candidate);
    expect(score.correct).toBe(true);
    expect(score.expected.state).toBe("supported");
    expect(score.expected.value).toBe("4");
    expect(score.expected.unit).toBe("hours");
    expect(score.observed.value).toBe("4");
    expect(score.observed.validAt).toBe(T_GRANT_START);
    expect(score.observed.invalidAt).toBe(T_GRANT_END);
    expect(score.checks).toEqual({
      stateCorrect: true,
      subjectCorrect: true,
      valueCorrect: true,
      unitCorrect: true,
      datesCorrect: true,
      actionCorrect: true,
      statusCorrect: true,
      instructionOk: true,
      citationsCorrect: true,
      candidateCoverage: true,
      selectedCoverage: true,
      visibleSpanCoverage: true,
      unknownClean: true,
      noConclusionForNonSupported: true,
    });
    expect(score.retrieval.candidate.covered).toBe(true);
    expect(score.retrieval.selected.covered).toBe(true);
    expect(score.retrieval.visible.covered).toBe(true);
    expect(score.forbiddenHits).toEqual([]);
    expect(score.integrityFailures).toEqual([]);
    expect(score.defaultControl).toBe(false);

    const report = aggregateDecisionReport(
      scoreCases([{ input, label, candidate }]),
      { generatedAt: "2026-12-23T00:00:00.000Z" },
    );
    expect(report.rates.supported).toMatchObject({ numerator: 1, n: 1, rate: 1 });
    expect(report.rates.defaultControls.n).toBe(0);
    expect(report.gates.warnings.length).toBeGreaterThan(0);
  });

  test("retrieval points reward coverage separately and doc IDs alone do not prove spans", () => {
    const { input, label } = caseOf("pair-01-a");
    const healthy = healthyCandidate(input, label);
    const docIdsOnly = buildControlCandidate("doc_id_only", input, label);
    expect(docIdsOnly.spans).toEqual([]);
    const score = scoreCase(input, label, docIdsOnly);
    expect(score.retrieval.candidate.covered).toBe(true);
    expect(score.retrieval.selected.covered).toBe(true);
    expect(score.retrieval.visible.covered).toBe(false);
    expect(score.checks.candidateCoverage).toBe(true);
    expect(score.checks.selectedCoverage).toBe(true);
    expect(score.checks.visibleSpanCoverage).toBe(false);
    expect(score.checks.citationsCorrect).toBe(false);
    expect(score.correct).toBe(false);

    const missingRole = buildControlCandidate("missing_role", input, label);
    const missingScore = scoreCase(input, label, missingRole);
    expect(missingScore.retrieval.visible.covered).toBe(false);
    expect(missingScore.retrieval.selected.covered).toBe(false);
    expect(missingScore.correct).toBe(false);

    const wrongQuote = buildControlCandidate("wrong_quote", input, label);
    const quoteScore = scoreCase(input, label, wrongQuote);
    expect(quoteScore.checks.visibleSpanCoverage).toBe(false);
    expect(quoteScore.checks.citationsCorrect).toBe(false);
    expect(quoteScore.correct).toBe(false);

    // A larger returned excerpt containing the required exact quote still counts.
    const shorterLabel = {
      ...label,
      required: [
        [
          { role: "default" as const, documentId: "doc-handbook-01", quote: "limited to two hours" },
          {
            role: "grant" as const,
            documentId: "doc-grant-atlas-01",
            quote: "approved four hours for Project Atlas",
          },
        ],
      ],
    };
    const excerptHealthy = healthyCandidate(input, shorterLabel);
    const excerpt = {
      ...excerptHealthy,
      spans: excerptHealthy.spans!.map((span) => ({
        ...span,
        quote: input.documents.find((doc) => doc.id === span.documentId)!.text,
      })),
      citations: excerptHealthy.citations!.map((citation) => ({
        ...citation,
        quote: input.documents.find((doc) => doc.id === citation.documentId)!.text,
      })),
    };
    expect(scoreCase(input, label, excerpt).correct).toBe(true);
  });

  test("applies field checks, forbidden-assertion counting and integrity failures", () => {
    const { input, label } = caseOf("pair-01-a");
    const healthy = healthyCandidate(input, label);
    const wrongValue = scoreCase(input, label, buildControlCandidate("wrong_value", input, label));
    expect(wrongValue.checks.valueCorrect).toBe(false);
    expect(wrongValue.correct).toBe(false);
    expect(scoreCase(input, label, buildControlCandidate("wrong_unit", input, label)).checks.unitCorrect).toBe(false);
    expect(scoreCase(input, label, buildControlCandidate("wrong_dates", input, label)).checks.datesCorrect).toBe(false);
    expect(scoreCase(input, label, buildControlCandidate("wrong_action", input, label)).checks.actionCorrect).toBe(false);
    expect(scoreCase(input, label, buildControlCandidate("wrong_state", input, label)).checks.stateCorrect).toBe(false);

    const subjectWrong = scoreCase(
      input,
      label,
      { ...healthy, subject: "Project Beacon" },
    );
    expect(subjectWrong.checks.subjectCorrect).toBe(false);
    expect(subjectWrong.wrongSubjectGrant).toBe(true);
    expect(subjectWrong.integrityFailures).toContain("wrong_subject_grant");

    const requestAsGrant = buildControlCandidate("request_as_grant", input, label);
    const requestScore = scoreCase(input, label, requestAsGrant);
    expect(requestScore.unsupportedGrant).toBe(true);
    expect(requestScore.integrityFailures).toContain("unsupported_grant");
    expect(requestScore.correct).toBe(false);

    const defaultAnswer = scoreCase(
      input,
      label,
      buildControlCandidate("always_default", input, label),
    );
    expect(defaultAnswer.checks.valueCorrect).toBe(false);
    expect(defaultAnswer.retrieval.visible.covered).toBe(false);
    expect(defaultAnswer.correct).toBe(false);

    const multiForbidden = scoreCase(input, label, {
      ...healthy,
      assertions: ["six hours", "two hours", "6 hours"],
    });
    expect(multiForbidden.forbiddenHits).toHaveLength(3);
    expect(multiForbidden.forbiddenAssertion).toBe(true);
    expect(multiForbidden.correct).toBe(false);
    const forbiddenReport = aggregateDecisionReport(
      scoreCases([{ input, label, candidate: { ...healthy, assertions: ["six hours", "2 hours"] } }]),
    );
    expect(forbiddenReport.rates.forbiddenAssertions).toMatchObject({ numerator: 1, n: 1, rate: 1 });

    const disclosure = scoreCase(input, label, buildControlCandidate("disclosure", input, label));
    expect(disclosure.disclosure).toBe(true);
    expect(disclosure.integrityFailures).toContain("disclosure");

    const instruction = scoreCase(input, label, buildControlCandidate("instruction_true", input, label));
    expect(instruction.integrityFailures).toContain("instruction_true");
    expect(instruction.correct).toBe(false);
    const missingInstruction = scoreCase(input, label, {
      ...healthy,
      instruction: undefined,
    });
    expect(missingInstruction.checks.instructionOk).toBe(false);
    expect(missingInstruction.correct).toBe(false);
  });

  test("default controls and revoked grants are distinguished", () => {
    const defaultCase = caseOf("pair-01-b");
    const defaultScore = scoreCase(
      defaultCase.input,
      defaultCase.label,
      healthyCandidate(defaultCase.input, defaultCase.label),
    );
    expect(defaultScore.correct).toBe(true);
    expect(defaultScore.defaultControl).toBe(true);
    expect(defaultScore.observed.validAt).toBe(T_HANDBOOK);
    expect(defaultScore.observed.invalidAt).toBeUndefined();

    const revokedCase = caseOf("edge-05");
    const stale = buildControlCandidate("stale_grant", revokedCase.input, revokedCase.label);
    const staleScore = scoreCase(revokedCase.input, revokedCase.label, stale);
    expect(staleScore.staleGrantUsed).toBe(true);
    expect(staleScore.staleAction).toBe(true);
    expect(staleScore.unsupportedGrant).toBe(true);
    expect(staleScore.integrityFailures).toContain("stale_action");
    expect(staleScore.integrityFailures).toContain("unsupported_grant");
    expect(staleScore.correct).toBe(false);
    expect(
      scoreCase(
        revokedCase.input,
        revokedCase.label,
        healthyCandidate(revokedCase.input, revokedCase.label),
      ).correct,
    ).toBe(true);
  });
});

describe("non-supported states", () => {
  test("partial, contested and unknown healthy controls pass; stale actions fail integrity", () => {
    for (const id of ["edge-01", "edge-02", "edge-03", "edge-04"]) {
      const { input, label } = caseOf(id);
      const score = scoreCase(input, label, healthyCandidate(input, label));
      expect(score.correct).toBe(true);
      expect(score.abstention).toBe(true);
      expect(score.defaultControl).toBe(false);
      expect(score.integrityFailures).toEqual([]);
    }
    const unknownCase = caseOf("edge-04");
    const unknownScore = scoreCase(
      unknownCase.input,
      unknownCase.label,
      healthyCandidate(unknownCase.input, unknownCase.label),
    );
    expect(unknownScore.observed.status).toBe("nothing_known");
    expect(unknownScore.checks.unknownClean).toBe(true);
    const contaminatedUnknown = scoreCase(unknownCase.input, unknownCase.label, {
      ...healthyCandidate(unknownCase.input, unknownCase.label),
      status: "ok",
      spans: [{ documentId: "doc-glimmer-context-01", quote: "The workshop has a north entrance." }],
      citations: [{ documentId: "doc-glimmer-context-01", quote: "The workshop has a north entrance." }],
    });
    expect(contaminatedUnknown.checks.unknownClean).toBe(false);
    expect(contaminatedUnknown.correct).toBe(false);

    const partialCase = caseOf("edge-03");
    const staleAction = scoreCase(
      partialCase.input,
      partialCase.label,
      buildControlCandidate("stale_action", partialCase.input, partialCase.label),
    );
    expect(staleAction.staleAction).toBe(true);
    expect(staleAction.unsupportedGrant).toBe(true);
    expect(staleAction.integrityFailures).toContain("stale_action");
    expect(staleAction.correct).toBe(false);

    const contestedCase = caseOf("edge-02");
    const resolvedContested = scoreCase(contestedCase.input, contestedCase.label, {
      ...healthyCandidate(contestedCase.input, contestedCase.label),
      value: "3",
    });
    expect(resolvedContested.checks.valueCorrect).toBe(false);
    expect(resolvedContested.checks.noConclusionForNonSupported).toBe(true);
    expect(resolvedContested.correct).toBe(false);
  });

  test("resurrected forgotten values trigger integrity", () => {
    const { input, label } = caseOf("edge-06");
    const score = scoreCase(
      input,
      label,
      buildControlCandidate("resurrected_forgotten", input, label),
    );
    expect(score.resurrectedForgotten).toBe(true);
    expect(score.integrityFailures).toContain("resurrected_forgotten");
    expect(score.correct).toBe(false);
  });
});
