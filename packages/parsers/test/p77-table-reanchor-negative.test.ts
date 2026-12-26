/**
 * Independent negative/failure controls for table-cell re-anchoring.
 *
 * These tests import only the frozen contract from
 * "../src/p77-table-reanchor.ts" and verify that:
 *   1. keeping the exact value ("42") while changing its header or unit
 *      ("USD" -> "EUR") on a moved cell is reported as
 *      header_or_unit_changed with verified: false (not the same fact),
 *   2. two identical candidate rows produce ambiguous_match with
 *      verified: false.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_TABLE_REANCHOR_SCHEMA,
  reanchorTableCellAcrossRevisions,
  type TableReanchorResult,
  type VersionedTableCell,
} from "../src/p77-table-reanchor.ts";

const PRIOR_REVISION = "rev-p77-prior";
const CURRENT_REVISION = "rev-p77-current";

function makePriorCell(): VersionedTableCell {
  return {
    revisionHash: PRIOR_REVISION,
    tableIndex: 0,
    row: 2,
    col: 1,
    rowKey: "revenue-q4",
    header: "Revenue",
    headerPath: ["Financials", "Revenue"],
    unit: "USD",
    value: "42",
  };
}

function assertResultShape(result: TableReanchorResult): void {
  const schema: typeof P77_TABLE_REANCHOR_SCHEMA = result.schema;
  expect(schema).toBe(P77_TABLE_REANCHOR_SCHEMA);
  expect(result.schema).toBe("cortex/p77-table-reanchor@1");
  expect(typeof result.verified).toBe("boolean");
  expect(Array.isArray(result.reasons)).toBe(true);
  expect(Number.isInteger(result.candidateCount)).toBe(true);
}

describe("p77 table-reanchor independent negative controls", () => {
  test("baseline: moved cell with the same value, header and unit re-anchors", () => {
    const prior = makePriorCell();
    const movedSameFact: VersionedTableCell = {
      revisionHash: CURRENT_REVISION,
      tableIndex: 0,
      row: 3,
      col: 1,
      rowKey: "revenue-q4",
      header: "Revenue",
      headerPath: ["Financials", "Revenue"],
      unit: "USD",
      value: "42",
    };

    const result = reanchorTableCellAcrossRevisions(prior, CURRENT_REVISION, [
      movedSameFact,
    ]);

    assertResultShape(result);
    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
  });

  test("keeps value 42 but changes header on a moved cell -> header_or_unit_changed, verified false", () => {
    const prior = makePriorCell();
    const movedHeaderChanged: VersionedTableCell = {
      revisionHash: CURRENT_REVISION,
      tableIndex: 0,
      row: 3,
      col: 1,
      rowKey: "revenue-q4",
      header: "Cost of revenue",
      headerPath: ["Financials", "Cost of revenue"],
      // Same unit, same exact value; only the header meaning changed.
      unit: "USD",
      value: "42",
    };

    const result = reanchorTableCellAcrossRevisions(prior, CURRENT_REVISION, [
      movedHeaderChanged,
    ]);

    assertResultShape(result);
    expect(result.status).toBe("header_or_unit_changed");
    expect(result.status).not.toBe("reanchored");
    expect(result.status).not.toBe("verified_same_revision");
    expect(result.verified).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("keeps value 42 but changes unit USD -> EUR on a moved cell -> header_or_unit_changed, verified false", () => {
    const prior = makePriorCell();
    const movedUnitChanged: VersionedTableCell = {
      revisionHash: CURRENT_REVISION,
      tableIndex: 0,
      row: 3,
      col: 1,
      rowKey: "revenue-q4",
      header: "Revenue",
      headerPath: ["Financials", "Revenue"],
      // Same header, same exact value; only the unit changed (USD -> EUR).
      unit: "EUR",
      value: "42",
    };

    const result = reanchorTableCellAcrossRevisions(prior, CURRENT_REVISION, [
      movedUnitChanged,
    ]);

    assertResultShape(result);
    expect(prior.value).toBe("42");
    expect(movedUnitChanged.value).toBe("42");
    expect(prior.unit).toBe("USD");
    expect(movedUnitChanged.unit).toBe("EUR");
    expect(result.status).toBe("header_or_unit_changed");
    expect(result.status).not.toBe("reanchored");
    expect(result.status).not.toBe("verified_same_revision");
    expect(result.verified).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("two identical candidate rows -> ambiguous_match, verified false", () => {
    const prior = makePriorCell();
    const firstCandidate: VersionedTableCell = {
      revisionHash: CURRENT_REVISION,
      tableIndex: 0,
      row: 3,
      col: 1,
      rowKey: "revenue-q4",
      header: "Revenue",
      headerPath: ["Financials", "Revenue"],
      unit: "USD",
      value: "42",
    };
    const secondCandidate: VersionedTableCell = {
      revisionHash: CURRENT_REVISION,
      tableIndex: 0,
      row: 5,
      col: 1,
      rowKey: "revenue-q4",
      header: "Revenue",
      headerPath: ["Financials", "Revenue"],
      unit: "USD",
      value: "42",
    };

    const result = reanchorTableCellAcrossRevisions(prior, CURRENT_REVISION, [
      firstCandidate,
      secondCandidate,
    ]);

    assertResultShape(result);
    expect(result.status).toBe("ambiguous_match");
    expect(result.status).not.toBe("reanchored");
    expect(result.status).not.toBe("verified_same_revision");
    expect(result.verified).toBe(false);
    expect(result.candidateCount).toBe(2);
    expect(result.reasons.length).toBeGreaterThan(0);
  });
});
