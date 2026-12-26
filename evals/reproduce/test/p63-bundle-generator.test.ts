/**
 * Offline tests for the deterministic raw-artifact qualification bundle
 * generator (`cortex/qualification-bundle@1`).
 *
 * Every fixture is a disposable temp tree with three local git repositories
 * (B0, B1, candidate), package.json + bun.lock, and raw per-item artifact files.
 * Zero network, zero environment reads and zero tracked-file writes.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { sha256Hex } from "../../credibility/src/manifest.ts";
import {
  QUALIFICATION_BUNDLE_SCHEMA,
  QUALIFICATION_RECEIPT_SCHEMA,
  verifyQualificationBundle,
} from "../src/p62-verifier.ts";
import {
  GENERATOR_ERROR_CODES,
  QualificationBundleError,
  buildQualificationBundle,
  computeQueryIdsDigest,
  computeRepoDigests,
  computeTrackSplitHash,
  generateQualificationBundle,
  isPlaceholderHash,
  type ArmRunSpec,
  type BuildQualificationBundleOptions,
  type ReferenceInput,
  type TrackSpec,
} from "../src/p63-bundle-generator.ts";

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

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

interface RepoFixture {
  root: string;
  version: string;
  digests: ReturnType<typeof computeRepoDigests>;
}

function makeRepo(name: string, version: string, lockText: string): RepoFixture {
  const root = join(tempDir(`cortex-bundle-${name}-`), "repo");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: `cortex-${name}`, version }, null, 2)}\n`,
  );
  writeFileSync(join(root, "bun.lock"), lockText);
  writeFileSync(join(root, "marker.txt"), `${name}\n`);
  const git = (args: string[]) =>
    spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Cortex Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Cortex Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["commit", "-q", "-m", `seed ${name}`],
  ]) {
    const run = git(args);
    if (run.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
    }
  }
  return { root, version, digests: computeRepoDigests(root) };
}

function refInput(repo: RepoFixture): ReferenceInput {
  return { root: repo.root };
}

function makeSeeds(overrides: Partial<{ bootstrapSeed: number; samplingSeed: number; resamples: number }> = {}) {
  return { bootstrapSeed: 42, samplingSeed: 43, resamples: 2000, ...overrides };
}

function makeEnv() {
  return {
    runtime: "bun 1.4.4",
    os: "linux",
    arch: "x64",
    cpuCount: 16,
    totalMemoryMb: 65536,
  };
}

function makeModels(overrides: Record<string, { model: string; revision: string; degraded?: boolean }> = {}) {
  return {
    embedder: { model: "bge-small-en-v1.5", revision: "rev-e1" },
    reranker: { model: "bge-reranker-v2-m3", revision: "rev-r1" },
    ingestModel: { model: "gpt-4o-mini", revision: "2026-01" },
    decomposerModel: { model: "gpt-4o-mini", revision: "2026-01" },
    readerModel: { model: "gpt-4o-mini", revision: "2026-01" },
    judgeModel: { model: "gpt-4o-mini", revision: "2026-01" },
    ...overrides,
  };
}

const EVALUATOR_COMMIT = "c".repeat(40);

function armSpec(
  _repo: RepoFixture,
  overrides: Partial<ArmRunSpec> = {},
): ArmRunSpec {
  return {
    argv: [
      "bun",
      "--no-env-file",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--scale",
      "standard",
      "--cache-off",
    ],
    cacheOff: true,
    seeds: makeSeeds(),
    environment: makeEnv(),
    provider: "local-cpu",
    models: makeModels(),
    evaluatorCommit: EVALUATOR_COMMIT,
    ...overrides,
  };
}

function writeRawItems(
  rawRoot: string,
  relDir: string,
  arm: "B0" | "B1" | "candidate",
  repo: RepoFixture,
  items: Array<Record<string, unknown>>,
  mode: "files" | "jsonl" | "envelope" = "files",
): void {
  const dir = join(rawRoot, relDir);
  if (mode === "files") {
    mkdirSync(dir, { recursive: true });
    for (const item of items) {
      const queryId = String(item.queryId);
      writeFile(
        join(dir, `${queryId}.json`),
        `${JSON.stringify(
          {
            arm,
            gitCommit: repo.digests.gitCommit,
            packageDigest: repo.digests.packageDigest,
            ...item,
          },
          null,
          2,
        )}\n`,
      );
    }
    return;
  }
  writeFile(
    join(rawRoot, relDir),
    mode === "jsonl"
      ? `${items
          .map((item) =>
            JSON.stringify({
              arm,
              gitCommit: repo.digests.gitCommit,
              packageDigest: repo.digests.packageDigest,
              ...item,
            }),
          )
          .join("\n")}\n`
      : `${JSON.stringify(
          {
            arm,
            gitCommit: repo.digests.gitCommit,
            packageDigest: repo.digests.packageDigest,
            // Hand-authored summaries must be ignored; counts recompute from items.
            counts: { passed: 999, skipped: 99, failed: 99, unmeasured: 99, total: 999 },
            passed: 999,
            skipped: 99,
            items,
          },
          null,
          2,
        )}\n`,
  );
}

interface Fixture {
  root: string;
  rawRoot: string;
  bundleDir: string;
  b0: RepoFixture;
  b1: RepoFixture;
  candidate: RepoFixture;
  queryIds: string[];
  options: BuildQualificationBundleOptions;
}

function makeFixture(queryIds = ["q-001", "q-002", "q-003", "q-004"]): Fixture {
  const root = tempDir("cortex-bundle-fixture-");
  const rawRoot = join(root, "raw");
  const bundleDir = join(root, "bundle");
  const b0 = makeRepo("b0", "2.2.0", "b0-lock\n");
  const b1 = makeRepo("b1", "2.2.0-b1", "b1-lock\n");
  const candidate = makeRepo("candidate", "2.2.0-candidate", "candidate-lock\n");
  const passed = queryIds.map((queryId) => ({
    queryId,
    status: "passed",
    score: 0.9,
  }));
  writeRawItems(rawRoot, "ladder/b0", "B0", b0, passed, "files");
  writeRawItems(rawRoot, "ladder/b1.jsonl", "B1", b1, passed, "jsonl");
  writeRawItems(rawRoot, "ladder/candidate.json", "candidate", candidate, passed, "envelope");
  const track: TrackSpec = {
    id: "ladder",
    suiteId: "tier-ladder",
    splitId: "standard-ladder-v1",
    arms: {
      B0: armSpec(b0, { paths: ["ladder/b0"] }),
      B1: armSpec(b1, { paths: ["ladder/b1.jsonl"] }),
      candidate: armSpec(candidate, { paths: ["ladder/candidate.json"] }),
    },
    claims: [
      {
        id: "ladder-a-all-seven",
        claim: "ladder.a.all_seven_gain",
        reason: "at least 74 and +5 over B0",
      },
    ],
  };
  const options: BuildQualificationBundleOptions = {
    bundleDir,
    repoRoot: candidate.root,
    rawRoot,
    bundleId: "qualification-bundle-positive",
    generatedAt: "2026-12-25T12:00:00.000Z",
    references: {
      B0: refInput(b0),
      B1: refInput(b1),
      candidate: refInput(candidate),
    },
    tracks: [track],
    split: { id: "standard-ladder-v1" },
  };
  return { root, rawRoot, bundleDir, b0, b1, candidate, queryIds, options };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function expectGeneratorError(fn: () => unknown, code: string): QualificationBundleError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QualificationBundleError);
    const typed = error as QualificationBundleError;
    expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error(`expected QualificationBundleError(${code})`);
}

describe("p63 raw-artifact qualification bundle generator", () => {
  test("generates a clean bundle strictly from raw per-item artifact files", () => {
    const f = makeFixture();
    const result = generateQualificationBundle(f.options);

    expect(result.bundleDir).toBe(f.bundleDir);
    expect(result.manifest.schema).toBe(QUALIFICATION_BUNDLE_SCHEMA);
    expect(result.manifest.publicSafe).toBe(true);
    expect(result.manifest.qualified).toBe(true);
    expect(result.manifest.canonicalEligible).toBe(true);
    expect(result.manifest.generator.schema).toBe(
      "cortex/qualification-bundle-generator@1",
    );
    expect(result.manifest.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(existsSync(join(f.bundleDir, "manifest.json"))).toBe(true);

    const manifestOnDisk = JSON.parse(
      readFileSync(join(f.bundleDir, "manifest.json"), "utf8"),
    ) as Record<string, any>;
    expect(manifestOnDisk.manifestSha256).toBe(result.manifestSha256);

    // Real reference digests: package.json, bun.lock, git commit/tree, tree digest.
    for (const [key, repo] of [
      ["baseline", f.b0],
      ["b1", f.b1],
      ["candidate", f.candidate],
    ] as const) {
      const reference = result.manifest[key as "baseline" | "b1" | "candidate"]!;
      expect(reference.gitCommit).toBe(repo.digests.gitCommit);
      expect(reference.gitTree).toBe(repo.digests.gitTree);
      expect(reference.treeDigest).toBe(repo.digests.treeDigest);
      expect(reference.packageDigest).toBe(
        sha256Hex(readFileSync(join(repo.root, "package.json"))),
      );
      expect(reference.bunLockDigest).toBe(
        sha256Hex(readFileSync(join(repo.root, "bun.lock"))),
      );
      expect(reference.cortexVersion).toBe(repo.version);
    }

    // Per-track split hash is derived from actual sorted query IDs.
    const track = result.manifest.tracks[0] as Record<string, any>;
    const expectedSplit = computeTrackSplitHash({
      suiteId: "tier-ladder",
      splitId: "standard-ladder-v1",
      queryIds: f.queryIds,
    });
    expect(track.splitHash).toBe(expectedSplit);
    expect(track.datasetHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(track.queryIdsHash).toBe(computeQueryIdsDigest(f.queryIds));
    expect(track.queryIds).toEqual(f.queryIds);
    expect(result.manifest.split.splitHash).toBe(expectedSplit);
    expect(track.datasetHash).not.toBe(track.splitHash);

    // Raw artifact files hashed from bytes and copied into the bundle.
    const sourceDir = join(f.rawRoot, "ladder/b0");
    for (const queryId of f.queryIds) {
      const sourceBytes = readFileSync(join(sourceDir, `${queryId}.json`));
      const copyPath = join(
        f.bundleDir,
        "raw",
        "ladder",
        "B0",
        `ladder/b0/${queryId}.json`,
      );
      expect(existsSync(copyPath)).toBe(true);
      expect(sha256Hex(readFileSync(copyPath))).toBe(sha256Hex(sourceBytes));
    }
    const declaredRaw = track.rawArtifacts as Array<Record<string, any>>;
    expect(declaredRaw.length).toBe(f.queryIds.length + 2);
    for (const artifact of declaredRaw) {
      const source = join(f.rawRoot, artifact.sourcePath);
      expect(artifact.sha256).toBe(sha256Hex(readFileSync(source)));
      expect(artifact.bytes).toBe(readFileSync(source).length);
      expect(sha256Hex(readFileSync(join(f.bundleDir, artifact.path)))).toBe(
        artifact.sha256,
      );
    }

    // Counts recomputed from items, ignoring hand-authored envelope summaries.
    expect(track.counts).toEqual({
      passed: 4,
      skipped: 0,
      failed: 0,
      unmeasured: 0,
      total: 4,
    });
    expect(track.armCounts.candidate.passed).toBe(4);
    expect(track.armCounts.B0.skipped).toBe(0);
    expect(track.armCounts.B1.total).toBe(4);

    // Receipts link to exact raw files, argv, cacheOff, seeds, env, pinned models.
    const b0Declaration = (track.receipts as any[]).find((r) => r.arm === "B0");
    const candidateDeclaration = (track.receipts as any[]).find(
      (r) => r.arm === "candidate",
    );
    expect(b0Declaration).toBeDefined();
    expect(candidateDeclaration).toBeDefined();
    expect((track.receipts as any[]).some((r) => r.arm === "B1")).toBe(false);
    const candidateReceiptPath = candidateDeclaration.path as string;
    const candidateReceiptBytes = readFileSync(
      join(f.bundleDir, candidateReceiptPath),
    );
    expect(candidateDeclaration.sha256).toBe(sha256Hex(candidateReceiptBytes));
    const candidateReceipt = JSON.parse(
      candidateReceiptBytes.toString("utf8"),
    ) as Record<string, any>;
    expect(candidateReceipt.schema).toBe(QUALIFICATION_RECEIPT_SCHEMA);
    expect(candidateReceipt.cacheOff).toBe(true);
    expect(candidateReceipt.argv).toEqual([
      "bun",
      "--no-env-file",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--scale",
      "standard",
      "--cache-off",
    ]);
    expect(candidateReceipt.seeds).toEqual({
      bootstrapSeed: 42,
      samplingSeed: 43,
      resamples: 2000,
    });
    expect(candidateReceipt.environment).toEqual(makeEnv());
    expect(candidateReceipt.models.embedder).toEqual({
      model: "bge-small-en-v1.5",
      revision: "rev-e1",
      degraded: false,
    });
    expect(candidateReceipt.gitCommit).toBe(f.candidate.digests.gitCommit);
    expect(candidateReceipt.packageDigest).toBe(f.candidate.digests.packageDigest);
    expect(candidateReceipt.counts).toEqual(track.counts);
    expect(candidateReceipt.runKind).toBe("canonical");
    expect(candidateReceipt.status).toBe("complete");
    expect(candidateReceipt.canonicalEligible).toBe(true);
    expect(candidateReceipt.qualified).toBe(true);
    expect(candidateReceipt.splitHash).toBe(expectedSplit);

    // B1 has its own bound receipt extension.
    const b1ReceiptInfo = track.b1Receipt as Record<string, any>;
    expect(b1ReceiptInfo.arm).toBe("B1");
    const b1Receipt = JSON.parse(
      readFileSync(join(f.bundleDir, b1ReceiptInfo.path), "utf8"),
    ) as Record<string, any>;
    expect(b1Receipt.arm).toBe("B1");
    expect(b1Receipt.gitCommit).toBe(f.b1.digests.gitCommit);

    // Seamless integration with the P62 verifier for a single-split bundle.
    const verification = verifyQualificationBundle(f.bundleDir);
    expect(verification.errors).toEqual([]);
    expect(verification.ok).toBe(true);
    expect(verification.exitCode).toBe(0);
    expect(verification.summary.qualified).toBe(true);
    expect(verification.summary.canonicalEligible).toBe(true);
    expect(verification.allowedClaims).toEqual(["ladder.a.all_seven_gain"]);
  });

  test("is deterministic across repeated runs", () => {
    const f = makeFixture();
    const firstDir = join(f.root, "first");
    const secondDir = join(f.root, "second");
    const first = buildQualificationBundle({ ...f.options, bundleDir: firstDir });
    const second = buildQualificationBundle({ ...f.options, bundleDir: secondDir });
    expect(first.manifestSha256).toBe(second.manifestSha256);
    expect(readFileSync(join(firstDir, "manifest.json"), "utf8")).toBe(
      readFileSync(join(secondDir, "manifest.json"), "utf8"),
    );
    for (const [trackId, arms] of Object.entries(first.receiptPaths)) {
      for (const [arm, path] of Object.entries(arms)) {
        const secondPath = second.receiptPaths[trackId]![arm]!;
        expect(readFileSync(join(firstDir, path), "utf8")).toBe(
          readFileSync(join(secondDir, secondPath), "utf8"),
        );
      }
    }
  });

  test("computes unique per-track split hashes from sorted query IDs", () => {
    const ids = ["q-003", "q-001", "q-002"];
    const sorted = ["q-001", "q-002", "q-003"];
    expect(computeQueryIdsDigest(ids)).toBe(computeQueryIdsDigest(sorted));
    const a = computeTrackSplitHash({
      suiteId: "suite-a",
      splitId: "split-v1",
      queryIds: ids,
    });
    const aReordered = computeTrackSplitHash({
      suiteId: "suite-a",
      splitId: "split-v1",
      queryIds: sorted,
    });
    const b = computeTrackSplitHash({
      suiteId: "suite-b",
      splitId: "split-v1",
      queryIds: sorted,
    });
    const changedIds = computeTrackSplitHash({
      suiteId: "suite-a",
      splitId: "split-v1",
      queryIds: ["q-001", "q-002", "q-004"],
    });
    expect(a).toBe(aReordered);
    expect(a).not.toBe(b);
    expect(a).not.toBe(changedIds);
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
    expect(isPlaceholderHash("0".repeat(64))).toBe(true);
    expect(isPlaceholderHash("a".repeat(64))).toBe(true);
    expect(isPlaceholderHash(a)).toBe(false);

    // Two distinct suites in one bundle get distinct split/dataset hashes.
    const f = makeFixture();
    const secondItems = ["q-101", "q-102"].map((queryId) => ({
      queryId,
      status: "passed",
      score: 0.8,
    }));
    writeRawItems(f.rawRoot, "external/b0", "B0", f.b0, secondItems, "files");
    writeRawItems(
      f.rawRoot,
      "external/candidate.jsonl",
      "candidate",
      f.candidate,
      secondItems,
      "jsonl",
    );
    const multiTrack: TrackSpec[] = [
      f.options.tracks[0]!,
      {
        id: "external",
        suiteId: "beir-scifact",
        splitId: "beir-scifact-test-v1",
        arms: {
          B0: armSpec(f.b0, { paths: ["external/b0"] }),
          candidate: armSpec(f.candidate, { paths: ["external/candidate.jsonl"] }),
        },
      },
    ];
    const generated = generateQualificationBundle({
      ...f.options,
      bundleDir: join(f.root, "multi"),
      references: {
        B0: refInput(f.b0),
        B1: refInput(f.b1),
        candidate: refInput(f.candidate),
      },
      tracks: multiTrack,
    });
    const tracks = generated.manifest.tracks as Array<Record<string, any>>;
    expect(tracks).toHaveLength(2);
    const ladderTrack = tracks.find((track) => track.id === "ladder")!;
    const externalTrack = tracks.find((track) => track.id === "external")!;
    expect(ladderTrack.splitHash).not.toBe(externalTrack.splitHash);
    expect(ladderTrack.datasetHash).not.toBe(externalTrack.datasetHash);
    expect(ladderTrack.queryIds).toEqual(["q-001", "q-002", "q-003", "q-004"]);
    expect(externalTrack.queryIds).toEqual(["q-101", "q-102"]);
  });

  test("rejects reused placeholder split hashes across distinct suites", () => {
    const f = makeFixture();
    const secondItems = ["q-101", "q-102"].map((queryId) => ({
      queryId,
      status: "passed",
      score: 0.8,
    }));
    writeRawItems(f.rawRoot, "external/b0", "B0", f.b0, secondItems, "files");
    writeRawItems(
      f.rawRoot,
      "external/candidate",
      "candidate",
      f.candidate,
      secondItems,
      "files",
    );
    const placeholder = "b".repeat(64);
    const firstTrack = clone(f.options.tracks[0]!);
    firstTrack.arms.B0.splitHash = placeholder;
    firstTrack.arms.candidate.splitHash = placeholder;
    const secondTrack: TrackSpec = {
      id: "external",
      suiteId: "beir-scifact",
      splitId: "beir-scifact-test-v1",
      arms: {
        B0: armSpec(f.b0, {
          paths: ["external/b0"],
          splitHash: placeholder,
        }),
        candidate: armSpec(f.candidate, {
          paths: ["external/candidate"],
          splitHash: placeholder,
        }),
      },
    };
    const error = expectGeneratorError(
      () =>
        generateQualificationBundle({
          ...f.options,
          bundleDir: join(f.root, "reused-placeholder"),
          references: {
            B0: refInput(f.b0),
            B1: refInput(f.b1),
            candidate: refInput(f.candidate),
          },
          tracks: [firstTrack, secondTrack],
        }),
      GENERATOR_ERROR_CODES.reusedPlaceholderSplitHash,
    );
    expect(error.leaks).toEqual([]);
    expect(error.details.suites).toEqual(["beir-scifact", "tier-ladder"]);

    // A single non-placeholder declared split hash must still equal the computed hash.
    const wrong = clone(f.options);
    (wrong.tracks[0]!.arms.B0 as any).splitHash = sha256Hex("not-the-computed-split");
    expectGeneratorError(
      () => generateQualificationBundle(wrong),
      GENERATOR_ERROR_CODES.splitHashMismatch,
    );
  });

  test("keeps passed, skipped, failed and unmeasured counts separate", () => {
    const f = makeFixture();
    const mixed = [
      { queryId: "q-001", status: "passed", score: 0.9 },
      { queryId: "q-002", status: "skipped", reason: "missing cached document" },
      { queryId: "q-003", status: "failed", reason: "timeout" },
      { queryId: "q-004", status: "unmeasured" },
    ];
    writeRawItems(f.rawRoot, "ladder/candidate.json", "candidate", f.candidate, mixed, "envelope");
    const result = generateQualificationBundle(f.options);
    const track = result.manifest.tracks[0] as Record<string, any>;
    expect(track.counts).toEqual({
      passed: 1,
      skipped: 1,
      failed: 1,
      unmeasured: 1,
      total: 4,
    });
    expect(track.armCounts.B0).toEqual({
      passed: 4,
      skipped: 0,
      failed: 0,
      unmeasured: 0,
      total: 4,
    });
    expect(track.qualified).toBe(false);
    expect(track.status).toBe("fail");
    expect(track.reason).toContain("skipped");
    expect(track.reason).toContain("failed");
    expect(result.manifest.qualified).toBe(false);
    expect(result.manifest.canonicalEligible).toBe(false);
    expect(result.manifest.scorecard[0]!.status).not.toBe("pass");
    expect(result.manifest.disqualifiers.some((d: string) => d.includes("ladder"))).toBe(true);

    const candidateReceiptPath = result.receiptPaths.ladder!.candidate!;
    const receipt = result.receipts["ladder-candidate"]!;
    expect(receipt.status).toBe("failed");
    expect(receipt.healthy).toBe(false);
    expect(receipt.canonicalEligible).toBe(false);
    expect(receipt.qualified).toBe(false);
    expect(receipt.counts).toEqual({
      passed: 1,
      skipped: 1,
      failed: 1,
      unmeasured: 1,
      total: 4,
    });
    const receiptOnDisk = JSON.parse(
      readFileSync(join(f.bundleDir, candidateReceiptPath), "utf8"),
    ) as Record<string, any>;
    expect(receiptOnDisk.counts).toEqual(receipt.counts);
    // Skips are never folded into passed.
    expect(receiptOnDisk.counts.passed).toBe(1);
    expect(receiptOnDisk.counts.skipped).toBe(1);

    // Only-skipped track: partial/skipped receipt still cannot qualify.
    const f2 = makeFixture();
    const skipped = f2.queryIds.map((queryId) => ({ queryId, status: "skipped" }));
    writeRawItems(f2.rawRoot, "ladder/candidate-skipped", "candidate", f2.candidate, skipped, "files");
    f2.options.tracks[0]!.arms.candidate = {
      ...f2.options.tracks[0]!.arms.candidate,
      paths: ["ladder/candidate-skipped"],
    };
    const skippedResult = generateQualificationBundle(f2.options);
    const skippedTrack = skippedResult.manifest.tracks[0] as Record<string, any>;
    expect(skippedTrack.counts.passed).toBe(0);
    expect(skippedTrack.counts.skipped).toBe(4);
    expect(skippedTrack.qualified).toBe(false);
    expect(skippedResult.qualified).toBe(false);
    expect(skippedResult.canonicalEligible).toBe(false);
    expect(skippedResult.manifest.scorecard[0]!.status).toBe("fail");
  });

  test("rejects B0/B1/candidate reference binding mismatches", () => {
    const f = makeFixture();
    // Raw B0 artifact carries candidate commit -> B0 mismatch.
    const fRaw = makeFixture();
    const b0Dir = join(fRaw.rawRoot, "ladder/b0");
    const firstB0Path = join(b0Dir, "q-001.json");
    const tampered = JSON.parse(readFileSync(firstB0Path, "utf8")) as Record<string, any>;
    tampered.gitCommit = fRaw.candidate.digests.gitCommit;
    writeFileSync(firstB0Path, `${JSON.stringify(tampered, null, 2)}\n`);
    expectGeneratorError(
      () => generateQualificationBundle(fRaw.options),
      GENERATOR_ERROR_CODES.b0ReferenceMismatch,
    );

    // Reference B0 explicit digest disagrees with its root on disk.
    const mismatched = clone(f.options);
    mismatched.references.B0.packageDigest = sha256Hex("wrong-package");
    expectGeneratorError(
      () => generateQualificationBundle(mismatched),
      GENERATOR_ERROR_CODES.b0ReferenceMismatch,
    );

    // B1 raw artifact carries B0 commit -> B1 mismatch.
    const fB1 = makeFixture();
    const b1Path = join(fB1.rawRoot, "ladder/b1.jsonl");
    const b1Lines = readFileSync(b1Path, "utf8").split("\n");
    const firstLine = JSON.parse(b1Lines[0]!) as Record<string, any>;
    firstLine.gitCommit = fB1.b0.digests.gitCommit;
    b1Lines[0] = JSON.stringify(firstLine);
    writeFileSync(b1Path, `${b1Lines.join("\n")}`);
    expectGeneratorError(
      () => generateQualificationBundle(fB1.options),
      GENERATOR_ERROR_CODES.b1ReferenceMismatch,
    );

    // Candidate spec expectation mismatches candidate reference.
    const fCand = makeFixture();
    (fCand.options.tracks[0]!.arms.candidate as any).packageDigest = fCand.b0.digests.packageDigest;
    expectGeneratorError(
      () => generateQualificationBundle(fCand.options),
      GENERATOR_ERROR_CODES.candidateReferenceMismatch,
    );

    // B0 and candidate cannot be aliased to the same git commit.
    const aliased = clone(f.options);
    aliased.references.candidate = { root: f.b0.root };
    expectGeneratorError(
      () => generateQualificationBundle(aliased),
      GENERATOR_ERROR_CODES.referenceCommitNotDistinct,
    );

    // Missing B1 reference while track declares B1.
    const missingB1 = clone(f.options);
    delete missingB1.references.B1;
    expectGeneratorError(
      () => generateQualificationBundle(missingB1),
      GENERATOR_ERROR_CODES.invalidReference,
    );
  });

  test("disqualifies mock, degraded and unmeasured required tracks", () => {
    // Mock run: all items pass, but mock never qualifies canonical.
    const mock = makeFixture();
    mock.options.tracks[0]!.arms.candidate = {
      ...mock.options.tracks[0]!.arms.candidate,
      runKind: "mock",
    };
    const mockResult = generateQualificationBundle(mock.options);
    expect(mockResult.manifest.qualified).toBe(false);
    expect(mockResult.manifest.canonicalEligible).toBe(false);
    const mockTrack = mockResult.manifest.tracks[0] as Record<string, any>;
    expect(mockTrack.status).toBe("unmeasured");
    expect(mockTrack.counts.passed).toBe(4);
    expect(mockResult.manifest.scorecard[0]!.status).toBe("unmeasured");
    const mockReceipt = mockResult.receipts["ladder-candidate"]!;
    expect(mockReceipt.runKind).toBe("mock");
    expect(mockReceipt.canonicalEligible).toBe(false);
    expect(mockReceipt.qualified).toBe(false);
    expect(mockReceipt.healthy).toBe(false);
    expect(verifyQualificationBundle(mock.bundleDir).errors).toEqual([]);

    // Degraded/fallback run with all items passing still disqualifies.
    const degraded = makeFixture();
    degraded.options.tracks[0]!.arms.candidate = {
      ...degraded.options.tracks[0]!.arms.candidate,
      degraded: true,
      fallbackUsed: true,
      fallbacks: ["onnx-cpu-fallback"],
      degradedReasons: ["dedicated reranker unavailable"],
    };
    const degradedResult = generateQualificationBundle(degraded.options);
    expect(degradedResult.manifest.qualified).toBe(false);
    expect(degradedResult.manifest.canonicalEligible).toBe(false);
    const degradedReceipt = degradedResult.receipts["ladder-candidate"]!;
    expect(degradedReceipt.status).toBe("degraded");
    expect(degradedReceipt.degraded).toBe(true);
    expect(degradedReceipt.healthy).toBe(false);
    expect(degradedReceipt.canonicalEligible).toBe(false);
    expect(degradedReceipt.fallbackUsed).toBe(true);
    expect((degradedResult.manifest.tracks[0] as any).status).toBe("fail");
    expect(verifyQualificationBundle(degraded.bundleDir).errors).toEqual([]);

    // Model-role degradation also disqualifies even without run flags.
    const roleDegraded = makeFixture();
    roleDegraded.options.tracks[0]!.arms.candidate = {
      ...roleDegraded.options.tracks[0]!.arms.candidate,
      models: makeModels({
        embedder: {
          model: "bge-small-en-v1.5",
          revision: "rev-e1",
          degraded: true,
        },
      }),
    };
    // Paired arms must use the same model set; degrade both arms honestly.
    roleDegraded.options.tracks[0]!.arms.B0 = {
      ...roleDegraded.options.tracks[0]!.arms.B0,
      models: makeModels({
        embedder: {
          model: "bge-small-en-v1.5",
          revision: "rev-e1",
          degraded: true,
        },
      }),
    };
    roleDegraded.options.tracks[0]!.arms.B1 = {
      ...roleDegraded.options.tracks[0]!.arms.B1!,
      models: makeModels({
        embedder: {
          model: "bge-small-en-v1.5",
          revision: "rev-e1",
          degraded: true,
        },
      }),
    };
    const roleDegradedResult = generateQualificationBundle(roleDegraded.options);
    expect(roleDegradedResult.manifest.qualified).toBe(false);
    expect(roleDegradedResult.manifest.canonicalEligible).toBe(false);
    expect(roleDegradedResult.receipts["ladder-candidate"]!.degraded).toBe(true);

    // Unmeasured required track: all raw items unmeasured.
    const unmeasured = makeFixture();
    const unmeasuredItems = unmeasured.queryIds.map((queryId) => ({
      queryId,
      status: "unmeasured",
    }));
    writeRawItems(
      unmeasured.rawRoot,
      "ladder/candidate-unmeasured",
      "candidate",
      unmeasured.candidate,
      unmeasuredItems,
      "files",
    );
    unmeasured.options.tracks[0]!.arms.candidate = {
      ...unmeasured.options.tracks[0]!.arms.candidate,
      paths: ["ladder/candidate-unmeasured"],
    };
    const unmeasuredResult = generateQualificationBundle(unmeasured.options);
    expect(unmeasuredResult.manifest.qualified).toBe(false);
    expect(unmeasuredResult.manifest.canonicalEligible).toBe(false);
    const unmeasuredReceipt = unmeasuredResult.receipts["ladder-candidate"]!;
    expect(unmeasuredReceipt.status).toBe("unmeasured");
    expect(unmeasuredReceipt.counts).toEqual({
      passed: 0,
      skipped: 0,
      failed: 0,
      unmeasured: 4,
      total: 4,
    });
    expect(unmeasuredReceipt.canonicalEligible).toBe(false);
    expect((unmeasuredResult.manifest.tracks[0] as any).status).toBe("unmeasured");
    expect(unmeasuredResult.manifest.scorecard[0]!.status).toBe("unmeasured");

    // P62 verifier stays honest (ok true, qualified false) for non-mock partial bundle.
    const partialDir = unmeasured.bundleDir;
    const verification = verifyQualificationBundle(partialDir);
    expect(verification.errors).toEqual([]);
    expect(verification.ok).toBe(true);
    expect(verification.summary.qualified).toBe(false);
    expect(verification.summary.canonicalEligible).toBe(false);
  });

  test("rejects private paths, tokens and IPs via public-safe leak scan", () => {
    // Private path in argv.
    const pathLeak = makeFixture();
    pathLeak.options.tracks[0]!.arms.candidate = {
      ...pathLeak.options.tracks[0]!.arms.candidate,
      argv: ["bun", "run", "/home/operator/private/run.ts"],
    };
    const pathError = expectGeneratorError(
      () => generateQualificationBundle(pathLeak.options),
      GENERATOR_ERROR_CODES.publicSafetyLeak,
    );
    expect(pathError.leaks.some((leak) => leak.kind === "private_path")).toBe(true);

    // Token in a pinned model revision.
    const tokenLeak = makeFixture();
    tokenLeak.options.tracks[0]!.arms.candidate = {
      ...tokenLeak.options.tracks[0]!.arms.candidate,
      models: makeModels({
        readerModel: { model: "reader", revision: "sk-abcdef123456" },
      }),
    };
    tokenLeak.options.tracks[0]!.arms.B0 = {
      ...tokenLeak.options.tracks[0]!.arms.B0,
      models: tokenLeak.options.tracks[0]!.arms.candidate.models,
    };
    tokenLeak.options.tracks[0]!.arms.B1 = {
      ...tokenLeak.options.tracks[0]!.arms.B1!,
      models: tokenLeak.options.tracks[0]!.arms.candidate.models,
    };
    const tokenError = expectGeneratorError(
      () => generateQualificationBundle(tokenLeak.options),
      GENERATOR_ERROR_CODES.publicSafetyLeak,
    );
    expect(tokenError.leaks.length).toBeGreaterThan(0);

    // Private IP / private URL in provider metadata.
    const ipLeak = makeFixture();
    ipLeak.options.tracks[0]!.arms.candidate = {
      ...ipLeak.options.tracks[0]!.arms.candidate,
      provider: "http://10.0.0.5:8080",
    };
    ipLeak.options.tracks[0]!.arms.B0 = {
      ...ipLeak.options.tracks[0]!.arms.B0,
      provider: "http://10.0.0.5:8080",
    };
    ipLeak.options.tracks[0]!.arms.B1 = {
      ...ipLeak.options.tracks[0]!.arms.B1!,
      provider: "http://10.0.0.5:8080",
    };
    const ipError = expectGeneratorError(
      () => generateQualificationBundle(ipLeak.options),
      GENERATOR_ERROR_CODES.publicSafetyLeak,
    );
    expect(
      ipError.leaks.some(
        (leak) => leak.kind === "ipv4" || leak.kind === "private_url",
      ),
    ).toBe(true);

    // Secret embedded in a raw per-item artifact file is rejected too.
    const rawLeak = makeFixture();
    writeRawItems(
      rawLeak.rawRoot,
      "ladder/candidate-raw-leak",
      "candidate",
      rawLeak.candidate,
      rawLeak.queryIds.map((queryId) => ({
        queryId,
        status: "passed",
        note: queryId === "q-001" ? "Bearer abcdefghijklmnop" : "clean",
      })),
      "files",
    );
    rawLeak.options.tracks[0]!.arms.candidate = {
      ...rawLeak.options.tracks[0]!.arms.candidate,
      paths: ["ladder/candidate-raw-leak"],
    };
    const rawError = expectGeneratorError(
      () => generateQualificationBundle(rawLeak.options),
      GENERATOR_ERROR_CODES.publicSafetyLeak,
    );
    expect(rawError.leaks.some((leak) => leak.kind === "bearer_token")).toBe(true);
  });

  test("rejects unpinned model revisions, mixed models and raw JSON errors", () => {
    const unpinned = makeFixture();
    const models: Record<string, any> = { ...makeModels() };
    models.embedder = { model: "bge-small-en-v1.5" };
    unpinned.options.tracks[0]!.arms.candidate = {
      ...unpinned.options.tracks[0]!.arms.candidate,
      models,
    };
    expectGeneratorError(
      () => generateQualificationBundle(unpinned.options),
      GENERATOR_ERROR_CODES.unpinnedModelRevision,
    );

    const mixed = makeFixture();
    mixed.options.tracks[0]!.arms.candidate = {
      ...mixed.options.tracks[0]!.arms.candidate,
      models: makeModels({
        readerModel: { model: "different-reader", revision: "rev-x" },
      }),
    };
    expectGeneratorError(
      () => generateQualificationBundle(mixed.options),
      GENERATOR_ERROR_CODES.mixedModelProvider,
    );

    const badJson = makeFixture();
    writeFile(
      join(badJson.rawRoot, "ladder/candidate.json"),
      "{ not valid json",
    );
    expectGeneratorError(
      () => generateQualificationBundle(badJson.options),
      GENERATOR_ERROR_CODES.rawArtifactInvalidJson,
    );
  });
});
