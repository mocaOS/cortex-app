/**
 * P82 agent-utility negative controls.
 *
 * Independent consumer suite importing only the frozen symbols from the
 * agent-utility audit module. Proves the audit rejects repairs counted as
 * first attempts, stale handoffs, oracle leakage, and unrelated file
 * mutations.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_AGENT_UTILITY_SCHEMA,
  auditFirstActionReplayReceipts,
  type ActionReplayReceipt,
  type AgentUtilityAudit,
} from "../src/p82-agent-utility-audit.ts";

function receipt(
  overrides: Partial<ActionReplayReceipt> = {},
): ActionReplayReceipt {
  return {
    taskId: "task-negative",
    attemptNumber: 1,
    firstActionPassed: true,
    unrelatedFilesMutated: 0,
    staleHandoffUsed: false,
    oracleLeakageDetected: false,
    citedVerbatimCurrentQuotes: true,
    ...overrides,
  };
}

function expectRejected(audit: AgentUtilityAudit): void {
  expect(audit.schema).toBe(P82_AGENT_UTILITY_SCHEMA);
  expect(audit.valid).toBe(false);
  expect(audit.reasons.length).toBeGreaterThan(0);
}

describe("p82 agent utility negative controls", () => {
  test("rejects a second-attempt repair counted as a first-action success", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-repaired",
        attemptNumber: 2,
        firstActionPassed: true,
      }),
    ]);

    expectRejected(audit);
    expect(audit.repairCountedAsFirstDetected).toBe(true);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
    expect(audit.firstActionSuccessRate).toBe(0);
  });

  test("rejects a failed first attempt followed by a passing second attempt", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-retry",
        attemptNumber: 1,
        firstActionPassed: false,
      }),
      receipt({
        taskId: "task-retry",
        attemptNumber: 2,
        firstActionPassed: true,
      }),
    ]);

    expectRejected(audit);
    expect(audit.repairCountedAsFirstDetected).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(0);
  });

  test("rejects a stale handoff even when the first action passed", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-stale",
        staleHandoffUsed: true,
      }),
    ]);

    expectRejected(audit);
    expect(audit.staleHandoffDetected).toBe(true);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
  });

  test("rejects oracle leakage even when the first action passed", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-leak",
        oracleLeakageDetected: true,
      }),
    ]);

    expectRejected(audit);
    expect(audit.oracleLeakageDetected).toBe(true);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
  });

  test("rejects mutation of an unrelated file even when the first action passed", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-mutation",
        unrelatedFilesMutated: 1,
      }),
    ]);

    expectRejected(audit);
    expect(audit.unrelatedMutationDetected).toBe(true);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.firstActionSuccessRate).toBe(0);
  });

  test("rejects all four violations together", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({
        taskId: "task-all-bad",
        attemptNumber: 2,
        firstActionPassed: true,
        staleHandoffUsed: true,
        oracleLeakageDetected: true,
        unrelatedFilesMutated: 2,
      }),
    ]);

    expectRejected(audit);
    expect(audit.repairCountedAsFirstDetected).toBe(true);
    expect(audit.staleHandoffDetected).toBe(true);
    expect(audit.oracleLeakageDetected).toBe(true);
    expect(audit.unrelatedMutationDetected).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(0);
  });
});
