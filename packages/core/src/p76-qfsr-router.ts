/**
 * Question-conditioned facet sufficiency router.
 *
 * Routes a finalized set of packed items deterministically to one of four
 * outcomes: answer, clarify, abstain or conflict. The router is pure and
 * JSON-serializable: it performs no I/O, clock, model, randomness or
 * environment reads. Every decision can be projected into a standard or
 * compact client envelope without losing route parity, reason, strict-empty
 * status, clarification, conflict preservation or missing facets.
 */

import type { SubjectBindingResult } from "./p76-subject-binding.ts";
import type {
  FactCoverageResult,
  RequestedFactSpec,
} from "./p76-requested-fact.ts";
import type { CountCompletenessReport } from "./p76-count-completeness.ts";
import type { BitemporalSelectionResult } from "./p76-bitemporal-sufficiency.ts";
import type { AuthoritySufficiencyResult } from "./p76-authority-sufficiency.ts";
import type { ClarificationDecision } from "./p76-clarification-policy.ts";

export const P76_QFSR_SCHEMA = "cortex/p76-qfsr-router@1" as const;

export type QfsrRoute = "answer" | "clarify" | "abstain" | "conflict";

export interface QfsrPackedItem {
  id: string;
  scopeId: string;
  text: string;
  tokens: number;
  standing?: string;
  conflictGroupId?: string;
  conflictSide?: string;
  verifiedQuote?: string | null;
}

export interface QfsrFacetDiagnostics {
  subjectBinding?: SubjectBindingResult;
  requestedFact?: {
    spec: RequestedFactSpec;
    coverage: FactCoverageResult;
  };
  countCompleteness?: CountCompletenessReport;
  bitemporal?: BitemporalSelectionResult | null;
  authority?: AuthoritySufficiencyResult;
  clarification?: ClarificationDecision;
  flags?: {
    subjectBound: boolean;
    factSatisfied: boolean;
    countComplete: boolean;
    bitemporalApplicable: boolean;
    authorityStatus?:
      | "explicit_authority"
      | "conflicting_authority"
      | "missing_authority";
  };
}

export interface QfsrDecision {
  schema: typeof P76_QFSR_SCHEMA;
  route: QfsrRoute;
  recallStatus: "ok" | "nothing_known";
  abstentionReason: string | null;
  strictEmpty: boolean;
  clarificationQuestion: string | null;
  clarificationOptions: Array<{ branchId: string; label: string }>;
  conflictPreserved: boolean;
  conflictUnderpacked: boolean;
  missingFacets: string[];
  proofTokenCost: number;
  /** Host-recorded pure facet diagnostics from the Wave 76 facet modules. */
  facetDiagnostics?: QfsrFacetDiagnostics;
}

export interface QfsrProjectedEnvelope {
  schema: typeof P76_QFSR_SCHEMA;
  compact: boolean;
  route: QfsrRoute;
  status: "ok" | "nothing_known";
  reason: string | null;
  strictEmpty: boolean;
  clarificationNeeded: { question: string; options: Array<{ branchId: string; label: string }> } | null;
  conflictPreserved: boolean;
  missingFacets: string[];
}

export interface QfsrRouteInput {
  query: string;
  packedItems: readonly QfsrPackedItem[];
  totalConflictSidesInPool?: number;
  maxTokens?: number;
  requiredFacets?: readonly string[];
  subjectBound?: boolean;
  factSatisfied?: boolean;
  countComplete?: boolean;
  bitemporalApplicable?: boolean;
  authorityStatus?: "explicit_authority" | "conflicting_authority" | "missing_authority";
  clarification?: { question: string; options: Array<{ branchId: string; label: string }> } | null;
}

function normalizeFacetText(value: string): string {
  return String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function copyOptions(
  options: readonly { branchId: string; label: string }[],
): Array<{ branchId: string; label: string }> {
  const source = Array.isArray(options) ? options : [];
  return source
    .filter(
      (option): option is { branchId: string; label: string } =>
        option !== null &&
        typeof option === "object" &&
        typeof option.branchId === "string" &&
        typeof option.label === "string",
    )
    .map((option) => ({ branchId: option.branchId, label: option.label }));
}

interface ConflictStructure {
  visibleSides: Set<string>;
  groupSides: Map<string, Set<string>>;
}

function collectConflictStructure(
  packedItems: readonly QfsrPackedItem[],
): ConflictStructure {
  const visibleSides = new Set<string>();
  const groupSides = new Map<string, Set<string>>();
  const ensureGroup = (group: string): Set<string> => {
    let set = groupSides.get(group);
    if (set === undefined) {
      set = new Set<string>();
      groupSides.set(group, set);
    }
    return set;
  };
  for (const item of packedItems) {
    if (item === null || typeof item !== "object") continue;
    const rawGroup =
      typeof item.conflictGroupId === "string" ? item.conflictGroupId.trim() : "";
    const rawSide =
      typeof item.conflictSide === "string" ? item.conflictSide.trim() : "";
    const group = rawGroup.length > 0 ? rawGroup : undefined;
    const side = rawSide.length > 0 ? rawSide : undefined;
    if (side !== undefined) visibleSides.add(side);
    if (group !== undefined) {
      const set = ensureGroup(group);
      if (side !== undefined) set.add(side);
    } else if (side !== undefined) {
      ensureGroup("__ungrouped__").add(side);
    }
  }
  return { visibleSides, groupSides };
}

function collectMissingFacets(
  input: QfsrRouteInput,
  packedItems: readonly QfsrPackedItem[],
  conflictUnderpacked: boolean,
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  const add = (facet: string): void => {
    const key = normalizeFacetText(facet);
    if (key.length === 0 || seen.has(key)) return;
    seen.add(key);
    missing.push(facet);
  };

  if (conflictUnderpacked) {
    add("conflict_counter_side");
  }

  const visibleText = normalizeFacetText(
    packedItems
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .join("\n"),
  );
  const requiredFacets = Array.isArray(input.requiredFacets)
    ? input.requiredFacets
    : [];
  for (const facet of requiredFacets) {
    if (typeof facet !== "string") continue;
    const normalizedFacet = normalizeFacetText(facet);
    if (normalizedFacet.length === 0) continue;
    if (!visibleText.includes(normalizedFacet)) {
      add(facet);
    }
  }

  if (input.subjectBound === false) add("subject_identity");
  if (input.factSatisfied === false) add("requested_property");
  if (input.countComplete === false) add("count_completeness");
  if (input.bitemporalApplicable === false) add("bitemporal_validity");
  if (input.authorityStatus === "missing_authority") add("authority_standing");

  return missing;
}

export function routeQuestionConditionedSufficiency(
  input: QfsrRouteInput,
): QfsrDecision {
  const safeInput: QfsrRouteInput =
    input !== null && typeof input === "object"
      ? input
      : { query: "", packedItems: [] };
  const packedItems: readonly QfsrPackedItem[] = Array.isArray(
    safeInput.packedItems,
  )
    ? safeInput.packedItems.filter(
        (item): item is QfsrPackedItem =>
          item !== null && typeof item === "object",
      )
    : [];

  let proofTokenCost = 0;
  for (const item of packedItems) {
    const tokens = Number(item.tokens);
    proofTokenCost += Math.max(0, Number.isFinite(tokens) ? tokens : 0);
  }

  const conflictStructure = collectConflictStructure(packedItems);
  const visibleConflictSides = conflictStructure.visibleSides;
  const rawSides = Number(safeInput.totalConflictSidesInPool);
  const totalConflictSidesInPool =
    Number.isFinite(rawSides) && rawSides > 0 ? Math.floor(rawSides) : 0;
  const explicitGroupUnderpacked = [
    ...conflictStructure.groupSides.entries(),
  ].some(
    ([group, sides]) => group !== "__ungrouped__" && sides.size < 2,
  );
  const ungroupedSides = conflictStructure.groupSides.get("__ungrouped__");
  const ungroupedUnderpacked =
    ungroupedSides !== undefined &&
    ungroupedSides.size < 2 &&
    (totalConflictSidesInPool >= 2 ||
      safeInput.authorityStatus === "conflicting_authority" ||
      conflictStructure.groupSides.size >= 2);
  const groupMissingSide = explicitGroupUnderpacked || ungroupedUnderpacked;
  const authorityUnderpacked =
    safeInput.authorityStatus === "conflicting_authority" &&
    packedItems.length < 2 &&
    visibleConflictSides.size < 2;
  const conflictUnderpacked =
    totalConflictSidesInPool > visibleConflictSides.size ||
    groupMissingSide ||
    authorityUnderpacked;

  const missingFacets = collectMissingFacets(
    safeInput,
    packedItems,
    conflictUnderpacked,
  );

  const base = {
    schema: P76_QFSR_SCHEMA,
    conflictUnderpacked,
    missingFacets,
    proofTokenCost,
  } as const;

  // 1. No packed evidence at all is strict emptiness.
  if (packedItems.length === 0) {
    return {
      ...base,
      route: "abstain",
      recallStatus: "nothing_known",
      abstentionReason: "empty_evidence",
      strictEmpty: true,
      clarificationQuestion: null,
      clarificationOptions: [],
      conflictPreserved: false,
    };
  }

  // 2. A conflict exists in the pool but only one side survived packing.
  if (conflictUnderpacked) {
    return {
      ...base,
      route: "abstain",
      recallStatus: "nothing_known",
      abstentionReason: "conflict_underpacked",
      strictEmpty: true,
      clarificationQuestion: null,
      clarificationOptions: [],
      conflictPreserved: false,
    };
  }

  // 3. Both sides of a conflict (or conflicting authority) are visible.
  if (
    safeInput.authorityStatus === "conflicting_authority" ||
    visibleConflictSides.size >= 2
  ) {
    return {
      ...base,
      route: "conflict",
      recallStatus: "ok",
      abstentionReason: null,
      strictEmpty: false,
      clarificationQuestion: null,
      clarificationOptions: [],
      conflictPreserved: true,
    };
  }

  // 4. A focused clarification question with at least two options.
  const clarification = safeInput.clarification ?? null;
  if (
    clarification !== null &&
    typeof clarification === "object" &&
    typeof clarification.question === "string" &&
    clarification.question.trim().length > 0 &&
    Array.isArray(clarification.options) &&
    clarification.options.length >= 2
  ) {
    return {
      ...base,
      route: "clarify",
      recallStatus: "nothing_known",
      abstentionReason: "ambiguous_query",
      strictEmpty: false,
      clarificationQuestion: clarification.question,
      clarificationOptions: copyOptions(clarification.options),
      conflictPreserved: false,
    };
  }

  // 5. Missing required facets or an over-budget proof.
  const rawMaxTokens = safeInput.maxTokens;
  const budgetActive =
    typeof rawMaxTokens === "number" &&
    Number.isFinite(rawMaxTokens) &&
    rawMaxTokens >= 0;
  const budgetExceeded = budgetActive && proofTokenCost > rawMaxTokens;
  if (missingFacets.length > 0 || budgetExceeded) {
    return {
      ...base,
      route: "abstain",
      recallStatus: "nothing_known",
      abstentionReason: missingFacets[0] ?? "budget_insufficient",
      strictEmpty: true,
      clarificationQuestion: null,
      clarificationOptions: [],
      conflictPreserved: false,
    };
  }

  // 6. Sufficient, covered, in-budget evidence.
  return {
    ...base,
    route: "answer",
    recallStatus: "ok",
    abstentionReason: null,
    strictEmpty: false,
    clarificationQuestion: null,
    clarificationOptions: [],
    conflictPreserved: false,
  };
}

export function projectQfsrEnvelope(
  decision: QfsrDecision,
  options?: { compact?: boolean },
): QfsrProjectedEnvelope {
  const compact = options?.compact === true;
  const question =
    decision.route === "clarify" &&
    typeof decision.clarificationQuestion === "string" &&
    decision.clarificationQuestion.trim().length > 0
      ? decision.clarificationQuestion
      : null;
  // Only a clarify route with a non-empty question carries clarification guidance.
  const clarificationNeeded =
    question !== null
      ? {
          question,
          options: copyOptions(decision.clarificationOptions),
        }
      : null;
  const strictEmpty =
    decision.route === "abstain"
      ? true
      : clarificationNeeded === null
        ? decision.strictEmpty === true
        : false;

  return {
    schema: P76_QFSR_SCHEMA,
    compact,
    route: decision.route,
    status: decision.recallStatus,
    reason: decision.abstentionReason,
    strictEmpty,
    clarificationNeeded,
    conflictPreserved: decision.conflictPreserved,
    missingFacets: Array.isArray(decision.missingFacets)
      ? [...decision.missingFacets]
      : [],
  };
}
