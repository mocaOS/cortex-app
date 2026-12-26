/**
 * Wave 59 (Spec 24 §§2, 6) — bounded complementary-passage and multi-hop chain
 * reranker.
 *
 * Plain top-k ranking optimises each passage independently. A 3- or 4-hop
 * question needs every link of a hidden bridge, and the middle passages often
 * carry *no* query keywords: they are reached only through a shared rare entity,
 * join key or identifier. Their individual relevance is therefore low while
 * their complementary value is decisive.
 *
 * This module has two pure, deterministic stages:
 *
 * 1. **Bounded multi-hop chain discovery** ({@link discoverComplementaryChains}).
 *    Over a bounded candidate pool (default top 40) it extracts general bridge
 *    keys from passage text and optional metadata:
 *      - structured join keys (dates, codes, quantities, identifiers),
 *      - identifier-like tokens (letter+digit codes such as `C-731`),
 *      - proper-name entities,
 *      - rare content tokens.
 *    Bridge keys shared by more than the hub ceiling are dropped outright and
 *    remaining keys are damped by `1 / log2(df + 2)`, so a popular unrelated
 *    hub cannot dominate a chain. A chain is a strictly simple path of 2–4
 *    passages from one query anchor to another, each consecutive hop verified
 *    by a shared bridge key above `minLinkStrength`. A broken middle link
 *    therefore rejects the longer chain rather than being papered over by a
 *    transitive shortcut.
 *
 * 2. **Submodular facet-gain selection** ({@link selectComplementaryTopK}).
 *    Greedy selection over the pool maximises marginal newly-covered query
 *    facets, relevance and complementary chain completion, while penalising
 *    near-duplicate snippets from the same document or fact. Slot #1 is
 *    reserved for the strongest direct single-hop match, so a single-hop query
 *    suffers zero regression while a 4-hop bridge lifts all of its passages
 *    into the top five.
 *
 * Purely lexical/structural: no model calls, no network, no clock, no
 * randomness, no dataset/category heuristics. Ties break deterministically on
 * score, base relevance and id, and results are invariant to input order.
 * Complexity is bounded by the pool cap (`O(pool^2)` link construction plus a
 * capped depth-4 search).
 */

import { extractJoinKeys } from "./join-keys.ts";
import {
  extractCaseInsensitiveRareKeys,
  findBidirectionalBottleneckPaths,
  type ClosureGraphIndex,
} from "./p67-closure-meet.ts";
import { extractLexicalTokens } from "./residual-gate.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default bounded candidate pool considered by chain discovery. */
export const P59_DEFAULT_POOL_SIZE = 40;
/** Hard ceiling on chain depth (passage count). */
export const P59_MAX_CHAIN_DEPTH = 4;
/** Default outgoing neighbour cap per node during chain search. */
export const P59_DEFAULT_MAX_NEIGHBORS = 10;
/** Default cap on returned chains. */
export const P59_DEFAULT_MAX_CHAINS = 512;
/** Default cap on total depth-first extensions (keeps search bounded). */
export const P59_DEFAULT_MAX_EXPLORED_PATHS = 16384;
/** Minimum accumulated link strength required between consecutive hops. */
export const P59_DEFAULT_MIN_LINK_STRENGTH = 0.22;
/** A bridge key carried by more distinct documents than this is a hub. */
export const P59_DEFAULT_MAX_BRIDGE_DF = 8;
/** A bridge key carried by at least this fraction of pool docs is a hub. */
export const P59_DEFAULT_HUB_DOC_FRACTION = 0.5;
/** Default output width for {@link selectComplementaryTopK}. */
export const P59_DEFAULT_TOP_K = 5;

const EPSILON = 1e-9;

type BridgeKeyKind = "join" | "identifier" | "entity" | "term";

const BRIDGE_KEY_WEIGHT: Readonly<Record<BridgeKeyKind, number>> = {
  join: 1.0,
  identifier: 0.95,
  entity: 0.9,
  term: 0.38,
};

/** Generic document vocabulary not strong enough to be a lexical bridge. */
const GENERIC_BRIDGE_TERMS: ReadonlySet<string> = new Set([
  "document",
  "documents",
  "report",
  "reports",
  "record",
  "records",
  "system",
  "systems",
  "information",
  "data",
  "result",
  "results",
  "value",
  "values",
  "status",
  "section",
  "figure",
  "table",
  "note",
  "page",
  "source",
  "sources",
  "summary",
  "detail",
  "details",
  "item",
  "items",
  "number",
  "numbers",
  "type",
  "types",
]);

/** Capitalised words that are ordinary sentence framing, not named entities. */
const GENERIC_ENTITY_WORDS: ReadonlySet<string> = new Set([
  "the",
  "this",
  "that",
  "these",
  "those",
  "there",
  "their",
  "when",
  "where",
  "which",
  "while",
  "what",
  "who",
  "why",
  "how",
  "however",
  "although",
  "because",
  "before",
  "after",
  "during",
  "since",
  "until",
  "each",
  "every",
  "some",
  "many",
  "most",
  "more",
  "other",
  "another",
  "such",
  "then",
  "than",
  "also",
  "only",
  "just",
  "from",
  "with",
  "into",
  "over",
  "under",
  "between",
  "among",
  "report",
  "reports",
  "section",
  "figure",
  "table",
  "note",
  "page",
  "document",
  "documents",
  "source",
  "sources",
  "example",
  "step",
  "result",
  "results",
  "summary",
  "conclusion",
  "introduction",
  "finally",
  "additionally",
  "meanwhile",
  "first",
  "second",
  "third",
  "fourth",
  "next",
  "last",
  "total",
  "both",
  "all",
]);

const IDENTIFIER_PATTERN =
  /[\p{L}\p{N}][\p{L}\p{N}_-]*[\p{N}][\p{L}\p{N}_-]*/gu;
const CAPITALIZED_RUN_PATTERN =
  /\b[\p{Lu}][\p{L}\p{N}'’-]+(?:\s+[\p{Lu}][\p{L}\p{N}'’-]+){0,2}\b/gu;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One passage candidate. Aliases (`snippet`, `content`, `docId`, `score`, …)
 * are accepted so the reranker fits callers without adapter glue.
 */
export interface ChainRerankCandidate {
  /** Stable passage id; echoed in results and used for deterministic ties. */
  id: string;
  /** Passage text (aliases: `snippet`, `content`, `passage`). */
  text?: string;
  snippet?: string;
  content?: string;
  passage?: string;
  body?: string;
  /** Document/source identity (aliases: `documentId`, `docId`, `document`, `doc`, `docKey`, `documentKey`, `source`, `sourceUri`). */
  sourceKey?: string;
  documentId?: string;
  docId?: string;
  document?: string;
  doc?: string;
  docKey?: string;
  documentKey?: string;
  source?: string;
  sourceUri?: string;
  /** Base retrieval relevance (aliases: `baseScore`, `relevance`). */
  baseScore?: number;
  score?: number;
  relevance?: number;
  /** Optional explicit query facets covered by this passage. */
  facets?: readonly string[];
  /** Optional explicit entities carried by this passage. */
  entities?: readonly string[];
  /** Optional explicit identifiers / join keys carried by this passage. */
  identifiers?: readonly string[];
  joinKeys?: readonly string[];
  /** Optional fact / claim identity used for duplicate suppression. */
  factKey?: string;
  claimKey?: string;
  /** Optional explicit query-anchor override. */
  anchor?: boolean;
  /** Verified graph-expansion parent passage id (bridge hop). */
  bridgeParentId?: string;
  /** Normalized rare bridge entity/key that linked parent -> this. */
  bridgeKey?: string;
  /** Corpus document frequency of the bridge entity (lower = rarer). */
  bridgeKeyDf?: number;
  /** Expansion hop depth from the seed passage (1..4). */
  bridgeHopDepth?: number;
  /** Decayed path confidence from the seed passage. */
  bridgePathScore?: number;
  /** Passage-id path from the seed anchor to this candidate (inclusive). */
  bridgePathIds?: readonly string[];
  /** Bounded distinct verified paths reaching this candidate (best first). */
  bridgePaths?: ReadonlyArray<{
    pathIds?: readonly string[];
    pathScore?: number;
    anchorScore?: number;
    bridgeDf?: number;
    meet?: boolean;
  }>;
  /** Direct query-anchor specificity of this passage (0 for expanded leaves). */
  bridgeAnchorScore?: number;
  /** Anchor specificity inherited from the path's seed anchor. */
  bridgePathAnchorScore?: number;
  /** Distinct query anchor clusters that reached this candidate. */
  bridgeClusterHits?: number;
  /** Combined two-sided meet-in-the-middle path when distinct anchors met. */
  bridgeMeetPathIds?: readonly string[];
  /** Two-sided meet path score (0 when no meeting was found). */
  bridgeMeetScore?: number;
  /** True when this candidate itself is a direct query anchor passage. */
  bridgeDirectAnchor?: boolean;
  /** True when the candidate's leading title matches a direct query anchor. */
  bridgeTitleMatch?: boolean;
}

export interface ComplementaryRerankOptions {
  /** Query text; content tokens become query facets and anchor terms. */
  query?: string;
  /** Explicit required facet universe (overrides query-derived facets). */
  requiredFacets?: readonly string[];
  /** Bounded candidate pool size (top by base score, id). Default 40. */
  poolSize?: number;
  /** Maximum chain depth in passages (2..4). Default 4. */
  maxDepth?: number;
  /** Maximum outgoing neighbours expanded per node. Default 6. */
  maxNeighborsPerNode?: number;
  /** Maximum returned chains. Default 64. */
  maxChains?: number;
  /** Maximum total depth-first edge extensions. Default 2048. */
  maxExploredPaths?: number;
  /** Minimum consecutive link strength. Default 0.22. */
  minLinkStrength?: number;
  /** Absolute document-frequency ceiling for a hub key. Default 8. */
  maxBridgeDocFrequency?: number;
  /** Fraction of pool docs above/at which a key is a hub. Default 0.5. */
  hubDocumentFraction?: number;
  /** Match query facets and anchors with a light stemmer too. Default false. */
  matchStems?: boolean;
  /** Optional p67 rebuild-invariant closure graph for rare-key anchor discovery. */
  closureGraph?: ClosureGraphIndex;
}

export interface ComplementaryChain {
  /** Stable chain id: node ids joined by `->`. */
  id: string;
  /** Passage ids in traversal order (strictly simple path, unique). */
  nodes: string[];
  /** Number of passages (`nodes.length`, 2..4). */
  depth: number;
  /** Chain score in `[0, 1]`. */
  score: number;
  /** Verified consecutive link strengths in `[0, 1]`. */
  linkStrengths: number[];
  /** Shared bridge keys that verified each consecutive hop. */
  linkKeys: string[][];
  /** Query-anchor coverage at the first hop. */
  anchorCoverageStart: number;
  /** Query-anchor coverage at the last hop. */
  anchorCoverageEnd: number;
  /** Mean of start and end anchor coverage. */
  endpointAnchorCoverage: number;
  /** Fraction of required query facets covered across the chain. */
  facetCoverage: number;
  /** Covered required facets, sorted lexicographically. */
  coveredFacets: string[];
  /** Weakest consecutive link strength (min-link bottleneck). */
  weakestLink: number;
  /** Mean floored node relevance across the chain. */
  nodeRelevance: number;
  /** Geometric-mean hub damping of the bridge keys used by the chain. */
  hubDamping: number;
  /** Fraction of hops backed by a verified graph-expansion parent edge. */
  verifiedLinkRatio: number;
  /** Expansion-discovered nodes with zero query-token anchor coverage. */
  hiddenNodeCount: number;
}

export interface ComplementaryChainResult {
  /** Top chains: score desc, depth desc, lexicographical node tuple asc. */
  chains: ComplementaryChain[];
  /** Best supporting chain score per candidate id. */
  boostByCandidateId: Map<string, number>;
  /** All ids participating in a returned chain, boost desc then id asc. */
  candidateIds: string[];
  /** Bridge ids first reached at hop 3 or 4 (chain positions 3+). */
  bridgeCandidateIds: string[];
  /** Hub bridge keys dropped from chain construction, sorted. */
  hubSuppressedKeys: string[];
  /** Sanitized effective depth ceiling. */
  maxDepth: number;
  /** Number of pool candidates actually scanned. */
  poolSize: number;
  /** Required facet universe used for coverage. */
  requiredFacets: string[];
}

export interface ComplementaryDiscoverInput<T extends ChainRerankCandidate>
  extends ComplementaryRerankOptions {
  candidates: readonly T[];
}

export interface SelectComplementaryTopKOptions
  extends ComplementaryRerankOptions {
  /** Output width (alias: `topK`, `slots`). Default 5. */
  k?: number;
  topK?: number;
  slots?: number;
  /** Precomputed chains; when omitted discovery runs internally. */
  chains?: readonly ComplementaryChain[] | ComplementaryChainResult;
  /** Preserve slot #1 for the strongest direct single-hop match. Default true. */
  preserveTopOne?: boolean;
  /** Optional explicit id to pin into slot #1. */
  slotOneId?: string;
  /** Optional ordered ids pinned immediately after slot #1 (bounded by k). */
  pinIds?: readonly string[];
  facetWeight?: number;
  relevanceWeight?: number;
  chainWeight?: number;
  anchorWeight?: number;
  redundancyWeight?: number;
}

export interface SelectComplementaryTopKInput<T extends ChainRerankCandidate>
  extends SelectComplementaryTopKOptions {
  candidates: readonly T[];
}

export interface ComplementarySelectionResult<T extends ChainRerankCandidate> {
  /** Selected passages in output order (slot #1 pinned first when enabled). */
  selected: T[];
  /** Remaining pool passages in deterministic base order. */
  dropped: T[];
  /** `selected` followed by `dropped`. */
  order: T[];
  /** Ids in `order`. */
  rankedIds: string[];
  /** Selected ids. */
  selectedIds: string[];
  /** Alias of `selectedIds`. */
  ids: string[];
  /** Per-id greedy objective value at selection time (or final for dropped). */
  scores: Map<string, number>;
  /** Per-id chain completion bonus at selection time (or final for dropped). */
  chainBonusById: Map<string, number>;
  /** Required facets covered by the selection, sorted lexicographically. */
  coveredFacets: string[];
  /** Required facets still missing, sorted lexicographically. */
  missingFacets: string[];
  /** Covered required facets / required facet count (0 when universe empty). */
  coverageFraction: number;
  /** The preserved slot-#1 candidate id. */
  slotOneId: string | undefined;
  /** Chains used by the selection. */
  chains: ComplementaryChain[];
  /** Full discovery result (either computed or supplied). */
  chainResult: ComplementaryChainResult;
}

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function positiveIntOr(value: unknown, fallback: number): number {
  const number = finiteOr(value, fallback);
  return number >= 1 ? Math.floor(number) : Math.floor(fallback) >= 1 ? Math.floor(fallback) : 1;
}

function nonNegativeIntOr(value: unknown, fallback: number): number {
  const number = finiteOr(value, fallback);
  return number >= 0 ? Math.floor(number) : fallback;
}

function normalizeLabel(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") {
    const normalized = normalizeLabel(value);
    return normalized.length > 0 ? [normalized] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeLabel(entry);
    if (normalized.length > 0) out.push(normalized);
  }
  return out;
}

function candidateText(candidate: ChainRerankCandidate): string {
  const value =
    candidate.text ??
    candidate.snippet ??
    candidate.content ??
    candidate.passage ??
    candidate.body ??
    "";
  return typeof value === "string" ? value : String(value ?? "");
}

function candidateBaseScore(candidate: ChainRerankCandidate): number {
  const raw =
    candidate.baseScore ?? candidate.score ?? candidate.relevance ?? 0;
  return clamp01(finiteOr(raw, 0));
}

function candidateDocKey(candidate: ChainRerankCandidate): string {
  const raw =
    candidate.sourceKey ??
    candidate.documentId ??
    candidate.docId ??
    candidate.document ??
    candidate.doc ??
    candidate.docKey ??
    candidate.documentKey ??
    candidate.source ??
    candidate.sourceUri ??
    candidate.id;
  const key = String(raw ?? "").trim();
  return key.length > 0 ? key : String(candidate.id ?? "").trim();
}

function candidateFactKey(candidate: ChainRerankCandidate): string {
  const raw = candidate.factKey ?? candidate.claimKey;
  if (typeof raw !== "string") return "";
  return normalizeLabel(raw);
}

function compareNodeTuples(a: readonly string[], b: readonly string[]): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] as string;
    const right = b[index] as string;
    if (left !== right) return compareIds(left, right);
  }
  return a.length - b.length;
}

// ---------------------------------------------------------------------------
// Parsing and bridge-key extraction
// ---------------------------------------------------------------------------

interface ParsedCandidate {
  index: number;
  id: string;
  docKey: string;
  snippet: string;
  lowerSnippet: string;
  normalizedSnippet: string;
  baseScore: number;
  tokens: Set<string>;
  tokenStems: Set<string>;
  facetLabels: Set<string>;
  facetTokens: Set<string>;
  facetTokenStems: Set<string>;
  bridgeKeys: Map<string, { kind: BridgeKeyKind; weight: number }>;
  coveredFacets: Set<string>;
  anchorCoverage: number;
  isAnchor: boolean;
  bridgeParentId: string;
  bridgeKey: string;
  bridgeKeyDf: number;
  bridgeHopDepth: number;
  bridgePathScore: number;
}

interface PreparedPool<T extends ChainRerankCandidate> {
  pool: T[];
  parsed: ParsedCandidate[];
  requiredFacets: string[];
  anchorTerms: string[];
  queryTokens: string[];
  docCount: number;
  /** Inverse-pool-frequency weight per required facet (rare facets dominate). */
  facetWeights: Map<string, number>;
  facetWeightTotal: number;
  /** Inverse-pool-frequency weight per anchor term. */
  anchorWeights: Map<string, number>;
  anchorWeightTotal: number;
}

interface BasicParsedCandidate extends Omit<ParsedCandidate, "coveredFacets" | "anchorCoverage" | "isAnchor"> {
  explicitAnchor: boolean | undefined;
}

interface SanitizedOptions {
  poolSize: number;
  maxDepth: number;
  maxNeighborsPerNode: number;
  maxChains: number;
  maxExploredPaths: number;
  minLinkStrength: number;
  maxBridgeDocFrequency: number;
  hubDocumentFraction: number;
  queryTokens: string[];
  requiredFacets: string[] | undefined;
  matchStems: boolean;
  closureAnchorDocIds: ReadonlySet<string>;
}

function sanitizeOptions(options: ComplementaryRerankOptions): SanitizedOptions {
  const maxDepthRaw = positiveIntOr(options.maxDepth, P59_MAX_CHAIN_DEPTH);
  const maxDepth = Math.min(P59_MAX_CHAIN_DEPTH, Math.max(2, maxDepthRaw));
  const poolSize = positiveIntOr(options.poolSize, P59_DEFAULT_POOL_SIZE);
  const maxNeighborsPerNode = positiveIntOr(
    options.maxNeighborsPerNode,
    P59_DEFAULT_MAX_NEIGHBORS,
  );
  const maxChains = positiveIntOr(options.maxChains, P59_DEFAULT_MAX_CHAINS);
  const maxExploredPaths = positiveIntOr(
    options.maxExploredPaths,
    P59_DEFAULT_MAX_EXPLORED_PATHS,
  );
  const minLinkRaw = finiteOr(
    options.minLinkStrength,
    P59_DEFAULT_MIN_LINK_STRENGTH,
  );
  const minLinkStrength = Math.min(1, Math.max(0, minLinkRaw));
  const maxBridgeDocFrequency = positiveIntOr(
    options.maxBridgeDocFrequency,
    P59_DEFAULT_MAX_BRIDGE_DF,
  );
  const hubFractionRaw = finiteOr(
    options.hubDocumentFraction,
    P59_DEFAULT_HUB_DOC_FRACTION,
  );
  const hubDocumentFraction = Math.min(1, Math.max(0, hubFractionRaw));
  const queryTokens = extractLexicalTokens(options.query ?? "");
  const requiredFacets =
    options.requiredFacets === undefined
      ? undefined
      : (() => {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const facet of stringList(options.requiredFacets)) {
            if (seen.has(facet)) continue;
            seen.add(facet);
            out.push(facet);
          }
          return out;
        })();
  const closureAnchorDocIds = new Set<string>();
  if (options.closureGraph !== undefined && typeof options.query === "string" && options.query.trim().length > 0) {
    const rare = extractCaseInsensitiveRareKeys(options.query, options.closureGraph);
    for (const anchor of rare.anchors) {
      for (const docId of anchor.docIds) closureAnchorDocIds.add(docId);
    }
  }
  return {
    poolSize,
    maxDepth,
    maxNeighborsPerNode,
    maxChains,
    maxExploredPaths,
    minLinkStrength,
    maxBridgeDocFrequency,
    hubDocumentFraction,
    queryTokens,
    requiredFacets,
    matchStems: options.matchStems === true,
    closureAnchorDocIds,
  };
}

function addBridgeKey(
  map: Map<string, { kind: BridgeKeyKind; weight: number }>,
  raw: string,
  kind: BridgeKeyKind,
  weight: number,
): void {
  const key = normalizeLabel(raw);
  if (key.length < 2 || key.length > 120) return;
  const previous = map.get(key);
  if (previous === undefined || weight > previous.weight) {
    map.set(key, { kind, weight });
  }
}

function extractCandidateBridgeKeys(
  candidate: ChainRerankCandidate,
  snippet: string,
  tokens: Set<string>,
): Map<string, { kind: BridgeKeyKind; weight: number }> {
  const keys = new Map<string, { kind: BridgeKeyKind; weight: number }>();
  const scan = snippet.length > 8_000 ? snippet.slice(0, 8_000) : snippet;

  for (const mention of extractJoinKeys(snippet)) {
    addBridgeKey(keys, mention.normalized, "join", BRIDGE_KEY_WEIGHT.join);
  }
  for (const raw of stringList(candidate.joinKeys)) {
    addBridgeKey(keys, raw, "join", BRIDGE_KEY_WEIGHT.join);
  }
  for (const raw of stringList(candidate.identifiers)) {
    addBridgeKey(keys, raw, "identifier", BRIDGE_KEY_WEIGHT.identifier);
  }

  // Identifier-like tokens from text: letter+digit codes, and long digit runs.
  for (const match of scan.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0].replace(/^[-_]+|[-_]+$/gu, "");
    if (raw.length < 2 || raw.length > 80) continue;
    const hasLetter = /\p{L}/u.test(raw);
    const hasDigit = /\p{N}/u.test(raw);
    if (!hasLetter && !hasDigit) continue;
    if (!hasLetter) {
      const digits = raw.replace(/\D/gu, "");
      if (digits.length < 5) continue;
    } else if (!hasDigit) {
      continue;
    }
    if (isRetrievalStopword(raw.toLowerCase())) continue;
    addBridgeKey(keys, raw, "identifier", BRIDGE_KEY_WEIGHT.identifier);
  }

  // Explicit entities are trusted bridge keys; also index their tokens.
  for (const raw of stringList(candidate.entities)) {
    addBridgeKey(keys, raw, "entity", 0.95);
    for (const token of extractLexicalTokens(raw)) {
      if (token.length < 2) continue;
      if (GENERIC_BRIDGE_TERMS.has(token)) continue;
      addBridgeKey(keys, token, "entity", 0.95);
    }
  }

  // Proper-name runs from raw text (single words and adjacent bigrams).
  for (const match of scan.matchAll(CAPITALIZED_RUN_PATTERN)) {
    const rawWords = match[0].split(/\s+/u);
    const contentWords: Array<{ normalized: string; raw: string }> = [];
    for (const rawWord of rawWords) {
      const stripped = rawWord.replace(/['’]s$/u, "");
      const normalized = normalizeLabel(stripped);
      if (normalized.length < 2) continue;
      if (isRetrievalStopword(normalized)) continue;
      if (GENERIC_ENTITY_WORDS.has(normalized)) continue;
      contentWords.push({ normalized, raw: stripped });
    }
    for (const word of contentWords) {
      const isAcronym = /^[\p{Lu}]{2,}$/u.test(word.raw);
      if (!isAcronym && word.normalized.length < 3) continue;
      addBridgeKey(keys, word.normalized, "entity", BRIDGE_KEY_WEIGHT.entity);
    }
    for (let index = 0; index + 1 < contentWords.length; index += 1) {
      const left = contentWords[index]?.normalized ?? "";
      const right = contentWords[index + 1]?.normalized ?? "";
      if (left.length === 0 || right.length === 0) continue;
      addBridgeKey(
        keys,
        `${left} ${right}`,
        "entity",
        BRIDGE_KEY_WEIGHT.entity + 0.02,
      );
    }
  }

  // Rare content tokens as low-weight lexical bridges.
  for (const token of tokens) {
    if (token.length < 4) continue;
    if (/^\p{N}+$/u.test(token)) continue;
    if (isRetrievalStopword(token)) continue;
    if (GENERIC_BRIDGE_TERMS.has(token)) continue;
    addBridgeKey(keys, token, "term", BRIDGE_KEY_WEIGHT.term);
  }

  return keys;
}

function canonicalizePool<T extends ChainRerankCandidate>(
  candidates: readonly T[],
  limit: number,
): T[] {
  const valid: Array<{ candidate: T; id: string; base: number; text: string }> = [];
  for (const raw of candidates ?? []) {
    if (raw === null || typeof raw !== "object") continue;
    const id = String(raw.id ?? "").trim();
    if (id.length === 0) continue;
    valid.push({
      candidate: raw,
      id,
      base: candidateBaseScore(raw),
      text: candidateText(raw),
    });
  }
  valid.sort(
    (a, b) =>
      b.base - a.base ||
      compareIds(a.id, b.id) ||
      compareIds(a.text, b.text),
  );
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of valid) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry.candidate);
    if (out.length >= limit) break;
  }
  return out;
}

function preparePool<T extends ChainRerankCandidate>(
  candidates: readonly T[],
  config: SanitizedOptions,
  limit: number,
): PreparedPool<T> {
  const pool = canonicalizePool(candidates, limit);
  const basic: BasicParsedCandidate[] = [];
  for (let index = 0; index < pool.length; index += 1) {
    const candidate = pool[index] as T;
    const id = String(candidate.id ?? "").trim();
    const snippet = candidateText(candidate);
    const normalizedSnippet = normalizeLabel(snippet);
    const tokens = new Set(extractLexicalTokens(snippet));
    const tokenStems = new Set([...tokens].map((token) => retrievalStem(token)));
    const facetLabels = new Set(stringList(candidate.facets));
    const facetTokens = new Set<string>();
    for (const facet of facetLabels) {
      for (const token of extractLexicalTokens(facet)) facetTokens.add(token);
    }
    const facetTokenStems = new Set(
      [...facetTokens].map((token) => retrievalStem(token)),
    );
    // Explicit structured metadata contributes general matching tokens too.
    for (const raw of stringList(candidate.entities)) {
      for (const token of extractLexicalTokens(raw)) tokens.add(token);
    }
    for (const raw of stringList(candidate.identifiers)) {
      for (const token of extractLexicalTokens(raw)) tokens.add(token);
    }
    for (const raw of stringList(candidate.joinKeys)) {
      for (const token of extractLexicalTokens(raw)) tokens.add(token);
    }
    const baseScore = candidateBaseScore(candidate);
    const bridgeKeys = extractCandidateBridgeKeys(candidate, snippet, tokens);
    // Query terms are anchors, not bridges. A shared query keyword between
    // two direct hits is single-hop topical overlap, not a verified bridge
    // link; filtering it prevents trivial anchor-to-anchor 2-hop chains from
    // displacing a genuine hidden 3/4-hop chain. Structured join keys,
    // identifiers and explicit caller entities stay indexed because they are
    // deliberate bridge signals.
    if (config.queryTokens.length > 0) {
      const queryTokenSet = new Set(config.queryTokens);
      for (const [key, meta] of [...bridgeKeys]) {
        if (meta.kind === "join" || meta.kind === "identifier") continue;
        if (meta.weight >= 0.95) continue;
        if (queryTokenSet.has(key)) {
          bridgeKeys.delete(key);
          continue;
        }
        const parts = extractLexicalTokens(key);
        if (
          parts.length > 0 &&
          parts.every((part) => queryTokenSet.has(part))
        ) {
          bridgeKeys.delete(key);
        }
      }
    }
    basic.push({
      index,
      id,
      docKey: candidateDocKey(candidate),
      snippet,
      lowerSnippet: snippet.normalize("NFKC").toLowerCase(),
      normalizedSnippet,
      baseScore,
      tokens,
      tokenStems,
      facetLabels,
      facetTokens,
      facetTokenStems,
      bridgeKeys,
      explicitAnchor:
        typeof candidate.anchor === "boolean" ? candidate.anchor : undefined,
      bridgeParentId:
        typeof candidate.bridgeParentId === "string"
          ? candidate.bridgeParentId.trim()
          : "",
      bridgeKey: normalizeLabel(candidate.bridgeKey ?? ""),
      bridgeKeyDf:
        typeof candidate.bridgeKeyDf === "number" &&
        Number.isFinite(candidate.bridgeKeyDf)
          ? Math.max(2, candidate.bridgeKeyDf)
          : 2,
      bridgeHopDepth:
        typeof candidate.bridgeHopDepth === "number" &&
        Number.isFinite(candidate.bridgeHopDepth)
          ? Math.max(0, candidate.bridgeHopDepth)
          : 0,
      bridgePathScore:
        typeof candidate.bridgePathScore === "number" &&
        Number.isFinite(candidate.bridgePathScore)
          ? clamp01(candidate.bridgePathScore)
          : 0,
    });
  }

  let requiredFacets: string[];
  if (config.requiredFacets !== undefined) {
    requiredFacets = [...config.requiredFacets];
  } else if (config.queryTokens.length > 0) {
    requiredFacets = [...config.queryTokens];
  } else {
    const union = new Set<string>();
    for (const entry of basic) {
      for (const facet of entry.facetLabels) union.add(facet);
    }
    requiredFacets = [...union].sort(compareIds);
  }

  const anchorTerms: string[] = [];
  const seenAnchor = new Set<string>();
  if (config.queryTokens.length > 0) {
    for (const token of config.queryTokens) {
      if (seenAnchor.has(token)) continue;
      seenAnchor.add(token);
      anchorTerms.push(token);
    }
  } else {
    for (const facet of requiredFacets) {
      for (const token of extractLexicalTokens(facet)) {
        if (seenAnchor.has(token)) continue;
        seenAnchor.add(token);
        anchorTerms.push(token);
      }
    }
  }

  const coversFacet = (entry: BasicParsedCandidate, facetKey: string): boolean => {
    if (entry.facetLabels.has(facetKey)) return true;
    const facetTokens = extractLexicalTokens(facetKey);
    if (facetTokens.length === 0) {
      return facetKey.length > 0 && entry.lowerSnippet.includes(facetKey);
    }
    for (const token of facetTokens) {
      const stem = retrievalStem(token);
      if (
        !entry.tokens.has(token) &&
        !(config.matchStems && entry.tokenStems.has(stem)) &&
        !entry.facetTokens.has(token) &&
        !(config.matchStems && entry.facetTokenStems.has(stem))
      ) {
        return false;
      }
    }
    return true;
  };

  // Pool-local inverse document frequency: a query term carried by almost
  // every candidate ("country", "soviet") is weak evidence of the right hop,
  // while a rare named term ("ethella", "chupryk", "east timor") is decisive.
  // The weight is derived purely from the bounded candidate pool, so it needs
  // no corpus statistics and no dataset knowledge.
  const idfWeight = (df: number, total: number): number =>
    Math.log2((Math.max(1, total) + 1) / (Math.max(0, df) + 1)) + 0.25;
  const facetWeights = new Map<string, number>();
  let facetWeightTotal = 0;
  for (const facet of requiredFacets) {
    let df = 0;
    for (const entry of basic) {
      if (coversFacet(entry, facet)) df += 1;
    }
    const weight = idfWeight(df, basic.length);
    facetWeights.set(facet, weight);
    facetWeightTotal += weight;
  }
  const anchorWeights = new Map<string, number>();
  let anchorWeightTotal = 0;
  for (const token of anchorTerms) {
    let df = 0;
    for (const entry of basic) {
      if (entry.tokens.has(token) || entry.facetTokens.has(token)) df += 1;
    }
    const weight = idfWeight(df, basic.length);
    anchorWeights.set(token, weight);
    anchorWeightTotal += weight;
  }

  const parsed: ParsedCandidate[] = [];
  const docs = new Set<string>();
  for (const entry of basic) {
    docs.add(entry.docKey);
    const coveredFacets = new Set<string>();
    for (const facet of requiredFacets) {
      if (coversFacet(entry, facet)) coveredFacets.add(facet);
    }
    let anchorCoverage: number;
    if (anchorTerms.length === 0) {
      anchorCoverage = 1;
    } else {
      let matchedWeight = 0;
      for (const token of anchorTerms) {
        const stem = retrievalStem(token);
        if (
          entry.tokens.has(token) ||
          (config.matchStems && entry.tokenStems.has(stem)) ||
          entry.facetTokens.has(token) ||
          (config.matchStems && entry.facetTokenStems.has(stem))
        ) {
          matchedWeight += anchorWeights.get(token) ?? 0;
        }
      }
      anchorCoverage =
        anchorWeightTotal > 0 ? matchedWeight / anchorWeightTotal : 0;
    }
    if (entry.explicitAnchor === true) anchorCoverage = 1;
    if (entry.explicitAnchor === false) anchorCoverage = 0;
    parsed.push({
      index: entry.index,
      id: entry.id,
      docKey: entry.docKey,
      snippet: entry.snippet,
      lowerSnippet: entry.lowerSnippet,
      normalizedSnippet: entry.normalizedSnippet,
      baseScore: entry.baseScore,
      tokens: entry.tokens,
      tokenStems: entry.tokenStems,
      facetLabels: entry.facetLabels,
      facetTokens: entry.facetTokens,
      facetTokenStems: entry.facetTokenStems,
      bridgeKeys: entry.bridgeKeys,
      coveredFacets,
      anchorCoverage,
      isAnchor:
        entry.explicitAnchor === false
          ? false
          : anchorCoverage > 0 ||
            config.closureAnchorDocIds.has(entry.id) ||
            (entry.bridgeParentId.length > 0 &&
              (entry.bridgePathScore > 0 || entry.bridgeHopDepth > 0)),
      bridgeParentId: entry.bridgeParentId,
      bridgeKey: entry.bridgeKey,
      bridgeKeyDf: entry.bridgeKeyDf,
      bridgeHopDepth: entry.bridgeHopDepth,
      bridgePathScore: entry.bridgePathScore,
    });
  }

  return {
    pool,
    parsed,
    requiredFacets,
    anchorTerms,
    queryTokens: config.queryTokens,
    docCount: docs.size,
    facetWeights,
    facetWeightTotal,
    anchorWeights,
    anchorWeightTotal,
  };
}

// ---------------------------------------------------------------------------
// Chain discovery
// ---------------------------------------------------------------------------

interface LinkData {
  strength: Float64Array;
  dampingAverage: Float64Array;
  keyLabels: Map<number, string[]>;
}

function linkIndex(left: number, right: number, size: number): number {
  return left < right ? left * size + right : right * size + left;
}

function buildLinks(
  prepared: PreparedPool<ChainRerankCandidate>,
  config: SanitizedOptions,
): { links: LinkData; hubSuppressedKeys: string[] } {
  const size = prepared.parsed.length;
  const strength = new Float64Array(size * size);
  const primaryStrength = new Float64Array(size * size);
  const secondaryStrength = new Float64Array(size * size);
  const dampingWeighted = new Float64Array(size * size);
  const dampingCount = new Float64Array(size * size);
  const keyLabels = new Map<number, string[]>();
  const noteLink = (pair: number, effective: number, damping: number): void => {
    if (effective > (primaryStrength[pair] ?? 0)) {
      secondaryStrength[pair] =
        (secondaryStrength[pair] ?? 0) + (primaryStrength[pair] ?? 0);
      primaryStrength[pair] = effective;
    } else {
      secondaryStrength[pair] = (secondaryStrength[pair] ?? 0) + effective;
    }
    dampingWeighted[pair] = (dampingWeighted[pair] ?? 0) + effective * damping;
    dampingCount[pair] = (dampingCount[pair] ?? 0) + effective;
  };

  interface KeyBucket {
    kind: BridgeKeyKind;
    weight: number;
    candidates: number[];
    docs: Set<string>;
  }
  const buckets = new Map<string, KeyBucket>();
  for (const parsed of prepared.parsed) {
    for (const [key, meta] of parsed.bridgeKeys) {
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          kind: meta.kind,
          weight: meta.weight,
          candidates: [],
          docs: new Set<string>(),
        };
        buckets.set(key, bucket);
      } else if (meta.weight > bucket.weight) {
        bucket.kind = meta.kind;
        bucket.weight = meta.weight;
      }
      bucket.candidates.push(parsed.index);
      bucket.docs.add(parsed.docKey);
    }
  }

  const relativeHubCeiling = Math.max(
    3,
    Math.ceil(prepared.docCount * config.hubDocumentFraction),
  );
  const hubSuppressedKeys: string[] = [];
  const sortedKeys = [...buckets.keys()].sort(compareIds);
  for (const key of sortedKeys) {
    const bucket = buckets.get(key);
    if (bucket === undefined) continue;
    const df = bucket.docs.size;
    if (df < 2) continue;
    const isHub =
      df > config.maxBridgeDocFrequency || df >= relativeHubCeiling;
    const label = `${bucket.kind}:${key}`;
    if (isHub) {
      hubSuppressedKeys.push(label);
      continue;
    }
    const damping = 1 / Math.log2(df + 2);
    const effective = bucket.weight * damping;
    if (!(effective > 0)) continue;
    const candidates = [...bucket.candidates].sort((a, b) => a - b);
    for (let i = 0; i < candidates.length; i += 1) {
      const leftIndex = candidates[i] as number;
      const left = prepared.parsed[leftIndex];
      if (left === undefined) continue;
      for (let j = i + 1; j < candidates.length; j += 1) {
        const rightIndex = candidates[j] as number;
        const right = prepared.parsed[rightIndex];
        if (right === undefined) continue;
        if (left.docKey === right.docKey) continue;
        const pair = linkIndex(leftIndex, rightIndex, size);
        noteLink(pair, effective, damping);
        let labels = keyLabels.get(pair);
        if (labels === undefined) {
          labels = [];
          keyLabels.set(pair, labels);
        }
        if (!labels.includes(label)) labels.push(label);
      }
    }
  }

  // Explicit graph-expansion bridges: the bounded bridge walk already verified
  // parent -> child through a rare indexed entity, so the link is recorded at
  // full entity weight with the entity's corpus document frequency (lower df
  // -> higher damping). This lets the chain scorer connect passages whose
  // surface spelling differs or whose bridge key the text extractor missed.
  const indexById = new Map<string, number>();
  for (const parsed of prepared.parsed) indexById.set(parsed.id, parsed.index);
  for (const parsed of prepared.parsed) {
    if (parsed.bridgeParentId.length === 0) continue;
    const parentIndex = indexById.get(parsed.bridgeParentId);
    if (parentIndex === undefined || parentIndex === parsed.index) continue;
    const parent = prepared.parsed[parentIndex];
    if (parent === undefined) continue;
    if (parent.docKey === parsed.docKey) continue;
    const damping = 1 / Math.log2(Math.max(2, parsed.bridgeKeyDf) + 2);
    const effective = 1.6 * damping;
    if (!(effective > 0)) continue;
    const leftIndex = Math.min(parentIndex, parsed.index);
    const rightIndex = Math.max(parentIndex, parsed.index);
    const pair = linkIndex(leftIndex, rightIndex, size);
    noteLink(pair, effective, damping);
    let labels = keyLabels.get(pair);
    if (labels === undefined) {
      labels = [];
      keyLabels.set(pair, labels);
    }
    const label = `bridge:${parsed.bridgeKey || "entity"}`;
    if (!labels.includes(label)) labels.push(label);
  }

  // A link is anchored by its strongest shared bridge key; extra shared keys
  // add only diminishing credit, so a pair sharing many generic words cannot
  // outrank a single rare hidden-bridge entity.
  for (let index = 0; index < strength.length; index += 1) {
    const primary = primaryStrength[index] ?? 0;
    if (primary <= 0) continue;
    const secondary = secondaryStrength[index] ?? 0;
    strength[index] = Math.min(
      1,
      primary + 0.02 * Math.log2(1 + Math.max(0, secondary)),
    );
  }

  const dampingAverage = new Float64Array(size * size);
  for (let index = 0; index < strength.length; index += 1) {
    const count = dampingCount[index] ?? 0;
    dampingAverage[index] =
      count > 0 ? (dampingWeighted[index] ?? 0) / count : 1;
  }
  for (const labels of keyLabels.values()) labels.sort(compareIds);

  return {
    links: { strength, dampingAverage, keyLabels },
    hubSuppressedKeys,
  };
}

function evaluateChain(
  nodeIndices: readonly number[],
  prepared: PreparedPool<ChainRerankCandidate>,
  links: LinkData,
  config: SanitizedOptions,
): ComplementaryChain {
  const size = prepared.parsed.length;
  const nodes = nodeIndices.map(
    (index) => prepared.parsed[index]?.id ?? String(index),
  );
  const hops = Math.max(1, nodeIndices.length - 1);
  const linkStrengths: number[] = [];
  const linkKeys: string[][] = [];
  let strengthProduct = 1;
  let weakest = 1;
  let dampingProduct = 1;
  let verifiedLinks = 0;
  for (let position = 0; position < hops; position += 1) {
    const left = nodeIndices[position] as number;
    const right = nodeIndices[position + 1] as number;
    const pair = linkIndex(left, right, size);
    const value = links.strength[pair] ?? 0;
    linkStrengths.push(value);
    linkKeys.push([...(links.keyLabels.get(pair) ?? [])]);
    strengthProduct *= value;
    if (value < weakest) weakest = value;
    dampingProduct *= links.dampingAverage[pair] ?? 1;
    const leftEntry = prepared.parsed[left];
    const rightEntry = prepared.parsed[right];
    if (
      leftEntry !== undefined &&
      rightEntry !== undefined &&
      (rightEntry.bridgeParentId === leftEntry.id ||
        leftEntry.bridgeParentId === rightEntry.id)
    ) {
      verifiedLinks += 1;
    }
  }
  const verifiedLinkRatio = hops > 0 ? verifiedLinks / hops : 0;
  const linkGeo = hops > 0 ? Math.pow(strengthProduct, 1 / hops) : 0;
  const hubDamping = hops > 0 ? Math.pow(dampingProduct, 1 / hops) : 1;

  const first = prepared.parsed[nodeIndices[0] as number];
  const last = prepared.parsed[nodeIndices[hops] as number];
  const startCoverage = first?.anchorCoverage ?? 0;
  const endCoverage = last?.anchorCoverage ?? 0;
  const endpointAnchorCoverage =
    0.25 * (startCoverage + endCoverage) +
    0.5 * Math.max(startCoverage, endCoverage);

  const covered = new Set<string>();
  let nodeRelevanceSum = 0;
  let hiddenNodeCount = 0;
  for (const index of nodeIndices) {
    const entry = prepared.parsed[index];
    if (entry === undefined) continue;
    nodeRelevanceSum += 0.3 + 0.7 * entry.baseScore;
    if (entry.bridgeParentId.length > 0 && entry.anchorCoverage === 0) {
      hiddenNodeCount += 1;
    }
    for (const facet of entry.coveredFacets) covered.add(facet);
  }
  const nodeRelevance =
    nodeIndices.length > 0 ? nodeRelevanceSum / nodeIndices.length : 0;
  const requiredCount = prepared.requiredFacets.length;
  let coveredWeight = 0;
  for (const facet of covered) {
    coveredWeight += prepared.facetWeights.get(facet) ?? 0;
  }
  const facetCoverage =
    requiredCount > 0
      ? prepared.facetWeightTotal > 0
        ? coveredWeight / prepared.facetWeightTotal
        : covered.size / requiredCount
      : endpointAnchorCoverage;
  const coveredFacets = prepared.requiredFacets
    .filter((facet) => covered.has(facet))
    .sort(compareIds);

  const depthTrust = Math.max(0.85, 1 - 0.03 * (hops - 1));
  const rawScore =
    0.18 * linkGeo +
    0.12 * weakest +
    0.22 * endpointAnchorCoverage +
    0.3 * facetCoverage +
    0.04 * nodeRelevance +
    0.08 * hubDamping +
    0.06 * verifiedLinkRatio;
  const score = clamp01(rawScore * depthTrust);

  return {
    id: nodes.join("->"),
    nodes,
    depth: nodes.length,
    score,
    linkStrengths,
    linkKeys,
    anchorCoverageStart: startCoverage,
    anchorCoverageEnd: endCoverage,
    endpointAnchorCoverage,
    facetCoverage,
    coveredFacets,
    weakestLink: weakest,
    nodeRelevance,
    hubDamping,
    verifiedLinkRatio,
    hiddenNodeCount,
  };
}

function discoverFromPrepared<T extends ChainRerankCandidate>(
  prepared: PreparedPool<T>,
  config: SanitizedOptions,
): ComplementaryChainResult {
  const size = prepared.parsed.length;
  const { links, hubSuppressedKeys } = buildLinks(
    prepared as PreparedPool<ChainRerankCandidate>,
    config,
  );

  const neighbors: number[][] = Array.from({ length: size }, () => []);
  for (let left = 0; left < size; left += 1) {
    for (let right = left + 1; right < size; right += 1) {
      const pair = linkIndex(left, right, size);
      const value = links.strength[pair] ?? 0;
      if (value < config.minLinkStrength) continue;
      neighbors[left]?.push(right);
      neighbors[right]?.push(left);
    }
  }
  for (let index = 0; index < size; index += 1) {
    const list = neighbors[index] ?? [];
    list.sort((a, b) => {
      const left = prepared.parsed[a];
      const right = prepared.parsed[b];
      const strengthA = links.strength[linkIndex(index, a, size)] ?? 0;
      const strengthB = links.strength[linkIndex(index, b, size)] ?? 0;
      return (
        strengthB - strengthA ||
        (right?.anchorCoverage ?? 0) - (left?.anchorCoverage ?? 0) ||
        (right?.baseScore ?? 0) - (left?.baseScore ?? 0) ||
        compareIds(left?.id ?? "", right?.id ?? "")
      );
    });
  }

  const anchors = prepared.parsed
    .filter((entry) => entry.isAnchor)
    .map((entry) => entry.index)
    .sort((a, b) => {
      const left = prepared.parsed[a];
      const right = prepared.parsed[b];
      return (
        (right?.anchorCoverage ?? 0) - (left?.anchorCoverage ?? 0) ||
        (right?.baseScore ?? 0) - (left?.baseScore ?? 0) ||
        compareIds(left?.id ?? "", right?.id ?? "")
      );
    });

  const chainsByKey = new Map<string, ComplementaryChain>();
  let explored = 0;

  const recordChain = (nodeIndices: number[]): void => {
    if (nodeIndices.length < 2) return;
    const forward = nodeIndices.map(
      (index) => prepared.parsed[index]?.id ?? String(index),
    );
    const backward = [...forward].reverse();
    const canonicalIndices =
      compareNodeTuples(forward, backward) <= 0
        ? nodeIndices
        : [...nodeIndices].reverse();
    const chain = evaluateChain(
      canonicalIndices,
      prepared as PreparedPool<ChainRerankCandidate>,
      links,
      config,
    );
    const key = chain.nodes.join("\u0000");
    const existing = chainsByKey.get(key);
    if (
      existing === undefined ||
      chain.score > existing.score + EPSILON ||
      (Math.abs(chain.score - existing.score) <= EPSILON &&
        compareNodeTuples(chain.nodes, existing.nodes) < 0)
    ) {
      chainsByKey.set(key, chain);
    }
  };

  const explore = (
    path: number[],
    visited: Set<number>,
  ): void => {
    if (path.length >= config.maxDepth || explored >= config.maxExploredPaths) {
      return;
    }
    const last = path[path.length - 1] as number;
    const candidates = neighbors[last] ?? [];
    const cap = Math.min(candidates.length, config.maxNeighborsPerNode);
    for (let offset = 0; offset < cap; offset += 1) {
      if (explored >= config.maxExploredPaths) return;
      const next = candidates[offset] as number;
      if (visited.has(next)) continue;
      explored += 1;
      const nextPath = [...path, next];
      const entry = prepared.parsed[next];
      if (entry?.isAnchor === true && nextPath.length >= 2) {
        recordChain(nextPath);
      }
      if (nextPath.length < config.maxDepth) {
        const nextVisited = new Set(visited);
        nextVisited.add(next);
        explore(nextPath, nextVisited);
      }
    }
  };

  for (const anchor of anchors) {
    if (explored >= config.maxExploredPaths) break;
    explore([anchor], new Set<number>([anchor]));
  }

  const allChains = [...chainsByKey.values()].sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-12) return diff;
    if (a.depth !== b.depth) return b.depth - a.depth;
    return compareNodeTuples(a.nodes, b.nodes);
  });
  const chains = allChains.slice(0, config.maxChains);

  const boostByCandidateId = new Map<string, number>();
  const bridgeBoost = new Map<string, number>();
  for (const chain of chains) {
    for (let position = 0; position < chain.nodes.length; position += 1) {
      const id = chain.nodes[position] as string;
      const previous = boostByCandidateId.get(id);
      if (previous === undefined || chain.score > previous) {
        boostByCandidateId.set(id, chain.score);
      }
      if (position >= 2) {
        const bridgePrevious = bridgeBoost.get(id);
        if (bridgePrevious === undefined || chain.score > bridgePrevious) {
          bridgeBoost.set(id, chain.score);
        }
      }
    }
  }
  const candidateIds = [...boostByCandidateId.entries()]
    .sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0]))
    .map(([id]) => id);
  const bridgeCandidateIds = [...bridgeBoost.entries()]
    .sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0]))
    .map(([id]) => id);

  return {
    chains,
    boostByCandidateId,
    candidateIds,
    bridgeCandidateIds,
    hubSuppressedKeys,
    maxDepth: config.maxDepth,
    poolSize: size,
    requiredFacets: [...prepared.requiredFacets],
  };
}

/**
 * Discovers bounded 2–4 passage complementary chains over the top candidate
 * pool.
 *
 * Both endpoints must be query anchors; every consecutive hop needs a verified
 * shared bridge key above `minLinkStrength`; hub keys are dropped; chains are
 * simple paths deduplicated under reversal and sorted deterministically.
 * Accepts either `(input)` with `candidates` or `(candidates, options)`.
 */
export function discoverComplementaryChains<T extends ChainRerankCandidate>(
  input: ComplementaryDiscoverInput<T>,
): ComplementaryChainResult;
export function discoverComplementaryChains<T extends ChainRerankCandidate>(
  candidates: readonly T[],
  options?: ComplementaryRerankOptions | string,
): ComplementaryChainResult;
export function discoverComplementaryChains<T extends ChainRerankCandidate>(
  inputOrCandidates: ComplementaryDiscoverInput<T> | readonly T[],
  maybeOptions?: ComplementaryRerankOptions | string,
): ComplementaryChainResult {
  const positional = Array.isArray(inputOrCandidates);
  const candidates = positional
    ? (inputOrCandidates as readonly T[])
    : ((inputOrCandidates as ComplementaryDiscoverInput<T>).candidates ?? []);
  const options = positional
    ? typeof maybeOptions === "string"
      ? { query: maybeOptions }
      : (maybeOptions ?? {})
    : (inputOrCandidates as ComplementaryDiscoverInput<T>);
  const config = sanitizeOptions(options);
  const prepared = preparePool(candidates, config, config.poolSize);
  return discoverFromPrepared(prepared, config);
}

// ---------------------------------------------------------------------------
// Submodular facet-gain selection
// ---------------------------------------------------------------------------

const FACET_WEIGHT_DEFAULT = 0.45;
const RELEVANCE_WEIGHT_DEFAULT = 0.12;
const CHAIN_WEIGHT_DEFAULT = 1.65;
const ANCHOR_WEIGHT_DEFAULT = 0.08;
const REDUNDANCY_WEIGHT_DEFAULT = 0.55;

function resolveWeight(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function normalizeChainInput(
  chains: readonly ComplementaryChain[] | ComplementaryChainResult,
): { list: ComplementaryChain[]; source: ComplementaryChainResult | undefined } {
  if (Array.isArray(chains)) {
    return { list: chains as ComplementaryChain[], source: undefined };
  }
  const result = chains as ComplementaryChainResult;
  return { list: [...(result.chains ?? [])], source: result };
}

function tokenSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  if (intersection === 0) return 0;
  const union = left.size + right.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  const dice = (2 * intersection) / (left.size + right.size);
  const containment = intersection / Math.min(left.size, right.size);
  return Math.max(jaccard, dice, containment * 0.85);
}

function buildSimilarityMatrix(
  prepared: PreparedPool<ChainRerankCandidate>,
  candidates: readonly ChainRerankCandidate[],
): Float64Array {
  const size = prepared.parsed.length;
  const matrix = new Float64Array(size * size);
  const factKeys = candidates.map((candidate) => candidateFactKey(candidate));
  for (let left = 0; left < size; left += 1) {
    matrix[left * size + left] = 1;
    const a = prepared.parsed[left];
    if (a === undefined) continue;
    for (let right = left + 1; right < size; right += 1) {
      const b = prepared.parsed[right];
      if (b === undefined) continue;
      let similarity = 0;
      if (
        a.normalizedSnippet.length > 0 &&
        a.normalizedSnippet === b.normalizedSnippet
      ) {
        similarity = 1;
      } else if (factKeys[left] !== "" && factKeys[left] === factKeys[right]) {
        similarity = Math.max(0.6, tokenSimilarity(a.tokens, b.tokens));
      } else {
        similarity = tokenSimilarity(a.tokens, b.tokens);
      }
      matrix[left * size + right] = similarity;
      matrix[right * size + left] = similarity;
    }
  }
  return matrix;
}

function redundancyPenaltyFor(
  candidateIndex: number,
  selectedIndices: readonly number[],
  prepared: PreparedPool<ChainRerankCandidate>,
  similarity: Float64Array,
  factKeys: readonly string[],
): number {
  const size = prepared.parsed.length;
  const candidate = prepared.parsed[candidateIndex];
  if (candidate === undefined) return 0;
  let worst = 0;
  for (const selectedIndex of selectedIndices) {
    if (selectedIndex === candidateIndex) continue;
    const other = prepared.parsed[selectedIndex];
    if (other === undefined) continue;
    const sim = similarity[candidateIndex * size + selectedIndex] ?? 0;
    const sameFact =
      factKeys[candidateIndex] !== "" &&
      factKeys[candidateIndex] === factKeys[selectedIndex];
    const sameDoc = candidate.docKey === other.docKey;
    let addsFacet = false;
    for (const facet of candidate.coveredFacets) {
      if (!other.coveredFacets.has(facet)) {
        addsFacet = true;
        break;
      }
    }
    const hasFacetInfo =
      candidate.coveredFacets.size > 0 || other.coveredFacets.size > 0;
    const facetsRedundant = hasFacetInfo && !addsFacet;
    let penalty = 0;
    if (sameFact) {
      penalty = 0.45 + 0.4 * Math.max(sim, 0.25);
    } else if (sameDoc) {
      penalty = sim >= 0.55 ? 0.35 + 0.45 * sim : 0.12 * sim;
      if (facetsRedundant) penalty = Math.max(penalty, 0.35 + 0.25 * sim);
    } else if (sim >= 0.8) {
      penalty = 0.45 * sim;
      if (facetsRedundant) penalty = Math.max(penalty, 0.22 + 0.2 * sim);
    } else if (sim >= 0.65) {
      penalty = 0.25 * sim;
    } else if (facetsRedundant && sim >= 0.55) {
      penalty = 0.15 * sim;
    }
    if (penalty > worst) worst = penalty;
  }
  return worst;
}

/**
 * Greedily selects top-`k` complementary passages by submodular marginal
 * facet gain + chain completion − near-duplicate penalty. Slot #1 is pinned
 * to the strongest direct single-hop match by default.
 */
export function selectComplementaryTopK<T extends ChainRerankCandidate>(
  input: SelectComplementaryTopKInput<T>,
): ComplementarySelectionResult<T>;
export function selectComplementaryTopK<T extends ChainRerankCandidate>(
  candidates: readonly T[],
  options?: SelectComplementaryTopKOptions | string,
  k?: number,
): ComplementarySelectionResult<T>;
export function selectComplementaryTopK<T extends ChainRerankCandidate>(
  inputOrCandidates:
    | SelectComplementaryTopKInput<T>
    | readonly T[],
  maybeOptions?: SelectComplementaryTopKOptions | string,
  maybeK?: number,
): ComplementarySelectionResult<T> {
  const positional = Array.isArray(inputOrCandidates);
  const baseOptions = positional
    ? typeof maybeOptions === "string"
      ? ({ query: maybeOptions } as SelectComplementaryTopKOptions)
      : (maybeOptions ?? {})
    : (inputOrCandidates as SelectComplementaryTopKInput<T>);
  const options =
    positional && typeof maybeK === "number" && Number.isFinite(maybeK)
      ? { ...baseOptions, k: maybeK }
      : baseOptions;
  const candidates = positional
    ? (inputOrCandidates as readonly T[])
    : ((inputOrCandidates as SelectComplementaryTopKInput<T>).candidates ?? []);

  const config = sanitizeOptions(options);
  const kRaw = options.k ?? options.topK ?? options.slots ?? P59_DEFAULT_TOP_K;
  const k = nonNegativeIntOr(kRaw, P59_DEFAULT_TOP_K);
  const limit = Math.max(k, config.poolSize);
  const prepared = preparePool(candidates, config, limit);

  let chains: ComplementaryChain[];
  let chainResult: ComplementaryChainResult;
  if (options.chains !== undefined) {
    const normalized = normalizeChainInput(options.chains);
    chains = normalized.list;
    chainResult =
      normalized.source ?? {
        chains,
        boostByCandidateId: new Map(),
        candidateIds: [],
        bridgeCandidateIds: [],
        hubSuppressedKeys: [],
        maxDepth: config.maxDepth,
        poolSize: prepared.pool.length,
        requiredFacets: [...prepared.requiredFacets],
      };
    if (normalized.source === undefined) {
      const boost = new Map<string, number>();
      for (const chain of chains) {
        for (const id of chain.nodes) {
          const previous = boost.get(id);
          if (previous === undefined || chain.score > previous) {
            boost.set(id, chain.score);
          }
        }
      }
      chainResult = { ...chainResult, boostByCandidateId: boost };
    }
  } else {
    chainResult = discoverFromPrepared(prepared, config);
    chains = chainResult.chains;
    if (config.closureAnchorDocIds.size > 0 && options.closureGraph !== undefined) {
      const rare = extractCaseInsensitiveRareKeys(options.query ?? "", options.closureGraph);
      const anchorIds = [...new Set(rare.anchors.flatMap((anchor) => [...anchor.docIds]))].filter((id) =>
        prepared.parsed.some((entry) => entry.id === id),
      );
      if (anchorIds.length > 0) {
        const meet = findBidirectionalBottleneckPaths({
          query: options.query ?? "",
          graph: options.closureGraph,
          anchorAIds: anchorIds.slice(0, 6),
          maxPaths: 16,
          maxSeedsPerSide: 4,
          maxNeighborsPerNode: 8,
          maxFrontierStates: 256,
          budgetMs: 25,
          now: () => 0,
        });
        const known = new Set(chains.map((chain) => chain.nodes.join("\u0000")));
        for (const path of meet.paths) {
          const present = path.nodes.filter((id) => prepared.parsed.some((entry) => entry.id === id));
          if (present.length < 2) continue;
          const key = present.join("\u0000");
          if (known.has(key)) continue;
          known.add(key);
          const strength = path.bottleneckEdgeWeight;
          chains.push({
            id: present.join("->"),
            nodes: present,
            depth: present.length,
            score: clamp01(path.score * 2.5),
            linkStrengths: path.edgeWeights.slice(0, present.length - 1),
            linkKeys: path.bridgeKeys.slice(0, present.length - 1).map((keys) => [...keys]),
            anchorCoverageStart: 0.5,
            anchorCoverageEnd: 0.5,
            endpointAnchorCoverage: 0.5,
            facetCoverage: path.pathFacetCoverage,
            coveredFacets: [...path.coveredFacets],
            weakestLink: strength,
            nodeRelevance: 0.5,
            hubDamping: 1,
            verifiedLinkRatio: 1,
            hiddenNodeCount: path.zeroQueryInteriorHops ? path.interiorHopIds.length : 0,
          });
        }
        chains.sort((left, right) => right.score - left.score || compareNodeTuples(left.nodes, right.nodes));
        chains = chains.slice(0, config.maxChains);
      }
    }
  }

  const size = prepared.pool.length;
  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const coveredFacets = new Set<string>();
  const scores = new Map<string, number>();
  const chainBonusById = new Map<string, number>();

  if (size === 0 || k === 0) {
    const requiredSorted = [...prepared.requiredFacets].sort(compareIds);
    return {
      selected: [],
      dropped: [],
      order: [],
      rankedIds: [],
      selectedIds: [],
      ids: [],
      scores,
      chainBonusById,
      coveredFacets: [],
      missingFacets: requiredSorted,
      coverageFraction: 0,
      slotOneId: undefined,
      chains,
      chainResult,
    };
  }

  const idToIndex = new Map<string, number>();
  for (const parsed of prepared.parsed) idToIndex.set(parsed.id, parsed.index);

  const factKeys = prepared.pool.map((candidate) => candidateFactKey(candidate));
  const similarity = buildSimilarityMatrix(
    prepared as PreparedPool<ChainRerankCandidate>,
    prepared.pool as readonly ChainRerankCandidate[],
  );

  interface ChainMembership {
    chain: ComplementaryChain;
    pos: number;
    nodeIndices: Array<number | undefined>;
  }
  const memberships: ChainMembership[][] = Array.from(
    { length: size },
    () => [],
  );
  for (const chain of chains) {
    const nodeIndices = chain.nodes.map((id) => idToIndex.get(id));
    const present = nodeIndices.filter((entry) => entry !== undefined).length;
    if (present < 2) continue;
    for (let pos = 0; pos < nodeIndices.length; pos += 1) {
      const index = nodeIndices[pos];
      if (index === undefined) continue;
      memberships[index]?.push({ chain, pos, nodeIndices });
    }
  }

  const chainBonusWith = (
    candidateIndex: number,
    assumedSelected: ReadonlySet<number>,
  ): number => {
    let best = 0;
    for (const membership of memberships[candidateIndex] ?? []) {
      let selectedInChain = 0;
      let adjacent = false;
      for (let pos = 0; pos < membership.nodeIndices.length; pos += 1) {
        const other = membership.nodeIndices[pos];
        if (other === undefined || other === candidateIndex) continue;
        if (!assumedSelected.has(other)) continue;
        selectedInChain += 1;
        if (Math.abs(pos - membership.pos) === 1) adjacent = true;
      }
      if (selectedInChain === 0) continue;
      const total = membership.nodeIndices.length;
      const progress = (selectedInChain + 1) / total;
      let factor = adjacent ? 0.55 + 0.3 * progress : 0.25 * progress;
      if (selectedInChain + 1 === total) factor = Math.max(factor, 0.95);
      const bonus = membership.chain.score * factor;
      if (bonus > best) best = bonus;
    }
    if (best === 0) {
      // Chain-seed prior: before any partner is selected, a passage that sits
      // on a verified rare-bridge chain still deserves exploration; endpoints
      // carry more of the chain's anchor evidence than internal hop bridges.
      for (const membership of memberships[candidateIndex] ?? []) {
        const total = membership.nodeIndices.length;
        const endpoint =
          membership.pos === 0 || membership.pos === total - 1;
        const prior = endpoint ? 0.24 : 0.14;
        const bonus = membership.chain.score * prior;
        if (bonus > best) best = bonus;
      }
    }
    return best;
  };
  const chainBonusFor = (candidateIndex: number): number =>
    chainBonusWith(candidateIndex, selectedSet);

  const facetWeight = resolveWeight(options.facetWeight, FACET_WEIGHT_DEFAULT);
  const relevanceWeight = resolveWeight(
    options.relevanceWeight,
    RELEVANCE_WEIGHT_DEFAULT,
  );
  const chainWeight = resolveWeight(options.chainWeight, CHAIN_WEIGHT_DEFAULT);
  const anchorWeight = resolveWeight(options.anchorWeight, ANCHOR_WEIGHT_DEFAULT);
  const redundancyWeight = resolveWeight(
    options.redundancyWeight,
    REDUNDANCY_WEIGHT_DEFAULT,
  );
  const requiredCount = prepared.requiredFacets.length;

  const facetGainFor = (candidateIndex: number): number => {
    if (requiredCount === 0) return 0;
    const entry = prepared.parsed[candidateIndex];
    if (entry === undefined) return 0;
    let newlyCovered = 0;
    let newlyCoveredWeight = 0;
    for (const facet of entry.coveredFacets) {
      if (!coveredFacets.has(facet)) {
        newlyCovered += 1;
        newlyCoveredWeight += prepared.facetWeights.get(facet) ?? 0;
      }
    }
    if (prepared.facetWeightTotal > 0) {
      return newlyCoveredWeight / prepared.facetWeightTotal;
    }
    return newlyCovered / requiredCount;
  };

  const objectiveFor = (candidateIndex: number): { score: number; chainBonus: number } => {
    const entry = prepared.parsed[candidateIndex];
    if (entry === undefined) return { score: 0, chainBonus: 0 };
    const facetGain = facetGainFor(candidateIndex);
    const chainBonus = chainBonusFor(candidateIndex);
    const penalty = redundancyPenaltyFor(
      candidateIndex,
      selectedIndices,
      prepared as PreparedPool<ChainRerankCandidate>,
      similarity,
      factKeys,
    );
    const score =
      facetWeight * facetGain +
      relevanceWeight * entry.baseScore +
      chainWeight * chainBonus +
      anchorWeight * entry.anchorCoverage -
      redundancyWeight * penalty;
    return { score, chainBonus };
  };

  const selectIndex = (candidateIndex: number): void => {
    if (selectedSet.has(candidateIndex)) return;
    selectedIndices.push(candidateIndex);
    selectedSet.add(candidateIndex);
    const entry = prepared.parsed[candidateIndex];
    if (entry !== undefined) {
      for (const facet of entry.coveredFacets) coveredFacets.add(facet);
    }
  };

  const preserveTopOne = options.preserveTopOne !== false;
  let slotOneIndex = -1;
  if (preserveTopOne) {
    if (typeof options.slotOneId === "string" && options.slotOneId.trim().length > 0) {
      slotOneIndex = idToIndex.get(options.slotOneId.trim()) ?? -1;
    }
    if (slotOneIndex === -1) {
      let best = -1;
      let bestDirect = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < size; index += 1) {
        const entry = prepared.parsed[index];
        if (entry === undefined) continue;
        const direct = entry.baseScore + 0.15 * entry.anchorCoverage;
        if (
          best === -1 ||
          direct > bestDirect + EPSILON ||
          (Math.abs(direct - bestDirect) <= EPSILON &&
            (entry.baseScore > (prepared.parsed[best]?.baseScore ?? 0) + EPSILON ||
              (Math.abs(entry.baseScore - (prepared.parsed[best]?.baseScore ?? 0)) <= EPSILON &&
                compareIds(entry.id, prepared.parsed[best]?.id ?? "") < 0)))
        ) {
          best = index;
          bestDirect = direct;
        }
      }
      slotOneIndex = best;
    }
    if (slotOneIndex !== -1 && selectedIndices.length < k) {
      const chosen = objectiveFor(slotOneIndex);
      scores.set(prepared.parsed[slotOneIndex]?.id ?? "", chosen.score);
      chainBonusById.set(
        prepared.parsed[slotOneIndex]?.id ?? "",
        chosen.chainBonus,
      );
      selectIndex(slotOneIndex);
    }
  }

  if (Array.isArray(options.pinIds)) {
    for (const rawPin of options.pinIds) {
      if (selectedIndices.length >= Math.min(k, size)) break;
      const pinId = typeof rawPin === "string" ? rawPin.trim() : "";
      if (pinId.length === 0) continue;
      const pinIndex = idToIndex.get(pinId);
      if (pinIndex === undefined || selectedSet.has(pinIndex)) continue;
      const chosen = objectiveFor(pinIndex);
      const entry = prepared.parsed[pinIndex];
      scores.set(entry?.id ?? "", chosen.score);
      chainBonusById.set(entry?.id ?? "", chosen.chainBonus);
      selectIndex(pinIndex);
    }
  }

  while (selectedIndices.length < Math.min(k, size)) {
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestBonus = 0;
    for (let index = 0; index < size; index += 1) {
      if (selectedSet.has(index)) continue;
      const { score, chainBonus } = objectiveFor(index);
      if (bestIndex === -1 || score > bestScore + EPSILON) {
        bestIndex = index;
        bestScore = score;
        bestBonus = chainBonus;
        continue;
      }
      if (Math.abs(score - bestScore) <= EPSILON) {
        const entry = prepared.parsed[index];
        const current = prepared.parsed[bestIndex];
        const leftBase = entry?.baseScore ?? 0;
        const rightBase = current?.baseScore ?? 0;
        if (
          leftBase > rightBase + EPSILON ||
          (Math.abs(leftBase - rightBase) <= EPSILON &&
            compareIds(entry?.id ?? "", current?.id ?? "") < 0)
        ) {
          bestIndex = index;
          bestScore = score;
          bestBonus = chainBonus;
        }
      }
    }
    if (bestIndex === -1) break;
    const entry = prepared.parsed[bestIndex];
    scores.set(entry?.id ?? "", bestScore);
    chainBonusById.set(entry?.id ?? "", bestBonus);
    selectIndex(bestIndex);
  }

  const selectedSetIndices = [...selectedIndices];
  const remainingIndices: number[] = [];
  for (let index = 0; index < size; index += 1) {
    if (!selectedSet.has(index)) remainingIndices.push(index);
  }
  remainingIndices.sort((a, b) => {
    const left = prepared.parsed[a];
    const right = prepared.parsed[b];
    return (
      (right?.baseScore ?? 0) - (left?.baseScore ?? 0) ||
      compareIds(left?.id ?? "", right?.id ?? "")
    );
  });
  for (const index of remainingIndices) {
    const entry = prepared.parsed[index];
    if (entry === undefined) continue;
    const chainBonus = chainBonusFor(index);
    const penalty = redundancyPenaltyFor(
      index,
      selectedSetIndices,
      prepared as PreparedPool<ChainRerankCandidate>,
      similarity,
      factKeys,
    );
    const score =
      facetWeight * facetGainFor(index) +
      relevanceWeight * entry.baseScore +
      chainWeight * chainBonus +
      anchorWeight * entry.anchorCoverage -
      redundancyWeight * penalty;
    scores.set(entry.id, score);
    chainBonusById.set(entry.id, chainBonus);
  }

  const selected = selectedIndices
    .map((index) => prepared.pool[index])
    .filter((candidate): candidate is T => candidate !== undefined);
  const dropped = remainingIndices
    .map((index) => prepared.pool[index])
    .filter((candidate): candidate is T => candidate !== undefined);
  const order = [...selected, ...dropped];
  const selectedIds = selected.map((candidate) => String(candidate.id).trim());
  const requiredSorted = [...prepared.requiredFacets].sort(compareIds);
  const coveredSorted = requiredSorted.filter((facet) => coveredFacets.has(facet));
  const missingFacets = requiredSorted.filter((facet) => !coveredFacets.has(facet));
  const coverageFraction =
    requiredCount === 0 ? 0 : coveredSorted.length / requiredCount;

  return {
    selected,
    dropped,
    order,
    rankedIds: order.map((candidate) => String(candidate.id).trim()),
    selectedIds,
    ids: selectedIds,
    scores,
    chainBonusById,
    coveredFacets: coveredSorted,
    missingFacets,
    coverageFraction,
    slotOneId:
      slotOneIndex === -1
        ? undefined
        : prepared.parsed[slotOneIndex]?.id,
    chains,
    chainResult,
  };
}
