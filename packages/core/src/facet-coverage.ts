/**
 * Entity-scoped claim keys and EvLink noisy-OR facet-coverage selection.
 *
 * Two retrieval failures that look unrelated but share one root cause: a
 * subject-less bag of words can be dominated by whatever phrase happens to
 * repeat most.
 *
 * 1. **Claim keys.** CORE-KG (arXiv:2510.26512) normalizes every extracted
 *    fact onto `<subject>#<attribute>` before it reaches the graph, because a
 *    key whose subject is generic (`study`, `paper`, `user`, `model`) can never
 *    contradict anything: "study#sample_size" happily holds 128, 512 and 4096
 *    at the same time, and the contradiction detector reports nothing. An
 *    *entity-scoped* key (`brown_adipose_tissue_study#sample_size`) makes the
 *    subject part of the identity, so two beliefs only collide when they talk
 *    about the same thing. {@link buildEntityScopedClaimKey},
 *    {@link isValidEntityScopedClaimKey} and {@link upgradeLegacyClaimKey}
 *    implement that write-time gate; a legacy `subject.attribute` key whose
 *    subject is generic is upgraded only when a concrete entity can be
 *    resolved, and is *rejected* otherwise.
 *
 * 2. **Facet coverage.** EvLink (arXiv:2609.29695) treats retrieval as evidence
 *    *linking*: a query decomposes into retrieval facets, and a passage set is
 *    scored by the probability that at least one selected passage covers each
 *    facet — a noisy-OR over independent evidence, not a sum over ranks. The
 *    naive top-k answer to "compare X and Y" is k paraphrases of X, because
 *    near-duplicates share their lexical mass and only X's facet ever gets
 *    covered. {@link selectNoisyOrFacetSet} instead runs greedy submodular
 *    maximization of `coverageWeight * marginalFacetGain + relevanceWeight *
 *    relevance`, so the second unit of budget goes to the facet nobody covers
 *    yet. Selection therefore happens *during* set construction: it is never a
 *    post-filter over an already-final top-k, which is why it can reach a
 *    passage that ranking alone would have pushed below the cut.
 *
 * Everything in this module is pure and deterministic: no model call, no
 * socket, no clock, no randomness. Ties break on `(score DESC, id ASC)`, facet
 * ids are positional (`facet:0..N`), and repeated runs on the same input
 * return byte-identical results so a measured coverage number is not sampling
 * luck.
 */

import { extractAnchorEntities, type QueryDecomposition } from "./decompose.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Part 1 — entity-scoped claim keys (`<entity_normalized_name>#<attribute>`)
// ---------------------------------------------------------------------------

/**
 * Subjects that identify no entity at all. A claim key built on one of these
 * can never be contradicted by a sibling claim, so it must be rejected (or
 * upgraded with a resolved fallback entity) at write time rather than repaired
 * later inside the contradiction detector.
 */
export const GENERIC_CLAIM_SUBJECTS = new Set([
  "study",
  "trial",
  "paper",
  "report",
  "document",
  "article",
  "user",
  "assistant",
  "system",
  "model",
  "team",
  "company",
  "organization",
  "org",
  "person",
  "group",
  "project",
  "item",
  "fact",
  "claim",
  "general",
  "unknown",
  "none",
  "it",
  "they",
]);

/** Longest claim-key segment kept after normalization (code units). */
const CLAIM_SEGMENT_MAX = 64;
/** Separator of an entity-scoped key. Exactly one may appear. */
const CLAIM_SEPARATOR = "#";
/** Legacy subject/attribute separator; accepted only by the upgrader. */
const LEGACY_CLAIM_SEPARATOR = ".";
/** Shortest usable claim-key segment; a 1-character subject names nothing. */
const CLAIM_SEGMENT_MIN = 2;

/**
 * Normalizes one claim-key segment: NFKC, lowercase, every run of
 * non-alphanumerics collapsed to `_`, leading/trailing `_` trimmed, capped at
 * {@link CLAIM_SEGMENT_MAX} characters. Unicode letters and digits survive, so
 * a German or CJK entity name is not reduced to an empty string.
 */
export function normalizeClaimSegment(raw: string): string {
  const text = String(raw ?? "")
    .normalize("NFKC")
    .toLowerCase();
  const collapsed = text
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+/u, "")
    .replace(/_+$/u, "");
  return collapsed.slice(0, CLAIM_SEGMENT_MAX).replace(/_+$/u, "");
}

/** True when the normalized segment names no concrete subject. */
function isGenericClaimSubject(normalizedSubject: string): boolean {
  return (
    normalizedSubject.length < CLAIM_SEGMENT_MIN ||
    GENERIC_CLAIM_SUBJECTS.has(normalizedSubject)
  );
}

/**
 * Builds `<entity_normalized_name>#<attribute>`, or `null` when the pair cannot
 * identify a claim.
 *
 * Rejected: an empty or 1-character entity, a generic entity
 * ({@link GENERIC_CLAIM_SUBJECTS}) and an empty or 1-character attribute. The
 * caller stores the `null` as a rejected write, never as a generic key.
 */
export function buildEntityScopedClaimKey(
  entityNormalizedName: string,
  attribute: string,
): string | null {
  const entity = normalizeClaimSegment(entityNormalizedName);
  const normalizedAttribute = normalizeClaimSegment(attribute);
  if (isGenericClaimSubject(entity)) return null;
  if (normalizedAttribute.length < CLAIM_SEGMENT_MIN) return null;
  return `${entity}${CLAIM_SEPARATOR}${normalizedAttribute}`;
}

/**
 * True when `claimKey` is an entity-scoped key: exactly one `#`, a concrete
 * (non-generic, at least 2 characters) subject before it, and an attribute of
 * at least 2 characters after it.
 *
 * A legacy dotted key (`study.sample_size`) has no `#` and is therefore *not*
 * valid; it is accepted only through {@link upgradeLegacyClaimKey}.
 */
export function isValidEntityScopedClaimKey(claimKey: string): boolean {
  const text = String(claimKey ?? "");
  const separator = text.indexOf(CLAIM_SEPARATOR);
  if (separator <= 0) return false;
  if (separator !== text.lastIndexOf(CLAIM_SEPARATOR)) return false;
  const entity = normalizeClaimSegment(text.slice(0, separator));
  const attribute = normalizeClaimSegment(text.slice(separator + 1));
  if (isGenericClaimSubject(entity)) return false;
  return attribute.length >= CLAIM_SEGMENT_MIN;
}

/**
 * Upgrades a stored claim key to entity-scoped form, or returns `null` when it
 * cannot be resolved.
 *
 * - A valid `#` key is returned in normalized form (idempotent).
 * - A legacy `subject.attribute` key keeps its attribute; a concrete subject is
 *   reused, a generic subject (`study`, `user`, …) is replaced by
 *   `fallbackEntityName` when that resolves to a concrete entity.
 * - Anything else — no separator, an unusable attribute, a generic subject
 *   with no valid fallback — returns `null`, i.e. the claim is rejected at
 *   write time instead of silently joining a cluster that can never contradict
 *   itself.
 */
export function upgradeLegacyClaimKey(
  rawClaimKey: string,
  fallbackEntityName?: string,
): string | null {
  const text = String(rawClaimKey ?? "").trim();
  if (text.length === 0) return null;
  if (text.includes(CLAIM_SEPARATOR)) {
    if (!isValidEntityScopedClaimKey(text)) return null;
    const separator = text.indexOf(CLAIM_SEPARATOR);
    return buildEntityScopedClaimKey(
      text.slice(0, separator),
      text.slice(separator + CLAIM_SEPARATOR.length),
    );
  }
  const separator = text.lastIndexOf(LEGACY_CLAIM_SEPARATOR);
  if (separator <= 0 || separator === text.length - 1) return null;
  const normalizedSubject = normalizeClaimSegment(text.slice(0, separator));
  const normalizedAttribute = normalizeClaimSegment(text.slice(separator + 1));
  if (normalizedAttribute.length < CLAIM_SEGMENT_MIN) return null;
  if (!isGenericClaimSubject(normalizedSubject)) {
    return `${normalizedSubject}${CLAIM_SEPARATOR}${normalizedAttribute}`;
  }
  if (fallbackEntityName === undefined) return null;
  return buildEntityScopedClaimKey(fallbackEntityName, normalizedAttribute);
}

// ---------------------------------------------------------------------------
// Shared tokenization (bilingual stopwords + the retrieval stemmer)
// ---------------------------------------------------------------------------

/** Facets extracted from one query; the greedy set stays small on purpose. */
export const MAX_QUERY_FACETS = 8;
/** Tokens kept per extracted facet. */
const FACET_TOKEN_LIMIT = 8;
/** Single-clause queries fall back to at most this many per-token facets. */
const SIMPLE_QUERY_TOKEN_FACETS = 6;
/** Facet importance by provenance: a decomposed sub-query outranks a clause. */
const SUBQUERY_FACET_WEIGHT = 1;
const ANCHOR_FACET_WEIGHT = 0.9;
const CLAUSE_FACET_WEIGHT = 0.8;
const TOKEN_FACET_WEIGHT = 0.6;
const MAX_FACET_LABEL_CHARS = 80;

function clampText(value: string): string {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Deterministic retrieval tokens of one text fragment: lowercase Unicode
 * letter/digit groups, hyphen/underscore compounds kept whole *and* split,
 * bilingual stopwords dropped, and each survivor reduced by the shared
 * {@link retrievalStem} so `participants` matches `participant`.
 *
 * The list is deduplicated and order-preserving: a facet's token order must be
 * stable across runs.
 */
function contentTokens(text: string): string[] {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase();
  if (normalized.length === 0) return [];
  const groups =
    normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (piece: string): void => {
    if (piece.length === 0) return;
    if (isRetrievalStopword(piece)) return;
    const stem = retrievalStem(piece);
    if (stem.length === 0 || seen.has(stem)) return;
    seen.add(stem);
    out.push(stem);
  };
  for (const group of groups) {
    push(group);
    for (const part of group.split(/[-_]+/u)) push(part);
  }
  return out;
}

/** Normalized comparison key of one facet token. */
function tokenKey(token: string): string {
  const cleaned = String(token ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  if (cleaned.length === 0) return "";
  return retrievalStem(cleaned);
}

/** Content and claim-attribute tokens of one candidate (theme excluded). */
function contentTokenSet(candidate: FacetCandidate): Set<string> {
  const tokens = new Set<string>();
  for (const token of contentTokens(candidate.content)) tokens.add(token);
  for (const attribute of candidate.claimAttributes ?? []) {
    for (const token of contentTokens(attribute)) tokens.add(token);
  }
  return tokens;
}

/** Content, claim-attribute and theme tokens of one candidate. */
function candidateTokenSet(candidate: FacetCandidate): Set<string> {
  const tokens = contentTokenSet(candidate);
  if (typeof candidate.theme === "string") {
    for (const token of contentTokens(candidate.theme)) tokens.add(token);
  }
  return tokens;
}

/** Normalized theme handle of one candidate (`""` when unset/empty). */
function normalizedTheme(candidate: FacetCandidate): string {
  if (typeof candidate.theme !== "string") return "";
  return clampText(candidate.theme).toLowerCase();
}

/** Jaccard similarity of two token sets; two empty sets are *not* similar. */
function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : clamp01(intersection / union);
}

// ---------------------------------------------------------------------------
// Part 2 — query facets and EvLink noisy-OR coverage selection
// ---------------------------------------------------------------------------

/** One retrieval facet a passage set should cover. */
export interface QueryFacet {
  /** Positional, deterministic id: `facet:0`, `facet:1`, … */
  id: string;
  /** Human-readable label (the clause text, capped) for traces and prompts. */
  label: string;
  /** Normalized retrieval tokens whose presence proves facet coverage. */
  tokens: string[];
  /** Importance in `(0, 1]`; the coverage average is weighted by this. */
  weight: number;
}

/** One retrieval candidate offered to the noisy-OR selector. */
export interface FacetCandidate {
  /** Stable id echoed back in {@link NoisyOrSelectionResult.selectedIds}. */
  id: string;
  /** Retrieval/rerank score in `[0, 1]` (values outside are clamped). */
  score: number;
  /** Passage text the facet probability is estimated from. */
  content: string;
  /** Optional theme label used by the redundancy metric. */
  theme?: string;
  /** Claim attributes this passage asserts, e.g. `["sample_size"]`. */
  claimAttributes?: readonly string[];
  /**
   * Explicit per-facet coverage probabilities keyed by {@link QueryFacet.id}.
   * When present for a facet, the estimate overrides the lexical heuristic.
   */
  facetProbabilities?: Readonly<Record<string, number>>;
  /**
   * Id of the passage that contradicts this one (a contested claim's other
   * side). When a selected candidate names a sibling, the selection guarantees
   * the sibling is not starved out of a budget that can hold both.
   */
  contestedSiblingOf?: string;
}

export interface NoisyOrSelectionInput {
  query: string;
  candidates: readonly FacetCandidate[];
  /** Extracted from `query` when omitted. */
  facets?: readonly QueryFacet[];
  /** Hard upper bound on the selected set; floored, negatives clamp to 0. */
  budget: number;
  /** Weight of the facet-coverage gain; defaults to `0.65`. */
  relevanceWeight?: number;
  coverageWeight?: number;
  /**
   * Additive novelty term: `noveltyWeight * clamp01(noveltyOf(id, selectedIds))`
   * is added to the greedy objective. Defaults to `0`, and at `0` the selection
   * is byte-identical to the module's pre-novelty behaviour.
   */
  noveltyWeight?: number;
  /**
   * Novelty of one candidate given the ids selected so far, in `[0, 1]` (values
   * outside are clamped). Ignored while `noveltyWeight` is `0` or absent.
   */
  noveltyOf?: (id: string, selectedIds: readonly string[]) => number;
}

export interface NoisyOrSelectionResult {
  /** Selected ids, in selection order (never more than `budget`). */
  selectedIds: string[];
  /** The facets the selection was optimized against. */
  facets: QueryFacet[];
  /** `1 - Π_f fail[f]`: probability at least one facet is covered. */
  facetCoverageProb: number;
  /** Weighted mean per-facet coverage in `[0, 1]`. */
  meanFacetCoverage: number;
  /** Redundancy of the selected set in `[0, 1]` (see `computeRedundancy`). */
  redundancy: number;
  /** Coverage probability of each facet id in `[0, 1]`. */
  perFacetProb: Record<string, number>;
}

/** Splits a query into semantic clauses on punctuation and comparison words. */
const CLAUSE_SPLIT = /[,;]+|\s+(?:and|versus|vs\.?|or|both)\s+/iu;

interface FacetGroup {
  tokens: string[];
  weight: number;
  label: string;
}

function makeFacetLabel(raw: string, tokens: readonly string[]): string {
  const text = clampText(raw).replace(/^[,;:]+|[,;:?.!]+$/gu, "").trim();
  if (text.length > 0) return text.slice(0, MAX_FACET_LABEL_CHARS);
  return tokens.slice(0, MAX_FACET_LABEL_CHARS).join(" ");
}

/**
 * Extracts 1–{@link MAX_QUERY_FACETS} distinct retrieval facets from a query.
 *
 * Sources, in priority order (the weight each contributes is the second
 * column): the decomposition's ordered sub-queries (`1.0`), explicit anchor
 * entities (`0.9`), then the query's own semantic clauses split on `,`, `;`,
 * `and`, `or`, `versus`, `vs`, `both` (`0.8`). Groups are deduplicated by their
 * *sorted* token key, so an anchor that merely repeats a sub-query collapses
 * into it. A single-clause query that yields exactly one group — i.e. there is
 * nothing semantic to split — falls back to one facet per top distinct content
 * token (`0.6`), which is what lets a flat query still drive coverage.
 *
 * Ids are positional and therefore deterministic: `facet:0..N`.
 */
export function extractQueryFacets(
  query: string,
  decomposition?: QueryDecomposition,
): QueryFacet[] {
  const text = clampText(query);
  const groups: FacetGroup[] = [];
  const seen = new Set<string>();
  const push = (raw: string, weight: number): void => {
    const tokens = contentTokens(raw);
    if (tokens.length === 0) return;
    const key = [...tokens].sort().join(" ");
    if (seen.has(key)) return;
    seen.add(key);
    groups.push({
      tokens: tokens.slice(0, FACET_TOKEN_LIMIT),
      weight,
      label: makeFacetLabel(raw, tokens),
    });
  };

  const subQueries = decomposition?.subQueries ?? [];
  for (const subQuery of subQueries) push(subQuery, SUBQUERY_FACET_WEIGHT);
  for (const anchor of decomposition?.anchorEntities ?? []) push(anchor, ANCHOR_FACET_WEIGHT);
  if (text.length > 0) {
    for (const anchor of extractAnchorEntities(text)) push(anchor, ANCHOR_FACET_WEIGHT);
  }
  for (const clause of text.split(CLAUSE_SPLIT)) {
    const trimmed = clampText(clause);
    if (trimmed.length === 0) continue;
    push(trimmed, CLAUSE_FACET_WEIGHT);
  }

  // A query with nothing to split has one group spanning the whole query;
  // per-token facets give the greedy selector something to trade against.
  if (groups.length <= 1 && subQueries.length === 0) {
    const tokenFacets = contentTokens(text).slice(0, SIMPLE_QUERY_TOKEN_FACETS);
    if (tokenFacets.length > 1) {
      groups.length = 0;
      seen.clear();
      for (const token of tokenFacets) push(token, TOKEN_FACET_WEIGHT);
    }
  }

  return groups.slice(0, MAX_QUERY_FACETS).map((group, index) => ({
    id: `facet:${index}`,
    label: group.label,
    tokens: group.tokens,
    weight: clamp01(group.weight) || 1,
  }));
}

/** Deduplicates caller-supplied facets by id and heals unusable weights. */
function normalizeFacets(facets: readonly QueryFacet[]): QueryFacet[] {
  const out: QueryFacet[] = [];
  const seen = new Set<string>();
  for (const facet of facets) {
    if (facet === null || facet === undefined) continue;
    const id = typeof facet.id === "string" ? facet.id : "";
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const tokens: string[] = [];
    const tokenSeen = new Set<string>();
    for (const token of facet.tokens ?? []) {
      const key = tokenKey(token);
      if (key.length === 0 || tokenSeen.has(key)) continue;
      tokenSeen.add(key);
      tokens.push(key);
    }
    const weight = Number.isFinite(facet.weight) ? clamp01(facet.weight) : 1;
    out.push({
      id,
      label: typeof facet.label === "string" ? facet.label : id,
      tokens,
      weight,
    });
  }
  // All-zero weights would make the coverage average 0/0; treat them as equal.
  if (out.length > 0 && out.every((facet) => facet.weight <= 0)) {
    return out.map((facet) => ({ ...facet, weight: 1 }));
  }
  return out;
}

/**
 * Probability that `candidate` covers `facet`.
 *
 * An explicit `candidate.facetProbabilities[facet.id]` wins when it is a finite
 * number (clamped to `[0, 1]`). Otherwise the estimate is the bounded lexical
 * form
 *
 *     clamp01(tokenOverlapRatio * (0.4 + 0.6 * clamp01(candidate.score)))
 *
 * where `tokenOverlapRatio` is the fraction of the facet's tokens found in the
 * candidate's content, claim attributes or theme. A passage that names one of
 * two facet tokens at full relevance therefore covers `0.5`, not `1.0`: partial
 * evidence never counts as full coverage.
 */
export function estimateFacetProbability(
  candidate: FacetCandidate,
  facet: QueryFacet,
): number {
  const explicit = candidate.facetProbabilities?.[facet.id];
  if (typeof explicit === "number" && Number.isFinite(explicit)) return clamp01(explicit);
  const facetTokens: string[] = [];
  const facetSeen = new Set<string>();
  for (const token of facet.tokens ?? []) {
    const key = tokenKey(token);
    if (key.length === 0 || facetSeen.has(key)) continue;
    facetSeen.add(key);
    facetTokens.push(key);
  }
  if (facetTokens.length === 0) return 0;
  const candidateTokens = candidateTokenSet(candidate);
  if (candidateTokens.size === 0) return 0;
  let hits = 0;
  for (const token of facetTokens) {
    if (candidateTokens.has(token)) hits += 1;
  }
  const overlapRatio = hits / facetTokens.length;
  const relevance = 0.4 + 0.6 * clamp01(candidate.score);
  return clamp01(overlapRatio * relevance);
}

/**
 * Redundancy of a selected set in `[0, 1]`; `0` means maximally complementary.
 *
 * With 0 or 1 passages there is no pair to compare, so the result is `0`. For
 * two or more, the base metric is the *mean maximum* pairwise Jaccard
 * similarity of content + claim-attribute token sets (the theme label is scored
 * separately, not as content) — each passage is scored against its most similar
 * sibling, which is what "how much of this set repeats itself" means. When any
 * selected passage carries a `theme`, a repeated-theme pair ratio is blended in
 * at equal weight (`0.5 * themeDupRatio + 0.5 * meanMaxJaccard`), so two
 * paraphrases of the same theme are penalized even when their wording differs.
 */
export function computeRedundancy(selected: readonly FacetCandidate[]): number {
  if (selected.length <= 1) return 0;
  const tokenSets = selected.map((candidate) => contentTokenSet(candidate));
  const themes = selected.map((candidate) => normalizedTheme(candidate));
  const hasTheme = themes.some((theme) => theme.length > 0);
  let similaritySum = 0;
  let pairCount = 0;
  let repeatedThemePairs = 0;
  for (let i = 0; i < selected.length; i += 1) {
    const tokensI = tokenSets[i] ?? new Set<string>();
    let maxSimilarity = 0;
    for (let j = 0; j < selected.length; j += 1) {
      if (i === j) continue;
      const similarity = jaccard(tokensI, tokenSets[j] ?? new Set<string>());
      if (similarity > maxSimilarity) maxSimilarity = similarity;
      if (i < j) {
        pairCount += 1;
        const themeI = themes[i] ?? "";
        const themeJ = themes[j] ?? "";
        if (themeI.length > 0 && themeI === themeJ) repeatedThemePairs += 1;
      }
    }
    similaritySum += maxSimilarity;
  }
  const meanMaxJaccard = clamp01(similaritySum / selected.length);
  if (!hasTheme) return meanMaxJaccard;
  const themeDupRatio = pairCount === 0 ? 0 : repeatedThemePairs / pairCount;
  return clamp01(0.5 * themeDupRatio + 0.5 * meanMaxJaccard);
}

const DEFAULT_COVERAGE_WEIGHT = 0.65;
const DEFAULT_RELEVANCE_WEIGHT = 0.35;
/** Float slack for "these two objective values are equal"; ties then use ids. */
const TIE_EPSILON = 1e-9;

function resolveWeight(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Greedy noisy-OR facet-coverage selection (EvLink).
 *
 * Start from nothing; every unselected candidate is scored by
 *
 *     coverageWeight * marginalGain(U) + relevanceWeight * clamp01(score)
 *
 * where `U(S) = Σ_f w_f * (1 - Π_{d ∈ S} (1 - p(d, f))) / Σ_f w_f` is the
 * weighted mean noisy-OR coverage of the set. The marginal gain of adding `d`
 * is `Σ_f w_f * fail[f] * p(d, f) / Σ_f w_f` with `fail[f] = Π_{d ∈ S}
 * (1 - p(d, f))`, which is exactly the probability that `d` is the first
 * passage to cover a facet nobody has covered yet. Greedy maximization is used
 * because `U` is monotone submodular: the first passage for an uncovered facet
 * always beats another paraphrase of a covered one.
 *
 * Consequences that make it a *construction-time* rule rather than a filter:
 * the number of passages per facet is decided by marginal gain, so a
 * high-scoring near-duplicate loses to a lower-scoring passage covering a fresh
 * facet, and the loop never returns more than `budget` items.
 *
 * **Optional novelty term.** When `noveltyWeight` is set (default `0`) and
 * `noveltyOf` is supplied, the greedy objective gains `noveltyWeight *
 * clamp01(noveltyOf(id, selectedIds))`. At the default weight the term is not
 * evaluated at all, so the selection stays byte-identical to the pre-novelty
 * behaviour.
 *
 * **Governance.** A contested claim is only useful next to its other side; a
 * one-sided answer hides the disagreement. When a selected candidate names a
 * `contestedSiblingOf` that is present in `candidates` and not selected, the
 * repair pass adds it, and if `budget` is already full it replaces the weakest
 * *unprotected* selection (one with no contested partner of its own). Budget 1
 * cannot hold a pair, so nothing is forced there.
 */
export function selectNoisyOrFacetSet(
  input: NoisyOrSelectionInput,
): NoisyOrSelectionResult {
  const budget = Math.max(0, Math.floor(input.budget));
  const candidates = input.candidates ?? [];
  const facets = normalizeFacets(
    input.facets ?? extractQueryFacets(input.query, undefined),
  );
  const coverageWeight = resolveWeight(input.coverageWeight, DEFAULT_COVERAGE_WEIGHT);
  const relevanceWeight = resolveWeight(input.relevanceWeight, DEFAULT_RELEVANCE_WEIGHT);
  const noveltyWeight = resolveWeight(input.noveltyWeight, 0);
  const weights = facets.map((facet) => facet.weight);
  let totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight <= 0) {
    for (let f = 0; f < weights.length; f += 1) weights[f] = 1;
    totalWeight = weights.length;
  }

  const probabilityMatrix: number[][] = candidates.map((candidate) =>
    facets.map((facet) => estimateFacetProbability(candidate, facet)),
  );

  const failureFor = (indices: readonly number[]): number[] => {
    const fail = facets.map(() => 1);
    for (const index of indices) {
      const row = probabilityMatrix[index];
      if (row === undefined) continue;
      for (let f = 0; f < fail.length; f += 1) {
        fail[f] = clamp01((fail[f] ?? 1) * (1 - (row[f] ?? 0)));
      }
    }
    return fail;
  };

  const marginalGain = (fail: readonly number[], index: number): number => {
    if (totalWeight <= 0) return 0;
    const row = probabilityMatrix[index];
    if (row === undefined) return 0;
    let sum = 0;
    for (let f = 0; f < facets.length; f += 1) {
      sum += (weights[f] ?? 0) * (fail[f] ?? 1) * (row[f] ?? 0);
    }
    return sum / totalWeight;
  };

  const relevanceOf = (index: number): number => clamp01(candidates[index]?.score ?? 0);
  /** Deterministic tie-break: `(score DESC, id ASC)`. */
  const preferred = (left: number, right: number): boolean => {
    const leftScore = relevanceOf(left);
    const rightScore = relevanceOf(right);
    if (leftScore !== rightScore) return leftScore > rightScore;
    const leftId = candidates[left]?.id ?? "";
    const rightId = candidates[right]?.id ?? "";
    return leftId < rightId;
  };

  const selected: number[] = [];
  const chosen = new Set<number>();
  while (selected.length < budget) {
    const fail = failureFor(selected);
    const selectedIds =
      noveltyWeight > 0
        ? selected.map((index) => candidates[index]?.id ?? "")
        : [];
    let bestIndex = -1;
    let bestValue = 0;
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosen.has(index)) continue;
      const noveltyBonus =
        noveltyWeight > 0 && typeof input.noveltyOf === "function"
          ? noveltyWeight * clamp01(input.noveltyOf(candidates[index]?.id ?? "", selectedIds))
          : 0;
      const value =
        coverageWeight * marginalGain(fail, index) +
        relevanceWeight * relevanceOf(index) +
        noveltyBonus;
      if (bestIndex === -1) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (value > bestValue + TIE_EPSILON) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (Math.abs(value - bestValue) <= TIE_EPSILON && preferred(index, bestIndex)) {
        bestIndex = index;
        bestValue = value;
      }
    }
    if (bestIndex === -1) break;
    selected.push(bestIndex);
    chosen.add(bestIndex);
  }

  // Governance: a contested claim must not be presented without its sibling.
  const partners = new Map<string, string[]>();
  const knownIds = new Set<string>();
  for (const candidate of candidates) knownIds.add(candidate.id);
  const addPartner = (id: string, partnerId: string): void => {
    const list = partners.get(id) ?? [];
    if (!list.includes(partnerId)) list.push(partnerId);
    partners.set(id, list);
  };
  for (const candidate of candidates) {
    const sibling = candidate.contestedSiblingOf;
    if (typeof sibling !== "string" || sibling.length === 0) continue;
    if (sibling === candidate.id || !knownIds.has(sibling)) continue;
    addPartner(candidate.id, sibling);
    addPartner(sibling, candidate.id);
  }
  for (const list of partners.values()) list.sort();

  const weakestUnprotectedSlot = (): number => {
    let weakest = -1;
    for (let slot = 0; slot < selected.length; slot += 1) {
      const index = selected[slot];
      if (index === undefined) continue;
      const candidate = candidates[index];
      if (candidate === undefined) continue;
      if ((partners.get(candidate.id) ?? []).length > 0) continue;
      if (weakest === -1) {
        weakest = slot;
        continue;
      }
      const incumbent = candidates[selected[weakest] ?? -1];
      if (incumbent === undefined) {
        weakest = slot;
        continue;
      }
      const score = relevanceOf(index);
      const incumbentScore = clamp01(incumbent.score);
      if (score < incumbentScore) {
        weakest = slot;
        continue;
      }
      if (score === incumbentScore && candidate.id > incumbent.id) weakest = slot;
    }
    return weakest;
  };

  if (budget >= 2 && partners.size > 0) {
    for (let guard = 0; guard <= candidates.length; guard += 1) {
      const selectedIds = new Set(
        selected.map((index) => candidates[index]?.id ?? ""),
      );
      let mutated = false;
      for (const index of [...selected]) {
        const id = candidates[index]?.id;
        if (id === undefined) continue;
        for (const partnerId of partners.get(id) ?? []) {
          if (selectedIds.has(partnerId)) continue;
          const partnerIndex = candidates.findIndex(
            (candidate) => candidate.id === partnerId,
          );
          if (partnerIndex === -1) continue;
          if (selected.length < budget) {
            selected.push(partnerIndex);
            chosen.add(partnerIndex);
            selectedIds.add(partnerId);
            mutated = true;
            continue;
          }
          const victimSlot = weakestUnprotectedSlot();
          if (victimSlot === -1) continue;
          const victimIndex = selected[victimSlot];
          if (victimIndex === undefined) continue;
          const victimId = candidates[victimIndex]?.id ?? "";
          selected.splice(victimSlot, 1);
          selected.push(partnerIndex);
          chosen.delete(victimIndex);
          chosen.add(partnerIndex);
          selectedIds.delete(victimId);
          selectedIds.add(partnerId);
          mutated = true;
        }
      }
      if (!mutated) break;
    }
  }

  const finalFail = failureFor(selected);
  const perFacetProb: Record<string, number> = {};
  let weightedCoverage = 0;
  let failProduct = 1;
  for (let f = 0; f < facets.length; f += 1) {
    const fail = finalFail[f] ?? 1;
    failProduct *= fail;
    weightedCoverage += (weights[f] ?? 0) * (1 - fail);
    const facet = facets[f];
    if (facet !== undefined) perFacetProb[facet.id] = clamp01(1 - fail);
  }
  const meanFacetCoverage = totalWeight > 0 ? clamp01(weightedCoverage / totalWeight) : 0;

  const selectedCandidates: FacetCandidate[] = [];
  const selectedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const index of selected) {
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    selectedCandidates.push(candidate);
    if (seenIds.has(candidate.id)) continue;
    seenIds.add(candidate.id);
    selectedIds.push(candidate.id);
  }

  return {
    selectedIds,
    facets,
    facetCoverageProb: clamp01(1 - failProduct),
    meanFacetCoverage,
    redundancy: computeRedundancy(selectedCandidates),
    perFacetProb,
  };
}
