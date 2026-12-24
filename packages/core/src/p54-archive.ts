/**
 * Wave 54 §6.2 — read-only preview parser for neutral local archives.
 *
 * The archive is a directory with a versioned `manifest.json`, declared scope
 * mappings, source files with content hashes and byte lengths, optional origins
 * and timestamps, optional identities, and attributed claims. This module only
 * *reads* and reports; there is no apply path and no CLI registration here.
 *
 * Safety rules pinned by the preview:
 *  - fail closed on unknown schema versions, missing/malformed manifests,
 *    escaped paths, symlinks, checksum/size mismatches and exceeded limits;
 *  - list every supported field and every concrete skipped/omitted field;
 *  - never execute imported instructions/directives, restore exported webhooks
 *    or adopt external credentials/approvals (values are omitted from output);
 *  - warn on active directives, ambiguous identity and missing provenance;
 *  - propose deterministic isolated (`private`) scope IDs so repeated previews
 *    produce stable mappings with zero writes.
 */

import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { join, sep } from "node:path";

import { canonicalize, sha256Hex } from "./crypto.ts";

/** Only this manifest schema is accepted by the preview parser. */
export const LOCAL_ARCHIVE_SCHEMA = "cortex/local-archive@1" as const;

export type LocalArchiveSchema = typeof LOCAL_ARCHIVE_SCHEMA;

export interface LocalArchiveLimits {
  /** Maximum bytes for `manifest.json`. */
  maxManifestBytes: number;
  /** Maximum bytes for one source file. */
  maxFileBytes: number;
  /** Maximum summed bytes over all source files. */
  maxTotalBytes: number;
  maxScopes: number;
  maxSources: number;
  maxClaims: number;
  maxIdentities: number;
}

export const DEFAULT_LOCAL_ARCHIVE_LIMITS: Readonly<LocalArchiveLimits> = Object.freeze({
  maxManifestBytes: 1_048_576,
  maxFileBytes: 10_485_760,
  maxTotalBytes: 52_428_800,
  maxScopes: 100,
  maxSources: 1_000,
  maxClaims: 10_000,
  maxIdentities: 1_000,
});

/** Known supported fields; any other field is reported in `skippedFields`. */
export const LOCAL_ARCHIVE_SUPPORTED_FIELDS = Object.freeze({
  manifest: Object.freeze([
    "schema",
    "archiveId",
    "createdAt",
    "exportedBy",
    "scopes",
    "sources",
    "claims",
    "identities",
  ]),
  scope: Object.freeze(["id", "name", "kind", "origin", "recordedAt"]),
  source: Object.freeze([
    "id",
    "path",
    "scopeId",
    "contentHash",
    "bytes",
    "mediaType",
    "origin",
    "recordedAt",
    "validAt",
    "invalidAt",
    "title",
    "role",
  ]),
  claim: Object.freeze([
    "id",
    "sourceId",
    "text",
    "attributedTo",
    "claimKey",
    "origin",
    "recordedAt",
    "validAt",
    "invalidAt",
  ]),
  identity: Object.freeze(["id", "displayName", "aliases", "origin"]),
});

export type LocalArchiveErrorCode =
  | "invalid_archive_root"
  | "missing_manifest"
  | "malformed_manifest"
  | "manifest_too_large"
  | "unsupported_schema"
  | "invalid_manifest"
  | "too_many_scopes"
  | "too_many_sources"
  | "too_many_claims"
  | "too_many_identities"
  | "duplicate_scope_id"
  | "duplicate_source_id"
  | "duplicate_claim_id"
  | "duplicate_identity_id"
  | "unknown_scope"
  | "unknown_source"
  | "invalid_field"
  | "invalid_timestamp"
  | "invalid_interval"
  | "invalid_source_path"
  | "unsafe_path"
  | "missing_file"
  | "file_too_large"
  | "archive_too_large"
  | "size_mismatch"
  | "invalid_content_hash"
  | "checksum_mismatch";

export type LocalArchiveWarningCode =
  | "ambiguous_identity"
  | "active_directive"
  | "missing_provenance"
  | "omitted_webhook"
  | "omitted_credential"
  | "external_approval_omitted";

export type LocalArchiveSkipReason =
  | "unsupported_field"
  | "directive"
  | "webhook"
  | "credential"
  | "external_approval";

export type LocalArchiveOmissionKind =
  | "directive"
  | "webhook"
  | "credential"
  | "external_approval";

export interface LocalArchiveError {
  code: LocalArchiveErrorCode;
  location: string;
  field?: string;
  message: string;
}

export interface LocalArchiveWarning {
  code: LocalArchiveWarningCode;
  location: string;
  field?: string;
  message: string;
}

export interface LocalArchiveSkippedField {
  location: string;
  field: string;
  reason: LocalArchiveSkipReason;
}

export interface LocalArchiveOmission {
  kind: LocalArchiveOmissionKind;
  location: string;
  field: string;
  count?: number;
  reason: string;
}

export interface LocalArchiveScopeMapping {
  archiveScopeId: string;
  /** Deterministic isolated scope id proposed for a future explicit apply. */
  proposedScopeId: string;
  name: string;
  /** A future apply only targets a new isolated scope. */
  kind: "private";
  isolated: true;
  declaredKind?: string;
  origin?: string;
  recordedAt?: number;
  ambiguousIdentity: boolean;
}

export interface LocalArchiveSourcePreview {
  id: string;
  path: string;
  scopeId?: string;
  proposedScopeId?: string;
  contentHash: string;
  declaredBytes?: number;
  actualBytes?: number;
  bytesMatch: boolean;
  checksumVerified: boolean;
  accepted: boolean;
  mediaType?: string;
  title?: string;
  role?: string;
  origin?: string;
  recordedAt?: number;
  validAt?: number;
  invalidAt?: number;
  /** UTF-8 text of the file when it was read within limits. */
  text?: string;
}

export interface LocalArchiveClaimPreview {
  id: string;
  sourceId: string;
  text: string;
  attributedTo?: string;
  attributedIdentityId?: string;
  ambiguousIdentity: boolean;
  claimKey?: string;
  origin?: string;
  recordedAt?: number;
  validAt?: number;
  invalidAt?: number;
  /** Imported judgments never carry trusted standing until locally reviewed. */
  requiresReview: true;
  standing: "unreviewed";
  accepted: boolean;
}

export interface LocalArchiveIdentityPreview {
  id: string;
  displayName?: string;
  aliases: string[];
  origin?: string;
}

export interface LocalArchivePreview {
  dryRun: true;
  schema: string | null;
  archiveId: string | null;
  createdAt?: number;
  exportedBy?: string;
  ok: boolean;
  limits: LocalArchiveLimits;
  scopeMappings: LocalArchiveScopeMapping[];
  sources: LocalArchiveSourcePreview[];
  claims: LocalArchiveClaimPreview[];
  identities: LocalArchiveIdentityPreview[];
  supportedFields: string[];
  skippedFields: LocalArchiveSkippedField[];
  omissions: LocalArchiveOmission[];
  warnings: LocalArchiveWarning[];
  errors: LocalArchiveError[];
  counts: {
    scopes: number;
    sources: number;
    acceptedSources: number;
    claims: number;
    acceptedClaims: number;
    totalBytes: number;
  };
}

export interface LocalArchivePreviewOptions {
  limits?: Partial<LocalArchiveLimits>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeIdentity(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function resolveLimits(overrides: Partial<LocalArchiveLimits> | undefined): LocalArchiveLimits {
  const limits: LocalArchiveLimits = { ...DEFAULT_LOCAL_ARCHIVE_LIMITS };
  if (!overrides) return limits;
  for (const key of Object.keys(limits) as Array<keyof LocalArchiveLimits>) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`p54-archive: limit ${key} must be a positive integer`);
    }
    limits[key] = value;
  }
  return limits;
}

function supportedFieldList(): string[] {
  const out: string[] = [];
  for (const [record, fields] of Object.entries(LOCAL_ARCHIVE_SUPPORTED_FIELDS)) {
    for (const field of fields) out.push(`${record}.${field}`);
  }
  return out;
}

/** Deterministic, isolated local scope id proposed for a future explicit apply. */
export function proposedLocalScopeId(archiveId: string, archiveScopeId: string): string {
  return `scope_${sha256Hex(
    canonicalize({ archiveId, archiveScopeId, kind: "private" }),
  ).slice(0, 16)}`;
}

function normalizeKey(key: string): string {
  return key.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

const DIRECTIVE_KEYS = new Set(["instruction", "instructions", "directive", "directives"]);
const WEBHOOK_KEYS = new Set(["webhook", "webhooks", "webhookurl", "webhookurls"]);
const CREDENTIAL_KEYS = new Set([
  "credential",
  "credentials",
  "secret",
  "secrets",
  "token",
  "tokens",
  "apikey",
  "apikeys",
  "password",
  "passwords",
  "permissions",
  "auth",
]);
const APPROVAL_KEYS = new Set([
  "approval",
  "approvals",
  "externalapproval",
  "externalapprovals",
  "approvedby",
  "approver",
  "approvalaudithash",
  "standing",
  "trust",
  "integrity",
]);
const INACTIVE_DIRECTIVE_STATUSES = new Set([
  "inactive",
  "archived",
  "retired",
  "disabled",
  "draft",
  "expired",
]);

function entryIsActive(entry: unknown): boolean {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (!isRecord(entry)) return true;
  if (entry.active === false) return false;
  if (typeof entry.status === "string") {
    return !INACTIVE_DIRECTIVE_STATUSES.has(entry.status.trim().toLowerCase());
  }
  return true;
}

function directiveEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return [value];
}

function fieldPath(location: string, field: string): string {
  return location.length > 0 ? `${location}.${field}` : field;
}

function classifyExtraField(
  location: string,
  field: string,
  value: unknown,
  report: Pick<LocalArchivePreview, "skippedFields" | "omissions" | "warnings">,
): void {
  const key = normalizeKey(field);
  if (DIRECTIVE_KEYS.has(key)) {
    const entries = directiveEntries(value);
    report.skippedFields.push({ location, field, reason: "directive" });
    report.omissions.push({
      kind: "directive",
      location,
      field,
      count: entries.length,
      reason: "imported instruction/directive omitted and not executed",
    });
    entries.forEach((entry, index) => {
      if (!entryIsActive(entry)) return;
      const entryLocation = Array.isArray(value)
        ? `${fieldPath(location, field)}[${index}]`
        : fieldPath(location, field);
      report.warnings.push({
        code: "active_directive",
        location: entryLocation,
        field,
        message: "active imported directive was omitted and not executed",
      });
    });
    return;
  }
  if (WEBHOOK_KEYS.has(key)) {
    report.skippedFields.push({ location, field, reason: "webhook" });
    report.omissions.push({
      kind: "webhook",
      location,
      field,
      reason: "external webhook configuration omitted and not restored",
    });
    report.warnings.push({
      code: "omitted_webhook",
      location: fieldPath(location, field),
      field,
      message: "external webhook configuration was omitted and not restored",
    });
    return;
  }
  if (CREDENTIAL_KEYS.has(key)) {
    report.skippedFields.push({ location, field, reason: "credential" });
    report.omissions.push({
      kind: "credential",
      location,
      field,
      reason: "external credential omitted and not adopted",
    });
    report.warnings.push({
      code: "omitted_credential",
      location: fieldPath(location, field),
      field,
      message: "external credential field was omitted and not adopted",
    });
    return;
  }
  if (APPROVAL_KEYS.has(key)) {
    report.skippedFields.push({ location, field, reason: "external_approval" });
    report.omissions.push({
      kind: "external_approval",
      location,
      field,
      reason: "external approval omitted; imported judgments still require local review",
    });
    report.warnings.push({
      code: "external_approval_omitted",
      location: fieldPath(location, field),
      field,
      message: "external approval field was omitted and is not trusted locally",
    });
    return;
  }
  report.skippedFields.push({ location, field, reason: "unsupported_field" });
}

function classifyUnknownFields(
  location: string,
  record: Record<string, unknown>,
  supported: readonly string[],
  report: Pick<LocalArchivePreview, "skippedFields" | "omissions" | "warnings">,
): void {
  const known = new Set(supported);
  for (const [field, value] of Object.entries(record)) {
    if (known.has(field)) continue;
    classifyExtraField(location, field, value, report);
  }
}

interface TimestampResult {
  value?: number;
  error?: boolean;
}

function readTimestamp(value: unknown): TimestampResult {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return { error: true };
  }
  return { value };
}

function readOptionalString(
  record: Record<string, unknown>,
  field: string,
  location: string,
  errors: LocalArchiveError[],
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value)) {
    errors.push({
      code: "invalid_field",
      location,
      field,
      message: `${field} must be a non-empty string`,
    });
    return undefined;
  }
  return value;
}

function readOptionalTimestamps(
  record: Record<string, unknown>,
  location: string,
  errors: LocalArchiveError[],
): { recordedAt?: number; validAt?: number; invalidAt?: number } {
  const out: { recordedAt?: number; validAt?: number; invalidAt?: number } = {};
  for (const field of ["recordedAt", "validAt", "invalidAt"] as const) {
    const result = readTimestamp(record[field]);
    if (result.error) {
      errors.push({
        code: "invalid_timestamp",
        location,
        field,
        message: `${field} must be an integer UTC millisecond timestamp`,
      });
      continue;
    }
    if (result.value !== undefined) out[field] = result.value;
  }
  if (
    out.validAt !== undefined &&
    out.invalidAt !== undefined &&
    out.invalidAt <= out.validAt
  ) {
    errors.push({
      code: "invalid_interval",
      location,
      field: "invalidAt",
      message: "invalidAt must be after validAt",
    });
  }
  return out;
}

/**
 * Require a clean relative POSIX path inside the archive root.
 * Returns the path segments, or an error code plus message.
 */
function checkArchivePath(
  rawPath: string,
): { segments: string[] } | { code: "invalid_source_path" | "unsafe_path"; message: string } {
  if (rawPath.includes("\0")) {
    return { code: "unsafe_path", message: "source path contains a NUL byte" };
  }
  if (rawPath.includes("\\")) {
    return { code: "unsafe_path", message: "source path must use POSIX separators" };
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/u.test(rawPath)) {
    return { code: "unsafe_path", message: "source path must be relative to the archive root" };
  }
  const segments = rawPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return {
      code: "unsafe_path",
      message: "source path contains an empty, '.' or '..' segment",
    };
  }
  return { segments };
}

function lstatOrError(path: string): { stats?: Stats; missing: boolean; error?: string } {
  try {
    return { stats: lstatSync(path), missing: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { missing: true };
    return { missing: false, error: String(error) };
  }
}

function pathInsideRoot(rootReal: string, realPath: string): boolean {
  return realPath === rootReal || realPath.startsWith(`${rootReal}${sep}`);
}

/**
 * Preview a neutral local archive without writing anything.
 *
 * Structural and file problems are accumulated in `errors`; `ok` is true only
 * when `errors` is empty. Warnings, skipped fields and omissions never make an
 * otherwise valid archive fail.
 */
export function previewLocalArchive(
  archiveDir: string,
  options: LocalArchivePreviewOptions = {},
): LocalArchivePreview {
  const limits = resolveLimits(options.limits);
  const report: LocalArchivePreview = {
    dryRun: true,
    schema: null,
    archiveId: null,
    ok: false,
    limits,
    scopeMappings: [],
    sources: [],
    claims: [],
    identities: [],
    supportedFields: supportedFieldList(),
    skippedFields: [],
    omissions: [],
    warnings: [],
    errors: [],
    counts: {
      scopes: 0,
      sources: 0,
      acceptedSources: 0,
      claims: 0,
      acceptedClaims: 0,
      totalBytes: 0,
    },
  };
  const errors = report.errors;

  let rootInfo: Stats;
  try {
    rootInfo = statSync(archiveDir);
  } catch {
    errors.push({
      code: "invalid_archive_root",
      location: ".",
      message: "archive directory cannot be inspected",
    });
    return report;
  }
  if (!rootInfo.isDirectory()) {
    errors.push({
      code: "invalid_archive_root",
      location: ".",
      message: "archive path is not a directory",
    });
    return report;
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(archiveDir);
  } catch {
    errors.push({
      code: "invalid_archive_root",
      location: ".",
      message: "archive directory cannot be resolved",
    });
    return report;
  }

  const manifestPath = join(archiveDir, "manifest.json");
  const manifestLink = lstatOrError(manifestPath);
  if (manifestLink.missing) {
    errors.push({
      code: "missing_manifest",
      location: "manifest.json",
      message: "archive has no manifest.json",
    });
    return report;
  }
  if (manifestLink.error || !manifestLink.stats) {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json cannot be inspected",
    });
    return report;
  }
  if (manifestLink.stats.isSymbolicLink()) {
    errors.push({
      code: "unsafe_path",
      location: "manifest.json",
      message: "manifest.json must not be a symlink",
    });
    return report;
  }
  if (!manifestLink.stats.isFile()) {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json is not a regular file",
    });
    return report;
  }
  try {
    if (!pathInsideRoot(rootReal, realpathSync(manifestPath))) {
      errors.push({
        code: "unsafe_path",
        location: "manifest.json",
        message: "manifest.json resolves outside the archive root",
      });
      return report;
    }
  } catch {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json cannot be resolved",
    });
    return report;
  }
  if (manifestLink.stats.size > limits.maxManifestBytes) {
    errors.push({
      code: "manifest_too_large",
      location: "manifest.json",
      message: `manifest.json is ${manifestLink.stats.size} bytes (limit ${limits.maxManifestBytes})`,
    });
    return report;
  }

  let manifestText: string;
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json cannot be read",
    });
    return report;
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestText) as unknown;
  } catch {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json is not valid JSON",
    });
    return report;
  }
  if (!isRecord(parsedManifest)) {
    errors.push({
      code: "malformed_manifest",
      location: "manifest.json",
      message: "manifest.json must contain a JSON object",
    });
    return report;
  }
  const manifest = parsedManifest;

  if (typeof manifest.schema === "string") report.schema = manifest.schema;
  if (manifest.schema !== LOCAL_ARCHIVE_SCHEMA) {
    errors.push({
      code: "unsupported_schema",
      location: "manifest",
      field: "schema",
      message: `unsupported archive schema ${JSON.stringify(manifest.schema ?? null)}; expected ${LOCAL_ARCHIVE_SCHEMA}`,
    });
    return report;
  }
  if (!isNonEmptyString(manifest.archiveId)) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "archiveId",
      message: "archiveId must be a non-empty string",
    });
    return report;
  }
  const archiveId = manifest.archiveId;
  report.archiveId = archiveId;

  const createdAt = readTimestamp(manifest.createdAt);
  if (createdAt.error) {
    errors.push({
      code: "invalid_timestamp",
      location: "manifest",
      field: "createdAt",
      message: "createdAt must be an integer UTC millisecond timestamp",
    });
  } else if (createdAt.value !== undefined) {
    report.createdAt = createdAt.value;
  } else {
    report.warnings.push({
      code: "missing_provenance",
      location: "manifest",
      field: "createdAt",
      message: "manifest has no createdAt timestamp",
    });
  }
  if (manifest.exportedBy !== undefined) {
    if (isNonEmptyString(manifest.exportedBy)) report.exportedBy = manifest.exportedBy;
    else {
      errors.push({
        code: "invalid_field",
        location: "manifest",
        field: "exportedBy",
        message: "exportedBy must be a non-empty string",
      });
    }
  }

  if (!Array.isArray(manifest.scopes)) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "scopes",
      message: "scopes must be an array",
    });
    return report;
  }
  if (!Array.isArray(manifest.sources)) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "sources",
      message: "sources must be an array",
    });
    return report;
  }
  if (manifest.claims !== undefined && !Array.isArray(manifest.claims)) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "claims",
      message: "claims must be an array",
    });
    return report;
  }
  if (manifest.identities !== undefined && !Array.isArray(manifest.identities)) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "identities",
      message: "identities must be an array",
    });
    return report;
  }
  const rawScopeEntries = manifest.scopes as unknown[];
  const rawSourceEntries = manifest.sources as unknown[];
  const rawClaimEntries = Array.isArray(manifest.claims) ? (manifest.claims as unknown[]) : [];
  const rawIdentityEntries = Array.isArray(manifest.identities)
    ? (manifest.identities as unknown[])
    : [];

  // Manifest-level unsupported/omitted fields are inspected before children.
  classifyUnknownFields("manifest", manifest, LOCAL_ARCHIVE_SUPPORTED_FIELDS.manifest, report);
  if (rawScopeEntries.length === 0) {
    errors.push({
      code: "invalid_manifest",
      location: "manifest",
      field: "scopes",
      message: "archive must declare at least one scope",
    });
  }
  if (rawScopeEntries.length > limits.maxScopes) {
    errors.push({
      code: "too_many_scopes",
      location: "manifest",
      field: "scopes",
      message: `archive declares ${rawScopeEntries.length} scopes (limit ${limits.maxScopes})`,
    });
  }
  if (rawSourceEntries.length > limits.maxSources) {
    errors.push({
      code: "too_many_sources",
      location: "manifest",
      field: "sources",
      message: `archive declares ${rawSourceEntries.length} sources (limit ${limits.maxSources})`,
    });
  }
  if (rawClaimEntries.length > limits.maxClaims) {
    errors.push({
      code: "too_many_claims",
      location: "manifest",
      field: "claims",
      message: `archive declares ${rawClaimEntries.length} claims (limit ${limits.maxClaims})`,
    });
  }
  if (rawIdentityEntries.length > limits.maxIdentities) {
    errors.push({
      code: "too_many_identities",
      location: "manifest",
      field: "identities",
      message: `archive declares ${rawIdentityEntries.length} identities (limit ${limits.maxIdentities})`,
    });
  }

  // ---- scopes ----
  const scopeById = new Map<string, LocalArchiveScopeMapping>();
  const normalizedScopeIds = new Map<string, string>();
  const normalizedScopeNames = new Map<string, string>();
  rawScopeEntries.slice(0, limits.maxScopes).forEach((entry, index) => {
    const location = `scopes[${index}]`;
    if (!isRecord(entry)) {
      errors.push({
        code: "invalid_field",
        location,
        message: "scope entry must be an object",
      });
      return;
    }
    classifyUnknownFields(location, entry, LOCAL_ARCHIVE_SUPPORTED_FIELDS.scope, report);
    const id = entry.id;
    if (!isNonEmptyString(id)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "id",
        message: "scope id must be a non-empty string",
      });
      return;
    }
    if (scopeById.has(id)) {
      errors.push({
        code: "duplicate_scope_id",
        location,
        field: "id",
        message: `duplicate scope id '${id}'`,
      });
      return;
    }
    const normalizedId = normalizeIdentity(id);
    const idTwin = normalizedScopeIds.get(normalizedId);
    let ambiguousIdentity = false;
    if (idTwin !== undefined && idTwin !== id) {
      ambiguousIdentity = true;
      report.warnings.push({
        code: "ambiguous_identity",
        location,
        field: "id",
        message: `scope id '${id}' is ambiguous with '${idTwin}' after normalization`,
      });
    } else {
      normalizedScopeIds.set(normalizedId, id);
    }
    let name = id;
    if (entry.name !== undefined) {
      if (isNonEmptyString(entry.name)) name = entry.name;
      else {
        errors.push({
          code: "invalid_field",
          location,
          field: "name",
          message: "scope name must be a non-empty string",
        });
      }
    }
    const normalizedName = normalizeIdentity(name);
    const nameTwin = normalizedScopeNames.get(normalizedName);
    if (nameTwin !== undefined && nameTwin !== id) {
      ambiguousIdentity = true;
      report.warnings.push({
        code: "ambiguous_identity",
        location,
        field: "name",
        message: `scope name '${name}' is ambiguous with scope '${nameTwin}'`,
      });
    } else {
      normalizedScopeNames.set(normalizedName, id);
    }
    const declaredKind = readOptionalString(entry, "kind", location, errors);
    const origin = readOptionalString(entry, "origin", location, errors);
    const times = readOptionalTimestamps(entry, location, errors);
    const mapping: LocalArchiveScopeMapping = {
      archiveScopeId: id,
      proposedScopeId: proposedLocalScopeId(archiveId, id),
      name,
      kind: "private",
      isolated: true,
      ...(declaredKind !== undefined ? { declaredKind } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(times.recordedAt !== undefined ? { recordedAt: times.recordedAt } : {}),
      ambiguousIdentity,
    };
    scopeById.set(id, mapping);
    report.scopeMappings.push(mapping);
    report.counts.scopes += 1;
  });

  // ---- identities ----
  const identityById = new Map<string, LocalArchiveIdentityPreview>();
  const normalizedIdentityIds = new Map<string, string>();
  const labelToIdentities = new Map<string, Set<string>>();
  const ambiguousLabels = new Set<string>();
  rawIdentityEntries.slice(0, limits.maxIdentities).forEach((entry, index) => {
    const location = `identities[${index}]`;
    if (!isRecord(entry)) {
      errors.push({
        code: "invalid_field",
        location,
        message: "identity entry must be an object",
      });
      return;
    }
    classifyUnknownFields(location, entry, LOCAL_ARCHIVE_SUPPORTED_FIELDS.identity, report);
    const id = entry.id;
    if (!isNonEmptyString(id)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "id",
        message: "identity id must be a non-empty string",
      });
      return;
    }
    if (identityById.has(id)) {
      errors.push({
        code: "duplicate_identity_id",
        location,
        field: "id",
        message: `duplicate identity id '${id}'`,
      });
      return;
    }
    const normalizedId = normalizeIdentity(id);
    const idTwin = normalizedIdentityIds.get(normalizedId);
    if (idTwin !== undefined && idTwin !== id) {
      report.warnings.push({
        code: "ambiguous_identity",
        location,
        field: "id",
        message: `identity id '${id}' is ambiguous with '${idTwin}' after normalization`,
      });
    } else {
      normalizedIdentityIds.set(normalizedId, id);
    }
    const displayName = readOptionalString(entry, "displayName", location, errors);
    const origin = readOptionalString(entry, "origin", location, errors);
    const aliases: string[] = [];
    if (entry.aliases !== undefined) {
      if (!Array.isArray(entry.aliases)) {
        errors.push({
          code: "invalid_field",
          location,
          field: "aliases",
          message: "identity aliases must be an array of strings",
        });
      } else {
        entry.aliases.forEach((alias, aliasIndex) => {
          if (isNonEmptyString(alias)) aliases.push(alias);
          else {
            errors.push({
              code: "invalid_field",
              location,
              field: `aliases[${aliasIndex}]`,
              message: "identity alias must be a non-empty string",
            });
          }
        });
      }
    }
    identityById.set(id, {
      id,
      ...(displayName !== undefined ? { displayName } : {}),
      aliases,
      ...(origin !== undefined ? { origin } : {}),
    });
    const labels = new Set<string>();
    if (displayName !== undefined) labels.add(normalizeIdentity(displayName));
    for (const alias of aliases) labels.add(normalizeIdentity(alias));
    for (const label of labels) {
      const group = labelToIdentities.get(label) ?? new Set<string>();
      group.add(id);
      labelToIdentities.set(label, group);
      if (group.size > 1) ambiguousLabels.add(label);
    }
  });
  for (const identity of identityById.values()) report.identities.push(identity);
  for (const label of [...ambiguousLabels].sort()) {
    report.warnings.push({
      code: "ambiguous_identity",
      location: "identities",
      field: "aliases",
      message: `identity label '${label}' matches more than one identity`,
    });
  }

  // ---- sources ----
  const sourceById = new Map<string, LocalArchiveSourcePreview>();
  const normalizedSourceIds = new Map<string, string>();
  let totalSourceBytes = 0;
  let totalLimitReported = false;
  rawSourceEntries.slice(0, limits.maxSources).forEach((entry, index) => {
    const location = `sources[${index}]`;
    if (!isRecord(entry)) {
      errors.push({
        code: "invalid_field",
        location,
        message: "source entry must be an object",
      });
      return;
    }
    const errorsBefore = errors.length;
    classifyUnknownFields(location, entry, LOCAL_ARCHIVE_SUPPORTED_FIELDS.source, report);
    const id = entry.id;
    if (!isNonEmptyString(id)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "id",
        message: "source id must be a non-empty string",
      });
      return;
    }
    if (sourceById.has(id)) {
      errors.push({
        code: "duplicate_source_id",
        location,
        field: "id",
        message: `duplicate source id '${id}'`,
      });
      return;
    }
    const normalizedId = normalizeIdentity(id);
    const idTwin = normalizedSourceIds.get(normalizedId);
    if (idTwin !== undefined && idTwin !== id) {
      report.warnings.push({
        code: "ambiguous_identity",
        location,
        field: "id",
        message: `source id '${id}' is ambiguous with '${idTwin}' after normalization`,
      });
    } else {
      normalizedSourceIds.set(normalizedId, id);
    }

    let localOk = true;
    const rawScopeId = entry.scopeId;
    let scopeId: string | undefined;
    if (!isNonEmptyString(rawScopeId)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "scopeId",
        message: "source scopeId must be a non-empty string",
      });
      localOk = false;
    } else if (!scopeById.has(rawScopeId)) {
      errors.push({
        code: "unknown_scope",
        location,
        field: "scopeId",
        message: `source references unknown scope '${rawScopeId}'`,
      });
      scopeId = rawScopeId;
      localOk = false;
    } else {
      scopeId = rawScopeId;
    }
    const proposedScopeId = scopeId !== undefined ? scopeById.get(scopeId)?.proposedScopeId : undefined;

    const rawPath = entry.path;
    let segments: string[] | undefined;
    let pathString = "";
    if (!isNonEmptyString(rawPath)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "path",
        message: "source path must be a non-empty string",
      });
      localOk = false;
    } else {
      pathString = rawPath;
      const checked = checkArchivePath(rawPath);
      if ("segments" in checked) segments = checked.segments;
      else {
        errors.push({
          code: checked.code,
          location,
          field: "path",
          message: `${checked.message} '${rawPath}'`,
        });
        localOk = false;
      }
    }

    const rawHash = entry.contentHash;
    let contentHash = "";
    let hashFormatOk = false;
    if (typeof rawHash === "string" && /^[0-9a-fA-F]{64}$/u.test(rawHash)) {
      contentHash = rawHash.toLowerCase();
      hashFormatOk = true;
    } else {
      errors.push({
        code: "invalid_content_hash",
        location,
        field: "contentHash",
        message: "contentHash must be a 64-character SHA-256 hex digest",
      });
      localOk = false;
      if (typeof rawHash === "string") contentHash = rawHash;
    }

    const rawBytes = entry.bytes;
    let declaredBytes: number | undefined;
    if (typeof rawBytes === "number" && Number.isSafeInteger(rawBytes) && rawBytes >= 0) {
      declaredBytes = rawBytes;
    } else {
      errors.push({
        code: "invalid_field",
        location,
        field: "bytes",
        message: "bytes must be a non-negative integer",
      });
      localOk = false;
    }

    const mediaType = readOptionalString(entry, "mediaType", location, errors);
    const title = readOptionalString(entry, "title", location, errors);
    const role = readOptionalString(entry, "role", location, errors);
    const origin = readOptionalString(entry, "origin", location, errors);
    const times = readOptionalTimestamps(entry, location, errors);
    if (origin === undefined && times.recordedAt === undefined) {
      report.warnings.push({
        code: "missing_provenance",
        location,
        field: "origin",
        message: "source has neither origin nor recordedAt",
      });
    }

    let actualBytes: number | undefined;
    let checksumVerified = false;
    let bytesMatch = false;
    let text: string | undefined;
    if (segments) {
      const fullPath = join(archiveDir, ...segments);
      const link = lstatOrError(fullPath);
      if (link.missing) {
        errors.push({
          code: "missing_file",
          location,
          field: "path",
          message: `source file '${pathString}' does not exist`,
        });
        localOk = false;
      } else if (link.error || !link.stats) {
        errors.push({
          code: "unsafe_path",
          location,
          field: "path",
          message: `source file '${pathString}' cannot be inspected`,
        });
        localOk = false;
      } else if (link.stats.isSymbolicLink()) {
        errors.push({
          code: "unsafe_path",
          location,
          field: "path",
          message: `source file '${pathString}' must not be a symlink`,
        });
        localOk = false;
      } else if (!link.stats.isFile()) {
        errors.push({
          code: "unsafe_path",
          location,
          field: "path",
          message: `source file '${pathString}' is not a regular file`,
        });
        localOk = false;
      } else {
        let inside = false;
        try {
          inside = pathInsideRoot(rootReal, realpathSync(fullPath));
        } catch {
          inside = false;
        }
        if (!inside) {
          errors.push({
            code: "unsafe_path",
            location,
            field: "path",
            message: `source file '${pathString}' resolves outside the archive root`,
          });
          localOk = false;
        } else {
          actualBytes = link.stats.size;
          totalSourceBytes += actualBytes;
          report.counts.totalBytes = totalSourceBytes;
          if (declaredBytes !== undefined) {
            bytesMatch = actualBytes === declaredBytes;
            if (!bytesMatch) {
              errors.push({
                code: "size_mismatch",
                location,
                field: "bytes",
                message: `declared ${declaredBytes} bytes but '${pathString}' is ${actualBytes} bytes`,
              });
              localOk = false;
            }
          }
          let readTooLarge = false;
          if (actualBytes > limits.maxFileBytes) {
            errors.push({
              code: "file_too_large",
              location,
              field: "path",
              message: `source file '${pathString}' is ${actualBytes} bytes (limit ${limits.maxFileBytes})`,
            });
            localOk = false;
            readTooLarge = true;
          }
          if (totalSourceBytes > limits.maxTotalBytes) {
            if (!totalLimitReported) {
              errors.push({
                code: "archive_too_large",
                location,
                field: "sources",
                message: `source files total ${totalSourceBytes} bytes (limit ${limits.maxTotalBytes})`,
              });
              totalLimitReported = true;
            }
            localOk = false;
            readTooLarge = true;
          }
          if (!readTooLarge) {
            let buffer: Buffer | undefined;
            try {
              buffer = readFileSync(fullPath);
            } catch {
              errors.push({
                code: "missing_file",
                location,
                field: "path",
                message: `source file '${pathString}' cannot be read`,
              });
              localOk = false;
            }
            if (buffer) {
              actualBytes = buffer.length;
              if (hashFormatOk) {
                checksumVerified = sha256Hex(buffer) === contentHash;
                if (!checksumVerified) {
                  errors.push({
                    code: "checksum_mismatch",
                    location,
                    field: "contentHash",
                    message: `content of '${pathString}' does not match contentHash`,
                  });
                  localOk = false;
                }
              }
              text = buffer.toString("utf8");
            }
          }
        }
      }
    }

    const accepted =
      localOk &&
      errors.length === errorsBefore &&
      checksumVerified &&
      bytesMatch &&
      text !== undefined;
    const source: LocalArchiveSourcePreview = {
      id,
      path: pathString,
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(proposedScopeId !== undefined ? { proposedScopeId } : {}),
      contentHash,
      ...(declaredBytes !== undefined ? { declaredBytes } : {}),
      ...(actualBytes !== undefined ? { actualBytes } : {}),
      bytesMatch,
      checksumVerified,
      accepted,
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(times.recordedAt !== undefined ? { recordedAt: times.recordedAt } : {}),
      ...(times.validAt !== undefined ? { validAt: times.validAt } : {}),
      ...(times.invalidAt !== undefined ? { invalidAt: times.invalidAt } : {}),
      ...(text !== undefined ? { text } : {}),
    };
    sourceById.set(id, source);
    report.sources.push(source);
    report.counts.sources += 1;
    if (accepted) report.counts.acceptedSources += 1;
  });

  // ---- claims ----
  const claimIds = new Set<string>();
  const normalizedClaimIds = new Map<string, string>();
  rawClaimEntries.slice(0, limits.maxClaims).forEach((entry, index) => {
    const location = `claims[${index}]`;
    if (!isRecord(entry)) {
      errors.push({
        code: "invalid_field",
        location,
        message: "claim entry must be an object",
      });
      return;
    }
    const errorsBefore = errors.length;
    classifyUnknownFields(location, entry, LOCAL_ARCHIVE_SUPPORTED_FIELDS.claim, report);
    const id = entry.id;
    if (!isNonEmptyString(id)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "id",
        message: "claim id must be a non-empty string",
      });
      return;
    }
    if (claimIds.has(id)) {
      errors.push({
        code: "duplicate_claim_id",
        location,
        field: "id",
        message: `duplicate claim id '${id}'`,
      });
      return;
    }
    claimIds.add(id);
    const normalizedId = normalizeIdentity(id);
    const idTwin = normalizedClaimIds.get(normalizedId);
    if (idTwin !== undefined && idTwin !== id) {
      report.warnings.push({
        code: "ambiguous_identity",
        location,
        field: "id",
        message: `claim id '${id}' is ambiguous with '${idTwin}' after normalization`,
      });
    } else {
      normalizedClaimIds.set(normalizedId, id);
    }

    let localOk = true;
    const sourceId = entry.sourceId;
    let sourceValid = false;
    if (!isNonEmptyString(sourceId)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "sourceId",
        message: "claim sourceId must be a non-empty string",
      });
      localOk = false;
    } else {
      const parent = sourceById.get(sourceId);
      if (!parent) {
        errors.push({
          code: "unknown_source",
          location,
          field: "sourceId",
          message: `claim references unknown source '${sourceId}'`,
        });
        localOk = false;
      } else {
        sourceValid = parent.accepted;
        if (!sourceValid) localOk = false;
      }
    }

    const text = entry.text;
    if (!isNonEmptyString(text)) {
      errors.push({
        code: "invalid_field",
        location,
        field: "text",
        message: "claim text must be a non-empty string",
      });
      return;
    }

    const attributedTo = readOptionalString(entry, "attributedTo", location, errors);
    const claimKey = readOptionalString(entry, "claimKey", location, errors);
    const origin = readOptionalString(entry, "origin", location, errors);
    const times = readOptionalTimestamps(entry, location, errors);

    let attributedIdentityId: string | undefined;
    let ambiguousIdentity = false;
    if (attributedTo !== undefined) {
      const matches = labelToIdentities.get(normalizeIdentity(attributedTo));
      if (matches && matches.size > 1) {
        ambiguousIdentity = true;
        report.warnings.push({
          code: "ambiguous_identity",
          location,
          field: "attributedTo",
          message: `claim attribution '${attributedTo}' matches more than one identity`,
        });
      } else if (matches && matches.size === 1) {
        attributedIdentityId = [...matches][0];
      }
    } else {
      report.warnings.push({
        code: "missing_provenance",
        location,
        field: "attributedTo",
        message: "claim has no attribution",
      });
    }

    const accepted = localOk && errors.length === errorsBefore && sourceValid;
    const claim: LocalArchiveClaimPreview = {
      id,
      sourceId: typeof sourceId === "string" ? sourceId : "",
      text,
      ...(attributedTo !== undefined ? { attributedTo } : {}),
      ...(attributedIdentityId !== undefined ? { attributedIdentityId } : {}),
      ambiguousIdentity,
      ...(claimKey !== undefined ? { claimKey } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(times.recordedAt !== undefined ? { recordedAt: times.recordedAt } : {}),
      ...(times.validAt !== undefined ? { validAt: times.validAt } : {}),
      ...(times.invalidAt !== undefined ? { invalidAt: times.invalidAt } : {}),
      requiresReview: true,
      standing: "unreviewed",
      accepted,
    };
    report.claims.push(claim);
    report.counts.claims += 1;
    if (accepted) report.counts.acceptedClaims += 1;
  });

  report.ok = report.errors.length === 0;
  return report;
}
