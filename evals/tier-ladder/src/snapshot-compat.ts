/**
 * Snapshot schema compatibility & cross-version replay verifier (Wave 45D).
 *
 * Archived tier-ladder SQLite snapshots are the raw material for
 * same-snapshot cross-code replay: two snapshots can only be compared
 * faithfully when the evidence corpus and vector space are identical and the
 * same engine can open both files. This module inspects snapshots read-only,
 * compares them, matches archived snapshot directories by
 * `<tier>-<suite>-<splitHash>.sqlite`, and renders a public-safe Markdown
 * compatibility matrix with no machine paths.
 *
 * CLI:
 *   bun run evals/tier-ladder/src/snapshot-compat.ts \
 *     --before-dir <dir> --after-dir <dir> [--out <p>] [--json]
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { findLeaks } from "./report.ts";

/* --------------------------------------------------------------- constants */

/**
 * Core and enrichment tables reported in `rowCounts` / `graphDiff`.
 *
 * Older snapshots store evidence/belief vectors in the unified `vectors`
 * table (`owner_type = 'evidence' | 'belief'`), while newer schemas may carry
 * dedicated `evidence_vectors` / `belief_vectors` tables. The inspector maps
 * the logical names onto whichever physical layout exists so the comparison
 * stays meaningful across schema versions.
 */
export const SNAPSHOT_INSPECT_TABLES = [
  "evidence",
  "beliefs",
  "entities",
  "relations",
  "community_summaries",
  "subject_mentions",
  "semantic_gain_edges",
  "evidence_links",
  "claim_facets",
  "evidence_vectors",
  "belief_vectors",
  "entity_vectors",
  "triple_vectors",
  "evidence_context",
] as const;

export type SnapshotInspectTable = (typeof SNAPSHOT_INSPECT_TABLES)[number];

/** Tables that must exist in both snapshots for query replay to be possible. */
const REQUIRED_QUERY_TABLES = ["evidence", "beliefs"] as const;

const MACHINE_PATH_PATTERN = /(?:^|[\s"'`(=])(?:\/(?:home|Users|root|tmp)\/|[A-Za-z]:\\)/mu;
const SNAPSHOT_FILE_PATTERN = /^([a-z0-9-]+)-([a-z0-9_]+)-([0-9a-f]+)\.sqlite$/iu;

/* ------------------------------------------------------------------- types */

export interface SnapshotColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
}

export interface SnapshotIndex {
  name: string;
  table: string;
  sql: string;
}

export interface SnapshotVectorModel {
  embedderId: string;
  dim: number;
  count: number;
}

export interface VectorNormStats {
  count: number;
  meanNorm: number;
  minNorm: number;
  maxNorm: number;
  zeroNormCount: number;
}

export type SnapshotEvidenceHashColumn = "payload_hash" | "content_hash" | null;

export interface SnapshotInspection {
  /** Basename only — never a machine path. */
  name: string;
  tables: string[];
  indexes: SnapshotIndex[];
  columns: Record<string, SnapshotColumn[]>;
  rowCounts: Record<SnapshotInspectTable, number | null>;
  evidenceCount: number;
  /** SHA-256 over sorted `(evidence.id, evidence payload hash)` pairs. */
  evidenceFingerprint: string | null;
  evidenceHashColumn: SnapshotEvidenceHashColumn;
  /** Distinct `(embedder_id, dim)` pairs recorded on `evidence` rows. */
  evidenceEmbedderModels: SnapshotVectorModel[];
  vectorModels: {
    evidence: SnapshotVectorModel[];
    belief: SnapshotVectorModel[];
    entity: SnapshotVectorModel[];
    triple: SnapshotVectorModel[];
    communitySummary: SnapshotVectorModel[];
    evidenceContext: SnapshotVectorModel[];
  };
  /** Distinct embedder IDs in the evidence vector store. */
  evidenceVectorEmbedders: string[];
  /** Distinct embedding dimensions in the evidence vector store. */
  evidenceVectorDims: number[];
  evidenceVectorStats: VectorNormStats | null;
}

export interface ColumnTypeChange {
  column: string;
  before: string;
  after: string;
}

export interface ColumnDiff {
  table: string;
  added: string[];
  removed: string[];
  typeChanged: ColumnTypeChange[];
}

export interface SchemaDiff {
  addedTables: string[];
  removedTables: string[];
  columnDiffs: ColumnDiff[];
}

export interface IndexDiff {
  added: string[];
  removed: string[];
  changed: Array<{ name: string; before: string; after: string }>;
}

export interface RowCountDiff {
  before: number | null;
  after: number | null;
  delta: number | null;
}

export type GraphDiff = Record<string, RowCountDiff>;

export interface SnapshotEvidenceComparison {
  beforeFingerprint: string | null;
  afterFingerprint: string | null;
  beforeCount: number;
  afterCount: number;
  beforeHashColumn: SnapshotEvidenceHashColumn;
  afterHashColumn: SnapshotEvidenceHashColumn;
  vectorModelsBefore: SnapshotVectorModel[];
  vectorModelsAfter: SnapshotVectorModel[];
  embeddersMatch: boolean;
  dimsMatch: boolean;
  vectorCountsMatch: boolean;
  normsBefore: VectorNormStats | null;
  normsAfter: VectorNormStats | null;
}

export interface SnapshotComparison {
  compatibleForQueryReplay: boolean;
  incompatibilities: string[];
  schemaDiff: SchemaDiff;
  evidenceCorpusMatch: boolean;
  graphDiff: GraphDiff;
  indexDiff: IndexDiff;
  schemaIdentical: boolean;
  evidence: SnapshotEvidenceComparison;
}

export interface SnapshotFileComparison {
  fileName: string;
  tier: string;
  suite: string;
  splitHash: string;
  beforePresent: boolean;
  afterPresent: boolean;
  comparison: SnapshotComparison | null;
}

export interface SnapshotDirectorySummary {
  matchedPairs: number;
  compatiblePairs: number;
  incompatiblePairs: number;
  evidenceCorpusMatches: number;
  schemaIdenticalPairs: number;
  addedTables: string[];
  removedTables: string[];
  columnDiffSignatures: string[];
}

export interface SnapshotDirectoryComparison {
  beforeLabel: string;
  afterLabel: string;
  files: SnapshotFileComparison[];
  unmatchedBefore: string[];
  unmatchedAfter: string[];
  summary: SnapshotDirectorySummary;
}

export interface SnapshotCompatCliOptions {
  beforeDir: string;
  afterDir: string;
  out?: string;
  json: boolean;
}

/* -------------------------------------------------------------- primitives */

function quoteIdent(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round9(value: number): number {
  return Number(value.toFixed(9));
}

function modelKey(model: SnapshotVectorModel): string {
  return `${model.embedderId}@${model.dim}`;
}

function formatModels(models: readonly SnapshotVectorModel[]): string {
  if (models.length === 0) return "none";
  return models
    .map((model) => `${model.embedderId} (dim ${model.dim}) ×${model.count}`)
    .join(", ");
}

function distinctSorted<T extends string | number>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((left, right) =>
    typeof left === "number" && typeof right === "number"
      ? left - right
      : compareStrings(String(left), String(right)),
  );
}

/* ---------------------------------------------------------------- inspect */

interface RawColumnRow {
  name: unknown;
  type: unknown;
  notnull: unknown;
  pk: unknown;
}

interface RawIndexRow {
  name: unknown;
  tableName: unknown;
  sql: unknown;
}

interface RawModelRow {
  embedderId: unknown;
  dim: unknown;
  count: unknown;
}

function readTables(db: Database): string[] {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: unknown }>;
  return rows
    .map((row) => String(row.name))
    .filter((name) => !name.startsWith("sqlite_"))
    .sort(compareStrings);
}

function readIndexes(db: Database): SnapshotIndex[] {
  const rows = db
    .query(
      "SELECT name, tbl_name AS tableName, sql FROM sqlite_master " +
        "WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as RawIndexRow[];
  return rows
    .map((row) => ({
      name: String(row.name),
      table: String(row.tableName),
      sql: String(row.sql),
    }))
    .sort((left, right) => compareStrings(left.name, right.name));
}

function readColumns(db: Database, table: string): SnapshotColumn[] {
  const rows = db
    .query(`PRAGMA table_info(${quoteIdent(table)})`)
    .all() as RawColumnRow[];
  return rows.map((row) => ({
    name: String(row.name),
    type: String(row.type ?? ""),
    notNull: Number(row.notnull ?? 0) !== 0,
    primaryKey: Number(row.pk ?? 0) !== 0,
  }));
}

function countRows(db: Database, table: string): number | null {
  try {
    const row = db
      .query(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)}`)
      .get() as { c?: unknown } | null;
    return Number(row?.c ?? 0);
  } catch {
    return null;
  }
}

function columnNames(columns: Record<string, SnapshotColumn[]>, table: string): Set<string> {
  return new Set((columns[table] ?? []).map((column) => column.name));
}

interface VectorSource {
  table: string;
  where: string | null;
}

function resolveVectorSource(
  columns: Record<string, SnapshotColumn[]>,
  logical: "evidence_vectors" | "belief_vectors",
): VectorSource | null {
  if (columns[logical]) return { table: logical, where: null };
  if (!columns["vectors"]) return null;
  const vectorCols = columnNames(columns, "vectors");
  if (!vectorCols.has("embedder_id") || !vectorCols.has("dim")) return null;
  if (!vectorCols.has("owner_type")) return { table: "vectors", where: null };
  const owner = logical === "evidence_vectors" ? "evidence" : "belief";
  return { table: "vectors", where: `owner_type = '${owner}'` };
}

function readRowCount(
  db: Database,
  table: SnapshotInspectTable,
  columns: Record<string, SnapshotColumn[]>,
): number | null {
  if (columns[table]) return countRows(db, table);
  if (table === "evidence_vectors" || table === "belief_vectors") {
    const source = resolveVectorSource(columns, table);
    if (!source) return null;
    if (!source.where) return countRows(db, source.table);
    try {
      const row = db
        .query(`SELECT COUNT(*) AS c FROM ${quoteIdent(source.table)} WHERE ${source.where}`)
        .get() as { c?: unknown } | null;
      return Number(row?.c ?? 0);
    } catch {
      return null;
    }
  }
  return null;
}

function readVectorModels(
  db: Database,
  columns: Record<string, SnapshotColumn[]>,
  source: VectorSource | null,
): SnapshotVectorModel[] {
  if (!source) return [];
  const tableCols = columnNames(columns, source.table);
  if (!tableCols.has("embedder_id") || !tableCols.has("dim")) return [];
  const where = source.where ? ` WHERE ${source.where}` : "";
  const rows = db
    .query(
      `SELECT embedder_id AS embedderId, dim AS dim, COUNT(*) AS count ` +
        `FROM ${quoteIdent(source.table)}${where} GROUP BY embedder_id, dim`,
    )
    .all() as RawModelRow[];
  return rows
    .map((row) => ({
      embedderId: String(row.embedderId),
      dim: Number(row.dim),
      count: Number(row.count),
    }))
    .sort(
      (left, right) =>
        compareStrings(left.embedderId, right.embedderId) || left.dim - right.dim,
    );
}

function readEvidenceEmbedderModels(
  db: Database,
  columns: Record<string, SnapshotColumn[]>,
): SnapshotVectorModel[] {
  const evCols = columnNames(columns, "evidence");
  if (!evCols.has("embedder_id") || !evCols.has("dim")) return [];
  const rows = db
    .query(
      "SELECT embedder_id AS embedderId, dim AS dim, COUNT(*) AS count " +
        "FROM evidence GROUP BY embedder_id, dim",
    )
    .all() as RawModelRow[];
  return rows
    .map((row) => ({
      embedderId: String(row.embedderId),
      dim: Number(row.dim),
      count: Number(row.count),
    }))
    .sort(
      (left, right) =>
        compareStrings(left.embedderId, right.embedderId) || left.dim - right.dim,
    );
}

function readEvidenceFingerprint(
  db: Database,
  columns: Record<string, SnapshotColumn[]>,
): {
  count: number;
  fingerprint: string | null;
  hashColumn: SnapshotEvidenceHashColumn;
} {
  if (!columns["evidence"]) return { count: 0, fingerprint: null, hashColumn: null };
  const evCols = columnNames(columns, "evidence");
  const hashColumn: SnapshotEvidenceHashColumn = evCols.has("payload_hash")
    ? "payload_hash"
    : evCols.has("content_hash")
      ? "content_hash"
      : null;
  const payloadExpr = hashColumn ? quoteIdent(hashColumn) : "NULL";
  const rows = db
    .query(`SELECT id, ${payloadExpr} AS payload FROM evidence`)
    .all() as Array<{ id: unknown; payload: unknown }>;
  const pairs = rows
    .map((row) => ({
      id: String(row.id),
      payload: row.payload === null || row.payload === undefined ? "" : String(row.payload),
    }))
    .sort((left, right) => compareStrings(left.id, right.id));
  const hash = createHash("sha256");
  hash.update(`evidence-pairs:${pairs.length}\n`);
  for (const pair of pairs) {
    hash.update(`${pair.id.length}:${pair.id}\0${pair.payload.length}:${pair.payload}\n`);
  }
  return { count: pairs.length, fingerprint: hash.digest("hex"), hashColumn };
}

function readEvidenceVectorStats(
  db: Database,
  columns: Record<string, SnapshotColumn[]>,
): VectorNormStats | null {
  const source = resolveVectorSource(columns, "evidence_vectors");
  if (!source) return null;
  const tableCols = columnNames(columns, source.table);
  if (!tableCols.has("float")) return null;
  const where = source.where ? ` WHERE ${source.where}` : "";
  const rows = db
    .query(`SELECT float FROM ${quoteIdent(source.table)}${where}`)
    .all() as Array<{ float: unknown }>;
  if (rows.length === 0) return null;
  let total = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  let zero = 0;
  let counted = 0;
  for (const row of rows) {
    const blob = row.float;
    if (!(blob instanceof Uint8Array)) continue;
    const usableBytes = blob.byteLength - (blob.byteLength % 4);
    if (usableBytes <= 0) continue;
    const floats = new Float32Array(
      blob.buffer,
      blob.byteOffset,
      usableBytes / 4,
    );
    let sumSquares = 0;
    for (let index = 0; index < floats.length; index += 1) {
      const value = floats[index] ?? 0;
      sumSquares += value * value;
    }
    const norm = Math.sqrt(sumSquares);
    total += norm;
    if (norm < min) min = norm;
    if (norm > max) max = norm;
    if (norm === 0) zero += 1;
    counted += 1;
  }
  if (counted === 0) return null;
  return {
    count: counted,
    meanNorm: round9(total / counted),
    minNorm: round9(Number.isFinite(min) ? min : 0),
    maxNorm: round9(max),
    zeroNormCount: zero,
  };
}

/**
 * Inspect a tier-ladder SQLite snapshot read-only. Never modifies the file.
 */
export function inspectSnapshot(sqlitePath: string): SnapshotInspection {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    const tables = readTables(db);
    const indexes = readIndexes(db);
    const columns: Record<string, SnapshotColumn[]> = {};
    for (const table of tables) {
      columns[table] = readColumns(db, table);
    }

    const rowCounts = {} as Record<SnapshotInspectTable, number | null>;
    for (const table of SNAPSHOT_INSPECT_TABLES) {
      rowCounts[table] = readRowCount(db, table, columns);
    }

    const evidence = readEvidenceFingerprint(db, columns);
    const evidenceSource = resolveVectorSource(columns, "evidence_vectors");
    const beliefSource = resolveVectorSource(columns, "belief_vectors");
    const evidenceVectorModels = readVectorModels(db, columns, evidenceSource);
    const beliefVectorModels = readVectorModels(db, columns, beliefSource);
    const entityModels = readVectorModels(db, columns, {
      table: "entity_vectors",
      where: null,
    });
    const tripleModels = readVectorModels(db, columns, {
      table: "triple_vectors",
      where: null,
    });
    const communityModels = readVectorModels(db, columns, {
      table: "community_summary_vectors",
      where: null,
    });

    let contextModels: SnapshotVectorModel[] = [];
    if (columns["evidence_context"]) {
      const contextCols = columnNames(columns, "evidence_context");
      if (contextCols.has("embedder_id") && contextCols.has("dim")) {
        contextModels = readVectorModels(db, columns, {
          table: "evidence_context",
          where: "embedder_id IS NOT NULL AND dim IS NOT NULL",
        });
      }
    }

    return {
      name: basename(sqlitePath),
      tables,
      indexes,
      columns,
      rowCounts,
      evidenceCount: evidence.count,
      evidenceFingerprint: evidence.fingerprint,
      evidenceHashColumn: evidence.hashColumn,
      evidenceEmbedderModels: readEvidenceEmbedderModels(db, columns),
      vectorModels: {
        evidence: evidenceVectorModels,
        belief: beliefVectorModels,
        entity: entityModels,
        triple: tripleModels,
        communitySummary: communityModels,
        evidenceContext: contextModels,
      },
      evidenceVectorEmbedders: distinctSorted(
        evidenceVectorModels.map((model) => model.embedderId),
      ),
      evidenceVectorDims: distinctSorted(evidenceVectorModels.map((model) => model.dim)),
      evidenceVectorStats: readEvidenceVectorStats(db, columns),
    };
  } finally {
    db.close();
  }
}

/* ---------------------------------------------------------------- compare */

function diffSchemas(before: SnapshotInspection, after: SnapshotInspection): SchemaDiff {
  const beforeTables = new Set(before.tables);
  const afterTables = new Set(after.tables);
  const addedTables = after.tables
    .filter((table) => !beforeTables.has(table))
    .sort(compareStrings);
  const removedTables = before.tables
    .filter((table) => !afterTables.has(table))
    .sort(compareStrings);
  const columnDiffs: ColumnDiff[] = [];
  const commonTables = before.tables
    .filter((table) => afterTables.has(table))
    .sort(compareStrings);
  for (const table of commonTables) {
    const beforeCols = new Map(
      (before.columns[table] ?? []).map((column) => [column.name, column]),
    );
    const afterCols = new Map(
      (after.columns[table] ?? []).map((column) => [column.name, column]),
    );
    const added = [...afterCols.keys()]
      .filter((name) => !beforeCols.has(name))
      .sort(compareStrings);
    const removed = [...beforeCols.keys()]
      .filter((name) => !afterCols.has(name))
      .sort(compareStrings);
    const typeChanged: ColumnTypeChange[] = [];
    for (const [name, beforeColumn] of beforeCols) {
      const afterColumn = afterCols.get(name);
      if (!afterColumn) continue;
      const beforeType = beforeColumn.type.trim().toUpperCase();
      const afterType = afterColumn.type.trim().toUpperCase();
      if (beforeType !== afterType) {
        typeChanged.push({
          column: name,
          before: beforeColumn.type,
          after: afterColumn.type,
        });
      }
    }
    typeChanged.sort((left, right) => compareStrings(left.column, right.column));
    if (added.length > 0 || removed.length > 0 || typeChanged.length > 0) {
      columnDiffs.push({ table, added, removed, typeChanged });
    }
  }
  return { addedTables, removedTables, columnDiffs };
}

function diffIndexes(before: SnapshotInspection, after: SnapshotInspection): IndexDiff {
  const beforeMap = new Map(before.indexes.map((index) => [index.name, index]));
  const afterMap = new Map(after.indexes.map((index) => [index.name, index]));
  const added = [...afterMap.keys()]
    .filter((name) => !beforeMap.has(name))
    .sort(compareStrings);
  const removed = [...beforeMap.keys()]
    .filter((name) => !afterMap.has(name))
    .sort(compareStrings);
  const changed: Array<{ name: string; before: string; after: string }> = [];
  for (const [name, beforeIndex] of beforeMap) {
    const afterIndex = afterMap.get(name);
    if (!afterIndex) continue;
    if (beforeIndex.sql !== afterIndex.sql) {
      changed.push({ name, before: beforeIndex.sql, after: afterIndex.sql });
    }
  }
  changed.sort((left, right) => compareStrings(left.name, right.name));
  return { added, removed, changed };
}

function diffGraphCounts(before: SnapshotInspection, after: SnapshotInspection): GraphDiff {
  const graphDiff: GraphDiff = {};
  for (const table of SNAPSHOT_INSPECT_TABLES) {
    const beforeCount = before.rowCounts[table];
    const afterCount = after.rowCounts[table];
    const delta =
      beforeCount !== null && afterCount !== null ? afterCount - beforeCount : null;
    graphDiff[table] = { before: beforeCount, after: afterCount, delta };
  }
  return graphDiff;
}

function modelSignature(models: readonly SnapshotVectorModel[]): string[] {
  return models.map(modelKey).sort(compareStrings);
}

/**
 * Compare two snapshots for faithful same-engine query replay.
 *
 * Hard incompatibilities: evidence corpus mismatch, evidence vector
 * embedder/dim or count mismatch, missing required core tables/vector stores,
 * and schema removals or column type changes from `before` to `after`.
 * Additive schema evolution (new tables/columns in `after`) is reported in
 * `schemaDiff` and is compatible because Cortex's schema migrations are
 * additive; index differences are reported but do not change query results.
 */
export function compareSnapshots(
  beforePath: string,
  afterPath: string,
): SnapshotComparison {
  const before = inspectSnapshot(beforePath);
  const after = inspectSnapshot(afterPath);
  return compareInspections(before, after);
}

function compareInspections(
  before: SnapshotInspection,
  after: SnapshotInspection,
): SnapshotComparison {
  const schemaDiff = diffSchemas(before, after);
  const indexDiff = diffIndexes(before, after);
  const graphDiff = diffGraphCounts(before, after);
  const incompatibilities: string[] = [];

  const evidenceCorpusMatch =
    before.evidenceFingerprint !== null &&
    after.evidenceFingerprint !== null &&
    before.evidenceFingerprint === after.evidenceFingerprint &&
    before.evidenceCount === after.evidenceCount;

  if (before.evidenceHashColumn === null) {
    incompatibilities.push("before snapshot has no evidence table or hash column");
  }
  if (after.evidenceHashColumn === null) {
    incompatibilities.push("after snapshot has no evidence table or hash column");
  }
  for (const required of REQUIRED_QUERY_TABLES) {
    if (!before.columns[required]) {
      incompatibilities.push(`required table "${required}" missing from before snapshot`);
    }
    if (!after.columns[required]) {
      incompatibilities.push(`required table "${required}" missing from after snapshot`);
    }
  }
  if (!before.columns["vectors"] && !before.columns["evidence_vectors"]) {
    incompatibilities.push("before snapshot has no evidence vector store");
  }
  if (!after.columns["vectors"] && !after.columns["evidence_vectors"]) {
    incompatibilities.push("after snapshot has no evidence vector store");
  }

  if (!evidenceCorpusMatch) {
    incompatibilities.push(
      `evidence corpus differs: before ${before.evidenceCount} rows ` +
        `(${before.evidenceFingerprint?.slice(0, 16) ?? "none"}), after ` +
        `${after.evidenceCount} rows (${after.evidenceFingerprint?.slice(0, 16) ?? "none"})`,
    );
  }
  if (
    before.evidenceHashColumn !== null &&
    after.evidenceHashColumn !== null &&
    before.evidenceHashColumn !== after.evidenceHashColumn
  ) {
    incompatibilities.push(
      `evidence hash column differs: before ${before.evidenceHashColumn}, after ${after.evidenceHashColumn}`,
    );
  }

  const beforeModels = before.vectorModels.evidence;
  const afterModels = after.vectorModels.evidence;
  const beforeSignatures = modelSignature(beforeModels);
  const afterSignatures = modelSignature(afterModels);
  const embeddersMatch =
    JSON.stringify(distinctSorted(beforeModels.map((model) => model.embedderId))) ===
    JSON.stringify(distinctSorted(afterModels.map((model) => model.embedderId)));
  const dimsMatch =
    JSON.stringify(distinctSorted(beforeModels.map((model) => model.dim))) ===
    JSON.stringify(distinctSorted(afterModels.map((model) => model.dim)));
  const beforeVectorCount = beforeModels.reduce((sum, model) => sum + model.count, 0);
  const afterVectorCount = afterModels.reduce((sum, model) => sum + model.count, 0);
  const vectorCountsMatch = beforeVectorCount === afterVectorCount;

  if (
    JSON.stringify(beforeSignatures) !== JSON.stringify(afterSignatures) ||
    !embeddersMatch ||
    !dimsMatch
  ) {
    incompatibilities.push(
      `evidence vector embedder/dim mismatch: before [${formatModels(beforeModels)}], ` +
        `after [${formatModels(afterModels)}]`,
    );
  }
  if (!vectorCountsMatch) {
    incompatibilities.push(
      `evidence vector count differs: before ${beforeVectorCount}, after ${afterVectorCount}`,
    );
  }

  const beforeEvidenceModels = modelSignature(before.evidenceEmbedderModels);
  const afterEvidenceModels = modelSignature(after.evidenceEmbedderModels);
  if (JSON.stringify(beforeEvidenceModels) !== JSON.stringify(afterEvidenceModels)) {
    incompatibilities.push(
      `evidence metadata embedder/dim mismatch: before [${formatModels(before.evidenceEmbedderModels)}], ` +
        `after [${formatModels(after.evidenceEmbedderModels)}]`,
    );
  }

  for (const table of schemaDiff.removedTables) {
    incompatibilities.push(`table "${table}" exists in before but is missing from after`);
  }
  for (const diff of schemaDiff.columnDiffs) {
    for (const column of diff.removed) {
      incompatibilities.push(
        `column "${diff.table}.${column}" exists in before but is missing from after`,
      );
    }
    for (const change of diff.typeChanged) {
      incompatibilities.push(
        `column "${diff.table}.${change.column}" type changed: ${change.before} → ${change.after}`,
      );
    }
  }

  const schemaIdentical =
    schemaDiff.addedTables.length === 0 &&
    schemaDiff.removedTables.length === 0 &&
    schemaDiff.columnDiffs.length === 0;

  return {
    compatibleForQueryReplay: incompatibilities.length === 0,
    incompatibilities,
    schemaDiff,
    evidenceCorpusMatch,
    graphDiff,
    indexDiff,
    schemaIdentical,
    evidence: {
      beforeFingerprint: before.evidenceFingerprint,
      afterFingerprint: after.evidenceFingerprint,
      beforeCount: before.evidenceCount,
      afterCount: after.evidenceCount,
      beforeHashColumn: before.evidenceHashColumn,
      afterHashColumn: after.evidenceHashColumn,
      vectorModelsBefore: beforeModels,
      vectorModelsAfter: afterModels,
      embeddersMatch,
      dimsMatch,
      vectorCountsMatch,
      normsBefore: before.evidenceVectorStats,
      normsAfter: after.evidenceVectorStats,
    },
  };
}

/* --------------------------------------------------------- directories */

interface ParsedSnapshotFileName {
  fileName: string;
  tier: string;
  suite: string;
  splitHash: string;
}

export function parseSnapshotFileName(fileName: string): ParsedSnapshotFileName | null {
  const match = SNAPSHOT_FILE_PATTERN.exec(fileName);
  if (!match) return null;
  const tier = match[1];
  const suite = match[2];
  const splitHash = match[3];
  if (!tier || !suite || !splitHash) return null;
  // The tier id itself is hyphenated (`tier-a-basic`), so split from the right.
  const suffix = `-${suite}-${splitHash}.sqlite`;
  if (!fileName.endsWith(suffix)) return null;
  const parsedTier = fileName.slice(0, fileName.length - suffix.length);
  if (parsedTier.length === 0) return null;
  return { fileName, tier: parsedTier, suite, splitHash };
}

function listSnapshotFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sqlite"))
    .sort(compareStrings);
}

/**
 * Match two snapshot directories by `<tier>-<suite>-<splitHash>.sqlite` and
 * compare every matched pair. Only basenames and labels are retained so the
 * result can be rendered public-safe.
 */
export function compareSnapshotDirectories(
  beforeDir: string,
  afterDir: string,
): SnapshotDirectoryComparison {
  const beforeFiles = listSnapshotFiles(beforeDir);
  const afterFiles = listSnapshotFiles(afterDir);
  const beforeSet = new Set(beforeFiles);
  const afterSet = new Set(afterFiles);
  const unmatchedBefore = beforeFiles.filter(
    (name) => parseSnapshotFileName(name) === null,
  );
  const unmatchedAfter = afterFiles.filter(
    (name) => parseSnapshotFileName(name) === null,
  );

  const allNames = [...new Set([...beforeFiles, ...afterFiles])].sort(compareStrings);
  const files: SnapshotFileComparison[] = [];
  for (const fileName of allNames) {
    const parsed = parseSnapshotFileName(fileName);
    if (!parsed) continue;
    const beforePresent = beforeSet.has(fileName);
    const afterPresent = afterSet.has(fileName);
    let comparison: SnapshotComparison | null = null;
    if (beforePresent && afterPresent) {
      comparison = compareSnapshots(
        `${beforeDir}/${fileName}`,
        `${afterDir}/${fileName}`,
      );
    }
    files.push({
      fileName,
      tier: parsed.tier,
      suite: parsed.suite,
      splitHash: parsed.splitHash,
      beforePresent,
      afterPresent,
      comparison,
    });
  }

  const matched = files.filter((file) => file.comparison !== null);
  const addedTables = distinctSorted(
    matched.flatMap((file) => file.comparison?.schemaDiff.addedTables ?? []),
  );
  const removedTables = distinctSorted(
    matched.flatMap((file) => file.comparison?.schemaDiff.removedTables ?? []),
  );
  const columnDiffSignatures = distinctSorted(
    matched.flatMap((file) =>
      (file.comparison?.schemaDiff.columnDiffs ?? []).map((diff) => {
        const parts: string[] = [];
        if (diff.added.length > 0) parts.push(`+${diff.added.join("+")}`);
        if (diff.removed.length > 0) parts.push(`-${diff.removed.join("-")}`);
        if (diff.typeChanged.length > 0) {
          parts.push(
            `~${diff.typeChanged
              .map((change) => `${change.column}:${change.before}→${change.after}`)
              .join("+")}`,
          );
        }
        return `${diff.table}(${parts.join(", ")})`;
      }),
    ),
  );

  const summary: SnapshotDirectorySummary = {
    matchedPairs: matched.length,
    compatiblePairs: matched.filter(
      (file) => file.comparison?.compatibleForQueryReplay === true,
    ).length,
    incompatiblePairs: matched.filter(
      (file) => file.comparison?.compatibleForQueryReplay !== true,
    ).length,
    evidenceCorpusMatches: matched.filter(
      (file) => file.comparison?.evidenceCorpusMatch === true,
    ).length,
    schemaIdenticalPairs: matched.filter(
      (file) => file.comparison?.schemaIdentical === true,
    ).length,
    addedTables,
    removedTables,
    columnDiffSignatures,
  };

  return {
    beforeLabel: basename(beforeDir),
    afterLabel: basename(afterDir),
    files,
    unmatchedBefore,
    unmatchedAfter,
    summary,
  };
}

/* ---------------------------------------------------------------- render */

function fmtCount(value: number | null): string {
  return value === null ? "—" : String(value);
}

function fmtDelta(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "0";
  return `${value > 0 ? "+" : ""}${value}`;
}

function fmtNorm(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : value.toFixed(9);
}

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|");
}

function vectorLabel(models: readonly SnapshotVectorModel[]): string {
  if (models.length === 0) return "—";
  return escapeCell(
    models
      .map((model) => `${model.embedderId} (dim ${model.dim}) ×${model.count}`)
      .join(", "),
  );
}

function schemaLabel(comparison: SnapshotComparison): string {
  if (comparison.schemaIdentical) return "identical";
  const parts: string[] = [];
  if (comparison.schemaDiff.addedTables.length > 0) {
    parts.push(`+${comparison.schemaDiff.addedTables.length} table(s)`);
  }
  if (comparison.schemaDiff.removedTables.length > 0) {
    parts.push(`-${comparison.schemaDiff.removedTables.length} table(s)`);
  }
  let addedColumns = 0;
  let removedColumns = 0;
  let typeChanges = 0;
  for (const diff of comparison.schemaDiff.columnDiffs) {
    addedColumns += diff.added.length;
    removedColumns += diff.removed.length;
    typeChanges += diff.typeChanged.length;
  }
  if (addedColumns > 0) parts.push(`+${addedColumns} col(s)`);
  if (removedColumns > 0) parts.push(`-${removedColumns} col(s)`);
  if (typeChanges > 0) parts.push(`~${typeChanges} type(s)`);
  return parts.length > 0 ? parts.join(", ") : "identical";
}

function changedTableSummary(comparison: SnapshotComparison): string {
  const changed: string[] = [];
  for (const table of SNAPSHOT_INSPECT_TABLES) {
    const diff = comparison.graphDiff[table];
    if (!diff) continue;
    if (diff.before === null && diff.after === null) continue;
    if (diff.delta === 0) continue;
    changed.push(`${table} ${fmtCount(diff.before)}→${fmtCount(diff.after)} (${fmtDelta(diff.delta)})`);
  }
  return changed.length === 0 ? "—" : escapeCell(changed.join(", "));
}

/**
 * Public-safe Markdown compatibility matrix. No machine paths are embedded.
 */
export function renderSnapshotCompatMarkdown(
  report: SnapshotDirectoryComparison,
): string {
  const lines: string[] = [];
  const summary = report.summary;

  lines.push("# Snapshot Schema Compatibility & Cross-Version Replay Matrix");
  lines.push("");
  lines.push(
    `Compared \`${escapeCell(report.beforeLabel)}\` (before) vs ` +
      `\`${escapeCell(report.afterLabel)}\` (after), matched by ` +
      "`<tier>-<suite>-<splitHash>.sqlite`.",
  );
  lines.push("");
  lines.push(
    `${summary.matchedPairs} matched snapshot pair(s): ` +
      `${summary.compatiblePairs} compatible for query replay, ` +
      `${summary.incompatiblePairs} incompatible; ` +
      `${summary.evidenceCorpusMatches}/${summary.matchedPairs} carry identical evidence corpora; ` +
      `${summary.schemaIdenticalPairs}/${summary.matchedPairs} are schema-identical.`,
  );
  lines.push("");
  if (report.unmatchedBefore.length > 0) {
    lines.push(
      `Unmatched/unparsed files in before: ${report.unmatchedBefore.map((name) => `\`${escapeCell(name)}\``).join(", ")}.`,
    );
  }
  if (report.unmatchedAfter.length > 0) {
    lines.push(
      `Unmatched/unparsed files in after: ${report.unmatchedAfter.map((name) => `\`${escapeCell(name)}\``).join(", ")}.`,
    );
  }
  if (report.unmatchedBefore.length > 0 || report.unmatchedAfter.length > 0) {
    lines.push("");
  }

  lines.push("## Compatibility matrix");
  lines.push("");
  lines.push(
    "| File | Tier | Suite | Split hash | Before | After | Evidence corpus | Evidence vectors (embedder / dim × count) | Schema | Compatible | Changed row counts |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const file of report.files) {
    if (!file.comparison) {
      lines.push(
        `| \`${escapeCell(file.fileName)}\` | \`${escapeCell(file.tier)}\` | \`${escapeCell(file.suite)}\` | \`${file.splitHash}\` | ` +
          `${file.beforePresent ? "present" : "missing"} | ${file.afterPresent ? "present" : "missing"} | — | — | — | no (unmatched) | — |`,
      );
      continue;
    }
    const comparison = file.comparison;
    const fingerprint =
      comparison.evidence.beforeFingerprint ?? comparison.evidence.afterFingerprint;
    const corpusCell =
      comparison.evidenceCorpusMatch
        ? `match (\`${(fingerprint ?? "").slice(0, 12)}…\`, ${comparison.evidence.afterCount} rows)`
        : `MISMATCH (${comparison.evidence.beforeCount} → ${comparison.evidence.afterCount} rows)`;
    const vectorCell =
      comparison.evidence.embeddersMatch &&
      comparison.evidence.dimsMatch &&
      comparison.evidence.vectorCountsMatch
        ? vectorLabel(comparison.evidence.vectorModelsAfter)
        : `${vectorLabel(comparison.evidence.vectorModelsBefore)} → ${vectorLabel(comparison.evidence.vectorModelsAfter)}`;
    lines.push(
      `| \`${escapeCell(file.fileName)}\` | \`${escapeCell(file.tier)}\` | \`${escapeCell(file.suite)}\` | \`${file.splitHash}\` | ` +
        `${file.beforePresent ? "present" : "missing"} | ${file.afterPresent ? "present" : "missing"} | ` +
        `${corpusCell} | ${vectorCell} | ${schemaLabel(comparison)} | ` +
        `${comparison.compatibleForQueryReplay ? "yes" : "NO"} | ${changedTableSummary(comparison)} |`,
    );
  }
  lines.push("");

  const incompatibilities: Array<{ file: SnapshotFileComparison; reasons: string[] }> = [];
  for (const file of report.files) {
    if (file.comparison && file.comparison.incompatibilities.length > 0) {
      incompatibilities.push({
        file,
        reasons: file.comparison.incompatibilities,
      });
    }
  }
  lines.push("## Incompatibilities");
  lines.push("");
  if (incompatibilities.length === 0) {
    lines.push("_No incompatibilities detected._");
  } else {
    for (const entry of incompatibilities) {
      lines.push(
        `- \`${escapeCell(entry.file.fileName)}\`: ${entry.reasons.map((reason) => escapeCell(reason)).join("; ")}`,
      );
    }
  }
  lines.push("");

  lines.push("## Schema evolution (aggregate)");
  lines.push("");
  if (summary.addedTables.length === 0 && summary.removedTables.length === 0 && summary.columnDiffSignatures.length === 0) {
    lines.push("_Schemas are identical across all matched pairs._");
  } else {
    lines.push(
      `- Added tables in after: ${summary.addedTables.length === 0 ? "—" : summary.addedTables.map((name) => `\`${escapeCell(name)}\``).join(", ")}`,
    );
    lines.push(
      `- Removed tables in after: ${summary.removedTables.length === 0 ? "—" : summary.removedTables.map((name) => `\`${escapeCell(name)}\``).join(", ")}`,
    );
    if (summary.columnDiffSignatures.length > 0) {
      lines.push("- Column diffs (before → after):");
      for (const signature of summary.columnDiffSignatures) {
        lines.push(`  - \`${escapeCell(signature)}\``);
      }
    }
    lines.push(
      "- Additive tables/columns are schema-compatible because Cortex migrations are additive; removed tables/columns and type changes are incompatibilities.",
    );
  }
  lines.push("");

  lines.push("## Evidence vector statistics");
  lines.push("");
  lines.push(
    "| Tier | Suite | Split hash | Vectors before | Vectors after | Mean norm before | Mean norm after |",
  );
  lines.push("|---|---|---|---|---|---|---|");
  let printedVectorStats = false;
  for (const file of report.files) {
    if (!file.comparison) continue;
    const comparison = file.comparison;
    const beforeStats = comparison.evidence.normsBefore;
    const afterStats = comparison.evidence.normsAfter;
    if (!beforeStats && !afterStats) continue;
    printedVectorStats = true;
    lines.push(
      `| \`${escapeCell(file.tier)}\` | \`${escapeCell(file.suite)}\` | \`${file.splitHash}\` | ` +
        `${beforeStats?.count ?? "—"} | ${afterStats?.count ?? "—"} | ` +
        `${fmtNorm(beforeStats?.meanNorm)} | ${fmtNorm(afterStats?.meanNorm)} |`,
    );
  }
  if (!printedVectorStats) {
    lines.push("| — | — | — | — | — | — | — |");
  }
  lines.push("");

  lines.push("## Cross-lingual focus (`crosslingual_semantic`)");
  lines.push("");
  const crosslingual = report.files.filter((file) => file.suite === "crosslingual_semantic");
  if (crosslingual.length === 0) {
    lines.push("_No `crosslingual_semantic` snapshots were present._");
  } else {
    for (const file of crosslingual) {
      lines.push(
        `### \`${escapeCell(file.tier)}\` · \`${file.splitHash}\``,
      );
      lines.push("");
      if (!file.comparison) {
        lines.push("- Missing on one side of the comparison.");
        lines.push("");
        continue;
      }
      const comparison = file.comparison;
      lines.push(
        `- Evidence corpus: ${comparison.evidenceCorpusMatch ? "identical" : "DIFFERENT"} ` +
          `(${comparison.evidence.beforeCount} → ${comparison.evidence.afterCount} rows; ` +
          `sha256 \`${comparison.evidence.beforeFingerprint?.slice(0, 16) ?? "none"}\` → ` +
          `\`${comparison.evidence.afterFingerprint?.slice(0, 16) ?? "none"}\`).`,
      );
      lines.push(
        `- Evidence embedder/dim: before ${vectorLabel(comparison.evidence.vectorModelsBefore)}, ` +
          `after ${vectorLabel(comparison.evidence.vectorModelsAfter)}; ` +
          `embedders ${comparison.evidence.embeddersMatch ? "match" : "MISMATCH"}, ` +
          `dims ${comparison.evidence.dimsMatch ? "match" : "MISMATCH"}.`,
      );
      lines.push(
        `- Evidence vector norms: before mean ${fmtNorm(comparison.evidence.normsBefore?.meanNorm)} ` +
          `(min ${fmtNorm(comparison.evidence.normsBefore?.minNorm)}, max ${fmtNorm(comparison.evidence.normsBefore?.maxNorm)}), ` +
          `after mean ${fmtNorm(comparison.evidence.normsAfter?.meanNorm)} ` +
          `(min ${fmtNorm(comparison.evidence.normsAfter?.minNorm)}, max ${fmtNorm(comparison.evidence.normsAfter?.maxNorm)}).`,
      );
      lines.push(
        `- Schema: ${schemaLabel(comparison)}; compatible for query replay: ${comparison.compatibleForQueryReplay ? "yes" : "NO"}.`,
      );
      lines.push("");
      lines.push("| Table | Before | After | Δ |");
      lines.push("|---|---|---|---|");
      for (const table of SNAPSHOT_INSPECT_TABLES) {
        const diff = comparison.graphDiff[table];
        if (!diff) continue;
        lines.push(
          `| \`${table}\` | ${fmtCount(diff.before)} | ${fmtCount(diff.after)} | ${fmtDelta(diff.delta)} |`,
        );
      }
      lines.push("");
    }
  }

  lines.push("## Row-count diffs (all files)");
  lines.push("");
  lines.push("| File | Table | Before | After | Δ |");
  lines.push("|---|---|---|---|---|");
  let printedDiffs = false;
  for (const file of report.files) {
    if (!file.comparison) continue;
    for (const table of SNAPSHOT_INSPECT_TABLES) {
      const diff = file.comparison.graphDiff[table];
      if (!diff) continue;
      if (diff.before === null && diff.after === null) continue;
      if (diff.delta === 0) continue;
      printedDiffs = true;
      lines.push(
        `| \`${escapeCell(file.fileName)}\` | \`${table}\` | ${fmtCount(diff.before)} | ` +
          `${fmtCount(diff.after)} | ${fmtDelta(diff.delta)} |`,
      );
    }
  }
  if (!printedDiffs) {
    lines.push("| — | — | — | — | — |");
  }
  lines.push("");

  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- Evidence corpus fingerprint is SHA-256 over sorted `(evidence.id, evidence payload hash)` pairs " +
      "(`payload_hash` when present, otherwise `content_hash`).",
  );
  lines.push(
    "- `evidence_vectors` / `belief_vectors` map to dedicated tables when present, otherwise to `vectors` filtered by `owner_type`.",
  );
  lines.push(
    "- Row-count diffs describe graph enrichment drift; they do not block query replay when the evidence corpus and vector space match.",
  );
  lines.push("- No machine paths are embedded in this report.");
  lines.push("");
  return lines.join("\n");
}

/* --------------------------------------------------------------------- CLI */

export function parseSnapshotCompatCliArgs(
  argv: readonly string[],
): SnapshotCompatCliOptions {
  const values = new Map<string, string>();
  let json = false;
  const valueFlags = new Set(["--before-dir", "--after-dir", "--out"]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (!valueFlags.has(arg)) {
      throw new Error(`Unknown argument "${arg}"`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Flag "${arg}" requires a value`);
    }
    values.set(arg, value);
    index += 1;
  }
  const beforeDir = values.get("--before-dir");
  const afterDir = values.get("--after-dir");
  if (!beforeDir || !afterDir) {
    throw new Error(
      "Usage: snapshot-compat.ts --before-dir <dir> --after-dir <dir> [--out <p>] [--json]",
    );
  }
  const result: SnapshotCompatCliOptions = { beforeDir, afterDir, json };
  const out = values.get("--out");
  if (out !== undefined) result.out = out;
  return result;
}

function resolveOutPaths(out: string): { jsonPath: string; markdownPath: string } {
  if (out.endsWith(".json")) {
    return { jsonPath: out, markdownPath: out.replace(/\.json$/u, ".md") };
  }
  if (out.endsWith(".md")) {
    return { jsonPath: out.replace(/\.md$/u, ".json"), markdownPath: out };
  }
  return { jsonPath: `${out}.json`, markdownPath: `${out}.md` };
}

export function runSnapshotCompatCli(argv: readonly string[]): {
  result: SnapshotDirectoryComparison;
  markdown: string;
  json: string;
  written?: { jsonPath: string; markdownPath: string };
} {
  const options = parseSnapshotCompatCliArgs(argv);
  const result = compareSnapshotDirectories(options.beforeDir, options.afterDir);
  const markdown = renderSnapshotCompatMarkdown(result);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const leaks = [...new Set([...findLeaks(json), ...findLeaks(markdown)])];
  if (leaks.length > 0) {
    throw new Error(`Public-safety leak guard rejected output: ${leaks.join(", ")}`);
  }
  if (MACHINE_PATH_PATTERN.test(json) || MACHINE_PATH_PATTERN.test(markdown)) {
    throw new Error("Public-safety guard rejected a machine-specific path in the output");
  }
  let written: { jsonPath: string; markdownPath: string } | undefined;
  if (options.out) {
    const paths = resolveOutPaths(options.out);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    mkdirSync(dirname(paths.markdownPath), { recursive: true });
    writeFileSync(paths.jsonPath, json, "utf8");
    writeFileSync(paths.markdownPath, markdown, "utf8");
    written = paths;
  }
  return written ? { result, markdown, json, written } : { result, markdown, json };
}

function main(): void {
  const argv = process.argv.slice(2);
  const options = parseSnapshotCompatCliArgs(argv);
  const output = runSnapshotCompatCli(argv);
  if (options.json) {
    process.stdout.write(output.json);
  } else {
    process.stdout.write(output.markdown);
  }
}

if (import.meta.main) {
  main();
}
