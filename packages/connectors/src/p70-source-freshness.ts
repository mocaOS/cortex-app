/**
 * Source freshness receipts, rename-safe reconciliation and a deterministic
 * churn oracle for connector syncs.
 *
 * Connector recall has two failure modes that look like success:
 *
 * - **A truncated sweep deletes unseen documents.** A partial, aborted,
 *   errored or credential-revoked sweep only emits the items it happened to
 *   see. Treating every unseen prior item as deleted mass-withdraws live
 *   documents and writes value-keyed rejection tombstones (`OB-09`) for text
 *   that still exists upstream. The reconciliation planner therefore fails
 *   closed: only a complete, untruncated sweep may emit genuine deletions.
 * - **A pure rename looks like delete + create.** When a document moves and
 *   its URI changes, the old URI is missing while the new URI carries the
 *   exact same content hash. If the planner emits a tombstone for the old URI
 *   before recording the new one, the value-keyed tombstone blocks the very
 *   same moved content at the new URI. The planner detects the move and emits
 *   an explicit `supersede_move`: the old URI is retired by supersession (an
 *   edit marker, never a value tombstone), the new URI is recorded with a link
 *   to the prior revision, and the moved content stays writable.
 *
 * Every sync also produces a signed, content-addressed receipt with a
 * monotonic freshness epoch. `evaluateSourceFreshness()` maps the receipt to
 * a recall-visible tag (`fresh`, `stale`, `partial_sweep`, `access_revoked`)
 * so an agent never mistakes truncated, expired or revoked connector state
 * for complete current evidence.
 *
 * This module is pure/in-memory: it adds no tables, reads no environment
 * variables and writes nothing directly. Callers apply the returned plan
 * through the engine's existing write path.
 */

import {
  CortexError,
  canonicalize,
  generateKeypair,
  sha256Hex,
  signPayload,
  verifySignature,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

// ---------------------------------------------------------------------------
// Freshness receipts
// ---------------------------------------------------------------------------

/** Outcome of one connector sync attempt, as recorded on the receipt. */
export type SourceSyncStatus = "complete" | "partial" | "auth_revoked" | "error";

/**
 * Recall-visible freshness tags.
 *
 * - `fresh` — a complete sweep completed within its `staleAfterMs` window.
 * - `stale` — no complete current receipt: expired, errored, missing, invalid.
 * - `partial_sweep` — the latest receipt is a truncated/incomplete sweep.
 * - `access_revoked` — credentials were revoked; upstream access is gone.
 */
export type SourceFreshnessTag = "fresh" | "stale" | "partial_sweep" | "access_revoked";

/** Field tuple bound into the receipt digest and signature. */
export interface SourceSyncReceiptFields {
  sourceId: string;
  scopeId: string;
  epoch: number;
  cursor: string | null;
  itemsSeen: number;
  itemsUpdated: number;
  itemsRemoved: number;
  status: SourceSyncStatus;
  completedAt: number;
  staleAfterMs: number;
}

/** A content-addressed, optionally Ed25519-signed source sync receipt. */
export interface SourceSyncReceipt extends SourceSyncReceiptFields {
  receiptDigest: string;
  signedBy?: string;
  signerKeyId?: string;
  signature?: string;
}

export interface BuildSourceSyncReceiptInput extends SourceSyncReceiptFields {
  /** When supplied, signs the canonical receipt payload with Ed25519. */
  signer?: PrincipalKeypair;
}

/** Convenience input for `SourceFreshnessLedger.recordSync()`. */
export interface SourceSyncReceiptInput {
  sourceId: string;
  scopeId: string;
  /** Omit to allocate the next monotonic epoch for the source (starts at 1). */
  epoch?: number;
  cursor: string | null;
  itemsSeen: number;
  itemsUpdated: number;
  itemsRemoved: number;
  status: SourceSyncStatus;
  /** Defaults to the ledger clock (`Date.now()` unless injected). */
  completedAt?: number;
  /** Defaults to the ledger's `defaultStaleAfterMs`. */
  staleAfterMs?: number;
}

/** Detailed, non-throwing explanation of a receipt's freshness tag. */
export interface SourceFreshnessDetail {
  tag: SourceFreshnessTag;
  valid: boolean;
  /** Age of the receipt at evaluation time, or `NaN` for invalid input. */
  ageMs: number;
  staleAt: number | null;
  /** True only when the state is complete and within its freshness window. */
  completeCurrent: boolean;
  stale: boolean;
  truncated: boolean;
  accessRevoked: boolean;
  reasons: string[];
}

/** Recall-visible freshness annotation for one source at a point in time. */
export interface SourceFreshnessMetadata {
  sourceId: string;
  scopeId: string | null;
  epoch: number | null;
  freshnessTag: SourceFreshnessTag;
  completeCurrent: boolean;
  stale: boolean;
  truncated: boolean;
  accessRevoked: boolean;
  completedAt: number | null;
  staleAt: number | null;
  staleAfterMs: number | null;
  ageMs: number | null;
  cursor: string | null;
  receiptDigest: string | null;
  signed: boolean;
}

export interface SourceFreshnessLedgerOptions {
  /** When configured, `recordSync()` signs every receipt it creates. */
  signer?: PrincipalKeypair;
  /** Default freshness window for receipts that omit `staleAfterMs`. */
  defaultStaleAfterMs?: number;
  /** Injectable clock used for default `completedAt` / evaluation times. */
  now?: () => number;
}

/** Default freshness window: five minutes. */
export const DEFAULT_SOURCE_STALE_AFTER_MS = 5 * 60_000;

const SOURCE_SYNC_STATUSES: readonly SourceSyncStatus[] = [
  "complete",
  "partial",
  "auth_revoked",
  "error",
];

const RECEIPT_SCHEMA = "cortex/source-sync-receipt@1";

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function conflict(message: string): CortexError {
  return new CortexError("conflict", message);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${label} must be a non-empty string`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalid(`${label} must be a non-negative integer`);
  }
  return value;
}

function requireFiniteNonNegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid(`${label} must be a finite non-negative number`);
  }
  return value;
}

function requireStatus(value: unknown, label: string): SourceSyncStatus {
  if (
    typeof value !== "string" ||
    !(SOURCE_SYNC_STATUSES as readonly string[]).includes(value)
  ) {
    throw invalid(`${label} must be one of ${SOURCE_SYNC_STATUSES.join(", ")}`);
  }
  return value as SourceSyncStatus;
}

function requireCursor(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalid(`${label} must be a string or null`);
  return value;
}

function normalizeReceiptFields(input: {
  sourceId: unknown;
  scopeId: unknown;
  epoch: unknown;
  cursor: unknown;
  itemsSeen: unknown;
  itemsUpdated: unknown;
  itemsRemoved: unknown;
  status: unknown;
  completedAt: unknown;
  staleAfterMs: unknown;
}): SourceSyncReceiptFields {
  return {
    sourceId: requireNonEmptyString(input.sourceId, "sourceId"),
    scopeId: requireNonEmptyString(input.scopeId, "scopeId"),
    epoch: requireNonNegativeInteger(input.epoch, "epoch"),
    cursor: requireCursor(input.cursor, "cursor"),
    itemsSeen: requireNonNegativeInteger(input.itemsSeen, "itemsSeen"),
    itemsUpdated: requireNonNegativeInteger(input.itemsUpdated, "itemsUpdated"),
    itemsRemoved: requireNonNegativeInteger(input.itemsRemoved, "itemsRemoved"),
    status: requireStatus(input.status, "status"),
    completedAt: requireFiniteNonNegative(input.completedAt, "completedAt"),
    staleAfterMs: requireFiniteNonNegative(input.staleAfterMs, "staleAfterMs"),
  };
}

function receiptDigestPayload(fields: SourceSyncReceiptFields): SourceSyncReceiptFields {
  return {
    sourceId: fields.sourceId,
    scopeId: fields.scopeId,
    epoch: fields.epoch,
    cursor: fields.cursor,
    itemsSeen: fields.itemsSeen,
    itemsUpdated: fields.itemsUpdated,
    itemsRemoved: fields.itemsRemoved,
    status: fields.status,
    completedAt: fields.completedAt,
    staleAfterMs: fields.staleAfterMs,
  };
}

function digestForFields(fields: SourceSyncReceiptFields): string {
  return sha256Hex(canonicalize(receiptDigestPayload(fields)));
}

function receiptSigningPayload(
  fields: SourceSyncReceiptFields,
  receiptDigest: string,
): Record<string, unknown> {
  return {
    schema: RECEIPT_SCHEMA,
    receiptDigest,
    ...receiptDigestPayload(fields),
  };
}

function validateSigner(signer: unknown): PrincipalKeypair {
  if (signer === null || typeof signer !== "object") {
    throw invalid("signer must be a principal keypair");
  }
  const candidate = signer as Partial<PrincipalKeypair>;
  if (typeof candidate.principalId !== "string" || candidate.principalId.trim().length === 0) {
    throw invalid("signer.principalId is required");
  }
  if (typeof candidate.privateKeyPem !== "string" || candidate.privateKeyPem.length === 0) {
    throw invalid("signer.privateKeyPem is required");
  }
  if (typeof candidate.publicKeyPem !== "string" || candidate.publicKeyPem.length === 0) {
    throw invalid("signer.publicKeyPem is required");
  }
  if (typeof candidate.keyId !== "string" || candidate.keyId.length === 0) {
    throw invalid("signer.keyId is required");
  }
  return candidate as PrincipalKeypair;
}

/**
 * Build a content-addressed source sync receipt.
 *
 * The digest covers the exact receipt tuple (source, scope, epoch, cursor,
 * counters, status, completion time and freshness window). Supplying a signer
 * binds that digest to an Ed25519 signature over the canonical payload.
 */
export function buildSourceSyncReceipt(
  input: BuildSourceSyncReceiptInput,
): SourceSyncReceipt {
  if (input === null || typeof input !== "object") {
    throw invalid("receipt input must be an object");
  }
  const fields = normalizeReceiptFields({
    sourceId: input.sourceId,
    scopeId: input.scopeId,
    epoch: input.epoch,
    cursor: input.cursor,
    itemsSeen: input.itemsSeen,
    itemsUpdated: input.itemsUpdated,
    itemsRemoved: input.itemsRemoved,
    status: input.status,
    completedAt: input.completedAt,
    staleAfterMs: input.staleAfterMs,
  });
  const receiptDigest = digestForFields(fields);
  const receipt: SourceSyncReceipt = { ...fields, receiptDigest };
  if (input.signer !== undefined) {
    const signer = validateSigner(input.signer);
    receipt.signedBy = signer.principalId;
    receipt.signerKeyId = signer.keyId;
    receipt.signature = signPayload(
      canonicalize(receiptSigningPayload(fields, receiptDigest)),
      signer.privateKeyPem,
    );
  }
  return receipt;
}

/**
 * Verify a receipt's digest and structural integrity.
 *
 * When `publicKeyPem` is supplied the receipt must carry a valid Ed25519
 * signature over its digest-bound canonical payload; a missing, truncated or
 * tampered field fails closed. Never throws.
 */
export function verifySourceSyncReceipt(
  receipt: SourceSyncReceipt | null | undefined,
  publicKeyPem?: string,
): boolean {
  if (receipt === null || receipt === undefined || typeof receipt !== "object") {
    return false;
  }
  let fields: SourceSyncReceiptFields;
  try {
    fields = normalizeReceiptFields({
      sourceId: receipt.sourceId,
      scopeId: receipt.scopeId,
      epoch: receipt.epoch,
      cursor: receipt.cursor,
      itemsSeen: receipt.itemsSeen,
      itemsUpdated: receipt.itemsUpdated,
      itemsRemoved: receipt.itemsRemoved,
      status: receipt.status,
      completedAt: receipt.completedAt,
      staleAfterMs: receipt.staleAfterMs,
    });
  } catch {
    return false;
  }
  if (
    typeof receipt.receiptDigest !== "string" ||
    receipt.receiptDigest.length === 0 ||
    receipt.receiptDigest !== digestForFields(fields)
  ) {
    return false;
  }
  const hasAnySignatureField =
    receipt.signedBy !== undefined ||
    receipt.signerKeyId !== undefined ||
    receipt.signature !== undefined;
  if (hasAnySignatureField) {
    if (
      typeof receipt.signedBy !== "string" ||
      receipt.signedBy.length === 0 ||
      typeof receipt.signerKeyId !== "string" ||
      receipt.signerKeyId.length === 0 ||
      typeof receipt.signature !== "string" ||
      receipt.signature.length === 0
    ) {
      return false;
    }
  }
  if (publicKeyPem !== undefined) {
    if (
      typeof publicKeyPem !== "string" ||
      publicKeyPem.length === 0 ||
      typeof receipt.signature !== "string" ||
      receipt.signature.length === 0
    ) {
      return false;
    }
    try {
      return verifySignature(
        canonicalize(receiptSigningPayload(fields, receipt.receiptDigest)),
        receipt.signature,
        publicKeyPem,
      );
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Map a receipt to its recall-visible freshness tag.
 *
 * Precedence is strict and fail-closed: revoked access dominates everything,
 * a partial sweep is never called fresh, an errored/missing/invalid receipt is
 * `stale`, and only a complete sweep within `staleAfterMs` is `fresh`.
 */
export function evaluateSourceFreshness(
  receipt: SourceSyncReceipt | null | undefined,
  nowMs: number,
): SourceFreshnessTag {
  if (receipt === null || receipt === undefined || typeof receipt !== "object") {
    return "stale";
  }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return "stale";
  if (receipt.status === "auth_revoked") return "access_revoked";
  if (receipt.status === "partial") return "partial_sweep";
  if (receipt.status === "error") return "stale";
  if (receipt.status !== "complete") return "stale";
  if (
    typeof receipt.completedAt !== "number" ||
    !Number.isFinite(receipt.completedAt) ||
    receipt.completedAt < 0 ||
    typeof receipt.staleAfterMs !== "number" ||
    !Number.isFinite(receipt.staleAfterMs) ||
    receipt.staleAfterMs < 0
  ) {
    return "stale";
  }
  const ageMs = nowMs - receipt.completedAt;
  if (ageMs >= receipt.staleAfterMs) return "stale";
  return "fresh";
}

/** Structured explanation behind {@link evaluateSourceFreshness}. Never throws. */
export function evaluateSourceFreshnessDetail(
  receipt: SourceSyncReceipt | null | undefined,
  nowMs: number,
): SourceFreshnessDetail {
  const reasons: string[] = [];
  if (receipt === null || receipt === undefined || typeof receipt !== "object") {
    reasons.push("missing_receipt");
    return {
      tag: "stale",
      valid: false,
      ageMs: Number.NaN,
      staleAt: null,
      completeCurrent: false,
      stale: true,
      truncated: false,
      accessRevoked: false,
      reasons,
    };
  }
  const valid =
    typeof nowMs === "number" &&
    Number.isFinite(nowMs) &&
    typeof receipt.completedAt === "number" &&
    Number.isFinite(receipt.completedAt) &&
    receipt.completedAt >= 0 &&
    typeof receipt.staleAfterMs === "number" &&
    Number.isFinite(receipt.staleAfterMs) &&
    receipt.staleAfterMs >= 0 &&
    (SOURCE_SYNC_STATUSES as readonly string[]).includes(receipt.status);
  const tag = evaluateSourceFreshness(receipt, nowMs);
  const ageMs = valid ? nowMs - receipt.completedAt : Number.NaN;
  const staleAt = valid ? receipt.completedAt + receipt.staleAfterMs : null;
  const truncated = receipt.status === "partial";
  const accessRevoked = receipt.status === "auth_revoked";
  const stale = tag === "stale";
  const completeCurrent = tag === "fresh";

  if (!valid) reasons.push("invalid_receipt_fields");
  if (accessRevoked) reasons.push("credentials_revoked");
  if (truncated) reasons.push("truncated_sweep");
  if (receipt.status === "error") reasons.push("last_sync_errored");
  if (
    valid &&
    receipt.status === "complete" &&
    ageMs >= receipt.staleAfterMs
  ) {
    reasons.push("stale_after_ms_elapsed");
  }
  if (tag === "fresh") reasons.push("complete_and_current");

  return {
    tag,
    valid,
    ageMs,
    staleAt,
    completeCurrent,
    stale,
    truncated,
    accessRevoked,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Freshness ledger
// ---------------------------------------------------------------------------

/**
 * In-memory per-source receipt ledger with monotonic freshness epochs.
 *
 * Epochs only move forward: a regressing epoch is a conflict (an older sync
 * finishing late must never overwrite a newer receipt). Replaying the exact
 * same receipt digest at the same epoch is idempotent. A source cannot switch
 * scope without a conflict.
 */
export class SourceFreshnessLedger {
  private readonly signer?: PrincipalKeypair;
  private readonly defaultStaleAfterMs: number;
  private readonly nowFn: () => number;
  private readonly receipts = new Map<string, SourceSyncReceipt[]>();

  constructor(options: SourceFreshnessLedgerOptions = {}) {
    if (options.signer !== undefined) {
      this.signer = validateSigner(options.signer);
    }
    this.defaultStaleAfterMs = requireFiniteNonNegative(
      options.defaultStaleAfterMs ?? DEFAULT_SOURCE_STALE_AFTER_MS,
      "defaultStaleAfterMs",
    );
    if (options.now !== undefined && typeof options.now !== "function") {
      throw invalid("now must be a function");
    }
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Next monotonic epoch for a source (1 when no receipt exists yet). */
  nextEpoch(sourceId: string): number {
    const id = requireNonEmptyString(sourceId, "sourceId");
    const latest = this.latest(id);
    return latest ? latest.epoch + 1 : 1;
  }

  /**
   * Build, sign (when configured) and record one receipt.
   *
   * `epoch` defaults to {@link nextEpoch}; an explicit epoch must still be
   * strictly greater than the source's latest epoch.
   */
  recordSync(input: SourceSyncReceiptInput): SourceSyncReceipt {
    if (input === null || typeof input !== "object") {
      throw invalid("receipt input must be an object");
    }
    const sourceId = requireNonEmptyString(input.sourceId, "sourceId");
    const scopeId = requireNonEmptyString(input.scopeId, "scopeId");
    const epoch =
      input.epoch === undefined
        ? this.nextEpoch(sourceId)
        : requireNonNegativeInteger(input.epoch, "epoch");
    const completedAt =
      input.completedAt === undefined
        ? requireFiniteNonNegative(this.nowFn(), "completedAt")
        : requireFiniteNonNegative(input.completedAt, "completedAt");
    const staleAfterMs =
      input.staleAfterMs === undefined
        ? this.defaultStaleAfterMs
        : requireFiniteNonNegative(input.staleAfterMs, "staleAfterMs");
    const receipt = buildSourceSyncReceipt({
      sourceId,
      scopeId,
      epoch,
      cursor: input.cursor,
      itemsSeen: input.itemsSeen,
      itemsUpdated: input.itemsUpdated,
      itemsRemoved: input.itemsRemoved,
      status: input.status,
      completedAt,
      staleAfterMs,
      ...(this.signer !== undefined ? { signer: this.signer } : {}),
    });
    return this.recordReceipt(receipt);
  }

  /**
   * Record an already-built receipt, validating its digest, provenance and
   * monotonic epoch. Idempotent for an identical replay.
   */
  recordReceipt(receipt: SourceSyncReceipt): SourceSyncReceipt {
    if (!verifySourceSyncReceipt(receipt)) {
      throw invalid("source sync receipt digest is invalid");
    }
    const fields = normalizeReceiptFields({
      sourceId: receipt.sourceId,
      scopeId: receipt.scopeId,
      epoch: receipt.epoch,
      cursor: receipt.cursor,
      itemsSeen: receipt.itemsSeen,
      itemsUpdated: receipt.itemsUpdated,
      itemsRemoved: receipt.itemsRemoved,
      status: receipt.status,
      completedAt: receipt.completedAt,
      staleAfterMs: receipt.staleAfterMs,
    });
    if (
      this.signer !== undefined &&
      receipt.signedBy === this.signer.principalId &&
      !verifySourceSyncReceipt(receipt, this.signer.publicKeyPem)
    ) {
      throw invalid("source sync receipt signature is invalid");
    }
    const history = this.receipts.get(fields.sourceId);
    const latest = history && history.length > 0 ? history[history.length - 1] : undefined;
    if (latest !== undefined) {
      if (latest.scopeId !== fields.scopeId) {
        throw conflict(
          `source ${fields.sourceId} scope ${fields.scopeId} conflicts with ${latest.scopeId}`,
        );
      }
      if (fields.epoch < latest.epoch) {
        throw conflict(
          `source ${fields.sourceId} epoch ${fields.epoch} predates latest epoch ${latest.epoch}`,
        );
      }
      if (fields.epoch === latest.epoch) {
        if (latest.receiptDigest === receipt.receiptDigest) {
          // Idempotent replay of the exact same receipt.
          return latest;
        }
        throw conflict(
          `source ${fields.sourceId} epoch ${fields.epoch} already records a different receipt`,
        );
      }
    }
    const normalized: SourceSyncReceipt = {
      ...fields,
      receiptDigest: receipt.receiptDigest,
      ...(receipt.signedBy !== undefined ? { signedBy: receipt.signedBy } : {}),
      ...(receipt.signerKeyId !== undefined ? { signerKeyId: receipt.signerKeyId } : {}),
      ...(receipt.signature !== undefined ? { signature: receipt.signature } : {}),
    };
    const list = history ?? [];
    list.push(normalized);
    if (list.length > 256) {
      list.splice(0, list.length - 256);
    }
    this.receipts.set(fields.sourceId, list);
    return normalized;
  }

  /** Latest receipt for a source, if any. */
  latest(sourceId: string): SourceSyncReceipt | undefined {
    const history = this.receipts.get(sourceId);
    if (!history || history.length === 0) return undefined;
    return history[history.length - 1];
  }

  /** Full epoch-ordered receipt history for one source (defensive copy). */
  history(sourceId: string): SourceSyncReceipt[] {
    return [...(this.receipts.get(sourceId) ?? [])];
  }

  /** Latest receipt per source, optionally filtered by scope, sorted by source id. */
  listLatest(scopeId?: string): SourceSyncReceipt[] {
    const out: SourceSyncReceipt[] = [];
    for (const sourceId of [...this.receipts.keys()].sort(compareText)) {
      const latest = this.latest(sourceId);
      if (!latest) continue;
      if (scopeId !== undefined && latest.scopeId !== scopeId) continue;
      out.push(latest);
    }
    return out;
  }

  /**
   * Recall-visible freshness tag for a source at `nowMs`. An unknown source
   * fails closed as `stale`.
   */
  evaluate(sourceId: string, nowMs: number = this.nowFn()): SourceFreshnessTag {
    return evaluateSourceFreshness(this.latest(sourceId), nowMs);
  }

  /** Recall-visible freshness metadata for one source at `nowMs`. */
  recallMetadata(sourceId: string, nowMs: number = this.nowFn()): SourceFreshnessMetadata {
    const receipt = this.latest(sourceId);
    const tag = evaluateSourceFreshness(receipt, nowMs);
    const valid =
      receipt !== undefined &&
      typeof nowMs === "number" &&
      Number.isFinite(nowMs) &&
      typeof receipt.completedAt === "number" &&
      Number.isFinite(receipt.completedAt) &&
      typeof receipt.staleAfterMs === "number" &&
      Number.isFinite(receipt.staleAfterMs);
    return {
      sourceId,
      scopeId: receipt?.scopeId ?? null,
      epoch: receipt?.epoch ?? null,
      freshnessTag: tag,
      completeCurrent: tag === "fresh",
      stale: tag === "stale",
      truncated: tag === "partial_sweep",
      accessRevoked: tag === "access_revoked",
      completedAt: receipt?.completedAt ?? null,
      staleAt: valid ? receipt.completedAt + receipt.staleAfterMs : null,
      staleAfterMs: receipt?.staleAfterMs ?? null,
      ageMs: valid ? nowMs - receipt.completedAt : null,
      cursor: receipt?.cursor ?? null,
      receiptDigest: receipt?.receiptDigest ?? null,
      signed: receipt?.signature !== undefined,
    };
  }

  /** Re-verify every stored receipt's digest (and signature when a key is given). */
  verifyAll(publicKeyPem?: string): {
    ok: boolean;
    checked: number;
    failures: string[];
  } {
    const failures: string[] = [];
    let checked = 0;
    for (const sourceId of [...this.receipts.keys()].sort(compareText)) {
      for (const receipt of this.receipts.get(sourceId) ?? []) {
        checked += 1;
        if (!verifySourceSyncReceipt(receipt, publicKeyPem)) {
          failures.push(`${sourceId}:${receipt.epoch}`);
        }
      }
    }
    return { ok: failures.length === 0, checked, failures };
  }
}

// ---------------------------------------------------------------------------
// Rename-safe reconciliation planner
// ---------------------------------------------------------------------------

/** Sweep completion state that decides whether unseen prior items are deleted. */
export type RenameSafeSweepStatus =
  | "complete"
  | "partial"
  | "aborted"
  | "auth_revoked"
  | "error";

export type DeferAbsenceReason =
  | "partial_sweep"
  | "truncated_sweep"
  | "aborted_sweep"
  | "auth_revoked_sweep"
  | "error_sweep";

/** Previously synced document tracked by the connector watermark. */
export interface PriorSourceDocument {
  externalId: string;
  sourceUri: string;
  contentHash: string;
  revision?: string;
}

/** Document observed during the current sweep. */
export interface ObservedSourceDocument {
  externalId: string;
  sourceUri: string;
  contentHash: string;
  revision?: string;
}

export interface RecordOperation {
  kind: "record";
  externalId: string;
  sourceUri: string;
  contentHash: string;
  revision: string | null;
}

export interface UpdateOperation {
  kind: "update";
  externalId: string;
  priorExternalId: string;
  sourceUri: string;
  contentHash: string;
  priorContentHash: string;
  priorRevision: string | null;
  revision: string | null;
  supersedePrior: true;
  writeValueTombstone: false;
}

export interface SupersedeMoveOperation {
  kind: "supersede_move";
  externalId: string;
  priorExternalId: string;
  fromSourceUri: string;
  toSourceUri: string;
  contentHash: string;
  priorContentHash: string;
  priorRevision: string | null;
  revision: string | null;
  /** Prior revision linked onto the new URI (falls back to prior content hash). */
  linkedRevision: string;
  contentIdentical: boolean;
  linkPriorRevision: true;
  retireOldUri: "supersede";
  writeValueTombstone: false;
  tombstone: false;
}

export interface WithdrawalOperation {
  kind: "withdraw";
  externalId: string;
  sourceUri: string;
  contentHash: string;
  reason: "genuine_delete";
  retireOldUri: "forget_exact_uri";
  writeValueTombstone: true;
  tombstone: true;
}

export interface DeferAbsenceOperation {
  kind: "defer_absence";
  externalId: string;
  sourceUri: string;
  contentHash: string;
  reason: DeferAbsenceReason;
  writeValueTombstone: false;
  tombstone: false;
}

export type RenameSafeSyncOperation =
  | RecordOperation
  | UpdateOperation
  | SupersedeMoveOperation
  | WithdrawalOperation
  | DeferAbsenceOperation;

export interface RenameSafeSyncPlanInput {
  prior: readonly PriorSourceDocument[];
  observed: readonly ObservedSourceDocument[];
  sweepStatus: RenameSafeSweepStatus;
  /**
   * Set when the upstream iterator signalled truncation even if the sweep
   * otherwise looked complete. Forces fail-closed deferral of unseen items.
   */
  truncated?: boolean;
}

export interface RenameSafeSyncPlanCounts {
  untouched: number;
  created: number;
  updated: number;
  moved: number;
  withdrawn: number;
  deferred: number;
}

export interface RenameSafeSyncPlan {
  sweepStatus: RenameSafeSweepStatus;
  truncated: boolean;
  /** True only for an untruncated `complete` sweep. */
  completeSweep: boolean;
  operations: RenameSafeSyncOperation[];
  counts: RenameSafeSyncPlanCounts;
  /** True when at least one unseen prior document was retained instead of deleted. */
  failClosed: boolean;
}

const SWEEP_STATUSES: readonly RenameSafeSweepStatus[] = [
  "complete",
  "partial",
  "aborted",
  "auth_revoked",
  "error",
];

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validatePriorDocuments(
  prior: readonly PriorSourceDocument[],
): PriorSourceDocument[] {
  if (!Array.isArray(prior)) throw invalid("prior must be an array");
  const uris = new Set<string>();
  const externalIds = new Set<string>();
  const out: PriorSourceDocument[] = [];
  for (const raw of prior) {
    if (raw === null || typeof raw !== "object") {
      throw invalid("prior document must be an object");
    }
    const externalId = requireNonEmptyString(raw.externalId, "prior.externalId");
    const sourceUri = requireNonEmptyString(raw.sourceUri, "prior.sourceUri");
    const contentHash = requireNonEmptyString(raw.contentHash, "prior.contentHash");
    if (raw.revision !== undefined && typeof raw.revision !== "string") {
      throw invalid("prior.revision must be a string when present");
    }
    if (uris.has(sourceUri)) throw invalid(`duplicate prior sourceUri ${sourceUri}`);
    if (externalIds.has(externalId)) {
      throw invalid(`duplicate prior externalId ${externalId}`);
    }
    uris.add(sourceUri);
    externalIds.add(externalId);
    out.push({
      externalId,
      sourceUri,
      contentHash,
      ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
    });
  }
  return out.sort((a, b) => compareText(a.sourceUri, b.sourceUri));
}

function validateObservedDocuments(
  observed: readonly ObservedSourceDocument[],
): ObservedSourceDocument[] {
  if (!Array.isArray(observed)) throw invalid("observed must be an array");
  const uris = new Set<string>();
  const externalIds = new Set<string>();
  const out: ObservedSourceDocument[] = [];
  for (const raw of observed) {
    if (raw === null || typeof raw !== "object") {
      throw invalid("observed document must be an object");
    }
    const externalId = requireNonEmptyString(raw.externalId, "observed.externalId");
    const sourceUri = requireNonEmptyString(raw.sourceUri, "observed.sourceUri");
    const contentHash = requireNonEmptyString(raw.contentHash, "observed.contentHash");
    if (raw.revision !== undefined && typeof raw.revision !== "string") {
      throw invalid("observed.revision must be a string when present");
    }
    if (uris.has(sourceUri)) throw invalid(`duplicate observed sourceUri ${sourceUri}`);
    if (externalIds.has(externalId)) {
      throw invalid(`duplicate observed externalId ${externalId}`);
    }
    uris.add(sourceUri);
    externalIds.add(externalId);
    out.push({
      externalId,
      sourceUri,
      contentHash,
      ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
    });
  }
  return out.sort((a, b) => compareText(a.sourceUri, b.sourceUri));
}

function deferReasonFor(
  sweepStatus: RenameSafeSweepStatus,
  truncated: boolean,
): DeferAbsenceReason {
  if (truncated) return "truncated_sweep";
  switch (sweepStatus) {
    case "partial":
      return "partial_sweep";
    case "aborted":
      return "aborted_sweep";
    case "auth_revoked":
      return "auth_revoked_sweep";
    case "error":
      return "error_sweep";
    default:
      return "partial_sweep";
  }
}

/**
 * Plan rename-safe sync operations from the prior watermark and a sweep's
 * observed documents.
 *
 * A pure rename is matched by identical `contentHash` at a new URI whose old
 * URI is missing (or by a stable `externalId` moving to a new URI) and emits
 * `supersede_move` with `writeValueTombstone: false`. A complete sweep emits
 * `withdraw` with `tombstone: true` for genuinely missing prior documents,
 * while any partial/aborted/errored/revoked/truncated sweep emits
 * `defer_absence` and never deletes unseen items.
 *
 * Output order is deterministic: moves, updates, records, withdrawals,
 * deferred absences (each group sorted by URI).
 */
export function planRenameSafeSyncOperations(
  input: RenameSafeSyncPlanInput,
): RenameSafeSyncPlan {
  if (input === null || typeof input !== "object") {
    throw invalid("reconciliation input must be an object");
  }
  if (
    typeof input.sweepStatus !== "string" ||
    !(SWEEP_STATUSES as readonly string[]).includes(input.sweepStatus)
  ) {
    throw invalid(`sweepStatus must be one of ${SWEEP_STATUSES.join(", ")}`);
  }
  if (input.truncated !== undefined && typeof input.truncated !== "boolean") {
    throw invalid("truncated must be a boolean when present");
  }
  const truncated = input.truncated === true;
  const completeSweep = input.sweepStatus === "complete" && !truncated;

  const prior = validatePriorDocuments(input.prior);
  const observed = validateObservedDocuments(input.observed);

  const priorByUri = new Map<string, PriorSourceDocument>();
  const priorByExternalId = new Map<string, PriorSourceDocument>();
  for (const doc of prior) {
    priorByUri.set(doc.sourceUri, doc);
    priorByExternalId.set(doc.externalId, doc);
  }

  const consumedPriorUris = new Set<string>();
  const observedUrisHandled = new Set<string>();
  const moves: Array<{ obs: ObservedSourceDocument; prior: PriorSourceDocument }> = [];
  const updates: Array<{ obs: ObservedSourceDocument; prior: PriorSourceDocument }> = [];
  const records: ObservedSourceDocument[] = [];
  const withdrawals: PriorSourceDocument[] = [];
  const deferrals: PriorSourceDocument[] = [];
  let untouched = 0;

  // 1. Same URI: unchanged or in-place update.
  for (const obs of observed) {
    const previous = priorByUri.get(obs.sourceUri);
    if (!previous) continue;
    observedUrisHandled.add(obs.sourceUri);
    consumedPriorUris.add(previous.sourceUri);
    if (
      previous.contentHash === obs.contentHash &&
      previous.externalId === obs.externalId
    ) {
      untouched += 1;
      continue;
    }
    updates.push({ obs, prior: previous });
  }

  // 2. Moved documents: first match a stable externalId, then match an exact
  //    content hash at a new URI with the old URI missing (pure rename).
  const remainingObserved = observed.filter(
    (obs) => !observedUrisHandled.has(obs.sourceUri),
  );
  const movedObservedUris = new Set<string>();

  for (const obs of remainingObserved) {
    const previous = priorByExternalId.get(obs.externalId);
    if (!previous || consumedPriorUris.has(previous.sourceUri)) continue;
    moves.push({ obs, prior: previous });
    consumedPriorUris.add(previous.sourceUri);
    movedObservedUris.add(obs.sourceUri);
  }

  const priorByHash = new Map<string, PriorSourceDocument[]>();
  for (const doc of prior) {
    if (consumedPriorUris.has(doc.sourceUri)) continue;
    const bucket = priorByHash.get(doc.contentHash) ?? [];
    bucket.push(doc);
    priorByHash.set(doc.contentHash, bucket);
  }
  for (const bucket of priorByHash.values()) {
    bucket.sort((a, b) => compareText(a.sourceUri, b.sourceUri));
  }

  for (const obs of remainingObserved) {
    if (movedObservedUris.has(obs.sourceUri)) continue;
    const bucket = priorByHash.get(obs.contentHash);
    if (!bucket || bucket.length === 0) continue;
    const previous = bucket.shift();
    if (!previous) continue;
    moves.push({ obs, prior: previous });
    consumedPriorUris.add(previous.sourceUri);
    movedObservedUris.add(obs.sourceUri);
  }

  // 3. Remaining observed documents are genuinely new creates.
  for (const obs of remainingObserved) {
    if (!movedObservedUris.has(obs.sourceUri)) records.push(obs);
  }

  // 4. Remaining prior documents: delete only on an untruncated complete sweep.
  for (const previous of prior) {
    if (consumedPriorUris.has(previous.sourceUri)) continue;
    if (completeSweep) withdrawals.push(previous);
    else deferrals.push(previous);
  }

  const moveOperations: SupersedeMoveOperation[] = moves
    .map(({ obs, prior: previous }) => {
      const priorRevision = previous.revision ?? null;
      return {
        kind: "supersede_move" as const,
        externalId: obs.externalId,
        priorExternalId: previous.externalId,
        fromSourceUri: previous.sourceUri,
        toSourceUri: obs.sourceUri,
        contentHash: obs.contentHash,
        priorContentHash: previous.contentHash,
        priorRevision,
        revision: obs.revision ?? null,
        linkedRevision: priorRevision ?? previous.contentHash,
        contentIdentical: previous.contentHash === obs.contentHash,
        linkPriorRevision: true as const,
        retireOldUri: "supersede" as const,
        writeValueTombstone: false as const,
        tombstone: false as const,
      };
    })
    .sort(
      (a, b) =>
        compareText(a.fromSourceUri, b.fromSourceUri) ||
        compareText(a.toSourceUri, b.toSourceUri) ||
        compareText(a.externalId, b.externalId),
    );

  const updateOperations: UpdateOperation[] = updates
    .map(({ obs, prior: previous }) => ({
      kind: "update" as const,
      externalId: obs.externalId,
      priorExternalId: previous.externalId,
      sourceUri: obs.sourceUri,
      contentHash: obs.contentHash,
      priorContentHash: previous.contentHash,
      priorRevision: previous.revision ?? null,
      revision: obs.revision ?? null,
      supersedePrior: true as const,
      writeValueTombstone: false as const,
    }))
    .sort((a, b) => compareText(a.sourceUri, b.sourceUri));

  const recordOperations: RecordOperation[] = records
    .map((obs) => ({
      kind: "record" as const,
      externalId: obs.externalId,
      sourceUri: obs.sourceUri,
      contentHash: obs.contentHash,
      revision: obs.revision ?? null,
    }))
    .sort((a, b) => compareText(a.sourceUri, b.sourceUri));

  const withdrawalOperations: WithdrawalOperation[] = withdrawals
    .map((previous) => ({
      kind: "withdraw" as const,
      externalId: previous.externalId,
      sourceUri: previous.sourceUri,
      contentHash: previous.contentHash,
      reason: "genuine_delete" as const,
      retireOldUri: "forget_exact_uri" as const,
      writeValueTombstone: true as const,
      tombstone: true as const,
    }))
    .sort((a, b) => compareText(a.sourceUri, b.sourceUri));

  const deferralReason = deferReasonFor(input.sweepStatus, truncated);
  const deferralOperations: DeferAbsenceOperation[] = deferrals
    .map((previous) => ({
      kind: "defer_absence" as const,
      externalId: previous.externalId,
      sourceUri: previous.sourceUri,
      contentHash: previous.contentHash,
      reason: deferralReason,
      writeValueTombstone: false as const,
      tombstone: false as const,
    }))
    .sort((a, b) => compareText(a.sourceUri, b.sourceUri));

  const operations: RenameSafeSyncOperation[] = [
    ...moveOperations,
    ...updateOperations,
    ...recordOperations,
    ...withdrawalOperations,
    ...deferralOperations,
  ];

  return {
    sweepStatus: input.sweepStatus,
    truncated,
    completeSweep,
    operations,
    counts: {
      untouched,
      created: recordOperations.length,
      updated: updateOperations.length,
      moved: moveOperations.length,
      withdrawn: withdrawalOperations.length,
      deferred: deferralOperations.length,
    },
    failClosed: deferralOperations.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Deterministic churn oracle
// ---------------------------------------------------------------------------

export type SourceChurnScenario =
  | "create"
  | "edit"
  | "pure_rename"
  | "delete"
  | "partial_sweep"
  | "auth_revoked"
  | "recovery";

export interface SourceChurnOracleOptions {
  /** Optional signer; a service keypair is generated by default. */
  signer?: PrincipalKeypair;
  /** Freshness window applied to receipts in the oracle. */
  staleAfterMs?: number;
  /** Base clock for all scenario steps. */
  nowMs?: number;
}

export interface SourceChurnOracleStepResult {
  scenario: SourceChurnScenario;
  step: number;
  status: RenameSafeSweepStatus;
  truncated: boolean;
  freshnessTag: SourceFreshnessTag;
  /** Result of the optional post-step TTL check, if the scenario defines one. */
  staleCheckTag: SourceFreshnessTag | null;
  operationKinds: RenameSafeSyncOperation["kind"][];
  activeSourceUris: string[];
  tombstonedContentHashes: string[];
  receiptDigest: string;
  epoch: number;
  passed: boolean;
  failures: string[];
}

export interface SourceChurnOracleResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  scenarios: SourceChurnScenario[];
  steps: SourceChurnOracleStepResult[];
  verifiedReceipts: number;
  recoveryVerified: boolean;
  reportDigest: string;
}

interface OracleStaleCheck {
  afterMs: number;
  expectedFreshness: SourceFreshnessTag;
}

interface OracleStepSpec {
  status: RenameSafeSweepStatus;
  truncated?: boolean;
  observed: readonly ObservedSourceDocument[];
  nowOffsetMs: number;
  expectedFreshness: SourceFreshnessTag;
  expectedOperations: readonly RenameSafeSyncOperation["kind"][];
  expectedActiveSourceUris: readonly string[];
  expectedTombstoneHashes: readonly string[];
  expectedDeferredSourceUris?: readonly string[];
  expectedMove?: {
    fromSourceUri: string;
    toSourceUri: string;
    priorRevision: string | null;
    linkedRevision: string;
    contentIdentical: boolean;
  };
  staleCheck?: OracleStaleCheck;
}

interface OracleScenarioSpec {
  scenario: SourceChurnScenario;
  sourceId: string;
  prior: readonly PriorSourceDocument[];
  steps: readonly OracleStepSpec[];
}

interface SimulatedDocument {
  externalId: string;
  sourceUri: string;
  contentHash: string;
  revision?: string;
  priorSourceUri?: string;
  priorRevision?: string | null;
  linkedRevision?: string;
}

class SimulatedSourceStore {
  readonly active = new Map<string, SimulatedDocument>();
  readonly tombstones = new Set<string>();

  constructor(prior: readonly PriorSourceDocument[]) {
    for (const doc of prior) {
      this.active.set(doc.sourceUri, {
        externalId: doc.externalId,
        sourceUri: doc.sourceUri,
        contentHash: doc.contentHash,
        ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
      });
    }
  }

  apply(operation: RenameSafeSyncOperation): void {
    switch (operation.kind) {
      case "record": {
        if (this.active.has(operation.sourceUri)) {
          throw new Error(`record target already active: ${operation.sourceUri}`);
        }
        if (this.tombstones.has(operation.contentHash)) {
          throw new Error(`record blocked by value tombstone: ${operation.contentHash}`);
        }
        this.active.set(operation.sourceUri, {
          externalId: operation.externalId,
          sourceUri: operation.sourceUri,
          contentHash: operation.contentHash,
          ...(operation.revision !== null ? { revision: operation.revision } : {}),
        });
        return;
      }
      case "update": {
        const existing = this.active.get(operation.sourceUri);
        if (!existing) {
          throw new Error(`update target missing: ${operation.sourceUri}`);
        }
        if (this.tombstones.has(operation.contentHash)) {
          throw new Error(`update blocked by value tombstone: ${operation.contentHash}`);
        }
        // Supersession is an edit marker: the prior text is NOT tombstoned.
        this.active.set(operation.sourceUri, {
          externalId: operation.externalId,
          sourceUri: operation.sourceUri,
          contentHash: operation.contentHash,
          ...(operation.revision !== null ? { revision: operation.revision } : {}),
        });
        return;
      }
      case "supersede_move": {
        const existing = this.active.get(operation.fromSourceUri);
        if (!existing) {
          throw new Error(`move source missing: ${operation.fromSourceUri}`);
        }
        if (this.active.has(operation.toSourceUri)) {
          throw new Error(`move target already active: ${operation.toSourceUri}`);
        }
        if (this.tombstones.has(operation.contentHash)) {
          throw new Error(`moved content blocked by value tombstone: ${operation.contentHash}`);
        }
        this.active.delete(operation.fromSourceUri);
        this.active.set(operation.toSourceUri, {
          externalId: operation.externalId,
          sourceUri: operation.toSourceUri,
          contentHash: operation.contentHash,
          ...(operation.revision !== null ? { revision: operation.revision } : {}),
          priorSourceUri: operation.fromSourceUri,
          priorRevision: operation.priorRevision,
          linkedRevision: operation.linkedRevision,
        });
        return;
      }
      case "withdraw": {
        const existing = this.active.get(operation.sourceUri);
        if (!existing) {
          throw new Error(`withdraw target missing: ${operation.sourceUri}`);
        }
        const writesTombstone: boolean = operation.tombstone;
        if (!writesTombstone) {
          throw new Error(`withdraw must write a value tombstone: ${operation.sourceUri}`);
        }
        this.tombstones.add(operation.contentHash);
        this.active.delete(operation.sourceUri);
        return;
      }
      case "defer_absence": {
        if (!this.active.has(operation.sourceUri)) {
          throw new Error(`deferred absence missing prior: ${operation.sourceUri}`);
        }
        const writesTombstone: boolean = operation.tombstone;
        if (writesTombstone) {
          throw new Error(`deferred absence must not tombstone: ${operation.sourceUri}`);
        }
        return;
      }
    }
  }

  activeSourceUris(): string[] {
    return [...this.active.keys()].sort(compareText);
  }

  tombstoneHashes(): string[] {
    return [...this.tombstones].sort(compareText);
  }
}

function receiptStatusForSweep(
  status: RenameSafeSweepStatus,
  truncated: boolean,
): SourceSyncStatus {
  if (truncated) return "partial";
  switch (status) {
    case "complete":
      return "complete";
    case "partial":
      return "partial";
    case "auth_revoked":
      return "auth_revoked";
    case "aborted":
    case "error":
      return "error";
  }
}

function buildOracleScenarios(staleAfterMs: number): OracleScenarioSpec[] {
  const alphaUri = "drive://vault/alpha.md";
  const alphaRenamedUri = "drive://vault/archive/alpha-renamed.md";
  const betaUri = "drive://vault/beta.md";
  const gammaUri = "drive://vault/gamma.md";
  const hashAlphaV1 = sha256Hex("oracle:alpha:v1");
  const hashAlphaV2 = sha256Hex("oracle:alpha:v2");
  const hashBetaV1 = sha256Hex("oracle:beta:v1");
  const hashGammaV1 = sha256Hex("oracle:gamma:v1");

  const doc = (
    externalId: string,
    sourceUri: string,
    contentHash: string,
    revision: string,
  ): ObservedSourceDocument => ({ externalId, sourceUri, contentHash, revision });

  return [
    {
      scenario: "create",
      sourceId: "conn_oracle_create",
      prior: [],
      steps: [
        {
          status: "complete",
          observed: [doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1")],
          nowOffsetMs: 0,
          expectedFreshness: "fresh",
          expectedOperations: ["record"],
          expectedActiveSourceUris: [alphaUri],
          expectedTombstoneHashes: [],
          staleCheck: { afterMs: staleAfterMs, expectedFreshness: "stale" },
        },
      ],
    },
    {
      scenario: "edit",
      sourceId: "conn_oracle_edit",
      prior: [doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1")],
      steps: [
        {
          status: "complete",
          observed: [doc("ext_alpha", alphaUri, hashAlphaV2, "rev-2")],
          nowOffsetMs: 1000,
          expectedFreshness: "fresh",
          expectedOperations: ["update"],
          expectedActiveSourceUris: [alphaUri],
          expectedTombstoneHashes: [],
        },
      ],
    },
    {
      scenario: "pure_rename",
      sourceId: "conn_oracle_rename",
      prior: [doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1")],
      steps: [
        {
          status: "complete",
          observed: [doc("ext_alpha_renamed", alphaRenamedUri, hashAlphaV1, "rev-1")],
          nowOffsetMs: 1000,
          expectedFreshness: "fresh",
          expectedOperations: ["supersede_move"],
          expectedActiveSourceUris: [alphaRenamedUri],
          expectedTombstoneHashes: [],
          expectedMove: {
            fromSourceUri: alphaUri,
            toSourceUri: alphaRenamedUri,
            priorRevision: "rev-1",
            linkedRevision: "rev-1",
            contentIdentical: true,
          },
        },
        {
          status: "complete",
          observed: [doc("ext_alpha_renamed", alphaRenamedUri, hashAlphaV1, "rev-1")],
          nowOffsetMs: 2000,
          expectedFreshness: "fresh",
          expectedOperations: [],
          expectedActiveSourceUris: [alphaRenamedUri],
          expectedTombstoneHashes: [],
        },
      ],
    },
    {
      scenario: "delete",
      sourceId: "conn_oracle_delete",
      prior: [
        doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1"),
        doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
      ],
      steps: [
        {
          status: "complete",
          observed: [doc("ext_beta", betaUri, hashBetaV1, "rev-1")],
          nowOffsetMs: 1000,
          expectedFreshness: "fresh",
          expectedOperations: ["withdraw"],
          expectedActiveSourceUris: [betaUri],
          expectedTombstoneHashes: [hashAlphaV1],
        },
      ],
    },
    {
      scenario: "partial_sweep",
      sourceId: "conn_oracle_partial",
      prior: [
        doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1"),
        doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
        doc("ext_gamma", gammaUri, hashGammaV1, "rev-1"),
      ],
      steps: [
        {
          status: "partial",
          truncated: true,
          observed: [doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1")],
          nowOffsetMs: 1000,
          expectedFreshness: "partial_sweep",
          expectedOperations: ["defer_absence", "defer_absence"],
          expectedActiveSourceUris: [alphaUri, betaUri, gammaUri],
          expectedTombstoneHashes: [],
          expectedDeferredSourceUris: [betaUri, gammaUri],
        },
      ],
    },
    {
      scenario: "auth_revoked",
      sourceId: "conn_oracle_revoked",
      prior: [
        doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1"),
        doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
      ],
      steps: [
        {
          status: "auth_revoked",
          observed: [],
          nowOffsetMs: 1000,
          expectedFreshness: "access_revoked",
          expectedOperations: ["defer_absence", "defer_absence"],
          expectedActiveSourceUris: [alphaUri, betaUri],
          expectedTombstoneHashes: [],
          expectedDeferredSourceUris: [alphaUri, betaUri],
          staleCheck: { afterMs: staleAfterMs + 1, expectedFreshness: "access_revoked" },
        },
      ],
    },
    {
      scenario: "recovery",
      sourceId: "conn_oracle_recovery",
      prior: [
        doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1"),
        doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
      ],
      steps: [
        {
          status: "auth_revoked",
          observed: [],
          nowOffsetMs: 1000,
          expectedFreshness: "access_revoked",
          expectedOperations: ["defer_absence", "defer_absence"],
          expectedActiveSourceUris: [alphaUri, betaUri],
          expectedTombstoneHashes: [],
          expectedDeferredSourceUris: [alphaUri, betaUri],
        },
        {
          status: "partial",
          truncated: true,
          observed: [doc("ext_alpha", alphaUri, hashAlphaV1, "rev-1")],
          nowOffsetMs: 2000,
          expectedFreshness: "partial_sweep",
          expectedOperations: ["defer_absence"],
          expectedActiveSourceUris: [alphaUri, betaUri],
          expectedTombstoneHashes: [],
          expectedDeferredSourceUris: [betaUri],
        },
        {
          status: "complete",
          observed: [
            doc("ext_alpha", alphaUri, hashAlphaV2, "rev-2"),
            doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
            doc("ext_gamma", gammaUri, hashGammaV1, "rev-1"),
          ],
          nowOffsetMs: 3000,
          expectedFreshness: "fresh",
          expectedOperations: ["update", "record"],
          expectedActiveSourceUris: [alphaUri, betaUri, gammaUri],
          expectedTombstoneHashes: [],
        },
        {
          status: "complete",
          observed: [
            doc("ext_alpha", alphaUri, hashAlphaV2, "rev-2"),
            doc("ext_beta", betaUri, hashBetaV1, "rev-1"),
            doc("ext_gamma", gammaUri, hashGammaV1, "rev-1"),
          ],
          nowOffsetMs: 4000,
          expectedFreshness: "fresh",
          expectedOperations: [],
          expectedActiveSourceUris: [alphaUri, betaUri, gammaUri],
          expectedTombstoneHashes: [],
          staleCheck: { afterMs: staleAfterMs + 1, expectedFreshness: "stale" },
        },
      ],
    },
  ];
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * Deterministic, table-driven churn oracle.
 *
 * Executes create, edit, pure rename, genuine delete, partial sweep,
 * credential revocation and recovery/freshness-expiry scenarios through the
 * real receipt builder, freshness ledger and reconciliation planner, applying
 * every planned operation to a simulated value-tombstone store. Returns
 * structured pass/fail evidence plus a content-addressed report digest.
 */
export function runSourceChurnOracle(
  options: SourceChurnOracleOptions = {},
): SourceChurnOracleResult {
  const signer =
    options.signer ??
    generateKeypair("service:source-churn-oracle", "service");
  const staleAfterMs =
    options.staleAfterMs === undefined
      ? DEFAULT_SOURCE_STALE_AFTER_MS
      : requireFiniteNonNegative(options.staleAfterMs, "staleAfterMs");
  if (staleAfterMs <= 0) {
    throw invalid("staleAfterMs must be greater than zero for the churn oracle");
  }
  const baseNow =
    options.nowMs === undefined
      ? 1_700_100_000_000
      : requireFiniteNonNegative(options.nowMs, "nowMs");

  const scenarios = buildOracleScenarios(staleAfterMs);
  const ledger = new SourceFreshnessLedger({
    signer,
    defaultStaleAfterMs: staleAfterMs,
    now: () => baseNow,
  });
  const stepResults: SourceChurnOracleStepResult[] = [];
  let verifiedReceipts = 0;

  for (const scenario of scenarios) {
    const store = new SimulatedSourceStore(scenario.prior);
    let cursor: string | null = null;

    scenario.steps.forEach((step, index) => {
      const failures: string[] = [];
      const stepNumber = index + 1;
      const completedAt = baseNow + step.nowOffsetMs;
      const truncated = step.truncated === true;
      let plan: RenameSafeSyncPlan | undefined;
      let receipt: SourceSyncReceipt;
      let staleCheckTag: SourceFreshnessTag | null = null;
      try {
        const priorSnapshot: PriorSourceDocument[] = [...store.active.values()]
          .map((doc) => ({
            externalId: doc.externalId,
            sourceUri: doc.sourceUri,
            contentHash: doc.contentHash,
            ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
          }))
          .sort((a, b) => compareText(a.sourceUri, b.sourceUri));

        plan = planRenameSafeSyncOperations({
          prior: priorSnapshot,
          observed: step.observed,
          sweepStatus: step.status,
          ...(truncated ? { truncated: true } : {}),
        });

        for (const operation of plan.operations) {
          store.apply(operation);
        }

        const completeForReceipt =
          step.status === "complete" && !truncated;
        const receiptCursor = completeForReceipt
          ? `cursor:${scenario.scenario}:${stepNumber}`
          : cursor;
        if (completeForReceipt) cursor = receiptCursor;

        const updatedCount = plan.operations.filter(
          (operation) =>
            operation.kind === "record" ||
            operation.kind === "update" ||
            operation.kind === "supersede_move",
        ).length;
        const removedCount = plan.operations.filter(
          (operation) => operation.kind === "withdraw",
        ).length;

        receipt = ledger.recordSync({
          sourceId: scenario.sourceId,
          scopeId: "scope_p70_source_freshness",
          cursor: receiptCursor,
          itemsSeen: step.observed.length,
          itemsUpdated: updatedCount,
          itemsRemoved: removedCount,
          status: receiptStatusForSweep(step.status, truncated),
          completedAt,
          staleAfterMs,
        });

        if (
          verifySourceSyncReceipt(receipt) &&
          verifySourceSyncReceipt(receipt, signer.publicKeyPem)
        ) {
          verifiedReceipts += 1;
        } else {
          failures.push(`step ${stepNumber}: receipt signature/digest failed`);
        }
        if (receipt.epoch !== stepNumber) {
          failures.push(
            `step ${stepNumber}: expected epoch ${stepNumber}, got ${receipt.epoch}`,
          );
        }
        if (ledger.history(scenario.sourceId).length !== stepNumber) {
          failures.push(`step ${stepNumber}: ledger history length mismatch`);
        }
        if (ledger.latest(scenario.sourceId)?.receiptDigest !== receipt.receiptDigest) {
          failures.push(`step ${stepNumber}: ledger latest receipt mismatch`);
        }

        const expectedComplete = step.status === "complete" && !truncated;
        if (plan.completeSweep !== expectedComplete) {
          failures.push(
            `step ${stepNumber}: completeSweep expected ${String(expectedComplete)}, got ${String(plan.completeSweep)}`,
          );
        }

        const operationKinds = plan.operations.map((operation) => operation.kind);
        if (!sameStringList(operationKinds, step.expectedOperations)) {
          failures.push(
            `step ${stepNumber}: operations expected [${step.expectedOperations.join(", ")}], got [${operationKinds.join(", ")}]`,
          );
        }

        const activeSourceUris = store.activeSourceUris();
        if (!sameStringList(activeSourceUris, step.expectedActiveSourceUris)) {
          failures.push(
            `step ${stepNumber}: active URIs expected [${step.expectedActiveSourceUris.join(", ")}], got [${activeSourceUris.join(", ")}]`,
          );
        }

        const tombstonedContentHashes = store.tombstoneHashes();
        if (!sameStringList(tombstonedContentHashes, step.expectedTombstoneHashes)) {
          failures.push(
            `step ${stepNumber}: tombstones expected [${step.expectedTombstoneHashes.join(", ")}], got [${tombstonedContentHashes.join(", ")}]`,
          );
        }

        if (step.expectedDeferredSourceUris !== undefined) {
          const actualDeferred = plan.operations
            .filter(
              (operation): operation is DeferAbsenceOperation =>
                operation.kind === "defer_absence",
            )
            .map((operation) => operation.sourceUri)
            .sort(compareText);
          const expectedDeferred = [...step.expectedDeferredSourceUris].sort(compareText);
          if (!sameStringList(actualDeferred, expectedDeferred)) {
            failures.push(
              `step ${stepNumber}: deferred URIs expected [${expectedDeferred.join(", ")}], got [${actualDeferred.join(", ")}]`,
            );
          }
        }

        if (step.expectedMove !== undefined) {
          const move = plan.operations.find(
            (operation): operation is SupersedeMoveOperation =>
              operation.kind === "supersede_move",
          );
          if (!move) {
            failures.push(`step ${stepNumber}: expected supersede_move operation`);
          } else {
            if (
              move.fromSourceUri !== step.expectedMove.fromSourceUri ||
              move.toSourceUri !== step.expectedMove.toSourceUri ||
              move.priorRevision !== step.expectedMove.priorRevision ||
              move.linkedRevision !== step.expectedMove.linkedRevision ||
              move.contentIdentical !== step.expectedMove.contentIdentical ||
              move.linkPriorRevision !== true ||
              move.writeValueTombstone !== false ||
              move.retireOldUri !== "supersede"
            ) {
              failures.push(`step ${stepNumber}: supersede_move linkage mismatch`);
            }
            const moved = store.active.get(move.toSourceUri);
            if (
              !moved ||
              moved.priorSourceUri !== move.fromSourceUri ||
              moved.linkedRevision !== move.linkedRevision
            ) {
              failures.push(`step ${stepNumber}: moved document lost prior revision link`);
            }
          }
        }

        const standaloneTag = evaluateSourceFreshness(receipt, completedAt);
        const ledgerTag = ledger.evaluate(scenario.sourceId, completedAt);
        const metadata = ledger.recallMetadata(scenario.sourceId, completedAt);
        if (standaloneTag !== step.expectedFreshness) {
          failures.push(
            `step ${stepNumber}: freshness expected ${step.expectedFreshness}, got ${standaloneTag}`,
          );
        }
        if (ledgerTag !== standaloneTag) {
          failures.push(
            `step ${stepNumber}: ledger tag ${ledgerTag} disagrees with evaluator ${standaloneTag}`,
          );
        }
        if (metadata.freshnessTag !== standaloneTag) {
          failures.push(
            `step ${stepNumber}: recall metadata tag ${metadata.freshnessTag} disagrees with ${standaloneTag}`,
          );
        }
        if (metadata.completeCurrent !== (standaloneTag === "fresh")) {
          failures.push(`step ${stepNumber}: completeCurrent mismatch`);
        }
        if (metadata.signed !== true) {
          failures.push(`step ${stepNumber}: receipt must be signed`);
        }

        if (step.staleCheck !== undefined) {
          const evaluationTime = completedAt + step.staleCheck.afterMs;
          const staleTag = evaluateSourceFreshness(receipt, evaluationTime);
          staleCheckTag = staleTag;
          const ledgerStaleTag = ledger.evaluate(scenario.sourceId, evaluationTime);
          if (staleTag !== step.staleCheck.expectedFreshness) {
            failures.push(
              `step ${stepNumber}: stale check expected ${step.staleCheck.expectedFreshness}, got ${staleTag}`,
            );
          }
          if (ledgerStaleTag !== staleTag) {
            failures.push(
              `step ${stepNumber}: ledger stale check ${ledgerStaleTag} disagrees with ${staleTag}`,
            );
          }
        }

        const result: SourceChurnOracleStepResult = {
          scenario: scenario.scenario,
          step: stepNumber,
          status: step.status,
          truncated,
          freshnessTag: standaloneTag,
          staleCheckTag,
          operationKinds,
          activeSourceUris,
          tombstonedContentHashes,
          receiptDigest: receipt.receiptDigest,
          epoch: receipt.epoch,
          passed: failures.length === 0,
          failures,
        };
        stepResults.push(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stepResults.push({
          scenario: scenario.scenario,
          step: stepNumber,
          status: step.status,
          truncated,
          freshnessTag: "stale",
          staleCheckTag: null,
          operationKinds: plan ? plan.operations.map((operation) => operation.kind) : [],
          activeSourceUris: store.activeSourceUris(),
          tombstonedContentHashes: store.tombstoneHashes(),
          receiptDigest: "",
          epoch: 0,
          passed: false,
          failures: [`step ${stepNumber}: threw ${message}`],
        });
      }
    });
  }

  const passed = stepResults.filter((step) => step.passed).length;
  const failed = stepResults.length - passed;
  const ok = failed === 0 && stepResults.length > 0;
  const recoverySteps = stepResults.filter((step) => step.scenario === "recovery");
  const recoveryVerified =
    recoverySteps.length > 0 &&
    recoverySteps.every((step) => step.passed) &&
    recoverySteps[recoverySteps.length - 1]?.freshnessTag === "fresh" &&
    recoverySteps.some(
      (step) =>
        step.freshnessTag === "access_revoked" ||
        step.freshnessTag === "partial_sweep",
    );
  const reportDigest = sha256Hex(
    canonicalize({
      schema: "cortex/source-churn-oracle@1",
      steps: stepResults.map((step) => ({
        scenario: step.scenario,
        step: step.step,
        status: step.status,
        truncated: step.truncated,
        freshnessTag: step.freshnessTag,
        staleCheckTag: step.staleCheckTag,
        operationKinds: step.operationKinds,
        activeSourceUris: step.activeSourceUris,
        tombstonedContentHashes: step.tombstonedContentHashes,
        receiptDigest: step.receiptDigest,
        epoch: step.epoch,
        passed: step.passed,
        failures: step.failures,
      })),
    }),
  );

  return {
    ok,
    total: stepResults.length,
    passed,
    failed,
    scenarios: scenarios.map((scenario) => scenario.scenario),
    steps: stepResults,
    verifiedReceipts,
    recoveryVerified,
    reportDigest,
  };
}
