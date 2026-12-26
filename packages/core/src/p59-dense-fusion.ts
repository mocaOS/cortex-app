/**
 * Wave 59 — parent-document window scoring, cross-lingual balance protection
 * and calibrated dense/lexical/graph fusion.
 *
 * Two verified retrieval weaknesses motivate the three pure helpers here:
 *
 * 1. **Long-document passage vs document recall.** A long document is indexed
 *    as several passages. Scoring each passage in isolation misses the case
 *    where a neighbouring paragraph or the document as a whole carries the
 *    matching context, while simply adding passage scores together lets one
 *    noisy document occupy several slots. {@link scorePassageWithDocumentWindow}
 *    blends `max(passageScore, windowScore)` with the parent-document best
 *    (`docPriorWeight`), and {@link aggregateDocumentWindowScores} maps many
 *    passage hits to one ranked source using the maximum windowed passage score
 *    — never a sum — so document-level source diversity is preserved.
 *
 * 2. **Cross-lingual dilution.** A calibrated neural embedding can produce a
 *    strong cross-lingual cosine (for example a German query over an English
 *    passage) while lexical overlap is near zero and the graph/PPR arm only
 *    echoes same-language surface distractors. {@link fuseCalibratedArms}
 *    reads only general retrieval signals — embedder class (`neural` vs
 *    `hash`), lexical overlap sparsity / cross-script signal, and graph seed
 *    confidence — to shift weight to dense when that semantic regime holds.
 *    No dataset name, suite name, fixture name or query id is ever consulted.
 *
 * 3. **Embedder stamp integrity (OB-13).** {@link assertCompatibleEmbedderStamp}
 *    refuses cross-embedder / cross-dimension cosine comparison with a typed
 *    error, and resolves a missing or hashed embedder to the zero-key fallback
 *    stamp instead of failing.
 *
 * Everything is pure, deterministic and bounded: no model, socket, clock or
 * randomness. Ties break on score, then lexical id, so repeated runs are
 * byte-identical.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Shared numeric helpers
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** Finite, non-negative score; non-finite input falls back to zero. */
function nonNegativeScore(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

// ---------------------------------------------------------------------------
// Part 1 — embedder stamps (OB-13) and zero-key fallback
// ---------------------------------------------------------------------------

export type EmbedderClass = "neural" | "hash";

/** Wire-side embedder identity: every stored vector carries `(id, dim)`. */
export interface EmbedderStamp {
  embedderId: string;
  dim: number;
  /** Explicit class; inferred from `embedderId` when omitted. */
  class?: EmbedderClass;
  /** `true` only when the cosine scale is calibrated. Defaults to neural. */
  calibrated?: boolean;
}

export interface ResolvedEmbedderStamp {
  embedderId: string;
  dim: number;
  class: EmbedderClass;
  calibrated: boolean;
  /** `true` when the active embedder is the zero-key hash fallback. */
  zeroKeyFallback: boolean;
}

export const ZERO_KEY_EMBEDDER_ID = "cortex-ngram-hash-v2@256";
export const ZERO_KEY_EMBEDDER_DIM = 256;

const ZERO_KEY_RESOLVED_STAMP: Readonly<ResolvedEmbedderStamp> = Object.freeze({
  embedderId: ZERO_KEY_EMBEDDER_ID,
  dim: ZERO_KEY_EMBEDDER_DIM,
  class: "hash",
  calibrated: false,
  zeroKeyFallback: true,
});

export type EmbedderStampErrorCode = "invalid_stamp" | "embedder_mismatch" | "dim_mismatch";

/** Typed refusal for an invalid or cross-embedder vector comparison (OB-13). */
export class EmbedderStampError extends Error {
  readonly code: EmbedderStampErrorCode;
  readonly reference?: ResolvedEmbedderStamp;
  readonly candidate?: ResolvedEmbedderStamp;

  constructor(
    code: EmbedderStampErrorCode,
    message: string,
    reference?: ResolvedEmbedderStamp,
    candidate?: ResolvedEmbedderStamp,
  ) {
    super(message);
    this.name = "EmbedderStampError";
    this.code = code;
    this.reference = reference;
    this.candidate = candidate;
  }
}

/**
 * Infer the general embedder class from its identity string.
 *
 * Known local hash / n-gram identities are `"hash"`; ONNX and
 * OpenAI-compatible identities are `"neural"`. An explicit `class` field on
 * {@link EmbedderStamp} always takes precedence, so an unusual custom model id
 * never has to rely on this heuristic.
 */
export function inferEmbedderClass(embedderId: string): EmbedderClass {
  const normalized = String(embedderId ?? "").trim().toLowerCase();
  if (
    normalized.includes("hash") ||
    normalized.includes("ngram") ||
    normalized.includes("n-gram") ||
    normalized.includes("deterministic")
  ) {
    return "hash";
  }
  return "neural";
}

function resolveStampOrThrow(stamp: EmbedderStamp): ResolvedEmbedderStamp {
  const rawId = (stamp as { embedderId?: unknown } | null)?.embedderId;
  const rawDim = (stamp as { dim?: unknown } | null)?.dim;
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    throw new EmbedderStampError("invalid_stamp", "embedder stamp requires a non-empty embedderId");
  }
  if (
    typeof rawDim !== "number" ||
    !Number.isFinite(rawDim) ||
    rawDim <= 0 ||
    Math.floor(rawDim) !== rawDim
  ) {
    throw new EmbedderStampError(
      "invalid_stamp",
      `embedder stamp '${rawId.trim()}' requires a positive integer dim`,
    );
  }
  const embedderId = rawId.trim();
  const embedderClass =
    stamp.class === "neural" || stamp.class === "hash"
      ? stamp.class
      : inferEmbedderClass(embedderId);
  const calibrated =
    typeof stamp.calibrated === "boolean" ? stamp.calibrated : embedderClass === "neural";
  return {
    embedderId,
    dim: rawDim,
    class: embedderClass,
    calibrated,
    zeroKeyFallback: embedderClass === "hash",
  };
}

/**
 * Resolve one stamp, or the zero-key hash fallback when none is configured.
 * Invalid stamps fail closed with {@link EmbedderStampError}.
 */
export function resolveEmbedderStamp(
  stamp?: EmbedderStamp | null,
): ResolvedEmbedderStamp {
  if (stamp === null || stamp === undefined) return { ...ZERO_KEY_RESOLVED_STAMP };
  return resolveStampOrThrow(stamp);
}

/**
 * Enforce the OB-13 embedder stamp before any cosine comparison.
 *
 * - A missing reference (`undefined` / `null`) means no neural embedder is
 *   configured: the call degrades cleanly to the zero-key hash stamp instead of
 *   throwing.
 * - A provided reference and candidate must share `embedderId`, class and
 *   `dim`; a cross-embedder or cross-dimension pair throws
 *   {@link EmbedderStampError} with a typed `code`.
 * - With a reference and no candidate, the reference stamp is returned as
 *   resolved.
 */
export function assertCompatibleEmbedderStamp(
  reference?: EmbedderStamp | null,
  candidate?: EmbedderStamp | null,
): ResolvedEmbedderStamp {
  if (reference === null || reference === undefined) {
    return { ...ZERO_KEY_RESOLVED_STAMP };
  }
  const resolvedReference = resolveStampOrThrow(reference);
  if (candidate === null || candidate === undefined) return resolvedReference;

  const resolvedCandidate = resolveStampOrThrow(candidate);
  if (
    resolvedReference.embedderId !== resolvedCandidate.embedderId ||
    resolvedReference.class !== resolvedCandidate.class
  ) {
    throw new EmbedderStampError(
      "embedder_mismatch",
      `refusing cross-embedder comparison: '${resolvedReference.embedderId}' vs '${resolvedCandidate.embedderId}'`,
      resolvedReference,
      resolvedCandidate,
    );
  }
  if (resolvedReference.dim !== resolvedCandidate.dim) {
    throw new EmbedderStampError(
      "dim_mismatch",
      `refusing cross-dimension comparison for '${resolvedReference.embedderId}': ${resolvedReference.dim} vs ${resolvedCandidate.dim}`,
      resolvedReference,
      resolvedCandidate,
    );
  }
  return resolvedReference;
}

// ---------------------------------------------------------------------------
// Part 2 — parent-document window passage scoring and document mapping
// ---------------------------------------------------------------------------

/** Default parent-document prior weight. */
export const DEFAULT_DOC_PRIOR_WEIGHT = 0.2;

function resolveDocPriorWeight(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_DOC_PRIOR_WEIGHT;
  return clamp01(value);
}

export interface PassageDocumentWindowInput {
  passageId?: string;
  documentId?: string;
  /** Exact passage-level score from the retrieval arm. */
  passageScore: number;
  /**
   * Exact scores of the sibling passages in the same parent-document window
   * (for example neighbouring chunks of one paragraph/section). The maximum is
   * used; the passage's own score always participates.
   */
  windowScores?: readonly number[];
  /** Precomputed parent-window maximum, when the caller already aggregated it. */
  windowScore?: number;
  /** Best passage score anywhere in the parent document. */
  docBest?: number;
  /** Alias accepted for `docBest`. */
  documentBest?: number;
  /** Parent-document prior weight in `[0, 1]`; defaults to `0.2`. */
  docPriorWeight?: number;
}

export interface PassageDocumentWindowScore {
  passageId: string;
  documentId: string;
  /** Exact passage score after sanitizing (non-finite / negative -> 0). */
  exactScore: number;
  /** `max(passageScore, surrounding parcel/window maximum)`. */
  windowScore: number;
  /** Parent-document best, always at least `windowScore`. */
  docBest: number;
  docPriorWeight: number;
  /** `windowScore * (1 - docPriorWeight) + docBest * docPriorWeight`. */
  score: number;
}

/**
 * Score one passage with its surrounding parent-document window and document
 * prior:
 *
 *     windowScore = max(passageScore, parentWindowMax)
 *     score       = windowScore * (1 - docPriorWeight) + docBest * docPriorWeight
 *
 * The formula is monotone in every input: a passage never loses its exact
 * score (`docPriorWeight = 0` keeps `windowScore`), the parent-window maximum
 * can lift a weak sibling hit inside the same section, and `docBest` adds a
 * bounded document-level prior (`docPriorWeight = 1` maps every passage to
 * `docBest`). Non-finite and negative inputs are sanitized to `0`; `docBest`
 * is floored at `windowScore` so a lower caller value can never invert the
 * blend.
 */
export function scorePassageWithDocumentWindow(
  input: PassageDocumentWindowInput,
): PassageDocumentWindowScore {
  const exactScore = nonNegativeScore(input.passageScore);
  let windowMax = exactScore;
  if (Array.isArray(input.windowScores)) {
    for (const raw of input.windowScores) {
      const value = nonNegativeScore(raw);
      if (value > windowMax) windowMax = value;
    }
  }
  if (typeof input.windowScore === "number" && Number.isFinite(input.windowScore)) {
    const explicit = nonNegativeScore(input.windowScore);
    if (explicit > windowMax) windowMax = explicit;
  }

  let explicitDocBest = 0;
  if (typeof input.docBest === "number" && Number.isFinite(input.docBest)) {
    explicitDocBest = nonNegativeScore(input.docBest);
  } else if (typeof input.documentBest === "number" && Number.isFinite(input.documentBest)) {
    explicitDocBest = nonNegativeScore(input.documentBest);
  }
  const docBest = Math.max(windowMax, explicitDocBest);
  const docPriorWeight = resolveDocPriorWeight(input.docPriorWeight);
  const blended = windowMax * (1 - docPriorWeight) + docBest * docPriorWeight;

  return {
    passageId: typeof input.passageId === "string" ? input.passageId : "",
    documentId: typeof input.documentId === "string" ? input.documentId : "",
    exactScore,
    windowScore: windowMax,
    docBest,
    docPriorWeight,
    score: Number.isFinite(blended) ? blended : 0,
  };
}

export interface DocumentWindowPassage {
  id: string;
  /** Parent source document; defaults to the passage `id`. */
  documentId?: string;
  /** Exact passage-level score. */
  score: number;
  /**
   * Parent-window / paragraph group inside the document. Passages that omit
   * `windowId` share the whole document as their parent window; a long
   * multi-paragraph document should pass a section/paragraph window id so
   * local neighbours lift each other separately from the global document best.
   */
  windowId?: string;
  /** Optional explicit parent-window maximum override. */
  windowScore?: number;
}

export interface DocumentWindowAggregationOptions {
  /** Parent-document prior weight in `[0, 1]`; defaults to `0.2`. */
  docPriorWeight?: number;
  /** Representative passages retained per document; defaults to `1`. */
  maxPassagesPerDocument?: number;
  /** Maximum ranked source documents returned; defaults to all. */
  maxDocuments?: number;
}

export interface ScoredDocumentWindowPassage {
  id: string;
  documentId: string;
  windowId: string;
  exactScore: number;
  windowScore: number;
  docBest: number;
  score: number;
}

export interface ScoredDocumentSource {
  documentId: string;
  /** Maximum windowed passage score (never a sum of passage scores). */
  score: number;
  /** Highest-ranked representative passage for the document. */
  bestPassageId: string;
  /** Distinct representative passage ids, capped for source diversity. */
  passageIds: string[];
  /** All passage hits mapped into this single source. */
  passageHits: number;
}

export interface DocumentWindowAggregationResult {
  passages: ScoredDocumentWindowPassage[];
  documents: ScoredDocumentSource[];
  /** Extra passage hits collapsed into an already-ranked document. */
  collapsedPassages: number;
}

function resolvePassageLimit(value?: number): number {
  if (value === undefined) return 1;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function resolveDocumentLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (value === Number.POSITIVE_INFINITY) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Map every passage hit through parent-window scoring and collapse multiple
 * hits from one document into a single ranked source.
 *
 * Grouping is deterministic and uses only passage/document/window ids:
 *
 * - `docBest` is the maximum exact passage score in the parent document.
 * - The parent-window maximum is the maximum exact score (or explicit
 *   `windowScore`) among passages sharing `(documentId, windowId)`.
 * - Each passage is scored by {@link scorePassageWithDocumentWindow}.
 * - A document's score is the **maximum** windowed passage score — never the
 *   sum — so adding noisy passages from a document cannot inflate it or let
 *   one document occupy several ranked source slots. `passageHits` still
 *   reports how many hits were mapped away.
 *
 * Sources sort by score descending then `documentId` ascending; passages sort
 * deterministically by windowed score, exact score, id, then window id.
 */
export function aggregateDocumentWindowScores(
  passages: readonly DocumentWindowPassage[],
  options: DocumentWindowAggregationOptions = {},
): DocumentWindowAggregationResult {
  const list = Array.isArray(passages) ? passages : [];
  const docPriorWeight = resolveDocPriorWeight(options.docPriorWeight);

  interface PreparedPassage {
    index: number;
    id: string;
    documentId: string;
    windowId: string;
    exactScore: number;
    explicitWindowScore: number;
  }

  const prepared: PreparedPassage[] = [];
  const docBestByDoc = new Map<string, number>();
  const windowBestByKey = new Map<string, number>();

  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (entry === undefined) continue;
    const id = typeof entry.id === "string" ? entry.id : String(entry.id ?? "");
    const documentId =
      typeof entry.documentId === "string" && entry.documentId.length > 0
        ? entry.documentId
        : id;
    const windowId =
      typeof entry.windowId === "string" && entry.windowId.length > 0
        ? entry.windowId
        : documentId;
    const exactScore = nonNegativeScore(entry.score);
    const explicitWindowScore =
      typeof entry.windowScore === "number" && Number.isFinite(entry.windowScore)
        ? nonNegativeScore(entry.windowScore)
        : 0;
    prepared.push({
      index,
      id,
      documentId,
      windowId,
      exactScore,
      explicitWindowScore,
    });

    const currentDocBest = docBestByDoc.get(documentId) ?? 0;
    if (exactScore > currentDocBest) docBestByDoc.set(documentId, exactScore);
    const windowKey = `${documentId}\u0000${windowId}`;
    const currentWindowBest = windowBestByKey.get(windowKey) ?? 0;
    const windowContribution = Math.max(exactScore, explicitWindowScore);
    if (windowContribution > currentWindowBest) {
      windowBestByKey.set(windowKey, windowContribution);
    }
  }

  const scoredPassages: ScoredDocumentWindowPassage[] = [];
  const byDocument = new Map<string, ScoredDocumentWindowPassage[]>();
  for (const entry of prepared) {
    const windowKey = `${entry.documentId}\u0000${entry.windowId}`;
    const windowBest = Math.max(
      windowBestByKey.get(windowKey) ?? entry.exactScore,
      entry.explicitWindowScore,
    );
    const scored = scorePassageWithDocumentWindow({
      passageId: entry.id,
      documentId: entry.documentId,
      passageScore: entry.exactScore,
      windowScore: windowBest,
      docBest: docBestByDoc.get(entry.documentId) ?? entry.exactScore,
      docPriorWeight,
    });
    const scoredPassage: ScoredDocumentWindowPassage = {
      id: entry.id,
      documentId: entry.documentId,
      windowId: entry.windowId,
      exactScore: scored.exactScore,
      windowScore: scored.windowScore,
      docBest: scored.docBest,
      score: scored.score,
    };
    scoredPassages.push(scoredPassage);
    const bucket = byDocument.get(entry.documentId);
    if (bucket === undefined) byDocument.set(entry.documentId, [scoredPassage]);
    else bucket.push(scoredPassage);
  }

  const passageLimit = resolvePassageLimit(options.maxPassagesPerDocument);
  const documents: ScoredDocumentSource[] = [];
  for (const [documentId, bucket] of byDocument) {
    const ordered = [...bucket].sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (right.exactScore !== left.exactScore) return right.exactScore - left.exactScore;
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      if (left.windowId !== right.windowId) return left.windowId < right.windowId ? -1 : 1;
      return 0;
    });
    const best = ordered[0];
    if (best === undefined) continue;
    const passageIds: string[] = [];
    const seenIds = new Set<string>();
    for (const entry of ordered) {
      if (passageIds.length >= passageLimit) break;
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      passageIds.push(entry.id);
    }
    documents.push({
      documentId,
      score: best.score,
      bestPassageId: best.id,
      passageIds,
      passageHits: bucket.length,
    });
  }

  const collapsedPassages = scoredPassages.length - documents.length;
  documents.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.documentId === right.documentId) return 0;
    return left.documentId < right.documentId ? -1 : 1;
  });
  const limit = resolveDocumentLimit(options.maxDocuments, documents.length);

  return {
    passages: scoredPassages,
    documents: documents.slice(0, limit),
    collapsedPassages,
  };
}

// ---------------------------------------------------------------------------
// Part 3 — general lexical overlap and cross-script signals
// ---------------------------------------------------------------------------

function contentTokenSet(text: string): Set<string> {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  const out = new Set<string>();
  const words = normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  for (const word of words) {
    if (!isRetrievalStopword(word)) {
      const stem = retrievalStem(word);
      if (stem.length > 0) out.add(stem);
    }
    if (word.includes("-") || word.includes("_")) {
      for (const part of word.split(/[-_]+/u)) {
        if (part.length === 0 || part === word || isRetrievalStopword(part)) continue;
        const stem = retrievalStem(part);
        if (stem.length > 0) out.add(stem);
      }
    }
  }
  return out;
}

/**
 * Maximum fraction of query content tokens covered by any candidate text,
 * in `[0, 1]` (stopwords dropped, conservative English stemming).
 *
 * The maximum is the lexical-arm grounding signal: a query that shares no
 * content token with any candidate reads `0` (the cross-lingual / paraphrase
 * regime), while a query whose exact hit shares its terms reads near `1`.
 */
export function measureLexicalOverlap(
  query: string,
  contents: readonly string[],
): number {
  const queryTokens = contentTokenSet(query);
  if (queryTokens.size === 0 || !Array.isArray(contents) || contents.length === 0) return 0;
  let best = 0;
  for (const content of contents) {
    const candidateTokens = contentTokenSet(content);
    if (candidateTokens.size === 0) continue;
    let matched = 0;
    for (const token of queryTokens) {
      if (candidateTokens.has(token)) matched += 1;
    }
    const coverage = matched / queryTokens.size;
    if (coverage > best) best = coverage;
  }
  return clamp01(best);
}

const SCRIPT_PATTERNS: ReadonlyArray<{ script: string; pattern: RegExp }> = [
  { script: "latin", pattern: /\p{Script=Latin}/u },
  { script: "cyrillic", pattern: /\p{Script=Cyrillic}/u },
  { script: "greek", pattern: /\p{Script=Greek}/u },
  { script: "arabic", pattern: /\p{Script=Arabic}/u },
  { script: "hebrew", pattern: /\p{Script=Hebrew}/u },
  { script: "han", pattern: /\p{Script=Han}/u },
  { script: "hiragana", pattern: /\p{Script=Hiragana}/u },
  { script: "katakana", pattern: /\p{Script=Katakana}/u },
  { script: "hangul", pattern: /\p{Script=Hangul}/u },
  { script: "devanagari", pattern: /\p{Script=Devanagari}/u },
  { script: "thai", pattern: /\p{Script=Thai}/u },
];

/** Dominant Unicode script of the letters in `text`, or `undefined` when letterless. */
export function detectDominantScript(text: string): string | undefined {
  const counts = new Map<string, number>();
  for (const character of String(text ?? "")) {
    for (const entry of SCRIPT_PATTERNS) {
      if (entry.pattern.test(character)) {
        counts.set(entry.script, (counts.get(entry.script) ?? 0) + 1);
        break;
      }
    }
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [script, count] of counts) {
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  return best;
}

/** True when two texts have different dominant scripts (e.g. Latin vs Cyrillic/Han). */
export function isCrossScriptPair(left: string, right: string): boolean {
  const leftScript = detectDominantScript(left);
  const rightScript = detectDominantScript(right);
  return (
    leftScript !== undefined &&
    rightScript !== undefined &&
    leftScript !== rightScript
  );
}

// ---------------------------------------------------------------------------
// Part 4 — calibrated dense/lexical/graph fusion
// ---------------------------------------------------------------------------

export interface CalibratedArmWeights {
  dense: number;
  lexical: number;
  graph: number;
}

export interface CalibratedArmCandidate {
  id: string;
  /** Calibrated dense cosine (neural) or hash cosine, in `[0, 1]`. */
  denseScore?: number;
  /** Normalized lexical arm score, in `[0, 1]`. */
  lexicalScore?: number;
  /** Normalized graph arm score, in `[0, 1]`. */
  graphScore?: number;
  /** Alias for `graphScore` (PPR leg). */
  pprScore?: number;
  /** Graph seed confidence for this candidate, in `[0, 1]`. */
  graphSeedConfidence?: number;
}

export interface CalibratedArmFusionInput<T extends CalibratedArmCandidate = CalibratedArmCandidate> {
  candidates: readonly T[];
  /** Active configured embedder; missing resolves to zero-key fallback. */
  embedder?: EmbedderStamp | null;
  /** Optional stored-vector stamp; mismatches are refused via OB-13. */
  vectorStamp?: EmbedderStamp | null;
  /** Query text for deriving lexical overlap / cross-script signals. */
  query?: string;
  /** Candidate text accessor used with `query` when signals are not explicit. */
  contentOf?: (candidate: T) => string | undefined;
  /** Explicit lexical overlap in `[0, 1]`; derived from `query` when omitted. */
  lexicalOverlap?: number;
  /** Explicit cross-script flag; derived from `query` + content when omitted. */
  crossScript?: boolean;
  /** Explicit graph seed confidence in `[0, 1]`; defaults to candidate max or 0.5. */
  graphSeedConfidence?: number;
}

export interface CalibratedFusionProfile {
  embedderClass: EmbedderClass;
  zeroKeyFallback: boolean;
  calibratedDense: boolean;
  /** Strongest dense score observed in the candidate set. */
  denseTop: number;
  lexicalOverlap: number;
  crossScript: boolean;
  /** `true` when neural dense is strong in a lexically sparse regime. */
  crossLingualProtection: boolean;
  graphSeedConfidence: number;
  weights: CalibratedArmWeights;
}

export interface FusedCalibratedArm {
  id: string;
  rank: number;
  score: number;
  denseScore: number;
  lexicalScore: number;
  graphScore: number;
  contributions: CalibratedArmWeights;
}

export interface CalibratedArmFusionResult {
  ranked: FusedCalibratedArm[];
  profile: CalibratedFusionProfile;
}

/** Below/at this lexical overlap the query is treated as lexically sparse. */
export const SPARSE_LEXICAL_OVERLAP_THRESHOLD = 0.2;
/** Cross-script signal tolerates more shared proper nouns before it stops protecting dense. */
export const CROSS_SCRIPT_LEXICAL_OVERLAP_MAX = 0.35;
/** Strong calibrated neural dense head needed to activate cross-lingual protection. */
export const STRONG_NEURAL_DENSE_THRESHOLD = 0.55;
/** Default graph seed confidence when the caller supplies no signal. */
export const DEFAULT_GRAPH_SEED_CONFIDENCE = 0.5;
/** Graph seed confidence scales the graph arm between 0.6x and 1.4x. */
export const GRAPH_CONFIDENCE_MIN_SCALE = 0.6;
export const GRAPH_CONFIDENCE_MAX_SCALE = 1.4;

/** Neural embedder base: calibrated dense leads, lexical and graph support. */
export const NEURAL_ARM_WEIGHTS: Readonly<CalibratedArmWeights> = Object.freeze({
  dense: 0.48,
  lexical: 0.34,
  graph: 0.18,
});

/** Zero-key / hash embedder base: lexical leads because hashed cosine is uncalibrated. */
export const HASH_ARM_WEIGHTS: Readonly<CalibratedArmWeights> = Object.freeze({
  dense: 0.22,
  lexical: 0.58,
  graph: 0.2,
});

/** Cross-lingual / paraphrase neural profile: dense owns the decision. */
export const CROSS_LINGUAL_NEURAL_ARM_WEIGHTS: Readonly<CalibratedArmWeights> = Object.freeze({
  dense: 0.88,
  lexical: 0.04,
  graph: 0.08,
});

function normalizeWeights(dense: number, lexical: number, graph: number): CalibratedArmWeights {
  const total = dense + lexical + graph;
  if (!Number.isFinite(total) || total <= 0) {
    return { ...HASH_ARM_WEIGHTS };
  }
  return { dense: dense / total, lexical: lexical / total, graph: graph / total };
}

/**
 * Fuse calibrated dense, lexical and graph arms with general-signal weights.
 *
 * Weight policy (all signals are general retrieval properties — never a
 * dataset name, suite name, fixture name or query id):
 *
 * 1. **Embedder class.** A neural embedder starts from `NEURAL_ARM_WEIGHTS`
 *    (dense `0.48`, lexical `0.34`, graph `0.18`); a hash / missing embedder
 *    starts from `HASH_ARM_WEIGHTS` (zero-key fallback: lexical `0.58`, dense
 *    `0.22`, graph `0.20`) because hashed cosine is uncalibrated.
 * 2. **Cross-lingual protection.** When the neural embedder's strongest dense
 *    cosine is strong (`>= STRONG_NEURAL_DENSE_THRESHOLD`) and the lexical
 *    overlap is sparse (`<= SPARSE_LEXICAL_OVERLAP_THRESHOLD`) or the query
 *    and content are cross-script with limited shared terms, the weights move
 *    to `CROSS_LINGUAL_NEURAL_ARM_WEIGHTS` (dense `0.88`, lexical `0.04`,
 *    graph `0.08`). Ungrounded lexical/PPR distractors cannot displace a
 *    confident cross-lingual dense hit.
 * 3. **Graph seed confidence.** The graph weight is scaled by
 *    `0.6 + 0.8 * graphSeedConfidence` then renormalized, so a weakly seeded
 *    graph leg recedes and a strongly seeded one may nudge a tie — without
 *    taking over the cross-lingual dense profile.
 *
 * Scores are clamped into `[0, 1]`; missing arms contribute `0`. Duplicate ids
 * merge by per-arm maximum. Ranking is deterministic: score descending, then
 * id ascending.
 */
export function fuseCalibratedArms<T extends CalibratedArmCandidate>(
  input: CalibratedArmFusionInput<T>,
): CalibratedArmFusionResult {
  const candidates = Array.isArray(input?.candidates) ? input.candidates : [];

  let resolvedStamp: ResolvedEmbedderStamp;
  if (input.embedder === null || input.embedder === undefined) {
    // No configured embedder: clean zero-key fallback, never a throw.
    resolvedStamp = assertCompatibleEmbedderStamp(undefined);
  } else if (input.vectorStamp !== null && input.vectorStamp !== undefined) {
    // OB-13: refuse a stored vector from a different embedder or dimension.
    resolvedStamp = assertCompatibleEmbedderStamp(input.embedder, input.vectorStamp);
  } else {
    resolvedStamp = assertCompatibleEmbedderStamp(input.embedder);
  }

  interface MergedArms {
    dense: number;
    lexical: number;
    graph: number;
    seedConfidence?: number;
  }
  const merged = new Map<string, MergedArms>();
  let denseTop = 0;
  let derivedSeedMax: number | undefined;

  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const id = typeof candidate.id === "string" ? candidate.id : String(candidate.id ?? "");
    const dense = clamp01(candidate.denseScore ?? 0);
    const lexical = clamp01(candidate.lexicalScore ?? 0);
    const graph = Math.max(clamp01(candidate.graphScore ?? 0), clamp01(candidate.pprScore ?? 0));
    const seedRaw = candidate.graphSeedConfidence;
    const seed =
      typeof seedRaw === "number" && Number.isFinite(seedRaw) ? clamp01(seedRaw) : undefined;
    if (dense > denseTop) denseTop = dense;
    if (seed !== undefined && (derivedSeedMax === undefined || seed > derivedSeedMax)) {
      derivedSeedMax = seed;
    }
    const existing = merged.get(id);
    if (existing === undefined) {
      merged.set(id, { dense, lexical, graph, seedConfidence: seed });
    } else {
      if (dense > existing.dense) existing.dense = dense;
      if (lexical > existing.lexical) existing.lexical = lexical;
      if (graph > existing.graph) existing.graph = graph;
      if (seed !== undefined && (existing.seedConfidence === undefined || seed > existing.seedConfidence)) {
        existing.seedConfidence = seed;
      }
    }
  }

  const queryText =
    typeof input.query === "string" && input.query.length > 0 ? input.query : undefined;
  const contents: string[] = [];
  if (queryText !== undefined && typeof input.contentOf === "function") {
    for (const candidate of candidates) {
      if (candidate === null || candidate === undefined) continue;
      const content = input.contentOf(candidate);
      if (typeof content === "string" && content.length > 0) contents.push(content);
    }
  }
  const derivedOverlap =
    queryText !== undefined && contents.length > 0
      ? measureLexicalOverlap(queryText, contents)
      : undefined;
  const lexicalOverlap =
    typeof input.lexicalOverlap === "number" && Number.isFinite(input.lexicalOverlap)
      ? clamp01(input.lexicalOverlap)
      : derivedOverlap !== undefined
        ? derivedOverlap
        : 1;

  let derivedCrossScript = false;
  if (queryText !== undefined && contents.length > 0) {
    for (const content of contents) {
      if (isCrossScriptPair(queryText, content)) {
        derivedCrossScript = true;
        break;
      }
    }
  }
  const crossScript =
    typeof input.crossScript === "boolean" ? input.crossScript : derivedCrossScript;

  let graphSeedConfidence: number;
  if (typeof input.graphSeedConfidence === "number" && Number.isFinite(input.graphSeedConfidence)) {
    graphSeedConfidence = clamp01(input.graphSeedConfidence);
  } else if (derivedSeedMax !== undefined) {
    graphSeedConfidence = derivedSeedMax;
  } else {
    graphSeedConfidence = DEFAULT_GRAPH_SEED_CONFIDENCE;
  }

  const neural = resolvedStamp.class === "neural";
  const calibratedDense = neural && resolvedStamp.calibrated;
  const sparseLexical = lexicalOverlap <= SPARSE_LEXICAL_OVERLAP_THRESHOLD;
  const crossScriptSparse = crossScript && lexicalOverlap <= CROSS_SCRIPT_LEXICAL_OVERLAP_MAX;
  const strongDense = calibratedDense && denseTop >= STRONG_NEURAL_DENSE_THRESHOLD;
  const crossLingualProtection = strongDense && (sparseLexical || crossScriptSparse);

  const base = crossLingualProtection
    ? CROSS_LINGUAL_NEURAL_ARM_WEIGHTS
    : neural
      ? NEURAL_ARM_WEIGHTS
      : HASH_ARM_WEIGHTS;
  const graphScale =
    GRAPH_CONFIDENCE_MIN_SCALE +
    (GRAPH_CONFIDENCE_MAX_SCALE - GRAPH_CONFIDENCE_MIN_SCALE) * graphSeedConfidence;
  const weights = normalizeWeights(base.dense, base.lexical, base.graph * graphScale);

  const rows: Array<Omit<FusedCalibratedArm, "rank">> = [];
  for (const [id, arms] of merged) {
    const contributions: CalibratedArmWeights = {
      dense: weights.dense * arms.dense,
      lexical: weights.lexical * arms.lexical,
      graph: weights.graph * arms.graph,
    };
    const rawScore = contributions.dense + contributions.lexical + contributions.graph;
    rows.push({
      id,
      score: Number.isFinite(rawScore) ? rawScore : 0,
      denseScore: arms.dense,
      lexicalScore: arms.lexical,
      graphScore: arms.graph,
      contributions,
    });
  }

  rows.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
  const ranked: FusedCalibratedArm[] = rows.map((row, rank) => ({ ...row, rank }));

  return {
    ranked,
    profile: {
      embedderClass: resolvedStamp.class,
      zeroKeyFallback: resolvedStamp.zeroKeyFallback,
      calibratedDense,
      denseTop,
      lexicalOverlap,
      crossScript,
      crossLingualProtection,
      graphSeedConfidence,
      weights,
    },
  };
}
