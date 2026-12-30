import { describe, expect, test } from "bun:test";
import {
  boundedDrainLimit,
  decideDrainFailureDisposition,
  decideFailedClaimTerminalization,
  decideFailureTransition,
  decideLeasedTransition,
  decideRetryEligibility,
  isRetrySuccessorMatch,
  isSameClaimSnapshot,
  isTransientLearningFailure,
  normalizeFailureCode,
  retryParentEligible,
  retrySuccessorOperation,
} from "../src/internal/work-transition-seam.ts";

describe("w109 lane 6 work transition seam", () => {
  test("claim terminalization distinguishes expired third claim from defensive open row", () => {
    expect(
      decideFailedClaimTerminalization({
        status: "claimed",
        attempt: 3,
        leaseExpiresAt: 100,
        now: 100,
      }),
    ).toEqual({
      terminalize: true,
      failureCode: "work_order.exhausted",
      branch: "claimed_expired",
    });
    expect(
      decideFailedClaimTerminalization({
        status: "claimed",
        attempt: 3,
        leaseExpiresAt: 101,
        now: 100,
      }).branch,
    ).toBe("none");
    expect(
      decideFailedClaimTerminalization({ status: "open", attempt: 3, now: 100 }),
    ).toEqual({
      terminalize: true,
      failureCode: "work_order.attempts_exhausted",
      branch: "open_exhausted",
    });
  });

  test("failure transition backoff and leased release/cancel decisions", () => {
    expect(decideFailureTransition({ attempt: 1, retryable: true, now: 10 })).toEqual({
      terminal: false,
      nextStatus: "open",
      delayMs: 1000,
      nextEligibleAt: 1010,
    });
    expect(decideFailureTransition({ attempt: 2, retryable: true, now: 10 })).toEqual({
      terminal: false,
      nextStatus: "open",
      delayMs: 4000,
      nextEligibleAt: 4010,
    });
    expect(decideFailureTransition({ attempt: 3, retryable: true, now: 10 })).toEqual({
      terminal: true,
      nextStatus: "failed",
      delayMs: 4000,
      nextEligibleAt: 0,
    });
    expect(decideFailureTransition({ attempt: 0, retryable: false, now: 10 }).terminal).toBe(true);
    expect(decideLeasedTransition({ transition: "release", attempt: 3 })).toEqual({
      exhaustedRelease: true,
      nextStatus: "failed",
      failureCode: "work_order.attempts_exhausted",
      auditEntryType: "work_order.fail",
    });
    expect(decideLeasedTransition({ transition: "release", attempt: 1 })).toEqual({
      exhaustedRelease: false,
      nextStatus: "open",
      failureCode: null,
      auditEntryType: "work_order.release",
    });
    expect(decideLeasedTransition({ transition: "cancel", attempt: 3 })).toEqual({
      exhaustedRelease: false,
      nextStatus: "cancelled",
      failureCode: null,
      auditEntryType: "work_order.cancel",
    });
  });

  test("retry eligibility preserves creator precedence and successor matching", () => {
    expect(
      decideRetryEligibility({
        parentStatus: "open",
        parentCreatedBy: "other",
        signerId: "me",
      }),
    ).toEqual({ eligible: false, code: "work_order.not_creator" });
    expect(
      decideRetryEligibility({
        parentStatus: "open",
        parentCreatedBy: "me",
        signerId: "me",
      }),
    ).toEqual({ eligible: false, code: "work_order.not_failed" });
    expect(
      decideRetryEligibility({
        parentStatus: "failed",
        parentCreatedBy: "me",
        signerId: "me",
      }),
    ).toEqual({ eligible: true });
    const parentOp = { target: "x" };
    const successorOp = retrySuccessorOperation(parentOp, "p1");
    expect(successorOp).toEqual({ target: "x", retryOf: "p1" });
    expect(parentOp).toEqual({ target: "x" });
    const match = {
      existing: {
        scopeId: "s",
        kind: "k",
        createdBy: "me",
        inputRevision: "1",
        operationCanonical: "{}",
        retryOf: "p1",
      },
      parent: { id: "p1", scopeId: "s", kind: "k", inputRevision: "1" },
      operationCanonical: "{}",
      creator: "me",
    };
    expect(isRetrySuccessorMatch(match)).toBe(true);
    expect(
      isRetrySuccessorMatch({
        ...match,
        existing: { ...match.existing, retryOf: "other" },
      }),
    ).toBe(false);
  });

  test("drain helpers bound limits, normalize codes, classify transients and snapshots", () => {
    expect(boundedDrainLimit(500)).toBe(100);
    expect(boundedDrainLimit(7.9)).toBe(7);
    expect(normalizeFailureCode("work_order.stale_lease")).toBe("work_order.stale_lease");
    expect(normalizeFailureCode("bad code!")).toBe("learning.drain_failed");
    expect(normalizeFailureCode(17)).toBe("learning.drain_failed");
    expect(isTransientLearningFailure({ code: "SQLITE_BUSY", message: "" })).toBe(true);
    expect(isTransientLearningFailure({ code: "x", message: "database is locked" })).toBe(true);
    expect(
      isTransientLearningFailure({ code: "x", message: "nope", retryableFlag: true }),
    ).toBe(true);
    expect(isTransientLearningFailure({ code: "x", message: "nope" })).toBe(false);
    const claimed = {
      scopeId: "s",
      kind: "k",
      generation: 1,
      attempt: 1,
      inputRevision: "r",
      operationCanonical: "op",
    };
    expect(isSameClaimSnapshot({ claimed, current: claimed })).toEqual({
      fresh: true,
      reason: null,
    });
    expect(
      isSameClaimSnapshot({ claimed, current: { ...claimed, kind: "other" } }).reason,
    ).toBe("scope_or_kind");
    expect(
      isSameClaimSnapshot({ claimed, current: { ...claimed, attempt: 2 } }).reason,
    ).toBe("claim_changed");
    expect(
      isSameClaimSnapshot({ claimed, current: { ...claimed, inputRevision: "x" } }).reason,
    ).toBe("input_revision");
    expect(
      isSameClaimSnapshot({ claimed, current: { ...claimed, operationCanonical: "x" } }).reason,
    ).toBe("operation");
    expect(decideDrainFailureDisposition({ aborted: true, code: "x" })).toBe("release_skip");
    expect(
      decideDrainFailureDisposition({ aborted: false, code: "work_order.aborted" }),
    ).toBe("release_skip");
    expect(decideDrainFailureDisposition({ aborted: false, code: "x" })).toBe("fail");
    expect(
      retryParentEligible({
        present: true,
        sameScope: true,
        kindMatches: true,
        statusFailed: true,
        sameCreator: true,
      }),
    ).toBe(true);
    expect(
      retryParentEligible({
        present: true,
        sameScope: true,
        kindMatches: true,
        statusFailed: false,
        sameCreator: true,
      }),
    ).toBe(false);
  });
});
