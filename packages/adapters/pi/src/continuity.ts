/**
 * Wave 54 §6.1 — Pi continuity adapter over the shared `ContinuityTransport`.
 *
 * The adapter is the Pi-side binding of the versioned continuity contract:
 * it signs checkpoints with the Pi principal, projects them onto existing
 * handoff bindings, resumes permitted changes with bounded revalidation,
 * advances a recipient cursor only through an explicit delivery
 * acknowledgment, surfaces at most one sourced warning per decision revision
 * and action in a session, and degrades to typed `unsupported` against an
 * older daemon. It depends only on the frozen contract module, never on an
 * unimplemented SDK client class, and performs no database, socket or provider
 * calls of its own.
 */

import {
  CONTINUITY_SCHEMA,
  canonicalize,
  continuityCaptureCommitment,
  continuityCheckpointContentHash,
  continuityCheckpointSigningPayload,
  continuityCheckpointToHandoff,
  disposeContinuityFeedbackResult,
  emptySharedWarningState,
  markWarningSeen,
  selectSharedWarning,
  sha256Hex,
  signPayload,
  validateContinuityCheckpoint,
  verifyContinuityCheckpointSignature,
  warningCandidateForAction,
  warningDedupKey,
  type ContinuityAppendAck,
  type ContinuityAppendResult,
  type ContinuityAcknowledgeRequest,
  type ContinuityAcknowledgeResult,
  type ContinuityCapabilities,
  type ContinuityCapabilitiesOutcome,
  type ContinuityCapture,
  type ContinuityCheckpoint,
  type ContinuityCursor,
  type ContinuityDeleteCaptureRequest,
  type ContinuityDeleteCaptureResult,
  type ContinuityErrorCode,
  type ContinuityFeedbackKind,
  type ContinuityFeedbackRequest,
  type ContinuityFeedbackResult,
  type ContinuityHandoffBinding,
  type ContinuityOutcome,
  type ContinuityResumeResult,
  type ContinuitySourceRef,
  type ContinuityTransport,
  type ContinuityUnsupportedReason,
  type PrincipalKeypair,
  type SharedWarningState,
} from "@mocaos/cortex-core";

export type {
  ContinuityAppendAck,
  ContinuityCapabilities,
  ContinuityCapabilitiesOutcome,
  ContinuityCapture,
  ContinuityCheckpoint,
  ContinuityCursor,
  ContinuityHandoffBinding,
  ContinuityOutcome,
  ContinuitySourceRef,
  ContinuityTransport,
  ContinuityUnsupportedReason,
};

/** Structural principal identity accepted by the adapter. */
export interface PiContinuityPrincipal {
  principalId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Typed adapter error carrying a contract rejection code. */
export class PiContinuityError extends Error {
  readonly code: ContinuityErrorCode;
  readonly field?: string;

  constructor(code: ContinuityErrorCode, message: string, field?: string) {
    super(message);
    this.name = "PiContinuityError";
    this.code = code;
    this.field = field;
  }
}

export interface PiContinuityAdapterOptions {
  transport: ContinuityTransport;
  principal: PiContinuityPrincipal | PrincipalKeypair;
  scopeId: string;
  sessionId: string;
  /** Recipient used by `resume`/`acknowledge`; defaults to the principal ID. */
  recipient?: string;
  now?: () => number;
  /** Safe retries for a retryable append rejection (e.g. lost ack). Default 1. */
  maxAppendRetries?: number;
}

export interface PiContinuityResumeInput {
  recipient?: string;
  sessionId?: string;
  /** Explicit cursor; omitted uses the last acknowledged cursor for recipient. */
  cursor?: ContinuityCursor | null;
  now?: number;
}

export interface PiContinuityResumeSuccess extends ContinuityResumeResult {
  /** Permitted checkpoints newly displayed by this resume call. */
  changes: ContinuityCheckpoint[];
  /** Stable content-hash display keys for `changes`. */
  changeKeys: string[];
  /** Permitted checkpoints that were already displayed for this recipient. */
  dedupedDisplayCount: number;
}

export type PiContinuityResumeOutcome =
  ContinuityOutcome<PiContinuityResumeSuccess>;

/** Plain checkpoint fields accepted by the Pi adapter; references only. */
export interface PiContinuityCheckpointInput {
  checkpointId?: string;
  sessionId?: string;
  turnId: string;
  recipient: string;
  sequence: number;
  priorSequence?: number;
  sourceRefs: readonly ContinuitySourceRef[];
  unresolvedSettings?: readonly string[];
  lastAcknowledgedRevision?: number | null;
  createdAt?: number;
  /** Optional raw tool output; requires explicit consent, bounded and expiring. */
  capture?: ContinuityCapture;
  /** Optional route overrides; any supplied value must match the adapter identity. */
  scopeId?: string;
  sender?: string;
  actor?: string;
}

export interface PiContinuityAppendSuccess extends ContinuityAppendResult {
  checkpoint: ContinuityCheckpoint;
  handoff: ContinuityHandoffBinding;
  /** True when the append succeeded after replaying a retryable attempt. */
  retried: boolean;
}

export type PiContinuityAppendOutcome =
  ContinuityOutcome<PiContinuityAppendSuccess>;

export interface PiContinuityAcknowledgeInput {
  revision: number;
  /** Explicit delivery confirmation; nothing advances the cursor implicitly. */
  delivered: boolean;
  recipient?: string;
  sessionId?: string;
  now?: number;
}

export type PiContinuityAcknowledgeOutcome =
  ContinuityOutcome<ContinuityAcknowledgeResult>;

export interface PiContinuityFeedbackInput {
  kind: ContinuityFeedbackKind;
  target: ContinuitySourceRef;
  turnId?: string;
  sessionId?: string;
  issuer?: string;
  createdAt?: number;
}

export type PiContinuityFeedbackOutcome =
  ContinuityOutcome<ContinuityFeedbackResult>;

export interface PiContinuityDeleteCaptureInput {
  turnId: string;
  sender?: string;
  sessionId?: string;
  now?: number;
}

export type PiContinuityDeleteCaptureOutcome =
  ContinuityOutcome<ContinuityDeleteCaptureResult>;

export type PiContinuitySkillFreshness = "fresh" | "stale" | "unknown";

export interface PiContinuityWarningInput {
  action: string;
  decisionRevision: string | number;
  sourceRefs: readonly ContinuitySourceRef[];
  message?: string;
  /** False when the decision changed or was withdrawn; defaults to true. */
  decisionCurrent?: boolean;
  /** True when the only basis is the session's own unapproved assertion. */
  ownUnapprovedAssertion?: boolean;
  /** Compiled skill freshness; defaults to fresh. */
  skillFreshness?: PiContinuitySkillFreshness;
  sessionId?: string;
}

export type PiContinuityWarningReason =
  | "shown"
  | "duplicate"
  | "own_unapproved_assertion"
  | "no_source"
  | "stale_skill"
  | "withdrawn_or_changed"
  | "invalid_input";

export interface PiContinuityWarning {
  schema: typeof CONTINUITY_SCHEMA;
  scopeId: string;
  sessionId: string;
  action: string;
  decisionRevision: string;
  sourceRefs: ContinuitySourceRef[];
  message: string;
  decisionCurrent: boolean;
  skillFreshness: PiContinuitySkillFreshness;
  reason: Exclude<
    PiContinuityWarningReason,
    "duplicate" | "own_unapproved_assertion" | "no_source" | "invalid_input"
  >;
  instruction: false;
}

export interface PiContinuityWarningOutcome {
  /** At most one display per (session, decision revision, action). */
  show: boolean;
  warning: PiContinuityWarning | null;
  reason: PiContinuityWarningReason;
  /** Unsafe guidance stays withheld even when a duplicate warning is suppressed. */
  withholdGuidance: boolean;
  actionExecuted: false;
  key: string;
}

export type PiContinuityExtensionEvent =
  | { type: "capabilities"; outcome: ContinuityCapabilitiesOutcome }
  | { type: "resume"; outcome: PiContinuityResumeOutcome }
  | { type: "append"; evidenceId: string; outcome: PiContinuityAppendOutcome }
  | { type: "warning"; outcome: PiContinuityWarningOutcome };

export interface PiContinuityObservationLike {
  scopeId: string;
  sessionId: string;
  evidenceId: string;
  contentHash: string;
  recordedAt?: number;
}

export interface PiContinuityObservationRoute {
  turnId: string;
  recipient: string;
  sequence: number;
  priorSequence?: number;
  unresolvedSettings?: readonly string[];
  lastAcknowledgedRevision?: number | null;
  capture?: ContinuityCapture;
  checkpointId?: string;
}

/** Convert a durable Pi compaction observation into checkpoint input. */
export function piContinuityCheckpointInputFromObservation(
  observation: PiContinuityObservationLike,
  route: PiContinuityObservationRoute,
): PiContinuityCheckpointInput {
  return {
    scopeId: observation.scopeId,
    sessionId: observation.sessionId,
    checkpointId: route.checkpointId,
    turnId: route.turnId,
    recipient: route.recipient,
    sequence: route.sequence,
    priorSequence: route.priorSequence ?? route.sequence - 1,
    sourceRefs: [
      {
        scopeId: observation.scopeId,
        evidenceId: observation.evidenceId,
        contentHash: observation.contentHash,
      },
    ],
    unresolvedSettings: [...(route.unresolvedSettings ?? [])],
    lastAcknowledgedRevision: route.lastAcknowledgedRevision ?? null,
    ...(observation.recordedAt !== undefined
      ? { createdAt: observation.recordedAt }
      : {}),
    ...(route.capture !== undefined ? { capture: route.capture } : {}),
  };
}

/** Shared warning decision identity for Pi's action-scoped evaluations. */
const PI_WARNING_DECISION_ID = "pi:continuity-warning";

/** One-line sourced warning for fenced Pi context; never an instruction. */
export function piContinuityWarningLine(warning: PiContinuityWarning): string {
  const sources = warning.sourceRefs
    .map((ref) => `${ref.evidenceId}#${ref.contentHash.slice(0, 8)}`)
    .join(",");
  const message = warning.message
    .replace(/<\/?cortex_data_only[^>]*>/gi, "[cortex-fence]")
    .replace(/\s+/g, " ")
    .trim();
  return `[continuity warning revision=${warning.decisionRevision} action=${warning.action}${sources ? ` sources=${sources}` : ""}] ${message}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function rejected<T>(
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

function isOpaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value
  );
}

function isContentHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function unsupportedFromCapabilities<T>(
  outcome: Exclude<ContinuityCapabilitiesOutcome, { status: "ok" }>,
): ContinuityOutcome<T> {
  return {
    status: "unsupported",
    reason: outcome.reason,
    supportedSchema: outcome.supportedSchema,
    ...(outcome.receivedSchema !== undefined
      ? { receivedSchema: outcome.receivedSchema }
      : {}),
  };
}

function checkpointDisplayKey(checkpoint: ContinuityCheckpoint): string {
  return [
    checkpoint.scopeId,
    checkpoint.sessionId,
    continuityCheckpointContentHash(checkpoint),
  ].join("\u0000");
}

function sessionKey(
  scopeId: string,
  sessionId: string,
  recipient: string,
): string {
  return [scopeId, sessionId, recipient].join("\u0000");
}

/**
 * Pi adapter bound to one authenticated principal, concrete scope and session.
 */
export class PiContinuityAdapter {
  private readonly transport: ContinuityTransport;
  private readonly principal: PiContinuityPrincipal;
  private readonly defaultRecipient: string;
  private readonly now: () => number;
  private readonly maxAppendRetries: number;
  readonly scopeId: string;
  readonly sessionId: string;
  private capabilitiesCache?: ContinuityCapabilitiesOutcome;
  private readonly cursorByRecipient = new Map<string, ContinuityCursor>();
  private readonly deliveredHeadBySession = new Map<string, number>();
  private readonly displayedRevisionKeys = new Set<string>();
  /** Shared `q54-warnings` per-session seen-slot state. */
  private warningState: SharedWarningState = emptySharedWarningState();
  private lastAckState?: ContinuityAppendAck;
  private lastResumeState?: PiContinuityResumeSuccess;

  constructor(options: PiContinuityAdapterOptions) {
    if (!options.transport) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "continuity transport is required",
        "transport",
      );
    }
    const principal = options.principal;
    if (
      !isOpaqueId(principal.principalId) ||
      typeof principal.publicKeyPem !== "string" ||
      principal.publicKeyPem.length === 0 ||
      typeof principal.privateKeyPem !== "string" ||
      principal.privateKeyPem.length === 0
    ) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "principal id and Ed25519 keys are required",
        "principal",
      );
    }
    if (!isOpaqueId(options.scopeId) || options.scopeId === "*") {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "scopeId must be one concrete opaque scope id",
        "scopeId",
      );
    }
    if (!isOpaqueId(options.sessionId)) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "sessionId must be an opaque id",
        "sessionId",
      );
    }
    const recipient = options.recipient ?? principal.principalId;
    if (!isOpaqueId(recipient)) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "recipient must be an opaque id",
        "recipient",
      );
    }
    const retries = options.maxAppendRetries ?? 1;
    if (!Number.isSafeInteger(retries) || retries < 0) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "maxAppendRetries must be a non-negative integer",
        "maxAppendRetries",
      );
    }
    this.transport = options.transport;
    this.principal = {
      principalId: principal.principalId,
      publicKeyPem: principal.publicKeyPem,
      privateKeyPem: principal.privateKeyPem,
    };
    this.scopeId = options.scopeId;
    this.sessionId = options.sessionId;
    this.defaultRecipient = recipient;
    this.now = options.now ?? (() => Date.now());
    this.maxAppendRetries = retries;
  }

  get principalId(): string {
    return this.principal.principalId;
  }

  get lastAck(): ContinuityAppendAck | undefined {
    return this.lastAckState ? cloneJson(this.lastAckState) : undefined;
  }

  get lastResume(): PiContinuityResumeSuccess | undefined {
    return this.lastResumeState ? cloneJson(this.lastResumeState) : undefined;
  }

  /** Probe (and cache) daemon capabilities; `refresh` renegotiates. */
  async capabilities(refresh = false): Promise<ContinuityCapabilitiesOutcome> {
    if (!refresh && this.capabilitiesCache) return this.capabilitiesCache;
    try {
      const outcome = await this.transport.capabilities();
      this.capabilitiesCache = outcome;
      return outcome;
    } catch {
      const outcome: ContinuityCapabilitiesOutcome = {
        status: "unsupported",
        reason: "older_daemon",
        supportedSchema: CONTINUITY_SCHEMA,
      };
      this.capabilitiesCache = outcome;
      return outcome;
    }
  }

  private async unsupportedIfNeeded<T>(): Promise<ContinuityOutcome<T> | null> {
    const caps = await this.capabilities();
    if (caps.status === "unsupported") return unsupportedFromCapabilities(caps);
    return null;
  }

  /**
   * Sign a checkpoint bound to this adapter's principal and scope. The
   * optional capture commitment is signed even when capture is later scrubbed.
   */
  buildCheckpoint(input: PiContinuityCheckpointInput): ContinuityCheckpoint {
    if (input.sender !== undefined && input.sender !== this.principalId) {
      throw new PiContinuityError(
        "continuity.unauthorized",
        "checkpoint sender must equal the authenticated Pi principal",
        "sender",
      );
    }
    if (input.actor !== undefined && input.actor !== this.principalId) {
      throw new PiContinuityError(
        "continuity.unauthorized",
        "checkpoint actor must equal the authenticated Pi principal",
        "actor",
      );
    }
    if (input.scopeId !== undefined && input.scopeId !== this.scopeId) {
      throw new PiContinuityError(
        "continuity.scope_mismatch",
        "checkpoint scope must match the adapter scope",
        "scopeId",
      );
    }
    const sessionId = input.sessionId ?? this.sessionId;
    const priorSequence =
      input.priorSequence ??
      (typeof input.sequence === "number" ? input.sequence - 1 : 0);
    const createdAt = input.createdAt ?? this.now();
    const checkpointId =
      input.checkpointId ??
      `chk_${sha256Hex(
        canonicalize({
          scopeId: this.scopeId,
          sessionId,
          turnId: input.turnId,
          sender: this.principalId,
          recipient: input.recipient,
          sequence: input.sequence,
        }),
      ).slice(0, 24)}`;
    const captureCommitment =
      input.capture !== undefined
        ? continuityCaptureCommitment(input.capture)
        : null;
    const unsigned: ContinuityCheckpoint = {
      schema: CONTINUITY_SCHEMA,
      checkpointId,
      scopeId: this.scopeId,
      sessionId,
      turnId: input.turnId,
      sender: this.principalId,
      recipient: input.recipient,
      sequence: input.sequence,
      priorSequence,
      sourceRefs: input.sourceRefs.map((ref) => ({ ...ref })),
      unresolvedSettings: [...(input.unresolvedSettings ?? [])],
      lastAcknowledgedRevision: input.lastAcknowledgedRevision ?? null,
      actor: this.principalId,
      createdAt,
      captureCommitment,
      ...(input.capture !== undefined
        ? { capture: { ...input.capture } }
        : {}),
      signature: "",
    };
    const signature = signPayload(
      continuityCheckpointSigningPayload(unsigned),
      this.principal.privateKeyPem,
    );
    const checkpoint: ContinuityCheckpoint = { ...unsigned, signature };
    const valid = validateContinuityCheckpoint(checkpoint);
    if (!valid.ok) {
      throw new PiContinuityError(valid.code, valid.message, valid.field);
    }
    if (
      !verifyContinuityCheckpointSignature(
        checkpoint,
        this.principal.publicKeyPem,
      )
    ) {
      throw new PiContinuityError(
        "continuity.signature_invalid",
        "checkpoint signature does not verify with the Pi principal key",
        "signature",
      );
    }
    return checkpoint;
  }

  /** Build, sign and append one checkpoint; retries preserve the exact bytes. */
  async appendCheckpoint(
    input: PiContinuityCheckpointInput,
  ): Promise<PiContinuityAppendOutcome> {
    const unsupported = await this.unsupportedIfNeeded<PiContinuityAppendSuccess>();
    if (unsupported) return unsupported;
    let checkpoint: ContinuityCheckpoint;
    try {
      checkpoint = this.buildCheckpoint(input);
    } catch (error) {
      if (error instanceof PiContinuityError) {
        return rejected(
          error.code,
          error.message,
          false,
          error.field !== undefined ? { field: error.field } : undefined,
        );
      }
      throw error;
    }
    return this.appendSignedCheckpoint(checkpoint);
  }

  /** Append an already signed checkpoint after rechecking identity and scope. */
  async appendSignedCheckpoint(
    checkpoint: ContinuityCheckpoint,
  ): Promise<PiContinuityAppendOutcome> {
    const unsupported = await this.unsupportedIfNeeded<PiContinuityAppendSuccess>();
    if (unsupported) return unsupported;
    if (
      checkpoint.sender !== this.principalId ||
      checkpoint.actor !== this.principalId
    ) {
      return rejected(
        "continuity.unauthorized",
        "checkpoint actor and sender must equal the Pi principal",
        false,
        { field: checkpoint.sender !== this.principalId ? "sender" : "actor" },
      );
    }
    if (checkpoint.scopeId !== this.scopeId) {
      return rejected(
        "continuity.scope_mismatch",
        "checkpoint scope does not match the adapter scope",
        false,
        { field: "scopeId" },
      );
    }
    const valid = validateContinuityCheckpoint(checkpoint);
    if (!valid.ok) {
      return rejected(valid.code, valid.message, false, { field: valid.field });
    }
    if (
      !verifyContinuityCheckpointSignature(
        checkpoint,
        this.principal.publicKeyPem,
      )
    ) {
      return rejected(
        "continuity.signature_invalid",
        "checkpoint signature does not bind its actor and scope",
        false,
        { field: "signature" },
      );
    }

    const request = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: cloneJson(checkpoint),
    } as const;
    let retried = false;
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await this.transport.append(request);
      if (outcome.status === "ok") {
        this.lastAckState = cloneJson(outcome.result.ack);
        return {
          status: "ok",
          result: {
            ack: cloneJson(outcome.result.ack),
            duplicate: outcome.result.duplicate,
            checkpoint: cloneJson(checkpoint),
            handoff: continuityCheckpointToHandoff(checkpoint),
            retried,
          },
        };
      }
      if (
        outcome.status === "rejected" &&
        outcome.retryable &&
        attempt < this.maxAppendRetries
      ) {
        retried = true;
        continue;
      }
      return outcome;
    }
  }

  /** Resume permitted changes, recomputing bounded revalidation and display. */
  async resume(
    input: PiContinuityResumeInput = {},
  ): Promise<PiContinuityResumeOutcome> {
    const unsupported = await this.unsupportedIfNeeded<PiContinuityResumeSuccess>();
    if (unsupported) return unsupported;
    const recipient = input.recipient ?? this.defaultRecipient;
    if (recipient !== this.principalId) {
      return rejected(
        "continuity.wrong_recipient",
        "resume principal must equal the authorized recipient",
        false,
        { field: "recipient" },
      );
    }
    const sessionId = input.sessionId ?? this.sessionId;
    if (!isOpaqueId(sessionId)) {
      return rejected(
        "continuity.invalid_request",
        "sessionId must be an opaque id",
        false,
        { field: "sessionId" },
      );
    }
    const key = sessionKey(this.scopeId, sessionId, recipient);
    const storedCursor = this.cursorByRecipient.get(key) ?? null;
    const cursor =
      input.cursor !== undefined ? input.cursor : storedCursor;
    const now = input.now ?? this.now();
    const outcome = await this.transport.resume({
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId,
      principal: this.principalId,
      recipient,
      cursor,
      now,
    });
    if (outcome.status !== "ok") return outcome;
    const result = outcome.result;
    const changes: ContinuityCheckpoint[] = [];
    const changeKeys: string[] = [];
    for (const checkpoint of result.checkpoints) {
      const displayKey = checkpointDisplayKey(checkpoint);
      if (this.displayedRevisionKeys.has(displayKey)) continue;
      this.displayedRevisionKeys.add(displayKey);
      changes.push(checkpoint);
      changeKeys.push(displayKey);
    }
    if (result.acknowledgedCursor) {
      this.cursorByRecipient.set(key, cloneJson(result.acknowledgedCursor));
    }
    this.deliveredHeadBySession.set(key, Math.max(
      this.deliveredHeadBySession.get(key) ?? 0,
      result.headRevision,
    ));
    const success: PiContinuityResumeSuccess = {
      ...result,
      changes,
      changeKeys,
      dedupedDisplayCount: result.checkpoints.length - changes.length,
    };
    this.lastResumeState = cloneJson(success);
    return { status: "ok", result: success };
  }

  /** Mark a revision as delivered when display happened outside `resume`. */
  markDelivered(revision: number, sessionId?: string): void {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new PiContinuityError(
        "continuity.invalid_request",
        "revision must be a non-negative integer",
        "revision",
      );
    }
    const key = sessionKey(
      this.scopeId,
      sessionId ?? this.sessionId,
      this.defaultRecipient === this.principalId
        ? this.defaultRecipient
        : this.principalId,
    );
    this.deliveredHeadBySession.set(
      key,
      Math.max(this.deliveredHeadBySession.get(key) ?? 0, revision),
    );
  }

  /** Explicitly acknowledge a delivered revision; never advances implicitly. */
  async acknowledge(
    input: PiContinuityAcknowledgeInput,
  ): Promise<PiContinuityAcknowledgeOutcome> {
    const unsupported =
      await this.unsupportedIfNeeded<ContinuityAcknowledgeResult>();
    if (unsupported) return unsupported;
    const recipient = input.recipient ?? this.defaultRecipient;
    if (recipient !== this.principalId) {
      return rejected(
        "continuity.wrong_recipient",
        "acknowledgment principal must equal the authorized recipient",
        false,
        { field: "recipient" },
      );
    }
    const sessionId = input.sessionId ?? this.sessionId;
    if (!isOpaqueId(sessionId)) {
      return rejected(
        "continuity.invalid_request",
        "sessionId must be an opaque id",
        false,
        { field: "sessionId" },
      );
    }
    if (input.delivered !== true) {
      return rejected(
        "continuity.not_delivered",
        "a recipient cursor advances only after explicit delivery",
        true,
        { field: "delivered" },
      );
    }
    const key = sessionKey(this.scopeId, sessionId, recipient);
    const deliveredHead = this.deliveredHeadBySession.get(key);
    if (deliveredHead === undefined || input.revision > deliveredHead) {
      return rejected(
        "continuity.not_delivered",
        "revision has not been delivered to this recipient",
        true,
        { field: "revision", deliveredHead: deliveredHead ?? null },
      );
    }
    const now = input.now ?? this.now();
    const outcome = await this.transport.acknowledge({
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId,
      principal: this.principalId,
      recipient,
      revision: input.revision,
      delivered: true,
      now,
    });
    if (outcome.status === "ok") {
      this.cursorByRecipient.set(key, cloneJson(outcome.result.cursor));
    }
    return outcome;
  }

  /** Scoped, idempotent feedback; `outdated` opens a review, never standing. */
  async feedback(
    input: PiContinuityFeedbackInput,
  ): Promise<PiContinuityFeedbackOutcome> {
    const unsupported =
      await this.unsupportedIfNeeded<ContinuityFeedbackResult>();
    if (unsupported) return unsupported;
    const issuer = input.issuer ?? this.principalId;
    if (issuer !== this.principalId) {
      return rejected(
        "continuity.unauthorized",
        "feedback issuer must equal the authenticated principal",
        false,
        { field: "issuer" },
      );
    }
    if (input.target.scopeId !== this.scopeId) {
      return rejected(
        "continuity.scope_mismatch",
        "feedback target scope must match the adapter scope",
        false,
        { field: "event.target.scopeId" },
      );
    }
    const sessionId = input.sessionId ?? this.sessionId;
    const createdAt = input.createdAt ?? this.now();
    const request: ContinuityFeedbackRequest = {
      schema: CONTINUITY_SCHEMA,
      principal: this.principalId,
      event: {
        schema: CONTINUITY_SCHEMA,
        scopeId: this.scopeId,
        sessionId,
        turnId: input.turnId ?? `turn-feedback-${createdAt}`,
        issuer,
        kind: input.kind,
        target: { ...input.target },
        createdAt,
      },
    };
    const outcome = await this.transport.feedback(request);
    if (outcome.status === "ok") {
      // Shared a24 disposition: only `outdated` opens a review; standing,
      // decision authority and global-rule teaching are never changed.
      const disposition = disposeContinuityFeedbackResult(input.kind, outcome.result);
      if (!disposition.accepted) {
        return rejected(
          "continuity.invalid_feedback",
          "feedback transport result disagrees with the review-only disposition",
          false,
          { field: "reviewOpened" },
        );
      }
    }
    return outcome;
  }

  /** Scrub optional raw capture for a checkpoint sent by this principal. */
  async deleteCapture(
    input: PiContinuityDeleteCaptureInput,
  ): Promise<PiContinuityDeleteCaptureOutcome> {
    const unsupported =
      await this.unsupportedIfNeeded<ContinuityDeleteCaptureResult>();
    if (unsupported) return unsupported;
    const sender = input.sender ?? this.principalId;
    if (sender !== this.principalId) {
      return rejected(
        "continuity.unauthorized",
        "only the checkpoint sender may delete its optional capture",
        false,
        { field: "sender" },
      );
    }
    const request: ContinuityDeleteCaptureRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId: input.sessionId ?? this.sessionId,
      turnId: input.turnId,
      sender,
      principal: this.principalId,
      now: input.now ?? this.now(),
    };
    return this.transport.deleteCapture(request);
  }

  /**
   * Evaluate one sourced warning before a consequential action. Shows at most
   * once per (session, decision revision, action); unsafe guidance is withheld
   * even when a duplicate warning is suppressed. Never executes an action.
   */
  evaluateWarning(input: PiContinuityWarningInput): PiContinuityWarningOutcome {
    const sessionId = input.sessionId ?? this.sessionId;
    const action = typeof input.action === "string" ? input.action.trim() : "";
    const decisionRevision =
      typeof input.decisionRevision === "number"
        ? String(input.decisionRevision)
        : typeof input.decisionRevision === "string"
          ? input.decisionRevision.trim()
          : "";
    const key = warningDedupKey({
      scopeId: this.scopeId,
      sessionId,
      decisionId: PI_WARNING_DECISION_ID,
      decisionRevision,
      action,
    });
    const ownUnapprovedAssertion = input.ownUnapprovedAssertion === true;
    const decisionCurrent = input.decisionCurrent ?? true;
    const skillFreshness = input.skillFreshness ?? "fresh";
    const validSourceRefs: ContinuitySourceRef[] = [];
    for (const ref of input.sourceRefs ?? []) {
      if (
        ref.scopeId === this.scopeId &&
        isOpaqueId(ref.evidenceId) &&
        isContentHash(ref.contentHash)
      ) {
        validSourceRefs.push({ ...ref });
      }
    }
    const invalidInput = action.length === 0 || decisionRevision.length === 0;
    const noSource = validSourceRefs.length === 0;
    const withholdGuidance =
      invalidInput ||
      ownUnapprovedAssertion ||
      noSource ||
      !decisionCurrent ||
      skillFreshness !== "fresh";
    if (invalidInput) {
      return {
        show: false,
        warning: null,
        reason: "invalid_input",
        withholdGuidance: true,
        actionExecuted: false,
        key,
      };
    }

    // Shared a24 warning selection: candidate sources are eligible unless the
    // only basis is the session's own unapproved assertion; active/fresh safe
    // decisions still surface once under Pi's pre-action warning contract.
    const candidate = warningCandidateForAction({
      scopeId: this.scopeId,
      sessionId,
      decisionId: PI_WARNING_DECISION_ID,
      decisionRevision,
      action,
      decisionState:
        !decisionCurrent || ownUnapprovedAssertion || noSource
          ? "withdrawn"
          : "active",
      skillFreshness,
      guidanceRevision: decisionRevision,
      sources: validSourceRefs.map((ref) => ({
        scopeId: this.scopeId,
        decisionId: PI_WARNING_DECISION_ID,
        decisionRevision,
        evidenceId: ref.evidenceId,
        contentHash: ref.contentHash,
        approved: !ownUnapprovedAssertion,
        selfAsserted: ownUnapprovedAssertion,
      })),
    });
    const selection = selectSharedWarning(this.warningState, candidate);
    const sharedKey = selection.decision.key;
    const safe = selection.decision.condition === "none";

    let reason: PiContinuityWarningReason;
    let show = false;
    if (ownUnapprovedAssertion) {
      reason =
        selection.suppression === "unapproved_self_assertion_only"
          ? "own_unapproved_assertion"
          : noSource
            ? "own_unapproved_assertion"
            : selection.suppression === "duplicate_revision_and_action"
              ? "duplicate"
              : "own_unapproved_assertion";
    } else if (noSource) {
      reason =
        selection.suppression === "duplicate_revision_and_action"
          ? "duplicate"
          : "no_source";
    } else if (selection.decision.suppression === "duplicate_revision_and_action") {
      reason = "duplicate";
    } else if (safe) {
      if (this.warningState.seen.includes(sharedKey)) {
        reason = "duplicate";
      } else {
        this.warningState = markWarningSeen(this.warningState, sharedKey);
        show = true;
        reason = "shown";
      }
    } else if (selection.display) {
      this.warningState = selection.state;
      show = true;
      reason =
        selection.condition === "skill_not_fresh"
          ? "stale_skill"
          : selection.condition === "none"
            ? "shown"
            : "withdrawn_or_changed";
    } else {
      this.warningState = selection.state;
      reason =
        selection.suppression === "unapproved_self_assertion_only"
          ? "own_unapproved_assertion"
          : selection.suppression === "unsourced"
            ? "no_source"
            : selection.suppression === "duplicate_revision_and_action"
              ? "duplicate"
              : "withdrawn_or_changed";
    }

    if (!show) {
      return {
        show: false,
        warning: null,
        reason,
        withholdGuidance,
        actionExecuted: false,
        key: sharedKey,
      };
    }
    const warningReason: PiContinuityWarning["reason"] =
      reason === "stale_skill"
        ? "stale_skill"
        : reason === "withdrawn_or_changed"
          ? "withdrawn_or_changed"
          : "shown";
    const warning: PiContinuityWarning = {
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId,
      action,
      decisionRevision,
      sourceRefs: validSourceRefs,
      message:
        input.message?.trim() ||
        "Decision revision requires revalidation before this action.",
      decisionCurrent,
      skillFreshness,
      reason: warningReason,
      instruction: false,
    };
    return {
      show: true,
      warning,
      reason: warningReason,
      withholdGuidance,
      actionExecuted: false,
      key: sharedKey,
    };
  }

  /** Record an explicit dismissal; a new decision revision stays visible. */
  dismissWarning(
    action: string,
    decisionRevision: string | number,
    sessionId?: string,
  ): void {
    const key = warningDedupKey({
      scopeId: this.scopeId,
      sessionId: sessionId ?? this.sessionId,
      decisionId: PI_WARNING_DECISION_ID,
      decisionRevision: String(decisionRevision).trim(),
      action: action.trim(),
    });
    this.warningState = markWarningSeen(this.warningState, key);
  }

  /** Mark a displayed checkpoint as dismissed without hiding a new revision. */
  dismissCheckpoint(checkpoint: ContinuityCheckpoint): void {
    this.displayedRevisionKeys.add(checkpointDisplayKey(checkpoint));
  }

  /** Current acknowledged cursor for this adapter's recipient/session. */
  cursor(sessionId?: string): ContinuityCursor | null {
    const key = sessionKey(
      this.scopeId,
      sessionId ?? this.sessionId,
      this.defaultRecipient === this.principalId
        ? this.defaultRecipient
        : this.principalId,
    );
    const cursor = this.cursorByRecipient.get(key);
    return cursor ? cloneJson(cursor) : null;
  }
}

/** Convenience factory for the Pi adapter. */
export function createPiContinuityAdapter(
  options: PiContinuityAdapterOptions,
): PiContinuityAdapter {
  return new PiContinuityAdapter(options);
}
