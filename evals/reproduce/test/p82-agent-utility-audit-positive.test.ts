/**
 * Wave 82 — Agent utility audit independent positive control.
 *
 * Consumes only the frozen symbols from ../src/p82-agent-utility-audit.ts and
 * proves that clean first-attempt action receipts with verbatim current
 * citations and zero unrelated file mutations yield a valid audit with
 * firstActionSuccessRate === 1.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_AGENT_UTILITY_SCHEMA,
  auditFirstActionReplayReceipts,
  type ActionReplayReceipt,
  type AgentUtilityAudit,
} from "../src/p82-agent-utility-audit.ts";

function cleanReceipt(
  taskId: string,
  overrides: Partial<ActionReplayReceipt> = {},
): ActionReplayReceipt {
  return {
    taskId,
    attemptNumber: 1,
    firstActionPassed: true,
    unrelatedFilesMutated: 0,
    staleHandoffUsed: false,
    oracleLeakageDetected: false,
    citedVerbatimCurrentQuotes: true,
    ...overrides,
  };
}

/**
 * A valid correction changes only the intended action for the corrected task
 * while leaving an independent exception intact. Every receipt is a clean
 * first attempt (attemptNumber 1) that passed with verbatim current citations
 * and mutated zero unrelated files.
 */
const CLEAN_CORRECTION_RECEIPTS: readonly ActionReplayReceipt[] = [
  cleanReceipt("task:tax-billing-correction"),
  cleanReceipt("task:refund-independent-exception"),
  cleanReceipt("task:ledger-preserved-rule"),
];

describe("p82 agent utility audit positive control", () => {
  test("clean first-attempt receipts with verbatim current citations and zero unrelated mutations are valid with rate 1", () => {
    const audit: AgentUtilityAudit = auditFirstActionReplayReceipts(
      CLEAN_CORRECTION_RECEIPTS,
    );

    expect(P82_AGENT_UTILITY_SCHEMA).toBe("cortex/p82-agent-utility-audit@1");
    expect(audit.schema).toBe(P82_AGENT_UTILITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(1);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
    expect(Array.isArray(audit.reasons)).toBe(true);
  });

  test("a single clean correction receipt yields valid true and rate 1", () => {
    const audit = auditFirstActionReplayReceipts([
      cleanReceipt("task:single-corrected-action"),
    ]);

    expect(audit.schema).toBe(P82_AGENT_UTILITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(1);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
  });

  test("repeated audits over clean receipts are deterministic and leave the input untouched", () => {
    const receipts: ActionReplayReceipt[] = [
      cleanReceipt("task:corrected-action"),
      cleanReceipt("task:preserved-exception"),
    ];
    const before = JSON.stringify(receipts);

    const first = auditFirstActionReplayReceipts(receipts);
    const second = auditFirstActionReplayReceipts(receipts);

    expect(first).toEqual(second);
    expect(first.valid).toBe(true);
    expect(first.firstActionSuccessRate).toBe(1);
    expect(JSON.stringify(receipts)).toBe(before);
  });
});
