export const P81_INDEPENDENCE_SCHEMA = 'cortex/p81-outcome-independence@1' as const;

export interface OutcomeObservation {
  observationId: string;
  agentId: string;
  ownerClusterId: string;
  rootId: string;
  sessionId: string;
  taskFamily: string;
  outcome: 'success' | 'failure' | 'harm';
}

export interface IndependenceClusterReport {
  schema: typeof P81_INDEPENDENCE_SCHEMA;
  rawObservationCount: number;
  deduplicatedClusterCount: number;
  independentOriginCount: number;
  distinctOwners: string[];
  distinctRoots: string[];
  meetsIndependenceFloor: boolean;
  correlatedInflationBlocked: boolean;
}

export function deduplicateCorrelatedOutcomes(
  observations: readonly OutcomeObservation[],
  options?: { minIndependentOrigins?: number },
): IndependenceClusterReport {
  const minIndependentOrigins = options?.minIndependentOrigins ?? 2;

  const clusters = new Set<string>();
  const owners = new Set<string>();
  const roots = new Set<string>();

  for (const observation of observations) {
    clusters.add(
      [
        observation.ownerClusterId,
        observation.rootId,
        observation.sessionId,
        observation.taskFamily,
      ].join('\u0000'),
    );
    owners.add(observation.ownerClusterId);
    roots.add(observation.rootId);
  }

  const distinctOwners = [...owners].sort();
  const distinctRoots = [...roots].sort();
  const independentOriginCount = Math.min(distinctOwners.length, distinctRoots.length);
  const meetsIndependenceFloor = independentOriginCount >= minIndependentOrigins;
  const correlatedInflationBlocked = observations.length > independentOriginCount;

  return {
    schema: P81_INDEPENDENCE_SCHEMA,
    rawObservationCount: observations.length,
    deduplicatedClusterCount: clusters.size,
    independentOriginCount,
    distinctOwners,
    distinctRoots,
    meetsIndependenceFloor,
    correlatedInflationBlocked,
  };
}
