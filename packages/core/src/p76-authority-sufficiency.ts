/**
 * Pure evaluation of authority sufficiency for a scoped claim.
 *
 * Only in-scope, non-revoked evidence with an authoritative standing and a
 * valid grant satisfies authority. Topical notes and unverified proposals are
 * reported as topical-only and never substitute for authoritative support.
 */

export const P76_AUTHORITY_SUFFICIENCY_SCHEMA =
  "cortex/p76-authority-sufficiency@1" as const;

export type AuthorityStanding =
  | "approved_policy"
  | "human_decision"
  | "scoped_register"
  | "topical_note"
  | "unverified_proposal"
  | "revoked";

export interface AuthorityEvidenceItem {
  id: string;
  scopeId: string;
  standing: AuthorityStanding;
  claimKey: string;
  claimValue: string;
  grantValid: boolean;
}

export interface AuthoritySufficiencyResult {
  schema: typeof P76_AUTHORITY_SUFFICIENCY_SCHEMA;
  status: "explicit_authority" | "conflicting_authority" | "missing_authority";
  authoritativeIds: string[];
  conflictingValues: string[];
  topicalOnlyIds: string[];
  reason: string;
}

const AUTHORITATIVE_STANDINGS: ReadonlySet<AuthorityStanding> = new Set([
  "approved_policy",
  "human_decision",
  "scoped_register",
]);

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

export function evaluateAuthoritySufficiency(input: {
  requiresAuthority: boolean;
  scopeId: string;
  items: readonly AuthorityEvidenceItem[];
}): AuthoritySufficiencyResult {
  const safeInput =
    input !== null && typeof input === "object"
      ? (input as {
          requiresAuthority?: unknown;
          scopeId?: unknown;
          items?: unknown;
        })
      : {};
  const rawScopeId =
    typeof safeInput.scopeId === "string" ? safeInput.scopeId : "";
  const hasScope = rawScopeId.trim().length > 0;
  const rawItems = Array.isArray(safeInput.items) ? safeInput.items : [];
  const requiresAuthority = safeInput.requiresAuthority !== false;

  const authoritativeIds: string[] = [];
  const topicalOnlyIds: string[] = [];
  const valuesByClaimKey = new Map<string, Map<string, string>>();

  for (const rawItem of rawItems) {
    if (rawItem === null || typeof rawItem !== "object") continue;
    const item = rawItem as AuthorityEvidenceItem;
    if (!hasScope) continue;
    const itemScopeId = typeof item.scopeId === "string" ? item.scopeId : "";
    if (itemScopeId !== rawScopeId) continue;
    if (item.standing === "revoked") continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (id.trim().length === 0) continue;

    const claimKeyRaw = typeof item.claimKey === "string" ? item.claimKey : "";
    const claimValueRaw =
      typeof item.claimValue === "string" ? item.claimValue : "";
    const isAuthoritative =
      AUTHORITATIVE_STANDINGS.has(item.standing) &&
      item.grantValid === true &&
      claimKeyRaw.trim().length > 0 &&
      claimValueRaw.trim().length > 0;

    if (!isAuthoritative) {
      if (item.standing === "topical_note") {
        pushUnique(topicalOnlyIds, id);
      }
      continue;
    }

    pushUnique(authoritativeIds, id);
    let values = valuesByClaimKey.get(claimKeyRaw);
    if (values === undefined) {
      values = new Map<string, string>();
      valuesByClaimKey.set(claimKeyRaw, values);
    }
    if (!values.has(claimValueRaw)) {
      values.set(claimValueRaw, claimValueRaw);
    }
  }

  const conflictingValues: string[] = [];
  const seenConflictValues = new Set<string>();
  for (const values of valuesByClaimKey.values()) {
    if (values.size >= 2) {
      for (const displayValue of values.values()) {
        if (!seenConflictValues.has(displayValue)) {
          seenConflictValues.add(displayValue);
          conflictingValues.push(displayValue);
        }
      }
    }
  }

  if (conflictingValues.length > 0) {
    return {
      schema: P76_AUTHORITY_SUFFICIENCY_SCHEMA,
      status: "conflicting_authority",
      authoritativeIds,
      conflictingValues,
      topicalOnlyIds,
      reason: "conflicting_authoritative_values",
    };
  }

  if (!requiresAuthority) {
    return {
      schema: P76_AUTHORITY_SUFFICIENCY_SCHEMA,
      status: "explicit_authority",
      authoritativeIds,
      conflictingValues: [],
      topicalOnlyIds,
      reason: "authority_not_required",
    };
  }

  if (authoritativeIds.length > 0) {
    return {
      schema: P76_AUTHORITY_SUFFICIENCY_SCHEMA,
      status: "explicit_authority",
      authoritativeIds,
      conflictingValues: [],
      topicalOnlyIds,
      reason: "explicit_scoped_authority",
    };
  }

  return {
    schema: P76_AUTHORITY_SUFFICIENCY_SCHEMA,
    status: "missing_authority",
    authoritativeIds,
    conflictingValues: [],
    topicalOnlyIds,
    reason:
      topicalOnlyIds.length > 0 ? "topical_only_evidence" : "missing_authority",
  };
}
