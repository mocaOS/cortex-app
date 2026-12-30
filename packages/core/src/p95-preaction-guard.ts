/**
 * Pre-action revalidation bound to live engine state.
 *
 * Wraps the pure `revalidateBeforeAction` helper with a read-only dependency
 * oracle backed by the real engine: principals, scopes, continuity grants,
 * evidence and beliefs are read fresh at the moment of action, so revocations,
 * same-text standing changes, withdrawn support, expiry, policy/membership
 * changes or revision changes between recall and edit are detected without
 * writing.
 *
 * Wave 108: the content-only `id:seq:contentHash` token is complemented by a
 * shared read-only decision binding/fingerprint that binds decision revision,
 * standing, live support set, policy revision/projection, membership, effective
 * validity interval, and source liveness.
 */

import type { CortexEngine } from "./engine.ts";
import { canonicalize, sha256Hex } from "./crypto.ts";
import {
  revalidateBeforeAction,
  type ActionDependencyRef,
  type HandoffActionEnvelope,
  type LiveDependencyOracle,
  type PreActionRevalidationResult,
} from "./p74-preaction-revalidate.ts";
import { effectiveAuthorityPolicy } from "./resolution-contract.ts";
import { isEvidenceStatusAlive, type Standing } from "./types.ts";

export const PREACTION_DECISION_BINDING_SCHEMA =
  "cortex/p95-preaction-decision-binding@1" as const;

export type PreActionBindingComponent =
  | "revision"
  | "standing"
  | "support"
  | "policy"
  | "membership"
  | "validity"
  | "sources"
  | "missing";

export interface PreActionDecisionDependencyRef extends ActionDependencyRef {
  seenFingerprint?: string;
}

export interface BoundHandoffActionEnvelope
  extends Omit<HandoffActionEnvelope, "dependencies"> {
  dependencies: readonly PreActionDecisionDependencyRef[];
}

export interface PreActionDecisionBindingSnapshot {
  schema: typeof PREACTION_DECISION_BINDING_SCHEMA;
  decisionId: string;
  scopeId: string;
  kind: "belief" | "evidence";
  revision: string | null;
  standing: Standing | null;
  status: string | null;
  supportSet: readonly string[];
  policyRevision: string;
  policyHash: string;
  membership: readonly string[];
  validFrom: number | null;
  validUntil: number | null;
  validityLive: boolean;
  sourceLiveness: readonly string[];
  fingerprint: string;
}

export interface LivePreActionDecisionEvaluation {
  schema: typeof PREACTION_DECISION_BINDING_SCHEMA;
  decisionId: string;
  scopeId: string;
  status: "valid" | "stale_revision" | "support_withdrawn" | "scope_denied";
  action: "proceed" | "refresh_affected" | "withhold";
  currentRevision: string | null;
  currentFingerprint: string | null;
  changedComponents: PreActionBindingComponent[];
  withdrawnIds: string[];
  binding: PreActionDecisionBindingSnapshot | null;
  wroteToStorage: false;
}

export interface LivePreActionRevalidationResult
  extends PreActionRevalidationResult {
  bindings?: LivePreActionDecisionEvaluation[];
}

const MAX_PREACTION_SUPPORT_NODES = 64;
const MAX_PREACTION_SUPPORT_DEPTH = 8;

function minDefined(...values: (number | undefined)[]): number | null {
  let min: number | null = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (min === null || value < min) min = value;
    }
  }
  return min;
}

function preActionValidityWindow(record: {
  validAt?: number;
  invalidAt?: number;
  expiredAt?: number;
  recordedAt: number;
}): { validFrom: number; validUntil: number | null } {
  const validFrom =
    typeof record.validAt === "number" && Number.isFinite(record.validAt)
      ? record.validAt
      : record.recordedAt;
  const validUntil = minDefined(record.invalidAt, record.expiredAt);
  return { validFrom, validUntil };
}

function isWithinValidity(
  window: { validFrom: number; validUntil: number | null },
  asOf: number,
): boolean {
  return (
    window.validFrom <= asOf &&
    (window.validUntil === null || asOf < window.validUntil)
  );
}

function sourceLivenessToken(
  evidence:
    | {
        id: string;
        seq: number;
        contentHash: string;
        status: string;
        expiredAt?: number;
        validAt?: number;
        invalidAt?: number;
        recordedAt: number;
        sourceUri?: string;
        sourceClass: string;
        content?: string | null;
        cryptoShred?: boolean;
      }
    | undefined,
  asOf: number,
  id: string,
): string {
  if (evidence === undefined) {
    return `missing:evidence:${id}`;
  }
  const window = preActionValidityWindow(evidence);
  const live =
    isEvidenceStatusAlive(evidence.status as never) &&
    (evidence.content === undefined || evidence.content !== null) &&
    isWithinValidity(window, asOf);
  return `ev-src:${evidence.id}:${live ? "live" : "dead"}:${evidence.status}:${
    evidence.expiredAt ?? ""
  }:${window.validFrom}:${window.validUntil ?? ""}:${
    evidence.sourceUri ?? ""
  }:${evidence.sourceClass}:${evidence.contentHash}`;
}

function collectLiveSupport(
  engine: CortexEngine,
  scopeId: string,
  beliefId: string,
  asOf: number,
): { supportSet: string[]; sourceLiveness: string[] } {
  const supportSet = new Set<string>();
  const sourceLiveness = new Set<string>();
  const visitedBeliefs = new Set<string>();
  let nodeCount = 0;

  const visitBelief = (id: string, depth: number): void => {
    if (depth > MAX_PREACTION_SUPPORT_DEPTH) return;
    if (visitedBeliefs.has(id)) return;
    if (nodeCount >= MAX_PREACTION_SUPPORT_NODES) return;
    visitedBeliefs.add(id);
    nodeCount += 1;

    let rows: Array<{ parent_type?: unknown; parent_id?: unknown }> = [];
    try {
      rows = engine.writeGateway.all<{
        parent_type?: unknown;
        parent_id?: unknown;
      }>(
        `SELECT parent_type, parent_id, edge_strength FROM derivations
         WHERE child_id = ? AND scope_id = ?
         ORDER BY parent_type, parent_id, edge_strength`,
        [id, scopeId],
      );
    } catch {
      rows = [];
    }

    for (const row of rows) {
      if (nodeCount > MAX_PREACTION_SUPPORT_NODES * 2) break;
      const parentType = row.parent_type;
      const parentId = row.parent_id;
      if (typeof parentId !== "string" || parentId.length === 0) continue;
      if (parentType === "belief") {
        const parent =
          engine.getBelief(parentId) ??
          engine
            .listBeliefs(scopeId, true)
            .find((entry) => entry.claimKey === parentId);
        if (parent === undefined || parent.scopeId !== scopeId) {
          supportSet.add(`missing:belief:${parentId}`);
          sourceLiveness.add(`missing:belief:${parentId}`);
          continue;
        }
        const window = preActionValidityWindow(parent);
        supportSet.add(
          `bl:${parent.id}:${parent.seq}:${parent.contentHash}:${
            parent.standing
          }:${window.validFrom}:${window.validUntil ?? ""}:${
            parent.expiredAt ?? ""
          }`,
        );
        visitBelief(parent.id, depth + 1);
      } else if (parentType === "evidence") {
        const evidence = engine.getEvidence(parentId);
        if (evidence === undefined || evidence.scopeId !== scopeId) {
          supportSet.add(`missing:evidence:${parentId}`);
          sourceLiveness.add(`missing:evidence:${parentId}`);
          continue;
        }
        const window = preActionValidityWindow(evidence);
        supportSet.add(
          `ev:${evidence.id}:${evidence.seq}:${evidence.contentHash}:${
            evidence.status
          }:${window.validFrom}:${window.validUntil ?? ""}:${
            evidence.expiredAt ?? ""
          }:${evidence.sourceUri ?? ""}:${evidence.sourceClass}`,
        );
        sourceLiveness.add(sourceLivenessToken(evidence, asOf, evidence.id));
      } else {
        supportSet.add(
          `missing:${String(parentType ?? "unknown")}:${parentId}`,
        );
        sourceLiveness.add(
          `missing:${String(parentType ?? "unknown")}:${parentId}`,
        );
      }
    }
  };

  visitBelief(beliefId, 0);
  return {
    supportSet: [...supportSet].sort(),
    sourceLiveness: [...sourceLiveness].sort(),
  };
}

function sortedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .slice()
    .sort();
}

export function computePreActionDecisionBinding(
  engine: CortexEngine,
  scopeId: string,
  decisionId: string,
  options?: { asOf?: number; principalId?: string },
): PreActionDecisionBindingSnapshot | null {
  const asOf = options?.asOf ?? engine.now();
  let rawBelief: ReturnType<CortexEngine["getBelief"]> | undefined;
  try {
    rawBelief =
      engine.getBelief(decisionId) ??
      engine
        .listBeliefs(scopeId, true)
        .find((entry) => entry.claimKey === decisionId);
  } catch {
    rawBelief = undefined;
  }
  const rawEvidence =
    rawBelief === undefined
      ? (() => {
          try {
            return engine.getEvidence(decisionId);
          } catch {
            return undefined;
          }
        })()
      : undefined;

  let kind: "belief" | "evidence";
  let revision: string | null;
  let standing: Standing | null = null;
  let status: string | null = null;
  let validFrom: number | null = null;
  let validUntil: number | null = null;
  let validityLive = false;
  let supportSet: string[] = [];
  let sourceLiveness: string[] = [];
  let settingKey = "*";
  let beliefRecord: NonNullable<typeof rawBelief> | undefined;

  if (rawBelief !== undefined && rawBelief.scopeId === scopeId) {
    kind = "belief";
    beliefRecord = rawBelief;
    revision = `belief:${rawBelief.id}:${rawBelief.seq}:${rawBelief.contentHash}`;
    standing = rawBelief.standing;
    const window = preActionValidityWindow(rawBelief);
    validFrom = window.validFrom;
    validUntil = window.validUntil;
    validityLive = isWithinValidity(window, asOf);
    const support = collectLiveSupport(engine, scopeId, rawBelief.id, asOf);
    supportSet = support.supportSet;
    sourceLiveness = support.sourceLiveness;
    const metadataSetting = rawBelief.metadata?.setting;
    if (typeof metadataSetting === "string" && metadataSetting.trim().length > 0) {
      settingKey = metadataSetting;
    }
  } else if (rawEvidence !== undefined && rawEvidence.scopeId === scopeId) {
    kind = "evidence";
    revision = `evidence:${rawEvidence.id}:${rawEvidence.seq}:${rawEvidence.contentHash}:${rawEvidence.status}`;
    status = rawEvidence.status;
    const window = preActionValidityWindow(rawEvidence);
    validFrom = window.validFrom;
    validUntil = window.validUntil;
    validityLive = isWithinValidity(window, asOf);
    sourceLiveness = [sourceLivenessToken(rawEvidence, asOf, rawEvidence.id)];
    supportSet = [
      `ev:${rawEvidence.id}:${rawEvidence.seq}:${rawEvidence.contentHash}:${rawEvidence.status}`,
    ];
  } else {
    return null;
  }

  let scope: ReturnType<CortexEngine["getScope"]>;
  try {
    scope = engine.getScope(scopeId);
  } catch {
    scope = undefined;
  }
  const policies = scope?.resolutionPolicies ?? [];
  let effective: ReturnType<typeof effectiveAuthorityPolicy>;
  try {
    effective = effectiveAuthorityPolicy(policies, asOf);
  } catch {
    effective = undefined;
  }
  const rawSettingRule = effective
    ? effective.settings.find((entry) => entry.setting === settingKey) ?? null
    : null;
  const settingRule =
    rawSettingRule === null
      ? null
      : {
          ...rawSettingRule,
          defaultSourceScopes: sortedStrings(rawSettingRule.defaultSourceScopes),
          registerSourceScopes: sortedStrings(
            rawSettingRule.registerSourceScopes,
          ),
          decisionScopes: sortedStrings(rawSettingRule.decisionScopes),
          decisionMakerPrincipalIds: sortedStrings(
            rawSettingRule.decisionMakerPrincipalIds,
          ),
          ...(rawSettingRule.generalDefaultSubjects !== undefined
            ? {
                generalDefaultSubjects: sortedStrings(
                  rawSettingRule.generalDefaultSubjects,
                ),
              }
            : {}),
        };
  const policyProjection = {
    present: scope !== undefined,
    policyCount: policies.length,
    effectivePolicyRevision:
      effective?.revision ??
      (policies.length === 0 ? "none" : "ambiguous_or_inactive"),
    effectiveFrom: effective?.effectiveFrom ?? null,
    effectiveTo: effective?.effectiveTo ?? null,
    issuedAt: effective?.issuedAt ?? null,
    settingKey,
    settingRule,
    scopePolicy: scope
      ? {
          minDistinctPrincipals: scope.minDistinctPrincipals,
          minDistinctEvidenceRoots: scope.minDistinctEvidenceRoots,
          requireHumanApproval: scope.requireHumanApproval,
          allowedModels: sortedStrings(scope.allowedModels),
          allowedEndpoints: sortedStrings(scope.allowedEndpoints),
          ontology: scope.ontology ?? null,
          learningProfile: scope.learningProfile ?? null,
        }
      : null,
  };
  const policyRevision = String(policyProjection.effectivePolicyRevision);
  const policyHash = sha256Hex(canonicalize(policyProjection));

  const membership: string[] = [];
  const makers = sortedStrings(settingRule?.decisionMakerPrincipalIds);
  const scopes = sortedStrings(settingRule?.decisionScopes);
  membership.push(
    `setting:${settingKey}:makers:${makers.join(",")}:scopes:${scopes.join(
      ",",
    )}`,
  );
  if (options?.principalId !== undefined) {
    let grant:
      | { granted_at?: number | null; revoked_at?: number | null }
      | null
      | undefined;
    try {
      grant = engine.writeGateway.get<{
        granted_at?: number | null;
        revoked_at?: number | null;
      }>(
        "SELECT granted_at, revoked_at FROM continuity_grants WHERE scope_id = ? AND principal = ?",
        [scopeId, options.principalId],
      );
    } catch {
      grant = undefined;
    }
    membership.push(
      `continuity:${options.principalId}:${
        grant
          ? `${grant.granted_at ?? ""}:${
              grant.revoked_at === null || grant.revoked_at === undefined
                ? "open"
                : grant.revoked_at
            }`
          : "owner_or_absent"
      }`,
    );
  }
  membership.sort();

  const standingHash = sha256Hex(
    canonicalize({
      standing,
      status,
      supersededBy: beliefRecord?.supersededBy ?? null,
      supersedesBeliefId: beliefRecord?.supersedesBeliefId ?? null,
    }),
  );
  const supportHash = sha256Hex(canonicalize([...supportSet].sort()));
  const membershipHash = sha256Hex(canonicalize([...membership].sort()));
  const sourcesHash = sha256Hex(canonicalize([...sourceLiveness].sort()));
  const fingerprint =
    `v1;id=${sha256Hex(decisionId)};scope=${sha256Hex(scopeId)};kind=${kind};` +
    `rev=${sha256Hex(revision ?? "")};standing=${standingHash};support=${supportHash};` +
    `policy=${policyHash};membership=${membershipHash};` +
    `validity=${validFrom ?? "null"}:${validUntil ?? "-"}:${
      validityLive ? "live" : "dead"
    };sources=${sourcesHash}`;

  return {
    schema: PREACTION_DECISION_BINDING_SCHEMA,
    decisionId,
    scopeId,
    kind,
    revision,
    standing,
    status,
    supportSet,
    policyRevision,
    policyHash,
    membership,
    validFrom,
    validUntil,
    validityLive,
    sourceLiveness,
    fingerprint,
  };
}

export function livePreActionFingerprint(
  engine: CortexEngine,
  scopeId: string,
  decisionId: string,
  options?: { asOf?: number; principalId?: string },
): string | null {
  return (
    computePreActionDecisionBinding(engine, scopeId, decisionId, options)
      ?.fingerprint ?? null
  );
}

function parseFingerprintComponents(
  fingerprint: string,
): Record<string, string> | null {
  if (!fingerprint.startsWith("v1;")) return null;
  const out: Record<string, string> = {};
  for (const segment of fingerprint.split(";").slice(1)) {
    const index = segment.indexOf("=");
    if (index <= 0) continue;
    out[segment.slice(0, index)] = segment.slice(index + 1);
  }
  return out;
}

export function preActionBindingChangedComponents(
  seenFingerprint: string,
  current: PreActionDecisionBindingSnapshot | null,
): PreActionBindingComponent[] {
  if (current === null) return ["missing"];
  const seen = parseFingerprintComponents(seenFingerprint);
  if (seen === null) return ["revision"];
  const now = parseFingerprintComponents(current.fingerprint) ?? {};
  const changed: PreActionBindingComponent[] = [];
  const comparisonKeys: Array<[PreActionBindingComponent, string[]]> = [
    ["revision", ["id", "scope", "kind", "rev"]],
    ["standing", ["standing"]],
    ["support", ["support"]],
    ["policy", ["policy"]],
    ["membership", ["membership"]],
    ["validity", ["validity"]],
    ["sources", ["sources"]],
  ];
  for (const [component, keys] of comparisonKeys) {
    if (keys.some((key) => seen[key] !== now[key])) changed.push(component);
  }
  if (changed.length === 0 && seenFingerprint !== current.fingerprint) {
    changed.push("revision");
  }
  return changed;
}

export function createLivePreActionOracle(
  engine: CortexEngine,
  options?: {
    asOf?: number;
    principalId?: string;
    fingerprintDecisionIds?: ReadonlySet<string>;
  },
): LiveDependencyOracle {
  const asOf = (): number => options?.asOf ?? engine.now();
  const fingerprintIds = options?.fingerprintDecisionIds;

  const currentRevisionForDecision = (
    scopeId: string,
    decisionId: string,
    forceFingerprint = false,
  ): string | null => {
    const binding = computePreActionDecisionBinding(engine, scopeId, decisionId, {
      asOf: asOf(),
      ...(options?.principalId !== undefined
        ? { principalId: options.principalId }
        : {}),
    });
    if (binding === null) return null;
    if (forceFingerprint || fingerprintIds?.has(decisionId)) {
      return binding.fingerprint;
    }
    if (binding.kind === "belief") {
      if (
        binding.standing === "accepted" ||
        binding.standing === "corroborated" ||
        binding.standing === "proposed"
      ) {
        if (!binding.validityLive) return null;
        return binding.revision;
      }
      // Contested/retracted/superseded beliefs are never valid legacy handoffs.
      return null;
    }
    if (!binding.validityLive) return null;
    const evidence = engine.getEvidence(decisionId);
    if (
      evidence === undefined ||
      evidence.scopeId !== scopeId ||
      !isEvidenceStatusAlive(evidence.status) ||
      evidence.content === null
    ) {
      return null;
    }
    return binding.revision;
  };

  const isEvidenceActive = (scopeId: string, evidenceId: string): boolean => {
    const evidence = engine.getEvidence(evidenceId);
    if (
      evidence === undefined ||
      evidence.scopeId !== scopeId ||
      !isEvidenceStatusAlive(evidence.status) ||
      evidence.content === null
    ) {
      return false;
    }
    const window = preActionValidityWindow(evidence);
    return isWithinValidity(window, asOf());
  };

  const isBeliefActive = (scopeId: string, beliefId: string): boolean => {
    const belief = engine.getBelief(beliefId);
    if (
      belief === undefined ||
      belief.scopeId !== scopeId ||
      belief.standing === "retracted" ||
      belief.standing === "superseded"
    ) {
      return false;
    }
    const window = preActionValidityWindow(belief);
    return isWithinValidity(window, asOf());
  };

  return {
    isScopeAllowed(principalId, scopeId) {
      const normalizedPrincipalId =
        typeof principalId === "string" ? principalId.trim() : "";
      if (normalizedPrincipalId.length === 0) return false;
      const principal = engine.getPrincipal(normalizedPrincipalId);
      if (principal === undefined) return false;
      const scope = engine.getScope(scopeId);
      if (scope === undefined) return false;

      let grant: { revoked_at: number | null } | null | undefined;
      try {
        grant = engine.writeGateway.get<{ revoked_at: number | null }>(
          "SELECT revoked_at FROM continuity_grants WHERE scope_id = ? AND principal = ?",
          [scopeId, normalizedPrincipalId],
        );
      } catch {
        grant = undefined;
      }
      if (grant !== undefined && grant !== null) {
        return grant.revoked_at === null;
      }
      if (scope.createdBy === normalizedPrincipalId) return true;
      if (
        principal.ownerPrincipalId !== undefined &&
        principal.ownerPrincipalId === scope.createdBy
      ) {
        return true;
      }
      return scope.createdBy === "system";
    },

    currentRevisionForDecision(scopeId, decisionId) {
      return currentRevisionForDecision(scopeId, decisionId);
    },

    isEvidenceActive,
    isBeliefActive,
  };
}

const createLiveEngineOracle = createLivePreActionOracle;

export function evaluateLivePreActionDecision(
  engine: CortexEngine,
  input: {
    scopeId: string;
    decisionId: string;
    seenFingerprint?: string;
    evidenceIds?: readonly string[];
    beliefIds?: readonly string[];
    principalId?: string;
    asOf?: number;
  },
): LivePreActionDecisionEvaluation {
  const base = {
    schema: PREACTION_DECISION_BINDING_SCHEMA,
    decisionId: input.decisionId,
    scopeId: input.scopeId,
    wroteToStorage: false as const,
  };
  const asOf = input.asOf ?? engine.now();

  const oracle = createLivePreActionOracle(engine, {
    asOf,
    ...(input.principalId !== undefined ? { principalId: input.principalId } : {}),
  });
  if (
    input.principalId !== undefined &&
    !oracle.isScopeAllowed(input.principalId, input.scopeId)
  ) {
    return {
      ...base,
      status: "scope_denied",
      action: "withhold",
      currentRevision: null,
      currentFingerprint: null,
      changedComponents: [],
      withdrawnIds: [],
      binding: null,
    };
  }

  const binding = computePreActionDecisionBinding(
    engine,
    input.scopeId,
    input.decisionId,
    {
      asOf,
      ...(input.principalId !== undefined
        ? { principalId: input.principalId }
        : {}),
    },
  );
  if (binding === null) {
    return {
      ...base,
      status: "stale_revision",
      action: "refresh_affected",
      currentRevision: null,
      currentFingerprint: null,
      changedComponents: ["missing"],
      withdrawnIds: [],
      binding: null,
    };
  }

  const withdrawn = new Set<string>();
  for (const evidenceId of input.evidenceIds ?? []) {
    if (!oracle.isEvidenceActive(input.scopeId, evidenceId)) {
      withdrawn.add(evidenceId);
    }
  }
  for (const beliefId of input.beliefIds ?? []) {
    if (!oracle.isBeliefActive(input.scopeId, beliefId)) {
      withdrawn.add(beliefId);
    }
  }
  const withdrawnIds = [...withdrawn].sort();
  const components: PreActionBindingComponent[] =
    input.seenFingerprint === undefined
      ? ["revision"]
      : preActionBindingChangedComponents(input.seenFingerprint, binding);
  if (!binding.validityLive && !components.includes("validity")) {
    components.push("validity");
  }
  if (
    (binding.standing === "retracted" ||
      binding.standing === "superseded" ||
      binding.standing === "contested") &&
    !components.includes("standing")
  ) {
    components.push("standing");
  }
  if (
    binding.sourceLiveness.some(
      (token) => token.endsWith(":dead") || token.startsWith("missing:"),
    ) &&
    !components.includes("sources")
  ) {
    components.push("sources");
  }

  if (withdrawnIds.length > 0) {
    if (!components.includes("support")) components.push("support");
    return {
      ...base,
      status: "support_withdrawn",
      action: "refresh_affected",
      currentRevision: binding.revision,
      currentFingerprint: binding.fingerprint,
      changedComponents: components,
      withdrawnIds,
      binding,
    };
  }

  const standingBlocked =
    binding.kind === "belief" &&
    (binding.standing === "retracted" ||
      binding.standing === "superseded" ||
      binding.standing === "contested");
  const matches =
    input.seenFingerprint !== undefined &&
    input.seenFingerprint === binding.fingerprint &&
    binding.validityLive &&
    !standingBlocked;
  if (matches) {
    return {
      ...base,
      status: "valid",
      action: "proceed",
      currentRevision: binding.revision,
      currentFingerprint: binding.fingerprint,
      changedComponents: [],
      withdrawnIds: [],
      binding,
    };
  }
  return {
    ...base,
    status: "stale_revision",
    action: "refresh_affected",
    currentRevision: binding.revision,
    currentFingerprint: binding.fingerprint,
    changedComponents: components,
    withdrawnIds: [],
    binding,
  };
}

// Compatibility memory for legacy envelopes (without `seenFingerprint` or a
// v1 fingerprint seenRevision): remembers the full binding first observed for
// a legacy token so later same-text policy/membership/support changes are
// still detected within the same engine process. In-memory only; zero writes.
const legacyBindingCache = new WeakMap<CortexEngine, Map<string, string>>();

function rememberLegacyBinding(
  engine: CortexEngine,
  key: string,
  fingerprint: string,
): void {
  let map = legacyBindingCache.get(engine);
  if (map === undefined) {
    map = new Map<string, string>();
    legacyBindingCache.set(engine, map);
  }
  if (map.size > 1024) {
    const first = map.keys().next().value;
    if (typeof first === "string") map.delete(first);
  }
  map.set(key, fingerprint);
}

function lookupLegacyBinding(
  engine: CortexEngine,
  key: string,
): string | undefined {
  return legacyBindingCache.get(engine)?.get(key);
}

export function revalidateWithLiveBinding(
  engine: CortexEngine,
  envelope: HandoffActionEnvelope | BoundHandoffActionEnvelope,
  callerPrincipalId: string,
  options?: { asOf?: number; oracle?: LiveDependencyOracle },
): LivePreActionRevalidationResult {
  const dependencies = envelope.dependencies as readonly PreActionDecisionDependencyRef[];
  const fingerprintIds = new Set<string>();
  for (const dependency of dependencies) {
    if (
      typeof dependency.seenFingerprint === "string" ||
      (typeof dependency.seenRevision === "string" &&
        dependency.seenRevision.startsWith("v1;"))
    ) {
      fingerprintIds.add(dependency.decisionId);
    }
  }
  const normalizedEnvelope: HandoffActionEnvelope = {
    ...envelope,
    dependencies: dependencies.map((dependency) => ({
      decisionId: dependency.decisionId,
      scopeId: dependency.scopeId,
      evidenceIds: dependency.evidenceIds,
      beliefIds: dependency.beliefIds,
      seenRevision: dependency.seenFingerprint ?? dependency.seenRevision,
    })),
  };
  const asOf = options?.asOf;
  const oracle =
    options?.oracle ??
    createLivePreActionOracle(engine, {
      ...(asOf !== undefined ? { asOf } : {}),
      principalId: callerPrincipalId,
      fingerprintDecisionIds: fingerprintIds,
    });
  const result = revalidateBeforeAction(
    normalizedEnvelope,
    callerPrincipalId,
    oracle,
  );

  const bindings: LivePreActionDecisionEvaluation[] = [];
  const decisions = result.decisions.map((decision) => ({ ...decision }));
  const validSet = new Set(result.validDecisionIds);
  const staleSet = new Set(result.staleDecisionIds);

  for (const dependency of dependencies) {
    const entry = decisions.find(
      (item) => item.decisionId === dependency.decisionId,
    );
    if (entry === undefined) continue;
    const fingerprintMode =
      typeof dependency.seenFingerprint === "string" ||
      (typeof dependency.seenRevision === "string" &&
        dependency.seenRevision.startsWith("v1;"));
    const seen = dependency.seenFingerprint ?? dependency.seenRevision;
    const binding = computePreActionDecisionBinding(
      engine,
      dependency.scopeId,
      dependency.decisionId,
      {
        ...(asOf !== undefined ? { asOf } : {}),
        principalId: callerPrincipalId,
      },
    );
    let changedComponents: PreActionBindingComponent[] = [];
    if (binding === null) {
      changedComponents = ["missing"];
    } else if (fingerprintMode) {
      changedComponents = preActionBindingChangedComponents(seen, binding);
      if (!binding.validityLive && !changedComponents.includes("validity")) {
        changedComponents.push("validity");
      }
      if (
        binding.kind === "belief" &&
        (binding.standing === "retracted" ||
          binding.standing === "superseded" ||
          binding.standing === "contested") &&
        !changedComponents.includes("standing")
      ) {
        changedComponents.push("standing");
      }
    } else {
      changedComponents =
        entry.status === "valid"
          ? []
          : preActionBindingChangedComponents(seen, binding);
    }

    const evaluation: LivePreActionDecisionEvaluation = {
      schema: PREACTION_DECISION_BINDING_SCHEMA,
      decisionId: dependency.decisionId,
      scopeId: dependency.scopeId,
      status: entry.status,
      action:
        entry.status === "scope_denied"
          ? "withhold"
          : entry.status === "valid"
            ? "proceed"
            : "refresh_affected",
      currentRevision: entry.currentRevision,
      currentFingerprint: binding?.fingerprint ?? null,
      changedComponents,
      withdrawnIds: entry.withdrawnIds,
      binding,
      wroteToStorage: false,
    };
    bindings.push(evaluation);

    if (entry.status === "scope_denied") continue;

    if (fingerprintMode) {
      if (entry.status === "valid" && binding !== null) {
        const blocked =
          !binding.validityLive ||
          (binding.kind === "belief" &&
            (binding.standing === "contested" ||
              binding.standing === "retracted" ||
              binding.standing === "superseded"));
        if (blocked || binding.fingerprint !== seen) {
          entry.status = "stale_revision";
          validSet.delete(dependency.decisionId);
          staleSet.add(dependency.decisionId);
        }
      }
    } else if (entry.status === "valid" && binding !== null) {
      const cacheKey = `${dependency.scopeId}\u0000${dependency.decisionId}\u0000${seen}`;
      const remembered = lookupLegacyBinding(engine, cacheKey);
      const blocked =
        !binding.validityLive ||
        (binding.kind === "belief" &&
          (binding.standing === "contested" ||
            binding.standing === "retracted" ||
            binding.standing === "superseded"));
      if (remembered !== undefined && remembered !== binding.fingerprint) {
        const changed = preActionBindingChangedComponents(
          remembered,
          binding,
        );
        evaluation.status = "stale_revision";
        evaluation.action = "refresh_affected";
        evaluation.changedComponents = changed;
        entry.status = "stale_revision";
        validSet.delete(dependency.decisionId);
        staleSet.add(dependency.decisionId);
      } else if (blocked) {
        entry.status = "stale_revision";
        validSet.delete(dependency.decisionId);
        staleSet.add(dependency.decisionId);
      } else {
        rememberLegacyBinding(engine, cacheKey, binding.fingerprint);
      }
    }
  }

  for (const evaluation of bindings) {
    const entry = decisions.find(
      (item) => item.decisionId === evaluation.decisionId,
    );
    if (entry !== undefined) {
      evaluation.status = entry.status;
      evaluation.action =
        entry.status === "scope_denied"
          ? "withhold"
          : entry.status === "valid"
            ? "proceed"
            : "refresh_affected";
    }
  }

  const validDecisionIds = result.validDecisionIds.filter((id) =>
    validSet.has(id),
  );
  const staleDecisionIds = result.staleDecisionIds.slice();
  for (const id of staleSet) {
    if (!staleDecisionIds.includes(id)) staleDecisionIds.push(id);
  }
  const deniedDecisionIds = result.deniedDecisionIds;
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
    ...result,
    action,
    canActImmediately,
    validDecisionIds,
    staleDecisionIds,
    decisions,
    bindings,
    wroteToStorage: false,
  };
}

/**
 * Revalidate a handed-off action envelope against live engine state with zero
 * SQLite writes. Each dependency is checked independently, so unaffected
 * sibling decisions remain valid when one dependency is stale or withdrawn.
 */
export function checkActionWithLiveEngine(
  engine: CortexEngine,
  envelope: HandoffActionEnvelope | BoundHandoffActionEnvelope,
  callerPrincipalId: string,
  options?: { asOf?: number },
): LivePreActionRevalidationResult {
  return revalidateWithLiveBinding(engine, envelope, callerPrincipalId, options);
}

export { createLiveEngineOracle };
