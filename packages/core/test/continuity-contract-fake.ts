/**
 * Shared in-memory fake transport for Wave 54 §6.1 continuity tests.
 *
 * Implements `ContinuityTransport` at the pure seam: deterministic injected
 * clock, explicit grants, Ed25519 verification (or injected verifier), an
 * idempotent append log, per-recipient acknowledged cursors, bounded resume
 * revalidation, feedback/review tracking and capture scrubbing. It never
 * touches SQLite, sockets, env vars or providers.
 */

import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_SCHEMA,
  continuityCapabilitiesV1,
  continuityCheckpointContentHash,
  continuityDedupeKey,
  continuityFeedbackContentHash,
  continuityFeedbackKey,
  negotiateContinuityCapabilities,
  validateContinuityAcknowledgeRequest,
  validateContinuityAppendRequest,
  validateContinuityDeleteCaptureRequest,
  validateContinuityFeedbackRequest,
  validateContinuityResumeRequest,
  verifyContinuityCheckpointSignature,
  type ContinuityAppendAck,
  type ContinuityAppendRequest,
  type ContinuityAppendResult,
  type ContinuityAcknowledgeRequest,
  type ContinuityAcknowledgeResult,
  type ContinuityCapabilitiesOutcome,
  type ContinuityCheckpoint,
  type ContinuityCursor,
  type ContinuityDeleteCaptureRequest,
  type ContinuityDeleteCaptureResult,
  type ContinuityErrorCode,
  type ContinuityFeedbackEvent,
  type ContinuityFeedbackRequest,
  type ContinuityFeedbackResult,
  type ContinuityOutcome,
  type ContinuityRevalidationReason,
  type ContinuityResumeRequest,
  type ContinuityResumeResult,
  type ContinuitySourceRef,
  type ContinuityTransport,
} from "../src/continuity-contract.ts";

export interface FakeContinuityTransportOptions {
  /** Deterministic clock; defaults to a fixed UTC millisecond instant. */
  now?: () => number;
  /** Current read/write grants by scope: principal IDs allowed in that scope. */
  grants?: Record<string, readonly string[]>;
  /** Actor public keys used for signature verification. */
  publicKeys?: Record<string, string>;
  /** Optional custom verifier seam; takes precedence over `publicKeys`. */
  verifyCheckpoint?: (checkpoint: ContinuityCheckpoint) => boolean;
  /** `older-daemon` emulates a daemon without the continuity extension. */
  daemon?: "v1" | "older-daemon";
  /** Capability payload for compatibility tests; negotiated by the contract. */
  capabilitiesPayload?: unknown;
}

export interface FakeStoredCheckpoint {
  revision: number;
  key: string;
  contentHash: string;
  checkpoint: ContinuityCheckpoint;
}

export interface FakeFeedbackRecord {
  key: string;
  contentHash: string;
  event: ContinuityFeedbackEvent;
  reviewId?: string;
}

export interface FakeContinuitySnapshot {
  headRevisions: Record<string, number>;
  checkpoints: FakeStoredCheckpoint[];
  acknowledgments: ContinuityAppendAck[];
  cursors: Array<{
    scopeId: string;
    sessionId: string;
    recipient: string;
    cursor: ContinuityCursor;
  }>;
  feedbacks: FakeFeedbackRecord[];
  reviews: Array<{
    reviewId: string;
    key: string;
    scopeId: string;
    target: ContinuitySourceRef;
  }>;
}

interface StreamState {
  scopeId: string;
  sessionId: string;
  headRevision: number;
  headSequence: number;
  checkpoints: FakeStoredCheckpoint[];
}

interface StoredAck {
  contentHash: string;
  ack: ContinuityAppendAck;
}

interface StoredFeedback {
  key: string;
  contentHash: string;
  event: ContinuityFeedbackEvent;
  reviewId?: string;
}

interface StoredReview {
  reviewId: string;
  key: string;
  scopeId: string;
  target: ContinuitySourceRef;
}

const DEFAULT_FAKE_NOW = 1_800_000_000_000;

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function componentKey(parts: readonly string[]): string {
  return parts.join("\u0000");
}

function reject<T>(
  code: ContinuityErrorCode,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): ContinuityOutcome<T> {
  return {
    status: "rejected",
    code,
    message,
    retryable,
    ...(details ? { details } : {}),
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class FakeContinuityTransport implements ContinuityTransport {
  private readonly now: () => number;
  private readonly grants = new Map<string, Set<string>>();
  private readonly publicKeys: Record<string, string>;
  private readonly verifyCheckpoint?: (checkpoint: ContinuityCheckpoint) => boolean;
  private readonly daemon: "v1" | "older-daemon";
  private capabilitiesPayload: unknown;
  private readonly streams = new Map<string, StreamState>();
  private readonly storedByKey = new Map<string, FakeStoredCheckpoint>();
  private readonly acks = new Map<string, StoredAck>();
  private readonly cursors = new Map<string, ContinuityCursor>();
  private readonly feedbacks = new Map<string, StoredFeedback>();
  private readonly reviews = new Map<string, StoredReview>();
  private interruptAppendAfterCommit = false;

  constructor(options: FakeContinuityTransportOptions = {}) {
    this.now = options.now ?? (() => DEFAULT_FAKE_NOW);
    this.publicKeys = { ...(options.publicKeys ?? {}) };
    this.verifyCheckpoint = options.verifyCheckpoint;
    this.daemon = options.daemon ?? "v1";
    this.capabilitiesPayload = options.capabilitiesPayload;
    for (const [scopeId, principals] of Object.entries(options.grants ?? {})) {
      for (const principal of principals) this.grant(scopeId, principal);
    }
  }

  grant(scopeId: string, principal: string): void {
    let principals = this.grants.get(scopeId);
    if (!principals) {
      principals = new Set<string>();
      this.grants.set(scopeId, principals);
    }
    principals.add(principal);
  }

  revoke(scopeId: string, principal: string): void {
    this.grants.get(scopeId)?.delete(principal);
  }

  hasGrant(scopeId: string, principal: string): boolean {
    return this.grants.get(scopeId)?.has(principal) ?? false;
  }

  /** Fail the next append response after its record was durably stored. */
  interruptNextAppendAfterCommit(): void {
    this.interruptAppendAfterCommit = true;
  }

  /** Change the advertised capabilities payload for compatibility tests. */
  setCapabilitiesPayload(payload: unknown): void {
    this.capabilitiesPayload = payload;
  }

  headRevision(scopeId: string, sessionId: string): number {
    return (
      this.streams.get(componentKey([scopeId, sessionId]))?.headRevision ?? 0
    );
  }

  snapshot(): FakeContinuitySnapshot {
    const headRevisions: Record<string, number> = {};
    for (const stream of this.streams.values()) {
      headRevisions[`${stream.scopeId}/${stream.sessionId}`] = stream.headRevision;
    }
    const checkpoints = [...this.storedByKey.values()].sort((left, right) => {
      if (left.checkpoint.scopeId !== right.checkpoint.scopeId) {
        return left.checkpoint.scopeId < right.checkpoint.scopeId ? -1 : 1;
      }
      if (left.checkpoint.sessionId !== right.checkpoint.sessionId) {
        return left.checkpoint.sessionId < right.checkpoint.sessionId ? -1 : 1;
      }
      return left.revision - right.revision;
    });
    const acknowledgments = [...this.acks.values()]
      .map((entry) => entry.ack)
      .sort((left, right) => {
        if (left.scopeId !== right.scopeId) return left.scopeId < right.scopeId ? -1 : 1;
        if (left.sessionId !== right.sessionId) {
          return left.sessionId < right.sessionId ? -1 : 1;
        }
        return left.revision - right.revision;
      });
    const cursors = [...this.cursors.entries()]
      .map(([key, cursor]) => {
        const [scopeId = "", sessionId = "", recipient = ""] = key.split("\u0000");
        return { scopeId, sessionId, recipient, cursor };
      })
      .sort((left, right) => {
        const leftKey = componentKey([left.scopeId, left.sessionId, left.recipient]);
        const rightKey = componentKey([right.scopeId, right.sessionId, right.recipient]);
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      });
    const feedbacks = [...this.feedbacks.values()].sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
    );
    const reviews = [...this.reviews.values()].sort((left, right) =>
      left.reviewId < right.reviewId ? -1 : left.reviewId > right.reviewId ? 1 : 0,
    );
    return cloneJson({
      headRevisions,
      checkpoints,
      acknowledgments,
      cursors,
      feedbacks,
      reviews,
    });
  }

  async capabilities(): Promise<ContinuityCapabilitiesOutcome> {
    const unavailable = this.unavailableCapabilities();
    if (unavailable) return unavailable;
    return { status: "ok", capabilities: continuityCapabilitiesV1() };
  }

  async append(
    request: ContinuityAppendRequest,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>> {
    const pre = this.precheck<ContinuityAppendResult>(request);
    if (pre) return pre;
    const valid = validateContinuityAppendRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    const checkpoint = cloneJson(request.checkpoint);
    if (!this.verify(checkpoint)) {
      return reject(
        "continuity.signature_invalid",
        "checkpoint signature does not bind its actor and scope",
        false,
      );
    }
    if (!this.hasGrant(checkpoint.scopeId, checkpoint.sender)) {
      return reject(
        "continuity.unauthorized",
        "sender lacks a current grant in this scope",
        false,
      );
    }
    if (!this.hasGrant(checkpoint.scopeId, checkpoint.recipient)) {
      return reject(
        "continuity.wrong_recipient",
        "recipient lacks a current grant in this scope",
        false,
      );
    }
    const acceptedAt = this.now();
    if (checkpoint.capture && checkpoint.capture.expiresAt <= acceptedAt) {
      return reject(
        "continuity.capture_expired",
        "optional capture has already expired",
        false,
      );
    }
    const key = continuityDedupeKey(checkpoint);
    const contentHash = continuityCheckpointContentHash(checkpoint);
    const existing = this.acks.get(key);
    if (existing) {
      if (existing.contentHash === contentHash) {
        return {
          status: "ok",
          result: { ack: cloneJson(existing.ack), duplicate: true },
        };
      }
      return reject(
        "continuity.payload_conflict",
        "same append key was already accepted with a different payload",
        false,
        { key },
      );
    }
    const streamKey = componentKey([checkpoint.scopeId, checkpoint.sessionId]);
    const stream = this.streams.get(streamKey);
    const expectedPriorSequence = stream?.headSequence ?? 0;
    if (checkpoint.priorSequence !== expectedPriorSequence) {
      return reject(
        "continuity.sequence_conflict",
        "checkpoint priorSequence does not match the stream head",
        false,
        {
          expectedPriorSequence,
          priorSequence: checkpoint.priorSequence,
        },
      );
    }
    const revision = (stream?.headRevision ?? 0) + 1;
    const ack: ContinuityAppendAck = {
      schema: CONTINUITY_SCHEMA,
      key,
      scopeId: checkpoint.scopeId,
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      sender: checkpoint.sender,
      recipient: checkpoint.recipient,
      sequence: checkpoint.sequence,
      revision,
      contentHash,
      acceptedAt,
    };
    let targetStream = stream;
    if (!targetStream) {
      targetStream = {
        scopeId: checkpoint.scopeId,
        sessionId: checkpoint.sessionId,
        headRevision: 0,
        headSequence: 0,
        checkpoints: [],
      };
      this.streams.set(streamKey, targetStream);
    }
    const stored: FakeStoredCheckpoint = {
      revision,
      key,
      contentHash,
      checkpoint,
    };
    targetStream.checkpoints.push(stored);
    targetStream.headRevision = revision;
    targetStream.headSequence = checkpoint.sequence;
    this.storedByKey.set(key, stored);
    this.acks.set(key, { contentHash, ack: cloneJson(ack) });
    if (this.interruptAppendAfterCommit) {
      this.interruptAppendAfterCommit = false;
      return reject(
        "continuity.interrupted",
        "acknowledgment lost after commit; retry the same key safely",
        true,
        { key, committedRevision: revision },
      );
    }
    return { status: "ok", result: { ack: cloneJson(ack), duplicate: false } };
  }

  async resume(
    request: ContinuityResumeRequest,
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    const pre = this.precheck<ContinuityResumeResult>(request);
    if (pre) return pre;
    const valid = validateContinuityResumeRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.recipient ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.wrong_recipient",
        "caller is not the authorized recipient in this scope",
        false,
      );
    }
    const stream = this.streams.get(
      componentKey([request.scopeId, request.sessionId]),
    );
    const headRevision = stream?.headRevision ?? 0;
    const storedCursor =
      this.cursors.get(
        componentKey([request.scopeId, request.sessionId, request.recipient]),
      ) ?? null;
    const requestCursor = request.cursor ?? null;
    let reason: ContinuityRevalidationReason | undefined;
    if (!requestCursor) {
      reason = "missing_cursor";
    } else if (requestCursor.revision > headRevision) {
      reason = "cursor_ahead";
    } else if (
      request.now < requestCursor.verifiedAt ||
      request.now - requestCursor.verifiedAt > CONTINUITY_CURSOR_MAX_AGE_MS
    ) {
      reason = "stale_cursor";
    }
    const startRevision =
      reason === "missing_cursor" || reason === "cursor_ahead"
        ? 0
        : requestCursor!.revision;
    const visible = stream
      ? stream.checkpoints.filter(
          (entry) =>
            entry.checkpoint.recipient === request.recipient &&
            entry.revision > startRevision,
        )
      : [];
    const max = CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS;
    const truncated = visible.length > max;
    const checkpoints = visible.slice(0, max).map((entry) => {
      const checkpoint = cloneJson(entry.checkpoint);
      if (checkpoint.capture && checkpoint.capture.expiresAt <= request.now) {
        delete checkpoint.capture;
      }
      return checkpoint;
    });
    const unresolvedSettings: string[] = [];
    for (const checkpoint of checkpoints) {
      for (const setting of checkpoint.unresolvedSettings) {
        if (!unresolvedSettings.includes(setting)) unresolvedSettings.push(setting);
      }
    }
    return {
      status: "ok",
      result: {
        schema: CONTINUITY_SCHEMA,
        scopeId: request.scopeId,
        sessionId: request.sessionId,
        recipient: request.recipient,
        headRevision,
        acknowledgedRevision: storedCursor?.revision ?? 0,
        acknowledgedCursor: storedCursor ? cloneJson(storedCursor) : null,
        revalidation: reason
          ? { required: true, reason, bounded: true }
          : { required: false, bounded: false },
        truncated,
        checkpoints,
        unresolvedSettings,
      },
    };
  }

  async acknowledge(
    request: ContinuityAcknowledgeRequest,
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>> {
    const pre = this.precheck<ContinuityAcknowledgeResult>(request);
    if (pre) return pre;
    const valid = validateContinuityAcknowledgeRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.recipient ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.wrong_recipient",
        "caller is not the authorized recipient in this scope",
        false,
      );
    }
    if (!request.delivered) {
      return reject(
        "continuity.not_delivered",
        "a cursor advances only after delivery",
        true,
      );
    }
    const headRevision = this.headRevision(request.scopeId, request.sessionId);
    if (request.revision > headRevision) {
      return reject(
        "continuity.unknown_revision",
        "acknowledged revision is ahead of the stream head",
        false,
        { headRevision },
      );
    }
    const cursorKey = componentKey([
      request.scopeId,
      request.sessionId,
      request.recipient,
    ]);
    const current = this.cursors.get(cursorKey);
    if (current && request.revision <= current.revision) {
      return {
        status: "ok",
        result: {
          schema: CONTINUITY_SCHEMA,
          scopeId: request.scopeId,
          sessionId: request.sessionId,
          recipient: request.recipient,
          revision: current.revision,
          advanced: false,
          cursor: cloneJson(current),
        },
      };
    }
    const cursor: ContinuityCursor = {
      revision: request.revision,
      verifiedAt: request.now,
    };
    this.cursors.set(cursorKey, cursor);
    return {
      status: "ok",
      result: {
        schema: CONTINUITY_SCHEMA,
        scopeId: request.scopeId,
        sessionId: request.sessionId,
        recipient: request.recipient,
        revision: cursor.revision,
        advanced: true,
        cursor: cloneJson(cursor),
      },
    };
  }

  async feedback(
    request: ContinuityFeedbackRequest,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>> {
    const pre = this.precheck<ContinuityFeedbackResult>(request);
    if (pre) return pre;
    const valid = validateContinuityFeedbackRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    const event = cloneJson(request.event);
    if (request.principal !== event.issuer) {
      return reject(
        "continuity.unauthorized",
        "feedback principal must equal issuer",
        false,
      );
    }
    if (!this.hasGrant(event.scopeId, event.issuer)) {
      return reject(
        "continuity.unauthorized",
        "feedback issuer lacks a current grant in this scope",
        false,
      );
    }
    const key = continuityFeedbackKey(event);
    const contentHash = continuityFeedbackContentHash(event);
    const existing = this.feedbacks.get(key);
    if (existing) {
      if (existing.contentHash !== contentHash) {
        return reject(
          "continuity.payload_conflict",
          "same feedback key was already accepted with a different payload",
          false,
          { key },
        );
      }
      return {
        status: "ok",
        result: {
          schema: CONTINUITY_SCHEMA,
          key,
          duplicate: true,
          kind: event.kind,
          reviewOpened: existing.reviewId !== undefined,
          ...(existing.reviewId !== undefined
            ? { reviewId: existing.reviewId }
            : {}),
          standingChanged: false,
        },
      };
    }
    const reviewId =
      event.kind === "outdated" ? `review_${contentHash.slice(0, 16)}` : undefined;
    this.feedbacks.set(key, {
      key,
      contentHash,
      event,
      ...(reviewId !== undefined ? { reviewId } : {}),
    });
    if (reviewId !== undefined) {
      this.reviews.set(reviewId, {
        reviewId,
        key,
        scopeId: event.scopeId,
        target: cloneJson(event.target),
      });
    }
    return {
      status: "ok",
      result: {
        schema: CONTINUITY_SCHEMA,
        key,
        duplicate: false,
        kind: event.kind,
        reviewOpened: reviewId !== undefined,
        ...(reviewId !== undefined ? { reviewId } : {}),
        standingChanged: false,
      },
    };
  }

  async deleteCapture(
    request: ContinuityDeleteCaptureRequest,
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>> {
    const pre = this.precheck<ContinuityDeleteCaptureResult>(request);
    if (pre) return pre;
    const valid = validateContinuityDeleteCaptureRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.sender ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.unauthorized",
        "only the checkpoint sender may delete its optional capture",
        false,
      );
    }
    const key = continuityDedupeKey(request);
    const stored = this.storedByKey.get(key);
    if (!stored) {
      return reject(
        "continuity.unknown_checkpoint",
        "no checkpoint exists for this scope, session, turn and sender",
        false,
      );
    }
    const deleted = stored.checkpoint.capture !== undefined;
    if (deleted) delete stored.checkpoint.capture;
    return {
      status: "ok",
      result: {
        schema: CONTINUITY_SCHEMA,
        scopeId: request.scopeId,
        sessionId: request.sessionId,
        turnId: request.turnId,
        sender: request.sender,
        deleted,
      },
    };
  }

  private unavailableCapabilities(): ContinuityCapabilitiesOutcome | null {
    if (this.daemon === "older-daemon") {
      return negotiateContinuityCapabilities({});
    }
    if (this.capabilitiesPayload !== undefined) {
      return negotiateContinuityCapabilities(this.capabilitiesPayload);
    }
    return null;
  }

  private precheck<T>(request: unknown): ContinuityOutcome<T> | null {
    if (this.daemon === "older-daemon") {
      return {
        status: "unsupported",
        reason: "older_daemon",
        supportedSchema: CONTINUITY_SCHEMA,
      };
    }
    if (this.capabilitiesPayload !== undefined) {
      const capabilities = negotiateContinuityCapabilities(this.capabilitiesPayload);
      if (capabilities.status === "unsupported") {
        return {
          status: "unsupported",
          reason: capabilities.reason,
          supportedSchema: capabilities.supportedSchema,
          ...(capabilities.receivedSchema !== undefined
            ? { receivedSchema: capabilities.receivedSchema }
            : {}),
        };
      }
    }
    if (isJsonObject(request)) {
      const schema = request.schema;
      if (typeof schema === "string" && schema !== CONTINUITY_SCHEMA) {
        return {
          status: "unsupported",
          reason: "schema_mismatch",
          supportedSchema: CONTINUITY_SCHEMA,
          receivedSchema: schema,
        };
      }
    }
    return null;
  }

  private verify(checkpoint: ContinuityCheckpoint): boolean {
    if (this.verifyCheckpoint) return this.verifyCheckpoint(checkpoint);
    const publicKey = this.publicKeys[checkpoint.actor];
    if (typeof publicKey !== "string") return false;
    return verifyContinuityCheckpointSignature(checkpoint, publicKey);
  }
}
