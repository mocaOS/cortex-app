/**
 * Wave 54 §6.1 — agent continuity lifecycle contract (version 1).
 *
 * One shared contract for Pi and Hermes clients and for the existing handoff
 * surface. This module is pure: no database, no sockets, no ambient clock and
 * no provider calls. It defines:
 *
 *  - the versioned, signed, single-scope checkpoint shape (references only,
 *    never copied conclusions, raw tool output opt-in only);
 *  - idempotent append/retry keys and the append acknowledgment;
 *  - recipient/grant-checked handoff resume with an acknowledged cursor and
 *    bounded revalidation for a missing or stale cursor;
 *  - scoped, idempotent feedback with review-on-outdated and no standing change;
 *  - capability negotiation with a typed `unsupported` outcome for an older
 *    daemon (a missing extension never implies a verified answer);
 *  - the minimal `ContinuityTransport` interface shared by real and fake
 *    transports.
 *
 * Wire values are plain JSON with camelCase keys. Persisted events carry one
 * scope, an opaque session ID and turn ID, sender, recipient, prior sequence,
 * source references, unresolved settings and the last acknowledged revision.
 * The signed payload binds actor, scope and `captureCommitment` (an explicit
 * `null` when no capture was signed). Optional raw capture itself is excluded
 * from the signature so it can be scrubbed without invalidating the binding,
 * while its commitment still binds consent, content and TTL whenever present.
 */

import { encodeUtf8 } from "./utf8-spans.ts";
import { canonicalize, sha256Hex, verifySignature } from "./crypto.ts";

/** Wire schema identifier for every continuity v1 request and event. */
export const CONTINUITY_SCHEMA = "cortex/continuity@1" as const;
export type ContinuitySchema = typeof CONTINUITY_SCHEMA;

/** Event types advertised by a continuity-capable daemon. */
export const CONTINUITY_EVENT_TYPES = [
  "checkpoint.append",
  "handoff.resume",
  "ack.advance",
  "feedback.record",
] as const;
export type ContinuityEventType = (typeof CONTINUITY_EVENT_TYPES)[number];

/** Bounded revalidation window returned by a missing/stale cursor resume. */
export const CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS = 32;
export const CONTINUITY_MAX_REVALIDATION_CHECKPOINTS = 64;

/** A cursor verified longer ago than this requires bounded revalidation. */
export const CONTINUITY_CURSOR_MAX_AGE_MS = 5 * 60_000;

/** Optional raw tool-output capture limits. */
export const CONTINUITY_MAX_CAPTURE_BYTES = 4096;
export const CONTINUITY_MAX_CAPTURE_TTL_MS = 60 * 60_000;

/** Bounds that keep a single checkpoint small and predictable. */
export const CONTINUITY_MAX_SOURCE_REFS = 32;
export const CONTINUITY_MAX_UNRESOLVED_SETTINGS = 32;
export const CONTINUITY_MAX_OPAQUE_ID_LENGTH = 128;

/** Accepted feedback kinds. Feedback never changes standing or authority. */
export const CONTINUITY_FEEDBACK_KINDS = [
  "used",
  "known",
  "irrelevant",
  "outdated",
] as const;
export type ContinuityFeedbackKind = (typeof CONTINUITY_FEEDBACK_KINDS)[number];

/** Structured rejection codes shared by every transport. */
export type ContinuityErrorCode =
  | "continuity.invalid_request"
  | "continuity.invalid_checkpoint"
  | "continuity.invalid_capture"
  | "continuity.invalid_feedback"
  | "continuity.wrong_recipient"
  | "continuity.unauthorized"
  | "continuity.payload_conflict"
  | "continuity.sequence_conflict"
  | "continuity.signature_invalid"
  | "continuity.scope_mismatch"
  | "continuity.unknown_revision"
  | "continuity.unknown_checkpoint"
  | "continuity.not_delivered"
  | "continuity.interrupted"
  | "continuity.capture_expired";

export type ContinuityValidationResult =
  | { ok: true }
  | { ok: false; code: ContinuityErrorCode; field: string; message: string };

/** Why a client must treat a daemon extension as absent. */
export type ContinuityUnsupportedReason =
  | "older_daemon"
  | "schema_mismatch"
  | "missing_capability";

/** Capability probe outcome. `unsupported` is typed, never an implicit ok. */
export type ContinuityCapabilitiesOutcome =
  | { status: "ok"; capabilities: ContinuityCapabilities }
  | {
      status: "unsupported";
      reason: ContinuityUnsupportedReason;
      supportedSchema: ContinuitySchema;
      receivedSchema?: string;
    };

/** Every operation outcome is explicit: ok, typed unsupported, or rejection. */
export type ContinuityOutcome<T> =
  | { status: "ok"; result: T }
  | {
      status: "unsupported";
      reason: ContinuityUnsupportedReason;
      supportedSchema: ContinuitySchema;
      receivedSchema?: string;
    }
  | {
      status: "rejected";
      code: ContinuityErrorCode;
      message: string;
      retryable: boolean;
      details?: Record<string, unknown>;
    };

/** Capabilities a continuity-v1 daemon advertises. */
export interface ContinuityCapabilities {
  schema: ContinuitySchema;
  events: ContinuityEventType[];
  capture: boolean;
  maxRevalidationCheckpoints: number;
}

/** A reference to stored evidence; never a copied conclusion. */
export interface ContinuitySourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  beliefId?: string;
}

/**
 * Opt-in raw tool output. Requires explicit consent, is size-bounded and
 * expires; `deleteCapture` scrubs it without changing the signed binding.
 */
export interface ContinuityCapture {
  kind: "tool-output";
  text: string;
  consent: true;
  expiresAt: number;
}

/** One signed, single-scope checkpoint. References only; no raw output default. */
export interface ContinuityCheckpoint {
  schema: ContinuitySchema;
  checkpointId: string;
  scopeId: string;
  sessionId: string;
  turnId: string;
  sender: string;
  recipient: string;
  sequence: number;
  priorSequence: number;
  sourceRefs: ContinuitySourceRef[];
  unresolvedSettings: string[];
  lastAcknowledgedRevision: number | null;
  actor: string;
  createdAt: number;
  /**
   * Signed commitment to optional capture. `null` is the explicit absent
   * marker; a hash binds kind/text/consent/expiresAt and survives scrubbing.
   */
  captureCommitment: string | null;
  capture?: ContinuityCapture;
  signature: string;
}

/** Fields an existing `HandoffRecord` can carry beside the checkpoint refs. */
export interface ContinuityHandoffBinding {
  scopeId: string;
  fromPrincipal: string;
  toPrincipal: string;
  beliefIds: string[];
}

export interface ContinuityAppendRequest {
  schema: ContinuitySchema;
  checkpoint: ContinuityCheckpoint;
}

/** Immutable acknowledgment returned for an accepted or duplicate append. */
export interface ContinuityAppendAck {
  schema: ContinuitySchema;
  key: string;
  scopeId: string;
  sessionId: string;
  turnId: string;
  sender: string;
  recipient: string;
  sequence: number;
  revision: number;
  contentHash: string;
  acceptedAt: number;
}

export interface ContinuityAppendResult {
  ack: ContinuityAppendAck;
  /** True when the original acknowledgment was replayed for an identical retry. */
  duplicate: boolean;
}

/** Last delivery-verified revision for one recipient. */
export interface ContinuityCursor {
  revision: number;
  verifiedAt: number;
}

export interface ContinuityResumeRequest {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  principal: string;
  recipient: string;
  cursor?: ContinuityCursor | null;
  now: number;
}

export type ContinuityRevalidationReason =
  | "missing_cursor"
  | "stale_cursor"
  | "cursor_ahead";

export interface ContinuityRevalidation {
  required: boolean;
  reason?: ContinuityRevalidationReason;
  bounded: boolean;
}

export interface ContinuityResumeResult {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  recipient: string;
  headRevision: number;
  acknowledgedRevision: number;
  acknowledgedCursor: ContinuityCursor | null;
  revalidation: ContinuityRevalidation;
  /** True when more checkpoints exist beyond the bounded revalidation window. */
  truncated: boolean;
  /** Permitted checkpoint refs after the effective cursor, in revision order. */
  checkpoints: ContinuityCheckpoint[];
  unresolvedSettings: string[];
}

export interface ContinuityAcknowledgeRequest {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  principal: string;
  recipient: string;
  revision: number;
  delivered: boolean;
  now: number;
}

export interface ContinuityAcknowledgeResult {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  recipient: string;
  revision: number;
  advanced: boolean;
  cursor: ContinuityCursor;
}

export interface ContinuityFeedbackEvent {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  turnId: string;
  issuer: string;
  kind: ContinuityFeedbackKind;
  target: ContinuitySourceRef;
  createdAt: number;
}

export interface ContinuityFeedbackRequest {
  schema: ContinuitySchema;
  principal: string;
  event: ContinuityFeedbackEvent;
}

export interface ContinuityFeedbackResult {
  schema: ContinuitySchema;
  key: string;
  duplicate: boolean;
  kind: ContinuityFeedbackKind;
  reviewOpened: boolean;
  reviewId?: string;
  standingChanged: false;
}

export interface ContinuityDeleteCaptureRequest {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  turnId: string;
  sender: string;
  principal: string;
  now: number;
}

export interface ContinuityDeleteCaptureResult {
  schema: ContinuitySchema;
  scopeId: string;
  sessionId: string;
  turnId: string;
  sender: string;
  deleted: boolean;
}

/**
 * Minimal shared transport seam. Clients depend on this interface only; the
 * fake transport in `packages/core/test/continuity-contract-fake.ts` and any
 * real HTTP/CLI adapter must return the same logical outcomes.
 */
export interface ContinuityTransport {
  capabilities(): Promise<ContinuityCapabilitiesOutcome>;
  append(
    request: ContinuityAppendRequest,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>>;
  resume(
    request: ContinuityResumeRequest,
  ): Promise<ContinuityOutcome<ContinuityResumeResult>>;
  acknowledge(
    request: ContinuityAcknowledgeRequest,
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>>;
  feedback(
    request: ContinuityFeedbackRequest,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>>;
  deleteCapture(
    request: ContinuityDeleteCaptureRequest,
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>>;
}

// ---------------------------------------------------------------------------
// deterministic keys, hashes and signing payloads
// ---------------------------------------------------------------------------

function canonicalKey(parts: Record<string, string>): string {
  return sha256Hex(canonicalize(parts));
}

/**
 * Idempotency key for append/retry: scope, session, turn and issuer (sender).
 * The recipient and every payload field are intentionally outside the key so
 * a changed retry under the same key is detectable as a payload conflict.
 */
export function continuityDedupeKey(
  checkpoint: Pick<
    ContinuityCheckpoint,
    "scopeId" | "sessionId" | "turnId" | "sender"
  >,
): string {
  return canonicalKey({
    issuer: checkpoint.sender,
    scopeId: checkpoint.scopeId,
    sessionId: checkpoint.sessionId,
    turnId: checkpoint.turnId,
  });
}

/** Feedback idempotency key: scope, session, turn, issuer and feedback kind. */
export function continuityFeedbackKey(
  event: Pick<
    ContinuityFeedbackEvent,
    "scopeId" | "sessionId" | "turnId" | "issuer" | "kind"
  >,
): string {
  return canonicalKey({
    issuer: event.issuer,
    kind: event.kind,
    scopeId: event.scopeId,
    sessionId: event.sessionId,
    turnId: event.turnId,
  });
}

/** Domain-separated commitment to optional capture content, consent and TTL. */
export function continuityCaptureCommitment(capture: ContinuityCapture): string {
  return sha256Hex(
    canonicalize({
      schema: "cortex/continuity-capture@1",
      capture: {
        kind: capture.kind,
        text: capture.text,
        consent: capture.consent,
        expiresAt: capture.expiresAt,
      },
    }),
  );
}

/** Canonical signed payload: binds actor, scope and captureCommitment. */
export function continuityCheckpointSigningPayload(
  checkpoint: ContinuityCheckpoint,
): string {
  const { signature: _signature, capture: _capture, ...signed } = checkpoint;
  return canonicalize({
    actor: checkpoint.actor,
    scopeId: checkpoint.scopeId,
    checkpoint: signed,
  });
}

/** Content hash used for duplicate/changed-payload comparison. */
export function continuityCheckpointContentHash(
  checkpoint: ContinuityCheckpoint,
): string {
  const { signature: _signature, ...content } = checkpoint;
  return sha256Hex(canonicalize(content));
}

/** Content hash for feedback idempotency comparison. */
export function continuityFeedbackContentHash(
  event: ContinuityFeedbackEvent,
): string {
  return sha256Hex(canonicalize(event));
}

/**
 * Verify a checkpoint signature against the actor's public key. Whenever a
 * capture is present it must match the signed `captureCommitment`; an absent
 * capture (scrubbed or expired) stays valid because the commitment is signed.
 */
export function verifyContinuityCheckpointSignature(
  checkpoint: ContinuityCheckpoint,
  publicKeyPem: string,
): boolean {
  try {
    if (checkpoint.capture !== undefined) {
      if (typeof checkpoint.captureCommitment !== "string") return false;
      if (
        continuityCaptureCommitment(checkpoint.capture) !==
        checkpoint.captureCommitment
      ) {
        return false;
      }
    }
    return verifySignature(
      continuityCheckpointSigningPayload(checkpoint),
      checkpoint.signature,
      publicKeyPem,
    );
  } catch {
    return false;
  }
}

/** Project a checkpoint onto existing handoff binding fields (refs only). */
export function continuityCheckpointToHandoff(
  checkpoint: ContinuityCheckpoint,
): ContinuityHandoffBinding {
  const beliefIds = [
    ...new Set(
      checkpoint.sourceRefs
        .map((ref) => ref.beliefId)
        .filter((value): value is string => typeof value === "string"),
    ),
  ].sort();
  return {
    scopeId: checkpoint.scopeId,
    fromPrincipal: checkpoint.sender,
    toPrincipal: checkpoint.recipient,
    beliefIds,
  };
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

const CHECKPOINT_KEYS = [
  "schema",
  "checkpointId",
  "scopeId",
  "sessionId",
  "turnId",
  "sender",
  "recipient",
  "sequence",
  "priorSequence",
  "sourceRefs",
  "unresolvedSettings",
  "lastAcknowledgedRevision",
  "actor",
  "createdAt",
  "captureCommitment",
  "capture",
  "signature",
] as const;

const SOURCE_REF_KEYS = ["scopeId", "evidenceId", "contentHash", "beliefId"] as const;
const CAPTURE_KEYS = ["kind", "text", "consent", "expiresAt"] as const;
const FEEDBACK_KEYS = [
  "schema",
  "scopeId",
  "sessionId",
  "turnId",
  "issuer",
  "kind",
  "target",
  "createdAt",
] as const;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isOpaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= CONTINUITY_MAX_OPAQUE_ID_LENGTH &&
    value.trim() === value
  );
}

function isContentHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function invalid(
  code: ContinuityErrorCode,
  field: string,
  message: string,
): ContinuityValidationResult {
  return { ok: false, code, field, message };
}

function firstUnknownKey(
  value: JsonObject,
  allowed: readonly string[],
): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

function validateSourceRef(
  value: unknown,
  expectedScope: string,
  field: string,
): ContinuityValidationResult {
  if (!isPlainObject(value)) {
    return invalid("continuity.invalid_checkpoint", field, "source reference must be an object");
  }
  const unknown = firstUnknownKey(value, SOURCE_REF_KEYS);
  if (unknown) {
    return invalid(
      "continuity.invalid_checkpoint",
      `${field}.${unknown}`,
      `unknown source reference field: ${unknown}`,
    );
  }
  if (!isOpaqueId(value.scopeId)) {
    return invalid("continuity.invalid_checkpoint", `${field}.scopeId`, "scopeId must be an opaque id");
  }
  if (value.scopeId !== expectedScope) {
    return invalid(
      "continuity.scope_mismatch",
      `${field}.scopeId`,
      "source reference scope must match the checkpoint scope",
    );
  }
  if (!isOpaqueId(value.evidenceId)) {
    return invalid("continuity.invalid_checkpoint", `${field}.evidenceId`, "evidenceId must be an opaque id");
  }
  if (!isContentHash(value.contentHash)) {
    return invalid(
      "continuity.invalid_checkpoint",
      `${field}.contentHash`,
      "contentHash must be 64 lowercase hex characters",
    );
  }
  if (value.beliefId !== undefined && !isOpaqueId(value.beliefId)) {
    return invalid("continuity.invalid_checkpoint", `${field}.beliefId`, "beliefId must be an opaque id");
  }
  return { ok: true };
}

/** Validate a checkpoint's plain JSON shape, scope binding and capture limits. */
export function validateContinuityCheckpoint(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_checkpoint", "checkpoint", "checkpoint must be an object");
  }
  const unknown = firstUnknownKey(input, CHECKPOINT_KEYS);
  if (unknown) {
    return invalid(
      "continuity.invalid_checkpoint",
      unknown,
      `unknown checkpoint field: ${unknown} (raw tool output is opt-in capture only)`,
    );
  }
  if (input.schema !== CONTINUITY_SCHEMA) {
    return invalid(
      "continuity.invalid_checkpoint",
      "schema",
      `checkpoint schema must be ${CONTINUITY_SCHEMA}`,
    );
  }
  for (const field of [
    "checkpointId",
    "scopeId",
    "sessionId",
    "turnId",
    "sender",
    "recipient",
    "actor",
  ] as const) {
    if (!isOpaqueId(input[field])) {
      return invalid("continuity.invalid_checkpoint", field, `${field} must be an opaque id`);
    }
  }
  if (input.actor !== input.sender) {
    return invalid(
      "continuity.invalid_checkpoint",
      "actor",
      "actor must equal sender; a signed checkpoint is bound to its issuer and scope",
    );
  }
  if (!isSafePositiveInt(input.sequence)) {
    return invalid("continuity.invalid_checkpoint", "sequence", "sequence must be a positive integer");
  }
  if (!isSafeNonNegativeInt(input.priorSequence)) {
    return invalid(
      "continuity.invalid_checkpoint",
      "priorSequence",
      "priorSequence must be a non-negative integer",
    );
  }
  if (input.sequence !== input.priorSequence + 1) {
    return invalid(
      "continuity.invalid_checkpoint",
      "sequence",
      "sequence must follow priorSequence by one",
    );
  }
  if (!Array.isArray(input.sourceRefs)) {
    return invalid("continuity.invalid_checkpoint", "sourceRefs", "sourceRefs must be an array");
  }
  if (input.sourceRefs.length > CONTINUITY_MAX_SOURCE_REFS) {
    return invalid(
      "continuity.invalid_checkpoint",
      "sourceRefs",
      `sourceRefs exceeds ${CONTINUITY_MAX_SOURCE_REFS} references`,
    );
  }
  for (let index = 0; index < input.sourceRefs.length; index += 1) {
    const result = validateSourceRef(
      input.sourceRefs[index],
      input.scopeId as string,
      `sourceRefs[${index}]`,
    );
    if (!result.ok) return result;
  }
  if (!Array.isArray(input.unresolvedSettings)) {
    return invalid(
      "continuity.invalid_checkpoint",
      "unresolvedSettings",
      "unresolvedSettings must be an array",
    );
  }
  if (input.unresolvedSettings.length > CONTINUITY_MAX_UNRESOLVED_SETTINGS) {
    return invalid(
      "continuity.invalid_checkpoint",
      "unresolvedSettings",
      `unresolvedSettings exceeds ${CONTINUITY_MAX_UNRESOLVED_SETTINGS} entries`,
    );
  }
  const seenSettings = new Set<string>();
  for (let index = 0; index < input.unresolvedSettings.length; index += 1) {
    const setting = input.unresolvedSettings[index];
    if (!isOpaqueId(setting)) {
      return invalid(
        "continuity.invalid_checkpoint",
        `unresolvedSettings[${index}]`,
        "unresolved setting must be an opaque id",
      );
    }
    if (seenSettings.has(setting)) {
      return invalid(
        "continuity.invalid_checkpoint",
        `unresolvedSettings[${index}]`,
        "unresolved settings must be unique",
      );
    }
    seenSettings.add(setting);
  }
  if (
    input.lastAcknowledgedRevision !== null &&
    !isSafeNonNegativeInt(input.lastAcknowledgedRevision)
  ) {
    return invalid(
      "continuity.invalid_checkpoint",
      "lastAcknowledgedRevision",
      "lastAcknowledgedRevision must be null or a non-negative integer",
    );
  }
  if (!isSafeNonNegativeInt(input.createdAt)) {
    return invalid(
      "continuity.invalid_checkpoint",
      "createdAt",
      "createdAt must be a UTC millisecond timestamp",
    );
  }
  if (!isOpaqueId(input.signature) || (input.signature as string).length > 256) {
    return invalid("continuity.invalid_checkpoint", "signature", "signature must be a non-empty string");
  }
  if (
    !Object.prototype.hasOwnProperty.call(input, "captureCommitment") ||
    (input.captureCommitment !== null && !isContentHash(input.captureCommitment))
  ) {
    return invalid(
      "continuity.invalid_checkpoint",
      "captureCommitment",
      "captureCommitment must be null (explicit absent marker) or a 64-hex commitment",
    );
  }
  if (input.capture !== undefined) {
    const capture = input.capture;
    if (!isPlainObject(capture)) {
      return invalid("continuity.invalid_capture", "capture", "capture must be an object");
    }
    const unknownCapture = firstUnknownKey(capture, CAPTURE_KEYS);
    if (unknownCapture) {
      return invalid(
        "continuity.invalid_capture",
        `capture.${unknownCapture}`,
        `unknown capture field: ${unknownCapture}`,
      );
    }
    if (capture.kind !== "tool-output") {
      return invalid("continuity.invalid_capture", "capture.kind", "capture kind must be tool-output");
    }
    if (typeof capture.text !== "string") {
      return invalid("continuity.invalid_capture", "capture.text", "capture text must be a string");
    }
    if (capture.consent !== true) {
      return invalid(
        "continuity.invalid_capture",
        "capture.consent",
        "optional raw tool output requires explicit consent",
      );
    }
    if (encodeUtf8(capture.text).length > CONTINUITY_MAX_CAPTURE_BYTES) {
      return invalid(
        "continuity.invalid_capture",
        "capture.text",
        `capture exceeds ${CONTINUITY_MAX_CAPTURE_BYTES} bytes`,
      );
    }
    if (!isSafeNonNegativeInt(capture.expiresAt)) {
      return invalid(
        "continuity.invalid_capture",
        "capture.expiresAt",
        "capture expiresAt must be a UTC millisecond timestamp",
      );
    }
    if (capture.expiresAt <= input.createdAt) {
      return invalid(
        "continuity.invalid_capture",
        "capture.expiresAt",
        "capture must expire after createdAt",
      );
    }
    if (capture.expiresAt > input.createdAt + CONTINUITY_MAX_CAPTURE_TTL_MS) {
      return invalid(
        "continuity.invalid_capture",
        "capture.expiresAt",
        `capture lifetime may not exceed ${CONTINUITY_MAX_CAPTURE_TTL_MS} ms`,
      );
    }
    if (input.captureCommitment === null) {
      return invalid(
        "continuity.invalid_capture",
        "capture",
        "capture was injected onto a checkpoint signed without capture",
      );
    }
    if (
      continuityCaptureCommitment(capture as unknown as ContinuityCapture) !==
      input.captureCommitment
    ) {
      return invalid(
        "continuity.invalid_capture",
        "capture",
        "capture consent/content/TTL does not match the signed captureCommitment",
      );
    }
  }
  return { ok: true };
}

function validateFeedbackEvent(input: unknown): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_feedback", "event", "feedback event must be an object");
  }
  const unknown = firstUnknownKey(input, FEEDBACK_KEYS);
  if (unknown) {
    return invalid(
      "continuity.invalid_feedback",
      `event.${unknown}`,
      `unknown feedback field: ${unknown}`,
    );
  }
  if (input.schema !== CONTINUITY_SCHEMA) {
    return invalid(
      "continuity.invalid_feedback",
      "event.schema",
      `feedback schema must be ${CONTINUITY_SCHEMA}`,
    );
  }
  for (const field of ["scopeId", "sessionId", "turnId", "issuer"] as const) {
    if (!isOpaqueId(input[field])) {
      return invalid("continuity.invalid_feedback", `event.${field}`, `${field} must be an opaque id`);
    }
  }
  if (!CONTINUITY_FEEDBACK_KINDS.includes(input.kind as ContinuityFeedbackKind)) {
    return invalid(
      "continuity.invalid_feedback",
      "event.kind",
      `feedback kind must be one of ${CONTINUITY_FEEDBACK_KINDS.join(", ")}`,
    );
  }
  const targetResult = validateSourceRef(input.target, input.scopeId as string, "event.target");
  if (!targetResult.ok) return targetResult;
  if (!isSafeNonNegativeInt(input.createdAt)) {
    return invalid(
      "continuity.invalid_feedback",
      "event.createdAt",
      "createdAt must be a UTC millisecond timestamp",
    );
  }
  return { ok: true };
}

function requireRequestSchema(input: JsonObject): ContinuityValidationResult {
  if (input.schema !== CONTINUITY_SCHEMA) {
    return invalid(
      "continuity.invalid_request",
      "schema",
      `request schema must be ${CONTINUITY_SCHEMA}`,
    );
  }
  return { ok: true };
}

export function validateContinuityAppendRequest(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_request", "request", "append request must be an object");
  }
  const unknown = firstUnknownKey(input, ["schema", "checkpoint"]);
  if (unknown) {
    return invalid("continuity.invalid_request", unknown, `unknown append request field: ${unknown}`);
  }
  const schema = requireRequestSchema(input);
  if (!schema.ok) return schema;
  const checkpoint = validateContinuityCheckpoint(input.checkpoint);
  if (!checkpoint.ok) return checkpoint;
  return { ok: true };
}

export function validateContinuityResumeRequest(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_request", "request", "resume request must be an object");
  }
  const unknown = firstUnknownKey(input, [
    "schema",
    "scopeId",
    "sessionId",
    "principal",
    "recipient",
    "cursor",
    "now",
  ]);
  if (unknown) {
    return invalid("continuity.invalid_request", unknown, `unknown resume request field: ${unknown}`);
  }
  const schema = requireRequestSchema(input);
  if (!schema.ok) return schema;
  for (const field of ["scopeId", "sessionId", "principal", "recipient"] as const) {
    if (!isOpaqueId(input[field])) {
      return invalid("continuity.invalid_request", field, `${field} must be an opaque id`);
    }
  }
  if (!isSafeNonNegativeInt(input.now)) {
    return invalid("continuity.invalid_request", "now", "now must be a UTC millisecond timestamp");
  }
  if (input.cursor !== undefined && input.cursor !== null) {
    if (!isPlainObject(input.cursor)) {
      return invalid("continuity.invalid_request", "cursor", "cursor must be an object or null");
    }
    const unknownCursor = firstUnknownKey(input.cursor, ["revision", "verifiedAt"]);
    if (unknownCursor) {
      return invalid(
        "continuity.invalid_request",
        `cursor.${unknownCursor}`,
        `unknown cursor field: ${unknownCursor}`,
      );
    }
    if (!isSafeNonNegativeInt(input.cursor.revision)) {
      return invalid(
        "continuity.invalid_request",
        "cursor.revision",
        "cursor revision must be a non-negative integer",
      );
    }
    if (!isSafeNonNegativeInt(input.cursor.verifiedAt)) {
      return invalid(
        "continuity.invalid_request",
        "cursor.verifiedAt",
        "cursor verifiedAt must be a UTC millisecond timestamp",
      );
    }
  }
  return { ok: true };
}

export function validateContinuityAcknowledgeRequest(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_request", "request", "acknowledge request must be an object");
  }
  const unknown = firstUnknownKey(input, [
    "schema",
    "scopeId",
    "sessionId",
    "principal",
    "recipient",
    "revision",
    "delivered",
    "now",
  ]);
  if (unknown) {
    return invalid(
      "continuity.invalid_request",
      unknown,
      `unknown acknowledge request field: ${unknown}`,
    );
  }
  const schema = requireRequestSchema(input);
  if (!schema.ok) return schema;
  for (const field of ["scopeId", "sessionId", "principal", "recipient"] as const) {
    if (!isOpaqueId(input[field])) {
      return invalid("continuity.invalid_request", field, `${field} must be an opaque id`);
    }
  }
  if (!isSafePositiveInt(input.revision)) {
    return invalid(
      "continuity.invalid_request",
      "revision",
      "revision must be a positive integer",
    );
  }
  if (typeof input.delivered !== "boolean") {
    return invalid("continuity.invalid_request", "delivered", "delivered must be a boolean");
  }
  if (!isSafeNonNegativeInt(input.now)) {
    return invalid("continuity.invalid_request", "now", "now must be a UTC millisecond timestamp");
  }
  return { ok: true };
}

export function validateContinuityFeedbackRequest(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_request", "request", "feedback request must be an object");
  }
  const unknown = firstUnknownKey(input, ["schema", "principal", "event"]);
  if (unknown) {
    return invalid(
      "continuity.invalid_request",
      unknown,
      `unknown feedback request field: ${unknown}`,
    );
  }
  const schema = requireRequestSchema(input);
  if (!schema.ok) return schema;
  if (!isOpaqueId(input.principal)) {
    return invalid("continuity.invalid_request", "principal", "principal must be an opaque id");
  }
  return validateFeedbackEvent(input.event);
}

export function validateContinuityDeleteCaptureRequest(
  input: unknown,
): ContinuityValidationResult {
  if (!isPlainObject(input)) {
    return invalid("continuity.invalid_request", "request", "delete-capture request must be an object");
  }
  const unknown = firstUnknownKey(input, [
    "schema",
    "scopeId",
    "sessionId",
    "turnId",
    "sender",
    "principal",
    "now",
  ]);
  if (unknown) {
    return invalid(
      "continuity.invalid_request",
      unknown,
      `unknown delete-capture request field: ${unknown}`,
    );
  }
  const schema = requireRequestSchema(input);
  if (!schema.ok) return schema;
  for (const field of ["scopeId", "sessionId", "turnId", "sender", "principal"] as const) {
    if (!isOpaqueId(input[field])) {
      return invalid("continuity.invalid_request", field, `${field} must be an opaque id`);
    }
  }
  if (!isSafeNonNegativeInt(input.now)) {
    return invalid("continuity.invalid_request", "now", "now must be a UTC millisecond timestamp");
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// capability negotiation (older-daemon compatibility)
// ---------------------------------------------------------------------------

/** Advertised capabilities for a full continuity-v1 daemon. */
export function continuityCapabilitiesV1(): ContinuityCapabilities {
  return {
    schema: CONTINUITY_SCHEMA,
    events: [...CONTINUITY_EVENT_TYPES],
    capture: true,
    maxRevalidationCheckpoints: CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
  };
}

/**
 * Negotiate continuity support from an unknown capability payload. An older
 * daemon that omits the extension yields typed `unsupported`; it never yields
 * `ok`, so a missing extension cannot imply a verified answer.
 */
export function negotiateContinuityCapabilities(
  payload: unknown,
): ContinuityCapabilitiesOutcome {
  if (!isPlainObject(payload)) {
    return {
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    };
  }
  const schema = payload.schema;
  if (typeof schema !== "string") {
    return {
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    };
  }
  if (schema !== CONTINUITY_SCHEMA) {
    return {
      status: "unsupported",
      reason: "schema_mismatch",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: schema,
    };
  }
  const events = payload.events;
  if (
    !Array.isArray(events) ||
    events.some((event) => typeof event !== "string") ||
    CONTINUITY_EVENT_TYPES.some((required) => !events.includes(required))
  ) {
    return {
      status: "unsupported",
      reason: "missing_capability",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: schema,
    };
  }
  if (typeof payload.capture !== "boolean") {
    return {
      status: "unsupported",
      reason: "missing_capability",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: schema,
    };
  }
  const maxRevalidationCheckpoints = payload.maxRevalidationCheckpoints;
  if (
    !isSafePositiveInt(maxRevalidationCheckpoints) ||
    maxRevalidationCheckpoints > CONTINUITY_MAX_REVALIDATION_CHECKPOINTS
  ) {
    return {
      status: "unsupported",
      reason: "missing_capability",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: schema,
    };
  }
  return {
    status: "ok",
    capabilities: {
      schema: CONTINUITY_SCHEMA,
      events: [...CONTINUITY_EVENT_TYPES],
      capture: payload.capture,
      maxRevalidationCheckpoints,
    },
  };
}
