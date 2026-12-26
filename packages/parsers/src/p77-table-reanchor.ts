/**
 * Revision-aware table cell identity and re-anchoring.
 *
 * A table cell is identified by its semantic header (header + headerPath),
 * normalized unit, trimmed value, and table coordinates. When a cell is
 * verified against a later revision, a same-coordinate match is only trusted
 * as `verified_same_revision` when the revision hash is unchanged and the
 * semantic header, unit, and value all match. Otherwise the cell is
 * re-anchored by exact semantic header + unit + value identity, preferring an
 * exact `rowKey` match when the prior cell carried one. Ambiguous movement
 * fails closed as `ambiguous_match`; header/unit changes are never masked by
 * an identical value.
 */

export const P77_TABLE_REANCHOR_SCHEMA = 'cortex/p77-table-reanchor@1' as const;

export interface VersionedTableCell {
  revisionHash: string;
  tableIndex: number;
  row: number;
  col: number;
  rowKey?: string;
  header: string;
  headerPath: string[];
  unit?: string | null;
  value: string;
}

export type TableReanchorStatus =
  | 'verified_same_revision'
  | 'reanchored'
  | 'header_or_unit_changed'
  | 'value_changed'
  | 'ambiguous_match'
  | 'removed';

export interface TableReanchorResult {
  schema: typeof P77_TABLE_REANCHOR_SCHEMA;
  status: TableReanchorStatus;
  verified: boolean;
  matchedCell: VersionedTableCell | null;
  candidateCount: number;
  reasons: string[];
}

function normalizeText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function normalizeHeaderPath(path: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(path)) return [];
  return path.map((part) => normalizeText(part));
}

function normalizeUnit(unit: string | null | undefined): string | null {
  if (unit === undefined || unit === null) return null;
  return normalizeText(unit);
}

function sameHeaderPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSemanticHeaderAndUnit(a: VersionedTableCell, b: VersionedTableCell): boolean {
  return (
    normalizeText(a.header) === normalizeText(b.header) &&
    sameHeaderPath(normalizeHeaderPath(a.headerPath), normalizeHeaderPath(b.headerPath)) &&
    normalizeUnit(a.unit) === normalizeUnit(b.unit)
  );
}

function sameValue(a: VersionedTableCell, b: VersionedTableCell): boolean {
  return normalizeText(a.value) === normalizeText(b.value);
}

function sameCoordinate(a: VersionedTableCell, b: VersionedTableCell): boolean {
  return a.tableIndex === b.tableIndex && a.row === b.row && a.col === b.col;
}

function rowKeyOf(cell: VersionedTableCell): string | undefined {
  return typeof cell.rowKey === 'string' ? cell.rowKey : undefined;
}

function hasExactRowKey(priorCell: VersionedTableCell, candidate: VersionedTableCell): boolean {
  const priorKey = rowKeyOf(priorCell);
  return priorKey !== undefined && rowKeyOf(candidate) === priorKey;
}

function describeHeaderOrUnitChange(
  priorCell: VersionedTableCell,
  candidate: VersionedTableCell,
): string[] {
  const reasons: string[] = ['header_or_unit_changed'];
  if (normalizeText(priorCell.header) !== normalizeText(candidate.header)) {
    reasons.push('header_mismatch');
  }
  if (
    !sameHeaderPath(
      normalizeHeaderPath(priorCell.headerPath),
      normalizeHeaderPath(candidate.headerPath),
    )
  ) {
    reasons.push('header_path_mismatch');
  }
  if (normalizeUnit(priorCell.unit) !== normalizeUnit(candidate.unit)) {
    reasons.push('unit_mismatch');
  }
  return reasons;
}

function result(
  status: TableReanchorStatus,
  verified: boolean,
  matchedCell: VersionedTableCell | null,
  candidateCount: number,
  reasons: string[],
): TableReanchorResult {
  return {
    schema: P77_TABLE_REANCHOR_SCHEMA,
    status,
    verified,
    matchedCell,
    candidateCount,
    reasons,
  };
}

export function reanchorTableCellAcrossRevisions(
  priorCell: VersionedTableCell,
  currentRevisionHash: string,
  currentCells: readonly VersionedTableCell[],
): TableReanchorResult {
  const sameRevision = currentRevisionHash === priorCell.revisionHash;

  // 1. Same revision + same coordinate + exact semantic header/unit/value is
  //    the only path that verifies without movement.
  if (sameRevision) {
    const coordinateCells = currentCells.filter((cell) => sameCoordinate(cell, priorCell));
    const exactCoordinateCell = coordinateCells.find(
      (cell) =>
        sameSemanticHeaderAndUnit(priorCell, cell) && sameValue(priorCell, cell),
    );
    if (exactCoordinateCell) {
      return result(
        'verified_same_revision',
        true,
        exactCoordinateCell,
        1,
        ['same_revision_same_coordinate', 'semantic_header_unit_value_match'],
      );
    }
  }

  // 2. Exact semantic re-anchor candidates anywhere in the current revision,
  //    preferring an exact rowKey match when the prior cell has one.
  const exactCandidates = currentCells.filter(
    (cell) => sameSemanticHeaderAndUnit(priorCell, cell) && sameValue(priorCell, cell),
  );

  let preferredCandidates = exactCandidates;
  let preferredByRowKey = false;
  if (rowKeyOf(priorCell) !== undefined) {
    const rowKeyMatches = exactCandidates.filter((cell) =>
      hasExactRowKey(priorCell, cell),
    );
    if (rowKeyMatches.length > 0) {
      preferredCandidates = rowKeyMatches;
      preferredByRowKey = true;
    }
  }

  if (preferredCandidates.length === 1) {
    const matchedCell = preferredCandidates[0]!;
    const atSameCoordinate = sameCoordinate(matchedCell, priorCell);
    const status: TableReanchorStatus =
      sameRevision && atSameCoordinate ? 'verified_same_revision' : 'reanchored';
    const reasons =
      status === 'verified_same_revision'
        ? ['same_revision_same_coordinate', 'semantic_header_unit_value_match']
        : ['reanchored', 'semantic_header_unit_value_match'];
    if (preferredByRowKey) reasons.push('row_key_match');
    return result(status, true, matchedCell, 1, reasons);
  }

  if (preferredCandidates.length >= 2) {
    const reasons = ['ambiguous_match', 'multiple_semantic_candidates'];
    if (preferredByRowKey) reasons.push('row_key_preferred_but_still_ambiguous');
    return result(
      'ambiguous_match',
      false,
      null,
      preferredCandidates.length,
      reasons,
    );
  }

  // 3. No exact semantic header + unit + value candidate exists.
  //    Inspect the same coordinate first, then a same-rowKey cell.
  const coordinateCells = currentCells.filter((cell) => sameCoordinate(cell, priorCell));
  if (coordinateCells.length > 0) {
    const coordinateCell =
      coordinateCells.find((cell) => sameSemanticHeaderAndUnit(priorCell, cell)) ??
      coordinateCells[0]!;
    if (!sameSemanticHeaderAndUnit(priorCell, coordinateCell)) {
      return result(
        'header_or_unit_changed',
        false,
        null,
        0,
        describeHeaderOrUnitChange(priorCell, coordinateCell),
      );
    }
    return result(
      'value_changed',
      false,
      coordinateCell,
      0,
      ['value_changed', 'value_mismatch', 'same_coordinate'],
    );
  }

  if (rowKeyOf(priorCell) !== undefined) {
    const rowKeyCells = currentCells.filter((cell) => hasExactRowKey(priorCell, cell));
    if (rowKeyCells.length > 0) {
      const semanticRowKeyCell = rowKeyCells.find((cell) =>
        sameSemanticHeaderAndUnit(priorCell, cell),
      );
      if (semanticRowKeyCell) {
        return result(
          'value_changed',
          false,
          semanticRowKeyCell,
          0,
          ['value_changed', 'value_mismatch', 'same_row_key'],
        );
      }
      const changedRowKeyCell = rowKeyCells[0]!;
      return result(
        'header_or_unit_changed',
        false,
        null,
        0,
        [...describeHeaderOrUnitChange(priorCell, changedRowKeyCell), 'same_row_key'],
      );
    }
  }

  return result(
    'removed',
    false,
    null,
    0,
    ['removed', 'cell_not_found_in_current_revision'],
  );
}
