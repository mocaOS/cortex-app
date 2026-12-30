/**
 * Strictly internal visibility and bi-temporal clock eligibility seam.
 *
 * Pure synchronous predicates over narrow structural inputs only: no engine,
 * gateway, SQL, cache, timer or allocation. Every exported predicate returns a
 * primitive boolean (or the scalar standing rank decision) so callers keep
 * their existing query strings, buffer order and cache lifetimes byte-exact.
 */

export interface TemporalEvidenceRow {
  recorded_at: number;
  expired_at: number | null;
  valid_at: number | null;
}

export interface TemporalBeliefRow extends TemporalEvidenceRow {
  invalid_at: number | null;
}

export interface TemporalEligibleEvidenceLike {
  recordedAt?: number;
  recorded_at?: number;
  expiredAt?: number | null;
  expired_at?: number | null;
  validAt?: number;
  valid_at?: number | null;
}

export interface TemporalEligibleBeliefLike extends TemporalEligibleEvidenceLike {
  invalidAt?: number;
  invalid_at?: number | null;
}

export interface TemporalHydratedEvidenceRow {
  recorded_at?: unknown;
  expired_at?: unknown;
  valid_at?: unknown;
}

export interface TemporalHydratedBeliefRow extends TemporalHydratedEvidenceRow {
  invalid_at?: unknown;
}

export interface NeighborTemporalRecord {
  recordedAt: number;
  validAt?: number | null;
  expiredAt?: number | null;
  status?: string;
}

export interface NeighborTemporalWindow {
  asOfValid?: number;
  asOfRecorded?: number;
}

/** Evidence status visible to recall/index/listing: only active. */
export function isEvidenceStatusVisible(status: unknown): boolean {
  return status === "active";
}

/** Evidence liveness for support/citation walks: active or archived. */
export function isEvidenceStatusAlive(status: unknown): boolean {
  return status === "active" || status === "archived";
}

/** Belief standing liveness: not retracted and not superseded. */
export function isBeliefStandingLive(standing: unknown): boolean {
  return standing !== "retracted" && standing !== "superseded";
}

export function isExpiredAt(expiredAt: number | null | undefined): boolean {
  return expiredAt !== null && expiredAt !== undefined;
}

export function isEvidenceRecordLive(status: unknown, expiredAt: number | null | undefined): boolean {
  return isEvidenceStatusVisible(status) && !isExpiredAt(expiredAt);
}

export function isEvidenceRecordAlive(status: unknown, expiredAt: number | null | undefined): boolean {
  return isEvidenceStatusAlive(status) && !isExpiredAt(expiredAt);
}

export function isBeliefRecordLive(standing: unknown, expiredAt: number | null | undefined): boolean {
  return isBeliefStandingLive(standing) && !isExpiredAt(expiredAt);
}

/** Narrow DB row predicate: live belief standing with no expiry set. */
export function isBeliefRowActive(row: {
  standing: unknown;
  expired_at: number | null;
}): boolean {
  return isBeliefStandingLive(row.standing) && row.expired_at === null;
}

/** Narrow DB row predicate: active (visible) evidence with no expiry set. */
export function isEvidenceRowActive(row: {
  status: unknown;
  expired_at: number | null;
}): boolean {
  return isEvidenceStatusVisible(row.status) && row.expired_at === null;
}

/** Narrow DB row predicate: alive (active/archived) evidence with no expiry set. */
export function isEvidenceRowAlive(row: {
  status: unknown;
  expired_at: number | null;
}): boolean {
  return isEvidenceStatusAlive(row.status) && row.expired_at === null;
}

/** Standing liveness check that only excludes retracted rows. */
export function isBeliefStandingNotRetracted(standing: unknown): boolean {
  return standing !== "retracted";
}

/** Belief bi-temporal valid/invalid window at a point in time. */
export function isBeliefWindowEligibleAt(
  belief: { validAt?: number | null; valid_at?: number | null; invalidAt?: number | null; invalid_at?: number | null },
  now: number,
): boolean {
  const validAt = belief.validAt !== undefined ? belief.validAt : belief.valid_at;
  if (validAt !== undefined && validAt !== null && validAt > now) return false;
  const invalidAt = belief.invalidAt !== undefined ? belief.invalidAt : belief.invalid_at;
  if (invalidAt !== undefined && invalidAt !== null && invalidAt <= now) return false;
  return true;
}

/** Public belief record eligibility at a clock point (standing + expiry + window). */
export function isBeliefEligibleAt(
  belief: {
    standing: unknown;
    expiredAt?: number | null;
    validAt?: number | null;
    invalidAt?: number | null;
  },
  now: number,
): boolean {
  if (!isBeliefStandingLive(belief.standing)) return false;
  if (isExpiredAt(belief.expiredAt)) return false;
  return isBeliefWindowEligibleAt(belief, now);
}

export function standingMeetsMinimum(
  standing: unknown,
  minStanding: string | undefined,
): boolean {
  if (minStanding === undefined) return true;
  let rank: number;
  switch (standing) {
    case "proposed":
      rank = 1;
      break;
    case "corroborated":
    case "contested":
      rank = 2;
      break;
    case "accepted":
      rank = 3;
      break;
    default:
      rank = 0;
      break;
  }
  let minRank: number;
  switch (minStanding) {
    case "proposed":
      minRank = 1;
      break;
    case "corroborated":
    case "contested":
      minRank = 2;
      break;
    case "accepted":
      minRank = 3;
      break;
    default:
      minRank = 0;
      break;
  }
  return rank >= minRank;
}

/** Recall-pipeline evidence admission (archived never a candidate). */
export function evidenceRecallAdmitted(
  status: unknown,
  expiredAt: number | null | undefined,
  includeHistory: boolean,
): boolean {
  if (status === "archived") return false;
  if (includeHistory) return true;
  return isEvidenceStatusVisible(status) && !isExpiredAt(expiredAt);
}

/** Recall-pipeline belief admission with superseded point-in-time window rule. */
export function beliefRecallAdmitted(
  standing: unknown,
  expiredAt: number | null | undefined,
  includeHistory: boolean,
  hasTemporalWindow: boolean,
): boolean {
  if (includeHistory) return true;
  if (standing === "retracted") return false;
  if (standing === "superseded") return hasTemporalWindow;
  return !isExpiredAt(expiredAt);
}

/** Engine in-memory recall/hydration temporal window over materialized rows. */
export function temporalEvidenceOk(
  row: TemporalEvidenceRow,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  if (asOfRecorded !== undefined) {
    if (row.recorded_at > asOfRecorded) return false;
    if (row.expired_at !== null && row.expired_at <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    if (row.valid_at !== null && row.valid_at > asOfValid) return false;
    if (row.valid_at === null && asOfRecorded === undefined && row.recorded_at > asOfValid) {
      return false;
    }
  }
  return true;
}

export function temporalBeliefOk(
  row: TemporalBeliefRow,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  if (asOfRecorded !== undefined) {
    if (row.recorded_at > asOfRecorded) return false;
    if (row.expired_at !== null && row.expired_at <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    if (row.valid_at !== null && row.valid_at > asOfValid) return false;
    if (row.invalid_at !== null && row.invalid_at <= asOfValid) return false;
    if (row.valid_at === null && asOfRecorded === undefined && row.recorded_at > asOfValid) {
      return false;
    }
  }
  return true;
}

function eligibleRecordedAt(record: TemporalEligibleEvidenceLike): number {
  if (typeof record.recordedAt === "number") return record.recordedAt;
  if (typeof record.recorded_at === "number") return record.recorded_at;
  return Number.NEGATIVE_INFINITY;
}

function eligibleValidAt(record: TemporalEligibleEvidenceLike): number | undefined {
  if (typeof record.validAt === "number") return record.validAt;
  if (typeof record.valid_at === "number") return record.valid_at;
  return undefined;
}

function eligibleExpiredAt(record: TemporalEligibleEvidenceLike): number | undefined {
  if (record.expiredAt !== undefined && record.expiredAt !== null) return record.expiredAt;
  if (typeof record.expired_at === "number") return record.expired_at;
  return undefined;
}

function eligibleInvalidAt(record: TemporalEligibleBeliefLike): number | undefined {
  if (record.invalidAt !== undefined) return record.invalidAt;
  if (typeof record.invalid_at === "number") return record.invalid_at;
  return undefined;
}

/** Source-filter/resolution snapshot eligibility over public record shapes. */
export function temporalEvidenceEligibleAt(
  record: TemporalEligibleEvidenceLike,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  const recordedAt = eligibleRecordedAt(record);
  const expiredAt = eligibleExpiredAt(record);
  const validAt = eligibleValidAt(record);
  if (asOfRecorded === undefined && asOfValid === undefined) {
    if (expiredAt !== undefined) return false;
  }
  if (asOfRecorded !== undefined) {
    if (recordedAt > asOfRecorded) return false;
    if (expiredAt !== undefined && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    if (validAt !== undefined && validAt > asOfValid) return false;
    if (validAt === undefined && asOfRecorded === undefined && recordedAt > asOfValid) {
      return false;
    }
  }
  return true;
}

export function temporalBeliefEligibleAt(
  record: TemporalEligibleBeliefLike,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  const recordedAt = eligibleRecordedAt(record);
  const expiredAt = eligibleExpiredAt(record);
  const validAt = eligibleValidAt(record);
  const invalidAt = eligibleInvalidAt(record);
  if (asOfRecorded === undefined && asOfValid === undefined) {
    if (expiredAt !== undefined) return false;
  }
  if (asOfRecorded !== undefined) {
    if (recordedAt > asOfRecorded) return false;
    if (expiredAt !== undefined && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    if (validAt !== undefined && validAt > asOfValid) return false;
    if (invalidAt !== undefined && invalidAt <= asOfValid) return false;
    if (validAt === undefined && asOfRecorded === undefined && recordedAt > asOfValid) {
      return false;
    }
  }
  return true;
}

/** p70 hydrated batch temporal window (Number coercion, finite recorded guard). */
export function temporalEvidenceHydratedOk(
  row: TemporalHydratedEvidenceRow,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  const recordedAt = Number(row.recorded_at);
  const expiredAt =
    row.expired_at === null || row.expired_at === undefined ? null : Number(row.expired_at);
  if (asOfRecorded !== undefined) {
    if (Number.isFinite(recordedAt) && recordedAt > asOfRecorded) return false;
    if (expiredAt !== null && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    const validAt =
      row.valid_at === null || row.valid_at === undefined ? null : Number(row.valid_at);
    if (validAt !== null && validAt > asOfValid) return false;
    if (
      validAt === null &&
      asOfRecorded === undefined &&
      Number.isFinite(recordedAt) &&
      recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

export function temporalBeliefHydratedOk(
  row: TemporalHydratedBeliefRow,
  asOfValid?: number,
  asOfRecorded?: number,
): boolean {
  const recordedAt = Number(row.recorded_at);
  const expiredAt =
    row.expired_at === null || row.expired_at === undefined ? null : Number(row.expired_at);
  if (asOfRecorded !== undefined) {
    if (Number.isFinite(recordedAt) && recordedAt > asOfRecorded) return false;
    if (expiredAt !== null && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    const validAt =
      row.valid_at === null || row.valid_at === undefined ? null : Number(row.valid_at);
    const invalidAt =
      row.invalid_at === null || row.invalid_at === undefined ? null : Number(row.invalid_at);
    if (validAt !== null && validAt > asOfValid) return false;
    if (invalidAt !== null && invalidAt <= asOfValid) return false;
    if (
      validAt === null &&
      asOfRecorded === undefined &&
      Number.isFinite(recordedAt) &&
      recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

/** Neighbour-passage temporal eligibility (expiry excluded without asOfRecorded). */
export function neighborEvidenceTemporalOk(
  record: NeighborTemporalRecord,
  window: NeighborTemporalWindow = {},
): boolean {
  if (record.status !== undefined && record.status !== "active") return false;
  const asOfValid = window.asOfValid;
  const asOfRecorded = window.asOfRecorded;
  if (asOfRecorded === undefined) {
    if (record.expiredAt !== undefined && record.expiredAt !== null) return false;
  } else {
    if (record.recordedAt > asOfRecorded) return false;
    if (
      record.expiredAt !== undefined &&
      record.expiredAt !== null &&
      record.expiredAt <= asOfRecorded
    ) {
      return false;
    }
  }
  if (asOfValid !== undefined) {
    if (
      record.validAt !== undefined &&
      record.validAt !== null &&
      record.validAt > asOfValid
    ) {
      return false;
    }
    if (
      (record.validAt === undefined || record.validAt === null) &&
      asOfRecorded === undefined &&
      record.recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}
