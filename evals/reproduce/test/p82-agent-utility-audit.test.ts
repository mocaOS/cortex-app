import { describe, expect, test } from "bun:test";

import {
  P82_AGENT_UTILITY_SCHEMA,
  auditFirstActionReplayReceipts,
  type ActionReplayReceipt,
} from "../src/p82-agent-utility-audit.ts";

function receipt(
  overrides: Partial<ActionReplayReceipt> = {},
): ActionReplayReceipt {
  return {
    taskId: "task-1",
    attemptNumber: 1,
    firstActionPassed: true,
    unrelatedFilesMutated: 0,
    staleHandoffUsed: false,
    oracleLeakageDetected: false,
    citedVerbatimCurrentQuotes: true,
    ...overrides,
  };
}

describe("auditFirstActionReplayReceipts", () => {
  test("accepts clean first-action receipts with schema and full rate", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({ taskId: "task-1" }),
      receipt({ taskId: "task-2" }),
    ]);
    expect(audit.schema).toBe(P82_AGENT_UTILITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(1);
    expect(audit.repairCountedAsFirstDetected).toBe(false);
    expect(audit.staleHandoffDetected).toBe(false);
    expect(audit.oracleLeakageDetected).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects empty receipts", () => {
    const audit = auditFirstActionReplayReceipts([]);
    expect(audit.valid).toBe(false);
    expect(audit.firstActionSuccessRate).toBe(0);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("detects repairs counted as first-action successes", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({ taskId: "task-1", attemptNumber: 2, firstActionPassed: true }),
    ]);
    expect(audit.valid).toBe(false);
    expect(audit.repairCountedAsFirstDetected).toBe(true);
    expect(audit.firstActionSuccessRate).toBe(0);
  });

  test("detects stale handoff, oracle leakage and unrelated mutation", () => {
    const stale = auditFirstActionReplayReceipts([
      receipt({ staleHandoffUsed: true }),
    ]);
    expect(stale.valid).toBe(false);
    expect(stale.staleHandoffDetected).toBe(true);

    const leak = auditFirstActionReplayReceipts([
      receipt({ oracleLeakageDetected: true }),
    ]);
    expect(leak.valid).toBe(false);
    expect(leak.oracleLeakageDetected).toBe(true);

    const mutated = auditFirstActionReplayReceipts([
      receipt({ unrelatedFilesMutated: 3 }),
    ]);
    expect(mutated.valid).toBe(false);
    expect(mutated.unrelatedMutationDetected).toBe(true);
  });

  test("computes rate only from clean verbatim-quoted first attempts", () => {
    const audit = auditFirstActionReplayReceipts([
      receipt({ taskId: "clean" }),
      receipt({ taskId: "bad-quote", citedVerbatimCurrentQuotes: false }),
      receipt({ taskId: "failed", firstActionPassed: false }),
      receipt({ taskId: "mutated", unrelatedFilesMutated: 1 }),
    ]);
    expect(audit.firstActionSuccessRate).toBe(0.25);
    expect(audit.valid).toBe(false);
    expect(audit.unrelatedMutationDetected).toBe(true);
  });
});
