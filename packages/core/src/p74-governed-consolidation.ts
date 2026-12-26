/**
 * Wave 74 (p74) — governed observation consolidation standing.
 *
 * Evaluates a consolidated observation candidate against scope-aware
 * corroboration policy. Support is only counted when the underlying evidence
 * is active, belongs to the candidate's scope and carries a non-empty quote.
 * Reinforcement is counted across distinct owner principals and distinct
 * evidence roots (OB-07); extra agents or repetitions under the same owner
 * collapse into `sybilCollapsedCount` rather than inflating standing.
 *
 * The module is pure: no clock, randomness, environment or storage access.
 */

export const P74_GOVERNED_CONSOLIDATION_SCHEMA =
  "cortex/p74-governed-consolidation@1" as const;

export interface ObservationSupportInput {
  evidenceId: string;
  sourceRoot: string;
  ownerPrincipalId: string;
  agentPrincipalId: string;
  quote: string;
  active: boolean;
  scopeId: string;
}

export interface GovernedObservationCandidate {
  scopeId: string;
  scopeKind: "private" | "team" | "org";
  claimKey: string;
  content: string;
  supports: readonly ObservationSupportInput[];
  humanApproved?: boolean;
}

export interface GovernedStandingDecision {
  schema: typeof P74_GOVERNED_CONSOLIDATION_SCHEMA;
  claimKey: string;
  standing: "proposed" | "corroborated" | "accepted" | "rejected";
  distinctOwners: number;
  distinctEvidenceRoots: number;
  sybilCollapsedCount: number;
  policySatisfied: boolean;
  reason: string;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidSupport(
  candidateScopeId: string,
  support: unknown,
): support is ObservationSupportInput {
  if (!isRecord(support)) return false;
  if (support.active !== true) return false;
  if (
    typeof support.scopeId !== "string" ||
    support.scopeId.trim() !== candidateScopeId
  ) {
    return false;
  }
  if (
    !nonEmptyString(support.evidenceId) ||
    !nonEmptyString(support.quote) ||
    typeof support.sourceRoot !== "string" ||
    typeof support.ownerPrincipalId !== "string" ||
    typeof support.agentPrincipalId !== "string"
  ) {
    return false;
  }
  return true;
}

function thresholdOrDefault(value: unknown, fallback: number): number {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  ) {
    return value;
  }
  return fallback;
}

export function evaluateGovernedObservation(
  candidate: GovernedObservationCandidate,
  policy?: {
    minDistinctPrincipals?: number;
    minDistinctEvidenceRoots?: number;
    requireHumanApproval?: boolean;
  },
): GovernedStandingDecision {
  const rawCandidate: unknown = candidate;
  const claimKey =
    isRecord(rawCandidate) && typeof rawCandidate.claimKey === "string"
      ? rawCandidate.claimKey
      : "";
  const invalid = (reason: string): GovernedStandingDecision => ({
    schema: P74_GOVERNED_CONSOLIDATION_SCHEMA,
    claimKey,
    standing: "rejected",
    distinctOwners: 0,
    distinctEvidenceRoots: 0,
    sybilCollapsedCount: 0,
    policySatisfied: false,
    reason,
  });

  if (!isRecord(rawCandidate)) return invalid("invalid_candidate");
  const { scopeId, scopeKind, content, supports } = rawCandidate;
  if (
    !nonEmptyString(scopeId) ||
    !nonEmptyString(claimKey) ||
    !nonEmptyString(content) ||
    (scopeKind !== "private" && scopeKind !== "team" && scopeKind !== "org") ||
    !Array.isArray(supports)
  ) {
    return invalid("invalid_candidate");
  }

  const candidateScopeId = scopeId.trim();
  const validSupports = supports.filter((support) =>
    isValidSupport(candidateScopeId, support),
  );

  if (validSupports.length === 0) {
    return invalid("no_active_in_scope_support");
  }

  const owners = new Set<string>();
  const roots = new Set<string>();
  const ownerRootPairs = new Set<string>();
  for (const support of validSupports) {
    const owner = support.ownerPrincipalId.trim();
    const root = support.sourceRoot.trim();
    owners.add(owner);
    roots.add(root);
    ownerRootPairs.add(`${owner}\u0000${root}`);
  }

  const distinctOwners = owners.size;
  const distinctEvidenceRoots = roots.size;
  const sybilCollapsedCount = validSupports.length - ownerRootPairs.size;
  const humanApproved = rawCandidate.humanApproved === true;

  const base = {
    schema: P74_GOVERNED_CONSOLIDATION_SCHEMA,
    claimKey,
    distinctOwners,
    distinctEvidenceRoots,
    sybilCollapsedCount,
  } as const;

  const defaults =
    scopeKind === "private"
      ? { minOwners: 1, minRoots: 1, requireHumanApproval: false }
      : { minOwners: 2, minRoots: 2, requireHumanApproval: scopeKind === "org" };
  const minOwners = thresholdOrDefault(
    policy?.minDistinctPrincipals,
    defaults.minOwners,
  );
  const minRoots = thresholdOrDefault(
    policy?.minDistinctEvidenceRoots,
    defaults.minRoots,
  );
  const requireHuman =
    scopeKind === "org"
      ? true
      : policy?.requireHumanApproval === true;
  const meetsThreshold =
    distinctOwners >= minOwners && distinctEvidenceRoots >= minRoots;

  if (!meetsThreshold) {
    return {
      ...base,
      standing: "proposed",
      policySatisfied: false,
      reason:
        scopeKind === "private"
          ? "support_threshold_not_met"
          : "corroboration_threshold_not_met",
    };
  }

  if (requireHuman && !humanApproved) {
    return {
      ...base,
      standing: "corroborated",
      policySatisfied: false,
      reason: "human_approval_required",
    };
  }

  return {
    ...base,
    standing: "accepted",
    policySatisfied: true,
    reason: "policy_satisfied",
  };
}
