import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { verifyBenchmarkManifest } from "../src/manifest.ts";
import { verifySubmissionObjects } from "../../reproduce/verify-submission.ts";
import {
  BENCHMARK_MANIFEST_SCHEMA,
  REPRO_PROFILE_IDS,
  REPRO_PROFILES,
  computeManifestSha256,
  executeReproPlan,
  findPublicLeaks,
  parseReproCliArgs,
  planProfileSteps,
  runPreflight,
  runReproCli,
  verifyManifestFile,
  type BenchmarkManifestV1,
  type ReproEnv,
  type ReproExec,
  type ReproPlanStep,
  type ReproProfileId,
} from "../src/repro-runner.ts";

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCacheDir(): string {
  const dir = tempDir("cortex-repro-cache-");
  for (const name of ["musique_ans_v1.0_dev.jsonl", "2wiki_val_100.json", "longmemeval_oracle.json"]) {
    writeFileSync(join(dir, name), "{}\n", "utf8");
  }
  mkdirSync(join(dir, "scifact"), { recursive: true });
  return dir;
}

const GOOD_ENV: ReproEnv = {
  CORTEX_LLM_BASE_URL: "http://10.20.30.40:4000/v1",
  CORTEX_LLM_API_KEY: "sk-verysecret-llm-key",
  CORTEX_EMBEDDING_MODEL: "embed-model-v1",
  CORTEX_RERANK_MODEL: "rerank-model-v1",
  CORTEX_INGEST_MODEL: "ingest-model-v1",
  CORTEX_BENCH_BASE_URL: "http://10.20.30.40:4000/v1",
  CORTEX_BENCH_API_KEY: "bench-secret-key-123",
};

const CLEAN_GIT = { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false };

const okExec: ReproExec = () => ({ exitCode: 0 });

function manifestFor(overrides: Record<string, unknown> = {}): BenchmarkManifestV1 {
  const base: Record<string, unknown> = {
    schema: BENCHMARK_MANIFEST_SCHEMA,
    gitCommit: CLEAN_GIT.commit,
    gitDirty: false,
    cortexVersion: "2.1.5",
    executedAt: "2026-12-17T12:00:00.000Z",
    profile: "smoke",
    status: "complete",
    canonicalEligible: false,
    datasets: [],
    models: {
      embedder: { model: "embed-model-v1", degraded: false },
      embedderDim: 256,
      reranker: { model: "rerank-model-v1", degraded: false },
      ingestModel: { model: "ingest-model-v1", degraded: false },
      decomposerModel: { model: "ingest-model-v1", degraded: false },
      readerModel: { model: "none", degraded: false },
      judgeModel: { model: "none", degraded: false },
    },
    flags: {
      queryPrefix: true,
      rerankPrefix: false,
      noDecomposer: false,
      cacheOff: false,
      ablation: null,
      mock: true,
      scale: "quick",
      suites: null,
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
      wallMs: 1234,
      ingestMs: 0,
      enrichMs: 0,
      queryMs: 0,
      embedTexts: 0,
      rerankCalls: 0,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: [
      {
        id: "conformance",
        origin: "cortex_authored",
        n: 50,
        primaryMetric: "pass_rate",
        score: 1,
        status: "complete",
      },
    ],
    ...overrides,
  };
  const withHash = {
    ...base,
    manifestSha256: computeManifestSha256(base),
  };
  return withHash as unknown as BenchmarkManifestV1;
}

function writeManifest(dir: string, manifest: unknown, name = "manifest.json"): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return path;
}

/* ------------------------------------------------------------------ profiles */

describe("REPRO_PROFILES contract", () => {
  test("defines exactly the four required profiles", () => {
    expect(Object.keys(REPRO_PROFILES).sort()).toEqual([...REPRO_PROFILE_IDS].sort());
    expect(REPRO_PROFILES.smoke.zeroKey).toBe(true);
    expect(REPRO_PROFILES.smoke.targetDurationSec).toBeLessThanOrEqual(300);
    expect(REPRO_PROFILES.reproduce.targetDurationSec).toBeLessThanOrEqual(3600);
    expect(REPRO_PROFILES.reproduce.requiresLiveModels).toBe(true);
    expect(REPRO_PROFILES.reproduce.requiresCacheDatasets).toBe(true);
    expect(REPRO_PROFILES.reproduce.enforcePrerequisites).toBe(true);
    expect(REPRO_PROFILES.reproduce.referenceHardware?.totalMemoryMb).toBeGreaterThanOrEqual(32768);
    expect(REPRO_PROFILES.external.targetDurationSec).toBeGreaterThan(3600);
    expect(REPRO_PROFILES.external.runtimeNote.toLowerCase()).toContain("not");
    expect(REPRO_PROFILES.external.runtimeNote.toLowerCase()).toContain("1h");
    expect(REPRO_PROFILES.production.summary).toContain("10k");
    expect(REPRO_PROFILES.production.summary).toContain("250k");
  });
});

/* ------------------------------------------------------------------- parser */

describe("parseReproCliArgs", () => {
  test("parses run with all flags and inline values", () => {
    const parsed = parseReproCliArgs([
      "run",
      "--profile=smoke",
      "--out",
      "/tmp/out",
      "--cache-dir=/tmp/cache",
      "--suites",
      "beir_scifact,bright,beir_scifact",
      "--dry-run",
      "--json",
    ]);
    expect(parsed).toMatchObject({
      command: "run",
      profile: "smoke",
      outDir: "/tmp/out",
      cacheDir: "/tmp/cache",
      suites: ["beir_scifact", "bright"],
      dryRun: true,
      json: true,
    });
  });

  test("parses reproduce profile defaults", () => {
    const parsed = parseReproCliArgs(["run", "--profile", "reproduce"]);
    expect(parsed).toMatchObject({ command: "run", profile: "reproduce", dryRun: false, json: false });
    if (parsed.command === "run") {
      expect(parsed.outDir).toBeUndefined();
      expect(parsed.suites).toBeUndefined();
    }
  });

  test("parses verify, preflight and help", () => {
    expect(parseReproCliArgs(["verify", "receipt.json", "--json"])).toEqual({
      command: "verify",
      manifestPath: "receipt.json",
      json: true,
    });
    expect(parseReproCliArgs(["preflight", "--profile", "external", "--cache-dir", "/c", "--json"])).toEqual({
      command: "preflight",
      profile: "external",
      cacheDir: "/c",
      json: true,
    });
    expect(parseReproCliArgs(["--help"])).toEqual({ command: "help", help: true });
    expect(parseReproCliArgs(["run", "--profile", "smoke", "-h"])).toEqual({ command: "help", help: true });
  });

  test("rejects unknown commands, profiles, flags and missing values", () => {
    expect(() => parseReproCliArgs([])).toThrow(/missing command/u);
    expect(() => parseReproCliArgs(["frobnicate"])).toThrow(/unknown command/u);
    expect(() => parseReproCliArgs(["run"])).toThrow(/requires --profile/u);
    expect(() => parseReproCliArgs(["run", "--profile", "weekly"])).toThrow(/unknown profile/u);
    expect(() => parseReproCliArgs(["run", "--profile", "smoke", "--out"])).toThrow(/requires a value/u);
    expect(() => parseReproCliArgs(["run", "--profile", "smoke", "--suites", " , "])).toThrow(/non-empty/u);
    expect(() => parseReproCliArgs(["run", "--profile", "smoke", "--bogus"])).toThrow(/unknown flag/u);
    expect(() => parseReproCliArgs(["verify"])).toThrow(/requires <manifest.json>/u);
    expect(() => parseReproCliArgs(["verify", "a.json", "b.json"])).toThrow(/exactly one/u);
    expect(() => parseReproCliArgs(["preflight"])).toThrow(/requires --profile/u);
  });
});

/* ---------------------------------------------------------------- preflight */

describe("runPreflight", () => {
  const cleanRuntime = (name: string) => ({
    available: true,
    version: name === "python3" ? "Python 3.11.9" : name === "node" ? "v22.10.0" : "1.2.22",
  });

  test("reports runtime, hardware, cache, git and configured roles", () => {
    const cacheDir = makeCacheDir();
    const result = runPreflight({
      profile: "reproduce",
      cacheDir,
      env: GOOD_ENV,
      runtimeProbe: cleanRuntime,
      gitProbe: () => CLEAN_GIT,
      hardwareProbe: () => ({
        os: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMb: 65536,
        cpuModel: "Reference CPU",
      }),
      now: () => new Date("2026-12-17T12:00:00.000Z"),
    });
    expect(result.profile).toBe("reproduce");
    expect(result.ok).toBe(true);
    expect(result.runtime.bun).toMatchObject({ available: true, version: "1.2.22" });
    expect(result.runtime.node).toMatchObject({ available: true, version: "v22.10.0" });
    expect(result.runtime.python3).toMatchObject({ available: true, version: "Python 3.11.9" });
    expect(result.hardware).toMatchObject({ cpuCount: 16, totalMemoryMb: 65536 });
    expect(result.cache).toMatchObject({ exists: true, complete: true, missing: [] });
    expect(result.git).toMatchObject(CLEAN_GIT);
    expect(result.models.roles.embedder).toMatchObject({
      configured: true,
      model: "embed-model-v1",
      endpointConfigured: true,
      apiKeyConfigured: true,
      modelEnvVar: "CORTEX_EMBEDDING_MODEL",
    });
    expect(result.models.configuredRoles).toEqual(
      expect.arrayContaining(["embedder", "reranker", "ingest"]),
    );
    expect(result.requirements.missingEnvVars).toEqual([]);
    expect(result.warnings).toHaveLength(0);
    expect(result.canonicalReady).toBe(true);
  });

  test("never prints secret values or URLs from the environment", () => {
    const cacheDir = makeCacheDir();
    const env: ReproEnv = {
      ...GOOD_ENV,
      CORTEX_LLM_BASE_URL: "https://internal.secret-host.example:8443/v1?api_key=leaky",
      CORTEX_RERANK_MODEL: "http://10.9.8.7/model",
      CORTEX_LLM_API_KEY: "sk-supersecret-123456789",
      CORTEX_BENCH_API_KEY: "bench-supersecret-987654",
    };
    const result = runPreflight({
      profile: "reproduce",
      cacheDir,
      env,
      runtimeProbe: cleanRuntime,
      gitProbe: () => CLEAN_GIT,
      hardwareProbe: () => ({ cpuCount: 16, totalMemoryMb: 65536 }),
    });
    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "internal.secret-host.example",
      "10.9.8.7",
      "sk-supersecret-123456789",
      "bench-supersecret-987654",
      "api_key=leaky",
      "https://",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    // The model label is sanitized to a bare public-safe value.
    expect(result.models.roles.reranker.model).not.toBe("http://10.9.8.7/model");
  });

  test("flags missing runtimes, missing live env names and missing cache entries", () => {
    const emptyCache = tempDir("cortex-repro-empty-cache-");
    const result = runPreflight({
      profile: "reproduce",
      cacheDir: emptyCache,
      env: {},
      runtimeProbe: (name) => ({ available: name !== "python3", version: name === "node" ? "v22.10.0" : "1.2.22" }),
      gitProbe: () => ({ commit: CLEAN_GIT.commit, dirty: true }),
      hardwareProbe: () => ({ cpuCount: 4, totalMemoryMb: 4096 }),
    });
    expect(result.runtime.python3.available).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.code === "runtime_missing:python3")).toBe(true);
    expect(result.warnings.some((warning) => warning.code === "git_worktree_dirty")).toBe(true);
    expect(result.warnings.some((warning) => warning.code === "hardware_below_reference")).toBe(true);
    expect(result.requirements.missingEnvVars).toEqual(
      expect.arrayContaining([
        "CORTEX_EMBEDDING_MODEL",
        "CORTEX_RERANK_MODEL",
        "CORTEX_INGEST_MODEL",
        "CORTEX_BENCH_BASE_URL",
        "CORTEX_BENCH_API_KEY",
      ]),
    );
    expect(result.requirements.missingCacheEntries).toEqual(
      expect.arrayContaining(["musique_ans_v1.0_dev.jsonl", "scifact"]),
    );
    expect(result.cache.exists).toBe(true);
    expect(result.cache.complete).toBe(false);
    // Warnings never contain absolute private paths, URLs or keys.
    expect(JSON.stringify(result.warnings)).not.toContain(emptyCache);
    expect(JSON.stringify(result.warnings)).not.toContain("http");
  });

  test("smoke preflight needs no live model roles", () => {
    const cacheDir = tempDir("cortex-repro-smoke-cache-");
    const result = runPreflight({
      profile: "smoke",
      cacheDir,
      env: {},
      runtimeProbe: cleanRuntime,
      gitProbe: () => CLEAN_GIT,
      hardwareProbe: () => ({ cpuCount: 4, totalMemoryMb: 8192 }),
    });
    expect(result.ok).toBe(true);
    expect(result.models.requiredRoles).toEqual([]);
    expect(result.requirements.missingEnvVars).toEqual([]);
    expect(result.cache.exists).toBe(true);
  });
});

/* -------------------------------------------------------------------- plans */

describe("planProfileSteps", () => {
  test("smoke plan is zero-key and bounded under 5 minutes", () => {
    const plan = planProfileSteps("smoke");
    expect(plan.map((step) => step.id)).toEqual(["conformance", "abstention-bench", "tier-ladder"]);
    expect(plan.every((step) => step.requiresLiveModels === false)).toBe(true);
    const ladder = plan.find((step) => step.id === "tier-ladder");
    expect(ladder?.argv).toEqual([
      "bun",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--mock",
      "--scale",
      "quick",
    ]);
    expect(plan.reduce((sum, step) => sum + step.timeoutSec, 0)).toBeLessThanOrEqual(
      REPRO_PROFILES.smoke.targetDurationSec,
    );
    expect(planProfileSteps("smoke")).toEqual(plan);
  });

  test("reproduce plan runs the canonical ladder, conformance and live benchmark", () => {
    const plan = planProfileSteps("reproduce");
    expect(plan.map((step) => step.id)).toEqual(["tier-ladder", "conformance", "live-benchmark"]);
    const ladder = plan.find((step) => step.id === "tier-ladder");
    expect(ladder?.argv).toEqual([
      "bun",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--scale",
      "standard",
      "--cache-off",
      "--rerank-prefix",
    ]);
    expect(ladder?.requiresLiveModels).toBe(true);
    expect(ladder?.origin).toBe("cortex_authored");
    const live = plan.find((step) => step.id === "live-benchmark");
    expect(live?.requiresLiveModels).toBe(true);
    expect(live?.argv).toContain("evals/live-benchmark/src/runner.ts");
    expect(plan.reduce((sum, step) => sum + step.timeoutSec, 0)).toBeLessThanOrEqual(
      REPRO_PROFILES.reproduce.targetDurationSec,
    );
  });

  test("external plan carries the suites selector and hours-to-days timeout", () => {
    const plan = planProfileSteps("external", {
      suites: ["beir_scifact", "bright", "beir_scifact"],
      cacheDir: "/var/cache/bench",
    });
    expect(plan).toHaveLength(1);
    const [step] = plan;
    expect(step?.id).toBe("external-bench");
    expect(step?.origin).toBe("external");
    expect(step?.requiresLiveModels).toBe(true);
    expect(step?.timeoutSec).toBeGreaterThan(3600);
    expect(step?.argv).toEqual([
      "bun",
      "run",
      "evals/external-bench/src/runner.ts",
      "--suites",
      "beir_scifact,bright",
      "--cache-dir",
      "/var/cache/bench",
    ]);
    const defaultPlan = planProfileSteps("external");
    expect(defaultPlan[0]?.argv).toEqual([
      "bun",
      "run",
      "evals/external-bench/src/runner.ts",
      "--suites",
      "all",
    ]);
  });

  test("production plan targets 10k / 60k / 250k synthetic scales", () => {
    const plan = planProfileSteps("production");
    expect(plan).toHaveLength(1);
    expect(plan[0]?.id).toBe("ops-scale-bench");
    expect(plan[0]?.argv.join(" ")).toContain("evals/ops-scale-bench/src/runner.ts");
    expect(plan[0]?.argv.join(" ")).toContain("10000,60000,250000");
  });

  test("cache-dir and suites propagate deterministically to the ladder", () => {
    const a = planProfileSteps("smoke", { cacheDir: "/tmp/cache", suites: ["beir_scifact"] });
    const b = planProfileSteps("smoke", { cacheDir: "/tmp/cache", suites: ["beir_scifact"] });
    expect(a).toEqual(b);
    expect(a.at(-1)?.argv).toEqual([
      "bun",
      "run",
      "evals/tier-ladder/src/run.ts",
      "--mock",
      "--scale",
      "quick",
      "--cache-dir",
      "/tmp/cache",
      "--suites",
      "beir_scifact",
    ]);
  });
});

/* ------------------------------------------------------------------ execute */

describe("executeReproPlan", () => {
  test("runs all four profiles with a mocked executor and writes valid manifests", async () => {
    const cacheDir = makeCacheDir();
    const env: ReproEnv = GOOD_ENV;
    const expected: Record<ReproProfileId, { canonical: boolean }> = {
      smoke: { canonical: false },
      reproduce: { canonical: true },
      external: { canonical: true },
      production: { canonical: true },
    };
    for (const profile of REPRO_PROFILE_IDS) {
      const outDir = tempDir(`cortex-repro-out-${profile}-`);
      const calls: string[] = [];
      const exec: ReproExec = (request) => {
        calls.push(request.id);
        if (request.id === "external-bench") {
          // A successful child supplies actual per-suite receipts. Exit 0 alone
          // is covered separately as a failed external run.
          const id = "beir_scifact_full";
          writeManifest(join(outDir, "steps", request.id), manifestFor({
            profile: "external", canonicalEligible: true, flags: { fixture: false },
            datasets: [{ id, origin: "external", upstreamRef: "https://example.org/scifact",
              license: "CC BY-SA 4.0", accessStatus: "public", contentSha256: "a".repeat(64),
              splitHash: "b".repeat(64), splitRule: "official test", nDocuments: 5183, nQueries: 300 }],
            suites: [{ id, origin: "external", n: 300, primaryMetric: "ndcg_cut_10", score: 0.5, status: "complete" }],
          }));
        }
        return { exitCode: 0 };
      };
      const plan = planProfileSteps(profile, profile === "external" ? { suites: ["beir_scifact_full"] } : {});
      const result = await executeReproPlan(plan, {
        profile,
        outDir,
        cacheDir,
        env,
        gitInfo: CLEAN_GIT,
        exec,
        now: () => new Date("2026-12-17T12:00:00.000Z"),
      });
      expect(calls).toEqual(plan.map((step) => step.id));
      expect(result.status).toBe("complete");
      expect(result.exitCode).toBe(0);
      expect(result.canonicalEligible).toBe(expected[profile].canonical);
      expect(result.manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
      expect(result.manifest.profile).toBe(profile);
      expect(result.manifest.executedAt).toBe("2026-12-17T12:00:00.000Z");
      expect(result.manifest.seeds).toEqual({ bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 });
      expect(result.manifest.models.embedder).toEqual({ model: "embed-model-v1", degraded: false });
      expect(result.manifest.suites).toHaveLength(plan.length);
      expect(result.manifest.accounting.wallMs).toBeGreaterThanOrEqual(0);
      expect(result.manifestPath).toBe(join(outDir, "manifest.json"));
      expect(result.summaryPath).toBe(join(outDir, "summary.md"));
      expect(existsSync(result.manifestPath ?? "")).toBe(true);
      expect(existsSync(result.summaryPath ?? "")).toBe(true);
      const summary = readFileSync(result.summaryPath ?? "", "utf8");
      expect(summary).toContain(`# Cortex benchmark reproduction — ${profile}`);
      expect(summary).toContain("Status:** `complete`");
      const written = readFileSync(result.manifestPath ?? "", "utf8");
      for (const forbidden of [
        "10.20.30.40",
        "sk-verysecret-llm-key",
        "bench-secret-key-123",
        "http://",
      ]) {
        expect(written).not.toContain(forbidden);
      }
      const verification = verifyManifestFile(result.manifestPath ?? "");
      expect(verification.ok).toBe(true);
      expect(verification.errors).toEqual([]);
      const canonicalVerification = verifyBenchmarkManifest(result.manifest);
      expect(canonicalVerification.ok).toBe(true);
      expect(canonicalVerification.errors).toEqual([]);
      const submissionCheck = verifySubmissionObjects(
        {
          schema: "cortex/reproduction-submission@1",
          submitter: { name: "External Verifier", affiliation: "Independent Lab", independent: true },
          gitCommit: result.manifest.gitCommit,
          cortexVersion: result.manifest.cortexVersion,
          profile: result.manifest.profile,
          command: `bun run evals/credibility/src/repro-runner.ts run --profile ${profile}`,
          manifestPath: "manifest.json",
          manifestSha256: result.manifest.manifestSha256,
          hardware: {
            os: result.manifest.environment.os,
            arch: result.manifest.environment.arch,
            cpuCount: result.manifest.environment.cpuCount,
            totalMemoryMb: result.manifest.environment.totalMemoryMb,
          },
          runtime: {
            runtime: result.manifest.environment.runtime,
            wallSeconds: 1,
            executedAt: result.manifest.executedAt,
            liveModels: profile !== "smoke",
          },
          discrepancies: [],
          discrepancyAccounting: {
            reviewed: true,
            matchingSuites: result.manifest.suites.length,
            divergentSuites: 0,
            failedSuites: 0,
          },
          failureLog: "",
        },
        result.manifest,
      );
      expect(submissionCheck.ok).toBe(true);
      expect(submissionCheck.errors).toEqual([]);
    }
  });

  test("reproduce explicitly degrades when live env vars or cached datasets are missing", async () => {
    const missingCache = join(tempDir("cortex-repro-missing-cache-"), "does-not-exist");
    const outDir = tempDir("cortex-repro-degraded-");
    const plan = planProfileSteps("reproduce");
    const result = await executeReproPlan(plan, {
      profile: "reproduce",
      outDir,
      cacheDir: missingCache,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: okExec,
      now: () => new Date("2026-12-17T12:00:01.000Z"),
    });
    expect(result.status).toBe("degraded");
    expect(result.canonicalEligible).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.warnings.join("\n")).toContain("CORTEX_EMBEDDING_MODEL");
    expect(result.warnings.join("\n")).toContain("CORTEX_BENCH_BASE_URL");
    expect(result.warnings.join("\n")).toContain("musique_ans_v1.0_dev.jsonl");
    expect(result.warnings.join("\n")).not.toContain(missingCache);
    const ladder = result.steps.find((step) => step.id === "tier-ladder");
    const live = result.steps.find((step) => step.id === "live-benchmark");
    const conformance = result.steps.find((step) => step.id === "conformance");
    expect(ladder?.status).toBe("degraded");
    expect(live?.status).toBe("degraded");
    expect(conformance?.status).toBe("passed");
    expect(result.manifest.status).toBe("degraded");
    expect(result.manifest.canonicalEligible).toBe(false);
    const verification = verifyManifestFile(result.manifestPath ?? "");
    expect(verification.ok).toBe(true);
  });

  test("marks overall partial on a failing step and failed when every step fails", async () => {
    const outDir = tempDir("cortex-repro-partial-");
    const plan = planProfileSteps("smoke");
    const partialExec: ReproExec = (request) => ({
      exitCode: request.id === "conformance" ? 1 : 0,
    });
    const partial = await executeReproPlan(plan, {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: partialExec,
    });
    expect(partial.status).toBe("partial");
    expect(partial.exitCode).toBe(1);
    expect(partial.canonicalEligible).toBe(false);
    expect(partial.steps.find((step) => step.id === "conformance")?.status).toBe("failed");
    expect(partial.steps.find((step) => step.id === "tier-ladder")?.status).toBe("passed");
    expect(partial.manifest.accounting.failedCases).toBe(1);

    const allFailed = await executeReproPlan(plan, {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: () => ({ exitCode: 2 }),
    });
    expect(allFailed.status).toBe("failed");
    expect(allFailed.exitCode).toBe(1);
    expect(allFailed.manifest.accounting.failedCases).toBe(3);
  });

  test("marks timed-out and throwing steps without hanging", async () => {
    const outDir = tempDir("cortex-repro-timeout-");
    const step: ReproPlanStep = {
      id: "slow",
      label: "Slow step",
      argv: ["bun", "run", "slow.ts"],
      timeoutSec: 0.02,
      origin: "cortex_authored",
      requiresLiveModels: false,
    };
    const timedOut = await executeReproPlan([step], {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: () => new Promise(() => {}),
    });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.steps[0]?.status).toBe("timed_out");
    expect(timedOut.steps[0]?.timedOut).toBe(true);

    const threw = await executeReproPlan([step], {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: () => {
        throw new Error("boom https://private.example/v1 sk-secretkey123456");
      },
    });
    expect(threw.status).toBe("failed");
    expect(threw.steps[0]?.status).toBe("failed");
    // Error text is sanitized before entering the manifest.
    expect(threw.manifest.warnings?.join("\n")).not.toContain("private.example");
    expect(threw.manifest.warnings?.join("\n")).not.toContain("sk-secretkey123456");
    expect(verifyManifestFile(threw.manifestPath ?? "").ok).toBe(true);
  });

  test("marks a step degraded when the executor reports fallback/degraded", async () => {
    const outDir = tempDir("cortex-repro-step-degraded-");
    const plan = planProfileSteps("smoke");
    const degradedExec: ReproExec = (request) =>
      request.id === "tier-ladder"
        ? {
            exitCode: 0,
            degraded: true,
            warnings: ["Arm C skipped: CORTEX_BENCH_BASE_URL/CORTEX_BENCH_API_KEY not set"],
          }
        : { exitCode: 0 };
    const result = await executeReproPlan(plan, {
      profile: "smoke",
      outDir,
      env: {},
      gitInfo: CLEAN_GIT,
      exec: degradedExec,
    });
    expect(result.status).toBe("degraded");
    expect(result.exitCode).toBe(0);
    expect(result.canonicalEligible).toBe(false);
    const ladder = result.steps.find((step) => step.id === "tier-ladder");
    expect(ladder?.status).toBe("degraded");
    expect(ladder?.warnings.join("\n")).toContain("Arm C skipped");
    expect(result.manifest.warnings?.join("\n")).toContain("Arm C skipped");
  });

  test("isolates tier-ladder/live-benchmark outputs under outDir and sanitizes private paths in manifest argv", async () => {
    const outDir = tempDir("cortex-repro-isolated-");
    const observedArgv: Record<string, string[]> = {};
    const exec: ReproExec = (request) => {
      observedArgv[request.id] = [...request.argv];
      return { exitCode: 0 };
    };
    const plan = planProfileSteps("smoke", { cacheDir: "/home/alice/.local/state/cortex-bench-cache" });
    const result = await executeReproPlan(plan, {
      profile: "smoke",
      outDir,
      cacheDir: "/home/alice/.local/state/cortex-bench-cache",
      env: {},
      gitInfo: CLEAN_GIT,
      exec,
      now: () => new Date("2026-12-20T20:00:00.000Z"),
    });
    expect(observedArgv["tier-ladder"]).toContain("--out");
    expect(observedArgv["tier-ladder"]).toContain(join(outDir, "steps", "tier-ladder"));
    const manifestJson = JSON.stringify(result.manifest);
    expect(manifestJson).not.toContain("/home/alice");
    expect(verifyManifestFile(result.manifestPath ?? "").ok).toBe(true);
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
  });

  test("does not execute or write files on a dry-run CLI invocation", async () => {
    const outDir = tempDir("cortex-repro-dry-run-");
    let called = false;
    const output: string[] = [];
    const code = await runReproCli(
      ["run", "--profile", "reproduce", "--out", outDir, "--dry-run", "--json"],
      {
        stdout: (line) => output.push(line),
        exec: () => {
          called = true;
          return { exitCode: 0 };
        },
        env: GOOD_ENV,
        cwd: outDir,
      },
    );
    expect(code).toBe(0);
    expect(called).toBe(false);
    expect(existsSync(join(outDir, "manifest.json"))).toBe(false);
    const payload = JSON.parse(output.join("\n")) as {
      profile: string;
      dryRun: boolean;
      steps: ReproPlanStep[];
    };
    expect(payload.profile).toBe("reproduce");
    expect(payload.dryRun).toBe(true);
    expect(payload.steps.map((step) => step.id)).toEqual(["tier-ladder", "conformance", "live-benchmark"]);
  });
});

/* --------------------------------------------------------------- verifier */

describe("verifyManifestFile", () => {
  test("accepts a valid manifest and reports all checks", () => {
    const dir = tempDir("cortex-repro-verify-");
    const path = writeManifest(dir, manifestFor());
    const result = verifyManifestFile(path);
    expect(result.ok).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.checks.map((check) => check.id)).toEqual(
      expect.arrayContaining([
        "json",
        "schema",
        "structure",
        "manifest_sha256",
        "canonical_consistency",
        "leak_scan",
      ]),
    );
    expect(result.checks.every((check) => check.passed)).toBe(true);
  });

  test("allows manifestSha256 to be absent and still verifies structure/leaks", () => {
    const dir = tempDir("cortex-repro-verify-nohash-");
    const manifest = manifestFor();
    delete manifest.manifestSha256;
    const path = writeManifest(dir, manifest);
    const result = verifyManifestFile(path);
    expect(result.ok).toBe(true);
    expect(result.checks.find((check) => check.id === "manifest_sha256")?.passed).toBe(true);
  });

  test("rejects missing file, invalid JSON, wrong schema and missing fields", () => {
    const dir = tempDir("cortex-repro-verify-invalid-");
    const missing = verifyManifestFile(join(dir, "missing.json"));
    expect(missing.ok).toBe(false);
    expect(missing.exitCode).toBe(1);
    expect(missing.errors.join("\n")).toContain("unreadable_manifest");

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{ not json", "utf8");
    const invalidJson = verifyManifestFile(badJson);
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.errors).toContain("invalid_json");

    const wrongSchema = writeManifest(dir, manifestFor({ schema: "cortex/benchmark-manifest@2" }), "schema.json");
    const schemaResult = verifyManifestFile(wrongSchema);
    expect(schemaResult.ok).toBe(false);
    expect(schemaResult.errors).toContain("schema_mismatch");

    const missingField = manifestFor();
    delete (missingField as unknown as Record<string, unknown>).accounting;
    const missingPath = writeManifest(dir, missingField, "missing-field.json");
    const missingResult = verifyManifestFile(missingPath);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.errors).toContain("missing_field:accounting");
  });

  test("rejects a tampered manifestSha256", () => {
    const dir = tempDir("cortex-repro-verify-hash-");
    const manifest = manifestFor();
    manifest.manifestSha256 = "0".repeat(64);
    const path = writeManifest(dir, manifest);
    const result = verifyManifestFile(path);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("manifest_sha256_mismatch");
    expect(result.exitCode).toBe(1);
  });

  test("leak-scans secrets, IPs, private hosts and private paths", () => {
    const dir = tempDir("cortex-repro-verify-leaks-");
    const leaked = manifestFor({
      flags: {
        queryPrefix: true,
        rerankPrefix: false,
        noDecomposer: false,
        cacheOff: false,
        ablation: null,
        mock: true,
        scale: "quick",
        suites: null,
        note: "api_key=supersecretvalue123 /home/alice/cortex 10.1.2.3 http://internal.local/v1 sk-abcdefghijk",
      },
    });
    const path = writeManifest(dir, leaked);
    const result = verifyManifestFile(path);
    expect(result.ok).toBe(false);
    const text = result.errors.join("\n");
    expect(text).toContain("leak:key-assignment@flags.note");
    expect(text).toContain("leak:private-path@flags.note");
    expect(text).toContain("leak:ipv4@flags.note");
    expect(text).toContain("leak:openai-key@flags.note");
    expect(text).toContain("leak:url@flags.note");
    expect(result.leaks.length).toBeGreaterThan(0);
  });

  test("allows public upstreamRef URLs but still flags private host/IP leaks", () => {
    const dir = tempDir("cortex-repro-verify-upstream-");
    const dataset = {
      id: "beir_scifact",
      origin: "external",
      upstreamRef: "https://example.org/datasets/scifact.zip",
      license: "CC0",
      accessStatus: "public",
      contentSha256: "a".repeat(64),
      splitHash: "b".repeat(64),
      splitRule: "deterministicSplit-40-60",
      nDocuments: 5183,
      nQueries: 300,
    };
    const okManifest = manifestFor({ datasets: [dataset] });
    const okPath = writeManifest(dir, okManifest, "ok.json");
    expect(verifyManifestFile(okPath).ok).toBe(true);

    const privateDataset = { ...dataset, upstreamRef: "http://10.0.0.12/scifact.zip" };
    const badManifest = manifestFor({ datasets: [privateDataset] });
    const badPath = writeManifest(dir, badManifest, "bad.json");
    expect(verifyManifestFile(badPath).errors.some((error) => error.startsWith("leak:ipv4@datasets[0]"))).toBe(true);
  });

  test("rejects legacy null model roles and missing suites so both verifiers agree", () => {
    const dir = tempDir("cortex-repro-verify-legacy-");
    const broken = manifestFor() as unknown as Record<string, unknown>;
    broken.models = {
      embedder: null,
      embedderDim: 256,
      reranker: null,
      ingestModel: null,
      decomposerModel: null,
      readerModel: null,
      judgeModel: null,
    };
    delete broken.suites;
    broken.manifestSha256 = computeManifestSha256(broken);
    const path = writeManifest(dir, broken, "legacy.json");
    const runnerResult = verifyManifestFile(path);
    const canonicalResult = verifyBenchmarkManifest(broken);
    expect(runnerResult.ok).toBe(false);
    expect(canonicalResult.ok).toBe(false);
    expect(runnerResult.errors.join("\n")).toContain("suites");
    expect(runnerResult.errors.join("\n")).toContain("models.embedder");
  });

  test("rejects canonicalEligible true while git is dirty or providerErrors > 0", () => {
    const dir = tempDir("cortex-repro-verify-canonical-");
    const dirty = manifestFor({ gitDirty: true, canonicalEligible: true });
    const dirtyResult = verifyManifestFile(writeManifest(dir, dirty, "dirty.json"));
    expect(dirtyResult.ok).toBe(false);
    expect(dirtyResult.errors).toContain("canonical_eligible_true_while_git_dirty");

    const baseAccounting = manifestFor().accounting as unknown as Record<string, number>;
    const withErrors = manifestFor({
      canonicalEligible: true,
      accounting: { ...baseAccounting, providerErrors: 2 },
    });
    const errResult = verifyManifestFile(writeManifest(dir, withErrors, "errors.json"));
    expect(errResult.ok).toBe(false);
    expect(errResult.errors).toContain("canonical_eligible_true_with_provider_errors");
  });

  test("findPublicLeaks names leak classes without echoing values", () => {
    expect(findPublicLeaks("clean model-name")).toEqual([]);
    const classes = findPublicLeaks("Bearer abcdefghijk sk-1234567890 192.168.1.10 /home/bob/x");
    expect(classes).toEqual(
      expect.arrayContaining(["bearer", "openai-key", "ipv4", "private-path"]),
    );
  });
});
