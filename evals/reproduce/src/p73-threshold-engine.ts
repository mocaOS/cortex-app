#!/usr/bin/env bun
/**
 * Independent threshold engine (`cortex/p73-threshold-engine@1`).
 *
 * Recomputes every track score directly from raw per-query rows, verifies the
 * sealed candidate tree and per-track split identities, evaluates numeric
 * floors, and computes a deterministic seeded bootstrap paired lower 95%
 * bound whenever a paired positive lower bound is required.
 *
 * Pure and offline: no network, no environment reads, no writes.
 */

export const P73_THRESHOLD_ENGINE_SCHEMA =
  'cortex/p73-threshold-engine@1' as const;

export type SpecVersion = 'spec24' | 'spec25' | 'spec26';

export interface RawMetricRow {
  queryId: string;
  clusterId?: string;
  candidateScore: number;
  baselineScore?: number;
  status: 'pass' | 'fail' | 'skip' | 'timeout' | 'unavailable';
}

export interface TrackThresholdInput {
  trackId: string;
  suiteId: string;
  specVersion: SpecVersion;
  parentManifestHash: string;
  trackSplitHash: string;
  declaredSummaryScore: number;
  thresholdFloor: number;
  comparison: '>=' | '<=' | '==';
  requirePairedPositiveLowerBound?: boolean;
  candidateTree: string;
  rows: readonly RawMetricRow[];
}

export interface TrackThresholdVerdict {
  trackId: string;
  suiteId: string;
  specVersion: SpecVersion;
  recomputedScore: number;
  declaredSummaryScore: number;
  scoreDrift: number;
  pairedDelta?: number;
  pairedLower95?: number;
  floorPassed: boolean;
  integrityPassed: boolean;
  eligible: boolean;
  errors: Array<{ code: string; message: string }>;
}

export interface IndependentThresholdReport {
  schema: typeof P73_THRESHOLD_ENGINE_SCHEMA;
  ok: boolean;
  qualified: boolean;
  canonicalEligible: boolean;
  expectedTree: string;
  verdicts: TrackThresholdVerdict[];
  errors: Array<{ code: string; trackId?: string; message: string }>;
}

const DEFAULT_SEED = 42;
const DEFAULT_RESAMPLES = 2000;
const DEFAULT_TOLERANCE = 1e-6;
const EQUALITY_EPSILON = 1e-9;
const SUPPORTED_SPEC_VERSIONS: ReadonlySet<string> = new Set([
  'spec24',
  'spec25',
  'spec26',
]);
const VALID_STATUSES: ReadonlySet<string> = new Set([
  'pass',
  'fail',
  'skip',
  'timeout',
  'unavailable',
]);
const INCOMPLETE_STATUSES: ReadonlySet<string> = new Set([
  'skip',
  'timeout',
  'unavailable',
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? lowerValue;
  if (lower === upper) return lowerValue;
  return lowerValue + (upperValue - lowerValue) * (position - lower);
}

function bootstrapLower95(
  deltas: readonly number[],
  seed: number,
  resamples: number,
): number {
  if (deltas.length === 0) return Number.NaN;
  const rng = createMulberry32(seed);
  const n = deltas.length;
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const index = Math.floor(rng() * n);
      sum += deltas[index] ?? 0;
    }
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  return quantileSorted(means, 0.025);
}

function evaluateFloor(
  score: number,
  floor: number,
  comparison: TrackThresholdInput['comparison'],
): boolean {
  switch (comparison) {
    case '>=':
      return score >= floor;
    case '<=':
      return score <= floor;
    case '==':
      return Math.abs(score - floor) <= EQUALITY_EPSILON;
    default:
      return false;
  }
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

interface LocalError {
  code: string;
  message: string;
}

function addLocalError(
  errors: LocalError[],
  code: string,
  message: string,
): void {
  if (errors.some((error) => error.code === code && error.message === message)) {
    return;
  }
  errors.push({ code, message });
}

export function verifyIndependentThresholds(
  tracks: readonly TrackThresholdInput[],
  options: {
    expectedTree: string;
    seed?: number;
    resamples?: number;
    tolerance?: number;
  },
): IndependentThresholdReport {
  const expectedTree =
    typeof options?.expectedTree === 'string' ? options.expectedTree : '';
  const seed =
    isFiniteNumber(options?.seed) ? Math.trunc(options.seed) : DEFAULT_SEED;
  const rawResamples = isFiniteNumber(options?.resamples)
    ? Math.trunc(options.resamples)
    : DEFAULT_RESAMPLES;
  const resamples = Math.max(1, rawResamples);
  const rawTolerance = isFiniteNumber(options?.tolerance)
    ? options.tolerance
    : DEFAULT_TOLERANCE;
  const tolerance = Math.max(0, rawTolerance);

  const reportErrors: Array<{
    code: string;
    trackId?: string;
    message: string;
  }> = [];

  if (!isNonEmptyString(expectedTree)) {
    reportErrors.push({
      code: 'invalid_expected_tree',
      message: 'options.expectedTree must be a non-empty string',
    });
  }
  if (!Array.isArray(tracks) || tracks.length === 0) {
    reportErrors.push({
      code: 'no_tracks',
      message: 'at least one track is required for threshold verification',
    });
  }

  const safeTracks = Array.isArray(tracks) ? tracks : [];
  const verdicts: TrackThresholdVerdict[] = [];
  const integrityFlags: boolean[] = [];

  for (const track of safeTracks) {
    const errors: LocalError[] = [];
    let integrityPassed = true;
    const failIntegrity = (code: string, message: string): void => {
      integrityPassed = false;
      addLocalError(errors, code, message);
    };

    const trackId = typeof track?.trackId === 'string' ? track.trackId : '';
    const suiteId = typeof track?.suiteId === 'string' ? track.suiteId : '';
    const specVersion = track?.specVersion;
    const declaredSummaryScore = track?.declaredSummaryScore;
    const thresholdFloor = track?.thresholdFloor;
    const comparison = track?.comparison;
    const rows: readonly RawMetricRow[] = Array.isArray(track?.rows)
      ? track.rows
      : [];

    if (!isNonEmptyString(trackId)) {
      failIntegrity('invalid_track_input', 'trackId must be a non-empty string');
    }
    if (!isNonEmptyString(suiteId)) {
      failIntegrity('invalid_track_input', 'suiteId must be a non-empty string');
    }
    if (
      typeof specVersion !== 'string' ||
      !SUPPORTED_SPEC_VERSIONS.has(specVersion)
    ) {
      failIntegrity(
        'unsupported_spec_version',
        `specVersion ${String(specVersion)} must be spec24, spec25 or spec26`,
      );
    }
    if (!isNonEmptyString(track?.parentManifestHash)) {
      failIntegrity(
        'invalid_track_input',
        'parentManifestHash must be a non-empty string',
      );
    }
    if (!isNonEmptyString(track?.trackSplitHash)) {
      failIntegrity(
        'invalid_track_input',
        'trackSplitHash must be a non-empty string',
      );
    }
    if (!isNonEmptyString(track?.candidateTree)) {
      failIntegrity(
        'invalid_track_input',
        'candidateTree must be a non-empty string',
      );
    }
    if (!isFiniteNumber(declaredSummaryScore)) {
      failIntegrity(
        'invalid_declared_score',
        `declaredSummaryScore ${String(declaredSummaryScore)} must be a finite number`,
      );
    }
    if (!isFiniteNumber(thresholdFloor)) {
      failIntegrity(
        'invalid_threshold_floor',
        `thresholdFloor ${String(thresholdFloor)} must be a finite number`,
      );
    }
    if (comparison !== '>=' && comparison !== '<=' && comparison !== '==') {
      failIntegrity(
        'invalid_comparison',
        `comparison ${String(comparison)} must be >=, <= or ==`,
      );
    }

    if (rows.length === 0) {
      failIntegrity('empty_rows', 'rows must contain at least one raw metric row');
    }

    if (track?.candidateTree !== expectedTree) {
      failIntegrity(
        'post_seal_drift',
        `candidateTree ${String(track?.candidateTree)} does not match expectedTree ${expectedTree}`,
      );
    }

    const seenQueryIds = new Set<string>();
    const duplicateQueryIds = new Set<string>();
    const candidateScores: number[] = [];
    let allCandidateFinite = rows.length > 0;
    let allBaselineFinite = rows.length > 0;
    const incompleteStatusRows: string[] = [];

    for (const row of rows) {
      const queryId = typeof row?.queryId === 'string' ? row.queryId : '';
      if (!isNonEmptyString(queryId)) {
        failIntegrity(
          'invalid_query_id',
          `row queryId ${String(row?.queryId)} must be a non-empty string`,
        );
      } else if (seenQueryIds.has(queryId)) {
        duplicateQueryIds.add(queryId);
      } else {
        seenQueryIds.add(queryId);
      }

      if (typeof row?.status !== 'string' || !VALID_STATUSES.has(row.status)) {
        failIntegrity(
          'invalid_row_status',
          `row ${queryId} has unsupported status ${String(row?.status)}`,
        );
      } else if (INCOMPLETE_STATUSES.has(row.status)) {
        incompleteStatusRows.push(`${queryId}:${row.status}`);
      }

      if (isFiniteNumber(row?.candidateScore)) {
        candidateScores.push(row.candidateScore);
      } else {
        allCandidateFinite = false;
        failIntegrity(
          'invalid_score',
          `row ${queryId} candidateScore ${String(row?.candidateScore)} must be a finite number`,
        );
      }

      if (!isFiniteNumber(row?.baselineScore)) {
        allBaselineFinite = false;
      }
    }

    if (duplicateQueryIds.size > 0) {
      failIntegrity(
        'duplicate_query_ids',
        `duplicate queryIds: ${[...duplicateQueryIds].sort().join(', ')}`,
      );
    }
    if (incompleteStatusRows.length > 0) {
      failIntegrity(
        'incomplete_row_status',
        `incomplete status rows: ${incompleteStatusRows.join(', ')}`,
      );
    }

    const recomputedScore = mean(candidateScores);
    const scoreDrift =
      isFiniteNumber(declaredSummaryScore) && Number.isFinite(recomputedScore)
        ? Math.abs(declaredSummaryScore - recomputedScore)
        : 0;
    if (scoreDrift > tolerance) {
      failIntegrity(
        'score_drift',
        `score drift ${scoreDrift} exceeds tolerance ${tolerance} ` +
          `(declared ${declaredSummaryScore}, recomputed ${recomputedScore})`,
      );
    }

    let pairedDelta: number | undefined;
    let pairedLower95: number | undefined;
    if (allCandidateFinite && allBaselineFinite) {
      const deltas = rows.map(
        (row) => row.candidateScore - (row.baselineScore as number),
      );
      pairedDelta = mean(deltas);
      pairedLower95 = bootstrapLower95(deltas, seed, resamples);
    }

    if (track?.requirePairedPositiveLowerBound === true) {
      if (rows.length === 0) {
        failIntegrity(
          'missing_baseline_scores',
          'paired lower bound requires raw rows with baseline scores',
        );
      } else if (!allBaselineFinite) {
        failIntegrity(
          'missing_baseline_scores',
          'paired positive lower bound requires baselineScore on every row',
        );
      }
      if (pairedLower95 === undefined || !Number.isFinite(pairedLower95)) {
        failIntegrity(
          'paired_lower_bound_failed',
          'paired lower 95% bound could not be computed',
        );
      } else if (!(pairedLower95 > 0)) {
        failIntegrity(
          'paired_lower_bound_failed',
          `paired lower 95% bound ${pairedLower95} is not positive`,
        );
      }
    }

    const floorPassed =
      isFiniteNumber(recomputedScore) &&
      isFiniteNumber(thresholdFloor) &&
      (comparison === '>=' || comparison === '<=' || comparison === '==')
        ? evaluateFloor(recomputedScore, thresholdFloor, comparison)
        : false;
    if (!floorPassed) {
      addLocalError(
        errors,
        'threshold_not_met',
        `recomputed score ${recomputedScore} fails ${String(comparison)} ${String(thresholdFloor)}`,
      );
    }

    verdicts.push({
      trackId,
      suiteId,
      specVersion: specVersion as SpecVersion,
      recomputedScore,
      declaredSummaryScore: isFiniteNumber(declaredSummaryScore)
        ? declaredSummaryScore
        : 0,
      scoreDrift,
      ...(pairedDelta !== undefined ? { pairedDelta } : {}),
      ...(pairedLower95 !== undefined ? { pairedLower95 } : {}),
      floorPassed,
      integrityPassed,
      eligible: false,
      errors,
    });
    integrityFlags.push(integrityPassed);
  }

  const markCrossTrackError = (index: number, code: string, message: string): void => {
    const verdict = verdicts[index];
    if (!verdict) return;
    addLocalError(verdict.errors, code, message);
    verdict.integrityPassed = false;
    integrityFlags[index] = false;
  };

  // Sibling tracks may share a parent manifest hash; only the per-track split
  // hash must be unique across distinct suites.
  const splitHashToIndices = new Map<string, number[]>();
  const trackIdToIndices = new Map<string, number[]>();
  safeTracks.forEach((track, index) => {
    if (isNonEmptyString(track?.trackSplitHash)) {
      const list = splitHashToIndices.get(track.trackSplitHash) ?? [];
      list.push(index);
      splitHashToIndices.set(track.trackSplitHash, list);
    }
    if (isNonEmptyString(track?.trackId)) {
      const list = trackIdToIndices.get(track.trackId) ?? [];
      list.push(index);
      trackIdToIndices.set(track.trackId, list);
    }
  });

  for (const [trackSplitHash, indices] of splitHashToIndices) {
    const suiteIds = new Set(
      indices.map((index) => verdicts[index]?.suiteId ?? ''),
    );
    if (suiteIds.size > 1) {
      const suites = [...suiteIds].sort().join(', ');
      for (const index of indices) {
        markCrossTrackError(
          index,
          'duplicate_split_hash_across_suites',
          `trackSplitHash ${trackSplitHash} is reused across distinct suites: ${suites}`,
        );
      }
    }
  }

  for (const [trackId, indices] of trackIdToIndices) {
    if (indices.length > 1) {
      for (const index of indices) {
        markCrossTrackError(
          index,
          'duplicate_track_id',
          `trackId ${trackId} appears ${indices.length} times`,
        );
      }
    }
  }

  for (const verdict of verdicts) {
    verdict.eligible =
      verdict.integrityPassed &&
      verdict.floorPassed &&
      verdict.errors.length === 0;
  }

  const verdictErrors = verdicts.flatMap((verdict) =>
    verdict.errors.map((error) => ({
      code: error.code,
      trackId: verdict.trackId,
      message: error.message,
    })),
  );
  const errors = [...reportErrors, ...verdictErrors];
  const zeroErrors = errors.length === 0;
  const everyVerdictEligible =
    verdicts.length > 0 && verdicts.every((verdict) => verdict.eligible);
  const qualified = zeroErrors && everyVerdictEligible;
  const canonicalEligible = zeroErrors && everyVerdictEligible;
  const ok = zeroErrors && verdicts.length > 0;

  return {
    schema: P73_THRESHOLD_ENGINE_SCHEMA,
    ok,
    qualified,
    canonicalEligible,
    expectedTree,
    verdicts,
    errors,
  };
}
