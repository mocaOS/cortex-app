/**
 * Wave 27F — LightRAG / LazyGraphRAG dual-level community summary retrieval.
 *
 * Graph RAG answers a *local* question from chunks and a *global* question from
 * community summaries. LightRAG's contribution is that both levels share one
 * query: it runs a low-level (entity/chunk) and a high-level (community
 * summary) retrieval pass and fuses them, instead of choosing one up front.
 * LazyGraphRAG adds the cost argument — do not pre-summarise the whole graph,
 * summarise the communities a query actually touches.
 *
 * This module is the high-level half of that pair, kept deliberately small so
 * the engine can compose it with the evidence legs:
 *
 * - `searchCommunityIndex` runs two legs over **one** scope: a lexical FTS5
 *   leg over `community_summaries_fts` and, when a query vector is supplied, a
 *   dense leg over `community_summary_vectors`. Legs are unioned, never mixed
 *   across scopes, and every hit is provenance-checked against the caller's
 *   visible evidence set before it is allowed to score.
 * - `liftCommunityEvidenceRoundRobin` turns those summary hits into evidence
 *   ids, walking the communities round-by-round so three plausible communities
 *   each contribute their best chunk instead of the single top community
 *   monopolising every slot (the "one community eats the context budget" bug).
 *
 * Safety rules that must not regress:
 *
 * - a retracted (invisible) evidence id can never appear in `evidenceIds`, and
 *   a community whose *entire* provenance is invisible is dropped — a summary
 *   about forgotten documents is an answer the user asked to forget;
 * - vectors are only compared when `(scope_id, embedder_id, dim)` all match
 *   exactly (the stamped-embedder rule in `embedder.ts`);
 * - a missing FTS/vector table degrades to "no hits from that leg", never a
 *   thrown error into the retrieval pipeline;
 * - every returned number is finite.
 */

import {
  bytesToFloat32,
  bytesToUint32,
  cosineFloat32,
  popcount32,
  quantizeBinary,
} from "./embedder.ts";
import { minMaxNormalize } from "./fusion.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";

const DEFAULT_TOP_K = 8;
const DEFAULT_MIN_COSINE = 0.35;
const DEFAULT_MAX_EVIDENCE = 16;
const DEFAULT_MAX_PER_COMMUNITY = 3;
const DEFAULT_ROUND_DECAY = 0.85;

/** Row cap for the FTS leg; the final slice is `topK`, this only bounds work. */
const FTS_ROW_LIMIT = 200;
/** `IN (...)` batch size for the summary/filter load. */
const ID_CHUNK = 400;
/** Blend weights: dense dominates, lexical corroborates. */
const DENSE_WEIGHT = 0.6;
const FTS_WEIGHT = 0.4;
/** A lexical-only hit is real but weaker than a dense one. */
const FTS_ONLY_WEIGHT = 0.75;
/** Cap on distinct query tokens handed to FTS5. */
const MAX_FTS_TOKENS = 32;
/**
 * Dense leg scan bound. At or below this many stored community vectors the
 * exact Float32 cosine scan is cheap enough (and stays byte-identical to the
 * original loop). Above it, stage 1 shortlists by sign-bit Hamming distance
 * before stage 2 decodes exact Float32 vectors for the shortlist only.
 */
const DENSE_EXACT_SCAN_LIMIT = 128;
const DENSE_SHORTLIST_MIN = 64;
const DENSE_SHORTLIST_MULTIPLIER = 8;

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface CommunitySearchHit {
  communityId: string;
  title: string;
  summary: string;
  /** Final blended score in `[0, 1]` for the normal case. */
  score: number;
  /** Raw positive lexical leg score (`-bm25`), `0` when the FTS leg missed. */
  ftsScore: number;
  /** Raw cosine similarity from the dense leg, `0` when it missed. */
  denseScore: number;
  /** Provenance, filtered to ids present in `visibleEvidenceIds`. */
  evidenceIds: string[];
  /** Entity/chunk count recorded on the summary at build time. */
  size: number;
}

export interface SearchCommunityIndexOptions {
  scopeId: string;
  queryTokens: readonly string[];
  /** Every returned evidence id must be in here; strict visibility guard. */
  visibleEvidenceIds: ReadonlySet<string>;
  /** Required for the dense leg; vectors from other embedders never match. */
  embedderId?: string;
  /** Required for the dense leg; its `length` is the required stored `dim`. */
  queryVector?: Float32Array;
  /** Final hit cap (default 8). */
  topK?: number;
  /** Dense-leg cosine floor (default 0.35). */
  minCosine?: number;
}

export interface CommunityEvidenceLift {
  evidenceId: string;
  score: number;
  communityId: string;
  round: number;
}

// ---------------------------------------------------------------------------
// Internal row shapes
// ---------------------------------------------------------------------------

interface CommunitySummaryRow {
  community_id: string;
  title: string;
  summary: string;
  evidence_ids_json: string;
  size: number;
}

interface FtsRow {
  community_id: string;
  rank: number;
}

interface VectorRow {
  community_id: string;
  binary?: Uint8Array | null;
  float: Uint8Array | null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function parseEvidenceIds(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of parsed) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Reduce raw query tokens to FTS5-safe *quoted* operands.
 *
 * Each surviving token is emitted as a double-quoted phrase, so a token that
 * happens to be an FTS5 keyword (`OR`, `NOT`, `NEAR`) or carries syntax
 * characters (`:`, `^`, `*`, `-`, parentheses) is read as text, never as
 * query syntax. Embedded quotes are stripped and tokens with no letter or
 * digit left (pure punctuation such as `***`) are dropped, because `""` is an
 * FTS5 syntax error.
 */
function sanitizeFtsTokens(tokens: readonly string[]): string[] {
  if (!Array.isArray(tokens)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    if (typeof token !== "string") continue;
    const cleaned = token
      .replace(/["']/gu, " ")
      .replace(/[\u0000-\u001f]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned.length === 0) continue;
    if (!/[\p{L}\p{N}]/u.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_FTS_TOKENS) break;
  }
  return out;
}

function normalizeTopK(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TOP_K;
  return Math.max(0, Math.floor(value));
}

function normalizeMinCosine(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MIN_COSINE;
  return value;
}

function normalizeCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizeRoundDecay(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_ROUND_DECAY;
  return value;
}

// ---------------------------------------------------------------------------
// Retrieval legs
// ---------------------------------------------------------------------------

/**
 * Lexical leg: quoted `OR` tokens over the summary/title/entity mirror.
 *
 * Scores stay positive (`max(0, -bm25)`), keep the best row per community, and
 * a missing or unreadable FTS table contributes nothing rather than throwing.
 */
function ftsLeg(
  db: DatabaseHandle,
  scopeId: string,
  queryTokens: readonly string[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const tokens = sanitizeFtsTokens(queryTokens);
  if (tokens.length === 0) return scores;
  const expression = tokens.map((token) => `"${token}"`).join(" OR ");
  let rows: FtsRow[];
  try {
    rows = db
      .prepare(
        `SELECT community_id, bm25(community_summaries_fts, 0.0, 0.0, 1.0) AS rank
         FROM community_summaries_fts
         WHERE community_summaries_fts MATCH ? AND scope_id = ?
         ORDER BY rank ASC
         LIMIT ${FTS_ROW_LIMIT}`,
      )
      .all<FtsRow>(...bindParams([expression, scopeId]));
  } catch {
    // Missing virtual table or an expression FTS5 still rejects: no lexical leg.
    return scores;
  }
  for (const row of rows) {
    if (typeof row.community_id !== "string" || row.community_id.length === 0) continue;
    const rank = Number(row.rank);
    if (!Number.isFinite(rank)) continue;
    const score = Math.max(0, -rank);
    if (score <= 0) continue;
    const prior = scores.get(row.community_id);
    if (prior === undefined || score > prior) scores.set(row.community_id, score);
  }
  return scores;
}

/**
 * Dense leg: exact `(scope_id, embedder_id, dim)` match, then cosine.
 *
 * The strict triple is the stamped-embedder rule: a vector produced by another
 * model (or another width of the same model) is a different space and is never
 * compared against this query vector. Vectors below `minCosine` are dropped.
 */
function denseLeg(
  db: DatabaseHandle,
  scopeId: string,
  embedderId: string,
  queryVector: Float32Array,
  minCosine: number,
  topK: number,
): Map<string, number> {
  const scores = new Map<string, number>();
  const dim = queryVector.length;
  if (dim === 0) return scores;
  let rows: VectorRow[];
  try {
    rows = db
      .prepare(
        `SELECT community_id, binary, float FROM community_summary_vectors
         WHERE scope_id = ? AND embedder_id = ? AND dim = ?`,
      )
      .all<VectorRow>(...bindParams([scopeId, embedderId, dim]));
  } catch {
    return scores;
  }
  const scoreRow = (row: VectorRow): void => {
    if (typeof row.community_id !== "string" || row.community_id.length === 0) return;
    if (!(row.float instanceof Uint8Array)) return;
    if (row.float.byteLength < dim * 4) return;
    const vector = bytesToFloat32(row.float);
    if (vector.length !== dim) return;
    const cosine = cosineFloat32(queryVector, vector);
    if (!Number.isFinite(cosine)) return;
    if (cosine < minCosine) return;
    const prior = scores.get(row.community_id);
    if (prior === undefined || cosine > prior) scores.set(row.community_id, cosine);
  };

  if (rows.length <= DENSE_EXACT_SCAN_LIMIT) {
    // Exact scan path: unchanged from the original implementation.
    for (const row of rows) scoreRow(row);
    return scores;
  }

  // Stage 1: binary sign-bit Hamming shortlist. Rows carry a stored `binary`
  // BLOB; a missing/short BLOB falls back to quantizing that row's float.
  const words = Math.max(1, Math.ceil(dim / 32));
  const queryBits = quantizeBinary(queryVector);
  const shortlistSize = Math.max(topK * DENSE_SHORTLIST_MULTIPLIER, DENSE_SHORTLIST_MIN);
  const candidates: Array<{
    row: VectorRow;
    distance: number;
    communityId: string;
    index: number;
  }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) continue;
    if (typeof row.community_id !== "string" || row.community_id.length === 0) continue;
    if (!(row.float instanceof Uint8Array)) continue;
    if (row.float.byteLength < dim * 4) continue;
    let bits: Uint32Array | null = null;
    if (row.binary instanceof Uint8Array && row.binary.byteLength >= words * 4) {
      const decoded = bytesToUint32(row.binary);
      if (decoded.length >= words) bits = decoded;
    }
    if (!bits) {
      const vector = bytesToFloat32(row.float);
      if (vector.length !== dim) continue;
      bits = quantizeBinary(vector);
    }
    let distance = 0;
    for (let w = 0; w < words; w += 1) {
      distance += popcount32((bits[w] ?? 0) ^ (queryBits[w] ?? 0));
    }
    candidates.push({
      row,
      distance,
      communityId: row.community_id,
      index,
    });
  }
  // Deterministic order: Hamming asc, communityId asc, then source row order.
  candidates.sort(
    (a, b) =>
      a.distance - b.distance ||
      compareIds(a.communityId, b.communityId) ||
      a.index - b.index,
  );
  const shortlist = candidates.slice(0, Math.max(1, Math.min(shortlistSize, candidates.length)));

  // Stage 2: exact Float32 cosine on the shortlist only.
  for (const entry of shortlist) scoreRow(entry.row);
  return scores;
}

// ---------------------------------------------------------------------------
// High-level retrieval
// ---------------------------------------------------------------------------

/**
 * Dual-level community summary search (LightRAG high-level pass).
 *
 * Returns summaries ranked by a blend of a calibrated dense cosine and the
 * min-max normalised lexical score. Evidence provenance is filtered *before*
 * scoring, so a community that only cited forgotten chunks disappears and a
 * surviving community never leaks an invisible evidence id.
 *
 * Blend:
 *
 *     both legs > 0 : 0.60 * denseScore + 0.40 * ftsNorm
 *     dense only    : denseScore
 *     lexical only  : 0.75 * ftsNorm
 *
 * Ties break on `size DESC` then `communityId ASC` so the ranking is stable
 * across runs and SQLite row order never leaks into it.
 */
export function searchCommunityIndex(
  db: DatabaseHandle,
  options: SearchCommunityIndexOptions,
): CommunitySearchHit[] {
  const scopeId = typeof options.scopeId === "string" ? options.scopeId.trim() : "";
  if (scopeId.length === 0) return [];
  const visibleEvidenceIds = options.visibleEvidenceIds;
  if (!visibleEvidenceIds || visibleEvidenceIds.size === 0) return [];

  const topK = normalizeTopK(options.topK);
  if (topK === 0) return [];

  const queryTokens = Array.isArray(options.queryTokens) ? options.queryTokens : [];
  const embedderId =
    typeof options.embedderId === "string" ? options.embedderId.trim() : "";
  const queryVector = options.queryVector;
  const hasDenseQuery =
    embedderId.length > 0 && queryVector instanceof Float32Array && queryVector.length > 0;

  const ftsScores = ftsLeg(db, scopeId, queryTokens);
  const denseScores = hasDenseQuery
    ? denseLeg(
        db,
        scopeId,
        embedderId,
        queryVector as Float32Array,
        normalizeMinCosine(options.minCosine),
        topK,
      )
    : new Map<string, number>();

  const candidateIds = [...new Set([...ftsScores.keys(), ...denseScores.keys()])];
  if (candidateIds.length === 0) return [];

  // ---- load the human-readable rows and filter provenance ----
  const summaries = new Map<string, CommunitySummaryRow>();
  for (const batch of chunk(candidateIds, ID_CHUNK)) {
    if (batch.length === 0) continue;
    const rows = db
      .prepare(
        `SELECT community_id, title, summary, evidence_ids_json, size
         FROM community_summaries
         WHERE scope_id = ? AND community_id IN (${placeholders(batch.length)})`,
      )
      .all<CommunitySummaryRow>(...bindParams([scopeId, ...batch]));
    for (const row of rows) summaries.set(row.community_id, row);
  }

  interface Surviving {
    row: CommunitySummaryRow;
    evidenceIds: string[];
  }

  const surviving: Surviving[] = [];
  const ftsRaw = new Map<string, number>();
  for (const communityId of candidateIds) {
    const row = summaries.get(communityId);
    if (!row) continue; // dangling FTS/vector row, no summary behind it
    // STRICT visibility: retracted / cross-scope / unknown ids never survive.
    const evidenceIds = parseEvidenceIds(row.evidence_ids_json).filter((id) =>
      visibleEvidenceIds.has(id),
    );
    // A summary whose whole provenance is invisible is an answer to a forgotten
    // question: drop it instead of ranking it on content alone.
    if (evidenceIds.length === 0) continue;
    surviving.push({ row, evidenceIds });
    const lexical = ftsScores.get(communityId);
    if (lexical !== undefined && Number.isFinite(lexical) && lexical > 0) {
      ftsRaw.set(communityId, lexical);
    }
  }
  if (surviving.length === 0) return [];

  // Min-max over the surviving lexical scores only: dropped communities must
  // not stretch the span and silently deflate everyone else.
  const ftsNorm = minMaxNormalize(ftsRaw);

  const hits: CommunitySearchHit[] = [];
  for (const { row, evidenceIds } of surviving) {
    const denseRaw = denseScores.get(row.community_id) ?? 0;
    const denseScore = Number.isFinite(denseRaw) ? Math.max(0, denseRaw) : 0;
    const lexicalRaw = ftsRaw.get(row.community_id) ?? 0;
    const lexicalNorm = Number.isFinite(ftsNorm.get(row.community_id) ?? 0)
      ? (ftsNorm.get(row.community_id) as number)
      : 0;

    let score: number;
    if (denseScore > 0 && lexicalNorm > 0) {
      score = DENSE_WEIGHT * denseScore + FTS_WEIGHT * lexicalNorm;
    } else if (denseScore > 0) {
      score = denseScore;
    } else {
      score = FTS_ONLY_WEIGHT * lexicalNorm;
    }
    if (!Number.isFinite(score)) score = 0;

    const size = Number.isFinite(Number(row.size)) ? Math.max(0, Math.floor(Number(row.size))) : 0;
    hits.push({
      communityId: row.community_id,
      title: row.title,
      summary: row.summary,
      score,
      ftsScore: lexicalRaw,
      denseScore,
      evidenceIds,
      size,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.size !== a.size) return b.size - a.size;
    return compareIds(a.communityId, b.communityId);
  });
  return hits.slice(0, topK);
}

// ---------------------------------------------------------------------------
// Evidence lift
// ---------------------------------------------------------------------------

/**
 * Lift evidence ids out of the ranked community hits, round-robin.
 *
 * Naively concatenating `evidenceIds` drains the top community before the
 * second one is read, so a global question ("what do our boards discuss?") is
 * answered from one cluster. Here every round takes one *new* evidence id from
 * each community before the next round starts, with each later round damped by
 * `roundDecay`:
 *
 *     round 0: A:e1 B:e1 C:e1      score = community.score
 *     round 1: A:e2 B:e2 C:e2      score = community.score * decay
 *     round 2: A:e3 B:e3 C:e3      score = community.score * decay^2
 *
 * An evidence id cited by several communities is emitted once: the first
 * community to reach it (higher rank, earlier round) owns it, which is why the
 * function walks the *given* community order rather than re-sorting.
 */
export function liftCommunityEvidenceRoundRobin(
  communities: readonly CommunitySearchHit[],
  options: { maxEvidence?: number; maxPerCommunity?: number; roundDecay?: number } = {},
): CommunityEvidenceLift[] {
  if (!Array.isArray(communities) || communities.length === 0) return [];
  const maxEvidence = normalizeCount(options.maxEvidence, DEFAULT_MAX_EVIDENCE);
  const maxPerCommunity = normalizeCount(options.maxPerCommunity, DEFAULT_MAX_PER_COMMUNITY);
  const roundDecay = normalizeRoundDecay(options.roundDecay);
  if (maxEvidence === 0 || maxPerCommunity === 0) return [];

  const seen = new Set<string>();
  const pointers = communities.map(() => 0);
  const out: CommunityEvidenceLift[] = [];

  for (let round = 0; round < maxPerCommunity; round += 1) {
    let progressed = false;
    for (let index = 0; index < communities.length; index += 1) {
      const community = communities[index];
      if (!community) continue;
      const ids = Array.isArray(community.evidenceIds) ? community.evidenceIds : [];
      let pointer = pointers[index] ?? 0;
      let chosen: string | undefined;
      while (pointer < ids.length) {
        const candidate = ids[pointer];
        pointer += 1;
        if (typeof candidate !== "string") continue;
        const evidenceId = candidate.trim();
        if (evidenceId.length === 0) continue;
        if (seen.has(evidenceId)) continue; // claimed by an earlier community/round
        chosen = evidenceId;
        break;
      }
      pointers[index] = pointer;
      if (chosen === undefined) continue;

      seen.add(chosen);
      progressed = true;
      const baseScore = Number.isFinite(community.score) ? community.score : 0;
      const score = baseScore * Math.pow(roundDecay, round);
      out.push({
        evidenceId: chosen,
        score: Number.isFinite(score) ? score : 0,
        communityId: community.communityId,
        round,
      });
      if (out.length >= maxEvidence) break;
    }
    if (out.length >= maxEvidence) break;
    if (!progressed) break; // every community is exhausted
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.round !== b.round) return a.round - b.round;
    return compareIds(a.evidenceId, b.evidenceId);
  });
  return out;
}
