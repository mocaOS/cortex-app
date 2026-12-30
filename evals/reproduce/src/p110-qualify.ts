/**
 * Wave 110 Lane 8 qualification orchestrator (`cortex/p110-qualification@1`).
 * Composes p98 local qualification and the seven sibling Wave-110 verifiers
 * into a release-free local handoff ledger while keeping general promotion
 * hard-false whenever any unmeasured/external track remains.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { P98_QUALIFICATION_SCHEMA, P98_UNMEASURED_TRACKS, runLocalQualification } from "./p98-qualify.ts";
import { computeReferenceTreeDigest } from "./p73-references.ts";
import {
  P111_FINALIZER_PARITY_SCHEMA,
  runP111FinalizerParity,
  verifyP111FinalizerParity,
} from "./p111-finalizer-parity.ts";
import {
  P112_DISTRIBUTED_CONVERGENCE_SCHEMA,
  runP112DistributedConvergence,
  verifyP112DistributedConvergenceReceipt,
} from "./p112-distributed-convergence.ts";
import {
  P113_EQUIVALENCE_SCHEMA,
  P113_GATE_IDS as P113_EQUIVALENCE_GATE_IDS,
  P113_PARENT_COMMIT,
  P113_PARENT_SEAL,
  evaluateP113Equivalence,
  verifyP113EquivalenceReceipt,
} from "./p113-equivalence.ts";
import {
  P114_GATE_COUNT,
  P114_GATE_IDS,
  P114_HOST_PACKAGING_SMOKE_SCHEMA,
  evaluateP114HostPackagingSmoke,
  verifyP114HostPackagingReceipt,
} from "./p114-host-packaging-smoke.ts";
import { P109_API_CONTRACT_SCHEMA } from "./p109-api-contract.ts";
import {
  P110_HANDOFF_SCHEMA,
  P110_HANDOFF_TRACK_IDS,
  buildDefaultP110RejectedTracks,
  buildDefaultP110UnmeasuredTracks,
  canonicalJson,
  compileHandoffLedger,
  sha256Hex,
  verifyEvidenceRef,
  verifyHandoffLedger,
  verifyP110Handoff,
  type EvidenceBindingResult,
  type EvidenceDigestRef,
  type HandoffLedgerResult,
  type LocalObservation,
  type PromoteInputState,
} from "./p110-handoff.ts";
import * as custodyModule from "./p110-custody.ts";
import * as recoveryModule from "./p110-recovery.ts";
import * as languageModule from "./p110-language.ts";
import * as decisionsModule from "./p110-decisions.ts";
import * as capacityModule from "./p110-capacity.ts";
import * as publicClaimsModule from "./p110-public-claims.ts";
import * as distributionModule from "./p110-distribution.ts";

export const P110_QUALIFICATION_SCHEMA = "cortex/p110-qualification@1" as const;
export const P110_QUALIFY_ARTIFACT_SCHEMA = "cortex/p110-qualify-artifact@1" as const;
export const P110_QUALIFY_COMPOSITION_SCHEMA = "cortex/p110-qualification-composition@1" as const;
export const P110_PRODUCT_FREEZE_SCHEMA = "cortex/p110-product-freeze@1" as const;
export const P110_WAVE_CLOSURE_IDS = [
  "p111_finalizer_parity",
  "p112_distributed_convergence",
  "p113_equivalence",
  "p114_host_packaging_smoke",
] as const;
export type P110WaveClosureId = (typeof P110_WAVE_CLOSURE_IDS)[number];
export const P110_ALLOWED_WRITE_ROOTS = ["/tmp/opencode"] as const;
export const P110_VOLATILE_PATH_KEYS = new Set([
  "workDir", "workRoot", "runDir", "tmpDir", "consumerDir",
  "bunConsumerRoot", "pythonConsumerRoot", "modulePath", "moduleRealpath",
]);
export const P110_TRACK_SCHEMAS: Readonly<Record<string, string>> = {
  p98_qualification: P98_QUALIFICATION_SCHEMA,
  custody: "cortex/p110-custody@1",
  recovery: "cortex/p110-recovery@1",
  language: "cortex/p110-language@1",
  decisions: "cortex/p110-decisions@1",
  capacity: "cortex/p110-capacity@1",
  public_claims: "cortex/p110-public-claims@1",
  distribution: "cortex/p110-distribution@1",
};
export const P110_WAVE_SCHEMAS: Readonly<Record<string, string>> = {
  p111_finalizer_parity: P111_FINALIZER_PARITY_SCHEMA,
  p112_distributed_convergence: P112_DISTRIBUTED_CONVERGENCE_SCHEMA,
  p113_equivalence: P113_EQUIVALENCE_SCHEMA,
  p114_host_packaging_smoke: P114_HOST_PACKAGING_SMOKE_SCHEMA,
};

export type TrackId = (typeof P110_HANDOFF_TRACK_IDS)[number];

export interface NormalizedTrackOutcome {
  trackId: string;
  status: "accepted" | "rejected" | "unmeasured";
  ok: boolean;
  reasons: string[];
  errors: string[];
  kind: LocalObservation["kind"];
  evidence: readonly EvidenceDigestRef[];
  report: unknown;
  observationIds: string[];
}

export interface P110TrackAdapter {
  trackId: string;
  moduleFile: string;
  run(input: unknown, ctx: { repoRoot: string; frozenTreeDigest: string; readEvidence: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined }): Promise<unknown> | unknown;
}

export interface P110TrackClosureEntry {
  trackId: TrackId;
  required: true;
  status: "accepted" | "rejected" | "unmeasured";
  schema: string | null;
  reportSha256: string | null;
  evidenceSha256: string | null;
  hardendedVerifierExport: string;
  verifierOk: boolean;
  reasons: string[];
}

export interface P110WaveClosureEntry {
  waveId: P110WaveClosureId;
  verifierExport: string;
  schema: string | null;
  receiptSha256: string | null;
  evidence: EvidenceDigestRef | null;
  verified: boolean;
  reasons: string[];
}

export interface P110QualificationComposition {
  schema: typeof P110_QUALIFY_COMPOSITION_SCHEMA;
  trackEntries: P110TrackClosureEntry[];
  waveEntries: P110WaveClosureEntry[];
  p98Accepted: boolean;
  handoffLedgerVerified: boolean;
  allRequiredTracksAccepted: boolean;
  allWaveVerifiersVerified: boolean;
  generalPromotionBlocked: true;
  unmeasuredTrackIds: string[];
  compositionDigest: string;
  errors: string[];
}

export interface P110ProductFreezeGuard {
  schema: typeof P110_PRODUCT_FREEZE_SCHEMA;
  allowedWriteRoots: string[];
  writesOnlyUnder: string;
  protectedTreeDigestsBefore: Record<string, string>;
  protectedTreeDigestsAfter: Record<string, string>;
  protectedTreesUnmodified: boolean;
  emittedArtifactPaths: string[];
  violations: string[];
}

export interface P110QualifyArtifact {
  schema: typeof P110_QUALIFY_ARTIFACT_SCHEMA;
  artifactSha256: string;
  qualificationSha256: string;
  qualification: P110QualificationReport;
  composition: P110QualificationComposition;
  productFreeze: P110ProductFreezeGuard;
}

export interface P110QualifyEmission {
  artifact: P110QualifyArtifact;
  bytes: string;
  byteLength: number;
  artifactSha256: string;
  reportSha256: string;
  fileSha256: string;
  outputPath: string | null;
  verified: boolean;
  errors: string[];
}

export interface P110ArtifactVerification {
  ok: boolean;
  errors: string[];
  artifactSha256: string;
  reportSha256: string;
  fileSha256: string;
  recomputedEvidence: Record<string, string>;
}

export interface P110QualificationOptions {
  repoRoot?: string;
  frozenTreeDigest?: string;
  p98Report?: Record<string, unknown>;
  trackInputs?: Partial<Record<string, unknown>>;
  trackOutcomes?: Partial<Record<string, NormalizedTrackOutcome>>;
  claimedScope?: "local_handoff" | "general_promotion";
  promotionStatement?: string;
  hostInput?: PromoteInputState;
  readerInput?: PromoteInputState;
  stressInput?: PromoteInputState;
  evidenceBytes?: Readonly<Record<string, string | Uint8Array>>;
  readEvidence?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
  skipExecutableTracks?: boolean;
  waveInputs?: Partial<Record<P110WaveClosureId, unknown>>;
  protectedRoots?: readonly string[];
  allowedWriteRoots?: readonly string[];
  artifactOutputPath?: string;
  verifyProtectedRoots?: boolean;
}

export interface P110QualificationReport {
  schema: typeof P110_QUALIFICATION_SCHEMA;
  ok: boolean;
  frozenTreeDigest: string | null;
  integrityPassed: boolean;
  localEngineeringHandoffReady: boolean;
  releaseFreeLocalHandoff: boolean;
  canonicalPromotionEligible: false;
  generalPromotionEligible: false;
  acceptedTracks: string[];
  rejectedTracks: string[];
  unmeasuredTracks: string[];
  ledger: HandoffLedgerResult;
  checks: Record<string, unknown>;
  evidenceBindings: readonly EvidenceBindingResult[];
  errors: string[];
  composition: P110QualificationComposition;
  productFreeze: P110ProductFreezeGuard;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const isRec = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isAbsoluteTempPath(value: string): boolean {
  const normalized = value.replace(/\\/gu, "/");
  return normalized.startsWith("/tmp/") || normalized.startsWith("/var/tmp/");
}

function cloneProjected(value: unknown, keyName: string | null, seen: WeakSet<object>): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in report projection");
    return value;
  }
  if (typeof value === "string") {
    if (keyName !== null && P110_VOLATILE_PATH_KEYS.has(keyName) && isAbsoluteTempPath(value)) {
      return "<volatile>";
    }
    return value;
  }
  if (typeof value === "boolean") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error("cycle in report projection");
    seen.add(value);
    const out = value.map((entry) => {
      const projected = cloneProjected(entry, null, seen);
      return projected === undefined ? null : projected;
    });
    seen.delete(value);
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new Error("cycle in report projection");
    seen.add(value);
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const projected = cloneProjected(record[key], key, seen);
      if (projected !== undefined) out[key] = projected;
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

export function canonicalP110QualifyJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (input === undefined) return undefined;
    if (input === null) return null;
    if (typeof input === "number") {
      if (!Number.isFinite(input)) throw new Error("canonical qualify JSON rejects non-finite numbers");
      return input;
    }
    if (typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "bigint") return String(input);
    if (input instanceof Uint8Array) return Buffer.from(input).toString("base64");
    if (Array.isArray(input)) {
      if (seen.has(input)) throw new Error("canonical qualify JSON rejects cycles");
      seen.add(input);
      const out = input.map((entry) => {
        const normalized = normalize(entry);
        return normalized === undefined ? null : normalized;
      });
      seen.delete(input);
      return out;
    }
    if (typeof input === "object") {
      if (seen.has(input)) throw new Error("canonical qualify JSON rejects cycles");
      seen.add(input);
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        const normalized = normalize(record[key]);
        if (normalized !== undefined) out[key] = normalized;
      }
      seen.delete(input);
      return out;
    }
    return String(input);
  };
  const normalized = normalize(value);
  return JSON.stringify(normalized === undefined ? null : normalized);
}

export function projectDeterministicReport(trackId: string, report: unknown): unknown {
  void trackId;
  const seen = new WeakSet<object>();
  return cloneProjected(report, null, seen);
}

export function serializeTrackEvidence(
  trackId: string,
  report: unknown,
  frozenTreeDigest: string,
): EvidenceDigestRef {
  const projected = projectDeterministicReport(trackId, report ?? null);
  const bytes = canonicalP110QualifyJson(projected);
  return {
    path: `evals/reproduce/evidence/w110/${trackId}.json`,
    sha256: sha256Hex(bytes),
    treeDigest: frozenTreeDigest,
    kind: "report",
    bytes,
  };
}

const TRACK_VERIFIER_EXPORTS: Record<TrackId, string> = {
  p98_qualification: "runLocalQualification",
  custody: "verifyCustody",
  recovery: "verifyRecoveryConvergence",
  language: "verifyLanguageMatrixWithQuantityParity",
  decisions: "verifyP110Decisions",
  capacity: "verifyServiceCapacity",
  public_claims: "verifyPublicClaims",
  distribution: "verifyDistributionEvidence",
};

export function verifyTrackOutcomeStrict(
  trackId: TrackId,
  outcome: NormalizedTrackOutcome | null,
  ctx: { frozenTreeDigest: string; readEvidence?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined },
): { ok: boolean; errors: string[]; schema: string | null; reportSha256: string | null; evidenceSha256: string | null } {
  const errors: string[] = [];
  if (outcome === null || !isRec(outcome)) {
    return { ok: false, errors: ["track outcome missing"], schema: null, reportSha256: null, evidenceSha256: null };
  }
  if (outcome.trackId !== trackId) errors.push(`trackId mismatch: ${String(outcome.trackId)} != ${trackId}`);
  if (outcome.status !== "accepted" || outcome.ok !== true) errors.push(`track ${trackId} is ${outcome.status}, not accepted`);
  const report = outcome.report;
  let schema: string | null = null;
  if (isRec(report)) {
    if (typeof report["schema"] === "string") schema = report["schema"];
    else if (isRec(report["manifest"]) && typeof report["manifest"]["schema"] === "string") {
      schema = report["manifest"]["schema"];
    }
  }
  if (schema !== P110_TRACK_SCHEMAS[trackId]) {
    errors.push(`track ${trackId} schema ${String(schema)} != ${P110_TRACK_SCHEMAS[trackId]}`);
  }
  if (isRec(report)) {
    for (const key of ["errors", "reasons", "failedGates"]) {
      const value = report[key];
      if (Array.isArray(value) && value.length > 0) errors.push(`track ${trackId} report ${key} non-empty`);
    }
    if (report["ok"] === false || report["passed"] === false || report["verdict"] === "BLOCK" || report["decision"] === "block") {
      errors.push(`track ${trackId} report signals failure`);
    }
  }
  let reportSha256: string | null = null;
  try {
    reportSha256 = sha256Hex(canonicalP110QualifyJson(projectDeterministicReport(trackId, report ?? null)));
  } catch (error) {
    errors.push(`track ${trackId} report projection failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let evidenceSha256: string | null = null;
  if (!Array.isArray(outcome.evidence) || outcome.evidence.length === 0) {
    errors.push(`track ${trackId} missing digest-bound evidence`);
  } else {
    const ref = outcome.evidence[0];
    evidenceSha256 = ref?.sha256 ?? null;
    const binding = verifyEvidenceRef(ref, ctx.frozenTreeDigest, ctx.readEvidence);
    if (!binding.ok) errors.push(`track ${trackId} evidence invalid: ${binding.errors.join("; ")}`);
    if (reportSha256 !== null && ref?.sha256 !== reportSha256) {
      errors.push(`track ${trackId} evidence sha256 ${String(ref?.sha256)} != canonical report sha256 ${reportSha256}`);
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], schema, reportSha256, evidenceSha256 };
}

export async function verifyWaveClosureEntry(
  waveId: P110WaveClosureId,
  input: unknown,
  ctx: { frozenTreeDigest: string },
): Promise<P110WaveClosureEntry> {
  const reasons: string[] = [];
  let receipt: unknown = input;
  let schema: string | null = isRec(receipt) && typeof receipt["schema"] === "string" ? receipt["schema"] : null;
  let verifierExport = "";
  try {
    if (waveId === "p111_finalizer_parity") {
      verifierExport = "verifyP111FinalizerParity";
      if (!(schema === P111_FINALIZER_PARITY_SCHEMA)) {
        if (!isRec(input)) throw new Error("p111 wave input must be a receipt or options object");
        receipt = await runP111FinalizerParity(input as unknown as Parameters<typeof runP111FinalizerParity>[0]);
        schema = isRec(receipt) && typeof receipt["schema"] === "string" ? receipt["schema"] : null;
      }
      const verified = verifyP111FinalizerParity(receipt as unknown as Parameters<typeof verifyP111FinalizerParity>[0]);
      if (!verified.ok || !verified.passed) reasons.push(...verified.reasons);
      if (isRec(receipt) && (receipt["ok"] !== true || receipt["passed"] !== true)) reasons.push("p111 receipt not ok/passed");
      if (Array.isArray(receipt && isRec(receipt) ? receipt["reasons"] : undefined) && isRec(receipt) && (receipt["reasons"] as unknown[]).length > 0) reasons.push("p111 receipt reasons non-empty");
    } else if (waveId === "p112_distributed_convergence") {
      verifierExport = "verifyP112DistributedConvergenceReceipt";
      if (!(schema === P112_DISTRIBUTED_CONVERGENCE_SCHEMA)) {
        receipt = await runP112DistributedConvergence(isRec(input) ? (input as Parameters<typeof runP112DistributedConvergence>[0]) : {});
        schema = isRec(receipt) && typeof receipt["schema"] === "string" ? receipt["schema"] : null;
      }
      const verified = verifyP112DistributedConvergenceReceipt(receipt);
      if (!verified.ok || !verified.valid) reasons.push(...verified.reasons);
      if (isRec(receipt) && (receipt["ok"] !== true || receipt["passed"] === false)) reasons.push("p112 receipt not ok");
    } else if (waveId === "p113_equivalence") {
      verifierExport = "verifyP113EquivalenceReceipt";
      if (!(schema === P113_EQUIVALENCE_SCHEMA)) {
        receipt = evaluateP113Equivalence(input);
        schema = isRec(receipt) && typeof receipt["schema"] === "string" ? receipt["schema"] : null;
      }
      const verified = verifyP113EquivalenceReceipt(receipt);
      if (!verified.ok || !verified.valid) reasons.push(...verified.reasons);
      if (isRec(receipt)) {
        if (receipt["schema"] !== P113_EQUIVALENCE_SCHEMA) reasons.push("p113 schema mismatch");
        if (receipt["admit"] !== true) reasons.push("p113 admit must be true (reject retain_parent)");
        if (receipt["decision"] !== "accept_candidate") reasons.push("p113 decision must be accept_candidate");
        if (receipt["parentSeal"] !== P113_PARENT_SEAL) reasons.push("p113 parentSeal mismatch");
        if (receipt["parentCommit"] !== P113_PARENT_COMMIT) reasons.push("p113 parentCommit mismatch");
        if (!Array.isArray(receipt["reasons"]) || (receipt["reasons"] as unknown[]).length > 0) reasons.push("p113 reasons non-empty");
        for (const gateId of P113_EQUIVALENCE_GATE_IDS) {
          const gates = isRec(receipt["gates"]) ? (receipt["gates"] as Record<string, unknown>) : {};
          const gate = isRec(gates[gateId]) ? (gates[gateId] as Record<string, unknown>) : undefined;
          if (!gate || gate["status"] !== "pass" || gate["ok"] !== true || gate["passed"] !== true) {
            reasons.push(`p113 gate ${gateId} must pass explicitly`);
          }
        }
      }
    } else if (waveId === "p114_host_packaging_smoke") {
      verifierExport = "verifyP114HostPackagingReceipt";
      if (!(schema === P114_HOST_PACKAGING_SMOKE_SCHEMA)) {
        receipt = evaluateP114HostPackagingSmoke(input);
        schema = isRec(receipt) && typeof receipt["schema"] === "string" ? receipt["schema"] : null;
      }
      const verified = verifyP114HostPackagingReceipt(receipt);
      if (!verified.ok || !verified.valid) reasons.push(...verified.reasons);
      if (isRec(receipt)) {
        if (receipt["schema"] !== P114_HOST_PACKAGING_SMOKE_SCHEMA) reasons.push("p114 schema mismatch");
        if (receipt["admit"] !== true || receipt["decision"] !== "accept_candidate") reasons.push("p114 receipt not admitted");
        const gates = receipt["gates"];
        const gateIds = isRec(gates) ? Object.keys(gates) : [];
        if (!P114_GATE_IDS.every((id) => gateIds.includes(id)) || gateIds.length !== P114_GATE_COUNT) reasons.push("p114 gates must contain exactly six ids");
      }
    } else {
      reasons.push(`unknown wave closure id ${String(waveId)}`);
    }
  } catch (error) {
    reasons.push(`wave ${waveId} run failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (schema !== P110_WAVE_SCHEMAS[waveId]) {
    reasons.push(`wave ${waveId} schema ${String(schema)} != ${P110_WAVE_SCHEMAS[waveId]}`);
  }
  let evidence: EvidenceDigestRef | null = null;
  let receiptSha256: string | null = null;
  try {
    const projected = projectDeterministicReport(waveId, receipt ?? null);
    const bytes = canonicalP110QualifyJson(projected);
    receiptSha256 = sha256Hex(bytes);
    evidence = {
      path: `evals/reproduce/evidence/w115/${waveId}.json`,
      sha256: receiptSha256,
      treeDigest: ctx.frozenTreeDigest,
      kind: "receipt",
      bytes,
    };
  } catch (error) {
    reasons.push(`wave ${waveId} receipt projection failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const verified = reasons.length === 0 && evidence !== null;
  return {
    waveId,
    verifierExport,
    schema,
    receiptSha256,
    evidence,
    verified,
    reasons: [...new Set(reasons)],
  };
}

export function buildP110QualificationComposition(
  outcomes: Record<TrackId, NormalizedTrackOutcome>,
  waveEntries: readonly P110WaveClosureEntry[],
  ledger: HandoffLedgerResult,
  ledgerVerified: boolean,
  extraUnmeasuredIds: readonly string[] = [],
): P110QualificationComposition {
  const errors: string[] = [];
  const trackEntries: P110TrackClosureEntry[] = [];
  for (const trackId of P110_HANDOFF_TRACK_IDS) {
    const outcome = outcomes[trackId] ?? null;
    const report = outcome?.report ?? null;
    let schema: string | null = null;
    if (isRec(report)) {
      if (typeof report["schema"] === "string") schema = report["schema"];
      else if (isRec(report["manifest"]) && typeof report["manifest"]["schema"] === "string") schema = report["manifest"]["schema"];
    }
    const strict = verifyTrackOutcomeStrict(trackId, outcome, { frozenTreeDigest: ledger.frozenTreeDigest ?? "" });
    let reportSha256: string | null = null;
    try {
      reportSha256 = sha256Hex(canonicalP110QualifyJson(projectDeterministicReport(trackId, report)));
    } catch (error) {
      errors.push(`track ${trackId} report hash failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const entry: P110TrackClosureEntry = {
      trackId,
      required: true,
      status: outcome?.status ?? "unmeasured",
      schema,
      reportSha256,
      evidenceSha256: outcome?.evidence?.[0]?.sha256 ?? null,
      hardendedVerifierExport: TRACK_VERIFIER_EXPORTS[trackId],
      verifierOk: strict.ok,
      reasons: strict.ok ? [] : strict.errors,
    };
    if (!strict.ok) errors.push(...strict.errors.map((reason) => `track ${trackId}: ${reason}`));
    if (outcome?.status === "accepted" && reportSha256 !== null && outcome.evidence?.[0]?.sha256 !== reportSha256) {
      // verifyTrackOutcomeStrict already records mismatch; keep deterministic reason if somehow missed.
      errors.push(`track ${trackId}: evidence binding mismatch`);
    }
    trackEntries.push(entry);
  }
  for (const wave of waveEntries) {
    if (!wave.verified) errors.push(...wave.reasons.map((reason) => `wave ${wave.waveId}: ${reason}`));
  }
  const unmeasuredSet = new Set<string>([
    ...P110_REQUIRED_UNMEASURED_IDS,
    ...P98_UNMEASURED_TRACKS.map(String),
    ...extraUnmeasuredIds,
    ...ledger.unmeasuredTracks.map((entry) => entry.trackId),
  ]);
  const p98Accepted = trackEntries.find((entry) => entry.trackId === "p98_qualification")?.verifierOk === true;
  const allRequiredTracksAccepted = trackEntries.every((entry) => entry.verifierOk && entry.status === "accepted");
  const allWaveVerifiersVerified = P110_WAVE_CLOSURE_IDS.every((waveId) => {
    const entry = waveEntries.find((candidate) => candidate.waveId === waveId);
    return entry?.verified === true;
  });
  const body = {
    schema: P110_QUALIFY_COMPOSITION_SCHEMA,
    trackEntries,
    waveEntries: [...waveEntries],
    p98Accepted,
    handoffLedgerVerified: ledgerVerified,
    allRequiredTracksAccepted,
    allWaveVerifiersVerified,
    generalPromotionBlocked: true as const,
    unmeasuredTrackIds: [...unmeasuredSet].sort(),
    errors: [...new Set(errors)].sort(),
  };
  const compositionDigest = sha256Hex(canonicalP110QualifyJson(body));
  return { ...body, compositionDigest };
}

const P110_REQUIRED_UNMEASURED_IDS = [
  "rust_native_uncompiled",
  "docker_unclaimed",
  "external_dataset_longmemeval",
  "pinned_reader_and_human_judge_calibration",
  "third_party_host_utility",
  "full_30min_60k_352k_stress",
] as const;

export function snapshotProtectedTrees(roots: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const root of roots) {
    const absolute = resolve(root);
    out[absolute] = computeReferenceTreeDigest(absolute).treeDigest;
  }
  return out;
}

export function assertAllowedWritePath(
  targetPath: string,
  allowedWriteRoots: readonly string[],
  protectedRoots: readonly string[],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return { ok: false, errors: ["targetPath must be a non-empty string"] };
  }
  const absolute = resolve(targetPath);
  const contained = (root: string, candidate: string): boolean => {
    const rel = relative(resolve(root), candidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const isTempRoot = (root: string): boolean => {
    const normalized = resolve(root).replace(/\\/gu, "/");
    return normalized.startsWith("/tmp/") || normalized.startsWith("/var/tmp/");
  };
  if (!allowedWriteRoots.some((root) => isTempRoot(root) && contained(root, absolute))) {
    errors.push(`emission path ${absolute} is outside allowed write roots (${allowedWriteRoots.join(", ")})`);
  }
  for (const protectedRoot of protectedRoots) {
    if (contained(protectedRoot, absolute)) {
      errors.push(`emission path ${absolute} resolves inside protected root ${resolve(protectedRoot)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function verifyProductFreezePaths(changedPaths: readonly string[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(changedPaths)) return { ok: false, errors: ["changedPaths must be an array"] };
  for (const path of changedPaths) {
    if (typeof path !== "string" || path.trim().length === 0) {
      errors.push("changed path invalid");
      continue;
    }
    const slashed = path.replace(/\\/gu, "/");
    if (slashed.includes("\0")) {
      errors.push(`product freeze violation: NUL byte in changed path: ${JSON.stringify(path)}`);
      continue;
    }
    if (isAbsolute(path) || slashed.startsWith("/") || /^[A-Za-z]:\//u.test(slashed)) {
      errors.push(`product freeze violation: absolute changed path rejected: ${slashed}`);
      continue;
    }
    const segments = slashed
      .replace(/^\.\//u, "")
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.includes("..")) {
      errors.push(`product freeze violation: path traversal segment rejected: ${slashed}`);
      continue;
    }
    const normalized = segments.join("/");
    if (!(normalized === "evals/reproduce" || normalized.startsWith("evals/reproduce/"))) {
      errors.push(`product freeze violation: Wave 115 changed path outside evals/reproduce/: ${normalized}`);
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] };
}

export function verifyProductFreezeGuard(
  guard: unknown,
  options: { changedPaths?: readonly string[]; protectedRoots?: readonly string[] } = {},
): { ok: boolean; errors: string[]; protectedTreesUnmodified: boolean; violations: string[] } {
  const errors: string[] = [];
  if (!isRec(guard)) {
    return { ok: false, errors: ["productFreeze guard missing"], protectedTreesUnmodified: false, violations: [] };
  }
  if (guard["schema"] !== P110_PRODUCT_FREEZE_SCHEMA) errors.push("productFreeze schema mismatch");
  const allowedRoots = Array.isArray(guard["allowedWriteRoots"]) ? (guard["allowedWriteRoots"] as unknown[]) : [];
  if (allowedRoots.length === 0) errors.push("allowedWriteRoots must be non-empty");
  const writesOnlyUnder = guard["writesOnlyUnder"];
  if (typeof writesOnlyUnder !== "string" || !isAbsoluteTempPath(writesOnlyUnder)) {
    errors.push("writesOnlyUnder must be an absolute temp path");
  }
  const before = isRec(guard["protectedTreeDigestsBefore"]) ? (guard["protectedTreeDigestsBefore"] as Record<string, unknown>) : null;
  const after = isRec(guard["protectedTreeDigestsAfter"]) ? (guard["protectedTreeDigestsAfter"] as Record<string, unknown>) : null;
  let unmodified = before !== null && after !== null && guard["protectedTreesUnmodified"] === true;
  if (!before || !after) errors.push("protectedTreeDigests before/after maps missing");
  else if (canonicalP110QualifyJson(before) !== canonicalP110QualifyJson(after)) {
    unmodified = false;
    errors.push("protected tree digests changed before/after emission");
  }
  if (guard["protectedTreesUnmodified"] !== true) errors.push("protectedTreesUnmodified must be true");
  if (options.protectedRoots !== undefined && options.protectedRoots.length > 0) {
    try {
      const now = snapshotProtectedTrees(options.protectedRoots);
      if (before && canonicalP110QualifyJson(now) !== canonicalP110QualifyJson(before)) {
        unmodified = false;
        errors.push("protected tree digest drifted from live snapshot");
      }
    } catch (error) {
      unmodified = false;
      errors.push(`protected tree snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const emittedPaths = Array.isArray(guard["emittedArtifactPaths"]) ? (guard["emittedArtifactPaths"] as unknown[]) : [];
  for (const emitted of emittedPaths) {
    if (typeof emitted !== "string") {
      errors.push("emittedArtifactPaths entry invalid");
      continue;
    }
    if (!allowedRoots.some((root) => typeof root === "string" && (resolve(emitted).startsWith(resolve(root).replace(/\/?$/u, "/")) || resolve(emitted) === resolve(root)))) {
      errors.push(`emitted artifact path outside allowed write roots: ${emitted}`);
    }
    if (options.protectedRoots?.some((root) => resolve(emitted).startsWith(resolve(root).replace(/\/?$/u, "/")))) {
      errors.push(`emitted artifact path inside protected root: ${emitted}`);
    }
  }
  const violations = Array.isArray(guard["violations"]) ? (guard["violations"] as unknown[]).map(String) : null;
  if (violations === null) errors.push("violations must be an array");
  else if (violations.length > 0) {
    for (const violation of violations) errors.push(`productFreeze violation: ${violation}`);
  }
  let changedOk = true;
  if (options.changedPaths !== undefined) {
    const pathCheck = verifyProductFreezePaths(options.changedPaths);
    if (!pathCheck.ok) {
      changedOk = false;
      errors.push(...pathCheck.errors);
    }
  }
  const unique = [...new Set(errors)];
  return {
    ok: unique.length === 0 && unmodified && changedOk,
    errors: unique,
    protectedTreesUnmodified: unmodified,
    violations: violations ?? [],
  };
}

export const productFreeze = {
  schema: P110_PRODUCT_FREEZE_SCHEMA,
  verifyGuard: verifyProductFreezeGuard,
  verifyChangedPaths: verifyProductFreezePaths,
  snapshot: snapshotProtectedTrees,
};

export function buildP110QualifyArtifact(
  report: P110QualificationReport,
  input: {
    qualification?: P110QualificationReport;
    composition?: P110QualificationComposition;
    productFreeze?: P110ProductFreezeGuard;
  } = {},
): P110QualifyArtifact {
  const qualification = input.qualification ?? report;
  const composition = input.composition ?? report.composition;
  const guard = input.productFreeze ?? report.productFreeze;
  const qualificationSha256 = sha256Hex(canonicalP110QualifyJson(qualification));
  const compositionDigest = sha256Hex(canonicalP110QualifyJson({ ...composition, compositionDigest: undefined }));
  const body = {
    schema: P110_QUALIFY_ARTIFACT_SCHEMA,
    qualificationSha256,
    qualification,
    composition: { ...composition, compositionDigest },
    productFreeze: guard,
  };
  const artifactSha256 = sha256Hex(canonicalP110QualifyJson(body));
  return { ...body, artifactSha256 } as P110QualifyArtifact;
}

export function verifyP110QualificationArtifact(
  artifactOrText: unknown,
  options: { emittedBytes?: string; outputPath?: string; protectedRoots?: readonly string[]; changedPaths?: readonly string[] } = {},
): P110ArtifactVerification {
  const errors: string[] = [];
  let artifact: unknown = artifactOrText;
  let fileSha256 = "";
  if (typeof artifactOrText === "string") {
    fileSha256 = sha256Hex(artifactOrText);
    if (!artifactOrText.endsWith("\n")) errors.push("artifact text must end with newline");
    try {
      artifact = JSON.parse(artifactOrText) as unknown;
    } catch (error) {
      return { ok: false, errors: [`artifact JSON malformed: ${error instanceof Error ? error.message : String(error)}`], artifactSha256: "", reportSha256: "", fileSha256, recomputedEvidence: {} };
    }
  } else if (options.emittedBytes !== undefined) {
    fileSha256 = sha256Hex(options.emittedBytes);
  }
  if (!isRec(artifact)) {
    return { ok: false, errors: [...errors, "qualify artifact must be an object"], artifactSha256: "", reportSha256: "", fileSha256, recomputedEvidence: {} };
  }
  if (artifact["schema"] !== P110_QUALIFY_ARTIFACT_SCHEMA) errors.push("qualify artifact schema mismatch");
  const qualification = artifact["qualification"];
  const composition = artifact["composition"];
  const guard = artifact["productFreeze"];
  let reportSha256 = "";
  let expectedArtifactSha = "";
  let recomputedEvidence: Record<string, string> = {};
  try {
    const canonical = canonicalP110QualifyJson(artifact);
    if (typeof artifactOrText === "string") {
      const parsed = JSON.parse(artifactOrText) as unknown;
      if (canonical !== canonicalP110QualifyJson(parsed)) errors.push("artifact canonical re-emission mismatch");
      if (options.emittedBytes !== undefined && options.emittedBytes !== artifactOrText) errors.push("artifact emitted bytes mismatch");
    }
    if (!isRec(qualification)) {
      errors.push("qualification report missing");
    } else {
      reportSha256 = sha256Hex(canonicalP110QualifyJson(qualification));
      if (artifact["qualificationSha256"] !== reportSha256) errors.push("qualificationSha256 mismatch");
      if (isRec(qualification["evidenceBindings"])) {
        // evidenceBindings is array; handle below
      }
      if (Array.isArray((qualification as Record<string, unknown>)["evidenceBindings"])) {
        const map: Record<string, string> = {};
        for (const binding of (qualification as Record<string, unknown>)["evidenceBindings"] as unknown[]) {
          if (!isRec(binding)) continue;
          const ref = isRec(binding["ref"]) ? (binding["ref"] as Record<string, unknown>) : undefined;
          if (ref && typeof ref["path"] === "string" && typeof ref["sha256"] === "string") {
            map[ref["path"]] = ref["sha256"];
          }
        }
        recomputedEvidence = map;
      }
    }
    if (!isRec(composition)) {
      errors.push("composition missing");
    } else {
      const { compositionDigest: _ignored, ...rest } = composition as Record<string, unknown>;
      void _ignored;
      const expectedComposition = sha256Hex(canonicalP110QualifyJson(rest));
      if (composition["compositionDigest"] !== expectedComposition) errors.push("compositionDigest mismatch");
    }
    const freeze = verifyProductFreezeGuard(guard, {
      ...(options.protectedRoots !== undefined ? { protectedRoots: options.protectedRoots } : {}),
      ...(options.changedPaths !== undefined ? { changedPaths: options.changedPaths } : {}),
    });
    errors.push(...freeze.errors);
    if (!isRec(guard)) errors.push("productFreeze guard missing");
    const body: Record<string, unknown> = { ...artifact };
    delete body["artifactSha256"];
    expectedArtifactSha = sha256Hex(canonicalP110QualifyJson(body));
    if (artifact["artifactSha256"] !== expectedArtifactSha) errors.push("artifactSha256 mismatch");
    if (typeof artifactOrText === "string") {
      const expectedBytes = `${canonical}\n`;
      if (artifactOrText !== expectedBytes) errors.push("artifact bytes are not canonical JSON + LF");
      if (fileSha256 !== sha256Hex(expectedBytes)) errors.push("artifact fileSha256 mismatch");
    }
    if (options.emittedBytes !== undefined) {
      if (!options.emittedBytes.endsWith("\n")) errors.push("emitted bytes missing LF");
      if (canonicalP110QualifyJson(JSON.parse(options.emittedBytes) as unknown) !== canonical) {
        errors.push("emitted bytes differ from artifact");
      }
    }
  } catch (error) {
    errors.push(`artifact verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const unique = [...new Set(errors)];
  return {
    ok: unique.length === 0,
    errors: unique,
    artifactSha256: typeof artifact["artifactSha256"] === "string" ? artifact["artifactSha256"] : expectedArtifactSha,
    reportSha256,
    fileSha256,
    recomputedEvidence,
  };
}

export function emitP110QualificationArtifact(
  artifact: P110QualifyArtifact,
  outputPath: string | null,
  options: {
    allowedWriteRoots?: readonly string[];
    protectedRoots?: readonly string[];
    expectedCanonicalBytes?: string;
  } = {},
): P110QualifyEmission {
  const errors: string[] = [];
  let bytes = "";
  let artifactSha256 = "";
  let reportSha256 = "";
  let verified = false;
  let fileSha256 = "";
  const allowedWriteRoots = options.allowedWriteRoots ?? P110_ALLOWED_WRITE_ROOTS;
  const protectedRoots = options.protectedRoots ?? [];
  if (outputPath !== null) {
    const allowed = assertAllowedWritePath(outputPath, allowedWriteRoots, protectedRoots);
    if (!allowed.ok) errors.push(...allowed.errors);
  }
  try {
    bytes = `${canonicalP110QualifyJson(artifact)}\n`;
    artifactSha256 = artifact.artifactSha256;
    reportSha256 = sha256Hex(canonicalP110QualifyJson(artifact.qualification));
    fileSha256 = sha256Hex(bytes);
    if (options.expectedCanonicalBytes !== undefined && options.expectedCanonicalBytes !== bytes) {
      errors.push("canonical emission bytes differ from expected repeated run");
    }
    if (outputPath !== null && errors.length === 0) {
      mkdirSync(dirname(resolve(outputPath)), { recursive: true });
      writeFileSync(resolve(outputPath), bytes, "utf8");
      const onDisk = readFileSync(resolve(outputPath));
      fileSha256 = sha256Hex(onDisk);
      if (onDisk.toString("utf8") !== bytes) errors.push("written artifact bytes differ from canonical bytes");
    }
    const verification = verifyP110QualificationArtifact(artifact, {
      emittedBytes: options.expectedCanonicalBytes !== undefined ? undefined : bytes,
      protectedRoots,
    });
    errors.push(...verification.errors);
    if (options.expectedCanonicalBytes !== undefined) {
      const byteCheck = verifyP110QualificationArtifact(bytes, { protectedRoots });
      errors.push(...byteCheck.errors);
    }
    verified = errors.length === 0;
  } catch (error) {
    errors.push(`artifact emission failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    artifact,
    bytes,
    byteLength: Buffer.byteLength(bytes, "utf8"),
    artifactSha256,
    reportSha256,
    fileSha256,
    outputPath,
    verified,
    errors: [...new Set(errors)],
  };
}

export function normalizeTrackReport(
  trackId: string,
  rawReport: unknown,
  options: {
    frozenTreeDigest: string;
    sourceBytes?: string | Uint8Array;
    readEvidence?: (ref: EvidenceDigestRef) => string | Uint8Array | null | undefined;
  },
): NormalizedTrackOutcome {
  const reasons: string[] = [];
  const errors: string[] = [];
  if (rawReport === null || rawReport === undefined) {
    return {
      trackId, status: "unmeasured", ok: false,
      reasons: [`missing_track_input:${trackId}`], errors: [`missing_track_input:${trackId}`],
      kind: "local_fixture_diagnostic", evidence: [], report: null, observationIds: [],
    };
  }
  const report = rawReport;
  const okFlag =
    isRec(report) &&
    (report["ok"] === true ||
      report["passed"] === true ||
      report["integrityPassed"] === true ||
      report["decision"] === "pass" ||
      report["verdict"] === "PASS");
  const explicitFail =
    isRec(report) &&
    (report["ok"] === false ||
      report["passed"] === false ||
      report["decision"] === "block" ||
      report["verdict"] === "BLOCK");
  const reportErrors: string[] = [];
  if (isRec(report)) {
    for (const key of ["errors", "reasons", "reasonCodes"]) {
      const value = report[key];
      if (Array.isArray(value)) for (const item of value) reportErrors.push(String(item));
    }
  }
  if (!okFlag || explicitFail) {
    reasons.push(...(reportErrors.length > 0 ? reportErrors : [`track report failed: ${trackId}`]));
    return {
      trackId, status: "rejected", ok: false, reasons,
      errors: reasons, kind: "local_product_observation", evidence: [], report, observationIds: [],
    };
  }
  const ref = serializeTrackEvidence(trackId, report, options.frozenTreeDigest);
  const binding = verifyEvidenceRef(
    ref,
    options.frozenTreeDigest,
    options.readEvidence ?? ((candidate) => candidate.bytes),
  );
  if (!binding.ok) {
    reasons.push(`missing_digest_bound_evidence:${trackId}`, ...binding.errors);
    return {
      trackId, status: "rejected", ok: false, reasons,
      errors: reasons, kind: "local_product_observation",
      evidence: [ref], report, observationIds: [],
    };
  }
  const sourceKind = isRec(report) && typeof report["controlKind"] === "string" && report["controlKind"].startsWith("local-")
    ? "local_fixture_diagnostic"
    : "local_product_observation";
  const kind: LocalObservation["kind"] = sourceKind === "local_fixture_diagnostic" && trackId !== "p98_qualification"
    ? "local_product_observation"
    : "local_product_observation";
  return {
    trackId, status: "accepted", ok: true, reasons: [], errors: [],
    kind, evidence: [ref], report, observationIds: [`obs-${trackId}`],
  };
}

function adapterFor(trackId: string): P110TrackAdapter {
  const map: Record<string, { moduleFile: string; run: P110TrackAdapter["run"] }> = {
    custody: {
      moduleFile: "evals/reproduce/src/p110-custody.ts",
      run: (input) => (custodyModule as unknown as { verifyCustody: (v: unknown) => unknown }).verifyCustody(input),
    },
    recovery: {
      moduleFile: "evals/reproduce/src/p110-recovery.ts",
      run: (input) => {
        if (isRec(input) && input["schedule"] !== undefined && input["receipt"] !== undefined) {
          return recoveryModule.verifyRecoveryConvergence(input as unknown as Parameters<typeof recoveryModule.verifyRecoveryConvergence>[0]);
        }
        return recoveryModule.verifyRecoveryScheduleReceipt(
          input as Parameters<typeof recoveryModule.verifyRecoveryScheduleReceipt>[0],
          (input as Record<string, unknown>)["receipt"] as Parameters<typeof recoveryModule.verifyRecoveryScheduleReceipt>[1],
        );
      },
    },
    language: {
      moduleFile: "evals/reproduce/src/p110-language.ts",
      run: (input) => languageModule.verifyLanguageMatrix(input as Parameters<typeof languageModule.verifyLanguageMatrix>[0]),
    },
    decisions: {
      moduleFile: "evals/reproduce/src/p110-decisions.ts",
      run: (input) => decisionsModule.verifyP110Decisions(input as Parameters<typeof decisionsModule.verifyP110Decisions>[0]),
    },
    capacity: {
      moduleFile: "evals/reproduce/src/p110-capacity.ts",
      run: (input) => {
        if (isRec(input) && Array.isArray(input["runs"])) {
          return capacityModule.verifyServiceCapacity(input as unknown as Parameters<typeof capacityModule.verifyServiceCapacity>[0]);
        }
        return capacityModule.evaluateP110Capacity(input as Parameters<typeof capacityModule.evaluateP110Capacity>[0]);
      },
    },
    public_claims: {
      moduleFile: "evals/reproduce/src/p110-public-claims.ts",
      run: (input) => publicClaimsModule.verifyPublicClaims(input),
    },
    distribution: {
      moduleFile: "evals/reproduce/src/p110-distribution.ts",
      run: (input) => distributionModule.verifyDistributionEvidence(input as Parameters<typeof distributionModule.verifyDistributionEvidence>[0]),
    },
  };
  const entry = map[trackId];
  if (!entry) {
    return { trackId, moduleFile: "", run: () => { throw new Error(`missing_sibling_export:${trackId}`); } };
  }
  return { trackId, moduleFile: entry.moduleFile, run: entry.run };
}

export async function collectP110TrackOutcomes(
  options: P110QualificationOptions,
  frozenTreeDigest: string,
): Promise<Record<TrackId, NormalizedTrackOutcome>> {
  const outcomes = {} as Record<TrackId, NormalizedTrackOutcome>;
  for (const trackId of P110_HANDOFF_TRACK_IDS) {
    if (trackId === "p98_qualification") continue;
    const injected = options.trackOutcomes?.[trackId];
    if (injected !== undefined) {
      outcomes[trackId] = injected;
      continue;
    }
    const input = options.trackInputs?.[trackId];
    if (input === undefined || options.skipExecutableTracks === true) {
      outcomes[trackId] = normalizeTrackReport(trackId, null, { frozenTreeDigest });
      continue;
    }
    try {
      const adapter = adapterFor(trackId);
      const report = await adapter.run(input, {
        repoRoot: options.repoRoot ?? ".",
        frozenTreeDigest,
        readEvidence: options.readEvidence ?? ((ref) => ref.bytes),
      });
      outcomes[trackId] = normalizeTrackReport(trackId, report, {
        frozenTreeDigest,
        readEvidence: options.readEvidence,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const missing = /is not a function|missing_sibling_export|undefined/i.test(message);
      outcomes[trackId] = missing
        ? {
            trackId, status: "unmeasured", ok: false,
            reasons: [`missing_sibling_export:${trackId}`, message],
            errors: [`missing_sibling_export:${trackId}`],
            kind: "local_fixture_diagnostic", evidence: [], report: null, observationIds: [],
          }
        : {
            trackId, status: "rejected", ok: false, reasons: [message], errors: [message],
            kind: "local_product_observation", evidence: [], report: null, observationIds: [],
          };
    }
  }
  const p98Injected = options.trackOutcomes?.p98_qualification;
  if (p98Injected !== undefined) {
    outcomes.p98_qualification = p98Injected;
  } else if (isRec(options.p98Report)) {
    outcomes.p98_qualification = normalizeTrackReport("p98_qualification", options.p98Report, {
      frozenTreeDigest,
      readEvidence: options.readEvidence,
    });
  } else if (options.skipExecutableTracks === true) {
    outcomes.p98_qualification = normalizeTrackReport("p98_qualification", null, { frozenTreeDigest });
  } else {
    try {
      const report = await runLocalQualification();
      const p98Ok = report["integrityPassed"] === true && report["localEngineeringHandoffReady"] === true;
      outcomes.p98_qualification = normalizeTrackReport(
        "p98_qualification",
        { ...report, ok: p98Ok },
        { frozenTreeDigest, readEvidence: options.readEvidence },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcomes.p98_qualification = {
        trackId: "p98_qualification", status: "rejected", ok: false,
        reasons: [message], errors: [message], kind: "local_product_observation",
        evidence: [], report: null, observationIds: [],
      };
    }
  }
  return outcomes;
}

export async function runP110Qualification(
  options: P110QualificationOptions = {},
): Promise<P110QualificationReport> {
  const repoRoot = options.repoRoot ?? ".";
  let frozenTreeDigest = options.frozenTreeDigest ?? "";
  const errors: string[] = [];
  const allowedWriteRoots = options.allowedWriteRoots ?? [...P110_ALLOWED_WRITE_ROOTS];
  const protectedRoots = options.protectedRoots ?? [repoRoot];
  let protectedTreeDigestsBefore: Record<string, string> = {};
  try {
    protectedTreeDigestsBefore = snapshotProtectedTrees(protectedRoots);
  } catch (error) {
    errors.push(`protected_tree_snapshot_failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!SHA256_HEX.test(frozenTreeDigest)) {
    try {
      const computed = computeReferenceTreeDigest(repoRoot);
      frozenTreeDigest = computed.treeDigest;
    } catch (error) {
      errors.push(`tree_digest_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      frozenTreeDigest = "";
    }
  }
  if (!SHA256_HEX.test(frozenTreeDigest)) errors.push("frozenTreeDigest invalid/missing");
  const outcomes = await collectP110TrackOutcomes(options, frozenTreeDigest);
  const evidenceBytes: Record<string, string | Uint8Array> = { ...(options.evidenceBytes ?? {}) };
  const readEvidence = (ref: EvidenceDigestRef): string | Uint8Array | null | undefined => {
    if (ref.bytes !== undefined) return ref.bytes;
    if (Object.prototype.hasOwnProperty.call(evidenceBytes, ref.path)) return evidenceBytes[ref.path];
    return options.readEvidence?.(ref);
  };
  const observations: LocalObservation[] = [];
  const checks: Record<string, unknown> = {};
  const evidenceBindings: EvidenceBindingResult[] = [];
  if (outcomes.p98_qualification !== undefined) {
    checks["p98"] = outcomes.p98_qualification.report;
  }
  for (const trackId of P110_HANDOFF_TRACK_IDS) {
    const outcome = outcomes[trackId];
    checks[trackId] = outcome.report;
    if (outcome.status === "accepted") {
      const obsId = `obs-${trackId}`;
      const refs: EvidenceDigestRef[] = [];
      for (const ref of outcome.evidence) {
        const withBytes: EvidenceDigestRef = { ...ref };
        if (withBytes.bytes === undefined) {
          const bytes = readEvidence(withBytes);
          if (bytes !== null && bytes !== undefined) {
            withBytes.bytes = bytes;
            evidenceBytes[withBytes.path] = bytes;
          }
        } else {
          evidenceBytes[withBytes.path] = withBytes.bytes;
        }
        refs.push(withBytes);
      }
      observations.push({
        observationId: obsId,
        trackId,
        kind: "local_product_observation",
        statement: `Wave 110 local observation for ${trackId} on frozen tree`,
        treeDigest: frozenTreeDigest,
        passed: true,
        scope: "local_handoff",
        claimsGeneralPromotion: false,
        evidence: refs,
      });
    }
  }
  const ledgerInput: Parameters<typeof compileHandoffLedger>[0] = {
    schema: P110_HANDOFF_SCHEMA,
    frozenTreeDigest,
    observations,
    tracks: P110_HANDOFF_TRACK_IDS.map((trackId) => ({
      trackId,
      requiredForLocalHandoff: true,
      requiredForGeneralPromotion: true,
    })),
    unmeasuredTracks: [
      ...buildDefaultP110UnmeasuredTracks(),
      ...P98_UNMEASURED_TRACKS.map((trackId) => ({
        trackId,
        reason: `Required p98 unmeasured track ${trackId}`,
        affectsGeneralPromotion: true,
      })),
    ],
    rejectedTracks: buildDefaultP110RejectedTracks(),
    requiredGeneralInputs: {
      host: options.hostInput ?? "unmeasured",
      reader: options.readerInput ?? "unmeasured",
      stress: options.stressInput ?? "unmeasured",
    },
    promotionClaim: {
      claimedScope: options.claimedScope ?? "local_handoff",
      statement: options.promotionStatement,
    },
    evidenceBytes,
    readEvidence,
  };
  const ledger = compileHandoffLedger(ledgerInput);
  const ledgerVerification = verifyHandoffLedger(ledger, ledgerInput);
  const ledgerVerified = ledgerVerification.ok && ledger.ok && ledger.localHandoff.ready;
  for (const binding of ledger.evidenceBindings) evidenceBindings.push(binding);
  const acceptedTracks = ledger.localHandoff.acceptedTracks;
  const rejectedTracks = ledger.rejectedTracks.map((entry) => entry.trackId);
  const unmeasuredTracks = ledger.unmeasuredTracks.map((entry) => entry.trackId);
  const forRejected = P110_HANDOFF_TRACK_IDS.filter((trackId) => outcomes[trackId]?.status === "rejected");
  for (const trackId of forRejected) {
    if (!rejectedTracks.includes(trackId)) rejectedTracks.push(trackId);
  }
  for (const trackId of P110_HANDOFF_TRACK_IDS) {
    if (outcomes[trackId]?.status === "unmeasured" && !unmeasuredTracks.includes(trackId)) {
      unmeasuredTracks.push(trackId);
    }
  }
  // Wave 111-114 closure receipts verified fail-closed.
  const waveEntries: P110WaveClosureEntry[] = [];
  for (const waveId of P110_WAVE_CLOSURE_IDS) {
    const waveInput = options.waveInputs?.[waveId];
    if (waveInput === undefined) {
      waveEntries.push({
        waveId,
        verifierExport: waveId === "p111_finalizer_parity"
          ? "verifyP111FinalizerParity"
          : waveId === "p112_distributed_convergence"
            ? "verifyP112DistributedConvergenceReceipt"
            : waveId === "p113_equivalence"
              ? "verifyP113EquivalenceReceipt"
              : "verifyP114HostPackagingReceipt",
        schema: null,
        receiptSha256: null,
        evidence: null,
        verified: false,
        reasons: [`missing ${waveId} wave input receipt`],
      });
    } else {
      waveEntries.push(await verifyWaveClosureEntry(waveId, waveInput, { frozenTreeDigest }));
    }
  }
  const composition = buildP110QualificationComposition(
    outcomes,
    waveEntries,
    ledger,
    ledgerVerified,
    unmeasuredTracks,
  );
  let protectedTreeDigestsAfter: Record<string, string> = {};
  let productFreezeError: string | null = null;
  try {
    protectedTreeDigestsAfter = snapshotProtectedTrees(protectedRoots);
  } catch (error) {
    productFreezeError = `protected_tree_snapshot_failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const emittedArtifactPaths = options.artifactOutputPath !== undefined ? [resolve(options.artifactOutputPath)] : [];
  const freezeViolations: string[] = [];
  if (productFreezeError !== null) freezeViolations.push(productFreezeError);
  if (canonicalP110QualifyJson(protectedTreeDigestsBefore) !== canonicalP110QualifyJson(protectedTreeDigestsAfter)) {
    freezeViolations.push("protectedTreeDigests changed before/after qualification emission");
  }
  if (options.artifactOutputPath !== undefined) {
    const allowed = assertAllowedWritePath(options.artifactOutputPath, allowedWriteRoots, protectedRoots);
    if (!allowed.ok) freezeViolations.push(...allowed.errors);
  }
  const productFreezeGuard: P110ProductFreezeGuard = {
    schema: P110_PRODUCT_FREEZE_SCHEMA,
    allowedWriteRoots: [...allowedWriteRoots],
    writesOnlyUnder: allowedWriteRoots[0] ?? "/tmp/opencode",
    protectedTreeDigestsBefore,
    protectedTreeDigestsAfter,
    protectedTreesUnmodified:
      freezeViolations.length === 0 &&
      canonicalP110QualifyJson(protectedTreeDigestsBefore) === canonicalP110QualifyJson(protectedTreeDigestsAfter),
    emittedArtifactPaths,
    violations: [...new Set(freezeViolations)],
  };
  const allErrors = [
    ...errors,
    ...ledger.errors,
    ...ledgerVerification.errors,
    ...composition.errors,
    ...productFreezeGuard.violations,
  ];
  const integrityPassed =
    ledgerVerified &&
    allErrors.length === 0 &&
    composition.allRequiredTracksAccepted &&
    composition.allWaveVerifiersVerified &&
    composition.p98Accepted &&
    productFreezeGuard.protectedTreesUnmodified &&
    outcomes.p98_qualification?.status === "accepted";
  const localEngineeringHandoffReady = integrityPassed;
  const report: P110QualificationReport = {
    schema: P110_QUALIFICATION_SCHEMA,
    ok: integrityPassed,
    frozenTreeDigest: frozenTreeDigest.length > 0 ? frozenTreeDigest : null,
    integrityPassed,
    localEngineeringHandoffReady,
    releaseFreeLocalHandoff: localEngineeringHandoffReady,
    canonicalPromotionEligible: false,
    generalPromotionEligible: false,
    acceptedTracks,
    rejectedTracks: [...new Set(rejectedTracks)].sort(),
    unmeasuredTracks: [...new Set(unmeasuredTracks)].sort(),
    ledger,
    checks,
    evidenceBindings,
    errors: [...new Set(allErrors)].sort(),
    composition,
    productFreeze: productFreezeGuard,
  };
  if (options.artifactOutputPath !== undefined && integrityPassed) {
    const artifact = buildP110QualifyArtifact(report);
    const emission = emitP110QualificationArtifact(artifact, options.artifactOutputPath, {
      allowedWriteRoots,
      protectedRoots,
    });
    if (!emission.verified) {
      report.errors = [...new Set([...report.errors, ...emission.errors])].sort();
      report.ok = false;
      report.integrityPassed = false;
      report.localEngineeringHandoffReady = false;
      report.releaseFreeLocalHandoff = false;
    }
  }
  return report;
}

export function verifyP110HandoffReport(
  report: unknown,
  expected: { frozenTreeDigest?: string } = {},
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isRec(report)) return { ok: false, errors: ["qualification report missing"] };
  if (report["schema"] !== P110_QUALIFICATION_SCHEMA) errors.push("qualification report schema mismatch");
  if (report["canonicalPromotionEligible"] !== false) errors.push("canonicalPromotionEligible must be hard-false");
  if (report["generalPromotionEligible"] !== false) errors.push("generalPromotionEligible must be hard-false");
  if (typeof report["frozenTreeDigest"] === "string" && expected.frozenTreeDigest !== undefined && report["frozenTreeDigest"] !== expected.frozenTreeDigest) {
    errors.push("frozenTreeDigest mismatch");
  }
  const accepted = Array.isArray(report["acceptedTracks"]) ? report["acceptedTracks"] as unknown[] : [];
  const rejected = new Set(Array.isArray(report["rejectedTracks"]) ? report["rejectedTracks"] as unknown[] : []);
  const unmeasured = new Set(Array.isArray(report["unmeasuredTracks"]) ? report["unmeasuredTracks"] as unknown[] : []);
  for (const trackId of accepted) {
    if (rejected.has(trackId)) errors.push(`accepted track ${String(trackId)} also rejected`);
    if (unmeasured.has(trackId)) errors.push(`accepted track ${String(trackId)} also unmeasured`);
  }
  if (accepted.length === 0) errors.push("no accepted local tracks linked to digest-bound evidence");
  const frozen = typeof report["frozenTreeDigest"] === "string" ? report["frozenTreeDigest"] : "";
  if (!SHA256_HEX.test(frozen)) errors.push("report frozenTreeDigest invalid");
  const checks = isRec(report["checks"]) ? report["checks"] : {};
  const ledger = isRec(report["ledger"]) ? report["ledger"] as unknown as HandoffLedgerResult : undefined;
  if (ledger) {
    for (const entry of ledger.acceptedTracks ?? []) {
      if (!entry.evidence || entry.evidence.length === 0) {
        errors.push(`accepted local track ${entry.trackId} lacks digest-bound evidence`);
        continue;
      }
      for (const ref of entry.evidence) {
        const binding = verifyEvidenceRef(ref, frozen);
        if (!binding.ok) errors.push(`accepted track ${entry.trackId} evidence invalid: ${binding.errors.join("; ")}`);
      }
    }
  }
  if (isRec(checks["p98"]) && (checks["p98"] as Record<string, unknown>)["integrityPassed"] !== true) {
    errors.push("p98 qualification integrityPassed is not true");
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] };
}

async function main(): Promise<void> {
  try {
    const report = await runP110Qualification();
    process.stdout.write(`${canonicalJson(report)}\n`);
    process.exitCode = report.ok && report.localEngineeringHandoffReady && report.generalPromotionEligible === false ? 0 : 1;
  } catch (error) {
    process.stdout.write(
      `${canonicalJson({
        schema: P110_QUALIFICATION_SCHEMA,
        ok: false,
        integrityPassed: false,
        localEngineeringHandoffReady: false,
        canonicalPromotionEligible: false,
        generalPromotionEligible: false,
        errors: [error instanceof Error ? error.message : String(error)],
      })}\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) void main();

export { verifyHandoffLedger, verifyP110Handoff };
