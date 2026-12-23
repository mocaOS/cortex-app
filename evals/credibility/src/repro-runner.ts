#!/usr/bin/env bun
/**
 * Cortex reproducible benchmark runner — profile contract, preflight, execution
 * and manifest verification for `cortex benchmark run|verify|preflight`.
 *
 * Backs the four profiles in doc 22 (`REPRO_PROFILES`):
 *
 *   smoke       zero-key, <5 min, conformance + abstention-bench + mock ladder
 *   reproduce   <60 min on the documented Tier-D reference box: canonical
 *               4-tier ladder (`--scale standard --cache-off --rerank-prefix`)
 *               + conformance + live-benchmark
 *   external    full external benchmark campaign (`--suites` selector,
 *               hours-to-days, explicitly not a <1h run)
 *   production  synthetic 10k / 60k / 250k operational benchmark lab
 *
 * Hard invariants:
 *   - Zero new `CORTEX_*` environment variables. Only existing canonical names
 *     are read; values (URLs, keys) are never printed or written into a
 *     manifest.
 *   - Manifests use the `cortex/benchmark-manifest@1` field names of doc 22
 *     §1.1 and are public-safe (no URLs, IPs, keys or private paths).
 *   - The module is self-contained so it compiles before the registry,
 *     manifest and statistics modules land.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  LOW_SAMPLE_N_THRESHOLD,
  MODEL_ROLE_NAMES as MANIFEST_MODEL_ROLE_NAMES,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkModelsReceipt,
  type ModelRoleReceipt,
  type SuiteResultReceipt,
  type SuiteStatus,
} from "./manifest.ts";
import { BENCHMARK_REGISTRY, getBenchmarkEntry } from "./registry.ts";

/* ------------------------------------------------------------------ schema */

export const BENCHMARK_MANIFEST_SCHEMA = "cortex/benchmark-manifest@1";

export const REPRO_PROFILE_IDS = ["smoke", "reproduce", "external", "production"] as const;
export type ReproProfileId = (typeof REPRO_PROFILE_IDS)[number];

export const MANIFEST_STATUSES = ["complete", "partial", "degraded", "failed"] as const;
export type ReproManifestStatus = (typeof MANIFEST_STATUSES)[number];

export type ReproOrigin = "external" | "cortex_authored";
export type ReproEnv = Record<string, string | undefined>;

const STATUS_SET: ReadonlySet<string> = new Set(MANIFEST_STATUSES);
const PROFILE_SET: ReadonlySet<string> = new Set(REPRO_PROFILE_IDS);

/* ----------------------------------------------------------------- profiles */

export interface ReproReferenceHardware {
  os: string;
  arch: string;
  cpuCount: number;
  totalMemoryMb: number;
}

export interface ReproProfileDefinition {
  id: ReproProfileId;
  label: string;
  summary: string;
  targetDurationSec: number;
  targetLabel: string;
  runtimeNote: string;
  zeroKey: boolean;
  requiresLiveModels: boolean;
  requiresCacheDatasets: boolean;
  canonicalCapable: boolean;
  /** Enforce live-env/cache prerequisites at execution time (explicit degradation). */
  enforcePrerequisites: boolean;
  cacheDatasets: readonly string[];
  /** Existing canonical environment variable names only (never new names). */
  requiredEnvVars: readonly string[];
  referenceHardware?: ReproReferenceHardware;
}

const REPRODUCE_CACHE_FILES = [
  "musique_ans_v1.0_dev.jsonl",
  "2wiki_val_100.json",
  "longmemeval_oracle.json",
  "scifact",
] as const;

export const REPRO_PROFILES: Record<ReproProfileId, ReproProfileDefinition> = {
  smoke: {
    id: "smoke",
    label: "Smoke (zero-key, <5 min)",
    summary:
      "Zero-key hermetic check: conformance + abstention-bench + tier-ladder --mock --scale quick.",
    targetDurationSec: 300,
    targetLabel: "<5 min",
    runtimeNote:
      "Zero-key profile: no model endpoints, no dataset cache required; target under 5 minutes.",
    zeroKey: true,
    requiresLiveModels: false,
    requiresCacheDatasets: false,
    canonicalCapable: false,
    enforcePrerequisites: false,
    cacheDatasets: [],
    requiredEnvVars: [],
  },
  reproduce: {
    id: "reproduce",
    label: "Reproduce (canonical 4-tier ladder, <60 min on the Tier-D reference box)",
    summary:
      "Canonical 4-tier ladder (--scale standard --cache-off --rerank-prefix) + conformance + live-benchmark.",
    targetDurationSec: 3600,
    targetLabel: "<60 min on the documented Tier-D reference box",
    runtimeNote:
      "Canonical reproduction profile. Requires live model roles and cached datasets; missing prerequisites are reported explicitly and never silently degrade to canonical.",
    zeroKey: false,
    requiresLiveModels: true,
    requiresCacheDatasets: true,
    canonicalCapable: true,
    enforcePrerequisites: true,
    cacheDatasets: REPRODUCE_CACHE_FILES,
    requiredEnvVars: [
      "CORTEX_LLM_BASE_URL",
      "CORTEX_EMBEDDING_BASE_URL",
      "CORTEX_RERANK_BASE_URL",
      "CORTEX_INGEST_BASE_URL",
      "CORTEX_EMBEDDING_MODEL",
      "CORTEX_RERANK_MODEL",
      "CORTEX_INGEST_MODEL",
      "CORTEX_BENCH_BASE_URL",
      "CORTEX_BENCH_API_KEY",
    ],
    referenceHardware: {
      os: "linux",
      arch: "x64",
      cpuCount: 16,
      totalMemoryMb: 65536,
    },
  },
  external: {
    id: "external",
    label: "External (full external benchmark campaign)",
    summary:
      "Full external benchmark runner with a --suites selector; hours-to-days budget, explicitly not a 1h run.",
    targetDurationSec: 172800,
    targetLabel: "hours-to-days (explicitly not a <1h run)",
    runtimeNote:
      "Full external benchmark campaign over selected external suites. Runtime is hours-to-days, not a 1h reproduction; separate from the <60 min reproduce profile.",
    zeroKey: false,
    requiresLiveModels: true,
    requiresCacheDatasets: true,
    canonicalCapable: true,
    enforcePrerequisites: true,
    cacheDatasets: [],
    requiredEnvVars: [
      "CORTEX_LLM_BASE_URL",
      "CORTEX_EMBEDDING_MODEL",
      "CORTEX_RERANK_MODEL",
      "CORTEX_INGEST_MODEL",
    ],
  },
  production: {
    id: "production",
    label: "Production (synthetic 10k / 60k / 250k operational lab)",
    summary:
      "Synthetic 10k / 60k / 250k evidence-record operational benchmark profile.",
    targetDurationSec: 14400,
    targetLabel: "multi-hour operational lab",
    runtimeNote:
      "Synthetic operational scale lab at 10k / 60k / 250k evidence records (cold/warm recall, peak RSS, DB/WAL size, audit chain, concurrency, crash/restart, backup/restore).",
    zeroKey: true,
    requiresLiveModels: false,
    requiresCacheDatasets: false,
    canonicalCapable: true,
    enforcePrerequisites: false,
    cacheDatasets: [],
    requiredEnvVars: [],
  },
};

// Kept exported for callers that build cache checks without importing the profile record.
export const REPRODUCE_CACHE_ENTRIES: readonly string[] = REPRODUCE_CACHE_FILES;

/* ------------------------------------------------------------- CLI parser */

export interface ReproRunCliOptions {
  command: "run";
  profile: ReproProfileId;
  outDir?: string;
  cacheDir?: string;
  suites?: string[];
  fixture: boolean;
  dryRun: boolean;
  json: boolean;
}

export interface ReproVerifyCliOptions {
  command: "verify";
  manifestPath: string;
  json: boolean;
}

export interface ReproPreflightCliOptions {
  command: "preflight";
  profile: ReproProfileId;
  cacheDir?: string;
  json: boolean;
}

export interface ReproHelpCliOptions {
  command: "help";
  help: true;
}

export type ReproCliOptions =
  | ReproRunCliOptions
  | ReproVerifyCliOptions
  | ReproPreflightCliOptions
  | ReproHelpCliOptions;

export function reproUsageText(): string {
  return [
    "Cortex reproducible benchmark CLI (profile contract)",
    "",
    "  bun run evals/credibility/src/repro-runner.ts <command> [flags]",
    "",
    "  run --profile smoke|reproduce|external|production [options]",
    "      --out <dir>          output directory for manifest.json + summary.md",
    "      --cache-dir <dir>    benchmark dataset cache directory",
    "      --suites <a,b>       comma-separated suite selector (external / tier-ladder)",
    "      --fixture            external profile only: run real adapters/scorers on tiny local inputs",
    "      --dry-run            print the deterministic step plan and exit",
    "      --json               machine-readable output",
    "",
    "  verify <manifest.json> [--json]",
    "      Validate JSON structure, schema, manifestSha256 (when present) and leak scan.",
    "",
    "  preflight --profile <profile> [--cache-dir <dir>] [--json]",
    "      Check runtimes, hardware, cache presence, git state and configured model roles.",
    "",
    "  --help                   this text",
    "",
    "  profiles: smoke (<5 min, zero-key) · reproduce (<60 min Tier-D reference box) ·",
    "            external (hours-to-days, --suites) · production (10k/60k/250k synthetic)",
  ].join("\n");
}

function asProfileId(value: string): ReproProfileId {
  if (!PROFILE_SET.has(value)) {
    throw new Error(
      `unknown profile "${value}" (expected one of: ${REPRO_PROFILE_IDS.join(", ")})`,
    );
  }
  return value as ReproProfileId;
}

function parseSuites(value: string): string[] {
  const rawParts = value.split(",").map((entry) => entry.trim());
  if (
    rawParts.length === 0 ||
    rawParts.every((entry) => entry.length === 0) ||
    rawParts.some((entry) => entry.length === 0)
  ) {
    throw new Error(
      "--suites requires a non-empty comma-separated list without empty entries",
    );
  }
  return rawParts;
}

function takeValue(argv: readonly string[], index: number, flag: string): { value: string; next: number } {
  const inline = argv[index];
  if (inline !== undefined && inline.startsWith(`${flag}=`)) {
    const value = inline.slice(flag.length + 1);
    if (value.length === 0) throw new Error(`${flag} requires a value`);
    return { value, next: index };
  }
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${flag} requires a value`);
  index += 1;
  return { value, next: index };
}

function splitFlag(token: string): { flag: string; inlineValue?: string } {
  const eq = token.indexOf("=");
  if (eq > 2 && token.startsWith("--")) {
    return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
  }
  return { flag: token };
}

export function parseReproCliArgs(argv: readonly string[]): ReproCliOptions {
  const first = argv[0];
  if (first === undefined) throw new Error("missing command (run | verify | preflight | --help)");
  if (first === "--help" || first === "-h" || first === "help") {
    return { command: "help", help: true };
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    return { command: "help", help: true };
  }
  if (first !== "run" && first !== "verify" && first !== "preflight") {
    throw new Error(`unknown command "${first}" (expected run | verify | preflight | --help)`);
  }

  if (first === "run") {
    let profile: ReproProfileId | undefined;
    let outDir: string | undefined;
    let cacheDir: string | undefined;
    let suites: string[] | undefined;
    let fixture = false;
    let dryRun = false;
    let json = false;
    for (let index = 1; index < argv.length; index += 1) {
      const token = argv[index];
      if (token === undefined) continue;
      const { flag, inlineValue } = splitFlag(token);
      if (flag === "--profile" || flag === "--out" || flag === "--cache-dir" || flag === "--suites") {
        let value: string;
        let next = index;
        if (inlineValue !== undefined) {
          if (inlineValue.length === 0) throw new Error(`${flag} requires a value`);
          value = inlineValue;
        } else {
          const taken = takeValue(argv, index, flag);
          value = taken.value;
          next = taken.next;
        }
        if (value.trim().length === 0) throw new Error(`${flag} requires a non-empty value`);
        index = next;
        if (flag === "--profile") profile = asProfileId(value.trim());
        else if (flag === "--out") outDir = value.trim();
        else if (flag === "--cache-dir") cacheDir = value.trim();
        else {
          if (suites !== undefined) throw new Error("--suites may be supplied only once");
          suites = parseSuites(value);
        }
        continue;
      }
      if (token === "--fixture") {
        fixture = true;
        continue;
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (token === "--json") {
        json = true;
        continue;
      }
      throw new Error(`unknown flag for run: ${token}`);
    }
    if (profile === undefined) throw new Error("run requires --profile <smoke|reproduce|external|production>");
    // The profile can follow --suites. Validate the external protocol before
    // applying the older ladder's set normalization.
    if (suites) {
      const unique = new Set(suites);
      if (profile === "external" && unique.size !== suites.length) {
        throw new Error("duplicate suite selector in --suites");
      }
      suites = [...unique];
    }
    if (fixture && profile !== "external") {
      throw new Error("--fixture is only supported with --profile external");
    }
    return {
      command: "run",
      profile,
      ...(outDir !== undefined ? { outDir } : {}),
      ...(cacheDir !== undefined ? { cacheDir } : {}),
      ...(suites !== undefined ? { suites } : {}),
      fixture,
      dryRun,
      json,
    };
  }

  if (first === "verify") {
    let manifestPath: string | undefined;
    let json = false;
    for (let index = 1; index < argv.length; index += 1) {
      const token = argv[index];
      if (token === undefined) continue;
      if (token === "--json") {
        json = true;
        continue;
      }
      if (token.startsWith("-")) throw new Error(`unknown flag for verify: ${token}`);
      if (manifestPath !== undefined) throw new Error("verify accepts exactly one manifest path");
      manifestPath = token;
    }
    if (manifestPath === undefined) throw new Error("verify requires <manifest.json>");
    return { command: "verify", manifestPath, json };
  }

  // preflight
  let profile: ReproProfileId | undefined;
  let cacheDir: string | undefined;
  let json = false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    const { flag, inlineValue } = splitFlag(token);
    if (flag === "--profile" || flag === "--cache-dir") {
      let value: string;
      let next = index;
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) throw new Error(`${flag} requires a value`);
        value = inlineValue;
      } else {
        const taken = takeValue(argv, index, flag);
        value = taken.value;
        next = taken.next;
      }
      if (value.trim().length === 0) throw new Error(`${flag} requires a non-empty value`);
      index = next;
      if (flag === "--profile") profile = asProfileId(value.trim());
      else cacheDir = value.trim();
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    throw new Error(`unknown flag for preflight: ${token}`);
  }
  if (profile === undefined) throw new Error("preflight requires --profile <smoke|reproduce|external|production>");
  return {
    command: "preflight",
    profile,
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    json,
  };
}

/* ------------------------------------------------------ leak/sanitize guard */

export interface PublicLeak {
  class: string;
  path: string;
}

const URL_PATTERN = /\b(?:https?|wss?):\/\//iu;

const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "bearer", pattern: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/iu },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{8,}/u },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  { name: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/u },
  {
    name: "key-assignment",
    pattern:
      /\b(?:api[_-]?key|apikey|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}/iu,
  },
  { name: "ipv4", pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/u },
  {
    name: "private-host",
    pattern: /\b(?:localhost|0\.0\.0\.0|[\w-]+\.local|[\w-]+\.internal|[\w-]+\.lan)\b/iu,
  },
  {
    name: "private-path",
    pattern: /(?<![A-Za-z0-9._-])\/(?:home|Users|root|mnt|private)\/|[A-Za-z]:\\|(?:^|[\s"'(])~\//u,
  },
];

function scanStringLeaks(text: string, path: string, allowUrl: boolean): PublicLeak[] {
  const leaks: PublicLeak[] = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) leaks.push({ class: name, path });
  }
  if (!allowUrl && URL_PATTERN.test(text)) leaks.push({ class: "url", path });
  return leaks;
}

/** Returns leak class names found in `text` (empty = public-safe). */
export function findPublicLeaks(text: string): string[] {
  const hits = new Set<string>();
  for (const leak of scanStringLeaks(text, "$", false)) hits.add(leak.class);
  return [...hits];
}

/** Redacts URLs, IPs, keys and private paths from operator text before storing. */
export function sanitizePublicText(text: string): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/\S+/giu, "<url>")
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "<redacted-key>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "<redacted-key>")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, "<redacted-key>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "<ip>")
    .replace(/\b(?:localhost|0\.0\.0\.0|[\w-]+\.local|[\w-]+\.internal|[\w-]+\.lan)\b/giu, "<host>")
    .replace(/(?<![A-Za-z0-9._-])\/(?:home|Users|root|mnt|private)\/\S*/gu, "<path>")
    .replace(/[A-Za-z]:\\\S*/gu, "<path>")
    .replace(/(?:^|[\s"'(])~\/\S*/gu, " <path>")
    .replace(
      /\b(?:api[_-]?key|apikey|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}/giu,
      "<redacted-secret>",
    );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Field-aware recursive leak scan (public `datasets[].upstreamRef` URLs are allowed). */
export function scanManifestLeaks(manifest: unknown): PublicLeak[] {
  const leaks: PublicLeak[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      const allowUrl = /(?:^|\.)upstreamRef$/u.test(path);
      leaks.push(...scanStringLeaks(value, path, allowUrl));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, path.length > 0 ? `${path}.${key}` : key);
      }
    }
  };
  visit(manifest, "");
  return leaks;
}

const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/u;

/**
 * Reduce a model label to a bare public-safe id. Never keeps URLs, hosts, IPs,
 * private paths or key-shaped text.
 */
export function sanitizeModelLabel(label: string | null | undefined): string | null {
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
  if (findPublicLeaks(candidate).length > 0) return "redacted";
  if (!MODEL_NAME_PATTERN.test(candidate)) return "redacted";
  return candidate;
}

/* ----------------------------------------------------------- cache checking */

export function resolveReproCacheDir(
  explicitCacheDir: string | undefined,
  env: ReproEnv,
  home: string = os.homedir(),
): string {
  const explicit = explicitCacheDir?.trim();
  if (explicit) return resolve(explicit);
  const fromEnv = env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(home, ".local", "state", "cortex-bench-cache");
}

export interface CacheEntryCheck {
  name: string;
  present: boolean;
  kind: "file" | "directory";
}

export interface CacheDirectoryCheck {
  dir: string;
  exists: boolean;
  complete: boolean;
  expected: CacheEntryCheck[];
  missing: string[];
}

function entryPresent(cacheDir: string, name: string): CacheEntryCheck {
  const path = join(cacheDir, name);
  let exists = false;
  try {
    const info = statSync(path);
    exists = name === "scifact" ? info.isDirectory() : info.isFile() || info.isDirectory();
  } catch {
    exists = false;
  }
  return { name, present: exists, kind: name === "scifact" ? "directory" : "file" };
}

export function checkCacheDirectory(
  cacheDir: string,
  expectedEntries: readonly string[],
): CacheDirectoryCheck {
  let exists = false;
  try {
    exists = statSync(cacheDir).isDirectory();
  } catch {
    exists = false;
  }
  const expected = exists
    ? expectedEntries.map((name) => entryPresent(cacheDir, name))
    : expectedEntries.map(
        (name): CacheEntryCheck => ({
          name,
          present: false,
          kind: name === "scifact" ? "directory" : "file",
        }),
      );
  const missing = expected.filter((entry) => !entry.present).map((entry) => entry.name);
  const complete = exists && missing.length === 0;
  return { dir: cacheDir, exists, complete, expected, missing };
}

/* ----------------------------------------------------------- model roles */

export type ModelRoleName =
  | "embedder"
  | "reranker"
  | "ingest"
  | "decomposer"
  | "decision"
  | "reader"
  | "judge";

export interface ModelRoleSpec {
  role: ModelRoleName;
  modelEnvVars: readonly string[];
  baseUrlEnvVars: readonly string[];
  apiKeyEnvVars: readonly string[];
}

/**
 * Canonical roles read from EXISTING `CORTEX_*` names only. Never add a new
 * environment variable here.
 */
export const MODEL_ROLE_SPECS: readonly ModelRoleSpec[] = [
  {
    role: "embedder",
    modelEnvVars: ["CORTEX_EMBEDDING_MODEL", "CORTEX_BENCH_EMBED_MODEL"],
    baseUrlEnvVars: ["CORTEX_EMBEDDING_BASE_URL", "CORTEX_LLM_BASE_URL", "CORTEX_BENCH_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_EMBEDDING_API_KEY", "CORTEX_LLM_API_KEY", "CORTEX_BENCH_API_KEY"],
  },
  {
    role: "reranker",
    modelEnvVars: ["CORTEX_RERANK_MODEL", "CORTEX_BENCH_RERANK_MODEL"],
    baseUrlEnvVars: ["CORTEX_RERANK_BASE_URL", "CORTEX_LLM_BASE_URL", "CORTEX_BENCH_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_RERANK_API_KEY", "CORTEX_LLM_API_KEY", "CORTEX_BENCH_API_KEY"],
  },
  {
    role: "ingest",
    modelEnvVars: ["CORTEX_INGEST_MODEL", "CORTEX_BENCH_BUILDER_MODEL"],
    baseUrlEnvVars: ["CORTEX_INGEST_BASE_URL", "CORTEX_LLM_BASE_URL", "CORTEX_BENCH_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_INGEST_API_KEY", "CORTEX_LLM_API_KEY", "CORTEX_BENCH_API_KEY"],
  },
  {
    role: "decomposer",
    modelEnvVars: ["CORTEX_DECOMPOSER_MODEL"],
    baseUrlEnvVars: ["CORTEX_DECOMPOSER_BASE_URL", "CORTEX_LLM_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_DECOMPOSER_API_KEY", "CORTEX_LLM_API_KEY"],
  },
  {
    role: "decision",
    modelEnvVars: ["CORTEX_DECISION_MODEL", "CORTEX_BENCH_DECISION_MODEL"],
    baseUrlEnvVars: ["CORTEX_DECISION_BASE_URL", "CORTEX_LLM_BASE_URL", "CORTEX_BENCH_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_DECISION_API_KEY", "CORTEX_LLM_API_KEY", "CORTEX_BENCH_API_KEY"],
  },
  {
    role: "reader",
    modelEnvVars: ["CORTEX_LLM_MODEL"],
    baseUrlEnvVars: ["CORTEX_LLM_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_LLM_API_KEY"],
  },
  {
    role: "judge",
    modelEnvVars: ["CORTEX_LLM_MODEL"],
    baseUrlEnvVars: ["CORTEX_LLM_BASE_URL"],
    apiKeyEnvVars: ["CORTEX_LLM_API_KEY"],
  },
] as const;

export interface PreflightModelRole {
  role: ModelRoleName;
  configured: boolean;
  /** Public-safe model id/revision only; never a URL/host/key. */
  model: string | null;
  endpointConfigured: boolean;
  apiKeyConfigured: boolean;
  modelEnvVar: string | null;
  baseUrlEnvVar: string | null;
  envVars: readonly string[];
}

export type ModelRoleMap = Record<ModelRoleName, PreflightModelRole>;

function firstSetEnv(env: ReproEnv, names: readonly string[]): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value !== undefined && value.length > 0) return { name, value };
  }
  return undefined;
}

export function readModelRoles(env: ReproEnv): ModelRoleMap {
  const map = {} as ModelRoleMap;
  for (const spec of MODEL_ROLE_SPECS) {
    const modelHit = firstSetEnv(env, spec.modelEnvVars);
    const baseHit = firstSetEnv(env, spec.baseUrlEnvVars);
    const keyHit = firstSetEnv(env, spec.apiKeyEnvVars);
    map[spec.role] = {
      role: spec.role,
      configured: Boolean(modelHit && baseHit),
      model: sanitizeModelLabel(modelHit?.value),
      endpointConfigured: Boolean(baseHit),
      apiKeyConfigured: Boolean(keyHit),
      modelEnvVar: modelHit?.name ?? null,
      baseUrlEnvVar: baseHit?.name ?? null,
      envVars: [...spec.modelEnvVars, ...spec.baseUrlEnvVars, ...spec.apiKeyEnvVars],
    };
  }
  return map;
}

export interface ProfileRequirementGaps {
  liveModelsReady: boolean;
  cacheReady: boolean;
  missingEnvVars: string[];
  missingCacheEntries: string[];
  /** Public-safe warning text (names only; no URLs, keys or private paths). */
  warnings: string[];
  envWarnings: string[];
  cacheWarnings: string[];
}

/**
 * Lightweight deterministic prerequisite evaluation. Reads only existing
 * canonical environment variable NAMES and reports names/filenames — never
 * secret values, URLs or absolute cache paths.
 */
export function evaluateProfileRequirements(
  profile: ReproProfileId,
  options: {
    env?: ReproEnv;
    cacheDir?: string;
    home?: string;
  } = {},
): ProfileRequirementGaps {
  const def = REPRO_PROFILES[profile];
  const env = options.env ?? process.env;
  const cacheDir = resolveReproCacheDir(options.cacheDir, env, options.home ?? os.homedir());
  const missingEnvVars: string[] = [];
  const envWarnings: string[] = [];
  const missingCacheEntries: string[] = [];
  const cacheWarnings: string[] = [];

  if (def.requiresLiveModels) {
    const hasSharedBase = Boolean(env.CORTEX_LLM_BASE_URL?.trim());
    const roleChecks: Array<{ role: string; model: string; base: string[] }> = [
      {
        role: "embedder",
        model: "CORTEX_EMBEDDING_MODEL",
        base: ["CORTEX_EMBEDDING_BASE_URL", "CORTEX_LLM_BASE_URL"],
      },
      {
        role: "reranker",
        model: "CORTEX_RERANK_MODEL",
        base: ["CORTEX_RERANK_BASE_URL", "CORTEX_LLM_BASE_URL"],
      },
      {
        role: "ingest",
        model: "CORTEX_INGEST_MODEL",
        base: ["CORTEX_INGEST_BASE_URL", "CORTEX_LLM_BASE_URL"],
      },
    ];
    for (const check of roleChecks) {
      if (!env[check.model]?.trim()) missingEnvVars.push(check.model);
      if (!hasSharedBase && !check.base.some((name) => Boolean(env[name]?.trim()))) {
        // Name both alternatives so the operator knows either satisfies the role.
        missingEnvVars.push(check.base[0] ?? check.model);
      }
    }
    if (profile === "reproduce") {
      if (!env.CORTEX_BENCH_BASE_URL?.trim()) missingEnvVars.push("CORTEX_BENCH_BASE_URL");
      if (!env.CORTEX_BENCH_API_KEY?.trim()) missingEnvVars.push("CORTEX_BENCH_API_KEY");
    }
    const uniqueEnv = [...new Set(missingEnvVars)];
    missingEnvVars.length = 0;
    missingEnvVars.push(...uniqueEnv);
    if (missingEnvVars.length > 0) {
      envWarnings.push(
        `missing required live model configuration for ${profile}: ${missingEnvVars.join(", ")} (values are never printed)`,
      );
    }
  }

  if (def.requiresCacheDatasets || def.cacheDatasets.length > 0) {
    const cache = checkCacheDirectory(cacheDir, def.cacheDatasets);
    if (!cache.exists) {
      for (const name of def.cacheDatasets) missingCacheEntries.push(name);
      const detail =
        def.cacheDatasets.length > 0
          ? `; missing cached datasets: ${def.cacheDatasets.join(", ")} (never silently falls back)`
          : "";
      cacheWarnings.push(
        `benchmark cache directory not found for ${profile} (set --cache-dir or CORTEX_BENCH_CACHE_DIR)${detail}`,
      );
    } else if (cache.missing.length > 0) {
      for (const name of cache.missing) missingCacheEntries.push(name);
      cacheWarnings.push(
        `missing cached datasets for ${profile}: ${cache.missing.join(", ")} (never silently falls back)`,
      );
    }
  }

  const warnings = [...envWarnings, ...cacheWarnings];
  return {
    liveModelsReady: envWarnings.length === 0,
    cacheReady:
      !def.requiresCacheDatasets && def.cacheDatasets.length === 0
        ? true
        : cacheWarnings.length === 0,
    missingEnvVars,
    missingCacheEntries,
    warnings,
    envWarnings,
    cacheWarnings,
  };
}

/* --------------------------------------------------------------- preflight */

export type RuntimeName = "bun" | "node" | "python3";

export interface PreflightRuntime {
  name: RuntimeName;
  available: boolean;
  version: string | null;
}

export interface PreflightHardware {
  os: string;
  osRelease: string;
  arch: string;
  cpuCount: number;
  cpuModel: string;
  totalMemoryMb: number;
}

export interface PreflightGitInfo {
  commit: string;
  dirty: boolean;
  branch?: string;
}

export interface PreflightIssue {
  code: string;
  message: string;
}

export interface PreflightResult {
  profile: ReproProfileId;
  profileLabel: string;
  targetLabel: string;
  ok: boolean;
  canonicalReady: boolean;
  runtime: Record<RuntimeName, PreflightRuntime>;
  hardware: PreflightHardware;
  cache: CacheDirectoryCheck;
  git: PreflightGitInfo;
  models: {
    roles: ModelRoleMap;
    configuredRoles: ModelRoleName[];
    requiredRoles: ModelRoleName[];
  };
  requirements: ProfileRequirementGaps;
  warnings: PreflightIssue[];
  errors: PreflightIssue[];
  timestamp: string;
}

export interface PreflightOptions {
  profile: ReproProfileId;
  cacheDir?: string;
  env?: ReproEnv;
  cwd?: string;
  home?: string;
  runtimeProbe?: (name: RuntimeName) => { available: boolean; version?: string | null };
  gitProbe?: (cwd: string) => PreflightGitInfo;
  hardwareProbe?: () => Partial<PreflightHardware>;
  now?: () => Date;
}

const RUNTIME_NAMES: readonly RuntimeName[] = ["bun", "node", "python3"];

function probeRuntimeDefault(name: RuntimeName): { available: boolean; version: string | null } {
  const result = spawnSync(name, ["--version"], { encoding: "utf8", timeout: 3000 });
  if (result.error || result.status !== 0) return { available: false, version: null };
  const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
  return { available: true, version: firstLine.length > 0 ? sanitizePublicText(firstLine).slice(0, 80) : null };
}

export function probeGitInfo(cwd: string = process.cwd()): PreflightGitInfo {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5000 });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 5000 });
  const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
  const commit = head.status === 0 ? (head.stdout ?? "").trim() || "unknown" : "unknown";
  const dirty = status.status === 0 ? (status.stdout ?? "").trim().length > 0 : true;
  const branchName = branch.status === 0 ? (branch.stdout ?? "").trim() : "";
  return {
    commit,
    dirty,
    ...(branchName.length > 0 ? { branch: branchName } : {}),
  };
}

function defaultHardwareProbe(): PreflightHardware {
  const cpuList = os.cpus();
  const first = cpuList[0];
  return {
    os: os.platform(),
    osRelease: sanitizePublicText(os.release()),
    arch: os.arch(),
    cpuCount: cpuList.length,
    cpuModel: sanitizePublicText(first?.model?.trim() ?? "unknown").slice(0, 120),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

const REQUIRED_ROLES_BY_PROFILE: Record<ReproProfileId, readonly ModelRoleName[]> = {
  smoke: [],
  reproduce: ["embedder", "reranker", "ingest"],
  external: ["embedder", "reranker", "ingest"],
  production: [],
};

export function runPreflight(options: PreflightOptions): PreflightResult {
  if (!PROFILE_SET.has(options.profile)) {
    throw new Error(`unknown profile "${String(options.profile)}"`);
  }
  const def = REPRO_PROFILES[options.profile];
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? os.homedir();
  const probe = options.runtimeProbe ?? probeRuntimeDefault;
  const gitProbe = options.gitProbe ?? probeGitInfo;
  const hardwareDefaults = defaultHardwareProbe();
  const hardwareOverride = options.hardwareProbe ? options.hardwareProbe() : {};
  const hardware: PreflightHardware = {
    os: hardwareOverride.os ?? hardwareDefaults.os,
    osRelease: hardwareOverride.osRelease ?? hardwareDefaults.osRelease,
    arch: hardwareOverride.arch ?? hardwareDefaults.arch,
    cpuCount: hardwareOverride.cpuCount ?? hardwareDefaults.cpuCount,
    cpuModel: sanitizePublicText(hardwareOverride.cpuModel ?? hardwareDefaults.cpuModel),
    totalMemoryMb: hardwareOverride.totalMemoryMb ?? hardwareDefaults.totalMemoryMb,
  };

  const runtime = {} as Record<RuntimeName, PreflightRuntime>;
  const errors: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];
  for (const name of RUNTIME_NAMES) {
    const probed = probe(name);
    const entry: PreflightRuntime = {
      name,
      available: Boolean(probed.available),
      version: probed.version ? sanitizePublicText(probed.version).slice(0, 80) : null,
    };
    runtime[name] = entry;
    if (!entry.available) {
      errors.push({ code: `runtime_missing:${name}`, message: `runtime ${name} is not available` });
    }
  }

  const cacheDir = resolveReproCacheDir(options.cacheDir, env, home);
  const cache = checkCacheDirectory(cacheDir, def.cacheDatasets);
  const git = gitProbe(cwd);
  const roles = readModelRoles(env);
  const roleValues = Object.values(roles);
  const requiredRoles = [...REQUIRED_ROLES_BY_PROFILE[options.profile]];
  const configuredRoles = roleValues.filter((role) => role.configured).map((role) => role.role);
  const requirements = evaluateProfileRequirements(options.profile, {
    env,
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    home,
  });

  for (const warning of requirements.warnings) {
    const code = warning.startsWith("missing required live model")
      ? "missing_live_models"
      : "missing_cache_datasets";
    warnings.push({ code, message: warning });
  }

  if (git.dirty) {
    warnings.push({
      code: "git_worktree_dirty",
      message: "git worktree is dirty; canonicalEligible will be false for this run",
    });
  }

  if (def.referenceHardware) {
    const ref = def.referenceHardware;
    if (hardware.cpuCount < ref.cpuCount || hardware.totalMemoryMb < ref.totalMemoryMb) {
      warnings.push({
        code: "hardware_below_reference",
        message:
          `${options.profile} reference box is ${ref.cpuCount} CPU / ${ref.totalMemoryMb} MB RAM; ` +
          `this host reports ${hardware.cpuCount} CPU / ${hardware.totalMemoryMb} MB RAM (target may exceed ${def.targetLabel})`,
      });
    }
  }

  for (const role of requiredRoles) {
    const entry = roles[role];
    if (!entry.configured) {
      const alreadyNamed = requirements.warnings.some((warning) =>
        entry.envVars.some((name) => warning.includes(name)),
      );
      if (!alreadyNamed) {
        warnings.push({
          code: `model_role_unconfigured:${role}`,
          message: `required model role ${role} is not fully configured (model + endpoint)`,
        });
      }
    }
  }

  const ok = errors.length === 0;
  const canonicalReady =
    ok &&
    !git.dirty &&
    warnings.length === 0 &&
    (REPRO_PROFILES[options.profile].canonicalCapable || options.profile === "reproduce");

  return {
    profile: options.profile,
    profileLabel: def.label,
    targetLabel: def.targetLabel,
    ok,
    canonicalReady,
    runtime,
    hardware,
    cache,
    git: {
      commit: git.commit,
      dirty: git.dirty,
      ...(git.branch !== undefined ? { branch: git.branch } : {}),
    },
    models: {
      roles,
      configuredRoles,
      requiredRoles,
    },
    requirements,
    warnings,
    errors,
    timestamp: (options.now ? options.now() : new Date()).toISOString(),
  };
}

/* ------------------------------------------------------------ plan profile */

export interface ReproPlanStep {
  id: string;
  label: string;
  argv: string[];
  timeoutSec: number;
  origin: ReproOrigin;
  requiresLiveModels: boolean;
}

export interface PlanProfileOptions {
  outDir?: string;
  cacheDir?: string;
  suites?: readonly string[];
  fixture?: boolean;
}

function normalizeSuiteSelector(suites: readonly string[] | undefined): string[] {
  if (!suites) return [];
  const cleaned: string[] = [];
  for (const entry of suites) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0 && !cleaned.includes(trimmed)) cleaned.push(trimmed);
    }
  }
  return cleaned;
}

function appendCacheArg(argv: string[], cacheDir: string | undefined): string[] {
  if (cacheDir === undefined) return argv;
  return [...argv, "--cache-dir", cacheDir];
}

function appendSuiteArg(argv: string[], suites: readonly string[]): string[] {
  if (suites.length === 0) return argv;
  return [...argv, "--suites", suites.join(",")];
}

export function planProfileSteps(
  profile: ReproProfileId,
  options: PlanProfileOptions = {},
): ReproPlanStep[] {
  if (!PROFILE_SET.has(profile)) throw new Error(`unknown profile "${String(profile)}"`);
  const suites = normalizeSuiteSelector(options.suites);
  const conformance = (): ReproPlanStep => ({
    id: "conformance",
    label: "Conformance suite (41 core checks + paired multi-scope)",
    argv: ["bun", "run", "evals/conformance/src/run-all.ts"],
    timeoutSec: 180,
    origin: "cortex_authored",
    requiresLiveModels: false,
  });

  if (profile === "smoke") {
    return [
      {
        id: "conformance",
        label: "Conformance suite (41 core checks + paired multi-scope)",
        argv: ["bun", "run", "evals/conformance/src/run-all.ts"],
        timeoutSec: 100,
        origin: "cortex_authored",
        requiresLiveModels: false,
      },
      {
        id: "abstention-bench",
        label: "Abstention & evidence-sufficiency benchmark",
        argv: ["bun", "run", "evals/abstention-bench/src/runner.ts"],
        timeoutSec: 100,
        origin: "cortex_authored",
        requiresLiveModels: false,
      },
      {
        id: "tier-ladder",
        label: "Tier-ladder hermetic mock (quick, zero-key)",
        argv: appendSuiteArg(
          appendCacheArg(
            ["bun", "run", "evals/tier-ladder/src/run.ts", "--mock", "--scale", "quick"],
            options.cacheDir,
          ),
          suites,
        ),
        timeoutSec: 100,
        origin: "cortex_authored",
        requiresLiveModels: false,
      },
    ];
  }

  if (profile === "reproduce") {
    return [
      {
        id: "tier-ladder",
        label: "Canonical 4-tier ladder (standard, cache-off, rerank-prefix)",
        argv: appendSuiteArg(
          appendCacheArg(
            [
              "bun",
              "run",
              "evals/tier-ladder/src/run.ts",
              "--scale",
              "standard",
              "--cache-off",
              "--rerank-prefix",
            ],
            options.cacheDir,
          ),
          suites,
        ),
        timeoutSec: 2700,
        origin: "cortex_authored",
        requiresLiveModels: true,
      },
      {
        ...conformance(),
        timeoutSec: 180,
      },
      {
        id: "live-benchmark",
        label: "Live 4-model bilingual benchmark",
        argv: ["bun", "run", "evals/live-benchmark/src/runner.ts"],
        timeoutSec: 600,
        origin: "cortex_authored",
        requiresLiveModels: true,
      },
    ];
  }

  if (profile === "external") {
    const fixture = options.fixture === true;
    const selector = suites.length > 0 ? suites.join(",") : "all";
    return [
      {
        id: "external-bench",
        label: fixture
          ? "External benchmark runner fixture (real adapters/scorers, tiny local inputs)"
          : "Full external benchmark campaign (selected suites, hours-to-days)",
        argv: appendCacheArg(
          [
            "bun",
            "run",
            "evals/external-bench/src/runner.ts",
            "--suites",
            selector,
            ...(fixture ? ["--fixture"] : []),
          ],
          options.cacheDir,
        ),
        timeoutSec: fixture ? 120 : 172800,
        origin: fixture ? "cortex_authored" : "external",
        requiresLiveModels: !fixture,
      },
    ];
  }

  // production
  return [
    {
      id: "ops-scale-bench",
      label: "Synthetic operational scale lab (10k / 60k / 250k evidence records)",
      argv: [
        "bun",
        "run",
        "evals/ops-scale-bench/src/runner.ts",
        "--scales",
        "10000,60000,250000",
      ],
      timeoutSec: 14400,
      origin: "cortex_authored",
      requiresLiveModels: false,
    },
  ];
}

/* ----------------------------------------------------------- step executor */

export interface ReproExecRequest {
  id: string;
  label: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSec: number;
  outDir: string;
  cacheDir?: string;
}

export interface ReproExecResult {
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string | null;
  degraded?: boolean;
  warnings?: string[];
  providerErrors?: number;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
}

export type ReproExec = (
  request: ReproExecRequest,
) => Promise<ReproExecResult> | ReproExecResult;

const MAX_CAPTURE_CHARS = 16_000;

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURE_CHARS) return current;
  const next = current + chunk;
  return next.length > MAX_CAPTURE_CHARS ? next.slice(0, MAX_CAPTURE_CHARS) : next;
}

function killProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

/** Default bounded executor: spawns argv directly and reaps the process group on timeout. */
export const spawnReproExecutor: ReproExec = (request) =>
  new Promise<ReproExecResult>((resolveResult) => {
    const command = request.argv[0];
    if (command === undefined) {
      resolveResult({ exitCode: 127, timedOut: false, warnings: ["empty argv"] });
      return;
    }
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, request.argv.slice(1), {
        cwd: request.cwd,
        env: request.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolveResult({
        exitCode: 127,
        timedOut: false,
        durationMs: Date.now() - started,
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolveResult({
        exitCode,
        timedOut,
        signal,
        durationMs: Date.now() - started,
        stdout,
        stderr,
      });
    };

    const timeoutMs = Math.max(1, Math.round(request.timeoutSec * 1000));
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendCapped(stdout, chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendCapped(stderr, chunk.toString());
    });
    child.on("error", (error) => {
      stderr = appendCapped(stderr, error.message);
      finish(127, null);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });

/** Race any executor (including an injected mock) against the bounded step timeout. */
async function runWithTimeout(
  step: ReproPlanStep,
  exec: ReproExec,
  request: ReproExecRequest,
): Promise<ReproExecResult> {
  const timeoutMs = Math.max(1, Math.round(step.timeoutSec * 1000));
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  const timeoutPromise = new Promise<ReproExecResult>((resolveTimeout) => {
    timer = setTimeout(() => {
      resolveTimeout({ exitCode: null, timedOut: true, durationMs: Date.now() - started });
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => exec(request)),
      timeoutPromise,
    ]);
    return result;
  } catch (error) {
    return {
      exitCode: 1,
      timedOut: false,
      durationMs: Date.now() - started,
      warnings: [sanitizePublicText(error instanceof Error ? error.message : String(error))],
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/* ---------------------------------------------------------- manifest types */

export interface BenchmarkManifestDataset {
  id: string;
  origin: ReproOrigin;
  upstreamRef: string;
  license: string;
  accessStatus: string;
  contentSha256: string;
  splitHash: string;
  splitRule: string;
  nDocuments: number;
  nQueries: number;
}

export type BenchmarkManifestModels = BenchmarkModelsReceipt;

export type ManifestModelRoleOverride = string | ModelRoleReceipt | null;

export interface ManifestModelsOverride {
  embedder?: ManifestModelRoleOverride;
  embedderDim?: number;
  reranker?: ManifestModelRoleOverride;
  ingestModel?: ManifestModelRoleOverride;
  decomposerModel?: ManifestModelRoleOverride;
  readerModel?: ManifestModelRoleOverride;
  judgeModel?: ManifestModelRoleOverride;
}

export interface BenchmarkManifestEnvironment {
  runtime: string;
  os: string;
  arch: string;
  cpuCount: number;
  totalMemoryMb: number;
}

export interface BenchmarkManifestSeeds {
  bootstrapSeed: number;
  samplingSeed: number;
  resamples: number;
}

export interface BenchmarkManifestAccounting {
  wallMs: number;
  ingestMs: number;
  enrichMs: number;
  queryMs: number;
  embedTexts: number;
  rerankCalls: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  providerErrors: number;
  skippedCases: number;
  failedCases: number;
}

export type ReproStepStatus = "passed" | "failed" | "timed_out" | "degraded" | "planned";

export interface ReproStepResult {
  id: string;
  label: string;
  argv: string[];
  origin: ReproOrigin;
  requiresLiveModels: boolean;
  status: ReproStepStatus;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  timeoutSec: number;
  warnings: string[];
}

export interface BenchmarkManifestV1 {
  schema: typeof BENCHMARK_MANIFEST_SCHEMA;
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile: ReproProfileId;
  status: ReproManifestStatus;
  canonicalEligible: boolean;
  datasets: BenchmarkManifestDataset[];
  models: BenchmarkManifestModels;
  flags: Record<string, BenchmarkFlagValue>;
  environment: BenchmarkManifestEnvironment;
  seeds: BenchmarkManifestSeeds;
  accounting: BenchmarkManifestAccounting;
  suites: SuiteResultReceipt[];
  warnings?: string[];
  steps?: ReproStepResult[];
  manifestSha256?: string;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalizeValue(entry));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

/** Canonical manifest digest: sorted keys, compact JSON, excluding manifestSha256. */
export function computeManifestSha256(manifest: Record<string, unknown>): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "manifestSha256") continue;
    rest[key] = value;
  }
  return createHash("sha256").update(JSON.stringify(canonicalizeValue(rest))).digest("hex");
}

function readCortexVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // fall through
  }
  return "unknown";
}

function currentRuntimeLabel(): string {
  const bun = (globalThis as { Bun?: { version?: string } }).Bun;
  if (bun?.version) return `bun ${bun.version}`;
  return `node ${process.version}`;
}

function inferProfileFromPlan(plan: readonly ReproPlanStep[]): ReproProfileId {
  const text = plan.map((step) => `${step.id} ${step.argv.join(" ")}`).join(" ");
  if (text.includes("external-bench")) return "external";
  if (text.includes("ops-scale-bench")) return "production";
  if (text.includes("--cache-off")) return "reproduce";
  return "smoke";
}

/* --------------------------------------------------------- execute profile */

export interface ExecuteReproOptions {
  profile?: ReproProfileId;
  outDir?: string;
  /** Alias for `outDir` (matches the CLI `--out` flag). */
  out?: string;
  cacheDir?: string;
  cwd?: string;
  env?: ReproEnv;
  home?: string;
  exec?: ReproExec;
  now?: () => Date;
  gitInfo?: { commit: string; dirty: boolean };
  preflight?: PreflightResult;
  suites?: readonly string[];
  datasets?: BenchmarkManifestDataset[];
  models?: ManifestModelsOverride;
  accounting?: Partial<BenchmarkManifestAccounting>;
  seeds?: Partial<BenchmarkManifestSeeds>;
  environment?: Partial<BenchmarkManifestEnvironment>;
  suiteReceipts?: SuiteResultReceipt[];
  write?: boolean;
  dryRun?: boolean;
  fixture?: boolean;
}

export interface ReproExecutionResult {
  profile: ReproProfileId;
  status: ReproManifestStatus;
  canonicalEligible: boolean;
  steps: ReproStepResult[];
  warnings: string[];
  manifest: BenchmarkManifestV1;
  manifestPath?: string;
  summaryPath?: string;
  outDir: string;
  exitCode: 0 | 1;
}

function parseEmbedderDim(env: ReproEnv): number {
  const raw = env.CORTEX_EMBEDDING_DIM?.trim();
  if (raw) {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.trunc(value);
  }
  return 256;
}

function toModelRoleReceipt(
  override: ManifestModelRoleOverride | undefined,
  fallback: string | null | undefined,
  alsoFallback?: string | null | undefined,
): ModelRoleReceipt {
  if (override !== undefined && override !== null && typeof override === "object") {
    const model = sanitizeModelLabel(override.model) ?? "none";
    const degraded = override.degraded === true;
    const receipt: ModelRoleReceipt = { model, degraded };
    if (typeof override.revision === "string" && override.revision.trim().length > 0) {
      receipt.revision = sanitizePublicText(override.revision.trim()).slice(0, 80);
    }
    if (
      degraded &&
      typeof override.degradedReason === "string" &&
      override.degradedReason.trim().length > 0
    ) {
      receipt.degradedReason = sanitizePublicText(override.degradedReason.trim()).slice(0, 160);
    }
    return receipt;
  }
  const raw = override !== undefined ? override : (fallback ?? alsoFallback ?? null);
  return {
    model: sanitizeModelLabel(raw) ?? "none",
    degraded: false,
  };
}

function buildManifestModels(
  env: ReproEnv,
  roles: ModelRoleMap,
  overrides: ManifestModelsOverride | undefined,
): BenchmarkManifestModels {
  const dim =
    overrides?.embedderDim !== undefined && Number.isFinite(overrides.embedderDim) && overrides.embedderDim > 0
      ? Math.trunc(overrides.embedderDim)
      : parseEmbedderDim(env);
  return {
    embedder: toModelRoleReceipt(overrides?.embedder, roles.embedder.model),
    embedderDim: dim,
    reranker: toModelRoleReceipt(overrides?.reranker, roles.reranker.model),
    ingestModel: toModelRoleReceipt(overrides?.ingestModel, roles.ingest.model),
    decomposerModel: toModelRoleReceipt(
      overrides?.decomposerModel,
      roles.decomposer.model,
      roles.ingest.model,
    ),
    readerModel: toModelRoleReceipt(overrides?.readerModel, roles.reader.model),
    judgeModel: toModelRoleReceipt(overrides?.judgeModel, roles.judge.model),
  };
}

function hasDegradedModelRole(models: BenchmarkManifestModels): boolean {
  return MANIFEST_MODEL_ROLE_NAMES.some((role) => models[role].degraded === true);
}

function buildManifestFlags(
  profile: ReproProfileId,
  options: ExecuteReproOptions,
): Record<string, BenchmarkFlagValue> {
  const suites = normalizeSuiteSelector(options.suites);
  return {
    queryPrefix: true,
    rerankPrefix: profile === "reproduce",
    noDecomposer: false,
    cacheOff: profile === "reproduce",
    ablation: null,
    mock: profile === "smoke",
    scale:
      profile === "smoke"
        ? "quick"
        : profile === "reproduce"
          ? "standard"
          : profile === "external"
            ? "external"
            : "synthetic-10k-60k-250k",
    suites: suites.length > 0 ? suites.join(",") : null,
    fixture: options.fixture === true,
  };
}

export const STEP_IDS_WITH_OUT_FLAG: ReadonlySet<string> = new Set([
  "tier-ladder",
  "live-benchmark",
  "ops-scale-bench",
  "external-bench",
]);

function publicPathLabel(target: string, cwd: string): string {
  if (isAbsolute(target)) {
    const rel = relative(resolve(cwd), resolve(target));
    if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
      return sanitizePublicText(rel.replaceAll("\\", "/"));
    }
    return sanitizePublicText(target);
  }
  return sanitizePublicText(target.replaceAll("\\", "/"));
}

function sanitizeArgvForManifest(argv: readonly string[], cwd: string): string[] {
  return argv.map((token) => {
    if (token.startsWith("--out=")) {
      return `--out=${publicPathLabel(token.slice("--out=".length), cwd)}`;
    }
    if (token.startsWith("--cache-dir=")) {
      return `--cache-dir=${publicPathLabel(token.slice("--cache-dir=".length), cwd)}`;
    }
    if (isAbsolute(token)) {
      return publicPathLabel(token, cwd);
    }
    return sanitizePublicText(token);
  });
}

function stepStatusToSuiteStatus(status: ReproStepStatus): SuiteStatus {
  if (status === "passed") return "complete";
  if (status === "degraded") return "degraded";
  if (status === "planned") return "skipped";
  return "failed";
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

interface ForwardedExternalReceipt {
  datasets: BenchmarkManifestDataset[];
  suites: SuiteResultReceipt[];
  accounting?: Partial<BenchmarkManifestAccounting>;
  canonicalEligible: boolean;
  status: ReproManifestStatus;
  warnings: string[];
  valid: boolean;
}

function childManifestVersion(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const stat = statSync(join(dir, "manifest.json"), { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}` : undefined;
}

function readForwardedExternalReceipt(
  stepOutDir: string | undefined,
  fixtureMode: boolean,
  argv: readonly string[],
  previousVersion: string | undefined,
): ForwardedExternalReceipt | undefined {
  const version = childManifestVersion(stepOutDir);
  if (!stepOutDir || !version || version === previousVersion) return undefined;
  const manifestPath = join(stepOutDir, "manifest.json");
  const verification = verifyManifestFile(manifestPath);
  if (!verification.ok || !isPlainObject(verification.manifest)) {
    return {
      datasets: [],
      suites: [],
      canonicalEligible: false,
      status: "partial",
      warnings: [
        `external-bench forwarded manifest invalid: ${sanitizePublicText(verification.errors.join(", ") || "invalid manifest")}`,
      ],
      valid: false,
    };
  }
  const manifest = verification.manifest;
  const flags = isPlainObject(manifest.flags) ? manifest.flags : {};
  const warnings: string[] = [];
  let valid = true;
  if (fixtureMode) {
    if (flags.fixture !== true) {
      warnings.push("fixture run received a forwarded manifest without flags.fixture=true");
      valid = false;
    }
    const entries = [
      ...(Array.isArray(manifest.datasets) ? manifest.datasets : []),
      ...(Array.isArray(manifest.suites) ? manifest.suites : []),
    ];
    if (
      entries.some(
        (entry) => !isPlainObject(entry) || entry.origin !== "cortex_authored",
      )
    ) {
      warnings.push(
        "fixture run forwarded external-origin receipts; fixture receipts must be cortex_authored",
      );
      valid = false;
    }
  } else if (flags.fixture === true) {
    warnings.push("live run received a forwarded fixture manifest (flags.fixture=true)");
    valid = false;
  }
  if (!valid) {
    return {
      datasets: [],
      suites: [],
      canonicalEligible: false,
      status: "partial",
      warnings,
      valid: false,
    };
  }
  const datasets = (Array.isArray(manifest.datasets) ? manifest.datasets : []).filter(
    (entry): entry is BenchmarkManifestDataset => isPlainObject(entry) && typeof entry.id === "string",
  );
  const suites = (Array.isArray(manifest.suites) ? manifest.suites : []).filter(
    (entry): entry is SuiteResultReceipt => isPlainObject(entry) && typeof entry.id === "string",
  );
  // The command, not the child manifest, determines the required set.
  const flag = argv.findIndex((arg) => arg === "--suites" || arg.startsWith("--suites="));
  const requested = flag < 0 ? "all" : argv[flag] === "--suites"
    ? argv[flag + 1] : argv[flag]?.slice("--suites=".length);
  const ids = requested === "all"
    ? BENCHMARK_REGISTRY.filter((entry) => entry.origin === "external").map((entry) => entry.id)
    : (requested ?? "").split(",").map((entry) => entry.trim());
  const expectedOrigin = fixtureMode ? "cortex_authored" : "external";
  if (manifest.profile !== "external" || !ids.length || !ids.every(Boolean) ||
      new Set(ids).size !== ids.length || suites.length !== ids.length ||
      ids.some((id) => {
        const key = fixtureMode ? `fixture.${id}` : id;
        const suite = suites.find((s) => s.id === key || (s.status === "skipped" && s.id === id));
        return !suite || suite.origin !== expectedOrigin || (suite.status !== "skipped" &&
          !datasets.some((dataset) => dataset.id === key && dataset.origin === expectedOrigin));
      })) {
    return { datasets: [], suites: [], canonicalEligible: false, status: "partial", valid: false,
      warnings: ["external-bench manifest does not account for the requested suites"] };
  }
  const status =
    typeof manifest.status === "string" && STATUS_SET.has(manifest.status)
      ? (manifest.status as ReproManifestStatus)
      : "partial";
  const accounting = isPlainObject(manifest.accounting)
    ? (manifest.accounting as unknown as Partial<BenchmarkManifestAccounting>)
    : undefined;
  if (status !== "complete") {
    warnings.push(`external-bench forwarded status: ${status}`);
  }
  if (manifest.canonicalEligible !== true && !fixtureMode) {
    warnings.push("external-bench forwarded manifest is not canonicalEligible");
  }
  return {
    datasets,
    suites,
    ...(accounting !== undefined ? { accounting } : {}),
    canonicalEligible: manifest.canonicalEligible === true,
    status,
    warnings,
    valid: true,
  };
}

function extractSuiteReceiptFromStep(
  step: ReproStepResult,
  outcome: ReproExecResult | undefined,
  stepOutDir: string | undefined,
): SuiteResultReceipt {
  const status = stepStatusToSuiteStatus(step.status);
  const makeReceipt = (n: number, primaryMetric: string, score: number): SuiteResultReceipt => ({
    id: step.id,
    origin: step.origin,
    n,
    primaryMetric,
    score: Number.isFinite(score) ? round4(score) : 0,
    ...(n < LOW_SAMPLE_N_THRESHOLD ? { lowSampleWarning: true } : {}),
    status,
  });

  const stdout = outcome?.stdout ?? "";

  if (step.id === "conformance" && stdout.length > 0) {
    const coreMatch = /\|\s*\*\*total\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|/u.exec(stdout);
    const msMatch = /(\d+)\/(\d+)\s+paired multi-scope checks/u.exec(stdout);
    if (coreMatch) {
      const corePassed = Number(coreMatch[1]);
      const coreTotal = Number(coreMatch[2]);
      const msPassed = msMatch ? Number(msMatch[1]) : 0;
      const msTotal = msMatch ? Number(msMatch[2]) : 0;
      const total = coreTotal + msTotal;
      const passed = corePassed + msPassed;
      if (Number.isInteger(total) && total > 0 && Number.isInteger(passed) && passed >= 0) {
        return makeReceipt(total, "pass_rate", passed / total);
      }
    }
  }

  if (step.id === "abstention-bench" && stdout.length > 0) {
    const queriesMatch = /Corpus:\s*(\d+)\s*queries/u.exec(stdout);
    const recallMatch = /-\s*answerable recall@5:\s*([\d.]+)%/u.exec(stdout);
    if (queriesMatch && recallMatch) {
      const n = Number(queriesMatch[1]);
      const pctValue = Number(recallMatch[1]);
      if (Number.isInteger(n) && n > 0 && Number.isFinite(pctValue)) {
        return makeReceipt(n, "answerable_recall5", pctValue / 100);
      }
    }
  }

  if (step.id === "tier-ladder" && stepOutDir) {
    const comparisonPath = join(stepOutDir, "tier-comparison.json");
    if (existsSync(comparisonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(comparisonPath, "utf8")) as {
          suites?: Array<{ queries?: number }>;
          tiers?: Array<{
            tier?: string;
            macroComposite?: number;
            queryLatency?: { count?: number };
          }>;
        };
        const tiers = Array.isArray(parsed.tiers) ? parsed.tiers : [];
        const headlineTier = tiers.find((t) => t.tier === "D") ?? tiers.at(-1);
        const queryCountFromLatency = headlineTier?.queryLatency?.count;
        const queryCountFromSuites = Array.isArray(parsed.suites)
          ? parsed.suites.reduce(
              (sum, entry) => sum + (typeof entry.queries === "number" && Number.isInteger(entry.queries) ? entry.queries : 0),
              0,
            )
          : 0;
        const n =
          typeof queryCountFromLatency === "number" && Number.isInteger(queryCountFromLatency) && queryCountFromLatency > 0
            ? queryCountFromLatency
            : queryCountFromSuites;
        const score = headlineTier?.macroComposite;
        if (n > 0 && typeof score === "number" && Number.isFinite(score)) {
          return makeReceipt(n, "macro_composite", score);
        }
      } catch {
        // fall through to generic step receipt
      }
    }
  }

  if (step.id === "live-benchmark" && stepOutDir) {
    for (const filename of ["live-4model-report.json", "benchmark-report.json"]) {
      const reportPath = join(stepOutDir, filename);
      if (!existsSync(reportPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as {
          arms?: Array<{ total?: number; passRate?: number }>;
        };
        const headlineArm = Array.isArray(parsed.arms) ? parsed.arms.at(-1) : undefined;
        if (
          headlineArm &&
          typeof headlineArm.total === "number" &&
          Number.isInteger(headlineArm.total) &&
          headlineArm.total > 0 &&
          typeof headlineArm.passRate === "number" &&
          Number.isFinite(headlineArm.passRate)
        ) {
          return makeReceipt(headlineArm.total, "pass_rate", headlineArm.passRate);
        }
      } catch {
        // fall through to generic step receipt
      }
    }
  }

  return makeReceipt(1, "step_pass_rate", step.status === "passed" ? 1 : 0);
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function formatRoleLabel(role: ModelRoleReceipt): string {
  const base = role.model || "none";
  return role.degraded ? `${base} (degraded)` : base;
}

export function renderReproSummaryMarkdown(
  manifest: BenchmarkManifestV1,
  steps: readonly ReproStepResult[],
  warnings: readonly string[],
  outDir: string,
): string {
  const lines: string[] = [];
  const def = REPRO_PROFILES[manifest.profile];
  lines.push(`# Cortex benchmark reproduction — ${manifest.profile}`);
  lines.push("");
  lines.push(`- **Profile:** \`${manifest.profile}\` — ${def.label}`);
  lines.push(`- **Target:** ${def.targetLabel}`);
  lines.push(`- **Status:** \`${manifest.status}\``);
  lines.push(`- **Canonical eligible:** \`${manifest.canonicalEligible}\``);
  lines.push(`- **Executed at:** ${manifest.executedAt}`);
  lines.push(`- **Git commit:** \`${manifest.gitCommit}\` (dirty: \`${manifest.gitDirty}\`)`);
  lines.push(`- **Cortex version:** \`${manifest.cortexVersion}\``);
  lines.push(`- **Manifest SHA-256:** \`${manifest.manifestSha256 ?? "—"}\``);
  lines.push(`- **Output:** \`${sanitizePublicText(outDir)}\``);
  lines.push("");
  lines.push(`> ${def.runtimeNote}`);
  lines.push("");
  if (warnings.length > 0) {
    lines.push("## Warnings");
    lines.push("");
    for (const warning of warnings) lines.push(`- ${sanitizePublicText(warning)}`);
    lines.push("");
  }
  lines.push("## Steps");
  lines.push("");
  lines.push("| Step | Origin | Status | Exit | Duration | Timeout | Live | Command |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | --- | --- |");
  for (const step of steps) {
    lines.push(
      `| ${escapeMarkdownCell(step.id)} | ${step.origin} | ${step.status} | ` +
        `${step.exitCode === null ? "—" : String(step.exitCode)} | ` +
        `${Math.round(step.durationMs)} ms | ${step.timeoutSec} s | ` +
        `${step.requiresLiveModels ? "yes" : "no"} | ` +
        `\`${escapeMarkdownCell(sanitizePublicText(step.argv.join(" ")))}\` |`,
    );
  }
  lines.push("");
  lines.push("## Suites");
  lines.push("");
  lines.push("| Suite | Origin | n | Primary Metric | Score | Status |");
  lines.push("| --- | --- | ---: | --- | ---: | --- |");
  for (const suite of manifest.suites) {
    lines.push(
      `| ${escapeMarkdownCell(suite.id)} | ${suite.origin} | ${suite.n} | ` +
        `${escapeMarkdownCell(suite.primaryMetric)} | ${suite.score} | ${suite.status} |`,
    );
  }
  lines.push("");
  lines.push("## Environment");
  lines.push("");
  lines.push(
    `- runtime: ${manifest.environment.runtime} · os: ${manifest.environment.os} ${manifest.environment.arch} · ` +
      `cpu: ${manifest.environment.cpuCount} · memory: ${manifest.environment.totalMemoryMb} MB`,
  );
  lines.push(
    `- models: embedder=\`${formatRoleLabel(manifest.models.embedder)}\` (dim ${manifest.models.embedderDim}) · ` +
      `reranker=\`${formatRoleLabel(manifest.models.reranker)}\` · ingest=\`${formatRoleLabel(manifest.models.ingestModel)}\` · ` +
      `decomposer=\`${formatRoleLabel(manifest.models.decomposerModel)}\` · reader=\`${formatRoleLabel(manifest.models.readerModel)}\` · ` +
      `judge=\`${formatRoleLabel(manifest.models.judgeModel)}\``,
  );
  lines.push(`- seeds: bootstrap=${manifest.seeds.bootstrapSeed}, sampling=${manifest.seeds.samplingSeed}, resamples=${manifest.seeds.resamples}`);
  lines.push(`- accounting: wall=${manifest.accounting.wallMs} ms, failedCases=${manifest.accounting.failedCases}, providerErrors=${manifest.accounting.providerErrors}`);
  lines.push("");
  lines.push("Public-safe summary: no URLs, IPs, secrets or private paths are recorded.");
  lines.push("");
  return lines.join("\n");
}

export async function executeReproPlan(
  plan: readonly ReproPlanStep[],
  options: ExecuteReproOptions = {},
): Promise<ReproExecutionResult> {
  const profile = options.profile ?? inferProfileFromPlan(plan);
  if (!PROFILE_SET.has(profile)) throw new Error(`unknown profile "${String(profile)}"`);
  const def = REPRO_PROFILES[profile];
  const cwd = options.cwd ?? process.cwd();
  const env = (options.env ?? process.env) as NodeJS.ProcessEnv;
  const home = options.home ?? os.homedir();
  const now = options.now ?? (() => new Date());
  const startedAt = Date.now();
  const phases = { ingestMs: 0, enrichMs: 0, queryMs: 0 };
  const executedAt = now().toISOString();
  const outDir = resolve(
    cwd,
    options.outDir ?? options.out ?? join(".cortex", "runs", `repro-${profile}`),
  );
  const exec = options.exec ?? spawnReproExecutor;
  const dryRun = options.dryRun === true;
  const fixtureMode = options.fixture === true;

  // Probe git cleanliness BEFORE running any step so `gitDirty` reflects the
  // checkout under reproduction rather than any scratch artifact created during
  // the run.
  const git: { commit: string; dirty: boolean } =
    options.gitInfo ??
    (options.preflight
      ? { commit: options.preflight.git.commit, dirty: options.preflight.git.dirty }
      : (() => {
          const probed = probeGitInfo(cwd);
          return { commit: probed.commit, dirty: probed.dirty };
        })());

  const gaps = def.enforcePrerequisites && !fixtureMode
    ? evaluateProfileRequirements(profile, {
        env: options.env ?? process.env,
        ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
        home,
      })
    : undefined;
  const profileWarnings = gaps?.warnings ?? [];

  const steps: ReproStepResult[] = [];
  const suites: SuiteResultReceipt[] = [];
  const allWarnings: string[] = [...profileWarnings];
  let providerErrors = options.accounting?.providerErrors ?? 0;
  let forwardedDatasets: BenchmarkManifestDataset[] | undefined;
  let forwardedSuites: SuiteResultReceipt[] | undefined;
  let forwardedAccounting: Partial<BenchmarkManifestAccounting> | undefined;
  let forwardedCanonical: boolean | undefined;

  for (const step of plan) {
    const prereqWarnings: string[] = [];
    if (def.enforcePrerequisites && gaps) {
      if (step.requiresLiveModels) prereqWarnings.push(...gaps.envWarnings);
      if (profile === "reproduce" && step.id === "tier-ladder") {
        prereqWarnings.push(...gaps.cacheWarnings);
      }
    }

    const hasExplicitOutFlag = step.argv.some((token) => token === "--out" || token.startsWith("--out="));
    const stepOutDir =
      !dryRun && options.write !== false && STEP_IDS_WITH_OUT_FLAG.has(step.id) && !hasExplicitOutFlag
        ? join(outDir, "steps", step.id)
        : undefined;
    const stepArgvWithFixture =
      fixtureMode && step.id === "external-bench" && !step.argv.includes("--fixture")
        ? [...step.argv, "--fixture"]
        : [...step.argv];
    const execArgv = stepOutDir ? [...stepArgvWithFixture, "--out", stepOutDir] : stepArgvWithFixture;
    const recordedArgv = sanitizeArgvForManifest(execArgv, cwd);

    if (dryRun) {
      const plannedWarnings = prereqWarnings.map((warning) => sanitizePublicText(warning));
      const plannedStep: ReproStepResult = {
        id: step.id,
        label: step.label,
        argv: recordedArgv,
        origin: step.origin,
        requiresLiveModels: step.requiresLiveModels,
        status: "planned",
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        timeoutSec: step.timeoutSec,
        warnings: plannedWarnings,
      };
      steps.push(plannedStep);
      suites.push(extractSuiteReceiptFromStep(plannedStep, undefined, undefined));
      for (const warning of plannedWarnings) allWarnings.push(warning);
      continue;
    }

    if (stepOutDir) {
      mkdirSync(stepOutDir, { recursive: true });
    }

    const request: ReproExecRequest = {
      id: step.id,
      label: step.label,
      argv: execArgv,
      cwd,
      env,
      timeoutSec: step.timeoutSec,
      outDir,
      ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    };
    const previousVersion = step.id === "external-bench" ? childManifestVersion(stepOutDir) : undefined;
    const stepStarted = Date.now();
    const outcome = await runWithTimeout(step, exec, request);
    const durationMs =
      outcome.durationMs !== undefined && Number.isFinite(outcome.durationMs)
        ? Math.max(0, Math.round(outcome.durationMs))
        : Math.max(0, Date.now() - stepStarted);
    const execWarnings = (outcome.warnings ?? []).map((warning) => sanitizePublicText(warning));
    const stepWarnings = [...new Set([...prereqWarnings, ...execWarnings].map(sanitizePublicText))];
    if (outcome.providerErrors !== undefined && Number.isFinite(outcome.providerErrors)) {
      providerErrors += Math.max(0, Math.trunc(outcome.providerErrors));
    }

    const timedOut = outcome.timedOut === true;
    const rawExit = outcome.exitCode;
    const exitCode = timedOut ? null : rawExit === undefined ? 0 : rawExit;
    let forwardFailed = false;
    if (step.id === "external-bench") {
      const forwarded = readForwardedExternalReceipt(stepOutDir, fixtureMode, execArgv, previousVersion);
      if (!forwarded) {
        forwardFailed = true;
        stepWarnings.push("external-bench did not write a new manifest");
      } else {
        for (const warning of forwarded.warnings) {
          if (!stepWarnings.includes(warning)) stepWarnings.push(warning);
        }
        if (!forwarded.valid) {
          forwardFailed = true;
        } else {
          if (forwarded.datasets.length > 0) forwardedDatasets = forwarded.datasets;
          if (forwarded.suites.length > 0) forwardedSuites = forwarded.suites;
          if (forwarded.accounting) forwardedAccounting = forwarded.accounting;
          if (fixtureMode) {
            forwardedCanonical = false;
          } else {
            forwardedCanonical = forwarded.canonicalEligible;
          }
          if (forwarded.accounting?.providerErrors !== undefined && Number.isFinite(forwarded.accounting.providerErrors)) {
            providerErrors += Math.max(0, Math.trunc(forwarded.accounting.providerErrors));
          }
        }
      }
    }
    let status: ReproStepStatus;
    if (timedOut || exitCode === null) {
      status = "timed_out";
    } else if (exitCode !== 0 || forwardFailed) {
      status = "failed";
    } else if (stepWarnings.length > 0 || outcome.degraded === true) {
      status = "degraded";
    } else {
      status = "passed";
    }

    const stepResult: ReproStepResult = {
      id: step.id,
      label: step.label,
      argv: recordedArgv,
      origin: step.origin,
      requiresLiveModels: step.requiresLiveModels,
      status,
      exitCode,
      timedOut,
      durationMs,
      timeoutSec: step.timeoutSec,
      warnings: stepWarnings,
    };
    steps.push(stepResult);
    if (step.id !== "external-bench") suites.push(extractSuiteReceiptFromStep(stepResult, outcome, stepOutDir));
    for (const warning of stepWarnings) allWarnings.push(warning);
  }

  if (fixtureMode) {
    allWarnings.push("fixture mode: cortex-authored local inputs (canonicalEligible=false)");
  }
  const total = steps.length;
  const hardFailures = steps.filter((step) => step.status === "failed" || step.status === "timed_out");
  let status: ReproManifestStatus;
  if (dryRun) {
    status = profileWarnings.length > 0 || fixtureMode ? "degraded" : "complete";
  } else if (total === 0 || hardFailures.length === total) {
    status = "failed";
  } else if (hardFailures.length > 0) {
    status = "partial";
  } else if (allWarnings.length > 0 || steps.some((step) => step.status === "degraded")) {
    status = "degraded";
  } else {
    status = "complete";
  }

  const roles = readModelRoles(options.env ?? process.env);
  const models = buildManifestModels(options.env ?? process.env, roles, options.models);
  const requireForwarding = profile === "external" && !dryRun;
  const finalSuites = requireForwarding ? forwardedSuites ?? [] : options.suiteReceipts ?? suites;
  const finalDatasets = requireForwarding ? forwardedDatasets ?? [] : options.datasets ?? [];
  const hardwareDefaults = defaultHardwareProbe();
  const hardwareOverride = options.preflight?.hardware;
  const environment: BenchmarkManifestEnvironment = {
    runtime: options.environment?.runtime ?? currentRuntimeLabel(),
    os: options.environment?.os ?? hardwareOverride?.os ?? hardwareDefaults.os,
    arch: options.environment?.arch ?? hardwareOverride?.arch ?? hardwareDefaults.arch,
    cpuCount:
      options.environment?.cpuCount ?? hardwareOverride?.cpuCount ?? hardwareDefaults.cpuCount,
    totalMemoryMb:
      options.environment?.totalMemoryMb ??
      hardwareOverride?.totalMemoryMb ??
      hardwareDefaults.totalMemoryMb,
  };
  const seeds: BenchmarkManifestSeeds = {
    bootstrapSeed: options.seeds?.bootstrapSeed ?? 42,
    samplingSeed: options.seeds?.samplingSeed ?? 42,
    resamples: options.seeds?.resamples ?? 2000,
  };
  const wallMs = Math.max(0, Date.now() - startedAt);
  const accountingOverrides = options.accounting ?? {};
  const forwardedAcc = forwardedAccounting;
  const accounting: BenchmarkManifestAccounting = {
    wallMs: accountingOverrides.wallMs ?? Math.max(wallMs, forwardedAcc?.wallMs ?? 0),
    ingestMs: accountingOverrides.ingestMs ?? phases.ingestMs + (forwardedAcc?.ingestMs ?? 0),
    enrichMs: accountingOverrides.enrichMs ?? phases.enrichMs + (forwardedAcc?.enrichMs ?? 0),
    queryMs: accountingOverrides.queryMs ?? phases.queryMs + (forwardedAcc?.queryMs ?? 0),
    embedTexts: accountingOverrides.embedTexts ?? forwardedAcc?.embedTexts ?? 0,
    rerankCalls: accountingOverrides.rerankCalls ?? forwardedAcc?.rerankCalls ?? 0,
    llmCalls: accountingOverrides.llmCalls ?? forwardedAcc?.llmCalls ?? 0,
    inputTokens: accountingOverrides.inputTokens ?? forwardedAcc?.inputTokens ?? 0,
    outputTokens: accountingOverrides.outputTokens ?? forwardedAcc?.outputTokens ?? 0,
    providerErrors: accountingOverrides.providerErrors ?? providerErrors,
    skippedCases: accountingOverrides.skippedCases ?? forwardedAcc?.skippedCases ?? 0,
    failedCases: accountingOverrides.failedCases ?? Math.max(hardFailures.length, forwardedAcc?.failedCases ?? 0),
  };

  const uniqueWarnings = [...new Set(allWarnings.map((warning) => sanitizePublicText(warning)))];
  const canonicalEligible =
    def.canonicalCapable &&
    !fixtureMode &&
    status === "complete" &&
    !git.dirty &&
    uniqueWarnings.length === 0 &&
    accounting.providerErrors === 0 &&
    steps.length > 0 &&
    finalSuites.length > 0 &&
    finalSuites.every((suite) => suite.status === "complete") &&
    !hasDegradedModelRole(models) &&
    !steps.some((step) => step.status === "degraded") &&
    (profile !== "external" || forwardedCanonical === true);

  const manifestBase: BenchmarkManifestV1 = {
    schema: BENCHMARK_MANIFEST_SCHEMA,
    gitCommit: git.commit,
    gitDirty: git.dirty,
    cortexVersion: readCortexVersion(),
    executedAt,
    profile,
    status,
    canonicalEligible,
    datasets: finalDatasets,
    models,
    flags: buildManifestFlags(profile, options),
    environment,
    seeds,
    accounting,
    suites: finalSuites,
    warnings: uniqueWarnings,
    steps,
  };
  const manifest: BenchmarkManifestV1 = {
    ...manifestBase,
    manifestSha256: computeManifestSha256(manifestBase as unknown as Record<string, unknown>),
  };

  let manifestPath: string | undefined;
  let summaryPath: string | undefined;
  if (!dryRun && options.write !== false) {
    mkdirSync(outDir, { recursive: true });
    manifestPath = join(outDir, "manifest.json");
    summaryPath = join(outDir, "summary.md");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    writeFileSync(
      summaryPath,
      renderReproSummaryMarkdown(manifest, steps, uniqueWarnings, publicPathLabel(outDir, cwd)),
      "utf8",
    );
  }

  return {
    profile,
    status,
    canonicalEligible,
    steps,
    warnings: uniqueWarnings,
    manifest,
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    ...(summaryPath !== undefined ? { summaryPath } : {}),
    outDir,
    exitCode: status === "complete" || status === "degraded" ? 0 : 1,
  };
}

/* ------------------------------------------------------- manifest verifier */

export interface ManifestCheck {
  id: string;
  passed: boolean;
  detail?: string;
}

export interface ManifestVerificationResult {
  path: string;
  ok: boolean;
  valid: boolean;
  exitCode: 0 | 1;
  checks: ManifestCheck[];
  errors: string[];
  warnings: string[];
  leaks: PublicLeak[];
  manifest?: unknown;
}

function isValidUtcIso(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const year = new Date(parsed).getUTCFullYear();
  return year >= 2020;
}

const REQUIRED_MODEL_KEYS = [
  "embedder",
  "embedderDim",
  "reranker",
  "ingestModel",
  "decomposerModel",
  "readerModel",
  "judgeModel",
] as const;
const REQUIRED_ENV_KEYS = ["runtime", "os", "arch", "cpuCount", "totalMemoryMb"] as const;
const REQUIRED_SEED_KEYS = ["bootstrapSeed", "samplingSeed", "resamples"] as const;
const REQUIRED_ACCOUNTING_KEYS = [
  "wallMs",
  "ingestMs",
  "enrichMs",
  "queryMs",
  "embedTexts",
  "rerankCalls",
  "llmCalls",
  "inputTokens",
  "outputTokens",
  "providerErrors",
  "skippedCases",
  "failedCases",
] as const;
const REQUIRED_DATASET_KEYS = [
  "id",
  "origin",
  "upstreamRef",
  "license",
  "accessStatus",
  "contentSha256",
  "splitHash",
  "splitRule",
  "nDocuments",
  "nQueries",
] as const;

function validateManifestStructure(manifest: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const requireString = (key: string, allowEmpty = false): void => {
    const value = manifest[key];
    if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
      errors.push(`invalid_field:${key}`);
    }
  };
  const requireBoolean = (key: string): void => {
    if (typeof manifest[key] !== "boolean") errors.push(`invalid_field:${key}`);
  };
  const requirePlainObject = (key: string): Record<string, unknown> | undefined => {
    const value = manifest[key];
    if (!isPlainObject(value)) {
      errors.push(`invalid_field:${key}`);
      return undefined;
    }
    return value;
  };

  if (manifest.schema !== BENCHMARK_MANIFEST_SCHEMA) errors.push("schema_mismatch");
  requireString("gitCommit");
  requireBoolean("gitDirty");
  requireString("cortexVersion");
  if (!isValidUtcIso(manifest.executedAt)) errors.push("invalid_field:executedAt");
  if (typeof manifest.profile !== "string" || !PROFILE_SET.has(manifest.profile)) {
    errors.push("invalid_field:profile");
  }
  if (typeof manifest.status !== "string" || !STATUS_SET.has(manifest.status)) {
    errors.push("invalid_field:status");
  }
  requireBoolean("canonicalEligible");

  if (!Array.isArray(manifest.datasets)) {
    errors.push("invalid_field:datasets");
  } else {
    manifest.datasets.forEach((entry: unknown, index: number) => {
      if (!isPlainObject(entry)) {
        errors.push(`invalid_field:datasets[${index}]`);
        return;
      }
      for (const key of REQUIRED_DATASET_KEYS) {
        if (!(key in entry)) errors.push(`missing_field:datasets[${index}].${key}`);
      }
      if (entry.origin !== undefined && entry.origin !== "external" && entry.origin !== "cortex_authored") {
        errors.push(`invalid_field:datasets[${index}].origin`);
      }
      if (entry.id !== undefined && typeof entry.id !== "string") {
        errors.push(`invalid_field:datasets[${index}].id`);
      }
    });
  }

  const models = requirePlainObject("models");
  if (models) {
    for (const key of REQUIRED_MODEL_KEYS) {
      if (!(key in models)) errors.push(`missing_field:models.${key}`);
      else if (key === "embedderDim") {
        if (
          typeof models[key] !== "number" ||
          !Number.isInteger(models[key] as number) ||
          (models[key] as number) < 0
        ) {
          errors.push("invalid_field:models.embedderDim");
        }
      } else {
        const roleRec = models[key];
        if (
          !isPlainObject(roleRec) ||
          typeof roleRec.model !== "string" ||
          roleRec.model.trim().length === 0
        ) {
          errors.push(`invalid_field:models.${key}`);
        }
      }
    }
  }

  requirePlainObject("flags");

  if (!Array.isArray(manifest.suites)) {
    errors.push(
      "suites" in manifest ? "invalid_field:suites" : "missing_field:suites",
    );
  } else {
    const seenSuiteIds = new Set<string>();
    manifest.suites.forEach((entry: unknown, index: number) => {
      if (!isPlainObject(entry)) {
        errors.push(`invalid_field:suites[${index}]`);
        return;
      }
      if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
        errors.push(`invalid_field:suites[${index}].id`);
      } else {
        if (seenSuiteIds.has(entry.id)) {
          errors.push(`duplicate_suite_id:${entry.id}`);
        }
        seenSuiteIds.add(entry.id);
      }
      if (entry.origin !== "external" && entry.origin !== "cortex_authored") {
        errors.push(`invalid_field:suites[${index}].origin`);
      }
      if (
        typeof entry.n !== "number" ||
        !Number.isInteger(entry.n) ||
        entry.n < 0
      ) {
        errors.push(`invalid_field:suites[${index}].n`);
      } else if (entry.n < LOW_SAMPLE_N_THRESHOLD && entry.lowSampleWarning !== true) {
        errors.push(`invalid_field:suites[${index}].lowSampleWarning`);
      }
      if (typeof entry.primaryMetric !== "string" || entry.primaryMetric.trim().length === 0) {
        errors.push(`invalid_field:suites[${index}].primaryMetric`);
      }
      if (typeof entry.score !== "number" || !Number.isFinite(entry.score)) {
        errors.push(`invalid_field:suites[${index}].score`);
      }
      if (
        entry.status !== "complete" &&
        entry.status !== "partial" &&
        entry.status !== "degraded" &&
        entry.status !== "failed" &&
        entry.status !== "skipped"
      ) {
        errors.push(`invalid_field:suites[${index}].status`);
      }
    });
  }

  const environment = requirePlainObject("environment");
  if (environment) {
    for (const key of REQUIRED_ENV_KEYS) {
      if (!(key in environment)) errors.push(`missing_field:environment.${key}`);
    }
    for (const key of ["runtime", "os", "arch"] as const) {
      if (typeof environment[key] !== "string" || (environment[key] as string).length === 0) {
        errors.push(`invalid_field:environment.${key}`);
      }
    }
    for (const key of ["cpuCount", "totalMemoryMb"] as const) {
      if (typeof environment[key] !== "number" || !Number.isFinite(environment[key] as number)) {
        errors.push(`invalid_field:environment.${key}`);
      }
    }
  }

  const seeds = requirePlainObject("seeds");
  if (seeds) {
    for (const key of REQUIRED_SEED_KEYS) {
      if (!(key in seeds)) errors.push(`missing_field:seeds.${key}`);
      else if (typeof seeds[key] !== "number" || !Number.isFinite(seeds[key] as number)) {
        errors.push(`invalid_field:seeds.${key}`);
      }
    }
  }

  const accounting = requirePlainObject("accounting");
  if (accounting) {
    for (const key of REQUIRED_ACCOUNTING_KEYS) {
      if (!(key in accounting)) errors.push(`missing_field:accounting.${key}`);
      else if (typeof accounting[key] !== "number" || !Number.isFinite(accounting[key] as number)) {
        errors.push(`invalid_field:accounting.${key}`);
      }
    }
  }

  for (const key of [
    "gitCommit",
    "gitDirty",
    "cortexVersion",
    "executedAt",
    "profile",
    "status",
    "canonicalEligible",
    "datasets",
    "models",
    "flags",
    "environment",
    "seeds",
    "accounting",
    "suites",
  ]) {
    if (!(key in manifest)) errors.push(`missing_field:${key}`);
  }

  return [...new Set(errors)];
}

/**
 * Verify a `cortex/benchmark-manifest@1` JSON file. Returns exit-code friendly
 * structured checks (0 valid, 1 invalid). Checks JSON structure, schema,
 * manifestSha256 when present, canonical-eligibility consistency and a leak
 * scan for secrets, IPs, private hosts and private paths.
 */
export function verifyManifestFile(path: string): ManifestVerificationResult {
  const checks: ManifestCheck[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const leaks: PublicLeak[] = [];
  const base = (): ManifestVerificationResult => {
    const ok = errors.length === 0;
    return {
      path,
      ok,
      valid: ok,
      exitCode: ok ? 0 : 1,
      checks,
      errors,
      warnings,
      leaks,
    };
  };

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "read_error")
        : "read_error";
    errors.push(`unreadable_manifest:${sanitizePublicText(code)}`);
    checks.push({ id: "read", passed: false, detail: "file unreadable" });
    return base();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    errors.push("invalid_json");
    checks.push({ id: "json", passed: false, detail: "invalid JSON" });
    return base();
  }
  checks.push({ id: "json", passed: true, detail: "valid JSON" });

  if (!isPlainObject(parsed)) {
    errors.push("manifest_not_object");
    checks.push({ id: "structure", passed: false, detail: "root must be a JSON object" });
    return { ...base(), manifest: parsed };
  }

  const schemaOk = parsed.schema === BENCHMARK_MANIFEST_SCHEMA;
  if (!schemaOk) errors.push("schema_mismatch");
  checks.push({
    id: "schema",
    passed: schemaOk,
    detail: schemaOk ? BENCHMARK_MANIFEST_SCHEMA : "expected cortex/benchmark-manifest@1",
  });

  const structureErrors = validateManifestStructure(parsed);
  for (const error of structureErrors) errors.push(error);
  checks.push({
    id: "structure",
    passed: structureErrors.length === 0,
    ...(structureErrors.length > 0 ? { detail: structureErrors.join(", ") } : {}),
  });

  const hashPresent = Object.prototype.hasOwnProperty.call(parsed, "manifestSha256");
  if (hashPresent) {
    const supplied = parsed.manifestSha256;
    if (typeof supplied !== "string" || !/^[0-9a-f]{64}$/iu.test(supplied)) {
      errors.push("invalid_manifest_sha256");
      checks.push({ id: "manifest_sha256", passed: false, detail: "not a 64-hex digest" });
    } else {
      const computed = computeManifestSha256(parsed);
      const matches = computed.toLowerCase() === supplied.toLowerCase();
      if (!matches) errors.push("manifest_sha256_mismatch");
      checks.push({
        id: "manifest_sha256",
        passed: matches,
        detail: matches ? "digest matches canonical content" : "digest mismatch",
      });
    }
  } else {
    checks.push({ id: "manifest_sha256", passed: true, detail: "manifestSha256 absent (optional)" });
  }

  const consistencyErrors: string[] = [];
  if (parsed.profile === "smoke" && parsed.canonicalEligible === true) {
    consistencyErrors.push("canonical_eligible_true_for_smoke_profile");
  }
  if (parsed.gitDirty === true && parsed.canonicalEligible === true) {
    consistencyErrors.push("canonical_eligible_true_while_git_dirty");
  }
  if (
    isPlainObject(parsed.accounting) &&
    typeof parsed.accounting.providerErrors === "number" &&
    parsed.accounting.providerErrors > 0 &&
    parsed.canonicalEligible === true
  ) {
    consistencyErrors.push("canonical_eligible_true_with_provider_errors");
  }
  if (typeof parsed.status === "string" && parsed.status !== "complete" && parsed.canonicalEligible === true) {
    consistencyErrors.push("canonical_eligible_true_for_non_complete_status");
  }
  if (
    isPlainObject(parsed.flags) &&
    parsed.flags.fixture === true &&
    parsed.canonicalEligible === true
  ) {
    consistencyErrors.push("canonical_eligible_true_for_fixture");
  }
  for (const error of consistencyErrors) errors.push(error);
  checks.push({
    id: "canonical_consistency",
    passed: consistencyErrors.length === 0,
    ...(consistencyErrors.length > 0 ? { detail: consistencyErrors.join(", ") } : {}),
  });

  const foundLeaks = scanManifestLeaks(parsed);
  leaks.push(...foundLeaks);
  for (const leak of foundLeaks) {
    errors.push(`leak:${leak.class}@${leak.path}`);
  }
  checks.push({
    id: "leak_scan",
    passed: foundLeaks.length === 0,
    detail:
      foundLeaks.length === 0
        ? "no secrets, IPs, private hosts or private paths"
        : [...new Set(foundLeaks.map((leak) => `${leak.class}@${leak.path}`))].join(", "),
  });

  // Cross-check against the canonical manifest validator (`manifest.ts`) so
  // `repro-runner.ts verify` and `verify-submission.ts` cannot disagree on the
  // `cortex/benchmark-manifest@1` schema.
  const manifestForCanonicalCheck = hashPresent
    ? parsed
    : { ...parsed, manifestSha256: computeManifestSha256(parsed) };
  const canonicalResult = verifyBenchmarkManifest(manifestForCanonicalCheck);
  for (const warning of canonicalResult.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  if (!canonicalResult.ok) {
    for (const error of canonicalResult.errors) {
      if (!errors.includes(error)) errors.push(error);
    }
  }
  checks.push({
    id: "canonical_manifest_schema",
    passed: canonicalResult.ok,
    ...(canonicalResult.ok ? {} : { detail: canonicalResult.errors.join("; ") }),
  });

  return { ...base(), manifest: parsed };
}

/* ------------------------------------------------------------- CLI driver */

export interface ReproCliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  exec?: ReproExec;
  env?: ReproEnv;
  cwd?: string;
}

function formatPlanText(profile: ReproProfileId, plan: readonly ReproPlanStep[]): string {
  const def = REPRO_PROFILES[profile];
  const lines = [
    `Cortex benchmark plan — profile=${profile} (${def.targetLabel})`,
    ...plan.map(
      (step, index) =>
        `${index + 1}. [${step.id}] ${step.label}\n   origin=${step.origin} live=${step.requiresLiveModels} timeout=${step.timeoutSec}s\n   $ ${step.argv.join(" ")}`,
    ),
    `note: ${def.runtimeNote}`,
  ];
  return lines.join("\n");
}

function formatPreflightText(result: PreflightResult): string {
  const lines = [
    `Cortex preflight — profile=${result.profile} (${result.profileLabel})`,
    `ok=${result.ok} canonicalReady=${result.canonicalReady}`,
    `runtime: ${(Object.keys(result.runtime) as RuntimeName[])
      .map((name) => {
        const entry = result.runtime[name];
        return `${name}=${entry.available ? entry.version ?? "available" : "missing"}`;
      })
      .join(" · ")}`,
    `hardware: ${result.hardware.os}/${result.hardware.arch} · cpu=${result.hardware.cpuCount} · mem=${result.hardware.totalMemoryMb} MB`,
    `cache: ${result.cache.exists ? "present" : "missing"} · complete=${result.cache.complete}` +
      `${result.cache.missing.length > 0 ? ` · missing=${result.cache.missing.join(",")}` : ""}`,
    `git: ${result.git.commit} (dirty=${result.git.dirty})`,
    `model roles configured: ${result.models.configuredRoles.length > 0 ? result.models.configuredRoles.join(", ") : "none"}`,
  ];
  for (const warning of result.warnings) lines.push(`warn: ${warning.code}: ${warning.message}`);
  for (const error of result.errors) lines.push(`error: ${error.code}: ${error.message}`);
  return lines.join("\n");
}

export async function runReproCli(
  argv: readonly string[] = process.argv.slice(2),
  io: ReproCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  let parsed: ReproCliOptions;
  try {
    parsed = parseReproCliArgs(argv);
    if (
      parsed.command === "run" &&
      parsed.profile === "external" &&
      parsed.suites !== undefined
    ) {
      if (parsed.suites.includes("all") && parsed.suites.length > 1) {
        throw new Error("'all' must be the only value of --suites");
      }
      for (const suiteId of parsed.suites) {
        if (suiteId === "all") continue;
        const entry = getBenchmarkEntry(suiteId);
        if (entry === undefined) {
          throw new Error(`unknown external suite selector "${suiteId}"`);
        }
        if (entry.origin !== "external") {
          throw new Error(
            `suite selector "${suiteId}" is not an external benchmark (origin=${entry.origin})`,
          );
        }
      }
    }
  } catch (error) {
    err(`error: ${error instanceof Error ? error.message : String(error)}`);
    err(reproUsageText());
    return 2;
  }

  if (parsed.command === "help") {
    out(reproUsageText());
    return 0;
  }

  if (parsed.command === "preflight") {
    const result = runPreflight({
      profile: parsed.profile,
      ...(parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.cwd !== undefined ? { cwd: io.cwd } : {}),
    });
    out(parsed.json ? JSON.stringify(result, null, 2) : formatPreflightText(result));
    return result.ok ? 0 : 1;
  }

  if (parsed.command === "verify") {
    const result = verifyManifestFile(parsed.manifestPath);
    if (parsed.json) {
      out(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      out(`manifest OK: ${parsed.manifestPath}`);
      for (const check of result.checks) out(`  ✓ ${check.id}${check.detail ? ` — ${check.detail}` : ""}`);
    } else {
      out(`manifest INVALID: ${parsed.manifestPath}`);
      for (const check of result.checks) {
        out(`  ${check.passed ? "✓" : "✗"} ${check.id}${check.detail ? ` — ${check.detail}` : ""}`);
      }
      for (const error of result.errors) out(`  error: ${error}`);
    }
    return result.exitCode;
  }

  const plan = planProfileSteps(parsed.profile, {
    ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
    ...(parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {}),
    ...(parsed.suites !== undefined ? { suites: parsed.suites } : {}),
    ...(parsed.fixture ? { fixture: true } : {}),
  });
  if (parsed.dryRun) {
    if (parsed.json) {
      out(
        JSON.stringify(
          {
            profile: parsed.profile,
            dryRun: true,
            steps: plan,
            note: REPRO_PROFILES[parsed.profile].runtimeNote,
          },
          null,
          2,
        ),
      );
    } else {
      out(formatPlanText(parsed.profile, plan));
    }
    return 0;
  }
  const result = await executeReproPlan(plan, {
    profile: parsed.profile,
    ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
    ...(parsed.cacheDir !== undefined ? { cacheDir: parsed.cacheDir } : {}),
    ...(parsed.suites !== undefined ? { suites: parsed.suites } : {}),
    ...(parsed.fixture ? { fixture: true } : {}),
    ...(io.exec !== undefined ? { exec: io.exec } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.cwd !== undefined ? { cwd: io.cwd } : {}),
  });
  if (parsed.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(`profile=${result.profile} status=${result.status} canonicalEligible=${result.canonicalEligible}`);
    for (const warning of result.warnings) out(`warn: ${warning}`);
    if (result.manifestPath) out(`manifest: ${result.manifestPath}`);
    if (result.summaryPath) out(`summary: ${result.summaryPath}`);
  }
  return result.exitCode;
}

if (import.meta.main) {
  const code = await runReproCli();
  if (code !== 0) process.exitCode = code;
}
