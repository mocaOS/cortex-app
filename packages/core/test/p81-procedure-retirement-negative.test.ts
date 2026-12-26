/**
 * Independent negative/failure controls for procedure retirement.
 *
 * Imports only the frozen contract symbols from
 * "../src/p81-procedure-retirement.ts". The suite proves that once a procedure
 * is retired by a persisted trigger, a restart or rebuild cannot silently
 * resurrect stale guidance:
 *
 *   1. `applyProcedureRetirementTriggers` retires the targeted procedure (by
 *      procedure id or by changed/removed support source), retains unrelated
 *      siblings, and requires reviewed reactivation.
 *   2. `verifyPostRestartRetirementPersistence` returns
 *      `activeAfterRestart: false` and `staleResurrectionBlocked: true` for a
 *      persisted retirement trigger with no explicit reviewed reactivation
 *      evidence (absent, null, empty or blank evidence ids).
 *   3. Rebuilding from a stale active snapshot and re-verifying after restart
 *      keeps the procedure blocked; unrelated procedures' reactivation
 *      evidence does not clear the block.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_RETIREMENT_SCHEMA,
  applyProcedureRetirementTriggers,
  verifyPostRestartRetirementPersistence,
  type ProcedureLifecycleState,
  type RestartPersistenceCheck,
  type RetirementTransitionResult,
  type RetirementTriggerEvent,
  type RetirementTriggerKind,
} from "../src/p81-procedure-retirement.ts";

const TARGET_PROCEDURE_ID = "proc-invoice-export";
const SIBLING_PROCEDURE_ID = "proc-reconcile-ledger";

const TARGET_SUPPORT_SOURCE_IDS = [
  "src-invoice-schema",
  "src-export-runbook",
] as const;
const SIBLING_SUPPORT_SOURCE_IDS = ["src-ledger-schema"] as const;

const RETIREMENT_TRIGGER_KINDS: readonly RetirementTriggerKind[] = [
  "source_drift",
  "contested",
  "source_removed",
  "harm",
  "precondition_changed",
];

function activeProcedureFixtures(): ProcedureLifecycleState[] {
  return [
    {
      procedureId: TARGET_PROCEDURE_ID,
      scopeId: "scope-ops",
      status: "active",
      supportSourceIds: TARGET_SUPPORT_SOURCE_IDS,
    },
    {
      procedureId: SIBLING_PROCEDURE_ID,
      scopeId: "scope-ops",
      status: "active",
      supportSourceIds: SIBLING_SUPPORT_SOURCE_IDS,
    },
  ];
}

function makeTrigger(
  kind: RetirementTriggerKind,
  overrides: Partial<RetirementTriggerEvent> = {},
): RetirementTriggerEvent {
  return {
    eventId: `evt-${kind}`,
    procedureId: TARGET_PROCEDURE_ID,
    kind,
    recordedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function expectBlockedAfterRestart(
  check: RestartPersistenceCheck,
  procedureId: string,
): void {
  expect(check.schema).toBe(P81_RETIREMENT_SCHEMA);
  expect(check.schema).toBe("cortex/p81-procedure-retirement@1");
  expect(check.procedureId).toBe(procedureId);
  expect(check.activeAfterRestart).toBe(false);
  expect(check.staleResurrectionBlocked).toBe(true);
  expect(typeof check.reason).toBe("string");
  expect(check.reason.trim().length).toBeGreaterThan(0);
}

describe("p81 procedure retirement negative controls", () => {
  test("exports the frozen retirement schema identifier", () => {
    expect(P81_RETIREMENT_SCHEMA).toBe("cortex/p81-procedure-retirement@1");
  });

  test("persisted retirement trigger blocks stale resurrection after restart", () => {
    const procedures = activeProcedureFixtures();
    const persistedEvents: RetirementTriggerEvent[] = [
      makeTrigger("source_drift"),
    ];

    const transition: RetirementTransitionResult =
      applyProcedureRetirementTriggers(procedures, persistedEvents);

    expect(transition.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(transition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
    expect(transition.retiredProcedureIds).not.toContain(SIBLING_PROCEDURE_ID);
    expect(transition.retainedSiblingIds).toContain(SIBLING_PROCEDURE_ID);
    expect(transition.retainedSiblingIds).not.toContain(TARGET_PROCEDURE_ID);
    expect(transition.requiresReviewedReactivation).toBe(true);

    const restartCheck: RestartPersistenceCheck =
      verifyPostRestartRetirementPersistence(
        persistedEvents,
        TARGET_PROCEDURE_ID,
      );
    expectBlockedAfterRestart(restartCheck, TARGET_PROCEDURE_ID);
  });

  test("every retirement trigger kind blocks stale resurrection when persisted", () => {
    for (const kind of RETIREMENT_TRIGGER_KINDS) {
      const persistedEvents: RetirementTriggerEvent[] = [
        makeTrigger(kind, { eventId: `evt-${kind}-persisted` }),
      ];

      const transition = applyProcedureRetirementTriggers(
        activeProcedureFixtures(),
        persistedEvents,
      );
      expect(transition.schema).toBe(P81_RETIREMENT_SCHEMA);
      expect(transition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
      expect(transition.retiredProcedureIds).not.toContain(
        SIBLING_PROCEDURE_ID,
      );
      expect(transition.retainedSiblingIds).toContain(SIBLING_PROCEDURE_ID);
      expect(transition.requiresReviewedReactivation).toBe(true);

      const restartCheck = verifyPostRestartRetirementPersistence(
        persistedEvents,
        TARGET_PROCEDURE_ID,
      );
      expectBlockedAfterRestart(restartCheck, TARGET_PROCEDURE_ID);
    }
  });

  test("source-scoped trigger retires derived procedures and survives restart", () => {
    const sourceTrigger: RetirementTriggerEvent = {
      eventId: "evt-source-drift-shared-schema",
      sourceId: "src-invoice-schema",
      kind: "source_drift",
      recordedAtMs: 1_700_000_100_000,
    };

    const transition = applyProcedureRetirementTriggers(
      activeProcedureFixtures(),
      [sourceTrigger],
    );
    expect(transition.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(transition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
    expect(transition.retiredProcedureIds).not.toContain(SIBLING_PROCEDURE_ID);
    expect(transition.retainedSiblingIds).toContain(SIBLING_PROCEDURE_ID);
    expect(transition.requiresReviewedReactivation).toBe(true);

    // The persisted retirement binding for the affected procedure carries both
    // the owning procedure and the drifted source; restart must keep it down.
    const persistedBinding: RetirementTriggerEvent = {
      ...sourceTrigger,
      procedureId: TARGET_PROCEDURE_ID,
    };
    const restartCheck = verifyPostRestartRetirementPersistence(
      [persistedBinding],
      TARGET_PROCEDURE_ID,
    );
    expectBlockedAfterRestart(restartCheck, TARGET_PROCEDURE_ID);
  });

  test("rebuild from stale active snapshot never resurrects retired procedure", () => {
    const persistedEvents: RetirementTriggerEvent[] = [
      makeTrigger("harm", {
        eventId: "evt-harm-retired",
        recordedAtMs: 1_700_000_200_000,
      }),
    ];

    const firstTransition = applyProcedureRetirementTriggers(
      activeProcedureFixtures(),
      persistedEvents,
    );
    expect(firstTransition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
    expect(firstTransition.requiresReviewedReactivation).toBe(true);

    // Simulate a rebuild that feeds a fresh, stale "active" snapshot together
    // with the same persisted retirement events.
    const rebuiltTransition = applyProcedureRetirementTriggers(
      activeProcedureFixtures(),
      persistedEvents,
    );
    expect(rebuiltTransition.schema).toBe(P81_RETIREMENT_SCHEMA);
    expect(rebuiltTransition.retiredProcedureIds).toContain(
      TARGET_PROCEDURE_ID,
    );
    expect(rebuiltTransition.retiredProcedureIds).not.toContain(
      SIBLING_PROCEDURE_ID,
    );
    expect(rebuiltTransition.retainedSiblingIds).toContain(
      SIBLING_PROCEDURE_ID,
    );
    expect(rebuiltTransition.requiresReviewedReactivation).toBe(true);

    // Repeated restart checks and reversed event ordering stay fail-closed.
    expectBlockedAfterRestart(
      verifyPostRestartRetirementPersistence(
        persistedEvents,
        TARGET_PROCEDURE_ID,
      ),
      TARGET_PROCEDURE_ID,
    );
    expectBlockedAfterRestart(
      verifyPostRestartRetirementPersistence(
        [...persistedEvents].reverse(),
        TARGET_PROCEDURE_ID,
      ),
      TARGET_PROCEDURE_ID,
    );
  });

  test("absent, null, empty or blank reactivation evidence does not unblock", () => {
    const evidenceVariants: Array<string | null | undefined> = [
      null,
      undefined,
      "",
      "   ",
    ];

    for (const reviewedReactivationEvidenceId of evidenceVariants) {
      const persistedEvent = makeTrigger("contested", {
        eventId: `evt-contested-${String(reviewedReactivationEvidenceId)}`,
        reviewedReactivationEvidenceId,
      });

      const transition = applyProcedureRetirementTriggers(
        activeProcedureFixtures(),
        [persistedEvent],
      );
      expect(transition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
      expect(transition.requiresReviewedReactivation).toBe(true);

      const restartCheck = verifyPostRestartRetirementPersistence(
        [persistedEvent],
        TARGET_PROCEDURE_ID,
      );
      expectBlockedAfterRestart(restartCheck, TARGET_PROCEDURE_ID);
    }
  });

  test("another procedure's reviewed reactivation evidence cannot clear the block", () => {
    const persistedEvents: RetirementTriggerEvent[] = [
      makeTrigger("source_removed", {
        eventId: "evt-source-removed",
        recordedAtMs: 1_700_000_300_000,
      }),
      makeTrigger("precondition_changed", {
        eventId: "evt-sibling-reactivated",
        procedureId: SIBLING_PROCEDURE_ID,
        recordedAtMs: 1_700_000_400_000,
        reviewedReactivationEvidenceId: "review-sibling-reactivation-1",
      }),
    ];

    const restartCheck = verifyPostRestartRetirementPersistence(
      persistedEvents,
      TARGET_PROCEDURE_ID,
    );
    expectBlockedAfterRestart(restartCheck, TARGET_PROCEDURE_ID);
  });

  test("restart verification is repeatable and does not mutate persisted events", () => {
    const persistedEvent = Object.freeze(
      makeTrigger("source_drift", {
        eventId: "evt-frozen-source-drift",
        recordedAtMs: 1_700_000_500_000,
      }),
    );
    const persistedEvents: readonly RetirementTriggerEvent[] = Object.freeze([
      persistedEvent,
    ]);
    const snapshot = JSON.stringify(persistedEvents);

    const firstCheck = verifyPostRestartRetirementPersistence(
      persistedEvents,
      TARGET_PROCEDURE_ID,
    );
    expectBlockedAfterRestart(firstCheck, TARGET_PROCEDURE_ID);

    const secondCheck = verifyPostRestartRetirementPersistence(
      persistedEvents,
      TARGET_PROCEDURE_ID,
    );
    expectBlockedAfterRestart(secondCheck, TARGET_PROCEDURE_ID);
    expect(secondCheck).toEqual(firstCheck);
    expect(JSON.stringify(persistedEvents)).toBe(snapshot);

    const transition = applyProcedureRetirementTriggers(
      activeProcedureFixtures(),
      persistedEvents,
    );
    expect(transition.retiredProcedureIds).toContain(TARGET_PROCEDURE_ID);
    expect(JSON.stringify(persistedEvents)).toBe(snapshot);
  });
});
