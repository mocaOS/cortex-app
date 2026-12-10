/**
 * Residual gating for hop-2/hop-3 expansion — orthogonal vector residual plus
 * lexical residual against the seeds that were already expanded.
 *
 * Ontology-RAG (arXiv:2612.05414) names the failure that makes multi-hop
 * retrieval *worse* than a single hop: a second-hop query is issued from the
 * same starting point as the first, so it drifts back into the neighbourhood
 * that hop 1 already mined. The first hop's passages reappear, the fused
 * ranking is dominated by already-seen material, and the *new* evidence a
 * second hop should surface never makes the window.
 *
 * The fix is to subtract what was already covered before asking again. Two
 * independent residuals are computed against the hop-1 seed set `S0`:
 *
 * 1. **Vector residual** ({@link computeVectorResidual}):
 *    `r_i = normalize(q − γ · <q, v_i> · v_i)` over unit-normalized `q` and
 *    `v_i`, so `<q, v_i>` is a true cosine projection and `γ` is a fraction of
 *    the seed's own direction that gets cancelled. `γ` is a calibrated
 *    constant, never a per-query fit.
 * 2. **Lexical residual** ({@link computeLexicalResidual}):
 *    `Q_rem = Tokens(q) \ Tokens(S0)`, the query terms the hop-1 context did
 *    not already cover. FTS/BM25 cannot be orthogonalized, so token removal is
 *    the only lever there.
 *
 * Everything in this file is pure, deterministic, synchronous and
 * allocation-local: no LLM calls, no network, no sockets, no clocks. Given the
 * same input arrays and the same seed order it returns bit-identical output,
 * which is what lets a measured multi-hop delta be attributed to the gate
 * rather than to sampling.
 *
 * Fail-open is deliberate and matches the rest of the retrieval stack
 * (SHREK / HippoRAG-2 recognition memory): a gate with nothing to subtract —
 * `seeds: []`, no usable seed vectors — must never *lose* recall. With no
 * seeds the gate reports `isNoOp: true` and hands the full query token set
 * back unchanged, so a caller that wires this in unconditionally degrades to
 * today's behaviour instead of failing closed.
 *
 * ## Calibrated damping: why 0.55
 *
 * `RESIDUAL_DAMPING = 0.55` is frozen. It is the fraction of the seed's own
 * direction removed from the query. Rejected candidates, and why:
 *
 * - **0.35** — too timid. The residual keeps ~65% of the seed direction, so a
 *   hop-2 query stays a near-paraphrase of hop 1 and re-retrieves the same
 *   passages; the drift the paper describes is still present.
 * - **0.75** — too aggressive. Removing three quarters of the seed direction
 *   over-corrects: the residual points away from the topic, and hop 2 starts
 *   returning *adjacent-but-irrelevant* material instead of the un-mined part
 *   of the query. Recall of the missing bridge passage drops.
 * - **1.0** — total cancellation. For a hop-2 query that legitimately is the
 *   seed direction (a re-ask with different phrasing) the residual collapses
 *   to the zero vector, so every seed degenerates into the
 *   `damping === 1` fallback and the gate stops distinguishing seeds at all.
 *   0.55 keeps a strict cosine reduction (see
 *   {@link computeVectorResidual}) while leaving a stable remainder.
 *
 * The constant is exported so a benchmark ablation can name it, not so callers
 * can tune it per query; per-query fitting is exactly the uncalibrated degree
 * of freedom the spec removes.
 */

import { isRetrievalStopword } from "./stopwords.ts";

/**
 * Frozen fraction of a seed's direction cancelled from the query vector.
 *
 * Rejected candidates (0.35, 0.75, 1.0) and the reasoning are in the module
 * JSDoc. Changing this constant is a calibration decision that requires a
 * benchmark-backed ablation, not a tuning knob.
 */
export const RESIDUAL_DAMPING = 0.55;

/**
 * Maximum number of hop-1 seeds a single gate pass will orthogonalize against.
 *
 * The residual is a sequence of projections, not a closed-form solution: with
 * many seeds the combined vector is dominated by whichever directions happen
 * to be near-orthogonal to each other, and cost grows linearly with the seed
 * count. Five is the cap the L2 spec fixes; the highest-ranked seeds are the
 * ones that actually carried hop 1.
 */
export const RESIDUAL_MAX_SEEDS = 5;

/** Default number of hop-2/3 candidates returned by {@link fuseResidualRankings}. */
export const RESIDUAL_DEFAULT_TOP_K = 8;

/** Default reciprocal-rank-fusion smoothing constant for residual fusion. */
const RESIDUAL_RRF_K = 30;

/**
 * Residual magnitudes at or below this are float dust, not a direction.
 *
 * A unit-vector dot product of a Float32 embedding with itself can be a few
 * ulps off `1`, so the exact-collinear `γ = 1` case leaves a residual of order
 * `1e-7` pointing *backwards*. Treating that as zero is what turns the
 * degenerate case into the documented unit-`q` fallback instead of a
 * sign-flipped residual.
 */
const RESIDUAL_EPSILON = 1e-6;

/** One hop-1 seed the residual is computed against. */
export interface ResidualSeed {
  /** Stable passage/node id; echoed in {@link SeedResidualVector.seedId}. */
  id: string;
  /** Seed text, tokenized lexically when `tokens` is absent or as a union. */
  text?: string;
  /** Pre-tokenized seed content tokens, when the caller already has them. */
  tokens?: readonly string[];
  /** Seed embedding; must match the query vector's dimension to be used. */
  vector?: Float32Array;
}

/** Input to one {@link residualGate} pass. */
export interface ResidualGateInput {
  /** Hop-1 query embedding. When absent, only the lexical residual runs. */
  queryVector?: Float32Array;
  /** Hop-1 query content tokens. Never mutated. */
  queryTokens: readonly string[];
  /** Hop-1 seeds in ranking order; only the first `maxSeeds` are used. */
  seeds: readonly ResidualSeed[];
  /** Ids already emitted by hop 1; passed through for the fusion step. */
  visitedIds?: ReadonlySet<string>;
  /** Fraction of each seed direction to cancel; defaults to {@link RESIDUAL_DAMPING}. */
  damping?: number;
  /** Seed cap; defaults to {@link RESIDUAL_MAX_SEEDS}. */
  maxSeeds?: number;
}

/** One seed's vector residual, kept per seed so fusion can weight by rank. */
export interface SeedResidualVector {
  /** Id of the seed the residual was computed against. */
  seedId: string;
  /** Unit-normalized residual direction for this seed. */
  vector: Float32Array;
  /**
   * Cosine between the unit-normalized query and this seed
   * (`<q̂, v̂_i>`), i.e. exactly the coefficient `computeVectorResidual`
   * scales by `damping`. Recorded so a caller can see how much direction was
   * actually cancelled instead of guessing from the residual norm.
   */
  dotProduct: number;
}

/** Result of one gate pass. */
export interface ResidualGateOutput {
  /** `true` when the gate had nothing to contribute; caller keeps hop-1 behaviour. */
  isNoOp: boolean;
  /** Per-seed unit residuals, in seed order. */
  seedResiduals: SeedResidualVector[];
  /** Unit-normalized mean of all seed residuals; absent when there are none. */
  combinedVector?: Float32Array;
  /** Lexical residual tokens (or the full query token set on fallback). */
  residualTokens: string[];
  /** `true` when the lexical residual was empty and the full tokens were returned. */
  usedFullTokensFallback: boolean;
  /** Ids already visited in hop 1, for {@link fuseResidualRankings}. */
  visitedIds: ReadonlySet<string>;
}

/** One candidate from a hop-2/3 pass, before residual fusion. */
export interface ResidualHit {
  id: string;
  score: number;
}

/** A zero vector with `length` slots. */
function zeroVector(length: number): Float32Array {
  return new Float32Array(Math.max(0, length));
}

/**
 * Unit-normalize a vector.
 *
 * Returns a *new* array; the input is never mutated. A vector whose L2 norm is
 * zero or non-finite (all zeros, `NaN`/`Infinity` components) yields a zero
 * vector of the same length rather than `NaN`s — a zero-length residual is
 * meaningless but must never poison downstream dot products.
 */
export function l2Normalize(vector: Float32Array): Float32Array {
  const out = new Float32Array(vector.length);
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i] ?? 0;
    sumSquares += value * value;
  }
  const norm = Math.sqrt(sumSquares);
  if (!Number.isFinite(norm) || norm === 0) return out;
  for (let i = 0; i < vector.length; i += 1) {
    out[i] = (vector[i] ?? 0) / norm;
  }
  return out;
}

/**
 * Dot product over the shorter of the two lengths.
 *
 * Ragged embeddings must not throw: a seed from an older model dimension
 * simply contributes over the overlapping prefix. Callers that need exact
 * dimensional agreement check `a.length === b.length` themselves.
 */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let total = 0;
  for (let i = 0; i < length; i += 1) {
    total += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return total;
}

/** Clamp a damping fraction into `[0, 1]`; non-finite falls back to the constant. */
function clampDamping(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return RESIDUAL_DAMPING;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Orthogonal-direction residual of `queryVector` against one seed.
 *
 * Both vectors are unit-normalized first, so `<q, v_i>` is a true cosine and
 * `damping` is a dimensionless fraction of the seed's own direction:
 *
 *     r_i = normalize( q̂ − γ · <q̂, v̂_i> · v̂_i )
 *
 * For `0 < γ ≤ 1` this strictly reduces the cosine to `v_i`
 * (`c(1−γ) / sqrt(1 − γ(2−γ)c²) < c` for `c > 0`) while leaving the component
 * of `q̂` orthogonal to `v̂_i` untouched — that orthogonal part is the new
 * direction hop 2 should search.
 *
 * Degenerate cases: a zero/non-finite query or seed vector yields a zero
 * vector; the exact collinear case (`q === v_i`) at `γ = 1` has a zero raw
 * residual, and rather than returning `NaN`s from `0 / 0` the function falls
 * back to the unit query direction.
 */
export function computeVectorResidual(
  queryVector: Float32Array,
  seedVector: Float32Array,
  damping: number = RESIDUAL_DAMPING,
): Float32Array {
  const gamma = clampDamping(damping);
  const q = l2Normalize(queryVector);
  const v = l2Normalize(seedVector);
  if (q.length === 0) return zeroVector(queryVector.length);
  if (v.length === 0) return q;

  const projection = dotProduct(q, v);
  const raw = new Float32Array(q.length);
  for (let i = 0; i < q.length; i += 1) {
    // `v` may be shorter than `q` (ragged embeddings): the missing tail is 0.
    raw[i] = (q[i] ?? 0) - gamma * projection * (v[i] ?? 0);
  }

  let sumSquares = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const value = raw[i] ?? 0;
    sumSquares += value * value;
  }
  const magnitude = Math.sqrt(sumSquares);
  // Zero residual (`q === v_i` at γ = 1) or a magnitude below float noise —
  // a unit-vector dot product can land a few ulps above 1 and leave a
  // direction-reversed dust vector. Both fall back to the unit query instead
  // of returning a zero vector or a sign-flipped residual.
  if (!Number.isFinite(magnitude) || magnitude <= RESIDUAL_EPSILON) return q;

  const residual = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    residual[i] = (raw[i] ?? 0) / magnitude;
  }
  return residual;
}

/** Unicode word run: letters and digits only, no punctuation or underscores. */
const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

/**
 * Deterministic content tokenization for the lexical residual.
 *
 * NFKC-normalize and lowercase, split on `[\p{L}\p{N}]+`, then drop bilingual
 * function words ({@link isRetrievalStopword}) and single-character tokens,
 * deduplicating in first-occurrence order. No stemming, no synonymy, no
 * language detection: two runs over the same text must produce the same array,
 * otherwise the residual (`Q_rem`) is not reproducible.
 */
export function extractLexicalTokens(text: string): string[] {
  const out: string[] = [];
  if (typeof text !== "string" || text.length === 0) return out;
  const normalized = text.normalize("NFKC").toLowerCase();
  const seen = new Set<string>();
  for (const match of normalized.matchAll(TOKEN_PATTERN)) {
    const token = match[0];
    if (token.length < 2) continue;
    if (isRetrievalStopword(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** NFKC-lowercase a single token; `""` for non-strings. */
function normalizeToken(token: string): string {
  return typeof token === "string" ? token.normalize("NFKC").toLowerCase().trim() : "";
}

/** Normalize + dedupe a token list in first-occurrence order, dropping empties. */
function normalizeTokenList(tokens: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const token = normalizeToken(raw);
    if (token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * Lexical residual `Q_rem = Tokens(q) \ Tokens(S0)`.
 *
 * BM25/FTS cannot be orthogonalized, so the only way to stop hop 2 from
 * re-finding hop-1 passages is to stop asking for terms hop 1 already covered.
 * Both sides are NFKC-lowercased before set subtraction, so `Kündigung` in the
 * query matches `kündigung` in the seed.
 *
 * Three distinct cases, and the middle one matters:
 *
 * - `Q_rem` non-empty → `{ tokens: Q_rem, usedFallback: false }`, a genuine
 *   narrow query.
 * - `Q_rem` empty because hop 1 covered every term → `usedFallback: true` with
 *   the full query tokens. Returning `[]` would make hop 2 an empty FTS query
 *   (or, worse, an "everything" query); the full set keeps recall and the flag
 *   lets the caller damp the leg's weight instead.
 * - Query has no tokens at all → `{ tokens: [], usedFallback: false }`; there is
 *   nothing to fall back to.
 */
export function computeLexicalResidual(
  queryTokens: readonly string[],
  seedTokens: ReadonlySet<string>,
): { tokens: string[]; usedFallback: boolean } {
  const fullTokens = normalizeTokenList(queryTokens);
  if (fullTokens.length === 0) return { tokens: [], usedFallback: false };

  const covered = new Set<string>();
  for (const raw of seedTokens) {
    const token = normalizeToken(raw);
    if (token.length > 0) covered.add(token);
  }

  const remaining = fullTokens.filter((token) => !covered.has(token));
  if (remaining.length > 0) return { tokens: remaining, usedFallback: false };
  return { tokens: fullTokens, usedFallback: true };
}

/** Clamp a positive integer option, falling back on non-finite input. */
function positiveIntegerOption(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/** Unit-normalized mean of the per-seed residuals. */
function meanOfVectors(vectors: ReadonlyArray<Float32Array>, length: number): Float32Array {
  const mean = new Float32Array(length);
  if (vectors.length === 0 || length === 0) return mean;
  for (const vector of vectors) {
    for (let i = 0; i < length; i += 1) {
      mean[i] = (mean[i] ?? 0) + (vector[i] ?? 0) / vectors.length;
    }
  }
  const normalized = l2Normalize(mean);
  // Averaging anti-parallel residuals can cancel to zero; a zero combined
  // vector is honest ("the seeds disagree") and never NaN.
  return normalized;
}

/**
 * One residual-gate pass: vector residuals, combined direction, lexical
 * residual and the visited-id set the fusion step must exclude.
 *
 * Order is significant and deterministic:
 *
 * 1. `seeds.length === 0` → explicit fail-open: `isNoOp: true`, no residuals,
 *    the untouched query tokens, `usedFullTokensFallback: true`. Never throws.
 * 2. Seeds are capped to `maxSeeds` (default {@link RESIDUAL_MAX_SEEDS}) *in
 *    ranking order*; the tail is dropped, not sampled.
 * 3. Every capped seed with a `vector` whose length equals `queryVector.length`
 *    contributes one {@link SeedResidualVector}. Dimension mismatches (a seed
 *    embedded by a different model) are skipped, not stretched.
 * 4. `combinedVector` is the unit-normalized mean of those residuals.
 * 5. Lexical residual against the union of every capped seed's `tokens` and
 *    {@link extractLexicalTokens}`(seed.text)` — the union is taken over *all*
 *    capped seeds, because hop 1 covered all of them, not just the first.
 *
 * `isNoOp` reports `true` only when the gate produced neither a vector
 * residual nor a lexical residual (no usable seed vectors *and* no residual
 * tokens), so a caller can cheaply branch on "nothing changed".
 */
export function residualGate(input: ResidualGateInput): ResidualGateOutput {
  const visitedIds: ReadonlySet<string> = input.visitedIds ?? new Set<string>();

  if (input.seeds.length === 0) {
    return {
      isNoOp: true,
      seedResiduals: [],
      residualTokens: [...input.queryTokens],
      usedFullTokensFallback: true,
      visitedIds,
    };
  }

  const maxSeeds = positiveIntegerOption(input.maxSeeds, RESIDUAL_MAX_SEEDS);
  const seeds = input.seeds.slice(0, maxSeeds);
  const damping = clampDamping(input.damping);

  const queryVector = input.queryVector;
  const seedResiduals: SeedResidualVector[] = [];
  if (queryVector && queryVector.length > 0) {
    const queryUnit = l2Normalize(queryVector);
    const dimension = queryVector.length;
    for (const seed of seeds) {
      const vector = seed.vector;
      if (!vector || vector.length !== dimension) continue;
      const seedUnit = l2Normalize(vector);
      seedResiduals.push({
        seedId: seed.id,
        vector: computeVectorResidual(queryVector, vector, damping),
        // Cosine between the unit vectors — the coefficient the residual
        // scaled by `damping`, not the raw seed magnitude.
        dotProduct: dotProduct(queryUnit, seedUnit),
      });
    }
  }

  const combinedVector =
    seedResiduals.length === 0
      ? undefined
      : meanOfVectors(
          seedResiduals.map((entry) => entry.vector),
          queryVector?.length ?? 0,
        );

  const seedTokenUnion = new Set<string>();
  for (const seed of seeds) {
    for (const token of seed.tokens ?? []) {
      const normalized = normalizeToken(token);
      if (normalized.length > 0) seedTokenUnion.add(normalized);
    }
    for (const token of extractLexicalTokens(seed.text ?? "")) {
      seedTokenUnion.add(token);
    }
  }

  const lexical = computeLexicalResidual(input.queryTokens, seedTokenUnion);

  return {
    isNoOp: seedResiduals.length === 0 && lexical.tokens.length === 0,
    seedResiduals,
    ...(combinedVector === undefined ? {} : { combinedVector }),
    residualTokens: lexical.tokens,
    usedFullTokensFallback: lexical.usedFallback,
    visitedIds,
  };
}

/**
 * Reciprocal-rank fusion of hop-2/3 candidate lists, minus everything hop 1
 * already returned.
 *
 * Each per-seed list is the result of a *different* residual direction, so
 * their scores are not comparable and rank-only fusion is the correct
 * instrument (the same argument `fusion.ts` makes for RRF over calibrated
 * convex combination). The contribution of a hit at 0-based `rank` is
 * `1 / (rrfK + rank + 1)` with `rrfK = 30` — flatter than the engine's k=20
 * because residual lists are short and noisy, and a hit found by *several*
 * residuals is much more trustworthy than one found by a single direction.
 *
 * Invariants:
 *
 * - `visitedIds` are dropped outright; a hop-1 passage must never be
 *   re-emitted by a later hop, or the fusion step just re-ranks what hop 1
 *   already had.
 * - Duplicate ids across lists accumulate their RRF terms (that is the signal),
 *   while duplicates *within* one list count once — a list that repeats an id
 *   is a bug, not extra evidence.
 * - Output order is `(score DESC, id ASC)`, so equal scores break on the id and
 *   never on insertion order; two runs over the same input are identical.
 * - At most `topK` hits (default {@link RESIDUAL_DEFAULT_TOP_K}); `topK <= 0`
 *   returns `[]`.
 */
export function fuseResidualRankings(
  perSeedHits: ReadonlyArray<readonly ResidualHit[]>,
  options?: { visitedIds?: ReadonlySet<string>; topK?: number; rrfK?: number },
): ResidualHit[] {
  const visited = options?.visitedIds ?? new Set<string>();
  const rrfK = positiveIntegerOption(options?.rrfK, RESIDUAL_RRF_K);
  const topK =
    typeof options?.topK === "number" && Number.isFinite(options.topK)
      ? Math.floor(options.topK)
      : RESIDUAL_DEFAULT_TOP_K;
  if (topK <= 0) return [];

  const scores = new Map<string, number>();
  for (const hits of perSeedHits) {
    const seenInList = new Set<string>();
    hits.forEach((hit, rank) => {
      if (typeof hit?.id !== "string" || hit.id.length === 0) return;
      if (seenInList.has(hit.id)) return;
      seenInList.add(hit.id);
      if (visited.has(hit.id)) return;
      scores.set(hit.id, (scores.get(hit.id) ?? 0) + 1 / (rrfK + rank + 1));
    });
  }

  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, topK);
}
