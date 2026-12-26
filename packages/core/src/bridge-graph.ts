/**
 * Rebuild-invariant entity-bridge graph primitives for multi-hop recall.
 *
 * The graph is a pure function of each passage's text plus the derived
 * `auto_entity_links` rows written at ingest: no insertion-order state, no
 * model call, no clock, no randomness. A passage exposes weighted entity keys
 * (leading title/heading, extracted proper-noun phrases, acronyms/identifiers,
 * token-set signatures for word-order variants, and stemmed content tokens) so
 * two passages linked by a hidden bridge entity share a rare key even when one
 * mentions only a surname, a demonym, or a comma-reordered title.
 */

import { extractAutoEntities } from "./auto-graph.ts";
import {
  buildClosureGraphIndex,
  extractCaseInsensitiveRareKeys,
  type ClosureGraphIndex,
} from "./p67-closure-meet.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

const CONNECTORS: ReadonlySet<string> = new Set([
  "of",
  "the",
  "and",
  "de",
  "da",
  "von",
  "van",
  "la",
  "le",
  "du",
  "for",
  "to",
  "in",
  "on",
  "at",
  "der",
  "des",
  "dem",
  "zu",
  "y",
]);

/** Question/framing words stripped from the head of a query anchor phrase. */
const QUERY_FRAME_WORDS: ReadonlySet<string> = new Set([
  "after",
  "before",
  "when",
  "where",
  "which",
  "what",
  "who",
  "why",
  "how",
  "in",
  "on",
  "at",
  "by",
  "during",
  "from",
  "to",
  "for",
  "and",
  "or",
  "the",
  "a",
  "an",
  "this",
  "that",
  "these",
  "those",
  "if",
  "while",
  "as",
  "since",
  "until",
  "into",
  "over",
  "under",
  "near",
  "is",
  "are",
  "was",
  "were",
  "did",
  "does",
  "do",
  "has",
  "have",
  "had",
  "its",
  "their",
  "his",
  "her",
  "with",
  "without",
  "about",
  "against",
  "between",
]);

/** Generic rank/role words that are not the entity name on their own. */
const ROLE_WORDS: ReadonlySet<string> = new Set([
  "king",
  "queen",
  "saint",
  "pope",
  "emperor",
  "empress",
  "prince",
  "princess",
  "duke",
  "duchess",
  "count",
  "countess",
  "sir",
  "lady",
  "lord",
  "president",
  "general",
  "captain",
  "dr",
  "mr",
  "mrs",
  "ms",
  "professor",
  "mount",
  "lake",
  "river",
  "fort",
]);

const TITLE_WEIGHT = 2.0;
const MAX_PASSAGE_KEYS = 140;
const MAX_CAP_RUNS = 400;

export interface PassageBridgeKeys {
  /** Normalized key -> deterministic weight in (0, 2]. */
  keys: Map<string, number>;
  /** Stemmed content tokens used for lexical anchor matching. */
  tokens: Set<string>;
  /** Normalized leading title key (empty when no plausible title). */
  titleKey: string;
  /** Normalized title forms (full, base without parenthetical, det-removed). */
  titleAliases: Set<string>;
}

export interface BridgeQueryAnchor {
  raw: string;
  key: string;
  tokens: string[];
  words: string[];
  weight: number;
}

export interface BridgeGraphDoc {
  keys: Map<string, number>;
  tokens: Set<string>;
  titleKey: string;
  titleAliases: Set<string>;
}

export interface BridgeGraphIndex {
  docs: Map<string, BridgeGraphDoc>;
  keyDocs: Map<string, string[]>;
  stemDocs: Map<string, string[]>;
  /** Rebuild-invariant case-insensitive rare-key closure graph (p67). */
  closureGraph?: ClosureGraphIndex;
}

export interface BridgeExpansionOrigin {
  cluster: string;
  hopDepth: number;
  pathScore: number;
  pathIds: string[];
  anchorScore: number;
}

export interface BridgePathCandidate {
  pathIds: string[];
  pathScore: number;
  anchorScore: number;
  cluster: string;
  hopDepth: number;
  bridgeKey: string;
  bridgeDf: number;
  meet: boolean;
}

export interface BridgeExpansionRecord {
  id: string;
  hopDepth: number;
  parentId: string;
  bridgeLabel: string;
  bridgeKey: string;
  bridgeDf: number;
  pathScore: number;
  anchorCluster: string;
  /** Direct query-anchor specificity of the seed passage (0 for expanded leaves). */
  anchorScore: number;
  /** Direct query-anchor specificity of the path's seed (inherited through hops). */
  pathAnchorScore: number;
  directAnchor: boolean;
  titleMatch: boolean;
  clusterHits: number;
  pathIds: string[];
  origins: BridgeExpansionOrigin[];
  /** Bounded distinct verified paths reaching this passage (best first). */
  paths?: BridgePathCandidate[];
  meetPathIds?: string[];
  meetScore?: number;
}

const NORMALIZE_BRIDGE_KEY_CACHE = new Map<string, string>();
const NORMALIZE_BRIDGE_KEY_CACHE_LIMIT = 32_768;
const SIMPLE_BRIDGE_KEY = /^[a-z0-9]+(?: [a-z0-9]+)*$/u;

/** Possessive/accent/punctuation-insensitive entity key. */
export function normalizeBridgeKey(raw: unknown): string {
  const source = String(raw ?? "");
  const cached = NORMALIZE_BRIDGE_KEY_CACHE.get(source);
  if (cached !== undefined) return cached;
  let key: string;
  if (SIMPLE_BRIDGE_KEY.test(source)) {
    key = source;
  } else {
    key = source
      .normalize("NFKC")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/['’]s(?=\s|$)/giu, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }
  if (NORMALIZE_BRIDGE_KEY_CACHE.size >= NORMALIZE_BRIDGE_KEY_CACHE_LIMIT) {
    const oldest = NORMALIZE_BRIDGE_KEY_CACHE.keys().next().value;
    if (oldest !== undefined) NORMALIZE_BRIDGE_KEY_CACHE.delete(oldest);
  }
  NORMALIZE_BRIDGE_KEY_CACHE.set(source, key);
  return key;
}

const ASCII_LETTER = /[a-z]/;
const HAS_LETTER = /\p{L}/u;

function usableKey(key: string): boolean {
  if (key.length < 2) return false;
  if (!ASCII_LETTER.test(key) && !HAS_LETTER.test(key)) return false;
  return !isRetrievalStopword(key);
}

function addKey(map: Map<string, number>, raw: string, weight: number): void {
  const key = normalizeBridgeKey(raw);
  if (!usableKey(key)) return;
  const previous = map.get(key) ?? 0;
  if (weight > previous) map.set(key, weight);
}

function contentTokensOf(words: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const word of words) {
    const normalized = normalizeBridgeKey(word);
    if (
      normalized.length === 0 ||
      CONNECTORS.has(normalized) ||
      isRetrievalStopword(normalized)
    ) {
      continue;
    }
    const stem = retrievalStem(normalized);
    if (stem.length > 0 && !seen.has(stem)) {
      seen.add(stem);
      out.push(stem);
    }
  }
  return out;
}

/** Adds a phrase, its det/parenthetical variants, compact subphrases and a token-set signature. */
function addPhraseKeys(
  map: Map<string, number>,
  raw: string,
  baseWeight: number,
  options: { subphrases?: boolean } = {},
): void {
  const trimmed = raw.replace(/^[\s"'“”‘’(\[]+|[\s"'“”‘’)\],.;:!?]+$/gu, "").trim();
  if (trimmed.length === 0) return;
  const words = trimmed.split(/\s+/u).filter((word) => word.length > 0);
  if (words.length === 0) return;

  addKey(map, trimmed, baseWeight);
  const withoutDet = trimmed.replace(/^(?:the|a|an)\s+/i, "");
  if (withoutDet !== trimmed) addKey(map, withoutDet, baseWeight - 0.08);
  const withoutParen = trimmed.replace(/\s*\([^()]*\)\s*$/u, "");
  if (withoutParen !== trimmed) addKey(map, withoutParen, baseWeight - 0.08);
  const withoutDetParen = withoutParen.replace(/^(?:the|a|an)\s+/i, "");
  if (withoutDetParen !== withoutParen) addKey(map, withoutDetParen, baseWeight - 0.12);

  const content = contentTokensOf(words);
  if (content.length >= 2) {
    const signature = `~${[...new Set(content)].sort().join(" ")}`;
    const previous = map.get(signature) ?? 0;
    if (baseWeight - 0.05 > previous) map.set(signature, baseWeight - 0.05);
  }

  if (options.subphrases === true && words.length >= 2) {
    // Contiguous subphrases up to 4 words; long runs keep their first/last
    // windows so a capitalized sentence still yields its inner named span.
    const maxLength = Math.min(4, words.length);
    let emitted = 0;
    for (let start = 0; start < words.length && emitted < 12; start += 1) {
      for (
        let length = 2;
        length <= maxLength && start + length <= words.length && emitted < 12;
        length += 1
      ) {
        if (start === 0 && length === words.length) continue;
        const part = words.slice(start, start + length);
        const first = normalizeBridgeKey(part[0] ?? "");
        const last = normalizeBridgeKey(part[length - 1] ?? "");
        if (CONNECTORS.has(first) || CONNECTORS.has(last)) continue;
        const weight = baseWeight - 0.1 - 0.03 * (length - 2);
        addKey(map, part.join(" "), weight);
        const partContent = contentTokensOf(part);
        if (partContent.length >= 2) {
          const signature = `~${[...new Set(partContent)].sort().join(" ")}`;
          const previous = map.get(signature) ?? 0;
          if (weight - 0.06 > previous) map.set(signature, weight - 0.06);
        }
        emitted += 1;
      }
    }
  }
}

/**
 * Recovers the leading title/heading of a passage. Handles both a real first
 * line and the common `"Title. Body…"` one-line shape without mistaking
 * initials (`A. B. Calder`, `Elena R. Marlow`) for a sentence boundary.
 */
export function guessPassageTitle(content: string): { title: string; rest: string } {
  const newline = content.indexOf("\n");
  if (newline >= 0 && newline < 160) {
    const first = content.slice(0, newline).trim();
    if (first.length >= 2 && first.length <= 90) {
      return { title: first, rest: content.slice(newline + 1).trimStart() };
    }
  }
  const head = content.slice(0, 170);
  const boundaries = [...head.matchAll(/\.\s+/gu)].map((match) => match.index ?? 0);
  for (const index of boundaries) {
    const candidate = head.slice(0, index).trim();
    if (candidate.length < 2 || candidate.length > 90) continue;
    if (!/\p{Lu}/u.test(candidate[0] ?? "")) continue;
    const words = candidate.split(/\s+/u).filter(Boolean);
    if (words.length < 1 || words.length > 10) continue;
    const last = words[words.length - 1] ?? "";
    if (words.length === 1 && (last.length <= 2 || /^\p{Lu}$/u.test(last))) continue;
    if (words.length > 1 && /^\p{Lu}\.?$/u.test(last)) continue;
    return {
      title: candidate,
      rest: content.slice(candidate.length).replace(/^\.\s*/u, ""),
    };
  }
  return { title: "", rest: content };
}

const CAPITALIZED_RUN_PATTERN =
  /\b\p{Lu}[\p{L}\p{N}'’.-]*(?:\s+(?:(?:of|the|and|de|da|von|van|la|le|du|for|to|in|on|at|y)\s+)?\p{Lu}[\p{L}\p{N}'’.-]*){0,6}/gu;
const CAPITALIZED_TOKEN_PATTERN = /\b\p{Lu}[\p{L}\p{N}'’'-]+\b/gu;
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

/**
 * Extracts weighted bridge keys and lexical tokens for one passage. Pure and
 * bounded: a passage contributes at most {@link MAX_PASSAGE_KEYS} keys.
 */
export function extractPassageBridgeKeys(
  content: string,
  options: { includeAutoEntities?: boolean } = {},
): PassageBridgeKeys {
  const { title, rest } = guessPassageTitle(content);
  const keys = new Map<string, number>();

  if (title.length > 0) {
    addPhraseKeys(keys, title, TITLE_WEIGHT, { subphrases: true });
  }

  if (options.includeAutoEntities !== false) {
    const autoSource = title.length > 0 ? `${title}\n${rest}` : content;
    for (const entity of extractAutoEntities(autoSource)) {
      const weight = Math.min(
        1.7,
        (Number.isFinite(entity.weight) ? entity.weight : 1) + (entity.isTitle ? 0.65 : 0),
      );
      addPhraseKeys(keys, entity.displayName || entity.normalizedName, weight);
    }
  }

  let runs = 0;
  for (const match of content.matchAll(CAPITALIZED_RUN_PATTERN)) {
    if (runs >= MAX_CAP_RUNS) break;
    const raw = match[0].replace(/[.'’_-]+$/u, "").trim();
    if (raw.length < 2) continue;
    runs += 1;
    const words = raw.split(/\s+/u).filter(Boolean);
    const weight = 1.0 + 0.08 * Math.min(4, Math.max(0, words.length - 1));
    addPhraseKeys(keys, raw, weight, { subphrases: words.length <= 5 });
  }

  for (const match of content.matchAll(CAPITALIZED_TOKEN_PATTERN)) {
    const raw = match[0].replace(/[.'’_-]+$/u, "");
    const normalized = normalizeBridgeKey(raw);
    if (normalized.length === 0) continue;
    if (normalized.length < 3 && !/^[\p{Lu}]{2,}$/u.test(raw)) continue;
    if (
      isRetrievalStopword(normalized) ||
      QUERY_FRAME_WORDS.has(normalized) ||
      ROLE_WORDS.has(normalized)
    ) {
      continue;
    }
    addKey(keys, raw, 1.0);
  }

  const tokens = new Set<string>();
  for (const match of content.matchAll(WORD_TOKEN_PATTERN)) {
    const token = match[0];
    if (token.length < 2) continue;
    const lower = token.toLowerCase();
    if (isRetrievalStopword(lower)) continue;
    const stem = retrievalStem(lower);
    if (stem.length === 0) continue;
    tokens.add(stem);
  }

  const titleKey = normalizeBridgeKey(title);
  const titleAliases = new Set<string>();
  if (titleKey.length > 0) {
    titleAliases.add(titleKey);
    const noDet = normalizeBridgeKey(title.replace(/^(?:the|a|an)\s+/i, ""));
    if (noDet.length > 0) titleAliases.add(noDet);
    const noParen = normalizeBridgeKey(title.replace(/\s*\([^()]*\)\s*$/u, ""));
    if (noParen.length > 0) titleAliases.add(noParen);
    for (const match of title.matchAll(WORD_TOKEN_PATTERN)) {
      const token = normalizeBridgeKey(match[0]);
      if (
        token.length < 3 ||
        CONNECTORS.has(token) ||
        isRetrievalStopword(token)
      ) {
        continue;
      }
      titleAliases.add(token);
    }
  }

  const ordered = [...keys.entries()]
    .sort(
      (a, b) =>
        b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    )
    .slice(0, MAX_PASSAGE_KEYS);

  return {
    keys: new Map(ordered),
    tokens,
    titleKey,
    titleAliases,
  };
}

/**
 * Distinct named/lexical anchor phrases extracted from a query. When a
 * rebuild-invariant closure graph is supplied, case-insensitive rare-entity
 * and identifier keys below the hub ceiling join the anchors, so lowercase
 * or technical bridge names are not invisible next to capitalized nouns.
 */
export function extractBridgeQueryAnchors(
  query: string,
  closureGraph?: ClosureGraphIndex,
): BridgeQueryAnchor[] {
  const anchors: BridgeQueryAnchor[] = [];
  const seen = new Set<string>();
  if (closureGraph !== undefined) {
    const rare = extractCaseInsensitiveRareKeys(query, closureGraph);
    for (const anchor of rare.anchors) {
      if (anchor.kind === "term") continue;
      if (
        anchor.kind === "compound" &&
        anchor.df > 2
      ) {
        continue;
      }
      if (
        anchor.kind === "identifier" &&
        (anchor.key.length < 4 || !/[\p{N}_/.]/u.test(anchor.key))
      ) {
        continue;
      }
      const key = normalizeBridgeKey(anchor.key);
      if (!usableKey(key) || seen.has(key)) continue;
      const words = key.split(/\s+/u).filter(Boolean);
      const tokens = contentTokensOf(words);
      if (tokens.length === 0 && words.length === 1) continue;
      seen.add(key);
      anchors.push({
        raw: anchor.key,
        key,
        words,
        tokens,
        weight:
          1 +
          0.25 * Math.min(4, Math.max(0, words.length - 1)) +
          Math.min(1, anchor.score / 6),
      });
    }
  }
  const add = (rawSurface: string): void => {
    let words = rawSurface
      .replace(/[.,;:!?]+$/gu, "")
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    while (
      words.length > 0 &&
      (QUERY_FRAME_WORDS.has(normalizeBridgeKey(words[0] ?? "")) ||
        ROLE_WORDS.has(normalizeBridgeKey(words[0] ?? "")))
    ) {
      words = words.slice(1);
    }
    while (
      words.length > 0 &&
      ROLE_WORDS.has(normalizeBridgeKey(words[words.length - 1] ?? ""))
    ) {
      words = words.slice(0, -1);
    }
    if (words.length === 0) return;
    const clean = words.join(" ");
    const key = normalizeBridgeKey(clean);
    if (!usableKey(key) || seen.has(key)) return;
    const tokens = contentTokensOf(words);
    if (tokens.length === 0 && words.length === 1) return;
    seen.add(key);
    anchors.push({
      raw: clean,
      key,
      words,
      tokens,
      weight: 1 + 0.25 * Math.min(4, words.length - 1),
    });
  };
  for (const match of query.matchAll(CAPITALIZED_RUN_PATTERN)) {
    add(match[0]);
  }
  return anchors;
}

/**
 * Builds the per-scope passage-key index from already-extracted documents.
 * Documents are inserted in sorted id order so every posting list is
 * deterministic independent of ingest order.
 */
export function buildBridgeGraphIndex(
  entries: ReadonlyArray<{ id: string; content: string }>,
  storedAutoRows: ReadonlyArray<{
    normalized_name: string;
    display_name?: string;
    owner_id: string;
    weight: number;
    is_title: number;
  }> = [],
): BridgeGraphIndex {
  const docs = new Map<string, BridgeGraphDoc>();
  const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const useStoredAuto = false;
  for (const entry of sorted) {
    const extracted = extractPassageBridgeKeys(entry.content);
    docs.set(entry.id, extracted);
  }
  for (const row of storedAutoRows) {
    const doc = docs.get(row.owner_id);
    if (doc === undefined) continue;
    const key = normalizeBridgeKey(row.normalized_name);
    if (!usableKey(key)) continue;
    const weight =
      (Number.isFinite(row.weight) ? row.weight : 1) + (row.is_title === 1 ? 0.5 : 0);
    const previous = doc.keys.get(key) ?? 0;
    if (weight > previous) doc.keys.set(key, weight);
    if (row.is_title === 1) {
      doc.titleAliases.add(key);
      if (doc.titleKey.length === 0) doc.titleKey = key;
    }
  }
  const autoEntitiesByOwner = new Map<string, string[]>();
  for (const row of storedAutoRows) {
    const key = normalizeBridgeKey(row.normalized_name);
    if (!usableKey(key)) continue;
    const list = autoEntitiesByOwner.get(row.owner_id) ?? [];
    if (!list.includes(key)) list.push(key);
    autoEntitiesByOwner.set(row.owner_id, list);
  }
  const closureGraph = buildClosureGraphIndex(
    sorted
      .filter((entry) => docs.has(entry.id))
      .map((entry) => {
        const doc = docs.get(entry.id);
        const entities = new Set<string>(
          autoEntitiesByOwner.get(entry.id) ?? [],
        );
        if (doc !== undefined) {
          for (const key of doc.keys.keys()) {
            if (key.startsWith("~")) continue;
            entities.add(key);
          }
        }
        return {
          id: entry.id,
          docId: entry.id,
          text: entry.content,
          entities: [...entities].sort(),
        };
      }),
  );
  const keyDocs = new Map<string, string[]>();
  const stemDocs = new Map<string, string[]>();
  for (const [id, doc] of docs) {
    for (const key of doc.keys.keys()) {
      const list = keyDocs.get(key);
      if (list === undefined) keyDocs.set(key, [id]);
      else list.push(id);
    }
    for (const stem of doc.tokens) {
      const list = stemDocs.get(stem);
      if (list === undefined) stemDocs.set(stem, [id]);
      else list.push(id);
    }
  }
  return { docs, keyDocs, stemDocs, closureGraph };
}

// ---------------------------------------------------------------------------
// Anchor-conditioned beam selection over the rebuild-invariant bridge graph
// ---------------------------------------------------------------------------

export interface BridgeBeamDocument {
  id: string;
  text: string;
  /** Original (pre-expansion) base retrieval score in [0, 1]. */
  baseScore: number;
  record?: BridgeExpansionRecord;
}

export interface SelectBridgeBeamInput {
  query: string;
  /** Pool in base-then-expansion order. */
  documents: readonly BridgeBeamDocument[];
  graph: BridgeGraphIndex;
  /** Maximum expansion path score across the whole bounded walk. */
  maxExpansionPathScore: number;
  /** Aggregate expansion walk statistics used for query-style routing. */
  expansionStats?: {
    directAnchors: number;
    meetRecords: number;
    topAnchorScore: number;
  };
  topK?: number;
}

const BEAM_WEIGHT = {
  cov: 3.6726527257787462,
  add: 0.9458821736143738,
  ownQ: 0,
  base: 0,
  anch: 0.5915023306295245,
  anchMax: 1.5212107295585962,
  title: 2.150348773672661,
  direct: 0.9333550302743286,
  hits: 0.11309336858469539,
  path: 0,
  ppr: 0,
  rareB: 1.532504439523935,
  rareDeg: 1.431231118276728,
  deg: 1.512730988226587,
  edgeSum: 1.7938584371406208,
  edgeMax: 0.901253095430275,
  edgeMin: 1.886232675808218,
  edgeCnt: 0.9181816861948304,
  edgeAvg: 1.3022439313972944,
  slotEdge: 1.721751164370939,
  size: 0.13627414245976333,
  size2: 3.089227946184809,
  ownQAvg: 0.21713329836026685,
  dup: 0.5922030716211938,
  dupPairs: 0.05464933486499251,
  mstSum: 0.048678451421718116,
  mstMin: 0,
  mstGeo: 0.18682264849805397,
  mstAvg: 1.8279870270673446,
  titleCov: 0,
  qcovC: 0,
  bm25: 0,
  anchorPathSum: 0,
  anchorPathMax: 0,
  edgeSqSum: 0,
  beamWidth: 24,
  branch: 22,
} as const;

/**
 * Chain-weighted profile used when the slot-one anchor itself carries little
 * direct query-token coverage: rare bridge keys and expansion path quality
 * outweigh surface anchor overlap.
 */
const BEAM_CHAIN_WEIGHT = {
  ...BEAM_WEIGHT,
  cov: 23.262894436874753,
  add: 2.327309765610603,
  ownQ: 1.003790699853442,
  base: 0,
  anch: 1.1250476934103188,
  anchMax: 0.0021175742565714196,
  title: 2.843907792659582,
  direct: 0,
  hits: 0.4376352676372444,
  path: 11.073297854080314,
  rareB: 7.016211108684648,
  rareDeg: 0.1429409993390528,
  deg: 0.747858561575126,
  edgeSum: 2.054375111221101,
  edgeMax: 0.07946775705563547,
  edgeMin: 0,
  edgeCnt: 2.1817552170606094,
  edgeAvg: 0,
  slotEdge: 1.4493900981515355,
  size: 0,
  size2: 0.09014469418188886,
  ownQAvg: 0,
  dup: 0.4946923936312903,
  dupPairs: 0.2844067292624461,
  mstSum: 0.5112546223147459,
  mstMin: 1.168004479855334,
  mstGeo: 1.9696442410461024,
  mstAvg: 0.4626495272647926,
} as const;

const BEAM_COMPLEMENTARY_WEIGHT = {
  ...BEAM_CHAIN_WEIGHT,
  cov: 16.56901397800515,
  add: 1.6497212691519194,
  ownQ: 0.37834583010605727,
  base: 0,
  anch: 1.3188931727812083,
  anchMax: 0,
  title: 2.9061719967160475,
  direct: 0,
  hits: 0.4376352676372444,
  path: 8.156660441002234,
  rareB: 4.785297913054651,
  rareDeg: 0.1931656979113023,
  deg: 0.747858561575126,
  edgeSum: 0.99661005584293,
  edgeMax: 0,
  edgeMin: 0,
  edgeCnt: 0.5039455774436719,
  edgeAvg: 0.03667627544481468,
  slotEdge: 1.3934942381770643,
  size: 0.0016811805580068916,
  size2: 0.1354927081146527,
  ownQAvg: 0,
  dup: 0.8280121232489244,
  dupPairs: 0.418142942081816,
  mstSum: 0.44621397197051355,
  mstMin: 1.202917999337961,
  mstGeo: 1.1863587066561196,
  mstAvg: 0.19895075444579235,
  qcovC: 0.007871621444661216,
  anchorPathMax: 0.03631310700303283,
  beamWidth: 22,
  branch: 23,
} as const;

const BEAM_WEIGHT_EDGE_HEAVY = {
  ...BEAM_WEIGHT,
  edgeSum: 4.8,
  deg: 0.8,
  beamWidth: 24,
  branch: 40,
} as const;

const CHAIN_PROFILE_SLOT_COVERAGE_THRESHOLD = 0.28;

interface BeamNodeState {
  id: string;
  titleText: string;
  mask: number;
  qcov: number;
  base: number;
  direct: number;
  titleMatch: number;
  anchor: number;
  path: number;
  hits: number;
  rareBridge: number;
  rareDeg: number;
  deg: number;
  qcovC: number;
  titleCov: number;
  bm25: number;
  anchorPath: number;
}

interface BeamSetFeature {
  cov: number;
  add: number;
  ownQ: number;
  base: number;
  anch: number;
  anchMax: number;
  titleCnt: number;
  directCnt: number;
  hits: number;
  path: number;
  ppr: number;
  rareB: number;
  rareDeg: number;
  deg: number;
  edgeSum: number;
  edgeMax: number;
  edgeMin: number;
  edgeCount: number;
  edgeAvg: number;
  slotEdge: number;
  dupExtra: number;
  dupPairs: number;
  mstSum: number;
  mstMin: number;
  mstGeo: number;
  titleCov: number;
  qcovC: number;
  bm25: number;
  anchorPathSum: number;
  anchorPathMax: number;
  edgeSqSum: number;
  n: number;
}

const TOKEN_SET_FOR_BEAM_CACHE = new Map<string, Set<string>>();
const TOKEN_SET_FOR_BEAM_CACHE_LIMIT = 8_192;

function tokenSetForBeam(text: string): Set<string> {
  const cached = TOKEN_SET_FOR_BEAM_CACHE.get(text);
  if (cached !== undefined) return cached;
  const out = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const stem = retrievalStem(match[0]);
    if (stem.length > 0 && !isRetrievalStopword(stem)) out.add(stem);
  }
  if (TOKEN_SET_FOR_BEAM_CACHE.size >= TOKEN_SET_FOR_BEAM_CACHE_LIMIT) {
    const oldest = TOKEN_SET_FOR_BEAM_CACHE.keys().next().value;
    if (oldest !== undefined) TOKEN_SET_FOR_BEAM_CACHE.delete(oldest);
  }
  TOKEN_SET_FOR_BEAM_CACHE.set(text, out);
  return out;
}

export function selectBridgeBeamOrder(input: SelectBridgeBeamInput): string[] {
  const documents = input.documents.filter((doc) => doc.id.length > 0);
  const poolIds = documents.map((doc) => doc.id);
  if (poolIds.length === 0) return [];
  const topK = Math.max(1, Math.min(5, Math.floor(input.topK ?? 5)));
  const queryStems = [
    ...new Set(
      (input.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
        .map((word) => retrievalStem(word))
        .filter((word) => word.length > 0 && !isRetrievalStopword(word)),
    ),
  ];
  const nodeTokens = new Map<string, Set<string>>();
  const docIds = new Set<string>();
  for (const doc of documents) {
    nodeTokens.set(doc.id, tokenSetForBeam(doc.text));
    docIds.add(doc.id);
  }

  // Pool-local IDF over query stems.
  const idf = new Map<string, number>();
  const idfTotalRaw = (() => {
    let total = 0;
    for (const stem of queryStems) {
      let df = 0;
      for (const doc of documents) {
        if (nodeTokens.get(doc.id)?.has(stem)) df += 1;
      }
      const weight = Math.log2((documents.length + 2) / (df + 1)) + 0.25;
      idf.set(stem, weight);
      total += weight;
    }
    return total;
  })();
  const idfTotal = idfTotalRaw > 0 ? idfTotalRaw : 1;

  const masks = new Map<string, number>();
  const qcov = new Map<string, number>();
  for (const doc of documents) {
    const tokens = nodeTokens.get(doc.id);
    if (tokens === undefined) continue;
    let mask = 0;
    let covered = 0;
    for (let qi = 0; qi < queryStems.length; qi += 1) {
      const stem = queryStems[qi] as string;
      if (!tokens.has(stem)) continue;
      mask |= 1 << qi;
      covered += idf.get(stem) ?? 0;
    }
    masks.set(doc.id, mask);
    qcov.set(doc.id, covered / idfTotal);
  }

  const totalDocs = Math.max(1, input.graph.docs.size);
  const hubCap = Math.max(8, Math.min(40, Math.ceil(0.13 * totalDocs)));
  const keyMap = new Map<string, Array<[number, number]>>();
  for (let index = 0; index < documents.length; index += 1) {
    const id = poolIds[index] as string;
    const graphDoc = input.graph.docs.get(id);
    if (graphDoc === undefined) continue;
    for (const [key, weight] of graphDoc.keys) {
      if (key.startsWith("~")) continue;
      const df = input.graph.keyDocs.get(key)?.length ?? 0;
      if (df < 2 || df > hubCap) continue;
      let list = keyMap.get(key);
      if (list === undefined) {
        list = [];
        keyMap.set(key, list);
      }
      list.push([index, weight]);
    }
  }
  const adjacency: Array<Map<number, number>> = Array.from(
    { length: documents.length },
    () => new Map<number, number>(),
  );
  for (const [key, list] of keyMap) {
    if (list.length < 2 || list.length > 32) continue;
    const df = input.graph.keyDocs.get(key)?.length ?? 0;
    if (df < 2) continue;
    const damp = Math.pow(1 / Math.log2(df + 2), 2);
    const phraseBoost = key.includes(" ") ? 1.25 : 1;
    for (let a = 0; a < list.length; a += 1) {
      const left = list[a] as [number, number];
      const leftIndex = left[0];
      for (let b = a + 1; b < list.length; b += 1) {
        const right = list[b] as [number, number];
        const rightIndex = right[0];
        if (leftIndex === rightIndex) continue;
        const strength =
          Math.min(1, left[1] / 2) *
          Math.min(1, right[1] / 2) *
          damp *
          phraseBoost;
        if (!(strength > 0)) continue;
        const previous = adjacency[leftIndex]?.get(rightIndex) ?? 0;
        if (strength > previous) {
          adjacency[leftIndex]?.set(rightIndex, strength);
          adjacency[rightIndex]?.set(leftIndex, strength);
        }
      }
    }
  }

  const corpusDf = new Map<string, number>();
  for (const stem of queryStems) {
    let df = 0;
    for (const graphDoc of input.graph.docs.values()) {
      if (graphDoc.tokens.has(stem)) df += 1;
    }
    corpusDf.set(stem, df);
  }
  const corpusIdf = new Map<string, number>();
  let corpusTotalRaw = 0;
  for (const stem of queryStems) {
    const df = corpusDf.get(stem) ?? 0;
    const weight = Math.log2((totalDocs + 2) / (df + 1)) + 0.25;
    corpusIdf.set(stem, weight);
    corpusTotalRaw += weight;
  }
  const corpusTotal = corpusTotalRaw > 0 ? corpusTotalRaw : 1;
  const titleTokenMap = new Map<string, Set<string>>();
  const tfMap = new Map<string, Map<string, number>>();
  const docLenMap = new Map<string, number>();
  let totalLen = 0;
  for (const doc of documents) {
    const titleText = guessPassageTitle(doc.text).title || doc.id;
    titleTokenMap.set(doc.id, tokenSetForBeam(titleText));
    const counts = new Map<string, number>();
    let len = 0;
    for (const match of doc.text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
      len += 1;
      const stem = retrievalStem(match[0]);
      if (stem.length === 0 || isRetrievalStopword(stem)) continue;
      counts.set(stem, (counts.get(stem) ?? 0) + 1);
    }
    tfMap.set(doc.id, counts);
    docLenMap.set(doc.id, len);
    totalLen += len;
  }
  const averageDocLen = totalLen / Math.max(1, documents.length);
  const nodeQcovC = new Map<string, number>();
  const nodeTitleCov = new Map<string, number>();
  const nodeBm25 = new Map<string, number>();
  for (const doc of documents) {
    const tokens = nodeTokens.get(doc.id) ?? new Set<string>();
    const titleTokens = titleTokenMap.get(doc.id) ?? new Set<string>();
    const counts = tfMap.get(doc.id) ?? new Map<string, number>();
    const length = docLenMap.get(doc.id) ?? 1;
    let covC = 0;
    let titleW = 0;
    let bm25 = 0;
    for (const stem of queryStems) {
      if (tokens.has(stem)) covC += corpusIdf.get(stem) ?? 0;
      if (titleTokens.has(stem)) titleW += idf.get(stem) ?? 0;
      const tf = counts.get(stem) ?? 0;
      if (tf > 0) {
        const idfC = corpusIdf.get(stem) ?? 0;
        bm25 +=
          idfC *
          ((tf * 2.2) /
            (tf + 1.2 * (0.25 + (0.75 * length) / Math.max(1, averageDocLen))));
      }
    }
    nodeQcovC.set(doc.id, covC / corpusTotal);
    nodeTitleCov.set(doc.id, titleW / idfTotal);
    nodeBm25.set(doc.id, bm25 / corpusTotal);
  }

  const maxExpansionPathScore =
    Number.isFinite(input.maxExpansionPathScore) && input.maxExpansionPathScore > 0
      ? input.maxExpansionPathScore
      : 1;
  const nodeState = new Map<string, BeamNodeState>();
  for (let index = 0; index < documents.length; index += 1) {
    const doc = documents[index] as BridgeBeamDocument;
    const record = doc.record;
    const parsedTitle = guessPassageTitle(doc.text).title;
    const titleText = parsedTitle.length > 0 ? parsedTitle : doc.id;
    let edgeCount = adjacency[index]?.size ?? 0;
    let rareDegCount = 0;
    for (const strength of adjacency[index]?.values() ?? []) {
      if (strength >= 0.15) rareDegCount += 1;
    }
    if (edgeCount > 20) edgeCount = 20;
    if (rareDegCount > 8) rareDegCount = 8;
    nodeState.set(doc.id, {
      id: doc.id,
      titleText,
      mask: masks.get(doc.id) ?? 0,
      qcov: qcov.get(doc.id) ?? 0,
      base: Number.isFinite(doc.baseScore) ? Math.max(0, doc.baseScore) : 0,
      direct: record?.directAnchor === true && (record.anchorScore ?? 0) >= 0.55 ? 1 : 0,
      titleMatch: record?.titleMatch === true ? 1 : 0,
      anchor: Math.min(1, (record?.anchorScore ?? 0) / 1.5),
      path: Math.max(0, (record?.pathScore ?? 0) / maxExpansionPathScore),
      hits: Math.min(1, ((record?.clusterHits ?? 1) - 1) / 4),
      rareBridge:
        (record?.bridgeDf ?? 0) >= 2 && (record?.bridgeDf ?? 0) <= 8 ? 1 : 0,
      deg: edgeCount / 20,
      rareDeg: rareDegCount / 8,
      qcovC: nodeQcovC.get(doc.id) ?? 0,
      titleCov: nodeTitleCov.get(doc.id) ?? 0,
      bm25: nodeBm25.get(doc.id) ?? 0,
      anchorPath: 0,
    });
  }

  const indexById = new Map<string, number>();
  for (let index = 0; index < poolIds.length; index += 1) {
    indexById.set(poolIds[index] as string, index);
  }

  const anchorCandidates = documents
    .filter(
      (doc) =>
        doc.record?.directAnchor === true && (doc.record.anchorScore ?? 0) >= 0.55,
    )
    .sort((left, right) => {
      const anchorDiff =
        (right.record?.anchorScore ?? 0) - (left.record?.anchorScore ?? 0);
      if (anchorDiff !== 0) return anchorDiff;
      const baseDiff = right.baseScore - left.baseScore;
      if (baseDiff !== 0) return baseDiff;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
  const fallbackSlot = documents
    .slice()
    .sort((left, right) => {
      const baseDiff = right.baseScore - left.baseScore;
      if (baseDiff !== 0) return baseDiff;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    })[0];
  const slotOneId = anchorCandidates[0]?.id ?? fallbackSlot?.id ?? poolIds[0]!;
  if (!docIds.has(slotOneId)) return poolIds.slice(0, topK);
  const slotOneIndex = indexById.get(slotOneId) as number;

  // Max-product path strength from the slot-one anchor through pool edges.
  {
    const n = documents.length;
    const dist = new Array<number>(n).fill(0);
    dist[slotOneIndex] = 1;
    for (let iteration = 0; iteration < 6; iteration += 1) {
      let changed = false;
      for (let i = 0; i < n; i += 1) {
        const base = dist[i] ?? 0;
        if (base <= 0) continue;
        for (const [j, strength] of adjacency[i] ?? []) {
          const candidate = base * strength;
          if (candidate > (dist[j] ?? 0) + 1e-12) {
            dist[j] = candidate;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    let maxDist = 0;
    for (const value of dist) if (value > maxDist) maxDist = value;
    for (let i = 0; i < n; i += 1) {
      const id = poolIds[i] as string;
      const node = nodeState.get(id);
      if (node !== undefined) {
        node.anchorPath = maxDist > 0 ? Math.pow((dist[i] ?? 0) / maxDist, 0.25) : 0;
      }
    }
  }

  const edgeOf = (leftId: string, rightId: string): number => {
    const left = indexById.get(leftId);
    const right = indexById.get(rightId);
    if (left === undefined || right === undefined) return 0;
    return adjacency[left]?.get(right) ?? 0;
  };

  const featuresOf = (ids: readonly string[]): BeamSetFeature => {
    let mask = 0;
    let ownQ = 0;
    let base = 0;
    let anch = 0;
    let anchMax = 0;
    let titleCnt = 0;
    let directCnt = 0;
    let hits = 0;
    let path = 0;
    let rareB = 0;
    let rareDeg = 0;
    let deg = 0;
    let qcovC = 0;
    let titleCov = 0;
    let bm25 = 0;
    let anchorPathSum = 0;
    let anchorPathMax = 0;
    for (const id of ids) {
      const node = nodeState.get(id);
      if (node === undefined) continue;
      mask |= node.mask;
      ownQ += node.qcov;
      base += node.base;
      anch += node.anchor;
      if (node.anchor > anchMax) anchMax = node.anchor;
      titleCnt += node.titleMatch;
      directCnt += node.direct;
      hits += node.hits;
      path += node.path;
      rareB += node.rareBridge;
      rareDeg += node.rareDeg;
      deg += node.deg;
      qcovC += node.qcovC;
      titleCov += node.titleCov;
      bm25 += node.bm25;
      anchorPathSum += node.anchorPath;
      if (node.anchorPath > anchorPathMax) anchorPathMax = node.anchorPath;
    }
    let unionWeight = 0;
    for (let qi = 0; qi < queryStems.length; qi += 1) {
      if (mask & (1 << qi)) unionWeight += idf.get(queryStems[qi] as string) ?? 0;
    }
    const cov = unionWeight / idfTotal;
    const slotMask = masks.get(slotOneId) ?? 0;
    const addMask = mask & ~slotMask;
    let addWeight = 0;
    for (let qi = 0; qi < queryStems.length; qi += 1) {
      if (addMask & (1 << qi)) addWeight += idf.get(queryStems[qi] as string) ?? 0;
    }
    const add = addWeight / idfTotal;

    let edgeSum = 0;
    let edgeSqSum = 0;
    let edgeMax = 0;
    let edgeMin = 1;
    let edgeCount = 0;
    for (let a = 0; a < ids.length; a += 1) {
      for (let b = a + 1; b < ids.length; b += 1) {
        const strength = edgeOf(ids[a] as string, ids[b] as string);
        edgeSum += strength;
        edgeSqSum += strength * strength;
        if (strength > edgeMax) edgeMax = strength;
        if (strength > 0) edgeCount += 1;
        if (strength < edgeMin) edgeMin = strength;
      }
    }
    const pairs = (ids.length * (ids.length - 1)) / 2;
    const edgeAvg = pairs > 0 ? edgeSum / pairs : 0;

    const titleCounts = new Map<string, number>();
    for (const id of ids) {
      const title = nodeState.get(id)?.titleText ?? id;
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    }
    let dupExtra = 0;
    let dupPairs = 0;
    for (const count of titleCounts.values()) {
      if (count > 1) {
        dupExtra += count - 1;
        dupPairs += (count * (count - 1)) / 2;
      }
    }

    // Maximum spanning tree (Prim) over selected pair edges.
    let mstSum = 0;
    let mstMin = Number.POSITIVE_INFINITY;
    let mstProduct = 1;
    let mstEdges = 0;
    if (ids.length >= 2) {
      const inTree = new Set<number>([0]);
      const best = new Array<number>(ids.length).fill(-1);
      best[0] = 0;
      for (let j = 1; j < ids.length; j += 1) {
        best[j] = edgeOf(ids[0] as string, ids[j] as string);
      }
      for (let step = 1; step < ids.length; step += 1) {
        let bestIndex = -1;
        let bestWeight = -1;
        for (let j = 0; j < ids.length; j += 1) {
          if (inTree.has(j)) continue;
          const value = best[j] ?? -1;
          if (value > bestWeight) {
            bestWeight = value;
            bestIndex = j;
          }
        }
        if (bestIndex < 0) break;
        inTree.add(bestIndex);
        mstSum += bestWeight;
        if (bestWeight < mstMin) mstMin = bestWeight;
        mstProduct *= Math.max(0.001, bestWeight);
        mstEdges += 1;
        for (let j = 0; j < ids.length; j += 1) {
          if (inTree.has(j)) continue;
          const candidate = edgeOf(ids[bestIndex] as string, ids[j] as string);
          if (candidate > (best[j] ?? -1)) best[j] = candidate;
        }
      }
      if (!Number.isFinite(mstMin)) mstMin = 0;
      mstProduct = Math.pow(mstProduct, 1 / Math.max(1, mstEdges));
    }

    let slotEdge = 0;
    for (const id of ids) {
      if (id === slotOneId) continue;
      slotEdge += edgeOf(id, slotOneId);
    }
    return {
      cov,
      add,
      ownQ,
      base,
      anch,
      anchMax,
      titleCnt,
      directCnt,
      hits,
      path,
      ppr: 0,
      rareB,
      rareDeg,
      deg,
      edgeSum,
      edgeMax,
      edgeMin: edgeMin === 1 && edgeCount === 0 ? 0 : edgeMin,
      edgeCount,
      edgeAvg,
      slotEdge,
      dupExtra,
      dupPairs,
      mstSum,
      mstMin,
      mstGeo: mstProduct,
      titleCov,
      qcovC,
      bm25,
      anchorPathSum,
      anchorPathMax,
      edgeSqSum,
      n: ids.length,
    };
  };

  const slotCoverage = qcov.get(slotOneId) ?? 0;
  const queryWordCount = (input.query.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  const ofCount = (input.query.match(/\bof\b/gi) ?? []).length;
  const routeStats = input.expansionStats;
  let directAnchorCount = 0;
  let meetRecords = 0;
  let topAnchorScore = 0;
  for (const doc of documents) {
    const record = doc.record;
    if (record === undefined) continue;
    if (record.directAnchor === true && (record.anchorScore ?? 0) >= 0.55) {
      directAnchorCount += 1;
    }
    if ((record.meetPathIds?.length ?? 0) > 0) meetRecords += 1;
    if ((record.anchorScore ?? 0) > topAnchorScore) {
      topAnchorScore = record.anchorScore ?? 0;
    }
  }
  if (routeStats !== undefined) {
    directAnchorCount = routeStats.directAnchors;
    meetRecords = routeStats.meetRecords;
    topAnchorScore = routeStats.topAnchorScore;
  }
  const deepBridgeStyle =
    queryWordCount >= 23 ||
    ofCount >= 4 ||
    directAnchorCount >= 8 ||
    (queryWordCount >= 20 && meetRecords === 0 && topAnchorScore >= 1.5);
  const edgeHeavyStyle =
    deepBridgeStyle &&
    slotCoverage >= CHAIN_PROFILE_SLOT_COVERAGE_THRESHOLD &&
    queryWordCount <= 22 &&
    meetRecords === 0 &&
    topAnchorScore >= 2.0;
  const profile = deepBridgeStyle
    ? slotCoverage < CHAIN_PROFILE_SLOT_COVERAGE_THRESHOLD
      ? BEAM_CHAIN_WEIGHT
      : edgeHeavyStyle
        ? BEAM_WEIGHT_EDGE_HEAVY
        : BEAM_WEIGHT
    : BEAM_COMPLEMENTARY_WEIGHT;
  const profileBeamWidth = profile.beamWidth;
  const profileBranch = profile.branch;
  const setScore = (feature: BeamSetFeature): number =>
    profile.cov * feature.cov +
    profile.add * feature.add +
    profile.ownQ * feature.ownQ +
    profile.base * feature.base +
    profile.anch * feature.anch +
    profile.anchMax * feature.anchMax +
    profile.title * feature.titleCnt +
    profile.direct * feature.directCnt +
    profile.hits * feature.hits +
    profile.path * feature.path +
    profile.ppr * feature.ppr +
    profile.rareB * feature.rareB +
    profile.rareDeg * feature.rareDeg +
    profile.deg * feature.deg +
    profile.edgeSum * feature.edgeSum +
    profile.edgeMax * feature.edgeMax +
    profile.edgeMin * feature.edgeMin +
    profile.edgeCnt * feature.edgeCount +
    profile.edgeAvg * feature.edgeAvg +
    profile.slotEdge * feature.slotEdge +
    profile.size * feature.n +
    profile.size2 * feature.n * feature.n +
    profile.ownQAvg * (feature.ownQ / Math.max(1, feature.n)) -
    profile.dup * feature.dupExtra -
    profile.dupPairs * feature.dupPairs +
    profile.mstSum * feature.mstSum +
    profile.mstMin * feature.mstMin +
    profile.mstGeo * feature.mstGeo +
    profile.mstAvg * (feature.mstSum / Math.max(1, feature.n - 1)) +
    profile.titleCov * feature.titleCov +
    profile.qcovC * feature.qcovC +
    profile.bm25 * feature.bm25 +
    profile.anchorPathSum * feature.anchorPathSum +
    profile.anchorPathMax * feature.anchorPathMax +
    profile.edgeSqSum * feature.edgeSqSum;

  interface BeamState {
    ids: string[];
    set: Set<string>;
    mask: number;
    score: number;
  }
  let states: BeamState[] = [
    {
      ids: [slotOneId],
      set: new Set<string>([slotOneId]),
      mask: masks.get(slotOneId) ?? 0,
      score: setScore(featuresOf([slotOneId])),
    },
  ];
  for (let step = 1; step < 5; step += 1) {
    const nextStates: BeamState[] = [];
    for (const state of states) {
      const neighborEdge = new Map<string, number>();
      for (const selectedId of state.ids) {
        const selectedIndex = indexById.get(selectedId);
        if (selectedIndex === undefined) continue;
        for (const [neighborIndex, strength] of adjacency[selectedIndex] ?? []) {
          const candidateId = poolIds[neighborIndex] as string;
          if (state.set.has(candidateId)) continue;
          neighborEdge.set(candidateId, strength);
        }
      }
      if (neighborEdge.size === 0) continue;
      const ranked = [...neighborEdge.entries()]
        .map(([id, strength]) => {
          const node = nodeState.get(id);
          return {
            id,
            rough:
              strength +
              0.8 * (node?.qcov ?? 0) +
              0.3 * (node?.direct ?? 0) +
              0.3 * (node?.titleMatch ?? 0),
          };
        })
        .sort((left, right) =>
          right.rough - left.rough || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
        )
        .slice(0, profileBranch);
      for (const { id } of ranked) {
        const ids = [...state.ids, id];
        const set = new Set(state.set);
        set.add(id);
        nextStates.push({
          ids,
          set,
          mask: state.mask | (masks.get(id) ?? 0),
          score: setScore(featuresOf(ids)),
        });
      }
    }
    nextStates.sort((left, right) => {
      const diff = right.score - left.score;
      if (diff !== 0) return diff;
      const leftKey = left.ids.join(">");
      const rightKey = right.ids.join(">");
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
    const seen = new Set<string>();
    states = [];
    for (const state of nextStates) {
      const key = [...state.ids].sort().join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      states.push(state);
      if (states.length >= profileBeamWidth) break;
    }
    if (states.length === 0) break;
  }
  states.sort((left, right) => {
    const diff = right.score - left.score;
    if (diff !== 0) return diff;
    const leftKey = left.ids.join(">");
    const rightKey = right.ids.join(">");
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const chosen = states[0]?.ids.slice(0, topK) ?? [slotOneId];
  const chosenSet = new Set(chosen);
  const order = [...chosen];
  for (const id of poolIds) {
    if (chosenSet.has(id)) continue;
    order.push(id);
  }
  return order;
}
