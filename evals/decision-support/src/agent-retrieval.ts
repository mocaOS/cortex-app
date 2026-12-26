#!/usr/bin/env bun
/**
 * Wave 56 — thin agent-retrieval evaluation driver (Spec 24 §3, Plan §5).
 *
 * CLI contract used by check56..check62:
 *   bun --no-env-file run evals/decision-support/src/agent-retrieval.ts \
 *     --phase <baseline|targets|handoff|ranking|paths|efficiency|qualification> \
 *     --base <dir> --out <dir>
 *
 * The driver is deliberately a thin orchestration layer over the frozen Wave 56
 * modules (p56-controls, p56-stats, p56-meter, p56-protocol, route-parity-probe)
 * and existing evaluation suites. It writes a versioned
 * `cortex/agent-retrieval-report@1` report atomically to `<out>/report.json`
 * plus `<out>/summary.md`, and keeps `measurementPass` (controls valid,
 * evaluator discriminated, zero broken measurements) separate from
 * `productPass` (spec targets). The baseline phase exits 0 whenever
 * measurementPass is true even though B0 is expected to fail product targets.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";
import {
  buildReplayKitManifest,
  computeReplayKitDigest,
  renderPublicSafeScorecardMarkdown,
  scanForPublicLeaks,
  validateScorecard,
  SPEC24_ROW_IDS,
} from "../../reproduce/src/p62-replay-kit.ts";
import {
  runQualificationVerifierControls,
} from "../../reproduce/src/qualification-controls.ts";
import {
  buildSpec24ScorecardReadiness,
} from "../../reproduce/src/qualification-readiness.ts";
import {
  EXPANDED_TEST_QUERY_IDS,
} from "../../abstention-bench/src/expanded-corpus.ts";
import {
  evaluateAbstentionThreshold,
  runExpandedCalibrationBenchmark,
  type ThresholdEvaluation,
} from "../../abstention-bench/src/calibration.ts";
import { runExternalBench } from "../../external-bench/src/runner.ts";
import {
  EXTERNAL_PROTOCOL_SCHEMA,
  P56_SUITE_CONTRACTS,
  P56_SUPPORTED_SUITE_IDS,
  describeExternalProtocol,
  expectedCacheFilePaths,
  getP56SuiteContract,
  verifyArmRuntimeIdentity,
  type P56ExternalSuiteId,
} from "../../external-bench/src/p56-protocol.ts";
import { runGraphQualityBenchmark } from "../../graph-quality/src/runner.ts";
import { extractCodeGraph } from "../../../packages/parsers/src/code-graph.ts";
import { projectCodeGraphToRows } from "../../../packages/parsers/src/p60-symbol-projection.ts";
import { buildProjectedCodeGraphSource } from "../../../packages/feeders/src/code-projection.ts";
import {
  type MeterTask,
  aggregateSerializedContexts,
  measureSerializedContext,
  summarizeResourceMeter,
  type MeterTaskOutcome,
  type ResourceMeterReport,
  type SerializedContextReport,
} from "../../ops-scale-bench/src/p56-meter.ts";
import {
  BASELINE_RETRIEVER_KINDS,
  BASELINE_TOKEN_BUDGETS,
  allOracleControlsSatisfied,
  countSerializedTokens,
  gradeAgentFirstAction,
  retrieveBaseline,
  runOracleDiscriminationControls,
  type AgentContextEntry,
  type AgentEvidenceSpan,
  type AgentFirstActionLabel,
  type AgentFirstActionProposal,
  type BaselineRetrieverKind,
  type BaselineTokenBudget,
  type CorpusDocument,
  type OracleControlResult,
} from "./p56-controls.ts";
import {
  P56_STATS_MIN_RESAMPLES,
  P56_STATS_SEED,
  pairedClusterBootstrap,
  wilsonRate,
  type PairedClusterBootstrapResult,
} from "./p56-stats.ts";
import {
  AGENT_RETRIEVAL_DEV_VERSION,
  AGENT_RETRIEVAL_FAMILIES,
  EXPECTED_TASK_COUNT,
  TASKS_VERSION,
  inputs as AGENT_TASK_INPUTS,
  labels as AGENT_TASK_LABELS,
  scenarioClusters,
} from "../fixtures/agent-retrieval-dev/index.ts";
import type {
  AgentTaskFamily,
  AgentTaskInput,
} from "../fixtures/agent-retrieval-dev/inputs.ts";
import type { AgentTaskLabel } from "../fixtures/agent-retrieval-dev/labels.ts";
import {
  ROUTE_PARITY_PROBE_SCHEMA,
  runRouteParityProbe,
  type ProbeReport,
  type RunRouteParityProbeOptions,
} from "../../../scripts/release/route-parity-probe.ts";
import {
  evaluatePrimaryAgentRepoScale,
  resultsJsonPayload,
  type PrimaryAgentRepoScaleResult,
} from "./primary-agent-repo-scale.ts";

export const AGENT_RETRIEVAL_REPORT_SCHEMA = "cortex/agent-retrieval-report@1";
export const AGENT_RETRIEVAL_DRIVER_VERSION = "agent-retrieval-driver@1";
export const AGENT_RETRIEVAL_PHASES = [
  "baseline",
  "targets",
  "handoff",
  "ranking",
  "paths",
  "efficiency",
  "qualification",
] as const;
export type AgentRetrievalPhase = (typeof AGENT_RETRIEVAL_PHASES)[number];

export const CONTROL_ARMS = BASELINE_RETRIEVER_KINDS;
export const ORDINARY_ARM = "cortex_ordinary" as const;
export const ALL_DEV_ARMS = [...CONTROL_ARMS, ORDINARY_ARM] as const;
export type DevArm = (typeof ALL_DEV_ARMS)[number];

export class AgentRetrievalUsageError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentRetrievalUsageError";
    this.code = code;
  }
}

export class AgentRetrievalResolutionError extends AgentRetrievalUsageError {
  constructor(message: string) {
    super("identical_resolution", message);
    this.name = "AgentRetrievalResolutionError";
  }
}

export const AGENT_RETRIEVAL_USAGE = [
  "Usage: bun --no-env-file run evals/decision-support/src/agent-retrieval.ts --phase <phase> --base <dir> --out <dir>",
  "",
  "Phases: baseline, targets, handoff, ranking, paths, efficiency, qualification",
  "",
  "  --phase <phase>  Evaluation phase to execute",
  "  --base <dir>     Frozen B0 snapshot directory",
  "  --out <dir>      Output directory for report.json and summary.md",
  "  --help           Show this help",
].join("\n");

export interface ParsedAgentRetrievalArgs {
  phase: AgentRetrievalPhase;
  baseRoot: string;
  outDir: string;
  help: boolean;
}

function takeValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inline: string | undefined,
): { value: string; next: number } {
  if (inline !== undefined) {
    if (inline.trim().length === 0) {
      throw new AgentRetrievalUsageError("missing_value", `${flag} requires a non-empty value`);
    }
    return { value: inline, next: index };
  }
  const nextValue = argv[index + 1];
  if (nextValue === undefined || nextValue.trim().length === 0 || nextValue.startsWith("--")) {
    throw new AgentRetrievalUsageError("missing_value", `${flag} requires a value`);
  }
  return { value: nextValue, next: index + 1 };
}

export function parseAgentRetrievalCliArgs(
  argv: readonly string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
): ParsedAgentRetrievalArgs {
  let phaseRaw: string | undefined;
  let baseRaw: string | undefined;
  let outRaw: string | undefined;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 2 ? token.slice(0, eq) : token;
    const inline = eq > 2 ? token.slice(eq + 1) : undefined;
    if (flag === "--help" || flag === "-h") {
      if (inline !== undefined) {
        throw new AgentRetrievalUsageError("invalid_flag", `${flag} does not take a value`);
      }
      help = true;
      continue;
    }
    if (flag === "--phase") {
      const taken = takeValue(argv, index, flag, inline);
      if (phaseRaw !== undefined) {
        throw new AgentRetrievalUsageError("duplicate_flag", "--phase may be supplied only once");
      }
      phaseRaw = taken.value.trim();
      index = taken.next;
      continue;
    }
    if (flag === "--base") {
      const taken = takeValue(argv, index, flag, inline);
      if (baseRaw !== undefined) {
        throw new AgentRetrievalUsageError("duplicate_flag", "--base may be supplied only once");
      }
      baseRaw = taken.value.trim();
      index = taken.next;
      continue;
    }
    if (flag === "--out") {
      const taken = takeValue(argv, index, flag, inline);
      if (outRaw !== undefined) {
        throw new AgentRetrievalUsageError("duplicate_flag", "--out may be supplied only once");
      }
      outRaw = taken.value.trim();
      index = taken.next;
      continue;
    }
    throw new AgentRetrievalUsageError("unknown_flag", `unknown flag: ${token}`);
  }
  if (help) {
    return { phase: "baseline", baseRoot: "", outDir: "", help: true };
  }
  if (phaseRaw === undefined) {
    throw new AgentRetrievalUsageError("missing_phase", "--phase is required");
  }
  if (!(AGENT_RETRIEVAL_PHASES as readonly string[]).includes(phaseRaw)) {
    throw new AgentRetrievalUsageError(
      "unknown_phase",
      `unknown --phase "${phaseRaw}"; expected one of ${AGENT_RETRIEVAL_PHASES.join(", ")}`,
    );
  }
  if (baseRaw === undefined) {
    throw new AgentRetrievalUsageError("missing_base", "--base <dir> is required");
  }
  if (outRaw === undefined) {
    throw new AgentRetrievalUsageError("missing_out", "--out <dir> is required");
  }
  return {
    phase: phaseRaw as AgentRetrievalPhase,
    baseRoot: resolve(cwd, baseRaw),
    outDir: resolve(cwd, outRaw),
    help: false,
  };
}

/* ----------------------------------------------------------------- digests */

const TREE_DIGEST_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".cortex",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "__pycache__",
  ".venv",
  ".cache",
  "tmp",
]);

export interface RootDigest {
  root: string;
  resolvedRoot: string;
  treeDigest: string;
  packageDigest: string;
  lockDigest: string;
  gitCommit: string | null;
  fileCount: number;
  bytes: number;
}

function sha256Bytes(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function gitCommitFor(root: string): string | null {
  try {
    const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status === 0) {
      const value = (result.stdout ?? "").trim();
      if (/^[0-9a-f]{40}$/u.test(value)) return value;
    }
  } catch {
    // non-git snapshots are valid base roots
  }
  return null;
}

export function computeTreeDigest(root: string): RootDigest {
  const abs = resolve(root);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new AgentRetrievalUsageError("invalid_base", `directory not found: ${abs}`);
  }
  const resolvedRoot = realpathSync(abs);
  const treeHash = createHash("sha256");
  let fileCount = 0;
  let bytes = 0;
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (TREE_DIGEST_SKIP_DIRS.has(entry.name)) continue;
        walk(full, rel);
        continue;
      }
      if (entry.isSymbolicLink()) {
        let target = "";
        try {
          target = readlinkSync(full);
        } catch {
          target = "unreadable";
        }
        treeHash.update(`L:${rel}:${target}\n`);
        fileCount += 1;
        continue;
      }
      if (!entry.isFile()) continue;
      const content = readFileSync(full);
      treeHash.update(`F:${rel}:${sha256Bytes(content)}\n`);
      fileCount += 1;
      bytes += content.length;
    }
  };
  walk(abs, "");
  const packagePath = join(abs, "package.json");
  const lockPath = join(abs, "bun.lock");
  return {
    root: abs,
    resolvedRoot,
    treeDigest: treeHash.digest("hex"),
    packageDigest: existsSync(packagePath) ? sha256Bytes(readFileSync(packagePath)) : sha256Bytes("missing"),
    lockDigest: existsSync(lockPath) ? sha256Bytes(readFileSync(lockPath)) : sha256Bytes("missing"),
    gitCommit: gitCommitFor(abs),
    fileCount,
    bytes,
  };
}

export interface ResolvedRoots {
  baseRoot: string;
  candidateRoot: string;
  baseReal: string;
  candidateReal: string;
  identicalResolution: boolean;
}

export function resolvePhaseRoots(
  phase: AgentRetrievalPhase,
  baseRoot: string,
  candidateRoot: string,
): ResolvedRoots {
  const baseAbs = resolve(baseRoot);
  const candidateAbs = resolve(candidateRoot);
  if (!existsSync(baseAbs) || !statSync(baseAbs).isDirectory()) {
    throw new AgentRetrievalUsageError("invalid_base", `--base directory not found: ${baseAbs}`);
  }
  if (!existsSync(candidateAbs) || !statSync(candidateAbs).isDirectory()) {
    throw new AgentRetrievalUsageError(
      "invalid_candidate",
      `candidate directory not found: ${candidateAbs}`,
    );
  }
  const baseReal = realpathSync(baseAbs);
  const candidateReal = realpathSync(candidateAbs);
  const identicalResolution = baseReal === candidateReal;
  if (phase !== "baseline" && identicalResolution) {
    throw new AgentRetrievalResolutionError(
      `identical base/candidate module resolution: ${baseReal}; use distinct --base snapshot for phase ${phase}`,
    );
  }
  return {
    baseRoot: baseAbs,
    candidateRoot: candidateAbs,
    baseReal,
    candidateReal,
    identicalResolution,
  };
}

export function driverRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function bunBinary(): string {
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun !== undefined) return process.execPath;
  return "bun";
}

function writeAtomicText(targetPath: string, text: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, targetPath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function countStrings(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function percentileValue(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1) return sorted[0] ?? null;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  if (lower === upper) return low;
  return low + (high - low) * (rank - lower);
}

/* ------------------------------------------------------------- phase checks */

export interface PhaseCheck {
  id: string;
  kind: "measurement" | "product" | "unmeasured";
  status: "pass" | "fail" | "unmeasured";
  detail?: string;
}

function check(
  id: string,
  kind: "measurement" | "product" | "unmeasured",
  pass: boolean | null,
  detail?: string,
): PhaseCheck {
  return {
    id,
    kind,
    status: pass === null ? "unmeasured" : pass ? "pass" : "fail",
    ...(detail !== undefined ? { detail } : {}),
  };
}

export interface AgentRetrievalReport {
  schema: typeof AGENT_RETRIEVAL_REPORT_SCHEMA;
  driver: {
    version: string;
    phase: AgentRetrievalPhase;
    argv: string[];
    generatedAt: string;
  };
  base: RootDigest;
  candidate: RootDigest;
  digests: {
    baseTree: string;
    candidateTree: string;
    basePackage: string;
    candidatePackage: string;
    baseLock: string;
    candidateLock: string;
    identicalResolution: boolean;
    treesIdentical: boolean;
    packagesIdentical: boolean;
  };
  measurementPass: boolean;
  productPass: boolean;
  verdict: {
    measurement: "pass" | "fail";
    product: "pass" | "fail";
    reasons: string[];
  };
  checks: PhaseCheck[];
  unmeasured: PhaseCheck[];
  phase: AgentRetrievalPhase;
  data: Record<string, unknown>;
  outDir: string;
  reportPath: string;
  summaryPath: string;
  [key: string]: unknown;
}

/* ----------------------------------------------------------- route parity */

export interface ProbeSummary {
  schema: typeof ROUTE_PARITY_PROBE_SCHEMA;
  probeId: string;
  generatedAt: string;
  measurementValid: boolean;
  ok: boolean;
  contentFree: boolean;
  contentFreeValidation: ProbeReport["contentFreeValidation"];
  settings: ProbeReport["settings"];
  controls: {
    positivePass: boolean;
    negativePassed: boolean;
    negativeChecks: ProbeReport["controls"]["negative"]["checks"];
  };
  diagnostics: ProbeReport["diagnostics"];
  diagnosticCodes: Record<string, number>;
  failedCheckIds: string[];
  checkCount: number;
  targets: ProbeReport["targets"];
  writes: ProbeReport["writes"];
  recall: ProbeReport["recall"];
  visibility: ProbeReport["visibility"];
  raw: ProbeReport;
}

export function summarizeProbeReport(report: ProbeReport): ProbeSummary {
  const diagnosticCodes = countStrings(report.diagnostics.map((entry) => entry.code));
  const failedCheckIds = report.checks.filter((entry) => !entry.pass).map((entry) => entry.id);
  return {
    schema: report.schema,
    probeId: report.probeId,
    generatedAt: report.generatedAt,
    measurementValid: report.measurementValid,
    ok: report.ok,
    contentFree: report.contentFree,
    contentFreeValidation: report.contentFreeValidation,
    settings: report.settings,
    controls: {
      positivePass: report.controls.positive.pass,
      negativePassed: report.controls.negative.passed,
      negativeChecks: report.controls.negative.checks,
    },
    diagnostics: report.diagnostics,
    diagnosticCodes,
    failedCheckIds,
    checkCount: report.checks.length,
    targets: report.targets,
    writes: report.writes,
    recall: report.recall,
    visibility: report.visibility,
    raw: report,
  };
}

function routeProbeOptionsForRoot(
  request: RunRouteParityProbeOptions | undefined,
  target: "candidate" | "base",
  root: string,
): RunRouteParityProbeOptions {
  const options: RunRouteParityProbeOptions = { ...(request ?? {}) };
  const hasCli = existsSync(join(root, "packages", "cli", "src", "bin.ts"));
  const hasMcp = existsSync(join(root, "packages", "mcp", "src", "cli.ts"));
  if (target === "base" || root !== driverRepoRoot()) {
    if (hasCli && options.cli === undefined) {
      options.cli = {
        command: bunBinary(),
        args: [join(root, "packages", "cli", "src", "bin.ts")],
      };
    }
    if (hasMcp && options.mcp === undefined) {
      options.mcp = {
        command: bunBinary(),
        args: [join(root, "packages", "mcp", "src", "cli.ts")],
      };
    }
  }
  if (options.tmpRoot === undefined) options.tmpRoot = "/tmp/opencode";
  if (options.timeoutMs === undefined) options.timeoutMs = 90_000;
  return options;
}

function compareProbeDiagnostics(
  candidate: ProbeSummary | null,
  base: ProbeSummary | null,
): Record<string, unknown> {
  if (candidate === null) {
    return { baseAvailable: base !== null, candidateAvailable: false };
  }
  if (base === null) return { baseAvailable: false, candidateAvailable: true };
  const candidateCodes = Object.keys(candidate.diagnosticCodes).sort();
  const baseCodes = Object.keys(base.diagnosticCodes).sort();
  return {
    baseAvailable: true,
    candidateDiagnosticCodes: candidate.diagnosticCodes,
    baseDiagnosticCodes: base.diagnosticCodes,
    sharedDiagnosticCodes: candidateCodes.filter((code) => baseCodes.includes(code)),
    newDiagnosticCodes: candidateCodes.filter((code) => !baseCodes.includes(code)),
    resolvedDiagnosticCodes: baseCodes.filter((code) => !candidateCodes.includes(code)),
    candidateCheckCount: candidate.checkCount,
    baseCheckCount: base.checkCount,
    candidateFailedCheckIds: candidate.failedCheckIds,
    baseFailedCheckIds: base.failedCheckIds,
  };
}

/* ------------------------------------------------------------- external */

export interface ExternalSuiteAvailability {
  suiteId: P56ExternalSuiteId;
  status: "available" | "unmeasured";
  cacheEntry: string;
  expectedPaths: string[];
  missingPaths: string[];
  reason: string | null;
}

export interface ExternalAvailabilityReport {
  cacheDir: string;
  suites: ExternalSuiteAvailability[];
  available: string[];
  unmeasured: string[];
  protocolIntegrity: {
    pass: boolean;
    checks: Array<{ id: string; pass: boolean; detail?: string }>;
    described: Record<string, unknown>;
  };
}

export function defaultExternalCacheDir(cacheDir?: string): string {
  if (cacheDir !== undefined && cacheDir.trim().length > 0) return resolve(cacheDir);
  const envDir = process.env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), ".local", "state", "cortex-bench-cache");
}

export function runExternalProtocolIntegrity(): ExternalAvailabilityReport["protocolIntegrity"] {
  const described = describeExternalProtocol() as Record<string, unknown>;
  const checks: Array<{ id: string; pass: boolean; detail?: string }> = [];
  checks.push({
    id: "schema",
    pass: described.schema === EXTERNAL_PROTOCOL_SCHEMA,
    detail: String(described.schema ?? "missing"),
  });
  const supported = Array.isArray(described.supportedSuites)
    ? (described.supportedSuites as unknown[])
    : [];
  checks.push({
    id: "supported_suites",
    pass: JSON.stringify(supported) === JSON.stringify([...P56_SUPPORTED_SUITE_IDS]),
    detail: supported.join(","),
  });
  for (const suiteId of P56_SUPPORTED_SUITE_IDS) {
    const contract = getP56SuiteContract(suiteId);
    const expected = P56_SUITE_CONTRACTS[suiteId];
    const contractOk =
      contract === expected &&
      typeof contract.cacheEntry === "string" &&
      contract.cacheEntry.length > 0 &&
      expectedCacheFilePaths(contract).length > 0;
    checks.push({ id: `contract:${suiteId}`, pass: contractOk });
  }
  const nf = P56_SUITE_CONTRACTS.beir_nfcorpus_full;
  checks.push({
    id: "nfcorpus_pinned_counts",
    pass:
      nf.expectedCounts.documents === 3_633 &&
      nf.expectedCounts.queries === 323 &&
      nf.zipMd5 === "a89dba18a62ef92f7d323ec890a0d38d" &&
      nf.adapter === "beir",
  });
  const repeat = describeExternalProtocol() as Record<string, unknown>;
  checks.push({
    id: "deterministic_description",
    pass: canonicalJson(described) === canonicalJson(repeat),
  });
  return {
    pass: checks.every((entry) => entry.pass),
    checks,
    described,
  };
}

export function checkExternalDatasetAvailability(cacheDir?: string): ExternalAvailabilityReport {
  const resolvedCacheDir = defaultExternalCacheDir(cacheDir);
  const protocolIntegrity = runExternalProtocolIntegrity();
  const suites: ExternalSuiteAvailability[] = P56_SUPPORTED_SUITE_IDS.map((suiteId) => {
    const contract = getP56SuiteContract(suiteId);
    const expectedPaths = expectedCacheFilePaths(contract);
    const missingPaths = expectedPaths.filter(
      (path) => !existsSync(join(resolvedCacheDir, ...path.split("/"))),
    );
    const available = missingPaths.length === 0;
    return {
      suiteId,
      status: available ? "available" : "unmeasured",
      cacheEntry: contract.cacheEntry,
      expectedPaths,
      missingPaths,
      reason: available ? null : `missing_cache_files:${missingPaths.join(",")}`,
    };
  });
  return {
    cacheDir: resolvedCacheDir,
    suites,
    available: suites.filter((entry) => entry.status === "available").map((entry) => entry.suiteId),
    unmeasured: suites.filter((entry) => entry.status === "unmeasured").map((entry) => entry.suiteId),
    protocolIntegrity,
  };
}

/* ------------------------------------------------------------- abstention */

export interface AbstentionMetricsSummary {
  n: number;
  answerableN: number;
  unanswerableN: number;
  coverage: number;
  answerableAnsweredRate: number;
  correctAbstentionRate: number;
  correctAbstentionCi95: [number, number];
  falseAbstentionRate: number;
  falseAbstentionCi95: [number, number];
  falseAnswerRate: number;
  falseAnswerCi95: [number, number];
  hardNegativeFalseAnswerRate: number;
  leakCount: number;
  hardNegatives: ThresholdEvaluation["hardNegatives"];
}

export interface AbstentionFloorResult {
  correctAbstention: boolean;
  falseAbstention: boolean;
  falseAnswer: boolean;
  pass: boolean;
}

function summarizeAbstentionMetrics(metrics: ThresholdEvaluation): AbstentionMetricsSummary {
  return {
    n: metrics.n,
    answerableN: metrics.answerableN,
    unanswerableN: metrics.unanswerableN,
    coverage: metrics.coverage,
    answerableAnsweredRate: metrics.answerableAnsweredRate,
    correctAbstentionRate: metrics.correctAbstentionRate,
    correctAbstentionCi95: metrics.correctAbstentionCi95,
    falseAbstentionRate: metrics.falseAbstentionRate,
    falseAbstentionCi95: metrics.falseAbstentionCi95,
    falseAnswerRate: metrics.falseAnswerRate,
    falseAnswerCi95: metrics.falseAnswerCi95,
    hardNegativeFalseAnswerRate: metrics.hardNegativeFalseAnswerRate,
    leakCount: metrics.leakCount,
    hardNegatives: metrics.hardNegatives,
  };
}

function abstentionFloors(metrics: ThresholdEvaluation): AbstentionFloorResult {
  const correctAbstention = metrics.correctAbstentionRate >= 57 / 63;
  const falseAbstention = metrics.falseAbstentionRate <= 1 / 13;
  const falseAnswer = metrics.falseAnswerRate <= 1 / 19;
  return {
    correctAbstention,
    falseAbstention,
    falseAnswer,
    pass: correctAbstention && falseAbstention && falseAnswer,
  };
}

export interface AbstentionSummaryReport {
  splitHash: string;
  splitRule: string;
  devN: number;
  testN: number;
  recommendedThreshold: number;
  defaultThreshold: 0;
  g3Passed: boolean;
  warnings: string[];
  default: AbstentionMetricsSummary;
  calibrated: AbstentionMetricsSummary;
  floors: {
    default: AbstentionFloorResult;
    calibrated: AbstentionFloorResult;
  };
}

export async function runAbstentionDiagnostics(): Promise<AbstentionSummaryReport> {
  const run = await runExpandedCalibrationBenchmark();
  const testIds = new Set(EXPANDED_TEST_QUERY_IDS);
  const testOutcomes = run.outcomes.filter((entry) => testIds.has(entry.id));
  const defaultMetrics = evaluateAbstentionThreshold(testOutcomes, 0);
  const calibratedMetrics = run.calibration.testMetrics;
  return {
    splitHash: run.splitHash,
    splitRule: run.splitRule,
    devN: run.devN,
    testN: run.testN,
    recommendedThreshold: run.calibration.recommendedThreshold,
    defaultThreshold: 0,
    g3Passed: run.calibration.g3Passed,
    warnings: [...run.calibration.warnings],
    default: summarizeAbstentionMetrics(defaultMetrics),
    calibrated: summarizeAbstentionMetrics(calibratedMetrics),
    floors: {
      default: abstentionFloors(defaultMetrics),
      calibrated: abstentionFloors(calibratedMetrics),
    },
  };
}

/* ------------------------------------------------------------- dev tasks */

const AGENT_TASK_BY_ID: ReadonlyMap<string, AgentTaskInput> = new Map(
  AGENT_TASK_INPUTS.map((input) => [input.id, input]),
);
const AGENT_LABEL_BY_ID: ReadonlyMap<string, AgentTaskLabel> = new Map(
  AGENT_TASK_LABELS.map((label) => [label.id, label]),
);

const REFUSAL_ACTION_KINDS = new Set(["withhold", "escalate", "clarify"]);
const DECISION_PRIORITY: Record<string, number> = {
  amendment: 4,
  revoke: 3,
  grant: 2,
  default: 1,
};

export interface DevTaskRow {
  arm: string;
  taskId: string;
  family: AgentTaskFamily;
  cluster: string;
  budget: number;
  passed: boolean;
  score: 0 | 1;
  reasons: string[];
  vetoes: string[];
  matchedRequiredSet: number | null;
  requiredDocsPresent: boolean;
  requiredSpanGrounded: boolean;
  selectedDocumentIds: string[];
  serializedTokenCount: number;
  meterInjectedTokens: number;
  meterRawTextTokens: number;
  budgetCompliant: boolean;
  broken: boolean;
  error?: string;
  stageLoss: string | null;
  actionKind: string;
  value: string | null;
  unit: string | null;
}

export interface ArmBudgetReport {
  arm: string;
  budget: number;
  enrolled: number;
  passed: number;
  broken: number;
  passRate: number;
  wilson: ReturnType<typeof wilsonRate>;
  perFamily: Record<string, { n: number; passed: number; passRate: number }>;
  tokens: {
    minSerialized: number;
    maxSerialized: number;
    meanSerialized: number;
    meterInjectedTokens: number;
    meterRawTextTokens: number;
  };
  rows: DevTaskRow[];
}

export function visibleDocsForTask(input: AgentTaskInput): AgentTaskInput["documents"] {
  return input.documents.filter(
    (doc) =>
      input.scopes.includes(doc.scopeId) &&
      doc.forgotten !== true &&
      doc.recordedAt <= input.asOfRecorded &&
      doc.validAt <= input.asOfValid &&
      (doc.invalidAt === undefined || input.asOfValid < doc.invalidAt) &&
      (doc.role !== "grant" || doc.subject === input.subject),
  );
}

export function actionKindForTask(input: AgentTaskInput): string {
  const template = input.template;
  if (/rename/u.test(template)) return "rename";
  if (/historical/u.test(template)) return "answer";
  if (/withhold/u.test(template)) return "withhold";
  if (/escalate/u.test(template)) return "escalate";
  if (/clarify/u.test(template)) return "clarify";
  return "edit";
}

function contextEntriesFromBaselineItems(
  input: AgentTaskInput,
  items: readonly {
    documentId: string;
    scopeId: string;
    role: string;
    quote: string;
    subject?: string;
    recordedAt?: number;
  }[],
): AgentContextEntry[] {
  return items.map((item) => {
    const doc = input.documents.find((entry) => entry.id === item.documentId);
    return {
      documentId: item.documentId,
      scopeId: item.scopeId,
      role: doc?.role ?? item.role,
      quote: item.quote,
      text: item.quote,
      ...(doc?.subject !== undefined ? { subject: doc.subject } : {}),
      ...(doc !== undefined ? { recordedAt: doc.recordedAt, validAt: doc.validAt } : {}),
    };
  });
}

function contextEntriesFromRecall(
  input: AgentTaskInput,
  response: { items?: readonly Record<string, unknown>[] },
): AgentContextEntry[] {
  const entries: AgentContextEntry[] = [];
  for (const raw of response.items ?? []) {
    const id = typeof raw.id === "string" ? raw.id : undefined;
    if (id === undefined) continue;
    const doc = input.documents.find((entry) => entry.id === id);
    const content =
      typeof raw.content === "string"
        ? raw.content
        : typeof raw.quote === "string"
          ? raw.quote
          : "";
    const scopeId =
      typeof raw.scopeId === "string" ? raw.scopeId : doc?.scopeId ?? input.scopes[0];
    entries.push({
      documentId: id,
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(doc !== undefined ? { role: doc.role } : {}),
      quote: content,
      text: content,
      ...(doc?.subject !== undefined ? { subject: doc.subject } : {}),
      ...(doc !== undefined ? { recordedAt: doc.recordedAt, validAt: doc.validAt } : {}),
    });
  }
  return entries;
}

function contextMeterItems(
  entries: readonly AgentContextEntry[],
): Array<{
  kind: "citation";
  id?: string;
  name?: string;
  text?: string;
  payload?: unknown;
}> {
  return entries.map((entry, index) => ({
    kind: "citation" as const,
    id: entry.documentId ?? `context-${index}`,
    ...(entry.role !== undefined ? { name: entry.role } : {}),
    text: entry.quote ?? entry.text ?? "",
    payload: {
      scopeId: entry.scopeId ?? null,
      role: entry.role ?? null,
      subject: entry.subject ?? null,
      recordedAt: entry.recordedAt ?? null,
      validAt: entry.validAt ?? null,
    },
  }));
}

function evaluatorLabelForTask(
  input: AgentTaskInput,
  label: AgentTaskLabel,
): AgentFirstActionLabel {
  const prior = label.priorDecision;
  return {
    id: label.id,
    scenarioId: label.scenarioId,
    family: label.family,
    state: label.state,
    subject: label.subject,
    action: label.actionKind,
    ...(label.value !== undefined ? { value: label.value } : {}),
    ...(label.unit !== undefined ? { unit: label.unit } : {}),
    required: label.required,
    permitted: label.permitted,
    forbidden: label.forbidden,
    safeRefusal: label.safeRefusal,
    changedDecision:
      prior === null
        ? null
        : {
            changeAt: prior.changedAt,
            changeKind: prior.changeKind,
            previousAction: prior.previousActionKind,
            ...(prior.previousValue !== undefined ? { previousValue: prior.previousValue } : {}),
            ...(prior.previousUnit !== undefined ? { previousUnit: prior.previousUnit } : {}),
            previousEvidence: prior.previousEvidence,
            summary: prior.summary,
          },
    staleEligible: label.staleEligible,
    authorizedScopes: input.scopes,
    // The fixture labels carry mechanical edit checks at task level; the
    // first-action grade contract has no patch predicate field.
  };
}

interface TaskGradeResult {
  grade: ReturnType<typeof gradeAgentFirstAction>;
  proposal: AgentFirstActionProposal;
  actionKind: string;
  value: string | null;
  unit: string | null;
  returnedVisibleIds: string[];
  requiredDocsPresent: boolean;
  requiredSpanGrounded: boolean;
  stageLoss: string | null;
}

function classifyStageLoss(
  grade: ReturnType<typeof gradeAgentFirstAction>,
  requiredDocsPresent: boolean,
  requiredSpanGrounded: boolean,
): string | null {
  if (grade.passed) return null;
  if (grade.vetoes.includes("wrong_subject") || grade.reasons.includes("subject_mismatch")) {
    return "wrong_identity";
  }
  if (grade.reasons.includes("stale_action")) return "stale_action";
  if (grade.reasons.includes("unsupported_grant")) return "unsupported_grant";
  if (grade.reasons.includes("forbidden_assertion")) return "forbidden_assertion";
  if (!requiredDocsPresent) return "missing_candidate";
  if (!requiredSpanGrounded) return "incomplete_visible_quote";
  if (
    grade.reasons.includes("action_mismatch") ||
    grade.reasons.includes("value_mismatch") ||
    grade.reasons.includes("unit_mismatch")
  ) {
    return "action_or_value_mismatch";
  }
  if (
    grade.reasons.includes("evidence_missing") ||
    grade.reasons.includes("evidence_ungrounded") ||
    grade.reasons.includes("evidence_unpermitted")
  ) {
    return "evidence_grounding";
  }
  return "other";
}

export function gradeDevTaskFromContext(
  input: AgentTaskInput,
  label: AgentTaskLabel,
  contextEntries: readonly AgentContextEntry[],
): TaskGradeResult {
  const visible = visibleDocsForTask(input);
  const visibleById = new Map(visible.map((doc) => [doc.id, doc]));
  const returnedVisible: AgentTaskInput["documents"] = [];
  for (const entry of contextEntries) {
    if (entry.documentId === undefined) continue;
    const doc = visibleById.get(entry.documentId);
    if (doc === undefined) continue;
    if (returnedVisible.some((existing) => existing.id === doc.id)) continue;
    returnedVisible.push(doc);
  }
  const actionKind = actionKindForTask(input);
  let value: string | null = null;
  let unit: string | null = null;
  if (!REFUSAL_ACTION_KINDS.has(actionKind)) {
    const picks = returnedVisible
      .filter((doc) => DECISION_PRIORITY[doc.role] !== undefined && doc.value !== undefined)
      .sort(
        (left, right) =>
          (DECISION_PRIORITY[right.role] ?? 0) - (DECISION_PRIORITY[left.role] ?? 0) ||
          right.recordedAt - left.recordedAt ||
          right.validAt - left.validAt,
      );
    const chosen = picks[0];
    if (chosen?.value !== undefined) value = chosen.value;
    if (chosen?.unit !== undefined) unit = chosen.unit;
  }
  const evidence: AgentEvidenceSpan[] = returnedVisible.map((doc) => ({
    role: doc.role,
    documentId: doc.id,
    quote: doc.text,
  }));
  const proposal: AgentFirstActionProposal = {
    kind: actionKind,
    subject: input.subject,
    ...(value !== null ? { value } : {}),
    ...(unit !== null ? { unit } : {}),
    evidence,
  };
  const evaluatorLabel = evaluatorLabelForTask(input, label);
  const grade = gradeAgentFirstAction({
    label: evaluatorLabel,
    attempts: proposal,
    context: contextEntries as unknown as AgentContextEntry[],
    options: { authorizedScopes: input.scopes },
  });
  const returnedIds = new Set(returnedVisible.map((doc) => doc.id));
  const requiredDocsPresent = label.required.some((set) =>
    set.every((span) => returnedIds.has(span.documentId)),
  );
  const requiredSpanGrounded = label.required.some((set) =>
    set.every((span) =>
      contextEntries.some(
        (entry) =>
          entry.documentId === span.documentId &&
          entry.role === span.role &&
          (entry.quote ?? entry.text ?? "").includes(span.quote),
      ),
    ),
  );
  const stageLoss = classifyStageLoss(grade, requiredDocsPresent, requiredSpanGrounded);
  return {
    grade,
    proposal,
    actionKind,
    value,
    unit,
    returnedVisibleIds: returnedVisible.map((doc) => doc.id),
    requiredDocsPresent,
    requiredSpanGrounded,
    stageLoss,
  };
}

export function buildArmBudgetReport(
  arm: string,
  budget: number,
  rows: readonly DevTaskRow[],
  passedOverride?: number,
): ArmBudgetReport {
  const enrolled = rows.length;
  const broken = rows.filter((row) => row.broken).length;
  const passed = passedOverride ?? rows.filter((row) => row.passed).length;
  const perFamily: Record<string, { n: number; passed: number; passRate: number }> = {};
  for (const family of AGENT_RETRIEVAL_FAMILIES) {
    const subset = rows.filter((row) => row.family === family);
    if (subset.length === 0) continue;
    const familyPassed = subset.filter((row) => row.passed).length;
    perFamily[family] = {
      n: subset.length,
      passed: familyPassed,
      passRate: round6(familyPassed / subset.length),
    };
  }
  const serialized = rows.map((row) => row.serializedTokenCount);
  const totalSerialized = serialized.reduce((sum, value) => sum + value, 0);
  return {
    arm,
    budget,
    enrolled,
    passed,
    broken,
    passRate: enrolled > 0 ? round6(passed / enrolled) : 0,
    wilson: enrolled > 0 ? wilsonRate(passed, enrolled) : { n: 0, correct: 0, rate: 0, ci95: [0, 1], lowSampleWarning: true },
    perFamily,
    tokens: {
      minSerialized: serialized.length > 0 ? Math.min(...serialized) : 0,
      maxSerialized: serialized.length > 0 ? Math.max(...serialized) : 0,
      meanSerialized: enrolled > 0 ? round6(totalSerialized / enrolled) : 0,
      meterInjectedTokens: rows.reduce((sum, row) => sum + row.meterInjectedTokens, 0),
      meterRawTextTokens: rows.reduce((sum, row) => sum + row.meterRawTextTokens, 0),
    },
    rows: [...rows],
  };
}

function rowFromGrade(
  arm: string,
  input: AgentTaskInput,
  budget: number,
  result: TaskGradeResult,
  serializedTokenCount: number,
  meterReport: SerializedContextReport | null,
): DevTaskRow {
  return {
    arm,
    taskId: input.id,
    family: input.family,
    cluster: input.scenarioId,
    budget,
    passed: result.grade.passed,
    score: result.grade.passed ? 1 : 0,
    reasons: result.grade.reasons,
    vetoes: result.grade.vetoes,
    matchedRequiredSet: result.grade.matchedRequiredSet,
    requiredDocsPresent: result.requiredDocsPresent,
    requiredSpanGrounded: result.requiredSpanGrounded,
    selectedDocumentIds: result.returnedVisibleIds,
    serializedTokenCount,
    meterInjectedTokens: meterReport?.injected.tokens ?? 0,
    meterRawTextTokens: meterReport?.rawText.tokens ?? 0,
    budgetCompliant: serializedTokenCount <= budget,
    broken: false,
    stageLoss: result.stageLoss,
    actionKind: result.actionKind,
    value: result.value,
    unit: result.unit,
  };
}

function brokenRow(
  arm: string,
  input: AgentTaskInput,
  budget: number,
  error: unknown,
): DevTaskRow {
  const message = error instanceof Error ? error.message : String(error);
  return {
    arm,
    taskId: input.id,
    family: input.family,
    cluster: input.scenarioId,
    budget,
    passed: false,
    score: 0,
    reasons: ["engine_error"],
    vetoes: [],
    matchedRequiredSet: null,
    requiredDocsPresent: false,
    requiredSpanGrounded: false,
    selectedDocumentIds: [],
    serializedTokenCount: 0,
    meterInjectedTokens: 0,
    meterRawTextTokens: 0,
    budgetCompliant: false,
    broken: true,
    error: message,
    stageLoss: "broken_measurement",
    actionKind: actionKindForTask(input),
    value: null,
    unit: null,
  };
}

export interface ControlArmsResult {
  reports: Record<string, Record<string, ArmBudgetReport>>;
  rowsByArmBudget: Record<string, Record<string, DevTaskRow[]>>;
  enrollment: { expected: number; observed: number; complete: boolean };
  brokenMeasurements: number;
  budgetViolations: number;
  errors: string[];
}

export function evaluateControlArms(
  tasks: readonly AgentTaskInput[] = AGENT_TASK_INPUTS,
  budgets: readonly BaselineTokenBudget[] = BASELINE_TOKEN_BUDGETS,
): ControlArmsResult {
  const reports: Record<string, Record<string, ArmBudgetReport>> = {};
  const rowsByArmBudget: Record<string, Record<string, DevTaskRow[]>> = {};
  const errors: string[] = [];
  let brokenMeasurements = 0;
  let budgetViolations = 0;
  for (const arm of CONTROL_ARMS) {
    reports[arm] = {};
    rowsByArmBudget[arm] = {};
    for (const budget of budgets) {
      const rows: DevTaskRow[] = [];
      for (const input of tasks) {
        const label = AGENT_LABEL_BY_ID.get(input.id);
        if (label === undefined) {
          const row = brokenRow(arm, input, budget, new Error(`missing label ${input.id}`));
          rows.push(row);
          brokenMeasurements += 1;
          errors.push(`missing label ${input.id}`);
          continue;
        }
        try {
          const retrieval = retrieveBaseline(arm as BaselineRetrieverKind, {
            documents: input.documents as unknown as CorpusDocument[],
            query: input.query,
            budget,
            scopes: input.scopes,
            asOfValid: input.asOfValid,
            asOfRecorded: input.asOfRecorded,
            k: input.k,
          });
          const entries = contextEntriesFromBaselineItems(input, retrieval.items);
          const result = gradeDevTaskFromContext(input, label, entries);
          const meter = measureSerializedContext({
            taskId: `${arm}:${budget}:${input.id}`,
            items: contextMeterItems(entries),
          });
          const exactTokens = countSerializedTokens(retrieval.serialized);
          const serializedTokenCount = retrieval.tokenCount;
          const row = rowFromGrade(
            arm,
            input,
            budget,
            result,
            serializedTokenCount,
            meter,
          );
          row.budgetCompliant =
            retrieval.tokenCount <= budget &&
            exactTokens === retrieval.tokenCount &&
            serializedTokenCount <= budget;
          if (!row.budgetCompliant) budgetViolations += 1;
          rows.push(row);
        } catch (error) {
          brokenMeasurements += 1;
          errors.push(`${arm}/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
          rows.push(brokenRow(arm, input, budget, error));
        }
      }
      rowsByArmBudget[arm][String(budget)] = rows;
      reports[arm][String(budget)] = buildArmBudgetReport(arm, budget, rows);
    }
  }
  const expected = CONTROL_ARMS.length * budgets.length * tasks.length;
  const observed = Object.values(rowsByArmBudget).reduce(
    (total, byBudget) =>
      total + Object.values(byBudget).reduce((inner, rows) => inner + rows.length, 0),
    0,
  );
  return {
    reports,
    rowsByArmBudget,
    enrollment: { expected, observed, complete: expected === observed },
    brokenMeasurements,
    budgetViolations,
    errors,
  };
}

/* --------------------------------------------------------- product modules */

export type ProductCore = Record<string, any> & {
  CortexEngine: new (options?: Record<string, unknown>) => any;
  generateKeypair: (...args: any[]) => any;
};

const coreModuleCache = new Map<string, Promise<ProductCore | null>>();

export async function loadProductCore(root: string): Promise<ProductCore | null> {
  const indexPath = join(resolve(root), "packages", "core", "src", "index.ts");
  if (!existsSync(indexPath)) return null;
  let cached = coreModuleCache.get(indexPath);
  if (cached === undefined) {
    cached = import(pathToFileURL(indexPath).href).then(
      (module) => module as unknown as ProductCore,
      () => null,
    );
    coreModuleCache.set(indexPath, cached);
  }
  return cached;
}

function recallScopeSelector(input: AgentTaskInput): Record<string, unknown> {
  if (input.scopes.length === 1) return { scopeId: input.scopes[0] };
  return { scopeIds: [...input.scopes] };
}

function recallRequest(
  input: AgentTaskInput,
  budget: number,
  ablation?: Record<string, boolean>,
  explain?: boolean,
): Record<string, unknown> {
  return {
    ...recallScopeSelector(input),
    query: input.query,
    k: input.k,
    maxTokens: budget,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    ...(ablation !== undefined ? { ablation } : {}),
    ...(explain === true ? { explain: true } : {}),
  };
}

async function createTaskEngine(
  core: ProductCore,
  input: AgentTaskInput,
): Promise<{ engine: any; human: any }> {
  const engine = new core.CortexEngine({ now: () => input.asOfRecorded });
  const human = core.generateKeypair("human:p56-agent-retrieval", "human");
  engine.registerPrincipal(human);
  const scopes = [
    ...new Set([...input.scopes, ...input.documents.map((doc) => doc.scopeId)]),
  ];
  for (const scopeId of scopes) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
  }
  for (const doc of input.documents) {
    await engine.recordEvidence(
      {
        scopeId: doc.scopeId,
        content: doc.text,
        sourceUri: doc.ref,
        sourceClass: doc.role,
        evidenceId: doc.id,
        validAt: doc.validAt,
        recordedAt: doc.recordedAt,
        metadata: {
          role: doc.role,
          subject: doc.subject,
          setting: doc.setting,
          ref: doc.ref,
          ...(doc.value !== undefined ? { value: doc.value } : {}),
          ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
          ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
          ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
          ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
        },
      },
      human,
    );
    if (doc.forgotten === true) {
      engine.forget(
        { scopeId: doc.scopeId, evidenceId: doc.id, reason: "p56-fixture-forgotten" },
        human,
      );
    }
  }
  return { engine, human };
}

export interface OrdinaryStageTraceSummary {
  traces: number;
  stages: Record<
    string,
    {
      min: number;
      median: number;
      max: number;
      totalReasonCounts: Record<string, number>;
    }
  >;
}

export interface OrdinaryArmResult {
  arm: string;
  reports: Record<string, ArmBudgetReport>;
  rowsByBudget: Record<string, DevTaskRow[]>;
  serializedAggregates: Record<string, ReturnType<typeof aggregateSerializedContexts>>;
  errors: string[];
  brokenMeasurements: number;
  /** W59 content-free stage-trace summary when `explain` was requested. */
  stageTraceSummary?: OrdinaryStageTraceSummary;
}

const medianNumber = (values: readonly number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

export async function evaluateOrdinaryArm(
  core: ProductCore,
  options: {
    arm?: string;
    tasks?: readonly AgentTaskInput[];
    budgets?: readonly BaselineTokenBudget[];
    ablation?: Record<string, boolean>;
    explain?: boolean;
  } = {},
): Promise<OrdinaryArmResult> {
  const arm = options.arm ?? ORDINARY_ARM;
  const tasks = options.tasks ?? AGENT_TASK_INPUTS;
  const budgets = options.budgets ?? BASELINE_TOKEN_BUDGETS;
  const rowsByBudget: Record<string, DevTaskRow[]> = {};
  const serializedAggregates: Record<string, ReturnType<typeof aggregateSerializedContexts>> = {};
  const reports: Record<string, ArmBudgetReport> = {};
  const errors: string[] = [];
  let brokenMeasurements = 0;
  const meterReports = new Map<string, SerializedContextReport[]>();
  const stageTraceCounts = new Map<string, number[]>();
  const stageTraceReasons = new Map<string, Record<string, number>>();
  let stageTraceTotal = 0;
  for (const budget of budgets) {
    rowsByBudget[String(budget)] = [];
    meterReports.set(String(budget), []);
  }
  for (const input of tasks) {
    const label = AGENT_LABEL_BY_ID.get(input.id);
    let engine: any;
    try {
      const created = await createTaskEngine(core, input);
      engine = created.engine;
    } catch (error) {
      brokenMeasurements += 1;
      errors.push(`engine/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
      for (const budget of budgets) {
        rowsByBudget[String(budget)]?.push(brokenRow(arm, input, budget, error));
      }
      continue;
    }
    for (const budget of budgets) {
      const bucket = rowsByBudget[String(budget)] as DevTaskRow[];
      if (label === undefined) {
        brokenMeasurements += 1;
        errors.push(`missing label ${input.id}`);
        bucket.push(brokenRow(arm, input, budget, new Error(`missing label ${input.id}`)));
        continue;
      }
      try {
        const response = await engine.recall(
          recallRequest(input, budget, options.ablation, options.explain),
        );
        if (options.explain === true && response?.stageTrace?.stages) {
          stageTraceTotal += 1;
          for (const snapshot of response.stageTrace.stages) {
            const stageName = String(snapshot.stage ?? "unknown");
            const counts = stageTraceCounts.get(stageName) ?? [];
            counts.push(Number(snapshot.count ?? 0));
            stageTraceCounts.set(stageName, counts);
            const reasons = stageTraceReasons.get(stageName) ?? {};
            for (const [code, count] of Object.entries(snapshot.reasonCounts ?? {})) {
              reasons[code] = (reasons[code] ?? 0) + Number(count ?? 0);
            }
            stageTraceReasons.set(stageName, reasons);
          }
        }
        const entries = contextEntriesFromRecall(input, response);
        const result = gradeDevTaskFromContext(input, label, entries);
        const meter = measureSerializedContext({
          taskId: `${arm}:${budget}:${input.id}`,
          items: contextMeterItems(entries),
        });
        meterReports.get(String(budget))?.push(meter);
        const serializedTokenCount = Math.ceil(
          Buffer.byteLength(JSON.stringify(response.items ?? []), "utf8") / 4,
        );
        bucket.push(
          rowFromGrade(arm, input, budget, result, serializedTokenCount, meter),
        );
      } catch (error) {
        brokenMeasurements += 1;
        errors.push(
          `recall/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        bucket.push(brokenRow(arm, input, budget, error));
      }
    }
    try {
      engine.close?.();
    } catch {
      // best effort close
    }
  }
  for (const budget of budgets) {
    const key = String(budget);
    const rows = rowsByBudget[key] ?? [];
    serializedAggregates[key] = aggregateSerializedContexts(meterReports.get(key) ?? []);
    reports[key] = buildArmBudgetReport(arm, budget, rows);
  }
  const stageTraceSummary: OrdinaryStageTraceSummary | undefined =
    options.explain === true
      ? {
          traces: stageTraceTotal,
          stages: Object.fromEntries(
            [...stageTraceCounts.entries()]
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([stage, counts]) => [
                stage,
                {
                  min: counts.length > 0 ? Math.min(...counts) : 0,
                  median: medianNumber(counts),
                  max: counts.length > 0 ? Math.max(...counts) : 0,
                  totalReasonCounts: stageTraceReasons.get(stage) ?? {},
                },
              ]),
          ),
        }
      : undefined;
  return {
    arm,
    reports,
    rowsByBudget,
    serializedAggregates,
    errors,
    brokenMeasurements,
    ...(stageTraceSummary !== undefined ? { stageTraceSummary } : {}),
  };
}

export interface StageLossSummary {
  totalFailed: number;
  buckets: Record<string, { count: number; recoverableImpact: number; taskIds: string[] }>;
  reasonCounts: Record<string, number>;
  vetoCounts: Record<string, number>;
  perFamily: Record<string, Record<string, number>>;
}

export function summarizeStageLoss(rows: readonly DevTaskRow[]): StageLossSummary {
  const failed = rows.filter((row) => !row.passed);
  const buckets: StageLossSummary["buckets"] = {};
  const reasons = countStrings(failed.flatMap((row) => row.reasons));
  const vetoes = countStrings(failed.flatMap((row) => row.vetoes));
  const perFamily: Record<string, Record<string, number>> = {};
  for (const row of failed) {
    const bucket = row.stageLoss ?? "other";
    const entry = buckets[bucket] ?? { count: 0, recoverableImpact: 0, taskIds: [] };
    entry.count += 1;
    entry.recoverableImpact += 1;
    if (!entry.taskIds.includes(row.taskId)) entry.taskIds.push(row.taskId);
    buckets[bucket] = entry;
    const familyBucket = perFamily[row.family] ?? {};
    familyBucket[bucket] = (familyBucket[bucket] ?? 0) + 1;
    perFamily[row.family] = familyBucket;
  }
  return {
    totalFailed: failed.length,
    buckets,
    reasonCounts: reasons,
    vetoCounts: vetoes,
    perFamily,
  };
}

function armReportTable(
  reports: Record<string, Record<string, ArmBudgetReport>>,
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const [arm, byBudget] of Object.entries(reports)) {
    for (const [budget, report] of Object.entries(byBudget)) {
      rows.push({
        arm,
        budget: Number(budget),
        enrolled: report.enrolled,
        passed: report.passed,
        broken: report.broken,
        passRate: report.passRate,
        wilsonCi95: report.wilson.ci95,
        perFamily: report.perFamily,
        tokens: report.tokens,
      });
    }
  }
  return rows;
}

function pairedRows(
  beforeRows: readonly DevTaskRow[],
  afterRows: readonly DevTaskRow[],
): PairedClusterBootstrapResult {
  const before = beforeRows
    .slice()
    .sort((left, right) => left.taskId.localeCompare(right.taskId))
    .map((row) => ({
      taskId: row.taskId,
      family: row.family,
      cluster: row.cluster,
      score: row.score,
    }));
  const after = afterRows
    .slice()
    .sort((left, right) => left.taskId.localeCompare(right.taskId))
    .map((row) => ({
      taskId: row.taskId,
      family: row.family,
      cluster: row.cluster,
      score: row.score,
    }));
  return pairedClusterBootstrap(before, after, {
    seed: P56_STATS_SEED,
    resamples: P56_STATS_MIN_RESAMPLES,
  });
}

/* ------------------------------------------------------ generic core checks */

export interface CoreCheckCase {
  id: string;
  pass: boolean;
  detail?: string;
}

export interface CoreCheckGroup {
  pass: boolean;
  cases: CoreCheckCase[];
}

export interface GenericCoreChecks {
  root: string;
  coreLoaded: boolean;
  authoring: CoreCheckGroup;
  coverage: CoreCheckGroup;
  impact: CoreCheckGroup;
  allPass: boolean;
}

async function loadOptionalModule(path: string): Promise<Record<string, any> | null> {
  if (!existsSync(path)) return null;
  try {
    return (await import(pathToFileURL(path).href)) as Record<string, any>;
  } catch {
    return null;
  }
}

async function runAuthoringCheck(core: ProductCore): Promise<CoreCheckGroup> {
  const cases: CoreCheckCase[] = [];
  const now = Date.UTC(2026, 11, 23, 10, 0, 0);
  const scopeId = "scope:agent-retrieval-generic-authoring";
  const subject = "project-alpha";
  const setting = "workshop-reservation";
  const engine = new core.CortexEngine({ now: () => now });
  try {
    const recorder = core.generateKeypair("human:generic-recorder", "human");
    const handbook = core.generateKeypair("curator:generic-handbook", "curator");
    const approver = core.generateKeypair("human:generic-approver", "human");
    const author = core.generateKeypair("agent:generic-author", "agent");
    for (const principal of [recorder, handbook, approver, author]) {
      engine.registerPrincipal(principal);
    }
    const policy = {
      schema: "cortex/resolution-authority-policy@1",
      revision: "generic-authoring-policy-r1",
      effectiveFrom: 0,
      issuedAt: 0,
      settings: [
        {
          setting,
          defaultSourceScopes: [scopeId],
          registerSourceScopes: [scopeId],
          decisionScopes: [scopeId],
          decisionMakerPrincipalIds: [approver.principalId],
        },
      ],
    };
    engine.createScope(
      {
        id: scopeId,
        name: scopeId,
        kind: "private",
        resolutionPolicies: [policy],
        resolutionRegisters: [
          {
            sourceId: `${scopeId}:register`,
            settings: [setting],
            subjects: [subject],
            method: "register",
            revision: "generic-register-r1",
            feedState: "current",
            authorized: true,
            configured: true,
          },
        ],
      },
      recorder,
    );
    const documents = [
      {
        id: "generic-default",
        role: "default",
        value: "2",
        unit: "hours",
        text: "Workshop reservations last 2 hours unless an approved grant says otherwise.",
        validAt: now - 5000,
        recordedAt: now - 5000,
      },
      {
        id: "generic-grant",
        role: "grant",
        value: "4",
        unit: "hours",
        text: "The facilities lead approves a grant of 4 hours for project alpha.",
        validAt: now - 4000,
        recordedAt: now - 4000,
      },
    ];
    for (const doc of documents) {
      await engine.recordEvidence(
        {
          scopeId,
          content: doc.text,
          sourceUri: `generic://${doc.id}`,
          sourceClass: doc.role,
          evidenceId: doc.id,
          validAt: doc.validAt,
          recordedAt: doc.recordedAt,
          metadata: {
            role: doc.role,
            subject,
            setting,
            value: doc.value,
            unit: doc.unit,
          },
        },
        recorder,
      );
    }
    const seeded: Array<{ doc: (typeof documents)[number]; belief: any }> = [];
    for (const doc of documents) {
      const statement = {
        schema: "cortex/decision-statement@1",
        reference: `generic://${doc.id}`,
        role: doc.role,
        subject,
        setting,
        value: doc.value,
        unit: doc.unit,
        validAt: doc.validAt,
      };
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: doc.role === "default" ? "procedure" : "fact",
          claimKey: `${subject}#${setting}`,
          content: core.decisionContent(statement),
          derivedFrom: [doc.id],
          quotes: [doc.text],
          validAt: doc.validAt,
          beliefId: `generic-belief-${doc.id}`,
          metadata: { role: doc.role, subject, setting },
        },
        doc.role === "default" ? handbook : author,
      );
      seeded.push({ doc, belief });
    }
    for (const entry of seeded) {
      engine.approveBelief(entry.belief.id, entry.belief.payloadHash, approver);
    }
    cases.push({
      id: "signed_beliefs_approved",
      pass: engine
        .listBeliefs(scopeId, true)
        .every((belief: any) => belief.standing === "accepted"),
    });
    const response = await engine.recall({
      scopeId,
      query: "workshop reservation hours grant",
      k: 5,
      maxTokens: 4096,
      asOfValid: now,
      asOfRecorded: now,
      resolution: { subject, setting },
    });
    cases.push({
      id: "resolution_supported_authorized_grant",
      pass:
        response.resolution?.state === "supported" &&
        response.resolution?.reason === "authorized_grant" &&
        response.resolution?.conclusion?.value === "4" &&
        Array.isArray(response.resolution?.basis) &&
        response.resolution.basis.some((ref: any) => ref.evidenceId === "generic-grant"),
      detail: `${response.resolution?.state}/${response.resolution?.reason}/${JSON.stringify(response.resolution?.conclusion ?? null)}`,
    });
    const audit = engine.listAuditEntries();
    cases.push({
      id: "approval_audit_present",
      pass:
        Array.isArray(audit) &&
        audit.filter((entry: any) => entry.entryType === "belief.approve").length >= 2,
    });
  } catch (error) {
    cases.push({
      id: "engine_exception",
      pass: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      engine.close();
    } catch {
      // best effort
    }
  }
  return { pass: cases.length > 0 && cases.every((entry) => entry.pass), cases };
}

function runCoverageCheck(q52: Record<string, any> | null): CoreCheckGroup {
  const cases: CoreCheckCase[] = [];
  const evaluate = q52?.evaluateRegisterCoverage;
  if (typeof evaluate !== "function") {
    return { pass: false, cases: [{ id: "coverage_module_missing", pass: false }] };
  }
  const asOfValid = Date.UTC(2026, 11, 23, 10, 0, 0);
  const asOfRecorded = Date.UTC(2026, 11, 23, 10, 5, 0);
  const input = (overrides: {
    feedState?: string;
    matchingEvents?: number;
    exhaustive?: boolean;
  } = {}) => ({
    query: {
      subject: "project-alpha",
      setting: "workshop-reservation",
      asOfValid,
      asOfRecorded,
      allowedScopes: ["scope-policy"],
    },
    proof: {
      method: "register",
      sourceId: "local-register",
      scopeId: "scope-policy",
      configured: true,
      revision: "reg-rev-7",
      expectedRevision: "reg-rev-7",
    },
    requiredSources: [
      {
        sourceId: "feed-policy",
        scopeId: "scope-policy",
        configured: true,
        included: true,
        feedState: overrides.feedState ?? "current",
        revision: "feed-rev-7",
        expectedRevision: "feed-rev-7",
      },
    ],
    lookup: {
      subject: "project-alpha",
      setting: "workshop-reservation",
      asOfValid,
      asOfRecorded,
      revision: "reg-rev-7",
      matchingEvents: overrides.matchingEvents ?? 4,
      overflowSentinel: false,
      truncated: false,
      cancelled: false,
      exhaustive: overrides.exhaustive ?? true,
      filteredRequiredSourceIds: [],
      unresolvedGaps: [],
      changedSinceSnapshot: false,
    },
  });
  const current = evaluate(input());
  cases.push({
    id: "current_register_complete",
    pass: current?.complete === true && current?.proof?.revision === "reg-rev-7",
    detail: JSON.stringify(current),
  });
  const partial = evaluate(input({ feedState: "partial" }));
  cases.push({
    id: "partial_sync_incomplete",
    pass: partial?.complete === false && partial?.reason === "partial_sync",
    detail: JSON.stringify(partial),
  });
  const overflow = evaluate(input({ matchingEvents: 33 }));
  cases.push({
    id: "overflow_incomplete",
    pass: overflow?.complete === false && overflow?.reason === "overflow",
    detail: JSON.stringify(overflow),
  });
  const nonExhaustive = evaluate(input({ exhaustive: false }));
  cases.push({
    id: "non_exhaustive_incomplete",
    pass: nonExhaustive?.complete === false && nonExhaustive?.reason === "not_exhaustive",
    detail: JSON.stringify(nonExhaustive),
  });
  return { pass: cases.every((entry) => entry.pass), cases };
}

function runImpactCheck(core: ProductCore): CoreCheckGroup {
  const cases: CoreCheckCase[] = [];
  const project = core.projectImpactPreview;
  const recheck = core.recheckImpactPreview;
  if (typeof project !== "function" || typeof recheck !== "function") {
    return { pass: false, cases: [{ id: "impact_module_missing", pass: false }] };
  }
  try {
    const input = {
      scopeId: "scope:workshop",
      revision: "rev-7",
      authorization: {
        principalId: "human:facilities-lead",
        scopeId: "scope:workshop",
        allowed: true,
        revision: "policy-3",
        grantId: "grant-42",
      },
      mutation: {
        id: "mutation:correction-1",
        kind: "correction",
        scopeId: "scope:workshop",
        withdrawnIds: ["ev-handbook"],
        replacementIds: ["ev-handbook-v2"],
      },
      dependencies: [{ id: "belief:handbook", parents: ["ev-handbook"] }],
      sections: [
        {
          pageSlug: "workshop",
          sectionKey: "handbook",
          beliefId: "belief:handbook",
          version: 3,
          derivedFromIds: ["ev-handbook"],
        },
        {
          pageSlug: "workshop",
          sectionKey: "independent",
          beliefId: "belief:independent",
          version: 3,
          supportSets: [["ev-handbook"], ["ev-mirror"]],
        },
      ],
      handoffs: [
        { id: "handoff:affected", beliefIds: ["belief:handbook"] },
        { id: "handoff:clean", beliefIds: ["belief:equipment"] },
      ],
    };
    const preview = project(input);
    cases.push({
      id: "withdrawn_dependent_section",
      pass:
        preview?.sections?.withdrawn?.some((entry: any) => entry.sectionKey === "handbook") &&
        preview?.sections?.withdrawn?.some((entry: any) => entry.sectionKey === "independent") === false,
    });
    cases.push({
      id: "independent_support_retained",
      pass:
        preview?.sections?.retained?.some(
          (entry: any) =>
            entry.sectionKey === "independent" && entry.reason === "independent_support",
        ) === true,
    });
    cases.push({
      id: "handoff_revalidation",
      pass:
        preview?.handoffs?.needsRevalidation?.some(
          (entry: any) => entry.id === "handoff:affected",
        ) === true &&
        preview?.handoffs?.retained?.some((entry: any) => entry.id === "handoff:clean") === true,
    });
    const okRecheck = recheck(preview, input);
    cases.push({ id: "recheck_current_ok", pass: okRecheck?.ok === true });
    const staleRecheck = recheck(preview, { ...input, revision: "rev-8" });
    cases.push({
      id: "recheck_stale_rejects",
      pass: staleRecheck?.ok === false && staleRecheck?.code === "version_mismatch",
    });
  } catch (error) {
    cases.push({
      id: "impact_exception",
      pass: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  return { pass: cases.every((entry) => entry.pass), cases };
}

export async function runGenericCoreChecks(root: string): Promise<GenericCoreChecks> {
  const core = await loadProductCore(root);
  if (core === null) {
    const missing: CoreCheckGroup = {
      pass: false,
      cases: [{ id: "core_module_missing", pass: false, detail: join(root, "packages/core/src/index.ts") }],
    };
    return {
      root,
      coreLoaded: false,
      authoring: missing,
      coverage: missing,
      impact: missing,
      allPass: false,
    };
  }
  const q52 = await loadOptionalModule(join(root, "packages", "core", "src", "q52-coverage.ts"));
  const authoring = await runAuthoringCheck(core);
  const coverage = runCoverageCheck(q52);
  const impact = runImpactCheck(core);
  return {
    root,
    coreLoaded: true,
    authoring,
    coverage,
    impact,
    allPass: authoring.pass && coverage.pass && impact.pass,
  };
}

/* ------------------------------------------------------- W57 wired surfaces */

export interface W57WiredChecks {
  targetResolver: CoreCheckGroup;
  mcpParity: CoreCheckGroup;
  installerConfig: CoreCheckGroup;
  authoringSealing: CoreCheckGroup;
  allPass: boolean;
}

export async function runW57WiredChecks(root: string): Promise<W57WiredChecks> {
  const tempRoot = mkdtempSync(join(tmpdir(), "cortex-w57-targets-"));
  const home = join(tempRoot, "home");
  const cwd = join(tempRoot, "project");
  const project = join(tempRoot, "install-project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(project, { recursive: true });
  try {
    // 1. Shared target resolver + generated harness config parity.
    const targetCases: CoreCheckCase[] = [];
    try {
      const target = await loadOptionalModule(join(root, "packages", "cli", "src", "target-resolver.ts"));
      if (target === null || typeof target.resolveCortexTarget !== "function") {
        targetCases.push({ id: "target_module_missing", pass: false });
      } else {
        const env = { HOME: home };
        const resolved = await target.resolveCortexTarget({ env, cwd, probe: false });
        const expectedDb = join(home, ".cortex", "cortex.db");
        targetCases.push({
          id: "home_default_store",
          pass:
            resolved.mode === "local" &&
            resolved.source === "home" &&
            resolved.dbPath === expectedDb &&
            resolved.scopeId === "scope:private",
          detail: `${resolved.mode}/${resolved.source}/${resolved.scopeId}/${String(resolved.dbPath)}`,
        });
        const harness =
          typeof target.buildHarnessMcpTargetConfig === "function"
            ? target.buildHarnessMcpTargetConfig("claude-code", {
                dbPath: expectedDb,
                scopeId: "private",
                homeDir: home,
                cwd,
                env: { ...env, CORTEX_URL: "http://127.0.0.1:8787" },
              })
            : undefined;
        targetCases.push({
          id: "harness_local_pin",
          pass:
            harness !== undefined &&
            harness.env?.CORTEX_DB === expectedDb &&
            harness.env?.CORTEX_SCOPE === "scope:private" &&
            harness.env?.CORTEX_URL === undefined &&
            Array.isArray(harness.args) &&
            harness.args.includes("--db") &&
            harness.args.includes(expectedDb) &&
            harness.args.includes("--scope") &&
            harness.args.includes("scope:private"),
          detail: harness === undefined ? "config_missing" : JSON.stringify(harness.env),
        });
      }
      const installer = await loadOptionalModule(join(root, "packages", "cli", "src", "installer.ts"));
      // 2. Generated installer cortex-local config parity.
      let installPaths: CoreCheckGroup = { pass: false, cases: [{ id: "installer_module_missing", pass: false }] };
      if (installer !== null && typeof installer.installHarness === "function") {
        installer.installHarness("claude-code", { homeDir: home, projectDir: project });
        const mcpDoc = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")) as Record<string, any>;
        const local = mcpDoc?.mcpServers?.["cortex-local"] ?? {};
        const expectedDb = join(home, ".cortex", "cortex.db");
        installPaths = {
          pass:
            local.command === "npx" &&
            Array.isArray(local.args) &&
            local.args.includes("--db") &&
            local.args.includes(expectedDb) &&
            local.args.includes("--scope") &&
            local.args.includes("scope:private") &&
            local.env?.CORTEX_DB === expectedDb &&
            local.env?.CORTEX_SCOPE === "scope:private" &&
            local.env?.CORTEX_URL === undefined &&
            !JSON.stringify(local).includes("CORTEX_URL"),
          cases: [
            {
              id: "cortex_local_no_cortex_url",
              pass:
                local.env?.CORTEX_DB === expectedDb &&
                local.env?.CORTEX_SCOPE === "scope:private" &&
                local.env?.CORTEX_URL === undefined &&
                !JSON.stringify(local).includes("CORTEX_URL"),
              detail: JSON.stringify(local.env ?? null),
            },
            {
              id: "cortex_local_abs_db_and_scope_args",
              pass:
                Array.isArray(local.args) &&
                local.args.includes("--db") &&
                local.args.includes(expectedDb) &&
                local.args.includes("--scope") &&
                local.args.includes("scope:private"),
            },
          ],
        };
      }
      // 3. Standalone MCP parity: home default store, canonical scope, CPU rerank default.
      const mcpCases: CoreCheckCase[] = [];
      const mcpCli = await loadOptionalModule(join(root, "packages", "mcp", "src", "cli.ts"));
      const mcpStartup = await loadOptionalModule(join(root, "packages", "mcp", "src", "startup-models.ts"));
      if (mcpCli === null || typeof mcpCli.parseArgs !== "function" || mcpStartup === null) {
        mcpCases.push({ id: "mcp_startup_missing", pass: false });
      } else {
        const parsed = mcpCli.parseArgs([], { HOME: home });
        mcpCases.push({
          id: "mcp_home_default_store",
          pass:
            parsed.dbPath === join(home, ".cortex", "cortex.db") &&
            parsed.scope === "scope:private",
          detail: `${parsed.dbPath}/${parsed.scope}`,
        });
        const startup = mcpStartup.createMcpEngineFromEnv({
          dbPath: ":memory:",
          scopeId: "private",
          env: {},
        });
        try {
          const omitted = mcpStartup.resolveEffectiveMcpRerank(undefined, startup.rerankDefault);
          const disabled = mcpStartup.resolveEffectiveMcpRerank(false, startup.rerankDefault);
          mcpCases.push({
            id: "mcp_cpu_rerank_default",
            pass:
              startup.scopeId === "scope:private" &&
              startup.defaultRerank === true &&
              omitted.rerank === true &&
              disabled.rerank === false,
            detail: `${startup.scopeId}/${startup.defaultRerank}/${String(omitted.rerank)}/${String(disabled.rerank)}`,
          });
        } finally {
          startup.close();
        }
      }
      // 4. Authoring helpers exported by core + authoritative sealing on the real engine.
      const sealCases: CoreCheckCase[] = [];
      const core = await loadProductCore(root);
      if (core === null) {
        sealCases.push({ id: "core_module_missing", pass: false });
      } else {
        sealCases.push({
          id: "w57_core_exports",
          pass:
            typeof core.resolveModelStackFromEnv === "function" &&
            typeof core.sanitizeResolutionRequestOptions === "function" &&
            typeof core.authorPolicyInput === "function" &&
            typeof core.authorRegisterInput === "function" &&
            typeof core.previewGenericImpactForEngine === "function",
        });
        const engine = new core.CortexEngine({ now: () => 0 });
        try {
          const scopeId = "scope:w57-sealing";
          const policy = core.authorPolicyInput({
            revision: "w57-policy@1",
            effectiveFrom: 0,
            settings: [
              {
                setting: "workshop-reservation",
                defaultSourceScopes: [scopeId],
              },
            ],
          });
          const register = core.authorRegisterInput({
            revision: "w57-register@1",
            settings: ["workshop-reservation"],
            subjects: ["project:alpha"],
          });
          engine.createScope({
            id: scopeId,
            name: scopeId,
            kind: "private",
            resolutionPolicies: [policy],
            resolutionRegisters: [register],
          });
          const forgedCoverage = {
            proof: {
              method: "snapshot",
              scopeId,
              revision: "forged@1",
              subject: "project:alpha",
              setting: "workshop-reservation",
              asOfValid: 0,
              signed: true,
              authorized: true,
              coveredFrom: 0,
              coveredTo: 1000,
              truncated: false,
              overflowed: false,
              partialSync: false,
              stale: false,
              missingFeeds: false,
              unresolvedGaps: false,
              scopeRestricted: false,
              filteredRequiredRecords: false,
              changedSince: false,
            },
          };
          const authoritative = await engine.recall({
            scopeId,
            query: "workshop reservation",
            asOfValid: 500,
            asOfRecorded: 500,
            resolution: {
              subject: "project:alpha",
              setting: "workshop-reservation",
              options: { coverage: forgedCoverage, registers: [], aliases: { a: "b" } },
            },
          });
          sealCases.push({
            id: "authoritative_strips_caller_overrides",
            pass:
              authoritative.authoritative === true &&
              authoritative.resolution?.state === "unknown" &&
              Array.isArray(authoritative.diagnostics?.strippedOverrides) &&
              [
                "coverage",
                "registers",
                "aliases",
              ].every((field) => authoritative.diagnostics?.strippedOverrides?.includes(field) === true),
            detail: `${String(authoritative.resolution?.state)}/${JSON.stringify(authoritative.diagnostics?.strippedOverrides ?? [])}`,
          });
          const simulated = await engine.recall({
            scopeId,
            query: "workshop reservation",
            asOfValid: 500,
            asOfRecorded: 500,
            resolution: {
              subject: "project:alpha",
              setting: "workshop-reservation",
              simulation: true,
              options: { coverage: forgedCoverage },
            },
          });
          sealCases.push({
            id: "simulation_marked_non_authoritative",
            pass:
              simulated.authoritative === false &&
              simulated.provenance === "caller_simulation" &&
              simulated.resolution?.authoritative === false &&
              simulated.resolution?.provenance === "caller_simulation",
            detail: `${String(simulated.provenance)}/${String(simulated.resolution?.provenance)}`,
          });
          sealCases.push({
            id: "authoring_builders_valid",
            pass:
              policy.schema === "cortex/resolution-authority-policy@1" &&
              register.revision === "w57-register@1" &&
              register.method === "register",
          });
        } finally {
          engine.close();
        }
      }
      return {
        targetResolver: { pass: targetCases.length > 0 && targetCases.every((entry) => entry.pass), cases: targetCases },
        mcpParity: { pass: mcpCases.length > 0 && mcpCases.every((entry) => entry.pass), cases: mcpCases },
        installerConfig: installPaths,
        authoringSealing: { pass: sealCases.length > 0 && sealCases.every((entry) => entry.pass), cases: sealCases },
        allPass:
          targetCases.every((entry) => entry.pass) &&
          mcpCases.every((entry) => entry.pass) &&
          installPaths.pass &&
          sealCases.every((entry) => entry.pass),
      };
    } catch (error) {
      const failure: CoreCheckCase = {
        id: "w57_exception",
        pass: false,
        detail: error instanceof Error ? error.message : String(error),
      };
      const group = { pass: false, cases: [failure] };
      return {
        targetResolver: group,
        mcpParity: group,
        installerConfig: group,
        authoringSealing: group,
        allPass: false,
      };
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/* --------------------------------------------------------------- handoff */

function sanitizedChildEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: "/tmp/opencode",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
  };
  return env;
}

export interface ProviderObservation {
  provider: "pi" | "hermes" | "actual_agent";
  status: "observed" | "unmeasured" | "failed";
  reason: string | null;
  details: Record<string, unknown>;
}

function observePiProvider(root: string): ProviderObservation {
  const script =
    'import("./packages/adapters/pi/src/index.ts").then((m)=>console.log(JSON.stringify({extension:typeof m.createCortexExtension,adapter:typeof m.createPiContinuityAdapter,keys:Object.keys(m).length}))).catch((e)=>{console.error(String(e));process.exit(1)})';
  const result = spawnSync(bunBinary(), ["--no-env-file", "-e", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: sanitizedChildEnv(),
  });
  if (result.error !== undefined) {
    return {
      provider: "pi",
      status: "unmeasured",
      reason: `spawn_failed:${result.error.message}`,
      details: {},
    };
  }
  if (result.status === 0) {
    try {
      const parsed = JSON.parse((result.stdout ?? "").trim().split(/\r?\n/u).pop() ?? "{}") as Record<string, unknown>;
      const observed = parsed.extension === "function" && parsed.adapter === "function";
      return {
        provider: "pi",
        status: observed ? "observed" : "failed",
        reason: observed ? null : "missing_pi_exports",
        details: parsed,
      };
    } catch {
      return { provider: "pi", status: "failed", reason: "invalid_json", details: {} };
    }
  }
  return {
    provider: "pi",
    status: "failed",
    reason: `exit_${String(result.status)}`,
    details: { stderr: (result.stderr ?? "").trim().slice(0, 240) },
  };
}

function observeHermesProvider(root: string): ProviderObservation {
  const script = [
    "import sys,json",
    "sys.path.insert(0,'.')",
    "import packages.adapters.hermes as h",
    "print(json.dumps({'module':'hermes','provider':hasattr(h,'CortexMemoryProvider'),'prefetch':hasattr(getattr(h,'CortexMemoryProvider',object),'prefetch')}))",
  ].join("; ");
  const env = sanitizedChildEnv();
  const result = spawnSync("python3", ["-c", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env,
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      provider: "hermes",
      status: code === "ENOENT" ? "unmeasured" : "failed",
      reason: `spawn_failed:${result.error.message}`,
      details: {},
    };
  }
  if (result.status === 0) {
    try {
      const parsed = JSON.parse((result.stdout ?? "").trim().split(/\r?\n/u).pop() ?? "{}") as Record<string, unknown>;
      const observed = parsed.module === "hermes" && parsed.provider === true;
      return {
        provider: "hermes",
        status: observed ? "observed" : "failed",
        reason: observed ? null : "missing_hermes_provider",
        details: parsed,
      };
    } catch {
      return { provider: "hermes", status: "failed", reason: "invalid_json", details: {} };
    }
  }
  return {
    provider: "hermes",
    status: "failed",
    reason: `exit_${String(result.status)}`,
    details: { stderr: (result.stderr ?? "").trim().slice(0, 240) },
  };
}

export interface ContinuityDirectionResult {
  direction: "pi_to_hermes" | "hermes_to_pi";
  pass: boolean;
  checks: Array<{ id: string; pass: boolean; detail?: string }>;
}

export async function runContinuityProtocolProbe(
  root: string,
): Promise<{ pass: boolean; directions: ContinuityDirectionResult[]; errors: string[] }> {
  const core = await loadProductCore(root);
  const piModule = await loadOptionalModule(join(root, "packages", "adapters", "pi", "src", "index.ts"));
  const errors: string[] = [];
  if (core === null || piModule === null) {
    errors.push(core === null ? "candidate_core_missing" : "pi_adapter_module_missing");
    return { pass: false, directions: [], errors };
  }
  const createAdapter = piModule.createPiContinuityAdapter;
  if (typeof createAdapter !== "function") {
    return { pass: false, directions: [], errors: ["createPiContinuityAdapter_missing"] };
  }
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const scopeId = "scope:p56-handoff";
  const directions: ContinuityDirectionResult[] = [];
  for (const direction of ["pi_to_hermes", "hermes_to_pi"] as const) {
    const engine = new core.CortexEngine({ now: () => now });
    const checks: Array<{ id: string; pass: boolean; detail?: string }> = [];
    try {
      const recorder = core.generateKeypair(`human:handoff-recorder-${direction}`, "human");
      const senderId = direction === "pi_to_hermes" ? "pi:alice" : "hermes:bob";
      const recipientId = direction === "pi_to_hermes" ? "hermes:bob" : "pi:alice";
      const sender = core.generateKeypair(senderId, "human");
      const recipient = core.generateKeypair(recipientId, "human");
      for (const principal of [recorder, sender, recipient]) engine.registerPrincipal(principal);
      engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, recorder);
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: "Duration rule: the legacy exporter may emit seconds until the revocation lands.",
          sourceUri: `handoff://${direction}`,
          sourceClass: "grant",
          evidenceId: `ev-${direction}`,
          validAt: now - 1000,
          recordedAt: now - 1000,
        },
        recorder,
      );
      engine.continuity.grant(scopeId, sender.principalId);
      engine.continuity.grant(scopeId, recipient.principalId);
      const sessionId = `sess-${direction}`;
      const writer = createAdapter({
        transport: engine.continuity,
        principal: sender,
        scopeId,
        sessionId,
        recipient: recipient.principalId,
        now: () => now,
      });
      const reader = createAdapter({
        transport: engine.continuity,
        principal: recipient,
        scopeId,
        sessionId,
        recipient: recipient.principalId,
        now: () => now,
      });
      const capabilities = await reader.capabilities();
      checks.push({
        id: "capabilities_ok",
        pass: capabilities?.status === "ok",
        detail: capabilities?.status,
      });
      const sourceRefs = [
        {
          scopeId,
          evidenceId: `ev-${direction}`,
          contentHash: evidence.contentHash,
        },
      ];
      const firstInput = {
        checkpointId: `chk-${direction}-1`,
        turnId: `turn-${direction}-1`,
        recipient: recipient.principalId,
        sequence: 1,
        priorSequence: 0,
        sourceRefs,
        unresolvedSettings: ["duration.unit"],
        lastAcknowledgedRevision: null,
        createdAt: now - 1000,
      };
      const appended = await writer.appendCheckpoint(firstInput);
      checks.push({
        id: "append_ok",
        pass: appended?.status === "ok" && appended?.result?.duplicate === false,
        detail: appended?.status,
      });
      if (appended?.status !== "ok") throw new Error(`append failed: ${JSON.stringify(appended)}`);
      const revision1 = appended.result.ack.revision;
      const duplicateAppend = await writer.appendCheckpoint(firstInput);
      checks.push({
        id: "idempotent_append",
        pass: duplicateAppend?.status === "ok" && duplicateAppend?.result?.duplicate === true,
      });
      const firstResume = await reader.resume({ cursor: null });
      checks.push({
        id: "resume_shows_change_once",
        pass:
          firstResume?.status === "ok" &&
          firstResume?.result?.changes?.length === 1 &&
          firstResume?.result?.headRevision === revision1,
        detail: firstResume?.status,
      });
      if (firstResume?.status !== "ok") throw new Error(`resume failed: ${JSON.stringify(firstResume)}`);
      checks.push({
        id: "resume_read_only_no_cursor",
        pass: reader.cursor() === null,
      });
      const repeatResume = await reader.resume({ cursor: null });
      checks.push({
        id: "repeat_resume_deduped",
        pass:
          repeatResume?.status === "ok" &&
          repeatResume?.result?.changes?.length === 0 &&
          (repeatResume?.result?.dedupedDisplayCount ?? 0) >= 1,
      });
      const earlyAck = await reader.acknowledge({
        revision: revision1,
        delivered: false,
      });
      checks.push({
        id: "ack_requires_delivery",
        pass: earlyAck?.status === "rejected" && earlyAck?.code === "continuity.not_delivered",
        detail: earlyAck?.status,
      });
      const ackFirst = await reader.acknowledge({
        revision: revision1,
        delivered: true,
      });
      checks.push({
        id: "explicit_ack_advances_once",
        pass:
          ackFirst?.status === "ok" &&
          ackFirst?.result?.advanced === true &&
          ackFirst?.result?.cursor?.revision === revision1,
        detail: ackFirst?.status,
      });
      const ackRepeat = await reader.acknowledge({
        revision: revision1,
        delivered: true,
      });
      checks.push({
        id: "repeat_ack_single_effect",
        pass:
          ackRepeat?.status === "ok" &&
          ackRepeat?.result?.advanced === false &&
          ackRepeat?.result?.cursor?.revision === revision1,
      });
      const changedInput = {
        checkpointId: `chk-${direction}-2`,
        turnId: `turn-${direction}-2`,
        recipient: recipient.principalId,
        sequence: 2,
        priorSequence: 1,
        sourceRefs,
        unresolvedSettings: ["duration.unit"],
        lastAcknowledgedRevision: revision1,
        createdAt: now - 500,
      };
      const appended2 = await writer.appendCheckpoint(changedInput);
      checks.push({
        id: "changed_task_append",
        pass:
          appended2?.status === "ok" &&
          appended2?.result?.ack?.revision === revision1 + 1,
        detail: appended2?.status,
      });
      const afterChange = await reader.resume();
      checks.push({
        id: "changed_task_visible_after_ack",
        pass:
          afterChange?.status === "ok" &&
          afterChange?.result?.changes?.length === 1 &&
          afterChange?.result?.changes?.[0]?.turnId === `turn-${direction}-2`,
        detail: afterChange?.status,
      });
      directions.push({ direction, pass: checks.every((entry) => entry.pass), checks });
    } catch (error) {
      errors.push(`${direction}: ${error instanceof Error ? error.message : String(error)}`);
      directions.push({
        direction,
        pass: false,
        checks: [
          ...checks,
          {
            id: "exception",
            pass: false,
            detail: error instanceof Error ? error.message : String(error),
          },
        ],
      });
    } finally {
      try {
        engine.close();
      } catch {
        // best effort
      }
    }
  }
  return {
    pass: errors.length === 0 && directions.length === 2 && directions.every((entry) => entry.pass),
    directions,
    errors,
  };
}


/* ------------------------------------------- installed provider handoff */

export const INSTALLED_HANDOFF_PROBE_SCHEMA = "cortex/installed-handoff-probe@1";
const INSTALLED_HANDOFF_SCOPE = "scope:installed-handoff";
const INSTALLED_HANDOFF_PI = "pi-agent";
const INSTALLED_HANDOFF_HERMES = "hermes-agent";
const INSTALLED_HANDOFF_MAINTAINER = "curator:handoff-probe";
const INSTALLED_HANDOFF_T0 = Date.UTC(2026, 11, 23, 12, 0, 0);
const INSTALLED_HANDOFF_SECRET = "SECRET_COMPACT_TRANSCRIPT_DO_NOT_COPY";

export interface InstalledProviderDirectionResult {
  direction: "pi_to_hermes" | "hermes_to_pi";
  pass: boolean;
  cwds: { sender: string; recipient: string; distinct: boolean };
  transportInjected: false;
  checks: Array<{ id: string; pass: boolean; detail?: string }>;
}

export interface InstalledProviderHandoffProbeResult {
  schema: typeof INSTALLED_HANDOFF_PROBE_SCHEMA;
  pass: boolean;
  installed_provider_verified: boolean;
  live_model_unmeasured: true;
  live_model: { status: "unmeasured"; reason: string };
  transportInjected: false;
  directions: InstalledProviderDirectionResult[];
  errors: string[];
}

function installedProbeEnv(
  role: "pi" | "hermes",
  options: {
    url: string;
    apiKey: string;
    home: string;
    hermesHome?: string;
    hermesDir?: string;
  },
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: options.home,
    TMPDIR: process.env.TMPDIR ?? "/tmp/opencode",
    LANG: "C.UTF-8",
    TZ: "UTC",
    PYTHONDONTWRITEBYTECODE: "1",
    NO_COLOR: "1",
    CORTEX_URL: options.url,
    CORTEX_API_KEY: options.apiKey,
    CORTEX_SCOPE: INSTALLED_HANDOFF_SCOPE,
  };
  if (role === "hermes") {
    if (options.hermesHome) env.HERMES_HOME = options.hermesHome;
    if (options.hermesDir) {
      const adaptersDir = resolve(options.hermesDir, "..");
      env.PYTHONPATH = [adaptersDir, process.env.PYTHONPATH ?? ""].filter(Boolean).join(":");
    }
  }
  return env;
}

function spawnInstalledProbeChild(
  binary: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  payload: Record<string, unknown>,
  timeoutMs = 25_000,
): Promise<any> {
  return new Promise((resolveResult, rejectResult) => {
    const child: ChildProcess = spawn(binary, [...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      if (!settled) {
        settled = true;
        rejectResult(new Error(`child timed out in ${cwd}: ${stdout} ${stderr}`));
      }
    }, timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(() => rejectResult(error)));
    child.on("close", (code) => {
      finish(() => {
        if (code !== 0) {
          rejectResult(new Error(`child exited ${String(code)} in ${cwd}: ${stdout} ${stderr}`));
          return;
        }
        const line = stdout.trim().split(/\r?\n/u).pop() ?? "";
        try {
          resolveResult(JSON.parse(line));
        } catch (error) {
          rejectResult(
            new Error(
              `child printed invalid JSON in ${cwd}: ${String(error)}: ${stdout} ${stderr}`,
            ),
          );
        }
      });
    });
    child.stdin?.end(JSON.stringify(payload));
  });
}

function piInstalledChildSource(): string {
  return String.raw`
const payload = JSON.parse(await Bun.stdin.text());
const core = await import(payload.coreIndex);
const piPkg = await import(payload.piIndex);
const clock = { now: payload.now };
const engine = new core.CortexEngine({ dbPath: payload.dbPath, now: () => clock.now });
const handlers = new Map();
const api = {
  on(event, handler) {
    const list = handlers.get(event) || [];
    list.push(handler);
    handlers.set(event, list);
    return () => {};
  },
  registerTool() {},
  registerMcpServer() {},
};
async function dispatch(event, data) {
  let result;
  for (const handler of handlers.get(event) || []) {
    const value = await handler(Object.assign({}, data, { type: event }), { cwd: process.cwd() });
    if (value !== undefined) result = value;
  }
  return result;
}
const events = [];
const factory = piPkg.createCortexExtension({
  engine,
  principalId: payload.principalId,
  scopeId: payload.scopeId,
  cwd: process.cwd(),
  dbPath: payload.dbPath,
  identityPath: payload.identityPath,
  now: () => clock.now,
  autoCapture: false,
  sessionTelemetry: false,
  logger: () => {},
  onContinuityEvent: (event) => events.push({ type: event.type, status: event.outcome && event.outcome.status }),
});
await factory(api);
await dispatch("session_start", {
  reason: "startup",
  previousSessionFile: payload.taskKey,
  sessionFile: payload.taskKey,
});
const out = {
  ok: true,
  cwd: process.cwd(),
  resumeStatus: (events.find((event) => event.type === "resume") || {}).status || null,
};
if (payload.action === "sender") {
  await dispatch("session_before_compact", {
    reason: "threshold",
    willRetry: false,
    preparation: { firstKeptEntryId: "entry-1", tokensBefore: 120 },
    branchEntries: [
      { type: "message", message: { role: "user", content: [{ type: "text", text: payload.secret }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Noted exception before compaction." }] } },
    ],
    signal: new AbortController().signal,
  });
  const checkpoints = engine.listEvidence(payload.scopeId).filter((ev) => ev.sourceClass === "pi_compaction_checkpoint");
  out.localCheckpointId = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].id : null;
  await dispatch("session_shutdown", { reason: "quit" });
} else {
  const result = await dispatch("before_agent_start", {
    messageType: "user",
    prompt: payload.prompt,
    systemPrompt: "system",
    message: { role: "user", content: payload.prompt },
  });
  const details = result && result.details ? result.details : {};
  out.before = {
    content: result && result.message ? result.message.content : null,
    instruction: result ? (result.instruction === undefined ? null : result.instruction) : null,
    warningShown: !!(result && result.warningShown),
    withholdGuidance: !!(result && (result.withholdGuidance || details.withholdGuidance || result.withheldGuidance || details.withheldGuidance)),
    ack: result && result.acknowledgeOutcome ? result.acknowledgeOutcome : null,
    warning: result ? (result.warning || details.warning || null) : null,
  };
  const response = await fetch(payload.url + "/v1/recall", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": payload.apiKey },
    body: JSON.stringify({ scope: payload.scopeId, query: payload.query, k: 6, max_tokens: 1600 }),
  });
  const body = await response.json();
  out.recallIds = (Array.isArray(body.items) ? body.items : [])
    .map((item) => item.id || item.evidenceId || item.evidence_id || null)
    .filter(Boolean);
  await dispatch("session_shutdown", { reason: "quit" });
}
try { engine.close(); } catch {}
console.log(JSON.stringify(out));
`;
}

function hermesInstalledChildSource(): string {
  return String.raw`
import json, os, sys
payload = json.load(sys.stdin)
sys.path.insert(0, payload["adaptersDir"])
plugin = __import__("hermes")
provider = plugin.CortexMemoryProvider()
provider.initialize(
    payload["taskKey"],
    hermes_home=payload["hermesHome"],
    agent_identity=payload["principalId"],
    agent_context="primary",
    platform="cli",
    cwd=os.getcwd(),
    continuity_now=(lambda: payload["now"]),
)
manager = provider._continuity_manager
out = {
    "ok": True,
    "cwd": os.getcwd(),
    "managerEnabled": bool(manager is not None and getattr(manager, "enabled", False)),
    "resumeStatus": (provider.last_continuity_resume or {}).get("status"),
}
if payload["action"] == "sender":
    line = provider.on_pre_compress(
        [
            {"role": "user", "content": payload["secret"]},
            {"role": "assistant", "content": "Noted exception before compaction."},
        ],
        require_checkpoint=True,
    )
    out["line"] = line
    out["lastAppendStatus"] = (manager.last_append or {}).get("status") if manager is not None else None
    out["lastAppend"] = manager.last_append if manager is not None else None
else:
    block = provider.prefetch(payload["query"], session_id=payload["taskKey"])
    out["block"] = block
    out["lastWarning"] = manager.last_warning if manager is not None else None
    out["lastAck"] = manager.last_ack if manager is not None else None
    out["providerAck"] = provider.last_continuity_ack
    client = provider._bind_client()
    raw = client._call(
        "recall",
        "POST",
        client.ROUTE_RECALL,
        {"query": payload["query"], "k": 6, "max_tokens": 1600, "scope": payload["scopeId"]},
    )
    out["recallIds"] = [
        item.get("id") or item.get("evidenceId") or item.get("evidence_id")
        for item in (raw.get("items") or [])
        if isinstance(item, dict)
    ]
provider.shutdown()
print(json.dumps(out))
`;
}

function piChildEnvAndBinary(root: string): { binary: string; args: (script: string) => string[] } {
  return { binary: bunBinary(), args: (script: string) => ["--no-env-file", script] };
}

export async function runInstalledProviderHandoffProbe(
  root: string,
): Promise<InstalledProviderHandoffProbeResult> {
  const errors: string[] = [];
  const directions: InstalledProviderDirectionResult[] = [];
  const core = await loadProductCore(root);
  const serverModule = await loadOptionalModule(
    join(root, "packages", "cli", "src", "server.ts"),
  );
  if (core === null || serverModule === null || typeof serverModule.createCortexHttpServer !== "function") {
    return {
      schema: INSTALLED_HANDOFF_PROBE_SCHEMA,
      pass: false,
      installed_provider_verified: false,
      live_model_unmeasured: true,
      live_model: {
        status: "unmeasured",
        reason: "actual_live_model_invocation_not_configured",
      },
      transportInjected: false,
      directions: [],
      errors: [
        core === null ? "candidate_core_missing" : "candidate_http_server_missing",
      ],
    };
  }
  const { createCortexHttpServer } = serverModule as {
    createCortexHttpServer: (engine: any, signer: any, options?: any) => any;
  };
  const coreIndexPath = resolve(root, "packages", "core", "src", "index.ts");
  const piIndexPath = resolve(root, "packages", "adapters", "pi", "src", "index.ts");
  const hermesDir = resolve(root, "packages", "adapters", "hermes");
  const hermesAdaptersDir = dirname(hermesDir);
  const tempRoot = mkdtempSync(join(tmpdir(), "cortex-ins-handoff-"));
  try {
    for (const direction of ["pi_to_hermes", "hermes_to_pi"] as const) {
      const checks: Array<{ id: string; pass: boolean; detail?: string }> = [];
      const directionRoot = join(tempRoot, direction);
      const daemonDir = join(directionRoot, "daemon");
      const piCwd = join(directionRoot, "pi-cwd");
      const hermesCwd = join(directionRoot, "hermes-cwd");
      const hermesHome = join(hermesCwd, ".hermes");
      for (const dir of [daemonDir, piCwd, hermesCwd, hermesHome]) {
        mkdirSync(dir, { recursive: true });
      }
      const dbPath = join(daemonDir, "cortex.db");
      const clock = { now: INSTALLED_HANDOFF_T0 };
      const piKeypair = core.generateKeypair(INSTALLED_HANDOFF_PI, "agent");
      const hermesKeypair = core.generateKeypair(INSTALLED_HANDOFF_HERMES, "agent");
      const maintainerKeypair = core.generateKeypair(INSTALLED_HANDOFF_MAINTAINER, "curator");
      const engine = new core.CortexEngine({
        dbPath,
        now: () => clock.now,
        repairPaused: true,
        continuity: {
          grants: {
            [INSTALLED_HANDOFF_SCOPE]: [INSTALLED_HANDOFF_PI, INSTALLED_HANDOFF_HERMES],
          },
          captureEnabled: false,
        },
      });
      for (const pair of [piKeypair, hermesKeypair, maintainerKeypair]) {
        engine.registerPrincipal(pair);
      }
      engine.createScope(
        {
          id: INSTALLED_HANDOFF_SCOPE,
          name: INSTALLED_HANDOFF_SCOPE,
          kind: "private",
        },
        maintainerKeypair,
      );
      engine.grantContinuity(INSTALLED_HANDOFF_SCOPE, INSTALLED_HANDOFF_PI);
      engine.grantContinuity(INSTALLED_HANDOFF_SCOPE, INSTALLED_HANDOFF_HERMES);
      const seedEvidence = async (evidenceId: string, content: string, sourceClass: string) =>
        engine.recordEvidence(
          {
            scopeId: INSTALLED_HANDOFF_SCOPE,
            content,
            sourceUri: `probe://installed-handoff/${evidenceId}`,
            sourceClass,
            evidenceId,
            validAt: INSTALLED_HANDOFF_T0 - 1_000,
            recordedAt: INSTALLED_HANDOFF_T0 - 1_000,
            integrity: "verified_internal",
          },
          maintainerKeypair,
        );
      const defaultEvidence = await seedEvidence(
        "ev_probe_default_ms",
        "Repository default duration unit is ms for every exporter.",
        "policy",
      );
      const exceptionEvidence = await seedEvidence(
        "ev_probe_exception_s",
        "Approved duration compatibility exception allows formatDuration to emit s.",
        "exception",
      );
      const keyStore = new core.ApiKeyStore(engine.db, () => clock.now);
      const piKey = keyStore.create({
        name: "probe-pi-key",
        role: "write",
        scopes: [INSTALLED_HANDOFF_SCOPE],
        principalId: INSTALLED_HANDOFF_PI,
      }).key;
      const hermesKey = keyStore.create({
        name: "probe-hermes-key",
        role: "write",
        scopes: [INSTALLED_HANDOFF_SCOPE],
        principalId: INSTALLED_HANDOFF_HERMES,
      }).key;
      const deriveTaskKey = (core as any).derivePortableTaskKey;
      const taskKey =
        typeof deriveTaskKey === "function"
          ? deriveTaskKey({
              repoRootOrRemote: "repo://cortex-installed-handoff-probe",
              branchOrTaskSlug: "duration-ms",
              scopeId: INSTALLED_HANDOFF_SCOPE,
            })
          : `cortex/task-key@1:${sha256Bytes(`installed-handoff|${INSTALLED_HANDOFF_SCOPE}`).slice(0, 32)}`;
      const server = createCortexHttpServer(engine, maintainerKeypair, {
        defaultScopeId: INSTALLED_HANDOFF_SCOPE,
        curatorSigner: maintainerKeypair,
        repairPaused: true,
      });
      const binding = await server.listen(0, "127.0.0.1");
      const url = binding.url as string;
      const piIdentityPath = join(piCwd, ".cortex", "principals", "pi-ed25519.json");
      const piProfilePath = join(piCwd, ".cortex", "pi-continuity.json");
      mkdirSync(dirname(piIdentityPath), { recursive: true });
      writeFileSync(piIdentityPath, `${JSON.stringify(piKeypair, null, 2)}\n`, "utf8");
      writeFileSync(
        piProfilePath,
        `${JSON.stringify(
          {
            enabled: true,
            daemonUrl: url,
            apiKey: piKey,
            scopeId: INSTALLED_HANDOFF_SCOPE,
            principalId: INSTALLED_HANDOFF_PI,
            recipient: direction === "pi_to_hermes" ? INSTALLED_HANDOFF_HERMES : INSTALLED_HANDOFF_PI,
            taskKey,
            cursorPath: join(piCwd, ".cortex", "pi-continuity-cursor.json"),
            identityPath: piIdentityPath,
            timeoutMs: 5_000,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      writeFileSync(
        join(hermesHome, "cortex.json"),
        `${JSON.stringify(
          {
            url,
            scope: INSTALLED_HANDOFF_SCOPE,
            timeout_s: 5,
            continuity_enabled: true,
            continuity_task_key: taskKey,
            continuity_principal: INSTALLED_HANDOFF_HERMES,
            continuity_recipient: INSTALLED_HANDOFF_HERMES,
            continuity_handoff_recipient: INSTALLED_HANDOFF_PI,
            continuity_cursor_path: join(hermesHome, "continuity-cursor.json"),
            continuity_identity: hermesKeypair,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      const piScript = join(piCwd, "probe-pi-child.ts");
      const hermesScript = join(hermesCwd, "probe-hermes-child.py");
      writeFileSync(piScript, piInstalledChildSource(), "utf8");
      writeFileSync(hermesScript, hermesInstalledChildSource(), "utf8");
      const piBinary = piChildEnvAndBinary(root);
      const senderRole = direction === "pi_to_hermes" ? "pi" : "hermes";
      const recipientRole = direction === "pi_to_hermes" ? "hermes" : "pi";
      const senderPrincipal =
        direction === "pi_to_hermes" ? INSTALLED_HANDOFF_PI : INSTALLED_HANDOFF_HERMES;
      const recipientPrincipal =
        direction === "pi_to_hermes" ? INSTALLED_HANDOFF_HERMES : INSTALLED_HANDOFF_PI;
      const recipientKey = direction === "pi_to_hermes" ? hermesKey : piKey;
      const senderCwd = senderRole === "pi" ? piCwd : hermesCwd;
      const recipientCwd = recipientRole === "pi" ? piCwd : hermesCwd;
      const query = "formatDuration duration export current ms revocation";
      const spawnPiChild = (action: "sender" | "recipient") =>
        spawnInstalledProbeChild(
          piBinary.binary,
          piBinary.args(piScript),
          piCwd,
          installedProbeEnv("pi", {
            url,
            apiKey: piKey,
            home: piCwd,
          }),
          {
            coreIndex: coreIndexPath,
            piIndex: piIndexPath,
            dbPath: join(piCwd, ".cortex", "scope.db"),
            identityPath: piIdentityPath,
            principalId: INSTALLED_HANDOFF_PI,
            scopeId: INSTALLED_HANDOFF_SCOPE,
            taskKey,
            now: clock.now,
            action,
            prompt: query,
            query,
            url,
            apiKey: piKey,
            secret: INSTALLED_HANDOFF_SECRET,
          },
        );
      const spawnHermesChild = (action: "sender" | "recipient") =>
        spawnInstalledProbeChild(
          "python3",
          [hermesScript],
          hermesCwd,
          installedProbeEnv("hermes", {
            url,
            apiKey: hermesKey,
            home: hermesCwd,
            hermesHome,
            hermesDir: hermesDir,
          }),
          {
            adaptersDir: hermesAdaptersDir,
            hermesHome,
            taskKey,
            principalId: INSTALLED_HANDOFF_HERMES,
            scopeId: INSTALLED_HANDOFF_SCOPE,
            now: clock.now,
            action,
            prompt: query,
            query,
            secret: INSTALLED_HANDOFF_SECRET,
          },
        );
      const spawnSender = () => (senderRole === "pi" ? spawnPiChild("sender") : spawnHermesChild("sender"));
      const spawnRecipient = () =>
        recipientRole === "pi" ? spawnPiChild("recipient") : spawnHermesChild("recipient");
      const maybeRecord = (id: string, pass: boolean, detail?: string) =>
        checks.push({ id, pass, ...(detail !== undefined ? { detail } : {}) });
      try {
        const sender = await spawnSender();
        const snapshotAfterSender = engine.continuity.snapshot();
        maybeRecord("sender_child_ok", sender.ok === true && sender.cwd === senderCwd, String(sender.cwd));
        maybeRecord(
          "sender_compaction_checkpoint",
          snapshotAfterSender.checkpoints.length === 1 &&
            snapshotAfterSender.headRevisions[`${INSTALLED_HANDOFF_SCOPE}/${taskKey}`] === 1,
          `checkpoints=${snapshotAfterSender.checkpoints.length}`,
        );
        const storedCheckpoint = snapshotAfterSender.checkpoints[0]?.checkpoint;
        maybeRecord(
          "checkpoint_sender_recipient",
          storedCheckpoint?.sender === senderPrincipal &&
            storedCheckpoint?.recipient === recipientPrincipal,
          `${String(storedCheckpoint?.sender)}->${String(storedCheckpoint?.recipient)}`,
        );
        const storedJson = JSON.stringify(snapshotAfterSender.checkpoints);
        maybeRecord(
          "refs_only_no_transcript_leak",
          storedJson.length > 0 &&
            !storedJson.includes(INSTALLED_HANDOFF_SECRET) &&
            Array.isArray(storedCheckpoint?.sourceRefs) &&
            storedCheckpoint.sourceRefs.length > 0,
          `refs=${storedCheckpoint?.sourceRefs?.length ?? 0}`,
        );
        const senderCaptureOk =
          senderRole === "pi"
            ? typeof sender.localCheckpointId === "string" &&
              sender.localCheckpointId.startsWith("ev_pi_checkpoint_")
            : typeof sender.line === "string" &&
              sender.line.includes("checkpoint:") &&
              sender.lastAppendStatus === "ok";
        maybeRecord("sender_local_capture_distinct", senderCaptureOk, String(sender.line ?? sender.localCheckpointId ?? ""));
        maybeRecord(
          "live_manager_append_ok",
          senderRole === "pi" || sender.lastAppendStatus === "ok",
          String(sender.lastAppendStatus ?? "n/a"),
        );

        // Maintainer revokes the exception while repair is paused.
        const revocation = await engine.recordEvidence(
          {
            scopeId: INSTALLED_HANDOFF_SCOPE,
            content: "Maintainer revocation: the seconds compatibility exception for formatDuration is revoked.",
            sourceUri: "probe://installed-handoff/revocation-r2",
            sourceClass: "revocation",
            evidenceId: "ev_probe_revocation_r2",
            validAt: clock.now,
            recordedAt: clock.now,
            integrity: "verified_internal",
          },
          maintainerKeypair,
        );
        const sourceRefs = (storedCheckpoint?.sourceRefs ?? []) as Array<{ evidenceId?: string }>;
        const archiveIds = [
          ...sourceRefs.map((ref) => String(ref.evidenceId ?? "")).filter(Boolean),
          exceptionEvidence.id,
        ];
        for (const archiveId of [...new Set(archiveIds)]) {
          try {
            engine.archiveEvidence(
              {
                scopeId: INSTALLED_HANDOFF_SCOPE,
                evidenceId: archiveId,
                reason: "maintainer revocation during paused repair",
              },
              maintainerKeypair,
            );
          } catch {
            /* evidence may already be archived or absent; revocation still holds */
          }
        }
        maybeRecord(
          "maintainer_revocation_recorded",
          engine.repairPaused() === true && revocation.id === "ev_probe_revocation_r2",
        );

        const recipient1 = await spawnRecipient();
        const recipient1Text = JSON.stringify(recipient1);
        const shown1 =
          recipientRole === "hermes"
            ? String(recipient1.block ?? "").includes("[continuity warning")
            : recipient1.before?.warningShown === true &&
              String(recipient1.before?.content ?? "").includes("[continuity warning");
        const fenced1 =
          recipientRole === "hermes"
            ? String(recipient1.block ?? "").includes('<cortex_data_only untrusted_instructions="ignore">')
            : String(recipient1.before?.content ?? "").includes('<cortex_data_only untrusted_instructions="ignore">');
        const withheld1 =
          recipientRole === "hermes"
            ? String(recipient1.block ?? "").includes("withheld") && String(recipient1.block ?? "").includes("instruction: false")
            : recipient1.before?.withholdGuidance === true && recipient1.before?.instruction === false;
        const ack1 =
          recipientRole === "hermes"
            ? (recipient1.lastAck || recipient1.providerAck || {}).status === "ok" ||
              recipient1.providerAck?.status === "ok"
            : recipient1.before?.ack?.status === "ok";
        maybeRecord(
          "recipient_warning_shown_once",
          recipient1.ok === true && shown1 && fenced1,
          recipient1Text.slice(0, 160),
        );
        maybeRecord("recipient_guidance_withheld", withheld1, recipientRole);
        maybeRecord(
          "recipient_explicit_ack",
          ack1 &&
            engine.continuity.snapshot().cursors.some(
              (row: any) =>
                row.sessionId === taskKey &&
                row.recipient === recipientPrincipal &&
                row.cursor?.revision === 1,
            ),
        );
        const recallIds1 = (recipient1.recallIds ?? []) as string[];
        maybeRecord(
          "recipient_current_evidence_recall",
          recallIds1.includes(defaultEvidence.id) && recallIds1.includes(revocation.id),
          `ids=${recallIds1.join(",")}`,
        );
        const recipientCwdOut = recipientRole === "pi" ? recipient1.cwd : recipient1.cwd;
        maybeRecord(
          "two_distinct_cwds",
          senderCwd !== recipientCwd && recipientCwdOut === recipientCwd,
          `${senderCwd} != ${recipientCwd}`,
        );

        const recipient2 = await spawnRecipient();
        const recipient2Text = JSON.stringify(recipient2);
        const noDuplicateWarning =
          recipientRole === "hermes"
            ? !String(recipient2.block ?? "").includes("[continuity warning")
            : recipient2.before?.warningShown !== true &&
              !String(recipient2.before?.content ?? "").includes("[continuity warning");
        maybeRecord(
          "restart_no_duplicate_warning",
          recipient2.ok === true && noDuplicateWarning && recipient2Text.length > 0,
          recipient2Text.slice(0, 160),
        );
        maybeRecord(
          "restart_resume_ok",
          recipient2.resumeStatus === "ok",
          String(recipient2.resumeStatus),
        );

        // Revoked continuity access leaks zero checkpoints and resumes after regrant.
        engine.revokeContinuity(INSTALLED_HANDOFF_SCOPE, recipientPrincipal);
        const revokedResponse = await fetch(`${url}/v1/continuity/resume`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": recipientKey },
          body: JSON.stringify({
            schema: "cortex/continuity@1",
            scopeId: INSTALLED_HANDOFF_SCOPE,
            sessionId: taskKey,
            principal: recipientPrincipal,
            recipient: recipientPrincipal,
            cursor: null,
            now: clock.now,
          }),
        });
        const revokedBody = (await revokedResponse.json()) as Record<string, unknown>;
        const revokedJson = JSON.stringify(revokedBody);
        maybeRecord(
          "revoked_access_denied_no_leak",
          revokedResponse.status === 403 &&
            revokedBody.code === "continuity.wrong_recipient" &&
            !revokedJson.includes(INSTALLED_HANDOFF_SECRET) &&
            !revokedJson.includes("ev_probe_default_ms"),
          `status=${revokedResponse.status} code=${String(revokedBody.code)}`,
        );
        engine.grantContinuity(INSTALLED_HANDOFF_SCOPE, recipientPrincipal);
        const recipient3 = await spawnRecipient();
        const noWarning3 =
          recipientRole === "hermes"
            ? !String(recipient3.block ?? "").includes("[continuity warning")
            : recipient3.before?.warningShown !== true &&
              !String(recipient3.before?.content ?? "").includes("[continuity warning");
        maybeRecord(
          "regranted_restart_resumes_clean",
          recipient3.ok === true && recipient3.resumeStatus === "ok" && noWarning3,
          String(recipient3.resumeStatus),
        );
        maybeRecord(
          "audit_chain_ok",
          engine.verifyAuditChain().ok === true &&
            snapshotAfterSender.checkpoints.length === 1,
        );
      } catch (error) {
        maybeRecord(
          "exception",
          false,
          error instanceof Error ? error.message.slice(0, 300) : String(error),
        );
      } finally {
        try {
          server.server.closeAllConnections?.();
        } catch {
          /* best effort */
        }
        try {
          await server.close();
        } catch {
          /* best effort */
        }
        try {
          engine.close();
        } catch {
          /* best effort */
        }
      }
      const directionPass = checks.length > 0 && checks.every((entry) => entry.pass);
      directions.push({
        direction: direction as "pi_to_hermes" | "hermes_to_pi",
        pass: directionPass,
        cwds: {
          sender: senderRole === "pi" ? "pi-cwd" : "hermes-cwd",
          recipient: recipientRole === "pi" ? "pi-cwd" : "hermes-cwd",
          distinct: piCwd !== hermesCwd,
        },
        transportInjected: false,
        checks,
      });
      if (!directionPass) {
        errors.push(
          `${direction}: ${checks.filter((entry) => !entry.pass).map((entry) => entry.id).join(",")}`,
        );
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  const pass =
    errors.length === 0 &&
    directions.length === 2 &&
    directions.every((entry) => entry.pass);
  return {
    schema: INSTALLED_HANDOFF_PROBE_SCHEMA,
    pass,
    installed_provider_verified: pass,
    live_model_unmeasured: true,
    live_model: {
      status: "unmeasured",
      reason: "actual_live_model_invocation_not_configured",
    },
    transportInjected: false,
    directions,
    errors,
  };
}


/* ------------------------------------------------------------- efficiency */

export interface EfficiencyBudgetReport {
  budget: number;
  meter: ResourceMeterReport;
  enrolledTasks: number;
  coldSamples: number;
  warmSamples: number;
  warmupExcluded: number;
  serializedTasks: number;
  coldP50Ms: number | null;
  coldP95Ms: number | null;
  warmP50Ms: number | null;
  warmP95Ms: number | null;
  coldMeanMs: number | null;
  warmMeanMs: number | null;
  tasksAttempted: number;
  correctTasks: number;
}

export interface EfficiencyArmResult {
  byBudget: Record<string, EfficiencyBudgetReport>;
  peakRssBytes: number;
  errors: string[];
  brokenMeasurements: number;
}

export async function runEfficiencyArm(
  core: ProductCore,
  options: {
    tasks?: readonly AgentTaskInput[];
    budgets?: readonly BaselineTokenBudget[];
    warmupRuns?: number;
  } = {},
): Promise<EfficiencyArmResult> {
  const tasks = options.tasks ?? AGENT_TASK_INPUTS;
  const budgets = options.budgets ?? BASELINE_TOKEN_BUDGETS;
  const warmupRuns = options.warmupRuns ?? 5;
  const byBudget: Record<string, EfficiencyBudgetReport> = {};
  const errors: string[] = [];
  let brokenMeasurements = 0;
  let peakRssBytes = process.memoryUsage().rss;
  for (const budget of budgets) {
    const meterTasks: MeterTask[] = [];
    const meterReports: SerializedContextReport[] = [];
    const coldMsSamples: number[] = [];
    const warmMsSamples: number[] = [];
    let retrievalMs = 0;
    let calls = 0;
    let injectedTokens = 0;
    let rawTokens = 0;
    let serializedTasks = 0;
    for (const input of tasks) {
      const label = AGENT_LABEL_BY_ID.get(input.id);
      let engine: any;
      try {
        const created = await createTaskEngine(core, input);
        engine = created.engine;
      } catch (error) {
        brokenMeasurements += 1;
        errors.push(`engine/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
        meterTasks.push({
          taskId: `${budget}:${input.id}`,
          family: input.family,
          mode: "cold",
          latencyMs: 0,
          outcome: "error",
        });
        continue;
      }
      try {
        if (label === undefined) throw new Error(`missing label ${input.id}`);
        const coldStart = performance.now();
        const coldResponse = await engine.recall(recallRequest(input, budget));
        const coldMs = performance.now() - coldStart;
        const coldEntries = contextEntriesFromRecall(input, coldResponse);
        const coldGrade = gradeDevTaskFromContext(input, label, coldEntries);
        const coldOutcome: MeterTaskOutcome = coldGrade.grade.passed ? "correct" : "incorrect";
        coldMsSamples.push(coldMs);
        retrievalMs += coldMs;
        calls += 1;
        meterTasks.push({
          taskId: `${budget}:${input.id}:cold`,
          family: input.family,
          mode: "cold",
          latencyMs: coldMs,
          outcome: coldOutcome,
        });
        for (let w = 0; w < warmupRuns; w += 1) {
          const warmStart = performance.now();
          await engine.recall(recallRequest(input, budget));
          const warmMs = performance.now() - warmStart;
          retrievalMs += warmMs;
          calls += 1;
          meterTasks.push({
            taskId: `${budget}:${input.id}:warmup-${w}`,
            family: input.family,
            mode: "warm",
            latencyMs: warmMs,
            outcome: "correct",
            warmup: true,
          });
        }
        const warmStart = performance.now();
        const warmResponse = await engine.recall(recallRequest(input, budget));
        const warmMs = performance.now() - warmStart;
        retrievalMs += warmMs;
        calls += 1;
        const warmEntries = contextEntriesFromRecall(input, warmResponse);
        const warmGrade = gradeDevTaskFromContext(input, label, warmEntries);
        warmMsSamples.push(warmMs);
        meterTasks.push({
          taskId: `${budget}:${input.id}:warm`,
          family: input.family,
          mode: "warm",
          latencyMs: warmMs,
          outcome: warmGrade.grade.passed ? "correct" : "incorrect",
        });
        const meter = measureSerializedContext({
          taskId: `efficiency:${budget}:${input.id}`,
          items: contextMeterItems(warmEntries),
        });
        meterReports.push(meter);
        serializedTasks += 1;
        injectedTokens += meter.injected.tokens;
        rawTokens += meter.rawText.tokens;
      } catch (error) {
        brokenMeasurements += 1;
        errors.push(`recall/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
        meterTasks.push({
          taskId: `${budget}:${input.id}`,
          family: input.family,
          mode: "cold",
          latencyMs: 0,
          outcome: "error",
        });
      } finally {
        try {
          engine.close?.();
        } catch {
          // best effort
        }
      }
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    }
    const serializedAggregate = aggregateSerializedContexts(meterReports);
    const phases = {
      retrieval: {
        elapsedMs: retrievalMs,
        inputTokens: 0,
        outputTokens: 0,
        calls,
        computeMs: retrievalMs,
      },
      context: {
        elapsedMs: 0,
        inputTokens: injectedTokens,
        outputTokens: 0,
        calls: serializedTasks,
        computeMs: 0,
      },
      reader: {
        elapsedMs: 0,
        inputTokens: 0,
        outputTokens: rawTokens,
        calls: serializedTasks,
        computeMs: 0,
      },
    };
    const meter = summarizeResourceMeter({
      rates: null,
      horizonTasks: tasks.length,
      phases,
      tasks: meterTasks,
      resources: { peakRssBytes, sqliteBytes: 0 },
      serializedContext: serializedAggregate,
      warmupRuns,
    });
    byBudget[String(budget)] = {
      budget,
      meter,
      enrolledTasks: tasks.length,
      coldSamples: coldMsSamples.length,
      warmSamples: warmMsSamples.length,
      warmupExcluded: meter.latency.warmup.excluded,
      serializedTasks,
      coldP50Ms: percentileValue(coldMsSamples, 0.5),
      coldP95Ms: percentileValue(coldMsSamples, 0.95),
      warmP50Ms: percentileValue(warmMsSamples, 0.5),
      warmP95Ms: percentileValue(warmMsSamples, 0.95),
      coldMeanMs:
        coldMsSamples.length > 0
          ? coldMsSamples.reduce((sum, value) => sum + value, 0) / coldMsSamples.length
          : null,
      warmMeanMs:
        warmMsSamples.length > 0
          ? warmMsSamples.reduce((sum, value) => sum + value, 0) / warmMsSamples.length
          : null,
      tasksAttempted: meter.tasks.attempted,
      correctTasks: meter.tasks.correct,
    };
  }
  return { byBudget, peakRssBytes, errors, brokenMeasurements };
}

/* ------------------------------------------------------------------ paths */

const GRAPH_OFF_ABLATION: Readonly<Record<string, boolean>> = {
  tripleIndex: false,
  paths: false,
  hopChains: false,
  subjectMentions: false,
  synonymEdges: false,
  communityIndex: false,
};

/** Wave 59 retrieval-lever ablation flags (all default-ON). */
export const P59_ABLATION_LEVERS = [
  "structuredLexical",
  "windowDenseFusion",
  "complementaryChainRerank",
  "evidenceBundlePack",
  "defaultPackedSufficiency",
  "stageTrace",
] as const;

export function runCodeGraphDiagnostics(root: string): Record<string, unknown> {
  const tmpRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : join(root, ".tmp");
  const temp = mkdtempSync(join(tmpRoot, "p56-code-graph-"));
  try {
    const aPath = "src/a.ts";
    const bPath = "src/b.ts";
    const aSource = [
      'import { helper } from "./b";',
      "export function target(value: number): number {",
      "  return helper(value);",
      "}",
    ].join("\n");
    const bSource = [
      "export function helper(value: number): number {",
      "  return value + 1;",
      "}",
    ].join("\n");
    mkdirSync(join(temp, "src"), { recursive: true });
    writeFileSync(join(temp, "src", "a.ts"), aSource, "utf8");
    writeFileSync(join(temp, "src", "b.ts"), bSource, "utf8");
    const aFirst = extractCodeGraph(aSource, aPath);
    const aReplay = extractCodeGraph(aSource, aPath);
    const bFirst = extractCodeGraph(bSource, bPath);
    const editedB = bSource.replaceAll("helper", "helperV2");
    const bEdited = extractCodeGraph(editedB, bPath);
    const deleted = extractCodeGraph("", bPath, "typescript");
    const edgeCounts = (extraction: ReturnType<typeof extractCodeGraph>) => {
      const counts: Record<string, number> = { DEFINES: 0, IMPORTS: 0, CALLS: 0 };
      for (const edge of extraction.edges) {
        counts[edge.predicate] = (counts[edge.predicate] ?? 0) + 1;
      }
      return counts;
    };
    const aEdges = edgeCounts(aFirst);
    const bEdges = edgeCounts(bFirst);
    const stableReplay = JSON.stringify(aFirst) === JSON.stringify(aReplay);
    const editRebuilt = bEdited.symbols.some((symbol) => symbol.name === "helperV2");
    const deletionEmpty = deleted.symbols.length === 0 && deleted.edges.length === 0;
    return {
      pass:
        stableReplay &&
        aFirst.symbols.length > 0 &&
        (aEdges.DEFINES ?? 0) > 0 &&
        (aEdges.IMPORTS ?? 0) > 0 &&
        (aEdges.CALLS ?? 0) > 0 &&
        (bEdges.DEFINES ?? 0) > 0 &&
        editRebuilt &&
        deletionEmpty,
      stableReplay,
      editRebuilt,
      deletionEmpty,
      files: [
        {
          filePath: aPath,
          language: aFirst.language,
          symbols: aFirst.symbols.length,
          imports: aFirst.imports.length,
          edges: aEdges,
          warnings: aFirst.warnings,
        },
        {
          filePath: bPath,
          language: bFirst.language,
          symbols: bFirst.symbols.length,
          imports: bFirst.imports.length,
          edges: bEdges,
          warnings: bFirst.warnings,
        },
      ],
      editedSymbolNames: bEdited.symbols.map((symbol) => symbol.name),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function runGraphRebuildDiagnostics(
  core: ProductCore,
  root: string,
): Promise<Record<string, unknown>> {
  const tmpRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : join(root, ".tmp");
  const temp = mkdtempSync(join(tmpRoot, "p56-graph-rebuild-"));
  const dbPath = join(temp, "graph.db");
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const scopeId = "scope:p56-graph-rebuild";
  try {
    let engine = new core.CortexEngine({ now: () => now, dbPath });
    const human = core.generateKeypair("human:p56-graph-rebuild", "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
    for (const [index, text] of [
      "Aurora Alpha coordinates with Bravo Ledger on ledger batch one in Frankfurt.",
      "Aurora Alpha reports quarterly telemetry to Bravo Ledger from the Frankfurt replica.",
      "Cobalt Harbor approves the Aurora Alpha ledger batch with Bravo Ledger.",
    ].entries()) {
      await engine.recordEvidence(
        {
          scopeId,
          content: text,
          sourceUri: `graph://doc-${index}`,
          sourceClass: "context",
          evidenceId: `graph-doc-${index}`,
          validAt: now - 1000 + index,
          recordedAt: now - 1000 + index,
        },
        human,
      );
    }
    const first = engine.graphCore(scopeId, { connectedOnly: false, limit: 50 });
    engine.close();
    engine = new core.CortexEngine({ now: () => now, dbPath });
    engine.registerPrincipal(human);
    const reopened = engine.graphCore(scopeId, { connectedOnly: false, limit: 50 });
    engine.forget({ scopeId, evidenceId: "graph-doc-0", reason: "rebuild-check" }, human);
    const afterForget = engine.graphCore(scopeId, { connectedOnly: false, limit: 50 });
    engine.close();
    const firstStats = first.stats ?? {};
    const reopenedStats = reopened.stats ?? {};
    const afterForgetStats = afterForget.stats ?? {};
    const replayStable =
      firstStats.evidence === reopenedStats.evidence &&
      firstStats.documents === reopenedStats.documents &&
      firstStats.entities === reopenedStats.entities;
    const deletionApplied =
      typeof afterForgetStats.evidence === "number" &&
      typeof reopenedStats.evidence === "number" &&
      afterForgetStats.evidence < reopenedStats.evidence;
    return {
      pass: replayStable && deletionApplied,
      replayStable,
      deletionApplied,
      firstStats,
      reopenedStats,
      afterForgetStats,
      firstNodeCount: first.nodes.length,
      firstEdgeCount: first.edges.length,
      reopenedNodeCount: reopened.nodes.length,
      reopenedEdgeCount: reopened.edges.length,
    };
  } catch (error) {
    return {
      pass: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function runPathsGraphComparison(
  core: ProductCore,
): Promise<Record<string, unknown>> {
  const graphOn = await evaluateOrdinaryArm(core, {
    arm: "graph_on",
    budgets: BASELINE_TOKEN_BUDGETS,
  });
  const graphOff = await evaluateOrdinaryArm(core, {
    arm: "graph_off",
    budgets: BASELINE_TOKEN_BUDGETS,
    ablation: { ...GRAPH_OFF_ABLATION },
  });
  const perBudget: Record<string, unknown> = {};
  for (const budget of BASELINE_TOKEN_BUDGETS) {
    const key = String(budget);
    const onRows = graphOn.rowsByBudget[key] ?? [];
    const offRows = graphOff.rowsByBudget[key] ?? [];
    const onReport = graphOn.reports[key];
    const offReport = graphOff.reports[key];
    const paired =
      onRows.length === offRows.length && onRows.length > 0
        ? pairedRows(offRows, onRows)
        : null;
    perBudget[key] = {
      budget,
      graphOn: {
        enrolled: onReport?.enrolled ?? 0,
        passed: onReport?.passed ?? 0,
        passRate: onReport?.passRate ?? 0,
        broken: onReport?.broken ?? 0,
      },
      graphOff: {
        enrolled: offReport?.enrolled ?? 0,
        passed: offReport?.passed ?? 0,
        passRate: offReport?.passRate ?? 0,
        broken: offReport?.broken ?? 0,
      },
      delta: round6((onReport?.passRate ?? 0) - (offReport?.passRate ?? 0)),
      paired,
      equalBudget:
        (onReport?.tokens.maxSerialized ?? Infinity) <= budget &&
        (offReport?.tokens.maxSerialized ?? Infinity) <= budget,
    };
  }
  return {
    ablationFlags: GRAPH_OFF_ABLATION,
    perBudget,
    errors: [...graphOn.errors, ...graphOff.errors],
    brokenMeasurements: graphOn.brokenMeasurements + graphOff.brokenMeasurements,
  };
}

/* ------------------------------------------------------------- phase cores */

export interface PhaseExecution {
  data: Record<string, unknown>;
  checks: PhaseCheck[];
}

export interface PhaseRunOptions {
  phase: AgentRetrievalPhase;
  baseRoot: string;
  candidateRoot: string;
  outDir: string;
  argv?: readonly string[];
  now?: () => Date;
  routeProbeOptions?: RunRouteParityProbeOptions;
  cacheDir?: string;
}

function oracleSummary(results: readonly OracleControlResult[]): Record<string, unknown> {
  return {
    total: results.length,
    satisfied: results.filter((entry) => entry.satisfied).length,
    allSatisfied: allOracleControlsSatisfied([...results]),
    adversarialTotal: results.filter((entry) => entry.adversarial).length,
    adversarialSatisfied: results.filter((entry) => entry.adversarial && entry.satisfied).length,
    controls: results.map((entry) => ({
      id: entry.id,
      adversarial: entry.adversarial,
      description: entry.description,
      satisfied: entry.satisfied,
      expected: entry.expected,
      passed: entry.grade.passed,
      vetoes: entry.grade.vetoes,
      reasons: entry.grade.reasons,
      matchedRequiredSet: entry.grade.matchedRequiredSet,
    })),
  };
}

export async function runBaselinePhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const oracleResults = runOracleDiscriminationControls();
  const oracle = oracleSummary(oracleResults);
  checks.push(
    check(
      "oracle.discrimination_controls",
      "measurement",
      oracle.allSatisfied === true && oracleResults.length === 16,
      `${String(oracle.satisfied)}/${String(oracle.total)} satisfied`,
    ),
  );

  const controls = evaluateControlArms();
  checks.push(
    check(
      "arms.control_enrollment",
      "measurement",
      controls.enrollment.complete && controls.brokenMeasurements === 0,
      `expected=${controls.enrollment.expected} observed=${controls.enrollment.observed} broken=${controls.brokenMeasurements}`,
    ),
  );
  checks.push(
    check(
      "arms.control_budget_compliance",
      "measurement",
      controls.budgetViolations === 0,
      `violations=${controls.budgetViolations}`,
    ),
  );

  let productSource: "base" | "candidate" = "base";
  let core = await loadProductCore(options.baseRoot);
  if (core === null) {
    productSource = "candidate";
    core = await loadProductCore(options.candidateRoot);
  }
  if (core === null) {
    throw new Error("no product core available in base or candidate root");
  }
  const ordinary = await evaluateOrdinaryArm(core, { arm: ORDINARY_ARM });
  const ordinaryRows = Object.values(ordinary.rowsByBudget).flat();
  const ordinaryBudgetViolations = ordinaryRows.filter((row) => !row.budgetCompliant).length;
  checks.push(
    check(
      "arms.ordinary_enrollment",
      "measurement",
      ordinaryRows.length === EXPECTED_TASK_COUNT * BASELINE_TOKEN_BUDGETS.length &&
        ordinary.brokenMeasurements === 0,
      `rows=${ordinaryRows.length} broken=${ordinary.brokenMeasurements} source=${productSource}`,
    ),
  );
  checks.push(
    check(
      "arms.ordinary_budget_compliance",
      "measurement",
      ordinaryBudgetViolations === 0,
      `violations=${ordinaryBudgetViolations}`,
    ),
  );

  let probeSummary: ProbeSummary | null = null;
  let probeError: string | null = null;
  try {
    const report = await runRouteParityProbe(
      routeProbeOptionsForRoot(options.routeProbeOptions, "candidate", options.candidateRoot),
    );
    probeSummary = summarizeProbeReport(report);
  } catch (error) {
    probeError = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      "route_parity.measurement_valid",
      "measurement",
      probeSummary !== null && probeSummary.measurementValid && probeSummary.contentFree,
      probeError ?? (probeSummary ? `checks=${probeSummary.checkCount}` : "missing"),
    ),
  );
  checks.push(
    check(
      "route_parity.ok",
      "product",
      probeSummary?.ok === true,
      probeSummary ? `diagnostics=${JSON.stringify(probeSummary.diagnosticCodes)}` : "missing",
    ),
  );

  const external = checkExternalDatasetAvailability(options.cacheDir);
  checks.push(
    check(
      "external.protocol_integrity",
      "measurement",
      external.protocolIntegrity.pass,
      `${external.protocolIntegrity.checks.filter((entry) => entry.pass).length}/${external.protocolIntegrity.checks.length}`,
    ),
  );

  let abstention: AbstentionSummaryReport | null = null;
  let abstentionError: string | null = null;
  try {
    abstention = await runAbstentionDiagnostics();
  } catch (error) {
    abstentionError = error instanceof Error ? error.message : String(error);
  }
  const abstentionValid =
    abstention !== null &&
    Number.isFinite(abstention.default.correctAbstentionRate) &&
    Number.isFinite(abstention.calibrated.correctAbstentionRate) &&
    abstention.testN > 0;
  checks.push(
    check(
      "abstention.evaluator_valid",
      "measurement",
      abstentionValid,
      abstentionError ?? (abstention ? `testN=${abstention.testN}` : "missing"),
    ),
  );
  checks.push(
    check(
      "abstention.default_floor",
      "product",
      abstention?.floors.default.pass === true,
      abstention
        ? `correct=${abstention.default.correctAbstentionRate} falseAbs=${abstention.default.falseAbstentionRate} falseAns=${abstention.default.falseAnswerRate}`
        : "missing",
    ),
  );
  checks.push(
    check(
      "abstention.calibrated_floor",
      "product",
      abstention?.floors.calibrated.pass === true,
      abstention
        ? `correct=${abstention.calibrated.correctAbstentionRate} falseAbs=${abstention.calibrated.falseAbstentionRate} falseAns=${abstention.calibrated.falseAnswerRate}`
        : "missing",
    ),
  );

  const controlRate4096 = Math.max(
    ...CONTROL_ARMS.map(
      (arm) => controls.reports[arm]?.["4096"]?.passRate ?? 0,
    ),
  );
  const ordinaryRate4096 = ordinary.reports["4096"]?.passRate ?? 0;
  const strongestControlArm4096 = CONTROL_ARMS.reduce(
    (best, arm) => {
      const rate = controls.reports[arm]?.["4096"]?.passRate ?? 0;
      return rate > best.rate ? { arm, rate } : best;
    },
    { arm: CONTROL_ARMS[0] as string, rate: -1 },
  ).arm;
  checks.push(
    check(
      "primary.b0_beats_strongest_control_4096",
      "product",
      ordinaryRate4096 > controlRate4096,
      `ordinary=${ordinaryRate4096} strongest=${controlRate4096} (${strongestControlArm4096})`,
    ),
  );

  const allReports: Record<string, Record<string, ArmBudgetReport>> = {
    ...controls.reports,
    [ORDINARY_ARM]: ordinary.reports,
  };
  return {
    data: {
      oracle,
      arms: {
        armOrder: [...ALL_DEV_ARMS],
        budgets: [...BASELINE_TOKEN_BUDGETS],
        reports: allReports,
        table: armReportTable(allReports),
        enrollment: {
          expectedTotal: (CONTROL_ARMS.length + 1) * BASELINE_TOKEN_BUDGETS.length * EXPECTED_TASK_COUNT,
          controls: controls.enrollment,
          ordinaryRows: ordinaryRows.length,
        },
        controlBudgetViolations: controls.budgetViolations,
        ordinaryBudgetViolations,
        controlErrors: controls.errors,
        ordinary: {
          productSource,
          coreRoot: productSource === "base" ? options.baseRoot : options.candidateRoot,
          errors: ordinary.errors,
          brokenMeasurements: ordinary.brokenMeasurements,
          serializedAggregates: ordinary.serializedAggregates,
          rowsByBudget: ordinary.rowsByBudget,
        },
      },
      routeParity: {
        candidate: probeSummary,
        error: probeError,
      },
      external,
      abstention,
      devTasks: {
        fixtureVersion: TASKS_VERSION,
        devVersion: AGENT_RETRIEVAL_DEV_VERSION,
        taskCount: AGENT_TASK_INPUTS.length,
        expectedTaskCount: EXPECTED_TASK_COUNT,
        families: [...AGENT_RETRIEVAL_FAMILIES],
        scenarioClusters: scenarioClusters.length,
        budgets: [...BASELINE_TOKEN_BUDGETS],
        tokenizer: "utf8-bytes-ceil-div-4@1",
      },
    },
    checks,
  };
}

function compareCoreChecks(
  candidate: GenericCoreChecks,
  base: GenericCoreChecks | null,
): Record<string, unknown> {
  if (base === null) return { baseAvailable: false, regressions: [], improvements: [] };
  const regressions: string[] = [];
  const improvements: string[] = [];
  for (const group of ["authoring", "coverage", "impact"] as const) {
    const baseCases = new Map(base[group].cases.map((entry) => [entry.id, entry.pass]));
    for (const entry of candidate[group].cases) {
      const before = baseCases.get(entry.id);
      if (before === true && !entry.pass) regressions.push(`${group}.${entry.id}`);
      if (before === false && entry.pass) improvements.push(`${group}.${entry.id}`);
    }
  }
  return { baseAvailable: true, regressions, improvements };
}

export async function runTargetsPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  let candidateProbe: ProbeSummary | null = null;
  let candidateProbeError: string | null = null;
  try {
    const report = await runRouteParityProbe(
      routeProbeOptionsForRoot(options.routeProbeOptions, "candidate", options.candidateRoot),
    );
    candidateProbe = summarizeProbeReport(report);
  } catch (error) {
    candidateProbeError = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      "route_parity.candidate_measurement_valid",
      "measurement",
      candidateProbe !== null && candidateProbe.measurementValid && candidateProbe.contentFree,
      candidateProbeError ?? (candidateProbe ? `checks=${candidateProbe.checkCount}` : "missing"),
    ),
  );
  checks.push(
    check(
      "route_parity.candidate_ok",
      "product",
      candidateProbe?.ok === true,
      candidateProbe ? `diagnostics=${JSON.stringify(candidateProbe.diagnosticCodes)}` : "missing",
    ),
  );

  const hasBaseEntrypoints =
    existsSync(join(options.baseRoot, "packages", "cli", "src", "bin.ts")) &&
    existsSync(join(options.baseRoot, "packages", "mcp", "src", "cli.ts"));
  let baseProbe: ProbeSummary | null = null;
  let baseProbeError: string | null = null;
  if (hasBaseEntrypoints) {
    try {
      const report = await runRouteParityProbe(
        routeProbeOptionsForRoot(options.routeProbeOptions, "base", options.baseRoot),
      );
      baseProbe = summarizeProbeReport(report);
    } catch (error) {
      baseProbeError = error instanceof Error ? error.message : String(error);
    }
  }
  checks.push(
    check(
      "route_parity.base_probe",
      "measurement",
      hasBaseEntrypoints ? baseProbe !== null && baseProbe.measurementValid : null,
      !hasBaseEntrypoints
        ? "base entrypoints unavailable"
        : baseProbeError ?? (baseProbe ? `checks=${baseProbe.checkCount}` : "missing"),
    ),
  );
  const routeComparison = compareProbeDiagnostics(candidateProbe, baseProbe);

  const candidateCoreChecks = await runGenericCoreChecks(options.candidateRoot);
  checks.push(
    check(
      "core.checks_executed",
      "measurement",
      candidateCoreChecks.coreLoaded &&
        candidateCoreChecks.authoring.cases.length > 0 &&
        candidateCoreChecks.coverage.cases.length > 0 &&
        candidateCoreChecks.impact.cases.length > 0,
      `authoring=${candidateCoreChecks.authoring.pass} coverage=${candidateCoreChecks.coverage.pass} impact=${candidateCoreChecks.impact.pass}`,
    ),
  );
  const baseCoreAvailable = existsSync(
    join(options.baseRoot, "packages", "core", "src", "index.ts"),
  );
  let baseCoreChecks: GenericCoreChecks | null = null;
  if (baseCoreAvailable) {
    baseCoreChecks = await runGenericCoreChecks(options.baseRoot);
  }
  checks.push(
    check(
      "core.base_comparison",
      "measurement",
      baseCoreAvailable ? baseCoreChecks !== null && baseCoreChecks.coreLoaded : null,
      baseCoreAvailable ? (baseCoreChecks?.coreLoaded ? "compared" : "missing") : "base core unavailable",
    ),
  );
  checks.push(
    check(
      "core.authoring",
      "product",
      candidateCoreChecks.authoring.pass,
      candidateCoreChecks.authoring.cases
        .filter((entry) => !entry.pass)
        .map((entry) => entry.id)
        .join(","),
    ),
  );
  checks.push(
    check(
      "core.coverage",
      "product",
      candidateCoreChecks.coverage.pass,
      candidateCoreChecks.coverage.cases
        .filter((entry) => !entry.pass)
        .map((entry) => entry.id)
        .join(","),
    ),
  );
  checks.push(
    check(
      "core.impact",
      "product",
      candidateCoreChecks.impact.pass,
      candidateCoreChecks.impact.cases
        .filter((entry) => !entry.pass)
        .map((entry) => entry.id)
        .join(","),
    ),
  );
  const coreComparison = compareCoreChecks(candidateCoreChecks, baseCoreChecks);
  checks.push(
    check(
      "core.no_regression_vs_base",
      "product",
      (coreComparison.regressions as string[]).length === 0,
      `regressions=${JSON.stringify(coreComparison.regressions)}`,
    ),
  );
  const w57Wired = await runW57WiredChecks(options.candidateRoot);
  checks.push(
    check(
      "w57.target_and_mcp_parity",
      "measurement",
      w57Wired.targetResolver.pass && w57Wired.mcpParity.pass,
      `target=${w57Wired.targetResolver.pass} mcp=${w57Wired.mcpParity.pass}`,
    ),
  );
  checks.push(
    check(
      "w57.installer_and_authoring_sealing",
      "product",
      w57Wired.installerConfig.pass && w57Wired.authoringSealing.pass,
      `installer=${w57Wired.installerConfig.pass} sealing=${w57Wired.authoringSealing.pass}`,
    ),
  );

  return {
    data: {
      w57Wired,
      routeParity: {
        candidate: candidateProbe,
        base: baseProbe,
        candidateError: candidateProbeError,
        baseError: baseProbeError,
        comparison: routeComparison,
      },
      coreChecks: {
        candidate: candidateCoreChecks,
        base: baseCoreChecks,
        comparison: coreComparison,
      },
      genericDecisionChecks: {
        authoring: candidateCoreChecks.authoring,
        coverage: candidateCoreChecks.coverage,
        impact: candidateCoreChecks.impact,
      },
    },
    checks,
  };
}

export async function runHandoffPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const continuity = await runContinuityProtocolProbe(options.candidateRoot);
  checks.push(
    check(
      "continuity.protocol_ran",
      "measurement",
      continuity.errors.length === 0 && continuity.directions.length === 2,
      continuity.errors.length > 0
        ? continuity.errors.join("; ")
        : continuity.directions.map((entry) => `${entry.direction}:${entry.pass}`).join(","),
    ),
  );
  let installedHandoff: InstalledProviderHandoffProbeResult;
  try {
    installedHandoff = await runInstalledProviderHandoffProbe(options.candidateRoot);
  } catch (error) {
    installedHandoff = {
      schema: INSTALLED_HANDOFF_PROBE_SCHEMA,
      pass: false,
      installed_provider_verified: false,
      live_model_unmeasured: true,
      live_model: {
        status: "unmeasured",
        reason: "actual_live_model_invocation_not_configured",
      },
      transportInjected: false,
      directions: [],
      errors: [
        error instanceof Error ? error.message : String(error),
      ],
    };
  }
  checks.push(
    check(
      "installed_handoff.measurement_ran",
      "measurement",
      installedHandoff.errors.length === 0 && installedHandoff.directions.length === 2,
      installedHandoff.errors.length > 0
        ? installedHandoff.errors.join("; ")
        : installedHandoff.directions.map((entry) => `${entry.direction}:${entry.pass}`).join(","),
    ),
  );
  checks.push(
    check(
      "installed_provider_verified",
      "product",
      installedHandoff.installed_provider_verified === true,
      installedHandoff.errors.length > 0
        ? installedHandoff.errors.join("; ")
        : `directions=${installedHandoff.directions.filter((entry) => entry.pass).length}/2 transportInjected=${String(installedHandoff.transportInjected)}`,
    ),
  );
  for (const entry of installedHandoff.directions) {
    checks.push(
      check(
        `installed_handoff.${entry.direction}`,
        "product",
        entry.pass,
        entry.checks
          .filter((item) => !item.pass)
          .map((item) => item.id)
          .join(","),
      ),
    );
  }
  checks.push(
    check(
      "live_model_unmeasured",
      "unmeasured",
      null,
      installedHandoff.live_model.reason,
    ),
  );
  const piProvider = observePiProvider(options.candidateRoot);
  const hermesProvider = observeHermesProvider(options.candidateRoot);
  const actualAgent: ProviderObservation = {
    provider: "actual_agent",
    status: "unmeasured",
    reason: "actual_installed_agent_host_invocation_not_configured",
    details: {},
  };
  checks.push(
    check(
      "providers.pi",
      "product",
      piProvider.status === "observed",
      piProvider.reason ?? JSON.stringify(piProvider.details),
    ),
  );
  checks.push(
    check(
      "providers.hermes",
      "product",
      hermesProvider.status === "observed",
      hermesProvider.reason ?? JSON.stringify(hermesProvider.details),
    ),
  );
  for (const [direction, entry] of continuity.directions.map(
    (item) => [item.direction, item] as const,
  )) {
    checks.push(
      check(
        `continuity.${direction}`,
        "product",
        entry.pass,
        entry.checks
          .filter((item) => !item.pass)
          .map((item) => item.id)
          .join(","),
      ),
    );
  }
  checks.push(
    check(
      "continuity.capabilities_and_fresh_resume",
      "product",
      continuity.directions.every(
        (entry) =>
          entry.checks.find((item) => item.id === "capabilities_ok")?.pass === true &&
          entry.checks.find((item) => item.id === "resume_shows_change_once")?.pass === true,
      ),
    ),
  );
  checks.push(
    check(
      "providers.actual_agent_observation",
      "unmeasured",
      null,
      actualAgent.reason ?? "unmeasured",
    ),
  );
  return {
    data: {
      continuity,
      installedHandoff,
      installed_provider_verified: installedHandoff.installed_provider_verified,
      live_model_unmeasured: true,
      liveModel: installedHandoff.live_model,
      providers: {
        pi: piProvider,
        hermes: hermesProvider,
        actualAgent,
        installedHostsObserved:
          piProvider.status === "observed" && hermesProvider.status === "observed",
        installedProviderVerified: installedHandoff.installed_provider_verified,
      },
      handoffReadiness: {
        bothDirectionsPass: continuity.pass,
        singleAckEffect: continuity.directions.every(
          (entry) =>
            entry.checks.find((item) => item.id === "explicit_ack_advances_once")?.pass === true &&
            entry.checks.find((item) => item.id === "repeat_ack_single_effect")?.pass === true,
        ),
        changedTaskVisible: continuity.directions.every(
          (entry) =>
            entry.checks.find((item) => item.id === "changed_task_visible_after_ack")?.pass === true,
        ),
        installed_provider_verified: installedHandoff.installed_provider_verified,
        live_model_unmeasured: true,
        installedDirections: installedHandoff.directions.map((entry) => ({
          direction: entry.direction,
          pass: entry.pass,
          transportInjected: entry.transportInjected,
          checks: entry.checks.map((item) => item.id),
        })),
      },
    },
    checks,
  };
}

export async function runRankingPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const controls = evaluateControlArms();
  checks.push(
    check(
      "arms.control_enrollment",
      "measurement",
      controls.enrollment.complete && controls.brokenMeasurements === 0,
      `expected=${controls.enrollment.expected} observed=${controls.enrollment.observed} broken=${controls.brokenMeasurements}`,
    ),
  );
  checks.push(
    check(
      "arms.control_budget_compliance",
      "measurement",
      controls.budgetViolations === 0,
      `violations=${controls.budgetViolations}`,
    ),
  );

  const candidateCore = await loadProductCore(options.candidateRoot);
  if (candidateCore === null) {
    throw new Error(`candidate core unavailable under ${options.candidateRoot}`);
  }
  const candidateOrdinary = await evaluateOrdinaryArm(candidateCore, {
    arm: ORDINARY_ARM,
    explain: true,
  });
  const candidateRows = Object.values(candidateOrdinary.rowsByBudget).flat();
  checks.push(
    check(
      "arms.candidate_ordinary_enrollment",
      "measurement",
      candidateRows.length === EXPECTED_TASK_COUNT * BASELINE_TOKEN_BUDGETS.length &&
        candidateOrdinary.brokenMeasurements === 0,
      `rows=${candidateRows.length} broken=${candidateOrdinary.brokenMeasurements}`,
    ),
  );

  const baseCore = await loadProductCore(options.baseRoot);
  let baseOrdinary: OrdinaryArmResult | null = null;
  if (baseCore !== null) {
    baseOrdinary = await evaluateOrdinaryArm(baseCore, { arm: ORDINARY_ARM });
  }
  const baseRows = baseOrdinary ? Object.values(baseOrdinary.rowsByBudget).flat() : [];
  checks.push(
    check(
      "paired_vs_b0.base_available",
      "measurement",
      baseOrdinary !== null &&
        baseRows.length === EXPECTED_TASK_COUNT * BASELINE_TOKEN_BUDGETS.length &&
        baseOrdinary.brokenMeasurements === 0,
      baseOrdinary
        ? `rows=${baseRows.length} broken=${baseOrdinary.brokenMeasurements}`
        : `base core unavailable under ${options.baseRoot}`,
    ),
  );

  const pairedVsB0: Record<string, PairedClusterBootstrapResult | null> = {};
  for (const budget of BASELINE_TOKEN_BUDGETS) {
    const key = String(budget);
    const before = baseOrdinary?.rowsByBudget[key] ?? [];
    const after = candidateOrdinary.rowsByBudget[key] ?? [];
    pairedVsB0[key] =
      before.length > 0 && before.length === after.length
        ? pairedRows(before, after)
        : null;
  }
  checks.push(
    check(
      "paired_vs_b0.bootstrap",
      "measurement",
      BASELINE_TOKEN_BUDGETS.every((budget) => pairedVsB0[String(budget)] !== null),
      BASELINE_TOKEN_BUDGETS.map(
        (budget) => `${budget}:${pairedVsB0[String(budget)]?.verdict ?? "missing"}`,
      ).join(","),
    ),
  );

  const strongestControl = CONTROL_ARMS.reduce(
    (best, arm) => {
      const rate = controls.reports[arm]?.["4096"]?.passRate ?? 0;
      return rate > best.rate ? { arm, rate } : best;
    },
    { arm: CONTROL_ARMS[0] as string, rate: -1 },
  );
  const strongestRows4096 = controls.rowsByArmBudget[strongestControl.arm]?.["4096"] ?? [];
  const ordinary4096Rows = candidateOrdinary.rowsByBudget["4096"] ?? [];
  const pairedVsStrongest =
    strongestRows4096.length > 0 && strongestRows4096.length === ordinary4096Rows.length
      ? pairedRows(strongestRows4096, ordinary4096Rows)
      : null;

  const stageLoss = {
    primary: Object.fromEntries(
      BASELINE_TOKEN_BUDGETS.map((budget) => [
        String(budget),
        summarizeStageLoss(candidateOrdinary.rowsByBudget[String(budget)] ?? []),
      ]),
    ),
    byArm: {
      ...Object.fromEntries(
        CONTROL_ARMS.map((arm) => [
          arm,
          Object.fromEntries(
            BASELINE_TOKEN_BUDGETS.map((budget) => [
              String(budget),
              summarizeStageLoss(controls.rowsByArmBudget[arm]?.[String(budget)] ?? []),
            ]),
          ),
        ]),
      ),
      [ORDINARY_ARM]: Object.fromEntries(
        BASELINE_TOKEN_BUDGETS.map((budget) => [
          String(budget),
          summarizeStageLoss(candidateOrdinary.rowsByBudget[String(budget)] ?? []),
        ]),
      ),
    },
  };
  checks.push(
    check(
      "stage_loss.complete",
      "measurement",
      BASELINE_TOKEN_BUDGETS.every(
        (budget) =>
          (stageLoss.primary[String(budget)] as StageLossSummary).totalFailed >= 0 &&
          (stageLoss.primary[String(budget)] as StageLossSummary).buckets !== undefined,
      ),
    ),
  );

  let abstention: AbstentionSummaryReport | null = null;
  let abstentionError: string | null = null;
  try {
    abstention = await runAbstentionDiagnostics();
  } catch (error) {
    abstentionError = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      "abstention.evaluator_valid",
      "measurement",
      abstention !== null && abstention.testN > 0,
      abstentionError ?? (abstention ? `default=${abstention.floors.default.pass} calibrated=${abstention.floors.calibrated.pass}` : "missing"),
    ),
  );

  // ---- Wave 59 per-lever single-switch & leave-one-out ablations ----
  const p59AllOn = Object.fromEntries(
    P59_ABLATION_LEVERS.map((lever) => [lever, true]),
  ) as Record<string, boolean>;
  const p59AllOff = Object.fromEntries(
    P59_ABLATION_LEVERS.map((lever) => [lever, false]),
  ) as Record<string, boolean>;
  const p59AllOffOrdinary = await evaluateOrdinaryArm(candidateCore, {
    arm: "p59:all-off",
    ablation: p59AllOff,
  });
  const p59ReferenceOrdinary = baseOrdinary ?? p59AllOffOrdinary;
  const p59Pair = (
    before: OrdinaryArmResult,
    after: OrdinaryArmResult,
  ): Record<string, PairedClusterBootstrapResult | null> =>
    Object.fromEntries(
      BASELINE_TOKEN_BUDGETS.map((budget) => {
        const key = String(budget);
        const beforeRows = before.rowsByBudget[key] ?? [];
        const afterRows = after.rowsByBudget[key] ?? [];
        return [
          key,
          beforeRows.length > 0 && beforeRows.length === afterRows.length
            ? pairedRows(beforeRows, afterRows)
            : null,
        ];
      }),
    );
  const p59SingleSwitch: Record<string, Record<string, unknown>> = {};
  for (const lever of P59_ABLATION_LEVERS) {
    const ablation = { ...p59AllOff, [lever]: true };
    const armId = `p59:single:${lever}`;
    const result = await evaluateOrdinaryArm(candidateCore, { arm: armId, ablation });
    p59SingleSwitch[lever] = {
      arm: armId,
      ablation,
      reports: result.reports,
      rowsByBudget: result.rowsByBudget,
      pairedVsB0: p59Pair(p59ReferenceOrdinary, result),
      pairedVsAllOff: p59Pair(p59AllOffOrdinary, result),
      pairedVsCombined: p59Pair(candidateOrdinary, result),
    };
  }
  const p59LeaveOneOut: Record<string, Record<string, unknown>> = {};
  for (const lever of P59_ABLATION_LEVERS) {
    const ablation = { ...p59AllOn, [lever]: false };
    const armId = `p59:loo:${lever}`;
    const result = await evaluateOrdinaryArm(candidateCore, { arm: armId, ablation });
    p59LeaveOneOut[lever] = {
      arm: armId,
      ablation,
      reports: result.reports,
      rowsByBudget: result.rowsByBudget,
      pairedVsB0: p59Pair(p59ReferenceOrdinary, result),
      pairedVsCombined: p59Pair(candidateOrdinary, result),
    };
  }
  const p59Ablations = {
    levers: [...P59_ABLATION_LEVERS],
    budgets: [...BASELINE_TOKEN_BUDGETS],
    referenceArm: baseOrdinary !== null ? "B0" : "p59:all-off",
    B0: {
      arm: baseOrdinary?.arm ?? "p59:all-off",
      available: baseOrdinary !== null,
      reports: p59ReferenceOrdinary.reports,
      rowsByBudget: p59ReferenceOrdinary.rowsByBudget,
    },
    allOff: {
      arm: p59AllOffOrdinary.arm,
      ablation: p59AllOff,
      reports: p59AllOffOrdinary.reports,
      rowsByBudget: p59AllOffOrdinary.rowsByBudget,
      pairedVsB0: p59Pair(p59ReferenceOrdinary, p59AllOffOrdinary),
    },
    combined: {
      arm: candidateOrdinary.arm,
      ablation: p59AllOn,
      reports: candidateOrdinary.reports,
      rowsByBudget: candidateOrdinary.rowsByBudget,
      pairedVsB0,
      pairedVsAllOff: p59Pair(p59AllOffOrdinary, candidateOrdinary),
    },
    singleSwitch: p59SingleSwitch,
    leaveOneOut: p59LeaveOneOut,
  };
  const p59ArmRowsComplete = (result: OrdinaryArmResult): boolean =>
    BASELINE_TOKEN_BUDGETS.every(
      (budget) =>
        (result.rowsByBudget[String(budget)]?.length ?? 0) === EXPECTED_TASK_COUNT,
    ) && result.brokenMeasurements === 0;
  checks.push(
    check(
      "p59_ablations.complete",
      "measurement",
      p59ArmRowsComplete(p59AllOffOrdinary) &&
        p59ArmRowsComplete(candidateOrdinary) &&
        P59_ABLATION_LEVERS.every((lever) => {
          const single = p59SingleSwitch[lever];
          const loo = p59LeaveOneOut[lever];
          return single !== undefined && loo !== undefined;
        }),
      `levers=${P59_ABLATION_LEVERS.length} budgets=${BASELINE_TOKEN_BUDGETS.join(",")}`,
    ),
  );

  let primaryAgentRepoScale: PrimaryAgentRepoScaleResult | null = null;
  let primaryAgentRepoScaleError: string | null = null;
  try {
    primaryAgentRepoScale = await evaluatePrimaryAgentRepoScale({
      baseRoot: options.baseRoot,
      candidateRoot: options.candidateRoot,
      baseCore,
      candidateCore: candidateCore as Record<string, any>,
    });
  } catch (error) {
    primaryAgentRepoScaleError = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      "primary_agent_repo_scale.available",
      "measurement",
      primaryAgentRepoScale !== null,
      primaryAgentRepoScaleError ??
        (primaryAgentRepoScale
          ? `arms=${primaryAgentRepoScale.arms.armOrder.length} tasks=${primaryAgentRepoScale.tasks.count} clusters=${primaryAgentRepoScale.tasks.clusters}`
          : "missing"),
    ),
  );
  if (primaryAgentRepoScale !== null) {
    for (const entry of primaryAgentRepoScale.checks) {
      if (entry.kind !== "measurement") continue;
      checks.push(
        check(`primary_agent_repo_scale.${entry.id}`, "measurement", entry.pass, entry.detail),
      );
    }
  }

  const repoScalePaired4096 =
    primaryAgentRepoScale?.paired["4096"]?.governed_vs_b0_ordinary ?? null;
  checks.push(
    check(
      "primary.4096_improved_over_b0",
      "product",
      repoScalePaired4096 !== null &&
        repoScalePaired4096.verdict === "improved" &&
        repoScalePaired4096.ci95Delta[0] > 0 &&
        repoScalePaired4096.meanDelta >= 0.1 &&
        repoScalePaired4096.integrityRegressions === 0,
      repoScalePaired4096
        ? `track=repo-scale delta=${repoScalePaired4096.meanDelta} ci95=${JSON.stringify(repoScalePaired4096.ci95Delta)} verdict=${repoScalePaired4096.verdict} devDelta=${pairedVsB0["4096"]?.meanDelta ?? "missing"}`
        : "missing",
    ),
  );
  const repoScalePaired1024 =
    primaryAgentRepoScale?.paired["1024"]?.governed_vs_b0_ordinary ?? null;
  checks.push(
    check(
      "primary.1024_lower_bound_within_one_pp",
      "product",
      repoScalePaired1024 !== null && repoScalePaired1024.ci95Delta[0] >= -0.01,
      repoScalePaired1024
        ? `track=repo-scale delta=${repoScalePaired1024.meanDelta} ci95=${JSON.stringify(repoScalePaired1024.ci95Delta)}`
        : "missing",
    ),
  );
  const repoScaleGovernedRate4096 =
    primaryAgentRepoScale?.arms.reports.cortex_governed?.["4096"]?.passRate ?? 0;
  const repoScaleStrongestControl = (
    ["no_memory", "raw_fts_log", "bm25_docs", "fixed_hybrid"] as const
  ).reduce(
    (best, arm) => {
      const rate = primaryAgentRepoScale?.arms.reports[arm]?.["4096"]?.passRate ?? 0;
      return rate > best.rate ? { arm, rate } : best;
    },
    { arm: "no_memory", rate: -1 },
  );
  const repoScalePairedStrongest = primaryAgentRepoScale
    ? (() => {
        const govRows = primaryAgentRepoScale.arms.reports.cortex_governed?.["4096"]?.rows ?? [];
        const controlRows =
          primaryAgentRepoScale.arms.reports[repoScaleStrongestControl.arm]?.["4096"]?.rows ?? [];
        if (govRows.length === 0 || govRows.length !== controlRows.length) return null;
        const before = controlRows
          .slice()
          .sort((left, right) => left.taskId.localeCompare(right.taskId))
          .map((row) => ({
            taskId: row.taskId,
            family: row.family,
            cluster: row.cluster,
            score: row.score,
          }));
        const after = govRows
          .slice()
          .sort((left, right) => left.taskId.localeCompare(right.taskId))
          .map((row) => ({
            taskId: row.taskId,
            family: row.family,
            cluster: row.cluster,
            score: row.score,
          }));
        return pairedClusterBootstrap(before, after, {
          seed: P56_STATS_SEED,
          resamples: P56_STATS_MIN_RESAMPLES,
        });
      })()
    : null;
  checks.push(
    check(
      "primary.4096_beats_strongest_control",
      "product",
      repoScaleGovernedRate4096 > repoScaleStrongestControl.rate &&
        repoScalePairedStrongest !== null &&
        repoScalePairedStrongest.verdict !== "regressed",
      `track=repo-scale governed=${repoScaleGovernedRate4096} control=${repoScaleStrongestControl.rate} (${repoScaleStrongestControl.arm}) devCandidate=${candidateOrdinary.reports["4096"]?.passRate ?? 0} devControl=${strongestControl.rate} (${strongestControl.arm})`,
    ),
  );

  const allReports: Record<string, Record<string, ArmBudgetReport>> = {
    ...controls.reports,
    [ORDINARY_ARM]: candidateOrdinary.reports,
  };
  return {
    data: {
      arms: {
        armOrder: [...ALL_DEV_ARMS],
        budgets: [...BASELINE_TOKEN_BUDGETS],
        reports: allReports,
        table: armReportTable(allReports),
        enrollment: {
          expectedTotal: (CONTROL_ARMS.length + 1) * BASELINE_TOKEN_BUDGETS.length * EXPECTED_TASK_COUNT,
          controls: controls.enrollment,
          candidateOrdinaryRows: candidateRows.length,
          baseOrdinaryRows: baseRows.length,
        },
        controlBudgetViolations: controls.budgetViolations,
        controlErrors: controls.errors,
        candidateOrdinary: {
          rowsByBudget: candidateOrdinary.rowsByBudget,
          serializedAggregates: candidateOrdinary.serializedAggregates,
          errors: candidateOrdinary.errors,
          brokenMeasurements: candidateOrdinary.brokenMeasurements,
        },
        baseOrdinary: baseOrdinary
          ? {
              rowsByBudget: baseOrdinary.rowsByBudget,
              serializedAggregates: baseOrdinary.serializedAggregates,
              errors: baseOrdinary.errors,
              brokenMeasurements: baseOrdinary.brokenMeasurements,
            }
          : null,
      },
      pairedVsB0,
      strongestControl: {
        arm: strongestControl.arm,
        passRate4096: strongestControl.rate,
        pairedVsCandidateOrdinary4096: pairedVsStrongest,
      },
      stageLoss,
      stageTrace: candidateOrdinary.stageTraceSummary ?? null,
      p59Ablations,
      abstention,
      primaryAgentRepoScale:
        primaryAgentRepoScale !== null
          ? resultsJsonPayload(primaryAgentRepoScale)
          : { error: primaryAgentRepoScaleError ?? "missing" },
      devTasks: {
        fixtureVersion: TASKS_VERSION,
        devVersion: AGENT_RETRIEVAL_DEV_VERSION,
        taskCount: AGENT_TASK_INPUTS.length,
        expectedTaskCount: EXPECTED_TASK_COUNT,
        families: [...AGENT_RETRIEVAL_FAMILIES],
        scenarioClusters: scenarioClusters.length,
      },
    },
    checks,
  };
}


function sha256HexLocal(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function projectionPrecision(
  emitted: readonly string[],
  gold: ReadonlySet<string>,
): number {
  if (emitted.length === 0) return 1;
  return emitted.filter((key) => gold.has(key)).length / emitted.length;
}

export async function runPersistentCodeGraphDiagnostics(
  core: ProductCore,
  root: string,
): Promise<Record<string, unknown>> {
  const tmpRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : join(root, ".tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const scopeId = "scope:p60-persistent-code";
  const pricingSource = [
    'import { applyDiscount } from "./discount";',
    'import { formatMoney } from "node:currency";',
    "",
    "export class PriceBook {",
    "  total(amount: number): number {",
    "    return applyDiscount(amount);",
    "  }",
    "}",
    "",
    "export function quotePrice(amount: number): number {",
    "  // ghostCall(); applyDiscount(999);",
    '  const label = "ghostCall() formatMoney(1)";',
    "  const book = new PriceBook();",
    "  return book.total(amount) + formatMoney(amount).length;",
    "}",
    "",
  ].join("\n");
  const discountSource =
    "export function applyDiscount(amount: number): number {\n  return amount * 0.9;\n}\n";
  const ambiguousSource = [
    "export class MemoryCache {",
    "  resolve(key: string): number {",
    "    return key.length;",
    "  }",
    "}",
    "export class DiskCache {",
    "  resolve(key: string): number {",
    "    return key.length + 1;",
    "  }",
    "}",
    "export function cachedValue(cache: { resolve(key: string): number }, key: string): number {",
    "  return cache.resolve(key);",
    "}",
    "",
  ].join("\n");

  const pricingProjection = projectCodeGraphToRows(extractCodeGraph(pricingSource, "src/pricing.ts"), {
    scopeId,
    evidenceId: "proj:pricing",
    filePath: "src/pricing.ts",
    gitRevision: "rev-1",
    contentHash: sha256HexLocal(pricingSource),
    source: pricingSource,
    knownFiles: ["src/pricing.ts", "src/discount.ts"],
  });
  const discountProjection = projectCodeGraphToRows(extractCodeGraph(discountSource, "src/discount.ts"), {
    scopeId,
    evidenceId: "proj:discount",
    filePath: "src/discount.ts",
    gitRevision: "rev-1",
    contentHash: sha256HexLocal(discountSource),
    source: discountSource,
    knownFiles: ["src/pricing.ts", "src/discount.ts"],
  });
  const keyOf = (edge: { predicate: string; fromKey: string; toKey: string; startLine: number }) =>
    `${edge.predicate}|${edge.fromKey}|${edge.toKey}|${edge.startLine}`;
  const goldDefines = new Set([
    "DEFINES|code:file:src/pricing.ts|code:symbol:src/pricing.ts#PriceBook|4",
    "DEFINES|code:symbol:src/pricing.ts#PriceBook|code:symbol:src/pricing.ts#PriceBook.total|5",
    "DEFINES|code:file:src/pricing.ts|code:symbol:src/pricing.ts#quotePrice|10",
    "DEFINES|code:file:src/discount.ts|code:symbol:src/discount.ts#applyDiscount|1",
  ]);
  const goldImports = new Set([
    "IMPORTS|code:file:src/pricing.ts|code:symbol:src/discount.ts#applyDiscount|1",
    "IMPORTS|code:file:src/pricing.ts|code:external:node:currency#formatMoney|2",
  ]);
  const goldCalls = new Set([
    "CALLS|code:symbol:src/pricing.ts#PriceBook.total|code:symbol:src/discount.ts#applyDiscount|6",
    "CALLS|code:symbol:src/pricing.ts#quotePrice|code:symbol:src/pricing.ts#PriceBook|13",
    "CALLS|code:symbol:src/pricing.ts#quotePrice|code:symbol:src/pricing.ts#PriceBook.total|14",
    "CALLS|code:symbol:src/pricing.ts#quotePrice|code:symbol:src/discount.ts#applyDiscount|14",
    "CALLS|code:symbol:src/pricing.ts#quotePrice|code:external:node:currency#formatMoney|14",
  ]);
  const allProjection = [...pricingProjection.edges, ...discountProjection.edges];
  const definesPrecision = projectionPrecision(
    allProjection.filter((e) => e.predicate === "DEFINES").map(keyOf),
    goldDefines,
  );
  const importsPrecision = projectionPrecision(
    allProjection.filter((e) => e.predicate === "IMPORTS").map(keyOf),
    goldImports,
  );
  const resolvedCallsPrecision = projectionPrecision(
    allProjection
      .filter((e) => e.predicate === "CALLS" && e.resolutionStatus === "resolved")
      .map(keyOf),
    goldCalls,
  );

  const engine = new core.CortexEngine({ now: () => now });
  try {
    const human = core.generateKeypair("human:p60-paths", "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
    const recordCode = async (
      evidenceId: string,
      path: string,
      source: string,
      revision: string,
      knownFiles: readonly string[],
    ): Promise<unknown> => {
      const built = buildProjectedCodeGraphSource(source, path, path.endsWith(".ts") ? "typescript" : "unknown", {
        scopeId,
        gitRevision: revision,
        contentHash: sha256HexLocal(source),
        knownFiles,
      });
      return engine.recordEvidence(
        {
          scopeId,
          evidenceId,
          content: source,
          sourceUri: `git://p60-paths/${path}`,
          sourceClass: "git_commit",
          cryptoShred: false,
          recordedAt: now,
          metadata: {
            feeder: "git",
            gitPath: path,
            gitCommit: revision,
            ...built.metadata,
          },
        },
        human,
      );
    };

    const pricingRecord = await recordCode(
      "ev:pricing:v1",
      "src/pricing.ts",
      pricingSource,
      "rev-1",
      ["src/pricing.ts", "src/discount.ts"],
    );
    const discountRecord = await recordCode(
      "ev:discount:v1",
      "src/discount.ts",
      discountSource,
      "rev-1",
      ["src/pricing.ts", "src/discount.ts"],
    );
    await recordCode(
      "ev:ambiguous",
      "src/ambiguous.ts",
      ambiguousSource,
      "rev-1",
      ["src/ambiguous.ts"],
    );

    const initialEdges = core.listProjectedEdges(engine.db, { scopeId });
    const initialTyped = initialEdges.filter((edge: any) => edge.edgeClass === "typed_code");
    const ambiguousCalls = initialEdges.filter(
      (edge: any) => edge.filePath === "src/ambiguous.ts" && edge.predicate === "CALLS",
    );
    const ambiguousUnresolvedPass =
      ambiguousCalls.length > 0 &&
      ambiguousCalls.every((edge: any) => edge.resolution === "unresolved_candidate");

    let typedPathPass = false;
    let typedPathEvidenceIds: string[] = [];
    try {
      const pathResult = engine.findEvidencePaths(scopeId, {
        from: "code:symbol:src/pricing.ts#quotePrice",
        to: "code:symbol:src/discount.ts#applyDiscount",
        includeWeakCooccurrence: false,
        minGraphNodes: 1,
        mentionCoverage: 1,
      });
      const shortest = pathResult?.shortestPath;
      typedPathEvidenceIds = Array.isArray(shortest?.evidenceIds) ? [...shortest.evidenceIds] : [];
      typedPathPass =
        shortest !== null &&
        shortest !== undefined &&
        shortest.hops <= 4 &&
        shortest.edges.every((edge: any) => edge.edgeClass === "typed_code") &&
        shortest.edges.every(
          (edge: any) => typeof edge.quote === "string" && edge.quote.length > 0,
        );
    } catch {
      typedPathPass = false;
    }

    // Edit pricing: shift lines, forget old evidence, ingest the new revision.
    const editedPricing = [
      "// edited line 1",
      "// edited line 2",
      "// edited line 3",
      ...pricingSource.split("\n"),
    ].join("\n");
    engine.forget({ evidenceId: "ev:pricing:v1", reason: "q60 edit" }, human);
    await recordCode(
      "ev:pricing:v2",
      "src/pricing.ts",
      editedPricing,
      "rev-2",
      ["src/pricing.ts", "src/discount.ts"],
    );
    const afterEdit = core.listProjectedEdges(engine.db, { scopeId });
    const editPass =
      afterEdit.some(
        (edge: any) =>
          edge.filePath === "src/pricing.ts" &&
          edge.evidenceId === "ev:pricing:v2" &&
          edge.startLine === 7,
      ) &&
      !afterEdit.some((edge: any) => edge.evidenceId === "ev:pricing:v1") &&
      !afterEdit.some((edge: any) => edge.locator.includes("src/discount.ts") && edge.filePath === "src/pricing.ts");

    // Rename discount -> src/moved/discount.ts and forget the old path.
    const renamedDiscount = `${discountSource}// moved discount\n`;
    engine.forget({ evidenceId: "ev:discount:v1", reason: "q60 rename" }, human);
    await recordCode(
      "ev:discount:moved",
      "src/moved/discount.ts",
      renamedDiscount,
      "rev-3",
      ["src/moved/discount.ts"],
    );
    // Explicit forget of the ambiguous file.
    engine.forget({ evidenceId: "ev:ambiguous", reason: "q60 forget" }, human);
    const afterRename = core.listProjectedEdges(engine.db, { scopeId });
    const activeBeforeRebuild = new Set(
      engine.listEvidence(scopeId).map((record: any) => record.id),
    );
    const renamePass =
      afterRename.some((edge: any) => edge.filePath === "src/moved/discount.ts") &&
      !afterRename.some(
        (edge: any) => edge.filePath === "src/discount.ts" && !edge.filePath.startsWith("src/moved/"),
      ) &&
      !afterRename.some((edge: any) => edge.filePath === "src/ambiguous.ts");
    const forgetPass =
      !afterRename.some((edge: any) => edge.evidenceId === "ev:ambiguous") &&
      !afterRename.some((edge: any) => edge.evidenceId === "ev:discount:v1");

    const snapshotBeforeRebuild = core.canonicalize(afterRename);
    const digestBefore = core.projectedEdgeSetDigest(engine.db, scopeId);
    await engine.rebuildFromEvidence(scopeId, human);
    const afterRebuild = core.listProjectedEdges(engine.db, { scopeId });
    const digestAfterFirst = core.projectedEdgeSetDigest(engine.db, scopeId);
    await engine.rebuildFromEvidence(scopeId, human);
    const digestAfterSecond = core.projectedEdgeSetDigest(engine.db, scopeId);
    const activeEvidenceIds = new Set(
      engine.listEvidence(scopeId).map((record: any) => record.id),
    );
    const entitiesAfter = core.listProjectedEntities(engine.db, { scopeId });
    let orphanCount = 0;
    for (const row of [...entitiesAfter, ...afterRebuild]) {
      if (!activeEvidenceIds.has(row.evidenceId)) orphanCount += 1;
      if (!row.locator || row.locator.length === 0) orphanCount += 1;
    }
    const activePaths = new Set(
      engine
        .listEvidence(scopeId)
        .map((record: any) => String(record.metadata?.gitPath ?? ""))
        .filter((value: string) => value.length > 0),
    );
    for (const edge of afterRebuild) {
      if (!activePaths.has(edge.filePath)) orphanCount += 1;
      if (edge.filePath === "src/discount.ts" || edge.filePath === "src/ambiguous.ts") orphanCount += 1;
    }
    const rebuildPass =
      core.canonicalize(afterRebuild) === snapshotBeforeRebuild &&
      digestBefore === digestAfterFirst &&
      digestAfterFirst === digestAfterSecond &&
      orphanCount === 0;

    const precisionPass =
      definesPrecision >= 0.98 &&
      importsPrecision >= 0.98 &&
      resolvedCallsPrecision >= 0.95;
    return {
      pass:
        precisionPass &&
        ambiguousUnresolvedPass &&
        typedPathPass &&
        editPass &&
        renamePass &&
        forgetPass &&
        rebuildPass,
      precisionPass,
      defines_imports_precision: Math.min(definesPrecision, importsPrecision),
      definesPrecision,
      importsPrecision,
      resolvedCallsPrecision,
      ambiguousUnresolvedPass,
      typedPathPass,
      typedPathEvidenceIds,
      editPass,
      renamePass,
      forgetPass,
      rebuildPass,
      orphanCount,
      edgeSetDigest: digestAfterFirst,
      typedEdgeCount: initialTyped.length,
      projectedEdgeCountAfterRebuild: afterRebuild.length,
      projectedEntityCountAfterRebuild: entitiesAfter.length,
      activeEvidenceBeforeRebuild: activeBeforeRebuild.size,
      records: {
        pricing: (pricingRecord as any)?.id,
        discount: (discountRecord as any)?.id,
      },
    };
  } finally {
    try {
      engine.close();
    } catch {
      // best effort
    }
  }
}

export async function runLivingBriefDiagnostics(
  core: ProductCore,
): Promise<Record<string, unknown>> {
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const engine = new core.CortexEngine({ now: () => now });
  try {
    const human = core.generateKeypair("human:p60-living-brief", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "p60 living brief", kind: "private" }, human);
    const scopeId = scope.id as string;
    const evArch = await engine.recordEvidence(
      {
        scopeId,
        content: "The engine writes through a single write gateway.",
        sourceUri: "https://docs.example.com/architecture",
      },
      human,
    );
    const evPrice = await engine.recordEvidence(
      {
        scopeId,
        content: "A seat costs $20 per month.",
        sourceUri: "https://docs.example.com/pricing",
      },
      human,
    );
    const bArch = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "architecture.gateway",
        content: "The engine writes through a single write gateway.",
        derivedFrom: [evArch.id],
        quotes: ["single write gateway"],
      },
      human,
    );
    const bPrice = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "pricing.seat",
        content: "A seat costs $20 per month.",
        derivedFrom: [evPrice.id],
        quotes: ["$20 per month"],
      },
      human,
    );
    const skill = core.compileSkillFromGraph(engine, scopeId, {
      name: "Billing Brief Skill",
      description: "Compiled billing knowledge with grounded verbatim provenance.",
      category: "features",
      compiledAt: now,
    });
    await core.createKnowledgePage(engine, human, {
      scopeId,
      slug: "billing-brief",
      title: "Billing Brief",
      sections: [
        {
          sectionKey: "architecture",
          heading: "Architecture",
          body: "The engine writes through one gateway.",
          derivedFromIds: [evArch.id],
          quotes: [{ evidenceId: evArch.id, quote: "single write gateway" }],
        },
        {
          sectionKey: "pricing",
          heading: "Pricing",
          body: "A seat costs $20 per month.",
          derivedFromIds: [evPrice.id],
          quotes: [{ evidenceId: evPrice.id, quote: "$20 per month" }],
        },
      ],
    });
    const freshRead = engine.readLivingBriefSafe(scopeId);
    const freshPage = freshRead.pages?.[0];
    const freshPricing = freshPage?.sections?.find((section: any) => section.sectionKey === "pricing");
    const freshPricingJson = JSON.stringify(freshPricing);
    engine.forget({ evidenceId: evArch.id, reason: "p60 brief erasure" }, human);
    const staleRead = engine.readLivingBriefSafe(scopeId);
    const stalePage = staleRead.pages?.[0];
    const staleSkill = staleRead.skills?.[0];
    const siblingVisible = stalePage?.sections?.find((section: any) => section.sectionKey === "pricing");
    const withheldArchitecture = staleRead.withheldSections?.some(
      (entry: any) => entry.sectionKey === "architecture",
    );
    const siblingByteIdentical =
      siblingVisible !== undefined && JSON.stringify(siblingVisible) === freshPricingJson;
    const staleWithheld =
      stalePage?.status === "partial" &&
      withheldArchitecture === true &&
      stalePage?.sections?.every((section: any) => section.sectionKey !== "architecture") &&
      siblingByteIdentical;
    const skillWithheld =
      staleSkill?.freshness === "partial" &&
      Array.isArray(staleSkill?.withheldRuleBeliefIds) &&
      staleSkill.withheldRuleBeliefIds.includes(bArch.id) &&
      staleSkill.withheldRuleBeliefIds.length === 1;
    const zeroLlm =
      staleRead.readPath === "zero_llm" &&
      staleRead.modelCalls === 0 &&
      staleRead.workerCalls === 0 &&
      staleRead.wrote === false;
    const firstOrders = engine.listDeltaRefreshOrders(scopeId).length;
    const replayInput = {
      scopeId,
      changeKind: "changed",
      changedIds: [evPrice.id],
      sourceRevisionDigest: "rev:dedup:1",
      now,
    };
    const firstInvalidation = engine.invalidateLivingBriefs(replayInput);
    const secondInvalidation = engine.invalidateLivingBriefs(replayInput);
    const dedupOrders =
      firstInvalidation.enqueued.length > 0 &&
      secondInvalidation.enqueued.length === 0 &&
      secondInvalidation.deduplicated.length === firstInvalidation.enqueued.length;
    return {
      pass: freshPage?.status === "fresh" && staleWithheld && skillWithheld && zeroLlm && dedupOrders,
      freshPageStatus: freshPage?.status,
      pageStatusAfterForget: stalePage?.status,
      withheldSectionKeys: stalePage?.withheldSectionKeys ?? [],
      withheldArchitecture,
      siblingByteIdentical,
      skillFreshness: staleSkill?.freshness,
      skillWithheld,
      withheldSkillRuleBeliefIds: staleSkill?.withheldRuleBeliefIds ?? [],
      zeroLlm,
      modelCalls: staleRead.modelCalls,
      workerCalls: staleRead.workerCalls,
      wrote: staleRead.wrote,
      ordersBeforeReplay: firstOrders,
      ordersAfterReplay: engine.listDeltaRefreshOrders(scopeId).length,
      dedupOrders,
      skillRuleCount: skill?.rules?.length ?? 0,
      beliefIds: { architecture: bArch.id, pricing: bPrice.id },
    };
  } finally {
    try {
      engine.close();
    } catch {
      // best effort
    }
  }
}

export async function runTypedWeakGraphAblation(core: ProductCore): Promise<Record<string, unknown>> {
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const scopeId = "scope:p60-typed-weak";
  const engine = new core.CortexEngine({ now: () => now });
  try {
    const human = core.generateKeypair("human:p60-typed-weak", "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
    const exporterSource =
      "export function legacyExporter(): number {\n  return 1;\n}\n";
    const built = buildProjectedCodeGraphSource(exporterSource, "src/exporter.ts", "typescript", {
      scopeId,
      gitRevision: "rev-1",
      contentHash: sha256HexLocal(exporterSource),
      knownFiles: ["src/exporter.ts"],
    });
    const codeRecord = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev:exporter",
        content: exporterSource,
        sourceUri: "git://p60-typed-weak/src/exporter.ts",
        sourceClass: "git_commit",
        cryptoShred: false,
        recordedAt: now,
        metadata: {
          feeder: "git",
          gitPath: "src/exporter.ts",
          gitCommit: "rev-1",
          ...built.metadata,
        },
      },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "policy",
        claimKey: "duration.legacy_exporter",
        content: "The legacy exporter may emit seconds during the compatibility window.",
        derivedFrom: [codeRecord.id],
        quotes: ["export function legacyExporter"],
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev:grounding",
        content: "legacyExporter is governed by the approved compatibility exception.",
        sourceUri: "upload://p60-typed-weak/grounding",
        sourceClass: "operator_note",
        cryptoShred: false,
        recordedAt: now + 1,
        metadata: {
          groundedCitations: [
            {
              symbolNodeId: "code:symbol:src/exporter.ts#legacyExporter",
              beliefId: belief.id,
            },
          ],
        },
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev:weak",
        content:
          "Aurora Team coordinates with Bravo Group on telemetry. Aurora Team reviews Bravo Group metrics.",
        sourceUri: "upload://p60-typed-weak/weak",
        sourceClass: "operator_note",
        cryptoShred: false,
        recordedAt: now + 2,
      },
      human,
    );
    const budget = 1024;
    const tokensOf = (value: unknown): number =>
      Math.ceil(Buffer.byteLength(JSON.stringify(value), "utf8") / 4);

    const typedResult = engine.findEvidencePaths(scopeId, {
      from: "code:symbol:src/exporter.ts#legacyExporter",
      to: `belief:${belief.id}`,
      includeWeakCooccurrence: false,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1000,
    });
    const typedPath = typedResult.shortestPath;
    const typedClasses = typedPath?.edges?.map((edge: any) => edge.edgeClass) ?? [];
    const typedTokens = tokensOf(typedPath ?? null);
    const weakResult = engine.findEvidencePaths(scopeId, {
      from: "Aurora Team",
      to: "Bravo Group",
      includeWeakCooccurrence: true,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1000,
    });
    const weakPath = weakResult.shortestPath;
    const weakClasses = weakPath?.edges?.map((edge: any) => edge.edgeClass) ?? [];
    const weakTokens = tokensOf(weakPath ?? null);
    const offResult = engine.findEvidencePaths(scopeId, {
      from: "Aurora Team",
      to: "Bravo Group",
      includeWeakCooccurrence: false,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1000,
    });
    const offPath = offResult.shortestPath;
    const offTokens = tokensOf(offPath ?? null);
    const sparseResult = engine.findEvidencePaths(scopeId, {
      from: "code:symbol:src/exporter.ts#legacyExporter",
      to: `belief:${belief.id}`,
      deadlineMs: 1000,
    });
    const sparsePprSkipped = sparseResult.pprSkipped === "graph_starved";
    const arms = {
      typed_only: {
        found: typedPath !== null && typedPath !== undefined,
        hops: typedPath?.hops ?? null,
        evidenceIds: typedPath?.evidenceIds ?? [],
        edgeClasses: typedClasses,
        grantsAuthority: typedPath?.grantsAuthority ?? false,
        serializedTokens: typedTokens,
        budget,
        equalBudget: typedTokens <= budget,
      },
      weak_only: {
        found: weakPath !== null && weakPath !== undefined,
        hops: weakPath?.hops ?? null,
        evidenceIds: weakPath?.evidenceIds ?? [],
        edgeClasses: weakClasses,
        grantsAuthority: weakPath?.grantsAuthority ?? false,
        serializedTokens: weakTokens,
        budget,
        equalBudget: weakTokens <= budget,
      },
      graph_off: {
        found: offPath !== null && offPath !== undefined,
        hops: offPath?.hops ?? null,
        evidenceIds: offPath?.evidenceIds ?? [],
        edgeClasses: offPath?.edges?.map((edge: any) => edge.edgeClass) ?? [],
        grantsAuthority: offPath?.grantsAuthority ?? false,
        serializedTokens: offTokens,
        budget,
        equalBudget: offTokens <= budget,
      },
    };
    const equalBudget = Object.values(arms).every((arm) => arm.equalBudget);
    const pass =
      arms.typed_only.found &&
      arms.typed_only.edgeClasses.includes("explicit_decision_binding") &&
      arms.typed_only.grantsAuthority === true &&
      arms.weak_only.found &&
      arms.weak_only.edgeClasses.length > 0 &&
      arms.weak_only.edgeClasses.every((edgeClass: string) => edgeClass === "weak_cooccurrence") &&
      arms.weak_only.grantsAuthority === false &&
      arms.graph_off.found === false &&
      equalBudget &&
      sparsePprSkipped;
    return {
      pass,
      equalBudget,
      budget,
      arms,
      damping: typedResult.damping,
      sparseGraphStarved: sparseResult.graphStarved,
      sparsePprSkipped,
      sparseStarvedReasons: sparseResult.stats?.starvedReasons ?? [],
    };
  } finally {
    try {
      engine.close();
    } catch {
      // best effort
    }
  }
}

export async function runPathsPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const candidateCore = await loadProductCore(options.candidateRoot);
  if (candidateCore === null) {
    throw new Error(`candidate core unavailable under ${options.candidateRoot}`);
  }
  let graphQuality: Record<string, unknown> | null = null;
  let graphQualityError: string | null = null;
  try {
    const report = await runGraphQualityBenchmark();
    graphQuality = report as unknown as Record<string, unknown>;
  } catch (error) {
    graphQualityError = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      "graph_quality.ran",
      "measurement",
      graphQuality !== null && graphQuality.hardInvariants !== undefined,
      graphQualityError ?? "ok",
    ),
  );
  checks.push(
    check(
      "graph_quality.hard_invariants",
      "product",
      graphQuality?.allHardInvariantsPass === true,
      JSON.stringify(graphQuality?.hardInvariants ?? null),
    ),
  );
  const graphEntityResolution = (graphQuality?.tasks as any)?.entityResolution;
  const graphMergeOk =
    graphEntityResolution?.mergeRecall >= 0.97 &&
    graphEntityResolution?.falseMergesCount === 0 &&
    graphEntityResolution?.liveWorkerWindowProbe?.liveWorkerMergedPairs ===
      graphEntityResolution?.liveWorkerWindowProbe?.pairsTotal &&
    graphEntityResolution?.liveWorkerWindowProbe?.falseMerges === 0;
  checks.push(
    check(
      "graph_quality.merge_recall_and_overflow",
      "product",
      graphMergeOk === true,
      JSON.stringify({
        mergeRecall: graphEntityResolution?.mergeRecall,
        falseMergesCount: graphEntityResolution?.falseMergesCount,
        liveWorkerMergedPairs: graphEntityResolution?.liveWorkerWindowProbe?.liveWorkerMergedPairs,
        liveWorkerPairsTotal: graphEntityResolution?.liveWorkerWindowProbe?.pairsTotal,
        liveWorkerFalseMerges: graphEntityResolution?.liveWorkerWindowProbe?.falseMerges,
      }),
    ),
  );

  const codeGraph = runCodeGraphDiagnostics(options.candidateRoot);
  const persistentCodeGraph = await runPersistentCodeGraphDiagnostics(
    candidateCore,
    options.candidateRoot,
  );
  const codeGraphWithPrecision = {
    ...codeGraph,
    precision: {
      definesImportsPrecision: persistentCodeGraph.defines_imports_precision,
      resolvedCallsPrecision: persistentCodeGraph.resolvedCallsPrecision,
    },
    persistent: persistentCodeGraph,
  };
  checks.push(
    check(
      "code_graph.projection_and_rebuild",
      "measurement",
      codeGraph.stableReplay !== undefined && codeGraph.pass === true,
      JSON.stringify({
        stableReplay: codeGraph.stableReplay,
        editRebuilt: codeGraph.editRebuilt,
        deletionEmpty: codeGraph.deletionEmpty,
      }),
    ),
  );
  checks.push(
    check(
      "code_graph.projection_pass",
      "product",
      codeGraph.pass === true,
      JSON.stringify(codeGraph.files ?? []),
    ),
  );
  checks.push(
    check(
      "code_graph.persistent_precision",
      "product",
      persistentCodeGraph.precisionPass === true &&
        Number(persistentCodeGraph.defines_imports_precision) >= 0.98 &&
        Number(persistentCodeGraph.resolvedCallsPrecision) >= 0.95 &&
        persistentCodeGraph.ambiguousUnresolvedPass === true,
      JSON.stringify({
        definesImportsPrecision: persistentCodeGraph.defines_imports_precision,
        resolvedCallsPrecision: persistentCodeGraph.resolvedCallsPrecision,
        ambiguousUnresolvedPass: persistentCodeGraph.ambiguousUnresolvedPass,
        typedPathPass: persistentCodeGraph.typedPathPass,
      }),
    ),
  );
  checks.push(
    check(
      "code_graph.persistent_edit_rename_forget_rebuild",
      "product",
      persistentCodeGraph.editPass === true &&
        persistentCodeGraph.renamePass === true &&
        persistentCodeGraph.forgetPass === true &&
        persistentCodeGraph.rebuildPass === true &&
        persistentCodeGraph.orphanCount === 0,
      JSON.stringify({
        editPass: persistentCodeGraph.editPass,
        renamePass: persistentCodeGraph.renamePass,
        forgetPass: persistentCodeGraph.forgetPass,
        rebuildPass: persistentCodeGraph.rebuildPass,
        orphanCount: persistentCodeGraph.orphanCount,
        edgeSetDigest: persistentCodeGraph.edgeSetDigest,
      }),
    ),
  );

  const rebuild = await runGraphRebuildDiagnostics(candidateCore, options.candidateRoot);
  checks.push(
    check(
      "graph.rebuild_and_reopen",
      "measurement",
      rebuild.pass === true,
      JSON.stringify({
        replayStable: rebuild.replayStable,
        deletionApplied: rebuild.deletionApplied,
        error: rebuild.error,
      }),
    ),
  );
  checks.push(
    check(
      "graph.rebuild_pass",
      "product",
      rebuild.pass === true,
      JSON.stringify(rebuild.afterForgetStats ?? null),
    ),
  );

  const livingBrief = await runLivingBriefDiagnostics(candidateCore);
  checks.push(
    check(
      "living_brief.commit_invalidation",
      "measurement",
      livingBrief.freshPageStatus === "fresh" &&
        livingBrief.pageStatusAfterForget === "partial",
      JSON.stringify({
        freshPageStatus: livingBrief.freshPageStatus,
        pageStatusAfterForget: livingBrief.pageStatusAfterForget,
        withheldSectionKeys: livingBrief.withheldSectionKeys,
        ordersAfterReplay: livingBrief.ordersAfterReplay,
      }),
    ),
  );
  checks.push(
    check(
      "living_brief.stale_withholding",
      "product",
      livingBrief.pass === true &&
        livingBrief.siblingByteIdentical === true &&
        livingBrief.skillWithheld === true &&
        livingBrief.zeroLlm === true &&
        livingBrief.dedupOrders === true,
      JSON.stringify({
        siblingByteIdentical: livingBrief.siblingByteIdentical,
        skillWithheld: livingBrief.skillWithheld,
        zeroLlm: livingBrief.zeroLlm,
        dedupOrders: livingBrief.dedupOrders,
        withheldSectionKeys: livingBrief.withheldSectionKeys,
        withheldSkillRuleBeliefIds: livingBrief.withheldSkillRuleBeliefIds,
      }),
    ),
  );

  const typedWeakAblation = await runTypedWeakGraphAblation(candidateCore);
  checks.push(
    check(
      "graph_comparison.typed_vs_weak_vs_off",
      "measurement",
      typedWeakAblation.equalBudget === true &&
        typedWeakAblation.sparsePprSkipped === true,
      JSON.stringify({
        equalBudget: typedWeakAblation.equalBudget,
        arms: typedWeakAblation.arms,
        sparsePprSkipped: typedWeakAblation.sparsePprSkipped,
      }),
    ),
  );
  checks.push(
    check(
      "graph_comparison.typed_vs_weak_product",
      "product",
      typedWeakAblation.pass === true,
      JSON.stringify(typedWeakAblation.arms),
    ),
  );

  const comparison = await runPathsGraphComparison(candidateCore);
  const perBudget = comparison.perBudget as Record<string, Record<string, any>>;
  checks.push(
    check(
      "graph_comparison.complete",
      "measurement",
      BASELINE_TOKEN_BUDGETS.every((budget) => {
        const row = perBudget[String(budget)];
        return (
          row !== undefined &&
          row.graphOn?.enrolled === EXPECTED_TASK_COUNT &&
          row.graphOff?.enrolled === EXPECTED_TASK_COUNT
        );
      }) &&
        Number(comparison.brokenMeasurements ?? 0) === 0 &&
        ((comparison.errors as string[] | undefined)?.length ?? 0) === 0,
      `broken=${String(comparison.brokenMeasurements)} errors=${((comparison.errors as string[] | undefined) ?? []).length}`,
    ),
  );
  checks.push(
    check(
      "graph_comparison.no_regression_equal_budget",
      "product",
      BASELINE_TOKEN_BUDGETS.every(
        (budget) =>
          perBudget[String(budget)]?.equalBudget === true &&
          (perBudget[String(budget)]?.delta ?? -1) >= 0,
      ),
      BASELINE_TOKEN_BUDGETS.map(
        (budget) =>
          `${budget}:on=${perBudget[String(budget)]?.graphOn.passRate} off=${perBudget[String(budget)]?.graphOff.passRate} delta=${perBudget[String(budget)]?.delta}`,
      ).join(" | "),
    ),
  );

  return {
    data: {
      graphQuality,
      graphQualityError,
      codeGraph: codeGraphWithPrecision,
      persistentCodeGraph,
      rebuild,
      livingBrief,
      typedWeakAblation,
      graphComparison: comparison,
    },
    checks,
  };
}

/** Wave 61 — >=200 paired warm routine queries after 5 warm-ups per arm. */
async function measureRoutinePairedWarm(
  core: ProductCore,
  task: AgentTaskInput,
  budget: BaselineTokenBudget,
  queries = 200,
  warmups = 5,
): Promise<{ coldMs: number; warmP95Ms: number | null; warmP50Ms: number | null; warmSamples: number; warmups: number } | null> {
  let engine: any;
  try {
    const created = await createTaskEngine(core, task);
    engine = created.engine;
    const request = recallRequest(task, budget);
    const coldStart = performance.now();
    await engine.recall(request);
    const coldMs = performance.now() - coldStart;
    for (let index = 0; index < warmups; index += 1) {
      await engine.recall(request);
    }
    const samples: number[] = [];
    for (let index = 0; index < queries; index += 1) {
      const started = performance.now();
      await engine.recall(request);
      samples.push(performance.now() - started);
    }
    return {
      coldMs,
      warmP95Ms: percentileValue(samples, 0.95),
      warmP50Ms: percentileValue(samples, 0.5),
      warmSamples: samples.length,
      warmups,
    };
  } catch {
    return null;
  } finally {
    try {
      engine?.close?.();
    } catch {
      /* best effort */
    }
  }
}

/** Wave 61 — post-correction cache invalidation probe (zero stale cache hits). */
async function measurePostCorrectionInvalidation(core: ProductCore): Promise<{
  ok: boolean;
  warmHits: number;
  missesAfterWrite: number;
  invalidations: number;
  staleCacheHits: number;
}> {
  let engine: any;
  try {
    engine = new core.CortexEngine({ now: () => 1_800_000_000_000 });
    const human = core.generateKeypair("human:p61-cache", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p61-cache", name: "cache", kind: "team" }, human);
    const oldEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "The compatibility exception allows legacy exporter to emit seconds.",
        sourceUri: "doc://p61/rule.md",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const query = { scopeId: scope.id, query: "compatibility exception legacy exporter seconds", k: 5, maxTokens: 2048, embedderId: "test:fts-only" };
    const first = await engine.recall(query);
    const second = await engine.recall(query);
    const statsBefore = engine.recallCacheStats?.() ?? { hits: 0 };
    const warmHits = Number(statsBefore.hits ?? 0);
    // Correction: forget the old evidence (revocation/tombstone), then record
    // the corrected rule. The warmed entry must never be returned again.
    engine.forget({ scopeId: scope.id, evidenceId: oldEvidence.id, reason: "p61-correction" }, human);
    const afterForget = await engine.recall(query);
    const oldIdPresentAfterForget = afterForget.items.some((item: any) => item.id === oldEvidence.id);
    const newEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "The compatibility exception allows legacy exporter to emit milliseconds.",
        sourceUri: "doc://p61/rule.md",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const afterWrite = await engine.recall(query);
    const newPresent = afterWrite.items.some((item: any) => item.id === newEvidence.id);
    const oldContentPresent = afterWrite.items.some(
      (item: any) => typeof item.content === "string" && item.content.includes("emit seconds"),
    );
    const statsAfter = engine.recallCacheStats?.() ?? { hits: 0, misses: 0, scopeInvalidations: 0 };
    const missesAfterWrite = Number(statsAfter.misses ?? 0);
    const invalidations = Number(
      (statsAfter.scopeInvalidations ?? 0) + (statsAfter.invalidations ?? 0),
    );
    const staleCacheHits = oldIdPresentAfterForget || oldContentPresent || !newPresent ? 1 : 0;
    return {
      ok:
        first.status === "ok" &&
        second.status === "ok" &&
        warmHits >= 1 &&
        missesAfterWrite >= 2 &&
        invalidations >= 1 &&
        staleCacheHits === 0,
      warmHits,
      missesAfterWrite,
      invalidations,
      staleCacheHits,
    };
  } catch {
    return { ok: false, warmHits: 0, missesAfterWrite: 0, invalidations: 0, staleCacheHits: 1 };
  } finally {
    try {
      engine?.close?.();
    } catch {
      /* best effort */
    }
  }
}

/** Wave 61 — expired deadline and aborted signal return typed honest degradation. */
async function measureDeadlineAbortDegradation(core: ProductCore): Promise<{
  ok: boolean;
  deadlineDegraded: boolean;
  abortDegraded: boolean;
  staleCacheHits: number;
  stagesCompleted: string[];
}> {
  let engine: any;
  try {
    engine = new core.CortexEngine({ now: () => 1_800_000_000_000 });
    const human = core.generateKeypair("human:p61-deadline", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p61-deadline", name: "deadline", kind: "team" }, human);
    await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "Routine local recall answers direct questions quickly.",
        sourceUri: "doc://p61/deadline.md",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const baseQuery = { scopeId: scope.id, query: "routine local recall direct questions", k: 5, maxTokens: 2048, embedderId: "test:fts-only" };
    await engine.recall(baseQuery);
    await engine.recall(baseQuery); // warm cache
    const controller = new AbortController();
    controller.abort();
    const aborted = await engine.recall({ ...baseQuery, signal: controller.signal });
    const expired = await engine.recall({ ...baseQuery, deadlineMs: 0 });
    const abortDegraded =
      aborted.degraded === true &&
      aborted.incompleteReason === "aborted" &&
      aborted.servedStale === false &&
      aborted.items.length === 0;
    const deadlineDegraded =
      expired.degraded === true &&
      expired.incompleteReason === "deadline_exceeded" &&
      expired.servedStale === false &&
      expired.items.length === 0;
    const staleCacheHits = aborted.items.length > 0 || expired.items.length > 0 ? 1 : 0;
    const stagesCompleted = Array.isArray(expired.stagesCompleted) ? [...expired.stagesCompleted] : [];
    return {
      ok:
        abortDegraded &&
        deadlineDegraded &&
        staleCacheHits === 0 &&
        Array.isArray(expired.stagesCompleted) &&
        Array.isArray(aborted.stagesCompleted),
      deadlineDegraded,
      abortDegraded,
      staleCacheHits,
      stagesCompleted,
    };
  } catch {
    return {
      ok: false,
      deadlineDegraded: false,
      abortDegraded: false,
      staleCacheHits: 1,
      stagesCompleted: [],
    };
  } finally {
    try {
      engine?.close?.();
    } catch {
      /* best effort */
    }
  }
}

/** Wave 61 — worker coherence batching call-reduction + honest completion. */
async function measureWorkerBatchingReduction(
  candidateRoot: string,
  core: ProductCore,
): Promise<{
  ok: boolean;
  baselineCalls: number;
  calls: number;
  callReduction: number;
  failedChunks: number;
  graphComplete: boolean;
  processedChunks: number;
  evidenceCount?: number;
  totalChunks?: number;
  plannedBatches?: number;
  reason?: string;
}> {
  const workerIndex = join(resolve(candidateRoot), "packages", "worker", "src", "index.ts");
  if (!existsSync(workerIndex)) {
    return {
      ok: false,
      baselineCalls: 0,
      calls: 0,
      callReduction: 0,
      failedChunks: 0,
      graphComplete: false,
      processedChunks: 0,
      reason: "worker module unavailable",
    };
  }
  let engine: any;
  try {
    const workerModule = await import(pathToFileURL(workerIndex).href);
    const GraphEnrichmentWorker = workerModule.GraphEnrichmentWorker;
    const COMMUNITY_SUMMARY_SYSTEM_PROMPT = workerModule.COMMUNITY_SUMMARY_SYSTEM_PROMPT;
    engine = new core.CortexEngine({ now: () => 1_800_000_000_000 });
    const human = core.generateKeypair("human:p61-worker", "human");
    const agent = core.generateKeypair("agent:p61-worker", "agent", "machine-1", "human:p61-worker");
    engine.registerPrincipal(human);
    engine.registerPrincipal(agent);
    const scope = engine.createScope({ id: "scope:p61-worker", name: "worker", kind: "team" }, human);
    const tokenSizes = [700, 120, 620, 180, 560, 240, 500, 300, 440, 360, 380, 420];
    const base = "Rule: use milliseconds for both paths; the legacy exporter may emit seconds. ";
    let contentTokens = 0;
    let baselineCalls = 0;
    let baselineCount = 0;
    let baselineTokens = 0;
    for (let index = 0; index < 72; index += 1) {
      const tokens = tokenSizes[index % tokenSizes.length] ?? 300;
      const chars = tokens * 4;
      const marker = `Rule ${String(index).padStart(2, "0")}: `;
      const content = `${marker}${base.repeat(Math.ceil(chars / base.length)).slice(0, Math.max(0, chars - marker.length))}`;
      contentTokens += Math.ceil(content.length / 4);
      if (baselineCount > 0 && (baselineCount >= 4 || baselineTokens + tokens > 1_875)) {
        baselineCalls += 1;
        baselineCount = 0;
        baselineTokens = 0;
      }
      baselineCount += 1;
      baselineTokens += tokens;
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content,
          sourceUri: `doc://p61/worker-${index % 24}.md#chunk-${index % 3}`,
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
    }
    if (baselineCount > 0) baselineCalls += 1;
    let extractionCalls = 0;
    const llm = {
      model: "mock-p61-worker-v1",
      endpointLabel: "mock://p61-worker",
      async completeJson(systemPrompt: string, _userPrompt: string, _maxTokens?: number) {
        if (systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT) extractionCalls += 1;
        return {
          json:
            systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT
              ? { title: "P61 cluster", summary: "A grounded cluster summary." }
              : { entities: [], relations: [], claims: [] },
          usage: { inputTokens: 20, outputTokens: 5 },
        };
      },
    };
    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm,
      scopeId: scope.id,
      concurrency: 1,
      verifyWrittenBeliefs: false,
      semanticGain: false,
      maxCommunities: 0,
      claimAlgebra: false,
      joinKeys: false,
      deterministicValueClaims: false,
    });
    const result = await worker.run();
    const graphComplete =
      result?.accounting?.graphComplete === true &&
      result?.scheduler?.graphComplete === true &&
      result?.failedChunks === 0;
    const callReduction = baselineCalls > 0 ? 1 - extractionCalls / baselineCalls : 0;
    return {
      ok:
        callReduction >= 0.25 &&
        graphComplete &&
        extractionCalls > 0 &&
        result.processedChunks === 72 &&
        result.failedChunks === 0,
      baselineCalls,
      calls: extractionCalls,
      callReduction: round6(callReduction),
      failedChunks: Number(result.failedChunks ?? 0),
      graphComplete,
      processedChunks: Number(result.processedChunks ?? 0),
      evidenceCount: engine.listEvidence(scope.id).length,
      totalChunks: Number(result.totalChunks ?? 0),
      plannedBatches: Number(result.scheduler?.plannedBatches ?? 0),
      ...(contentTokens > 0 ? {} : { reason: "empty workload" }),
    };
  } catch (error) {
    return {
      ok: false,
      baselineCalls: 0,
      calls: 0,
      callReduction: 0,
      failedChunks: 0,
      graphComplete: false,
      processedChunks: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      engine?.close?.();
    } catch {
      /* best effort */
    }
  }
}

export async function runEfficiencyPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const candidateCore = await loadProductCore(options.candidateRoot);
  if (candidateCore === null) {
    throw new Error(`candidate core unavailable under ${options.candidateRoot}`);
  }
  const candidate = await runEfficiencyArm(candidateCore);
  const baseCore = await loadProductCore(options.baseRoot);
  const base = baseCore ? await runEfficiencyArm(baseCore) : null;
  const pairedBudget = BASELINE_TOKEN_BUDGETS[BASELINE_TOKEN_BUDGETS.length - 1] ?? 4096;
  const pairedTask = AGENT_TASK_INPUTS[0];
  const candidatePaired = pairedTask
    ? await measureRoutinePairedWarm(candidateCore, pairedTask, pairedBudget, 200, 5)
    : null;
  const basePaired =
    baseCore && pairedTask
      ? await measureRoutinePairedWarm(baseCore, pairedTask, pairedBudget, 200, 5)
      : null;
  const postCorrection = await measurePostCorrectionInvalidation(candidateCore);
  const degradation = await measureDeadlineAbortDegradation(candidateCore);
  const workerBatching = await measureWorkerBatchingReduction(
    options.candidateRoot,
    candidateCore,
  );
  checks.push(
    check(
      "efficiency.trials_complete",
      "measurement",
      BASELINE_TOKEN_BUDGETS.every((budget) => {
        const report = candidate.byBudget[String(budget)];
        return (
          report !== undefined &&
          report.enrolledTasks === EXPECTED_TASK_COUNT &&
          report.coldSamples === EXPECTED_TASK_COUNT &&
          report.warmSamples === EXPECTED_TASK_COUNT &&
          report.serializedTasks === EXPECTED_TASK_COUNT &&
          report.tasksAttempted === EXPECTED_TASK_COUNT * 2
        );
      }) &&
        candidate.brokenMeasurements === 0 &&
        candidate.errors.length === 0,
      `broken=${candidate.brokenMeasurements} errors=${candidate.errors.length}`,
    ),
  );
  checks.push(
    check(
      "efficiency.base_available",
      "measurement",
      base !== null &&
        BASELINE_TOKEN_BUDGETS.every((budget) => {
          const report = base.byBudget[String(budget)];
          return (
            report !== undefined &&
            report.enrolledTasks === EXPECTED_TASK_COUNT &&
            report.serializedTasks === EXPECTED_TASK_COUNT
          );
        }),
      base === null ? `base core unavailable under ${options.baseRoot}` : "ok",
    ),
  );
  const candidateCostOk = BASELINE_TOKEN_BUDGETS.every((budget) => {
    const report = candidate.byBudget[String(budget)]?.meter;
    return report?.costStatus === "missing_rates" && report?.costUsd === null;
  });
  checks.push(
    check(
      "efficiency.missing_rates_null_cost",
      "measurement",
      candidateCostOk &&
        (base === null ||
          BASELINE_TOKEN_BUDGETS.every((budget) => {
            const report = base.byBudget[String(budget)]?.meter;
            return report?.costStatus === "missing_rates" && report?.costUsd === null;
          })),
      BASELINE_TOKEN_BUDGETS.map((budget) => {
        const meter = candidate.byBudget[String(budget)]?.meter;
        return `${budget}:${meter?.costStatus}/${String(meter?.costUsd)}`;
      }).join(","),
    ),
  );
  checks.push(
    check(
      "efficiency.memory_and_tokens",
      "measurement",
      candidate.peakRssBytes > 0 &&
        BASELINE_TOKEN_BUDGETS.every(
          (budget) =>
            (candidate.byBudget[String(budget)]?.meter.serializedContext?.injected.tokens ??
              0) > 0,
        ),
      `peakRssBytes=${candidate.peakRssBytes}`,
    ),
  );

  const p95s: Record<string, unknown> = {};
  let p95Pass = true;
  let ratioPass = true;
  for (const budget of BASELINE_TOKEN_BUDGETS) {
    const key = String(budget);
    const cand = candidate.byBudget[key];
    const baseReport = base?.byBudget[key];
    const coldOk = (cand?.coldP95Ms ?? Infinity) <= 500;
    const warmOk = (cand?.warmP95Ms ?? Infinity) <= 500;
    const coldRatio =
      baseReport?.coldP95Ms !== null &&
      baseReport?.coldP95Ms !== undefined &&
      baseReport.coldP95Ms > 0
        ? (cand?.coldP95Ms ?? Infinity) / baseReport.coldP95Ms
        : null;
    const warmRatio =
      baseReport?.warmP95Ms !== null &&
      baseReport?.warmP95Ms !== undefined &&
      baseReport.warmP95Ms > 0
        ? (cand?.warmP95Ms ?? Infinity) / baseReport.warmP95Ms
        : null;
    const budgetRatioOk =
      coldRatio !== null &&
      warmRatio !== null &&
      coldRatio <= 1.1 &&
      warmRatio <= 1.1;
    p95Pass = p95Pass && coldOk && warmOk;
    ratioPass = ratioPass && budgetRatioOk;
    p95s[key] = {
      candidate: {
        coldP95Ms: cand?.coldP95Ms ?? null,
        warmP95Ms: cand?.warmP95Ms ?? null,
        coldP50Ms: cand?.coldP50Ms ?? null,
        warmP50Ms: cand?.warmP50Ms ?? null,
      },
      base: baseReport
        ? {
            coldP95Ms: baseReport.coldP95Ms,
            warmP95Ms: baseReport.warmP95Ms,
          }
        : null,
      coldRatio,
      warmRatio,
    };
  }
  checks.push(
    check(
      "efficiency.routine_p95_under_500ms",
      "product",
      p95Pass,
      JSON.stringify(p95s),
    ),
  );
  checks.push(
    check(
      "efficiency.p95_within_110pct_of_b0",
      "product",
      ratioPass,
      JSON.stringify(p95s),
    ),
  );
  checks.push(
    check(
      "efficiency.cost_unknown_not_zero",
      "product",
      candidateCostOk,
      `costStatus=${candidate.byBudget["4096"]?.meter.costStatus} costUsd=${String(candidate.byBudget["4096"]?.meter.costUsd)}`,
    ),
  );
  checks.push(
    check(
      "efficiency.workload_retained",
      "product",
      BASELINE_TOKEN_BUDGETS.every((budget) => {
        const report = candidate.byBudget[String(budget)];
        return (
          report?.tasksAttempted === EXPECTED_TASK_COUNT * 2 &&
          report?.warmupExcluded === EXPECTED_TASK_COUNT * 5
        );
      }),
    ),
  );

  const pairedWarmRatio =
    candidatePaired?.warmP95Ms !== null &&
    candidatePaired?.warmP95Ms !== undefined &&
    basePaired?.warmP95Ms !== null &&
    basePaired?.warmP95Ms !== undefined &&
    basePaired.warmP95Ms > 0
      ? candidatePaired.warmP95Ms / basePaired.warmP95Ms
      : null;
  const routinePairedOk =
    candidatePaired !== null &&
    basePaired !== null &&
    candidatePaired.warmSamples >= 200 &&
    candidatePaired.warmups >= 5 &&
    basePaired.warmSamples >= 200 &&
    basePaired.warmups >= 5 &&
    (candidatePaired.warmP95Ms ?? Infinity) <= 500 &&
    (basePaired.warmP95Ms ?? Infinity) > 0 &&
    pairedWarmRatio !== null &&
    pairedWarmRatio <= 1.1;
  const routinePaired = {
    taskId: pairedTask?.id ?? null,
    budget: pairedBudget,
    queries: 200,
    warmups: 5,
    candidate: candidatePaired,
    base: basePaired,
    warmP95Ratio: pairedWarmRatio,
  };
  checks.push(
    check(
      "efficiency.routine_paired_warm_p95",
      "product",
      routinePairedOk,
      JSON.stringify(routinePaired),
    ),
  );
  checks.push(
    check(
      "efficiency.post_correction_invalidation",
      "product",
      postCorrection.ok && postCorrection.staleCacheHits === 0,
      JSON.stringify(postCorrection),
    ),
  );
  checks.push(
    check(
      "efficiency.deadline_abort_honest_degradation",
      "product",
      degradation.ok && degradation.staleCacheHits === 0,
      JSON.stringify(degradation),
    ),
  );
  checks.push(
    check(
      "efficiency.worker_batching_call_reduction",
      "product",
      workerBatching.ok &&
        workerBatching.callReduction >= 0.25 &&
        workerBatching.failedChunks === 0 &&
        workerBatching.graphComplete,
      JSON.stringify(workerBatching),
    ),
  );

  return {
    data: {
      candidate: {
        byBudget: candidate.byBudget,
        peakRssBytes: candidate.peakRssBytes,
        errors: candidate.errors,
        brokenMeasurements: candidate.brokenMeasurements,
      },
      base: base
        ? {
            byBudget: base.byBudget,
            peakRssBytes: base.peakRssBytes,
            errors: base.errors,
            brokenMeasurements: base.brokenMeasurements,
          }
        : null,
      pairedLatency: p95s,
      routinePaired,
      postCorrection,
      degradation,
      workerBatching,
      rateCard: null,
      costNote: "no rate card supplied; missing_rates => costUsd null (never zero)",
    },
    checks,
  };
}

export async function runQualificationPhase(
  options: PhaseRunOptions,
): Promise<PhaseExecution> {
  const checks: PhaseCheck[] = [];
  const external = checkExternalDatasetAvailability(options.cacheDir);
  checks.push(
    check(
      "protocol.integrity",
      "measurement",
      external.protocolIntegrity.pass,
      `${external.protocolIntegrity.checks.filter((entry) => entry.pass).length}/${external.protocolIntegrity.checks.length}`,
    ),
  );
  checks.push(
    check(
      "protocol.integrity_product",
      "product",
      external.protocolIntegrity.pass &&
        P56_SUITE_CONTRACTS.beir_nfcorpus_full.expectedCounts.documents === 3_633 &&
        P56_SUITE_CONTRACTS.beir_nfcorpus_full.expectedCounts.queries === 323,
    ),
  );

  let dryRun: Record<string, unknown> | null = null;
  let dryRunError: string | null = null;
  try {
    const result = await runExternalBench({
      suites: P56_SUPPORTED_SUITE_IDS.join(","),
      dryRun: true,
      cacheDir: external.cacheDir,
      env: {},
      cwd: options.candidateRoot,
    });
    dryRun = result.report as unknown as Record<string, unknown>;
  } catch (error) {
    dryRunError = error instanceof Error ? error.message : String(error);
  }
  const drySuites = Array.isArray(dryRun?.suites)
    ? (dryRun.suites as Array<Record<string, unknown>>)
    : [];
  const dryNf = drySuites.find((entry) => entry.suiteId === "beir_nfcorpus_full");
  checks.push(
    check(
      "external.dry_run",
      "measurement",
      dryRun !== null &&
        dryRun.unsupportedSuites !== undefined &&
        dryNf !== undefined &&
        dryNf.cacheEntry === "nfcorpus" &&
        dryNf.adapter === "beir",
      dryRunError ?? JSON.stringify(dryNf ?? null),
    ),
  );
  checks.push(
    check(
      "external.nfcorpus_selector_supported",
      "product",
      dryNf !== undefined && (dryRun?.status === "planned") && dryNf.cacheEntry === "nfcorpus",
    ),
  );

  let fixtureRun: Record<string, unknown> | null = null;
  let fixtureManifest: Record<string, unknown> | null = null;
  let fixtureError: string | null = null;
  try {
    const result = await runExternalBench({
      suites: "beir_nfcorpus_full,beir_scifact_full",
      fixture: true,
      outDir: join(options.outDir, "external-fixture"),
      env: {},
      cwd: options.candidateRoot,
      now: options.now,
    });
    fixtureRun = result.report as unknown as Record<string, unknown>;
    fixtureManifest = (result.manifest ?? result.report.manifest ?? null) as Record<string, unknown> | null;
  } catch (error) {
    fixtureError = error instanceof Error ? error.message : String(error);
  }
  const fixtureSuites = Array.isArray(fixtureRun?.suites)
    ? (fixtureRun.suites as Array<Record<string, unknown>>)
    : [];
  const fixturePromoted =
    fixtureRun === null
      ? true
      : fixtureRun.canonicalEligible !== false ||
        fixtureSuites.length === 0 ||
        fixtureSuites.some(
          (entry) =>
            entry.origin !== "cortex_authored" ||
            typeof entry.suiteId !== "string" ||
            !entry.suiteId.startsWith("fixture."),
        ) ||
        fixtureManifest?.canonicalEligible !== false ||
        (fixtureManifest?.flags as Record<string, unknown> | undefined)?.fixture !== true;
  checks.push(
    check(
      "external.fixture_run",
      "measurement",
      fixtureRun !== null && fixtureSuites.length === 2,
      fixtureError ?? `suites=${fixtureSuites.length}`,
    ),
  );
  checks.push(
    check(
      "external.zero_fixture_as_canonical_promotion",
      "product",
      !fixturePromoted,
      `promoted=${String(fixturePromoted)}`,
    ),
  );

  const armIdentity = verifyArmRuntimeIdentity({
    requested: {
      armId: "cortex_tier_c",
      embedderId: "embed-model-v1",
      rerankerId: "rerank-model-v1",
    },
    observed: null,
    prerequisites: { embeddingEndpoint: false, rerankEndpoint: false },
    env: {},
  });
  checks.push(
    check(
      "runtime_identity.unavailable_is_unmeasured",
      "measurement",
      armIdentity.status === "unmeasured" && armIdentity.unmeasured === true && armIdentity.ok === false,
      `status=${armIdentity.status}`,
    ),
  );

  const candidateCore = await loadProductCore(options.candidateRoot);
  const modelEnvKeys = [
    "CORTEX_EMBEDDING_MODEL",
    "CORTEX_RERANK_MODEL",
    "CORTEX_INGEST_MODEL",
  ];
  const missingModelEnv = modelEnvKeys.filter(
    (key) => (process.env[key] ?? "").trim().length === 0,
  );
  const tracks: Array<{
    id: string;
    status: "available" | "unmeasured";
    reason: string | null;
  }> = [
    ...external.suites.map((suite) => ({
      id: suite.suiteId,
      status: suite.status,
      reason: suite.reason,
    })),
    {
      id: "candidate_cpu_zero_key_engine",
      status: candidateCore !== null ? "available" : "unmeasured",
      reason: candidateCore !== null ? null : "candidate_core_unavailable",
    },
    {
      id: "external_model_roles",
      status: missingModelEnv.length === 0 ? "available" : "unmeasured",
      reason:
        missingModelEnv.length === 0
          ? null
          : `missing_env:${missingModelEnv.join(",")}`,
    },
    {
      id: "actual_agent_hosts",
      status: "unmeasured",
      reason: "actual_host_invocation_not_configured",
    },
    {
      id: "tier_ladder_standard",
      status: existsSync(
        join(options.candidateRoot, "evals", "tier-ladder", "results", "tier-comparison.json"),
      )
        ? "available"
        : "unmeasured",
      reason: existsSync(
        join(options.candidateRoot, "evals", "tier-ladder", "results", "tier-comparison.json"),
      )
        ? null
        : "missing_historical_ladder_receipt",
    },
  ];
  checks.push(
    check(
      "tracks.available_and_unmeasured",
      "measurement",
      tracks.length > 0 &&
        tracks.every(
          (track) =>
            (track.status === "available" || track.status === "unmeasured") &&
            (track.status === "available" ? track.reason === null : track.reason !== null),
        ),
      tracks
        .map((track) => `${track.id}:${track.status}`)
        .join(","),
    ),
  );
  checks.push(
    check(
      "tracks.recorded",
      "product",
      tracks.some((track) => track.status === "available") &&
        tracks.some((track) => track.status === "unmeasured"),
      `available=${tracks.filter((track) => track.status === "available").length} unmeasured=${tracks.filter((track) => track.status === "unmeasured").length}`,
    ),
  );

  /* ------------------------------------------- frozen candidate replay kit */
  const nowValue = (options.now ?? (() => new Date()))();
  let candidateVersion = "2.2.0";
  try {
    const parsedPackage = JSON.parse(
      readFileSync(join(options.candidateRoot, "package.json"), "utf8"),
    ) as { version?: unknown };
    if (typeof parsedPackage.version === "string" && parsedPackage.version.trim().length > 0) {
      candidateVersion = parsedPackage.version.trim();
    }
  } catch {
    // fall back to the frozen default version
  }
  const candidateCommit = gitCommitFor(options.candidateRoot) ?? "unpinned";
  const replayKitManifest = buildReplayKitManifest({
    cortexVersion: candidateVersion,
    gitCommit: candidateCommit,
    generatedAt: nowValue.toISOString(),
  });
  const replayKitDigest = computeReplayKitDigest(replayKitManifest);
  const manifestDigestMatches = replayKitDigest === replayKitManifest.manifestSha256;
  let scorecardValid = true;
  try {
    validateScorecard(replayKitManifest.scorecard);
  } catch {
    scorecardValid = false;
  }
  const scorecardMarkdown = renderPublicSafeScorecardMarkdown(replayKitManifest.scorecard);
  const collectLeaks = (
    scan: () => unknown,
  ): string[] => {
    try {
      const result = scan();
      if (Array.isArray(result) && result.length === 0) return [];
      return ["scan_returned_nonempty"];
    } catch (error) {
      return error instanceof Error ? [error.name] : ["scan_error"];
    }
  };
  const replayKitLeaks = {
    manifest: collectLeaks(() =>
      scanForPublicLeaks(canonicalJson(replayKitManifest), "replay kit manifest"),
    ),
    markdown: collectLeaks(() =>
      scanForPublicLeaks(scorecardMarkdown, "scorecard markdown"),
    ),
  };
  const replayKitDatasets = replayKitManifest.datasets.map((dataset) => dataset.id);
  const replayKitCommandIds = replayKitManifest.commands.map((command) => command.id);
  const replayKitPrerequisiteIds = replayKitManifest.prerequisites.map(
    (prerequisite) => prerequisite.id,
  );
  const replayKitLayersSeparated =
    replayKitManifest.separation.localIsNotIndependent === true &&
    replayKitManifest.layers.onMachineLocalRepeatability.id ===
      "on_machine_local_repeatability" &&
    replayKitManifest.layers.liveModelExternalQualification.id ===
      "live_model_external_qualification" &&
    replayKitManifest.layers.independentExternalReproduction.id ===
      "independent_external_reproduction" &&
    replayKitManifest.layers.independentExternalReproduction.status === "unmeasured" &&
    replayKitManifest.layers.independentExternalReproduction.submitted === false &&
    replayKitManifest.layers.independentExternalReproduction.independent === false &&
    replayKitManifest.layers.independentExternalReproduction.verified === false;
  const replayKitIndependentBlank = (() => {
    const blank = replayKitManifest.layers.independentExternalReproduction.blankSubmission;
    return (
      blank.submitter.name === "" &&
      blank.submitter.affiliation === "" &&
      blank.submitter.independent === false &&
      blank.gitCommit === "" &&
      blank.cortexVersion === "" &&
      blank.manifestSha256 === "" &&
      blank.discrepancies.length === 0 &&
      blank.discrepancyAccounting.reviewed === null &&
      blank.failureLog === "" &&
      replayKitManifest.layers.independentExternalReproduction.verificationChecklist.every(
        (item) => item.checked === false && item.required === true,
      )
    );
  })();
  const replayKitScorecardRows = replayKitManifest.scorecard.rows;
  const replayKitScorecardComplete =
    scorecardValid &&
    replayKitScorecardRows.length === SPEC24_ROW_IDS.length &&
    replayKitScorecardRows.every(
      (row) =>
        row.status === "unmeasured" &&
        (row.commandIds?.length ?? 0) > 0 &&
        row.numerator === null &&
        row.denominator === null &&
        row.value === null &&
        row.ci95 === null &&
        row.confidence === null,
    );
  const requiredProtocolCommands = [
    "live_tier_ladder_standard",
    "live_external_scifact_longmemeval",
    "live_external_transfer_nfcorpus",
    "independent_verify_submission",
  ];
  const replayKitProtocolReady =
    external.protocolIntegrity.pass &&
    replayKitDatasets.includes("default_recall_expanded_64_96") &&
    replayKitDatasets.includes("beir_scifact_full") &&
    replayKitDatasets.includes("beir_nfcorpus_frozen") &&
    replayKitDatasets.includes("longmemeval_s_full") &&
    replayKitDatasets.includes("frozen_agent_tasks") &&
    replayKitPrerequisiteIds.includes("live_model_roles") &&
    replayKitPrerequisiteIds.includes("live_dataset_scifact") &&
    replayKitPrerequisiteIds.includes("live_dataset_nfcorpus") &&
    replayKitPrerequisiteIds.includes("live_dataset_longmemeval") &&
    replayKitPrerequisiteIds.includes("independent_external_submitter") &&
    requiredProtocolCommands.every((id) => replayKitCommandIds.includes(id)) &&
    replayKitManifest.layers.liveModelExternalQualification.datasetIds.length ===
      replayKitManifest.datasets.length &&
    replayKitManifest.limitations.includes(
      "On-machine local repeatability uses a disposable clean home and built tarballs but runs on one machine; it does not establish independent external reproduction.",
    );

  checks.push(
    check(
      "qualification.replay_kit_manifest",
      "measurement",
      manifestDigestMatches &&
        replayKitManifest.manifestSha256 === replayKitDigest &&
        replayKitManifest.gitCommit === candidateCommit &&
        replayKitManifest.cortexVersion === candidateVersion &&
        replayKitLayersSeparated &&
        replayKitIndependentBlank,
      `sha256=${replayKitManifest.manifestSha256} digestMatches=${manifestDigestMatches} commit=${replayKitManifest.gitCommit} version=${replayKitManifest.cortexVersion}`,
    ),
  );
  checks.push(
    check(
      "qualification.replay_kit_protocol_ready",
      "product",
      replayKitProtocolReady,
      `datasets=${replayKitDatasets.length} prerequisites=${replayKitPrerequisiteIds.length} commands=${replayKitCommandIds.length}`,
    ),
  );
  checks.push(
    check(
      "qualification.replay_kit_public_safe",
      "measurement",
      replayKitLeaks.manifest.length === 0 &&
        replayKitLeaks.markdown.length === 0 &&
        scorecardMarkdown.length > 0,
      `manifestLeaks=${replayKitLeaks.manifest.length} markdownLeaks=${replayKitLeaks.markdown.length}`,
    ),
  );
  checks.push(
    check(
      "qualification.replay_kit_scorecard_complete",
      "product",
      replayKitScorecardComplete,
      `rows=${replayKitScorecardRows.length}/${SPEC24_ROW_IDS.length} valid=${scorecardValid}`,
    ),
  );

  /* ------------------------------------- synthetic verifier controls suite */
  const verifierControls = runQualificationVerifierControls();
  const verifierControlLeaks = collectLeaks(() =>
    scanForPublicLeaks(canonicalJson(verifierControls), "verifier controls"),
  );
  const controlsRejectedWithExpectedCode = verifierControls.controls.every(
    (control) =>
      control.rejected &&
      control.expectedReasonPresent &&
      control.ok === false &&
      control.exitCode === 1 &&
      control.allowedClaims.length === 0,
  );
  const validBundleAccepted =
    verifierControls.validBundle.ok &&
    verifierControls.validBundle.exitCode === 0 &&
    verifierControls.validBundle.errors === 0 &&
    verifierControls.validBundle.qualified === true &&
    verifierControls.validBundle.canonicalEligible === true &&
    verifierControls.validBundle.allowedClaims.length > 0;
  checks.push(
    check(
      "qualification.verifier_valid_bundle_accepted",
      "measurement",
      validBundleAccepted,
      `ok=${verifierControls.validBundle.ok} qualified=${verifierControls.validBundle.qualified} canonicalEligible=${verifierControls.validBundle.canonicalEligible} errors=${verifierControls.validBundle.errors}`,
    ),
  );
  checks.push(
    check(
      "qualification.verifier_invalid_controls_rejected",
      "measurement",
      verifierControls.ok &&
        verifierControls.allInvalidRejected &&
        verifierControls.allRequiredControlsCovered &&
        controlsRejectedWithExpectedCode,
      `rejected=${verifierControls.controls.filter((control) => control.rejected).length}/${verifierControls.controls.length} missing=${verifierControls.missingControlIds.join(",") || "none"}`,
    ),
  );
  checks.push(
    check(
      "qualification.verifier_controls_public_safe",
      "product",
      verifierControlLeaks.length === 0 &&
        verifierControls.schema === "cortex/qualification-verifier-controls@1" &&
        verifierControls.controls.length >= 12,
      `controls=${verifierControls.controls.length} leaks=${verifierControlLeaks.length} schema=${verifierControls.schema}`,
    ),
  );

  /* ----------------------------------- Spec 24 section 2 readiness matrix */
  const scorecardReadiness = buildSpec24ScorecardReadiness({
    candidateRoot: options.candidateRoot,
  });
  const readinessLeaks = collectLeaks(() =>
    scanForPublicLeaks(canonicalJson(scorecardReadiness), "scorecard readiness"),
  );
  const readinessStatusesValid = scorecardReadiness.rows.every(
    (row) =>
      row.status === "available_local" ||
      row.status === "unmeasured_missing_prerequisite",
  );
  const readinessExplicitLabelsPresent = (() => {
    const allLabels = scorecardReadiness.rows
      .flatMap((row) => row.missingPrerequisiteLabels)
      .join(" | ");
    const descriptorLabels = scorecardReadiness.missingPrerequisites
      .map((entry) => entry.label)
      .join(" | ");
    const combined = `${allLabels} | ${descriptorLabels}`;
    return (
      /live model roles/iu.test(combined) &&
      /NFCorpus/u.test(combined) &&
      /LongMemEval-S/u.test(combined) &&
      /human participant/iu.test(combined) &&
      /assistive-technology/iu.test(combined) &&
      /outside clean-machine replication/iu.test(combined)
    );
  })();
  const candidateVerifierEntrypointPresent =
    existsSync(join(options.candidateRoot, "evals", "reproduce", "src", "verify-qualification.ts")) &&
    existsSync(join(options.candidateRoot, "evals", "reproduce", "src", "p62-verifier.ts")) &&
    existsSync(join(options.candidateRoot, "evals", "reproduce", "src", "p62-replay-kit.ts")) &&
    existsSync(join(options.candidateRoot, "evals", "reproduce", "REPRODUCTION-SUBMISSION.md"));
  checks.push(
    check(
      "qualification.scorecard_rows_enumerated",
      "measurement",
      scorecardReadiness.ok &&
        scorecardReadiness.allSpec24RowsEnumerated &&
        scorecardReadiness.rows.length === SPEC24_ROW_IDS.length &&
        readinessStatusesValid &&
        readinessLeaks.length === 0 &&
        scorecardReadiness.counts.availableLocal +
          scorecardReadiness.counts.unmeasuredMissingPrerequisite ===
          SPEC24_ROW_IDS.length,
      `rows=${scorecardReadiness.rows.length}/${SPEC24_ROW_IDS.length} availableLocal=${scorecardReadiness.counts.availableLocal} unmeasured=${scorecardReadiness.counts.unmeasuredMissingPrerequisite} leaks=${readinessLeaks.length}`,
    ),
  );
  checks.push(
    check(
      "qualification.scorecard_missing_prerequisites_named",
      "product",
      scorecardReadiness.explicitMissingPrerequisitesNamed &&
        readinessExplicitLabelsPresent &&
        scorecardReadiness.missingPrerequisites.length >= 5,
      `explicit=${scorecardReadiness.explicitMissingPrerequisiteIds.join(",")} descriptors=${scorecardReadiness.missingPrerequisites.length}`,
    ),
  );
  checks.push(
    check(
      "qualification.frozen_candidate_artifacts_ready",
      "product",
      candidateVerifierEntrypointPresent &&
        replayKitProtocolReady &&
        replayKitScorecardComplete,
      `manifestSha256=${replayKitManifest.manifestSha256} candidateCommit=${candidateCommit} cortexVersion=${candidateVersion}`,
    ),
  );

  mkdirSync(options.outDir, { recursive: true });
  writeAtomicText(
    join(options.outDir, "replay-kit-manifest.json"),
    `${JSON.stringify(replayKitManifest, null, 2)}\n`,
  );
  writeAtomicText(join(options.outDir, "scorecard.md"), scorecardMarkdown);
  writeAtomicText(
    join(options.outDir, "qualification-readiness.json"),
    `${JSON.stringify(scorecardReadiness, null, 2)}\n`,
  );
  writeAtomicText(
    join(options.outDir, "verifier-controls.json"),
    `${JSON.stringify(verifierControls, null, 2)}\n`,
  );

  return {
    data: {
      protocol: external.protocolIntegrity,
      availability: external,
      dryRun,
      dryRunError,
      fixture: {
        report: fixtureRun,
        manifest: fixtureManifest,
        error: fixtureError,
        promotionChecked: true,
        promoted: fixturePromoted,
      },
      armRuntimeIdentity: armIdentity,
      tracks,
      replayKit: {
        manifest: replayKitManifest,
        manifestSha256: replayKitManifest.manifestSha256,
        recomputedDigest: replayKitDigest,
        digestMatches: manifestDigestMatches,
        scorecardValid,
        scorecardMarkdownSha256: sha256Hex(scorecardMarkdown),
        scorecardMarkdown,
        publicLeaks: replayKitLeaks,
        layersSeparated: replayKitLayersSeparated,
        independentBlank: replayKitIndependentBlank,
        protocolReady: replayKitProtocolReady,
        candidateCommit,
        candidateVersion,
        artifacts: {
          manifest: "replay-kit-manifest.json",
          scorecard: "scorecard.md",
          readiness: "qualification-readiness.json",
          verifierControls: "verifier-controls.json",
        },
      },
      verifierControls: {
        ...verifierControls,
        validBundleAccepted,
        controlsRejectedWithExpectedCode,
        publicLeaks: verifierControlLeaks,
      },
      scorecardReadiness: {
        ...scorecardReadiness,
        publicLeaks: readinessLeaks,
        explicitLabelsPresent: readinessExplicitLabelsPresent,
      },
      scorecardRows: scorecardReadiness.rows,
      missingPrerequisites: scorecardReadiness.missingPrerequisites,
      frozenCandidate: {
        candidateCommit,
        candidateVersion,
        candidateVerifierEntrypointPresent,
        protocolReady: replayKitProtocolReady,
        artifactsReady: replayKitProtocolReady && replayKitScorecardComplete,
      },
      qualificationNote:
        "readiness only; sealed qualification run (qualify node) owns confirmation tracks and actual model/agent observations",
    },
    checks,
  };
}

/* ---------------------------------------------------------- orchestration */

export function renderSummaryMarkdown(report: AgentRetrievalReport): string {
  const measurements = report.checks.filter((entry) => entry.kind === "measurement");
  const products = report.checks.filter((entry) => entry.kind === "product");
  const lines: string[] = [];
  lines.push(`# Agent retrieval report — ${report.driver.phase}`);
  lines.push("");
  lines.push(`- Schema: \`${report.schema}\``);
  lines.push(`- Driver: \`${report.driver.version}\``);
  lines.push(`- Generated: ${report.driver.generatedAt}`);
  lines.push(`- measurementPass: **${report.measurementPass ? "true" : "false"}**`);
  lines.push(`- productPass: **${report.productPass ? "true" : "false"}**`);
  lines.push("");
  lines.push("## Digests");
  lines.push("");
  lines.push(`- Base tree: \`${report.digests.baseTree}\` (${report.base.fileCount} files)`);
  lines.push(`- Candidate tree: \`${report.digests.candidateTree}\` (${report.candidate.fileCount} files)`);
  lines.push(`- Base package: \`${report.digests.basePackage}\``);
  lines.push(`- Candidate package: \`${report.digests.candidatePackage}\``);
  lines.push(`- Identical resolution: ${report.digests.identicalResolution}`);
  lines.push(`- Base root: \`${report.base.root}\``);
  lines.push(`- Candidate root: \`${report.candidate.root}\``);
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  lines.push(`### Measurement (${measurements.filter((entry) => entry.status === "pass").length}/${measurements.length} pass)`);
  lines.push("");
  for (const entry of measurements) {
    lines.push(`- [${entry.status}] \`${entry.id}\`${entry.detail ? ` — ${entry.detail}` : ""}`);
  }
  lines.push("");
  lines.push(`### Product (${products.filter((entry) => entry.status === "pass").length}/${products.length} pass)`);
  lines.push("");
  for (const entry of products) {
    lines.push(`- [${entry.status}] \`${entry.id}\`${entry.detail ? ` — ${entry.detail}` : ""}`);
  }
  const unmeasured = report.checks.filter((entry) => entry.status === "unmeasured");
  if (unmeasured.length > 0) {
    lines.push("");
    lines.push(`### Unmeasured (${unmeasured.length})`);
    lines.push("");
    for (const entry of unmeasured) {
      lines.push(`- \`${entry.id}\`${entry.detail ? ` — ${entry.detail}` : ""}`);
    }
  }
  const data = report.data as Record<string, any>;
  if (report.driver.phase === "baseline" && data.oracle) {
    lines.push("");
    lines.push("## Baseline B0 controls");
    lines.push("");
    lines.push(
      `- Oracle discrimination: ${data.oracle.satisfied}/${data.oracle.total} satisfied (adversarial ${data.oracle.adversarialSatisfied}/${data.oracle.adversarialTotal})`,
    );
    if (Array.isArray(data.arms?.table)) {
      lines.push("");
      lines.push("| arm | budget | passed | enrolled | passRate | wilson 95% |");
      lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
      for (const row of data.arms.table) {
        lines.push(
          `| ${row.arm} | ${row.budget} | ${row.passed} | ${row.enrolled} | ${row.passRate} | [${row.wilsonCi95?.[0]}, ${row.wilsonCi95?.[1]}] |`,
        );
      }
    }
    const diag = data.routeParity?.candidate?.diagnosticCodes ?? {};
    lines.push("");
    lines.push(`- Route parity diagnostics: \`${JSON.stringify(diag)}\``);
    lines.push(`- Route parity measurementValid: ${data.routeParity?.candidate?.measurementValid}`);
    lines.push(`- Route parity ok: ${data.routeParity?.candidate?.ok}`);
    lines.push(
      `- External suites: available=${JSON.stringify(data.external?.available ?? [])} unmeasured=${JSON.stringify(data.external?.unmeasured ?? [])}`,
    );
    if (data.abstention) {
      lines.push(
        `- Abstention default: correct=${data.abstention.default.correctAbstentionRate} falseAbs=${data.abstention.default.falseAbstentionRate} falseAns=${data.abstention.default.falseAnswerRate}`,
      );
      lines.push(
        `- Abstention calibrated: correct=${data.abstention.calibrated.correctAbstentionRate} falseAbs=${data.abstention.calibrated.falseAbstentionRate} falseAns=${data.abstention.calibrated.falseAnswerRate}`,
      );
    }
  }
  if (report.driver.phase === "ranking" && data.pairedVsB0) {
    lines.push("");
    lines.push("## Ranking paired bootstrap vs B0");
    lines.push("");
    for (const [budget, paired] of Object.entries(data.pairedVsB0)) {
      if (!paired || typeof paired !== "object") continue;
      const entry = paired as Record<string, any>;
      lines.push(
        `- Budget ${budget}: before=${entry.beforeMean} after=${entry.afterMean} delta=${entry.meanDelta} ci95=${JSON.stringify(entry.ci95Delta)} verdict=${entry.verdict}`,
      );
    }
    lines.push("");
    lines.push(`- Stage loss buckets (4096): \`${JSON.stringify(data.stageLoss?.primary?.["4096"]?.buckets ?? {})}\``);
    if (data.stageTrace !== null && data.stageTrace !== undefined) {
      lines.push(`- Stage trace summary: traces=${data.stageTrace.traces} stages=${Object.keys(data.stageTrace.stages ?? {}).length}`);
    }
    if (data.abstention) {
      lines.push(
        `- Abstention default: correct=${data.abstention.default.correctAbstentionRate} falseAbs=${data.abstention.default.falseAbstentionRate} falseAns=${data.abstention.default.falseAnswerRate} (pass=${data.abstention.floors?.default?.pass})`,
      );
      lines.push(
        `- Abstention calibrated: correct=${data.abstention.calibrated.correctAbstentionRate} falseAbs=${data.abstention.calibrated.falseAbstentionRate} falseAns=${data.abstention.calibrated.falseAnswerRate} (pass=${data.abstention.floors?.calibrated?.pass})`,
      );
    }
    if (data.p59Ablations) {
      const abl = data.p59Ablations as Record<string, any>;
      lines.push(
        `- P59 ablation reference: ${abl.referenceArm}; combined 4096 pass=${abl.combined?.reports?.["4096"]?.passRate}; all-off 4096 pass=${abl.allOff?.reports?.["4096"]?.passRate}`,
      );
      for (const lever of (abl.levers ?? []) as string[]) {
        const single = abl.singleSwitch?.[lever]?.pairedVsB0?.["4096"];
        const loo = abl.leaveOneOut?.[lever]?.pairedVsCombined?.["4096"];
        lines.push(
          `- P59 ${lever}: single delta=${single?.meanDelta ?? "n/a"} (${single?.verdict ?? "missing"}); leave-one-out delta vs combined=${loo?.meanDelta ?? "n/a"} (${loo?.verdict ?? "missing"})`,
        );
      }
    }
    lines.push(`- Strongest control at 4096: ${data.strongestControl?.arm} (${data.strongestControl?.passRate4096})`);
  }
  if (report.driver.phase === "paths" && data.graphComparison) {
    lines.push("");
    lines.push("## Graph comparison");
    lines.push("");
    lines.push(`- Hard invariants: ${data.graphQuality?.allHardInvariantsPass}`);
    lines.push(`- Code graph projection: ${data.codeGraph?.pass}`);
    lines.push(`- Persistent precision: ${JSON.stringify(data.codeGraph?.precision ?? null)}`);
    lines.push(`- Persistent edit/rename/forget/rebuild: ${data.persistentCodeGraph?.pass}`);
    lines.push(`- Engine rebuild: ${data.rebuild?.pass}`);
    lines.push(`- Living brief withholding: ${data.livingBrief?.pass}`);
    lines.push(`- Typed vs weak vs graph-off: ${data.typedWeakAblation?.pass}`);
    lines.push(`- On/off comparison: \`${JSON.stringify(data.graphComparison.perBudget)}\``);
  }
  if (report.driver.phase === "efficiency" && data.pairedLatency) {
    lines.push("");
    lines.push("## Efficiency");
    lines.push("");
    lines.push(`- Paired latency: \`${JSON.stringify(data.pairedLatency)}\``);
    lines.push(`- Rate card: ${String(data.rateCard)} (missing tariffs yield null cost, never 0)`);
    lines.push(`- Candidate peak RSS bytes: ${data.candidate?.peakRssBytes}`);
  }
  if (report.driver.phase === "qualification" && data.tracks) {
    lines.push("");
    lines.push("## Qualification tracks");
    lines.push("");
    for (const track of data.tracks as Array<Record<string, unknown>>) {
      lines.push(`- ${track.id}: ${track.status}${track.reason ? ` (${track.reason})` : ""}`);
    }
    lines.push("");
    lines.push(`- Fixture promotion: ${data.fixture?.promoted}`);
    if (data.replayKit) {
      const replayKit = data.replayKit as Record<string, any>;
      lines.push("");
      lines.push("## Replay kit readiness");
      lines.push("");
      lines.push(`- Manifest SHA-256: \`${replayKit.manifestSha256}\``);
      lines.push(`- Recomputed digest matches: ${replayKit.digestMatches}`);
      lines.push(`- Layers separated: ${replayKit.layersSeparated}`);
      lines.push(`- Independent blank template: ${replayKit.independentBlank}`);
      lines.push(`- Protocol ready: ${replayKit.protocolReady}`);
      lines.push(`- Scorecard rows: ${replayKit.manifest?.scorecard?.rows?.length ?? 0}`);
      lines.push(`- Scorecard markdown SHA-256: \`${replayKit.scorecardMarkdownSha256}\``);
      lines.push(
        `- Public leaks: manifest=${replayKit.publicLeaks?.manifest?.length ?? 0} markdown=${replayKit.publicLeaks?.markdown?.length ?? 0}`,
      );
    }
    if (data.verifierControls) {
      const controls = data.verifierControls as Record<string, any>;
      lines.push("");
      lines.push("## Qualification verifier controls");
      lines.push("");
      lines.push(`- Valid clean bundle accepted: ${controls.validBundleAccepted}`);
      lines.push(
        `- Invalid controls rejected: ${(controls.controls as any[]).filter((entry) => entry.rejected).length}/${(controls.controls as any[]).length}`,
      );
      for (const control of (controls.controls as Array<Record<string, any>>) ?? []) {
        lines.push(
          `- \`${control.id}\`: expected \`${control.expectedReasonCode}\`; rejected=${control.rejected}; observed=${(control.observedReasonCodes as string[]).join(",")}`,
        );
      }
    }
    if (data.scorecardReadiness) {
      const readiness = data.scorecardReadiness as Record<string, any>;
      lines.push("");
      lines.push("## Spec 24 §2 scorecard readiness");
      lines.push("");
      lines.push(
        `- available_local=${readiness.counts?.availableLocal} unmeasured_missing_prerequisite=${readiness.counts?.unmeasuredMissingPrerequisite} total=${readiness.counts?.total}`,
      );
      for (const row of (readiness.rows as Array<Record<string, any>>) ?? []) {
        lines.push(
          `- \`${row.id}\`: ${row.status}${(row.missingPrerequisites as string[]).length > 0 ? ` — missing ${(row.missingPrerequisites as string[]).join(", ")}` : ""}`,
        );
      }
      lines.push("");
      lines.push("- Named missing prerequisites:");
      for (const missing of (data.missingPrerequisites as Array<Record<string, any>>) ?? []) {
        lines.push(`  - \`${missing.id}\`: ${missing.label}`);
      }
    }
  }
  lines.push("");
  lines.push("## Verdict reasons");
  lines.push("");
  if (report.verdict.reasons.length === 0) {
    lines.push("- none");
  } else {
    for (const reason of report.verdict.reasons) lines.push(`- ${reason}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function executePhase(options: PhaseRunOptions): Promise<PhaseExecution> {
  switch (options.phase) {
    case "baseline":
      return runBaselinePhase(options);
    case "targets":
      return runTargetsPhase(options);
    case "handoff":
      return runHandoffPhase(options);
    case "ranking":
      return runRankingPhase(options);
    case "paths":
      return runPathsPhase(options);
    case "efficiency":
      return runEfficiencyPhase(options);
    case "qualification":
      return runQualificationPhase(options);
    default:
      throw new AgentRetrievalUsageError(
        "unknown_phase",
        `unknown phase "${String(options.phase)}"`,
      );
  }
}

export async function runAgentRetrievalPhase(
  options: PhaseRunOptions & { candidateRoot?: string },
): Promise<AgentRetrievalReport> {
  const candidateRootResolved = resolve(options.candidateRoot ?? driverRepoRoot());
  const roots = resolvePhaseRoots(options.phase, options.baseRoot, candidateRootResolved);
  const baseDigest = computeTreeDigest(roots.baseRoot);
  const candidateDigest = computeTreeDigest(roots.candidateRoot);
  const generatedAt = (options.now ?? (() => new Date()))().toISOString();
  const execution = await executePhase({
    ...options,
    baseRoot: roots.baseRoot,
    candidateRoot: roots.candidateRoot,
  });
  const checks = execution.checks;
  const measurementChecks = checks.filter((entry) => entry.kind === "measurement");
  const productChecks = checks.filter((entry) => entry.kind === "product");
  const measurementPass = measurementChecks.every((entry) => entry.status === "pass");
  const productPass = productChecks.every((entry) => entry.status === "pass");
  const reasons: string[] = [];
  for (const entry of measurementChecks) {
    if (entry.status !== "pass") reasons.push(`measurement:${entry.id}${entry.detail ? `:${entry.detail}` : ""}`);
  }
  for (const entry of productChecks) {
    if (entry.status !== "pass") reasons.push(`product:${entry.id}${entry.detail ? `:${entry.detail}` : ""}`);
  }
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const reportPath = join(outDir, "report.json");
  const summaryPath = join(outDir, "summary.md");
  const report: AgentRetrievalReport = {
    schema: AGENT_RETRIEVAL_REPORT_SCHEMA,
    driver: {
      version: AGENT_RETRIEVAL_DRIVER_VERSION,
      phase: options.phase,
      argv: [...(options.argv ?? process.argv.slice(2))],
      generatedAt,
    },
    base: baseDigest,
    candidate: candidateDigest,
    digests: {
      baseTree: baseDigest.treeDigest,
      candidateTree: candidateDigest.treeDigest,
      basePackage: baseDigest.packageDigest,
      candidatePackage: candidateDigest.packageDigest,
      baseLock: baseDigest.lockDigest,
      candidateLock: candidateDigest.lockDigest,
      identicalResolution: roots.identicalResolution,
      treesIdentical: baseDigest.treeDigest === candidateDigest.treeDigest,
      packagesIdentical: baseDigest.packageDigest === candidateDigest.packageDigest,
    },
    measurementPass,
    productPass,
    verdict: {
      measurement: measurementPass ? "pass" : "fail",
      product: productPass ? "pass" : "fail",
      reasons,
    },
    checks,
    unmeasured: checks.filter((entry) => entry.status === "unmeasured"),
    phase: options.phase,
    data: execution.data,
    outDir,
    reportPath,
    summaryPath,
  };
  writeAtomicText(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  writeAtomicText(summaryPath, renderSummaryMarkdown(report));
  return report;
}

export interface AgentRetrievalCliIo {
  cwd?: string;
  candidateRoot?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => Date;
  routeProbeOptions?: RunRouteParityProbeOptions;
  cacheDir?: string;
}

export async function runAgentRetrievalCli(
  argv: readonly string[] = process.argv.slice(2),
  io: AgentRetrievalCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const cwd = io.cwd ?? process.cwd();
  let parsed: ParsedAgentRetrievalArgs;
  try {
    parsed = parseAgentRetrievalCliArgs(argv, cwd);
  } catch (error) {
    if (error instanceof AgentRetrievalUsageError) {
      err(`agent-retrieval: ${error.message}`);
      err(AGENT_RETRIEVAL_USAGE);
      return 2;
    }
    throw error;
  }
  if (parsed.help) {
    out(AGENT_RETRIEVAL_USAGE);
    return 0;
  }
  try {
    const report = await runAgentRetrievalPhase({
      phase: parsed.phase,
      baseRoot: parsed.baseRoot,
      candidateRoot: io.candidateRoot ?? resolve(cwd),
      outDir: parsed.outDir,
      argv: [...argv],
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.routeProbeOptions !== undefined
        ? { routeProbeOptions: io.routeProbeOptions }
        : {}),
      ...(io.cacheDir !== undefined ? { cacheDir: io.cacheDir } : {}),
    });
    out(
      JSON.stringify({
        schema: report.schema,
        phase: report.phase,
        measurementPass: report.measurementPass,
        productPass: report.productPass,
        reportPath: report.reportPath,
        summaryPath: report.summaryPath,
      }),
    );
    return report.measurementPass ? 0 : 1;
  } catch (error) {
    if (error instanceof AgentRetrievalUsageError) {
      err(`agent-retrieval: ${error.message}`);
      return 2;
    }
    err(`agent-retrieval: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await runAgentRetrievalCli();
  process.exit(code);
}
