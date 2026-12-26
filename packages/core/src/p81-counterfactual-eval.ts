export const P81_COUNTERFACTUAL_SCHEMA = 'cortex/p81-counterfactual@1' as const;

export interface PairedCounterfactualWorld {
  worldId: string;
  procedureVersion: number;
  cardOnToolDigest: string;
  cardOffToolDigest: string;
  cardOnInitialStateDigest: string;
  cardOffInitialStateDigest: string;
  cardOnDifficulty: number;
  cardOffDifficulty: number;
  priorRunLeakage?: boolean;
  cardOnSuccess: boolean;
  cardOffSuccess: boolean;
}

export interface CounterfactualEffectReport {
  schema: typeof P81_COUNTERFACTUAL_SCHEMA;
  valid: boolean;
  evaluatedPairs: number;
  cardOnRate: number;
  cardOffRate: number;
  incrementalSuccessLift: number;
  leakageDetected: boolean;
  difficultyMismatchDetected: boolean;
  toolOrStateMismatchDetected: boolean;
  reasons: string[];
}

export function evaluatePairedCardOnVsCardOff(
  pairs: readonly PairedCounterfactualWorld[],
): CounterfactualEffectReport {
  const leakageDetected = pairs.some((p) => p.priorRunLeakage === true);
  const difficultyMismatchDetected = pairs.some(
    (p) => p.cardOnDifficulty !== p.cardOffDifficulty,
  );
  const toolOrStateMismatchDetected = pairs.some(
    (p) =>
      p.cardOnToolDigest !== p.cardOffToolDigest ||
      p.cardOnInitialStateDigest !== p.cardOffInitialStateDigest,
  );

  let mixedProcedureVersions = false;
  if (pairs.length > 0) {
    const firstVersion = pairs[0]!.procedureVersion;
    mixedProcedureVersions = pairs.some(
      (p) => p.procedureVersion !== firstVersion,
    );
  }

  const reasons: string[] = [];
  if (pairs.length === 0) {
    reasons.push('no_evaluated_pairs');
  }
  if (leakageDetected) {
    reasons.push('prior_run_leakage');
  }
  if (difficultyMismatchDetected) {
    reasons.push('difficulty_mismatch');
  }
  if (toolOrStateMismatchDetected) {
    reasons.push('tool_or_state_mismatch');
  }
  if (mixedProcedureVersions) {
    reasons.push('mixed_procedure_versions');
  }

  const evaluatedPairs = pairs.length;
  let cardOnSuccesses = 0;
  let cardOffSuccesses = 0;
  for (const pair of pairs) {
    if (pair.cardOnSuccess) cardOnSuccesses += 1;
    if (pair.cardOffSuccess) cardOffSuccesses += 1;
  }

  const cardOnRate = evaluatedPairs > 0 ? cardOnSuccesses / evaluatedPairs : 0;
  const cardOffRate =
    evaluatedPairs > 0 ? cardOffSuccesses / evaluatedPairs : 0;
  const incrementalSuccessLift = cardOnRate - cardOffRate;

  const valid =
    pairs.length > 0 &&
    !leakageDetected &&
    !difficultyMismatchDetected &&
    !toolOrStateMismatchDetected &&
    reasons.length === 0;

  return {
    schema: P81_COUNTERFACTUAL_SCHEMA,
    valid,
    evaluatedPairs,
    cardOnRate,
    cardOffRate,
    incrementalSuccessLift,
    leakageDetected,
    difficultyMismatchDetected,
    toolOrStateMismatchDetected,
    reasons,
  };
}
