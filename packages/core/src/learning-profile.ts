/**
 * Spec 27 §91 — scope learning profile: strict validation, canonical revision
 * and preview/apply through the audited scope policy compare-and-set.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine, UpdateScopeInput } from "./engine.ts";
import { CortexError, type PrincipalKeypair, type ScopeRecord } from "./types.ts";

export type LearningPurpose = "stage" | "promote" | "outcome" | "share" | "inference";

export interface LearningProfile {
  purposes: LearningPurpose[];
  ttlMs: number;
  privacy: "reject" | "minimize";
}

const LEARNING_PROFILE_SCHEMA = "cortex/learning-profile@1";
/** Same value as engine.DEFAULT_PRIVATE_SCOPE_ID, kept local to avoid an import cycle. */
const DEFAULT_PRIVATE_SCOPE_ID = "scope:private";
const PURPOSE_ORDER: readonly LearningPurpose[] = ["stage", "promote", "outcome", "share", "inference"];
const PROFILE_KEYS = ["purposes", "ttlMs", "privacy"] as const;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 2_592_000_000;

function invalid(message: string, details?: Record<string, unknown>): CortexError {
  return new CortexError("invalid_request", message, details);
}

/** Strictly validate and normalize a profile; unknown or grant-bearing fields reject. */
export function validateLearningProfile(input: unknown): LearningProfile {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalid("learning profile must be an object");
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw invalid("learning profile must be a plain object");
  }
  const record = input as Record<string, unknown>;
  const allowed = new Set<string>(PROFILE_KEYS);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw invalid(`learning profile has unknown field '${key}'`, { field: key });
  }
  for (const key of PROFILE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw invalid(`learning profile is missing required field '${key}'`, { field: key });
    }
  }
  const rawPurposes = record.purposes;
  if (!Array.isArray(rawPurposes)) throw invalid("learning profile purposes must be an array");
  const seen = new Set<LearningPurpose>();
  for (const raw of rawPurposes) {
    if (typeof raw !== "string" || !(PURPOSE_ORDER as readonly string[]).includes(raw)) {
      throw invalid("learning profile purpose is invalid", { purpose: raw });
    }
    seen.add(raw as LearningPurpose);
  }
  const ttlMs = record.ttlMs;
  if (
    typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < MIN_TTL_MS ||
    ttlMs > MAX_TTL_MS
  ) {
    throw invalid("learning profile ttlMs must be an integer within 1000..2592000000");
  }
  const privacy = record.privacy;
  if (privacy !== "reject" && privacy !== "minimize") {
    throw invalid("learning profile privacy must be 'reject' or 'minimize'");
  }
  return { purposes: PURPOSE_ORDER.filter((purpose) => seen.has(purpose)), ttlMs, privacy };
}

function revisionOf(profile: LearningProfile): string {
  return sha256Hex(canonicalize({ schema: LEARNING_PROFILE_SCHEMA, profile }));
}

function cloneProfile(profile: LearningProfile): LearningProfile {
  return { purposes: [...profile.purposes], ttlMs: profile.ttlMs, privacy: profile.privacy };
}

function validateOptions(options: unknown): { dryRun?: boolean; expectedRevision?: string } {
  if (options === undefined) return {};
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw invalid("configureLearning options must be an object");
  }
  const raw = options as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== "dryRun" && key !== "expectedRevision") {
      throw invalid(`configureLearning has unknown option '${key}'`, { field: key });
    }
  }
  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    throw invalid("configureLearning dryRun must be a boolean");
  }
  if (raw.expectedRevision !== undefined && typeof raw.expectedRevision !== "string") {
    throw invalid("configureLearning expectedRevision must be a string");
  }
  return { ...(raw.dryRun !== undefined ? { dryRun: raw.dryRun as boolean } : {}), ...(raw.expectedRevision !== undefined ? { expectedRevision: raw.expectedRevision as string } : {}) };
}

export function configureLearning(
  engine: CortexEngine,
  scopeId: string,
  profile: LearningProfile,
  signer: PrincipalKeypair,
  options?: { dryRun?: boolean; expectedRevision?: string },
): { profile: LearningProfile; revision: string; changed: boolean } {
  const next = validateLearningProfile(profile);
  const opts = validateOptions(options);
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new CortexError("scope.not_found", "scopeId is required");
  }
  const candidate: unknown = signer;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    typeof (candidate as { principalId?: unknown }).principalId !== "string" ||
    (candidate as { principalId: string }).principalId.length === 0
  ) {
    throw new CortexError("principal.invalid", "signer principalId is required");
  }
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) {
    throw new CortexError("principal.not_registered", `principal ${signer.principalId} must be registered before writing`);
  }
  if (stored.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  }
  const found = engine.getScope(scopeId);
  if (!found) throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  const scope = found as ScopeRecord & { learningProfile?: unknown };
  const isOwner = scope.createdBy === signer.principalId;
  const isLocalHuman = scopeId === DEFAULT_PRIVATE_SCOPE_ID && stored.kind === "human";
  if (!isOwner && !isLocalHuman) {
    throw new CortexError(
      "scope_forbidden",
      "only the registered scope owner or a local human for the default private scope may configure learning",
      { scopeId },
    );
  }
  let currentRevision: string | undefined;
  if (scope.learningProfile !== undefined) {
    currentRevision = revisionOf(validateLearningProfile(scope.learningProfile));
  }
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
    throw new CortexError("scope.revision_conflict", "learning profile revision does not match expected revision", {
      expectedRevision: opts.expectedRevision,
      ...(currentRevision !== undefined ? { currentRevision } : {}),
    });
  }
  const nextRevision = revisionOf(next);
  const changed = currentRevision !== nextRevision;
  if (!changed || opts.dryRun === true) {
    return { profile: cloneProfile(next), revision: nextRevision, changed };
  }
  engine.updateScope(
    scopeId,
    { learningProfile: cloneProfile(next) } as unknown as UpdateScopeInput,
    signer,
  );
  return { profile: cloneProfile(next), revision: nextRevision, changed: true };
}
