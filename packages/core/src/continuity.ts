/**
 * Wave 54 §6.1 — governed SQLite continuity store + real `ContinuityTransport`.
 *
 * Every operation rides `CortexEngine` so:
 *  - checkpoint payloads, immutable append acknowledgments, per-recipient
 *    cursors, bounded cursor history, feedback records and reviews live in
 *    additive SQLite tables (`continuity_*`) that never disturb pre-W54 tables;
 *  - append uniqueness `(scopeId, sessionId, turnId, issuer)` is enforced at
 *    this governed write path separately from `p54-ack`'s per-recipient
 *    delivery deduplication, while `recipient` stays inside the signed payload
 *    and content hash so a changed recipient under the same key conflicts;
 *  - signatures are verified against the registered actor key, current grants
 *    are checked on every call, and the server clock (`engine.now()`) is the
 *    only time source;
 *  - `resume` is strictly read-only (zero SQLite writes and zero audit rows);
 *  - optional raw capture is off by default (`captureEnabled: false`) and,
 *    when enabled, its signed commitment, consent and TTL are verified and
 *    `deleteCapture` scrubs it while keeping the signature and audit chain.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_SCHEMA,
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
  type ContinuityCapabilities,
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
  type ContinuityTransport,
} from "./continuity-contract.ts";
import type { DatabaseHandle } from "./sqlite.ts";
import type { PrincipalKeypair } from "./types.ts";
import type { CortexEngine } from "./engine.ts";

/** Storage schema marker recorded in `continuity_schema_meta`. */
export const CONTINUITY_STORAGE_SCHEMA = "cortex/continuity-storage@1" as const;

/** Additive SQLite tables for the continuity lifecycle (all `IF NOT EXISTS`). */
export const CONTINUITY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS continuity_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS continuity_grants (
  scope_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (scope_id, principal)
);
CREATE TABLE IF NOT EXISTS continuity_streams (
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  head_revision INTEGER NOT NULL DEFAULT 0,
  head_sequence INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, session_id)
);
CREATE TABLE IF NOT EXISTS continuity_checkpoints (
  key TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  prior_sequence INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  ack_json TEXT NOT NULL,
  capture_present INTEGER NOT NULL DEFAULT 0,
  UNIQUE(scope_id, session_id, revision),
  UNIQUE(scope_id, session_id, sequence),
  UNIQUE(scope_id, session_id, turn_id, sender)
);
CREATE INDEX IF NOT EXISTS idx_continuity_checkpoints_recipient
  ON continuity_checkpoints(scope_id, session_id, recipient, revision);
CREATE INDEX IF NOT EXISTS idx_continuity_checkpoints_scope
  ON continuity_checkpoints(scope_id, revision);
CREATE TABLE IF NOT EXISTS continuity_cursors (
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  revision INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, session_id, recipient)
);
CREATE TABLE IF NOT EXISTS continuity_cursor_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  revision INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_continuity_cursor_history_key
  ON continuity_cursor_history(scope_id, session_id, recipient, id);
CREATE TABLE IF NOT EXISTS continuity_feedbacks (
  key TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  issuer TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  event_json TEXT NOT NULL,
  review_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS continuity_reviews (
  review_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  issuer TEXT NOT NULL,
  target_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/**
 * Idempotently add the continuity tables to an existing database. Purely
 * additive: no existing table/column is altered or dropped, so older readers
 * and binaries keep working against the same store.
 */
export function ensureContinuitySchema(
  db: DatabaseHandle,
  now: () => number = () => Date.now(),
): void {
  db.exec(CONTINUITY_SCHEMA_SQL);
  const existing = db
    .prepare("SELECT value FROM continuity_schema_meta WHERE key = 'schema'")
    .get<{ value: string }>();
  if (existing?.value === CONTINUITY_STORAGE_SCHEMA) return;
  db.prepare(
    "INSERT OR IGNORE INTO continuity_schema_meta (key, value) VALUES (?, ?)",
  ).run("schema", CONTINUITY_STORAGE_SCHEMA);
  db.prepare(
    "INSERT OR IGNORE INTO continuity_schema_meta (key, value) VALUES (?, ?)",
  ).run("schema_created_at", String(now()));
}

/** Per-call authenticated principal binding (supplied by daemon/SDK edges). */
export interface ContinuityCallContext {
  /** Principal proven by the authenticated transport (API key / local identity). */
  authenticatedPrincipal?: string;
}

export interface ContinuityEngineTransportOptions {
  /** Actor public keys for signature verification; defaults to engine registry. */
  publicKeys?: Record<string, string>;
  /** Optional custom verifier seam; takes precedence over public keys. */
  verifyCheckpoint?: (checkpoint: ContinuityCheckpoint) => boolean;
  /** `older-daemon` emulates a daemon without the continuity extension. */
  daemon?: "v1" | "older-daemon";
  /** Capability payload override for compatibility tests. */
  capabilitiesPayload?: unknown;
  /**
   * Optional raw tool-output capture. Disabled by default (`false`): implicit
   * tool capture is never collected, and an appended `capture` is rejected
   * until a deployment explicitly enables it.
   */
  captureEnabled?: boolean;
  /** Bounded revalidation window (default 32, capped at 64). */
  maxRevalidationCheckpoints?: number;
  /** Retained cursor-history rows per `(scope, session, recipient)` (default 64). */
  maxRetainedCursorHistory?: number;
  /** Seed current grants per scope (`{ scopeId: [principal, ...] }`). */
  grants?: Record<string, readonly string[]>;
  /** Optional clock override; defaults to `engine.now()`. */
  now?: () => number;
}

export interface ContinuityEngineCheckpointRow {
  key: string;
  revision: number;
  contentHash: string;
  acceptedAt: number;
  checkpoint: ContinuityCheckpoint;
  ack: ContinuityAppendAck;
}

export interface ContinuityEngineSnapshot {
  headRevisions: Record<string, number>;
  checkpoints: ContinuityEngineCheckpointRow[];
  cursors: Array<{
    scopeId: string;
    sessionId: string;
    recipient: string;
    cursor: ContinuityCursor;
  }>;
  cursorHistory: Array<{
    scopeId: string;
    sessionId: string;
    recipient: string;
    revision: number;
    verifiedAt: number;
    recordedAt: number;
  }>;
  feedbacks: Array<{
    key: string;
    contentHash: string;
    event: ContinuityFeedbackEvent;
    reviewId?: string;
  }>;
  reviews: Array<{
    reviewId: string;
    key: string;
    scopeId: string;
    target: ContinuityFeedbackEvent["target"];
  }>;
  grants: Array<{
    scopeId: string;
    principal: string;
    grantedAt: number;
    revokedAt?: number;
  }>;
}

interface CheckpointRow {
  key: string;
  scope_id: string;
  session_id: string;
  turn_id: string;
  sender: string;
  recipient: string;
  sequence: number;
  prior_sequence: number;
  revision: number;
  content_hash: string;
  accepted_at: number;
  payload_json: string;
  ack_json: string;
  capture_present: number;
}

interface StreamRow {
  scope_id: string;
  session_id: string;
  head_revision: number;
  head_sequence: number;
  updated_at: number;
}

interface CursorRow {
  scope_id: string;
  session_id: string;
  recipient: string;
  revision: number;
  verified_at: number;
  updated_at: number;
}

interface FeedbackRow {
  key: string;
  content_hash: string;
  scope_id: string;
  session_id: string;
  turn_id: string;
  issuer: string;
  kind: string;
  target_json: string;
  event_json: string;
  review_id: string | null;
  created_at: number;
}

interface CursorHistoryRow {
  id: number;
  scope_id: string;
  session_id: string;
  recipient: string;
  revision: number;
  verified_at: number;
  recorded_at: number;
}

interface ReviewRow {
  review_id: string;
  key: string;
  scope_id: string;
  session_id: string;
  turn_id: string;
  issuer: string;
  target_json: string;
  created_at: number;
}

interface GrantRow {
  scope_id: string;
  principal: string;
  granted_at: number;
  revoked_at: number | null;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function unsupportedOutcome<T>(reason: "older_daemon" | "schema_mismatch" | "missing_capability", receivedSchema?: string): ContinuityOutcome<T> {
  return {
    status: "unsupported",
    reason,
    supportedSchema: CONTINUITY_SCHEMA,
    ...(receivedSchema !== undefined ? { receivedSchema } : {}),
  };
}

/**
 * Real SQLite-backed `ContinuityTransport` bound to one `CortexEngine`.
 *
 * The transport also exposes grant/revoke, retention pruning, snapshot and
 * crash-interruption seams used by daemons, SDKs and integration tests.
 */
export class ContinuityEngineTransport implements ContinuityTransport {
  readonly engine: CortexEngine;
  readonly captureEnabled: boolean;
  readonly maxRevalidationCheckpoints: number;
  readonly maxRetainedCursorHistory: number;

  private readonly db: DatabaseHandle;
  private readonly nowFn: () => number;
  private readonly publicKeys: Record<string, string>;
  private readonly verifyCheckpoint?:
    | ((checkpoint: ContinuityCheckpoint) => boolean);
  private readonly daemon: "v1" | "older-daemon";
  private capabilitiesPayload: unknown;
  private interruptAppendAfterCommit = false;

  constructor(
    engine: CortexEngine,
    options: ContinuityEngineTransportOptions = {},
  ) {
    this.engine = engine;
    this.db = engine.db;
    this.nowFn = options.now ?? (() => engine.now());
    this.publicKeys = { ...(options.publicKeys ?? {}) };
    this.verifyCheckpoint = options.verifyCheckpoint;
    this.daemon = options.daemon ?? "v1";
    this.capabilitiesPayload = options.capabilitiesPayload;
    this.captureEnabled = options.captureEnabled === true;
    const rawMax = options.maxRevalidationCheckpoints;
    this.maxRevalidationCheckpoints =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(
            1,
            Math.min(
              CONTINUITY_MAX_REVALIDATION_CHECKPOINTS,
              Math.trunc(rawMax),
            ),
          )
        : CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS;
    const rawHistory = options.maxRetainedCursorHistory;
    this.maxRetainedCursorHistory =
      typeof rawHistory === "number" && Number.isFinite(rawHistory)
        ? Math.max(1, Math.trunc(rawHistory))
        : 64;
    for (const [scopeId, principals] of Object.entries(options.grants ?? {})) {
      for (const principal of principals) this.grant(scopeId, principal);
    }
  }

  // ---- grants / capability seams -----------------------------------------

  grant(scopeId: string, principal: string): void {
    const now = this.nowFn();
    this.engine.writeGateway.run(
      `INSERT INTO continuity_grants (scope_id, principal, granted_at, revoked_at)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(scope_id, principal) DO UPDATE SET revoked_at = NULL`,
      [scopeId, principal, now],
    );
  }

  revoke(scopeId: string, principal: string): void {
    const now = this.nowFn();
    this.engine.writeGateway.transaction(() => {
      const existing = this.engine.writeGateway.get<GrantRow>(
        "SELECT * FROM continuity_grants WHERE scope_id = ? AND principal = ?",
        [scopeId, principal],
      );
      if (existing) {
        this.engine.writeGateway.run(
          "UPDATE continuity_grants SET revoked_at = ? WHERE scope_id = ? AND principal = ?",
          [now, scopeId, principal],
        );
      } else {
        this.engine.writeGateway.run(
          `INSERT INTO continuity_grants (scope_id, principal, granted_at, revoked_at)
           VALUES (?, ?, ?, ?)`,
          [scopeId, principal, now, now],
        );
      }
    });
  }

  hasGrant(scopeId: string, principal: string): boolean {
    const row = this.engine.writeGateway.get<{ principal: string }>(
      `SELECT principal FROM continuity_grants
       WHERE scope_id = ? AND principal = ? AND revoked_at IS NULL`,
      [scopeId, principal],
    );
    return row !== undefined && row !== null;
  }

  listGrants(scopeId?: string): Array<{
    scopeId: string;
    principal: string;
    grantedAt: number;
    revokedAt?: number;
  }> {
    const rows = scopeId
      ? this.engine.writeGateway.all<GrantRow>(
          "SELECT * FROM continuity_grants WHERE scope_id = ? ORDER BY scope_id, principal",
          [scopeId],
        )
      : this.engine.writeGateway.all<GrantRow>(
          "SELECT * FROM continuity_grants ORDER BY scope_id, principal",
        );
    return rows.map((row) => ({
      scopeId: row.scope_id,
      principal: row.principal,
      grantedAt: row.granted_at,
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
    }));
  }

  /** Fail the next committed append response after its durable write. */
  interruptNextAppendAfterCommit(): void {
    this.interruptAppendAfterCommit = true;
  }

  /** Change the advertised capability payload for compatibility tests. */
  setCapabilitiesPayload(payload: unknown): void {
    this.capabilitiesPayload = payload;
  }

  /** Current advertised capabilities (sync, zero SQL — used by `/health`). */
  advertisedCapabilities(): ContinuityCapabilities {
    if (this.capabilitiesPayload !== undefined) {
      const negotiated = negotiateContinuityCapabilities(this.capabilitiesPayload);
      if (negotiated.status === "ok") return negotiated.capabilities;
    }
    return {
      schema: CONTINUITY_SCHEMA,
      events: [...CONTINUITY_EVENT_TYPES],
      capture: this.captureEnabled,
      maxRevalidationCheckpoints: this.maxRevalidationCheckpoints,
    };
  }

  async capabilities(): Promise<ContinuityCapabilitiesOutcome> {
    if (this.daemon === "older-daemon") {
      return negotiateContinuityCapabilities({});
    }
    if (this.capabilitiesPayload !== undefined) {
      return negotiateContinuityCapabilities(this.capabilitiesPayload);
    }
    return { status: "ok", capabilities: this.advertisedCapabilities() };
  }

  // ---- append -------------------------------------------------------------

  async append(
    request: ContinuityAppendRequest,
    context: ContinuityCallContext = {},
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
      );
    }
    if (
      context.authenticatedPrincipal !== undefined &&
      checkpoint.sender !== context.authenticatedPrincipal
    ) {
      return reject(
        "continuity.unauthorized",
        "checkpoint sender does not match the authenticated principal",
      );
    }
    if (!this.hasGrant(checkpoint.scopeId, checkpoint.sender)) {
      return reject(
        "continuity.unauthorized",
        "sender lacks a current grant in this scope",
      );
    }
    if (checkpoint.capture !== undefined && !this.captureEnabled) {
      return reject(
        "continuity.invalid_capture",
        "optional capture is disabled by default",
        false,
        { field: "capture" },
      );
    }
    const serverNow = this.nowFn();
    const key = continuityDedupeKey(checkpoint);
    const contentHash = continuityCheckpointContentHash(checkpoint);
    const existing = this.getCheckpointRow(key);
    // Changed recipient / payload under the same (scope, session, turn, issuer)
    // key conflicts even if the replacement recipient has no grant.
    if (existing && existing.content_hash !== contentHash) {
      return reject(
        "continuity.payload_conflict",
        "same append key was already accepted with a different payload",
        false,
        { key },
      );
    }
    if (!this.hasGrant(checkpoint.scopeId, checkpoint.recipient)) {
      return reject(
        "continuity.wrong_recipient",
        "recipient lacks a current grant in this scope",
      );
    }
    if (
      checkpoint.capture !== undefined &&
      checkpoint.capture.expiresAt <= serverNow
    ) {
      return reject(
        "continuity.capture_expired",
        "optional capture has already expired",
      );
    }
    if (existing) {
      const ack = JSON.parse(existing.ack_json) as ContinuityAppendAck;
      return {
        status: "ok",
        result: { ack: cloneJson(ack), duplicate: true },
      };
    }
    const outcome = this.engine.writeGateway.transaction(
      (): ContinuityOutcome<ContinuityAppendResult> => {
        const inside = this.getCheckpointRow(key);
        if (inside) {
          if (inside.content_hash === contentHash) {
            const ack = JSON.parse(inside.ack_json) as ContinuityAppendAck;
            return {
              status: "ok",
              result: { ack: cloneJson(ack), duplicate: true },
            };
          }
          return reject(
            "continuity.payload_conflict",
            "same append key was already accepted with a different payload",
            false,
            { key },
          );
        }
        const stream = this.getStream(checkpoint.scopeId, checkpoint.sessionId);
        const expectedPriorSequence = stream?.head_sequence ?? 0;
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
        const revision = (stream?.head_revision ?? 0) + 1;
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
          acceptedAt: serverNow,
        };
        this.engine.writeGateway.run(
          `INSERT INTO continuity_streams
             (scope_id, session_id, head_revision, head_sequence, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope_id, session_id) DO UPDATE SET
             head_revision = excluded.head_revision,
             head_sequence = excluded.head_sequence,
             updated_at = excluded.updated_at`,
          [
            checkpoint.scopeId,
            checkpoint.sessionId,
            revision,
            checkpoint.sequence,
            serverNow,
          ],
        );
        this.engine.writeGateway.run(
          `INSERT INTO continuity_checkpoints
             (key, scope_id, session_id, turn_id, sender, recipient,
              sequence, prior_sequence, revision, content_hash, accepted_at,
              payload_json, ack_json, capture_present)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            key,
            checkpoint.scopeId,
            checkpoint.sessionId,
            checkpoint.turnId,
            checkpoint.sender,
            checkpoint.recipient,
            checkpoint.sequence,
            checkpoint.priorSequence,
            revision,
            contentHash,
            serverNow,
            JSON.stringify(checkpoint),
            JSON.stringify(ack),
            checkpoint.capture !== undefined ? 1 : 0,
          ],
        );
        const signer = this.auditSigner(checkpoint.sender);
        if (signer) {
          this.engine.writeGateway.appendAudit(signer, {
            scopeId: checkpoint.scopeId,
            entryType: "continuity.append",
            targetId: key,
            payloadHash: contentHash,
            metadata: {
              sessionId: checkpoint.sessionId,
              turnId: checkpoint.turnId,
              sender: checkpoint.sender,
              recipient: checkpoint.recipient,
              sequence: checkpoint.sequence,
              revision,
            },
            createdAt: serverNow,
          });
        }
        return {
          status: "ok",
          result: { ack: cloneJson(ack), duplicate: false },
        };
      },
    );
    if (
      outcome.status === "ok" &&
      !outcome.result.duplicate &&
      this.interruptAppendAfterCommit
    ) {
      this.interruptAppendAfterCommit = false;
      return reject(
        "continuity.interrupted",
        "acknowledgment lost after commit; retry the same key safely",
        true,
        {
          key: outcome.result.ack.key,
          committedRevision: outcome.result.ack.revision,
        },
      );
    }
    return outcome;
  }

  // ---- resume (strictly read-only) ---------------------------------------

  async resume(
    request: ContinuityResumeRequest,
    context: ContinuityCallContext = {},
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    const pre = this.precheck<ContinuityResumeResult>(request);
    if (pre) return pre;
    const valid = validateContinuityResumeRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.recipient ||
      (context.authenticatedPrincipal !== undefined &&
        context.authenticatedPrincipal !== request.principal) ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.wrong_recipient",
        "caller is not the authorized recipient in this scope",
      );
    }
    const serverNow = this.nowFn();
    const stream = this.getStream(request.scopeId, request.sessionId);
    const headRevision = stream?.head_revision ?? 0;
    const storedCursorRow = this.getCursorRow(
      request.scopeId,
      request.sessionId,
      request.recipient,
    );
    const storedCursor: ContinuityCursor | null = storedCursorRow
      ? {
          revision: storedCursorRow.revision,
          verifiedAt: storedCursorRow.verified_at,
        }
      : null;
    const requestCursor = request.cursor ?? null;
    let reason: ContinuityRevalidationReason | undefined;
    if (!requestCursor) {
      reason = "missing_cursor";
    } else if (requestCursor.revision > headRevision) {
      reason = "cursor_ahead";
    } else if (
      serverNow < requestCursor.verifiedAt ||
      serverNow - requestCursor.verifiedAt > CONTINUITY_CURSOR_MAX_AGE_MS
    ) {
      reason = "stale_cursor";
    }
    const startRevision =
      reason === "missing_cursor" || reason === "cursor_ahead"
        ? 0
        : requestCursor!.revision;
    const max = this.maxRevalidationCheckpoints;
    const rows = this.engine.writeGateway.all<CheckpointRow>(
      `SELECT * FROM continuity_checkpoints
       WHERE scope_id = ? AND session_id = ? AND recipient = ? AND revision > ?
       ORDER BY revision ASC
       LIMIT ?`,
      [request.scopeId, request.sessionId, request.recipient, startRevision, max + 1],
    );
    const truncated = rows.length > max;
    const checkpoints = rows.slice(0, max).map((row) => {
      const checkpoint = JSON.parse(row.payload_json) as ContinuityCheckpoint;
      if (
        checkpoint.capture !== undefined &&
        checkpoint.capture.expiresAt <= serverNow
      ) {
        delete checkpoint.capture;
      }
      return checkpoint;
    });
    const unresolvedSettings: string[] = [];
    for (const checkpoint of checkpoints) {
      for (const setting of checkpoint.unresolvedSettings) {
        if (!unresolvedSettings.includes(setting)) {
          unresolvedSettings.push(setting);
        }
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

  // ---- explicit delivery acknowledgment ----------------------------------

  async acknowledge(
    request: ContinuityAcknowledgeRequest,
    context: ContinuityCallContext = {},
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>> {
    const pre = this.precheck<ContinuityAcknowledgeResult>(request);
    if (pre) return pre;
    const valid = validateContinuityAcknowledgeRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.recipient ||
      (context.authenticatedPrincipal !== undefined &&
        context.authenticatedPrincipal !== request.principal) ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.wrong_recipient",
        "caller is not the authorized recipient in this scope",
      );
    }
    if (!request.delivered) {
      return reject(
        "continuity.not_delivered",
        "a cursor advances only after delivery",
        true,
      );
    }
    const serverNow = this.nowFn();
    const headRevision = this.headRevision(request.scopeId, request.sessionId);
    if (request.revision > headRevision) {
      return reject(
        "continuity.unknown_revision",
        "acknowledged revision is ahead of the stream head",
        false,
        { headRevision },
      );
    }
    const currentRow = this.getCursorRow(
      request.scopeId,
      request.sessionId,
      request.recipient,
    );
    if (currentRow && request.revision <= currentRow.revision) {
      const cursor: ContinuityCursor = {
        revision: currentRow.revision,
        verifiedAt: currentRow.verified_at,
      };
      return {
        status: "ok",
        result: {
          schema: CONTINUITY_SCHEMA,
          scopeId: request.scopeId,
          sessionId: request.sessionId,
          recipient: request.recipient,
          revision: cursor.revision,
          advanced: false,
          cursor,
        },
      };
    }
    const cursor: ContinuityCursor = {
      revision: request.revision,
      verifiedAt: serverNow,
    };
    const outcome = this.engine.writeGateway.transaction(() => {
      this.engine.writeGateway.run(
        `INSERT INTO continuity_cursors
           (scope_id, session_id, recipient, revision, verified_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id, session_id, recipient) DO UPDATE SET
           revision = excluded.revision,
           verified_at = excluded.verified_at,
           updated_at = excluded.updated_at`,
        [
          request.scopeId,
          request.sessionId,
          request.recipient,
          cursor.revision,
          cursor.verifiedAt,
          serverNow,
        ],
      );
      this.engine.writeGateway.run(
        `INSERT INTO continuity_cursor_history
           (scope_id, session_id, recipient, revision, verified_at, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          request.scopeId,
          request.sessionId,
          request.recipient,
          cursor.revision,
          cursor.verifiedAt,
          serverNow,
        ],
      );
      this.pruneCursorHistoryRows(
        request.scopeId,
        request.sessionId,
        request.recipient,
        this.maxRetainedCursorHistory,
      );
      const signer = this.auditSigner(request.recipient);
      if (signer) {
        this.engine.writeGateway.appendAudit(signer, {
          scopeId: request.scopeId,
          entryType: "continuity.ack",
          targetId: `${request.scopeId}:${request.sessionId}:${request.recipient}`,
          payloadHash: sha256Hex(
            canonicalize({
              scopeId: request.scopeId,
              sessionId: request.sessionId,
              recipient: request.recipient,
              revision: cursor.revision,
              verifiedAt: cursor.verifiedAt,
            }),
          ),
          metadata: {
            sessionId: request.sessionId,
            recipient: request.recipient,
            revision: cursor.revision,
          },
          createdAt: serverNow,
        });
      }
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
      } as ContinuityOutcome<ContinuityAcknowledgeResult>;
    });
    return outcome;
  }

  // ---- feedback -----------------------------------------------------------

  async feedback(
    request: ContinuityFeedbackRequest,
    context: ContinuityCallContext = {},
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>> {
    const pre = this.precheck<ContinuityFeedbackResult>(request);
    if (pre) return pre;
    const valid = validateContinuityFeedbackRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    const event = cloneJson(request.event);
    if (
      (context.authenticatedPrincipal !== undefined &&
        context.authenticatedPrincipal !== request.principal) ||
      request.principal !== event.issuer
    ) {
      return reject(
        "continuity.unauthorized",
        "feedback principal must equal issuer",
      );
    }
    if (!this.hasGrant(event.scopeId, event.issuer)) {
      return reject(
        "continuity.unauthorized",
        "feedback issuer lacks a current grant in this scope",
      );
    }
    const key = continuityFeedbackKey(event);
    const contentHash = continuityFeedbackContentHash(event);
    const existing = this.getFeedbackRow(key);
    if (existing) {
      if (existing.content_hash !== contentHash) {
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
          reviewOpened: existing.review_id !== null,
          ...(existing.review_id !== null ? { reviewId: existing.review_id } : {}),
          standingChanged: false,
        },
      };
    }
    const serverNow = this.nowFn();
    const reviewId =
      event.kind === "outdated"
        ? `review_${contentHash.slice(0, 16)}`
        : undefined;
    const outcome = this.engine.writeGateway.transaction(
      (): ContinuityOutcome<ContinuityFeedbackResult> => {
        const inside = this.getFeedbackRow(key);
        if (inside) {
          if (inside.content_hash === contentHash) {
            return {
              status: "ok",
              result: {
                schema: CONTINUITY_SCHEMA,
                key,
                duplicate: true,
                kind: event.kind,
                reviewOpened: inside.review_id !== null,
                ...(inside.review_id !== null
                  ? { reviewId: inside.review_id }
                  : {}),
                standingChanged: false,
              },
            };
          }
          return reject(
            "continuity.payload_conflict",
            "same feedback key was already accepted with a different payload",
            false,
            { key },
          );
        }
        this.engine.writeGateway.run(
          `INSERT INTO continuity_feedbacks
             (key, content_hash, scope_id, session_id, turn_id, issuer, kind,
              target_json, event_json, review_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            key,
            contentHash,
            event.scopeId,
            event.sessionId,
            event.turnId,
            event.issuer,
            event.kind,
            JSON.stringify(event.target),
            JSON.stringify(event),
            reviewId ?? null,
            serverNow,
          ],
        );
        if (reviewId !== undefined) {
          const existingReview = this.getReviewRow(reviewId);
          if (!existingReview) {
            this.engine.writeGateway.run(
              `INSERT INTO continuity_reviews
                 (review_id, key, scope_id, session_id, turn_id, issuer, target_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                reviewId,
                key,
                event.scopeId,
                event.sessionId,
                event.turnId,
                event.issuer,
                JSON.stringify(event.target),
                serverNow,
              ],
            );
          }
        }
        const signer = this.auditSigner(event.issuer);
        if (signer) {
          this.engine.writeGateway.appendAudit(signer, {
            scopeId: event.scopeId,
            entryType: "continuity.feedback",
            targetId: key,
            payloadHash: contentHash,
            metadata: {
              sessionId: event.sessionId,
              turnId: event.turnId,
              issuer: event.issuer,
              kind: event.kind,
              ...(reviewId !== undefined ? { reviewId } : {}),
            },
            createdAt: serverNow,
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
      },
    );
    return outcome;
  }

  // ---- capture scrub ------------------------------------------------------

  async deleteCapture(
    request: ContinuityDeleteCaptureRequest,
    context: ContinuityCallContext = {},
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>> {
    const pre = this.precheck<ContinuityDeleteCaptureResult>(request);
    if (pre) return pre;
    const valid = validateContinuityDeleteCaptureRequest(request);
    if (!valid.ok) {
      return reject(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      request.principal !== request.sender ||
      (context.authenticatedPrincipal !== undefined &&
        context.authenticatedPrincipal !== request.principal) ||
      !this.hasGrant(request.scopeId, request.principal)
    ) {
      return reject(
        "continuity.unauthorized",
        "only the checkpoint sender may delete its optional capture",
      );
    }
    const key = continuityDedupeKey(request);
    const existing = this.getCheckpointRow(key);
    if (!existing) {
      return reject(
        "continuity.unknown_checkpoint",
        "no checkpoint exists for this scope, session, turn and sender",
      );
    }
    const serverNow = this.nowFn();
    const deleted = existing.capture_present === 1;
    if (deleted) {
      this.engine.writeGateway.transaction(() => {
        const checkpoint = JSON.parse(
          existing.payload_json,
        ) as ContinuityCheckpoint;
        if (checkpoint.capture !== undefined) delete checkpoint.capture;
        this.engine.writeGateway.run(
          "UPDATE continuity_checkpoints SET payload_json = ?, capture_present = 0 WHERE key = ?",
          [JSON.stringify(checkpoint), key],
        );
        const signer = this.auditSigner(request.sender);
        if (signer) {
          this.engine.writeGateway.appendAudit(signer, {
            scopeId: request.scopeId,
            entryType: "continuity.delete_capture",
            targetId: key,
            payloadHash: sha256Hex(
              canonicalize({
                key,
                contentHash: existing.content_hash,
                deleted: true,
              }),
            ),
            metadata: {
              sessionId: request.sessionId,
              turnId: request.turnId,
              sender: request.sender,
            },
            createdAt: serverNow,
          });
        }
      });
    }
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

  // ---- retention / introspection -----------------------------------------

  /**
   * Bound retained cursor history per `(scope, session, recipient)` (or all
   * matching groups). Pruning history never touches permanent checkpoints or
   * acknowledgments, so append retry / conflict semantics survive forever.
   */
  pruneCursorHistory(
    scopeId?: string,
    sessionId?: string,
    recipient?: string,
    keep: number = this.maxRetainedCursorHistory,
  ): number {
    const boundedKeep = Math.max(0, Math.trunc(keep));
    if (scopeId !== undefined && sessionId !== undefined && recipient !== undefined) {
      return this.pruneCursorHistoryRows(
        scopeId,
        sessionId,
        recipient,
        boundedKeep,
      );
    }
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (scopeId !== undefined) {
      clauses.push("scope_id = ?");
      params.push(scopeId);
    }
    if (sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(sessionId);
    }
    if (recipient !== undefined) {
      clauses.push("recipient = ?");
      params.push(recipient);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const groups = this.engine.writeGateway.all<{
      scope_id: string;
      session_id: string;
      recipient: string;
    }>(
      `SELECT DISTINCT scope_id, session_id, recipient
       FROM continuity_cursor_history ${where}
       ORDER BY scope_id, session_id, recipient`,
      params,
    );
    let pruned = 0;
    this.engine.writeGateway.transaction(() => {
      for (const group of groups) {
        pruned += this.pruneCursorHistoryRows(
          group.scope_id,
          group.session_id,
          group.recipient,
          boundedKeep,
        );
      }
    });
    return pruned;
  }

  private pruneCursorHistoryRows(
    scopeId: string,
    sessionId: string,
    recipient: string,
    keep: number,
  ): number {
    const result = this.engine.writeGateway.run(
      `DELETE FROM continuity_cursor_history
       WHERE scope_id = ? AND session_id = ? AND recipient = ?
         AND id NOT IN (
           SELECT id FROM continuity_cursor_history
           WHERE scope_id = ? AND session_id = ? AND recipient = ?
           ORDER BY id DESC LIMIT ?
         )`,
      [
        scopeId,
        sessionId,
        recipient,
        scopeId,
        sessionId,
        recipient,
        keep,
      ],
    );
    return Number(result.changes);
  }

  headRevision(scopeId: string, sessionId: string): number {
    return this.getStream(scopeId, sessionId)?.head_revision ?? 0;
  }

  cursorHistoryCount(
    scopeId: string,
    sessionId: string,
    recipient: string,
  ): number {
    const row = this.engine.writeGateway.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM continuity_cursor_history
       WHERE scope_id = ? AND session_id = ? AND recipient = ?`,
      [scopeId, sessionId, recipient],
    );
    return Number(row?.n ?? 0);
  }

  snapshot(): ContinuityEngineSnapshot {
    const headRevisions: Record<string, number> = {};
    for (const stream of this.engine.writeGateway.all<StreamRow>(
      "SELECT * FROM continuity_streams ORDER BY scope_id, session_id",
    )) {
      headRevisions[`${stream.scope_id}/${stream.session_id}`] =
        stream.head_revision;
    }
    const checkpoints = this.engine.writeGateway
      .all<CheckpointRow>(
        "SELECT * FROM continuity_checkpoints ORDER BY scope_id, session_id, revision",
      )
      .map((row) => ({
        key: row.key,
        revision: row.revision,
        contentHash: row.content_hash,
        acceptedAt: row.accepted_at,
        checkpoint: JSON.parse(row.payload_json) as ContinuityCheckpoint,
        ack: JSON.parse(row.ack_json) as ContinuityAppendAck,
      }));
    const cursors = this.engine.writeGateway
      .all<CursorRow>(
        "SELECT * FROM continuity_cursors ORDER BY scope_id, session_id, recipient",
      )
      .map((row) => ({
        scopeId: row.scope_id,
        sessionId: row.session_id,
        recipient: row.recipient,
        cursor: { revision: row.revision, verifiedAt: row.verified_at },
      }));
    const cursorHistory = this.engine.writeGateway
      .all<CursorHistoryRow>(
        "SELECT * FROM continuity_cursor_history ORDER BY id ASC",
      )
      .map((row) => ({
        scopeId: row.scope_id,
        sessionId: row.session_id,
        recipient: row.recipient,
        revision: row.revision,
        verifiedAt: row.verified_at,
        recordedAt: row.recorded_at,
      }));
    const feedbacks = this.engine.writeGateway
      .all<FeedbackRow>(
        "SELECT * FROM continuity_feedbacks ORDER BY key ASC",
      )
      .map((row) => ({
        key: row.key,
        contentHash: row.content_hash,
        event: JSON.parse(row.event_json) as ContinuityFeedbackEvent,
        ...(row.review_id !== null ? { reviewId: row.review_id } : {}),
      }));
    const reviews = this.engine.writeGateway
      .all<ReviewRow>(
        "SELECT * FROM continuity_reviews ORDER BY review_id ASC",
      )
      .map((row) => ({
        reviewId: row.review_id,
        key: row.key,
        scopeId: row.scope_id,
        target: JSON.parse(
          row.target_json,
        ) as ContinuityFeedbackEvent["target"],
      }));
    return cloneJson({
      headRevisions,
      checkpoints,
      cursors,
      cursorHistory,
      feedbacks,
      reviews,
      grants: this.listGrants(),
    });
  }

  // ---- internal helpers ---------------------------------------------------

  private precheck<T>(request: unknown): ContinuityOutcome<T> | null {
    if (this.daemon === "older-daemon") {
      return unsupportedOutcome<T>("older_daemon");
    }
    if (this.capabilitiesPayload !== undefined) {
      const capabilities = negotiateContinuityCapabilities(
        this.capabilitiesPayload,
      );
      if (capabilities.status === "unsupported") {
        return unsupportedOutcome<T>(
          capabilities.reason,
          capabilities.receivedSchema,
        );
      }
    }
    if (isJsonObject(request)) {
      const schema = request.schema;
      if (typeof schema === "string" && schema !== CONTINUITY_SCHEMA) {
        return unsupportedOutcome<T>("schema_mismatch", schema);
      }
    }
    return null;
  }

  private verify(checkpoint: ContinuityCheckpoint): boolean {
    if (this.verifyCheckpoint) return this.verifyCheckpoint(checkpoint);
    const publicKey =
      this.publicKeys[checkpoint.actor] ??
      this.engine.getPrincipal(checkpoint.actor)?.publicKeyPem;
    if (typeof publicKey !== "string") return false;
    return verifyContinuityCheckpointSignature(checkpoint, publicKey);
  }

  private auditSigner(principalId: string): PrincipalKeypair | undefined {
    const direct = this.engine.getPrincipal(principalId);
    if (direct) return direct;
    const principals = this.engine.writeGateway.listPrincipals();
    return principals[0];
  }

  private getCheckpointRow(key: string): CheckpointRow | undefined {
    return (
      this.engine.writeGateway.get<CheckpointRow>(
        "SELECT * FROM continuity_checkpoints WHERE key = ?",
        [key],
      ) ?? undefined
    );
  }

  private getStream(scopeId: string, sessionId: string): StreamRow | undefined {
    return (
      this.engine.writeGateway.get<StreamRow>(
        "SELECT * FROM continuity_streams WHERE scope_id = ? AND session_id = ?",
        [scopeId, sessionId],
      ) ?? undefined
    );
  }

  private getCursorRow(
    scopeId: string,
    sessionId: string,
    recipient: string,
  ): CursorRow | undefined {
    return (
      this.engine.writeGateway.get<CursorRow>(
        `SELECT * FROM continuity_cursors
         WHERE scope_id = ? AND session_id = ? AND recipient = ?`,
        [scopeId, sessionId, recipient],
      ) ?? undefined
    );
  }

  private getFeedbackRow(key: string): FeedbackRow | undefined {
    return (
      this.engine.writeGateway.get<FeedbackRow>(
        "SELECT * FROM continuity_feedbacks WHERE key = ?",
        [key],
      ) ?? undefined
    );
  }

  private getReviewRow(reviewId: string): ReviewRow | undefined {
    return (
      this.engine.writeGateway.get<ReviewRow>(
        "SELECT * FROM continuity_reviews WHERE review_id = ?",
        [reviewId],
      ) ?? undefined
    );
  }
}

/** Create a real engine-backed continuity transport. */
export function createContinuityTransport(
  engine: CortexEngine,
  options: ContinuityEngineTransportOptions = {},
): ContinuityEngineTransport {
  return new ContinuityEngineTransport(engine, options);
}
