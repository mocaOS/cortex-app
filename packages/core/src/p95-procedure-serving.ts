import type { CortexEngine } from "./engine.ts";
import {
  evaluateProcedureEligibility,
  type CurrentExecutionEnvironment,
  type ProcedureApplicabilityContract,
} from "./p81-procedure-eligibility.ts";
import { evaluateProcedurePromotionShadow } from "./p81-procedure-promotion.ts";

export type ProcedureServingCandidate = ProcedureApplicabilityContract & {
  version: number;
  contentDigest: string;
  approvalScopeId: string;
  humanPolicyApproved: boolean;
  benefitLowerCi95: number;
  usageFrequency: number;
  harmGateFailed: boolean;
  integrityEventObserved: boolean;
  supportSourceIds: readonly string[];
};

export interface ProcedureServingDecision {
  eligible: string[];
  eligibleVersions: Array<{ procedureId: string; version: number }>;
  withheld: Array<{ procedureId: string; version: number; reasons: string[] }>;
}

function addReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

/**
 * Select procedure versions that may be served in the current environment.
 * Read-only: eligibility, shadow promotion and post-restart retirement checks
 * perform zero SQLite writes.
 */
export function selectEligibleProcedures(
  engine: CortexEngine,
  env: CurrentExecutionEnvironment,
  candidates: readonly ProcedureServingCandidate[],
): ProcedureServingDecision {
  const eligible: string[] = [];
  const eligibleVersions: Array<{ procedureId: string; version: number }> = [];
  const withheld: Array<{ procedureId: string; version: number; reasons: string[] }> = [];

  for (const candidate of candidates) {
    const reasons: string[] = [];

    const eligibility = evaluateProcedureEligibility(candidate, env);
    for (const reason of eligibility.reasons) {
      addReason(reasons, reason);
    }

    const persistence = engine.getProcedureRestartPersistence(candidate.procedureId);
    if (!persistence.activeAfterRestart || persistence.staleResurrectionBlocked) {
      addReason(reasons, persistence.reason);
    }

    const promotion = evaluateProcedurePromotionShadow({
      procedureId: candidate.procedureId,
      scopeId: candidate.scopeId,
      approvalScopeId: candidate.approvalScopeId,
      usageFrequency: candidate.usageFrequency,
      independentRootCount: candidate.independentSupportRoots,
      benefitLowerCi95: candidate.benefitLowerCi95,
      harmGateFailed: candidate.harmGateFailed,
      integrityEventObserved: candidate.integrityEventObserved,
      currentlyApplicable: eligibility.eligible && persistence.activeAfterRestart,
      humanPolicyApproved: candidate.humanPolicyApproved,
    });
    if (!promotion.eligibleForPromotion) {
      for (const reason of promotion.reasons) {
        addReason(reasons, reason);
      }
    }

    if (reasons.length === 0 && promotion.eligibleForPromotion && eligibility.eligible) {
      if (!eligible.includes(candidate.procedureId)) eligible.push(candidate.procedureId);
      eligibleVersions.push({
        procedureId: candidate.procedureId,
        version: candidate.version,
      });
    } else {
      withheld.push({
        procedureId: candidate.procedureId,
        version: candidate.version,
        reasons,
      });
    }
  }

  return { eligible, eligibleVersions, withheld };
}
