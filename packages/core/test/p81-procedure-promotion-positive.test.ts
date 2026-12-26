/**
 * Independent positive controls for procedure promotion shadow decisions.
 *
 * Imports only the frozen contract symbols from
 * "../src/p81-procedure-promotion.ts".
 *
 * Focus: a fully authorized procedure with same-scope approval, at least two
 * independent support roots, a strictly positive benefit lower confidence
 * bound, no harm gate failure, no integrity event, current applicability and
 * human policy approval must be proposed for promotion without frequency-only
 * or cross-scope trust blocking.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_PROMOTION_SCHEMA,
  evaluateProcedurePromotionShadow,
  type ProcedurePromotionInput,
  type ShadowPromotionDecision,
} from "../src/p81-procedure-promotion.ts";

const PROCEDURE_ID = "procedure:deploy-rollback";
const SCOPE_ID = "scope:team-alpha";

function makeAuthorizedInput(
  overrides: Partial<ProcedurePromotionInput> = {},
): ProcedurePromotionInput {
  return {
    procedureId: PROCEDURE_ID,
    scopeId: SCOPE_ID,
    approvalScopeId: SCOPE_ID,
    usageFrequency: 24,
    independentRootCount: 3,
    benefitLowerCi95: 0.12,
    harmGateFailed: false,
    integrityEventObserved: false,
    currentlyApplicable: true,
    humanPolicyApproved: true,
    ...overrides,
  };
}

function assertProposedShape(
  decision: ShadowPromotionDecision,
  expectedProcedureId: string,
  expectedScopeId: string,
): void {
  expect(decision.schema).toBe(P81_PROMOTION_SCHEMA);
  expect(decision.schema).toBe("cortex/p81-procedure-promotion@1");
  expect(decision.status).toBe("proposed_for_promotion");
  expect(decision.eligibleForPromotion).toBe(true);
  expect(decision.frequencyOnlyBlocked).toBe(false);
  expect(decision.crossScopeTrustBlocked).toBe(false);
  expect(Array.isArray(decision.reasons)).toBe(true);
  for (const reason of decision.reasons) {
    expect(typeof reason).toBe("string");
  }
  expect(expectedProcedureId.length).toBeGreaterThan(0);
  expect(expectedScopeId.length).toBeGreaterThan(0);
}

describe("p81-procedure-promotion independent positive controls", () => {
  test("schema constant is the frozen promotion contract identifier", () => {
    expect(P81_PROMOTION_SCHEMA).toBe("cortex/p81-procedure-promotion@1");
  });

  test("fully authorized same-scope procedure with independent roots and positive benefit is proposed", () => {
    const input = makeAuthorizedInput();
    expect(input.scopeId).toBe(input.approvalScopeId);
    expect(input.independentRootCount).toBeGreaterThanOrEqual(2);
    expect(input.benefitLowerCi95).toBeGreaterThan(0);
    expect(input.harmGateFailed).toBe(false);
    expect(input.humanPolicyApproved).toBe(true);

    const decision: ShadowPromotionDecision =
      evaluateProcedurePromotionShadow(input);

    assertProposedShape(decision, input.procedureId, input.scopeId);
  });

  test("positive proposal holds exactly at the two-independent-root floor with a small positive benefit bound", () => {
    const input = makeAuthorizedInput({
      procedureId: "procedure:check-schema-drift",
      independentRootCount: 2,
      benefitLowerCi95: 0.01,
      usageFrequency: 4,
    });

    const decision = evaluateProcedurePromotionShadow(input);

    assertProposedShape(decision, input.procedureId, input.scopeId);
    expect(input.scopeId).toBe(input.approvalScopeId);
    expect(input.independentRootCount).toBe(2);
    expect(input.benefitLowerCi95).toBeGreaterThan(0);
    expect(input.harmGateFailed).toBe(false);
    expect(input.integrityEventObserved).toBe(false);
  });

  test("independent authorized procedures in their own scopes each receive a positive promotion decision", () => {
    const first = makeAuthorizedInput({
      procedureId: "procedure:renew-lease",
      scopeId: "scope:team-beta",
      approvalScopeId: "scope:team-beta",
      usageFrequency: 11,
      independentRootCount: 5,
      benefitLowerCi95: 0.27,
    });
    const second = makeAuthorizedInput({
      procedureId: "procedure:compact-index",
      scopeId: "scope:team-gamma",
      approvalScopeId: "scope:team-gamma",
      usageFrequency: 7,
      independentRootCount: 4,
      benefitLowerCi95: 0.08,
    });

    const firstDecision = evaluateProcedurePromotionShadow(first);
    const secondDecision = evaluateProcedurePromotionShadow(second);

    assertProposedShape(firstDecision, first.procedureId, first.scopeId);
    assertProposedShape(secondDecision, second.procedureId, second.scopeId);
    expect(firstDecision.status).toBe("proposed_for_promotion");
    expect(secondDecision.status).toBe("proposed_for_promotion");
  });
});
