/**
 * Vision provenance store — a *purely additive* SQLite layer for embedded
 * images, their caption cache and their deletion cascade.
 *
 * A multimodal document (PDF page render, embedded figure, slide, screenshot)
 * arrives as a set of images that belong to one parent evidence chunk. The
 * vision pipeline needs three durable facts about them, and none of them may
 * ever change the core schema or a signed row:
 *
 *  1. **Provenance.** Which image came from which evidence chunk of which
 *     source document, what its content hash is, and whether the image is
 *     `pending`, `captioned` (with the derived evidence row the caption became),
 *     `skipped_low_signal` or `failed`. `vision_images` holds exactly that,
 *     one row per `(scope, parent document, content hash, page)`, with a
 *     deterministic `vi_…` id so a re-ingest is idempotent.
 *  2. **Backfill material.** `vision_blobs` keeps the *clean, EXIF-stripped*
 *     raster bytes of a `pending` image so a later `POST /v1/vision` pass can
 *     caption it without re-fetching the original document. The blob is keyed
 *     by `(scope_id, image_sha256)` — content-addressed, so two documents that
 *     embed the same figure share one blob — and it is scrubbed as soon as no
 *     remaining `vision_images` row in that scope references the hash.
 *  3. **Caption cache.** `vision_captions` is keyed by
 *     `(scope, image_sha256, model_id, prompt_hash)`: the same bytes under the
 *     same model and prompt are a pure function, so a re-run costs zero model
 *     calls while a different prompt (or model) re-captions honestly. The cache
 *     is content-addressed like the blob, so it is scrubbed together with it
 *     once the last `vision_images` row referencing that hash is retracted.
 *
 * Everything is `CREATE TABLE IF NOT EXISTS`, created lazily on the first
 * *write*. A read path (`/health`, `GET /v1/documents`) on a database that
 * predates this layer must never create a table, never throw and never report a
 * non-zero counter: every reader probes `sqlite_master` once per handle and
 * answers zeros when the tables are absent. The core schema version is
 * unchanged, so a downgraded binary simply ignores the tables.
 */

import { sha256Hex } from "./crypto.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";
import { ensureScopeEpochTriggers } from "./scope-epochs.ts";

/** Lifecycle of one registered image. */
export type VisionImageStatus = "pending" | "captioned" | "skipped_low_signal" | "failed";

/**
 * Failure classification for a `failed` image. `null` (legacy unknown) is
 * always treated as retryable and is never inferred from error prose.
 */
export type VisionFailureClass = "permanent" | "transient";

/** Options for {@link VisionStore.markFailed}. */
export interface MarkVisionFailedOptions {
  failureCode?: string | null;
  failureClass?: VisionFailureClass | null;
  now?: number;
}

/** One bounded, sanitized diagnostic for a failed image. */
export interface VisionFailedImageDiagnostic {
  imageId: string;
  parentSourceUri: string;
  mimeType: string;
  status: "failed";
  failureCode: string | null;
  failureClass: VisionFailureClass | null;
  error: string | null;
  updatedAt: number;
}

export interface VisionImageInput {
  scopeId: string;
  /** Evidence row this image was extracted from (the parent chunk). */
  parentEvidenceId: string;
  /** Document the parent chunk belongs to (`evidence.source_uri` or its fallback key). */
  parentSourceUri: string;
  /** SHA-256 of the *clean raster bytes* (never of the container file). */
  imageSha256: string;
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
  pageNumber?: number;
  mediaName?: string;
  /** Explicit status; an existing row keeps its status when omitted. */
  status?: VisionImageStatus;
  /** Evidence row the caption was written to, when already captioned. */
  derivedEvidenceId?: string;
  error?: string;
  /** Optional encrypted-blob reference when the bytes live in a key-value store. */
  mediaKeyId?: string;
  /**
   * Clean, EXIF-stripped raster bytes as base64. Stored in `vision_blobs` so a
   * `pending` image can be captioned later without re-reading the document.
   */
  dataBase64?: string;
  now?: number;
}

export interface VisionImageRecord {
  id: string;
  scopeId: string;
  parentEvidenceId: string;
  parentSourceUri: string;
  imageSha256: string;
  mimeType: string;
  width?: number;
  height?: number;
  pageNumber?: number;
  mediaName?: string;
  byteLength: number;
  status: VisionImageStatus;
  derivedEvidenceId?: string;
  error?: string;
  failureCode?: string | null;
  failureClass?: VisionFailureClass | null;
  mediaKeyId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VisionBlobRecord {
  mimeType: string;
  dataBase64: string;
  byteLength: number;
}

export interface VisionCaptionInput {
  scopeId: string;
  imageSha256: string;
  modelId: string;
  promptHash: string;
  /** Serialized caption payload (text + structured fields), stored verbatim. */
  captionJson: string;
  inputTokens?: number;
  outputTokens?: number;
  now?: number;
}

export interface VisionCaptionRecord extends VisionCaptionInput {
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
}

/**
 * Scope-wide vision coverage.
 *
 * `visionComplete` is deliberately *separate* from the text `graphComplete`:
 * an image is terminal when it is captioned **or** terminally low-signal, and a
 * scope with zero registered images is never "complete" (there is nothing to be
 * complete about).
 */
export interface VisionCoverageSummary {
  /** Distinct parent documents (`parent_source_uri`) that registered images. */
  documentsWithImages: number;
  imagesTotal: number;
  imagesCaptioned: number;
  imagesSkippedLowSignal: number;
  imagesFailed: number;
  /**
   * `failed` rows that are retryable (`failure_class` null or not permanent).
   * Always populated by this store; optional only so older external literals
   * (e.g. the SDK parser) remain source-compatible.
   */
  imagesFailedRetryable?: number;
  /** `failed` rows explicitly classified permanent (always populated here). */
  imagesFailedPermanent?: number;
  imagesPending: number;
  visionComplete: boolean;
  /** No pending and no retryable failure remains (permanent failures may). */
  visionSettled?: boolean;
}

/** Per-document vision counters attached to one `GET /v1/documents` row. */
export interface VisionDocumentCounts {
  imagesTotal: number;
  imagesCaptioned: number;
  imagesSkippedLowSignal: number;
  imagesFailed: number;
  imagesFailedRetryable: number;
  imagesFailedPermanent: number;
}

export interface ListPendingVisionImagesOptions {
  /** Restrict to one source document (`parent_source_uri`). */
  sourceUri?: string;
  limit?: number;
  /** Also return retryable `failed` rows so a retry pass can pick them up. */
  includeFailed?: boolean;
  /** Select exactly one `failed` row by image id (never widens to pending rows). */
  retryImageId?: string;
  /** With `includeFailed`, also include `permanent` failures (default excludes them). */
  includePermanentFailed?: boolean;
  /** Skip this many rows in the deterministic `(created_at, id)` order. */
  offset?: number;
  /**
   * Return only rows strictly after this row in the deterministic
   * `(created_at, id)` order. Stable cursor for a full drain while rows are
   * marked terminal and leave the pending queue.
   */
  afterId?: string;
}

/** Alias matching callers that refer to the pending-list options by its name. */
export type ListPendingImagesOptions = ListPendingVisionImagesOptions;

const DEFAULT_PENDING_LIMIT = 100;
const MAX_PENDING_LIMIT = 5_000;
/** Bound on one `IN (…)` list; batch forgets can carry thousands of ids. */
const SCRUB_CHUNK = 200;

/**
 * The additive DDL, executed as one script on the first *write*.
 *
 * No `ALTER TABLE`, no column on an existing table and no schema-version bump:
 * the whole layer is new tables, so a pre-vision binary reads the database
 * exactly as before.
 */
const VISION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vision_images (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  parent_evidence_id TEXT NOT NULL,
  parent_source_uri TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  page_number INTEGER,
  media_name TEXT,
  byte_length INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  derived_evidence_id TEXT,
  error TEXT,
  failure_code TEXT,
  failure_class TEXT,
  media_key_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_status
  ON vision_images (scope_id, status);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_doc
  ON vision_images (scope_id, parent_source_uri);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_parent
  ON vision_images (scope_id, parent_evidence_id);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_derived
  ON vision_images (scope_id, derived_evidence_id);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_sha
  ON vision_images (scope_id, image_sha256);
CREATE TABLE IF NOT EXISTS vision_blobs (
  scope_id TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  data_b64 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, image_sha256)
);
CREATE TABLE IF NOT EXISTS vision_captions (
  scope_id TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  caption_json TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, image_sha256, model_id, prompt_hash)
);
`;

/**
 * Handles on which the additive vision tables are known to exist.
 *
 * **Only the positive answer is memoized.** Caching a `false` forever would
 * pin a stale "no vision layer" verdict onto a connection, so a second
 * connection that creates the tables (a `CortexEngine` in another process, the
 * CLI opening the database the worker just wrote, two engines over one file)
 * would stay invisible to this handle until it closed. A miss therefore costs
 * one `sqlite_master` probe per read — which is exactly what a reader must pay
 * to be allowed to answer zeros without creating a table — and `ensureVisionSchema()`
 * memoizes the positive result for every `VisionStore` over the same handle.
 */
const VISION_SCHEMA_READY = new WeakSet<DatabaseHandle>();

/**
 * Handles on which both failure columns (`failure_code`, `failure_class`) are
 * known to exist. Positive-only for the same reason as {@link VISION_SCHEMA_READY}:
 * a legacy handle must probe (read-only) instead of trusting a stale `false`,
 * and readers must never run DDL.
 */
const VISION_FAILURE_COLUMNS_READY = new WeakSet<DatabaseHandle>();

interface VisionImageRow {
  id: string;
  scope_id: string;
  parent_evidence_id: string;
  parent_source_uri: string;
  image_sha256: string;
  mime_type: string;
  width: number | null;
  height: number | null;
  page_number: number | null;
  media_name: string | null;
  byte_length: number;
  status: string;
  derived_evidence_id: string | null;
  error: string | null;
  failure_code?: string | null;
  failure_class?: string | null;
  media_key_id: string | null;
  created_at: number;
  updated_at: number;
}

interface VisionCaptionRow {
  scope_id: string;
  image_sha256: string;
  model_id: string;
  prompt_hash: string;
  caption_json: string;
  input_tokens: number;
  output_tokens: number;
  created_at: number;
}

interface VisionBlobRow {
  mime_type: string;
  data_b64: string;
  byte_length: number;
}

/** True when this handle carries the three additive vision tables. */
function visionTablesPresent(db: DatabaseHandle): boolean {
  if (VISION_SCHEMA_READY.has(db)) return true;
  let present = false;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master
          WHERE type = 'table'
            AND name IN ('vision_images', 'vision_blobs', 'vision_captions')`,
      )
      .get<{ n: number }>();
    present = Number(row?.n ?? 0) === 3;
  } catch {
    present = false;
  }
  // Cache the positive answer only: a `false` is re-probed next time so tables
  // created by another connection on the same database become visible here.
  if (present) VISION_SCHEMA_READY.add(db);
  return present;
}

/**
 * Creates the additive vision tables when they are missing. Idempotent, never
 * touches an existing row and never changes a core table or the schema version.
 */
/**
 * True when this handle's `vision_images` table carries both additive failure
 * columns (`failure_code`, `failure_class`). Read-only probe; only a positive
 * answer is memoized so a legacy handle never caches a stale `false`.
 */
export function visionFailureColumnsPresent(db: DatabaseHandle): boolean {
  if (VISION_FAILURE_COLUMNS_READY.has(db)) return true;
  if (!visionTablesPresent(db)) return false;
  let present = false;
  try {
    const columns = db
      .prepare("PRAGMA table_info(vision_images)")
      .all<{ name: string }>()
      .map((row) => row.name);
    present = columns.includes("failure_code") && columns.includes("failure_class");
  } catch {
    present = false;
  }
  if (present) VISION_FAILURE_COLUMNS_READY.add(db);
  return present;
}

export function ensureVisionSchema(db: DatabaseHandle): void {
  if (!visionTablesPresent(db)) {
    // A read-only handle cannot create the tables; it throws and nothing is
    // memoized, so every reader keeps probing (and answering zeros) instead.
    db.exec(VISION_SCHEMA_SQL);
    VISION_SCHEMA_READY.add(db);
  }
  // Wave P1: track vision_images changes (and include the scope_change_epochs
  // table in VISION_SCHEMA-ready writes so a vision-only database still has a
  // working epoch table). Write-path only; reads never install DDL.
  ensureScopeEpochTriggers(db, ["vision_images"]);
  if (visionFailureColumnsPresent(db)) return;
  // Lazy additive migration for a pre-V `vision_images` table: existing rows
  // keep `failure_code = NULL, failure_class = NULL` (legacy unknown = retryable).
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(vision_images)")
      .all<{ name: string }>()
      .map((row) => row.name),
  );
  if (!columns.has("failure_code")) {
    db.exec("ALTER TABLE vision_images ADD COLUMN failure_code TEXT");
  }
  if (!columns.has("failure_class")) {
    db.exec("ALTER TABLE vision_images ADD COLUMN failure_class TEXT");
  }
  VISION_FAILURE_COLUMNS_READY.add(db);
}

/**
 * Deterministic image id: `vi_` + the first 24 hex chars of
 * `sha256(scopeId:parentSourceUri:imageSha256:pageNumber)`.
 *
 * The page number (default `0`) is part of the preimage because the same
 * rendered page can legitimately carry two distinct images; the parent URI is
 * part of it so two documents embedding the same bytes get their own provenance
 * rows while sharing one blob.
 */
export function visionImageIdFor(
  scopeId: string,
  parentSourceUri: string,
  imageSha256: string,
  pageNumber?: number | null,
): string {
  const page = typeof pageNumber === "number" && Number.isFinite(pageNumber) ? pageNumber : 0;
  return `vi_${sha256Hex(`${scopeId}:${parentSourceUri}:${imageSha256}:${page}`).slice(0, 24)}`;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function optionalInt(value: number | undefined | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

function normalizeFailureClass(value: unknown): VisionFailureClass | null {
  return value === "permanent" || value === "transient" ? value : null;
}

function normalizeFailureCode(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Defensive bound + secret stripping for stored failure prose. */
function sanitizeFailureError(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let text = String(value);
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[url]");
  text = text.replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, "[redacted]");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  text = text.replace(/\braw=\S+/gi, "raw=[redacted]");
  text = text.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, "[redacted]");
  text = text.replace(/provider_specific_fields/g, "[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

interface PendingWhereOptions {
  sourceUri?: string;
  includeFailed?: boolean;
  retryImageId?: string;
  includePermanentFailed?: boolean;
}

/**
 * Single selection predicate shared by `listPendingImages` and
 * `countPendingImages` so the two readers can never disagree. Read-only (no
 * DDL); on a legacy schema without failure columns every `failed` row counts
 * as retryable.
 */
function pendingWhereClause(
  db: DatabaseHandle,
  scopeId: string,
  options: PendingWhereOptions,
): { conditions: string[]; params: unknown[] } {
  const conditions = ["scope_id = ?"];
  const params: unknown[] = [scopeId];
  const retryImageId = typeof options.retryImageId === "string" ? options.retryImageId.trim() : "";
  if (retryImageId.length > 0) {
    // Explicit single-row retry: must be a failed row in this scope; never
    // widens to pending rows, other scopes or unknown ids.
    conditions.push("id = ?", "status = 'failed'");
    params.push(retryImageId);
  } else if (options.includeFailed) {
    if (options.includePermanentFailed || !visionFailureColumnsPresent(db)) {
      conditions.push("status IN ('pending', 'failed')");
    } else {
      conditions.push(
        "(status = 'pending' OR (status = 'failed' AND (failure_class IS NULL OR failure_class <> 'permanent')))",
      );
    }
  } else {
    conditions.push("status = 'pending'");
  }
  const sourceUri = typeof options.sourceUri === "string" ? options.sourceUri.trim() : "";
  if (sourceUri.length > 0) {
    conditions.push("parent_source_uri = ?");
    params.push(sourceUri);
  }
  return { conditions, params };
}

function mapImageRow(row: VisionImageRow): VisionImageRecord {
  const status: VisionImageStatus =
    row.status === "captioned" ||
    row.status === "skipped_low_signal" ||
    row.status === "failed"
      ? row.status
      : "pending";
  return {
    id: row.id,
    scopeId: row.scope_id,
    parentEvidenceId: row.parent_evidence_id,
    parentSourceUri: row.parent_source_uri,
    imageSha256: row.image_sha256,
    mimeType: row.mime_type,
    ...(row.width !== null ? { width: row.width } : {}),
    ...(row.height !== null ? { height: row.height } : {}),
    ...(row.page_number !== null ? { pageNumber: row.page_number } : {}),
    ...(row.media_name !== null ? { mediaName: row.media_name } : {}),
    byteLength: Math.max(0, Number(row.byte_length ?? 0)),
    status,
    ...(row.derived_evidence_id !== null ? { derivedEvidenceId: row.derived_evidence_id } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    failureCode: row.failure_code ?? null,
    failureClass: normalizeFailureClass(row.failure_class),
    ...(row.media_key_id !== null ? { mediaKeyId: row.media_key_id } : {}),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/** All-zero coverage, used on legacy databases where the tables are absent. */
export function emptyVisionCoverage(): VisionCoverageSummary {
  return {
    documentsWithImages: 0,
    imagesTotal: 0,
    imagesCaptioned: 0,
    imagesSkippedLowSignal: 0,
    imagesFailed: 0,
    imagesFailedRetryable: 0,
    imagesFailedPermanent: 0,
    imagesPending: 0,
    visionComplete: false,
    visionSettled: false,
  };
}

/**
 * Scope-wide vision coverage from one grouped index scan, or zeros when this
 * handle predates the layer. Never creates a table.
 */
export function readVisionCoverage(db: DatabaseHandle, scopeId: string): VisionCoverageSummary {
  if (!visionTablesPresent(db)) return emptyVisionCoverage();
  const hasFailureColumns = visionFailureColumnsPresent(db);
  let row:
    | {
        documents: number | null;
        total: number | null;
        captioned: number | null;
        skipped: number | null;
        failed: number | null;
        failed_permanent: number | null;
        pending: number | null;
      }
    | undefined;
  try {
    row = db
      .prepare(
        `SELECT COUNT(DISTINCT parent_source_uri) AS documents,
                COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'captioned' THEN 1 ELSE 0 END), 0) AS captioned,
                COALESCE(SUM(CASE WHEN status = 'skipped_low_signal' THEN 1 ELSE 0 END), 0) AS skipped,
                COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
                ${
                  hasFailureColumns
                    ? `COALESCE(SUM(CASE WHEN status = 'failed' AND failure_class = 'permanent'
                                    THEN 1 ELSE 0 END), 0)`
                    : "0"
                } AS failed_permanent,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
           FROM vision_images
          WHERE scope_id = ?`,
      )
      .get<{
        documents: number | null;
        total: number | null;
        captioned: number | null;
        skipped: number | null;
        failed: number | null;
        failed_permanent: number | null;
        pending: number | null;
      }>(scopeId);
  } catch {
    return emptyVisionCoverage();
  }
  if (!row) return emptyVisionCoverage();
  const imagesTotal = Math.max(0, Number(row.total ?? 0));
  const imagesCaptioned = Math.max(0, Number(row.captioned ?? 0));
  const imagesSkippedLowSignal = Math.max(0, Number(row.skipped ?? 0));
  const imagesFailed = Math.max(0, Number(row.failed ?? 0));
  const imagesFailedPermanent = Math.min(
    imagesFailed,
    Math.max(0, Number(row.failed_permanent ?? 0)),
  );
  const imagesFailedRetryable = Math.max(0, imagesFailed - imagesFailedPermanent);
  const imagesPending = Math.max(0, Number(row.pending ?? 0));
  return {
    documentsWithImages: Math.max(0, Number(row.documents ?? 0)),
    imagesTotal,
    imagesCaptioned,
    imagesSkippedLowSignal,
    imagesFailed,
    imagesFailedRetryable,
    imagesFailedPermanent,
    imagesPending,
    visionComplete:
      imagesTotal > 0 && imagesCaptioned + imagesSkippedLowSignal >= imagesTotal,
    visionSettled: imagesTotal > 0 && imagesPending === 0 && imagesFailedRetryable === 0,
  };
}

/**
 * Per-document vision counters for exactly the requested `sourceUris` (the
 * current page of `GET /v1/documents`). Documents without registered images are
 * absent from the map, so the caller can attach `vision` only where it is
 * truthful. Never creates a table.
 */
export function readVisionDocumentCounts(
  db: DatabaseHandle,
  scopeId: string,
  sourceUris: readonly string[],
): Map<string, VisionDocumentCounts> {
  const counts = new Map<string, VisionDocumentCounts>();
  const wanted = [...new Set(sourceUris.filter((uri) => typeof uri === "string" && uri.length > 0))];
  if (wanted.length === 0 || !visionTablesPresent(db)) return counts;
  const hasFailureColumns = visionFailureColumnsPresent(db);
  for (const chunk of chunked(wanted, SCRUB_CHUNK)) {
    let rows: Array<{
      parent_source_uri: string;
      total: number | null;
      captioned: number | null;
      skipped: number | null;
      failed: number | null;
      failed_permanent: number | null;
    }> = [];
    try {
      rows = db
        .prepare(
          `SELECT parent_source_uri,
                  COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN status = 'captioned' THEN 1 ELSE 0 END), 0) AS captioned,
                  COALESCE(SUM(CASE WHEN status = 'skipped_low_signal' THEN 1 ELSE 0 END), 0)
                    AS skipped,
                  COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
                  ${
                    hasFailureColumns
                      ? `COALESCE(SUM(CASE WHEN status = 'failed' AND failure_class = 'permanent'
                                      THEN 1 ELSE 0 END), 0)`
                      : "0"
                  } AS failed_permanent
             FROM vision_images
            WHERE scope_id = ? AND parent_source_uri IN (${placeholders(chunk.length)})
            GROUP BY parent_source_uri`,
        )
        .all<{
          parent_source_uri: string;
          total: number | null;
          captioned: number | null;
          skipped: number | null;
          failed: number | null;
          failed_permanent: number | null;
        }>(scopeId, ...chunk);
    } catch {
      return counts;
    }
    for (const row of rows) {
      const imagesTotal = Math.max(0, Number(row.total ?? 0));
      if (imagesTotal === 0) continue;
      const imagesFailed = Math.max(0, Number(row.failed ?? 0));
      const imagesFailedPermanent = Math.min(
        imagesFailed,
        Math.max(0, Number(row.failed_permanent ?? 0)),
      );
      counts.set(row.parent_source_uri, {
        imagesTotal,
        imagesCaptioned: Math.max(0, Number(row.captioned ?? 0)),
        imagesSkippedLowSignal: Math.max(0, Number(row.skipped ?? 0)),
        imagesFailed,
        imagesFailedRetryable: Math.max(0, imagesFailed - imagesFailedPermanent),
        imagesFailedPermanent,
      });
    }
  }
  return counts;
}

/**
 * Read/write vision provenance over one database handle.
 *
 * Constructing the store is side-effect free (no DDL); the additive tables are
 * created by the first write. Reads on a legacy database answer empty/zero.
 */
export class VisionStore {
  readonly db: DatabaseHandle;
  private readonly nowFn: () => number;

  constructor(db: DatabaseHandle, options: { now?: () => number } = {}) {
    this.db = db;
    this.nowFn = options.now ?? (() => Date.now());
  }

  // ---- low-level helpers ----

  private all<T>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all<T>(...bindParams(params));
  }

  private get<T>(sql: string, params: unknown[] = []): T | undefined {
    return this.db.prepare(sql).get<T>(...bindParams(params));
  }

  private run(sql: string, params: unknown[] = []): void {
    this.db.prepare(sql).run(...bindParams(params));
  }

  private runChanges(sql: string, params: unknown[] = []): number {
    return this.db.prepare(sql).run(...bindParams(params)).changes;
  }

  private now(explicit?: number): number {
    return typeof explicit === "number" && Number.isFinite(explicit) ? explicit : this.nowFn();
  }

  /** True when this handle carries the additive tables (probe memoized). */
  hasSchema(): boolean {
    return visionTablesPresent(this.db);
  }

  /** Creates the additive tables if missing. Idempotent. */
  ensureSchema(): void {
    ensureVisionSchema(this.db);
  }

  // ---- registration ----

  /**
   * Idempotent upsert of one image's provenance.
   *
   * Re-registering the same `(scope, document, content hash, page)` updates the
   * size/mime metadata in place, never resets a `captioned` row to `pending`
   * (unless the caller passes an explicit `status`), and stores the clean raster
   * bytes in `vision_blobs` when they are supplied.
   */
  registerImage(input: VisionImageInput): VisionImageRecord {
    const scopeId = String(input.scopeId ?? "");
    const parentEvidenceId = String(input.parentEvidenceId ?? "");
    const parentSourceUri = String(input.parentSourceUri ?? "");
    const imageSha256 = String(input.imageSha256 ?? "");
    const mimeType = String(input.mimeType ?? "");
    if (scopeId.length === 0) throw new TypeError("registerImage: scopeId is required");
    if (parentEvidenceId.length === 0) {
      throw new TypeError("registerImage: parentEvidenceId is required");
    }
    if (parentSourceUri.length === 0) {
      throw new TypeError("registerImage: parentSourceUri is required");
    }
    if (imageSha256.length === 0) throw new TypeError("registerImage: imageSha256 is required");
    if (mimeType.length === 0) throw new TypeError("registerImage: mimeType is required");
    const byteLength = Math.max(0, Math.trunc(Number(input.byteLength ?? 0)));
    const now = this.now(input.now);
    const pageNumber = optionalInt(input.pageNumber);
    const id = visionImageIdFor(scopeId, parentSourceUri, imageSha256, pageNumber);

    ensureVisionSchema(this.db);
    this.db.transaction(() => {
      const existing = this.get<VisionImageRow>("SELECT * FROM vision_images WHERE id = ?", [id]);
      const status: VisionImageStatus =
        input.status ?? ((existing?.status as VisionImageStatus | undefined) ?? "pending");
      const derivedEvidenceId =
        input.derivedEvidenceId !== undefined
          ? input.derivedEvidenceId
          : (existing?.derived_evidence_id ?? null);
      const error = input.error !== undefined ? input.error : (existing?.error ?? null);
      // Keeping a row `failed` preserves its classification; moving back to a
      // non-failed status clears the stale failure columns.
      const failureCode = status === "failed" ? (existing?.failure_code ?? null) : null;
      const failureClass =
        status === "failed" ? normalizeFailureClass(existing?.failure_class) : null;
      this.run(
        `INSERT INTO vision_images
           (id, scope_id, parent_evidence_id, parent_source_uri, image_sha256, mime_type,
            width, height, page_number, media_name, byte_length, status, derived_evidence_id,
            error, failure_code, failure_class, media_key_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           parent_evidence_id = excluded.parent_evidence_id,
           parent_source_uri = excluded.parent_source_uri,
           image_sha256 = excluded.image_sha256,
           mime_type = excluded.mime_type,
           width = COALESCE(excluded.width, vision_images.width),
           height = COALESCE(excluded.height, vision_images.height),
           page_number = COALESCE(excluded.page_number, vision_images.page_number),
           media_name = COALESCE(excluded.media_name, vision_images.media_name),
           byte_length = excluded.byte_length,
           status = excluded.status,
           derived_evidence_id = excluded.derived_evidence_id,
           error = excluded.error,
           failure_code = excluded.failure_code,
           failure_class = excluded.failure_class,
           media_key_id = COALESCE(excluded.media_key_id, vision_images.media_key_id),
           updated_at = excluded.updated_at`,
        [
          id,
          scopeId,
          parentEvidenceId,
          parentSourceUri,
          imageSha256,
          mimeType,
          optionalInt(input.width),
          optionalInt(input.height),
          pageNumber,
          input.mediaName ?? null,
          byteLength,
          status,
          derivedEvidenceId,
          error,
          failureCode,
          failureClass,
          input.mediaKeyId ?? null,
          existing?.created_at ?? now,
          now,
        ],
      );
      if (typeof input.dataBase64 === "string" && input.dataBase64.length > 0) {
        this.run(
          `INSERT INTO vision_blobs (scope_id, image_sha256, mime_type, data_b64, byte_length, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_id, image_sha256) DO UPDATE SET
             mime_type = excluded.mime_type,
             data_b64 = excluded.data_b64,
             byte_length = excluded.byte_length`,
          [scopeId, imageSha256, mimeType, input.dataBase64, byteLength, now],
        );
      }
    });
    const row = this.get<VisionImageRow>("SELECT * FROM vision_images WHERE id = ?", [id]);
    if (!row) throw new Error("registerImage: row disappeared after write");
    return mapImageRow(row);
  }

  getImage(id: string): VisionImageRecord | undefined {
    if (!visionTablesPresent(this.db)) return undefined;
    const row = this.get<VisionImageRow>("SELECT * FROM vision_images WHERE id = ?", [id]);
    return row ? mapImageRow(row) : undefined;
  }

  // ---- pending queue ----

  /**
   * Images still waiting for a caption pass, oldest first.
   *
   * `sourceUri` narrows the queue to one document (the backfill worker takes a
   * document at a time); `includeFailed` adds previously failed rows so an
   * operator-triggered retry can re-attempt them without a separate reader.
   */
  listPendingImages(
    scopeId: string,
    options: ListPendingVisionImagesOptions = {},
  ): VisionImageRecord[] {
    if (!visionTablesPresent(this.db)) return [];
    const limit = clampLimit(options.limit, DEFAULT_PENDING_LIMIT, MAX_PENDING_LIMIT);
    const { conditions, params } = pendingWhereClause(this.db, scopeId, options);
    const afterId = typeof options.afterId === "string" ? options.afterId.trim() : "";
    if (afterId.length > 0) {
      const anchor = this.get<{ created_at: number }>(
        "SELECT created_at FROM vision_images WHERE id = ? AND scope_id = ?",
        [afterId, scopeId],
      );
      if (anchor) {
        conditions.push("(created_at > ? OR (created_at = ? AND id > ?))");
        params.push(anchor.created_at, anchor.created_at, afterId);
      }
    }
    const rawOffset =
      typeof options.offset === "number" && Number.isFinite(options.offset)
        ? Math.floor(options.offset)
        : 0;
    const offset = Math.max(0, rawOffset);
    const rows = this.all<VisionImageRow>(
      `SELECT * FROM vision_images
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at ASC, id ASC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return rows.map(mapImageRow);
  }

  /**
   * Fast count of pending images in a scope without materializing any rows.
   *
   * Mirrors {@link listPendingImages}'s filters so a worker can report the
   * true scope-wide total (`122 / 2,865`) and exact `imagesRemaining` after a
   * bounded run. Never creates a table; a legacy handle answers `0`.
   */
  countPendingImages(
    scopeId: string,
    options: {
      sourceUri?: string;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
    } = {},
  ): number {
    if (!visionTablesPresent(this.db)) return 0;
    const { conditions, params } = pendingWhereClause(this.db, scopeId, options);
    try {
      const row = this.get<{ n: number | null }>(
        `SELECT COUNT(*) AS n FROM vision_images WHERE ${conditions.join(" AND ")}`,
        params,
      );
      return Math.max(0, Number(row?.n ?? 0));
    } catch {
      return 0;
    }
  }

  // ---- failed diagnostics ----

  /**
   * Bounded, sanitized, scope-isolated sample of failed image diagnostics,
   * newest first. Read-only; a legacy handle answers `[]` without running DDL.
   */
  listFailedImages(
    scopeId: string,
    options: { limit?: number; failureClass?: VisionFailureClass } = {},
  ): VisionFailedImageDiagnostic[] {
    if (!visionTablesPresent(this.db)) return [];
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(100, Math.floor(options.limit)))
        : 20;
    const hasFailureColumns = visionFailureColumnsPresent(this.db);
    const conditions = ["scope_id = ?", "status = 'failed'"];
    const params: unknown[] = [scopeId];
    const wantedClass =
      options.failureClass === "permanent" || options.failureClass === "transient"
        ? options.failureClass
        : null;
    if (wantedClass === "permanent") {
      if (!hasFailureColumns) return [];
      conditions.push("failure_class = 'permanent'");
    } else if (wantedClass === "transient" && hasFailureColumns) {
      conditions.push("(failure_class IS NULL OR failure_class <> 'permanent')");
    }
    try {
      const rows = this.all<{
        id: string;
        parent_source_uri: string;
        mime_type: string;
        error: string | null;
        failure_code?: string | null;
        failure_class?: string | null;
        updated_at: number;
      }>(
        `SELECT id, parent_source_uri, mime_type, error,
                ${
                  hasFailureColumns
                    ? "failure_code, failure_class"
                    : "NULL AS failure_code, NULL AS failure_class"
                },
                updated_at
           FROM vision_images
          WHERE ${conditions.join(" AND ")}
          ORDER BY updated_at DESC, id ASC
          LIMIT ?`,
        [...params, limit],
      );
      return rows.map((row) => ({
        imageId: row.id,
        parentSourceUri: row.parent_source_uri,
        mimeType: row.mime_type,
        status: "failed" as const,
        failureCode: normalizeFailureCode(row.failure_code),
        failureClass: normalizeFailureClass(row.failure_class),
        error: sanitizeFailureError(row.error),
        updatedAt: Number(row.updated_at ?? 0),
      }));
    } catch {
      return [];
    }
  }

  // ---- blobs ----

  /** The clean raster bytes stored for later backfill, when present. */
  getImageBlob(scopeId: string, imageSha256: string): VisionBlobRecord | undefined {
    if (!visionTablesPresent(this.db)) return undefined;
    const row = this.get<VisionBlobRow>(
      `SELECT mime_type, data_b64, byte_length FROM vision_blobs
        WHERE scope_id = ? AND image_sha256 = ?`,
      [scopeId, imageSha256],
    );
    if (!row) return undefined;
    return {
      mimeType: row.mime_type,
      dataBase64: row.data_b64,
      byteLength: Math.max(0, Number(row.byte_length ?? 0)),
    };
  }

  // ---- caption cache ----

  /** Cached caption for exactly `(image_sha256, model_id, prompt_hash)`. */
  getCachedCaption(
    scopeId: string,
    imageSha256: string,
    modelId: string,
    promptHash: string,
  ): VisionCaptionRecord | undefined {
    if (!visionTablesPresent(this.db)) return undefined;
    const row = this.get<VisionCaptionRow>(
      `SELECT * FROM vision_captions
        WHERE scope_id = ? AND image_sha256 = ? AND model_id = ? AND prompt_hash = ?`,
      [scopeId, imageSha256, modelId, promptHash],
    );
    if (!row) return undefined;
    return {
      scopeId: row.scope_id,
      imageSha256: row.image_sha256,
      modelId: row.model_id,
      promptHash: row.prompt_hash,
      captionJson: row.caption_json,
      inputTokens: Math.max(0, Number(row.input_tokens ?? 0)),
      outputTokens: Math.max(0, Number(row.output_tokens ?? 0)),
      createdAt: Number(row.created_at ?? 0),
    };
  }

  /** Stores one caption, replacing the row for the same `(scope, sha, model, prompt)`. */
  putCachedCaption(entry: VisionCaptionInput): VisionCaptionRecord {
    const scopeId = String(entry.scopeId ?? "");
    const imageSha256 = String(entry.imageSha256 ?? "");
    const modelId = String(entry.modelId ?? "");
    const promptHash = String(entry.promptHash ?? "");
    if (scopeId.length === 0) throw new TypeError("putCachedCaption: scopeId is required");
    if (imageSha256.length === 0) {
      throw new TypeError("putCachedCaption: imageSha256 is required");
    }
    if (modelId.length === 0) throw new TypeError("putCachedCaption: modelId is required");
    if (promptHash.length === 0) throw new TypeError("putCachedCaption: promptHash is required");
    const now = this.now(entry.now);
    const inputTokens = Math.max(0, Math.trunc(Number(entry.inputTokens ?? 0)));
    const outputTokens = Math.max(0, Math.trunc(Number(entry.outputTokens ?? 0)));
    ensureVisionSchema(this.db);
    this.run(
      `INSERT INTO vision_captions
         (scope_id, image_sha256, model_id, prompt_hash, caption_json, input_tokens,
          output_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, image_sha256, model_id, prompt_hash) DO UPDATE SET
         caption_json = excluded.caption_json,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         created_at = excluded.created_at`,
      [
        scopeId,
        imageSha256,
        modelId,
        promptHash,
        String(entry.captionJson ?? ""),
        inputTokens,
        outputTokens,
        now,
      ],
    );
    return {
      ...entry,
      inputTokens,
      outputTokens,
      createdAt: now,
    };
  }

  // ---- status transitions ----

  private setStatus(id: string, status: VisionImageStatus, patch: {
    derivedEvidenceId?: string | null;
    error?: string | null;
    failureCode?: string | null;
    failureClass?: VisionFailureClass | null;
    now?: number;
  } = {}): void {
    ensureVisionSchema(this.db);
    this.run(
      `UPDATE vision_images
          SET status = ?,
              derived_evidence_id = ?,
              error = ?,
              failure_code = ?,
              failure_class = ?,
              updated_at = ?
        WHERE id = ?`,
      [
        status,
        patch.derivedEvidenceId ?? null,
        patch.error ?? null,
        normalizeFailureCode(patch.failureCode),
        normalizeFailureClass(patch.failureClass),
        this.now(patch.now),
        String(id),
      ],
    );
  }

  /** Marks one image `captioned` and records the evidence row the caption became. */
  markCaptioned(id: string, derivedEvidenceId: string, now?: number): void {
    this.setStatus(id, "captioned", {
      derivedEvidenceId,
      error: null,
      failureCode: null,
      failureClass: null,
      now,
    });
  }

  /** Marks one image terminally low-signal (no model call is worth making). */
  markSkippedLowSignal(id: string, reason?: string, now?: number): void {
    this.setStatus(id, "skipped_low_signal", {
      derivedEvidenceId: null,
      error: reason ?? null,
      failureCode: null,
      failureClass: null,
      now,
    });
  }

  /** Marks one image `failed` with the error that stopped the caption pass. */
  markFailed(id: string, error: string, nowOrOptions?: number | MarkVisionFailedOptions): void {
    let failureCode: string | null = null;
    let failureClass: VisionFailureClass | null = null;
    let now: number | undefined;
    if (typeof nowOrOptions === "number") {
      now = nowOrOptions;
    } else if (nowOrOptions && typeof nowOrOptions === "object") {
      failureCode = normalizeFailureCode(nowOrOptions.failureCode);
      failureClass = normalizeFailureClass(nowOrOptions.failureClass);
      now = nowOrOptions.now;
    }
    this.setStatus(id, "failed", {
      derivedEvidenceId: null,
      error,
      failureCode,
      failureClass,
      now,
    });
  }

  // ---- coverage ----

  getScopeVisionCoverage(scopeId: string): VisionCoverageSummary {
    return readVisionCoverage(this.db, scopeId);
  }

  getDocumentVisionCounts(
    scopeId: string,
    sourceUris: string[],
  ): Map<string, VisionDocumentCounts> {
    return readVisionDocumentCounts(this.db, scopeId, sourceUris);
  }

  // ---- deletion cascade ----

  /**
   * Scrubs the vision layer for retracted evidence ids, inside the caller's
   * transaction.
   *
   * A `vision_images` row disappears when its parent evidence chunk
   * (`parent_evidence_id`) or the evidence row its caption became
   * (`derived_evidence_id`) is retracted. Two derived tables are keyed by
   * `(scope_id, image_sha256)` rather than by evidence id — `vision_blobs`
   * (backfill raster bytes) and `vision_captions` (caption cache, whose
   * `caption_json` carries real plaintext) — so both follow the same
   * counterfactual rule: they only disappear when **no** remaining
   * `vision_images` row in that scope still references the hash. That is OB-08
   * at the content level — forgetting one document never destroys a figure or a
   * caption another live document still needs — and OB-10 at the erasure level,
   * because once the last referencing document is retracted the caption text is
   * gone in the same atomic transaction.
   *
   * Returns the number of `vision_images` rows removed. A legacy database
   * without the tables returns `0` and is never created.
   */
  scrubEvidence(scopeId: string, retractedEvidenceIds: string[]): number {
    if (!visionTablesPresent(this.db)) return 0;
    const ids = [
      ...new Set(
        (Array.isArray(retractedEvidenceIds) ? retractedEvidenceIds : [])
          .map((id) => String(id ?? ""))
          .filter((id) => id.length > 0),
      ),
    ];
    if (ids.length === 0) return 0;
    let removed = 0;
    this.db.transaction(() => {
      const shas = new Set<string>();
      for (const chunk of chunked(ids, SCRUB_CHUNK)) {
        const list = placeholders(chunk.length);
        const rows = this.all<{ image_sha256: string }>(
          `SELECT image_sha256 FROM vision_images
            WHERE scope_id = ?
              AND (parent_evidence_id IN (${list}) OR derived_evidence_id IN (${list}))`,
          [scopeId, ...chunk, ...chunk],
        );
        for (const row of rows) shas.add(row.image_sha256);
        removed += this.runChanges(
          `DELETE FROM vision_images
            WHERE scope_id = ?
              AND (parent_evidence_id IN (${list}) OR derived_evidence_id IN (${list}))`,
          [scopeId, ...chunk, ...chunk],
        );
      }
      for (const sha of shas) {
        // The blob and the caption cache are both content-addressed over the
        // same scope (`PRIMARY KEY (scope_id, image_sha256, …)`), so they follow
        // the identical rule: they survive while ANY remaining `vision_images`
        // row in this scope still references the hash — forgetting document A
        // keeps the cached caption for document B — and both are scrubbed in
        // this same transaction once the last reference is gone (OB-10: zero
        // caption plaintext may outlive an erasure request).
        const orphaned = `NOT EXISTS (
                SELECT 1 FROM vision_images WHERE scope_id = ? AND image_sha256 = ?
              )`;
        this.runChanges(
          `DELETE FROM vision_blobs
            WHERE scope_id = ? AND image_sha256 = ? AND ${orphaned}`,
          [scopeId, sha, scopeId, sha],
        );
        this.runChanges(
          `DELETE FROM vision_captions
            WHERE scope_id = ? AND image_sha256 = ? AND ${orphaned}`,
          [scopeId, sha, scopeId, sha],
        );
      }
    });
    return removed;
  }
}
