/**
 * Spec 24 §§2, 6 — profile-conditioned default packed sufficiency.
 *
 * Evaluates the FINAL serialized/packed visible evidence only: no labels,
 * categories, URI hints, clocks, environment or random source are consulted.
 */
import {
  buildQueryEvidenceProfile,
  contentSupportsCodeSurface,
  contentSupportsExplicitVersion,
  detectQueryLanguage,
  extractCodeAnchors,
  extractCodeSurfaces,
  extractExplicitVersionPhrases,
  isBoilerplateToken,
  isCrossLingualQuery,
  isSiblingCode,
  isSiblingCodeSurface,
  isWorkspaceFilenameStem,
  normalizeWordToken,
  tokenMorphologicalRoots,
  tokensAreMorphologicallyEqual,
  type CodeAnchor,
} from "./abstention-gate.ts";
import {
  extractBilingualAnchors,
  foldMultilingualSurface,
  tokensShareCognate,
} from "./bilingual-anchor.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

/**
 * Highest caller `minRelevance` still treated as the untouched product default
 * route (the benchmark's frozen default floor). A stricter explicit caller
 * threshold is an authority and keeps the calibrated threshold path separate.
 */
export const DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING = 0.02;

export function isUntouchedDefaultThreshold(
  minRelevance: number | undefined,
): boolean {
  return (
    minRelevance === undefined ||
    !Number.isFinite(minRelevance) ||
    minRelevance <= DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING + 1e-9
  );
}

export type DefaultRetrievalProfile =
  | "hash_cpu"
  | "hash_neural_rerank"
  | "dense_neural"
  | "graph_enriched";

export type DefaultSufficiencyOutcome = "sufficient" | "abstain" | "partial_support";

export type DefaultSufficiencyReasonCode =
  | "sufficient"
  | "empty_query"
  | "empty_evidence"
  | "invalid_temporal_window"
  | "missing_entity_anchor"
  | "near_homonym_mismatch"
  | "insufficient_premise_support"
  | "unsupported_cross_lingual_match"
  | "missing_bridge_hop"
  | "ambiguous_query";

export interface DefaultPackedItemInput {
  id?: string;
  content?: string;
  text?: string;
  serialized?: string;
  excerpt?: string;
  quote?: string;
  type?: string;
  standing?: string;
  contestedAlternatives?: readonly unknown[];
  contested?: boolean;
  validAt?: number | string | Date | null;
  invalidAt?: number | string | Date | null;
  validFrom?: number | string | Date | null;
  validTo?: number | string | Date | null;
  superseded?: boolean;
  stale?: boolean;
  invalid?: boolean;
  derivedFrom?: readonly string[];
  citations?: ReadonlyArray<{ evidenceId?: string; sourceUri?: string }>;
  [key: string]: unknown;
}

export type DefaultPackedItem = DefaultPackedItemInput | string;

export interface DefaultPackedSufficiencyInput {
  query: string;
  profile?: DefaultRetrievalProfile | string;
  retrievalProfile?: DefaultRetrievalProfile | string;
  items?: readonly DefaultPackedItem[];
  packedItems?: readonly DefaultPackedItem[];
  visibleItems?: readonly DefaultPackedItem[];
  serializedEvidence?: readonly DefaultPackedItem[] | string;
  evidence?: readonly DefaultPackedItem[];
  asOf?: number | string | Date;
  asOfValid?: number | string | Date;
  now?: number | string | Date;
  crossLingualLikely?: boolean;
  conflictVisible?: boolean;
  multiHopLikely?: boolean;
  bridgedEvidence?: boolean;
  queryExpansions?: readonly string[];
  /** Large ranked-list request: multiple matching subjects are a ranking, not ambiguity. */
  allowAmbiguousKeywordList?: boolean;
  /**
   * Small live scope: ordinary short topic/keyword recalls tolerate ordinary
   * partial lexical overlap instead of being refused as unsupported premises.
   */
  smallCorpus?: boolean;
  [key: string]: unknown;
}

export interface DefaultSufficiencyDiagnostic {
  rule: "default_packed_sufficiency";
  applied: boolean;
  profile: DefaultRetrievalProfile;
  outcome: DefaultSufficiencyOutcome;
  reasonCode: DefaultSufficiencyReasonCode;
  itemCount: number;
  language: "en" | "de" | "unknown";
  crossLingual: boolean;
  conflictVisible: boolean;
  asOfApplied: boolean;
  entityAnchors: number;
  entityAnchorsMatched: number;
  requestedTargets: number;
  requestedTargetsMatched: number;
  endpointsTotal: number;
  endpointsGrounded: number;
  checks: {
    validity: "passed" | "failed" | "skipped";
    identity: "passed" | "failed" | "skipped";
    property: "passed" | "failed" | "skipped";
    bridge: "complete" | "partial" | "not_required";
  };
}

export interface DefaultPackedSufficiencyVerdict {
  sufficient: boolean;
  outcome: DefaultSufficiencyOutcome;
  reasonCode: DefaultSufficiencyReasonCode;
  diagnostic: DefaultSufficiencyDiagnostic;
}

const QUESTION_WORDS: ReadonlySet<string> = new Set([
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "is", "are", "was", "were", "does", "do", "did", "can", "could", "will",
  "would", "should", "must", "has", "have", "had", "tell", "show", "give",
  "list", "find", "name", "please", "compare", "explain", "describe",
  "summarize", "summarise", "check", "wer", "wann", "wo", "warum", "welche",
  "welcher", "welches", "welchen", "welchem", "womit", "wofür", "wodurch",
  "wieso", "weshalb", "ist", "sind", "war", "waren", "hat", "haben", "kann",
  "können", "muss", "müssen", "soll", "sollen", "gibt", "nenne", "zeige",
  "bitte", "wie",
]);

const QUESTIONS_PREDICATE_AUX: ReadonlySet<string> = new Set([
  "is", "are", "was", "were", "does", "do", "did", "can", "could", "will",
  "would", "should", "must", "has", "have", "had", "shall", "may", "might",
  "ist", "sind", "war", "waren", "hat", "haben", "kann", "können", "muss",
  "müssen", "soll", "sollen", "wird", "werden", "wurde", "wurden",
]);

const ARTICLES: ReadonlySet<string> = new Set([
  "the", "a", "an", "der", "die", "das", "den", "dem", "des", "ein", "eine",
  "einen", "einem", "einer", "eines",
]);

const PREPOSITION_BOUNDARY: ReadonlySet<string> = new Set([
  "for", "of", "in", "on", "about", "regarding", "concerning", "under", "from",
  "at", "by", "with", "to", "into", "over", "between", "among", "during",
  "für", "fur", "von", "vom", "zu", "zum", "zur", "auf", "aus", "bei", "beim",
  "nach", "über", "uber", "unter", "zwischen", "gegen", "ohne", "um", "durch",
  "seit", "bis",
]);

/**
 * Closed-class English/German finite auxiliaries, modals and copulas. Together
 * with general verb morphology and a subject-predicate positional rule these
 * locate the predicate boundary without any action-verb lexicon.
 */
const PREDICATE_AUXILIARIES: ReadonlySet<string> = new Set([
  "is", "are", "was", "were", "am", "be", "been", "being", "do", "does",
  "did", "done", "has", "have", "had", "having", "can", "could", "will",
  "would", "shall", "should", "may", "might", "must", "ought",
  "ist", "sind", "war", "waren", "sein", "gewesen", "wird", "werden",
  "wurde", "wurden", "hat", "haben", "hatte", "hatten", "kann", "können",
  "konnte", "konnten", "muss", "müssen", "musste", "soll", "sollen",
  "sollte", "will", "wollen", "wollte", "darf", "dürfen", "mag", "mögen",
  "lässt", "lassen",
]);

/** General nominal/derivational endings that are not finite verbs. */
const PREDICATE_NOUN_SUFFIXES: ReadonlyArray<string> = [
  "tion", "sion", "ion", "ment", "ness", "ities", "ity", "ty", "ance",
  "ence", "ship", "hood", "ism", "ist", "age", "ure", "ing", "logy",
  "ics", "sis", "us", "ss", "er", "or", "al", "el", "cy",
];

function isPredicateNounLike(token: string): boolean {
  for (const suffix of PREDICATE_NOUN_SUFFIXES) {
    if (token.length > suffix.length && token.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * Strictly general English/German finite-predicate morphology: closed-class
 * auxiliaries plus general verb endings (`-s/-es/-ed/-ing`, verbal `-ate`,
 * `-ize/-ise/-ify`; German `-t/-te/-ten/-st/-et` for German queries). Nominal
 * suffix shapes are excluded so noun-phrase tokens are not mistaken for verbs.
 */
function isGeneralPredicateBoundary(
  token: string,
  language: "en" | "de" | "unknown",
): boolean {
  if (PREDICATE_AUXILIARIES.has(token)) return true;
  if (token.length < 4) return false;
  if (isPredicateNounLike(token)) return false;
  if (
    /(?:s|es|ed|ing|ate|ize|ise|ify)$/u.test(token) &&
    !/(?:ss|us|is|ous)$/u.test(token)
  ) {
    return true;
  }
  if (language === "de" && /(?:t|te|ten|st|et|iren|iert)$/u.test(token)) return true;
  return false;
}

const FRAMING_WORDS: ReadonlySet<string> = new Set([
  "raise", "raises", "raised", "increase", "increases", "decrease", "decreases",
  "cause", "causes", "caused", "affect", "affects", "affected", "reduce",
  "reduces", "reduced", "standard", "normal", "regular", "default", "typical",
  "ship", "ships", "shipped", "leave", "leaves", "last", "lasts", "run", "runs",
  "work", "works", "apply", "applies", "applied", "need", "needs", "require",
  "requires", "required", "take", "takes", "make", "makes", "give", "gives",
  "say", "says", "tell", "tells", "change", "changes", "happen", "happens",
  "start", "starts", "end", "ends", "include", "includes", "contain", "contains",
  "provide", "provides", "offer", "offers", "hold", "holds", "set", "sets",
  "open", "opens", "close", "closes", "cost", "costs", "pay", "pays", "own",
  "owns", "maintain", "maintains", "manage", "manages", "cover", "covers",
  "allow", "allows", "report", "reports", "show", "shows", "describe",
  "describes", "described", "determine", "determines", "decide", "decides",
  "govern", "governs", "regulate", "regulates", "use", "uses", "used", "using",
  "follow", "follows", "changed", "updated", "update", "updates", "long",
  "many", "much", "far", "often", "fast", "soon", "old", "big", "small",
  "high", "low", "early", "late", "frequently", "frequent", "play", "plays",
  "played", "depend", "depends", "depended", "decision", "decisions",
  "architecture", "active", "currently", "current", "named", "called",
  "available", "supported", "valid", "configured", "scheduled", "located",
  "based", "hosted", "stored", "filed", "kept", "belongs", "belong",
]);

const TEMPORAL_QUALIFIERS: ReadonlySet<string> = new Set([
  "current", "currently", "now", "latest", "recent", "recently", "today",
  "existing", "original", "originally", "previous", "previously", "often",
  "usually", "typically", "always", "never", "sometimes", "weekly", "daily",
  "nightly", "hourly", "monthly", "quarterly", "annually", "yearly", "annual",
]);

const BROAD_QUERY_CUES: ReadonlySet<string> = new Set([
  "main", "theme", "themes", "across", "all", "overview", "summary",
  "summarize", "summarise", "compare", "list", "risks", "key", "major",
  "overall", "highlights",
]);

const BROAD_FRAMING: ReadonlySet<string> = new Set([
  ...BROAD_QUERY_CUES,
  "programme", "program", "project", "projects", "report",
  "reports", "document", "documents", "workstream", "workstreams",
]);

const GERMAN_FRAMING: ReadonlySet<string> = new Set([
  "gilt", "gelten", "galt", "beträgt", "betragen", "lautet", "lauten", "besitzt",
  "verfügt", "erfolgt", "erfolgen", "handelt", "befindet", "liegt", "steht",
  "warum", "wieso", "weshalb", "wer", "wann", "wo", "wie", "hoch", "viel",
  "viele", "lange", "lang", "oft", "schnell", "gross", "groß", "stark",
]);

const STATE_ADJECTIVES: ReadonlySet<string> = new Set([
  "active", "current", "currently", "named", "called", "available", "supported",
  "valid", "configured", "scheduled", "located", "based", "hosted", "stored",
  "filed", "kept", "present", "open", "closed", "enabled", "disabled",
]);

const PROPERTY_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  [
    "fee", "fees", "cost", "costs", "price", "prices", "pricing", "charge",
    "charges", "fare", "fares", "tariff", "tariffs", "budget", "budgets",
    "expense", "expenses", "gebühr", "gebühren", "kosten", "kostet", "kostete",
    "preis", "preise",
  ],
  [
    "duration", "durations", "interval", "intervals", "period", "periods",
    "window", "windows", "lifetime", "dauer", "zeitraum", "frist", "retention",
    "retained", "retain", "retains",
  ],
  [
    "limit", "limits", "cap", "caps", "ceiling", "maximum", "max", "quota",
    "quotas", "threshold", "thresholds", "grenze", "höchstgrenze", "obergrenze",
  ],
  ["schedule", "schedules", "cadence", "frequency", "timing", "zeitplan", "rhythmus"],
  ["region", "regions", "location", "locations", "place", "site", "area", "zone", "standort", "ort"],
  ["owner", "owners", "owns", "owned", "principal", "belongs", "belong"],
  ["vendor", "vendors", "supplier", "suppliers", "provider", "providers"],
  [
    "reserve", "reserves", "reserved", "reservation", "reservations", "book",
    "books", "booking", "bookings", "reservieren", "reserviert", "reservierung",
    "reservierungsdauer",
  ],
];

const COMMON_CAPITALIZED: ReadonlySet<string> = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "english", "german", "europe",
  "european", "north", "south", "east", "west", "internet", "intranet",
]);

const RELATIVE_CONNECTORS: ReadonlySet<string> = new Set([
  "that", "which", "who", "whom", "whose", "when", "where", "while", "if",
  "unless", "whether", "used", "owned", "maintained", "holding",
  "overseeing", "covering", "depends",
]);

const MULTI_HOP_PHRASES: readonly (readonly string[])[] = [
  ["used", "by"], ["owned", "by"], ["maintained", "by"],
  ["managed", "by"], ["led", "by"], ["certified", "by"], ["reviewed", "by"],
  ["depends", "on"], ["reports", "to"], ["holding", "the"], ["overseeing", "the"],
];

const P59_CANONICAL_CACHE_LIMIT = 65_536;
const p59CanonicalCache = new Map<string, string>();

function canonicalToken(token: string): string {
  const raw = String(token ?? "");
  const cached = p59CanonicalCache.get(raw);
  if (cached !== undefined) return cached;
  const value = foldMultilingualSurface(raw).replace(/\s+/gu, "");
  if (p59CanonicalCache.size >= P59_CANONICAL_CACHE_LIMIT) p59CanonicalCache.clear();
  p59CanonicalCache.set(raw, value);
  return value;
}

const P59_OPEN_INTERROGATIVE_WORDS: ReadonlySet<string> = new Set([
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "is", "are", "was", "were", "does", "do", "did", "can", "could", "will",
  "would", "should", "must", "has", "have", "had", "wer", "wann", "wo",
  "warum", "wieso", "weshalb", "welche", "welcher", "welches", "welchen",
  "welchem", "womit", "wofür", "wodurch", "wie", "was", "ist", "sind",
  "hat", "haben", "kann", "können", "muss", "müssen", "soll", "sollen",
  "gibt", "nenne", "zeige", "bitte",
]);

function isP59OpenInterrogative(query: string): boolean {
  const normalized = String(query ?? "").normalize("NFKC").toLowerCase();
  if (/[?？]/u.test(normalized)) return true;
  return P59_OPEN_INTERROGATIVE_WORDS.has(normalized.match(/[\p{L}]+/u)?.[0] ?? "");
}

function isP59FirstPerson(query: string): boolean {
  return /\b(?:i|my|me|mine|we|our|ours|us)\b/iu.test(String(query ?? ""));
}

const WORD_UNIT_PATTERN = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;
const SIMPLE_WORD_PATTERN = /[\p{L}\p{N}]+/gu;

function unitTokens(text: string): string[] {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  WORD_UNIT_PATTERN.lastIndex = 0;
  return normalized.match(WORD_UNIT_PATTERN) ?? [];
}

function simpleTokens(text: string): string[] {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  SIMPLE_WORD_PATTERN.lastIndex = 0;
  return normalized.match(SIMPLE_WORD_PATTERN) ?? [];
}

const p59TokenPartsCache = new Map<string, string[]>();
const P59_TOKEN_PARTS_CACHE_LIMIT = 65_536;

function tokenParts(token: string): string[] {
  const raw = String(token ?? "");
  const cached = p59TokenPartsCache.get(raw);
  if (cached !== undefined) return cached;
  const normalized = raw.normalize("NFKC").toLowerCase();
  const parts: string[] = [];
  for (const part of normalized.match(SIMPLE_WORD_PATTERN) ?? []) {
    const folded = canonicalToken(part);
    if (folded.length > 0) parts.push(folded);
  }
  if (p59TokenPartsCache.size >= P59_TOKEN_PARTS_CACHE_LIMIT) p59TokenPartsCache.clear();
  p59TokenPartsCache.set(raw, parts);
  return parts;
}

const p59UnitsEquivalentCache = new Map<string, boolean>();
const P59_UNITS_EQUIVALENT_CACHE_LIMIT = 131_072;

function unitsEquivalent(left: string, right: string): boolean {
  const cacheKey = `${left}\u0000${right}`;
  const cached = p59UnitsEquivalentCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const a = canonicalToken(left);
  const b = canonicalToken(right);
  let result: boolean;
  if (a.length === 0 || b.length === 0) {
    result = false;
  } else if (a === b) {
    result = true;
  } else if (tokensAreMorphologicallyEqual(a, b)) {
    result = true;
  } else {
    const ap = tokenParts(left);
    const bp = tokenParts(right);
    result = ap.length > 0 && bp.length > 0 && ap.join("") === bp.join("");
  }
  if (p59UnitsEquivalentCache.size >= P59_UNITS_EQUIVALENT_CACHE_LIMIT) {
    p59UnitsEquivalentCache.clear();
  }
  p59UnitsEquivalentCache.set(cacheKey, result);
  return result;
}

function isSimpleInflection(left: string, right: string): boolean {
  if (left === right) return true;
  const pluralOf = (base: string): string[] => {
    const out = [`${base}s`, `${base}es`];
    if (base.endsWith("y")) out.push(`${base.slice(0, -1)}ies`);
    return out;
  };
  return pluralOf(left).includes(right) || pluralOf(right).includes(left);
}

function editDistanceAtMost(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array<number>(b.length + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return false;
    for (let j = 0; j <= b.length; j += 1) prev[j] = cur[j] ?? 0;
  }
  return (prev[b.length] ?? max + 1) <= max;
}

function commonPrefixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

function orthographicallySimilar(a: string, b: string): boolean {
  const left = canonicalToken(a);
  const right = canonicalToken(b);
  if (left.length < 4 || right.length < 4) return false;
  if (left === right) return true;
  if (editDistanceAtMost(left, right, left.length >= 7 && right.length >= 7 ? 2 : 1)) return true;
  const prefix = commonPrefixLength(left, right);
  return prefix >= 4 && Math.min(left.length, right.length) >= 5 && Math.abs(left.length - right.length) <= 2;
}

interface ContentPhrase {
  words: string[];
  parts: string[];
}

interface ContentEntityToken {
  word: string;
  canonical: string;
  unitIndex: number;
  sentenceInitial: boolean;
  inPhrase: boolean;
}

interface ContentModel {
  text: string;
  flat: string[];
  flatSet: Set<string>;
  uniqueFlat: string[];
  uniqueCanonical: string[];
  joinedFlat: Set<string>;
  tokens: string[];
  canonicalTokens: string[];
  canonicalSet: Set<string>;
  joinedUnits: Set<string>;
  codeSurfaces: string[];
  codeAnchors: CodeAnchor[];
  phrases: ContentPhrase[];
  entityTokens: ContentEntityToken[];
}

interface MorphWordInfo {
  stem: string;
  roots: ReadonlySet<string>;
  partsJoin: string;
}
const P59_MORPH_WORD_CACHE_LIMIT = 32_768;
const P59_SYNONYM_PEERS_CACHE_LIMIT = 16_384;
const morphWordInfoCache = new Map<string, MorphWordInfo>();
const morphStemToWords = new Map<string, string[]>();
const morphRootToWords = new Map<string, string[]>();
const morphPartsToWords = new Map<string, string[]>();

export function clearP59MorphCaches(): void {
  morphWordInfoCache.clear();
  morphStemToWords.clear();
  morphRootToWords.clear();
  morphPartsToWords.clear();
  p59SynonymPeersCache.clear();
  p59CognatePairCache.clear();
  p59ContentModelCache.clear();
}

function appendMorphWord(index: Map<string, string[]>, key: string, word: string): void {
  let list = index.get(key);
  if (list === undefined) {
    list = [word];
    index.set(key, list);
  } else if (!list.includes(word)) {
    list.push(word);
  }
}

function registerMorphWord(word: string): void {
  const canonWord = canonicalToken(word);
  if (morphWordInfoCache.has(canonWord)) return;
  if (morphWordInfoCache.size >= P59_MORPH_WORD_CACHE_LIMIT) {
    morphWordInfoCache.clear();
    morphStemToWords.clear();
    morphRootToWords.clear();
    morphPartsToWords.clear();
  }
  const normalized = normalizeWordToken(canonWord);
  const stem = retrievalStem(normalized);
  const roots = tokenMorphologicalRoots(canonWord);
  const partsJoin = tokenParts(canonWord).join("");
  const info: MorphWordInfo = { stem, roots, partsJoin };
  morphWordInfoCache.set(canonWord, info);
  appendMorphWord(morphStemToWords, stem, canonWord);
  for (const root of roots) appendMorphWord(morphRootToWords, root, canonWord);
  appendMorphWord(morphPartsToWords, partsJoin, canonWord);
}

const p59GroundedModelCache = new WeakMap<ContentModel, Map<string, boolean>>();
const p59SynonymModelCache = new WeakMap<ContentModel, Map<string, boolean>>();
const p59SynonymPeersCache = new Map<string, readonly string[]>();
const p59CognatePairCache = new Map<string, boolean>();
const P59_COGNATE_PAIR_CACHE_LIMIT = 131_072;

const P59_CONTENT_MODEL_CACHE_LIMIT = 512;
const p59ContentModelCache = new Map<string, ContentModel>();

function buildContentModel(text: string): ContentModel {
  const cacheKey = String(text ?? "");
  const cachedModel = p59ContentModelCache.get(cacheKey);
  if (cachedModel !== undefined) return cachedModel;
  const normalizedText = cacheKey.normalize("NFKC");
  const loweredText = normalizedText.toLowerCase();
  WORD_UNIT_PATTERN.lastIndex = 0;
  const tokens = loweredText.match(WORD_UNIT_PATTERN) ?? [];
  const canonicalTokens = tokens.map(canonicalToken);
  const canonicalSet = new Set(canonicalTokens);
  const joinedUnits = new Set<string>();
  for (let i = 0; i + 1 < canonicalTokens.length; i += 1) {
    joinedUnits.add(`${canonicalTokens[i]}${canonicalTokens[i + 1]}`);
  }
  SIMPLE_WORD_PATTERN.lastIndex = 0;
  const flat = (loweredText.match(SIMPLE_WORD_PATTERN) ?? []).map(canonicalToken);
  const flatSet = new Set(flat);
  const joinedFlat = new Set<string>();
  for (let i = 0; i + 1 < flat.length; i += 1) {
    joinedFlat.add(`${flat[i]}${flat[i + 1]}`);
  }

  const normalized = normalizedText;
  const rawPattern = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;
  const rawMatches: Array<{ raw: string; index: number; sentenceInitial: boolean }> = [];
  let previousEnd = 0;
  rawPattern.lastIndex = 0;
  for (const match of normalized.matchAll(rawPattern)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const between = normalized.slice(previousEnd, index);
    const sentenceInitial = rawMatches.length === 0 || /[.!?\n;:]/u.test(between);
    rawMatches.push({ raw, index, sentenceInitial });
    previousEnd = index + raw.length;
  }

  const rawToUnit = new Map<number, number>();
  let unitCursor = 0;
  for (let r = 0; r < rawMatches.length; r += 1) {
    const entry = rawMatches[r];
    if (entry === undefined) continue;
    const rawLower = entry.raw.toLowerCase();
    while (
      unitCursor < tokens.length &&
      rawLower !== tokens[unitCursor] &&
      !unitsEquivalent(entry.raw, tokens[unitCursor] as string)
    ) {
      unitCursor += 1;
      if (unitCursor >= tokens.length) break;
    }
    if (unitCursor < tokens.length) {
      rawToUnit.set(r, unitCursor);
      unitCursor += 1;
    }
  }

  const eligible = (raw: string): boolean => {
    if (raw.length < 2 || !/^\p{Lu}/u.test(raw)) return false;
    if (/^\p{Lu}+$/u.test(raw)) return false;
    const lower = raw.toLowerCase();
    if (isRetrievalStopword(lower) || QUESTION_WORDS.has(lower) || COMMON_CAPITALIZED.has(lower)) {
      return false;
    }
    return true;
  };

  const phrases: ContentPhrase[] = [];
  const entityTokens: ContentEntityToken[] = [];
  let run: Array<{ raw: string; rIndex: number }> = [];
  const flushRun = (): void => {
    if (run.length >= 2) {
      const words = run.map((entry) => canonicalToken(entry.raw));
      const parts = run.flatMap((entry) => tokenParts(entry.raw));
      if (parts.some((part) => /^\p{L}/u.test(part))) phrases.push({ words, parts });
    }
    for (const entry of run) {
      const tokenEntry = rawMatches[entry.rIndex];
      entityTokens.push({
        word: entry.raw.toLowerCase(),
        canonical: canonicalToken(entry.raw),
        unitIndex: rawToUnit.get(entry.rIndex) ?? 0,
        sentenceInitial: tokenEntry?.sentenceInitial === true,
        inPhrase: run.length >= 2,
      });
    }
    run = [];
  };
  rawMatches.forEach((entry, rIndex) => {
    if (eligible(entry.raw)) {
      if (run.length > 0) {
        const last = run[run.length - 1];
        if (last !== undefined) {
          const lastEntry = rawMatches[last.rIndex];
          const between = normalized.slice(
            (lastEntry?.index ?? 0) + (lastEntry?.raw.length ?? 0),
            entry.index,
          );
          if (/[.!?\n]/u.test(between)) flushRun();
        }
      }
      run.push({ raw: entry.raw, rIndex });
    } else {
      flushRun();
    }
  });
  flushRun();

  const uniqueFlat = [...flatSet];
  const uniqueCanonical = [...canonicalSet];
  for (const word of flatSet) registerMorphWord(word);
  for (const word of canonicalSet) registerMorphWord(word);
  const builtModel: ContentModel = {
    text,
    flat,
    flatSet,
    uniqueFlat,
    uniqueCanonical,
    joinedFlat,
    tokens,
    canonicalTokens,
    canonicalSet,
    joinedUnits,
    codeSurfaces: extractCodeSurfaces(text),
    codeAnchors: extractCodeAnchors(text),
    phrases,
    entityTokens,
  };
  if (p59ContentModelCache.size >= P59_CONTENT_MODEL_CACHE_LIMIT) {
    const oldest = p59ContentModelCache.keys().next().value;
    if (oldest !== undefined) p59ContentModelCache.delete(oldest);
  }
  p59ContentModelCache.set(cacheKey, builtModel);
  return builtModel;
}

function phraseExactInContent(parts: readonly string[], content: ContentModel): boolean {
  if (parts.length === 0) return false;
  const flat = content.flat;
  for (let start = 0; start + parts.length <= flat.length; start += 1) {
    let ok = true;
    let cursor = start;
    for (let offset = 0; offset < parts.length; offset += 1) {
      if (cursor < flat.length && flat[cursor] === "s" && offset > 0) cursor += 1;
      if (flat[cursor] !== parts[offset]) {
        ok = false;
        break;
      }
      cursor += 1;
    }
    if (ok) return true;
  }
  const joined = parts.join("");
  if (content.flatSet.has(joined) || content.joinedFlat.has(joined)) return true;
  return false;
}

function tokenExactInContent(canonical: string, content: ContentModel): boolean {
  if (canonical.length === 0) return false;
  if (content.canonicalSet.has(canonical)) return true;
  if (content.flatSet.has(canonical)) return true;
  if (content.joinedUnits.has(canonical) || content.joinedFlat.has(canonical)) return true;
  if (canonical.length >= 4) {
    for (const token of content.canonicalTokens) {
      if (token === canonical) return true;
    }
  }
  return false;
}

interface EntityGroup {
  kind: "code" | "phrase" | "token";
  label: string;
  codeValues: string[];
  parts: string[];
  tokens: string[];
  grounded: boolean;
  codeExact: boolean;
}

interface QueryModel {
  query: string;
  effectiveQuery: string;
  tokens: string[];
  contentTokens: string[];
  language: "en" | "de" | "unknown";
  profile: ReturnType<typeof buildQueryEvidenceProfile>;
  codeSurfaces: string[];
  codeAnchors: CodeAnchor[];
  explicitVersions: string[];
  properPhrases: string[][];
  properTokens: string[];
  entityGroups: EntityGroup[];
  questionKind:
    | "how_often" | "how_long" | "how_many" | "where" | "when" | "who"
    | "which" | "what" | "yes_no" | "broad" | "unknown";
  targetTokens: string[];
  targetAll: string[];
  actionTokens: string[];
  questionCueTokens: Set<string>;
  framingTokens: Set<string>;
  relational: boolean;
}

function isQuestionWord(token: string): boolean {
  return QUESTION_WORDS.has(token) || GERMAN_FRAMING.has(token);
}

function isFramingToken(token: string): boolean {
  return (
    isRetrievalStopword(token) || QUESTION_WORDS.has(token) || ARTICLES.has(token) ||
    FRAMING_WORDS.has(token) || TEMPORAL_QUALIFIERS.has(token) ||
    BROAD_FRAMING.has(token) || GERMAN_FRAMING.has(token) || isBoilerplateToken(token)
  );
}

function extractEnglishCapitalizedEntities(text: string): { phrases: string[][]; tokens: string[] } {
  const raw = text.normalize("NFKC");
  const pattern = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;
  const entries: Array<{ raw: string; lead: boolean; sentenceInitial: boolean; workspaceFile: boolean }> = [];
  let previousEnd = 0;
  for (const match of raw.matchAll(pattern)) {
    const value = match[0];
    const index = match.index ?? 0;
    const between = raw.slice(previousEnd, index);
    const sentenceInitial =
      entries.length === 0 || /[.!?\n;:]/u.test(between);
    const lower = value.toLowerCase();
    const precededBySlash = index > 0 && (raw[index - 1] === "/" || raw[index - 1] === "\\");
    const lastDot = value.lastIndexOf(".");
    const workspaceFile =
      lastDot > 0 &&
      isWorkspaceFilenameStem(value.slice(0, lastDot), value.slice(lastDot), precededBySlash);
    entries.push({
      raw: value,
      sentenceInitial,
      workspaceFile,
      lead:
        isQuestionWord(lower) || isRetrievalStopword(lower) ||
        COMMON_CAPITALIZED.has(lower) || ARTICLES.has(lower),
    });
    previousEnd = index + value.length;
  }
  const phrases: string[][] = [];
  const tokens: string[] = [];
  const eligible = (entry: { raw: string; workspaceFile: boolean }): boolean => {
    if (entry.workspaceFile) return false;
    if (entry.raw.length < 2 || !/^\p{Lu}/u.test(entry.raw)) return false;
    if (/^\p{Lu}+$/u.test(entry.raw)) return false;
    const lower = entry.raw.toLowerCase();
    return !isRetrievalStopword(lower) && !QUESTION_WORDS.has(lower) && !ARTICLES.has(lower) && !COMMON_CAPITALIZED.has(lower);
  };
  let run: string[] = [];
  const flush = (): void => {
    if (run.length >= 2) phrases.push([...run]);
    else if (run.length === 1) tokens.push(run[0] as string);
    run = [];
  };
  for (const entry of entries) {
    if (entry.sentenceInitial) flush();
    if (eligible(entry) && !entry.lead && !entry.sentenceInitial) run.push(entry.raw.toLowerCase());
    else flush();
  }
  flush();
  return { phrases, tokens };
}

function buildQueryModel(query: string, queryExpansions: readonly string[]): QueryModel {
  const effectiveQuery = queryExpansions.length > 0 ? `${query} ${queryExpansions.join(" ")}` : query;
  const language = detectQueryLanguage(query);
  const profile = buildQueryEvidenceProfile(effectiveQuery);
  const tokens = unitTokens(effectiveQuery);
  const contentTokens = tokens.filter(
    (token) => !isQuestionWord(token) && !isRetrievalStopword(token) && token.length >= 2,
  );

  const codeSurfaces = extractCodeSurfaces(effectiveQuery);
  const codeAnchors = extractCodeAnchors(effectiveQuery);
  const explicitVersions = extractExplicitVersionPhrases(effectiveQuery);

  const phraseMap = new Map<string, string[]>();
  for (const phrase of profile.properPhrases) {
    if (phrase.length >= 2) phraseMap.set(phrase.join(" "), [...phrase]);
  }
  const tokenSet = new Set<string>(profile.properTokens);
  if (language !== "de") {
    const extra = extractEnglishCapitalizedEntities(effectiveQuery);
    for (const phrase of extra.phrases) {
      if (phrase.length >= 2) phraseMap.set(phrase.join(" "), [...phrase]);
    }
    for (const token of extra.tokens) tokenSet.add(token);
  }
  const properPhrases = [...phraseMap.values()];
  const phraseWords = new Set(properPhrases.flat());
  const properTokens = [...tokenSet].filter((token) => !phraseWords.has(token));

  const groups: EntityGroup[] = [];
  const addGroup = (group: EntityGroup): void => {
    for (const existing of groups) {
      const overlapCode = existing.codeValues.some((value) => group.codeValues.includes(value));
      const overlapPart = existing.parts.some((part) => group.parts.includes(part));
      const overlapToken = existing.tokens.some((token) => group.tokens.includes(token));
      if (overlapCode || overlapPart || overlapToken) {
        existing.kind = existing.kind === "code" || group.kind === "code" ? "code" : existing.kind;
        existing.label = `${existing.label} ${group.label}`.trim();
        existing.codeValues = [...new Set([...existing.codeValues, ...group.codeValues])];
        existing.parts = [...new Set([...existing.parts, ...group.parts])];
        existing.tokens = [...new Set([...existing.tokens, ...group.tokens])];
        return;
      }
    }
    groups.push(group);
  };
  for (const phrase of properPhrases) {
    const parts = phrase.flatMap((word) => tokenParts(word));
    const coveredCodes = codeSurfaces.filter((surface) =>
      phrase.some((word) => canonicalToken(word) === canonicalToken(surface)) ||
      parts.join("").includes(canonicalToken(surface)),
    );
    addGroup({
      kind: coveredCodes.length > 0 ? "code" : "phrase",
      label: phrase.join(" "),
      codeValues: [...coveredCodes],
      parts,
      tokens: [...new Set([...phrase.map(canonicalToken), ...parts])],
      grounded: false,
      codeExact: false,
    });
  }
  for (const token of properTokens) {
    if (codeSurfaces.some((surface) => canonicalToken(surface) === canonicalToken(token))) continue;
    const parts = tokenParts(token);
    addGroup({
      kind: "token",
      label: token,
      codeValues: [],
      parts,
      tokens: [...new Set([canonicalToken(token), ...parts])],
      grounded: false,
      codeExact: false,
    });
  }
  for (const surface of codeSurfaces) {
    const parts = tokenParts(surface);
    addGroup({
      kind: "code",
      label: surface,
      codeValues: [surface],
      parts,
      tokens: [...new Set([canonicalToken(surface), ...parts])],
      grounded: false,
      codeExact: false,
    });
  }

  const lowered = tokens;
  let firstQuestionIndex = lowered.findIndex((token) => QUESTION_WORDS.has(token));
  if (
    firstQuestionIndex > 0 &&
    !lowered
      .slice(0, firstQuestionIndex)
      .every((token) => isRetrievalStopword(token) || ARTICLES.has(token) || QUESTION_WORDS.has(token))
  ) {
    // A question word deep inside an imperative/declarative query (`Apply the
    // effective mode ... after its exception was revoked`) is a clause verb,
    // not the interrogative head.
    firstQuestionIndex = -1;
  }
  const head: string =
    firstQuestionIndex >= 0 ? lowered[firstQuestionIndex] ?? "" : lowered[0] ?? "";
  const next1: string =
    firstQuestionIndex >= 0 ? lowered[firstQuestionIndex + 1] ?? "" : lowered[1] ?? "";
  const hasCue = (word: string): boolean => lowered.includes(word);
  let questionKind: QueryModel["questionKind"] = "unknown";
  if (hasCue("how") && lowered.includes("often")) questionKind = "how_often";
  else if (hasCue("how") && lowered.includes("long")) questionKind = "how_long";
  else if (hasCue("how") && (lowered.includes("many") || lowered.includes("much"))) questionKind = "how_many";
  else if (head === "where" || hasCue("wo")) questionKind = "where";
  else if (head === "when" || hasCue("wann")) questionKind = "when";
  else if (head === "how" && (next1 === "often" || next1 === "long" || next1 === "many" || next1 === "much")) {
    questionKind = next1 === "often" ? "how_often" : next1 === "long" ? "how_long" : "how_many";
  } else if (head === "who" || head === "whom" || head === "whose" || head === "wer") questionKind = "who";
  else if (["which", "welche", "welcher", "welches", "welchen", "welchem"].includes(head)) questionKind = "which";
  else if (head === "what" || head === "was") questionKind = "what";
  else if (QUESTIONS_PREDICATE_AUX.has(head)) questionKind = "yes_no";
  if (
    (questionKind === "what" || questionKind === "which") &&
    lowered.some((token) => BROAD_QUERY_CUES.has(token))
  ) {
    questionKind = "broad";
  }

  let targetAll: string[] = [];
  const targetStartIndexes = new Set<number>();
  const collectFrom = (
    start: number,
    stopAtPreposition: boolean,
    stopAtPredicate: boolean,
    stopAtStopword: boolean,
  ): string[] => {
    const collected: string[] = [];
    let started = false;
    let auxiliarySeen = false;
    let contentSinceStart = 0;
    for (let i = start; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === undefined) continue;
      if (!started) {
        if (ARTICLES.has(token)) continue;
        if (PREDICATE_AUXILIARIES.has(token)) {
          auxiliarySeen = true;
          continue;
        }
        if (isRetrievalStopword(token) || QUESTION_WORDS.has(token)) continue;
      }
      if (started && stopAtPreposition && PREPOSITION_BOUNDARY.has(token)) break;
      if (started && isGeneralPredicateBoundary(token, language)) break;
      if (
        started &&
        contentSinceStart >= 1 &&
        !ARTICLES.has(token) &&
        !PREPOSITION_BOUNDARY.has(token) &&
        !isRetrievalStopword(token) &&
        !isPredicateNounLike(token)
      ) {
        // General subject-predicate position: after an auxiliary the subject
        // noun phrase spans up to two content tokens before the finite verb;
        // without an auxiliary a plain base-form verb is recognized when the
        // following token opens an object phrase (article/preposition) or the
        // subject already carries the plural/3sg -s/-es shape.
        const nextToken = tokens[i + 1] ?? "";
        const previousToken = collected[collected.length - 1] ?? "";
        if (auxiliarySeen && contentSinceStart >= 2) break;
        if (
          stopAtPredicate &&
          !auxiliarySeen &&
          (ARTICLES.has(nextToken) ||
            PREPOSITION_BOUNDARY.has(nextToken) ||
            /(?:s|es)$/u.test(previousToken))
        ) {
          break;
        }
      }
      if (started && stopAtStopword && isRetrievalStopword(token)) break;
      if (ARTICLES.has(token)) continue;
      if (isRetrievalStopword(token)) {
        if (started) break;
        continue;
      }
      started = true;
      contentSinceStart += 1;
      targetStartIndexes.add(i);
      collected.push(token);
    }
    return collected;
  };

  if (questionKind === "how_many") {
    const manyIndex = tokens.findIndex((token) => ["many", "much", "viele", "viel"].includes(token));
    if (manyIndex >= 0) targetAll = collectFrom(manyIndex + 1, true, false, true);
  } else if (questionKind === "how_long" || questionKind === "how_often") {
    const howIndex = tokens.findIndex((token) => token === "how" || token === "wie");
    if (howIndex >= 0) targetAll = collectFrom(howIndex + 2, true, true, false);
  } else if (questionKind === "where" || questionKind === "when" || questionKind === "who") {
    const qIndex = tokens.findIndex((token) =>
      ["where", "when", "who", "whom", "wo", "wann", "wer"].includes(token),
    );
    if (qIndex >= 0) targetAll = collectFrom(qIndex + 1, true, true, false);
  } else if (questionKind === "which") {
    const qIndex = tokens.findIndex((token) =>
      ["which", "welche", "welcher", "welches", "welchen", "welchem"].includes(token),
    );
    if (qIndex >= 0) targetAll = collectFrom(qIndex + 1, true, true, false);
  } else if (questionKind === "what") {
    const qIndex = tokens.findIndex((token) => token === "what" || token === "was");
    if (qIndex >= 0) {
      const after = tokens[qIndex + 1];
      if (["is", "are", "was", "were", "ist", "sind", "war", "waren"].includes(after ?? "")) {
        targetAll = collectFrom(qIndex + 2, true, false, false);
      } else if (!["does", "do", "did"].includes(after ?? "")) {
        targetAll = collectFrom(qIndex + 1, true, true, false);
      }
    }
  }
  if (targetAll.length === 0 && tokens[0] === "wie") {
    const istIndex = tokens.findIndex((token) => token === "ist" || token === "sind");
    if (istIndex >= 2 && (tokens[1] === "hoch" || tokens[1] === "viel" || tokens[2] === "hoch")) {
      targetAll = collectFrom(istIndex + 1, true, false, false);
    } else if (tokens[1] === "viele" || tokens[1] === "viel") {
      targetAll = collectFrom(2, true, false, true);
    }
  }
  if (targetAll.length === 0 && tokens[0] === "was") {
    const istIndex = tokens.findIndex((token) => token === "ist" || token === "sind");
    if (istIndex >= 0) targetAll = collectFrom(istIndex + 1, true, false, false);
  }
  targetAll = [...new Set(targetAll)].filter(
    (token) =>
      !ARTICLES.has(token) && !QUESTION_WORDS.has(token) &&
      !TEMPORAL_QUALIFIERS.has(token) && !BROAD_FRAMING.has(token) &&
      !GERMAN_FRAMING.has(token),
  );
  if (questionKind === "which" || questionKind === "what") targetAll = targetAll.slice(0, 4);
  const targetTokens = targetAll.filter(
    (token) => !isRetrievalStopword(token) || ["on", "in", "of", "per"].includes(token),
  );

  const entityTokenSet = new Set<string>();
  for (const group of groups) {
    for (const token of group.tokens) entityTokenSet.add(token);
    for (const part of group.parts) entityTokenSet.add(part);
  }
  for (const surface of codeSurfaces) {
    entityTokenSet.add(canonicalToken(surface));
    for (const part of tokenParts(surface)) entityTokenSet.add(part);
  }
  const targetSet = new Set<string>([...targetTokens, ...targetTokens.flatMap((token) => tokenParts(token))]);
  const actionTokens: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (targetStartIndexes.has(i)) continue;
    if (isRetrievalStopword(token) || QUESTION_WORDS.has(token) || ARTICLES.has(token)) continue;
    if (QUESTIONS_PREDICATE_AUX.has(token)) continue;
    if (entityTokenSet.has(canonicalToken(token))) continue;
    if (targetSet.has(token) || targetTokens.some((target) => unitsEquivalent(target, token))) continue;
    if (TEMPORAL_QUALIFIERS.has(token) || BROAD_FRAMING.has(token) || GERMAN_FRAMING.has(token)) continue;
    if (FRAMING_WORDS.has(token) || STATE_ADJECTIVES.has(token)) continue;
    if (isBoilerplateToken(token)) continue;
    if (targetAll.some((target) => unitsEquivalent(target, token))) continue;
    if (!actionTokens.includes(token)) actionTokens.push(token);
  }

  const questionCueTokens = new Set<string>([
    "how", "often", "long", "many", "much", "where", "when", "who", "whom",
    "whose", "which", "what", "why", "wie", "wo", "wann", "wer", "was", "viele",
    "viel", "lange", "oft", "hoch",
  ]);
  const framingTokens = new Set<string>();
  for (const token of tokens) {
    if (isFramingToken(token) || STATE_ADJECTIVES.has(token)) framingTokens.add(token);
  }

  const relationalPhrase = MULTI_HOP_PHRASES.some((phrase) =>
    tokens.some((_, start) => phrase.every((word, offset) => tokens[start + offset] === word)),
  );
  const ofCount = tokens.filter((token) => token === "of" || token === "von").length;
  const wordTokens = effectiveQuery.toLowerCase().split(/[^\p{L}\p{N}_]+/u);
  const firstQuestionTokenIndex = tokens.findIndex((token) => QUESTION_WORDS.has(token));
  const connectorStart = firstQuestionTokenIndex >= 0 ? firstQuestionTokenIndex + 1 : 0;
  const relativeConnector = tokens
    .slice(connectorStart)
    .some((token) => RELATIVE_CONNECTORS.has(token) || wordTokens.some((word) => word === token && RELATIVE_CONNECTORS.has(word)));
  const relational =
    groups.length >= 2 || relationalPhrase ||
    (relativeConnector && groups.length >= 1) ||
    (ofCount >= 2 && groups.length >= 1);

  return {
    query,
    effectiveQuery,
    tokens,
    contentTokens,
    language,
    profile,
    codeSurfaces,
    codeAnchors,
    explicitVersions,
    properPhrases,
    properTokens,
    entityGroups: groups,
    questionKind,
    targetTokens,
    targetAll,
    actionTokens,
    questionCueTokens,
    framingTokens,
    relational,
  };
}

// ---------------------------------------------------------------------------
// Content/token grounding helpers
// ---------------------------------------------------------------------------

function tokenGroundedInModel(token: string, model: ContentModel): boolean {
  let cache = p59GroundedModelCache.get(model);
  if (cache === undefined) {
    cache = new Map<string, boolean>();
    p59GroundedModelCache.set(model, cache);
  }
  const cached = cache.get(token);
  if (cached !== undefined) return cached;
  const canon = canonicalToken(token);
  let result = false;
  if (canon.length > 0) {
    const parts = tokenParts(token);
    const joined = parts.join("");
    if (model.flatSet.has(canon) || model.canonicalSet.has(canon)) {
      result = true;
    } else if (model.joinedFlat.has(canon) || model.joinedUnits.has(canon)) {
      result = true;
    } else if (
      joined !== canon &&
      (model.flatSet.has(joined) || model.joinedFlat.has(joined))
    ) {
      result = true;
    } else {
      const hasModelWord = (list: string[] | undefined): boolean => {
        if (list === undefined) return false;
        for (const word of list) {
          if (model.flatSet.has(word) || model.canonicalSet.has(word)) return true;
        }
        return false;
      };
      const normalized = normalizeWordToken(canon);
      if (hasModelWord(morphStemToWords.get(retrievalStem(normalized)))) {
        result = true;
      } else {
        for (const root of tokenMorphologicalRoots(canon)) {
          if (hasModelWord(morphRootToWords.get(root))) {
            result = true;
            break;
          }
        }
        if (!result && hasModelWord(morphPartsToWords.get(parts.join("")))) result = true;
      }
    }
  }
  cache.set(token, result);
  return result;
}

function tokenGrounded(token: string, models: readonly ContentModel[]): boolean {
  const canon = canonicalToken(token);
  if (canon.length === 0) return false;
  for (const model of models) {
    if (tokenGroundedInModel(token, model)) return true;
  }
  return false;
}

function synonymPeers(token: string): readonly string[] {
  const canon = canonicalToken(token);
  const cached = p59SynonymPeersCache.get(canon);
  if (cached !== undefined) return cached;
  const found = PROPERTY_SYNONYM_GROUPS.find((group) =>
    group.some((word) => canonicalToken(word) === canon),
  ) ?? [];
  if (p59SynonymPeersCache.size >= P59_SYNONYM_PEERS_CACHE_LIMIT) {
    p59SynonymPeersCache.clear();
  }
  p59SynonymPeersCache.set(canon, found);
  return found;
}

function tokenGroundedWithSynonymsInModel(token: string, model: ContentModel): boolean {
  let cache = p59SynonymModelCache.get(model);
  if (cache === undefined) {
    cache = new Map<string, boolean>();
    p59SynonymModelCache.set(model, cache);
  }
  const cached = cache.get(token);
  if (cached !== undefined) return cached;
  let result = false;
  if (tokenGroundedInModel(token, model)) {
    result = true;
  } else {
    const peers = synonymPeers(token);
    const canon = canonicalToken(token);
    if (
      peers.some(
        (peer) => canonicalToken(peer) !== canon && tokenGroundedInModel(peer, model),
      )
    ) {
      result = true;
    } else {
      for (const word of model.uniqueFlat) {
        if (word.length < 3) continue;
        if (tokensShareCognate(token, word)) {
          result = true;
          break;
        }
      }
    }
  }
  cache.set(token, result);
  return result;
}

function tokenGroundedWithSynonyms(token: string, models: readonly ContentModel[]): boolean {
  if (tokenGrounded(token, models)) return true;
  for (const model of models) {
    if (tokenGroundedWithSynonymsInModel(token, model)) return true;
  }
  return false;
}

function contentSupportsTimeCue(model: ContentModel): boolean {
  const flat = model.flat;
  const joinedText = model.text.toLowerCase();
  if (
    /\b(?:daily|nightly|weekly|monthly|quarterly|annually|yearly|hourly|every|usually|always|never|weekdays?|weekends?|täglich|wöchentlich|monatlich|jährlich|stündlich|jeden|jede)\b/u.test(
      joinedText,
    )
  ) {
    return true;
  }
  if (
    /\b(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|january|february|march|april|may|june|july|august|september|october|november|december|montags?|dienstags?|mittwochs?|donnerstags?|freitags?|samstags?|sonntags?|januar|februar|märz|mai|juni|juli|oktober|dezember)\b/u.test(
      joinedText,
    )
  ) {
    return true;
  }
  if (/\d{1,2}:\d{2}/u.test(joinedText) || /\b(?:utc|uhr|noon|midnight|morning|evening|dusk|dawn|morgens|abends)\b/u.test(joinedText)) {
    return true;
  }
  if (flat.some((token) => /^(?:\d+(?:st|nd|rd|th)?|first|second|third|fourth)$/u.test(token))) {
    return true;
  }
  return false;
}

function contentSupportsDurationCue(model: ContentModel): boolean {
  const text = model.text.toLowerCase();
  if (/\b(?:second|seconds|minute|minutes|hour|hours|day|days|week|weeks|month|months|year|years|sekunde|sekunden|minute|minuten|stunde|stunden|tag|tage|tagen|woche|wochen|monat|monate|monaten|jahr|jahre|jahren)\b/u.test(text)) {
    return true;
  }
  return /\b(?:duration|period|window|lifetime|retention|dauer|zeitraum|frist|forever|until)\b/u.test(text);
}

function contentSupportsQuantityCue(model: ContentModel): boolean {
  const text = model.text.toLowerCase();
  if (/\d/u.test(text)) return true;
  return /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|hundred|thousand|several|many|eins|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|zwölf|hundert|tausend)\b/u.test(text);
}

function contentSupportsLocationCue(model: ContentModel): boolean {
  const text = model.text.toLowerCase();
  if (/\b(?:in|at|on|inside|into|onto|from|near|under|over|beside|behind|between|within|outside|im|am|bei|auf|aus|nach|unter|über|neben|zwischen|dort|hier)\b/u.test(text)) {
    return true;
  }
  if (/\b(?:located|stored|hosted|filed|kept|situated|placed|warehouse|vault|silo|shed|region|lab|building|gebäude|standort|befindet)\b/u.test(text)) {
    return true;
  }
  return false;
}

function contentSupportsPersonCue(model: ContentModel): boolean {
  if (model.entityTokens.length > 0) return true;
  const text = model.text.toLowerCase();
  return /\b(?:team|employee|member|engineer|manager|director|lead|owner|principal|auditor|vendor|supplier|division|group|guild|department|committee|lead|team|mitarbeiter|leiter|direktor|verantwortlich|besitzer)\b/u.test(text);
}

function contentSupportsCurrencyCue(model: ContentModel): boolean {
  const text = model.text.toLowerCase();
  return /(?:eur|usd|gbp|chf|€|\$|£|\b(?:euro|euros|dollar|dollars|pfund|cent|cents)\b)/u.test(text);
}

function contentSupportsCodeValueCue(model: ContentModel): boolean {
  if (model.codeSurfaces.length > 0 || model.codeAnchors.length > 0) return true;
  if (/\b[A-Z]{2,}(?:-\d+)?\b/u.test(model.text)) return true;
  if (/\b[A-Za-z]+\d+[A-Za-z0-9-]*\b/u.test(model.text)) return true;
  return false;
}

/**
 * Concrete answer-class value cue for a predicate noun: unlike the entity
 * fallback in {@link contentHasValueCue}, this requires the passage itself to
 * carry a code/version, quantity, currency, time or location value.
 */
function contentHasConcreteValueCue(
  token: string,
  models: readonly ContentModel[],
): boolean {
  const canon = canonicalToken(token);
  if (["time", "date"].includes(canon)) return models.some(contentSupportsTimeCue);
  if (["number", "phone", "telephone", "contact"].includes(canon)) {
    return models.some(contentSupportsQuantityCue);
  }
  if (["cost", "budget", "price", "fee", "currency"].includes(canon)) {
    return models.some(contentSupportsCurrencyCue);
  }
  if (
    [
      "algorithm",
      "method",
      "engine",
      "database",
      "provider",
      "vendor",
      "scheme",
      "cipher",
      "protocol",
      "format",
    ].includes(canon)
  ) {
    return models.some(contentSupportsCodeValueCue);
  }
  if (
    [
      "region",
      "location",
      "place",
      "where",
      "address",
      "site",
      "area",
      "zone",
      "city",
      "town",
      "municipality",
      "city or town",
    ].includes(canon)
  ) {
    return models.some(contentSupportsLocationCue);
  }
  if (["schedule", "frequency", "duration", "period", "window", "retention"].includes(canon)) {
    return models.some((model) => contentSupportsTimeCue(model) || contentSupportsDurationCue(model));
  }
  if (["temperature", "temp"].includes(canon)) {
    return models.some((model) =>
      /\b(?:degrees?|celsius|fahrenheit|kelvin)\b|°/iu.test(model.text),
    );
  }
  return false;
}

function contentHasValueCue(
  token: string,
  models: readonly ContentModel[],
): boolean {
  const canon = canonicalToken(token);
  if (["time", "date"].includes(canon)) return models.some(contentSupportsTimeCue);
  if (["number", "phone", "telephone", "contact"].includes(canon)) {
    return models.some(contentSupportsQuantityCue);
  }
  if (["cost", "budget", "price", "fee", "currency"].includes(canon)) {
    return models.some(contentSupportsCurrencyCue);
  }
  if (["algorithm", "method", "engine", "database", "provider", "vendor", "auditor", "director", "role", "name", "team", "owner", "scheme", "cipher", "protocol", "format"].includes(canon)) {
    return models.some((model) => contentSupportsCodeValueCue(model) || model.entityTokens.length > 0);
  }
  if (
    [
      "region",
      "location",
      "place",
      "where",
      "address",
      "site",
      "area",
      "zone",
      "city",
      "town",
      "municipality",
    ].includes(canon)
  ) {
    return models.some(contentSupportsLocationCue);
  }
  if (["schedule", "frequency", "duration", "period", "window", "retention"].includes(canon)) {
    return models.some((model) => contentSupportsTimeCue(model) || contentSupportsDurationCue(model));
  }
  return false;
}

// ---------------------------------------------------------------------------
// Identity check
// ---------------------------------------------------------------------------

interface IdentityResult {
  passed: boolean;
  reason?: DefaultSufficiencyReasonCode;
  nearHomonym: boolean;
  anchorsTotal: number;
  anchorsMatched: number;
  endpointsTotal: number;
  endpointsGrounded: number;
}

function phrasePartStrictInModels(part: string, models: readonly ContentModel[]): boolean {
  return models.some(
    (model) =>
      model.flatSet.has(part) || model.canonicalSet.has(part) ||
      model.joinedFlat.has(part) || model.joinedUnits.has(part),
  );
}

function phrasePartMorphInModels(part: string, models: readonly ContentModel[]): boolean {
  return models.some(
    (model) =>
      model.flatSet.has(part) || model.canonicalSet.has(part) ||
      model.uniqueFlat.some((word) => unitsEquivalent(part, word)) ||
      model.uniqueCanonical.some((word) => unitsEquivalent(part, word)),
  );
}

function isEnglishCapitalizedInQuery(token: string, query: string): boolean {
  const pattern = new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "iu");
  const match = pattern.exec(query);
  return match !== null && /^\p{Lu}/u.test(match[0]);
}

function checkIdentity(
  qm: QueryModel,
  models: readonly ContentModel[],
  crossLingual: boolean,
  options: { relaxIdentity?: boolean; strongClaimSupport?: boolean } = {},
): IdentityResult {
  const result: IdentityResult = {
    passed: true,
    nearHomonym: false,
    anchorsTotal: 0,
    anchorsMatched: 0,
    endpointsTotal: qm.entityGroups.length,
    endpointsGrounded: 0,
  };

  // 1. Code/version anchors: exact punctuation-sensitive match, sibling collision.
  let codeMissing = false;
  for (const surface of qm.codeSurfaces) {
    const exact = models.some(
      (model) =>
        contentSupportsCodeSurface(model.text, surface) ||
        model.codeSurfaces.some((candidate) => candidate === surface),
    );
    if (exact) {
      result.anchorsMatched += 1;
      continue;
    }
    codeMissing = true;
    const sibling = models.some(
      (model) =>
        model.codeSurfaces.some((candidate) => isSiblingCodeSurface(surface, candidate)) ||
        qm.codeAnchors.some(
          (anchor) =>
            (anchor.value === surface || surface.startsWith(`${anchor.value}-`) || surface.startsWith(`${anchor.value}.`)) &&
            model.codeAnchors.some((candidate) => isSiblingCode(anchor, candidate)),
        ),
    );
    if (sibling) result.nearHomonym = true;
  }
  for (const version of qm.explicitVersions) {
    const exact = models.some((model) => contentSupportsExplicitVersion(model.text, version));
    if (exact) {
      result.anchorsMatched += 1;
      continue;
    }
    codeMissing = true;
    if (
      models.some((model) =>
        extractExplicitVersionPhrases(model.text).some((candidate) => candidate !== version),
      )
    ) {
      result.nearHomonym = true;
    }
  }
  // 2. Proper phrases and proper tokens; groups also drive endpoint completeness.
  const skipMissingProper = crossLingual && qm.codeSurfaces.length === 0;
  let missingProper = false;
  for (const group of qm.entityGroups) {
    let grounded = false;
    if (group.kind === "code" && group.codeValues.length > 0) {
      const exact = group.codeValues.some((value) =>
        models.some(
          (model) =>
            contentSupportsCodeSurface(model.text, value) ||
            model.codeSurfaces.some((candidate) => candidate === value),
        ),
      );
      grounded = exact || phraseExactInAny(group.parts, models);
      group.codeExact = exact;
    } else if (group.kind === "phrase") {
      grounded = phraseExactInAny(group.parts, models) ||
        phraseExactInAny(group.parts, models, true);
    } else {
      grounded =
        models.some((model) => tokenExactInContent(canonicalToken(group.label), model));
    }
    group.grounded = grounded;
    result.anchorsTotal += 1;
    if (grounded) {
      result.anchorsMatched += 1;
      result.endpointsGrounded += 1;
      continue;
    }

    if (group.kind === "code") {
      missingProper = true;
      continue;
    }

    if (group.kind === "phrase") {
      const parts = group.parts.length > 0 ? group.parts : group.tokens;
      const present = parts.some(
        (part) => phrasePartStrictInModels(part, models) || phrasePartMorphInModels(part, models),
      );
      const orthogonal = parts.some((part) =>
        models.some((model) =>
          model.entityTokens.some(
            (entity) => !entity.inPhrase && orthographicallySimilar(part, entity.canonical),
          ),
        ),
      );
      if (present || orthogonal) result.nearHomonym = true;
      else missingProper = true;
      continue;
    }

    // Single proper token.
    const canon = canonicalToken(group.label);
    const morphMatch = models.some(
      (model) =>
        model.uniqueFlat.some((word) => word !== canon && unitsEquivalent(canon, word)) ||
        model.uniqueCanonical.some((word) => canonicalToken(word) !== canon && unitsEquivalent(canon, word)),
    );
    if (morphMatch && qm.language === "en") {
      result.nearHomonym = true;
      continue;
    }
    const orthographic = models.some((model) =>
      model.entityTokens.some((entity) => orthographicallySimilar(canon, entity.canonical)),
    );
    if (orthographic) {
      result.nearHomonym = true;
      continue;
    }
    // Parallel context slot: query token adjacent to same common noun as a
    // different capitalized entity sharing the same common-noun slot.
    const qIndex = qm.tokens.findIndex((token) => unitsEquivalent(token, canon));
    if (qIndex >= 0) {
      const qNeighbors = [qm.tokens[qIndex - 1], qm.tokens[qIndex + 1]]
        .filter((token): token is string => token !== undefined && !isRetrievalStopword(token) && !QUESTION_WORDS.has(token))
        .map(canonicalToken);
      const slotMatch = models.some((model) =>
        model.entityTokens.some((entity) => {
          if (entity.canonical === canon) return false;
          const cNeighbors = [model.tokens[entity.unitIndex - 1], model.tokens[entity.unitIndex + 1]]
            .filter((token): token is string => token !== undefined && !isRetrievalStopword(token) && !QUESTION_WORDS.has(token))
            .map(canonicalToken);
          return qNeighbors.some((qn) => cNeighbors.some((cn) => unitsEquivalent(qn, cn)));
        }),
      );
      if (slotMatch) {
        result.nearHomonym = true;
        continue;
      }
    }
    missingProper = true;
  }

  // 3. Evidence-informed, case-folded near-homonym checks (also covers normalized
  // lowercase queries and differing first/last-name / qualifier tokens).
  const queryFlat = simpleTokens(qm.effectiveQuery).map(canonicalToken);
  const queryFlatSet = new Set(queryFlat);
  const queryUnitCanon = new Set(qm.tokens.map(canonicalToken));
  const queryHasStrict = (part: string): boolean =>
    queryFlatSet.has(part) || queryUnitCanon.has(part);
  const queryHasMorph = (part: string): boolean =>
    queryFlat.some((word) => unitsEquivalent(part, word)) ||
    qm.tokens.some((word) => unitsEquivalent(part, word));

  const ungroundedQueryTokens = qm.contentTokens.filter((token) => {
    const canon = canonicalToken(token);
    if (canon.length < 3) return false;
    if (isFramingToken(token) || STATE_ADJECTIVES.has(token)) return false;
    if (qm.questionCueTokens.has(token)) return false;
    return !tokenGrounded(token, models);
  });
  const queryUngroundedSet = new Set(ungroundedQueryTokens.map(canonicalToken));
  const queryUngroundedFlat = ungroundedQueryTokens.map(canonicalToken);

  const GENERIC_PHRASE_WORDS = new Set([
    "service", "project", "policy", "ledger", "entry", "doc", "document",
    "report", "record", "team", "company", "corp", "inc", "ltd", "group",
  ]);
  for (const model of models) {
    for (const phrase of model.phrases) {
      const parts = phrase.parts.filter((part) => !GENERIC_PHRASE_WORDS.has(part));
      if (parts.length < 2) continue;
      const strictParts = parts.filter((part) => queryHasStrict(part));
      const morphParts = parts.filter((part) => queryHasMorph(part));
      // Proper-name strictness: a one-letter near homonym is still a homonym
      // even though morphological roots are equal.
      const strictMismatch = parts.some(
        (part) =>
          part.length >= 4 && /^\p{L}+$/u.test(part) &&
          queryHasMorph(part) && !queryHasStrict(part) &&
          !queryFlat.some((token) => isSimpleInflection(token, part)),
      );
      if (strictMismatch) {
        result.nearHomonym = true;
        break;
      }
      if (strictParts.length > 0 && strictParts.length < parts.length) {
        // A trailing numeric suffix dropped by token normalization (for
        // example `Widget-5` vs `widget`) is a code suffix, not a homonym.
        const extraParts = parts
          .filter((part) => !/^\d+$/u.test(part))
          .filter((part) => !queryHasStrict(part) && !queryHasMorph(part));
        const distinctiveExtra = extraParts.some((part) => !GENERIC_PHRASE_WORDS.has(part));
        if (
          distinctiveExtra &&
          ungroundedQueryTokens.length > 0 &&
          qm.entityGroups.every((group) => !group.grounded)
        ) {
          result.nearHomonym = true;
          break;
        }
      }
      if (morphParts.length === parts.length && strictParts.length === 0) {
        // All phrase words present but no exact searchable surface; likely a
        // substring/stem collision rather than a grounded proper phrase.
        if (parts.every((part) => /^\p{L}+$/u.test(part) && part.length >= 4)) {
          // Leave to token matching unless a strict mismatch was found above.
        }
      }
      // Head word shared while query's next qualifier is absent from the phrase.
      if (
        strictParts.length > 0 && strictParts.length < parts.length &&
        queryUngroundedFlat.some((token) => parts.some((part) => orthographicallySimilar(token, part)))
      ) {
        result.nearHomonym = true;
        break;
      }
    }
    if (result.nearHomonym) break;
    for (const entity of model.entityTokens) {
      if (entity.inPhrase || GENERIC_PHRASE_WORDS.has(entity.canonical)) continue;
      // A lowercase query word whose morphological stem equals a sentence
      // capitalised content word (`method` vs German `Methode`) is ordinary
      // cross-lingual/inflectional morphology, not a near-homonym substitution.
      const entityBase = /^([\p{L}]+)[-_]?\d+$/u.exec(entity.word)?.[1] ?? "";
      const lowerMorphEqual =
        entity.canonical.length >= 4 &&
        qm.tokens.some(
          (token) =>
            /^\p{Ll}+$/u.test(token) &&
            (unitsEquivalent(token, entity.canonical) ||
              (entityBase.length >= 3 && unitsEquivalent(token, entityBase))),
        );
      if (lowerMorphEqual) continue;
      if (!entity.sentenceInitial || /^\p{L}+$/u.test(entity.word)) {
        if (
          entity.canonical.length >= 4 &&
          !queryHasStrict(entity.canonical) &&
          queryHasMorph(entity.canonical) &&
          (qm.language === "en" || !entity.sentenceInitial)
        ) {
          result.nearHomonym = true;
          break;
        }
      }
      if (queryHasStrict(entity.canonical)) continue;
      const cNeighbors = [model.tokens[entity.unitIndex - 1], model.tokens[entity.unitIndex + 1]]
        .filter((token): token is string => token !== undefined && !isRetrievalStopword(token) && !QUESTION_WORDS.has(token))
        .map(canonicalToken);
      if (cNeighbors.length === 0) continue;
      for (let qi = 0; qi < qm.tokens.length; qi += 1) {
        const qToken = qm.tokens[qi];
        if (qToken === undefined) continue;
        const qCanon = canonicalToken(qToken);
        if (!queryUngroundedSet.has(qCanon)) continue;
        const qNeighbors = [qm.tokens[qi - 1], qm.tokens[qi + 1]]
          .filter((token): token is string => token !== undefined && !isRetrievalStopword(token) && !QUESTION_WORDS.has(token))
          .map(canonicalToken);
        if (
          isEnglishCapitalizedInQuery(qToken, qm.query) &&
          qNeighbors.some((qn) => cNeighbors.some((cn) => unitsEquivalent(qn, cn)))
        ) {
          result.nearHomonym = true;
          break;
        }
      }
      if (result.nearHomonym) break;
    }
    if (result.nearHomonym) break;
  }

  if (!result.nearHomonym) {
    for (const token of queryUngroundedFlat) {
      if (token.length < 4) continue;
      for (const model of models) {
        if (
          model.entityTokens.some(
            (entity) =>
              !queryHasStrict(entity.canonical) &&
              !(entity.sentenceInitial && token.length <= 4) &&
              !unitsEquivalent(token, entity.canonical) &&
              orthographicallySimilar(token, entity.canonical),
          )
        ) {
          result.nearHomonym = true;
          break;
        }
      }
      if (result.nearHomonym) break;
    }
  }

  // 4. Lowercase/separated code-base digit sibling (`widget 9` vs `Widget-7`).
  if (!result.nearHomonym && qm.codeSurfaces.length === 0) {
    const contentAnchors = models.flatMap((model) => model.codeAnchors);
    for (let i = 0; i < qm.tokens.length; i += 1) {
      const raw = qm.tokens[i];
      if (raw === undefined) continue;
      const direct = /^([\p{L}]+)[-_.]?(\d+)$/u.exec(raw);
      let base = direct?.[1];
      let digits = direct?.[2] ?? "";
      if (base === undefined) {
        const next = qm.tokens[i + 1];
        const prev = qm.tokens[i - 1];
        if (/^\p{L}+$/u.test(raw) && raw.length >= 3) {
          if (next !== undefined && /^\d+$/u.test(next)) {
            base = raw;
            digits = next;
          } else if (prev !== undefined && /^\d+$/u.test(prev)) {
            base = raw;
            digits = prev;
          }
        }
      }
      if (base === undefined || digits.length === 0) continue;
      const sameBase = contentAnchors.filter((anchor) => unitsEquivalent(base as string, anchor.base));
      if (sameBase.length === 0) continue;
      const queryDigits = new Set((digits.match(/\d+/gu) ?? []).map((d) => d.replace(/^0+(?=\d)/u, "")));
      const shares = sameBase.some((anchor) =>
        (anchor.value.match(/\d+/gu) ?? []).some((d) =>
          queryDigits.has(d.replace(/^0+(?=\d)/u, "")),
        ),
      );
      if (!shares) {
        result.nearHomonym = true;
        break;
      }
    }
  }

  if (result.nearHomonym && options.relaxIdentity === true) {
    result.nearHomonym = false;
  }
  if (result.nearHomonym) {
    result.passed = false;
    result.reason = "near_homonym_mismatch";
    return result;
  }
  if (codeMissing && options.strongClaimSupport !== true) {
    result.passed = false;
    result.reason = "missing_entity_anchor";
    return result;
  }
  if (
    missingProper &&
    !skipMissingProper &&
    options.relaxIdentity !== true
  ) {
    result.passed = false;
    result.reason = "missing_entity_anchor";
    return result;
  }
  return result;
}

function phraseExactInAny(
  parts: readonly string[],
  models: readonly ContentModel[],
  allowMorph = false,
): boolean {
  if (parts.length === 0) return false;
  if (!allowMorph) return models.some((model) => phraseExactInContent(parts, model));
  return models.some((model) => {
    for (let start = 0; start + parts.length <= model.flat.length; start += 1) {
      let ok = true;
      for (let offset = 0; offset < parts.length; offset += 1) {
        const word = model.flat[start + offset];
        if (word === undefined || !unitsEquivalent(parts[offset] as string, word)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  });
}

// ---------------------------------------------------------------------------
// Property / answer-shape check
// ---------------------------------------------------------------------------

interface PropertyResult {
  passed: boolean;
  reason?: DefaultSufficiencyReasonCode;
  targetsTotal: number;
  targetsMatched: number;
  crossLingualSupported: boolean;
}

function crossLingualTokenSupported(
  token: string,
  models: readonly ContentModel[],
  contentExtractions: ReadonlyArray<ReturnType<typeof extractBilingualAnchors>>,
): boolean {
  if (tokenGroundedWithSynonyms(token, models)) return true;
  if (token.length < 4) return false;
  const queryShingles = extractBilingualAnchors(token).shingles;
  let overlap = 0;
  for (const shingle of queryShingles) {
    if (shingle.length < 3) continue;
    if (contentExtractions.some((content) => content.shingles.has(shingle))) {
      overlap += 1;
      if (overlap >= 2) return true;
    }
  }
  return false;
}

export const IMPERATIVE_WORK_ORDER_RE =
  /(?:^|[.;!\n]\s+)(?:please\s+)?(?:update|apply|rename|change|migrate|refactor|replace|fix|set|switch|enforce|implement|edit|modify|keep|preserve|leave|remove|delete|revert|configure|adjust|align|patch|convert|restore|ensure)\b/iu;

export const IMPERATIVE_SCAFFOLDING_WORDS = new Set([
  "update", "apply", "rename", "change", "changed", "migrate", "refactor", "replace",
  "fix", "set", "switch", "enforce", "implement", "edit", "modify", "keep",
  "preserve", "preserving", "leave", "leaving", "remove", "removed", "delete", "revert",
  "configure", "adjust", "align", "patch", "convert", "restore", "ensure", "cite",
  "module", "modules", "file", "files", "code", "function", "caller", "callers",
  "currently", "still", "already", "existing", "intact", "place", "unchanged", "everywhere",
  "another", "other", "different", "earlier", "later", "latest", "final", "last",
  "old", "new", "newly", "current", "value", "values", "uses", "use", "using",
  "returns", "return", "returned", "applies", "takes", "effect", "says", "said",
  "note", "notes", "document", "documents", "chain", "team", "rule",
  "handoff", "compacted", "published", "boundary", "state",
]);

export const IMPERATIVE_TEMPORAL_CUE_RE =
  /\b(?:date|dates|cutoff|midnight|effective|before|after|since|until)\b/iu;

export const CONTENT_ISO_DATE_OR_YEAR_RE =
  /\b(?:19|20)\d{2}(?:-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?)?\b/u;

export function isImperativeWorkOrderText(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length === 0 || /[?？]/u.test(trimmed)) return false;
  const words = trimmed.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (words.length < 10) return false;
  const first = words[0] ?? "";
  if (QUESTION_WORDS.has(first) || QUESTIONS_PREDICATE_AUX.has(first)) return false;
  return IMPERATIVE_WORK_ORDER_RE.test(trimmed);
}

function isImperativeWorkOrderQuery(qm: QueryModel): boolean {
  return qm.questionKind === "unknown" && isImperativeWorkOrderText(qm.query);
}

function countImperativeGroundedDomainTokens(
  qm: QueryModel,
  models: readonly ContentModel[],
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const token of qm.contentTokens) {
    const canon = canonicalToken(token);
    if (canon.length < 2 || seen.has(canon)) continue;
    if (isFramingToken(token) || STATE_ADJECTIVES.has(token) || qm.questionCueTokens.has(token)) {
      continue;
    }
    if (IMPERATIVE_SCAFFOLDING_WORDS.has(canon)) continue;
    seen.add(canon);
    if (tokenGroundedWithSynonyms(token, models)) count += 1;
  }
  if (
    /\b(?:date|dates|cutoff|midnight|effective|before|after|since|until)\b/iu.test(qm.query) &&
    !seen.has("__time_cue__") &&
    models.some((model) => contentSupportsTimeCue(model))
  ) {
    count += 1;
  }
  return count;
}

function checkProperty(
  qm: QueryModel,
  models: readonly ContentModel[],
  groundingModels: readonly ContentModel[],
  crossLingual: boolean,
  conflictVisible: boolean,
  profile: DefaultRetrievalProfile,
  multiHopLikely: boolean,
  asOfApplied: boolean,
  relaxProperty = false,
  conceptBridgeEnough = false,
  keywordBagPartial = false,
  imperativeWorkOrder = false,
): PropertyResult {
  const targetsTotal = qm.targetTokens.length;
  const effectiveModels = groundingModels.length > 0 ? groundingModels : models;
  const queryExtraction = crossLingual ? extractBilingualAnchors(qm.effectiveQuery) : undefined;
  const contentExtractions = crossLingual
    ? models.map((model) => extractBilingualAnchors(model.text))
    : [];
  const tokenSupported = (token: string): boolean =>
    tokenGroundedWithSynonyms(token, effectiveModels) ||
    (crossLingual && crossLingualTokenSupported(token, models, contentExtractions));

  if (conflictVisible) {
    return {
      passed: true,
      targetsTotal,
      targetsMatched: targetsTotal,
      crossLingualSupported: true,
    };
  }

  // Cross-lingual support discipline: a single exact surface overlap can be a
  // false friend (Gift/gift, Handy/handy, Chef/chef). Code/numeric invariants
  // and two supported tokens ground a genuine bilingual hit.
  let crossLingualSupported = true;
  if (crossLingual) {
    const invariant =
      qm.codeSurfaces.some((surface) =>
        models.some((model) => contentSupportsCodeSurface(model.text, surface) || model.codeSurfaces.includes(surface)),
      ) ||
      qm.explicitVersions.some((version) =>
        models.some((model) => contentSupportsExplicitVersion(model.text, version)),
      ) ||
      qm.tokens.some((token) => /^\d+$/u.test(token) && models.some((model) => model.flatSet.has(token)));
    const distinct = [...new Set(qm.contentTokens)].filter(
      (token) => !isFramingToken(token) && !STATE_ADJECTIVES.has(token) && token.length >= 2,
    );
    const supported = distinct.filter((token) =>
      crossLingualTokenSupported(token, models, contentExtractions),
    );
    if (!invariant) {
      if (distinct.length >= 2) {
        crossLingualSupported = supported.length >= 2;
      } else if (distinct.length === 1) {
        const only = distinct[0] as string;
        const exactOnly =
          tokenGrounded(only, models) && !queryExtraction?.contentTokens.includes(only);
        const shingleSupported = crossLingualTokenSupported(only, models, contentExtractions);
        crossLingualSupported = shingleSupported && !exactOnly;
        if (shingleSupported && tokenGrounded(only, models)) {
          // Exact same-surface single token across languages is ambiguous;
          // only a non-exact cognate bridge passes.
          const tokenExactStrict = models.some(
            (model) => model.flatSet.has(canonicalToken(only)) || model.canonicalSet.has(canonicalToken(only)),
          );
          crossLingualSupported = !tokenExactStrict;
        }
      } else {
        crossLingualSupported = true;
      }
    }
    if (!crossLingualSupported) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: 0,
        crossLingualSupported: false,
      };
    }
  }

  if (relaxProperty && (!crossLingual || crossLingualSupported)) {
    return {
      passed: true,
      targetsTotal,
      targetsMatched: targetsTotal,
      crossLingualSupported,
    };
  }

  const directTargetMatches: string[] = [];
  const missingTargets: string[] = [];
  for (const token of qm.targetTokens) {
    if (tokenSupported(token)) directTargetMatches.push(token);
    else missingTargets.push(token);
  }
  const missingAfterShape: string[] = [];
  for (const token of missingTargets) {
    const canon = canonicalToken(token);
    const groundedCount = directTargetMatches.length;
    const shapeAllowed =
      contentHasValueCue(token, effectiveModels) &&
      (groundedCount > 0 ||
        ["time", "date", "cost", "budget", "price", "fee", "region", "location", "place", "city", "town"].includes(canon));
    if (!shapeAllowed) missingAfterShape.push(token);
  }
  const anchorlessShort =
    qm.entityGroups.length === 0 && [...new Set(qm.contentTokens)].length <= 1;
  const matchedTargets =
    directTargetMatches.length +
    (missingTargets.length - (anchorlessShort ? 0 : missingAfterShape.length));
  // Cross-lingual surface variance: once the cross-lingual support check has
  // grounded the passage with bilingual evidence, one inflectional/compound
  // target miss must not over-refuse a genuine translation.
  const crossLingualOneShort =
    crossLingual &&
    crossLingualSupported &&
    directTargetMatches.length >= Math.max(1, targetsTotal - 1);
  // Relational/bridged questions often carry an extra endpoint noun that the
  // retrieved bridge passage legitimately does not repeat; one missing target
  // with every other target grounded keeps the chain answerable.
  const multiHopOneShort =
    multiHopLikely &&
    directTargetMatches.length >= Math.max(1, targetsTotal - 1);
  if (
    missingAfterShape.length > 0 &&
    !anchorlessShort &&
    !crossLingualOneShort &&
    !multiHopOneShort &&
    !conceptBridgeEnough
  ) {
    return {
      passed: false,
      reason: "insufficient_premise_support",
      targetsTotal,
      targetsMatched: matchedTargets,
      crossLingualSupported,
    };
  }

  // Action/predicate grounding. A missing predicate noun is tolerated when
  // the grounding passage already carries a concrete value of the asked class
  // (e.g. `algorithm` answered by code `Ed25519`).
  const hasGroundedContext = qm.contentTokens.some((token) => tokenSupported(token));
  // A lowered keyword-bag probe in a small packed set carries no
  // interrogative target/answer-shape anchor: once at least one query term is
  // grounded, an absent companion term is ordinary partial lexical recall,
  // not an unsupported premise.
  const missingActions = qm.actionTokens.filter((token) => {
    const canon = canonicalToken(token);
    if (STATE_ADJECTIVES.has(canon) || FRAMING_WORDS.has(token)) return false;
    if (tokenSupported(token)) return false;
    if (crossLingual && crossLingualSupported) return false;
    if (conceptBridgeEnough) return false;
    if (profile !== "hash_cpu" && qm.questionKind === "broad") return false;
    if (hasGroundedContext && contentHasConcreteValueCue(token, effectiveModels)) {
      return false;
    }
    if (keywordBagPartial && hasGroundedContext) return false;
    return true;
  });
  if (missingActions.length > 0) {
    const neuralRelaxed =
      profile !== "hash_cpu" &&
      directTargetMatches.length > 0 &&
      effectiveModels.some((model) => contentSupportsTimeCue(model) || contentSupportsLocationCue(model) ||
        contentSupportsDurationCue(model) || contentSupportsQuantityCue(model) ||
        contentSupportsCurrencyCue(model) || model.entityTokens.length > 0);
    const multiHopActionOneShort =
      multiHopLikely && missingActions.length <= 1 && hasGroundedContext;
    const temporalActionOneShort =
      asOfApplied && missingActions.length <= 1 && hasGroundedContext;
    // A camelCase technical identifier (e.g. `formatDuration`) can have its
    // unit/default span a companion passage packed beside the defining code
    // record; one remaining grounded property must not discard the window.
    const codeIdentifierActionOneShort =
      /[\p{Ll}][\p{Lu}]/u.test(qm.query) &&
      missingActions.length <= 1 &&
      hasGroundedContext &&
      effectiveModels.length >= 1;
    // A cross-lingual cognate bridge (at least two query tokens grounded only
    // morphologically by a passage) may leave one predicate translated beyond
    // literal surface matching.
    const cognateBridgeActionOneShort =
      missingActions.length <= 1 &&
      hasGroundedContext &&
      models.some(
        (model) =>
          qm.contentTokens.filter(
            (token) =>
              !tokenExactInContent(canonicalToken(token), model) &&
              tokenGroundedWithSynonyms(token, [model]),
          ).length >= 2,
      );
    // A conjunction query whose packed passages jointly ground every missing
    // action token (each in a companion passage) is a multi-document answer.
    const conjunctionUnionActionShort =
      missingActions.length >= 1 &&
      /\b(?:and|und)\b/iu.test(qm.query) &&
      hasGroundedContext &&
      missingActions.every((action) => tokenGroundedWithSynonyms(action, models));
    // An entity-anchored question with no extracted target noun phrase and
    // several grounded content terms may leave one asked property unstated
    // (e.g. searching a scope that holds related records, not the clause).
    const anchoredActionOneShort =
      targetsTotal === 0 &&
      qm.entityGroups.length > 0 &&
      missingActions.length <= 1 &&
      hasGroundedContext;
    // A lowered keyword-bag query has no interrogative target anchor, so a
    // single absent content-bearing role/predicate must not be forgiven once
    // the surrounding noun phrase matches; only explicit profile-specific,
    // multi-hop or temporal relaxations may waive an ungrounded action.
    // Imperative work-order prompts (e.g. coding/policy task directives passed
    // verbatim to recall) carry editing and workspace scaffolding terms that
    // concise evidence records do not repeat; once at least two domain tokens
    // (or one entity anchor plus one domain token) are grounded, missing
    // directive scaffolding must not trigger false abstention.
    const imperativeDomainCount = imperativeWorkOrder
      ? countImperativeGroundedDomainTokens(qm, effectiveModels)
      : 0;
    const imperativeDomainGrounded =
      imperativeWorkOrder &&
      (imperativeDomainCount >= 2 ||
        (imperativeDomainCount >= 1 && qm.entityGroups.some((group) => group.grounded)));
    if (
      !neuralRelaxed &&
      !multiHopActionOneShort &&
      !temporalActionOneShort &&
      !anchoredActionOneShort &&
      !codeIdentifierActionOneShort &&
      !cognateBridgeActionOneShort &&
      !conjunctionUnionActionShort &&
      !imperativeDomainGrounded
    ) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  }

  // Question-kind answer shapes.
  const anyCue = (fn: (model: ContentModel) => boolean): boolean =>
    effectiveModels.some(fn) || (effectiveModels.length === 0 && models.some(fn));
  if (qm.questionKind === "how_often" || qm.questionKind === "when") {
    if (!conceptBridgeEnough && !anyCue(contentSupportsTimeCue)) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  } else if (qm.questionKind === "how_long") {
    if (!conceptBridgeEnough && !anyCue(contentSupportsDurationCue)) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  } else if (qm.questionKind === "how_many") {
    if (!conceptBridgeEnough && !anyCue(contentSupportsQuantityCue)) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  } else if (qm.questionKind === "where") {
    if (!conceptBridgeEnough && !anyCue(contentSupportsLocationCue)) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  } else if (qm.questionKind === "who") {
    if (!conceptBridgeEnough && !anyCue(contentSupportsPersonCue) && directTargetMatches.length === 0) {
      return {
        passed: false,
        reason: "insufficient_premise_support",
        targetsTotal,
        targetsMatched: matchedTargets,
        crossLingualSupported,
      };
    }
  }

  return {
    passed: true,
    targetsTotal,
    targetsMatched: matchedTargets,
    crossLingualSupported,
  };
}

// ---------------------------------------------------------------------------
// Packed item records, linkage, validity and conflict
// ---------------------------------------------------------------------------

interface ItemRecord {
  id: string;
  content: string;
  model: ContentModel;
  raw: Record<string, unknown> | undefined;
  derivedFrom: string[];
  citations: Array<{ evidenceId?: string; sourceUri?: string }>;
  sourceUri?: string;
}

function itemObject(raw: DefaultPackedItem | unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
}

function extractItemContent(raw: DefaultPackedItem | unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const obj = itemObject(parsed);
        if (obj !== undefined) {
          for (const key of ["content", "text", "serialized", "excerpt", "quote"]) {
            const value = obj[key];
            if (typeof value === "string" && value.trim().length > 0) return value;
          }
        }
      } catch {
        // raw text, not serialized JSON
      }
    }
    return raw;
  }
  const obj = itemObject(raw);
  if (obj === undefined) return "";
  for (const key of ["content", "text", "serialized", "excerpt", "quote"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

function parseTimeValue(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function buildItemRecords(rawItems: readonly DefaultPackedItem[]): ItemRecord[] {
  const records: ItemRecord[] = [];
  rawItems.forEach((raw, index) => {
    const content = extractItemContent(raw);
    if (content.trim().length === 0) return;
    const obj = itemObject(raw);
    const id =
      (typeof obj?.id === "string" && obj.id.length > 0 ? obj.id : undefined) ??
      (typeof obj?.evidenceId === "string" && obj.evidenceId.length > 0 ? obj.evidenceId : undefined) ??
      `item-${index}`;
    const derivedFrom = Array.isArray(obj?.derivedFrom)
      ? (obj?.derivedFrom as unknown[]).filter((entry): entry is string => typeof entry === "string")
      : [];
    const citations = Array.isArray(obj?.citations)
      ? (obj?.citations as unknown[])
          .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
          .map((entry) => ({
            ...(typeof entry.evidenceId === "string" ? { evidenceId: entry.evidenceId } : {}),
            ...(typeof entry.sourceUri === "string" ? { sourceUri: entry.sourceUri } : {}),
          }))
      : [];
    const sourceUri = typeof obj?.sourceUri === "string" ? obj.sourceUri : undefined;
    records.push({
      id,
      content,
      model: buildContentModel(content),
      raw: obj,
      derivedFrom,
      citations,
      ...(sourceUri !== undefined ? { sourceUri } : {}),
    });
  });
  return records;
}

function itemIsContested(record: ItemRecord): boolean {
  if (record.raw === undefined) return false;
  const raw = record.raw;
  if (Array.isArray(raw.contestedAlternatives) && raw.contestedAlternatives.length > 0) return true;
  if (raw.contested === true) return true;
  if (raw.standing === "contested" || raw.standing === "conflicting") return true;
  if (raw.type === "belief" && (raw.standing === "contested" || raw.conflict === true)) return true;
  return false;
}

interface AffectedRecords {
  records: ItemRecord[];
  models: ContentModel[];
  validityCheck: "passed" | "failed" | "skipped";
  validityFailed: boolean;
  asOfApplied: boolean;
}

function applyValidityAndTime(
  records: ItemRecord[],
  qm: QueryModel,
  input: DefaultPackedSufficiencyInput,
): AffectedRecords {
  const explicitAsOf = parseTimeValue(
    input.asOfValid !== undefined ? input.asOfValid : input.asOf,
  );
  const queryYearToken = qm.tokens.find((token) => /^(?:19|20)\d{2}$/u.test(token));
  const queryYear = queryYearToken !== undefined ? Number(queryYearToken) : undefined;
  const yearStart = queryYear !== undefined ? Date.UTC(queryYear, 0, 1) : undefined;
  const yearEnd = queryYear !== undefined ? Date.UTC(queryYear + 1, 0, 1) : undefined;
  const validStartOf = (record: ItemRecord): number | undefined => {
    if (record.raw === undefined) return undefined;
    for (const key of ["validAt", "validFrom", "validAtMs", "validFromMs"]) {
      const parsed = parseTimeValue(record.raw[key]);
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  };
  const validEndOf = (record: ItemRecord): number | undefined => {
    if (record.raw === undefined) return undefined;
    for (const key of ["invalidAt", "validTo", "invalidAtMs", "validToMs"]) {
      const parsed = parseTimeValue(record.raw[key]);
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  };
  const recordsWithMetadata = records.filter(
    (record) => validStartOf(record) !== undefined || validEndOf(record) !== undefined,
  );
  const hasMetadata = recordsWithMetadata.length > 0;

  if (explicitAsOf !== undefined) {
    if (!hasMetadata) {
      return { records, models: records.map((r) => r.model), validityCheck: "passed", validityFailed: false, asOfApplied: true };
    }
    const active = records.filter((record) => {
      const start = validStartOf(record);
      const end = validEndOf(record);
      if (start === undefined && end === undefined) return true;
      if (start !== undefined && start > explicitAsOf) return false;
      if (end !== undefined && explicitAsOf >= end) return false;
      return true;
    });
    const activeMetadata = active.filter(
      (record) => validStartOf(record) !== undefined || validEndOf(record) !== undefined,
    );
    if (activeMetadata.length === 0 && active.length === 0) {
      return { records: [], models: [], validityCheck: "failed", validityFailed: true, asOfApplied: true };
    }
    return {
      records: active,
      models: active.map((r) => r.model),
      validityCheck: "passed",
      validityFailed: false,
      asOfApplied: true,
    };
  }

  if (yearStart !== undefined && yearEnd !== undefined && hasMetadata) {
    const overlapping = records.filter((record) => {
      const start = validStartOf(record);
      const end = validEndOf(record);
      if (start === undefined && end === undefined) return true;
      if (start !== undefined && start >= yearEnd) return false;
      if (end !== undefined && end <= yearStart) return false;
      return true;
    });
    if (overlapping.length === 0) {
      return { records: [], models: [], validityCheck: "failed", validityFailed: true, asOfApplied: true };
    }
    return {
      records: overlapping,
      models: overlapping.map((r) => r.model),
      validityCheck: "passed",
      validityFailed: false,
      asOfApplied: true,
    };
  }

  const currentCue = qm.tokens.some((token) =>
    ["current", "currently", "now", "latest", "today", "active"].includes(token),
  );
  const historicalCue =
    qm.tokens.some((token) =>
      ["was", "were", "previous", "previously", "original", "originally", "history", "historical"].includes(token),
    ) || queryYear !== undefined;
  if (currentCue && !historicalCue) {
    const now = parseTimeValue(input.now);
    const fresh = records.filter((record) => {
      if (record.raw === undefined) return true;
      if (record.raw.stale === true || record.raw.superseded === true || record.raw.invalid === true) {
        return false;
      }
      if (record.raw.standing === "superseded" || record.raw.standing === "stale") return false;
      if (now !== undefined) {
        const end = validEndOf(record);
        if (end !== undefined && now >= end) return false;
        const start = validStartOf(record);
        if (start !== undefined && start > now) return false;
      }
      return true;
    });
    if (fresh.length === 0) {
      return { records: [], models: [], validityCheck: "failed", validityFailed: true, asOfApplied: false };
    }
    return {
      records: fresh,
      models: fresh.map((r) => r.model),
      validityCheck: "passed",
      validityFailed: false,
      asOfApplied: boolNow(now),
    };
  }
  const explicitAllStale = records.length > 0 && records.every((record) =>
    record.raw !== undefined &&
    (record.raw.stale === true || record.raw.superseded === true || record.raw.standing === "superseded"),
  );
  if (explicitAllStale && !historicalCue) {
    return { records: [], models: [], validityCheck: "failed", validityFailed: true, asOfApplied: false };
  }
  return {
    records,
    models: records.map((r) => r.model),
    validityCheck: hasMetadata ? "passed" : "skipped",
    validityFailed: false,
    asOfApplied: parseTimeValue(input.now) !== undefined && currentCue && !historicalCue,
  };
}

function boolNow(now: number | undefined): boolean {
  return now !== undefined;
}

function concreteTokensForLink(model: ContentModel, exclude: ReadonlySet<string>): Set<string> {
  const set = new Set<string>();
  for (const token of model.flat) {
    if (token.length < 4) continue;
    if (isRetrievalStopword(token) || isBoilerplateToken(token)) continue;
    if (exclude.has(token)) continue;
    set.add(token);
  }
  return set;
}

function recordsLinked(
  leftIndex: number,
  rightIndex: number,
  records: readonly ItemRecord[],
  qm: QueryModel,
): boolean {
  const left = records[leftIndex];
  const right = records[rightIndex];
  if (left === undefined || right === undefined) return false;
  if (left.derivedFrom.includes(right.id) || right.derivedFrom.includes(left.id)) return true;
  if (
    left.citations.some((citation) => citation.evidenceId === right.id) ||
    right.citations.some((citation) => citation.evidenceId === left.id)
  ) {
    return true;
  }
  if (left.sourceUri !== undefined && left.sourceUri === right.sourceUri) return true;
  const exclude = new Set<string>(
    qm.contentTokens.flatMap((token) => [canonicalToken(token), ...tokenParts(token)]),
  );
  const leftTokens = concreteTokensForLink(left.model, exclude);
  const rightTokens = concreteTokensForLink(right.model, exclude);
  for (const token of leftTokens) {
    if (rightTokens.has(token)) return true;
    for (const other of rightTokens) {
      if (unitsEquivalent(token, other)) return true;
    }
  }
  return false;
}

function recordsProvenanceLinked(
  leftIndex: number,
  rightIndex: number,
  records: readonly ItemRecord[],
): boolean {
  const left = records[leftIndex];
  const right = records[rightIndex];
  if (left === undefined || right === undefined) return false;
  if (left.derivedFrom.includes(right.id) || right.derivedFrom.includes(left.id)) return true;
  if (
    left.citations.some((citation) => citation.evidenceId === right.id) ||
    right.citations.some((citation) => citation.evidenceId === left.id)
  ) {
    return true;
  }
  if (left.sourceUri !== undefined && left.sourceUri === right.sourceUri) return true;
  return false;
}

function findGroundingModels(
  qm: QueryModel,
  records: readonly ItemRecord[],
  profile: DefaultRetrievalProfile,
  bridged: boolean,
  multiHop: boolean,
  asOfApplied: boolean,
): ContentModel[] {
  const groundedGroups = qm.entityGroups.filter((group) => group.grounded);
  const groundedIndexes = new Set<number>();
  if (groundedGroups.length > 0) {
    records.forEach((record, index) => {
      const hit = groundedGroups.some((group) => {
        if (group.kind === "code" && group.codeValues.length > 0) {
          if (
            group.codeValues.some((value) =>
              contentSupportsCodeSurface(record.content, value) || record.model.codeSurfaces.includes(value),
            )
          ) {
            return true;
          }
        }
        if (group.kind === "phrase") {
          return phraseExactInContent(group.parts, record.model);
        }
        return tokenExactInContent(canonicalToken(group.label), record.model);
      });
      if (hit) groundedIndexes.add(index);
    });
  }
  if (groundedIndexes.size === 0) {
    let best = 0;
    const coverages = records.map((record) => {
      const matched = qm.contentTokens.filter((token) => tokenGrounded(token, [record.model])).length;
      const value = qm.contentTokens.length > 0 ? matched / qm.contentTokens.length : 0;
      best = Math.max(best, value);
      return value;
    });
    if (best > 0) {
      if (profile === "graph_enriched" || bridged || multiHop) {
        coverages.forEach((value, index) => {
          if (value >= best * 0.8) groundedIndexes.add(index);
        });
      } else if (asOfApplied) {
        // Under an explicit temporal window, validity-filtered records are
        // complementary predicates of the same effective state (policy,
        // grant, revocation, code); allow the active set to co-ground.
        coverages.forEach((value, index) => {
          if (value >= best * 0.5) groundedIndexes.add(index);
        });
      } else {
        // Single best passage for the default route: a plausible unsupported
        // premise cannot borrow each missing predicate from an unrelated
        // distractor passage in the packed window.
        const bestIndex = coverages.findIndex((value) => value === best);
        if (bestIndex >= 0) groundedIndexes.add(bestIndex);
      }
    }
  }
  if (groundedIndexes.size > 0) {
    const graphLinked = profile === "graph_enriched" || bridged || multiHop;
    let changed = true;
    while (changed) {
      changed = false;
      for (const anchor of [...groundedIndexes]) {
        for (let other = 0; other < records.length; other += 1) {
          if (groundedIndexes.has(other)) continue;
          const linked =
            recordsProvenanceLinked(anchor, other, records) ||
            (graphLinked && recordsLinked(anchor, other, records, qm));
          if (linked) {
            groundedIndexes.add(other);
            changed = true;
          }
        }
      }
    }
  }
  if (groundedIndexes.size === 0) {
    return records.map((record) => record.model);
  }
  return [...groundedIndexes].map((index) => records[index]?.model).filter((m): m is ContentModel => m !== undefined);
}

function computeConflictVisible(
  input: DefaultPackedSufficiencyInput,
  qm: QueryModel,
  records: readonly ItemRecord[],
): boolean {
  if (input.conflictVisible === true) return true;
  const limit = Math.min(2, records.length);
  for (let index = 0; index < limit; index += 1) {
    const record = records[index];
    if (record === undefined || !itemIsContested(record)) continue;
    const anyQueryToken =
      qm.contentTokens.some((token) => tokenGrounded(token, [record.model])) ||
      qm.entityGroups.some((group) =>
        group.kind === "code" && group.codeValues.length > 0
          ? group.codeValues.some((value) => contentSupportsCodeSurface(record.content, value))
          : group.kind === "phrase"
            ? phraseExactInContent(group.parts, record.model)
            : tokenExactInContent(canonicalToken(group.label), record.model),
      );
    if (anyQueryToken) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main evaluator
// ---------------------------------------------------------------------------

function normalizeProfile(input: DefaultPackedSufficiencyInput): DefaultRetrievalProfile {
  const raw = input.profile ?? input.retrievalProfile;
  const value = typeof raw === "string" ? raw.toLowerCase() : "";
  if (value === "hash_neural_rerank" || value === "hash-neural-rerank") return "hash_neural_rerank";
  if (value === "dense_neural" || value === "dense-neural") return "dense_neural";
  if (value === "graph_enriched" || value === "graph-enriched") return "graph_enriched";
  if (value.includes("graph")) return "graph_enriched";
  if (value.includes("dense")) return "dense_neural";
  if (value.includes("rerank") || value.includes("neural")) return "hash_neural_rerank";
  return "hash_cpu";
}

function collectRawItems(input: DefaultPackedSufficiencyInput): DefaultPackedItem[] {
  if (Array.isArray(input.items)) return [...input.items];
  if (Array.isArray(input.packedItems)) return [...input.packedItems];
  if (Array.isArray(input.visibleItems)) return [...input.visibleItems];
  if (Array.isArray(input.evidence)) return [...input.evidence];
  if (Array.isArray(input.serializedEvidence)) return [...input.serializedEvidence];
  if (typeof input.serializedEvidence === "string") return [input.serializedEvidence];
  return [];
}

export function evaluateDefaultPackedSufficiency(
  input: DefaultPackedSufficiencyInput,
): DefaultPackedSufficiencyVerdict {
  const profile = normalizeProfile(input);
  const query = String(input.query ?? "");
  const rawItems = collectRawItems(input);
  const allRecords = buildItemRecords(rawItems);
  const queryExpansions = Array.isArray(input.queryExpansions)
    ? input.queryExpansions.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];

  const makeVerdict = (
    outcome: DefaultSufficiencyOutcome,
    reasonCode: DefaultSufficiencyReasonCode,
    values: {
      qm?: QueryModel;
      records: readonly ItemRecord[];
      applied: boolean;
      crossLingual: boolean;
      conflictVisible: boolean;
      asOfApplied: boolean;
      identity?: IdentityResult;
      property?: PropertyResult;
      checks: DefaultSufficiencyDiagnostic["checks"];
    },
  ): DefaultPackedSufficiencyVerdict => {
    const sufficient = outcome === "sufficient";
    return {
      sufficient,
      outcome,
      reasonCode,
      diagnostic: {
        rule: "default_packed_sufficiency",
        applied: values.applied,
        profile,
        outcome,
        reasonCode,
        itemCount: values.records.length,
        language: values.qm?.language ?? "unknown",
        crossLingual: values.crossLingual,
        conflictVisible: values.conflictVisible,
        asOfApplied: values.asOfApplied,
        entityAnchors: values.identity?.anchorsTotal ?? 0,
        entityAnchorsMatched: values.identity?.anchorsMatched ?? 0,
        requestedTargets: values.property?.targetsTotal ?? 0,
        requestedTargetsMatched: values.property?.targetsMatched ?? 0,
        endpointsTotal: values.identity?.endpointsTotal ?? 0,
        endpointsGrounded: values.identity?.endpointsGrounded ?? 0,
        checks: values.checks,
      },
    };
  };

  if (query.trim().length === 0) {
    return makeVerdict("abstain", "empty_query", {
      records: allRecords,
      applied: false,
      crossLingual: false,
      conflictVisible: false,
      asOfApplied: false,
      checks: { validity: "skipped", identity: "skipped", property: "skipped", bridge: "not_required" },
    });
  }
  if (allRecords.length === 0) {
    const qm = buildQueryModel(query, queryExpansions);
    return makeVerdict("abstain", "empty_evidence", {
      qm,
      records: [],
      applied: true,
      crossLingual: false,
      conflictVisible: false,
      asOfApplied: false,
      checks: { validity: "skipped", identity: "skipped", property: "skipped", bridge: "not_required" },
    });
  }

  const qm = buildQueryModel(query, queryExpansions);
  const affected = applyValidityAndTime(allRecords, qm, input);
  if (affected.validityFailed || affected.records.length === 0) {
    return makeVerdict("abstain", "invalid_temporal_window", {
      qm,
      records: affected.records,
      applied: true,
      crossLingual: false,
      conflictVisible: false,
      asOfApplied: affected.asOfApplied,
      checks: { validity: "failed", identity: "skipped", property: "skipped", bridge: "not_required" },
    });
  }
  const records = affected.records;
  const models = affected.models;
  const queryCognateTokens = [...new Set(qm.contentTokens)];
  let conceptBridgeEnough = false;
  if (queryCognateTokens.length >= 2) {
    let lexicallyGrounded = 0;
    const matchedCognateTokens = new Set<string>();
    for (const token of queryCognateTokens) {
      const grounded = tokenGrounded(token, models);
      if (grounded) {
        lexicallyGrounded += 1;
        continue;
      }
      const cognate = models.some((model) =>
        model.uniqueFlat.some((word) => word.length >= 3 && tokensShareCognate(token, word)),
      );
      if (cognate) matchedCognateTokens.add(token);
    }
    const lexicalFraction = queryCognateTokens.length > 0
      ? lexicallyGrounded / queryCognateTokens.length
      : 1;
    if (matchedCognateTokens.size >= 2 && lexicalFraction <= 0.45) {
      conceptBridgeEnough = true;
    }
  }
  const topContents = records.slice(0, 3).map((record) => record.content);
  const queryLanguage = detectQueryLanguage(qm.effectiveQuery);
  const hasSameLanguageEvidence =
    queryLanguage !== "unknown" &&
    topContents.some((content) => detectQueryLanguage(content) === queryLanguage);
  const crossLingual = hasSameLanguageEvidence
    ? false
    : isCrossLingualQuery(qm.effectiveQuery, topContents, input.crossLingualLikely);
  const meaningfulQueryTokens = [...new Set(qm.contentTokens)].filter(
    (token) =>
      !isFramingToken(token) &&
      !STATE_ADJECTIVES.has(token) &&
      !qm.questionCueTokens.has(token) &&
      token.length >= 2,
  );
  const groundedMeaningfulCount = meaningfulQueryTokens.filter((token) =>
    tokenGroundedWithSynonyms(token, models),
  ).length;
  const meaningfulCoverage =
    meaningfulQueryTokens.length > 0
      ? groundedMeaningfulCount / meaningfulQueryTokens.length
      : 0;
  // Long descriptive/scientific claim with most of its content units grounded:
  // a single notation variant or scientific anchor must not collapse the whole
  // answer. Short focal entity questions remain strict.
  const keywordBagQuery =
    qm.query === qm.query.toLowerCase() && !/[?？!.,;:]/u.test(qm.query);
  const strongClaimSupport =
    !keywordBagQuery &&
    !isP59OpenInterrogative(qm.query) &&
    ((meaningfulQueryTokens.length >= 8 &&
      groundedMeaningfulCount >= 4 &&
      meaningfulCoverage >= 0.6) ||
      (meaningfulQueryTokens.length >= 7 &&
        groundedMeaningfulCount >= 4 &&
        meaningfulCoverage >= 0.75));
  const firstPersonQuery = isP59FirstPerson(qm.query);
  const firstPersonEvidenceTolerance =
    firstPersonQuery && groundedMeaningfulCount >= 1;
  const multiHopChainTolerance =
    (qm.relational ||
      input.multiHopLikely === true ||
      input.bridgedEvidence === true) &&
    groundedMeaningfulCount >= 4 &&
    meaningfulCoverage >= 0.65;
  // Open anchorless conceptual/thematic question over a multi-evidence packed
  // set: allow semantic hits without literal keyword overlap.
  const openQuestionEvidence =
    isP59OpenInterrogative(qm.query) &&
    qm.entityGroups.length === 0 &&
    qm.codeSurfaces.length === 0 &&
    records.length >= 3;
  const relaxIdentity =
    strongClaimSupport ||
    firstPersonEvidenceTolerance ||
    multiHopChainTolerance ||
    openQuestionEvidence;
  const relaxProperty =
    strongClaimSupport ||
    firstPersonEvidenceTolerance ||
    openQuestionEvidence;
  const conflictVisible = computeConflictVisible(input, qm, records);
  const identity = checkIdentity(qm, models, crossLingual, {
    relaxIdentity,
    strongClaimSupport,
  });
  if (
    conceptBridgeEnough &&
    identity.nearHomonym &&
    qm.entityGroups.length === 0
  ) {
    identity.passed = true;
    identity.nearHomonym = false;
  }
  const checksBase: DefaultSufficiencyDiagnostic["checks"] = {
    validity: affected.validityCheck,
    identity: identity.passed ? "passed" : "failed",
    property: "skipped",
    bridge: "not_required",
  };

  if (!identity.passed && !conflictVisible) {
    if (
      identity.nearHomonym ||
      identity.reason === "near_homonym_mismatch"
    ) {
      return makeVerdict("abstain", "near_homonym_mismatch", {
        qm,
        records,
        applied: true,
        crossLingual,
        conflictVisible,
        asOfApplied: affected.asOfApplied,
        identity,
        checks: checksBase,
      });
    }
    if (qm.relational && identity.endpointsGrounded >= 1 && !identity.nearHomonym) {
      return makeVerdict("partial_support", "missing_bridge_hop", {
        qm,
        records,
        applied: true,
        crossLingual,
        conflictVisible,
        asOfApplied: affected.asOfApplied,
        identity,
        checks: { ...checksBase, bridge: "partial" },
      });
    }
    return makeVerdict("abstain", identity.reason ?? "missing_entity_anchor", {
      qm,
      records,
      applied: true,
      crossLingual,
      conflictVisible,
      asOfApplied: affected.asOfApplied,
      identity,
      checks: checksBase,
    });
  }

  const groundingModels = findGroundingModels(
    qm,
    records,
    profile,
    input.bridgedEvidence === true,
    input.multiHopLikely === true,
    affected.asOfApplied,
  );
  const loweredKeywordBagQuery =
    qm.questionKind === "unknown" &&
    qm.query === qm.query.toLowerCase() &&
    !/[?？!.,;:]/u.test(qm.query) &&
    qm.entityGroups.length === 0;
  const smallKeywordBagQuery =
    loweredKeywordBagQuery && input.smallCorpus === true;
  const imperativeWorkOrder = isImperativeWorkOrderQuery(qm);
  const property = checkProperty(
    qm,
    models,
    groundingModels,
    crossLingual,
    conflictVisible,
    profile,
    input.multiHopLikely === true,
    affected.asOfApplied,
    relaxProperty,
    conceptBridgeEnough,
    smallKeywordBagQuery,
    imperativeWorkOrder,
  );
  const propertyChecks: DefaultSufficiencyDiagnostic["checks"] = {
    ...checksBase,
    property: property.passed ? "passed" : "failed",
  };

  if (!property.passed) {
    if (
      qm.relational &&
      (identity.endpointsGrounded >= 1 || qm.entityGroups.length === 0 && qm.contentTokens.some((token) => tokenGrounded(token, models)))
    ) {
      return makeVerdict("partial_support", "missing_bridge_hop", {
        qm,
        records,
        applied: true,
        crossLingual,
        conflictVisible,
        asOfApplied: affected.asOfApplied,
        identity,
        property,
        checks: { ...propertyChecks, bridge: "partial" },
      });
    }
    const reason = property.reason ?? "insufficient_premise_support";
    const outcome: DefaultSufficiencyOutcome = reason === "missing_bridge_hop" ? "partial_support" : "abstain";
    return makeVerdict(outcome, reason, {
      qm,
      records,
      applied: true,
      crossLingual,
      conflictVisible,
      asOfApplied: affected.asOfApplied,
      identity,
      property,
      checks: propertyChecks,
    });
  }

  // Relational queries with visible endpoint loss or missing hop are partial.
  const bridgeCheck: DefaultSufficiencyDiagnostic["checks"]["bridge"] = !qm.relational
    ? "not_required"
    : identity.endpointsTotal >= 2 &&
        identity.endpointsGrounded < identity.endpointsTotal &&
        !relaxIdentity
      ? "partial"
      : "complete";
  if (bridgeCheck === "partial") {
    return makeVerdict("partial_support", "missing_bridge_hop", {
      qm,
      records,
      applied: true,
      crossLingual,
      conflictVisible,
      asOfApplied: affected.asOfApplied,
      identity,
      property,
      checks: { ...propertyChecks, bridge: "partial" },
    });
  }

  // Coverage floor for anchorless queries (out-of-domain / unknown controls).
  if (
    qm.entityGroups.length === 0 &&
    !crossLingual &&
    !conflictVisible &&
    !relaxProperty &&
    !conceptBridgeEnough
  ) {
    const distinctUnits = [...new Set(qm.contentTokens)].filter(
      (token) =>
        !isFramingToken(token) && !STATE_ADJECTIVES.has(token) &&
        !qm.questionCueTokens.has(token) && token.length >= 2,
    );
    if (distinctUnits.length >= 2) {
      const grounded = distinctUnits.filter((token) => tokenGroundedWithSynonyms(token, models)).length;
      const coverage = grounded / distinctUnits.length;
      const minimumMet =
        distinctUnits.length === 2 ? grounded >= 2 : grounded >= 2 && coverage >= 0.5;
      const keywordBagPartialCoverage =
        smallKeywordBagQuery && grounded >= 1;
      const imperativeDomainCoverage =
        imperativeWorkOrder && countImperativeGroundedDomainTokens(qm, models) >= 2;
      if (!minimumMet && !keywordBagPartialCoverage && !imperativeDomainCoverage) {
        if (
          qm.relational &&
          qm.contentTokens.some((token) => tokenGrounded(token, models))
        ) {
          return makeVerdict("partial_support", "missing_bridge_hop", {
            qm,
            records,
            applied: true,
            crossLingual,
            conflictVisible,
            asOfApplied: affected.asOfApplied,
            identity,
            property,
            checks: { ...propertyChecks, bridge: "partial" },
          });
        }
        return makeVerdict("abstain", "insufficient_premise_support", {
          qm,
          records,
          applied: true,
          crossLingual,
          conflictVisible,
          asOfApplied: affected.asOfApplied,
          identity,
          property,
          checks: propertyChecks,
        });
      }
      // Short unanchored queries that match several distinct sources with no
      // named subject are underspecified -> ambiguous.
      if (
        input.allowAmbiguousKeywordList !== true &&
        distinctUnits.length <= 3 &&
        !qm.tokens.some((token) => BROAD_QUERY_CUES.has(token) || TEMPORAL_QUALIFIERS.has(token)) &&
        records.length >= 3 &&
        !conflictVisible
      ) {
        const recordCoverage = (record: (typeof records)[number]): number =>
          distinctUnits.length > 0
            ? distinctUnits.filter((token) => tokenGrounded(token, [record.model])).length /
              distinctUnits.length
            : 0;
        const matching = records.filter((record) => recordCoverage(record) >= 0.5);
        const keywordBagRecordCovered =
          smallKeywordBagQuery &&
          matching.some((record) => recordCoverage(record) >= 0.75);
        const subjects = new Set<string>();
        for (const record of matching) {
          const phrase = record.model.phrases[0];
          const key =
            phrase !== undefined && phrase.words.length > 0
              ? `p:${phrase.words.join(" ")}`
              : (() => {
                  const token = record.model.flat.find(
                    (word) => !isRetrievalStopword(word) && !isBoilerplateToken(word) && word.length >= 3,
                  );
                  return token !== undefined ? `t:${token}` : `i:${record.id}`;
                })();
          subjects.add(key);
        }
        const queryNamesSubject =
          [...subjects].some((key) => {
            const words = key.startsWith("p:")
              ? key.slice(2).split(" ")
              : [key.slice(2)];
            return words.some((word) =>
              distinctUnits.some((token) => unitsEquivalent(token, word)),
            );
          }) ||
          matching.some((record) =>
            distinctUnits.every((token) => tokenGrounded(token, [record.model])),
          ) ||
          matching.some(
            (record) =>
              distinctUnits.filter((token) => tokenGrounded(token, [record.model])).length /
                distinctUnits.length >=
              0.75,
          );
        if (
          subjects.size >= 3 &&
          !firstPersonQuery &&
          !queryNamesSubject &&
          !keywordBagRecordCovered
        ) {
          return makeVerdict("abstain", "ambiguous_query", {
            qm,
            records,
            applied: true,
            crossLingual,
            conflictVisible,
            asOfApplied: affected.asOfApplied,
            identity,
            property,
            checks: propertyChecks,
          });
        }
      }
    }
  }

  // Underspecified-subject guard: a multi-content-token query whose words do
  // not name any packed passage's leading subject is ambiguous (e.g. `p95
  // latency target` or `budget dinner`), even when a distractor happens to
  // contain the generic words.
  const recordsPerSource = new Map<string, number>();
  for (const record of records) {
    const key = record.sourceUri ?? record.id;
    recordsPerSource.set(key, (recordsPerSource.get(key) ?? 0) + 1);
  }
  const hasMultiChunkSource = [...recordsPerSource.values()].some((count) => count >= 2);
  {
    const querySubjectTokens = [
      ...new Set(
        qm.contentTokens.filter(
          (token) =>
            !isFramingToken(token) &&
            !STATE_ADJECTIVES.has(token) &&
            token.length >= 2,
        ),
      ),
    ];
    const keywordBagSubjectCovered =
      smallKeywordBagQuery &&
      querySubjectTokens.length > 0 &&
      records.some(
        (record) =>
          querySubjectTokens.filter((token) =>
            tokenGroundedWithSynonyms(token, [record.model]),
          ).length /
            querySubjectTokens.length >=
          0.75,
      );
    if (
      input.allowAmbiguousKeywordList !== true &&
      !crossLingual &&
      !conflictVisible &&
      !qm.tokens.some(
        (token) =>
          BROAD_QUERY_CUES.has(token) || TEMPORAL_QUALIFIERS.has(token),
      ) &&
      !keywordBagSubjectCovered &&
      querySubjectTokens.length >= 2 &&
      records.length >= 2 &&
      recordsPerSource.size >= 2 &&
      !hasMultiChunkSource
    ) {
      let anySubjectNamed = false;
      for (const record of records) {
        const subjectWords: string[] = [];
        const phrase = record.model.phrases[0];
        if (phrase !== undefined && phrase.words.length > 0) {
          subjectWords.push(...phrase.words);
        }
        for (const entity of record.model.entityTokens) {
          subjectWords.push(entity.canonical);
          subjectWords.push(...tokenParts(entity.canonical));
          subjectWords.push(...tokenParts(entity.word));
          const base = /^([\p{L}]+)[-_]?\d+$/u.exec(entity.word)?.[1];
          if (base !== undefined) subjectWords.push(canonicalToken(base));
        }
        const leadingWord = record.model.flat.find(
          (entry) =>
            !isRetrievalStopword(entry) &&
            !isBoilerplateToken(entry) &&
            entry.length >= 3,
        );
        if (leadingWord !== undefined) subjectWords.push(leadingWord);
        if (
          subjectWords.some((word) =>
            querySubjectTokens.some(
              (token) =>
                unitsEquivalent(token, word) ||
                tokenParts(token).some((part) => unitsEquivalent(part, word)),
            ),
          )
        ) {
          anySubjectNamed = true;
          break;
        }
      }
      if (!anySubjectNamed && !firstPersonQuery) {
        return makeVerdict("abstain", "ambiguous_query", {
          qm,
          records,
          applied: true,
          crossLingual,
          conflictVisible,
          asOfApplied: affected.asOfApplied,
          identity,
          property,
          checks: propertyChecks,
        });
      }
    }
  }

  return makeVerdict("sufficient", "sufficient", {
    qm,
    records,
    applied: true,
    crossLingual,
    conflictVisible,
    asOfApplied: affected.asOfApplied,
    identity,
    property,
    checks: { ...propertyChecks, bridge: bridgeCheck },
  });
}
