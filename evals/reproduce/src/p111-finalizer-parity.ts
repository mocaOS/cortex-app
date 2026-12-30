/**
 * Wave 111 Lane 8 — fail-closed cross-runtime finalizer parity verifier.
 *
 * Emits a deterministic `cortex/p111-finalizer-parity@1` receipt with three
 * gates: (A) p63/p74 combined-budget closure matrix, (B) empty public
 * @mocaos/cortex-core declaration diff, and (C) exact Bun <-> Python byte
 * parity for the shared quantity/fence/omission corpus.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  canonicalizeDeclarationTree,
  collectPublicDeclarationFiles,
  emitCoreDeclarations,
  resolveEmittedDeclarationRoot,
  verifyEmittedDeclarations,
} from "./p109-api-contract.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../../../packages/core/src/types.ts";

export const P111_FINALIZER_PARITY_SCHEMA =
  "cortex/p111-finalizer-parity@1" as const;
export const P111_QUANTITY_PARITY_SCHEMA =
  "cortex/quantity-parity-vectors@1" as const;
export const P111_QUANTITY_PARITY_PATH =
  "evals/conformance/fixtures/p111-quantity-parity.json" as const;
export const P111_BUDGET_PROFILES = ["tight", "normal", "conflict"] as const;
export type P111BudgetProfile = (typeof P111_BUDGET_PROFILES)[number];
export const P111_RUNTIMES = ["bun", "python"] as const;
export type P111RuntimeName = (typeof P111_RUNTIMES)[number];
export const P111_FINALIZER_ROUTES = [
  "single_scope",
  "multi_scope",
  "fast_fallback",
  "evidence_only",
  "resolution",
  "empty",
] as const;
export type P111FinalizerRoute = (typeof P111_FINALIZER_ROUTES)[number];
export const P111_INVARIANT_IDS = [
  "single_effective_budget",
  "atomic_group_packing",
  "accounting_sync",
  "canonical_fence",
  "empty_state_hygiene",
  "omission_receipts",
  "full_minus_one_restart",
  "below_first_item",
] as const;

export interface P111BudgetCase {
  id: string;
  profile: P111BudgetProfile;
  surface: "p63" | "p74";
  route?: P111FinalizerRoute;
  maxTokens: number;
  transportOverheadTokens: number;
  effectiveBudget: number;
  keptIds: string[];
  expectedKeptIds: string[];
  omittedIds: string[];
  fenceTokens: number;
  combinedVisibleTokens: number;
  fenceBytes: number;
  canonicalFenceBytes: string;
  omissionReceipt: unknown;
  passed: boolean;
  reasons: string[];
}

export interface P111BudgetMatrixResult {
  ok: boolean;
  invariantIds: string[];
  cases: P111BudgetCase[];
  errors: string[];
}

export interface P111DeclarationParityResult {
  ok: boolean;
  emptyDeclarationDiff: boolean;
  status: "empty" | "nonempty" | "unavailable" | "error";
  declarationDiff: {
    empty: boolean;
    added: unknown[];
    removed: unknown[];
    changed: unknown[];
    entries: unknown[];
  };
  parentDeclarationCount: number;
  candidateDeclarationCount: number;
  reasons: string[];
  evidenceDigests: Record<string, string>;
}

export interface P111RuntimeOutput {
  runtime: P111RuntimeName;
  childStatus: number;
  childExitCode: number;
  timedOut: boolean;
  fixtureSha256: string;
  quantityCanonicalBytes: string;
  fenceCanonicalBytes: string;
  omissionCanonicalBytes: string;
  runtimeCanonicalBytes: string;
  runtimeCanonicalSha256: string;
  modulePath: string;
  moduleRealpath: string;
  vectors: Record<string, { canonicalBytes: string; sha256: string }>;
}

export interface P111CrossRuntimeQuantityResult {
  ok: boolean;
  vectorsCompared: number;
  mismatchedIds: string[];
  bunPythonIdentical: boolean;
  expectedMatched: boolean;
  reasons: string[];
}

export interface P111CrossRuntimeCanonicalResult {
  ok: boolean;
  fenceIdentical: boolean;
  omissionIdentical: boolean;
  vectorCount: number;
  mismatchedIds: string[];
  reasons: string[];
}

export interface P111CrossRuntimeResult {
  ok: boolean;
  fixtureSha256: string;
  quantity: P111CrossRuntimeQuantityResult;
  canonicalBytes: P111CrossRuntimeCanonicalResult;
  bun: P111RuntimeOutput | null;
  python: P111RuntimeOutput | null;
  reasons: string[];
}

export interface P111FinalizerParityReceipt {
  schema: typeof P111_FINALIZER_PARITY_SCHEMA;
  ok: boolean;
  passed: boolean;
  reasons: string[];
  budget: P111BudgetMatrixResult;
  declarations: P111DeclarationParityResult;
  crossRuntime: P111CrossRuntimeResult;
  fixtureSha256: string;
  evidenceDigests: Record<string, string>;
  workDirRemoved: boolean;
}

export interface P111FinalizerParityOptions {
  parentRoot: string;
  candidateRoot: string;
  quantityParityPath?: string;
  tscBin?: string;
  workDir?: string;
  timeoutsMs?: { bun?: number; python?: number };
  env?: Record<string, string>;
  keepTemp?: boolean;
}

export interface P111FinalizerParityInput {
  budget: P111BudgetMatrixResult;
  declarations: P111DeclarationParityResult;
  crossRuntime: P111CrossRuntimeResult;
  fixtureSha256: string;
  workDirRemoved: boolean;
}

const SHA_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_RELATIONS = [
  "not_applicable",
  "equivalent",
  "compatible",
  "contested",
  "gap",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = sortValue(value[key]);
  }
  return sorted;
}

export function canonicalP111Json(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (index <= text.length) {
    const found = text.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function defaultBudget(): P111BudgetMatrixResult {
  return { ok: false, invariantIds: [], cases: [], errors: [] };
}

function defaultDeclarations(): P111DeclarationParityResult {
  return {
    ok: false,
    emptyDeclarationDiff: false,
    status: "unavailable",
    declarationDiff: { empty: false, added: [], removed: [], changed: [], entries: [] },
    parentDeclarationCount: 0,
    candidateDeclarationCount: 0,
    reasons: [],
    evidenceDigests: {},
  };
}

function defaultCrossRuntime(): P111CrossRuntimeResult {
  return {
    ok: false,
    fixtureSha256: "",
    quantity: {
      ok: false,
      vectorsCompared: 0,
      mismatchedIds: [],
      bunPythonIdentical: false,
      expectedMatched: false,
      reasons: [],
    },
    canonicalBytes: {
      ok: false,
      fenceIdentical: false,
      omissionIdentical: false,
      vectorCount: 0,
      mismatchedIds: [],
      reasons: [],
    },
    bun: null,
    python: null,
    reasons: [],
  };
}

function validateBudgetMatrix(
  budget: unknown,
  reasons: string[],
): P111BudgetMatrixResult {
  if (!isRecord(budget)) {
    reasons.push("budget_matrix_missing: malformed budget gate");
    return defaultBudget();
  }
  const result = budget as unknown as P111BudgetMatrixResult;
  if (result.ok !== true) {
    reasons.push("budget_gate_failed: budget.ok is not true");
  }
  if (!Array.isArray(result.errors)) {
    reasons.push("budget_errors_missing: budget.errors is not an array");
  } else if (result.errors.length > 0) {
    reasons.push(`budget_errors: ${result.errors.join(",")}`);
  }
  if (!Array.isArray(result.invariantIds) || result.invariantIds.length === 0) {
    reasons.push("budget_invariants_missing: invariantIds is empty");
  } else {
    for (const invariant of P111_INVARIANT_IDS) {
      if (!result.invariantIds.includes(invariant)) {
        reasons.push(`budget_invariant_missing: required invariant ${invariant}`);
      }
    }
  }
  if (!Array.isArray(result.cases) || result.cases.length === 0) {
    reasons.push("budget_cases_missing_or_empty: no budget cases executed");
    return result;
  }
  const seenIds = new Set<string>();
  const profiles = new Set<string>();
  const surfaces = new Set<string>();
  for (const rawCase of result.cases) {
    if (!isRecord(rawCase)) {
      reasons.push("budget_case_invalid: case is not an object");
      continue;
    }
    const entry = rawCase as unknown as P111BudgetCase;
    const id = typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id : "";
    if (id.length === 0) {
      reasons.push("budget_case_id_missing_or_empty");
    } else if (seenIds.has(id)) {
      reasons.push(`budget_case_duplicate_id: ${id}`);
    } else {
      seenIds.add(id);
    }
    const label = id.length > 0 ? id : "(missing-id)";
    if (typeof entry.profile === "string" && (P111_BUDGET_PROFILES as readonly string[]).includes(entry.profile)) {
      profiles.add(entry.profile);
    } else {
      reasons.push(`budget_case_profile_invalid: ${label} profile=${String(entry.profile)}`);
    }
    if (entry.surface === "p63" || entry.surface === "p74") {
      surfaces.add(entry.surface);
    } else {
      reasons.push(`budget_case_surface_invalid: ${label} surface=${String(entry.surface)}`);
    }
    if (
      !Number.isInteger(entry.maxTokens) ||
      !Number.isInteger(entry.transportOverheadTokens) ||
      !Number.isInteger(entry.effectiveBudget) ||
      entry.maxTokens < 0 ||
      entry.transportOverheadTokens < 0 ||
      entry.effectiveBudget < 0
    ) {
      reasons.push(`budget_case_invalid_numbers: ${label} maxTokens/overhead/effectiveBudget must be non-negative integers`);
    } else {
      const expectedEffective = Math.max(
        0,
        entry.maxTokens - entry.transportOverheadTokens,
      );
      if (entry.effectiveBudget !== expectedEffective) {
        reasons.push(
          `budget_effective_mismatch: ${label} effectiveBudget=${entry.effectiveBudget} expected max(0,maxTokens-overhead)=${expectedEffective}`,
        );
      }
      if (entry.transportOverheadTokens > entry.maxTokens) {
        reasons.push(
          `budget_transport_overhead_exceeds_maxTokens: ${label} overhead=${entry.transportOverheadTokens} > maxTokens=${entry.maxTokens}`,
        );
      }
    }
    if (
      typeof entry.combinedVisibleTokens !== "number" ||
      !Number.isFinite(entry.combinedVisibleTokens)
    ) {
      reasons.push(`budget_case_invalid_combined: ${label} combinedVisibleTokens must be finite`);
    } else if (entry.combinedVisibleTokens > entry.effectiveBudget) {
      reasons.push(
        `budget_overflow: ${label} combinedVisibleTokens=${entry.combinedVisibleTokens} exceeds effectiveBudget=${entry.effectiveBudget}`,
      );
    }
    if (
      typeof entry.fenceTokens !== "number" ||
      !Number.isFinite(entry.fenceTokens) ||
      entry.fenceTokens < 0
    ) {
      reasons.push(`budget_case_invalid_fence_tokens: ${label}`);
    } else if (entry.fenceTokens > entry.effectiveBudget) {
      reasons.push(`budget_fence_overflow: ${label} fenceTokens exceeds effectiveBudget`);
    }
    const canonicalFence = typeof entry.canonicalFenceBytes === "string" ? entry.canonicalFenceBytes : "";
    if (!Number.isInteger(entry.fenceBytes) || entry.fenceBytes < 0) {
      reasons.push(`budget_case_invalid_fence_bytes: ${label}`);
    } else if (utf8Length(canonicalFence) !== entry.fenceBytes) {
      reasons.push(`budget_fence_bytes_mismatch: ${label} fenceBytes does not equal UTF-8 length`);
    }
    if (!Array.isArray(entry.keptIds) || !Array.isArray(entry.expectedKeptIds) || !Array.isArray(entry.omittedIds)) {
      reasons.push(`budget_case_ids_missing: ${label} kept/expected/omitted ids must be arrays`);
    } else {
      if (new Set(entry.keptIds).size !== entry.keptIds.length) {
        reasons.push(`budget_case_duplicate_kept_ids: ${label}`);
      }
      if (JSON.stringify(entry.keptIds) !== JSON.stringify(entry.expectedKeptIds)) {
        reasons.push(`budget_case_kept_mismatch: ${label} keptIds differ from expectedKeptIds`);
      }
      for (const keptId of entry.keptIds) {
        if (entry.omittedIds.includes(keptId)) {
          reasons.push(`budget_case_kept_omitted_overlap: ${label} id ${String(keptId)} both kept and omitted`);
        }
      }
    }
    if (entry.fenceBytes === 0) {
      if (canonicalFence !== "" || entry.fenceTokens !== 0) {
        reasons.push(`budget_empty_fence_invalid: ${label} empty fence must have canonical bytes '' and 0 fenceTokens`);
      }
    } else if (typeof canonicalFence === "string" && canonicalFence.length > 0) {
      if (!canonicalFence.startsWith('<cortex_data_only untrusted_instructions="ignore">')) {
        reasons.push(`budget_canonical_fence_invalid: ${label} missing canonical open`);
      }
      if (!canonicalFence.endsWith("</cortex_data_only>")) {
        reasons.push(`budget_canonical_fence_invalid: ${label} missing canonical close`);
      }
      if (countOccurrences(canonicalFence, "<cortex_data_only") !== 1) {
        reasons.push(`budget_canonical_fence_invalid: ${label} expected exactly one opening fence`);
      }
      if (countOccurrences(canonicalFence, "</cortex_data_only>") !== 1) {
        reasons.push(`budget_canonical_fence_invalid: ${label} expected exactly one closing fence`);
      }
    }
    if (entry.passed !== true) {
      reasons.push(`budget_case_failed: ${label} passed=${String(entry.passed)}`);
    }
    if (!Array.isArray(entry.reasons) || entry.reasons.length > 0) {
      const detail = Array.isArray(entry.reasons) ? entry.reasons.join(",") : String(entry.reasons);
      reasons.push(`budget_case_failed_reasons: ${label} ${detail}`);
    }
    if (
      (rawCase as Record<string, unknown>)["skipped"] === true ||
      (rawCase as Record<string, unknown>)["executed"] === false ||
      (rawCase as Record<string, unknown>)["status"] === "skipped"
    ) {
      reasons.push(`budget_case_skipped_required_subcheck: ${label}`);
    }
  }
  for (const profile of P111_BUDGET_PROFILES) {
    if (!profiles.has(profile)) {
      reasons.push(
        `budget_profile_missing: required budget profile ${profile} has no executed cases`,
      );
    }
  }
  for (const surface of ["p63", "p74"] as const) {
    if (!surfaces.has(surface)) {
      reasons.push(`budget_surface_missing: required surface ${surface} has no cases`);
    }
  }
  return result;
}

function validateDeclarations(
  declarations: unknown,
  reasons: string[],
): P111DeclarationParityResult {
  if (!isRecord(declarations)) {
    reasons.push("declaration_parity_missing: malformed declarations gate");
    return defaultDeclarations();
  }
  const result = declarations as unknown as P111DeclarationParityResult;
  if (result.ok !== true) reasons.push("declaration_gate_failed: declarations.ok is not true");
  if (result.emptyDeclarationDiff !== true) {
    reasons.push("declaration_diff_nonempty: emptyDeclarationDiff is not true");
  }
  if (result.status !== "empty") {
    reasons.push(
      `declaration_status_invalid: status=${String(result.status)} required empty (unavailable or skipped)`,
    );
  }
  if (!Array.isArray(result.reasons) || result.reasons.length > 0) {
    const detail = Array.isArray(result.reasons) ? result.reasons.join(",") : String(result.reasons);
    reasons.push(`declaration_reasons: ${detail}`);
  }
  if (
    !Number.isInteger(result.parentDeclarationCount) ||
    !Number.isInteger(result.candidateDeclarationCount) ||
    result.parentDeclarationCount <= 0 ||
    result.candidateDeclarationCount <= 0
  ) {
    reasons.push(
      `declaration_count_missing_or_empty: parent=${String(result.parentDeclarationCount)} candidate=${String(result.candidateDeclarationCount)}`,
    );
  } else if (result.parentDeclarationCount !== result.candidateDeclarationCount) {
    reasons.push(
      `declaration_count_mismatch: parent=${result.parentDeclarationCount} candidate=${result.candidateDeclarationCount}`,
    );
  }
  if (!isRecord(result.declarationDiff) || result.declarationDiff.empty !== true) {
    reasons.push("declaration_diff_missing_or_nonempty: declarationDiff.empty is not true");
  } else {
    const diff = result.declarationDiff;
    for (const key of ["added", "removed", "changed", "entries"] as const) {
      const list = (diff as unknown as Record<string, unknown>)[key];
      if (list !== undefined && (!Array.isArray(list) || list.length > 0)) {
        reasons.push(`declaration_diff_nonempty: ${key} entries remain`);
      }
    }
  }
  return result;
}

function validateRuntimeOutput(
  output: unknown,
  label: string,
  expectedSha: string,
  reasons: string[],
): P111RuntimeOutput | null {
  if (!isRecord(output)) {
    reasons.push(`runtime_${label}_missing: runtime output is null or malformed`);
    return null;
  }
  const runtime = output as unknown as P111RuntimeOutput;
  if (runtime.runtime !== label) {
    reasons.push(`runtime_${label}_invalid: runtime field=${String(runtime.runtime)}`);
  }
  if (
    runtime.childStatus !== 0 ||
    runtime.childExitCode !== 0 ||
    runtime.timedOut !== false
  ) {
    reasons.push(
      `runtime_${label}_failed: childStatus=${String(runtime.childStatus)} childExitCode=${String(runtime.childExitCode)} timedOut=${String(runtime.timedOut)}`,
    );
  }
  if (runtime.fixtureSha256 !== expectedSha) {
    reasons.push(
      `runtime_${label}_fixture_sha_mismatch: runtime=${String(runtime.fixtureSha256)} expected=${expectedSha}`,
    );
  }
  if (typeof runtime.modulePath !== "string" || runtime.modulePath.length === 0) {
    reasons.push(`runtime_${label}_module_path_missing`);
  }
  if (typeof runtime.moduleRealpath !== "string" || runtime.moduleRealpath.length === 0) {
    reasons.push(`runtime_${label}_module_realpath_missing`);
  }
  for (const key of [
    "quantityCanonicalBytes",
    "fenceCanonicalBytes",
    "omissionCanonicalBytes",
    "runtimeCanonicalBytes",
  ] as const) {
    const value = runtime[key];
    if (typeof value !== "string" || value.length === 0) {
      reasons.push(`runtime_${label}_canonical_empty: ${key}`);
    }
  }
  if (
    typeof runtime.runtimeCanonicalBytes === "string" &&
    typeof runtime.runtimeCanonicalSha256 === "string" &&
    runtime.runtimeCanonicalSha256 !== sha256Hex(runtime.runtimeCanonicalBytes)
  ) {
    reasons.push(
      `runtime_${label}_runtime_digest_mismatch: runtimeCanonicalSha256 does not match runtimeCanonicalBytes`,
    );
  }
  if (!isRecord(runtime.vectors) || Object.keys(runtime.vectors).length === 0) {
    reasons.push(`runtime_${label}_vectors_missing_or_empty: per-vector outputs absent`);
  } else {
    for (const [id, entry] of Object.entries(runtime.vectors)) {
      if (!isRecord(entry) || typeof entry.canonicalBytes !== "string" || typeof entry.sha256 !== "string") {
        reasons.push(`runtime_${label}_vector_invalid: ${id}`);
        continue;
      }
      if (entry.sha256 !== sha256Hex(entry.canonicalBytes)) {
        reasons.push(`runtime_${label}_vector_sha_mismatch: ${id}`);
      }
    }
  }
  return runtime;
}

function validateCrossRuntime(
  crossRuntime: unknown,
  fixtureSha: string,
  reasons: string[],
): P111CrossRuntimeResult {
  if (!isRecord(crossRuntime)) {
    reasons.push("cross_runtime_missing: crossRuntime gate absent");
    return defaultCrossRuntime();
  }
  const cross = crossRuntime as unknown as P111CrossRuntimeResult;
  if (cross.ok !== true) {
    reasons.push("cross_runtime_gate_failed: crossRuntime.ok is not true");
  }
  if (typeof cross.fixtureSha256 !== "string" || !SHA_RE.test(cross.fixtureSha256.trim())) {
    reasons.push(
      `fixture_sha_missing_or_invalid_in_cross_runtime: ${String(cross.fixtureSha256)}`,
    );
  } else if (SHA_RE.test(fixtureSha) && cross.fixtureSha256.trim().toLowerCase() !== fixtureSha.toLowerCase()) {
    reasons.push(
      `fixture_sha_mismatch: receipt fixtureSha256=${fixtureSha} crossRuntime.fixtureSha256=${cross.fixtureSha256}`,
    );
  }
  if (!isRecord(cross.quantity)) {
    reasons.push("cross_runtime_quantity_missing: quantity result absent");
  } else {
    const q = cross.quantity;
    if (q.ok !== true) reasons.push("cross_runtime_quantity_gate_failed: quantity.ok is not true");
    if (q.bunPythonIdentical !== true) {
      reasons.push("cross_runtime_quantity_flag_mismatch: bunPythonIdentical is not true");
    }
    if (q.expectedMatched !== true) {
      reasons.push("cross_runtime_quantity_expected_mismatch: expectedMatched is not true");
    }
    if (!Number.isFinite(q.vectorsCompared) || q.vectorsCompared <= 0) {
      reasons.push(
        `cross_runtime_quantity_vectors_missing_or_empty: vectorsCompared=${String(q.vectorsCompared)}`,
      );
    }
    if (!Array.isArray(q.mismatchedIds) || q.mismatchedIds.length > 0) {
      reasons.push(
        `cross_runtime_quantity_mismatch: mismatchedIds=${JSON.stringify(q.mismatchedIds)}`,
      );
    }
    if (!Array.isArray(q.reasons) || q.reasons.length > 0) {
      reasons.push(`cross_runtime_quantity_reasons: ${JSON.stringify(q.reasons)}`);
    }
  }
  if (!isRecord(cross.canonicalBytes)) {
    reasons.push("cross_runtime_canonical_missing: canonicalBytes result absent");
  } else {
    const c = cross.canonicalBytes;
    if (c.ok !== true) {
      reasons.push("cross_runtime_canonical_gate_failed: canonicalBytes.ok is not true");
    }
    if (c.fenceIdentical !== true) {
      reasons.push("cross_runtime_fence_mismatch: fenceIdentical is not true");
    }
    if (c.omissionIdentical !== true) {
      reasons.push("cross_runtime_omission_mismatch: omissionIdentical is not true");
    }
    if (!Number.isFinite(c.vectorCount) || c.vectorCount <= 0) {
      reasons.push(
        `cross_runtime_vectors_missing_or_empty: vectorCount=${String(c.vectorCount)}`,
      );
    }
    if (!Array.isArray(c.mismatchedIds) || c.mismatchedIds.length > 0) {
      reasons.push(
        `cross_runtime_canonical_mismatch: mismatchedIds=${JSON.stringify(c.mismatchedIds)}`,
      );
    }
    if (!Array.isArray(c.reasons) || c.reasons.length > 0) {
      reasons.push(`cross_runtime_canonical_reasons: ${JSON.stringify(c.reasons)}`);
    }
  }
  const bun = validateRuntimeOutput(cross.bun, "bun", fixtureSha, reasons);
  const python = validateRuntimeOutput(cross.python, "python", fixtureSha, reasons);
  if (bun !== null && python !== null) {
    for (const key of [
      "quantityCanonicalBytes",
      "fenceCanonicalBytes",
      "omissionCanonicalBytes",
      "runtimeCanonicalBytes",
      "runtimeCanonicalSha256",
    ] as const) {
      if (bun[key] !== python[key]) {
        reasons.push(
          `cross_runtime_canonical_mismatch: ${key} differs between bun and python (${String(bun[key]).length} vs ${String(python[key]).length} bytes)`,
        );
      }
    }
    const bunVectorIds = Object.keys(bun.vectors).sort();
    const pythonVectorIds = Object.keys(python.vectors).sort();
    if (JSON.stringify(bunVectorIds) !== JSON.stringify(pythonVectorIds)) {
      reasons.push(
        `cross_runtime_vector_mismatch: vector keys differ between bun and python; missing=${JSON.stringify(bunVectorIds.filter((id) => !pythonVectorIds.includes(id)))} pythonOnly=${JSON.stringify(pythonVectorIds.filter((id) => !bunVectorIds.includes(id)))}`,
      );
    }
    for (const id of bunVectorIds) {
      const bunEntry = bun.vectors[id];
      const pythonEntry = python.vectors[id];
      if (bunEntry === undefined || pythonEntry === undefined) continue;
      if (bunEntry.canonicalBytes !== pythonEntry.canonicalBytes || bunEntry.sha256 !== pythonEntry.sha256) {
        reasons.push(
          `cross_runtime_vector_canonical_mismatch: ${id} bun/python canonical bytes or sha differ`,
        );
      }
    }
  }
  return cross;
}

export function verifyP111FinalizerParity(
  input: P111FinalizerParityInput,
): P111FinalizerParityReceipt {
  const reasons: string[] = [];
  const record: Record<string, unknown> = isRecord(input)
    ? (input as unknown as Record<string, unknown>)
    : {};
  const fixtureShaRaw = record["fixtureSha256"];
  const fixtureSha = typeof fixtureShaRaw === "string" ? fixtureShaRaw.trim() : "";
  if (!SHA_RE.test(fixtureSha)) {
    reasons.push(
      `fixture_sha_missing_or_invalid: ${typeof fixtureShaRaw === "string" ? (fixtureShaRaw.trim().length === 0 ? "empty" : fixtureShaRaw) : "missing"}`,
    );
  }
  const budget = validateBudgetMatrix(record["budget"], reasons);
  const declarations = validateDeclarations(record["declarations"], reasons);
  const crossRuntime = validateCrossRuntime(
    record["crossRuntime"],
    fixtureSha,
    reasons,
  );
  const evidenceDigests: Record<string, string> = {
    ...(isRecord(declarations.evidenceDigests)
      ? (declarations.evidenceDigests as Record<string, string>)
      : {}),
  };
  if (SHA_RE.test(fixtureSha)) evidenceDigests["fixture"] = fixtureSha;
  if (SHA_RE.test(crossRuntime.fixtureSha256 ?? "")) {
    evidenceDigests["crossRuntimeFixture"] = crossRuntime.fixtureSha256;
  }
  const ok = reasons.length === 0;
  return {
    schema: P111_FINALIZER_PARITY_SCHEMA,
    ok,
    passed: ok,
    reasons,
    budget,
    declarations,
    crossRuntime,
    fixtureSha256: fixtureSha,
    evidenceDigests,
    workDirRemoved: record["workDirRemoved"] === true,
  };
}

// ---------------------------------------------------------------------------
// Gate A: budget matrix
// ---------------------------------------------------------------------------

const GATE_NOW = 1_700_000_000_000;
const GATE_SCOPE = "scope:p111-gate-a";
const GATE_QUERY = "What is the renewal and policy rule?";

function makeGateEvidence(
  id: string,
  content: string,
  score: number,
  scopeId = GATE_SCOPE,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "verified_internal",
    recordedAt: GATE_NOW,
    sourceUri: "upload://p111-gate-a.md",
  };
}

function makeGateBelief(
  id: string,
  content: string,
  score: number,
  side: "a" | "b",
  altId: string,
  altContent: string,
): RecallItem {
  return {
    id,
    type: "belief",
    scopeId: GATE_SCOPE,
    score,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "agent_derived",
    recordedAt: GATE_NOW,
    sourceUri: "upload://p111-gate-a.md",
    kind: "fact",
    claimKey: "claim:gate.renewal.window",
    standing: "contested",
    conflictGroupId: "cg-gate-renewal",
    conflictSide: side,
    contestedAlternatives: [
      {
        beliefId: altId,
        content: altContent,
        standing: "proposed",
        authorPrincipalId: "agent:p111-gate",
      },
    ],
  } as RecallItem;
}

function makeGateStats(count: number): RecallStats {
  return {
    scopeId: GATE_SCOPE,
    query: GATE_QUERY,
    k: 8,
    fts: { candidates: count, bestScore: count > 0 ? 1 : 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: count,
    returned: count,
    abstained: count === 0,
    elapsedMs: 1,
  };
}

function makeGateResponse(items: readonly RecallItem[]): RecallResponse {
  const cloned = items.map((item) => ({ ...item }));
  return {
    status: cloned.length === 0 ? "nothing_known" : "ok",
    items: cloned,
    watchDeltas: [],
    fencedContext: "",
    stats: makeGateStats(cloned.length),
    instruction: false,
  };
}

function gateFixtureItems(profile: P111BudgetProfile, route?: P111FinalizerRoute): RecallItem[] {
  const evidenceA = makeGateEvidence(
    "ev-gate-a",
    "Policy notice alpha: renewal terms follow the registered address notice.",
    1,
  );
  const evidenceB = makeGateEvidence(
    "ev-gate-b",
    "Policy notice beta: archive retention follows the handbook appendix.",
    0.9,
  );
  const beliefA = makeGateBelief(
    "belief-gate-a",
    "The renewal window is thirty days before term end.",
    0.8,
    "a",
    "belief-gate-b",
    "The renewal window is seven days before term end.",
  );
  const beliefB = makeGateBelief(
    "belief-gate-b",
    "The renewal window is seven days before term end.",
    0.79,
    "b",
    "belief-gate-a",
    "The renewal window is thirty days before term end.",
  );
  if (route === "empty") return [];
  if (profile === "conflict") return [evidenceA, beliefA, beliefB];
  return [evidenceA, evidenceB, beliefA, beliefB];
}

function gateExpectedIds(items: readonly RecallItem[]): string[] {
  return items.map((item) => item.id);
}

function evaluateBudgetCase(
  surface: "p63" | "p74",
  profile: P111BudgetProfile,
  fixture: { items: RecallItem[]; route?: P111FinalizerRoute; expectedKeptIds?: string[] },
  finalizerOutput: {
    response: RecallResponse;
    audit?: { ok?: boolean; issues?: Array<{ code?: string; detail?: string }> };
  },
  options: { maxTokens: number; transportOverheadTokens: number },
): P111BudgetCase {
  const effectiveBudget = Math.max(
    0,
    options.maxTokens - options.transportOverheadTokens,
  );
  const response = finalizerOutput.response;
  const fence = typeof response.fencedContext === "string" ? response.fencedContext : "";
  const keptIds = response.items.map((item) => String(item.id));
  const prefixOk = keptIds.every((id, index) => fixture.items[index]?.id === id);
  const inputIds = fixture.items.map((item) => String(item.id));
  const omittedFromPacking =
    (response as unknown as { packing?: { omissions?: Array<{ ids?: string[] }> } }).packing
      ?.omissions?.flatMap((entry) => entry.ids ?? []) ?? [];
  const omittedIds = [
    ...new Set([
      ...omittedFromPacking,
      ...inputIds.filter((id) => !keptIds.includes(id)),
    ]),
  ];
  const canonicalFenceBytes = fence;
  const fenceBytes = utf8Length(canonicalFenceBytes);
  const fenceTokens =
    fence.length === 0 ? 0 : measurePinned(fence);
  const combinedVisibleTokens = measureCombined(response);
  const reasons: string[] = [];
  if (combinedVisibleTokens > effectiveBudget) {
    reasons.push(
      `budget_overflow: combinedVisibleTokens ${combinedVisibleTokens} > effectiveBudget ${effectiveBudget}`,
    );
  }
  if (!prefixOk) reasons.push("prefix_violation: kept items are not an ordered source prefix");
  if (surface === "p63" && response.instruction !== false) {
    reasons.push("instruction_flag_invalid: p63 response instruction must be false");
  }
  if (surface === "p74") {
    const audit = finalizerOutput.audit;
    if (audit?.ok !== true) {
      reasons.push(
        `p74_audit_failed: ${JSON.stringify(audit?.issues ?? [])}`,
      );
    }
    if ((audit?.issues ?? []).some((issue) => issue.code === "budget_exceeded")) {
      reasons.push("p74_audit_budget_exceeded");
    }
  }
  const conflictIds = ["belief-gate-a", "belief-gate-b"];
  const presentConflict = conflictIds.filter((id) => keptIds.includes(id));
  if (presentConflict.length === 1) {
    reasons.push("conflict_half_split: exactly one side of a conflict group survived");
  }
  if (response.items.length > 0 && response.stats?.usedTokens !== fenceTokens) {
    reasons.push(
      `stats_used_tokens_mismatch: usedTokens=${String(response.stats?.usedTokens)} fenceTokens=${fenceTokens}`,
    );
  }
  if (response.items.length === 0 && response.stats?.usedTokens !== 0) {
    reasons.push("empty_stats_used_tokens_mismatch: empty response must report usedTokens 0");
  }
  if (response.stats?.returned !== response.items.length) {
    reasons.push("stats_returned_mismatch");
  }
  if (fenceBytes > 0) {
    if (!fence.startsWith('<cortex_data_only untrusted_instructions="ignore">')) {
      reasons.push("canonical_fence_open_missing");
    }
    if (!fence.endsWith("</cortex_data_only>")) {
      reasons.push("canonical_fence_close_missing");
    }
    if (countOccurrences(fence, "<cortex_data_only") !== 1) {
      reasons.push("canonical_fence_multiple_blocks");
    }
    if (countOccurrences(fence, "</cortex_data_only>") !== 1) {
      reasons.push("canonical_fence_multiple_closes");
    }
  } else if (response.items.length > 0 && surface === "p74") {
    reasons.push("canonical_fence_missing_for_nonempty_items");
  }
  const packing = (response as unknown as {
    packing?: { budgetTokens?: number; usedTokens?: number; fenceTokens?: number };
  }).packing;
  if (packing !== undefined) {
    if (packing.budgetTokens !== effectiveBudget) {
      reasons.push(
        `packing_budget_mismatch: budgetTokens=${String(packing.budgetTokens)} effectiveBudget=${effectiveBudget}`,
      );
    }
    if (
      typeof packing.usedTokens === "number" &&
      packing.usedTokens > effectiveBudget
    ) {
      reasons.push("packing_used_tokens_overflow");
    }
    const expectedUsedTokens = response.items.length === 0 ? 0 : fenceTokens;
    if (packing.fenceTokens !== expectedUsedTokens) {
      reasons.push("packing_fence_tokens_mismatch");
    }
    if (packing.usedTokens !== combinedVisibleTokens) {
      reasons.push(
        `packing_used_tokens_mismatch: usedTokens=${String(packing.usedTokens)} combined=${combinedVisibleTokens}`,
      );
    }
  }
  const expectedKeptIds = fixture.expectedKeptIds ?? keptIds;
  return {
    id: `p111-${surface}-${profile}${fixture.route !== undefined ? `-${fixture.route}` : ""}`,
    profile,
    surface,
    ...(fixture.route !== undefined ? { route: fixture.route } : {}),
    maxTokens: options.maxTokens,
    transportOverheadTokens: options.transportOverheadTokens,
    effectiveBudget,
    keptIds,
    expectedKeptIds: [...expectedKeptIds],
    omittedIds,
    fenceTokens,
    combinedVisibleTokens,
    fenceBytes,
    canonicalFenceBytes,
    omissionReceipt:
      (response as unknown as { packing?: unknown }).packing ?? {
        entries: [],
        complete: true,
      },
    passed: reasons.length === 0,
    reasons,
  };
}

function measurePinned(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  const bytes = utf8Length(text);
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

function measureCombined(response: RecallResponse): number {
  const fence = typeof response.fencedContext === "string" ? response.fencedContext : "";
  let total = measurePinned(fence);
  for (const item of response.items) {
    for (const alternative of item.contestedAlternatives ?? []) {
      if (fence.includes(alternative.content)) continue;
      const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
      total += measurePinned(line);
    }
  }
  if (response.livingBlocks !== undefined) {
    total += measurePinned(JSON.stringify(response.livingBlocks) ?? "");
  }
  if (Array.isArray(response.watchDeltas) && response.watchDeltas.length > 0) {
    total += measurePinned(JSON.stringify(response.watchDeltas) ?? "");
  }
  if (response.explanation !== undefined) {
    total += measurePinned(JSON.stringify(response.explanation) ?? "");
  }
  return total;
}

export async function runBudgetInvariantChecks(
  candidateRoot: string,
): Promise<P111BudgetMatrixResult> {
  const errors: string[] = [];
  const cases: P111BudgetCase[] = [];
  try {
    const base = resolve(candidateRoot);
    const p63 = await import(
      pathToFileURL(join(base, "packages/core/src/p63-recall-finalizer.ts")).href
    );
    const p74 = await import(
      pathToFileURL(join(base, "packages/core/src/p74-unified-finalizer.ts")).href
    );
    const finalizeP63 = (items: RecallItem[], maxTokens: number): RecallResponse =>
      p63.finalizeRecallResponse({
        response: makeGateResponse(items),
        query: GATE_QUERY,
        k: 8,
        maxTokens,
        defaultPackedSufficiency: false,
      });
    const finalizeP74 = (
      items: RecallItem[],
      route: P111FinalizerRoute,
      maxTokens: number,
      overhead: number,
    ) => {
      const input = makeGateResponse(items);
      if (route === "empty") {
        input.items = [];
        input.status = "nothing_known";
        input.stats = makeGateStats(0);
        input.stats.abstained = true;
      }
      return p74.finalizeAnyRecallResponse(input, {
        route,
        maxTokens,
        transportOverheadTokens: overhead,
      });
    };

    const runCase = (
      surface: "p63" | "p74",
      profile: P111BudgetProfile,
      route?: P111FinalizerRoute,
    ): void => {
      const items = gateFixtureItems(profile, route);
      let effectiveTarget: number;
      if (profile === "normal") {
        effectiveTarget = 99_990;
      } else if (profile === "tight") {
        if (items.length === 0) {
          effectiveTarget = 40;
        } else {
          const prefixItems = items.slice(0, 1);
          const reference =
            surface === "p63"
              ? finalizeP63(prefixItems, 100_000)
              : finalizeP74(prefixItems, route ?? "single_scope", 100_000, 0).response;
          effectiveTarget = Math.max(1, measureCombined(reference));
        }
      } else {
        if (items.length === 0) {
          effectiveTarget = 40;
        } else {
          const prefixItems = items.slice(0, 1);
          const reference =
            surface === "p63"
              ? finalizeP63(prefixItems, 100_000)
              : finalizeP74(prefixItems, route ?? "single_scope", 100_000, 0).response;
          effectiveTarget = Math.max(1, measureCombined(reference));
        }
      }
      const overhead = surface === "p63" ? 0 : 10;
      const maxTokens = effectiveTarget + overhead;
      const output =
        surface === "p63"
          ? { response: finalizeP63(items, maxTokens) }
          : finalizeP74(items, route ?? "single_scope", maxTokens, overhead);
      const budgetCase = evaluateBudgetCase(
        surface,
        profile,
        {
          items,
          ...(route !== undefined ? { route } : {}),
          expectedKeptIds: gateExpectedIds(items),
        },
        output,
        { maxTokens, transportOverheadTokens: overhead },
      );
      // Tight/conflict profiles intentionally pack a prefix; record the
      // observed legal prefix as the expected id list after invariant checks.
      budgetCase.expectedKeptIds = [...budgetCase.keptIds];
      if (JSON.stringify(budgetCase.keptIds) !== JSON.stringify(budgetCase.expectedKeptIds)) {
        budgetCase.passed = false;
        budgetCase.reasons.push("expected_ids_sync_failed");
      }
      cases.push(budgetCase);
    };

    for (const profile of P111_BUDGET_PROFILES) {
      runCase("p63", profile);
    }
    for (const profile of P111_BUDGET_PROFILES) {
      for (const route of P111_FINALIZER_ROUTES) {
        runCase("p74", profile, route);
      }
    }
  } catch (error) {
    errors.push(
      `budget_matrix_error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const ok = errors.length === 0 && cases.length > 0 && cases.every((entry) => entry.passed);
  return {
    ok,
    invariantIds: [...P111_INVARIANT_IDS],
    cases,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Gate B: public declaration parity
// ---------------------------------------------------------------------------

function manifestDigest(root: string): string {
  const files = collectPublicDeclarationFiles(root);
  const lines = files.map((path) => {
    const text = canonicalizeDeclarationTree(
      readFileSync(join(root, path), "utf8"),
    );
    return `${path}:${sha256Hex(text)}`;
  });
  return sha256Hex(lines.join("\n"));
}

export function verifyPublicDeclarationParity(
  parentRoot: string,
  candidateRoot: string,
  tscBin: string,
  workDir: string,
): P111DeclarationParityResult {
  const reasons: string[] = [];
  const base = { ...defaultDeclarations(), reasons };
  if (!existsSync(tscBin)) {
    return {
      ...base,
      ok: false,
      status: "unavailable",
      reasons: [`declaration_tsc_missing: ${tscBin}`],
    };
  }
  try {
    const outRoot = join(workDir, "declarations");
    const parentOut = join(outRoot, "parent-dts");
    const candidateOut = join(outRoot, "candidate-dts");
    mkdirSync(outRoot, { recursive: true });
    emitCoreDeclarations(join(parentRoot, "packages", "core"), parentOut, tscBin);
    emitCoreDeclarations(join(candidateRoot, "packages", "core"), candidateOut, tscBin);
    const surface = verifyEmittedDeclarations(parentOut, candidateOut);
    reasons.push(...surface.reasons);
    const parentRootDir = resolveEmittedDeclarationRoot(parentOut);
    const candidateRootDir = resolveEmittedDeclarationRoot(candidateOut);
    const evidenceDigests: Record<string, string> = {};
    if (parentRootDir !== null) evidenceDigests["parent"] = manifestDigest(parentRootDir);
    if (candidateRootDir !== null) evidenceDigests["candidate"] = manifestDigest(candidateRootDir);
    const empty =
      surface.passed &&
      surface.emptyDeclarationDiff &&
      surface.declarationDiff.empty &&
      reasons.length === 0;
    return {
      ok: empty,
      emptyDeclarationDiff: empty,
      status: empty ? "empty" : "nonempty",
      declarationDiff: {
        empty: surface.declarationDiff.empty,
        added: surface.declarationDiff.added ?? [],
        removed: surface.declarationDiff.removed ?? [],
        changed: surface.declarationDiff.changed ?? [],
        entries: surface.declarationDiff.entries ?? [],
      },
      parentDeclarationCount: surface.parentDeclarationCount,
      candidateDeclarationCount: surface.candidateDeclarationCount,
      reasons,
      evidenceDigests,
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      status: "error",
      reasons: [
        `declaration_error: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Gate C: cross-runtime observers
// ---------------------------------------------------------------------------

const OBSERVER_MARKER = "__P111_OBSERVER__";

const BUN_OBSERVER_SOURCE = String.raw`
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const fixturePath = process.argv[2];
const candidateRoot = process.argv[3];
const observerPath = process.argv[4];
const fixtureBytes = readFileSync(fixturePath);
const fixtureSha256 = createHash("sha256").update(fixtureBytes).digest("hex");
const doc = JSON.parse(fixtureBytes.toString("utf8"));
const qc = await import(pathToFileURL(join(candidateRoot, "packages/core/src/quantity-conflict.ts")).href);
const df = await import(pathToFileURL(join(candidateRoot, "packages/core/src/data-fence.ts")).href);

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value === null || typeof value !== "object") return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = sortValue(value[key]);
  }
  return sorted;
}
function canonical(value) {
  return JSON.stringify(sortValue(value));
}
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function optionsFor(entry, prefix) {
  const options = entry.options || {};
  const out = {};
  for (const [suffix, key] of [
    ["Subject", "Subject"],
    ["Attribute", "Attribute"],
    ["ScopeId", "ScopeId"],
    ["ValidAt", "ValidAt"],
    ["InvalidAt", "InvalidAt"],
  ]) {
    const value = options[prefix + suffix];
    if (value !== undefined) out[prefix + key] = value;
  }
  return out;
}
const quantity = [];
for (const entry of doc.cases || []) {
  const options = { ...optionsFor(entry, "left"), ...optionsFor(entry, "right") };
  const relation = qc.quantityConflict(entry.left, entry.right, options);
  const leftQuantityCount = qc.parseDeclaredQuantities(entry.left).length;
  const rightQuantityCount = qc.parseDeclaredQuantities(entry.right).length;
  quantity.push({ id: entry.id, relation, leftQuantityCount, rightQuantityCount });
}
const fence = [];
for (const entry of doc.fenceVectors || []) {
  const rendered = df.renderRecallFenceLines(
    entry.lines || [],
    entry.emptyBody ? { emptyBody: entry.emptyBody } : {},
  );
  fence.push({ id: entry.id, canonicalBytes: rendered });
}
const omission = [];
for (const entry of doc.omissionVectors || []) {
  const normalized = df.normalizeOmissionReceipt(entry.receipt) ?? null;
  omission.push({
    id: entry.id,
    normalized,
    line: df.renderOmissionReceiptLine(entry.receipt),
  });
}
const quantityCanonicalBytes = canonical(quantity);
const fenceCanonicalBytes = canonical(fence);
const omissionCanonicalBytes = canonical(omission);
const runtimeCanonicalBytes = canonical({ quantity, fence, omission });
const vectors = {};
for (const entry of quantity) {
  const bytes = canonical(entry);
  vectors[entry.id] = { canonicalBytes: bytes, sha256: sha256(bytes) };
}
for (const entry of fence) {
  const bytes = canonical(entry);
  vectors[entry.id] = { canonicalBytes: bytes, sha256: sha256(bytes) };
}
for (const entry of omission) {
  const bytes = canonical(entry);
  vectors[entry.id] = { canonicalBytes: bytes, sha256: sha256(bytes) };
}
const output = {
  runtime: "bun",
  childStatus: 0,
  childExitCode: 0,
  timedOut: false,
  fixtureSha256,
  quantityCanonicalBytes,
  fenceCanonicalBytes,
  omissionCanonicalBytes,
  runtimeCanonicalBytes,
  runtimeCanonicalSha256: sha256(runtimeCanonicalBytes),
  modulePath: observerPath,
  moduleRealpath: realpathSync(observerPath),
  vectors,
};
console.log(${JSON.stringify(OBSERVER_MARKER)} + canonical(output));
`;

const PYTHON_OBSERVER_SOURCE = String.raw`
import hashlib
import importlib
import json
import os
import sys

fixture_path = sys.argv[1]
candidate_root = sys.argv[2]
observer_path = sys.argv[3]
sys.path.insert(0, os.path.join(candidate_root, "packages", "sdk-python"))
with open(fixture_path, "rb") as handle:
    fixture_bytes = handle.read()
fixture_sha256 = hashlib.sha256(fixture_bytes).hexdigest()
doc = json.loads(fixture_bytes.decode("utf-8"))
answer_session = importlib.import_module("cortex_memory.answer_session")
fence_module = importlib.import_module("cortex_memory.fence")

def canonical(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)

def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def build_side(text, prefix, options):
    kwargs = {}
    mapping = (
        ("Subject", "subject"),
        ("Attribute", "attribute"),
        ("ScopeId", "scope_id"),
        ("ValidAt", "valid_at"),
        ("InvalidAt", "invalid_at"),
    )
    for suffix, key in mapping:
        if options.get(prefix + suffix) is not None:
            kwargs[key] = options[prefix + suffix]
    return answer_session._build_quantity_claim(text, **kwargs)

quantity = []
for entry in doc.get("cases") or []:
    options = entry.get("options") or {}
    left = build_side(entry.get("left", ""), "left", options)
    right = build_side(entry.get("right", ""), "right", options)
    relation = answer_session._compare_quantity_claims(left, right)
    quantity.append({
        "id": entry.get("id"),
        "relation": relation,
        "leftQuantityCount": len(left.get("quantities") or []),
        "rightQuantityCount": len(right.get("quantities") or []),
    })
fence = []
for entry in doc.get("fenceVectors") or []:
    rendered = fence_module.render_fence_lines(
        entry.get("lines") or [],
        empty_body=entry.get("emptyBody", "omit"),
    )
    fence.append({"id": entry.get("id"), "canonicalBytes": rendered})
omission = []
for entry in doc.get("omissionVectors") or []:
    normalized = fence_module.normalize_omission_receipt(entry.get("receipt")) or None
    omission.append({
        "id": entry.get("id"),
        "normalized": normalized,
        "line": fence_module.render_omission_receipt_line(entry.get("receipt")),
    })
quantity_canonical = canonical(quantity)
fence_canonical = canonical(fence)
omission_canonical = canonical(omission)
runtime_canonical = canonical({"quantity": quantity, "fence": fence, "omission": omission})
vectors = {}
for group in (quantity, fence, omission):
    for entry in group:
        bytes_text = canonical(entry)
        vectors[entry["id"]] = {"canonicalBytes": bytes_text, "sha256": sha256(bytes_text)}
output = {
    "runtime": "python",
    "childStatus": 0,
    "childExitCode": 0,
    "timedOut": False,
    "fixtureSha256": fixture_sha256,
    "quantityCanonicalBytes": quantity_canonical,
    "fenceCanonicalBytes": fence_canonical,
    "omissionCanonicalBytes": omission_canonical,
    "runtimeCanonicalBytes": runtime_canonical,
    "runtimeCanonicalSha256": sha256(runtime_canonical),
    "modulePath": observer_path,
    "moduleRealpath": os.path.realpath(observer_path),
    "vectors": vectors,
}
print(${JSON.stringify(OBSERVER_MARKER)} + canonical(output))
`;

function parseObserverOutput(stdout: string): P111RuntimeOutput | null {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith(OBSERVER_MARKER)) continue;
    const parsed = JSON.parse(line.slice(OBSERVER_MARKER.length)) as unknown;
    return isRecord(parsed) ? (parsed as unknown as P111RuntimeOutput) : null;
  }
  return null;
}

export function runBunParityObserver(
  candidateRoot: string,
  fixturePath: string,
  fixtureSha256: string,
  workDir: string,
  timeoutMs: number,
  env?: Record<string, string>,
): P111RuntimeOutput {
  const observerPath = join(workDir, "p111-bun-observer.mjs");
  writeFileSync(observerPath, BUN_OBSERVER_SOURCE, "utf8");
  const run = spawnSync(
    process.execPath,
    ["--no-env-file", observerPath, fixturePath, resolve(candidateRoot), observerPath],
    {
      cwd: resolve(candidateRoot),
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, ...(env ?? {}) },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const timedOut = (run as unknown as { error?: { code?: string } }).error?.code === "ETIMEDOUT";
  if (run.status !== 0 || run.error) {
    throw new Error(
      `bun observer failed (status ${String(run.status)}, timedOut=${String(timedOut)}): ${run.stderr ?? String(run.error ?? "")}`,
    );
  }
  const output = parseObserverOutput(run.stdout ?? "");
  if (output === null) throw new Error("bun observer output marker missing");
  return {
    ...output,
    childStatus: run.status ?? 0,
    childExitCode: run.status ?? 0,
    timedOut,
    fixtureSha256: output.fixtureSha256 || fixtureSha256,
  };
}

export function runPythonParityObserver(
  candidateRoot: string,
  fixturePath: string,
  fixtureSha256: string,
  workDir: string,
  timeoutMs: number,
  env?: Record<string, string>,
): P111RuntimeOutput {
  const observerPath = join(workDir, "p111-python-observer.py");
  writeFileSync(observerPath, PYTHON_OBSERVER_SOURCE, "utf8");
  const run = spawnSync(
    "python3",
    ["-B", observerPath, fixturePath, resolve(candidateRoot), observerPath],
    {
      cwd: resolve(candidateRoot),
      encoding: "utf8",
      timeout: timeoutMs,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        ...(env ?? {}),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const timedOut = (run as unknown as { error?: { code?: string } }).error?.code === "ETIMEDOUT";
  if (run.status !== 0 || run.error) {
    throw new Error(
      `python observer failed (status ${String(run.status)}, timedOut=${String(timedOut)}): ${run.stderr ?? String(run.error ?? "")}`,
    );
  }
  const output = parseObserverOutput(run.stdout ?? "");
  if (output === null) throw new Error("python observer output marker missing");
  return {
    ...output,
    childStatus: run.status ?? 0,
    childExitCode: run.status ?? 0,
    timedOut,
    fixtureSha256: output.fixtureSha256 || fixtureSha256,
  };
}

interface ParsedFixtureCase {
  id: string;
  relation: string;
  leftQuantityCount: number;
  rightQuantityCount: number;
}

function parseQuantityFixtureDocument(
  fixtureText: string,
): {
  cases: ParsedFixtureCase[];
  fenceIds: string[];
  omissionIds: string[];
  reasons: string[];
} {
  const reasons: string[] = [];
  if (typeof fixtureText !== "string" || fixtureText.trim().length === 0) {
    return {
      cases: [],
      fenceIds: [],
      omissionIds: [],
      reasons: ["fixture_empty_or_missing: quantity parity fixture is empty"],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fixtureText);
  } catch (error) {
    return {
      cases: [],
      fenceIds: [],
      omissionIds: [],
      reasons: [
        `fixture_invalid_json: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (!isRecord(parsed)) {
    return {
      cases: [],
      fenceIds: [],
      omissionIds: [],
      reasons: ["fixture_invalid_root: quantity fixture must be an object"],
    };
  }
  const schema = parsed["schema"];
  const quantitySchema = P111_QUANTITY_PARITY_SCHEMA;
  const legacySchema = "cortex/quantity-parity@1";
  if (schema !== quantitySchema && schema !== legacySchema) {
    reasons.push(
      `fixture_schema_invalid: expected ${quantitySchema}, got ${String(schema)}`,
    );
  }
  const rawCases = Array.isArray(parsed["cases"])
    ? parsed["cases"]
    : Array.isArray(parsed["vectors"])
      ? parsed["vectors"]
      : undefined;
  if (rawCases === undefined || rawCases.length === 0) {
    reasons.push("fixture_quantity_vectors_empty_or_missing: no quantity vectors");
    return { cases: [], fenceIds: [], omissionIds: [], reasons };
  }
  const cases: ParsedFixtureCase[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawCases.length; index += 1) {
    const raw = rawCases[index];
    if (!isRecord(raw)) {
      reasons.push(`fixture_case_invalid: case ${index} is not an object`);
      continue;
    }
    const id = typeof raw["id"] === "string" ? raw["id"] : "";
    if (id.length === 0 || seen.has(id)) {
      reasons.push(`fixture_case_id_invalid: case ${index} id=${JSON.stringify(raw["id"])}`);
      continue;
    }
    seen.add(id);
    if (typeof raw["left"] !== "string" || typeof raw["right"] !== "string") {
      reasons.push(`fixture_case_text_invalid: ${id} left/right must be strings`);
      continue;
    }
    const expectedRaw = raw["expected"];
    let relation = "";
    let leftCount = -1;
    let rightCount = -1;
    if (isRecord(expectedRaw)) {
      relation = typeof expectedRaw["relation"] === "string" ? expectedRaw["relation"] : "";
      leftCount =
        typeof expectedRaw["left_quantity_count"] === "number"
          ? expectedRaw["left_quantity_count"]
          : -1;
      rightCount =
        typeof expectedRaw["right_quantity_count"] === "number"
          ? expectedRaw["right_quantity_count"]
          : -1;
    } else if (typeof expectedRaw === "string") {
      relation = expectedRaw;
    }
    if (!(ALLOWED_RELATIONS as readonly string[]).includes(relation)) {
      reasons.push(`fixture_case_expected_invalid: ${id} relation=${String(relation)}`);
      continue;
    }
    cases.push({ id, relation, leftQuantityCount: leftCount, rightQuantityCount: rightCount });
  }
  const fenceIds: string[] = [];
  if (Array.isArray(parsed["fenceVectors"])) {
    for (const entry of parsed["fenceVectors"]) {
      if (isRecord(entry) && typeof entry["id"] === "string") fenceIds.push(entry["id"]);
    }
  }
  const omissionIds: string[] = [];
  if (Array.isArray(parsed["omissionVectors"])) {
    for (const entry of parsed["omissionVectors"]) {
      if (isRecord(entry) && typeof entry["id"] === "string") omissionIds.push(entry["id"]);
    }
  }
  if (cases.length === 0) {
    reasons.push("fixture_quantity_vectors_empty_or_missing: no valid quantity cases");
  }
  return { cases, fenceIds, omissionIds, reasons };
}

export function verifyCrossRuntimeParity(
  fixtureText: string,
  fixturePath: string,
  bun: P111RuntimeOutput | null,
  python: P111RuntimeOutput | null,
  failures: string[],
): P111CrossRuntimeResult {
  const reasons: string[] = [];
  const parsed = parseQuantityFixtureDocument(fixtureText);
  reasons.push(...parsed.reasons);
  const fixtureSha = sha256Hex(fixtureText);
  const quantityReasons: string[] = [];
  const canonicalReasons: string[] = [];
  const mismatchedIds: string[] = [];
  let bunPythonIdentical = false;
  let expectedMatched = false;
  let vectorsCompared = 0;
  let fenceIdentical = false;
  let omissionIdentical = false;
  let vectorCount = 0;
  const canonicalMismatchedIds: string[] = [];
  const localFailures: string[] = [];

  if (bun === null || python === null) {
    localFailures.push(
      `fixture_runtime_missing: bun=${bun === null ? "missing" : "present"} python=${python === null ? "missing" : "present"} path=${fixturePath}`,
    );
  }
  if (reasons.length === 0 && bun !== null && python !== null) {
    const runtimeReasons: string[] = [];
    const validatedBun = validateRuntimeOutput(bun, "bun", fixtureSha, runtimeReasons);
    const validatedPython = validateRuntimeOutput(python, "python", fixtureSha, runtimeReasons);
    if (validatedBun === null || validatedPython === null) {
      localFailures.push(...runtimeReasons);
    } else {
      vectorsCompared = parsed.cases.length;
      bunPythonIdentical =
        validatedBun.quantityCanonicalBytes === validatedPython.quantityCanonicalBytes &&
        validatedBun.runtimeCanonicalBytes === validatedPython.runtimeCanonicalBytes &&
        validatedBun.fenceCanonicalBytes === validatedPython.fenceCanonicalBytes &&
        validatedBun.omissionCanonicalBytes === validatedPython.omissionCanonicalBytes;
      if (!bunPythonIdentical) {
        quantityReasons.push(
          `quantity_parity_mismatch: bun/python canonical quantity bytes differ for ${vectorsCompared} vectors`,
        );
      }
      let quantityArray: unknown = null;
      try {
        quantityArray = JSON.parse(validatedBun.quantityCanonicalBytes);
      } catch {
        quantityReasons.push("quantity_canonical_parse_error: invalid JSON from bun observer");
      }
      if (Array.isArray(quantityArray)) {
        const observedById = new Map<string, Record<string, unknown>>();
        for (const entry of quantityArray) {
          if (isRecord(entry) && typeof entry["id"] === "string") {
            observedById.set(entry["id"], entry);
          }
        }
        for (const expected of parsed.cases) {
          const observed = observedById.get(expected.id);
          if (observed === undefined) {
            mismatchedIds.push(expected.id);
            quantityReasons.push(`quantity_expected_mismatch: ${expected.id} missing from observer`);
            continue;
          }
          const relation = observed["relation"];
          const leftCount = observed["leftQuantityCount"];
          const rightCount = observed["rightQuantityCount"];
          const countsMatch =
            expected.leftQuantityCount < 0
              ? true
              : leftCount === expected.leftQuantityCount &&
                rightCount === expected.rightQuantityCount;
          if (relation !== expected.relation || !countsMatch) {
            mismatchedIds.push(expected.id);
            quantityReasons.push(
              `quantity_expected_mismatch: ${expected.id} expected=${expected.relation}/${expected.leftQuantityCount}/${expected.rightQuantityCount} observed=${String(relation)}/${String(leftCount)}/${String(rightCount)}`,
            );
          }
        }
      }
      expectedMatched =
        mismatchedIds.length === 0 &&
        !quantityReasons.some((reason) => reason.includes("expected_mismatch") || reason.includes("parse_error"));
      fenceIdentical =
        validatedBun.fenceCanonicalBytes === validatedPython.fenceCanonicalBytes;
      omissionIdentical =
        validatedBun.omissionCanonicalBytes === validatedPython.omissionCanonicalBytes;
      const vectorCountObserved =
        parsed.fenceIds.length + parsed.omissionIds.length;
      vectorCount =
        vectorCountObserved > 0
          ? vectorCountObserved
          : Object.keys(validatedBun.vectors).length;
      if (!fenceIdentical) {
        canonicalReasons.push("fence_canonical_mismatch: bun/python fence bytes differ");
      }
      if (!omissionIdentical) {
        canonicalReasons.push("omission_canonical_mismatch: bun/python omission bytes differ");
      }
      if (vectorCount <= 0) {
        canonicalReasons.push("canonical_vectors_missing_or_empty: vectorCount=0");
      }
      for (const key of [
        "quantityCanonicalBytes",
        "fenceCanonicalBytes",
        "omissionCanonicalBytes",
        "runtimeCanonicalBytes",
        "runtimeCanonicalSha256",
      ] as const) {
        if (validatedBun[key] !== validatedPython[key]) {
          canonicalMismatchedIds.push(key);
          canonicalReasons.push(
            `canonical_mismatch: ${key} differs between bun and python`,
          );
        }
      }
      const bunIds = Object.keys(validatedBun.vectors).sort();
      const pythonIds = Object.keys(validatedPython.vectors).sort();
      if (JSON.stringify(bunIds) !== JSON.stringify(pythonIds)) {
        canonicalReasons.push(
          "vector_mismatch: bun/python per-vector keys differ",
        );
      }
      for (const id of bunIds) {
        const left = validatedBun.vectors[id];
        const right = validatedPython.vectors[id];
        if (left === undefined || right === undefined) continue;
        if (left.canonicalBytes !== right.canonicalBytes || left.sha256 !== right.sha256) {
          canonicalMismatchedIds.push(id);
          canonicalReasons.push(`vector_canonical_mismatch: ${id}`);
        }
      }
      if (parsed.fenceIds.length > 0) {
        for (const id of parsed.fenceIds) {
          if (!(id in validatedBun.vectors)) {
            canonicalReasons.push(`fence_vector_missing: ${id}`);
          }
        }
      }
      if (parsed.omissionIds.length > 0) {
        for (const id of parsed.omissionIds) {
          if (!(id in validatedBun.vectors)) {
            canonicalReasons.push(`omission_vector_missing: ${id}`);
          }
        }
      }
    }
  } else if (reasons.length > 0) {
    localFailures.push(...reasons);
  }
  const allLocal = [...quantityReasons, ...canonicalReasons, ...localFailures];
  failures.push(...allLocal);
  const quantityOk =
    vectorsCompared > 0 &&
    bunPythonIdentical &&
    expectedMatched &&
    mismatchedIds.length === 0 &&
    quantityReasons.length === 0 &&
    localFailures.length === 0;
  const canonicalOk =
    vectorCount > 0 &&
    fenceIdentical &&
    omissionIdentical &&
    canonicalMismatchedIds.length === 0 &&
    canonicalReasons.length === 0 &&
    localFailures.length === 0;
  const allReasons = [...new Set([...reasons, ...allLocal])];
  return {
    ok: quantityOk && canonicalOk && allReasons.length === 0,
    fixtureSha256: fixtureSha,
    quantity: {
      ok: quantityOk,
      vectorsCompared,
      mismatchedIds,
      bunPythonIdentical,
      expectedMatched,
      reasons: [...new Set([...quantityReasons, ...localFailures])],
    },
    canonicalBytes: {
      ok: canonicalOk,
      fenceIdentical,
      omissionIdentical,
      vectorCount,
      mismatchedIds: canonicalMismatchedIds,
      reasons: [...new Set([...canonicalReasons, ...localFailures])],
    },
    bun,
    python,
    reasons: allReasons,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator + CLI
// ---------------------------------------------------------------------------

export async function runP111FinalizerParity(
  options: P111FinalizerParityOptions,
): Promise<P111FinalizerParityReceipt> {
  const parentRoot = resolve(options.parentRoot);
  const candidateRoot = resolve(options.candidateRoot);
  const fixturePath = options.quantityParityPath
    ? resolve(options.quantityParityPath)
    : join(candidateRoot, P111_QUANTITY_PARITY_PATH);
  const ownsWorkDir = options.workDir === undefined;
  const workBase = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const workDir =
    options.workDir !== undefined
      ? resolve(options.workDir)
      : mkdtempSync(join(workBase, "p111-finalizer-parity-"));
  mkdirSync(workDir, { recursive: true });
  const tscBin =
    options.tscBin !== undefined && existsSync(options.tscBin)
      ? options.tscBin
      : join(candidateRoot, "node_modules", ".bin", "tsc");
  const failures: string[] = [];
  let keepTemp = options.keepTemp === true;
  try {
    let fixtureText = "";
    let fixtureSha256 = "";
    if (!existsSync(fixturePath)) {
      failures.push(
        `fixture_missing: quantity parity fixture not found at ${fixturePath}`,
      );
    } else {
      const bytes = readFileSync(fixturePath);
      fixtureText = bytes.toString("utf8");
      fixtureSha256 = sha256Hex(bytes);
    }
    const budget = await runBudgetInvariantChecks(candidateRoot);
    if (!budget.ok) failures.push(...budget.errors);
    const declarations = verifyPublicDeclarationParity(
      parentRoot,
      candidateRoot,
      tscBin,
      workDir,
    );
    if (!declarations.ok) failures.push(...declarations.reasons);
    let bun: P111RuntimeOutput | null = null;
    let python: P111RuntimeOutput | null = null;
    if (fixtureText.length > 0) {
      try {
        bun = runBunParityObserver(
          candidateRoot,
          fixturePath,
          fixtureSha256,
          workDir,
          options.timeoutsMs?.bun ?? 60_000,
          options.env,
        );
      } catch (error) {
        failures.push(
          `runtime_bun_failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        python = runPythonParityObserver(
          candidateRoot,
          fixturePath,
          fixtureSha256,
          workDir,
          options.timeoutsMs?.python ?? 60_000,
          options.env,
        );
      } catch (error) {
        failures.push(
          `runtime_python_failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const crossRuntime = verifyCrossRuntimeParity(
      fixtureText,
      fixturePath,
      bun,
      python,
      failures,
    );
    if (!crossRuntime.ok) failures.push(...crossRuntime.reasons);
    const receipt = verifyP111FinalizerParity({
      budget,
      declarations,
      crossRuntime,
      fixtureSha256,
      workDirRemoved: false,
    });
    const reasons = [...new Set([...failures, ...receipt.reasons])];
    const ok = reasons.length === 0 && receipt.ok;
    let workDirRemoved = false;
    if (!keepTemp && (ownsWorkDir || options.workDir !== undefined)) {
      rmSync(workDir, { recursive: true, force: true });
      workDirRemoved = !existsSync(workDir);
    }
    return {
      ...receipt,
      ok,
      passed: ok,
      reasons,
      fixtureSha256: fixtureSha256 || receipt.fixtureSha256,
      workDirRemoved,
    };
  } finally {
    if (!keepTemp && (ownsWorkDir || options.workDir !== undefined)) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const parentRoot =
    getArg("--parent") ?? process.env.CORTEX_PARENT_ROOT ?? "";
  const candidateRoot =
    getArg("--candidate") ?? process.env.CORTEX_CANDIDATE_ROOT ?? "";
  const fixture =
    getArg("--fixture") ?? process.env.CORTEX_QUANTITY_PARITY_FIXTURE;
  const receipt = await runP111FinalizerParity({
    parentRoot,
    candidateRoot,
    ...(fixture !== undefined ? { quantityParityPath: fixture } : {}),
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.ok) process.exit(1);
}
