#!/usr/bin/env bun
/**
 * Deterministic, offline raw-artifact qualification bundle generator.
 *
 * Builds a `cortex/qualification-bundle@1` (plus `cortex/qualification-receipt@1`
 * files) strictly from raw per-item artifact files on disk. Summary counts are
 * always computed from the parsed items; any hand-authored count fields in raw
 * envelopes are ignored. Every raw artifact is hashed, copied into the bundle
 * under `raw/`, and linked from the manifest and receipts.
 *
 * Pure/offline with respect to the network and environment: no environment
 * reads, no network calls and no clock reads. The only local subprocesses are
 * `git` metadata/dirty-tree queries against explicit reference roots.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  canonicalJson,
  computeContentDigest,
  scanManifestLeaks,
  sha256Hex,
} from "../../credibility/src/manifest.ts";
import {
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  findPublicLeaks,
  type PublicLeak,
} from "./p62-replay-kit.ts";
import {
  QUALIFICATION_BUNDLE_SCHEMA,
  QUALIFICATION_RECEIPT_SCHEMA,
  computeQualificationManifestDigest,
  type ClaimStatus,
  type ReceiptStatus,
  type RunKind,
} from "./p62-verifier.ts";

/* ------------------------------------------------------------------ schema */

export const BUNDLE_GENERATOR_SCHEMA =
  "cortex/qualification-bundle-generator@1" as const;
export const BUNDLE_GENERATOR_VERSION = "1.0.0" as const;

export const BUNDLE_ARMS = ["B0", "B1", "candidate"] as const;
export type BundleArm = (typeof BUNDLE_ARMS)[number];

export const ITEM_STATUSES = [
  "passed",
  "skipped",
  "failed",
  "unmeasured",
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const GENERATOR_ERROR_CODES = {
  invalidOption: "invalid_option",
  invalidReference: "invalid_reference",
  referenceIdentityMismatch: "reference_identity_mismatch",
  referenceCommitNotDistinct: "reference_commit_not_distinct",
  gitIdentityUnavailable: "git_identity_unavailable",
  rawArtifactMissing: "raw_artifact_missing",
  rawArtifactPathUnsafe: "raw_artifact_path_unsafe",
  rawArtifactInvalidJson: "raw_artifact_invalid_json",
  rawArtifactUnsupported: "raw_artifact_unsupported_format",
  rawItemInvalid: "raw_item_invalid",
  rawItemMissingQueryId: "raw_item_missing_query_id",
  rawItemUnsafeQueryId: "raw_item_unsafe_query_id",
  duplicateQueryId: "duplicate_query_id",
  pairedQuerySetMismatch: "paired_query_set_mismatch",
  placeholderSplitHash: "placeholder_split_hash",
  reusedSplitHash: "reused_split_hash",
  reusedPlaceholderSplitHash: "reused_placeholder_split_hash",
  splitHashMismatch: "split_hash_mismatch",
  b0ReferenceMismatch: "b0_reference_mismatch",
  b1ReferenceMismatch: "b1_reference_mismatch",
  candidateReferenceMismatch: "candidate_reference_mismatch",
  mixedRunKind: "mixed_run_kind",
  runKindMismatch: "run_kind_mismatch",
  mixedModelProvider: "mixed_model_provider",
  unpinnedModelRevision: "unpinned_model_revision",
  invalidMetadata: "invalid_metadata",
  duplicateTrack: "duplicate_track",
  duplicateClaim: "duplicate_claim",
  publicSafetyLeak: "public_safety_leak",
} as const;

export class QualificationBundleError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly leaks: readonly PublicLeak[];

  constructor(
    code: string,
    message: string,
    options: {
      details?: Record<string, unknown>;
      leaks?: readonly PublicLeak[];
    } = {},
  ) {
    super(message);
    this.name = "QualificationBundleError";
    this.code = code;
    this.details = options.details ?? {};
    this.leaks = options.leaks ?? [];
  }
}

/* ------------------------------------------------------------------- types */

export interface ModelSpec {
  model: string;
  revision: string;
  degraded?: boolean;
  degradedReason?: string;
}

export interface ModelReceipt {
  model: string;
  revision: string;
  degraded: boolean;
}

export interface SeedsSpec {
  bootstrapSeed: number;
  samplingSeed: number;
  resamples: number;
}

export interface EnvironmentSpec {
  runtime: string;
  os: string;
  arch: string;
  cpuCount: number;
  cpuModel?: string;
  totalMemoryMb?: number;
}

export interface Counts {
  passed: number;
  skipped: number;
  failed: number;
  unmeasured: number;
  total: number;
}

export interface RawArtifactPath {
  path: string;
  declaredSha256?: string;
}

export interface ArmRunSpec {
  /** Raw per-item artifact files or directories, relative to rawRoot. */
  paths?: readonly (string | RawArtifactPath)[];
  runKind?: RunKind;
  degraded?: boolean;
  degradedReasons?: readonly string[];
  fallbackUsed?: boolean;
  fallbacks?: readonly string[];
  providerErrors?: number;
  argv: readonly string[];
  cacheOff: boolean;
  seeds?: Partial<SeedsSpec>;
  environment: EnvironmentSpec;
  provider: string;
  models: Readonly<Record<string, ModelSpec | string>>;
  evaluatorCommit: string;
  /** Optional declared binding expectations; checked against reference. */
  gitCommit?: string;
  gitTree?: string;
  treeDigest?: string;
  packageDigest?: string;
  bunLockDigest?: string;
  cortexVersion?: string;
  splitId?: string;
  splitHash?: string;
  reason?: string;
}

export interface ClaimSpec {
  id?: string;
  claim: string;
  reason?: string;
  value?: number | string | boolean | null;
  threshold?: number | string | boolean | null;
  denominator?: number | string | null;
}

export interface TrackSpec {
  id: string;
  suiteId: string;
  splitId?: string;
  paired?: boolean;
  required?: boolean;
  arms: {
    B0: ArmRunSpec;
    B1?: ArmRunSpec;
    candidate: ArmRunSpec;
  };
  claims?: readonly ClaimSpec[];
}

export interface ReferenceInput {
  root?: string;
  gitCommit?: string;
  gitTree?: string;
  gitDirty?: boolean;
  treeDigest?: string;
  packageDigest?: string;
  bunLockDigest?: string;
  cortexVersion?: string;
}

export interface BundleReferencesInput {
  B0: ReferenceInput;
  B1?: ReferenceInput;
  candidate?: ReferenceInput;
}

export interface BundleSplitOptions {
  id?: string;
  supersededHashes?: readonly string[];
  declaredSplitHash?: string;
}

export interface BuildQualificationBundleOptions {
  bundleDir: string;
  repoRoot: string;
  rawRoot: string;
  bundleId: string;
  generatedAt: string;
  references: BundleReferencesInput;
  tracks: readonly TrackSpec[];
  split?: BundleSplitOptions;
}

export interface ResolvedReference {
  gitCommit: string;
  gitTree?: string;
  gitDirty?: boolean;
  treeDigest?: string;
  packageDigest: string;
  bunLockDigest?: string;
  cortexVersion: string;
}

export interface RepoDigests extends ResolvedReference {
  gitTree: string;
  gitDirty: boolean;
  treeDigest: string;
  bunLockDigest: string;
  fileCount: number;
  bytes: number;
}

export interface PublicRawArtifact {
  arm: BundleArm;
  path: string;
  sourcePath: string;
  sha256: string;
  bytes: number;
  itemCount: number;
  format: "json" | "jsonl";
}

export interface PublicArmProvenance {
  arm: BundleArm;
  runKind: RunKind;
  argv: string[];
  cacheOff: boolean;
  seeds: SeedsSpec;
  environment: EnvironmentSpec;
  provider: string;
  models: Record<string, ModelReceipt>;
  evaluatorCommit: string;
  reference: ResolvedReference;
  rawArtifacts: PublicRawArtifact[];
  counts: Counts;
  degraded: boolean;
  fallbackUsed: boolean;
  degradedReasons: string[];
  fallbacks: string[];
  providerErrors: number;
  status: ReceiptStatus;
  healthy: boolean;
  canonicalEligible: boolean;
  qualified: boolean;
  reason: string;
}

export interface BundleDatasetSummary {
  id: string;
  trackId: string;
  suiteId: string;
  splitId: string;
  splitHash: string;
  datasetHash: string;
  queryIdsHash: string;
  queryIds: string[];
  nQueries: number;
  rawArtifacts: PublicRawArtifact[];
}

export interface QualificationBundleManifestBody {
  schema: typeof QUALIFICATION_BUNDLE_SCHEMA;
  bundleId: string;
  generatedAt: string;
  manifestSha256: string;
  publicSafe: boolean;
  split: {
    id: string;
    splitHash: string;
    queryIds: string[];
    supersededHashes: string[];
    perTrack?: Record<
      string,
      { suiteId: string; splitId: string; splitHash: string; queryIds: string[] }
    >;
  };
  baseline: ResolvedReference;
  b1?: ResolvedReference;
  candidate: ResolvedReference;
  generator: {
    schema: typeof BUNDLE_GENERATOR_SCHEMA;
    version: typeof BUNDLE_GENERATOR_VERSION;
    rawArtifactRoot: "raw";
    sourceCounts: "computed_from_raw_items";
  };
  datasets: BundleDatasetSummary[];
  tracks: Array<Record<string, unknown>>;
  scorecard: Array<Record<string, unknown>>;
  disqualifiers: string[];
  qualified: boolean;
  canonicalEligible: boolean;
}

export interface QualificationBundleResult {
  schema: typeof BUNDLE_GENERATOR_SCHEMA;
  generatorVersion: typeof BUNDLE_GENERATOR_VERSION;
  bundleDir: string;
  manifestPath: string;
  manifest: QualificationBundleManifestBody;
  manifestSha256: string;
  receipts: Record<string, Record<string, unknown>>;
  receiptPaths: Record<string, Record<string, string>>;
  rawArtifacts: PublicRawArtifact[];
  qualified: boolean;
  canonicalEligible: boolean;
}

interface ArmComputed extends PublicArmProvenance {
  items: ParsedItem[];
  rawArtifactsData: RawArtifactInternal[];
  queryIds: string[];
  declaresSplitHash: Array<{ source: string; hash: string }>;
  splitIds: string[];
  receipt?: Record<string, unknown>;
  receiptPath?: string;
  receiptSha256?: string;
}

interface ParsedItem {
  queryId: string;
  status: ItemStatus;
  score?: number;
  raw: Record<string, unknown>;
}

interface RawMetadata {
  armLabels: string[];
  runKinds: RunKind[];
  gitCommit: string[];
  gitTree: string[];
  treeDigest: string[];
  packageDigest: string[];
  bunLockDigest: string[];
  cortexVersion: string[];
  splitIds: string[];
  splitHashes: string[];
  degraded: boolean;
  fallbackUsed: boolean;
  degradedReasons: string[];
  fallbacks: string[];
  providerErrors: number;
  models: Record<string, ModelSpec | string>[];
  provider: string[];
  evaluatorCommit: string[];
  argv: string[][];
  cacheOff: boolean[];
}

interface RawArtifactInternal extends PublicRawArtifact {
  bytesData: Uint8Array;
  declaredSha256?: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/u;
const GIT_OBJECT_RE = /^[0-9a-f]{40}$/u;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/u;
const ISO_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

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

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/gu,
  /\b(?:api[_-]?key|secret|token)\b\s*["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/giu,
];

/* ----------------------------------------------------------------- helpers */

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function fail(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  leaks: readonly PublicLeak[] = [],
): never {
  throw new QualificationBundleError(code, message, { details, leaks });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function assertSha256(value: unknown, label: string, code: string): string {
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    fail(code, `${label} must be a 64-char lowercase hex SHA-256 digest`);
  }
  return value;
}

function assertGitObject(value: unknown, label: string, code: string): string {
  if (typeof value !== "string" || !GIT_OBJECT_RE.test(value)) {
    fail(code, `${label} must be a 40-char lowercase hex git object id`);
  }
  return value;
}

function assertSafeId(value: unknown, label: string, code: string): string {
  if (!isNonEmptyString(value) || !SAFE_ID_RE.test(value)) {
    fail(code, `${label} must be a safe identifier ([A-Za-z0-9._:-]+)`);
  }
  return value;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function normalizeRawPath(path: string): string {
  return path.replace(/\\/gu, "/");
}

function isSafeRelativePath(path: string): boolean {
  if (!isNonEmptyString(path)) return false;
  if (path.includes("\0")) return false;
  const normalized = normalizeRawPath(path);
  if (isAbsolute(path) || normalized.startsWith("/")) return false;
  const parts = normalized.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function resolveInside(root: string, relPath: string): string | null {
  const normalized = normalizeRawPath(relPath);
  if (!isSafeRelativePath(normalized)) return null;
  const resolvedRoot = resolve(root);
  const resolved = resolve(resolvedRoot, normalized);
  const rel = relative(resolvedRoot, resolved);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

/* ----------------------------------------------------- hashing primitives */

/**
 * True for obvious placeholder digests (all-zero, a single repeated hex char,
 * or an explicit placeholder word padded to 64 chars).
 */
export function isPlaceholderHash(value: string): boolean {
  if (!SHA256_RE.test(value)) return false;
  if (new Set(value).size === 1) return true;
  if (/^0+$/u.test(value)) return true;
  return false;
}

/** SHA-256 over the canonical sorted query-ID list itself. */
export function computeQueryIdsDigest(queryIds: readonly string[]): string {
  return sha256Hex(canonicalJson(sortedUnique(queryIds)));
}

/**
 * Per-track split hash derived from the actual sorted query IDs plus suite and
 * split namespace, so distinct suites cannot accidentally share a placeholder.
 */
export function computeTrackSplitHash(input: {
  suiteId: string;
  splitId: string;
  queryIds: readonly string[];
}): string {
  return computeContentDigest({
    suiteId: input.suiteId,
    splitId: input.splitId,
    queryIds: sortedUnique(input.queryIds),
  });
}

function sha256Bytes(value: string | Uint8Array): string {
  return sha256Hex(value);
}

function gitValue(root: string, args: string[]): string | null {
  try {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) return null;
    const value = (result.stdout ?? "").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Computes real digests from a workspace/reference root on disk:
 * git commit + tree, dirty flag, working-tree SHA-256 digest, package.json
 * SHA-256, and bun.lock SHA-256.
 */
export function computeRepoDigests(root: string): RepoDigests {
  const abs = resolve(root);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference root does not exist or is not a directory: ${abs}`,
    );
  }
  const packagePath = join(abs, "package.json");
  if (!existsSync(packagePath) || !statSync(packagePath).isFile()) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference root is missing package.json: ${abs}`,
    );
  }
  const lockPath = join(abs, "bun.lock");
  if (!existsSync(lockPath) || !statSync(lockPath).isFile()) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference root is missing bun.lock: ${abs}`,
    );
  }
  let parsedPackage: unknown;
  try {
    parsedPackage = JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (error) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference package.json is invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const version =
    isRecord(parsedPackage) && isNonEmptyString(parsedPackage.version)
      ? parsedPackage.version.trim()
      : "";
  if (!version) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference package.json is missing a non-empty version: ${abs}`,
    );
  }
  const gitCommit = gitValue(abs, ["rev-parse", "HEAD"]);
  const gitTree = gitValue(abs, ["rev-parse", "HEAD^{tree}"]);
  const statusRun = spawnSync(
    "git",
    ["-C", abs, "status", "--porcelain", "--untracked-files=no"],
    { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
  );
  const status =
    statusRun.status === 0 ? (statusRun.stdout ?? "").trim() : null;
  if (gitCommit === null || gitTree === null || status === null) {
    fail(
      GENERATOR_ERROR_CODES.gitIdentityUnavailable,
      `git commit/tree identity is unavailable for reference root: ${abs}`,
    );
  }
  if (!GIT_OBJECT_RE.test(gitCommit) || !GIT_OBJECT_RE.test(gitTree)) {
    fail(
      GENERATOR_ERROR_CODES.gitIdentityUnavailable,
      `git returned an invalid commit/tree id for reference root: ${abs}`,
    );
  }
  const resolvedRoot = realpathSync(abs);
  const hash = createHash("sha256");
  let fileCount = 0;
  let bytes = 0;
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      compareStrings(left.name, right.name),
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
        hash.update(`L:${rel}:${target}\n`);
        fileCount += 1;
        continue;
      }
      if (!entry.isFile()) continue;
      const content = readFileSync(full);
      hash.update(`F:${rel}:${sha256Bytes(content)}\n`);
      fileCount += 1;
      bytes += content.length;
    }
  };
  walk(resolvedRoot, "");
  return {
    gitCommit,
    gitTree,
    gitDirty: status.length > 0,
    treeDigest: hash.digest("hex"),
    packageDigest: sha256Bytes(readFileSync(packagePath)),
    bunLockDigest: sha256Bytes(readFileSync(lockPath)),
    cortexVersion: version,
    fileCount,
    bytes,
  };
}

function resolveReference(
  arm: BundleArm,
  input: ReferenceInput | undefined,
  defaultRoot?: string,
): ResolvedReference {
  if (input === undefined) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `reference identity is required for ${arm}`,
    );
  }
  const root = input.root ?? defaultRoot;
  let computed: RepoDigests | null = null;
  if (root !== undefined) computed = computeRepoDigests(root);

  const merge = (
    field: keyof ReferenceInput,
    computedValue: string | boolean | undefined,
    validate?: (value: unknown) => string | boolean,
  ): string | boolean | undefined => {
    const declared = input[field];
    if (declared === undefined) return computedValue;
    const checked = validate ? validate(declared) : declared;
    if (computedValue !== undefined && checked !== computedValue) {
      fail(
        referenceMismatchCode(arm),
        `${arm} reference ${String(field)} mismatch: declared ${JSON.stringify(
          checked,
        )}, computed ${JSON.stringify(computedValue)}`,
      );
    }
    return checked;
  };

  const gitCommit = merge(
    "gitCommit",
    computed?.gitCommit,
    (value) => assertGitObject(value, `${arm}.gitCommit`, GENERATOR_ERROR_CODES.invalidReference),
  ) as string;
  if (!isNonEmptyString(gitCommit) || !GIT_OBJECT_RE.test(gitCommit)) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `${arm} reference needs gitCommit (from root or explicit input)`,
    );
  }
  const packageDigest = merge(
    "packageDigest",
    computed?.packageDigest,
    (value) =>
      assertSha256(value, `${arm}.packageDigest`, GENERATOR_ERROR_CODES.invalidReference),
  ) as string;
  if (!isNonEmptyString(packageDigest) || !SHA256_RE.test(packageDigest)) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `${arm} reference needs packageDigest (from root or explicit input)`,
    );
  }
  const rawVersion = merge("cortexVersion", computed?.cortexVersion) as
    | string
    | undefined;
  if (!isNonEmptyString(rawVersion)) {
    fail(
      GENERATOR_ERROR_CODES.invalidReference,
      `${arm} reference needs cortexVersion (from root package.json or explicit input)`,
    );
  }
  const gitTree = merge(
    "gitTree",
    computed?.gitTree,
    (value) => assertGitObject(value, `${arm}.gitTree`, GENERATOR_ERROR_CODES.invalidReference),
  ) as string | undefined;
  const treeDigest = merge(
    "treeDigest",
    computed?.treeDigest,
    (value) =>
      assertSha256(value, `${arm}.treeDigest`, GENERATOR_ERROR_CODES.invalidReference),
  ) as string | undefined;
  const bunLockDigest = merge(
    "bunLockDigest",
    computed?.bunLockDigest,
    (value) =>
      assertSha256(value, `${arm}.bunLockDigest`, GENERATOR_ERROR_CODES.invalidReference),
  ) as string | undefined;
  const gitDirty = merge("gitDirty", computed?.gitDirty) as boolean | undefined;
  return {
    gitCommit,
    ...(gitTree !== undefined ? { gitTree } : {}),
    ...(treeDigest !== undefined ? { treeDigest } : {}),
    ...(gitDirty !== undefined ? { gitDirty } : {}),
    packageDigest,
    ...(bunLockDigest !== undefined ? { bunLockDigest } : {}),
    cortexVersion: rawVersion.trim(),
  };
}

/* ------------------------------------------------------ public-safe scan */

function collectPublicLeaks(text: string): PublicLeak[] {
  const byKey = new Map<string, PublicLeak>();
  const add = (kind: string, match: string): void => {
    const trimmed = match.trim();
    if (trimmed.length === 0) return;
    const key = `${kind}\u0000${trimmed}`;
    if (!byKey.has(key)) byKey.set(key, { kind: kind as PublicLeak["kind"], match: trimmed });
  };
  for (const leak of findPublicLeaks(text)) add(leak.kind, leak.match);
  for (const leak of scanManifestLeaks(text)) add(leak.kind, leak.match);
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) add("api_key", match[0]);
  }
  return [...byKey.values()].sort(
    (left, right) =>
      compareStrings(left.kind, right.kind) || compareStrings(left.match, right.match),
  );
}

function assertPublicSafe(text: string, context: string): void {
  const leaks = collectPublicLeaks(text);
  if (leaks.length > 0) {
    fail(
      GENERATOR_ERROR_CODES.publicSafetyLeak,
      `public-safety leak detected in ${context}: ${leaks
        .map((leak) => `${leak.kind}=${JSON.stringify(leak.match)}`)
        .join(", ")}`,
      { context },
      leaks,
    );
  }
}

/* --------------------------------------------------------- raw artifact IO */

function normalizeItemStatus(value: unknown, label: string): ItemStatus {
  if (typeof value !== "string" || !(ITEM_STATUSES as readonly string[]).includes(value)) {
    fail(
      GENERATOR_ERROR_CODES.rawItemInvalid,
      `${label}.status must be one of ${ITEM_STATUSES.join(", ")}`,
    );
  }
  return value as ItemStatus;
}

function normalizeArmLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "B0" || trimmed === "baseline" || trimmed === "b0") return "B0";
  if (trimmed === "B1" || trimmed === "b1") return "B1";
  if (trimmed === "candidate" || trimmed === "Candidate" || trimmed === "cand") {
    return "candidate";
  }
  return trimmed;
}

function armSlug(arm: BundleArm): string {
  return arm === "B0" ? "b0" : arm === "B1" ? "b1" : "candidate";
}

function referenceMismatchCode(arm: BundleArm): string {
  if (arm === "B0") return GENERATOR_ERROR_CODES.b0ReferenceMismatch;
  if (arm === "B1") return GENERATOR_ERROR_CODES.b1ReferenceMismatch;
  return GENERATOR_ERROR_CODES.candidateReferenceMismatch;
}

function emptyMetadata(): RawMetadata {
  return {
    armLabels: [],
    runKinds: [],
    gitCommit: [],
    gitTree: [],
    treeDigest: [],
    packageDigest: [],
    bunLockDigest: [],
    cortexVersion: [],
    splitIds: [],
    splitHashes: [],
    degraded: false,
    fallbackUsed: false,
    degradedReasons: [],
    fallbacks: [],
    providerErrors: 0,
    models: [],
    provider: [],
    evaluatorCommit: [],
    argv: [],
    cacheOff: [],
  };
}

function readRawMetadata(
  object: Record<string, unknown>,
  metadata: RawMetadata,
  source: string,
): void {
  const armRaw =
    object.arm !== undefined ? object.arm : object.reference !== undefined ? object.reference : undefined;
  if (armRaw !== undefined) {
    const label = normalizeArmLabel(armRaw);
    if (label === null) {
      fail(
        GENERATOR_ERROR_CODES.invalidMetadata,
        `${source}: arm/reference must be a string`,
      );
    }
    metadata.armLabels.push(label);
  }
  const runKind = object.runKind;
  if (runKind !== undefined) {
    if (runKind !== "canonical" && runKind !== "mock" && runKind !== "fixture") {
      fail(
        GENERATOR_ERROR_CODES.invalidMetadata,
        `${source}: runKind must be canonical, mock or fixture`,
      );
    }
    metadata.runKinds.push(runKind);
  }
  for (const [key, bucket] of [
    ["gitCommit", metadata.gitCommit],
    ["gitTree", metadata.gitTree],
    ["treeDigest", metadata.treeDigest],
    ["packageDigest", metadata.packageDigest],
    ["bunLockDigest", metadata.bunLockDigest],
    ["cortexVersion", metadata.cortexVersion],
    ["splitId", metadata.splitIds],
    ["splitHash", metadata.splitHashes],
    ["provider", metadata.provider],
    ["evaluatorCommit", metadata.evaluatorCommit],
  ] as const) {
    const value = object[key];
    if (value !== undefined) {
      if (!isNonEmptyString(value)) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `${source}: ${key} must be a non-empty string when present`,
        );
      }
      bucket.push(value.trim());
    }
  }
  if (object.degraded === true) metadata.degraded = true;
  if (object.fallbackUsed === true) metadata.fallbackUsed = true;
  if (Array.isArray(object.fallbacks)) {
    for (const entry of object.fallbacks) {
      if (typeof entry === "string") metadata.fallbacks.push(entry);
    }
  }
  if (Array.isArray(object.degradedReasons)) {
    for (const entry of object.degradedReasons) {
      if (typeof entry === "string") metadata.degradedReasons.push(entry);
    }
  }
  if (isNonNegativeInteger(object.providerErrors)) {
    metadata.providerErrors += object.providerErrors;
  }
  if (isRecord(object.models)) {
    metadata.models.push(object.models as Record<string, ModelSpec | string>);
  }
  if (Array.isArray(object.argv) && object.argv.every((entry) => typeof entry === "string")) {
    metadata.argv.push(object.argv as string[]);
  }
  if (typeof object.cacheOff === "boolean") metadata.cacheOff.push(object.cacheOff);
}

function parseItem(
  raw: unknown,
  label: string,
  fallbackQueryId?: string,
): ParsedItem {
  if (!isRecord(raw)) {
    fail(GENERATOR_ERROR_CODES.rawItemInvalid, `${label} must be a JSON object`);
  }
  const queryIdRaw =
    raw.queryId !== undefined
      ? raw.queryId
      : raw.query_id !== undefined
        ? raw.query_id
        : fallbackQueryId;
  if (!isNonEmptyString(queryIdRaw)) {
    fail(
      GENERATOR_ERROR_CODES.rawItemMissingQueryId,
      `${label} has no non-empty queryId`,
    );
  }
  if (!SAFE_ID_RE.test(queryIdRaw)) {
    fail(
      GENERATOR_ERROR_CODES.rawItemUnsafeQueryId,
      `${label}: queryId must match [A-Za-z0-9._:-]+`,
    );
  }
  const status = normalizeItemStatus(raw.status, label);
  const scoreRaw = raw.score;
  if (scoreRaw !== undefined && !isFiniteNumber(scoreRaw)) {
    fail(GENERATOR_ERROR_CODES.rawItemInvalid, `${label}.score must be finite when present`);
  }
  return {
    queryId: queryIdRaw,
    status,
    ...(scoreRaw !== undefined ? { score: scoreRaw } : {}),
    raw,
  };
}

function parseRawFile(
  bytes: Uint8Array,
  relativePath: string,
  metadata: RawMetadata,
  items: ParsedItem[],
): number {
  const text = Buffer.from(bytes).toString("utf8");
  const base = relativePath.split("/").pop() ?? relativePath;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".")).toLowerCase() : "";
  const fallbackQueryId =
    ext === ".json" && base !== "results.json" && base !== "result.json"
      ? base.slice(0, -ext.length)
      : undefined;
  let fileItemCount = 0;
  const handle = (raw: unknown, label: string): void => {
    if (isRecord(raw) && Array.isArray(raw.items)) {
      const envelope: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key !== "items") envelope[key] = value;
      }
      readRawMetadata(envelope, metadata, label);
      raw.items.forEach((entry, index) => {
        items.push(
          parseItem(entry, `${label}.items[${index}]`, fallbackQueryId),
        );
        fileItemCount += 1;
      });
      return;
    }
    if (isRecord(raw)) readRawMetadata(raw, metadata, label);
    items.push(parseItem(raw, label, fallbackQueryId));
    fileItemCount += 1;
  };
  if (ext === ".jsonl" || ext === ".ndjson") {
    const lines = text.split(/\r?\n/u);
    lines.forEach((line, index) => {
      if (line.trim().length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        fail(
          GENERATOR_ERROR_CODES.rawArtifactInvalidJson,
          `${relativePath}:${index + 1} is not valid JSON: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      handle(parsed, `${relativePath}:${index + 1}`);
    });
    return fileItemCount;
  }
  if (ext === ".json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      fail(
        GENERATOR_ERROR_CODES.rawArtifactInvalidJson,
        `${relativePath} is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (Array.isArray(parsed)) {
      parsed.forEach((entry, index) => {
        items.push(
          parseItem(entry, `${relativePath}[${index}]`, fallbackQueryId),
        );
        fileItemCount += 1;
      });
      return fileItemCount;
    }
    handle(parsed, relativePath);
    return fileItemCount;
  }
  fail(
    GENERATOR_ERROR_CODES.rawArtifactUnsupported,
    `${relativePath} must be .json, .jsonl or .ndjson`,
  );
}

function collectFiles(abs: string): string[] {
  const stat = statSync(abs);
  if (stat.isFile()) return [abs];
  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      compareStrings(left.name, right.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(abs);
  return files.sort(compareStrings);
}

function loadArmArtifacts(
  rawRoot: string,
  trackId: string,
  arm: BundleArm,
  spec: ArmRunSpec,
  metadata: RawMetadata,
): { artifacts: RawArtifactInternal[]; items: ParsedItem[] } {
  const rawAbs = resolve(rawRoot);
  if (!existsSync(rawAbs) || !statSync(rawAbs).isDirectory()) {
    fail(
      GENERATOR_ERROR_CODES.invalidOption,
      `rawRoot does not exist or is not a directory: ${rawRoot}`,
    );
  }
  const resolvedRawRoot = realpathSync(rawAbs);
  const paths = spec.paths ?? [];
  const seen = new Map<string, RawArtifactInternal>();
  const items: ParsedItem[] = [];
  for (const rawPath of paths) {
    const path = typeof rawPath === "string" ? rawPath : rawPath.path;
    const declaredSha256 =
      typeof rawPath === "string" ? undefined : rawPath.declaredSha256;
    const abs = resolveInside(resolvedRawRoot, path);
    if (abs === null || !existsSync(abs)) {
      fail(
        abs === null
          ? GENERATOR_ERROR_CODES.rawArtifactPathUnsafe
          : GENERATOR_ERROR_CODES.rawArtifactMissing,
        `raw artifact path is missing or unsafe: ${path}`,
      );
    }
    const files = collectFiles(abs);
    if (files.length === 0) {
      fail(
        GENERATOR_ERROR_CODES.rawArtifactMissing,
        `raw artifact path contains no files: ${path}`,
      );
    }
    for (const file of files) {
      const rel = normalizeRawPath(relative(resolvedRawRoot, file));
      if (!isSafeRelativePath(rel)) {
        fail(
          GENERATOR_ERROR_CODES.rawArtifactPathUnsafe,
          `raw artifact path escapes rawRoot: ${file}`,
        );
      }
      const bytesData = readFileSync(file);
      const sha256 = sha256Bytes(bytesData);
      if (
        declaredSha256 !== undefined &&
        assertSha256(
          declaredSha256,
          `raw artifact ${rel} declaredSha256`,
          GENERATOR_ERROR_CODES.invalidOption,
        ) !== sha256
      ) {
        fail(
          GENERATOR_ERROR_CODES.invalidOption,
          `raw artifact ${rel} SHA-256 mismatch: declared ${declaredSha256}, actual ${sha256}`,
        );
      }
      const existing = seen.get(rel);
      if (existing !== undefined) {
        if (existing.sha256 !== sha256) {
          fail(
            GENERATOR_ERROR_CODES.duplicateQueryId,
            `raw artifact path collected twice with different bytes: ${rel}`,
          );
        }
        continue;
      }
      const bundlePath = `raw/${trackId}/${arm}/${rel}`;
      const artifactItems: ParsedItem[] = [];
      const itemCount = parseRawFile(
        bytesData,
        rel,
        metadata,
        artifactItems,
      );
      items.push(...artifactItems);
      const artifact: RawArtifactInternal = {
        arm,
        path: bundlePath,
        sourcePath: rel,
        sha256,
        bytes: bytesData.length,
        itemCount,
        format: rel.toLowerCase().endsWith(".json") ? "json" : "jsonl",
        bytesData,
        ...(declaredSha256 !== undefined ? { declaredSha256 } : {}),
      };
      seen.set(rel, artifact);
    }
  }
  const artifacts = [...seen.values()].sort((left, right) =>
    compareStrings(left.path, right.path),
  );
  return { artifacts, items };
}

/* ------------------------------------------------------- arm normalization */

function normalizeSeeds(seeds: Partial<SeedsSpec> | undefined): SeedsSpec {
  const normalized: SeedsSpec = {
    bootstrapSeed: seeds?.bootstrapSeed ?? BOOTSTRAP_SEED,
    samplingSeed: seeds?.samplingSeed ?? BOOTSTRAP_SEED,
    resamples: seeds?.resamples ?? BOOTSTRAP_RESAMPLES,
  };
  for (const key of ["bootstrapSeed", "samplingSeed", "resamples"] as const) {
    if (!isNonNegativeInteger(normalized[key])) {
      fail(
        GENERATOR_ERROR_CODES.invalidMetadata,
        `seeds.${key} must be a non-negative integer`,
      );
    }
  }
  if (normalized.resamples === 0) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      "seeds.resamples must be greater than zero",
    );
  }
  return normalized;
}

function normalizeEnvironment(environment: EnvironmentSpec): EnvironmentSpec {
  if (!isRecord(environment)) {
    fail(GENERATOR_ERROR_CODES.invalidMetadata, "environment must be an object");
  }
  for (const field of ["runtime", "os", "arch"] as const) {
    if (!isNonEmptyString(environment[field])) {
      fail(
        GENERATOR_ERROR_CODES.invalidMetadata,
        `environment.${field} must be a non-empty string`,
      );
    }
  }
  if (!isNonNegativeInteger(environment.cpuCount)) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      "environment.cpuCount must be a non-negative integer",
    );
  }
  if (
    environment.totalMemoryMb !== undefined &&
    (!isFiniteNumber(environment.totalMemoryMb) || environment.totalMemoryMb < 0)
  ) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      "environment.totalMemoryMb must be a non-negative finite number",
    );
  }
  if (
    environment.cpuModel !== undefined &&
    !isNonEmptyString(environment.cpuModel)
  ) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      "environment.cpuModel must be a non-empty string when present",
    );
  }
  return {
    runtime: environment.runtime,
    os: environment.os,
    arch: environment.arch,
    cpuCount: environment.cpuCount,
    ...(environment.cpuModel !== undefined
      ? { cpuModel: environment.cpuModel }
      : {}),
    ...(environment.totalMemoryMb !== undefined
      ? { totalMemoryMb: environment.totalMemoryMb }
      : {}),
  };
}

function normalizeModelReceipts(
  models: Readonly<Record<string, ModelSpec | string>>,
): Record<string, ModelReceipt> {
  if (!isRecord(models) || Object.keys(models).length === 0) {
    fail(
      GENERATOR_ERROR_CODES.unpinnedModelRevision,
      "models must be a non-empty model-role map with pinned revisions",
    );
  }
  const result: Record<string, ModelReceipt> = {};
  for (const role of Object.keys(models).sort(compareStrings)) {
    const entry = models[role];
    let model = "";
    let revision = "";
    let degraded = false;
    if (typeof entry === "string") {
      const at = entry.lastIndexOf("@");
      if (at <= 0 || at === entry.length - 1) {
        fail(
          GENERATOR_ERROR_CODES.unpinnedModelRevision,
          `models.${role} must include a pinned revision (model@revision or {model, revision})`,
        );
      }
      model = entry.slice(0, at).trim();
      revision = entry.slice(at + 1).trim();
    } else if (isRecord(entry)) {
      model = isNonEmptyString(entry.model) ? entry.model.trim() : "";
      revision = isNonEmptyString(entry.revision) ? entry.revision.trim() : "";
      degraded = entry.degraded === true;
    } else {
      fail(
        GENERATOR_ERROR_CODES.unpinnedModelRevision,
        `models.${role} must be a model spec`,
      );
    }
    if (!model || !revision) {
      fail(
        GENERATOR_ERROR_CODES.unpinnedModelRevision,
        `models.${role} must have non-empty model and revision`,
      );
    }
    result[role] = { model, revision, degraded };
  }
  return result;
}

function modelsCanonical(models: Record<string, ModelReceipt>): string {
  return Object.keys(models)
    .sort(compareStrings)
    .map((role) => {
      const model = models[role]!;
      return `${role}=${model.model}@${model.revision}#degraded=${
        model.degraded ? "1" : "0"
      }`;
    })
    .join("|");
}

function computeCounts(items: readonly ParsedItem[]): Counts {
  const counts: Counts = {
    passed: 0,
    skipped: 0,
    failed: 0,
    unmeasured: 0,
    total: items.length,
  };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

function receiptStatusFor(params: {
  counts: Counts;
  degraded: boolean;
  fallbackUsed: boolean;
}): ReceiptStatus {
  const { counts, degraded, fallbackUsed } = params;
  if (counts.total === 0) return degraded || fallbackUsed ? "degraded" : "unmeasured";
  if (counts.failed > 0) return "failed";
  if (degraded || fallbackUsed) return "degraded";
  if (counts.unmeasured === counts.total) return "unmeasured";
  if (counts.skipped > 0) {
    return counts.passed > 0 ? "partial" : "skipped";
  }
  if (counts.unmeasured > 0) {
    return counts.passed > 0 ? "partial" : "unmeasured";
  }
  if (counts.passed === counts.total) return "complete";
  return "unmeasured";
}

function validateArmMetadata(params: {
  arm: BundleArm;
  reference: ResolvedReference;
  metadata: RawMetadata;
  trackSplitId: string;
}): void {
  const { arm, reference, metadata, trackSplitId } = params;
  const mismatch = referenceMismatchCode(arm);
  for (const label of metadata.armLabels) {
    if (label !== arm) {
      fail(
        mismatch,
        `${arm} raw artifact declares arm/reference ${JSON.stringify(label)}`,
      );
    }
  }
  for (const value of metadata.gitCommit) {
    if (value !== reference.gitCommit) {
      fail(
        mismatch,
        `${arm} raw artifact gitCommit ${value} does not match reference ${reference.gitCommit}`,
      );
    }
  }
  for (const value of metadata.packageDigest) {
    if (value !== reference.packageDigest) {
      fail(
        mismatch,
        `${arm} raw artifact packageDigest ${value} does not match reference ${reference.packageDigest}`,
      );
    }
  }
  for (const value of metadata.cortexVersion) {
    if (value !== reference.cortexVersion) {
      fail(
        mismatch,
        `${arm} raw artifact cortexVersion ${value} does not match reference ${reference.cortexVersion}`,
      );
    }
  }
  for (const value of metadata.gitTree) {
    if (reference.gitTree !== undefined && value !== reference.gitTree) {
      fail(
        mismatch,
        `${arm} raw artifact gitTree ${value} does not match reference ${reference.gitTree}`,
      );
    }
  }
  for (const value of metadata.treeDigest) {
    if (reference.treeDigest !== undefined && value !== reference.treeDigest) {
      fail(
        mismatch,
        `${arm} raw artifact treeDigest ${value} does not match reference ${reference.treeDigest}`,
      );
    }
  }
  for (const value of metadata.bunLockDigest) {
    if (reference.bunLockDigest !== undefined && value !== reference.bunLockDigest) {
      fail(
        mismatch,
        `${arm} raw artifact bunLockDigest ${value} does not match reference ${reference.bunLockDigest}`,
      );
    }
  }
  for (const value of metadata.splitIds) {
    if (value !== trackSplitId) {
      fail(
        mismatch,
        `${arm} raw artifact splitId ${value} does not match track splitId ${trackSplitId}`,
      );
    }
  }
}

function assertSpecReferenceBinding(
  arm: BundleArm,
  spec: ArmRunSpec,
  reference: ResolvedReference,
): void {
  const mismatch = referenceMismatchCode(arm);
  const checkString = (field: keyof ArmRunSpec, actual: string | undefined): void => {
    const declared = spec[field];
    if (declared !== undefined && actual !== undefined && declared !== actual) {
      fail(
        mismatch,
        `${arm} ${String(field)} ${JSON.stringify(declared)} does not match reference ${JSON.stringify(actual)}`,
      );
    }
  };
  checkString("gitCommit", reference.gitCommit);
  checkString("packageDigest", reference.packageDigest);
  checkString("cortexVersion", reference.cortexVersion);
  checkString("gitTree", reference.gitTree);
  checkString("treeDigest", reference.treeDigest);
  checkString("bunLockDigest", reference.bunLockDigest);
}

function buildArm(params: {
  trackId: string;
  trackSplitId: string;
  arm: BundleArm;
  spec: ArmRunSpec;
  reference: ResolvedReference;
  rawRoot: string;
}): { arm: ArmComputed; declaredSplitHashes: string[]; splitIds: string[] } {
  const { trackId, trackSplitId, arm, spec, reference, rawRoot } = params;
  assertSpecReferenceBinding(arm, spec, reference);
  if (spec.splitId !== undefined && spec.splitId !== trackSplitId) {
    fail(
      GENERATOR_ERROR_CODES.splitHashMismatch,
      `${trackId}/${arm} splitId ${spec.splitId} does not match track splitId ${trackSplitId}`,
    );
  }
  if (!isRecord(spec.environment)) {
    fail(GENERATOR_ERROR_CODES.invalidMetadata, `${arm}.environment must be an object`);
  }
  if (!Array.isArray(spec.argv) || spec.argv.length === 0 || !spec.argv.every((entry) => typeof entry === "string")) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      `${arm}.argv must be a non-empty string array`,
    );
  }
  if (typeof spec.cacheOff !== "boolean") {
    fail(GENERATOR_ERROR_CODES.invalidMetadata, `${arm}.cacheOff must be a boolean`);
  }
  if (
    spec.argv.some((entry) => entry === "--cache-off") &&
    spec.cacheOff !== true
  ) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      `${arm}.argv includes --cache-off but cacheOff is false`,
    );
  }
  if (!isNonEmptyString(spec.provider)) {
    fail(GENERATOR_ERROR_CODES.invalidMetadata, `${arm}.provider must be a non-empty string`);
  }
  const evaluatorCommit = assertGitObject(
    spec.evaluatorCommit,
    `${arm}.evaluatorCommit`,
    GENERATOR_ERROR_CODES.invalidMetadata,
  );
  const environment = normalizeEnvironment(spec.environment);
  const seeds = normalizeSeeds(spec.seeds);
  const models = normalizeModelReceipts(spec.models);
  const metadata = emptyMetadata();
  const { artifacts, items } = loadArmArtifacts(
    rawRoot,
    trackId,
    arm,
    spec,
    metadata,
  );
  validateArmMetadata({ arm, reference, metadata, trackSplitId });

  const rawRunKinds = [...new Set(metadata.runKinds.map(String))];
  if (rawRunKinds.length > 1) {
    fail(
      GENERATOR_ERROR_CODES.mixedRunKind,
      `${trackId}/${arm} raw artifacts declare multiple runKinds: ${rawRunKinds.join(", ")}`,
    );
  }
  const rawRunKind = metadata.runKinds[0] as RunKind | undefined;
  if (spec.runKind !== undefined && rawRunKind !== undefined && spec.runKind !== rawRunKind) {
    fail(
      GENERATOR_ERROR_CODES.runKindMismatch,
      `${trackId}/${arm} spec runKind ${spec.runKind} conflicts with raw artifact runKind ${rawRunKind}`,
    );
  }
  const runKind: RunKind = spec.runKind ?? rawRunKind ?? "canonical";

  for (const rawModels of metadata.models) {
    const normalizedRawModels = normalizeModelReceipts(rawModels);
    if (modelsCanonical(normalizedRawModels) !== modelsCanonical(models)) {
      fail(
        GENERATOR_ERROR_CODES.invalidMetadata,
        `${trackId}/${arm} raw artifact models differ from spec models`,
      );
    }
  }
  if (metadata.provider.length > 0) {
    for (const provider of metadata.provider) {
      if (provider !== spec.provider) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `${trackId}/${arm} raw artifact provider ${provider} differs from spec provider ${spec.provider}`,
        );
      }
    }
  }
  if (metadata.evaluatorCommit.length > 0) {
    for (const commit of metadata.evaluatorCommit) {
      if (commit !== evaluatorCommit) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `${trackId}/${arm} raw artifact evaluatorCommit ${commit} differs from spec`,
        );
      }
    }
  }
  if (metadata.argv.length > 0) {
    for (const argv of metadata.argv) {
      if (canonicalJson(argv) !== canonicalJson(spec.argv)) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `${trackId}/${arm} raw artifact argv differs from spec argv`,
        );
      }
    }
  }
  if (metadata.cacheOff.length > 0) {
    for (const cacheOff of metadata.cacheOff) {
      if (cacheOff !== spec.cacheOff) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `${trackId}/${arm} raw artifact cacheOff differs from spec`,
        );
      }
    }
  }

  const sortedItems = [...items].sort((left, right) =>
    compareStrings(left.queryId, right.queryId),
  );
  const seenQueryIds = new Set<string>();
  for (const item of sortedItems) {
    if (seenQueryIds.has(item.queryId)) {
      fail(
        GENERATOR_ERROR_CODES.duplicateQueryId,
        `${trackId}/${arm} has duplicate query ID ${item.queryId}`,
      );
    }
    seenQueryIds.add(item.queryId);
  }
  const queryIds = sortedItems.map((item) => item.queryId);
  const counts = computeCounts(sortedItems);

  const degradedReasons = [
    ...new Set([
      ...(spec.degradedReasons ?? []),
      ...metadata.degradedReasons,
      ...Object.entries(models)
        .filter(([, model]) => model.degraded)
        .map(([role]) => `model role ${role} degraded`),
    ]),
  ];
  const fallbacks = [...new Set([...(spec.fallbacks ?? []), ...metadata.fallbacks])];
  const degraded =
    spec.degraded === true ||
    metadata.degraded ||
    degradedReasons.length > 0 ||
    Object.values(models).some((model) => model.degraded);
  const fallbackUsed =
    spec.fallbackUsed === true || metadata.fallbackUsed || fallbacks.length > 0;
  const providerErrors = (spec.providerErrors ?? 0) + metadata.providerErrors;
  if (!isNonNegativeInteger(providerErrors)) {
    fail(
      GENERATOR_ERROR_CODES.invalidMetadata,
      `${trackId}/${arm}.providerErrors must be a non-negative integer`,
    );
  }
  const status = receiptStatusFor({ counts, degraded, fallbackUsed });
  const qualified =
    status === "complete" &&
    runKind === "canonical" &&
    !degraded &&
    !fallbackUsed &&
    providerErrors === 0 &&
    counts.total > 0 &&
    counts.passed === counts.total &&
    counts.skipped === 0 &&
    counts.failed === 0 &&
    counts.unmeasured === 0;
  const healthy = qualified;
  const reasons: string[] = [];
  if (spec.reason !== undefined && spec.reason.trim().length > 0) {
    reasons.push(spec.reason.trim());
  }
  if (runKind !== "canonical") reasons.push(`${runKind} run`);
  if (degraded) reasons.push(...degradedReasons.length > 0 ? degradedReasons : ["degraded"]);
  if (fallbackUsed) reasons.push(...fallbacks.length > 0 ? fallbacks : ["fallback used"]);
  if (providerErrors > 0) reasons.push(`${providerErrors} provider errors`);
  if (counts.skipped > 0) reasons.push(`${counts.skipped} skipped`);
  if (counts.failed > 0) reasons.push(`${counts.failed} failed`);
  if (counts.unmeasured > 0) reasons.push(`${counts.unmeasured} unmeasured`);
  if (counts.total === 0) reasons.push("no raw per-item artifacts");
  if (reasons.length === 0) reasons.push(`all ${counts.passed}/${counts.total} queries passed`);

  const computed: ArmComputed = {
    arm,
    runKind,
    argv: [...spec.argv],
    cacheOff: spec.cacheOff,
    seeds,
    environment,
    provider: spec.provider.trim(),
    models,
    evaluatorCommit,
    reference,
    rawArtifacts: artifacts.map((artifact) => ({
      arm: artifact.arm,
      path: artifact.path,
      sourcePath: artifact.sourcePath,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      itemCount: artifact.itemCount,
      format: artifact.format,
    })),
    rawArtifactsData: artifacts,
    counts,
    degraded,
    fallbackUsed,
    degradedReasons,
    fallbacks,
    providerErrors,
    status,
    healthy,
    canonicalEligible: qualified,
    qualified,
    reason: reasons.join("; "),
    items: sortedItems,
    queryIds,
    declaresSplitHash: [
      ...(spec.splitHash !== undefined
        ? [{ source: `${trackId}/${arm}.splitHash`, hash: spec.splitHash }]
        : []),
      ...metadata.splitHashes.map((hash, index) => ({
        source: `${trackId}/${arm}.raw.splitHash[${index}]`,
        hash,
      })),
    ],
    splitIds: [
      ...(spec.splitId !== undefined ? [spec.splitId] : []),
      ...metadata.splitIds,
    ],
  };
  return {
    arm: computed,
    declaredSplitHashes: computed.declaresSplitHash.map((entry) => entry.hash),
    splitIds: computed.splitIds,
  };
}

/* -------------------------------------------------------- bundle assembly */

function validateOptions(options: BuildQualificationBundleOptions): void {
  if (!isNonEmptyString(options.bundleDir)) {
    fail(GENERATOR_ERROR_CODES.invalidOption, "bundleDir must be a non-empty string");
  }
  if (!isNonEmptyString(options.repoRoot)) {
    fail(GENERATOR_ERROR_CODES.invalidOption, "repoRoot must be a non-empty string");
  }
  if (!isNonEmptyString(options.rawRoot)) {
    fail(GENERATOR_ERROR_CODES.invalidOption, "rawRoot must be a non-empty string");
  }
  if (!isNonEmptyString(options.bundleId) || !SAFE_ID_RE.test(options.bundleId)) {
    fail(
      GENERATOR_ERROR_CODES.invalidOption,
      "bundleId must be a safe identifier ([A-Za-z0-9._:-]+)",
    );
  }
  if (!isNonEmptyString(options.generatedAt) || !ISO_RE.test(options.generatedAt)) {
    fail(
      GENERATOR_ERROR_CODES.invalidOption,
      "generatedAt must be an ISO-8601 timestamp with timezone",
    );
  }
  if (!Array.isArray(options.tracks) || options.tracks.length === 0) {
    fail(GENERATOR_ERROR_CODES.invalidOption, "at least one track is required");
  }
}

function summarizeTrackReason(armResults: ArmComputed[]): string {
  const nonQualified = armResults.filter((arm) => !arm.qualified);
  if (nonQualified.length === 0) {
    const passed = armResults[0]?.counts.passed ?? 0;
    const total = armResults[0]?.counts.total ?? 0;
    return `all arms canonical with ${passed}/${total} passed`;
  }
  return nonQualified
    .slice(0, 3)
    .map((arm) => `${arm.arm}: ${arm.reason}`)
    .join("; ");
}

function trackClaimStatus(armResults: ArmComputed[]): ClaimStatus {
  const allQualified = armResults.length > 0 && armResults.every((arm) => arm.qualified);
  if (allQualified) return "pass";
  const hardFailure = armResults.some(
    (arm) =>
      arm.counts.failed > 0 ||
      arm.counts.skipped > 0 ||
      arm.degraded ||
      arm.fallbackUsed ||
      arm.providerErrors > 0,
  );
  return hardFailure ? "fail" : "unmeasured";
}

function canonicalRefJson(reference: ResolvedReference): ResolvedReference {
  return {
    gitCommit: reference.gitCommit,
    ...(reference.gitTree !== undefined ? { gitTree: reference.gitTree } : {}),
    ...(reference.treeDigest !== undefined ? { treeDigest: reference.treeDigest } : {}),
    ...(reference.gitDirty !== undefined ? { gitDirty: reference.gitDirty } : {}),
    packageDigest: reference.packageDigest,
    ...(reference.bunLockDigest !== undefined
      ? { bunLockDigest: reference.bunLockDigest }
      : {}),
    cortexVersion: reference.cortexVersion,
  };
}

export function generateQualificationBundle(
  options: BuildQualificationBundleOptions,
): QualificationBundleResult {
  validateOptions(options);
  const references = options.references;
  if (!isRecord(references) || references.B0 === undefined) {
    fail(GENERATOR_ERROR_CODES.invalidReference, "references.B0 is required");
  }
  const resolved: Record<BundleArm, ResolvedReference | undefined> = {
    B0: resolveReference("B0", references.B0),
    B1:
      references.B1 !== undefined
        ? resolveReference("B1", references.B1)
        : undefined,
    candidate: resolveReference(
      "candidate",
      references.candidate ?? {},
      options.repoRoot,
    ),
  };
  if (resolved.B0 === undefined || resolved.candidate === undefined) {
    fail(GENERATOR_ERROR_CODES.invalidReference, "B0 and candidate references are required");
  }
  if (resolved.B0.gitCommit === resolved.candidate.gitCommit) {
    fail(
      GENERATOR_ERROR_CODES.referenceCommitNotDistinct,
      `B0 and candidate must bind distinct git commits (both ${resolved.B0.gitCommit})`,
    );
  }

  const defaultSplitId =
    options.split?.id ?? "qualification-split-v1";
  if (!isNonEmptyString(defaultSplitId) || !SAFE_ID_RE.test(defaultSplitId)) {
    fail(
      GENERATOR_ERROR_CODES.invalidOption,
      "split.id must be a safe identifier",
    );
  }
  const supersededHashes: string[] = [];
  for (const hash of options.split?.supersededHashes ?? []) {
    supersededHashes.push(
      assertSha256(
        hash,
        "split.supersededHashes entry",
        GENERATOR_ERROR_CODES.invalidOption,
      ),
    );
  }
  if (options.split?.declaredSplitHash !== undefined) {
    const declared = assertSha256(
      options.split.declaredSplitHash,
      "split.declaredSplitHash",
      GENERATOR_ERROR_CODES.placeholderSplitHash,
    );
    if (isPlaceholderHash(declared)) {
      fail(
        GENERATOR_ERROR_CODES.placeholderSplitHash,
        `split.declaredSplitHash ${declared} is a placeholder digest`,
      );
    }
  }

  const sortedTracks = [...options.tracks].sort((left, right) =>
    compareStrings(left.id, right.id),
  );
  const seenTrackIds = new Set<string>();
  for (const track of sortedTracks) {
    const trackId = assertSafeId(
      track.id,
      "track.id",
      GENERATOR_ERROR_CODES.invalidOption,
    );
    if (seenTrackIds.has(trackId)) {
      fail(
        GENERATOR_ERROR_CODES.duplicateTrack,
        `duplicate track id ${trackId}`,
      );
    }
    seenTrackIds.add(trackId);
    assertSafeId(track.suiteId, `${trackId}.suiteId`, GENERATOR_ERROR_CODES.invalidOption);
  }

  const declaredHashUsage = new Map<string, Set<string>>();
  const trackBuilt: Array<{
    spec: TrackSpec;
    splitId: string;
    arms: ArmComputed[];
    queryIds: string[];
    splitHash: string;
    queryIdsHash: string;
    datasetHash: string;
    rawArtifacts: PublicRawArtifact[];
    status: ClaimStatus;
    reason: string;
    qualified: boolean;
  }> = [];

  for (const track of sortedTracks) {
    const splitId = track.splitId ?? defaultSplitId;
    assertSafeId(splitId, `${track.id}.splitId`, GENERATOR_ERROR_CODES.invalidOption);
    const armSpecs = track.arms;
    if (!isRecord(armSpecs) || armSpecs.B0 === undefined || armSpecs.candidate === undefined) {
      fail(
        GENERATOR_ERROR_CODES.invalidOption,
        `track ${track.id} requires both B0 and candidate arms`,
      );
    }
    const specEntries: Array<[BundleArm, ArmRunSpec]> = [
      ["B0", armSpecs.B0],
      ["candidate", armSpecs.candidate],
    ];
    if (armSpecs.B1 !== undefined) specEntries.push(["B1", armSpecs.B1]);
    specEntries.sort((left, right) => compareStrings(left[0], right[0]));
    const arms: ArmComputed[] = [];
    for (const [arm, spec] of specEntries) {
      const ref = resolved[arm];
      if (ref === undefined) {
        fail(
          GENERATOR_ERROR_CODES.invalidReference,
          `track ${track.id} includes ${arm} but references.${arm} is missing`,
        );
      }
      const built = buildArm({
        trackId: track.id,
        trackSplitId: splitId,
        arm,
        spec,
        reference: ref,
        rawRoot: options.rawRoot,
      });
      arms.push(built.arm);
      for (const declared of built.arm.declaresSplitHash) {
        if (!SHA256_RE.test(declared.hash)) {
          fail(
            GENERATOR_ERROR_CODES.splitHashMismatch,
            `${declared.source} must be a 64-char lowercase hex SHA-256 digest`,
          );
        }
        let suites = declaredHashUsage.get(declared.hash);
        if (suites === undefined) {
          suites = new Set<string>();
          declaredHashUsage.set(declared.hash, suites);
        }
        suites.add(track.suiteId);
      }
    }
    // Provider and model-set identity must agree across paired arms.
    const baseArm = arms.find((arm) => arm.arm === "B0") ?? arms[0]!;
    for (const arm of arms) {
      if (arm.provider !== baseArm.provider) {
        fail(
          GENERATOR_ERROR_CODES.mixedModelProvider,
          `track ${track.id} mixes providers: ${baseArm.provider} vs ${arm.provider}`,
        );
      }
      if (modelsCanonical(arm.models) !== modelsCanonical(baseArm.models)) {
        fail(
          GENERATOR_ERROR_CODES.mixedModelProvider,
          `track ${track.id} mixes model sets between ${baseArm.arm} and ${arm.arm}`,
        );
      }
      if (arm.evaluatorCommit !== baseArm.evaluatorCommit) {
        fail(
          GENERATOR_ERROR_CODES.invalidMetadata,
          `track ${track.id} mixes evaluator commits between ${baseArm.arm} and ${arm.arm}`,
        );
      }
    }
    const nonEmptyQuerySets = arms.filter((arm) => arm.queryIds.length > 0);
    for (const arm of nonEmptyQuerySets.slice(1)) {
      if (
        canonicalJson(arm.queryIds) !==
        canonicalJson(nonEmptyQuerySets[0]!.queryIds)
      ) {
        fail(
          GENERATOR_ERROR_CODES.pairedQuerySetMismatch,
          `track ${track.id} paired arms have different query ID sets (${nonEmptyQuerySets[0]!.arm} vs ${arm.arm})`,
        );
      }
    }
    const queryIds =
      nonEmptyQuerySets.length > 0
        ? [...nonEmptyQuerySets[0]!.queryIds]
        : [];
    const splitHash = computeTrackSplitHash({
      suiteId: track.suiteId,
      splitId,
      queryIds,
    });
    if (isPlaceholderHash(splitHash)) {
      fail(
        GENERATOR_ERROR_CODES.placeholderSplitHash,
        `track ${track.id} computed placeholder split hash ${splitHash}`,
      );
    }
    if (options.split?.declaredSplitHash !== undefined) {
      const declared = options.split.declaredSplitHash;
      if (declared !== splitHash) {
        fail(
          GENERATOR_ERROR_CODES.splitHashMismatch,
          `track ${track.id} split hash ${splitHash} does not match split.declaredSplitHash ${declared}`,
        );
      }
      let suites = declaredHashUsage.get(declared);
      if (suites === undefined) {
        suites = new Set<string>();
        declaredHashUsage.set(declared, suites);
      }
      suites.add(track.suiteId);
    }
    const queryIdsHash = computeQueryIdsDigest(queryIds);
    const rawArtifacts = arms
      .flatMap((arm) => arm.rawArtifacts)
      .sort((left, right) => compareStrings(left.path, right.path));
    const datasetHash = computeContentDigest({
      suiteId: track.suiteId,
      splitId,
      queryIds,
      queryIdsHash,
      artifacts: rawArtifacts.map((artifact) => ({
        arm: artifact.arm,
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      })),
    });
    const status = trackClaimStatus(arms);
    const qualified = status === "pass";
    const reason = summarizeTrackReason(arms);
    trackBuilt.push({
      spec: track,
      splitId,
      arms,
      queryIds,
      splitHash,
      queryIdsHash,
      datasetHash,
      rawArtifacts,
      status,
      reason,
      qualified,
    });
  }

  // Reject placeholder / reused declared split hashes across distinct suites.
  for (const [hash, suites] of declaredHashUsage) {
    if (suites.size > 1 && isPlaceholderHash(hash)) {
      fail(
        GENERATOR_ERROR_CODES.reusedPlaceholderSplitHash,
        `placeholder split hash ${hash} is reused across distinct suites: ${[
          ...suites,
        ].sort(compareStrings).join(", ")}`,
        { hash, suites: [...suites].sort(compareStrings) },
      );
    }
    if (suites.size > 1) {
      fail(
        GENERATOR_ERROR_CODES.reusedSplitHash,
        `split hash ${hash} is reused across distinct suites: ${[
          ...suites,
        ].sort(compareStrings).join(", ")}`,
        { hash, suites: [...suites].sort(compareStrings) },
      );
    }
  }
  for (const track of trackBuilt) {
    for (const arm of track.arms) {
      for (const declared of arm.declaresSplitHash) {
        if (isPlaceholderHash(declared.hash)) {
          fail(
            GENERATOR_ERROR_CODES.placeholderSplitHash,
            `${declared.source} ${declared.hash} is a placeholder digest`,
          );
        }
        if (declared.hash !== track.splitHash) {
          fail(
            GENERATOR_ERROR_CODES.splitHashMismatch,
            `${declared.source} ${declared.hash} does not match computed track split hash ${track.splitHash}`,
          );
        }
      }
    }
  }

  const bundleDir = resolve(options.bundleDir);
  mkdirSync(bundleDir, { recursive: true });
  mkdirSync(join(bundleDir, "receipts"), { recursive: true });

  // Copy raw artifacts byte-for-byte and scan their text for public leaks.
  const writtenRawPaths = new Set<string>();
  for (const track of trackBuilt) {
    for (const arm of track.arms) {
      for (const artifact of arm.rawArtifactsData) {
        if (!writtenRawPaths.has(artifact.path)) {
          const bytes = artifact.bytesData;
          assertPublicSafe(
            Buffer.from(bytes).toString("utf8"),
            artifact.path,
          );
          const full = join(bundleDir, artifact.path);
          mkdirSync(resolve(full, ".."), { recursive: true });
          writeFileSync(full, bytes);
          writtenRawPaths.add(artifact.path);
        }
      }
    }
  }

  const allRawArtifacts = trackBuilt.flatMap((track) => track.rawArtifacts);
  const datasets: BundleDatasetSummary[] = [];
  const manifestTracks: Array<Record<string, unknown>> = [];
  const scorecard: Array<Record<string, unknown>> = [];
  const receipts: Record<string, Record<string, unknown>> = {};
  const receiptPaths: Record<string, Record<string, string>> = {};
  const disqualifiers: string[] = [];
  const seenClaims = new Set<string>();
  const seenRowIds = new Set<string>();
  const seenReceiptIds = new Set<string>();

  for (const track of trackBuilt) {
    const trackId = track.spec.id;
    const paired = track.spec.paired !== false;
    const required = track.spec.required !== false;
    const trackReceiptDeclarations: Array<Record<string, unknown>> = [];
    const armReceipts: Record<string, Record<string, unknown>> = {};
    const provenanceArms: Record<string, PublicArmProvenance> = {};

    for (const arm of track.arms) {
      const receiptId = `${trackId}-${armSlug(arm.arm)}`;
      if (seenReceiptIds.has(receiptId)) {
        fail(
          GENERATOR_ERROR_CODES.duplicateTrack,
          `duplicate receipt id ${receiptId}`,
        );
      }
      seenReceiptIds.add(receiptId);
      const receiptPath = `receipts/${receiptId}.json`;
      const receipt: Record<string, unknown> = {
        schema: QUALIFICATION_RECEIPT_SCHEMA,
        id: receiptId,
        trackId,
        suiteId: track.spec.suiteId,
        arm: arm.arm,
        reference: arm.arm,
        runKind: arm.runKind,
        status: arm.status,
        healthy: arm.healthy,
        degraded: arm.degraded,
        fallbackUsed: arm.fallbackUsed,
        degradedReasons: [...arm.degradedReasons],
        fallbacks: [...arm.fallbacks],
        canonicalEligible: arm.canonicalEligible,
        qualified: arm.qualified,
        gitCommit: arm.reference.gitCommit,
        ...(arm.reference.gitTree !== undefined
          ? { gitTree: arm.reference.gitTree }
          : {}),
        ...(arm.reference.treeDigest !== undefined
          ? { treeDigest: arm.reference.treeDigest }
          : {}),
        packageDigest: arm.reference.packageDigest,
        ...(arm.reference.bunLockDigest !== undefined
          ? { bunLockDigest: arm.reference.bunLockDigest }
          : {}),
        cortexVersion: arm.reference.cortexVersion,
        evaluatorCommit: arm.evaluatorCommit,
        provider: arm.provider,
        models: arm.models,
        splitId: track.splitId,
        splitHash: track.splitHash,
        datasetHash: track.datasetHash,
        queryIds: [...arm.queryIds],
        queryCount: arm.queryIds.length,
        counts: { ...arm.counts },
        providerErrors: arm.providerErrors,
        argv: [...arm.argv],
        cacheOff: arm.cacheOff,
        seeds: { ...arm.seeds },
        environment: { ...arm.environment },
        rawArtifacts: arm.rawArtifacts.map((artifact) => ({
          path: artifact.path,
          sourcePath: artifact.sourcePath,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
          itemCount: artifact.itemCount,
          format: artifact.format,
        })),
        publicSafe: true,
        reason: arm.reason,
        metrics: {
          n: arm.counts.total,
          passed: arm.counts.passed,
          skipped: arm.counts.skipped,
          failed: arm.counts.failed,
          unmeasured: arm.counts.unmeasured,
        },
      };
      const receiptSerialized = `${JSON.stringify(receipt, null, 2)}\n`;
      assertPublicSafe(receiptSerialized, receiptPath);
      const receiptSha256 = sha256Hex(receiptSerialized);
      writeFileSync(join(bundleDir, receiptPath), receiptSerialized);
      receipts[receiptId] = receipt;
      receiptPaths[trackId] ??= {};
      receiptPaths[trackId]![arm.arm] = receiptPath;
      arm.receipt = receipt;
      arm.receiptPath = receiptPath;
      arm.receiptSha256 = receiptSha256;

      armReceipts[arm.arm] = {
        id: receiptId,
        arm: arm.arm,
        path: receiptPath,
        sha256: receiptSha256,
        status: arm.status,
        runKind: arm.runKind,
        counts: { ...arm.counts },
        qualified: arm.qualified,
      };
      if (arm.arm === "B0" || arm.arm === "candidate") {
        trackReceiptDeclarations.push({
          id: receiptId,
          arm: arm.arm,
          path: receiptPath,
          sha256: receiptSha256,
          suiteId: track.spec.suiteId,
        });
      }
      provenanceArms[arm.arm] = {
        arm: arm.arm,
        runKind: arm.runKind,
        argv: [...arm.argv],
        cacheOff: arm.cacheOff,
        seeds: { ...arm.seeds },
        environment: { ...arm.environment },
        provider: arm.provider,
        models: arm.models,
        evaluatorCommit: arm.evaluatorCommit,
        reference: canonicalRefJson(arm.reference),
        rawArtifacts: arm.rawArtifacts.map((artifact) => ({ ...artifact })),
        counts: { ...arm.counts },
        degraded: arm.degraded,
        fallbackUsed: arm.fallbackUsed,
        degradedReasons: [...arm.degradedReasons],
        fallbacks: [...arm.fallbacks],
        providerErrors: arm.providerErrors,
        status: arm.status,
        healthy: arm.healthy,
        canonicalEligible: arm.canonicalEligible,
        qualified: arm.qualified,
        reason: arm.reason,
      };
    }

    const candidateArm =
      track.arms.find((arm) => arm.arm === "candidate") ?? track.arms[0]!;
    const claimedStatus = track.status;
    if (!track.qualified) {
      const label = required ? "required track" : "track";
      disqualifiers.push(
        `${label} ${trackId} is ${claimedStatus} (${track.reason})`,
      );
    }

    const trackRecord: Record<string, unknown> = {
      id: trackId,
      suiteId: track.spec.suiteId,
      paired,
      required,
      splitId: track.splitId,
      splitHash: track.splitHash,
      datasetHash: track.datasetHash,
      queryIdsHash: track.queryIdsHash,
      queryIds: [...track.queryIds],
      status: claimedStatus,
      qualified: track.qualified,
      reason: track.reason,
      counts: { ...candidateArm.counts },
      armCounts: Object.fromEntries(
        track.arms.map((arm) => [arm.arm, { ...arm.counts }]),
      ),
      rawArtifacts: track.rawArtifacts.map((artifact) => ({
        ...artifact,
      })),
      provenance: provenanceArms,
      armReceipts,
      receipts: trackReceiptDeclarations,
      ...(armReceipts.B1 !== undefined
        ? { b1Receipt: armReceipts.B1 }
        : {}),
    };
    manifestTracks.push(trackRecord);
    datasets.push({
      id: trackId,
      trackId,
      suiteId: track.spec.suiteId,
      splitId: track.splitId,
      splitHash: track.splitHash,
      datasetHash: track.datasetHash,
      queryIdsHash: track.queryIdsHash,
      queryIds: [...track.queryIds],
      nQueries: track.queryIds.length,
      rawArtifacts: track.rawArtifacts.map((artifact) => ({ ...artifact })),
    });

    const claims: ClaimSpec[] =
      track.spec.claims !== undefined && track.spec.claims.length > 0
        ? [...track.spec.claims]
        : [
            {
              id: `${trackId}-qualified`,
              claim: `${trackId}.qualified`,
              reason: track.reason,
            },
          ];
    claims.forEach((claimSpec, index) => {
      if (!isNonEmptyString(claimSpec.claim)) {
        fail(
          GENERATOR_ERROR_CODES.duplicateClaim,
          `track ${trackId} claim[${index}] must have a non-empty claim string`,
        );
      }
      const rowId =
        claimSpec.id !== undefined
          ? assertSafeId(
              claimSpec.id,
              `track ${trackId} claim[${index}].id`,
              GENERATOR_ERROR_CODES.duplicateClaim,
            )
          : `${trackId}-${index + 1}`;
      if (seenRowIds.has(rowId)) {
        fail(
          GENERATOR_ERROR_CODES.duplicateClaim,
          `duplicate scorecard row id ${rowId}`,
        );
      }
      if (seenClaims.has(claimSpec.claim)) {
        fail(
          GENERATOR_ERROR_CODES.duplicateClaim,
          `duplicate claim ${claimSpec.claim}`,
        );
      }
      seenRowIds.add(rowId);
      seenClaims.add(claimSpec.claim);
      const row: Record<string, unknown> = {
        id: rowId,
        claim: claimSpec.claim,
        trackId,
        status: claimedStatus,
        reason:
          claimSpec.reason ??
          (claimedStatus === "pass" ? track.reason : `${claimedStatus}: ${track.reason}`),
      };
      if (claimSpec.value !== undefined) row.value = claimSpec.value;
      if (claimSpec.threshold !== undefined) row.threshold = claimSpec.threshold;
      if (claimSpec.denominator !== undefined) row.denominator = claimSpec.denominator;
      scorecard.push(row);
    });
  }

  // Top-level split mirrors the single track split when uniform; otherwise it
  // carries a bundle-level digest over all per-track split hashes.
  const perTrack: Record<
    string,
    { suiteId: string; splitId: string; splitHash: string; queryIds: string[] }
  > = {};
  for (const track of trackBuilt) {
    perTrack[track.spec.id] = {
      suiteId: track.spec.suiteId,
      splitId: track.splitId,
      splitHash: track.splitHash,
      queryIds: [...track.queryIds],
    };
  }
  const uniqueTrackSplits = [...new Set(trackBuilt.map((track) => track.splitHash))];
  const uniqueTrackQueryLists = new Set(
    trackBuilt.map((track) => canonicalJson(track.queryIds)),
  );
  const uniformSplit =
    uniqueTrackSplits.length === 1 && uniqueTrackQueryLists.size === 1;
  const allQueryIds = sortedUnique(
    trackBuilt.flatMap((track) => track.queryIds),
  );
  const topSplitHash = uniformSplit
    ? trackBuilt[0]!.splitHash
    : computeContentDigest({
        splits: trackBuilt
          .map((track) => ({
            trackId: track.spec.id,
            suiteId: track.spec.suiteId,
            splitId: track.splitId,
            splitHash: track.splitHash,
          }))
          .sort((left, right) => compareStrings(left.trackId, right.trackId)),
      });
  const topSplitId =
    options.split?.id ??
    (uniformSplit ? trackBuilt[0]!.splitId : defaultSplitId);

  const allQualified =
    trackBuilt.length > 0 && trackBuilt.every((track) => track.qualified);
  const referencesDirty = [
    resolved.B0,
    resolved.B1,
    resolved.candidate,
  ].some((reference) => reference?.gitDirty === true);
  if (referencesDirty) {
    disqualifiers.push("one or more reference workspaces have a dirty tracked tree");
  }
  const qualified = allQualified && !referencesDirty;
  const canonicalEligible = qualified;

  const manifestBody: Omit<QualificationBundleManifestBody, "manifestSha256"> & {
    manifestSha256: string;
  } = {
    schema: QUALIFICATION_BUNDLE_SCHEMA,
    bundleId: options.bundleId,
    generatedAt: options.generatedAt,
    manifestSha256: "",
    publicSafe: true,
    split: {
      id: topSplitId,
      splitHash: topSplitHash,
      queryIds: allQueryIds,
      supersededHashes,
      ...(Object.keys(perTrack).length > 0 ? { perTrack } : {}),
    },
    baseline: canonicalRefJson(resolved.B0),
    ...(resolved.B1 !== undefined ? { b1: canonicalRefJson(resolved.B1) } : {}),
    candidate: canonicalRefJson(resolved.candidate),
    generator: {
      schema: BUNDLE_GENERATOR_SCHEMA,
      version: BUNDLE_GENERATOR_VERSION,
      rawArtifactRoot: "raw",
      sourceCounts: "computed_from_raw_items",
    },
    datasets,
    tracks: manifestTracks,
    scorecard,
    disqualifiers,
    qualified,
    canonicalEligible,
  };
  const manifestWithDigest: QualificationBundleManifestBody = {
    ...manifestBody,
    manifestSha256: computeQualificationManifestDigest(manifestBody),
  };
  const manifestSerialized = `${JSON.stringify(manifestWithDigest, null, 2)}\n`;
  assertPublicSafe(manifestSerialized, "manifest.json");
  const manifestPath = join(bundleDir, "manifest.json");
  writeFileSync(manifestPath, manifestSerialized);

  return {
    schema: BUNDLE_GENERATOR_SCHEMA,
    generatorVersion: BUNDLE_GENERATOR_VERSION,
    bundleDir,
    manifestPath,
    manifest: manifestWithDigest,
    manifestSha256: manifestWithDigest.manifestSha256,
    receipts,
    receiptPaths,
    rawArtifacts: allRawArtifacts,
    qualified,
    canonicalEligible,
  };
}

/** Alias for callers that prefer "build". */
export const buildQualificationBundle = generateQualificationBundle;

/* ---------------------------------------------------------------------- CLI */

const USAGE = [
  "Cortex raw-artifact qualification bundle generator (offline)",
  "",
  "  bun --no-env-file evals/reproduce/src/p63-bundle-generator.ts <config.json> [--json]",
  "",
  "Config is JSON matching BuildQualificationBundleOptions (paths may be absolute or relative to cwd).",
  "Exit codes: 0 generated, 1 generation/validation error, 2 usage error.",
].join("\n");

function runCli(argv: readonly string[]): number {
  const args = [...argv];
  const json = args.includes("--json");
  const cleaned = args.filter((arg) => arg !== "--json");
  const configPath = cleaned[0];
  if (configPath === undefined || configPath === "--help" || configPath === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return configPath === undefined ? 2 : 0;
  }
  if (cleaned.length > 1) {
    process.stderr.write(`usage error: unexpected extra positional arguments\n${USAGE}\n`);
    return 2;
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as BuildQualificationBundleOptions;
    const result = generateQualificationBundle(parsed);
    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            schema: result.schema,
            bundleDir: result.bundleDir,
            manifestPath: result.manifestPath,
            manifestSha256: result.manifestSha256,
            qualified: result.qualified,
            canonicalEligible: result.canonicalEligible,
            receipts: Object.keys(result.receipts),
            rawArtifacts: result.rawArtifacts.length,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(
        `OK bundle=${result.bundleDir} manifestSha256=${result.manifestSha256} qualified=${String(
          result.qualified,
        )} canonicalEligible=${String(result.canonicalEligible)}\n`,
      );
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error instanceof QualificationBundleError ? error.code : "generator_error";
    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: false,
            code,
            message,
            leaks:
              error instanceof QualificationBundleError ? error.leaks : [],
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stderr.write(`INVALID (${code}): ${message}\n`);
    }
    return 1;
  }
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
