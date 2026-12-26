/**
 * Independent negative/failure controls for backup-restore parity.
 *
 * Imports only the frozen contract symbols from
 * "../src/p80-restore-parity.ts".
 *
 * Focus: verifyBackupRestoreParity must return valid === false when:
 *   1. read SQLite writes occur during restore verification
 *      (readWritesDetected === true);
 *   2. orphan processes remain after restore
 *      (orphanProcessesDetected === true);
 *   3. forgotten values are resurrected
 *      (forgottenResurrectionDetected === true);
 *   4. the audit chain head differs before vs after restore
 *      (auditChainMatch === false).
 */

import { describe, expect, test } from "bun:test";

import {
  P80_RESTORE_PARITY_SCHEMA,
  verifyBackupRestoreParity,
  type RestoreParityReport,
  type StoreVisibilitySnapshot,
} from "../src/p80-restore-parity.ts";

const CHAIN_HEAD = "sha256:p80-32-audit-chain-head-0001";

function baselineSnapshot(
  overrides: Partial<StoreVisibilitySnapshot> = {},
): StoreVisibilitySnapshot {
  return {
    auditChainHead: CHAIN_HEAD,
    visibleIdsByScope: {
      "scope-alpha": ["ev-1", "ev-2", "ev-3"],
      "scope-beta": ["ev-4", "ev-5"],
    },
    recallTopIdsByQuery: {
      "query-one": ["ev-1", "ev-4"],
      "query-two": ["ev-2", "ev-5"],
    },
    ...overrides,
  };
}

function assertReportShape(report: RestoreParityReport): void {
  expect(report.schema).toBe(P80_RESTORE_PARITY_SCHEMA);
  expect(report.schema).toBe("cortex/p80-restore-parity@1");
  expect(typeof report.valid).toBe("boolean");
  expect(typeof report.auditChainMatch).toBe("boolean");
  expect(typeof report.visibilityParityRate).toBe("number");
  expect(typeof report.recallParityRate).toBe("number");
  expect(typeof report.readWritesDetected).toBe("boolean");
  expect(typeof report.orphanProcessesDetected).toBe("boolean");
  expect(typeof report.forgottenResurrectionDetected).toBe("boolean");
  expect(Array.isArray(report.reasons)).toBe(true);
  for (const reason of report.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.length).toBeGreaterThan(0);
  }
}

describe("verifyBackupRestoreParity independent negative controls", () => {
  test("read SQLite writes fail restore parity", () => {
    const before = baselineSnapshot();
    const after = baselineSnapshot();

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 3,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    assertReportShape(report);
    expect(report.valid).toBe(false);
    expect(report.readWritesDetected).toBe(true);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  test("orphan processes fail restore parity", () => {
    const before = baselineSnapshot();
    const after = baselineSnapshot();

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 1,
      forgottenValuesPresent: [],
    });

    assertReportShape(report);
    expect(report.valid).toBe(false);
    expect(report.orphanProcessesDetected).toBe(true);
    expect(report.readWritesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  test("forgotten-value resurrection fails restore parity", () => {
    const before = baselineSnapshot();
    const after = baselineSnapshot();

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: ["forgotten-value-alpha"],
    });

    assertReportShape(report);
    expect(report.valid).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(true);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  test("audit chain head mismatch fails restore parity", () => {
    const before = baselineSnapshot();
    const after = baselineSnapshot({
      auditChainHead: "sha256:p80-32-audit-chain-head-diverged",
    });

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    assertReportShape(report);
    expect(report.valid).toBe(false);
    expect(report.auditChainMatch).toBe(false);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  test("clean restore control passes parity", () => {
    const before = baselineSnapshot();
    const after = baselineSnapshot();

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    assertReportShape(report);
    expect(report.valid).toBe(true);
    expect(report.auditChainMatch).toBe(true);
    expect(report.visibilityParityRate).toBe(1);
    expect(report.recallParityRate).toBe(1);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.reasons).toEqual([]);
  });
});
