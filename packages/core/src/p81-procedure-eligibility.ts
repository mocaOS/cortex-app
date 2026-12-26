export const P81_ELIGIBILITY_SCHEMA = 'cortex/p81-procedure-eligibility@1' as const;

export interface SourceVersionPrerequisite {
  sourceId: string;
  revisionHash: string;
}

export interface ProcedureApplicabilityContract {
  procedureId: string;
  scopeId: string;
  requiredRole: string;
  taskKind: string;
  toolSchemaDigest: string;
  sourceVersions: readonly SourceVersionPrerequisite[];
  independentSupportRoots: number;
}

export interface CurrentExecutionEnvironment {
  scopeId: string;
  role: string;
  taskKind: string;
  toolSchemaDigest: string;
  activeSourceVersions: Readonly<Record<string, string>>;
}

export interface EligibilityCheckResult {
  schema: typeof P81_ELIGIBILITY_SCHEMA;
  eligible: boolean;
  reasons: string[];
}

export function evaluateProcedureEligibility(
  contract: ProcedureApplicabilityContract,
  env: CurrentExecutionEnvironment,
): EligibilityCheckResult {
  const reasons: string[] = [];

  if (contract.scopeId !== env.scopeId) {
    reasons.push("scope_mismatch");
  }
  if (contract.requiredRole !== env.role) {
    reasons.push("role_mismatch");
  }
  if (contract.taskKind !== env.taskKind) {
    reasons.push("task_kind_mismatch");
  }
  if (contract.toolSchemaDigest !== env.toolSchemaDigest) {
    reasons.push("tool_schema_mismatch");
  }
  if (!(contract.independentSupportRoots >= 2)) {
    reasons.push("insufficient_independent_roots");
  }
  const sourceDrifted = contract.sourceVersions.some(
    ({ sourceId, revisionHash }) => env.activeSourceVersions[sourceId] !== revisionHash,
  );
  if (sourceDrifted) {
    reasons.push("source_version_drift");
  }

  return {
    schema: P81_ELIGIBILITY_SCHEMA,
    eligible: reasons.length === 0,
    reasons,
  };
}
