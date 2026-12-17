/**
 * Wave 42 F1 — pure SQLite FTS5 acceleration helpers for the lexical recall
 * legs.
 *
 * Wave 41 profiling at 10,000 records measured `stats.phases.ftsMs` at 32.5 ms
 * p50 / 58.0 ms p95 / 131.8 ms p99 (73 % of recall latency) while PPR took
 * 0.57 ms. Three concrete costs dominated:
 *
 *  1. `ftsLeg` selected `(id, bm25(...))` and then fetched plaintext one row
 *     at a time via a PK `SELECT content FROM evidence WHERE id = ?` for
 *     coverage rescoring — even though `evidence_fts` / `belief_fts` already
 *     store the plaintext `content` column inside the FTS5 row. Fetching
 *     `id, content, bm25(...)` in the same pass removes up to 80 secondary
 *     lookups per leg for unencrypted rows.
 *  2. `idfTokenWeights` issued up to 16 separate `SELECT COUNT(*)` queries per
 *     recall with no batch statement reuse and no `totalDocs === 0` short
 *     circuit.
 *  3. `prescreenRecallScopes` ran one global
 *     `ORDER BY rank LIMIT 120` over all scopes. A Zipf-skewed corpus lets four
 *     giant noisy scopes consume all 120 slots, so a small sparse needle scope
 *     reads as "zero lexical signal" (Recall@5 1.000 → 0.833 on 20/60 skewed
 *     scopes). The balanced helper collects the fast global probe *and* runs
 *     one `GROUP BY scope_id` pass over the scopes the probe left uncovered,
 *     returning every matching scope's exact best BM25 rank with no `LIMIT`
 *     crowding.
 *
 * Contracts for every helper here:
 *
 *  - pure: no `process.env`, no `CORTEX_*` switch, no schema change;
 *  - deterministic: ties break on `id` ascending, `scope_id` stays isolated;
 *  - SQL-injection safe: `table` is validated against the two real FTS tables
 *    and every value is a bound parameter;
 *  - malformed FTS syntax degrades to zero signal, never throws out of a leg.
 *
 * Note on `GROUP BY`: SQLite rejects `MIN(bm25(...))` directly ("unable to use
 * function bm25 in the requested context"), but the FTS5 special `rank`
 * column is selectable inside an aggregate. `id` / `scope_id` are UNINDEXED,
 * so `rank` is numerically identical to `bm25(table, 0.0, 0.0, 1.0)`; the
 * red-proof suite pins that equality.
 */

import type { DatabaseHandle, Statement } from "./sqlite.ts";

export type FtsTable = "evidence_fts" | "belief_fts";

const FTS_TABLES: readonly FtsTable[] = ["evidence_fts", "belief_fts"];

/** Broad OR FTS leg row cap (kept equal to engine `FTS_BROAD_LIMIT`). */
export const FTS_FAST_BROAD_LIMIT = 200;
/** High-precision strict AND leg row cap (engine `FTS_STRICT_LIMIT`). */
export const FTS_FAST_STRICT_LIMIT = 60;
/** Global prescreen probe row cap (legacy `LIMIT 120`). */
export const FTS_FAST_GLOBAL_PROBE_LIMIT = 120;
/** Lexical signal saturation constant (`raw / (raw + 2.5)`). */
export const FTS_FAST_SATURATION = 2.5;
/** Scope IDs bound per `IN (...)` statement. */
export const FTS_FAST_SCOPE_CHUNK = 100;
/** Default per-(scope, token) doc-frequency cache bound. */
export const MAX_TOKEN_DOC_FREQ_ENTRIES = 8192;
/** Default bounded row cap for one doc-frequency count. */
export const DEFAULT_DOC_FREQ_CAP = 1_000_000;

/** Runtime guard: only the two known FTS5 tables can reach SQL text. */
export function assertFtsTable(table: unknown): FtsTable {
  if (table === "evidence_fts" || table === "belief_fts") return table;
  throw new Error(
    `fts-fast: invalid FTS table ${JSON.stringify(table)} (expected "evidence_fts" | "belief_fts")`,
  );
}

function clampRowLimit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 0 ? 0 : floored;
}

// ---------------------------------------------------------------------------
// 1. Inline-content FTS query
// ---------------------------------------------------------------------------

export interface QueryFtsWithInlineContentInput {
  /** Validated FTS5 table name. */
  table: FtsTable;
  /** Scope isolation predicate (`scope_id = ?`). */
  scopeId: string;
  /** Broad / single FTS5 MATCH expression. */
  expression: string;
  /** Broad leg row cap (default {@link FTS_FAST_BROAD_LIMIT}). */
  limit?: number;
  /** Optional high-precision strict AND expression run first. */
  strictExpression?: string;
  /** Strict leg row cap (default {@link FTS_FAST_STRICT_LIMIT}). */
  strictLimit?: number;
  /**
   * When set (> 0), skip the broad leg if the strict leg returned at least
   * this many rows. Ignored in `"exact"` mode.
   */
  skipBroadWhenStrictSufficient?: number;
  /**
   * `"fast"` (default) honours `skipBroadWhenStrictSufficient`; `"exact"`
   * always runs the strict + broad union so callers can prove byte-identical
   * ranking against the pre-Wave-42 two-leg path.
   */
  mode?: "fast" | "exact";
}

export interface FtsInlineHit {
  id: string;
  /** `max(0, -bm25(table, 0.0, 0.0, 1.0))`. */
  score: number;
  /** Plaintext FTS5 `content` column, fetched in the same pass. */
  content: string;
}

interface InlineRow {
  id?: unknown;
  content?: unknown;
  rank?: unknown;
}

/**
 * Select `id, content, bm25(...)` in ONE SQLite pass, optionally merging a
 * strict AND leg with a broad OR leg exactly like `ftsLeg`.
 *
 * Returns hits sorted by `score` descending, then `id` ascending. A malformed
 * FTS expression or missing table yields `[]`; only an invalid `table` throws.
 */
export function queryFtsWithInlineContent(
  db: DatabaseHandle,
  input: QueryFtsWithInlineContentInput,
): FtsInlineHit[] {
  const table = assertFtsTable(input?.table);
  const scopeId = typeof input.scopeId === "string" ? input.scopeId : "";
  const broadLimit = clampRowLimit(input.limit, FTS_FAST_BROAD_LIMIT);
  const strictLimit = clampRowLimit(input.strictLimit, FTS_FAST_STRICT_LIMIT);
  const broadExpression =
    typeof input.expression === "string" && input.expression.trim().length > 0
      ? input.expression
      : "";
  const strictExpression =
    typeof input.strictExpression === "string" && input.strictExpression.trim().length > 0
      ? input.strictExpression
      : "";
  if (broadExpression.length === 0 && strictExpression.length === 0) return [];

  // Any fractional value below 1 (e.g. 0.5) floors to 0 and must mean
  // "disabled": a threshold of 0 would make `strictCount >= 0` skip the broad
  // leg even when the strict leg returned zero rows.
  const thresholdRaw =
    typeof input.skipBroadWhenStrictSufficient === "number" &&
    Number.isFinite(input.skipBroadWhenStrictSufficient)
      ? Math.floor(input.skipBroadWhenStrictSufficient)
      : 0;
  const skipThreshold = thresholdRaw >= 1 ? thresholdRaw : undefined;
  const exactMode = input.mode === "exact";

  const sql = `SELECT id, content, bm25(${table}, 0.0, 0.0, 1.0) AS rank FROM ${table}
    WHERE ${table} MATCH ? AND scope_id = ? ORDER BY rank LIMIT ?`;

  let stmt: Statement;
  try {
    stmt = db.prepare(sql);
  } catch {
    // Missing FTS table: contribute nothing instead of breaking the recall.
    return [];
  }

  const hits = new Map<string, FtsInlineHit>();

  const runLeg = (match: string, cap: number): number => {
    if (match.length === 0 || cap <= 0) return 0;
    let rows: InlineRow[];
    try {
      rows = stmt.all<InlineRow>(match, scopeId, cap);
    } catch {
      // Malformed FTS expression: the leg contributes nothing.
      return 0;
    }
    let processed = 0;
    for (const row of rows) {
      if (typeof row?.id !== "string") continue;
      processed += 1;
      const rawRank =
        typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : 0;
      const score = Math.max(0, -rawRank);
      const content = typeof row.content === "string" ? row.content : "";
      const prior = hits.get(row.id);
      if (prior === undefined || score > prior.score) {
        hits.set(row.id, { id: row.id, score, content });
      }
    }
    return processed;
  };

  // Strict first: an exact multi-term match must never be displaced by the
  // broad leg's row cap.
  let strictCount = 0;
  if (strictExpression.length > 0) {
    strictCount = runLeg(strictExpression, strictLimit);
  }

  const skipBroad =
    !exactMode && skipThreshold !== undefined && strictCount >= skipThreshold;
  if (broadExpression.length > 0 && !skipBroad) {
    runLeg(broadExpression, broadLimit);
  }

  return [...hits.values()].sort(
    (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

// ---------------------------------------------------------------------------
// 2. Batched token document frequencies
// ---------------------------------------------------------------------------

export type TokenDocFreqWatermark = string | number;

export interface TokenDocFreqCacheEntry<W extends TokenDocFreqWatermark = TokenDocFreqWatermark> {
  watermark: W;
  value: number;
}

export type TokenDocFreqCache<W extends TokenDocFreqWatermark = TokenDocFreqWatermark> = Map<
  string,
  TokenDocFreqCacheEntry<W>
>;

export interface BatchTokenDocFreqOptions {
  /** Known document count for the scope; `0` short-circuits every query. */
  totalDocs?: number;
  /** Cache bound (default {@link MAX_TOKEN_DOC_FREQ_ENTRIES}). */
  maxEntries?: number;
  /** Bounded `LIMIT` inside the count subquery (default {@link DEFAULT_DOC_FREQ_CAP}). */
  maxDocFreq?: number;
}

const QUERYABLE_TOKEN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

/** Cache key shared shape with the engine's `tokenDocFreqCache`. */
export function tokenDocFreqCacheKey(scopeId: string, token: string): string {
  return `${scopeId}\u0000${token}`;
}

function isQueryableToken(token: unknown): token is string {
  return typeof token === "string" && token.length >= 2 && QUERYABLE_TOKEN.test(token);
}

/**
 * Batch `(scopeId, token)` document-frequency lookup for the IDF weights.
 *
 * - Returns a `Map` covering every unique input token; single-character and
 *   malformed tokens resolve to `0` without touching SQLite.
 * - Reuses a cache entry whose `watermark` matches the caller's current
 *   watermark (`evidenceVisibilityWatermark`), so an unchanged scope pays zero
 *   queries on repeated recalls.
 * - Compiles ONE bounded count statement per call and reuses it across all
 *   cache misses; the count is `LIMIT`-bounded so a pathological posting list
 *   can never run unbounded.
 * - When `options.totalDocs === 0`, returns all-zero frequencies without
 *   issuing any query.
 */
export function batchTokenDocFreqs<W extends TokenDocFreqWatermark>(
  db: DatabaseHandle,
  scopeId: string,
  tokens: readonly string[],
  cache: TokenDocFreqCache<W>,
  watermark: W,
  options: BatchTokenDocFreqOptions = {},
): Map<string, number> {
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (typeof token !== "string" || seen.has(token)) continue;
    seen.add(token);
    uniqueTokens.push(token);
  }
  const result = new Map<string, number>();
  if (uniqueTokens.length === 0) return result;

  const maxEntriesRaw = clampRowLimit(options.maxEntries, MAX_TOKEN_DOC_FREQ_ENTRIES);
  const maxEntries = maxEntriesRaw > 0 ? maxEntriesRaw : MAX_TOKEN_DOC_FREQ_ENTRIES;
  const capRaw = clampRowLimit(options.maxDocFreq, DEFAULT_DOC_FREQ_CAP);
  const cap = capRaw > 0 ? capRaw : DEFAULT_DOC_FREQ_CAP;
  const skipDatabase =
    typeof options.totalDocs === "number" &&
    Number.isFinite(options.totalDocs) &&
    options.totalDocs <= 0;

  // Short-circuit BEFORE touching the cache: an empty corpus means every
  // token's document frequency is 0. Returning stale cached non-zero counts
  // would be wrong, and writing 0s into the cache would poison later calls
  // that read the real corpus.
  if (skipDatabase) {
    for (const token of uniqueTokens) result.set(token, 0);
    return result;
  }

  const countSql = `SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM evidence_fts
    WHERE evidence_fts MATCH ? AND scope_id = ?
    LIMIT ?
  )`;
  let countStmt: Statement | undefined;
  let databaseUnavailable = false;
  const getCountStmt = (): Statement | undefined => {
    if (skipDatabase || databaseUnavailable) return undefined;
    if (countStmt !== undefined) return countStmt;
    try {
      countStmt = db.prepare(countSql);
    } catch {
      databaseUnavailable = true;
      return undefined;
    }
    return countStmt;
  };

  for (const token of uniqueTokens) {
    if (!isQueryableToken(token)) {
      result.set(token, 0);
      continue;
    }
    const key = tokenDocFreqCacheKey(scopeId, token);
    const cached = cache.get(key);
    if (cached !== undefined && cached.watermark === watermark) {
      // Refresh LRU order on a cache hit so eviction is true least-recently-used.
      cache.delete(key);
      cache.set(key, cached);
      result.set(token, cached.value);
      continue;
    }
    let docFreq = 0;
    let executed = false;
    const stmt = getCountStmt();
    if (stmt !== undefined) {
      try {
        const row = stmt.get<{ n?: unknown }>(`"${token}"`, scopeId, cap);
        executed = true;
        const n = row?.n;
        if (typeof n === "number" && Number.isFinite(n)) {
          docFreq = Math.min(cap, Math.max(0, Math.floor(n)));
        } else if (typeof n === "bigint") {
          docFreq = Math.min(cap, Math.max(0, Number(n)));
        }
      } catch {
        // SQL error fallback 0: do NOT cache a value no query produced.
        docFreq = 0;
      }
    }
    if (executed) {
      cache.set(key, { watermark, value: docFreq });
      while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    result.set(token, docFreq);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 3. Balanced lexical prescreen
// ---------------------------------------------------------------------------

export interface PrescreenLexicalOptions {
  /** Tables probed in order (default both lexical tables). */
  tables?: readonly FtsTable[];
  /** Global `ORDER BY rank LIMIT ?` probe cap (default 120). */
  globalProbeLimit?: number;
  /** Signal saturation constant (default 2.5). */
  saturation?: number;
  /**
   * When true (default), scopes absent from the global probe are resolved by
   * one `GROUP BY scope_id` best-rank query per table chunk, eliminating
   * Zipf `LIMIT` crowding. Set false to reproduce the legacy probe only.
   */
  balanced?: boolean;
  /** Scope IDs bound per `IN (...)` statement (default 100). */
  scopeChunkSize?: number;
}

interface PrescreenProbeRow {
  scope_id?: unknown;
  rank?: unknown;
}

interface PrescreenGroupRow {
  scope_id?: unknown;
  best_rank?: unknown;
}

/**
 * Bounded zero-LLM lexical scope probe, balanced against Zipf crowding.
 *
 * Returns a `Map` containing every requested `scopeId` in input order, mapped
 * to its normalized lexical signal in `[0, 1)` (`raw / (raw + saturation)`),
 * or `0` when no requested table matched.
 *
 * Strategy:
 *  1. One fast global probe per table chunk (`ORDER BY rank LIMIT 120`),
 *     exactly the legacy shape, which captures the immediate hits.
 *  2. For every scope the probe left uncovered in a table, one
 *     `GROUP BY scope_id` query computes `MIN(rank)` — the exact best BM25
 *     score for EVERY matching scope, even when noisy scopes dominate the
 *     global top 120 and the needle scope has a single match.
 */
export function prescreenLexicalBalanced(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  expression: string,
  options: PrescreenLexicalOptions = {},
): Map<string, number> {
  const tablesInput = options.tables ?? FTS_TABLES;
  const tables: FtsTable[] = [];
  for (const table of tablesInput) tables.push(assertFtsTable(table));

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopeIds) {
    if (typeof raw !== "string" || seen.has(raw)) continue;
    seen.add(raw);
    uniqueIds.push(raw);
  }
  const signals = new Map<string, number>();
  for (const scopeId of uniqueIds) signals.set(scopeId, 0);
  if (uniqueIds.length === 0 || tables.length === 0) return signals;
  const matchExpression =
    typeof expression === "string" && expression.trim().length > 0 ? expression : "";
  if (matchExpression.length === 0) return signals;

  const globalLimit = clampRowLimit(options.globalProbeLimit, FTS_FAST_GLOBAL_PROBE_LIMIT);
  const saturationRaw =
    typeof options.saturation === "number" &&
    Number.isFinite(options.saturation) &&
    options.saturation > 0
      ? options.saturation
      : FTS_FAST_SATURATION;
  const saturation = saturationRaw > 0 ? saturationRaw : FTS_FAST_SATURATION;
  const balanced = options.balanced !== false;
  const chunkRaw = clampRowLimit(options.scopeChunkSize, FTS_FAST_SCOPE_CHUNK);
  const chunkSize = Math.min(500, Math.max(1, chunkRaw > 0 ? chunkRaw : FTS_FAST_SCOPE_CHUNK));

  const recordRank = (scopeId: unknown, rank: unknown): void => {
    if (typeof scopeId !== "string" || !signals.has(scopeId)) return;
    if (typeof rank !== "number" || !Number.isFinite(rank)) return;
    const raw = Math.max(0, -rank);
    const normalized = raw / (raw + saturation);
    if (!Number.isFinite(normalized)) return;
    const previous = signals.get(scopeId) ?? 0;
    if (normalized > previous) signals.set(scopeId, normalized);
  };

  for (const table of tables) {
    const tableCovered = new Set<string>();
    const globalSql = `SELECT scope_id, bm25(${table}, 0.0, 0.0, 1.0) AS rank FROM ${table}
      WHERE ${table} MATCH ? AND scope_id IN (__CHUNK__)
      ORDER BY rank LIMIT ?`;
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize);
      if (globalLimit <= 0) break;
      const placeholders = chunk.map(() => "?").join(",");
      try {
        const rows = db
          .prepare(globalSql.replace("__CHUNK__", placeholders))
          .all<PrescreenProbeRow>(matchExpression, ...chunk, globalLimit);
        for (const row of rows) {
          if (typeof row?.scope_id !== "string" || !signals.has(row.scope_id)) continue;
          tableCovered.add(row.scope_id);
          recordRank(row.scope_id, row.rank);
        }
      } catch {
        // Malformed expression or missing table: zero signal from this probe.
      }
    }

    if (!balanced) continue;
    const uncovered = uniqueIds.filter((scopeId) => !tableCovered.has(scopeId));
    if (uncovered.length === 0) continue;
    // FTS5 rejects `MIN(bm25(...))` inside an aggregate ("unable to use
    // function bm25 in the requested context"), but the special `rank` column
    // is selectable and, with `id` / `scope_id` UNINDEXED, equals
    // `bm25(table, 0.0, 0.0, 1.0)` exactly. `MIN(rank)` is the best score.
    const groupSql = `SELECT scope_id, MIN(rank) AS best_rank FROM ${table}
      WHERE ${table} MATCH ? AND scope_id IN (__CHUNK__)
      GROUP BY scope_id`;
    for (let offset = 0; offset < uncovered.length; offset += chunkSize) {
      const chunk = uncovered.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      try {
        const rows = db
          .prepare(groupSql.replace("__CHUNK__", placeholders))
          .all<PrescreenGroupRow>(matchExpression, ...chunk);
        for (const row of rows) {
          recordRank(row?.scope_id, row?.best_rank);
        }
      } catch {
        // Malformed expression: the balanced pass contributes no signal.
      }
    }
  }

  return signals;
}
