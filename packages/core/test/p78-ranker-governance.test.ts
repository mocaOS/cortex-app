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

function baseProvenance(overrides: Partial<FittedModelProvenance> = {}): FittedModelProvenance {
  return {
    modelId: "candidate-forest-v1",
    featureVersion: "features-v3",
    featureNames: ["beam", "qcov", "pathStats"],
    trainingCorpusDigest: "a".repeat(64),
    splitSeparationVerified: true,
    ...overrides,
  };
}

describe("auditFittedRankerProvenance", () => {
  test("promotes a fully traceable fitted model", () => {
    const audit: ProvenanceAuditResult = auditFittedRankerProvenance(baseProvenance());

    expect(audit.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
    expect(audit.promotable).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("accepts a pinned digest and optional calibration digest", () => {
    const audit = auditFittedRankerProvenance(
      baseProvenance({
        trainingCorpusDigest: "pinned:corpus-2026-12",
        calibrationDigest: "b".repeat(64),
      }),
    );

    expect(audit.promotable).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("does not require an optional calibration digest", () => {
    const audit = auditFittedRankerProvenance(baseProvenance({ calibrationDigest: null }));

    expect(audit.promotable).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects missing model identity and feature version", () => {
    const missingModel = auditFittedRankerProvenance(baseProvenance({ modelId: "  " }));
    const missingVersion = auditFittedRankerProvenance(baseProvenance({ featureVersion: "" }));

    expect(missingModel.promotable).toBe(false);
    expect(missingModel.reasons).toContain("missing_model_id");
    expect(missingVersion.promotable).toBe(false);
    expect(missingVersion.reasons).toContain("missing_feature_version");
  });

  test("rejects empty, invalid and duplicate feature names", () => {
    const empty = auditFittedRankerProvenance(baseProvenance({ featureNames: [] }));
    const duplicate = auditFittedRankerProvenance(
      baseProvenance({ featureNames: ["beam", "qcov", "beam"] }),
    );
    const invalid = auditFittedRankerProvenance(
      baseProvenance({ featureNames: ["beam", "", "qcov"] }),
    );

    expect(empty.promotable).toBe(false);
    expect(empty.reasons).toContain("missing_feature_names");
    expect(duplicate.promotable).toBe(false);
    expect(duplicate.reasons).toContain("duplicate_feature_names");
    expect(invalid.promotable).toBe(false);
    expect(invalid.reasons).toContain("invalid_feature_names");
  });

  test("rejects a missing training corpus digest", () => {
    const nullDigest = auditFittedRankerProvenance(baseProvenance({ trainingCorpusDigest: null }));
    const blankDigest = auditFittedRankerProvenance(baseProvenance({ trainingCorpusDigest: "   " }));

    expect(nullDigest.promotable).toBe(false);
    expect(nullDigest.reasons).toContain("missing_training_corpus_digest");
    expect(blankDigest.promotable).toBe(false);
    expect(blankDigest.reasons).toContain("missing_training_corpus_digest");
  });

  test("rejects unverified split separation and aggregates every reason", () => {
    const audit = auditFittedRankerProvenance({
      modelId: "",
      featureVersion: "",
      featureNames: [],
      trainingCorpusDigest: null,
      splitSeparationVerified: false,
    });

    expect(audit.promotable).toBe(false);
    expect(audit.reasons).toEqual([
      "missing_model_id",
      "missing_feature_version",
      "missing_feature_names",
      "missing_training_corpus_digest",
      "unverified_split_separation",
    ]);
  });
});

describe("computeCandidatePoolDigest", () => {
  test("hashes sorted unique candidate ids into lowercase sha-256 hex", () => {
    const digest = computeCandidatePoolDigest(["candidate-c", "candidate-a", "candidate-b"]);

    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(digest).toBe(
      computeCandidatePoolDigest(["candidate-a", "candidate-b", "candidate-c"]),
    );
  });

  test("ignores input order and duplicate ids", () => {
    const base = computeCandidatePoolDigest(["a", "b", "c"]);

    expect(computeCandidatePoolDigest(["c", "a", "b"])).toBe(base);
    expect(computeCandidatePoolDigest(["b", "b", "a", "c", "a"])).toBe(base);
  });

  test("distinguishes different candidate pools", () => {
    expect(computeCandidatePoolDigest(["a", "b"])).not.toBe(
      computeCandidatePoolDigest(["a", "b", "c"]),
    );
    expect(computeCandidatePoolDigest([])).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("does not mutate the input array", () => {
    const ids = ["c", "a", "b"];
    computeCandidatePoolDigest(ids);

    expect(ids).toEqual(["c", "a", "b"]);
  });
});

describe("runBoundedGraphRankerStep", () => {
  test("orders every scored candidate by score desc then id asc", () => {
    const candidateIds = ["c", "a", "b", "d"];
    const scores: Record<string, number> = { a: 2, b: 2, c: 9, d: 1 };
    const result: BoundedRankerExecutionResult = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs: 25,
      nowMs: () => 1000,
      scoreFn: (id) => scores[id]!,
    });

    expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
    expect(result.poolDigest).toBe(computeCandidatePoolDigest(candidateIds));
    expect(result.orderedIds).toEqual(["c", "a", "b", "d"]);
    expect(result.deadlineExpired).toBe(false);
    expect(result.fallbackUsed).toBe(false);
    expect(result.scoredCount).toBe(4);
    expect(result.elapsedMs).toBe(0);
    expect(candidateIds).toEqual(["c", "a", "b", "d"]);
  });

  test("breaks score ties with ascending code-unit id order", () => {
    const result = runBoundedGraphRankerStep({
      candidateIds: ["z", "B", "a", "Z"],
      deadlineMs: 25,
      nowMs: () => 0,
      scoreFn: () => 1,
    });

    expect(result.orderedIds).toEqual(["B", "Z", "a", "z"]);
    expect(result.deadlineExpired).toBe(false);
    expect(result.fallbackUsed).toBe(false);
  });

  test("expires partway through and preserves the unscored tail in original order", () => {
    let clock = 0;
    const scoredFor: string[] = [];
    const candidateIds = ["a", "b", "c", "d"];
    const scores: Record<string, number> = { a: 1, b: 5, c: 100, d: 200 };
    const result = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs: 5,
      nowMs: () => {
        clock += 2;
        return clock;
      },
      scoreFn: (id) => {
        scoredFor.push(id);
        return scores[id]!;
      },
    });

    expect(result.deadlineExpired).toBe(true);
    expect(result.fallbackUsed).toBe(true);
    expect(result.scoredCount).toBe(2);
    expect(scoredFor).toEqual(["a", "b"]);
    expect(result.orderedIds).toEqual(["b", "a", "c", "d"]);
    expect(result.orderedIds).toHaveLength(candidateIds.length);
    expect([...result.orderedIds].sort()).toEqual([...candidateIds].sort());
    expect(result.poolDigest).toBe(computeCandidatePoolDigest(candidateIds));
  });

  test("expires before the first candidate, falls back to original order, and skips scoring", () => {
    let calls = 0;
    const candidateIds = ["candidate-b", "candidate-a", "candidate-c"];
    const result = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs: 0,
      nowMs: () => {
        calls += 1;
        return 500;
      },
      scoreFn: () => {
        throw new Error("scoreFn must not run after an immediate deadline expiry");
      },
    });

    expect(result.deadlineExpired).toBe(true);
    expect(result.fallbackUsed).toBe(true);
    expect(result.scoredCount).toBe(0);
    expect(result.orderedIds).toEqual(candidateIds);
    expect(result.poolDigest).toBe(computeCandidatePoolDigest(candidateIds));
    expect(calls).toBe(2);
  });

  test("checks the clock before each candidate score", () => {
    const events: string[] = [];
    let clock = 0;
    const result = runBoundedGraphRankerStep({
      candidateIds: ["a", "b"],
      deadlineMs: 100,
      nowMs: () => {
        events.push("clock");
        clock += 1;
        return clock;
      },
      scoreFn: (id) => {
        events.push(`score:${id}`);
        return id === "a" ? 1 : 2;
      },
    });

    expect(events).toEqual(["clock", "clock", "score:a", "clock", "score:b"]);
    expect(result.orderedIds).toEqual(["b", "a"]);
    expect(result.scoredCount).toBe(2);
    expect(result.elapsedMs).toBe(2);
  });

  test("handles an empty candidate pool deterministically", () => {
    const result = runBoundedGraphRankerStep({
      candidateIds: [],
      deadlineMs: 10,
      nowMs: () => 0,
      scoreFn: () => {
        throw new Error("must not score an empty pool");
      },
    });

    expect(result.poolDigest).toBe(computeCandidatePoolDigest([]));
    expect(result.orderedIds).toEqual([]);
    expect(result.deadlineExpired).toBe(false);
    expect(result.fallbackUsed).toBe(false);
    expect(result.scoredCount).toBe(0);
    expect(result.elapsedMs).toBe(0);
  });

  test("keeps identical pool digests across pointwise and graph rankers despite input order", () => {
    const pointwiseIds = ["p-2", "p-1", "p-3"];
    const graphIds = ["p-3", "p-2", "p-1"];
    const scores: Record<string, number> = { "p-1": 0.2, "p-2": 0.8, "p-3": 0.1 };

    const pointwise = runBoundedGraphRankerStep({
      candidateIds: pointwiseIds,
      deadlineMs: 25,
      nowMs: () => 10,
      scoreFn: (id) => scores[id]!,
    });
    const graph = runBoundedGraphRankerStep({
      candidateIds: graphIds,
      deadlineMs: 25,
      nowMs: () => 10,
      scoreFn: (id) => scores[id]!,
    });

    expect(pointwise.poolDigest).toBe(graph.poolDigest);
    expect(pointwise.poolDigest).toBe(computeCandidatePoolDigest(pointwiseIds));
    expect([...pointwise.orderedIds].sort()).toEqual([...graph.orderedIds].sort());
  });
});
