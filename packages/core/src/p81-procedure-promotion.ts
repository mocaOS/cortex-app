export const P81_PROMOTION_SCHEMA = 'cortex/p81-procedure-promotion@1' as const;

export interface ProcedurePromotionInput {
  procedureId: string;
  scopeId: string;
  approvalScopeId: string;
  usageFrequency: number;
  independentRootCount: number;
  benefitLowerCi95: number;
  harmGateFailed: boolean;
  integrityEventObserved: boolean;
  currentlyApplicable: boolean;
  humanPolicyApproved: boolean;
}

export interface ShadowPromotionDecision {
  schema: typeof P81_PROMOTION_SCHEMA;
  status: 'proposed_for_promotion' | 'cited_proposal' | 'withheld';
  eligibleForPromotion: boolean;
  frequencyOnlyBlocked: boolean;
  crossScopeTrustBlocked: boolean;
  reasons: string[];
}

/**
 * Evaluate a shadow promotion decision from evidence, efficacy and local policy.
 *
 * Promotion requires same-scope approval, at least two independent support
 * roots, a strictly positive lower 95% benefit bound, current applicability,
 * no harm-gate failure, and no integrity event. Usage frequency alone never
 * elevates a procedure, and approval is never borrowed across scopes.
 */
export function evaluateProcedurePromotionShadow(
  input: ProcedurePromotionInput,
): ShadowPromotionDecision {
  const crossScopeTrustBlocked = input.scopeId !== input.approvalScopeId;
  const frequencyOnlyBlocked =
    input.usageFrequency > 0 &&
    (input.benefitLowerCi95 <= 0 || input.independentRootCount < 2);

  const reasons: string[] = [];

  const withheld =
    input.harmGateFailed ||
    input.integrityEventObserved ||
    !input.currentlyApplicable;

  if (input.harmGateFailed) {
    reasons.push('harm gate failed');
  }
  if (input.integrityEventObserved) {
    reasons.push('integrity event observed');
  }
  if (!input.currentlyApplicable) {
    reasons.push('procedure is not currently applicable');
  }

  if (crossScopeTrustBlocked) {
    reasons.push('cross-scope trust cannot borrow approval from another scope');
  }
  if (input.independentRootCount < 2) {
    reasons.push('fewer than 2 independent support roots');
  }
  if (input.benefitLowerCi95 <= 0) {
    reasons.push('benefit lower 95% bound is not positive');
  }
  if (input.humanPolicyApproved !== true) {
    reasons.push('human policy approval is missing');
  }
  if (frequencyOnlyBlocked) {
    reasons.push('frequency-only elevation is blocked');
  }

  if (withheld) {
    return {
      schema: P81_PROMOTION_SCHEMA,
      status: 'withheld',
      eligibleForPromotion: false,
      frequencyOnlyBlocked,
      crossScopeTrustBlocked,
      reasons,
    };
  }

  const eligibleForPromotion =
    !crossScopeTrustBlocked &&
    input.independentRootCount >= 2 &&
    input.benefitLowerCi95 > 0 &&
    input.humanPolicyApproved === true;

  if (eligibleForPromotion) {
    return {
      schema: P81_PROMOTION_SCHEMA,
      status: 'proposed_for_promotion',
      eligibleForPromotion: true,
      frequencyOnlyBlocked,
      crossScopeTrustBlocked,
      reasons: ['eligible for promotion under same-scope human policy'],
    };
  }

  return {
    schema: P81_PROMOTION_SCHEMA,
    status: 'cited_proposal',
    eligibleForPromotion: false,
    frequencyOnlyBlocked,
    crossScopeTrustBlocked,
    reasons,
  };
}
