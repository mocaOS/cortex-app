/**
 * Case-insensitive rare-key anchors, bounded one-hop CLOSE closure,
 * bidirectional MEET bottleneck paths and set-complete chain-window selection.
 *
 * Pure, deterministic and rebuild invariant: every document, key, edge, path
 * and tie is ordered by code-unit comparison; no clock, randomness, I/O,
 * environment variable or input-order state participates in the result.
 */

import { extractJoinKeys } from "./join-keys.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Hub-cap floor/ceiling/fraction mirror the passage bridge graph ceiling. */
export const P67_HUB_CAP_FLOOR = 8;
export const P67_HUB_CAP_CEILING = 40;
export const P67_HUB_DOC_FRACTION = 0.13;
/** Deterministic wall-clock budget for CLOSE (and bounded MEET) walks. */
export const P67_DEFAULT_CLOSURE_BUDGET_MS = 25;
export const P67_DEFAULT_CLOSURE_MAX_STEPS = 4096;
export const P67_DEFAULT_MEET_BUDGET_MS = 25;
export const P67_DEFAULT_MEET_MAX_STEPS = 8192;
export const P67_DEFAULT_MAX_PATH_DEPTH = 4;
export const P67_DEFAULT_MIN_PATH_DEPTH = 2;
export const P67_DEFAULT_MAX_PATHS = 16;
export const P67_DEFAULT_INTERIOR_HOP_SLOTS = 4;
/** Non-zero chain weight used for facet-rich, bridge-needing selection. */
export const P67_DEFAULT_CHAIN_WEIGHT_FACET_RICH = 1.45;
export const P67_DEFAULT_WINDOW_SIZE = 5;
export const P67_DEFAULT_HUB_DAMPING_BASE = 2;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ClosureKeyKind = "path" | "version" | "identifier" | "compound" | "term";

export interface ClosureKeyInfo {
  kind: ClosureKeyKind;
  /** Deterministic extraction weight in (0, 1]. */
  weight: number;
}

/** One passage accepted by the closure/meet graph functions. */
export interface ClosurePassage {
  id: string;
  text?: string;
  snippet?: string;
  content?: string;
  passage?: string;
  body?: string;
  baseScore?: number;
  score?: number;
  relevance?: number;
  docId?: string;
  documentId?: string;
  sourceKey?: string;
  facets?: readonly string[];
  entities?: readonly string[];
  identifiers?: readonly string[];
  joinKeys?: readonly string[];
}

/** Optional explicit typed relation between two passages. */
export interface ClosureTypedEdge {
  from: string;
  to: string;
  predicate?: string;
  weight?: number;
  key?: string;
  df?: number;
}

export interface ClosureGraphDoc {
  id: string;
  docKey: string;
  keys: Map<string, ClosureKeyInfo>;
  tokens: Set<string>;
  tokenStems: Set<string>;
  /** Space-padded lowercase word sequence used for phrase facet matching. */
  normalizedText: string;
  facetLabels: Set<string>;
  baseScore: number;
}

export interface ClosureKeyMeta extends ClosureKeyInfo {
  df: number;
  idf: number;
  damping: number;
  docIds: readonly string[];
}

export interface ClosureGraphEdge {
  neighborId: string;
  weight: number;
  damping: number;
  df: number;
  keys: readonly string[];
  kind: "key" | "typed" | "mixed";
}

export interface ClosureGraphIndex {
  docs: ReadonlyMap<string, ClosureGraphDoc>;
  docIds: readonly string[];
  keyDocs: ReadonlyMap<string, readonly string[]>;
  keyMeta: ReadonlyMap<string, ClosureKeyMeta>;
  adjacency: ReadonlyMap<string, readonly ClosureGraphEdge[]>;
  typedEdges: readonly ClosureTypedEdge[];
  hubCap: number;
  corpusSize: number;
  suppressedHubKeys: readonly string[];
}

export interface CaseInsensitiveRareKeyOptions {
  hubCap?: number;
  maxAnchors?: number;
  minScore?: number;
  maxKeysPerDoc?: number;
  typedEdges?: readonly ClosureTypedEdge[];
}

export interface CaseInsensitiveRareKeyInput
  extends CaseInsensitiveRareKeyOptions {
  query: string;
  graph?: ClosureGraphIndex;
  passages?: readonly ClosurePassage[];
}

export interface RareKeyAnchor {
  /** Lowercased canonical key; case of the query surface is irrelevant. */
  key: string;
  kind: ClosureKeyKind;
  df: number;
  idf: number;
  /** Hub damping `1 / log2(2 + df)`. */
  damping: number;
  /** Rareness * extraction weight; higher is a stronger anchor. */
  score: number;
  docIds: readonly string[];
}

export interface SuppressedHubKey {
  key: string;
  df: number;
  kind: ClosureKeyKind;
}

export interface CaseInsensitiveRareKeyResult {
  anchors: RareKeyAnchor[];
  suppressedHubs: SuppressedHubKey[];
  hubCap: number;
  corpusSize: number;
  queryCandidateCount: number;
}

export interface ClosureCandidate {
  id: string;
  /** 0 for direct seeds, 1 for one-hop closure expansions. */
  hop: 0 | 1;
  source: "seed" | "closure";
  parentIds: string[];
  baseScore: number;
  score: number;
  edgeWeight: number;
  damping: number;
  df: number;
  bridgeKeys: string[];
  coveredFacets: string[];
  newFacets: string[];
  newFacetCoverage: number;
  bridgeConnectivity: number;
}

export interface ExpandLocalClosureOptions {
  requiredFacets?: readonly string[];
  seedIds?: readonly string[];
  hubCap?: number;
  maxSeeds?: number;
  maxNeighborsPerSeed?: number;
  maxCandidates?: number;
  minEdgeWeight?: number;
  typedEdges?: readonly ClosureTypedEdge[];
  budgetMs?: number;
  maxSteps?: number;
  now?: () => number;
}

export interface LocalClosureInput extends ExpandLocalClosureOptions {
  query: string;
  graph?: ClosureGraphIndex;
  passages?: readonly ClosurePassage[];
}

export interface LocalClosureResult {
  query: string;
  requiredFacets: string[];
  seeds: ClosureCandidate[];
  expanded: ClosureCandidate[];
  candidates: ClosureCandidate[];
  coveredFacets: string[];
  missingFacets: string[];
  hubCap: number;
  suppressedHubKeys: string[];
  steps: number;
  budgetMs: number;
  deadlineHit: boolean;
}

export interface InteriorHopSlot {
  id: string;
  bestScore: number;
  zeroQueryCoverage: boolean;
  pathIds: string[];
}

export interface BottleneckPath {
  id: string;
  /** Passage ids from anchor-A seed to anchor-B/target seed. */
  nodes: string[];
  /** Number of consecutive edges (`nodes.length - 1`). */
  hops: number;
  /** Number of passages (`nodes.length`, 2..4). */
  depth: number;
  score: number;
  bottleneckEdgeWeight: number;
  pathFacetCoverage: number;
  coveredFacets: string[];
  edgeWeights: number[];
  bridgeKeys: string[][];
  edgeDfs: number[];
  interiorHopIds: string[];
  interiorQueryCoverage: number;
  zeroQueryInteriorHops: boolean;
}

export interface BidirectionalPathOptions {
  requiredFacets?: readonly string[];
  anchorAIds?: readonly string[];
  anchorBIds?: readonly string[];
  hubCap?: number;
  maxHops?: number;
  minHops?: number;
  maxPaths?: number;
  maxSeedsPerSide?: number;
  maxNeighborsPerNode?: number;
  maxFrontierStates?: number;
  minEdgeWeight?: number;
  /** Maximum protected interior-hop bridge ids surfaced in `interiorHopSlots`. */
  interiorHopSlots?: number;
  typedEdges?: readonly ClosureTypedEdge[];
  budgetMs?: number;
  maxSteps?: number;
  now?: () => number;
}

export interface BidirectionalPathInput extends BidirectionalPathOptions {
  query: string;
  graph?: ClosureGraphIndex;
  passages?: readonly ClosurePassage[];
}

export interface BidirectionalPathResult {
  query: string;
  requiredFacets: string[];
  targetFacets: string[];
  anchorASeeds: string[];
  anchorBSeeds: string[];
  paths: BottleneckPath[];
  /** Interior-hop bridge passage ids protected from eviction, best first. */
  interiorHopSlots: string[];
  interiorHopSlotDetails: InteriorHopSlot[];
  hubCap: number;
  suppressedHubKeys: string[];
  exploredForward: number;
  exploredBackward: number;
  steps: number;
  budgetMs: number;
  deadlineHit: boolean;
}

export interface ChainWindowCandidate {
  id: string;
  text?: string;
  snippet?: string;
  content?: string;
  passage?: string;
  body?: string;
  baseScore?: number;
  score?: number;
  relevance?: number;
  facets?: readonly string[];
}

export interface VerifiedChainLike {
  nodes?: readonly string[];
  ids?: readonly string[];
  score?: number;
  bottleneckEdgeWeight?: number;
  pathFacetCoverage?: number;
}

export interface NormalizedWindowChain {
  nodes: string[];
  score: number;
}

export interface SetCompleteChainWindowOptions {
  query?: string;
  requiredFacets?: readonly string[];
  chains?: readonly VerifiedChainLike[];
  /** Optional ordered interior-hop ids to protect from eviction. */
  interiorHopSlots?: readonly string[];
  k?: number;
  topK?: number;
  slots?: number;
  poolSize?: number;
  bridgeNeed?: number;
  facetWeight?: number;
  relevanceWeight?: number;
  chainWeight?: number;
  anchorWeight?: number;
  redundancyWeight?: number;
  preserveTopOne?: boolean;
  slotOneId?: string;
  matchStems?: boolean;
}

export interface SetCompleteChainWindowInput<T extends ChainWindowCandidate = ChainWindowCandidate>
  extends SetCompleteChainWindowOptions {
  candidates: readonly T[];
}

export interface SetCompleteChainWindowResult<T extends ChainWindowCandidate = ChainWindowCandidate> {
  selected: T[];
  dropped: T[];
  order: T[];
  selectedIds: string[];
  rankedIds: string[];
  scores: Map<string, number>;
  chainBonusById: Map<string, number>;
  coveredFacets: string[];
  missingFacets: string[];
  coverageFraction: number;
  slotOneId: string | undefined;
  topOneDisplaced: boolean;
  bridgeNeed: number;
  resolvedChainWeight: number;
  chainWeightApplied: boolean;
  protectedInteriorHopIds: string[];
  chains: NormalizedWindowChain[];
  requiredFacets: string[];
}

// ---------------------------------------------------------------------------
// Deterministic helpers and text/key extraction
// ---------------------------------------------------------------------------

const MAX_SCAN_CHARS = 24_000;
const MAX_KEYS_PER_DOC_DEFAULT = 140;
const MAX_KEY_LENGTH = 120;

const GENERIC_BRIDGE_WORDS: ReadonlySet<string> = new Set([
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
  "example",
  "examples",
  "case",
  "cases",
]);

const QUERY_FRAME_STOPWORDS: ReadonlySet<string> = new Set([
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "where",
  "when",
  "why",
  "how",
  "does",
  "did",
  "do",
  "is",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "these",
  "those",
  "into",
  "about",
  "under",
  "over",
  "after",
  "before",
  "during",
  "between",
]);

const PATH_KEY_PATTERN =
  /(?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_.@#?=&%-]+/gu;
const VERSION_KEY_PATTERN =
  /(?<![\p{L}\p{N}])v?\d+(?:\.\d+){1,3}(?:[-+][\p{L}\p{N}.-]+)?(?![\p{L}\p{N}])/giu;
const DOTTED_KEY_PATTERN =
  /(?<![\p{L}\p{N}_])(?!\d)[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}\p{N}_]+)+(?![\p{L}\p{N}_])/gu;
const SEPARATED_ID_PATTERN =
  /(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)+(?![\p{L}\p{N}])/gu;
const RAW_WORD_PATTERN = /[\p{L}\p{N}]+/gu;

function compareIds(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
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
  return number >= 0 ? Math.floor(number) : Math.floor(fallback) >= 0 ? Math.floor(fallback) : 0;
}

function normalizeLower(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

function normalizeFacetLabel(raw: unknown): string {
  return normalizeLower(raw).replace(/\s+/gu, " ").trim();
}

function textWords(raw: string): string[] {
  const prepared = raw
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2");
  const out: string[] = [];
  for (const match of prepared.matchAll(RAW_WORD_PATTERN)) {
    const word = match[0].toLowerCase();
    if (word.length > 0) out.push(word);
  }
  return out;
}

function trimSurfaceKey(raw: string): string {
  return normalizeLower(raw)
    .trim()
    .replace(/^['"`(\[]+/u, "")
    .replace(/['"`)\],.;:!?]+$/u, "")
    .replace(/\s+/gu, " ");
}

function hubDamping(df: number): number {
  const safe = Math.max(2, Math.floor(finiteOr(df, 2)));
  return 1 / Math.log2(P67_DEFAULT_HUB_DAMPING_BASE + safe);
}

function defaultHubCap(corpusSize: number): number {
  const total = Math.max(0, Math.floor(finiteOr(corpusSize, 0)));
  return Math.max(
    P67_HUB_CAP_FLOOR,
    Math.min(P67_HUB_CAP_CEILING, Math.ceil(P67_HUB_DOC_FRACTION * total)),
  );
}

function keyKindPriority(kind: ClosureKeyKind): number {
  switch (kind) {
    case "path":
      return 5;
    case "version":
      return 4;
    case "identifier":
      return 3;
    case "compound":
      return 2;
    case "term":
      return 1;
  }
}

function addKeyCandidate(
  map: Map<string, ClosureKeyInfo>,
  raw: string,
  kind: ClosureKeyKind,
  weight: number,
): void {
  const key = trimSurfaceKey(raw);
  if (key.length < 2 || key.length > MAX_KEY_LENGTH) return;
  if (kind === "term" || kind === "compound") {
    if (!/\p{L}/u.test(key) || isRetrievalStopword(key)) return;
  }
  const previous = map.get(key);
  if (
    previous === undefined ||
    weight > previous.weight + 1e-9 ||
    (Math.abs(weight - previous.weight) <= 1e-9 &&
      keyKindPriority(kind) > keyKindPriority(previous.kind))
  ) {
    map.set(key, { kind, weight });
  }
}

function scanStructuredKeys(raw: string, map: Map<string, ClosureKeyInfo>): void {
  const text = raw.length > MAX_SCAN_CHARS ? raw.slice(0, MAX_SCAN_CHARS) : raw;
  for (const match of text.matchAll(PATH_KEY_PATTERN)) {
    const key = trimSurfaceKey(match[0]);
    if (key.includes("/") && key.length >= 3) {
      addKeyCandidate(map, key, "path", 1.0);
    }
  }
  for (const match of text.matchAll(VERSION_KEY_PATTERN)) {
    addKeyCandidate(map, match[0], "version", 1.0);
  }
  for (const mention of extractJoinKeys(text)) {
    const familyWeight =
      mention.family === "date" || mention.family === "code"
        ? 1.0
        : mention.family === "identifier"
          ? 0.94
          : 0.88;
    addKeyCandidate(map, mention.normalized, "identifier", familyWeight);
  }
  for (const match of text.matchAll(DOTTED_KEY_PATTERN)) {
    addKeyCandidate(map, match[0], "identifier", 0.92);
  }
  for (const match of text.matchAll(SEPARATED_ID_PATTERN)) {
    addKeyCandidate(map, match[0], "identifier", 0.95);
  }
  for (const match of text.matchAll(RAW_WORD_PATTERN)) {
    const surface = match[0];
    const lower = surface.toLowerCase();
    if (lower.length < 2) continue;
    const hasLetter = /\p{L}/u.test(surface);
    const hasDigit = /\p{N}/u.test(surface);
    if (hasLetter && hasDigit) {
      addKeyCandidate(map, lower, "identifier", 0.9);
      continue;
    }
    if (/[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(surface)) {
      addKeyCandidate(map, lower, "identifier", 0.88);
    }
  }
}

/**
 * Extracts all case-insensitive candidate keys from one text: structured
 * paths/versions/identifiers plus lowercase terms and rare compound nouns.
 */
function extractTextKeys(raw: string): Map<string, ClosureKeyInfo> {
  const map = new Map<string, ClosureKeyInfo>();
  const text = raw.length > MAX_SCAN_CHARS ? raw.slice(0, MAX_SCAN_CHARS) : raw;
  scanStructuredKeys(text, map);
  const words = textWords(text);
  const content = words.map(
    (word) =>
      word.length >= 3 &&
      /\p{L}/u.test(word) &&
      !/^\p{N}+$/u.test(word) &&
      !isRetrievalStopword(word) &&
      !GENERIC_BRIDGE_WORDS.has(word),
  );
  for (let index = 0; index < words.length; index += 1) {
    if (content[index] !== true) continue;
    addKeyCandidate(map, words[index] as string, "term", 0.5);
  }
  for (let index = 0; index < words.length; index += 1) {
    for (let length = 2; length <= 3; length += 1) {
      if (index + length > words.length) continue;
      let allContent = true;
      for (let offset = 0; offset < length; offset += 1) {
        if (content[index + offset] !== true) {
          allContent = false;
          break;
        }
      }
      if (!allContent) continue;
      const phrase = words.slice(index, index + length).join(" ");
      if (phrase.length > 80) continue;
      addKeyCandidate(
        map,
        phrase,
        "compound",
        length === 2 ? 0.68 : 0.74,
      );
    }
  }
  return map;
}

function passageText(passage: {
  text?: string;
  snippet?: string;
  content?: string;
  passage?: string;
  body?: string;
}): string {
  const value =
    passage.text ??
    passage.snippet ??
    passage.content ??
    passage.passage ??
    passage.body ??
    "";
  return typeof value === "string" ? value : String(value ?? "");
}

function passageBaseScore(passage: {
  baseScore?: number;
  score?: number;
  relevance?: number;
}): number {
  return clamp01(
    finiteOr(passage.baseScore ?? passage.score ?? passage.relevance ?? 0, 0),
  );
}

function passageDocKey(passage: {
  id?: string;
  docId?: string;
  documentId?: string;
  sourceKey?: string;
}): string {
  const raw =
    passage.sourceKey ?? passage.documentId ?? passage.docId ?? passage.id ?? "";
  const key = String(raw).trim();
  return key.length > 0 ? key : String(passage.id ?? "").trim();
}

function normalizeStringList(value: unknown): string[] {
  if (typeof value === "string") {
    const normalized = normalizeFacetLabel(value);
    return normalized.length > 0 ? [normalized] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeFacetLabel(entry);
    if (normalized.length > 0) out.push(normalized);
  }
  return out;
}

function mergeExplicitKeys(
  keys: Map<string, ClosureKeyInfo>,
  rawValues: readonly string[] | undefined,
  kind: ClosureKeyKind,
  weight: number,
): void {
  if (!Array.isArray(rawValues)) return;
  for (const raw of rawValues) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    addKeyCandidate(keys, raw, kind, weight);
    for (const [key, info] of extractTextKeys(raw)) {
      addKeyCandidate(keys, key, info.kind, Math.max(info.weight, weight - 0.04));
    }
  }
}

function isClosureGraphIndex(value: unknown): value is ClosureGraphIndex {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.docs === "object" &&
    record.docs !== null &&
    typeof record.keyDocs === "object" &&
    record.keyDocs !== null &&
    typeof record.adjacency === "object" &&
    record.adjacency !== null &&
    typeof record.hubCap === "number"
  );
}

function buildGraphDocs(
  passages: readonly ClosurePassage[],
  maxKeysPerDoc: number,
): Map<string, ClosureGraphDoc> {
  interface Entry {
    passage: ClosurePassage;
    id: string;
    base: number;
    text: string;
  }
  const entries: Entry[] = [];
  for (const raw of passages ?? []) {
    if (raw === null || typeof raw !== "object") continue;
    const id = String(raw.id ?? "").trim();
    if (id.length === 0) continue;
    entries.push({
      passage: raw,
      id,
      base: passageBaseScore(raw),
      text: passageText(raw),
    });
  }
  entries.sort(
    (left, right) =>
      compareIds(left.id, right.id) ||
      right.base - left.base ||
      compareIds(left.text, right.text),
  );
  const docs = new Map<string, ClosureGraphDoc>();
  for (const entry of entries) {
    if (docs.has(entry.id)) continue;
    const text = entry.text;
    const keys = extractTextKeys(text);
    mergeExplicitKeys(keys, entry.passage.entities, "compound", 0.95);
    mergeExplicitKeys(keys, entry.passage.identifiers, "identifier", 0.98);
    mergeExplicitKeys(keys, entry.passage.joinKeys, "identifier", 0.98);
    const boundedKeys = new Map(
      [...keys.entries()]
        .sort(
          (left, right) =>
            right[1].weight - left[1].weight || compareIds(left[0], right[0]),
        )
        .slice(0, maxKeysPerDoc),
    );
    const tokens = new Set<string>();
    const tokenStems = new Set<string>();
    const wordList: string[] = [];
    const addWords = (raw: string): void => {
      for (const word of textWords(raw)) {
        wordList.push(word);
        tokens.add(word);
        if (word.length >= 2) {
          const stem = retrievalStem(word);
          if (stem.length > 0) tokenStems.add(stem);
        }
      }
    };
    addWords(text);
    for (const list of [
      entry.passage.entities,
      entry.passage.identifiers,
      entry.passage.joinKeys,
    ]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) if (typeof item === "string") addWords(item);
    }
    const facetLabels = new Set<string>();
    for (const label of normalizeStringList(entry.passage.facets)) {
      facetLabels.add(label);
    }
    docs.set(entry.id, {
      id: entry.id,
      docKey: passageDocKey(entry.passage) || entry.id,
      keys: boundedKeys,
      tokens,
      tokenStems,
      normalizedText: ` ${wordList.join(" ")} `,
      facetLabels,
      baseScore: entry.base,
    });
  }
  return docs;
}

/**
 * Builds the deterministic closure graph from passages and optional typed
 * edges. Documents are inserted in sorted id order; shared keys are kept only
 * when `2 <= df <= hubCap` and every edge is damped by `1 / log2(2 + df)`.
 */
export function buildClosureGraphIndex(
  passages: readonly ClosurePassage[],
  options: {
    typedEdges?: readonly ClosureTypedEdge[];
    hubCap?: number;
    maxKeysPerDoc?: number;
  } = {},
): ClosureGraphIndex {
  const maxKeysPerDoc = positiveIntOr(
    options.maxKeysPerDoc,
    MAX_KEYS_PER_DOC_DEFAULT,
  );
  const docs = buildGraphDocs(passages, maxKeysPerDoc);
  const docIds = [...docs.keys()].sort(compareIds);
  const corpusSize = docIds.length;
  const hubCap = positiveIntOr(options.hubCap, defaultHubCap(corpusSize));

  interface RawKeyStat {
    kind: ClosureKeyKind;
    weight: number;
    docIds: string[];
  }
  const rawStats = new Map<string, RawKeyStat>();
  for (const id of docIds) {
    const doc = docs.get(id);
    if (doc === undefined) continue;
    for (const [key, info] of doc.keys) {
      const stat = rawStats.get(key);
      if (stat === undefined) {
        rawStats.set(key, { kind: info.kind, weight: info.weight, docIds: [id] });
      } else {
        stat.docIds.push(id);
        if (
          info.weight > stat.weight + 1e-9 ||
          (Math.abs(info.weight - stat.weight) <= 1e-9 &&
            keyKindPriority(info.kind) > keyKindPriority(stat.kind))
        ) {
          stat.kind = info.kind;
          stat.weight = info.weight;
        }
      }
    }
  }
  const keyDocs = new Map<string, readonly string[]>();
  const keyMeta = new Map<string, ClosureKeyMeta>();
  const suppressedHubKeys: string[] = [];
  for (const key of [...rawStats.keys()].sort(compareIds)) {
    const stat = rawStats.get(key);
    if (stat === undefined) continue;
    const sortedDocIds = [...stat.docIds].sort(compareIds);
    const df = sortedDocIds.length;
    const idf = Math.log2((Math.max(0, corpusSize) + 2) / (df + 1)) + 0.25;
    keyDocs.set(key, sortedDocIds);
    keyMeta.set(key, {
      kind: stat.kind,
      weight: stat.weight,
      df,
      idf,
      damping: hubDamping(df),
      docIds: sortedDocIds,
    });
    if (df >= 2 && df > hubCap) suppressedHubKeys.push(key);
  }

  interface MutablePairEdge {
    left: string;
    right: string;
    bestWeight: number;
    bestDamping: number;
    bestDf: number;
    secondary: number;
    keys: Set<string>;
    kinds: Set<"key" | "typed">;
  }
  const pairEdges = new Map<string, MutablePairEdge>();
  const pairKeyOf = (left: string, right: string): string =>
    left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
  const mergePairEdge = (
    left: string,
    right: string,
    weight: number,
    damping: number,
    df: number,
    keys: readonly string[],
    kind: "key" | "typed",
  ): void => {
    if (left === right || !(weight > 0)) return;
    const leftDoc = docs.get(left);
    const rightDoc = docs.get(right);
    if (leftDoc === undefined || rightDoc === undefined) return;
    if (leftDoc.docKey === rightDoc.docKey) return;
    const canonicalLeft = left < right ? left : right;
    const canonicalRight = left < right ? right : left;
    const pairKey = pairKeyOf(canonicalLeft, canonicalRight);
    let pair = pairEdges.get(pairKey);
    if (pair === undefined) {
      pair = {
        left: canonicalLeft,
        right: canonicalRight,
        bestWeight: 0,
        bestDamping: 1,
        bestDf: df,
        secondary: 0,
        keys: new Set<string>(),
        kinds: new Set<"key" | "typed">(),
      };
      pairEdges.set(pairKey, pair);
    }
    if (weight > pair.bestWeight + 1e-12) {
      pair.secondary += pair.bestWeight;
      pair.bestWeight = weight;
      pair.bestDamping = damping;
      pair.bestDf = df;
    } else {
      pair.secondary += weight;
    }
    pair.kinds.add(kind);
    for (const label of keys) {
      if (label.length > 0 && pair.keys.size < 8) pair.keys.add(label);
    }
  };

  for (const key of [...keyMeta.keys()].sort(compareIds)) {
    const meta = keyMeta.get(key);
    if (meta === undefined) continue;
    if (meta.df < 2 || meta.df > hubCap) continue;
    const damping = hubDamping(meta.df);
    const phraseBoost = key.includes(" ") ? 1.12 : 1;
    const weight = clamp01(meta.weight * damping * phraseBoost);
    if (!(weight > 0)) continue;
    const list = meta.docIds;
    for (let left = 0; left < list.length; left += 1) {
      for (let right = left + 1; right < list.length; right += 1) {
        mergePairEdge(
          list[left] as string,
          list[right] as string,
          weight,
          damping,
          meta.df,
          [key],
          "key",
        );
      }
    }
  }

  const typedEdgesInput = Array.isArray(options.typedEdges)
    ? options.typedEdges
    : [];
  const typedEdges: ClosureTypedEdge[] = [];
  for (const raw of typedEdgesInput) {
    if (raw === null || typeof raw !== "object") continue;
    const from = String(raw.from ?? "").trim();
    const to = String(raw.to ?? "").trim();
    if (from.length === 0 || to.length === 0 || from === to) continue;
    if (!docs.has(from) || !docs.has(to)) continue;
    const predicate =
      typeof raw.predicate === "string" && raw.predicate.trim().length > 0
        ? raw.predicate.trim()
        : "related";
    const explicitWeight = clamp01(finiteOr(raw.weight, 0.85));
    const keyMetaForEdge =
      typeof raw.key === "string" ? keyMeta.get(trimSurfaceKey(raw.key)) : undefined;
    const df = positiveIntOr(
      raw.df,
      keyMetaForEdge?.df ?? 2,
    );
    if (df > hubCap) {
      const label =
        typeof raw.key === "string" && raw.key.trim().length > 0
          ? trimSurfaceKey(raw.key)
          : `typed:${predicate}`;
      if (!suppressedHubKeys.includes(label)) suppressedHubKeys.push(label);
      continue;
    }
    const damping = hubDamping(df);
    const effective = clamp01(explicitWeight * damping);
    if (!(effective > 0)) continue;
    const labels = [
      ...(typeof raw.key === "string" && raw.key.trim().length > 0
        ? [trimSurfaceKey(raw.key)]
        : []),
      `typed:${predicate}`,
    ];
    mergePairEdge(from, to, effective, damping, df, labels, "typed");
    typedEdges.push({ ...raw, from, to, predicate, weight: explicitWeight, df });
  }
  typedEdges.sort(
    (left, right) =>
      compareIds(String(left.from), String(right.from)) ||
      compareIds(String(left.to), String(right.to)) ||
      compareIds(String(left.predicate ?? ""), String(right.predicate ?? "")),
  );

  const adjacency = new Map<string, ClosureGraphEdge[]>();
  for (const id of docIds) adjacency.set(id, []);
  for (const pair of pairEdges.values()) {
    const effective = clamp01(
      pair.bestWeight + (pair.secondary > 0 ? 0.02 * Math.log2(1 + pair.secondary) : 0),
    );
    const keys = [...pair.keys].sort(compareIds);
    const kind: ClosureGraphEdge["kind"] =
      pair.kinds.size > 1 ? "mixed" : pair.kinds.has("typed") ? "typed" : "key";
    const leftList = adjacency.get(pair.left);
    const rightList = adjacency.get(pair.right);
    leftList?.push({
      neighborId: pair.right,
      weight: effective,
      damping: pair.bestDamping,
      df: pair.bestDf,
      keys,
      kind,
    });
    rightList?.push({
      neighborId: pair.left,
      weight: effective,
      damping: pair.bestDamping,
      df: pair.bestDf,
      keys,
      kind,
    });
  }
  for (const list of adjacency.values()) {
    list.sort(
      (left, right) =>
        right.weight - left.weight ||
        left.df - right.df ||
        compareIds(left.neighborId, right.neighborId),
    );
  }
  suppressedHubKeys.sort(compareIds);

  return {
    docs,
    docIds,
    keyDocs,
    keyMeta,
    adjacency,
    typedEdges,
    hubCap,
    corpusSize,
    suppressedHubKeys,
  };
}

function resolveGraphSource(
  graph: ClosureGraphIndex | undefined,
  passages: readonly ClosurePassage[] | undefined,
  options: { typedEdges?: readonly ClosureTypedEdge[]; hubCap?: number } = {},
): ClosureGraphIndex {
  if (isClosureGraphIndex(graph)) return graph;
  return buildClosureGraphIndex(passages ?? [], {
    typedEdges: options.typedEdges,
    hubCap: options.hubCap,
  });
}

function deriveRequiredFacets(
  query: string,
  explicit?: readonly string[],
): string[] {
  const out = new Set<string>();
  if (explicit !== undefined) {
    for (const facet of explicit) {
      if (typeof facet !== "string") continue;
      const normalized = normalizeFacetLabel(facet);
      if (normalized.length > 0) out.add(normalized);
    }
  } else {
    const words = textWords(query);
    for (const word of words) {
      if (word.length < 2) continue;
      if (isRetrievalStopword(word) || QUERY_FRAME_STOPWORDS.has(word)) continue;
      out.add(word);
      if (out.size >= 32) break;
    }
    if (out.size < 32) {
      const keys = extractTextKeys(query);
      const structured = [...keys.entries()]
        .filter(
          ([key, info]) =>
            (info.kind === "path" ||
              info.kind === "version" ||
              info.kind === "identifier") &&
            key.length >= 2 &&
            !isRetrievalStopword(key),
        )
        .sort((left, right) => compareIds(left[0], right[0]));
      for (const [key] of structured) {
        out.add(key);
        if (out.size >= 32) break;
      }
    }
  }
  return [...out].sort(compareIds);
}

interface FacetView {
  labels: Set<string>;
  normalizedText: string;
  tokens: Set<string>;
  tokenStems: Set<string>;
}

function viewFromGraphDoc(doc: ClosureGraphDoc): FacetView {
  return {
    labels: doc.facetLabels,
    normalizedText: doc.normalizedText,
    tokens: doc.tokens,
    tokenStems: doc.tokenStems,
  };
}

function makeFacetView(
  text: string,
  facetLabels: readonly string[],
  matchStems: boolean,
): FacetView {
  const words = textWords(text);
  const tokens = new Set<string>();
  const tokenStems = new Set<string>();
  for (const word of words) {
    tokens.add(word);
    if (matchStems && word.length >= 2) {
      const stem = retrievalStem(word);
      if (stem.length > 0) tokenStems.add(stem);
    }
  }
  const labels = new Set<string>();
  for (const label of facetLabels) {
    const normalized = normalizeFacetLabel(label);
    if (normalized.length > 0) labels.add(normalized);
  }
  return {
    labels,
    normalizedText: ` ${words.join(" ")} `,
    tokens,
    tokenStems,
  };
}

function coversFacet(view: FacetView, facet: string): boolean {
  const normalizedFacet = normalizeFacetLabel(facet);
  if (normalizedFacet.length === 0) return false;
  if (view.labels.has(normalizedFacet)) return true;
  const facetWords = textWords(facet);
  if (facetWords.length === 0) return false;
  const phrase = facetWords.join(" ");
  if (view.normalizedText.includes(` ${phrase} `)) return true;
  if (facetWords.length === 1) {
    const word = facetWords[0] as string;
    if (view.tokens.has(word)) return true;
    const stem = retrievalStem(word);
    if (stem.length > 0 && view.tokenStems.has(stem)) return true;
  }
  return false;
}

function buildFacetModel(
  views: readonly FacetView[],
  facets: readonly string[],
): {
  coveredByIndex: Set<string>[];
  weights: Map<string, number>;
  totalWeight: number;
} {
  const df = new Map<string, number>();
  const coveredByIndex: Set<string>[] = [];
  for (const view of views) {
    const covered = new Set<string>();
    for (const facet of facets) {
      if (coversFacet(view, facet)) covered.add(facet);
    }
    coveredByIndex.push(covered);
    for (const facet of covered) df.set(facet, (df.get(facet) ?? 0) + 1);
  }
  const weights = new Map<string, number>();
  let totalWeight = 0;
  for (const facet of facets) {
    const facetDf = df.get(facet) ?? 0;
    const weight = Math.log2((Math.max(1, views.length) + 2) / (facetDf + 1)) + 0.25;
    weights.set(facet, weight);
    totalWeight += weight;
  }
  return { coveredByIndex, weights, totalWeight };
}

function weightedFacetFraction(
  covered: ReadonlySet<string>,
  weights: ReadonlyMap<string, number>,
  totalWeight: number,
  requiredCount: number,
): number {
  if (requiredCount === 0) return 0;
  if (totalWeight > 0) {
    let coveredWeight = 0;
    for (const facet of covered) coveredWeight += weights.get(facet) ?? 0;
    return clamp01(coveredWeight / totalWeight);
  }
  return clamp01(covered.size / requiredCount);
}

function extractRareAnchorsFromGraph(
  query: string,
  graph: ClosureGraphIndex,
  options: {
    hubCap?: number;
    maxAnchors?: number;
    minScore?: number;
    matchStems?: boolean;
  } = {},
): CaseInsensitiveRareKeyResult {
  const hubCap = positiveIntOr(options.hubCap, graph.hubCap);
  const maxAnchors = positiveIntOr(options.maxAnchors, 16);
  const minScore = Math.max(0, finiteOr(options.minScore, 0));
  const queryKeys = extractTextKeys(query);
  const anchors: RareKeyAnchor[] = [];
  const suppressedHubs: SuppressedHubKey[] = [];
  for (const key of [...queryKeys.keys()].sort(compareIds)) {
    const meta = graph.keyMeta.get(key);
    if (meta === undefined) continue;
    if (meta.df > hubCap) {
      suppressedHubs.push({ key, df: meta.df, kind: meta.kind });
      continue;
    }
    if (meta.df < 2) continue;
    if (!meta.docIds.length) continue;
    const queryInfo = queryKeys.get(key);
    if (queryInfo === undefined) continue;
    const phraseBoost = key.includes(" ") ? 1.12 : 1;
    const score = queryInfo.weight * meta.idf * phraseBoost;
    if (!(score > minScore)) continue;
    anchors.push({
      key,
      kind: queryInfo.kind,
      df: meta.df,
      idf: meta.idf,
      damping: hubDamping(meta.df),
      score,
      docIds: [...meta.docIds],
    });
  }
  anchors.sort(
    (left, right) =>
      right.score - left.score ||
      left.df - right.df ||
      compareIds(left.key, right.key),
  );
  suppressedHubs.sort(
    (left, right) => compareIds(left.key, right.key) || left.df - right.df,
  );
  return {
    anchors: anchors.slice(0, maxAnchors),
    suppressedHubs: suppressedHubs.slice(0, 64),
    hubCap,
    corpusSize: graph.corpusSize,
    queryCandidateCount: queryKeys.size,
  };
}

/**
 * Case-insensitive rare-entity/identifier anchor discovery. Any lowercase
 * technical term, path, version tag or rare compound noun present in the
 * query and carried by `2 <= df <= hubCap` corpus documents becomes an anchor;
 * hubs above the ceiling are reported in `suppressedHubs`.
 */
export function extractCaseInsensitiveRareKeys(
  input: CaseInsensitiveRareKeyInput,
): CaseInsensitiveRareKeyResult;
export function extractCaseInsensitiveRareKeys(
  query: string,
  source: ClosureGraphIndex | readonly ClosurePassage[],
  options?: CaseInsensitiveRareKeyOptions,
): CaseInsensitiveRareKeyResult;
export function extractCaseInsensitiveRareKeys(
  inputOrQuery: CaseInsensitiveRareKeyInput | string,
  maybeSource?: ClosureGraphIndex | readonly ClosurePassage[],
  maybeOptions?: CaseInsensitiveRareKeyOptions,
): CaseInsensitiveRareKeyResult {
  const positional = typeof inputOrQuery === "string";
  const query = positional
    ? inputOrQuery
    : String((inputOrQuery as CaseInsensitiveRareKeyInput).query ?? "");
  const options: CaseInsensitiveRareKeyOptions = positional
    ? (maybeOptions ?? {})
    : (inputOrQuery as CaseInsensitiveRareKeyInput);
  let graph: ClosureGraphIndex;
  if (positional) {
    if (isClosureGraphIndex(maybeSource)) {
      graph = maybeSource;
    } else {
      graph = buildClosureGraphIndex(
        (Array.isArray(maybeSource) ? maybeSource : []) as readonly ClosurePassage[],
        { typedEdges: options.typedEdges, hubCap: options.hubCap },
      );
    }
  } else {
    const source = inputOrQuery as CaseInsensitiveRareKeyInput;
    graph = resolveGraphSource(source.graph, source.passages, {
      typedEdges: options.typedEdges,
      hubCap: options.hubCap,
    });
  }
  return extractRareAnchorsFromGraph(query, graph, {
    hubCap: options.hubCap,
    maxAnchors: options.maxAnchors,
    minScore: options.minScore,
  });
}

interface BudgetTracker {
  readonly budgetMs: number;
  readonly maxSteps: number;
  steps: number;
  deadlineHit: boolean;
  stepCapHit: boolean;
  tick(): boolean;
}

function createBudget(
  options: {
    budgetMs?: number;
    maxSteps?: number;
    now?: () => number;
  },
  fallbackMaxSteps: number,
  fallbackBudgetMs = P67_DEFAULT_CLOSURE_BUDGET_MS,
): BudgetTracker {
  const budgetMs = Math.max(1, finiteOr(options.budgetMs, fallbackBudgetMs));
  const maxSteps = positiveIntOr(options.maxSteps, fallbackMaxSteps);
  const now =
    typeof options.now === "function" ? options.now : () => Date.now();
  const startedAt = now();
  const tracker: BudgetTracker = {
    budgetMs,
    maxSteps,
    steps: 0,
    deadlineHit: false,
    stepCapHit: false,
    tick(): boolean {
      tracker.steps += 1;
      if (tracker.steps > maxSteps) {
        tracker.stepCapHit = true;
        return false;
      }
      if (now() - startedAt >= budgetMs) {
        tracker.deadlineHit = true;
        return false;
      }
      return true;
    },
  };
  return tracker;
}

function anchorBoostByDoc(
  graph: ClosureGraphIndex,
  query: string,
  hubCap: number,
): Map<string, number> {
  const anchors = extractRareAnchorsFromGraph(query, graph, {
    hubCap,
    maxAnchors: 12,
  }).anchors;
  const raw = new Map<string, number>();
  let maxValue = 0;
  for (const anchor of anchors) {
    for (const docId of anchor.docIds) {
      const next = (raw.get(docId) ?? 0) + anchor.score;
      raw.set(docId, next);
      if (next > maxValue) maxValue = next;
    }
  }
  const out = new Map<string, number>();
  if (maxValue > 0) {
    for (const [docId, value] of raw) out.set(docId, clamp01(value / maxValue));
  }
  return out;
}

function compareClosureCandidates(
  left: ClosureCandidate,
  right: ClosureCandidate,
): number {
  return (
    right.score - left.score ||
    right.newFacetCoverage - left.newFacetCoverage ||
    right.bridgeConnectivity - left.bridgeConnectivity ||
    right.edgeWeight - left.edgeWeight ||
    right.baseScore - left.baseScore ||
    compareIds(left.id, right.id)
  );
}

/**
 * Bounded one-hop CLOSE closure. Seeds are the strongest direct lexical/dense
 * passages; one-hop neighbors are reached through damped rare-key/typed edges
 * and greedily selected by newly uncovered query-facet coverage plus bridge
 * connectivity. The walk stops within a deterministic `budgetMs` (default 25)
 * and `maxSteps` budget.
 */
export function expandLocalClosure(input: LocalClosureInput): LocalClosureResult;
export function expandLocalClosure(
  query: string,
  source: ClosureGraphIndex | readonly ClosurePassage[],
  options?: ExpandLocalClosureOptions,
): LocalClosureResult;
export function expandLocalClosure(
  inputOrQuery: LocalClosureInput | string,
  maybeSource?: ClosureGraphIndex | readonly ClosurePassage[],
  maybeOptions?: ExpandLocalClosureOptions,
): LocalClosureResult {
  const positional = typeof inputOrQuery === "string";
  let query: string;
  let graph: ClosureGraphIndex;
  let options: ExpandLocalClosureOptions;
  if (positional) {
    query = inputOrQuery;
    options = maybeOptions ?? {};
    if (isClosureGraphIndex(maybeSource)) {
      graph = maybeSource;
    } else {
      graph = buildClosureGraphIndex(
        (Array.isArray(maybeSource) ? maybeSource : []) as readonly ClosurePassage[],
        { typedEdges: options.typedEdges, hubCap: options.hubCap },
      );
    }
  } else {
    const input = inputOrQuery as LocalClosureInput;
    query = String(input.query ?? "");
    options = input;
    graph = resolveGraphSource(input.graph, input.passages, {
      typedEdges: options.typedEdges,
      hubCap: options.hubCap,
    });
  }

  const requiredFacets = deriveRequiredFacets(query, options.requiredFacets);
  const maxSeeds = positiveIntOr(options.maxSeeds, 4);
  const maxNeighborsPerSeed = positiveIntOr(options.maxNeighborsPerSeed, 16);
  const maxCandidates = positiveIntOr(options.maxCandidates, 24);
  const minEdgeWeight = Math.max(0, finiteOr(options.minEdgeWeight, 0));
  const hubCap = positiveIntOr(options.hubCap, graph.hubCap);
  const budget = createBudget(options, P67_DEFAULT_CLOSURE_MAX_STEPS);

  const docIds = graph.docIds;
  const views: FacetView[] = [];
  for (const id of docIds) {
    const doc = graph.docs.get(id);
    views.push(
      doc === undefined
        ? makeFacetView("", [], false)
        : viewFromGraphDoc(doc),
    );
  }
  const facetModel = buildFacetModel(views, requiredFacets);
  const facetByIndex = new Map<string, { view: FacetView; covered: Set<string>; index: number }>();
  for (let index = 0; index < docIds.length; index += 1) {
    const id = docIds[index] as string;
    facetByIndex.set(id, {
      view: views[index] as FacetView,
      covered: facetModel.coveredByIndex[index] ?? new Set<string>(),
      index,
    });
  }
  const anchorBoost = anchorBoostByDoc(graph, query, hubCap);

  const directScored: Array<{
    id: string;
    coverage: number;
    base: number;
    anchor: number;
    score: number;
  }> = [];
  for (const id of docIds) {
    const entry = facetByIndex.get(id);
    if (entry === undefined) continue;
    const coverage = weightedFacetFraction(
      entry.covered,
      facetModel.weights,
      facetModel.totalWeight,
      requiredFacets.length,
    );
    const base = graph.docs.get(id)?.baseScore ?? 0;
    const anchor = anchorBoost.get(id) ?? 0;
    const score = 0.5 * coverage + 0.35 * base + 0.15 * anchor;
    if (coverage > 0 || anchor > 0 || base > 0) {
      directScored.push({ id, coverage, base, anchor, score });
    }
  }
  directScored.sort(
    (left, right) =>
      right.score - left.score ||
      right.coverage - left.coverage ||
      right.base - left.base ||
      compareIds(left.id, right.id),
  );

  const seedIds: string[] = [];
  const explicitSeeds = Array.isArray(options.seedIds)
    ? options.seedIds.filter((id): id is string => typeof id === "string")
    : [];
  if (explicitSeeds.length > 0) {
    const wanted = new Set(explicitSeeds.map((id) => id.trim()));
    const scoreById = new Map(directScored.map((entry) => [entry.id, entry.score]));
    const candidates = [...wanted]
      .filter((id) => facetByIndex.has(id))
      .sort(
        (left, right) =>
          (scoreById.get(right) ?? 0) - (scoreById.get(left) ?? 0) ||
          compareIds(left, right),
      );
    for (const id of candidates) {
      if (seedIds.length >= maxSeeds) break;
      seedIds.push(id);
    }
  } else {
    for (const entry of directScored) {
      if (seedIds.length >= maxSeeds) break;
      seedIds.push(entry.id);
    }
  }

  const seeds: ClosureCandidate[] = [];
  const seedCovered = new Set<string>();
  for (const id of seedIds) {
    const entry = facetByIndex.get(id);
    if (entry === undefined) continue;
    const newFacets = [...entry.covered]
      .filter((facet) => !seedCovered.has(facet))
      .sort(compareIds);
    const newFacetCoverage = weightedFacetFraction(
      new Set(newFacets),
      facetModel.weights,
      facetModel.totalWeight,
      requiredFacets.length,
    );
    const base = graph.docs.get(id)?.baseScore ?? 0;
    const score = directScored.find((item) => item.id === id)?.score ?? 0;
    seeds.push({
      id,
      hop: 0,
      source: "seed",
      parentIds: [],
      baseScore: base,
      score,
      edgeWeight: 1,
      damping: 1,
      df: 0,
      bridgeKeys: [],
      coveredFacets: [...entry.covered].sort(compareIds),
      newFacets,
      newFacetCoverage,
      bridgeConnectivity: 1,
    });
    for (const facet of entry.covered) seedCovered.add(facet);
  }

  interface Accum {
    id: string;
    bestEdge: number;
    sumEdges: number;
    bestDamping: number;
    bestDf: number;
    bestKeys: string[];
    parentIds: Set<string>;
  }
  const accum = new Map<string, Accum>();
  const seedSet = new Set(seedIds);
  for (const seedId of seedIds) {
    if (!budget.tick()) break;
    const neighbors = graph.adjacency.get(seedId) ?? [];
    let taken = 0;
    for (const edge of neighbors) {
      if (edge.weight < minEdgeWeight) continue;
      if (taken >= maxNeighborsPerSeed) break;
      if (seedSet.has(edge.neighborId)) continue;
      if (!budget.tick()) break;
      taken += 1;
      const existing = accum.get(edge.neighborId);
      if (existing === undefined) {
        accum.set(edge.neighborId, {
          id: edge.neighborId,
          bestEdge: edge.weight,
          sumEdges: edge.weight,
          bestDamping: edge.damping,
          bestDf: edge.df,
          bestKeys: [...edge.keys],
          parentIds: new Set<string>([seedId]),
        });
      } else {
        existing.sumEdges += edge.weight;
        existing.parentIds.add(seedId);
        if (edge.weight > existing.bestEdge + 1e-12) {
          existing.bestEdge = edge.weight;
          existing.bestDamping = edge.damping;
          existing.bestDf = edge.df;
          existing.bestKeys = [...edge.keys];
        }
      }
    }
    if (budget.deadlineHit || budget.stepCapHit) break;
  }

  interface PendingExpansion {
    candidate: ClosureCandidate;
    covered: Set<string>;
    connectivity: number;
    base: number;
  }
  const pending: PendingExpansion[] = [];
  for (const entry of [...accum.values()].sort((left, right) =>
    compareIds(left.id, right.id),
  )) {
    const facetEntry = facetByIndex.get(entry.id);
    if (facetEntry === undefined) continue;
    const newFacets = [...facetEntry.covered]
      .filter((facet) => !seedCovered.has(facet))
      .sort(compareIds);
    const newFacetCoverage = weightedFacetFraction(
      new Set(newFacets),
      facetModel.weights,
      facetModel.totalWeight,
      requiredFacets.length,
    );
    const seedHits = entry.parentIds.size;
    const connectivity = clamp01(
      (entry.bestEdge + 0.15 * Math.max(0, entry.sumEdges - entry.bestEdge)) *
        (1 + 0.08 * Math.min(3, Math.max(0, seedHits - 1))),
    );
    const base = graph.docs.get(entry.id)?.baseScore ?? 0;
    const score =
      0.6 * newFacetCoverage + 0.3 * connectivity + 0.1 * base;
    const candidate: ClosureCandidate = {
      id: entry.id,
      hop: 1,
      source: "closure",
      parentIds: [...entry.parentIds].sort(compareIds),
      baseScore: base,
      score,
      edgeWeight: entry.bestEdge,
      damping: entry.bestDamping,
      df: entry.bestDf,
      bridgeKeys: [...entry.bestKeys].sort(compareIds),
      coveredFacets: [...facetEntry.covered].sort(compareIds),
      newFacets,
      newFacetCoverage,
      bridgeConnectivity: connectivity,
    };
    pending.push({
      candidate,
      covered: new Set(facetEntry.covered),
      connectivity,
      base,
    });
  }

  pending.sort((left, right) => compareClosureCandidates(left.candidate, right.candidate));
  const expanded: ClosureCandidate[] = [];
  const coveredNow = new Set<string>(seedCovered);
  const remaining = new Set<number>(pending.map((_, index) => index));
  while (
    expanded.length < maxCandidates &&
    remaining.size > 0 &&
    !budget.deadlineHit &&
    !budget.stepCapHit
  ) {
    let bestIndex = -1;
    let bestCandidate: ClosureCandidate | undefined;
    for (const index of [...remaining].sort((left, right) => left - right)) {
      if (!budget.tick()) break;
      const item = pending[index];
      if (item === undefined) continue;
      const marginalFacets = [...item.covered]
        .filter((facet) => !coveredNow.has(facet))
        .sort(compareIds);
      const marginalCoverage = weightedFacetFraction(
        new Set(marginalFacets),
        facetModel.weights,
        facetModel.totalWeight,
        requiredFacets.length,
      );
      const score =
        0.6 * marginalCoverage + 0.3 * item.connectivity + 0.1 * item.base;
      const candidate: ClosureCandidate = {
        ...item.candidate,
        score,
        newFacets: marginalFacets,
        newFacetCoverage: marginalCoverage,
      };
      if (
        bestCandidate === undefined ||
        compareClosureCandidates(candidate, bestCandidate) < 0
      ) {
        bestCandidate = candidate;
        bestIndex = index;
      }
    }
    if (bestIndex === -1 || bestCandidate === undefined) break;
    remaining.delete(bestIndex);
    for (const facet of bestCandidate.coveredFacets) coveredNow.add(facet);
    expanded.push(bestCandidate);
  }

  const allCovered = [...coveredNow].sort(compareIds);
  const missingFacets = requiredFacets.filter((facet) => !coveredNow.has(facet));
  const candidates = [...seeds, ...expanded];
  return {
    query,
    requiredFacets,
    seeds,
    expanded,
    candidates,
    coveredFacets: allCovered,
    missingFacets,
    hubCap,
    suppressedHubKeys: [...graph.suppressedHubKeys],
    steps: budget.steps,
    budgetMs: budget.budgetMs,
    deadlineHit: budget.deadlineHit,
  };
}

function compareNodeTuples(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const comparison = compareIds(left[index] as string, right[index] as string);
    if (comparison !== 0) return comparison;
  }
  return left.length - right.length;
}

interface SidePathState {
  nodes: string[];
  edgeWeights: number[];
  edgeKeys: string[][];
  edgeDfs: number[];
}

/**
 * Bounded bidirectional MEET path discovery. Forward search grows from
 * anchor-A seeds and backward search from anchor-B / target-facet seeds; node
 * and edge meetings form complete 2–4 passage simple paths scored by
 * `min_edge_weight * path_facet_coverage`. Interior-hop bridge passages are
 * surfaced in `interiorHopSlots` (even with zero query keywords).
 */
export function findBidirectionalBottleneckPaths(
  input: BidirectionalPathInput,
): BidirectionalPathResult;
export function findBidirectionalBottleneckPaths(
  query: string,
  source: ClosureGraphIndex | readonly ClosurePassage[],
  options?: BidirectionalPathOptions,
): BidirectionalPathResult;
export function findBidirectionalBottleneckPaths(
  inputOrQuery: BidirectionalPathInput | string,
  maybeSource?: ClosureGraphIndex | readonly ClosurePassage[],
  maybeOptions?: BidirectionalPathOptions,
): BidirectionalPathResult {
  const positional = typeof inputOrQuery === "string";
  let query: string;
  let graph: ClosureGraphIndex;
  let options: BidirectionalPathOptions;
  if (positional) {
    query = inputOrQuery;
    options = maybeOptions ?? {};
    if (isClosureGraphIndex(maybeSource)) {
      graph = maybeSource;
    } else {
      graph = buildClosureGraphIndex(
        (Array.isArray(maybeSource) ? maybeSource : []) as readonly ClosurePassage[],
        { typedEdges: options.typedEdges, hubCap: options.hubCap },
      );
    }
  } else {
    const input = inputOrQuery as BidirectionalPathInput;
    query = String(input.query ?? "");
    options = input;
    graph = resolveGraphSource(input.graph, input.passages, {
      typedEdges: options.typedEdges,
      hubCap: options.hubCap,
    });
  }

  const requiredFacets = deriveRequiredFacets(query, options.requiredFacets);
  const hubCap = positiveIntOr(options.hubCap, graph.hubCap);
  const maxDepth = Math.min(
    4,
    Math.max(2, positiveIntOr(options.maxHops, P67_DEFAULT_MAX_PATH_DEPTH)),
  );
  const minDepth = Math.min(
    maxDepth,
    Math.max(2, positiveIntOr(options.minHops, P67_DEFAULT_MIN_PATH_DEPTH)),
  );
  const maxPaths = positiveIntOr(options.maxPaths, P67_DEFAULT_MAX_PATHS);
  const maxSeedsPerSide = positiveIntOr(options.maxSeedsPerSide, 4);
  const maxNeighbors = positiveIntOr(options.maxNeighborsPerNode, 8);
  const maxSideStates = positiveIntOr(options.maxFrontierStates, 256);
  const minEdgeWeight = Math.max(0, finiteOr(options.minEdgeWeight, 0.04));
  const slotLimit = positiveIntOr(
    options.interiorHopSlots,
    P67_DEFAULT_INTERIOR_HOP_SLOTS,
  );
  const budget = createBudget(
    options,
    P67_DEFAULT_MEET_MAX_STEPS,
    P67_DEFAULT_MEET_BUDGET_MS,
  );

  const docIds = graph.docIds;
  const views: FacetView[] = [];
  for (const id of docIds) {
    const doc = graph.docs.get(id);
    views.push(
      doc === undefined ? makeFacetView("", [], false) : viewFromGraphDoc(doc),
    );
  }
  const facetModel = buildFacetModel(views, requiredFacets);
  const coveredById = new Map<string, Set<string>>();
  const coverageById = new Map<string, number>();
  const baseById = new Map<string, number>();
  for (let index = 0; index < docIds.length; index += 1) {
    const id = docIds[index] as string;
    const covered = facetModel.coveredByIndex[index] ?? new Set<string>();
    coveredById.set(id, covered);
    coverageById.set(
      id,
      weightedFacetFraction(
        covered,
        facetModel.weights,
        facetModel.totalWeight,
        requiredFacets.length,
      ),
    );
    baseById.set(id, graph.docs.get(id)?.baseScore ?? 0);
  }
  const anchorBoost = anchorBoostByDoc(graph, query, hubCap);

  const directScoreById = new Map<string, number>();
  for (const id of docIds) {
    const direct =
      0.35 * (coverageById.get(id) ?? 0) +
      0.5 * (baseById.get(id) ?? 0) +
      0.15 * (anchorBoost.get(id) ?? 0);
    directScoreById.set(id, direct);
  }
  const rankDirectIds = (exclude?: ReadonlySet<string>): string[] => {
    const eligible = (id: string): boolean =>
      exclude === undefined || !exclude.has(id);
    const sortIds = (ids: string[]): string[] =>
      ids.sort(
        (left, right) =>
          (directScoreById.get(right) ?? 0) - (directScoreById.get(left) ?? 0) ||
          (coverageById.get(right) ?? 0) - (coverageById.get(left) ?? 0) ||
          (baseById.get(right) ?? 0) - (baseById.get(left) ?? 0) ||
          compareIds(left, right),
      );
    const directHits = sortIds(
      docIds.filter(
        (id) =>
          eligible(id) &&
          ((coverageById.get(id) ?? 0) > 0 ||
            (anchorBoost.get(id) ?? 0) > 0),
      ),
    );
    if (directHits.length > 0) return directHits;
    return sortIds(
      docIds.filter(
        (id) => eligible(id) && (baseById.get(id) ?? 0) > 0,
      ),
    );
  };

  const normalizeExplicitIds = (
    raw: readonly string[] | undefined,
    ranking: (id: string) => number = (id) => directScoreById.get(id) ?? 0,
  ): string[] => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const value of raw) {
      if (typeof value !== "string") continue;
      const id = value.trim();
      if (id.length === 0 || seen.has(id) || !graph.docs.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    ids.sort((left, right) => ranking(right) - ranking(left) || compareIds(left, right));
    return ids.slice(0, maxSeedsPerSide);
  };

  let anchorASeeds = normalizeExplicitIds(options.anchorAIds);
  if (anchorASeeds.length === 0) {
    // Top direct lexical/dense passages are the forward anchors.
    for (const id of rankDirectIds()) {
      if (anchorASeeds.length >= maxSeedsPerSide) break;
      anchorASeeds.push(id);
    }
  }

  const primaryCovered =
    anchorASeeds.length > 0
      ? coveredById.get(anchorASeeds[0] as string) ?? new Set<string>()
      : new Set<string>();
  const targetFacets =
    anchorASeeds.length > 0
      ? requiredFacets.filter((facet) => !primaryCovered.has(facet))
      : [...requiredFacets];
  let anchorBSeeds = normalizeExplicitIds(options.anchorBIds);
  if (anchorBSeeds.length === 0 && targetFacets.length > 0) {
    const targetSet = new Set(targetFacets);
    let targetTotal = 0;
    for (const facet of targetFacets) targetTotal += facetModel.weights.get(facet) ?? 0;
    const targetCoverage = (id: string): number => {
      const covered = coveredById.get(id);
      if (covered === undefined) return 0;
      let matched = 0;
      for (const facet of covered) {
        if (targetSet.has(facet)) matched += facetModel.weights.get(facet) ?? 0;
      }
      return targetTotal > 0 ? clamp01(matched / targetTotal) : 0;
    };
    const bScored = [...docIds]
      .map((id) => ({
        id,
        target: targetCoverage(id),
        direct: coverageById.get(id) ?? 0,
        base: baseById.get(id) ?? 0,
      }))
      .filter((entry) => entry.target > 0)
      .sort(
        (left, right) =>
          0.72 * right.target + 0.16 * right.direct + 0.12 * right.base -
            (0.72 * left.target + 0.16 * left.direct + 0.12 * left.base) ||
          right.target - left.target ||
          right.base - left.base ||
          compareIds(left.id, right.id),
      );
    for (const entry of bScored) {
      if (anchorBSeeds.length >= maxSeedsPerSide) break;
      anchorBSeeds.push(entry.id);
    }
  }

  const edgeLookup = new Map<string, ClosureGraphEdge>();
  for (const [id, edges] of graph.adjacency) {
    for (const edge of edges) {
      edgeLookup.set(`${id}\u0000${edge.neighborId}`, edge);
    }
  }

  const maxSideNodes = Math.max(1, maxDepth - 1);
  interface SideEnumerated {
    paths: SidePathState[];
    explored: number;
  }
  const enumerateSide = (seeds: readonly string[]): SideEnumerated => {
    const paths: SidePathState[] = [];
    let explored = 0;
    const visit = (
      nodes: string[],
      edgeWeights: number[],
      edgeKeys: string[][],
      edgeDfs: number[],
      visited: Set<string>,
    ): void => {
      if (paths.length >= maxSideStates) return;
      paths.push({ nodes, edgeWeights, edgeKeys, edgeDfs });
      explored += 1;
      if (nodes.length >= maxSideNodes) return;
      const last = nodes[nodes.length - 1] as string;
      const neighbors = graph.adjacency.get(last) ?? [];
      let taken = 0;
      for (const edge of neighbors) {
        if (edge.weight < minEdgeWeight) continue;
        if (taken >= maxNeighbors) break;
        if (visited.has(edge.neighborId)) continue;
        if (!budget.tick()) return;
        taken += 1;
        const nextVisited = new Set(visited);
        nextVisited.add(edge.neighborId);
        visit(
          [...nodes, edge.neighborId],
          [...edgeWeights, edge.weight],
          [...edgeKeys, [...edge.keys]],
          [...edgeDfs, edge.df],
          nextVisited,
        );
        if (
          paths.length >= maxSideStates ||
          budget.deadlineHit ||
          budget.stepCapHit
        ) {
          return;
        }
      }
    };
    for (const seed of seeds) {
      if (
        paths.length >= maxSideStates ||
        budget.deadlineHit ||
        budget.stepCapHit
      ) {
        break;
      }
      visit([seed], [], [], [], new Set<string>([seed]));
    }
    return { paths, explored };
  };

  const forward = enumerateSide(anchorASeeds);
  const backward = enumerateSide(anchorBSeeds);

  const pathByNodes = new Map<string, BottleneckPath>();
  const registerPath = (
    nodes: string[],
    edgeWeights: number[],
    edgeKeys: string[][],
    edgeDfs: number[],
  ): void => {
    if (nodes.length < minDepth || nodes.length > maxDepth) return;
    if (nodes.length < 2 || edgeWeights.length !== nodes.length - 1) return;
    const seenNodes = new Set<string>();
    for (const id of nodes) {
      if (seenNodes.has(id) || !graph.docs.has(id)) return;
      seenNodes.add(id);
    }
    for (const weight of edgeWeights) {
      if (!(weight > 0)) return;
    }
    const covered = new Set<string>();
    for (const id of nodes) {
      const nodeCovered = coveredById.get(id);
      if (nodeCovered === undefined) continue;
      for (const facet of nodeCovered) covered.add(facet);
    }
    const pathFacetCoverage =
      requiredFacets.length === 0
        ? 1
        : weightedFacetFraction(
            covered,
            facetModel.weights,
            facetModel.totalWeight,
            requiredFacets.length,
          );
    let bottleneck = Number.POSITIVE_INFINITY;
    for (const weight of edgeWeights) {
      if (weight < bottleneck) bottleneck = weight;
    }
    if (!Number.isFinite(bottleneck)) bottleneck = 0;
    const score = clamp01(bottleneck * pathFacetCoverage);
    const interiorHopIds = nodes.slice(1, -1);
    const interiorCovered = new Set<string>();
    for (const id of interiorHopIds) {
      const nodeCovered = coveredById.get(id);
      if (nodeCovered === undefined) continue;
      for (const facet of nodeCovered) interiorCovered.add(facet);
    }
    const interiorQueryCoverage =
      requiredFacets.length === 0
        ? 0
        : weightedFacetFraction(
            interiorCovered,
            facetModel.weights,
            facetModel.totalWeight,
            requiredFacets.length,
          );
    const path: BottleneckPath = {
      id: nodes.join("->"),
      nodes: [...nodes],
      hops: nodes.length - 1,
      depth: nodes.length,
      score,
      bottleneckEdgeWeight: bottleneck,
      pathFacetCoverage,
      coveredFacets: [...covered].sort(compareIds),
      edgeWeights: [...edgeWeights],
      bridgeKeys: edgeKeys.map((keys) => [...keys].sort(compareIds)),
      edgeDfs: [...edgeDfs],
      interiorHopIds,
      interiorQueryCoverage,
      zeroQueryInteriorHops:
        interiorHopIds.length > 0 && interiorQueryCoverage <= 1e-12,
    };
    const key = nodes.join("\u0000");
    const existing = pathByNodes.get(key);
    if (
      existing === undefined ||
      path.score > existing.score + 1e-12 ||
      (Math.abs(path.score - existing.score) <= 1e-12 &&
        (path.bottleneckEdgeWeight > existing.bottleneckEdgeWeight + 1e-12 ||
          (Math.abs(path.bottleneckEdgeWeight - existing.bottleneckEdgeWeight) <= 1e-12 &&
            path.pathFacetCoverage > existing.pathFacetCoverage + 1e-12)))
    ) {
      pathByNodes.set(key, path);
    }
  };

  for (const left of forward.paths) {
    if (budget.deadlineHit || budget.stepCapHit) break;
    for (const right of backward.paths) {
      if (budget.deadlineHit || budget.stepCapHit) break;
      if (!budget.tick()) break;
      const leftEnd = left.nodes[left.nodes.length - 1] as string;
      const rightEnd = right.nodes[right.nodes.length - 1] as string;
      const reversedRightNodes = [...right.nodes].reverse();
      const reversedRightWeights = [...right.edgeWeights].reverse();
      const reversedRightKeys = [...right.edgeKeys].reverse();
      const reversedRightDfs = [...right.edgeDfs].reverse();
      if (leftEnd === rightEnd) {
        const nodes = [...left.nodes, ...reversedRightNodes.slice(1)];
        const weights = [...left.edgeWeights, ...reversedRightWeights];
        const keys = [...left.edgeKeys, ...reversedRightKeys];
        const dfs = [...left.edgeDfs, ...reversedRightDfs];
        registerPath(nodes, weights, keys, dfs);
      }
      if (left.nodes.length + right.nodes.length <= maxDepth) {
        const joinEdge = edgeLookup.get(`${leftEnd}\u0000${rightEnd}`);
        if (joinEdge !== undefined && joinEdge.weight >= minEdgeWeight) {
          const nodes = [...left.nodes, ...reversedRightNodes];
          const weights = [...left.edgeWeights, joinEdge.weight, ...reversedRightWeights];
          const keys = [...left.edgeKeys, [...joinEdge.keys], ...reversedRightKeys];
          const dfs = [...left.edgeDfs, joinEdge.df, ...reversedRightDfs];
          registerPath(nodes, weights, keys, dfs);
        }
      }
    }
  }

  const paths = [...pathByNodes.values()].sort(
    (left, right) =>
      right.score - left.score ||
      right.depth - left.depth ||
      right.bottleneckEdgeWeight - left.bottleneckEdgeWeight ||
      right.pathFacetCoverage - left.pathFacetCoverage ||
      compareNodeTuples(left.nodes, right.nodes),
  );
  const boundedPaths = paths.slice(0, maxPaths);

  interface SlotAccum {
    id: string;
    bestScore: number;
    zeroQueryCoverage: boolean;
    pathIds: Set<string>;
  }
  const slotMap = new Map<string, SlotAccum>();
  for (const path of boundedPaths) {
    for (const id of path.interiorHopIds) {
      const existing = slotMap.get(id);
      if (existing === undefined) {
        slotMap.set(id, {
          id,
          bestScore: path.score,
          zeroQueryCoverage: path.interiorQueryCoverage <= 1e-12,
          pathIds: new Set<string>([path.id]),
        });
      } else {
        if (path.score > existing.bestScore) existing.bestScore = path.score;
        if (path.interiorQueryCoverage <= 1e-12) existing.zeroQueryCoverage = true;
        existing.pathIds.add(path.id);
      }
    }
  }
  const slotDetails: InteriorHopSlot[] = [...slotMap.values()]
    .map((slot) => ({
      id: slot.id,
      bestScore: slot.bestScore,
      zeroQueryCoverage: slot.zeroQueryCoverage,
      pathIds: [...slot.pathIds].sort(compareIds),
    }))
    .sort(
      (left, right) =>
        (right.zeroQueryCoverage ? 1 : 0) - (left.zeroQueryCoverage ? 1 : 0) ||
        right.bestScore - left.bestScore ||
        compareIds(left.id, right.id),
    )
    .slice(0, slotLimit);

  return {
    query,
    requiredFacets,
    targetFacets,
    anchorASeeds,
    anchorBSeeds,
    paths: boundedPaths,
    interiorHopSlots: slotDetails.map((slot) => slot.id),
    interiorHopSlotDetails: slotDetails,
    hubCap,
    suppressedHubKeys: [...graph.suppressedHubKeys],
    exploredForward: forward.explored,
    exploredBackward: backward.explored,
    steps: budget.steps,
    budgetMs: budget.budgetMs,
    deadlineHit: budget.deadlineHit,
  };
}

function normalizeWindowChains(
  chains: readonly VerifiedChainLike[] | undefined,
): NormalizedWindowChain[] {
  if (!Array.isArray(chains)) return [];
  const out: NormalizedWindowChain[] = [];
  for (const raw of chains) {
    if (raw === null || typeof raw !== "object") continue;
    const rawNodes = Array.isArray(raw.nodes)
      ? raw.nodes
      : Array.isArray(raw.ids)
        ? raw.ids
        : [];
    const nodes: string[] = [];
    const seen = new Set<string>();
    for (const value of rawNodes) {
      if (typeof value !== "string") continue;
      const id = value.trim();
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      nodes.push(id);
    }
    if (nodes.length < 2) continue;
    const score = clamp01(
      finiteOr(raw.score, finiteOr(raw.bottleneckEdgeWeight, 0.5)),
    );
    out.push({ nodes, score });
  }
  out.sort(
    (left, right) =>
      right.score - left.score || compareNodeTuples(left.nodes, right.nodes),
  );
  return out;
}

function windowTokenSimilarity(left: Set<string>, right: Set<string>): number {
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
  const containment = intersection / Math.min(left.size, right.size);
  return Math.max(jaccard, containment * 0.85);
}

/**
 * Set-complete chain-window selection. In facet-rich queries that need a
 * bridge, a non-zero chain weight (even if the caller passed `chainWeight: 0`)
 * keeps verified multi-hop chains from being dropped and protects interior-hop
 * bridge passages from eviction. Single-hop queries (zero bridge need) disable
 * the chain term and pin slot #1 to the strongest direct match, guaranteeing
 * zero rank-0 displacement.
 */
export function selectSetCompleteChainWindow<T extends ChainWindowCandidate>(
  input: SetCompleteChainWindowInput<T>,
): SetCompleteChainWindowResult<T>;
export function selectSetCompleteChainWindow<T extends ChainWindowCandidate>(
  candidates: readonly T[],
  options?: SetCompleteChainWindowOptions,
): SetCompleteChainWindowResult<T>;
export function selectSetCompleteChainWindow<T extends ChainWindowCandidate>(
  inputOrCandidates:
    | SetCompleteChainWindowInput<T>
    | readonly T[],
  maybeOptions?: SetCompleteChainWindowOptions,
): SetCompleteChainWindowResult<T> {
  const positional = Array.isArray(inputOrCandidates);
  const options: SetCompleteChainWindowOptions = positional
    ? (maybeOptions ?? {})
    : (inputOrCandidates as SetCompleteChainWindowInput<T>);
  const rawCandidates = positional
    ? (inputOrCandidates as readonly T[])
    : ((inputOrCandidates as SetCompleteChainWindowInput<T>).candidates ?? []);
  const query = String(options.query ?? "");
  const requiredFacets = deriveRequiredFacets(query, options.requiredFacets);
  const k = nonNegativeIntOr(
    options.k ?? options.topK ?? options.slots,
    P67_DEFAULT_WINDOW_SIZE,
  );
  const poolSize = positiveIntOr(options.poolSize, 48);
  const matchStems = options.matchStems === true;

  interface ParsedCandidate {
    candidate: T;
    id: string;
    base: number;
    view: FacetView;
    covered: Set<string>;
    coverage: number;
  }
  interface CanonicalCandidate {
    raw: T;
    id: string;
    base: number;
    text: string;
    facets: string[];
  }
  const canonicalRaw: CanonicalCandidate[] = [];
  for (const raw of rawCandidates ?? []) {
    if (raw === null || typeof raw !== "object") continue;
    const id = String(raw.id ?? "").trim();
    if (id.length === 0) continue;
    canonicalRaw.push({
      raw,
      id,
      base: passageBaseScore(raw),
      text: passageText(raw),
      facets: normalizeStringList(raw.facets),
    });
  }
  canonicalRaw.sort(
    (left, right) =>
      right.base - left.base ||
      compareIds(left.id, right.id) ||
      compareIds(left.text, right.text),
  );
  const seenIds = new Set<string>();
  const poolRaw: CanonicalCandidate[] = [];
  for (const entry of canonicalRaw) {
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    poolRaw.push(entry);
    if (poolRaw.length >= poolSize) break;
  }
  const parsed: ParsedCandidate[] = poolRaw.map((entry) => {
    const view = makeFacetView(entry.text, entry.facets, matchStems);
    return {
      candidate: entry.raw,
      id: entry.id,
      base: entry.base,
      view,
      covered: new Set<string>(),
      coverage: 0,
    };
  });
  const facetModel = buildFacetModel(
    parsed.map((entry) => entry.view),
    requiredFacets,
  );
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index] as ParsedCandidate;
    entry.covered = facetModel.coveredByIndex[index] ?? new Set<string>();
    entry.coverage = weightedFacetFraction(
      entry.covered,
      facetModel.weights,
      facetModel.totalWeight,
      requiredFacets.length,
    );
  }
  const idToIndex = new Map<string, number>();
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index];
    if (entry !== undefined) idToIndex.set(entry.id, index);
  }
  const chains = normalizeWindowChains(options.chains);

  const explicitInteriorSlots =
    options.interiorHopSlots === undefined
      ? undefined
      : (() => {
          const list: string[] = [];
          const seen = new Set<string>();
          for (const value of options.interiorHopSlots ?? []) {
            if (typeof value !== "string") continue;
            const id = value.trim();
            if (id.length === 0 || seen.has(id) || !idToIndex.has(id)) continue;
            seen.add(id);
            list.push(id);
          }
          return list;
        })();

  const derivedInteriorOrder: string[] = [];
  if (explicitInteriorSlots === undefined) {
    const slotScore = new Map<string, number>();
    for (const chain of chains) {
      if (chain.nodes.length < 3) continue;
      for (let position = 1; position < chain.nodes.length - 1; position += 1) {
        const id = chain.nodes[position] as string;
        if (!idToIndex.has(id)) continue;
        const previous = slotScore.get(id);
        if (previous === undefined || chain.score > previous) {
          slotScore.set(id, chain.score);
        }
      }
    }
    const ordered = [...slotScore.entries()].sort(
      (left, right) => right[1] - left[1] || compareIds(left[0], right[0]),
    );
    for (const [id] of ordered) derivedInteriorOrder.push(id);
  } else {
    for (const id of explicitInteriorSlots) derivedInteriorOrder.push(id);
  }

  let bestCoverage = 0;
  for (const entry of parsed) {
    if (entry.coverage > bestCoverage) bestCoverage = entry.coverage;
  }
  const hasMultiHopChain = chains.some((chain) => chain.nodes.length >= 3);
  const missingAtBest = requiredFacets.length > 0 && bestCoverage < 1 - 1e-9;
  let bridgeNeed: number;
  if (
    typeof options.bridgeNeed === "number" &&
    Number.isFinite(options.bridgeNeed)
  ) {
    bridgeNeed = Math.max(0, Math.floor(options.bridgeNeed));
  } else if (parsed.length === 0) {
    bridgeNeed = 0;
  } else if (requiredFacets.length > 0) {
    bridgeNeed = missingAtBest
      ? Math.max(1, requiredFacets.length - Math.round(bestCoverage * requiredFacets.length))
      : 0;
  } else {
    bridgeNeed =
      hasMultiHopChain || derivedInteriorOrder.length > 0 ? 1 : 0;
  }

  const requestedChainWeight = options.chainWeight;
  const resolvedChainWeight =
    bridgeNeed > 0
      ? typeof requestedChainWeight === "number" &&
        Number.isFinite(requestedChainWeight) &&
        requestedChainWeight > 0
        ? requestedChainWeight
        : P67_DEFAULT_CHAIN_WEIGHT_FACET_RICH
      : 0;
  const chainWeightApplied = resolvedChainWeight > 0;

  // A 4-passage path has at most two interior hops; protect those bridge
  // passages first while leaving room for slot #1 and an endpoint.
  const maxProtected = k <= 2 ? 0 : Math.max(1, Math.min(2, k - 2));
  const protectedInteriorHopIds =
    bridgeNeed > 0 || explicitInteriorSlots !== undefined
      ? derivedInteriorOrder
          .filter((id) => idToIndex.has(id))
          .slice(0, maxProtected)
      : [];

  interface ChainMembership {
    chain: NormalizedWindowChain;
    pos: number;
  }
  const memberships: ChainMembership[][] = parsed.map(() => []);
  for (const chain of chains) {
    const positions = chain.nodes.map((id) => idToIndex.get(id));
    const present = positions.filter((entry) => entry !== undefined).length;
    if (present < 2) continue;
    for (let pos = 0; pos < positions.length; pos += 1) {
      const index = positions[pos];
      if (index === undefined) continue;
      memberships[index]?.push({ chain, pos });
    }
  }

  const chainBonusWith = (
    candidateIndex: number,
    assumedSelected: ReadonlySet<number>,
  ): number => {
    let best = 0;
    for (const membership of memberships[candidateIndex] ?? []) {
      const nodes = membership.chain.nodes;
      const total = nodes.length;
      let selectedInChain = 0;
      let adjacent = false;
      for (let pos = 0; pos < total; pos += 1) {
        if (pos === membership.pos) continue;
        const otherId = nodes[pos] as string;
        const otherIndex = idToIndex.get(otherId);
        if (otherIndex === undefined || !assumedSelected.has(otherIndex)) continue;
        selectedInChain += 1;
        if (Math.abs(pos - membership.pos) === 1) adjacent = true;
      }
      let factor: number;
      if (selectedInChain === 0) {
        const endpoint = membership.pos === 0 || membership.pos === total - 1;
        factor = endpoint ? 0.26 : 0.2;
      } else {
        const progress = (selectedInChain + 1) / Math.max(1, total);
        factor = adjacent ? 0.55 + 0.3 * progress : 0.25 * progress;
        if (selectedInChain + 1 === total) factor = Math.max(factor, 0.98);
      }
      const bonus = membership.chain.score * factor;
      if (bonus > best) best = bonus;
    }
    return best;
  };

  const redundancyFor = (
    candidateIndex: number,
    selected: readonly number[],
  ): number => {
    const candidate = parsed[candidateIndex];
    if (candidate === undefined) return 0;
    let worst = 0;
    for (const selectedIndex of selected) {
      if (selectedIndex === candidateIndex) continue;
      const other = parsed[selectedIndex];
      if (other === undefined) continue;
      const similarity = windowTokenSimilarity(
        candidate.view.tokens,
        other.view.tokens,
      );
      let penalty = 0;
      if (similarity >= 0.85) penalty = 0.5 * similarity;
      else if (similarity >= 0.65) penalty = 0.22 * similarity;
      else if (similarity >= 0.5) penalty = 0.1 * similarity;
      if (penalty > worst) worst = penalty;
    }
    return worst;
  };

  const resolveWeight = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  const facetWeight = resolveWeight(options.facetWeight, 1.0);
  const relevanceWeight = resolveWeight(options.relevanceWeight, 0.12);
  const anchorWeight = resolveWeight(options.anchorWeight, 0.08);
  const redundancyWeight = resolveWeight(options.redundancyWeight, 0.55);
  const requiredCount = requiredFacets.length;

  const marginalFacetsFor = (
    candidateIndex: number,
    covered: ReadonlySet<string>,
  ): string[] => {
    const entry = parsed[candidateIndex];
    if (entry === undefined) return [];
    return [...entry.covered]
      .filter((facet) => !covered.has(facet))
      .sort(compareIds);
  };
  const objectiveFor = (
    candidateIndex: number,
    selected: readonly number[],
    selectedSet: ReadonlySet<number>,
    covered: ReadonlySet<string>,
  ): {
    score: number;
    chainBonus: number;
    facetGain: number;
    penalty: number;
    marginalFacets: string[];
  } => {
    const entry = parsed[candidateIndex];
    if (entry === undefined) {
      return { score: 0, chainBonus: 0, facetGain: 0, penalty: 0, marginalFacets: [] };
    }
    const marginalFacets = marginalFacetsFor(candidateIndex, covered);
    const facetGain =
      requiredCount === 0
        ? 0
        : weightedFacetFraction(
            new Set(marginalFacets),
            facetModel.weights,
            facetModel.totalWeight,
            requiredCount,
          );
    const chainBonus = chainBonusWith(candidateIndex, selectedSet);
    const penalty = redundancyFor(candidateIndex, selected);
    const score =
      facetWeight * facetGain +
      relevanceWeight * entry.base +
      resolvedChainWeight * chainBonus +
      anchorWeight * entry.coverage -
      redundancyWeight * penalty;
    return { score, chainBonus, facetGain, penalty, marginalFacets };
  };

  let bestDirectIndex = -1;
  let bestDirectScore = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index] as ParsedCandidate;
    const direct = 0.5 * entry.base + 0.5 * entry.coverage;
    if (
      bestDirectIndex === -1 ||
      direct > bestDirectScore + 1e-12 ||
      (Math.abs(direct - bestDirectScore) <= 1e-12 &&
        (entry.base > (parsed[bestDirectIndex]?.base ?? 0) + 1e-12 ||
          (Math.abs(entry.base - (parsed[bestDirectIndex]?.base ?? 0)) <= 1e-12 &&
            compareIds(entry.id, parsed[bestDirectIndex]?.id ?? "") < 0)))
    ) {
      bestDirectIndex = index;
      bestDirectScore = direct;
    }
  }
  const preserveTopOne = options.preserveTopOne !== false;
  let slotOneIndex = -1;
  if (preserveTopOne) {
    if (
      typeof options.slotOneId === "string" &&
      options.slotOneId.trim().length > 0
    ) {
      slotOneIndex = idToIndex.get(options.slotOneId.trim()) ?? -1;
    }
    if (slotOneIndex === -1) slotOneIndex = bestDirectIndex;
  }

  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const covered = new Set<string>();
  const scores = new Map<string, number>();
  const chainBonusById = new Map<string, number>();
  const selectIndex = (index: number, objective: ReturnType<typeof objectiveFor>): void => {
    if (selectedSet.has(index)) return;
    const entry = parsed[index];
    if (entry === undefined) return;
    selectedIndices.push(index);
    selectedSet.add(index);
    for (const facet of entry.covered) covered.add(facet);
    scores.set(entry.id, objective.score);
    chainBonusById.set(entry.id, objective.chainBonus);
  };

  if (k > 0 && preserveTopOne && slotOneIndex !== -1 && selectedIndices.length < k) {
    const objective = objectiveFor(slotOneIndex, selectedIndices, selectedSet, covered);
    selectIndex(slotOneIndex, objective);
  }
  if (k > 0) {
    for (const id of protectedInteriorHopIds) {
      if (selectedIndices.length >= k) break;
      const index = idToIndex.get(id);
      if (index === undefined || selectedSet.has(index)) continue;
      const objective = objectiveFor(index, selectedIndices, selectedSet, covered);
      selectIndex(index, objective);
    }
  }
  while (selectedIndices.length < Math.min(k, parsed.length)) {
    let bestIndex = -1;
    let bestObjective: ReturnType<typeof objectiveFor> | undefined;
    for (let index = 0; index < parsed.length; index += 1) {
      if (selectedSet.has(index)) continue;
      const objective = objectiveFor(index, selectedIndices, selectedSet, covered);
      if (bestIndex === -1 || bestObjective === undefined) {
        bestIndex = index;
        bestObjective = objective;
        continue;
      }
      if (objective.score > bestObjective.score + 1e-12) {
        bestIndex = index;
        bestObjective = objective;
        continue;
      }
      if (Math.abs(objective.score - bestObjective.score) <= 1e-12) {
        const entry = parsed[index] as ParsedCandidate;
        const current = parsed[bestIndex] as ParsedCandidate;
        if (
          entry.base > current.base + 1e-12 ||
          (Math.abs(entry.base - current.base) <= 1e-12 &&
            compareIds(entry.id, current.id) < 0)
        ) {
          bestIndex = index;
          bestObjective = objective;
        }
      }
    }
    if (bestIndex === -1 || bestObjective === undefined) break;
    selectIndex(bestIndex, bestObjective);
  }

  const selectedIdSet = new Set(selectedIndices);
  const remainingIndices: number[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    if (!selectedIdSet.has(index)) remainingIndices.push(index);
  }
  remainingIndices.sort((left, right) => {
    const leftEntry = parsed[left];
    const rightEntry = parsed[right];
    return (
      (rightEntry?.base ?? 0) - (leftEntry?.base ?? 0) ||
      compareIds(leftEntry?.id ?? "", rightEntry?.id ?? "")
    );
  });
  for (const index of remainingIndices) {
    const entry = parsed[index] as ParsedCandidate;
    const objective = objectiveFor(index, selectedIndices, selectedSet, covered);
    scores.set(entry.id, objective.score);
    chainBonusById.set(entry.id, objective.chainBonus);
  }

  const selected = selectedIndices
    .map((index) => parsed[index]?.candidate)
    .filter((candidate): candidate is T => candidate !== undefined);
  const dropped = remainingIndices
    .map((index) => parsed[index]?.candidate)
    .filter((candidate): candidate is T => candidate !== undefined);
  const order = [...selected, ...dropped];
  const selectedIds = selected.map((candidate) => String(candidate.id).trim());
  const requiredSorted = [...requiredFacets].sort(compareIds);
  const coveredSorted = requiredSorted.filter((facet) => covered.has(facet));
  const missingFacets = requiredSorted.filter((facet) => !covered.has(facet));
  const coverageFraction =
    requiredCount === 0 ? 0 : coveredSorted.length / requiredCount;
  const slotOneId =
    slotOneIndex === -1 ? undefined : parsed[slotOneIndex]?.id;
  const topOneDisplaced =
    slotOneIndex !== -1 &&
    selectedIds.length > 0 &&
    selectedIds[0] !== parsed[slotOneIndex]?.id;

  return {
    selected,
    dropped,
    order,
    selectedIds,
    rankedIds: order.map((candidate) => String(candidate.id).trim()),
    scores,
    chainBonusById,
    coveredFacets: coveredSorted,
    missingFacets,
    coverageFraction,
    slotOneId,
    topOneDisplaced,
    bridgeNeed,
    resolvedChainWeight,
    chainWeightApplied,
    protectedInteriorHopIds: protectedInteriorHopIds.filter((id) =>
      selectedIds.includes(id),
    ),
    chains,
    requiredFacets: requiredSorted,
  };
}
