/**
 * Anthropic Contextual Retrieval — the two context legs.
 *
 * Contextual Retrieval indexes a *model-written context header* for every
 * chunk instead of the raw chunk alone, so a lexical or dense query can find a
 * parent evidence row through words that never appear in `evidence.content`.
 * The index itself lives in `evidence_context` (+ `evidence_context_fts`),
 * which `EnrichmentStore` owns; this module only *reads* it.
 *
 * Strictly additive: nothing here reads or modifies `evidence.content`, and
 * every row that leaves this module is filtered by the caller's
 * `visibleEvidenceIds` set and by the requested `scope_id`. A retracted,
 * cross-scope or otherwise invisible evidence id can therefore never leak out
 * of either leg, even when the context text itself mentions it.
 *
 * Both legs return the same `ContextHit` shape so the fusion layer can treat
 * contextual lexical and contextual dense candidates identically.
 */

import {
  bytesToFloat32,
  bytesToUint32,
  cosineFloat32,
  hammingDistance,
  quantizeBinary,
} from "./embedder.ts";
import type { DatabaseHandle } from "./sqlite.ts";

const DEFAULT_FTS_LIMIT = 30;
const DEFAULT_DENSE_TOP_K = 30;
const DEFAULT_MIN_COSINE = 0.4;
const MAX_QUERY_TOKENS = 16;
const FTS_OVERSAMPLE_FACTOR = 3;
const FTS_OVERSAMPLE_FLOOR = 60;
const DENSE_SHORTLIST_FACTOR = 8;
const DENSE_SHORTLIST_FLOOR = 64;
const MIN_BM25_SCORE = 0.0001;

/** FTS5 boolean operators that must never reach the MATCH expression verbatim. */
const FTS_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

export interface ContextHit {
  evidenceId: string;
  score: number;
  contextText: string;
  source: "fts" | "dense";
}

export interface SearchContextFtsOptions {
  scopeId: string;
  queryTokens: readonly string[];
  visibleEvidenceIds: ReadonlySet<string>;
  limit?: number;
  /**
   * Optional request eligibility set (label / event-interval restricted
   * reads). When present it is pushed into the SQL WHERE clause before the
   * bounded LIMIT so ineligible context rows cannot consume the arm cap.
   */
  eligibleIds?: ReadonlySet<string>;
}

export interface SearchContextDenseOptions {
  scopeId: string;
  embedderId: string;
  queryVector: Float32Array;
  visibleEvidenceIds: ReadonlySet<string>;
  topK?: number;
  minCosine?: number;
}

interface ContextFtsRow {
  evidence_id: string;
  scope_id: string;
  context_text: string;
  raw_bm25: number;
}

interface ContextVectorRow {
  evidence_id: string;
  scope_id: string;
  context_text: string;
  float: Uint8Array | null;
}

/** Binary-code projection of one context row (stage 1 of the dense scan). */
interface ContextBinaryRow {
  evidence_id: string;
  binary: Uint8Array | null;
}

/** SQLite's default is 999 bound variables; stay well under it. */
const IN_CHUNK_SIZE = 200;

interface DenseCandidate {
  evidenceId: string;
  distance: number;
}

function tableExists(db: DatabaseHandle, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(table);
  return Boolean(row);
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareHits(a: ContextHit, b: ContextHit): number {
  return b.score === a.score ? compareIds(a.evidenceId, b.evidenceId) : b.score - a.score;
}

/** Non-negative integer clamp for caller-supplied limits. */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Turn caller-supplied query tokens into one safe FTS5 MATCH expression.
 *
 * Every token is folded, split on non-word punctuation (so `foo:bar*` cannot
 * leave an unbalanced quote, a column filter or a prefix operator behind), the
 * bare boolean operators are dropped, the remaining pieces are deduped and
 * capped, and each piece is emitted as a *quoted phrase*. The result is joined
 * with ` OR ` because a context header usually shares only part of the query.
 */
function sanitizeFtsTokens(queryTokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  if (!Array.isArray(queryTokens)) return tokens;
  for (const raw of queryTokens) {
    if (typeof raw !== "string") continue;
    const folded = raw
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}_]+/gu, " ");
    for (const piece of folded.split(/\s+/u)) {
      if (piece.length === 0) continue;
      if (FTS_OPERATORS.has(piece.toUpperCase())) continue;
      const key = piece.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.push(piece);
      if (tokens.length >= MAX_QUERY_TOKENS) return tokens;
    }
  }
  return tokens;
}

function buildMatchExpression(tokens: readonly string[]): string {
  return tokens.map((token) => `"${token}"`).join(" OR ");
}

/**
 * Lexical (BM25) leg over `evidence_context_fts`.
 *
 * Results are returned as positive scores (`bm25()` is negative in SQLite),
 * strictly restricted to `options.visibleEvidenceIds` and to rows stamped with
 * `options.scopeId`. A missing table (older database, enrichment never ran)
 * yields `[]` instead of throwing.
 */
export function searchEvidenceContextFts(
  db: DatabaseHandle,
  options: SearchContextFtsOptions,
): ContextHit[] {
  const scopeId = typeof options.scopeId === "string" ? options.scopeId.trim() : "";
  if (scopeId.length === 0) return [];
  const tokens = sanitizeFtsTokens(options.queryTokens);
  if (tokens.length === 0) return [];
  const limit = normalizeLimit(options.limit, DEFAULT_FTS_LIMIT);
  if (limit === 0) return [];
  const fetchLimit = Math.max(limit * FTS_OVERSAMPLE_FACTOR, FTS_OVERSAMPLE_FLOOR);
  const visible = options.visibleEvidenceIds;
  if (!visible || visible.size === 0) return [];

  if (!tableExists(db, "evidence_context_fts") || !tableExists(db, "evidence_context")) return [];

  let rows: ContextFtsRow[];
  try {
    if (options.eligibleIds !== undefined) {
      if (options.eligibleIds.size === 0) return [];
      const eligibleJson = JSON.stringify([...options.eligibleIds]);
      rows = db
        .prepare(
          `SELECT evidence_context_fts.evidence_id AS evidence_id,
                  evidence_context_fts.scope_id AS scope_id,
                  c.context_text AS context_text,
                  bm25(evidence_context_fts) AS raw_bm25
           FROM evidence_context_fts
           JOIN evidence_context c ON c.evidence_id = evidence_context_fts.evidence_id
           WHERE evidence_context_fts.scope_id = ? AND evidence_context_fts MATCH ?
             AND evidence_context_fts.evidence_id IN (SELECT value FROM json_each(?))
           ORDER BY bm25(evidence_context_fts) ASC
           LIMIT ?`,
        )
        .all<ContextFtsRow>(scopeId, buildMatchExpression(tokens), eligibleJson, fetchLimit);
    } else {
      rows = db
        .prepare(
          `SELECT evidence_context_fts.evidence_id AS evidence_id,
                  evidence_context_fts.scope_id AS scope_id,
                  c.context_text AS context_text,
                  bm25(evidence_context_fts) AS raw_bm25
           FROM evidence_context_fts
           JOIN evidence_context c ON c.evidence_id = evidence_context_fts.evidence_id
           WHERE evidence_context_fts.scope_id = ? AND evidence_context_fts MATCH ?
           ORDER BY bm25(evidence_context_fts) ASC
           LIMIT ?`,
        )
        .all<ContextFtsRow>(scopeId, buildMatchExpression(tokens), fetchLimit);
    }
  } catch {
    return [];
  }

  const hits: ContextHit[] = [];
  for (const row of rows) {
    if (!row) continue;
    if (typeof row.evidence_id !== "string" || row.evidence_id.length === 0) continue;
    if (row.scope_id !== scopeId) continue;
    if (!visible.has(row.evidence_id)) continue;
    const raw =
      typeof row.raw_bm25 === "number" && Number.isFinite(row.raw_bm25) ? row.raw_bm25 : 0;
    const score = Math.max(MIN_BM25_SCORE, -raw);
    hits.push({
      evidenceId: row.evidence_id,
      score,
      contextText: typeof row.context_text === "string" ? row.context_text : "",
      source: "fts",
    });
  }

  hits.sort(compareHits);
  return hits.slice(0, limit);
}

/**
 * Dense leg over `evidence_context` using the two-stage pattern the rest of the
 * engine uses: a binary Hamming shortlist, then an exact Float32 cosine rescore
 * of that shortlist. Rows from a different embedder or width are never
 * compared (stamped-embedder rule), and only visible, in-scope evidence with
 * `score >= minCosine` survives.
 */
export function searchEvidenceContextDense(
  db: DatabaseHandle,
  options: SearchContextDenseOptions,
): ContextHit[] {
  const scopeId = typeof options.scopeId === "string" ? options.scopeId.trim() : "";
  const embedderId = typeof options.embedderId === "string" ? options.embedderId.trim() : "";
  const queryVector = options.queryVector;
  if (scopeId.length === 0 || embedderId.length === 0) return [];
  if (!(queryVector instanceof Float32Array) || queryVector.length === 0) return [];
  const topK = normalizeLimit(options.topK, DEFAULT_DENSE_TOP_K);
  if (topK === 0) return [];
  const minCosine =
    typeof options.minCosine === "number" && Number.isFinite(options.minCosine)
      ? options.minCosine
      : DEFAULT_MIN_COSINE;
  const visible = options.visibleEvidenceIds;
  if (!visible || visible.size === 0) return [];

  if (!tableExists(db, "evidence_context")) return [];

  // ---- stage 1: binary Hamming shortlist over visible, in-scope rows ----
  //
  // Doc 21 §1.1: project only `(evidence_id, binary)` over the
  // `(scope, embedder, dim)` partition. The 8 KiB `float` blob (and the
  // `context_text`) of every in-scope row used to be read here just to be
  // thrown away for all but the shortlist; now the blob is fetched by PK only
  // for the candidates that survive the Hamming pass.
  const queryBinary = quantizeBinary(queryVector);
  const shortlistLimit = Math.max(topK * DENSE_SHORTLIST_FACTOR, DENSE_SHORTLIST_FLOOR);
  let rows: ContextBinaryRow[];
  try {
    rows = db
      .prepare(
        `SELECT evidence_id, binary
         FROM evidence_context
         WHERE scope_id = ? AND embedder_id = ? AND dim = ?
           AND binary IS NOT NULL`,
      )
      .all<ContextBinaryRow>(scopeId, embedderId, queryVector.length);
  } catch {
    return [];
  }

  const candidates: DenseCandidate[] = [];
  for (const row of rows) {
    if (!row) continue;
    if (typeof row.evidence_id !== "string" || row.evidence_id.length === 0) continue;
    if (!visible.has(row.evidence_id)) continue;
    const binary = row.binary;
    if (!(binary instanceof Uint8Array)) continue;
    candidates.push({
      evidenceId: row.evidence_id,
      distance: hammingDistance(queryBinary, bytesToUint32(binary)),
    });
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) =>
    a.distance === b.distance ? compareIds(a.evidenceId, b.evidenceId) : a.distance - b.distance,
  );
  const shortlisted = candidates.slice(0, shortlistLimit);

  // ---- stage 2: exact Float32 cosine rescore of the shortlist ----
  //
  // One indexed PK read per 200 shortlisted ids returns exactly the columns
  // the rescore needs (`context_text` for the hit, `float` for the cosine).
  // The lookup is keyed on the PRIMARY KEY alone: adding `scope_id` to the
  // WHERE clause lets the planner prefer the scope index and re-scan the
  // partition per chunk instead of seeking. Scope is re-checked in JS instead,
  // so a cross-scope id can never leak even if one was handed in.
  const vectors = new Map<string, ContextVectorRow>();
  for (let offset = 0; offset < shortlisted.length; offset += IN_CHUNK_SIZE) {
    const batch = shortlisted
      .slice(offset, offset + IN_CHUNK_SIZE)
      .map((candidate) => candidate.evidenceId);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => "?").join(", ");
    const fetched = db
      .prepare(
        `SELECT evidence_id, scope_id, context_text, float
         FROM evidence_context
         WHERE evidence_id IN (${placeholders})`,
      )
      .all<ContextVectorRow>(...batch);
    for (const row of fetched) {
      if (typeof row.evidence_id !== "string") continue;
      if (row.scope_id !== scopeId) continue;
      vectors.set(row.evidence_id, row);
    }
  }

  const hits: ContextHit[] = [];
  for (const candidate of shortlisted) {
    const row = vectors.get(candidate.evidenceId);
    if (!row) continue;
    const float = row.float;
    if (!(float instanceof Uint8Array)) continue;
    const cosine = cosineFloat32(queryVector, bytesToFloat32(float));
    if (!Number.isFinite(cosine)) continue;
    if (cosine < minCosine) continue;
    if (!visible.has(candidate.evidenceId)) continue;
    hits.push({
      evidenceId: candidate.evidenceId,
      score: cosine,
      contextText: typeof row.context_text === "string" ? row.context_text : "",
      source: "dense",
    });
  }

  hits.sort(compareHits);
  return hits.slice(0, topK);
}
