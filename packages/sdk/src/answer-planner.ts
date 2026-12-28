/**
 * Deterministic follow-up planning for the client-owned cited answer session
 * (`cortex/answer@1`). Each follow-up must name the missing fact, and the
 * planner enforces one shared deadline, cancellation and the initial ceiling
 * of at most two targeted follow-ups.
 */

import type { AnswerStopReason } from "./answer-contract.ts";

export type { AnswerStopReason } from "./answer-contract.ts";

export interface AnswerPlanStep {
  query: string;
  missingFact: string;
}

export interface AnswerPlannerState {
  query: string;
  missing: readonly string[];
  seenSupportIds: ReadonlySet<string>;
  prevSupportDigest: string | null;
  currentSupportDigest: string;
  followUpsUsed: number;
  maxFollowUps?: number;
  deadlineMs: number;
  nowMs: number;
  aborted?: boolean;
}

export interface AnswerPlanDecision {
  step: AnswerPlanStep | null;
  stop: AnswerStopReason | null;
}

const DEFAULT_MAX_FOLLOW_UPS = 2;
const CEILING_FOLLOW_UPS = 2;

function followUpCeiling(maxFollowUps: number | undefined): number {
  if (maxFollowUps === undefined) return DEFAULT_MAX_FOLLOW_UPS;
  if (!Number.isFinite(maxFollowUps)) return DEFAULT_MAX_FOLLOW_UPS;
  return Math.max(0, Math.min(CEILING_FOLLOW_UPS, Math.floor(maxFollowUps)));
}

function targetedQuery(query: string, missingFact: string): string {
  const base = query.trim();
  if (base.length === 0) return missingFact;
  return base.toLowerCase().includes(missingFact.toLowerCase())
    ? base
    : `${base} ${missingFact}`;
}

/**
 * Decide the next targeted follow-up or stop. Precedence: cancellation,
 * deadline, full coverage, repeated support set, then follow-up budget.
 * A step is emitted only when a concrete missing fact remains.
 */
export function nextFollowUpStep(state: AnswerPlannerState): AnswerPlanDecision {
  if (state.aborted === true) return { step: null, stop: "cancelled" };
  if (
    !Number.isFinite(state.nowMs) ||
    !Number.isFinite(state.deadlineMs) ||
    state.nowMs >= state.deadlineMs
  ) {
    return { step: null, stop: "deadline" };
  }

  const missingFact = Array.isArray(state.missing)
    ? state.missing.find((fact) => typeof fact === "string" && fact.trim().length > 0)?.trim()
    : undefined;
  if (missingFact === undefined) return { step: null, stop: "covered" };

  if (state.prevSupportDigest === state.currentSupportDigest) {
    return { step: null, stop: "repeated_support" };
  }

  if (state.followUpsUsed >= followUpCeiling(state.maxFollowUps)) {
    return { step: null, stop: "no_gain" };
  }

  return {
    step: {
      query: targetedQuery(state.query, missingFact),
      missingFact,
    },
    stop: null,
  };
}
