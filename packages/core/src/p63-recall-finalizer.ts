/**
 * Single-authority recall response finalizer.
 *
 * All post-rank response shaping runs through this pure module:
 *
 *   1. governed belief preservation (including contested beliefs from an
 *      escalated pass during a fast-fallback window);
 *   2. atomic, all-in serialized token budgeting (metadata envelope + fence);
 *   3. conflict detection and packed-sufficiency evaluation on the final set;
 *   4. default packed-sufficiency reachability on untouched default requests;
 *   5. `fencedContext` rendering and `stats`/`explanation` synchronization.
 *
 * Every field of the returned response is derived from one final item list, so
 * `items`, `fencedContext`, `explanation.sufficiency`, and `stats` can never
 * disagree. Items are added or omitted whole — content is never sliced — and
 * no clock, environment variable, model, or random source is consulted.
 */

import { encodeUtf8 } from "./utf8-spans.ts";
import { buildQueryTokenUnits, coverageForQueryUnits } from "./abstention-gate.ts";
import {
  DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING,
  evaluateDefaultPackedSufficiency,
  isUntouchedDefaultThreshold,
  type DefaultPackedSufficiencyVerdict,
  type DefaultRetrievalProfile,
} from "./p59-default-sufficiency.ts";
import {
  detectAmbiguousQueryClarification,
  type AmbiguousQueryClarification,
} from "./p68-grounded-packet.ts";
import {
  bindSubjectMentionsToScope,
  type SubjectBindingResult,
  type SubjectEvidenceCandidate,
} from "./p76-subject-binding.ts";
import {
  extractRequestedFactSpec,
  verifyRequestedFactCoverage,
  type FactCoverageResult,
  type RequestedFactSpec,
  type VisibleFactSpan,
} from "./p76-requested-fact.ts";
import {
  evaluateCountSetCompleteness,
  type CountCompletenessReport,
  type CountMemberSpan,
} from "./p76-count-completeness.ts";
import {
  selectApplicableBitemporalSpans,
  type BitemporalSelectionResult,
  type BitemporalSpan,
} from "./p76-bitemporal-sufficiency.ts";
import {
  evaluateAuthoritySufficiency,
  type AuthorityEvidenceItem,
  type AuthorityStanding,
  type AuthoritySufficiencyResult,
} from "./p76-authority-sufficiency.ts";
import {
  planFocusedClarification,
  type ClarificationDecision,
} from "./p76-clarification-policy.ts";
import {
  projectQfsrEnvelope,
  routeQuestionConditionedSufficiency,
  type QfsrDecision,
  type QfsrFacetDiagnostics,
  type QfsrPackedItem,
} from "./p76-qfsr-router.ts";
import {
  conflictVisibleForQuery,
  evaluatePackedSufficiency,
  type PackedSufficiencyDiagnostic,
  type PackedSufficiencyVerdict,
  type SufficiencyReason,
} from "./sufficiency.ts";
import type {
  RecallExplanation,
  RecallItem,
  RecallResponse,
  RecallStats,
  WatchDelta,
} from "./types.ts";

import {
  RECALL_DATA_FENCE_CLOSE as CANONICAL_FENCE_CLOSE,
  RECALL_DATA_FENCE_OPEN as CANONICAL_FENCE_OPEN,
  escapeRecallFenceDelimiters,
  renderRecallFenceLines,
  sanitizeRecallFenceAttribute,
} from "./data-fence.ts";
import {
  alternativeTokensForItem,
  checkCombinedBudget,
  combinedBudgetFits,
  conflictGroupPackingKey,
  createPrefixFenceLedger,
  partitionConflictGroups,
  selectLazyExplanationMode,
  type PinnedTokenCodec,
  type PrefixFenceLedgerState,
} from "./internal/finalizer-budget-seam.ts";

/** Recall data fence matching the existing `<cortex_data_only>` contract. */
export const RECALL_DATA_FENCE_OPEN = CANONICAL_FENCE_OPEN;
export const RECALL_DATA_FENCE_CLOSE = CANONICAL_FENCE_CLOSE;

/** Default recall window when a request omits `k`. */
export const DEFAULT_RECALL_K = 8;
/** Default serialized token window when a request omits `maxTokens`. */
export const DEFAULT_RECALL_MAX_TOKENS = 2000;
/** Sufficiency evaluates at most this many packed head items. */
const SUFFICIENCY_MAX_ITEMS = 16;
/** Reciprocal-rank-fusion constant used for partial-bridge score scaling. */
const PARTIAL_BRIDGE_RRF_K = 60;

const SUFFICIENCY_REASONS: ReadonlySet<SufficiencyReason> = new Set([
  "empty_query",
  "empty_evidence",
  "missing_entity_anchor",
  "near_homonym_mismatch",
  "insufficient_premise_support",
  "ambiguous_query",
  "conflict_underpacked",
  "requested_property",
  "not_yet_effective",
  "invalid_temporal_window",
  "budget_insufficient",
] as const);

function isSufficiencyReason(value: string): value is SufficiencyReason {
  return (SUFFICIENCY_REASONS as ReadonlySet<string>).has(value);
}

export { DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING };

// ---------------------------------------------------------------------------
// 1. Fence rendering and all-in serialized token accounting
// ---------------------------------------------------------------------------

/**
 * Render one recall item as the exact line delivered inside `fencedContext`.
 * The metadata envelope (`id`, `trust` / `standing`) is included so budget
 * accounting covers it rather than only `content`.
 */
export function renderRecallContextLine(
  item: Pick<RecallItem, "id" | "type" | "content"> &
    Partial<Pick<RecallItem, "integrity" | "standing">>,
): string {
  const id = sanitizeRecallFenceAttribute(item.id);
  return item.type === "evidence"
    ? `[evidence ${id} trust=${sanitizeRecallFenceAttribute(item.integrity ?? "untrusted_external")}] ${escapeRecallFenceDelimiters(item.content)}`
    : `[belief ${id} standing=${sanitizeRecallFenceAttribute(item.standing ?? "proposed")}] ${escapeRecallFenceDelimiters(item.content)}`;
}

/**
 * Render the exact fenced context for an item list. The empty list yields the
 * canonical empty fence (`<open>\n<close>`), never a stale or divergent body.
 */
export function renderFencedRecallContext(items: readonly RecallItem[]): string {
  const lines = Array.isArray(items) ? items.map(renderRecallContextLine) : [];
  if (lines.length === 0) {
    return `${RECALL_DATA_FENCE_OPEN}\n${RECALL_DATA_FENCE_CLOSE}`;
  }
  return renderRecallFenceLines(lines);
}

/**
 * Strict all-in serialized token count.
 *
 * For a single item this counts the complete rendered metadata envelope plus
 * its line terminator (never content alone). For an item list it counts the
 * exact fenced context that will be delivered, including JSON-visible fence
 * overhead. Empty input costs 0 tokens.
 */
export function countAllInItemTokens(
  itemOrItems: RecallItem | readonly RecallItem[],
): number {
  if (Array.isArray(itemOrItems)) {
    if (itemOrItems.length === 0) return 0;
    return measurePinnedTokens(renderFencedRecallContext(itemOrItems));
  }
  const item = itemOrItems as RecallItem;
  if (item === null || typeof item !== "object") return 0;
  return measurePinnedTokens(`${renderRecallContextLine(item)}\n`);
}

/** Exact delivered-context token count used by budget checks and `usedTokens`. */
export function countAllInFencedContextTokens(fencedContext: string): number {
  if (typeof fencedContext !== "string" || fencedContext.length === 0) return 0;
  return measurePinnedTokens(fencedContext);
}
export const PINNED_AGENT_TOKENIZER_ID =
  "cortex/pinned-tokenizer@1:utf8-bytes-ceil-div4" as const;

/** Pinned deterministic tokenizer: UTF-8 bytes / 4 rounded up (empty = 0). */
export function measurePinnedTokens(serialized: string): number {
  if (typeof serialized !== "string" || serialized.length === 0) return 0;
  const bytes = encodeUtf8(serialized).length;
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

function measureAlternativeLinesForTokens(
  items: readonly RecallItem[],
  fence: string,
): number {
  let total = 0;
  for (const item of items) {
    for (const alternative of item.contestedAlternatives ?? []) {
      if (fence.includes(alternative.content)) continue;
      const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
      total += measurePinnedTokens(line);
    }
  }
  return total;
}

function measureJsonVisibleTokens(value: unknown): number {
  if (value === undefined) return 0;
  const serialized = JSON.stringify(value);
  return typeof serialized === "string"
    ? measurePinnedTokens(serialized)
    : 0;
}

/** Exact combined agent-visible tokens for one candidate response envelope. */
export function measureCombinedAgentVisibleTokens(parts: {
  fence: string;
  items: readonly RecallItem[];
  livingBlocks?: unknown;
  watchDeltas?: readonly WatchDelta[];
  explanation?: unknown;
  explanations?: readonly unknown[];
  includeAlternatives?: boolean;
}): number {
  const fence = typeof parts.fence === "string" ? parts.fence : "";
  let total = measurePinnedTokens(fence);
  if (parts.includeAlternatives !== false) {
    total += measureAlternativeLinesForTokens(parts.items, fence);
  }
  if (parts.livingBlocks !== undefined) {
    total += measureJsonVisibleTokens(parts.livingBlocks);
  }
  if (Array.isArray(parts.watchDeltas) && parts.watchDeltas.length > 0) {
    total += measureJsonVisibleTokens(parts.watchDeltas);
  }
  if (parts.explanation !== undefined) {
    total += measureJsonVisibleTokens(parts.explanation);
  }
  if (Array.isArray(parts.explanations)) {
    for (const explanation of parts.explanations) {
      if (explanation !== undefined) total += measureJsonVisibleTokens(explanation);
    }
  }
  return total;
}


function normalizeRecallK(k: number | undefined): number {
  if (typeof k !== "number" || !Number.isFinite(k)) return DEFAULT_RECALL_K;
  return Math.max(1, Math.min(100, Math.floor(k)));
}

function normalizeMaxTokens(maxTokens: number | undefined): number {
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens)) {
    return DEFAULT_RECALL_MAX_TOKENS;
  }
  return Math.max(0, Math.floor(maxTokens));
}

function itemIsContestedBelief(item: RecallItem): boolean {
  return (
    item.type === "belief" &&
    (item.standing === "contested" ||
      (Array.isArray(item.contestedAlternatives) &&
        item.contestedAlternatives.length > 0))
  );
}

// ---------------------------------------------------------------------------
// 2. Default packed-sufficiency reachability
// ---------------------------------------------------------------------------

export interface DefaultPackedSufficiencyGateInput {
  /**
   * Request `minRelevance`. `undefined` means the caller left the default
   * untouched; the default packed-sufficiency path must still activate.
   */
  minRelevance?: number;
  /**
   * Explicit threshold override (a numeric threshold and/or `true` to mark an
   * explicit caller override). A threshold above the product default ceiling
   * or a bare `true` flag keeps the calibrated threshold path authoritative
   * and disables the default path.
   */
  explicitThreshold?: number | boolean | null;
  /** Optional ablation switch; `false` disables the default path. */
  enabled?: boolean;
}

/**
 * Decide whether untouched-default packed sufficiency may run.
 *
 * Unlike the historical predicate that also required `minRelevance !== undefined`,
 * an untouched default request (`minRelevance === undefined`) activates here.
 * An explicit caller threshold above the default floor (or an explicit
 * `true` override marker) is respected and disables the default path.
 */
export function shouldApplyDefaultPackedSufficiency(
  input: DefaultPackedSufficiencyGateInput = {},
): boolean {
  if (input?.enabled === false) return false;
  const explicit = input?.explicitThreshold;
  const minRelevance = input?.minRelevance;
  if (explicit === true) {
    // An explicit override marker without a threshold value has no untouched
    // default floor to stand on; with a value, the value itself decides.
    return minRelevance !== undefined && isUntouchedDefaultThreshold(minRelevance);
  }
  if (typeof explicit === "number") {
    if (
      !Number.isFinite(explicit) ||
      explicit > DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING + 1e-9
    ) {
      return false;
    }
  } else if (explicit !== undefined && explicit !== null && explicit !== false) {
    return false;
  }
  return isUntouchedDefaultThreshold(minRelevance);
}

// ---------------------------------------------------------------------------
// 3. Post-rank governed/contested belief preservation
// ---------------------------------------------------------------------------

export interface MergeGovernedBeliefsInput {
  /** Ranked/packed items from the selected fast window. */
  items?: readonly RecallItem[];
  /** Convenience source for `items` when the caller has a response in hand. */
  response?: Pick<RecallResponse, "items">;
  /** Escalated-pass items; only `type === "belief"` rows are candidates. */
  escalatedItems?: readonly RecallItem[];
  /** Convenience source for `escalatedItems`. */
  escalatedResponse?: Pick<RecallResponse, "items">;
  /** Additional governed belief candidates appended after escalated rows. */
  governedBeliefs?: readonly RecallItem[];
  /** Request knobs used when direct fields are omitted. */
  request?: FinalizeRecallRequestOptions;
  k?: number;
  maxTokens?: number;
  /** When true, no belief row may enter the window. */
  evidenceOnly?: boolean;
  /** `false` disables merging (e.g. selected window is not a fast fallback). */
  useFastFallback?: boolean;
  /** Explicit merge switch; `false` disables merging. */
  enabled?: boolean;
}

export interface MergeGovernedBeliefsResult {
  items: RecallItem[];
  /** Beliefs actually appended, contested first, in insertion order. */
  added: RecallItem[];
  addedIds: string[];
  /** Candidate belief ids not appended (duplicate, over-k, or over-budget). */
  omittedBeliefIds: string[];
  /** Exact all-in serialized tokens of the final fenced window. */
  usedTokens: number;
  fencedContext: string;
  changed: boolean;
}

/**
 * Preserve governed beliefs from an escalated pass inside a fast-fallback
 * window without displacing a single ranked evidence passage.
 *
 * Contested beliefs (`standing === "contested"` or non-empty
 * `contestedAlternatives`) are offered before non-contested beliefs. Each
 * belief is admitted atomically only when the complete fenced context —
 * metadata envelope included — still fits `maxTokens` and `k`.
 */
export function mergeGovernedBeliefsIntoFastFallback(
  input: MergeGovernedBeliefsInput,
): MergeGovernedBeliefsResult {
  const sourceItems = [...(input.items ?? input.response?.items ?? [])];
  const k = normalizeRecallK(input.k ?? input.request?.k);
  const maxTokens = normalizeMaxTokens(
    input.maxTokens ?? input.request?.maxTokens,
  );
  const evidenceOnly =
    input.evidenceOnly === true || input.request?.evidenceOnly === true;

  let working = sourceItems.slice(0, k);
  if (evidenceOnly) {
    working = working.filter((item) => item.type === "evidence");
  }
  const budgetedBase = enforceAtomicRecallBudget(working, k, maxTokens);
  const baseTruncated = budgetedBase.length !== working.length;
  const items: RecallItem[] = [...budgetedBase];
  const seenIds = new Set(items.map((item) => item.id));
  const disabled =
    evidenceOnly ||
    input.enabled === false ||
    input.useFastFallback === false ||
    baseTruncated;

  const candidatesRaw = [
    ...(input.escalatedItems ?? input.escalatedResponse?.items ?? []),
    ...(input.governedBeliefs ?? []),
  ];
  const beliefCandidates = candidatesRaw.filter((item) => item.type === "belief");
  const orderedBeliefs = [
    ...beliefCandidates.filter(itemIsContestedBelief),
    ...beliefCandidates.filter((item) => !itemIsContestedBelief(item)),
  ];

  const added: RecallItem[] = [];
  const omittedBeliefIds: string[] = [];
  const considered = new Set<string>();
  for (const belief of orderedBeliefs) {
    if (considered.has(belief.id)) continue;
    considered.add(belief.id);
    if (seenIds.has(belief.id)) continue;
    if (disabled) {
      omittedBeliefIds.push(belief.id);
      continue;
    }
    if (items.length >= k) {
      omittedBeliefIds.push(belief.id);
      continue;
    }
    const candidateItems = [...items, belief];
    if (countAllInItemTokens(candidateItems) > maxTokens) {
      omittedBeliefIds.push(belief.id);
      continue;
    }
    items.push(belief);
    seenIds.add(belief.id);
    added.push(belief);
  }

  const fencedContext = renderFencedRecallContext(items);
  const usedTokens =
    items.length === 0 ? 0 : countAllInItemTokens(items);
  const changed =
    added.length > 0 ||
    items.length !== sourceItems.length ||
    items.some((item, index) => item.id !== sourceItems[index]?.id);

  return {
    items,
    added,
    addedIds: added.map((belief) => belief.id),
    omittedBeliefIds,
    usedTokens,
    fencedContext,
    changed,
  };
}

// ---------------------------------------------------------------------------
// 4. Atomic budget enforcement and sufficiency helpers
// ---------------------------------------------------------------------------

/**
 * Enforce `k` and the all-in serialized `maxTokens` budget atomically:
 * items keep their ranked prefix, each is kept whole or dropped whole, and
 * `content` is never sliced mid-quote.
 */
function enforceAtomicRecallBudget(
  items: readonly RecallItem[],
  k: number,
  maxTokens: number,
): RecallItem[] {
  const capped = items.slice(0, k);
  const kept: RecallItem[] = [];
  for (const item of capped) {
    const candidate = [...kept, item];
    if (countAllInItemTokens(candidate) > maxTokens) break;
    kept.push(item);
  }
  return kept;
}

interface CombinedFitResult {
  items: RecallItem[];
  omitted: Array<{ id: string; conflict: boolean }>;
  conflictOmitted: boolean;
}

const p63TokenCodec: PinnedTokenCodec = {
  utf8Bytes(text: string): number {
    return encodeUtf8(text).length;
  },
  tokensFromBytes(bytes: number): number {
    return bytes === 0 ? 0 : Math.ceil(bytes / 4);
  },
  tokensOf(text: string): number {
    return measurePinnedTokens(text);
  },
};

function fitCombinedRecallItems(input: {
  items: readonly RecallItem[];
  k: number;
  maxTokens: number;
  livingBlocks?: unknown;
  watchDeltas?: readonly WatchDelta[];
  explanation?: unknown;
  explanations?: readonly unknown[];
  includeAlternatives: boolean;
  conflictGroupsAtomic: boolean;
}): CombinedFitResult {
  const cappedItems = input.items.slice(0, input.k);
  const groups = input.conflictGroupsAtomic
    ? partitionConflictGroups(cappedItems, conflictGroupPackingKey)
    : partitionConflictGroups(cappedItems, () => undefined);
  const kept: RecallItem[] = [];
  const omitted: Array<{ id: string; conflict: boolean }> = [];
  let conflictOmitted = false;

  const layout = {
    emptyFenceTokens: measurePinnedTokens(renderFencedRecallContext([])),
    nonEmptyWrapperBytes:
      encodeUtf8(RECALL_DATA_FENCE_OPEN).length +
      encodeUtf8(RECALL_DATA_FENCE_CLOSE).length +
      2,
    separatorBytes: 1,
    escapedEntriesForItem: (item: RecallItem): readonly string[] => [
      escapeRecallFenceDelimiters(renderRecallContextLine(item)),
    ],
  };
  const ledger = createPrefixFenceLedger(layout, p63TokenCodec);
  let ledgerState: PrefixFenceLedgerState = ledger.empty();
  let alternativeUpper = 0;
  const constantSurcharge = measureCombinedAgentVisibleTokens({
    fence: "",
    items: [],
    livingBlocks: input.livingBlocks,
    watchDeltas: input.watchDeltas,
    explanation: input.explanation,
    explanations: input.explanations,
    includeAlternatives: false,
  });

  for (const group of groups) {
    if (kept.length >= input.k) break;
    if (kept.length + group.items.length > input.k) {
      for (const item of group.items) {
        omitted.push({ id: item.id, conflict: group.key !== undefined });
      }
      if (group.key !== undefined) conflictOmitted = true;
      break;
    }
    const nextLedger = ledger.append(ledgerState, group.items);
    let groupAlternativeUpper = 0;
    for (const item of group.items) {
      groupAlternativeUpper += alternativeTokensForItem(item, p63TokenCodec);
    }
    const nextAlternativeUpper = alternativeUpper + groupAlternativeUpper;
    const upperBound =
      ledger.tokens(nextLedger) +
      nextAlternativeUpper +
      constantSurcharge;
    if (combinedBudgetFits(upperBound, input.maxTokens)) {
      kept.push(...group.items);
      ledgerState = nextLedger;
      alternativeUpper = nextAlternativeUpper;
      continue;
    }
    const candidate = [...kept, ...group.items];
    const fence = renderFencedRecallContext(candidate);
    const checked = checkCombinedBudget(
      {
        fence,
        items: candidate,
        livingBlocks: input.livingBlocks,
        watchDeltas: input.watchDeltas,
        explanation: input.explanation,
        explanations: input.explanations,
        includeAlternatives: input.includeAlternatives,
      },
      input.maxTokens,
      (candidateInput) =>
        measureCombinedAgentVisibleTokens({
          fence: candidateInput.fence,
          items: candidateInput.items,
          livingBlocks: candidateInput.livingBlocks,
          watchDeltas: candidateInput.watchDeltas as readonly WatchDelta[] | undefined,
          explanation: candidateInput.explanation,
          explanations: candidateInput.explanations,
          includeAlternatives: candidateInput.includeAlternatives,
        }),
    );
    if (!checked.fits) {
      for (const item of group.items) {
        omitted.push({ id: item.id, conflict: group.key !== undefined });
      }
      if (group.key !== undefined) conflictOmitted = true;
      break;
    }
    kept.push(...group.items);
    ledgerState = nextLedger;
    alternativeUpper = nextAlternativeUpper;
  }
  return { items: kept, omitted, conflictOmitted };
}

function applyDeclarativeClaimRelaxation(
  query: string,
  verdict: PackedSufficiencyVerdict,
  lexicalOnly: boolean,
): PackedSufficiencyVerdict {
  if (verdict.sufficient || !lexicalOnly) return verdict;
  if (
    verdict.reason !== "missing_entity_anchor" &&
    verdict.reason !== "near_homonym_mismatch"
  ) {
    return verdict;
  }
  const trimmedQuery = query.trim();
  const tokenCount = trimmedQuery.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  const keywordBagQuery =
    trimmedQuery === trimmedQuery.toLowerCase() && !/[?？!.,;:]/u.test(trimmedQuery);
  const declarativeClaim =
    trimmedQuery.length > 0 &&
    !keywordBagQuery &&
    !/[?？]/u.test(trimmedQuery) &&
    tokenCount >= 4 &&
    !/^(?:who|what|which|where|when|how|why|compare|summarize|summarise|list|find|explain|describe|wer|was|welche|welcher|welches|wo|wann|wie|warum|ist|sind|gibt)\b/iu.test(
      trimmedQuery,
    );
  const propertyTerms = verdict.diagnostics?.propertyTerms ?? 0;
  const propertyTermsMatched = verdict.diagnostics?.propertyTermsMatched ?? 0;
  if (
    declarativeClaim &&
    propertyTerms > 0 &&
    propertyTermsMatched / propertyTerms >= 0.5
  ) {
    const relaxedDiagnostics: PackedSufficiencyDiagnostic = {
      ...verdict.diagnostics,
      outcome: "sufficient",
    };
    delete (relaxedDiagnostics as { reason?: string }).reason;
    return {
      sufficient: true,
      diagnostics: relaxedDiagnostics,
    };
  }
  return verdict;
}

function scalePartialBridgeScores(
  query: string,
  items: readonly RecallItem[],
): RecallItem[] {
  if (items.length === 0) return [...items];
  const packedUnits = buildQueryTokenUnits(
    query,
    items.map((item) => item.content),
  );
  const bestPackedCov = items.reduce(
    (best, item) =>
      Math.max(
        best,
        coverageForQueryUnits(packedUnits, [item.content]).coverage,
      ),
    0,
  );
  const topScore = items.reduce((max, item) => Math.max(max, item.score), 0);
  const targetTopScore = Math.min(
    topScore,
    (1 + Math.min(0.7, bestPackedCov)) / (PARTIAL_BRIDGE_RRF_K + 1),
  );
  const scale = topScore > 0 ? targetTopScore / topScore : 1;
  return items.map((item) => ({
    ...item,
    score: item.score * scale,
  }));
}

function normalizePackedDiagnostic(
  diagnostics: PackedSufficiencyDiagnostic,
  returnedCount: number,
  demotedReasonCode: string | undefined,
): PackedSufficiencyDiagnostic {
  const normalized: PackedSufficiencyDiagnostic = {
    ...diagnostics,
    itemCount: returnedCount,
  };
  if (demotedReasonCode !== undefined && normalized.outcome !== "skipped") {
    if (demotedReasonCode === "conflict_underpacked") {
      normalized.outcome = "abstained";
    } else if (
      normalized.outcome !== "insufficient" &&
      normalized.outcome !== "abstained"
    ) {
      normalized.outcome = "insufficient";
    } else if (normalized.outcome === "abstained") {
      normalized.outcome = "insufficient";
    }
    if (isSufficiencyReason(demotedReasonCode)) {
      normalized.reason = demotedReasonCode;
    } else {
      delete normalized.reason;
    }
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// 4b. Question-conditioned facet sufficiency host evaluation
// ---------------------------------------------------------------------------

interface ItemConflictDescriptor {
  groupId?: string;
  sideId?: string;
  alternativeSideIds: string[];
  contested: boolean;
}

function readItemStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function conflictDescriptorOfItem(item: RecallItem): ItemConflictDescriptor {
  const record = item as unknown as Record<string, unknown>;
  const explicitGroup = readItemStringField(record, [
    "conflictGroupId",
    "conflictGroup",
    "conflict_group_id",
  ]);
  const explicitSide = readItemStringField(record, [
    "conflictSide",
    "conflict_side",
  ]);
  const rawAlternatives = Array.isArray(item.contestedAlternatives)
    ? item.contestedAlternatives
    : [];
  const alternativeSideIds: string[] = [];
  rawAlternatives.forEach((alternative, index) => {
    const altRecord =
      alternative !== null && typeof alternative === "object"
        ? (alternative as unknown as Record<string, unknown>)
        : {};
    const id = readItemStringField(altRecord, ["beliefId", "id"]);
    const side = id ?? `${item.id}:alt:${index + 1}`;
    if (!alternativeSideIds.includes(side)) alternativeSideIds.push(side);
  });
  const supersededOrRetracted =
    item.standing === "superseded" || item.standing === "retracted";
  const contested =
    explicitGroup !== undefined ||
    explicitSide !== undefined ||
    (alternativeSideIds.length > 0 && !supersededOrRetracted) ||
    item.standing === "contested" ||
    (!supersededOrRetracted && itemIsContestedBelief(item));
  if (!contested) {
    return { alternativeSideIds: [], contested: false };
  }
  const groupId =
    explicitGroup ??
    (typeof item.claimKey === "string" && item.claimKey.trim().length > 0
      ? item.claimKey
      : `conflict:${item.id}`);
  const sideId = explicitSide ?? item.id;
  return {
    groupId,
    sideId,
    alternativeSideIds: alternativeSideIds.filter((side) => side !== sideId),
    contested: true,
  };
}

interface ConflictLayout {
  visibleSideCount: number;
  poolSideCount: number;
  contestedVisible: boolean;
}

function activeConflictGroups(
  visibleItems: readonly RecallItem[],
  poolItems: readonly RecallItem[],
): Set<string> {
  const groups = new Set<string>();
  for (const item of [...visibleItems, ...poolItems]) {
    const info = conflictDescriptorOfItem(item);
    if (info.contested && info.groupId !== undefined) {
      groups.add(info.groupId);
    }
  }
  return groups;
}

function resolveConflictDescriptor(
  item: RecallItem,
  activeGroups: ReadonlySet<string>,
): ItemConflictDescriptor {
  const info = conflictDescriptorOfItem(item);
  if (info.contested && info.groupId !== undefined) return info;
  const claimKey =
    typeof item.claimKey === "string" && item.claimKey.trim().length > 0
      ? item.claimKey.trim()
      : undefined;
  if (claimKey !== undefined && activeGroups.has(claimKey)) {
    return {
      groupId: claimKey,
      sideId: item.id,
      alternativeSideIds: [],
      contested: true,
    };
  }
  return info;
}

function computeConflictLayout(
  visibleItems: readonly RecallItem[],
  poolItems: readonly RecallItem[],
): ConflictLayout {
  const activeGroups = activeConflictGroups(visibleItems, poolItems);
  const visibleSides = new Set<string>();
  const poolGroupSides = new Map<string, Set<string>>();
  const addPoolSide = (group: string, side: string): void => {
    let set = poolGroupSides.get(group);
    if (set === undefined) {
      set = new Set<string>();
      poolGroupSides.set(group, set);
    }
    set.add(side);
  };
  let contestedVisible = false;
  for (const item of visibleItems) {
    const info = resolveConflictDescriptor(item, activeGroups);
    if (!info.contested || info.groupId === undefined || info.sideId === undefined) {
      continue;
    }
    contestedVisible = true;
    visibleSides.add(info.sideId);
    addPoolSide(info.groupId, info.sideId);
    for (const side of info.alternativeSideIds) addPoolSide(info.groupId, side);
  }
  for (const item of poolItems) {
    const info = resolveConflictDescriptor(item, activeGroups);
    if (!info.contested || info.groupId === undefined || info.sideId === undefined) {
      continue;
    }
    addPoolSide(info.groupId, info.sideId);
    for (const side of info.alternativeSideIds) addPoolSide(info.groupId, side);
  }
  let maxPoolGroupSides = 0;
  for (const sides of poolGroupSides.values()) {
    maxPoolGroupSides = Math.max(maxPoolGroupSides, sides.size);
  }
  return {
    visibleSideCount: visibleSides.size,
    poolSideCount: Math.max(maxPoolGroupSides, visibleSides.size),
    contestedVisible,
  };
}

function itemHasExplicitConflictMetadata(item: RecallItem): boolean {
  const record = item as unknown as Record<string, unknown>;
  return (
    readItemStringField(record, [
      "conflictGroupId",
      "conflictGroup",
      "conflict_group_id",
    ]) !== undefined ||
    readItemStringField(record, ["conflictSide", "conflict_side"]) !== undefined ||
    (Array.isArray(item.contestedAlternatives) &&
      item.contestedAlternatives.length > 0)
  );
}

function buildQfsrPackedItems(
  visibleItems: readonly RecallItem[],
  includeConflictMetadata: boolean,
  conflictGroups: ReadonlySet<string>,
): QfsrPackedItem[] {
  return visibleItems.map((item) => {
    const info = includeConflictMetadata
      ? resolveConflictDescriptor(item, conflictGroups)
      : { alternativeSideIds: [], contested: false };
    const line = `${renderRecallContextLine(item)}\n`;
    const tokens = Math.max(0, measurePinnedTokens(line));
    const firstQuote = Array.isArray(item.citations)
      ? item.citations.find(
          (citation) =>
            typeof citation.quote === "string" && citation.quote.length > 0,
        )?.quote
      : undefined;
    return {
      id: item.id,
      scopeId: item.scopeId,
      text: item.content,
      tokens,
      ...(item.standing !== undefined ? { standing: item.standing } : {}),
      ...(info.groupId !== undefined ? { conflictGroupId: info.groupId } : {}),
      ...(info.sideId !== undefined ? { conflictSide: info.sideId } : {}),
      ...(firstQuote !== undefined ? { verifiedQuote: firstQuote } : {}),
    };
  });
}

function normalizeHiddenSubjectList(
  hiddenSubjects: readonly string[] | undefined,
): string[] {
  const hidden: string[] = [];
  for (const subject of hiddenSubjects ?? []) {
    if (typeof subject !== "string") continue;
    const normalized = subject.trim().toLowerCase();
    if (normalized.length > 0 && !hidden.includes(normalized)) {
      hidden.push(normalized);
    }
  }
  return hidden;
}

function mentionsHiddenSubject(
  value: string,
  hidden: readonly string[],
): boolean {
  if (hidden.length === 0) return false;
  const normalized = value.toLowerCase();
  return hidden.some((subject) => normalized.includes(subject));
}

interface BuiltClarification {
  question: string;
  options: Array<{ branchId: string; label: string }>;
  p68Clarification: AmbiguousQueryClarification;
  plan: ClarificationDecision;
}

function tokenizeClarificationWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => token.length >= 2,
  );
}

function isTokenSubset(smaller: readonly string[], larger: readonly string[]): boolean {
  if (smaller.length === 0 || smaller.length > larger.length) return false;
  const set = new Set(larger);
  return smaller.every((token) => set.has(token));
}

function filterGenuineCompetingEntities(
  query: string,
  interpretations: readonly AmbiguousQueryClarification["candidateInterpretations"][number][],
): AmbiguousQueryClarification["candidateInterpretations"][number][] {
  const queryWords = tokenizeClarificationWords(query);
  // Auto-clarification on live recall only applies to genuinely short,
  // underspecified queries (<= 4 words), never multi-hop / full-clause queries.
  if (queryWords.length === 0 || queryWords.length > 4) return [];
  const queryAnchors = new Set(queryWords.filter((w) => w.length >= 3));
  if (queryAnchors.size === 0) return [];

  const compactEntities = interpretations
    .filter(
      (interpretation) =>
        interpretation.kind === "entity" ||
        interpretation.id.startsWith("entity:"),
    )
    .map((interpretation) => ({
      interpretation,
      tokens: tokenizeClarificationWords(interpretation.label),
    }))
    // Genuine entity disambiguations are compact 2-3 token names sharing an
    // ambiguous query token (e.g. "atlas cloud" vs "atlas freight"), never
    // 4+ word raw sentence fragments.
    .filter(({ tokens }) => tokens.length >= 2 && tokens.length <= 3);

  for (const anchor of queryAnchors) {
    const group = compactEntities.filter(({ tokens }) => tokens.includes(anchor));
    if (group.length < 2) continue;
    const distinct: typeof group = [];
    for (const candidate of group) {
      const overlapsExisting = distinct.some(
        (existing) =>
          isTokenSubset(existing.tokens, candidate.tokens) ||
          isTokenSubset(candidate.tokens, existing.tokens),
      );
      if (!overlapsExisting) distinct.push(candidate);
    }
    if (distinct.length >= 2) {
      return distinct.map((entry) => entry.interpretation);
    }
  }
  return [];
}

function buildClarificationPayload(
  query: string,
  items: readonly RecallItem[],
  existingClarification: AmbiguousQueryClarification | null | undefined,
  hiddenSubjects: readonly string[],
  entityInterpretationsOnly = false,
): BuiltClarification | undefined {
  const hidden = normalizeHiddenSubjectList(hiddenSubjects);
  let p68: AmbiguousQueryClarification | undefined;
  if (
    existingClarification !== null &&
    existingClarification !== undefined &&
    Array.isArray(existingClarification.candidateInterpretations) &&
    existingClarification.candidateInterpretations.length >= 2
  ) {
    p68 = existingClarification;
  } else if (query.trim().length > 0 && items.length >= 2) {
    const trustedItems = items
      .filter(
        (item) =>
          item.integrity !== "untrusted_external" &&
          item.standing !== "retracted",
      )
      .slice(0, 5);
    if (trustedItems.length >= 2) {
      const detection = detectAmbiguousQueryClarification(
        query,
        trustedItems.map((item) => ({
          id: item.id,
          evidenceId: item.id,
          scopeId: item.scopeId,
          content: item.content,
          score: item.score,
          ...(item.standing !== undefined ? { standing: item.standing } : {}),
          type: item.type,
        })),
      );
      if (detection.clarificationNeeded !== null) {
        p68 = detection.clarificationNeeded;
      }
    }
  }
  if (p68 === undefined) return undefined;
  const untrustedIds = new Set(
    items
      .filter(
        (item) =>
          item.integrity === "untrusted_external" ||
          item.standing === "retracted",
      )
      .map((item) => item.id),
  );
  if (untrustedIds.size > 0) {
    const trustedInterpretations = p68.candidateInterpretations.filter(
      (interpretation) =>
        interpretation.evidenceIds.length === 0 ||
        interpretation.evidenceIds.some((id) => !untrustedIds.has(id)),
    );
    if (trustedInterpretations.length < 2) return undefined;
    p68 = { ...p68, candidateInterpretations: trustedInterpretations };
  }
  if (entityInterpretationsOnly) {
    const entityInterpretations = filterGenuineCompetingEntities(
      query,
      p68.candidateInterpretations,
    );
    if (entityInterpretations.length < 2) return undefined;
    p68 = { ...p68, candidateInterpretations: entityInterpretations };
  }
  const fallbackScopeId = items[0]?.scopeId ?? "scope:visible";
  const visibleBranches = p68.candidateInterpretations
    .filter((interpretation) => {
      const text = `${interpretation.id} ${interpretation.label} ${interpretation.quote}`;
      return !mentionsHiddenSubject(text, hidden);
    })
    .map((interpretation, index) => ({
      branchId:
        typeof interpretation.id === "string" && interpretation.id.length > 0
          ? interpretation.id
          : `branch:${interpretation.label || index + 1}`,
      label: interpretation.label,
      scopeId: interpretation.scopeId ?? fallbackScopeId,
      evidenceIds: interpretation.evidenceIds,
      summary: interpretation.quote,
    }))
    .filter(
      (branch) =>
        branch.label.trim().length > 0 &&
        branch.evidenceIds.some(
          (id) => typeof id === "string" && id.trim().length > 0,
        ),
    );
  if (visibleBranches.length < 2) return undefined;
  const plan = planFocusedClarification({
    query,
    visibleBranches,
    hiddenSubjects: hidden,
  });
  if (
    plan.route !== "clarify" ||
    plan.question === null ||
    plan.question.trim().length === 0 ||
    plan.options.length < 2
  ) {
    return undefined;
  }
  const optionIds = new Set(plan.options.map((option) => option.branchId));
  const optionLabels = new Set(plan.options.map((option) => option.label));
  let filteredInterpretations = p68.candidateInterpretations.filter(
    (interpretation) =>
      optionIds.has(interpretation.id) ||
      optionLabels.has(interpretation.label),
  );
  if (filteredInterpretations.length < 2) {
    filteredInterpretations = plan.options.map((option) => ({
      id: option.branchId,
      kind: "entity",
      label: option.label,
      entity: option.label,
      evidenceIds: [],
      quote: "",
    }));
  }
  const ambiguousTerms =
    Array.isArray(p68.ambiguousTerms) && p68.ambiguousTerms.length > 0
      ? [...p68.ambiguousTerms]
      : plan.options.map((option) => option.label);
  return {
    question: plan.question,
    options: plan.options.map((option) => ({
      branchId: option.branchId,
      label: option.label,
    })),
    p68Clarification: {
      ambiguousTerms,
      candidateInterpretations: filteredInterpretations,
    },
    plan,
  };
}

function coerceTemporalMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function authorityStandingOfItem(item: RecallItem): AuthorityStanding {
  switch (item.standing) {
    case "accepted":
      return "approved_policy";
    case "corroborated":
      return "scoped_register";
    case "proposed":
    case "contested":
      return "unverified_proposal";
    case "superseded":
    case "retracted":
      return "revoked";
    default:
      return item.type === "evidence" ? "scoped_register" : "unverified_proposal";
  }
}

function buildAuthorityEvidenceItems(
  visibleItems: readonly RecallItem[],
): AuthorityEvidenceItem[] {
  return visibleItems.map((item) => ({
    id: item.id,
    scopeId: item.scopeId ?? "",
    standing: authorityStandingOfItem(item),
    claimKey:
      typeof item.claimKey === "string" && item.claimKey.trim().length > 0
        ? item.claimKey
        : typeof item.sourceUri === "string" && item.sourceUri.trim().length > 0
          ? item.sourceUri
          : item.id,
    claimValue: typeof item.content === "string" ? item.content : "",
    grantValid: true,
  }));
}

function buildCountMemberSpans(
  visibleItems: readonly RecallItem[],
): CountMemberSpan[] {
  return visibleItems.map((item) => ({
    id: item.id,
    sessionId:
      typeof item.sourceUri === "string" && item.sourceUri.trim().length > 0
        ? item.sourceUri
        : item.scopeId ?? "",
    memberKey:
      typeof item.claimKey === "string" && item.claimKey.trim().length > 0
        ? item.claimKey
        : item.id,
    text: typeof item.content === "string" ? item.content : "",
  }));
}

function buildBitemporalSpans(
  visibleItems: readonly RecallItem[],
): BitemporalSpan[] {
  return visibleItems.map((item) => {
    const recordedAtMs = Number.isFinite(item.recordedAt) ? item.recordedAt : 0;
    const validFromMs =
      typeof item.validAt === "number" && Number.isFinite(item.validAt)
        ? item.validAt
        : Number.MIN_SAFE_INTEGER;
    const validUntilMs =
      Number.isFinite(item.invalidAt) && item.invalidAt !== undefined
        ? item.invalidAt
        : null;
    return {
      id: item.id,
      text: typeof item.content === "string" ? item.content : "",
      validFromMs,
      validUntilMs,
      recordedAtMs,
    };
  });
}

export interface QuestionConditionedSufficiencyEvaluationInput {
  query: string;
  /** Final post-budget visible items (before abstention clears them). */
  items: readonly RecallItem[];
  /** Pre-pack candidate pool used to detect dropped conflict sides. */
  candidatePool?: readonly RecallItem[];
  conflictVisible?: boolean;
  abstained?: boolean;
  /** Finite reason when p59 already abstained before QFSR evaluation. */
  alreadyAbstainedReason?: string;
  packedInsufficientReason?: string;
  defaultInsufficientReason?: string;
  clarificationNeeded?: AmbiguousQueryClarification | null;
  hiddenSubjects?: readonly string[];
  requiredFacets?: readonly string[];
  maxTokens?: number;
  /** When false, skip the independent requested-property grounding override. */
  requestedGroundingApplicable?: boolean;
  /** Restrict engine-level clarification to competing entity branches. */
  entityClarificationsOnly?: boolean;
  requestedSubject?: string;
  permittedScopes?: readonly string[];
  subjectCanonicalByItemId?: Readonly<Record<string, string>>;
  asOfValidMs?: number;
  asOfRecordedMs?: number;
  requiresAuthority?: boolean;
  authorityScopeId?: string;
  authorityItems?: readonly AuthorityEvidenceItem[];
  countExpectedDenominator?: number;
  countComplete?: boolean;
  bitemporalApplicable?: boolean;
  subjectBound?: boolean;
  factSatisfied?: boolean;
  authorityStatus?:
    | "explicit_authority"
    | "conflicting_authority"
    | "missing_authority";
  /** Opt-in strict requested-fact gate; default recall stays conservative. */
  requestedFactRequired?: boolean;
}

export interface QuestionConditionedSufficiencyEvaluationResult {
  decision: QfsrDecision;
  clarificationNeeded?: AmbiguousQueryClarification;
}

/**
 * Evaluate the Wave 76 question-conditioned facet sufficiency router for one
 * recall response. Pure and deterministic: every p76 facet module runs over
 * the final packed visible items, its pure result is recorded in
 * `decision.facetDiagnostics`, and default recall applies only the calibrated
 * conservative abstention triggers.
 */
export function evaluateQuestionConditionedSufficiencyForRecall(
  input: QuestionConditionedSufficiencyEvaluationInput,
): QuestionConditionedSufficiencyEvaluationResult {
  const safeInput: QuestionConditionedSufficiencyEvaluationInput =
    input !== null && typeof input === "object"
      ? input
      : { query: "", items: [] };
  const query = String(safeInput.query ?? "");
  const visibleItems = (Array.isArray(safeInput.items)
    ? safeInput.items
    : []
  ).filter(
    (item): item is RecallItem =>
      item !== null && typeof item === "object",
  );
  const poolItems = Array.isArray(safeInput.candidatePool)
    ? safeInput.candidatePool.filter(
        (item): item is RecallItem =>
          item !== null && typeof item === "object",
      )
    : visibleItems;
  const preliminaryGroups = activeConflictGroups(visibleItems, poolItems);
  const preliminaryVisibleSides = new Set<string>();
  for (const item of visibleItems) {
    const info = resolveConflictDescriptor(item, preliminaryGroups);
    if (info.contested && info.groupId !== undefined && info.sideId !== undefined) {
      preliminaryVisibleSides.add(info.sideId);
    }
  }
  const conflictVisible =
    safeInput.conflictVisible === true ||
    conflictVisibleForQuery(query, visibleItems) ||
    preliminaryVisibleSides.size >= 2;
  const conflictGroups = conflictVisible
    ? preliminaryGroups
    : new Set<string>();
  const layout = conflictVisible
    ? computeConflictLayout(visibleItems, poolItems)
    : { visibleSideCount: 0, poolSideCount: 0, contestedVisible: false };
  const hiddenSubjects = Array.isArray(safeInput.hiddenSubjects)
    ? safeInput.hiddenSubjects
    : [];
  const clarification = buildClarificationPayload(
    query,
    visibleItems,
    safeInput.clarificationNeeded,
    hiddenSubjects,
    safeInput.entityClarificationsOnly === true,
  );
  const includeConflictMetadata =
    conflictVisible &&
    (layout.visibleSideCount >= 2 ||
      layout.poolSideCount >= 2 ||
      visibleItems.some(itemHasExplicitConflictMetadata));
  let packedItems = buildQfsrPackedItems(
    visibleItems,
    includeConflictMetadata,
    conflictGroups,
  );
  if (packedItems.length === 0 && clarification !== undefined) {
    packedItems = clarification.p68Clarification.candidateInterpretations.map(
      (interpretation, index) => ({
        id:
          interpretation.evidenceIds[0] ??
          `clarification-branch:${index + 1}`,
        scopeId: interpretation.scopeId ?? visibleItems[0]?.scopeId ?? "scope:visible",
        text: interpretation.quote || interpretation.label,
        tokens: Math.max(
          1,
          measurePinnedTokens(interpretation.quote || interpretation.label),
        ),
      }),
    );
  }

  // ---- p76-01: subject binding diagnostics over final visible items --------
  const requestedSubject =
    typeof safeInput.requestedSubject === "string" &&
    safeInput.requestedSubject.trim().length > 0
      ? safeInput.requestedSubject
      : query.trim();
  const permittedScopes = Array.isArray(safeInput.permittedScopes)
    ? safeInput.permittedScopes.filter(
        (scope): scope is string => typeof scope === "string",
      )
    : [...new Set(visibleItems.map((item) => item.scopeId).filter(Boolean))];
  const subjectCandidates: SubjectEvidenceCandidate[] = visibleItems.map(
    (item) => ({
      id: item.id,
      scopeId: item.scopeId,
      text: typeof item.content === "string" ? item.content : "",
      ...(safeInput.subjectCanonicalByItemId?.[item.id] !== undefined
        ? {
            canonicalEntity:
              safeInput.subjectCanonicalByItemId[item.id] as string,
          }
        : {}),
    }),
  );
  const subjectBinding: SubjectBindingResult = bindSubjectMentionsToScope({
    requestedSubject,
    permittedScopes,
    candidates: subjectCandidates,
  });

  // ---- p76-02: requested fact + answer-type coverage diagnostics ----------
  const requestedFactSpec: RequestedFactSpec = extractRequestedFactSpec(query);
  const visibleFactSpans: VisibleFactSpan[] = visibleItems.map((item) => ({
    id: item.id,
    text: typeof item.content === "string" ? item.content : "",
    subjectMatched: subjectBinding.bound
      ? subjectBinding.matchedCandidateIds.includes(item.id)
      : true,
  }));
  const requestedFactCoverage: FactCoverageResult = verifyRequestedFactCoverage(
    requestedFactSpec,
    visibleFactSpans,
  );

  // ---- p76-03: set-count completeness diagnostics -------------------------
  const countCompleteness: CountCompletenessReport =
    evaluateCountSetCompleteness(buildCountMemberSpans(visibleItems), safeInput.countExpectedDenominator !== undefined
      ? { expectedDenominator: safeInput.countExpectedDenominator }
      : undefined);

  // ---- p76-04: bitemporal applicable-span selection ------------------------
  const explicitAsOfValidMs = coerceTemporalMs(safeInput.asOfValidMs);
  const explicitAsOfRecordedMs = coerceTemporalMs(safeInput.asOfRecordedMs);
  const bitemporalSpans = buildBitemporalSpans(visibleItems);
  let bitemporalSelection: BitemporalSelectionResult | null = null;
  let explicitBitemporalFailure:
    | { reason: "not_yet_effective" | "invalid_temporal_window" }
    | undefined;
  if (bitemporalSpans.length > 0) {
    const recordedValues = bitemporalSpans.map((span) => span.recordedAtMs);
    const validStartValues = bitemporalSpans.map((span) => span.validFromMs);
    const derivedRecorded = recordedValues.length > 0
      ? Math.max(...recordedValues)
      : 0;
    const derivedValid = validStartValues.length > 0
      ? Math.max(...validStartValues)
      : derivedRecorded;
    try {
      bitemporalSelection = selectApplicableBitemporalSpans(bitemporalSpans, {
        asOfValidMs: explicitAsOfValidMs ?? derivedValid,
        asOfRecordedMs: explicitAsOfRecordedMs ?? derivedRecorded,
      });
    } catch {
      bitemporalSelection = null;
    }
    const explicitClockRequested =
      explicitAsOfValidMs !== undefined || explicitAsOfRecordedMs !== undefined;
    if (
      explicitClockRequested &&
      bitemporalSelection !== null &&
      bitemporalSelection.applicable.length === 0
    ) {
      if (bitemporalSelection.reason === "not_yet_effective") {
        explicitBitemporalFailure = { reason: "not_yet_effective" };
      } else if (bitemporalSelection.reason === "expired_or_unrecorded") {
        explicitBitemporalFailure = { reason: "invalid_temporal_window" };
      }
    }
  }

  // ---- p76-05: authority sufficiency diagnostics --------------------------
  const authorityItems = Array.isArray(safeInput.authorityItems)
    ? safeInput.authorityItems
    : buildAuthorityEvidenceItems(visibleItems);
  const authorityScopeId =
    typeof safeInput.authorityScopeId === "string"
      ? safeInput.authorityScopeId
      : visibleItems[0]?.scopeId ?? "";
  const requiresAuthority = safeInput.requiresAuthority === true;
  const authoritySufficiency: AuthoritySufficiencyResult =
    evaluateAuthoritySufficiency({
      requiresAuthority,
      scopeId: authorityScopeId,
      items: authorityItems,
    });

  // ---- p76-06: one focused clarification plan -----------------------------
  const clarificationPlan: ClarificationDecision =
    clarification?.plan ??
    planFocusedClarification({
      query,
      visibleBranches: [],
      hiddenSubjects,
    });

  const packedReason = safeInput.packedInsufficientReason;
  const defaultReason = safeInput.defaultInsufficientReason;
  const p59AnchorMismatch =
    packedReason === "missing_entity_anchor" ||
    packedReason === "near_homonym_mismatch" ||
    defaultReason === "missing_entity_anchor" ||
    defaultReason === "near_homonym_mismatch";
  const p59PremiseFailure =
    packedReason === "insufficient_premise_support" ||
    packedReason === "missing_bridge_hop" ||
    packedReason === "ambiguous_query" ||
    defaultReason === "insufficient_premise_support" ||
    defaultReason === "missing_bridge_hop" ||
    defaultReason === "ambiguous_query";

  let subjectBound = !p59AnchorMismatch;
  if (typeof safeInput.subjectBound === "boolean") {
    subjectBound = safeInput.subjectBound;
  }
  let factSatisfied = true;
  if (safeInput.abstained === true) factSatisfied = false;
  if (p59PremiseFailure) factSatisfied = false;
  if (
    safeInput.requestedFactRequired === true &&
    safeInput.requestedGroundingApplicable !== false &&
    !requestedFactCoverage.satisfied
  ) {
    factSatisfied = false;
  }
  if (typeof safeInput.factSatisfied === "boolean") {
    factSatisfied = safeInput.factSatisfied;
  }
  let countComplete = true;
  if (safeInput.countExpectedDenominator !== undefined) {
    countComplete = countCompleteness.complete;
  }
  if (typeof safeInput.countComplete === "boolean") {
    countComplete = safeInput.countComplete;
  }
  let bitemporalApplicable = explicitBitemporalFailure === undefined;
  if (typeof safeInput.bitemporalApplicable === "boolean") {
    bitemporalApplicable = safeInput.bitemporalApplicable;
  }
  let authorityStatus:
    | "explicit_authority"
    | "conflicting_authority"
    | "missing_authority" =
    conflictVisible
      ? "conflicting_authority"
      : requiresAuthority
        ? authoritySufficiency.status
        : "explicit_authority";
  if (safeInput.authorityStatus !== undefined) {
    authorityStatus = safeInput.authorityStatus;
  }

  const routed = routeQuestionConditionedSufficiency({
    query,
    packedItems,
    totalConflictSidesInPool: includeConflictMetadata ? layout.poolSideCount : 0,
    ...(safeInput.maxTokens !== undefined
      ? { maxTokens: safeInput.maxTokens }
      : {}),
    requiredFacets: Array.isArray(safeInput.requiredFacets)
      ? safeInput.requiredFacets
      : [],
    subjectBound,
    factSatisfied,
    countComplete,
    bitemporalApplicable,
    authorityStatus,
    ...(clarification !== undefined
      ? {
          clarification: {
            question: clarification.question,
            options: clarification.options,
          },
        }
      : {}),
  });
  let decision: QfsrDecision = routed;
  if (
    explicitBitemporalFailure !== undefined &&
    routed.route === "abstain" &&
    routed.conflictUnderpacked !== true
  ) {
    decision = {
      ...routed,
      abstentionReason: explicitBitemporalFailure.reason,
    };
  }
  const alreadyAbstainedReason =
    typeof safeInput.alreadyAbstainedReason === "string" &&
    safeInput.alreadyAbstainedReason.trim().length > 0
      ? safeInput.alreadyAbstainedReason.trim()
      : undefined;
  if (
    alreadyAbstainedReason !== undefined &&
    decision.conflictUnderpacked !== true &&
    decision.route !== "clarify"
  ) {
    if (decision.route === "abstain") {
      decision = {
        ...decision,
        abstentionReason: alreadyAbstainedReason,
      };
    } else {
      decision = {
        ...decision,
        route: "abstain",
        recallStatus: "nothing_known",
        abstentionReason: alreadyAbstainedReason,
        strictEmpty: true,
        clarificationQuestion: null,
        clarificationOptions: [],
        conflictPreserved: false,
      };
    }
  }
  // Keep the compact/full contract projection exercised for every decision.
  projectQfsrEnvelope(decision, { compact: false });
  const sanitizedRequestedFactSpec: RequestedFactSpec = {
    attribute: "",
    requiredTerms: [],
    polarity: requestedFactSpec.polarity,
    answerType: requestedFactSpec.answerType,
  };
  const sanitizedRequestedFactCoverage: FactCoverageResult = {
    ...requestedFactCoverage,
    missingTerms: [],
  };
  const sanitizedBitemporalSelection: BitemporalSelectionResult | null =
    bitemporalSelection === null
      ? null
      : {
          ...bitemporalSelection,
          applicable: bitemporalSelection.applicable.map((span) => ({
            ...span,
            text: "",
          })),
        };
  const facetDiagnostics: QfsrFacetDiagnostics = {
    subjectBinding,
    requestedFact: {
      spec: sanitizedRequestedFactSpec,
      coverage: sanitizedRequestedFactCoverage,
    },
    countCompleteness,
    bitemporal: sanitizedBitemporalSelection,
    authority: authoritySufficiency,
    clarification: clarificationPlan,
    flags: {
      subjectBound,
      factSatisfied,
      countComplete,
      bitemporalApplicable,
      authorityStatus,
    },
  };
  decision = { ...decision, facetDiagnostics };
  return {
    decision,
    ...(clarification !== undefined
      ? { clarificationNeeded: clarification.p68Clarification }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 5. Single-authority response finalizer
// ---------------------------------------------------------------------------

export interface FinalizeRecallRequestOptions {
  query?: string;
  k?: number;
  maxTokens?: number;
  evidenceOnly?: boolean;
  minRelevance?: number;
  rerank?: boolean;
  asOfValid?: number | string | Date;
  asOfRecorded?: number | string | Date;
  ablation?: { defaultPackedSufficiency?: boolean };
}

export interface FinalizeRecallResponseInput {
  query?: string;
  request?: FinalizeRecallRequestOptions;
  /** Selected-pass response (fast or escalated) used as metadata template. */
  response?: Partial<RecallResponse> & Pick<RecallResponse, "items">;
  /** Convenience item source when no response object is supplied. */
  items?: readonly RecallItem[];
  /** Governed belief candidates from an escalated pass. */
  escalatedItems?: readonly RecallItem[];
  escalatedResponse?: Pick<RecallResponse, "items">;
  governedBeliefs?: readonly RecallItem[];
  useFastFallback?: boolean;
  /** Explicit switch for governed-belief merging; `false` disables it. */
  mergeGovernedBeliefs?: boolean;
  k?: number;
  maxTokens?: number;
  evidenceOnly?: boolean;
  minRelevance?: number;
  /** Explicit threshold override marker/value for default sufficiency. */
  explicitThreshold?: number | boolean | null;
  /** Disable default packed sufficiency for this request. */
  defaultPackedSufficiency?: boolean;
  /** Wave 59 ablation equivalent of `defaultPackedSufficiency`. */
  ablation?: { defaultPackedSufficiency?: boolean };
  /** Route eligibility (embedder/rerank constraints); default true. */
  defaultSufficiencyEligible?: boolean;
  /** Optional precomputed default-sufficiency verdict (pure seam). */
  defaultSufficiencyVerdict?: DefaultPackedSufficiencyVerdict;
  /** Optional hidden/cross-scope subjects excluded from clarification options. */
  hiddenSubjects?: readonly string[];
  /** Optional required facets for the question-conditioned sufficiency router. */
  requiredFacets?: readonly string[];
  /** Optional existing clarification guidance from the selected pass. */
  clarificationNeeded?: AmbiguousQueryClarification | null;
  /** Safe sufficiency caller flags. */
  conflictVisible?: boolean;
  multiHopLikely?: boolean;
  bridgedEvidence?: boolean;
  lexicalOnly?: boolean;
  allowAmbiguousKeywordList?: boolean;
  queryExpansions?: readonly string[];
  contextMatched?: boolean;
  claimKeyMatched?: boolean;
  unseenScopeTokens?: ReadonlySet<string> | readonly string[];
  crossLingualLikely?: boolean;
  /** Profile selection inputs for default packed sufficiency. */
  defaultProfile?: DefaultRetrievalProfile | string;
  pipelineEscalates?: boolean;
  calibratedEmbedder?: boolean;
  reranked?: boolean;
  rerankerMode?: string;
  embedderMinCosine?: number;
  /** Temporal window forwarded to default packed sufficiency. */
  asOfValid?: number | string | Date;
  asOfRecorded?: number | string | Date;
  /** Optional watch deltas / stats template when no response is supplied. */
  watchDeltas?: WatchDelta[];
  stats?: Partial<RecallStats>;
}

/**
 * Finalize one recall response through the single authoritative stage.
 *
 * Order is fixed: governed belief merge -> atomic all-in budget enforcement
 * (capped by `k`) -> conflict detection -> packed sufficiency -> default
 * packed sufficiency (when reachable) -> atomic abstention -> partial-bridge
 * score scaling -> fenced rendering + stats/explanation emission.
 */
export function finalizeRecallResponse(
  input: FinalizeRecallResponseInput,
): RecallResponse {
  const baseResponse = input.response;
  const baseItemsSource = input.items ?? baseResponse?.items ?? [];
  const baseStats = input.response?.stats ?? input.stats;
  const query = String(
    input.query ?? input.request?.query ?? baseStats?.query ?? "",
  );
  const k = normalizeRecallK(
    input.k ?? input.request?.k ?? baseStats?.k,
  );
  const maxTokens = normalizeMaxTokens(
    input.maxTokens ?? input.request?.maxTokens,
  );
  const evidenceOnly =
    input.evidenceOnly === true || input.request?.evidenceOnly === true;
  const minRelevance =
    input.minRelevance !== undefined
      ? input.minRelevance
      : input.request?.minRelevance;

  const escalatedItems =
    input.escalatedItems ?? input.escalatedResponse?.items ?? [];
  const governedBeliefs = input.governedBeliefs ?? [];
  const merged = mergeGovernedBeliefsIntoFastFallback({
    items: baseItemsSource,
    escalatedItems,
    governedBeliefs,
    k,
    maxTokens,
    evidenceOnly,
    useFastFallback: input.useFastFallback,
    enabled: input.mergeGovernedBeliefs !== false,
  });

  // Single canonical budget stage: merged beliefs and base evidence share the
  // exact same all-in serialized envelope budget, including side fields.
  const baseWatchDeltasForFit = input.watchDeltas ?? baseResponse?.watchDeltas ?? [];
  const baseLivingBlocksForFit = (baseResponse as RecallResponse | undefined)?.livingBlocks;
  const fenceBudgeted = enforceAtomicRecallBudget(
    evidenceOnly
      ? merged.items.filter((item) => item.type === "evidence")
      : merged.items,
    k,
    maxTokens,
  );
  const buildFinalized = (
    explanationForFit: unknown,
    emitMode: "full" | "minimal" | "none" = "full",
  ): RecallResponse => {
  const combinedFit = fitCombinedRecallItems({
    items: fenceBudgeted,
    k,
    maxTokens,
    livingBlocks: baseLivingBlocksForFit,
    watchDeltas: baseWatchDeltasForFit,
    explanation: explanationForFit,
    includeAlternatives: true,
    conflictGroupsAtomic: true,
  });
  const packedItems = combinedFit.items;
  const packingOmissions = combinedFit.omitted;

  const conflictVisible =
    input.conflictVisible === true ||
    conflictVisibleForQuery(query, packedItems);
  const lexicalOnly = input.lexicalOnly === true;
  const multiHopLikely = input.multiHopLikely === true;
  const bridgedEvidence = input.bridgedEvidence === true;

  const sufficiencyItems =
    packedItems.length > SUFFICIENCY_MAX_ITEMS
      ? packedItems.slice(0, SUFFICIENCY_MAX_ITEMS)
      : packedItems;
  let packedSufficiency: PackedSufficiencyVerdict = evaluatePackedSufficiency({
    query,
    items: sufficiencyItems,
    conflictVisible,
    multiHopLikely,
    bridgedEvidence,
    lexicalOnly,
    ...(input.allowAmbiguousKeywordList === true || k >= 10
      ? { allowAmbiguousKeywordList: true }
      : {}),
    ...(input.queryExpansions !== undefined && input.queryExpansions.length > 0
      ? { queryExpansions: input.queryExpansions }
      : {}),
    ...(input.contextMatched !== undefined
      ? { contextMatched: input.contextMatched }
      : {}),
    ...(input.claimKeyMatched !== undefined
      ? { claimKeyMatched: input.claimKeyMatched }
      : {}),
    ...(input.unseenScopeTokens !== undefined
      ? { unseenScopeTokens: input.unseenScopeTokens }
      : {}),
    ...(input.crossLingualLikely !== undefined
      ? { crossLingualLikely: input.crossLingualLikely }
      : {}),
  });
  packedSufficiency = applyDeclarativeClaimRelaxation(
    query,
    packedSufficiency,
    lexicalOnly,
  );

  const rerankerMode = input.rerankerMode ?? "cpu";
  const requestRerank = input.request?.rerank;
  const defaultGate = shouldApplyDefaultPackedSufficiency({
    minRelevance,
    explicitThreshold: input.explicitThreshold,
    enabled:
      input.defaultPackedSufficiency !== false &&
      input.ablation?.defaultPackedSufficiency !== false &&
      input.request?.ablation?.defaultPackedSufficiency !== false,
  });
  const defaultEligible =
    defaultGate &&
    input.defaultSufficiencyEligible !== false &&
    input.embedderMinCosine === undefined &&
    !(requestRerank === true && rerankerMode !== "cpu") &&
    packedItems.length > 0;

  let defaultPackedSufficiency: DefaultPackedSufficiencyVerdict | undefined;
  if (defaultEligible) {
    if (input.defaultSufficiencyVerdict !== undefined) {
      defaultPackedSufficiency = input.defaultSufficiencyVerdict;
    } else {
      try {
        const defaultProfile: DefaultRetrievalProfile =
          input.defaultProfile !== undefined
            ? (input.defaultProfile as DefaultRetrievalProfile)
            : input.pipelineEscalates === true || bridgedEvidence
              ? "graph_enriched"
              : input.calibratedEmbedder === true
                ? "dense_neural"
                : input.reranked === true && rerankerMode !== "cpu"
                  ? "hash_neural_rerank"
                  : "hash_cpu";
        const asOfValid = input.asOfValid ?? input.request?.asOfValid;
        const asOfRecorded = input.asOfRecorded ?? input.request?.asOfRecorded;
        defaultPackedSufficiency = evaluateDefaultPackedSufficiency({
          query,
          profile: defaultProfile,
          items: packedItems.map((item) => ({
            id: item.id,
            type: item.type,
            content: item.content,
            ...(item.standing !== undefined ? { standing: item.standing } : {}),
            ...(item.contestedAlternatives !== undefined
              ? { contestedAlternatives: item.contestedAlternatives }
              : {}),
            ...(item.derivedFrom !== undefined
              ? { derivedFrom: item.derivedFrom }
              : {}),
            ...(item.citations !== undefined
              ? { citations: item.citations }
              : {}),
            ...(item.sourceUri !== undefined
              ? { sourceUri: item.sourceUri }
              : {}),
            ...(item.validAt !== undefined ? { validAt: item.validAt } : {}),
            ...(item.invalidAt !== undefined ? { invalidAt: item.invalidAt } : {}),
            ...(item.locator !== undefined ? { locator: item.locator } : {}),
          })),
          conflictVisible,
          multiHopLikely,
          bridgedEvidence,
          queryExpansions: input.queryExpansions ?? [],
          ...(input.allowAmbiguousKeywordList === true || k >= 10
            ? { allowAmbiguousKeywordList: true }
            : {}),
          ...(asOfValid !== undefined ? { asOfValid } : {}),
          ...(asOfRecorded !== undefined ? { now: asOfRecorded } : {}),
        });
      } catch {
        defaultPackedSufficiency = undefined;
      }
    }
  }

  const defaultInsufficient = defaultPackedSufficiency?.sufficient === false;
  let abstained = false;
  let preservePartialSupportItems = false;
  let finalItems: RecallItem[] = packedItems;
  let abstentionReason: string | undefined =
    baseResponse?.status === "nothing_known"
      ? baseResponse.abstentionReason
      : undefined;
  let demotedReasonCode: string | undefined;

  if (!abstained && (!packedSufficiency.sufficient || defaultInsufficient)) {
    const p59OnlyPredicateDemotion =
      packedSufficiency.sufficient &&
      defaultPackedSufficiency !== undefined &&
      (defaultPackedSufficiency.reasonCode === "insufficient_premise_support" ||
        defaultPackedSufficiency.reasonCode === "near_homonym_mismatch") &&
      defaultPackedSufficiency.outcome === "abstain" &&
      packedItems.length > 0;
    abstained = true;
    if (p59OnlyPredicateDemotion) {
      preservePartialSupportItems = true;
    } else {
      finalItems = [];
    }
    if (!packedSufficiency.sufficient) {
      demotedReasonCode = packedSufficiency.reason;
      if (packedSufficiency.reason !== undefined) {
        abstentionReason = packedSufficiency.reason;
      }
    } else if (defaultPackedSufficiency !== undefined) {
      demotedReasonCode = defaultPackedSufficiency.reasonCode;
      abstentionReason = defaultPackedSufficiency.reasonCode;
    }
  } else if (
    !abstained &&
    packedSufficiency.partialBridge === true &&
    finalItems.length > 0
  ) {
    finalItems = scalePartialBridgeScores(query, finalItems);
  }

  const candidatePoolItems: RecallItem[] = [
    ...baseItemsSource,
    ...escalatedItems,
    ...governedBeliefs,
  ];
  const requestAsOfValid = input.asOfValid ?? input.request?.asOfValid;
  const requestAsOfRecorded = input.asOfRecorded ?? input.request?.asOfRecorded;
  const asOfValidMs = coerceTemporalMs(requestAsOfValid);
  const asOfRecordedMs = coerceTemporalMs(requestAsOfRecorded);
  const qfsrEvaluation = evaluateQuestionConditionedSufficiencyForRecall({
    query,
    items: packedItems,
    candidatePool: candidatePoolItems,
    conflictVisible,
    abstained,
    ...(abstained && abstentionReason !== undefined
      ? { alreadyAbstainedReason: abstentionReason }
      : {}),
    ...(packedSufficiency.sufficient === false && packedSufficiency.reason !== undefined
      ? { packedInsufficientReason: packedSufficiency.reason }
      : {}),
    ...(defaultPackedSufficiency?.sufficient === false
      ? { defaultInsufficientReason: defaultPackedSufficiency.reasonCode }
      : {}),
    ...(baseResponse?.clarificationNeeded !== undefined
      ? { clarificationNeeded: baseResponse.clarificationNeeded }
      : input.clarificationNeeded !== undefined
        ? { clarificationNeeded: input.clarificationNeeded }
        : {}),
    ...(input.hiddenSubjects !== undefined
      ? { hiddenSubjects: input.hiddenSubjects }
      : {}),
    ...(input.requiredFacets !== undefined
      ? { requiredFacets: input.requiredFacets }
      : {}),
    ...(asOfValidMs !== undefined ? { asOfValidMs } : {}),
    ...(asOfRecordedMs !== undefined ? { asOfRecordedMs } : {}),
    entityClarificationsOnly: true,
    maxTokens,
  });
  const qfsrDecision = qfsrEvaluation.decision;
  let qfsrClarification = qfsrEvaluation.clarificationNeeded;
  if (combinedFit.conflictOmitted) {
    qfsrDecision.conflictUnderpacked = true;
    if (!qfsrDecision.missingFacets.includes("conflict_counter_side")) {
      qfsrDecision.missingFacets.push("conflict_counter_side");
    }
  }
  if (packingOmissions.length > 0) {
    const requiredFacet = input.requiredFacets?.[0];
    if (requiredFacet !== undefined) {
      const facetMissing = `missing_facet:${requiredFacet}`;
      if (!qfsrDecision.missingFacets.includes(facetMissing)) {
        qfsrDecision.missingFacets.push(facetMissing);
      }
    }
  }
  if (qfsrDecision.conflictUnderpacked) {
    abstained = true;
    preservePartialSupportItems = false;
    finalItems = [];
    abstentionReason = "conflict_underpacked";
    demotedReasonCode = "conflict_underpacked";
    qfsrClarification = undefined;
  } else if (qfsrDecision.route === "clarify") {
    abstained = true;
    preservePartialSupportItems = false;
    finalItems = [];
    abstentionReason = "ambiguous_query";
    if (qfsrClarification === undefined) {
      qfsrClarification = {
        ambiguousTerms: qfsrDecision.clarificationOptions.map(
          (option) => option.label,
        ),
        candidateInterpretations: qfsrDecision.clarificationOptions.map(
          (option) => ({
            id: option.branchId,
            kind: "entity",
            label: option.label,
            entity: option.label,
            evidenceIds: [],
            quote: "",
          }),
        ),
      };
    }
    demotedReasonCode = "ambiguous_query";
  } else if (qfsrDecision.route === "abstain" && !abstained) {
    abstained = true;
    preservePartialSupportItems = false;
    finalItems = [];
    abstentionReason =
      qfsrDecision.abstentionReason ?? "insufficient_premise_support";
    demotedReasonCode = isSufficiencyReason(abstentionReason)
      ? abstentionReason
      : "insufficient_premise_support";
  }
  const clarificationNeeded = qfsrClarification;

  const finalPackedDiagnostic = normalizePackedDiagnostic(
    packedSufficiency.diagnostics,
    finalItems.length,
    demotedReasonCode,
  );
  const finalDefaultDiagnostic =
    defaultPackedSufficiency !== undefined
      ? {
          ...defaultPackedSufficiency.diagnostic,
          itemCount: finalItems.length,
        }
      : undefined;

  const fencedContext = renderFencedRecallContext(finalItems);
  const usedTokens =
    finalItems.length === 0
      ? 0
      : countAllInFencedContextTokens(fencedContext);
  const statsAbstained = abstained && !preservePartialSupportItems;

  const baseExplanation = baseResponse?.explanation ?? {};
  const { defaultSufficiency: _baseDefaultDiagnostic, ...baseExplanationRest } =
    baseExplanation;
  const explanation: RecallExplanation = {
    ...baseExplanationRest,
    sufficiency: finalPackedDiagnostic,
    qfsrDecision,
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    ...(finalDefaultDiagnostic !== undefined
      ? { defaultSufficiency: finalDefaultDiagnostic }
      : {}),
  };
  let minimalExplanation: RecallExplanation | undefined;
  if (emitMode === "minimal") {
    minimalExplanation = {
      ...baseExplanationRest,
      sufficiency: finalPackedDiagnostic,
    };
    delete minimalExplanation.qfsrDecision;
    delete minimalExplanation.defaultSufficiency;
  }
  const emittedExplanation =
    emitMode === "full"
      ? explanation
      : emitMode === "minimal"
        ? minimalExplanation
        : undefined;

  const {
    sufficiency: _baseSufficiency,
    defaultSufficiency: _baseStatsDefault,
    ...baseStatsRest
  } = baseStats ?? {};
  const stats: RecallStats = {
    ...baseStatsRest,
    scopeId: baseStats?.scopeId ?? "",
    query,
    k,
    fts: baseStats?.fts ?? { candidates: 0, bestScore: 0 },
    vector: baseStats?.vector ?? { candidates: 0, bestScore: 0 },
    ppr: baseStats?.ppr ?? { candidates: 0, bestScore: 0 },
    fusedCandidates: baseStats?.fusedCandidates ?? baseItemsSource.length,
    returned: finalItems.length,
    abstained: statsAbstained,
    elapsedMs: baseStats?.elapsedMs ?? 0,
    usedTokens,
    sufficiency: finalPackedDiagnostic,
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    ...(finalDefaultDiagnostic !== undefined
      ? { defaultSufficiency: finalDefaultDiagnostic }
      : {}),
  };

  const {
    status: _baseStatus,
    items: _baseItems,
    watchDeltas: baseWatchDeltas,
    fencedContext: _baseFencedContext,
    stats: _baseStats,
    abstentionReason: _baseAbstentionReason,
    explanation: _baseExplanation,
    defaultSufficiency: _baseDefaultSufficiency,
    clarificationNeeded: _baseClarificationNeeded,
    ...responseRest
  } = baseResponse ?? {};

  return {
    ...responseRest,
    status: abstained ? "nothing_known" : "ok",
    items: finalItems,
    watchDeltas: input.watchDeltas ?? baseWatchDeltas ?? [],
    fencedContext,
    ...(abstained && abstentionReason !== undefined
      ? { abstentionReason }
      : {}),
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    ...(emittedExplanation !== undefined
      ? { explanation: emittedExplanation }
      : {}),
    ...(finalDefaultDiagnostic !== undefined
      ? { defaultSufficiency: finalDefaultDiagnostic }
      : {}),
    stats,
    instruction: false,
    ...(packingOmissions.length > 0
      ? {
          packing: {
            schema: "cortex/recall-packing@1" as const,
            tokenizer: PINNED_AGENT_TOKENIZER_ID,
            budgetTokens: maxTokens,
            usedTokens: measureCombinedAgentVisibleTokens({
              fence: fencedContext,
              items: finalItems,
              livingBlocks: baseLivingBlocksForFit,
              watchDeltas: baseWatchDeltasForFit,
              explanation: emittedExplanation,
              includeAlternatives: true,
            }),
            fenceTokens: usedTokens,
            omissions: packingOmissions.map((entry) => ({
              kind: entry.conflict ? "conflict_group" : "decisive_group",
              ids: [entry.id],
              reason: "budget_insufficient_omitted",
              ...(entry.conflict
                ? { missingFacet: "conflict_counter_side" }
                : input.requiredFacets?.[0] !== undefined
                  ? { missingFacet: `missing_facet:${input.requiredFacets[0]}` }
                  : { missingFacet: "budget_insufficient" }),
              requiredTokens: measureCombinedAgentVisibleTokens({
                fence: renderFencedRecallContext(finalItems),
                items: finalItems,
                livingBlocks: baseLivingBlocksForFit,
                watchDeltas: baseWatchDeltasForFit,
                explanation: emittedExplanation,
                includeAlternatives: true,
              }),
              remainingTokens: maxTokens,
            })),
          },
        }
      : {}),
  };
  };

  const measureFinalizedCombined = (response: RecallResponse): number =>
    measureCombinedAgentVisibleTokens({
      fence: response.fencedContext,
      items: response.items,
      livingBlocks: baseLivingBlocksForFit,
      watchDeltas: baseWatchDeltasForFit,
      explanation: response.explanation,
      includeAlternatives: true,
    });
  const runFinalizeMode = (emitMode: "full" | "minimal" | "none") => {
    let explanationForFit: unknown =
      emitMode === "full" ? baseResponse?.explanation : undefined;
    let finalized = buildFinalized(explanationForFit, emitMode);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const combinedTokens = measureFinalizedCombined(finalized);
      if (combinedTokens <= maxTokens) break;
      const nextExplanationForFit =
        emitMode === "full" || emitMode === "minimal"
          ? finalized.explanation
          : undefined;
      if (
        nextExplanationForFit === undefined ||
        JSON.stringify(nextExplanationForFit) ===
          JSON.stringify(explanationForFit)
      ) {
        break;
      }
      explanationForFit = nextExplanationForFit;
      finalized = buildFinalized(explanationForFit, emitMode);
    }
    return {
      finalized,
      combined: measureFinalizedCombined(finalized),
    };
  };
  const chosen = selectLazyExplanationMode(
    (mode) => runFinalizeMode(mode),
    {
      maxTokens,
      view: (candidate) => ({
        combinedTokens: candidate.combined,
        keptCount: candidate.finalized.items.length,
        trimmedCount: 0,
      }),
      trigger: (fullView) => {
        if (fullView.combinedTokens > maxTokens) return "over_budget";
        if (
          fullView.keptCount === 0 &&
          input.requiredFacets === undefined &&
          baseResponse?.explanation !== undefined
        ) {
          return "empty";
        }
        return undefined;
      },
      allEmptyPrefersMinimal: true,
    },
  );
  return chosen.finalized;
}

/**
 * Apply one QFSR decision to an already normalized recall response so route,
 * status, items, fence, statistics, clarification and explanation stay
 * synchronized across every engine finalize route.
 */
export function applyQfsrDecisionToRecallResponse(
  response: RecallResponse,
  decision: QfsrDecision,
  clarificationNeeded?: AmbiguousQueryClarification,
): RecallResponse {
  const existingExplanation: RecallExplanation = response.explanation ?? {};
  const existingSufficiency = existingExplanation.sufficiency;
  const existingDefault =
    response.defaultSufficiency ?? existingExplanation.defaultSufficiency;
  const shouldClearItems =
    decision.route === "clarify" ||
    (decision.conflictUnderpacked && decision.route !== "conflict") ||
    (decision.route === "abstain" && response.status === "ok");
  if (!shouldClearItems) {
    const explanation: RecallExplanation = {
      ...existingExplanation,
      qfsrDecision: decision,
      ...(clarificationNeeded !== undefined
        ? { clarificationNeeded }
        : {}),
    };
    const stats: RecallStats = {
      ...response.stats,
      ...(clarificationNeeded !== undefined
        ? { clarificationNeeded }
        : {}),
    };
    return {
      ...response,
      ...(clarificationNeeded !== undefined
        ? { clarificationNeeded }
        : {}),
      explanation,
      stats,
    };
  }
  const items: RecallItem[] = [];
  const fencedContext = "";
  const reasonCode =
    decision.route === "clarify"
      ? "ambiguous_query"
      : decision.conflictUnderpacked
        ? "conflict_underpacked"
        : decision.abstentionReason ?? "insufficient_premise_support";
  const sufficiency: PackedSufficiencyDiagnostic = {
    ...(existingSufficiency ?? {
      rule: "packed_sufficiency" as const,
      applied: true,
      crossLingual: false,
      conflictVisible: decision.route === "conflict",
      anchorsFound: 0,
      anchorsMatched: 0,
      propertyTerms: 0,
      propertyTermsMatched: 0,
    }),
    outcome: reasonCode === "conflict_underpacked" ? "abstained" : "insufficient",
    reason: isSufficiencyReason(reasonCode)
      ? reasonCode
      : "insufficient_premise_support",
    itemCount: items.length,
  };
  const defaultSufficiency =
    existingDefault !== undefined
      ? { ...existingDefault, itemCount: items.length }
      : undefined;
  const explanation: RecallExplanation = {
    ...existingExplanation,
    sufficiency,
    qfsrDecision: decision,
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    ...(defaultSufficiency !== undefined ? { defaultSufficiency } : {}),
  };
  const stats: RecallStats = {
    ...response.stats,
    returned: items.length,
    abstained: true,
    usedTokens: 0,
    sufficiency,
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    ...(defaultSufficiency !== undefined ? { defaultSufficiency } : {}),
  };
  const abstentionReason =
    decision.route === "clarify"
      ? "ambiguous_query"
      : decision.conflictUnderpacked
        ? "conflict_underpacked"
        : decision.abstentionReason ??
          response.abstentionReason ??
          "insufficient_premise_support";
  return {
    ...response,
    status: "nothing_known",
    items,
    ...(Array.isArray(response.scopeFacets) ? { scopeFacets: [] } : {}),
    fencedContext,
    abstentionReason,
    ...(clarificationNeeded !== undefined
      ? { clarificationNeeded }
      : {}),
    explanation,
    ...(defaultSufficiency !== undefined ? { defaultSufficiency } : {}),
    stats,
    instruction: false,
  };
}
