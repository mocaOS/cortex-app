/**
 * P82 numeric claims — raw-row recomputation proposal controls.
 * Pure in-memory rows; zero network/environment/writes.
 */

import { describe, expect, test } from 'bun:test';

import {
  P82_NUMERIC_CLAIMS_SCHEMA,
  auditNumericClaimFromRawRows,
  type RawPairedMetricRow,
} from '../src/p82-numeric-claims.ts';

const SPLIT_A = 'a'.repeat(64);
const SPLIT_B = 'b'.repeat(64);

function row(
  id: string,
  baselineValue: number,
  candidateValue: number,
  splitHash: string = SPLIT_A,
): RawPairedMetricRow {
  return { id, splitHash, baselineValue, candidateValue };
}

describe('P82 numeric claims — schema and clean raw recomputation', () => {
  test('exposes the schema constant and validates agreeing claims', () => {
    const rows = [
      row('q-001', 0.3, 0.5),
      row('q-002', 0.5, 0.7),
      row('q-003', 0.4, 0.6),
    ];

    const audit = auditNumericClaimFromRawRows({
      rows,
      claimedBaselineMean: 0.4,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.2,
    });

    expect(audit.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
    expect(P82_NUMERIC_CLAIMS_SCHEMA).toBe('cortex/p82-numeric-claims@1');
    expect(audit.valid).toBe(true);
    expect(audit.pairedCount).toBe(3);
    expect(audit.recomputedBaselineMean).toBeCloseTo(0.4, 12);
    expect(audit.recomputedCandidateMean).toBeCloseTo(0.6, 12);
    expect(audit.recomputedDelta).toBeCloseTo(0.2, 12);
    expect(audit.summaryDriftDetected).toBe(false);
    expect(audit.missingPairedIdsDetected).toBe(false);
    expect(audit.reusedSplitDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test('recomputes from raw rows rather than trusting claimed summary values', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [
        row('q-001', 0.2, 0.4),
        row('q-002', 0.6, 0.8),
      ],
      claimedBaselineMean: 0.9,
      claimedCandidateMean: 0.9,
      claimedDelta: 0.0,
    });

    expect(audit.recomputedBaselineMean).toBeCloseTo(0.4, 12);
    expect(audit.recomputedCandidateMean).toBeCloseTo(0.6, 12);
    expect(audit.recomputedDelta).toBeCloseTo(0.2, 12);
    expect(audit.summaryDriftDetected).toBe(true);
    expect(audit.valid).toBe(false);
    expect(audit.reasons.join(' ')).toContain('drift');
  });

  test('accepts drift within tolerance and rejects drift beyond tolerance', () => {
    const rows = [row('q-001', 0.2, 0.6)];
    const within = auditNumericClaimFromRawRows({
      rows,
      claimedBaselineMean: 0.2 + 5e-7,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.4,
    });
    expect(within.summaryDriftDetected).toBe(false);
    expect(within.valid).toBe(true);

    const beyond = auditNumericClaimFromRawRows({
      rows,
      claimedBaselineMean: 0.2 + 2e-6,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.4,
    });
    expect(beyond.summaryDriftDetected).toBe(true);
    expect(beyond.valid).toBe(false);

    const customTolerance = auditNumericClaimFromRawRows({
      rows,
      claimedBaselineMean: 0.25,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.4,
      tolerance: 0.1,
    });
    expect(customTolerance.summaryDriftDetected).toBe(false);
    expect(customTolerance.valid).toBe(true);
  });

  test('detects claimed delta drift independently', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [row('q-001', 0.2, 0.5)],
      claimedBaselineMean: 0.2,
      claimedCandidateMean: 0.5,
      claimedDelta: 0.5,
    });
    expect(audit.summaryDriftDetected).toBe(true);
    expect(audit.valid).toBe(false);
  });

  test('supports optional forbidden split hashes when not reused', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [row('q-001', 0.2, 0.5, SPLIT_A)],
      claimedBaselineMean: 0.2,
      claimedCandidateMean: 0.5,
      claimedDelta: 0.3,
      forbiddenSplitHashes: [SPLIT_B],
    });
    expect(audit.reusedSplitDetected).toBe(false);
    expect(audit.valid).toBe(true);
  });
});

describe('P82 numeric claims — fail-closed negatives', () => {
  test('rejects empty rows', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [],
      claimedBaselineMean: 0,
      claimedCandidateMean: 0,
      claimedDelta: 0,
    });
    expect(audit.valid).toBe(false);
    expect(audit.pairedCount).toBe(0);
    expect(audit.recomputedBaselineMean).toBe(0);
    expect(audit.recomputedCandidateMean).toBe(0);
    expect(audit.recomputedDelta).toBe(0);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test('rejects duplicate and blank identifiers', () => {
    const duplicate = auditNumericClaimFromRawRows({
      rows: [row('q-001', 0.2, 0.5), row('q-001', 0.4, 0.7)],
      claimedBaselineMean: 0.3,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.3,
    });
    expect(duplicate.missingPairedIdsDetected).toBe(true);
    expect(duplicate.valid).toBe(false);

    const blank = auditNumericClaimFromRawRows({
      rows: [row('  ', 0.2, 0.5)],
      claimedBaselineMean: 0.2,
      claimedCandidateMean: 0.5,
      claimedDelta: 0.3,
    });
    expect(blank.missingPairedIdsDetected).toBe(true);
    expect(blank.valid).toBe(false);
  });

  test('rejects non-finite paired values', () => {
    for (const bad of [
      [row('q-001', Number.NaN, 0.5), row('q-002', 0.2, 0.5)],
      [row('q-001', 0.2, Number.POSITIVE_INFINITY)],
      [row('q-001', 0.2, Number.NEGATIVE_INFINITY)],
    ]) {
      const audit = auditNumericClaimFromRawRows({
        rows: bad,
        claimedBaselineMean: 0.2,
        claimedCandidateMean: 0.5,
        claimedDelta: 0.3,
      });
      expect(audit.missingPairedIdsDetected).toBe(true);
      expect(audit.valid).toBe(false);
      expect(audit.reasons.length).toBeGreaterThan(0);
    }
  });

  test('rejects forbidden split hash reuse', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [row('q-001', 0.2, 0.5, SPLIT_A), row('q-002', 0.4, 0.7, SPLIT_B)],
      claimedBaselineMean: 0.3,
      claimedCandidateMean: 0.6,
      claimedDelta: 0.3,
      forbiddenSplitHashes: [SPLIT_B],
    });
    expect(audit.reusedSplitDetected).toBe(true);
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test('treats non-finite claimed summaries as drift', () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [row('q-001', 0.2, 0.5)],
      claimedBaselineMean: Number.NaN,
      claimedCandidateMean: 0.5,
      claimedDelta: 0.3,
    });
    expect(audit.summaryDriftDetected).toBe(true);
    expect(audit.valid).toBe(false);
  });
});
