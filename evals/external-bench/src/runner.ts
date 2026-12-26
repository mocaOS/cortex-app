#!/usr/bin/env bun
/**
 * External benchmark campaign runner (Wave 50 §2.2).
 *
 * Implements the existing `--suites` / `--cache-dir` entry point named by the
 * `external` credibility profile. The real adapters are `longmemeval_s_full`,
 * `beir_scifact_full` and the Wave 56 pinned second BEIR corpus
 * `beir_nfcorpus_full`; every other external registry entry stays visible and
 * is reported explicitly as unsupported.
 *
 * Contract:
 *   - `--suites <a,b>` selects external registry ids (or `all` for the whole
 *     external registry). Unknown, duplicate, empty or malformed selectors
 *     fail with exit code 2.
 *   - Live runs require `--out <dir>`; fixture runs without `--out` use
 *     disposable storage and print their report to stdout.
 *   - `--dry-run` validates selectors/paths without fetching dataset content
 *     and never writes files.
 *   - `--fixture` executes the real adapters and scorers on tiny local inputs,
 *     with distinct fixture ids, `cortex_authored` origin and
 *     `canonicalEligible: false`. Missing live inputs never fall back to
 *     fixture mode.
 *   - Per-suite files are isolated under `<out>/suites/`; manifest and files
 *     are written atomically with `manifest.json` last.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import {
  buildBenchmarkManifest,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type ModelRoleInput,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type SuiteStatus,
} from "../../credibility/src/manifest.ts";
import {
  BENCHMARK_REGISTRY,
  getBenchmarkEntry,
  type BenchmarkDatasetEntry,
} from "../../credibility/src/registry.ts";
import {
  loadBeirDataset,
  runBeirEvaluation,
  type BeirArm,
  type BeirEvaluationResult,
} from "./beir.ts";
import {
  P56_SUPPORTED_SUITE_IDS,
  getP56SuiteContract,
  type P56ExternalSuiteId,
} from "./p56-protocol.ts";
import {
  LONG_MEM_EVAL_PINNED_DATASET,
  LONG_MEM_EVAL_UPSTREAM_REF,
  isAbstentionAnswer,
  prepareLongMemEvalDataset,
  runLongMemEval,
  type AnswerJudge,
  type AnswerReader,
  type LongMemEvalRunResult,
} from "./longmemeval.ts";

/* --------------------------------------------------------------- constants */

export const EXTERNAL_BENCH_REPORT_SCHEMA = "cortex/external-bench-report@1";
export const EXTERNAL_SUITE_RESULT_SCHEMA = "cortex/external-suite-result@1";

export const EXTERNAL_SUPPORTED_SUITE_IDS = [
  "longmemeval_s_full",
  "beir_scifact_full",
  "beir_nfcorpus_full",
] as const;
export type ExternalSupportedSuiteId =
  (typeof EXTERNAL_SUPPORTED_SUITE_IDS)[number];

const SUPPORTED_SET: ReadonlySet<string> = new Set(EXTERNAL_SUPPORTED_SUITE_IDS);
const P56_SUITE_SET: ReadonlySet<string> = new Set(P56_SUPPORTED_SUITE_IDS);
const DEFAULT_CACHE_RELATIVE = join(".local", "state", "cortex-bench-cache");
const BOOTSTRAP_SEED = 42;
const BOOTSTRAP_RESAMPLES = 2000;

const MASK64_RE = /^[0-9a-f]{64}$/;

export class ExternalBenchUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalBenchUsageError";
  }
}

export class ExternalBenchDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalBenchDataError";
  }
}

/* --------------------------------------------------------------- selectors */

export interface UnsupportedExternalSuite {
  id: string;
  reason: string;
  accessStatus: string;
}

export interface ResolvedExternalSelector {
  requestedSuites: string[];
  supportedSuites: ExternalSupportedSuiteId[];
  unsupportedSuites: UnsupportedExternalSuite[];
  expandedAll: boolean;
}

export function listExternalRegistryEntries(): readonly BenchmarkDatasetEntry[] {
  return BENCHMARK_REGISTRY.filter((entry) => entry.origin === "external");
}

function splitSelectorRaw(selector: string | readonly string[]): string[] {
  if (typeof selector === "string") {
    const rawParts = selector.split(",").map((part) => part.trim());
    if (rawParts.length === 0 || rawParts.every((part) => part.length === 0)) {
      throw new ExternalBenchUsageError(
        "empty --suites selector; provide comma-separated external registry ids or 'all'",
      );
    }
    if (rawParts.some((part) => part.length === 0)) {
      throw new ExternalBenchUsageError(
        "malformed --suites selector: empty entry (trailing or repeated comma)",
      );
    }
    return rawParts;
  }
  const parts = selector.flatMap((entry) => entry.split(",")).map((part) => part.trim());
  if (parts.length === 0) {
    throw new ExternalBenchUsageError("empty --suites selector");
  }
  if (parts.some((part) => part.length === 0)) {
    throw new ExternalBenchUsageError(
      "malformed --suites selector: empty entry (trailing or repeated comma)",
    );
  }
  return parts;
}

export function resolveExternalSelector(
  selector: string | readonly string[],
): ResolvedExternalSelector {
  const parts = splitSelectorRaw(selector);
  const seen = new Set<string>();
  for (const part of parts) {
    if (seen.has(part)) {
      throw new ExternalBenchUsageError(`duplicate suite selector "${part}"`);
    }
    seen.add(part);
  }
  const hasAll = parts.includes("all");
  if (hasAll && parts.length > 1) {
    throw new ExternalBenchUsageError("'all' must be the only value of --suites");
  }
  let requestedSuites: string[];
  let expandedAll = false;
  if (hasAll) {
    requestedSuites = listExternalRegistryEntries().map((entry) => entry.id);
    expandedAll = true;
  } else {
    requestedSuites = parts;
  }

  for (const id of requestedSuites) {
    const entry = getBenchmarkEntry(id);
    if (entry === undefined) {
      // beir_nfcorpus_full is pinned by the p56 protocol contract even when it
      // is not yet listed in the external credibility registry.
      if (P56_SUITE_SET.has(id)) continue;
      throw new ExternalBenchUsageError(`unknown external suite selector "${id}"`);
    }
    if (entry.origin !== "external") {
      throw new ExternalBenchUsageError(
        `suite selector "${id}" is not an external benchmark (origin=${entry.origin})`,
      );
    }
  }

  const supportedSuites: ExternalSupportedSuiteId[] = [];
  const unsupportedSuites: UnsupportedExternalSuite[] = [];
  for (const id of requestedSuites) {
    if (SUPPORTED_SET.has(id)) {
      supportedSuites.push(id as ExternalSupportedSuiteId);
    } else {
      const entry = getBenchmarkEntry(id);
      unsupportedSuites.push({
        id,
        reason: "adapter_not_implemented",
        accessStatus: entry?.accessStatus ?? "unknown",
      });
    }
  }
  return {
    requestedSuites,
    supportedSuites,
    unsupportedSuites,
    expandedAll,
  };
}

/* ------------------------------------------------------------------- CLI */

export interface ExternalBenchCliOptions {
  suites: string;
  cacheDir?: string;
  outDir?: string;
  fixture: boolean;
  dryRun: boolean;
  json: boolean;
  expectedDigests: Partial<Record<ExternalSupportedSuiteId, string>>;
  help: boolean;
}

export const EXTERNAL_BENCH_USAGE = [
  "Cortex external benchmark runner (full external protocols)",
  "",
  "Usage: bun run evals/external-bench/src/runner.ts --suites <id,id|all> [flags]",
  "",
  "  --suites <a,b|all>     External registry suite selectors (default: all)",
  "  --cache-dir <dir>      Dataset cache root (default: $CORTEX_BENCH_CACHE_DIR or ~/.local/state/cortex-bench-cache)",
  "  --out <dir>            Run-local output directory (required for live runs)",
  "  --dry-run              Validate paths and selectors without fetching data",
  "  --fixture              Execute real adapters/scorers on tiny local fixture inputs (never canonical)",
  "  --expect-digest <suite=hex>  Require the computed input digest to match (repeatable / comma-separated)",
  "  --json                 Emit JSON report (reports are JSON by default)",
  "  --help                 Show this help",
  "",
  "Supported full protocols: longmemeval_s_full, beir_scifact_full, beir_nfcorpus_full",
  "Other external registry entries are reported explicitly as unsupported.",
].join("\n");

function takeCliValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { value: string; next: number } {
  if (inlineValue !== undefined) {
    if (inlineValue.trim().length === 0) {
      throw new ExternalBenchUsageError(`${flag} requires a non-empty value`);
    }
    return { value: inlineValue, next: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new ExternalBenchUsageError(`${flag} requires a value`);
  }
  if (next.trim().length === 0) {
    throw new ExternalBenchUsageError(`${flag} requires a non-empty value`);
  }
  return { value: next, next: index + 1 };
}

function parseDigestSpec(
  raw: string,
  target: Partial<Record<ExternalSupportedSuiteId, string>>,
): void {
  const entries = raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (entries.length === 0) {
    throw new ExternalBenchUsageError("--expect-digest requires <suite=sha256>");
  }
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0 || eq === entry.length - 1) {
      throw new ExternalBenchUsageError(
        `--expect-digest expects "<suite>=<64-hex>", got "${entry}"`,
      );
    }
    const suite = entry.slice(0, eq).trim();
    const digest = entry.slice(eq + 1).trim().toLowerCase();
    if (!SUPPORTED_SET.has(suite)) {
      throw new ExternalBenchUsageError(
        `--expect-digest names unsupported suite "${suite}"; supported: ${EXTERNAL_SUPPORTED_SUITE_IDS.join(", ")}`,
      );
    }
    if (!MASK64_RE.test(digest)) {
      throw new ExternalBenchUsageError(
        `--expect-digest for "${suite}" must be a 64-char lowercase hex SHA-256 digest`,
      );
    }
    target[suite as ExternalSupportedSuiteId] = digest;
  }
}

export function parseExternalBenchCliArgs(
  argv: readonly string[] = process.argv.slice(2),
): ExternalBenchCliOptions {
  let suitesSpecified = false;
  const options: ExternalBenchCliOptions = {
    suites: "all",
    fixture: false,
    dryRun: false,
    json: false,
    expectedDigests: {},
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 2 ? token.slice(0, eq) : token;
    const inline = eq > 2 ? token.slice(eq + 1) : undefined;
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    if (flag === "--fixture") {
      if (inline !== undefined) throw new ExternalBenchUsageError("--fixture does not take a value");
      options.fixture = true;
      continue;
    }
    if (flag === "--dry-run") {
      if (inline !== undefined) throw new ExternalBenchUsageError("--dry-run does not take a value");
      options.dryRun = true;
      continue;
    }
    if (flag === "--json") {
      if (inline !== undefined) throw new ExternalBenchUsageError("--json does not take a value");
      options.json = true;
      continue;
    }
    if (flag === "--suites") {
      if (suitesSpecified) throw new ExternalBenchUsageError("--suites may be supplied only once");
      suitesSpecified = true;
      const taken = takeCliValue(argv, index, flag, inline);
      options.suites = taken.value.trim();
      index = taken.next;
      continue;
    }
    if (flag === "--cache-dir") {
      const taken = takeCliValue(argv, index, flag, inline);
      options.cacheDir = taken.value.trim();
      index = taken.next;
      continue;
    }
    if (flag === "--out") {
      const taken = takeCliValue(argv, index, flag, inline);
      options.outDir = taken.value.trim();
      index = taken.next;
      continue;
    }
    if (flag === "--expect-digest") {
      const taken = takeCliValue(argv, index, flag, inline);
      parseDigestSpec(taken.value, options.expectedDigests);
      index = taken.next;
      continue;
    }
    throw new ExternalBenchUsageError(`unknown flag for external-bench: ${token}`);
  }
  if (!options.help) {
    // Validate the selector eagerly (including trailing commas and duplicates).
    resolveExternalSelector(options.suites);
  }
  return options;
}

/* ---------------------------------------------------------------- fixtures */

export interface BeirFixtureUnitInput {
  corpus: Array<{ _id: string; title: string; text: string }>;
  queries: Array<{ _id: string; text: string }>;
  qrels: Array<{ queryId: string; docId: string; relevance: number }>;
}

export interface ExternalFixtureInputs {
  /** Raw LongMemEval items/wrapper, or a path to a JSON fixture file. */
  longmemeval_s_full?: unknown;
  /** BEIR fixture unit object, or a path to a unit directory or JSON file. */
  beir_scifact_full?: BeirFixtureUnitInput | string;
  /** Second pinned BEIR corpus fixture unit (NFCorpus protocol shape). */
  beir_nfcorpus_full?: BeirFixtureUnitInput | string;
  longmemevalReader?: AnswerReader;
  longmemevalJudge?: AnswerJudge;
}

export function defaultLongMemEvalFixture(): Record<string, unknown>[] {
  return [
    {
      question_id: "fixture-lme-1",
      question_type: "single-session-user",
      question: "What tea does Ada drink every morning?",
      answer: "green tea",
      question_date: "2024/03/02 (Sat) 10:00",
      haystack_dates: ["2024/03/01 (Fri) 08:00", "2024/02/28 (Wed) 09:00"],
      haystack_session_ids: ["fixture-lme-s1", "fixture-lme-s2"],
      haystack_sessions: [
        [{ role: "user", content: "Ada drinks green tea every morning before work.", has_answer: true }],
        [{ role: "user", content: "Bo prefers black coffee on the train." }],
      ],
      answer_session_ids: ["fixture-lme-s1"],
    },
    {
      question_id: "fixture-lme-2_abs",
      question_type: "single-session-user",
      question: "What is the name of Ada's cat?",
      answer: "Not mentioned",
      question_date: "2024/03/03 (Sun) 10:00",
      haystack_dates: ["2024/03/03 (Sun) 09:00"],
      haystack_session_ids: ["fixture-lme-s3"],
      haystack_sessions: [[{ role: "user", content: "Ada owns a red bicycle." }]],
      answer_session_ids: [],
    },
  ];
}

export function defaultBeirFixtureUnit(): BeirFixtureUnitInput {
  return {
    corpus: [
      {
        _id: "fixture-beir-d1",
        title: "Solar photovoltaic efficiency",
        text: "Perovskite solar cells raise photovoltaic conversion efficiency in thin-film modules.",
      },
      {
        _id: "fixture-beir-d2",
        title: "Wind turbine maintenance",
        text: "Wind turbine blade inspection and gearbox maintenance prevent downtime.",
      },
      {
        _id: "fixture-beir-d3",
        title: "Battery thermal management",
        text: "Lithium ion battery cooling uses liquid cold plates for thermal control.",
      },
    ],
    queries: [
      { _id: "fixture-beir-q1", text: "solar photovoltaic efficiency" },
      { _id: "fixture-beir-q2", text: "wind turbine maintenance" },
      { _id: "fixture-beir-q3", text: "lithium battery cooling" },
    ],
    qrels: [
      { queryId: "fixture-beir-q1", docId: "fixture-beir-d1", relevance: 1 },
      { queryId: "fixture-beir-q2", docId: "fixture-beir-d2", relevance: 1 },
      { queryId: "fixture-beir-q3", docId: "fixture-beir-d3", relevance: 1 },
    ],
  };
}

function normalizeFixtureAnswer(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/gu, " ")
    .replace(/\b(a|an|the)\b/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function fixtureTokens(text: string): string[] {
  return normalizeFixtureAnswer(text)
    .split(/\s+/u)
    .filter((token) => token.length > 0 && token !== "what" && token !== "does" && token !== "did");
}

/**
 * Deterministic fixture reader. It has no access to gold answers: every reply
 * is derived solely from `question` and the visible `retrievedSessions`.
 */
export function createDefaultFixtureReader(_raw?: unknown): AnswerReader {
  void _raw;
  return {
    id: "fixture-fixed-reader-v1",
    read(request) {
      const questionTokens = new Set(fixtureTokens(request.question));
      let bestLine = "";
      let bestScore = -1;
      for (const session of request.retrievedSessions.slice(0, 5)) {
        const lines = session.content
          .split(/\r?\n/u)
          .map((line) => line.replace(/^\s*(?:user|assistant|system|tool):\s*/iu, "").trim())
          .filter((line) => line.length > 0 && !/^session\b/iu.test(line));
        for (const line of lines) {
          let score = 0;
          for (const token of fixtureTokens(line)) {
            if (questionTokens.has(token)) score += 1;
            else if (
              [...questionTokens].some(
                (queryToken) =>
                  queryToken.length >= 4 &&
                  token.length >= 4 &&
                  (token.startsWith(queryToken) || queryToken.startsWith(token)),
              )
            ) {
              score += 1;
            }
          }
          if (score > bestScore) {
            bestScore = score;
            bestLine = line;
          }
        }
      }
      if (bestScore <= 0 || bestLine.length === 0) {
        return { answer: "Not mentioned in the sessions.", abstain: true };
      }
      return { answer: bestLine, abstain: false };
    },
  };
}

export function createDefaultFixtureJudge(): AnswerJudge {
  return {
    id: "fixture-pinned-judge-v1",
    judge(request) {
      if (request.isAbstention) {
        const ok =
          request.readerAbstained || isAbstentionAnswer(request.predictedAnswer);
        return { correct: ok, rationale: ok ? "fixture abstained" : "fixture answered _abs" };
      }
      const prediction = normalizeFixtureAnswer(request.predictedAnswer);
      const gold = normalizeFixtureAnswer(request.goldAnswer);
      const correct = gold.length > 0 && (prediction === gold || prediction.includes(gold) || gold.includes(prediction));
      return { correct, rationale: correct ? "fixture normalized match" : "fixture mismatch" };
    },
  };
}

interface MaterializedBeirFixture {
  datasetDir: string;
  cleanup: () => void;
}

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function materializeBeirFixture(
  input: BeirFixtureUnitInput | string | undefined,
  cwd: string,
): MaterializedBeirFixture {
  if (typeof input === "string") {
    const target = resolve(cwd, input);
    try {
      const info = statSync(target);
      if (info.isDirectory()) {
        return { datasetDir: target, cleanup: () => {} };
      }
      if (info.isFile()) {
        const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new ExternalBenchDataError("BEIR fixture JSON must be an object with corpus/queries/qrels");
        }
        assertBeirFixtureVariantOnly(parsed);
        return materializeBeirFixture(parsed as BeirFixtureUnitInput, cwd);
      }
    } catch (error) {
      if (error instanceof ExternalBenchDataError) throw error;
      throw new ExternalBenchDataError(`BEIR fixture input not found: ${target}`);
    }
    throw new ExternalBenchDataError(`BEIR fixture input not found: ${target}`);
  }
  const unit = input ?? defaultBeirFixtureUnit();
  assertBeirFixtureVariantOnly(unit);
  const dir = mkdtempSync(join(os.tmpdir(), "cortex-external-beir-fixture-"));
  try {
    mkdirSync(join(dir, "qrels"), { recursive: true });
    writeFileSync(join(dir, "corpus.jsonl"), jsonl(unit.corpus), "utf8");
    writeFileSync(join(dir, "queries.jsonl"), jsonl(unit.queries), "utf8");
    const qrelsLines = [
      "query-id\tcorpus-id\tscore",
      ...unit.qrels.map((row) => `${row.queryId}\t${row.docId}\t${row.relevance}`),
    ];
    writeFileSync(join(dir, "qrels", "test.tsv"), `${qrelsLines.join("\n")}\n`, "utf8");
    return {
      datasetDir: dir,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/* ----------------------------------------------------------- safe helpers */

function sanitizeModelLabel(label: string | null | undefined): string | null {
  if (label === null || label === undefined) return null;
  const trimmed = label.trim();
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  if (/:\/\//u.test(candidate) || /^[A-Za-z0-9.-]+:\d+(?:\/|$)/u.test(candidate)) {
    const tail = candidate.split(/[/\\]/u).filter(Boolean).pop();
    candidate = tail ?? "";
  }
  candidate = candidate
    .replace(/^(?:https?|wss?):/iu, "")
    .replace(/^[A-Za-z0-9.-]+:\d+\/?/u, "")
    .replace(/sk-[A-Za-z0-9_-]+/gu, "redacted-key")
    .slice(0, 80);
  if (candidate.length === 0) return null;
  if (/\b(?:https?|wss?):\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|sk-[A-Za-z0-9_-]{6,}/u.test(candidate)) {
    return "redacted";
  }
  return candidate;
}

function sanitizePublicText(text: string): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/\S+/giu, "<url>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "<redacted-key>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "<ip>")
    .replace(/(?<![A-Za-z0-9._-])\/(?:home|Users|root|mnt|private)\/\S*/gu, "<path>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "bearer <redacted>");
}

function publicPathLabel(target: string, cwd: string): string {
  const abs = resolve(cwd, target);
  const rel = relative(resolve(cwd), abs);
  if (rel.length > 0 && !rel.startsWith("..") && !rel.startsWith("/")) {
    return sanitizePublicText(rel.replaceAll("\\", "/"));
  }
  return sanitizePublicText(abs);
}

function readCortexVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // ignore
  }
  return "unknown";
}

function gitInfo(cwd: string): { commit: string; dirty: boolean } {
  const commitRun = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const statusRun = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  const commit =
    commitRun.status === 0 && (commitRun.stdout ?? "").trim().length > 0
      ? (commitRun.stdout ?? "").trim()
      : "working-tree";
  const statusOutput = statusRun.status === 0 ? (statusRun.stdout ?? "") : "";
  return {
    commit,
    dirty: statusRun.status !== 0 || statusOutput.trim().length > 0,
  };
}

function detectEnvironment(): RunEnvironmentReceipt {
  const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun?.version;
  return {
    runtime: bunVersion !== undefined ? `bun ${bunVersion}` : `node ${process.version}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: Math.max(1, os.cpus().length),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function resolveCacheDir(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
  home: string,
): string {
  const fromFlag = explicit?.trim();
  if (fromFlag) return resolve(fromFlag);
  const fromEnv = env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(home, DEFAULT_CACHE_RELATIVE);
}

function zeroAccounting(): RunAccountingReceipt {
  return {
    wallMs: 0,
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
  };
}

function addAccounting(target: RunAccountingReceipt, src: Partial<RunAccountingReceipt>): void {
  target.wallMs += src.wallMs ?? 0;
  target.ingestMs += src.ingestMs ?? 0;
  target.enrichMs += src.enrichMs ?? 0;
  target.queryMs += src.queryMs ?? 0;
  target.embedTexts += src.embedTexts ?? 0;
  target.rerankCalls += src.rerankCalls ?? 0;
  target.llmCalls += src.llmCalls ?? 0;
  target.inputTokens += src.inputTokens ?? 0;
  target.outputTokens += src.outputTokens ?? 0;
  target.providerErrors += src.providerErrors ?? 0;
  target.skippedCases += src.skippedCases ?? 0;
  target.failedCases += src.failedCases ?? 0;
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

function safeFileStem(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120) || "suite";
}

export function writeJsonAtomic(
  targetPath: string,
  value: unknown,
  hooks?: { beforeRename?: (targetPath: string, tempPath: string) => void },
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    hooks?.beforeRename?.(targetPath, tempPath);
    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

/* ------------------------------------------------------- dataset helpers */

function readSidecarDigest(cacheDir: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const path = join(cacheDir, name);
    try {
      if (!existsSync(path)) continue;
      const raw = readFileSync(path, "utf8").trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
      if (MASK64_RE.test(raw)) return raw;
      throw new ExternalBenchDataError(
        `invalid digest sidecar ${name}: expected 64-char lowercase hex SHA-256`,
      );
    } catch (error) {
      if (error instanceof ExternalBenchDataError) throw error;
      // ignore unreadable sidecar
    }
  }
  return undefined;
}

function expectedDigestFor(
  suiteId: ExternalSupportedSuiteId,
  options: ExternalBenchOptions,
  cacheDir: string,
  sidecarNames: readonly string[],
): string | undefined {
  const explicit = options.expectedDigests?.[suiteId];
  if (explicit !== undefined) return explicit.toLowerCase();
  if (options.fixture === true) return undefined;
  return readSidecarDigest(cacheDir, sidecarNames);
}

const LONG_MEM_EVAL_S_VARIANT_VALUES = new Set([
  "s",
  "full",
  "s_full",
  "longmemeval_s",
  "longmemeval_s_full",
]);

const LONG_MEM_EVAL_S_SPLIT_VALUES = new Set([
  "s",
  "full",
  "test",
  "longmemeval_s",
  "longmemeval_s_full",
]);

const LONG_MEM_EVAL_TAG_FIELDS = [
  "dataset",
  "version",
  "source",
  "sourceFile",
  "source_file",
  "dataset_tag",
] as const;

function assertLongMemEvalRecordVariant(
  record: Record<string, unknown>,
  label: string,
): void {
  for (const field of ["variant", "split"] as const) {
    const rawValue = record[field];
    if (rawValue === undefined) continue;
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      throw new ExternalBenchDataError(
        `mixed LongMemEval variants: longmemeval_s_full received invalid ${field} in ${label}`,
      );
    }
    const normalized = rawValue.trim().toLowerCase();
    const allowed =
      field === "variant"
        ? LONG_MEM_EVAL_S_VARIANT_VALUES
        : LONG_MEM_EVAL_S_SPLIT_VALUES;
    if (!allowed.has(normalized)) {
      throw new ExternalBenchDataError(
        `mixed LongMemEval variants: longmemeval_s_full received ${field} "${rawValue}" in ${label}`,
      );
    }
  }
  for (const field of LONG_MEM_EVAL_TAG_FIELDS) {
    const rawValue = record[field];
    if (rawValue === undefined) continue;
    if (typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (
      /longmemeval[\s/_-]*m(?:[\s/_-]*cleaned)?(?:[./_-]|$)/iu.test(value) ||
      /oracle/iu.test(value) ||
      /original|uncleaned/iu.test(value) ||
      /^longmemeval_[sm]\.json$/iu.test(value) ||
      /^longmemeval_m_cleaned\.json$/iu.test(value)
    ) {
      throw new ExternalBenchDataError(
        `mixed LongMemEval variants: longmemeval_s_full received ${field} "${rawValue}" in ${label}`,
      );
    }
  }
}

function assertLongMemEvalSOnly(raw: unknown): void {
  if (raw === null || typeof raw !== "object") {
    throw new ExternalBenchDataError(
      "LongMemEval-S input must be a JSON array or wrapper object",
    );
  }
  if (Array.isArray(raw)) {
    raw.forEach((row, index) => {
      if (row !== null && typeof row === "object" && !Array.isArray(row)) {
        assertLongMemEvalRecordVariant(
          row as Record<string, unknown>,
          `item[${index}]`,
        );
      }
    });
    return;
  }
  const wrapper = raw as Record<string, unknown>;
  assertLongMemEvalRecordVariant(wrapper, "wrapper");
  const rows = Array.isArray(wrapper.items)
    ? wrapper.items
    : Array.isArray(wrapper.data)
      ? wrapper.data
      : null;
  if (rows) {
    rows.forEach((row, index) => {
      if (row !== null && typeof row === "object" && !Array.isArray(row)) {
        assertLongMemEvalRecordVariant(
          row as Record<string, unknown>,
          `item[${index}]`,
        );
      }
    });
  }
}

const BEIR_ALLOWED_SPLIT_VALUES = new Set([
  "test",
  "full",
  "scifact",
  "scifact_full",
  "beir_scifact_full",
  "nfcorpus",
  "nfcorpus_full",
  "beir_nfcorpus_full",
  "fixture",
]);

function assertBeirRecordVariant(
  record: Record<string, unknown>,
  label: string,
): void {
  for (const field of ["variant", "split"] as const) {
    const rawValue = record[field];
    if (rawValue === undefined) continue;
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      throw new ExternalBenchDataError(
        `mixed BEIR variants: beir_scifact_full received invalid ${field} in ${label}`,
      );
    }
    if (!BEIR_ALLOWED_SPLIT_VALUES.has(rawValue.trim().toLowerCase())) {
      throw new ExternalBenchDataError(
        `mixed BEIR variants: beir_scifact_full received ${field} "${rawValue}" in ${label}`,
      );
    }
  }
  for (const field of LONG_MEM_EVAL_TAG_FIELDS) {
    const rawValue = record[field];
    if (rawValue === undefined || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (
      /longmemeval|\boracle\b|\bdev\b|\btrain\b|\bvalidation\b|\bslice\b/iu.test(value) ||
      /beir_scifact(?!_full)/iu.test(value) ||
      /^longmemeval_[sm]\.json$/iu.test(value)
    ) {
      throw new ExternalBenchDataError(
        `mixed BEIR variants: beir_scifact_full received ${field} "${rawValue}" in ${label}`,
      );
    }
  }
}

function assertBeirFixtureVariantOnly(input: unknown): void {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  assertBeirRecordVariant(record, "wrapper");
  for (const collection of ["corpus", "queries", "qrels"] as const) {
    const rows = record[collection];
    if (!Array.isArray(rows)) continue;
    rows.forEach((row, index) => {
      if (row !== null && typeof row === "object" && !Array.isArray(row)) {
        assertBeirRecordVariant(
          row as Record<string, unknown>,
          `${collection}[${index}]`,
        );
      }
    });
  }
}

function liveMissingModelNames(
  env: Record<string, string | undefined>,
  suiteId: ExternalSupportedSuiteId,
  options: ExternalBenchOptions,
): string[] {
  const missing: string[] = [];
  const hasSharedBase = Boolean(env.CORTEX_LLM_BASE_URL?.trim());
  const roleChecks: Array<{ model: string; bases: string[] }> = [
    {
      model: "CORTEX_EMBEDDING_MODEL",
      bases: ["CORTEX_EMBEDDING_BASE_URL", "CORTEX_LLM_BASE_URL"],
    },
    {
      model: "CORTEX_RERANK_MODEL",
      bases: ["CORTEX_RERANK_BASE_URL", "CORTEX_LLM_BASE_URL"],
    },
    {
      model: "CORTEX_INGEST_MODEL",
      bases: ["CORTEX_INGEST_BASE_URL", "CORTEX_LLM_BASE_URL"],
    },
  ];
  for (const check of roleChecks) {
    if (!env[check.model]?.trim()) missing.push(check.model);
    if (!hasSharedBase && !check.bases.some((name) => Boolean(env[name]?.trim()))) {
      missing.push(check.bases[0] ?? check.model);
    }
  }
  if (suiteId === "longmemeval_s_full" && options.longmemevalReader === undefined) {
    if (!env.CORTEX_LLM_MODEL?.trim()) missing.push("CORTEX_LLM_MODEL");
    if (!hasSharedBase) missing.push("CORTEX_LLM_BASE_URL");
  }
  return [...new Set(missing)];
}

function modelRoleReceipt(
  value: string | undefined,
  fallback: string,
): ModelRoleInput {
  const sanitized = sanitizeModelLabel(value) ?? fallback;
  return { model: sanitized, degraded: false };
}

function combinedModels(
  fixture: boolean,
  env: Record<string, string | undefined>,
  options: ExternalBenchOptions,
  qa: ExternalSuiteDetail | undefined,
): BenchmarkModelsInput {
  if (fixture) {
    return {
      embedder: "deterministic-multilingual-256",
      embedderDim: 256,
      reranker: "rerank:cpu-cross-v1",
      ingestModel: "none",
      decomposerModel: "none",
      readerModel: sanitizeModelLabel(options.fixtureInputs?.longmemevalReader?.id) ?? "fixture-fixed-reader-v1",
      judgeModel: sanitizeModelLabel(options.fixtureInputs?.longmemevalJudge?.id) ?? "fixture-pinned-judge-v1",
    };
  }
  const dimRaw = Number(env.CORTEX_EMBEDDING_DIM ?? "");
  const embedderDim = Number.isFinite(dimRaw) && dimRaw > 0 ? Math.trunc(dimRaw) : 256;
  return {
    embedder: modelRoleReceipt(env.CORTEX_EMBEDDING_MODEL, "deterministic-multilingual-256"),
    embedderDim,
    reranker: modelRoleReceipt(env.CORTEX_RERANK_MODEL, "rerank:cpu-cross-v1"),
    ingestModel: modelRoleReceipt(env.CORTEX_INGEST_MODEL, "none"),
    decomposerModel: modelRoleReceipt(env.CORTEX_DECOMPOSER_MODEL, "none"),
    // Report what actually ran, even when prerequisites prevented QA.
    readerModel: modelRoleReceipt(String(qa?.metrics.readerModel ?? "none"), "none"),
    judgeModel: modelRoleReceipt(String(qa?.metrics.judgeModel ?? "none"), "none"),
  };
}

async function runLongMemEvalFixture(
  raw: unknown,
  options: ExternalBenchOptions,
): Promise<LongMemEvalRunResult> {
  const reader = options.fixtureInputs?.longmemevalReader ?? createDefaultFixtureReader(raw);
  const judge = options.fixtureInputs?.longmemevalJudge ?? createDefaultFixtureJudge();
  return runLongMemEval(raw, {
    variant: "S",
    seed: BOOTSTRAP_SEED,
    resamples: BOOTSTRAP_RESAMPLES,
    reader,
    judge,
    executedAt: options.now ? options.now().toISOString() : new Date().toISOString(),
  });
}

async function runLongMemEvalLive(
  raw: unknown,
  options: ExternalBenchOptions,
  env: Record<string, string | undefined>,
): Promise<LongMemEvalRunResult> {
  const reader =
    options.longmemevalReader ??
    (env.CORTEX_LLM_MODEL?.trim() && env.CORTEX_LLM_BASE_URL?.trim()
      ? createHttpAnswerReader(
          env.CORTEX_LLM_MODEL.trim(),
          env.CORTEX_LLM_BASE_URL.trim(),
          env.CORTEX_LLM_API_KEY?.trim(),
        )
      : undefined);
  const judge =
    options.longmemevalJudge ??
    (reader !== undefined && options.longmemevalReader === undefined
      ? createHttpAnswerJudge(
          env.CORTEX_LLM_MODEL?.trim() ?? "unknown",
          env.CORTEX_LLM_BASE_URL?.trim() ?? "",
          env.CORTEX_LLM_API_KEY?.trim(),
        )
      : undefined);
  return runLongMemEval(raw, {
    variant: "S",
    sourceFile: "longmemeval_s_cleaned.json",
    seed: BOOTSTRAP_SEED,
    resamples: BOOTSTRAP_RESAMPLES,
    ...(reader !== undefined ? { reader } : {}),
    ...(judge !== undefined ? { judge } : {}),
    executedAt: options.now ? options.now().toISOString() : new Date().toISOString(),
  });
}

function createHttpAnswerReader(
  model: string,
  baseUrl: string,
  apiKey: string | undefined,
): AnswerReader {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
  return {
    id: `http:${sanitizeModelLabel(model) ?? "reader"}`,
    async read(request) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            {
              role: "system",
              content:
                "Answer only from the supplied sessions. If the answer is not present, reply exactly: Not mentioned in the sessions.",
            },
            {
              role: "user",
              content: JSON.stringify({
                question: request.question,
                questionType: request.questionType,
                sessions: request.retrievedSessions,
              }),
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new Error(`reader request failed with status ${response.status}`);
      }
      const parsed = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const answer = parsed.choices?.[0]?.message?.content?.trim() ?? "";
      return {
        answer,
        abstain: isAbstentionAnswer(answer),
      };
    },
  };
}

function createHttpAnswerJudge(
  model: string,
  baseUrl: string,
  apiKey: string | undefined,
): AnswerJudge {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
  return {
    id: `http:judge:${sanitizeModelLabel(model) ?? "judge"}`,
    async judge(request) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            {
              role: "system",
              content: "Reply with JSON: {\"correct\": true|false}. Judge answer equivalence only.",
            },
            {
              role: "user",
              content: JSON.stringify({
                question: request.question,
                goldAnswer: request.goldAnswer,
                predictedAnswer: request.predictedAnswer,
                isAbstention: request.isAbstention,
                readerAbstained: request.readerAbstained,
              }),
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new Error(`judge request failed with status ${response.status}`);
      }
      const parsed = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = parsed.choices?.[0]?.message?.content ?? "";
      try {
        const verdict = JSON.parse(content) as { correct?: unknown };
        return { correct: verdict.correct === true };
      } catch {
        return { correct: /true/iu.test(content) };
      }
    },
  };
}

/* ------------------------------------------------------- suite execution */

export interface ExternalSuiteDetail {
  schema: typeof EXTERNAL_SUITE_RESULT_SCHEMA;
  suiteId: string;
  requestedSuite: ExternalSupportedSuiteId;
  adapter: "longmemeval" | "beir";
  fixture: boolean;
  origin: "external" | "cortex_authored";
  status: SuiteStatus;
  receipt: SuiteResultReceipt;
  dataset: DatasetReceipt;
  metrics: Record<string, unknown>;
  accounting: RunAccountingReceipt;
  incompleteReasons: string[];
  result: LongMemEvalRunResult | BeirEvaluationResult | Record<string, unknown>;
}

interface SuiteAttempt {
  detail: ExternalSuiteDetail;
  fixtureCleanup?: () => void;
}

function registryEntryFor(suiteId: string): BenchmarkDatasetEntry {
  const entry = getBenchmarkEntry(suiteId);
  if (entry === undefined || entry.origin !== "external") {
    throw new ExternalBenchDataError(`missing external registry entry for ${suiteId}`);
  }
  return entry;
}

function makeLongMemEvalAttempt(
  run: LongMemEvalRunResult,
  options: {
    fixture: boolean;
    requestedSuite: ExternalSupportedSuiteId;
    incompleteReasons: string[];
  },
): SuiteAttempt {
  const fixture = options.fixture;
  const origin = fixture ? "cortex_authored" : "external";
  const suiteId = fixture
    ? `fixture.${options.requestedSuite}`
    : options.requestedSuite;
  const entry = fixture ? undefined : registryEntryFor(options.requestedSuite);
  const datasetId = suiteId;
  const dataset: DatasetReceipt = fixture
    ? {
        id: datasetId,
        origin: "cortex_authored",
        upstreamRef: `cortex://evals/external-bench/src/runner.ts#fixture-${options.requestedSuite}`,
        license: "Apache-2.0 (Cortex repository)",
        accessStatus: "fixture",
        contentSha256: run.dataset.contentSha256,
        splitHash: run.dataset.splitHash,
        splitRule:
          "cortex-authored local fixture over the real LongMemEval adapter/scorer; separate fixture id; never an external score",
        nDocuments: run.dataset.totalSessions,
        nQueries: run.dataset.totalQuestions,
      }
    : {
        id: "longmemeval_s_full",
        origin: "external",
        upstreamRef: entry?.upstreamUrl ?? LONG_MEM_EVAL_UPSTREAM_REF,
        license: entry?.license ?? "MIT",
        accessStatus: entry?.accessStatus ?? "planned",
        contentSha256: run.dataset.contentSha256,
        splitHash: run.dataset.splitHash,
        splitRule:
          "LongMemEval-S cleaned official release; 470 answerable questions (6 types) + 30 '_abs' separately; retrieval denominators exclude '_abs'",
        nDocuments: run.dataset.totalSessions,
        nQueries: run.dataset.totalQuestions,
      };
  const status: SuiteStatus =
    options.incompleteReasons.length > 0 || run.accounting.providerErrors > 0
      ? "partial"
      : "complete";
  const n = run.retrieval.n;
  const score = run.retrieval.sessionRecallAt5.mean;
  const receipt: SuiteResultReceipt = {
    id: suiteId,
    origin,
    n,
    primaryMetric: "session_recall@5",
    score: Number.isFinite(score) ? score : 0,
    ci95: [run.retrieval.sessionRecallAt5.ci95[0], run.retrieval.sessionRecallAt5.ci95[1]],
    ...(n < 30 ? { lowSampleWarning: true } : {}),
    status,
  };
  const metrics: Record<string, unknown> = {
    retrievalN: run.retrieval.n,
    sessionRecallAt5: run.retrieval.sessionRecallAt5.mean,
    sessionRecallAt10: run.retrieval.sessionRecallAt10.mean,
    ndcgAt10: run.retrieval.ndcgAt10.mean,
    turnHitAt5: run.retrieval.turnHitAt5.mean,
    qaAccuracy: run.qa?.accuracy.mean ?? null,
    abstentionN: run.abstention.n,
    abstentionStrictRate: run.abstention.strictRate,
    totalQuestions: run.dataset.totalQuestions,
    answerableQuestions: run.dataset.answerableQuestions,
    abstentionQuestions: run.dataset.abstentionQuestions,
    totalSessions: run.dataset.totalSessions,
    retrievalOnly: run.retrievalOnly,
    readerModel: sanitizeModelLabel(run.readerModel) ?? run.readerModel,
    judgeModel: sanitizeModelLabel(run.judgeModel) ?? run.judgeModel,
  };
  const normalizedResult: LongMemEvalRunResult = fixture
    ? {
        ...run,
        dataset: {
          ...run.dataset,
          pinned: "cortex_authored_fixture",
          variantId: suiteId as LongMemEvalRunResult["dataset"]["variantId"],
          sourceFile: `${datasetId}.json`,
        },
      }
    : run;
  return {
    detail: {
      schema: EXTERNAL_SUITE_RESULT_SCHEMA,
      suiteId,
      requestedSuite: options.requestedSuite,
      adapter: "longmemeval",
      fixture,
      origin,
      status,
      receipt,
      dataset,
      metrics,
      accounting: run.accounting,
      incompleteReasons: [...options.incompleteReasons],
      result: normalizedResult,
    },
  };
}

function makeBeirAttempt(
  result: BeirEvaluationResult,
  loaded: { nDocuments: number; nQueries: number; contentSha256: string; splitHash: string },
  options: {
    fixture: boolean;
    requestedSuite: ExternalSupportedSuiteId;
    incompleteReasons: string[];
    arms: readonly BeirArm[];
    primaryArm: BeirArm;
    baselineArm: BeirArm;
  },
): SuiteAttempt {
  const fixture = options.fixture;
  const origin = fixture ? "cortex_authored" : "external";
  const suiteId = fixture ? `fixture.${options.requestedSuite}` : options.requestedSuite;
  const entry = fixture ? undefined : getBenchmarkEntry(options.requestedSuite);
  const contract = getP56SuiteContract(options.requestedSuite);
  const splitRule =
    contract.datasetId === "nfcorpus"
      ? "official BEIR NFCorpus test split; all 323 official judged queries over the complete 3,633-document corpus; zero query/document slicing"
      : "official BEIR SciFact test split; all 300 official judged queries over the complete 5,183-document corpus; zero query/document slicing";
  const dataset: DatasetReceipt = fixture
    ? {
        id: suiteId,
        origin: "cortex_authored",
        upstreamRef: `cortex://evals/external-bench/src/runner.ts#fixture-${options.requestedSuite}`,
        license: "Apache-2.0 (Cortex repository)",
        accessStatus: "fixture",
        contentSha256: loaded.contentSha256,
        splitHash: loaded.splitHash,
        splitRule:
          "cortex-authored local fixture over the real BEIR loaders/scorers; separate fixture id; never an external score",
        nDocuments: loaded.nDocuments,
        nQueries: loaded.nQueries,
      }
    : {
        id: options.requestedSuite,
        origin: "external",
        upstreamRef: entry?.upstreamUrl ?? contract.upstreamUrl,
        license: entry?.license ?? contract.license,
        accessStatus: entry?.accessStatus ?? "planned",
        contentSha256: loaded.contentSha256,
        splitHash: loaded.splitHash,
        splitRule,
        nDocuments: loaded.nDocuments,
        nQueries: loaded.nQueries,
      };
  const primary = result.arms[options.primaryArm] ?? result.arms[options.baselineArm];
  if (!primary) {
    throw new ExternalBenchDataError(`BEIR adapter returned no arm result for ${options.primaryArm}`);
  }
  const metrics = primary.metrics;
  const n = metrics.n;
  const comparison = result.comparisons.find((row) => row.arm === options.primaryArm);
  const status: SuiteStatus =
    options.incompleteReasons.length > 0 || primary.accounting.failedCases > 0
      ? "partial"
      : "complete";
  const receipt: SuiteResultReceipt = {
    id: suiteId,
    origin,
    n,
    primaryMetric: "ndcg_cut_10",
    score: metrics.ndcg_cut_10,
    ci95: [metrics.ci95.ndcg_cut_10[0], metrics.ci95.ndcg_cut_10[1]],
    ...(n < 30 ? { lowSampleWarning: true } : {}),
    ...(comparison
      ? { wins: comparison.wins, losses: comparison.losses, ties: comparison.ties }
      : {}),
    status,
  };
  const armSummaries: Record<string, unknown> = {};
  for (const arm of options.arms) {
    const armResult = result.arms[arm];
    if (!armResult) continue;
    armSummaries[arm] = {
      n: armResult.metrics.n,
      ndcg_cut_10: armResult.metrics.ndcg_cut_10,
      ndcg_cut_10_ci95: armResult.metrics.ci95.ndcg_cut_10,
      recall_10: armResult.metrics.recall_10,
      recall_100: armResult.metrics.recall_100,
      mrr_10: armResult.metrics.mrr_10,
      beatBaseline: result.comparisons.find((row) => row.arm === arm) ?? null,
    };
  }
  const metricsSummary: Record<string, unknown> = {
    primaryArm: options.primaryArm,
    baselineArm: options.baselineArm,
    armOrder: options.arms,
    arms: armSummaries,
    nDocuments: loaded.nDocuments,
    nQueries: loaded.nQueries,
  };
  const normalizedResult: BeirEvaluationResult = fixture
    ? { ...result, datasetId: suiteId }
    : result;
  return {
    detail: {
      schema: EXTERNAL_SUITE_RESULT_SCHEMA,
      suiteId,
      requestedSuite: options.requestedSuite,
      adapter: "beir",
      fixture,
      origin,
      status,
      receipt,
      dataset,
      metrics: metricsSummary,
      accounting: result.accounting,
      incompleteReasons: [...options.incompleteReasons],
      result: normalizedResult,
    },
  };
}

async function executeSupportedSuite(
  suiteId: ExternalSupportedSuiteId,
  context: {
    options: ExternalBenchOptions;
    env: Record<string, string | undefined>;
    cacheDir: string;
    git: { commit: string; dirty: boolean };
    cortexVersion: string;
    executedAt: string;
    environment: RunEnvironmentReceipt;
  },
): Promise<SuiteAttempt> {
  const { options, env, cacheDir, git, cortexVersion, executedAt, environment } = context;
  const fixture = options.fixture === true;
  const incompleteReasons: string[] = [];
  if (!fixture) {
    const missing = liveMissingModelNames(env, suiteId, options);
    if (missing.length > 0) {
      incompleteReasons.push(`missing_model_configuration: ${missing.join(", ")}`);
    }
  }

  if (suiteId === "longmemeval_s_full") {
    let raw: unknown;
    if (fixture) {
      const injected = options.fixtureInputs?.longmemeval_s_full;
      if (typeof injected === "string") {
        const path = resolve(options.cwd ?? process.cwd(), injected);
        if (!existsSync(path)) {
          throw new ExternalBenchDataError(`missing injected LongMemEval fixture file: ${path}`);
        }
        try {
          raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
        } catch (error) {
          throw new ExternalBenchDataError(
            `invalid injected LongMemEval fixture JSON: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        raw = injected ?? defaultLongMemEvalFixture();
      }
    } else {
      const filename = "longmemeval_s_cleaned.json";
      const path = join(cacheDir, filename);
      if (!existsSync(path)) {
        throw new ExternalBenchDataError(
          `missing live dataset for longmemeval_s_full: expected ${filename} in benchmark cache (no fixture fallback; use --fixture explicitly)`,
        );
      }
      try {
        raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      } catch (error) {
        throw new ExternalBenchDataError(
          `unreadable LongMemEval dataset ${filename}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    assertLongMemEvalSOnly(raw);
    let prepared;
    try {
      prepared = prepareLongMemEvalDataset(raw, {
        variant: "S",
        sourceFile: "longmemeval_s_cleaned.json",
      });
    } catch (error) {
      throw new ExternalBenchDataError(
        `longmemeval_s_full adapter failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const sidecarNames = [
      "longmemeval_s_full.sha256",
      "longmemeval_s_cleaned.json.sha256",
      "longmemeval_s_cleaned.sha256",
    ];
    const expectedDigest = expectedDigestFor(suiteId, options, cacheDir, sidecarNames);
    if (fixture) {
      if (expectedDigest !== undefined && expectedDigest !== prepared.contentSha256) {
        incompleteReasons.push(
          `input_digest_mismatch: expected ${expectedDigest}, got ${prepared.contentSha256}`,
        );
      }
    } else {
      if (expectedDigest === undefined) {
        incompleteReasons.push(
          `missing_input_digest_pin: no expectedDigest or sidecar (${sidecarNames.join(" / ")})`,
        );
      } else if (expectedDigest !== prepared.contentSha256) {
        incompleteReasons.push(
          `input_digest_mismatch: expected ${expectedDigest}, got ${prepared.contentSha256}`,
        );
      }
      const expectedTotal = 500;
      const expectedAnswerable = 470;
      const expectedAbstention = 30;
      if (
        prepared.totalQuestions !== expectedTotal ||
        prepared.answerableCount !== expectedAnswerable ||
        prepared.abstentionCount !== expectedAbstention
      ) {
        incompleteReasons.push(
          `required_query_count_mismatch: expected ${expectedTotal} total (${expectedAnswerable} answerable + ${expectedAbstention} abstention), got ${prepared.totalQuestions} (${prepared.answerableCount} + ${prepared.abstentionCount})`,
        );
      }
    }
    const preRunIncomplete = incompleteReasons.length > 0;
    let run: LongMemEvalRunResult;
    try {
      if (fixture) {
        run = await runLongMemEvalFixture(raw, options);
      } else if (preRunIncomplete) {
        // Verify prerequisites/digest/counts before any remote reader call.
        run = await runLongMemEval(raw, {
          variant: "S",
          sourceFile: "longmemeval_s_cleaned.json",
          seed: BOOTSTRAP_SEED,
          resamples: BOOTSTRAP_RESAMPLES,
          executedAt: options.now ? options.now().toISOString() : new Date().toISOString(),
        });
      } else {
        run = await runLongMemEvalLive(raw, options, env);
      }
    } catch (error) {
      if (error instanceof ExternalBenchDataError) throw error;
      throw new ExternalBenchDataError(
        `longmemeval_s_full adapter failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!fixture && (run.retrievalOnly || !run.qa || run.qa.n !== prepared.answerableCount ||
        run.abstention.judgedN !== prepared.abstentionCount)) {
      incompleteReasons.push("missing_required_qa: full LongMemEval requires reader and judge results");
    }
    if (run.items.length !== prepared.totalQuestions) {
      incompleteReasons.push(
        `skipped_required_queries: expected ${prepared.totalQuestions} evaluated items, got ${run.items.length}`,
      );
    }
    if (run.retrieval.n !== prepared.answerableCount) {
      incompleteReasons.push(
        `skipped_required_queries: expected ${prepared.answerableCount} answerable query results, got ${run.retrieval.n}`,
      );
    }
    if (run.accounting.failedCases > 0 || run.accounting.providerErrors > 0) {
      incompleteReasons.push(
        `failed_queries: failedCases=${run.accounting.failedCases}, providerErrors=${run.accounting.providerErrors}`,
      );
    }
    return makeLongMemEvalAttempt(run, {
      fixture,
      requestedSuite: suiteId,
      incompleteReasons,
    });
  }

  // BEIR full protocols: beir_scifact_full and beir_nfcorpus_full.
  const beirContract = getP56SuiteContract(suiteId as P56ExternalSuiteId);
  let loaded;
  let materialized: MaterializedBeirFixture | undefined;
  if (fixture) {
    materialized = materializeBeirFixture(
      options.fixtureInputs?.[suiteId as "beir_scifact_full" | "beir_nfcorpus_full"],
      options.cwd ?? process.cwd(),
    );
    loaded = await loadBeirDataset(materialized.datasetDir, {
      datasetId: `fixture.${suiteId}`,
      split: "test",
    });
  } else {
    const cacheEntry = beirContract.cacheEntry;
    const datasetDir = join(cacheDir, cacheEntry);
    let isDir = false;
    try {
      isDir = existsSync(datasetDir) && statSync(datasetDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new ExternalBenchDataError(
        `missing live dataset for ${suiteId}: expected ${cacheEntry}/ in benchmark cache (no fixture fallback; use --fixture explicitly)`,
      );
    }
    try {
      loaded = await loadBeirDataset(datasetDir, {
        datasetId: beirContract.datasetId,
        split: "test",
      });
    } catch (error) {
      throw new ExternalBenchDataError(
        `${suiteId} adapter failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const arms: BeirArm[] = ["bm25", "cortex_tier_a"];
  const baselineArm: BeirArm = "bm25";
  const primaryArm: BeirArm = "cortex_tier_a";
  const sidecarNames = beirContract.digestSidecarNames;
  if (!fixture) {
    const expectedQueries = beirContract.expectedCounts.queries;
    const expectedDocs = beirContract.expectedCounts.documents;
    if (
      expectedQueries !== null &&
      expectedDocs !== null &&
      (loaded.nQueries !== expectedQueries || loaded.nDocuments !== expectedDocs)
    ) {
      incompleteReasons.push(
        `required_query_count_mismatch: expected ${expectedQueries} judged queries / ${expectedDocs} documents, got ${loaded.nQueries} / ${loaded.nDocuments}`,
      );
    }
  }
  const expectedDigest = expectedDigestFor(suiteId, options, cacheDir, sidecarNames);
  if (fixture) {
    if (expectedDigest !== undefined && expectedDigest !== loaded.contentSha256) {
      incompleteReasons.push(
        `input_digest_mismatch: expected ${expectedDigest}, got ${loaded.contentSha256}`,
      );
    }
  } else if (expectedDigest === undefined) {
    incompleteReasons.push(
      `missing_input_digest_pin: no expectedDigest or sidecar (${sidecarNames.join(" / ")})`,
    );
  } else if (expectedDigest !== loaded.contentSha256) {
    incompleteReasons.push(
      `input_digest_mismatch: expected ${expectedDigest}, got ${loaded.contentSha256}`,
    );
  }
  let result: BeirEvaluationResult;
  try {
    result = await runBeirEvaluation(loaded, {
      arms,
      baselineArm,
      primaryArm,
      seed: BOOTSTRAP_SEED,
      resamples: BOOTSTRAP_RESAMPLES,
      env: fixture ? {} : env,
      manifest: {
        gitCommit: git.commit,
        gitDirty: git.dirty,
        cortexVersion,
        executedAt,
        profile: "external",
        status: fixture ? "degraded" : incompleteReasons.length > 0 ? "partial" : "complete",
        flags: { fixture },
        environment,
      },
    });
  } catch (error) {
    materialized?.cleanup();
    throw new ExternalBenchDataError(
      `${suiteId} adapter failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const primaryResult = result.arms[primaryArm] ?? result.arms[baselineArm];
    if (
      result.accounting.failedCases > 0 ||
      result.accounting.providerErrors > 0 ||
      (primaryResult?.accounting.failedCases ?? 0) > 0 ||
      (primaryResult?.accounting.providerErrors ?? 0) > 0
    ) {
      incompleteReasons.push(
        `failed_queries: failedCases=${result.accounting.failedCases + (primaryResult?.accounting.failedCases ?? 0)}, providerErrors=${result.accounting.providerErrors + (primaryResult?.accounting.providerErrors ?? 0)}`,
      );
    }
    if ((primaryResult?.metrics.n ?? -1) !== loaded.nQueries) {
      incompleteReasons.push(
        `skipped_required_queries: expected ${loaded.nQueries} judged query results, got ${primaryResult?.metrics.n ?? 0}`,
      );
    }
    const attempt = makeBeirAttempt(
      result,
      {
        nDocuments: loaded.nDocuments,
        nQueries: loaded.nQueries,
        contentSha256: loaded.contentSha256,
        splitHash: loaded.splitHash,
      },
      {
        fixture,
        requestedSuite: suiteId,
        incompleteReasons,
        arms,
        primaryArm,
        baselineArm,
      },
    );
    return attempt;
  } finally {
    materialized?.cleanup();
  }
}

/* -------------------------------------------------------------- run options */

export interface ExternalBenchOptions {
  suites?: string | readonly string[];
  selector?: string;
  cacheDir?: string;
  outDir?: string;
  fixture?: boolean;
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
  home?: string;
  cwd?: string;
  now?: () => Date;
  gitInfo?: { commit: string; dirty: boolean };
  fixtureInputs?: ExternalFixtureInputs;
  expectedDigests?: Partial<Record<ExternalSupportedSuiteId, string>>;
  longmemevalReader?: AnswerReader;
  longmemevalJudge?: AnswerJudge;
  write?: boolean;
  writeHooks?: { beforeRename?: (targetPath: string, tempPath: string) => void };
}

export interface ExternalSuiteSummary {
  suiteId: string;
  requestedSuite: string;
  adapter: "longmemeval" | "beir" | null;
  origin: "external" | "cortex_authored";
  status: SuiteStatus | "unsupported";
  receipt?: SuiteResultReceipt;
  datasetId?: string;
  metrics?: Record<string, unknown>;
  incompleteReasons: string[];
  file?: string;
  reason?: string;
}

export interface ExternalDryRunStep {
  id: string;
  suiteId: string;
  supported: boolean;
  adapter: "longmemeval" | "beir" | null;
  origin: "external" | "cortex_authored";
  requiresLiveModels: boolean;
  cacheEntry: string | null;
  cachePresent: boolean | null;
  reason: string | null;
}

export interface ExternalBenchReport {
  schema: typeof EXTERNAL_BENCH_REPORT_SCHEMA;
  profile: "external";
  fixture: boolean;
  dryRun: boolean;
  selector: string;
  requestedSuites: string[];
  supportedSuites: ExternalSupportedSuiteId[];
  unsupportedSuites: UnsupportedExternalSuite[];
  status: "planned" | BenchmarkRunStatus;
  canonicalEligible: boolean;
  steps?: ExternalDryRunStep[];
  suites: ExternalSuiteSummary[];
  suiteReceipts: SuiteResultReceipt[];
  datasets: DatasetReceipt[];
  manifest?: BenchmarkManifest;
  manifestFile?: string;
  manifestPath?: string;
  outDir?: string;
  ephemeralStorage?: boolean;
  manifestSha256?: string;
}

export interface ExternalBenchResult {
  status: "planned" | BenchmarkRunStatus;
  canonicalEligible: boolean;
  exitCode: 0 | 1;
  report: ExternalBenchReport;
  manifest?: BenchmarkManifest;
  outDir?: string;
}

function dryRunReport(
  options: ExternalBenchOptions,
  resolved: ResolvedExternalSelector,
  fixture: boolean,
  cacheDir: string,
): ExternalBenchReport {
  const selector =
    options.selector ??
    (typeof options.suites === "string" ? options.suites : (options.suites ?? ["all"]).join(","));
  const supportedSet = new Set(resolved.requestedSuites.filter((id) => SUPPORTED_SET.has(id)));
  const dryRunMeta = (id: string): { adapter: "longmemeval" | "beir" | null; cacheEntry: string | null } => {
    if (id === "longmemeval_s_full") {
      return { adapter: "longmemeval", cacheEntry: "longmemeval_s_cleaned.json" };
    }
    if (id === "beir_scifact_full") return { adapter: "beir", cacheEntry: "scifact" };
    if (id === "beir_nfcorpus_full") return { adapter: "beir", cacheEntry: "nfcorpus" };
    return { adapter: null, cacheEntry: null };
  };
  const steps: ExternalDryRunStep[] = resolved.requestedSuites.map((id) => {
    const supported = supportedSet.has(id);
    const meta = dryRunMeta(id);
    return {
      id,
      suiteId: id,
      supported,
      adapter: supported ? meta.adapter : null,
      origin: fixture && supported ? "cortex_authored" : "external",
      requiresLiveModels: supported && !fixture,
      cacheEntry: meta.cacheEntry,
      cachePresent: meta.cacheEntry !== null ? existsSync(join(cacheDir, meta.cacheEntry)) : null,
      reason: supported ? null : "adapter_not_implemented",
    };
  });
  return {
    schema: EXTERNAL_BENCH_REPORT_SCHEMA,
    profile: "external",
    fixture,
    dryRun: true,
    selector,
    requestedSuites: resolved.requestedSuites,
    supportedSuites: resolved.supportedSuites,
    unsupportedSuites: resolved.unsupportedSuites,
    status: "planned",
    canonicalEligible: false,
    steps,
    suites: resolved.requestedSuites.map((id) => {
      const supported = supportedSet.has(id);
      const meta = dryRunMeta(id);
      const cacheEntry = meta.cacheEntry ?? undefined;
      return {
        suiteId: id,
        requestedSuite: id,
        adapter: supported ? meta.adapter : null,
        origin: fixture && supported ? "cortex_authored" : "external",
        status: supported ? ("complete" as SuiteStatus) : "unsupported",
        ...(cacheEntry !== undefined
          ? { incompleteReasons: [], cacheEntry, cachePresent: existsSync(join(cacheDir, cacheEntry)) }
          : { incompleteReasons: [] }),
        ...(supported ? {} : { reason: "adapter_not_implemented" }),
      } as ExternalSuiteSummary & { cacheEntry?: string; cachePresent?: boolean };
    }),
    suiteReceipts: [],
    datasets: [],
  };
}

export async function runExternalBench(
  options: ExternalBenchOptions = {},
): Promise<ExternalBenchResult> {
  const fixture = options.fixture === true;
  const dryRun = options.dryRun === true;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? os.homedir();
  const cacheDir = resolveCacheDir(options.cacheDir, env, home);
  const selectorInput =
    options.selector ??
    (options.suites !== undefined ? options.suites : "all");
  const resolved = resolveExternalSelector(selectorInput);
  const selector =
    typeof selectorInput === "string" ? selectorInput : selectorInput.join(",");

  if (dryRun) {
    const report = dryRunReport({ ...options, selector }, resolved, fixture, cacheDir);
    return {
      status: "planned",
      canonicalEligible: false,
      exitCode: 0,
      report,
      ...(options.outDir !== undefined
        ? { outDir: resolve(cwd, options.outDir) }
        : {}),
    };
  }
  if (!fixture && options.outDir === undefined && options.write !== false) {
    throw new ExternalBenchUsageError(
      "--out <dir> is required for live external runs (fixture mode without --out uses disposable storage)",
    );
  }

  const now = options.now ?? (() => new Date());
  const executedAt = now().toISOString();
  const git = options.gitInfo ?? gitInfo(cwd);
  const cortexVersion = readCortexVersion();
  const environment = detectEnvironment();
  const startedAt = performance.now();
  const accounting = zeroAccounting();
  const details: SuiteAttempt[] = [];
  let ephemeralOut: string | undefined;
  const outDir =
    options.outDir !== undefined
      ? resolve(cwd, options.outDir)
      : fixture
        ? (ephemeralOut = mkdtempSync(join(os.tmpdir(), "cortex-external-bench-")))
        : undefined;

  try {
    for (const suiteId of resolved.supportedSuites) {
      let attempt: SuiteAttempt;
      try {
        attempt = await executeSupportedSuite(suiteId, {
          options,
          env,
          cacheDir,
          git,
          cortexVersion,
          executedAt,
          environment,
        });
      } catch (error) {
        if (error instanceof ExternalBenchDataError) throw error;
        throw new ExternalBenchDataError(
          `${suiteId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      details.push(attempt);
      addAccounting(accounting, attempt.detail.accounting);
    }

    const unsupportedById = new Map(resolved.unsupportedSuites.map((entry) => [entry.id, entry]));
    const detailByRequested = new Map(
      details.map((attempt) => [attempt.detail.requestedSuite, attempt.detail] as const),
    );
    const manifestSuites: SuiteResultReceipt[] = [];
    const summaries: ExternalSuiteSummary[] = [];
    for (const id of resolved.requestedSuites) {
      const detail = detailByRequested.get(id as ExternalSupportedSuiteId);
      if (detail) {
        manifestSuites.push(detail.receipt);
        summaries.push({
          suiteId: detail.suiteId,
          requestedSuite: id,
          adapter: detail.adapter,
          origin: detail.origin,
          status: detail.status,
          receipt: detail.receipt,
          datasetId: detail.dataset.id,
          metrics: detail.metrics,
          incompleteReasons: detail.incompleteReasons,
          file: `suites/${safeFileStem(detail.suiteId)}.json`,
        });
        continue;
      }
      const unsupported = unsupportedById.get(id);
      if (unsupported) {
        const entry = getBenchmarkEntry(id);
        const receipt: SuiteResultReceipt = {
          id,
          origin: fixture ? "cortex_authored" : "external",
          n: 0,
          primaryMetric: entry?.primaryMetric ?? "unsupported",
          score: 0,
          lowSampleWarning: true,
          status: "skipped",
        };
        manifestSuites.push(receipt);
        summaries.push({
          suiteId: id,
          requestedSuite: id,
          adapter: null,
          origin: fixture ? "cortex_authored" : "external",
          status: "unsupported",
          receipt,
          incompleteReasons: [`${unsupported.reason}: registry accessStatus=${unsupported.accessStatus}`],
          reason: unsupported.reason,
        });
      }
    }

    const datasets = details.map((attempt) => attempt.detail.dataset);
    const incomplete =
      resolved.unsupportedSuites.length > 0 ||
      details.some(
        (attempt) =>
          attempt.detail.incompleteReasons.length > 0 ||
          attempt.detail.status !== "complete" ||
          attempt.detail.receipt.status !== "complete",
      );
    let status: BenchmarkRunStatus;
    if (details.length === 0) {
      status = "failed";
    } else if (incomplete) {
      status = "partial";
    } else if (fixture) {
      status = "degraded";
    } else {
      status = "complete";
    }
    accounting.wallMs = roundMs(Math.max(accounting.wallMs, performance.now() - startedAt));

    const flags: Record<string, BenchmarkFlagValue> = {
      fixture,
      selector: sanitizePublicText(selector),
      requestedSuites: resolved.requestedSuites.join(","),
      supportedSuites: resolved.supportedSuites.join(","),
      unsupportedSuites: resolved.unsupportedSuites.map((entry) => entry.id).join(","),
      arms: "bm25,cortex_tier_a",
      requiredQueryCheck: true,
    };
    const models = combinedModels(fixture, env, options, detailByRequested.get("longmemeval_s_full"));
    const manifestInput = {
      gitCommit: git.commit,
      gitDirty: git.dirty,
      cortexVersion,
      executedAt,
      profile: "external" as const,
      status,
      datasets,
      models,
      flags,
      environment,
      seeds: {
        bootstrapSeed: BOOTSTRAP_SEED,
        samplingSeed: BOOTSTRAP_SEED,
        resamples: BOOTSTRAP_RESAMPLES,
      },
      accounting,
      suites: manifestSuites,
    };
    const manifest = buildBenchmarkManifest(manifestInput);
    const verification = verifyBenchmarkManifest(manifest);
    if (!verification.ok) {
      throw new Error(
        `external manifest failed verification: ${verification.errors.join("; ")}`,
      );
    }
    const canonicalEligible = manifest.canonicalEligible;
    const report: ExternalBenchReport = {
      schema: EXTERNAL_BENCH_REPORT_SCHEMA,
      profile: "external",
      fixture,
      dryRun: false,
      selector: sanitizePublicText(selector),
      requestedSuites: resolved.requestedSuites,
      supportedSuites: resolved.supportedSuites,
      unsupportedSuites: resolved.unsupportedSuites,
      status,
      canonicalEligible,
      suites: summaries,
      suiteReceipts: manifestSuites,
      datasets,
      manifest,
      manifestFile: "manifest.json",
      manifestSha256: manifest.manifestSha256,
      ...(outDir !== undefined
        ? {
            outDir: publicPathLabel(outDir, cwd),
            ...(ephemeralOut !== undefined ? { ephemeralStorage: true } : {}),
          }
        : {}),
    };

    if (outDir !== undefined && options.write !== false) {
      mkdirSync(outDir, { recursive: true });
      for (const attempt of details) {
        const detailPath = join(
          outDir,
          "suites",
          `${safeFileStem(attempt.detail.suiteId)}.json`,
        );
        writeJsonAtomic(detailPath, attempt.detail, options.writeHooks);
      }
      const reportForFile: ExternalBenchReport = {
        ...report,
        manifestPath: publicPathLabel(join(outDir, "manifest.json"), cwd),
      };
      writeJsonAtomic(join(outDir, "report.json"), reportForFile, options.writeHooks);
      writeJsonAtomic(join(outDir, "manifest.json"), manifest, options.writeHooks);
      report.manifestPath = reportForFile.manifestPath;
      if (ephemeralOut !== undefined) {
        // Return report without a path to removed disposable storage.
        report.manifestPath = undefined;
      }
    }

    for (const attempt of details) attempt.fixtureCleanup?.();
    return {
      status,
      canonicalEligible,
      exitCode: status === "failed" || status === "partial" ? 1 : 0,
      report,
      manifest,
      ...(outDir !== undefined && ephemeralOut === undefined ? { outDir } : {}),
    };
  } finally {
    if (ephemeralOut !== undefined) {
      rmSync(ephemeralOut, { recursive: true, force: true });
    }
  }
}

/* ------------------------------------------------------------------- CLI */

export interface ExternalBenchCliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: Record<string, string | undefined>;
  cwd?: string;
  home?: string;
  now?: () => Date;
  gitInfo?: { commit: string; dirty: boolean };
  fixtureInputs?: ExternalFixtureInputs;
  longmemevalReader?: AnswerReader;
  longmemevalJudge?: AnswerJudge;
  write?: boolean;
  writeHooks?: { beforeRename?: (targetPath: string, tempPath: string) => void };
}

export async function runExternalBenchCli(
  argv: readonly string[] = process.argv.slice(2),
  io: ExternalBenchCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  let parsed: ExternalBenchCliOptions;
  try {
    parsed = parseExternalBenchCliArgs(argv);
  } catch (error) {
    err(`external-bench: ${error instanceof Error ? error.message : String(error)}`);
    err(EXTERNAL_BENCH_USAGE);
    return 2;
  }
  if (parsed.help) {
    out(EXTERNAL_BENCH_USAGE);
    return 0;
  }
  try {
    const result = await runExternalBench({
      selector: parsed.suites,
      ...(parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {}),
      ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
      fixture: parsed.fixture,
      dryRun: parsed.dryRun,
      expectedDigests: parsed.expectedDigests,
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.cwd !== undefined ? { cwd: io.cwd } : {}),
      ...(io.home !== undefined ? { home: io.home } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.gitInfo !== undefined ? { gitInfo: io.gitInfo } : {}),
      ...(io.fixtureInputs !== undefined ? { fixtureInputs: io.fixtureInputs } : {}),
      ...(io.longmemevalReader !== undefined ? { longmemevalReader: io.longmemevalReader } : {}),
      ...(io.longmemevalJudge !== undefined ? { longmemevalJudge: io.longmemevalJudge } : {}),
      ...(io.write !== undefined ? { write: io.write } : {}),
      ...(io.writeHooks !== undefined ? { writeHooks: io.writeHooks } : {}),
    });
    out(JSON.stringify(result.report, null, 2));
    return result.exitCode;
  } catch (error) {
    if (error instanceof ExternalBenchUsageError) {
      err(`external-bench: ${error.message}`);
      err(EXTERNAL_BENCH_USAGE);
      return 2;
    }
    err(`external-bench: ${sanitizePublicText(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await runExternalBenchCli();
  if (code !== 0) process.exitCode = code;
}
