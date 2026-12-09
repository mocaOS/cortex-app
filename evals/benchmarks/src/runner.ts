#!/usr/bin/env bun
/**
 * Cortex v2 unified 6-pillar benchmark runner.
 *
 * Runs every pillar over the deterministic `dev` split, the frozen `test`
 * split, or both; verifies the two splits share no query ids; computes the
 * weighted composite score
 *
 *   S = 100 * sum_i weight_i * score_i      (weights sum to 1.00)
 *
 * and (with `--record`) appends the wave to
 * `evals/benchmarks/results/waves-ledger.json`, regenerates the wave
 * progression leaderboard `evals/benchmarks/results/waves-report.md`, and
 * compares the wave against the previous wave of the same mode + split via the
 * paired sign-test / bootstrap CLI (`python3 evals/cli.py compare --seed 42`).
 *
 * Stopping rule: stop when |delta S| < 0.3 percentage point, delta S >= 0,
 * and there are zero hard regressions.
 *
 * Usage:
 *   bun run evals/benchmarks/src/runner.ts [flags]
 *
 *   --split dev|test|both        Which split(s) to run (default: both)
 *   --wave <id>                  Wave id, e.g. wave-0, wave-1 (default: wave-0)
 *   --label "<description>"      Human label stored with the wave
 *   --cache <dir>                Dataset cache (default: $CORTEX_BENCH_CACHE_DIR
 *                                or ~/.local/state/cortex-bench-cache)
 *   --limit <n>                  Cap items per pillar (fast smoke runs)
 *   --live                       Enable the 4-model live mode (strictly env-driven:
 *                                CORTEX_BENCH_BASE_URL, CORTEX_BENCH_API_KEY,
 *                                CORTEX_BENCH_EMBED_MODEL, CORTEX_BENCH_RERANK_MODEL,
 *                                CORTEX_BENCH_DECISION_MODEL, CORTEX_BENCH_BUILDER_MODEL;
 *                                URLs and keys are never printed or persisted)
 *   --cognitive                  Wave-1 cognitive stack on top of `--live`: the
 *                                builder model drives HttpQueryDecomposer (iterative
 *                                multi-hop + synonym expansion) and recall opts into
 *                                recognition memory (also: CORTEX_BENCH_COGNITIVE=1)
 *   --record                     Append the wave to the ledger and regenerate
 *                                waves-report.md (per-query outcomes go to
 *                                .cortex/runs/, gitignored)
 *   --dev-errors                 Print axial failure modes + worst queries on the
 *                                DEV split only (never leaks test-split hints)
 *   --help                       Show this help
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureDatasets } from "./fetch.ts";
import { computeSplitHash } from "./metrics.ts";
import { runP1Multihop } from "./pillars/p1-multihop.ts";
import { runP2Beir } from "./pillars/p2-beir.ts";
import { runP3LongMemEval } from "./pillars/p3-longmemeval.ts";
import { runP4Forgetting } from "./pillars/p4-forgetting.ts";
import { runP5Global } from "./pillars/p5-global.ts";
import { runP6Governance } from "./pillars/p6-governance.ts";
import {
  type BenchmarkRunOptions,
  type HardGateReport,
  type PillarId,
  type PillarResult,
  type QueryEvaluation,
  type SplitName,
  type WaveReport,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Paths (all derived from this module — never a hardcoded machine path)
// ---------------------------------------------------------------------------

const BENCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(BENCH_ROOT, "..", "..");
export const RESULTS_DIR = join(BENCH_ROOT, "results");
export const LEDGER_PATH = join(RESULTS_DIR, "waves-ledger.json");
export const REPORT_PATH = join(RESULTS_DIR, "waves-report.md");
export const RUNS_DIR = join(REPO_ROOT, ".cortex", "runs");
export const FROZEN_TEST_MANIFEST_PATH = join(
  RUNS_DIR,
  "bench-frozen-test-manifest.json",
);
const COMPARE_CLI_PATH = join(REPO_ROOT, "evals", "cli.py");

export const PILLAR_ORDER: readonly PillarId[] = [
  "p1_multihop",
  "p2_beir",
  "p3_longmemeval",
  "p4_forgetting",
  "p5_global",
  "p6_governance",
];

/** Hard-gate fields that must be clean for a wave to count as passing. */
export const CONVERGENCE_THRESHOLD_POINTS = 0.3;

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

export type SplitSelection = SplitName | "both";
export type RunMode = "local" | "live-4model";

export interface RunnerCliOptions {
  split: SplitSelection;
  waveId: string;
  label: string;
  cacheDir: string;
  limitPerPillar?: number;
  live: boolean;
  /**
   * Wave-1 cognitive stack (`--cognitive` / `CORTEX_BENCH_COGNITIVE=1`). Only
   * meaningful together with `live`; absent (not `false`) when not requested so
   * baseline parses stay byte-identical.
   */
  cognitive?: boolean;
  record: boolean;
  devErrors: boolean;
}

export interface LiveModelConfig {
  baseUrl: string;
  apiKey: string;
  embedModel?: string;
  rerankModel?: string;
  decisionModel?: string;
  builderModel?: string;
  /** Wave-1 cognitive stack: query decomposer + recognition memory. */
  cognitive?: boolean;
}

export const USAGE: readonly string[] = [
  "Cortex v2 6-pillar benchmark runner",
  "",
  "Usage: bun run evals/benchmarks/src/runner.ts [flags]",
  "",
  "  --split dev|test|both   Which split(s) to run (default: both)",
  "  --wave <id>             Wave id, e.g. wave-0, wave-1 (default: wave-0)",
  '  --label "<text>"        Human-readable label stored with the wave',
  "  --cache <dir>           Dataset cache (default: $CORTEX_BENCH_CACHE_DIR",
  "                          or ~/.local/state/cortex-bench-cache)",
  "  --limit <n>             Cap items per pillar (fast smoke runs)",
  "  --live                  Enable 4-model live mode (env-driven; never printed)",
  "  --cognitive             Add the cognitive wave (decomposer + recognition memory)",
  "  --record                Append the wave to the ledger + leaderboard",
  "  --dev-errors            Print DEV-only axial failure modes / worst queries",
  "  --help                  Show this help",
];

export function defaultCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const fromEnv = env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return join(home, ".local", "state", "cortex-bench-cache");
}

export function parseRunnerArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): RunnerCliOptions {
  const options: RunnerCliOptions = {
    split: "both",
    waveId: "wave-0",
    label: "",
    cacheDir: defaultCacheDir(env, home),
    limitPerPillar: undefined,
    live: false,
    record: false,
    devErrors: false,
  };

  if (env.CORTEX_BENCH_COGNITIVE?.trim() === "1") options.cognitive = true;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--split": {
        const split = value();
        if (split !== "dev" && split !== "test" && split !== "both") {
          throw new Error(`--split must be dev, test or both (got "${split}")`);
        }
        options.split = split;
        break;
      }
      case "--wave": {
        const waveId = value().trim();
        if (waveId.length === 0) throw new Error("--wave needs a non-empty id");
        options.waveId = waveId;
        break;
      }
      case "--label":
        options.label = value();
        break;
      case "--cache": {
        const cacheDir = value().trim();
        if (cacheDir.length === 0) throw new Error("--cache needs a directory");
        options.cacheDir = cacheDir;
        break;
      }
      case "--limit": {
        const raw = value();
        const limit = Number.parseInt(raw, 10);
        if (!Number.isFinite(limit) || limit <= 0) {
          throw new Error(`--limit must be a positive integer (got "${raw}")`);
        }
        options.limitPerPillar = limit;
        break;
      }
      case "--live":
        options.live = true;
        break;
      case "--cognitive":
        options.cognitive = true;
        break;
      case "--record":
        options.record = true;
        break;
      case "--dev-errors":
        options.devErrors = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(`${USAGE.join("\n")}\n`);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown flag ${arg}`);
    }
  }

  return options;
}

/**
 * Build the live 4-model configuration strictly from the environment.
 * Error messages list missing variable NAMES only — never values.
 */
export function loadLiveConfig(
  env: NodeJS.ProcessEnv = process.env,
  cognitive = false,
): LiveModelConfig {
  const requireEnv = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) {
      throw new Error(`--live requires ${name} (value is never logged)`);
    }
    return value;
  };
  const builderModel = env.CORTEX_BENCH_BUILDER_MODEL?.trim() || undefined;
  const cognitiveWave = cognitive || env.CORTEX_BENCH_COGNITIVE?.trim() === "1";
  if (cognitiveWave && !builderModel) {
    throw new Error(
      "--cognitive requires CORTEX_BENCH_BUILDER_MODEL for HttpQueryDecomposer " +
        "(value is never logged)",
    );
  }
  return {
    baseUrl: requireEnv("CORTEX_BENCH_BASE_URL"),
    apiKey: requireEnv("CORTEX_BENCH_API_KEY"),
    embedModel: env.CORTEX_BENCH_EMBED_MODEL?.trim() || undefined,
    rerankModel: env.CORTEX_BENCH_RERANK_MODEL?.trim() || undefined,
    decisionModel: env.CORTEX_BENCH_DECISION_MODEL?.trim() || undefined,
    builderModel,
    cognitive: cognitiveWave,
  };
}

// ---------------------------------------------------------------------------
// Composite score, hard gates, disjointness
// ---------------------------------------------------------------------------

export interface CompositeInput {
  weight: number;
  score: number;
}

/**
 * Weighted composite score S in [0, 100]:
 *   S = 100 * sum_i weight_i * score_i
 * Weights are normalized defensively if they do not sum to 1.
 */
export function computeCompositeScore(pillars: readonly CompositeInput[]): number {
  if (pillars.length === 0) return 0;
  const totalWeight = pillars.reduce((sum, p) => sum + p.weight, 0);
  if (totalWeight <= 0) return 0;
  const weighted = pillars.reduce((sum, p) => sum + p.weight * p.score, 0);
  const score = (100 * weighted) / totalWeight;
  return Number(Math.min(100, Math.max(0, score)).toFixed(4));
}

export interface HardGateInput {
  hardGates: HardGateReport;
}

/** Aggregate hard gates across pillars: zero forbidden hits, zero leaks, all audit chains valid. */
export function summarizeHardGates(pillars: readonly HardGateInput[]): HardGateReport {
  const forbiddenHits = pillars.reduce((sum, p) => sum + p.hardGates.forbiddenHits, 0);
  const crossTenantLeaks = pillars.reduce((sum, p) => sum + p.hardGates.crossTenantLeaks, 0);
  const auditValid = pillars.every((p) => p.hardGates.auditValid);
  return {
    forbiddenHits,
    crossTenantLeaks,
    auditValid,
    passed: forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid,
  };
}

export interface DisjointnessReport {
  devCount: number;
  testCount: number;
  sharedCount: number;
  frozenTestManifestHash: string;
}

/**
 * Verify that dev and test query ids are strictly disjoint. Throws with a
 * bounded sample of offending ids — a leak must never be silently averaged.
 */
export function assertDisjointQueryIds(
  devIds: readonly string[],
  testIds: readonly string[],
): DisjointnessReport {
  const devSet = new Set(devIds);
  const testSet = new Set(testIds);
  const shared: string[] = [];
  for (const id of testSet) {
    if (devSet.has(id)) shared.push(id);
  }
  if (shared.length > 0) {
    const sample = shared.slice(0, 5).join(", ");
    throw new Error(
      `dev/test split leakage: ${shared.length} shared query id(s) (${sample}${
        shared.length > 5 ? ", ..." : ""
      })`,
    );
  }
  return {
    devCount: devSet.size,
    testCount: testSet.size,
    sharedCount: 0,
    frozenTestManifestHash: computeSplitHash([...testSet]),
  };
}

// ---------------------------------------------------------------------------
// Per-split execution
// ---------------------------------------------------------------------------

const PILLAR_RUNNERS: Record<
  PillarId,
  (options: BenchmarkRunOptions) => Promise<PillarResult>
> = {
  p1_multihop: runP1Multihop,
  p2_beir: runP2Beir,
  p3_longmemeval: runP3LongMemEval,
  p4_forgetting: runP4Forgetting,
  p5_global: runP5Global,
  p6_governance: runP6Governance,
};

export interface SplitRun {
  split: SplitName;
  results: PillarResult[];
  queries: QueryEvaluation[];
  compositeScore: number;
  hardGates: HardGateReport;
  wallClockMs: number;
}

function buildRunOptions(
  options: RunnerCliOptions,
  split: SplitName,
  live?: LiveModelConfig,
): BenchmarkRunOptions {
  return {
    cacheDir: options.cacheDir,
    split,
    limitPerPillar: options.limitPerPillar,
    live,
  };
}

export async function runSplit(
  options: RunnerCliOptions,
  split: SplitName,
  live?: LiveModelConfig,
): Promise<SplitRun> {
  const started = Date.now();
  // In live HTTP mode, the six pillars are completely independent isolated
  // in-memory stores; running them concurrently cuts network wall-clock ~4x
  // while preserving deterministic PILLAR_ORDER output.
  const results: PillarResult[] = live
    ? await Promise.all(
        PILLAR_ORDER.map((pillar) => PILLAR_RUNNERS[pillar](buildRunOptions(options, split, live))),
      )
    : [];
  if (!live) {
    for (const pillar of PILLAR_ORDER) {
      const result = await PILLAR_RUNNERS[pillar](buildRunOptions(options, split, live));
      results.push(result);
    }
  }
  const queries = results.flatMap((r) => r.queries);
  return {
    split,
    results,
    queries,
    compositeScore: computeCompositeScore(results),
    hardGates: summarizeHardGates(results),
    wallClockMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// Frozen test manifest
// ---------------------------------------------------------------------------

export interface FrozenTestManifest {
  hash: string;
  count: number;
  ids: string[];
  frozenAt: string;
}

export async function writeFrozenTestManifest(
  ids: readonly string[],
): Promise<FrozenTestManifest> {
  const sorted = [...new Set(ids)].sort();
  const manifest: FrozenTestManifest = {
    hash: computeSplitHash(sorted),
    count: sorted.length,
    ids: sorted,
    frozenAt: new Date().toISOString(),
  };
  await mkdir(RUNS_DIR, { recursive: true });
  await writeFile(
    FROZEN_TEST_MANIFEST_PATH,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return manifest;
}

export async function readFrozenTestManifest(): Promise<FrozenTestManifest | undefined> {
  if (!existsSync(FROZEN_TEST_MANIFEST_PATH)) return undefined;
  const raw = await readFile(FROZEN_TEST_MANIFEST_PATH, "utf8");
  const parsed = JSON.parse(raw) as Partial<FrozenTestManifest>;
  if (!Array.isArray(parsed.ids) || typeof parsed.hash !== "string") {
    throw new Error(`malformed frozen test manifest at ${FROZEN_TEST_MANIFEST_PATH}`);
  }
  const expected = computeSplitHash(parsed.ids);
  if (expected !== parsed.hash) {
    throw new Error("frozen test manifest hash mismatch — manifest was tampered with");
  }
  return {
    hash: parsed.hash,
    count: parsed.ids.length,
    ids: parsed.ids,
    frozenAt: parsed.frozenAt ?? "unknown",
  };
}

// ---------------------------------------------------------------------------
// Wave artifacts, ledger & paired comparison
// ---------------------------------------------------------------------------

export interface PairedOutcome {
  id: string;
  before: 0 | 1;
  after: 0 | 1;
  hard: boolean;
}

/** Build exact paired pass/fail vectors for ids present in both waves. */
export function buildPairedOutcomes(
  previous: readonly QueryEvaluation[],
  current: readonly QueryEvaluation[],
): PairedOutcome[] {
  const currentById = new Map(current.map((q) => [q.id, q]));
  const pairs: PairedOutcome[] = [];
  for (const before of previous) {
    const after = currentById.get(before.id);
    if (!after) continue;
    pairs.push({
      id: before.id,
      before: before.passed ? 1 : 0,
      after: after.passed ? 1 : 0,
      hard: Boolean(before.hard || after.hard),
    });
  }
  return pairs;
}

interface ComparePayload {
  n?: number;
  fixed?: number;
  broken?: number;
  hard_broken_ids?: string[];
  sign_test_p?: number;
  ci_95_delta?: [number, number];
  verdict?: string;
}

export interface WaveOutcomeFile {
  waveId: string;
  split: SplitName;
  mode: RunMode;
  timestamp: string;
  gitHead: string;
  compositeScore: number;
  hardGatesPassed: boolean;
  frozenTestManifestHash: string;
  queries: QueryEvaluation[];
}

export function sanitizeWaveId(waveId: string): string {
  const cleaned = waveId.trim().replace(/[^A-Za-z0-9._-]+/g, "-");
  return cleaned.length > 0 ? cleaned : "wave";
}

export function waveOutcomePath(waveId: string, split: SplitName): string {
  return join(RUNS_DIR, `bench-${sanitizeWaveId(waveId)}-${split}.json`);
}

export function gitHead(): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const head = result.stdout?.trim();
  return result.status === 0 && head ? head : "unknown";
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  if (!existsSync(path)) return undefined;
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw) as T;
}

export async function readLedger(): Promise<WaveReport[]> {
  const parsed = await readJsonFile<WaveReport[] | { waves?: WaveReport[] }>(LEDGER_PATH);
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.waves)) return parsed.waves;
  throw new Error(`malformed wave ledger at ${LEDGER_PATH}`);
}

/**
 * Per-wave item cap recorded alongside the ledger row. `undefined` means the
 * wave ran the full split, so a `--limit 25` live wave can never be paired with
 * a full `n=498` local wave.
 */
export type WaveLimit = number | undefined;

export function waveLimitPerPillar(wave: WaveReport): WaveLimit {
  const raw = (wave as WaveReport & { limitPerPillar?: unknown }).limitPerPillar;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/**
 * Most recent recorded wave with the same mode + split + item cap, excluding the
 * current wave id. Paired deltas additionally require an identical query-id set
 * (checked when the previous outcomes are loaded).
 */
export function findPreviousWave(
  waves: readonly WaveReport[],
  mode: RunMode,
  split: SplitName,
  currentWaveId: string,
  limitPerPillar?: WaveLimit,
): WaveReport | undefined {
  let previous: WaveReport | undefined;
  for (const wave of waves) {
    if (wave.mode !== mode || wave.split !== split) continue;
    if (wave.waveId === currentWaveId) continue;
    if (waveLimitPerPillar(wave) !== limitPerPillar) continue;
    previous = wave;
  }
  return previous;
}

async function compareAgainstPrevious(
  current: WaveReport,
  currentQueries: readonly QueryEvaluation[],
  previous: WaveReport,
): Promise<WaveReport["deltaFromPrevious"] | undefined> {
  const previousPath = waveOutcomePath(previous.waveId, previous.split);
  const previousFile = await readJsonFile<WaveOutcomeFile>(previousPath);
  if (!previousFile) {
    process.stderr.write(
      `warn: previous per-query outcomes missing at ${previousPath}; skipping paired comparison\n`,
    );
    return undefined;
  }

  // Paired deltas require the EXACT same query population: a capped live wave
  // (`--limit 25`) must never be compared against a full local wave, and two
  // caps that sample different prefixes must never be paired either.
  const previousIds = new Set(previousFile.queries.map((q) => q.id));
  const currentIds = new Set(currentQueries.map((q) => q.id));
  const sameQuerySet =
    previousIds.size === currentIds.size && [...currentIds].every((id) => previousIds.has(id));
  if (!sameQuerySet) {
    process.stderr.write(
      `warn: previous wave ${previous.waveId} has a different query id set; ` +
        "skipping paired comparison\n",
    );
    return undefined;
  }

  const pairs = buildPairedOutcomes(previousFile.queries, currentQueries);
  if (pairs.length === 0) {
    process.stderr.write(
      "warn: no shared query ids with the previous wave; skipping paired comparison\n",
    );
    return undefined;
  }

  await mkdir(RUNS_DIR, { recursive: true });
  const compareInput = join(
    RUNS_DIR,
    `bench-compare-${sanitizeWaveId(current.waveId)}-${current.split}.json`,
  );
  await writeFile(compareInput, `${JSON.stringify(pairs, null, 2)}\n`, "utf8");

  const result = spawnSync(
    "python3",
    [COMPARE_CLI_PATH, "compare", "--input", compareInput, "--seed", "42", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const stdout = result.stdout?.trim() ?? "";
  if (!stdout) {
    throw new Error(
      `evals/cli.py compare produced no output: ${result.stderr?.trim() ?? "unknown error"}`,
    );
  }
  const payload = JSON.parse(stdout) as ComparePayload;

  const deltaPoints = Number((current.compositeScore - previous.compositeScore).toFixed(3));
  const ci = payload.ci_95_delta ?? [0, 0];
  return {
    previousWaveId: previous.waveId,
    deltaPoints,
    ci95Delta: [
      Number(((ci[0] ?? 0) * 100).toFixed(3)),
      Number(((ci[1] ?? 0) * 100).toFixed(3)),
    ],
    signTestP: payload.sign_test_p ?? 1,
    fixed: payload.fixed ?? 0,
    broken: payload.broken ?? 0,
    hardRegressions: payload.hard_broken_ids?.length ?? 0,
    verdict: payload.verdict ?? "inconclusive",
    convergedSub1Pct:
      Math.abs(deltaPoints) < CONVERGENCE_THRESHOLD_POINTS && deltaPoints >= 0,
  };
}

function pillarSnapshot(
  result: PillarResult,
): Omit<PillarResult, "queries"> {
  const { queries: _queries, ...rest } = result;
  return rest;
}

/** Keeps the item cap visible in the human label (and never duplicates it). */
export function labelWithLimit(label: string, limitPerPillar?: WaveLimit): string {
  if (limitPerPillar === undefined) return label;
  const suffix = `[limit=${limitPerPillar}]`;
  if (label.includes(suffix)) return label;
  return label.length > 0 ? `${label} ${suffix}` : suffix;
}

function buildWaveReport(
  options: RunnerCliOptions,
  mode: RunMode,
  run: SplitRun,
  frozenTestManifestHash: string,
): WaveReport {
  const pillars = Object.fromEntries(
    run.results.map((result) => [result.pillar, pillarSnapshot(result)]),
  ) as Record<PillarId, Omit<PillarResult, "queries">>;
  const wave: WaveReport & { limitPerPillar?: number } = {
    waveId: options.waveId,
    label: labelWithLimit(options.label, options.limitPerPillar),
    timestamp: new Date().toISOString(),
    gitHead: gitHead(),
    mode,
    split: run.split,
    compositeScore: run.compositeScore,
    hardGatesPassed: run.hardGates.passed,
    frozenTestManifestHash,
    pillars,
    wallClockMs: run.wallClockMs,
  };
  if (options.limitPerPillar !== undefined) wave.limitPerPillar = options.limitPerPillar;
  return wave;
}

/** Queries live outside the ledger to keep git small; comparisons read these files. */
async function writeWaveOutcomes(
  mode: RunMode,
  wave: WaveReport,
  queries: readonly QueryEvaluation[],
): Promise<string> {
  const path = waveOutcomePath(wave.waveId, wave.split);
  const payload: WaveOutcomeFile = {
    waveId: wave.waveId,
    split: wave.split,
    mode,
    timestamp: wave.timestamp,
    gitHead: wave.gitHead,
    compositeScore: wave.compositeScore,
    hardGatesPassed: wave.hardGatesPassed,
    frozenTestManifestHash: wave.frozenTestManifestHash,
    queries: [...queries],
  };
  await mkdir(RUNS_DIR, { recursive: true });
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return path;
}

async function appendWaveToLedger(wave: WaveReport): Promise<void> {
  const waves = await readLedger();
  waves.push(wave);
  await mkdir(RESULTS_DIR, { recursive: true });
  await writeFile(
    LEDGER_PATH,
    `${JSON.stringify({ schemaVersion: 1, waves }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(REPORT_PATH, renderWaveReport(waves), "utf8");
}

// ---------------------------------------------------------------------------
// Markdown wave-progression leaderboard
// ---------------------------------------------------------------------------

function formatScore(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "—" : value.toFixed(3);
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderWaveReport(
  waves: readonly WaveReport[],
  generatedAt: string = new Date().toISOString(),
): string {
  const lines: string[] = [];
  lines.push("# Cortex Benchmark — Wave Progression");
  lines.push("");
  lines.push(
    "Composite score `S = 100 * Σ weightᵢ · scoreᵢ` over all six pillars " +
      "(P1 0.22, P2 0.14, P3 0.18, P4 0.20, P5 0.11, P6 0.15).",
  );
  lines.push("");
  lines.push(
    "**Stopping rule:** converge when `|ΔS| < 0.3` percentage points, " +
      "`ΔS ≥ 0`, and there are zero hard regressions " +
      "(forbidden hits = 0, cross-tenant leaks = 0, audit chains valid).",
  );
  lines.push("");
  lines.push(
    `Hard gates: \`forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid\`. ` +
      `Paired Δ / 95% CI come from \`python3 evals/cli.py compare --seed 42 --json\` ` +
      `over each wave's per-query pass/fail vectors (Δ in score points, CI in points).`,
  );
  lines.push("");
  lines.push(`Generated: ${generatedAt}`);
  lines.push("");

  if (waves.length === 0) {
    lines.push("_No waves recorded yet._");
    lines.push("");
    return `${lines.join("\n")}`;
  }

  const header = [
    "Wave",
    "Label",
    "Split",
    "Mode",
    "P1",
    "P2",
    "P3",
    "P4",
    "P5",
    "P6",
    "S",
    "Hard gates",
    "Δ",
    "95% CI",
    "Verdict",
    "Converged",
  ];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);

  for (const wave of waves) {
    const delta = wave.deltaFromPrevious;
    const ci = delta ? `[${delta.ci95Delta[0].toFixed(2)}, ${delta.ci95Delta[1].toFixed(2)}]` : "—";
    const deltaCell = delta
      ? `${delta.deltaPoints >= 0 ? "+" : ""}${delta.deltaPoints.toFixed(2)}`
      : "—";
    const convergence = delta
      ? delta.convergedSub1Pct
        ? "✅ converged"
        : "❌ open"
      : "—";
    const row = [
      wave.waveId,
      escapeCell(wave.label || "—"),
      wave.split,
      wave.mode,
      ...PILLAR_ORDER.map((pillar) => formatScore(wave.pillars[pillar]?.score)),
      wave.compositeScore.toFixed(2),
      wave.hardGatesPassed ? "✅ pass" : "❌ fail",
      deltaCell,
      ci,
      delta?.verdict ?? "baseline",
      convergence,
    ];
    lines.push(`| ${row.join(" | ")} |`);
  }

  const testWaves = waves.filter((wave) => wave.split === "test");
  if (testWaves.length > 0) {
    lines.push("");
    lines.push("## Frozen test manifests (SHA-256 over sorted test query ids)");
    lines.push("");
    lines.push("| Wave | Mode | Manifest hash |");
    lines.push("| --- | --- | --- |");
    for (const wave of testWaves) {
      lines.push(`| ${wave.waveId} | ${wave.mode} | \`${wave.frozenTestManifestHash}\` |`);
    }
  }

  lines.push("");
  lines.push(
    "Per-query outcomes for paired comparisons live in `.cortex/runs/` (gitignored). " +
      "`--dev-errors` prints axial failure modes for the DEV split only; the frozen " +
      "test split never leaks per-item failure hints.",
  );
  lines.push("");
  return `${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------
// DEV-only error analysis
// ---------------------------------------------------------------------------

export function devErrorAnalysis(queries: readonly QueryEvaluation[], topN = 10): string {
  const failures = queries.filter((q) => !q.passed);
  const byMode = new Map<string, number>();
  for (const query of failures) {
    const mode = query.failureMode?.trim() || "unspecified";
    byMode.set(mode, (byMode.get(mode) ?? 0) + 1);
  }
  const modes = [...byMode.entries()].sort((a, b) => b[1] - a[1]);
  const worst = [...failures]
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
    .slice(0, topN);

  const lines: string[] = [];
  lines.push(`DEV axial failure modes (${failures.length}/${queries.length} failed):`);
  if (modes.length === 0) lines.push("  (none)");
  for (const [mode, count] of modes) lines.push(`  ${count.toString().padStart(3)} × ${mode}`);
  lines.push("");
  lines.push(`Worst DEV queries (top ${worst.length} by ascending score):`);
  if (worst.length === 0) lines.push("  (none)");
  for (const query of worst) {
    lines.push(
      `  ${query.id} | score=${query.score.toFixed(3)} | ${query.failureMode ?? "unspecified"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Summary printing
// ---------------------------------------------------------------------------

function printSummary(run: SplitRun): void {
  const out: string[] = [];
  out.push(`\n[${run.split}] composite S = ${run.compositeScore.toFixed(2)} / 100`);
  out.push(
    `[${run.split}] hard gates: ${run.hardGates.passed ? "PASS" : "FAIL"} ` +
      `(forbiddenHits=${run.hardGates.forbiddenHits}, ` +
      `crossTenantLeaks=${run.hardGates.crossTenantLeaks}, ` +
      `auditValid=${run.hardGates.auditValid})`,
  );
  for (const pillar of run.results) {
    out.push(
      `  ${pillar.pillar.padEnd(16)} score=${pillar.score.toFixed(3)} ` +
        `pass=${(pillar.passRate * 100).toFixed(1)}% n=${pillar.count} ` +
        `p50=${pillar.p50Ms}ms p95=${pillar.p95Ms}ms`,
    );
  }
  out.push(`[${run.split}] wall clock: ${(run.wallClockMs / 1000).toFixed(2)}s`);
  process.stdout.write(`${out.join("\n")}\n`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function runBenchmarkCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const options = parseRunnerArgs(argv, env);
  const live = options.live ? loadLiveConfig(env, options.cognitive === true) : undefined;
  if (options.cognitive && !live) {
    process.stderr.write("warn: --cognitive has no effect without --live\n");
  }
  const mode: RunMode = live ? "live-4model" : "local";
  const splits: SplitName[] = options.split === "both" ? ["dev", "test"] : [options.split];

  process.stdout.write(
    `Cortex bench | wave=${options.waveId} split=${options.split} mode=${mode}` +
      `${options.limitPerPillar ? ` limit=${options.limitPerPillar}` : ""}` +
      `${live ? ` cognition=${live.cognitive ? "on" : "off"}` : ""}` +
      `${options.record ? " record" : ""}\n`,
  );
  process.stdout.write(`cache: ${options.cacheDir}\n`);

  await ensureDatasets(options.cacheDir);

  const runs = new Map<SplitName, SplitRun>();
  for (const split of splits) {
    runs.set(split, await runSplit(options, split, live));
    printSummary(runs.get(split)!);
  }

  // Disjointness + frozen test manifest.
  const devIds = runs.get("dev")?.queries.map((q) => q.id) ?? [];
  const testIds = runs.get("test")?.queries.map((q) => q.id) ?? [];
  let manifest: FrozenTestManifest;
  if (runs.has("test")) {
    const existing = await readFrozenTestManifest();
    if (options.limitPerPillar !== undefined && existing) {
      // A capped run is a prefix subset: never shrink the frozen test manifest.
      const outside = testIds.filter((id) => !existing.ids.includes(id));
      if (outside.length > 0) {
        throw new Error(
          `limited test run produced ${outside.length} id(s) outside the frozen manifest`,
        );
      }
      assertDisjointQueryIds(devIds, existing.ids);
      manifest = existing;
    } else {
      const report = assertDisjointQueryIds(devIds, testIds);
      if (existing && existing.hash !== report.frozenTestManifestHash) {
        process.stderr.write(
          "warn: frozen test query set changed; recording the new manifest hash\n",
        );
      }
      manifest = await writeFrozenTestManifest(testIds);
      if (manifest.hash !== report.frozenTestManifestHash) {
        throw new Error("frozen test manifest hash drifted within a single run");
      }
      if (options.limitPerPillar !== undefined) {
        process.stderr.write(
          "warn: provisional frozen manifest written from a capped (--limit) test run\n",
        );
      }
    }
  } else {
    const existing = await readFrozenTestManifest();
    if (!existing) {
      throw new Error(
        "dev-only run needs a frozen test manifest; run `--split test` once first " +
          "so `.cortex/runs/bench-frozen-test-manifest.json` exists",
      );
    }
    assertDisjointQueryIds(devIds, existing.ids);
    manifest = existing;
  }
  process.stdout.write(
    `disjointness: dev=${devIds.length} test=${manifest.count} shared=0 ` +
      `frozenTestManifestHash=${manifest.hash}\n`,
  );

  if (options.devErrors && !runs.has("dev")) {
    runs.set("dev", await runSplit(options, "dev", live));
  }

  const waves: WaveReport[] = [];
  for (const split of splits) {
    const run = runs.get(split)!;
    const wave = buildWaveReport(options, mode, run, manifest.hash);
    if (options.record) {
      const ledger = await readLedger();
      const previous = findPreviousWave(
        ledger,
        mode,
        split,
        wave.waveId,
        options.limitPerPillar,
      );
      if (previous) {
        const delta = await compareAgainstPrevious(wave, run.queries, previous);
        if (delta) wave.deltaFromPrevious = delta;
      }
      await writeWaveOutcomes(mode, wave, run.queries);
      await appendWaveToLedger(wave);
      process.stdout.write(
        `recorded ${wave.waveId} (${split}) in ${LEDGER_PATH}; report: ${REPORT_PATH}\n`,
      );
    }
    waves.push(wave);
  }

  if (options.devErrors) {
    const dev = runs.get("dev")!;
    process.stdout.write(`\n${devErrorAnalysis(dev.queries)}`);
  }

  if (!options.record) {
    process.stdout.write(
      "\n(not recorded — pass --record to append the ledger and regenerate waves-report.md)\n",
    );
  }

  return 0;
}

if (import.meta.main) {
  runBenchmarkCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`error: ${message}\n`);
      process.exitCode = 1;
    });
}
