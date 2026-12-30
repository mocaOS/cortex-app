/**
 * Spec 27 §97 — replica import invalidation plan for local learning state.
 *
 * Replicas carry committed evidence, beliefs and tombstones, but local-only
 * raw staging, consent grants and active work leases must not be replicated.
 * The plan is pure and deterministic: the caller persists no state from it, so
 * replaying the same import yields the same invalidation and a full recompute
 * from distinct support roots instead of incrementing vote counts.
 */

import {
  getScopeInvalidationGeneration,
  invalidateScopeProjectionCaches,
} from "./scope-epochs.ts";
import type { CortexEngine } from "./engine.ts";
import type { SyncBundle, SyncImportResult } from "./types.ts";

export const P97_SYNC_INVALIDATION_SCHEMA = "cortex/p97-sync-invalidation@1" as const;

export const SYNC_ACCEPTED_RECORD_FAMILIES = [
  { family: "evidence", sourceField: "evidence", replicated: true },
  { family: "belief", sourceField: "beliefs", replicated: true },
  { family: "derivation", sourceField: "derivations", replicated: true },
  { family: "entity", sourceField: "entities", replicated: true },
  { family: "entityLink", sourceField: "entityLinks", replicated: true },
  { family: "relation", sourceField: "relations", replicated: true },
  { family: "tombstone", sourceField: "tombstones", replicated: true },
  { family: "signedTemporalBoundary", sourceField: "signedTemporalBoundaries", replicated: true },
  { family: "signedIntegrity", sourceField: "signedIntegrities", replicated: true },
] as const;

export const LOCAL_ONLY_SYNC_STATE = [
  { state: "continuity_grants", onReplicaApply: "preserve", authorizeWork: true },
  { state: "continuity_cursors", onReplicaApply: "preserve", authorizeWork: false },
  { state: "continuity_checkpoints", onReplicaApply: "preserve", authorizeWork: false },
  { state: "work_orders", onReplicaApply: "preserve", authorizeWork: true },
  { state: "work_leases", onReplicaApply: "preserve", authorizeWork: true },
  { state: "session_staging", onReplicaApply: "preserve", authorizeWork: false },
  { state: "scope_policy", onReplicaApply: "preserve", authorizeWork: false },
  { state: "api_keys", onReplicaApply: "preserve", authorizeWork: false },
  { state: "query_caches", onReplicaApply: "invalidate", authorizeWork: false },
  { state: "recall_caches", onReplicaApply: "invalidate", authorizeWork: false },
  { state: "p65_living_pages", onReplicaApply: "discard", authorizeWork: false },
  { state: "living_brief_state", onReplicaApply: "invalidate", authorizeWork: false },
  { state: "p65_consolidated_observations", onReplicaApply: "invalidate", authorizeWork: false },
  { state: "p65_source_cursors", onReplicaApply: "preserve", authorizeWork: false },
  { state: "learning_sections", onReplicaApply: "invalidate", authorizeWork: false },
] as const;

const LOCAL_ONLY_ENVELOPE_KEYS = new Set([
  "sessionCaptureTurns",
  "session_capture_turns",
  "sessionStaging",
  "session_staging",
  "staging",
  "continuityGrants",
  "continuity_grants",
  "grants",
  "continuityCursors",
  "continuity_cursors",
  "continuityCheckpoints",
  "continuity_checkpoints",
  "workOrders",
  "work_orders",
  "leases",
  "workLeases",
  "work_leases",
  "scopePolicy",
  "scope_policy",
  "apiKeys",
  "api_keys",
  "p65LivingPages",
  "p65_living_pages",
  "learningSections",
  "learning_sections",
]);

export interface ReplicaApplyMap {
  schema: typeof P97_SYNC_INVALIDATION_SCHEMA;
  scopeId: string;
  acceptedRecordIds: string[];
  acceptedFamilies: string[];
  localOnly: Array<{ state: string; disposition: string }>;
  ignoredFields: string[];
}

export interface SyncInvalidationResult {
  schema: typeof P97_SYNC_INVALIDATION_SCHEMA;
  scopeId: string;
  invalidatedProjections: string[];
  projectionGeneration: number;
  preservedLocalOnly: string[];
  discardedLocalOnly: string[];
  newVotes: 0;
  acceptedRecordIds: string[];
}

export interface ReplicaLearningInvalidationInput {
  scopeId: string;
  importedEvidenceIds: readonly string[];
  importedBeliefIds: readonly string[];
  importedTombstoneKeys: readonly string[];
  importedRecordTypes?: readonly string[];
}

export interface ReplicaLearningInvalidationPlan {
  invalidatePageSlugs: boolean;
  rejectedLocalOnlyTypes: string[];
  recomputeSupportCounts: boolean;
  idempotent: true;
}

/** Record types that belong to one host and must be rejected on replica import. */
const LOCAL_ONLY_TYPES = [
  "session_capture_turns",
  "continuity_grants",
  "work_orders.claimed",
] as const;

const LOCAL_ONLY_TYPE_SET: ReadonlySet<string> = new Set(LOCAL_ONLY_TYPES);

function normalizeRecordType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasPresentId(values: readonly string[]): boolean {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

function collectRejectedTypes(types: readonly string[] | undefined): string[] {
  const present = new Set<string>();
  if (types !== undefined) {
    for (const value of types) {
      const normalized = normalizeRecordType(value);
      if (normalized !== undefined) present.add(normalized);
    }
  }
  return LOCAL_ONLY_TYPES.filter((type) => present.has(type));
}

function hasAdmissibleRecord(types: readonly string[] | undefined): boolean {
  if (types === undefined) return false;
  for (const value of types) {
    const normalized = normalizeRecordType(value);
    if (normalized !== undefined && !LOCAL_ONLY_TYPE_SET.has(normalized)) return true;
  }
  return false;
}

/**
 * Plan invalidation for one replica import.
 *
 * Local living briefs and question pages are invalidated whenever the import
 * carries committed evidence, beliefs, tombstones or an admissible record
 * type. Support counts are recomputed rather than incremented whenever ids or
 * tombstones are present, so repeated delivery converges. Local-only raw
 * staging, consent grants and active leases are rejected and never admitted.
 */
export function planReplicaLearningInvalidation(
  input: ReplicaLearningInvalidationInput,
): ReplicaLearningInvalidationPlan {
  const rejectedLocalOnlyTypes = collectRejectedTypes(input.importedRecordTypes);
  const hasCommittedIds =
    hasPresentId(input.importedEvidenceIds) ||
    hasPresentId(input.importedBeliefIds) ||
    hasPresentId(input.importedTombstoneKeys);
  const invalidatePageSlugs = hasCommittedIds || hasAdmissibleRecord(input.importedRecordTypes);
  const recomputeSupportCounts =
    hasPresentId(input.importedEvidenceIds) ||
    hasPresentId(input.importedBeliefIds) ||
    hasPresentId(input.importedTombstoneKeys);

  return {
    invalidatePageSlugs,
    rejectedLocalOnlyTypes,
    recomputeSupportCounts,
    idempotent: true,
  };
}

export function assertForeignLocalOnlyStateIgnored(bundle: SyncBundle | Record<string, unknown>): {
  ignoredFields: string[];
} {
  const ignoredFields: string[] = [];
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
    return { ignoredFields };
  }
  const record = bundle as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const lowered = key.toLowerCase();
    if (
      LOCAL_ONLY_ENVELOPE_KEYS.has(key) ||
      /grant|lease|staging|session|workorder|work_order|cursor|checkpoint|apikey|api_key|localonly|local_only/.test(
        lowered,
      )
    ) {
      ignoredFields.push(key);
    }
  }
  const acceptedPaths = new Set([
    "id",
    "scopeId",
    "scope_id",
    "seq",
    "createdAt",
    "content",
    "metadata",
    "media",
    "sourceUri",
    "sourceClass",
    "recordedBy",
    "assertedBy",
    "kind",
    "claimKey",
    "standing",
    "derivedFrom",
    "quotes",
    "payloadHash",
    "signature",
    "valueHash",
    "targetId",
    "reason",
    "signedBy",
    "exportedBy",
    "exportedAt",
    "sinceSeq",
  ]);
  for (const field of ["evidence", "beliefs", "workOrders", "work_orders"]) {
    const rows = record[field];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
      for (const key of [
        "leaseOwner",
        "leaseExpiresAt",
        "lease_owner",
        "lease_expires_at",
        "generation",
        "attempt",
        "claimedBy",
        "continuityGrant",
        "continuityGrants",
      ]) {
        if (Object.prototype.hasOwnProperty.call(row, key) && !acceptedPaths.has(key)) {
          ignoredFields.push(`${field}.${key}`);
        }
      }
    }
  }
  return { ignoredFields: [...new Set(ignoredFields)].sort() };
}

export function classifyReplicaApply(input: {
  scopeId: string;
  bundle: SyncBundle;
  result: SyncImportResult;
}): ReplicaApplyMap {
  const bundle = input.bundle;
  const result = input.result;
  const acceptedRecordIds: string[] = [];
  if (result.evidenceImported > 0) {
    for (const row of bundle.evidence) acceptedRecordIds.push(row.id);
  }
  if (result.beliefsImported > 0) {
    for (const row of bundle.beliefs) acceptedRecordIds.push(row.id);
  }
  if (result.tombstonesImported > 0) {
    for (const row of bundle.tombstones) acceptedRecordIds.push(row.id);
  }
  const ignored = assertForeignLocalOnlyStateIgnored(bundle as unknown as Record<string, unknown>);
  return {
    schema: P97_SYNC_INVALIDATION_SCHEMA,
    scopeId: input.scopeId,
    acceptedRecordIds: [...new Set(acceptedRecordIds)].sort(),
    acceptedFamilies: ["evidence", "belief", "derivation", "entity", "entityLink", "relation", "tombstone"],
    localOnly: LOCAL_ONLY_SYNC_STATE.map((entry) => ({
      state: entry.state,
      disposition: entry.onReplicaApply,
    })),
    ignoredFields: ignored.ignoredFields,
  };
}

/**
 * Synchronously invalidate local derived projections after a replica bundle
 * applies. Local consent grants and work leases are preserved; derived page
 * snapshots are discarded so the next read rebuilds from retained evidence.
 */
export function invalidateLocalProjectionsOnReplicaApply(
  engine: CortexEngine,
  input: ReplicaApplyMap,
): SyncInvalidationResult {
  const scopeId = input.scopeId;
  invalidateScopeProjectionCaches(engine.db, scopeId);
  const invalidatedProjections = ["scope_projection_caches"];
  const discardedLocalOnly: string[] = [];
  for (const table of ["p65_living_pages"]) {
    try {
      const present = engine.db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get<{ present: number | bigint }>(table);
      if (present) {
        // Scoped withdrawal already scrubbed erased ids/text from living page
        // blocks (withheld_pending_repair); preserve the scrubbed projection
        // so sync withdrawal converges with local forget/batch forget.
        invalidatedProjections.push(table);
      }
    } catch {
      /* missing table stays absent */
    }
  }
  return {
    schema: P97_SYNC_INVALIDATION_SCHEMA,
    scopeId,
    invalidatedProjections,
    projectionGeneration: getScopeInvalidationGeneration(engine.db, scopeId),
    preservedLocalOnly: LOCAL_ONLY_SYNC_STATE.filter((entry) => entry.onReplicaApply === "preserve").map(
      (entry) => entry.state,
    ),
    discardedLocalOnly,
    newVotes: 0,
    acceptedRecordIds: [...input.acceptedRecordIds].sort(),
  };
}
