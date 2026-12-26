import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  buildBenchmarkManifest,
  computeManifestDigest,
  renderManifestMarkdown,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type BuildBenchmarkManifestInput,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  executeReproPlan,
  planProfileSteps,
  verifyManifestFile,
  type ReproExec,
} from "../../credibility/src/repro-runner.ts";
import {
  REPRODUCTION_SUBMISSION_SCHEMA,
  verifySubmissionDirectory,
  verifySubmissionObjects,
} from "../verify-submission.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const CLEAN_GIT = {
  commit: "d2bcf9f0123456789abcdef0123456789abcdef0",
  dirty: false,
};

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseInput(
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BuildBenchmarkManifestInput {
  const base: BuildBenchmarkManifestInput = {
    gitCommit: CLEAN_GIT.commit,
    gitDirty: false,
    cortexVersion: "2.3.0",
    executedAt: "2026-12-17T12:34:56.789Z",
    profile: "external",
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
      runtime: "bun 1.4.4",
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
  return buildBenchmarkManifest(baseInput(overrides));
}

function cloneManifest(manifest: BenchmarkManifest): BenchmarkManifest {
  return JSON.parse(JSON.stringify(manifest)) as BenchmarkManifest;
}

function resign(manifest: BenchmarkManifest): BenchmarkManifest {
  const next = cloneManifest(manifest);
  next.manifestSha256 = computeManifestDigest(next);
  return next;
}

function baseSubmission(
  manifest: BenchmarkManifest,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const suiteCount = Array.isArray(manifest.suites) ? manifest.suites.length : 0;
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
      "bun run evals/credibility/src/repro-runner.ts run --profile external --suites beir_scifact_full",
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
      liveModels: true,
    },
    discrepancies: [],
    discrepancyAccounting: {
      reviewed: true,
      matchingSuites: suiteCount,
      divergentSuites: 0,
      failedSuites: 0,
    },
    failureLog: "",
    ...overrides,
  };
}

function writeBundle(manifest: unknown, submission: unknown): string {
  const dir = tempDir("cortex-offline-bundle-");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, "submission.json"), JSON.stringify(submission, null, 2));
  return dir;
}

function writeValidBundle(
  manifest: BenchmarkManifest,
  overrides: Record<string, unknown> = {},
): string {
  return writeBundle(manifest, baseSubmission(manifest, overrides));
}

function errorCodes(
  issues: ReadonlyArray<{ code: string }>,
): string[] {
  return issues.map((issue) => issue.code);
}

function hasMessageContaining(
  issues: ReadonlyArray<{ message: string }>,
  fragment: string,
): boolean {
  return issues.some((issue) => issue.message.includes(fragment));
}

/* --------------------------------------------------------- positive control */

describe("offline bundle verification — valid local bundle", () => {
  test("accepts a complete external + authored bundle without rewriting it", () => {
    const manifest = makeManifest();
    const dir = writeValidBundle(manifest);
    const manifestPath = join(dir, "manifest.json");
    const submissionPath = join(dir, "submission.json");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const submissionBefore = readFileSync(submissionPath, "utf8");

    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.ok).toBe(true);
    expect(canonical.errors).toEqual([]);
    expect(canonical.warnings).toEqual([]);
    expect(canonical.canonicalEligible).toBe(true);
    expect(canonical.externalSuites).toEqual(["beir_scifact_full"]);
    expect(canonical.authoredSuites).toEqual(["crosslingual_semantic"]);

    const runner = verifyManifestFile(manifestPath);
    expect(runner.ok).toBe(true);
    expect(runner.exitCode).toBe(0);
    expect(runner.errors).toEqual([]);
    expect(runner.checks.every((check) => check.passed)).toBe(true);
    expect(runner.checks.map((check) => check.id)).toEqual(
      expect.arrayContaining([
        "schema",
        "structure",
        "manifest_sha256",
        "canonical_consistency",
        "leak_scan",
        "canonical_manifest_schema",
      ]),
    );

    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(true);
    expect(bundle.exitCode).toBe(0);
    expect(bundle.errors).toEqual([]);
    expect(bundle.leaks).toEqual([]);
    expect(bundle.manifestVerification?.ok).toBe(true);
    expect(bundle.summary?.manifestSha256).toBe(manifest.manifestSha256);
    expect(bundle.summary?.suites).toEqual({
      matching: 2,
      divergent: 0,
      failed: 0,
      total: 2,
    });

    const pure = verifySubmissionObjects(
      baseSubmission(manifest),
      manifest,
    );
    expect(pure.ok).toBe(true);
    expect(pure.errors).toEqual([]);

    // Read-only offline verification: no bytes in the bundle change.
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(readFileSync(submissionPath, "utf8")).toBe(submissionBefore);
  });
});

/* ---------------------------------------------------- missing suite receipts */

describe("offline bundle verification — missing suite receipts", () => {
  test("rejects a manifest with no suites array even when rehashed", () => {
    const missing = cloneManifest(makeManifest());
    delete (missing as unknown as Record<string, unknown>).suites;
    const rehashed = resign(missing);

    const canonical = verifyBenchmarkManifest(rehashed);
    expect(canonical.ok).toBe(false);
    expect(canonical.errors).toContain("suites must be an array");

    const dir = writeBundle(
      rehashed,
      baseSubmission(rehashed, { failureLog: "manifest omitted suites" }),
    );
    const runner = verifyManifestFile(join(dir, "manifest.json"));
    expect(runner.ok).toBe(false);
    expect(runner.exitCode).toBe(1);
    expect(runner.errors).toContain("missing_field:suites");
    expect(runner.errors).toContain("suites must be an array");

    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(false);
    expect(bundle.exitCode).toBe(1);
    expect(errorCodes(bundle.errors)).toContain("manifest_invalid");
    expect(
      hasMessageContaining(bundle.errors, "suites must be an array"),
    ).toBe(true);
  });

  test("rejects an empty suites array at the submission boundary", () => {
    const manifest = makeManifest({ suites: [] });
    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.warnings).toContain("suites is empty");

    const dir = writeValidBundle(manifest);
    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(false);
    expect(bundle.exitCode).toBe(1);
    expect(errorCodes(bundle.errors)).toContain("manifest_no_suites");
    expect(
      bundle.errors.some(
        (issue) =>
          issue.code === "manifest_no_suites" &&
          issue.message.includes("at least one suite result"),
      ),
    ).toBe(true);
  });

  test("rejects a suite receipt missing required fields", () => {
    const manifest = cloneManifest(makeManifest());
    const first = manifest.suites[0] as unknown as Record<string, unknown>;
    delete first.n;
    delete first.status;
    const rehashed = resign(manifest);

    const canonical = verifyBenchmarkManifest(rehashed);
    expect(canonical.ok).toBe(false);
    expect(canonical.errors.some((e) => e.includes("suites[0].n"))).toBe(true);
    expect(canonical.errors.some((e) => e.includes("suites[0].status"))).toBe(
      true,
    );
    const bundle = verifySubmissionObjects(baseSubmission(rehashed), rehashed);
    expect(bundle.ok).toBe(false);
    expect(errorCodes(bundle.errors)).toContain("manifest_invalid");
  });

  test("rejects a submission claiming more suite receipts than the manifest holds", () => {
    const manifest = makeManifest();
    const oneSuite = cloneManifest(manifest);
    oneSuite.suites = [oneSuite.suites[0]!];
    const rehashed = resign(oneSuite);
    expect(verifyBenchmarkManifest(rehashed).ok).toBe(true);

    const dir = writeValidBundle(rehashed, {
      discrepancyAccounting: {
        reviewed: true,
        matchingSuites: 2,
        divergentSuites: 0,
        failedSuites: 0,
      },
    });
    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(false);
    expect(bundle.exitCode).toBe(1);
    expect(errorCodes(bundle.errors)).toContain("discrepancy_accounting_mismatch");
    expect(
      bundle.errors.some(
        (issue) =>
          issue.code === "discrepancy_accounting_mismatch" &&
          issue.message.includes("manifest.suites.length = 1"),
      ),
    ).toBe(true);
  });
});

/* ------------------------------------------------------------ altered hashes */

describe("offline bundle verification — altered hashes", () => {
  test("detects a tampered manifest digest and a tampered dataset hash", () => {
    const original = makeManifest();

    const digestTampered = cloneManifest(original);
    digestTampered.manifestSha256 = SHA_C;
    const datasetTampered = cloneManifest(original);
    datasetTampered.datasets[0]!.contentSha256 = SHA_C;
    const splitTampered = cloneManifest(original);
    splitTampered.datasets[0]!.splitHash = SHA_C;

    for (const [label, tampered] of [
      ["manifestSha256", digestTampered],
      ["dataset contentSha256", datasetTampered],
      ["dataset splitHash", splitTampered],
    ] as const) {
      const canonical = verifyBenchmarkManifest(tampered);
      expect(canonical.ok, label).toBe(false);
      expect(
        canonical.errors.some((e) => e.includes("manifestSha256 mismatch")),
        label,
      ).toBe(true);

      const dir = writeBundle(
        tampered,
        baseSubmission(original, { failureLog: "hash tamper case" }),
      );
      const runner = verifyManifestFile(join(dir, "manifest.json"));
      expect(runner.ok, label).toBe(false);
      expect(runner.errors, label).toContain("manifest_sha256_mismatch");

      const bundle = verifySubmissionDirectory(dir);
      expect(bundle.ok, label).toBe(false);
      expect(errorCodes(bundle.errors), label).toContain("manifest_invalid");
      expect(
        hasMessageContaining(bundle.errors, "manifestSha256 mismatch"),
        label,
      ).toBe(true);
      if (tampered.manifestSha256 !== original.manifestSha256) {
        expect(errorCodes(bundle.errors), label).toContain(
          "manifest_sha256_mismatch",
        );
      }
    }
  });

  test("rejects malformed content hash values even when the manifest is rehashed", () => {
    const malformed = cloneManifest(makeManifest());
    malformed.datasets[0]!.contentSha256 = "not-a-sha256";
    const rehashed = resign(malformed);

    const canonical = verifyBenchmarkManifest(rehashed);
    expect(canonical.ok).toBe(false);
    expect(
      canonical.errors.some((e) =>
        e.includes("datasets[0].contentSha256 must be a 64-char lowercase hex"),
      ),
    ).toBe(true);
    const bundle = verifySubmissionObjects(baseSubmission(rehashed), rehashed);
    expect(bundle.ok).toBe(false);
    expect(errorCodes(bundle.errors)).toContain("manifest_invalid");
  });

  test("catches a rehashed manifest that no longer matches the submission digest", () => {
    const original = makeManifest();
    const altered = cloneManifest(original);
    altered.suites[0]!.score = 0.9999;
    altered.manifestSha256 = computeManifestDigest(altered);

    // The altered manifest is internally self-consistent...
    expect(verifyBenchmarkManifest(altered).ok).toBe(true);
    // ...but the submission receipt still pins the original digest.
    const result = verifySubmissionObjects(
      baseSubmission(original),
      altered,
    );
    expect(result.ok).toBe(false);
    expect(errorCodes(result.errors)).toContain("manifest_sha256_mismatch");

    const dir = writeBundle(altered, baseSubmission(original));
    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(false);
    expect(errorCodes(bundle.errors)).toContain("manifest_sha256_mismatch");
    expect(bundle.manifestVerification?.ok).toBe(true);
  });
});

/* ------------------------------------------------------------------ fallback */

describe("offline bundle verification — fallback and degraded runs", () => {
  test("accepts a degraded model fallback only as noncanonical", () => {
    const input = baseInput();
    input.models.reranker = {
      model: "cpu-cross-feature-fallback",
      degraded: true,
      degradedReason: "onnx reranker unavailable",
    };
    const manifest = buildBenchmarkManifest(input);
    expect(manifest.canonicalEligible).toBe(false);

    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.ok).toBe(true);
    expect(canonical.canonicalEligible).toBe(false);
    expect(
      canonical.warnings.some(
        (warning) =>
          warning.includes("reranker is degraded") &&
          warning.includes("onnx reranker unavailable"),
      ),
    ).toBe(true);

    const dir = writeValidBundle(manifest);
    const runner = verifyManifestFile(join(dir, "manifest.json"));
    expect(runner.ok).toBe(true);
    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(true);
    expect(
      bundle.warnings.some((warning) =>
        warning.message.includes("reranker is degraded"),
      ),
    ).toBe(true);

    const forged = cloneManifest(manifest);
    forged.canonicalEligible = true;
    const forgedManifest = resign(forged);
    const forgedCanonical = verifyBenchmarkManifest(forgedManifest);
    expect(forgedCanonical.ok).toBe(false);
    expect(
      forgedCanonical.errors.some((e) => e.includes("canonicalEligible is true")),
    ).toBe(true);

    const forgedDir = writeBundle(forgedManifest, baseSubmission(forgedManifest));
    const forgedRunner = verifyManifestFile(join(forgedDir, "manifest.json"));
    expect(forgedRunner.ok).toBe(false);
    expect(forgedRunner.errors.join("\n")).toContain("canonicalEligible");
    const forgedBundle = verifySubmissionDirectory(forgedDir);
    expect(forgedBundle.ok).toBe(false);
    expect(errorCodes(forgedBundle.errors)).toContain("manifest_invalid");
  });

  test("emits and verifies a noncanonical fallback step bundle from the runner", async () => {
    const outDir = tempDir("cortex-offline-bundle-runner-");
    const plan = planProfileSteps("external", {
      suites: ["beir_scifact_full"],
    });
    const fallbackExec: ReproExec = () => ({
      exitCode: 0,
      degraded: true,
      warnings: ["reranker fell back to cpu"],
    });
    const run = await executeReproPlan(plan, {
      profile: "external",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: fallbackExec,
      now: () => new Date("2026-12-17T12:00:00.000Z"),
    });

    // Frozen W50 executeReproPlan fails closed when the injected executor does
    // not write a forwarded external manifest, even if exitCode is 0/degraded.
    expect(run.status).toBe("failed");
    expect(run.canonicalEligible).toBe(false);
    expect(run.steps[0]?.status).toBe("failed");
    expect(run.steps[0]?.exitCode).toBe(0);
    expect(run.steps[0]?.warnings).toContain("reranker fell back to cpu");
    expect(run.steps[0]?.warnings).toContain(
      "external-bench did not write a new manifest",
    );
    expect(run.manifest.status).toBe("failed");
    expect(run.manifest.canonicalEligible).toBe(false);
    expect(run.manifest.suites).toHaveLength(0);
    expect(run.manifest.warnings).toContain("reranker fell back to cpu");
    expect(run.manifest.warnings).toContain(
      "external-bench did not write a new manifest",
    );

    const runner = verifyManifestFile(run.manifestPath ?? "");
    expect(runner.ok).toBe(true);
    expect(runner.exitCode).toBe(0);
    const runManifest = run.manifest as unknown as BenchmarkManifest;
    const canonical = verifyBenchmarkManifest(runManifest);
    expect(canonical.ok).toBe(true);
    expect(canonical.canonicalEligible).toBe(false);
    expect(canonical.warnings).toContain("run status is failed");
    expect(canonical.warnings).toContain("suites is empty");

    writeFileSync(
      join(outDir, "submission.json"),
      JSON.stringify(baseSubmission(runManifest), null, 2),
    );
    const bundle = verifySubmissionDirectory(outDir);
    expect(bundle.ok).toBe(false);
    expect(bundle.exitCode).toBe(1);
    expect(errorCodes(bundle.errors)).toContain("manifest_no_suites");
    expect(bundle.summary?.suites.total).toBe(0);
  });
});

/* -------------------------------------------------------------------- origin */

describe("offline bundle verification — suite and dataset origins", () => {
  test("separates external and authored suites using declared origin", () => {
    const manifest = makeManifest();
    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.externalSuites).toEqual(["beir_scifact_full"]);
    expect(canonical.authoredSuites).toEqual(["crosslingual_semantic"]);
    const markdown = renderManifestMarkdown(manifest);
    const externalStart = markdown.indexOf("## External Benchmarks");
    const authoredStart = markdown.indexOf("## Cortex-Authored Evaluations");
    expect(externalStart).toBeGreaterThan(-1);
    expect(authoredStart).toBeGreaterThan(externalStart);
    expect(markdown.slice(externalStart, authoredStart)).toContain(
      "beir_scifact_full",
    );
    expect(markdown.slice(externalStart, authoredStart)).not.toContain(
      "crosslingual_semantic",
    );
    expect(markdown.slice(authoredStart)).toContain("crosslingual_semantic");
  });

  test("rejects unknown dataset and suite origins in every verifier", () => {
    const invalidDatasetInput = baseInput();
    invalidDatasetInput.datasets[0] = {
      ...invalidDatasetInput.datasets[0]!,
      origin: "external_fallback" as BenchmarkManifest["datasets"][number]["origin"],
    };
    const invalidDataset = buildBenchmarkManifest(invalidDatasetInput);

    const invalidSuiteInput = baseInput();
    const firstSuite = invalidSuiteInput.suites[0]!;
    invalidSuiteInput.suites = [
      {
        ...firstSuite,
        origin: "cortex-authored" as SuiteResultReceipt["origin"],
      },
      invalidSuiteInput.suites[1]!,
    ];
    const invalidSuite = buildBenchmarkManifest(invalidSuiteInput);

    for (const [label, manifest, fragment] of [
      ["dataset", invalidDataset, "datasets[0].origin must be"],
      ["suite", invalidSuite, "suites[0].origin must be"],
    ] as const) {
      const canonical = verifyBenchmarkManifest(manifest);
      expect(canonical.ok, label).toBe(false);
      expect(
        canonical.errors.some((error) => error.includes(fragment)),
        label,
      ).toBe(true);

      const dir = writeBundle(manifest, baseSubmission(manifest));
      const runner = verifyManifestFile(join(dir, "manifest.json"));
      expect(runner.ok, label).toBe(false);
      expect(
        runner.errors.some((error) => error.includes("origin")),
        label,
      ).toBe(true);

      const bundle = verifySubmissionDirectory(dir);
      expect(bundle.ok, label).toBe(false);
      expect(errorCodes(bundle.errors), label).toContain("manifest_invalid");
      expect(
        hasMessageContaining(bundle.errors, fragment),
        label,
      ).toBe(true);
    }
  });

  test("requires a new submission digest when origins are relabelled", () => {
    const original = makeManifest();
    const relabelled = cloneManifest(original);
    relabelled.datasets[0]!.origin = "cortex_authored";
    relabelled.suites[0]!.origin = "cortex_authored";
    const rehashed = resign(relabelled);

    const canonical = verifyBenchmarkManifest(rehashed);
    expect(canonical.ok).toBe(true);
    expect(canonical.externalSuites).toEqual([]);
    expect(canonical.authoredSuites).toEqual([
      "beir_scifact_full",
      "crosslingual_semantic",
    ]);

    const staleSubmission = verifySubmissionObjects(
      baseSubmission(original),
      rehashed,
    );
    expect(staleSubmission.ok).toBe(false);
    expect(errorCodes(staleSubmission.errors)).toContain(
      "manifest_sha256_mismatch",
    );

    const refreshed = verifySubmissionObjects(
      baseSubmission(rehashed),
      rehashed,
    );
    expect(refreshed.ok).toBe(true);
    expect(refreshed.errors).toEqual([]);
  });
});

/* ------------------------------------------------------------- partial status */

describe("offline bundle verification — partial status", () => {
  test("accepts an honest partial run and rejects forged canonical eligibility", () => {
    const input = baseInput();
    input.status = "partial";
    input.suites = [
      input.suites[0]!,
      { ...input.suites[1]!, status: "partial" },
    ];
    const manifest = buildBenchmarkManifest(input);
    expect(manifest.canonicalEligible).toBe(false);

    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.ok).toBe(true);
    expect(canonical.canonicalEligible).toBe(false);
    expect(canonical.warnings).toContain("run status is partial");
    expect(
      canonical.warnings.some((warning) =>
        warning.includes("crosslingual_semantic") &&
        warning.includes("status is partial"),
      ),
    ).toBe(true);

    const dir = writeValidBundle(manifest);
    const runner = verifyManifestFile(join(dir, "manifest.json"));
    expect(runner.ok).toBe(true);
    expect(
      runner.checks.find((check) => check.id === "canonical_consistency")
        ?.passed,
    ).toBe(true);
    const bundle = verifySubmissionDirectory(dir);
    expect(bundle.ok).toBe(true);
    expect(bundle.warnings.some((warning) => warning.message.includes("partial"))).toBe(
      true,
    );

    const forged = cloneManifest(manifest);
    forged.canonicalEligible = true;
    const forgedManifest = resign(forged);
    const forgedCanonical = verifyBenchmarkManifest(forgedManifest);
    expect(forgedCanonical.ok).toBe(false);
    expect(
      forgedCanonical.errors.some((e) => e.includes("canonicalEligible is true")),
    ).toBe(true);
    const forgedRunner = verifyManifestFile(
      join(
        writeBundle(forgedManifest, baseSubmission(forgedManifest)),
        "manifest.json",
      ),
    );
    expect(forgedRunner.ok).toBe(false);
    expect(forgedRunner.errors).toContain(
      "canonical_eligible_true_for_non_complete_status",
    );
    expect(forgedRunner.errors.join("\n")).toContain("canonicalEligible");
  });

  test("treats a partial suite in a complete run as noncanonical", () => {
    const input = baseInput();
    input.suites = [
      input.suites[0]!,
      { ...input.suites[1]!, status: "partial" },
    ];
    const manifest = buildBenchmarkManifest(input);
    expect(manifest.status).toBe("complete");
    expect(manifest.canonicalEligible).toBe(false);
    const canonical = verifyBenchmarkManifest(manifest);
    expect(canonical.ok).toBe(true);
    expect(canonical.canonicalEligible).toBe(false);
    expect(
      canonical.warnings.some((warning) => warning.includes("status is partial")),
    ).toBe(true);
  });

  test("requires failed or divergent suite accounting to be disclosed", () => {
    const manifest = makeManifest({
      status: "partial",
      suites: [
        baseInput().suites[0]!,
        { ...baseInput().suites[1]!, status: "partial" },
      ],
    });

    const undisclosed = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: {
          reviewed: true,
          matchingSuites: 1,
          divergentSuites: 0,
          failedSuites: 1,
        },
        discrepancies: [],
        failureLog: "second suite stopped early",
      }),
      manifest,
    );
    expect(undisclosed.ok).toBe(false);
    expect(errorCodes(undisclosed.errors)).toContain("undisclosed_divergence");

    const missingLog = verifySubmissionObjects(
      baseSubmission(manifest, {
        discrepancyAccounting: {
          reviewed: true,
          matchingSuites: 1,
          divergentSuites: 0,
          failedSuites: 1,
        },
        discrepancies: [
          {
            id: "D1",
            area: "crosslingual_semantic",
            severity: "major",
            description: "suite stopped after 12 of 30 queries",
            expected: 0.926,
            observed: 0.75,
          },
        ],
        failureLog: "",
      }),
      manifest,
    );
    expect(missingLog.ok).toBe(false);
    expect(errorCodes(missingLog.errors)).toContain(
      "failure_log_empty_with_failures",
    );

    const disclosedDir = writeValidBundle(manifest, {
      discrepancyAccounting: {
        reviewed: true,
        matchingSuites: 1,
        divergentSuites: 0,
        failedSuites: 1,
      },
      discrepancies: [
        {
          id: "D1",
          area: "crosslingual_semantic",
          severity: "major",
          description: "suite stopped after 12 of 30 queries",
          expected: 0.926,
          observed: 0.75,
        },
      ],
      failureLog: "attempt 1 stopped early; partial receipt published",
    });
    const disclosed = verifySubmissionDirectory(disclosedDir);
    expect(disclosed.ok).toBe(true);
    expect(disclosed.exitCode).toBe(0);
    expect(disclosed.summary?.suites).toEqual({
      matching: 1,
      divergent: 0,
      failed: 1,
      total: 2,
    });
    expect(disclosed.summary?.discrepancyCount).toBe(1);
  });
});
