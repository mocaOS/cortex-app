/**
 * Spec 27 §92 — bounded, scope-local drain for reserved `learning.*` work
 * intents. It processes at most `limit` eligible intents selected by the
 * shared learning work-order selector, prepares deterministic work outside
 * WriteGateway transactions, and commits effects, completion and the success
 * watermark atomically behind a rechecked lease/input/policy guard.
 *
 * Only deterministic local work runs here (no model inference, no metadata-
 * based approval, no execution of text). Consolidation creates proposal state
 * only; question intents reuse the existing owner-guarded refresh path with
 * model-free local embeddings.
 */
import { canonicalize } from "./crypto.ts";
import { ensureSchemaOnce, schemaObjectsPresent } from "./sqlite.ts";
import {
  MAX_RETRY_LINK_DEPTH,
  boundedDrainLimit,
  decideDrainFailureDisposition,
  isSameClaimSnapshot,
  isTransientLearningFailure,
  normalizeFailureCode,
  retryParentEligible,
} from "./internal/work-transition-seam.ts";
import type { CortexEngine } from "./engine.ts";
import { requireLearningPurpose } from "./learning-admission.ts";
import { buildLearningCandidate } from "./learning-group.ts";
import { learningSourceUri } from "./learning-turn.ts";
import { requireCurrentLease } from "./p90-work-lease.ts";
import { listLearningWorkOrders } from "./p90-work-queue.ts";
import {
  hasObservedQuestionSection,
  inspectQuestion,
  noteObservedQuestionSections,
} from "./question-preview.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type EvidenceRecord,
  type PrincipalKeypair,
  type WorkOrder,
} from "./types.ts";

export interface LearningDrainResult {
  scopeId: string;
  limit: number;
  processed: number;
  completed: string[];
  skipped: number;
  refreshed: Array<{ slug: string; outcome: "updated" | "unchanged" | "withheld" }>;
  proposed: number;
  failed: Array<{ workOrderId: string; code: string; message: string }>;
}

const MAX_DRAIN = 100;
const REFRESH_KIND = "learning.refresh_question";
const CONSOLIDATE_KIND = "learning.consolidate";
const DEFAULT_PRIVATE_SCOPE_ID = "scope:private";
const DRAIN_LEASE_MS = 30_000;

function errorCode(error: unknown): string {
  const raw =
    error instanceof CortexError
      ? error.code
      : (error as { code?: unknown } | null)?.code;
  return normalizeFailureCode(raw);
}

function isTransientFailure(error: unknown): boolean {
  return isTransientLearningFailure({
    code: errorCode(error),
    message: error instanceof Error ? error.message : String(error),
    retryableFlag:
      error !== null && typeof error === "object" && (error as { retryable?: unknown }).retryable === true,
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new CortexError("work_order.aborted", "learning drain was aborted");
  }
}

interface ClaimSnapshot {
  operation: string;
  inputRevision: string | null;
}

function snapshotClaim(claimed: WorkOrder): ClaimSnapshot {
  return {
    operation: canonicalize(claimed.operation),
    inputRevision: claimed.inputRevision ?? null,
  };
}

/**
 * Recheck the exact claimed snapshot before publication and after awaited
 * work. A changed generation, attempt, input revision or operation, or an
 * expired lease, throws so the enclosing gateway transaction rolls back every
 * prepared effect.
 */
function assertClaimCurrent(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  claimed: WorkOrder,
  snapshot: ClaimSnapshot,
  signal?: AbortSignal,
): WorkOrder {
  throwIfAborted(signal);
  const current = engine.getWorkOrder(claimed.id);
  if (!current) {
    throw new CortexError("work_order.not_found", `work order ${claimed.id} not found`);
  }
  const claimCheck = isSameClaimSnapshot({
    claimed: {
      scopeId,
      kind: claimed.kind,
      generation: claimed.generation,
      attempt: claimed.attempt,
      inputRevision: snapshot.inputRevision,
      operationCanonical: snapshot.operation,
    },
    current: {
      scopeId: current.scopeId,
      kind: current.kind,
      generation: current.generation,
      attempt: current.attempt,
      inputRevision: current.inputRevision,
      operationCanonical: canonicalize(current.operation),
    },
  });
  if (!claimCheck.fresh && claimCheck.reason === "scope_or_kind") {
    throw new CortexError("work_order.stale_lease", "work order changed during publication", {
      workOrderId: claimed.id,
    });
  }
  requireCurrentLease(current, signer.principalId, engine.now(), claimed.generation);
  if (!claimCheck.fresh && claimCheck.reason === "claim_changed") {
    throw new CortexError("work_order.stale_lease", "work order claim changed during publication", {
      workOrderId: claimed.id,
      generation: claimed.generation ?? 0,
      attempt: claimed.attempt ?? 0,
    });
  }
  if (!claimCheck.fresh && claimCheck.reason === "input_revision") {
    throw new CortexError("work_order.stale_lease", "work order input revision changed during publication", {
      workOrderId: claimed.id,
    });
  }
  if (!claimCheck.fresh && claimCheck.reason === "operation") {
    throw new CortexError("work_order.stale_lease", "work order operation changed during publication", {
      workOrderId: claimed.id,
    });
  }
  return current;
}

function submitClaimed(
  engine: CortexEngine,
  claimed: WorkOrder,
  signer: PrincipalKeypair,
  payload: Record<string, unknown>,
): void {
  const submitted = engine.submitWorkOrder(claimed.id, signer, payload, claimed.generation);
  if (!submitted || submitted.status !== "done") {
    throw new CortexError("work_order.stale_lease", "work order submission did not complete", {
      workOrderId: claimed.id,
    });
  }
}

/** Mirror question-publish's existing owner gate so it can run before and after awaits. */
function requireQuestionOwner(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): void {
  if (
    !signer ||
    typeof signer.principalId !== "string" ||
    signer.principalId.length === 0 ||
    typeof signer.publicKeyPem !== "string"
  ) {
    throw new CortexError("question.signer_required", "a registered signer is required");
  }
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) {
    throw new CortexError("question.signer_unregistered", "signer is not a registered identity");
  }
  if (stored.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("question.signer_key_mismatch", "signer key does not match registry");
  }
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const owner = stored.ownerPrincipalId ?? stored.principalId;
  const isOwner = scope.createdBy === stored.principalId || scope.createdBy === owner;
  const isLocalHuman =
    scopeId === DEFAULT_PRIVATE_SCOPE_ID && (stored.kind === "human" || stored.kind === "curator");
  if (!isOwner && !isLocalHuman) {
    throw new CortexError(
      "question.owner_required",
      "only the scope owner or a local human may refresh a question",
      { scopeId },
    );
  }
}

function requireLiveLearningEvidence(
  engine: CortexEngine,
  scopeId: string,
  evidenceId: string,
): EvidenceRecord {
  const evidence = engine.getEvidence(evidenceId);
  if (!evidence || evidence.scopeId !== scopeId) {
    throw new CortexError(
      "learning.source_missing",
      "consolidate evidence is outside the scope",
      { evidenceId },
    );
  }
  if (!isEvidenceStatusAlive(evidence.status)) {
    throw new CortexError("learning.forgotten", "promoted evidence is no longer live", {
      evidenceId,
    });
  }
  if (evidence.content === null) {
    throw new CortexError("learning.evidence_unreadable", "learning evidence has no live plaintext", {
      evidenceId,
    });
  }
  const tombstone =
    engine.writeGateway.tombstoneForTarget(scopeId, evidence.id) ??
    engine.writeGateway.tombstoneForValue(scopeId, evidence.content);
  if (tombstone) {
    throw new CortexError("tombstone_blocked", "promoted evidence was forgotten", {
      evidenceId,
      tombstoneId: tombstone.id,
    });
  }
  return evidence;
}

/** Recheck the original promoted producer's current continuity grant and profile. */
function requireProducerAuthority(
  engine: CortexEngine,
  scopeId: string,
  producerId: string,
): void {
  const stored = engine.getPrincipal(producerId);
  if (!stored) {
    throw new CortexError("learning.principal_missing", "promoted producer is not registered", {
      producerId,
    });
  }
  const producer = {
    principalId: producerId,
    publicKeyPem: stored.publicKeyPem,
  } as PrincipalKeypair;
  requireLearningPurpose(engine, scopeId, producer, "promote", true);
}

interface LearningEventLinkRow {
  scope_id: string;
  producer: string;
  session_id: string;
  event_id: string;
  revision: string;
  role: string;
  speaker_id: string | null;
  capture_key: string;
  evidence_id: string | null;
  work_order_id: string | null;
}

function hasLearningEventsTable(engine: CortexEngine): boolean {
  return engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_events'",
    [],
  ) != null;
}

function requireConsolidationRoot(
  engine: CortexEngine,
  scopeId: string,
  claimed: WorkOrder,
  evidenceId: string,
): WorkOrder {
  const revision = claimed.operation["revision"];
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new CortexError(
      "learning.promotion_mismatch",
      "consolidate intent requires its promoted evidence revision",
      { workOrderId: claimed.id },
    );
  }
  const expectedInputRevision = String(revision);
  const visited = new Set<string>();
  let current = claimed;
  for (let hop = 0; hop <= MAX_RETRY_LINK_DEPTH; hop += 1) {
    if (visited.has(current.id)) {
      throw new CortexError("learning.promotion_mismatch", "retry linkage contains a cycle", {
        workOrderId: claimed.id,
      });
    }
    visited.add(current.id);
    if (current.scopeId !== scopeId || current.kind !== CONSOLIDATE_KIND) {
      throw new CortexError("learning.promotion_mismatch", "consolidate intent changed scope or kind", {
        workOrderId: current.id,
      });
    }
    if (current.operation["target"] !== evidenceId || current.operation["revision"] !== revision) {
      throw new CortexError("learning.promotion_mismatch", "consolidate target or revision changed", {
        workOrderId: current.id,
        evidenceId,
      });
    }
    if (current.inputRevision !== expectedInputRevision) {
      throw new CortexError("learning.promotion_mismatch", "consolidate input revision mismatch", {
        workOrderId: current.id,
        evidenceId,
      });
    }
    const retryOf = current.operation["retryOf"];
    if (retryOf === undefined || retryOf === null) return current;
    if (typeof retryOf !== "string" || retryOf.length === 0) {
      throw new CortexError("learning.promotion_mismatch", "invalid retry linkage", {
        workOrderId: current.id,
      });
    }
    const parent = engine.getWorkOrder(retryOf);
    if (
      !retryParentEligible({
        present: parent !== undefined && parent !== null,
        sameScope: parent?.scopeId === scopeId,
        kindMatches: parent?.kind === CONSOLIDATE_KIND,
        statusFailed: parent?.status === "failed",
        sameCreator: parent?.createdBy === current.createdBy,
      })
    ) {
      throw new CortexError("learning.promotion_mismatch", "linked retry parent is not a terminal intent", {
        workOrderId: current.id,
        retryOf,
      });
    }
    current = parent!;
  }
  throw new CortexError("learning.promotion_mismatch", "retry linkage is too deep", {
    workOrderId: claimed.id,
  });
}

/**
 * Require the claimed intent to bind a current admitted learning event: the
 * root intent must be the event's recorded work order at the claimed evidence
 * revision. Linked retry successors are accepted only through a valid chain
 * back to that same root. Consent is not inferred from operation/metadata JSON.
 */
function requirePromotionLinkage(
  engine: CortexEngine,
  scopeId: string,
  claimed: WorkOrder,
  evidence: EvidenceRecord,
): void {
  const root = requireConsolidationRoot(engine, scopeId, claimed, evidence.id);
  if (!hasLearningEventsTable(engine)) {
    throw new CortexError("learning.promotion_missing", "promoted learning event linkage is missing", {
      workOrderId: claimed.id,
      evidenceId: evidence.id,
    });
  }
  const rows = engine.writeGateway.all<LearningEventLinkRow>(
    `SELECT scope_id, producer, session_id, event_id, revision, role, speaker_id,
            capture_key, evidence_id, work_order_id
     FROM learning_events
     WHERE scope_id = ? AND evidence_id = ? AND work_order_id = ?`,
    [scopeId, evidence.id, root.id],
  );
  const metadata = evidence.metadata;
  const learning =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)["learning"]
      : undefined;
  const metaLearning =
    learning && typeof learning === "object" && !Array.isArray(learning)
      ? (learning as Record<string, unknown>)
      : undefined;
  if (!metaLearning) {
    throw new CortexError("learning.promotion_mismatch", "evidence has no learning metadata", {
      evidenceId: evidence.id,
    });
  }
  const claimedRevision = claimed.operation["revision"];
  const match = rows.find((row) => {
    if (row.producer !== evidence.recordedBy || row.producer !== root.createdBy) return false;
    if (typeof row.revision !== "string" || row.revision.length === 0) return false;
    if (metaLearning["revision"] !== row.revision) return false;
    if (metaLearning["role"] !== row.role) return false;
    const metaSpeaker =
      typeof metaLearning["speakerId"] === "string" && metaLearning["speakerId"].length > 0
        ? metaLearning["speakerId"]
        : null;
    if (metaSpeaker !== row.speaker_id) return false;
    if (
      evidence.sourceUri !==
      learningSourceUri(scopeId, row.producer, row.session_id, row.event_id)
    ) {
      return false;
    }
    return claimedRevision === evidence.seq;
  });
  if (!match) {
    throw new CortexError(
      "learning.promotion_mismatch",
      "consolidate intent is not linked to the current admitted event revision",
      { workOrderId: claimed.id, evidenceId: evidence.id },
    );
  }
}

function requireConsolidationInput(
  engine: CortexEngine,
  scopeId: string,
  evidenceId: string,
): EvidenceRecord {
  const evidence = requireLiveLearningEvidence(engine, scopeId, evidenceId);
  requireProducerAuthority(engine, scopeId, evidence.recordedBy);
  return evidence;
}

/**
 * A write-free read may serve a ready section directly and record its
 * fingerprint as already observed while no publication ledger rows exist.
 * Clear that in-memory suppression before refresh preparation so a read
 * before the first refresh cannot hide materialization of the section.
 */
function prepareQuestionPreview(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): { revision: string; changed: string[] } {
  const inspection = inspectQuestion(engine, scopeId, slug);
  const cleared: Record<string, string> = {};
  for (const section of inspection.definition.sections) {
    const member = inspection.members[section.sectionKey];
    if (
      (member?.status === "ready" || member?.status === "contested") &&
      hasObservedQuestionSection(engine, scopeId, slug, section.sectionKey)
    ) {
      cleared[section.sectionKey] = "";
    }
  }
  if (Object.keys(cleared).length === 0) {
    return { revision: inspection.revision, changed: inspection.changed };
  }
  noteObservedQuestionSections(engine, scopeId, slug, cleared);
  const refreshed = inspectQuestion(engine, scopeId, slug);
  return { revision: refreshed.revision, changed: refreshed.changed };
}

const LEARNING_DRAIN_STATE_TABLE = "learning_drain_state";
const LEARNING_DRAIN_STATE_DDL = `CREATE TABLE IF NOT EXISTS learning_drain_state (
  scope_id TEXT PRIMARY KEY,
  last_successful_drain_ms INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

function recordDrainProgress(engine: CortexEngine, scopeId: string, now: number): void {
  ensureSchemaOnce(
    engine.db,
    "learning-drain:state",
    () => schemaObjectsPresent(engine.db, [LEARNING_DRAIN_STATE_TABLE]),
    () => engine.writeGateway.run(LEARNING_DRAIN_STATE_DDL),
  );
  engine.writeGateway.run(
    `INSERT INTO learning_drain_state (scope_id, last_successful_drain_ms, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(scope_id) DO UPDATE SET
       last_successful_drain_ms = excluded.last_successful_drain_ms,
       updated_at = excluded.updated_at`,
    [scopeId, now, now],
  );
}

export async function drainLearningIntents(
  engine: CortexEngine,
  scopeId: string,
  limit: number,
  signer: PrincipalKeypair,
  signal?: AbortSignal,
): Promise<LearningDrainResult> {
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new CortexError("work_order.invalid", "scopeId is required");
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new CortexError("work_order.invalid", "limit must be a positive integer");
  }
  if (!engine.getScope(scopeId)) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) {
    throw new CortexError("principal.not_registered", `principal ${signer.principalId} must be registered`);
  }
  if (stored.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  }
  const bounded = boundedDrainLimit(limit);
  const result: LearningDrainResult = {
    scopeId, limit: bounded, processed: 0, completed: [], skipped: 0,
    refreshed: [], proposed: 0, failed: [],
  };
  const candidates = listLearningWorkOrders(engine, scopeId, bounded);
  if (candidates.length === 0) return result;

  for (const candidate of candidates) {
    if (signal?.aborted) break;
    let claimed: WorkOrder;
    try {
      claimed = engine.claimWorkOrder(candidate.id, signer, DRAIN_LEASE_MS);
    } catch {
      result.skipped += 1;
      continue;
    }
    const snapshot = snapshotClaim(claimed);
    try {
      throwIfAborted(signal);
      if (claimed.kind === REFRESH_KIND) {
        const slug = typeof claimed.operation["target"] === "string"
          ? claimed.operation["target"]
          : "";
        if (slug.length === 0) {
          throw new CortexError("question.invalid_request", "refresh intent requires a slug target");
        }
        // Preparation is read-only and runs outside the write transaction.
        const preview = prepareQuestionPreview(engine, scopeId, slug);
        let settled: { outcome: "updated" | "unchanged" | "withheld"; revision: string } | undefined;
        await engine.writeGateway.transactionAsync(async () => {
          assertClaimCurrent(engine, scopeId, signer, claimed, snapshot, signal);
          requireQuestionOwner(engine, scopeId, signer);
          const view = preview.changed.length > 0
            ? await engine.refreshQuestion(scopeId, slug, preview.revision, signer)
            : engine.readQuestion(scopeId, slug);
          // Recheck after the awaited publication before binding completion,
          // progress or allowing the enclosing transaction to commit.
          assertClaimCurrent(engine, scopeId, signer, claimed, snapshot, signal);
          requireQuestionOwner(engine, scopeId, signer);
          const outcome: "updated" | "unchanged" | "withheld" =
            preview.changed.length === 0
              ? "unchanged"
              : view.sections.some((section) =>
                  section.status === "withheld_pending_repair" ||
                  section.status === "contested")
                ? "withheld"
                : "updated";
          settled = { outcome, revision: view.revision };
          submitClaimed(engine, claimed, signer, {
            kind: claimed.kind,
            slug,
            outcome,
            revision: view.revision,
            changed: preview.changed,
          });
          recordDrainProgress(engine, scopeId, engine.now());
        });
        if (!settled) {
          throw new CortexError("learning.drain_failed", "refresh intent did not settle");
        }
        result.refreshed.push({ slug, outcome: settled.outcome });
        result.processed += 1;
        result.completed.push(claimed.id);
      } else if (claimed.kind === CONSOLIDATE_KIND) {
        const evidenceId = typeof claimed.operation["target"] === "string"
          ? claimed.operation["target"]
          : "";
        if (evidenceId.length === 0) {
          throw new CortexError("learning.invalid", "consolidate intent requires an evidence target");
        }
        // Preparation runs outside any gateway transaction.
        const evidence = requireConsolidationInput(engine, scopeId, evidenceId);
        requirePromotionLinkage(engine, scopeId, claimed, evidence);
        const previousRaw = engine.readStoredConsolidatedObservationRaw(scopeId);
        const candidateInput = buildLearningCandidate(engine, evidence.id);
        const consolidated = engine.consolidateScopeObservations({
          scopeId,
          candidates: [candidateInput],
          persist: false,
        });
        engine.writeGateway.transaction(() => {
          assertClaimCurrent(engine, scopeId, signer, claimed, snapshot, signal);
          const live = requireLiveLearningEvidence(engine, scopeId, evidenceId);
          if (
            live.contentHash !== evidence.contentHash ||
            live.seq !== evidence.seq ||
            live.recordedBy !== evidence.recordedBy
          ) {
            throw new CortexError(
              "work_order.stale_lease",
              "learning evidence changed during publication",
              { evidenceId },
            );
          }
          requireProducerAuthority(engine, scopeId, live.recordedBy);
          requirePromotionLinkage(engine, scopeId, claimed, live);
          if (engine.readStoredConsolidatedObservationRaw(scopeId) !== previousRaw) {
            throw new CortexError(
              "work_order.stale_lease",
              "consolidation state changed during publication",
              { scopeId },
            );
          }
          engine.persistStoredConsolidatedObservation(scopeId, consolidated, engine.now());
          submitClaimed(engine, claimed, signer, {
            kind: claimed.kind,
            evidenceId,
            observations: consolidated.observations.length,
            rejectedCandidates: consolidated.rejectedCandidates.length,
            standing: "proposed",
          });
          recordDrainProgress(engine, scopeId, engine.now());
        });
        result.proposed += consolidated.observations.length;
        result.processed += 1;
        result.completed.push(claimed.id);
      } else {
        // Unknown reserved learning intent: never execute its text; fail
        // terminally so the bounded drain cannot spin on it.
        throw new CortexError("learning.unknown_intent", `unsupported learning intent '${claimed.kind}'`);
      }
    } catch (error) {
      const code = errorCode(error);
      const disposition = decideDrainFailureDisposition({
        aborted: Boolean(signal?.aborted),
        code,
      });
      if (disposition === "release_skip") {
        try {
          engine.releaseWorkOrder(claimed.id, signer, claimed.generation);
        } catch {
          /* a concurrent transition leaves the order recoverable elsewhere */
        }
        result.skipped += 1;
        if (signal?.aborted) break;
        continue;
      }
      // Error telemetry stays content-free: only the bounded reason code.
      result.failed.push({ workOrderId: claimed.id, code, message: code });
      const retryable = isTransientFailure(error);
      try {
        engine.failWorkOrder(claimed.id, signer, code, retryable, claimed.generation);
      } catch {
        /* a lease transition race leaves the order recoverable elsewhere */
      }
    }
  }
  return result;
}
