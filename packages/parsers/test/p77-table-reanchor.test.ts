import { describe, expect, test } from "bun:test";

import {
  P77_TABLE_REANCHOR_SCHEMA,
  reanchorTableCellAcrossRevisions,
  type VersionedTableCell,
} from "../src/p77-table-reanchor.ts";

function cell(
  overrides: Partial<VersionedTableCell> & Pick<VersionedTableCell, 'revisionHash' | 'row' | 'col' | 'value'>,
): VersionedTableCell {
  return {
    tableIndex: 0,
    header: 'Revenue',
    headerPath: ['Financials', 'Revenue'],
    unit: 'USD',
    ...overrides,
  };
}

const prior = cell({
  revisionHash: 'rev-1',
  row: 2,
  col: 1,
  rowKey: 'row-a',
  value: '100',
});

describe('p77-table-reanchor', () => {
  test('schema constant matches contract', () => {
    expect(P77_TABLE_REANCHOR_SCHEMA).toBe('cortex/p77-table-reanchor@1');
  });

  test('verifies a same-revision same-coordinate cell with matching header, unit and value', () => {
    const current = cell({
      revisionHash: 'rev-1',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-1', [current]);
    expect(res.schema).toBe(P77_TABLE_REANCHOR_SCHEMA);
    expect(res.status).toBe('verified_same_revision');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(current);
    expect(res.candidateCount).toBe(1);
    expect(res.reasons.length).toBeGreaterThan(0);
  });

  test('normalizes surrounding whitespace in header, headerPath, unit and value', () => {
    const current = cell({
      revisionHash: 'rev-1',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      header: '  Revenue  ',
      headerPath: [' Financials ', 'Revenue  '],
      unit: ' USD ',
      value: ' 100 ',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-1', [current]);
    expect(res.status).toBe('verified_same_revision');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(current);
  });

  test('treats undefined and null unit as equivalent', () => {
    const priorNoUnit = cell({
      revisionHash: 'rev-1',
      row: 2,
      col: 1,
      unit: undefined,
      value: '100',
    });
    const currentNullUnit = cell({
      revisionHash: 'rev-1',
      row: 2,
      col: 1,
      unit: null,
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(priorNoUnit, 'rev-1', [currentNullUnit]);
    expect(res.status).toBe('verified_same_revision');
    expect(res.verified).toBe(true);
  });

  test('same-coordinate header change with identical value fails closed as header_or_unit_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      header: 'Cost',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.candidateCount).toBe(0);
    expect(res.reasons).toContain('header_or_unit_changed');
    expect(res.reasons).toContain('header_mismatch');
  });

  test('same-coordinate unit change with identical value fails closed as header_or_unit_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      unit: 'EUR',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.reasons).toContain('header_or_unit_changed');
    expect(res.reasons).toContain('unit_mismatch');
  });

  test('same-coordinate header path change fails closed as header_or_unit_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      headerPath: ['Financials', 'Income'],
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.reasons).toContain('header_or_unit_changed');
    expect(res.reasons).toContain('header_path_mismatch');
  });

  test('header change at same coordinate re-anchors when a unique semantic match exists elsewhere', () => {
    const changedAtCoord = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      header: 'Cost',
      value: '100',
    });
    const movedExact = cell({
      revisionHash: 'rev-2',
      row: 5,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [
      changedAtCoord,
      movedExact,
    ]);
    expect(res.status).toBe('reanchored');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(movedExact);
    expect(res.candidateCount).toBe(1);
  });

  test('re-anchors an unchanged row after an inserted row shifts coordinates', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 3,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('reanchored');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(current);
    expect(res.candidateCount).toBe(1);
    expect(res.reasons).toContain('reanchored');
  });

  test('same-revision moved cell re-anchors rather than verifying same coordinate', () => {
    const current = cell({
      revisionHash: 'rev-1',
      row: 4,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-1', [current]);
    expect(res.status).toBe('reanchored');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(current);
  });

  test('prefers exact rowKey match among multiple semantic duplicates', () => {
    const otherRow = cell({
      revisionHash: 'rev-2',
      row: 3,
      col: 1,
      rowKey: 'row-b',
      value: '100',
    });
    const priorRow = cell({
      revisionHash: 'rev-2',
      row: 4,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [otherRow, priorRow]);
    expect(res.status).toBe('reanchored');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(priorRow);
    expect(res.candidateCount).toBe(1);
    expect(res.reasons).toContain('row_key_match');
  });

  test('falls back to a unique semantic match when no rowKey matches', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 7,
      col: 1,
      rowKey: 'row-z',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('reanchored');
    expect(res.verified).toBe(true);
    expect(res.matchedCell).toBe(current);
  });

  test('two semantic candidates without a rowKey preference are ambiguous', () => {
    const priorNoKey = cell({
      revisionHash: 'rev-1',
      row: 2,
      col: 1,
      value: '100',
    });
    const a = cell({ revisionHash: 'rev-2', row: 3, col: 1, value: '100' });
    const b = cell({ revisionHash: 'rev-2', row: 4, col: 1, value: '100' });
    const res = reanchorTableCellAcrossRevisions(priorNoKey, 'rev-2', [a, b]);
    expect(res.status).toBe('ambiguous_match');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.candidateCount).toBe(2);
    expect(res.reasons).toContain('ambiguous_match');
  });

  test('two rowKey-matching semantic candidates are still ambiguous', () => {
    const a = cell({
      revisionHash: 'rev-2',
      row: 3,
      col: 1,
      rowKey: 'row-a',
      value: '100',
    });
    const b = cell({
      revisionHash: 'rev-2',
      row: 4,
      col: 2,
      rowKey: 'row-a',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [a, b]);
    expect(res.status).toBe('ambiguous_match');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.candidateCount).toBe(2);
  });

  test('same-coordinate value change reports value_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 1,
      rowKey: 'row-a',
      value: '250',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('value_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBe(current);
    expect(res.reasons).toContain('value_changed');
  });

  test('same-rowKey value change after row insertion reports value_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 6,
      col: 1,
      rowKey: 'row-a',
      value: '250',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('value_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBe(current);
    expect(res.reasons).toContain('value_changed');
  });

  test('same-rowKey header change reports header_or_unit_changed', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 6,
      col: 1,
      rowKey: 'row-a',
      header: 'Cost',
      value: '250',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.reasons).toContain('header_or_unit_changed');
  });

  test('missing cell in current revision reports removed', () => {
    const unrelated = cell({
      revisionHash: 'rev-2',
      row: 2,
      col: 4,
      rowKey: 'row-x',
      header: 'Other',
      headerPath: ['Other'],
      value: '999',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [unrelated]);
    expect(res.status).toBe('removed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
    expect(res.candidateCount).toBe(0);
    expect(res.reasons).toContain('removed');
  });

  test('empty current cells reports removed', () => {
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', []);
    expect(res.status).toBe('removed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
  });

  test('different unit blocks re-anchor even when value and header match', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 5,
      col: 1,
      rowKey: 'row-a',
      unit: 'EUR',
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
  });

  test('different headerPath blocks re-anchor even when header, unit and value match', () => {
    const current = cell({
      revisionHash: 'rev-2',
      row: 5,
      col: 1,
      rowKey: 'row-a',
      headerPath: ['Financials', 'Revenue', 'Detail'],
      value: '100',
    });
    const res = reanchorTableCellAcrossRevisions(prior, 'rev-2', [current]);
    expect(res.status).toBe('header_or_unit_changed');
    expect(res.verified).toBe(false);
    expect(res.matchedCell).toBeNull();
  });
});
