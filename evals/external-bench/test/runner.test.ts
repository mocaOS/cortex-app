import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifyBenchmarkManifest } from "../../credibility/src/manifest.ts";
import { prepareLongMemEvalDataset } from "../src/longmemeval.ts";
import {
  EXTERNAL_SUPPORTED_SUITE_IDS,
  ExternalBenchDataError,
  ExternalBenchUsageError,
  createDefaultFixtureReader,
  defaultBeirFixtureUnit,
  defaultLongMemEvalFixture,
  listExternalRegistryEntries,
  parseExternalBenchCliArgs,
  resolveExternalSelector,
  runExternalBench,
  runExternalBenchCli,
  writeJsonAtomic,
  type BeirFixtureUnitInput,
} from "../src/runner.ts";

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

const MODELS_ENV: Record<string, string | undefined> = {
  CORTEX_LLM_BASE_URL: "http://10.20.30.40:4000/v1",
  CORTEX_EMBEDDING_MODEL: "embed-model-v1",
  CORTEX_RERANK_MODEL: "rerank-model-v1",
  CORTEX_INGEST_MODEL: "ingest-model-v1",
};

function writeJsonl(path: string, rows: readonly unknown[]): void {
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
}

function writeBeirUnit(dir: string, unit: BeirFixtureUnitInput = defaultBeirFixtureUnit()): void {
  mkdirSync(join(dir, "qrels"), { recursive: true });
  writeJsonl(join(dir, "corpus.jsonl"), unit.corpus);
  writeJsonl(join(dir, "queries.jsonl"), unit.queries);
  writeFileSync(
    join(dir, "qrels", "test.tsv"),
    `query-id\tcorpus-id\tscore\n${unit.qrels
      .map((row) => `${row.queryId}\t${row.docId}\t${row.relevance}`)
      .join("\n")}\n`,
    "utf8",
  );
}

/* --------------------------------------------------------------- selectors */

describe("external selector contract", () => {
  test("supported ids are the two real full adapters; all enumerates external registry", () => {
    expect([...EXTERNAL_SUPPORTED_SUITE_IDS]).toEqual([
      "longmemeval_s_full",
      "beir_scifact_full",
      "beir_nfcorpus_full",
    ]);
    const all = resolveExternalSelector("all");
    expect(all.expandedAll).toBe(true);
    expect(all.requestedSuites).toEqual(
      listExternalRegistryEntries().map((entry) => entry.id),
    );
    expect([...all.supportedSuites].sort()).toEqual([
      "beir_scifact_full",
      "longmemeval_s_full",
    ]);
    expect(all.unsupportedSuites.length).toBeGreaterThan(0);
    expect(all.unsupportedSuites.map((entry) => entry.id)).toContain("multihop_rag_full");
    expect(all.unsupportedSuites.every((entry) => entry.reason === "adapter_not_implemented")).toBe(true);
  });

  test("rejects unknown, duplicate, empty, malformed, authored and mixed-all selectors", () => {
    expect(() => resolveExternalSelector("")).toThrow(ExternalBenchUsageError);
    expect(() => resolveExternalSelector("longmemeval_s_full,")).toThrow(/empty entry|malformed/u);
    expect(() => resolveExternalSelector("longmemeval_s_full,,beir_scifact_full")).toThrow(/empty entry|malformed/u);
    expect(() => resolveExternalSelector("longmemeval_s_full,longmemeval_s_full")).toThrow(/duplicate/u);
    expect(() => resolveExternalSelector("not_a_suite")).toThrow(/unknown external suite/u);
    expect(() => resolveExternalSelector("crosslingual_semantic")).toThrow(/not an external benchmark/u);
    expect(() => resolveExternalSelector("all,beir_scifact_full")).toThrow(/only value/u);
    expect(parseExternalBenchCliArgs(["--suites", "longmemeval_s_full,beir_scifact_full"]).suites).toBe(
      "longmemeval_s_full,beir_scifact_full",
    );
    expect(() => parseExternalBenchCliArgs(["--suites", "a,"])).toThrow(ExternalBenchUsageError);
    expect(() => parseExternalBenchCliArgs(["--expect-digest", "beir_scifact_full=abc"])).toThrow(/64-char/u);
    expect(() => parseExternalBenchCliArgs(["--bogus"])).toThrow(/unknown flag/u);
  });
});

/* ------------------------------------------------------------------ dry run */

describe("external dry run", () => {
  test("validates selectors and paths without writing files or fetching data", async () => {
    const cwd = tempDir("cortex-ext-dry-cwd-");
    const outDir = join(cwd, "out");
    const cacheDir = join(cwd, "missing-cache");
    const lines: string[] = [];
    const code = await runExternalBenchCli(
      [
        "--suites",
        "longmemeval_s_full,beir_scifact_full,multihop_rag_full",
        "--cache-dir",
        cacheDir,
        "--out",
        outDir,
        "--dry-run",
      ],
      { stdout: (line) => lines.push(line), stderr: () => {}, cwd },
    );
    expect(code).toBe(0);
    expect(existsSync(outDir)).toBe(false);
    const report = JSON.parse(lines.join("\n")) as {
      dryRun: boolean;
      status: string;
      canonicalEligible: boolean;
      requestedSuites: string[];
      unsupportedSuites: Array<{ id: string }>;
      suites: Array<{ suiteId: string; cacheEntry?: string; cachePresent?: boolean }>;
    };
    expect(report.dryRun).toBe(true);
    expect(report.status).toBe("planned");
    expect(report.canonicalEligible).toBe(false);
    expect(report.requestedSuites).toEqual([
      "longmemeval_s_full",
      "beir_scifact_full",
      "multihop_rag_full",
    ]);
    expect(report.unsupportedSuites.map((entry) => entry.id)).toEqual(["multihop_rag_full"]);
    expect(report.suites.find((entry) => entry.suiteId === "beir_scifact_full")?.cacheEntry).toBe("scifact");
    expect(report.suites.find((entry) => entry.suiteId === "beir_scifact_full")?.cachePresent).toBe(false);
  });

  test("malformed CLI selectors fail with exit code 2 before execution", async () => {
    for (const argv of [
      ["--suites", ""],
      ["--suites", "longmemeval_s_full,"],
      ["--suites", "longmemeval_s_full,longmemeval_s_full"],
      ["--suites", "unknown_suite"],
    ]) {
      const err: string[] = [];
      const code = await runExternalBenchCli(argv, {
        stdout: () => {},
        stderr: (line) => err.push(line),
        cwd: tempDir("cortex-ext-bad-cli-"),
      });
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("external-bench:");
    }
  });
});

/* ------------------------------------------------------------------ fixture */

describe("external fixture mode", () => {
  test("direct invocation without --out uses disposable storage, prints JSON and never claims canonical", async () => {
    const cwd = tempDir("cortex-ext-fixture-cwd-");
    writeFileSync(join(cwd, "tracked.txt"), "keep\n", "utf8");
    const lines: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("fixture mode must not call fetch");
    }) as unknown as typeof fetch;
    try {
      const code = await runExternalBenchCli(
        ["--suites", "longmemeval_s_full,beir_scifact_full", "--fixture"],
        { stdout: (line) => lines.push(line), stderr: () => {}, cwd, env: {} },
      );
      expect(code).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(readdirSync(cwd).sort()).toEqual(["tracked.txt"]);
    expect(readFileSync(join(cwd, "tracked.txt"), "utf8")).toBe("keep\n");
    const report = JSON.parse(lines.join("\n")) as {
      schema: string;
      fixture: boolean;
      dryRun: boolean;
      status: string;
      canonicalEligible: boolean;
      ephemeralStorage?: boolean;
      requestedSuites: string[];
      suiteReceipts: Array<{ id: string; origin: string; status: string }>;
      datasets: Array<{ id: string; origin: string }>;
      manifest: {
        canonicalEligible: boolean;
        flags: Record<string, unknown>;
        datasets: Array<{ id: string; origin: string }>;
        suites: Array<{ id: string; origin: string }>;
      };
    };
    expect(report.schema).toBe("cortex/external-bench-report@1");
    expect(report.fixture).toBe(true);
    expect(report.dryRun).toBe(false);
    expect(report.status).toBe("degraded");
    expect(report.canonicalEligible).toBe(false);
    expect(report.ephemeralStorage).toBe(true);
    expect(report.requestedSuites).toEqual(["longmemeval_s_full", "beir_scifact_full"]);
    expect(report.suiteReceipts).toHaveLength(2);
    expect(report.datasets.map((entry) => entry.id)).toEqual([
      "fixture.longmemeval_s_full",
      "fixture.beir_scifact_full",
    ]);
    for (const entry of [...report.datasets, ...report.suiteReceipts]) {
      expect(entry.origin).toBe("cortex_authored");
    }
    expect(report.datasets.some((entry) => entry.id === "beir_scifact_full")).toBe(false);
    expect(report.manifest.canonicalEligible).toBe(false);
    expect(report.manifest.flags.fixture).toBe(true);
    expect(report.manifest.flags.selectedSuites).toBeUndefined();
    expect(verifyBenchmarkManifest(report.manifest).ok).toBe(true);
    expect(verifyBenchmarkManifest(report.manifest).canonicalEligible).toBe(false);
  });

  test("with --out isolates per-suite files, leaves cache and tracked files untouched, and reruns safely", async () => {
    const root = tempDir("cortex-ext-fixture-out-");
    const outDir = join(root, "run-1");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const sentinelPath = join(cacheDir, "sentinel.txt");
    writeFileSync(sentinelPath, "untouched\n", "utf8");
    const trackedPath = join(root, "tracked.json");
    writeFileSync(trackedPath, "{\"keep\":true}\n", "utf8");
    mkdirSync(outDir, { recursive: true });
    const trackedResultPath = join(outDir, "tracked-result.json");
    writeFileSync(trackedResultPath, "{\"tracked\":true}\n", "utf8");

    const first = await runExternalBench({
      suites: ["longmemeval_s_full", "beir_scifact_full"],
      cacheDir,
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    expect(first.exitCode).toBe(0);
    expect(first.report.canonicalEligible).toBe(false);
    expect(first.manifest?.canonicalEligible).toBe(false);
    expect(existsSync(join(outDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "report.json"))).toBe(true);
    expect(existsSync(join(outDir, "suites", "fixture.longmemeval_s_full.json"))).toBe(true);
    expect(existsSync(join(outDir, "suites", "fixture.beir_scifact_full.json"))).toBe(true);
    const nested = JSON.parse(readFileSync(join(outDir, "suites", "fixture.beir_scifact_full.json"), "utf8")).result.manifest;
    expect(verifyBenchmarkManifest(nested).ok).toBe(true);
    expect(nested.flags.fixture).toBe(true);
    expect(nested.canonicalEligible).toBe(false);
    for (const row of [...nested.datasets, ...nested.suites]) {
      expect(row.origin).toBe("cortex_authored");
    }
    const firstManifestRaw = readFileSync(join(outDir, "manifest.json"), "utf8");
    expect(firstManifestRaw).not.toContain(cacheDir);
    expect(firstManifestRaw).not.toContain(root);
    expect(verifyBenchmarkManifest(JSON.parse(firstManifestRaw)).ok).toBe(true);
    expect(readFileSync(sentinelPath, "utf8")).toBe("untouched\n");
    expect(readFileSync(trackedPath, "utf8")).toBe("{\"keep\":true}\n");
    expect(readFileSync(trackedResultPath, "utf8")).toBe("{\"tracked\":true}\n");
    expect(readdirSync(cacheDir)).toEqual(["sentinel.txt"]);

    const second = await runExternalBench({
      suites: ["beir_scifact_full"],
      cacheDir: join(root, "missing-cache"),
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: () => new Date("2026-12-23T12:30:00.000Z"),
    });
    expect(second.exitCode).toBe(0);
    expect(second.report.requestedSuites).toEqual(["beir_scifact_full"]);
    const secondManifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
      suites: Array<{ id: string }>;
      manifestSha256: string;
    };
    expect(secondManifest.suites.map((suite) => suite.id)).toEqual(["fixture.beir_scifact_full"]);
    expect(secondManifest.manifestSha256).not.toBe(JSON.parse(firstManifestRaw).manifestSha256);
    expect(readdirSync(outDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readFileSync(trackedPath, "utf8")).toBe("{\"keep\":true}\n");
    expect(readFileSync(trackedResultPath, "utf8")).toBe("{\"tracked\":true}\n");
  });

  test("fixture input injection seam drives the real adapters with supplied ids and inputs", async () => {
    const root = tempDir("cortex-ext-seam-");
    const outDir = join(root, "out");
    const beirUnit: BeirFixtureUnitInput = {
      corpus: [{ _id: "injected-d1", title: "Injected", text: "Zephyr quartz calibration." }],
      queries: [{ _id: "injected-q1", text: "zephyr quartz" }],
      qrels: [{ queryId: "injected-q1", docId: "injected-d1", relevance: 1 }],
    };
    const lme = [
      {
        question_id: "injected-lme-1",
        question_type: "single-session-user",
        question: "What colour is the shed?",
        answer: "blue",
        question_date: "2024/04/02 (Tue) 10:00",
        haystack_dates: ["2024/04/01 (Mon) 08:00"],
        haystack_session_ids: ["injected-s1"],
        haystack_sessions: [[{ role: "user", content: "The shed is painted blue.", has_answer: true }]],
        answer_session_ids: ["injected-s1"],
      },
    ];
    const result = await runExternalBench({
      suites: ["longmemeval_s_full", "beir_scifact_full"],
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: { longmemeval_s_full: lme, beir_scifact_full: beirUnit },
    });
    expect(result.exitCode).toBe(0);
    const lmeDetail = result.report.suites.find((suite) => suite.requestedSuite === "longmemeval_s_full");
    const beirDetail = result.report.suites.find((suite) => suite.requestedSuite === "beir_scifact_full");
    expect(lmeDetail?.receipt?.n).toBe(1);
    expect(beirDetail?.receipt?.n).toBe(1);
    expect(result.manifest?.datasets.map((dataset) => dataset.nQueries)).toEqual([1, 1]);
    const manifestIds = result.manifest?.datasets.map((dataset) => dataset.id);
    expect(manifestIds).toEqual(["fixture.longmemeval_s_full", "fixture.beir_scifact_full"]);
    const lmeFile = JSON.parse(readFileSync(join(outDir, "suites", "fixture.longmemeval_s_full.json"), "utf8")) as {
      result: { dataset: { variantId: string } };
    };
    expect(lmeFile.result.dataset.variantId).toBe("fixture.longmemeval_s_full");
    const beirFile = JSON.parse(readFileSync(join(outDir, "suites", "fixture.beir_scifact_full.json"), "utf8")) as {
      result: { datasetId: string };
    };
    expect(beirFile.result.datasetId).toBe("fixture.beir_scifact_full");
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
    expect(defaultBeirFixtureUnit().queries).toHaveLength(3);
    expect(defaultLongMemEvalFixture()).toHaveLength(2);
  });

  test("all fixture execution reports every unsupported registry entry explicitly and is incomplete", async () => {
    const root = tempDir("cortex-ext-all-");
    const result = await runExternalBench({
      suites: "all",
      outDir: join(root, "out"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("partial");
    expect(result.canonicalEligible).toBe(false);
    expect(result.report.unsupportedSuites.length).toBeGreaterThan(0);
    expect(result.manifest?.suites).toHaveLength(listExternalRegistryEntries().length);
    expect(result.manifest?.suites.some((suite) => suite.status === "skipped")).toBe(true);
    expect(result.manifest?.suites.filter((suite) => suite.status === "complete")).toHaveLength(2);
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
  });
});

/* ------------------------------------------------------- failure/controls */

describe("external failure paths", () => {
  test("missing live data fails without falling back to fixture mode and preserves existing output", async () => {
    const root = tempDir("cortex-ext-missing-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const outDir = join(root, "out");
    await runExternalBench({
      suites: ["beir_scifact_full"],
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    const priorManifest = readFileSync(join(outDir, "manifest.json"), "utf8");

    let message = "";
    try {
      await runExternalBench({
        suites: ["longmemeval_s_full"],
        cacheDir,
        outDir,
        env: MODELS_ENV,
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalBenchDataError);
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("missing live dataset");
    expect(message).toContain("no fixture fallback");
    expect(readFileSync(join(outDir, "manifest.json"), "utf8")).toBe(priorManifest);

    const err: string[] = [];
    const code = await runExternalBenchCli(
      [
        "--suites",
        "beir_scifact_full",
        "--cache-dir",
        cacheDir,
        "--out",
        join(root, "cli-out"),
        "--json",
      ],
      {
        stdout: () => {},
        stderr: (line) => err.push(line),
        env: MODELS_ENV,
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      },
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("missing live dataset");
    expect(existsSync(join(root, "cli-out", "manifest.json"))).toBe(false);
  });

  test("missing live model configuration marks a live run partial and non-canonical", async () => {
    const root = tempDir("cortex-ext-nomodel-");
    const cacheDir = join(root, "cache");
    writeBeirUnit(join(cacheDir, "scifact"));
    const result = await runExternalBench({
      suites: ["beir_scifact_full"],
      cacheDir,
      outDir: join(root, "out"),
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("partial");
    expect(result.canonicalEligible).toBe(false);
    const detail = result.report.suites[0];
    expect(detail?.incompleteReasons.join("\n")).toContain("missing_model_configuration");
    expect(detail?.incompleteReasons.join("\n")).toContain("CORTEX_EMBEDDING_MODEL");
  });

  test("wrong expected input digest cannot yield a successful canonical run", async () => {
    const root = tempDir("cortex-ext-digest-");
    const result = await runExternalBench({
      suites: ["beir_scifact_full"],
      outDir: join(root, "out"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      expectedDigests: { beir_scifact_full: "0".repeat(64) },
    });
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("partial");
    expect(result.canonicalEligible).toBe(false);
    expect(result.report.suites[0]?.incompleteReasons.join("\n")).toContain("input_digest_mismatch");
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
  });

  test("a pinned full-size input cannot qualify without an actual QA reader endpoint", async () => {
    const root = tempDir("cortex-ext-no-reader-");
    const examples = defaultLongMemEvalFixture();
    const raw = Array.from({ length: 500 }, (_, i) => ({
      ...examples[i < 470 ? 0 : 1], question_id: `local-${i}${i < 470 ? "" : "_abs"}`,
    }));
    writeFileSync(join(root, "longmemeval_s_cleaned.json"), JSON.stringify(raw));
    const pinned = prepareLongMemEvalDataset(raw, { variant: "S" });
    const result = await runExternalBench({
      suites: ["longmemeval_s_full"], cacheDir: root, outDir: join(root, "run"),
      expectedDigests: { longmemeval_s_full: pinned.contentSha256 },
      gitInfo: CLEAN_GIT, now: FIXED_NOW,
      env: {
        ...MODELS_ENV, CORTEX_LLM_BASE_URL: undefined, CORTEX_LLM_MODEL: "reader-model",
        CORTEX_EMBEDDING_BASE_URL: "https://example.invalid", CORTEX_RERANK_BASE_URL: "https://example.invalid",
        CORTEX_INGEST_BASE_URL: "https://example.invalid",
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.manifest?.canonicalEligible).toBe(false);
    expect(result.report.suites[0]?.incompleteReasons.join(" ")).toContain("CORTEX_LLM_BASE_URL");
    expect(result.manifest?.models.readerModel.model).toBe("retrieval-only");
  }, 30000);

  test("live input digest sidecar mismatch and required query count mismatch are explicit", async () => {
    const root = tempDir("cortex-ext-sidecar-");
    const cacheDir = join(root, "cache");
    const unit = defaultBeirFixtureUnit();
    writeBeirUnit(join(cacheDir, "scifact"), unit);
    writeFileSync(join(cacheDir, "scifact.sha256"), `${"f".repeat(64)}  scifact\n`, "utf8");
    const result = await runExternalBench({
      suites: ["beir_scifact_full"],
      cacheDir,
      outDir: join(root, "out"),
      env: MODELS_ENV,
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("partial");
    expect(result.canonicalEligible).toBe(false);
    const reasons = result.report.suites[0]?.incompleteReasons.join("\n") ?? "";
    expect(reasons).toContain("input_digest_mismatch");
    expect(reasons).toContain("required_query_count_mismatch");
    expect(result.manifest?.datasets[0]?.id).toBe("beir_scifact_full");
    expect(result.manifest?.datasets[0]?.origin).toBe("external");
  });

  test("mixed and wrong item-level variants, wrappers and sources are rejected for both protocols", async () => {
    const root = tempDir("cortex-ext-mixed-");
    const baseOptions = {
      suites: ["longmemeval_s_full"] as const,
      outDir: join(root, "out"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    };
    const coordinatorProbe = defaultLongMemEvalFixture().map((row, index) => ({
      ...row,
      variant: index === 1 ? "M" : "S",
    }));
    await expect(
      runExternalBench({
        ...baseOptions,
        suites: ["longmemeval_s_full"],
        fixtureInputs: { longmemeval_s_full: coordinatorProbe },
      }),
    ).rejects.toThrow(/mixed LongMemEval variants/u);

    const wrongItemVariant = defaultLongMemEvalFixture().map((row) => ({
      ...row,
      variant: "M",
    }));
    await expect(
      runExternalBench({
        ...baseOptions,
        fixtureInputs: { longmemeval_s_full: wrongItemVariant },
      }),
    ).rejects.toThrow(/mixed LongMemEval variants/u);

    const wrongItemSource = defaultLongMemEvalFixture().map((row) => ({
      ...row,
      sourceFile: "longmemeval_m_cleaned.json",
    }));
    await expect(
      runExternalBench({
        ...baseOptions,
        fixtureInputs: { longmemeval_s_full: wrongItemSource },
      }),
    ).rejects.toThrow(/mixed LongMemEval variants/u);

    const wrapperSources: unknown[] = [
      { variant: "M", items: defaultLongMemEvalFixture() },
      { dataset: "longmemeval_original", items: defaultLongMemEvalFixture() },
      { source: "longmemeval_m_cleaned.json", items: defaultLongMemEvalFixture() },
      { sourceFile: "longmemeval_s.json", items: defaultLongMemEvalFixture() },
      { items: defaultLongMemEvalFixture().map((row) => ({ ...row, dataset: "oracle" })) },
    ];
    for (const wrapper of wrapperSources) {
      await expect(
        runExternalBench({
          ...baseOptions,
          fixtureInputs: { longmemeval_s_full: wrapper },
        }),
      ).rejects.toThrow(/mixed LongMemEval variants/u);
    }

    const validItemVariants = defaultLongMemEvalFixture().map((row) => ({
      ...row,
      variant: "S",
      source: "longmemeval_s_cleaned.json",
    }));
    const valid = await runExternalBench({
      ...baseOptions,
      outDir: join(root, "valid-out"),
      fixtureInputs: { longmemeval_s_full: validItemVariants },
    });
    expect(valid.exitCode).toBe(0);

    // BEIR fixture wrapper/item variants and sources are checked too.
    const badBeirInputs: unknown[] = [
      { ...defaultBeirFixtureUnit(), split: "dev" },
      { ...defaultBeirFixtureUnit(), dataset: "beir_scifact" },
      { ...defaultBeirFixtureUnit(), variant: "M" },
      {
        ...defaultBeirFixtureUnit(),
        queries: defaultBeirFixtureUnit().queries.map((row) => ({ ...row, split: "train" })),
      },
      {
        ...defaultBeirFixtureUnit(),
        corpus: defaultBeirFixtureUnit().corpus.map((row) => ({ ...row, source: "longmemeval_m_cleaned.json" })),
      },
    ];
    for (const [index, input] of badBeirInputs.entries()) {
      await expect(
        runExternalBench({
          ...baseOptions,
          suites: ["beir_scifact_full"],
          outDir: join(root, `bad-beir-${index}`),
          fixtureInputs: { beir_scifact_full: input as BeirFixtureUnitInput },
        }),
      ).rejects.toThrow(/mixed BEIR variants/u);
    }
  });

  test("live LongMemEval checks pin, counts and prerequisites before any remote reader call", async () => {
    const root = tempDir("cortex-ext-remote-order-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const raw = defaultLongMemEvalFixture();
    writeFileSync(join(cacheDir, "longmemeval_s_cleaned.json"), JSON.stringify(raw), "utf8");
    const actualDigest = prepareLongMemEvalDataset(raw, {
      variant: "S",
      sourceFile: "longmemeval_s_cleaned.json",
    }).contentSha256;
    const fullEnv = {
      ...MODELS_ENV,
      CORTEX_LLM_MODEL: "reader-model-v1",
    };
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("remote fetch should not be called");
    }) as unknown as typeof fetch;
    try {
      // Wrong sidecar: fail before remote reader calls.
      writeFileSync(
        join(cacheDir, "longmemeval_s_full.sha256"),
        `${"0".repeat(64)}  longmemeval_s_cleaned.json\n`,
        "utf8",
      );
      const wrongPin = await runExternalBench({
        suites: ["longmemeval_s_full"],
        cacheDir,
        outDir: join(root, "wrong-pin"),
        env: fullEnv,
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
      expect(wrongPin.exitCode).toBe(1);
      expect(wrongPin.status).toBe("partial");
      expect(wrongPin.canonicalEligible).toBe(false);
      expect(wrongPin.report.suites[0]?.incompleteReasons.join("\n")).toContain("input_digest_mismatch");
      expect(fetchCalls).toBe(0);

      // Matching pin but wrong official counts: still no remote reader call.
      writeFileSync(
        join(cacheDir, "longmemeval_s_full.sha256"),
        `${actualDigest}  longmemeval_s_cleaned.json\n`,
        "utf8",
      );
      const countMismatch = await runExternalBench({
        suites: ["longmemeval_s_full"],
        cacheDir,
        outDir: join(root, "count-mismatch"),
        env: fullEnv,
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
      const countReasons = countMismatch.report.suites[0]?.incompleteReasons.join("\n") ?? "";
      expect(countMismatch.exitCode).toBe(1);
      expect(countReasons).toContain("required_query_count_mismatch");
      expect(countReasons).not.toContain("missing_input_digest_pin");
      expect(fetchCalls).toBe(0);

      // Missing prerequisite model env: still no remote reader call.
      rmSync(join(cacheDir, "longmemeval_s_full.sha256"), { force: true });
      const missingPrereq = await runExternalBench({
        suites: ["longmemeval_s_full"],
        cacheDir,
        outDir: join(root, "missing-prereq"),
        env: { ...fullEnv, CORTEX_INGEST_MODEL: undefined },
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
      expect(missingPrereq.exitCode).toBe(1);
      expect(fetchCalls).toBe(0);
      expect(missingPrereq.report.suites[0]?.incompleteReasons.join("\n")).toContain("missing_model_configuration");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("unpinned live input is incomplete; failed queries and skipped results block canonical success", async () => {
    const root = tempDir("cortex-ext-pin-fail-");
    const cacheDir = join(root, "cache");
    writeBeirUnit(join(cacheDir, "scifact"));
    const unpinned = await runExternalBench({
      suites: ["beir_scifact_full"],
      cacheDir,
      outDir: join(root, "unpinned"),
      env: MODELS_ENV,
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    expect(unpinned.exitCode).toBe(1);
    expect(unpinned.status).toBe("partial");
    expect(unpinned.canonicalEligible).toBe(false);
    expect(unpinned.report.suites[0]?.incompleteReasons.join("\n")).toContain("missing_input_digest_pin");

    const throwingReader = {
      id: "throwing-fixture-reader",
      read() {
        throw new Error("fixture reader failure");
      },
    };
    const failed = await runExternalBench({
      suites: ["longmemeval_s_full"],
      outDir: join(root, "failed-reader"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: {
        longmemeval_s_full: defaultLongMemEvalFixture(),
        longmemevalReader: throwingReader,
      },
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.status).toBe("partial");
    expect(failed.canonicalEligible).toBe(false);
    expect(failed.report.suites[0]?.incompleteReasons.join("\n")).toContain("failed_queries");
    expect(failed.manifest?.accounting.providerErrors).toBeGreaterThan(0);
    expect(verifyBenchmarkManifest(failed.manifest).ok).toBe(true);
  });

  test("fixture reader has no gold access and answers solely from visible sessions", async () => {
    const reader = createDefaultFixtureReader({
      items: [{ question_id: "q", answer: "gold-secret-xyz" }],
    });
    const request = {
      questionId: "q",
      question: "What colour is the shed?",
      questionType: "single-session-user",
      questionDate: "2024/04/02 (Tue) 10:00",
      isAbstention: false,
      retrievedSessions: [
        { sessionId: "s1", content: "Session d (s1):\nuser: The shed is painted blue.", score: 1 },
      ],
    };
    const reply = await reader.read(request);
    expect(reply.answer.toLowerCase()).toContain("blue");
    expect(reply.answer).not.toContain("gold-secret-xyz");

    const second = await reader.read({
      ...request,
      retrievedSessions: [
        { sessionId: "s1", content: "Session d (s1):\nuser: The shed is painted green.", score: 1 },
      ],
    });
    expect(second.answer.toLowerCase()).toContain("green");
    expect(second.answer).not.toBe(reply.answer);

    const root = tempDir("cortex-ext-goldfree-");
    const customRaw = [
      {
        ...defaultLongMemEvalFixture()[0],
        question: "What colour is the shed?",
        answer: "gold-secret-xyz",
        haystack_sessions: [[{ role: "user", content: "The shed is painted blue.", has_answer: true }]],
      },
    ];
    const result = await runExternalBench({
      suites: ["longmemeval_s_full"],
      outDir: join(root, "out"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: { longmemeval_s_full: customRaw },
    });
    const detailFile = JSON.parse(
      readFileSync(join(root, "out", "suites", "fixture.longmemeval_s_full.json"), "utf8"),
    ) as {
      result: { items: Array<{ predictedAnswer?: string }> };
    };
    const predicted = detailFile.result.items[0]?.predictedAnswer ?? "";
    expect(predicted.toLowerCase()).toContain("blue");
    expect(predicted).not.toContain("gold-secret-xyz");
  });

  test("interrupted writes leave the previous manifest intact and clean temp files", async () => {
    const root = tempDir("cortex-ext-interrupt-");
    const outDir = join(root, "out");
    const first = await runExternalBench({
      suites: ["beir_scifact_full"],
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
    });
    const oldManifest = readFileSync(join(outDir, "manifest.json"), "utf8");
    expect(first.exitCode).toBe(0);
    await expect(
      runExternalBench({
        suites: ["beir_scifact_full"],
        outDir,
        fixture: true,
        env: {},
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: () => new Date("2026-12-23T13:00:00.000Z"),
        writeHooks: {
          beforeRename: (targetPath) => {
            if (targetPath.endsWith("manifest.json")) {
              throw new Error("simulated interruption");
            }
          },
        },
      }),
    ).rejects.toThrow(/simulated interruption/u);
    expect(readFileSync(join(outDir, "manifest.json"), "utf8")).toBe(oldManifest);
    expect(readdirSync(outDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(join(outDir, "suites")).filter((name) => name.includes(".tmp-"))).toEqual([]);

    const fresh = join(root, "fresh");
    expect(() =>
      writeJsonAtomic(join(fresh, "manifest.json"), { schema: "x" }, {
        beforeRename: () => {
          throw new Error("interrupted atomic write");
        },
      }),
    ).toThrow(/interrupted atomic write/u);
    expect(existsSync(join(fresh, "manifest.json"))).toBe(false);
    expect(readdirSync(fresh).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  test("live external run requires --out while fixture mode can use disposable storage", async () => {
    const cwd = tempDir("cortex-ext-live-no-out-");
    const err: string[] = [];
    const code = await runExternalBenchCli(
      ["--suites", "beir_scifact_full", "--cache-dir", join(cwd, "cache")],
      { stdout: () => {}, stderr: (line) => err.push(line), env: MODELS_ENV, cwd },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("--out <dir> is required");
  });
});
