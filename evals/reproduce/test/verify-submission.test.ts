import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildBenchmarkManifest,
  type BenchmarkManifest,
  type BuildBenchmarkManifestInput,
} from "../../credibility/src/manifest.ts";
import {
  executeReproPlan,
  planProfileSteps,
  verifyManifestFile,
} from "../../credibility/src/repro-runner.ts";
import {
  REPRODUCTION_SUBMISSION_SCHEMA,
  parseVerifySubmissionCliArgs,
  runVerifySubmissionCli,
  verifySubmissionDirectory,
  verifySubmissionObjects,
  verifySubmissionUsageText,
} from "../verify-submission.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseManifestInput(
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BuildBenchmarkManifestInput {
  const base: BuildBenchmarkManifestInput = {
    gitCommit: "d2bcf9f0123456789abcdef0123456789abcdef0",
    gitDirty: false,
    cortexVersion: "2.1.5",
    executedAt: "2026-12-17T12:34:56.789Z",
    profile: "reproduce",
    status: "complete",
    datasets: [
      {
        id: "beir_scifact_full",
        origin: "external",
        upstreamRef: "https://github.com/beir-cellar/beir",
        license: "CC BY-SA 4.0",
        accessStatus: "public",
        contentSha256: SHA_A,
        splitHash: SHA_B,
        splitRule: "official-test",
        nDocuments: 5183,
        nQueries: 300,
      },
      {
        id: "crosslingual_semantic",
        origin: "cortex_authored",
        upstreamRef: "evals/tier-ladder/src/suites.ts#crosslingual_semantic",
        license: "Apache-2.0 (Cortex repository)",
        accessStatus: "bundled",
        contentSha256: SHA_A,
        splitHash: SHA_B,
        splitRule: "standard-45-30",
        nDocuments: 45,
        nQueries: 30,
      },
    ],
    models: {
      embedder: { model: "bge-small-en-v1.5", revision: "abc123" },
      embedderDim: 384,
      reranker: { model: "bge-reranker-v2-m3" },
      ingestModel: "gpt-4o-mini",
      decomposerModel: "gpt-4o-mini",
      readerModel: "gpt-4o-mini",
      judgeModel: "gpt-4o-mini",
    },
    flags: {
      queryPrefix: true,
      rerankPrefix: true,
      noDecomposer: false,
      cacheOff: true,
    },
    environment: {
      runtime: "bun 1.2.22",
      os: "linux",
      arch: "x64",
      cpuCount: 16,
      totalMemoryMb: 65536,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 3300000,
      ingestMs: 40000,
      enrichMs: 900000,
      queryMs: 120000,
      embedTexts: 5000,
      rerankCalls: 2000,
      llmCalls: 100,
      inputTokens: 200000,
      outputTokens: 50000,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: [
      {
        id: "beir_scifact_full",
        origin: "external",
        n: 300,
        primaryMetric: "ndcg_cut.10",
        score: 0.7123,
        ci95: [0.66, 0.76],
        wins: 150,
        losses: 120,
        ties: 30,
        status: "complete",
      },
      {
        id: "crosslingual_semantic",
        origin: "cortex_authored",
        n: 30,
        primaryMetric: "ndcg10",
        score: 0.926,
        ci95: [0.88, 0.96],
        lowSampleWarning: false,
        status: "complete",
      },
    ],
  };
  return { ...base, ...overrides };
}

function makeManifest(
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BenchmarkManifest {
  return buildBenchmarkManifest(baseManifestInput(overrides));
}

function baseSubmission(
  manifest: BenchmarkManifest,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: REPRODUCTION_SUBMISSION_SCHEMA,
    submitter: {
      name: "Ada Researcher",
      affiliation: "Example University",
      independent: true,
    },
    gitCommit: manifest.gitCommit,
    cortexVersion: manifest.cortexVersion,
    profile: manifest.profile,
    command:
      "bun run evals/credibility/src/repro-runner.ts run --profile reproduce --out .cortex/runs/reproduce",
    manifestPath: "manifest.json",
    manifestSha256: manifest.manifestSha256,
    hardware: {
      os: manifest.environment.os,
      arch: manifest.environment.arch,
      cpuCount: manifest.environment.cpuCount,
      totalMemoryMb: manifest.environment.totalMemoryMb,
    },
    runtime: {
      runtime: manifest.environment.runtime,
      wallSeconds: 3300,
      executedAt: "2026-12-17T12:40:00.000Z",
    },
    discrepancies: [],
    discrepancyAccounting: {
      reviewed: true,
      matchingSuites: manifest.suites.length,
      divergentSuites: 0,
      failedSuites: 0,
    },
    failureLog: "",
    ...overrides,
  };
}

function writeSubmissionDir(
  manifest: unknown,
  submission: unknown,
  extras: Record<string, string> = {},
): string {
  const dir = tempDir("cortex-repro-sub-");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, "submission.json"), JSON.stringify(submission, null, 2));
  for (const [name, content] of Object.entries(extras)) {
    const target = join(dir, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
}

function hasCode(
  issues: ReadonlyArray<{ code: string }>,
  code: string,
): boolean {
  return issues.some((issue) => issue.code === code);
}

describe("verifySubmissionDirectory — valid bundle", () => {
  test("accepts a complete independent submission with a verified manifest", () => {
    const manifest = makeManifest();
    const submission = baseSubmission(manifest);
    const dir = writeSubmissionDir(manifest, submission);

    const result = verifySubmissionDirectory(dir);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.leaks).toEqual([]);
    expect(result.checks).toBeGreaterThan(20);
    expect(result.manifestVerification?.ok).toBe(true);
    expect(result.summary).toEqual({
      submitterName: "Ada Researcher",
      affiliation: "Example University",
      independent: true,
      gitCommit: manifest.gitCommit,
      profile: "reproduce",
      manifestSha256: manifest.manifestSha256,
      suites: { matching: 2, divergent: 0, failed: 0, total: 2 },
      discrepancyCount: 0,
    });
  });

  test("verifySubmissionObjects is a pure library equivalent", () => {
    const manifest = makeManifest();
    const result = verifySubmissionObjects(
      baseSubmission(manifest),
      manifest,
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifestVerification.ok).toBe(true);
    expect(result.summary?.manifestSha256).toBe(manifest.manifestSha256);
  });

  test("accepts an honestly non-canonical dirty-tree manifest with warnings", () => {
    const manifest = makeManifest({ gitDirty: true });
    expect(manifest.canonicalEligible).toBe(false);
    const result = verifySubmissionObjects(baseSubmission(manifest), manifest);
    expect(result.ok).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => w.message.includes("dirty"))).toBe(true);
  });
});

describe("verifySubmissionDirectory — manifest and leak failures", () => {
  test("rejects a manifest carrying a private URL leak", () => {
    const manifest = makeManifest({
      flags: { note: "http://localhost:8787/v1/recall" },
    });
    const submission = baseSubmission(manifest);
    const dir = writeSubmissionDir(manifest, submission);
    const result = verifySubmissionDirectory(dir);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.manifestVerification?.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "manifest_invalid")).toBe(true);
    expect(result.leaks.some((l) => l.kind === "private_url")).toBe(true);
  });

  test("rejects a submission and extra artifacts carrying leaks", () => {
    const manifest = makeManifest();
    const submission = baseSubmission(manifest, {
      notes: "see http://127.0.0.1:9000/private and sk-abcdef123456",
    });
    const dir = writeSubmissionDir(manifest, submission, {
      "logs/run.txt": "dump from /home/alice/cortex.db\n",
    });
    const result = verifySubmissionDirectory(dir);
    expect(result.ok).toBe(false);
    expect(hasCode(result.errors, "leak:private_url")).toBe(true);
    expect(hasCode(result.errors, "leak:api_key")).toBe(true);
    expect(hasCode(result.errors, "leak:private_path")).toBe(true);
    expect(result.leaks.some((l) => l.path === "logs/run.txt")).toBe(true);
  });

  test("rejects a structurally invalid manifest", () => {
    const manifest = makeManifest();
    const broken = { ...manifest, schema: "cortex/benchmark-manifest@0" };
    const submission = baseSubmission(manifest);
    const result = verifySubmissionObjects(submission, broken);
    expect(result.ok).toBe(false);
    expect(
      result.errors.some(
        (e) =>
          e.code === "manifest_invalid" &&
          e.message.includes("schema must be"),
      ),
    ).toBe(true);
  });

  test("reports missing files and a missing directory", () => {
    const empty = tempDir("cortex-repro-empty-");
    const missing = verifySubmissionDirectory(join(empty, "does-not-exist"));
    expect(missing.ok).toBe(false);
    expect(hasCode(missing.errors, "submission_dir_missing")).toBe(true);

    const noManifest = verifySubmissionDirectory(empty);
    expect(noManifest.ok).toBe(false);
    expect(hasCode(noManifest.errors, "file_missing")).toBe(true);
  });
});

describe("verifySubmissionDirectory — submitter, hardware and runtime", () => {
  test("requires a non-empty affiliation marked independent", () => {
    const manifest = makeManifest();
    const blank = verifySubmissionObjects(
      baseSubmission(manifest, {
        submitter: { name: "Ada", affiliation: "   ", independent: true },
      }),
      manifest,
    );
    expect(blank.ok).toBe(false);
    expect(hasCode(blank.errors, "submitter_affiliation_missing")).toBe(true);

    const notIndependent = verifySubmissionObjects(
      baseSubmission(manifest, {
        submitter: { name: "Ada", affiliation: "Example University", independent: false },
      }),
      manifest,
    );
    expect(notIndependent.ok).toBe(false);
    expect(hasCode(notIndependent.errors, "submitter_not_independent")).toBe(true);

    const noName = verifySubmissionObjects(
      baseSubmission(manifest, {
        submitter: { affiliation: "Example University", independent: true },
      }),
      manifest,
    );
    expect(noName.ok).toBe(false);
    expect(hasCode(noName.errors, "submitter_name_missing")).toBe(true);
  });

  test("requires hardware and runtime fields and manifest agreement", () => {
    const manifest = makeManifest();
    const missing = verifySubmissionObjects(
      baseSubmission(manifest, {
        hardware: { os: "linux" },
        runtime: { runtime: "bun", executedAt: "yesterday" },
      }),
      manifest,
    );
    expect(missing.ok).toBe(false);
    expect(hasCode(missing.errors, "hardware_arch_missing")).toBe(true);
    expect(hasCode(missing.errors, "hardware_cpu_count_invalid")).toBe(true);
    expect(hasCode(missing.errors, "hardware_memory_invalid")).toBe(true);
    expect(hasCode(missing.errors, "runtime_wall_seconds_invalid")).toBe(true);
    expect(hasCode(missing.errors, "runtime_executed_at_invalid")).toBe(true);

    const mismatch = verifySubmissionObjects(
      baseSubmission(manifest, {
        hardware: { os: "darwin", arch: "arm64", cpuCount: 8, totalMemoryMb: 16384 },
      }),
      manifest,
    );
    expect(mismatch.ok).toBe(false);
    expect(hasCode(mismatch.errors, "hardware_manifest_mismatch")).toBe(true);

    const absent = verifySubmissionObjects(
      baseSubmission(manifest, { hardware: undefined, runtime: undefined }),
      manifest,
    );
    expect(absent.ok).toBe(false);
    expect(hasCode(absent.errors, "hardware_missing")).toBe(true);
    expect(hasCode(absent.errors, "runtime_missing")).toBe(true);
  });

  test("rejects manifest digest, commit, version, profile and command mismatches", () => {
    const manifest = makeManifest();
    const result = verifySubmissionObjects(
      baseSubmission(manifest, {
        manifestSha256: SHA_C,
        gitCommit: "deadbeef",
        cortexVersion: "9.9.9",
        profile: "external",
        command: [],
      }),
      manifest,
    );
    expect(result.ok).toBe(false);
    expect(hasCode(result.errors, "manifest_sha256_mismatch")).toBe(true);
    expect(hasCode(result.errors, "git_commit_mismatch")).toBe(true);
    expect(hasCode(result.errors, "cortex_version_mismatch")).toBe(true);
    expect(hasCode(result.errors, "profile_mismatch")).toBe(true);
    expect(hasCode(result.errors, "command_missing")).toBe(true);
  });
});

describe("verifySubmissionDirectory — discrepancy accounting", () => {
  test("requires suite counts to sum to manifest.suites and divergences to be disclosed", () => {
    const manifest = makeManifest();
    const mismatch = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: {
          reviewed: true,
          matchingSuites: 2,
          divergentSuites: 1,
          failedSuites: 0,
        },
        discrepancies: [
          {
            id: "D1",
            area: "crosslingual_semantic",
            severity: "minor",
            description: "score differs by 0.01",
          },
        ],
      }),
      manifest,
    );
    expect(mismatch.ok).toBe(false);
    expect(hasCode(mismatch.errors, "discrepancy_accounting_mismatch")).toBe(true);

    const undisclosed = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: {
          reviewed: true,
          matchingSuites: 0,
          divergentSuites: 1,
          failedSuites: 1,
        },
        discrepancies: [],
      }),
      manifest,
    );
    expect(undisclosed.ok).toBe(false);
    expect(hasCode(undisclosed.errors, "undisclosed_divergence")).toBe(true);
    expect(hasCode(undisclosed.errors, "failure_log_empty_with_failures")).toBe(
      true,
    );
  });

  test("accepts disclosed divergence with a failure log and validates entries", () => {
    const manifest = makeManifest();
    const accepted = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: {
          reviewed: true,
          matchingSuites: 1,
          divergentSuites: 1,
          failedSuites: 0,
        },
        discrepancies: [
          {
            id: "D1",
            area: "beir_scifact_full",
            severity: "major",
            description: "ndcg differs under a different reader prompt",
            expected: 0.7123,
            observed: 0.7041,
          },
        ],
        failureLog: "attempt 1 timed out at step 2; attempt 2 completed",
      }),
      manifest,
    );
    expect(accepted.ok).toBe(true);
    expect(accepted.summary?.suites).toEqual({
      matching: 1,
      divergent: 1,
      failed: 0,
      total: 2,
    });
    expect(accepted.summary?.discrepancyCount).toBe(1);

    const badEntry = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: { reviewed: false, matchingSuites: 2, divergentSuites: 0, failedSuites: 0 },
        discrepancies: [{ id: "", area: "x", severity: "urgent" }],
      }),
      manifest,
    );
    expect(badEntry.ok).toBe(false);
    expect(hasCode(badEntry.errors, "discrepancy_accounting_unreviewed")).toBe(true);
    expect(hasCode(badEntry.errors, "discrepancy_id_missing")).toBe(true);
    expect(hasCode(badEntry.errors, "discrepancy_severity_invalid")).toBe(true);
    expect(hasCode(badEntry.errors, "discrepancy_description_missing")).toBe(true);
  });

  test("requires a string failureLog field", () => {
    const manifest = makeManifest();
    const missing = verifySubmissionObjects(
      baseSubmission(manifest, { failureLog: undefined }),
      manifest,
    );
    expect(missing.ok).toBe(false);
    expect(hasCode(missing.errors, "failure_log_missing")).toBe(true);
  });
});

describe("verify-submission CLI", () => {
  test("parses arguments and prints usage", () => {
    expect(parseVerifySubmissionCliArgs(["./bundle", "--json"])).toEqual({
      dir: "./bundle",
      json: true,
    });
    expect(parseVerifySubmissionCliArgs(["--help"])).toEqual({ help: true });
    expect(() => parseVerifySubmissionCliArgs([])).toThrow();
    expect(() => parseVerifySubmissionCliArgs(["a", "b"])).toThrow();
    expect(() => parseVerifySubmissionCliArgs(["--bogus"])).toThrow();
    expect(verifySubmissionUsageText()).toContain("verify-submission.ts");
  });

  test("returns 0 for a valid bundle, 1 for an invalid bundle and 2 for usage errors", () => {
    const manifest = makeManifest();
    const validDir = writeSubmissionDir(manifest, baseSubmission(manifest));
    const lines: string[] = [];
    const code = runVerifySubmissionCli([validDir, "--json"], {
      stdout: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(lines.join("\n")) as {
      ok: boolean;
      exitCode: number;
      summary?: { independent: boolean };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.summary?.independent).toBe(true);

    const invalidDir = writeSubmissionDir(
      manifest,
      baseSubmission(manifest, { submitter: { name: "Ada", affiliation: "", independent: false } }),
    );
    const invalidLines: string[] = [];
    const invalidCode = runVerifySubmissionCli([invalidDir], {
      stdout: (line) => invalidLines.push(line),
    });
    expect(invalidCode).toBe(1);
    expect(invalidLines.join("\n")).toContain("FAIL:");

    const usageErrors: string[] = [];
    const usageCode = runVerifySubmissionCli([], {
      stdout: () => {},
      stderr: (line) => usageErrors.push(line),
    });
    expect(usageCode).toBe(2);
    expect(usageErrors.join("\n")).toContain("verify-submission requires");
  });

  test("accepts an unedited zero-key smoke manifest emitted by repro-runner", async () => {
    const outDir = tempDir("cortex-repro-smoke-e2e-");
    const run = await executeReproPlan(planProfileSteps("smoke"), {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: { commit: "d6c5bfdb01858fa8f29d87b732ba550aa1ad6484", dirty: false },
      exec: () => ({ exitCode: 0 }),
      now: () => new Date("2026-12-20T20:00:00.000Z"),
    });
    expect(run.manifest.canonicalEligible).toBe(false);
    expect(verifyManifestFile(run.manifestPath ?? "").ok).toBe(true);

    writeFileSync(
      join(outDir, "submission.json"),
      JSON.stringify(
        {
          schema: REPRODUCTION_SUBMISSION_SCHEMA,
          submitter: {
            name: "Independent Smoke Runner",
            affiliation: "External Research Lab",
            independent: true,
          },
          gitCommit: run.manifest.gitCommit,
          cortexVersion: run.manifest.cortexVersion,
          profile: "smoke",
          command: "bun run evals/credibility/src/repro-runner.ts run --profile smoke --out .cortex/runs/smoke",
          manifestPath: "manifest.json",
          manifestSha256: run.manifest.manifestSha256,
          hardware: {
            os: run.manifest.environment.os,
            arch: run.manifest.environment.arch,
            cpuCount: run.manifest.environment.cpuCount,
            totalMemoryMb: run.manifest.environment.totalMemoryMb,
          },
          runtime: {
            runtime: run.manifest.environment.runtime,
            wallSeconds: 12,
            executedAt: run.manifest.executedAt,
            liveModels: false,
          },
          discrepancies: [],
          discrepancyAccounting: {
            reviewed: true,
            matchingSuites: run.manifest.suites.length,
            divergentSuites: 0,
            failedSuites: 0,
          },
          failureLog: "",
        },
        null,
        2,
      ),
      "utf8",
    );

    const verified = verifySubmissionDirectory(outDir);
    expect(verified.ok).toBe(true);
    expect(verified.exitCode).toBe(0);
    expect(verified.errors).toEqual([]);
    expect(verified.leaks).toEqual([]);
    expect(verified.summary?.suites.total).toBe(3);
  });
});
