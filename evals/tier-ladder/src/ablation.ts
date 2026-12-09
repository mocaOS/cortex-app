/**
 * Ablation levers, a disk-backed embedding cache and per-query failure diffs.
 *
 * The tier ladder answers "what does a model role buy?". The ablation harness
 * answers the other question a benchmark owes its reader: "how much of the gap
 * comes from *this* mechanism, and did it help every query, or only the mean?"
 * A composite can rise while a suite collapses; a mean can hide a hundred
 * regressed queries. So this module keeps three things separate and honest:
 *
 *   1. `DiskEmbeddingCache` — a durable `(model, kind, sha256(text))` vector
 *      cache, so re-running an ablation against the same documents costs zero
 *      embedding calls and two variants see byte-identical vectors.
 *   2. `DiskCachedEmbedder` — an `Embedder` wrapper with an in-memory L1 in
 *      front of that disk L2, counting real hits and misses. Query vectors are
 *      cached under `kind = "query"`, never under `kind = "doc"`: a query
 *      embedder that applies an asymmetric prefix must not poison document
 *      retrieval with query-space vectors.
 *   3. `diffQueryOutcomes` / `formatAblationSummary` — per-query deltas, not
 *      just means, and a Markdown table with a signed delta column so a
 *      regression is visible in the artifact instead of buried in a JSON file.
 *
 * Only model *names* live in the cache key. No URL, host, IP or key is ever
 * written to the database or the rendered summary.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  openDatabase,
  type DatabaseHandle,
  type Embedder,
  type EvidenceMedia,
} from "@mocaos/cortex-core";

/* ------------------------------------------------------- ablation levers */

/**
 * The mechanisms the v2 engine can switch off, one flag each.
 *
 * A flag is a *presence* flag: `true` means the lever is on for this variant,
 * absent means off. Pure retrieval improvements (triple index, synonyms,
 * community index) and retrieval-shaping levers (recognition filter, query
 * prefix, convex fusion, fair packing) are deliberately one flat shape so an
 * ablation grid is a literal list of booleans rather than a nested config that
 * can silently inherit a different default per depth.
 */
export interface AblationLeverFlags {
  propositionLift?: boolean;
  tripleIndex?: boolean;
  synonymEdges?: boolean;
  recognitionFilter?: boolean;
  contextualRetrieval?: boolean;
  queryPrefix?: boolean;
  convexFusion?: boolean;
  communityIndex?: boolean;
  contestedSurface?: boolean;
  fairPacking?: boolean;
  cpuMultiWindow?: boolean;
}

/** Ordered lever names, so a report row can name exactly what was disabled. */
export const ABLATION_LEVERS: readonly (keyof AblationLeverFlags)[] = [
  "propositionLift",
  "tripleIndex",
  "synonymEdges",
  "recognitionFilter",
  "contextualRetrieval",
  "queryPrefix",
  "convexFusion",
  "communityIndex",
  "contestedSurface",
  "fairPacking",
  "cpuMultiWindow",
];

/* ------------------------------------------------------- disk vector cache */

export type EmbeddingKind = "doc" | "query";

/** `~/.local/state/cortex-bench-cache/vec-cache` — a cache, never a source. */
export const DEFAULT_VEC_CACHE_DIR = join(
  homedir(),
  ".local",
  "state",
  "cortex-bench-cache",
  "vec-cache",
);

export const VEC_CACHE_FILE = "vec-cache.sqlite";

const VEC_CACHE_SCHEMA = `CREATE TABLE IF NOT EXISTS vec_cache (
  cache_key TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const VEC_CACHE_INSERT = `INSERT OR REPLACE INTO vec_cache
  (cache_key, model_id, kind, dim, vec, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)`;

const VEC_CACHE_SELECT = `SELECT dim, vec FROM vec_cache WHERE cache_key = ?`;

const VEC_CACHE_COUNT = `SELECT COUNT(*) AS n FROM vec_cache`;

/**
 * One cache key for both L1 (memory) and L2 (disk): `model|kind|sha256(text)`.
 * The kind component is not decoration — it is what keeps a query-space vector
 * from ever being served as a document vector.
 */
export function vecCacheKey(modelId: string, text: string, kind: EmbeddingKind = "doc"): string {
  const digest = createHash("sha256").update(text).digest("hex");
  return `${modelId}|${kind}|${digest}`;
}

/** Copy a Float32Array into a BLOB without retaining a view onto the caller's memory. */
function encodeVector(vector: Float32Array): Uint8Array {
  const view = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return new Uint8Array(view);
}

function toBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

/**
 * Decode a BLOB into an owned, correctly aligned Float32Array.
 *
 * SQLite hands back whatever buffer it read; a `Float32Array` view requires a
 * byte offset divisible by 4 and a length divisible by 4. Copying into a fresh
 * `Uint8Array` guarantees both, and means the returned vector cannot alias a
 * driver buffer that is reused or freed.
 */
function decodeVector(value: unknown, expectedDim: number): Float32Array | undefined {
  const source = toBytes(value);
  if (!source) return undefined;
  const byteLength = source.byteLength - (source.byteLength % 4);
  if (byteLength === 0) return expectedDim > 0 ? new Float32Array(expectedDim) : new Float32Array(0);
  const copy = new Uint8Array(byteLength);
  copy.set(source.subarray(0, byteLength));
  const vector = new Float32Array(copy.buffer, 0, byteLength / 4);
  if (expectedDim <= 0 || expectedDim === vector.length) return vector;
  const resized = new Float32Array(expectedDim);
  resized.set(vector.subarray(0, Math.min(expectedDim, vector.length)));
  return resized;
}

export interface DiskEmbeddingCacheOptions {
  /** Directory holding `vec-cache.sqlite`. Created recursively. */
  cacheDir?: string;
  /** Database file name; override only for tests or parallel variants. */
  fileName?: string;
  /** Clock for `updated_at`; defaults to `Date.now`. */
  now?: () => number;
}

export interface DiskEmbeddingCacheEntry {
  modelId: string;
  text: string;
  vector: Float32Array;
  kind?: EmbeddingKind;
}

/**
 * Durable embedding cache.
 *
 * Writes go through prepared statements on a single handle; `setBatch` wraps
 * them in one transaction so a partially written variant can never be read back
 * as a complete cache. The cache is opened with an explicit directory
 * `mkdirSync(..., { recursive: true })` rather than relying on the driver, so a
 * missing `~/.local/state` chain is not an error on first use.
 */
export class DiskEmbeddingCache {
  readonly path: string;
  private readonly db: DatabaseHandle;
  private readonly now: () => number;
  private closed = false;

  constructor(options: DiskEmbeddingCacheOptions = {}) {
    const cacheDir = options.cacheDir ?? DEFAULT_VEC_CACHE_DIR;
    mkdirSync(cacheDir, { recursive: true });
    this.path = join(cacheDir, options.fileName ?? VEC_CACHE_FILE);
    this.now = options.now ?? Date.now;
    this.db = openDatabase(this.path);
    this.db.exec(VEC_CACHE_SCHEMA);
  }

  get(modelId: string, text: string, kind: EmbeddingKind = "doc"): Float32Array | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(VEC_CACHE_SELECT)
      .get<{ dim: number; vec: Uint8Array }>(vecCacheKey(modelId, text, kind));
    if (!row) return undefined;
    return decodeVector(row.vec, Number(row.dim));
  }

  set(modelId: string, text: string, vector: Float32Array, kind: EmbeddingKind = "doc"): void {
    this.assertOpen();
    this.write({ modelId, text, vector, kind });
  }

  /** Insert many vectors atomically (one transaction, one fsync window). */
  setBatch(entries: ReadonlyArray<DiskEmbeddingCacheEntry>): void {
    this.assertOpen();
    if (entries.length === 0) return;
    this.db.transaction(() => {
      for (const entry of entries) this.write(entry);
    });
  }

  size(): number {
    this.assertOpen();
    const row = this.db.prepare(VEC_CACHE_COUNT).get<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private write(entry: DiskEmbeddingCacheEntry): void {
    const kind = entry.kind ?? "doc";
    const vector = entry.vector;
    this.db
      .prepare(VEC_CACHE_INSERT)
      .run(
        vecCacheKey(entry.modelId, entry.text, kind),
        entry.modelId,
        kind,
        vector.length,
        encodeVector(vector),
        this.now(),
      );
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("DiskEmbeddingCache: already closed");
  }
}

/* ------------------------------------------------------ cached embedder */

export interface DiskCachedEmbedderCounters {
  hits: number;
  misses: number;
}

/** `Embedder` plus the optional asymmetric query path the wrapper preserves. */
type EmbedderWithQuery = Embedder & { embedQuery?: (query: string) => Promise<Float32Array> };

/**
 * Cache front for an `Embedder`: L1 memory, L2 disk (optional), then the inner
 * embedder. `hits` counts vectors answered without a model call (L1 or L2);
 * `misses` counts vectors actually sent to the inner embedder.
 *
 * The wrapper is an honest proxy: `embed`/`embedBatch` cache under
 * `kind = "doc"`, `embedQuery` under `kind = "query"` and delegates to
 * `inner.embedQuery ?? inner.embed`. `embedMultimodal` is exposed only when the
 * inner embedder has it, and is never cached by text — a text key would collide
 * two different images embedded with the same caption.
 */
export class DiskCachedEmbedder implements Embedder {
  readonly counters: DiskCachedEmbedderCounters;
  readonly disk?: DiskEmbeddingCache;
  embedMultimodal?: (input: { text?: string; media?: EvidenceMedia }) => Promise<Float32Array>;
  private readonly inner: EmbedderWithQuery;
  private readonly memory = new Map<string, Float32Array>();

  constructor(
    inner: Embedder,
    disk?: DiskEmbeddingCache,
    counters: DiskCachedEmbedderCounters = { hits: 0, misses: 0 },
  ) {
    this.inner = inner;
    this.disk = disk;
    this.counters = counters;
    if (typeof inner.embedMultimodal === "function") {
      const delegate = inner.embedMultimodal.bind(inner);
      this.embedMultimodal = (input) => delegate(input);
    }
  }

  get id(): string {
    return this.inner.id;
  }

  get dim(): number {
    return this.inner.dim;
  }

  get minCosine(): number | undefined {
    return this.inner.minCosine;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedDoc(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const out = new Array<Float32Array>(texts.length);
    const missing: Array<{ index: number; text: string }> = [];
    for (const [index, text] of texts.entries()) {
      const hit = this.lookup(text, "doc");
      if (hit) {
        this.counters.hits += 1;
        out[index] = hit;
      } else {
        missing.push({ index, text });
      }
    }
    if (missing.length === 0) return out;

    const vectors = await this.inner.embedBatch(missing.map((entry) => entry.text));
    const writes: DiskEmbeddingCacheEntry[] = [];
    for (const [offset, entry] of missing.entries()) {
      const vector = vectors[offset] ?? new Float32Array(this.inner.dim);
      this.counters.misses += 1;
      this.remember(entry.text, vector, "doc");
      writes.push({ modelId: this.inner.id, text: entry.text, vector, kind: "doc" });
      out[entry.index] = vector;
    }
    this.disk?.setBatch(writes);
    return out;
  }

  /**
   * Query-side embedding. Never shares a cache slot with `embed`: an asymmetric
   * `query:`-prefixed vector is not interchangeable with the document vector of
   * the same text, so a shared key would silently degrade retrieval.
   */
  async embedQuery(query: string): Promise<Float32Array> {
    const hit = this.lookup(query, "query");
    if (hit) {
      this.counters.hits += 1;
      return hit;
    }
    const embedQuery = this.inner.embedQuery;
    const vector = embedQuery
      ? await embedQuery.call(this.inner, query)
      : await this.inner.embed(query);
    this.counters.misses += 1;
    this.remember(query, vector, "query");
    this.disk?.set(this.inner.id, query, vector, "query");
    return vector;
  }

  private async embedDoc(text: string): Promise<Float32Array> {
    const hit = this.lookup(text, "doc");
    if (hit) {
      this.counters.hits += 1;
      return hit;
    }
    const vector = await this.inner.embed(text);
    this.counters.misses += 1;
    this.remember(text, vector, "doc");
    this.disk?.set(this.inner.id, text, vector, "doc");
    return vector;
  }

  private lookup(text: string, kind: EmbeddingKind): Float32Array | undefined {
    const key = vecCacheKey(this.inner.id, text, kind);
    const memory = this.memory.get(key);
    if (memory) return memory;
    const disk = this.disk?.get(this.inner.id, text, kind);
    if (!disk) return undefined;
    this.memory.set(key, disk);
    return disk;
  }

  private remember(text: string, vector: Float32Array, kind: EmbeddingKind): void {
    this.memory.set(vecCacheKey(this.inner.id, text, kind), vector);
  }
}

/* ------------------------------------------------------- per-query diff */

export interface QueryScoreRecord {
  queryId: string;
  suite: string;
  /** Primary suite metric for this query in [0, 1]. */
  score: number;
  /** Ranked evidence ids, best first, as the run actually returned them. */
  topIds: string[];
  goldIds?: string[];
}

export interface QueryDelta {
  queryId: string;
  suite: string;
  baseline: number;
  candidate: number;
  delta: number;
  baselineTopIds: string[];
  candidateTopIds: string[];
}

export interface QueryDiffSummary {
  total: number;
  improved: number;
  regressed: number;
  tied: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  topWins: QueryDelta[];
  topRegressions: QueryDelta[];
}

/** Float noise guard: scores below this are ties, not wins. */
const DELTA_EPSILON = 1e-9;

function recordKey(record: Pick<QueryScoreRecord, "queryId" | "suite">): string {
  return `${record.suite}::${record.queryId}`;
}

function zero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/** A mean whose every component is float noise is a tie, not a tiny win. */
function denoise(value: number): number {
  return Math.abs(value) < DELTA_EPSILON ? 0 : zero(value);
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Compare two runs query by query.
 *
 * Only queries scored in *both* runs are counted (`total` is the intersection):
 * a query a variant skipped entirely has no comparable outcome, and folding it
 * in as a zero would turn a harness bug into a fabricated regression. Wins and
 * losses are ordered by absolute delta with a stable `suite::queryId` tie-break,
 * so the same inputs always render the same table.
 */
export function diffQueryOutcomes(
  baseline: readonly QueryScoreRecord[],
  candidate: readonly QueryScoreRecord[],
  topN = 10,
): QueryDiffSummary {
  const before = new Map<string, QueryScoreRecord>();
  for (const record of baseline) before.set(recordKey(record), record);

  const deltas: QueryDelta[] = [];
  for (const record of candidate) {
    const prior = before.get(recordKey(record));
    if (!prior) continue;
    deltas.push({
      queryId: record.queryId,
      suite: record.suite,
      baseline: prior.score,
      candidate: record.score,
      delta: zero(record.score - prior.score),
      baselineTopIds: [...prior.topIds],
      candidateTopIds: [...record.topIds],
    });
  }

  const limit = Number.isFinite(topN) ? Math.max(0, Math.trunc(topN)) : 0;
  const wins = deltas
    .filter((entry) => entry.delta > DELTA_EPSILON)
    .sort((left, right) => right.delta - left.delta || recordKey(left).localeCompare(recordKey(right)));
  const losses = deltas
    .filter((entry) => entry.delta < -DELTA_EPSILON)
    .sort((left, right) => left.delta - right.delta || recordKey(left).localeCompare(recordKey(right)));

  const baselineMean = average(deltas.map((entry) => entry.baseline));
  const candidateMean = average(deltas.map((entry) => entry.candidate));

  return {
    total: deltas.length,
    improved: wins.length,
    regressed: losses.length,
    tied: deltas.length - wins.length - losses.length,
    baselineMean: zero(baselineMean),
    candidateMean: zero(candidateMean),
    meanDelta: denoise(average(deltas.map((entry) => entry.delta))),
    topWins: wins.slice(0, limit),
    topRegressions: losses.slice(0, limit),
  };
}

/* --------------------------------------------------------- summary table */

export interface AblationRunRow {
  label: string;
  composite: number;
  deltaVsBaseline: number;
  suites: Record<string, number>;
  p50Ms?: number;
  p95Ms?: number;
}

const MISSING_CELL = "—";

function fixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return MISSING_CELL;
  const rounded = Number(value.toFixed(digits));
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(digits);
}

function signed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return MISSING_CELL;
  const rounded = Number(value.toFixed(digits));
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const sign = normalized > 0 ? "+" : "";
  return `${sign}${normalized.toFixed(digits)}`;
}

function optionalFixed(value: number | undefined, digits: number): string {
  return value === undefined || value === null || !Number.isFinite(value)
    ? MISSING_CELL
    : fixed(value, digits);
}

/**
 * Render an ablation grid as GitHub-flavored Markdown.
 *
 * Suite columns are the union of every row's suites in first-seen order (never
 * sorted), so variants stay compared column-for-column even when one run lacked
 * a suite; a missing score renders as an em dash rather than a zero. Delta is
 * signed and labeled in points so "+1.20" cannot be read as a ratio.
 */
export function formatAblationSummary(rows: readonly AblationRunRow[]): string {
  const suiteIds: string[] = [];
  for (const row of rows) {
    for (const id of Object.keys(row.suites)) {
      if (!suiteIds.includes(id)) suiteIds.push(id);
    }
  }

  const header = [
    "Variant",
    "Composite",
    "Δ vs baseline (pts)",
    ...suiteIds,
    "p50 (ms)",
    "p95 (ms)",
  ];
  const divider = ["---", "---:", "---:", ...suiteIds.map(() => "---:"), "---:", "---:"];
  const lines: string[] = ["### Ablation summary", ""];

  if (rows.length === 0) {
    lines.push("_No ablation rows._");
    return lines.join("\n");
  }

  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${divider.join(" | ")} |`);
  for (const row of rows) {
    const cells = [
      row.label,
      fixed(row.composite, 2),
      signed(row.deltaVsBaseline, 2),
      ...suiteIds.map((id) => {
        const score = row.suites[id];
        return score === undefined ? MISSING_CELL : fixed(score, 3);
      }),
      optionalFixed(row.p50Ms, 1),
      optionalFixed(row.p95Ms, 1),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}
