import { createHash } from "node:crypto";

/**
 * `cortex/benchmark-manifest@1` — machine-verifiable benchmark run provenance.
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §1.1.
 *
 * This module is deliberately pure and offline: it performs no I/O, reads no
 * environment variables and makes no network calls.
 */

export const BENCHMARK_MANIFEST_SCHEMA = "cortex/benchmark-manifest@1" as const;

export type BenchmarkProfile = "smoke" | "reproduce" | "external" | "production";
export type BenchmarkRunStatus = "complete" | "partial" | "degraded" | "failed";
export type BenchmarkOrigin = "external" | "cortex_authored";
export type SuiteStatus = "complete" | "partial" | "degraded" | "failed" | "skipped";

export const BENCHMARK_PROFILES: readonly BenchmarkProfile[] = [
  "smoke",
  "reproduce",
  "external",
  "production",
];

export const BENCHMARK_RUN_STATUSES: readonly BenchmarkRunStatus[] = [
  "complete",
  "partial",
  "degraded",
  "failed",
];

export const BENCHMARK_ORIGINS: readonly BenchmarkOrigin[] = [
  "external",
  "cortex_authored",
];

export const SUITE_STATUSES: readonly SuiteStatus[] = [
  "complete",
  "partial",
  "degraded",
  "failed",
  "skipped",
];

export const MODEL_ROLE_NAMES = [
  "embedder",
  "reranker",
  "ingestModel",
  "decomposerModel",
  "readerModel",
  "judgeModel",
] as const;

export type ModelRoleName = (typeof MODEL_ROLE_NAMES)[number];

export const LOW_SAMPLE_N_THRESHOLD = 30;
export const MIN_EXECUTED_AT_ISO = "2026-12-01T00:00:00.000Z";
export const PLACEHOLDER_EXECUTED_AT = "2026-01-01T00:00:00.000Z";

const MIN_EXECUTED_AT_MS = Date.parse(MIN_EXECUTED_AT_ISO);

export type BenchmarkFlagValue = boolean | number | string | null;

export interface DatasetReceipt {
  id: string;
  origin: BenchmarkOrigin;
  upstreamRef: string;
  license: string;
  accessStatus: string;
  contentSha256: string;
  splitHash: string;
  splitRule: string;
  nDocuments: number;
  nQueries: number;
}

export interface ModelRoleReceipt {
  model: string;
  revision?: string;
  degraded?: boolean;
  degradedReason?: string;
}

export interface BenchmarkModelsReceipt {
  embedder: ModelRoleReceipt;
  embedderDim: number;
  reranker: ModelRoleReceipt;
  ingestModel: ModelRoleReceipt;
  decomposerModel: ModelRoleReceipt;
  readerModel: ModelRoleReceipt;
  judgeModel: ModelRoleReceipt;
}

export type ModelRoleInput = string | ModelRoleReceipt;

export interface BenchmarkModelsInput {
  embedder: ModelRoleInput;
  embedderDim: number;
  reranker: ModelRoleInput;
  ingestModel: ModelRoleInput;
  decomposerModel: ModelRoleInput;
  readerModel: ModelRoleInput;
  judgeModel: ModelRoleInput;
}

export interface RunEnvironmentReceipt {
  runtime: string;
  os: string;
  arch: string;
  cpuCount: number;
  totalMemoryMb: number;
}

export interface RunSeedsReceipt {
  bootstrapSeed: number;
  samplingSeed: number;
  resamples: number;
}

export interface RunAccountingReceipt {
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

export interface SuiteResultReceipt {
  id: string;
  origin: BenchmarkOrigin;
  n: number;
  primaryMetric: string;
  score: number;
  ci95?: [number, number];
  lowSampleWarning?: boolean;
  wins?: number;
  losses?: number;
  ties?: number;
  status: SuiteStatus;
}

export interface BenchmarkManifest {
  schema: typeof BENCHMARK_MANIFEST_SCHEMA;
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile: BenchmarkProfile;
  status: BenchmarkRunStatus;
  canonicalEligible: boolean;
  datasets: DatasetReceipt[];
  models: BenchmarkModelsReceipt;
  flags: Record<string, BenchmarkFlagValue>;
  environment: RunEnvironmentReceipt;
  seeds: RunSeedsReceipt;
  accounting: RunAccountingReceipt;
  suites: SuiteResultReceipt[];
  manifestSha256: string;
}

export interface BuildBenchmarkManifestInput {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile: BenchmarkProfile;
  status: BenchmarkRunStatus;
  datasets: DatasetReceipt[];
  models: BenchmarkModelsInput;
  flags: Record<string, BenchmarkFlagValue>;
  environment: RunEnvironmentReceipt;
  seeds: RunSeedsReceipt;
  accounting: RunAccountingReceipt;
  suites: SuiteResultReceipt[];
  /** Explicit opt-in for archived backfills of pre-2026-12-01 runs. */
  allowHistoricalTimestamp?: boolean;
}

export type ManifestLeakKind =
  | "private_url"
  | "ipv4"
  | "bearer_token"
  | "api_key"
  | "private_path";

export interface ManifestLeak {
  kind: ManifestLeakKind;
  match: string;
}

export interface VerifyBenchmarkManifestResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  canonicalEligible: boolean;
  externalSuites: string[];
  authoredSuites: string[];
}

// ---------------------------------------------------------------------------
// Canonical JSON & SHA-256
// ---------------------------------------------------------------------------

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonicalJson: non-finite numbers are not serializable");
    }
    return JSON.stringify(value);
  }
  if (kind === "undefined") return "null";
  if (kind === "bigint" || kind === "function" || kind === "symbol") {
    throw new TypeError(`canonicalJson: unsupported value type "${kind}"`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("canonicalJson: cyclic array");
    seen.add(value);
    const items = value.map((item) => {
      if (
        item === undefined ||
        typeof item === "function" ||
        typeof item === "symbol"
      ) {
        return "null";
      }
      return serializeCanonical(item, seen);
    });
    seen.delete(value);
    return `[${items.join(",")}]`;
  }
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) throw new TypeError("canonicalJson: cyclic object");
    seen.add(obj);
    const keys = Object.keys(obj)
      .filter((key) => {
        const entry = obj[key];
        return (
          entry !== undefined &&
          typeof entry !== "function" &&
          typeof entry !== "symbol"
        );
      })
      .sort();
    const parts = keys.map(
      (key) => `${JSON.stringify(key)}:${serializeCanonical(obj[key], seen)}`,
    );
    seen.delete(obj);
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`canonicalJson: unsupported value type "${kind}"`);
}

/**
 * Deterministic JSON: object keys sorted lexicographically, no whitespace,
 * `undefined` object properties omitted, `undefined` array entries -> `null`.
 */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computeContentDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function computeManifestDigest(
  manifest: Omit<BenchmarkManifest, "manifestSha256"> | BenchmarkManifest,
): string {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "manifestSha256") continue;
    body[key] = value;
  }
  return sha256Hex(canonicalJson(body));
}

// ---------------------------------------------------------------------------
// Timestamp validation
// ---------------------------------------------------------------------------

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseIsoTimestamp(value: string): number | null {
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const zone = match[8];
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (zone !== undefined && zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function validateExecutedAt(
  executedAt: string,
  allowHistoricalTimestamp: boolean,
): void {
  const parsed = parseIsoTimestamp(executedAt);
  if (parsed === null) {
    throw new Error(
      `executedAt must be a valid ISO-8601 timestamp with timezone, got ${JSON.stringify(executedAt)}`,
    );
  }
  if (!allowHistoricalTimestamp && parsed < MIN_EXECUTED_AT_MS) {
    throw new Error(
      `executedAt ${executedAt} predates ${MIN_EXECUTED_AT_ISO}; placeholder/old timestamps are rejected (pass allowHistoricalTimestamp: true for archived backfills)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Manifest construction
// ---------------------------------------------------------------------------

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeModelRole(
  role: ModelRoleName,
  input: ModelRoleInput,
): ModelRoleReceipt {
  if (typeof input === "string") {
    const model = input.trim();
    if (model.length === 0) {
      throw new Error(`models.${role} must be a non-empty model id`);
    }
    return { model, degraded: false };
  }
  if (!isRecordValue(input)) {
    throw new Error(`models.${role} must be a model id or receipt object`);
  }
  const rawModel = typeof input.model === "string" ? input.model.trim() : "";
  if (rawModel.length === 0) {
    throw new Error(`models.${role}.model must be a non-empty string`);
  }
  const degraded = input.degraded === true;
  const receipt: ModelRoleReceipt = { model: rawModel, degraded };
  if (typeof input.revision === "string" && input.revision.trim().length > 0) {
    receipt.revision = input.revision.trim();
  }
  if (
    degraded &&
    typeof input.degradedReason === "string" &&
    input.degradedReason.trim().length > 0
  ) {
    receipt.degradedReason = input.degradedReason.trim();
  }
  return receipt;
}

function normalizeModels(input: BenchmarkModelsInput): BenchmarkModelsReceipt {
  if (!Number.isInteger(input.embedderDim) || input.embedderDim < 0) {
    throw new Error("models.embedderDim must be a non-negative integer");
  }
  return {
    embedder: normalizeModelRole("embedder", input.embedder),
    embedderDim: input.embedderDim,
    reranker: normalizeModelRole("reranker", input.reranker),
    ingestModel: normalizeModelRole("ingestModel", input.ingestModel),
    decomposerModel: normalizeModelRole(
      "decomposerModel",
      input.decomposerModel,
    ),
    readerModel: normalizeModelRole("readerModel", input.readerModel),
    judgeModel: normalizeModelRole("judgeModel", input.judgeModel),
  };
}

function normalizeSuite(suite: SuiteResultReceipt): SuiteResultReceipt {
  const normalized: SuiteResultReceipt = {
    id: suite.id,
    origin: suite.origin,
    n: suite.n,
    primaryMetric: suite.primaryMetric,
    score: suite.score,
    status: suite.status,
  };
  if (suite.ci95 !== undefined) {
    normalized.ci95 = [suite.ci95[0], suite.ci95[1]];
  }
  if (suite.wins !== undefined) normalized.wins = suite.wins;
  if (suite.losses !== undefined) normalized.losses = suite.losses;
  if (suite.ties !== undefined) normalized.ties = suite.ties;
  const lowSample =
    suite.n < LOW_SAMPLE_N_THRESHOLD ? true : suite.lowSampleWarning;
  if (lowSample !== undefined) normalized.lowSampleWarning = lowSample;
  return normalized;
}

function hasDegradedModelRole(models: BenchmarkModelsReceipt): boolean {
  return MODEL_ROLE_NAMES.some((role) => models[role].degraded === true);
}

function deriveCanonicalEligible(params: {
  profile: BenchmarkProfile;
  gitDirty: boolean;
  runStatus: BenchmarkRunStatus;
  providerErrors: number;
  suites: readonly SuiteResultReceipt[];
  models: BenchmarkModelsReceipt;
  flags?: Readonly<Record<string, BenchmarkFlagValue>>;
}): boolean {
  if (params.profile === "smoke") return false;
  if (params.flags?.fixture === true) return false;
  if (params.gitDirty) return false;
  if (params.providerErrors > 0) return false;
  if (params.runStatus !== "complete") return false;
  if (!params.suites.length || params.suites.some((suite) => suite.status !== "complete")) return false;
  if (hasDegradedModelRole(params.models)) return false;
  return true;
}

export function buildBenchmarkManifest(
  input: BuildBenchmarkManifestInput,
): BenchmarkManifest {
  validateExecutedAt(
    input.executedAt,
    input.allowHistoricalTimestamp === true,
  );
  const datasets: DatasetReceipt[] = input.datasets.map((dataset) => ({
    ...dataset,
  }));
  const models = normalizeModels(input.models);
  const flags: Record<string, BenchmarkFlagValue> = {};
  for (const [key, value] of Object.entries(input.flags)) {
    flags[key] = value;
  }
  const environment: RunEnvironmentReceipt = { ...input.environment };
  const seeds: RunSeedsReceipt = { ...input.seeds };
  const accounting: RunAccountingReceipt = { ...input.accounting };
  const suites: SuiteResultReceipt[] = input.suites.map((suite) =>
    normalizeSuite(suite),
  );
  const canonicalEligible = deriveCanonicalEligible({
    profile: input.profile,
    gitDirty: input.gitDirty,
    runStatus: input.status,
    providerErrors: accounting.providerErrors,
    suites,
    models,
    flags,
  });
  const body: Omit<BenchmarkManifest, "manifestSha256"> = {
    schema: BENCHMARK_MANIFEST_SCHEMA,
    gitCommit: input.gitCommit,
    gitDirty: input.gitDirty,
    cortexVersion: input.cortexVersion,
    executedAt: input.executedAt,
    profile: input.profile,
    status: input.status,
    canonicalEligible,
    datasets,
    models,
    flags,
    environment,
    seeds,
    accounting,
    suites,
  };
  return { ...body, manifestSha256: computeManifestDigest(body) };
}

// ---------------------------------------------------------------------------
// Leak detection
// ---------------------------------------------------------------------------

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]}]+/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{6,}/g;
const CTX_KEY_RE = /\bctx_[A-Za-z0-9_-]{6,}/g;
const HOME_PATH_RE = /(?<![A-Za-z0-9._-])\/home\/[A-Za-z0-9._-]+/g;

function isValidIpv4(text: string): boolean {
  const parts = text.split(".");
  if (parts.length !== 4) return false;
  return parts.every(
    (part) => /^\d{1,3}$/.test(part) && Number(part) <= 255,
  );
}

function isPrivateIpv4(host: string): boolean {
  if (!isValidIpv4(host)) return false;
  const parts = host.split(".").map(Number);
  const a = parts[0];
  const b = parts[1];
  if (a === undefined || b === undefined) return false;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, "");
  if (host.length === 0) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isPrivateIpv4(host)) return true;
  if (host.includes(":")) {
    return (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd")
    );
  }
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".home") ||
    host.endsWith(".private") ||
    host.endsWith(".intranet")
  ) {
    return true;
  }
  // Single-label hostnames (e.g. `cortex-db`) are never public FQDNs.
  if (!host.includes(".")) return true;
  return false;
}

function isPrivateUrl(raw: string): boolean {
  const trimmed = raw.replace(/[.,;:]+$/, "");
  // `cortex://` is the registry's public-safe provenance scheme for
  // Cortex-authored artifacts; its first path segment is not a hostname.
  if (/^cortex:\/\/evals\//.test(trimmed)) return false;
  try {
    return isPrivateHost(new URL(trimmed).hostname);
  } catch {
    const afterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const authority = afterScheme.split(/[/?#]/)[0] ?? "";
    const withoutCreds = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    const host = withoutCreds
      .replace(/^\[/, "")
      .replace(/\]$/, "")
      .replace(/:\d+$/, "");
    return isPrivateHost(host);
  }
}

/**
 * Scan serialized manifest text for anything that must never appear in a
 * public-safe manifest: URLs with private hosts/IPs, any IPv4 literal, bearer
 * tokens, `sk-` / `ctx_` API keys, and local `/home/<user>` filesystem paths.
 */
export function scanManifestLeaks(serialized: string): ManifestLeak[] {
  const leaks: ManifestLeak[] = [];
  const seen = new Set<string>();
  const add = (kind: ManifestLeakKind, match: string): void => {
    const key = `${kind}\u0000${match}`;
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push({ kind, match });
  };

  for (const match of serialized.matchAll(URL_RE)) {
    const raw = match[0];
    if (raw.length > 0 && isPrivateUrl(raw)) {
      add("private_url", raw.replace(/[.,;:]+$/, ""));
    }
  }
  for (const match of serialized.matchAll(IPV4_RE)) {
    const raw = match[0];
    if (raw.length > 0 && isValidIpv4(raw)) add("ipv4", raw);
  }
  for (const match of serialized.matchAll(BEARER_RE)) {
    const raw = match[0];
    if (raw.length > 0) add("bearer_token", raw);
  }
  for (const match of serialized.matchAll(SK_KEY_RE)) {
    const raw = match[0];
    if (raw.length > 0) add("api_key", raw);
  }
  for (const match of serialized.matchAll(CTX_KEY_RE)) {
    const raw = match[0];
    if (raw.length > 0) add("api_key", raw);
  }
  for (const match of serialized.matchAll(HOME_PATH_RE)) {
    const raw = match[0];
    if (raw.length > 0) add("private_path", raw);
  }
  return leaks;
}

// ---------------------------------------------------------------------------
// Offline verification
// ---------------------------------------------------------------------------

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const TIMING_ACCOUNTING_FIELDS = [
  "wallMs",
  "ingestMs",
  "enrichMs",
  "queryMs",
] as const;

const COUNT_ACCOUNTING_FIELDS = [
  "embedTexts",
  "rerankCalls",
  "llmCalls",
  "inputTokens",
  "outputTokens",
  "providerErrors",
  "skippedCases",
  "failedCases",
] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

function isBenchmarkProfile(value: unknown): value is BenchmarkProfile {
  return (
    typeof value === "string" &&
    (BENCHMARK_PROFILES as readonly string[]).includes(value)
  );
}

function isRunStatus(value: unknown): value is BenchmarkRunStatus {
  return (
    typeof value === "string" &&
    (BENCHMARK_RUN_STATUSES as readonly string[]).includes(value)
  );
}

function isSuiteStatus(value: unknown): value is SuiteStatus {
  return (
    typeof value === "string" &&
    (SUITE_STATUSES as readonly string[]).includes(value)
  );
}

function validateDatasets(
  datasets: unknown,
  errors: string[],
  warnings: string[],
): void {
  if (!Array.isArray(datasets)) {
    errors.push("datasets must be an array");
    return;
  }
  if (datasets.length === 0) warnings.push("datasets is empty");
  datasets.forEach((raw, index) => {
    const label = `datasets[${index}]`;
    if (!isRecordValue(raw)) {
      errors.push(`${label} must be an object`);
      return;
    }
    if (!isNonEmptyString(raw.id)) {
      errors.push(`${label}.id must be a non-empty string`);
    }
    if (raw.origin !== "external" && raw.origin !== "cortex_authored") {
      errors.push(
        `${label}.origin must be "external" or "cortex_authored"`,
      );
    }
    for (const field of [
      "upstreamRef",
      "license",
      "accessStatus",
      "splitRule",
    ] as const) {
      if (!isNonEmptyString(raw[field])) {
        errors.push(`${label}.${field} must be a non-empty string`);
      }
    }
    if (!isSha256Hex(raw.contentSha256)) {
      errors.push(`${label}.contentSha256 must be a 64-char lowercase hex SHA-256 digest`);
    }
    if (!isSha256Hex(raw.splitHash)) {
      errors.push(`${label}.splitHash must be a 64-char lowercase hex SHA-256 digest`);
    }
    if (!isNonNegativeInteger(raw.nDocuments)) {
      errors.push(`${label}.nDocuments must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(raw.nQueries)) {
      errors.push(`${label}.nQueries must be a non-negative integer`);
    }
  });
}

function validateModels(
  models: unknown,
  errors: string[],
  warnings: string[],
): { valid: boolean; degraded: boolean } {
  if (!isRecordValue(models)) {
    errors.push("models must be an object");
    return { valid: false, degraded: false };
  }
  let valid = true;
  let degraded = false;
  if (!isNonNegativeInteger(models.embedderDim)) {
    errors.push("models.embedderDim must be a non-negative integer");
    valid = false;
  }
  for (const role of MODEL_ROLE_NAMES) {
    const roleRec = models[role];
    if (!isRecordValue(roleRec)) {
      errors.push(`models.${role} must be an object containing a model id`);
      valid = false;
      continue;
    }
    if (!isNonEmptyString(roleRec.model)) {
      errors.push(`models.${role}.model must be a non-empty string`);
      valid = false;
    }
    if (
      roleRec.revision !== undefined &&
      typeof roleRec.revision !== "string"
    ) {
      errors.push(`models.${role}.revision must be a string`);
      valid = false;
    }
    if (
      roleRec.degraded !== undefined &&
      typeof roleRec.degraded !== "boolean"
    ) {
      errors.push(`models.${role}.degraded must be a boolean`);
      valid = false;
    }
    if (
      roleRec.degradedReason !== undefined &&
      typeof roleRec.degradedReason !== "string"
    ) {
      errors.push(`models.${role}.degradedReason must be a string`);
      valid = false;
    }
    if (roleRec.degraded === true) {
      degraded = true;
      const reason =
        typeof roleRec.degradedReason === "string" &&
        roleRec.degradedReason.trim().length > 0
          ? `: ${roleRec.degradedReason}`
          : "";
      warnings.push(`model role ${role} is degraded${reason}`);
    }
  }
  return { valid, degraded };
}

function validateFlags(flags: unknown, errors: string[]): void {
  if (!isRecordValue(flags)) {
    errors.push("flags must be an object");
    return;
  }
  for (const [key, value] of Object.entries(flags)) {
    if (key.trim().length === 0) {
      errors.push("flags keys must be non-empty strings");
    }
    const allowed =
      value === null ||
      typeof value === "boolean" ||
      typeof value === "string" ||
      isFiniteNumber(value);
    if (!allowed) {
      errors.push(
        `flags.${key} must be a boolean, finite number, string, or null`,
      );
    }
  }
}

function validateEnvironment(environment: unknown, errors: string[]): void {
  if (!isRecordValue(environment)) {
    errors.push("environment must be an object");
    return;
  }
  for (const field of ["runtime", "os", "arch"] as const) {
    if (!isNonEmptyString(environment[field])) {
      errors.push(`environment.${field} must be a non-empty string`);
    }
  }
  if (!isNonNegativeInteger(environment.cpuCount)) {
    errors.push("environment.cpuCount must be a non-negative integer");
  }
  if (!isNonNegativeFiniteNumber(environment.totalMemoryMb)) {
    errors.push("environment.totalMemoryMb must be a non-negative number");
  }
}

function validateSeeds(
  seeds: unknown,
  errors: string[],
  warnings: string[],
): void {
  if (!isRecordValue(seeds)) {
    errors.push("seeds must be an object");
    return;
  }
  for (const field of [
    "bootstrapSeed",
    "samplingSeed",
    "resamples",
  ] as const) {
    if (!isNonNegativeInteger(seeds[field])) {
      errors.push(`seeds.${field} must be a non-negative integer`);
    }
  }
  if (isNonNegativeInteger(seeds.resamples) && seeds.resamples < 2000) {
    warnings.push(
      `seeds.resamples is ${seeds.resamples} (< 2000 statistical rule)`,
    );
  }
}

function validateAccounting(
  accounting: unknown,
  errors: string[],
  warnings: string[],
): number | null {
  if (!isRecordValue(accounting)) {
    errors.push("accounting must be an object");
    return null;
  }
  for (const field of TIMING_ACCOUNTING_FIELDS) {
    if (!isNonNegativeFiniteNumber(accounting[field])) {
      errors.push(`accounting.${field} must be a non-negative number`);
    }
  }
  for (const field of COUNT_ACCOUNTING_FIELDS) {
    if (!isNonNegativeInteger(accounting[field])) {
      errors.push(`accounting.${field} must be a non-negative integer`);
    }
  }
  if (isNonNegativeInteger(accounting.providerErrors) && accounting.providerErrors > 0) {
    warnings.push(`accounting.providerErrors is ${accounting.providerErrors} (> 0)`);
  }
  if (isNonNegativeInteger(accounting.skippedCases) && accounting.skippedCases > 0) {
    warnings.push(`accounting.skippedCases is ${accounting.skippedCases}`);
  }
  if (isNonNegativeInteger(accounting.failedCases) && accounting.failedCases > 0) {
    warnings.push(`accounting.failedCases is ${accounting.failedCases}`);
  }
  return isNonNegativeInteger(accounting.providerErrors)
    ? accounting.providerErrors
    : null;
}

function validateSuites(
  suites: unknown,
  errors: string[],
  warnings: string[],
  externalSuites: string[],
  authoredSuites: string[],
): { present: boolean; allComplete: boolean } {
  if (!Array.isArray(suites)) {
    errors.push("suites must be an array");
    return { present: false, allComplete: false };
  }
  if (suites.length === 0) warnings.push("suites is empty");
  const seenIds = new Set<string>();
  let allComplete = true;
  suites.forEach((raw, index) => {
    const label = `suites[${index}]`;
    if (!isRecordValue(raw)) {
      errors.push(`${label} must be an object`);
      allComplete = false;
      return;
    }
    let suiteId: string | null = null;
    if (!isNonEmptyString(raw.id)) {
      errors.push(`${label}.id must be a non-empty string`);
    } else {
      suiteId = raw.id;
      if (seenIds.has(suiteId)) {
        errors.push(`${label}.id duplicates "${suiteId}"`);
      }
      seenIds.add(suiteId);
    }
    if (raw.origin !== "external" && raw.origin !== "cortex_authored") {
      errors.push(`${label}.origin must be "external" or "cortex_authored"`);
    } else if (suiteId !== null) {
      if (raw.origin === "external") externalSuites.push(suiteId);
      else authoredSuites.push(suiteId);
    }
    let n: number | null = null;
    if (!isNonNegativeInteger(raw.n)) {
      errors.push(`${label}.n must be a non-negative integer`);
    } else {
      n = raw.n;
    }
    if (!isNonEmptyString(raw.primaryMetric)) {
      errors.push(`${label}.primaryMetric must be a non-empty string`);
    }
    if (!isFiniteNumber(raw.score)) {
      errors.push(`${label}.score must be a finite number`);
    }
    if (raw.ci95 !== undefined) {
      const ci = raw.ci95;
      if (
        !Array.isArray(ci) ||
        ci.length !== 2 ||
        !isFiniteNumber(ci[0]) ||
        !isFiniteNumber(ci[1])
      ) {
        errors.push(`${label}.ci95 must be a [lower, upper] number pair`);
      } else if (ci[0] > ci[1]) {
        errors.push(`${label}.ci95 lower bound must be <= upper bound`);
      }
    }
    if (
      raw.lowSampleWarning !== undefined &&
      typeof raw.lowSampleWarning !== "boolean"
    ) {
      errors.push(`${label}.lowSampleWarning must be a boolean`);
    }
    if (
      n !== null &&
      n < LOW_SAMPLE_N_THRESHOLD &&
      raw.lowSampleWarning !== true
    ) {
      errors.push(
        `${label}${suiteId !== null ? ` (${suiteId})` : ""} has n=${n} < ${LOW_SAMPLE_N_THRESHOLD} and must set lowSampleWarning: true`,
      );
    }
    if (raw.lowSampleWarning === true) {
      warnings.push(
        `suite ${suiteId ?? `#${index}`} carries lowSampleWarning (n=${n ?? "unknown"})`,
      );
    }
    for (const field of ["wins", "losses", "ties"] as const) {
      const value = raw[field];
      if (value !== undefined && !isNonNegativeInteger(value)) {
        errors.push(`${label}.${field} must be a non-negative integer`);
      }
    }
    if (!isSuiteStatus(raw.status)) {
      errors.push(
        `${label}.status must be one of ${SUITE_STATUSES.join(", ")}`,
      );
      allComplete = false;
    } else if (raw.status !== "complete") {
      allComplete = false;
      warnings.push(
        `suite ${suiteId ?? `#${index}`} status is ${raw.status}`,
      );
    }
  });
  return { present: true, allComplete };
}

export function verifyBenchmarkManifest(
  manifest: unknown,
): VerifyBenchmarkManifestResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const externalSuites: string[] = [];
  const authoredSuites: string[] = [];
  let canonicalEligible = false;

  if (!isRecordValue(manifest)) {
    return {
      ok: false,
      errors: ["manifest must be a JSON object"],
      warnings,
      canonicalEligible,
      externalSuites,
      authoredSuites,
    };
  }
  const m = manifest;

  if (m.schema !== BENCHMARK_MANIFEST_SCHEMA) {
    errors.push(
      `schema must be "${BENCHMARK_MANIFEST_SCHEMA}" (got ${JSON.stringify(m.schema)})`,
    );
  }
  if (!isNonEmptyString(m.gitCommit)) {
    errors.push("gitCommit must be a non-empty string");
  }
  let gitDirty: boolean | null = null;
  if (typeof m.gitDirty === "boolean") {
    gitDirty = m.gitDirty;
    if (gitDirty) warnings.push("git tree is dirty");
  } else {
    errors.push("gitDirty must be a boolean");
  }
  if (!isNonEmptyString(m.cortexVersion)) {
    errors.push("cortexVersion must be a non-empty string");
  }
  if (!isNonEmptyString(m.executedAt)) {
    errors.push("executedAt must be a non-empty string");
  } else {
    const parsed = parseIsoTimestamp(m.executedAt);
    if (parsed === null) {
      errors.push("executedAt must be a valid ISO-8601 timestamp with timezone");
    } else if (m.executedAt === PLACEHOLDER_EXECUTED_AT) {
      errors.push(`executedAt must not be the placeholder timestamp ${PLACEHOLDER_EXECUTED_AT}`);
    } else if (parsed < MIN_EXECUTED_AT_MS) {
      warnings.push(
        `executedAt ${m.executedAt} predates ${MIN_EXECUTED_AT_ISO} (historical backfill)`,
      );
    }
  }
  if (!isBenchmarkProfile(m.profile)) {
    errors.push(
      `profile must be one of ${BENCHMARK_PROFILES.join(", ")}`,
    );
  }
  let runStatus: BenchmarkRunStatus | null = null;
  if (isRunStatus(m.status)) {
    runStatus = m.status;
    if (runStatus !== "complete") warnings.push(`run status is ${runStatus}`);
  } else {
    errors.push(
      `status must be one of ${BENCHMARK_RUN_STATUSES.join(", ")}`,
    );
  }
  if (typeof m.canonicalEligible !== "boolean") {
    errors.push("canonicalEligible must be a boolean");
  }

  validateDatasets(m.datasets, errors, warnings);
  const modelsState = validateModels(m.models, errors, warnings);
  validateFlags(m.flags, errors);
  validateEnvironment(m.environment, errors);
  validateSeeds(m.seeds, errors, warnings);
  const providerErrors = validateAccounting(m.accounting, errors, warnings);
  const suitesState = validateSuites(
    m.suites,
    errors,
    warnings,
    externalSuites,
    authoredSuites,
  );

  const fixtureFlag =
    isRecordValue(m.flags) && m.flags.fixture === true;
  if (
    fixtureFlag &&
    ((Array.isArray(m.datasets) &&
      m.datasets.some((entry) => isRecordValue(entry) && entry.origin === "external")) ||
      (Array.isArray(m.suites) &&
        m.suites.some((entry) => isRecordValue(entry) && entry.origin === "external")))
  ) {
    errors.push("fixture manifests must not contain external-origin datasets or suites");
  }
  const expectedCanonicalEligible =
    m.profile !== "smoke" &&
    !fixtureFlag &&
    gitDirty === false &&
    providerErrors === 0 &&
    runStatus === "complete" &&
    suitesState.present &&
    Array.isArray(m.suites) && m.suites.length > 0 &&
    suitesState.allComplete &&
    modelsState.valid &&
    !modelsState.degraded;
  if (typeof m.canonicalEligible === "boolean") {
    if (m.canonicalEligible !== expectedCanonicalEligible) {
      errors.push(
        `canonicalEligible is ${m.canonicalEligible} but computed eligibility is ${expectedCanonicalEligible}`,
      );
    }
  }
  canonicalEligible = expectedCanonicalEligible;
  if (!canonicalEligible) warnings.push("manifest is not canonical-eligible");

  if (!isSha256Hex(m.manifestSha256)) {
    errors.push(
      "manifestSha256 must be a 64-character lowercase hex SHA-256 digest",
    );
  } else {
    try {
      const expected = computeManifestDigest(
        m as unknown as BenchmarkManifest,
      );
      if (expected !== m.manifestSha256) {
        errors.push(
          `manifestSha256 mismatch: expected ${expected}, got ${m.manifestSha256}`,
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      errors.push(`manifestSha256 could not be recomputed: ${reason}`);
    }
  }

  let serialized: string;
  try {
    serialized = canonicalJson(m);
  } catch {
    serialized = JSON.stringify(m);
  }
  for (const leak of scanManifestLeaks(serialized)) {
    errors.push(`leak detected (${leak.kind}): ${leak.match}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    canonicalEligible,
    externalSuites,
    authoredSuites,
  };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatFlagValue(value: BenchmarkFlagValue): string {
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function renderSuiteRows(suites: SuiteResultReceipt[]): string[] {
  const lines: string[] = [];
  lines.push(
    "| Suite | n | Primary Metric | Score | 95% CI | Wins | Losses | Ties | Status | Notes |",
  );
  lines.push(
    "| --- | ---: | --- | ---: | --- | ---: | ---: | ---: | --- | --- |",
  );
  if (suites.length === 0) {
    lines.push("| _None_ | — | — | — | — | — | — | — | — | — |");
    return lines;
  }
  for (const suite of suites) {
    const ci =
      suite.ci95 !== undefined
        ? `[${suite.ci95[0]}, ${suite.ci95[1]}]`
        : "—";
    const notes: string[] = [];
    if (suite.lowSampleWarning === true) {
      notes.push(`low sample warning (n=${suite.n} < ${LOW_SAMPLE_N_THRESHOLD})`);
    }
    lines.push(
      `| ${escapeTableCell(suite.id)} | ${suite.n} | ${escapeTableCell(suite.primaryMetric)} | ${suite.score} | ${ci} | ${suite.wins ?? "—"} | ${suite.losses ?? "—"} | ${suite.ties ?? "—"} | ${suite.status} | ${notes.length > 0 ? notes.join("; ") : "—"} |`,
    );
  }
  return lines;
}

export function renderManifestMarkdown(manifest: BenchmarkManifest): string {
  const lines: string[] = [];
  lines.push(
    `# Benchmark Run Manifest — ${manifest.profile} (${manifest.status})`,
  );
  lines.push("");
  lines.push(`- **Schema:** \`${manifest.schema}\``);
  lines.push(
    `- **Commit:** \`${manifest.gitCommit}\`${manifest.gitDirty ? " (dirty tree)" : ""}`,
  );
  lines.push(`- **Cortex version:** \`${manifest.cortexVersion}\``);
  lines.push(`- **Executed at:** ${manifest.executedAt}`);
  lines.push(`- **Profile:** ${manifest.profile}`);
  lines.push(`- **Status:** ${manifest.status}`);
  lines.push(
    `- **Canonical eligible:** ${manifest.canonicalEligible ? "yes" : "no"}`,
  );
  lines.push(`- **Manifest SHA-256:** \`${manifest.manifestSha256}\``);
  lines.push("");

  lines.push("## Models");
  lines.push("");
  lines.push("| Role | Model | Revision | Degraded |");
  lines.push("| --- | --- | --- | --- |");
  for (const role of MODEL_ROLE_NAMES) {
    const receipt = manifest.models[role];
    const degraded = receipt.degraded === true
      ? `yes${receipt.degradedReason ? ` — ${escapeTableCell(receipt.degradedReason)}` : ""}`
      : "no";
    lines.push(
      `| ${role} | \`${escapeTableCell(receipt.model)}\` | ${receipt.revision ? `\`${escapeTableCell(receipt.revision)}\`` : "—"} | ${degraded} |`,
    );
  }
  lines.push(`| embedderDim | ${manifest.models.embedderDim} | — | — |`);
  lines.push("");

  lines.push("## Flags");
  lines.push("");
  const flagEntries = Object.entries(manifest.flags).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (flagEntries.length === 0) {
    lines.push("_No flags recorded._");
  } else {
    for (const [key, value] of flagEntries) {
      lines.push(`- \`${key}\`: \`${formatFlagValue(value)}\``);
    }
  }
  lines.push("");

  lines.push("## Seeds");
  lines.push("");
  lines.push(`- \`bootstrapSeed\`: ${manifest.seeds.bootstrapSeed}`);
  lines.push(`- \`samplingSeed\`: ${manifest.seeds.samplingSeed}`);
  lines.push(`- \`resamples\`: ${manifest.seeds.resamples}`);
  lines.push("");

  lines.push("## Accounting");
  lines.push("");
  lines.push(`- **Provider errors:** ${manifest.accounting.providerErrors}`);
  lines.push(`- Skipped cases: ${manifest.accounting.skippedCases}`);
  lines.push(`- Failed cases: ${manifest.accounting.failedCases}`);
  lines.push(`- Wall time (ms): ${manifest.accounting.wallMs}`);
  lines.push(`- Ingest (ms): ${manifest.accounting.ingestMs}`);
  lines.push(`- Enrich (ms): ${manifest.accounting.enrichMs}`);
  lines.push(`- Query (ms): ${manifest.accounting.queryMs}`);
  lines.push(`- Embed texts: ${manifest.accounting.embedTexts}`);
  lines.push(`- Rerank calls: ${manifest.accounting.rerankCalls}`);
  lines.push(`- LLM calls: ${manifest.accounting.llmCalls}`);
  lines.push(`- Input tokens: ${manifest.accounting.inputTokens}`);
  lines.push(`- Output tokens: ${manifest.accounting.outputTokens}`);
  lines.push("");

  lines.push("## Environment");
  lines.push("");
  lines.push(
    `- Runtime: ${manifest.environment.runtime} · OS: ${manifest.environment.os} · Arch: ${manifest.environment.arch} · CPUs: ${manifest.environment.cpuCount} · Memory (MB): ${manifest.environment.totalMemoryMb}`,
  );
  lines.push("");

  lines.push("## Datasets");
  lines.push("");
  if (manifest.datasets.length === 0) {
    lines.push("_No datasets recorded._");
  } else {
    lines.push(
      "| ID | Origin | Upstream Ref | License | Access | Docs | Queries | Content SHA-256 | Split Hash | Split Rule |",
    );
    lines.push(
      "| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |",
    );
    for (const dataset of manifest.datasets) {
      lines.push(
        `| ${escapeTableCell(dataset.id)} | ${dataset.origin} | ${escapeTableCell(dataset.upstreamRef)} | ${escapeTableCell(dataset.license)} | ${escapeTableCell(dataset.accessStatus)} | ${dataset.nDocuments} | ${dataset.nQueries} | \`${dataset.contentSha256}\` | \`${dataset.splitHash}\` | ${escapeTableCell(dataset.splitRule)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## External Benchmarks");
  lines.push("");
  lines.push(
    ...renderSuiteRows(
      manifest.suites.filter((suite) => suite.origin === "external"),
    ),
  );
  lines.push("");

  lines.push("## Cortex-Authored Evaluations");
  lines.push("");
  lines.push(
    ...renderSuiteRows(
      manifest.suites.filter((suite) => suite.origin === "cortex_authored"),
    ),
  );
  lines.push("");

  const problemSuites = manifest.suites.filter(
    (suite) => suite.status !== "complete" || suite.lowSampleWarning === true,
  );
  const degradedRoles = MODEL_ROLE_NAMES.filter(
    (role) => manifest.models[role].degraded === true,
  );
  const hasLimitations =
    problemSuites.length > 0 ||
    manifest.status !== "complete" ||
    manifest.accounting.providerErrors > 0 ||
    manifest.gitDirty ||
    degradedRoles.length > 0;
  if (hasLimitations) {
    lines.push("> **Known Limitations / Incomplete Suites**");
    lines.push(">");
    if (manifest.status !== "complete") {
      lines.push(`> - Run status: \`${manifest.status}\``);
    }
    if (manifest.gitDirty) {
      lines.push("> - Working tree was dirty at execution time");
    }
    if (manifest.accounting.providerErrors > 0) {
      lines.push(
        `> - Provider errors: ${manifest.accounting.providerErrors}`,
      );
    }
    for (const role of degradedRoles) {
      const receipt = manifest.models[role];
      lines.push(
        `> - Degraded model role \`${role}\`${receipt.degradedReason ? `: ${receipt.degradedReason}` : ""}`,
      );
    }
    for (const suite of problemSuites) {
      const reasons: string[] = [];
      if (suite.status !== "complete") {
        reasons.push(`status \`${suite.status}\``);
      }
      if (suite.lowSampleWarning === true) {
        reasons.push(
          `low sample warning (n=${suite.n} < ${LOW_SAMPLE_N_THRESHOLD})`,
        );
      }
      lines.push(
        `> - Suite \`${suite.id}\` (${suite.origin}): ${reasons.join("; ")}`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}
