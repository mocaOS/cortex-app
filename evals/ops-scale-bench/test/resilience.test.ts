/**
 * Hermetic tests for the production resilience lab (`resilience.ts`) and the
 * unified ops-scale runner (`runner.ts`).
 *
 * Every probe runs against throwaway temp SQLite files with bounded fixtures:
 *  - multi-scope scaling across N = 2, 8, 16 with zero cross-scope leaks;
 *  - concurrent in-process Promise writers + multi-process Bun writers against
 *    the same WAL file with zero lost commits and a valid audit chain;
 *  - a real child `bun` process killed with `SIGKILL` mid-write/forget, then
 *    reopened: WAL `integrity_check` ok, committed records intact, completed
 *    forgets absent with tombstones intact, audit chain valid;
 *  - hot `VACUUM INTO` backup/restore timing, manifest checksums, post-restore
 *    audit chain + recall parity and fail-closed tampered-archive rejection;
 *  - the unified runner emits a verified `cortex/benchmark-manifest@1` plus
 *    Markdown/JSON reports.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  verifyBenchmarkManifest,
  type BenchmarkManifest,
} from "../../credibility/src/manifest.ts";
import {
  runBackupRestoreProbe,
  runConcurrentWriterProbe,
  runCrashRestartProbe,
  runMultiScopeScaleProbe,
} from "../src/resilience.ts";
import {
  parseOpsScaleRunnerArgs,
  runOpsScaleBench,
  runOpsScaleBenchCli,
} from "../src/runner.ts";

function expectFiniteNonNegative(value: unknown): number {
  expect(typeof value).toBe("number");
  const numeric = value as number;
  expect(Number.isFinite(numeric)).toBe(true);
  expect(numeric).toBeGreaterThanOrEqual(0);
  return numeric;
}

describe("multi-scope scale probe", () => {
  test(
    "measures wildcard + subset recall p50/p95 across N=2,8,16 with zero cross-scope leaks",
    async () => {
      const result = await runMultiScopeScaleProbe({
        scopeCounts: [2, 8, 16],
        recordsPerScope: 3,
        k: 5,
      });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.totalCrossScopeLeaks).toBe(0);
      expect(result.tiers.map((tier) => tier.scopeCount)).toEqual([2, 8, 16]);
      for (const tier of result.tiers) {
        expect(tier.crossScopeLeaks).toBe(0);
        expect(tier.wildcardQueries).toBe(tier.scopeCount);
        expect(tier.subsetQueries).toBe(tier.scopeCount);
        expect(tier.pinnedQueries).toBe(tier.scopeCount);
        expect(tier.negativeQueries).toBe(tier.scopeCount);
        const wildcardP50 = expectFiniteNonNegative(tier.wildcardP50Ms);
        const wildcardP95 = expectFiniteNonNegative(tier.wildcardP95Ms);
        expect(wildcardP95).toBeGreaterThanOrEqual(wildcardP50);
        const subsetP50 = expectFiniteNonNegative(tier.subsetP50Ms);
        const subsetP95 = expectFiniteNonNegative(tier.subsetP95Ms);
        expect(subsetP95).toBeGreaterThanOrEqual(subsetP50);
        const pinnedP50 = expectFiniteNonNegative(tier.pinnedP50Ms);
        const pinnedP95 = expectFiniteNonNegative(tier.pinnedP95Ms);
        expect(pinnedP95).toBeGreaterThanOrEqual(pinnedP50);
        expect(tier.records).toBe(tier.scopeCount * 4);
        expect(tier.wildcardHits).toBeGreaterThan(0);
        expect(tier.subsetHits).toBeGreaterThan(0);
        expect(tier.pinnedHits).toBeGreaterThan(0);
      }
      expect(result.checks.every((check) => check.ok)).toBe(true);
      expectFiniteNonNegative(result.elapsedMs);
    },
    30_000,
  );
});

describe("concurrent multi-writer probe", () => {
  test(
    "Promise + multi-process Bun writers lose zero commits and keep the audit chain intact",
    async () => {
      const result = await runConcurrentWriterProbe({
        streams: 3,
        recordsPerStream: 4,
        processWriters: 2,
        recordsPerProcess: 3,
        workerTimeoutMs: 20_000,
      });
      expect(result.inProcessErrors).toEqual([]);
      expect(result.processWorkerErrors).toEqual([]);
      expect(result.checks.filter((check) => !check.ok)).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.inProcessCommitted).toBe(12);
      expect(result.processCommitted).toBe(6);
      expect(result.totalExpectedRecords).toBe(18);
      expect(result.totalVerifiedRecords).toBe(18);
      expect(result.lostCommittedRecords).toBe(0);
      expect(result.corruptErrors).toBe(0);
      expect(result.auditChainOk).toBe(true);
      expect(result.integrityOk).toBe(true);
      expect(result.integrityDetail).toBe("ok");
      expect(result.checks.every((check) => check.ok)).toBe(true);
      expectFiniteNonNegative(result.elapsedMs);
      expect(result.disposableRoot).toBe(true);
      // All temp directories and child processes are cleaned up on return.
      expect(existsSync(result.root)).toBe(false);
    },
    45_000,
  );
});

describe("crash / restart (SIGKILL) probe", () => {
  test(
    "kill -9 mid write/forget recovers WAL integrity, committed rows, tombstones and audit chain",
    async () => {
      const result = await runCrashRestartProbe({
        minCommittedBeforeKill: 3,
        minForgottenBeforeKill: 2,
        timeoutMs: 15_000,
      });
      expect(result.ok).toBe(true);
      expect(result.killedBySigkill).toBe(true);
      expect(result.killSignal).toBe("SIGKILL");
      expect(result.killTimedOut).toBe(false);
      expect(result.committedBeforeKill).toBeGreaterThanOrEqual(3);
      expect(result.forgottenBeforeKill).toBeGreaterThanOrEqual(2);
      expect(result.committedSurvived).toBe(result.committedBeforeKill);
      expect(result.forgottenAbsent).toBe(result.forgottenBeforeKill);
      expect(result.tombstonesIntact).toBe(result.forgottenBeforeKill);
      expect(result.integrityOk).toBe(true);
      expect(result.integrityDetail).toBe("ok");
      expect(result.auditChainOk).toBe(true);
      expect(result.auditFailures).toEqual([]);
      expectFiniteNonNegative(result.dbBytesAtCrash);
      expectFiniteNonNegative(result.walBytesAtCrash);
      expect(result.checks.every((check) => check.ok)).toBe(true);
      expectFiniteNonNegative(result.elapsedMs);
      expect(result.disposableRoot).toBe(true);
      // The child process was reaped and the temp root removed.
      expect(existsSync(result.root)).toBe(false);
    },
    45_000,
  );
});

describe("hot VACUUM INTO backup & restore probe", () => {
  test(
    "measures backup/restore timing, verifies checksums, audit chain, recall parity and tamper fail-closed",
    async () => {
      const result = await runBackupRestoreProbe({ tamperCheck: true });
      expect(result.ok).toBe(true);
      expect(result.dbBytes).toBeGreaterThan(0);
      expectFiniteNonNegative(result.backupElapsedMs);
      expectFiniteNonNegative(result.restoreElapsedMs);
      expectFiniteNonNegative(result.backupThroughputMbPerSec);
      expectFiniteNonNegative(result.restoreThroughputMbPerSec);
      expect(result.manifestChecksumsOk).toBe(true);
      expect(result.manifestFilesChecked).toBeGreaterThan(0);
      expect(result.manifestDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(result.manifestAuditMatchesRestore).toBe(true);
      expect(result.postRestoreAuditValid).toBe(true);
      expect(result.postRestoreIntegrityOk).toBe(true);
      expect(result.recallParity).toBe(true);
      expect(result.parityQueries).toBeGreaterThan(0);
      expect(result.parityMatched).toBe(result.parityQueries);
      expect(result.tamperCheckPerformed).toBe(true);
      expect(result.tamperChecksumRejected).toBe(true);
      expect(result.counts.evidence).toBeGreaterThan(0);
      expect(result.counts.tombstones).toBeGreaterThan(0);
      expect(result.checks.every((check) => check.ok)).toBe(true);
      expectFiniteNonNegative(result.elapsedMs);
      expect(result.disposableRoot).toBe(true);
      expect(existsSync(result.root)).toBe(false);
    },
    45_000,
  );
});

describe("ops-scale-bench runner", () => {
  test("parses CLI flags including --preset, --include-resilience, --out, --json and --scales", () => {
    const parsed = parseOpsScaleRunnerArgs([
      "--preset",
      "tiny",
      "--include-resilience",
      "--out",
      "artifacts",
      "--json",
    ]);
    expect(parsed.presets).toEqual(["tiny"]);
    expect(parsed.includeResilience).toBe(true);
    expect(parsed.outDir).toBe("artifacts");
    expect(parsed.json).toBe(true);
    expect(parsed.seed).toBe(42);
    expect(parsed.k).toBe(5);

    const scales = parseOpsScaleRunnerArgs(["--scales", "10000,60000,250000"]);
    expect(scales.presets).toEqual(["small", "medium", "large"]);
    expect(scales.includeResilience).toBe(false);

    expect(() => parseOpsScaleRunnerArgs(["--preset", "huge"])).toThrow(/unknown preset/);
    expect(() => parseOpsScaleRunnerArgs(["--nope"])).toThrow(/unknown argument/);
  });

  test("CLI --help prints usage without running a workload", async () => {
    const result = await runOpsScaleBenchCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ops-scale-bench/src/runner.ts");
    expect(result.stdout).toContain("--include-resilience");
  });

  test(
    "runs tiny preset with resilience and emits a verified manifest + Markdown/JSON reports",
    async () => {
      const outDir = mkdtempSync(join(tmpdir(), "cortex-ops-runner-test-"));
      try {
        const report = await runOpsScaleBench({
          presets: ["tiny"],
          includeResilience: true,
          seed: 42,
          k: 5,
          outDir,
          resilience: {
            multiScope: { scopeCounts: [2, 8, 16], recordsPerScope: 3, k: 5 },
            concurrentWriters: {
              streams: 2,
              recordsPerStream: 3,
              processWriters: 2,
              recordsPerProcess: 2,
              workerTimeoutMs: 20_000,
            },
            crashRestart: {
              minCommittedBeforeKill: 2,
              minForgottenBeforeKill: 1,
              timeoutMs: 15_000,
            },
            backupRestore: { tamperCheck: true },
          },
        });

        expect(report.ok).toBe(true);
        expect(report.schema).toBe("cortex/ops-scale-bench@1");
        expect(report.includeResilience).toBe(true);
        expect(report.manifest.schema).toBe("cortex/benchmark-manifest@1");
        expect(report.manifestVerification.ok).toBe(true);
        expect(report.manifestVerification.errors).toEqual([]);
        expect(verifyBenchmarkManifest(report.manifest).ok).toBe(true);
        expect(report.manifest.suites.length).toBeGreaterThanOrEqual(6);
        expect(report.manifest.suites.every((suite) => suite.status === "complete")).toBe(true);
        expect(report.manifest.status).toBe("complete");
        expect(report.manifest.datasets).toHaveLength(1);
        expect(report.manifest.datasets[0]?.origin).toBe("cortex_authored");
        expect(report.manifest.datasets[0]?.nDocuments).toBe(200);

        expect(report.presets).toHaveLength(1);
        const run = report.presets[0];
        expect(run).toBeDefined();
        if (!run) throw new Error("missing preset run");
        expect(run.preset).toBe("tiny");
        expect(run.build.evidenceCount).toBe(200);
        expect(run.build.beliefCount).toBe(500);
        expect(run.build.scopeCount).toBe(2);
        expect(run.build.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(run.verifyAudit.ok).toBe(true);
        expect(run.recall.queryCount).toBeGreaterThan(0);
        expectFiniteNonNegative(run.verifyAudit.elapsedMs);
        expect(run.resilience).toBeDefined();
        if (!run.resilience) throw new Error("missing resilience results");
        expect(run.resilience.multiScope.ok).toBe(true);
        expect(run.resilience.multiScope.totalCrossScopeLeaks).toBe(0);
        expect(run.resilience.concurrentWriters.ok).toBe(true);
        expect(run.resilience.concurrentWriters.lostCommittedRecords).toBe(0);
        expect(run.resilience.concurrentWriters.auditChainOk).toBe(true);
        expect(run.resilience.crashRestart.ok).toBe(true);
        expect(run.resilience.crashRestart.killSignal).toBe("SIGKILL");
        expect(run.resilience.crashRestart.integrityOk).toBe(true);
        expect(run.resilience.crashRestart.auditChainOk).toBe(true);
        expect(run.resilience.backupRestore.ok).toBe(true);
        expect(run.resilience.backupRestore.manifestChecksumsOk).toBe(true);
        expect(run.resilience.backupRestore.postRestoreAuditValid).toBe(true);
        expect(run.resilience.backupRestore.recallParity).toBe(true);
        expect(run.resilience.backupRestore.tamperChecksumRejected).toBe(true);

        // Artifacts are written, parseable and verified.
        expect(report.artifacts).toBeDefined();
        const artifacts = report.artifacts;
        if (!artifacts) throw new Error("missing artifacts");
        expect(existsSync(artifacts.manifestJson)).toBe(true);
        expect(existsSync(artifacts.manifestMarkdown)).toBe(true);
        expect(existsSync(artifacts.reportJson)).toBe(true);
        expect(existsSync(artifacts.reportMarkdown)).toBe(true);

        const manifestFromDisk = JSON.parse(
          readFileSync(artifacts.manifestJson, "utf8"),
        ) as BenchmarkManifest;
        expect(manifestFromDisk.schema).toBe("cortex/benchmark-manifest@1");
        expect(manifestFromDisk.manifestSha256).toBe(report.manifest.manifestSha256);
        const diskVerification = verifyBenchmarkManifest(manifestFromDisk);
        expect(diskVerification.ok).toBe(true);
        expect(diskVerification.errors).toEqual([]);

        const reportFromDisk = JSON.parse(readFileSync(artifacts.reportJson, "utf8")) as {
          schema?: string;
          manifest?: { manifestSha256?: string };
        };
        expect(reportFromDisk.schema).toBe("cortex/ops-scale-bench@1");
        expect(reportFromDisk.manifest?.manifestSha256).toBe(report.manifest.manifestSha256);

        const markdown = readFileSync(artifacts.reportMarkdown, "utf8");
        expect(markdown).toContain("# Cortex Ops Scale & Resilience Lab Report");
        expect(markdown).toContain("## Multi-Scope Scaling");
        expect(markdown).toContain("## Concurrency, Crash/Restart & Backup/Restore");
        expect(markdown).toContain("Benchmark Run Manifest");
        expect(markdown).toContain(report.manifest.manifestSha256);
        const manifestMarkdown = readFileSync(artifacts.manifestMarkdown, "utf8");
        expect(manifestMarkdown).toContain("cortex/benchmark-manifest@1");
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
