#!/usr/bin/env bun
/**
 * Strict offline qualification receipt verifier (`cortex/qualification-verification@1`).
 *
 * Inspects a sealed qualification bundle directory:
 *   - `manifest.json` (`cortex/qualification-bundle@1`) declares the split,
 *     B0/candidate identities, paired tracks, every receipt path + SHA-256, and
 *     the per-row scorecard;
 *   - each declared receipt file (`cortex/qualification-receipt@1`) must exist
 *     and match its declared SHA-256 byte-for-byte.
 *
 * Rejects missing/renamed receipts, altered hashes, mock/fixture receipts
 * claimed canonical or qualified, degraded fallbacks marked healthy, mixed
 * model/provider or commit identity inside a paired track, duplicate/missing
 * query IDs, stale/mismatched split hashes, public-safety leaks, and any
 * attempt to promote an `unmeasured` track to `pass`.
 *
 * Pure and offline: no network, no environment reads, no writes. The returned
 * object is itself a `cortex/qualification-verification@1` receipt.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  canonicalJson,
  scanManifestLeaks,
  sha256Hex,
} from "../../credibility/src/manifest.ts";

export const QUALIFICATION_VERIFICATION_SCHEMA =
  "cortex/qualification-verification@1" as const;
export const QUALIFICATION_BUNDLE_SCHEMA =
  "cortex/qualification-bundle@1" as const;
export const QUALIFICATION_RECEIPT_SCHEMA =
  "cortex/qualification-receipt@1" as const;
export const QUALIFICATION_MANIFEST_FILENAME = "manifest.json" as const;

export const CLAIM_STATUSES = ["pass", "fail", "unmeasured"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const RECEIPT_STATUSES = [
  "complete",
  "partial",
  "degraded",
  "failed",
  "skipped",
  "unmeasured",
] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export const RUN_KINDS = ["canonical", "mock", "fixture"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const ARMS = ["B0", "candidate"] as const;
export type Arm = (typeof ARMS)[number];

export const REASON_CODES = {
  manifestMissing: "manifest_missing",
  manifestJsonInvalid: "manifest_json_invalid",
  manifestSchemaInvalid: "manifest_schema_invalid",
  manifestInvalid: "manifest_invalid",
  manifestHashMismatch: "manifest_hash_mismatch",
  duplicateTrack: "duplicate_track",
  duplicateReceiptDeclaration: "duplicate_receipt_declaration",
  receiptPathUnsafe: "receipt_path_unsafe",
  missingSuiteReceipt: "missing_suite_receipt",
  alteredFileHash: "altered_file_hash",
  receiptJsonInvalid: "receipt_json_invalid",
  receiptInvalid: "receipt_invalid",
  receiptIdentityMismatch: "receipt_identity_mismatch",
  mockReceiptClaimedCanonical: "mock_receipt_claimed_canonical",
  fixtureReceiptClaimedQualified: "fixture_receipt_claimed_qualified",
  degradedFallbackMarkedHealthy: "degraded_fallback_marked_healthy",
  mixedModelProvider: "mixed_model_provider",
  mixedCommitDigest: "mixed_commit_digest",
  missingPairedArm: "missing_paired_arm",
  duplicateQueryId: "duplicate_query_id",
  missingQueryId: "missing_query_id",
  unexpectedQueryId: "unexpected_query_id",
  queryCountMismatch: "query_count_mismatch",
  staleSplitHash: "stale_split_hash",
  splitHashMismatch: "split_hash_mismatch",
  privateUrlLeak: "private_url_leak",
  privateIpLeak: "private_ip_leak",
  secretLeak: "secret_leak",
  privatePathLeak: "private_path_leak",
  unmeasuredTrackPromotedToPass: "unmeasured_track_promoted_to_pass",
  trackNotQualifiedClaimedPass: "track_not_qualified_claimed_pass",
  scorecardStatusInvalid: "scorecard_status_invalid",
  scorecardTrackMissing: "scorecard_track_missing",
  duplicateClaim: "duplicate_claim",
  forgeQualified: "forge_qualified",
  forgeCanonicalEligible: "forge_canonical_eligible",
} as const;

export type QualificationReasonCode =
  (typeof REASON_CODES)[keyof typeof REASON_CODES];

export interface QualificationIssue {
  code: string;
  path: string;
  message: string;
}

export interface QualificationReceiptDeclaration {
  id: string;
  arm: Arm;
  path: string;
  sha256: string;
  suiteId?: string;
  claimedCanonical?: boolean;
  claimedQualified?: boolean;
}

export interface QualificationTrackDeclaration {
  id: string;
  suiteId: string;
  paired?: boolean;
  splitHash?: string;
  status?: ClaimStatus;
  receipts: QualificationReceiptDeclaration[];
}

export interface QualificationScorecardRow {
  id: string;
  claim: string;
  trackId: string;
  status: ClaimStatus;
  reason: string;
  value?: number | string | boolean | null;
  threshold?: number | string | boolean | null;
  denominator?: number | string | null;
}

export interface QualificationBundleManifest {
  schema: typeof QUALIFICATION_BUNDLE_SCHEMA | typeof QUALIFICATION_VERIFICATION_SCHEMA;
  bundleId: string;
  generatedAt: string;
  manifestSha256: string;
  split: {
    id: string;
    splitHash: string;
    queryIds: string[];
    supersededHashes?: string[];
    stale?: boolean;
  };
  baseline: { gitCommit: string; packageDigest: string; cortexVersion: string };
  candidate: { gitCommit: string; packageDigest: string; cortexVersion: string };
  tracks: QualificationTrackDeclaration[];
  scorecard: QualificationScorecardRow[];
  qualified: boolean;
  canonicalEligible: boolean;
  publicSafe?: boolean;
}

export interface ScorecardRowVerification {
  id: string;
  claim: string;
  trackId: string;
  declaredStatus: ClaimStatus;
  effectiveStatus: ClaimStatus;
  allowed: boolean;
  reason: string;
}

export interface QualificationVerificationSummary {
  bundleId: string | null;
  manifestSha256: string | null;
  qualified: boolean;
  canonicalEligible: boolean;
  tracks: number;
  receiptsDeclared: number;
  receiptsVerified: number;
  scorecardRows: number;
  passRows: number;
  failRows: number;
  unmeasuredRows: number;
  allowedClaims: string[];
  blockedClaims: string[];
}

export interface QualificationVerificationResult {
  schema: typeof QUALIFICATION_VERIFICATION_SCHEMA;
  ok: boolean;
  exitCode: 0 | 1;
  bundleDir: string;
  checks: number;
  errors: QualificationIssue[];
  warnings: QualificationIssue[];
  allowedClaims: string[];
  blockedClaims: string[];
  scorecard: ScorecardRowVerification[];
  summary: QualificationVerificationSummary;
}

/* ------------------------------------------------------------------ helpers */

const SHA256_RE = /^[0-9a-f]{64}$/u;
const GIT_COMMIT_RE = /^[0-9a-f]{40}$/u;
const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/u;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/gu,
  /\b(?:api[_-]?key|secret|token)\b\s*["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/giu,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isGitCommit(value: unknown): value is string {
  return typeof value === "string" && GIT_COMMIT_RE.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_RE.exec(value);
  if (!match) return false;
  const zone = match[8];
  if (zone !== undefined && zone !== "Z") {
    const hour = Number(zone.slice(1, 3));
    const minute = Number(zone.slice(4, 6));
    if (hour > 23 || minute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isOneOf<T extends string>(
  value: unknown,
  values: readonly T[],
): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function normalizeArm(value: unknown): Arm | null {
  if (value === "B0" || value === "baseline") return "B0";
  if (value === "candidate") return "candidate";
  return null;
}

function isSafeRelativePath(path: string): boolean {
  if (!isNonEmptyString(path)) return false;
  if (path.includes("\0")) return false;
  if (isAbsolute(path)) return false;
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.startsWith("/")) return false;
  const parts = normalized.split("/");
  if (parts.length === 0) return false;
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function resolveInside(root: string, relPath: string): string | null {
  if (!isSafeRelativePath(relPath)) return null;
  const resolvedRoot = resolve(root);
  const resolved = resolve(resolvedRoot, relPath);
  const rel = relative(resolvedRoot, resolved);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

export function computeQualificationManifestDigest(manifest: unknown): string {
  if (!isRecord(manifest)) {
    throw new TypeError("qualification manifest must be a JSON object");
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "manifestSha256") continue;
    body[key] = value;
  }
  return sha256Hex(canonicalJson(body));
}

function normalizeModels(value: unknown): {
  ok: boolean;
  canonical: string;
  degradedRoles: string[];
} {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return { ok: false, canonical: "", degradedRoles: [] };
  }
  const entries: string[] = [];
  const degradedRoles: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (typeof entry === "string" && entry.trim().length > 0) {
      entries.push(`${key}=${entry.trim()}`);
      continue;
    }
    if (!isRecord(entry) || !isNonEmptyString(entry.model)) {
      return { ok: false, canonical: "", degradedRoles: [] };
    }
    const revision = typeof entry.revision === "string" ? entry.revision : "";
    const degraded = entry.degraded === true;
    if (degraded) degradedRoles.push(key);
    entries.push(
      `${key}=${entry.model.trim()}@${revision}#degraded=${degraded ? "1" : "0"}`,
    );
  }
  return { ok: true, canonical: entries.join("|"), degradedRoles };
}

function normalizeProvider(value: unknown): string | null {
  if (isNonEmptyString(value)) return value.trim();
  if (isRecord(value)) {
    if (isNonEmptyString(value.id)) return value.id.trim();
    if (isNonEmptyString(value.name)) return value.name.trim();
  }
  return null;
}

function scanTextForLeaks(
  text: string,
): Array<{ code: string; kind: string }> {
  const found: Array<{ code: string; kind: string }> = [];
  const seen = new Set<string>();
  const push = (code: string, kind: string): void => {
    if (seen.has(code)) return;
    seen.add(code);
    found.push({ code, kind });
  };
  for (const leak of scanManifestLeaks(text)) {
    if (leak.kind === "private_url") push(REASON_CODES.privateUrlLeak, leak.kind);
    else if (leak.kind === "ipv4") push(REASON_CODES.privateIpLeak, leak.kind);
    else if (leak.kind === "private_path") {
      push(REASON_CODES.privatePathLeak, leak.kind);
    } else push(REASON_CODES.secretLeak, leak.kind);
  }
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    for (const _match of text.matchAll(pattern)) {
      push(REASON_CODES.secretLeak, "secret");
    }
  }
  return found;
}

interface TrackContext {
  index: number;
  id: string;
  suiteId: string;
  paired: boolean;
  splitHash: string | null;
  declaredStatus: ClaimStatus | null;
  receipts: ParsedReceipt[];
}

interface ParsedReceipt {
  path: string;
  absolutePath: string | null;
  declaration: QualificationReceiptDeclaration | null;
  rawText: string | null;
  receipt: Record<string, unknown> | null;
  exists: boolean;
  hashMatches: boolean;
  arm: Arm | null;
  trackId: string | null;
  suiteId: string | null;
  status: ReceiptStatus | null;
  runKind: RunKind | null;
  healthy: boolean;
  degradedDeclared: boolean;
  canonicalEligible: boolean;
  qualified: boolean;
  claimsCanonical: boolean;
  claimsQualified: boolean;
  provider: string | null;
  modelsCanonical: string | null;
  gitCommit: string | null;
  packageDigest: string | null;
  evaluatorCommit: string | null;
  splitHash: string | null;
  queryIds: string[];
  queryIdsPresent: boolean;
  degradedEvidence: boolean;
  valid: boolean;
}

function emptyResult(
  bundleDir: string,
  errors: QualificationIssue[],
  warnings: QualificationIssue[],
  checks: number,
  extra: Partial<QualificationVerificationResult> = {},
): QualificationVerificationResult {
  const scorecard = extra.scorecard ?? [];
  const allowedClaims = extra.allowedClaims ?? [];
  const blockedClaims = extra.blockedClaims ?? [];
  return {
    schema: QUALIFICATION_VERIFICATION_SCHEMA,
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? 0 : 1,
    bundleDir,
    checks,
    errors,
    warnings,
    allowedClaims,
    blockedClaims,
    scorecard,
    summary: {
      bundleId: null,
      manifestSha256: null,
      qualified: false,
      canonicalEligible: false,
      tracks: 0,
      receiptsDeclared: 0,
      receiptsVerified: 0,
      scorecardRows: scorecard.length,
      passRows: 0,
      failRows: 0,
      unmeasuredRows: 0,
      allowedClaims,
      blockedClaims,
    },
    ...extra,
  };
}

/* --------------------------------------------------------------- verifier */

export function verifyQualificationBundle(
  bundleDir: string,
): QualificationVerificationResult {
  const errors: QualificationIssue[] = [];
  const warnings: QualificationIssue[] = [];
  const checkedKeys = new Set<string>();
  let checks = 0;

  const add = (code: string, path: string, message: string): void => {
    const key = `${code}\u0000${path}\u0000${message}`;
    if (checkedKeys.has(key)) return;
    checkedKeys.add(key);
    errors.push({ code, path, message: `${path}: ${message}` });
  };
  const addw = (code: string, path: string, message: string): void => {
    warnings.push({ code, path, message: `${path}: ${message}` });
  };

  /* --------------------------------------------------------------- manifest */
  checks += 1;
  const root = resolve(bundleDir);
  const manifestPath = join(root, QUALIFICATION_MANIFEST_FILENAME);
  let manifestText: string | null = null;
  let manifest: Record<string, unknown> | null = null;
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch {
    add(
      REASON_CODES.manifestMissing,
      QUALIFICATION_MANIFEST_FILENAME,
      "manifest.json is missing or unreadable",
    );
    return emptyResult(bundleDir, errors, warnings, checks);
  }
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (isRecord(parsed)) manifest = parsed;
    else add(REASON_CODES.manifestInvalid, QUALIFICATION_MANIFEST_FILENAME, "manifest must be a JSON object");
  } catch (error) {
    add(
      REASON_CODES.manifestJsonInvalid,
      QUALIFICATION_MANIFEST_FILENAME,
      `manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return emptyResult(bundleDir, errors, warnings, checks);
  }
  if (manifest === null) {
    return emptyResult(bundleDir, errors, warnings, checks);
  }
  const m = manifest;

  /* ---------------------------------------------------------- leak scan root */
  checks += 1;
  for (const leak of scanTextForLeaks(manifestText)) {
    add(leak.code, QUALIFICATION_MANIFEST_FILENAME, `public-safety leak detected (${leak.kind})`);
  }

  /* ---------------------------------------------------------- manifest shape */
  checks += 1;
  if (
    m.schema !== QUALIFICATION_BUNDLE_SCHEMA &&
    m.schema !== QUALIFICATION_VERIFICATION_SCHEMA
  ) {
    add(
      REASON_CODES.manifestSchemaInvalid,
      QUALIFICATION_MANIFEST_FILENAME,
      `schema must be "${QUALIFICATION_BUNDLE_SCHEMA}"`,
    );
  }
  if (!isNonEmptyString(m.bundleId)) {
    add(REASON_CODES.manifestInvalid, "manifest.bundleId", "bundleId must be a non-empty string");
  }
  if (!isIsoTimestamp(m.generatedAt)) {
    add(REASON_CODES.manifestInvalid, "manifest.generatedAt", "generatedAt must be an ISO-8601 timestamp with timezone");
  }
  if (!isSha256Hex(m.manifestSha256)) {
    add(REASON_CODES.manifestHashMismatch, "manifest.manifestSha256", "manifestSha256 must be a 64-char lowercase hex digest");
  } else {
    try {
      const expected = computeQualificationManifestDigest(m);
      if (expected !== m.manifestSha256) {
        add(
          REASON_CODES.manifestHashMismatch,
          "manifest.manifestSha256",
          `expected ${expected}, got ${m.manifestSha256}`,
        );
      }
    } catch (error) {
      add(
        REASON_CODES.manifestHashMismatch,
        "manifest.manifestSha256",
        `could not recompute manifest digest: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (typeof m.qualified !== "boolean") {
    add(REASON_CODES.manifestInvalid, "manifest.qualified", "qualified must be a boolean");
  }
  if (typeof m.canonicalEligible !== "boolean") {
    add(REASON_CODES.manifestInvalid, "manifest.canonicalEligible", "canonicalEligible must be a boolean");
  }

  /* ------------------------------------------------------------------ split */
  checks += 1;
  let splitId = "";
  let splitHash = "";
  let expectedQueryIds: string[] = [];
  const supersededHashes = new Set<string>();
  if (!isRecord(m.split)) {
    add(REASON_CODES.manifestInvalid, "manifest.split", "split must be an object");
  } else {
    const split = m.split;
    if (!isNonEmptyString(split.id)) {
      add(REASON_CODES.manifestInvalid, "manifest.split.id", "split.id must be a non-empty string");
    } else splitId = split.id;
    if (!isSha256Hex(split.splitHash)) {
      add(REASON_CODES.splitHashMismatch, "manifest.split.splitHash", "splitHash must be a 64-char lowercase hex digest");
    } else splitHash = split.splitHash;
    if (Array.isArray(split.supersededHashes)) {
      for (const hash of split.supersededHashes) {
        if (isSha256Hex(hash)) supersededHashes.add(hash);
        else add(REASON_CODES.manifestInvalid, "manifest.split.supersededHashes", "supersededHashes entries must be SHA-256 digests");
      }
    } else if (split.supersededHashes !== undefined) {
      add(REASON_CODES.manifestInvalid, "manifest.split.supersededHashes", "supersededHashes must be an array");
    }
    if (split.stale === true) {
      add(REASON_CODES.staleSplitHash, "manifest.split.stale", "manifest split is marked stale");
    }
    if (!Array.isArray(split.queryIds) || split.queryIds.length === 0) {
      add(REASON_CODES.manifestInvalid, "manifest.split.queryIds", "split.queryIds must be a non-empty array");
    } else {
      const seenSplitIds = new Set<string>();
      for (const [index, id] of split.queryIds.entries()) {
        if (!isNonEmptyString(id)) {
          add(REASON_CODES.manifestInvalid, `manifest.split.queryIds[${index}]`, "query ID must be a non-empty string");
          continue;
        }
        if (seenSplitIds.has(id)) {
          add(REASON_CODES.duplicateQueryId, `manifest.split.queryIds[${index}]`, `duplicate split query ID ${id}`);
        }
        seenSplitIds.add(id);
        expectedQueryIds.push(id);
      }
    }
    if (splitHash.length > 0 && supersededHashes.has(splitHash)) {
      add(REASON_CODES.staleSplitHash, "manifest.split.splitHash", "manifest splitHash is listed as superseded");
    }
  }

  /* ------------------------------------------------------------------- arms */
  checks += 1;
  const armIdentity: Record<Arm, { gitCommit: string; packageDigest: string } | null> = {
    B0: null,
    candidate: null,
  };
  for (const [field, arm] of [
    ["baseline", "B0"],
    ["candidate", "candidate"],
  ] as const) {
    const raw = m[field];
    if (!isRecord(raw)) {
      add(REASON_CODES.manifestInvalid, `manifest.${field}`, `${field} must be an object`);
      continue;
    }
    if (!isGitCommit(raw.gitCommit)) {
      add(REASON_CODES.manifestInvalid, `manifest.${field}.gitCommit`, "gitCommit must be a 40-char lowercase hex commit");
    }
    if (!isSha256Hex(raw.packageDigest)) {
      add(REASON_CODES.manifestInvalid, `manifest.${field}.packageDigest`, "packageDigest must be a 64-char lowercase hex digest");
    }
    if (!isNonEmptyString(raw.cortexVersion)) {
      add(REASON_CODES.manifestInvalid, `manifest.${field}.cortexVersion`, "cortexVersion must be a non-empty string");
    }
    if (isGitCommit(raw.gitCommit) && isSha256Hex(raw.packageDigest)) {
      armIdentity[arm] = { gitCommit: raw.gitCommit, packageDigest: raw.packageDigest };
    }
  }

  /* ---------------------------------------------------------------- tracks */
  checks += 1;
  const tracks: TrackContext[] = [];
  const trackById = new Map<string, TrackContext>();
  const seenDeclarationIds = new Set<string>();
  let receiptsDeclared = 0;

  if (!Array.isArray(m.tracks) || m.tracks.length === 0) {
    add(REASON_CODES.manifestInvalid, "manifest.tracks", "tracks must be a non-empty array");
  } else {
    m.tracks.forEach((rawTrack, trackIndex) => {
      const trackPath = `manifest.tracks[${trackIndex}]`;
      if (!isRecord(rawTrack)) {
        add(REASON_CODES.manifestInvalid, trackPath, "track must be an object");
        return;
      }
      if (!isNonEmptyString(rawTrack.id)) {
        add(REASON_CODES.manifestInvalid, `${trackPath}.id`, "track id must be a non-empty string");
        return;
      }
      const trackId = rawTrack.id;
      if (trackById.has(trackId)) {
        add(REASON_CODES.duplicateTrack, `${trackPath}.id`, `duplicate track ${trackId}`);
        return;
      }
      if (!isNonEmptyString(rawTrack.suiteId)) {
        add(REASON_CODES.manifestInvalid, `${trackPath}.suiteId`, "suiteId must be a non-empty string");
      }
      let paired = rawTrack.paired === true;
      if (rawTrack.paired !== undefined && typeof rawTrack.paired !== "boolean") {
        add(REASON_CODES.manifestInvalid, `${trackPath}.paired`, "paired must be a boolean");
      }
      let trackSplitHash: string | null = null;
      if (rawTrack.splitHash !== undefined) {
        if (!isSha256Hex(rawTrack.splitHash)) {
          add(REASON_CODES.splitHashMismatch, `${trackPath}.splitHash`, "track splitHash must be a 64-char lowercase hex digest");
        } else trackSplitHash = rawTrack.splitHash;
      }
      let declaredStatus: ClaimStatus | null = null;
      if (rawTrack.status !== undefined) {
        if (!isOneOf(rawTrack.status, CLAIM_STATUSES)) {
          add(REASON_CODES.scorecardStatusInvalid, `${trackPath}.status`, "track status must be pass, fail, or unmeasured");
        } else declaredStatus = rawTrack.status;
      }
      const receipts: ParsedReceipt[] = [];
      if (!Array.isArray(rawTrack.receipts) || rawTrack.receipts.length === 0) {
        add(REASON_CODES.missingSuiteReceipt, `${trackPath}.receipts`, "track declares no suite receipts");
      } else {
        rawTrack.receipts.forEach((rawDecl, declIndex) => {
          const declPath = `${trackPath}.receipts[${declIndex}]`;
          receiptsDeclared += 1;
          if (!isRecord(rawDecl)) {
            add(REASON_CODES.manifestInvalid, declPath, "receipt declaration must be an object");
            return;
          }
          let declId = "";
          if (!isNonEmptyString(rawDecl.id)) {
            add(REASON_CODES.manifestInvalid, `${declPath}.id`, "receipt declaration id must be a non-empty string");
          } else {
            declId = rawDecl.id;
            if (seenDeclarationIds.has(declId)) {
              add(REASON_CODES.duplicateReceiptDeclaration, `${declPath}.id`, `duplicate receipt declaration ${declId}`);
            }
            seenDeclarationIds.add(declId);
          }
          const arm = normalizeArm(rawDecl.arm);
          if (arm === null) {
            add(REASON_CODES.manifestInvalid, `${declPath}.arm`, "arm must be B0/baseline or candidate");
          }
          const declPathValue = isNonEmptyString(rawDecl.path) ? rawDecl.path : "";
          if (!isSafeRelativePath(declPathValue)) {
            add(REASON_CODES.receiptPathUnsafe, `${declPath}.path`, "receipt path must be a safe relative path inside the bundle");
          }
          if (!isSha256Hex(rawDecl.sha256)) {
            add(REASON_CODES.manifestInvalid, `${declPath}.sha256`, "declared receipt sha256 must be a 64-char lowercase hex digest");
          }
          const suiteId =
            rawDecl.suiteId === undefined
              ? isNonEmptyString(rawTrack.suiteId) ? rawTrack.suiteId : ""
              : isNonEmptyString(rawDecl.suiteId) ? rawDecl.suiteId : "";
          if (rawDecl.suiteId !== undefined && !isNonEmptyString(rawDecl.suiteId)) {
            add(REASON_CODES.manifestInvalid, `${declPath}.suiteId`, "suiteId must be a non-empty string when present");
          }
          const declaration: QualificationReceiptDeclaration = {
            id: declId,
            arm: arm ?? "candidate",
            path: declPathValue,
            sha256: typeof rawDecl.sha256 === "string" ? rawDecl.sha256 : "",
            ...(suiteId ? { suiteId } : {}),
            ...(typeof rawDecl.claimedCanonical === "boolean"
              ? { claimedCanonical: rawDecl.claimedCanonical }
              : {}),
            ...(typeof rawDecl.claimedQualified === "boolean"
              ? { claimedQualified: rawDecl.claimedQualified }
              : {}),
          };
          const absolutePath = isSafeRelativePath(declPathValue)
            ? resolveInside(root, declPathValue)
            : null;
          receipts.push({
            path: declPathValue,
            absolutePath,
            declaration: arm === null ? null : declaration,
            rawText: null,
            receipt: null,
            exists: false,
            hashMatches: false,
            arm: null,
            trackId: null,
            suiteId: null,
            status: null,
            runKind: null,
            healthy: false,
            degradedDeclared: false,
            canonicalEligible: false,
            qualified: false,
            claimsCanonical: false,
            claimsQualified: false,
            provider: null,
            modelsCanonical: null,
            gitCommit: null,
            packageDigest: null,
            evaluatorCommit: null,
            splitHash: null,
            queryIds: [],
            queryIdsPresent: false,
            degradedEvidence: false,
            valid: false,
          });
        });
      }
      if (receipts.some((entry) => entry.declaration !== null)) {
        const armsPresent = new Set(
          receipts
            .map((entry) => entry.declaration?.arm)
            .filter((arm): arm is Arm => arm !== undefined),
        );
        if (rawTrack.paired === true) paired = true;
        if (!paired && armsPresent.has("B0") && armsPresent.has("candidate")) paired = true;
        if (paired) {
          const b0Count = receipts.filter((entry) => entry.declaration?.arm === "B0").length;
          const candidateCount = receipts.filter((entry) => entry.declaration?.arm === "candidate").length;
          if (b0Count !== 1 || candidateCount !== 1) {
            add(
              REASON_CODES.missingPairedArm,
              `${trackPath}.receipts`,
              `paired track ${trackId} requires exactly one B0 and one candidate receipt (got ${b0Count} B0, ${candidateCount} candidate)`,
            );
          }
        }
      }
      const context: TrackContext = {
        index: trackIndex,
        id: trackId,
        suiteId: isNonEmptyString(rawTrack.suiteId) ? rawTrack.suiteId : "",
        paired,
        splitHash: trackSplitHash,
        declaredStatus,
        receipts,
      };
      tracks.push(context);
      trackById.set(trackId, context);
    });
  }

  /* ------------------------------------------- verify receipt files & hashes */
  checks += 1;
  let receiptsVerified = 0;
  for (const track of tracks) {
    const trackPrefix = `manifest.tracks[${track.index}]`;
    if (track.splitHash !== null) {
      if (supersededHashes.has(track.splitHash)) {
        add(REASON_CODES.staleSplitHash, `${trackPrefix}.splitHash`, "track splitHash is a superseded split");
      } else if (splitHash.length > 0 && track.splitHash !== splitHash) {
        add(REASON_CODES.splitHashMismatch, `${trackPrefix}.splitHash`, `track splitHash does not match manifest splitHash`);
      }
    }
    for (const [receiptIndex, parsed] of track.receipts.entries()) {
      const decl = parsed.declaration;
      const receiptPathLabel = parsed.path || `${trackPrefix}.receipts[${receiptIndex}]`;
      if (decl === null) continue;
      const declPath = `${trackPrefix}.receipts[${receiptIndex}]`;
      checks += 1;

      if (parsed.absolutePath === null) {
        add(REASON_CODES.receiptPathUnsafe, declPath, `receipt path ${JSON.stringify(decl.path)} escapes the bundle`);
        continue;
      }
      if (!existsSync(parsed.absolutePath) || !statSync(parsed.absolutePath).isFile()) {
        add(
          REASON_CODES.missingSuiteReceipt,
          receiptPathLabel,
          `declared receipt ${decl.id} (${decl.path}) is missing on disk`,
        );
        continue;
      }
      parsed.exists = true;
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(parsed.absolutePath);
        parsed.rawText = Buffer.from(bytes).toString("utf8");
      } catch (error) {
        add(
          REASON_CODES.missingSuiteReceipt,
          receiptPathLabel,
          `declared receipt could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const actualHash = sha256Hex(bytes);
      parsed.hashMatches = actualHash === decl.sha256;
      if (!parsed.hashMatches) {
        add(
          REASON_CODES.alteredFileHash,
          receiptPathLabel,
          `receipt ${decl.id} SHA-256 mismatch: expected ${decl.sha256}, got ${actualHash}`,
        );
      }
      for (const leak of scanTextForLeaks(parsed.rawText)) {
        add(
          leak.code,
          receiptPathLabel,
          `public-safety leak detected (${leak.kind})`,
        );
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(parsed.rawText);
      } catch (error) {
        add(
          REASON_CODES.receiptJsonInvalid,
          receiptPathLabel,
          `receipt is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!isRecord(parsedJson)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt must be a JSON object");
        continue;
      }
      parsed.receipt = parsedJson;
      receiptsVerified += 1;

      /* ---------------------------------------------------- receipt fields */
      const r = parsedJson;
      if (r.schema !== QUALIFICATION_RECEIPT_SCHEMA) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, `receipt schema must be "${QUALIFICATION_RECEIPT_SCHEMA}"`);
      }
      if (!isNonEmptyString(r.id)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt id must be a non-empty string");
      } else if (r.id !== decl.id) {
        add(REASON_CODES.receiptIdentityMismatch, receiptPathLabel, `receipt id ${r.id} does not match declaration ${decl.id}`);
      }
      if (!isNonEmptyString(r.trackId)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt trackId must be a non-empty string");
      } else if (r.trackId !== track.id) {
        add(REASON_CODES.receiptIdentityMismatch, receiptPathLabel, `receipt trackId ${r.trackId} does not match track ${track.id}`);
      }
      parsed.trackId = isNonEmptyString(r.trackId) ? r.trackId : null;
      const declaredSuiteId = decl.suiteId ?? track.suiteId;
      if (!isNonEmptyString(r.suiteId)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt suiteId must be a non-empty string");
      } else if (declaredSuiteId.length > 0 && r.suiteId !== declaredSuiteId) {
        add(REASON_CODES.receiptIdentityMismatch, receiptPathLabel, `receipt suiteId ${r.suiteId} does not match suite ${declaredSuiteId}`);
      }
      parsed.suiteId = isNonEmptyString(r.suiteId) ? r.suiteId : null;
      const receiptArm = normalizeArm(r.arm);
      if (receiptArm === null) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt arm must be B0/baseline or candidate");
      } else {
        parsed.arm = receiptArm;
        if (receiptArm !== decl.arm) {
          add(REASON_CODES.receiptIdentityMismatch, receiptPathLabel, `receipt arm ${receiptArm} does not match declaration arm ${decl.arm}`);
        }
      }
      if (!isOneOf(r.status, RECEIPT_STATUSES)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt status is invalid");
      } else parsed.status = r.status;
      if (!isOneOf(r.runKind, RUN_KINDS)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt runKind must be canonical, mock, or fixture");
      } else parsed.runKind = r.runKind;
      for (const boolField of ["healthy", "canonicalEligible", "qualified"] as const) {
        if (typeof r[boolField] !== "boolean") {
          add(REASON_CODES.receiptInvalid, receiptPathLabel, `receipt ${boolField} must be a boolean`);
        }
      }
      if (r.degraded !== undefined && typeof r.degraded !== "boolean") {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt degraded must be a boolean when present");
      }
      if (r.fallbackUsed !== undefined && typeof r.fallbackUsed !== "boolean") {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt fallbackUsed must be a boolean when present");
      }
      if (r.degradedReasons !== undefined) {
        if (!Array.isArray(r.degradedReasons) || !r.degradedReasons.every((value) => typeof value === "string")) {
          add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt degradedReasons must be a string array");
        }
      }
      if (r.fallbacks !== undefined) {
        if (!Array.isArray(r.fallbacks) || !r.fallbacks.every((value) => typeof value === "string")) {
          add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt fallbacks must be a string array");
        }
      }
      if (r.providerErrors !== undefined && (typeof r.providerErrors !== "number" || !Number.isInteger(r.providerErrors) || r.providerErrors < 0)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt providerErrors must be a non-negative integer");
      }
      if (!isGitCommit(r.gitCommit)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt gitCommit must be a 40-char lowercase hex commit");
      } else parsed.gitCommit = r.gitCommit;
      if (!isSha256Hex(r.packageDigest)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt packageDigest must be a 64-char lowercase hex digest");
      } else parsed.packageDigest = r.packageDigest;
      if (!isGitCommit(r.evaluatorCommit)) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt evaluatorCommit must be a 40-char lowercase hex commit");
      } else parsed.evaluatorCommit = r.evaluatorCommit;
      const provider = normalizeProvider(r.provider);
      if (provider === null) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt provider must be a non-empty string or object with id/name");
      } else parsed.provider = provider;
      const models = normalizeModels(r.models);
      if (!models.ok) {
        add(REASON_CODES.receiptInvalid, receiptPathLabel, "receipt models must be a non-empty model receipt map");
      } else parsed.modelsCanonical = models.canonical;
      if (!isSha256Hex(r.splitHash)) {
        add(REASON_CODES.splitHashMismatch, receiptPathLabel, "receipt splitHash must be a 64-char lowercase hex digest");
      } else parsed.splitHash = r.splitHash;
      if (r.splitId !== undefined && (!isNonEmptyString(r.splitId) || (splitId.length > 0 && r.splitId !== splitId))) {
        add(REASON_CODES.splitHashMismatch, receiptPathLabel, `receipt splitId ${JSON.stringify(r.splitId)} does not match manifest split ${splitId}`);
      }

      parsed.healthy = r.healthy === true;
      parsed.degradedDeclared = r.degraded === true;
      parsed.canonicalEligible = r.canonicalEligible === true;
      parsed.qualified = r.qualified === true;
      parsed.claimsCanonical = decl.claimedCanonical === true;
      parsed.claimsQualified = decl.claimedQualified === true;
      parsed.degradedEvidence =
        parsed.degradedDeclared ||
        r.fallbackUsed === true ||
        (Array.isArray(r.degradedReasons) && r.degradedReasons.length > 0) ||
        (Array.isArray(r.fallbacks) && r.fallbacks.length > 0) ||
        models.degradedRoles.length > 0 ||
        (typeof r.providerErrors === "number" && r.providerErrors > 0);

      /* -------------------------------------------------- mode claim checks */
      if (parsed.runKind === "mock") {
        const claimsCanonical =
          parsed.canonicalEligible ||
          parsed.qualified ||
          parsed.claimsCanonical ||
          parsed.claimsQualified;
        if (claimsCanonical) {
          add(
            REASON_CODES.mockReceiptClaimedCanonical,
            receiptPathLabel,
            "mock receipt is claimed canonical/qualified",
          );
        }
      }
      if (parsed.runKind === "fixture") {
        const claimsQualified =
          parsed.canonicalEligible ||
          parsed.qualified ||
          parsed.claimsCanonical ||
          parsed.claimsQualified;
        if (claimsQualified) {
          add(
            REASON_CODES.fixtureReceiptClaimedQualified,
            receiptPathLabel,
            "fixture receipt is claimed canonical/qualified",
          );
        }
      }

      /* -------------------------------------------- degraded fallback check */
      if (parsed.degradedEvidence) {
        const claimsHealthy = parsed.healthy || parsed.canonicalEligible || parsed.qualified;
        if (claimsHealthy || (r.degraded !== undefined && r.degraded === false)) {
          add(
            REASON_CODES.degradedFallbackMarkedHealthy,
            receiptPathLabel,
            "degraded/fallback receipt is marked healthy, complete, canonical, or qualified",
          );
        }
      }

      /* ------------------------------------------ unmeasured receipt claims */
      if (parsed.status === "unmeasured") {
        if (parsed.qualified || parsed.canonicalEligible || parsed.claimsQualified || parsed.claimsCanonical) {
          add(
            REASON_CODES.unmeasuredTrackPromotedToPass,
            receiptPathLabel,
            "unmeasured receipt claims canonical/qualified status",
          );
        }
      }

      /* ---------------------------------------------------- split hash check */
      if (parsed.splitHash !== null) {
        if (supersededHashes.has(parsed.splitHash)) {
          add(
            REASON_CODES.staleSplitHash,
            receiptPathLabel,
            "receipt splitHash is stale (listed in supersededHashes)",
          );
        } else if (splitHash.length > 0 && parsed.splitHash !== splitHash) {
          add(
            REASON_CODES.splitHashMismatch,
            receiptPathLabel,
            "receipt splitHash does not match manifest splitHash",
          );
        }
      }

      /* ----------------------------------------------------- query IDs check */
      let rawQueryIds: unknown[] | null = null;
      if (Array.isArray(r.queryIds)) rawQueryIds = r.queryIds;
      else if (Array.isArray(r.queries)) {
        rawQueryIds = r.queries.map((entry) =>
          isRecord(entry) ? entry.queryId : entry,
        );
        parsed.queryIdsPresent = true;
      }
      if (Array.isArray(r.queryIds)) parsed.queryIdsPresent = true;
      if (rawQueryIds !== null) {
        const seenQueryIds = new Set<string>();
        const ids: string[] = [];
        for (const [queryIndex, rawId] of rawQueryIds.entries()) {
          if (!isNonEmptyString(rawId)) {
            add(REASON_CODES.receiptInvalid, receiptPathLabel, `queryIds[${queryIndex}] must be a non-empty string`);
            continue;
          }
          if (!SAFE_ID_RE.test(rawId)) {
            add(REASON_CODES.receiptInvalid, receiptPathLabel, `queryIds[${queryIndex}] must be a safe identifier`);
          }
          if (seenQueryIds.has(rawId)) {
            add(REASON_CODES.duplicateQueryId, receiptPathLabel, `duplicate query ID ${rawId}`);
          }
          seenQueryIds.add(rawId);
          ids.push(rawId);
        }
        parsed.queryIds = ids;
        if (r.queryCount !== undefined) {
          if (typeof r.queryCount !== "number" || !Number.isInteger(r.queryCount) || r.queryCount < 0) {
            add(REASON_CODES.queryCountMismatch, receiptPathLabel, "queryCount must be a non-negative integer");
          } else if (r.queryCount !== ids.length) {
            add(
              REASON_CODES.queryCountMismatch,
              receiptPathLabel,
              `queryCount ${r.queryCount} does not match ${ids.length} query IDs`,
            );
          }
        }
        if (parsed.status !== "unmeasured") {
          const expectedSet = new Set(expectedQueryIds);
          const actualSet = new Set(ids);
          const missing = expectedQueryIds.filter((id) => !actualSet.has(id));
          const unexpected = [...actualSet].filter((id) => !expectedSet.has(id));
          for (const id of missing) {
            add(REASON_CODES.missingQueryId, receiptPathLabel, `missing required query ID ${id}`);
          }
          for (const id of unexpected) {
            add(REASON_CODES.unexpectedQueryId, receiptPathLabel, `unexpected query ID ${id}`);
          }
        }
      } else if (parsed.status !== "unmeasured") {
        add(
          REASON_CODES.missingQueryId,
          receiptPathLabel,
          "receipt declares no queryIds/queries for a measured track",
        );
      }

      /* --------------------------------------- arm identity vs manifest arm */
      const expectedArm = armIdentity[decl.arm];
      if (expectedArm !== null) {
        if (parsed.gitCommit !== null && parsed.gitCommit !== expectedArm.gitCommit) {
          add(
            REASON_CODES.mixedCommitDigest,
            receiptPathLabel,
            `${decl.arm} receipt gitCommit does not match declared arm commit`,
          );
        }
        if (parsed.packageDigest !== null && parsed.packageDigest !== expectedArm.packageDigest) {
          add(
            REASON_CODES.mixedCommitDigest,
            receiptPathLabel,
            `${decl.arm} receipt packageDigest does not match declared arm package`,
          );
        }
      }
    }
  }

  /* ---------------------------------------------------- paired consistency */
  checks += 1;
  for (const track of tracks) {
    const b0 = track.receipts.find((entry) => entry.declaration?.arm === "B0" && entry.receipt !== null);
    const candidate = track.receipts.find((entry) => entry.declaration?.arm === "candidate" && entry.receipt !== null);
    if (b0 === undefined || candidate === undefined) continue;
    const trackLabel = `manifest.tracks[${track.index}]`;
    if (b0.provider !== null && candidate.provider !== null && b0.provider !== candidate.provider) {
      add(
        REASON_CODES.mixedModelProvider,
        trackLabel,
        `paired track ${track.id} mixes providers: ${b0.provider} vs ${candidate.provider}`,
      );
    }
    if (
      b0.modelsCanonical !== null &&
      candidate.modelsCanonical !== null &&
      b0.modelsCanonical !== candidate.modelsCanonical
    ) {
      add(
        REASON_CODES.mixedModelProvider,
        trackLabel,
        `paired track ${track.id} mixes model sets between B0 and candidate`,
      );
    }
    if (
      b0.evaluatorCommit !== null &&
      candidate.evaluatorCommit !== null &&
      b0.evaluatorCommit !== candidate.evaluatorCommit
    ) {
      add(
        REASON_CODES.mixedCommitDigest,
        trackLabel,
        `paired track ${track.id} mixes evaluator commit digests between B0 and candidate`,
      );
    }
    if (
      b0.status !== "unmeasured" &&
      candidate.status !== "unmeasured" &&
      b0.queryIds.length > 0 &&
      candidate.queryIds.length > 0
    ) {
      const b0Set = new Set(b0.queryIds);
      const candidateSet = new Set(candidate.queryIds);
      for (const id of b0Set) {
        if (!candidateSet.has(id)) {
          add(
            REASON_CODES.missingQueryId,
            trackLabel,
            `paired track ${track.id} candidate is missing query ID ${id} present in B0`,
          );
        }
      }
      for (const id of candidateSet) {
        if (!b0Set.has(id)) {
          add(
            REASON_CODES.missingQueryId,
            trackLabel,
            `paired track ${track.id} B0 is missing query ID ${id} present in candidate`,
          );
        }
      }
    }
    if (track.declaredStatus === "unmeasured") {
      // handled by scorecard promotion check; no pair error by itself
    }
  }

  /* -------------------------------------------------------------- scorecard */
  checks += 1;
  const scorecardResults: ScorecardRowVerification[] = [];
  const claimRows: Array<{ claim: string; status: ClaimStatus; trackQualified: boolean; trackUnmeasured: boolean; trackMockOrFixture: boolean; trackDegraded: boolean; trackFailed: boolean }> = [];
  const seenRowIds = new Set<string>();
  const seenClaims = new Set<string>();
  let scorecardDeclared = false;
  if (!Array.isArray(m.scorecard) || m.scorecard.length === 0) {
    add(REASON_CODES.manifestInvalid, "manifest.scorecard", "scorecard must be a non-empty array");
  } else {
    scorecardDeclared = true;
    m.scorecard.forEach((rawRow, rowIndex) => {
      const rowPath = `manifest.scorecard[${rowIndex}]`;
      if (!isRecord(rawRow)) {
        add(REASON_CODES.manifestInvalid, rowPath, "scorecard row must be an object");
        return;
      }
      if (!isNonEmptyString(rawRow.id)) {
        add(REASON_CODES.manifestInvalid, `${rowPath}.id`, "scorecard row id must be a non-empty string");
      } else if (seenRowIds.has(rawRow.id)) {
        add(REASON_CODES.duplicateClaim, `${rowPath}.id`, `duplicate scorecard row id ${rawRow.id}`);
      } else seenRowIds.add(rawRow.id);
      if (!isNonEmptyString(rawRow.claim)) {
        add(REASON_CODES.manifestInvalid, `${rowPath}.claim`, "scorecard row claim must be a non-empty string");
      } else if (seenClaims.has(rawRow.claim)) {
        add(REASON_CODES.duplicateClaim, `${rowPath}.claim`, `duplicate claim ${rawRow.claim}`);
      } else seenClaims.add(rawRow.claim);
      if (!isNonEmptyString(rawRow.trackId)) {
        add(REASON_CODES.manifestInvalid, `${rowPath}.trackId`, "scorecard row trackId must be a non-empty string");
      }
      if (!isOneOf(rawRow.status, CLAIM_STATUSES)) {
        add(REASON_CODES.scorecardStatusInvalid, `${rowPath}.status`, "row status must be pass, fail, or unmeasured");
      }
      if (!isNonEmptyString(rawRow.reason)) {
        add(REASON_CODES.manifestInvalid, `${rowPath}.reason`, "scorecard row reason must be a non-empty string");
      }
      const rowId = isNonEmptyString(rawRow.id) ? rawRow.id : `row-${rowIndex}`;
      const claim = isNonEmptyString(rawRow.claim) ? rawRow.claim : rowId;
      const trackId = isNonEmptyString(rawRow.trackId) ? rawRow.trackId : "";
      const declaredStatus: ClaimStatus = isOneOf(rawRow.status, CLAIM_STATUSES)
        ? rawRow.status
        : "unmeasured";
      const track = trackById.get(trackId);
      if (track === undefined) {
        add(REASON_CODES.scorecardTrackMissing, rowPath, `scorecard row references unknown track ${trackId || "(missing)"}`);
      }
      const trackReceipts = track?.receipts ?? [];
      const hasUnmeasuredReceipt = trackReceipts.some(
        (entry) => entry.status === "unmeasured" || entry.declaration === null,
      );
      const trackUnmeasured =
        track?.declaredStatus === "unmeasured" || hasUnmeasuredReceipt;
      const trackMockOrFixture = trackReceipts.some(
        (entry) => entry.runKind === "mock" || entry.runKind === "fixture",
      );
      const trackDegraded = trackReceipts.some(
        (entry) => entry.degradedEvidence || entry.runKind === null,
      );
      const trackFailed = trackReceipts.some(
        (entry) =>
          entry.status !== null &&
          entry.status !== "complete" &&
          entry.status !== "unmeasured",
      );
      const trackQualified =
        track !== undefined &&
        trackReceipts.length > 0 &&
        track.declaredStatus !== "unmeasured" &&
        trackReceipts.every(
          (entry) =>
            entry.exists &&
            entry.hashMatches &&
            entry.receipt !== null &&
            entry.status === "complete" &&
            entry.runKind === "canonical" &&
            entry.healthy &&
            !entry.degradedEvidence &&
            entry.canonicalEligible &&
            entry.qualified &&
            !entry.claimsCanonical &&
            !entry.claimsQualified &&
            entry.queryIdsPresent &&
            entry.queryIds.length > 0,
        );

      let effectiveStatus: ClaimStatus = declaredStatus;
      let allowed = declaredStatus === "pass" && trackQualified;

      if (declaredStatus === "pass") {
        if (track === undefined) {
          effectiveStatus = "unmeasured";
        } else if (trackUnmeasured) {
          add(
            REASON_CODES.unmeasuredTrackPromotedToPass,
            rowPath,
            `scorecard row ${rowId} promotes unmeasured track ${trackId} to pass`,
          );
          effectiveStatus = "unmeasured";
          allowed = false;
        } else if (trackMockOrFixture) {
          if (trackReceipts.some((entry) => entry.runKind === "fixture")) {
            add(
              REASON_CODES.fixtureReceiptClaimedQualified,
              rowPath,
              `scorecard row ${rowId} claims fixture track ${trackId} qualified`,
            );
          } else {
            add(
              REASON_CODES.mockReceiptClaimedCanonical,
              rowPath,
              `scorecard row ${rowId} claims mock track ${trackId} canonical`,
            );
          }
          effectiveStatus = "unmeasured";
          allowed = false;
        } else if (trackDegraded) {
          add(
            REASON_CODES.degradedFallbackMarkedHealthy,
            rowPath,
            `scorecard row ${rowId} claims degraded track ${trackId} healthy/pass`,
          );
          effectiveStatus = "unmeasured";
          allowed = false;
        } else if (!trackQualified) {
          add(
            REASON_CODES.trackNotQualifiedClaimedPass,
            rowPath,
            `scorecard row ${rowId} claims pass without a complete canonical qualified track`,
          );
          effectiveStatus = trackFailed ? "fail" : "unmeasured";
          allowed = false;
        }
      } else {
        allowed = false;
      }

      if (declaredStatus === "pass" && !allowed && effectiveStatus === "pass") {
        effectiveStatus = "unmeasured";
      }
      scorecardResults.push({
        id: rowId,
        claim,
        trackId,
        declaredStatus,
        effectiveStatus,
        allowed,
        reason: isNonEmptyString(rawRow.reason) ? rawRow.reason : "",
      });
      claimRows.push({
        claim,
        status: declaredStatus,
        trackQualified,
        trackUnmeasured,
        trackMockOrFixture,
        trackDegraded,
        trackFailed,
      });
    });
  }

  /* ------------------------------------------------ qualification & claims */
  checks += 1;
  const structuralErrors = errors.length;
  const allRowsPass =
    scorecardDeclared &&
    scorecardResults.length > 0 &&
    scorecardResults.every((row) => row.declaredStatus === "pass" && row.allowed);
  const allTracksQualified =
    tracks.length > 0 &&
    tracks.every((track) => {
      if (track.declaredStatus === "unmeasured") return false;
      return track.receipts.every(
        (entry) =>
          entry.exists &&
          entry.hashMatches &&
          entry.receipt !== null &&
          entry.status === "complete" &&
          entry.runKind === "canonical" &&
          entry.healthy &&
          !entry.degradedEvidence &&
          entry.canonicalEligible &&
          entry.qualified,
      );
    });
  const expectedQualified =
    structuralErrors === 0 && allRowsPass && allTracksQualified;
  const expectedCanonicalEligible = expectedQualified;

  if (m.qualified === true && !expectedQualified) {
    add(
      REASON_CODES.forgeQualified,
      "manifest.qualified",
      "manifest claims qualified=true but not every track and scorecard row is verified qualified",
    );
  }
  if (m.canonicalEligible === true && !expectedCanonicalEligible) {
    add(
      REASON_CODES.forgeCanonicalEligible,
      "manifest.canonicalEligible",
      "manifest claims canonicalEligible=true but the bundle is not complete/canonical/qualified",
    );
  }

  const ok = errors.length === 0;
  const qualified = ok && expectedQualified;
  const canonicalEligible = ok && expectedCanonicalEligible;
  const declaredClaims = scorecardResults.map((row) => row.claim);
  let allowedClaims: string[];
  let blockedClaims: string[];
  if (!ok) {
    allowedClaims = [];
    blockedClaims = [...new Set(declaredClaims)];
  } else {
    allowedClaims = [];
    blockedClaims = [];
    const seen = new Set<string>();
    for (const row of scorecardResults) {
      if (seen.has(row.claim)) continue;
      seen.add(row.claim);
      if (row.declaredStatus === "pass" && row.allowed) allowedClaims.push(row.claim);
      else blockedClaims.push(row.claim);
    }
  }

  const passRows = scorecardResults.filter((row) => row.effectiveStatus === "pass").length;
  const failRows = scorecardResults.filter((row) => row.effectiveStatus === "fail").length;
  const unmeasuredRows = scorecardResults.filter(
    (row) => row.effectiveStatus === "unmeasured",
  ).length;

  if (scorecardResults.some((row) => row.declaredStatus === "unmeasured")) {
    addw(
      "unmeasured_tracks_present",
      "manifest.scorecard",
      "one or more scorecard rows are honestly unmeasured; their claims are blocked",
    );
  }

  return {
    schema: QUALIFICATION_VERIFICATION_SCHEMA,
    ok,
    exitCode: ok ? 0 : 1,
    bundleDir,
    checks,
    errors,
    warnings,
    allowedClaims,
    blockedClaims,
    scorecard: scorecardResults,
    summary: {
      bundleId: isNonEmptyString(m.bundleId) ? m.bundleId : null,
      manifestSha256: isSha256Hex(m.manifestSha256) ? m.manifestSha256 : null,
      qualified,
      canonicalEligible,
      tracks: tracks.length,
      receiptsDeclared,
      receiptsVerified,
      scorecardRows: scorecardResults.length,
      passRows,
      failRows,
      unmeasuredRows,
      allowedClaims,
      blockedClaims,
    },
  };
}

/* ---------------------------------------------------------------------- CLI */

const USAGE = [
  "Cortex qualification receipt verifier (offline)",
  "",
  "  bun --no-env-file evals/reproduce/src/p62-verifier.ts verify <bundle-dir> [--json]",
  "",
  "  Exit codes: 0 valid/honest, 1 invalid, 2 usage error.",
].join("\n");

function runCli(argv: readonly string[]): number {
  const args = [...argv];
  const json = args.includes("--json");
  const cleaned = args.filter((arg) => arg !== "--json");
  const command = cleaned[0];
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "verify") {
    const dir = cleaned[1];
    if (!dir) {
      process.stderr.write(`usage error: verify requires a bundle directory\n${USAGE}\n`);
      return 2;
    }
    const result = verifyQualificationBundle(resolve(dir));
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.ok) {
      process.stdout.write(
        `OK qualified=${String(result.summary.qualified)} allowed=${result.allowedClaims.length} blocked=${result.blockedClaims.length}\n`,
      );
    } else {
      process.stderr.write(
        `INVALID (${result.errors.length} errors): ${result.errors.map((issue) => issue.code).join(", ")}\n`,
      );
    }
    return result.exitCode;
  }
  process.stderr.write(`usage error: unknown command ${command}\n${USAGE}\n`);
  return 2;
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
