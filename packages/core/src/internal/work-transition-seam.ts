/**
 * Strictly internal scalar work-order / learning drain transition seam.
 *
 * Pure decision functions over narrow plain inputs and string unions only:
 * no engine, gateway, crypto, SQL, timers, transactions or retries. Every
 * caller keeps its existing SQL predicates, error messages, audit payloads and
 * ownership.
 */

export const MAX_ATTEMPTS = 3;
export const RETRY_DELAY_FIRST_MS = 1_000;
export const RETRY_DELAY_LATER_MS = 4_000;
export const MAX_LEARNING_DRAIN = 100;
export const MAX_RETRY_LINK_DEPTH = 32;
export const SAFE_FAILURE_CODE = /^[A-Za-z0-9._:-]{1,80}$/u;

export interface FailedClaimTerminalizationInput {
  status: string;
  attempt: number;
  leaseExpiresAt?: number;
  now: number;
}

export interface FailedClaimTerminalizationDecision {
  terminalize: boolean;
  failureCode: "work_order.exhausted" | "work_order.attempts_exhausted" | null;
  branch: "claimed_expired" | "open_exhausted" | "none";
}

export function decideFailedClaimTerminalization(
  input: FailedClaimTerminalizationInput,
): FailedClaimTerminalizationDecision {
  if (
    input.status === "claimed" &&
    input.attempt >= MAX_ATTEMPTS &&
    input.leaseExpiresAt !== undefined &&
    input.leaseExpiresAt <= input.now
  ) {
    return {
      terminalize: true,
      failureCode: "work_order.exhausted",
      branch: "claimed_expired",
    };
  }
  if (input.status === "open" && input.attempt >= MAX_ATTEMPTS) {
    return {
      terminalize: true,
      failureCode: "work_order.attempts_exhausted",
      branch: "open_exhausted",
    };
  }
  return { terminalize: false, failureCode: null, branch: "none" };
}

export interface FailureTransitionInput {
  attempt: number;
  retryable: boolean;
  now: number;
}

export interface FailureTransitionDecision {
  terminal: boolean;
  nextStatus: "open" | "failed";
  delayMs: number;
  nextEligibleAt: number;
}

export function decideFailureTransition(input: FailureTransitionInput): FailureTransitionDecision {
  const terminal = !input.retryable || input.attempt >= MAX_ATTEMPTS;
  const delayMs = input.attempt <= 1 ? RETRY_DELAY_FIRST_MS : RETRY_DELAY_LATER_MS;
  return {
    terminal,
    nextStatus: terminal ? "failed" : "open",
    delayMs,
    nextEligibleAt: terminal ? 0 : input.now + delayMs,
  };
}

export interface LeasedTransitionInput {
  transition: "release" | "cancel";
  attempt: number;
}

export interface LeasedTransitionDecision {
  exhaustedRelease: boolean;
  nextStatus: "failed" | "open" | "cancelled";
  failureCode: "work_order.attempts_exhausted" | null;
  auditEntryType: "work_order.fail" | "work_order.release" | "work_order.cancel";
}

export function decideLeasedTransition(input: LeasedTransitionInput): LeasedTransitionDecision {
  const exhaustedRelease = input.transition === "release" && input.attempt >= MAX_ATTEMPTS;
  return {
    exhaustedRelease,
    nextStatus: exhaustedRelease
      ? "failed"
      : input.transition === "release"
        ? "open"
        : "cancelled",
    failureCode: exhaustedRelease ? "work_order.attempts_exhausted" : null,
    auditEntryType: exhaustedRelease
      ? "work_order.fail"
      : input.transition === "release"
        ? "work_order.release"
        : "work_order.cancel",
  };
}

export interface RetryEligibilityInput {
  parentStatus: string;
  parentCreatedBy: string;
  signerId: string;
}

export type RetryEligibilityDecision =
  | { eligible: true }
  | { eligible: false; code: "work_order.not_creator" | "work_order.not_failed" };

export function decideRetryEligibility(input: RetryEligibilityInput): RetryEligibilityDecision {
  if (input.parentCreatedBy !== input.signerId) {
    return { eligible: false, code: "work_order.not_creator" };
  }
  if (input.parentStatus !== "failed") {
    return { eligible: false, code: "work_order.not_failed" };
  }
  return { eligible: true };
}

export function retrySuccessorOperation(
  parentOperation: Record<string, unknown> | null | undefined,
  parentId: string,
): Record<string, unknown> {
  const baseOperation =
    parentOperation && typeof parentOperation === "object" && !Array.isArray(parentOperation)
      ? parentOperation
      : {};
  return { ...baseOperation, retryOf: parentId };
}

export interface RetrySuccessorMatchInput {
  existing: {
    scopeId: string;
    kind: string;
    createdBy: string;
    inputRevision?: string;
    operationCanonical: string;
    retryOf: unknown;
  };
  parent: {
    id: string;
    scopeId: string;
    kind: string;
    inputRevision?: string;
  };
  operationCanonical: string;
  creator: string;
}

export function isRetrySuccessorMatch(input: RetrySuccessorMatchInput): boolean {
  if (input.existing.scopeId !== input.parent.scopeId) return false;
  if (input.existing.kind !== input.parent.kind) return false;
  if (input.existing.createdBy !== input.creator) return false;
  if (input.existing.inputRevision !== input.parent.inputRevision) return false;
  if (input.existing.operationCanonical !== input.operationCanonical) return false;
  return input.existing.retryOf === input.parent.id;
}

export function normalizeFailureCode(
  raw: unknown,
  fallback = "learning.drain_failed",
): string {
  return typeof raw === "string" && SAFE_FAILURE_CODE.test(raw) ? raw : fallback;
}

export interface TransientLearningFailureInput {
  code: string;
  message: string;
  retryableFlag?: boolean;
}

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "work_order.stale_lease",
  "question.stale_preview",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_PROTOCOL",
  "SQLITE_IOERR",
]);

const TRANSIENT_MESSAGE_PATTERN =
  /SQLITE_(?:BUSY|LOCKED|PROTOCOL|IOERR)|database is (?:locked|busy)|busy_timeout|timed?\s*out|temporar(?:y|ily)|ECONNRESET|ETIMEDOUT/iu;

export function isTransientLearningFailure(input: TransientLearningFailureInput): boolean {
  if (input.retryableFlag === true) return true;
  if (TRANSIENT_CODES.has(input.code)) return true;
  return TRANSIENT_MESSAGE_PATTERN.test(input.message);
}

export function boundedDrainLimit(limit: number): number {
  return Math.min(MAX_LEARNING_DRAIN, Math.trunc(limit));
}

export interface ClaimSnapshotInput {
  scopeId: string;
  kind: string;
  generation?: number;
  attempt?: number;
  inputRevision?: string | null;
  operationCanonical: string;
}

export interface SameClaimSnapshotInput {
  claimed: ClaimSnapshotInput;
  current: ClaimSnapshotInput;
}

export interface SameClaimSnapshotDecision {
  fresh: boolean;
  reason: "scope_or_kind" | "claim_changed" | "input_revision" | "operation" | null;
}

export function isSameClaimSnapshot(input: SameClaimSnapshotInput): SameClaimSnapshotDecision {
  if (
    input.current.scopeId !== input.claimed.scopeId ||
    input.current.kind !== input.claimed.kind
  ) {
    return { fresh: false, reason: "scope_or_kind" };
  }
  if (
    (input.current.generation ?? 0) !== (input.claimed.generation ?? 0) ||
    (input.current.attempt ?? 0) !== (input.claimed.attempt ?? 0)
  ) {
    return { fresh: false, reason: "claim_changed" };
  }
  if ((input.current.inputRevision ?? null) !== (input.claimed.inputRevision ?? null)) {
    return { fresh: false, reason: "input_revision" };
  }
  if (input.current.operationCanonical !== input.claimed.operationCanonical) {
    return { fresh: false, reason: "operation" };
  }
  return { fresh: true, reason: null };
}

export function decideDrainFailureDisposition(input: {
  aborted: boolean;
  code: string;
}): "release_skip" | "fail" {
  return input.aborted || input.code === "work_order.aborted" ? "release_skip" : "fail";
}

export function retryParentEligible(input: {
  present: boolean;
  sameScope: boolean;
  kindMatches: boolean;
  statusFailed: boolean;
  sameCreator: boolean;
}): boolean {
  return (
    input.present &&
    input.sameScope &&
    input.kindMatches &&
    input.statusFailed &&
    input.sameCreator
  );
}
