/**
 * Wave 54 §6.1 — pure per-recipient delivery cursor transitions.
 *
 * This module models the delivery side of signed handoff checkpoints without
 * touching persistence. State is plain JSON-serializable camelCase data; every
 * transition is pure and never mutates its input state or event. Callers own
 * storage, crash recovery and transport.
 *
 * Rules modelled:
 *  - Cursors are isolated per `(scopeId, recipient)`.
 *  - Delivery alone never advances a cursor; an explicit acknowledgment does.
 *  - An acknowledgment requires a prior delivery for that recipient.
 *  - Out-of-order receipt and skipped sequences leave the cursor on the last
 *    contiguous acknowledged sequence and mark the gap.
 *  - Replays are idempotent by `(scopeId, recipient, sessionId, turnId, issuer)`;
 *    a changed payload under the same key or sequence is rejected.
 *  - "Same ID and content returns the original acknowledgment": replays return
 *    the stored acknowledgment cursor, not the later cursor.
 *  - A lost acknowledgment allows safe redelivery. Display is deduplicated by
 *    revision, and a dismissal suppresses that revision only, so a new
 *    revision (a new decision) becomes visible again.
 */

export type DeliveryEvent = DeliveryDeliverEvent | DeliveryAcknowledgeEvent | DeliveryDismissEvent;

export interface DeliveryDeliverEvent {
  type: "deliver";
  scopeId: string;
  recipient: string;
  /** Positive safe integer position in the recipient's delivery stream. */
  sequence: number;
  /** Opaque decision revision used for display deduplication. */
  revision: string;
  sessionId: string;
  turnId: string;
  issuer: string;
  /** Digest (or other stable fingerprint) of the delivered payload. */
  payloadDigest: string;
}

export interface DeliveryAcknowledgeEvent {
  type: "acknowledge";
  scopeId: string;
  recipient: string;
  sequence: number;
  revision: string;
}

export interface DeliveryDismissEvent {
  type: "dismiss";
  scopeId: string;
  recipient: string;
  revision: string;
}

export interface DeliveryRecord {
  sequence: number;
  revision: string;
  sessionId: string;
  turnId: string;
  issuer: string;
  payloadDigest: string;
  acknowledged: boolean;
  /** Cursor produced by the original acknowledgment, when acknowledged. */
  acknowledgedCursor?: number;
}

export interface DeliveryCursorEntry {
  scopeId: string;
  recipient: string;
  /** Last contiguously acknowledged sequence; 0 before any acknowledgment. */
  cursor: number;
  records: DeliveryRecord[];
  dismissedRevisions: string[];
}

export interface DeliveryCursorState {
  version: 1;
  cursors: DeliveryCursorEntry[];
}

export interface DeliveryAcknowledgment {
  scopeId: string;
  recipient: string;
  sequence: number;
  revision: string;
  /** Cursor at the moment of the original acknowledgment. */
  cursor: number;
}

export type DeliveryOutcome =
  | "delivered"
  | "duplicate_delivery"
  | "acknowledged"
  | "duplicate_acknowledgment"
  | "dismissed"
  | "duplicate_dismissal"
  | "rejected";

export type DeliveryRejection =
  | "invalid_event"
  | "payload_conflict"
  | "revision_conflict"
  | "not_delivered";

export interface DeliveryTransitionResult {
  state: DeliveryCursorState;
  outcome: DeliveryOutcome;
  /** Present only when `outcome` is `rejected`. */
  reason?: DeliveryRejection;
  /** True only when this transition should present the revision to the recipient. */
  display: boolean;
  /** True when `state` changed relative to the input state. */
  changed: boolean;
  /** Current contiguous acknowledged cursor. */
  cursor: number;
  /** Next sequence that can advance the cursor. */
  awaitingSequence: number;
  /** True when received or acknowledged work sits beyond a missing sequence. */
  blockedByGap: boolean;
  /** Original acknowledgment for acknowledged deliveries and acknowledgments. */
  acknowledgment?: DeliveryAcknowledgment;
}

export interface DeliveryCursorView {
  scopeId: string;
  recipient: string;
  cursor: number;
  awaitingSequence: number;
  blockedByGap: boolean;
  pendingAcks: number[];
  ackedOutOfOrder: number[];
  dismissedRevisions: string[];
}

export function createDeliveryCursorState(): DeliveryCursorState {
  return { version: 1, cursors: [] };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function findEntry(
  state: DeliveryCursorState,
  scopeId: string,
  recipient: string,
): DeliveryCursorEntry | undefined {
  return state.cursors.find(
    (entry) => entry.scopeId === scopeId && entry.recipient === recipient,
  );
}

function summarize(entry: DeliveryCursorEntry | undefined) {
  const cursor = entry?.cursor ?? 0;
  const awaitingSequence = cursor + 1;
  const records = entry?.records ?? [];
  const pendingAcks = records
    .filter((record) => record.sequence > cursor && !record.acknowledged)
    .map((record) => record.sequence)
    .sort((a, b) => a - b);
  const ackedOutOfOrder = records
    .filter((record) => record.sequence > cursor && record.acknowledged)
    .map((record) => record.sequence)
    .sort((a, b) => a - b);
  const aheadOfGap = records.some((record) => record.sequence > awaitingSequence);
  const blockedByGap = ackedOutOfOrder.length > 0 || aheadOfGap;
  return { cursor, awaitingSequence, blockedByGap };
}

function result(
  state: DeliveryCursorState,
  entry: DeliveryCursorEntry | undefined,
  fields: {
    outcome: DeliveryOutcome;
    display: boolean;
    changed: boolean;
    reason?: DeliveryRejection;
    acknowledgment?: DeliveryAcknowledgment;
  },
): DeliveryTransitionResult {
  const summary = summarize(entry);
  const out: DeliveryTransitionResult = {
    state,
    outcome: fields.outcome,
    display: fields.display,
    changed: fields.changed,
    ...summary,
  };
  if (fields.reason !== undefined) out.reason = fields.reason;
  if (fields.acknowledgment !== undefined) out.acknowledgment = fields.acknowledgment;
  return out;
}

function acknowledgmentFrom(
  scopeId: string,
  recipient: string,
  record: DeliveryRecord,
): DeliveryAcknowledgment | undefined {
  if (!record.acknowledged || record.acknowledgedCursor === undefined) return undefined;
  return {
    scopeId,
    recipient,
    sequence: record.sequence,
    revision: record.revision,
    cursor: record.acknowledgedCursor,
  };
}

function withEntry(
  state: DeliveryCursorState,
  entry: DeliveryCursorEntry,
): DeliveryCursorState {
  const cursors = state.cursors.slice();
  const index = cursors.findIndex(
    (candidate) =>
      candidate.scopeId === entry.scopeId && candidate.recipient === entry.recipient,
  );
  if (index === -1) cursors.push(entry);
  else cursors[index] = entry;
  return { version: state.version, cursors };
}

function advanceCursor(entry: DeliveryCursorEntry): number {
  let cursor = entry.cursor;
  const bySequence = new Map(entry.records.map((record) => [record.sequence, record]));
  for (;;) {
    const next = bySequence.get(cursor + 1);
    if (next === undefined || !next.acknowledged) return cursor;
    cursor = next.sequence;
  }
}

function revisionSeen(entry: DeliveryCursorEntry, revision: string): boolean {
  return (
    entry.dismissedRevisions.includes(revision) ||
    entry.records.some((record) => record.revision === revision)
  );
}

function reject(
  state: DeliveryCursorState,
  entry: DeliveryCursorEntry | undefined,
  reason: DeliveryRejection,
): DeliveryTransitionResult {
  return result(state, entry, {
    outcome: "rejected",
    reason,
    display: false,
    changed: false,
  });
}

/**
 * Apply one delivery, acknowledgment or dismissal event. The returned state is
 * a new value when `changed` is true and the input state otherwise; the input
 * state and event are never mutated.
 */
export function transitionDeliveryCursor(
  state: DeliveryCursorState,
  event: DeliveryEvent,
): DeliveryTransitionResult {
  const raw = event as unknown as Record<string, unknown> | null;
  if (raw === null || typeof raw !== "object") {
    return reject(state, undefined, "invalid_event");
  }
  const scopeId = raw.scopeId;
  const recipient = raw.recipient;
  const existing =
    isNonEmptyString(scopeId) && isNonEmptyString(recipient)
      ? findEntry(state, scopeId, recipient)
      : undefined;

  if (!isNonEmptyString(scopeId) || !isNonEmptyString(recipient)) {
    return reject(state, undefined, "invalid_event");
  }

  if (raw.type === "deliver") {
    const sequence = raw.sequence;
    const revision = raw.revision;
    const sessionId = raw.sessionId;
    const turnId = raw.turnId;
    const issuer = raw.issuer;
    const payloadDigest = raw.payloadDigest;
    if (
      !isSequence(sequence) ||
      !isNonEmptyString(revision) ||
      !isNonEmptyString(sessionId) ||
      !isNonEmptyString(turnId) ||
      !isNonEmptyString(issuer) ||
      !isNonEmptyString(payloadDigest)
    ) {
      return reject(state, existing, "invalid_event");
    }

    if (existing !== undefined) {
      const sameSequence = existing.records.find((record) => record.sequence === sequence);
      if (sameSequence !== undefined) {
        const identical =
          sameSequence.revision === revision &&
          sameSequence.sessionId === sessionId &&
          sameSequence.turnId === turnId &&
          sameSequence.issuer === issuer &&
          sameSequence.payloadDigest === payloadDigest;
        if (!identical) return reject(state, existing, "payload_conflict");
        const acknowledgment = acknowledgmentFrom(scopeId, recipient, sameSequence);
        return result(state, existing, {
          outcome: "duplicate_delivery",
          display: false,
          changed: false,
          ...(acknowledgment === undefined ? {} : { acknowledgment }),
        });
      }
      const sameKey = existing.records.find(
        (record) =>
          record.sessionId === sessionId &&
          record.turnId === turnId &&
          record.issuer === issuer,
      );
      if (sameKey !== undefined) return reject(state, existing, "payload_conflict");
    }

    const entry: DeliveryCursorEntry =
      existing === undefined
        ? { scopeId, recipient, cursor: 0, records: [], dismissedRevisions: [] }
        : {
            ...existing,
            records: existing.records.slice(),
          };
    const display = !revisionSeen(entry, revision);
    const record: DeliveryRecord = {
      sequence,
      revision,
      sessionId,
      turnId,
      issuer,
      payloadDigest,
      acknowledged: false,
    };
    entry.records.push(record);
    entry.records.sort((a, b) => a.sequence - b.sequence);
    return result(withEntry(state, entry), entry, {
      outcome: "delivered",
      display,
      changed: true,
    });
  }

  if (raw.type === "acknowledge") {
    const sequence = raw.sequence;
    const revision = raw.revision;
    if (!isSequence(sequence) || !isNonEmptyString(revision)) {
      return reject(state, existing, "invalid_event");
    }
    if (existing === undefined) return reject(state, undefined, "not_delivered");
    const record = existing.records.find((candidate) => candidate.sequence === sequence);
    if (record === undefined) return reject(state, existing, "not_delivered");
    if (record.revision !== revision) return reject(state, existing, "revision_conflict");
    if (record.acknowledged) {
      const acknowledgment = acknowledgmentFrom(scopeId, recipient, record);
      return result(state, existing, {
        outcome: "duplicate_acknowledgment",
        display: false,
        changed: false,
        ...(acknowledgment === undefined ? {} : { acknowledgment }),
      });
    }
    const clonedRecord: DeliveryRecord = { ...record, acknowledged: true };
    const updatedRecords = existing.records.map((candidate) =>
      candidate.sequence === sequence ? clonedRecord : candidate,
    );
    const entry: DeliveryCursorEntry = {
      ...existing,
      records: updatedRecords,
      cursor: existing.cursor,
    };
    const nextCursor = advanceCursor(entry);
    entry.cursor = nextCursor;
    clonedRecord.acknowledgedCursor = nextCursor;
    return result(withEntry(state, entry), entry, {
      outcome: "acknowledged",
      display: false,
      changed: true,
      acknowledgment: {
        scopeId,
        recipient,
        sequence,
        revision,
        cursor: nextCursor,
      },
    });
  }

  if (raw.type === "dismiss") {
    const revision = raw.revision;
    if (!isNonEmptyString(revision)) return reject(state, existing, "invalid_event");
    if (existing !== undefined && existing.dismissedRevisions.includes(revision)) {
      return result(state, existing, {
        outcome: "duplicate_dismissal",
        display: false,
        changed: false,
      });
    }
    const entry: DeliveryCursorEntry =
      existing === undefined
        ? {
            scopeId,
            recipient,
            cursor: 0,
            records: [],
            dismissedRevisions: [revision],
          }
        : {
            ...existing,
            records: existing.records.slice(),
            dismissedRevisions: [...existing.dismissedRevisions, revision].sort(),
          };
    return result(withEntry(state, entry), entry, {
      outcome: "dismissed",
      display: false,
      changed: true,
    });
  }

  return reject(state, existing, "invalid_event");
}

/**
 * Read a recipient's cursor and gap state without changing the state. An
 * unknown `(scopeId, recipient)` starts at cursor 0 awaiting sequence 1.
 */
export function readDeliveryCursor(
  state: DeliveryCursorState,
  scopeId: string,
  recipient: string,
): DeliveryCursorView {
  const entry = findEntry(state, scopeId, recipient);
  const summary = summarize(entry);
  const records = entry?.records ?? [];
  return {
    scopeId,
    recipient,
    cursor: summary.cursor,
    awaitingSequence: summary.awaitingSequence,
    blockedByGap: summary.blockedByGap,
    pendingAcks: records
      .filter((record) => record.sequence > summary.cursor && !record.acknowledged)
      .map((record) => record.sequence)
      .sort((a, b) => a - b),
    ackedOutOfOrder: records
      .filter((record) => record.sequence > summary.cursor && record.acknowledged)
      .map((record) => record.sequence)
      .sort((a, b) => a - b),
    dismissedRevisions: entry === undefined ? [] : entry.dismissedRevisions.slice(),
  };
}
