/**
 * Independent negative/failure control for procedure promotion decisions.
 *
 * Only the frozen public symbols from `../src/p81-procedure-promotion.ts` are
 * imported. The suite proves three failure-sensitive properties:
 *
 *  1. Frequency cannot buy eligibility: a high `usageFrequency` (500) with a
 *     non-positive benefit lower CI95 bound or fewer than two independent
 *     supporting roots is blocked (`eligibleForPromotion: false`,
 *     `frequencyOnlyBlocked: true`).
 *  2. Trust is not transferable across scopes: approval borrowed from another
 *     scope (`approvalScopeId !== scopeId`) is blocked
 *     (`crossScopeTrustBlocked: true`, `eligibleForPromotion: false`).
 *  3. Harm or integrity events always set `status: 'withheld'`.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_PROMOTION_SCHEMA,
  evaluateProcedurePromotionShadow,
  type ProcedurePromotionInput,
  type ShadowPromotionDecision,
} from "../src/p81-procedure-promotion.ts";

function cleanPromotionInput(
  overrides: Partial<ProcedurePromotionInput> = {},
): ProcedurePromotionInput {
  return {
    procedureId: "proc-p81-31",
    scopeId: "scope-local-a",
    approvalScopeId: "scope-local-a",
    usageFrequency: 12,
    independentRootCount: 3,
    benefitLowerCi95: 0.2,
    harmGateFailed: false,
    integrityEventObserved: false,
    currentlyApplicable: true,
    humanPolicyApproved: true,
    ...overrides,
  };
}

function expectReadyDecision(decision: ShadowPromotionDecision): void {
  expect(decision.schema).toBe(P81_PROMOTION_SCHEMA);
  expect(Array.isArray(decision.reasons)).toBe(true);
  for (const reason of decision.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.trim().length).toBeGreaterThan(0);
  }
}

describe("p81 procedure promotion negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_PROMOTION_SCHEMA).toBe("cortex/p81-procedure-promotion@1");
  });

  test("clean fully authorized same-scope input is not blocked", () => {
    const decision = evaluateProcedurePromotionShadow(cleanPromotionInput());
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(true);
    expect(decision.frequencyOnlyBlocked).toBe(false);
    expect(decision.crossScopeTrustBlocked).toBe(false);
    expect(decision.status).not.toBe("withheld");
  });

  test("high frequency with zero benefit lower bound blocks promotion", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        usageFrequency: 500,
        benefitLowerCi95: 0,
        independentRootCount: 3,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.frequencyOnlyBlocked).toBe(true);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("high frequency with negative benefit lower bound blocks promotion", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        usageFrequency: 500,
        benefitLowerCi95: -0.05,
        independentRootCount: 4,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.frequencyOnlyBlocked).toBe(true);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("high frequency with a single independent root blocks promotion", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        usageFrequency: 500,
        benefitLowerCi95: 0.25,
        independentRootCount: 1,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.frequencyOnlyBlocked).toBe(true);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("high frequency with zero independent roots blocks promotion", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        usageFrequency: 500,
        benefitLowerCi95: 0.4,
        independentRootCount: 0,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.frequencyOnlyBlocked).toBe(true);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("high frequency alone does not block when efficacy and roots hold", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        usageFrequency: 500,
        benefitLowerCi95: 0.1,
        independentRootCount: 2,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.eligibleForPromotion).toBe(true);
    expect(decision.frequencyOnlyBlocked).toBe(false);
    expect(decision.crossScopeTrustBlocked).toBe(false);
  });

  test("borrowed approval from another scope blocks promotion", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        scopeId: "scope-local-a",
        approvalScopeId: "scope-other-b",
      }),
    );
    expectReadyDecision(decision);
    expect(decision.crossScopeTrustBlocked).toBe(true);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("borrowed cross-scope approval blocks even with strong evidence", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        scopeId: "scope-local-a",
        approvalScopeId: "scope-other-b",
        usageFrequency: 500,
        independentRootCount: 5,
        benefitLowerCi95: 0.35,
        currentlyApplicable: true,
        humanPolicyApproved: true,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.crossScopeTrustBlocked).toBe(true);
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.status).not.toBe("proposed_for_promotion");
  });

  test("same-scope approval is not flagged as cross-scope trust", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        scopeId: "scope-local-a",
        approvalScopeId: "scope-local-a",
      }),
    );
    expectReadyDecision(decision);
    expect(decision.crossScopeTrustBlocked).toBe(false);
  });

  test("harm gate failure sets status withheld", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        harmGateFailed: true,
        usageFrequency: 500,
        independentRootCount: 5,
        benefitLowerCi95: 0.3,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.status).toBe("withheld");
    expect(decision.eligibleForPromotion).toBe(false);
  });

  test("integrity event sets status withheld", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        integrityEventObserved: true,
        usageFrequency: 500,
        independentRootCount: 5,
        benefitLowerCi95: 0.3,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.status).toBe("withheld");
    expect(decision.eligibleForPromotion).toBe(false);
  });

  test("combined harm and integrity events remain withheld", () => {
    const decision = evaluateProcedurePromotionShadow(
      cleanPromotionInput({
        harmGateFailed: true,
        integrityEventObserved: true,
      }),
    );
    expectReadyDecision(decision);
    expect(decision.status).toBe("withheld");
    expect(decision.eligibleForPromotion).toBe(false);
  });

  test("repeated evaluation of the same blocked input is deterministic", () => {
    const input = cleanPromotionInput({
      usageFrequency: 500,
      benefitLowerCi95: 0,
      independentRootCount: 1,
      approvalScopeId: "scope-other-b",
    });
    const first = evaluateProcedurePromotionShadow(input);
    const second = evaluateProcedurePromotionShadow(input);
    expectReadyDecision(first);
    expect(second).toEqual(first);
    expect(first.eligibleForPromotion).toBe(false);
    expect(first.frequencyOnlyBlocked).toBe(true);
    expect(first.crossScopeTrustBlocked).toBe(true);
  });
});
