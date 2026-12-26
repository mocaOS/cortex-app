import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  P73_RAW_BUNDLE_SCHEMA,
  buildRawLinkedBundle,
  verifyRawShardCompleteness,
  type RawBundleBuildInput,
  type RawItemRow,
  type RawShardInput,
  type RawTrackProvenance,
} from "../src/p73-raw-bundle.ts";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const SUITE_ID = "tier-ladder";
const TOTAL_SHARDS = 3;

const EXPECTED_CANDIDATE_TREE = sha256(
  "candidate tree: cortex p73 raw bundle positive control fixture",
);
const EXPECTED_PACKAGE_DIGEST = sha256(
  "package lock: cortex p73 raw bundle positive control fixture",
);
const REFERENCE_TREE_DIGESTS: Record<string, string> = {
  B0: sha256("reference tree B0: cortex p73 raw bundle positive control fixture"),
  B1: sha256("reference tree B1: cortex p73 raw bundle positive control fixture"),
};
const MODEL_REVISIONS: Record<string, string> = {
  embedder: "onnx:granite-97m@rev-2026-11-14",
  reranker: "onnx:ms-marco-minilm@rev-2026-11-14",
  reader: "litellm/ds41-flash-local@rev-2026-12-19",
};

type RowSpec = {
  queryId: string;
  clusterId: string;
  budget: number;
  trial: number;
  status: RawItemRow["status"];
  score: number;
  latencyMs: number;
  serializedTokens: number;
  totalTokens: number;
};

type TrackFixture = {
  trackId: string;
  rowsByShard: readonly (readonly RowSpec[])[];
};

// Two tracks, each split into three complete shards. Query IDs are distinct
// across every shard of every track. The exit/fail/skip mix per track is:
// ladder-a: 4 pass / 2 fail / 3 skip, mean 0.625
// ladder-b: 3 pass / 3 fail / 3 skip, mean 0.5
// Skipped rows carry the pass/fail mean so both "all rows" and "non-skip rows"
// mean-score conventions reconcile to the same exact value.
const TRACK_FIXTURES: readonly TrackFixture[] = [
  {
    trackId: "ladder-a",
    rowsByShard: [
      [
        {
          queryId: "ladder-a-q001",
          clusterId: "cluster-a1",
          budget: 4096,
          trial: 1,
          status: "pass",
          score: 1,
          latencyMs: 812,
          serializedTokens: 1280,
          totalTokens: 1540,
        },
        {
          queryId: "ladder-a-q002",
          clusterId: "cluster-a1",
          budget: 1024,
          trial: 2,
          status: "fail",
          score: 0.25,
          latencyMs: 1640,
          serializedTokens: 512,
          totalTokens: 768,
        },
        {
          queryId: "ladder-a-q003",
          clusterId: "cluster-a2",
          budget: 4096,
          trial: 3,
          status: "skip",
          score: 0.625,
          latencyMs: 37,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
      [
        {
          queryId: "ladder-a-q004",
          clusterId: "cluster-a2",
          budget: 1024,
          trial: 3,
          status: "pass",
          score: 1,
          latencyMs: 690,
          serializedTokens: 1024,
          totalTokens: 1310,
        },
        {
          queryId: "ladder-a-q005",
          clusterId: "cluster-a3",
          budget: 4096,
          trial: 1,
          status: "fail",
          score: 0,
          latencyMs: 2210,
          serializedTokens: 1820,
          totalTokens: 2140,
        },
        {
          queryId: "ladder-a-q006",
          clusterId: "cluster-a3",
          budget: 1024,
          trial: 2,
          status: "skip",
          score: 0.625,
          latencyMs: 28,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
      [
        {
          queryId: "ladder-a-q007",
          clusterId: "cluster-a1",
          budget: 4096,
          trial: 2,
          status: "pass",
          score: 0.75,
          latencyMs: 735,
          serializedTokens: 1180,
          totalTokens: 1460,
        },
        {
          queryId: "ladder-a-q008",
          clusterId: "cluster-a2",
          budget: 1024,
          trial: 1,
          status: "pass",
          score: 0.75,
          latencyMs: 910,
          serializedTokens: 640,
          totalTokens: 920,
        },
        {
          queryId: "ladder-a-q009",
          clusterId: "cluster-a3",
          budget: 4096,
          trial: 3,
          status: "skip",
          score: 0.625,
          latencyMs: 45,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
    ],
  },
  {
    trackId: "ladder-b",
    rowsByShard: [
      [
        {
          queryId: "ladder-b-q001",
          clusterId: "cluster-b1",
          budget: 1024,
          trial: 1,
          status: "pass",
          score: 1,
          latencyMs: 745,
          serializedTokens: 1024,
          totalTokens: 1300,
        },
        {
          queryId: "ladder-b-q002",
          clusterId: "cluster-b1",
          budget: 4096,
          trial: 1,
          status: "fail",
          score: 0.25,
          latencyMs: 1980,
          serializedTokens: 1560,
          totalTokens: 1890,
        },
        {
          queryId: "ladder-b-q003",
          clusterId: "cluster-b2",
          budget: 1024,
          trial: 2,
          status: "skip",
          score: 0.5,
          latencyMs: 31,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
      [
        {
          queryId: "ladder-b-q004",
          clusterId: "cluster-b2",
          budget: 4096,
          trial: 2,
          status: "pass",
          score: 0.5,
          latencyMs: 1120,
          serializedTokens: 1220,
          totalTokens: 1500,
        },
        {
          queryId: "ladder-b-q005",
          clusterId: "cluster-b3",
          budget: 1024,
          trial: 3,
          status: "fail",
          score: 0.5,
          latencyMs: 1765,
          serializedTokens: 700,
          totalTokens: 980,
        },
        {
          queryId: "ladder-b-q006",
          clusterId: "cluster-b3",
          budget: 4096,
          trial: 3,
          status: "skip",
          score: 0.5,
          latencyMs: 40,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
      [
        {
          queryId: "ladder-b-q007",
          clusterId: "cluster-b1",
          budget: 1024,
          trial: 2,
          status: "pass",
          score: 0.5,
          latencyMs: 980,
          serializedTokens: 860,
          totalTokens: 1150,
        },
        {
          queryId: "ladder-b-q008",
          clusterId: "cluster-b2",
          budget: 4096,
          trial: 1,
          status: "fail",
          score: 0.25,
          latencyMs: 2050,
          serializedTokens: 1680,
          totalTokens: 2030,
        },
        {
          queryId: "ladder-b-q009",
          clusterId: "cluster-b3",
          budget: 1024,
          trial: 1,
          status: "skip",
          score: 0.5,
          latencyMs: 33,
          serializedTokens: 0,
          totalTokens: 0,
        },
      ],
    ],
  },
];

function makeRow(trackId: string, spec: RowSpec): RawItemRow {
  const artifactDigest = sha256(
    [
      "raw-artifact",
      SUITE_ID,
      trackId,
      spec.queryId,
      spec.clusterId,
      String(spec.budget),
      String(spec.trial),
      spec.status,
      String(spec.score),
      String(spec.latencyMs),
      String(spec.serializedTokens),
      String(spec.totalTokens),
    ].join("|"),
  );
  return {
    trackId,
    arm: "candidate",
    queryId: spec.queryId,
    clusterId: spec.clusterId,
    budget: spec.budget,
    trial: spec.trial,
    status: spec.status,
    score: spec.score,
    latencyMs: spec.latencyMs,
    serializedTokens: spec.serializedTokens,
    totalTokens: spec.totalTokens,
    artifactDigest,
    metadata: {
      suiteId: SUITE_ID,
      cacheOff: true,
      source: "shard-row",
    },
  };
}

function makeShardsForTrack(fixture: TrackFixture): RawShardInput[] {
  const queryIds = fixture.rowsByShard
    .flat()
    .map((spec) => spec.queryId)
    .sort();
  const splitHash = sha256(
    `split|${SUITE_ID}|${fixture.trackId}|${queryIds.join(",")}`,
  );
  const datasetSha256 = sha256(
    `dataset|${SUITE_ID}|${fixture.trackId}|v1|${queryIds.length}`,
  );

  return fixture.rowsByShard.map((specs, shardIndex) => ({
    shardIndex,
    totalShards: TOTAL_SHARDS,
    suiteId: SUITE_ID,
    trackId: fixture.trackId,
    arm: "candidate",
    candidateTree: EXPECTED_CANDIDATE_TREE,
    splitHash,
    datasetSha256,
    argv: [
      "bun",
      "--no-env-file",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--suite",
      SUITE_ID,
      "--track",
      fixture.trackId,
      "--shard",
      `${shardIndex}/${TOTAL_SHARDS}`,
      "--cache-off",
    ],
    cacheOff: true,
    modelRevisions: { ...MODEL_REVISIONS },
    rows: specs.map((spec) => makeRow(fixture.trackId, spec)),
  }));
}

function makeInput(): RawBundleBuildInput {
  return {
    bundleId: "p73-raw-positive-bundle",
    expectedCandidateTree: EXPECTED_CANDIDATE_TREE,
    expectedPackageDigest: EXPECTED_PACKAGE_DIGEST,
    referenceTreeDigests: { ...REFERENCE_TREE_DIGESTS },
    shards: TRACK_FIXTURES.flatMap(makeShardsForTrack),
  };
}

type RecomputedTrack = {
  counts: RawTrackProvenance["counts"];
  uniqueQueryIds: string[];
  duplicateQueryIds: string[];
  meanScore: number;
  meanScoredScore: number;
  suiteId: string;
  splitHash: string;
  datasetSha256: string;
  expectedShards: number;
  receivedShards: number;
};

function recomputeTrackFromInput(
  input: RawBundleBuildInput,
  trackId: string,
): RecomputedTrack {
  const shards = input.shards.filter((shard) => shard.trackId === trackId);
  if (shards.length === 0) {
    throw new Error(`fixture is missing shards for ${trackId}`);
  }

  const rows = shards.flatMap((shard) => shard.rows);
  const counts: RawTrackProvenance["counts"] = {
    pass: 0,
    fail: 0,
    skip: 0,
    timeout: 0,
    unavailable: 0,
    total: rows.length,
  };
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  let totalScore = 0;
  let scoredScore = 0;
  let scoredCount = 0;

  for (const row of rows) {
    counts[row.status] += 1;
    totalScore += row.score;
    if (row.status !== "skip") {
      scoredScore += row.score;
      scoredCount += 1;
    }
    if (seen.has(row.queryId)) {
      duplicated.add(row.queryId);
    } else {
      seen.add(row.queryId);
    }
  }

  const firstShard = shards[0]!;
  for (const shard of shards) {
    if (shard.suiteId !== firstShard.suiteId) {
      throw new Error(`suiteId mismatch within ${trackId}`);
    }
    if (shard.splitHash !== firstShard.splitHash) {
      throw new Error(`splitHash mismatch within ${trackId}`);
    }
    if (shard.datasetSha256 !== firstShard.datasetSha256) {
      throw new Error(`datasetSha256 mismatch within ${trackId}`);
    }
    if (shard.totalShards !== firstShard.totalShards) {
      throw new Error(`totalShards mismatch within ${trackId}`);
    }
  }

  return {
    counts,
    uniqueQueryIds: [...seen].sort(),
    duplicateQueryIds: [...duplicated].sort(),
    meanScore: totalScore / rows.length,
    meanScoredScore: scoredScore / scoredCount,
    suiteId: firstShard.suiteId,
    splitHash: firstShard.splitHash,
    datasetSha256: firstShard.datasetSha256,
    expectedShards: firstShard.totalShards,
    receivedShards: shards.length,
  };
}

const EXPECTED_TRACK_SUMMARY: Record<
  string,
  { pass: number; fail: number; skip: number; meanScore: number }
> = {
  "ladder-a": { pass: 4, fail: 2, skip: 3, meanScore: 0.625 },
  "ladder-b": { pass: 3, fail: 3, skip: 3, meanScore: 0.5 },
};

describe("p73 raw linked bundle positive control", () => {
  test("verifyRawShardCompleteness accepts a complete 3-shard per-track suite with a matching candidate tree", () => {
    const input = makeInput();
    expect(input.shards).toHaveLength(6);

    const result = verifyRawShardCompleteness(
      input.shards,
      input.expectedCandidateTree,
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("buildRawLinkedBundle reconciles every count and mean score directly from the input rows", () => {
    const input = makeInput();
    const tmpRoot = mkdtempSync(join(tmpdir(), "p73-raw-bundle-positive-"));
    const outDir = join(tmpRoot, "out");
    mkdirSync(outDir, { recursive: true });

    try {
      const completeness = verifyRawShardCompleteness(
        input.shards,
        input.expectedCandidateTree,
      );
      expect(completeness).toEqual({ ok: true, errors: [] });

      const result = buildRawLinkedBundle(input, { outDir });

      expect(result.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.bundleId).toBe(input.bundleId);
      expect(result.candidateTree).toBe(input.expectedCandidateTree);
      expect(result.packageDigest).toBe(input.expectedPackageDigest);
      expect(result.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(outDir)).toBe(true);
      expect(readdirSync(outDir).length).toBeGreaterThan(0);

      const trackIds = Object.keys(result.tracks).sort();
      expect(trackIds).toEqual(
        TRACK_FIXTURES.map((fixture) => fixture.trackId).sort(),
      );

      for (const trackId of trackIds) {
        const expected = recomputeTrackFromInput(input, trackId);
        const summary = EXPECTED_TRACK_SUMMARY[trackId]!;

        // Recompute expected counts and mean directly from the input rows,
        // then pin them to the fixture's known status mix.
        expect(expected.counts).toEqual({
          pass: summary.pass,
          fail: summary.fail,
          skip: summary.skip,
          timeout: 0,
          unavailable: 0,
          total: 9,
        });
        expect(expected.meanScore).toBe(summary.meanScore);
        expect(expected.meanScoredScore).toBe(expected.meanScore);
        expect(expected.uniqueQueryIds).toHaveLength(9);
        expect(expected.duplicateQueryIds).toEqual([]);
        expect(expected.expectedShards).toBe(3);
        expect(expected.receivedShards).toBe(3);

        const provenance = result.tracks[trackId];
        expect(provenance).toBeDefined();
        const track = provenance!;

        expect(track.trackId).toBe(trackId);
        expect(track.suiteId).toBe(expected.suiteId);
        expect(track.splitHash).toBe(expected.splitHash);
        expect(track.datasetSha256).toBe(expected.datasetSha256);
        expect(track.expectedShards).toBe(expected.expectedShards);
        expect(track.receivedShards).toBe(expected.receivedShards);
        expect(track.duplicateQueryIds).toEqual(expected.duplicateQueryIds);
        expect([...track.uniqueQueryIds].sort()).toEqual(
          expected.uniqueQueryIds,
        );
        expect(track.uniqueQueryIds).toHaveLength(
          expected.uniqueQueryIds.length,
        );
        expect(track.counts).toEqual(expected.counts);
        expect(track.meanScore).toBeCloseTo(expected.meanScore, 12);
        expect(track.meanScore).toBeCloseTo(expected.meanScoredScore, 12);
        expect(track.rawArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(track.rawArtifactSha256).not.toBe(track.splitHash);
      }

      const rawArtifactHashes = trackIds.map(
        (trackId) => result.tracks[trackId]!.rawArtifactSha256,
      );
      expect(new Set(rawArtifactHashes).size).toBe(rawArtifactHashes.length);

      const allQueryIds = input.shards.flatMap((shard) =>
        shard.rows.map((row) => row.queryId),
      );
      expect(allQueryIds).toHaveLength(18);
      expect(new Set(allQueryIds).size).toBe(allQueryIds.length);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("keeps manifestSha256 deterministic across repeated builds into fresh temp outDirs", () => {
    const input = makeInput();
    const tmpRoot = mkdtempSync(join(tmpdir(), "p73-raw-bundle-determinism-"));
    const firstOut = join(tmpRoot, "first-out");
    const secondOut = join(tmpRoot, "second-out");
    mkdirSync(firstOut, { recursive: true });
    mkdirSync(secondOut, { recursive: true });

    try {
      const first = buildRawLinkedBundle(input, { outDir: firstOut });
      const second = buildRawLinkedBundle(input, { outDir: secondOut });

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(first.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
      expect(second.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
      expect(first.errors).toEqual([]);
      expect(second.errors).toEqual([]);
      expect(first.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(second.manifestSha256).toBe(first.manifestSha256);
      expect(second.tracks).toEqual(first.tracks);
      expect(existsSync(firstOut)).toBe(true);
      expect(existsSync(secondOut)).toBe(true);
      expect(readdirSync(firstOut).length).toBeGreaterThan(0);
      expect(readdirSync(secondOut).length).toBeGreaterThan(0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
