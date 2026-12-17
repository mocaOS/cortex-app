/**
 * Wave 47 / Group E-19 — credibility CLI wiring tests.
 *
 * Pins:
 *  - `cortex backup` / `cortex restore` dispatch to the fail-closed handlers;
 *  - `cortex benchmark verify|preflight|run --dry-run` work self-contained
 *    (no evals/ import at bundle time) and emit structured JSON;
 *  - `cortex calibrate` produces a risk-coverage curve, recommended operating
 *    point, per-(scope, embedder) key and the n < 60 warning;
 *  - help lists the four commands and zero new CORTEX_* env vars are required.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildBenchmarkManifest } from "../../../evals/credibility/src/manifest.ts";
import { runCli, type CliRunResult } from "../src/index.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-credibility-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function baseEnv(): Record<string, string | undefined> {
  return { ...process.env, CORTEX_ALLOW_CLI: "0" };
}

function parseJson(result: CliRunResult): Record<string, any> {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Record<string, any>;
}

async function cliJson(argv: string[], env = baseEnv()): Promise<{ result: CliRunResult; data: Record<string, any> }> {
  const result = await runCli([...argv, "--json"], { env });
  return { result, data: parseJson(result) };
}

function validManifest() {
  return buildBenchmarkManifest({
    gitCommit: "0123456789abcdef0123456789abcdef01234567",
    gitDirty: false,
    cortexVersion: "2.0.1",
    executedAt: "2026-12-17T12:00:00.000Z",
    profile: "smoke",
    status: "complete",
    datasets: [
      {
        id: "citation_conformance_v1",
        origin: "cortex_authored",
        upstreamRef: "evals/citation-conformance",
        license: "Apache-2.0 (Cortex repository)",
        accessStatus: "public",
        contentSha256: "a".repeat(64),
        splitHash: "b".repeat(64),
        splitRule: "deterministic-v1",
        nDocuments: 8,
        nQueries: 15,
      },
    ],
    models: {
      embedder: "deterministic-multilingual-256",
      embedderDim: 256,
      reranker: "none",
      ingestModel: "none",
      decomposerModel: "none",
      readerModel: "none",
      judgeModel: "none",
    },
    flags: { citationConformance: true },
    environment: {
      runtime: "bun",
      os: "linux",
      arch: "x64",
      cpuCount: 8,
      totalMemoryMb: 8192,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 100,
      ingestMs: 10,
      enrichMs: 0,
      queryMs: 20,
      embedTexts: 10,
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
        id: "citation_evidence_resolution_rate",
        origin: "cortex_authored",
        n: 40,
        primaryMetric: "evidence_resolution_rate",
        score: 0.9,
        ci95: [0.8, 0.95],
        status: "complete",
      },
    ],
  });
}

describe("cortex CLI help wiring", () => {
  test("lists backup, restore, benchmark and calibrate", async () => {
    const result = await runCli(["--help"], { env: baseEnv() });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("backup --out");
    expect(result.stdout).toContain("restore --from");
    expect(result.stdout).toContain("benchmark [run|verify|preflight]");
    expect(result.stdout).toContain("calibrate [--gold");
  });
});

describe("cortex benchmark wiring", () => {
  test("verify accepts a valid cortex/benchmark-manifest@1 receipt", async () => {
    const dir = tempDir();
    const manifest = validManifest();
    const path = join(dir, "manifest.json");
    writeFileSync(path, JSON.stringify(manifest), "utf8");
    const { result, data } = await cliJson(["benchmark", "verify", path]);
    expect(result.exitCode).toBe(0);
    expect(data.command).toBe("benchmark");
    expect(data.action).toBe("verify");
    expect(data.ok).toBe(true);
    expect(data.errors).toEqual([]);
    expect(data.authoredSuites).toEqual(["citation_evidence_resolution_rate"]);
    expect(data.externalSuites).toEqual([]);
    expect(
      (data.checks as Array<{ id: string; passed: boolean }>).every((check) => check.passed),
    ).toBe(true);
  });

  test("verify rejects a tampered manifestSha256 and a private leak", async () => {
    const dir = tempDir();
    const tampered = { ...validManifest(), manifestSha256: "0".repeat(64) };
    const path = join(dir, "tampered.json");
    writeFileSync(path, JSON.stringify(tampered), "utf8");
    const failed = await cliJson(["benchmark", "verify", path]);
    expect(failed.result.exitCode).toBe(1);
    expect(failed.data.ok).toBe(false);
    expect(failed.data.errors.join("; ")).toContain("manifestSha256 mismatch");

    const leaky = validManifest();
    leaky.flags = { endpoint: "http://10.1.2.3:4000/v1" };
    // Re-sign the tampered flags with a valid digest so the leak check is what fails.
    const body: Record<string, unknown> = { ...leaky } as Record<string, unknown>;
    delete body["manifestSha256"];
    const { canonicalJson, sha256Hex } = await import("../../../evals/credibility/src/manifest.ts");
    const leakPath = join(dir, "leaky.json");
    writeFileSync(
      leakPath,
      JSON.stringify({ ...body, manifestSha256: sha256Hex(canonicalJson(body)) }),
      "utf8",
    );
    const leakResult = await cliJson(["benchmark", "verify", leakPath]);
    expect(leakResult.result.exitCode).toBe(1);
    expect(leakResult.data.errors.join("; ")).toContain("leak detected");
  });

  test("preflight smoke succeeds and reproduce reports missing env/cache names without values", async () => {
    const dir = tempDir();
    const smoke = await cliJson(["benchmark", "preflight", "--profile", "smoke"]);
    expect(smoke.result.exitCode).toBe(0);
    expect(smoke.data.action).toBe("preflight");
    expect(smoke.data.profile).toBe("smoke");
    expect(smoke.data.ok).toBe(true);
    expect(smoke.data.canonicalReady).toBe(true);
    expect(typeof smoke.data.runtime).toBe("object");
    expect(typeof smoke.data.hardware.cpuCount).toBe("number");

    const cleanEnv = {
      PATH: process.env.PATH ?? "",
      CORTEX_LLM_BASE_URL: "http://10.20.30.40:4000/v1",
    };
    const reproduce = await cliJson(
      ["benchmark", "preflight", "--profile", "reproduce", "--cache-dir", join(dir, "cache")],
      cleanEnv,
    );
    expect(reproduce.result.exitCode).toBe(0);
    expect(reproduce.data.canonicalReady).toBe(false);
    const warnings = reproduce.data.warnings as Array<{ code: string; message: string }>;
    expect(warnings.some((warning) => warning.code === "missing_live_env")).toBe(true);
    expect(warnings.some((warning) => warning.code === "missing_cache_datasets")).toBe(true);
    const messages = warnings.map((warning) => warning.message).join("\n");
    expect(messages).toContain("CORTEX_EMBEDDING_MODEL");
    expect(messages).not.toContain("http://");
    expect(messages).not.toContain("10.20.30.40");
  });

  test("run --dry-run returns the deterministic smoke plan", async () => {
    const { result, data } = await cliJson(["benchmark", "run", "--profile", "smoke", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(data.dryRun).toBe(true);
    expect(data.profile).toBe("smoke");
    const steps = data.steps as Array<{ id: string }>;
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(steps.some((step) => step.id === "conformance")).toBe(true);
  });
});

describe("cortex calibrate wiring", () => {
  test("calibrates from a gold JSONL, warns when n < 60 and outputs a risk-coverage curve", async () => {
    const dir = tempDir();
    const goldPath = join(dir, "gold.jsonl");
    const lines = [
      { id: "a1", answerable: true, score: 0.92 },
      { id: "a2", answerable: true, score: 0.88 },
      { id: "a3", answerable: true, score: 0.81 },
      { id: "a4", answerable: true, score: 0.74 },
      { id: "a5", answerable: true, score: 0.68 },
      { id: "u1", answerable: false, score: 0.52 },
      { id: "u2", answerable: false, score: 0.41 },
      { id: "u3", answerable: false, score: 0.3 },
      { id: "u4", answerable: false, score: 0.2 },
      { id: "u5", answerable: false, score: 0.1 },
    ];
    writeFileSync(goldPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
    const { result, data } = await cliJson([
      "calibrate",
      "--gold",
      goldPath,
      "--scope",
      "scope:calibration-test",
    ]);
    expect(result.exitCode).toBe(0);
    expect(data.command).toBe("calibrate");
    expect(data.probeSource).toBe("gold-jsonl");
    expect(data.scopeId).toBe("scope:calibration-test");
    expect(String(data.calibrationKey)).toContain("scope:calibration-test::");
    expect(typeof data.embedderId).toBe("string");
    expect(data.n).toBe(10);
    expect(data.devN + data.testN).toBe(10);
    expect(data.probes).toEqual({ answerableN: 5, unanswerableN: 5 });
    expect(data.lowSampleWarning).toBe(true);
    expect((data.warnings as string[]).join("; ")).toContain("n=10 < 60");
    expect(typeof data.recommendedThreshold).toBe("number");
    expect(data.recommendedThreshold).toBeGreaterThan(0);
    expect(data.recommendedThreshold).toBeLessThanOrEqual(0.92);
    const curve = data.curve as Array<{ threshold: number; coverage: number }>;
    expect(curve.length).toBeGreaterThan(10);
    expect(curve.some((point) => point.threshold === data.recommendedThreshold)).toBe(true);
    expect(data.testMetrics.n).toBeGreaterThan(0);
    const human = await runCli(
      ["calibrate", "--gold", goldPath, "--scope", "scope:calibration-test"],
      { env: baseEnv() },
    );
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Risk-coverage curve");
    expect(human.stdout).toContain("recommended threshold");
    expect(human.stdout).toContain("warn: low calibration sample");
  });

  test("runs built-in diagnostic probes when --gold is omitted", async () => {
    const { result, data } = await cliJson(["calibrate", "--scope", "scope:hardware-diagnostic"]);
    expect(result.exitCode).toBe(0);
    expect(data.probeSource).toBe("built-in-diagnostic");
    expect(data.scopeId).toBe("scope:hardware-diagnostic");
    expect(data.n).toBe(10);
    expect(data.lowSampleWarning).toBe(true);
    expect((data.curve as unknown[]).length).toBeGreaterThan(0);
    expect(typeof data.recommendedThreshold).toBe("number");
  });
});

describe("cortex backup / restore wiring", () => {
  test("backup then restore round-trips through runCli with verified audit chain", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    const backupDir = join(root, "backup");
    const restoreDir = join(root, "restored");

    const init = await cliJson(["init", "--dir", dataDir]);
    expect(init.result.exitCode).toBe(0);
    expect(init.data.success).toBe(true);
    const record = await cliJson(["record", "Deploys happen on Fridays.", "--dir", dataDir]);
    expect(record.result.exitCode).toBe(0);

    const backup = await cliJson([
      "backup",
      "--dir",
      dataDir,
      "--out",
      backupDir,
      "--verify",
    ]);
    expect(backup.result.exitCode).toBe(0);
    expect(backup.data.command).toBe("backup");
    expect(backup.data.success).toBe(true);
    expect(backup.data.checksumsOk).toBe(true);
    expect(backup.data.auditValid).toBe(true);
    expect(backup.data.integrityOk).toBe(true);

    const restore = await cliJson([
      "restore",
      "--from",
      backupDir,
      "--target",
      restoreDir,
      "--verify",
    ]);
    expect(restore.result.exitCode).toBe(0);
    expect(restore.data.command).toBe("restore");
    expect(restore.data.success).toBe(true);
    expect(restore.data.auditValid).toBe(true);
    expect(restore.data.checksumsOk).toBe(true);

    const verify = await cliJson(["verify", "--dir", restoreDir]);
    expect(verify.result.exitCode).toBe(0);
    expect(verify.data.ok).toBe(true);
  });
});
