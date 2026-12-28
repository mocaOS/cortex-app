/**
 * Spec 27 §91 — learned-event delivery identity and admission. `learning_events` binds
 * (scope, producer, session, eventId) to the admitted turn revision and p65 capture key;
 * raw text stays in SessionCaptureManager. One transaction replays identical retries,
 * requires revision on changed payloads, and stops at the first gap/incomplete turn.
 */
import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { SessionCaptureManager } from "./p65-session-capture.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";
import { validateLearningBatch, type LearningBatch, type LearningTurnRole } from "./learning-input.ts";
import { toCaptureTurn } from "./learning-turn.ts";
import { requireLearningPurpose } from "./learning-admission.ts";
import { admitLearningText } from "./learning-privacy.ts";
export interface LearningEventRow {
  scope_id: string; producer: string; session_id: string; event_id: string; sequence: number;
  revision: string; role: string; speaker_id: string | null; capture_key: string; expires_at: number;
  evidence_id: string | null; work_order_id: string | null;
}
export interface LearningReceipt { eventId: string; status: "staged" | "duplicate" | "rejected" | "revision_required"; revision?: string; reason?: string; }
export interface LearningAppendResult { cursor: number; receipts: LearningReceipt[]; }
interface ProfileLike { purposes: readonly string[]; ttlMs: number; privacy: "reject" | "minimize"; }
interface EventLike { eventId: string; sequence: number; role: LearningTurnRole; content: string; timestamp: number; speakerId?: string; final: boolean; toolCalls?: readonly unknown[]; }
interface BatchLike { scopeId: string; sessionId: string; consent: boolean; events: readonly EventLike[]; }
const SCHEMA = `CREATE TABLE IF NOT EXISTS learning_events (
  scope_id TEXT NOT NULL, producer TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL, revision TEXT NOT NULL, role TEXT NOT NULL, speaker_id TEXT,
  capture_key TEXT NOT NULL, expires_at INTEGER NOT NULL, evidence_id TEXT, work_order_id TEXT,
  PRIMARY KEY (scope_id, producer, session_id, event_id), UNIQUE (scope_id, producer, session_id, sequence))`;
export function ensureLearningEvents(engine: CortexEngine): void { engine.writeGateway.run(SCHEMA); }
function asCortexError(error: unknown, code: string, message: string): CortexError {
  if (error instanceof CortexError) return error;
  return new CortexError(code, `${message}: ${error instanceof Error ? error.message : String(error)}`);
}
function requireAdmission(engine: CortexEngine, scopeId: string, consent: boolean, signer: PrincipalKeypair): ProfileLike {
  if (!engine.getScope(scopeId)) throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) throw new CortexError("principal.not_registered", `principal ${signer.principalId} must be registered before writing`);
  if (stored.publicKeyPem !== signer.publicKeyPem) throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  if (signer.kind !== "human" || stored.kind !== "human") throw new CortexError("learning.human_signer_required", "learning admission requires a registered human signer");
  const profile = requireLearningPurpose(engine, scopeId, signer, "stage", consent);
  return { purposes: [...profile.purposes], ttlMs: profile.ttlMs, privacy: profile.privacy };
}
function admittedRevision(event: EventLike, admitted: string): string {
  const payload: Record<string, unknown> = { role: event.role, sequence: event.sequence, timestamp: event.timestamp, content: admitted };
  if (event.speakerId !== undefined) payload.speakerId = event.speakerId;
  if (event.toolCalls !== undefined) payload.toolCalls = event.toolCalls;
  return sha256Hex(canonicalize(payload));
}
export function getLearningEvent(
  engine: CortexEngine, scopeId: string, producer: string, sessionId: string, eventId: string,
): LearningEventRow | undefined {
  const table = engine.writeGateway.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_events'");
  if (!table) return undefined;
  return engine.writeGateway.get<LearningEventRow>(
    `SELECT scope_id, producer, session_id, event_id, sequence, revision, role, speaker_id,
            capture_key, expires_at, evidence_id, work_order_id
     FROM learning_events WHERE scope_id = ? AND producer = ? AND session_id = ? AND event_id = ?`,
    [scopeId, producer, sessionId, eventId]) ?? undefined;
}
export function appendLearningEvents(engine: CortexEngine, input: LearningBatch, signer: PrincipalKeypair): LearningAppendResult {
  let validated: unknown;
  try { validated = validateLearningBatch(input); }
  catch (error) { throw asCortexError(error, "learning.invalid_envelope", "learning batch is invalid"); }
  const batch = validated as BatchLike;
  if (!batch || typeof batch !== "object" || typeof batch.scopeId !== "string" ||
      typeof batch.sessionId !== "string" || !Array.isArray(batch.events) || batch.events.length === 0 ||
      batch.events.length > 32) {
    throw new CortexError("learning.invalid_envelope", "scopeId, sessionId and 1-32 events are required");
  }
  if (batch.consent !== true) throw new CortexError("learning.consent_required", "explicit boolean consent:true is required for stage");
  const profile = requireAdmission(engine, batch.scopeId, batch.consent, signer);
  const producer = signer.principalId;
  ensureLearningEvents(engine);
  const gateway = engine.writeGateway;
  return gateway.transaction((): LearningAppendResult => {
    const manager = new SessionCaptureManager(engine, { now: () => engine.now() });
    const maxRow = gateway.get<{ cursor: number | null }>(
      "SELECT MAX(sequence) AS cursor FROM learning_events WHERE scope_id = ? AND producer = ? AND session_id = ?",
      [batch.scopeId, producer, batch.sessionId]);
    let cursor = Number(maxRow?.cursor ?? 0);
    const receipts: LearningReceipt[] = [];
    const now = engine.now();
    for (const event of batch.events) {
      if (!event || typeof event !== "object" || typeof event.eventId !== "string" ||
          event.eventId.length === 0 || !Number.isSafeInteger(event.sequence) || event.sequence < 1) {
        throw new CortexError("learning.invalid_event", "each event requires eventId and a positive sequence");
      }
      if (event.final !== true) { receipts.push({ eventId: event.eventId, status: "rejected", reason: "incomplete" }); break; }
      let admitted: string;
      try { admitted = (admitLearningText as unknown as (text: string, privacy: string) => string)(event.content, profile.privacy); }
      catch (error) {
        receipts.push({ eventId: event.eventId, status: "rejected", reason: error instanceof CortexError ? error.code : "privacy_rejected" });
        break;
      }
      if (typeof admitted !== "string") { receipts.push({ eventId: event.eventId, status: "rejected", reason: "privacy_rejected" }); break; }
      let admittedSpeaker: string | undefined;
      if (event.speakerId !== undefined) {
        try { admittedSpeaker = (admitLearningText as unknown as (text: string, privacy: string) => string)(event.speakerId, profile.privacy); }
        catch (error) {
          receipts.push({ eventId: event.eventId, status: "rejected", reason: error instanceof CortexError ? error.code : "privacy_rejected" });
          break;
        }
        if (typeof admittedSpeaker !== "string") { receipts.push({ eventId: event.eventId, status: "rejected", reason: "privacy_rejected" }); break; }
      }
      const admittedEvent: EventLike = {
        ...event,
        content: admitted,
        ...(admittedSpeaker !== undefined ? { speakerId: admittedSpeaker } : {}),
      };
      const revision = admittedRevision(admittedEvent, admitted);
      const existing = gateway.get<{ revision: string }>(
        "SELECT revision FROM learning_events WHERE scope_id = ? AND producer = ? AND session_id = ? AND event_id = ?",
        [batch.scopeId, producer, batch.sessionId, event.eventId]);
      if (existing) {
        if (existing.revision === revision) { receipts.push({ eventId: event.eventId, status: "duplicate", revision: existing.revision }); continue; }
        receipts.push({ eventId: event.eventId, status: "revision_required", revision: existing.revision, reason: "payload_changed" });
        break;
      }
      if (event.sequence !== cursor + 1) {
        receipts.push({ eventId: event.eventId, status: "rejected", reason: event.sequence <= cursor ? "duplicate_sequence" : "sequence_gap" });
        break;
      }
      let turnInput;
      try { turnInput = toCaptureTurn(admittedEvent, producer, batch.sessionId); }
      catch (error) { throw asCortexError(error, "learning.invalid_event", "event could not be converted to a capture turn"); }
      const captured = manager.captureBatch({
        scopeId: batch.scopeId, consentGranted: true, turns: [turnInput], retention: { ttlMs: profile.ttlMs },
      });
      if (captured.status !== "ok") throw new CortexError(captured.code, captured.message, captured.details);
      const turn = captured.result.insertedTurns[0] ?? captured.result.duplicateTurns[0];
      if (!turn) throw new CortexError("learning.capture_failed", "captured turn was not returned");
      const expiresAt = turn.ttlExpiresAt ?? now + profile.ttlMs;
      gateway.run(
        `INSERT INTO learning_events (scope_id, producer, session_id, event_id, sequence, revision, role, speaker_id, capture_key, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [batch.scopeId, producer, batch.sessionId, event.eventId, event.sequence, revision,
          event.role, admittedSpeaker ?? null, turn.idempotencyKey, expiresAt]);
      cursor = event.sequence;
      receipts.push({ eventId: event.eventId, status: "staged", revision });
    }
    return { cursor, receipts };
  });
}
