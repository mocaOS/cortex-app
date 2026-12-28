/**
 * Unified recall-response finalizer across every ordinary and exceptional
 * recall route.
 *
 * `finalizeAnyRecallResponse()` accepts the response produced by any route and
 * derives one authoritative, synchronized `RecallResponse` from a single kept
 * item prefix. `verifyFinalizedResponseConsistency()` checks the eight
 * cross-field invariants and returns a structured audit.
 */

import { estimateTokensCount } from "./excerpt.ts";
import { computeScopeFacets } from "./multi-scope.ts";
import { formatNeighborContextLines } from "./neighbor-passages.ts";
import {
  RECALL_DATA_FENCE_CLOSE,
  RECALL_DATA_FENCE_OPEN,
  applyQfsrDecisionToRecallResponse,
  evaluateQuestionConditionedSufficiencyForRecall,
} from "./p63-recall-finalizer.ts";
import type { AmbiguousQueryClarification } from "./p68-grounded-packet.ts";
import type { QfsrDecision } from "./p76-qfsr-router.ts";
import type { PackedSufficiencyDiagnostic } from "./sufficiency.ts";
import type {
  RecallExplanation,
  RecallItem,
  RecallResponse,
  RecallStats,
} from "./types.ts";

export const P74_UNIFIED_FINALIZER_SCHEMA =
  "cortex/p74-unified-finalizer@1" as const;

export type FinalizerRouteKind =
  | "single_scope"
  | "multi_scope"
  | "evidence_only"
  | "fast_fallback"
  | "escalated"
  | "resolution"
  | "degraded"
  | "empty";

export interface FinalizerConsistencyIssue {
  code:
    | "status_items_mismatch"
    | "fence_missing_item"
    | "fence_nonempty_on_empty"
    | "stats_returned_mismatch"
    | "abstained_flag_mismatch"
    | "instruction_flag_invalid"
    | "conflict_dropped"
    | "budget_exceeded";
  detail: string;
}

export interface UnifiedFinalizerAudit {
  schema: typeof P74_UNIFIED_FINALIZER_SCHEMA;
  route: FinalizerRouteKind;
  ok: boolean;
  issues: FinalizerConsistencyIssue[];
  itemCount: number;
  fencedBytes: number;
}

export interface FinalizeAnyRecallOptions {
  route: FinalizerRouteKind;
  maxTokens: number;
  transportOverheadTokens?: number;
  multiScope?: boolean;
  /** Preserve existing `source=` attributes on evidence fence lines. */
  preserveSourceAttributes?: boolean;
  /**
   * When true, trim the longest kept item content tails to fit the exact
   * fence budget before dropping a tail item.
   */
  trimItemContentToBudget?: boolean;
  /** Optional temporal clocks forwarded to bitemporal facet selection. */
  asOfValidMs?: number;
  asOfRecordedMs?: number;
  /** Optional caller-supplied facet requirements for QFSR evaluation. */
  requiredFacets?: readonly string[];
  hiddenSubjects?: readonly string[];
  requestedSubject?: string;
  requiresAuthority?: boolean;
}

const UTF8_ENCODER = new TextEncoder();
const DEFAULT_RECALL_K = 8;

/** Strip fence-breaking characters from an attribute value. */
function sanitizeFenceAttribute(value: string): string {
  return String(value ?? "")
    .replace(/[\r\n\]]/gu, " ")
    .trim();
}

/** Normalize a requested k to a finite integer inside [1, 100]. */
function normalizeK(k: unknown): number {
  if (typeof k !== "number" || !Number.isFinite(k)) return DEFAULT_RECALL_K;
  return Math.max(1, Math.min(100, Math.floor(k)));
}

/** Render one recall item line inside the canonical data fence. */
function renderItemLine(
  item: RecallItem,
  multiScope: boolean,
  preserveSourceAttributes: boolean,
): string {
  const scope = multiScope
    ? ` scope=${sanitizeFenceAttribute(item.scopeId)}`
    : "";
  if (item.type === "evidence") {
    const trust = item.integrity ?? "untrusted_external";
    const source =
      preserveSourceAttributes && item.sourceUri
        ? ` source=${sanitizeFenceAttribute(item.sourceUri)}`
        : "";
    return `[evidence ${item.id}${scope} trust=${trust}${source}] ${item.content}`;
  }
  const standing = item.standing ?? "proposed";
  return `[belief ${item.id}${scope} standing=${standing}] ${item.content}`;
}

function itemNeighborLines(
  item: RecallItem,
  multiScope: boolean,
  rawNeighborLines: ReadonlyMap<string, string[]>,
): string[] {
  const raw = rawNeighborLines.get(item.id);
  if (raw !== undefined && raw.length > 0) return raw;
  if (Array.isArray(item.neighbors) && item.neighbors.length > 0) {
    return formatNeighborContextLines(item, { multiScopeStyle: multiScope });
  }
  return [];
}

/**
 * Render the authoritative fenced context. An empty item list renders the
 * empty string (never a stale or wrapper-only fence).
 */
function renderAuthoritativeFence(
  items: readonly RecallItem[],
  multiScope: boolean,
  preserveSourceAttributes = false,
  rawNeighborLines: ReadonlyMap<string, string[]> = new Map(),
): string {
  if (items.length === 0) return "";
  const lines = items.map((item) =>
    renderItemLine(item, multiScope, preserveSourceAttributes),
  );
  for (const item of items) {
    const neighborLines = itemNeighborLines(item, multiScope, rawNeighborLines);
    if (neighborLines.length > 0) lines.push(...neighborLines);
  }
  return `${RECALL_DATA_FENCE_OPEN}\n${lines.join("\n")}\n${RECALL_DATA_FENCE_CLOSE}`;
}

function extractNeighborLines(fence: string): Map<string, string[]> {
  const byParent = new Map<string, string[]>();
  if (typeof fence !== "string" || !fence.includes("[neighbor_context ")) {
    return byParent;
  }
  let currentParent: string | undefined;
  let currentLines: string[] = [];
  const flush = (): void => {
    if (currentParent === undefined) return;
    const list = byParent.get(currentParent) ?? [];
    list.push(currentLines.join("\n"));
    byParent.set(currentParent, list);
    currentParent = undefined;
    currentLines = [];
  };
  for (const line of fence.split(/\r?\n/u)) {
    if (line.startsWith("[neighbor_context ")) {
      flush();
      const match = /^\[neighbor_context\s+\S+\s+of=([^\s\]]+)/u.exec(line);
      if (match !== null) {
        currentParent = match[1]!;
        currentLines = [line];
      }
      continue;
    }
    if (
      currentParent !== undefined &&
      !line.startsWith("[neighbor_context ") &&
      !line.startsWith("[evidence ") &&
      !line.startsWith("[belief ") &&
      line !== RECALL_DATA_FENCE_CLOSE &&
      !line.startsWith("<cortex_data_only")
    ) {
      currentLines.push(line);
      continue;
    }
    flush();
  }
  flush();
  return byParent;
}

/** Exact delivered-context token count; empty context costs zero tokens. */
function countFenceTokens(fencedContext: string): number {
  if (typeof fencedContext !== "string" || fencedContext.length === 0) {
    return 0;
  }
  return estimateTokensCount(fencedContext);
}

function itemIsContested(item: RecallItem): boolean {
  if (item.standing === "contested") return true;
  const alternatives = (item as { contestedAlternatives?: unknown })
    .contestedAlternatives;
  return Array.isArray(alternatives) && alternatives.length > 0;
}

function itemHasIntactConflict(item: RecallItem): boolean {
  const alternatives = (item as { contestedAlternatives?: unknown })
    .contestedAlternatives;
  return Array.isArray(alternatives) && alternatives.length > 0;
}

function baseFenceHasScopeMarker(fence: string): boolean {
  return /\[(?:evidence|belief)\s+\S+[^\]]*\sscope=/u.test(fence);
}

function isBodylessEmptyFence(fence: string): boolean {
  if (fence.length === 0) return true;
  let body = fence;
  const openIndex = body.indexOf(RECALL_DATA_FENCE_OPEN);
  if (openIndex >= 0) {
    body = body.slice(openIndex + RECALL_DATA_FENCE_OPEN.length);
  }
  const closeIndex = body.lastIndexOf(RECALL_DATA_FENCE_CLOSE);
  if (closeIndex >= 0) body = body.slice(0, closeIndex);
  return body.trim().length === 0;
}

function sameSuffiency(a: PackedSufficiencyDiagnostic, b: PackedSufficiencyDiagnostic): boolean {
  return (
    a.itemCount === b.itemCount &&
    a.outcome === b.outcome &&
    a.conflictVisible === b.conflictVisible &&
    a.applied === b.applied &&
    a.reason === b.reason
  );
}

/**
 * Verify the invariants that make a finalized recall response self-consistent.
 */
export function verifyFinalizedResponseConsistency(
  response: RecallResponse,
  options?: { route?: FinalizerRouteKind; maxTokens?: number },
): UnifiedFinalizerAudit {
  const route: FinalizerRouteKind = options?.route ?? "single_scope";
  const issues: FinalizerConsistencyIssue[] = [];
  const items = Array.isArray(response?.items)
    ? response.items
    : ([] as RecallItem[]);
  const itemCount = items.length;
  const fence =
    typeof response?.fencedContext === "string" ? response.fencedContext : "";
  const stats = response?.stats as RecallStats | undefined;
  const explanation = response?.explanation as RecallExplanation | undefined;

  // Duplicate item identities (`${type}:${id}`) are not authoritative.
  const seenIdentity = new Set<string>();
  for (const item of items) {
    const identity = `${String(item?.type ?? "")}:${String(item?.id ?? "")}`;
    if (seenIdentity.has(identity)) {
      issues.push({
        code: "status_items_mismatch",
        detail: `duplicate item identity ${identity}`,
      });
    }
    seenIdentity.add(identity);
  }

  // 1. status / items agreement (partial-support preservation is allowed).
  const rawStatus = String(
    (response as { status?: unknown } | undefined)?.status ?? "",
  );
  if (itemCount === 0) {
    if (rawStatus !== "nothing_known") {
      issues.push({
        code: "status_items_mismatch",
        detail: `expected status "nothing_known" for an empty item list, got "${rawStatus}"`,
      });
    }
  } else {
    const expSuff = explanation?.sufficiency;
    const statSuff = stats?.sufficiency;
    const partialSupportOk =
      rawStatus === "nothing_known" &&
      stats?.abstained === false &&
      (expSuff?.outcome === "insufficient" ||
        statSuff?.outcome === "insufficient") &&
      typeof (response as { abstentionReason?: unknown }).abstentionReason ===
        "string" &&
      String((response as { abstentionReason?: unknown }).abstentionReason)
        .length > 0;
    if (rawStatus !== "ok" && rawStatus !== "partial" && !partialSupportOk) {
      issues.push({
        code: "status_items_mismatch",
        detail: `expected status "ok" or "partial" for ${itemCount} items, got "${rawStatus}"`,
      });
    }
  }

  // 2/3. Fence / items agreement.
  if (itemCount === 0) {
    if (!isBodylessEmptyFence(fence)) {
      issues.push({
        code: "fence_nonempty_on_empty",
        detail: `expected body-less empty fencedContext for an empty item list, got ${fence.length} characters`,
      });
    }
  } else if (fence.length === 0) {
    issues.push({
      code: "fence_missing_item",
      detail: `fencedContext is empty while ${itemCount} items are present`,
    });
  } else {
    if (
      !fence.includes(RECALL_DATA_FENCE_OPEN) ||
      !fence.includes(RECALL_DATA_FENCE_CLOSE)
    ) {
      issues.push({
        code: "fence_missing_item",
        detail: "fencedContext is missing the canonical data fence wrapper",
      });
    }
    const requireScope =
      route === "multi_scope" || baseFenceHasScopeMarker(fence);
    for (const item of items) {
      const missing: string[] = [];
      if (!fence.includes(String(item.id))) missing.push("id");
      if (requireScope && !fence.includes(`scope=${item.scopeId}`)) {
        missing.push("scope");
      }
      if (!fence.includes(String(item.content))) missing.push("content");
      if (Array.isArray(item.neighbors)) {
        for (const neighbor of item.neighbors) {
          const neighborId = String(neighbor?.id ?? "");
          if (
            neighborId.length > 0 &&
            !fence.includes(`[neighbor_context ${neighborId} of=${item.id}`)
          ) {
            missing.push("neighbor");
            break;
          }
        }
      }
      if (missing.length > 0) {
        issues.push({
          code: "fence_missing_item",
          detail: `fencedContext is missing ${missing.join(", ")} for item ${item.id}`,
        });
      }
    }
    const expectedIds = new Set(items.map((item) => String(item.id)));
    for (const line of fence.split(/\r?\n/u)) {
      const match = /^\[(?:evidence|belief)\s+([^\s\]]+)/u.exec(line);
      if (match === null) continue;
      if (!expectedIds.has(match[1]!)) {
        issues.push({
          code: "fence_missing_item",
          detail: `fencedContext contains stale item line for ${match[1]}`,
        });
      }
    }
  }

  // 4. stats.returned agreement and normalized k window.
  if (stats?.returned !== itemCount) {
    issues.push({
      code: "stats_returned_mismatch",
      detail: `stats.returned=${String(stats?.returned)} does not match item count ${itemCount}`,
    });
  }
  if (
    stats !== undefined &&
    (typeof stats.k !== "number" ||
      !Number.isFinite(stats.k) ||
      !Number.isInteger(stats.k) ||
      stats.k < 1 ||
      stats.k > 100)
  ) {
    issues.push({
      code: "stats_returned_mismatch",
      detail: `stats.k=${String(stats.k)} is not a normalized integer in [1, 100]`,
    });
  }
  if (stats !== undefined && itemCount > stats.k) {
    issues.push({
      code: "stats_returned_mismatch",
      detail: `item count ${itemCount} exceeds stats.k=${String(stats.k)}`,
    });
  }
  const deliveredTokens = countFenceTokens(fence);
  if (
    stats !== undefined &&
    typeof stats.usedTokens === "number" &&
    Number.isFinite(stats.usedTokens) &&
    stats.usedTokens !== deliveredTokens
  ) {
    issues.push({
      code: "stats_returned_mismatch",
      detail: `stats.usedTokens=${stats.usedTokens} does not match exact fenced-context token count ${deliveredTokens}`,
    });
  }

  // 5. stats.abstained agreement.
  const expectedAbstained = itemCount === 0;
  if (stats?.abstained !== expectedAbstained) {
    issues.push({
      code: "abstained_flag_mismatch",
      detail: `stats.abstained=${String(stats?.abstained)} does not match expected ${String(expectedAbstained)}`,
    });
  }

  // 6. instruction: false on the response and on every item.
  if ((response as { instruction?: unknown } | undefined)?.instruction !== false) {
    issues.push({
      code: "instruction_flag_invalid",
      detail: `response.instruction must be false, got ${String((response as { instruction?: unknown } | undefined)?.instruction)}`,
    });
  }
  for (const item of items) {
    if ((item as { instruction?: unknown }).instruction !== false) {
      issues.push({
        code: "instruction_flag_invalid",
        detail: `item ${item.id} instruction must be false, got ${String((item as { instruction?: unknown }).instruction)}`,
      });
    }
  }

  // 7. contested items must retain their alternatives.
  for (const item of items) {
    const isContested = item.standing === "contested";
    const alternatives = (item as { contestedAlternatives?: unknown })
      .contestedAlternatives;
    const intact = itemHasIntactConflict(item);
    if (isContested && !intact) {
      issues.push({
        code: "conflict_dropped",
        detail: `contested item ${item.id} is missing contestedAlternatives`,
      });
    } else if (alternatives !== undefined && !intact) {
      issues.push({
        code: "conflict_dropped",
        detail: `item ${item.id} has empty or invalid contestedAlternatives`,
      });
    }
  }
  const anyContested = items.some(itemIsContested);
  const expSuff = explanation?.sufficiency;
  const statSuff = stats?.sufficiency;
  if (
    anyContested &&
    ((expSuff !== undefined && expSuff.conflictVisible === false) ||
      (statSuff !== undefined && statSuff.conflictVisible === false))
  ) {
    issues.push({
      code: "conflict_dropped",
      detail: "conflictVisible is false despite a surviving contested item",
    });
  }

  // Sufficiency diagnostics must agree with the final item count and each other.
  for (const diagnostic of [expSuff, statSuff]) {
    if (diagnostic === undefined) continue;
    if (diagnostic.itemCount !== itemCount) {
      issues.push({
        code: "status_items_mismatch",
        detail: `sufficiency.itemCount=${diagnostic.itemCount} does not match item count ${itemCount}`,
      });
    }
  }
  if (
    expSuff !== undefined &&
    statSuff !== undefined &&
    !sameSuffiency(expSuff, statSuff)
  ) {
    issues.push({
      code: "status_items_mismatch",
      detail: "explanation.sufficiency and stats.sufficiency disagree",
    });
  }
  if (rawStatus === "ok" && itemCount > 0) {
    for (const diagnostic of [expSuff, statSuff]) {
      if (diagnostic !== undefined && diagnostic.outcome !== "sufficient") {
        issues.push({
          code: "status_items_mismatch",
          detail: `sufficiency.outcome="${diagnostic.outcome}" contradicts status "ok"`,
        });
      }
    }
  }

  // defaultSufficiency must be synchronized across response, explanation and stats.
  const topDefault = response?.defaultSufficiency;
  const expDefault = explanation?.defaultSufficiency;
  const statDefault = stats?.defaultSufficiency;
  const defaultPresent =
    topDefault !== undefined ||
    expDefault !== undefined ||
    statDefault !== undefined;
  if (defaultPresent) {
    if (
      topDefault === undefined ||
      expDefault === undefined ||
      statDefault === undefined
    ) {
      issues.push({
        code: "status_items_mismatch",
        detail: "defaultSufficiency must be present on response, explanation and stats",
      });
    }
    for (const diagnostic of [topDefault, expDefault, statDefault]) {
      if (diagnostic !== undefined && diagnostic.itemCount !== itemCount) {
        issues.push({
          code: "status_items_mismatch",
          detail: `defaultSufficiency.itemCount=${diagnostic.itemCount} does not match item count ${itemCount}`,
        });
      }
    }
  }

  if (route === "multi_scope") {
    const expectedFacets = computeScopeFacets(items);
    const actualFacets = Array.isArray(response?.scopeFacets)
      ? response.scopeFacets
      : undefined;
    if (
      actualFacets === undefined ||
      JSON.stringify(
        actualFacets.map((facet) => ({
          scopeId: facet.scopeId,
          count: facet.count,
        })),
      ) !==
        JSON.stringify(
          expectedFacets.map((facet) => ({
            scopeId: facet.scopeId,
            count: facet.count,
          })),
        )
    ) {
      issues.push({
        code: "status_items_mismatch",
        detail: "scopeFacets does not match the final item list",
      });
    }
  }

  // 8. Delivered context must respect the supplied token budget.
  if (
    typeof options?.maxTokens === "number" &&
    Number.isFinite(options.maxTokens)
  ) {
    const maxTokens = Math.max(0, options.maxTokens);
    const deliveredTokens = countFenceTokens(fence);
    if (deliveredTokens > maxTokens) {
      issues.push({
        code: "budget_exceeded",
        detail: `fencedContext uses ${deliveredTokens} tokens, exceeding budget ${maxTokens}`,
      });
    }
    if (
      typeof stats?.usedTokens === "number" &&
      Number.isFinite(stats.usedTokens) &&
      stats.usedTokens > maxTokens
    ) {
      issues.push({
        code: "budget_exceeded",
        detail: `stats.usedTokens=${stats.usedTokens} exceeds budget ${maxTokens}`,
      });
    }
  }

  const fencedBytes = UTF8_ENCODER.encode(fence).length;
  return {
    schema: P74_UNIFIED_FINALIZER_SCHEMA,
    route,
    ok: issues.length === 0,
    issues,
    itemCount,
    fencedBytes,
  };
}

interface VerifiedQuoteSpan {
  start: number;
  end: number;
}

/**
 * Verbatim spans of already-verified citation quotes that occur inside the
 * delivered content. Reads only existing item proof fields and never creates a
 * synthetic quote.
 */
function verifiedCitationSpans(
  item: RecallItem,
  content: string,
): VerifiedQuoteSpan[] {
  const citations = Array.isArray(item.citations) ? item.citations : [];
  const spans: VerifiedQuoteSpan[] = [];
  for (const citation of citations) {
    if (citation === null || typeof citation !== "object") continue;
    if (
      citation.quoteStatus !== undefined &&
      citation.quoteStatus !== "verified"
    ) {
      continue;
    }
    if (typeof citation.quote !== "string") continue;
    if (citation.quote.trim().length === 0) continue;
    let quote = citation.quote;
    let start = content.indexOf(quote);
    if (start < 0) {
      quote = quote.trim();
      start = content.indexOf(quote);
    }
    if (start < 0 || quote.length === 0) continue;
    spans.push({ start, end: start + quote.length });
  }
  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  // Merge overlapping/nested verified spans so firstStart/lastEnd always
  // cover the true minimum and maximum protected offsets (outer quotes that
  // wrap inner quotes must never leave a sliceable hole).
  const merged: VerifiedQuoteSpan[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
function splitsSurrogatePair(content: string, index: number): boolean {
  return (
    index > 0 &&
    index < content.length &&
    isHighSurrogate(content.charCodeAt(index - 1)) &&
    isLowSurrogate(content.charCodeAt(index))
  );
}
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isHighSurrogate(code)) {
      if (index + 1 >= text.length || !isLowSurrogate(text.charCodeAt(index + 1))) {
        return true;
      }
      index += 1;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}
/** End boundary moved left when it splits a surrogate pair. */
function safeEndBoundary(content: string, end: number): number {
  const clamped = Math.max(0, Math.min(content.length, Math.trunc(end)));
  return splitsSurrogatePair(content, clamped) ? clamped - 1 : clamped;
}
/** Start boundary moved right when it splits a surrogate pair. */
function safeStartBoundary(content: string, start: number): number {
  const clamped = Math.max(0, Math.min(content.length, Math.trunc(start)));
  return splitsSurrogatePair(content, clamped) ? clamped + 1 : clamped;
}
/** Slice a protected span, expanding one code unit outward if needed. */
function sliceProtectedRange(content: string, start: number, end: number): string | null {
  let safeStart = Math.max(0, Math.min(content.length, Math.trunc(start)));
  let safeEnd = Math.max(0, Math.min(content.length, Math.trunc(end)));
  if (splitsSurrogatePair(content, safeStart)) safeStart -= 1;
  if (splitsSurrogatePair(content, safeEnd)) safeEnd += 1;
  if (safeStart > safeEnd) return null;
  const candidate = content.slice(safeStart, safeEnd);
  return hasLoneSurrogate(candidate) ? null : candidate;
}

/**
 * Shrink content to at most `targetLength` characters without cutting a
 * verified citation quote or splitting UTF-16 surrogate pairs. Returns null
 * when no valid trimmed representation exists (withhold the whole item).
 * Trims tail then head around merged protected spans.
 */
function trimContentPreservingQuotes(
  item: RecallItem,
  content: string,
  targetLength: number,
): string | null {
  const spans = verifiedCitationSpans(item, content);
  if (spans.length === 0) {
    if (!Number.isFinite(targetLength)) return hasLoneSurrogate(content) ? null : content;
    const limit = Math.max(0, Math.min(content.length, Math.trunc(targetLength)));
    if (limit >= content.length) return hasLoneSurrogate(content) ? null : content;
    const candidate = content.slice(0, safeEndBoundary(content, limit));
    return hasLoneSurrogate(candidate) ? null : candidate;
  }
  const firstStart = spans[0]!.start;
  const lastEnd = spans[spans.length - 1]!.end;
  const minimumLength = lastEnd - firstStart;
  if (!Number.isFinite(targetLength) || targetLength <= minimumLength) {
    const protectedSlice = sliceProtectedRange(content, firstStart, lastEnd);
    if (protectedSlice === null) return null;
    return protectedSlice;
  }
  const clampedTarget = Math.min(content.length, Math.max(0, Math.trunc(targetLength)));
  if (clampedTarget >= content.length) return hasLoneSurrogate(content) ? null : content;
  let start = 0;
  let end = content.length;
  let remove = content.length - clampedTarget;
  const trimTail = Math.min(end - lastEnd, remove);
  end -= trimTail;
  remove -= trimTail;
  if (remove > 0) {
    start += Math.min(firstStart - start, remove);
  }
  // Snap both cut points to UTF-16 scalar boundaries without crossing the
  // protected verified span window.
  const snappedStart = safeStartBoundary(content, start);
  start = snappedStart <= firstStart ? snappedStart : firstStart;
  if (splitsSurrogatePair(content, start)) start -= 1;
  const snappedEnd = safeEndBoundary(content, end);
  end = snappedEnd >= lastEnd ? snappedEnd : lastEnd;
  if (splitsSurrogatePair(content, end)) end += 1;
  if (start > end) return null;
  for (const span of spans) {
    if (span.start < start || span.end > end) return null;
  }
  const candidate = content.slice(start, end);
  return hasLoneSurrogate(candidate) ? null : candidate;
}

/**
 * Finalize a recall response from any route into the single authoritative
 * synchronized shape.
 */
export function finalizeAnyRecallResponse(
  response: RecallResponse,
  options: FinalizeAnyRecallOptions,
): { response: RecallResponse; audit: UnifiedFinalizerAudit } {
  const rawSourceItems = Array.isArray(response?.items) ? response.items : [];
  const sourceItems =
    options.route === "evidence_only"
      ? rawSourceItems.filter((item) => item?.type !== "belief")
      : rawSourceItems;
  const multiScope =
    options.multiScope ??
    (options.route === "multi_scope" || options.route === "resolution");
  const preserveSourceAttributes =
    options.preserveSourceAttributes === true ||
    ((options.route === "multi_scope" || options.route === "resolution") &&
      options.preserveSourceAttributes !== false);
  const rawMaxTokens = Number.isFinite(options.maxTokens) ? options.maxTokens : 0;
  const rawOverhead =
    typeof options.transportOverheadTokens === "number" &&
    Number.isFinite(options.transportOverheadTokens)
      ? options.transportOverheadTokens
      : 0;
  const effectiveBudget = Math.max(0, rawMaxTokens - rawOverhead);
  const baseStats = response?.stats ?? ({} as RecallStats);
  const normalizedK = normalizeK(baseStats.k);
  const rawNeighborLines = extractNeighborLines(
    typeof response?.fencedContext === "string"
      ? response.fencedContext
      : "",
  );

  const kept: RecallItem[] = [];
  const seenIdentities = new Set<string>();
  for (const sourceItem of sourceItems) {
    if (sourceItem === null || typeof sourceItem !== "object") continue;
    const identity = `${String(sourceItem.type)}:${String(sourceItem.id)}`;
    if (seenIdentities.has(identity)) continue;
    if (kept.length >= normalizedK) break;
    const normalized: RecallItem = {
      ...sourceItem,
      instruction: false,
    };
    let candidate = [...kept, normalized];
    let candidateFence = renderAuthoritativeFence(
      candidate,
      multiScope,
      preserveSourceAttributes,
      rawNeighborLines,
    );
    if (
      countFenceTokens(candidateFence) > effectiveBudget &&
      options.trimItemContentToBudget === true
    ) {
      // Trim longest content tails first so the exact fence fits and earlier
      // items survive intact as far as possible.
      let guarded = 0;
      while (
        countFenceTokens(candidateFence) > effectiveBudget &&
        guarded < 64
      ) {
        guarded += 1;
        let longestIndex = -1;
        let longestLength = 0;
        for (let index = 0; index < candidate.length; index += 1) {
          const item = candidate[index]!;
          const content = String(item.content ?? "");
          const spans = verifiedCitationSpans(item, content);
          const minimumLength =
            spans.length > 0
              ? spans[spans.length - 1]!.end - spans[0]!.start
              : 0;
          // Only choose a span whose content can still shrink without cutting
          // a verified citation quote.
          if (content.length > minimumLength && content.length > longestLength) {
            longestLength = content.length;
            longestIndex = index;
          }
        }
        if (longestIndex < 0) break;
        const current = candidate[longestIndex]!;
        const overTokens =
          countFenceTokens(candidateFence) - effectiveBudget;
        const cutChars = Math.min(
          current.content.length,
          Math.max(1, overTokens * 4),
        );
        const nextContent = trimContentPreservingQuotes(
          current,
          current.content,
          current.content.length - cutChars,
        );
        if (nextContent === null || nextContent === current.content) break;
        candidate = candidate.map((item, index) =>
          index === longestIndex ? { ...item, content: nextContent } : item,
        );
        candidateFence = renderAuthoritativeFence(
          candidate,
          multiScope,
          preserveSourceAttributes,
          rawNeighborLines,
        );
      }
      if (countFenceTokens(candidateFence) > effectiveBudget) break;
      kept.splice(0, kept.length, ...candidate);
      seenIdentities.add(identity);
      continue;
    }
    if (countFenceTokens(candidateFence) > effectiveBudget) break;
    seenIdentities.add(identity);
    kept.push(normalized);
  }

  const fencedContext = renderAuthoritativeFence(
    kept,
    multiScope,
    preserveSourceAttributes,
    rawNeighborLines,
  );
  const usedTokens = countFenceTokens(fencedContext);
  const rawStatus = String(
    (response as { status?: unknown } | undefined)?.status ?? "",
  );
  const partialSupport = kept.length > 0 && rawStatus === "nothing_known";
  const finalStatus = (
    kept.length === 0
      ? "nothing_known"
      : partialSupport
        ? "nothing_known"
        : "ok"
  ) as RecallResponse["status"];

  const baseExplanation = (response?.explanation ?? {}) as RecallExplanation;
  const existingSufficiency =
    baseExplanation.sufficiency ?? baseStats.sufficiency;
  const query =
    typeof baseStats.query === "string" ? baseStats.query.trim() : "";
  const conflictVisible = kept.some(itemIsContested);
  const statsWithAbstain = baseStats as RecallStats & {
    abstainReason?: unknown;
  };
  const existingAbstentionReason =
    typeof response?.abstentionReason === "string" &&
    response.abstentionReason.length > 0
      ? response.abstentionReason
      : typeof statsWithAbstain.abstainReason === "string" &&
          statsWithAbstain.abstainReason.length > 0
        ? statsWithAbstain.abstainReason
        : undefined;
  const knownCarriedReason =
    existingAbstentionReason !== undefined &&
    [
      "empty_query",
      "empty_evidence",
      "missing_entity_anchor",
      "near_homonym_mismatch",
      "insufficient_premise_support",
      "ambiguous_query",
      "conflict_underpacked",
      "requested_property",
    ].includes(existingAbstentionReason)
      ? (existingAbstentionReason as PackedSufficiencyDiagnostic["reason"])
      : undefined;

  let applied = true;
  let outcome: PackedSufficiencyDiagnostic["outcome"] = "sufficient";
  let reason: PackedSufficiencyDiagnostic["reason"] | undefined;
  if (query.length === 0) {
    applied = false;
    outcome = "skipped";
    reason = "empty_query";
  } else if (kept.length === 0) {
    applied = existingSufficiency?.applied !== false;
    if (existingSufficiency?.reason !== undefined) {
      outcome = existingSufficiency.outcome ?? "insufficient";
      reason = existingSufficiency.reason;
    } else if (knownCarriedReason !== undefined) {
      outcome =
        knownCarriedReason === "conflict_underpacked"
          ? "abstained"
          : "insufficient";
      reason = knownCarriedReason;
    } else {
      outcome = "insufficient";
      reason = "empty_evidence";
    }
  } else if (partialSupport) {
    applied = true;
    outcome = "insufficient";
    reason =
      existingSufficiency?.reason ??
      (response?.abstentionReason as
        | PackedSufficiencyDiagnostic["reason"]
        | undefined) ??
      "insufficient_premise_support";
  } else if (
    (existingSufficiency?.outcome === "insufficient" ||
      existingSufficiency?.outcome === "abstained") &&
    finalStatus !== "ok"
  ) {
    applied = existingSufficiency.applied === true;
    outcome = "insufficient";
    reason = existingSufficiency.reason ?? "insufficient_premise_support";
  } else {
    applied = true;
    outcome = "sufficient";
    reason = undefined;
  }

  const sufficiency: PackedSufficiencyDiagnostic = {
    ...(existingSufficiency ?? {}),
    rule: "packed_sufficiency",
    applied,
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    crossLingual: existingSufficiency?.crossLingual === true,
    conflictVisible,
    anchorsFound:
      typeof existingSufficiency?.anchorsFound === "number"
        ? existingSufficiency.anchorsFound
        : 0,
    anchorsMatched:
      typeof existingSufficiency?.anchorsMatched === "number"
        ? existingSufficiency.anchorsMatched
        : 0,
    propertyTerms:
      typeof existingSufficiency?.propertyTerms === "number"
        ? existingSufficiency.propertyTerms
        : 0,
    propertyTermsMatched:
      typeof existingSufficiency?.propertyTermsMatched === "number"
        ? existingSufficiency.propertyTermsMatched
        : 0,
    itemCount: kept.length,
  };
  if (reason === undefined) delete sufficiency.reason;

  const baseDefaultSufficiency =
    response?.defaultSufficiency ??
    baseExplanation.defaultSufficiency ??
    baseStats.defaultSufficiency;
  const defaultSufficiency =
    baseDefaultSufficiency !== undefined
      ? {
          ...baseDefaultSufficiency,
          itemCount: kept.length,
          conflictVisible,
        }
      : undefined;

  const existingQfsrDecision = baseExplanation.qfsrDecision;
  let qfsrDecision: QfsrDecision | undefined = existingQfsrDecision;
  let qfsrClarification: AmbiguousQueryClarification | undefined;
  if (qfsrDecision === undefined && response?.explanation !== undefined) {
    const defaultRecord = baseDefaultSufficiency as
      | { outcome?: unknown; reasonCode?: unknown }
      | undefined;
    const defaultAbstainReason =
      defaultRecord?.outcome === "abstain" &&
      typeof defaultRecord.reasonCode === "string"
        ? defaultRecord.reasonCode
        : undefined;
    const existingClarification =
      response?.clarificationNeeded ?? baseExplanation.clarificationNeeded;
    const evaluation = evaluateQuestionConditionedSufficiencyForRecall({
      query,
      items: kept,
      candidatePool: sourceItems,
      conflictVisible:
        kept.some(itemIsContested) &&
        baseExplanation.sufficiency?.conflictVisible !== false,
      abstained: finalStatus === "nothing_known",
      ...(finalStatus === "nothing_known" &&
      (existingAbstentionReason ?? sufficiency.reason) !== undefined
        ? {
            alreadyAbstainedReason:
              existingAbstentionReason ?? sufficiency.reason,
          }
        : {}),
      ...(sufficiency.reason !== undefined
        ? { packedInsufficientReason: sufficiency.reason }
        : {}),
      ...(finalStatus === "nothing_known" && defaultAbstainReason !== undefined
        ? { defaultInsufficientReason: defaultAbstainReason }
        : {}),
      ...(existingClarification !== undefined
        ? { clarificationNeeded: existingClarification }
        : {}),
      ...(options.hiddenSubjects !== undefined
        ? { hiddenSubjects: options.hiddenSubjects }
        : {}),
      ...(options.requiredFacets !== undefined
        ? { requiredFacets: options.requiredFacets }
        : {}),
      ...(options.asOfValidMs !== undefined
        ? { asOfValidMs: options.asOfValidMs }
        : {}),
      ...(options.asOfRecordedMs !== undefined
        ? { asOfRecordedMs: options.asOfRecordedMs }
        : {}),
      ...(options.requestedSubject !== undefined
        ? { requestedSubject: options.requestedSubject }
        : {}),
      ...(options.requiresAuthority !== undefined
        ? { requiresAuthority: options.requiresAuthority }
        : {}),
      entityClarificationsOnly: true,
      maxTokens: effectiveBudget,
    });
    qfsrDecision = evaluation.decision;
    qfsrClarification = evaluation.clarificationNeeded;
  }

  const { defaultSufficiency: _explanationDefault, ...explanationRest } =
    baseExplanation;
  const explanation: RecallExplanation = {
    ...explanationRest,
    sufficiency,
    ...(qfsrDecision !== undefined ? { qfsrDecision } : {}),
    ...(defaultSufficiency !== undefined
      ? { defaultSufficiency }
      : {}),
  };

  const {
    sufficiency: _statsSufficiency,
    defaultSufficiency: _statsDefault,
    ...statsRest
  } = baseStats as RecallStats & {
    sufficiency?: PackedSufficiencyDiagnostic;
    defaultSufficiency?: RecallStats["defaultSufficiency"];
  };
  const stats: RecallStats = {
    ...statsRest,
    k: normalizedK,
    returned: kept.length,
    abstained: kept.length === 0,
    usedTokens,
    sufficiency,
    ...(defaultSufficiency !== undefined ? { defaultSufficiency } : {}),
  };

  let abstentionReason: string | undefined;
  if (finalStatus === "nothing_known") {
    abstentionReason =
      existingAbstentionReason ??
      (sufficiency.reason as string | undefined) ??
      (response?.resolution !== undefined ? "resolution_unknown" : "no_candidates");
  }

  const includeScopeFacets =
    multiScope ||
    options.route === "multi_scope" ||
    response?.scopeFacets !== undefined;

  const {
    abstentionReason: _responseAbstentionReason,
    scopeFacets: _responseScopeFacets,
    ...responseRest
  } = response ?? {};

  const finalizedBase: RecallResponse = {
    ...responseRest,
    status: finalStatus,
    items: kept,
    watchDeltas: Array.isArray(response?.watchDeltas)
      ? response.watchDeltas
      : [],
    fencedContext,
    ...(abstentionReason !== undefined ? { abstentionReason } : {}),
    ...(includeScopeFacets
      ? { scopeFacets: computeScopeFacets(kept) }
      : {}),
    explanation,
    ...(defaultSufficiency !== undefined
      ? { defaultSufficiency }
      : {}),
    stats,
    instruction: false,
  };
  const finalized =
    qfsrDecision !== undefined && existingQfsrDecision === undefined
      ? applyQfsrDecisionToRecallResponse(
          finalizedBase,
          qfsrDecision,
          qfsrClarification,
        )
      : finalizedBase;

  const verifyRoute =
    options.route === "multi_scope" && !multiScope
      ? "single_scope"
      : options.route;
  const verified = verifyFinalizedResponseConsistency(finalized, {
    route: verifyRoute,
    maxTokens: effectiveBudget,
  });
  if (rawOverhead > rawMaxTokens) {
    verified.issues.push({
      code: "budget_exceeded",
      detail: `transport overhead ${rawOverhead} exceeds maxTokens ${rawMaxTokens}`,
    });
    verified.ok = verified.issues.length === 0;
  }
  const audit: UnifiedFinalizerAudit = {
    ...verified,
    route: options.route,
  };
  return { response: finalized, audit };
}
