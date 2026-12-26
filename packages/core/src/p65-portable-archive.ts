/**
 * Wave 65 — L6 versioned, neutral portable memory archive
 * (`cortex/portable-archive@1`).
 *
 * The archive is a canonical, deterministic JSON snapshot that stays useful
 * even when Cortex is not installed:
 *
 *  - **Export** (`exportPortableArchive`) serializes evidence, beliefs,
 *    derivations, tombstones, curation overlays, presentation feedback, living
 *    pages and source cursors into canonical sorted arrays sealed with a
 *    SHA-256 `archiveDigest`. Source cursors are credential-free: every
 *    credential-shaped field is removed recursively and the cursor is marked
 *    `requiresRebind: true` on the way out.
 *  - **Preview** (`previewArchiveApply`) and **apply** (`applyPortableArchive`)
 *    validate the digest, schema and every evidence content hash before any
 *    write. Apply supports an idempotent dry-run and a real `--apply` into an
 *    isolated target scope. Tombstones are written first and consulted for
 *    every existing and incoming evidence/belief record so a forgotten value
 *    can never be resurrected (`OB-09`). Any tamper or schema error leaves the
 *    target state byte-identical (atomic rollback).
 *  - **Projection** (`projectArchiveToMarkdown`) emits a plain Markdown + OKF
 *    v0.2 directory bundle (`README.md` + `okf/...`) readable without Cortex,
 *    models, network or credentials.
 *
 * Everything is pure and deterministic: no clock, random source, environment
 * variable, model or network is consulted.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  canonicalize,
  normalizeClaimValueKey,
  normalizeValueKey,
  sha256Hex,
} from "./crypto.ts";
import { CortexError } from "./types.ts";

/** The only portable-archive schema accepted by this module. */
export const PORTABLE_ARCHIVE_SCHEMA = "cortex/portable-archive@1" as const;
export type PortableArchiveSchema = typeof PORTABLE_ARCHIVE_SCHEMA;

/** OKF version emitted by the Markdown projection. */
export const PORTABLE_MARKDOWN_OKF_VERSION = "0.2" as const;

// ---------------------------------------------------------------------------
// Public record and archive shapes
// ---------------------------------------------------------------------------

export interface PortableEvidenceRecord {
  id: string;
  scopeId?: string;
  content?: string | null;
  contentHash?: string;
  signature?: string;
  status?: string;
  cryptoShred?: boolean;
  seq?: number;
  [key: string]: unknown;
}

export interface PortableBeliefRecord {
  id: string;
  scopeId?: string;
  kind?: string;
  claimKey?: string;
  content?: string;
  contentHash?: string;
  standing?: string;
  signature?: string;
  payloadHash?: string;
  seq?: number;
  [key: string]: unknown;
}

export interface PortableDerivationRecord {
  childId: string;
  parentType: string;
  parentId: string;
  edgeStrength?: string;
  scopeId?: string;
  createdAt?: number;
  attachedAfterSign?: boolean;
  [key: string]: unknown;
}

export interface PortableTombstoneRecord {
  id: string;
  scopeId?: string;
  valueHash: string;
  targetId?: string;
  reason?: string;
  signedBy?: string;
  signature?: string;
  createdAt?: number;
  seq?: number;
  [key: string]: unknown;
}

export interface PortableCurationOverlayRecord {
  id: string;
  scopeId?: string;
  [key: string]: unknown;
}

export interface PortableFeedbackRecord {
  id: string;
  scopeId?: string;
  eventId?: string;
  [key: string]: unknown;
}

export interface PortableLivingPageRecord {
  id: string;
  pageId?: string;
  scopeId?: string;
  slug?: string;
  title?: string;
  sections?: unknown[];
  [key: string]: unknown;
}

export interface PortableSourceCursorRecord {
  id: string;
  scopeId?: string;
  requiresRebind: true;
  [key: string]: unknown;
}

export interface PortableArchiveCounts {
  evidence: number;
  beliefs: number;
  derivations: number;
  tombstones: number;
  curationOverlays: number;
  feedback: number;
  livingPages: number;
  sourceCursors: number;
}

export interface PortableArchive {
  schema: PortableArchiveSchema;
  archiveId: string;
  createdAt: number;
  exportedAt: number;
  sourceScopeId: string | null;
  evidence: PortableEvidenceRecord[];
  beliefs: PortableBeliefRecord[];
  derivations: PortableDerivationRecord[];
  tombstones: PortableTombstoneRecord[];
  curationOverlays: PortableCurationOverlayRecord[];
  feedback: PortableFeedbackRecord[];
  livingPages: PortableLivingPageRecord[];
  sourceCursors: PortableSourceCursorRecord[];
  counts: PortableArchiveCounts;
  archiveDigest: string;
}

/** Neutral snapshot accepted by `exportPortableArchive`. */
export interface PortableArchiveSnapshot {
  archiveId?: string;
  scopeId?: string;
  sourceScopeId?: string;
  createdAt?: number;
  exportedAt?: number;
  evidence?: readonly unknown[];
  beliefs?: readonly unknown[];
  derivations?: readonly unknown[];
  tombstones?: readonly unknown[];
  curationOverlays?: readonly unknown[];
  feedback?: readonly unknown[];
  livingPages?: readonly unknown[];
  sourceCursors?: readonly unknown[];
  [key: string]: unknown;
}

/** Mutable neutral target state used by preview/apply. */
export interface PortableArchiveTargetState {
  scopeId?: string;
  evidence?: PortableEvidenceRecord[];
  beliefs?: PortableBeliefRecord[];
  derivations?: PortableDerivationRecord[];
  tombstones?: PortableTombstoneRecord[];
  curationOverlays?: PortableCurationOverlayRecord[];
  feedback?: PortableFeedbackRecord[];
  livingPages?: PortableLivingPageRecord[];
  sourceCursors?: PortableSourceCursorRecord[];
  [key: string]: unknown;
}

export interface PortableArchiveIssue {
  code: string;
  location: string;
  message: string;
}

export interface PortableArchiveContentHashFailure {
  id: string;
  expected: string;
  actual: string;
}

export interface PortableArchiveValidation {
  ok: boolean;
  archive: PortableArchive | null;
  errors: PortableArchiveIssue[];
  digest: { expected: string; actual: string; ok: boolean } | null;
  evidenceHashesChecked: number;
  evidenceHashesVerified: number;
  contentHashFailures: PortableArchiveContentHashFailure[];
}

export interface PortableArchiveApplyCounts {
  evidence: number;
  beliefs: number;
  derivations: number;
  tombstones: number;
  curationOverlays: number;
  feedback: number;
  livingPages: number;
  sourceCursors: number;
}

export interface PortableArchivePreview {
  dryRun: true;
  ok: boolean;
  schema: string | null;
  archiveId?: string;
  archiveDigest?: string;
  digestVerified: boolean;
  targetScopeId: string;
  isolated: true;
  errors: PortableArchiveIssue[];
  warnings: string[];
  archiveCounts: PortableArchiveApplyCounts;
  imported: PortableArchiveApplyCounts;
  duplicates: PortableArchiveApplyCounts;
  tombstoneBlocked: string[];
  tombstoneBlockedEvidence: string[];
  tombstoneBlockedBeliefs: string[];
  retractedByTombstone: string[];
  derivationsSkipped: string[];
  requiresRebind: string[];
  idempotent: boolean;
}

export interface PortableArchiveApplyOptions {
  /** Isolated destination scope; deterministic from the digest when omitted. */
  targetScopeId?: string;
  /** When true, compute the exact plan without mutating `targetState`. */
  dryRun?: boolean;
  /** Restore the pristine target state if any error occurs (default true). */
  rollbackOnError?: boolean;
  /** When false, dry-run/apply return `{ ok: false }` instead of throwing. */
  throwOnError?: boolean;
}

export interface PortableArchiveApplyResult extends Omit<PortableArchivePreview, "dryRun"> {
  dryRun: boolean;
  applied: boolean;
  rollback: { enabled: boolean; performed: boolean };
  state: PortableArchiveTargetState;
}

export class PortableArchiveError extends CortexError {
  readonly issues: PortableArchiveIssue[];
  readonly rolledBack: boolean;

  constructor(
    code: string,
    message: string,
    options: {
      issues?: PortableArchiveIssue[];
      rolledBack?: boolean;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(code, message, {
      ...(options.details ?? {}),
      ...(options.issues ? { issues: options.issues } : {}),
      rolledBack: options.rolledBack ?? false,
    });
    this.name = "PortableArchiveError";
    this.issues = options.issues ?? [];
    this.rolledBack = options.rolledBack ?? false;
  }
}

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Deep-copy a JSON-like value, dropping undefined fields deterministically. */
function cloneJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") return Number.isFinite(value as number) ? value : null;
  if (type === "bigint") return `${(value as bigint).toString()}n`;
  if (type === "undefined" || type === "function" || type === "symbol") return undefined;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const out: unknown[] = [];
    for (const entry of value) {
      const cloned = cloneJson(entry, seen);
      if (cloned !== undefined) out.push(cloned);
    }
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const out: JsonRecord = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const cloned = cloneJson(value[key], seen);
      if (cloned !== undefined) out[key] = cloned;
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

function cloneRecord(value: unknown): JsonRecord {
  if (!isRecord(value)) return {};
  return cloneJson(value) as JsonRecord;
}

function snapshotEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value];
  if (isRecord(value)) {
    if (Array.isArray(value.entries)) return [...value.entries];
    if (Array.isArray(value.items)) return [...value.items];
  }
  return [];
}

/**
 * Recursive credential field detector/scrubber for source cursors.
 * Keys are normalized to lowercase alphanumerics before matching.
 */
function isCredentialKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (normalized.length === 0) return false;
  if (
    normalized === "auth" ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized === "cookies" ||
    normalized === "bearer" ||
    normalized === "webhook" ||
    normalized === "webhooks" ||
    normalized.includes("secret") ||
    normalized.includes("credential") ||
    normalized.includes("token") ||
    normalized.includes("password") ||
    normalized.includes("passphrase") ||
    normalized.includes("apikey") ||
    normalized.includes("privatekey") ||
    normalized.includes("accesskey") ||
    normalized.includes("clientkey") ||
    normalized.includes("webhook")
  ) {
    return true;
  }
  return false;
}

function stripCredentialFields(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return [];
    seen.add(value);
    const out = value.map((entry) => stripCredentialFields(entry, seen));
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    if (seen.has(value)) return {};
    seen.add(value);
    const out: JsonRecord = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      if (isCredentialKey(key)) continue;
      const cleaned = stripCredentialFields(value[key], seen);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    seen.delete(value);
    return out;
  }
  if (typeof value === "string") {
    // Scrub obvious inline private keys / bearer echoes even under safe keys.
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value)) return "***";
    if (/^(?:Bearer|Basic|Token)\s+\S+/iu.test(value.trim())) return "***";
  }
  return value;
}

function credentialKeyPaths(value: unknown, base = ""): string[] {
  const paths: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      paths.push(...credentialKeyPaths(entry, `${base}[${index}]`));
    });
    return paths;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value).sort(compareStrings)) {
      const location = base.length > 0 ? `${base}.${key}` : key;
      if (isCredentialKey(key)) paths.push(location);
      else paths.push(...credentialKeyPaths(value[key], location));
    }
  }
  return paths;
}

function recordId(record: JsonRecord, aliases: readonly string[]): string | undefined {
  return firstString(record.id, ...aliases.map((alias) => record[alias]));
}

function restampScope(record: JsonRecord, targetScopeId: string): JsonRecord {
  const out = cloneRecord(record);
  out.scopeId = targetScopeId;
  if ("scope" in out) out.scope = targetScopeId;
  if ("scope_id" in out) out.scope_id = targetScopeId;
  return out;
}

function countOf<T extends string>(collection: readonly unknown[]): number {
  return collection.length;
}

function emptyCounts(): PortableArchiveApplyCounts {
  return {
    evidence: 0,
    beliefs: 0,
    derivations: 0,
    tombstones: 0,
    curationOverlays: 0,
    feedback: 0,
    livingPages: 0,
    sourceCursors: 0,
  };
}

function archiveCountsOf(archive: PortableArchive): PortableArchiveApplyCounts {
  return {
    evidence: archive.evidence.length,
    beliefs: archive.beliefs.length,
    derivations: archive.derivations.length,
    tombstones: archive.tombstones.length,
    curationOverlays: archive.curationOverlays.length,
    feedback: archive.feedback.length,
    livingPages: archive.livingPages.length,
    sourceCursors: archive.sourceCursors.length,
  };
}

function addCounts(target: PortableArchiveApplyCounts, key: keyof PortableArchiveApplyCounts): void {
  target[key] += 1;
}

function totalCounts(counts: PortableArchiveApplyCounts): number {
  return (
    counts.evidence +
    counts.beliefs +
    counts.derivations +
    counts.tombstones +
    counts.curationOverlays +
    counts.feedback +
    counts.livingPages +
    counts.sourceCursors
  );
}

// ---------------------------------------------------------------------------
// Snapshot normalization (export side)
// ---------------------------------------------------------------------------

const COLLECTION_KEYS = [
  "evidence",
  "beliefs",
  "derivations",
  "tombstones",
  "curationOverlays",
  "feedback",
  "livingPages",
  "sourceCursors",
] as const;

function normalizeEvidence(raw: unknown, fallbackScope?: string): PortableEvidenceRecord {
  const record = cloneRecord(raw);
  const id =
    recordId(record, ["evidenceId", "evidence_id"]) ??
    `ev_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const contentValue = record.content;
  const content = typeof contentValue === "string" ? contentValue : contentValue === null ? null : null;
  let contentHash = firstString(record.contentHash, record.contentSha256, record.content_hash, record.content_sha256);
  if (!contentHash) contentHash = sha256Hex(content ?? "");
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  const out: JsonRecord = {
    ...record,
    id,
    content,
    contentHash,
    ...(scopeId ? { scopeId } : {}),
  };
  return out as PortableEvidenceRecord;
}

function normalizeBelief(raw: unknown, fallbackScope?: string): PortableBeliefRecord {
  const record = cloneRecord(raw);
  const id =
    recordId(record, ["beliefId", "belief_id"]) ??
    `bl_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const content = typeof record.content === "string" ? record.content : "";
  const claimKey = firstString(record.claimKey, record.claim_key) ?? "";
  let contentHash = firstString(record.contentHash, record.content_hash);
  if (!contentHash) contentHash = sha256Hex(content);
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  const out: JsonRecord = {
    ...record,
    id,
    claimKey,
    content,
    contentHash,
    ...(scopeId ? { scopeId } : {}),
  };
  return out as PortableBeliefRecord;
}

function normalizeDerivation(raw: unknown): PortableDerivationRecord {
  const record = cloneRecord(raw);
  const childId = firstString(record.childId, record.child_id) ?? "";
  const parentType = firstString(record.parentType, record.parent_type) ?? "";
  const parentId = firstString(record.parentId, record.parent_id) ?? "";
  const edgeStrength = firstString(record.edgeStrength, record.edge_strength);
  const out: JsonRecord = {
    ...record,
    childId,
    parentType,
    parentId,
    ...(edgeStrength ? { edgeStrength } : {}),
  };
  return out as PortableDerivationRecord;
}

function normalizeTombstone(raw: unknown, fallbackScope?: string): PortableTombstoneRecord {
  const record = cloneRecord(raw);
  const id =
    recordId(record, ["tombstoneId", "tombstone_id"]) ??
    `ts_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const targetId = firstString(record.targetId, record.target_id);
  let valueHash = firstString(record.valueHash, record.value_hash);
  if (!valueHash) {
    const valueText = firstString(record.valueText, record.value, record.value_text);
    valueHash = normalizeValueKey(valueText ?? targetId ?? "");
  }
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  const out: JsonRecord = {
    ...record,
    id,
    valueHash,
    ...(targetId ? { targetId } : {}),
    ...(scopeId ? { scopeId } : {}),
  };
  return out as PortableTombstoneRecord;
}

function normalizeOverlay(raw: unknown, fallbackScope?: string): PortableCurationOverlayRecord {
  const record = cloneRecord(raw);
  const id =
    recordId(record, ["overlayId", "overlay_id"]) ??
    `ov_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  return {
    ...record,
    id,
    ...(scopeId ? { scopeId } : {}),
  } as PortableCurationOverlayRecord;
}

function normalizeFeedback(raw: unknown, fallbackScope?: string): PortableFeedbackRecord {
  const record = cloneRecord(raw);
  const eventId = firstString(record.eventId, record.event_id);
  const id =
    recordId(record, ["eventId", "event_id"]) ??
    `fb_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  return {
    ...record,
    id,
    ...(eventId ? { eventId } : {}),
    ...(scopeId ? { scopeId } : {}),
  } as PortableFeedbackRecord;
}

function normalizeLivingPage(raw: unknown, fallbackScope?: string): PortableLivingPageRecord {
  const record = cloneRecord(raw);
  const pageId = firstString(record.pageId, record.page_id);
  const id =
    recordId(record, ["pageId", "page_id"]) ??
    `pg_${sha256Hex(canonicalize(record)).slice(0, 24)}`;
  const sections = Array.isArray(record.sections)
    ? record.sections
        .filter(isRecord)
        .map((section) => cloneRecord(section))
        .sort((left, right) => {
          const leftOrder = firstFiniteNumber(left.order) ?? 0;
          const rightOrder = firstFiniteNumber(right.order) ?? 0;
          if (leftOrder !== rightOrder) return leftOrder - rightOrder;
          return (
            compareStrings(
              firstString(left.sectionKey, left.section_key) ?? "",
              firstString(right.sectionKey, right.section_key) ?? "",
            ) || compareStrings(canonicalize(left), canonicalize(right))
          );
        })
    : [];
  const scopeId =
    firstString(record.scopeId, record.scope_id, record.scope) ?? fallbackScope;
  const out: JsonRecord = {
    ...record,
    id,
    ...(pageId ? { pageId } : {}),
    sections,
    ...(scopeId ? { scopeId } : {}),
  };
  return out as PortableLivingPageRecord;
}

function normalizeSourceCursor(raw: unknown, fallbackScope?: string): PortableSourceCursorRecord {
  const cleaned = (stripCredentialFields(cloneRecord(raw)) ?? {}) as JsonRecord;
  const id =
    recordId(cleaned, ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]) ??
    `cur_${sha256Hex(canonicalize(cleaned)).slice(0, 24)}`;
  const scopeId =
    firstString(cleaned.scopeId, cleaned.scope_id, cleaned.scope) ?? fallbackScope;
  const out: JsonRecord = {
    ...cleaned,
    id,
    requiresRebind: true,
    ...(scopeId ? { scopeId } : {}),
  };
  return out as PortableSourceCursorRecord;
}

function compareRecordPrimary(left: JsonRecord, right: JsonRecord): number {
  const leftId = firstString(left.id, left.eventId, left.pageId, left.overlayId) ?? "";
  const rightId = firstString(right.id, right.eventId, right.pageId, right.overlayId) ?? "";
  const idCmp = compareStrings(leftId, rightId);
  if (idCmp !== 0) return idCmp;
  return compareStrings(canonicalize(left), canonicalize(right));
}

function compareSeqThenId(left: JsonRecord, right: JsonRecord): number {
  const leftSeq = firstFiniteNumber(left.seq) ?? 0;
  const rightSeq = firstFiniteNumber(right.seq) ?? 0;
  if (leftSeq !== rightSeq) return leftSeq - rightSeq;
  return compareRecordPrimary(left, right);
}

function compareDerivation(left: JsonRecord, right: JsonRecord): number {
  const leftKey = `${String(left.parentType ?? "")}:${String(left.parentId ?? "")}->${String(left.childId ?? "")}`;
  const rightKey = `${String(right.parentType ?? "")}:${String(right.parentId ?? "")}->${String(right.childId ?? "")}`;
  return compareStrings(leftKey, rightKey) || compareStrings(canonicalize(left), canonicalize(right));
}

function sortedRecords<T extends JsonRecord>(
  records: readonly unknown[],
  normalize: (raw: unknown) => T,
  compare: (left: T, right: T) => number,
): T[] {
  return records
    .map((raw) => normalize(raw))
    .sort((left, right) => compare(left, right) as number);
}

// ---------------------------------------------------------------------------
// Digest + serialization
// ---------------------------------------------------------------------------

/** Canonical SHA-256 over every archive field except `archiveDigest`. */
export function computePortableArchiveDigest(archive: unknown): string {
  if (!isRecord(archive)) {
    throw new PortableArchiveError("archive.invalid", "archive must be a JSON object");
  }
  const { archiveDigest: _ignored, ...body } = archive;
  return sha256Hex(canonicalize(body));
}

/** Deterministic canonical JSON serialization of a portable archive. */
export function serializePortableArchive(archive: PortableArchive | JsonRecord): string {
  return canonicalize(archive);
}

export function parsePortableArchive(input: string | PortableArchive | JsonRecord): JsonRecord {
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (!isRecord(parsed)) {
        throw new PortableArchiveError("archive.invalid", "archive JSON must be an object");
      }
      return parsed;
    } catch (error) {
      if (error instanceof PortableArchiveError) throw error;
      throw new PortableArchiveError("archive.malformed_json", "archive is not valid JSON");
    }
  }
  if (!isRecord(input)) {
    throw new PortableArchiveError("archive.invalid", "archive must be a JSON object");
  }
  return input;
}

/** Deterministic isolated scope id derived from the archive digest. */
export function derivePortableTargetScopeId(archive: PortableArchive | JsonRecord | string): string {
  const parsed = parsePortableArchive(archive);
  const anchor =
    firstString(parsed.archiveDigest, parsed.archiveId) ??
    sha256Hex(canonicalize(parsed));
  return `scope_portable_${sha256Hex(anchor).slice(0, 16)}`;
}

/**
 * Serialize a neutral snapshot into a canonical deterministic archive.
 *
 * Collections are sorted by stable keys, evidence/belief/tombstone order is
 * canonicalized, and source cursors are stripped of every credential-shaped
 * field and marked `requiresRebind: true`. The returned object is sealed with
 * `archiveDigest` over its canonical JSON body (excluding the digest itself).
 */
export function exportPortableArchive(snapshot: PortableArchiveSnapshot = {}): PortableArchive {
  if (!isRecord(snapshot)) {
    throw new PortableArchiveError("archive.invalid_snapshot", "snapshot must be an object");
  }
  const sourceScopeId =
    firstString(snapshot.sourceScopeId, snapshot.scopeId) ?? undefined;
  const evidence = sortedRecords(
    snapshotEntries(snapshot.evidence),
    (raw) => normalizeEvidence(raw, sourceScopeId),
    compareSeqThenId,
  );
  const beliefs = sortedRecords(
    snapshotEntries(snapshot.beliefs),
    (raw) => normalizeBelief(raw, sourceScopeId),
    compareSeqThenId,
  );
  const derivations = sortedRecords(
    snapshotEntries(snapshot.derivations),
    (raw) => normalizeDerivation(raw),
    compareDerivation,
  );
  const tombstones = sortedRecords(
    snapshotEntries(snapshot.tombstones),
    (raw) => normalizeTombstone(raw, sourceScopeId),
    compareSeqThenId,
  );
  const curationOverlays = sortedRecords(
    snapshotEntries(snapshot.curationOverlays),
    (raw) => normalizeOverlay(raw, sourceScopeId),
    compareRecordPrimary,
  );
  const feedback = sortedRecords(
    snapshotEntries(snapshot.feedback),
    (raw) => normalizeFeedback(raw, sourceScopeId),
    compareRecordPrimary,
  );
  const livingPages = sortedRecords(
    snapshotEntries(snapshot.livingPages),
    (raw) => normalizeLivingPage(raw, sourceScopeId),
    compareRecordPrimary,
  );
  const sourceCursors = sortedRecords(
    snapshotEntries(snapshot.sourceCursors),
    (raw) => normalizeSourceCursor(raw, sourceScopeId),
    compareRecordPrimary,
  );
  const createdAt =
    firstFiniteNumber(snapshot.createdAt, snapshot.exportedAt) ?? 0;
  const exportedAt =
    firstFiniteNumber(snapshot.exportedAt, snapshot.createdAt) ?? createdAt;
  const counts: PortableArchiveCounts = {
    evidence: countOf(evidence),
    beliefs: countOf(beliefs),
    derivations: countOf(derivations),
    tombstones: countOf(tombstones),
    curationOverlays: countOf(curationOverlays),
    feedback: countOf(feedback),
    livingPages: countOf(livingPages),
    sourceCursors: countOf(sourceCursors),
  };
  const provisional: JsonRecord = {
    schema: PORTABLE_ARCHIVE_SCHEMA,
    createdAt,
    exportedAt,
    sourceScopeId: sourceScopeId ?? null,
    evidence,
    beliefs,
    derivations,
    tombstones,
    curationOverlays,
    feedback,
    livingPages,
    sourceCursors,
    counts,
  };
  const archiveId =
    firstString(snapshot.archiveId) ??
    `archive_${sha256Hex(canonicalize(provisional)).slice(0, 24)}`;
  const body: JsonRecord = {
    schema: PORTABLE_ARCHIVE_SCHEMA,
    archiveId,
    ...provisional,
  };
  delete body.schema;
  body.schema = PORTABLE_ARCHIVE_SCHEMA;
  const archiveDigest = sha256Hex(canonicalize(body));
  return {
    ...(body as Omit<PortableArchive, "archiveDigest">),
    archiveDigest,
  } as PortableArchive;
}

/** Recompute and compare the sealed archive digest. */
export function verifyPortableArchiveDigest(
  archive: PortableArchive | JsonRecord,
): { ok: boolean; expected: string; actual: string } {
  const actual =
    firstString((archive as JsonRecord).archiveDigest) ?? "";
  let expected = "";
  try {
    expected = computePortableArchiveDigest(archive);
  } catch {
    expected = "";
  }
  return { ok: expected.length > 0 && expected === actual, expected, actual };
}

// ---------------------------------------------------------------------------
// Validation (fail-closed, zero writes)
// ---------------------------------------------------------------------------

const SIXTY_FOUR_HEX = /^[0-9a-f]{64}$/iu;

function evidenceContentHash(record: JsonRecord): string | undefined {
  return firstString(record.contentHash, record.contentSha256, record.content_hash, record.content_sha256);
}

function evidenceIdOf(record: JsonRecord): string {
  return recordId(record, ["evidenceId", "evidence_id"]) ?? "";
}

function beliefIdOf(record: JsonRecord): string {
  return recordId(record, ["beliefId", "belief_id"]) ?? "";
}

function tombstoneIdOf(record: JsonRecord): string {
  return recordId(record, ["tombstoneId", "tombstone_id"]) ?? "";
}

function derivationKey(record: JsonRecord): string {
  return `${String(record.parentType ?? "")}:${String(record.parentId ?? "")}->${String(record.childId ?? "")}`;
}

function validateEvidenceEntry(
  raw: unknown,
  index: number,
  errors: PortableArchiveIssue[],
  contentHashFailures: PortableArchiveContentHashFailure[],
): void {
  const location = `evidence[${index}]`;
  if (!isRecord(raw)) {
    errors.push({ code: "archive.invalid_record", location, message: "evidence entry must be an object" });
    return;
  }
  const id = evidenceIdOf(raw);
  if (id.length === 0) {
    errors.push({ code: "archive.invalid_record", location, message: "evidence id is required" });
  }
  const content = raw.content;
  const expectedHash = evidenceContentHash(raw);
  if (!expectedHash) {
    errors.push({
      code: "archive.invalid_record",
      location: `${location}.contentHash`,
      message: "evidence contentHash is required",
    });
  }
  if (content === null || content === undefined) {
    if (expectedHash && !SIXTY_FOUR_HEX.test(expectedHash)) {
      errors.push({
        code: "archive.invalid_record",
        location: `${location}.contentHash`,
        message: "crypto-shredded evidence contentHash must be a SHA-256 hex digest",
      });
    }
    return;
  }
  if (typeof content !== "string") {
    errors.push({
      code: "archive.invalid_record",
      location: `${location}.content`,
      message: "evidence content must be a string or null",
    });
    return;
  }
  const actualHash = sha256Hex(content);
  if (expectedHash && actualHash !== expectedHash) {
    contentHashFailures.push({
      id: id || `evidence[${index}]`,
      expected: expectedHash,
      actual: actualHash,
    });
    errors.push({
      code: "archive.content_hash_mismatch",
      location: `${location}.contentHash`,
      message: `evidence ${id || index} content hash mismatch`,
    });
  }
}

function validateArchiveRecordCollection(
  raw: unknown,
  key: string,
  errors: PortableArchiveIssue[],
  idOf: (record: JsonRecord) => string | undefined,
  extra?: (record: JsonRecord, location: string, errors: PortableArchiveIssue[]) => void,
): void {
  if (!Array.isArray(raw)) {
    errors.push({
      code: "archive.invalid_field",
      location: key,
      message: `${key} must be an array`,
    });
    return;
  }
  raw.forEach((entry, index) => {
    const location = `${key}[${index}]`;
    if (!isRecord(entry)) {
      errors.push({
        code: "archive.invalid_record",
        location,
        message: `${key} entry must be an object`,
      });
      return;
    }
    const id = idOf(entry);
    if (id === undefined || id.length === 0) {
      errors.push({
        code: "archive.invalid_record",
        location,
        message: `${key} entry requires an id`,
      });
    }
    extra?.(entry, location, errors);
  });
}

/**
 * Fail-closed archive validation: schema version, collection shapes, canonical
 * digest, every evidence content hash and credential-free rebind cursors.
 */
export function validatePortableArchive(
  input: string | PortableArchive | JsonRecord | unknown,
): PortableArchiveValidation {
  const errors: PortableArchiveIssue[] = [];
  const contentHashFailures: PortableArchiveContentHashFailure[] = [];
  let archiveRecord: JsonRecord | null = null;
  try {
    archiveRecord = parsePortableArchive(input as string | PortableArchive | JsonRecord);
  } catch (error) {
    const code = error instanceof PortableArchiveError ? error.code : "archive.invalid";
    errors.push({
      code: code === "archive.malformed_json" ? "archive.malformed_json" : "archive.invalid",
      location: "archive",
      message: error instanceof Error ? error.message : "archive could not be parsed",
    });
    return {
      ok: false,
      archive: null,
      errors,
      digest: null,
      evidenceHashesChecked: 0,
      evidenceHashesVerified: 0,
      contentHashFailures,
    };
  }

  if (archiveRecord.schema !== PORTABLE_ARCHIVE_SCHEMA) {
    errors.push({
      code: "archive.unsupported_schema",
      location: "schema",
      message: `expected schema ${PORTABLE_ARCHIVE_SCHEMA}, got ${String(archiveRecord.schema ?? "missing")}`,
    });
  }
  for (const key of COLLECTION_KEYS) {
    if (!Array.isArray(archiveRecord[key])) {
      errors.push({
        code: "archive.invalid_field",
        location: key,
        message: `${key} must be an array`,
      });
    }
  }
  const archiveId = firstString(archiveRecord.archiveId);
  if (!archiveId) {
    errors.push({
      code: "archive.invalid_record",
      location: "archiveId",
      message: "archiveId is required",
    });
  }
  const digestActual = firstString(archiveRecord.archiveDigest);
  if (!digestActual) {
    errors.push({
      code: "archive.digest_missing",
      location: "archiveDigest",
      message: "archiveDigest is required",
    });
  }
  let digestExpected = "";
  if (digestActual) {
    try {
      digestExpected = computePortableArchiveDigest(archiveRecord);
    } catch (error) {
      errors.push({
        code: "archive.invalid_field",
        location: "archiveDigest",
        message: error instanceof Error ? error.message : "archive could not be canonicalized",
      });
    }
    if (digestExpected.length > 0 && digestExpected !== digestActual) {
      errors.push({
        code: "archive.digest_mismatch",
        location: "archiveDigest",
        message: "archiveDigest does not match the canonical archive body",
      });
    }
  }

  let evidenceHashesChecked = 0;
  let evidenceHashesVerified = 0;
  if (Array.isArray(archiveRecord.evidence)) {
    archiveRecord.evidence.forEach((entry, index) => {
      if (isRecord(entry)) {
        const content = entry.content;
        const expected = evidenceContentHash(entry);
        if (typeof content === "string" && expected) {
          evidenceHashesChecked += 1;
          if (sha256Hex(content) === expected) evidenceHashesVerified += 1;
        } else if ((content === null || content === undefined) && expected) {
          evidenceHashesChecked += 1;
          if (SIXTY_FOUR_HEX.test(expected)) evidenceHashesVerified += 1;
        }
      }
      validateEvidenceEntry(entry, index, errors, contentHashFailures);
    });
  }

  validateArchiveRecordCollection(
    archiveRecord.beliefs,
    "beliefs",
    errors,
    (record) => recordId(record, ["beliefId", "belief_id"]) ?? undefined,
  );
  validateArchiveRecordCollection(
    archiveRecord.derivations,
    "derivations",
    errors,
    () => "derivation",
    (record, location, target) => {
      if (!firstString(record.childId, record.child_id)) {
        target.push({ code: "archive.invalid_record", location, message: "derivation childId is required" });
      }
      if (!firstString(record.parentId, record.parent_id)) {
        target.push({ code: "archive.invalid_record", location, message: "derivation parentId is required" });
      }
      const parentType = firstString(record.parentType, record.parent_type);
      if (parentType !== "evidence" && parentType !== "belief") {
        target.push({
          code: "archive.invalid_record",
          location,
          message: "derivation parentType must be evidence or belief",
        });
      }
    },
  );
  validateArchiveRecordCollection(
    archiveRecord.tombstones,
    "tombstones",
    errors,
    (record) => recordId(record, ["tombstoneId", "tombstone_id"]) ?? undefined,
    (record, location, target) => {
      const valueHash = firstString(record.valueHash, record.value_hash);
      const valueText = firstString(record.valueText, record.value, record.value_text, record.targetId, record.target_id);
      if (!valueHash && !valueText) {
        target.push({
          code: "archive.invalid_record",
          location,
          message: "tombstone requires valueHash, valueText or targetId",
        });
      }
    },
  );
  validateArchiveRecordCollection(
    archiveRecord.curationOverlays,
    "curationOverlays",
    errors,
    (record) => recordId(record, ["overlayId", "overlay_id"]) ?? undefined,
  );
  validateArchiveRecordCollection(
    archiveRecord.feedback,
    "feedback",
    errors,
    (record) => recordId(record, ["eventId", "event_id"]) ?? undefined,
  );
  validateArchiveRecordCollection(
    archiveRecord.livingPages,
    "livingPages",
    errors,
    (record) => recordId(record, ["pageId", "page_id"]) ?? undefined,
    (record, location, target) => {
      if (record.sections !== undefined && !Array.isArray(record.sections)) {
        target.push({
          code: "archive.invalid_record",
          location: `${location}.sections`,
          message: "living page sections must be an array",
        });
      }
    },
  );
  validateArchiveRecordCollection(
    archiveRecord.sourceCursors,
    "sourceCursors",
    errors,
    (record) => recordId(record, ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]) ?? undefined,
    (record, location, target) => {
      const credentialPaths = credentialKeyPaths(record);
      if (credentialPaths.length > 0) {
        target.push({
          code: "archive.cursor_credential",
          location,
          message: `source cursor carries credential fields: ${credentialPaths.join(", ")}`,
        });
      }
      if (record.requiresRebind !== true) {
        target.push({
          code: "archive.cursor_requires_rebind",
          location: `${location}.requiresRebind`,
          message: "source cursor must be marked requiresRebind: true",
        });
      }
    },
  );

  const digest =
    digestActual !== undefined
      ? { expected: digestExpected, actual: digestActual, ok: digestExpected === digestActual }
      : null;
  const ok = errors.length === 0;
  const archive = ok
    ? (cloneJson(archiveRecord) as unknown as PortableArchive)
    : null;
  return {
    ok,
    archive,
    errors,
    digest,
    evidenceHashesChecked,
    evidenceHashesVerified,
    contentHashFailures,
  };
}

function primaryArchiveErrorCode(validation: PortableArchiveValidation): string {
  const has = (code: string): boolean => validation.errors.some((issue) => issue.code === code);
  if (has("archive.unsupported_schema")) return "archive.unsupported_schema";
  if (has("archive.digest_mismatch")) return "archive.digest_mismatch";
  if (has("archive.content_hash_mismatch")) return "archive.content_hash_mismatch";
  if (has("archive.cursor_credential")) return "archive.cursor_credential";
  if (has("archive.cursor_requires_rebind")) return "archive.cursor_requires_rebind";
  if (has("archive.malformed_json")) return "archive.malformed_json";
  return validation.errors[0]?.code ?? "archive.invalid";
}

// ---------------------------------------------------------------------------
// Tombstone-first matching (OB-09)
// ---------------------------------------------------------------------------

function tombstoneValueHash(record: JsonRecord): string {
  const explicit = firstString(record.valueHash, record.value_hash);
  if (explicit) return explicit;
  const valueText = firstString(record.valueText, record.value, record.value_text);
  if (valueText) return normalizeValueKey(valueText);
  const targetId = firstString(record.targetId, record.target_id);
  if (targetId) return normalizeValueKey(targetId);
  return "";
}

function tombstoneTargetId(record: JsonRecord): string | undefined {
  return firstString(record.targetId, record.target_id);
}

function tombstoneKey(record: JsonRecord): string {
  const valueHash = tombstoneValueHash(record);
  if (valueHash) return `v:${valueHash}`;
  const id = tombstoneIdOf(record);
  if (id) return `i:${id}`;
  return `c:${canonicalize(record)}`;
}

interface TombstoneMatcher {
  byValueHash: Map<string, JsonRecord>;
  byTargetId: Map<string, JsonRecord>;
  matchEvidence(record: JsonRecord): JsonRecord | undefined;
  matchBelief(record: JsonRecord): JsonRecord | undefined;
}

function createTombstoneMatcher(tombstones: readonly JsonRecord[]): TombstoneMatcher {
  const byValueHash = new Map<string, JsonRecord>();
  const byTargetId = new Map<string, JsonRecord>();
  for (const tombstone of tombstones) {
    const hashes = new Set<string>();
    const explicit = firstString(tombstone.valueHash, tombstone.value_hash);
    if (explicit) hashes.add(explicit);
    const valueText = firstString(tombstone.valueText, tombstone.value, tombstone.value_text);
    if (valueText) hashes.add(normalizeValueKey(valueText));
    const targetId = tombstoneTargetId(tombstone);
    if (targetId) {
      hashes.add(normalizeValueKey(targetId));
    }
    for (const hash of hashes) {
      if (hash && !byValueHash.has(hash)) byValueHash.set(hash, tombstone);
    }
    if (targetId && !byTargetId.has(targetId)) byTargetId.set(targetId, tombstone);
  }
  const lookup = (hashes: Iterable<string>, targetId?: string): JsonRecord | undefined => {
    if (targetId) {
      const direct = byTargetId.get(targetId);
      if (direct) return direct;
    }
    for (const hash of hashes) {
      if (!hash) continue;
      const found = byValueHash.get(hash);
      if (found) return found;
    }
    return undefined;
  };
  return {
    byValueHash,
    byTargetId,
    matchEvidence(record) {
      const id = firstString(record.id, record.evidenceId, record.evidence_id, record.evidenceId);
      const hashes = new Set<string>();
      const explicit = firstString(record.valueHash, record.value_hash);
      if (explicit) hashes.add(explicit);
      const contentHash = evidenceContentHash(record);
      if (contentHash) hashes.add(contentHash);
      if (typeof record.content === "string") {
        hashes.add(normalizeValueKey(record.content));
        hashes.add(sha256Hex(record.content));
      }
      return lookup(hashes, id);
    },
    matchBelief(record) {
      const id = firstString(record.id, record.beliefId, record.belief_id);
      const hashes = new Set<string>();
      const valueHash = firstString(record.valueHash, record.value_hash);
      if (valueHash) hashes.add(valueHash);
      const claimValueHash = firstString(record.claimValueHash, record.claim_value_hash);
      if (claimValueHash) hashes.add(claimValueHash);
      const contentHash = firstString(record.contentHash, record.content_hash);
      if (contentHash) hashes.add(contentHash);
      if (typeof record.content === "string") {
        const content = record.content;
        hashes.add(normalizeValueKey(content));
        hashes.add(sha256Hex(content));
        const claimKey = firstString(record.claimKey, record.claim_key);
        if (claimKey) hashes.add(normalizeClaimValueKey(claimKey, content));
      }
      return lookup(hashes, id);
    },
  };
}

function isEvidenceActiveForTombstone(record: JsonRecord): boolean {
  const status = firstString(record.status) ?? "active";
  return status !== "retracted" && status !== "superseded";
}

function isBeliefActiveForTombstone(record: JsonRecord): boolean {
  const standing = firstString(record.standing) ?? "accepted";
  return standing !== "retracted" && standing !== "superseded";
}

function markEvidenceTombstoned(record: JsonRecord, tombstone: JsonRecord): void {
  record.status = "retracted";
  const tombstoneId = tombstoneIdOf(tombstone) || firstString(tombstone.id);
  if (tombstoneId) record.tombstoneId = tombstoneId;
  const reason = firstString(tombstone.reason);
  if (reason) record.tombstoneReason = reason;
}

function markBeliefTombstoned(record: JsonRecord, tombstone: JsonRecord): void {
  record.standing = "retracted";
  const tombstoneId = tombstoneIdOf(tombstone) || firstString(tombstone.id);
  if (tombstoneId) record.tombstoneId = tombstoneId;
  const reason = firstString(tombstone.reason);
  if (reason) record.tombstoneReason = reason;
}

function recordCollectionId(record: JsonRecord, aliases: readonly string[]): string {
  return recordId(record, aliases) ?? canonicalize(record);
}

function existingIdSet(records: readonly unknown[], aliases: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of records) {
    if (!isRecord(entry)) continue;
    ids.add(recordCollectionId(entry, aliases));
  }
  return ids;
}

function cloneTargetState(state: PortableArchiveTargetState | undefined): PortableArchiveTargetState {
  const cloned = isRecord(state) ? (cloneJson(state) as JsonRecord) : {};
  for (const key of COLLECTION_KEYS) {
    if (!Array.isArray(cloned[key])) cloned[key] = [];
  }
  return cloned as PortableArchiveTargetState;
}

function asRecordArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function restampArray(record: JsonRecord, targetScopeId: string): JsonRecord {
  return restampScope(record, targetScopeId);
}

interface InternalApplyPlan {
  targetScopeId: string;
  nextState: PortableArchiveTargetState;
  imported: PortableArchiveApplyCounts;
  duplicates: PortableArchiveApplyCounts;
  tombstoneBlockedEvidence: string[];
  tombstoneBlockedBeliefs: string[];
  retractedByTombstone: string[];
  derivationsSkipped: string[];
  requiresRebind: string[];
  changed: boolean;
}

function buildApplyPlan(
  archive: PortableArchive,
  targetState: PortableArchiveTargetState | undefined,
  targetScopeId: string,
): InternalApplyPlan {
  const state = cloneTargetState(targetState);
  const beforeCanonical = canonicalize(isRecord(targetState) ? cloneJson(targetState) : {});
  state.scopeId = targetScopeId;

  const existingEvidence = asRecordArray(state.evidence);
  const existingBeliefs = asRecordArray(state.beliefs);
  const existingDerivations = asRecordArray(state.derivations);
  const existingTombstones = asRecordArray(state.tombstones);
  const existingOverlays = asRecordArray(state.curationOverlays);
  const existingFeedback = asRecordArray(state.feedback);
  const existingPages = asRecordArray(state.livingPages);
  const existingCursors = asRecordArray(state.sourceCursors);
  state.evidence = existingEvidence as PortableEvidenceRecord[];
  state.beliefs = existingBeliefs as PortableBeliefRecord[];
  state.derivations = existingDerivations as PortableDerivationRecord[];
  state.tombstones = existingTombstones as PortableTombstoneRecord[];
  state.curationOverlays = existingOverlays as PortableCurationOverlayRecord[];
  state.feedback = existingFeedback as PortableFeedbackRecord[];
  state.livingPages = existingPages as PortableLivingPageRecord[];
  state.sourceCursors = existingCursors as PortableSourceCursorRecord[];

  const imported = emptyCounts();
  const duplicates = emptyCounts();
  const tombstoneBlockedEvidence: string[] = [];
  const tombstoneBlockedBeliefs: string[] = [];
  const retractedByTombstone: string[] = [];
  const derivationsSkipped: string[] = [];
  const requiresRebind = [
    ...new Set(
      archive.sourceCursors
        .map((cursor) => recordCollectionId(cloneRecord(cursor), ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]))
        .filter((id) => id.length > 0),
    ),
  ].sort(compareStrings);

  // Tombstones are merged first: existing target tombstones plus incoming ones.
  const tombstoneMap = new Map<string, JsonRecord>();
  for (const tombstone of existingTombstones) {
    const cloned = cloneRecord(tombstone);
    const key = tombstoneKey(cloned);
    if (!tombstoneMap.has(key)) tombstoneMap.set(key, cloned);
  }
  for (const raw of archive.tombstones) {
    const incoming = restampScope(raw as unknown as JsonRecord, targetScopeId);
    const key = tombstoneKey(incoming);
    const existing = tombstoneMap.get(key);
    if (!existing) {
      tombstoneMap.set(key, incoming);
      addCounts(imported, "tombstones");
      continue;
    }
    const incomingSeq = firstFiniteNumber(incoming.seq) ?? 0;
    const existingSeq = firstFiniteNumber(existing.seq) ?? 0;
    if (incomingSeq > existingSeq) {
      tombstoneMap.set(key, incoming);
      addCounts(imported, "tombstones");
    } else {
      addCounts(duplicates, "tombstones");
    }
  }
  const mergedTombstones = [...tombstoneMap.values()].sort(compareSeqThenId);
  state.tombstones = mergedTombstones as PortableTombstoneRecord[];
  const matcher = createTombstoneMatcher(mergedTombstones);

  // Tombstone-first demotion of existing target records.
  for (const evidence of existingEvidence) {
    if (!isEvidenceActiveForTombstone(evidence)) continue;
    const match = matcher.matchEvidence(evidence);
    if (!match) continue;
    markEvidenceTombstoned(evidence, match);
    retractedByTombstone.push(evidenceIdOf(evidence) || canonicalize(evidence));
  }
  for (const belief of existingBeliefs) {
    if (!isBeliefActiveForTombstone(belief)) continue;
    const match = matcher.matchBelief(belief);
    if (!match) continue;
    markBeliefTombstoned(belief, match);
    retractedByTombstone.push(beliefIdOf(belief) || canonicalize(belief));
  }
  retractedByTombstone.sort(compareStrings);

  const knownEvidenceIds = new Set<string>(existingEvidence.map(evidenceIdOf).filter(Boolean));
  const knownBeliefIds = new Set<string>(existingBeliefs.map(beliefIdOf).filter(Boolean));
  const knownDerivationKeys = new Set<string>(existingDerivations.map(derivationKey));
  const knownOverlayIds = existingIdSet(existingOverlays, ["overlayId", "overlay_id"]);
  const knownFeedbackIds = existingIdSet(existingFeedback, ["eventId", "event_id"]);
  const knownPageIds = existingIdSet(existingPages, ["pageId", "page_id"]);
  const knownCursorIds = existingIdSet(existingCursors, ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]);

  for (const raw of archive.evidence) {
    const record = cloneRecord(raw as unknown as JsonRecord);
    const id = evidenceIdOf(record);
    if (knownEvidenceIds.has(id)) {
      addCounts(duplicates, "evidence");
      continue;
    }
    const block = matcher.matchEvidence(record);
    if (block) {
      tombstoneBlockedEvidence.push(id);
      continue;
    }
    const importedRecord = restampScope(record, targetScopeId);
    state.evidence!.push(importedRecord as PortableEvidenceRecord);
    knownEvidenceIds.add(id);
    addCounts(imported, "evidence");
  }
  tombstoneBlockedEvidence.sort(compareStrings);

  for (const raw of archive.beliefs) {
    const record = cloneRecord(raw as unknown as JsonRecord);
    const id = beliefIdOf(record);
    if (knownBeliefIds.has(id)) {
      addCounts(duplicates, "beliefs");
      continue;
    }
    const block = matcher.matchBelief(record);
    if (block) {
      tombstoneBlockedBeliefs.push(id);
      continue;
    }
    const importedRecord = restampScope(record, targetScopeId);
    state.beliefs!.push(importedRecord as PortableBeliefRecord);
    knownBeliefIds.add(id);
    addCounts(imported, "beliefs");
  }
  tombstoneBlockedBeliefs.sort(compareStrings);

  const knownAllIds = new Set<string>([...knownEvidenceIds, ...knownBeliefIds]);
  for (const raw of archive.derivations) {
    const record = cloneRecord(raw as unknown as JsonRecord);
    const key = derivationKey(record);
    if (knownDerivationKeys.has(key)) {
      addCounts(duplicates, "derivations");
      continue;
    }
    const childId = firstString(record.childId, record.child_id) ?? "";
    const parentType = firstString(record.parentType, record.parent_type) ?? "";
    const parentId = firstString(record.parentId, record.parent_id) ?? "";
    const parentKnown =
      parentType === "evidence" ? knownEvidenceIds.has(parentId) : knownBeliefIds.has(parentId);
    if (!knownAllIds.has(childId) || !parentKnown) {
      derivationsSkipped.push(key);
      continue;
    }
    const importedRecord = restampArray(record, targetScopeId);
    state.derivations!.push(importedRecord as PortableDerivationRecord);
    knownDerivationKeys.add(key);
    addCounts(imported, "derivations");
  }
  derivationsSkipped.sort(compareStrings);

  const importGenericCollection = <K extends keyof PortableArchiveApplyCounts>(
    collectionKey: "curationOverlays" | "feedback" | "livingPages",
    countKey: K,
    aliases: readonly string[],
    knownIds: Set<string>,
  ): void => {
    for (const raw of archive[collectionKey]) {
      const record = cloneRecord(raw as unknown as JsonRecord);
      const id = recordCollectionId(record, aliases);
      if (knownIds.has(id)) {
        addCounts(duplicates, countKey);
        continue;
      }
      const importedRecord = restampScope(record, targetScopeId);
      const list = state[collectionKey] as unknown[] | undefined;
      list?.push(importedRecord);
      knownIds.add(id);
      addCounts(imported, countKey);
    }
  };
  importGenericCollection("curationOverlays", "curationOverlays", ["overlayId", "overlay_id"], knownOverlayIds);
  importGenericCollection("feedback", "feedback", ["eventId", "event_id"], knownFeedbackIds);
  importGenericCollection("livingPages", "livingPages", ["pageId", "page_id"], knownPageIds);

  for (const raw of archive.sourceCursors) {
    const record = cloneRecord(raw as unknown as JsonRecord);
    const id = recordCollectionId(record, ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]);
    if (knownCursorIds.has(id)) {
      addCounts(duplicates, "sourceCursors");
      continue;
    }
    const cleaned = (stripCredentialFields(record) ?? {}) as JsonRecord;
    const importedRecord = restampScope(cleaned, targetScopeId);
    importedRecord.requiresRebind = true;
    state.sourceCursors!.push(importedRecord as PortableSourceCursorRecord);
    knownCursorIds.add(id);
    addCounts(imported, "sourceCursors");
  }

  const changed = canonicalize(state) !== beforeCanonical;
  return {
    targetScopeId,
    nextState: state,
    imported,
    duplicates,
    tombstoneBlockedEvidence,
    tombstoneBlockedBeliefs,
    retractedByTombstone,
    derivationsSkipped,
    requiresRebind,
    changed,
  };
}

function peekArchiveMeta(input: unknown): { schema: string | null; archiveId?: string; archiveDigest?: string } {
  try {
    const parsed = parsePortableArchive(input as string | PortableArchive | JsonRecord);
    const schema = firstString(parsed.schema) ?? null;
    const archiveId = firstString(parsed.archiveId);
    const archiveDigest = firstString(parsed.archiveDigest);
    return {
      schema,
      ...(archiveId ? { archiveId } : {}),
      ...(archiveDigest ? { archiveDigest } : {}),
    };
  } catch {
    return { schema: null };
  }
}

function resolveTargetScopeId(
  requested: string | undefined,
  targetState: PortableArchiveTargetState | undefined,
  archive: PortableArchive,
): string {
  const explicit = firstString(requested);
  if (explicit) return explicit;
  const fromState = isRecord(targetState) ? firstString(targetState.scopeId) : undefined;
  if (fromState) return fromState;
  return derivePortableTargetScopeId(archive);
}

function blockedIdsOf(plan: InternalApplyPlan): string[] {
  return [...plan.tombstoneBlockedEvidence, ...plan.tombstoneBlockedBeliefs].sort(compareStrings);
}

function previewFromPlan(
  archive: PortableArchive,
  plan: InternalApplyPlan,
  validation: PortableArchiveValidation,
): PortableArchivePreview {
  return {
    dryRun: true,
    ok: true,
    schema: archive.schema,
    archiveId: archive.archiveId,
    archiveDigest: archive.archiveDigest,
    digestVerified: validation.digest?.ok === true,
    targetScopeId: plan.targetScopeId,
    isolated: true,
    errors: [],
    warnings: plan.requiresRebind.map((id) => `source_cursor_requires_rebind:${id}`),
    archiveCounts: archiveCountsOf(archive),
    imported: plan.imported,
    duplicates: plan.duplicates,
    tombstoneBlocked: blockedIdsOf(plan),
    tombstoneBlockedEvidence: [...plan.tombstoneBlockedEvidence],
    tombstoneBlockedBeliefs: [...plan.tombstoneBlockedBeliefs],
    retractedByTombstone: [...plan.retractedByTombstone],
    derivationsSkipped: [...plan.derivationsSkipped],
    requiresRebind: [...plan.requiresRebind],
    idempotent: !plan.changed,
  };
}

function failurePreview(
  input: unknown,
  targetState: PortableArchiveTargetState | undefined,
  validation: PortableArchiveValidation,
  targetScopeIdInput?: string,
): PortableArchivePreview {
  const meta = peekArchiveMeta(input);
  const targetScopeId =
    firstString(targetScopeIdInput) ??
    (isRecord(targetState) ? firstString(targetState.scopeId) : undefined) ??
    firstString(meta.archiveDigest, meta.archiveId) ??
    "scope_portable_preview";
  return {
    dryRun: true,
    ok: false,
    schema: meta.schema,
    ...(meta.archiveId ? { archiveId: meta.archiveId } : {}),
    ...(meta.archiveDigest ? { archiveDigest: meta.archiveDigest } : {}),
    digestVerified: validation.digest?.ok === true,
    targetScopeId,
    isolated: true,
    errors: [...validation.errors],
    warnings: [],
    archiveCounts: emptyCounts(),
    imported: emptyCounts(),
    duplicates: emptyCounts(),
    tombstoneBlocked: [],
    tombstoneBlockedEvidence: [],
    tombstoneBlockedBeliefs: [],
    retractedByTombstone: [],
    derivationsSkipped: [],
    requiresRebind: [],
    idempotent: false,
  };
}

/** Validate and preview an archive apply without mutating `targetState`. */
export function previewArchiveApply(
  archive: PortableArchive | JsonRecord | string,
  targetState?: PortableArchiveTargetState,
  options: { targetScopeId?: string } = {},
): PortableArchivePreview {
  const validation = validatePortableArchive(archive);
  if (!validation.ok || !validation.archive) {
    return failurePreview(archive, targetState, validation, options.targetScopeId);
  }
  const targetScopeId = resolveTargetScopeId(options.targetScopeId, targetState, validation.archive);
  const plan = buildApplyPlan(validation.archive, targetState, targetScopeId);
  return previewFromPlan(validation.archive, plan, validation);
}

// ---------------------------------------------------------------------------
// Apply (dry-run + real isolated-scope apply with atomic rollback)
// ---------------------------------------------------------------------------

function commitRawTargetState(
  target: JsonRecord,
  next: JsonRecord,
): void {
  for (const key of Object.keys(next)) {
    const value = next[key];
    const existing = target[key];
    if (Array.isArray(existing) && Array.isArray(value)) {
      existing.splice(0, existing.length, ...(cloneJson(value) as unknown[]));
    } else {
      target[key] = cloneJson(value);
    }
  }
}

function commitTargetState(
  target: PortableArchiveTargetState,
  next: PortableArchiveTargetState,
): void {
  commitRawTargetState(target as JsonRecord, next as JsonRecord);
}

/** Fresh empty neutral target state for preview/apply fixtures. */
export function createEmptyPortableTargetState(scopeId?: string): PortableArchiveTargetState {
  return {
    ...(scopeId ? { scopeId } : {}),
    evidence: [],
    beliefs: [],
    derivations: [],
    tombstones: [],
    curationOverlays: [],
    feedback: [],
    livingPages: [],
    sourceCursors: [],
  };
}

/**
 * Validate and apply a portable archive into an isolated target scope.
 *
 * - `dryRun: true` computes the exact plan and returns the same counts as a
 *   real apply without mutating `targetState`.
 * - A real apply merges tombstones first, retracts existing target records
 *   matched by tombstones, imports tombstone-free records stamped with
 *   `targetScopeId`, skips duplicates idempotently and keeps cursors marked
 *   `requiresRebind: true`.
 * - Any digest/schema/content-hash error throws `PortableArchiveError` before
 *   commit; `targetState` stays byte-identical (atomic rollback).
 */
export function applyPortableArchive(
  archiveInput: PortableArchive | JsonRecord | string,
  targetState?: PortableArchiveTargetState,
  options: PortableArchiveApplyOptions = {},
): PortableArchiveApplyResult {
  const dryRun = options.dryRun === true;
  const rollbackOnError = options.rollbackOnError !== false;
  const validation = validatePortableArchive(archiveInput);
  if (!validation.ok || !validation.archive) {
    const preview = failurePreview(archiveInput, targetState, validation, options.targetScopeId);
    if (dryRun || options.throwOnError === false) {
      return {
        ...preview,
        dryRun,
        applied: false,
        rollback: { enabled: rollbackOnError, performed: false },
        state: cloneTargetState(targetState),
      };
    }
    const code = primaryArchiveErrorCode(validation);
    throw new PortableArchiveError(
      code,
      `portable archive validation failed: ${validation.errors
        .map((issue) => `${issue.location}: ${issue.message}`)
        .join("; ")}`,
      {
        issues: validation.errors,
        rolledBack: rollbackOnError,
        details: {
          digest: validation.digest,
          contentHashFailures: validation.contentHashFailures,
        },
      },
    );
  }
  const archive = validation.archive;
  const targetScopeId = resolveTargetScopeId(options.targetScopeId, targetState, archive);
  const beforeRaw = isRecord(targetState)
    ? (cloneJson(targetState) as JsonRecord)
    : undefined;
  let plan: InternalApplyPlan;
  try {
    plan = buildApplyPlan(archive, targetState, targetScopeId);
  } catch (error) {
    if (rollbackOnError && isRecord(targetState) && beforeRaw) {
      commitRawTargetState(targetState as JsonRecord, beforeRaw);
    }
    if (options.throwOnError === false) {
      const preview = failurePreview(archiveInput, targetState, validation, targetScopeId);
      return {
        ...preview,
        dryRun,
        applied: false,
        rollback: { enabled: rollbackOnError, performed: rollbackOnError && isRecord(targetState) },
        state: cloneTargetState(targetState),
      };
    }
    throw new PortableArchiveError(
      "archive.apply_failed",
      error instanceof Error ? error.message : "portable archive apply failed",
      { rolledBack: rollbackOnError, details: { targetScopeId } },
    );
  }

  const preview = previewFromPlan(archive, plan, validation);
  if (dryRun) {
    return {
      ...preview,
      dryRun: true,
      applied: false,
      rollback: { enabled: rollbackOnError, performed: false },
      state: plan.nextState,
    };
  }

  let createdState: PortableArchiveTargetState | undefined;
  let performedRollback = false;
  try {
    if (isRecord(targetState)) {
      commitTargetState(targetState as PortableArchiveTargetState, plan.nextState);
    } else {
      createdState = plan.nextState;
    }
  } catch (error) {
    if (rollbackOnError && isRecord(targetState) && beforeRaw) {
      commitRawTargetState(targetState as JsonRecord, beforeRaw);
      performedRollback = true;
    }
    throw new PortableArchiveError(
      "archive.apply_failed",
      error instanceof Error ? error.message : "portable archive apply failed",
      { rolledBack: performedRollback, details: { targetScopeId } },
    );
  }
  return {
    ...preview,
    dryRun: false,
    applied: true,
    rollback: { enabled: rollbackOnError, performed: performedRollback },
    state: isRecord(targetState)
      ? (targetState as PortableArchiveTargetState)
      : (createdState as PortableArchiveTargetState),
  };
}

// ---------------------------------------------------------------------------
// Model-free Markdown + OKF v0.2 projection
// ---------------------------------------------------------------------------

function projectionArchive(input: PortableArchive | JsonRecord | string): JsonRecord {
  const parsed = parsePortableArchive(input);
  const cloned = cloneJson(parsed) as JsonRecord;
  for (const key of COLLECTION_KEYS) {
    if (!Array.isArray(cloned[key])) cloned[key] = [];
  }
  return cloned;
}

function projectArray(archive: JsonRecord, key: (typeof COLLECTION_KEYS)[number]): JsonRecord[] {
  return asRecordArray(archive[key]);
}

function yamlScalar(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null || value === undefined) return "null";
  return JSON.stringify(value);
}

function yamlArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function isoTime(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  try {
    return new Date(value).toISOString();
  } catch {
    return "";
  }
}

function safeFileStem(value: string, fallback: string): string {
  const cleaned = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 96);
  return cleaned.length > 0 ? cleaned : fallback;
}

function allocatePath(
  used: Set<string>,
  directory: string,
  preferredStem: string,
  id: string,
  fallback: string,
): { path: string; stem: string } {
  const baseStem = safeFileStem(preferredStem, fallback);
  let stem = baseStem;
  let path = `${directory}/${stem}.md`;
  if (used.has(path)) {
    stem = `${baseStem}-${sha256Hex(id).slice(0, 8)}`;
    path = `${directory}/${stem}.md`;
  }
  let counter = 2;
  while (used.has(path)) {
    stem = `${baseStem}-${sha256Hex(`${id}:${counter}`).slice(0, 8)}`;
    path = `${directory}/${stem}.md`;
    counter += 1;
  }
  used.add(path);
  return { path, stem };
}

function frontmatter(lines: ReadonlyArray<readonly [string, string]>): string {
  const out = ["---"];
  for (const [key, value] of lines) out.push(`${key}: ${value}`);
  out.push("---", "");
  return out.join("\n");
}

function stringField(record: JsonRecord, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

function stringListField(record: JsonRecord, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string" && entry.length > 0) out.push(entry);
      }
    } else if (typeof value === "string" && value.length > 0) {
      out.push(value);
    }
  }
  return [...new Set(out)];
}

function projectionEvidenceId(record: JsonRecord, index: number): string {
  return evidenceIdOf(record) || `evidence-${index + 1}`;
}

function projectionBeliefId(record: JsonRecord, index: number): string {
  return beliefIdOf(record) || `belief-${index + 1}`;
}

function projectionTombstoneId(record: JsonRecord, index: number): string {
  return tombstoneIdOf(record) || `tombstone-${index + 1}`;
}

function renderEvidenceMarkdown(record: JsonRecord, matcher: TombstoneMatcher): string {
  const id = evidenceIdOf(record) || "evidence";
  const tombstone = matcher.matchEvidence(record);
  const status = tombstone ? "retracted" : (stringField(record, "status") || "active");
  const content =
    typeof record.content === "string"
      ? record.content
      : "_Crypto-shredded; plaintext is not stored in this archive._";
  const sourceUri = stringField(record, "sourceUri", "source_uri");
  const sourceClass = stringField(record, "sourceClass", "source_class") || "unspecified";
  const recordedAt = firstFiniteNumber(record.recordedAt, record.recorded_at);
  const retrievedAt = firstFiniteNumber(record.retrievedAt, record.retrieved_at) ?? recordedAt;
  const validAt = firstFiniteNumber(record.validAt, record.valid_at);
  const expiredAt = firstFiniteNumber(record.expiredAt, record.expired_at);
  const fields: Array<readonly [string, string]> = [
    ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
    ["type", yamlScalar("evidence")],
    ["id", yamlScalar(id)],
    ["scope", yamlScalar(stringField(record, "scopeId", "scope_id", "scope"))],
    ["content_hash", yamlScalar(evidenceContentHash(record) ?? "")],
    ["trust_tier", yamlScalar(stringField(record, "integrity", "integrityLevel", "integrity_level") || "unknown")],
    ["status", yamlScalar(status)],
    ["sources", yamlArray(sourceUri ? [sourceUri] : [sourceClass])],
    ["source_class", yamlScalar(sourceClass)],
    ["generated", yamlScalar(isoTime(recordedAt))],
    ["retrieved_at", yamlScalar(isoTime(retrievedAt))],
    ["valid_from", yamlScalar(isoTime(validAt ?? recordedAt))],
    ["valid_until", yamlScalar(isoTime(expiredAt))],
    ["recorded_by", yamlScalar(stringField(record, "recordedBy", "recorded_by"))],
    ["asserted_by", yamlScalar(stringField(record, "assertedBy", "asserted_by"))],
    ["derived_from", yamlArray([])],
    ["signature", yamlScalar(stringField(record, "signature"))],
  ];
  if (tombstone) {
    fields.push(["tombstoned", "true"]);
    fields.push(["tombstone_id", yamlScalar(tombstoneIdOf(tombstone) || stringField(tombstone, "id"))]);
    fields.push(["tombstone_reason", yamlScalar(stringField(tombstone, "reason"))]);
  }
  const lines = [frontmatter(fields), `# Evidence ${id}`, ""];
  if (tombstone) {
    const reason = stringField(tombstone, "reason");
    lines.push(`> Tombstoned${reason ? `: ${reason}` : ""}. This value is permanently rejected (OB-09).`, "");
  }
  lines.push(content.replace(/\r\n/gu, "\n"), "");
  return lines.join("\n");
}

function renderBeliefMarkdown(
  record: JsonRecord,
  matcher: TombstoneMatcher,
  derivedFrom: readonly string[],
): string {
  const id = beliefIdOf(record) || "belief";
  const tombstone = matcher.matchBelief(record);
  const standing = tombstone ? "retracted" : (stringField(record, "standing") || "accepted");
  const claimKey = stringField(record, "claimKey", "claim_key");
  const content = typeof record.content === "string" ? record.content : "";
  const recordedAt = firstFiniteNumber(record.recordedAt, record.recorded_at);
  const validAt = firstFiniteNumber(record.validAt, record.valid_at);
  const invalidAt = firstFiniteNumber(record.invalidAt, record.invalid_at);
  const fields: Array<readonly [string, string]> = [
    ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
    ["type", yamlScalar("belief")],
    ["id", yamlScalar(id)],
    ["kind", yamlScalar(stringField(record, "kind") || "fact")],
    ["scope", yamlScalar(stringField(record, "scopeId", "scope_id", "scope"))],
    ["claim_key", yamlScalar(claimKey)],
    ["status", yamlScalar(standing)],
    ["standing", yamlScalar(standing)],
    ["trust_tier", yamlScalar(stringField(record, "integrity", "integrityLevel", "integrity_level") || "unknown")],
    ["content_hash", yamlScalar(stringField(record, "contentHash", "content_hash"))],
    ["payload_hash", yamlScalar(stringField(record, "payloadHash", "payload_hash"))],
    ["sources", yamlArray([])],
    ["generated", yamlScalar(isoTime(recordedAt))],
    ["verified", yamlScalar(isoTime(recordedAt))],
    ["valid_from", yamlScalar(isoTime(validAt ?? recordedAt))],
    ["valid_until", yamlScalar(isoTime(invalidAt))],
    ["derived_from", yamlArray(derivedFrom)],
    ["author", yamlScalar(stringField(record, "authorPrincipalId", "author_principal_id", "author"))],
    ["builder_model", yamlScalar(stringField(record, "builderModel", "builder_model"))],
    ["builder_endpoint", yamlScalar(stringField(record, "builderEndpoint", "builder_endpoint"))],
    ["signature", yamlScalar(stringField(record, "signature"))],
  ];
  if (tombstone) {
    fields.push(["tombstoned", "true"]);
    fields.push(["tombstone_id", yamlScalar(tombstoneIdOf(tombstone) || stringField(tombstone, "id"))]);
    fields.push(["tombstone_reason", yamlScalar(stringField(tombstone, "reason"))]);
  }
  const lines = [frontmatter(fields), `# ${claimKey || id}`, ""];
  if (tombstone) {
    const reason = stringField(tombstone, "reason");
    lines.push(`> Tombstoned${reason ? `: ${reason}` : ""}. This value is permanently rejected (OB-09).`, "");
  }
  lines.push(content.replace(/\r\n/gu, "\n"), "");
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;
  const quotes = metadata && Array.isArray(metadata.quotes) ? metadata.quotes : [];
  if (quotes.length > 0) {
    lines.push("## Quotes", "");
    for (const quote of quotes) {
      if (typeof quote === "string") lines.push(`> ${quote}`, "");
      else if (isRecord(quote) && typeof quote.quote === "string") {
        const evidenceId = stringField(quote, "evidenceId", "evidence_id");
        lines.push(`> ${quote.quote}${evidenceId ? ` — ${evidenceId}` : ""}`, "");
      }
    }
  }
  return lines.join("\n");
}

function renderLivingPageMarkdown(record: JsonRecord): string {
  const pageId = recordId(record, ["pageId", "page_id"]) ?? "page";
  const slug = stringField(record, "slug") || pageId;
  const title = stringField(record, "title") || slug;
  const version = firstFiniteNumber(record.version) ?? 1;
  const updatedAt = firstFiniteNumber(record.updatedAt, record.updated_at);
  const fields: Array<readonly [string, string]> = [
    ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
    ["type", yamlScalar("living_page")],
    ["id", yamlScalar(pageId)],
    ["scope", yamlScalar(stringField(record, "scopeId", "scope_id", "scope"))],
    ["slug", yamlScalar(slug)],
    ["title", yamlScalar(title)],
    ["version", yamlScalar(version)],
    ["updated_at", yamlScalar(isoTime(updatedAt))],
  ];
  if (stringField(record, "status")) fields.push(["status", yamlScalar(stringField(record, "status"))]);
  const lines = [frontmatter(fields), `# ${title}`, ""];
  const sections = Array.isArray(record.sections) ? record.sections.filter(isRecord) : [];
  if (sections.length === 0) {
    lines.push("_No sections recorded._", "");
  }
  for (const section of sections) {
    const heading = stringField(section, "heading") || stringField(section, "sectionKey", "section_key") || "Section";
    lines.push(`## ${heading}`, "");
    if (typeof section.body === "string" && section.body.length > 0) {
      lines.push(section.body.replace(/\r\n/gu, "\n"), "");
    }
    const derivedFrom = stringListField(section, "derivedFromIds", "derived_from_ids");
    if (derivedFrom.length > 0) {
      lines.push(`_Sources: ${derivedFrom.join(", ")}_`, "");
    }
    const quotes = Array.isArray(section.quotes) ? section.quotes : [];
    for (const quote of quotes) {
      if (isRecord(quote) && typeof quote.quote === "string") {
        const evidenceId = stringField(quote, "evidenceId", "evidence_id");
        lines.push(`> ${quote.quote}${evidenceId ? ` — ${evidenceId}` : ""}`, "");
      }
    }
  }
  return lines.join("\n");
}

function renderTombstonesMarkdown(tombstones: readonly JsonRecord[]): string {
  const lines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("tombstones")],
    ]),
    "# Tombstones",
    "",
    "_Append-only value-keyed rejection ledger (OB-09). A tombstoned value can never resurrect._",
    "",
  ];
  if (tombstones.length === 0) {
    lines.push("_No tombstones recorded._", "");
    return lines.join("\n");
  }
  lines.push("| Tombstone | Value hash | Target | Reason | Signed by | Created |", "| --- | --- | --- | --- | --- | --- |");
  for (const [index, tombstone] of tombstones.entries()) {
    const id = projectionTombstoneId(tombstone, index);
    lines.push(
      `| ${id} | ${tombstoneValueHash(tombstone)} | ${stringField(tombstone, "targetId", "target_id")} | ${stringField(tombstone, "reason")} | ${stringField(tombstone, "signedBy", "signed_by")} | ${isoTime(firstFiniteNumber(tombstone.createdAt, tombstone.created_at))} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function renderDerivationsMarkdown(derivations: readonly JsonRecord[]): string {
  const lines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("derivations")],
    ]),
    "# Derivations",
    "",
    "_Provenance DAG edges preserved across export and apply._",
    "",
  ];
  if (derivations.length === 0) {
    lines.push("_No derivation edges recorded._", "");
    return lines.join("\n");
  }
  for (const edge of derivations) {
    const parentType = firstString(edge.parentType, edge.parent_type) ?? "evidence";
    const parentId = firstString(edge.parentId, edge.parent_id) ?? "";
    const childId = firstString(edge.childId, edge.child_id) ?? "";
    const strength = firstString(edge.edgeStrength, edge.edge_strength) ?? "strict";
    lines.push(`- \`${parentType}:${parentId}\` → \`${childId}\` (${strength})`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderCurationOverlaysMarkdown(overlays: readonly JsonRecord[]): string {
  const lines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("curation_overlays")],
    ]),
    "# Curation Overlays",
    "",
    "_Reversible presentation/edit overlays; distinct from permanent tombstones._",
    "",
  ];
  if (overlays.length === 0) {
    lines.push("_No curation overlays recorded._", "");
    return lines.join("\n");
  }
  for (const [index, overlay] of overlays.entries()) {
    const id = recordCollectionId(overlay, ["overlayId", "overlay_id"]);
    const target = stringField(overlay, "targetId", "target_id") || "—";
    const action = stringField(overlay, "action", "kind", "op") || "overlay";
    lines.push(`## ${id}`, "");
    lines.push(`- action: ${action}`);
    lines.push(`- target: ${target}`);
    lines.push(`- scope: ${stringField(overlay, "scopeId", "scope_id", "scope")}`);
    lines.push("", "```json", canonicalize(overlay), "```", "");
    void index;
  }
  return lines.join("\n");
}

function renderFeedbackMarkdown(feedback: readonly JsonRecord[]): string {
  const lines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("feedback")],
    ]),
    "# Presentation Feedback",
    "",
    "_Feedback never changes standing or authority; `outdated` opens a review._",
    "",
  ];
  if (feedback.length === 0) {
    lines.push("_No feedback recorded._", "");
    return lines.join("\n");
  }
  lines.push("| Event | Kind | Decision | Revision | Actor | Recorded |", "| --- | --- | --- | --- | --- | --- |");
  for (const entry of feedback) {
    lines.push(
      `| ${recordCollectionId(entry, ["eventId", "event_id"])} | ${stringField(entry, "kind")} | ${stringField(entry, "decisionId", "decision_id")} | ${stringField(entry, "decisionRevision", "decision_revision")} | ${stringField(entry, "actor")} | ${isoTime(firstFiniteNumber(entry.recordedAt, entry.recorded_at))} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function renderSourceCursorsMarkdown(cursors: readonly JsonRecord[]): string {
  const lines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("source_cursors")],
    ]),
    "# Source Cursors",
    "",
    "_Credential-free sync watermarks. Every cursor is marked `requiresRebind: true`; reconnect each source locally before resuming sync._",
    "",
  ];
  if (cursors.length === 0) {
    lines.push("_No source cursors recorded._", "");
    return lines.join("\n");
  }
  for (const raw of cursors) {
    const cursor = (stripCredentialFields(cloneRecord(raw)) ?? {}) as JsonRecord;
    cursor.requiresRebind = true;
    const id = recordCollectionId(cursor, ["cursorId", "cursor_id", "sourceId", "source_id", "pluginId"]);
    lines.push(`## ${id}`, "");
    lines.push("- requiresRebind: true");
    const sourceId = stringField(cursor, "sourceId", "source_id", "pluginId");
    if (sourceId) lines.push(`- source: ${sourceId}`);
    const scope = stringField(cursor, "scopeId", "scope_id", "scope");
    if (scope) lines.push(`- scope: ${scope}`);
    if (typeof cursor.cursor === "string" && cursor.cursor.length > 0) {
      lines.push(`- cursor: \`${cursor.cursor}\``);
    }
    lines.push("", "```json", canonicalize(cursor), "```", "");
  }
  return lines.join("\n");
}

/**
 * Project an archive into a plain Markdown + OKF v0.2 directory bundle.
 *
 * Returns an object map of relative POSIX paths (`README.md`,
 * `okf/index.md`, `okf/evidence/*.md`, `okf/beliefs/*.md`,
 * `okf/living-pages/*.md`, `okf/tombstones.md`, `okf/derivations.md`,
 * `okf/curation-overlays.md`, `okf/feedback.md`, `okf/source-cursors.md`) to
 * file contents. No model, database, network or credential is required.
 */
export function projectArchiveToMarkdown(
  archiveInput: PortableArchive | JsonRecord | string,
): Record<string, string> {
  const archive = projectionArchive(archiveInput);
  const evidence = projectArray(archive, "evidence");
  const beliefs = projectArray(archive, "beliefs");
  const derivations = projectArray(archive, "derivations");
  const tombstones = projectArray(archive, "tombstones");
  const curationOverlays = projectArray(archive, "curationOverlays");
  const feedback = projectArray(archive, "feedback");
  const livingPages = projectArray(archive, "livingPages");
  const sourceCursors = projectArray(archive, "sourceCursors");

  const matcher = createTombstoneMatcher(tombstones);
  const derivedFromByChild = new Map<string, string[]>();
  for (const edge of derivations) {
    const childId = firstString(edge.childId, edge.child_id);
    const parentId = firstString(edge.parentId, edge.parent_id);
    if (!childId || !parentId) continue;
    const existing = derivedFromByChild.get(childId) ?? [];
    existing.push(parentId);
    derivedFromByChild.set(childId, existing);
  }
  for (const [childId, parents] of derivedFromByChild) {
    derivedFromByChild.set(childId, [...new Set(parents)].sort(compareStrings));
  }

  const files: Record<string, string> = {};
  const usedPaths = new Set<string>();
  const evidencePaths = new Map<string, string>();
  const beliefPaths = new Map<string, string>();
  const pagePaths = new Map<string, string>();

  for (const [index, record] of evidence.entries()) {
    const id = projectionEvidenceId(record, index);
    const { path } = allocatePath(usedPaths, "okf/evidence", id, id, "evidence");
    evidencePaths.set(id, path);
    files[path] = renderEvidenceMarkdown(record, matcher);
  }
  for (const [index, record] of beliefs.entries()) {
    const id = projectionBeliefId(record, index);
    const { path } = allocatePath(usedPaths, "okf/beliefs", id, id, "belief");
    beliefPaths.set(id, path);
    files[path] = renderBeliefMarkdown(record, matcher, derivedFromByChild.get(id) ?? []);
  }
  for (const [index, record] of livingPages.entries()) {
    const id = recordId(record, ["pageId", "page_id"]) ?? `page-${index + 1}`;
    const slug = stringField(record, "slug") || id;
    const { path } = allocatePath(usedPaths, "okf/living-pages", slug, id, "page");
    pagePaths.set(id, path);
    files[path] = renderLivingPageMarkdown(record);
  }
  if (tombstones.length > 0) files["okf/tombstones.md"] = renderTombstonesMarkdown(tombstones);
  else files["okf/tombstones.md"] = renderTombstonesMarkdown(tombstones);
  files["okf/derivations.md"] = renderDerivationsMarkdown(derivations);
  files["okf/curation-overlays.md"] = renderCurationOverlaysMarkdown(curationOverlays);
  files["okf/feedback.md"] = renderFeedbackMarkdown(feedback);
  files["okf/source-cursors.md"] = renderSourceCursorsMarkdown(sourceCursors);

  const schema = firstString(archive.schema) ?? PORTABLE_ARCHIVE_SCHEMA;
  const archiveId = firstString(archive.archiveId) ?? "";
  const archiveDigest = firstString(archive.archiveDigest) ?? "";
  const exportedAt = firstFiniteNumber(archive.exportedAt, archive.exported_at);
  const sourceScope = firstString(archive.sourceScopeId, archive.source_scope_id);

  const indexLines = [
    frontmatter([
      ["okf_version", yamlScalar(PORTABLE_MARKDOWN_OKF_VERSION)],
      ["type", yamlScalar("index")],
      ["schema", yamlScalar(schema)],
      ["archive_id", yamlScalar(archiveId)],
      ["archive_digest", yamlScalar(archiveDigest)],
    ]),
    "# Portable Archive Index",
    "",
    `- Schema: \`${schema}\``,
    `- Archive: \`${archiveId}\``,
    `- Digest: \`sha256:${archiveDigest}\``,
    "",
    `## Evidence (${evidence.length})`,
    "",
  ];
  if (evidence.length === 0) indexLines.push("_None._", "");
  for (const [index, record] of evidence.entries()) {
    const id = projectionEvidenceId(record, index);
    const path = evidencePaths.get(id) ?? "";
    const tombstone = matcher.matchEvidence(record);
    const status = tombstone ? "retracted" : (stringField(record, "status") || "active");
    indexLines.push(`- [${id}](${path.replace(/^okf\//u, "")}) — ${status}`);
  }
  indexLines.push("", `## Beliefs (${beliefs.length})`, "");
  if (beliefs.length === 0) indexLines.push("_None._", "");
  for (const [index, record] of beliefs.entries()) {
    const id = projectionBeliefId(record, index);
    const path = beliefPaths.get(id) ?? "";
    const tombstone = matcher.matchBelief(record);
    const standing = tombstone ? "retracted" : (stringField(record, "standing") || "accepted");
    const claimKey = stringField(record, "claimKey", "claim_key");
    indexLines.push(`- [${claimKey || id}](${path.replace(/^okf\//u, "")}) — ${standing}`);
  }
  indexLines.push("", `## Living Pages (${livingPages.length})`, "");
  if (livingPages.length === 0) indexLines.push("_None._", "");
  for (const [index, record] of livingPages.entries()) {
    const id = recordId(record, ["pageId", "page_id"]) ?? `page-${index + 1}`;
    const path = pagePaths.get(id) ?? "";
    const title = stringField(record, "title") || id;
    indexLines.push(`- [${title}](${path.replace(/^okf\//u, "")})`);
  }
  indexLines.push(
    "",
    "## Ledgers",
    "",
    `- [Derivations](${derivations.length === 0 ? "derivations.md" : "derivations.md"}) — ${derivations.length} edges`,
    `- [Tombstones](tombstones.md) — ${tombstones.length} forbidden values`,
    `- [Curation Overlays](curation-overlays.md) — ${curationOverlays.length} overlays`,
    `- [Presentation Feedback](feedback.md) — ${feedback.length} events`,
    `- [Source Cursors](source-cursors.md) — ${sourceCursors.length} cursors (requiresRebind: true)`,
    "",
  );
  files["okf/index.md"] = indexLines.join("\n");

  const readmeLines = [
    "# Cortex Portable Memory Archive",
    "",
    `- Schema: \`${schema}\``,
    `- Archive ID: \`${archiveId}\``,
    `- Archive digest: \`sha256:${archiveDigest}\``,
    `- Exported at: ${exportedAt !== undefined ? isoTime(exportedAt) : "unknown"}`,
    `- Source scope: ${sourceScope ? `\`${sourceScope}\`` : "unspecified"}`,
    "- Requires Cortex to read: **no** — every file is plain Markdown / OKF v0.2.",
    "",
    "## Contents",
    "",
    "| Collection | Records |",
    "| --- | ---: |",
    `| Evidence | ${evidence.length} |`,
    `| Beliefs | ${beliefs.length} |`,
    `| Derivations | ${derivations.length} |`,
    `| Tombstones | ${tombstones.length} |`,
    `| Curation overlays | ${curationOverlays.length} |`,
    `| Feedback | ${feedback.length} |`,
    `| Living pages | ${livingPages.length} |`,
    `| Source cursors | ${sourceCursors.length} |`,
    "",
    "## Layout",
    "",
    "- `okf/index.md` — linked index of every entity and ledger.",
    "- `okf/evidence/` — one OKF Markdown file per evidence record.",
    "- `okf/beliefs/` — one OKF Markdown file per belief.",
    "- `okf/living-pages/` — human-readable living knowledge pages.",
    "- `okf/tombstones.md`, `okf/derivations.md`, `okf/curation-overlays.md`, `okf/feedback.md`, `okf/source-cursors.md` — neutral ledgers.",
    "",
    "## Reading without Cortex",
    "",
    "Open `okf/index.md` or any Markdown file directly. Tombstoned values are marked",
    "`status: retracted` / `standing: retracted` and never read as active knowledge.",
    "Source cursors contain zero credentials and are marked `requiresRebind: true`;",
    "reconnect each source locally before resuming sync.",
    "",
  ];
  files["README.md"] = readmeLines.join("\n");

  const sorted: Record<string, string> = {};
  for (const path of Object.keys(files).sort(compareStrings)) {
    sorted[path] = files[path] as string;
  }
  return sorted;
}

/** Write the Markdown projection to `outDir`; returns the written relative paths. */
export function writePortableArchiveMarkdown(
  archiveInput: PortableArchive | JsonRecord | string,
  outDir: string,
): string[] {
  const bundle = projectArchiveToMarkdown(archiveInput);
  const paths = Object.keys(bundle).sort(compareStrings);
  for (const relativePath of paths) {
    const full = join(outDir, ...relativePath.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bundle[relativePath] as string, "utf8");
  }
  return paths;
}
