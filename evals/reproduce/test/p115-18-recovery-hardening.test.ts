import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  verifyP110DistributedEvidence,
  verifyRecoveryConvergence,
  verifyRecoveryScheduleReceipt,
  type FrozenRecoverySchedule,
  type RecoveryReceipt,
} from "../src/p110-recovery.ts";
import {
  runP112DistributedConvergence,
  type P112DistributedConvergenceReceipt,
} from "../src/p112-distributed-convergence.ts";

let workRoot = "";
let receipt: P112DistributedConvergenceReceipt;
let tempDir = "";

beforeAll(async () => {
  workRoot = mkdtempSync(join(tmpdir(), "p115-18-distributed-"));
  receipt = await runP112DistributedConvergence({ workRoot, seed: 115, keepTemp: false });
}, 120_000);

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
  if (tempDir.length > 0) rmSync(tempDir, { recursive: true, force: true });
});

function cleanRecovery(): { schedule: FrozenRecoverySchedule; receipt: RecoveryReceipt } {
  const seedDigest = "a".repeat(64);
  const schedule: FrozenRecoverySchedule = {
    schema: "cortex/p110-recovery@1",
    scheduleId: "p115-18-schedule",
    seedDigest,
    steps: [{ ordinal: 1, kind: "converge" }],
    expectedSurvivingIds: ["survivor-1"],
    forbiddenNeedles: ["forbidden"],
    requiredAcks: ["converge"],
    requiredAckKinds: ["converge"],
  };
  const receipt: RecoveryReceipt = {
    schema: "cortex/p110-recovery@1",
    scheduleId: schedule.scheduleId,
    seedDigest,
    acks: [
      {
        stepOrdinal: 1,
        kind: "converge",
        acknowledged: true,
        receiptDigest: "b".repeat(64),
        observedAt: 1,
        survivingIds: ["survivor-1"],
        staleHits: 0,
        auditOk: true,
        resurrectedTombstones: [],
        barrierRefused: true,
      },
    ],
    survivingIds: ["survivor-1"],
    staleHits: 0,
    staleHitCount: 0,
    auditOk: true,
    resurrectedTombstones: [],
    barrierRefused: true,
  };
  return { schedule, receipt };
}

describe("p115-18 recovery Wave 112 distributed-convergence binding", () => {
  test("accepts a real verified Wave 112 distributed convergence receipt", () => {
    const result = verifyP110DistributedEvidence({ receipt });
    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.stalePostChurnHits).toBe(0);
    expect(result.crossTenantLeakHits).toBe(0);
    expect(result.cursorPreserved).toBe(true);
  });

  test("rejects missing or malformed Wave 112 receipt when required", () => {
    expect(verifyP110DistributedEvidence(null).ok).toBe(false);
    expect(verifyP110DistributedEvidence({ receipt: null }).reasons.join(" ")).toMatch(/missing|p112/i);
    const forged: P112DistributedConvergenceReceipt = {
      ...receipt,
      receiptDigest: "0".repeat(64),
    };
    const result = verifyP110DistributedEvidence({ receipt: forged });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/receiptDigest|p112/i);
  });

  test("rejects fallbackRebuilds===0 when fallback occurred and failed cursor preservation", () => {
    const fallback = verifyP110DistributedEvidence({
      receipt,
      fallbackChecks: { fallbackOccurred: true, fallbackRebuilds: 0, lastFallbackReason: "corrupt wal replay" },
    });
    expect(fallback.ok).toBe(false);
    expect(fallback.reasons.join(" ")).toMatch(/fallbackRebuilds/i);

    const cursor = verifyP110DistributedEvidence({
      receipt,
      cursorPreservation: {
        before: { vectorLastAppliedSeq: 5, vectorLastAppliedGeneration: "gen-a", syncCursors: { replica: 3 } },
        after: { vectorLastAppliedSeq: 6, vectorLastAppliedGeneration: "gen-b", syncCursors: { replica: 4 } },
        failedTransactionPreserved: false,
      },
    });
    expect(cursor.ok).toBe(false);
    expect(cursor.cursorPreserved).toBe(false);
    expect(cursor.reasons.join(" ")).toMatch(/cursor/i);
  });

  test("recovery verifier rejects missing or failed distributed gate when required", () => {
    const clean = cleanRecovery();
    const legacy = verifyRecoveryScheduleReceipt(clean.schedule, clean.receipt);
    expect(legacy.gates.distributed_convergence).toBe("pass");

    const missing = verifyRecoveryScheduleReceipt(clean.schedule, {
      ...clean.receipt,
      requireDistributedConvergence: true,
      distributedConvergence: null,
    });
    expect(missing.ok).toBe(false);
    expect(missing.gates.distributed_convergence).toBe("fail");
    expect(missing.failedGates).toContain("distributed_convergence");

    const convergence = verifyRecoveryConvergence({
      schedule: clean.schedule,
      receipt: clean.receipt,
      requireDistributedConvergence: true,
      distributedConvergence: null,
    });
    expect(convergence.ok).toBe(false);
    expect(convergence.gates.distributed_convergence).toBe("fail");
  });
});
