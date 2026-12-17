/**
 * Wave D2 — pure enrichment planning.
 *
 * One module owns every deterministic decision the worker makes *before* an
 * extraction socket is opened, so a dry run and a real run can never drift:
 *
 *  - {@link baseDocumentKey} — the *base document* identity of a evidence
 *    `sourceUri` (`doc.md#chunk-3` and `doc.md` are one document), mirroring
 *    `packages/core/src/semantic-gain.ts`'s `baseDocumentUri`.
 *  - {@link planEnrichmentBatches} — the one chunk-packing planner used by
 *    `GraphEnrichmentWorker.batchChunks()` **and** by the zero-LLM
 *    {@link planEnrichment} estimator.
 *  - {@link clusterCoherentChunks} — coherent cross-document packing with an
 *    O(n·bounded) candidate walk instead of the Wave 34 O(n²) greedy scan, so a
 *    60k-chunk corpus packs in milliseconds rather than minutes.
 *  - {@link matchesSourcePrefix} / {@link sourceFilterAllows} — the path-boundary
 *    include/exclude matcher the CLI's `sourcePrefix` view uses.
 *
 * Everything here is pure: no engine writes, no clock, no sockets, and no
 * dependency on `enricher.ts` (which imports this module), so `planEnrichment`
 * works even when no LLM is configured.
 */

import { extractAutoEntities, type CortexEngine } from "@mocaos/cortex-core";

import { splitEvidenceIntoWindows, WORKER_MAX_WINDOW_CHARS } from "./enricher-windows.ts";

/* ------------------------------------------------------------- constants */

/** Chunks packed into one extraction call (both same-document and cross-doc). */
export const PLAN_DEFAULT_CHUNKS_PER_CALL = 12;
/** The hard ceiling on chunks per extraction call (was 4 before Wave 32). */
export const PLAN_MAX_CHUNKS_PER_CALL = 24;
/** Default characters of fenced evidence per extraction call (~12 chunks of prose). */
export const DEFAULT_MAX_BATCH_CHARS = 14_000;
/** Hard ceiling on a configurable same-document pack budget. */
export const MAX_BATCH_CHARS_CEILING = 100_000;
/** Floor of a configurable same-document pack budget. */
export const MIN_BATCH_CHARS = 2_000;
/**
 * Wave 34 — cross-document short-chunk packing defaults (restored by Wave 37).
 *
 * Four coherent documents / `7,500` characters keep each document a real output
 * budget while paying the prompt overhead once per topical cluster. A caller may
 * raise `maxCrossDocChunks` explicitly (up to the ceiling) and owns the trade.
 */
export const DEFAULT_MAX_CROSS_DOC_CHUNKS = 4;
/** Hard ceiling on a cross-document pack size (a caller may lower it, never raise past this). */
export const MAX_CROSS_DOC_CHUNKS_CEILING = 12;
/** Default characters of fenced evidence per *cross-document* call. */
export const DEFAULT_MAX_CROSS_DOC_PACK_CHARS = 7_500;
/** Floor of a configurable cross-document pack budget. */
export const MIN_CROSS_DOC_PACK_CHARS = 1_000;
/** Documents longer than this are split into overlapping extraction windows. */
export const DEFAULT_LONG_DOCUMENT_TRIGGER_CHARS = 3_200;
/** Floor of a configurable long-document window trigger. */
export const MIN_LONG_DOCUMENT_TRIGGER_CHARS = 1_000;
/** Ceiling of the long-document trigger (a 100k-char "short" document). */
export const MAX_LONG_DOCUMENT_TRIGGER_CHARS = 100_000;
/** Bound on a targeted (`sourceUris`) run; a CLI payload never fans out wider. */
export const MAX_SOURCE_URI_FILTERS = 200;
/** Bound on an include/exclude prefix list. */
export const MAX_SOURCE_PREFIX_FILTERS = 50;
/** Default sample size of the dry-run low-signal estimate. */
export const DEFAULT_PLAN_SAMPLE_SIZE = 200;

/**
 * Below this many cross-document candidates the packing keeps the exhaustive
 * Wave 34 greedy walk byte-for-byte; above it the bucketed candidate path runs.
 * Every existing fixture (12, 25, 64 chunks) therefore keeps its exact packs.
 */
const EXHAUSTIVE_PACK_LIMIT = 256;

const MIN_CHUNK_CHARS = 80;
const MIN_LETTER_RATIO = 0.3;
/**
 * Letters of word-like prose a chunk must keep outside markdown-table rows and
 * fence markers before it is treated as a real document rather than a stub.
 */
const MIN_PROSE_CHARS = 40;

export const LOW_SIGNAL_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "by",
  "from",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "as",
  "also",
  "new",
  "some",
  "many",
  "very",
  "more",
  "most",
  "such",
]);

/** Floor of an extraction call's output budget (a 1–2 chunk batch). */
const EXTRACTION_OUTPUT_TOKEN_FLOOR = 1_536;
/** Ceiling of an extraction call's output budget (a dense 18+ chunk batch). */
const EXTRACTION_OUTPUT_TOKEN_CEILING = 8_192;
/** Budget of a call that carries no chunk at all (`768 + 420·0` is below it). */
const EXTRACTION_OUTPUT_TOKENS_BASE = 768;
/** Output tokens a single fenced chunk is allowed to ask for. */
const EXTRACTION_OUTPUT_TOKENS_PER_CHUNK = 420;
/** Output tokens a chunk's content is allowed to ask for: `(chars/4)·1.1`. */
const EXTRACTION_OUTPUT_TOKENS_PER_CONTENT_TOKEN = 1.1;

/** Observed wall time of one extraction call, used only for a dry-run estimate. */
export const ASSUMED_SECONDS_PER_EXTRACTION_CALL = 3;

/** Fixed prompt overhead (wire preamble, scaffold, header, fence markers). */
const ESTIMATED_PROMPT_OVERHEAD_TOKENS = 420;
/** Characters per token used for the dry-run input estimate. */
const CHARS_PER_TOKEN = 4;

/* ---------------------------------------------------------------- helpers */

function clampInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/* ------------------------------------------------------- base-document keys */

/**
 * Base document identity of one source URI.
 *
 * A fragment (`#chunk-7`) and the `?part=`/`?chunk=` query markers are chunk
 * addressing, not document identity: six chunks of `doc://report.md#chunk-0..5`
 * are one document and must pack into one same-document call. Identical rule to
 * `baseDocumentUri()` in `packages/core/src/semantic-gain.ts`.
 *
 * Returns `undefined` when the URI carries no usable base (empty, blank, or only
 * chunk addressing), so the caller falls back to the evidence id.
 */
export function baseDocumentKey(sourceUri: string | null | undefined): string | undefined {
  if (typeof sourceUri !== "string") return undefined;
  const trimmed = sourceUri.trim();
  if (trimmed.length === 0) return undefined;

  const hashAt = trimmed.indexOf("#");
  const withoutFragment = hashAt === -1 ? trimmed : trimmed.slice(0, hashAt);
  const queryAt = withoutFragment.indexOf("?");
  if (queryAt === -1) {
    return withoutFragment.length > 0 ? withoutFragment : undefined;
  }

  const path = withoutFragment.slice(0, queryAt);
  const params = withoutFragment
    .slice(queryAt + 1)
    .split("&")
    .filter((param) => {
      const key = param.split("=")[0]?.trim().toLowerCase() ?? "";
      return key.length > 0 && key !== "part" && key !== "chunk";
    });
  const base = params.length > 0 ? `${path}?${params.join("&")}` : path;
  return base.length > 0 ? base : undefined;
}

/**
 * Stable document identity of one evidence record: its base `sourceUri`, or
 * `evidence://<id>` for evidence without a URI. Two chunks of one base document
 * share this key; two unrelated chunks never do.
 */
export function documentKeyForEvidence(evidence: {
  id: string;
  sourceUri?: string | null;
}): string {
  return baseDocumentKey(evidence.sourceUri) ?? `evidence://${evidence.id}`;
}

/* ------------------------------------------------- source prefix filtering */

/**
 * Path-boundary `sourcePrefix` matcher — the exact rule the CLI's recall view
 * uses (`packages/cli/src/{commands,server}.ts`).
 *
 *  - a prefix that carries a URI scheme is a true prefix match on a path
 *    boundary: `gitlab://org/repo-a` matches the repo itself and its files but
 *    never `gitlab://org/repo-ab/…`;
 *  - a bare path matches on a path-segment boundary, so `acme/agent-repo` never
 *    matches `acme/agent-repo-old`;
 *  - a trailing `/` already stops on a segment boundary.
 */
export function matchesSourcePrefix(uri: string, sourcePrefix: string): boolean {
  if (typeof uri !== "string" || typeof sourcePrefix !== "string") return false;
  if (sourcePrefix.length === 0) return false;
  if (sourcePrefix.includes("://")) {
    if (sourcePrefix.endsWith("/")) return uri.startsWith(sourcePrefix);
    return uri === sourcePrefix || uri.startsWith(`${sourcePrefix}/`);
  }
  if (sourcePrefix.endsWith("/")) return uri.includes(sourcePrefix);
  const escaped = sourcePrefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[/:])${escaped}($|[/?#])`, "u").test(uri);
}

/** Trims, dedupes and bounds a prefix filter list. */
export function normalizeSourcePrefixes(
  values: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SOURCE_PREFIX_FILTERS) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Trims, dedupes and bounds the optional targeted-document filter. */
export function normalizeSourceUris(
  values: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SOURCE_URI_FILTERS) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Include/exclude decision for one source URI.
 *
 * Exclude wins over include (`deny` always beats `allow`), an empty include list
 * means "everything", and a URI that cannot be matched by a non-empty include
 * list is filtered out. Evidence without a `sourceUri` can never satisfy an
 * include prefix, so it is only kept when no include list is set.
 */
export function sourceFilterAllows(
  sourceUri: string | null | undefined,
  includeSourcePrefixes: readonly string[] | undefined,
  excludeSourcePrefixes: readonly string[] | undefined,
): boolean {
  const uri = typeof sourceUri === "string" ? sourceUri : undefined;
  for (const prefix of excludeSourcePrefixes ?? []) {
    if (uri !== undefined && matchesSourcePrefix(uri, prefix)) return false;
  }
  const include = includeSourcePrefixes ?? [];
  if (include.length === 0) return true;
  if (uri === undefined) return false;
  return include.some((prefix) => matchesSourcePrefix(uri, prefix));
}

/* ---------------------------------------------------- low-signal predicate */

function isGarbledContent(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.length < MIN_CHUNK_CHARS) return true;
  let letters = 0;
  for (const char of trimmed) if (/\p{L}/u.test(char)) letters += 1;
  return letters / trimmed.length < MIN_LETTER_RATIO;
}

/**
 * Prose characters left once fenced code and markdown-table rows are removed.
 *
 * A pure table-separator block (`|---|---|`), a code-fence-only chunk or a
 * punctuation stub carries almost none; a document that merely *contains* a
 * table or a snippet keeps its prose lines and therefore its characters.
 */
function proseCharCount(content: string): number {
  const withoutTables = content
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return false;
      if (/^\|?[\s:|-]+\|?$/u.test(trimmed)) return false;
      if (/^\|.*\|$/u.test(trimmed)) return false;
      return true;
    })
    .join("\n");
  const withoutFenceMarkers = withoutTables.replace(/^[ \t]*```.*$/gmu, " ");
  let letters = 0;
  for (const word of withoutFenceMarkers.match(/\p{L}{2,}/gu) ?? []) letters += word.length;
  return letters;
}

/**
 * `skipped_low_signal` predicate: content the extractor would only burn tokens
 * on. Keeps the historic `< 80 chars or < 30% letter ratio` gate and adds
 * obvious non-prose stubs (pure markdown separators, numeric tables, symbol
 * soup) that keep a high letter ratio but carry fewer than
 * {@link MIN_PROSE_CHARS} letters of word-like prose.
 *
 * Fenced code is never dropped wholesale: a code chunk whose docstrings,
 * comments or identifiers spell real words clears the threshold and is
 * enriched, while a chunk of pure syntax does not.
 */
export function isLowSignalContent(content: string): boolean {
  if (isGarbledContent(content)) return true;
  return proseCharCount(content) < MIN_PROSE_CHARS;
}

/* ---------------------------------------------------- output token budget */

/**
 * Wave 34 — dynamic output-token budget of one extraction call.
 *
 * `min(8,192, max(1,536, 768 + 420·chunks))`, lifted by the content-proportional
 * floor `ceil(768 + (contentChars / 4) · 1.1)` when `contentChars` is given, so
 * a single 14,000-char window is not starved.
 */
export function extractionOutputTokenBudget(chunkCount: number, contentChars?: number): number {
  const chunks = Number.isFinite(chunkCount) ? Math.max(0, Math.trunc(chunkCount)) : 0;
  const chunkBudget = EXTRACTION_OUTPUT_TOKENS_BASE + EXTRACTION_OUTPUT_TOKENS_PER_CHUNK * chunks;
  let budget = chunkBudget;
  if (typeof contentChars === "number" && Number.isFinite(contentChars) && contentChars > 0) {
    const contentBudget =
      EXTRACTION_OUTPUT_TOKENS_BASE +
      (contentChars / 4) * EXTRACTION_OUTPUT_TOKENS_PER_CONTENT_TOKEN;
    if (!Number.isFinite(contentBudget)) return EXTRACTION_OUTPUT_TOKEN_CEILING;
    budget = Math.max(budget, Math.ceil(contentBudget));
  }
  return Math.min(
    EXTRACTION_OUTPUT_TOKEN_CEILING,
    Math.max(EXTRACTION_OUTPUT_TOKEN_FLOOR, budget),
  );
}

/* ------------------------------------------------------ coherence packing */

/** Entity/token signature of one short chunk, used for coherent packing. */
interface CoherenceSignature {
  entities: Set<string>;
  tokens: Set<string>;
}

function coherenceSignature(content: string, includeEntities = true): CoherenceSignature {
  const entities = new Set<string>();
  if (includeEntities) {
    try {
      for (const mention of extractAutoEntities(content)) {
        if (mention.normalizedName.length < 3) continue;
        entities.add(mention.normalizedName);
        if (entities.size >= 40) break;
      }
    } catch {
      // A signature is an optimisation: packing still works with tokens only.
    }
  }
  const tokens = new Set<string>();
  for (const raw of content.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []) {
    if (LOW_SIGNAL_WORDS.has(raw)) continue;
    tokens.add(raw);
    if (tokens.size >= 64) break;
  }
  return { entities, tokens };
}

/** `shared entities (weighted) + token Jaccard` of one candidate vs a pack. */
function coherenceScore(
  packEntities: ReadonlySet<string>,
  candidateEntities: ReadonlySet<string>,
  packTokens: ReadonlySet<string>,
  candidateTokens: ReadonlySet<string>,
): number {
  let sharedEntities = 0;
  for (const entity of candidateEntities) if (packEntities.has(entity)) sharedEntities += 1;
  let overlap = 0;
  for (const token of candidateTokens) if (packTokens.has(token)) overlap += 1;
  const union = packTokens.size + candidateTokens.size - overlap;
  const jaccard = union === 0 ? 0 : overlap / union;
  return sharedEntities * 10 + jaccard;
}

interface PackCandidate<T> {
  chunk: T;
  index: number;
  signature: CoherenceSignature;
  chars: number;
}

function contentOfChunk(chunk: unknown): string {
  return typeof (chunk as { content?: unknown })?.content === "string"
    ? ((chunk as { content: string }).content as string)
    : "";
}

/**
 * The greedy pack of one candidate list: seed with the first unused candidate,
 * then repeatedly add the unused candidate with the highest coherence score
 * (lowest index wins every tie) while the pack stays inside `maxPerPack` chunks
 * and `maxChars` characters.
 */
function greedyPacks<T>(
  candidates: readonly PackCandidate<T>[],
  maxPerPack: number,
  maxChars: number,
  packs: T[][],
): void {
  const used = new Array<boolean>(candidates.length).fill(false);
  for (let seed = 0; seed < candidates.length; seed += 1) {
    if (used[seed]) continue;
    const first = candidates[seed];
    if (first === undefined) continue;
    used[seed] = true;
    const pack: T[] = [first.chunk];
    const packEntities = new Set(first.signature.entities);
    const packTokens = new Set(first.signature.tokens);
    let chars = first.chars;

    while (pack.length < maxPerPack) {
      let bestIndex = -1;
      let bestScore = -1;
      for (let index = 0; index < candidates.length; index += 1) {
        if (used[index]) continue;
        const candidate = candidates[index];
        if (candidate === undefined) continue;
        if (chars + candidate.chars > maxChars) continue;
        const score = coherenceScore(
          packEntities,
          candidate.signature.entities,
          packTokens,
          candidate.signature.tokens,
        );
        if (score > bestScore) {
          bestScore = score;
          bestIndex = index;
        }
      }
      if (bestIndex === -1) break;
      const chosen = candidates[bestIndex];
      if (chosen === undefined) break;
      used[bestIndex] = true;
      pack.push(chosen.chunk);
      chars += chosen.chars;
      for (const entity of chosen.signature.entities) packEntities.add(entity);
      for (const token of chosen.signature.tokens) packTokens.add(token);
    }
    packs.push(pack);
  }
}

/**
 * Wave D2 — the per-corpus document frequency of a signature term, used only to
 * pick the *rarest* canonical term of a chunk as its coherence bucket. Rare
 * terms are topical; a boilerplate word shared by every document is not.
 */
function documentFrequencies(
  signatures: readonly CoherenceSignature[],
): Map<string, number> {
  const df = new Map<string, number>();
  for (const signature of signatures) {
    for (const entity of signature.entities) df.set(`e:${entity}`, (df.get(`e:${entity}`) ?? 0) + 1);
    for (const token of signature.tokens) df.set(`t:${token}`, (df.get(`t:${token}`) ?? 0) + 1);
  }
  return df;
}

/** The rarest canonical term of one chunk, or `undefined` for a blank chunk. */
function coherenceBucketKey(
  signature: CoherenceSignature,
  df: ReadonlyMap<string, number>,
): string | undefined {
  let bestKey: string | undefined;
  let bestDf = Number.POSITIVE_INFINITY;
  for (const entity of signature.entities) {
    const term = `e:${entity}`;
    const count = df.get(term) ?? 0;
    if (count < bestDf || (count === bestDf && bestKey !== undefined && term < bestKey)) {
      bestDf = count;
      bestKey = term;
    }
  }
  if (bestKey !== undefined) return bestKey;
  for (const token of signature.tokens) {
    // A pure number is usually a per-document identifier (a settlement id, a
    // version, a timestamp): keying on it would shatter the corpus into
    // singleton buckets and undo the cross-document packing it exists for.
    if (/^\p{N}+$/u.test(token)) continue;
    const term = `t:${token}`;
    const count = df.get(term) ?? 0;
    if (count < bestDf || (count === bestDf && bestKey !== undefined && term < bestKey)) {
      bestDf = count;
      bestKey = term;
    }
  }
  return bestKey;
}

/**
 * Wave 34 — cluster short chunks from *different* documents before packing.
 *
 * The greedy pass is deterministic (input order, lowest index wins every tie):
 * it seeds a pack with the first unused chunk and then repeatedly adds the
 * unused chunk with the highest coherence score — shared Auto-KG entities
 * first, lexical token overlap second — while the pack stays inside
 * `maxPerPack` chunks and `maxChars` characters.
 *
 * Wave D2 (perf): on a 60k-document corpus the Wave 34 inner scan was O(n²) —
 * every seed walked every still-unused chunk, and the live corpus never
 * finished. Small corpora (≤ {@link EXHAUSTIVE_PACK_LIMIT} candidates) keep the
 * exhaustive walk byte-for-byte, so every existing fixture's packs are
 * unchanged. Larger corpora bucket their chunks by the *rarest* signature term
 * (a topical entity or, for this path, a rare lexical token chosen by corpus
 * document frequency; a pure number never keys a bucket) and pack each bucket
 * in order inside the same `maxPerPack` / `maxChars` bounds: one linear pass,
 * topically coherent by construction, no quadratic scan.
 */
export function clusterCoherentChunks<T extends { id: string }>(
  chunks: readonly T[],
  options?: { maxPerPack?: number; maxChars?: number },
): T[][] {
  const cap = clampInt(
    options?.maxPerPack,
    1,
    MAX_CROSS_DOC_CHUNKS_CEILING,
    DEFAULT_MAX_CROSS_DOC_CHUNKS,
  );
  const maxChars = clampInt(
    options?.maxChars,
    500,
    MAX_BATCH_CHARS_CEILING,
    DEFAULT_MAX_CROSS_DOC_PACK_CHARS,
  );
  if (chunks.length === 0) return [];
  /**
   * The Auto-KG entity pass is the expensive half of a signature (~25 µs per
   * chunk). It only pays for itself on the exhaustive path this module always
   * ran; the bucketed path keys on rare lexical tokens instead, which keeps a
   * 60k-document corpus topical without 60k entity extractions.
   */
  const includeEntities = chunks.length <= EXHAUSTIVE_PACK_LIMIT;
  const candidates: PackCandidate<T>[] = chunks.map((chunk, index) => {
    const content = contentOfChunk(chunk);
    return {
      chunk,
      index,
      signature: coherenceSignature(content, includeEntities),
      chars: content.length,
    };
  });
  const packs: T[][] = [];

  if (candidates.length <= EXHAUSTIVE_PACK_LIMIT) {
    greedyPacks(candidates, cap, maxChars, packs);
    return packs;
  }

  const signatures = candidates.map((candidate) => candidate.signature);
  const df = documentFrequencies(signatures);
  const buckets = new Map<string, PackCandidate<T>[]>();
  for (const candidate of candidates) {
    const key = coherenceBucketKey(candidate.signature, df) ?? "\u0000no-signature";
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [candidate]);
    else bucket.push(candidate);
  }
  for (const bucket of buckets.values()) {
    /**
     * Bucket members already share their rarest term, so they are topically
     * related by construction: pack them in bucket order inside the same
     * `maxPerPack` / `maxChars` bounds, one linear pass per bucket. No inner
     * scan, no quadratic walk — the 60k-document corpus packs in milliseconds.
     */
    let pack: T[] = [];
    let chars = 0;
    for (const candidate of bucket) {
      if (pack.length > 0 && (pack.length >= cap || chars + candidate.chars > maxChars)) {
        packs.push(pack);
        pack = [];
        chars = 0;
      }
      pack.push(candidate.chunk);
      chars += candidate.chars;
    }
    if (pack.length > 0) packs.push(pack);
  }
  return packs;
}

/* ---------------------------------------------------------- batch planner */

/** One evidence chunk as the pure planner sees it. */
export interface PlanChunkInput {
  id: string;
  /** Base-document identity ({@link documentKeyForEvidence}). */
  documentKey: string;
  /** Characters of the parent evidence content. */
  chars: number;
  /** Full content when known (coherent clustering); `""` otherwise. */
  content?: string;
  /** Number of extraction windows this chunk splits into (1 = not windowed). */
  windowCount?: number;
  /** Characters per window, when known. */
  windowChars?: readonly number[];
}

/** One planned extraction call, addressing chunks/windows by input index. */
export interface PlannedBatch {
  /** Input indexes of the evidence chunks this call carries. */
  chunkIndexes: number[];
  /** Window index per `chunkIndexes` entry (windowed documents only). */
  windowIndexes?: number[];
  /** Characters this call sends. */
  chars: number;
  /** Base-document identity of the pack (the seed chunk's document). */
  documentKey: string;
  /** True when this call carries an extraction window of a long document. */
  windowed: boolean;
}

export interface EnrichmentBatchPlan {
  batches: PlannedBatch[];
  /** Evidence id → number of extraction windows. */
  windowCounts: Map<string, number>;
}

/** Clamped packing budgets actually used by a plan. */
export interface ResolvedBatchBudgets {
  chunksPerCall: number;
  maxCrossDocChunks: number;
  maxBatchChars: number;
  maxCrossDocPackChars: number;
  longDocumentTriggerChars: number;
  packWindowedDocs: boolean;
}

export interface BatchPlanOptions {
  chunksPerCall?: number;
  maxCrossDocChunks?: number;
  maxBatchChars?: number;
  maxCrossDocPackChars?: number;
  longDocumentTriggerChars?: number;
  packWindowedDocs?: boolean;
}

/**
 * Resolves every packing knob to its clamped value, once, for both the real run
 * and the dry-run estimator.
 *
 * `maxCrossDocPackChars` defaults to `7,500` while `maxBatchChars` is at/below
 * the `14,000` default; a caller that raises `maxBatchChars` without setting the
 * cross-document budget gets it scaled by the same ratio (so a 28,000-char
 * same-document budget implies a 15,000-char cross-document pack), never below
 * the floor and never above `maxBatchChars`.
 */
export function resolveBatchBudgets(options?: BatchPlanOptions): ResolvedBatchBudgets {
  const maxBatchChars = clampInt(
    options?.maxBatchChars,
    MIN_BATCH_CHARS,
    MAX_BATCH_CHARS_CEILING,
    DEFAULT_MAX_BATCH_CHARS,
  );
  const chunksPerCall = clampInt(
    options?.chunksPerCall,
    1,
    PLAN_MAX_CHUNKS_PER_CALL,
    PLAN_DEFAULT_CHUNKS_PER_CALL,
  );
  const maxCrossDocChunks = Math.min(
    chunksPerCall,
    clampInt(
      options?.maxCrossDocChunks,
      1,
      MAX_CROSS_DOC_CHUNKS_CEILING,
      DEFAULT_MAX_CROSS_DOC_CHUNKS,
    ),
  );
  const scaledCrossDoc = Math.min(
    maxBatchChars,
    Math.max(
      MIN_CROSS_DOC_PACK_CHARS,
      Math.round(
        maxBatchChars <= DEFAULT_MAX_BATCH_CHARS
          ? DEFAULT_MAX_CROSS_DOC_PACK_CHARS
          : (maxBatchChars * DEFAULT_MAX_CROSS_DOC_PACK_CHARS) / DEFAULT_MAX_BATCH_CHARS,
      ),
    ),
  );
  const maxCrossDocPackChars = clampInt(
    options?.maxCrossDocPackChars,
    MIN_CROSS_DOC_PACK_CHARS,
    maxBatchChars,
    scaledCrossDoc,
  );
  const longDocumentTriggerChars = clampInt(
    options?.longDocumentTriggerChars,
    MIN_LONG_DOCUMENT_TRIGGER_CHARS,
    MAX_LONG_DOCUMENT_TRIGGER_CHARS,
    DEFAULT_LONG_DOCUMENT_TRIGGER_CHARS,
  );
  return {
    chunksPerCall,
    maxCrossDocChunks,
    maxBatchChars,
    maxCrossDocPackChars,
    longDocumentTriggerChars,
    packWindowedDocs: options?.packWindowedDocs === true,
  };
}

/**
 * Number of extraction windows a document of `chars` characters splits into —
 * the exact `splitEvidenceIntoWindows` count when the text is known, and the
 * same closed form when only the length is (a dry run never reads a 60k corpus
 * into memory twice).
 */
export function estimateWindowCount(
  chars: number,
  options?: { maxWindowChars?: number; triggerChars?: number; overlapChars?: number; maxWindows?: number },
): number {
  const length = Number.isFinite(chars) ? Math.max(0, Math.trunc(chars)) : 0;
  const maxWindowChars = clampInt(options?.maxWindowChars, 200, 100_000, WORKER_MAX_WINDOW_CHARS);
  const triggerChars = clampInt(
    options?.triggerChars,
    1,
    1_000_000,
    DEFAULT_LONG_DOCUMENT_TRIGGER_CHARS,
  );
  const maxWindows = clampInt(options?.maxWindows, 1, 512, 12);
  const overlapChars = clampInt(
    options?.overlapChars,
    0,
    Math.max(0, maxWindowChars - 1),
    350,
  );
  if (length <= triggerChars || length === 0) return 1;
  const size = Math.max(1, Math.min(maxWindowChars, length));
  if (size >= length) return 1;
  const stride = Math.max(1, size - overlapChars);
  const naturalCount = Math.max(2, Math.ceil((length - size) / stride) + 1);
  return Math.max(2, Math.min(maxWindows, naturalCount));
}

/**
 * The one chunk-packing planner.
 *
 * Mirrors the Wave 34 `batchChunks()` order exactly:
 *
 *  1. a document longer than `longDocumentTriggerChars` is windowed (each
 *     window its own call, or — with `packWindowedDocs` — its doc's windows
 *     packed together, never mixed with another document);
 *  2. the short chunks of *one* base document pack up to `chunksPerCall` /
 *     `maxBatchChars`;
 *  3. single-chunk documents are clustered by {@link clusterCoherentChunks} and
 *     packed up to `maxCrossDocChunks` / `maxCrossDocPackChars`.
 *
 * Pure: same input, same plan, no engine, no clock.
 */
export function planEnrichmentBatches(
  chunks: readonly PlanChunkInput[],
  options?: BatchPlanOptions,
): EnrichmentBatchPlan {
  const budgets = resolveBatchBudgets(options);
  const batches: PlannedBatch[] = [];
  const windowCounts = new Map<string, number>();
  const shortByDocument = new Map<string, number[]>();
  /**
   * Wave D2 (`packWindowedDocs`): windows are grouped per *evidence chunk*, so
   * a pack never mixes two documents and every window credit maps onto exactly
   * one evidence record's `windowRemaining`.
   */
  const windowedByChunk = new Map<
    string,
    Array<{ chunkIndex: number; windowIndex: number; chars: number }>
  >();

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (chunk === undefined) continue;
    if (chunk.chars > budgets.longDocumentTriggerChars) {
      const count = Math.max(
        1,
        Math.trunc(chunk.windowCount ?? estimateWindowCount(chunk.chars, {
          triggerChars: budgets.longDocumentTriggerChars,
        })),
      );
      windowCounts.set(chunk.id, count);
      if (!budgets.packWindowedDocs) {
        for (let windowIndex = 0; windowIndex < count; windowIndex += 1) {
          batches.push({
            chunkIndexes: [index],
            windowIndexes: [windowIndex],
            chars: chunk.windowChars?.[windowIndex] ?? Math.ceil(chunk.chars / count),
            documentKey: chunk.documentKey,
            windowed: true,
          });
        }
        continue;
      }
      const list = windowedByChunk.get(chunk.id) ?? [];
      for (let windowIndex = 0; windowIndex < count; windowIndex += 1) {
        list.push({
          chunkIndex: index,
          windowIndex,
          chars: chunk.windowChars?.[windowIndex] ?? Math.ceil(chunk.chars / count),
        });
      }
      windowedByChunk.set(chunk.id, list);
      continue;
    }
    const list = shortByDocument.get(chunk.documentKey);
    if (list === undefined) shortByDocument.set(chunk.documentKey, [index]);
    else list.push(index);
  }

  // Same-document window packs: one document's windows share a call while the
  // pack stays inside the same-document budgets, and never leave the document.
  for (const windows of windowedByChunk.values()) {
    const documentKey = chunks[windows[0]?.chunkIndex ?? -1]?.documentKey ?? "";
    let current: PlannedBatch | undefined;
    let currentChars = 0;
    for (const window of windows) {
      const fits =
        current !== undefined &&
        current.chunkIndexes.length < budgets.chunksPerCall &&
        currentChars + window.chars <= budgets.maxBatchChars;
      if (fits && current !== undefined) {
        current.chunkIndexes.push(window.chunkIndex);
        (current.windowIndexes as number[]).push(window.windowIndex);
        current.chars += window.chars;
        currentChars += window.chars;
        continue;
      }
      current = {
        chunkIndexes: [window.chunkIndex],
        windowIndexes: [window.windowIndex],
        chars: window.chars,
        documentKey,
        windowed: true,
      };
      currentChars = window.chars;
      batches.push(current);
    }
  }

  const singleChunkDocuments: Array<{ index: number; id: string; content: string }> = [];
  for (const [documentKey, list] of shortByDocument) {
    const firstIndex = list[0];
    if (firstIndex === undefined) continue;
    if (list.length === 1) {
      const chunk = chunks[firstIndex];
      if (chunk === undefined) continue;
      singleChunkDocuments.push({
        index: firstIndex,
        id: chunk.id,
        content: chunk.content ?? "",
      });
      continue;
    }
    let current: PlannedBatch | undefined;
    let currentChars = 0;
    for (const index of list) {
      const chunk = chunks[index];
      if (chunk === undefined) continue;
      const fits =
        current !== undefined &&
        current.chunkIndexes.length < budgets.chunksPerCall &&
        currentChars + chunk.chars <= budgets.maxBatchChars;
      if (fits && current !== undefined) {
        current.chunkIndexes.push(index);
        current.chars += chunk.chars;
        currentChars += chunk.chars;
        continue;
      }
      current = {
        chunkIndexes: [index],
        chars: chunk.chars,
        documentKey,
        windowed: false,
      };
      currentChars = chunk.chars;
      batches.push(current);
    }
  }

  const crossDocPacks = clusterCoherentChunks(singleChunkDocuments, {
    maxPerPack: budgets.maxCrossDocChunks,
    maxChars: budgets.maxCrossDocPackChars,
  });
  for (const pack of crossDocPacks) {
    const first = pack[0];
    if (first === undefined) continue;
    let chars = 0;
    const chunkIndexes: number[] = [];
    for (const entry of pack) {
      const chunk = chunks[entry.index];
      if (chunk === undefined) continue;
      chunkIndexes.push(entry.index);
      chars += chunk.chars;
    }
    if (chunkIndexes.length === 0) continue;
    batches.push({
      chunkIndexes,
      chars,
      documentKey: chunks[first.index]?.documentKey ?? first.id,
      windowed: false,
    });
  }

  return { batches, windowCounts };
}

/* -------------------------------------------------------- dry-run planner */

export interface EnrichmentPlanOptions extends BatchPlanOptions {
  /** Parallel in-flight extraction calls the run would use (default 2). */
  concurrency?: number;
  /** Restrict to these `sourceUri` values (exact match, like the worker). */
  sourceUris?: readonly string[];
  /** Only chunks whose `sourceUri` matches one of these path prefixes. */
  includeSourcePrefixes?: readonly string[];
  /** Drop chunks whose `sourceUri` matches one of these path prefixes (wins). */
  excludeSourcePrefixes?: readonly string[];
  /** Chunks sampled for the low-signal estimate (default 200). */
  sampleSize?: number;
  /**
   * Exact cap on the eligible chunks this run would process, applied with the
   * same `slice(0, maxChunks)` `extractPhase()` uses. Omitted means unlimited.
   */
  maxChunks?: number;
  /** Long-document window budget in characters (default 5 000). */
  maxWindowChars?: number;
  /** Mirror a `recomputeOnOntologyChange` run (default false). */
  recomputeOnOntologyChange?: boolean;
  /** The extraction prompt hash such a run would write, when known. */
  promptHash?: string;
}

/** One document's share of a dry-run plan (top 20 reported). */
export interface EnrichmentPlanDocument {
  documentKey: string;
  chunks: number;
  batches: number;
  chars: number;
}

/**
 * A pure, zero-LLM estimate of the next enrichment run.
 *
 * Every count is derived from the *same* {@link planEnrichmentBatches} math the
 * real run uses, so `estimatedBatches` cannot drift from the calls a run would
 * spend. `lowSignalEstimated` says whether the low-signal skip count was
 * classified exactly (every eligible chunk sampled) or extrapolated from the
 * sample.
 */
export interface EnrichmentPlan {
  scopeId: string;
  /** Evidence rows in the scope (any status). */
  totalEvidence: number;
  /** Rows that are `active` and not expired. */
  activeEvidence: number;
  /** Rows skipped because they are retracted/superseded. */
  skippedInactive: number;
  /** Rows skipped because their validity window has passed. */
  skippedExpired: number;
  /** Rows dropped by `sourceUris` / include / exclude filters. */
  skippedFiltered: number;
  /** Chunks already enriched at their current content hash. */
  enrichedChunks: number;
  /** Chunks a previous run stamped terminally `skipped_low_signal`. */
  skippedLowSignalChunks: number;
  /** Chunks a run would reconsider (before low-signal classification). */
  eligibleChunks: number;
  /** Low-signal chunks among {@link eligibleChunks}. */
  estimatedLowSignalSkips: number;
  /** True when {@link estimatedLowSignalSkips} came from the sample. */
  lowSignalEstimated: boolean;
  /** Chunks a run would actually send to a model. */
  plannedChunks: number;
  /** Extraction windows over `plannedChunks` (windowed documents > 1). */
  estimatedWindows: number;
  /** Extraction calls the plan would make. */
  estimatedBatches: number;
  avgChunksPerBatch: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedSeconds: number;
  concurrency: number;
  assumedSecondsPerCall: number;
  sampleSize: number;
  /** Chunks whose content was read for the exact low-signal classification. */
  sampledChunks: number;
  /** Top 20 documents by planned chunks. */
  byDocument: EnrichmentPlanDocument[];
}

interface PlanEvidenceRow {
  id: string;
  source_uri: string | null;
  status: string;
  expired_at: number | null;
  content_hash: string;
  chars: number;
}

interface PlanStateRow {
  evidence_id: string;
  content_hash: string;
  status: string;
  prompt_hash: string | null;
}

function readStates(engine: CortexEngine, scopeId: string): Map<string, PlanStateRow> {
  const out = new Map<string, PlanStateRow>();
  const read = (sql: string): PlanStateRow[] =>
    engine.db.prepare(sql).all<PlanStateRow>(scopeId);
  try {
    let rows: PlanStateRow[] = [];
    try {
      rows = read(
        `SELECT evidence_id, content_hash, COALESCE(status, 'enriched') AS status, prompt_hash
         FROM enrichment_state WHERE scope_id = ?`,
      );
    } catch {
      // A scope the worker never touched still has core's table without the
      // worker's additive `prompt_hash` column: plan against the default path.
      rows = read(
        `SELECT evidence_id, content_hash, COALESCE(status, 'enriched') AS status,
                NULL AS prompt_hash
         FROM enrichment_state WHERE scope_id = ?`,
      );
    }
    for (const row of rows) out.set(row.evidence_id, row);
  } catch {
    // No enrichment_state yet: every chunk is unenriched.
  }
  return out;
}

/**
 * Reads the plaintext of at most `sampleSize` chunks through `engine.getEvidence`
 * — the one reader that decrypts a per-record key — so a dry run classifies the
 * same text a real run would, including on a crypto-shredding scope.
 */
function readContents(
  engine: CortexEngine,
  ids: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    try {
      const record = engine.getEvidence(id);
      if (record !== undefined && typeof record.content === "string") {
        out.set(id, record.content);
      }
    } catch {
      // Content is an optimisation for the estimate: lengths still plan.
    }
  }
  return out;
}

/**
 * Zero-LLM dry-run estimator of the next enrichment run.
 *
 * Reads only the scope's evidence rows (lengths, and the content of at most
 * `sampleSize` eligible chunks) plus `enrichment_state`; never opens a socket,
 * so it works with no LLM configured at all. Include/exclude filtering is the
 * same path-boundary rule {@link sourceFilterAllows} applies in `extractPhase`,
 * and **exclude always wins over include**.
 */
export function planEnrichment(
  engine: CortexEngine,
  scopeId: string,
  options?: EnrichmentPlanOptions,
): EnrichmentPlan {
  const sampleSize = clampInt(options?.sampleSize, 1, 10_000, DEFAULT_PLAN_SAMPLE_SIZE);
  const concurrency = clampInt(options?.concurrency, 1, 64, 2);
  const sourceUris = normalizeSourceUris(options?.sourceUris);
  const includeSourcePrefixes = normalizeSourcePrefixes(options?.includeSourcePrefixes);
  const excludeSourcePrefixes = normalizeSourcePrefixes(options?.excludeSourcePrefixes);
  const sourceUriSet = sourceUris !== undefined ? new Set(sourceUris) : undefined;
  const budgets = resolveBatchBudgets(options);
  const maxWindowChars = clampInt(options?.maxWindowChars, 200, 100_000, WORKER_MAX_WINDOW_CHARS);
  const promptHash = options?.recomputeOnOntologyChange === true ? options.promptHash : undefined;

  let rows: PlanEvidenceRow[] = [];
  try {
    rows = engine.db
      .prepare(
        `SELECT id, source_uri, status, expired_at, content_hash,
                COALESCE(LENGTH(content),
                         CAST(json_extract(metadata_json, '$.contentBytes') AS INTEGER),
                         0) AS chars
         FROM evidence WHERE scope_id = ?`,
      )
      .all<PlanEvidenceRow>(scopeId);
  } catch {
    rows = [];
  }
  const states = readStates(engine, scopeId);
  const now = Date.now();

  let activeEvidence = 0;
  let skippedInactive = 0;
  let skippedExpired = 0;
  let skippedFiltered = 0;
  let enrichedChunks = 0;
  let skippedLowSignalChunks = 0;
  const considered: PlanEvidenceRow[] = [];

  for (const row of rows) {
    if (row.status !== "active") {
      skippedInactive += 1;
      continue;
    }
    if (typeof row.expired_at === "number" && row.expired_at <= now) {
      skippedExpired += 1;
      continue;
    }
    activeEvidence += 1;
    if (sourceUriSet !== undefined && !(row.source_uri !== null && sourceUriSet.has(row.source_uri))) {
      skippedFiltered += 1;
      continue;
    }
    if (!sourceFilterAllows(row.source_uri, includeSourcePrefixes, excludeSourcePrefixes)) {
      skippedFiltered += 1;
      continue;
    }
    const recorded = states.get(row.id);
    if (recorded !== undefined && recorded.content_hash === row.content_hash) {
      if (recorded.status === "skipped_low_signal") {
        skippedLowSignalChunks += 1;
        continue;
      }
      if (recorded.status === "enriched") {
        const promptUnchanged = promptHash === undefined || recorded.prompt_hash === promptHash;
        if (promptUnchanged) {
          enrichedChunks += 1;
          continue;
        }
      }
    }
    considered.push(row);
  }

  const sampleIds = considered
    .slice(0, sampleSize)
    .map((row) => row.id);
  const contents = readContents(engine, sampleIds);
  const sampledChunks = contents.size;

  const planned: PlanChunkInput[] = [];
  let sampledLowSignal = 0;
  for (const row of considered) {
    const content = contents.get(row.id);
    if (content !== undefined && isLowSignalContent(content)) {
      sampledLowSignal += 1;
      continue;
    }
    /**
     * The plaintext length is authoritative whenever the record is not
     * crypto-shredded: `LENGTH(content)` and the window trigger both count
     * decoded characters, while `metadata.contentBytes` counts UTF-8 bytes and
     * would mis-classify a multi-byte document near the trigger.
     */
    const chars = content !== undefined ? content.length : row.chars;
    const chunk: PlanChunkInput = {
      id: row.id,
      documentKey: documentKeyForEvidence({ id: row.id, sourceUri: row.source_uri }),
      chars,
      content: content ?? "",
    };
    if (chars > budgets.longDocumentTriggerChars) {
      if (content !== undefined) {
        const windows = splitEvidenceIntoWindows(
          { id: row.id, content, sourceUri: row.source_uri },
          { maxWindowChars, triggerChars: budgets.longDocumentTriggerChars },
        );
        chunk.windowCount = windows.length;
        chunk.windowChars = windows.map((window) => window.text.length);
      } else {
        // A crypto-shredded or unsampled long document: the window *count* is
        // the exact closed form of the splitter for this length.
        chunk.windowCount = estimateWindowCount(chars, {
          maxWindowChars,
          triggerChars: budgets.longDocumentTriggerChars,
        });
      }
    }
    planned.push(chunk);
  }

  /**
   * Exactly the slice `extractPhase()` applies: the low-signal stubs are
   * already excluded, and `maxChunks` then bounds what a run would send.
   */
  const maxChunks =
    typeof options?.maxChunks === "number" && Number.isFinite(options.maxChunks)
      ? Math.max(0, Math.trunc(options.maxChunks))
      : undefined;
  const capped = maxChunks === undefined ? planned : planned.slice(0, maxChunks);

  const plan = planEnrichmentBatches(capped, {
    chunksPerCall: budgets.chunksPerCall,
    maxCrossDocChunks: budgets.maxCrossDocChunks,
    maxBatchChars: budgets.maxBatchChars,
    maxCrossDocPackChars: budgets.maxCrossDocPackChars,
    longDocumentTriggerChars: budgets.longDocumentTriggerChars,
    packWindowedDocs: budgets.packWindowedDocs,
  });

  let estimatedInputTokens = 0;
  let estimatedOutputTokens = 0;
  let estimatedWindows = 0;
  /**
   * Per document: the **unique chunks** it contributes (a cross-document pack
   * that carries the same document once still counts one chunk, and a windowed
   * document counts once, never once per window), the calls it takes part in,
   * and its share of the characters sent.
   */
  const byDocument = new Map<
    string,
    { documentKey: string; chunkIndexes: Set<number>; batches: number; chars: number }
  >();
  for (const batch of plan.batches) {
    const indexesByDocument = new Map<string, number[]>();
    let batchChars = 0;
    for (let slot = 0; slot < batch.chunkIndexes.length; slot += 1) {
      const index = batch.chunkIndexes[slot];
      if (index === undefined) continue;
      const chunk = capped[index];
      if (chunk === undefined) continue;
      const list = indexesByDocument.get(chunk.documentKey);
      if (list === undefined) indexesByDocument.set(chunk.documentKey, [index]);
      else list.push(index);
      if (batch.windowed) {
        estimatedWindows += 1;
        batchChars += batch.chars / batch.chunkIndexes.length;
      } else {
        batchChars += chunk.chars;
      }
    }
    const chars = batch.windowed ? batch.chars : batchChars;
    estimatedInputTokens +=
      Math.ceil(chars / CHARS_PER_TOKEN) + ESTIMATED_PROMPT_OVERHEAD_TOKENS;
    estimatedOutputTokens += extractionOutputTokenBudget(
      batch.chunkIndexes.length,
      chars,
    );
    for (const [documentKey, indexes] of indexesByDocument) {
      const entry = byDocument.get(documentKey) ?? {
        documentKey,
        chunkIndexes: new Set<number>(),
        batches: 0,
        chars: 0,
      };
      for (const index of indexes) entry.chunkIndexes.add(index);
      entry.batches += 1;
      entry.chars += Math.round(chars / indexesByDocument.size);
      byDocument.set(documentKey, entry);
    }
  }

  const estimatedBatches = plan.batches.length;
  const plannedChunks = capped.length;
  const lowSignalEstimated = considered.length > sampleSize;
  /**
   * A small corpus classifies every chunk exactly; a large one extrapolates
   * from the sample (and keeps the unsampled chunks in the batch estimate, so
   * `estimatedBatches` is an honest upper bound rather than a fabricated count).
   */
  const estimatedLowSignalSkips =
    lowSignalEstimated && sampledChunks > 0
      ? Math.round((sampledLowSignal / sampledChunks) * considered.length)
      : sampledLowSignal;
  return {
    scopeId,
    totalEvidence: rows.length,
    activeEvidence,
    skippedInactive,
    skippedExpired,
    skippedFiltered,
    enrichedChunks,
    skippedLowSignalChunks,
    eligibleChunks: considered.length,
    estimatedLowSignalSkips,
    lowSignalEstimated,
    plannedChunks,
    estimatedWindows,
    estimatedBatches,
    avgChunksPerBatch:
      estimatedBatches === 0
        ? 0
        : Number((plannedChunks / estimatedBatches).toFixed(2)),
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedSeconds: Number(
      ((estimatedBatches * ASSUMED_SECONDS_PER_EXTRACTION_CALL) / concurrency).toFixed(1),
    ),
    concurrency,
    assumedSecondsPerCall: ASSUMED_SECONDS_PER_EXTRACTION_CALL,
    sampleSize,
    sampledChunks,
    byDocument: [...byDocument.values()]
      .map((entry) => ({
        documentKey: entry.documentKey,
        chunks: entry.chunkIndexes.size,
        batches: entry.batches,
        chars: entry.chars,
      }))
      .sort(
        (left, right) =>
          right.chunks - left.chunks || left.documentKey.localeCompare(right.documentKey),
      )
      .slice(0, 20),
  };
}

/* ------------------------------------- observed-vs-ETA accuracy telemetry */

/** Target band for a dry-run ETA error: `<= 20%` (doc 22 §2.5 / plan §46C). */
export const ETA_TARGET_BAND_PCT = 20;

/**
 * The dry-run estimate shape accepted by {@link compareEnrichmentPlanToActual}.
 *
 * An {@link EnrichmentPlan} is directly assignable: it carries
 * `estimatedBatches`, `estimatedSeconds`, `estimatedInputTokens` and
 * `estimatedOutputTokens`. `estimatedLlmCalls`, `estimatedDurationSec` and
 * `estimatedMs` are accepted as explicit aliases so a caller can compare any
 * plan-shaped estimate without synthesising an `EnrichmentPlan`.
 */
export interface EnrichmentPlanEstimate {
  estimatedLlmCalls?: number;
  estimatedBatches?: number;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  estimatedMs?: number;
  estimatedDurationSec?: number;
  estimatedSeconds?: number;
  concurrency?: number;
  plannedChunks?: number;
}

/**
 * The observed outcome of one enrichment run, accepted by
 * {@link compareEnrichmentPlanToActual}.
 *
 * A `GraphEnrichmentResult` is directly assignable: it carries `elapsedMs`,
 * `phaseCalls`, `inputTokens`, `outputTokens` and `processedChunks`. `wallMs`
 * and `llmCalls` are explicit aliases: when both `wallMs` and `elapsedMs` are
 * present `wallMs` wins, and when `llmCalls` is absent the call count is
 * derived from the observed `phaseCalls` (extraction + semantic-gain LLM +
 * community LLM calls; bisection/salvage/deterministic counters are not calls).
 */
export interface ObservedEnrichmentActual {
  wallMs?: number;
  elapsedMs?: number;
  llmCalls?: number;
  phaseCalls?: {
    extract?: number;
    bisections?: number;
    salvaged?: number;
    semanticGainLlm?: number;
    semanticGainDet?: number;
    communities?: number;
  };
  inputTokens?: number;
  outputTokens?: number;
  processedChunks?: number;
}

/** Exact comparison of one dry-run plan against one observed run. */
export interface EnrichmentEtaComparison {
  /** The target band this comparison was judged against (`20` = 20%). */
  targetBandPct: number;
  estimatedMs: number;
  actualMs: number;
  /** `actualMs - estimatedMs`; positive means the run was slower than predicted. */
  etaErrorMs: number;
  /**
   * `|actualMs - estimatedMs| / estimatedMs * 100`, or `null` when the
   * estimate is zero and the actual is non-zero (no relative error is defined).
   * Both zero yields `0`.
   */
  etaErrorPct: number | null;
  /**
   * Signed ETA bias: `(actualMs - estimatedMs) / estimatedMs * 100`.
   * Positive = underestimated (run was slower than predicted);
   * negative = overestimated (run was faster than predicted).
   */
  etaBiasPct: number | null;
  estimatedCalls: number;
  actualCalls: number;
  callsErrorPct: number | null;
  estimatedInputTokens: number;
  actualInputTokens: number;
  inputTokensErrorPct: number | null;
  estimatedOutputTokens: number;
  actualOutputTokens: number;
  outputTokensErrorPct: number | null;
  /** Observed `(inputTokens + outputTokens) / processedChunks`. */
  actualTokensPerChunk: number;
  actualInputTokensPerChunk: number;
  actualOutputTokensPerChunk: number;
  actualCallsPerMinute: number;
  actualChunksPerMinute: number;
  /** True when `etaErrorPct !== null && etaErrorPct <= targetBandPct`. */
  withinTargetBand: boolean;
}

function nonNegative(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value > 0 ? value : 0;
}

function relativeErrorPct(estimated: number, actual: number, signed: boolean): number | null {
  if (estimated <= 0) {
    return actual <= 0 ? 0 : null;
  }
  const delta = actual - estimated;
  return ((signed ? delta : Math.abs(delta)) / estimated) * 100;
}

function estimateDurationMs(plan: EnrichmentPlanEstimate): number {
  if (plan.estimatedMs !== undefined) return nonNegative(plan.estimatedMs);
  if (plan.estimatedDurationSec !== undefined) return nonNegative(plan.estimatedDurationSec) * 1000;
  return nonNegative(plan.estimatedSeconds) * 1000;
}

function observedDurationMs(actual: ObservedEnrichmentActual): number {
  if (actual.wallMs !== undefined) return nonNegative(actual.wallMs);
  return nonNegative(actual.elapsedMs);
}

function observedLlmCalls(actual: ObservedEnrichmentActual): number {
  if (actual.llmCalls !== undefined) return nonNegative(actual.llmCalls);
  const calls = actual.phaseCalls;
  if (calls === undefined) return 0;
  return (
    nonNegative(calls.extract) +
    nonNegative(calls.semanticGainLlm) +
    nonNegative(calls.communities)
  );
}

/**
 * Wave 46 (D-15) — compare a zero-LLM dry-run plan against the observed run.
 *
 * Pure and exact: every relative error is derived from the observed wall time,
 * call count and token usage, and the ETA error is checked against the
 * `<= 20%` target band (doc 22 §2.5 / plan §46C).
 */
export function compareEnrichmentPlanToActual(
  plan: EnrichmentPlanEstimate,
  actual: ObservedEnrichmentActual,
): EnrichmentEtaComparison {
  const estimatedMs = estimateDurationMs(plan);
  const actualMs = observedDurationMs(actual);
  const estimatedCalls =
    plan.estimatedLlmCalls !== undefined
      ? nonNegative(plan.estimatedLlmCalls)
      : nonNegative(plan.estimatedBatches);
  const actualCalls = observedLlmCalls(actual);
  const estimatedInputTokens = nonNegative(plan.estimatedInputTokens);
  const estimatedOutputTokens = nonNegative(plan.estimatedOutputTokens);
  const actualInputTokens = nonNegative(actual.inputTokens);
  const actualOutputTokens = nonNegative(actual.outputTokens);
  const processedChunks = nonNegative(actual.processedChunks);
  const actualMinutes = actualMs / 60_000;
  const etaErrorPct = relativeErrorPct(estimatedMs, actualMs, false);
  const etaBiasPct = relativeErrorPct(estimatedMs, actualMs, true);

  const actualTokensPerChunk =
    processedChunks > 0 ? (actualInputTokens + actualOutputTokens) / processedChunks : 0;
  const actualInputTokensPerChunk =
    processedChunks > 0 ? actualInputTokens / processedChunks : 0;
  const actualOutputTokensPerChunk =
    processedChunks > 0 ? actualOutputTokens / processedChunks : 0;
  const actualCallsPerMinute = actualMinutes > 0 ? actualCalls / actualMinutes : 0;
  const actualChunksPerMinute = actualMinutes > 0 ? processedChunks / actualMinutes : 0;

  return {
    targetBandPct: ETA_TARGET_BAND_PCT,
    estimatedMs,
    actualMs,
    etaErrorMs: actualMs - estimatedMs,
    etaErrorPct,
    etaBiasPct,
    estimatedCalls,
    actualCalls,
    callsErrorPct: relativeErrorPct(estimatedCalls, actualCalls, false),
    estimatedInputTokens,
    actualInputTokens,
    inputTokensErrorPct: relativeErrorPct(estimatedInputTokens, actualInputTokens, false),
    estimatedOutputTokens,
    actualOutputTokens,
    outputTokensErrorPct: relativeErrorPct(estimatedOutputTokens, actualOutputTokens, false),
    actualTokensPerChunk,
    actualInputTokensPerChunk,
    actualOutputTokensPerChunk,
    actualCallsPerMinute,
    actualChunksPerMinute,
    withinTargetBand: etaErrorPct !== null && etaErrorPct <= ETA_TARGET_BAND_PCT,
  };
}

/** Aggregate summary across a set of ETA comparisons. */
export interface EnrichmentEtaAggregate {
  /** Total samples considered. */
  count: number;
  /** Samples with a defined relative ETA error (`etaErrorPct !== null`). */
  measuredCount: number;
  medianEtaErrorPct: number | null;
  p95EtaErrorPct: number | null;
  meanEtaErrorPct: number | null;
  /** Median signed bias; positive = underestimated / slower than predicted. */
  medianBiasPct: number | null;
  biasDirection: "underestimated" | "overestimated" | "mixed" | "none";
  underestimatedCount: number;
  overestimatedCount: number;
  withinTargetBandCount: number;
  /** Fraction in `0..1` of all samples inside the target band. */
  targetBandPassRate: number;
  targetBandPct: number;
}

function medianOf(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const lower = sorted[middle - 1] ?? 0;
  const upper = sorted[middle] ?? 0;
  return (lower + upper) / 2;
}

/** Nearest-rank quantile (`q` in `0..1`). */
function nearestRankQuantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil(q * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? null;
}

/**
 * Wave 46 (D-15) — aggregate ETA accuracy across multiple observed runs:
 * median and p95 absolute ETA error %, signed bias direction, and the
 * target-band (`<= 20%`) pass rate.
 */
export function aggregateEtaAccuracy(
  samples: readonly EnrichmentEtaComparison[],
): EnrichmentEtaAggregate {
  const errors: number[] = [];
  const biases: number[] = [];
  let withinTargetBandCount = 0;
  for (const sample of samples) {
    if (sample.etaErrorPct !== null && Number.isFinite(sample.etaErrorPct)) {
      errors.push(sample.etaErrorPct);
    }
    if (sample.etaBiasPct !== null && Number.isFinite(sample.etaBiasPct)) {
      biases.push(sample.etaBiasPct);
    }
    if (sample.withinTargetBand) withinTargetBandCount += 1;
  }
  const sortedErrors = [...errors].sort((left, right) => left - right);
  const sortedBiases = [...biases].sort((left, right) => left - right);
  const medianEtaErrorPct = medianOf(sortedErrors);
  const p95EtaErrorPct = nearestRankQuantile(sortedErrors, 0.95);
  const meanEtaErrorPct =
    sortedErrors.length === 0
      ? null
      : sortedErrors.reduce((sum, value) => sum + value, 0) / sortedErrors.length;
  const medianBiasPct = medianOf(sortedBiases);
  let underestimatedCount = 0;
  let overestimatedCount = 0;
  for (const bias of biases) {
    if (bias > 0) underestimatedCount += 1;
    else if (bias < 0) overestimatedCount += 1;
  }
  let biasDirection: EnrichmentEtaAggregate["biasDirection"];
  if (medianBiasPct === null || (underestimatedCount === 0 && overestimatedCount === 0)) {
    biasDirection = "none";
  } else if (medianBiasPct > 0) {
    biasDirection = "underestimated";
  } else if (medianBiasPct < 0) {
    biasDirection = "overestimated";
  } else if (underestimatedCount > 0 && overestimatedCount > 0) {
    biasDirection = "mixed";
  } else {
    biasDirection = "none";
  }
  return {
    count: samples.length,
    measuredCount: errors.length,
    medianEtaErrorPct,
    p95EtaErrorPct,
    meanEtaErrorPct,
    medianBiasPct,
    biasDirection,
    underestimatedCount,
    overestimatedCount,
    withinTargetBandCount,
    targetBandPassRate: samples.length > 0 ? withinTargetBandCount / samples.length : 0,
    targetBandPct: ETA_TARGET_BAND_PCT,
  };
}
