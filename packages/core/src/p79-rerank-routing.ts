/**
 * Truthful reranker mode resolution and bounded rerank routing.
 *
 * A reranker is only eligible to run when a scorer is actually present, enough
 * budget remains after accounting for a possible cold start, the candidate
 * pool is worth reranking, and the call has not been cancelled. Fallback
 * decisions never claim that a scorer ran.
 */

export const P79_RERANK_ROUTING_SCHEMA =
  "cortex/p79-rerank-routing@1" as const;

export type EffectiveRerankerMode = "cpu" | "onnx" | "http_remote" | "none";

export interface RerankRoutingDecision {
  schema: typeof P79_RERANK_ROUTING_SCHEMA;
  runReranker: boolean;
  effectiveMode: EffectiveRerankerMode;
  fallbackUsed: boolean;
  effectiveBudgetMs: number;
  reason:
    | "eligible_ran"
    | "cancelled"
    | "budget_exhausted"
    | "cold_start_exceeds_budget"
    | "scorer_unavailable"
    | "low_expected_value";
}

export function resolveTruthfulRerankerMode(input: {
  rerankerPresent: boolean;
  advertisedMode?: string | null;
  runtimeFellBack?: boolean;
}): EffectiveRerankerMode {
  if (!input.rerankerPresent) return "none";
  if (input.runtimeFellBack === true) return "cpu";
  const advertised =
    typeof input.advertisedMode === "string"
      ? input.advertisedMode.trim().toLowerCase()
      : "";
  if (advertised === "onnx") return "onnx";
  if (
    advertised === "http" ||
    advertised === "http_remote" ||
    advertised === "gpu"
  ) {
    return "http_remote";
  }
  return "cpu";
}

export function decideBoundedRerankRoute(input: {
  remainingBudgetMs: number;
  minBudgetMs?: number;
  candidateCount: number;
  scorerAvailable: boolean;
  advertisedMode?: string | null;
  cancelled?: boolean;
  coldStartMs?: number;
  expectedValueGain?: number;
  minValueGain?: number;
}): RerankRoutingDecision {
  const minBudgetMs = input.minBudgetMs ?? 25;
  const coldStartMs = input.coldStartMs ?? 0;
  const expectedValueGain = input.expectedValueGain ?? 1;
  const minValueGain = input.minValueGain ?? 0.01;
  const effectiveMode = resolveTruthfulRerankerMode({
    rerankerPresent: input.scorerAvailable,
    advertisedMode: input.advertisedMode,
  });

  const fallback = (
    reason:
      | "cancelled"
      | "scorer_unavailable"
      | "budget_exhausted"
      | "cold_start_exceeds_budget"
      | "low_expected_value",
  ): RerankRoutingDecision => ({
    schema: P79_RERANK_ROUTING_SCHEMA,
    runReranker: false,
    effectiveMode,
    fallbackUsed: true,
    effectiveBudgetMs: 0,
    reason,
  });

  if (input.cancelled === true) {
    return fallback("cancelled");
  }
  if (!input.scorerAvailable || input.candidateCount <= 1) {
    return fallback("scorer_unavailable");
  }
  if (input.remainingBudgetMs < minBudgetMs) {
    return fallback("budget_exhausted");
  }
  if (input.remainingBudgetMs - coldStartMs < minBudgetMs) {
    return fallback("cold_start_exceeds_budget");
  }
  if (expectedValueGain < minValueGain) {
    return fallback("low_expected_value");
  }
  return {
    schema: P79_RERANK_ROUTING_SCHEMA,
    runReranker: true,
    effectiveMode,
    fallbackUsed: false,
    effectiveBudgetMs: input.remainingBudgetMs - coldStartMs,
    reason: "eligible_ran",
  };
}
