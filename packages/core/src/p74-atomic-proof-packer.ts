/**
 * Atomic proof-unit packing.
 *
 * Packs only whole, indivisible proof units inside the token budget left after
 * reserving transport overhead. A unit is never truncated: either every field
 * (including a contested unit's opposing alternative) fits, or the unit is
 * omitted. Empty decisive quotes and, by default, contested units with a
 * missing or empty opposing quote are rejected as incomplete conflict pairs.
 *
 * Pure, deterministic and JSON-serializable: no I/O, clock, model, randomness
 * or environment reads.
 */

import { estimateTokensCount } from "./excerpt.ts";

export const P74_ATOMIC_PROOF_SCHEMA = "cortex/p74-atomic-proof@1" as const;

export interface AtomicProofUnit {
  id: string;
  scopeId: string;
  evidenceId: string;
  revision: string;
  sourceUri?: string;
  locatorLabel?: string;
  decisiveQuote: string;
  claimText: string;
  standing: string;
  contestedAlternative?: {
    beliefId: string;
    text: string;
    evidenceId: string;
    quote: string;
  } | null;
  priorityScore: number;
}

export interface AtomicPackOptions {
  maxTokens: number;
  transportOverheadTokens?: number;
  requireCompleteConflictPairs?: boolean;
}

export interface AtomicPackResult {
  schema: typeof P74_ATOMIC_PROOF_SCHEMA;
  packed: AtomicProofUnit[];
  omittedIds: string[];
  truncatedProofCount: number;
  budgetTokens: number;
  reservedOverheadTokens: number;
  usedTokens: number;
  complete: boolean;
  withholdConfidentAnswer: boolean;
  reason?:
    | "ok"
    | "budget_below_single_proof"
    | "partial_omission"
    | "conflict_pair_incomplete";
}

function serializeProofUnit(unit: AtomicProofUnit): string {
  const block: Record<string, unknown> = {
    id: unit.id,
    scopeId: unit.scopeId,
    evidenceId: unit.evidenceId,
    revision: unit.revision,
  };
  if (unit.sourceUri !== undefined) block.sourceUri = unit.sourceUri;
  if (unit.locatorLabel !== undefined) block.locatorLabel = unit.locatorLabel;
  block.decisiveQuote = unit.decisiveQuote;
  block.claimText = unit.claimText;
  block.standing = unit.standing;
  if (unit.contestedAlternative !== undefined && unit.contestedAlternative !== null) {
    block.contestedAlternative = {
      beliefId: unit.contestedAlternative.beliefId,
      text: unit.contestedAlternative.text,
      evidenceId: unit.contestedAlternative.evidenceId,
      quote: unit.contestedAlternative.quote,
    };
  }
  block.priorityScore = unit.priorityScore;
  return JSON.stringify(block);
}

/**
 * Deterministic token estimate over the full serialized proof block.
 */
export function estimateProofUnitTokens(unit: AtomicProofUnit): number {
  return estimateTokensCount(serializeProofUnit(unit));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyQuote(value: unknown): boolean {
  return isNonEmptyString(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCompleteAlternative(
  value: unknown,
): value is {
  beliefId: string;
  text: string;
  evidenceId: string;
  quote: string;
} {
  return (
    isRecord(value) &&
    isNonEmptyString(value.beliefId) &&
    isNonEmptyString(value.text) &&
    isNonEmptyString(value.evidenceId) &&
    isNonEmptyString(value.quote)
  );
}

function isMalformedUnit(unit: AtomicProofUnit): boolean {
  if (
    !isNonEmptyString(unit.scopeId) ||
    !isNonEmptyString(unit.evidenceId) ||
    !isNonEmptyString(unit.revision) ||
    !isNonEmptyString(unit.claimText) ||
    !isNonEmptyString(unit.standing) ||
    typeof unit.decisiveQuote !== "string" ||
    typeof unit.priorityScore !== "number" ||
    !Number.isFinite(unit.priorityScore)
  ) {
    return true;
  }
  if (unit.sourceUri !== undefined && !isNonEmptyString(unit.sourceUri)) {
    return true;
  }
  if (unit.locatorLabel !== undefined && !isNonEmptyString(unit.locatorLabel)) {
    return true;
  }
  return false;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareUnits(a: AtomicProofUnit, b: AtomicProofUnit): number {
  const aScore =
    typeof a.priorityScore === "number" && Number.isFinite(a.priorityScore)
      ? a.priorityScore
      : -Infinity;
  const bScore =
    typeof b.priorityScore === "number" && Number.isFinite(b.priorityScore)
      ? b.priorityScore
      : -Infinity;
  if (aScore !== bScore) return bScore - aScore;
  return compareIds(a.id, b.id);
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

/**
 * Reserve transport overhead and greedily pack whole proof units in
 * deterministic (priority descending, id ascending) order.
 */
export function packAtomicProofUnits(
  units: readonly AtomicProofUnit[],
  options: AtomicPackOptions,
): AtomicPackResult {
  if (!isRecord(options)) {
    throw new Error("packAtomicProofUnits: options must be an object");
  }
  if (!isFiniteInteger(options.maxTokens) || options.maxTokens < 0) {
    throw new Error("packAtomicProofUnits: maxTokens must be a non-negative integer");
  }
  const rawOverhead = options.transportOverheadTokens;
  if (
    rawOverhead !== undefined &&
    (!isFiniteInteger(rawOverhead) || rawOverhead < 0)
  ) {
    throw new Error(
      "packAtomicProofUnits: transportOverheadTokens must be a non-negative integer",
    );
  }
  if (
    options.requireCompleteConflictPairs !== undefined &&
    typeof options.requireCompleteConflictPairs !== "boolean"
  ) {
    throw new Error(
      "packAtomicProofUnits: requireCompleteConflictPairs must be a boolean",
    );
  }
  if (!Array.isArray(units)) {
    throw new Error("packAtomicProofUnits: units must be an array");
  }

  const seenIds = new Set<string>();
  for (const unit of units) {
    if (!isRecord(unit)) {
      throw new Error("packAtomicProofUnits: every unit must be an object");
    }
    if (!isNonEmptyString(unit.id)) {
      throw new Error("packAtomicProofUnits: every unit requires a non-empty string id");
    }
    if (seenIds.has(unit.id)) {
      throw new Error(`packAtomicProofUnits: duplicate unit id ${unit.id}`);
    }
    seenIds.add(unit.id);
  }

  const reservedOverheadTokens = rawOverhead ?? 0;
  const budgetTokens = options.maxTokens;
  const effectiveBudget = Math.max(0, budgetTokens - reservedOverheadTokens);
  const requireCompleteConflictPairs = options.requireCompleteConflictPairs !== false;

  const sorted = [...units].sort(compareUnits);
  const packed: AtomicProofUnit[] = [];
  const omittedIds: string[] = [];
  let usedTokens = 0;
  let truncatedProofCount = 0;
  let hasIncompleteConflict = false;
  let omittedForBudget = false;

  for (const unit of sorted) {
    if (isMalformedUnit(unit)) {
      omittedIds.push(unit.id);
      truncatedProofCount += 1;
      continue;
    }

    const alternative = unit.contestedAlternative;
    const alternativePresent = alternative !== undefined && alternative !== null;
    const incompleteConflict =
      !isNonEmptyQuote(unit.decisiveQuote) ||
      (unit.standing === "contested" &&
        (!alternativePresent || !isCompleteAlternative(alternative))) ||
      (!alternativePresent ? false : !isCompleteAlternative(alternative));

    if (incompleteConflict) {
      hasIncompleteConflict = true;
      truncatedProofCount += 1;
      if (requireCompleteConflictPairs) {
        omittedIds.push(unit.id);
        continue;
      }
      const supportOnly: AtomicProofUnit = {
        ...unit,
        contestedAlternative: null,
      };
      const cost = estimateProofUnitTokens(supportOnly);
      if (usedTokens + cost <= effectiveBudget) {
        packed.push(supportOnly);
        usedTokens += cost;
      } else {
        omittedIds.push(unit.id);
        omittedForBudget = true;
      }
      continue;
    }

    const cost = estimateProofUnitTokens(unit);
    if (usedTokens + cost <= effectiveBudget) {
      packed.push(unit);
      usedTokens += cost;
    } else {
      omittedIds.push(unit.id);
      truncatedProofCount += 1;
      omittedForBudget = true;
    }
  }

  const sortedOmittedIds = [...new Set(omittedIds)].sort(compareIds);
  let complete = true;
  let withholdConfidentAnswer = false;
  let reason: AtomicPackResult["reason"] = "ok";

  if (hasIncompleteConflict) {
    complete = false;
    withholdConfidentAnswer = true;
    reason = "conflict_pair_incomplete";
  } else if (packed.length === 0 && sorted.length > 0) {
    complete = false;
    withholdConfidentAnswer = true;
    reason = "budget_below_single_proof";
  } else if (
    omittedForBudget ||
    sortedOmittedIds.length > 0 ||
    truncatedProofCount > 0
  ) {
    complete = false;
    withholdConfidentAnswer = true;
    reason = "partial_omission";
  }

  return {
    schema: P74_ATOMIC_PROOF_SCHEMA,
    packed,
    omittedIds: sortedOmittedIds,
    truncatedProofCount,
    budgetTokens,
    reservedOverheadTokens,
    usedTokens,
    complete,
    withholdConfidentAnswer,
    reason,
  };
}
