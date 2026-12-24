/**
 * Wave 52 §4.1 — pure register coverage predicate.
 *
 * Decides whether an authoritative coverage proof exists for one decision
 * lookup. The predicate is pure: it reads no storage, environment, clock or
 * model, and defines local structural types. Callers verify signatures,
 * approvals, policy configuration and source lookups at their seams and pass
 * the resulting flags and observations here.
 *
 * Fail-closed: missing, partial, stale, truncated, filtered, overflowed,
 * cancelled, changed or scope-restricted coverage is never complete. A failure
 * carries only a generic reason code and no source identifier, so inaccessible
 * sources cannot leak through the result.
 */

/** Spec §4.2 cap: 32 matching decision events plus one overflow sentinel. */
export const MAX_REGISTER_DECISION_EVENTS = 32;

export type CoverageMethod = "register" | "snapshot";

export type CoverageFeedState = "current" | "partial" | "missing" | "interrupted";

export interface CoverageQuery {
  subject: string;
  setting: string;
  /** UTC milliseconds, pinned once per request. */
  asOfValid: number;
  /** UTC milliseconds, pinned once per request. */
  asOfRecorded: number;
  /** Authorized scope IDs after grant resolution; empty denies coverage. */
  allowedScopes: readonly string[];
}

export interface RequiredCoverageSource {
  /** Stable opaque source identifier. */
  sourceId: string;
  /** Scope holding the source; must be in the query's allowed scopes. */
  scopeId: string;
  /** Local policy configures this source as authoritative for the lookup. */
  configured: boolean;
  /** The allowed lookup actually included this source. */
  included: boolean;
  feedState: CoverageFeedState;
  /** Revision this lookup observed. */
  revision: string;
  /** Revision local policy or the snapshot expects; a mismatch is stale. */
  expectedRevision: string;
}

export interface RegisterProof {
  method: "register";
  sourceId: string;
  scopeId: string;
  /** The local register is configured and authorized for this lookup. */
  configured: boolean;
  revision: string;
  expectedRevision: string;
}

export interface SnapshotProof {
  method: "snapshot";
  sourceId: string;
  scopeId: string;
  /** Verified at the signed-evidence seam before calling the predicate. */
  signed: boolean;
  /** Verified current authorization for this request. */
  authorized: boolean;
  revision: string;
  expectedRevision: string;
  /** Half-open valid-time interval in UTC ms: [coveredFrom, coveredTo). */
  coveredFrom: number;
  coveredTo: number;
}

export type CoverageProof = RegisterProof | SnapshotProof;

export interface CoverageLookup {
  /** Exact coordinates the lookup actually covered; must match the query. */
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
  /** Revision observed by the allowed lookup; must match proof.revision. */
  revision: string;
  /** Matching decision events observed; capped at 32 plus one sentinel. */
  matchingEvents: number;
  /** The bounded lookup appended its overflow sentinel. */
  overflowSentinel: boolean;
  /** Any register or candidate truncation occurred. */
  truncated: boolean;
  /** Cancellation stopped the lookup. */
  cancelled: boolean;
  /** The allowed lookup was exhaustive for this subject, setting and time. */
  exhaustive: boolean;
  /** Required source IDs whose records were filtered out of the lookup. */
  filteredRequiredSourceIds: readonly string[];
  /** Unresolved sync, feed or integrity gaps. */
  unresolvedGaps: readonly string[];
  /** Required records changed after the proof revision was taken. */
  changedSinceSnapshot: boolean;
}

export interface CoverageInput {
  query: CoverageQuery;
  proof: CoverageProof;
  /**
   * Authoritative sources required to make the proof exhaustive. An empty list
   * cannot establish completeness.
   */
  requiredSources: readonly RequiredCoverageSource[];
  lookup: CoverageLookup;
}

export type CoverageFailureReason =
  | "invalid_input"
  | "unconfigured_register"
  | "unauthorized_snapshot"
  | "outside_covered_interval"
  | "scope_restricted"
  | "stale_revision"
  | "missing_source"
  | "partial_sync"
  | "excluded_source"
  | "overflow"
  | "cancelled"
  | "truncated"
  | "not_exhaustive"
  | "filtered_required_record"
  | "unresolved_gap"
  | "changed_since_snapshot"
  | "lookup_mismatch";

/** What proves exhaustive coverage. Only present on a complete result. */
export interface CoverageProofRecord {
  method: CoverageMethod;
  sourceId: string;
  revision: string;
}

export type CoverageResult =
  | { complete: true; proof: CoverageProofRecord; reason: null }
  | { complete: false; proof: null; reason: CoverageFailureReason };

function fail(reason: CoverageFailureReason): CoverageResult {
  return { complete: false, proof: null, reason };
}

function complete(proof: CoverageProofRecord): CoverageResult {
  return { complete: true, proof, reason: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

const FEED_STATES: readonly string[] = ["current", "partial", "missing", "interrupted"];

function isFeedState(value: unknown): value is CoverageFeedState {
  return typeof value === "string" && FEED_STATES.includes(value);
}

/**
 * Evaluate one coverage observation. Validation is ordered so malformed input
 * fails as `invalid_input`, then proof authority/scope/revision, lookup
 * consistency and boundedness, and finally each required source.
 */
export function evaluateRegisterCoverage(input: CoverageInput): CoverageResult {
  if (!isRecord(input)) return fail("invalid_input");

  const query = input.query;
  if (!isRecord(query)) return fail("invalid_input");
  if (!isNonEmptyString(query.subject) || !isNonEmptyString(query.setting)) {
    return fail("invalid_input");
  }
  if (!isFiniteNumber(query.asOfValid) || !isFiniteNumber(query.asOfRecorded)) {
    return fail("invalid_input");
  }
  if (!Array.isArray(query.allowedScopes) || !query.allowedScopes.every(isNonEmptyString)) {
    return fail("invalid_input");
  }
  if (query.allowedScopes.length === 0) return fail("scope_restricted");
  const allowedScopes = new Set<string>(query.allowedScopes);

  const proof = input.proof;
  if (!isRecord(proof)) return fail("invalid_input");
  if (proof.method !== "register" && proof.method !== "snapshot") {
    return fail("invalid_input");
  }
  if (
    !isNonEmptyString(proof.sourceId) ||
    !isNonEmptyString(proof.scopeId) ||
    !isNonEmptyString(proof.revision) ||
    !isNonEmptyString(proof.expectedRevision)
  ) {
    return fail("invalid_input");
  }
  if (proof.method === "register") {
    if (typeof proof.configured !== "boolean") return fail("invalid_input");
    if (!proof.configured) return fail("unconfigured_register");
    if (!allowedScopes.has(proof.scopeId)) return fail("scope_restricted");
    if (proof.revision !== proof.expectedRevision) return fail("stale_revision");
  } else {
    if (typeof proof.signed !== "boolean" || typeof proof.authorized !== "boolean") {
      return fail("invalid_input");
    }
    if (
      !isFiniteNumber(proof.coveredFrom) ||
      !isFiniteNumber(proof.coveredTo) ||
      proof.coveredFrom >= proof.coveredTo
    ) {
      return fail("invalid_input");
    }
    if (!proof.signed || !proof.authorized) return fail("unauthorized_snapshot");
    if (!allowedScopes.has(proof.scopeId)) return fail("scope_restricted");
    if (proof.revision !== proof.expectedRevision) return fail("stale_revision");
    if (query.asOfValid < proof.coveredFrom || query.asOfValid >= proof.coveredTo) {
      return fail("outside_covered_interval");
    }
  }

  const lookup = input.lookup;
  if (!isRecord(lookup)) return fail("invalid_input");
  if (
    !isNonEmptyString(lookup.subject) ||
    !isNonEmptyString(lookup.setting) ||
    !isFiniteNumber(lookup.asOfValid) ||
    !isFiniteNumber(lookup.asOfRecorded) ||
    !isNonEmptyString(lookup.revision) ||
    typeof lookup.matchingEvents !== "number" ||
    !Number.isInteger(lookup.matchingEvents) ||
    lookup.matchingEvents < 0 ||
    typeof lookup.overflowSentinel !== "boolean" ||
    typeof lookup.truncated !== "boolean" ||
    typeof lookup.cancelled !== "boolean" ||
    typeof lookup.exhaustive !== "boolean" ||
    typeof lookup.changedSinceSnapshot !== "boolean" ||
    !isStringArray(lookup.filteredRequiredSourceIds) ||
    !isStringArray(lookup.unresolvedGaps)
  ) {
    return fail("invalid_input");
  }
  if (
    lookup.subject !== query.subject ||
    lookup.setting !== query.setting ||
    lookup.asOfValid !== query.asOfValid ||
    lookup.asOfRecorded !== query.asOfRecorded
  ) {
    return fail("lookup_mismatch");
  }
  if (lookup.revision !== proof.revision) return fail("stale_revision");
  if (lookup.overflowSentinel || lookup.matchingEvents > MAX_REGISTER_DECISION_EVENTS) {
    return fail("overflow");
  }
  if (lookup.cancelled) return fail("cancelled");
  if (lookup.truncated) return fail("truncated");
  if (!lookup.exhaustive) return fail("not_exhaustive");
  if (lookup.changedSinceSnapshot) return fail("changed_since_snapshot");
  if (lookup.unresolvedGaps.length > 0) return fail("unresolved_gap");
  if (lookup.filteredRequiredSourceIds.length > 0) return fail("filtered_required_record");

  const requiredSources = input.requiredSources;
  if (!Array.isArray(requiredSources)) return fail("invalid_input");
  if (requiredSources.length === 0) return fail("missing_source");
  const seenSources = new Set<string>();
  for (const source of requiredSources) {
    if (
      !isRecord(source) ||
      !isNonEmptyString(source.sourceId) ||
      !isNonEmptyString(source.scopeId) ||
      typeof source.configured !== "boolean" ||
      typeof source.included !== "boolean" ||
      !isFeedState(source.feedState) ||
      !isNonEmptyString(source.revision) ||
      !isNonEmptyString(source.expectedRevision)
    ) {
      return fail("invalid_input");
    }
    if (seenSources.has(source.sourceId)) return fail("invalid_input");
    seenSources.add(source.sourceId);
  }
  for (const source of requiredSources) {
    if (!allowedScopes.has(source.scopeId)) return fail("scope_restricted");
    if (!source.configured || !source.included) return fail("excluded_source");
    if (source.feedState === "missing") return fail("missing_source");
    if (source.feedState === "partial" || source.feedState === "interrupted") {
      return fail("partial_sync");
    }
    if (source.revision !== source.expectedRevision) return fail("stale_revision");
  }

  return complete({
    method: proof.method,
    sourceId: proof.sourceId,
    revision: proof.revision,
  });
}

/** Convenience predicate wrapper around {@link evaluateRegisterCoverage}. */
export function isRegisterCoverageComplete(input: CoverageInput): boolean {
  return evaluateRegisterCoverage(input).complete;
}
