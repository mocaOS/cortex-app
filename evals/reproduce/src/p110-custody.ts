/**
 * Wave 110 Lane 1 — exact-tree custody gate-integrity verifier and manifest
 * builder (`cortex/p110-custody@1`).
 *
 * Pure, offline, fail-closed: every mandatory gate must bind to one single
 * tree digest, exit zero, carry a non-empty safe argv, and reference artifacts
 * whose SHA-256 is recomputed from on-disk bytes. Protected files must remain
 * byte-identical to their declared hashes.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { canonicalizeDeclarationTree } from "./p109-api-contract.ts";

export const P110_CUSTODY_SCHEMA = "cortex/p110-custody@1" as const;
export const P110_SHA256_HEX = /^[0-9a-f]{64}$/;
export const P110_CORE_DECLARATION_COUNT = 223 as const;
export const P110_CORE_DECLARATION_DIR = "packages/core/src" as const;
export const P110_CORE_DECLARATION_DIGEST =
  "e265aeec80f894ad296b69c29a4a662b1f0cd711a095e3e0207a4b299bbb367b";
export const P110_PYTHON_LEAK_SEGMENTS = ["__pycache__"] as const;
export const P110_PYTHON_LEAK_SUFFIXES = [".pyc", ".pyo"] as const;

export const P110_MANDATORY_GATES: readonly string[] = [
  "typecheck",
  "test:ts",
  "test:py",
  "p99-wire",
  "recovery-convergence",
  "decisions",
  "capacity-ops-audit",
  "public-claims-parity",
  "distribution-five-packages-python-wheel",
  "docs-portal-zudoku-build",
  "handoff-ledger",
] as const;

export const P110_ERROR_CODES = [
  "missing_gate",
  "duplicate_gate",
  "extra_gate",
  "skipped_gate",
  "mixed_digest",
  "invalid_tree_digest",
  "nonzero_exit",
  "invalid_argv",
  "artifact_missing",
  "artifact_hash_mismatch",
  "protected_file_missing",
  "protected_file_modified",
  "protected_file_extra",
  "manifest_mismatch",
  "malformed_record",
  "root_invalid",
  "mandatory_gates_narrowed",
  "artifact_duplicate",
  "artifact_symlink",
  "protected_symlink",
  "protected_scan_failed",
  "bytecode_leak",
  "bytecode_scan_failed",
  "declaration_surface_missing",
  "declaration_count_mismatch",
  "declaration_digest_mismatch",
  "declaration_parent_mismatch",
  "seal_parent_missing",
  "seal_digest_mismatch",
  "seal_chain_broken",
  "seal_chain_cycle",
] as const;

export type P110CustodyErrorCode = (typeof P110_ERROR_CODES)[number];

export interface CustodyFileRef {
  path: string;
  sha256: string;
}

export interface CustodyGateRecord {
  gateId: string;
  argv: readonly string[];
  exitCode: number;
  treeDigest: string;
  skipped?: boolean;
  artifacts: readonly CustodyFileRef[];
}

export interface CustodyDeclarationParityInput {
  declarationDir?: string;
  expectedCount?: number;
  expectedDigest?: string;
  parentDeclarationDir?: string;
  parentDeclarationDigest?: string;
  requireParentParity?: boolean;
  files?: readonly CustodyFileRef[];
}

export interface CustodySealLink {
  sealId: string;
  treeDigest: string;
  parentDigest: string | null;
  digest: string;
}

export interface CustodySealChainInput {
  current: {
    sealId: string;
    parentDigest: string | null;
    treeDigest?: string;
    digest: string;
  };
  ancestors: readonly CustodySealLink[];
  anchorDigest?: string | null;
  requireAnchor?: boolean;
}

export interface CustodyInput {
  expectedTreeDigest: string;
  mandatoryGates?: readonly string[];
  gates: readonly CustodyGateRecord[];
  protectedFiles: readonly CustodyFileRef[];
  rootDir: string;
  requiredProtectedPaths?: readonly string[];
  exactRequiredProtectedPaths?: boolean;
  protectedRoots?: readonly string[];
  declarationParity?: CustodyDeclarationParityInput;
  sealChain?: CustodySealChainInput;
}

export interface CustodyError {
  code: P110CustodyErrorCode;
  gateId: string | null;
  path: string | null;
  detail: string;
}

export interface CustodyManifest {
  schema: typeof P110_CUSTODY_SCHEMA;
  treeDigest: string;
  gates: readonly {
    gateId: string;
    argv: readonly string[];
    exitCode: number;
    artifacts: readonly CustodyFileRef[];
  }[];
  protectedFiles: readonly CustodyFileRef[];
  manifestDigest: string;
}

export interface CustodyVerification {
  ok: boolean;
  errors: readonly CustodyError[];
  treeDigest: string;
  manifest: CustodyManifest | null;
  manifestDigest: string | null;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes("\0") || path.includes("\\")) return false;
  if (isAbsolute(path)) return false;
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === "." || segment.length === 0) return false;
  }
  return true;
}

function isContained(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Recompute SHA-256 over file bytes; null on missing, unreadable, symlink or unsafe path. */
export function sha256FileHex(rootDir: string, relativePath: string): string | null {
  try {
    if (typeof rootDir !== "string" || rootDir.length === 0) return null;
    if (typeof relativePath !== "string" || !safeRelativePath(relativePath)) return null;
    const rootReal = realpathSync(rootDir);
    const full = join(rootReal, relativePath);
    if (!existsSync(full)) return null;
    if (lstatSync(full).isSymbolicLink()) return null;
    const real = realpathSync(full);
    if (!isContained(rootReal, real)) return null;
    const info = statSync(real);
    if (!info.isFile() || lstatSync(real).isSymbolicLink()) return null;
    return sha256Hex(readFileSync(real));
  } catch {
    return null;
  }
}

export function sha256RegularFileHex(rootDir: string, relativePath: string): string | null {
  return sha256FileHex(rootDir, relativePath);
}

export interface PythonBytecodeLeakScan {
  ok: boolean;
  leaks: readonly string[];
  errors: readonly string[];
}

/** Deterministic recursive walk detecting __pycache__ directories and .pyc/.pyo files. */
export function detectPythonBytecodeLeaks(
  rootDir: string,
  scanRoots?: readonly string[],
): PythonBytecodeLeakScan {
  const leaks: string[] = [];
  const errors: string[] = [];
  const visited = new Set<string>();
  const walk = (relativeDir: string): void => {
    const dir = relativeDir.length === 0 ? rootDir : join(rootDir, relativeDir);
    let realDir = dir;
    try {
      realDir = realpathSync(dir);
      if (visited.has(realDir)) return;
      visited.add(realDir);
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const entry of entries) {
        const rel = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if ((P110_PYTHON_LEAK_SEGMENTS as readonly string[]).includes(entry.name)) {
            leaks.push(rel);
            continue;
          }
          walk(rel);
        } else {
          if ((P110_PYTHON_LEAK_SUFFIXES as readonly string[]).some((suffix) => entry.name.endsWith(suffix))) {
            leaks.push(rel);
          }
        }
      }
    } catch (error) {
      errors.push(`bytecode scan failed for ${relativeDir || "."}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  try {
    if (typeof rootDir !== "string" || rootDir.length === 0 || !existsSync(rootDir)) {
      return { ok: false, leaks, errors: ["rootDir missing for bytecode scan"] };
    }
    const roots = scanRoots !== undefined && scanRoots.length > 0 ? scanRoots : [""];
    for (const root of roots) {
      if (root.length > 0 && !safeRelativePath(root)) {
        errors.push(`unsafe bytecode scan root ${root}`);
        continue;
      }
      walk(root);
    }
  } catch (error) {
    errors.push(`bytecode scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { ok: leaks.length === 0 && errors.length === 0, leaks: [...new Set(leaks)].sort(), errors };
}

function collectPublicDeclarationPathsSafe(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false;
    let found = false;
    const walk = (current: string): void => {
      if (found) return;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "internal") continue;
          walk(full);
        } else if (entry.name.endsWith(".d.ts")) {
          found = true;
          return;
        }
      }
    };
    walk(dir);
    return found;
  } catch {
    return false;
  }
}

export interface CoreDeclarationDigestResult {
  ok: boolean;
  count: number;
  digest: string | null;
  files: readonly CustodyFileRef[];
  errors: readonly string[];
}

function collectPublicDeclarationPaths(root: string, current: string, out: string[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const full = join(current, entry.name);
    const rel = relative(root, full).split("\\").join("/");
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (rel.split("/").includes("internal")) continue;
      collectPublicDeclarationPaths(root, full, out);
      continue;
    }
    if (rel.split("/").includes("internal")) continue;
    if (entry.name.endsWith(".d.ts")) out.push(rel);
  }
}

export function computeCoreDeclarationDigest(declarationDir: string): CoreDeclarationDigestResult {
  const errors: string[] = [];
  const files: CustodyFileRef[] = [];
  try {
    if (typeof declarationDir !== "string" || declarationDir.length === 0 || !existsSync(declarationDir)) {
      return { ok: false, count: 0, digest: null, files, errors: [`declaration directory missing: ${String(declarationDir)}`] };
    }
    const paths: string[] = [];
    collectPublicDeclarationPaths(declarationDir, declarationDir, paths);
    if (paths.length === 0) {
      // Support source-tree fixtures: 223 public .ts files excluding internal/.
      const tsWalk = (current: string): void => {
        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        )) {
          const full = join(current, entry.name);
          const rel = relative(declarationDir, full).split("\\").join("/");
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (rel.split("/").includes("internal")) continue;
            tsWalk(full);
            continue;
          }
          if (rel.split("/").includes("internal")) continue;
          if (entry.name.endsWith(".ts")) paths.push(rel);
        }
      };
      tsWalk(declarationDir);
    }
    paths.sort();
    for (const rel of paths) {
      const full = join(declarationDir, rel);
      const lstat = lstatSync(full);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        errors.push(`declaration entry is not a regular file: ${rel}`);
        continue;
      }
      const canonical = canonicalizeDeclarationTree(readFileSync(full, "utf8"));
      files.push({ path: rel, sha256: sha256Hex(canonical) });
    }
    if (errors.length > 0) {
      return { ok: false, count: files.length, digest: null, files, errors };
    }
    const digest = sha256Hex(canonicalJson([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))));
    return { ok: true, count: files.length, digest, files, errors: [] };
  } catch (error) {
    errors.push(`declaration digest failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, count: files.length, digest: null, files, errors };
  }
}

/** Pure continuity verifier for the ordered seal parent chain. */
export function verifySealParentChain(
  chain: CustodySealChainInput,
): { ok: boolean; errors: readonly string[]; headDigest: string | null } {
  const errors: string[] = [];
  const result = (ok: boolean, head: string | null) => ({ ok, errors: [...new Set(errors)], headDigest: head });
  if (!isRecord(chain)) {
    errors.push("sealChain must be an object");
    return result(false, null);
  }
  const current = chain.current;
  if (!isRecord(current)) {
    errors.push("sealChain.current missing");
    return result(false, null);
  }
  const ancestors = Array.isArray(chain.ancestors) ? chain.ancestors : null;
  if (ancestors === null) {
    errors.push("sealChain.ancestors must be an array");
    return result(false, null);
  }
  const seenSealIds = new Set<string>();
  const seenDigests = new Set<string>();
  const expectedDigest = (link: { sealId: string; treeDigest: string; parentDigest: string | null }): string =>
    sha256Hex(canonicalJson({ sealId: link.sealId, treeDigest: link.treeDigest, parentDigest: link.parentDigest }));
  let previousDigest: string | null = null;
  for (let i = 0; i < ancestors.length; i += 1) {
    const raw: unknown = ancestors[i];
    if (!isRecord(raw)) {
      errors.push(`sealChain.ancestors[${i}] malformed`);
      continue;
    }
    const sealId = raw["sealId"];
    const treeDigest = raw["treeDigest"];
    const parentDigest = raw["parentDigest"];
    const digest = raw["digest"];
    if (typeof sealId !== "string" || sealId.trim().length === 0) errors.push(`sealChain.ancestors[${i}].sealId invalid`);
    else if (seenSealIds.has(sealId)) errors.push(`seal_chain_cycle: duplicate sealId ${sealId}`);
    else seenSealIds.add(sealId);
    if (typeof treeDigest !== "string" || !P110_SHA256_HEX.test(treeDigest)) {
      errors.push(`sealChain.ancestors[${i}].treeDigest invalid`);
    }
    if (parentDigest !== null && (typeof parentDigest !== "string" || !P110_SHA256_HEX.test(parentDigest))) {
      errors.push(`sealChain.ancestors[${i}].parentDigest invalid`);
    }
    if (typeof digest !== "string" || !P110_SHA256_HEX.test(digest)) {
      errors.push(`seal_digest_mismatch: sealChain.ancestors[${i}].digest invalid`);
    } else if (seenDigests.has(digest)) {
      errors.push(`seal_chain_cycle: duplicate seal digest ${digest}`);
    } else {
      seenDigests.add(digest);
      if (typeof sealId === "string" && typeof treeDigest === "string" && (parentDigest === null || typeof parentDigest === "string")) {
        if (digest !== expectedDigest({ sealId, treeDigest, parentDigest })) {
          errors.push(`seal_digest_mismatch: sealChain.ancestors[${i}] digest does not bind canonical seal body`);
        }
      }
    }
    if (i === 0) {
      const anchor = chain.anchorDigest ?? null;
      if (chain.requireAnchor === true && (typeof anchor !== "string" || !P110_SHA256_HEX.test(anchor))) {
        errors.push("seal_parent_missing: requireAnchor demands a 64-hex anchorDigest");
      }
      if (anchor !== null && parentDigest !== anchor) {
        errors.push(`seal_chain_broken: genesis parentDigest ${String(parentDigest)} != anchor ${String(anchor)}`);
      }
      if (anchor === null && parentDigest !== null) {
        errors.push(`seal_chain_broken: genesis parentDigest must be null when no anchor supplied`);
      }
    } else if (typeof parentDigest === "string" && typeof previousDigest === "string" && parentDigest !== previousDigest) {
      errors.push(`seal_chain_broken: ancestors[${i}].parentDigest does not equal previous seal digest`);
    }
    previousDigest = typeof digest === "string" ? digest : null;
  }
  const currentSealId = current["sealId"];
  const currentParent = current["parentDigest"];
  const currentTree = current["treeDigest"];
  const currentDigest = current["digest"];
  if (typeof currentSealId !== "string" || currentSealId.trim().length === 0) errors.push("sealChain.current.sealId invalid");
  else if (seenSealIds.has(currentSealId)) errors.push(`seal_chain_cycle: current sealId duplicates ancestor ${currentSealId}`);
  if (ancestors.length === 0) {
    if (currentParent !== null) {
      errors.push(
        typeof currentParent === "string" && P110_SHA256_HEX.test(currentParent)
          ? `seal_parent_missing: current.parentDigest ${currentParent} has no matching ancestor`
          : "seal_parent_missing: current.parentDigest must be null for a genesis seal",
      );
    } else if (chain.anchorDigest != null && chain.anchorDigest !== null) {
      errors.push("seal_chain_broken: genesis current seal cannot carry a non-null anchor");
    }
  } else if (previousDigest !== null) {
    if (typeof currentParent !== "string" || !P110_SHA256_HEX.test(currentParent)) {
      errors.push("seal_parent_missing: current.parentDigest missing or malformed");
    } else if (currentParent !== previousDigest) {
      errors.push(`seal_chain_broken: current.parentDigest does not equal newest ancestor digest`);
    }
  }
  if (currentTree !== undefined && (typeof currentTree !== "string" || !P110_SHA256_HEX.test(currentTree))) {
    errors.push("sealChain.current.treeDigest malformed");
  }
  if (typeof currentDigest !== "string" || !P110_SHA256_HEX.test(currentDigest)) {
    errors.push("seal_digest_mismatch: sealChain.current.digest invalid");
  } else if (
    typeof currentSealId === "string" &&
    typeof currentTree === "string" &&
    (currentParent === null || typeof currentParent === "string")
  ) {
    const computed = expectedDigest({ sealId: currentSealId, treeDigest: currentTree, parentDigest: currentParent });
    if (currentDigest !== computed) {
      errors.push("seal_digest_mismatch: sealChain.current.digest does not bind canonical seal body");
    }
    if (seenDigests.has(currentDigest)) errors.push("seal_chain_cycle: current digest duplicates ancestor digest");
  }
  return result(errors.length === 0, typeof currentDigest === "string" ? currentDigest : null);
}

const SHELL_CONTROL = /[\u0000-\u001f\u007f;|&$><`(){}*?[\]~!#]/;

/** Validate an argv array; returns error detail strings (empty means valid). */
export function validateArgv(argv: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(argv) || argv.length === 0) {
    errors.push("argv must be a non-empty array of strings");
    return errors;
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || token.trim().length === 0) {
      errors.push(`argv[${index}] must be a non-empty string`);
      continue;
    }
    if (token.includes("\0")) errors.push(`argv[${index}] contains NUL`);
    if (token.includes("\n") || token.includes("\r")) {
      errors.push(`argv[${index}] contains a newline`);
    }
    if (index === 0) {
      if (token.includes("/") && !isAbsolute(token)) {
        errors.push("argv[0] must be a bare executable token");
      }
      if (/\s/.test(token)) errors.push("argv[0] must not contain whitespace");
    }
    if (SHELL_CONTROL.test(token)) {
      errors.push(`argv[${index}] contains shell-control characters`);
    }
  }
  return errors;
}

function error(
  errors: CustodyError[],
  code: P110CustodyErrorCode,
  detail: string,
  gateId: string | null = null,
  path: string | null = null,
): void {
  errors.push({ code, gateId, path, detail });
}

function validateFileRef(
  value: unknown,
  label: string,
  gateId: string | null,
  errors: CustodyError[],
): CustodyFileRef | null {
  if (!isRecord(value)) {
    error(errors, "malformed_record", `${label} must be an object`, gateId, null);
    return null;
  }
  const path = value["path"];
  const sha256 = value["sha256"];
  if (typeof path !== "string" || !safeRelativePath(path)) {
    error(errors, "malformed_record", `${label}: path must be a safe repo-relative POSIX path`, gateId, null);
    return null;
  }
  if (typeof sha256 !== "string" || !P110_SHA256_HEX.test(sha256)) {
    error(errors, "malformed_record", `${label}: sha256 must be 64 lowercase hex characters`, gateId, path);
    return null;
  }
  return { path, sha256 };
}

export function verifyCustody(input: CustodyInput): CustodyVerification {
  const errors: CustodyError[] = [];
  const inputRecord: unknown = input;
  if (!isRecord(inputRecord)) {
    error(errors, "malformed_record", "custody input must be an object");
    return { ok: false, errors, treeDigest: "", manifest: null, manifestDigest: null };
  }

  const expectedTreeDigest = inputRecord["expectedTreeDigest"];
  if (typeof expectedTreeDigest !== "string" || !P110_SHA256_HEX.test(expectedTreeDigest)) {
    error(errors, "invalid_tree_digest", "expectedTreeDigest must be 64 lowercase hex characters");
  }
  const treeDigest = typeof expectedTreeDigest === "string" ? expectedTreeDigest : "";

  const rootDir = inputRecord["rootDir"];
  let rootReal = "";
  if (typeof rootDir !== "string" || rootDir.length === 0) {
    error(errors, "malformed_record", "rootDir must be a non-empty directory path");
  } else {
    try {
      if (!existsSync(rootDir)) {
        error(errors, "root_invalid", `rootDir does not exist: ${rootDir}`);
      } else if (lstatSync(rootDir).isSymbolicLink()) {
        error(errors, "root_invalid", `rootDir must not be a symlink: ${rootDir}`);
      } else {
        rootReal = realpathSync(rootDir);
        if (!statSync(rootReal).isDirectory()) {
          error(errors, "root_invalid", `rootDir is not a directory: ${rootDir}`);
        }
      }
    } catch (cause) {
      error(errors, "root_invalid", `rootDir invalid: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  const rawMandatory = inputRecord["mandatoryGates"];
  let mandatoryGates: string[];
  if (rawMandatory === undefined) {
    mandatoryGates = [...P110_MANDATORY_GATES];
  } else if (!Array.isArray(rawMandatory)) {
    error(errors, "malformed_record", "mandatoryGates must be an array");
    mandatoryGates = [...P110_MANDATORY_GATES];
  } else {
    mandatoryGates = [];
    const seenMandatory = new Set<string>();
    for (const entry of rawMandatory) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        error(errors, "malformed_record", "mandatoryGates entries must be non-empty strings");
        continue;
      }
      if (seenMandatory.has(entry)) {
        error(errors, "duplicate_gate", `duplicate mandatory gate ${entry}`, entry, null);
      }
      seenMandatory.add(entry);
      mandatoryGates.push(entry);
    }
    if (mandatoryGates.length === 0) {
      error(errors, "malformed_record", "mandatoryGates must not be empty");
    }
    // Canonical mandatory gates are always a lower bound; callers may extend but never narrow.
    for (const canonical of P110_MANDATORY_GATES) {
      if (!seenMandatory.has(canonical)) {
        error(
          errors,
          "mandatory_gates_narrowed",
          `caller-narrowed mandatoryGates omitted canonical gate ${canonical}`,
          canonical,
          null,
        );
        if (!mandatoryGates.includes(canonical)) mandatoryGates.push(canonical);
      }
    }
  }

  const rawGates = inputRecord["gates"];
  const gateRecords: CustodyGateRecord[] = [];
  if (!Array.isArray(rawGates)) {
    error(errors, "malformed_record", "gates must be an array");
  } else {
    for (let index = 0; index < rawGates.length; index += 1) {
      const rawGate: unknown = rawGates[index];
      if (!isRecord(rawGate)) {
        error(errors, "malformed_record", `gate[${index}] must be an object`);
        continue;
      }
      const gateId = rawGate["gateId"];
      if (typeof gateId !== "string" || gateId.trim().length === 0) {
        error(errors, "malformed_record", `gate[${index}].gateId must be a non-empty string`);
      }
      const argv = rawGate["argv"];
      const exitCode = rawGate["exitCode"];
      const gateTreeDigest = rawGate["treeDigest"];
      const skipped = rawGate["skipped"];
      const artifactsRaw = rawGate["artifacts"];
      if (typeof gateId !== "string" || gateId.trim().length === 0) continue;
      if (skipped !== undefined && typeof skipped !== "boolean") {
        error(errors, "malformed_record", "skipped must be a boolean", gateId, null);
      }
      if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) {
        error(errors, "malformed_record", "exitCode must be an integer", gateId, null);
      }
      if (!Array.isArray(argv)) {
        error(errors, "invalid_argv", "argv must be an array", gateId, null);
      }
      const artifacts: CustodyFileRef[] = [];
      if (artifactsRaw !== undefined) {
        if (!Array.isArray(artifactsRaw)) {
          error(errors, "malformed_record", "artifacts must be an array", gateId, null);
        } else {
          const seenArtifacts = new Set<string>();
          for (let artIndex = 0; artIndex < artifactsRaw.length; artIndex += 1) {
            const ref = validateFileRef(artifactsRaw[artIndex], `gate ${gateId} artifact[${artIndex}]`, gateId, errors);
            if (ref === null) continue;
            if (seenArtifacts.has(ref.path)) {
              error(errors, "artifact_duplicate", `duplicate artifact path ${ref.path} for gate ${gateId}`, gateId, ref.path);
              continue;
            }
            seenArtifacts.add(ref.path);
            artifacts.push(ref);
          }
        }
      }
      gateRecords.push({
        gateId,
        argv: Array.isArray(argv) ? argv.map((token) => String(token)) : [],
        exitCode: typeof exitCode === "number" ? exitCode : Number.NaN,
        treeDigest: typeof gateTreeDigest === "string" ? gateTreeDigest : "",
        skipped: skipped === true,
        artifacts,
      });
    }
  }

  const rawProtected = inputRecord["protectedFiles"];
  const protectedFiles: CustodyFileRef[] = [];
  if (!Array.isArray(rawProtected)) {
    error(errors, "malformed_record", "protectedFiles must be an array");
  } else {
    const seenProtected = new Set<string>();
    for (let index = 0; index < rawProtected.length; index += 1) {
      const ref = validateFileRef(rawProtected[index], `protectedFiles[${index}]`, null, errors);
      if (ref === null) continue;
      if (seenProtected.has(ref.path)) {
        error(errors, "protected_file_extra", "duplicate protected file declaration", null, ref.path);
        continue;
      }
      seenProtected.add(ref.path);
      protectedFiles.push(ref);
    }
  }

  // Gate coverage and per-gate checks.
  const mandatorySet = new Set(mandatoryGates);
  const gateById = new Map<string, CustodyGateRecord>();
  const observedDigests = new Set<string>();
  if (P110_SHA256_HEX.test(treeDigest)) observedDigests.add(treeDigest);

  for (const gate of gateRecords) {
    if (gateById.has(gate.gateId)) {
      error(errors, "duplicate_gate", `duplicate gate record for ${gate.gateId}`, gate.gateId, null);
      continue;
    }
    gateById.set(gate.gateId, gate);
    if (!mandatorySet.has(gate.gateId)) {
      error(errors, "extra_gate", `gate ${gate.gateId} is not in the mandatory gate list`, gate.gateId, null);
    }
    if (gate.skipped === true) {
      error(errors, "skipped_gate", `gate ${gate.gateId} was skipped`, gate.gateId, null);
    }
    const argvErrors = validateArgv(gate.argv);
    for (const detail of argvErrors) {
      error(errors, "invalid_argv", `${detail}`, gate.gateId, null);
    }
    if (!(Number.isInteger(gate.exitCode) && gate.exitCode === 0)) {
      error(errors, "nonzero_exit", `gate ${gate.gateId} exited with code ${String(gate.exitCode)}`, gate.gateId, null);
    }
    if (!P110_SHA256_HEX.test(gate.treeDigest)) {
      error(
        errors,
        "invalid_tree_digest",
        `gate ${gate.gateId} tree digest is missing or malformed: ${JSON.stringify(gate.treeDigest)}`,
        gate.gateId,
        null,
      );
    } else {
      observedDigests.add(gate.treeDigest);
      if (P110_SHA256_HEX.test(treeDigest) && gate.treeDigest !== treeDigest) {
        error(
          errors,
          "mixed_digest",
          `gate ${gate.gateId} tree digest ${gate.treeDigest} differs from expected tree digest ${treeDigest} (mixed-digest rollup)`,
          gate.gateId,
          null,
        );
      }
    }
    if (gate.artifacts.length === 0) {
      error(errors, "artifact_missing", `gate ${gate.gateId} declares no evidence artifacts`, gate.gateId, null);
    }
  }

  for (const mandatory of mandatoryGates) {
    if (!gateById.has(mandatory)) {
      error(errors, "missing_gate", `missing required mandatory gate ${mandatory}`, mandatory, null);
    }
  }
  if (observedDigests.size > 1) {
    error(
      errors,
      "mixed_digest",
      `mixed tree digest rollup detected across gate receipts: ${[...observedDigests].sort().join(", ")}`,
      null,
      null,
    );
  }

  // Artifact recomputation (strict SHA-256 parity, unique paths, regular files).
  const artifactDigestByPath = new Map<string, string>();
  if (rootReal.length > 0) {
    for (const gate of gateRecords) {
      for (const artifact of gate.artifacts) {
        const existing = artifactDigestByPath.get(artifact.path);
        if (existing !== undefined && existing !== artifact.sha256) {
          error(
            errors,
            "artifact_duplicate",
            `artifact path ${artifact.path} declared with inconsistent digests across gates`,
            gate.gateId,
            artifact.path,
          );
        } else if (existing === undefined) {
          artifactDigestByPath.set(artifact.path, artifact.sha256);
        }
        let isLink = false;
        try {
          isLink = lstatSync(join(rootReal, artifact.path)).isSymbolicLink();
        } catch {
          isLink = false;
        }
        if (isLink) {
          error(errors, "artifact_symlink", `artifact path is a symlink: ${artifact.path}`, gate.gateId, artifact.path);
          continue;
        }
        const actual = sha256FileHex(rootReal, artifact.path);
        if (actual === null) {
          error(
            errors,
            "artifact_missing",
            `artifact missing or unreadable for gate ${gate.gateId}: ${artifact.path}`,
            gate.gateId,
            artifact.path,
          );
          continue;
        }
        if (actual !== artifact.sha256) {
          error(
            errors,
            "artifact_hash_mismatch",
            `artifact hash mismatch for gate ${gate.gateId} artifact ${artifact.path}: declared ${artifact.sha256} actual ${actual}`,
            gate.gateId,
            artifact.path,
          );
        }
      }
    }
    if (protectedFiles.length === 0) {
      error(errors, "protected_file_missing", "protectedFiles must be a non-empty manifest", null, null);
    }
    for (const protectedFile of protectedFiles) {
      let isLink = false;
      try {
        isLink = lstatSync(join(rootReal, protectedFile.path)).isSymbolicLink();
      } catch {
        isLink = false;
      }
      if (isLink) {
        error(errors, "protected_symlink", `protected path is a symlink: ${protectedFile.path}`, null, protectedFile.path);
        continue;
      }
      const actual = sha256FileHex(rootReal, protectedFile.path);
      if (actual === null) {
        error(
          errors,
          "protected_file_missing",
          `protected file missing or unreadable: ${protectedFile.path}`,
          null,
          protectedFile.path,
        );
        continue;
      }
      if (actual !== protectedFile.sha256) {
        error(
          errors,
          "protected_file_modified",
          `protected file modified/tampered: ${protectedFile.path} declared ${protectedFile.sha256} actual ${actual}`,
          null,
          protectedFile.path,
        );
      }
    }
    // Required protected paths must all be explicitly declared.
    const protectedDeclared = new Set(protectedFiles.map((entry) => entry.path));
    const requiredProtected = Array.isArray(inputRecord["requiredProtectedPaths"])
      ? (inputRecord["requiredProtectedPaths"] as unknown[])
      : [];
    for (const rawRequired of requiredProtected) {
      if (typeof rawRequired !== "string" || !safeRelativePath(rawRequired)) {
        error(errors, "malformed_record", `requiredProtectedPaths entry invalid: ${String(rawRequired)}`);
        continue;
      }
      if (!protectedDeclared.has(rawRequired)) {
        error(errors, "protected_file_missing", `required protected path not declared: ${rawRequired}`, null, rawRequired);
      }
    }
    if (inputRecord["exactRequiredProtectedPaths"] === true) {
      const allowedProtected = new Set(requiredProtected.filter((v): v is string => typeof v === "string"));
      for (const declared of protectedDeclared) {
        if (!allowedProtected.has(declared)) {
          error(errors, "protected_file_extra", `protected path not in exact required set: ${declared}`, null, declared);
        }
      }
    }
    // Protected root scan: every file under a protected root must be declared (and vice versa).
    let protectedRoots: string[] = [];
    if (Array.isArray(inputRecord["protectedRoots"])) {
      for (const rawRoot of inputRecord["protectedRoots"] as unknown[]) {
        if (typeof rawRoot !== "string" || !safeRelativePath(rawRoot)) {
          error(errors, "protected_scan_failed", `unsafe protectedRoots entry: ${String(rawRoot)}`);
        } else {
          protectedRoots.push(rawRoot);
        }
      }
    } else if (protectedFiles.length > 0) {
      const firstSegments = new Set(protectedFiles.map((entry) => entry.path.split("/")[0] ?? ""));
      if (firstSegments.size === 1) {
        const only = [...firstSegments][0] ?? "";
        if (only.length > 0 && protectedFiles.every((entry) => entry.path.includes("/"))) {
          protectedRoots = [only];
        }
      }
    }
    const walkProtected = (relDir: string, out: string[]): void => {
      const full = join(rootReal, relDir);
      if (!existsSync(full)) return;
      for (const entry of readdirSync(full, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )) {
        const rel = `${relDir}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          error(errors, "protected_symlink", `protected root contains symlink: ${rel}`, null, rel);
          continue;
        }
        if (entry.isDirectory()) walkProtected(rel, out);
        else if (entry.isFile()) out.push(rel);
      }
    };
    for (const protectedRoot of protectedRoots) {
      try {
        const found: string[] = [];
        walkProtected(protectedRoot, found);
        for (const rel of found) {
          if (!protectedDeclared.has(rel)) {
            error(errors, "protected_file_extra", `undeclared protected file under protected root: ${rel}`, null, rel);
          }
        }
      } catch (cause) {
        error(
          errors,
          "protected_scan_failed",
          `protected root scan failed for ${protectedRoot}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    // Python bytecode leak scan: reject any __pycache__ directory or .pyc/.pyo file.
    const bytecode = detectPythonBytecodeLeaks(rootReal);
    if (!bytecode.ok) {
      for (const leak of bytecode.leaks) {
        error(errors, "bytecode_leak", `python bytecode leak detected: ${leak}`, null, leak);
      }
      for (const scanErr of bytecode.errors) {
        error(errors, "bytecode_scan_failed", scanErr);
      }
    }
  }

  // Optional @mocaos/cortex-core 223/223 public .d.ts digest parity.
  let declarationParityManifest: Record<string, unknown> | null = null;
  const rawDeclarationParity = inputRecord["declarationParity"];
  const declarationAutoSurface =
    rootReal.length > 0 &&
    existsSync(join(rootReal, P110_CORE_DECLARATION_DIR)) &&
    collectPublicDeclarationPathsSafe(join(rootReal, P110_CORE_DECLARATION_DIR));
  if (rawDeclarationParity !== undefined || declarationAutoSurface) {
    const parity = isRecord(rawDeclarationParity) ? rawDeclarationParity : {};
    const declarationDirRel =
      typeof parity["declarationDir"] === "string" && safeRelativePath(parity["declarationDir"])
        ? parity["declarationDir"]
        : P110_CORE_DECLARATION_DIR;
    const expectedCount =
      typeof parity["expectedCount"] === "number" ? parity["expectedCount"] : P110_CORE_DECLARATION_COUNT;
    if (expectedCount !== P110_CORE_DECLARATION_COUNT) {
      error(errors, "declaration_count_mismatch", `expectedCount ${String(expectedCount)} must equal ${P110_CORE_DECLARATION_COUNT}`);
    }
    const expectedDigest =
      typeof parity["expectedDigest"] === "string" ? parity["expectedDigest"] : P110_CORE_DECLARATION_DIGEST;
    if (!P110_SHA256_HEX.test(expectedDigest)) {
      error(errors, "declaration_digest_mismatch", "declarationParity expectedDigest must be 64 lowercase hex");
    }
    const declaredFiles = Array.isArray(parity["files"]) ? (parity["files"] as unknown[]) : null;
    let count = 0;
    let digest: string | null = null;
    let filesList: CustodyFileRef[] = [];
    if (declaredFiles !== null) {
      const seenDecl = new Set<string>();
      for (let i = 0; i < declaredFiles.length; i += 1) {
        const ref = validateFileRef(declaredFiles[i], `declarationParity.files[${i}]`, null, errors);
        if (ref === null) continue;
        if (seenDecl.has(ref.path)) {
          error(errors, "declaration_count_mismatch", `duplicate declaration path ${ref.path}`, null, ref.path);
          continue;
        }
        seenDecl.add(ref.path);
        if (rootReal.length > 0) {
          const actual = sha256FileHex(rootReal, ref.path);
          if (actual === null) {
            error(errors, "declaration_surface_missing", `declared .d.ts missing: ${ref.path}`, null, ref.path);
            continue;
          }
          if (actual !== ref.sha256) {
            error(errors, "declaration_digest_mismatch", `declaration hash mismatch: ${ref.path}`, null, ref.path);
            continue;
          }
        }
        filesList.push(ref);
      }
      count = filesList.length;
      digest = sha256Hex(canonicalJson([...filesList].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))));
    } else {
      const dir = rootReal.length > 0 ? join(rootReal, declarationDirRel) : "";
      if (dir.length === 0 || !existsSync(dir)) {
        error(errors, "declaration_surface_missing", `declaration surface missing at ${declarationDirRel}`);
      } else {
        const computed = computeCoreDeclarationDigest(dir);
        if (!computed.ok) {
          for (const detail of computed.errors) {
            error(errors, "declaration_surface_missing", detail);
          }
        }
        count = computed.count;
        digest = computed.digest;
        filesList = [...computed.files];
      }
    }
    if (count !== P110_CORE_DECLARATION_COUNT) {
      error(errors, "declaration_count_mismatch", `public .d.ts count ${count} != ${P110_CORE_DECLARATION_COUNT}`);
    }
    if (digest === null) {
      error(errors, "declaration_digest_mismatch", "declaration digest unavailable");
    } else if (P110_SHA256_HEX.test(expectedDigest) && digest !== expectedDigest) {
      error(errors, "declaration_digest_mismatch", `declaration manifest digest ${digest} != expected ${expectedDigest}`);
    }
    const parentDirRaw = parity["parentDeclarationDir"];
    const requireParent = parity["requireParentParity"] === true || typeof parity["parentDeclarationDigest"] === "string";
    if (requireParent) {
      if (typeof parentDirRaw !== "string" || !safeRelativePath(parentDirRaw)) {
        error(errors, "declaration_surface_missing", "parentDeclarationDir required for parent parity");
      } else if (rootReal.length > 0) {
        const parentComputed = computeCoreDeclarationDigest(join(rootReal, parentDirRaw));
        if (!parentComputed.ok || parentComputed.count !== count || parentComputed.digest !== digest) {
          error(
            errors,
            "declaration_parent_mismatch",
            `parent/candidate declaration parity mismatch (parent count ${parentComputed.count}, digest ${String(parentComputed.digest)} vs candidate ${count}/${String(digest)})`,
          );
        }
        if (typeof parity["parentDeclarationDigest"] === "string" && parity["parentDeclarationDigest"] !== parentComputed.digest) {
          error(errors, "declaration_parent_mismatch", "parentDeclarationDigest does not match recomputed parent digest");
        }
      }
    }
    declarationParityManifest = {
      expectedCount: P110_CORE_DECLARATION_COUNT,
      count,
      digest,
      files: [...filesList].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    };
  }

  // Optional contiguous seal parent-chain lineage.
  let sealChainManifest: Record<string, unknown> | null = null;
  const rawSealChain = inputRecord["sealChain"];
  if (rawSealChain !== undefined) {
    const checked = verifySealParentChain(rawSealChain as CustodySealChainInput);
    for (const detail of checked.errors) {
      const code: P110CustodyErrorCode = /cycle/i.test(detail)
        ? "seal_chain_cycle"
        : /digest/i.test(detail) && !/chain/i.test(detail)
          ? "seal_digest_mismatch"
          : /parent/i.test(detail) && /missing|no matching/i.test(detail)
            ? "seal_parent_missing"
            : "seal_chain_broken";
      error(errors, code, detail);
    }
    if (isRecord(rawSealChain) && isRecord(rawSealChain["current"])) {
      const current = rawSealChain["current"] as Record<string, unknown>;
      if (typeof current["treeDigest"] === "string" && P110_SHA256_HEX.test(treeDigest) && current["treeDigest"] !== treeDigest) {
        error(errors, "seal_chain_broken", `seal chain current treeDigest ${current["treeDigest"]} != expectedTreeDigest ${treeDigest}`);
      }
      sealChainManifest = {
        headDigest: checked.headDigest,
        current: current,
        ancestors: rawSealChain["ancestors"],
      };
    }
  }

  // Deterministic manifest.
  const sortedGates = [...gateRecords]
    .filter((gate) => mandatorySet.has(gate.gateId) && gateById.get(gate.gateId) === gate)
    .map((gate) => ({
      gateId: gate.gateId,
      argv: [...gate.argv],
      exitCode: gate.exitCode,
      artifacts: [...gate.artifacts].sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
    }))
    .sort((left, right) => (left.gateId < right.gateId ? -1 : left.gateId > right.gateId ? 1 : 0));
  const sortedProtected = [...protectedFiles].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const body: Record<string, unknown> = {
    schema: P110_CUSTODY_SCHEMA,
    treeDigest,
    gates: sortedGates,
    protectedFiles: sortedProtected,
  };
  if (declarationParityManifest !== null) body["declarationParity"] = declarationParityManifest;
  if (sealChainManifest !== null) body["sealChain"] = sealChainManifest;
  const manifestDigest = sha256Hex(canonicalJson(body));
  const manifest = { ...body, manifestDigest } as unknown as CustodyManifest;
  const ok = errors.length === 0;
  return {
    ok,
    errors,
    treeDigest,
    manifest: ok ? manifest : null,
    manifestDigest: ok ? manifestDigest : null,
  };
}

export function buildCustodyManifest(input: CustodyInput): CustodyVerification {
  return verifyCustody(input);
}

export function verifyCustodyManifest(
  manifest: CustodyManifest,
  input: CustodyInput,
): CustodyVerification {
  const fresh = verifyCustody(input);
  const errors: CustodyError[] = [...fresh.errors];
  if (!isRecord(manifest)) {
    error(errors, "manifest_mismatch", "supplied manifest is not an object");
    return { ok: false, errors, treeDigest: fresh.treeDigest, manifest: null, manifestDigest: null };
  }
  if (fresh.manifest === null || fresh.manifestDigest === null) {
    return {
      ok: false,
      errors,
      treeDigest: fresh.treeDigest,
      manifest: fresh.manifest,
      manifestDigest: fresh.manifestDigest,
    };
  }
  if (canonicalJson(manifest) !== canonicalJson(fresh.manifest)) {
    error(errors, "manifest_mismatch", "supplied manifest diverges from freshly recomputed manifest");
  }
  const declared = manifest["manifestDigest"];
  if (declared !== fresh.manifestDigest) {
    error(
      errors,
      "manifest_mismatch",
      `supplied manifestDigest ${String(declared)} differs from recomputed ${fresh.manifestDigest}`,
    );
  }
  const ok = errors.length === 0;
  return {
    ok,
    errors,
    treeDigest: fresh.treeDigest,
    manifest: ok ? fresh.manifest : null,
    manifestDigest: ok ? fresh.manifestDigest : null,
  };
}
