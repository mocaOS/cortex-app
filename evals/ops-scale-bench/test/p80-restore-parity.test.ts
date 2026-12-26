/**
 * Tests for restore parity audit (`cortex/p80-restore-parity@1`).
 */

import { describe, expect, test } from "bun:test";

import {
  P80_RESTORE_PARITY_SCHEMA,
  verifyBackupRestoreParity,
  type StoreVisibilitySnapshot,
} from "../src/p80-restore-parity.ts";

function snapshot(overrides?: Partial<StoreVisibilitySnapshot>): StoreVisibilitySnapshot {
  return {
    auditChainHead: "head-abc123",
    visibleIdsByScope: {
      scopeA: ["id-3", "id-1", "id-2"],
      scopeB: ["id-b1"],
    },
    recallTopIdsByQuery: {
      q1: ["id-1", "id-2", "id-3"],
      q2: ["id-b1"],
    },
    ...overrides,
  };
}

function healthyInput() {
  return {
    before: snapshot(),
    after: snapshot({
      visibleIdsByScope: {
        scopeA: ["id-1", "id-2", "id-3"],
        scopeB: ["id-b1"],
      },
    }),
    readTotalChangesDelta: 0,
    orphanProcessesCount: 0,
    forgottenValuesPresent: [] as string[],
  };
}

describe("verifyBackupRestoreParity", () => {
  test("valid restore with identical snapshots, reordered visibility and matching recall", () => {
    const report = verifyBackupRestoreParity(healthyInput());
    expect(report.schema).toBe(P80_RESTORE_PARITY_SCHEMA);
    expect(report.auditChainMatch).toBe(true);
    expect(report.visibilityParityRate).toBe(1);
    expect(report.recallParityRate).toBe(1);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.valid).toBe(true);
    expect(report.reasons).toEqual([]);
  });

  test("empty snapshots yield parity rates of 1 when healthy", () => {
    const empty: StoreVisibilitySnapshot = {
      auditChainHead: "head-empty",
      visibleIdsByScope: {},
      recallTopIdsByQuery: {},
    };
    const report = verifyBackupRestoreParity({
      before: empty,
      after: empty,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });
    expect(report.visibilityParityRate).toBe(1);
    expect(report.recallParityRate).toBe(1);
    expect(report.valid).toBe(true);
    expect(report.reasons).toEqual([]);
  });

  test("detects audit chain mismatch and empty audit chain head", () => {
    const mismatch = verifyBackupRestoreParity({
      ...healthyInput(),
      after: { ...healthyInput().after, auditChainHead: "head-other" },
    });
    expect(mismatch.auditChainMatch).toBe(false);
    expect(mismatch.valid).toBe(false);

    const empty = verifyBackupRestoreParity({
      before: snapshot({ auditChainHead: "" }),
      after: snapshot({ auditChainHead: "" }),
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });
    expect(empty.auditChainMatch).toBe(false);
    expect(empty.valid).toBe(false);
  });

  test("computes visibility parity across the union of scopes", () => {
    const report = verifyBackupRestoreParity({
      ...healthyInput(),
      after: snapshot({
        visibleIdsByScope: {
          scopeA: ["id-1", "id-2"],
          scopeB: ["id-b1"],
          scopeC: ["id-c1"],
        },
      }),
    });
    // 3 scopes in union: scopeA mismatched, scopeB match, scopeC mismatch (missing before).
    expect(report.visibilityParityRate).toBeCloseTo(1 / 3, 10);
    expect(report.valid).toBe(false);
    expect(report.reasons.some((r) => r.includes("scopeA"))).toBe(true);
    expect(report.reasons.some((r) => r.includes("scopeC"))).toBe(true);
  });

  test("recall parity is order-sensitive and uses union of queries", () => {
    const report = verifyBackupRestoreParity({
      ...healthyInput(),
      after: snapshot({
        recallTopIdsByQuery: {
          q1: ["id-2", "id-1", "id-3"],
          q2: ["id-b1"],
        },
      }),
    });
    expect(report.recallParityRate).toBeCloseTo(1 / 2, 10);
    expect(report.valid).toBe(false);
    expect(report.reasons.some((r) => r.includes("q1"))).toBe(true);
  });

  test("detects read writes, orphan processes and forgotten-value resurrection", () => {
    const readWrite = verifyBackupRestoreParity({
      ...healthyInput(),
      readTotalChangesDelta: 2,
    });
    expect(readWrite.readWritesDetected).toBe(true);
    expect(readWrite.valid).toBe(false);

    const orphan = verifyBackupRestoreParity({
      ...healthyInput(),
      orphanProcessesCount: 1,
    });
    expect(orphan.orphanProcessesDetected).toBe(true);
    expect(orphan.valid).toBe(false);

    const resurrected = verifyBackupRestoreParity({
      ...healthyInput(),
      forgottenValuesPresent: ["secret-forgotten"],
    });
    expect(resurrected.forgottenResurrectionDetected).toBe(true);
    expect(resurrected.valid).toBe(false);
    expect(resurrected.reasons.some((r) => r.includes("forgotten"))).toBe(true);
  });
});
