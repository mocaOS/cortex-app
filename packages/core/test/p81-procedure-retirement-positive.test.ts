/**
 * Wave 81 — procedure retirement independent positive control.
 *
 * Frozen-contract assertions:
 *  - P81_RETIREMENT_SCHEMA identifies cortex/p81-procedure-retirement@1;
 *  - a source_drift trigger applied to procedure A retires proc-a while the
 *    independently supported active sibling proc-b survives
 *    (retiredProcedureIds: ['proc-a'], retainedSiblingIds: ['proc-b']);
 *  - after a simulated restart, persisted retirement plus strictly later
 *    reviewed reactivation evidence makes proc-a active again
 *    (activeAfterRestart: true), whereas the retirement event alone keeps it
 *    inactive and blocked from stale resurrection.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_RETIREMENT_SCHEMA,
  applyProcedureRetirementTriggers,
  verifyPostRestartRetirementPersistence,
  type ProcedureLifecycleState,
  type RetirementTriggerEvent,
} from "../src/p81-procedure-retirement.ts";

const SCOPE_ID = "scope:retirement-positive";
const DRIFT_RECORDED_AT_MS = 1_810_000_000_000;
const REACTIVATION_RECORDED_AT_MS = 1_810_000_060_000;
const REACTIVATION_EVIDENCE_ID = "evidence:reviewed-reactivation:proc-a:1";

// Deliberately list the retained sibling first so the assertion does not rely
// on input order matching output order.
const SIBLING_PROCEDURES: readonly ProcedureLifecycleState[] = [
  {
    procedureId: "proc-b",
    scopeId: SCOPE_ID,
    status: "active",
    supportSourceIds: ["src-b"],
  },
  {
    procedureId: "proc-a",
    scopeId: SCOPE_ID,
    status: "active",
    supportSourceIds: ["src-a"],
  },
];

const SOURCE_DRIFT_TRIGGER: RetirementTriggerEvent = {
  eventId: "evt:source-drift:proc-a",
  procedureId: "proc-a",
  sourceId: "src-a",
  kind: "source_drift",
  recordedAtMs: DRIFT_RECORDED_AT_MS,
  reviewedReactivationEvidenceId: null,
};

function reviewedReactivationEvent(): RetirementTriggerEvent {
  return {
    eventId: "evt:reviewed-reactivation:proc-a",
    procedureId: "proc-a",
    sourceId: "src-a",
    kind: "source_drift",
    recordedAtMs: REACTIVATION_RECORDED_AT_MS,
    reviewedReactivationEvidenceId: REACTIVATION_EVIDENCE_ID,
  };
}

describe("p81-procedure-retirement positive control", () => {
  test("schema constant identifies the procedure retirement contract", () => {
    expect(P81_RETIREMENT_SCHEMA).toBe("cortex/p81-procedure-retirement@1");
  });

  test("retires proc-a on source_drift while retaining active sibling proc-b", () => {
    const result = applyProcedureRetirementTriggers(SIBLING_PROCEDURES, [
      SOURCE_DRIFT_TRIGGER,
    ]);

    expect(result.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(result.retiredProcedureIds).toEqual(["proc-a"]);
    expect(result.retainedSiblingIds).toEqual(["proc-b"]);
    expect(result.requiresReviewedReactivation).toBe(true);
    expect(result.retiredProcedureIds).not.toContain("proc-b");
    expect(result.retainedSiblingIds).not.toContain("proc-a");
  });

  test("reviewed reactivation restores proc-a after restart", () => {
    const persistedEvents: readonly RetirementTriggerEvent[] = [
      SOURCE_DRIFT_TRIGGER,
      reviewedReactivationEvent(),
    ];

    const retiredOnly = verifyPostRestartRetirementPersistence(
      [SOURCE_DRIFT_TRIGGER],
      "proc-a",
    );
    expect(retiredOnly.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(retiredOnly.procedureId).toBe("proc-a");
    expect(retiredOnly.activeAfterRestart).toBe(false);
    expect(retiredOnly.staleResurrectionBlocked).toBe(true);

    const check = verifyPostRestartRetirementPersistence(
      persistedEvents,
      "proc-a",
    );
    expect(check.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(check.procedureId).toBe("proc-a");
    expect(check.activeAfterRestart).toBe(true);
    expect(typeof check.staleResurrectionBlocked).toBe("boolean");
    expect(typeof check.reason).toBe("string");
    expect(check.reason.length).toBeGreaterThan(0);
  });
});
