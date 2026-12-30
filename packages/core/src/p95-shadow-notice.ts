import {
  PINNED_AGENT_TOKENIZER_ID,
  measurePinnedTokens,
} from "./p63-recall-finalizer.ts";

/**
 * Spec 27 §95 / Spec 28 Wave 108 — decide whether a shadow-scoped intervention
 * notice may be shown.
 *
 * The decision is pure: it reads only the candidate and caller-maintained
 * deduplication counters, never writes state, and never changes standing.
 * Discretionary notices are deduplicated by scope, task, claim and revision,
 * capped at one unsolicited notice per task revision and at 160 pinned tokens
 * inside the host budget. Default mode is strictly shadow-only (`inject:false`).
 * A required stale-action safety block is not muted by dismissal, but self-echo
 * and non-material hints still stay quiet.
 */

function truncateToTokenBudget(text: string, budget: number): string {
  const trimmed = text.trim();
  if (budget <= 0 || trimmed.length === 0) return "";
  if (measurePinnedTokens(trimmed) <= budget) return trimmed;
  const maxBytes = Math.max(0, budget * 4);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(trimmed, "utf8").subarray(0, maxBytes);
    let out = buf.toString("utf8");
    while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
      out = out.slice(0, -1);
    }
    return out.replace(/\s+$/u, "");
  }
  return trimmed.slice(0, maxBytes);
}

export interface ShadowNoticeCandidate {
  scopeId: string;
  taskKey: string;
  claimKey: string;
  revision: string;
  summary: string;
  sourceIds: readonly string[];
  selfAuthored: boolean;
  materialDelta: boolean;
  safetyBlock?: boolean;
}

export interface ShadowNoticeDecision {
  mode: "shadow" | "active";
  emit: boolean;
  reason: string;
  tokensUsed: number;
  dedupKey: string;
  inject: boolean;
  text: string;
  tokenizer: typeof PINNED_AGENT_TOKENIZER_ID;
}

const DEFAULT_TOKEN_CEILING = 160;

function tokenBudget(
  maxTokens: number | undefined,
  hostBudgetTokens?: number,
): number {
  const requested = maxTokens ?? hostBudgetTokens ?? DEFAULT_TOKEN_CEILING;
  if (!Number.isFinite(requested)) return DEFAULT_TOKEN_CEILING;
  return Math.min(DEFAULT_TOKEN_CEILING, Math.max(0, Math.floor(requested)));
}

export function evaluateShadowNotice(
  candidate: ShadowNoticeCandidate,
  state: {
    seenKeys: ReadonlySet<string>;
    dismissedKeys: ReadonlySet<string>;
    noticesForTaskRevision: number;
    mode?: "shadow" | "active";
    inject?: boolean;
    maxTokens?: number;
    hostBudgetTokens?: number;
  },
): ShadowNoticeDecision {
  const mode = state.mode ?? "shadow";
  const dedupKey = JSON.stringify([
    candidate.scopeId,
    candidate.taskKey,
    candidate.claimKey,
    candidate.revision,
  ]);
  const summaryText =
    typeof candidate.summary === "string" ? candidate.summary.trim() : "";
  const tokensUsed = measurePinnedTokens(summaryText);
  const budget = tokenBudget(state.maxTokens, state.hostBudgetTokens);

  const decision = (emit: boolean, reason: string, text = ""): ShadowNoticeDecision => ({
    mode,
    emit,
    reason,
    tokensUsed: emit ? measurePinnedTokens(text) : 0,
    dedupKey,
    inject: emit && mode === "active" && state.inject === true,
    text: emit ? text : "",
    tokenizer: PINNED_AGENT_TOKENIZER_ID,
  });

  if (candidate.selfAuthored) return decision(false, "self_authored");
  if (!candidate.materialDelta) return decision(false, "non_material");
  const sourcesValid =
    Array.isArray(candidate.sourceIds) &&
    candidate.sourceIds.length > 0 &&
    candidate.sourceIds.every(
      (id) => typeof id === "string" && id.trim().length > 0 && id.trim() === id,
    );
  if (!sourcesValid) return decision(false, "missing_sources");
  if (tokensUsed === 0) return decision(false, "empty_summary");

  if (candidate.safetyBlock === true) {
    // A required stale-action check cannot be muted by dismissal, dedup or
    // token budget; it reports the portion that fits the ceiling.
    const delivered = truncateToTokenBudget(summaryText, budget);
    return {
      mode,
      emit: true,
      reason: "safety_block",
      tokensUsed: measurePinnedTokens(delivered),
      dedupKey,
      inject: mode === "active" && state.inject === true,
      text: delivered,
      tokenizer: PINNED_AGENT_TOKENIZER_ID,
    };
  }

  if (tokensUsed > budget) return decision(false, "token_budget_exceeded");

  if (state.dismissedKeys.has(dedupKey)) return decision(false, "dismissed");
  if (state.seenKeys.has(dedupKey)) return decision(false, "seen");
  if (state.noticesForTaskRevision >= 1) {
    return decision(false, "task_revision_limit");
  }

  // Delivered text is always bounded by the effective budget.
  const delivered =
    tokensUsed <= budget
      ? summaryText
      : truncateToTokenBudget(summaryText, budget);
  return decision(true, "material_notice", delivered);
}
