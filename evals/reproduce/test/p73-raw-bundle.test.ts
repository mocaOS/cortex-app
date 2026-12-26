import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  P73_RAW_BUNDLE_SCHEMA,
  buildRawLinkedBundle,
  verifyRawShardCompleteness,
  type RawBundleBuildInput,
  type RawItemRow,
  type RawShardInput,
} from "../src/p73-raw-bundle.ts";

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const cleanup: Array<() => void> = [];
afterAll(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Bytes(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function row(
  queryId: string,
  overrides: Partial<RawItemRow> = {},
): RawItemRow {
  return {
    trackId: "ladder",
    arm: "candidate",
    queryId,
    clusterId: "cluster-a",
    budget: 2000,
    trial: 0,
    status: "pass",
    score: 0.5,
    latencyMs: 12,
    ...overrides,
  };
}

function shard(
  overrides: Partial<RawShardInput> = {},
): RawShardInput {
  return {
    shardIndex: 0,
    totalShards: 1,
    suiteId: "tier-ladder",
    trackId: "ladder",
    arm: "candidate",
    candidateTree: "tree-candidate",
    splitHash: "split-hash-v1",
    datasetSha256: "dataset-sha-v1",
    argv: ["bun", "--no-env-file", "run", "evals/tier-ladder/src/run.ts"],
    cacheOff: true,
    modelRevisions: { embedder: "bge-small@rev-1", reader: "gpt@2026-01" },
    rows: [row("q-001"), row("q-002")],
    ...overrides,
  };
}

function input(overrides: Partial<RawBundleBuildInput> = {}): RawBundleBuildInput {
  return {
    bundleId: "bundle-w73",
    expectedCandidateTree: "tree-candidate",
    expectedPackageDigest: "package-sha-1",
    referenceTreeDigests: { B0: "tree-b0", B1: "tree-b1" },
    shards: [shard()],
    ...overrides,
  };
}

function multiShardInput(): RawBundleBuildInput {
  return input({
    shards: [
      shard({
        shardIndex: 0,
        totalShards: 3,
        rows: [
          row("q-001", { status: "pass", score: 0.9 }),
          row("q-002", { status: "fail", score: 0.4, clusterId: "cluster-b" }),
        ],
      }),
      shard({
        shardIndex: 1,
        totalShards: 3,
        rows: [
          row("q-003", { status: "pass", score: 1.0 }),
          row("q-004", { status: "skip", score: 0 }),
          row("q-005", { status: "timeout", score: 0 }),
        ],
      }),
      shard({
        shardIndex: 2,
        totalShards: 3,
        rows: [
          row("q-006", { status: "unavailable", score: 0 }),
          row("q-007", {
            status: "pass",
            score: 0.7,
            serializedTokens: 123,
            totalTokens: 456,
            artifactDigest: "artifact-digest-1",
            metadata: { note: "raw-row" },
          }),
        ],
      }),
    ],
  });
}

describe("p73 raw linked bundle", () => {
  test("builds deterministic per-track provenance from complete multi-shard rows", () => {
    const fixture = multiShardInput();
    const result = buildRawLinkedBundle(fixture);

    expect(result.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.bundleId).toBe("bundle-w73");
    expect(result.candidateTree).toBe("tree-candidate");
    expect(result.packageDigest).toBe("package-sha-1");
    expect(result.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);

    const track = result.tracks.ladder!;
    expect(track.trackId).toBe("ladder");
    expect(track.suiteId).toBe("tier-ladder");
    expect(track.splitHash).toBe("split-hash-v1");
    expect(track.datasetSha256).toBe("dataset-sha-v1");
    expect(track.expectedShards).toBe(3);
    expect(track.receivedShards).toBe(3);
    expect(track.uniqueQueryIds).toEqual([
      "q-001",
      "q-002",
      "q-003",
      "q-004",
      "q-005",
      "q-006",
      "q-007",
    ]);
    expect(track.duplicateQueryIds).toEqual([]);
    expect(track.counts).toEqual({
      pass: 3,
      fail: 1,
      skip: 1,
      timeout: 1,
      unavailable: 1,
      total: 7,
    });
    // Scored rows are pass/fail rows; skip/timeout/unavailable are counted but unscored.
    expect(track.meanScore).toBeCloseTo((0.9 + 0.4 + 1.0 + 0.7) / 4, 12);
    expect(track.rawArtifactSha256).toMatch(/^[0-9a-f]{64}$/u);

    const second = buildRawLinkedBundle(fixture);
    expect(second.manifestSha256).toBe(result.manifestSha256);
    expect(second.tracks).toEqual(result.tracks);

    const reordered = buildRawLinkedBundle({
      ...fixture,
      shards: [...fixture.shards].reverse().map((entry) => ({
        ...entry,
        rows: [...entry.rows].reverse(),
      })),
    });
    expect(reordered.ok).toBe(true);
    expect(reordered.tracks).toEqual(result.tracks);
    expect(reordered.manifestSha256).toBe(result.manifestSha256);
  });

  test("writes raw artifacts and manifest when outDir is supplied", () => {
    const outDir = tempDir("p73-raw-bundle-out-");
    const fixture = multiShardInput();
    const result = buildRawLinkedBundle(fixture, { outDir });

    expect(result.ok).toBe(true);
    expect(existsSync(join(outDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "raw", "ladder.json"))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(outDir, "manifest.json"), "utf8"),
    ) as Record<string, any>;
    expect(manifest.schema).toBe(P73_RAW_BUNDLE_SCHEMA);
    expect(manifest.manifestSha256).toBe(result.manifestSha256);
    expect(manifest.ok).toBe(true);
    expect(manifest.errors).toEqual([]);
    expect(manifest.bundleId).toBe("bundle-w73");
    expect(manifest.candidateTree).toBe("tree-candidate");
    expect(manifest.packageDigest).toBe("package-sha-1");
    expect(manifest.referenceTreeDigests).toEqual({
      B0: "tree-b0",
      B1: "tree-b1",
    });
    expect(manifest.tracks.ladder).toEqual(result.tracks.ladder);
    expect(manifest.rawArtifacts.ladder.path).toBe("raw/ladder.json");
    expect(manifest.rawArtifacts.ladder.sha256).toBe(
      result.tracks.ladder!.rawArtifactSha256,
    );

    const rawBytes = readFileSync(join(outDir, "raw", "ladder.json"));
    expect(sha256Bytes(rawBytes)).toBe(result.tracks.ladder!.rawArtifactSha256);
    const rawArtifact = JSON.parse(rawBytes.toString("utf8")) as Record<string, any>;
    expect(rawArtifact.trackId).toBe("ladder");
    expect(rawArtifact.shards).toHaveLength(3);
    expect(rawArtifact.shards[0].rows).toHaveLength(2);

    // Deterministic across a second build into a different directory.
    const otherDir = tempDir("p73-raw-bundle-out2-");
    const second = buildRawLinkedBundle(fixture, { outDir: otherDir });
    expect(second.manifestSha256).toBe(result.manifestSha256);
    expect(readFileSync(join(otherDir, "manifest.json"), "utf8")).toBe(
      readFileSync(join(outDir, "manifest.json"), "utf8"),
    );
    expect(readFileSync(join(otherDir, "raw", "ladder.json"))).toEqual(rawBytes);
  });

  test("validates shard index completeness per track+arm", () => {
    expect(
      verifyRawShardCompleteness(multiShardInput().shards, "tree-candidate"),
    ).toEqual({ ok: true, errors: [] });

    const missing = multiShardInput().shards.filter(
      (entry) => entry.shardIndex !== 1,
    );
    const missingResult = verifyRawShardCompleteness(missing, "tree-candidate");
    expect(missingResult.ok).toBe(false);
    expect(
      missingResult.errors.some((error) => error.code === "missing_shard"),
    ).toBe(true);
    expect(
      missingResult.errors.some(
        (error) => error.trackId === "ladder" && error.message.includes("1"),
      ),
    ).toBe(true);

    const duplicated = [
      ...multiShardInput().shards,
      shard({ shardIndex: 2, totalShards: 3 }),
    ];
    const duplicateResult = verifyRawShardCompleteness(
      duplicated,
      "tree-candidate",
    );
    expect(duplicateResult.ok).toBe(false);
    expect(
      duplicateResult.errors.some((error) => error.code === "duplicate_shard"),
    ).toBe(true);

    const stale = buildRawLinkedBundle(
      input({ expectedCandidateTree: "tree-expected-other" }),
    );
    expect(stale.ok).toBe(false);
    expect(
      stale.errors.some((error) => error.code === "stale_candidate_tree"),
    ).toBe(true);

    const staleVerify = verifyRawShardCompleteness(
      multiShardInput().shards,
      "tree-other",
    );
    expect(staleVerify.ok).toBe(false);
    expect(
      staleVerify.errors.every((error) => error.code === "stale_candidate_tree"),
    ).toBe(true);

    const empty = verifyRawShardCompleteness([], "tree-candidate");
    expect(empty.ok).toBe(false);
    expect(empty.errors.length).toBeGreaterThan(0);

    const badIndex = verifyRawShardCompleteness(
      [shard({ shardIndex: 3, totalShards: 3 })],
      "tree-candidate",
    );
    expect(badIndex.ok).toBe(false);
    expect(
      badIndex.errors.some((error) => error.code === "invalid_shard_index"),
    ).toBe(true);
  });

  test("rejects duplicate queryId within track+arm but allows it across arms", () => {
    const duplicateArm = buildRawLinkedBundle(
      input({
        shards: [
          shard({
            rows: [row("q-001"), row("q-001", { trial: 1 })],
          }),
        ],
      }),
    );
    expect(duplicateArm.ok).toBe(false);
    expect(
      duplicateArm.errors.some((error) => error.code === "duplicate_query_id"),
    ).toBe(true);
    expect(duplicateArm.tracks.ladder!.duplicateQueryIds).toEqual(["q-001"]);

    const acrossArms = buildRawLinkedBundle(
      input({
        shards: [
          shard({
            arm: "B0",
            totalShards: 2,
            shardIndex: 0,
            rows: [row("q-001", { arm: "B0", score: 0.4 })],
          }),
          shard({
            arm: "B0",
            totalShards: 2,
            shardIndex: 1,
            rows: [row("q-002", { arm: "B0", score: 0.5 })],
          }),
          shard({
            arm: "candidate",
            totalShards: 2,
            shardIndex: 0,
            rows: [row("q-001", { arm: "candidate", score: 0.8 })],
          }),
          shard({
            arm: "candidate",
            totalShards: 2,
            shardIndex: 1,
            rows: [row("q-002", { arm: "candidate", score: 0.9 })],
          }),
        ],
      }),
    );
    expect(acrossArms.ok).toBe(true);
    expect(acrossArms.errors).toEqual([]);
    const track = acrossArms.tracks.ladder!;
    expect(track.duplicateQueryIds).toEqual([]);
    expect(track.uniqueQueryIds).toEqual(["q-001", "q-002"]);
    expect(track.expectedShards).toBe(4);
    expect(track.receivedShards).toBe(4);
    expect(track.counts.total).toBe(4);
    expect(track.meanScore).toBeCloseTo((0.4 + 0.5 + 0.8 + 0.9) / 4, 12);
  });

  test("rejects summary-only inputs and suite-level placeholder query ids", () => {
    const emptyRows = buildRawLinkedBundle(
      input({ shards: [shard({ rows: [] })] }),
    );
    expect(emptyRows.ok).toBe(false);
    expect(
      emptyRows.errors.some(
        (error) =>
          error.code === "summary_only" && /no raw rows/u.test(error.message),
      ),
    ).toBe(true);

    for (const placeholderId of [
      "tier-ladder",
      "ladder",
      "suite:ladder",
      "suite-level",
      "summary",
      "__summary__",
      "all_queries",
      "placeholder-1",
    ]) {
      const result = buildRawLinkedBundle(
        input({
          shards: [
            shard({
              rows: [row(placeholderId)],
            }),
          ],
        }),
      );
      expect(result.ok).toBe(false);
      expect(
        result.errors.some(
          (error) =>
            error.code === "summary_only" &&
            /placeholder/u.test(error.message),
        ),
      ).toBe(true);
    }

    const flagged = buildRawLinkedBundle(
      input({ summaryOnlyRejected: true }),
    );
    expect(flagged.ok).toBe(false);
    expect(flagged.errors.some((error) => error.code === "summary_only")).toBe(
      true,
    );

    // Legitimate item ids with token-like names still pass.
    const legitimate = buildRawLinkedBundle(
      input({
        shards: [
          shard({
            rows: [
              row("ladder-a-all-seven"),
              row("q-002"),
            ],
          }),
        ],
      }),
    );
    expect(legitimate.ok).toBe(true);
  });

  test("rejects inconsistent track metadata and invalid rows", () => {
    const mixedMetadata = buildRawLinkedBundle(
      input({
        shards: [
          shard({ shardIndex: 0, totalShards: 2, rows: [row("q-001")] }),
          shard({
            shardIndex: 1,
            totalShards: 2,
            splitHash: "split-hash-other",
            rows: [row("q-002")],
          }),
        ],
      }),
    );
    expect(mixedMetadata.ok).toBe(false);
    expect(
      mixedMetadata.errors.some(
        (error) => error.code === "inconsistent_track_metadata",
      ),
    ).toBe(true);

    const invalidRows = buildRawLinkedBundle(
      input({
        shards: [
          shard({
            rows: [
              row("q-001", { status: "mystery" as RawItemRow["status"] }),
              row("q-002", { arm: "other-arm" }),
              row("   "),
            ],
          }),
        ],
      }),
    );
    expect(invalidRows.ok).toBe(false);
    expect(
      invalidRows.errors.some((error) => error.code === "invalid_row"),
    ).toBe(true);
    expect(
      invalidRows.errors.some((error) => error.code === "row_shard_mismatch"),
    ).toBe(true);
        expect(invalidRows.errors.every((error) => error.trackId === "ladder")).toBe(
      true,
    );
  });

  test("writes nothing when the bundle is rejected", () => {
    const outDir = tempDir("p73-raw-bundle-rejected-");
    const result = buildRawLinkedBundle(
      input({ expectedCandidateTree: "stale-tree" }),
      { outDir },
    );
    expect(result.ok).toBe(false);
    expect(existsSync(join(outDir, "manifest.json"))).toBe(false);
    expect(existsSync(join(outDir, "raw"))).toBe(false);
  });
});
