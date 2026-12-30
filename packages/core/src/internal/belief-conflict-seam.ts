/**
 * Strictly internal belief-assertion conflict seam.
 *
 * Pure synchronous policy for same-author idempotency lookup, half-open
 * temporal conflict filtering, supersede target selection and supersede
 * validation. Callers own SQL, clocks, errors and record mutation.
 */

import { isNearDuplicateParaphrase } from "../conflict-paraphrase.ts";

export interface BeliefConflictRecordLike {
  id: string;
  authorPrincipalId: string;
  content: string;
  normalizedContent: string;
  validAt?: number | null;
  invalidAt?: number | null;
  recordedAt: number;
  seq: number;
}

export type BeliefConflictAction<T extends BeliefConflictRecordLike> =
  | { kind: "supersede"; supersedeTarget: T; contested: false; error: null }
  | { kind: "contest"; supersedeTarget: undefined; contested: true; error: null }
  | { kind: "none"; supersedeTarget: undefined; contested: false; error: null }
  | {
      kind: "error";
      supersedeTarget: undefined;
      contested: false;
      error: {
        code: "supersede.no_target" | "supersede.not_later";
        message: string;
      };
    };

export function isBeliefIdempotencyLookupEligible(
  operation: string,
  pinnedBeliefId: string | undefined,
): boolean {
  return operation === "add" && pinnedBeliefId === undefined;
}

export function selectIdempotentBeliefTarget<T extends BeliefConflictRecordLike>(
  candidates: readonly T[],
  principalId: string,
  content: string,
  normalizedContent: string,
): T | undefined {
  const exact = candidates.find(
    (belief) =>
      belief.authorPrincipalId === principalId &&
      belief.normalizedContent === normalizedContent,
  );
  if (exact !== undefined) return exact;
  return candidates.find(
    (belief) =>
      belief.authorPrincipalId === principalId &&
      isNearDuplicateParaphrase(belief.content, content),
  );
}

export function appendIdempotentTargetToGroup<T extends BeliefConflictRecordLike>(
  claimGroup: readonly T[],
  idempotentTarget: T | undefined,
): T[] {
  if (
    idempotentTarget === undefined ||
    claimGroup.some((belief) => belief.id === idempotentTarget.id)
  ) {
    return claimGroup as T[];
  }
  return [...claimGroup, idempotentTarget];
}

export function partitionBeliefConflicts<T extends BeliefConflictRecordLike>(input: {
  existingGroup: readonly T[];
  operation: string;
  normalizedContent: string;
  idempotentTarget?: T;
  validAt?: number;
  invalidAt?: number;
}): { sameContent: T[]; conflicts: T[] } {
  const isSameContent = (belief: T): boolean =>
    belief.normalizedContent === input.normalizedContent ||
    (input.idempotentTarget !== undefined &&
      belief.id === input.idempotentTarget.id);
  const sameContent = input.existingGroup.filter(isSameContent);
  const assertionStart = input.validAt ?? Number.NEGATIVE_INFINITY;
  const assertionEnd = input.invalidAt ?? Number.POSITIVE_INFINITY;
  const conflicts = input.existingGroup.filter((belief) => {
    if (isSameContent(belief)) return false;
    const beliefStart =
      belief.validAt ?? belief.recordedAt ?? Number.NEGATIVE_INFINITY;
    const beliefEnd = belief.invalidAt ?? Number.POSITIVE_INFINITY;
    if (
      input.operation !== "supersede" &&
      Math.max(assertionStart, beliefStart) >= Math.min(assertionEnd, beliefEnd)
    ) {
      return false;
    }
    return true;
  });
  return { sameContent, conflicts };
}

export function selectSupersedeTarget<T extends BeliefConflictRecordLike>(
  conflicts: readonly T[],
): T | undefined {
  return [...conflicts].sort((a, b) => {
    const timeDiff =
      (b.validAt ?? b.recordedAt) - (a.validAt ?? a.recordedAt);
    return timeDiff !== 0 ? timeDiff : b.seq - a.seq;
  })[0];
}

export function validateSupersedeNotLater(
  target: BeliefConflictRecordLike,
  newValidAt: number,
): { code: "supersede.not_later"; message: string } | null {
  const targetStart = target.validAt ?? target.recordedAt;
  if (newValidAt <= targetStart) {
    return {
      code: "supersede.not_later",
      message: "supersede validAt must be later than target",
    };
  }
  return null;
}

export function resolveBeliefConflictAction<
  T extends BeliefConflictRecordLike,
>(input: {
  operation: string;
  conflicts: readonly T[];
  newValidAt: number;
}): BeliefConflictAction<T> {
  if (input.operation === "supersede") {
    if (input.conflicts.length === 0) {
      return {
        kind: "error",
        supersedeTarget: undefined,
        contested: false,
        error: {
          code: "supersede.no_target",
          message: "no conflicting active belief to supersede",
        },
      };
    }
    const target = selectSupersedeTarget(input.conflicts);
    if (target === undefined) {
      return {
        kind: "error",
        supersedeTarget: undefined,
        contested: false,
        error: { code: "supersede.no_target", message: "no supersede target" },
      };
    }
    const error = validateSupersedeNotLater(target, input.newValidAt);
    if (error !== null) {
      return {
        kind: "error",
        supersedeTarget: undefined,
        contested: false,
        error,
      };
    }
    return { kind: "supersede", supersedeTarget: target, contested: false, error: null };
  }
  if (input.operation === "contest") {
    return { kind: "contest", supersedeTarget: undefined, contested: true, error: null };
  }
  if (input.conflicts.length > 0) {
    return { kind: "contest", supersedeTarget: undefined, contested: true, error: null };
  }
  return { kind: "none", supersedeTarget: undefined, contested: false, error: null };
}
