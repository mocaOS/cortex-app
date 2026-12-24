import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildBenchmarkManifest, verifyBenchmarkManifest } from "../src/manifest.ts";
import {
  STEP_IDS_WITH_OUT_FLAG,
  computeManifestSha256,
  evaluateProfileRequirements,
  executeReproPlan,
  parseReproCliArgs,
  planProfileSteps,
  runReproCli,
  verifyManifestFile,
  type ReproEnv,
  type ReproExec,
} from "../src/repro-runner.ts";
import { parseExternalBenchCliArgs, runExternalBench } from "../../external-bench/src/runner.ts";

test("external selectors reject duplicates before planning, regardless of flag order", () => {
  const suite = "beir_scifact_full";
  const args = ["--suites", `${suite}, longmemeval_s_full, ${suite}`];
  expect(() => parseReproCliArgs(["run", ...args, "--profile=external", "--fixture"]))
    .toThrow(/duplicate/i);
  const repeated = ["--suites", suite, "--suites=longmemeval_s_full"];
  expect(() => parseReproCliArgs(["run", "--profile", "external", ...repeated]))
    .toThrow(/--suites/i);
  expect(() => parseExternalBenchCliArgs(repeated)).toThrow(/--suites/i);
  expect(parseReproCliArgs(["run", "--suites", suite, "--profile=external"]))
    .toMatchObject({ suites: [suite] });
});

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CLEAN_GIT = {
  commit: "0123456789abcdef0123456789abcdef01234567",
  dirty: false,
};

const FIXED_NOW = () => new Date("2026-12-23T12:00:00.000Z");

const GOOD_ENV: ReproEnv = {
  CORTEX_LLM_BASE_URL: "http://10.20.30.40:4000/v1",
  CORTEX_EMBEDDING_MODEL: "embed-model-v1",
  CORTEX_RERANK_MODEL: "rerank-model-v1",
  CORTEX_INGEST_MODEL: "ingest-model-v1",
};

function writeExternalManifest(dir: string, manifest: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function externalManifest(overrides: {
  fixture?: boolean;
  datasetOrigin?: "external" | "cortex_authored";
  suiteOrigin?: "external" | "cortex_authored";
  suiteStatus?: "complete" | "partial" | "degraded" | "failed" | "skipped";
  status?: "complete" | "partial" | "degraded" | "failed";
} = {}) {
  const fixture = overrides.fixture === true;
  const datasetOrigin = overrides.datasetOrigin ?? (fixture ? "cortex_authored" : "external");
  const suiteOrigin = overrides.suiteOrigin ?? (fixture ? "cortex_authored" : "external");
  return buildBenchmarkManifest({
    gitCommit: CLEAN_GIT.commit,
    gitDirty: false,
    cortexVersion: "2.2.0",
    executedAt: "2026-12-23T12:00:00.000Z",
    profile: "external",
    status: overrides.status ?? (fixture ? "degraded" : "complete"),
    datasets: [
      {
        id: fixture ? "fixture.beir_scifact_full" : "beir_scifact_full",
        origin: datasetOrigin,
        upstreamRef: fixture
          ? "cortex://evals/external-bench/src/runner.ts#fixture-beir_scifact_full"
          : "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
        license: fixture ? "Apache-2.0 (Cortex repository)" : "CC BY-SA 4.0 (BEIR scifact distribution)",
        accessStatus: fixture ? "fixture" : "planned",
        contentSha256: "a".repeat(64),
        splitHash: "b".repeat(64),
        splitRule: fixture ? "fixture" : "official BEIR SciFact test split",
        nDocuments: fixture ? 3 : 5183,
        nQueries: fixture ? 3 : 300,
      },
    ],
    models: {
      embedder: "embed-model-v1",
      embedderDim: 256,
      reranker: "rerank-model-v1",
      ingestModel: "ingest-model-v1",
      decomposerModel: "none",
      readerModel: "fixture-fixed-reader-v1",
      judgeModel: "fixture-pinned-judge-v1",
    },
    flags: { fixture, suites: "beir_scifact_full" },
    environment: {
      runtime: "bun 1.4.4",
      os: "linux",
      arch: "x64",
      cpuCount: 4,
      totalMemoryMb: 8192,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 10,
      ingestMs: 2,
      enrichMs: 0,
      queryMs: 3,
      embedTexts: 4,
      rerankCalls: 1,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: [
      {
        id: fixture ? "fixture.beir_scifact_full" : "beir_scifact_full",
        origin: suiteOrigin,
        n: 30,
        primaryMetric: "ndcg_cut_10",
        score: 0.5,
        status: overrides.suiteStatus ?? "complete",
      },
    ],
  });
}

/* ---------------------------------------------------------------- planning */

describe("external profile forwarding contract", () => {
  test("zero exit without current receipts for every selected suite fails closed", async () => {
    for (const fixture of [false, true]) {
      for (const failure of ["missing", "stale", "incomplete"]) {
        const outDir = tempDir("external-absent-");
        const child = join(outDir, "steps", "external-bench");
        const suites = ["beir_scifact_full"];
        if (failure === "stale") writeExternalManifest(child, externalManifest({ fixture }));
        if (failure === "incomplete") suites.push("longmemeval_s_full");
        const plan = planProfileSteps("external", { suites, fixture });
        const run = await executeReproPlan(plan, {
          profile: "external", fixture, outDir, cacheDir: outDir, env: GOOD_ENV,
          gitInfo: CLEAN_GIT, now: FIXED_NOW,
          exec: () => {
            if (failure === "incomplete") writeExternalManifest(child, externalManifest({ fixture }));
            return { exitCode: 0 };
          },
        });
        expect(run.exitCode).not.toBe(0);
        expect(run.canonicalEligible).toBe(false);
        expect(run.manifest.suites.some((s) => s.primaryMetric === "step_pass_rate")).toBe(false);
      }
    }
  });
  test("STEP_IDS_WITH_OUT_FLAG forwards the run-specific output path to external-bench", () => {
    expect(STEP_IDS_WITH_OUT_FLAG.has("external-bench")).toBe(true);
    expect(STEP_IDS_WITH_OUT_FLAG.has("tier-ladder")).toBe(true);
    expect(STEP_IDS_WITH_OUT_FLAG.has("ops-scale-bench")).toBe(true);
  });

  test("fixture plan carries --fixture and cortex_authored origin; default plan stays live/external", () => {
    const live = planProfileSteps("external", { suites: ["beir_scifact_full"] });
    expect(live[0]?.argv).toEqual([
      "bun",
      "run",
      "evals/external-bench/src/runner.ts",
      "--suites",
      "beir_scifact_full",
    ]);
    expect(live[0]?.origin).toBe("external");
    expect(live[0]?.requiresLiveModels).toBe(true);

    const fixture = planProfileSteps("external", {
      suites: ["beir_scifact_full"],
      fixture: true,
      cacheDir: "/var/cache/bench",
    });
    expect(fixture[0]?.argv).toEqual([
      "bun",
      "run",
      "evals/external-bench/src/runner.ts",
      "--suites",
      "beir_scifact_full",
      "--fixture",
      "--cache-dir",
      "/var/cache/bench",
    ]);
    expect(fixture[0]?.origin).toBe("cortex_authored");
    expect(fixture[0]?.requiresLiveModels).toBe(false);
  });

  test("parser rejects trailing commas and non-external fixture usage", () => {
    expect(() =>
      parseReproCliArgs(["run", "--profile", "smoke", "--fixture"]),
    ).toThrow(/only supported with --profile external/u);
    expect(() =>
      parseReproCliArgs([
        "run",
        "--profile",
        "external",
        "--suites",
        "beir_scifact_full,",
      ]),
    ).toThrow(/non-empty/u);
    expect(
      parseReproCliArgs([
        "run",
        "--profile",
        "external",
        "--suites",
        "beir_scifact_full",
        "--fixture",
      ]),
    ).toMatchObject({ profile: "external", fixture: true });
  });

  test("external profile prerequisites name existing env vars without leaking values", () => {
    const cacheDir = tempDir("cortex-fwd-cache-");
    const missing = evaluateProfileRequirements("external", { env: {}, cacheDir });
    expect(missing.missingEnvVars).toEqual(
      expect.arrayContaining([
        "CORTEX_EMBEDDING_BASE_URL",
        "CORTEX_EMBEDDING_MODEL",
        "CORTEX_RERANK_MODEL",
        "CORTEX_INGEST_MODEL",
      ]),
    );
    expect(missing.cacheReady).toBe(true);
    const ready = evaluateProfileRequirements("external", { env: GOOD_ENV, cacheDir });
    expect(ready.warnings).toEqual([]);
    expect(ready.liveModelsReady).toBe(true);
  });

  test("outer CLI rejects unknown external selectors and malformed suites", async () => {
    const err: string[] = [];
    const code = await runReproCli(
      ["run", "--profile", "external", "--suites", "unknown_suite", "--dry-run"],
      { stdout: () => {}, stderr: (line) => err.push(line), env: GOOD_ENV, cwd: tempDir("cortex-fwd-cli-") },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("unknown external suite selector");
  });
});

/* --------------------------------------------------------------- forwarding */

describe("outer external forwarding with real fixture runner", () => {
  test("forwards isolated fixture outputs, preserves outer manifest and keeps both noncanonical", async () => {
    const root = tempDir("cortex-fwd-fixture-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "sentinel.txt"), "x\n", "utf8");
    const outDir = join(root, "outer");
    const plan = planProfileSteps("external", {
      suites: ["longmemeval_s_full", "beir_scifact_full"],
      fixture: true,
      cacheDir: "/home/alice/.local/state/cortex-bench-cache",
    });
    const executed: string[][] = [];
    const exec: ReproExec = async (request) => {
      executed.push([...request.argv]);
      const outIndex = request.argv.indexOf("--out");
      const stepOut = request.argv[outIndex + 1];
      const suiteIndex = request.argv.indexOf("--suites");
      const inner = await runExternalBench({
        selector: request.argv[suiteIndex + 1],
        outDir: stepOut,
        fixture: request.argv.includes("--fixture"),
        cacheDir,
        env: {},
        cwd: request.cwd,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
      return { exitCode: inner.exitCode };
    };
    const result = await executeReproPlan(plan, {
      profile: "external",
      outDir,
      cacheDir: join(root, "cache"),
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec,
      now: FIXED_NOW,
      fixture: true,
    });
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain("--fixture");
    expect(executed[0]).toContain("--out");
    expect(executed[0]).toContain("--cache-dir");
    expect(result.status).toBe("degraded");
    expect(result.canonicalEligible).toBe(false);
    expect(result.manifest.flags.fixture).toBe(true);
    expect(result.manifest.datasets.map((entry) => entry.id)).toEqual([
      "fixture.longmemeval_s_full",
      "fixture.beir_scifact_full",
    ]);
    expect(result.manifest.datasets.every((entry) => entry.origin === "cortex_authored")).toBe(true);
    expect(result.manifest.suites.map((entry) => entry.id)).toEqual([
      "fixture.longmemeval_s_full",
      "fixture.beir_scifact_full",
    ]);
    expect(result.manifest.suites.every((entry) => entry.origin === "cortex_authored")).toBe(true);
    expect(result.manifest.steps?.[0]?.argv).toContain("--fixture");
    expect(result.manifest.steps?.[0]?.argv.join(" ")).not.toContain("/home/alice");
    const outerRaw = readFileSync(result.manifestPath ?? "", "utf8");
    expect(outerRaw).not.toContain("/home/alice");
    expect(verifyManifestFile(result.manifestPath ?? "").ok).toBe(true);
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
    expect(existsSync(join(outDir, "steps", "external-bench", "manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "steps", "external-bench", "suites", "fixture.beir_scifact_full.json"))).toBe(true);
    expect(readFileSync(join(cacheDir, "sentinel.txt"), "utf8")).toBe("x\n");
  });

  test("live forwarding preserves external receipt origin and outer canonical status", async () => {
    const root = tempDir("cortex-fwd-live-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const inner = externalManifest();
    const outerPlan = planProfileSteps("external", { suites: ["beir_scifact_full"] });
    const exec: ReproExec = (request) => {
      const outIndex = request.argv.indexOf("--out");
      writeExternalManifest(request.argv[outIndex + 1] ?? "", inner);
      return { exitCode: 0 };
    };
    const result = await executeReproPlan(outerPlan, {
      profile: "external",
      outDir: join(root, "out"),
      cacheDir,
      env: GOOD_ENV,
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec,
      now: FIXED_NOW,
    });
    expect(result.status).toBe("complete");
    expect(result.canonicalEligible).toBe(true);
    expect(result.manifest.flags.fixture).toBe(false);
    expect(result.manifest.datasets).toEqual(inner.datasets);
    expect(result.manifest.suites).toEqual(inner.suites);
    expect(result.manifest.datasets[0]?.origin).toBe("external");
    expect(result.manifest.suites[0]?.origin).toBe("external");
    expect(verifyManifestFile(result.manifestPath ?? "").ok).toBe(true);
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
  });

  test("rejects fixture/external origin mismatches and invalid forwarded manifests with explicit warnings", async () => {
    const root = tempDir("cortex-fwd-mismatch-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });

    const fixturePlan = planProfileSteps("external", { suites: ["beir_scifact_full"], fixture: true });
    const realInner = externalManifest();
    const fixtureOut = join(root, "fixture-out");
    const fixtureResult = await executeReproPlan(fixturePlan, {
      profile: "external",
      outDir: fixtureOut,
      cacheDir,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec: (request) => {
        const outIndex = request.argv.indexOf("--out");
        writeExternalManifest(request.argv[outIndex + 1] ?? "", realInner);
        return { exitCode: 0 };
      },
      now: FIXED_NOW,
      fixture: true,
    });
    expect(fixtureResult.status).toBe("failed");
    expect(fixtureResult.canonicalEligible).toBe(false);
    expect(fixtureResult.warnings.join("\n")).toContain("without flags.fixture=true");
    expect(verifyManifestFile(fixtureResult.manifestPath ?? "").ok).toBe(true);

    const livePlan = planProfileSteps("external", { suites: ["beir_scifact_full"] });
    const fixtureInner = externalManifest({ fixture: true });
    const liveResult = await executeReproPlan(livePlan, {
      profile: "external",
      outDir: join(root, "live-out"),
      cacheDir,
      env: GOOD_ENV,
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec: (request) => {
        const outIndex = request.argv.indexOf("--out");
        writeExternalManifest(request.argv[outIndex + 1] ?? "", fixtureInner);
        return { exitCode: 0 };
      },
      now: FIXED_NOW,
    });
    expect(liveResult.status).toBe("failed");
    expect(liveResult.canonicalEligible).toBe(false);
    expect(liveResult.warnings.join("\n")).toContain("forwarded fixture manifest");
    expect(verifyManifestFile(liveResult.manifestPath ?? "").ok).toBe(true);

    const invalidPlan = planProfileSteps("external", { suites: ["beir_scifact_full"] });
    const invalidResult = await executeReproPlan(invalidPlan, {
      profile: "external",
      outDir: join(root, "invalid-out"),
      cacheDir,
      env: GOOD_ENV,
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec: (request) => {
        const outIndex = request.argv.indexOf("--out");
        const stepOut = request.argv[outIndex + 1] ?? "";
        mkdirSync(stepOut, { recursive: true });
        writeFileSync(join(stepOut, "manifest.json"), "{ not json", "utf8");
        return { exitCode: 0 };
      },
      now: FIXED_NOW,
    });
    expect(invalidResult.status).toBe("failed");
    expect(invalidResult.canonicalEligible).toBe(false);
    expect(invalidResult.warnings.join("\n")).toContain("forwarded manifest invalid");
    expect(verifyManifestFile(invalidResult.manifestPath ?? "").ok).toBe(true);
  });

  test("fixture manifest with canonicalEligible=true is rejected by offline verifiers", () => {
    const root = tempDir("cortex-fwd-fixture-canonical-");
    const base = externalManifest({
      fixture: true,
      datasetOrigin: "cortex_authored",
      suiteOrigin: "cortex_authored",
      status: "complete",
    });
    const tampered: Record<string, unknown> = {
      ...base,
      canonicalEligible: true,
    };
    delete tampered.manifestSha256;
    tampered.manifestSha256 = computeManifestSha256(tampered);
    const path = join(root, "manifest.json");
    writeFileSync(path, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
    const fileResult = verifyManifestFile(path);
    expect(fileResult.ok).toBe(false);
    expect(fileResult.errors).toContain("canonical_eligible_true_for_fixture");
    const canonical = verifyBenchmarkManifest(tampered);
    expect(canonical.ok).toBe(false);
    expect(canonical.errors.join("\n")).toContain("canonicalEligible");
  });
});
