/**
 * Wave 110 Lane 3 — installed cross-language and wire parity verifier
 * (`cortex/p110-language@1`) over all 84 frozen `p99-wire.json` vectors.
 *
 * Both required runtimes consume identical corpus bytes through installed
 * artifacts: a tarball-installed Bun consumer (`@mocaos/cortex-core`,
 * `@mocaos/cortex-client`) and a wheel-installed Python consumer
 * (`cortex_memory`). Workspace source resolution is rejected. Rust/native
 * `cortexd` is explicitly recorded as uncompiled and source-reviewed only.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { loadWireCases, type WireCaseFamily } from "./p99-wire.ts";
import {
  P111_FINALIZER_PARITY_SCHEMA,
  P111_QUANTITY_PARITY_PATH,
  P111_QUANTITY_PARITY_SCHEMA,
  runP111FinalizerParity,
  verifyP111FinalizerParity,
  type P111FinalizerParityReceipt,
} from "./p111-finalizer-parity.ts";

export const P110_LANGUAGE_SCHEMA = "cortex/p110-language@1" as const;
// Pinned Wave 111 corpus path: evals/conformance/fixtures/p111-quantity-parity.json
export const P110_QUANTITY_PARITY_PATH: string = P111_QUANTITY_PARITY_PATH;
export const P110_QUANTITY_PARITY_SHA256 =
  "3ff7ea44fdae7990a7b9a098dc196a29da7a6d8573c4c7d8ddf34e4f68e090b6";
export const P110_QUANTITY_PARITY_SCHEMA = P111_QUANTITY_PARITY_SCHEMA;
export const P110_QUANTITY_PARITY_TOTAL = 91;
export const P110_QUANTITY_PARITY_CATEGORY_COUNTS: Readonly<Record<string, number>> = {
  context_comparability: 10,
  currency_separation: 10,
  exact_unit_conversion: 16,
  inequality_bounds: 18,
  malformed_ambiguous_non_conflicts: 10,
  negation_polarity: 9,
  range_intersection: 12,
  unit_conversion_contested: 6,
};
export const P110_P111_FENCE_VECTOR_COUNT = 4;
export const P110_P111_OMISSION_VECTOR_COUNT = 4;
export const P110_P111_RUNTIME_VECTOR_COUNT = 8;
export const P110_WIRE_CORPUS_PATH = "evals/conformance/fixtures/p99-wire.json";
export const P110_WIRE_CORPUS_SHA256 =
  "aa61a1c2b3530f578615c050acc1717e3a6039446df69f86d21f3c4365c2811d";
export const P110_WIRE_TOTAL = 84;
export const P110_WIRE_FAMILY_COUNTS: Readonly<Record<string, number>> = {
  answer: 26,
  fence: 15,
  resolution: 19,
  restrictions: 24,
};
export const P110_RUNTIMES = ["bun", "python"] as const;
export const P110_RUST_STATUS = "uncompiled_source_reviewed_only" as const;

export interface WireObservation {
  ok: boolean;
  code?: string;
  rendered?: string;
  unsupported?: boolean;
}

export interface LoadedModuleProvenance {
  name: string;
  path: string;
  realpath: string;
}

export interface InstalledProvenance {
  runtime: "bun" | "python";
  artifactKind: "tarball" | "wheel";
  artifactPath: string;
  artifactSha256: string;
  consumerDir: string;
  modulePath: string;
  moduleRealpath: string;
  packageName: string;
  packageVersion: string;
  loadedModules: LoadedModuleProvenance[];
  workspacePathsRejected?: string[];
}

export interface RuntimeVectorResult {
  id: string;
  family: WireCaseFamily;
  observation: WireObservation;
  canonicalBytes: string;
  canonicalSha256: string;
  expectedMatched: boolean;
}

export interface RuntimeMatrixOutput {
  runtime: "bun" | "python";
  vectorCount: number;
  familyCounts: Record<string, number>;
  vectors: RuntimeVectorResult[];
  matrixCanonicalBytes: string;
  matrixCanonicalSha256: string;
  provenance: InstalledProvenance;
  childStatus: number;
  childExitCode: number;
  timedOut: boolean;
}

export interface RustStatus {
  status: typeof P110_RUST_STATUS;
  compiled: false;
  vectorsVerified: 0;
  sourceFilesReviewed: string[];
  reasons: string[];
}

export interface QuantityParityGateResult {
  activated: boolean;
  passed: boolean;
  schema: typeof P111_QUANTITY_PARITY_SCHEMA;
  fixturePath: string;
  fixtureSha256: string;
  fixtureShaMatched: boolean;
  expectedVectors: 91;
  observedVectors: number;
  countMatched: boolean;
  categoryCounts: Record<string, number>;
  categoryCountsMatched: boolean;
  uniqueIds: boolean;
  fixtureValid: boolean;
  p111Schema: typeof P111_FINALIZER_PARITY_SCHEMA;
  p111Ok: boolean;
  p111Reasons: string[];
  p111FixtureShaMatched: boolean;
  quantityVectorsCompared: number;
  quantityExpectedMatched: boolean;
  quantityBunPythonIdentical: boolean;
  quantityMismatchedIds: string[];
  canonicalVectorCount: number;
  fenceIdentical: boolean;
  omissionIdentical: boolean;
  bunRuntimeOk: boolean;
  pythonRuntimeOk: boolean;
  reasons: string[];
}

export interface LanguageVerificationReceipt {
  schema: typeof P110_LANGUAGE_SCHEMA;
  ok: boolean;
  passed: boolean;
  vectorsTotal: 84;
  familyCounts: Record<string, number>;
  bun: RuntimeMatrixOutput;
  python: RuntimeMatrixOutput;
  parity: {
    vectorsCompared: number;
    verdictsIdentical: boolean;
    canonicalBytesIdentical: boolean;
    mismatchedVectors: Array<{
      id: string;
      bun: RuntimeVectorResult | null;
      python: RuntimeVectorResult | null;
      reasons: string[];
    }>;
    expectedMismatches: Array<{ id: string; reasons: string[] }>;
  };
  provenance: {
    bunInstalled: boolean;
    pythonInstalled: boolean;
    workspaceOnlyImportsRejected: boolean;
    errors: string[];
  };
  rust: RustStatus;
  reasons: string[];
  evidenceDigests: Record<string, string>;
  quantityParity: QuantityParityGateResult;
}

export interface P110LanguageOptions {
  repoRoot?: string;
  corpusPath?: string;
  bunTarballs: string[];
  bunConsumerDir?: string;
  pythonWheel: string;
  pythonSiteDir?: string;
  workDir?: string;
  timeoutsMs?: { bun?: number; python?: number };
  env?: Record<string, string>;
  keepTemp?: boolean;
  quantityParityPath?: string;
  p111ParentRoot?: string;
  p111CandidateRoot?: string;
  p111TscBin?: string;
  p111Receipt?: unknown;
  p111WorkDir?: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const VERSION = "2.3.6";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function normalizeObservation(value: unknown): WireObservation | null {
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) {
    if (!["ok", "code", "rendered", "unsupported"].includes(key)) return null;
  }
  if (typeof value["ok"] !== "boolean") return null;
  const observation: WireObservation = { ok: value["ok"] };
  if (Object.prototype.hasOwnProperty.call(value, "code")) {
    if (!isNonEmptyString(value["code"])) return null;
    observation.code = value["code"];
  }
  if (Object.prototype.hasOwnProperty.call(value, "rendered")) {
    if (typeof value["rendered"] !== "string") return null;
    observation.rendered = value["rendered"];
  }
  if (Object.prototype.hasOwnProperty.call(value, "unsupported")) {
    if (typeof value["unsupported"] !== "boolean") return null;
    observation.unsupported = value["unsupported"];
  }
  if (observation.ok && observation.code !== undefined) return null;
  if (!observation.ok && (observation.code === undefined || observation.code.trim().length === 0)) {
    return null;
  }
  return observation;
}

/** Fixed-order canonical observation serialization shared byte-for-byte with Python. */
export function canonicalObservationBytes(observation: WireObservation): string {
  const parts: string[] = [];
  for (const key of ["ok", "code", "rendered", "unsupported"] as const) {
    const value = observation[key];
    if (value === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
  }
  return `{${parts.join(",")}}`;
}

export function rustUncompiledMarker(sourceFiles?: string[]): RustStatus {
  const defaults = [
    "native/cortexd/Cargo.toml",
    "native/cortexd/Cargo.lock",
    "native/cortexd/rust-toolchain.toml",
    "native/cortexd/src/engine.rs",
    "native/cortexd/src/recall_compat.rs",
    "native/cortexd/README.md",
  ];
  const files =
    Array.isArray(sourceFiles) && sourceFiles.length > 0
      ? [...sourceFiles]
      : defaults;
  return {
    status: P110_RUST_STATUS,
    compiled: false,
    vectorsVerified: 0,
    sourceFilesReviewed: files,
    reasons: [
      "rustc/cargo toolchain is not installed on the qualification host; native/cortexd is uncompiled",
      "source review only: no binary exists, no build/test receipt exists, and no 84/84 parity is claimed",
    ],
  };
}

function workspacePathError(repoRoot: string, candidate: string, label: string): string | null {
  const resolvedCandidate = resolve(candidate);
  const resolvedRepo = resolve(repoRoot);
  if (isContained(resolvedRepo, resolvedCandidate)) {
    if (resolvedCandidate.includes("/packages/") || resolvedCandidate.includes("\\packages\\")) {
      return `${label}: workspace packages source path rejected (${resolvedCandidate})`;
    }
    if (resolvedCandidate.includes("/evals/") || resolvedCandidate.includes("/node_modules/")) {
      return `${label}: workspace-only path rejected (${resolvedCandidate})`;
    }
    return `${label}: workspace path under repoRoot rejected (${resolvedCandidate})`;
  }
  if (
    resolvedCandidate.includes("/packages/sdk/src") ||
    resolvedCandidate.includes("/packages/core/src") ||
    resolvedCandidate.includes("/packages/sdk-python") ||
    resolvedCandidate.includes("/packages/python/src")
  ) {
    return `${label}: workspace packages source path rejected (${resolvedCandidate})`;
  }
  return null;
}

export function validateInstalledProvenance(
  raw: unknown,
  options: { repoRoot: string; consumerRoot: string },
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ["provenance must be an object"] };
  if (typeof options.repoRoot !== "string" || typeof options.consumerRoot !== "string") {
    return { ok: false, errors: ["provenance validation requires repoRoot and consumerRoot"] };
  }
  const runtime = raw["runtime"];
  if (runtime !== "bun" && runtime !== "python") {
    errors.push(`provenance runtime must be bun or python, got ${String(runtime)}`);
  }
  const artifactKind = raw["artifactKind"];
  if (runtime === "bun" && artifactKind !== "tarball") {
    errors.push("bun provenance artifactKind must be tarball");
  }
  if (runtime === "python" && artifactKind !== "wheel") {
    errors.push("python provenance artifactKind must be wheel");
  }
  const artifactPath = raw["artifactPath"];
  const artifactSha256 = raw["artifactSha256"];
  if (!isNonEmptyString(artifactPath)) {
    errors.push("provenance artifactPath is missing");
  } else {
    const expectedExt = runtime === "python" ? ".whl" : ".tgz";
    if (!artifactPath.endsWith(expectedExt)) {
      errors.push(`provenance artifactPath must end with ${expectedExt}`);
    }
    if (existsSync(artifactPath)) {
      const actual = sha256Hex(readFileSync(artifactPath));
      if (artifactSha256 !== actual) {
        errors.push(`provenance artifactSha256 mismatch for ${basename(artifactPath)}`);
      }
    } else {
      errors.push(`provenance artifactPath does not exist: ${basename(artifactPath)}`);
    }
  }
  if (typeof artifactSha256 !== "string" || !SHA256_HEX.test(artifactSha256)) {
    errors.push("provenance artifactSha256 must be 64 lowercase hex");
  }
  const consumerRoot = resolve(options.consumerRoot);
  const consumerDirRaw = raw["consumerDir"];
  if (!isNonEmptyString(consumerDirRaw)) {
    errors.push("provenance consumerDir is missing");
  } else {
    const consumerDir = resolve(consumerDirRaw);
    if (!isContained(consumerRoot, consumerDir)) {
      errors.push(
        `provenance consumerDir ${consumerDir} is not contained in consumer root ${consumerRoot}`,
      );
    }
    const wsErr = workspacePathError(options.repoRoot, consumerDir, "consumerDir");
    if (wsErr) errors.push(wsErr);
  }
  const modulePath = raw["modulePath"];
  const moduleRealpath = raw["moduleRealpath"];
  if (!isNonEmptyString(modulePath)) errors.push("provenance modulePath is missing");
  if (!isNonEmptyString(moduleRealpath)) {
    errors.push("provenance moduleRealpath is missing");
  } else {
    const resolvedModule = resolve(moduleRealpath);
    if (!isContained(consumerRoot, resolvedModule)) {
      errors.push(
        `provenance moduleRealpath ${resolvedModule} is not contained in installed consumer root`,
      );
    }
    const wsErr = workspacePathError(options.repoRoot, resolvedModule, "moduleRealpath");
    if (wsErr) errors.push(wsErr);
    if (existsSync(moduleRealpath)) {
      try {
        const real = realpathSync(moduleRealpath);
        if (!isContained(consumerRoot, real)) {
          errors.push(`provenance moduleRealpath resolves outside consumer root`);
        }
      } catch {
        // ignore unreadable metadata; contained-path checks still apply
      }
    }
  }
  const packageName = raw["packageName"];
  const packageVersion = raw["packageVersion"];
  if (!isNonEmptyString(packageName)) {
    errors.push("provenance packageName is missing");
  } else if (runtime === "python") {
    if (!/mocaos[-_]cortex/iu.test(packageName)) {
      errors.push(`python provenance packageName must be mocaos-cortex, got ${packageName}`);
    }
  } else if (!/@mocaos\/cortex/iu.test(packageName)) {
    errors.push(`bun provenance packageName must be @mocaos/cortex-*, got ${packageName}`);
  }
  if (packageVersion !== VERSION) {
    errors.push(`provenance packageVersion must be ${VERSION}, got ${String(packageVersion)}`);
  }
  const loadedModules = raw["loadedModules"];
  if (!Array.isArray(loadedModules) || loadedModules.length === 0) {
    errors.push("provenance loadedModules must be a non-empty array");
  } else {
    for (let index = 0; index < loadedModules.length; index += 1) {
      const entry = loadedModules[index];
      if (!isRecord(entry)) {
        errors.push(`loadedModules[${index}] is not an object`);
        continue;
      }
      const path = entry["path"];
      const realpath = entry["realpath"];
      if (!isNonEmptyString(path) || !isNonEmptyString(realpath)) {
        errors.push(`loadedModules[${index}] missing path/realpath`);
        continue;
      }
      const resolvedReal = resolve(realpath);
      if (!isContained(consumerRoot, resolvedReal)) {
        errors.push(
          `loadedModules[${index}] realpath ${resolvedReal} is outside installed consumer root`,
        );
      }
      const wsErr = workspacePathError(options.repoRoot, resolvedReal, `loadedModules[${index}]`);
      if (wsErr) errors.push(wsErr);
      const wsPathErr = workspacePathError(options.repoRoot, path, `loadedModules[${index}].path`);
      if (wsPathErr) errors.push(wsPathErr);
      if (runtime === "python" && !String(entry["name"] ?? "").includes("cortex_memory")) {
        errors.push(`python loadedModules[${index}] must be cortex_memory module`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function normalizeFamilyCounts(vectors: readonly RuntimeVectorResult[]): Record<string, number> {
  const counts: Record<string, number> = { answer: 0, fence: 0, resolution: 0, restrictions: 0 };
  for (const vector of vectors) {
    counts[vector.family] = (counts[vector.family] ?? 0) + 1;
  }
  return counts;
}

function validateRuntimeMatrix(
  runtime: "bun" | "python",
  raw: unknown,
  corpusCases: readonly { id: string; family: WireCaseFamily; expected: { ok: boolean; code?: string; rendered?: string } }[],
  repoRoot: string,
  consumerRoot: string,
  reasons: string[],
): {
  matrix: RuntimeMatrixOutput;
  vectors: RuntimeVectorResult[];
  byId: Map<string, RuntimeVectorResult>;
  provenanceOk: boolean;
  provenanceErrors: string[];
  expectedMismatches: Array<{ id: string; reasons: string[] }>;
} {
  const corpusIds = new Set(corpusCases.map((entry) => entry.id));
  const corpusById = new Map(corpusCases.map((entry) => [entry.id, entry]));
  const provenanceErrors: string[] = [];
  if (!isRecord(raw)) {
    reasons.push(`${runtime}: runtime matrix output is missing or malformed`);
    const emptyProvenance: InstalledProvenance = {
      runtime,
      artifactKind: runtime === "bun" ? "tarball" : "wheel",
      artifactPath: "",
      artifactSha256: "",
      consumerDir: consumerRoot,
      modulePath: "",
      moduleRealpath: "",
      packageName: runtime === "bun" ? "@mocaos/cortex-client" : "mocaos-cortex",
      packageVersion: "",
      loadedModules: [],
    };
    const emptyMatrix: RuntimeMatrixOutput = {
      runtime,
      vectorCount: 0,
      familyCounts: {},
      vectors: [],
      matrixCanonicalBytes: "",
      matrixCanonicalSha256: "",
      provenance: emptyProvenance,
      childStatus: 1,
      childExitCode: 1,
      timedOut: false,
    };
    return {
      matrix: emptyMatrix,
      vectors: [],
      byId: new Map(),
      provenanceOk: false,
      provenanceErrors: [...provenanceErrors],
      expectedMismatches: [],
    };
  }
  if (raw["runtime"] !== runtime) {
    reasons.push(`${runtime}: runtime field mismatch (${String(raw["runtime"])})`);
  }
  if (raw["timedOut"] !== false) reasons.push(`${runtime}: child timed out`);
  if (raw["childExitCode"] !== 0) {
    reasons.push(`${runtime}: child exit code ${String(raw["childExitCode"])} is not 0`);
  }
  if (raw["childStatus"] !== 0) {
    reasons.push(`${runtime}: child status ${String(raw["childStatus"])} is not 0`);
  }
  const rawVectors = raw["vectors"];
  const vectors: RuntimeVectorResult[] = [];
  const byId = new Map<string, RuntimeVectorResult>();
  const expectedMismatches: Array<{ id: string; reasons: string[] }> = [];
  if (!Array.isArray(rawVectors)) {
    reasons.push(`${runtime}: vectors array is missing`);
  } else {
    for (let index = 0; index < rawVectors.length; index += 1) {
      const rawVector = rawVectors[index];
      if (!isRecord(rawVector)) {
        reasons.push(`${runtime}: vector[${index}] malformed`);
        continue;
      }
      const id = rawVector["id"];
      if (!isNonEmptyString(id)) {
        reasons.push(`${runtime}: vector[${index}] missing id`);
        continue;
      }
      if (byId.has(id)) {
        reasons.push(`${runtime}: duplicate vector id ${id}`);
        continue;
      }
      const caseEntry = corpusById.get(id);
      if (!caseEntry) {
        reasons.push(`${runtime}: unexpected vector id ${id} not in corpus`);
        continue;
      }
      const family = rawVector["family"];
      if (family !== caseEntry.family) {
        reasons.push(`${runtime}: vector ${id} family mismatch (${String(family)})`);
      }
      const observation = normalizeObservation(rawVector["observation"]);
      if (observation === null) {
        reasons.push(`${runtime}: vector ${id} observation malformed`);
        continue;
      }
      if (observation.unsupported === true) {
        reasons.push(`${runtime}: vector ${id} reports unsupported:true`);
      }
      const computedBytes = canonicalObservationBytes(observation);
      const computedSha = sha256Hex(computedBytes);
      const declaredBytes = rawVector["canonicalBytes"];
      const declaredSha = rawVector["canonicalSha256"];
      if (declaredBytes !== computedBytes) {
        reasons.push(
          `${runtime}: vector ${id} canonical bytes mismatch (per-vector canonical byte drift)`,
        );
      }
      if (declaredSha !== computedSha) {
        reasons.push(`${runtime}: vector ${id} canonical sha digest mismatch`);
      }
      const expected = caseEntry.expected;
      const mismatchReasons: string[] = [];
      if (observation.ok !== expected.ok) {
        mismatchReasons.push(`expected ok=${String(expected.ok)} got ${String(observation.ok)}`);
      }
      if (expected.ok) {
        if (observation.code !== undefined) mismatchReasons.push(`expected no code, got ${observation.code}`);
      } else if (expected.code !== undefined) {
        if (observation.code !== expected.code) {
          mismatchReasons.push(`expected code ${expected.code} got ${String(observation.code)}`);
        }
      } else if (!isNonEmptyString(observation.code)) {
        mismatchReasons.push("expected non-empty failure code");
      }
      if (expected.rendered !== undefined) {
        if (observation.rendered !== expected.rendered) {
          mismatchReasons.push("rendered bytes mismatch expected fixture render");
        }
      } else if (observation.rendered !== undefined) {
        mismatchReasons.push("unexpected rendered field present");
      }
      if (mismatchReasons.length > 0) {
        expectedMismatches.push({ id, reasons: mismatchReasons });
        reasons.push(`${runtime}: vector ${id} expected mismatch: ${mismatchReasons.join("; ")}`);
      }
      const vector: RuntimeVectorResult = {
        id,
        family: caseEntry.family,
        observation,
        canonicalBytes: computedBytes,
        canonicalSha256: computedSha,
        expectedMatched: mismatchReasons.length === 0,
      };
      vectors.push(vector);
      byId.set(id, vector);
    }
  }
  vectors.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const familyCounts = normalizeFamilyCounts(vectors);
  const missingIds = [...corpusIds].filter((id) => !byId.has(id)).sort();
  if (vectors.length !== P110_WIRE_TOTAL) {
    reasons.push(
      `${runtime}: vector count ${vectors.length} != ${P110_WIRE_TOTAL} (missing ${missingIds.length} vector(s): ${missingIds.join(", ") || "none"})`,
    );
  }
  if (missingIds.length > 0) {
    reasons.push(`${runtime}: missing vector ids: ${missingIds.join(", ")}`);
  }
  for (const [family, count] of Object.entries(P110_WIRE_FAMILY_COUNTS)) {
    if (familyCounts[family] !== count) {
      reasons.push(
        `${runtime}: family ${family} count ${String(familyCounts[family])} != ${count} vector(s)`,
      );
    }
  }
  if (raw["vectorCount"] !== vectors.length || raw["vectorCount"] !== P110_WIRE_TOTAL) {
    reasons.push(
      `${runtime}: declared vectorCount ${String(raw["vectorCount"])} does not match ${vectors.length} vectors / ${P110_WIRE_TOTAL} required`,
    );
  }
  const declaredFamilyCounts = raw["familyCounts"];
  if (!isRecord(declaredFamilyCounts)) {
    reasons.push(`${runtime}: familyCounts missing`);
  } else {
    for (const [family, count] of Object.entries(P110_WIRE_FAMILY_COUNTS)) {
      if (declaredFamilyCounts[family] !== count) {
        reasons.push(`${runtime}: declared familyCounts.${family} != ${count}`);
      }
    }
  }
  const matrixCanonicalBytes = raw["matrixCanonicalBytes"];
  const matrixCanonicalSha256 = raw["matrixCanonicalSha256"];
  if (!isNonEmptyString(matrixCanonicalBytes)) {
    reasons.push(`${runtime}: matrixCanonicalBytes missing`);
  } else if (matrixCanonicalSha256 !== sha256Hex(matrixCanonicalBytes)) {
    reasons.push(`${runtime}: matrixCanonicalSha256 mismatch`);
  }
  const provenance = raw["provenance"] as InstalledProvenance;
  const provenanceCheck = validateInstalledProvenance(provenance, {
    repoRoot,
    consumerRoot,
  });
  provenanceErrors.push(...provenanceCheck.errors);
  for (const err of provenanceCheck.errors) {
    reasons.push(`${runtime}: provenance failure: ${err}`);
  }
  const normalizedMatrix: RuntimeMatrixOutput = {
    runtime,
    vectorCount: vectors.length,
    familyCounts,
    vectors,
    matrixCanonicalBytes: typeof matrixCanonicalBytes === "string" ? matrixCanonicalBytes : "",
    matrixCanonicalSha256:
      typeof matrixCanonicalSha256 === "string" ? matrixCanonicalSha256 : "",
    provenance,
    childStatus: typeof raw["childStatus"] === "number" ? raw["childStatus"] : 0,
    childExitCode: typeof raw["childExitCode"] === "number" ? raw["childExitCode"] : 1,
    timedOut: raw["timedOut"] === true,
  };
  return {
    matrix: normalizedMatrix,
    vectors,
    byId,
    provenanceOk: provenanceCheck.ok,
    provenanceErrors,
    expectedMismatches,
  };
}

const QUANTITY_RELATIONS = new Set([
  "not_applicable",
  "equivalent",
  "compatible",
  "contested",
  "gap",
  "conflict",
]);

function legacyQuantityGate(fixturePath: string = P110_QUANTITY_PARITY_PATH): QuantityParityGateResult {
  return {
    activated: false,
    passed: true,
    schema: P111_QUANTITY_PARITY_SCHEMA,
    fixturePath,
    fixtureSha256: "",
    fixtureShaMatched: false,
    expectedVectors: P110_QUANTITY_PARITY_TOTAL,
    observedVectors: 0,
    countMatched: false,
    categoryCounts: {},
    categoryCountsMatched: false,
    uniqueIds: false,
    fixtureValid: false,
    p111Schema: P111_FINALIZER_PARITY_SCHEMA,
    p111Ok: false,
    p111Reasons: [],
    p111FixtureShaMatched: false,
    quantityVectorsCompared: 0,
    quantityExpectedMatched: false,
    quantityBunPythonIdentical: false,
    quantityMismatchedIds: [],
    canonicalVectorCount: 0,
    fenceIdentical: false,
    omissionIdentical: false,
    bunRuntimeOk: false,
    pythonRuntimeOk: false,
    reasons: [],
  };
}

export function verifyQuantityParityGate(input: {
  quantityParityText?: string;
  quantityParityPath?: string;
  p111Receipt?: unknown;
}): QuantityParityGateResult {
  const reasons: string[] = [];
  const fixturePath =
    typeof input.quantityParityPath === "string" && input.quantityParityPath.length > 0
      ? input.quantityParityPath
      : P110_QUANTITY_PARITY_PATH;
  const gate = legacyQuantityGate(fixturePath);
  gate.activated = true;
  gate.fixturePath = fixturePath;
  const text = typeof input.quantityParityText === "string" ? input.quantityParityText : "";
  if (text.length === 0) {
    reasons.push("p111 quantity parity fixture missing or empty");
  } else {
    gate.fixtureSha256 = sha256Hex(text);
    gate.fixtureShaMatched = gate.fixtureSha256 === P110_QUANTITY_PARITY_SHA256;
    if (!gate.fixtureShaMatched) {
      reasons.push(
        `p111 quantity parity fixture sha256 ${gate.fixtureSha256} != pinned ${P110_QUANTITY_PARITY_SHA256}`,
      );
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed)) {
        reasons.push("p111 quantity parity fixture must be a JSON object");
      } else {
        if (parsed["schema"] !== P111_QUANTITY_PARITY_SCHEMA) {
          reasons.push(`p111 quantity parity fixture schema mismatch: ${String(parsed["schema"])}`);
        }
        const cases = Array.isArray(parsed["cases"]) ? (parsed["cases"] as unknown[]) : [];
        gate.observedVectors = cases.length;
        gate.countMatched = cases.length === P110_QUANTITY_PARITY_TOTAL;
        if (!gate.countMatched) {
          reasons.push(`p111 quantity parity fixture contains ${cases.length} cases, expected ${P110_QUANTITY_PARITY_TOTAL}`);
        }
        const ids = new Set<string>();
        let unique = true;
        const categoryCounts: Record<string, number> = {};
        for (let i = 0; i < cases.length; i += 1) {
          const entry = cases[i];
          if (!isRecord(entry)) {
            reasons.push(`p111 quantity parity case[${i}] malformed`);
            continue;
          }
          const id = entry["id"];
          const category = entry["category"];
          if (typeof id !== "string" || id.trim().length === 0 || ids.has(id)) {
            unique = false;
            reasons.push(`p111 quantity parity case[${i}] has missing/duplicate id`);
          } else {
            ids.add(id);
          }
          if (typeof category !== "string" || category.trim().length === 0) {
            reasons.push(`p111 quantity parity case[${i}] missing category`);
          } else {
            categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
          }
          const expected = entry["expected"];
          if (!isRecord(expected)) {
            reasons.push(`p111 quantity parity case ${String(id)} missing expected`);
            continue;
          }
          const relation = expected["relation"];
          if (typeof relation !== "string" || !QUANTITY_RELATIONS.has(relation)) {
            reasons.push(`p111 quantity parity case ${String(id)} has invalid relation ${String(relation)}`);
          }
          for (const countKey of ["left_quantity_count", "right_quantity_count"] as const) {
            const count = expected[countKey];
            if (typeof count !== "number" || !Number.isInteger(count) || count < -1) {
              reasons.push(`p111 quantity parity case ${String(id)} has invalid ${countKey}`);
            }
          }
        }
        gate.uniqueIds = unique && ids.size === P110_QUANTITY_PARITY_TOTAL;
        gate.categoryCounts = categoryCounts;
        gate.categoryCountsMatched =
          Object.keys(P110_QUANTITY_PARITY_CATEGORY_COUNTS).length === Object.keys(categoryCounts).length &&
          Object.entries(P110_QUANTITY_PARITY_CATEGORY_COUNTS).every(
            ([category, count]) => categoryCounts[category] === count,
          );
        if (!gate.categoryCountsMatched) {
          reasons.push("p111 quantity parity category counts drifted from pinned counts");
        }
        const fence = Array.isArray(parsed["fenceVectors"]) ? (parsed["fenceVectors"] as unknown[]) : [];
        const omission = Array.isArray(parsed["omissionVectors"]) ? (parsed["omissionVectors"] as unknown[]) : [];
        if (fence.length !== P110_P111_FENCE_VECTOR_COUNT) {
          reasons.push(`p111 fence vectors count ${fence.length} != ${P110_P111_FENCE_VECTOR_COUNT}`);
        }
        if (omission.length !== P110_P111_OMISSION_VECTOR_COUNT) {
          reasons.push(`p111 omission vectors count ${omission.length} != ${P110_P111_OMISSION_VECTOR_COUNT}`);
        }
        const fenceIds = new Set(fence.map((entry) => (isRecord(entry) ? String(entry["id"] ?? "") : "")));
        const omissionIds = new Set(omission.map((entry) => (isRecord(entry) ? String(entry["id"] ?? "") : "")));
        if (fenceIds.size !== P110_P111_FENCE_VECTOR_COUNT || fenceIds.has("")) {
          reasons.push("p111 fence vector ids malformed or non-unique");
        }
        if (omissionIds.size !== P110_P111_OMISSION_VECTOR_COUNT || omissionIds.has("")) {
          reasons.push("p111 omission vector ids malformed or non-unique");
        }
        gate.fixtureValid =
          parsed["schema"] === P111_QUANTITY_PARITY_SCHEMA &&
          gate.countMatched &&
          gate.uniqueIds &&
          gate.categoryCountsMatched &&
          fence.length === P110_P111_FENCE_VECTOR_COUNT &&
          omission.length === P110_P111_OMISSION_VECTOR_COUNT &&
          !reasons.some((reason) => reason.startsWith("p111 quantity parity case"));
      }
    } catch (error) {
      reasons.push(`p111 quantity parity fixture malformed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const rawReceipt = input.p111Receipt;
  if (rawReceipt === undefined || rawReceipt === null) {
    reasons.push("p111 finalizer parity receipt missing");
  } else {
    const receiptRecord = isRecord(rawReceipt) ? rawReceipt : {};
    gate.p111Schema =
      receiptRecord["schema"] === P111_FINALIZER_PARITY_SCHEMA
        ? P111_FINALIZER_PARITY_SCHEMA
        : P111_FINALIZER_PARITY_SCHEMA;
    if (receiptRecord["schema"] !== P111_FINALIZER_PARITY_SCHEMA) {
      reasons.push(`p111 receipt schema mismatch: ${String(receiptRecord["schema"])}`);
    }
    let verified: P111FinalizerParityReceipt;
    try {
      verified = verifyP111FinalizerParity(receiptRecord as unknown as Parameters<typeof verifyP111FinalizerParity>[0]);
    } catch (error) {
      verified = verifyP111FinalizerParity({} as unknown as Parameters<typeof verifyP111FinalizerParity>[0]);
      reasons.push(`p111 receipt verifier threw: ${error instanceof Error ? error.message : String(error)}`);
    }
    const p111Reasons = [...verified.reasons];
    gate.p111Reasons = p111Reasons;
    gate.p111Ok = verified.ok && verified.passed && receiptRecord["ok"] === true && receiptRecord["passed"] === true;
    if (!gate.p111Ok) reasons.push("p111 finalizer parity receipt failed verification", ...p111Reasons);
    if (receiptRecord["fixtureSha256"] !== gate.fixtureSha256) {
      reasons.push("p111 receipt fixtureSha256 does not match quantity parity fixture");
    } else {
      gate.p111FixtureShaMatched = gate.fixtureSha256.length > 0;
    }
    const cross = isRecord(receiptRecord["crossRuntime"]) ? receiptRecord["crossRuntime"] : {};
    const quantity = isRecord(cross["quantity"]) ? cross["quantity"] : {};
    const canonical = isRecord(cross["canonicalBytes"]) ? cross["canonicalBytes"] : {};
    gate.quantityVectorsCompared =
      typeof quantity["vectorsCompared"] === "number" ? quantity["vectorsCompared"] : 0;
    gate.quantityExpectedMatched = quantity["expectedMatched"] === true;
    gate.quantityBunPythonIdentical = quantity["bunPythonIdentical"] === true;
    gate.quantityMismatchedIds = Array.isArray(quantity["mismatchedIds"])
      ? (quantity["mismatchedIds"] as unknown[]).map(String)
      : [];
    gate.canonicalVectorCount =
      typeof canonical["vectorCount"] === "number" ? canonical["vectorCount"] : 0;
    gate.fenceIdentical = canonical["fenceIdentical"] === true;
    gate.omissionIdentical = canonical["omissionIdentical"] === true;
    if (gate.quantityVectorsCompared !== P110_QUANTITY_PARITY_TOTAL) {
      reasons.push(`p111 receipt vectorsCompared ${gate.quantityVectorsCompared} != ${P110_QUANTITY_PARITY_TOTAL}`);
    }
    if (!gate.quantityExpectedMatched) reasons.push("p111 receipt expectedMatched is not true");
    if (!gate.quantityBunPythonIdentical) reasons.push("p111 receipt bunPythonIdentical is not true");
    if (gate.quantityMismatchedIds.length > 0) reasons.push("p111 receipt has mismatched quantity vector ids");
    if (gate.canonicalVectorCount !== P110_P111_RUNTIME_VECTOR_COUNT) {
      reasons.push(`p111 canonical vectorCount ${gate.canonicalVectorCount} != ${P110_P111_RUNTIME_VECTOR_COUNT}`);
    }
    if (!gate.fenceIdentical) reasons.push("p111 canonical fenceIdentical is not true");
    if (!gate.omissionIdentical) reasons.push("p111 canonical omissionIdentical is not true");
    const runtimeOutputs = [cross["bun"], cross["python"]];
    for (const [runtimeName, output] of [["bun", runtimeOutputs[0]], ["python", runtimeOutputs[1]]] as const) {
      let okRuntime = isRecord(output);
      if (isRecord(output)) {
        if (output["runtime"] !== runtimeName) okRuntime = false;
        if (output["childStatus"] !== 0 || output["childExitCode"] !== 0 || output["timedOut"] !== false) okRuntime = false;
        if (output["fixtureSha256"] !== gate.fixtureSha256) okRuntime = false;
        const canonicalBytes = output["runtimeCanonicalBytes"];
        const canonicalSha = output["runtimeCanonicalSha256"];
        if (typeof canonicalBytes !== "string" || typeof canonicalSha !== "string" || sha256Hex(canonicalBytes) !== canonicalSha) {
          okRuntime = false;
        }
        if (!isRecord(output["vectors"]) || Object.keys(output["vectors"] as Record<string, unknown>).length === 0) {
          okRuntime = false;
        }
      }
      if (runtimeName === "bun") gate.bunRuntimeOk = okRuntime;
      else gate.pythonRuntimeOk = okRuntime;
      if (!okRuntime) reasons.push(`p111 ${runtimeName} runtime observer output invalid/failed`);
    }
    if (isRecord(cross["bun"]) && isRecord(cross["python"])) {
      if (cross["bun"]["runtimeCanonicalBytes"] !== cross["python"]["runtimeCanonicalBytes"]) {
        reasons.push("p111 bun/python runtime canonical bytes differ");
      }
      if (cross["bun"]["runtimeCanonicalSha256"] !== cross["python"]["runtimeCanonicalSha256"]) {
        reasons.push("p111 bun/python runtime canonical sha differs");
      }
    }
  }
  gate.reasons = [...new Set(reasons)];
  gate.passed =
    gate.reasons.length === 0 &&
    gate.fixtureShaMatched &&
    gate.fixtureValid &&
    gate.p111Ok &&
    gate.p111FixtureShaMatched &&
    gate.quantityVectorsCompared === P110_QUANTITY_PARITY_TOTAL &&
    gate.quantityExpectedMatched &&
    gate.quantityBunPythonIdentical &&
    gate.quantityMismatchedIds.length === 0 &&
    gate.canonicalVectorCount === P110_P111_RUNTIME_VECTOR_COUNT &&
    gate.fenceIdentical &&
    gate.omissionIdentical &&
    gate.bunRuntimeOk &&
    gate.pythonRuntimeOk;
  if (!gate.passed && gate.reasons.length === 0) gate.reasons.push("p111 quantity parity gate failed");
  return gate;
}

export function verifyLanguageMatrix(input: {
  corpusText: string;
  bun: unknown;
  python: unknown;
  rust?: unknown;
  repoRoot: string;
  bunConsumerRoot: string;
  pythonConsumerRoot: string;
  quantityParityText?: string;
  quantityParityPath?: string;
  p111Receipt?: unknown;
  p111?: {
    quantityParityText?: string;
    quantityParityPath?: string;
    p111Receipt?: unknown;
  };
  requireQuantityParity?: boolean;
}): LanguageVerificationReceipt {
  const reasons: string[] = [];
  if (!isRecord(input)) {
    return buildFailureReceipt("input must be an object", [], [], [], [], []);
  }
  const corpusText = input["corpusText"];
  let corpusCases: { id: string; family: WireCaseFamily; expected: { ok: boolean; code?: string; rendered?: string } }[] = [];
  let corpusSha = "";
  if (typeof corpusText !== "string") {
    reasons.push("corpusText must be a string");
  } else {
    corpusSha = sha256Hex(corpusText);
    if (corpusSha !== P110_WIRE_CORPUS_SHA256) {
      reasons.push(
        `corpus sha256 ${corpusSha} != frozen ${P110_WIRE_CORPUS_SHA256} (corpus_drift)`,
      );
    }
    try {
      corpusCases = loadWireCases(corpusText);
    } catch (error) {
      reasons.push(`corpus malformed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (corpusCases.length !== P110_WIRE_TOTAL) {
    reasons.push(
      `corpus contains ${corpusCases.length} cases, expected ${P110_WIRE_TOTAL} frozen vectors`,
    );
  }
  const corpusCounts: Record<string, number> = { answer: 0, fence: 0, resolution: 0, restrictions: 0 };
  for (const entry of corpusCases) corpusCounts[entry.family] = (corpusCounts[entry.family] ?? 0) + 1;
  for (const [family, count] of Object.entries(P110_WIRE_FAMILY_COUNTS)) {
    if (corpusCounts[family] !== count) {
      reasons.push(`corpus family ${family} count ${String(corpusCounts[family])} != ${count}`);
    }
  }

  const repoRoot = typeof input["repoRoot"] === "string" ? input["repoRoot"] : "";
  const bunConsumerRoot =
    typeof input["bunConsumerRoot"] === "string" ? input["bunConsumerRoot"] : "";
  const pythonConsumerRoot =
    typeof input["pythonConsumerRoot"] === "string" ? input["pythonConsumerRoot"] : "";

  const bunResult = validateRuntimeMatrix(
    "bun",
    input["bun"],
    corpusCases,
    repoRoot,
    bunConsumerRoot,
    reasons,
  );
  const pythonResult = validateRuntimeMatrix(
    "python",
    input["python"],
    corpusCases,
    repoRoot,
    pythonConsumerRoot,
    reasons,
  );

  // Cross-runtime parity.
  const comparedIds = [...corpusCases.map((entry) => entry.id)].sort();
  const mismatchedVectors: Array<{
    id: string;
    bun: RuntimeVectorResult | null;
    python: RuntimeVectorResult | null;
    reasons: string[];
  }> = [];
  let verdictsIdentical = true;
  let canonicalBytesIdentical = true;
  for (const id of comparedIds) {
    const bunVector = bunResult.byId.get(id) ?? null;
    const pythonVector = pythonResult.byId.get(id) ?? null;
    const vectorReasons: string[] = [];
    if (bunVector === null) vectorReasons.push("missing from bun matrix");
    if (pythonVector === null) vectorReasons.push("missing from python matrix");
    if (bunVector !== null && pythonVector !== null) {
      const bunObs = canonicalObservationBytes(bunVector.observation);
      const pyObs = canonicalObservationBytes(pythonVector.observation);
      if (
        bunVector.observation.ok !== pythonVector.observation.ok ||
        bunVector.observation.code !== pythonVector.observation.code ||
        bunVector.observation.rendered !== pythonVector.observation.rendered ||
        bunVector.observation.unsupported !== pythonVector.observation.unsupported
      ) {
        verdictsIdentical = false;
        vectorReasons.push("cross-runtime observation verdict/code mismatch");
      }
      if (bunObs !== pyObs || bunVector.canonicalBytes !== pythonVector.canonicalBytes) {
        canonicalBytesIdentical = false;
        vectorReasons.push("cross-runtime canonical byte mismatch");
      }
    }
    if (vectorReasons.length > 0) {
      mismatchedVectors.push({
        id,
        bun: bunVector,
        python: pythonVector,
        reasons: vectorReasons,
      });
      reasons.push(`${id}: parity mismatch: ${vectorReasons.join("; ")}`);
    }
  }
  if (mismatchedVectors.length > 0) {
    if (mismatchedVectors.some((entry) => entry.reasons.some((reason) => reason.includes("verdict")))) {
      verdictsIdentical = false;
    }
    if (mismatchedVectors.some((entry) => entry.reasons.some((reason) => reason.includes("canonical")))) {
      canonicalBytesIdentical = false;
    }
  }
  if (bunResult.matrix.matrixCanonicalBytes !== pythonResult.matrix.matrixCanonicalBytes) {
    canonicalBytesIdentical = false;
    reasons.push(
      "matrix canonical bytes differ between bun and python runtimes (canonical parity mismatch)",
    );
  }
  if (bunResult.matrix.matrixCanonicalSha256 !== pythonResult.matrix.matrixCanonicalSha256) {
    canonicalBytesIdentical = false;
    reasons.push("matrix canonical sha differs between bun and python runtimes");
  }
  const expectedMismatches = [
    ...bunResult.expectedMismatches.map((entry) => ({ id: entry.id, reasons: entry.reasons })),
    ...pythonResult.expectedMismatches.map((entry) => ({ id: entry.id, reasons: entry.reasons })),
  ];

  // Rust marker boundary.
  let rustStatus: RustStatus;
  if (
    isRecord(input["rust"]) &&
    input["rust"]["status"] === P110_RUST_STATUS &&
    input["rust"]["compiled"] === false &&
    input["rust"]["vectorsVerified"] === 0 &&
    Array.isArray(input["rust"]["sourceFilesReviewed"]) &&
    input["rust"]["sourceFilesReviewed"].length > 0 &&
    Array.isArray(input["rust"]["reasons"]) &&
    input["rust"]["reasons"].length > 0
  ) {
    rustStatus = {
      status: P110_RUST_STATUS,
      compiled: false,
      vectorsVerified: 0,
      sourceFilesReviewed: (input["rust"]["sourceFilesReviewed"] as unknown[]).map(String),
      reasons: (input["rust"]["reasons"] as unknown[]).map(String),
    };
  } else {
    reasons.push("rust: cortexd must remain uncompiled_source_reviewed_only (compiled=false, vectorsVerified=0)");
    rustStatus = rustUncompiledMarker();
  }

  const provenanceErrors = [
    ...bunResult.provenanceErrors.map((err) => `bun: ${err}`),
    ...pythonResult.provenanceErrors.map((err) => `python: ${err}`),
  ];
  const bunInstalled = bunResult.provenanceOk;
  const pythonInstalled = pythonResult.provenanceOk;
  const workspaceOnlyImportsRejected =
    bunInstalled &&
    pythonInstalled &&
    !provenanceErrors.some((err) => /workspace/i.test(err));
  if (!workspaceOnlyImportsRejected && provenanceErrors.length === 0) {
    reasons.push("provenance: workspace-only imports were not proven rejected");
  }

  const p111InputKeyPresent =
    Object.prototype.hasOwnProperty.call(input, "quantityParityText") ||
    Object.prototype.hasOwnProperty.call(input, "quantityParityPath") ||
    Object.prototype.hasOwnProperty.call(input, "p111Receipt") ||
    input["p111"] !== undefined ||
    input["requireQuantityParity"] === true;
  let quantityParity: QuantityParityGateResult;
  if (p111InputKeyPresent) {
    const bundle = isRecord(input["p111"]) ? (input["p111"] as Record<string, unknown>) : {};
    quantityParity = verifyQuantityParityGate({
      quantityParityText:
        typeof input["quantityParityText"] === "string"
          ? input["quantityParityText"]
          : typeof bundle["quantityParityText"] === "string"
            ? bundle["quantityParityText"]
            : undefined,
      quantityParityPath:
        typeof input["quantityParityPath"] === "string"
          ? input["quantityParityPath"]
          : typeof bundle["quantityParityPath"] === "string"
            ? bundle["quantityParityPath"]
            : undefined,
      p111Receipt: input["p111Receipt"] !== undefined ? input["p111Receipt"] : bundle["p111Receipt"],
    });
    if (!quantityParity.passed) {
      for (const reason of quantityParity.reasons.length > 0 ? quantityParity.reasons : ["p111 quantity parity gate failed"]) {
        reasons.push(`quantity_parity: ${reason}`);
      }
    }
  } else {
    quantityParity = legacyQuantityGate();
  }
  const ok =
    reasons.length === 0 &&
    bunInstalled &&
    pythonInstalled &&
    (!quantityParity.activated || quantityParity.passed);
  const evidenceDigests: Record<string, string> = {
    corpus: corpusSha,
    bunMatrix: bunResult.matrix.matrixCanonicalSha256,
    pythonMatrix: pythonResult.matrix.matrixCanonicalSha256,
  };
  if (quantityParity.activated) {
    evidenceDigests["quantityParity"] = quantityParity.fixtureSha256;
    if (quantityParity.p111Ok) evidenceDigests["p111Finalizer"] = quantityParity.fixtureSha256;
  }
  const receipt: LanguageVerificationReceipt = {
    schema: P110_LANGUAGE_SCHEMA,
    ok,
    passed: ok,
    vectorsTotal: P110_WIRE_TOTAL,
    familyCounts: { ...P110_WIRE_FAMILY_COUNTS },
    bun: bunResult.matrix,
    python: pythonResult.matrix,
    parity: {
      vectorsCompared: comparedIds.length,
      verdictsIdentical,
      canonicalBytesIdentical,
      mismatchedVectors,
      expectedMismatches,
    },
    provenance: {
      bunInstalled,
      pythonInstalled,
      workspaceOnlyImportsRejected,
      errors: provenanceErrors,
    },
    rust: rustStatus,
    reasons: [...new Set(reasons)],
    evidenceDigests,
    quantityParity,
  };
  return receipt;
}

export function verifyLanguageMatrixWithQuantityParity(
  input: Parameters<typeof verifyLanguageMatrix>[0] & {
    quantityParityText: string;
    quantityParityPath: string;
    p111Receipt: unknown;
  },
): LanguageVerificationReceipt {
  return verifyLanguageMatrix({ ...input, requireQuantityParity: true });
}

function buildFailureReceipt(
  reason: string,
  bunVectors: RuntimeVectorResult[],
  pythonVectors: RuntimeVectorResult[],
  bunReasons: string[],
  pythonReasons: string[],
  provenanceErrors: string[],
): LanguageVerificationReceipt {
  const emptyProvenance = (runtime: "bun" | "python"): InstalledProvenance => ({
    runtime,
    artifactKind: runtime === "bun" ? "tarball" : "wheel",
    artifactPath: "",
    artifactSha256: "",
    consumerDir: "",
    modulePath: "",
    moduleRealpath: "",
    packageName: runtime === "bun" ? "@mocaos/cortex-client" : "mocaos-cortex",
    packageVersion: "",
    loadedModules: [],
  });
  const matrix = (runtime: "bun" | "python", vectors: RuntimeVectorResult[]): RuntimeMatrixOutput => {
    const sorted = [...vectors].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const bytes = JSON.stringify(sorted);
    return {
      runtime,
      vectorCount: sorted.length,
      familyCounts: normalizeFamilyCounts(sorted),
      vectors: sorted,
      matrixCanonicalBytes: bytes,
      matrixCanonicalSha256: sha256Hex(bytes),
      provenance: emptyProvenance(runtime),
      childStatus: 1,
      childExitCode: 1,
      timedOut: false,
    };
  };
  return {
    schema: P110_LANGUAGE_SCHEMA,
    ok: false,
    passed: false,
    vectorsTotal: P110_WIRE_TOTAL,
    familyCounts: { ...P110_WIRE_FAMILY_COUNTS },
    bun: matrix("bun", bunVectors),
    python: matrix("python", pythonVectors),
    parity: {
      vectorsCompared: 0,
      verdictsIdentical: false,
      canonicalBytesIdentical: false,
      mismatchedVectors: [],
      expectedMismatches: [],
    },
    provenance: {
      bunInstalled: false,
      pythonInstalled: false,
      workspaceOnlyImportsRejected: false,
      errors: [...provenanceErrors, ...bunReasons, ...pythonReasons],
    },
    rust: rustUncompiledMarker(),
    reasons: [reason],
    evidenceDigests: {},
    quantityParity: legacyQuantityGate(),
  };
}

function sanitizedEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.LANG !== undefined) env.LANG = process.env.LANG;
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.PYTHONNOUSERSITE = "1";
  for (const [key, value] of Object.entries(overrides)) env[key] = value;
  return env;
}

function installTarball(tarPath: string, consumerDir: string, workDir: string): { name: string; version: string } {
  if (!existsSync(tarPath)) throw new Error(`tarball does not exist: ${basename(tarPath)}`);
  const extractDir = join(workDir, `extract-${sha256Hex(tarPath).slice(0, 12)}-${basename(tarPath)}`);
  mkdirSync(extractDir, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", tarPath, "-C", extractDir], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (tar.error) throw tar.error;
  if (tar.status !== 0) {
    throw new Error(`tar extract failed for ${basename(tarPath)}: ${String(tar.stderr ?? "")}`);
  }
  const pkgDir = join(extractDir, "package");
  const manifestPath = join(pkgDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`tarball ${basename(tarPath)} has no package/package.json`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const name = manifest["name"];
  const version = manifest["version"];
  if (typeof name !== "string" || !name.startsWith("@mocaos/")) {
    throw new Error(`tarball ${basename(tarPath)} has invalid package name`);
  }
  if (version !== VERSION) {
    throw new Error(`tarball ${name} version ${String(version)} != ${VERSION}`);
  }
  const target = join(consumerDir, "node_modules", ...name.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  rmSync(target, { recursive: true, force: true });
  cpSync(pkgDir, target, { recursive: true });
  return { name, version: String(version) };
}

const BUN_OBSERVER_SOURCE = String.raw`
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  buildCortexContextBlock,
  validateCortexAnswer,
  validateResolutionTransport,
} from "@mocaos/cortex-client";
import {
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
  verifyCanonicalRecallFence,
} from "@mocaos/cortex-core";

const corpusPath = process.argv[2];
const consumerDir = process.argv[3];
const artifactPath = process.argv[4];
const artifactSha256 = process.argv[5];
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function canonicalObservationBytes(observation) {
  const parts = [];
  for (const key of ["ok", "code", "rendered", "unsupported"]) {
    if (Object.prototype.hasOwnProperty.call(observation, key) && observation[key] !== undefined) {
      parts.push(JSON.stringify(key) + ":" + JSON.stringify(observation[key]));
    }
  }
  return "{" + parts.join(",") + "}";
}

function observeAnswer(wire) {
  const raw = validateCortexAnswer(wire);
  if (!isRecord(raw) || !Array.isArray(raw.errors) || typeof raw.ok !== "boolean") {
    throw new Error("answer validator ill-formed");
  }
  const errors = raw.errors.map((entry) => String(entry));
  if (raw.ok) {
    if (errors.length !== 0) throw new Error("answer ok=true with errors");
    return { ok: true };
  }
  if (errors.length === 0) throw new Error("answer ok=false without code");
  return { ok: false, code: errors[0] };
}

function observeFence(wire) {
  if (!isRecord(wire) || !Array.isArray(wire.items)) return { ok: false, code: "items_required" };
  const rendered = buildCortexContextBlock(wire);
  if (typeof rendered !== "string") throw new Error("fence renderer non-string");
  if (rendered !== "" && !verifyCanonicalRecallFence(rendered).ok) {
    return { ok: false, code: "fence_not_single" };
  }
  return { ok: true, rendered };
}

function observeResolution(wire) {
  let resolution = wire;
  let context = {};
  if (isRecord(wire)) {
    if (Object.prototype.hasOwnProperty.call(wire, "resolution")) resolution = wire.resolution;
    if (isRecord(wire.context)) context = wire.context;
  }
  const raw = validateResolutionTransport(resolution, context);
  if (!Array.isArray(raw)) throw new Error("resolution validator non-array");
  const issues = raw.map((entry) => String(entry));
  if (issues.length === 0) return { ok: true };
  return { ok: false, code: issues[0] };
}

function observeRestrictions(wire) {
  if (!isRecord(wire)) throw new Error("restrictions wire must be object");
  const request = isRecord(wire.request) ? wire.request : {};
  const requested = requestedRecallRestrictionFields(request);
  const matched = recallRestrictionReceiptMatches(requested, wire.response);
  if (typeof matched !== "boolean") throw new Error("restriction helper non-boolean");
  if (matched) return { ok: true };
  return { ok: false, code: "recall.unsupported" };
}

function validateObservation(value) {
  if (!isRecord(value)) throw new Error("observation not object");
  for (const key of Object.keys(value)) {
    if (!["ok", "code", "rendered", "unsupported"].includes(key)) throw new Error("unexpected observation key " + key);
  }
  if (typeof value.ok !== "boolean") throw new Error("observation ok not boolean");
  const out = { ok: value.ok };
  if (Object.prototype.hasOwnProperty.call(value, "code")) {
    if (typeof value.code !== "string" || value.code.trim().length === 0) throw new Error("bad observation code");
    out.code = value.code;
  }
  if (Object.prototype.hasOwnProperty.call(value, "rendered")) {
    if (typeof value.rendered !== "string") throw new Error("bad rendered");
    out.rendered = value.rendered;
  }
  if (Object.prototype.hasOwnProperty.call(value, "unsupported")) {
    if (typeof value.unsupported !== "boolean") throw new Error("bad unsupported");
    out.unsupported = value.unsupported;
  }
  return out;
}

function observe(c) {
  const wire = JSON.parse(c.wire);
  let observation;
  if (c.family === "answer") observation = observeAnswer(wire);
  else if (c.family === "fence") observation = observeFence(wire);
  else if (c.family === "resolution") observation = observeResolution(wire);
  else if (c.family === "restrictions") observation = observeRestrictions(wire);
  else throw new Error("unknown family " + String(c.family));
  return validateObservation(observation);
}

const resolvePkg = (spec) => {
  const url = import.meta.resolve(spec);
  return fileURLToPath(url);
};
const clientPath = resolvePkg("@mocaos/cortex-client");
const corePath = resolvePkg("@mocaos/cortex-core");
const clientReal = realpathSync(clientPath);
const coreReal = realpathSync(corePath);
const clientManifest = JSON.parse(readFileSync(join(dirname(dirname(clientReal)), "package.json"), "utf8"));
const corpus = JSON.parse(readFileSync(corpusPath, "utf8"));
const vectors = [];
const familyCounts = {};
for (const entry of corpus.cases) {
  const observation = observe(entry);
  const canonicalBytes = canonicalObservationBytes(observation);
  const canonicalSha256 = sha256(canonicalBytes);
  const expected = entry.expected;
  let matched = observation.ok === expected.ok;
  if (matched && expected.code !== undefined && observation.code !== expected.code) matched = false;
  if (matched && !expected.ok && observation.code === undefined) matched = false;
  if (matched && typeof expected.rendered === "string" && observation.rendered !== expected.rendered) matched = false;
  if (matched && expected.rendered === undefined && observation.rendered !== undefined) matched = false;
  vectors.push({
    id: entry.id,
    family: entry.family,
    observation,
    canonicalBytes,
    canonicalSha256,
    expectedMatched: matched,
  });
  familyCounts[entry.family] = (familyCounts[entry.family] || 0) + 1;
}
vectors.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const matrixCanonicalBytes = JSON.stringify(vectors);
const matrixCanonicalSha256 = sha256(matrixCanonicalBytes);
const output = {
  runtime: "bun",
  vectorCount: vectors.length,
  familyCounts,
  vectors,
  matrixCanonicalBytes,
  matrixCanonicalSha256,
  provenance: {
    runtime: "bun",
    artifactKind: "tarball",
    artifactPath,
    artifactSha256,
    consumerDir,
    modulePath: clientPath,
    moduleRealpath: clientReal,
    packageName: clientManifest.name || "@mocaos/cortex-client",
    packageVersion: clientManifest.version || "2.3.6",
    loadedModules: [
      { name: "@mocaos/cortex-client", path: clientPath, realpath: clientReal },
      { name: "@mocaos/cortex-core", path: corePath, realpath: coreReal },
    ],
    workspacePathsRejected: [],
  },
  childStatus: 0,
  childExitCode: 0,
  timedOut: false,
};
process.stdout.write("P110_MATRIX_JSON:" + JSON.stringify(output) + "\n");
`;

const PYTHON_UNITTEST_SOURCE = String.raw`
import hashlib
import json
import os
import sys
import unittest
from pathlib import Path

SITE_DIR = os.path.realpath(os.environ.get("P110_SITE_DIR", ""))
CORPUS_PATH = os.environ["P110_CORPUS_PATH"]
ARTIFACT_PATH = os.environ["P110_ARTIFACT_PATH"]
ARTIFACT_SHA256 = os.environ["P110_ARTIFACT_SHA256"]
CONSUMER_DIR = os.environ["P110_CONSUMER_DIR"]

import cortex_memory
from cortex_memory import (
    recall_restriction_receipt_matches,
    requested_recall_restriction_fields,
    validate_cortex_answer,
    validate_resolution,
)
from cortex_memory.fence import verify_canonical_fence
from cortex_memory.integrations.openai_agents import build_context_block


def sha256_hex(value):
    if isinstance(value, str):
        value = value.encode("utf-8")
    return hashlib.sha256(value).hexdigest()


def canonical_observation_bytes(observation):
    ordered = {}
    for key in ("ok", "code", "rendered", "unsupported"):
        if key in observation and observation[key] is not None:
            ordered[key] = observation[key]
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))


def validate_observation(value):
    if not isinstance(value, dict):
        raise ValueError("observation not object")
    for key in value:
        if key not in ("ok", "code", "rendered", "unsupported"):
            raise ValueError("unexpected observation key " + str(key))
    if type(value.get("ok")) is not bool:
        raise ValueError("observation ok not bool")
    out = {"ok": value["ok"]}
    if "code" in value:
        if not isinstance(value["code"], str) or not value["code"].strip():
            raise ValueError("bad code")
        out["code"] = value["code"]
    if "rendered" in value:
        if not isinstance(value["rendered"], str):
            raise ValueError("bad rendered")
        out["rendered"] = value["rendered"]
    if "unsupported" in value:
        if type(value["unsupported"]) is not bool:
            raise ValueError("bad unsupported")
        out["unsupported"] = value["unsupported"]
    return out


def observe_answer(wire):
    raw = validate_cortex_answer(wire)
    if not isinstance(raw, dict) or type(raw.get("ok")) is not bool or not isinstance(raw.get("errors"), list):
        raise ValueError("answer validator ill-formed")
    errors = [str(entry) for entry in raw["errors"]]
    if raw["ok"]:
        if errors:
            raise ValueError("answer ok=true with errors")
        return {"ok": True}
    if not errors:
        raise ValueError("answer ok=false without code")
    return {"ok": False, "code": errors[0]}


def observe_fence(wire):
    if not isinstance(wire, dict) or not isinstance(wire.get("items"), list):
        return {"ok": False, "code": "items_required"}
    rendered = build_context_block(wire)
    if not isinstance(rendered, str):
        raise ValueError("fence renderer non-string")
    if rendered != "" and not verify_canonical_fence(rendered)["ok"]:
        return {"ok": False, "code": "fence_not_single"}
    return {"ok": True, "rendered": rendered}


def observe_resolution(wire):
    resolution = wire
    context = {}
    if isinstance(wire, dict):
        if "resolution" in wire:
            resolution = wire["resolution"]
        if isinstance(wire.get("context"), dict):
            context = dict(wire["context"])
    response = context.get("response") if isinstance(context, dict) else None
    raw = validate_resolution(resolution, response, context)
    if not isinstance(raw, list):
        raise ValueError("resolution validator non-array")
    issues = [str(entry) for entry in raw]
    if not issues:
        return {"ok": True}
    return {"ok": False, "code": issues[0]}


def observe_restrictions(wire):
    if not isinstance(wire, dict):
        raise ValueError("restrictions wire must be object")
    request = wire.get("request")
    requested = requested_recall_restriction_fields(request if isinstance(request, dict) else {})
    matched = recall_restriction_receipt_matches(requested, wire.get("response"))
    if type(matched) is not bool:
        raise ValueError("restriction helper non-bool")
    if matched:
        return {"ok": True}
    return {"ok": False, "code": "recall.unsupported"}


def observe(case):
    wire = json.loads(case["wire"])
    family = case["family"]
    if family == "answer":
        observation = observe_answer(wire)
    elif family == "fence":
        observation = observe_fence(wire)
    elif family == "resolution":
        observation = observe_resolution(wire)
    elif family == "restrictions":
        observation = observe_restrictions(wire)
    else:
        raise ValueError("unknown family")
    return validate_observation(observation)


class TestP110Language(unittest.TestCase):
    def test_installed_matrix_84_of_84(self):
        module_file = os.path.realpath(cortex_memory.__file__)
        if not module_file.startswith(SITE_DIR):
            raise AssertionError(f"cortex_memory imported from {module_file}, not installed {SITE_DIR}")
        loaded = []
        for name, mod in sorted(sys.modules.items()):
            if name == "cortex_memory" or name.startswith("cortex_memory."):
                path = getattr(mod, "__file__", None)
                if isinstance(path, str):
                    real = os.path.realpath(path)
                    if not real.startswith(SITE_DIR):
                        raise AssertionError(f"loaded module {name} from {real}, not installed site")
                    loaded.append({"name": name, "path": path, "realpath": real})
        if not loaded:
            loaded = [{"name": "cortex_memory", "path": module_file, "realpath": module_file}]
        version = getattr(cortex_memory, "__version__", "2.3.6")
        corpus = json.loads(Path(CORPUS_PATH).read_text(encoding="utf-8"))
        vectors = []
        family_counts = {}
        for entry in corpus["cases"]:
            observation = observe(entry)
            canonical_bytes = canonical_observation_bytes(observation)
            canonical_sha = sha256_hex(canonical_bytes)
            expected = entry["expected"]
            matched = observation["ok"] == expected["ok"]
            if matched and "code" in expected and observation.get("code") != expected["code"]:
                matched = False
            if matched and not expected["ok"] and "code" not in observation:
                matched = False
            if matched and isinstance(expected.get("rendered"), str) and observation.get("rendered") != expected["rendered"]:
                matched = False
            if matched and "rendered" not in expected and "rendered" in observation:
                matched = False
            if not matched:
                raise AssertionError(f"case {entry['id']} observation {observation!r} does not match expected {expected!r}")
            vectors.append({
                "id": entry["id"],
                "family": entry["family"],
                "observation": observation,
                "canonicalBytes": canonical_bytes,
                "canonicalSha256": canonical_sha,
                "expectedMatched": matched,
            })
            family_counts[entry["family"]] = family_counts.get(entry["family"], 0) + 1
        vectors.sort(key=lambda item: item["id"])
        matrix_bytes = json.dumps(vectors, ensure_ascii=False, separators=(",", ":"))
        output = {
            "runtime": "python",
            "vectorCount": len(vectors),
            "familyCounts": family_counts,
            "vectors": vectors,
            "matrixCanonicalBytes": matrix_bytes,
            "matrixCanonicalSha256": sha256_hex(matrix_bytes),
            "provenance": {
                "runtime": "python",
                "artifactKind": "wheel",
                "artifactPath": ARTIFACT_PATH,
                "artifactSha256": ARTIFACT_SHA256,
                "consumerDir": CONSUMER_DIR,
                "modulePath": module_file,
                "moduleRealpath": module_file,
                "packageName": "mocaos-cortex",
                "packageVersion": version,
                "loadedModules": loaded,
                "workspacePathsRejected": [],
            },
            "childStatus": 0,
            "childExitCode": 0,
            "timedOut": False,
        }
        print("P110_MATRIX_JSON:" + json.dumps(output, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    unittest.main()
`;

const PYTHON_WHEEL_EXTRACTOR = String.raw`
import sys, zipfile
from pathlib import Path

wheel = Path(sys.argv[1])
site = Path(sys.argv[2])
if not wheel.is_file():
    raise SystemExit("wheel missing")
with zipfile.ZipFile(wheel) as zf:
    names = zf.namelist()
    metadata_name = next((name for name in names if name.endswith(".dist-info/METADATA")), None)
    if metadata_name is None:
        raise SystemExit("wheel has no dist-info METADATA")
    metadata = zf.read(metadata_name).decode("utf-8")
    name = None
    version = None
    for line in metadata.splitlines():
        if line.startswith("Name: "):
            name = line[6:].strip()
        elif line.startswith("Version: "):
            version = line[9:].strip()
    if name != "mocaos-cortex" or version != "2.3.6":
        raise SystemExit(f"wheel metadata mismatch: {name} {version}")
    if not any(item.startswith("cortex_memory/") for item in names):
        raise SystemExit("wheel missing cortex_memory")
    site.mkdir(parents=True, exist_ok=True)
    zf.extractall(site)
`;

function parseMatrixFromStdout(
  stdout: string,
  marker: string,
): RuntimeMatrixOutput | null {
  const lines = stdout.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    const pos = line.indexOf(marker);
    if (pos < 0) continue;
    try {
      return JSON.parse(line.slice(pos + marker.length)) as RuntimeMatrixOutput;
    } catch {
      return null;
    }
  }
  return null;
}

export async function runP110LanguageVerification(
  options: P110LanguageOptions,
): Promise<LanguageVerificationReceipt> {
  const repoRoot = resolve(options.repoRoot ?? resolve(import.meta.dir, "../../.."));
  const corpusPath = resolve(
    options.corpusPath ?? join(repoRoot, P110_WIRE_CORPUS_PATH),
  );
  const corpusText = readFileSync(corpusPath, "utf8");
  const tmpBase = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const workDir = options.workDir ?? mkdtempSync(join(tmpBase, "p110-language-"));
  mkdirSync(workDir, { recursive: true });
  const keepTemp = options.keepTemp === true;

  const bunConsumerDir = options.bunConsumerDir ?? join(workDir, "bun-consumer");
  const pythonSiteDir = options.pythonSiteDir ?? join(workDir, "python-site");
  const pythonProbeDir = join(workDir, "python-probe");
  const failures: string[] = [];

  // Wave 111 quantity-parity fixture + finalizer parity receipt binding.
  const quantityParityPath = resolve(
    options.quantityParityPath ?? join(repoRoot, P110_QUANTITY_PARITY_PATH),
  );
  let quantityParityText = "";
  try {
    quantityParityText = readFileSync(quantityParityPath, "utf8");
  } catch (error) {
    failures.push(
      `p111 quantity parity fixture unreadable at ${quantityParityPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let p111Receipt: unknown = options.p111Receipt;
  if (p111Receipt === undefined && quantityParityText.length > 0) {
    try {
      const tscCandidate =
        options.p111TscBin ??
        (existsSync(join(repoRoot, "node_modules", ".bin", "tsc"))
          ? join(repoRoot, "node_modules", ".bin", "tsc")
          : undefined);
      p111Receipt = await runP111FinalizerParity({
        parentRoot: options.p111ParentRoot ?? repoRoot,
        candidateRoot: options.p111CandidateRoot ?? repoRoot,
        quantityParityPath,
        ...(tscCandidate !== undefined ? { tscBin: tscCandidate } : {}),
        workDir: options.p111WorkDir ?? join(workDir, "p111-finalizer-parity"),
        ...(options.timeoutsMs !== undefined
          ? {
              timeoutsMs: {
                ...(options.timeoutsMs.bun !== undefined ? { bun: options.timeoutsMs.bun } : {}),
                ...(options.timeoutsMs.python !== undefined ? { python: options.timeoutsMs.python } : {}),
              },
            }
          : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
    } catch (error) {
      failures.push(
        `p111 finalizer parity runner failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  try {
    // Install Bun tarballs into an isolated consumer outside the monorepo.
    mkdirSync(bunConsumerDir, { recursive: true });
    let primaryTar = "";
    let installedPackages: { name: string; version: string; path: string }[] = [];
    for (const tar of options.bunTarballs ?? []) {
      const absolute = resolve(tar);
      try {
        const info = installTarball(absolute, bunConsumerDir, workDir);
        installedPackages.push({ ...info, path: absolute });
        if (primaryTar.length === 0) primaryTar = absolute;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (primaryTar.length === 0) failures.push("no Bun tarballs were installed");
    const bunArtifactPath = primaryTar;
    const bunArtifactSha = primaryTar.length > 0 && existsSync(primaryTar)
      ? sha256Hex(readFileSync(primaryTar))
      : "";
    const observerPath = join(bunConsumerDir, "p110-observer.ts");
    writeFileSync(observerPath, BUN_OBSERVER_SOURCE, "utf8");

    const bunTimeout = options.timeoutsMs?.bun ?? 120_000;
    const bunChild = spawnSync(
      process.execPath,
      [
        "--no-env-file",
        observerPath,
        corpusPath,
        bunConsumerDir,
        bunArtifactPath,
        bunArtifactSha,
      ],
      {
        cwd: bunConsumerDir,
        encoding: "utf8",
        timeout: bunTimeout,
        maxBuffer: 64 * 1024 * 1024,
        env: sanitizedEnv({
          HOME: bunConsumerDir,
          ...(options.env ?? {}),
        }),
      },
    );
    let bunMatrix = parseMatrixFromStdout(bunChild.stdout ?? "", "P110_MATRIX_JSON:");
    const bunTimedOut = Boolean(
      bunChild.error &&
        (String((bunChild.error as NodeJS.ErrnoException).code ?? "").includes("ETIMEDOUT") ||
          String(bunChild.error.message).toLowerCase().includes("timed out")),
    );
    if (bunMatrix === null) {
      failures.push(
        `bun observer failed (status ${String(bunChild.status)}, error ${String(bunChild.error?.message ?? "none")}): ${String(bunChild.stderr ?? "").slice(0, 600)}`,
      );
    } else {
      bunMatrix = {
        ...bunMatrix,
        childStatus: bunChild.status ?? -1,
        childExitCode: bunChild.status ?? -1,
        timedOut: bunTimedOut,
      };
    }

    // Build / install Python wheel into a clean isolated site dir.
    const wheelPath = resolve(options.pythonWheel);
    let wheelInstalledOk = false;
    if (!existsSync(wheelPath)) {
      failures.push(`python wheel missing: ${basename(wheelPath)}`);
    } else {
      const extract = spawnSync(
        "python3",
        ["-B", "-c", PYTHON_WHEEL_EXTRACTOR, wheelPath, pythonSiteDir],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: sanitizedEnv({ HOME: workDir }),
        },
      );
      if (extract.error) failures.push(extract.error.message);
      if (extract.status !== 0) {
        failures.push(
          `python wheel extraction failed: ${String(extract.stderr ?? extract.stdout ?? "").slice(0, 400)}`,
        );
      } else {
        wheelInstalledOk = true;
      }
    }
    mkdirSync(pythonProbeDir, { recursive: true });
    const pythonTestPath = join(pythonProbeDir, "test_p110_language.py");
    writeFileSync(pythonTestPath, PYTHON_UNITTEST_SOURCE, "utf8");
    const wheelSha = existsSync(wheelPath) ? sha256Hex(readFileSync(wheelPath)) : "";
    const pythonTimeout = options.timeoutsMs?.python ?? 120_000;
    const pythonChild = spawnSync(
      "python3",
      ["-B", "-m", "unittest", "-v", "test_p110_language"],
      {
        cwd: pythonProbeDir,
        encoding: "utf8",
        timeout: pythonTimeout,
        maxBuffer: 64 * 1024 * 1024,
        env: sanitizedEnv({
          HOME: workDir,
          PATH: process.env.PATH ?? "",
          PYTHONPATH: `${pythonSiteDir}:${pythonProbeDir}`,
          P110_SITE_DIR: pythonSiteDir,
          P110_CORPUS_PATH: corpusPath,
          P110_ARTIFACT_PATH: wheelPath,
          P110_ARTIFACT_SHA256: wheelSha,
          P110_CONSUMER_DIR: pythonSiteDir,
          LANG: "C.UTF-8",
          ...(options.env ?? {}),
        }),
      },
    );
    let pythonMatrix = parseMatrixFromStdout(pythonChild.stdout ?? "", "P110_MATRIX_JSON:");
    const pythonTimedOut = Boolean(
      pythonChild.error &&
        (String((pythonChild.error as NodeJS.ErrnoException).code ?? "").includes("ETIMEDOUT") ||
          String(pythonChild.error.message).toLowerCase().includes("timed out")),
    );
    if (pythonMatrix === null) {
      failures.push(
        `python unittest consumer failed (status ${String(pythonChild.status)}, error ${String(pythonChild.error?.message ?? "none")}): ${String(pythonChild.stderr ?? pythonChild.stdout ?? "").slice(0, 600)}`,
      );
    } else {
      pythonMatrix = {
        ...pythonMatrix,
        childStatus: pythonChild.status ?? -1,
        childExitCode: pythonChild.status ?? -1,
        timedOut: pythonTimedOut,
      };
    }
    if (!wheelInstalledOk && pythonMatrix === null) {
      failures.push("python wheel was not installed in the clean site directory");
    }

    if (bunMatrix === null || pythonMatrix === null) {
      return buildFailureReceipt(
        failures.length > 0 ? failures.join("; ") : "language matrix output missing",
        bunMatrix?.vectors ?? [],
        pythonMatrix?.vectors ?? [],
        failures,
        failures,
        failures,
      );
    }

    const receipt = verifyLanguageMatrix({
      corpusText,
      bun: bunMatrix,
      python: pythonMatrix,
      rust: rustUncompiledMarker(),
      repoRoot,
      bunConsumerRoot: bunConsumerDir,
      pythonConsumerRoot: pythonSiteDir,
      quantityParityText,
      quantityParityPath,
      p111Receipt,
      requireQuantityParity: true,
    });
    if (failures.length > 0) {
      return {
        ...receipt,
        ok: false,
        passed: false,
        reasons: [...new Set([...receipt.reasons, ...failures])],
      };
    }
    return receipt;
  } finally {
    if (!keepTemp) rmSync(workDir, { recursive: true, force: true });
  }
}
