/**
 * Wave 110 Lane 8 — release-free local handoff ledger compiler
 * (`cortex/p110-handoff@1`).
 *
 * Separates local engineering handoff readiness from general promotion:
 * every accepted local observation links to digest-bound evidence recomputed
 * over actual bytes on the frozen tree digest; unmeasured and rejected tracks
 * stay explicit; general promotion is hard-false while any external track is
 * missing/unmeasured/rejected.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import {
  P113_EQUIVALENCE_SCHEMA,
  P113_GATE_IDS,
  P113_PARENT_COMMIT,
  P113_PARENT_SEAL,
  verifyP113EquivalenceReceipt,
} from "./p113-equivalence.ts";
import { P109_API_CONTRACT_SCHEMA } from "./p109-api-contract.ts";

export const P110_HANDOFF_SCHEMA = "cortex/p110-handoff@1" as const;
export const P110_HANDOFF_BOUNDARY_SCHEMA = "cortex/p110-handoff-boundary@1" as const;
export const P110_SUITE_BREAKDOWN_SCHEMA = "cortex/p110-suite-breakdown@1" as const;
export const P110_ARTIFACT_SCAN_SCHEMA = "cortex/p110-artifact-scan@1" as const;
export const P110_CORE_PUBLIC_DECLARATION_COUNT = 223 as const;
export const P110_LOCAL_UNCOMMITTED_SCOPE = "local_uncommitted_only" as const;
export const P110_LOCAL_BASELINE_HEAD = "8f62c6fb3fc8790f647ae5546eff0c8dd5c24cd3" as const;
export const P110_REQUIRED_UNMEASURED_TRACK_IDS = [
  "rust_native_uncompiled",
  "docker_unclaimed",
  "external_dataset_longmemeval",
  "pinned_reader_and_human_judge_calibration",
  "third_party_host_utility",
  "full_30min_60k_352k_stress",
] as const;
export const P110_REQUIRED_REJECTED_TRACK_IDS = [
  "fixture_only_performance",
  "mock_or_version_only_host",
  "source_only_native_parity",
  "prior_seal_receipts",
  "docker_claim",
] as const;
export const P110_ALLOWED_EVIDENCE_ROOTS = [
  "evals/reproduce/evidence/",
  "evals/reproduce/receipts/",
  "evals/reproduce/submissions/",
] as const;
export const P110_FORBIDDEN_EVIDENCE_SEGMENTS = [
  "tmp", ".tmp", "node_modules", ".git", "dist", "coverage", "__pycache__",
] as const;
export const P110_FORBIDDEN_EVIDENCE_SUFFIXES = [
  ".tmp", ".swp", ".swo", ".bak", ".cortex.bak", ".orig", ".rej", ".pyc", ".pyo",
] as const;

export interface HandoffTransportReceipt {
  schema?: typeof P110_HANDOFF_BOUNDARY_SCHEMA;
  scope: typeof P110_LOCAL_UNCOMMITTED_SCOPE;
  headBefore: string;
  headAfter: string;
  baselineHead?: string;
  workingTreeUncommittedOnly: true;
  committed: false;
  pushed: false;
  tagged: false;
  released: false;
  remoteRefsUnchanged: true;
  changedPaths: readonly string[];
}

export interface ProtectedFileRecord {
  path: string;
  beforeSha256: string;
  afterSha256: string;
  touched?: false;
}

export interface ForbiddenArtifactScanReceipt {
  schema: typeof P110_ARTIFACT_SCAN_SCHEMA;
  scanned: true;
  ok: true;
  scannedRoots: readonly string[];
  forbiddenArtifacts: readonly string[];
  tempArtifacts: readonly string[];
  scanDigest: string;
}

export interface DigestBoundReceipt {
  path: string;
  sha256: string;
  treeDigest: string;
  bytes?: string | Uint8Array;
  receipt: unknown;
}

export interface HandoffLocalHeadResult {
  ok: boolean;
  errors: string[];
  source: "receipt" | "git" | "none";
  baselineHead: string | null;
  headBefore: string | null;
  headAfter: string | null;
  changedPaths: string[];
  commitsAheadOfBaseline: number | null;
}

export interface HandoffHardeningReport {
  required: boolean;
  complete: boolean;
  releaseFree: boolean;
  claimScope: string | null;
  generalPromotionClaimed: boolean | null;
  boundaryOk: boolean;
  errors: string[];
}
export const P110_HANDOFF_TRACK_IDS = [
  "p98_qualification",
  "custody",
  "recovery",
  "language",
  "decisions",
  "capacity",
  "public_claims",
  "distribution",
] as const;
export const P110_REJECTED_TRACK_IDS = [
  "fixture_only_performance",
  "mock_or_version_only_host",
  "source_only_native_parity",
  "prior_seal_receipts",
  "docker_claim",
] as const;
export const P110_GENERAL_REQUIRED_INPUTS = ["host", "reader", "stress"] as const;

export interface EvidenceDigestRef {
  path: string;
  sha256: string;
  treeDigest: string;
  bytes?: string | Uint8Array;
  kind?: "artifact" | "trace" | "receipt" | "manifest" | "report";
}

export interface EvidenceBindingResult {
  ok: boolean;
  errors: string[];
  recomputedSha256: string | null;
  ref: EvidenceDigestRef | null;
}

export type ObservationKind =
  | "verifier_self_test"
  | "local_fixture_diagnostic"
  | "local_product_observation"
  | "external_measurement";

export interface LocalObservation {
  observationId: string;
  trackId: string;
  kind: ObservationKind;
  statement: string;
  treeDigest: string;
  passed: boolean;
  scope?: "local_handoff" | "external" | "general";
  claimsGeneralPromotion?: boolean;
  evidence: readonly EvidenceDigestRef[];
}

export interface TrackDeclaration {
  trackId: string;
  requiredForLocalHandoff: boolean;
  requiredForGeneralPromotion?: boolean;
}

export interface UnmeasuredTrackEntry {
  trackId: string;
  reason: string;
  affectsGeneralPromotion: boolean;
  disposition?: string;
  claim_scope?: string;
  blocks_general_promotion?: boolean;
  status?: string;
  observationIds?: readonly string[];
}

export interface RejectedTrackEntry {
  trackId: string;
  reason: string;
  disposition?: string;
  claim_scope?: string;
  blocks_general_promotion?: boolean;
  evidence?: readonly EvidenceDigestRef[];
  observationIds?: readonly string[];
}

export type PromoteInputState =
  | "measured"
  | "unmeasured"
  | "missing"
  | "rejected"
  | { status: "measured"; observationId: string; evidence: readonly EvidenceDigestRef[] };

export interface HandoffLedgerInput {
  schema?: string;
  frozenTreeDigest: string;
  observations: readonly LocalObservation[];
  tracks?: readonly TrackDeclaration[];
  unmeasuredTracks?: readonly UnmeasuredTrackEntry[];
  rejectedTracks?: readonly RejectedTrackEntry[];
  requiredGeneralInputs?: { host: PromoteInputState; reader: PromoteInputState; stress: PromoteInputState };
  promotionClaim?: { claimedScope: "local_handoff" | "general_promotion"; statement?: string };
  evidenceBytes?: Readonly<Record<string, string | Uint8Array>>;
  readEvidence?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
  requireHardenedHandoff?: boolean;
  releaseFree?: boolean;
  claimScope?: "local_handoff" | "general_promotion";
  generalPromotionClaimed?: boolean;
  transport?: HandoffTransportReceipt;
  gitState?: HandoffTransportReceipt;
  protectedFiles?: readonly ProtectedFileRecord[];
  protectedManifest?: readonly ProtectedFileRecord[] | { protectedFiles: readonly ProtectedFileRecord[]; artifactScan?: ForbiddenArtifactScanReceipt };
  artifactScan?: ForbiddenArtifactScanReceipt;
  forbiddenScan?: ForbiddenArtifactScanReceipt;
  p113Equivalence?: DigestBoundReceipt;
  p113ParityReceipt?: DigestBoundReceipt;
  apiContractParity?: DigestBoundReceipt;
  coreContractParity?: DigestBoundReceipt;
  externalInputs?: Record<string, HandoffExternalInputState>;
  breakdownReceipts?: readonly SuiteBreakdownReceipt[];
  repoRoot?: string;
  expectedBaselineHead?: string;
  protectedRootDir?: string;
  readProtected?: (path: string) => string | Uint8Array | null | undefined;
}

export type HandoffExternalInputState =
  | "unmeasured"
  | { status: "measured"; observationId: string; evidence: readonly EvidenceDigestRef[] };

export interface SuiteBreakdownReceipt {
  schema: typeof P110_SUITE_BREAKDOWN_SCHEMA;
  suiteId: string;
  trackId: string;
  treeDigest: string;
  status: "accepted" | "rejected" | "unmeasured";
  ok: boolean;
  passed: boolean;
  counts: { total: number; passed: number; failed: number; skipped: number };
  observationId?: string;
  evidence: readonly EvidenceDigestRef[];
  reasons: readonly string[];
  checks?: readonly { id: string; passed: boolean }[];
  receiptDigest: string;
}

export interface LinkedObservation {
  observationId: string;
  trackId: string;
  kind: ObservationKind;
  passed: boolean;
  acceptedAsLocalEvidence: boolean;
  evidence: readonly EvidenceDigestRef[];
  errors: string[];
}

export interface HandoffLedgerResult {
  schema: typeof P110_HANDOFF_SCHEMA;
  ok: boolean;
  frozenTreeDigest: string | null;
  localHandoffQualified: boolean;
  generalPromotionQualified: boolean;
  localHandoff: {
    ready: boolean;
    acceptedTracks: string[];
    requiredLocalTracks: string[];
    errors: string[];
  };
  generalPromotion: {
    eligible: boolean;
    claimed: boolean;
    claimRejected: boolean;
    missingInputs: string[];
    blockers: string[];
    errors: string[];
  };
  acceptedTracks: readonly { trackId: string; observationIds: string[]; evidence: readonly EvidenceDigestRef[] }[];
  rejectedTracks: readonly RejectedTrackEntry[];
  unmeasuredTracks: readonly UnmeasuredTrackEntry[];
  observations: readonly LinkedObservation[];
  evidenceBindings: readonly EvidenceBindingResult[];
  errors: string[];
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

const isRec = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(typeof data === "string" ? Buffer.from(data, "utf8") : data).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function safeRelativePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.includes("\0") || path.includes("\\") || isAbsolute(path)) return false;
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

export function verifyEvidenceRef(
  ref: unknown,
  frozenTreeDigest: string,
  bytesResolver?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined,
): EvidenceBindingResult {
  const errors: string[] = [];
  if (!isRec(ref)) {
    return { ok: false, errors: ["evidence ref must be an object"], recomputedSha256: null, ref: null };
  }
  const path = ref["path"];
  const declaredSha = ref["sha256"];
  const treeDigest = ref["treeDigest"];
  if (typeof path !== "string" || !safeRelativePath(path)) {
    errors.push("evidence path must be a safe repo-relative POSIX path");
  } else if (!(P110_ALLOWED_EVIDENCE_ROOTS as readonly string[]).some((root) => path.startsWith(root))) {
    errors.push(`evidence path ${path} is outside allowed evidence roots`);
  } else if (
    path.split("/").some((segment) => (P110_FORBIDDEN_EVIDENCE_SEGMENTS as readonly string[]).includes(segment)) ||
    path.split("/").some((segment) => segment.startsWith(".env")) ||
    (P110_FORBIDDEN_EVIDENCE_SUFFIXES as readonly string[]).some((suffix) => path.endsWith(suffix))
  ) {
    errors.push(`evidence path ${path} contains forbidden segment/suffix`);
  }
  if (typeof declaredSha !== "string" || !SHA256_HEX.test(declaredSha)) {
    errors.push("evidence sha256 must be 64 lowercase hex characters");
  }
  if (typeof treeDigest !== "string" || !SHA256_HEX.test(treeDigest)) {
    errors.push("evidence treeDigest must be 64 lowercase hex characters");
  } else if (typeof frozenTreeDigest !== "string" || !SHA256_HEX.test(frozenTreeDigest)) {
    errors.push("frozen treeDigest is invalid");
  } else if (treeDigest !== frozenTreeDigest) {
    errors.push(`evidence treeDigest ${treeDigest} does not match frozen digest ${frozenTreeDigest}`);
  }
  const typedRef = ref as unknown as EvidenceDigestRef;
  let bytes: string | Uint8Array | null | undefined;
  if (ref["bytes"] !== undefined) bytes = ref["bytes"] as string | Uint8Array;
  if (bytes === undefined && bytesResolver !== undefined) {
    try {
      bytes = bytesResolver(typedRef);
    } catch (error) {
      errors.push(`evidence bytes resolver threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (bytes === null || bytes === undefined) {
    errors.push(`evidence bytes unavailable for ${String(path)} (missing/unbound evidence)`);
    return { ok: false, errors, recomputedSha256: null, ref: typedRef };
  }
  if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) {
    errors.push("evidence bytes must be a string or Uint8Array");
    return { ok: false, errors, recomputedSha256: null, ref: typedRef };
  }
  if ((typeof bytes === "string" && bytes.length === 0) || (bytes instanceof Uint8Array && bytes.length === 0)) {
    errors.push("evidence bytes must be non-empty");
  }
  const recomputed = sha256Hex(bytes);
  if (typeof declaredSha === "string" && SHA256_HEX.test(declaredSha) && recomputed !== declaredSha) {
    errors.push(
      `evidence sha256 mismatch for ${String(path)}: declared ${declaredSha} recomputed ${recomputed}`,
    );
  }
  const ok = errors.length === 0;
  return { ok, errors, recomputedSha256: recomputed, ref: typedRef };
}

export const P110_UNMEASURED_TRACK_SPECS: readonly UnmeasuredTrackEntry[] = [
  {
    trackId: "rust_native_uncompiled",
    reason: "Native Rust cortexd is uncompiled and source-reviewed only; no binary, cargo build/test receipt or mixed-writer parity exists.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
  {
    trackId: "docker_unclaimed",
    reason: "Docker runtime is unclaimed; no container image build, run, healthcheck or deployment smoke receipt exists.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
  {
    trackId: "external_dataset_longmemeval",
    reason: "Licensed external datasets (LongMemEval-S 470+30, SciFact, NFCorpus) are not supplied; no external quality score is claimed.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
  {
    trackId: "pinned_reader_and_human_judge_calibration",
    reason: "Pinned reader/tokenizer and independent human judge calibration (>=30 passes/failures, TPR/TNR, order-swap gap) are absent locally.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
  {
    trackId: "third_party_host_utility",
    reason: "Real installed third-party host subprocess utility (opencode/claude/pi/hermes/openclaw) is unmeasured; mocks and version-only probes do not count.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
  {
    trackId: "full_30min_60k_352k_stress",
    reason: "Full 30-minute 1 event/s soak with 30s pause, 60k/160k five-start service sweep and dedicated 352,342 x 2,048 / 6 GiB stress hardware are unmeasured.",
    affectsGeneralPromotion: true,
    disposition: "explicitly_unmeasured",
    claim_scope: "none",
    blocks_general_promotion: true,
    status: "unmeasured",
  },
];

export function buildDefaultP110UnmeasuredTracks(): readonly UnmeasuredTrackEntry[] {
  return P110_UNMEASURED_TRACK_SPECS.map((entry) => ({ ...entry }));
}

export function buildDefaultP110RejectedTracks(): readonly RejectedTrackEntry[] {
  return P110_REJECTED_TRACK_IDS.map((trackId) => ({
    trackId,
    reason: `Explicitly rejected non-evidence claim: ${trackId}`,
    disposition: "rejected",
    claim_scope: "none",
    blocks_general_promotion: true,
  }));
}

function normalizeUnmeasured(entries: unknown, errors: string[]): UnmeasuredTrackEntry[] {
  if (!Array.isArray(entries)) {
    if (entries !== undefined) errors.push("unmeasuredTracks must be an array");
    return [...buildDefaultP110UnmeasuredTracks()];
  }
  const out: UnmeasuredTrackEntry[] = [];
  for (const raw of entries) {
    if (!isRec(raw)) { errors.push("malformed unmeasured track entry"); continue; }
    const trackId = raw["trackId"] ?? raw["track_id"] ?? raw["id"];
    if (typeof trackId !== "string" || trackId.trim().length === 0) {
      errors.push("unmeasured track entry missing trackId");
      continue;
    }
    const reason = typeof raw["reason"] === "string" ? raw["reason"] : "";
    if (reason.trim().length === 0) errors.push(`unmeasured track ${trackId} missing reason`);
    out.push({
      ...(raw as unknown as UnmeasuredTrackEntry),
      trackId,
      reason: reason.length > 0 ? reason : `Explicitly unmeasured track ${trackId}`,
      affectsGeneralPromotion: raw["affectsGeneralPromotion"] !== false,
      disposition: typeof raw["disposition"] === "string" ? raw["disposition"] : "explicitly_unmeasured",
      claim_scope: typeof raw["claim_scope"] === "string" ? raw["claim_scope"] : "none",
      blocks_general_promotion: true,
      status: typeof raw["status"] === "string" ? raw["status"] : "unmeasured",
    });
  }
  return out;
}

function normalizeRejected(entries: unknown, errors: string[]): RejectedTrackEntry[] {
  if (!Array.isArray(entries)) {
    if (entries !== undefined) errors.push("rejectedTracks must be an array");
    return [...buildDefaultP110RejectedTracks()];
  }
  const out: RejectedTrackEntry[] = [];
  for (const raw of entries) {
    if (!isRec(raw)) { errors.push("malformed rejected track entry"); continue; }
    const trackId = raw["trackId"] ?? raw["track_id"] ?? raw["id"];
    if (typeof trackId !== "string" || trackId.trim().length === 0) {
      errors.push("rejected track entry missing trackId");
      continue;
    }
    const reason = typeof raw["reason"] === "string" && raw["reason"].trim().length > 0
      ? raw["reason"]
      : `Explicitly rejected claim ${trackId}`;
    out.push({
      ...(raw as unknown as RejectedTrackEntry),
      trackId,
      reason,
      disposition: "rejected",
      claim_scope: "none",
      blocks_general_promotion: true,
    });
  }
  return out;
}

function promoteStateMeasured(state: PromoteInputState | undefined): boolean {
  if (typeof state === "string") return state === "measured";
  return isRec(state) && state["status"] === "measured" && Array.isArray(state["evidence"]) && state["evidence"].length > 0;
}

const COMMIT_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function validateTransportReceipt(
  raw: unknown,
  options: { expectedBaselineHead?: string } = {},
): { ok: boolean; errors: string[]; receipt: HandoffTransportReceipt | null } {
  const errors: string[] = [];
  if (!isRec(raw)) return { ok: false, errors: ["transport receipt missing"], receipt: null };
  const receipt = raw as unknown as HandoffTransportReceipt;
  if (receipt.schema !== undefined && receipt.schema !== P110_HANDOFF_BOUNDARY_SCHEMA) {
    errors.push("transport schema mismatch");
  }
  if (receipt.scope !== P110_LOCAL_UNCOMMITTED_SCOPE) {
    errors.push("transport scope must be local_uncommitted_only");
  }
  const headBefore = receipt.headBefore;
  const headAfter = receipt.headAfter;
  if (typeof headBefore !== "string" || !COMMIT_HEX.test(headBefore)) errors.push("transport headBefore must be 40/64 hex");
  if (typeof headAfter !== "string" || !COMMIT_HEX.test(headAfter)) errors.push("transport headAfter must be 40/64 hex");
  if (headBefore !== headAfter) errors.push("transport HEAD changed (headBefore != headAfter)");
  if (receipt.baselineHead !== undefined) {
    if (typeof receipt.baselineHead !== "string" || !COMMIT_HEX.test(receipt.baselineHead)) {
      errors.push("transport baselineHead malformed");
    } else if (receipt.baselineHead !== headAfter) {
      errors.push("transport baselineHead differs from unchanged HEAD");
    }
  }
  if (options.expectedBaselineHead !== undefined) {
    if (!COMMIT_HEX.test(options.expectedBaselineHead)) errors.push("expectedBaselineHead malformed");
    const baseline = receipt.baselineHead ?? options.expectedBaselineHead;
    if (baseline !== options.expectedBaselineHead) errors.push("transport baselineHead differs from expectedBaselineHead");
  }
  if (receipt.workingTreeUncommittedOnly !== true) errors.push("transport workingTreeUncommittedOnly must be true");
  for (const flag of ["committed", "pushed", "tagged", "released"] as const) {
    if (receipt[flag] !== false) errors.push(`transport ${flag} must be false`);
  }
  if (receipt.remoteRefsUnchanged !== true) errors.push("transport remoteRefsUnchanged must be true");
  const changed = receipt.changedPaths;
  if (!Array.isArray(changed) || changed.length === 0) {
    errors.push("transport changedPaths must be non-empty");
  } else {
    const seen = new Set<string>();
    for (const entry of changed) {
      if (typeof entry !== "string" || !safeRelativePath(entry)) {
        errors.push(`transport changedPath invalid: ${String(entry)}`);
      } else if (seen.has(entry)) {
        errors.push(`transport changedPath duplicate: ${entry}`);
      } else {
        seen.add(entry);
      }
    }
  }
  return { ok: errors.length === 0, errors, receipt };
}

export function verifyLocalUncommittedHead(
  input: unknown,
  options: { repoRoot?: string; expectedBaselineHead?: string } = {},
): HandoffLocalHeadResult {
  const errors: string[] = [];
  const rec = isRec(input) ? input : {};
  const candidate = rec["transport"] ?? rec["gitState"] ?? (rec["scope"] !== undefined ? rec : undefined);
  const receiptCheck = validateTransportReceipt(candidate, options);
  errors.push(...receiptCheck.errors);
  if (rec["transport"] !== undefined && rec["gitState"] !== undefined && canonicalJson(rec["transport"]) !== canonicalJson(rec["gitState"])) {
    errors.push("transport and gitState receipts disagree");
  }
  const receipt = receiptCheck.receipt;
  let source: "receipt" | "git" | "none" = receipt !== null ? "receipt" : "none";
  let baselineHead = receipt?.baselineHead ?? options.expectedBaselineHead ?? null;
  let headBefore = receipt?.headBefore ?? null;
  let headAfter = receipt?.headAfter ?? null;
  let changedPaths: string[] = Array.isArray(receipt?.changedPaths) ? [...receipt!.changedPaths] : [];
  let commitsAheadOfBaseline: number | null = null;
  const repoRoot = options.repoRoot ?? (typeof rec["repoRoot"] === "string" ? rec["repoRoot"] : undefined);
  if (repoRoot !== undefined && repoRoot.length > 0) {
    const git = (args: string[]): { ok: boolean; stdout: string; error: string | null } => {
      try {
        const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: 20_000 });
        if (result.error) return { ok: false, stdout: "", error: result.error.message };
        if (result.status !== 0) return { ok: false, stdout: "", error: String(result.stderr ?? "").trim() || `exit ${String(result.status)}` };
        return { ok: true, stdout: String(result.stdout ?? ""), error: null };
      } catch (error) {
        return { ok: false, stdout: "", error: error instanceof Error ? error.message : String(error) };
      }
    };
    const headRes = git(["rev-parse", "HEAD"]);
    if (!headRes.ok) {
      errors.push(`git HEAD unavailable: ${String(headRes.error)}`);
    } else {
      const actualHead = headRes.stdout.trim();
      source = "git";
      headAfter = actualHead;
      headBefore = actualHead;
      const baseline = receipt?.baselineHead ?? options.expectedBaselineHead ?? receipt?.headAfter ?? actualHead;
      baselineHead = baseline ?? null;
      if (COMMIT_HEX.test(actualHead)) {
        if (receipt !== null && actualHead !== receipt.headAfter) errors.push("git HEAD differs from transport headAfter");
        if (!COMMIT_HEX.test(baseline)) {
          errors.push("git baseline head malformed");
        } else {
          const countRes = git(["rev-list", "--count", `${baseline}..HEAD`]);
          if (!countRes.ok) {
            errors.push(`git rev-list baseline unavailable: ${String(countRes.error)}`);
          } else {
            commitsAheadOfBaseline = Number(countRes.stdout.trim());
            if (commitsAheadOfBaseline !== 0) errors.push(`git HEAD is ${commitsAheadOfBaseline} commits ahead of baseline (committed delta)`);
            if (actualHead !== baseline) errors.push("git HEAD changed relative to baseline (local-uncommitted-only violation)");
          }
        }
      } else {
        errors.push("git HEAD is not a commit hex");
      }
      const statusRes = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (!statusRes.ok) {
        errors.push(`git status unavailable: ${String(statusRes.error)}`);
      } else {
        const actualPaths: string[] = [];
        for (const entry of statusRes.stdout.split("\0")) {
          if (entry.length < 4) continue;
          const pathPart = entry.slice(3);
          if (pathPart.length > 0) actualPaths.push(pathPart.replace(/\\/gu, "/"));
        }
        if (actualPaths.length === 0) errors.push("git working tree has no uncommitted changed paths");
        if (receipt !== null) {
          for (const declared of receipt.changedPaths ?? []) {
            if (!actualPaths.includes(declared)) {
              errors.push(`transport changedPath ${String(declared)} not present in git status`);
            }
          }
        } else {
          changedPaths = actualPaths.sort();
        }
      }
    }
  }
  if (receipt === null && repoRoot === undefined) errors.push("transport receipt missing and no repoRoot for git verification");
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    source,
    baselineHead,
    headBefore,
    headAfter,
    changedPaths,
    commitsAheadOfBaseline,
  };
}

export function verifyProtectedFileManifest(
  manifest: unknown,
  options: {
    frozenTreeDigest?: string;
    repoRoot?: string;
    protectedRootDir?: string;
    protectedBytes?: Readonly<Record<string, string | Uint8Array>>;
    readProtected?: (path: string) => string | Uint8Array | null | undefined;
    changedPaths?: readonly string[];
    requireBytes?: boolean;
  } = {},
): { ok: boolean; errors: string[]; checked: number; records: ProtectedFileRecord[] } {
  const errors: string[] = [];
  const records: ProtectedFileRecord[] = [];
  if (!Array.isArray(manifest) || manifest.length === 0) {
    return { ok: false, errors: ["protected manifest must be a non-empty array"], checked: 0, records };
  }
  const seen = new Set<string>();
  for (let i = 0; i < manifest.length; i += 1) {
    const raw: unknown = manifest[i];
    if (!isRec(raw)) {
      errors.push(`protectedFiles[${i}] malformed`);
      continue;
    }
    const path = raw["path"];
    const before = raw["beforeSha256"];
    const after = raw["afterSha256"];
    if (typeof path !== "string" || !safeRelativePath(path)) {
      errors.push(`protectedFiles[${i}].path invalid`);
      continue;
    }
    if (seen.has(path)) {
      errors.push(`duplicate protected path ${path}`);
      continue;
    }
    seen.add(path);
    if (typeof before !== "string" || !SHA256_HEX.test(before)) errors.push(`protected ${path}: beforeSha256 invalid`);
    if (typeof after !== "string" || !SHA256_HEX.test(after)) errors.push(`protected ${path}: afterSha256 invalid`);
    if (before !== after) errors.push(`protected ${path}: modified (beforeSha256 != afterSha256)`);
    if (raw["touched"] === true) errors.push(`protected ${path}: touched=true`);
    if (raw["touched"] !== undefined && raw["touched"] !== false) errors.push(`protected ${path}: touched must be false when present`);
    records.push({ path, beforeSha256: String(before ?? ""), afterSha256: String(after ?? ""), ...(raw["touched"] === false ? { touched: false } : {}) });
  }
  const requiredBase = ["package.json", "tsconfig.base.json", "bun.lock"];
  for (const required of requiredBase) {
    if (!seen.has(required)) errors.push(`missing required protected path ${required}`);
  }
  const coreTs = records.filter((entry) => /^packages\/core\/src\/(?:.*\/)?[^/]+\.ts$/u.test(entry.path) && !entry.path.endsWith(".d.ts") && !entry.path.split("/").includes("internal"));
  if (coreTs.length !== P110_CORE_PUBLIC_DECLARATION_COUNT) {
    errors.push(`protected manifest must cover exactly ${P110_CORE_PUBLIC_DECLARATION_COUNT} public packages/core/src .ts files, got ${coreTs.length}`);
  }
  if (options.repoRoot !== undefined) {
    const coreDir = join(options.repoRoot, "packages", "core", "src");
    if (!existsSync(coreDir)) {
      errors.push("protected repoRoot missing packages/core/src");
    } else {
      const actual: string[] = [];
      const walk = (dir: string, rel: string): void => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          errors.push(`protected repo scan failed at ${rel || "."}`);
          return;
        }
        for (const entry of entries) {
          const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (entry.name === "internal") continue;
            walk(join(dir, entry.name), childRel);
          } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
            actual.push(`packages/core/src/${childRel}`);
          }
        }
      };
      walk(coreDir, "");
      if (actual.length !== P110_CORE_PUBLIC_DECLARATION_COUNT) {
        errors.push(`repoRoot public packages/core/src .ts count ${actual.length} != ${P110_CORE_PUBLIC_DECLARATION_COUNT}`);
      }
      for (const path of actual.sort()) {
        if (!seen.has(path)) errors.push(`protected manifest missing public file ${path}`);
      }
      for (const entry of seen) {
        if (entry.startsWith("packages/core/src/") && !actual.includes(entry)) {
          errors.push(`protected manifest contains non-public/unknown core file ${entry}`);
        }
      }
    }
  }
  const bytesFor = (path: string): string | Uint8Array | null | undefined => {
    if (options.protectedBytes !== undefined && Object.prototype.hasOwnProperty.call(options.protectedBytes, path)) {
      return options.protectedBytes[path];
    }
    if (options.readProtected !== undefined) return options.readProtected(path);
    const root = options.protectedRootDir ?? options.repoRoot;
    if (root !== undefined) {
      try {
        const rootReal = realpathSync(root);
        const full = join(rootReal, path);
        if (!existsSync(full)) return null;
        const real = realpathSync(full);
        const rel = relative(rootReal, real);
        if (rel.startsWith("..") || isAbsolute(rel)) return null;
        return readFileSync(full);
      } catch {
        return null;
      }
    }
    return undefined;
  };
  for (const record of records) {
    const bytes = bytesFor(record.path);
    if (bytes === null || bytes === undefined) {
      if (options.requireBytes === true || options.repoRoot !== undefined || options.protectedRootDir !== undefined || options.readProtected !== undefined || options.protectedBytes !== undefined) {
        errors.push(`protected_bytes_unavailable: ${record.path}`);
      }
      continue;
    }
    const actual = sha256Hex(bytes);
    if (actual !== record.beforeSha256 || actual !== record.afterSha256) {
      errors.push(`protected ${record.path}: on-disk sha256 ${actual} differs from declared before/after`);
    }
  }
  for (const changed of options.changedPaths ?? []) {
    for (const record of records) {
      if (changed === record.path || changed.startsWith(`${record.path}/`) || record.path.startsWith(`${changed}/`)) {
        errors.push(`protected_file_touched:${record.path}`);
      }
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], checked: records.length, records };
}

export function sealArtifactScan(input: {
  scannedRoots: readonly string[];
  forbiddenArtifacts: readonly string[];
  tempArtifacts: readonly string[];
}): ForbiddenArtifactScanReceipt {
  const body = {
    schema: P110_ARTIFACT_SCAN_SCHEMA,
    scanned: true as const,
    ok: true as const,
    scannedRoots: [...input.scannedRoots],
    forbiddenArtifacts: [...input.forbiddenArtifacts],
    tempArtifacts: [...input.tempArtifacts],
  };
  return { ...body, scanDigest: sha256Hex(canonicalJson(body)) };
}

export function verifyForbiddenArtifactScan(
  receipt: unknown,
  options: { repoRoot?: string } = {},
): { ok: boolean; errors: string[]; scannedRoots: string[]; forbiddenArtifacts: string[]; tempArtifacts: string[] } {
  const errors: string[] = [];
  if (!isRec(receipt)) {
    return { ok: false, errors: ["artifact scan receipt missing"], scannedRoots: [], forbiddenArtifacts: [], tempArtifacts: [] };
  }
  if (receipt["schema"] !== P110_ARTIFACT_SCAN_SCHEMA) errors.push("artifact scan schema mismatch");
  if (receipt["scanned"] !== true) errors.push("artifact scan scanned must be true");
  if (receipt["ok"] !== true) errors.push("artifact scan ok must be true");
  const roots = Array.isArray(receipt["scannedRoots"]) ? (receipt["scannedRoots"] as unknown[]) : [];
  if (roots.length === 0) errors.push("artifact scan scannedRoots must be non-empty");
  for (const root of roots) {
    if (typeof root !== "string" || (root !== "." && !safeRelativePath(root))) errors.push(`artifact scan root invalid: ${String(root)}`);
  }
  const forbidden = Array.isArray(receipt["forbiddenArtifacts"]) ? (receipt["forbiddenArtifacts"] as unknown[]) : null;
  const temp = Array.isArray(receipt["tempArtifacts"]) ? (receipt["tempArtifacts"] as unknown[]) : null;
  if (forbidden === null || forbidden.length !== 0) errors.push("artifact scan forbiddenArtifacts must be empty array");
  if (temp === null || temp.length !== 0) errors.push("artifact scan tempArtifacts must be empty array");
  for (const listed of [...(forbidden ?? []), ...(temp ?? [])]) {
    if (typeof listed !== "string") continue;
    if (listed.includes("tmp") || listed.includes(".tmp") || listed.includes("node_modules") || listed.includes(".env") || listed.includes(".git") || listed.includes("dist/") || listed.includes("coverage/") || listed.includes("swap") || listed.includes("backup") || listed.endsWith(".pyc")) {
      errors.push(`artifact scan listed forbidden/temp artifact ${listed}`);
    }
  }
  const declaredDigest = receipt["scanDigest"];
  const base: Record<string, unknown> = { ...receipt };
  delete base["scanDigest"];
  const computedDigest = sha256Hex(canonicalJson(base));
  if (typeof declaredDigest !== "string" || declaredDigest !== computedDigest) {
    errors.push("artifact scan scanDigest mismatch");
  }
  if (options.repoRoot !== undefined) {
    const walkCheck = (dir: string, rel: string): void => {
      if (!existsSync(dir)) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        errors.push(`artifact scan walk failed at ${rel || "."}`);
        return;
      }
      for (const entry of entries) {
        const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
        const lowered = childRel.toLowerCase();
        if (
          lowered.includes("tmp") || lowered.includes("node_modules") || lowered.includes(".env") ||
          lowered.includes(".git") || lowered.includes("coverage/") || lowered.includes("swap") ||
          lowered.includes("backup") || lowered.endsWith(".pyc") || lowered.endsWith(".pyo")
        ) {
          errors.push(`artifact scan found forbidden/temp path ${childRel}`);
        }
        if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== "node_modules" && entry.name !== ".git") {
          walkCheck(join(dir, entry.name), childRel);
        }
      }
    };
    for (const root of roots) {
      if (typeof root !== "string") continue;
      const dir = root === "." ? options.repoRoot : join(options.repoRoot, root);
      if (existsSync(dir)) walkCheck(dir, root === "." ? "" : root);
    }
  }
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    scannedRoots: roots.filter((entry): entry is string => typeof entry === "string"),
    forbiddenArtifacts: (forbidden ?? []).filter((entry): entry is string => typeof entry === "string"),
    tempArtifacts: (temp ?? []).filter((entry): entry is string => typeof entry === "string"),
  };
}

export function verifyDigestBoundReceipt(
  value: unknown,
  frozenTreeDigest: string,
  resolver?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined,
): { ok: boolean; errors: string[]; receipt: unknown; ref: EvidenceDigestRef | null } {
  const errors: string[] = [];
  if (!isRec(value)) return { ok: false, errors: ["digest-bound receipt wrapper missing"], receipt: null, ref: null };
  const path = value["path"];
  const declaredSha = value["sha256"];
  const treeDigest = value["treeDigest"];
  const receipt = value["receipt"];
  if (typeof path !== "string" || !safeRelativePath(path)) errors.push("digest-bound receipt path invalid");
  if (typeof declaredSha !== "string" || !SHA256_HEX.test(declaredSha)) errors.push("digest-bound receipt sha256 invalid");
  if (typeof treeDigest !== "string" || !SHA256_HEX.test(treeDigest) || treeDigest !== frozenTreeDigest) {
    errors.push("digest-bound receipt treeDigest mismatch");
  }
  if (receipt === undefined) errors.push("digest-bound receipt payload missing");
  let bytes: string | Uint8Array | null | undefined;
  if (value["bytes"] !== undefined) bytes = value["bytes"] as string | Uint8Array;
  if (bytes === undefined && resolver !== undefined && typeof path === "string") {
    try {
      bytes = resolver({ path, sha256: String(declaredSha), treeDigest: String(treeDigest), kind: "receipt" });
    } catch (error) {
      errors.push(`digest-bound receipt resolver threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (bytes === null || bytes === undefined) {
    errors.push("digest-bound receipt bytes unavailable");
    return { ok: false, errors: [...new Set(errors)], receipt, ref: null };
  }
  if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) {
    errors.push("digest-bound receipt bytes invalid type");
    return { ok: false, errors: [...new Set(errors)], receipt, ref: null };
  }
  const recomputed = sha256Hex(bytes);
  if (typeof declaredSha === "string" && recomputed !== declaredSha) {
    errors.push("digest-bound receipt sha256 mismatch");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes));
  } catch (error) {
    errors.push(`digest-bound receipt bytes not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed !== undefined && canonicalJson(parsed) !== canonicalJson(receipt)) {
    errors.push("digest-bound receipt payload differs from digest-bound bytes");
  }
  const ref: EvidenceDigestRef = {
    path: typeof path === "string" ? path : "",
    sha256: typeof declaredSha === "string" ? declaredSha : "",
    treeDigest: typeof treeDigest === "string" ? treeDigest : "",
    kind: "receipt",
  };
  return { ok: errors.length === 0, errors: [...new Set(errors)], receipt, ref };
}

export function verifyP113ReceiptForHandoff(
  value: unknown,
  options: {
    frozenTreeDigest?: string;
    resolver?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
    requireDigestBinding?: boolean;
  } = {},
): { ok: boolean; valid: boolean; reasons: string[]; decision: string | null; admit: boolean; bindingOk: boolean } {
  const reasons: string[] = [];
  let receipt: unknown = value;
  let bindingOk = true;
  if (isRec(value) && ("path" in value || "sha256" in value) && ("receipt" in value)) {
    const bound = verifyDigestBoundReceipt(value, options.frozenTreeDigest ?? "", options.resolver);
    bindingOk = bound.ok;
    reasons.push(...bound.errors);
    receipt = bound.receipt;
  } else if (options.requireDigestBinding === true) {
    bindingOk = false;
    reasons.push("p113 receipt must be wrapped in a digest-bound receipt");
  }
  if (!isRec(receipt)) {
    reasons.push("p113 receipt missing or malformed");
    return { ok: false, valid: false, reasons: [...new Set(reasons)], decision: null, admit: false, bindingOk };
  }
  const rec = receipt as Record<string, unknown>;
  const verified = verifyP113EquivalenceReceipt(receipt);
  if (!verified.ok || !verified.valid) reasons.push(...verified.reasons.map((reason) => `p113_verifier: ${reason}`));
  if (rec["schema"] !== P113_EQUIVALENCE_SCHEMA) reasons.push("p113 schema mismatch");
  if (rec["parentSeal"] !== P113_PARENT_SEAL) reasons.push(`p113 parentSeal must equal ${P113_PARENT_SEAL}`);
  if (rec["parentCommit"] !== P113_PARENT_COMMIT) reasons.push("p113 parentCommit mismatch");
  if (rec["admit"] !== true) reasons.push("p113 admit must be true (reject retain_parent)");
  if (rec["decision"] !== "accept_candidate") reasons.push("p113 decision must be accept_candidate (reject retain_parent)");
  if (!Array.isArray(rec["reasons"]) || (rec["reasons"] as unknown[]).length > 0) reasons.push("p113 top-level reasons must be empty");
  const gatesRaw = rec["gates"];
  const gateMap = new Map<string, Record<string, unknown>>();
  if (isRec(gatesRaw)) {
    for (const [id, gate] of Object.entries(gatesRaw)) if (isRec(gate)) gateMap.set(id, gate);
  } else if (Array.isArray(gatesRaw)) {
    for (const gate of gatesRaw) {
      if (!isRec(gate)) continue;
      const id = String(gate["id"] ?? gate["gate"] ?? "");
      if (id.length > 0) gateMap.set(id, gate);
    }
  }
  for (const gateId of P113_GATE_IDS) {
    const gate = gateMap.get(gateId);
    if (!gate) {
      reasons.push(`p113 missing gate ${gateId}`);
      continue;
    }
    if (gate["status"] !== "pass" || gate["ok"] !== true || gate["passed"] !== true) {
      reasons.push(`p113 gate ${gateId} must be explicit status=pass ok/passed=true`);
    }
    if (!Array.isArray(gate["reasons"]) || (gate["reasons"] as unknown[]).length > 0) {
      reasons.push(`p113 gate ${gateId} reasons must be empty`);
    }
    if (!isRec(gate["evidence"]) || Object.keys(gate["evidence"] as Record<string, unknown>).length === 0) {
      reasons.push(`p113 gate ${gateId} evidence must be non-empty object`);
    }
  }
  const calibration = isRec(rec["calibration"]) ? (rec["calibration"] as Record<string, unknown>) : undefined;
  const aaCalibration = isRec(rec["aaCalibration"]) ? (rec["aaCalibration"] as Record<string, unknown>) : undefined;
  for (const [label, cal] of [["calibration", calibration], ["aaCalibration", aaCalibration]] as const) {
    if (!cal) {
      reasons.push(`p113 ${label} missing`);
      continue;
    }
    if (cal["kind"] !== "A/A" || cal["status"] !== "pass" || cal["ok"] !== true || cal["passed"] !== true) {
      reasons.push(`p113 ${label} must be A/A pass ok/passed=true`);
    }
    if (typeof cal["clusters"] !== "number" || cal["clusters"] < 40) {
      reasons.push(`p113 ${label} clusters must be >= 40`);
    }
  }
  if (calibration && aaCalibration && canonicalJson(calibration) !== canonicalJson(aaCalibration)) {
    reasons.push("p113 calibration and aaCalibration disagree");
  }
  const bootstrap = isRec(rec["bootstrap"]) ? (rec["bootstrap"] as Record<string, unknown>) : undefined;
  if (bootstrap) {
    if (bootstrap["seed"] !== 42) reasons.push("p113 bootstrap seed must be 42");
    if (typeof bootstrap["draws"] !== "number" || bootstrap["draws"] < 10000) reasons.push("p113 bootstrap draws must be >= 10000");
    if (bootstrap["valid"] !== true) reasons.push("p113 bootstrap valid must be true");
    if (typeof bootstrap["clusters"] === "number" && bootstrap["clusters"] < 40) reasons.push("p113 bootstrap clusters must be >= 40");
    if (typeof bootstrap["warmUpper95"] === "number" && bootstrap["warmUpper95"] > 1.02 + 1e-9) reasons.push("p113 bootstrap warmUpper95 exceeds 1.02");
    if (typeof bootstrap["coldUpper95"] === "number" && bootstrap["coldUpper95"] > 1.05 + 1e-9) reasons.push("p113 bootstrap coldUpper95 exceeds 1.05");
    if (typeof bootstrap["rssUpper95"] === "number" && bootstrap["rssUpper95"] > 1.05 + 1e-9) reasons.push("p113 bootstrap rssUpper95 exceeds 1.05");
  } else {
    reasons.push("p113 bootstrap missing");
  }
  const requestsMeasured =
    typeof rec["requestsMeasured"] === "number" ? rec["requestsMeasured"]
      : typeof bootstrap?.["requestsMeasured"] === "number" ? bootstrap["requestsMeasured"]
        : undefined;
  if (requestsMeasured !== undefined && requestsMeasured < 100) reasons.push("p113 requestsMeasured must be >= 100");
  const timeouts = typeof rec["timeouts"] === "number" ? rec["timeouts"] : typeof bootstrap?.["timeouts"] === "number" ? bootstrap["timeouts"] : undefined;
  if (timeouts !== undefined && timeouts !== 0) reasons.push("p113 timeouts must be 0");
  const lineReduction = isRec(rec["lineReduction"]) ? (rec["lineReduction"] as Record<string, unknown>) : undefined;
  if (!lineReduction || lineReduction["ok"] !== true) {
    reasons.push("p113 lineReduction.ok must be true");
  } else {
    const beforeLines = typeof lineReduction["beforeLines"] === "number" ? lineReduction["beforeLines"] : Number.NaN;
    const afterLines = typeof lineReduction["afterLines"] === "number" ? lineReduction["afterLines"] : Number.NaN;
    const removed = typeof lineReduction["removedLines"] === "number" ? lineReduction["removedLines"] : Number.NaN;
    const minimum = typeof lineReduction["minimumReductionLines"] === "number" ? lineReduction["minimumReductionLines"] : 1;
    if (!(beforeLines > afterLines) || !(removed >= minimum) || !(minimum >= 1)) {
      reasons.push("p113 lineReduction anchored before>after/removed>=minimum proof failed");
    }
    if (typeof lineReduction["file"] === "string" && !String(lineReduction["file"]).includes("engine.ts")) {
      reasons.push("p113 lineReduction file must be engine.ts");
    }
  }
  const multi = isRec(rec["multiSeamRehearsal"]) ? (rec["multiSeamRehearsal"] as Record<string, unknown>) : undefined;
  const rehearsals = Array.isArray(rec["rehearsals"])
    ? (rec["rehearsals"] as unknown[])
    : Array.isArray(multi?.["seams"]) ? (multi!["seams"] as unknown[]) : [];
  if (rehearsals.length < 6) reasons.push("p113 requires six one-file internal seam rehearsals");
  const seamFiles = new Set<string>();
  for (const rehearsal of rehearsals) {
    if (!isRec(rehearsal)) continue;
    const edited = Array.isArray(rehearsal["editedFiles"])
      ? (rehearsal["editedFiles"] as unknown[])
      : Array.isArray(rehearsal["files"]) ? (rehearsal["files"] as unknown[])
        : typeof rehearsal["file"] === "string" ? [rehearsal["file"]] : [];
    if (edited.length === 1 && typeof edited[0] === "string") seamFiles.add(edited[0]);
    if (Array.isArray(rehearsal["consumerEditedFiles"]) && (rehearsal["consumerEditedFiles"] as unknown[]).length > 0) {
      reasons.push("p113 rehearsal edited consumer files");
    }
    if (rehearsal["typecheckOk"] !== true || rehearsal["consumerTestsOk"] !== true) {
      reasons.push("p113 rehearsal typecheck/consumer tests must pass");
    }
  }
  if (seamFiles.size < 6) reasons.push(`p113 rehearsals cover ${seamFiles.size} internal seam files, expected 6`);
  const unique = [...new Set(reasons)];
  const ok = unique.length === 0;
  return {
    ok,
    valid: ok,
    reasons: unique,
    decision: typeof rec["decision"] === "string" ? rec["decision"] : null,
    admit: rec["admit"] === true,
    bindingOk,
  };
}
export const verifyP113ParityReceipt = verifyP113ReceiptForHandoff;

export function verifyApiContractParityReceipt(
  value: unknown,
  options: {
    frozenTreeDigest?: string;
    resolver?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
    requireDigestBinding?: boolean;
  } = {},
): {
  ok: boolean;
  valid: boolean;
  reasons: string[];
  parentDeclarationCount: number | null;
  candidateDeclarationCount: number | null;
  emptyDeclarationDiff: boolean;
  workDirRemoved: boolean;
} {
  const reasons: string[] = [];
  let receipt: unknown = value;
  if (isRec(value) && ("path" in value || "sha256" in value) && ("receipt" in value)) {
    const bound = verifyDigestBoundReceipt(value, options.frozenTreeDigest ?? "", options.resolver);
    reasons.push(...bound.errors);
    receipt = bound.receipt;
  } else if (options.requireDigestBinding === true) {
    reasons.push("api contract receipt must be wrapped in a digest-bound receipt");
  }
  if (!isRec(receipt)) {
    return { ok: false, valid: false, reasons: [...new Set([...reasons, "api contract parity receipt missing"])], parentDeclarationCount: null, candidateDeclarationCount: null, emptyDeclarationDiff: false, workDirRemoved: false };
  }
  const rec = receipt as Record<string, unknown>;
  if (rec["schema"] !== P109_API_CONTRACT_SCHEMA) reasons.push("api contract schema mismatch");
  if (rec["passed"] !== true) reasons.push("api contract passed must be true");
  if (rec["emptyDeclarationDiff"] !== true) reasons.push("api contract emptyDeclarationDiff must be true");
  const diff = isRec(rec["declarationDiff"]) ? (rec["declarationDiff"] as Record<string, unknown>) : undefined;
  if (!diff || diff["empty"] !== true) reasons.push("api contract declarationDiff.empty must be true");
  for (const key of ["added", "removed", "changed", "entries"] as const) {
    if (diff && (!Array.isArray(diff[key]) || (diff[key] as unknown[]).length > 0)) {
      reasons.push(`api contract declarationDiff.${key} must be empty`);
    }
  }
  if (rec["runtimeKeysMatch"] !== true) reasons.push("api contract runtimeKeysMatch must be true");
  const delta = isRec(rec["runtimeKeyDelta"]) ? (rec["runtimeKeyDelta"] as Record<string, unknown>) : undefined;
  if (!delta || (Array.isArray(delta["added"]) && (delta["added"] as unknown[]).length > 0) || (Array.isArray(delta["removed"]) && (delta["removed"] as unknown[]).length > 0)) {
    reasons.push("api contract runtimeKeyDelta must be {added:[],removed:[]}");
  }
  if (rec["consumerTypecheckPassed"] !== true) reasons.push("api contract consumerTypecheckPassed must be true");
  if (rec["workDirRemoved"] !== true) reasons.push("api contract workDirRemoved must be true");
  if (!Array.isArray(rec["reasons"]) || (rec["reasons"] as unknown[]).length > 0) reasons.push("api contract reasons must be empty");
  const parentCount = typeof rec["parentDeclarationCount"] === "number" ? rec["parentDeclarationCount"] : null;
  const candidateCount = typeof rec["candidateDeclarationCount"] === "number" ? rec["candidateDeclarationCount"] : null;
  if (parentCount !== P110_CORE_PUBLIC_DECLARATION_COUNT || candidateCount !== P110_CORE_PUBLIC_DECLARATION_COUNT || parentCount !== candidateCount) {
    reasons.push(`api contract parent/candidate declaration counts must be 223/223 (got ${String(parentCount)}/${String(candidateCount)})`);
  }
  const serialized = canonicalJson({ declarationDiff: diff ?? null, reasons: rec["reasons"] ?? null });
  if (/internal\//iu.test(serialized)) reasons.push("api contract declaration diff leaks internal declaration paths");
  const paths = Array.isArray(rec["declarationPaths"])
    ? (rec["declarationPaths"] as unknown[])
    : Array.isArray(rec["publicDeclarationPaths"]) ? (rec["publicDeclarationPaths"] as unknown[]) : null;
  if (paths !== null) {
    const unique = new Set<string>();
    for (const entry of paths) {
      if (typeof entry !== "string" || !safeRelativePath(entry) || !entry.endsWith(".d.ts") || entry.split("/").includes("internal")) {
        reasons.push(`api contract declaration path invalid/leaks internal: ${String(entry)}`);
      } else {
        unique.add(entry);
      }
    }
    if (unique.size !== P110_CORE_PUBLIC_DECLARATION_COUNT) reasons.push(`api contract declarationPaths must list 223 unique .d.ts files, got ${unique.size}`);
  }
  const unique = [...new Set(reasons)];
  return {
    ok: unique.length === 0,
    valid: unique.length === 0,
    reasons: unique,
    parentDeclarationCount: parentCount,
    candidateDeclarationCount: candidateCount,
    emptyDeclarationDiff: rec["emptyDeclarationDiff"] === true && diff?.["empty"] === true,
    workDirRemoved: rec["workDirRemoved"] === true,
  };
}

export function sealSuiteBreakdownReceipt(
  receiptWithoutDigest: Omit<SuiteBreakdownReceipt, "receiptDigest"> | Record<string, unknown>,
): SuiteBreakdownReceipt {
  const body = { ...(receiptWithoutDigest as Record<string, unknown>) };
  delete body["receiptDigest"];
  return { ...(body as unknown as Omit<SuiteBreakdownReceipt, "receiptDigest">), receiptDigest: sha256Hex(canonicalJson(body)) };
}

export function deriveSuiteBreakdownReceipt(
  trackId: string,
  outcome: {
    status: "accepted" | "rejected" | "unmeasured";
    observationId?: string;
    evidence: readonly EvidenceDigestRef[];
    report?: unknown;
    reasons?: readonly string[];
  },
  frozenTreeDigest: string,
): SuiteBreakdownReceipt {
  const checks: Array<{ id: string; passed: boolean }> = [];
  const report = outcome.report;
  if (isRec(report)) {
    const rawChecks = Array.isArray(report["checks"]) ? report["checks"] : Array.isArray(report["results"]) ? report["results"] : [];
    for (let i = 0; i < rawChecks.length; i += 1) {
      const entry = rawChecks[i];
      if (!isRec(entry)) continue;
      const id = String(entry["id"] ?? entry["name"] ?? `check-${i}`);
      const passed = entry["passed"] === true || entry["ok"] === true;
      checks.push({ id, passed });
    }
  }
  const total = checks.length > 0 ? checks.length : 1;
  const failed = checks.length > 0 ? checks.filter((entry) => !entry.passed).length : outcome.status === "rejected" ? 1 : 0;
  const skipped = 0;
  const passed = total - failed - skipped;
  const reasons = [...new Set(outcome.reasons ?? [])];
  const status = outcome.status;
  return sealSuiteBreakdownReceipt({
    schema: P110_SUITE_BREAKDOWN_SCHEMA,
    suiteId: trackId,
    trackId,
    treeDigest: frozenTreeDigest,
    status,
    ok: status === "accepted",
    passed: status === "accepted",
    counts: { total, passed, failed, skipped },
    ...(outcome.observationId !== undefined ? { observationId: outcome.observationId } : {}),
    evidence: outcome.evidence,
    reasons: status === "accepted" ? reasons : reasons.length > 0 ? reasons : [`${status}: ${trackId}`],
    ...(checks.length > 0 ? { checks } : {}),
  });
}

export function verifySuiteBreakdownReceipts(
  receipts: unknown,
  context: {
    frozenTreeDigest: string;
    requiredSuites: readonly string[];
    acceptedTracks?: readonly { trackId: string; observationIds: string[]; evidence: readonly EvidenceDigestRef[] }[];
    resolver?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
    legacyDerive?: boolean;
  },
): { ok: boolean; errors: string[]; receipts: SuiteBreakdownReceipt[]; missingSuites: string[] } {
  const errors: string[] = [];
  const valid: SuiteBreakdownReceipt[] = [];
  const missing = new Set<string>(context.requiredSuites);
  if (Array.isArray(receipts)) {
    for (let i = 0; i < receipts.length; i += 1) {
      const raw = receipts[i];
      if (!isRec(raw)) {
        errors.push(`breakdown receipt[${i}] malformed`);
        continue;
      }
      const rec = raw as Record<string, unknown>;
      if (rec["schema"] !== P110_SUITE_BREAKDOWN_SCHEMA) errors.push(`breakdown receipt[${i}] schema mismatch`);
      const trackId = rec["trackId"];
      const suiteId = rec["suiteId"];
      if (typeof trackId !== "string" || !context.requiredSuites.includes(trackId)) {
        errors.push(`breakdown receipt[${i}] unknown trackId ${String(trackId)}`);
      } else {
        if (missing.has(trackId)) missing.delete(trackId);
        else errors.push(`duplicate breakdown receipt for ${trackId}`);
      }
      if (typeof suiteId !== "string" || suiteId !== trackId) errors.push(`breakdown receipt[${i}] suiteId/trackId mismatch`);
      if (rec["treeDigest"] !== context.frozenTreeDigest) errors.push(`breakdown receipt ${String(trackId)} treeDigest mismatch`);
      const status = rec["status"];
      if (status !== "accepted" && status !== "rejected" && status !== "unmeasured") {
        errors.push(`breakdown receipt ${String(trackId)} invalid status ${String(status)}`);
      }
      const counts = isRec(rec["counts"]) ? (rec["counts"] as Record<string, unknown>) : undefined;
      if (!counts) errors.push(`breakdown receipt ${String(trackId)} counts missing`);
      else {
        for (const key of ["total", "passed", "failed", "skipped"] as const) {
          if (typeof counts[key] !== "number" || !Number.isInteger(counts[key]) || (counts[key] as number) < 0) {
            errors.push(`breakdown receipt ${String(trackId)} counts.${key} invalid`);
          }
        }
        if (typeof counts["total"] === "number" && (counts["total"] as number) < 1) errors.push(`breakdown receipt ${String(trackId)} counts.total must be >= 1`);
        if (
          typeof counts["passed"] === "number" && typeof counts["failed"] === "number" &&
          typeof counts["skipped"] === "number" && typeof counts["total"] === "number" &&
          (counts["passed"] as number) + (counts["failed"] as number) + (counts["skipped"] as number) !== counts["total"]
        ) {
          errors.push(`breakdown receipt ${String(trackId)} counts do not sum to total`);
        }
      }
      if (status === "accepted") {
        if (rec["ok"] !== true || rec["passed"] !== true) errors.push(`breakdown receipt ${String(trackId)} accepted requires ok/passed true`);
        if (counts && (counts["failed"] as number) !== 0) errors.push(`breakdown receipt ${String(trackId)} accepted cannot have failed checks`);
        if (!Array.isArray(rec["evidence"]) || (rec["evidence"] as unknown[]).length === 0) errors.push(`breakdown receipt ${String(trackId)} accepted requires evidence`);
        if (typeof rec["observationId"] !== "string" || (rec["observationId"] as string).trim().length === 0) {
          errors.push(`breakdown receipt ${String(trackId)} accepted requires observationId`);
        }
        const acceptedTrack = context.acceptedTracks?.find((entry) => entry.trackId === trackId);
        if (context.acceptedTracks && acceptedTrack) {
          if (!acceptedTrack.observationIds.includes(String(rec["observationId"]))) {
            errors.push(`breakdown receipt ${String(trackId)} observationId not matched to accepted track`);
          }
          if (canonicalJson(acceptedTrack.evidence) !== canonicalJson(rec["evidence"])) {
            errors.push(`breakdown receipt ${String(trackId)} evidence not matched to accepted track`);
          }
        }
      } else {
        if (!Array.isArray(rec["reasons"]) || (rec["reasons"] as unknown[]).length === 0) {
          errors.push(`breakdown receipt ${String(trackId)} ${String(status)} requires non-empty reasons`);
        }
      }
      if (Array.isArray(rec["checks"])) {
        for (const check of rec["checks"] as unknown[]) {
          if (!isRec(check) || typeof check["id"] !== "string" || check["id"].trim().length === 0 || typeof check["passed"] !== "boolean") {
            errors.push(`breakdown receipt ${String(trackId)} malformed check`);
          }
        }
      }
      const digest = rec["receiptDigest"];
      const base: Record<string, unknown> = { ...rec };
      delete base["receiptDigest"];
      if (typeof digest !== "string" || digest !== sha256Hex(canonicalJson(base))) {
        errors.push(`breakdown receipt ${String(trackId)} receiptDigest mismatch`);
      }
      if (Array.isArray(rec["evidence"])) {
        for (const ref of rec["evidence"] as unknown[]) {
          const bound = verifyEvidenceRef(ref, context.frozenTreeDigest, context.resolver);
          if (!bound.ok) errors.push(`breakdown receipt ${String(trackId)} evidence invalid: ${bound.errors.join("; ")}`);
        }
      }
      valid.push(rec as unknown as SuiteBreakdownReceipt);
    }
  } else if (!context.legacyDerive) {
    errors.push("breakdown receipts must be an array");
  }
  const missingSuites = [...missing].sort();
  if (!context.legacyDerive) {
    for (const suite of missingSuites) errors.push(`missing breakdown receipt for suite ${suite}`);
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], receipts: valid, missingSuites };
}

export function verifyHandoffBoundaryReceipt(
  input: unknown,
  options: {
    frozenTreeDigest?: string;
    repoRoot?: string;
    readEvidence?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
    evidenceBytes?: Readonly<Record<string, string | Uint8Array>>;
    protectedRootDir?: string;
    readProtected?: (path: string) => string | Uint8Array | null | undefined;
    expectedBaselineHead?: string;
    requireDigestBinding?: boolean;
  } = {},
): { ok: boolean; errors: string[]; localHead: HandoffLocalHeadResult } {
  const errors: string[] = [];
  const rec = isRec(input) ? input : {};
  const nested = isRec(rec["handoff"]) ? (rec["handoff"] as Record<string, unknown>) : {};
  const pick = (key: string): unknown => rec[key] ?? nested[key];
  if (pick("releaseFree") !== true) errors.push("releaseFree must be true");
  const transport = pick("transport") ?? pick("gitState");
  const localHead = verifyLocalUncommittedHead(
    { transport: pick("transport"), gitState: pick("gitState"), repoRoot: options.repoRoot ?? pick("repoRoot") },
    { ...(options.expectedBaselineHead !== undefined ? { expectedBaselineHead: options.expectedBaselineHead } : {}), ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}) },
  );
  errors.push(...localHead.errors);
  if (pick("transport") === undefined && pick("gitState") === undefined) errors.push("local-uncommitted-only transport receipt missing");
  const manifestRaw = pick("protectedManifest") ?? pick("protectedFiles");
  const manifest = isRec(manifestRaw) && Array.isArray(manifestRaw["protectedFiles"]) ? manifestRaw["protectedFiles"] : manifestRaw;
  const protectedCheck = verifyProtectedFileManifest(manifest, {
    ...(options.frozenTreeDigest !== undefined ? { frozenTreeDigest: options.frozenTreeDigest } : {}),
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
    ...(options.protectedRootDir !== undefined ? { protectedRootDir: options.protectedRootDir } : {}),
    ...(options.readProtected !== undefined ? { readProtected: options.readProtected } : {}),
    ...(localHead.changedPaths.length > 0 ? { changedPaths: localHead.changedPaths } : {}),
    requireBytes: true,
  });
  errors.push(...protectedCheck.errors);
  const scanRaw = pick("artifactScan") ?? pick("forbiddenScan") ?? (isRec(manifestRaw) ? manifestRaw["artifactScan"] : undefined);
  const scanCheck = verifyForbiddenArtifactScan(scanRaw, {
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
  });
  errors.push(...scanCheck.errors);
  const claimScope = pick("claimScope") ?? (isRec(rec["promotionClaim"]) ? rec["promotionClaim"]["claimedScope"] : undefined);
  if (claimScope !== "local_handoff" && claimScope !== "general_promotion") errors.push("claimScope must be present and valid");
  const generalClaimed = pick("generalPromotionClaimed");
  if (typeof generalClaimed !== "boolean") errors.push("generalPromotionClaimed must be boolean");
  const externalInputs = pick("externalInputs");
  if (!isRec(externalInputs)) {
    errors.push("externalInputs must explicitly declare host/reader/stress");
  } else {
    for (const key of P110_GENERAL_REQUIRED_INPUTS) {
      const state = externalInputs[key];
      const valid =
        state === "unmeasured" ||
        (isRec(state) && state["status"] === "measured" && typeof state["observationId"] === "string" && state["observationId"].trim().length > 0 && Array.isArray(state["evidence"]) && state["evidence"].length > 0);
      if (!valid) errors.push(`externalInputs.${key} must be unmeasured or measured with observationId+evidence`);
    }
  }
  // Release boundary violation scan across claims/observations/gates/ledger.
  const forbiddenBoundaryKeys = ["push", "pushed", "tag", "tagged", "release", "released", "publish", "published", "remoteWrite", "remoteRefsChanged", "commit", "committed"];
  const scanBoundary = (node: unknown, depth = 0, pathPrefix = ""): void => {
    if (depth > 6 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) scanBoundary(node[i], depth + 1, `${pathPrefix}[${i}]`);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (pathPrefix.length === 0 && (key === "transport" || key === "gitState")) continue;
      if (forbiddenBoundaryKeys.includes(key) && value !== false && value !== undefined) {
        errors.push(`release_boundary_violation:${pathPrefix}${key}`);
      }
      if (key === "scope" && typeof value === "string" && value !== P110_LOCAL_UNCOMMITTED_SCOPE && value !== "local_handoff" && value !== "general_promotion") {
        errors.push(`release_boundary_violation:${pathPrefix}${key}=${value}`);
      }
      if (isRec(value) || Array.isArray(value)) scanBoundary(value, depth + 1, `${pathPrefix}${key}.`);
    }
  };
  scanBoundary(rec);
  return { ok: errors.length === 0, errors: [...new Set(errors)], localHead };
}

export function verifyProtectedPathIntegrity(rootDir: string): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const required of ["package.json", "tsconfig.base.json", "bun.lock"]) {
    if (!existsSync(join(rootDir, required))) errors.push(`protected path missing: ${required}`);
  }
  return { ok: errors.length === 0, errors };
}

export function compileHandoffLedger(input: HandoffLedgerInput): HandoffLedgerResult {
  const errors: string[] = [];
  const localErrors: string[] = [];
  const generalErrors: string[] = [];
  const blockers: string[] = [];
  const missingInputs: string[] = [];
  const inputRecord: unknown = input;
  if (!isRec(inputRecord)) {
    const fallbackUnmeasured = buildDefaultP110UnmeasuredTracks();
    const fallbackRejected = buildDefaultP110RejectedTracks();
    const ledger: HandoffLedgerResult = {
      schema: P110_HANDOFF_SCHEMA, ok: false, frozenTreeDigest: null,
      localHandoffQualified: false, generalPromotionQualified: false,
      localHandoff: { ready: false, acceptedTracks: [], requiredLocalTracks: [...P110_HANDOFF_TRACK_IDS], errors: ["handoff input must be an object"] },
      generalPromotion: { eligible: false, claimed: false, claimRejected: false, missingInputs: ["host", "reader", "stress"], blockers: ["handoff input must be an object"], errors: [] },
      acceptedTracks: [], rejectedTracks: fallbackRejected, unmeasuredTracks: fallbackUnmeasured,
      observations: [], evidenceBindings: [], errors: ["handoff input must be an object"],
    };
    return ledger;
  }
  if (input.schema !== undefined && input.schema !== P110_HANDOFF_SCHEMA) {
    errors.push(`unknown handoff schema ${String(input.schema)}`);
  }
  const frozenTreeDigest = typeof input.frozenTreeDigest === "string" ? input.frozenTreeDigest : "";
  if (!SHA256_HEX.test(frozenTreeDigest)) {
    errors.push("frozenTreeDigest must be 64 lowercase hex characters");
  }
  const unmeasuredTracks = normalizeUnmeasured(input.unmeasuredTracks, errors);
  const rejectedTracks = normalizeRejected(input.rejectedTracks, errors);

  const trackDecls: TrackDeclaration[] = [];
  if (Array.isArray(input.tracks) && input.tracks.length > 0) {
    for (const decl of input.tracks) {
      if (!isRec(decl) || typeof decl["trackId"] !== "string" || decl["trackId"].trim().length === 0) {
        errors.push("malformed track declaration");
        continue;
      }
      trackDecls.push({
        trackId: decl["trackId"],
        requiredForLocalHandoff: decl["requiredForLocalHandoff"] === true,
        requiredForGeneralPromotion: decl["requiredForGeneralPromotion"] === true,
      });
    }
  } else {
    for (const trackId of P110_HANDOFF_TRACK_IDS) {
      trackDecls.push({ trackId, requiredForLocalHandoff: true, requiredForGeneralPromotion: true });
    }
  }
  const requiredLocalTracks = trackDecls.filter((entry) => entry.requiredForLocalHandoff).map((entry) => entry.trackId);
  const requiredLocalSet = new Set(requiredLocalTracks);
  for (const trackId of P110_HANDOFF_TRACK_IDS) {
    if (!requiredLocalSet.has(trackId)) {
      requiredLocalSet.add(trackId);
      requiredLocalTracks.push(trackId);
    }
  }

  const observationIds = new Set<string>();
  const linkedObservations: LinkedObservation[] = [];
  const evidenceBindings: EvidenceBindingResult[] = [];
  const acceptedObsByTrack = new Map<string, Array<{ observationId: string; evidence: EvidenceDigestRef[] }>>();
  const resolver = (ref: EvidenceDigestRef): string | Uint8Array | null | undefined => {
    if (ref.bytes !== undefined) return ref.bytes;
    if (input.evidenceBytes !== undefined && Object.prototype.hasOwnProperty.call(input.evidenceBytes, ref.path)) {
      return input.evidenceBytes[ref.path];
    }
    if (input.readEvidence !== undefined) return input.readEvidence(ref);
    return undefined;
  };
  const observationsRaw = Array.isArray(input.observations) ? input.observations : [];
  if (!Array.isArray(input.observations)) errors.push("observations must be an array");
  for (let index = 0; index < observationsRaw.length; index += 1) {
    const raw = observationsRaw[index];
    if (!isRec(raw)) { errors.push(`observation[${index}] malformed`); continue; }
    const observationId = raw["observationId"] ?? raw["id"];
    const trackId = raw["trackId"] ?? raw["trackId"];
    if (typeof observationId !== "string" || observationId.trim().length === 0) {
      errors.push(`observation[${index}] missing observationId`);
      continue;
    }
    if (observationIds.has(observationId)) {
      errors.push(`duplicate observationId ${observationId}`);
      continue;
    }
    observationIds.add(observationId);
    if (typeof trackId !== "string" || trackId.trim().length === 0) {
      errors.push(`observation ${observationId} missing trackId`);
      continue;
    }
    const kind = raw["kind"];
    const kindValid = kind === "verifier_self_test" || kind === "local_fixture_diagnostic" || kind === "local_product_observation" || kind === "external_measurement";
    if (!kindValid) errors.push(`observation ${observationId} has invalid kind ${String(kind)}`);
    const treeDigest = raw["treeDigest"];
    if (typeof treeDigest !== "string" || treeDigest !== frozenTreeDigest) {
      errors.push(`observation ${observationId} treeDigest does not match frozen digest`);
    }
    const passed = raw["passed"] === true;
    const evidenceRaw = raw["evidence"];
    const evidence: EvidenceDigestRef[] = [];
    const obsErrors: string[] = [];
    if (!Array.isArray(evidenceRaw) || evidenceRaw.length === 0) {
      obsErrors.push(`observation ${observationId} missing digest-bound evidence`);
    } else {
      for (const ref of evidenceRaw) {
        const binding = verifyEvidenceRef(ref, frozenTreeDigest, resolver);
        evidenceBindings.push(binding);
        if (!binding.ok) {
          obsErrors.push(...binding.errors);
        } else if (binding.ref !== null) {
          evidence.push(binding.ref);
        }
      }
    }
    const eligibleKind = kind === "local_product_observation" || kind === "external_measurement";
    const acceptedAsLocalEvidence = passed && eligibleKind && obsErrors.length === 0 && evidence.length > 0;
    if (passed && !eligibleKind) {
      obsErrors.push(`observation ${observationId} kind ${String(kind)} is verifier/fixture-only and earns no local product credit`);
    }
    for (const err of obsErrors) {
      if (acceptedAsLocalEvidence) continue;
      // diagnostics only; structural evidence failures are top-level errors when mandatory later
    }
    linkedObservations.push({
      observationId, trackId,
      kind: kindValid ? kind as ObservationKind : "local_fixture_diagnostic",
      passed, acceptedAsLocalEvidence, evidence, errors: obsErrors,
    });
    if (acceptedAsLocalEvidence) {
      let list = acceptedObsByTrack.get(trackId);
      if (!list) { list = []; acceptedObsByTrack.set(trackId, list); }
      list.push({ observationId, evidence });
    }
    if (raw["claimsGeneralPromotion"] === true && !acceptedAsLocalEvidence) {
      generalErrors.push(`observation ${observationId} claims general promotion without digest-bound accepted evidence`);
    }
  }

  const unmeasuredIds = new Set(unmeasuredTracks.map((entry) => entry.trackId));
  const rejectedIds = new Set(rejectedTracks.map((entry) => entry.trackId));
  const acceptedTracks: Array<{ trackId: string; observationIds: string[]; evidence: EvidenceDigestRef[] }> = [];
  const acceptedIds = new Set<string>();
  for (const trackId of [...acceptedObsByTrack.keys()].sort()) {
    if (unmeasuredIds.has(trackId)) {
      errors.push(`track_status_conflict: ${trackId} is both accepted and unmeasured`);
      continue;
    }
    if (rejectedIds.has(trackId)) {
      errors.push(`track_status_conflict: ${trackId} is both accepted and rejected`);
      continue;
    }
    const entries = acceptedObsByTrack.get(trackId) ?? [];
    const evidence: EvidenceDigestRef[] = [];
    const seenRef = new Set<string>();
    for (const entry of entries) {
      for (const ref of entry.evidence) {
        const key = `${ref.path}:${ref.sha256}`;
        if (!seenRef.has(key)) { seenRef.add(key); evidence.push(ref); }
      }
    }
    acceptedTracks.push({ trackId, observationIds: entries.map((entry) => entry.observationId), evidence });
    acceptedIds.add(trackId);
  }
  for (const trackId of requiredLocalTracks) {
    if (!acceptedIds.has(trackId)) {
      localErrors.push(`missing accepted local product observation with digest-bound evidence for required track ${trackId}`);
    }
  }
  for (const required of P110_HANDOFF_TRACK_IDS) {
    if (!acceptedIds.has(required) && !localErrors.some((err) => err.includes(required))) {
      localErrors.push(`missing accepted local product observation for required track ${required}`);
    }
  }
  for (const entry of rejectedTracks) {
    if (entry.trackId.length > 0 && acceptedIds.has(entry.trackId)) {
      errors.push(`rejected track ${entry.trackId} appears accepted`);
    }
    blockers.push(`track rejected: ${entry.trackId}`);
  }
  for (const entry of unmeasuredTracks) {
    if (acceptedIds.has(entry.trackId)) errors.push(`unmeasured track ${entry.trackId} appears accepted`);
    if (entry.affectsGeneralPromotion !== false) {
      blockers.push(`track unmeasured: ${entry.trackId}`);
    }
  }

  const requiredInputs = input.requiredGeneralInputs ?? { host: "unmeasured", reader: "unmeasured", stress: "unmeasured" };
  const missingHost = !promoteStateMeasured(requiredInputs?.host);
  const missingReader = !promoteStateMeasured(requiredInputs?.reader);
  const missingStress = !promoteStateMeasured(requiredInputs?.stress);
  if (missingHost) missingInputs.push("host");
  if (missingReader) missingInputs.push("reader");
  if (missingStress) missingInputs.push("stress");
  for (const inputName of missingInputs) blockers.push(`promotion_blocked:${inputName}_unmeasured`);
  const claimedGeneral =
    input.promotionClaim?.claimedScope === "general_promotion" ||
    input.claimScope === "general_promotion" ||
    input.generalPromotionClaimed === true ||
    linkedObservations.some((obs) => obs.errors.length === 0 && false);
  const allRequiredTracksPassed = [...P110_HANDOFF_TRACK_IDS].every((trackId) => acceptedIds.has(trackId));
  const anyUnmeasuredOrRejected = unmeasuredTracks.length > 0 || rejectedTracks.length > 0;
  const generalEligible =
    frozenTreeDigest.length === 64 &&
    allRequiredTracksPassed &&
    !anyUnmeasuredOrRejected &&
    missingInputs.length === 0 &&
    blockers.length === 0 &&
    errors.length === 0 &&
    localErrors.length === 0 &&
    !claimedGeneral;
  if (claimedGeneral) {
    if (!generalEligible) {
      for (const blocker of blockers) generalErrors.push(blocker);
      for (const inputName of missingInputs) {
        generalErrors.push(`promotion_blocked:${inputName}_unmeasured (missing/unmeasured external input)`);
      }
      if (unmeasuredTracks.length > 0) generalErrors.push("promotion_blocked:unmeasured_tracks_present");
      if (localErrors.length > 0) generalErrors.push(...localErrors);
    }
  }
  const handoffInputRecord = input as unknown as Record<string, unknown>;
  if (handoffStrictRequired(handoffInputRecord)) {
    if (input.releaseFree !== true) errors.push("hardened handoff requires releaseFree===true");
    errors.push(...handoffHardeningErrors(handoffInputRecord, {}, frozenTreeDigest));
  }
  const localReady = localErrors.length === 0 && errors.length === 0 && frozenTreeDigest.length === 64;
  const claimRejected = claimedGeneral && !generalEligible;
  const allErrors = [
    ...errors,
    ...localErrors,
    ...(claimedGeneral ? generalErrors : []),
  ];
  const ok = localReady && !claimRejected && allErrors.length === 0;
  const generalPromotionQualified = claimedGeneral ? generalEligible : false;
  const ledger: HandoffLedgerResult = {
    schema: P110_HANDOFF_SCHEMA,
    ok,
    frozenTreeDigest: frozenTreeDigest.length > 0 ? frozenTreeDigest : null,
    localHandoffQualified: localReady,
    generalPromotionQualified,
    localHandoff: {
      ready: localReady,
      acceptedTracks: acceptedTracks.map((entry) => entry.trackId),
      requiredLocalTracks: [...new Set(requiredLocalTracks)],
      errors: [...new Set(localErrors)],
    },
    generalPromotion: {
      eligible: generalEligible,
      claimed: claimedGeneral,
      claimRejected,
      missingInputs,
      blockers: [...new Set(blockers)],
      errors: [...new Set(generalErrors)],
    },
    acceptedTracks,
    rejectedTracks,
    unmeasuredTracks,
    observations: linkedObservations,
    evidenceBindings,
    errors: [...new Set(allErrors)],
  };
  return ledger;
}

export function verifyHandoffLedger(
  ledger: HandoffLedgerResult,
  input: HandoffLedgerInput,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isRec(ledger)) return { ok: false, errors: ["ledger missing"] };
  const fresh = compileHandoffLedger(input);
  if (!isRec(ledger)) return { ok: false, errors: ["ledger malformed"] };
  if (ledger.schema !== P110_HANDOFF_SCHEMA) errors.push("ledger schema mismatch");
  if (canonicalJson(ledger) !== canonicalJson(fresh)) errors.push("ledger differs from canonical recompilation");
  const unmeasured = Array.isArray(ledger.unmeasuredTracks) ? ledger.unmeasuredTracks : [];
  const rejected = Array.isArray(ledger.rejectedTracks) ? ledger.rejectedTracks : [];
  if (ledger.generalPromotionQualified === true && (unmeasured.length > 0 || rejected.length > 0 || ledger.generalPromotion?.eligible === false)) {
    errors.push("generalPromotionQualified true while unmeasured/rejected tracks or blockers exist");
  }
  if (ledger.localHandoffQualified === true && !(ledger.localHandoff?.ready === true)) {
    errors.push("localHandoffQualified contradicts localHandoff.ready");
  }
  const accepted = Array.isArray(ledger.acceptedTracks) ? ledger.acceptedTracks : [];
  for (const entry of accepted) {
    if (!isRec(entry) || !Array.isArray(entry.evidence) || entry.evidence.length === 0) {
      errors.push("accepted track missing digest-bound evidence");
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] };
}

export function isGeneralPromotionBlocked(
  ledger: HandoffLedgerResult,
  state?: { host?: PromoteInputState; reader?: PromoteInputState; stress?: PromoteInputState },
): { blocked: boolean; missingInputs: string[]; blockers: string[] } {
  const missingInputs: string[] = [];
  const blockers: string[] = [];
  if (ledger && isRec(ledger)) {
    for (const entry of ledger.unmeasuredTracks ?? []) {
      blockers.push(`track unmeasured: ${entry.trackId}`);
    }
    for (const entry of ledger.rejectedTracks ?? []) {
      blockers.push(`track rejected: ${entry.trackId}`);
    }
    if (ledger.generalPromotion?.missingInputs) missingInputs.push(...ledger.generalPromotion.missingInputs);
  }
  if (state) {
    for (const key of P110_GENERAL_REQUIRED_INPUTS) {
      if (!promoteStateMeasured(state[key])) {
        if (!missingInputs.includes(key)) missingInputs.push(key);
      }
    }
  }
  for (const key of missingInputs) blockers.push(`promotion_blocked:${key}_unmeasured`);
  const blocked = blockers.length > 0 || missingInputs.length > 0 || ledger.generalPromotionQualified === false || ledger.generalPromotion?.eligible === false;
  return { blocked, missingInputs, blockers: [...new Set(blockers)] };
}

const HANDOFF_HARDENING_KEYS = [
  "requireHardenedHandoff", "transport", "gitState", "protectedManifest", "protectedFiles",
  "artifactScan", "forbiddenScan", "p113Equivalence", "p113ParityReceipt",
  "apiContractParity", "coreContractParity", "breakdownReceipts", "suiteBreakdowns",
  "externalInputs", "claimScope", "generalPromotionClaimed",
] as const;

function handoffStrictRequired(rec: Record<string, unknown>): boolean {
  if (rec["requireHardenedHandoff"] === true) return true;
  return HANDOFF_HARDENING_KEYS.some((key) => key !== "requireHardenedHandoff" && Object.prototype.hasOwnProperty.call(rec, key));
}

function handoffHardeningErrors(
  rec: Record<string, unknown>,
  nested: Record<string, unknown>,
  frozenTreeDigest: string,
): string[] {
  const errors: string[] = [];
  const pick = (key: string): unknown => (rec[key] !== undefined ? rec[key] : nested[key]);
  const evidenceBytesRaw = rec["evidenceBytes"] ?? nested["evidenceBytes"];
  const evidenceBytes = isRec(evidenceBytesRaw) ? (evidenceBytesRaw as Record<string, string | Uint8Array>) : undefined;
  const readEvidenceRaw = rec["readEvidence"] ?? nested["readEvidence"];
  const readEvidenceFn = typeof readEvidenceRaw === "function"
    ? (readEvidenceRaw as (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined)
    : undefined;
  const resolver = (ref: EvidenceDigestRef): string | Uint8Array | null | undefined => {
    if (ref.bytes !== undefined) return ref.bytes;
    if (evidenceBytes !== undefined && Object.prototype.hasOwnProperty.call(evidenceBytes, ref.path)) return evidenceBytes[ref.path];
    return readEvidenceFn?.(ref);
  };
  const repoRoot = typeof pick("repoRoot") === "string" ? (pick("repoRoot") as string) : undefined;
  const expectedBaselineHead = typeof pick("expectedBaselineHead") === "string" ? (pick("expectedBaselineHead") as string) : undefined;
  const readProtectedRaw = pick("readProtected");
  const readProtected = typeof readProtectedRaw === "function"
    ? (readProtectedRaw as (path: string) => string | Uint8Array | null | undefined)
    : undefined;
  const protectedRootDir = typeof pick("protectedRootDir") === "string" ? (pick("protectedRootDir") as string) : undefined;
  const boundaryInput: Record<string, unknown> = { ...rec };
  for (const key of ["transport", "gitState", "protectedManifest", "protectedFiles", "artifactScan", "forbiddenScan", "releaseFree", "claimScope", "generalPromotionClaimed", "externalInputs"]) {
    if (boundaryInput[key] === undefined && nested[key] !== undefined) boundaryInput[key] = nested[key];
  }
  const boundary = verifyHandoffBoundaryReceipt(boundaryInput, {
    frozenTreeDigest,
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    ...(protectedRootDir !== undefined ? { protectedRootDir } : {}),
    ...(readProtected !== undefined ? { readProtected } : {}),
    ...(expectedBaselineHead !== undefined ? { expectedBaselineHead } : {}),
    evidenceBytes: evidenceBytes ?? {},
    readEvidence: resolver,
  });
  for (const error of boundary.errors) errors.push(`hardening_boundary: ${error}`);
  const p113Raw = pick("p113Equivalence") ?? pick("p113ParityReceipt");
  if (p113Raw === undefined) {
    errors.push("hardening_p113: digest-bound p113Equivalence receipt missing");
  } else {
    const p113 = verifyP113ReceiptForHandoff(p113Raw, {
      frozenTreeDigest,
      resolver,
      requireDigestBinding: true,
    });
    if (!p113.ok) errors.push(...p113.reasons.map((reason) => `hardening_p113: ${reason}`));
  }
  const apiRaw = pick("apiContractParity") ?? pick("coreContractParity");
  if (apiRaw === undefined) {
    errors.push("hardening_api_contract: digest-bound apiContractParity receipt missing");
  } else {
    const api = verifyApiContractParityReceipt(apiRaw, {
      frozenTreeDigest,
      resolver,
      requireDigestBinding: true,
    });
    if (!api.ok) errors.push(...api.reasons.map((reason) => `hardening_api_contract: ${reason}`));
  }
  const breakdownRaw = pick("breakdownReceipts") ?? pick("suiteBreakdowns");
  if (breakdownRaw === undefined) {
    errors.push("hardening_breakdown: eight sealed per-suite breakdown receipts missing");
  } else {
    const breakdown = verifySuiteBreakdownReceipts(breakdownRaw, {
      frozenTreeDigest,
      requiredSuites: P110_HANDOFF_TRACK_IDS,
      resolver,
    });
    for (const error of breakdown.errors) errors.push(`hardening_breakdown: ${error}`);
  }
  const unmeasuredIds = new Set<string>();
  const collectUnmeasured = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (isRec(entry)) {
        const id = entry["trackId"] ?? entry["id"] ?? entry["track"];
        if (typeof id === "string") unmeasuredIds.add(id);
      } else if (typeof entry === "string") {
        unmeasuredIds.add(entry);
      }
    }
  };
  collectUnmeasured(rec["unmeasuredTracks"]);
  collectUnmeasured(nested["unmeasuredTracks"]);
  if (isRec(rec["ledger"])) collectUnmeasured(rec["ledger"]["unmeasuredTracks"]);
  if (isRec(nested["ledger"])) collectUnmeasured(nested["ledger"]["unmeasuredTracks"]);
  for (const required of P110_REQUIRED_UNMEASURED_TRACK_IDS) {
    if (!unmeasuredIds.has(required)) errors.push(`hardening_honesty: missing required unmeasured track ${required}`);
  }
  const rejectedIds = new Set<string>();
  const collectRejected = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (isRec(entry)) {
        const id = entry["trackId"] ?? entry["id"] ?? entry["track"];
        if (typeof id === "string") rejectedIds.add(id);
      } else if (typeof entry === "string") {
        rejectedIds.add(entry);
      }
    }
  };
  collectRejected(rec["rejectedTracks"]);
  collectRejected(nested["rejectedTracks"]);
  if (isRec(rec["ledger"])) collectRejected(rec["ledger"]["rejectedTracks"]);
  for (const required of P110_REQUIRED_REJECTED_TRACK_IDS) {
    if (!rejectedIds.has(required)) errors.push(`hardening_honesty: missing required rejected track ${required}`);
  }
  return [...new Set(errors)];
}

// ---------------------------------------------------------------------------
// Legacy/frozen envelope ledger verifier (p110-32 counterexample controls).
// ---------------------------------------------------------------------------
interface ExternalSpecLike { key: string; id: string }
const EXTERNAL_TRACK_SPECS: readonly ExternalSpecLike[] = [
  { key: "host", id: "external-host" },
  { key: "reader", id: "reader-dataset" },
  { key: "rustCompiler", id: "rust-compiler" },
  { key: "dockerRuntime", id: "docker-runtime" },
  { key: "stress", id: "stress-30m-60k-352k" },
];

function extractDigest(value: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw === "string" && SHA256_HEX.test(raw)) return raw;
  }
  return null;
}

function findEntryById(list: unknown, id: string): Record<string, unknown> | undefined {
  if (!Array.isArray(list)) return undefined;
  for (const entry of list) {
    if (!isRec(entry)) continue;
    const entryId = entry["id"] ?? entry["trackId"] ?? entry["track"] ?? entry["kind"];
    if (entryId === id) return entry;
  }
  return undefined;
}

export function verifyP110Handoff(input: unknown): {
  schema: typeof P110_HANDOFF_SCHEMA;
  ok: boolean;
  localHandoffQualified: boolean;
  generalPromotionQualified: boolean;
  errors: string[];
  reasons: string[];
  missingInputs: string[];
} {
  const errors: string[] = [];
  if (!isRec(input)) {
    return {
      schema: P110_HANDOFF_SCHEMA, ok: false, localHandoffQualified: false,
      generalPromotionQualified: false, errors: ["handoff input must be an object"],
      reasons: ["handoff input must be an object"], missingInputs: [...P110_GENERAL_REQUIRED_INPUTS],
    };
  }
  const nested = isRec(input["handoff"]) ? input["handoff"] : undefined;
  const ledger = isRec(input["ledger"]) ? input["ledger"] : isRec(nested?.["ledger"]) ? nested["ledger"] as Record<string, unknown> : undefined;
  const schema = input["schema"] ?? nested?.["schema"];
  if (schema !== undefined && schema !== P110_HANDOFF_SCHEMA) errors.push(`unknown handoff schema ${String(schema)}`);
  const frozenDigest = input["parentDigest"] ?? input["frozenDigest"] ?? input["frozenTreeDigest"] ?? nested?.["parentDigest"] ?? nested?.["frozenTreeDigest"];
  if (typeof frozenDigest !== "string" || !SHA256_HEX.test(frozenDigest)) {
    errors.push("parent/frozen digest must be 64 lowercase hex characters");
  }
  if (input["releaseFree"] === false || nested?.["releaseFree"] === false) {
    errors.push("releaseFree must be true");
  }
  // Local observations.
  const observationsRaw =
    (Array.isArray(input["localObservations"]) && input["localObservations"]) ??
    (Array.isArray(input["observations"]) && input["observations"]) ??
    (Array.isArray(nested?.["localObservations"]) && nested["localObservations"]) ??
    (Array.isArray(nested?.["observations"]) && nested["observations"]) ??
    (isRec(input["local"]) && Array.isArray(input["local"]["observations"]) && input["local"]["observations"]) ??
    [];
  const observations = Array.isArray(observationsRaw) ? observationsRaw as unknown[] : [];
  let localAccepted = true;
  if (observations.length === 0) {
    localAccepted = false;
    errors.push("local observation missing (required digest-bound evidence link)");
  }
  for (const raw of observations) {
    if (!isRec(raw)) { localAccepted = false; errors.push("local observation malformed"); continue; }
    const obsId = String(raw["observationId"] ?? raw["id"] ?? "local");
    const passed = raw["passed"] === true && raw["observed"] !== false && (raw["status"] === undefined || raw["status"] === "accepted");
    if (!passed) {
      localAccepted = false;
      errors.push(`local observation ${obsId} not passed/accepted`);
    }
    const obsDigest =
      extractDigest(raw, ["digest", "sha256", "evidenceDigest"]) ??
      extractDigest(raw, ["observationDigest"]);
    const linkRaw = raw["evidenceLink"] ?? raw["link"] ?? (Array.isArray(raw["evidenceLinks"]) ? raw["evidenceLinks"][0] : undefined) ?? (isRec(raw["evidence"]) ? raw["evidence"] : undefined);
    if (!obsDigest) {
      localAccepted = false;
      errors.push(`local observation ${obsId} missing digest-bound evidence digest`);
    }
    if (!isRec(linkRaw)) {
      localAccepted = false;
      errors.push(`local observation ${obsId} missing digest-bound evidence link`);
    } else {
      if (linkRaw["resolved"] === false || linkRaw["exists"] === false) {
        localAccepted = false;
        errors.push(`local observation ${obsId} evidence link unresolved/missing`);
      }
      const linkDigest = extractDigest(linkRaw, ["digest", "sha256", "boundDigest", "evidenceDigest"]);
      if (!linkDigest) {
        localAccepted = false;
        errors.push(`local observation ${obsId} evidence link missing digest (unbound) -> mismatch`);
      } else if (obsDigest && linkDigest !== obsDigest) {
        localAccepted = false;
        errors.push(`local observation ${obsId} evidence digest mismatch between observation and link`);
      }
    }
  }

  // Claims and external tracks.
  const claims = isRec(input["claims"]) ? input["claims"] : isRec(input["claim"]) ? input["claim"] as Record<string, unknown> : undefined;
  const claimGeneral =
    claims?.["generalPromotionQualified"] === true ||
    input["generalPromotionQualified"] === true ||
    nested?.["generalPromotionQualified"] === true;
  const trackLists = [
    input["tracks"], input["trackLedger"], input["ledgerRecords"], input["ledger"],
    ledger?.["tracks"], ledger?.["ledger"], ledger?.["ledgerRecords"],
    input["acceptedTracks"], input["accepted"], input["unmeasuredTracks"], input["unmeasured"],
    nested?.["tracks"], nested?.["ledger"],
  ];
  const unmeasuredLists = [
    input["unmeasuredTracks"], input["unmeasured"], ledger?.["unmeasured"], ledger?.["unmeasuredTracks"],
    nested?.["unmeasuredTracks"],
  ];
  const externalMap = isRec(input["external"]) ? input["external"] : isRec(input["externalEnvironment"]) ? input["externalEnvironment"] : isRec(input["environment"]) ? input["environment"] : isRec(input["prerequisites"]) ? input["prerequisites"] : isRec(nested?.["external"]) ? nested["external"] as Record<string, unknown> : undefined;
  const findTrack = (id: string, key: string): Record<string, unknown> | undefined => {
    for (const list of trackLists) {
      const found = findEntryById(list, id) ?? findEntryById(list, key);
      if (found) return found;
    }
    if (externalMap) {
      for (const candidate of [key, id]) {
        const found = externalMap[candidate];
        if (isRec(found)) return found;
      }
    }
    for (const keyName of [key, id]) {
      const direct = input[keyName];
      if (isRec(direct)) return direct;
    }
    return undefined;
  };
  const missingUnmeasured: string[] = [];
  const missingInputs: string[] = [];
  let allExternalAccepted = true;
  for (const spec of EXTERNAL_TRACK_SPECS) {
    const entry = findTrack(spec.id, spec.key);
    const inUnmeasuredList = unmeasuredLists.some((list) => findEntryById(list, spec.id) !== undefined || findEntryById(list, spec.key) !== undefined);
    if (!entry) {
      missingUnmeasured.push(spec.id);
      missingInputs.push(spec.id);
      allExternalAccepted = false;
      continue;
    }
    const status = typeof entry["status"] === "string" ? entry["status"] : "";
    const accepted =
      (status === "accepted" || entry["present"] === true || entry["measured"] === true || entry["observed"] === true || entry["passed"] === true) &&
      status !== "unmeasured" && entry["passed"] !== false;
    if (!accepted) {
      allExternalAccepted = false;
      if (!inUnmeasuredList && !unmeasuredLists.some((list) => Array.isArray(list) && list.length === 0)) {
        // If explicitly listed unmeasured track omitted entirely, findTrack would have missed it above.
      }
    } else {
      const digest = extractDigest(entry, ["digest", "sha256", "evidenceDigest"]);
      const linkRaw = entry["evidenceLink"] ?? (isRec(entry["evidence"]) ? entry["evidence"] : undefined);
      const linkDigest = isRec(linkRaw) ? extractDigest(linkRaw, ["digest", "sha256", "boundDigest"]) : null;
      if (!digest || !linkDigest || digest !== linkDigest) {
        allExternalAccepted = false;
        errors.push(`external track ${spec.id} accepted without matched digest-bound evidence`);
      }
    }
  }
  // Omitting a required unmeasured track from the ledger invalidates local handoff.
  for (const spec of EXTERNAL_TRACK_SPECS) {
    const entry = findTrack(spec.id, spec.key);
    if (!entry) {
      errors.push(`missing unmeasured track ${spec.id} from handoff ledger (required denominator)`);
    } else if (entry["status"] === "unmeasured") {
      const inUnmeasured = unmeasuredLists.some((list) => findEntryById(list, spec.id) !== undefined || findEntryById(list, spec.key) !== undefined);
      if (!inUnmeasured) {
        errors.push(`unmeasured track ${spec.id} omitted from unmeasuredTracks ledger list`);
      }
    }
  }
  if (missingUnmeasured.length > 0) {
    errors.push(`missing required external/unmeasured track(s): ${missingUnmeasured.join(", ")}`);
  }
  if (claimGeneral) {
    for (const inputName of missingInputs) {
      errors.push(`general promotion blocked: missing external input ${inputName}`);
    }
    if (!allExternalAccepted) {
      errors.push("general promotion blocked: external host/reader/rust/docker/stress track unmeasured or missing");
    }
  }
  const localHandoffQualified = localAccepted && errors.length === 0;
  const generalPromotionQualified = claimGeneral && localHandoffQualified && allExternalAccepted && missingInputs.length === 0 && errors.length === 0;
  if (handoffStrictRequired(input)) {
    if (input["releaseFree"] !== true && nested?.["releaseFree"] !== true) {
      errors.push("hardened handoff requires releaseFree===true");
    }
    const frozen = typeof frozenDigest === "string" && SHA256_HEX.test(frozenDigest) ? frozenDigest : "";
    errors.push(...handoffHardeningErrors(input, nested ?? {}, frozen));
  }
  const finalErrors = claimGeneral && !generalPromotionQualified && errors.length === 0
    ? ["general promotion blocked: prerequisites not measured"]
    : errors;
  const finalLocal = localAccepted && finalErrors.filter((err) => !err.startsWith("general promotion blocked")).length === 0;
  const finalGeneral = claimGeneral && generalPromotionQualified && finalErrors.length === 0;
  return {
    schema: P110_HANDOFF_SCHEMA,
    ok: finalErrors.length === 0,
    localHandoffQualified: finalLocal,
    generalPromotionQualified: finalGeneral,
    errors: [...new Set(finalErrors)],
    reasons: [...new Set(finalErrors)],
    missingInputs,
  };
}

export function evaluateP110Handoff(input: unknown): ReturnType<typeof verifyP110Handoff> {
  return verifyP110Handoff(input);
}
