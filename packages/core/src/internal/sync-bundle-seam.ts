/**
 * Strictly internal sync-bundle seam.
 *
 * Pure deterministic validation, import-order planning, merge classification
 * and signed-override indexing for sync bundles. No gateway, database, SQL,
 * clock, cache, async or I/O dependencies; callers own transactions and reads.
 */

import type {
  BeliefRecord,
  DerivationEdge,
  EntityLink,
  EntityNode,
  EvidenceRecord,
  IntegrityLevel,
  RelationEdge,
  SyncBundle,
  TombstoneRecord,
} from "../types.ts";

export type SyncBundleEnvelopeResult =
  | { ok: true }
  | { ok: false; code: "sync.invalid_bundle"; message: string };

const REQUIRED_BUNDLE_COLLECTIONS = [
  "evidence",
  "beliefs",
  "derivations",
  "entities",
  "entityLinks",
  "relations",
  "tombstones",
] as const;

const OPTIONAL_BUNDLE_COLLECTIONS = [
  "signedTemporalBoundaries",
  "signedIntegrities",
] as const;

export function validateSyncBundleEnvelope(
  bundle: unknown,
): SyncBundleEnvelopeResult {
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
    return {
      ok: false,
      code: "sync.invalid_bundle",
      message: "bundle must be an object",
    };
  }
  const record = bundle as Record<string, unknown>;
  if (typeof record.scopeId !== "string" || record.scopeId.length === 0) {
    return {
      ok: false,
      code: "sync.invalid_bundle",
      message: "bundle.scopeId is required",
    };
  }
  for (const key of REQUIRED_BUNDLE_COLLECTIONS) {
    if (!Array.isArray(record[key])) {
      return {
        ok: false,
        code: "sync.invalid_bundle",
        message: `bundle.${key} must be an array`,
      };
    }
  }
  for (const key of OPTIONAL_BUNDLE_COLLECTIONS) {
    if (record[key] !== undefined && !Array.isArray(record[key])) {
      return {
        ok: false,
        code: "sync.invalid_bundle",
        message: `bundle.${key} must be an array`,
      };
    }
  }
  return { ok: true };
}

export type SyncBundleScopeResult =
  | { ok: true }
  | { ok: false; code: "sync.scope_mismatch"; message: string };

export function validateSyncBundleScopes(
  bundle: SyncBundle,
): SyncBundleScopeResult {
  const scopeId = bundle.scopeId;
  const collections: ReadonlyArray<{
    name: string;
    rows: readonly unknown[];
  }> = [
    { name: "evidence", rows: bundle.evidence },
    { name: "beliefs", rows: bundle.beliefs },
    { name: "derivations", rows: bundle.derivations },
    { name: "entities", rows: bundle.entities },
    { name: "entityLinks", rows: bundle.entityLinks },
    { name: "relations", rows: bundle.relations },
    { name: "tombstones", rows: bundle.tombstones },
  ];
  for (const { name, rows } of collections) {
    for (const row of rows) {
      if (row === null || typeof row !== "object") {
        return {
          ok: false,
          code: "sync.scope_mismatch",
          message: `bundle.${name} contains a non-object record`,
        };
      }
      const rowScope = (row as { scopeId?: unknown }).scopeId;
      if (rowScope !== scopeId) {
        return {
          ok: false,
          code: "sync.scope_mismatch",
          message: `bundle.${name} record scope does not match bundle scope`,
        };
      }
    }
  }
  return { ok: true };
}

export function canonicalBundleSigningBody(
  bundle: SyncBundle,
): Omit<SyncBundle, "signature"> {
  const { signature: _signature, ...body } = bundle;
  return body;
}

export const CANONICAL_LOCAL_ONLY_ORDER = [
  "session_capture_turns",
  "continuity_grants",
  "work_orders.claimed",
] as const;

export function classifyRejectedLocalOnlyTypes(
  ignoredFields: readonly string[],
): string[] {
  const rejected = new Set<string>();
  for (const field of ignoredFields) {
    const lowered = field.toLowerCase();
    const canonical = lowered.includes("grant")
      ? "continuity_grants"
      : lowered.includes("lease") ||
          lowered.includes("work_order") ||
          lowered.includes("workorder")
        ? "work_orders.claimed"
        : lowered.includes("session") || lowered.includes("stag")
          ? "session_capture_turns"
          : undefined;
    if (canonical !== undefined) rejected.add(canonical);
  }
  return CANONICAL_LOCAL_ONLY_ORDER.filter((type) => rejected.has(type));
}

export function mergeRejectedLocalOnlyTypes(
  planRejected: readonly string[],
  bundleRejected: readonly string[],
): string[] {
  const rejected = new Set<string>([...planRejected, ...bundleRejected]);
  return CANONICAL_LOCAL_ONLY_ORDER.filter((type) => rejected.has(type));
}

export interface EntityImportPlan {
  insert: EntityNode[];
  importedCount: number;
}

export function planEntityImportOrder(
  entities: readonly EntityNode[],
  existingIds: ReadonlySet<string>,
): EntityImportPlan {
  const seen = new Set<string>(existingIds);
  const insert: EntityNode[] = [];
  for (const entity of entities) {
    if (seen.has(entity.id)) continue;
    seen.add(entity.id);
    insert.push(entity);
  }
  return { insert, importedCount: insert.length };
}

export function planEntityLinkImportOrder(
  entityLinks: readonly EntityLink[],
): EntityLink[] {
  return [...entityLinks];
}

export interface RelationImportPlan {
  insert: RelationEdge[];
  wouldImportCount: number;
}

export function planRelationImportOrder(
  relations: readonly RelationEdge[],
  existingIds: ReadonlySet<string>,
): RelationImportPlan {
  const seen = new Set<string>(existingIds);
  const insert: RelationEdge[] = [];
  for (const relation of relations) {
    if (seen.has(relation.id)) continue;
    seen.add(relation.id);
    insert.push(relation);
  }
  return { insert, wouldImportCount: insert.length };
}

export type EvidenceImportDecision =
  | "skip-missing-content"
  | "skip-existing"
  | "tombstone-blocked"
  | "import";

export function classifyEvidenceImportDecision(
  record: Pick<EvidenceRecord, "content">,
  context: { existing: boolean; contentTombstoned: boolean },
): EvidenceImportDecision {
  if (context.existing) return "skip-existing";
  if (record.content === null) return "skip-missing-content";
  if (context.contentTombstoned) return "tombstone-blocked";
  return "import";
}

export type BeliefImportDecision =
  | "skip-existing"
  | "tombstone-blocked"
  | "import";

export function classifyBeliefImportDecision(context: {
  existing: boolean;
  contentTombstoned: boolean;
  claimTombstoned: boolean;
}): BeliefImportDecision {
  if (context.existing) return "skip-existing";
  if (context.contentTombstoned || context.claimTombstoned) {
    return "tombstone-blocked";
  }
  return "import";
}

export interface DerivationImportPlan {
  accepted: DerivationEdge[];
  orphanChildIds: string[];
}

export function planDerivationImportOrder(
  edges: readonly DerivationEdge[],
  context: {
    beliefExists: (id: string) => boolean;
    evidenceExists: (id: string) => boolean;
  },
): DerivationImportPlan {
  const accepted: DerivationEdge[] = [];
  const orphanChildIds: string[] = [];
  for (const edge of edges) {
    if (!context.beliefExists(edge.childId)) continue;
    const parentExists =
      edge.parentType === "evidence"
        ? context.evidenceExists(edge.parentId)
        : context.beliefExists(edge.parentId);
    if (!parentExists) {
      if (!orphanChildIds.includes(edge.childId)) {
        orphanChildIds.push(edge.childId);
      }
      continue;
    }
    accepted.push(edge);
  }
  return { accepted, orphanChildIds };
}

export function planSignedBeliefOverrides(bundle: SyncBundle): {
  byBelief: Map<string, number | null>;
  integrityByBelief: Map<string, IntegrityLevel>;
} {
  const byBelief = new Map<string, number | null>(
    (bundle.signedTemporalBoundaries ?? []).map((entry) => [
      entry.beliefId,
      entry.invalidAt,
    ]),
  );
  const integrityByBelief = new Map<string, IntegrityLevel>(
    (bundle.signedIntegrities ?? []).map((entry) => [
      entry.beliefId,
      entry.integrity,
    ]),
  );
  return { byBelief, integrityByBelief };
}

export function planTombstoneWithdrawalOrder(tombstones: readonly TombstoneRecord[]): {
  ordered: TombstoneRecord[];
  maxSeq: number;
} {
  let maxSeq = 0;
  for (const tombstone of tombstones) {
    maxSeq = Math.max(maxSeq, tombstone.seq);
  }
  return { ordered: [...tombstones], maxSeq };
}

export interface ImportAuditPlanInput {
  evidence: number;
  beliefs: number;
  tombstones: number;
  skipped: number;
  importedBeliefIds: readonly string[];
  attachedDerivations: readonly { childId: string; parentId: string }[];
}

export function buildImportAuditPlan(input: ImportAuditPlanInput): {
  evidence: number;
  beliefs: number;
  tombstones: number;
  skipped: number;
  importedBeliefIds: string[];
  attachedDerivations: Array<{ childId: string; parentId: string }>;
} {
  const importedBeliefIds = [...new Set(input.importedBeliefIds)].sort();
  const attachedDerivations = [...input.attachedDerivations].sort(
    (left, right) =>
      left.childId.localeCompare(right.childId) ||
      left.parentId.localeCompare(right.parentId),
  );
  return {
    evidence: input.evidence,
    beliefs: input.beliefs,
    tombstones: input.tombstones,
    skipped: input.skipped,
    importedBeliefIds,
    attachedDerivations,
  };
}

export function computeMaxSeq(parts: readonly number[]): number {
  let maxSeq = 0;
  for (const part of parts) {
    if (Number.isFinite(part) && part > maxSeq) maxSeq = part;
  }
  return maxSeq;
}

export function planReplicaApplyInvalidationInputs(
  bundle: SyncBundle,
  result: {
    evidenceRetractedByTombstone: readonly string[];
  },
  rejectedLocalOnlyTypes: readonly string[],
  retractedBeliefIds: readonly string[],
  retractedClaimKeys: readonly string[],
): {
  importedEvidenceIds: string[];
  importedBeliefIds: string[];
  importedTombstoneKeys: string[];
  importedRecordTypes: string[];
  changedIds: string[];
  claimKeys: string[];
} {
  const importedEvidenceIds = bundle.evidence.map((row) => row.id);
  const importedBeliefIds = bundle.beliefs.map((row) => row.id);
  const importedTombstoneKeys = bundle.tombstones.map(
    (row) => row.valueHash || row.id,
  );
  const importedRecordTypes: string[] = [];
  if (bundle.evidence.length > 0) importedRecordTypes.push("evidence");
  if (bundle.beliefs.length > 0) importedRecordTypes.push("belief");
  if (bundle.tombstones.length > 0) importedRecordTypes.push("tombstone");
  for (const rejected of rejectedLocalOnlyTypes) {
    importedRecordTypes.push(rejected);
  }
  const changedIds = [
    ...new Set([
      ...importedEvidenceIds,
      ...importedBeliefIds,
      ...result.evidenceRetractedByTombstone,
      ...retractedBeliefIds,
    ]),
  ].sort();
  const claimKeys = [
    ...new Set(
      [
        ...bundle.beliefs.map((row) => row.claimKey),
        ...retractedClaimKeys,
      ].filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      ),
    ),
  ];
  return {
    importedEvidenceIds,
    importedBeliefIds,
    importedTombstoneKeys,
    importedRecordTypes,
    changedIds,
    claimKeys,
  };
}

export interface EvidenceRecordLike {
  id: string;
  content: string | null;
}

export function classifyEvidenceRecord(
  record: EvidenceRecordLike,
  existing: boolean,
  tombstoneForValue: (content: string) => boolean,
): EvidenceImportDecision {
  return classifyEvidenceImportDecision(record, {
    existing,
    contentTombstoned:
      !existing &&
      record.content !== null &&
      tombstoneForValue(record.content),
  });
}

export function classifyBeliefRecord(record: {
  content: string;
  claimKey: string;
}, existing: boolean, tombstoneForValue: (content: string) => boolean, findClaimTombstone: () => unknown): BeliefImportDecision {
  const contentTombstoned =
    !existing && tombstoneForValue(record.content);
  const claimTombstoned =
    !existing && !contentTombstoned && Boolean(findClaimTombstone());
  return classifyBeliefImportDecision({
    existing,
    contentTombstoned,
    claimTombstoned,
  });
}

export type { BeliefRecord };
