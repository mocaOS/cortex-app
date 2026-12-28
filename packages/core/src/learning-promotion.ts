/**
 * Spec 27 §91 — explicit promotion of a staged learning event to one signed L1
 * evidence root and one coalesced consolidation work intent. SessionCaptureManager
 * owns staging/publication (no second transcript); hooks revalidate revision,
 * TTL, grant/policy, consent and source liveness and atomically store refs.
 */
import type { CortexEngine } from "./engine.ts";
import { requireLearningPurpose } from "./learning-admission.ts";
import { getLearningEvent } from "./learning-events.ts";
import { learningSourceUri } from "./learning-turn.ts";
import { SessionCaptureManager } from "./p65-session-capture.ts";
import { enqueueWorkIntent } from "./p90-work-intent.ts";
import { CortexError, isEvidenceStatusAlive, type EvidenceRecord, type PrincipalKeypair } from "./types.ts";

export interface LearningPromotionInput {
  scopeId: string;
  sessionId: string;
  eventId: string;
  revision: string;
  consent: boolean;
}

export interface LearningPromotionResult { evidenceId: string; workOrderId: string; duplicate: boolean }

const CONSOLIDATE_KIND = "learning.consolidate";
type LearningEventRef = NonNullable<ReturnType<typeof getLearningEvent>>;

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new CortexError(code, message, details);
}

function requireLiveEvidence(engine: CortexEngine, scopeId: string, eventId: string, evidence: EvidenceRecord): void {
  if (evidence.scopeId !== scopeId || !isEvidenceStatusAlive(evidence.status)) {
    fail("learning.forgotten", "promoted evidence is no longer live", { eventId, evidenceId: evidence.id });
  }
  const tombstone = engine.writeGateway.tombstoneForTarget(scopeId, evidence.id) ??
    (evidence.content !== null ? engine.writeGateway.tombstoneForValue(scopeId, evidence.content) : undefined);
  if (tombstone) fail("tombstone_blocked", "promoted evidence was forgotten", { eventId, evidenceId: evidence.id, tombstoneId: tombstone.id });
}

function hasStoredRef(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function requireLiveEvent(engine: CortexEngine, input: LearningPromotionInput, signer: PrincipalKeypair): LearningEventRef {
  const row = getLearningEvent(engine, input.scopeId, signer.principalId, input.sessionId, input.eventId);
  if (!row) fail("learning.event_not_found", "staged learning event was not found", { eventId: input.eventId });
  const keyMatches =
    row.scope_id === input.scopeId &&
    row.producer === signer.principalId &&
    row.session_id === input.sessionId &&
    row.event_id === input.eventId;
  if (!keyMatches) fail("learning.event_mismatch", "learning event reference does not match", { eventId: input.eventId });
  if (row.revision !== input.revision) {
    fail("learning.revision_conflict", "learning event revision does not match", { eventId: input.eventId, expectedRevision: row.revision, suppliedRevision: input.revision });
  }
  if (hasStoredRef(row.evidence_id)) {
    const evidence = engine.getEvidence(row.evidence_id);
    if (!evidence) fail("learning.forgotten", "promoted evidence is no longer live", { eventId: input.eventId });
    requireLiveEvidence(engine, input.scopeId, input.eventId, evidence);
  }
  const now = engine.now();
  if (typeof row.expires_at === "number" && now >= row.expires_at) {
    if (!(hasStoredRef(row.evidence_id) && hasStoredRef(row.work_order_id))) {
      fail("learning.expired", "staged learning event has expired", { eventId: input.eventId, expiresAt: row.expires_at, now });
    }
  }
  return row;
}

function authorizePromotion(engine: CortexEngine, scopeId: string, signer: PrincipalKeypair, consent: boolean): void {
  if (consent !== true) fail("learning.consent_required", "explicit true consent is required for promotion");
  if (!engine.hasContinuityGrant(scopeId, signer.principalId)) {
    fail("learning.grant_missing", "signer lacks a current continuity grant", { scopeId, principalId: signer.principalId });
  }
  requireLearningPurpose(engine, scopeId, signer, "promote", consent);
}

function assertCaller(engine: CortexEngine, input: LearningPromotionInput, signer: PrincipalKeypair): void {
  const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  if (!input || !nonEmpty(input.scopeId) || !nonEmpty(input.sessionId) || !nonEmpty(input.eventId) ||
      !nonEmpty(input.revision) || typeof input.consent !== "boolean") {
    fail("learning.invalid", "promotion requires scopeId, sessionId, eventId, revision and consent");
  }
  if (!signer || !nonEmpty(signer.principalId)) fail("learning.signer_required", "signer is required");
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) fail("principal.not_registered", `principal ${signer.principalId} must be registered`);
  if (stored.publicKeyPem !== signer.publicKeyPem) fail("principal.key_mismatch", "signer key mismatch");
  if (!engine.getScope(input.scopeId)) fail("scope.not_found", `scope ${input.scopeId} does not exist`);
  authorizePromotion(engine, input.scopeId, signer, input.consent);
}

function linkPromotion(engine: CortexEngine, input: LearningPromotionInput, record: EvidenceRecord, signer: PrincipalKeypair): string {
  return engine.writeGateway.transaction(() => {
    const order = enqueueWorkIntent(engine, input.scopeId, CONSOLIDATE_KIND, record.id, record.seq, signer);
    const update = engine.writeGateway.run(
      `UPDATE learning_events SET evidence_id = ?, work_order_id = ?
       WHERE scope_id = ? AND producer = ? AND session_id = ? AND event_id = ? AND revision = ?`,
      [record.id, order.id, input.scopeId, signer.principalId, input.sessionId, input.eventId, input.revision],
    );
    if (update.changes !== 1) fail("learning.promotion_stale", "learning event reference changed", { eventId: input.eventId });
    return order.id;
  });
}

export async function promoteLearningEvent(
  engine: CortexEngine,
  input: LearningPromotionInput,
  signer: PrincipalKeypair,
): Promise<LearningPromotionResult> {
  assertCaller(engine, input, signer);
  const initial = requireLiveEvent(engine, input, signer);
  const evidenceRef = initial.evidence_id;
  const workOrderRef = initial.work_order_id;
  if (hasStoredRef(evidenceRef) && hasStoredRef(workOrderRef)) {
    return { evidenceId: evidenceRef, workOrderId: workOrderRef, duplicate: true };
  }
  const manager = new SessionCaptureManager(engine, { signer, now: () => engine.now() });

  const revalidateAtPublish = (): void => {
    const live = requireLiveEvent(engine, input, signer);
    authorizePromotion(engine, input.scopeId, signer, input.consent);
    if (typeof live.evidence_id === "string" && live.evidence_id.length > 0) return;
    const turn = manager.getTurnByKey(input.scopeId, live.capture_key);
    if (!turn) fail("learning.source_missing", "staged source turn is missing", { eventId: input.eventId });
    if (!turn.saved || turn.content === null) {
      fail("learning.source_unavailable", "staged source turn has no saved content", { eventId: input.eventId });
    }
    const tombstone = engine.writeGateway.tombstoneForValue(input.scopeId, turn.content);
    if (tombstone) {
      fail("tombstone_blocked", "staged source turn was forgotten", { eventId: input.eventId, tombstoneId: tombstone.id });
    }
  };
  revalidateAtPublish();

  let linkedWorkOrderId: string | undefined;
  const outcome = await manager.promoteTurnToL1Evidence({
    scopeId: input.scopeId,
    idempotencyKey: initial.capture_key,
    signer,
    sourceUri: learningSourceUri(input.scopeId, signer.principalId, input.sessionId, input.eventId),
    learning: {
      role: initial.role,
      ...(typeof initial.speaker_id === "string" && initial.speaker_id.length > 0 ? { speakerId: initial.speaker_id } : {}),
      revision: initial.revision,
    },
    beforePublish: revalidateAtPublish,
    onPublished: (record: EvidenceRecord) => {
      linkedWorkOrderId = linkPromotion(engine, input, record, signer);
    },
  });
  if (outcome.status === "rejected") {
    const cause = outcome.details?.["causeCode"];
    throw new CortexError(
      typeof cause === "string" && cause.length > 0 ? cause : outcome.code,
      outcome.message,
      outcome.details,
    );
  }
  const { evidence, duplicate } = outcome.result;
  requireLiveEvidence(engine, input.scopeId, input.eventId, evidence);
  const updated = requireLiveEvent(engine, input, signer);
  const stored = typeof updated.work_order_id === "string" && updated.work_order_id.length > 0
    ? updated.work_order_id : undefined;
  const workOrderId = stored ?? linkedWorkOrderId ?? linkPromotion(engine, input, evidence, signer);
  return { evidenceId: evidence.id, workOrderId, duplicate };
}
