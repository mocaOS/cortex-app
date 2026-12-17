/**
 * Unified Ops Scale & Resilence Lab runner (`cortex/ops-scale-bench@1`).
 *
 * Runs the deterministic synthetic self-hosting workload generator
 * (`generator.ts`) for one or more frozen presets (`tiny|small|medium|large`)
 * and, with `--include-resilience`, all four production resilience probes
 * from `resilience.ts`:
 *
 *   - multi-scope scaling (wildcard + subset recall p50/p95, zero leaks),
 *   - concurrent multi-writer contention (Promise + multi-process Bun writers),
 *   - crash/restart SIGKILL recovery (real child process, real `kill -9`),
 *   - hot `VACUUM INTO` backup/restore (timing, checksums, audit, recall parity).
 *
 * It emits a verified `cortex/benchmark-manifest@1` (via
 * `evals/credibility/src/manifest.ts`) plus a Markdown operator report when
 * `--out <dir>` is supplied.
 *
 * CLI:
 *   bun run evals/ops-scale-bench/src/runner.ts \
 *     --preset tiny --include-resilience --out <dir> --json
 *   bun run evals/ops-scale-bench/src/runner.ts --scales 10000,60000,250000
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CortexEngine } from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  renderManifestMarkdown,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_SEED,
  OPS_SCALE_PRESETS,
  OPS_SCALE_SCHEMA,
  generateProbeQueries,
  measureRecallScale,
  populateScaleStore,
  type OpsScalePresetName,
  type RecallScaleMetrics,
  type ScaleBuildMetrics,
} from "./generator.ts";
import {
  RESILIENCE_SEED,
  resilienceSeedDigest,
  runBackupRestoreProbe,
  runConcurrentWriterProbe,
  runCrashRestartProbe,
  runMultiScopeScaleProbe,
  type BackupRestoreOptions,
  type BackupRestoreProbeResult,
  type ConcurrentWriterOptions,
  type ConcurrentWriterResult,
  type CrashRestartOptions,
  type CrashRestartResult,
  type MultiScopeScaleOptions,
  type MultiScopeScaleResult,
} from "./resilience.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const RESILIENCE_SEED_DIGEST = resilienceSeedDigest();

export const OPS_SCALE_REPORT_SCHEMA = OPS_SCALE_SCHEMA;

const PRESET_NAMES: readonly OpsScalePresetName[] = ["tiny", "small", "medium", "large"];

export interface OpsScaleAuditVerification {
  ok: boolean;
  elapsedMs: number;
  auditEntries: number;
  evidenceChecked: number;
  beliefChecked: number;
  tombstoneChecked: number;
  failures: string[];
}

export interface OpsScalePresetRun {
  preset: OpsScalePresetName;
  seed: number;
  build: ScaleBuildMetrics;
  verifyAudit: OpsScaleAuditVerification;
  recall: RecallScaleMetrics;
  resilience?: {
    multiScope: MultiScopeScaleResult;
    concurrentWriters: ConcurrentWriterResult;
    crashRestart: CrashRestartResult;
    backupRestore: BackupRestoreProbeResult;
  };
  ok: boolean;
}

export interface OpsScaleArtifacts {
  outDir: string;
  manifestJson: string;
  manifestMarkdown: string;
  reportJson: string;
  reportMarkdown: string;
}

export interface OpsScaleBenchReport {
  schema: typeof OPS_SCALE_REPORT_SCHEMA;
  generatedAt: string;
  seed: number;
  includeResilience: boolean;
  presets: OpsScalePresetRun[];
  totalWallMs: number;
  ok: boolean;
  manifest: BenchmarkManifest;
  manifestVerification: VerifyBenchmarkManifestResult;
  artifacts?: OpsScaleArtifacts;
}

export interface OpsScaleResilienceOverrides {
  multiScope?: MultiScopeScaleOptions;
  concurrentWriters?: ConcurrentWriterOptions;
  crashRestart?: CrashRestartOptions;
  backupRestore?: Omit<BackupRestoreOptions, "dataDir" | "engine" | "parityQueries">;
}

export interface OpsScaleBenchOptions {
  presets?: readonly OpsScalePresetName[];
  includeResilience?: boolean;
  seed?: number;
  k?: number;
  outDir?: string;
  workRoot?: string;
  profile?: BenchmarkProfile;
  resilience?: OpsScaleResilienceOverrides;
  now?: () => number;
}

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function runtimeVersion(): string {
  const bun = (globalThis as { Bun?: { version?: string } }).Bun;
  const version = bun?.version ?? process.versions.bun;
  return version ? `bun ${version}` : "bun";
}

function readCortexVersion(): string {
  try {
    const parsed = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0
      ? parsed.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function gitState(): { commit: string; dirty: boolean } {
  const commitResult = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  const statusResult = spawnSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], {
    encoding: "utf8",
  });
  const commit =
    commitResult.status === 0 && commitResult.stdout.trim().length > 0
      ? commitResult.stdout.trim()
      : "unknown";
  const dirty =
    statusResult.status !== 0 || statusResult.stdout.trim().length > 0
      ? true
      : commitResult.status !== 0;
  return { commit, dirty };
}

function findPresetForScaleToken(token: string): OpsScalePresetName {
  const trimmed = token.trim().toLowerCase();
  if ((PRESET_NAMES as readonly string[]).includes(trimmed)) {
    return trimmed as OpsScalePresetName;
  }
  const numeric = Number(trimmed.replace(/[_,]/gu, ""));
  if (Number.isFinite(numeric)) {
    for (const name of PRESET_NAMES) {
      if (OPS_SCALE_PRESETS[name].evidenceCount === numeric) return name;
    }
  }
  throw new Error(
    `unknown preset/scale "${token}" (presets: ${PRESET_NAMES.join(", ")}; scales: ${PRESET_NAMES.map(
      (name) => OPS_SCALE_PRESETS[name].evidenceCount,
    ).join(", ")})`,
  );
}

export interface OpsScaleRunnerArgs {
  presets: OpsScalePresetName[];
  includeResilience: boolean;
  outDir?: string;
  json: boolean;
  seed: number;
  k: number;
  help: boolean;
}

export function parseOpsScaleRunnerArgs(argv: readonly string[]): OpsScaleRunnerArgs {
  const presets: OpsScalePresetName[] = [];
  const addPreset = (name: OpsScalePresetName): void => {
    if (!presets.includes(name)) presets.push(name);
  };
  let includeResilience = false;
  let outDir: string | undefined;
  let json = false;
  let seed = DEFAULT_SEED;
  let k = 5;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--preset" || token === "--presets") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${token} requires a value`);
      }
      for (const part of value.split(",")) addPreset(findPresetForScaleToken(part));
      index += 1;
      continue;
    }
    if (token.startsWith("--preset=")) {
      for (const part of token.slice("--preset=".length).split(",")) {
        addPreset(findPresetForScaleToken(part));
      }
      continue;
    }
    if (token === "--scales") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--scales requires a comma-separated list");
      }
      for (const part of value.split(",")) addPreset(findPresetForScaleToken(part));
      index += 1;
      continue;
    }
    if (token.startsWith("--scales=")) {
      for (const part of token.slice("--scales=".length).split(",")) {
        addPreset(findPresetForScaleToken(part));
      }
      continue;
    }
    if (token === "--include-resilience") {
      includeResilience = true;
      continue;
    }
    if (token === "--out") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--out requires a directory");
      }
      outDir = value;
      index += 1;
      continue;
    }
    if (token.startsWith("--out=")) {
      outDir = token.slice("--out=".length);
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--seed") {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value)) throw new Error("--seed must be a number");
      seed = Math.trunc(value);
      index += 1;
      continue;
    }
    if (token === "--k") {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value)) throw new Error("--k must be a number");
      k = Math.max(1, Math.trunc(value));
      index += 1;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    throw new Error(`unknown argument: ${token}`);
  }
  return {
    presets: presets.length > 0 ? presets : ["tiny"],
    includeResilience,
    ...(outDir !== undefined ? { outDir } : {}),
    json,
    seed,
    k,
    help,
  };
}

export const OPS_SCALE_RUNNER_USAGE = `Usage: bun run evals/ops-scale-bench/src/runner.ts [options]

Options:
  --preset <tiny|small|medium|large>   preset to run (repeatable; default tiny)
  --scales <200,10000,60000,250000>    alias mapping evidence counts to presets
  --include-resilience                 run multi-scope, concurrency, SIGKILL crash
                                       recovery and hot backup/restore probes
  --out <dir>                          write manifest.json, manifest.md,
                                       report.json and report.md
  --seed <n>                           deterministic generator seed (default 42)
  --k <n>                              recall result depth (default 5)
  --json                               print machine-readable summary
  --help                               show this help`;

function runAuditVerification(engine: CortexEngine): OpsScaleAuditVerification {
  const startedAt = performance.now();
  const chain = engine.verifyAuditChain();
  const elapsedMs = round(performance.now() - startedAt);
  return {
    ok: chain.ok,
    elapsedMs,
    auditEntries: chain.auditEntries,
    evidenceChecked: chain.evidenceChecked,
    beliefChecked: chain.beliefChecked,
    tombstoneChecked: chain.tombstoneChecked,
    failures: chain.failures,
  };
}

async function runPreset(
  presetName: OpsScalePresetName,
  options: OpsScaleBenchOptions,
  workRoot: string,
  seed: number,
  k: number,
): Promise<OpsScalePresetRun> {
  const preset = OPS_SCALE_PRESETS[presetName];
  const includeResilience = options.includeResilience === true;
  const presetRoot = join(workRoot, `preset-${presetName}`);
  const dataDir = join(presetRoot, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "cortex.db");
  try {
    const engine = new CortexEngine({ dbPath });
    let build: ScaleBuildMetrics;
    let verifyAudit: OpsScaleAuditVerification;
    let recall: RecallScaleMetrics;
    let probeQueries: ReturnType<typeof generateProbeQueries>;
    try {
      build = await populateScaleStore(engine, preset, { seed });
      verifyAudit = runAuditVerification(engine);
      probeQueries = generateProbeQueries(preset, { seed });
      recall = await measureRecallScale(
        engine,
        probeQueries.map((query) => ({
          id: query.id,
          query: query.query,
          scopeId: query.scopeId,
        })),
        { k },
      );
    } finally {
      try {
        engine.close();
      } catch {
        /* measureRecallScale may already have closed the original handle */
      }
    }

    let resilience: OpsScalePresetRun["resilience"];
    if (includeResilience) {
      const multiScope = await runMultiScopeScaleProbe({
        ...(options.resilience?.multiScope ?? {}),
      });
      const concurrentWriters = await runConcurrentWriterProbe({
        ...(options.resilience?.concurrentWriters ?? {}),
      });
      const crashRestart = await runCrashRestartProbe({
        ...(options.resilience?.crashRestart ?? {}),
      });
      const parityQueries = probeQueries
        .filter((query) => query.kind === "single_hop" || query.kind === "multi_hop")
        .slice(0, 6)
        .map((query) => ({ query: query.query, scopeId: query.scopeId, k }));
      const sourceEngine = new CortexEngine({ dbPath });
      let backupRestore: BackupRestoreProbeResult;
      try {
        sourceEngine.db.exec("PRAGMA busy_timeout = 30000");
        backupRestore = await runBackupRestoreProbe({
          ...(options.resilience?.backupRestore ?? {}),
          dataDir,
          engine: sourceEngine,
          parityQueries,
          tamperCheck:
            options.resilience?.backupRestore?.tamperCheck ??
            (presetName === "tiny" || presetName === "small"),
        });
      } finally {
        try {
          sourceEngine.close();
        } catch {
          /* already closed */
        }
      }
      resilience = { multiScope, concurrentWriters, crashRestart, backupRestore };
    }

    const resilienceOk =
      resilience === undefined ||
      (resilience.multiScope.ok &&
        resilience.concurrentWriters.ok &&
        resilience.crashRestart.ok &&
        resilience.backupRestore.ok);
    const ok = verifyAudit.ok && resilienceOk;
    return {
      preset: presetName,
      seed,
      build,
      verifyAudit,
      recall,
      ...(resilience !== undefined ? { resilience } : {}),
      ok,
    };
  } finally {
    rmSync(presetRoot, { recursive: true, force: true });
  }
}

function buildSuites(runs: readonly OpsScalePresetRun[]): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const run of runs) {
    suites.push({
      id: `ops-scale-${run.preset}-recall`,
      origin: "cortex_authored",
      n: run.recall.queryCount,
      primaryMetric: "warm_recall_p95_ms",
      score: run.recall.warm.p95Ms,
      status: run.recall.queryCount > 0 ? "complete" : "partial",
    });
    suites.push({
      id: `ops-scale-${run.preset}-audit-chain`,
      origin: "cortex_authored",
      n: Math.max(1, run.verifyAudit.auditEntries),
      primaryMetric: "verify_audit_chain_ok",
      score: run.verifyAudit.ok ? 1 : 0,
      status: run.verifyAudit.ok ? "complete" : "failed",
    });
    const resilience = run.resilience;
    if (!resilience) continue;
    const multiScopeQueries = resilience.multiScope.tiers.reduce(
      (sum, tier) =>
        sum +
        tier.wildcardQueries +
        tier.subsetQueries +
        tier.pinnedQueries +
        tier.negativeQueries,
      0,
    );
    suites.push({
      id: `ops-resilience-${run.preset}-multiscope`,
      origin: "cortex_authored",
      n: Math.max(1, multiScopeQueries),
      primaryMetric: "cross_scope_leaks",
      score: resilience.multiScope.totalCrossScopeLeaks,
      status: resilience.multiScope.ok ? "complete" : "failed",
    });
    suites.push({
      id: `ops-resilience-${run.preset}-concurrency`,
      origin: "cortex_authored",
      n: Math.max(1, resilience.concurrentWriters.totalExpectedRecords),
      primaryMetric: "lost_committed_records",
      score: resilience.concurrentWriters.lostCommittedRecords,
      status: resilience.concurrentWriters.ok ? "complete" : "failed",
    });
    suites.push({
      id: `ops-resilience-${run.preset}-crash-sigkill`,
      origin: "cortex_authored",
      n: Math.max(
        1,
        resilience.crashRestart.committedBeforeKill + resilience.crashRestart.forgottenBeforeKill,
      ),
      primaryMetric: "audit_chain_ok",
      score: resilience.crashRestart.auditChainOk ? 1 : 0,
      status: resilience.crashRestart.ok ? "complete" : "failed",
    });
    suites.push({
      id: `ops-resilience-${run.preset}-backup-restore`,
      origin: "cortex_authored",
      n: Math.max(
        1,
        resilience.backupRestore.parityQueries + resilience.backupRestore.manifestFilesChecked,
      ),
      primaryMetric: "recall_parity",
      score: resilience.backupRestore.ok ? 1 : 0,
      status: resilience.backupRestore.ok ? "complete" : "failed",
    });
  }
  return suites;
}

function buildDatasets(runs: readonly OpsScalePresetRun[], seed: number): DatasetReceipt[] {
  return runs.map((run) => {
    const preset = OPS_SCALE_PRESETS[run.preset];
    return {
      id: `ops-scale-synthetic-${run.preset}`,
      origin: "cortex_authored",
      upstreamRef: "evals/ops-scale-bench",
      license: "Apache-2.0",
      accessStatus: "synthetic-offline",
      contentSha256: run.build.contentSha256,
      splitHash: sha256Hex(
        `${OPS_SCALE_SCHEMA}:${run.preset}:${seed}:${preset.scopeCount}:${preset.evidenceCount}:${preset.beliefCount}`,
      ),
      splitRule: `deterministic-preset-${run.preset}-seed-${seed}`,
      nDocuments: run.build.evidenceCount,
      nQueries: run.recall.queryCount,
    };
  });
}

export async function runOpsScaleBench(
  options: OpsScaleBenchOptions = {},
): Promise<OpsScaleBenchReport> {
  const startedAt = performance.now();
  const presets = options.presets && options.presets.length > 0 ? options.presets : ["tiny" as const];
  const seed = options.seed ?? DEFAULT_SEED;
  const k = Math.max(1, Math.floor(options.k ?? 5));
  const includeResilience = options.includeResilience === true;
  const disposableWorkRoot = options.workRoot === undefined;
  const workRoot = options.workRoot
    ? resolve(options.workRoot)
    : mkdtempSync(join(tmpdir(), "cortex-ops-scale-bench-"));
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });

  const runs: OpsScalePresetRun[] = [];
  try {
    for (const presetName of presets) {
      runs.push(await runPreset(presetName, options, workRoot, seed, k));
    }
  } finally {
    if (disposableWorkRoot) rmSync(workRoot, { recursive: true, force: true });
  }

  const generatedAt = new Date(options.now ? options.now() : Date.now()).toISOString();
  const git = gitState();
  const suites = buildSuites(runs);
  const datasets = buildDatasets(runs, seed);
  const anyFailure = runs.some(
    (run) => !run.ok || run.verifyAudit.failures.length > 0,
  );
  const status: BenchmarkRunStatus = anyFailure ? "failed" : "complete";
  const totalWallMs = round(performance.now() - startedAt);
  const ingestMs = round(
    runs.reduce((sum, run) => sum + run.build.ingestMs + run.build.beliefAssertMs, 0),
  );
  const queryMs = round(
    runs.reduce(
      (sum, run) =>
        sum + run.recall.cold.wallMs + run.recall.warm.meanMs * run.recall.queryCount,
      0,
    ),
  );
  const embedTexts = runs.reduce(
    (sum, run) => sum + run.build.evidenceCount + run.build.beliefCount,
    0,
  );
  const failedCases = runs.reduce((sum, run) => {
    if (!run.resilience) return sum + (run.verifyAudit.ok ? 0 : 1);
    const probes = [
      run.resilience.multiScope.ok,
      run.resilience.concurrentWriters.ok,
      run.resilience.crashRestart.ok,
      run.resilience.backupRestore.ok,
    ];
    return sum + probes.filter((ok) => !ok).length;
  }, 0);

  const manifest = buildBenchmarkManifest({
    gitCommit: git.commit,
    gitDirty: git.dirty,
    cortexVersion: readCortexVersion(),
    executedAt: generatedAt,
    profile: options.profile ?? "production",
    status,
    datasets,
    models: {
      embedder: {
        model: "deterministic-multilingual-embedder",
        revision: "local-256",
        degraded: false,
      },
      embedderDim: 256,
      reranker: { model: "none", degraded: false },
      ingestModel: { model: "deterministic-local", degraded: false },
      decomposerModel: { model: "none", degraded: false },
      readerModel: { model: "none", degraded: false },
      judgeModel: { model: "none", degraded: false },
    },
    flags: {
      preset: presets.join(","),
      seed,
      includeResilience,
      k,
      resilienceSeed: RESILIENCE_SEED,
      resilienceSeedDigest: RESILIENCE_SEED_DIGEST,
      scales: presets.map((name) => OPS_SCALE_PRESETS[name].evidenceCount).join(","),
    },
    environment: {
      runtime: runtimeVersion(),
      os: process.platform,
      arch: process.arch,
      cpuCount: cpus().length,
      totalMemoryMb: round(totalmem() / (1024 * 1024), 0),
    },
    seeds: {
      bootstrapSeed: 42,
      samplingSeed: seed,
      resamples: 2000,
    },
    accounting: {
      wallMs: totalWallMs,
      ingestMs,
      enrichMs: 0,
      queryMs,
      embedTexts,
      rerankCalls: 0,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: 0,
      skippedCases: 0,
      failedCases,
    },
    suites,
  });
  const manifestVerification = verifyBenchmarkManifest(manifest);
  if (!manifestVerification.ok) {
    throw new Error(
      `ops-scale-bench manifest verification failed: ${manifestVerification.errors.join("; ")}`,
    );
  }

  const report: OpsScaleBenchReport = {
    schema: OPS_SCALE_REPORT_SCHEMA,
    generatedAt,
    seed,
    includeResilience,
    presets: runs,
    totalWallMs,
    ok: !anyFailure && manifestVerification.ok,
    manifest,
    manifestVerification,
  };

  if (options.outDir !== undefined) {
    const outDir = resolve(options.outDir);
    mkdirSync(outDir, { recursive: true });
    const manifestJson = join(outDir, "manifest.json");
    const manifestMarkdown = join(outDir, "manifest.md");
    const reportJson = join(outDir, "report.json");
    const reportMarkdown = join(outDir, "report.md");
    writeFileSync(manifestJson, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    writeFileSync(manifestMarkdown, renderManifestMarkdown(manifest), "utf8");
    report.artifacts = {
      outDir,
      manifestJson,
      manifestMarkdown,
      reportJson,
      reportMarkdown,
    };
    writeFileSync(reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    writeFileSync(reportMarkdown, renderOpsReportMarkdown(report), "utf8");
  }

  return report;
}

// ---------------------------------------------------------------------------
// Markdown report rendering
// ---------------------------------------------------------------------------

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

export function renderOpsReportMarkdown(report: OpsScaleBenchReport): string {
  const lines: string[] = [];
  lines.push("# Cortex Ops Scale & Resilience Lab Report");
  lines.push("");
  lines.push(`- **Schema:** \`${report.schema}\``);
  lines.push(`- **Generated at:** ${report.generatedAt}`);
  lines.push(`- **Seed:** ${report.seed}`);
  lines.push(`- **Resilience probes:** ${report.includeResilience ? "included" : "not run"}`);
  lines.push(`- **Total wall time (ms):** ${report.totalWallMs}`);
  lines.push(`- **Overall status:** ${report.ok ? "ok" : "failed"}`);
  lines.push(
    `- **Manifest SHA-256:** \`${report.manifest.manifestSha256}\``,
  );
  lines.push("");

  lines.push("## Scale Runs");
  lines.push("");
  lines.push(
    "| Preset | Evidence | Beliefs | Scopes | DB bytes | WAL bytes | Ingest ms | Belief assert ms | Peak RSS MB | Content SHA-256 |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const run of report.presets) {
    lines.push(
      `| ${run.preset} | ${run.build.evidenceCount} | ${run.build.beliefCount} | ${run.build.scopeCount} | ${run.build.dbBytes} | ${run.build.walBytes} | ${run.build.ingestMs} | ${run.build.beliefAssertMs} | ${run.build.peakRssMb} | \`${run.build.contentSha256}\` |`,
    );
  }
  lines.push("");

  lines.push("## Recall & Audit Verification");
  lines.push("");
  lines.push(
    "| Preset | Queries | Cold wall ms | Warm p50 ms | Warm p95 ms | Warm p99 ms | Warm mean ms | Audit ok | Audit entries | verifyAudit ms |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |");
  for (const run of report.presets) {
    lines.push(
      `| ${run.preset} | ${run.recall.queryCount} | ${run.recall.cold.wallMs} | ${run.recall.warm.p50Ms} | ${run.recall.warm.p95Ms} | ${run.recall.warm.p99Ms} | ${run.recall.warm.meanMs} | ${run.verifyAudit.ok ? "yes" : "no"} | ${run.verifyAudit.auditEntries} | ${run.verifyAudit.elapsedMs} |`,
    );
  }
  lines.push("");

  const resilienceRuns = report.presets.filter((run) => run.resilience !== undefined);
  if (resilienceRuns.length > 0) {
    lines.push("## Multi-Scope Scaling");
    lines.push("");
    lines.push(
      "| Preset | Scopes | Wildcard p50 ms | Wildcard p95 ms | Subset p50 ms | Subset p95 ms | Pinned p50 ms | Cross-scope leaks |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const run of resilienceRuns) {
      const probe = run.resilience?.multiScope;
      if (!probe) continue;
      for (const tier of probe.tiers) {
        lines.push(
          `| ${run.preset} | ${tier.scopeCount} | ${tier.wildcardP50Ms} | ${tier.wildcardP95Ms} | ${tier.subsetP50Ms} | ${tier.subsetP95Ms} | ${tier.pinnedP50Ms} | ${tier.crossScopeLeaks} |`,
        );
      }
    }
    lines.push("");

    lines.push("## Concurrency, Crash/Restart & Backup/Restore");
    lines.push("");
    lines.push(
      "| Preset | In-process committed | Process committed | Lost committed | Corrupt errors | Audit ok | Crash signal | Crash committed survived | Crash forgotten absent | Backup ms | Restore ms | Backup MB/s | Restore MB/s | Checksums ok | Recall parity | Tamper rejected |",
    );
    lines.push(
      "| --- | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |",
    );
    for (const run of resilienceRuns) {
      const probe = run.resilience;
      if (!probe) continue;
      const concurrency = probe.concurrentWriters;
      const crash = probe.crashRestart;
      const backup = probe.backupRestore;
      lines.push(
        `| ${run.preset} | ${concurrency.inProcessCommitted} | ${concurrency.processCommitted} | ${concurrency.lostCommittedRecords} | ${concurrency.corruptErrors} | ${concurrency.auditChainOk ? "yes" : "no"} | ${escapeCell(String(crash.killSignal ?? "none"))} | ${crash.committedSurvived}/${crash.committedBeforeKill} | ${crash.forgottenAbsent}/${crash.forgottenBeforeKill} | ${backup.backupElapsedMs} | ${backup.restoreElapsedMs} | ${backup.backupThroughputMbPerSec} | ${backup.restoreThroughputMbPerSec} | ${backup.manifestChecksumsOk ? "yes" : "no"} | ${backup.recallParity ? "yes" : "no"} | ${backup.tamperCheckPerformed ? (backup.tamperChecksumRejected ? "yes" : "no") : "skipped"} |`,
      );
    }
    lines.push("");
  }

  lines.push(renderManifestMarkdown(report.manifest));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface OpsScaleCliIo {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export interface OpsScaleCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  report?: OpsScaleBenchReport;
}

export async function runOpsScaleBenchCli(
  argv: readonly string[],
  io?: OpsScaleCliIo,
): Promise<OpsScaleCliResult> {
  let stdout = "";
  let stderr = "";
  const writeOut = (chunk: string): void => {
    stdout += chunk;
    io?.stdout?.(chunk);
  };
  const writeErr = (chunk: string): void => {
    stderr += chunk;
    io?.stderr?.(chunk);
  };
  try {
    const args = parseOpsScaleRunnerArgs(argv);
    if (args.help) {
      writeOut(`${OPS_SCALE_RUNNER_USAGE}\n`);
      return { exitCode: 0, stdout, stderr };
    }
    const report = await runOpsScaleBench({
      presets: args.presets,
      includeResilience: args.includeResilience,
      ...(args.outDir !== undefined ? { outDir: args.outDir } : {}),
      seed: args.seed,
      k: args.k,
    });
    if (args.json) {
      const summary = {
        schema: report.schema,
        ok: report.ok,
        generatedAt: report.generatedAt,
        seed: report.seed,
        includeResilience: report.includeResilience,
        totalWallMs: report.totalWallMs,
        manifestSha256: report.manifest.manifestSha256,
        manifestVerified: report.manifestVerification.ok,
        manifestVerification: report.manifestVerification,
        artifacts: report.artifacts ?? null,
        presets: report.presets.map((run) => ({
          preset: run.preset,
          ok: run.ok,
          evidenceCount: run.build.evidenceCount,
          beliefCount: run.build.beliefCount,
          scopeCount: run.build.scopeCount,
          dbBytes: run.build.dbBytes,
          walBytes: run.build.walBytes,
          ingestMs: run.build.ingestMs,
          beliefAssertMs: run.build.beliefAssertMs,
          recallWarmP50Ms: run.recall.warm.p50Ms,
          recallWarmP95Ms: run.recall.warm.p95Ms,
          auditChainOk: run.verifyAudit.ok,
          verifyAuditMs: run.verifyAudit.elapsedMs,
          resilience: run.resilience
            ? {
                multiScopeOk: run.resilience.multiScope.ok,
                totalCrossScopeLeaks: run.resilience.multiScope.totalCrossScopeLeaks,
                tiers: run.resilience.multiScope.tiers,
                concurrentWriters: {
                  ok: run.resilience.concurrentWriters.ok,
                  lostCommittedRecords: run.resilience.concurrentWriters.lostCommittedRecords,
                  corruptErrors: run.resilience.concurrentWriters.corruptErrors,
                  auditChainOk: run.resilience.concurrentWriters.auditChainOk,
                  totalExpectedRecords: run.resilience.concurrentWriters.totalExpectedRecords,
                  elapsedMs: run.resilience.concurrentWriters.elapsedMs,
                },
                crashRestart: {
                  ok: run.resilience.crashRestart.ok,
                  killSignal: run.resilience.crashRestart.killSignal,
                  committedBeforeKill: run.resilience.crashRestart.committedBeforeKill,
                  committedSurvived: run.resilience.crashRestart.committedSurvived,
                  forgottenBeforeKill: run.resilience.crashRestart.forgottenBeforeKill,
                  forgottenAbsent: run.resilience.crashRestart.forgottenAbsent,
                  integrityOk: run.resilience.crashRestart.integrityOk,
                  auditChainOk: run.resilience.crashRestart.auditChainOk,
                  walBytesAtCrash: run.resilience.crashRestart.walBytesAtCrash,
                  elapsedMs: run.resilience.crashRestart.elapsedMs,
                },
                backupRestore: {
                  ok: run.resilience.backupRestore.ok,
                  backupElapsedMs: run.resilience.backupRestore.backupElapsedMs,
                  restoreElapsedMs: run.resilience.backupRestore.restoreElapsedMs,
                  dbBytes: run.resilience.backupRestore.dbBytes,
                  backupThroughputMbPerSec:
                    run.resilience.backupRestore.backupThroughputMbPerSec,
                  restoreThroughputMbPerSec:
                    run.resilience.backupRestore.restoreThroughputMbPerSec,
                  manifestChecksumsOk: run.resilience.backupRestore.manifestChecksumsOk,
                  postRestoreAuditValid: run.resilience.backupRestore.postRestoreAuditValid,
                  recallParity: run.resilience.backupRestore.recallParity,
                  tamperChecksumRejected: run.resilience.backupRestore.tamperChecksumRejected,
                  elapsedMs: run.resilience.backupRestore.elapsedMs,
                },
              }
            : null,
        })),
      };
      writeOut(`${JSON.stringify(summary)}\n`);
    } else {
      const lines: string[] = [];
      lines.push(
        `ops-scale-bench (${report.ok ? "ok" : "failed"}) — ${report.presets.length} preset(s), manifest ${report.manifest.manifestSha256.slice(0, 12)}…`,
      );
      for (const run of report.presets) {
        lines.push(
          `  ${run.preset}: evidence=${run.build.evidenceCount} beliefs=${run.build.beliefCount} scopes=${run.build.scopeCount} db=${run.build.dbBytes}B wal=${run.build.walBytes}B ingest=${run.build.ingestMs}ms beliefAssert=${run.build.beliefAssertMs}ms recall p50=${run.recall.warm.p50Ms}ms p95=${run.recall.warm.p95Ms}ms auditOk=${run.verifyAudit.ok} verifyAudit=${run.verifyAudit.elapsedMs}ms`,
        );
        if (run.resilience) {
          const m = run.resilience.multiScope;
          const c = run.resilience.concurrentWriters;
          const x = run.resilience.crashRestart;
          const b = run.resilience.backupRestore;
          lines.push(
            `    resilience: multiscopeLeaks=${m.totalCrossScopeLeaks} (ok=${m.ok}), concurrency lost=${c.lostCommittedRecords} corrupt=${c.corruptErrors} auditOk=${c.auditChainOk} (ok=${c.ok}), crash signal=${String(x.killSignal)} survived=${x.committedSurvived}/${x.committedBeforeKill} absent=${x.forgottenAbsent}/${x.forgottenBeforeKill} integrity=${x.integrityOk} audit=${x.auditChainOk} (ok=${x.ok}), backup=${b.backupElapsedMs}ms ${b.backupThroughputMbPerSec}MB/s restore=${b.restoreElapsedMs}ms ${b.restoreThroughputMbPerSec}MB/s checksums=${b.manifestChecksumsOk} audit=${b.postRestoreAuditValid} parity=${b.recallParity} tamperRejected=${String(b.tamperChecksumRejected)} (ok=${b.ok})`,
          );
        }
      }
      if (report.artifacts) {
        lines.push(
          `artifacts: ${report.artifacts.manifestJson}, ${report.artifacts.manifestMarkdown}, ${report.artifacts.reportJson}, ${report.artifacts.reportMarkdown}`,
        );
      }
      writeOut(`${lines.join("\n")}\n`);
    }
    return { exitCode: report.ok ? 0 : 1, stdout, stderr, report };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeErr(`ops-scale-bench: ${message}\n`);
    return { exitCode: 1, stdout, stderr };
  }
}

if (import.meta.main) {
  const result = await runOpsScaleBenchCli(process.argv.slice(2), {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  });
  process.exitCode = result.exitCode;
}
