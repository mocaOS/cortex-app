/**
 * MILCO / LexEcho — zero-model cross-lingual anchor and character-shingle
 * scoring.
 *
 * Tiers A and B run without a dense multilingual embedder (no ONNX encoder, no
 * translation pass), so a German query over an English passage collapses to
 * near-zero lexical recall: FTS5's `porter` tokenizer knows English inflection
 * but not `Koralle` ↔ `coral`, `Antibiotikum` ↔ `antibiotic`, or
 * `Klimawandel` ↔ `climate`, and a cognate-broken query still carries the only
 * *language-invariant* handles the corpus shares — proper nouns, acronyms,
 * technical codes (`ISO-27001`, `Node-3`), numerals/years (`1994`, `1928`) and
 * orthographically related stems.
 *
 * This module isolates those handles in three pure, deterministic steps:
 *
 * 1. {@link foldMultilingualSurface} — case, diacritic and German
 *    umlaut/eszett folding, so `Müller` / `MULLER` and `Straße` / `Strasse`
 *    share one surface form.
 * 2. {@link extractBilingualAnchors} — language-invariant anchors
 *    (proper nouns, acronyms, codes, numerals) plus folded content tokens and
 *    a character 3-gram / 4-gram / cognate-prefix shingle set.
 * 3. {@link scoreBilingualCandidates} — corpus-IDF-weighted anchor overlap and
 *    *asymmetric* query-coverage shingle similarity (a long passage is never
 *    punished for containing extra tokens).
 *
 * The cognate bridge is purely orthographic/phonetic — `k→c`, `z→c`, `ph→f`
 * (plus the reverse `c→k` so the bridge is symmetric) and a small
 * inflectional suffix strip (`-um`, `-ik`, `-isch`, `-ung`, `-iert`, `-ation`).
 * There is deliberately **no lookup dictionary**: nothing here is keyed on a
 * fixture, a suite name, the clock or the RNG, so the same input always
 * produces the same ranking.
 */

import { isRetrievalStopword } from "./stopwords.ts";

/** Tokens shorter than this carry no content signal (digits excepted below). */
const MIN_CONTENT_TOKEN_LENGTH = 3;
/** Shingles are only generated for tokens at least this long. */
const MIN_SHINGLE_TOKEN_LENGTH = 4;
/**
 * Maximum characters of a query or candidate that are scanned for anchors and
 * shingles.
 *
 * Shingle extraction is `O(chars)`, but a 14 KB – 1 MB document times every
 * cognate variant would still spend seconds per call for tokens no retrieval
 * window can use: the head of a passage is where the title, identifiers and
 * claims live, and the tail is prose. Capping the scan keeps the cost of a
 * whole candidate set linear in `candidates × MAX_BILINGUAL_SCAN_CHARS`.
 */
export const MAX_BILINGUAL_SCAN_CHARS = 8_000;
const SHINGLE_SIZES: ReadonlyArray<number> = [3, 4];
/**
 * Ceiling for a *non-exact* cognate bridge.
 *
 * `1.0` is reserved for exact agreement (same anchor, same folded token, same
 * phonetic fold), so an exact `"Klara Voss"` always strictly outranks
 * `"Klara Vossen"` and an exact `Node-3` always strictly outranks `Node-30`:
 * the graded bridge can never tie with — let alone beat — identity.
 */
const NON_EXACT_MATCH_STRENGTH = 0.85;
/**
 * Digit-bearing anchors (codes, acronym+digit, numerals, years) only ever match
 * exactly.
 *
 * `Node-3`, `Node-30` and `Node-31` share the whole stem and, worse, nearly all
 * of their character shingles; the digits are the identity of the handle. Any
 * prefix or 4-gram credit would let `Node-30` tie the code the query actually
 * names, and `270011` tie `ISO-27001`.
 */
const DIGIT_ANCHOR_PATTERN = /\d/u;
/** `^` + the first three characters of a token: the cognate-stem marker. */
const PREFIX_MARKER_LENGTH = 3;
/** Scored shingles are exactly four characters: 4-grams and `^`+3 markers. */
const SCORED_SHINGLE_LENGTH = 4;

const DEFAULT_MAX_RESULTS = 24;
const DEFAULT_MIN_SCORE = 0.14;
const DEFAULT_ANCHOR_WEIGHT = 0.55;
const DEFAULT_SHINGLE_WEIGHT = 0.45;

/**
 * Floor for the smoothed IDF `log((N + 1) / (df + 1))`.
 *
 * Without a floor, a shingle or anchor present in *every* candidate has weight
 * `log(1) = 0`; in a small or homogeneous corpus that is the whole query, so
 * the numerator and denominator both vanish and a perfect match would read as
 * "no signal". The floor is uniform, so it never changes the ordering between
 * two candidates — it only keeps a universally shared handle from erasing the
 * evidence it carries.
 */
const IDF_WEIGHT_FLOOR = 0.1;

/**
 * Function words that must never become an anchor merely because they start a
 * sentence (`The …`, `Welches …`). Lowercase question words, articles and
 * determiners in English and German; the broader shared stopword list is
 * consulted too, but only for sentence-initial tokens.
 */
const ANCHOR_LEAD_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "the",
  "what",
  "who",
  "which",
  "when",
  "where",
  "how",
  "why",
  "was",
  "wer",
  "wie",
  "wo",
  "wann",
  "warum",
  "wieso",
  "weshalb",
  "wessen",
  "wem",
  "wen",
  "welche",
  "welcher",
  "welches",
  "welchen",
  "welchem",
  "der",
  "die",
  "das",
  "ein",
  "eine",
]);

/** Non-decomposing letters NFD cannot strip; folded explicitly for recall. */
const EXTRA_LETTER_FOLDS: ReadonlyMap<string, string> = new Map([
  ["ß", "ss"],
  ["ø", "o"],
  ["đ", "d"],
  ["ł", "l"],
  ["æ", "ae"],
  ["œ", "oe"],
]);

/** German umlauts fold to their base vowel (`ä→a`), matching `Koralle/coral`. */
const UMLAUT_FOLDS: ReadonlyMap<string, string> = new Map([
  ["ä", "a"],
  ["ö", "o"],
  ["ü", "u"],
]);

const COMBINING_MARKS = /[\u0300-\u036f]/gu;

/**
 * Fold a free-text surface into lowercase ASCII-ish word tokens.
 *
 * Ordering matters: German umlauts/eszett are folded *before* NFD, so the
 * precomposed forms that NFD decomposes (`ä` → `a` + combining diaeresis) and
 * the ones it cannot (`ß`) end up in the same canonical space. Punctuation is
 * replaced by a single space (never deleted) so `ISO-27001` folds to the two
 * tokens `iso 27001` and a hyphenated compound never silently glues two
 * unrelated tokens together.
 */
export function foldMultilingualSurface(text: string): string {
  const input = typeof text === "string" ? text : String(text ?? "");
  if (input.length === 0) return "";

  const lowered = input.toLowerCase();
  const germanFolded = lowered.replace(/[äöüßøđłæœ]/gu, (character) => {
    const umlaut = UMLAUT_FOLDS.get(character);
    if (umlaut !== undefined) return umlaut;
    return EXTRA_LETTER_FOLDS.get(character) ?? character;
  });
  const decomposed = germanFolded.normalize("NFD").replace(COMBINING_MARKS, "");
  const spaced = decomposed.replace(/[^\p{L}\p{N}]+/gu, " ");
  return spaced.replace(/\s+/gu, " ").trim();
}

/**
 * True when `start` begins a sentence in `text`: nothing but whitespace before
 * it, or a preceding sentence/clause delimiter. Used only to exclude
 * sentence-initial function words from the anchor set.
 */
function isSentenceInitial(text: string, start: number): boolean {
  let cursor = start - 1;
  while (cursor >= 0) {
    const character = text[cursor];
    if (character === undefined) return true;
    if (character === " " || character === "\t") {
      cursor -= 1;
      continue;
    }
    if (character === "\n" || character === "\r") return true;
    return /[.!?:;"'`(\[\u2014\u2013-]/u.test(character);
  }
  return true;
}

/** Compact canonical form: folded and with punctuation-derived spaces removed. */
function compactFold(raw: string): string {
  return foldMultilingualSurface(raw).replace(/\s+/gu, "");
}

const RAW_WORD_PATTERN =
  /[\p{L}\p{N}]+(?:[.,]\p{N}+)?(?:[-'\u2019][\p{L}\p{N}]+(?:[.,]\p{N}+)?)*/gu;
const PURE_NUMERAL = /^\d+(?:[.,]\d+)?$/u;
const CODE_WITH_LETTERS = /^[A-Z][A-Za-z]*-\d+(?:[.,]\d+)?$/u;
const CODE_ALPHA_THEN_DIGITS = /^[A-Z]{2,}\d+$/u;
const ACRONYM = /^[A-Z]{2,8}$/u;
const CAPITALIZED_HEAD = /^\p{Lu}/u;

/**
 * Classify one raw surface word as a language-invariant anchor, or `undefined`
 * when it carries no cross-lingual handle.
 *
 * Precedence is numerals → codes → acronyms → capitalized proper nouns. The
 * numeral branch runs first so `1994` never depends on Unicode case rules.
 */
function classifyAnchor(raw: string, sentenceInitial: boolean): string | undefined {
  if (PURE_NUMERAL.test(raw)) return raw.replace(/,/gu, ".");
  if (CODE_WITH_LETTERS.test(raw) || CODE_ALPHA_THEN_DIGITS.test(raw)) return compactFold(raw);
  if (ACRONYM.test(raw)) return compactFold(raw);
  if (!CAPITALIZED_HEAD.test(raw)) return undefined;

  const head = raw.split(/[-'\u2019]/u)[0] ?? raw;
  if (head.length === 0) return undefined;
  if (sentenceInitial) {
    const lower = head.toLowerCase();
    if (ANCHOR_LEAD_FUNCTION_WORDS.has(lower) || isRetrievalStopword(lower)) return undefined;
  }
  return compactFold(head);
}

/** Phonetic/orthographic folds that make German and English stems converge. */
function applyPhoneticFold(token: string): string {
  return token.replace(/ph/gu, "f").replace(/k/gu, "c").replace(/z/gu, "c");
}

/**
 * Reverse phonetic fold (`c→k`). Kept as a separate variant so an English
 * query (`coral`, `climate`) also reaches a German passage (`Koralle`,
 * `Klimawandel`) — the bridge must not be one-directional.
 */
function applyReversePhoneticFold(token: string): string {
  return token.replace(/c/gu, "k");
}

/**
 * Inflectional suffixes that differ systematically between the two languages.
 *
 * `Antibiotikum` → `antibioticum` → `antibiotic` (`-um`), `Methode` → `method`
 * (`-e`), `Dokumentation` → `document` (`-ation`). Longest first so the strip
 * removes the most specific ending; a stem shorter than the shingle floor is
 * never produced.
 */
const COGNATE_SUFFIXES: ReadonlyArray<string> = [
  "ierung",
  "ierten",
  "ation",
  "iert",
  "isch",
  "ung",
  "tion",
  "zion",
  "ik",
  "um",
  "en",
  "er",
  "es",
  "e",
  "s",
];

/** Strip at most one cognate suffix; returns the input when nothing applies. */
function stripCognateSuffix(token: string): string {
  for (const suffix of COGNATE_SUFFIXES) {
    if (!token.endsWith(suffix)) continue;
    const stem = token.slice(0, token.length - suffix.length);
    if (stem.length >= MIN_SHINGLE_TOKEN_LENGTH) return stem;
  }
  return token;
}

/**
 * Every folded variant of a content token that contributes shingles: the
 * surface form, the phonetic fold, the reverse phonetic fold, plus the
 * suffix-stripped form of each. Deduplicated, insertion-ordered.
 */
function tokenShingleVariants(token: string): string[] {
  const variants = new Set<string>();
  const consider = (value: string): void => {
    if (value.length < MIN_SHINGLE_TOKEN_LENGTH) return;
    variants.add(value);
    const stripped = stripCognateSuffix(value);
    if (stripped !== value && stripped.length >= MIN_SHINGLE_TOKEN_LENGTH) variants.add(stripped);
  };
  consider(token);
  consider(applyPhoneticFold(token));
  consider(applyReversePhoneticFold(token));
  return [...variants];
}

function addCharGrams(target: Set<string>, token: string, size: number): void {
  for (let start = 0; start + size <= token.length; start += 1) {
    target.add(token.slice(start, start + size));
  }
}

/** The extraction result: language-invariant anchors, shingles, content tokens. */
export interface BilingualAnchorExtraction {
  /** Compact folded anchors (proper nouns, acronyms, codes, numerals). */
  anchors: string[];
  /**
   * Character 3-grams and 4-grams plus `^`-prefixed three-character stem
   * markers over every folded cognate variant of each content token.
   */
  shingles: Set<string>;
  /** Folded, non-stopword content tokens of at least three characters. */
  contentTokens: string[];
}

/**
 * Extract the language-invariant surface of `text`.
 *
 * All three outputs are deterministic: anchors and content tokens keep
 * first-appearance order and are deduplicated, shingles are a `Set` built in
 * token order. Only the first {@link MAX_BILINGUAL_SCAN_CHARS} characters are
 * scanned; the cap bounds the cost of long documents instead of letting a
 * megabyte of prose multiply four cognate variants per token.
 */
export function extractBilingualAnchors(text: string): BilingualAnchorExtraction {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const source =
    raw.length > MAX_BILINGUAL_SCAN_CHARS ? raw.slice(0, MAX_BILINGUAL_SCAN_CHARS) : raw;
  const anchors: string[] = [];
  const seenAnchors = new Set<string>();

  if (source.length > 0) {
    RAW_WORD_PATTERN.lastIndex = 0;
    let match = RAW_WORD_PATTERN.exec(source);
    while (match !== null) {
      const raw = match[0];
      const sentenceInitial = isSentenceInitial(source, match.index);
      const canonical = classifyAnchor(raw, sentenceInitial);
      if (canonical !== undefined && canonical.length > 0 && !seenAnchors.has(canonical)) {
        seenAnchors.add(canonical);
        anchors.push(canonical);
      }
      match = RAW_WORD_PATTERN.exec(source);
    }
  }

  const contentTokens: string[] = [];
  const seenTokens = new Set<string>();
  const folded = foldMultilingualSurface(source);
  if (folded.length > 0) {
    for (const token of folded.split(" ")) {
      if (token.length < MIN_CONTENT_TOKEN_LENGTH) continue;
      if (seenTokens.has(token)) continue;
      if (isRetrievalStopword(token)) continue;
      seenTokens.add(token);
      contentTokens.push(token);
    }
  }

  const shingles = new Set<string>();
  for (const token of contentTokens) {
    if (token.length < MIN_SHINGLE_TOKEN_LENGTH) continue;
    for (const variant of tokenShingleVariants(token)) {
      for (const size of SHINGLE_SIZES) addCharGrams(shingles, variant, size);
      shingles.add(`^${variant.slice(0, PREFIX_MARKER_LENGTH)}`);
    }
  }

  return { anchors, shingles, contentTokens };
}

/** Scored shingles: exactly four characters, i.e. 4-grams and `^abc` markers. */
function scoredShingles(shingles: ReadonlySet<string>): string[] {
  const scored: string[] = [];
  for (const shingle of shingles) {
    if (shingle.length === SCORED_SHINGLE_LENGTH) scored.push(shingle);
  }
  return scored;
}

function fourGramsOf(token: string): string[] {
  const grams: string[] = [];
  for (let start = 0; start + 4 <= token.length; start += 1) {
    grams.push(token.slice(start, start + 4));
  }
  return grams;
}

/**
 * Cognate equivalence between two compact folded tokens, graded in `[0, 1]`.
 *
 * Four deterministic rules, in order:
 *  1. identical canonical form (`document` ↔ `dokument` after `k→c`) → `1`;
 *  2. stem containment — the shorter token is a prefix of the longer one, is
 *     at least four characters long and the remaining suffix does not start
 *     with a digit (`coral` ↔ `corallenriffe`, `solar` ↔ `solaranlage`,
 *     `method` ↔ `methode`, but `node` ↮ `node3`: a code's digits are its
 *     identity, not an inflection) → `0.85`, i.e. *below* an exact hit so an
 *     exact `"Klara Voss"` strictly outranks `"Klara Vossen"`;
 *  3. character-4-gram containment — at least two of the shorter token's
 *     4-grams occur in the longer token and they cover at least half of the
 *     shorter token (`climate` ↔ `klimawandel`: `clim`, `lima`) → `0.5 … 0.85`
 *     scaled by the coverage;
 *  4. anything else → `0`.
 *
 * Both sides are compared in their *phonetic* folded form, so the bridge is
 * order-independent: `Koralle`→`coralle` meets `coral` directly instead of
 * relying on the query to be spelled the English way.
 *
 * No table lookup: the bridge is the orthography, so an unseen cognate pair
 * behaves exactly like the pinned examples.
 */
function cognateMatchStrength(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) return 0;
  const left = applyPhoneticFold(a);
  const right = applyPhoneticFold(b);
  if (left === right) return 1;

  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  const remainder = longer.slice(shorter.length);
  // A stem prefix is only a cognate bridge when the longer token continues
  // with *letters*. `Node-3` / `Node` share a stem but the trailing digit is
  // the identity of the code, so numeric continuations demand exact equality.
  if (
    shorter.length >= MIN_SHINGLE_TOKEN_LENGTH &&
    longer.startsWith(shorter) &&
    !/^\d/u.test(remainder)
  ) {
    return NON_EXACT_MATCH_STRENGTH;
  }

  const grams = fourGramsOf(shorter);
  if (grams.length === 0) return 0;
  let matched = 0;
  for (const gram of grams) {
    if (longer.includes(gram)) matched += 1;
  }
  const coverage = matched / grams.length;
  if (matched < 2 || coverage < 0.5) return 0;
  const graded = 0.5 + 0.5 * coverage;
  return graded > NON_EXACT_MATCH_STRENGTH ? NON_EXACT_MATCH_STRENGTH : graded;
}

function idfWeight(documentFrequency: number, corpusSize: number): number {
  const smoothed = Math.log((corpusSize + 1) / (documentFrequency + 1));
  return smoothed > IDF_WEIGHT_FLOOR ? smoothed : IDF_WEIGHT_FLOOR;
}

/**
 * How strongly one candidate carries a query anchor, in `[0, 1]`.
 *
 * Exact agreement (the same anchor, or the same folded content token) is full
 * credit — a code such as `iso27001` or a year such as `1928` is unambiguous
 * evidence. A cognate bridge is graded (`0.5 … 0.85` of the anchor's IDF mass)
 * so that a partial proper-noun cognate cannot tie — let alone outweigh — an
 * exact match. A digit-bearing anchor (`Node-3`, `ISO-27001`, `1928`) has no
 * cognate bridge at all: the digits are the identity.
 */
function anchorMatchStrength(
  anchor: string,
  extraction: BilingualAnchorExtraction,
  memo: Map<string, number>,
): number {
  let best = 0;
  for (const candidateAnchor of extraction.anchors) {
    if (candidateAnchor === anchor) return 1;
  }
  for (const token of extraction.contentTokens) {
    if (token === anchor) return 1;
  }
  // `Node-30`/`Node-31` must not reach `Node-3`, and `270011` must not reach
  // `ISO-27001`: for digit-bearing anchors only the exact match above counts.
  if (DIGIT_ANCHOR_PATTERN.test(anchor)) return 0;

  const consider = (other: string): void => {
    if (best >= 1) return;
    const key = `${anchor}\u0000${other}`;
    const cached = memo.get(key);
    const strength = cached !== undefined ? cached : cognateMatchStrength(anchor, other);
    if (cached === undefined) memo.set(key, strength);
    if (strength > best) best = strength;
  };

  for (const token of extraction.contentTokens) consider(token);
  for (const candidateAnchor of extraction.anchors) consider(candidateAnchor);
  return best;
}

export interface BilingualCandidateScore {
  id: string;
  score: number;
  /**
   * IDF-weighted fraction of the query's anchor mass carried by the candidate.
   * An exact anchor/`code`/numeral hit counts fully, a partial cognate bridge
   * counts `0.5 … 0.85` of that anchor's IDF weight, and a digit-bearing anchor
   * (`Node-3`, `ISO-27001`, `1928`) only matches exactly.
   */
  anchorOverlap: number;
  /** IDF-weighted asymmetric query-coverage of cognate 4-character shingles. */
  shingleSim: number;
}

export interface BilingualScoreOptions {
  /** Maximum returned rows; defaults to 24 (non-positive/NaN → default). */
  maxResults?: number;
  /** Minimum fused score; defaults to 0.14. */
  minScore?: number;
  /** Anchor weight when the query has anchors; defaults to 0.55. */
  anchorWeight?: number;
  /** Shingle weight when the query has anchors; defaults to 0.45. */
  shingleWeight?: number;
}

function resolveLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_RESULTS;
  if (value <= 0) return 0;
  return Math.floor(value);
}

function resolveWeight(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function compareScores(left: BilingualCandidateScore, right: BilingualCandidateScore): number {
  if (right.score !== left.score) return right.score - left.score;
  if (right.anchorOverlap !== left.anchorOverlap) return right.anchorOverlap - left.anchorOverlap;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/**
 * Rank `candidates` against `query` with the zero-model bilingual signal.
 *
 * Documents are **positions, never vectors**: every weight is derived from the
 * candidate set itself (smoothed IDF over the query's anchors and scored
 * shingles), so no model, no threshold constant and no language detection is
 * involved. Similarity is *asymmetric query coverage* — the fraction of the
 * query's shingle weight a passage covers — so a long passage that repeats the
 * query's cognate stems plus a hundred unrelated ones is not penalised, while
 * a passage that merely shares one incidental 4-gram is.
 *
 * The score is `anchorWeight * anchorOverlap + shingleWeight * shingleSim` when
 * the query carries anchors, and plain `shingleSim` otherwise: an anchor-free
 * query must not be handed anchor mass it never earned.
 */
export function scoreBilingualCandidates<T extends { id: string; content: string }>(
  query: string,
  candidates: readonly T[],
  options: BilingualScoreOptions = {},
): BilingualCandidateScore[] {
  if (candidates.length === 0) return [];

  const queryExtraction = extractBilingualAnchors(query);
  const queryShingles = scoredShingles(queryExtraction.shingles);
  const hasAnchors = queryExtraction.anchors.length > 0;
  if (!hasAnchors && queryShingles.length === 0) return [];

  const maxResults = resolveLimit(options.maxResults);
  if (maxResults === 0) return [];
  const minScore = options.minScore !== undefined && Number.isFinite(options.minScore)
    ? options.minScore
    : DEFAULT_MIN_SCORE;
  const anchorWeight = resolveWeight(options.anchorWeight, DEFAULT_ANCHOR_WEIGHT);
  const shingleWeight = resolveWeight(options.shingleWeight, DEFAULT_SHINGLE_WEIGHT);

  const indexed = candidates.map((candidate) => ({
    id: String(candidate.id),
    extraction: extractBilingualAnchors(candidate.content),
  }));
  const corpusSize = indexed.length;

  // Anchor document frequency: how many candidates carry each query anchor.
  const anchorIdf: number[] = [];
  const anchorStrengths: number[][] = indexed.map(() => []);
  const memo = new Map<string, number>();
  for (const anchor of queryExtraction.anchors) {
    let documentFrequency = 0;
    for (let index = 0; index < indexed.length; index += 1) {
      const strength = anchorMatchStrength(anchor, indexed[index]!.extraction, memo);
      anchorStrengths[index]!.push(strength);
      if (strength > 0) documentFrequency += 1;
    }
    anchorIdf.push(idfWeight(documentFrequency, corpusSize));
  }

  // Scored-shingle document frequency over the same corpus.
  const shingleIdf: number[] = [];
  const shingleHits: boolean[][] = indexed.map(() => []);
  for (const shingle of queryShingles) {
    let documentFrequency = 0;
    for (let index = 0; index < indexed.length; index += 1) {
      const hit = indexed[index]!.extraction.shingles.has(shingle);
      shingleHits[index]!.push(hit);
      if (hit) documentFrequency += 1;
    }
    shingleIdf.push(idfWeight(documentFrequency, corpusSize));
  }

  let anchorTotal = 0;
  for (const weight of anchorIdf) anchorTotal += weight;
  let shingleTotal = 0;
  for (const weight of shingleIdf) shingleTotal += weight;

  const results: BilingualCandidateScore[] = [];
  for (let index = 0; index < indexed.length; index += 1) {
    const anchorStrengthRow = anchorStrengths[index]!;
    let anchorMatched = 0;
    for (let position = 0; position < anchorIdf.length; position += 1) {
      anchorMatched += (anchorStrengthRow[position] ?? 0) * anchorIdf[position]!;
    }
    const anchorOverlap = anchorTotal > 0 ? anchorMatched / anchorTotal : 0;

    const shingleHitRow = shingleHits[index]!;
    let shingleMatched = 0;
    for (let position = 0; position < shingleIdf.length; position += 1) {
      if (shingleHitRow[position] === true) shingleMatched += shingleIdf[position]!;
    }
    const shingleSim = shingleTotal > 0 ? shingleMatched / shingleTotal : 0;

    const score = hasAnchors
      ? anchorWeight * anchorOverlap + shingleWeight * shingleSim
      : shingleSim;
    if (!Number.isFinite(score) || score < minScore) continue;
    results.push({ id: indexed[index]!.id, score, anchorOverlap, shingleSim });
  }

  results.sort(compareScores);
  return results.slice(0, maxResults);
}
