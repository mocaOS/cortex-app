/**
 * P / P1–P2 correctness oracle: differential read-cache tests against an
 * independent uncached SQL reference.
 *
 * The tests below intentionally exercise two different failure classes:
 *
 *  1. **Correctness (red proof on v2.1.1).** A memo keyed on row counts and
 *     `MAX(enriched_at)` can keep serving stale coverage after a same-count
 *     update (hash flip, expiry, source URI change, scope move, external
 *     commit). Every mutation is followed by a comparison to a reference
 *     implementation computed with plain uncached SQL over the same database.
 *  2. **Read cost (red proof on v2.1.1).** Once a scope is warm, document,
 *     graph-core and multi-scope document reads must perform **zero**
 *     `GROUP BY doc_key` scans and **zero** whole-table count/watermark scans on
 *     `evidence` / `enrichment_state` / `vectors` / `vision_images`.
 *
 * The reference SQL below is deliberately self-contained (it shares no helper
 * with `graph-queries.ts` / `multi-scope-queries.ts`) so a shared regression
 * cannot make both the implementation and the oracle wrong in the same way.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type EvidenceRecord,
  type GraphCoreResult,
  type PrincipalKeypair,
  type ScopeDocumentSummary,
  type ScopeDocumentsCoverage,
  type ScopeDocumentsOptions,
  type ScopeDocumentsResult,
  type Statement,
  bindParams,
} from "../src/index.ts";
import { listScopeDocuments, queryGraphCore } from "../src/graph-queries.ts";
import { listScopeDocumentsAcrossScopes } from "../src/multi-scope-queries.ts";
import { ensureVisionSchema } from "../src/vision-store.ts";

const FROZEN_NOW = 1_800_000_000_000;
const SCOPE_A = "scope:oracle-a";
const SCOPE_B = "scope:oracle-b";

const ENGINES: CortexEngine[] = [];
const DIRS: string[] = [];

afterEach(() => {
  for (const engine of ENGINES.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEngine(options: { dbPath?: string } = {}): {
  engine: CortexEngine;
  signer: PrincipalKeypair;
} {
  const engine = new CortexEngine({
    now: () => FROZEN_NOW,
    ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
  });
  ENGINES.push(engine);
  const signer = generateKeypair("human:coverage-cache-oracle", "human");
  engine.registerPrincipal(signer);
  return { engine, signer };
}

function createScope(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string): void {
  engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, signer);
}

function docContent(label: string, chunkIndex: number): string {
  return [
    `${label} oracle research note ${chunkIndex}.`,
    `The ${label} programme documents acquisitions, exhibitions and collector guides.`,
    `Every decision carries an explicit rationale and a deterministic marker ${label}-${chunkIndex}.`,
  ].join(" ");
}

interface SeedDocOptions {
  sourceClass?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  recordedAt?: number;
}

async function seedDoc(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  chunkCount = 1,
  label = sourceUri,
  options: SeedDocOptions = {},
): Promise<EvidenceRecord[]> {
  const batch = await engine.recordEvidenceBatch(
    Array.from({ length: chunkCount }, (_, index) => ({
      scopeId,
      content: docContent(label, index),
      sourceUri,
      sourceClass: options.sourceClass ?? "upload",
      assertedBy: signer.principalId,
      ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
      metadata: {
        title: options.title ?? `${label} title`,
        format: "md",
        ...(options.metadata ?? {}),
      },
    })),
    signer,
  );
  return batch.records;
}

function markEnriched(
  engine: CortexEngine,
  scopeId: string,
  records: readonly EvidenceRecord[],
  options: { modelId?: string; now?: number; contentHashOverride?: string } = {},
): void {
  for (const record of records) {
    engine.enrichmentStore.markEvidenceEnriched({
      evidenceId: record.id,
      scopeId,
      contentHash: options.contentHashOverride ?? record.contentHash,
      modelId: options.modelId ?? "mock/oracle-model",
      entitiesExtracted: 1,
      relationsExtracted: 1,
      beliefsExtracted: 1,
      now: options.now ?? FROZEN_NOW,
    });
  }
}

function markSkipped(engine: CortexEngine, scopeId: string, records: readonly EvidenceRecord[]): void {
  for (const record of records) {
    engine.enrichmentStore.markEvidenceSkippedLowSignal({
      evidenceId: record.id,
      scopeId,
      contentHash: record.contentHash,
      now: FROZEN_NOW,
    });
  }
}

function makeDense(engine: CortexEngine, evidenceId: string, embedderId = "bge-m3@1024"): void {
  engine.db
    .prepare("UPDATE vectors SET embedder_id = ? WHERE owner_id = ? AND owner_type = 'evidence'")
    .run(embedderId, evidenceId);
}

// ---------------------------------------------------------------------------
// Query instrumentation
// ---------------------------------------------------------------------------

interface QueryCounters {
  sqls: string[];
  groupedScans: number;
  corpusScans: number;
  execWrites: number;
  ddlExecs: number;
  execs: string[];
}

function freshCounters(): QueryCounters {
  return { sqls: [], groupedScans: 0, corpusScans: 0, execWrites: 0, ddlExecs: 0, execs: [] };
}

/** Any pass that regroups the scope's documents by canonical doc key. */
function isGroupedScanSql(sql: string): boolean {
  return /\bGROUP\s+BY\s+doc_key\b/i.test(sql);
}

/**
 * Whole-table count / watermark scans over the four corpus tables behind the
 * document projection. Matches v2.1.1's `coverageWatermark` scalar subqueries
 * (`COUNT(*)` / `MAX(seq|enriched_at|updated_at)`) and the grouped CTE's own
 * aggregate over `evidence`, but not indexed primary-key seeks such as
 * `WHERE id = ?` or `scope_change_epochs` lookups.
 */
function isCorpusScanSql(sql: string): boolean {
  const normalized = sql.replace(/\s+/gu, " ");
  if (
    /\bCOUNT\s*\(\s*\*\s*\)[^;]*?\bFROM\s+(evidence|enrichment_state|vectors|vision_images)\b/iu.test(
      normalized,
    )
  ) {
    return true;
  }
  if (
    /\bMAX\s*\(\s*(?:seq|enriched_at|updated_at)\s*\)[^;]*?\bFROM\s+(evidence|enrichment_state|vision_images)\b/iu.test(
      normalized,
    )
  ) {
    return true;
  }
  return false;
}

function isDdlSql(sql: string): boolean {
  return /\b(CREATE|ALTER|DROP)\b/iu.test(sql);
}

function isExecWriteSql(sql: string): boolean {
  return /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql);
}

interface TracedDatabase {
  handle: DatabaseHandle;
  reset(): void;
  counts(): QueryCounters;
}

function tracedDatabase(db: DatabaseHandle): TracedDatabase {
  let counters = freshCounters();
  const handle: DatabaseHandle = {
    driver: db.driver,
    path: db.path,
    exec: (sql) => {
      counters.execs.push(sql);
      if (isDdlSql(sql)) counters.ddlExecs += 1;
      if (isExecWriteSql(sql)) counters.execWrites += 1;
      db.exec(sql);
    },
    prepare: (sql): Statement => {
      counters.sqls.push(sql);
      if (isGroupedScanSql(sql)) counters.groupedScans += 1;
      if (isCorpusScanSql(sql)) counters.corpusScans += 1;
      return db.prepare(sql);
    },
    transaction: (fn) => db.transaction(fn),
    close: () => db.close(),
  };
  return {
    handle,
    reset() {
      counters = freshCounters();
    },
    counts() {
      return {
        sqls: [...counters.sqls],
        groupedScans: counters.groupedScans,
        corpusScans: counters.corpusScans,
        execWrites: counters.execWrites,
        ddlExecs: counters.ddlExecs,
        execs: [...counters.execs],
      };
    },
  };
}

function expectWarmZeroScans(traced: TracedDatabase, label: string): void {
  const counts = traced.counts();
  expect(
    counts.groupedScans,
    `${label}: warm call scanned GROUP BY doc_key (${counts.groupedScans})\n${counts.sqls.join("\n---\n")}`,
  ).toBe(0);
  expect(
    counts.corpusScans,
    `${label}: warm call scanned corpus counts (${counts.corpusScans})\n${counts.sqls.join("\n---\n")}`,
  ).toBe(0);
}

// ---------------------------------------------------------------------------
// Independent uncached SQL reference
// ---------------------------------------------------------------------------

interface SchemaInfo {
  hasVectors: boolean;
  hasEnrichmentState: boolean;
  hasEnrichmentStatus: boolean;
  hasVisionImages: boolean;
  hasVisionTables: boolean;
}

function sqlGet<T>(db: DatabaseHandle, sql: string, params: unknown[] = []): T | undefined {
  return db.prepare(sql).get<T>(...bindParams(params));
}

function sqlAll<T>(db: DatabaseHandle, sql: string, params: unknown[] = []): T[] {
  return db.prepare(sql).all<T>(...bindParams(params));
}

function refTableExists(db: DatabaseHandle, table: string): boolean {
  try {
    return Boolean(
      sqlGet<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [table],
      ),
    );
  } catch {
    return false;
  }
}

function refTableHasColumn(db: DatabaseHandle, table: string, column: string): boolean {
  try {
    if (!refTableExists(db, table)) return false;
    return sqlAll<{ name: string }>(db, `PRAGMA table_info(${table})`).some(
      (row) => row.name === column,
    );
  } catch {
    return false;
  }
}

function refSchema(db: DatabaseHandle): SchemaInfo {
  const hasVectors = refTableExists(db, "vectors");
  const hasEnrichmentState = refTableExists(db, "enrichment_state");
  const hasEnrichmentStatus =
    hasEnrichmentState && refTableHasColumn(db, "enrichment_state", "status");
  const hasVisionImages = refTableExists(db, "vision_images");
  const hasVisionTables =
    hasVisionImages && refTableExists(db, "vision_blobs") && refTableExists(db, "vision_captions");
  return {
    hasVectors,
    hasEnrichmentState,
    hasEnrichmentStatus,
    hasVisionImages,
    hasVisionTables,
  };
}

function refDensePredicate(alias: string): string {
  return `${alias}embedder_id NOT LIKE 'cortex-ngram-hash%' AND ${alias}embedder_id NOT LIKE 'hash%'`;
}

function refDocKeyExpr(alias = "e"): string {
  return `CASE
    WHEN ${alias}.source_uri LIKE 'vision://%'
         AND json_valid(${alias}.metadata_json)
         AND NULLIF(json_extract(${alias}.metadata_json, '$.parentSourceUri'), '') IS NOT NULL
      THEN json_extract(${alias}.metadata_json, '$.parentSourceUri')
    WHEN ${alias}.source_uri LIKE 'vision://%'
         AND instr(${alias}.source_uri, '#') > 10
      THEN substr(${alias}.source_uri, 10, instr(${alias}.source_uri, '#') - 10)
    ELSE COALESCE(NULLIF(${alias}.source_uri, ''), 'evidence://' || ${alias}.id)
  END`;
}

function refGroupedCte(schema: SchemaInfo): string {
  const vectorJoin = schema.hasVectors
    ? `LEFT JOIN vectors v
         ON v.owner_id = e.id AND v.owner_type = 'evidence'
        AND ${refDensePredicate("v.")}`
    : "";
  const enrichmentJoin = schema.hasEnrichmentState
    ? `LEFT JOIN enrichment_state s
         ON s.evidence_id = e.id AND s.content_hash = e.content_hash`
    : "";
  const embeddedChunks = schema.hasVectors
    ? "SUM(CASE WHEN v.owner_id IS NOT NULL THEN 1 ELSE 0 END)"
    : "0";
  const enrichedChunks = schema.hasEnrichmentState
    ? schema.hasEnrichmentStatus
      ? "SUM(CASE WHEN s.evidence_id IS NOT NULL AND COALESCE(s.status, 'enriched') = 'enriched' THEN 1 ELSE 0 END)"
      : "SUM(CASE WHEN s.evidence_id IS NOT NULL THEN 1 ELSE 0 END)"
    : "0";
  const skippedLowSignalChunks =
    schema.hasEnrichmentState && schema.hasEnrichmentStatus
      ? "SUM(CASE WHEN s.evidence_id IS NOT NULL AND s.status = 'skipped_low_signal' THEN 1 ELSE 0 END)"
      : "0";
  const lastEnrichedAt = schema.hasEnrichmentState
    ? schema.hasEnrichmentStatus
      ? "MAX(CASE WHEN COALESCE(s.status, 'enriched') = 'enriched' THEN s.enriched_at END)"
      : "MAX(s.enriched_at)"
    : "NULL";
  const enrichmentModel = schema.hasEnrichmentState
    ? `SUBSTR(MAX(CASE WHEN ${
        schema.hasEnrichmentStatus
          ? "s.evidence_id IS NOT NULL AND COALESCE(s.status, 'enriched') = 'enriched'"
          : "s.evidence_id IS NOT NULL"
      } THEN printf('%020d|', s.enriched_at) || s.model_id END), 22)`
    : "NULL";
  const chunkBytes = `CASE
    WHEN e.content IS NOT NULL THEN LENGTH(CAST(e.content AS BLOB))
    WHEN json_valid(e.metadata_json)
      THEN COALESCE(CAST(json_extract(e.metadata_json, '$.contentBytes') AS INTEGER), 0)
    ELSE 0
  END`;
  const parentRow = "(e.source_uri IS NULL OR e.source_uri NOT LIKE 'vision://%')";
  return `SELECT ${refDocKeyExpr("e")} AS doc_key,
                 COUNT(*) AS chunk_count,
                 COALESCE(SUM(CASE WHEN ${parentRow} THEN ${chunkBytes} END),
                           SUM(${chunkBytes}), 0) AS total_bytes,
                 MAX(e.recorded_at) AS recorded_at,
                 COALESCE(
                   MAX(CASE WHEN ${parentRow} THEN e.source_class END),
                   MAX(CASE WHEN COALESCE(e.source_class, '') <> 'vision_caption' THEN e.source_class END),
                   MAX(e.source_class)
                 ) AS source_class,
                 COALESCE(
                   MAX(CASE WHEN ${parentRow} THEN e.metadata_json END),
                   MAX(e.metadata_json)
                 ) AS metadata_json,
                 COALESCE(
                   MIN(CASE WHEN ${parentRow}
                            THEN COALESCE(NULLIF(e.source_uri, ''), 'evidence://' || e.id) END),
                   MIN(${refDocKeyExpr("e")})
                 ) AS source_uri,
                 ${embeddedChunks} AS embedded_chunks,
                 ${enrichedChunks} AS enriched_chunks,
                 ${skippedLowSignalChunks} AS skipped_low_signal_chunks,
                 ${lastEnrichedAt} AS last_enriched_at,
                 ${enrichmentModel} AS enrichment_model
          FROM evidence e
          ${vectorJoin}
          ${enrichmentJoin}
          WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
          GROUP BY doc_key`;
}

const REF_GENERIC_SOURCE_CLASSES = new Set([
  "",
  "api",
  "upload",
  "manual",
  "note",
  "transcript",
  "ingest",
]);

function refSourceTypeCaseSql(): string {
  const uri = "LOWER(COALESCE(doc_key, source_uri, ''))";
  const sourceTypeClass = "LOWER(TRIM(COALESCE(source_class, '')))";
  const genericSql = [...REF_GENERIC_SOURCE_CLASSES].map((value) => `'${value}'`).join(", ");
  return `CASE
    WHEN ${uri} LIKE 'gitlab://%' OR ${sourceTypeClass} = 'gitlab' THEN 'gitlab'
    WHEN ${uri} LIKE 'gitea://%' OR ${sourceTypeClass} = 'gitea' THEN 'gitea'
    WHEN ${uri} LIKE 'github://%' OR ${sourceTypeClass} = 'github' THEN 'github'
    WHEN ${uri} LIKE 'paperless://%' OR ${sourceTypeClass} = 'paperless-ngx' THEN 'paperless-ngx'
    WHEN ${uri} LIKE 'upload://%' OR ${uri} LIKE 'file://%' OR ${uri} LIKE 'dir://%'
      OR ${sourceTypeClass} = 'bulk_upload' THEN 'upload'
    WHEN ${sourceTypeClass} IN (${genericSql}) THEN 'api'
    ELSE ${sourceTypeClass}
  END`;
}

function refEnrichmentFilterSql(filter: string | undefined): string | undefined {
  const normalized = typeof filter === "string" ? filter.trim().toLowerCase() : "";
  const terminal = "(enriched_chunks + skipped_low_signal_chunks)";
  switch (normalized) {
    case "":
    case "all":
    case "any":
      return undefined;
    case "skipped_low_signal":
      return "(chunk_count > 0 AND enriched_chunks = 0 AND skipped_low_signal_chunks >= chunk_count)";
    case "tier_d":
    case "tier-d":
    case "tierd":
    case "enriched":
      return `(chunk_count > 0 AND enriched_chunks > 0 AND ${terminal} >= chunk_count)`;
    case "unenriched":
    case "gaps":
      return `(${terminal} < chunk_count)`;
    case "partial":
      return `(enriched_chunks > 0 AND ${terminal} < chunk_count)`;
    case "embedded":
      return `(enriched_chunks = 0 AND ${terminal} < chunk_count AND embedded_chunks >= chunk_count AND chunk_count > 0)`;
    case "basic":
      return `(enriched_chunks = 0 AND ${terminal} < chunk_count AND embedded_chunks < chunk_count)`;
    default:
      return undefined;
  }
}

function refParseMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* malformed metadata is ignored */
  }
  return {};
}

function refFilenameFromSource(sourceUri: string): string {
  const stripped = sourceUri.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const segments = stripped.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  if (last && last.length > 0) return last;
  return sourceUri.length > 0 ? sourceUri : "untitled";
}

function refExtensionOf(filename: string): string {
  const base = filename.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1);
}

function refInferSourceType(sourceUri: string, sourceClass: string): string {
  const uri = sourceUri.toLowerCase();
  const sourceTypeClass = sourceClass.trim().toLowerCase();
  if (uri.startsWith("gitlab://") || sourceTypeClass === "gitlab") return "gitlab";
  if (uri.startsWith("gitea://") || sourceTypeClass === "gitea") return "gitea";
  if (uri.startsWith("github://") || sourceTypeClass === "github") return "github";
  if (uri.startsWith("paperless://") || sourceTypeClass === "paperless-ngx") return "paperless-ngx";
  if (
    uri.startsWith("upload://") ||
    uri.startsWith("file://") ||
    uri.startsWith("dir://") ||
    sourceTypeClass === "bulk_upload"
  ) {
    return "upload";
  }
  if (REF_GENERIC_SOURCE_CLASSES.has(sourceTypeClass)) return "api";
  return sourceTypeClass;
}

function refEnrichmentStatusOf(
  chunkCount: number,
  embeddedChunks: number,
  enrichedChunks: number,
  skippedLowSignalChunks: number,
): ScopeDocumentSummary["enrichmentStatus"] {
  const terminal = enrichedChunks + skippedLowSignalChunks;
  if (chunkCount > 0 && enrichedChunks === 0 && skippedLowSignalChunks >= chunkCount) {
    return "skipped_low_signal";
  }
  if (chunkCount > 0 && enrichedChunks > 0 && terminal >= chunkCount) return "tier_d";
  if (enrichedChunks > 0 && terminal < chunkCount) return "partial";
  if (
    enrichedChunks === 0 &&
    terminal < chunkCount &&
    chunkCount > 0 &&
    embeddedChunks >= chunkCount
  ) {
    return "embedded";
  }
  return "basic";
}

function refClampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const numeric =
    typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, numeric));
}

interface RefDocumentRow {
  doc_key: string;
  chunk_count: number;
  total_bytes: number | null;
  recorded_at: number;
  source_class: string | null;
  metadata_json: string | null;
  source_uri: string | null;
  embedded_chunks: number | null;
  enriched_chunks: number | null;
  skipped_low_signal_chunks: number | null;
  last_enriched_at: number | null;
  enrichment_model: string | null;
}

function refVisionCoverage(
  db: DatabaseHandle,
  scopeId: string,
  schema: SchemaInfo,
): NonNullable<ScopeDocumentsCoverage["vision"]> {
  const hasFailureCols = refTableHasColumn(db, "vision_images", "failure_class");
  const zero = {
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
  if (!schema.hasVisionTables) return zero;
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
    row = sqlGet(
      db,
      `SELECT COUNT(DISTINCT parent_source_uri) AS documents,
              COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status = 'captioned' THEN 1 ELSE 0 END), 0) AS captioned,
              COALESCE(SUM(CASE WHEN status = 'skipped_low_signal' THEN 1 ELSE 0 END), 0) AS skipped,
              COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
              ${
                hasFailureCols
                  ? `COALESCE(SUM(CASE WHEN status = 'failed' AND failure_class = 'permanent'
                                  THEN 1 ELSE 0 END), 0)`
                  : "0"
              } AS failed_permanent,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
         FROM vision_images
        WHERE scope_id = ?`,
      [scopeId],
    );
  } catch {
    return zero;
  }
  if (!row) return zero;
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
    visionComplete: imagesTotal > 0 && imagesCaptioned + imagesSkippedLowSignal >= imagesTotal,
    visionSettled: imagesTotal > 0 && imagesPending === 0 && imagesFailedRetryable === 0,
  };
}

function refCoverage(db: DatabaseHandle, scopeId: string, schema: SchemaInfo): ScopeDocumentsCoverage {
  const grouped = refGroupedCte(schema);
  let row:
    | {
        total_documents: number | null;
        tier_d_documents: number | null;
        partial_documents: number | null;
        embedded_documents: number | null;
        basic_documents: number | null;
        skipped_low_signal_documents: number | null;
        total_chunks: number | null;
        embedded_chunks: number | null;
        enriched_chunks: number | null;
        skipped_low_signal_chunks: number | null;
        unenriched_documents: number | null;
      }
    | undefined;
  try {
    row = sqlGet(
      db,
      `WITH docs AS (${grouped})
       SELECT COUNT(*) AS total_documents,
              COALESCE(SUM(CASE WHEN chunk_count > 0 AND enriched_chunks > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) >= chunk_count
                                THEN 1 ELSE 0 END), 0) AS tier_d_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                THEN 1 ELSE 0 END), 0) AS partial_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks = 0 AND chunk_count > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                  AND embedded_chunks >= chunk_count
                                THEN 1 ELSE 0 END), 0) AS embedded_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks = 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                  AND embedded_chunks < chunk_count
                                THEN 1 ELSE 0 END), 0) AS basic_documents,
              COALESCE(SUM(CASE WHEN chunk_count > 0 AND enriched_chunks = 0
                                  AND skipped_low_signal_chunks >= chunk_count
                                THEN 1 ELSE 0 END), 0) AS skipped_low_signal_documents,
              COALESCE(SUM(chunk_count), 0) AS total_chunks,
              COALESCE(SUM(embedded_chunks), 0) AS embedded_chunks,
              COALESCE(SUM(enriched_chunks), 0) AS enriched_chunks,
              COALESCE(SUM(skipped_low_signal_chunks), 0) AS skipped_low_signal_chunks,
              COALESCE(SUM(CASE WHEN (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                THEN 1 ELSE 0 END), 0) AS unenriched_documents
       FROM docs`,
      [scopeId],
    );
  } catch {
    row = undefined;
  }
  if (!row) {
    return {
      totalDocuments: 0,
      tierDDocuments: 0,
      partialDocuments: 0,
      embeddedDocuments: 0,
      basicDocuments: 0,
      skippedLowSignalDocuments: 0,
      unenrichedDocuments: 0,
      totalChunks: 0,
      embeddedChunks: 0,
      enrichedChunks: 0,
      skippedLowSignalChunks: 0,
      unenrichedChunks: 0,
      graphComplete: false,
    };
  }
  const totalDocuments = Number(row.total_documents ?? 0);
  const totalChunks = Number(row.total_chunks ?? 0);
  const enrichedChunks = Number(row.enriched_chunks ?? 0);
  const skippedLowSignalChunks = Number(row.skipped_low_signal_chunks ?? 0);
  const terminalChunks = enrichedChunks + skippedLowSignalChunks;
  const coverage: ScopeDocumentsCoverage = {
    totalDocuments,
    tierDDocuments: Number(row.tier_d_documents ?? 0),
    partialDocuments: Number(row.partial_documents ?? 0),
    embeddedDocuments: Number(row.embedded_documents ?? 0),
    basicDocuments: Number(row.basic_documents ?? 0),
    skippedLowSignalDocuments: Number(row.skipped_low_signal_documents ?? 0),
    unenrichedDocuments: Math.max(0, Number(row.unenriched_documents ?? 0)),
    totalChunks,
    embeddedChunks: Number(row.embedded_chunks ?? 0),
    enrichedChunks,
    skippedLowSignalChunks,
    unenrichedChunks: Math.max(0, totalChunks - terminalChunks),
    graphComplete: totalChunks > 0 && terminalChunks >= totalChunks,
  };
  if (schema.hasVisionImages) coverage.vision = refVisionCoverage(db, scopeId, schema);
  return coverage;
}

function refListDocuments(
  db: DatabaseHandle,
  scopeId: string,
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const schema = refSchema(db);
  const limit = refClampInt(options.limit, 50, 1, 200);
  const offset = refClampInt(options.offset, 0, 0, 1_000_000_000);
  const query = typeof options.query === "string" ? options.query.trim() : "";
  const rawSourceType =
    typeof options.sourceType === "string" ? options.sourceType.trim().toLowerCase() : "";
  const sourceType =
    rawSourceType.length > 0 && rawSourceType !== "all" && rawSourceType !== "*"
      ? rawSourceType
      : undefined;
  const filters: string[] = [];
  const filterParams: unknown[] = [];
  if (query.length > 0) {
    const pattern = `%${query.toLowerCase().replace(/[\\%_]/gu, "\\$&")}%`;
    filters.push(
      `(LOWER(doc_key) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(metadata_json, '')) LIKE ? ESCAPE '\\')`,
    );
    filterParams.push(pattern, pattern);
  }
  if (sourceType) {
    filters.push(`(${refSourceTypeCaseSql()} = ?)`);
    filterParams.push(sourceType);
  }
  const enrichmentFilter = refEnrichmentFilterSql(options.enrichment);
  if (enrichmentFilter) filters.push(enrichmentFilter);
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  const grouped = refGroupedCte(schema);

  const rows = sqlAll<RefDocumentRow>(
    db,
    `WITH docs AS (${grouped})
     SELECT doc_key, chunk_count, total_bytes, recorded_at, source_class, metadata_json, source_uri,
            embedded_chunks, enriched_chunks, skipped_low_signal_chunks,
            last_enriched_at, enrichment_model
     FROM docs
     ${where}
     ORDER BY recorded_at DESC, doc_key ASC
     LIMIT ? OFFSET ?`,
    [scopeId, ...filterParams, limit, offset],
  );
  const total =
    sqlGet<{ total: number | null }>(
      db,
      `WITH docs AS (${grouped}) SELECT COUNT(*) AS total FROM docs ${where}`,
      [scopeId, ...filterParams],
    )?.total ?? 0;

  const documents = rows.map((row): ScopeDocumentSummary => {
    const metadata = refParseMetadata(row.metadata_json);
    const sourceUri = row.doc_key;
    const filename = refFilenameFromSource(
      row.source_uri && row.source_uri.length > 0 ? row.source_uri : sourceUri,
    );
    const metaTitle = typeof metadata.title === "string" ? metadata.title.trim() : "";
    const title = metaTitle.length > 0 ? metaTitle : filename;
    const metaFormat = typeof metadata.format === "string" ? metadata.format.trim().toLowerCase() : "";
    const format = metaFormat.length > 0 ? metaFormat : refExtensionOf(filename) || "unknown";
    const byteLength =
      typeof metadata.byteLength === "number" &&
      Number.isFinite(metadata.byteLength) &&
      metadata.byteLength >= 0
        ? Math.trunc(metadata.byteLength)
        : 0;
    const totalBytes = byteLength > 0 ? byteLength : Math.max(0, row.total_bytes ?? 0);
    const chunkCount = row.chunk_count;
    const embeddedChunks = Math.max(0, Number(row.embedded_chunks ?? 0));
    const enrichedChunks = Math.max(0, Number(row.enriched_chunks ?? 0));
    const skippedLowSignalChunks = Math.max(0, Number(row.skipped_low_signal_chunks ?? 0));
    const lastEnrichedAt =
      typeof row.last_enriched_at === "number" && Number.isFinite(row.last_enriched_at)
        ? row.last_enriched_at
        : undefined;
    const enrichmentModel =
      typeof row.enrichment_model === "string" && row.enrichment_model.trim().length > 0
        ? row.enrichment_model
        : undefined;
    return {
      sourceUri,
      filename,
      title,
      sourceType: refInferSourceType(sourceUri, row.source_class ?? ""),
      format,
      chunkCount,
      totalBytes,
      recordedAt: row.recorded_at,
      embeddedChunks,
      enrichedChunks,
      skippedLowSignalChunks,
      enrichmentStatus: refEnrichmentStatusOf(
        chunkCount,
        embeddedChunks,
        enrichedChunks,
        skippedLowSignalChunks,
      ),
      ...(lastEnrichedAt !== undefined ? { lastEnrichedAt } : {}),
      ...(enrichmentModel !== undefined ? { enrichmentModel } : {}),
    };
  });

  if (schema.hasVisionTables && documents.length > 0) {
    const uris = [...new Set(documents.map((doc) => doc.sourceUri))];
    if (uris.length > 0) {
      const placeholders = new Array(uris.length).fill("?").join(", ");
      const hasFailureCols = refTableHasColumn(db, "vision_images", "failure_class");
      const visionRows = sqlAll<{
        parent_source_uri: string;
        total: number | null;
        captioned: number | null;
        skipped: number | null;
        failed: number | null;
        failed_permanent: number | null;
      }>(
        db,
        `SELECT parent_source_uri,
                COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'captioned' THEN 1 ELSE 0 END), 0) AS captioned,
                COALESCE(SUM(CASE WHEN status = 'skipped_low_signal' THEN 1 ELSE 0 END), 0) AS skipped,
                COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
                ${
                  hasFailureCols
                    ? `COALESCE(SUM(CASE WHEN status = 'failed' AND failure_class = 'permanent'
                                    THEN 1 ELSE 0 END), 0)`
                    : "0"
                } AS failed_permanent
           FROM vision_images
          WHERE scope_id = ? AND parent_source_uri IN (${placeholders})
          GROUP BY parent_source_uri`,
        [scopeId, ...uris],
      );
      const counts = new Map<
        string,
        {
          imagesTotal: number;
          imagesCaptioned: number;
          imagesSkippedLowSignal: number;
          imagesFailed: number;
          imagesFailedRetryable: number;
          imagesFailedPermanent: number;
        }
      >();
      for (const row of visionRows) {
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
      for (const doc of documents) {
        const entry = counts.get(doc.sourceUri);
        if (entry) doc.vision = entry;
      }
    }
  }

  return {
    scopeId,
    total,
    offset,
    limit,
    documents,
    coverage: refCoverage(db, scopeId, schema),
  };
}

function refEmptyCoverage(): ScopeDocumentsCoverage {
  return {
    totalDocuments: 0,
    tierDDocuments: 0,
    partialDocuments: 0,
    embeddedDocuments: 0,
    basicDocuments: 0,
    skippedLowSignalDocuments: 0,
    unenrichedDocuments: 0,
    totalChunks: 0,
    embeddedChunks: 0,
    enrichedChunks: 0,
    skippedLowSignalChunks: 0,
    unenrichedChunks: 0,
    graphComplete: false,
  };
}

function refAddCoverage(total: ScopeDocumentsCoverage, coverage: ScopeDocumentsCoverage): void {
  total.totalDocuments += coverage.totalDocuments;
  total.tierDDocuments += coverage.tierDDocuments;
  total.partialDocuments += coverage.partialDocuments;
  total.embeddedDocuments += coverage.embeddedDocuments;
  total.basicDocuments += coverage.basicDocuments;
  total.skippedLowSignalDocuments += coverage.skippedLowSignalDocuments;
  total.unenrichedDocuments += coverage.unenrichedDocuments;
  total.totalChunks += coverage.totalChunks;
  total.embeddedChunks += coverage.embeddedChunks;
  total.enrichedChunks += coverage.enrichedChunks;
  total.skippedLowSignalChunks += coverage.skippedLowSignalChunks;
  total.unenrichedChunks += coverage.unenrichedChunks;
  if (coverage.vision) {
    if (!total.vision) {
      total.vision = {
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
    const vision = total.vision;
    const part = coverage.vision;
    vision.documentsWithImages += part.documentsWithImages;
    vision.imagesTotal += part.imagesTotal;
    vision.imagesCaptioned += part.imagesCaptioned;
    vision.imagesSkippedLowSignal += part.imagesSkippedLowSignal;
    vision.imagesFailed += part.imagesFailed;
    vision.imagesFailedRetryable =
      (vision.imagesFailedRetryable ?? 0) + (part.imagesFailedRetryable ?? 0);
    vision.imagesFailedPermanent =
      (vision.imagesFailedPermanent ?? 0) + (part.imagesFailedPermanent ?? 0);
    vision.imagesPending += part.imagesPending;
  }
}

function refListAcrossScopes(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const seen = new Set<string>();
  const scopes: string[] = [];
  for (const scopeId of scopeIds) {
    if (seen.has(scopeId)) continue;
    seen.add(scopeId);
    scopes.push(scopeId);
  }
  const limit = refClampInt(options.limit, 50, 1, 200);
  const offset = refClampInt(options.offset, 0, 0, 1_000_000_000);
  if (scopes.length === 0) {
    return {
      scopeId: "*",
      scopesQueried: [],
      total: 0,
      limit,
      offset,
      documents: [],
      coverage: refEmptyCoverage(),
    };
  }
  const stampAll = (documents: readonly ScopeDocumentSummary[], scopeId: string) =>
    documents.map((document) => ({ ...document, scopeId }));
  if (scopes.length === 1) {
    const scopeId = scopes[0] as string;
    const result = refListDocuments(db, scopeId, { ...options, limit, offset });
    return {
      scopeId: "*",
      scopesQueried: [scopeId],
      total: result.total,
      limit,
      offset,
      documents: stampAll(result.documents, scopeId),
      coverage: result.coverage,
    };
  }
  const needed = offset + limit;
  const merged: Array<ScopeDocumentSummary & { scopeId: string }> = [];
  const coverage = refEmptyCoverage();
  let total = 0;
  for (const scopeId of scopes) {
    let collected = 0;
    let pageOffset = 0;
    let scopeTarget = needed;
    let firstPage = true;
    while (collected < scopeTarget) {
      const pageSize = Math.min(200, scopeTarget - collected);
      const page = refListDocuments(db, scopeId, {
        ...options,
        limit: pageSize,
        offset: pageOffset,
      });
      if (firstPage) {
        total += page.total;
        refAddCoverage(coverage, page.coverage);
        scopeTarget = Math.min(needed, page.total);
        firstPage = false;
      }
      if (page.documents.length === 0) break;
      merged.push(...stampAll(page.documents, scopeId));
      collected += page.documents.length;
      pageOffset += page.documents.length;
      if (page.documents.length < pageSize) break;
      if (pageOffset >= page.total) break;
    }
  }
  coverage.graphComplete = coverage.totalChunks > 0 && coverage.unenrichedChunks === 0;
  if (coverage.vision) {
    const vision = coverage.vision;
    vision.visionComplete =
      vision.imagesTotal > 0 &&
      vision.imagesCaptioned + vision.imagesSkippedLowSignal >= vision.imagesTotal;
    vision.visionSettled =
      vision.imagesTotal > 0 &&
      vision.imagesPending === 0 &&
      vision.imagesFailedRetryable === 0;
  }
  merged.sort((a, b) => {
    if (a.recordedAt !== b.recordedAt) return b.recordedAt - a.recordedAt;
    const scopeOrder = a.scopeId.localeCompare(b.scopeId);
    if (scopeOrder !== 0) return scopeOrder;
    return a.sourceUri.localeCompare(b.sourceUri);
  });
  const documents = merged.slice(offset, offset + limit);
  return {
    scopeId: "*",
    scopesQueried: [...scopes],
    total,
    limit,
    offset,
    documents,
    coverage,
  };
}

function refGraphStats(db: DatabaseHandle, scopeId: string) {
  const coverage = refCoverage(db, scopeId, refSchema(db));
  const count = (sql: string, params: unknown[]): number => {
    try {
      return Number(sqlGet<{ n: number | null }>(db, sql, params)?.n ?? 0);
    } catch {
      return 0;
    }
  };
  const beliefs = count("SELECT COUNT(*) AS n FROM beliefs WHERE scope_id = ?", [scopeId]);
  const entities = count("SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?", [scopeId]);
  const relations = count("SELECT COUNT(*) AS n FROM relations WHERE scope_id = ?", [scopeId]);
  const connectedEntities = count(
    `SELECT COUNT(*) AS n FROM (
       SELECT from_entity_id AS id FROM relations WHERE scope_id = ?
       UNION
       SELECT to_entity_id AS id FROM relations WHERE scope_id = ?
     ) r
     WHERE EXISTS (SELECT 1 FROM entities e WHERE e.id = r.id AND e.scope_id = ?)`,
    [scopeId, scopeId, scopeId],
  );
  return {
    documents: coverage.totalDocuments,
    evidence: coverage.totalChunks,
    beliefs,
    entities,
    relations,
    connectedEntities,
    embeddedEvidence: coverage.embeddedChunks,
    enrichedEvidence: coverage.enrichedChunks,
    skippedLowSignalEvidence: coverage.skippedLowSignalChunks,
    unenrichedEvidence: coverage.unenrichedChunks,
    enrichedDocuments: coverage.tierDDocuments,
    unenrichedDocuments: coverage.unenrichedDocuments,
    graphComplete: coverage.graphComplete,
  };
}

function expectDocumentsMatchOracle(
  engine: CortexEngine,
  scopeId: string,
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const actual = listScopeDocuments(engine.db, scopeId, options);
  const expected = refListDocuments(engine.db, scopeId, options);
  expect(actual).toEqual(expected);
  return actual;
}

function expectGraphStatsMatchOracle(engine: CortexEngine, scopeId: string): GraphCoreResult {
  const result = queryGraphCore(engine.db, scopeId, { limit: 20 });
  expect(result.stats).toMatchObject(refGraphStats(engine.db, scopeId));
  return result;
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/**
 * A compact ladder exercising every Tier A–D document status, source types,
 * caption folding and per-document vision counters. Returns the evidence rows
 * keyed by logical name so individual tests can mutate them.
 */
async function seedLadder(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string) {
  createScope(engine, signer, scopeId);
  const basic = await seedDoc(engine, signer, scopeId, "upload://oracle/basic.md", 2, "Basic");
  const dense = await seedDoc(engine, signer, scopeId, "upload://oracle/dense.md", 2, "Dense");
  for (const record of dense) makeDense(engine, record.id);
  const partial = await seedDoc(engine, signer, scopeId, "upload://oracle/partial.md", 3, "Partial");
  markEnriched(engine, scopeId, partial.slice(0, 1));
  markSkipped(engine, scopeId, partial.slice(1, 2));
  const done = await seedDoc(engine, signer, scopeId, "upload://oracle/done.md", 2, "Done", {
    recordedAt: FROZEN_NOW - 10_000,
  });
  markEnriched(engine, scopeId, done);
  const skipped = await seedDoc(engine, signer, scopeId, "upload://oracle/skipped.md", 1, "Skipped");
  markSkipped(engine, scopeId, skipped);
  const github = await seedDoc(
    engine,
    signer,
    scopeId,
    "github://org/repo/readme.md",
    1,
    "GitHub",
    { sourceClass: "github" },
  );
  const visionParent = await seedDoc(
    engine,
    signer,
    scopeId,
    "upload://oracle/vision-parent.md",
    2,
    "VisionParent",
  );
  makeDense(engine, visionParent[0]!.id);
  // A derived caption row folds under its parent document key.
  const captionBatch = await engine.recordEvidenceBatch(
    [
      {
        scopeId,
        content: "Caption describing the embedded artwork in the vision parent document.",
        sourceUri: "vision://upload://oracle/vision-parent.md#0123456789abcdef",
        sourceClass: "vision_caption",
        assertedBy: signer.principalId,
        metadata: { parentSourceUri: "upload://oracle/vision-parent.md" },
      },
    ],
    signer,
  );
  const caption = captionBatch.records;
  ensureVisionSchema(engine.db);
  engine.visionStore.registerImage({
    scopeId,
    parentEvidenceId: visionParent[0]!.id,
    parentSourceUri: "upload://oracle/vision-parent.md",
    imageSha256: "a".repeat(64),
    mimeType: "image/png",
    byteLength: 2048,
    width: 640,
    height: 480,
    status: "pending",
    now: FROZEN_NOW,
  });
  return { basic, dense, partial, done, skipped, github, visionParent, caption };
}

/**
 * Populated corpus for warm read-cost checks: 500 active evidence chunks
 * across 20 documents in `scopeA`, plus a small control scope.
 */
async function seedPopulated(engine: CortexEngine, signer: PrincipalKeypair) {
  createScope(engine, signer, SCOPE_A);
  createScope(engine, signer, SCOPE_B);
  const inputs: Array<{
    scopeId: string;
    content: string;
    sourceUri: string;
    sourceClass: string;
    assertedBy: string;
    metadata: Record<string, unknown>;
  }> = [];
  for (let doc = 0; doc < 20; doc += 1) {
    const uri = `upload://oracle/corpus/doc-${String(doc).padStart(2, "0")}.md`;
    for (let chunk = 0; chunk < 25; chunk += 1) {
      inputs.push({
        scopeId: SCOPE_A,
        content: `Corpus doc ${doc} chunk ${chunk}: deterministic research passage for warm cache checks ${doc}-${chunk}.`,
        sourceUri: uri,
        sourceClass: "upload",
        assertedBy: signer.principalId,
        metadata: { title: `Corpus doc ${doc}`, format: "md" },
      });
    }
  }
  const batchA = await engine.recordEvidenceBatch(inputs, signer);
  const controlInputs = Array.from({ length: 40 }, (_, index) => ({
    scopeId: SCOPE_B,
    content: `Control scope passage ${index}: deterministic evidence for multi-scope warm reads.`,
    sourceUri: `upload://oracle/control/doc-${Math.floor(index / 10)}.md`,
    sourceClass: "upload",
    assertedBy: signer.principalId,
    metadata: { title: `Control doc ${Math.floor(index / 10)}`, format: "md" },
  }));
  const batchB = await engine.recordEvidenceBatch(controlInputs, signer);

  const recordsA = batchA.records;
  // Every 5th document (100 chunks): Tier D enriched. Every 7th: dense.
  for (let index = 0; index < recordsA.length; index += 1) {
    const doc = Math.floor(index / 25);
    if (doc % 5 === 0) {
      markEnriched(engine, SCOPE_A, [recordsA[index]!]);
    }
    if (doc % 7 === 0) makeDense(engine, recordsA[index]!.id);
  }
  for (let index = 0; index < batchB.records.length; index += 1) {
    if (index % 4 === 0) markEnriched(engine, SCOPE_B, [batchB.records[index]!]);
  }
  ensureVisionSchema(engine.db);
  engine.visionStore.registerImage({
    scopeId: SCOPE_A,
    parentEvidenceId: recordsA[0]!.id,
    parentSourceUri: "upload://oracle/corpus/doc-00.md",
    imageSha256: "b".repeat(64),
    mimeType: "image/png",
    byteLength: 1024,
    status: "captioned",
    now: FROZEN_NOW,
  });
  return { recordsA, recordsB: batchB.records };
}

// ---------------------------------------------------------------------------
// 1. Cache staleness regressions (red proof on v2.1.1)
// ---------------------------------------------------------------------------

describe("cache staleness invalidation (oracle differential)", () => {
  test("same-count enrichment_state.content_hash flip invalidates coverage and snapshot", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/flip.md", 1, "Flip");
    markEnriched(engine, SCOPE_A, records);

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.enrichedChunks).toBe(1);
    expect(primed.coverage.graphComplete).toBe(true);
    expect(primed.documents[0]?.enrichedChunks).toBe(1);

    // Same row count, same enriched_at, same scope: only content_hash moves.
    engine.db
      .prepare("UPDATE enrichment_state SET content_hash = ? WHERE evidence_id = ?")
      .run("stale-hash-after-flip", records[0]!.id);

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.documents[0]?.enrichedChunks).toBe(0);
    expect(after.coverage.enrichedChunks).toBe(0);
    expect(after.coverage.graphComplete).toBe(false);
    const core = expectGraphStatsMatchOracle(engine, SCOPE_A);
    expect(core.stats.enrichedEvidence).toBe(0);
    expect(core.stats.unenrichedEvidence).toBe(1);
    expect(core.stats.graphComplete).toBe(false);

    // Terminal status flip at the same hash and timestamp: enriched -> skip.
    engine.db
      .prepare("UPDATE enrichment_state SET content_hash = ?, status = 'skipped_low_signal' WHERE evidence_id = ?")
      .run(records[0]!.contentHash, records[0]!.id);
    const skipped = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(skipped.coverage.enrichedChunks).toBe(0);
    expect(skipped.coverage.skippedLowSignalChunks).toBe(1);
    expect(skipped.coverage.graphComplete).toBe(true);
    expect(skipped.documents[0]?.enrichmentStatus).toBe("skipped_low_signal");
  });

  test("same-count evidence.expired_at update invalidates coverage immediately", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const first = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/expire-a.md", 2, "ExpireA");
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/expire-b.md", 1, "ExpireB");

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.totalDocuments).toBe(2);
    expect(primed.coverage.totalChunks).toBe(3);

    engine.db
      .prepare("UPDATE evidence SET expired_at = ? WHERE id = ?")
      .run(FROZEN_NOW, first[0]!.id);

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.totalDocuments).toBe(2);
    expect(after.coverage.totalChunks).toBe(2);
    const expireA = after.documents.find((doc) => doc.sourceUri === "upload://oracle/expire-a.md");
    expect(expireA?.chunkCount).toBe(1);
    expectGraphStatsMatchOracle(engine, SCOPE_A);
  });

  test("same-count evidence.source_uri update invalidates document grouping and coverage", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const first = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/rename-a.md", 2, "RenameA");
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/rename-b.md", 1, "RenameB");

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.totalDocuments).toBe(2);
    expect(primed.coverage.totalChunks).toBe(3);

    engine.db
      .prepare("UPDATE evidence SET source_uri = ? WHERE id = ?")
      .run("upload://oracle/rename-b.md", first[0]!.id);

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.totalDocuments).toBe(2);
    expect(after.coverage.totalChunks).toBe(3);
    const mergedDoc = after.documents.find((doc) => doc.sourceUri === "upload://oracle/rename-b.md");
    expect(mergedDoc?.chunkCount).toBe(2);

    // Move the remaining chunk too -> documents collapse from 2 to 1.
    engine.db
      .prepare("UPDATE evidence SET source_uri = ? WHERE id = ?")
      .run("upload://oracle/rename-b.md", first[1]!.id);
    const collapsed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(collapsed.coverage.totalDocuments).toBe(1);
    expect(collapsed.documents).toHaveLength(1);
    expectGraphStatsMatchOracle(engine, SCOPE_A);
  });

  test("same-count evidence.content_hash update invalidates enrichment match", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/hash-evidence.md", 1, "HashEv");
    markEnriched(engine, SCOPE_A, records);

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.enrichedChunks).toBe(1);
    expect(primed.coverage.graphComplete).toBe(true);

    engine.db
      .prepare("UPDATE evidence SET content_hash = ? WHERE id = ?")
      .run("repaired-content-hash", records[0]!.id);

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.enrichedChunks).toBe(0);
    expect(after.coverage.graphComplete).toBe(false);
    expect(after.documents[0]?.enrichmentStatus).toBe("basic");
    expectGraphStatsMatchOracle(engine, SCOPE_A);
  });

  test("vectors.embedder_id dense <-> hash flip invalidates embeddedChunks", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/vector-flip.md", 1, "VecFlip");

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.embeddedChunks).toBe(0);
    expect(primed.documents[0]?.enrichmentStatus).toBe("basic");

    makeDense(engine, records[0]!.id);
    const dense = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(dense.coverage.embeddedChunks).toBe(1);
    expect(dense.coverage.embeddedDocuments).toBe(1);
    expect(dense.documents[0]?.embeddedChunks).toBe(1);
    expect(dense.documents[0]?.enrichmentStatus).toBe("embedded");

    makeDense(engine, records[0]!.id, "cortex-ngram-hash-8");
    const hashAgain = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(hashAgain.coverage.embeddedChunks).toBe(0);
    expect(hashAgain.coverage.embeddedDocuments).toBe(0);
    expect(hashAgain.documents[0]?.enrichmentStatus).toBe("basic");
  });

  test("vision parent_source_uri and status flips under a frozen clock invalidate", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const recA = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/vision-a.md", 1, "VisionA");
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/vision-b.md", 1, "VisionB");
    ensureVisionSchema(engine.db);
    const image = engine.visionStore.registerImage({
      scopeId: SCOPE_A,
      parentEvidenceId: recA[0]!.id,
      parentSourceUri: "upload://oracle/vision-a.md",
      imageSha256: "c".repeat(64),
      mimeType: "image/png",
      byteLength: 512,
      status: "pending",
      now: FROZEN_NOW,
    });

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.vision?.imagesTotal).toBe(1);
    expect(primed.coverage.vision?.imagesPending).toBe(1);
    expect(primed.documents.find((d) => d.sourceUri === "upload://oracle/vision-a.md")?.vision)
      .toMatchObject({ imagesTotal: 1, imagesFailed: 0 });

    // Parent document change under a frozen clock keeps row count, status and
    // updated_at identical.
    engine.db
      .prepare("UPDATE vision_images SET parent_source_uri = ? WHERE id = ?")
      .run("upload://oracle/vision-b.md", image.id);
    const moved = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(moved.documents.find((d) => d.sourceUri === "upload://oracle/vision-a.md")?.vision)
      .toBeUndefined();
    expect(moved.documents.find((d) => d.sourceUri === "upload://oracle/vision-b.md")?.vision)
      .toMatchObject({ imagesTotal: 1, imagesFailed: 0 });

    // Status flip with the same timestamp.
    engine.db
      .prepare("UPDATE vision_images SET status = 'captioned' WHERE id = ?")
      .run(image.id);
    const captioned = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(captioned.coverage.vision?.imagesCaptioned).toBe(1);
    expect(captioned.coverage.vision?.imagesPending).toBe(0);
    expect(captioned.documents.find((d) => d.sourceUri === "upload://oracle/vision-b.md")?.vision)
      .toMatchObject({ imagesCaptioned: 1, imagesFailed: 0 });

    engine.db
      .prepare("UPDATE vision_images SET status = 'failed' WHERE id = ?")
      .run(image.id);
    const failed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(failed.coverage.vision?.imagesCaptioned).toBe(0);
    expect(failed.coverage.vision?.imagesFailed).toBe(1);
  });

  test("scope_id move invalidates BOTH old and new scope caches", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    createScope(engine, signer, SCOPE_B);
    const movedRows = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/move-a.md", 2, "MoveA");
    const bRows = await seedDoc(engine, signer, SCOPE_B, "upload://oracle/move-b.md", 1, "MoveB");
    // Move the lower-seq row out of scope A (leaving its MAX(seq) unchanged)
    // into a free low seq in scope B, whose own MAX(seq) is kept above it, so
    // neither scope's MAX(seq) watermark moves on the migration.
    engine.db.prepare("UPDATE evidence SET seq = 10 WHERE id = ?").run(bRows[0]!.id);
    expect(movedRows[0]!.seq).toBeLessThan(movedRows[1]!.seq);

    const primedA = expectDocumentsMatchOracle(engine, SCOPE_A);
    const primedB = expectDocumentsMatchOracle(engine, SCOPE_B);
    expect(primedA.coverage.totalChunks).toBe(2);
    expect(primedB.coverage.totalChunks).toBe(1);

    engine.db
      .prepare("UPDATE evidence SET scope_id = ? WHERE id = ?")
      .run(SCOPE_B, movedRows[0]!.id);

    const afterA = expectDocumentsMatchOracle(engine, SCOPE_A);
    const afterB = expectDocumentsMatchOracle(engine, SCOPE_B);
    expect(afterA.coverage.totalChunks).toBe(1);
    expect(afterB.coverage.totalChunks).toBe(2);
    expect(afterB.documents.map((doc) => doc.sourceUri).sort()).toEqual(
      ["upload://oracle/move-a.md", "upload://oracle/move-b.md"].sort(),
    );
    expectGraphStatsMatchOracle(engine, SCOPE_A);
    expectGraphStatsMatchOracle(engine, SCOPE_B);
  });

  test("transaction rollback does not corrupt the cached view", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/rollback.md", 1, "Rollback");
    markEnriched(engine, SCOPE_A, records);

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.enrichedChunks).toBe(1);
    expect(primed.coverage.graphComplete).toBe(true);

    let sawError = false;
    try {
      engine.db.transaction(() => {
        engine.db
          .prepare("UPDATE enrichment_state SET content_hash = ? WHERE evidence_id = ?")
          .run("uncommitted-flip", records[0]!.id);
        // Read inside the transaction to exercise cache replacement, then abort.
        const inside = listScopeDocuments(engine.db, SCOPE_A);
        void inside;
        throw new Error("force rollback");
      });
    } catch (error) {
      sawError = error instanceof Error && error.message === "force rollback";
    }
    expect(sawError).toBe(true);

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.enrichedChunks).toBe(1);
    expect(after.coverage.graphComplete).toBe(true);
    expect(after.documents[0]?.enrichedChunks).toBe(1);
    expectGraphStatsMatchOracle(engine, SCOPE_A);
  });

  test("external second SQLite connection commit is observed immediately", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".coverage-cache-oracle-"));
    DIRS.push(dir);
    const dbPath = join(dir, "cortex.db");
    const { engine, signer } = createEngine({ dbPath });
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/external.md", 1, "External");
    markEnriched(engine, SCOPE_A, records);

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.enrichedChunks).toBe(1);
    expect(primed.coverage.graphComplete).toBe(true);

    const external = openDatabase(dbPath);
    try {
      external
        .prepare("UPDATE enrichment_state SET content_hash = ? WHERE evidence_id = ?")
        .run("external-connection-flip", records[0]!.id);
    } finally {
      external.close();
    }

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.enrichedChunks).toBe(0);
    expect(after.coverage.graphComplete).toBe(false);
    expect(after.documents[0]?.enrichedChunks).toBe(0);
    expectGraphStatsMatchOracle(engine, SCOPE_A);
  });

  test("scope A write never invalidates a warm scope B cache", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    createScope(engine, signer, SCOPE_B);
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/isolation-a.md", 2, "IsoA");
    await seedDoc(engine, signer, SCOPE_B, "upload://oracle/isolation-b.md", 2, "IsoB");

    const traced = tracedDatabase(engine.db);
    listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    listScopeDocuments(traced.handle, SCOPE_B, { limit: 10 });
    listScopeDocuments(traced.handle, SCOPE_B, { limit: 10 });

    // Warm B once more to prove the baseline, then write only scope A.
    traced.reset();
    const warmB = listScopeDocuments(traced.handle, SCOPE_B, { limit: 10 });
    expectWarmZeroScans(traced, "scope B baseline warm");
    expect(warmB).toEqual(refListDocuments(engine.db, SCOPE_B, { limit: 10 }));

    traced.reset();
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/isolation-a.md", 1, "IsoA2");

    traced.reset();
    const afterWriteB = listScopeDocuments(traced.handle, SCOPE_B, { limit: 10 });
    expectWarmZeroScans(traced, "scope B after scope A write");
    expect(afterWriteB).toEqual(refListDocuments(engine.db, SCOPE_B, { limit: 10 }));
  });

  test("unrelated api_keys and traversal_traces writes never invalidate warm reads", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    await seedDoc(engine, signer, SCOPE_A, "upload://oracle/unrelated.md", 2, "Unrelated");

    const traced = tracedDatabase(engine.db);
    listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });

    engine.db
      .prepare(
        `INSERT INTO api_keys
           (id, name, key_prefix, key_hash, role, scopes_json, principal_id, is_active, request_count, created_at)
         VALUES ('key_oracle', 'oracle key', 'ck_oracle', 'hash_oracle', 'agent', '["*"]', 'system:oracle', 1, 0, ?)`,
      )
      .run(FROZEN_NOW);
    engine.db
      .prepare("UPDATE api_keys SET request_count = request_count + 1, last_used_at = ? WHERE id = 'key_oracle'")
      .run(FROZEN_NOW);
    engine.db
      .prepare(
        `INSERT INTO traversal_traces
           (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json, rounds, llm_calls, evidence_ids_json, beyond_reachability, created_at)
         VALUES ('trace_oracle', ?, 'qh', 0.9, 0.5, '{}', '[]', 1, 0, '[]', 0, ?)`,
      )
      .run(SCOPE_A, FROZEN_NOW);

    traced.reset();
    const after = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    expectWarmZeroScans(traced, "warm read after api_keys/traversal_traces writes");
    expect(after).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 10 }));
  });
});

// ---------------------------------------------------------------------------
// 2. Warm zero-corpus-scan + differential filter parity
// ---------------------------------------------------------------------------

describe("warm zero corpus scans and response parity", () => {
  test("warm document, graph and multi-scope reads perform zero corpus scans", async () => {
    const { engine, signer } = createEngine();
    await seedPopulated(engine, signer);
    const traced = tracedDatabase(engine.db);

    const calls: Array<{
      label: string;
      run: () => unknown;
      check: (result: unknown) => void;
    }> = [
      {
        label: "documents limit=1",
        run: () => listScopeDocuments(traced.handle, SCOPE_A, { limit: 1 }),
        check: (result) =>
          expect(result).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 1 })),
      },
      {
        label: "documents limit=30",
        run: () => listScopeDocuments(traced.handle, SCOPE_A, { limit: 30 }),
        check: (result) =>
          expect(result).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 30 })),
      },
      {
        label: 'documents limit=30 query="doc"',
        run: () => listScopeDocuments(traced.handle, SCOPE_A, { limit: 30, query: "doc" }),
        check: (result) =>
          expect(result).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 30, query: "doc" })),
      },
      {
        label: "graph core limit=50",
        run: () => queryGraphCore(traced.handle, SCOPE_A, { limit: 50 }),
        check: (result) => {
          const stats = (result as GraphCoreResult).stats;
          expect(stats).toMatchObject(refGraphStats(engine.db, SCOPE_A));
        },
      },
      {
        label: "multi-scope documents limit=30",
        run: () => listScopeDocumentsAcrossScopes(traced.handle, [SCOPE_A, SCOPE_B], { limit: 30 }),
        check: (result) =>
          expect(result).toEqual(
            refListAcrossScopes(engine.db, [SCOPE_A, SCOPE_B], { limit: 30 }),
          ),
      },
    ];

    // Warm every projection first (cold populate is allowed to scan).
    for (const call of calls) call.run();

    for (const call of calls) {
      traced.reset();
      const result = call.run();
      expectWarmZeroScans(traced, call.label);
      call.check(result);
    }
  });

  test("warm cached responses match oracle across filters, paging, empty pages and mutation", async () => {
    const { engine, signer } = createEngine();
    await seedLadder(engine, signer, SCOPE_A);
    await seedLadder(engine, signer, SCOPE_B);
    const traced = tracedDatabase(engine.db);

    // Prime the scope snapshot.
    const first = listScopeDocuments(traced.handle, SCOPE_A, { limit: 5 });
    expect(first).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 5 }));
    listScopeDocumentsAcrossScopes(traced.handle, [SCOPE_A, SCOPE_B], { limit: 10 });

    const variants: ScopeDocumentsOptions[] = [
      {},
      { limit: 1 },
      { limit: 30 },
      { limit: 30, offset: 1 },
      { limit: 2, offset: 2 },
      { limit: 2, offset: 50 },
      { limit: 0 },
      { limit: 999 },
      { query: "doc" },
      { query: "ORACLE" },
      { query: "upload://oracle/done.md" },
      { query: "no-such-document-anywhere" },
      { sourceType: "upload" },
      { sourceType: "github" },
      { sourceType: "api" },
      { sourceType: "all" },
      { sourceType: "*" },
      { sourceType: "paperless-ngx" },
      { enrichment: "tier_d" },
      { enrichment: "enriched" },
      { enrichment: "partial" },
      { enrichment: "embedded" },
      { enrichment: "basic" },
      { enrichment: "unknown-tier" },
      { enrichment: "unenriched" },
      { enrichment: "gaps" },
      { enrichment: "skipped_low_signal" },
      { enrichment: "not-a-tier" },
      { limit: 10, offset: 1, query: "oracle", sourceType: "upload", enrichment: "unenriched" },
      { limit: 10, offset: 100, enrichment: "tier_d" },
    ];

    for (const options of variants) {
      traced.reset();
      const actual = listScopeDocuments(traced.handle, SCOPE_A, options);
      expectWarmZeroScans(traced, `variant ${JSON.stringify(options)}`);
      expect(actual).toEqual(refListDocuments(engine.db, SCOPE_A, options));
    }

    // Multi-scope paging and filtering parity on warm snapshots.
    for (const options of [
      { limit: 5 },
      { limit: 3, offset: 2 },
      { limit: 4, offset: 50 },
      { limit: 10, sourceType: "upload" },
      { limit: 10, enrichment: "unenriched" },
      { limit: 10, query: "oracle" },
    ] satisfies ScopeDocumentsOptions[]) {
      traced.reset();
      const actual = listScopeDocumentsAcrossScopes(traced.handle, [SCOPE_A, SCOPE_B], options);
      expectWarmZeroScans(traced, `multi-scope ${JSON.stringify(options)}`);
      expect(actual).toEqual(refListAcrossScopes(engine.db, [SCOPE_A, SCOPE_B], options));
    }

    // Defensive copies: mutating a returned result must not corrupt the cache.
    const snapshot = listScopeDocuments(engine.db, SCOPE_A, { limit: 10 });
    const mutable = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    expect(mutable).toEqual(snapshot);
    mutable.documents[0]!.chunkCount = 999_999;
    mutable.documents[0]!.sourceUri = "upload://mutated";
    mutable.coverage.totalChunks = 999_999;
    mutable.coverage.graphComplete = !mutable.coverage.graphComplete;
    if (mutable.coverage.vision) mutable.coverage.vision.imagesTotal = 999_999;
    const docWithVision = mutable.documents.find((doc) => doc.vision);
    if (docWithVision?.vision) docWithVision.vision.imagesTotal = 999_999;
    mutable.total = 999_999;

    traced.reset();
    const again = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    expectWarmZeroScans(traced, "after defensive-copy mutation");
    expect(again).toEqual(snapshot);

    const coreMutable = queryGraphCore(traced.handle, SCOPE_A, { limit: 20 });
    const coreSnapshot = JSON.parse(JSON.stringify(coreMutable)) as GraphCoreResult;
    coreMutable.stats.documents = 999_999;
    coreMutable.stats.evidence = 999_999;
    coreMutable.stats.graphComplete = !coreMutable.stats.graphComplete;
    traced.reset();
    const coreAgain = queryGraphCore(traced.handle, SCOPE_A, { limit: 20 });
    expectWarmZeroScans(traced, "graph core after defensive-copy mutation");
    expect(coreAgain).toEqual(coreSnapshot);
  });

  test("forget cascade invalidates coverage and document snapshots", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const victim = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/forget.md", 2, "Forget");
    const survivor = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/keep.md", 1, "Keep");
    markEnriched(engine, SCOPE_A, survivor);

    const primed = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(primed.coverage.totalChunks).toBe(3);
    expect(primed.coverage.enrichedChunks).toBe(1);

    for (const record of victim) {
      engine.forget(
        { scopeId: SCOPE_A, evidenceId: record.id, reason: "oracle forget cascade" },
        signer,
      );
    }

    const after = expectDocumentsMatchOracle(engine, SCOPE_A);
    expect(after.coverage.totalChunks).toBe(1);
    expect(after.coverage.enrichedChunks).toBe(1);
    expect(after.coverage.graphComplete).toBe(true);
    expect(after.documents.map((doc) => doc.sourceUri)).toEqual(["upload://oracle/keep.md"]);
    expectGraphStatsMatchOracle(engine, SCOPE_A);

    // A second read is warm again and still matches the oracle.
    const traced = tracedDatabase(engine.db);
    listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    traced.reset();
    const warm = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    expectWarmZeroScans(traced, "post-forget warm read");
    expect(warm).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 10 }));
  });
});

// ---------------------------------------------------------------------------
// 3. Legacy schema safety
// ---------------------------------------------------------------------------

describe("legacy schema safety", () => {
  test("missing epoch triggers/tables answer honestly with 0 DDL on GET", async () => {
    const { engine, signer } = createEngine();
    createScope(engine, signer, SCOPE_A);
    const records = await seedDoc(engine, signer, SCOPE_A, "upload://oracle/legacy.md", 2, "Legacy");

    // Simulate an old pre-epoch database: no epoch triggers, no epoch table,
    // no enrichment_state and no vision tables.
    const triggers = engine.db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
      .all<{ name: string; sql: string }>();
    for (const trigger of triggers) {
      if (/\bscope_change_epochs\b/iu.test(trigger.sql)) {
        engine.db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
      }
    }
    engine.db.exec("DROP TABLE IF EXISTS scope_change_epochs");
    engine.db.exec("DROP TABLE IF EXISTS enrichment_state");
    engine.db.exec("DROP TABLE IF EXISTS vision_blobs");
    engine.db.exec("DROP TABLE IF EXISTS vision_captions");
    engine.db.exec("DROP TABLE IF EXISTS vision_images");

    const schemaBefore = engine.db
      .prepare("SELECT type, name FROM sqlite_master ORDER BY type, name")
      .all<{ type: string; name: string }>();

    const traced = tracedDatabase(engine.db);
    const listed = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    const core = queryGraphCore(traced.handle, SCOPE_A, { limit: 10 });

    const counts = traced.counts();
    expect(counts.ddlExecs, counts.execs.join("\n---\n")).toBe(0);
    expect(counts.execWrites, counts.execs.join("\n---\n")).toBe(0);

    const schemaAfter = engine.db
      .prepare("SELECT type, name FROM sqlite_master ORDER BY type, name")
      .all<{ type: string; name: string }>();
    expect(schemaAfter).toEqual(schemaBefore);

    // Honest legacy answer: no enrichment tables -> 0 enriched, full chunks.
    expect(listed).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 10 }));
    expect(listed.coverage.enrichedChunks).toBe(0);
    expect(listed.coverage.totalChunks).toBe(2);
    expect(listed.coverage.graphComplete).toBe(false);
    expect(listed.coverage.vision).toBeUndefined();
    expect(listed.documents[0]?.enrichmentStatus).toBe("basic");
    expect(core.stats).toMatchObject(refGraphStats(engine.db, SCOPE_A));

    // Without epoch triggers the read must still be authoritative: a same-count
    // expiry mutation changes coverage on the very next GET.
    engine.db
      .prepare("UPDATE evidence SET expired_at = ? WHERE id = ?")
      .run(FROZEN_NOW, records[0]!.id);
    traced.reset();
    const afterExpiry = listScopeDocuments(traced.handle, SCOPE_A, { limit: 10 });
    expect(traced.counts().ddlExecs).toBe(0);
    expect(traced.counts().execWrites).toBe(0);
    expect(afterExpiry).toEqual(refListDocuments(engine.db, SCOPE_A, { limit: 10 }));
    expect(afterExpiry.coverage.totalChunks).toBe(1);
  });
});
