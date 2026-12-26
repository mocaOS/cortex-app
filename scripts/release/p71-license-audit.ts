/**
 * Wave 71 — Apache-2.0 distribution compliance audit and deterministic
 * `cortex/models-lock@1` manifest builder.
 *
 * `auditDistributionCompliance(repoRoot)` inspects a repository tree without
 * modifying it:
 *  - root Apache-2.0 LICENSE;
 *  - every releasable npm package (license field, local LICENSE, and
 *    THIRD-PARTY-NOTICES for bundled third-party dependencies such as MIT zod);
 *  - Python wheel metadata (`[project] license` and `license-files`);
 *  - Hermes plugin directories (LICENSE and plugin manifest license);
 *  - Dockerfiles (LICENSE copied into the final image, license label, no
 *    bundled model weights/datasets);
 *  - clean separation between Apache-2.0 product code and optional external
 *    model weights/datasets, plus optional `models.lock` validation.
 *
 * `buildModelsLockManifest(models)` validates exact model IDs, revisions,
 * precisions, licenses, lineage notes and SHA-256 checksums, then emits a
 * deterministic `cortex/models-lock@1` object. `OPTIONAL_MODEL_METADATA`
 * mirrors the neutral permissive ONNX presets in core (including effective
 * `fp32` vs `q8` precision), so lock entries can be checked against the code.
 *
 * Pure reads and pure functions: no filesystem mutation, no network, no
 * environment variables.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

import { ONNX_EMBEDDER_PRESETS } from "../../packages/core/src/onnx-embedder.ts";
import { ONNX_RERANKER_PRESETS } from "../../packages/core/src/cpu-reranker.ts";

export const LICENSE_AUDIT_SCHEMA = "cortex/license-audit@1" as const;
export const MODELS_LOCK_SCHEMA = "cortex/models-lock@1" as const;
export const MODELS_LOCK_FILENAME = "models.lock" as const;
export const PRODUCT_LICENSE = "Apache-2.0" as const;

export const ALLOWED_THIRD_PARTY_LICENSES = [
  "Apache-2.0",
  "MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
] as const;

export const MODEL_PRECISIONS = ["fp32", "fp16", "q8", "q4"] as const;
export type ModelPrecision = (typeof MODEL_PRECISIONS)[number];

/** SHA-256 hex digest of a string or byte buffer. */
export function sha256Checksum(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizePrecision(value: unknown): ModelPrecision | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLowerCase();
  return (MODEL_PRECISIONS as readonly string[]).includes(raw)
    ? (raw as ModelPrecision)
    : undefined;
}

function optionalModelLineage(role: string, note: string | undefined): string {
  const base = `Optional external ${role} ONNX weights; loaded on demand and never bundled with Apache-2.0 product code.`;
  return note && note.trim().length > 0 ? `${base} ${note.trim()}` : base;
}

export interface OptionalModelMetadata {
  preset: string;
  id: string;
  role: "embedding" | "reranker";
  precision: ModelPrecision;
  license: string;
  dim?: number;
  lineage: string;
}

/**
 * Neutral permissive optional ONNX presets exposed by the local preset tables.
 * Only these presets are mirrored into `OPTIONAL_MODEL_METADATA` and
 * `models.lock`, keeping the lock manifest free of non-neutral model IDs.
 */
export const NEUTRAL_OPTIONAL_PRESETS = [
  "granite-97m",
  "mozilla-en-de",
  "multilingual-e5-small",
  "ms-marco-minilm",
  "bge-reranker-base",
] as const;

const NEUTRAL_OPTIONAL_PRESET_SET: ReadonlySet<string> = new Set(NEUTRAL_OPTIONAL_PRESETS);

/**
 * Neutral optional ONNX model presets from core, with the effective precision
 * (`preset.dtype` when pinned, otherwise the `q8` default), license and
 * lineage note. Model IDs are taken from the source preset tables, never
 * duplicated as literals.
 */
export const OPTIONAL_MODEL_METADATA: readonly OptionalModelMetadata[] = [
  ...Object.entries(ONNX_EMBEDDER_PRESETS)
    .filter(([preset]) => NEUTRAL_OPTIONAL_PRESET_SET.has(preset))
    .map(([preset, item]) => ({
      preset,
      id: item.model,
      role: "embedding" as const,
      precision: normalizePrecision(item.dtype ?? "q8") ?? "q8",
      license: item.license ?? "UNKNOWN",
      dim: item.dim,
      lineage: optionalModelLineage("embedding", item.note),
    })),
  ...Object.entries(ONNX_RERANKER_PRESETS)
    .filter(([preset]) => NEUTRAL_OPTIONAL_PRESET_SET.has(preset))
    .map(([preset, item]) => ({
      preset,
      id: item.model,
      role: "reranker" as const,
      precision: normalizePrecision(item.dtype ?? "q8") ?? "q8",
      license: item.license ?? "UNKNOWN",
      lineage: optionalModelLineage("reranker", item.note),
    })),
].sort(
  (a, b) =>
    a.id.localeCompare(b.id) ||
    a.role.localeCompare(b.role) ||
    a.preset.localeCompare(b.preset),
);

export interface ModelsLockArtifact {
  path: string;
  sha256: string;
}

export interface ModelsLockModelInput {
  id?: string;
  modelId?: string;
  revision?: string;
  precision?: ModelPrecision | string;
  dtype?: ModelPrecision | string;
  license?: string;
  lineage?: string;
  lineageNotes?: string;
  notes?: string;
  sha256?: string;
  checksum?: string;
  role?: string;
  dim?: number;
  sizeBytes?: number;
  artifacts?: readonly { path?: string; sha256?: string }[];
  optional?: boolean;
  bundled?: boolean;
  weightsIncluded?: boolean;
}

export interface ModelsLockEntry {
  id: string;
  revision: string;
  precision: ModelPrecision;
  license: string;
  lineage: string;
  sha256: string;
  optional: true;
  bundled: false;
  role?: string;
  dim?: number;
  sizeBytes?: number;
  artifacts?: ModelsLockArtifact[];
}

export interface ModelsLockManifest {
  schema: typeof MODELS_LOCK_SCHEMA;
  productLicense: typeof PRODUCT_LICENSE;
  weightsBundled: false;
  models: ModelsLockEntry[];
}

function nonEmptyText(value: unknown, field: string, index: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`model[${index}].${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (/[\r\n]/u.test(trimmed)) {
    throw new Error(`model[${index}].${field} must be a single line`);
  }
  return trimmed;
}

function normalizeSha256(value: unknown, field: string, index: number): string {
  if (typeof value !== "string") {
    throw new Error(`model[${index}].${field} must be a 64-character SHA-256 hex digest`);
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(normalized)) {
    throw new Error(`model[${index}].${field} must be a 64-character SHA-256 hex digest`);
  }
  return normalized;
}

/**
 * Build a deterministic `cortex/models-lock@1` manifest.
 *
 * Inputs are validated (exact ID, revision, precision, license, lineage note,
 * SHA-256 checksum), duplicate locks are rejected, and entries are sorted by
 * ID, revision and precision. The output records that optional external model
 * weights are not bundled with Apache-2.0 product code.
 */
export function buildModelsLockManifest(
  models: readonly ModelsLockModelInput[],
): ModelsLockManifest {
  if (!Array.isArray(models)) {
    throw new Error("buildModelsLockManifest expects an array of model entries");
  }
  const window = new Set<string>();
  const entries: ModelsLockEntry[] = [];
  models.forEach((input, index) => {
    if (typeof input !== "object" || input === null) {
      throw new Error(`model[${index}] must be an object`);
    }
    if (input.bundled === true || input.weightsIncluded === true) {
      throw new Error(
        `model[${index}] must be optional external weights (bundled/weightsIncluded false)`,
      );
    }
    const id = nonEmptyText(input.id ?? input.modelId, "id", index);
    const revision = nonEmptyText(input.revision, "revision", index);
    const precision = normalizePrecision(input.precision ?? input.dtype);
    if (!precision) {
      throw new Error(
        `model[${index}].precision must be one of ${MODEL_PRECISIONS.join(", ")}`,
      );
    }
    const license = nonEmptyText(input.license, "license", index);
    const lineage = nonEmptyText(
      input.lineage ?? input.lineageNotes ?? input.notes,
      "lineage",
      index,
    );
    const sha256 = normalizeSha256(input.sha256 ?? input.checksum, "sha256", index);

    const key = `${id}@${revision}:${precision}`;
    if (window.has(key)) {
      throw new Error(`duplicate model lock entry: ${key}`);
    }
    window.add(key);

    const roleText =
      typeof input.role === "string" && input.role.trim().length > 0
        ? input.role.trim()
        : undefined;
    let dim: number | undefined;
    if (input.dim !== undefined) {
      if (!Number.isInteger(input.dim) || input.dim <= 0) {
        throw new Error(`model[${index}].dim must be a positive integer`);
      }
      dim = input.dim;
    }
    let sizeBytes: number | undefined;
    if (input.sizeBytes !== undefined) {
      if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 0) {
        throw new Error(`model[${index}].sizeBytes must be a non-negative integer`);
      }
      sizeBytes = input.sizeBytes;
    }
    let artifacts: ModelsLockArtifact[] | undefined;
    if (input.artifacts !== undefined) {
      if (!Array.isArray(input.artifacts)) {
        throw new Error(`model[${index}].artifacts must be an array`);
      }
      const rawArtifacts: readonly { path?: string; sha256?: string }[] = input.artifacts;
      const paths = new Set<string>();
      const parsedArtifacts = rawArtifacts.map((artifact, artifactIndex) => {
        if (typeof artifact !== "object" || artifact === null) {
          throw new Error(`model[${index}].artifacts[${artifactIndex}] must be an object`);
        }
        const path = nonEmptyText(
          artifact.path,
          `artifacts[${artifactIndex}].path`,
          index,
        );
        if (paths.has(path)) {
          throw new Error(`model[${index}].artifacts has duplicate path: ${path}`);
        }
        paths.add(path);
        return {
          path,
          sha256: normalizeSha256(
            artifact.sha256,
            `artifacts[${artifactIndex}].sha256`,
            index,
          ),
        };
      });
      parsedArtifacts.sort(
        (a, b) => a.path.localeCompare(b.path) || a.sha256.localeCompare(b.sha256),
      );
      if (parsedArtifacts.length > 0) artifacts = parsedArtifacts;
    }

    const entry: ModelsLockEntry = {
      id,
      revision,
      precision,
      license,
      lineage,
      sha256,
      ...(roleText !== undefined ? { role: roleText } : {}),
      ...(dim !== undefined ? { dim } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
      optional: true,
      bundled: false,
    };
    entries.push(entry);
  });

  entries.sort(
    (a, b) =>
      a.id.localeCompare(b.id) ||
      a.revision.localeCompare(b.revision) ||
      a.precision.localeCompare(b.precision),
  );

  return {
    schema: MODELS_LOCK_SCHEMA,
    productLicense: PRODUCT_LICENSE,
    weightsBundled: false,
    models: entries,
  };
}

/** Deterministic pretty-printed JSON for a `cortex/models-lock@1` manifest. */
export function serializeModelsLockManifest(manifest: ModelsLockManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Build and serialize in one step. */
export function buildModelsLockJson(models: readonly ModelsLockModelInput[]): string {
  return serializeModelsLockManifest(buildModelsLockManifest(models));
}

// ---------------------------------------------------------------------------
// Distribution compliance audit
// ---------------------------------------------------------------------------

export type LicenseAuditScope =
  | "repository"
  | "npm"
  | "python"
  | "hermes"
  | "docker"
  | "third_party"
  | "models";

export type LicenseAuditSeverity = "error" | "warning";

export interface LicenseAuditFinding {
  code: string;
  scope: LicenseAuditScope;
  severity: LicenseAuditSeverity;
  target: string;
  message: string;
}

export interface BundledThirdPartyObservation {
  packageName: string;
  dependency: string;
  license: string;
  notice: string | null;
  ok: boolean;
}

export interface DistributionComplianceReport {
  schema: typeof LICENSE_AUDIT_SCHEMA;
  ok: boolean;
  repoRoot: string;
  checked: {
    rootLicense: boolean;
    npmPackages: string[];
    pythonProjects: string[];
    hermesPlugins: string[];
    dockerfiles: string[];
    productModelWeights: string[];
    productDatasets: string[];
    externalModelAssets: string[];
    externalDatasetAssets: string[];
  };
  bundledThirdParty: BundledThirdPartyObservation[];
  findings: LicenseAuditFinding[];
  errorCount: number;
  warningCount: number;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cortex",
  "dist",
  "dist-test",
  "build",
  ".next",
  "__pycache__",
  ".venv",
  ".qa-venv",
  "target",
  "results",
]);

const PACKAGE_DISCOVERY_SKIP = new Set([...SKIP_DIRS, "test", "tests", "fixtures"]);

const LICENSE_FILENAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING", "COPYING.md"];
const NOTICE_FILENAMES = [
  "THIRD-PARTY-NOTICES.md",
  "THIRD-PARTY-NOTICES.txt",
  "THIRD-PARTY-NOTICES",
  "THIRD_PARTY_NOTICES.md",
  "NOTICE.md",
  "NOTICE",
];

const KNOWN_BUNDLED_DEPENDENCY_LICENSES: Record<string, string> = {
  zod: "MIT",
  "@modelcontextprotocol/sdk": "MIT",
};

const MODEL_WEIGHT_EXTENSIONS = new Set([
  ".onnx",
  ".safetensors",
  ".gguf",
  ".pt",
  ".pth",
  ".tflite",
  ".npy",
  ".npz",
  ".bin",
]);

const DATASET_EXTENSIONS = new Set([
  ".parquet",
  ".arrow",
  ".feather",
  ".tfrecord",
  ".jsonl",
  ".ndjson",
  ".csv",
  ".tsv",
]);

const TECHNICAL_LOCK_KEYS = ["id", "revision", "precision", "license", "lineage", "sha256"] as const;

function posixRel(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/") || ".";
}

function readTextSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isApache2LicenseText(text: string): boolean {
  return (
    (/Apache License/i.test(text) && /Version\s+2\.0/i.test(text)) ||
    /\bApache-2\.0\b/i.test(text)
  );
}

function licenseAllowed(license: string): boolean {
  const normalized = license.trim().toLowerCase();
  if ((ALLOWED_THIRD_PARTY_LICENSES as readonly string[]).some((item) => item.toLowerCase() === normalized)) {
    return true;
  }
  const alternatives = normalized.split(/\s+or\s+/u).map((part) => part.trim());
  return (
    alternatives.length > 1 &&
    alternatives.every((part) =>
      (ALLOWED_THIRD_PARTY_LICENSES as readonly string[]).some((item) => item.toLowerCase() === part),
    )
  );
}

function walkFiles(
  dir: string,
  maxDepth = Number.POSITIVE_INFINITY,
  skipDirs: ReadonlySet<string> = SKIP_DIRS,
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (current: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || depth >= maxDepth) continue;
        visit(path, depth + 1);
      } else if (entry.isFile()) {
        out.push(path);
      }
    }
  };
  visit(dir, 0);
  return out.sort();
}

function findLicenseFile(dir: string): string | null {
  for (const name of LICENSE_FILENAMES) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function findNoticeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of NOTICE_FILENAMES) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile() && !found.includes(candidate)) found.push(candidate);
    } catch {
      /* keep looking */
    }
  }
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const upper = entry.name.toUpperCase();
      if (
        (upper.startsWith("THIRD-PARTY") || upper.startsWith("THIRD_PARTY") || upper === "NOTICE" || upper === "NOTICE.MD") &&
        !found.some((file) => basename(file) === entry.name)
      ) {
        found.push(join(dir, entry.name));
      }
    }
  } catch {
    /* directory unreadable */
  }
  return found.sort();
}

function discoverPackageDirs(root: string): string[] {
  const base = join(root, "packages");
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 4) return;
    if (existsSync(join(dir, "package.json"))) {
      out.push(dir);
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || PACKAGE_DISCOVERY_SKIP.has(entry.name)) continue;
      visit(join(dir, entry.name), depth + 1);
    }
  };
  visit(base, 0);
  return out.sort();
}

interface PackageInfo {
  dir: string;
  rel: string;
  manifestPath: string;
  manifest: Record<string, unknown>;
  name: string;
}

function manifestDeps(manifest: Record<string, unknown>): Record<string, unknown> {
  const deps = manifest["dependencies"];
  const optional = manifest["optionalDependencies"];
  return {
    ...(typeof deps === "object" && deps !== null ? (deps as Record<string, unknown>) : {}),
    ...(typeof optional === "object" && optional !== null
      ? (optional as Record<string, unknown>)
      : {}),
  };
}

function collectBundledDependencies(
  pkg: PackageInfo,
  byName: ReadonlyMap<string, PackageInfo>,
): string[] {
  const seenPackages = new Set<string>();
  const external = new Set<string>();
  const visit = (name: string, manifest: Record<string, unknown>): void => {
    if (seenPackages.has(name)) return;
    seenPackages.add(name);
    for (const dep of Object.keys(manifestDeps(manifest)).sort()) {
      if (dep.startsWith("@mocaos/")) {
        const workspace = byName.get(dep);
        if (workspace) visit(dep, workspace.manifest);
      } else {
        external.add(dep);
      }
    }
  };
  visit(pkg.name, pkg.manifest);
  return [...external].sort();
}

function installedDependencyLicense(
  root: string,
  pkgDir: string,
  name: string,
): { license: string | null; source: "installed" | "fallback" | "unknown" } {
  const relSegments = name.split("/");
  for (const base of [root, pkgDir]) {
    const moduleDir = join(base, "node_modules", ...relSegments);
    const manifestPath = join(moduleDir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const text = readTextSafe(manifestPath);
    if (text === null) continue;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const license = typeof parsed["license"] === "string" ? parsed["license"].trim() : "";
      if (license.length > 0) return { license, source: "installed" };
    } catch {
      /* fall through to fallback */
    }
  }
  const fallback = KNOWN_BUNDLED_DEPENDENCY_LICENSES[name];
  if (fallback) return { license: fallback, source: "fallback" };
  return { license: null, source: "unknown" };
}

interface PyprojectMeta {
  hasProject: boolean;
  license: string | null;
  licenseFiles: string[] | null;
}

function parseQuotedValue(raw: string): string | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^["']([^"']*)["']/u);
  if (match && match[1] !== undefined) return match[1];
  return null;
}

function parseTomlStringArray(raw: string): string[] {
  const values: string[] = [];
  for (const match of raw.matchAll(/["']([^"']+)["']/gu)) {
    if (match[1] !== undefined) values.push(match[1]);
  }
  return values;
}

function parsePyprojectMeta(text: string): PyprojectMeta {
  let section = "";
  let hasProject = false;
  let license: string | null = null;
  let licenseFiles: string[] | null = null;
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const trimmed = rawLine.replace(/\s+#.*$/u, "").trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      section = trimmed.slice(1, -1).trim();
      if (section === "project") hasProject = true;
      continue;
    }
    if (section !== "project") continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let rawValue = trimmed.slice(eq + 1).trim();
    if (key === "license") {
      if (rawValue.startsWith("{")) {
        const textMatch = rawValue.match(/\btext\s*=\s*["']([^"']+)["']/u);
        license = textMatch?.[1] ?? null;
      } else {
        license = parseQuotedValue(rawValue);
      }
    } else if (key === "license-files") {
      while (!rawValue.includes("]") && index + 1 < lines.length) {
        index += 1;
        rawValue += ` ${(lines[index] ?? "").trim()}`;
      }
      if (rawValue.startsWith("[")) {
        licenseFiles = parseTomlStringArray(rawValue.slice(rawValue.indexOf("["), rawValue.lastIndexOf("]") + 1));
      } else {
        const single = parseQuotedValue(rawValue);
        licenseFiles = single ? [single] : [];
      }
    }
  }
  return { hasProject, license, licenseFiles };
}

function globPatternRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\\/gu, "/")
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*")
    .replace(/\?/gu, ".");
  return new RegExp(`^${escaped}$`, "u");
}

function matchLicensePatterns(projectDir: string, patterns: readonly string[]): string[] {
  const rootEntries = existsSync(projectDir)
    ? readdirSync(projectDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
    : [];
  const matches = new Set<string>();
  for (const pattern of patterns) {
    const normalized = pattern.replace(/\\/gu, "/");
    if (/[*?]/u.test(normalized)) {
      const regex = globPatternRegex(normalized);
      if (normalized.includes("/")) {
        for (const file of walkFiles(projectDir, 3)) {
          const rel = posixRel(projectDir, file);
          if (regex.test(rel)) matches.add(file);
        }
      } else {
        for (const name of rootEntries) {
          if (regex.test(name)) matches.add(join(projectDir, name));
        }
      }
    } else {
      const candidate = join(projectDir, normalized);
      try {
        if (statSync(candidate).isFile()) matches.add(candidate);
      } catch {
        /* missing */
      }
    }
  }
  return [...matches].sort();
}

function discoverPyprojects(root: string): string[] {
  const found: string[] = [];
  for (const base of [join(root, "packages"), join(root, "apps")]) {
    if (!existsSync(base)) continue;
    for (const file of walkFiles(base, 5, PACKAGE_DISCOVERY_SKIP)) {
      if (basename(file) === "pyproject.toml") found.push(file);
    }
  }
  return [...new Set(found)].sort();
}

function discoverHermesDirs(root: string): string[] {
  const adapters = join(root, "packages", "adapters");
  const out: string[] = [];
  if (!existsSync(adapters)) return out;
  const visit = (dir: string, depth: number): void => {
    if (depth > 3) return;
    const isHermes = basename(dir).toLowerCase() === "hermes";
    if (isHermes || existsSync(join(dir, "plugin.yaml"))) {
      out.push(dir);
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || PACKAGE_DISCOVERY_SKIP.has(entry.name)) continue;
      visit(join(dir, entry.name), depth + 1);
    }
  };
  visit(adapters, 0);
  return out.sort();
}

function discoverDockerfiles(root: string): string[] {
  const found: string[] = [];
  for (const base of [root, join(root, "deploy")]) {
    if (!existsSync(base)) continue;
    for (const file of walkFiles(base, 5)) {
      const name = basename(file);
      if (name === "Dockerfile" || name.startsWith("Dockerfile.") || name.endsWith(".Dockerfile")) {
        found.push(file);
      }
    }
  }
  return [...new Set(found)].sort();
}

interface DockerStage {
  lines: string[];
}

function parseDockerStages(text: string): DockerStage[] {
  const stages: DockerStage[] = [];
  let current: DockerStage | null = null;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*FROM\s+/iu.test(line)) {
      current = { lines: [line] };
      stages.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return stages.length > 0 ? stages : [{ lines: text.split(/\r?\n/u) }];
}

function runDockerChecks(
  root: string,
  file: string,
  add: (severity: LicenseAuditSeverity, code: string, scope: LicenseAuditScope, target: string, message: string) => void,
): void {
  const rel = posixRel(root, file);
  const text = readTextSafe(file) ?? "";
  const stages = parseDockerStages(text);
  const finalStage = stages[stages.length - 1] ?? { lines: [] };
  const finalCopyLines = finalStage.lines.filter((line) => /^\s*(?:COPY|ADD)\s+/iu.test(line));
  const copiesLicense = finalCopyLines.some(
    (line) =>
      /\bLICENSE(?:\.[A-Za-z0-9]+)?\b/iu.test(line) ||
      /^\s*(?:COPY|ADD)\s+(?:--from=\S+\s+)?(?:\.|\$[A-Za-z_]+)\s+(?:\.|\/|[A-Za-z]:)/iu.test(line),
  );
  if (!copiesLicense) {
    add(
      "error",
      "dockerfile_license_missing",
      "docker",
      rel,
      "final image stage must COPY the Apache-2.0 LICENSE file into the image",
    );
  }
  // LABEL values can continue across backslash-joined lines.
  const labelText = finalStage.lines.join("\n");
  const labelMatch = labelText.match(/org\.opencontainers\.image\.licenses\s*=\s*["']?([^"'\s\\]+)/iu);
  if (labelMatch && labelMatch[1] !== undefined && labelMatch[1] !== PRODUCT_LICENSE) {
    add(
      "error",
      "dockerfile_license_label_mismatch",
      "docker",
      rel,
      `image license label must be ${PRODUCT_LICENSE} (found ${labelMatch[1]})`,
    );
  } else if (!labelMatch) {
    add(
      "warning",
      "dockerfile_license_label_missing",
      "docker",
      rel,
      `image does not declare org.opencontainers.image.licenses="${PRODUCT_LICENSE}"`,
    );
  }
  for (const line of finalCopyLines) {
    if (/\b(?:\.onnx|\.safetensors|\.gguf|\.pt|\.pth|\.parquet|\.arrow|\.jsonl|\.csv)\b/iu.test(line)) {
      add(
        "error",
        "dockerfile_bundles_external_asset",
        "models",
        rel,
        "final image COPY must not bundle optional model weights or datasets",
      );
    }
  }
}

function scanExternalAssetDir(
  root: string,
  kind: "models" | "datasets",
  add: (severity: LicenseAuditSeverity, code: string, scope: LicenseAuditScope, target: string, message: string) => void,
): string[] {
  const dir = join(root, kind);
  if (!existsSync(dir)) return [];
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [];
  const extensions = kind === "models" ? MODEL_WEIGHT_EXTENSIONS : DATASET_EXTENSIONS;
  const files = walkFiles(dir, 4);
  const assets = files
    .filter((file) => extensions.has(extname(file).toLowerCase()))
    .map((file) => posixRel(root, file));
  const hasLicense = files.some((file) => {
    const name = basename(file).toUpperCase();
    return (
      name.startsWith("LICENSE") ||
      name.startsWith("COPYING") ||
      name.startsWith("NOTICE") ||
      name.startsWith("THIRD-PARTY") ||
      name.startsWith("THIRD_PARTY")
    );
  });
  if (files.length > 0 && !hasLicense) {
    add(
      "error",
      kind === "models" ? "external_models_license_missing" : "external_datasets_license_missing",
      "models",
      kind,
      `optional external ${kind} directory must carry its own LICENSE/NOTICE describing third-party terms`,
    );
  }
  return assets;
}

function validateModelsLock(
  root: string,
  add: (severity: LicenseAuditSeverity, code: string, scope: LicenseAuditScope, target: string, message: string) => void,
): void {
  const path = join(root, MODELS_LOCK_FILENAME);
  if (!existsSync(path)) return;
  const text = readTextSafe(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text ?? "");
  } catch {
    add("error", "models_lock_invalid_json", "models", MODELS_LOCK_FILENAME, "models.lock is not valid JSON");
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    add("error", "models_lock_invalid", "models", MODELS_LOCK_FILENAME, "models.lock must be a JSON object");
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (record["schema"] !== MODELS_LOCK_SCHEMA) {
    add(
      "error",
      "models_lock_schema_mismatch",
      "models",
      MODELS_LOCK_FILENAME,
      `models.lock schema must be ${MODELS_LOCK_SCHEMA}`,
    );
  }
  if (record["productLicense"] !== undefined && record["productLicense"] !== PRODUCT_LICENSE) {
    add(
      "error",
      "models_lock_product_license_mismatch",
      "models",
      MODELS_LOCK_FILENAME,
      `models.lock productLicense must be ${PRODUCT_LICENSE}`,
    );
  }
  if (record["weightsBundled"] !== undefined && record["weightsBundled"] !== false) {
    add(
      "error",
      "models_lock_weights_bundled",
      "models",
      MODELS_LOCK_FILENAME,
      "models.lock must declare weightsBundled=false (optional external weights)",
    );
  }
  const models = record["models"];
  if (!Array.isArray(models)) {
    add("error", "models_lock_models_missing", "models", MODELS_LOCK_FILENAME, "models.lock must contain a models array");
    return;
  }
  const actualPrecision = new Map<string, ModelPrecision>();
  for (const metadata of OPTIONAL_MODEL_METADATA) actualPrecision.set(metadata.id, metadata.precision);
  const seen = new Set<string>();
  models.forEach((rawEntry, index) => {
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      add("error", "models_lock_entry_invalid", "models", MODELS_LOCK_FILENAME, `models[${index}] must be an object`);
      return;
    }
    const entry = rawEntry as Record<string, unknown>;
    for (const key of TECHNICAL_LOCK_KEYS) {
      const value = entry[key];
      if (typeof value !== "string" || value.trim().length === 0) {
        add(
          "error",
          "models_lock_entry_invalid",
          "models",
          MODELS_LOCK_FILENAME,
          `models[${index}].${key} must be a non-empty string`,
        );
      }
    }
    const sha = typeof entry["sha256"] === "string" ? entry["sha256"] : "";
    if (!/^[0-9a-fA-F]{64}$/u.test(sha)) {
      add(
        "error",
        "models_lock_checksum_invalid",
        "models",
        MODELS_LOCK_FILENAME,
        `models[${index}].sha256 must be a 64-character SHA-256 hex digest`,
      );
    }
    const precision = normalizePrecision(entry["precision"]);
    if (!precision) {
      add(
        "error",
        "models_lock_precision_invalid",
        "models",
        MODELS_LOCK_FILENAME,
        `models[${index}].precision must be one of ${MODEL_PRECISIONS.join(", ")}`,
      );
    }
    const id = typeof entry["id"] === "string" ? entry["id"] : "";
    const revision = typeof entry["revision"] === "string" ? entry["revision"] : "";
    if (precision && id && actualPrecision.has(id) && actualPrecision.get(id) !== precision) {
      add(
        "error",
        "models_lock_precision_mismatch",
        "models",
        MODELS_LOCK_FILENAME,
        `models[${index}] ${id} pins ${precision}, but runtime code uses ${actualPrecision.get(id)}`,
      );
    }
    if (
      entry["bundled"] === true ||
      entry["weightsIncluded"] === true ||
      entry["optional"] === false
    ) {
      add(
        "error",
        "models_lock_separation_invalid",
        "models",
        MODELS_LOCK_FILENAME,
        `models[${index}] must represent optional external weights (not bundled)`,
      );
    }
    const key = `${id}@${revision}:${String(entry["precision"])}`;
    if (seen.has(key)) {
      add("error", "models_lock_duplicate", "models", MODELS_LOCK_FILENAME, `duplicate models.lock entry: ${key}`);
    }
    seen.add(key);
  });
}

/**
 * Audit a repository tree for Apache-2.0 distribution compliance. Returns
 * deterministic structured findings; `ok` is true only when no error-level
 * finding remains.
 */
export function auditDistributionCompliance(repoRoot: string): DistributionComplianceReport {
  const root = resolve(repoRoot);
  const findings: LicenseAuditFinding[] = [];
  const add = (
    severity: LicenseAuditSeverity,
    code: string,
    scope: LicenseAuditScope,
    target: string,
    message: string,
  ): void => {
    findings.push({ code, scope, severity, target, message });
  };

  const checked: DistributionComplianceReport["checked"] = {
    rootLicense: false,
    npmPackages: [],
    pythonProjects: [],
    hermesPlugins: [],
    dockerfiles: [],
    productModelWeights: [],
    productDatasets: [],
    externalModelAssets: [],
    externalDatasetAssets: [],
  };

  // 1. Root LICENSE
  const rootLicenseText = readTextSafe(join(root, "LICENSE"));
  if (rootLicenseText === null) {
    add("error", "root_license_missing", "repository", "LICENSE", "repository root LICENSE is missing");
  } else {
    checked.rootLicense = true;
    if (!isApache2LicenseText(rootLicenseText)) {
      add(
        "error",
        "root_license_not_apache_2_0",
        "repository",
        "LICENSE",
        `repository root LICENSE must be ${PRODUCT_LICENSE}`,
      );
    }
  }

  // 2. Releasable npm packages
  const packages: PackageInfo[] = [];
  const packageDirs = discoverPackageDirs(root);
  for (const dir of packageDirs) {
    const rel = posixRel(root, dir);
    const manifestPath = join(dir, "package.json");
    const manifestText = readTextSafe(manifestPath);
    let manifest: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(manifestText ?? "") as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        manifest = parsed as Record<string, unknown>;
      } else {
        add("error", "npm_manifest_invalid", "npm", rel, "package.json must contain a JSON object");
      }
    } catch {
      add("error", "npm_manifest_invalid", "npm", rel, "package.json is not valid JSON");
    }
    const name =
      typeof manifest["name"] === "string" && manifest["name"].trim().length > 0
        ? manifest["name"]
        : rel;
    packages.push({ dir, rel, manifestPath, manifest, name });
    checked.npmPackages.push(rel);
  }
  const packagesByName = new Map(packages.map((pkg) => [pkg.name, pkg]));

  const bundledThirdParty: BundledThirdPartyObservation[] = [];
  for (const pkg of packages) {
    if (pkg.manifest["license"] !== PRODUCT_LICENSE) {
      add(
        "error",
        "npm_license_field_mismatch",
        "npm",
        pkg.rel,
        `package license must be ${PRODUCT_LICENSE} (found ${String(pkg.manifest["license"])})`,
      );
    }
    const licensePath = findLicenseFile(pkg.dir);
    if (licensePath === null) {
      add(
        "error",
        "npm_license_missing",
        "npm",
        `${pkg.rel}/LICENSE`,
        "releasable npm package must contain the Apache-2.0 LICENSE file",
      );
    } else {
      const licenseText = readTextSafe(licensePath) ?? "";
      if (!isApache2LicenseText(licenseText)) {
        add(
          "error",
          "npm_license_not_apache_2_0",
          "npm",
          posixRel(root, licensePath),
          `package LICENSE must be ${PRODUCT_LICENSE}`,
        );
      }
    }

    for (const dependency of collectBundledDependencies(pkg, packagesByName)) {
      const licenseInfo = installedDependencyLicense(root, pkg.dir, dependency);
      const license = licenseInfo.license ?? "UNKNOWN";
      assertBundledDependency: {
        if (licenseInfo.license === null) {
          add(
            "error",
            "bundled_dependency_license_unknown",
            "third_party",
            pkg.rel,
            `bundled dependency ${dependency} has no resolvable license metadata or known fallback`,
          );
        } else if (!licenseAllowed(licenseInfo.license)) {
          add(
            "error",
            "bundled_dependency_license_not_allowed",
            "third_party",
            pkg.rel,
            `bundled dependency ${dependency} uses ${licenseInfo.license}, outside the allowlist (${ALLOWED_THIRD_PARTY_LICENSES.join(", ")})`,
          );
        }
        const noticeFiles = findNoticeFiles(pkg.dir);
        if (noticeFiles.length === 0) {
          add(
            "error",
            "bundled_dependency_notice_missing",
            "third_party",
            `${pkg.rel}/THIRD-PARTY-NOTICES.md`,
            `bundled dependency ${dependency} (${license}) requires a third-party notice in ${pkg.rel}`,
          );
          bundledThirdParty.push({ packageName: pkg.rel, dependency, license, notice: null, ok: false });
          break assertBundledDependency;
        }
        const noticeText = noticeFiles.map((file) => readTextSafe(file) ?? "").join("\n");
        const noticeRel = posixRel(root, noticeFiles[0] ?? "");
        const mentionsDependency = noticeText.toLowerCase().includes(dependency.toLowerCase());
        const mentionsLicense =
          licenseInfo.license !== null &&
          noticeText.toLowerCase().includes(licenseInfo.license.toLowerCase());
        if (!mentionsDependency || !mentionsLicense) {
          add(
            "error",
            "bundled_dependency_notice_incomplete",
            "third_party",
            noticeRel,
            `third-party notice for ${dependency} must name ${dependency} and its ${license} license`,
          );
          bundledThirdParty.push({ packageName: pkg.rel, dependency, license, notice: noticeRel, ok: false });
          break assertBundledDependency;
        }
        if (
          licenseInfo.license === "MIT" &&
          (!/copyright/iu.test(noticeText) || !/permission is hereby granted/iu.test(noticeText))
        ) {
          add(
            "warning",
            "bundled_dependency_notice_copyright_missing",
            "third_party",
            noticeRel,
            `MIT notice for ${dependency} should include the copyright and permission text`,
          );
        }
        bundledThirdParty.push({ packageName: pkg.rel, dependency, license, notice: noticeRel, ok: true });
      }
    }
  }

  // 3. Python wheel metadata
  for (const pyproject of discoverPyprojects(root)) {
    const projectDir = dirname(pyproject);
    const rel = posixRel(root, projectDir);
    checked.pythonProjects.push(rel);
    const meta = parsePyprojectMeta(readTextSafe(pyproject) ?? "");
    if (!meta.hasProject) {
      add("error", "python_project_section_missing", "python", posixRel(root, pyproject), "pyproject.toml must declare a [project] section");
    }
    if (meta.license === null) {
      add("error", "python_license_missing", "python", posixRel(root, pyproject), `[project] license must be ${PRODUCT_LICENSE}`);
    } else if (meta.license !== PRODUCT_LICENSE) {
      add(
        "error",
        "python_license_mismatch",
        "python",
        posixRel(root, pyproject),
        `[project] license must be ${PRODUCT_LICENSE} (found ${meta.license})`,
      );
    }
    if (meta.licenseFiles === null) {
      add(
        "error",
        "python_license_files_missing",
        "python",
        posixRel(root, pyproject),
        '[project] license-files = ["LICENSE"] is required for wheel metadata',
      );
    } else if (meta.licenseFiles.length === 0) {
      add("error", "python_license_files_empty", "python", posixRel(root, pyproject), "[project] license-files must list at least one file");
    } else {
      const matched = matchLicensePatterns(projectDir, meta.licenseFiles);
      if (matched.length === 0) {
        add(
          "error",
          "python_license_file_missing",
          "python",
          `${rel}/${meta.licenseFiles.join(", ")}`,
          `license-files patterns (${meta.licenseFiles.join(", ")}) match no file in ${rel}`,
        );
      } else {
        const hasApache = matched.some((file) => isApache2LicenseText(readTextSafe(file) ?? ""));
        if (!hasApache) {
          add(
            "error",
            "python_license_not_apache_2_0",
            "python",
            posixRel(root, matched[0] ?? projectDir),
            `wheel license file must contain ${PRODUCT_LICENSE} text`,
          );
        }
      }
    }
  }

  // 4. Hermes plugin directories
  for (const dir of discoverHermesDirs(root)) {
    const rel = posixRel(root, dir);
    checked.hermesPlugins.push(rel);
    const licensePath = findLicenseFile(dir);
    if (licensePath === null) {
      add(
        "error",
        "hermes_license_missing",
        "hermes",
        `${rel}/LICENSE`,
        "Hermes plugin directory must contain the Apache-2.0 LICENSE file",
      );
    } else if (!isApache2LicenseText(readTextSafe(licensePath) ?? "")) {
      add(
        "error",
        "hermes_license_not_apache_2_0",
        "hermes",
        posixRel(root, licensePath),
        `Hermes plugin LICENSE must be ${PRODUCT_LICENSE}`,
      );
    }
    const pluginYaml = readTextSafe(join(dir, "plugin.yaml"));
    if (pluginYaml !== null) {
      const match = pluginYaml.match(/^license:\s*(.+)$/mu);
      const declared = match?.[1]?.trim().replace(/^["']|["']$/gu, "") ?? null;
      if (declared === null) {
        add("warning", "hermes_manifest_license_missing", "hermes", `${rel}/plugin.yaml`, "plugin.yaml does not declare license");
      } else if (declared !== PRODUCT_LICENSE) {
        add(
          "error",
          "hermes_manifest_license_mismatch",
          "hermes",
          `${rel}/plugin.yaml`,
          `plugin.yaml license must be ${PRODUCT_LICENSE} (found ${declared})`,
        );
      }
    }
    const catalog = readTextSafe(join(dir, "plugin-catalog-entry.yaml"));
    if (catalog !== null) {
      const match = catalog.match(/^license:\s*(.+)$/mu);
      const declared = match?.[1]?.trim().replace(/^["']|["']$/gu, "") ?? null;
      if (declared !== null && declared !== PRODUCT_LICENSE) {
        add(
          "error",
          "hermes_catalog_license_mismatch",
          "hermes",
          `${rel}/plugin-catalog-entry.yaml`,
          `catalog entry license must be ${PRODUCT_LICENSE} (found ${declared})`,
        );
      }
    }
  }

  // 5. Dockerfiles
  for (const dockerfile of discoverDockerfiles(root)) {
    checked.dockerfiles.push(posixRel(root, dockerfile));
    runDockerChecks(root, dockerfile, add);
  }

  // 6. Product tree separation from optional external weights/datasets
  for (const base of [join(root, "packages"), join(root, "apps"), join(root, "deploy")]) {
    if (!existsSync(base)) continue;
    for (const file of walkFiles(base)) {
      const ext = extname(file).toLowerCase();
      const rel = posixRel(root, file);
      if (MODEL_WEIGHT_EXTENSIONS.has(ext)) {
        checked.productModelWeights.push(rel);
        add(
          "error",
          "model_weights_in_product_tree",
          "models",
          rel,
          "optional external model weights must stay outside Apache-2.0 product packages/apps/deploy trees",
        );
      } else if (DATASET_EXTENSIONS.has(ext)) {
        checked.productDatasets.push(rel);
        add(
          "error",
          "dataset_in_product_tree",
          "models",
          rel,
          "optional external datasets must stay outside Apache-2.0 product packages/apps/deploy trees",
        );
      }
    }
  }
  checked.externalModelAssets = scanExternalAssetDir(root, "models", add);
  checked.externalDatasetAssets = scanExternalAssetDir(root, "datasets", add);
  validateModelsLock(root, add);

  // Deterministic output
  checked.npmPackages.sort();
  checked.pythonProjects.sort();
  checked.hermesPlugins.sort();
  checked.dockerfiles.sort();
  checked.productModelWeights.sort();
  checked.productDatasets.sort();
  checked.externalModelAssets.sort();
  checked.externalDatasetAssets.sort();
  bundledThirdParty.sort(
    (a, b) =>
      a.packageName.localeCompare(b.packageName) || a.dependency.localeCompare(b.dependency),
  );
  findings.sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.target.localeCompare(b.target) ||
      a.code.localeCompare(b.code) ||
      a.message.localeCompare(b.message),
  );
  const errorCount = findings.filter((finding) => finding.severity === "error").length;
  const warningCount = findings.filter((finding) => finding.severity === "warning").length;

  return {
    schema: LICENSE_AUDIT_SCHEMA,
    ok: errorCount === 0,
    repoRoot: root,
    checked,
    bundledThirdParty,
    findings,
    errorCount,
    warningCount,
  };
}

if (import.meta.main) {
  const positional = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
  const target = positional ?? process.cwd();
  const report = auditDistributionCompliance(target);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
