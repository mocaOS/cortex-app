/**
 * P73 raw linked bundle negative controls.
 *
 * Independent consumer of the frozen p73-raw-bundle contract. Every control
 * asserts that incomplete, duplicated, stale or summary-only receipts are
 * rejected with ok: false and a non-empty structured errors array.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_RAW_BUNDLE_SCHEMA,
  buildRawLinkedBundle,
  verifyRawShardCompleteness,
  type RawBundleBuildInput,
  type RawBundleBuildResult,
  type RawItemRow,
  type RawShardInput,
} from "../src/p73-raw-bundle.ts";

const CANDIDATE_TREE = "1".repeat(40);
const STALE_TREE = "2".repeat(40);
const EXPECTED_PACKAGE_DIGEST = "3".repeat(64);
const SPLIT_HASH = "4".repeat(64);
const DATASET_SHA256 = "5".repeat(64);
const ARTIFACT_DIGEST = "6".repeat(64);
const SUITE_ID = "raw-suite";
const TRACK_ID = "raw-track";
const ARM = "candidate";

const MODEL_REVISIONS: Record<string, string> = {
  worker: "model-rev-a",
  embedder: "model-rev-b",
};
const ARGV: readonly string[] = ["bun", "test", "evals/reproduce/test/p73-raw-bundle.test.ts"];

function makeRow(queryId: string, overrides: Partial<RawItemRow> = {}): RawItemRow {
  return {
    trackId: TRACK_ID,
    arm: ARM,
    queryId,
    clusterId: `cluster-${queryId}`,
    budget: 4096,
    trial: 0,
    status: "pass",
    score: 1,
    latencyMs: 12.5,
    serializedTokens: 100,
    totalTokens: 120,
    artifactDigest: ARTIFACT_DIGEST,
    metadata: { source: "raw-negative-control" },
    ...overrides,
  };
}

function makeShard(
  shardIndex: number,
  queryIds: readonly string[],
  overrides: Partial<RawShardInput> = {},
): RawShardInput {
  return {
    shardIndex,
    totalShards: 3,
    suiteId: SUITE_ID,
    trackId: TRACK_ID,
    arm: ARM,
    candidateTree: CANDIDATE_TREE,
    splitHash: SPLIT_HASH,
    datasetSha256: DATASET_SHA256,
    argv: ARGV,
    cacheOff: true,
    modelRevisions: { ...MODEL_REVISIONS },
    rows: queryIds.map((queryId) => makeRow(queryId)),
    ...overrides,
  };
}

function completeShards(): RawShardInput[] {
  return [
    makeShard(0, ["q-001", "q-002"]),
    makeShard(1, ["q-003", "q-004"]),
    makeShard(2, ["q-005", "q-006"]),
  ];
}

function makeInput(
  shards: readonly RawShardInput[],
  overrides: Partial<RawBundleBuildInput> = {},
): RawBundleBuildInput {
  return {
    bundleId: "p73-raw-bundle-negative",
    expectedCandidateTree: CANDIDATE_TREE,
    expectedPackageDigest: EXPECTED_PACKAGE_DIGEST,
    referenceTreeDigests: {
      B0: "7".repeat(40),
      B1: "8".repeat(40),
      S72: "9".repeat(40),
      S0: "a".repeat(40),
    },
    shards,
    ...overrides,
  };
}

function expectNonEmptyStructuredErrors(
  errors: ReadonlyArray<{ code: string; trackId?: string; message: string }>,
): void {
  expect(Array.isArray(errors)).toBe(true);
  expect(errors.length).toBeGreaterThan(0);
  for (const error of errors) {
    expect(typeof error.code).toBe("string");
    expect(error.code.length).toBeGreaterThan(0);
    expect(typeof error.message).toBe("string");
    expect(error.message.length).toBeGreaterThan(0);
  }
}

function expectBuildRejected(input: RawBundleBuildInput): RawBundleBuildResult {
  const result = buildRawLinkedBundle(input);
  expect(result.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
  expect(result.ok).toBe(false);
  expectNonEmptyStructuredErrors(result.errors);
  return result;
}

function expectCompletenessRejected(
  shards: readonly RawShardInput[],
  expectedTree: string,
): void {
  const result = verifyRawShardCompleteness(shards, expectedTree);
  expect(result.ok).toBe(false);
  expectNonEmptyStructuredErrors(result.errors);
}

describe("p73-raw-bundle negative controls", () => {
  test("schema constant is the frozen contract value", () => {
    expect(P73_RAW_BUNDLE_SCHEMA).toBe("cortex/p73-raw-bundle@1");
  });

  test("missing shard 1 of 3 is rejected", () => {
    const shards = completeShards();
    const withoutShardOne = [shards[0]!, shards[2]!];

    expectBuildRejected(makeInput(withoutShardOne));
    expectCompletenessRejected(withoutShardOne, CANDIDATE_TREE);
  });

  test("repeated queryId across shards in the same track and arm is rejected", () => {
    const shards: RawShardInput[] = [
      makeShard(0, ["q-001", "q-002"]),
      makeShard(1, ["q-002", "q-004"]),
      makeShard(2, ["q-005", "q-006"]),
    ];

    expectBuildRejected(makeInput(shards));
    expectCompletenessRejected(shards, CANDIDATE_TREE);
  });

  test("stale candidateTree differing from expectedCandidateTree is rejected", () => {
    const staleShards = completeShards().map((shard) => ({
      ...shard,
      candidateTree: STALE_TREE,
    }));

    expectBuildRejected(makeInput(staleShards));
    expectCompletenessRejected(staleShards, CANDIDATE_TREE);
  });

  test("summary-only receipt with rows: [] is rejected", () => {
    const summaryShards: RawShardInput[] = [
      makeShard(0, [], { totalShards: 1, rows: [] }),
    ];

    expectBuildRejected(makeInput(summaryShards, { summaryOnlyRejected: true }));
    expectCompletenessRejected(summaryShards, CANDIDATE_TREE);
  });

  test("summary-only receipt with a single suite-name token is rejected", () => {
    const tokenShards: RawShardInput[] = [
      makeShard(0, [SUITE_ID], { totalShards: 1 }),
    ];

    expectBuildRejected(makeInput(tokenShards, { summaryOnlyRejected: true }));
    expectCompletenessRejected(tokenShards, CANDIDATE_TREE);
  });
});
