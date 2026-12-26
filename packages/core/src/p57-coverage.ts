/**
 * Wave 57 §4 — hardened resolution ingress and cryptographic coverage proofs.
 *
 * Ordinary reads must never trust caller-supplied `policies`, `coverage`,
 * `registers` or `aliases`, and a declarative `signed: true` boolean is never
 * cryptographic proof. This module provides:
 *
 *  - `sanitizeResolutionRequestOptions`: strips caller overrides at ingress for
 *    ordinary authoritative reads (recording `strippedOverrides[]` in
 *    diagnostics) and separates explicit `simulation: true` mode, whose
 *    results are stamped `authoritative: false`,
 *    `provenance: "caller_simulation"` and never become an authoritative
 *    `supported` state;
 *  - `signCoverageSnapshot` / `verifyCoverageSnapshot`: canonical SHA-256
 *    payload hashing over the snapshot coordinates and Ed25519 signature
 *    verification against a registered principal authorized by the policy,
 *    with `signed` defaulting to `false` unless cryptographically verified;
 *  - `evaluateVerifiedCoverage`: fail-closed coverage evaluation rejecting
 *    stale revisions, unsigned or tampered snapshots, unauthorized or revoked
 *    signers, partial sync/overflow, missing registers and out-of-interval
 *    reads.
 */

import {
  canonicalize,
  keyIdForPublicKey,
  sha256Hex,
  signPayload,
  verifySignature,
} from "./crypto.ts";
import type { ResolutionAuthorityPolicy } from "./resolution-contract.ts";
import {
  MAX_REGISTER_DECISION_EVENTS,
  type CoverageFeedState,
  type CoverageLookup,
} from "./q52-coverage.ts";
import type {
  Resolution,
  ResolutionRecallOptions,
  ResolutionRequest,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFiniteInt(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value);
}

function cloneDiagnostics(
  diagnostics: ResolutionSanitizationDiagnostics,
): ResolutionSanitizationDiagnostics {
  return {
    ...diagnostics,
    strippedOverrides: [...diagnostics.strippedOverrides],
    simulationOverrides: [...diagnostics.simulationOverrides],
  };
}

// ---------------------------------------------------------------------------
// §1 — Ingress sanitizer: authoritative reads vs explicit simulation
// ---------------------------------------------------------------------------

export type ResolutionMode = "authoritative" | "simulation";
export type ResolutionProvenance = "authoritative" | "caller_simulation";

/** Caller fields that are assumptions rather than persisted authority. */
export const CALLER_OVERRIDE_FIELDS = [
  "policies",
  "coverage",
  "registers",
  "aliases",
] as const;

export interface ResolutionSanitizationContext {
  /** Explicit simulation flag supplied by transport ingress. */
  simulation?: boolean;
  /** Alternate mode spelling; `"simulation"` only when explicit. */
  mode?: ResolutionMode;
  /** Content-free ingress label recorded in diagnostics (e.g. `"http"`). */
  ingress?: string;
}

export interface ResolutionSanitizationDiagnostics {
  mode: ResolutionMode;
  simulation: boolean;
  authoritative: boolean;
  provenance: ResolutionProvenance;
  /** Caller-provided authority/coverage fields stripped in authoritative mode. */
  strippedOverrides: string[];
  /** Caller-provided fields retained only in explicit simulation mode. */
  simulationOverrides: string[];
  ingress?: string;
}

export interface SanitizedRecallOptions extends ResolutionRecallOptions {
  simulation?: boolean;
}

export interface SanitizedResolutionRequest extends Omit<ResolutionRequest, "options"> {
  options?: SanitizedRecallOptions;
  simulation?: boolean;
}

export interface ResolutionProvenanceStamp {
  authoritative: boolean;
  provenance: ResolutionProvenance;
  mode: ResolutionMode;
  diagnostics: ResolutionSanitizationDiagnostics;
  simulation?: {
    nonAuthoritative: true;
    provenance: "caller_simulation";
    callerOverrides: string[];
  };
}

export interface StampedResolutionFields {
  authoritative: boolean;
  provenance: ResolutionProvenance;
  mode: ResolutionMode;
  simulation?: boolean;
}

export type StampedResolutionResult<T extends Record<string, unknown>> = T &
  ResolutionProvenanceStamp & {
    resolution?: Resolution & StampedResolutionFields;
  };

export interface SanitizedResolutionRequestOptions {
  options: SanitizedRecallOptions;
  /** Present when the input was a whole `ResolutionRequest`-like object. */
  request?: SanitizedResolutionRequest;
  mode: ResolutionMode;
  simulation: boolean;
  authoritative: boolean;
  provenance: ResolutionProvenance;
  diagnostics: ResolutionSanitizationDiagnostics;
  /** Stamp any result with this sanitization's provenance metadata. */
  stampResult<T extends Record<string, unknown>>(
    result: T,
  ): StampedResolutionResult<T>;
}

export type ResolutionStampSource =
  | Pick<SanitizedResolutionRequestOptions, "diagnostics">
  | ResolutionSanitizationDiagnostics;

/**
 * Stamp a resolution result with provenance metadata. Simulation results are
 * always `authoritative: false` / `provenance: "caller_simulation"`; even when
 * the underlying rule outcome is `supported`, both the result and its nested
 * `resolution` are marked non-authoritative so it is never promoted to an
 * authoritative supported state.
 */
export function stampResolutionResult<T extends Record<string, unknown>>(
  result: T,
  source: ResolutionStampSource,
): StampedResolutionResult<T> {
  const rawDiagnostics = isRecord(source) && isRecord(source.diagnostics)
    ? source.diagnostics
    : source;
  const diagnosticsRecord = rawDiagnostics as Record<string, unknown>;
  const authoritative = diagnosticsRecord.authoritative === true;
  const mode: ResolutionMode = authoritative ? "authoritative" : "simulation";
  const provenance: ResolutionProvenance = authoritative
    ? "authoritative"
    : "caller_simulation";
  const diagnostics: ResolutionSanitizationDiagnostics = {
    mode,
    simulation: !authoritative,
    authoritative,
    provenance,
    strippedOverrides: Array.isArray(diagnosticsRecord.strippedOverrides)
      ? diagnosticsRecord.strippedOverrides.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
    simulationOverrides: Array.isArray(diagnosticsRecord.simulationOverrides)
      ? diagnosticsRecord.simulationOverrides.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
    ...(typeof diagnosticsRecord.ingress === "string"
      ? { ingress: diagnosticsRecord.ingress }
      : {}),
  };

  const stamped: Record<string, unknown> = { ...result };
  stamped.authoritative = authoritative;
  stamped.provenance = provenance;
  stamped.mode = mode;
  stamped.diagnostics = cloneDiagnostics(diagnostics);
  if (!authoritative) {
    stamped.simulation = {
      nonAuthoritative: true as const,
      provenance: "caller_simulation" as const,
      callerOverrides: [...diagnostics.simulationOverrides],
    };
  }
  if (isRecord(result.resolution)) {
    stamped.resolution = {
      ...result.resolution,
      authoritative,
      provenance,
      mode,
      ...(!authoritative ? { simulation: true } : {}),
    };
  }
  return stamped as StampedResolutionResult<T>;
}

/**
 * Sanitize `resolution.options` (or a whole `resolution` request) at transport
 * ingress.
 *
 * Ordinary authoritative mode removes caller-supplied `policies`, `coverage`,
 * `registers` and `aliases`, recording each present field in
 * `diagnostics.strippedOverrides[]`. Only an explicit boolean
 * `simulation: true` (on the options object, top-level request, or context)
 * keeps caller overrides; those results are marked `authoritative: false` and
 * `provenance: "caller_simulation"`.
 */
export function sanitizeResolutionRequestOptions(
  input?: unknown,
  context: ResolutionSanitizationContext = {},
): SanitizedResolutionRequestOptions {
  const inputRecord = isRecord(input) ? input : {};
  const nestedOptions = isRecord(inputRecord.options) ? inputRecord.options : undefined;
  const wrapperShape =
    nestedOptions !== undefined ||
    ("subject" in inputRecord && "setting" in inputRecord);
  const sourceOptions = wrapperShape ? (nestedOptions ?? {}) : inputRecord;
  const simulation =
    context.mode === "simulation" ||
    context.simulation === true ||
    inputRecord.simulation === true ||
    sourceOptions.simulation === true;

  const presentFields = new Set<string>();
  for (const field of CALLER_OVERRIDE_FIELDS) {
    if (field in sourceOptions && sourceOptions[field] !== undefined) {
      presentFields.add(field);
    }
    if (wrapperShape && field in inputRecord && inputRecord[field] !== undefined) {
      presentFields.add(field);
    }
  }
  const strippedOverrides: string[] = [];
  const simulationOverrides: string[] = [];
  for (const field of CALLER_OVERRIDE_FIELDS) {
    if (!presentFields.has(field)) continue;
    if (simulation) simulationOverrides.push(field);
    else strippedOverrides.push(field);
  }

  const sanitizedOptions: SanitizedRecallOptions = {};
  for (const [key, value] of Object.entries(sourceOptions)) {
    if (key === "simulation") continue;
    if (!simulation && (CALLER_OVERRIDE_FIELDS as readonly string[]).includes(key)) {
      continue;
    }
    (sanitizedOptions as Record<string, unknown>)[key] = value;
  }
  if (simulation) sanitizedOptions.simulation = true;

  const mode: ResolutionMode = simulation ? "simulation" : "authoritative";
  const provenance: ResolutionProvenance = simulation
    ? "caller_simulation"
    : "authoritative";
  const diagnostics: ResolutionSanitizationDiagnostics = {
    mode,
    simulation,
    authoritative: !simulation,
    provenance,
    strippedOverrides,
    simulationOverrides,
    ...(context.ingress !== undefined ? { ingress: context.ingress } : {}),
  };

  let sanitizedRequest: SanitizedResolutionRequest | undefined;
  if (wrapperShape) {
    const requestRecord: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(inputRecord)) {
      if (key === "options" || key === "simulation") continue;
      if (!simulation && (CALLER_OVERRIDE_FIELDS as readonly string[]).includes(key)) {
        continue;
      }
      requestRecord[key] = value;
    }
    if (Object.keys(sanitizedOptions).length > 0) {
      requestRecord.options = sanitizedOptions;
    }
    if (simulation) requestRecord.simulation = true;
    sanitizedRequest = requestRecord as unknown as SanitizedResolutionRequest;
  }

  const result: SanitizedResolutionRequestOptions = {
    options: sanitizedOptions,
    ...(sanitizedRequest !== undefined ? { request: sanitizedRequest } : {}),
    mode,
    simulation,
    authoritative: !simulation,
    provenance,
    diagnostics,
    stampResult<T extends Record<string, unknown>>(
      resolutionResult: T,
    ): StampedResolutionResult<T> {
      return stampResolutionResult(resolutionResult, result);
    },
  };
  return result;
}

// ---------------------------------------------------------------------------
// §2 — Cryptographic signed coverage snapshots (Ed25519 + canonical SHA-256)
// ---------------------------------------------------------------------------

export const COVERAGE_SNAPSHOT_SCHEMA = "cortex/coverage-snapshot@1" as const;
export const COVERAGE_SNAPSHOT_POLICY_SCHEMA =
  "cortex/coverage-snapshot-policy@1" as const;

export interface CoverageSnapshotPayload {
  scopeId: string;
  subject: string;
  setting: string;
  registerId: string;
  revision: string;
  coveredFrom: number;
  coveredUntil: number;
  recordHashes: readonly string[];
  exhaustive: boolean;
}

export interface CoverageSnapshotSigner {
  principalId: string;
  privateKeyPem: string;
  keyId?: string;
}

export interface SignedCoverageSnapshot extends CoverageSnapshotPayload {
  schema?: typeof COVERAGE_SNAPSHOT_SCHEMA;
  payloadHash: string;
  signerPrincipalId: string;
  signerKeyId?: string;
  signature: string;
  /** Declarative mirror only; verification never trusts this flag. */
  signed?: boolean;
  /** Optional legacy alias for `signerPrincipalId`. */
  signedBy?: string;
}

export interface CoverageAllowedSigner {
  principalId: string;
  grantedAt?: number;
  revokedAt?: number;
}

/** Local policy granting snapshot signature authority for a setting/register. */
export interface CoverageSnapshotPolicy {
  schema?: string;
  revision?: string;
  effectiveFrom?: number;
  effectiveTo?: number;
  allowedSigners: readonly (string | CoverageAllowedSigner)[];
  revokedSignerPrincipalIds?: readonly string[];
  expectedRevision?: string;
  registerId?: string;
  subject?: string;
  setting?: string;
  allowedScopes?: readonly string[];
}

export type CoverageSignerPolicy = CoverageSnapshotPolicy | ResolutionAuthorityPolicy;

export interface SnapshotPrincipal {
  principalId: string;
  publicKeyPem: string;
  kind?: string;
  ownerPrincipalId?: string;
  /** Optional principal revocation instant (UTC ms, half-open). */
  revokedAt?: number;
  revoked?: boolean;
  active?: boolean;
}

export type SnapshotVerificationFailureReason =
  | "invalid_input"
  | "invalid_snapshot"
  | "invalid_interval"
  | "missing_signature"
  | "invalid_signature"
  | "payload_hash_mismatch"
  | "missing_revision"
  | "stale_revision"
  | "unknown_signer"
  | "unauthorized_signer"
  | "signer_revoked"
  | "signer_not_yet_authorized"
  | "subject_mismatch"
  | "setting_mismatch"
  | "register_mismatch"
  | "out_of_scope"
  | "outside_covered_interval"
  | "not_exhaustive";

export interface VerifiedCoverageSnapshot extends CoverageSnapshotPayload {
  schema: typeof COVERAGE_SNAPSHOT_SCHEMA;
  ok: true;
  verified: true;
  /** True only after Ed25519 verification; never copied from a declaration. */
  signed: true;
  payloadHash: string;
  payload: CoverageSnapshotPayload;
  signerPrincipalId: string;
  signerKind?: string;
  signerKeyId?: string;
  signature: string;
}

export interface RejectedCoverageSnapshot {
  ok: false;
  verified: false;
  signed: false;
  reason: SnapshotVerificationFailureReason;
  payloadHash?: string;
  signerPrincipalId?: string;
}

export type CoverageSnapshotVerificationResult =
  | VerifiedCoverageSnapshot
  | RejectedCoverageSnapshot;

export interface VerifyCoverageSnapshotOptions {
  /** Registered principal registry rows with public keys. */
  principals: readonly SnapshotPrincipal[];
  /** Policy whose allowed signers authorize the snapshot signer. */
  policy: CoverageSignerPolicy;
  /** Setting key when `policy` is a `ResolutionAuthorityPolicy`. */
  setting?: string;
  expectedRevision?: string;
  registerId?: string;
  expectedSubject?: string;
  expectedSetting?: string;
  allowedScopes?: readonly string[];
  asOfValid?: number;
  asOfRecorded?: number;
  /** Defaults to true: a non-exhaustive snapshot cannot prove coverage. */
  requireExhaustive?: boolean;
}

type SnapshotPayloadNormalization =
  | { ok: true; payload: CoverageSnapshotPayload }
  | {
      ok: false;
      reason: "invalid_snapshot" | "missing_revision" | "invalid_interval";
    };

function normalizeSnapshotPayload(raw: unknown): SnapshotPayloadNormalization {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_snapshot" };
  const scopeId = raw.scopeId;
  const subject = raw.subject;
  const setting = raw.setting;
  const registerId = raw.registerId;
  if (
    !isNonEmptyString(scopeId) ||
    !isNonEmptyString(subject) ||
    !isNonEmptyString(setting) ||
    !isNonEmptyString(registerId)
  ) {
    return { ok: false, reason: "invalid_snapshot" };
  }
  const revision = raw.revision;
  if (!isNonEmptyString(revision)) return { ok: false, reason: "missing_revision" };
  const coveredFrom = raw.coveredFrom;
  const coveredUntil = raw.coveredUntil !== undefined ? raw.coveredUntil : raw.coveredTo;
  if (!isFiniteNumber(coveredFrom) || !isFiniteNumber(coveredUntil)) {
    return { ok: false, reason: "invalid_snapshot" };
  }
  if (coveredFrom >= coveredUntil) return { ok: false, reason: "invalid_interval" };
  if (
    !Array.isArray(raw.recordHashes) ||
    !raw.recordHashes.every(isNonEmptyString)
  ) {
    return { ok: false, reason: "invalid_snapshot" };
  }
  if (typeof raw.exhaustive !== "boolean") {
    return { ok: false, reason: "invalid_snapshot" };
  }
  return {
    ok: true,
    payload: {
      scopeId,
      subject,
      setting,
      registerId,
      revision,
      coveredFrom,
      coveredUntil,
      recordHashes: [...raw.recordHashes].sort(),
      exhaustive: raw.exhaustive,
    },
  };
}

/** Canonical SHA-256 over the snapshot payload fields (sorted keys/hashes). */
export function coverageSnapshotPayloadHash(payload: CoverageSnapshotPayload): string {
  const normalized = normalizeSnapshotPayload(payload);
  if (!normalized.ok) {
    throw new Error(`coverageSnapshotPayloadHash: ${normalized.reason}`);
  }
  return sha256Hex(canonicalize(normalized.payload));
}

/** Sign a canonical coverage snapshot with an Ed25519 private key. */
export function signCoverageSnapshot(
  payload: CoverageSnapshotPayload,
  signer: CoverageSnapshotSigner,
): SignedCoverageSnapshot {
  if (!isRecord(signer) || !isNonEmptyString(signer.principalId)) {
    throw new Error("signCoverageSnapshot: signer.principalId is required");
  }
  if (!isNonEmptyString(signer.privateKeyPem)) {
    throw new Error("signCoverageSnapshot: signer.privateKeyPem is required");
  }
  const normalized = normalizeSnapshotPayload(payload);
  if (!normalized.ok) {
    throw new Error(`signCoverageSnapshot: ${normalized.reason}`);
  }
  const payloadHash = sha256Hex(canonicalize(normalized.payload));
  const signature = signPayload(payloadHash, signer.privateKeyPem);
  return {
    schema: COVERAGE_SNAPSHOT_SCHEMA,
    ...normalized.payload,
    recordHashes: [...normalized.payload.recordHashes],
    payloadHash,
    signerPrincipalId: signer.principalId,
    ...(isNonEmptyString(signer.keyId) ? { signerKeyId: signer.keyId } : {}),
    signature,
    signed: true,
  };
}

interface AllowedSignerWindow {
  principalId: string;
  grantedAt?: number;
  revokedAt?: number;
}

interface NormalizedSignerAuthority {
  allowed: AllowedSignerWindow[];
  revokedIds: Set<string>;
  effectiveFrom?: number;
  effectiveTo?: number;
  expectedRevision?: string;
  registerId?: string;
  subject?: string;
  setting?: string;
  allowedScopes?: readonly string[];
}

function toAllowedSignerEntries(
  value: unknown,
  defaults?: { grantedAt?: number; revokedAt?: number },
): AllowedSignerWindow[] {
  if (!Array.isArray(value)) return [];
  const out: AllowedSignerWindow[] = [];
  for (const entry of value) {
    if (isNonEmptyString(entry)) {
      out.push({
        principalId: entry,
        ...(defaults?.grantedAt !== undefined ? { grantedAt: defaults.grantedAt } : {}),
        ...(defaults?.revokedAt !== undefined ? { revokedAt: defaults.revokedAt } : {}),
      });
      continue;
    }
    if (!isRecord(entry) || !isNonEmptyString(entry.principalId)) continue;
    const grantedAt = isFiniteNumber(entry.grantedAt)
      ? entry.grantedAt
      : defaults?.grantedAt;
    const revokedAt = isFiniteNumber(entry.revokedAt)
      ? entry.revokedAt
      : defaults?.revokedAt;
    out.push({
      principalId: entry.principalId,
      ...(grantedAt !== undefined ? { grantedAt } : {}),
      ...(revokedAt !== undefined ? { revokedAt } : {}),
    });
  }
  return out;
}

function normalizeSignerAuthority(
  policy: unknown,
  setting: string | undefined,
): NormalizedSignerAuthority | undefined {
  if (!isRecord(policy)) return undefined;
  if (Array.isArray(policy.allowedSigners)) {
    const revokedIds = new Set<string>();
    if (Array.isArray(policy.revokedSignerPrincipalIds)) {
      for (const id of policy.revokedSignerPrincipalIds) {
        if (isNonEmptyString(id)) revokedIds.add(id);
      }
    }
    return {
      allowed: toAllowedSignerEntries(policy.allowedSigners),
      revokedIds,
      ...(isFiniteNumber(policy.effectiveFrom)
        ? { effectiveFrom: policy.effectiveFrom }
        : {}),
      ...(isFiniteNumber(policy.effectiveTo) ? { effectiveTo: policy.effectiveTo } : {}),
      ...(isNonEmptyString(policy.expectedRevision)
        ? { expectedRevision: policy.expectedRevision }
        : {}),
      ...(isNonEmptyString(policy.registerId) ? { registerId: policy.registerId } : {}),
      ...(isNonEmptyString(policy.subject) ? { subject: policy.subject } : {}),
      ...(isNonEmptyString(policy.setting) ? { setting: policy.setting } : {}),
      ...(Array.isArray(policy.allowedScopes) &&
      policy.allowedScopes.every(isNonEmptyString)
        ? { allowedScopes: policy.allowedScopes }
        : {}),
    };
  }
  if (Array.isArray(policy.settings)) {
    const rawSettings = policy.settings.filter(isRecord);
    let rule: Record<string, unknown> | undefined;
    if (setting !== undefined) {
      rule = rawSettings.find((entry) => entry.setting === setting);
    } else if (rawSettings.length === 1) {
      rule = rawSettings[0];
    }
    if (rule === undefined) return undefined;
    const effectiveFrom = isFiniteNumber(policy.effectiveFrom)
      ? policy.effectiveFrom
      : undefined;
    const effectiveTo = isFiniteNumber(policy.effectiveTo)
      ? policy.effectiveTo
      : undefined;
    const rawAllowed = Array.isArray(rule.allowedSigners)
      ? rule.allowedSigners
      : rule.decisionMakerPrincipalIds;
    const revokedIds = new Set<string>();
    if (Array.isArray(rule.revokedSignerPrincipalIds)) {
      for (const id of rule.revokedSignerPrincipalIds) {
        if (isNonEmptyString(id)) revokedIds.add(id);
      }
    }
    return {
      allowed: toAllowedSignerEntries(rawAllowed, {
        ...(effectiveFrom !== undefined ? { grantedAt: effectiveFrom } : {}),
        ...(effectiveTo !== undefined ? { revokedAt: effectiveTo } : {}),
      }),
      revokedIds,
      ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
      ...(effectiveTo !== undefined ? { effectiveTo } : {}),
      ...(isNonEmptyString(rule.expectedRevision)
        ? { expectedRevision: rule.expectedRevision }
        : {}),
      ...(isNonEmptyString(rule.registerId) ? { registerId: rule.registerId } : {}),
      ...(Array.isArray(rule.allowedScopes) && rule.allowedScopes.every(isNonEmptyString)
        ? { allowedScopes: rule.allowedScopes }
        : {}),
    };
  }
  if (isRecord(policy.settings)) {
    const entries = Object.entries(policy.settings).filter(
      (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
    );
    let rule: Record<string, unknown> | undefined;
    if (setting !== undefined) {
      const found = entries.find((entry) => entry[0] === setting);
      rule = found?.[1];
    } else if (entries.length === 1) {
      rule = entries[0]?.[1];
    }
    if (rule !== undefined && Array.isArray(rule.decisionMakers)) {
      return {
        allowed: toAllowedSignerEntries(rule.decisionMakers),
        revokedIds: new Set(),
      };
    }
  }
  if (Array.isArray(policy.decisionMakerPrincipalIds)) {
    return {
      allowed: toAllowedSignerEntries(policy.decisionMakerPrincipalIds),
      revokedIds: new Set(),
    };
  }
  return undefined;
}

function rejectSnapshot(
  reason: SnapshotVerificationFailureReason,
  extra: { payloadHash?: string; signerPrincipalId?: string } = {},
): RejectedCoverageSnapshot {
  return {
    ok: false,
    verified: false,
    signed: false,
    reason,
    ...(extra.payloadHash !== undefined ? { payloadHash: extra.payloadHash } : {}),
    ...(extra.signerPrincipalId !== undefined
      ? { signerPrincipalId: extra.signerPrincipalId }
      : {}),
  };
}

/**
 * Accept both native signed snapshots and legacy declarative witnesses
 * (`{ proof: { method: "snapshot", signed: true, ... } }`) so forged caller
 * coverage can never bypass cryptographic verification.
 */
function normalizeSnapshotCandidate(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.proof)) return raw;
  const proof = raw.proof;
  const registerId = isNonEmptyString(proof.registerId)
    ? proof.registerId
    : isNonEmptyString(proof.sourceId)
      ? proof.sourceId
      : proof.scopeId;
  const coveredUntil =
    proof.coveredUntil !== undefined ? proof.coveredUntil : proof.coveredTo;
  const recordHashes = Array.isArray(proof.recordHashes) ? proof.recordHashes : [];
  const exhaustive =
    typeof proof.exhaustive === "boolean"
      ? proof.exhaustive
      : proof.lookup === "exhaustive_allowed"
        ? true
        : proof.method === "snapshot"
          ? proof.truncated !== true &&
            proof.overflowed !== true &&
            proof.partialSync !== true &&
            proof.stale !== true &&
            proof.missingFeeds !== true &&
            proof.unresolvedGaps !== true &&
            proof.scopeRestricted !== true &&
            proof.filteredRequiredRecords !== true &&
            proof.changedSince !== true &&
            proof.authorized === true
          : false;
  return {
    scopeId: proof.scopeId,
    subject: proof.subject,
    setting: proof.setting,
    registerId,
    revision: proof.revision,
    coveredFrom: proof.coveredFrom,
    coveredUntil,
    recordHashes,
    exhaustive,
    payloadHash: proof.payloadHash,
    signerPrincipalId: proof.signerPrincipalId,
    signedBy: proof.signedBy,
    signerKeyId: proof.signerKeyId,
    signature: proof.signature,
    signed: proof.signed,
  };
}

// Weak-set marks outputs actually produced by verifyCoverageSnapshot, so a
// hand-built `{ verified: true }` object is not trusted without re-verifying.
const authenticVerifiedSnapshots = new WeakSet<object>();

/**
 * Verify a signed coverage snapshot's canonical SHA-256 payload and Ed25519
 * signature against a registered principal authorized by the policy.
 *
 * A declarative `signed: true` boolean is ignored. Every failure returns
 * `verified: false` and `signed: false`.
 */
export function verifyCoverageSnapshot(
  rawSnapshot: unknown,
  options: VerifyCoverageSnapshotOptions,
): CoverageSnapshotVerificationResult {
  const candidate = normalizeSnapshotCandidate(rawSnapshot);
  const normalized = normalizeSnapshotPayload(candidate);
  if (!normalized.ok) return rejectSnapshot(normalized.reason);
  const payload = normalized.payload;
  const computedPayloadHash = sha256Hex(canonicalize(payload));

  if (!isRecord(candidate)) return rejectSnapshot("invalid_snapshot");
  if (candidate.payloadHash !== undefined) {
    if (!isNonEmptyString(candidate.payloadHash)) {
      return rejectSnapshot("invalid_snapshot", { payloadHash: computedPayloadHash });
    }
    if (candidate.payloadHash !== computedPayloadHash) {
      return rejectSnapshot("payload_hash_mismatch", {
        payloadHash: computedPayloadHash,
        signerPrincipalId: isNonEmptyString(candidate.signerPrincipalId)
          ? candidate.signerPrincipalId
          : undefined,
      });
    }
  }
  if (!isNonEmptyString(candidate.signature)) {
    return rejectSnapshot("missing_signature", {
      payloadHash: computedPayloadHash,
      signerPrincipalId: isNonEmptyString(candidate.signerPrincipalId)
        ? candidate.signerPrincipalId
        : undefined,
    });
  }
  const signerPrincipalId = isNonEmptyString(candidate.signerPrincipalId)
    ? candidate.signerPrincipalId
    : isNonEmptyString(candidate.signedBy)
      ? candidate.signedBy
      : undefined;
  if (signerPrincipalId === undefined) {
    return rejectSnapshot("invalid_snapshot", { payloadHash: computedPayloadHash });
  }
  const signature = candidate.signature;

  if (!isRecord(options)) return rejectSnapshot("invalid_input");
  const asOfValid = options.asOfValid;
  const asOfRecorded = options.asOfRecorded;
  if (asOfValid !== undefined && !isFiniteNumber(asOfValid)) {
    return rejectSnapshot("invalid_input");
  }
  if (asOfRecorded !== undefined && !isFiniteNumber(asOfRecorded)) {
    return rejectSnapshot("invalid_input");
  }
  if (!Array.isArray(options.principals)) return rejectSnapshot("unknown_signer");
  const matchingPrincipals = options.principals.filter(
    (principal): principal is SnapshotPrincipal =>
      isRecord(principal) && principal.principalId === signerPrincipalId,
  );
  if (matchingPrincipals.length !== 1) {
    return rejectSnapshot("unknown_signer", { payloadHash: computedPayloadHash });
  }
  const principal = matchingPrincipals[0]!;
  if (!isNonEmptyString(principal.publicKeyPem)) {
    return rejectSnapshot("unknown_signer", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  if (principal.revoked === true || principal.active === false) {
    return rejectSnapshot("signer_revoked", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  if (principal.revokedAt !== undefined) {
    if (!isFiniteNumber(principal.revokedAt)) {
      return rejectSnapshot("signer_revoked", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
    if (asOfRecorded === undefined || principal.revokedAt <= asOfRecorded) {
      return rejectSnapshot("signer_revoked", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
  }

  const authority = normalizeSignerAuthority(options.policy, options.setting);
  if (authority === undefined) return rejectSnapshot("unauthorized_signer");
  if (authority.revokedIds.has(signerPrincipalId)) {
    return rejectSnapshot("signer_revoked", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  if (
    authority.effectiveFrom !== undefined &&
    asOfRecorded !== undefined &&
    asOfRecorded < authority.effectiveFrom
  ) {
    return rejectSnapshot("signer_not_yet_authorized");
  }
  if (
    authority.effectiveTo !== undefined &&
    (asOfRecorded === undefined || asOfRecorded >= authority.effectiveTo)
  ) {
    return rejectSnapshot("unauthorized_signer");
  }
  const entries = authority.allowed.filter(
    (entry) => entry.principalId === signerPrincipalId,
  );
  if (entries.length === 0) {
    return rejectSnapshot("unauthorized_signer", { payloadHash: computedPayloadHash });
  }
  let active = false;
  let revoked = false;
  let notYetAuthorized = false;
  for (const entry of entries) {
    if (asOfRecorded === undefined) {
      if (entry.revokedAt !== undefined) revoked = true;
      else active = true;
      continue;
    }
    if (entry.grantedAt !== undefined && asOfRecorded < entry.grantedAt) {
      notYetAuthorized = true;
      continue;
    }
    if (entry.revokedAt !== undefined && asOfRecorded >= entry.revokedAt) {
      revoked = true;
      continue;
    }
    active = true;
  }
  if (!active) {
    if (revoked) {
      return rejectSnapshot("signer_revoked", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
    if (notYetAuthorized) {
      return rejectSnapshot("signer_not_yet_authorized", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
    return rejectSnapshot("unauthorized_signer", { payloadHash: computedPayloadHash });
  }

  if (isNonEmptyString(candidate.signerKeyId)) {
    let expectedKeyId: string;
    try {
      expectedKeyId = keyIdForPublicKey(principal.publicKeyPem);
    } catch {
      return rejectSnapshot("invalid_signature", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
    if (candidate.signerKeyId !== expectedKeyId) {
      return rejectSnapshot("invalid_signature", {
        payloadHash: computedPayloadHash,
        signerPrincipalId,
      });
    }
  }
  if (!verifySignature(computedPayloadHash, signature, principal.publicKeyPem)) {
    return rejectSnapshot("invalid_signature", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }

  const expectedRevision =
    options.expectedRevision !== undefined
      ? options.expectedRevision
      : authority.expectedRevision;
  if (expectedRevision !== undefined && payload.revision !== expectedRevision) {
    return rejectSnapshot("stale_revision", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  const expectedRegisterId =
    options.registerId !== undefined ? options.registerId : authority.registerId;
  if (expectedRegisterId !== undefined && payload.registerId !== expectedRegisterId) {
    return rejectSnapshot("register_mismatch", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  const expectedSubject = options.expectedSubject ?? authority.subject;
  if (expectedSubject !== undefined && payload.subject !== expectedSubject) {
    return rejectSnapshot("subject_mismatch", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  const expectedSetting = options.expectedSetting ?? authority.setting;
  if (expectedSetting !== undefined && payload.setting !== expectedSetting) {
    return rejectSnapshot("setting_mismatch", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  const allowedScopes = options.allowedScopes ?? authority.allowedScopes;
  if (allowedScopes !== undefined && !allowedScopes.includes(payload.scopeId)) {
    return rejectSnapshot("out_of_scope", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  if (
    asOfValid !== undefined &&
    (asOfValid < payload.coveredFrom || asOfValid >= payload.coveredUntil)
  ) {
    return rejectSnapshot("outside_covered_interval", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }
  if ((options.requireExhaustive ?? true) && payload.exhaustive !== true) {
    return rejectSnapshot("not_exhaustive", {
      payloadHash: computedPayloadHash,
      signerPrincipalId,
    });
  }

  const verified: VerifiedCoverageSnapshot = {
    schema: COVERAGE_SNAPSHOT_SCHEMA,
    ok: true,
    verified: true,
    signed: true,
    ...payload,
    recordHashes: [...payload.recordHashes],
    payloadHash: computedPayloadHash,
    payload: { ...payload, recordHashes: [...payload.recordHashes] },
    signerPrincipalId,
    ...(isNonEmptyString(principal.kind) ? { signerKind: principal.kind } : {}),
    ...(isNonEmptyString(candidate.signerKeyId)
      ? { signerKeyId: candidate.signerKeyId }
      : {}),
    signature,
  };
  authenticVerifiedSnapshots.add(verified);
  return verified;
}

// ---------------------------------------------------------------------------
// §3 — Fail-closed verified coverage check
// ---------------------------------------------------------------------------

export interface VerifiedCoverageQuery {
  subject: string;
  setting: string;
  /** Pinned valid-time clock (UTC ms). */
  asOfValid: number;
  /** Pinned recorded-time clock (UTC ms). */
  asOfRecorded: number;
  /** Authorized scope ids; empty denies coverage. */
  allowedScopes: readonly string[];
}

export interface CoverageRegisterState {
  registerId?: string;
  sourceId?: string;
  scopeId: string;
  revision?: string;
  expectedRevision?: string;
  configured?: boolean;
  authorized?: boolean;
  included?: boolean;
  feedState?: CoverageFeedState;
  partialSync?: boolean;
  truncated?: boolean;
  overflowed?: boolean;
  overflowSentinel?: boolean;
  exhaustive?: boolean;
  consistent?: boolean;
  stale?: boolean;
  missingFeeds?: boolean;
  unresolvedGaps?: boolean | readonly string[];
  scopeRestricted?: boolean;
  filteredRequiredRecords?: boolean;
  changedSinceSnapshot?: boolean;
  changedSince?: boolean;
  matchingEvents?: number;
  method?: string;
}

export interface EvaluateVerifiedCoverageInput {
  query?: VerifiedCoverageQuery;
  /** Convenience top-level query fields when `query` is omitted. */
  subject?: string;
  setting?: string;
  asOfValid?: number;
  asOfRecorded?: number;
  allowedScopes?: readonly string[];
  /** Raw signed snapshot candidate; cryptographically verified here. */
  snapshot?: unknown;
  /** Output of `verifyCoverageSnapshot` (re-verified when authority is given). */
  verifiedSnapshot?: VerifiedCoverageSnapshot;
  /** Registered principals and policy for raw snapshot verification. */
  principals?: readonly SnapshotPrincipal[];
  policy?: CoverageSignerPolicy;
  /** Setting key for `ResolutionAuthorityPolicy` lookup (defaults to query setting). */
  authoritySetting?: string;
  /** Expected revision; mismatch is stale. */
  expectedRevision?: string;
  /** Observed authoritative register state (register method). */
  register?: CoverageRegisterState;
  /** All required authoritative sources; every entry must pass. */
  requiredRegisters?: readonly CoverageRegisterState[];
  requiredSources?: readonly CoverageRegisterState[];
  /** Optional bounded lookup observations; overflow/cancellation fail closed. */
  lookup?: Partial<CoverageLookup>;
  method?: "snapshot" | "register";
}

export type VerifiedCoverageFailureReason =
  | SnapshotVerificationFailureReason
  | "invalid_query"
  | "scope_restricted"
  | "missing_register"
  | "unconfigured_register"
  | "excluded_source"
  | "missing_source"
  | "missing_revision"
  | "stale_revision"
  | "partial_sync"
  | "overflow"
  | "truncated"
  | "not_exhaustive"
  | "cancelled"
  | "changed_since_snapshot"
  | "unresolved_gap"
  | "filtered_required_record"
  | "lookup_mismatch"
  | "missing_snapshot"
  | "outside_covered_interval";

export interface VerifiedCoverageProofRecord {
  method: "snapshot" | "register";
  sourceId: string;
  scopeId: string;
  revision: string;
  subject?: string;
  setting?: string;
  coveredFrom?: number;
  coveredUntil?: number;
  payloadHash?: string;
  signerPrincipalId?: string;
  recordHashes?: readonly string[];
  sources?: ReadonlyArray<{ sourceId: string; scopeId: string; revision: string }>;
}

export interface CompleteVerifiedCoverage {
  complete: true;
  authoritative: true;
  /** False for register proofs; true only for cryptographically verified snapshots. */
  signed: boolean;
  method: "snapshot" | "register";
  provenance: "verified_snapshot" | "authoritative_register";
  sourceId: string;
  scopeId: string;
  revision: string;
  registerId?: string;
  coveredFrom?: number;
  coveredUntil?: number;
  payloadHash?: string;
  signerPrincipalId?: string;
  proof: VerifiedCoverageProofRecord;
  reason: null;
  failure: null;
}

export interface IncompleteVerifiedCoverage {
  complete: false;
  authoritative: false;
  signed: false;
  method: "snapshot" | "register" | null;
  provenance: "none";
  reason: VerifiedCoverageFailureReason;
  failure: VerifiedCoverageFailureReason;
}

export type VerifiedCoverageEvaluation =
  | CompleteVerifiedCoverage
  | IncompleteVerifiedCoverage;

function failCoverage(
  reason: VerifiedCoverageFailureReason,
  method: "snapshot" | "register" | null = null,
): IncompleteVerifiedCoverage {
  return {
    complete: false,
    authoritative: false,
    signed: false,
    method,
    provenance: "none",
    reason,
    failure: reason,
  };
}

type ParsedCoverageQuery =
  | { ok: true; query: VerifiedCoverageQuery }
  | { ok: false; reason: VerifiedCoverageFailureReason };

function parseCoverageQuery(input: EvaluateVerifiedCoverageInput): ParsedCoverageQuery {
  const raw = isRecord(input.query) ? input.query : (input as Record<string, unknown>);
  const subject = raw?.subject;
  const setting = raw?.setting;
  const asOfValid = raw?.asOfValid;
  const asOfRecorded = raw?.asOfRecorded;
  const allowedScopes = raw?.allowedScopes;
  if (
    !isNonEmptyString(subject) ||
    !isNonEmptyString(setting) ||
    !isFiniteNumber(asOfValid) ||
    !isFiniteNumber(asOfRecorded)
  ) {
    return { ok: false, reason: "invalid_query" };
  }
  if (
    !Array.isArray(allowedScopes) ||
    !allowedScopes.every(isNonEmptyString)
  ) {
    return { ok: false, reason: "invalid_query" };
  }
  if (allowedScopes.length === 0) return { ok: false, reason: "scope_restricted" };
  return {
    ok: true,
    query: {
      subject,
      setting,
      asOfValid,
      asOfRecorded,
      allowedScopes: [...allowedScopes],
    },
  };
}

const FEED_STATES: readonly string[] = ["current", "partial", "missing", "interrupted"];

type RegisterSourceRecord = { sourceId: string; scopeId: string; revision: string };
type RegisterCheck =
  | { ok: true; record: RegisterSourceRecord }
  | { ok: false; reason: VerifiedCoverageFailureReason };

function evaluateLookupForRegister(
  lookup: unknown,
  query: VerifiedCoverageQuery,
  revision: string,
): VerifiedCoverageFailureReason | null {
  if (lookup === undefined) return null;
  if (!isRecord(lookup)) return "invalid_input";
  if (lookup.subject !== undefined) {
    if (!isNonEmptyString(lookup.subject) || lookup.subject !== query.subject) {
      return "lookup_mismatch";
    }
  }
  if (lookup.setting !== undefined) {
    if (!isNonEmptyString(lookup.setting) || lookup.setting !== query.setting) {
      return "lookup_mismatch";
    }
  }
  if (lookup.asOfValid !== undefined || lookup.asOfRecorded !== undefined) {
    if (
      (lookup.asOfValid !== undefined &&
        (!isFiniteNumber(lookup.asOfValid) || lookup.asOfValid !== query.asOfValid)) ||
      (lookup.asOfRecorded !== undefined &&
        (!isFiniteNumber(lookup.asOfRecorded) ||
          lookup.asOfRecorded !== query.asOfRecorded))
    ) {
      return "lookup_mismatch";
    }
  }
  if (lookup.revision !== undefined) {
    if (!isNonEmptyString(lookup.revision)) return "invalid_input";
    if (lookup.revision !== revision) return "stale_revision";
  }
  if (lookup.matchingEvents !== undefined) {
    if (
      !isFiniteInt(lookup.matchingEvents) ||
      lookup.matchingEvents < 0
    ) {
      return "invalid_input";
    }
    if (lookup.matchingEvents > MAX_REGISTER_DECISION_EVENTS) return "overflow";
  }
  if (lookup.overflowSentinel !== undefined) {
    if (typeof lookup.overflowSentinel !== "boolean") return "invalid_input";
    if (lookup.overflowSentinel) return "overflow";
  }
  if (lookup.cancelled !== undefined) {
    if (typeof lookup.cancelled !== "boolean") return "invalid_input";
    if (lookup.cancelled) return "cancelled";
  }
  if (lookup.truncated !== undefined) {
    if (typeof lookup.truncated !== "boolean") return "invalid_input";
    if (lookup.truncated) return "truncated";
  }
  if (lookup.exhaustive !== undefined) {
    if (typeof lookup.exhaustive !== "boolean") return "invalid_input";
    if (!lookup.exhaustive) return "not_exhaustive";
  }
  if (lookup.changedSinceSnapshot !== undefined) {
    if (typeof lookup.changedSinceSnapshot !== "boolean") return "invalid_input";
    if (lookup.changedSinceSnapshot) return "changed_since_snapshot";
  }
  if (lookup.unresolvedGaps !== undefined) {
    if (
      !Array.isArray(lookup.unresolvedGaps) ||
      !lookup.unresolvedGaps.every(isNonEmptyString)
    ) {
      return "invalid_input";
    }
    if (lookup.unresolvedGaps.length > 0) return "unresolved_gap";
  }
  if (lookup.filteredRequiredSourceIds !== undefined) {
    if (
      !Array.isArray(lookup.filteredRequiredSourceIds) ||
      !lookup.filteredRequiredSourceIds.every(isNonEmptyString)
    ) {
      return "invalid_input";
    }
    if (lookup.filteredRequiredSourceIds.length > 0) {
      return "filtered_required_record";
    }
  }
  return null;
}

function evaluateRegisterSourceState(
  state: unknown,
  query: VerifiedCoverageQuery,
  lookup: Partial<CoverageLookup> | undefined,
  expectedRevisionOverride: string | undefined,
  allowedScopes: ReadonlySet<string>,
): RegisterCheck {
  if (!isRecord(state)) return { ok: false, reason: "invalid_input" };
  const sourceId = isNonEmptyString(state.registerId)
    ? state.registerId
    : isNonEmptyString(state.sourceId)
      ? state.sourceId
      : undefined;
  if (sourceId === undefined) return { ok: false, reason: "missing_register" };
  if (!isNonEmptyString(state.scopeId)) return { ok: false, reason: "invalid_input" };
  const scopeId = state.scopeId;
  if (state.scopeRestricted === true || !allowedScopes.has(scopeId)) {
    return { ok: false, reason: "scope_restricted" };
  }
  if (state.configured !== undefined && typeof state.configured !== "boolean") {
    return { ok: false, reason: "invalid_input" };
  }
  if (state.authorized !== undefined && typeof state.authorized !== "boolean") {
    return { ok: false, reason: "invalid_input" };
  }
  const configuredSource =
    state.configured !== false &&
    state.authorized !== false &&
    (state.configured === true || state.authorized === true);
  if (!configuredSource) return { ok: false, reason: "unconfigured_register" };
  if (state.included !== undefined) {
    if (typeof state.included !== "boolean") return { ok: false, reason: "invalid_input" };
    if (!state.included) return { ok: false, reason: "excluded_source" };
  }
  if (state.method !== undefined) {
    if (typeof state.method !== "string") return { ok: false, reason: "invalid_input" };
    if (state.method !== "register") return { ok: false, reason: "invalid_input" };
  }
  if (!isNonEmptyString(state.revision)) {
    return { ok: false, reason: "missing_revision" };
  }
  const revision = state.revision;
  if (state.expectedRevision !== undefined && !isNonEmptyString(state.expectedRevision)) {
    return { ok: false, reason: "invalid_input" };
  }
  if (expectedRevisionOverride !== undefined && revision !== expectedRevisionOverride) {
    return { ok: false, reason: "stale_revision" };
  }
  if (state.expectedRevision !== undefined && revision !== state.expectedRevision) {
    return { ok: false, reason: "stale_revision" };
  }
  if (state.stale !== undefined) {
    if (typeof state.stale !== "boolean") return { ok: false, reason: "invalid_input" };
    if (state.stale) return { ok: false, reason: "stale_revision" };
  }
  if (state.feedState !== undefined) {
    if (
      typeof state.feedState !== "string" ||
      !FEED_STATES.includes(state.feedState)
    ) {
      return { ok: false, reason: "invalid_input" };
    }
  }
  if (state.missingFeeds === true || state.feedState === "missing") {
    return { ok: false, reason: "missing_source" };
  }
  if (
    state.partialSync === true ||
    state.feedState === "partial" ||
    state.feedState === "interrupted"
  ) {
    return { ok: false, reason: "partial_sync" };
  }
  if (state.overflowed === true || state.overflowSentinel === true) {
    return { ok: false, reason: "overflow" };
  }
  if (state.matchingEvents !== undefined) {
    if (!isFiniteInt(state.matchingEvents) || state.matchingEvents < 0) {
      return { ok: false, reason: "invalid_input" };
    }
    if (state.matchingEvents > MAX_REGISTER_DECISION_EVENTS) {
      return { ok: false, reason: "overflow" };
    }
  }
  if (state.truncated === true) return { ok: false, reason: "truncated" };
  if (state.consistent === false || state.exhaustive === false) {
    return { ok: false, reason: "not_exhaustive" };
  }
  if (state.changedSinceSnapshot === true || state.changedSince === true) {
    return { ok: false, reason: "changed_since_snapshot" };
  }
  if (state.unresolvedGaps === true) {
    return { ok: false, reason: "unresolved_gap" };
  }
  if (Array.isArray(state.unresolvedGaps)) {
    if (!state.unresolvedGaps.every(isNonEmptyString)) {
      return { ok: false, reason: "invalid_input" };
    }
    if (state.unresolvedGaps.length > 0) {
      return { ok: false, reason: "unresolved_gap" };
    }
  } else if (
    state.unresolvedGaps !== undefined &&
    typeof state.unresolvedGaps !== "boolean"
  ) {
    return { ok: false, reason: "invalid_input" };
  }
  if (state.filteredRequiredRecords === true) {
    return { ok: false, reason: "filtered_required_record" };
  }
  const lookupFailure = evaluateLookupForRegister(lookup, query, revision);
  if (lookupFailure !== null) return { ok: false, reason: lookupFailure };
  return { ok: true, record: { sourceId, scopeId, revision } };
}

function mapSnapshotFailure(
  reason: SnapshotVerificationFailureReason,
): VerifiedCoverageFailureReason {
  return reason === "out_of_scope" ? "scope_restricted" : reason;
}

function evaluateRegisterMethod(
  input: EvaluateVerifiedCoverageInput,
  query: VerifiedCoverageQuery,
  allowedScopes: ReadonlySet<string>,
): VerifiedCoverageEvaluation {
  const sources: unknown[] = [];
  if (input.register !== undefined) sources.push(input.register);
  for (const list of [input.requiredRegisters, input.requiredSources]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return failCoverage("invalid_input", "register");
    if (list.length === 0) return failCoverage("missing_register", "register");
    for (const entry of list) sources.push(entry);
  }
  if (sources.length === 0) return failCoverage("missing_register", "register");

  const records: RegisterSourceRecord[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const checked = evaluateRegisterSourceState(
      source,
      query,
      input.lookup,
      input.expectedRevision,
      allowedScopes,
    );
    if (!checked.ok) return failCoverage(checked.reason, "register");
    if (seen.has(checked.record.sourceId)) {
      return failCoverage("invalid_input", "register");
    }
    seen.add(checked.record.sourceId);
    records.push(checked.record);
  }
  const first = records[0]!;
  return {
    complete: true,
    authoritative: true,
    signed: false,
    method: "register",
    provenance: "authoritative_register",
    sourceId: first.sourceId,
    scopeId: first.scopeId,
    revision: first.revision,
    proof: {
      method: "register",
      sourceId: first.sourceId,
      scopeId: first.scopeId,
      revision: first.revision,
      sources: records.map((record) => ({ ...record })),
    },
    reason: null,
    failure: null,
  };
}

function evaluateSnapshotMethod(
  input: EvaluateVerifiedCoverageInput,
  query: VerifiedCoverageQuery,
  allowedScopes: ReadonlySet<string>,
): VerifiedCoverageEvaluation {
  const expectedRevision = input.expectedRevision;
  const expectedSubject = query.subject;
  const expectedSetting = query.setting;
  const policySetting = input.authoritySetting ?? query.setting;
  const expectedRegisterId = input.register?.registerId ?? input.register?.sourceId;

  let verified: VerifiedCoverageSnapshot;
  if (input.snapshot !== undefined) {
    if (!Array.isArray(input.principals) || !isRecord(input.policy)) {
      return failCoverage("unauthorized_signer", "snapshot");
    }
    const result = verifyCoverageSnapshot(input.snapshot, {
      principals: input.principals,
      policy: input.policy,
      setting: policySetting,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(expectedRegisterId !== undefined ? { registerId: expectedRegisterId } : {}),
      expectedSubject,
      expectedSetting,
      allowedScopes: query.allowedScopes,
      asOfValid: query.asOfValid,
      asOfRecorded: query.asOfRecorded,
    });
    if (!result.ok) return failCoverage(mapSnapshotFailure(result.reason), "snapshot");
    verified = result;
  } else if (input.verifiedSnapshot !== undefined) {
    const candidate = input.verifiedSnapshot;
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.scopeId) ||
      !isNonEmptyString(candidate.subject) ||
      !isNonEmptyString(candidate.setting) ||
      !isNonEmptyString(candidate.registerId) ||
      !isNonEmptyString(candidate.revision) ||
      !isFiniteNumber(candidate.coveredFrom) ||
      !isFiniteNumber(candidate.coveredUntil) ||
      !Array.isArray(candidate.recordHashes) ||
      typeof candidate.exhaustive !== "boolean"
    ) {
      return failCoverage("invalid_snapshot", "snapshot");
    }
    if (Array.isArray(input.principals) && isRecord(input.policy)) {
      const recheck = verifyCoverageSnapshot(
        {
          scopeId: candidate.scopeId,
          subject: candidate.subject,
          setting: candidate.setting,
          registerId: candidate.registerId,
          revision: candidate.revision,
          coveredFrom: candidate.coveredFrom,
          coveredUntil: candidate.coveredUntil,
          recordHashes: candidate.recordHashes,
          exhaustive: candidate.exhaustive,
          payloadHash: candidate.payloadHash,
          signerPrincipalId: candidate.signerPrincipalId,
          signedBy: candidate.signedBy,
          signerKeyId: candidate.signerKeyId,
          signature: candidate.signature,
          signed: true,
        },
        {
          principals: input.principals,
          policy: input.policy,
          setting: policySetting,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(expectedRegisterId !== undefined ? { registerId: expectedRegisterId } : {}),
          expectedSubject,
          expectedSetting,
          allowedScopes: query.allowedScopes,
          asOfValid: query.asOfValid,
          asOfRecorded: query.asOfRecorded,
        },
      );
      if (!recheck.ok) {
        return failCoverage(mapSnapshotFailure(recheck.reason), "snapshot");
      }
      verified = recheck;
    } else if (
      authenticVerifiedSnapshots.has(candidate as object) &&
      candidate.ok === true &&
      candidate.verified === true &&
      candidate.signed === true
    ) {
      verified = candidate;
    } else {
      return failCoverage("invalid_signature", "snapshot");
    }
  } else {
    return failCoverage("missing_snapshot", "snapshot");
  }

  if (verified.subject !== query.subject) {
    return failCoverage("subject_mismatch", "snapshot");
  }
  if (verified.setting !== query.setting) {
    return failCoverage("setting_mismatch", "snapshot");
  }
  if (verified.registerId !== undefined && input.register !== undefined) {
    const observedId = input.register.registerId ?? input.register.sourceId;
    if (observedId !== undefined && observedId !== verified.registerId) {
      return failCoverage("register_mismatch", "snapshot");
    }
  }
  if (!allowedScopes.has(verified.scopeId)) {
    return failCoverage("scope_restricted", "snapshot");
  }
  if (expectedRevision !== undefined && verified.revision !== expectedRevision) {
    return failCoverage("stale_revision", "snapshot");
  }
  if (
    verified.coveredFrom > query.asOfValid ||
    query.asOfValid >= verified.coveredUntil
  ) {
    return failCoverage("outside_covered_interval", "snapshot");
  }
  if (verified.exhaustive !== true) {
    return failCoverage("not_exhaustive", "snapshot");
  }
  if (verified.signed !== true) {
    return failCoverage("missing_signature", "snapshot");
  }

  if (input.register !== undefined) {
    const checked = evaluateRegisterSourceState(
      input.register,
      query,
      input.lookup,
      undefined,
      allowedScopes,
    );
    if (!checked.ok) return failCoverage(checked.reason, "snapshot");
    if (
      checked.record.sourceId === verified.registerId &&
      checked.record.revision !== verified.revision
    ) {
      return failCoverage("stale_revision", "snapshot");
    }
  }
  for (const list of [input.requiredRegisters, input.requiredSources]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return failCoverage("invalid_input", "snapshot");
    if (list.length === 0) return failCoverage("missing_register", "snapshot");
    for (const source of list) {
      const checked = evaluateRegisterSourceState(
        source,
        query,
        input.lookup,
        undefined,
        allowedScopes,
      );
      if (!checked.ok) return failCoverage(checked.reason, "snapshot");
    }
  }

  return {
    complete: true,
    authoritative: true,
    signed: true,
    method: "snapshot",
    provenance: "verified_snapshot",
    sourceId: verified.registerId,
    scopeId: verified.scopeId,
    revision: verified.revision,
    registerId: verified.registerId,
    coveredFrom: verified.coveredFrom,
    coveredUntil: verified.coveredUntil,
    payloadHash: verified.payloadHash,
    signerPrincipalId: verified.signerPrincipalId,
    proof: {
      method: "snapshot",
      sourceId: verified.registerId,
      scopeId: verified.scopeId,
      revision: verified.revision,
      subject: verified.subject,
      setting: verified.setting,
      coveredFrom: verified.coveredFrom,
      coveredUntil: verified.coveredUntil,
      payloadHash: verified.payloadHash,
      signerPrincipalId: verified.signerPrincipalId,
      recordHashes: [...verified.recordHashes],
    },
    reason: null,
    failure: null,
  };
}

/**
 * Fail-closed coverage evaluation over a cryptographically verified snapshot or
 * an authoritative register observation. Rejects stale revisions, unsigned or
 * tampered snapshots, unauthorized/revoked signers, partial sync/overflow,
 * missing registers and out-of-interval reads.
 */
export function evaluateVerifiedCoverage(
  input: EvaluateVerifiedCoverageInput,
): VerifiedCoverageEvaluation {
  if (!isRecord(input)) return failCoverage("invalid_input");
  const parsed = parseCoverageQuery(input);
  if (!parsed.ok) return failCoverage(parsed.reason);
  const query = parsed.query;
  const allowedScopes = new Set(query.allowedScopes);

  if (
    input.method !== undefined &&
    input.method !== "snapshot" &&
    input.method !== "register"
  ) {
    return failCoverage("invalid_input");
  }
  const hasSnapshotInput =
    input.snapshot !== undefined || input.verifiedSnapshot !== undefined;
  const hasRegisterInput =
    input.register !== undefined ||
    (Array.isArray(input.requiredRegisters) && input.requiredRegisters.length > 0) ||
    (Array.isArray(input.requiredSources) && input.requiredSources.length > 0);
  const method =
    input.method ?? (hasSnapshotInput ? "snapshot" : hasRegisterInput ? "register" : undefined);
  if (method === undefined) return failCoverage("missing_register");
  if (method === "snapshot") {
    return evaluateSnapshotMethod(input, query, allowedScopes);
  }
  return evaluateRegisterMethod(input, query, allowedScopes);
}
