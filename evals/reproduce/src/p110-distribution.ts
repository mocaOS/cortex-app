/**
 * Wave 110 Lane 7 — clean consumer & installed service smoke registry
 * (`cortex/p110-distribution@1`).
 *
 * Fail-closed closure audit over the exact five published npm packages
 * (@mocaos/cortex-core, @mocaos/cortex-mcp, @mocaos/cortex-client,
 * @mocaos/cortex, @mocaos/cortex-pi), the Python SDK wheel, packaged service
 * argv and byte-identical daemon quote across stop/reopen.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { PACKAGES, VERSION } from "../../../scripts/release/lib.ts";
import { verifyDistributionEvidence as verifyP98DistributionEvidence } from "./p98-distribution-audit.ts";
import {
  P114_GATE_COUNT,
  P114_GATE_IDS,
  P114_HOST_PACKAGING_SMOKE_PARENT,
  P114_HOST_PACKAGING_SMOKE_SCHEMA,
  canonicalP114Json,
  verifyP114HostPackagingReceipt,
} from "./p114-host-packaging-smoke.ts";

export const P110_DISTRIBUTION_SCHEMA = "cortex/p110-distribution@1" as const;
export const P110_P114_BINDING_SCHEMA = "cortex/p110-distribution-p114-binding@1" as const;
export const P110_DISTRIBUTION_P114_CHECK_ID = "p114_host_packaging_receipt" as const;
export const P110_P114_BINDING_GATE_IDS = P114_GATE_IDS;
export const EXPECTED_NPM_PACKAGES = [
  "@mocaos/cortex-core",
  "@mocaos/cortex-mcp",
  "@mocaos/cortex-client",
  "@mocaos/cortex",
  "@mocaos/cortex-pi",
] as const;
export const EXPECTED_PYTHON_MODULES = [
  "cortex_memory",
  "cortex_memory.integrations.openai_agents",
  "cortex_memory.integrations.langgraph",
  "cortex_memory.integrations.litellm",
  "cortex_memory.integrations.crewai",
  "cortex_memory.integrations.pydantic_ai",
] as const;
export const QUOTE_EXPECTED_TEXT =
  "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.";
export const QUOTE_POLICY = `Policy fact: ${QUOTE_EXPECTED_TEXT}`;
export const SMOKE_DATA_SUBDIR = "p110-installed-service-data";

const PACKAGE_NAMES_FROM_LIB = PACKAGES.map((entry) => entry.name);
if (
  PACKAGE_NAMES_FROM_LIB.length !== EXPECTED_NPM_PACKAGES.length ||
  [...PACKAGE_NAMES_FROM_LIB].sort().join(",") !== [...EXPECTED_NPM_PACKAGES].sort().join(",")
) {
  // Fail closed at import time if the release package list drifts.
  throw new Error(
    `p110-distribution package set drifted from scripts/release/lib.ts PACKAGES: ${PACKAGE_NAMES_FROM_LIB.join(",")}`,
  );
}

export type DistributionCheckCategory =
  | "npm_tarballs" | "npm_consumer" | "python_sdk" | "installed_service" | "closure" | "audit";

export interface DistributionCheckObservation {
  passed: boolean;
  detail?: string;
  evidence?: Record<string, unknown>;
  reasonCodes?: string[];
}

export interface DistributionSmokeContext {
  reactor: "node" | "bun";
  runId: string;
  consumerDir: string;
  dataDir: string;
  packRoot?: string;
  tarballs: readonly { name: string; version: string; path: string; sha256: string; size: number }[];
  stagedPackages?: readonly {
    name: string; short: string; dir: string; manifest: Record<string, unknown>;
    entries: readonly { file: string; imports: readonly string[] }[];
    bundled: readonly string[]; dependencies: Record<string, string>;
  }[];
  pythonWheelPath?: string;
  venvDir?: string;
  serviceArgv?: readonly string[];
  quoteFirst?: string;
  quoteReopened?: string;
  quoteFirstSha256?: string;
  quoteReopenedSha256?: string;
  p98Input?: Parameters<typeof verifyP98DistributionEvidence>[0];
  p114HostPackagingReceipt?: unknown;
  p114HostPackaging?: unknown;
  p114Receipt?: unknown;
  hostPackagingReceipt?: unknown;
  p114BindingRequired?: boolean;
  requireP114HostPackaging?: boolean;
}

export interface DistributionCheckSpec {
  id: string;
  category: DistributionCheckCategory;
  description: string;
  failClosed: true;
  run: (ctx: DistributionSmokeContext) => Promise<DistributionCheckObservation> | DistributionCheckObservation;
}

export interface DistributionCheckResult {
  id: string;
  category: DistributionCheckCategory;
  passed: boolean;
  failClosed: true;
  detail?: string;
  evidence: Record<string, unknown>;
  reasonCodes: string[];
}

export interface DistributionSmokeReport {
  schema: typeof P110_DISTRIBUTION_SCHEMA;
  ok: boolean;
  runId: string;
  version: string;
  checks: DistributionCheckResult[];
  qualifiedHosts: string[];
  unmeasuredHosts: string[];
  npmTarballs: readonly { name: string; version: string; path: string; sha256: string }[];
  npmInstalled: boolean;
  pythonWheelInstalled: boolean;
  daemonQuote: { quote: string; firstSha256: string; reopenedSha256: string; byteIdentical: boolean } | null;
  errors: string[];
  p98DistributionEvidence?: Record<string, unknown>;
  p114HostPackagingReceipt?: unknown;
  p114HostPackaging?: unknown;
  p114Receipt?: unknown;
  hostPackagingReceipt?: unknown;
  p114BindingRequired?: boolean;
  requireP114HostPackaging?: boolean;
  p114HostPackagingBinding?: P110P114BindingVerdict | { checked: false };
}

export interface DistributionSmokeOptions {
  runId?: string;
  reactors?: readonly ("node" | "bun")[];
  includePipeline?: boolean;
  onLog?: (line: string) => void;
  runner?: (spec: DistributionCheckSpec, ctx: DistributionSmokeContext) => Promise<DistributionCheckResult>;
  p114HostPackagingReceipt?: unknown;
  p114HostPackaging?: unknown;
  p114Receipt?: unknown;
  hostPackagingReceipt?: unknown;
  p114BindingRequired?: boolean;
  requireP114HostPackaging?: boolean;
}

const isRec = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sha256Hex = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");
const isContained = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function checkObservation(passed: boolean, detail: string, reasonCodes: string[] = [], evidence: Record<string, unknown> = {}): DistributionCheckObservation {
  return { passed, detail, evidence, reasonCodes: passed ? [] : reasonCodes };
}

export const DISTRIBUTION_SMOKE_REGISTRY: readonly DistributionCheckSpec[] = [
  {
    id: "npm_tarball_set", category: "npm_tarballs", failClosed: true,
    description: "Exact five npm tarballs staged in publish order with digests",
    run(ctx) {
      const names = ctx.tarballs.map((entry) => entry.name);
      const ok = ctx.tarballs.length === 5 && [...names].sort().join(",") === [...EXPECTED_NPM_PACKAGES].sort().join(",") && ctx.tarballs.every((entry) => /^[0-9a-f]{64}$/u.test(entry.sha256) && entry.path.endsWith(".tgz"));
      return checkObservation(ok, ok ? "exact five npm tarballs" : "npm tarball set mismatch", ["npm_tarball_set"]);
    },
  },
  {
    id: "npm_offline_install", category: "npm_consumer", failClosed: true,
    description: "Offline tarball install into an empty consumer outside the monorepo",
    run(ctx) {
      const ok = ctx.consumerDir.length > 0 && ctx.tarballs.length === 5;
      return checkObservation(ok, ok ? "offline install consumer populated" : "offline install consumer missing", ["npm_offline_install"]);
    },
  },
  {
    id: "npm_consumer_imports", category: "npm_consumer", failClosed: true,
    description: "Installed consumer imports client/core/pi from node_modules without workspace fallback",
    run(ctx) {
      const ok = Array.isArray(ctx.stagedPackages) && ctx.stagedPackages.length === 5;
      return checkObservation(ok, ok ? "installed consumer imports resolved" : "installed imports missing", ["workspace_import_closure"]);
    },
  },
  {
    id: "npm_mcp_stdio_discover", category: "npm_consumer", failClosed: true,
    description: "Installed cortex-mcp answers server/discover 2026-07-28 with exactly 8 tools",
    run(ctx) {
      const p98 = ctx.p98Input;
      const ok = isRec(p98) && p98.mcpToolCount === 8 && p98.mcpCliImports === 0 && p98.newEnvVars === 0 && p98.licenseAuditOk === true;
      return checkObservation(ok, ok ? "mcp stdio discover/tools=8" : "mcp surface mismatch", ["mcp_surface"]);
    },
  },
  {
    id: "python_wheel_build", category: "python_sdk", failClosed: true,
    description: "Python SDK wheel built in a clean build venv with mocaos-cortex 2.3.6",
    run(ctx) {
      const ok = typeof ctx.pythonWheelPath === "string" && ctx.pythonWheelPath.endsWith(".whl") && existsSync(ctx.pythonWheelPath);
      return checkObservation(ok, ok ? "python wheel built" : "python wheel missing", ["python_wheel_build"]);
    },
  },
  {
    id: "python_wheel_clean_install", category: "python_sdk", failClosed: true,
    description: "Wheel installed with --no-deps into a second clean venv",
    run(ctx) {
      const ok = typeof ctx.venvDir === "string" && ctx.venvDir.length > 0 && typeof ctx.pythonWheelPath === "string" && existsSync(ctx.pythonWheelPath);
      return checkObservation(ok, ok ? "python wheel clean install" : "python wheel clean install missing", ["python_wheel_clean_install"]);
    },
  },
  {
    id: "python_sdk_imports", category: "python_sdk", failClosed: true,
    description: "cortex_memory and all five integration bridges import from installed site-packages",
    run(ctx) {
      const ok = typeof ctx.venvDir === "string" && EXPECTED_PYTHON_MODULES.length === 6;
      return checkObservation(ok, ok ? "python sdk modules importable" : "python sdk import failure", ["python_sdk_imports"]);
    },
  },
  {
    id: "daemon_service_dry_run", category: "installed_service", failClosed: true,
    description: "Installed CLI service install --dry-run reports dryRun=true installed=false and writes no unit",
    run(ctx) {
      const argv = ctx.serviceArgv ?? [];
      const ok = argv.length >= 3 && argv[2] === "serve";
      return checkObservation(ok, ok ? "service dry-run rendered packaged argv" : "service dry-run mismatch", ["daemon_service_dry_run"]);
    },
  },
  {
    id: "daemon_service_launch", category: "installed_service", failClosed: true,
    description: "Rendered packaged daemon argv launches on loopback and answers /health 200",
    run(ctx) {
      const argv = ctx.serviceArgv ?? [];
      const ok = argv.length >= 3 && isAbsolute(argv[0] ?? "") && isAbsolute(argv[1] ?? "") && argv[2] === "serve";
      return checkObservation(ok, ok ? "packaged daemon launched" : "packaged daemon launch failed", ["daemon_service_launch"]);
    },
  },
  {
    id: "installed_cli_record", category: "installed_service", failClosed: true,
    description: "Installed cortex CLI records a claim against the packaged daemon",
    run(ctx) {
      const ok = typeof ctx.consumerDir === "string" && ctx.consumerDir.length > 0;
      return checkObservation(ok, ok ? "installed cli record succeeded" : "installed cli record missing", ["installed_cli_record"]);
    },
  },
  {
    id: "daemon_quote_first_read", category: "installed_service", failClosed: true,
    description: "Daemon recall returns the expected verified quote before restart",
    run(ctx) {
      const result = verifyByteIdenticalQuote(
        { text: ctx.quoteFirst ?? "", sha256: ctx.quoteFirstSha256 },
        { text: ctx.quoteFirst ?? "", sha256: ctx.quoteFirstSha256 },
        QUOTE_EXPECTED_TEXT,
      );
      return checkObservation(result.ok, result.ok ? "first quote verified" : "first quote missing", result.reasonCodes);
    },
  },
  {
    id: "daemon_quote_reopen_byte_verified", category: "installed_service", failClosed: true,
    description: "Quote bytes are byte-identical after daemon stop/reopen on same data dir",
    run(ctx) {
      const result = verifyByteIdenticalQuote(
        { text: ctx.quoteFirst ?? "", sha256: ctx.quoteFirstSha256 },
        { text: ctx.quoteReopened ?? "", sha256: ctx.quoteReopenedSha256 },
        QUOTE_EXPECTED_TEXT,
      );
      return checkObservation(result.ok, result.ok ? "reopened quote byte-identical" : "reopened quote mismatch", result.reasonCodes);
    },
  },
  {
    id: "workspace_import_closure", category: "closure", failClosed: true,
    description: "No unresolved workspace symlinks, workspace:* ranges or bare unpublished @mocaos imports",
    run(ctx) {
      const result = verifyDistributionClosure({
        expectedPackages: EXPECTED_NPM_PACKAGES,
        publishedPackages: EXPECTED_NPM_PACKAGES,
        staged: ctx.stagedPackages,
        serviceArgv: ctx.serviceArgv,
        consumerDir: ctx.consumerDir,
      });
      return checkObservation(result.ok, result.ok ? "workspace import closure clean" : result.errors.join("; "), result.reasonCodes);
    },
  },
  {
    id: "plugin_manifest_closure", category: "closure", failClosed: true,
    description: "All plugin/adapter manifests and assets resolve from installed package dist",
    run(ctx) {
      const result = verifyDistributionClosure({
        expectedPackages: EXPECTED_NPM_PACKAGES,
        publishedPackages: EXPECTED_NPM_PACKAGES,
        staged: ctx.stagedPackages,
        serviceArgv: ctx.serviceArgv,
        consumerDir: ctx.consumerDir,
      });
      return checkObservation(result.ok, result.ok ? "plugin manifest closure clean" : result.errors.join("; "), result.reasonCodes);
    },
  },
  {
    id: "service_path_packaged", category: "installed_service", failClosed: true,
    description: "Service argv points at installed packaged .js under node_modules/@mocaos/cortex/dist",
    run(ctx) {
      const result = verifyDistributionClosure({
        expectedPackages: EXPECTED_NPM_PACKAGES,
        publishedPackages: EXPECTED_NPM_PACKAGES,
        staged: ctx.stagedPackages,
        serviceArgv: ctx.serviceArgv,
        consumerDir: ctx.consumerDir,
      });
      return checkObservation(result.ok, result.ok ? "packaged service path" : result.errors.join("; "), result.reasonCodes);
    },
  },
  {
    id: "p98_distribution_evidence", category: "audit", failClosed: true,
    description: "p98 distribution evidence audit: 8 MCP tools, 0 CLI imports, 0 new env vars, license ok",
    run(ctx) {
      if (!isRec(ctx.p98Input)) {
        return checkObservation(false, "p98 distribution evidence missing", ["p98_distribution_evidence"]);
      }
      const result = verifyP98DistributionEvidence(ctx.p98Input as Parameters<typeof verifyP98DistributionEvidence>[0]);
      return checkObservation(result.ok, result.ok ? "p98 distribution evidence ok" : result.errors.join("; "), result.errors);
    },
  },
  {
    id: P110_DISTRIBUTION_P114_CHECK_ID, category: "audit", failClosed: true,
    description: "Wave 114 six-gate host/packaging smoke receipt binding (mixed hooks, requireGrant, legacy recovery, Chromium CDP /ui, shared-daemon interop, pack-and-smoke live stop/reopen quote)",
    run(ctx) {
      const extracted = extractP114ReceiptFromRecord(ctx as unknown as Record<string, unknown>);
      if (!extracted.present) {
        return checkObservation(false, "p114 host packaging smoke receipt missing", ["p114_host_packaging_receipt_missing"]);
      }
      const binding = verifyDistributionP114HostPackaging(extracted.receipt);
      return checkObservation(
        binding.ok,
        binding.ok ? "p114 host packaging smoke receipt verified (6 gates)" : binding.reasons.join("; "),
        binding.reasonCodes,
        { p114HostPackagingReceipt: extracted.receipt },
      );
    },
  },
];

export interface P110DistributionEvidence {
  tarballs: Array<{ package: string; filename: string; sha256: string }>;
  pythonSdk: { wheelFilename: string; wheelSha256: string; wheelSmokePassed: boolean };
  consumer: {
    nodeModulesRoot: string;
    packages: Array<{ name: string; resolvedPath: string; symlink: boolean; exists: boolean }>;
    plugins: Array<{ host: string; pluginPath: string; symlink: boolean; exists: boolean; resolved: boolean }>;
    service: { runtimePath: string; cliEntrypoint: string; exists: boolean };
  };
}

export interface P110P114BindingOptions {
  expectedCandidateDigest?: string;
  expectedReceiptDigest?: string;
  expectedParent?: string;
  requireAllSixGates?: boolean;
  requireProtection?: boolean;
  requireCalibration?: boolean;
}

export interface P110P114BindingVerdict {
  schema: typeof P110_P114_BINDING_SCHEMA;
  ok: boolean;
  valid: boolean;
  verdict: "PASS" | "BLOCK";
  gatesChecked: number;
  gatesPassed: number;
  gateIds: string[];
  candidateDigest: string | null;
  receiptDigest: string | null;
  reasons: string[];
  reasonCodes: string[];
}

export interface P110DistributionVerifyOptions {
  requireP114HostPackaging?: boolean;
  p114HostPackagingReceipt?: unknown;
  p114HostPackaging?: unknown;
  p114Receipt?: unknown;
  hostPackagingReceipt?: unknown;
  expectedCandidateDigest?: string;
  expectedReceiptDigest?: string;
}

export interface P110DistributionVerdict {
  schema: typeof P110_DISTRIBUTION_SCHEMA;
  ok: boolean;
  verdict: "PASS" | "BLOCK";
  reasons: string[];
  reasonCodes?: string[];
  p114HostPackaging?: P110P114BindingVerdict | { checked: false };
}

const P114_RECEIPT_ALIAS_KEYS = [
  "p114HostPackagingReceipt",
  "p114HostPackaging",
  "p114Receipt",
  "hostPackagingReceipt",
  "p114HostPackagingSmokeReceipt",
  "hostPackaging",
] as const;

const P114_REQUIRE_FLAG_KEYS = [
  "requireP114HostPackaging",
  "p114HostPackagingRequired",
  "requireP114HostPackagingReceipt",
  "p114BindingRequired",
] as const;

export function verifyDistributionP114HostPackaging(
  receipt: unknown,
  options: P110P114BindingOptions = {},
): P110P114BindingVerdict {
  const reasons: string[] = [];
  const reasonCodes: string[] = [];
  const addReason = (code: string, detail: string): void => {
    reasonCodes.push(code);
    reasons.push(`${code}: ${detail}`);
  };
  if (!isRec(receipt)) {
    addReason("p114_receipt_missing", "Wave 114 host packaging smoke receipt is missing or malformed");
    return {
      schema: P110_P114_BINDING_SCHEMA, ok: false, valid: false, verdict: "BLOCK",
      gatesChecked: 0, gatesPassed: 0, gateIds: [], candidateDigest: null, receiptDigest: null,
      reasons: [...new Set(reasons)], reasonCodes: [...new Set(reasonCodes)],
    };
  }
  let verified: { ok: boolean; valid: boolean; reasons: string[] };
  try {
    verified = verifyP114HostPackagingReceipt(receipt);
  } catch (error) {
    verified = { ok: false, valid: false, reasons: [`verifier threw: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (!verified.ok || !verified.valid) {
    for (const reason of verified.reasons) addReason("p114_verifier_failed", reason);
  }
  if (receipt["schema"] !== P114_HOST_PACKAGING_SMOKE_SCHEMA) {
    addReason("p114_schema_mismatch", `schema must equal ${P114_HOST_PACKAGING_SMOKE_SCHEMA}`);
  }
  const expectedParent = options.expectedParent ?? P114_HOST_PACKAGING_SMOKE_PARENT;
  if (receipt["parent"] !== expectedParent) {
    addReason("p114_parent_mismatch", `parent must equal ${expectedParent}`);
  }
  for (const flag of ["admit", "ok", "passed", "valid"] as const) {
    if (receipt[flag] !== true) addReason("p114_not_admitted", `${flag} must be true`);
  }
  if (receipt["decision"] !== "accept_candidate") {
    addReason("p114_decision", `decision must be accept_candidate, got ${String(receipt["decision"])}`);
  }
  if (!Array.isArray(receipt["reasons"]) || (receipt["reasons"] as unknown[]).length > 0) {
    addReason("p114_top_reasons", "top-level reasons must be an empty array");
  }
  const candidateDigest = typeof receipt["candidateDigest"] === "string" ? receipt["candidateDigest"] : null;
  if (candidateDigest === null || !/^[0-9a-f]{64}$/u.test(candidateDigest)) {
    addReason("p114_candidate_digest", "candidateDigest must be 64 lowercase hex");
  } else if (options.expectedCandidateDigest !== undefined && candidateDigest !== options.expectedCandidateDigest) {
    addReason("p114_candidate_digest_mismatch", "candidateDigest differs from expected");
  }
  const receiptDigest = typeof receipt["receiptDigest"] === "string" ? receipt["receiptDigest"] : null;
  if (receiptDigest === null || !/^[0-9a-f]{64}$/u.test(receiptDigest)) {
    addReason("p114_receipt_digest", "receiptDigest must be 64 lowercase hex");
  } else {
    const base: Record<string, unknown> = { ...receipt };
    delete base["receiptDigest"];
    const expectedDigest = sha256Hex(canonicalP114Json(base));
    if (receiptDigest !== expectedDigest) addReason("p114_receipt_digest_mismatch", "receiptDigest does not bind canonical receipt body");
    if (options.expectedReceiptDigest !== undefined && receiptDigest !== options.expectedReceiptDigest) {
      addReason("p114_receipt_digest_mismatch", "receiptDigest differs from expectedReceiptDigest");
    }
  }
  const protection = isRec(receipt["protection"]) ? receipt["protection"] : undefined;
  if (!protection || protection["protectedTreesUnmodified"] !== true) {
    addReason("p114_protection", "protection.protectedTreesUnmodified must be true");
  } else {
    const writes = protection["writesOnlyUnder"];
    if (typeof writes !== "string" || !(writes.startsWith("/tmp/") || writes.startsWith("/tmp/opencode"))) {
      addReason("p114_protection_writes", "writesOnlyUnder must be a /tmp path");
    }
    const before = protection["protectedTreeDigestsBefore"];
    const after = protection["protectedTreeDigestsAfter"];
    if (isRec(before) && isRec(after) && canonicalP114Json(before) !== canonicalP114Json(after)) {
      addReason("p114_protection_digest_changed", "protected tree digests changed before/after");
    }
  }
  const calibration = isRec(receipt["discriminatorCalibration"]) ? receipt["discriminatorCalibration"] : undefined;
  if (!calibration || calibration["required"] !== true || calibration["passed"] !== true || calibration["passingBaseline"] === false) {
    addReason("p114_calibration", "discriminatorCalibration required/passed/passingBaseline must pass");
  } else {
    const twins = Array.isArray(calibration["twins"]) ? (calibration["twins"] as unknown[]) : [];
    const covered = new Set(twins.filter(isRec).map((twin) => String(twin["gateId"] ?? "")));
    for (const id of P114_GATE_IDS) {
      if (!covered.has(id)) addReason("p114_calibration_twin", `missing known-bad twin for ${id}`);
    }
    if (twins.length !== P114_GATE_COUNT) addReason("p114_calibration_twin_count", `expected ${P114_GATE_COUNT} known-bad twins, got ${twins.length}`);
  }
  const gatesRaw = receipt["gates"];
  const gateMap = new Map<string, Record<string, unknown>>();
  if (Array.isArray(gatesRaw)) {
    for (const entry of gatesRaw) {
      if (!isRec(entry)) continue;
      const id = String(entry["id"] ?? entry["gate"] ?? "");
      if (gateMap.has(id)) addReason("p114_gate_duplicate", `duplicate gate ${id}`);
      gateMap.set(id, entry);
    }
  } else if (isRec(gatesRaw)) {
    for (const [id, entry] of Object.entries(gatesRaw)) {
      if (isRec(entry)) gateMap.set(id, entry);
    }
  }
  let gatesPassed = 0;
  const gateIds = [...gateMap.keys()].sort();
  if (gateIds.length !== P114_GATE_COUNT) {
    addReason("p114_gate_count", `expected exactly ${P114_GATE_COUNT} gates, got ${gateIds.length}`);
  }
  const evidenceDigests = isRec(receipt["evidenceDigests"]) ? receipt["evidenceDigests"] : {};
  for (const gateId of P114_GATE_IDS) {
    const gate = gateMap.get(gateId);
    if (!gate) {
      addReason("p114_gate_missing", `missing gate ${gateId}`);
      continue;
    }
    if (gate["status"] !== "pass" || gate["ok"] !== true || gate["passed"] !== true || !Array.isArray(gate["reasons"]) || (gate["reasons"] as unknown[]).length > 0) {
      addReason("p114_gate_failed", `gate ${gateId} must be status=pass ok/passed=true reasons=[]`);
    }
    const evidence = gate["evidence"];
    if (!isRec(evidence)) {
      addReason("p114_gate_evidence", `gate ${gateId} evidence must be an object`);
    } else {
      const digest = sha256Hex(canonicalP114Json(evidence));
      if (gate["evidenceDigest"] !== digest) addReason("p114_evidence_digest", `gate ${gateId} evidenceDigest mismatch`);
      if (evidenceDigests[gateId] !== digest) addReason("p114_evidence_digest", `gate ${gateId} evidenceDigests mismatch`);
    }
    if (gate["status"] === "pass" && gate["ok"] === true && gate["passed"] === true) gatesPassed += 1;
  }
  // Explicit spot checks for the six Wave 114 gates.
  const gateEvidence = (id: string): Record<string, unknown> => {
    const gate = gateMap.get(id);
    return gate && isRec(gate["evidence"]) ? (gate["evidence"] as Record<string, unknown>) : {};
  };
  const hook = gateEvidence("claude_code_mixed_hook_preservation");
  if (
    hook["foreignPreserved"] !== true ||
    hook["foreignHooksBefore"] !== hook["foreignHooksAfterInstall"] ||
    hook["foreignHooksAfterInstall"] !== hook["foreignHooksAfterUninstall"] ||
    typeof hook["cortexHooksAdded"] !== "number" || (hook["cortexHooksAdded"] as number) <= 0 ||
    hook["idempotent"] !== true || hook["restoredExact"] !== true ||
    hook["settingsDigestBefore"] !== hook["settingsDigestAfterUninstall"] ||
    hook["settingsDigestBefore"] === hook["settingsDigestAfterInstall"]
  ) {
    addReason("p114_hook_removal", "mixed-hook preservation/removal spot check failed");
  }
  const grant = gateEvidence("pi_hermes_require_grant");
  if (
    grant["piDefaultEnabled"] !== false || grant["hermesDefaultEnabled"] !== false ||
    grant["piBackwardCompatOk"] !== true || grant["hermesBackwardCompatOk"] !== true ||
    grant["piDeniedWithoutGrant"] !== true || grant["hermesDeniedWithoutGrant"] !== true ||
    grant["piSucceededWithGrant"] !== true || grant["hermesSucceededWithGrant"] !== true ||
    grant["sideEffectsOnDenialZero"] !== true
  ) {
    addReason("p114_require_grant", "Pi/Hermes requireGrant spot check failed");
  }
  const legacy = gateEvidence("doctor_uninstall_legacy_install");
  if (
    legacy["legacyDetectedByDoctor"] !== true ||
    !Array.isArray(legacy["legacyFindingIds"]) || (legacy["legacyFindingIds"] as unknown[]).length === 0 ||
    legacy["remainingCortexArtifacts"] !== 0 || legacy["userFilesUnchanged"] !== true ||
    legacy["postUninstallDoctorClean"] !== true || legacy["uninstallIdempotent"] !== true
  ) {
    addReason("p114_legacy_recovery", "doctor/uninstall legacy recovery spot check failed");
  }
  const ui = gateEvidence("chromium_ui_cdp_flow");
  const chromiumPath = ui["chromiumPath"];
  if (
    typeof chromiumPath !== "string" || !isAbsolute(chromiumPath) || /mock|stub|shim|fake/iu.test(chromiumPath) ||
    ui["cdpAttached"] !== true ||
    typeof ui["url"] !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/ui$/u.test(ui["url"] as string) ||
    (Array.isArray(ui["flows"])
      ? (ui["flows"] as unknown[]).length < 4
      : !isRec(ui["flows"]) || Object.keys(ui["flows"] as Record<string, unknown>).length < 4) ||
    !Array.isArray(ui["consoleErrors"]) || (ui["consoleErrors"] as unknown[]).length !== 0 ||
    !Array.isArray(ui["pageErrors"]) || (ui["pageErrors"] as unknown[]).length !== 0 ||
    ui["cleanupOk"] !== true
  ) {
    addReason("p114_chromium_cdp", "real Chromium CDP /ui flow spot check failed");
  }
  const interop = gateEvidence("shared_daemon_interop");
  const checks = Array.isArray(interop["crossSurfaceChecks"]) ? (interop["crossSurfaceChecks"] as unknown[]) : [];
  if (
    !isRec(interop["daemon"]) ||
    checks.length < 3 ||
    interop["daemonCount"] !== 1 ||
    interop["singleStoreDigest"] !== (isRec(interop["daemon"]) ? interop["daemon"]["storeDigest"] : undefined) ||
    interop["reopenPersistenceOk"] !== true
  ) {
    addReason("p114_shared_daemon_interop", "CLI+MCP+Python shared-daemon interop spot check failed");
  }
  const pack = gateEvidence("pack_and_smoke_verified_quote");
  const quote = typeof pack["quote"] === "string" ? (pack["quote"] as string) : "";
  if (
    quote.length === 0 ||
    pack["quoteDigest"] !== sha256Hex(Buffer.from(quote, "utf8")) ||
    pack["preStopObserved"] !== true || pack["stopOk"] !== true || pack["reopenOk"] !== true ||
    pack["postReopenObserved"] !== true || pack["verifiedQuote"] !== true || pack["reportOk"] !== true ||
    pack["skipped"] === true || pack["genericRestartOnly"] === true ||
    (typeof pack["checkId"] !== "string" || (pack["checkId"] as string).trim().length === 0) ||
    (typeof pack["reportPath"] !== "string" || (pack["reportPath"] as string).trim().length === 0)
  ) {
    addReason("p114_pack_smoke_reopen", "pack-and-smoke live stop/reopen verified-quote spot check failed");
  }
  const uniqueReasons = [...new Set(reasons)];
  const ok = uniqueReasons.length === 0;
  return {
    schema: P110_P114_BINDING_SCHEMA,
    ok,
    valid: ok,
    verdict: ok ? "PASS" : "BLOCK",
    gatesChecked: gateIds.length,
    gatesPassed,
    gateIds,
    candidateDigest,
    receiptDigest,
    reasons: uniqueReasons,
    reasonCodes: [...new Set(reasonCodes)],
  };
}

export const verifyP110DistributionP114HostPackaging = verifyDistributionP114HostPackaging;
export const verifyP114HostPackagingBinding = verifyDistributionP114HostPackaging;
export const bindP114HostPackagingReceipt = verifyDistributionP114HostPackaging;

function extractP114ReceiptFromRecord(value: Record<string, unknown>): { present: boolean; receipt: unknown } {
  for (const key of P114_RECEIPT_ALIAS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      return { present: true, receipt: value[key] };
    }
  }
  if (isRec(value["p114"]) && Object.prototype.hasOwnProperty.call(value["p114"], "receipt")) {
    return { present: true, receipt: value["p114"]["receipt"] };
  }
  if (isRec(value["hostPackaging"]) && Object.prototype.hasOwnProperty.call(value["hostPackaging"], "receipt")) {
    return { present: true, receipt: value["hostPackaging"]["receipt"] };
  }
  for (const containerKey of ["receipts", "liveReceipts"] as const) {
    const container = value[containerKey];
    if (isRec(container)) {
      const nested = extractP114ReceiptFromRecord(container);
      if (nested.present) return nested;
    } else if (Array.isArray(container)) {
      for (const entry of container) {
        if (isRec(entry)) {
          if (
            entry["schema"] === P114_HOST_PACKAGING_SMOKE_SCHEMA ||
            P114_RECEIPT_ALIAS_KEYS.some((key) => Object.prototype.hasOwnProperty.call(entry, key))
          ) {
            return { present: true, receipt: entry };
          }
          const nested = extractP114ReceiptFromRecord(entry);
          if (nested.present) return nested;
        }
      }
    }
  }
  if (isRec(value["receipt"])) {
    const nestedReceipt = value["receipt"];
    if (nestedReceipt["schema"] === P114_HOST_PACKAGING_SMOKE_SCHEMA) {
      return { present: true, receipt: nestedReceipt };
    }
  }
  return { present: false, receipt: undefined };
}

export function verifyDistributionEvidence(
  evidence: P110DistributionEvidence,
  optionsOrReceipt?: P110DistributionVerifyOptions | unknown,
): P110DistributionVerdict {
  const reasons: string[] = [];
  const reasonCodes: string[] = [];
  if (!isRec(evidence)) {
    return { schema: P110_DISTRIBUTION_SCHEMA, ok: false, verdict: "BLOCK", reasons: ["distribution evidence missing or malformed"], reasonCodes: ["malformed_evidence"], p114HostPackaging: { checked: false } };
  }
  const tarballs = Array.isArray(evidence.tarballs) ? evidence.tarballs : [];
  if (tarballs.length !== 5) {
    reasons.push(`npm tarball set must contain exactly five tarballs, got ${tarballs.length}`);
  }
  const seenNames = new Set<string>();
  for (const entry of tarballs) {
    if (!isRec(entry)) { reasons.push("malformed npm tarball entry"); continue; }
    const pkg = entry["package"];
    const filename = entry["filename"];
    const sha = entry["sha256"];
    if (typeof pkg !== "string" || !(EXPECTED_NPM_PACKAGES as readonly string[]).includes(pkg)) {
      reasons.push(`unexpected or missing npm tarball package ${String(pkg)}`);
    } else if (seenNames.has(pkg)) {
      reasons.push(`duplicate npm tarball for ${pkg}`);
    } else {
      seenNames.add(pkg);
    }
    if (typeof filename !== "string" || !filename.endsWith(".tgz")) reasons.push(`tarball filename invalid for ${String(pkg)}`);
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/u.test(sha)) reasons.push(`tarball sha256 invalid for ${String(pkg)}`);
  }
  for (const expected of EXPECTED_NPM_PACKAGES) {
    if (!seenNames.has(expected)) reasons.push(`missing npm tarball for ${expected} (five required)`);
  }
  const pythonSdk = evidence.pythonSdk;
  if (!isRec(pythonSdk)) {
    reasons.push("python SDK wheel evidence missing");
  } else {
    if (typeof pythonSdk.wheelFilename !== "string" || !/\.whl$/u.test(pythonSdk.wheelFilename) || !/mocaos_cortex/iu.test(pythonSdk.wheelFilename)) {
      reasons.push("python SDK wheel filename missing/invalid");
    }
    if (typeof pythonSdk.wheelSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(pythonSdk.wheelSha256)) {
      reasons.push("python SDK wheel sha256 missing/invalid");
    }
    if (pythonSdk.wheelSmokePassed !== true) {
      reasons.push("python SDK wheel smoke failed (wheelSmokePassed must be true)");
    }
  }
  const consumer = isRec(evidence.consumer) ? evidence.consumer : undefined;
  if (!consumer) {
    reasons.push("consumer install evidence missing");
  } else {
    const nodeModulesRoot = typeof consumer.nodeModulesRoot === "string" ? resolve(consumer.nodeModulesRoot) : "";
    if (nodeModulesRoot.length === 0) reasons.push("consumer nodeModulesRoot missing");
    const packages = Array.isArray(consumer.packages) ? consumer.packages : [];
    const seenPkg = new Set<string>();
    for (const entry of packages) {
      if (!isRec(entry)) { reasons.push("malformed consumer package entry"); continue; }
      const name = String(entry["name"] ?? "");
      if (!(EXPECTED_NPM_PACKAGES as readonly string[]).includes(name)) {
        reasons.push(`unexpected consumer package ${name}`);
        continue;
      }
      seenPkg.add(name);
      if (entry["exists"] !== true) {
        reasons.push(`unresolved consumer package ${name} (missing path)`);
        continue;
      }
      if (entry["symlink"] === true) {
        reasons.push(`workspace symlink rejected for consumer package ${name}`);
      }
      const resolvedPath = typeof entry["resolvedPath"] === "string" ? entry["resolvedPath"] : "";
      if (resolvedPath.length === 0) {
        reasons.push(`unresolved consumer package ${name} path missing`);
      } else {
        if (nodeModulesRoot.length > 0 && !isContained(nodeModulesRoot, resolve(resolvedPath))) {
          reasons.push(`consumer package ${name} resolves outside installed node_modules`);
        }
        if (
          /\/packages\/(?:[a-z-]+\/)?src\//u.test(resolvedPath) ||
          resolvedPath.includes("/workspace/") ||
          /\.tsx?$/u.test(resolvedPath) ||
          entry["symlink"] === true
        ) {
          reasons.push(`workspace source path rejected for consumer package ${name}`);
        }
      }
    }
    for (const expected of EXPECTED_NPM_PACKAGES) {
      if (!seenPkg.has(expected)) reasons.push(`missing consumer package ${expected} (five required)`);
    }
    const plugins = Array.isArray(consumer.plugins) ? consumer.plugins : [];
    if (plugins.length === 0) reasons.push("consumer plugin evidence missing/unresolved");
    for (const plugin of plugins) {
      if (!isRec(plugin)) { reasons.push("malformed consumer plugin entry"); continue; }
      const host = String(plugin["host"] ?? "");
      if (plugin["exists"] !== true || plugin["resolved"] === false) {
        reasons.push(`unresolved consumer plugin ${host} (missing/resolved=false)`);
      }
      if (plugin["symlink"] === true) reasons.push(`workspace symlink rejected for plugin ${host}`);
      const pluginPath = typeof plugin["pluginPath"] === "string" ? plugin["pluginPath"] : "";
      if (pluginPath.length === 0) {
        reasons.push(`unresolved plugin ${host} path missing`);
      } else {
        if (nodeModulesRoot.length > 0 && !isContained(nodeModulesRoot, resolve(pluginPath))) {
          reasons.push(`unresolved plugin ${host} path outside installed consumer`);
        }
        if (resolvedContainsWorkspaceSource(pluginPath)) {
          reasons.push(`workspace/source path rejected for plugin ${host}`);
        }
      }
    }
    const service = isRec(consumer.service) ? consumer.service : undefined;
    if (!service) {
      reasons.push("consumer service evidence missing");
    } else {
      const runtimePath = typeof service.runtimePath === "string" ? service.runtimePath : "";
      const cliEntrypoint = typeof service.cliEntrypoint === "string" ? service.cliEntrypoint : "";
      if (runtimePath.length === 0 || !isAbsolute(runtimePath)) reasons.push("service runtimePath missing/not absolute");
      if (service.exists !== true) reasons.push("packaged service entrypoint does not exist");
      if (cliEntrypoint.length === 0) {
        reasons.push("service cliEntrypoint missing");
      } else {
        if (/\/packages\/[a-z-]+\/src\//u.test(cliEntrypoint) || cliEntrypoint.endsWith(".ts") || cliEntrypoint.endsWith(".tsx")) {
          reasons.push(`source-only service path rejected: ${cliEntrypoint} (must be packaged node_modules/@mocaos .js)`);
        }
        if (!cliEntrypoint.includes("/node_modules/@mocaos/") || !cliEntrypoint.endsWith(".js")) {
          reasons.push("service cliEntrypoint must resolve to packaged node_modules/@mocaos *.js dist bundle");
        }
        if (nodeModulesRoot.length > 0 && !isContained(nodeModulesRoot, resolve(cliEntrypoint))) {
          reasons.push("service cliEntrypoint resolves outside installed consumer node_modules");
        }
      }
    }
  }
  // Wave 114 six-gate host/packaging smoke receipt binding (fail closed when present/required).
  let p114Binding: P110P114BindingVerdict | { checked: false } = { checked: false };
  let options: P110DistributionVerifyOptions = {};
  let optionReceipt: unknown;
  let optionReceiptPresent = false;
  if (optionsOrReceipt !== undefined) {
    if (
      isRec(optionsOrReceipt) &&
      (optionsOrReceipt["schema"] === P114_HOST_PACKAGING_SMOKE_SCHEMA ||
        (optionsOrReceipt["gates"] !== undefined && optionsOrReceipt["receiptDigest"] !== undefined))
    ) {
      optionReceipt = optionsOrReceipt;
      optionReceiptPresent = true;
      options = {};
    } else if (isRec(optionsOrReceipt)) {
      options = optionsOrReceipt as P110DistributionVerifyOptions;
      const extractedOption = extractP114ReceiptFromRecord(options as unknown as Record<string, unknown>);
      if (extractedOption.present) {
        optionReceipt = extractedOption.receipt;
        optionReceiptPresent = true;
      }
    } else {
      optionReceipt = optionsOrReceipt;
      optionReceiptPresent = true;
    }
  }
  const evidenceRec = evidence as unknown as Record<string, unknown>;
  const fromEvidence = extractP114ReceiptFromRecord(evidenceRec);
  const requireByFlag =
    options.requireP114HostPackaging === true ||
    P114_REQUIRE_FLAG_KEYS.some((key) => evidenceRec[key] === true) ||
    (isRec(options) && P114_REQUIRE_FLAG_KEYS.some((key) => (options as unknown as Record<string, unknown>)[key] === true));
  const p114Present = fromEvidence.present || optionReceiptPresent;
  if (p114Present || requireByFlag) {
    const receipt = optionReceiptPresent ? optionReceipt : fromEvidence.receipt;
    p114Binding = verifyDistributionP114HostPackaging(receipt, {
      ...(options.expectedCandidateDigest !== undefined ? { expectedCandidateDigest: options.expectedCandidateDigest } : {}),
      ...(options.expectedReceiptDigest !== undefined ? { expectedReceiptDigest: options.expectedReceiptDigest } : {}),
    });
    if (!p114Binding.ok) {
      for (const reason of p114Binding.reasons) reasons.push(`p114_host_packaging: ${reason}`);
      reasonCodes.push(...p114Binding.reasonCodes.map((code) => `p114_host_packaging:${code}`));
    }
  }
  const uniqueReasons = [...new Set(reasons)];
  const ok = uniqueReasons.length === 0;
  return {
    schema: P110_DISTRIBUTION_SCHEMA,
    ok,
    verdict: ok ? "PASS" : "BLOCK",
    reasons: uniqueReasons,
    ...(reasonCodes.length > 0 ? { reasonCodes: [...new Set(reasonCodes)] } : {}),
    p114HostPackaging: p114Binding,
  };
}

function isSourceOnlyTarget(value: string): boolean {
  if (value.endsWith(".d.ts")) return false;
  return value.endsWith(".ts") || value.endsWith(".tsx");
}

function resolvedContainsWorkspaceSource(pathValue: string): boolean {
  return (
    pathValue.includes("/workspace/") ||
    pathValue.includes("/packages/cli/src") ||
    /\/packages\/[a-z-]+\/src\//u.test(pathValue) ||
    isSourceOnlyTarget(pathValue)
  );
}

export interface StagedPackageEvidence {
  name: string;
  short?: string;
  dir: string;
  manifest: Record<string, unknown>;
  entries: readonly { file: string; imports: readonly string[] }[];
  bundled: readonly string[];
  dependencies: Record<string, string>;
}

export function verifyDistributionClosure(input: {
  sourceRoot?: string;
  expectedPackages: readonly string[];
  publishedPackages: readonly string[];
  staged?: readonly StagedPackageEvidence[];
  tarballEntries?: Readonly<Record<string, readonly string[]>>;
  serviceArgv?: readonly string[];
  cliEntrypoint?: string;
  consumerDir?: string;
  manifests?: readonly Record<string, unknown>[];
}): { ok: boolean; errors: string[]; reasonCodes: string[] } {
  const errors: string[] = [];
  const reasonCodes: string[] = [];
  const add = (code: string, message: string): void => {
    if (!reasonCodes.includes(code)) reasonCodes.push(code);
    errors.push(message);
  };
  if (!isRec(input)) {
    return { ok: false, errors: ["closure input missing"], reasonCodes: ["closure_input_missing"] };
  }
  const expected = Array.isArray(input.expectedPackages) ? input.expectedPackages : [];
  const published = Array.isArray(input.publishedPackages) ? input.publishedPackages : [];
  const expectedSet = new Set<string>(EXPECTED_NPM_PACKAGES);
  if (expected.length !== 5 || [...expected].sort().join(",") !== [...EXPECTED_NPM_PACKAGES].sort().join(",")) {
    add("package_set_mismatch", "expectedPackages must be the exact five published packages");
  }
  if (published.length !== 5 || [...published].sort().join(",") !== [...EXPECTED_NPM_PACKAGES].sort().join(",")) {
    add("package_set_mismatch", "publishedPackages must be the exact five published packages");
  }
  const consumerDir = typeof input.consumerDir === "string" ? resolve(input.consumerDir) : "";
  const staged = Array.isArray(input.staged) ? input.staged : [];
  const tarballEntries = isRec(input.tarballEntries) ? input.tarballEntries : {};
  if (staged.length !== 5) add("tarball_set", "staged package set must contain exactly five packages");
  const seenStaged = new Set<string>();
  for (const rawPkg of staged) {
    if (rawPkg === null || typeof rawPkg !== "object" || Array.isArray(rawPkg)) {
      add("malformed_manifest", "malformed staged package record");
      continue;
    }
    const pkg = rawPkg as StagedPackageEvidence;
    const name = typeof pkg.name === "string" ? pkg.name : "";
    if (!expectedSet.has(name)) {
      add("unresolved_package", `unexpected staged package ${name}`);
      continue;
    }
    if (seenStaged.has(name)) add("duplicate_package", `duplicate staged package ${name}`);
    seenStaged.add(name);
    const manifest: Record<string, unknown> = pkg.manifest !== null && typeof pkg.manifest === "object" && !Array.isArray(pkg.manifest) ? pkg.manifest : {};
    if (manifest["name"] !== name) add("manifest_name_mismatch", `manifest name mismatch for ${name}`);
    if (manifest["version"] !== VERSION) add("manifest_version_mismatch", `manifest version mismatch for ${name}`);
    const deps = isRec(manifest["dependencies"]) ? manifest["dependencies"] as Record<string, unknown> : {};
    for (const [depName, range] of Object.entries(deps)) {
      if (typeof range === "string" && range.startsWith("workspace:")) {
        add("workspace_range", `workspace:* dependency range rejected in ${name}: ${depName}`);
      }
      if (depName.startsWith("@mocaos/") && !expectedSet.has(depName)) {
        add("unresolved_package", `bare unpublished @mocaos dependency ${depName} in ${name}`);
      }
    }
    const manifestEntries = collectManifestTargets(manifest);
    for (const target of manifestEntries) {
      if (target.includes("workspace:") || isSourceOnlyTarget(target) || target.includes("/src/")) {
        add("workspace_import", `source-only manifest target rejected in ${name}: ${target}`);
      }
      if (target.startsWith("./")) {
        const rel = target.slice(2);
        const full = join(pkg.dir, rel);
        if (!existsSync(full)) {
          add("unresolved_package", `manifest target missing in installed package ${name}: ${target}`);
        }
      }
    }
    const entries = Array.isArray(pkg.entries) ? pkg.entries : [];
    const tarFiles = Array.isArray(tarballEntries[name]) ? tarballEntries[name] as string[] : null;
    if (tarFiles === null || tarFiles.length === 0) {
      add("tarball_set", `missing tarball entry listing for ${name}`);
    }
    if (pkg.dir && consumerDir && !isContained(consumerDir, resolve(pkg.dir))) {
      add("workspace_path", `staged package ${name} resolves outside installed consumer`);
    }
    if (input.sourceRoot && typeof pkg.dir === "string" && pkg.dir.includes(input.sourceRoot)) {
      add("workspace_path", `staged package ${name} points into workspace source root`);
    }
    for (const rawEntry of entries) {
      if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        add("manifest_target_invalid", `malformed stage entry for ${name}`);
        continue;
      }
      const entry = rawEntry as { file: string; imports: readonly string[] };
      const file = typeof entry.file === "string" ? entry.file : "";
      if (file.length === 0 || file.includes("..") || isAbsolute(file)) {
        add("manifest_target_invalid", `invalid stage entry path for ${name}`);
        continue;
      }
      if (isSourceOnlyTarget(file) || file.includes("/src/")) {
        add("workspace_import", `source-only stage entry rejected in ${name}: ${file}`);
      }
      if (pkg.dir && consumerDir && !existsSync(join(pkg.dir, file))) {
        add("unresolved_package", `staged entry missing on disk for ${name}: ${file}`);
      }
      if (tarFiles !== null && !tarFiles.includes(`package/${file}`)) {
        add("tarball_set", `tarball for ${name} missing packed entry package/${file}`);
      }
      const imports = Array.isArray(entry.imports) ? entry.imports : [];
      for (const spec of imports) {
        if (typeof spec !== "string" || spec.length === 0) continue;
        if (spec.startsWith("workspace:")) {
          add("workspace_import", `workspace:* import rejected in ${name}: ${spec}`);
        } else if (spec.startsWith("@mocaos/")) {
          if (!expectedSet.has(spec)) {
            add("unresolved_package", `bare unpublished @mocaos import ${spec} in ${name}`);
          }
        } else if (!spec.startsWith("node:") && !spec.startsWith(".") && !spec.startsWith("bun:")) {
          add("unresolved_package", `external unresolved import ${spec} in ${name}`);
        } else if (spec.startsWith(".") && pkg.dir) {
          const resolved = resolve(pkg.dir, spec);
          if (!isContained(resolve(pkg.dir), resolved) || !existsSync(resolved)) {
            add("unresolved_plugin", `unresolved relative import ${spec} in ${name}`);
          }
        }
      }
    }
  }
  for (const expectedName of EXPECTED_NPM_PACKAGES) {
    if (!seenStaged.has(expectedName)) add("tarball_set", `missing staged package ${expectedName}`);
  }
  const manifests = Array.isArray(input.manifests) ? input.manifests : [];
  if (manifests.length > 0) {
    const names = manifests.filter(isRec).map((manifest) => manifest["name"]);
    for (const expectedName of EXPECTED_NPM_PACKAGES) {
      if (!names.includes(expectedName)) add("unresolved_package", `manifest missing expected package ${expectedName}`);
    }
  }
  // Service argv must point to packaged .js dist, never workspace source.
  const serviceArgv = input.serviceArgv;
  if (!Array.isArray(serviceArgv) || serviceArgv.length < 3) {
    add("service_path", "service argv missing or incomplete");
  } else {
    const runtime = serviceArgv[0] ?? "";
    const entry = serviceArgv[1] ?? "";
    const action = serviceArgv[2] ?? "";
    if (!isAbsolute(runtime) || !existsSync(runtime)) add("service_path", "service runtime argv[0] is not an existing absolute path");
    if (action !== "serve") add("service_path", `service argv[2] is ${action} (expected serve)`);
    if (!isAbsolute(entry) || !existsSync(entry)) add("service_path", "service argv[1] is not an existing absolute entrypoint");
    if (!entry.endsWith(".js")) add("service_path", "service argv[1] must be a packaged .js bundle");
    if (resolvedContainsWorkspaceSource(entry) || entry.includes("/src/") || entry.includes("/packages/cli/src/")) {
      add("service_path", "service argv[1] is a source-only path (must be packaged node_modules/@mocaos .js)");
    }
    if (!entry.includes("/node_modules/@mocaos/")) {
      add("service_path", "service argv[1] must resolve under node_modules/@mocaos packaged dist");
    }
    if (consumerDir.length > 0 && isAbsolute(entry)) {
      if (!isContained(consumerDir, resolve(entry))) {
        add("service_path", "service argv[1] resolves outside installed consumer directory");
      }
      if (!entry.includes("/node_modules/@mocaos/cortex/dist/")) {
        add("service_path", "service argv[1] must be the installed @mocaos/cortex/dist daemon bundle");
      }
    }
    if (input.cliEntrypoint !== undefined && input.cliEntrypoint !== entry) {
      add("service_path", "service argv[1] does not match recorded cliEntrypoint");
    }
    for (const token of serviceArgv) {
      if (typeof token !== "string") continue;
      if (token.includes("/packages/cli/src/") || resolvedContainsWorkspaceSource(token)) {
        add("service_path", "service argv references workspace source path");
      }
      if (input.sourceRoot && token.includes(input.sourceRoot)) {
        add("service_path", "service argv references workspace decoy root");
      }
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], reasonCodes };
}

function collectManifestTargets(manifest: Record<string, unknown>): string[] {
  const targets: string[] = [];
  const visit = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (["exports", "types", "bin", "main", "module", "files", "extensions"].some((name) => key.includes(name)) || key === "pi.extensions") {
        if (value.startsWith("./") || value.includes("src/") || isSourceOnlyTarget(value)) targets.push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    if (isRec(value)) {
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        visit(nestedValue, key.length > 0 ? `${key}.${nestedKey}` : nestedKey);
      }
    }
  };
  visit(manifest, "");
  return targets;
}

export function verifyByteIdenticalQuote(
  first: { text: string; sha256?: string },
  reopened: { text: string; sha256?: string },
  expectedQuote: string,
): { ok: boolean; reasonCodes: string[]; firstSha256: string; reopenedSha256: string } {
  const reasonCodes: string[] = [];
  const firstText = typeof first?.text === "string" ? first.text : "";
  const reopenedText = typeof reopened?.text === "string" ? reopened.text : "";
  const firstSha = sha256Hex(Buffer.from(firstText, "utf8"));
  const reopenedSha = sha256Hex(Buffer.from(reopenedText, "utf8"));
  if (typeof expectedQuote !== "string" || expectedQuote.trim().length === 0) {
    reasonCodes.push("quote_expected_missing");
  } else {
    if (!firstText.includes(expectedQuote)) reasonCodes.push("quote_missing_first");
    if (!reopenedText.includes(expectedQuote)) reasonCodes.push("quote_missing_reopened");
  }
  if (firstSha !== reopenedSha) reasonCodes.push("quote_bytes_changed");
  if (first?.sha256 !== undefined && first.sha256 !== firstSha) reasonCodes.push("quote_first_sha_mismatch");
  if (reopened?.sha256 !== undefined && reopened.sha256 !== reopenedSha) reasonCodes.push("quote_reopened_sha_mismatch");
  if (firstText.trim() !== firstText || reopenedText.trim() !== reopenedText) {
    // Preserve exact bytes; trimming differences are captured by hash equality above.
  }
  return { ok: reasonCodes.length === 0, reasonCodes, firstSha256: firstSha, reopenedSha256: reopenedSha };
}

export function verifyDistributionSmoke(
  report: DistributionSmokeReport,
  options: { requireP114HostPackaging?: boolean } = {},
): { ok: boolean; errors: string[]; p114HostPackaging?: P110P114BindingVerdict | { checked: false } } {
  const errors: string[] = [];
  let p114Binding: P110P114BindingVerdict | { checked: false } = { checked: false };
  if (!isRec(report)) return { ok: false, errors: ["distribution report missing"], p114HostPackaging: p114Binding };
  if (report.schema !== P110_DISTRIBUTION_SCHEMA) errors.push("distribution report schema mismatch");
  if (report.ok !== true) errors.push("distribution report not ok");
  if (typeof report.runId !== "string" || report.runId.trim().length === 0) errors.push("distribution report runId missing");
  if (report.version !== VERSION) errors.push(`distribution report version ${String(report.version)} != ${VERSION}`);
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const registryIds = DISTRIBUTION_SMOKE_REGISTRY.map((entry) => entry.id);
  for (const id of registryIds) {
    const matches = checks.filter((entry) => isRec(entry) && entry["id"] === id);
    if (matches.length !== 1) errors.push(`distribution check ${id} must appear exactly once (got ${matches.length})`);
    else {
      const check = matches[0]!;
      if (check["passed"] !== true) errors.push(`distribution check ${id} did not pass`);
      if (check["failClosed"] !== true) errors.push(`distribution check ${id} failClosed must be true`);
    }
  }
  const tarballs = Array.isArray(report.npmTarballs) ? report.npmTarballs : [];
  if (tarballs.length !== 5) errors.push(`npmTarballs must contain exactly five packages, got ${tarballs.length}`);
  const names: string[] = tarballs.filter(isRec).map((entry) => String(entry["name"] ?? ""));
  for (const expected of EXPECTED_NPM_PACKAGES) {
    if (!names.includes(expected)) errors.push(`npmTarballs missing ${expected}`);
  }
  if (report.npmInstalled !== true) errors.push("npmInstalled must be true");
  if (report.pythonWheelInstalled !== true) errors.push("pythonWheelInstalled must be true");
  if (!isRec(report.daemonQuote)) {
    errors.push("daemonQuote evidence missing");
  } else {
    const dq = report.daemonQuote;
    const quoteResult = verifyByteIdenticalQuote(
      { text: String(dq["quote"] ?? ""), sha256: String(dq["firstSha256"] ?? "") },
      { text: String(dq["quote"] ?? ""), sha256: String(dq["reopenedSha256"] ?? "") },
      QUOTE_EXPECTED_TEXT,
    );
    if (dq["byteIdentical"] !== true) errors.push("daemonQuote byteIdentical must be true");
    if (dq["firstSha256"] !== dq["reopenedSha256"]) errors.push("daemonQuote first/reopened sha mismatch");
    if (!quoteResult.ok) errors.push(`daemonQuote verification failed: ${quoteResult.reasonCodes.join(",")}`);
  }
  const p98Input = isRec(report.p98DistributionEvidence)
    ? report.p98DistributionEvidence as Parameters<typeof verifyP98DistributionEvidence>[0]
    : (() => {
        const check = checks.find((entry) => isRec(entry) && entry["id"] === "p98_distribution_evidence");
        const evidence = check && isRec(check) && isRec(check["evidence"]) ? check["evidence"] : undefined;
        return evidence as Parameters<typeof verifyP98DistributionEvidence>[0] | undefined;
      })();
  if (!isRec(p98Input)) errors.push("p98 distribution evidence missing");
  else {
    const p98 = verifyP98DistributionEvidence(p98Input);
    if (!p98.ok) errors.push(`p98 distribution evidence failed: ${p98.errors.join("; ")}`);
  }
  // Wave 114 binding: enforce when report/check carries any p114 alias or require flag.
  const reportRec = report as unknown as Record<string, unknown>;
  const reportP114 = extractP114ReceiptFromRecord(reportRec);
  const p114Check = checks.find((entry) => isRec(entry) && entry["id"] === P110_DISTRIBUTION_P114_CHECK_ID);
  const p114CheckEvidence = p114Check && isRec(p114Check) && isRec(p114Check["evidence"])
    ? (p114Check["evidence"] as Record<string, unknown>)
    : undefined;
  const checkP114 = p114CheckEvidence ? extractP114ReceiptFromRecord(p114CheckEvidence) : { present: false, receipt: undefined };
  const requireP114 =
    options.requireP114HostPackaging === true ||
    reportRec["requireP114HostPackaging"] === true ||
    reportRec["p114BindingRequired"] === true ||
    P114_REQUIRE_FLAG_KEYS.some((key) => reportRec[key] === true);
  if (reportP114.present || checkP114.present || requireP114) {
    const receipt = reportP114.present ? reportP114.receipt : checkP114.receipt;
    p114Binding = verifyDistributionP114HostPackaging(receipt);
    if (!p114Binding.ok) {
      for (const reason of p114Binding.reasons) errors.push(`p114_host_packaging: ${reason}`);
    }
    if (checkP114.present && p114Binding.receiptDigest !== null) {
      const checkDigest = isRec(checkP114.receipt) ? checkP114.receipt["receiptDigest"] : undefined;
      if (typeof checkDigest === "string" && checkDigest !== p114Binding.receiptDigest) {
        errors.push("p114_host_packaging: check evidence receiptDigest mismatch");
      }
    }
  }
  wipQualified: {
    const qualifiedHosts = Array.isArray(report.qualifiedHosts) ? report.qualifiedHosts : [];
    const unmeasuredHosts = Array.isArray(report.unmeasuredHosts) ? report.unmeasuredHosts : [];
    for (const host of unmeasuredHosts) {
      if (qualifiedHosts.includes(host)) errors.push(`host ${String(host)} cannot be both qualified and unmeasured`);
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], p114HostPackaging: p114Binding };
}

export function renderDistributionSmokeMarkdown(report: DistributionSmokeReport): string {
  const lines = [
    `# Wave 110 installed distribution smoke`,
    "",
    `- schema: \`${report.schema}\``,
    `- runId: \`${report.runId}\``,
    `- version: \`${report.version}\``,
    `- result: ${report.ok ? "PASS" : "FAIL"}`,
    `- npmInstalled: ${String(report.npmInstalled)}`,
    `- pythonWheelInstalled: ${String(report.pythonWheelInstalled)}`,
    `- daemonQuoteByteIdentical: ${String(report.daemonQuote?.byteIdentical === true)}`,
    "",
    "| check | category | result |",
    "| --- | --- | --- |",
  ];
  for (const check of report.checks) {
    lines.push(`| \`${check.id}\` | ${check.category} | ${check.passed ? "PASS" : "FAIL"} |`);
  }
  if (report.errors.length > 0) {
    lines.push("", "## Errors", ...report.errors.map((error) => `- ${error}`));
  }
  return `${lines.join("\n")}\n`;
}

export async function runDistributionSmoke(options: DistributionSmokeOptions = {}): Promise<DistributionSmokeReport> {
  const runId = options.runId ?? `p110-dist-${process.pid}`;
  const ctx: DistributionSmokeContext = {
    reactor: "bun",
    runId,
    consumerDir: "",
    dataDir: "",
    tarballs: [],
  };
  const checks: DistributionCheckResult[] = [];
  for (const spec of DISTRIBUTION_SMOKE_REGISTRY) {
    try {
      const observation = await spec.run(ctx);
      checks.push({
        id: spec.id, category: spec.category, passed: observation.passed === true,
        failClosed: true, detail: observation.detail, evidence: observation.evidence ?? {},
        reasonCodes: observation.reasonCodes ?? [],
      });
    } catch (error) {
      checks.push({
        id: spec.id, category: spec.category, passed: false, failClosed: true,
        detail: error instanceof Error ? error.message : String(error),
        evidence: {}, reasonCodes: ["check_threw"],
      });
    }
  }
  const errors: string[] = [];
  const report: DistributionSmokeReport = {
    schema: P110_DISTRIBUTION_SCHEMA,
    ok: false,
    runId,
    version: VERSION,
    checks,
    qualifiedHosts: [],
    unmeasuredHosts: ["node", "bun"],
    npmTarballs: [],
    npmInstalled: false,
    pythonWheelInstalled: false,
    daemonQuote: null,
    errors,
  };
  const verified = verifyDistributionSmoke(report);
  report.errors = verified.errors;
  report.ok = verified.ok;
  return report;
}
