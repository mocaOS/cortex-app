/**
 * Wave 84 — opt-in lossless sufficiency verification and preference routing.
 *
 * Strictly opt-in (`RecallRequest.sufficiencyVerifier`): when omitted, offline
 * zero-model CPU recall remains byte-for-byte unchanged with zero overhead.
 *
 * Key guarantees:
 *   1. Lossless overlapping windowing covers 100% of every recalled passage so
 *      long multi-turn transcripts never drop decisive turns via fixed prefix
 *      truncation.
 *   2. Query-intent routing separates strict factual/temporal/count lookups
 *      from open-ended personalization/advice prompts so recommendation queries
 *      with relevant history are not falsely demoted to `nothing_known`.
 *   3. Conservative confidence-gated abstention demotes `ok -> nothing_known`
 *      only when the pluggable judge confirms absence across all windows at or
 *      above `minAbstainConfidence` (default 0.75).
 */

import type { RecallItem, RecallResponse } from "./types.ts";

export const P84_SUFFICIENCY_VERIFIER_SCHEMA =
  "cortex/p84-sufficiency-verifier@1" as const;

export type SufficiencyQueryIntent =
  | "open_advice_or_preference"
  | "factual_lookup";

export interface EvidenceWindow {
  itemId: string;
  itemIndex: number;
  windowIndex: number;
  totalWindows: number;
  startOffset: number;
  endOffset: number;
  sourceUri?: string;
  validAt?: number;
  text: string;
}

export interface SufficiencyJudgeVerdict {
  route: "answer" | "clarify" | "abstain";
  /** Confidence in [0, 1]; defaults to 1 when omitted by a binary judge. */
  confidence?: number;
  clarificationQuestion?: string | null;
  reason?: string;
}

export interface OptionalSufficiencyVerifier {
  /**
   * Evaluate all lossless evidence windows for a query in one call (suitable
   * for long-context local/API LLMs or batch verifiers).
   */
  judge?: (input: {
    query: string;
    intent: SufficiencyQueryIntent;
    windows: readonly EvidenceWindow[];
  }) => Promise<SufficiencyJudgeVerdict> | SufficiencyJudgeVerdict;
  /**
   * Optional per-window judge for bounded-context models: aggregated
   * conservatively so if ANY window supports answering, the query is NOT
   * abstained.
   */
  judgeWindow?: (input: {
    query: string;
    intent: SufficiencyQueryIntent;
    window: EvidenceWindow;
  }) => Promise<SufficiencyJudgeVerdict> | SufficiencyJudgeVerdict;
  /** Minimum confidence in [0, 1] required before overriding `ok -> nothing_known`. Default 0.75. */
  minAbstainConfidence?: number;
  /** Maximum top recalled items inspected. Default 5. */
  maxItems?: number;
  /** Characters per lossless overlapping window. Default 6000. */
  windowChars?: number;
  /** Overlap characters between adjacent windows. Default 600. */
  overlapChars?: number;
  /** Preserve open-ended advice/preference queries with visible context instead of strict-emptying. Default true. */
  preserveOpenPreferenceQueries?: boolean;
}

export interface OptionalSufficiencyDiagnostic {
  schema: typeof P84_SUFFICIENCY_VERIFIER_SCHEMA;
  applied: boolean;
  intent: SufficiencyQueryIntent;
  route: "answer" | "clarify" | "abstain";
  abstainOverride: boolean;
  confidence: number;
  itemsInspected: number;
  windowsEvaluated: number;
  losslessCoverage: boolean;
  reason: string;
}

export interface SufficiencyVerificationResult {
  diagnostic: OptionalSufficiencyDiagnostic;
  clarificationQuestion?: string;
}

const OPEN_ADVICE_OR_PREFERENCE_RE =
  /(?:\bany\s+(?:tips|advice|suggestions?|ideas?|recommendations?)\b|\b(?:can|could|would)\s+you\s+(?:recommend|suggest|give\s+me\s+(?:some\s+)?(?:tips|advice|ideas?|suggestions?))\b|\bwhat\s+(?:would|should)\s+(?:i|you)\s+(?:recommend|suggest|try|do|buy|wear|cook|watch|read|visit|get|pick)\b|\bi(?:'m|\s+am|\s+was)\s+(?:thinking|planning|looking|hoping)\s+(?:about|of|to|for)\b[^?]*\b(?:tips|advice|suggestions?|ideas?|recommend|thoughts?)\b|\b(?:tips|advice|ideas|suggestions|recommendations)\s+(?:for|on|about)\b|\bhow\s+can\s+i\s+(?:improve|prepare|plan|organize|make\s+the\s+most)\b)/iu;

/**
 * Pure intent classifier separating open-ended advice/personalization queries
 * from strict factual/temporal/count lookups.
 */
export function classifySufficiencyQueryIntent(
  query: string,
): SufficiencyQueryIntent {
  const trimmed = query.trim();
  if (trimmed.length === 0) return "factual_lookup";
  return OPEN_ADVICE_OR_PREFERENCE_RE.test(trimmed)
    ? "open_advice_or_preference"
    : "factual_lookup";
}

/**
 * Slice up to `maxItems` recalled items into lossless overlapping character
 * windows so 100% of every passage's bytes are covered with zero prefix
 * truncation.
 */
export function buildLosslessEvidenceWindows(
  items: readonly RecallItem[],
  options: {
    maxItems?: number;
    windowChars?: number;
    overlapChars?: number;
  } = {},
): EvidenceWindow[] {
  const maxItems = Math.max(1, Math.floor(options.maxItems ?? 5));
  const windowChars = Math.max(200, Math.floor(options.windowChars ?? 6000));
  const overlapChars = Math.max(
    0,
    Math.min(Math.floor(options.overlapChars ?? 600), Math.floor(windowChars / 2)),
  );
  const step = Math.max(1, windowChars - overlapChars);
  const selected = items.slice(0, maxItems);
  const windows: EvidenceWindow[] = [];

  for (let itemIndex = 0; itemIndex < selected.length; itemIndex += 1) {
    const item = selected[itemIndex]!;
    const content = String(item.content ?? "");
    if (content.length <= windowChars) {
      windows.push({
        itemId: item.id,
        itemIndex,
        windowIndex: 0,
        totalWindows: 1,
        startOffset: 0,
        endOffset: content.length,
        ...(item.sourceUri !== undefined ? { sourceUri: item.sourceUri } : {}),
        ...(item.validAt !== undefined ? { validAt: item.validAt } : {}),
        text: content,
      });
      continue;
    }

    const slices: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < content.length; start += step) {
      const end = Math.min(content.length, start + windowChars);
      slices.push({ start, end });
      if (end >= content.length) break;
    }
    for (let wIdx = 0; wIdx < slices.length; wIdx += 1) {
      const slice = slices[wIdx]!;
      windows.push({
        itemId: item.id,
        itemIndex,
        windowIndex: wIdx,
        totalWindows: slices.length,
        startOffset: slice.start,
        endOffset: slice.end,
        ...(item.sourceUri !== undefined ? { sourceUri: item.sourceUri } : {}),
        ...(item.validAt !== undefined ? { validAt: item.validAt } : {}),
        text: content.slice(slice.start, slice.end),
      });
    }
  }
  return windows;
}

function clampConfidence(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

/**
 * Run opt-in lossless sufficiency verification over packed recall items.
 */
export async function verifyPackedRecallSufficiency(input: {
  query: string;
  items: readonly RecallItem[];
  verifier: OptionalSufficiencyVerifier;
}): Promise<SufficiencyVerificationResult> {
  const { query, items, verifier } = input;
  const intent = classifySufficiencyQueryIntent(query);
  const minAbstainConfidence = clampConfidence(verifier.minAbstainConfidence ?? 0.75);
  const maxItems = Math.max(1, Math.floor(verifier.maxItems ?? 5));
  const inspectedItems = items.slice(0, maxItems);

  if (inspectedItems.length === 0) {
    return {
      diagnostic: {
        schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
        applied: false,
        intent,
        route: "abstain",
        abstainOverride: false,
        confidence: 1,
        itemsInspected: 0,
        windowsEvaluated: 0,
        losslessCoverage: true,
        reason: "already_empty",
      },
    };
  }

  if (
    intent === "open_advice_or_preference" &&
    verifier.preserveOpenPreferenceQueries !== false
  ) {
    return {
      diagnostic: {
        schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
        applied: true,
        intent,
        route: "answer",
        abstainOverride: false,
        confidence: 1,
        itemsInspected: inspectedItems.length,
        windowsEvaluated: 0,
        losslessCoverage: true,
        reason: "open_preference_query_preserved",
      },
    };
  }

  const windows = buildLosslessEvidenceWindows(inspectedItems, {
    maxItems,
    ...(verifier.windowChars !== undefined ? { windowChars: verifier.windowChars } : {}),
    ...(verifier.overlapChars !== undefined ? { overlapChars: verifier.overlapChars } : {}),
  });

  let finalVerdict: SufficiencyJudgeVerdict = { route: "answer", confidence: 1, reason: "no_judge" };
  let evaluatedCount = 0;

  if (typeof verifier.judge === "function") {
    evaluatedCount = windows.length;
    finalVerdict = await verifier.judge({ query, intent, windows });
  } else if (typeof verifier.judgeWindow === "function") {
    let minAbstainConf = 1;
    let clarifyVerdict: SufficiencyJudgeVerdict | undefined;
    let answered = false;
    for (const window of windows) {
      evaluatedCount += 1;
      const verdict = await verifier.judgeWindow({ query, intent, window });
      if (verdict.route === "answer") {
        answered = true;
        finalVerdict = verdict;
        break;
      }
      if (verdict.route === "clarify" && clarifyVerdict === undefined) {
        clarifyVerdict = verdict;
      } else if (verdict.route === "abstain") {
        minAbstainConf = Math.min(minAbstainConf, clampConfidence(verdict.confidence));
      }
    }
    if (!answered) {
      finalVerdict =
        clarifyVerdict ?? {
          route: "abstain",
          confidence: minAbstainConf,
          reason: "all_windows_abstained",
        };
    }
  }

  const confidence = clampConfidence(finalVerdict.confidence);
  const abstainOverride =
    finalVerdict.route === "abstain" && confidence >= minAbstainConfidence;
  const clarifyQuestion =
    finalVerdict.route === "clarify" &&
    typeof finalVerdict.clarificationQuestion === "string" &&
    finalVerdict.clarificationQuestion.trim().length > 0
      ? finalVerdict.clarificationQuestion.trim()
      : undefined;

  return {
    diagnostic: {
      schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
      applied: true,
      intent,
      route: abstainOverride
        ? "abstain"
        : finalVerdict.route === "clarify"
          ? "clarify"
          : "answer",
      abstainOverride,
      confidence,
      itemsInspected: inspectedItems.length,
      windowsEvaluated: evaluatedCount,
      losslessCoverage: true,
      reason:
        abstainOverride
          ? "verified_absence"
          : finalVerdict.route === "abstain"
            ? "below_abstain_confidence"
            : finalVerdict.route === "clarify"
              ? "verified_clarification"
              : "verified_support",
    },
    ...(clarifyQuestion !== undefined ? { clarificationQuestion: clarifyQuestion } : {}),
  };
}

/**
 * Apply an opt-in sufficiency verification result onto a finalized
 * `RecallResponse`, preserving strict-empty semantics when abstaining.
 */
export function applyOptionalSufficiencyVerification(
  response: RecallResponse,
  result: SufficiencyVerificationResult,
): RecallResponse {
  const { diagnostic, clarificationQuestion } = result;
  const baseExplanation = response.explanation ?? {};

  if (diagnostic.abstainOverride && response.status === "ok") {
    return {
      ...response,
      status: "nothing_known",
      items: [],
      ...(Array.isArray(response.scopeFacets) ? { scopeFacets: [] } : {}),
      fencedContext: "",
      abstentionReason: "insufficient_premise_support",
      explanation: {
        ...baseExplanation,
        optionalSufficiencyVerification: diagnostic,
      },
      stats: {
        ...response.stats,
        returned: 0,
        abstained: true,
        usedTokens: 0,
      },
      instruction: false,
    };
  }

  if (diagnostic.route === "clarify" && response.status === "ok") {
    const clarificationNeeded = response.clarificationNeeded ?? {
      ambiguousTerms: clarificationQuestion ? [clarificationQuestion] : ["ambiguous_query"],
      candidateInterpretations: [],
    };
    return {
      ...response,
      status: "nothing_known",
      items: [],
      ...(Array.isArray(response.scopeFacets) ? { scopeFacets: [] } : {}),
      fencedContext: "",
      abstentionReason: "ambiguous_query",
      clarificationNeeded,
      explanation: {
        ...baseExplanation,
        clarificationNeeded,
        optionalSufficiencyVerification: diagnostic,
      },
      stats: {
        ...response.stats,
        returned: 0,
        abstained: true,
        usedTokens: 0,
        clarificationNeeded,
      },
      instruction: false,
    };
  }

  return {
    ...response,
    explanation: {
      ...baseExplanation,
      optionalSufficiencyVerification: diagnostic,
    },
  };
}
