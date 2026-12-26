/**
 * Wave 80 — independent positive control for backup/restore parity.
 *
 * Exercises only the frozen contract surface of
 * `evals/ops-scale-bench/src/p80-restore-parity.ts`: an exact matching audit
 * chain, identical per-scope visibility and recall top lists, zero read
 * writes, zero orphan processes and no forgotten-value resurrection must
 * report full parity (`valid: true`, both parity rates at `1`).
 */

import { describe, expect, test } from "bun:test";

import {
  P80_RESTORE_PARITY_SCHEMA,
  verifyBackupRestoreParity,
  type RestoreParityReport,
  type StoreVisibilitySnapshot,
} from "../src/p80-restore-parity.ts";

function makeSnapshot(
  auditChainHead: string,
  visibleIdsByScope: Record<string, readonly string[]>,
  recallTopIdsByQuery: Record<string, readonly string[]>,
): StoreVisibilitySnapshot {
  return { auditChainHead, visibleIdsByScope, recallTopIdsByQuery };
}

function expectFullParity(report: RestoreParityReport): void {
  expect(report.schema).toBe(P80_RESTORE_PARITY_SCHEMA);
  expect(report.valid).toBe(true);
  expect(report.auditChainMatch).toBe(true);
  expect(report.visibilityParityRate).toBe(1);
  expect(report.recallParityRate).toBe(1);
  expect(report.readWritesDetected).toBe(false);
  expect(report.orphanProcessesDetected).toBe(false);
  expect(report.forgottenResurrectionDetected).toBe(false);
  expect(Array.isArray(report.reasons)).toBe(true);
}

describe("Wave 80 — restore parity positive control", () => {
  test("freezes the restore parity schema identifier", () => {
    expect(P80_RESTORE_PARITY_SCHEMA).toBe("cortex/p80-restore-parity@1");
  });

  test("reports full parity when every scope, recall query and audit head matches after reopen", () => {
    const before = makeSnapshot(
      "sha256:chain-head-0001",
      {
        "scope:alpha": ["ev-1", "ev-2", "ev-3"],
        "scope:beta": ["ev-4", "ev-5"],
        "scope:gamma": ["ev-6"],
      },
      {
        "query:alpha": ["ev-2", "ev-1"],
        "query:beta": ["ev-5", "ev-4"],
        "query:gamma": ["ev-6"],
        "query:missing": [],
      },
    );
    const after = makeSnapshot(
      "sha256:chain-head-0001",
      {
        "scope:alpha": ["ev-1", "ev-2", "ev-3"],
        "scope:beta": ["ev-4", "ev-5"],
        "scope:gamma": ["ev-6"],
      },
      {
        "query:alpha": ["ev-2", "ev-1"],
        "query:beta": ["ev-5", "ev-4"],
        "query:gamma": ["ev-6"],
        "query:missing": [],
      },
    );

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    expectFullParity(report);
  });

  test("preserves visibility parity across uneven scopes, including empty scopes", () => {
    const before = makeSnapshot(
      "sha256:chain-head-0002",
      {
        "scope:empty": [],
        "scope:dense": ["d-01", "d-02", "d-03", "d-04", "d-05"],
        "scope:single": ["s-01"],
        "scope:other": ["o-01", "o-02"],
      },
      {
        "query:one": ["d-01"],
        "query:two": ["o-02", "d-05"],
      },
    );
    const after = makeSnapshot(
      "sha256:chain-head-0002",
      {
        "scope:empty": [],
        "scope:dense": ["d-01", "d-02", "d-03", "d-04", "d-05"],
        "scope:single": ["s-01"],
        "scope:other": ["o-01", "o-02"],
      },
      {
        "query:one": ["d-01"],
        "query:two": ["o-02", "d-05"],
      },
    );

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    expectFullParity(report);
  });

  test("preserves recall parity for ordered top-k result lists", () => {
    const recall = {
      "query:ranking": ["r-3", "r-1", "r-2"],
      "query:singleton": ["r-9"],
      "query:empty": [],
    };
    const visibility = {
      "scope:a": ["r-1", "r-2", "r-3", "r-9"],
    };
    const before = makeSnapshot("sha256:chain-head-0003", visibility, recall);
    const after = makeSnapshot("sha256:chain-head-0003", visibility, recall);

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    expectFullParity(report);
  });

  test("reports zero read writes, zero orphans and zero resurrections on a clean reopen", () => {
    const snapshot = makeSnapshot(
      "sha256:chain-head-0004",
      { "scope:clean": ["c-1", "c-2"] },
      { "query:clean": ["c-2", "c-1"] },
    );

    const report = verifyBackupRestoreParity({
      before: snapshot,
      after: snapshot,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [],
    });

    expectFullParity(report);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
  });

  test("is deterministic across repeated parity verification", () => {
    const before = makeSnapshot(
      "sha256:chain-head-0005",
      {
        "scope:x": ["x-1", "x-2", "x-3"],
        "scope:y": ["y-1"],
      },
      {
        "query:x": ["x-3", "x-1"],
        "query:y": ["y-1"],
      },
    );
    const after = makeSnapshot(
      "sha256:chain-head-0005",
      {
        "scope:x": ["x-1", "x-2", "x-3"],
        "scope:y": ["y-1"],
      },
      {
        "query:x": ["x-3", "x-1"],
        "query:y": ["y-1"],
      },
    );
    const input = {
      before,
      after,
      readTotalChangesDelta: 0,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [] as readonly string[],
    };

    const first = verifyBackupRestoreParity(input);
    const second = verifyBackupRestoreParity(input);

    expectFullParity(first);
    expect(second).toEqual(first);
  });
});
