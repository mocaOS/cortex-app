/**
 * Independent positive control for cross-revision table cell re-anchoring.
 *
 * Pins two positive outcomes:
 * 1. an unchanged cell verified on the same revision reports
 *    `verified_same_revision` with `verified: true`;
 * 2. an unchanged row that shifted from row 2 to row 3 after a row insertion
 *    in a new revision is uniquely re-anchored with status `reanchored`,
 *    `verified: true`, and `matchedCell.row === 3`.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_TABLE_REANCHOR_SCHEMA,
  reanchorTableCellAcrossRevisions,
  type VersionedTableCell,
} from "../src/p77-table-reanchor.ts";

const PRIOR_REVISION = "rev-table-001";
const CURRENT_REVISION = "rev-table-002";

const PRIOR_CELL: VersionedTableCell = {
  revisionHash: PRIOR_REVISION,
  tableIndex: 0,
  row: 2,
  col: 1,
  rowKey: "row-eu",
  header: "Revenue",
  headerPath: ["Financial Summary", "Revenue"],
  unit: "USD millions",
  value: "42.5",
};

describe("reanchorTableCellAcrossRevisions — independent positive control", () => {
  test("verifies an unchanged cell on the same revision", () => {
    const sameRevisionCells: VersionedTableCell[] = [
      {
        revisionHash: PRIOR_REVISION,
        tableIndex: 0,
        row: 1,
        col: 1,
        rowKey: "row-na",
        header: "Revenue",
        headerPath: ["Financial Summary", "Revenue"],
        unit: "USD millions",
        value: "31.0",
      },
      { ...PRIOR_CELL },
      {
        revisionHash: PRIOR_REVISION,
        tableIndex: 0,
        row: 3,
        col: 1,
        rowKey: "row-uk",
        header: "Revenue",
        headerPath: ["Financial Summary", "Revenue"],
        unit: "USD millions",
        value: "7.25",
      },
    ];

    const result = reanchorTableCellAcrossRevisions(
      PRIOR_CELL,
      PRIOR_REVISION,
      sameRevisionCells,
    );

    expect(result.schema).toBe(P77_TABLE_REANCHOR_SCHEMA);
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.matchedCell).not.toBeNull();
    expect(result.matchedCell?.revisionHash).toBe(PRIOR_REVISION);
    expect(result.matchedCell?.tableIndex).toBe(PRIOR_CELL.tableIndex);
    expect(result.matchedCell?.row).toBe(PRIOR_CELL.row);
    expect(result.matchedCell?.col).toBe(PRIOR_CELL.col);
    expect(result.matchedCell?.header).toBe(PRIOR_CELL.header);
    expect(result.matchedCell?.headerPath).toEqual(PRIOR_CELL.headerPath);
    expect(result.matchedCell?.unit).toBe(PRIOR_CELL.unit);
    expect(result.matchedCell?.value).toBe(PRIOR_CELL.value);
    expect(result.candidateCount).toBeGreaterThanOrEqual(1);
  });

  test("re-anchors an unchanged row shifted from row 2 to row 3 after a row insertion", () => {
    const currentCells: VersionedTableCell[] = [
      {
        revisionHash: CURRENT_REVISION,
        tableIndex: 0,
        row: 1,
        col: 1,
        rowKey: "row-apac",
        header: "Revenue",
        headerPath: ["Financial Summary", "Revenue"],
        unit: "USD millions",
        value: "99.0",
      },
      {
        ...PRIOR_CELL,
        revisionHash: CURRENT_REVISION,
        row: 3,
      },
      {
        revisionHash: CURRENT_REVISION,
        tableIndex: 0,
        row: 4,
        col: 1,
        rowKey: "row-uk",
        header: "Revenue",
        headerPath: ["Financial Summary", "Revenue"],
        unit: "USD millions",
        value: "7.25",
      },
    ];

    const result = reanchorTableCellAcrossRevisions(
      PRIOR_CELL,
      CURRENT_REVISION,
      currentCells,
    );

    expect(result.schema).toBe(P77_TABLE_REANCHOR_SCHEMA);
    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
    expect(result.matchedCell).not.toBeNull();
    expect(result.matchedCell?.row).toBe(3);
    expect(result.matchedCell?.revisionHash).toBe(CURRENT_REVISION);
    expect(result.matchedCell?.tableIndex).toBe(PRIOR_CELL.tableIndex);
    expect(result.matchedCell?.col).toBe(PRIOR_CELL.col);
    expect(result.matchedCell?.rowKey).toBe(PRIOR_CELL.rowKey);
    expect(result.matchedCell?.header).toBe(PRIOR_CELL.header);
    expect(result.matchedCell?.headerPath).toEqual(PRIOR_CELL.headerPath);
    expect(result.matchedCell?.unit).toBe(PRIOR_CELL.unit);
    expect(result.matchedCell?.value).toBe(PRIOR_CELL.value);
    expect(result.candidateCount).toBeGreaterThanOrEqual(1);
  });
});
