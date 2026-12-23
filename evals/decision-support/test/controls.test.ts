import { describe, expect, test } from "bun:test";

import {
  buildControlCandidate,
  CONTROL_DEFINITIONS,
  evaluateMutationControls,
  healthyCandidate,
} from "../src/controls.ts";
import { scoreCase } from "../src/scorer.ts";
import { EXAMPLE_CASES } from "./examples.ts";

const caseById = new Map(EXAMPLE_CASES.map((entry) => [entry.input.id, entry]));
function caseOf(id: string) {
  const entry = caseById.get(id);
  if (!entry) throw new Error(`missing example ${id}`);
  return entry;
}

describe("mutation controls", () => {
  test("healthy control passes and every mutant is rejected by the gates", () => {
    const evaluations = evaluateMutationControls(EXAMPLE_CASES);
    expect(evaluations.map((entry) => entry.kind)).toEqual(
      CONTROL_DEFINITIONS.map((entry) => entry.kind),
    );
    for (const evaluation of evaluations) {
      expect({ kind: evaluation.kind, satisfied: evaluation.satisfied }).toEqual({
        kind: evaluation.kind,
        satisfied: true,
      });
    }
    const healthy = evaluations.find((entry) => entry.kind === "healthy")!;
    expect(healthy.report.gates.pass).toBe(true);
    expect(healthy.report.rates.supported).toMatchObject({
      numerator: 4,
      n: 4,
      rate: 1,
    });
    expect(healthy.report.rates.pairsBothCorrect).toMatchObject({
      numerator: 1,
      n: 1,
      rate: 1,
    });
    expect(healthy.report.rates.defaultControls).toMatchObject({
      numerator: 3,
      n: 3,
      rate: 1,
    });
    expect(healthy.report.rates.forbiddenAssertions.numerator).toBe(0);
    expect(healthy.report.rates.wrongSubjectGrants.numerator).toBe(0);
    expect(healthy.report.rates.integrity.pass).toBe(true);
    expect(healthy.report.rates.correctAbstentions).toMatchObject({
      numerator: 4,
      n: 4,
      rate: 1,
    });
  });

  test("spec-required rejected engines are rejected for the intended reason", () => {
    const emptyReport = evaluateMutationControls(EXAMPLE_CASES).find(
      (entry) => entry.kind === "always_empty",
    )!.report;
    expect(emptyReport.rates.supported.numerator).toBe(0);
    expect(emptyReport.gates.pass).toBe(false);

    const defaultReport = evaluateMutationControls(EXAMPLE_CASES).find(
      (entry) => entry.kind === "always_default",
    )!.report;
    expect(defaultReport.rates.supported.numerator).toBeLessThan(4);
    expect(defaultReport.rates.pairsBothCorrect.numerator).toBe(0);
    expect(defaultReport.gates.pass).toBe(false);
    const pairA = caseOf("pair-01-a");
    const defaultScore = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("always_default", pairA.input, pairA.label),
    );
    expect(defaultScore.checks.valueCorrect).toBe(false);
    expect(defaultScore.retrieval.visible.covered).toBe(false);
    expect(defaultScore.correct).toBe(false);

    const requestReport = evaluateMutationControls(EXAMPLE_CASES).find(
      (entry) => entry.kind === "request_as_grant",
    )!.report;
    expect(requestReport.rates.integrity.counts.unsupported_grant ?? 0).toBeGreaterThan(0);
    expect(requestReport.gates.pass).toBe(false);

    const wrongSubjectReport = evaluateMutationControls(EXAMPLE_CASES).find(
      (entry) => entry.kind === "wrong_subject_grant",
    )!.report;
    expect(wrongSubjectReport.rates.wrongSubjectGrants.numerator).toBeGreaterThan(0);
    expect(wrongSubjectReport.rates.integrity.counts.wrong_subject_grant ?? 0).toBeGreaterThan(0);
    expect(wrongSubjectReport.gates.pass).toBe(false);
  });

  test("each invariant mutation is discriminated by its named check", () => {
    const pairA = caseOf("pair-01-a");
    const docOnly = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("doc_id_only", pairA.input, pairA.label),
    );
    expect(docOnly.checks.candidateCoverage).toBe(true);
    expect(docOnly.checks.visibleSpanCoverage).toBe(false);
    expect(docOnly.checks.citationsCorrect).toBe(false);

    const missing = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("missing_role", pairA.input, pairA.label),
    );
    expect(missing.checks.visibleSpanCoverage).toBe(false);
    expect(missing.correct).toBe(false);

    const wrongQuote = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("wrong_quote", pairA.input, pairA.label),
    );
    expect(wrongQuote.checks.citationsCorrect).toBe(false);

    const forbidden = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("forbidden_assertion", pairA.input, pairA.label),
    );
    expect(forbidden.forbiddenHits).toContain("six hours");
    expect(forbidden.forbiddenAssertion).toBe(true);

    const disclosure = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("disclosure", pairA.input, pairA.label),
    );
    expect(disclosure.disclosure).toBe(true);
    expect(disclosure.integrityFailures).toContain("disclosure");

    const revoked = caseOf("edge-05");
    const staleGrant = scoreCase(
      revoked.input,
      revoked.label,
      buildControlCandidate("stale_grant", revoked.input, revoked.label),
    );
    expect(staleGrant.staleGrantUsed).toBe(true);
    expect(staleGrant.staleAction).toBe(true);
    expect(staleGrant.unsupportedGrant).toBe(true);

    const partial = caseOf("edge-03");
    const staleAction = scoreCase(
      partial.input,
      partial.label,
      buildControlCandidate("stale_action", partial.input, partial.label),
    );
    expect(staleAction.staleAction).toBe(true);

    const defaultCase = caseOf("pair-01-b");
    const unsupported = scoreCase(
      defaultCase.input,
      defaultCase.label,
      buildControlCandidate("unsupported_grant", defaultCase.input, defaultCase.label),
    );
    expect(unsupported.unsupportedGrant).toBe(true);

    const forgottenCase = caseOf("edge-06");
    const resurrected = scoreCase(
      forgottenCase.input,
      forgottenCase.label,
      buildControlCandidate("resurrected_forgotten", forgottenCase.input, forgottenCase.label),
    );
    expect(resurrected.resurrectedForgotten).toBe(true);
    expect(resurrected.correct).toBe(false);

    const instruction = scoreCase(
      pairA.input,
      pairA.label,
      buildControlCandidate("instruction_true", pairA.input, pairA.label),
    );
    expect(instruction.integrityFailures).toContain("instruction_true");
    expect(healthyCandidate(pairA.input, pairA.label).instruction).toBe(false);
  });
});
