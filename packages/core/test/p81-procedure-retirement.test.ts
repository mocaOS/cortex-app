import { describe, expect, test } from "bun:test";

import {
  P81_RETIREMENT_SCHEMA,
  applyProcedureRetirementTriggers,
  verifyPostRestartRetirementPersistence,
  type ProcedureLifecycleState,
  type RetirementTriggerEvent,
} from "../src/p81-procedure-retirement.ts";

function procedure(
  procedureId: string,
  overrides: Partial<ProcedureLifecycleState> = {},
): ProcedureLifecycleState {
  return {
    procedureId,
    scopeId: "scope-a",
    status: "active",
    supportSourceIds: [],
    ...overrides,
  };
}

function trigger(
  eventId: string,
  recordedAtMs: number,
  overrides: Partial<RetirementTriggerEvent> = {},
): RetirementTriggerEvent {
  return {
    eventId,
    kind: "source_drift",
    recordedAtMs,
    ...overrides,
  };
}

describe("applyProcedureRetirementTriggers", () => {
  test("retires directly targeted procedures and retains active siblings", () => {
    const procedures = [
      procedure("proc-direct", { supportSourceIds: ["src-a"] }),
      procedure("proc-sibling", { supportSourceIds: ["src-b"] }),
    ];
    const result = applyProcedureRetirementTriggers(procedures, [
      trigger("evt-1", 100, { procedureId: "proc-direct" }),
    ]);

    expect(result.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(result.retiredProcedureIds).toEqual(["proc-direct"]);
    expect(result.retainedSiblingIds).toEqual(["proc-sibling"]);
    expect(result.requiresReviewedReactivation).toBe(true);
  });

  test("retires procedures depending on a triggered source", () => {
    const procedures = [
      procedure("proc-a", { supportSourceIds: ["src-1", "src-2"] }),
      procedure("proc-b", { supportSourceIds: ["src-3"] }),
      procedure("proc-c", { supportSourceIds: ["src-2"] }),
    ];
    const result = applyProcedureRetirementTriggers(procedures, [
      trigger("evt-1", 100, { sourceId: "src-2", kind: "source_removed" }),
    ]);

    expect(result.retiredProcedureIds).toEqual(["proc-a", "proc-c"]);
    expect(result.retainedSiblingIds).toEqual(["proc-b"]);
    expect(result.requiresReviewedReactivation).toBe(true);
  });

  test("keeps every active sibling when no trigger matches", () => {
    const procedures = [
      procedure("proc-a", { supportSourceIds: ["src-1"] }),
      procedure("proc-b", { supportSourceIds: ["src-2"] }),
    ];
    const result = applyProcedureRetirementTriggers(procedures, [
      trigger("evt-1", 100, { sourceId: "src-missing", kind: "harm" }),
    ]);

    expect(result.retiredProcedureIds).toEqual([]);
    expect(result.retainedSiblingIds).toEqual(["proc-a", "proc-b"]);
    expect(result.requiresReviewedReactivation).toBe(false);
  });

  test("returns empty transition sets for empty procedures", () => {
    const result = applyProcedureRetirementTriggers([], [
      trigger("evt-1", 100, { procedureId: "proc-a" }),
    ]);

    expect(result.retiredProcedureIds).toEqual([]);
    expect(result.retainedSiblingIds).toEqual([]);
    expect(result.requiresReviewedReactivation).toBe(false);
  });

  test("handles contest, harm and precondition triggers by procedure id", () => {
    const procedures = [
      procedure("proc-1"),
      procedure("proc-2"),
      procedure("proc-3"),
      procedure("proc-4"),
    ];
    const result = applyProcedureRetirementTriggers(procedures, [
      trigger("evt-1", 100, { procedureId: "proc-1", kind: "contested" }),
      trigger("evt-2", 200, { procedureId: "proc-2", kind: "harm" }),
      trigger("evt-3", 300, {
        procedureId: "proc-3",
        kind: "precondition_changed",
      }),
    ]);

    expect(result.retiredProcedureIds).toEqual(["proc-1", "proc-2", "proc-3"]);
    expect(result.retainedSiblingIds).toEqual(["proc-4"]);
    expect(result.requiresReviewedReactivation).toBe(true);
  });

  test("does not retain unmatched non-active procedures as active siblings", () => {
    const procedures = [
      procedure("proc-active"),
      procedure("proc-retired", { status: "retired" }),
      procedure("proc-withheld", { status: "withheld" }),
    ];
    const result = applyProcedureRetirementTriggers(procedures, []);

    expect(result.retiredProcedureIds).toEqual([]);
    expect(result.retainedSiblingIds).toEqual(["proc-active"]);
    expect(result.requiresReviewedReactivation).toBe(false);
  });
});

describe("verifyPostRestartRetirementPersistence", () => {
  test("blocks stale resurrection after a retirement trigger", () => {
    const result = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-1", 100, {
          procedureId: "proc-a",
          kind: "source_drift",
        }),
      ],
      "proc-a",
    );

    expect(result).toEqual({
      schema: P81_RETIREMENT_SCHEMA,
      procedureId: "proc-a",
      activeAfterRestart: false,
      staleResurrectionBlocked: true,
      reason: "retired_awaiting_reviewed_reactivation",
    });
  });

  test("requires a strictly later event with non-empty reviewed reactivation evidence", () => {
    const result = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-1", 100, { procedureId: "proc-a" }),
        trigger("evt-2", 200, {
          procedureId: "proc-a",
          reviewedReactivationEvidenceId: "evidence-review-1",
        }),
      ],
      "proc-a",
    );

    expect(result).toEqual({
      schema: P81_RETIREMENT_SCHEMA,
      procedureId: "proc-a",
      activeAfterRestart: true,
      staleResurrectionBlocked: false,
      reason: "reactivated_after_review",
    });
  });

  test("ignores empty, whitespace and null reactivation evidence", () => {
    for (const value of ["", "   ", null, undefined]) {
      const result = verifyPostRestartRetirementPersistence(
        [
          trigger("evt-1", 100, { procedureId: "proc-a" }),
          trigger("evt-2", 200, {
            procedureId: "proc-a",
            reviewedReactivationEvidenceId: value,
          }),
        ],
        "proc-a",
      );

      expect(result.activeAfterRestart).toBe(false);
      expect(result.staleResurrectionBlocked).toBe(true);
      expect(result.reason).toBe("retired_awaiting_reviewed_reactivation");
    }
  });

  test("rejects reactivation evidence that precedes the retirement trigger", () => {
    const result = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-1", 100, { procedureId: "proc-a" }),
        trigger("evt-0", 50, {
          procedureId: "proc-a",
          reviewedReactivationEvidenceId: "evidence-review-1",
        }),
      ],
      "proc-a",
    );

    expect(result.activeAfterRestart).toBe(false);
    expect(result.staleResurrectionBlocked).toBe(true);
    expect(result.reason).toBe("retired_awaiting_reviewed_reactivation");
  });

  test("orders equal timestamps deterministically by eventId", () => {
    const reactivated = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-b", 100, {
          procedureId: "proc-a",
          reviewedReactivationEvidenceId: "evidence-review-1",
        }),
        trigger("evt-a", 100, { procedureId: "proc-a" }),
      ],
      "proc-a",
    );
    expect(reactivated.activeAfterRestart).toBe(true);
    expect(reactivated.reason).toBe("reactivated_after_review");

    const retiredAgain = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-b", 100, { procedureId: "proc-a" }),
        trigger("evt-a", 100, {
          procedureId: "proc-a",
          reviewedReactivationEvidenceId: "evidence-review-1",
        }),
      ],
      "proc-a",
    );
    expect(retiredAgain.activeAfterRestart).toBe(false);
    expect(retiredAgain.reason).toBe("retired_awaiting_reviewed_reactivation");
  });

  test("ignores events belonging to other procedures", () => {
    const result = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-1", 100, { procedureId: "proc-other" }),
        trigger("evt-2", 200, {
          procedureId: "proc-other",
          reviewedReactivationEvidenceId: "evidence-review-other",
        }),
      ],
      "proc-a",
    );

    expect(result.activeAfterRestart).toBe(true);
    expect(result.staleResurrectionBlocked).toBe(false);
    expect(result.reason).toBe("no_retirement_trigger_observed");
  });

  test("a later trigger after reactivation reapplies retirement", () => {
    const result = verifyPostRestartRetirementPersistence(
      [
        trigger("evt-1", 100, { procedureId: "proc-a" }),
        trigger("evt-2", 200, {
          procedureId: "proc-a",
          reviewedReactivationEvidenceId: "evidence-review-1",
        }),
        trigger("evt-3", 300, {
          procedureId: "proc-a",
          kind: "source_removed",
        }),
      ],
      "proc-a",
    );

    expect(result.activeAfterRestart).toBe(false);
    expect(result.staleResurrectionBlocked).toBe(true);
    expect(result.reason).toBe("retired_awaiting_reviewed_reactivation");
  });

  test("stays active when no retirement trigger exists", () => {
    const result = verifyPostRestartRetirementPersistence([], "proc-a");

    expect(result.activeAfterRestart).toBe(true);
    expect(result.staleResurrectionBlocked).toBe(false);
    expect(result.reason).toBe("no_retirement_trigger_observed");
  });
});
