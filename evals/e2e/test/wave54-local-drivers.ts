/**
 * Wave 54 §6.1 — local Pi/Hermes client drivers over the shared continuity
 * transport. Test-only: no sockets, SQLite, environment or provider calls.
 *
 * Each driver models one client identity, explicit delivery acknowledgment,
 * display deduplication by revision, offline state and tombstone-before-resume
 * reconnect. It signs checkpoints with the frozen fixture keypairs.
 */

import {
  CONTINUITY_SCHEMA,
  type ContinuityAcknowledgeRequest,
  type ContinuityAcknowledgeResult,
  type ContinuityAppendRequest,
  type ContinuityAppendResult,
  type ContinuityCapabilitiesOutcome,
  type ContinuityCheckpoint,
  type ContinuityCursor,
  type ContinuityFeedbackEvent,
  type ContinuityFeedbackRequest,
  type ContinuityFeedbackResult,
  type ContinuityOutcome,
  type ContinuityResumeRequest,
  type ContinuityResumeResult,
  type ContinuitySourceRef,
  type ContinuityTransport,
} from "../../../packages/core/src/continuity-contract.ts";
import { signContinuityFixtureCheckpoint } from "../../../packages/core/test/continuity-contract-fixtures.ts";

export type LocalClientRole = "pi" | "hermes";
export type LocalActor = "alice" | "bob";

/** Frozen fixture keypairs are keyed by actor name; clients map onto them. */
export const LOCAL_CLIENT_PRINCIPALS: Readonly<
  Record<LocalClientRole, LocalActor>
> = Object.freeze({
  pi: "alice",
  hermes: "bob",
});

export interface LocalContinuityClientOptions {
  role: LocalClientRole;
  transport: ContinuityTransport;
  scopeId: string;
  sessionId: string;
  now: () => number;
}

export interface LocalTombstone {
  kind: "evidence" | "belief";
  id: string;
}

export interface LocalOfflineView {
  client: LocalClientRole;
  online: boolean;
  lastVerifiedRevision: number;
  lastVerifiedAt: number | null;
  cachedCheckpoints: ContinuityCheckpoint[];
  pendingTombstones: LocalTombstone[];
  appliedTombstones: string[];
  highImpactAdviceWithheld: true;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sourceRefKey(ref: ContinuitySourceRef): string {
  return JSON.stringify([
    ref.scopeId,
    ref.evidenceId,
    ref.contentHash,
    ref.beliefId ?? null,
  ]);
}

function mergeSourceRefs(
  existing: readonly ContinuitySourceRef[],
  incoming: readonly ContinuitySourceRef[],
): ContinuitySourceRef[] {
  const byKey = new Map<string, ContinuitySourceRef>();
  for (const ref of [...existing, ...incoming]) {
    byKey.set(sourceRefKey(ref), cloneJson(ref));
  }
  return [...byKey.values()];
}

export class LocalContinuityClient {
  readonly role: LocalClientRole;
  readonly principal: LocalActor;
  /** The peer principal a checkpoint from this client is addressed to. */
  readonly recipient: LocalActor;
  readonly scopeId: string;
  readonly sessionId: string;
  readonly transport: ContinuityTransport;
  readonly now: () => number;

  online = true;
  cursor: ContinuityCursor | null = null;
  lastVerifiedRevision = 0;
  lastVerifiedAt: number | null = null;

  /** Event order is recorded for tombstone-before-resume assertions. */
  readonly eventLog: string[] = [];

  private pendingTombstones: LocalTombstone[] = [];
  private readonly appliedEvidenceTombstones = new Set<string>();
  private readonly appliedBeliefTombstones = new Set<string>();
  private readonly appliedTombstones: string[] = [];
  private readonly displayedRevisions: number[] = [];
  private readonly cachedCheckpoints: ContinuityCheckpoint[] = [];
  private visibleSourceRefs: ContinuitySourceRef[] = [];

  lastResumeResult: ContinuityResumeResult | null = null;
  newlyDisplayed: ContinuityCheckpoint[] = [];
  redeliveredCheckpoints: ContinuityCheckpoint[] = [];

  constructor(options: LocalContinuityClientOptions) {
    this.role = options.role;
    this.principal = LOCAL_CLIENT_PRINCIPALS[options.role];
    this.recipient = this.principal === "alice" ? "bob" : "alice";
    this.scopeId = options.scopeId;
    this.sessionId = options.sessionId;
    this.transport = options.transport;
    this.now = options.now;
  }

  setOnline(online: boolean): void {
    this.online = online;
    this.eventLog.push(online ? "online" : "offline");
  }

  queueTombstones(tombstones: readonly LocalTombstone[]): void {
    for (const tombstone of tombstones) {
      this.pendingTombstones.push({ ...tombstone });
      this.eventLog.push(`queued_tombstone:${tombstone.kind}:${tombstone.id}`);
    }
  }

  offlineView(): LocalOfflineView {
    return {
      client: this.role,
      online: this.online,
      lastVerifiedRevision: this.lastVerifiedRevision,
      lastVerifiedAt: this.lastVerifiedAt,
      cachedCheckpoints: cloneJson(this.cachedCheckpoints),
      pendingTombstones: cloneJson(this.pendingTombstones),
      appliedTombstones: [...this.appliedTombstones],
      highImpactAdviceWithheld: true,
    };
  }

  visibleResolvedSourceRefs(): ContinuitySourceRef[] {
    return this.visibleSourceRefs.map((ref) => cloneJson(ref));
  }

  async capabilities(): Promise<ContinuityCapabilitiesOutcome> {
    return this.transport.capabilities();
  }

  async append(
    body: Omit<ContinuityCheckpoint, "signature">,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>> {
    if (!this.online) {
      this.eventLog.push(`append_offline:${body.turnId}`);
      return {
        status: "rejected",
        code: "continuity.interrupted",
        message: "client is offline",
        retryable: true,
      };
    }
    const checkpoint = signContinuityFixtureCheckpoint(cloneJson(body));
    const request: ContinuityAppendRequest = {
      schema: CONTINUITY_SCHEMA,
      checkpoint,
    };
    this.eventLog.push(`append:${checkpoint.turnId}`);
    const outcome = await this.transport.append(request);
    this.eventLog.push(
      outcome.status === "ok"
        ? `append_ok:${outcome.result.ack.revision}:${outcome.result.duplicate}`
        : outcome.status === "rejected"
          ? `append_rejected:${outcome.code}`
          : `append_unsupported:${outcome.reason}`,
    );
    return outcome;
  }

  async resume(
    now: number = this.now(),
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    if (!this.online) {
      this.eventLog.push("resume_offline");
      return {
        status: "rejected",
        code: "continuity.interrupted",
        message: "client is offline",
        retryable: true,
      };
    }
    const request: ContinuityResumeRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId: this.sessionId,
      principal: this.principal,
      recipient: this.principal,
      cursor: this.cursor ? cloneJson(this.cursor) : null,
      now,
    };
    this.eventLog.push("resume");
    const outcome = await this.transport.resume(request);
    if (outcome.status === "ok") {
      this.applyResumeResult(outcome.result);
    }
    return outcome;
  }

  /**
   * Reconnect: apply queued tombstones locally before calling resume so a
   * reference to erased support is scrubbed before new revisions are shown.
   */
  async reconnectAndResume(
    now: number = this.now(),
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    this.online = true;
    this.eventLog.push("reconnect");
    this.applyPendingTombstones();
    return this.resume(now);
  }

  async acknowledge(
    revision: number,
    delivered: boolean,
    now: number = this.now(),
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>> {
    const request: ContinuityAcknowledgeRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId: this.sessionId,
      principal: this.principal,
      recipient: this.principal,
      revision,
      delivered,
      now,
    };
    this.eventLog.push(`ack:${revision}:${delivered}`);
    const outcome = await this.transport.acknowledge(request);
    if (outcome.status === "ok") {
      if (delivered) {
        this.cursor = cloneJson(outcome.result.cursor);
        this.lastVerifiedRevision = outcome.result.cursor.revision;
        this.lastVerifiedAt = outcome.result.cursor.verifiedAt;
      }
      this.eventLog.push(
        `ack_ok:${outcome.result.revision}:${outcome.result.advanced}`,
      );
    } else if (outcome.status === "rejected") {
      this.eventLog.push(`ack_rejected:${outcome.code}`);
    }
    return outcome;
  }

  feedbackEvent(input: {
    turnId: string;
    kind: ContinuityFeedbackEvent["kind"];
    target: ContinuitySourceRef;
    createdAt?: number;
  }): ContinuityFeedbackEvent {
    return {
      schema: CONTINUITY_SCHEMA,
      scopeId: this.scopeId,
      sessionId: this.sessionId,
      turnId: input.turnId,
      issuer: this.principal,
      kind: input.kind,
      target: cloneJson(input.target),
      createdAt: input.createdAt ?? this.now(),
    };
  }

  async reportFeedback(
    event: ContinuityFeedbackEvent,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>> {
    const request: ContinuityFeedbackRequest = {
      schema: CONTINUITY_SCHEMA,
      principal: this.principal,
      event: cloneJson(event),
    };
    this.eventLog.push(`feedback:${event.kind}:${event.turnId}`);
    const outcome = await this.transport.feedback(request);
    this.eventLog.push(
      outcome.status === "ok"
        ? `feedback_ok:${outcome.result.duplicate}:${outcome.result.reviewOpened}`
        : outcome.status === "rejected"
          ? `feedback_rejected:${outcome.code}`
          : `feedback_unsupported:${outcome.reason}`,
    );
    return outcome;
  }

  private applyPendingTombstones(): void {
    for (const tombstone of this.pendingTombstones) {
      if (tombstone.kind === "evidence") {
        this.appliedEvidenceTombstones.add(tombstone.id);
      } else {
        this.appliedBeliefTombstones.add(tombstone.id);
      }
      this.appliedTombstones.push(`${tombstone.kind}:${tombstone.id}`);
      this.eventLog.push(`tombstone:${tombstone.kind}:${tombstone.id}`);
      this.visibleSourceRefs = this.visibleSourceRefs.filter(
        (ref) => !this.isTombstoned(ref),
      );
      for (let index = 0; index < this.cachedCheckpoints.length; index += 1) {
        const checkpoint = this.cachedCheckpoints[index]!;
        const scrubbed = checkpoint.sourceRefs.filter(
          (ref) => !this.isTombstoned(ref),
        );
        this.cachedCheckpoints[index] = { ...checkpoint, sourceRefs: scrubbed };
      }
    }
    this.pendingTombstones = [];
  }

  private isTombstoned(ref: ContinuitySourceRef): boolean {
    return (
      this.appliedEvidenceTombstones.has(ref.evidenceId) ||
      (typeof ref.beliefId === "string" &&
        this.appliedBeliefTombstones.has(ref.beliefId))
    );
  }

  private applyResumeResult(result: ContinuityResumeResult): void {
    this.lastResumeResult = cloneJson(result);
    this.newlyDisplayed = [];
    this.redeliveredCheckpoints = [];
    for (const checkpoint of result.checkpoints) {
      // In each stream sequence and revision advance together from 1; the
      // checkpoint sequence is the display revision slot for deduplication.
      const revision = checkpoint.sequence;
      if (this.displayedRevisions.includes(revision)) {
        this.redeliveredCheckpoints.push(cloneJson(checkpoint));
      } else {
        this.displayedRevisions.push(revision);
        this.newlyDisplayed.push(cloneJson(checkpoint));
      }
    }

    const incomingRefs = result.checkpoints.flatMap(
      (checkpoint) => checkpoint.sourceRefs,
    );
    this.visibleSourceRefs = mergeSourceRefs(
      this.visibleSourceRefs,
      incomingRefs.filter((ref) => !this.isTombstoned(ref)),
    );

    for (const checkpoint of result.checkpoints) {
      const existingIndex = this.cachedCheckpoints.findIndex(
        (entry) => entry.checkpointId === checkpoint.checkpointId,
      );
      const scrubbed = {
        ...cloneJson(checkpoint),
        sourceRefs: checkpoint.sourceRefs.filter(
          (ref) => !this.isTombstoned(ref),
        ),
      };
      if (existingIndex === -1) {
        this.cachedCheckpoints.push(scrubbed);
      } else {
        this.cachedCheckpoints[existingIndex] = scrubbed;
      }
    }
    this.eventLog.push(
      `resume_ok:${result.headRevision}:${result.acknowledgedRevision}:${
        result.revalidation.required ? result.revalidation.reason ?? "required" : "fresh"
      }`,
    );
  }
}
