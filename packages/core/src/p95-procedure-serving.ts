import type { CortexEngine } from "./engine.ts";
import { estimateClusteredBenefitAndHarm } from "./p81-harm-estimation.ts";
import {
  evaluateProcedureEligibility,
  type CurrentExecutionEnvironment,
  type ProcedureApplicabilityContract,
  type SourceVersionPrerequisite,
} from "./p81-procedure-eligibility.ts";
import { evaluateProcedurePromotionShadow } from "./p81-procedure-promotion.ts";

export const P95_PROCEDURE_APPROVAL_SCHEMA =
  "cortex/p95-procedure-approval@1" as const;

export interface ProcedureVersionApprovalInput {
  scopeId: string;
  procedureId: string;
  version: number;
  approvalScopeId?: string;
  toolSchemaDigest: string;
  requiredRole: string;
  taskKind: string;
  sourceVersions?: readonly SourceVersionPrerequisite[];
  supportSourceIds?: readonly string[];
  contentDigest?: string;
}

export interface ProcedureVersionApprovalRecord {
  schema: typeof P95_PROCEDURE_APPROVAL_SCHEMA;
  scopeId: string;
  procedureId: string;
  version: number;
  approvalScopeId: string;
  toolSchemaDigest: string;
  requiredRole: string;
  taskKind: string;
  sourceVersions: readonly SourceVersionPrerequisite[];
  supportSourceIds?: readonly string[];
  contentDigest?: string;
  humanPolicyApproved: true;
  approvedBy: string;
  approvedAtMs: number;
}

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
 *
 * Wave 108: approval, independent roots, tool-contract applicability and
 * measured benefit are derived from persisted local state keyed by the exact
 * `(scopeId, procedureId, version)`. Credit and harm never transfer between
 * versions. Read-only: zero SQLite writes.
 */
export function selectEligibleProcedures(
  engine: CortexEngine,
  env: CurrentExecutionEnvironment,
  candidates: readonly ProcedureServingCandidate[],
): ProcedureServingDecision {
  const eligible: string[] = [];
  const eligibleVersions: Array<{ procedureId: string; version: number }> = [];
  const withheld: Array<{
    procedureId: string;
    version: number;
    reasons: string[];
  }> = [];

  for (const candidate of candidates) {
    const reasons: string[] = [];

    const approval = engine.getProcedureVersionApproval(
      candidate.scopeId,
      candidate.procedureId,
      candidate.version,
    );
    const outcomes = engine.listProcedureOutcomeRecords(
      candidate.procedureId,
      candidate.scopeId,
      candidate.version,
    );

    const roots = new Set<string>();
    const outcomeSchemaDigests = new Set<string>();
    let anyHarmOutcome = false;
    for (const outcome of outcomes) {
      const observed =
        typeof outcome.observedEffect === "string"
          ? outcome.observedEffect
          : outcome.outcome;
      if (observed === "harm") anyHarmOutcome = true;
      if (
        observed === "success" &&
        typeof outcome.independentRootId === "string" &&
        outcome.independentRootId.trim().length > 0
      ) {
        roots.add(outcome.independentRootId.trim());
      }
      if (
        typeof outcome.toolSchemaDigest === "string" &&
        outcome.toolSchemaDigest.length > 0
      ) {
        outcomeSchemaDigests.add(outcome.toolSchemaDigest);
      }
    }

    if (approval === undefined) {
      addReason(reasons, "human_policy_approval_missing_persisted");
    } else {
      if (
        approval.approvalScopeId !== candidate.scopeId ||
        approval.scopeId !== candidate.scopeId
      ) {
        addReason(
          reasons,
          "cross-scope trust cannot borrow approval from another scope",
        );
      }
      if (
        approval.contentDigest !== undefined &&
        candidate.contentDigest !== undefined &&
        approval.contentDigest !== candidate.contentDigest
      ) {
        addReason(reasons, "content_digest_mismatch");
      }
      for (const digest of outcomeSchemaDigests) {
        if (digest !== approval.toolSchemaDigest) {
          addReason(reasons, "tool_schema_mismatch");
          addReason(reasons, "tool_contract_changed");
        }
      }
      if (outcomes.length > 0 && outcomeSchemaDigests.size === 0) {
        addReason(reasons, "tool_schema_mismatch");
        addReason(reasons, "tool_contract_changed");
      }
    }
    if (outcomes.length === 0) {
      addReason(reasons, "no_persisted_outcome_evidence");
    }

    const contract: ProcedureApplicabilityContract = {
      procedureId: candidate.procedureId,
      scopeId: candidate.scopeId,
      requiredRole: approval?.requiredRole ?? "",
      taskKind: approval?.taskKind ?? "",
      toolSchemaDigest: approval?.toolSchemaDigest ?? "",
      sourceVersions: approval?.sourceVersions ?? [],
      independentSupportRoots: roots.size,
    };
    const eligibility = evaluateProcedureEligibility(contract, env);
    for (const reason of eligibility.reasons) {
      addReason(reasons, reason);
    }
    if (
      approval !== undefined &&
      approval.toolSchemaDigest !== env.toolSchemaDigest
    ) {
      addReason(reasons, "tool_schema_mismatch");
      addReason(reasons, "tool_contract_changed");
    }
    if (approval !== undefined && outcomeSchemaDigests.size > 0) {
      for (const digest of outcomeSchemaDigests) {
        if (digest !== env.toolSchemaDigest) {
          addReason(reasons, "tool_schema_mismatch");
          addReason(reasons, "tool_contract_changed");
        }
      }
    }

    const persistence = engine.getProcedureRestartPersistence(
      candidate.procedureId,
      candidate.version,
      candidate.scopeId,
    );
    if (!persistence.activeAfterRestart || persistence.staleResurrectionBlocked) {
      addReason(reasons, persistence.reason);
    }

    const retirementEvents = engine.listProcedureRetirementEvents(
      candidate.procedureId,
      candidate.version,
      candidate.scopeId,
    );
    const integrityEventObserved = retirementEvents.some(
      (event) => event.kind === "contested" || event.kind === "source_drift",
    );

    const units = outcomes.map((outcome) => {
      const observed =
        typeof outcome.observedEffect === "string"
          ? outcome.observedEffect
          : outcome.outcome;
      const clusterId =
        typeof outcome.independentRootId === "string" &&
        outcome.independentRootId.trim().length > 0
          ? outcome.independentRootId.trim()
          : outcome.eventKey;
      return {
        clusterId,
        domain: approval?.taskKind ?? candidate.taskKind ?? "",
        role: approval?.requiredRole ?? candidate.requiredRole ?? "",
        pairedLift: observed === "success" ? 1 : observed === "failure" ? -1 : 0,
        adverseAction: observed === "harm",
        excessiveCost: false,
        overCorrection: false,
      };
    });
    const benefitReport =
      units.length > 0
        ? estimateClusteredBenefitAndHarm(units, { seed: 42, resamples: 2000 })
        : undefined;
    const benefitLowerCi95 = benefitReport?.benefitCi95[0] ?? 0;
    const harmGateFailed = anyHarmOutcome || benefitReport?.harmGateFailed === true;

    const approvalScopeId =
      approval?.approvalScopeId ?? candidate.approvalScopeId;
    const humanPolicyApproved =
      approval !== undefined &&
      approval.humanPolicyApproved === true &&
      approval.scopeId === candidate.scopeId &&
      approval.approvalScopeId === candidate.scopeId;
    const currentlyApplicable =
      eligibility.eligible &&
      persistence.activeAfterRestart &&
      !persistence.staleResurrectionBlocked &&
      approval !== undefined &&
      outcomeSchemaDigests.size > 0 &&
      [...outcomeSchemaDigests].every(
        (digest) =>
          approval.toolSchemaDigest === digest &&
          digest === env.toolSchemaDigest,
      );

    const promotion = evaluateProcedurePromotionShadow({
      procedureId: candidate.procedureId,
      scopeId: candidate.scopeId,
      approvalScopeId,
      usageFrequency: outcomes.length,
      independentRootCount: roots.size,
      benefitLowerCi95,
      harmGateFailed,
      integrityEventObserved,
      currentlyApplicable,
      humanPolicyApproved,
    });
    if (!promotion.eligibleForPromotion) {
      for (const reason of promotion.reasons) {
        addReason(reasons, reason);
      }
    }

    if (
      reasons.length === 0 &&
      promotion.eligibleForPromotion &&
      eligibility.eligible
    ) {
      if (!eligible.includes(candidate.procedureId)) {
        eligible.push(candidate.procedureId);
      }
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
