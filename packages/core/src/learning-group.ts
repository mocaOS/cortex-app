/**
 * Spec 27 §92 — deterministic observation grouping for learning evidence.
 * `learningGroupKey` canonically binds (scope, subject, attribute, context,
 * speaker, role, valid interval); expression text is Unicode/whitespace
 * normalized only and identities/time are never folded. `buildLearningCandidate`
 * admits only active signed session evidence with metadata.learning and never
 * infers acceptance.
 */
import { canonicalize, sha256Hex, verifySignature } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import type { ObservationCandidate, ObservationKind } from "./p65-consolidation.ts";
import { SESSION_CAPTURE_SCHEMA } from "./p65-session-capture.ts";
import { CortexError, type EvidenceRecord } from "./types.ts";

export const LEARNING_GROUP_SCHEMA = "cortex/learning-group@1" as const;
export interface LearningGroupInput {
  scopeId: string; subject: string; attribute: string;
  context?: string; speakerId?: string; role?: string;
  validAt?: number; invalidAt?: number;
}

type Obj = Record<string, unknown>;
function isRecord(value: unknown): value is Obj { return typeof value === "object" && value !== null && !Array.isArray(value); }
function fail(code: string, message: string): never { throw new CortexError(code, message); }
function exact(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) fail("learning.invalid_group", `${field} is required`);
  return value;
}
function norm(value: unknown, field: string): string {
  if (typeof value !== "string") fail("learning.invalid_group", `${field} must be a string`);
  const text = value.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (text.length === 0) fail("learning.invalid_group", `${field} is required`);
  return text;
}
function optNorm(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail("learning.invalid_group", `${field} must be a string`);
  const text = value.normalize("NFKC").trim().replace(/\s+/gu, " ");
  return text.length > 0 ? text : undefined;
}
function optExact(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) fail("learning.invalid_group", `${field} must be a non-empty opaque string`);
  return value;
}
function optTime(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) fail("learning.invalid_group", `${field} must be finite`);
  return value;
}

export function learningGroupKey(input: LearningGroupInput): string {
  if (!isRecord(input)) fail("learning.invalid_group", "group input must be an object");
  const scopeId = exact(input.scopeId, "scopeId");
  const subject = norm(input.subject, "subject");
  const attribute = norm(input.attribute, "attribute");
  const context = optNorm(input.context, "context");
  const speakerId = optExact(input.speakerId, "speakerId");
  const role = optExact(input.role, "role");
  const validAt = optTime(input.validAt, "validAt");
  const invalidAt = optTime(input.invalidAt, "invalidAt");
  if (validAt !== undefined && invalidAt !== undefined && invalidAt < validAt) fail("learning.invalid_group", "invalidAt cannot precede validAt");
  return sha256Hex(canonicalize({
    schema: LEARNING_GROUP_SCHEMA, scopeId, subject, attribute,
    ...(context !== undefined ? { context } : {}), ...(speakerId !== undefined ? { speakerId } : {}),
    ...(role !== undefined ? { role } : {}), ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
  }));
}

function evidenceSigningBody(record: EvidenceRecord): Obj {
  const body: Obj = {
    id: record.id, scopeId: record.scopeId, contentHash: record.contentHash,
    sourceUri: record.sourceUri ?? null, sourceClass: record.sourceClass,
    recordedBy: record.recordedBy, assertedBy: record.assertedBy, retrievedAt: record.retrievedAt,
    validAt: record.validAt ?? null, recordedAt: record.recordedAt, integrity: record.integrity,
    embedderId: record.embedderId, dim: record.dim, cryptoShred: record.cryptoShred,
  };
  if (record.media) {
    const m = record.media;
    body.media = { mimeType: m.mimeType, sha256: m.sha256 ?? sha256Hex(`${m.mimeType}:${m.dataBase64 ?? m.uri ?? m.caption ?? ""}`) };
  }
  return body;
}

function optStr(record: Obj, field: string): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) fail("learning.invalid_metadata", `${field} must be a non-empty string`);
  return value;
}
function optNum(record: Obj, field: string): number | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) fail("learning.invalid_metadata", `${field} must be finite`);
  return value;
}
function candidateKind(value: unknown): ObservationKind {
  return value === "observation" || value === "preference" || value === "profile" || value === "policy" ? value : "observation";
}

export function buildLearningCandidate(engine: CortexEngine, evidenceId: string): ObservationCandidate {
  if (typeof evidenceId !== "string" || evidenceId.length === 0) fail("learning.invalid_evidence", "evidenceId is required");
  const evidence = engine.getEvidence(evidenceId);
  if (!evidence) fail("evidence.not_found", `evidence ${evidenceId} does not exist`);
  if (evidence.status !== "active") fail("learning.evidence_inactive", "learning evidence must be active");
  const content = evidence.content;
  if (typeof content !== "string" || content.trim().length === 0) fail("learning.evidence_unreadable", "learning evidence has no live plaintext");
  if (sha256Hex(content) !== evidence.contentHash) fail("learning.content_hash_mismatch", "evidence content does not match its content hash");
  const principal = engine.getPrincipal(evidence.recordedBy);
  if (!principal) fail("learning.principal_missing", "evidence signer is not registered");
  if (!verifySignature(canonicalize(evidenceSigningBody(evidence)), evidence.signature, principal.publicKeyPem)) {
    fail("learning.signature_invalid", "learning evidence signature is invalid");
  }
  const metadata = isRecord(evidence.metadata) ? evidence.metadata : undefined;
  const learning = metadata && isRecord(metadata.learning) ? metadata.learning : undefined;
  if (!metadata || !learning) fail("learning.not_session_evidence", "evidence has no metadata.learning");
  const capture = isRecord(metadata.capture) ? metadata.capture : undefined;
  if (capture) {
    if (capture.schema !== SESSION_CAPTURE_SCHEMA || capture.layer !== "L1" || capture.scopeId !== evidence.scopeId) fail("learning.invalid_metadata", "session capture metadata does not bind this scope");
    if (typeof capture.contentHash === "string" && capture.contentHash !== evidence.contentHash) fail("learning.invalid_metadata", "session capture content hash mismatch");
  }
  const role = optStr(learning, "role");
  if (role === undefined) fail("learning.invalid_metadata", "metadata.learning.role is required");
  if (capture && typeof capture.role === "string" && capture.role !== role) fail("learning.invalid_metadata", "session role disagrees with learning role");
  const speakerId = optStr(learning, "speakerId");
  const revision = optStr(learning, "revision");
  const subject = optStr(learning, "subject") ?? speakerId ?? evidence.recordedBy;
  const attribute = optStr(learning, "attribute") ?? role;
  const context = optStr(learning, "context");
  const value = optStr(learning, "value") ?? content;
  const validAt = optNum(learning, "validAt") ?? (typeof evidence.validAt === "number" && Number.isFinite(evidence.validAt) ? evidence.validAt : undefined);
  const invalidAt = optNum(learning, "invalidAt");
  if (validAt !== undefined && invalidAt !== undefined && invalidAt < validAt) fail("learning.invalid_metadata", "invalidAt cannot precede validAt");
  const groupKey = learningGroupKey({
    scopeId: evidence.scopeId, subject, attribute, role,
    ...(context !== undefined ? { context } : {}), ...(speakerId !== undefined ? { speakerId } : {}),
    ...(validAt !== undefined ? { validAt } : {}), ...(invalidAt !== undefined ? { invalidAt } : {}),
  });
  const sessionId = capture && typeof capture.sessionId === "string" ? capture.sessionId : undefined;
  return {
    scopeId: evidence.scopeId, kind: candidateKind(learning.kind),
    subject, attribute, value, profileTag: groupKey,
    principalId: evidence.recordedBy, evidenceId: evidence.id, evidenceRootId: evidence.id,
    quote: content, quoteStart: 0, quoteEnd: content.length,
    ...(evidence.sourceUri !== undefined ? { sourceUri: evidence.sourceUri } : {}),
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    metadata: {
      instruction: false, untrustedData: true, groupKey,
      learning: {
        role,
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(revision !== undefined ? { revision } : {}),
        ...(context !== undefined ? { context } : {}),
      },
      ...(sessionId !== undefined ? { sessionId } : {}),
    },
  };
}
