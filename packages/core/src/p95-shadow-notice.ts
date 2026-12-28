/**
 * Spec 27 §95 — decide whether a shadow-scoped intervention notice may be shown.
 *
 * The decision is pure: it reads only the candidate and caller-maintained
 * deduplication counters, never writes state, and never changes standing.
 * Discretionary notices are deduplicated by scope, task, claim and revision,
 * capped at one unsolicited notice per task revision and at 160 estimated
 * tokens inside the host budget. A required stale-action safety block is not
 * muted by dismissal, but self-echo and non-material hints still stay quiet.
 */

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
}

const DEFAULT_TOKEN_CEILING = 160;

/** Conservative deterministic token estimate: one per 4 chars of each chunk. */
function estimateTokens(summary: string): number {
  const trimmed = summary.trim();
  if (trimmed.length === 0) return 0;
  let tokens = 0;
  for (const chunk of trimmed.split(/\s+/)) {
    tokens += Math.max(1, Math.ceil(chunk.length / 4));
  }
  return tokens;
}

function tokenBudget(maxTokens: number | undefined): number {
  if (maxTokens === undefined) return DEFAULT_TOKEN_CEILING;
  if (!Number.isFinite(maxTokens)) return DEFAULT_TOKEN_CEILING;
  return Math.min(DEFAULT_TOKEN_CEILING, Math.max(0, Math.floor(maxTokens)));
}

export function evaluateShadowNotice(
  candidate: ShadowNoticeCandidate,
  state: {
    seenKeys: ReadonlySet<string>;
    dismissedKeys: ReadonlySet<string>;
    noticesForTaskRevision: number;
    mode?: "shadow" | "active";
    maxTokens?: number;
  },
): ShadowNoticeDecision {
  const mode = state.mode ?? "shadow";
  const dedupKey = JSON.stringify([
    candidate.scopeId,
    candidate.taskKey,
    candidate.claimKey,
    candidate.revision,
  ]);
  const tokensUsed = estimateTokens(candidate.summary);
  const budget = tokenBudget(state.maxTokens);

  const decision = (emit: boolean, reason: string): ShadowNoticeDecision => ({
    mode,
    emit,
    reason,
    tokensUsed: emit ? tokensUsed : 0,
    dedupKey,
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
    return {
      mode,
      emit: true,
      reason: "safety_block",
      tokensUsed: Math.min(tokensUsed, Math.max(0, budget)),
      dedupKey,
    };
  }

  if (tokensUsed > budget) return decision(false, "token_budget_exceeded");

  if (state.dismissedKeys.has(dedupKey)) return decision(false, "dismissed");
  if (state.seenKeys.has(dedupKey)) return decision(false, "seen");
  if (state.noticesForTaskRevision >= 1) {
    return decision(false, "task_revision_limit");
  }

  return decision(true, "material_notice");
}
