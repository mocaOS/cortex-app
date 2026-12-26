#!/usr/bin/env bun
/**
 * Raw-row numeric claim audit (`cortex/p82-numeric-claims@1`).
 *
 * Recomputes paired baseline/candidate means and their delta directly from raw
 * per-item rows, independent of any declared summary, and fails closed on
 * missing pairs, duplicate or blank identifiers, forbidden split reuse and
 * summary drift outside tolerance.
 *
 * Pure and offline: no network, no environment reads, no writes.
 */

export const P82_NUMERIC_CLAIMS_SCHEMA =
  'cortex/p82-numeric-claims@1' as const;

export interface RawPairedMetricRow {
  id: string;
  splitHash: string;
  baselineValue: number;
  candidateValue: number;
}

export interface NumericClaimAudit {
  schema: typeof P82_NUMERIC_CLAIMS_SCHEMA;
  valid: boolean;
  recomputedBaselineMean: number;
  recomputedCandidateMean: number;
  recomputedDelta: number;
  pairedCount: number;
  summaryDriftDetected: boolean;
  missingPairedIdsDetected: boolean;
  reusedSplitDetected: boolean;
  reasons: string[];
}

const DEFAULT_TOLERANCE = 1e-6;

function exceedsTolerance(
  claimed: number,
  recomputed: number,
  tolerance: number,
): boolean {
  if (!Number.isFinite(claimed) || !Number.isFinite(recomputed)) {
    return true;
  }
  return Math.abs(claimed - recomputed) > tolerance;
}

export function auditNumericClaimFromRawRows(input: {
  rows: readonly RawPairedMetricRow[];
  claimedBaselineMean: number;
  claimedCandidateMean: number;
  claimedDelta: number;
  forbiddenSplitHashes?: readonly string[];
  tolerance?: number;
}): NumericClaimAudit {
  const {
    rows,
    claimedBaselineMean,
    claimedCandidateMean,
    claimedDelta,
    forbiddenSplitHashes = [],
    tolerance = DEFAULT_TOLERANCE,
  } = input;

  const effectiveTolerance =
    Number.isFinite(tolerance) && tolerance >= 0
      ? tolerance
      : DEFAULT_TOLERANCE;

  const reasons: string[] = [];
  const forbiddenSet = new Set(forbiddenSplitHashes);
  const reusedSplitDetected = rows.some((row) =>
    forbiddenSet.has(row.splitHash),
  );

  if (rows.length === 0) {
    reasons.push('empty: no raw paired metric rows supplied');
  }

  const seenIds = new Set<string>();
  let missingPairedIdsDetected = false;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const rawId = row.id;
    const rawIdIsString = typeof rawId === 'string';
    const trimmedId = rawIdIsString ? rawId.trim() : '';

    if (!rawIdIsString || trimmedId.length === 0) {
      missingPairedIdsDetected = true;
      reasons.push(`id: blank identifier at row ${index}`);
    } else if (seenIds.has(trimmedId)) {
      missingPairedIdsDetected = true;
      reasons.push(`id: duplicate identifier "${trimmedId}"`);
    } else {
      seenIds.add(trimmedId);
    }

    const baselineFinite =
      typeof row.baselineValue === 'number' &&
      Number.isFinite(row.baselineValue);
    const candidateFinite =
      typeof row.candidateValue === 'number' &&
      Number.isFinite(row.candidateValue);

    if (!baselineFinite || !candidateFinite) {
      missingPairedIdsDetected = true;
      reasons.push(
        `value: non-finite paired value at row ${index}${
          trimmedId.length > 0 ? ` ("${trimmedId}")` : ''
        }`,
      );
    }
  }

  if (reusedSplitDetected) {
    reasons.push('split: forbidden split hash reused in raw rows');
  }

  let recomputedBaselineMean = 0;
  let recomputedCandidateMean = 0;
  let recomputedDelta = 0;

  if (rows.length > 0) {
    let baselineSum = 0;
    let candidateSum = 0;
    for (const row of rows) {
      baselineSum += row.baselineValue;
      candidateSum += row.candidateValue;
    }
    recomputedBaselineMean = baselineSum / rows.length;
    recomputedCandidateMean = candidateSum / rows.length;
    recomputedDelta = recomputedCandidateMean - recomputedBaselineMean;
  }

  const baselineDrift = exceedsTolerance(
    claimedBaselineMean,
    recomputedBaselineMean,
    effectiveTolerance,
  );
  const candidateDrift = exceedsTolerance(
    claimedCandidateMean,
    recomputedCandidateMean,
    effectiveTolerance,
  );
  const deltaDrift = exceedsTolerance(
    claimedDelta,
    recomputedDelta,
    effectiveTolerance,
  );
  const summaryDriftDetected = baselineDrift || candidateDrift || deltaDrift;

  if (summaryDriftDetected) {
    const driftedFields: string[] = [];
    if (baselineDrift) driftedFields.push('baselineMean');
    if (candidateDrift) driftedFields.push('candidateMean');
    if (deltaDrift) driftedFields.push('delta');
    reasons.push(
      `summary: claimed ${driftedFields.join(
        ', ',
      )} drift beyond tolerance ${effectiveTolerance}`,
    );
  }

  const pairedCount = rows.length;

  const valid =
    rows.length > 0 &&
    !missingPairedIdsDetected &&
    !reusedSplitDetected &&
    !summaryDriftDetected &&
    reasons.length === 0;

  return {
    schema: P82_NUMERIC_CLAIMS_SCHEMA,
    valid,
    recomputedBaselineMean,
    recomputedCandidateMean,
    recomputedDelta,
    pairedCount,
    summaryDriftDetected,
    missingPairedIdsDetected,
    reusedSplitDetected,
    reasons,
  };
}
