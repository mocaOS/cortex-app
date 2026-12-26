/**
 * Pure read-only pre-action revalidation for a handed-off action envelope.
 *
 * Before an agent acts on a handoff, every decision dependency named by the
 * envelope must be revalidated against a live dependency oracle: caller and
 * envelope scope, per-dependency scope, active evidence and beliefs, and the
 * decision's current revision. Nothing is persisted (`wroteToStorage: false`).
 */

export const P74_PREACTION_REVALIDATE_SCHEMA =
  "cortex/p74-preaction-revalidate@1" as const;

export interface ActionDependencyRef {
  decisionId: string;
  scopeId: string;
  evidenceIds: readonly string[];
  beliefIds: readonly string[];
  seenRevision: string;
}

export interface HandoffActionEnvelope {
  handoffId: string;
  taskKey: string;
  scopeId: string;
  recipientPrincipalId: string;
  dependencies: readonly ActionDependencyRef[];
}

export interface LiveDependencyOracle {
  isScopeAllowed(principalId: string, scopeId: string): boolean;
  currentRevisionForDecision(scopeId: string, decisionId: string): string | null;
  isEvidenceActive(scopeId: string, evidenceId: string): boolean;
  isBeliefActive(scopeId: string, beliefId: string): boolean;
}

export interface DecisionRevalidationStatus {
  decisionId: string;
  status: "valid" | "stale_revision" | "support_withdrawn" | "scope_denied";
  currentRevision: string | null;
  withdrawnIds: string[];
}

export interface PreActionRevalidationResult {
  schema: typeof P74_PREACTION_REVALIDATE_SCHEMA;
  handoffId: string;
  canActImmediately: boolean;
  action: "proceed" | "refresh_affected" | "withhold";
  validDecisionIds: string[];
  staleDecisionIds: string[];
  deniedDecisionIds: string[];
  decisions: DecisionRevalidationStatus[];
  wroteToStorage: false;
}

const MAX_OPAQUE_ID_LENGTH = 128;
const MAX_TASK_KEY_LENGTH = 256;

function isOpaqueId(value: unknown, maxLength = MAX_OPAQUE_ID_LENGTH): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim() === value
  );
}

function isSingleScopeId(value: unknown): value is string {
  return isOpaqueId(value) && value !== "*" && !value.includes(",");
}

function isTaskKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_TASK_KEY_LENGTH &&
    !/\s/u.test(value)
  );
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

export function revalidateBeforeAction(
  envelope: HandoffActionEnvelope,
  callerPrincipalId: string,
  oracle: LiveDependencyOracle,
): PreActionRevalidationResult {
  const decisions: DecisionRevalidationStatus[] = [];
  const validDecisionIds: string[] = [];
  const staleDecisionIds: string[] = [];
  const deniedDecisionIds: string[] = [];

  const envelopeFieldsValid =
    isOpaqueId(envelope.handoffId) &&
    isTaskKey(envelope.taskKey) &&
    isSingleScopeId(envelope.scopeId) &&
    isOpaqueId(envelope.recipientPrincipalId);

  const trimmedCaller =
    typeof callerPrincipalId === "string" ? callerPrincipalId.trim() : "";
  const callerMatches =
    envelopeFieldsValid &&
    trimmedCaller.length > 0 &&
    trimmedCaller === envelope.recipientPrincipalId;

  if (!envelopeFieldsValid || !callerMatches) {
    for (const dependency of envelope.dependencies) {
      decisions.push({
        decisionId: dependency.decisionId,
        status: "scope_denied",
        currentRevision: null,
        withdrawnIds: [],
      });
      pushUnique(deniedDecisionIds, dependency.decisionId);
    }

    return {
      schema: P74_PREACTION_REVALIDATE_SCHEMA,
      handoffId: envelope.handoffId,
      canActImmediately: false,
      action: "withhold",
      validDecisionIds,
      staleDecisionIds,
      deniedDecisionIds,
      decisions,
      wroteToStorage: false,
    };
  }

  const envelopeScopeAllowed = oracle.isScopeAllowed(
    callerPrincipalId,
    envelope.scopeId,
  );
  if (!envelopeScopeAllowed) {
    for (const dependency of envelope.dependencies) {
      decisions.push({
        decisionId: dependency.decisionId,
        status: "scope_denied",
        currentRevision: null,
        withdrawnIds: [],
      });
      pushUnique(deniedDecisionIds, dependency.decisionId);
    }

    return {
      schema: P74_PREACTION_REVALIDATE_SCHEMA,
      handoffId: envelope.handoffId,
      canActImmediately: false,
      action: "withhold",
      validDecisionIds,
      staleDecisionIds,
      deniedDecisionIds,
      decisions,
      wroteToStorage: false,
    };
  }

  const scopeAllowedCache = new Map<string, boolean>([
    [envelope.scopeId, true],
  ]);
  const evidenceActiveCache = new Map<string, boolean>();
  const beliefActiveCache = new Map<string, boolean>();

  const isScopeAllowedForDependency = (scopeId: string): boolean => {
    let allowed = scopeAllowedCache.get(scopeId);
    if (allowed === undefined) {
      allowed = oracle.isScopeAllowed(callerPrincipalId, scopeId);
      scopeAllowedCache.set(scopeId, allowed);
    }
    return scopeId === envelope.scopeId && allowed;
  };

  const isEvidenceActiveForScope = (scopeId: string, evidenceId: string): boolean => {
    const key = `${scopeId}\u0000${evidenceId}`;
    let active = evidenceActiveCache.get(key);
    if (active === undefined) {
      active = oracle.isEvidenceActive(scopeId, evidenceId);
      evidenceActiveCache.set(key, active);
    }
    return active;
  };

  const isBeliefActiveForScope = (scopeId: string, beliefId: string): boolean => {
    const key = `${scopeId}\u0000${beliefId}`;
    let active = beliefActiveCache.get(key);
    if (active === undefined) {
      active = oracle.isBeliefActive(scopeId, beliefId);
      beliefActiveCache.set(key, active);
    }
    return active;
  };

  for (const dependency of envelope.dependencies) {
    if (!isScopeAllowedForDependency(dependency.scopeId)) {
      decisions.push({
        decisionId: dependency.decisionId,
        status: "scope_denied",
        currentRevision: null,
        withdrawnIds: [],
      });
      pushUnique(deniedDecisionIds, dependency.decisionId);
      continue;
    }

    const withdrawnSet = new Set<string>();
    for (const evidenceId of dependency.evidenceIds) {
      if (!isEvidenceActiveForScope(dependency.scopeId, evidenceId)) {
        withdrawnSet.add(evidenceId);
      }
    }
    for (const beliefId of dependency.beliefIds) {
      if (!isBeliefActiveForScope(dependency.scopeId, beliefId)) {
        withdrawnSet.add(beliefId);
      }
    }
    const withdrawnIds = [...withdrawnSet].sort();

    const currentRevision = oracle.currentRevisionForDecision(
      dependency.scopeId,
      dependency.decisionId,
    );

    if (withdrawnIds.length > 0) {
      decisions.push({
        decisionId: dependency.decisionId,
        status: "support_withdrawn",
        currentRevision,
        withdrawnIds,
      });
      pushUnique(staleDecisionIds, dependency.decisionId);
      continue;
    }

    if (currentRevision === null || currentRevision !== dependency.seenRevision) {
      decisions.push({
        decisionId: dependency.decisionId,
        status: "stale_revision",
        currentRevision,
        withdrawnIds,
      });
      pushUnique(staleDecisionIds, dependency.decisionId);
      continue;
    }

    decisions.push({
      decisionId: dependency.decisionId,
      status: "valid",
      currentRevision,
      withdrawnIds,
    });
    pushUnique(validDecisionIds, dependency.decisionId);
  }

  let action: PreActionRevalidationResult["action"];
  let canActImmediately: boolean;

  if (deniedDecisionIds.length > 0) {
    action = "withhold";
    canActImmediately = false;
  } else if (staleDecisionIds.length > 0) {
    action = "refresh_affected";
    canActImmediately = false;
  } else {
    action = "proceed";
    canActImmediately = true;
  }

  return {
    schema: P74_PREACTION_REVALIDATE_SCHEMA,
    handoffId: envelope.handoffId,
    canActImmediately,
    action,
    validDecisionIds,
    staleDecisionIds,
    deniedDecisionIds,
    decisions,
    wroteToStorage: false,
  };
}
