/**
 * Wave 78 — Ranker governance independent positive control.
 *
 * Frozen-contract assertions:
 *  - a fully auditable fitted-model provenance record passes
 *    auditFittedRankerProvenance with promotable: true and no reasons;
 *  - same-pool pointwise and graph-aware scoring strategies run through
 *    runBoundedGraphRankerStep see identical candidate IDs, return identical
 *    poolDigest values, and each return an exact permutation of the candidate
 *    pool without deadline expiry or fallback.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_RANKER_GOVERNANCE_SCHEMA,
  auditFittedRankerProvenance,
  computeCandidatePoolDigest,
  runBoundedGraphRankerStep,
  type BoundedRankerExecutionResult,
  type FittedModelProvenance,
  type ProvenanceAuditResult,
} from "../src/p78-ranker-governance.ts";

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function createTickingClock(startMs = 10_000, stepMs = 1): () => number {
  let current = startMs;
  return () => {
    const value = current;
    current += stepMs;
    return value;
  };
}

describe("p78-ranker-governance positive control", () => {
  test("fully auditable provenance is promotable with no reasons", () => {
    const provenance: FittedModelProvenance = {
      modelId: "ranker:p78-pointwise-graph@2026-12",
      featureVersion: "p78-features@1",
      featureNames: [
        "pointwise_relevance",
        "graph_support",
        "evidence_coverage",
        "token_cost",
      ],
      trainingCorpusDigest:
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      splitSeparationVerified: true,
      calibrationDigest:
        "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    };

    const audit: ProvenanceAuditResult =
      auditFittedRankerProvenance(provenance);

    expect(audit.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
    expect(audit.schema).toBe("cortex/p78-ranker-governance@1");
    expect(audit.promotable).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("same-pool pointwise and graph rankers share poolDigest and exact candidate permutations within deadline", () => {
    const candidateIds = [
      "cand-01-alpha",
      "cand-02-beta",
      "cand-03-gamma",
      "cand-04-delta",
      "cand-05-epsilon",
      "cand-06-zeta",
      "cand-07-eta",
      "cand-08-theta",
    ];
    const deadlineMs = 1_000;

    const seenByPointwise: string[] = [];
    const seenByGraph: string[] = [];

    const pointwise = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs,
      nowMs: createTickingClock(),
      scoreFn: (id) => {
        seenByPointwise.push(id);
        const ordinal = Number(id.slice(5, 7));
        return ordinal * 0.25 + 0.5;
      },
    });

    const graphAware = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs,
      nowMs: createTickingClock(),
      scoreFn: (id) => {
        seenByGraph.push(id);
        const ordinal = Number(id.slice(5, 7));
        return ordinal * 0.1 + (ordinal % 2 === 0 ? 2.5 : 0.25);
      },
    });

    for (const result of [pointwise, graphAware]) {
      expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
      expect(result.schema).toBe("cortex/p78-ranker-governance@1");
      expect(result.deadlineExpired).toBe(false);
      expect(result.fallbackUsed).toBe(false);
      expect(result.scoredCount).toBe(candidateIds.length);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(result.elapsedMs).toBeLessThan(deadlineMs);
      expect(result.orderedIds).toHaveLength(candidateIds.length);
      expect(sorted(result.orderedIds)).toEqual(sorted(candidateIds));
      expect(new Set(result.orderedIds).size).toBe(candidateIds.length);
      expect(result.poolDigest).toBe(computeCandidatePoolDigest(candidateIds));
    }

    expect(pointwise.poolDigest).toBe(graphAware.poolDigest);
    expect(sorted(seenByPointwise)).toEqual(sorted(candidateIds));
    expect(sorted(seenByGraph)).toEqual(sorted(candidateIds));
    expect(sorted(seenByPointwise)).toEqual(sorted(seenByGraph));

    const results: BoundedRankerExecutionResult[] = [pointwise, graphAware];
    for (const result of results) {
      for (const id of result.orderedIds) {
        expect(candidateIds).toContain(id);
      }
    }
  });
});
