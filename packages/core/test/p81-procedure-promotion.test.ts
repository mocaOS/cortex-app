import { describe, expect, test } from "bun:test";

import {
  P81_PROMOTION_SCHEMA,
  evaluateProcedurePromotionShadow,
  type ProcedurePromotionInput,
} from "../src/p81-procedure-promotion.ts";

function baseInput(
  overrides: Partial<ProcedurePromotionInput> = {},
): ProcedurePromotionInput {
  return {
    procedureId: "proc-1",
    scopeId: "scope-a",
    approvalScopeId: "scope-a",
    usageFrequency: 25,
    independentRootCount: 2,
    benefitLowerCi95: 0.12,
    harmGateFailed: false,
    integrityEventObserved: false,
    currentlyApplicable: true,
    humanPolicyApproved: true,
    ...overrides,
  };
}

describe("evaluateProcedurePromotionShadow", () => {
  test("proposes promotion when all gates hold in the same scope", () => {
    const decision = evaluateProcedurePromotionShadow(baseInput());

    expect(decision.schema).toBe(P81_PROMOTION_SCHEMA);
    expect(decision.status).toBe("proposed_for_promotion");
    expect(decision.eligibleForPromotion).toBe(true);
    expect(decision.crossScopeTrustBlocked).toBe(false);
    expect(decision.frequencyOnlyBlocked).toBe(false);
    expect(decision.reasons.length).toBeGreaterThan(0);
  });

  test("withholds on harm gate failure, integrity event, or inapplicability", () => {
    for (const overrides of [
      { harmGateFailed: true },
      { integrityEventObserved: true },
      { currentlyApplicable: false },
    ]) {
      const decision = evaluateProcedurePromotionShadow(baseInput(overrides));
      expect(decision.status).toBe("withheld");
      expect(decision.eligibleForPromotion).toBe(false);
      expect(decision.reasons.length).toBeGreaterThan(0);
    }
  });

  test("withholding dominates otherwise eligible evidence", () => {
    const decision = evaluateProcedurePromotionShadow(
      baseInput({ harmGateFailed: true }),
    );
    expect(decision.status).toBe("withheld");
    expect(decision.eligibleForPromotion).toBe(false);
  });

  test("blocks borrowed cross-scope approval as a cited proposal", () => {
    const decision = evaluateProcedurePromotionShadow(
      baseInput({ scopeId: "scope-a", approvalScopeId: "scope-b" }),
    );

    expect(decision.crossScopeTrustBlocked).toBe(true);
    expect(decision.status).toBe("cited_proposal");
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.reasons.some((reason) => /cross-scope/i.test(reason))).toBe(
      true,
    );
  });

  test("blocks frequency-only elevation without efficacy or roots", () => {
    const lowBenefit = evaluateProcedurePromotionShadow(
      baseInput({ usageFrequency: 100, benefitLowerCi95: 0 }),
    );
    expect(lowBenefit.frequencyOnlyBlocked).toBe(true);
    expect(lowBenefit.status).toBe("cited_proposal");
    expect(lowBenefit.eligibleForPromotion).toBe(false);

    const fewRoots = evaluateProcedurePromotionShadow(
      baseInput({ usageFrequency: 100, independentRootCount: 1 }),
    );
    expect(fewRoots.frequencyOnlyBlocked).toBe(true);
    expect(fewRoots.status).toBe("cited_proposal");
    expect(fewRoots.eligibleForPromotion).toBe(false);
  });

  test("zero usage is not flagged as frequency-only", () => {
    const decision = evaluateProcedurePromotionShadow(
      baseInput({ usageFrequency: 0, benefitLowerCi95: 0 }),
    );
    expect(decision.frequencyOnlyBlocked).toBe(false);
    expect(decision.status).toBe("cited_proposal");
  });

  test("requires human policy approval", () => {
    const decision = evaluateProcedurePromotionShadow(
      baseInput({ humanPolicyApproved: false }),
    );
    expect(decision.status).toBe("cited_proposal");
    expect(decision.eligibleForPromotion).toBe(false);
    expect(decision.reasons.some((reason) => /approval/i.test(reason))).toBe(
      true,
    );
  });

  test("requires strictly positive benefit lower bound and at least two roots", () => {
    const zeroBenefit = evaluateProcedurePromotionShadow(
      baseInput({ benefitLowerCi95: 0 }),
    );
    expect(zeroBenefit.status).toBe("cited_proposal");
    expect(zeroBenefit.eligibleForPromotion).toBe(false);

    const negativeBenefit = evaluateProcedurePromotionShadow(
      baseInput({ benefitLowerCi95: -0.05 }),
    );
    expect(negativeBenefit.status).toBe("cited_proposal");
    expect(negativeBenefit.eligibleForPromotion).toBe(false);

    const singleRoot = evaluateProcedurePromotionShadow(
      baseInput({ independentRootCount: 1 }),
    );
    expect(singleRoot.status).toBe("cited_proposal");
    expect(singleRoot.eligibleForPromotion).toBe(false);
  });
});
