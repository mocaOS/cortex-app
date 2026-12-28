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
 *   4. A shared `AbortSignal`/`deadlineMs` bounds judge calls (before, during
 *      and between calls) and returns an explicit degraded outcome rather than
 *      hanging or falsely abstaining.
 */

import type { RecallItem, RecallResponse } from "./types.ts";

export const P84_SUFFICIENCY_VERIFIER_SCHEMA =
  "cortex/p84-sufficiency-verifier@1" as const;

export type SufficiencyQueryIntent =
  | "open_advice_or_preference"
  | "factual_lookup";

export type SufficiencyRoute =
  | "answer"
  | "clarify"
  | "abstain"
  | "conflict"
  | "degraded";

export type SufficiencyClassification =
  | "supported"
  | "unsupported_absence"
  | "ambiguity_clarification"
  | "conflict"
  | "degraded";

export type SufficiencyDegradationReason = "aborted" | "deadline_exceeded";
export type SufficiencyDegradedStop = "cancelled" | "deadline";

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
  route: "answer" | "clarify" | "abstain" | "conflict";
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
  route: SufficiencyRoute;
  /** Separates support, unsupported absence, ambiguity clarification, conflict and degradation. */
  classification: SufficiencyClassification;
  abstainOverride: boolean;
  confidence: number;
  itemsInspected: number;
  windowsEvaluated: number;
  losslessCoverage: boolean;
  reason: string;
  /** True when deadline or cancellation stopped verification early. */
  degraded: boolean;
  incompleteReason?: SufficiencyDegradationReason;
  /** Client-facing stop label: cancellation => cancelled, deadline => deadline. */
  degradedReason?: SufficiencyDegradedStop;
}

export interface SufficiencyVerificationResult {
  diagnostic: OptionalSufficiencyDiagnostic;
  clarificationQuestion?: string;
  degraded?: boolean;
  incompleteReason?: SufficiencyDegradationReason;
  degradedReason?: SufficiencyDegradedStop;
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

const MAX_JUDGE_TIMER_MS = 2_147_483_647;

type JudgeInvocationOutcome =
  | { kind: "verdict"; verdict: SufficiencyJudgeVerdict }
  | {
      kind: "degraded";
      reason: SufficiencyDegradationReason;
      started: boolean;
    };

interface VerificationBounds {
  check: () => SufficiencyDegradationReason | undefined;
  invoke: (
    call: () => Promise<SufficiencyJudgeVerdict> | SufficiencyJudgeVerdict,
  ) => Promise<JudgeInvocationOutcome>;
}

function createVerificationBounds(options: {
  signal?: AbortSignal;
  deadlineMs?: number;
  nowMs?: () => number;
}): VerificationBounds {
  const nowMs = options.nowMs ?? (() => Date.now());
  const signal = options.signal;
  const rawDeadline = options.deadlineMs;
  const deadlineAt =
    typeof rawDeadline === "number" && Number.isFinite(rawDeadline)
      ? nowMs() + Math.max(0, Math.floor(rawDeadline))
      : undefined;

  const check = (): SufficiencyDegradationReason | undefined => {
    if (signal?.aborted === true) return "aborted";
    if (deadlineAt !== undefined && nowMs() >= deadlineAt) return "deadline_exceeded";
    return undefined;
  };

  const invoke = (
    call: () => Promise<SufficiencyJudgeVerdict> | SufficiencyJudgeVerdict,
  ): Promise<JudgeInvocationOutcome> => {
    const pre = check();
    if (pre !== undefined) {
      return Promise.resolve({ kind: "degraded", reason: pre, started: false });
    }
    if (signal === undefined && deadlineAt === undefined) {
      return Promise.resolve()
        .then(call)
        .then((verdict) => ({ kind: "verdict" as const, verdict }));
    }
    return new Promise<JudgeInvocationOutcome>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: JudgeInvocationOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const onAbort = () => finish({ kind: "degraded", reason: "aborted", started: true });
      function cleanup(): void {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      if (deadlineAt !== undefined) {
        const delay = Math.max(
          0,
          Math.min(MAX_JUDGE_TIMER_MS, deadlineAt - nowMs()),
        );
        if (delay <= 0) {
          finish({ kind: "degraded", reason: "deadline_exceeded", started: false });
          return;
        }
        timer = setTimeout(() => {
          finish({
            kind: "degraded",
            reason: signal?.aborted === true ? "aborted" : "deadline_exceeded",
            started: true,
          });
        }, delay);
      }

      let pending: Promise<SufficiencyJudgeVerdict>;
      try {
        pending = Promise.resolve(call());
      } catch (error) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(error);
        }
        return;
      }
      pending.then(
        (verdict) => {
          const post = check();
          if (post !== undefined) {
            finish({ kind: "degraded", reason: post, started: true });
          } else {
            finish({ kind: "verdict", verdict });
          }
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  };

  return { check, invoke };
}

function buildDegradedSufficiencyResult(args: {
  intent: SufficiencyQueryIntent;
  itemsInspected: number;
  windowsEvaluated: number;
  reason: SufficiencyDegradationReason;
}): SufficiencyVerificationResult {
  const degradedReason: SufficiencyDegradedStop =
    args.reason === "aborted" ? "cancelled" : "deadline";
  return {
    degraded: true,
    incompleteReason: args.reason,
    degradedReason,
    diagnostic: {
      schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
      applied: true,
      intent: args.intent,
      route: "degraded",
      classification: "degraded",
      abstainOverride: false,
      confidence: 0,
      itemsInspected: args.itemsInspected,
      windowsEvaluated: args.windowsEvaluated,
      losslessCoverage: true,
      reason: args.reason,
      degraded: true,
      incompleteReason: args.reason,
      degradedReason,
    },
  };
}

function normalizeSufficiencyVerdict(verdict: SufficiencyJudgeVerdict): SufficiencyJudgeVerdict {
  if (!verdict || typeof verdict !== "object") {
    return { route: "abstain", confidence: 0, reason: "invalid_verdict" };
  }
  const raw = verdict as SufficiencyJudgeVerdict & { conflict?: unknown; contested?: unknown };
  if (raw.route === "conflict" || raw.conflict === true || raw.contested === true ||
    (raw.route as unknown) === "contested") {
    return { ...verdict, route: "conflict" };
  }
  return verdict;
}

/**
 * Run opt-in lossless sufficiency verification over packed recall items.
 */
export async function verifyPackedRecallSufficiency(input: {
  query: string;
  items: readonly RecallItem[];
  verifier: OptionalSufficiencyVerifier;
  signal?: AbortSignal;
  deadlineMs?: number;
  nowMs?: () => number;
}): Promise<SufficiencyVerificationResult> {
  const { query, items, verifier, signal, deadlineMs, nowMs } = input;
  const intent = classifySufficiencyQueryIntent(query);
  const minAbstainConfidence = clampConfidence(verifier.minAbstainConfidence ?? 0.75);
  const maxItems = Math.max(1, Math.floor(verifier.maxItems ?? 5));
  const inspectedItems = items.slice(0, maxItems);
  const bounds = createVerificationBounds({
    ...(signal !== undefined ? { signal } : {}),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
  const initialDegradation = bounds.check();
  if (initialDegradation !== undefined) {
    return buildDegradedSufficiencyResult({
      intent,
      itemsInspected: inspectedItems.length,
      windowsEvaluated: 0,
      reason: initialDegradation,
    });
  }

  if (inspectedItems.length === 0) {
    return {
      diagnostic: {
        schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
        applied: false,
        intent,
        route: "abstain",
        classification: "unsupported_absence",
        abstainOverride: false,
        confidence: 1,
        itemsInspected: 0,
        windowsEvaluated: 0,
        losslessCoverage: true,
        reason: "already_empty",
        degraded: false,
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
        classification: "supported",
        abstainOverride: false,
        confidence: 1,
        itemsInspected: inspectedItems.length,
        windowsEvaluated: 0,
        losslessCoverage: true,
        reason: "open_preference_query_preserved",
        degraded: false,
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
    const judge = verifier.judge;
    let outcome: JudgeInvocationOutcome;
    try {
      outcome = await bounds.invoke(() => judge.call(verifier, { query, intent, windows }));
    } catch (error) {
      const reason = bounds.check();
      if (reason !== undefined) {
        return buildDegradedSufficiencyResult({
          intent,
          itemsInspected: inspectedItems.length,
          windowsEvaluated: 0,
          reason,
        });
      }
      throw error;
    }
    if (outcome.kind === "degraded") {
      return buildDegradedSufficiencyResult({
        intent,
        itemsInspected: inspectedItems.length,
        windowsEvaluated: outcome.started ? windows.length : 0,
        reason: outcome.reason,
      });
    }
    evaluatedCount = windows.length;
    finalVerdict = normalizeSufficiencyVerdict(outcome.verdict);
  } else if (typeof verifier.judgeWindow === "function") {
    const judgeWindow = verifier.judgeWindow;
    let minAbstainConf = 1;
    let clarifyVerdict: SufficiencyJudgeVerdict | undefined;
    let conflictVerdict: SufficiencyJudgeVerdict | undefined;
    let answered = false;
    for (const window of windows) {
      let outcome: JudgeInvocationOutcome;
      try {
        outcome = await bounds.invoke(() =>
          judgeWindow.call(verifier, { query, intent, window }),
        );
      } catch (error) {
        const reason = bounds.check();
        if (reason !== undefined) {
          return buildDegradedSufficiencyResult({
            intent,
            itemsInspected: inspectedItems.length,
            windowsEvaluated: evaluatedCount,
            reason,
          });
        }
        throw error;
      }
      if (outcome.kind === "degraded") {
        if (outcome.started) evaluatedCount += 1;
        return buildDegradedSufficiencyResult({
          intent,
          itemsInspected: inspectedItems.length,
          windowsEvaluated: evaluatedCount,
          reason: outcome.reason,
        });
      }
      evaluatedCount += 1;
      const verdict = normalizeSufficiencyVerdict(outcome.verdict);
      if (verdict.route === "answer") {
        answered = true;
        finalVerdict = verdict;
        break;
      }
      if (verdict.route === "conflict" && conflictVerdict === undefined) {
        conflictVerdict = verdict;
      } else if (verdict.route === "clarify" && clarifyVerdict === undefined) {
        clarifyVerdict = verdict;
      } else if (verdict.route === "abstain") {
        minAbstainConf = Math.min(minAbstainConf, clampConfidence(verdict.confidence));
      }
    }
    if (!answered) {
      finalVerdict =
        conflictVerdict ??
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
  const route: SufficiencyRoute = abstainOverride
    ? "abstain"
    : finalVerdict.route === "clarify"
      ? "clarify"
      : finalVerdict.route === "conflict"
        ? "conflict"
        : "answer";
  const classification: SufficiencyClassification =
    route === "abstain"
      ? "unsupported_absence"
      : route === "clarify"
        ? "ambiguity_clarification"
        : route === "conflict"
          ? "conflict"
          : "supported";

  return {
    diagnostic: {
      schema: P84_SUFFICIENCY_VERIFIER_SCHEMA,
      applied: true,
      intent,
      route,
      classification,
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
              : finalVerdict.route === "conflict"
                ? "verified_conflict"
                : "verified_support",
      degraded: false,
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
