/**
 * P63 mechanical qualification threshold, paired-confidence and post-seal
 * drift verifier controls. Pure in-memory bundles; zero network/writes.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  QUALIFICATION_THRESHOLD_VERIFICATION_SCHEMA,
  THRESHOLD_REASON_CODES,
  pairedConfidenceLowerBound,
  pairedDeltaLowerBound,
  verifyQualificationThresholds,
} from "../src/p63-threshold-verifier.ts";
import { sha256Hex } from "../../credibility/src/manifest.ts";

const TREE_DIGEST = sha256Hex("p63-candidate-tree-v1");
const B0_COMMIT = "a".repeat(40);
const CANDIDATE_COMMIT = "b".repeat(40);
const EVALUATOR_COMMIT = "c".repeat(40);
const B0_PACKAGE = sha256Hex("p63-b0-package");
const CANDIDATE_PACKAGE = sha256Hex("p63-candidate-package");
const MODELS = {
  embedder: "embed-a",
  reranker: "rerank-a",
  ingestModel: "ingest-a",
  decomposerModel: "decompose-a",
  readerModel: "reader-a",
  judgeModel: "judge-a",
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function splitHash(suiteId: string): string {
  return sha256Hex(`p63-split:${suiteId}`);
}

function makeReceipt(
  arm: "B0" | "candidate",
  trackId: string,
  suiteId: string,
  metrics: Record<string, unknown>,
): Record<string, any> {
  return {
    schema: "cortex/qualification-receipt@1",
    id: `${trackId}-${arm === "B0" ? "b0" : "candidate"}`,
    trackId,
    suiteId,
    arm,
    runKind: "canonical",
    status: "complete",
    healthy: true,
    degraded: false,
    fallbackUsed: false,
    degradedReasons: [],
    fallbacks: [],
    canonicalEligible: true,
    qualified: true,
    gitCommit: arm === "B0" ? B0_COMMIT : CANDIDATE_COMMIT,
    packageDigest: arm === "B0" ? B0_PACKAGE : CANDIDATE_PACKAGE,
    evaluatorCommit: EVALUATOR_COMMIT,
    provider: "local-cpu",
    models: { ...MODELS },
    splitId: "multi-suite-v1",
    splitHash: splitHash(suiteId),
    queryIds: ["q-001", "q-002", "q-003"],
    queryCount: 3,
    providerErrors: 0,
    publicSafe: true,
    metrics,
    reason: "all queries completed",
  };
}

function ladderCandidateMetrics(): Record<string, any> {
  return {
    tiers: {
      A: {
        allSeven: 83.5,
        fiveCore: 84.0,
        pairedDeltas: [6.1, 6.4, 5.9, 6.3],
        pairedLowerBound: 5.5,
      },
      B: { allSeven: 85.6 },
      C: { allSeven: 89.6 },
      D: {
        allSeven: 92.6,
        fiveCore: 94.6,
        pairedDeltas: [6.2, 5.8, 6.0, 5.9],
        pairedLowerBound: 5.4,
      },
    },
  };
}

function ladderBaselineMetrics(): Record<string, any> {
  return {
    tiers: {
      A: { allSeven: 67.59, fiveCore: 70.0 },
      B: { allSeven: 69.97 },
      C: { allSeven: 80.54 },
      D: { allSeven: 88.63, fiveCore: 93.29 },
    },
  };
}

function scifactCandidateMetrics(): Record<string, any> {
  return {
    beir: {
      scifact: {
        ndcg10: 0.76,
        pairedDeltas: [0.06, 0.05, 0.055, 0.058],
        pairedLowerBound: 0.045,
        queryCount: 300,
      },
    },
  };
}

function nfcorpusCandidateMetrics(): Record<string, any> {
  return {
    beir: {
      nfcorpus: {
        ndcg10: 0.36,
        pairedDeltas: [-0.005, -0.002, 0.001, 0.0],
        pairedLowerBound: -0.006,
        queryCount: 323,
      },
    },
  };
}

function longMemCandidateMetrics(): Record<string, any> {
  return {
    longmemeval: {
      sessionRecallAt5: 0.965,
      "allGold@5": 0.935,
      "multiSessionAll@5": 0.885,
      _abs: { correct: 30, total: 30 },
      pairedDeltas: [0.06, 0.05, 0.055, 0.052],
      pairedLowerBound: 0.04,
    },
  };
}

function longMemBaselineMetrics(): Record<string, any> {
  return {
    longmemeval: {
      sessionRecallAt5: 0.9,
      _abs: { correct: 29, total: 30 },
    },
  };
}

function abstentionCandidateMetrics(): Record<string, any> {
  return {
    abstention: {
      directControlsAccepted: 9,
      directControlsTotal: 10,
      conflictsHandled: 6,
      conflictsTotal: 10,
      temporalCorrect: 8,
      temporalTotal: 10,
      correctAbstentions: 57,
      abstentionTotal: 63,
      falseAbstentions: 1,
      answerableTotal: 13,
      hardNegativeFalseAnswers: 1,
      hardNegativeTotal: 19,
      leakCount: 0,
    },
  };
}

function graphCandidateMetrics(): Record<string, any> {
  return {
    graph: {
      entityResolution: {
        trueDuplicateMerged: 36,
        goldSet: { trueDuplicates: 36 },
        falseMergesCount: 0,
      },
      hiddenBridge: { numerator: 31, denominator: 40 },
      fourHop: { numerator: 12, denominator: 16 },
      definesImportsPrecision: 0.99,
      callsPrecision: 0.97,
      graphOnVsOff: {
        pairedDeltas: [0.1, 0.12, 0.09, 0.11],
        pairedLowerBound: 0.08,
      },
    },
  };
}

function opsCandidateMetrics(): Record<string, any> {
  return {
    opsScale: {
      records: 10_000,
      n: 200,
      warmP95Ms: 240,
      spread: 1.12,
      recallParity: true,
    },
  };
}

function opsBaselineMetrics(): Record<string, any> {
  return {
    opsScale: {
      records: 10_000,
      n: 200,
      warmP95Ms: 280,
    },
  };
}

function baseFixture(): { manifest: Record<string, any> } {
  const tracks = [
    {
      id: "tier-ladder",
      suiteId: "tier-ladder",
      paired: true,
      splitHash: splitHash("tier-ladder"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "tier-ladder", "tier-ladder", ladderBaselineMetrics()),
        makeReceipt("candidate", "tier-ladder", "tier-ladder", ladderCandidateMetrics()),
      ],
    },
    {
      id: "external-beir-scifact",
      suiteId: "external-beir-scifact",
      paired: true,
      splitHash: splitHash("external-beir-scifact"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "external-beir-scifact", "external-beir-scifact", {
          beir: { scifact: { ndcg10: 0.7 } },
        }),
        makeReceipt("candidate", "external-beir-scifact", "external-beir-scifact", scifactCandidateMetrics()),
      ],
    },
    {
      id: "external-beir-nfcorpus",
      suiteId: "external-beir-nfcorpus",
      paired: true,
      splitHash: splitHash("external-beir-nfcorpus"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "external-beir-nfcorpus", "external-beir-nfcorpus", {
          beir: { nfcorpus: { ndcg10: 0.358 } },
        }),
        makeReceipt("candidate", "external-beir-nfcorpus", "external-beir-nfcorpus", nfcorpusCandidateMetrics()),
      ],
    },
    {
      id: "longmemeval-s",
      suiteId: "longmemeval-s",
      paired: true,
      splitHash: splitHash("longmemeval-s"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "longmemeval-s", "longmemeval-s", longMemBaselineMetrics()),
        makeReceipt("candidate", "longmemeval-s", "longmemeval-s", longMemCandidateMetrics()),
      ],
    },
    {
      id: "abstention-g3",
      suiteId: "abstention-g3",
      paired: true,
      splitHash: splitHash("abstention-g3"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "abstention-g3", "abstention-g3", { abstention: { leakCount: 0 } }),
        makeReceipt("candidate", "abstention-g3", "abstention-g3", abstentionCandidateMetrics()),
      ],
    },
    {
      id: "graph-quality",
      suiteId: "graph-quality",
      paired: true,
      splitHash: splitHash("graph-quality"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "graph-quality", "graph-quality", {
          graph: { entityResolution: { trueDuplicateMerged: 30, falseMergesCount: 1 } },
        }),
        makeReceipt("candidate", "graph-quality", "graph-quality", graphCandidateMetrics()),
      ],
    },
    {
      id: "ops-scale-10k",
      suiteId: "ops-scale-10k",
      paired: true,
      splitHash: splitHash("ops-scale-10k"),
      status: "pass",
      receipts: [
        makeReceipt("B0", "ops-scale-10k", "ops-scale-10k", opsBaselineMetrics()),
        makeReceipt("candidate", "ops-scale-10k", "ops-scale-10k", opsCandidateMetrics()),
      ],
    },
  ];
  const scorecard = tracks.map((track, index) => ({
    id: `row-${track.id}`,
    claim: `${track.suiteId}.pass`,
    trackId: track.id,
    status: "pass",
    reason: `track ${track.id} meets Spec 24/25 floor`,
    order: index,
  }));
  return {
    manifest: {
      schema: "cortex/qualification-bundle@1",
      bundleId: "p63-threshold-positive",
      generatedAt: "2026-12-25T12:00:00.000Z",
      publicSafe: true,
      split: {
        id: "multi-suite-v1",
        splitHash: sha256Hex("global-multi-suite-split"),
        queryIds: ["q-001", "q-002", "q-003"],
      },
      baseline: {
        gitCommit: B0_COMMIT,
        packageDigest: B0_PACKAGE,
        cortexVersion: "2.2.0",
      },
      candidate: {
        gitCommit: CANDIDATE_COMMIT,
        packageDigest: CANDIDATE_PACKAGE,
        cortexVersion: "2.2.1",
        treeDigest: TREE_DIGEST,
      },
      tracks,
      scorecard,
      qualified: true,
      canonicalEligible: true,
    },
  };
}

function candidateReceipt(manifest: Record<string, any>, trackId: string): Record<string, any> {
  const track = manifest.tracks.find((entry: Record<string, any>) => entry.id === trackId);
  if (!track) throw new Error(`missing track ${trackId}`);
  const receipt = track.receipts.find((entry: Record<string, any>) => entry.arm === "candidate");
  if (!receipt) throw new Error(`missing candidate receipt for ${trackId}`);
  return receipt as Record<string, any>;
}

function errorCodes(manifest: Record<string, any>, options?: Parameters<typeof verifyQualificationThresholds>[1]): string[] {
  return verifyQualificationThresholds(manifest, options).errors.map((issue) => issue.code);
}

describe("P63 threshold verifier — positive controls", () => {
  test("accepts a complete valid multi-suite bundle with matching sealed tree digest", () => {
    const { manifest } = baseFixture();
    const result = verifyQualificationThresholds(manifest, { currentTreeDigest: TREE_DIGEST });

    expect(result.schema).toBe(QUALIFICATION_THRESHOLD_VERIFICATION_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.metricChecks.length).toBeGreaterThanOrEqual(20);
    expect(result.summary.metricsFailed).toBe(0);
    expect(result.summary.metricsPassed).toBe(result.summary.metricsChecked);
    expect(result.summary.tracks).toBe(7);
    expect(result.summary.suitesEvaluated).toBe(7);
    expect(result.summary.pairedBoundsChecked).toBeGreaterThanOrEqual(6);
    expect(result.summary.driftChecked).toBe(true);
    expect(result.summary.duplicateSplitHashChecked).toBe(true);
    expect(result.summary.allowedClaims.length).toBe(7);
    expect(result.summary.blockedClaims).toEqual([]);
    expect(result.claims.every((claim) => claim.allowed)).toBe(true);
  });

  test("accepts a valid bundle when currentTreeDigest is omitted and checks paired lower-bound math", () => {
    const { manifest } = baseFixture();
    const result = verifyQualificationThresholds(manifest);
    expect(result.ok).toBe(true);
    expect(result.summary.driftChecked).toBe(false);

    expect(pairedDeltaLowerBound([0.1, 0.1, 0.1])).toBeCloseTo(0.1, 10);
    expect(pairedConfidenceLowerBound([1, 2, 3, 4], [0, 1, 2, 3])).toBeCloseTo(1, 10);
    const noisyLower = pairedDeltaLowerBound([0.06, -0.01, 0.05, 0.02]);
    expect(noisyLower).toBeLessThan(0.03);
  });

  test("accepts an honest unmeasured track with no raw metrics and blocks its claim", () => {
    const { manifest } = baseFixture();
    manifest.tracks.push({
      id: "unmeasured-third-beir",
      suiteId: "external-beir-nfcorpus-unmeasured",
      paired: true,
      splitHash: splitHash("external-beir-nfcorpus-unmeasured"),
      status: "unmeasured",
      receipts: [
        makeReceipt("B0", "unmeasured-third-beir", "external-beir-nfcorpus-unmeasured", {}),
        makeReceipt("candidate", "unmeasured-third-beir", "external-beir-nfcorpus-unmeasured", {}),
      ],
    });
    manifest.scorecard.push({
      id: "row-unmeasured-third-beir",
      claim: "external.third_beir.claim",
      trackId: "unmeasured-third-beir",
      status: "unmeasured",
      reason: "unseen third BEIR corpus unavailable",
    });
    const result = verifyQualificationThresholds(manifest);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary.allowedClaims.length).toBe(7);
    expect(result.summary.blockedClaims).toContain("external.third_beir.claim");
  });

  test("accepts a bundle directory on disk with declared receipt files", () => {
    const { manifest } = baseFixture();
    const dir = mkdtempSync(join(tmpdir(), "cortex-p63-threshold-"));
    try {
      mkdirSync(join(dir, "receipts"), { recursive: true });
      for (const track of manifest.tracks) {
        const declarations: Array<Record<string, unknown>> = [];
        for (const receipt of track.receipts) {
          const relPath = `receipts/${receipt.id}.json`;
          const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
          writeFileSync(join(dir, relPath), serialized);
          declarations.push({
            id: receipt.id,
            arm: receipt.arm,
            path: relPath,
            sha256: sha256Hex(serialized),
          });
        }
        track.receipts = declarations;
      }
      writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      const result = verifyQualificationThresholds(dir, { currentTreeDigest: TREE_DIGEST });
      expect(result.ok).toBe(true);
      expect(result.summary.bundleId).toBe("p63-threshold-positive");
      expect(result.summary.metricsFailed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P63 threshold verifier — rejection codes", () => {
  test("manifest_invalid", () => {
    const result = verifyQualificationThresholds({ schema: "cortex/qualification-bundle@1" });
    expect(result.ok).toBe(false);
    expect(result.errors.map((issue) => issue.code)).toContain(THRESHOLD_REASON_CODES.manifestInvalid);

    const badCandidate = baseFixture().manifest;
    badCandidate.candidate = "not-an-object";
    expect(errorCodes(badCandidate)).toContain(THRESHOLD_REASON_CODES.manifestInvalid);
  });

  test("scorecard_track_missing", () => {
    const { manifest } = baseFixture();
    manifest.scorecard.push({
      id: "row-missing",
      claim: "missing.track.pass",
      trackId: "missing-track",
      status: "pass",
      reason: "forged claim",
    });
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.scorecardTrackMissing);
  });

  test("missing_metrics", () => {
    const { manifest } = baseFixture();
    delete candidateReceipt(manifest, "tier-ladder").metrics;
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.missingMetrics);
  });

  test("metric_invalid", () => {
    const { manifest } = baseFixture();
    const receipt = candidateReceipt(manifest, "tier-ladder");
    receipt.metrics.tiers.A.allSeven = "eighty-three";
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.metricInvalid);
  });

  test("threshold_not_met (Tier A floor, SciFact delta, LongMemEval _abs, abstention G3, graph false merge, ops recallParity)", () => {
    const tierFloor = baseFixture().manifest;
    candidateReceipt(tierFloor, "tier-ladder").metrics.tiers.A.allSeven = 82.0;
    expect(errorCodes(tierFloor)).toContain(THRESHOLD_REASON_CODES.thresholdNotMet);

    const scifactDelta = baseFixture().manifest;
    const scifactB0 = scifactDelta.tracks[1].receipts.find((r: any) => r.arm === "B0");
    scifactB0.metrics.beir.scifact.ndcg10 = 0.73;
    candidateReceipt(scifactDelta, "external-beir-scifact").metrics.beir.scifact.ndcg10 = 0.76;
    expect(errorCodes(scifactDelta)).toContain(THRESHOLD_REASON_CODES.thresholdNotMet);

    const absRegression = baseFixture().manifest;
    candidateReceipt(absRegression, "longmemeval-s").metrics.longmemeval._abs = { correct: 28, total: 30 };
    const absResult = verifyQualificationThresholds(absRegression);
    expect(absResult.errors.map((issue) => issue.code)).toContain(THRESHOLD_REASON_CODES.thresholdNotMet);
    expect(absResult.metricChecks.some((check) => check.id === "longmemeval.abs_no_regression" && !check.passed)).toBe(true);

    const abstention = baseFixture().manifest;
    candidateReceipt(abstention, "abstention-g3").metrics.abstention.falseAbstentions = 2;
    const abstentionResult = verifyQualificationThresholds(abstention);
    expect(abstentionResult.metricChecks.some((check) => check.id === "abstention.g3.false_abstentions" && !check.passed)).toBe(true);

    const graph = baseFixture().manifest;
    candidateReceipt(graph, "graph-quality").metrics.graph.entityResolution.falseMergesCount = 1;
    expect(errorCodes(graph)).toContain(THRESHOLD_REASON_CODES.thresholdNotMet);

    const ops = baseFixture().manifest;
    candidateReceipt(ops, "ops-scale-10k").metrics.opsScale.recallParity = false;
    const opsResult = verifyQualificationThresholds(ops);
    expect(opsResult.errors.map((issue) => issue.code)).toContain(THRESHOLD_REASON_CODES.thresholdNotMet);
    expect(opsResult.metricChecks.some((check) => check.id === "ops_scale.10k_recall_parity" && !check.passed)).toBe(true);
  });

  test("tier_monotonicity_violation", () => {
    const { manifest } = baseFixture();
    const receipt = candidateReceipt(manifest, "tier-ladder");
    receipt.metrics.tiers.A.allSeven = 90.0;
    receipt.metrics.tiers.B.allSeven = 86.0;
    receipt.metrics.tiers.C.allSeven = 89.5;
    const result = verifyQualificationThresholds(manifest);
    expect(result.errors.map((issue) => issue.code)).toContain(
      THRESHOLD_REASON_CODES.tierMonotonicityViolation,
    );
    expect(result.metricChecks.some((check) => check.id === "ladder.monotonicity_a_b_c" && !check.passed)).toBe(true);
  });

  test("paired_arrays_invalid", () => {
    const { manifest } = baseFixture();
    const receipt = candidateReceipt(manifest, "external-beir-scifact");
    receipt.metrics = {
      beir: {
        scifact: {
          ndcg10: 0.76,
          paired: { candidate: [0.8, 0.79], baseline: [0.7] },
        },
      },
    };
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.pairedArraysInvalid);
  });

  test("paired_confidence_lower_bound_failed", () => {
    const { manifest } = baseFixture();
    const receipt = candidateReceipt(manifest, "external-beir-scifact");
    receipt.metrics.beir.scifact.pairedDeltas = [-0.02, -0.01, -0.03, -0.015];
    delete receipt.metrics.beir.scifact.pairedLowerBound;
    const result = verifyQualificationThresholds(manifest);
    expect(result.errors.map((issue) => issue.code)).toContain(
      THRESHOLD_REASON_CODES.pairedConfidenceLowerBoundFailed,
    );
    expect(result.metricChecks.some((check) => check.id === "beir.scifact.paired_lower_bound" && !check.passed)).toBe(true);
  });

  test("post_seal_drift", () => {
    const { manifest } = baseFixture();
    const result = verifyQualificationThresholds(manifest, {
      currentTreeDigest: sha256Hex("product-tree-edited-after-seal"),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map((issue) => issue.code)).toContain(THRESHOLD_REASON_CODES.postSealDrift);
    expect(result.summary.driftChecked).toBe(true);

    const missingExpected = baseFixture().manifest;
    delete missingExpected.candidate.treeDigest;
    expect(errorCodes(missingExpected, { currentTreeDigest: TREE_DIGEST })).toContain(
      THRESHOLD_REASON_CODES.postSealDrift,
    );
  });

  test("mock_promoted_to_live (runKind mock, fixture, and mock flag)", () => {
    const mock = baseFixture().manifest;
    candidateReceipt(mock, "tier-ladder").runKind = "mock";
    expect(errorCodes(mock)).toContain(THRESHOLD_REASON_CODES.mockPromotedToLive);

    const fixture = baseFixture().manifest;
    candidateReceipt(fixture, "external-beir-scifact").runKind = "fixture";
    expect(errorCodes(fixture)).toContain(THRESHOLD_REASON_CODES.mockPromotedToLive);

    const flag = baseFixture().manifest;
    candidateReceipt(flag, "ops-scale-10k").mock = true;
    expect(errorCodes(flag)).toContain(THRESHOLD_REASON_CODES.mockPromotedToLive);
  });

  test("degraded_promoted_to_live", () => {
    const { manifest } = baseFixture();
    const receipt = candidateReceipt(manifest, "longmemeval-s");
    receipt.degraded = true;
    receipt.fallbackUsed = true;
    receipt.degradedReasons = ["dense reranker unavailable; lexical fallback used"];
    receipt.healthy = true;
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.degradedPromotedToLive);
  });

  test("partial_promoted_to_live", () => {
    const { manifest } = baseFixture();
    candidateReceipt(manifest, "ops-scale-10k").status = "partial";
    expect(errorCodes(manifest)).toContain(THRESHOLD_REASON_CODES.partialPromotedToLive);
  });

  test("duplicate_split_hash_across_suites", () => {
    const { manifest } = baseFixture();
    manifest.tracks[1].splitHash = manifest.tracks[0].splitHash;
    const result = verifyQualificationThresholds(manifest);
    expect(result.errors.map((issue) => issue.code)).toContain(
      THRESHOLD_REASON_CODES.duplicateSplitHashAcrossSuites,
    );
    expect(result.summary.duplicateSplitHashChecked).toBe(true);
  });
});
