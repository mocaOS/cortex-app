export const P78_BINDING_UNCERTAINTY_SCHEMA = "cortex/p78-binding-uncertainty@1" as const;

export interface CandidateBindingSupport {
  candidateId: string;
  graphSupport: number;
  textCorroboration: number;
}

export interface BindingUncertaintyDecision {
  schema: typeof P78_BINDING_UNCERTAINTY_SCHEMA;
  resolved: boolean;
  selectedId: string | null;
  effectiveCandidates: number;
  topMargin: number;
  probabilities: Record<string, number>;
  reason:
    | "unique_corroborated_binding"
    | "tied_or_uncertain_binding"
    | "no_positive_support";
}

export function evaluateBindingUncertainty(
  candidates: readonly CandidateBindingSupport[],
  options?: { maxEffectiveCandidates?: number; minMargin?: number },
): BindingUncertaintyDecision {
  const maxEffectiveCandidates = options?.maxEffectiveCandidates ?? 1.5;
  const minMargin = options?.minMargin ?? 0.25;

  const supports = candidates.map((candidate) => ({
    id: candidate.candidateId,
    support:
      Math.max(0, candidate.graphSupport) + Math.max(0, candidate.textCorroboration),
  }));
  const totalSupport = supports.reduce((sum, entry) => sum + entry.support, 0);

  if (totalSupport <= 0) {
    return {
      schema: P78_BINDING_UNCERTAINTY_SCHEMA,
      resolved: false,
      selectedId: null,
      effectiveCandidates: 0,
      topMargin: 0,
      probabilities: {},
      reason: "no_positive_support",
    };
  }

  const probabilities: Record<string, number> = {};
  const ranked: Array<{ id: string; probability: number }> = [];
  let sumSquares = 0;

  for (const entry of supports) {
    const probability = entry.support / totalSupport;
    probabilities[entry.id] = probability;
    sumSquares += probability * probability;
    ranked.push({ id: entry.id, probability });
  }

  ranked.sort((a, b) => b.probability - a.probability);
  const top = ranked[0]!;
  const effectiveCandidates = 1 / sumSquares;
  const topMargin = top.probability - (ranked[1]?.probability ?? 0);
  const resolved =
    effectiveCandidates <= maxEffectiveCandidates && topMargin >= minMargin;

  return {
    schema: P78_BINDING_UNCERTAINTY_SCHEMA,
    resolved,
    selectedId: resolved ? top.id : null,
    effectiveCandidates,
    topMargin,
    probabilities,
    reason: resolved ? "unique_corroborated_binding" : "tied_or_uncertain_binding",
  };
}
