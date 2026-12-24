/**
 * Wave 54 §6.1 — shared warning selection and compiled-skill revalidation.
 *
 * `q54-feedback.ts` owns the pure one-candidate evaluator. This module layers
 * the shared, JSON-serializable per-session selection state on top of it and
 * adapts the existing `checkCompiledSkillFreshness()` check into the
 * `SkillFreshness` input used before a consequential action.
 *
 * Invariants (spec §6.1 "Before a consequential action"):
 *  - at most one sourced warning is surfaced per decision revision and action
 *    in a session;
 *  - a new decision revision, action, session or scope is visible again after
 *    an earlier warning was shown or dismissed;
 *  - an unsourced or self-asserted-only attempt does not consume the session's
 *    one-warning slot, so a later sourced warning still surfaces;
 *  - unsafe guidance stays withheld even when display is suppressed, and no
 *    warning decision ever executes an action;
 *  - freshness comes from the existing fail-closed compiled-skill check; a
 *    missing artifact is `unknown` (never `fresh`) and malformed stale ids
 *    force `stale`.
 *
 * Pure: no clock, storage, transport or caller-input mutation.
 */

import type { CortexEngine } from "./engine.ts";
import {
  evaluateWarning,
  warningDedupKey,
  type SkillFreshness,
  type WarningCandidate,
  type WarningCondition,
  type WarningDecision,
  type WarningDecisionState,
  type WarningDedupKey,
  type WarningSource,
  type WarningSuppression,
} from "./q54-feedback.ts";
import {
  checkCompiledSkillFreshness,
  type CompiledSkillArtifact,
  type CompiledSkillFreshness,
} from "./skill-compiler.ts";

// ---------------------------------------------------------------------------
// Skill revalidation (existing freshness check -> warning input)
// ---------------------------------------------------------------------------

export interface SkillRevalidationResult {
  /** The exact SkillFreshness value consumed by evaluateWarning(). */
  freshness: SkillFreshness;
  fresh: boolean;
  /** True unless live state proves the compiled guidance is still fresh. */
  revalidationRequired: boolean;
  staleEvidenceIds: readonly string[];
  staleBeliefIds: readonly string[];
  contestedBeliefIds: readonly string[];
  checkedEvidence: number;
  checkedBeliefs: number;
  reasons: readonly string[];
}

function sortedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .slice()
    .sort();
}

/**
 * Map an existing `CompiledSkillFreshness` result to warning input.
 *
 * Missing/undefined checks are `unknown`; stale ids are authoritative even if
 * a malformed check claims `fresh: true`, so a partial result fails closed.
 */
export function revalidateSkillFreshness(
  check: CompiledSkillFreshness | null | undefined,
): SkillRevalidationResult {
  if (!check || typeof check !== "object") {
    return {
      freshness: "unknown",
      fresh: false,
      revalidationRequired: true,
      staleEvidenceIds: [],
      staleBeliefIds: [],
      contestedBeliefIds: [],
      checkedEvidence: 0,
      checkedBeliefs: 0,
      reasons: ["compiled skill freshness is unknown"],
    };
  }
  const staleEvidenceIds = sortedStrings(check.staleEvidenceIds);
  const staleBeliefIds = sortedStrings(check.staleBeliefIds);
  const contestedBeliefIds = sortedStrings(check.contestedBeliefIds);
  const hasBooleanFreshness = typeof check.fresh === "boolean";
  const claimedFresh = check.fresh === true;
  const fresh =
    claimedFresh &&
    staleEvidenceIds.length === 0 &&
    staleBeliefIds.length === 0 &&
    contestedBeliefIds.length === 0;
  const reasons = Array.isArray(check.reasons)
    ? check.reasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  const freshness: SkillFreshness = !hasBooleanFreshness
    ? "unknown"
    : fresh
      ? "fresh"
      : "stale";
  return {
    freshness,
    fresh,
    revalidationRequired: !fresh,
    staleEvidenceIds,
    staleBeliefIds,
    contestedBeliefIds,
    checkedEvidence:
      typeof check.checkedEvidence === "number" ? check.checkedEvidence : 0,
    checkedBeliefs:
      typeof check.checkedBeliefs === "number" ? check.checkedBeliefs : 0,
    reasons,
  };
}

/**
 * Revalidate a compiled skill artifact against live engine state using the
 * existing `checkCompiledSkillFreshness()` check. A scope mismatch is stale.
 */
export function revalidateCompiledSkill(
  engine: CortexEngine,
  scopeId: string,
  artifact: CompiledSkillArtifact | null | undefined,
): SkillRevalidationResult {
  if (!artifact || typeof artifact !== "object") {
    return revalidateSkillFreshness(undefined);
  }
  const live = checkCompiledSkillFreshness(engine, scopeId, artifact);
  const mapped = revalidateSkillFreshness(live);
  if (
    artifact.scopeId !== scopeId ||
    artifact.provenance?.scopeId !== scopeId
  ) {
    const scopeReason = `compiled skill scope ${
      artifact.provenance?.scopeId ?? artifact.scopeId ?? "unknown"
    } does not match live scope ${scopeId}`;
    return {
      ...mapped,
      freshness: "stale",
      fresh: false,
      revalidationRequired: true,
      reasons: [...mapped.reasons, scopeReason],
    };
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// Shared per-session warning selection
// ---------------------------------------------------------------------------

/** Plain JSON state persisted per shared session (client-agnostic). */
export interface SharedWarningState {
  seen: string[];
}

export interface SharedWarningSelection {
  decision: WarningDecision;
  /** New state; the input state is never mutated. */
  state: SharedWarningState;
  condition: WarningCondition;
  suppression: WarningSuppression;
  display: boolean;
  withholdGuidance: boolean;
  actionExecuted: false;
}

export function emptySharedWarningState(): SharedWarningState {
  return { seen: [] };
}

/** Build a candidate from explicit action/revalidation fields (plain JSON). */
export interface WarningActionInput {
  scopeId: string;
  sessionId: string;
  decisionId: string;
  decisionRevision: string;
  action: string;
  decisionState: WarningDecisionState;
  skillFreshness: SkillFreshness;
  guidanceRevision: string;
  sources: readonly WarningSource[];
}

export function warningCandidateForAction(
  input: WarningActionInput,
): WarningCandidate {
  return {
    scopeId: input.scopeId,
    sessionId: input.sessionId,
    decisionId: input.decisionId,
    decisionRevision: input.decisionRevision,
    action: input.action,
    decisionState: input.decisionState,
    skillFreshness: input.skillFreshness,
    guidanceRevision: input.guidanceRevision,
    sources: input.sources.map((source) => ({ ...source })),
  };
}

function entryKey(entry: string | WarningDedupKey): string {
  return typeof entry === "string" ? entry : warningDedupKey(entry);
}

/**
 * Select the warning for one consequential action against the shared session
 * state. A displayed warning consumes its scope/session/revision/action slot;
 * suppressed (duplicate, unsourced or self-asserted-only) warnings never add a
 * new slot. Unsafe guidance is withheld in every suppression case.
 */
export function selectSharedWarning(
  state: SharedWarningState,
  candidate: WarningCandidate,
): SharedWarningSelection {
  const seen = Array.isArray(state.seen) ? [...state.seen] : [];
  const decision = evaluateWarning({ candidate, seen });
  const nextSeen =
    decision.display && !seen.includes(decision.key)
      ? [...seen, decision.key]
      : seen;
  return {
    decision,
    state: { seen: nextSeen },
    condition: decision.condition,
    suppression: decision.suppression,
    display: decision.display,
    withholdGuidance: decision.withholdGuidance,
    actionExecuted: false,
  };
}

/** Explicitly mark a shown/dismissed warning slot so it does not resurface. */
export function markWarningSeen(
  state: SharedWarningState,
  entry: string | WarningDedupKey,
): SharedWarningState {
  const seen = Array.isArray(state.seen) ? [...state.seen] : [];
  const key = entryKey(entry);
  if (!seen.includes(key)) seen.push(key);
  return { seen };
}

/** Dismissal is the same visible-slot suppression as having shown it once. */
export function dismissSharedWarning(
  state: SharedWarningState,
  entry: string | WarningDedupKey,
): SharedWarningState {
  return markWarningSeen(state, entry);
}
