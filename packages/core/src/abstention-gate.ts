/**
 * Wave 42 A2 — Evidence-Sufficiency & Abstention Gate.
 *
 * OB-12 requires retrieval to be evidence-first and honest, including the
 * right to answer "nothing known". This module is the pure, deterministic
 * decision layer that runs after hybrid retrieval and before answer assembly:
 * given the query and the ranked candidate batch, it decides whether the
 * retrieved evidence actually suffices to ground an answer.
 *
 * Three strictly general refusal rules (no dataset-specific vocabulary):
 *
 * 1. Calibrated dense-only OOD floor (`ungrounded_dense_ood`) — when the
 *    lexical arm found nothing, a calibrated embedder scores the best
 *    candidate below its low-confidence band and the reranker sees no crisp
 *    winner, the match is an embedding-space coincidence rather than evidence.
 * 2. Distinguishing anchor grounding (`near_homonym_mismatch` /
 *    `missing_entity_anchor`) — versioned/code identifiers (`Orion-9`,
 *    `RFC-8446`, `v4.2`) and multi-word proper names (`Aurora Payroll`) are
 *    exact identifiers. If the query names one verbatim while the candidates
 *    only contain a sibling (`Orion-7`, `Aurora Payments`) or nothing at all,
 *    a same-language answer would be about the wrong entity.
 * 3. Plausible unsupported premise (`insufficient_premise_support`) — when a
 *    candidate contains the query's entity anchor but none of the query's
 *    distinguishing predicate/attribute terms appear across the top
 *    candidates, at low dense and rerank confidence, the corpus knows the
 *    entity but not the asked property.
 *
 * Safety invariants:
 * - Cross-lingual queries (auto-detected from script or English/German
 *   function-word and diacritic profiles, or declared by the caller) are
 *   never falsely abstained: lexical overlap is expected to be zero.
 * - Short/broad queries (< 3 non-stopword content tokens) never trigger the
 *   unsupported-premise guard.
 * - High-confidence semantic matches (`topDense >= 0.62` or neural
 *   `topRerank >= 0.45` for Rule 3; `topDense >= 0.56` or a crisp neural
 *   reranker win for Rule 1) always pass, so conceptual paraphrases and
 *   cross-lingual EN/DE matches are not rejected.
 *
 * Zero `process.env` reads, zero I/O, zero external dependencies.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

export type AbstentionReason =
  | "ungrounded_dense_ood"
  | "missing_entity_anchor"
  | "near_homonym_mismatch"
  | "insufficient_premise_support";

export interface AbstentionCandidate {
  /** Stable candidate identifier from the retrieval result. */
  id: string;
  /** Candidate text that would be cited as evidence. */
  content: string;
  /** Final fused/rank score used by the caller's ordering. */
  score: number;
  /** Cosine similarity from a calibrated embedder, when available. */
  denseScore?: number;
  /** Reranker score, when a reranker (neural or local cross-encoder) ran. */
  rerankScore?: number;
  /** Whether the lexical (FTS) arm returned this candidate. */
  ftsHit: boolean;
  /** Whether the candidate grounds the query's claim key. */
  claimKeyHit?: boolean;
  /** True for generic fallback candidates that must not ground an answer. */
  isFallbackOnly?: boolean;
}

export interface AbstentionGateInput {
  query: string;
  candidates: readonly AbstentionCandidate[];
  /** True when `minCosine` is a calibrated cosine threshold (not a raw logit). */
  calibratedEmbedder: boolean;
  /** Calibrated cosine floor; defaults to 0.50. */
  minCosine?: number;
  /** True when the reranker is a neural cross-encoder whose scores are trusted. */
  neuralReranked: boolean;
  /** Total lexical candidates returned before the top-k cut. */
  ftsTotalCandidates: number;
  /** Caller override; when true the gate suppresses same-language rules. */
  crossLingualLikely?: boolean;
}

export interface AbstentionGateDiagnostics {
  anchorsFound: string[];
  anchorsMatched: string[];
  codeTokensMissing: string[];
  topDense: number;
  topRerank?: number;
  crossLingualDetected: boolean;
}

export interface AbstentionGateVerdict {
  abstain: boolean;
  reason?: AbstentionReason;
  diagnostics: AbstentionGateDiagnostics;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Extra cosine margin above the calibrated floor before we trust a dense hit. */
const DENSE_OOD_MARGIN = 0.06;
const DEFAULT_MIN_COSINE = 0.5;
/** A reranker rescues a low-dense match only when it is both strong and crisp. */
const RERANK_RESCUE_TOP = 0.75;
const RERANK_RESCUE_SINGLE_TOP = 0.78;
const RERANK_RESCUE_SPREAD = 0.2;
/** A very confident neural rerank overrides proper-name homonym detection. */
const HOMONYM_RERANK_CEILING = 0.8;
/** Dense band and rerank ceiling below which a missing entity anchor is decisive. */
const MISSING_ANCHOR_DENSE_CEILING = 0.65;
const MISSING_ANCHOR_RERANK_CEILING = 0.55;
/** Premise-support guard thresholds. */
const PREMISE_DENSE_CEILING = 0.6;
const PREMISE_RERANK_CEILING = 0.4;
const MIN_PREMISE_CONTENT_TOKENS = 3;
/** Conservative prefix matching minimum, aligned with the CPU reranker. */
const PREFIX_MATCH_MIN_STEM = 6;
const TOP_CANDIDATES = 3;

function sanitizeScore(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// ---------------------------------------------------------------------------
// Tokenization and normalization
// ---------------------------------------------------------------------------

const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const ASCII_WORD_PATTERN = /[a-z0-9]+/g;
const NON_ASCII_PATTERN = /[^\x00-\x7F]/u;
const SENTENCE_BREAK_PATTERN = /[.!?\n]/u;
const CAPITALIZED_PATTERN = /^[\p{Lu}\p{Lt}]/u;
const LETTERS_ONLY_PATTERN = /^[\p{L}]+$/u;

function normalizeText(text: string): string {
  return NON_ASCII_PATTERN.test(text)
    ? text.normalize("NFKC").toLowerCase()
    : text.toLowerCase();
}

function tokenizeWords(text: string): string[] {
  const normalized = NON_ASCII_PATTERN.test(text)
    ? text.normalize("NFKC").toLowerCase()
    : text.toLowerCase();
  const pattern = NON_ASCII_PATTERN.test(text) ? WORD_TOKEN_PATTERN : ASCII_WORD_PATTERN;
  pattern.lastIndex = 0;
  return normalized.match(pattern) ?? [];
}

function isWordChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const char = text[index];
  if (char === undefined) return false;
  return /[\p{L}\p{N}_]/u.test(char);
}

/** Verbatim, boundary-checked occurrence of a lowercased token in lowercased text. */
function containsToken(loweredText: string, token: string): boolean {
  if (token.length === 0) return false;
  let index = loweredText.indexOf(token);
  while (index >= 0) {
    if (!isWordChar(loweredText, index - 1) && !isWordChar(loweredText, index + token.length)) {
      return true;
    }
    index = loweredText.indexOf(token, index + 1);
  }
  return false;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  const lower = sorted[mid - 1] ?? 0;
  const upper = sorted[mid] ?? 0;
  return (lower + upper) / 2;
}

// ---------------------------------------------------------------------------
// Cross-lingual detection (general script + English/German cues)
// ---------------------------------------------------------------------------

const ENGLISH_CUES: ReadonlySet<string> = new Set([
  "the", "a", "is", "are", "was", "were", "what", "which", "who", "whom",
  "whose", "when", "where", "why", "how", "does", "do", "did", "for", "of", "to",
  "with", "from", "that", "this", "these", "those", "have", "has", "had", "will",
  "would", "should", "could", "can", "not", "and", "or", "but", "by", "on", "at",
  "it", "its", "be", "been", "according", "many", "much", "often", "each", "every",
  "any", "some", "all", "more", "most", "only", "also", "just", "there", "here",
  "however", "therefore", "thus", "hence", "meanwhile", "otherwise", "instead",
  "already", "almost", "quite", "rather", "perhaps", "maybe", "indeed", "regarding",
  "concerning", "respectively", "per", "via", "versus", "vs", "between", "among",
  "through", "throughout", "since", "until", "against", "around", "across", "along",
  "behind", "beside", "besides", "beyond", "near", "without", "within", "onto",
  "upon", "nor", "yet", "because", "while", "whereas", "although", "though",
  "unless", "whether", "even", "still", "again", "ever", "never", "tell", "show",
  "give", "list", "find", "name", "please", "exactly",
]);

const GERMAN_CUES: ReadonlySet<string> = new Set([
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer",
  "eines", "ist", "sind", "war", "waren", "gewesen", "wird", "werden", "wurde",
  "wurden", "worden", "hat", "haben", "hatte", "hatten", "gehabt", "wie", "wer",
  "wann", "wo", "warum", "welche", "welcher", "welches", "welchen", "welchem",
  "welchem", "womit", "wofür", "wofür", "wodurch", "wieso", "weshalb", "für", "mit",
  "von", "vom", "zu", "zum", "zur", "auf", "aus", "bei", "beim", "nach", "über",
  "uber", "unter", "zwischen", "gegen", "ohne", "um", "durch", "seit", "bis",
  "nicht", "kein", "keine", "keinen", "keinem", "keiner", "und", "oder", "aber",
  "denn", "weil", "dass", "daß", "ob", "als", "wenn", "dann", "auch", "noch",
  "schon", "bereits", "nur", "sehr", "mehr", "alle", "alles", "jede", "jeder",
  "jedes", "dieser", "diese", "dieses", "diesen", "diesem", "im", "am", "sich",
  "uns", "euch", "mein", "meine", "meinen", "meinem", "dein", "deine", "deinen",
  "sein", "seine", "seinen", "seinem", "ihre", "ihren", "ihrem", "unser", "unsere",
  "unseren", "euer", "eure", "euren", "lässt", "lassen", "muss", "musst", "müssen",
  "musste", "konnte", "konnten", "kann", "kannst", "können", "soll", "sollst",
  "sollen", "sollte", "darf", "darfst", "dürfen", "durfte", "mag", "mögen", "möchte",
  "würde", "würden", "gibt", "nenne", "zeige", "bitte", "wofür", "wodurch",
]);

type LanguageId = "en" | "de" | "unknown";

function detectLanguage(text: string): LanguageId {
  const tokens = tokenizeWords(text);
  if (tokens.length === 0) return "unknown";
  let en = 0;
  let de = 0;
  for (const token of tokens) {
    if (ENGLISH_CUES.has(token)) en += 1;
    if (GERMAN_CUES.has(token)) de += 1;
  }
  const lowered = normalizeText(text);
  const umlauts = lowered.match(/[äöüß]/gu)?.length ?? 0;
  if (umlauts > 0) de += 2;
  if (de > en && de >= 1) return "de";
  if (en > de && en >= 1) return "en";
  return "unknown";
}

const SCRIPT_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "latin", pattern: /\p{Script=Latin}/gu },
  { name: "cyrillic", pattern: /\p{Script=Cyrillic}/gu },
  { name: "greek", pattern: /\p{Script=Greek}/gu },
  { name: "arabic", pattern: /\p{Script=Arabic}/gu },
  { name: "hebrew", pattern: /\p{Script=Hebrew}/gu },
  {
    name: "cjk",
    pattern: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu,
  },
  { name: "devanagari", pattern: /\p{Script=Devanagari}/gu },
];

function dominantScript(text: string): string | undefined {
  let best: string | undefined;
  let bestCount = 0;
  for (const { name, pattern } of SCRIPT_PATTERNS) {
    pattern.lastIndex = 0;
    const count = text.match(pattern)?.length ?? 0;
    if (count > bestCount) {
      bestCount = count;
      best = name;
    }
  }
  return best;
}

function detectCrossLingual(
  query: string,
  contents: readonly string[],
  explicit: boolean | undefined,
): boolean {
  if (explicit === true) return true;
  const queryScript = dominantScript(query);
  const queryLanguage = detectLanguage(query);
  // Inspect every top candidate: a same-language distractor at rank 1 must not
  // hide a cross-lingual gold document at rank 2 or 3.
  for (const content of contents) {
    const contentScript = dominantScript(content);
    if (queryScript && contentScript && queryScript !== contentScript) return true;
    if (queryLanguage === "unknown") continue;
    const contentLanguage = detectLanguage(content);
    if (contentLanguage !== "unknown" && contentLanguage !== queryLanguage) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Hard anchor extraction: code/version identifiers and proper noun phrases
// ---------------------------------------------------------------------------

interface CodeAnchor {
  /** Normalized verbatim identifier, e.g. "orion-9", "rfc-8446", "v4.2". */
  value: string;
  /** Leading alphabetic family base, e.g. "orion". */
  base: string;
  /** Remaining versioned suffix, e.g. "-9". */
  suffix: string;
}

interface ProperPhrase {
  /** Lowercased words of the proper phrase in query order. */
  words: string[];
}

interface HardAnchors {
  code: CodeAnchor[];
  phrases: ProperPhrase[];
  /** Genuine mid-sentence Capitalized proper-noun tokens (single-word anchors). */
  properTokens: string[];
  /** Flattened diagnostic labels for anchorsFound. */
  labels: string[];
  /** Lowercased words belonging to any anchor (for Rule 3 exclusion). */
  words: Set<string>;
}

/**
 * Strict code/version identifier: ASCII letters, optional separator, digits,
 * optional decimal version. Trailing noun suffixes (`p95-Latenz`,
 * `DSGVO-17-Prüfung`) are deliberately NOT absorbed.
 */
const CODE_IDENTIFIER_PATTERN =
  /(?<![A-Za-z0-9])[A-Za-z]{1,16}[-_]?\d+(?:\.\d+)?(?![A-Za-z0-9])/gu;

function splitCodeIdentifier(value: string): { base: string; suffix: string } | undefined {
  const match = /^([\p{L}]+)(.*)$/u.exec(value);
  if (!match) return undefined;
  const base = (match[1] ?? "").toLowerCase();
  const suffix = (match[2] ?? "").toLowerCase();
  if (base.length === 0 || suffix.length === 0) return undefined;
  return { base, suffix };
}

function extractCodeAnchors(text: string): CodeAnchor[] {
  const normalized = text.normalize("NFKC");
  const anchors: CodeAnchor[] = [];
  const seen = new Set<string>();
  for (const match of normalized.match(CODE_IDENTIFIER_PATTERN) ?? []) {
    // Normalize whitespace/punctuation around the identifier; keep - _ . inside.
    const value = match.toLowerCase();
    if (seen.has(value)) continue;
    const parts = splitCodeIdentifier(value);
    if (!parts) continue;
    seen.add(value);
    anchors.push({ value, base: parts.base, suffix: parts.suffix });
  }
  return anchors;
}

interface QueryToken {
  raw: string;
  lower: string;
  start: number;
  end: number;
  sentenceStart: boolean;
  capitalized: boolean;
}

const QUESTION_AND_LEAD_WORDS: ReadonlySet<string> = new Set([
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how", "is",
  "are", "was", "were", "does", "do", "did", "can", "could", "will", "would",
  "should", "must", "has", "have", "had", "tell", "show", "give", "list", "find",
  "name", "please", "compare", "explain", "describe", "summarize", "summarise",
  "check", "wie", "was", "wer", "wann", "wo", "warum", "welche", "welcher",
  "welches", "welchen", "welchem", "womit", "wofür", "wodurch", "wieso", "weshalb",
  "ist", "sind", "war", "waren", "hat", "haben", "kann", "können", "muss", "müssen",
  "soll", "sollen", "gibt", "nenne", "zeige", "bitte",
]);

/** Capitalized common/calendar words that are not proper-noun anchors. */
const COMMON_CAPITALIZED_WORDS: ReadonlySet<string> = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "english", "german", "europe",
  "european", "north", "south", "east", "west", "internet", "intranet",
]);

const QUERY_TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}_-]*/gu;

function scanQueryTokens(query: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  const normalized = query.normalize("NFKC");
  let previousEnd = 0;
  let first = true;
  QUERY_TOKEN_PATTERN.lastIndex = 0;
  for (const match of normalized.matchAll(QUERY_TOKEN_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const end = start + raw.length;
    const between = normalized.slice(previousEnd, start);
    const sentenceStart = first || SENTENCE_BREAK_PATTERN.test(between);
    const lower = raw.toLowerCase();
    // All-caps acronyms ("SLA", "RFC") are identifiers, not proper-name
    // phrases; treating them as entity words would wrongly exclude the asked
    // attribute from the premise-support check.
    const allCaps = raw.length >= 2 && /^\p{Lu}+$/u.test(raw);
    const capitalized = CAPITALIZED_PATTERN.test(raw) && !allCaps;
    tokens.push({ raw, lower, start, end, sentenceStart, capitalized });
    previousEnd = end;
    first = false;
  }
  return tokens;
}

function isLeadOnlyWord(token: QueryToken): boolean {
  return isRetrievalStopword(token.lower) || QUESTION_AND_LEAD_WORDS.has(token.lower);
}

/**
 * Pure syntactic detector for multi-hop / relational queries: a relative or
 * conditional clause (`that`, `when`, `which`, `whose`, `where`, …) after the
 * leading question word connects two entities/clauses. One supporting hop can
 * legitimately lack the other hop's entity, so same-language missing-anchor
 * and unsupported-premise guards must stand down on these queries.
 */
const CLAUSE_CONNECTOR_WORDS: ReadonlySet<string> = new Set([
  "that", "which", "when", "whose", "where", "who", "whom", "if", "while",
  "unless", "whether", "whoever", "whichever", "whenever", "wherever",
]);

export function isMultiHopOrClauseQuery(query: string): boolean {
  const normalized = normalizeText(query)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (normalized.length === 0) return false;
  const tokens = normalized.split(" ");
  // A connector in leading position is the interrogative head ("Which team…",
  // "Where does…"), not a relative/conditional clause link.
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== undefined && CLAUSE_CONNECTOR_WORDS.has(token)) return true;
  }
  return false;
}

function extractHardAnchors(query: string): HardAnchors {
  const code = extractCodeAnchors(query);
  const tokens = scanQueryTokens(query);
  const phrases: ProperPhrase[] = [];
  const properTokens: string[] = [];
  const labels: string[] = [];
  const words = new Set<string>();
  const seenLabels = new Set<string>();
  const phraseTokenSet = new Set<string>();

  const addLabel = (label: string): void => {
    if (seenLabels.has(label)) return;
    seenLabels.add(label);
    labels.push(label);
  };
  const addWordParts = (text: string): void => {
    for (const part of text.match(WORD_TOKEN_PATTERN) ?? []) words.add(part.toLowerCase());
  };
  const matchesCodeAnchor = (lower: string): boolean =>
    code.some(
      (anchor) =>
        lower === anchor.value ||
        lower.startsWith(`${anchor.value}-`) ||
        lower.startsWith(`${anchor.value}_`),
    );
  const addPhraseWords = (phraseWords: string[]): void => {
    const normalizedWords = phraseWords
      .map((word) => word.toLowerCase())
      .filter((word) => word.length > 0);
    // Reject phrases that have no alphabetic substance (e.g. stray numerics).
    if (!normalizedWords.some((word) => LETTERS_ONLY_PATTERN.test(word))) return;
    const key = normalizedWords.join(" ");
    if (seenLabels.has(key)) return;
    phrases.push({ words: normalizedWords });
    addLabel(key);
    for (const word of normalizedWords) {
      addWordParts(word);
      phraseTokenSet.add(word);
    }
  };

  // Code anchors are already exact identifiers; register them first.
  for (const anchor of code) {
    addLabel(anchor.value);
    addWordParts(anchor.value);
  }

  // German nouns are always capitalized, so a single capitalized token in a
  // German query is not evidence of a proper noun. Code anchors still apply.
  const queryIsGerman = detectLanguage(query) === "de";
  if (!queryIsGerman) {
    // ONLY consecutive mid-sentence Capitalized tokens form multi-word proper
    // noun phrases. A capitalized word + lowercase word is never merged.
    let run: QueryToken[] = [];
    const flushRun = (): void => {
      if (run.length >= 2) {
        addPhraseWords(run.map((token) => token.lower));
      }
      for (const token of run) {
        if (matchesCodeAnchor(token.lower)) continue;
        if (COMMON_CAPITALIZED_WORDS.has(token.lower)) continue;
        if (!properTokens.includes(token.lower)) properTokens.push(token.lower);
      }
      run = [];
    };

    for (const token of tokens) {
      const eligible =
        token.capitalized &&
        !token.sentenceStart &&
        !isLeadOnlyWord(token) &&
        !COMMON_CAPITALIZED_WORDS.has(token.lower);
      if (!eligible) {
        flushRun();
        continue;
      }
      run.push(token);
    }
    flushRun();

    for (const token of properTokens) {
      if (phraseTokenSet.has(token)) continue;
      addLabel(token);
      addWordParts(token);
    }
    // Phrase tokens are also genuine proper-noun tokens for missing-anchor
    // checks, but their parts are already registered through addPhraseWords.
    for (const phrase of phrases) {
      for (const word of phrase.words) {
        if (matchesCodeAnchor(word)) continue;
        if (COMMON_CAPITALIZED_WORDS.has(word)) continue;
        if (!properTokens.includes(word)) properTokens.push(word);
      }
    }
  }

  return { code, phrases, properTokens, labels, words };
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

interface PreparedCandidate {
  id: string;
  content: string;
  lowered: string;
  wordStems: Set<string>;
  wordTokens: string[];
  casedTokens: string[];
  codeAnchors: CodeAnchor[];
  score: number;
  denseScore: number;
  rerankScore: number | undefined;
  ftsHit: boolean;
  claimKeyHit: boolean;
  isFallbackOnly: boolean;
}

const CASED_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

function tokenizeCasedWords(text: string): string[] {
  const normalized = text.normalize("NFKC");
  CASED_TOKEN_PATTERN.lastIndex = 0;
  return normalized.match(CASED_TOKEN_PATTERN) ?? [];
}

function prepareCandidate(candidate: AbstentionCandidate): PreparedCandidate {
  const lowered = normalizeText(candidate.content);
  const wordTokens = tokenizeWords(candidate.content);
  const wordStems = new Set<string>();
  for (const token of wordTokens) {
    wordStems.add(token);
    wordStems.add(retrievalStem(token));
  }
  const score = sanitizeScore(candidate.score);
  const hasDense = candidate.denseScore !== undefined;
  const denseScore = hasDense ? sanitizeScore(candidate.denseScore) : score;
  const hasRerank = candidate.rerankScore !== undefined;
  const rerankScore = hasRerank ? sanitizeScore(candidate.rerankScore) : undefined;
  return {
    id: candidate.id,
    content: candidate.content,
    lowered,
    wordStems,
    wordTokens,
    casedTokens: tokenizeCasedWords(candidate.content),
    codeAnchors: extractCodeAnchors(candidate.content),
    score,
    denseScore,
    rerankScore,
    ftsHit: candidate.ftsHit,
    claimKeyHit: candidate.claimKeyHit === true,
    isFallbackOnly: candidate.isFallbackOnly === true,
  };
}

/** Stem/plural-aware token presence: `incident` matches `incidents`. */
function tokenPresentIn(candidate: PreparedCandidate, word: string): boolean {
  const lower = word.toLowerCase();
  if (lower.length === 0) return false;
  if (containsToken(candidate.lowered, lower)) return true;
  const stem = retrievalStem(lower);
  if (candidate.wordStems.has(stem)) return true;
  return stemCovered(stem, candidate.wordStems);
}

function phrasePresentIn(candidate: PreparedCandidate, words: readonly string[]): boolean {
  return words.every((word) => tokenPresentIn(candidate, word));
}

function anchorPresentIn(candidate: PreparedCandidate, anchor: CodeAnchor | ProperPhrase): boolean {
  if ("value" in anchor) return containsToken(candidate.lowered, anchor.value);
  return phrasePresentIn(candidate, anchor.words);
}

function codeTokenPresent(candidate: PreparedCandidate, value: string): boolean {
  return containsToken(candidate.lowered, value);
}

function numericCore(anchor: CodeAnchor): string {
  return anchor.suffix.replace(/[^0-9.]/gu, "");
}

function isSiblingCode(queryAnchor: CodeAnchor, candidateAnchor: CodeAnchor): boolean {
  if (queryAnchor.value === candidateAnchor.value) return false;
  if (queryAnchor.base !== candidateAnchor.base) return false;
  if (queryAnchor.suffix === candidateAnchor.suffix) return false;
  if (numericCore(queryAnchor) === numericCore(candidateAnchor) && numericCore(queryAnchor) !== "") {
    return false;
  }
  if (queryAnchor.base.length >= 2) return true;
  // Single-letter families ("v4.2" vs "v2") only count when the numeric head
  // agrees, so unrelated version tokens do not become false homonyms.
  const queryDigit = /\d/u.exec(queryAnchor.suffix)?.[0];
  const candidateDigit = /\d/u.exec(candidateAnchor.suffix)?.[0];
  return queryDigit !== undefined && queryDigit === candidateDigit;
}

function stemCovered(queryStem: string, stems: ReadonlySet<string>): boolean {
  if (stems.has(queryStem)) return true;
  for (const stem of stems) {
    if (stem === queryStem) return true;
    if (queryStem.length >= PREFIX_MATCH_MIN_STEM && stem.startsWith(queryStem)) return true;
    if (stem.length >= PREFIX_MATCH_MIN_STEM && queryStem.startsWith(stem)) return true;
  }
  return false;
}

const ALPHABETIC_ROOT_PATTERN = /^\p{L}+$/u;

/**
 * True when two stems share a >= 4-character alphabetic root with a >= 3-char
 * derivational gap (`sign`/`signature`, `auth`/`authentication`), while keeping
 * short unrelated extensions (`audit`/`auditor`) apart.
 */
function sharesAlphabeticRoot(a: string, b: string): boolean {
  if (a.length < 4 || b.length < 4) return false;
  if (!ALPHABETIC_ROOT_PATTERN.test(a) || !ALPHABETIC_ROOT_PATTERN.test(b)) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (longer.length - shorter.length < 3) return false;
  return longer.startsWith(shorter);
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

interface GateContext {
  ranked: PreparedCandidate[];
  top: PreparedCandidate | undefined;
  top3: PreparedCandidate[];
  anchors: HardAnchors;
  anchorsMatched: string[];
  codeTokensMissing: string[];
  topDense: number;
  topRerank: number | undefined;
  rerankValues: number[];
  medianRerank: number;
  crossLingual: boolean;
}

const BOILERPLATE_WORDS: ReadonlyArray<string> = [
  "service", "system", "rule", "policy", "team", "doc", "document", "use", "using",
  "used", "work", "working",
];
const BOILERPLATE_STEMS: ReadonlySet<string> = new Set(
  BOILERPLATE_WORDS.flatMap((word) => [word, retrievalStem(word)]),
);

function isBoilerplateToken(token: string): boolean {
  return BOILERPLATE_STEMS.has(token) || BOILERPLATE_STEMS.has(retrievalStem(token));
}

// ---------------------------------------------------------------------------
// Interrogative-target extraction (precision-first Rule 3)
// ---------------------------------------------------------------------------

const TARGET_PREPOSITION_BOUNDARY_WORDS: ReadonlySet<string> = new Set([
  "for", "of", "in", "on", "about", "regarding", "concerning", "under", "from",
  "at", "by", "with", "to", "into", "over", "between", "among", "during",
]);

const TARGET_PREDICATE_BOUNDARY_WORDS: ReadonlySet<string> = new Set([
  "is", "are", "was", "were", "does", "do", "did", "should", "can", "could",
  "will", "would", "shall", "may", "might", "must", "has", "have", "had",
  "certified", "certify", "owns", "own", "owned", "uses", "use", "used",
  "require", "requires", "required", "applies", "apply", "applied", "supplies",
  "supply", "supplied", "hosts", "host", "hosted", "contains", "contain",
  "covers", "cover", "works", "work", "allows", "allow", "gives", "give",
  "reports", "report", "performs", "perform", "handles", "handle", "manages",
  "manage", "runs", "run", "defines", "define", "sets", "set", "names", "name",
  "stores", "store", "keeps", "keep", "approves", "approve", "approved",
  "escalates", "escalate", "mandates", "mandate", "mandated", "signs", "sign",
  "targets", "target", "receives", "receive", "writes", "write", "connects",
  "connect", "depends", "depend", "needs", "need", "provides", "provide",
  "offers", "offer", "takes", "take", "makes", "make", "comes", "come",
  "becomes", "become", "serves", "serve", "belongs", "belong", "includes",
  "include", "protects", "protect", "prevents", "prevent", "starts", "start",
  "ends", "end",
]);

function finalizeTargetTokens(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of raw) {
    if (token.length < 2 && !/\d/u.test(token)) continue;
    if (isRetrievalStopword(token)) continue;
    if (QUESTION_AND_LEAD_WORDS.has(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

function collectTargetTokens(
  tokens: readonly string[],
  start: number,
  stopAtStopword: boolean,
  stopAtPreposition: boolean,
  stopAtPredicate: boolean,
): string[] {
  const collected: string[] = [];
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (stopAtPredicate && TARGET_PREDICATE_BOUNDARY_WORDS.has(token)) break;
    if (stopAtPreposition && TARGET_PREPOSITION_BOUNDARY_WORDS.has(token)) break;
    if (stopAtStopword && isRetrievalStopword(token)) break;
    collected.push(token);
  }
  return finalizeTargetTokens(collected);
}

/**
 * Extract the explicit asked-for target noun phrase from standard
 * interrogative heads, stripping only stop/filler words. Genuine target nouns
 * such as `team` and `pager` are preserved.
 *
 * Callers combine this with an overall non-anchor coverage check: when the
 * top candidates already cover `>= 3` distinct non-anchor query content
 * tokens (e.g. `authentication`, `session`, `tokens`), target absence alone
 * is not enough — overall non-anchor coverage must also be `< 0.5` before
 * declaring `insufficient_premise_support`.
 */
function extractInterrogativeTarget(query: string): string[] {
  const tokens = tokenizeWords(query);
  const first = tokens[0];
  const second = tokens[1];
  const third = tokens[2];
  if (first === "what" && (second === "is" || second === "are")) {
    const start = third === "the" ? 3 : 2;
    return collectTargetTokens(tokens, start, true, true, false);
  }
  if (first === "how" && second === "many") {
    return collectTargetTokens(tokens, 2, true, true, true);
  }
  if (first === "which") {
    return collectTargetTokens(tokens, 1, false, true, true);
  }
  return [];
}

/** Generic adjective/geographic prefixes that do not identify an entity alone. */
const GENERIC_PROPER_PREFIXES: ReadonlySet<string> = new Set([
  "new", "old", "north", "south", "east", "west", "upper", "lower", "central",
  "first", "last", "main", "general", "public", "private", "global", "local",
]);

function genericPrefixIsLowercaseContinuation(
  candidate: PreparedCandidate,
  word: string,
): boolean {
  if (!GENERIC_PROPER_PREFIXES.has(word)) return false;
  const tokens = candidate.casedTokens;
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token === undefined || next === undefined) continue;
    if (token.toLowerCase() !== word) continue;
    if (/^\p{Ll}/u.test(next)) return true;
  }
  return false;
}

function buildDiagnostics(context: GateContext): AbstentionGateDiagnostics {
  const diagnostics: AbstentionGateDiagnostics = {
    anchorsFound: context.anchors.labels,
    anchorsMatched: context.anchorsMatched,
    codeTokensMissing: context.codeTokensMissing,
    topDense: context.topDense,
    crossLingualDetected: context.crossLingual,
  };
  if (context.topRerank !== undefined) diagnostics.topRerank = context.topRerank;
  return diagnostics;
}

function makeVerdict(
  context: GateContext,
  reason?: AbstentionReason,
): AbstentionGateVerdict {
  const verdict: AbstentionGateVerdict = {
    abstain: reason !== undefined,
    diagnostics: buildDiagnostics(context),
  };
  if (reason !== undefined) verdict.reason = reason;
  return verdict;
}

function evaluateRule2a(
  context: GateContext,
  input: AbstentionGateInput,
): AbstentionReason | undefined {
  const { top3, anchors, topDense, topRerank } = context;
  if (input.neuralReranked && (topRerank ?? 0) >= HOMONYM_RERANK_CEILING) return undefined;
  // Code/version identifiers are language-independent (Orion-9 != Orion-7 in
  // every language), so Rule 2a intentionally runs even on cross-lingual
  // queries; only numeric-suffix expansion and confidence guards suppress it.
  for (const codeAnchor of anchors.code) {
    // Require >= 3-letter alpha base so 1-2 letter scientific symbols (CD4/CD8,
    // IL-6/IL-8, Th1/Th17, H3/H4) never trigger false abstentions on biomedical
    // abstracts while real institutional codes (Orion-9, RFC-8446, SKU-402) do.
    if (codeAnchor.base.length < 3) continue;
    if (top3.some((candidate) => codeTokenPresent(candidate, codeAnchor.value))) continue;
    const queryCore = numericCore(codeAnchor);
    // A high-confidence match may be a spelled-out expansion of the same
    // identifier (e.g. IL-6 vs Interleukin-6): suppress the homonym refusal
    // even if the document also mentions a sibling like IL-8.
    const expansionConfident =
      topDense >= 0.72 || (input.neuralReranked && (topRerank ?? 0) >= 0.7);
    if (expansionConfident && queryCore !== "") {
      const expanded = top3.some((candidate) =>
        candidate.codeAnchors.some(
          (candidateAnchor) =>
            candidateAnchor.value !== codeAnchor.value &&
            candidateAnchor.base !== codeAnchor.base &&
            numericCore(candidateAnchor) === queryCore,
        ),
      );
      if (expanded) continue;
    }
    let hasSibling = false;
    for (const candidate of top3) {
      for (const candidateAnchor of candidate.codeAnchors) {
        if (isSiblingCode(codeAnchor, candidateAnchor)) {
          hasSibling = true;
          break;
        }
      }
      if (hasSibling) break;
    }
    if (hasSibling) return "near_homonym_mismatch";
  }
  return undefined;
}

function evaluateRule2b(
  context: GateContext,
  input: AbstentionGateInput,
): AbstentionReason | undefined {
  if (context.crossLingual) return undefined;
  const { top3, anchors, topDense, topRerank } = context;
  if (input.calibratedEmbedder && topDense >= 0.72) return undefined;
  if (input.neuralReranked && (topRerank ?? 0) >= HOMONYM_RERANK_CEILING) return undefined;
  for (const phrase of anchors.phrases) {
    if (phrase.words.length < 2) continue;
    const words = [...new Set(phrase.words)];
    if (words.length < 2) continue;
    if (top3.some((candidate) => phrasePresentIn(candidate, words))) continue;
    const present = words.filter((word, index) =>
      top3.some((candidate) => {
        if (!tokenPresentIn(candidate, word)) return false;
        // A generic adjective/geographic prefix ("New" in "New laws") is not
        // a shared proper-entity prefix when the following candidate word is
        // lowercase; Rule 2c handles low-confidence missing-entity cases.
        if (index === 0 && genericPrefixIsLowercaseContinuation(candidate, word)) {
          return false;
        }
        return true;
      }),
    );
    const missing = words.filter((word) => !present.includes(word));
    // Either partial-overlap direction is a near homonym: some words of the
    // named entity grounded a candidate while a distinguishing proper word did
    // not ("Aurora Payroll"/"Aurora Payments", "Cinderworks Cloud"/
    // "Cinderworks Analytics").
    if (present.length > 0 && missing.length > 0) return "near_homonym_mismatch";
  }
  return undefined;
}

function evaluateRule3(context: GateContext, input: AbstentionGateInput): AbstentionReason | undefined {
  if (context.crossLingual) return undefined;
  if (isMultiHopOrClauseQuery(input.query)) return undefined;
  const { top, top3, anchors, topDense, topRerank } = context;
  if (!top) return undefined;
  if (topDense >= PREMISE_DENSE_CEILING) return undefined;
  if (input.neuralReranked && (topRerank ?? 0) >= PREMISE_RERANK_CEILING) return undefined;
  // The premise guard only applies when an entity anchor grounded the top
  // candidate: the corpus knows the entity, the question asks a property.
  const anchorsPresentInTop =
    anchors.code.some((anchor) => anchorPresentIn(top, anchor)) ||
    anchors.phrases.some((phrase) => anchorPresentIn(top, phrase)) ||
    anchors.properTokens.some((token) => tokenPresentIn(top, token));
  if (!anchorsPresentInTop) return undefined;

  const queryTokens = tokenizeWords(input.query);
  const contentTokens: string[] = [];
  for (const token of queryTokens) {
    if (token.length < 2 && !/\d/u.test(token)) continue;
    if (isRetrievalStopword(token)) continue;
    if (QUESTION_AND_LEAD_WORDS.has(token)) continue;
    contentTokens.push(token);
  }
  if (contentTokens.length < MIN_PREMISE_CONTENT_TOKENS) return undefined;

  const tokenCovered = (token: string): boolean => {
    const stem = retrievalStem(token);
    return top3.some((candidate) => {
      if (stemCovered(stem, candidate.wordStems)) return true;
      // Morphological root coverage: `sign` → `signature`, `auth` →
      // `authentication`, `cert` → `certificate`, `sync` → `synchronization`.
      // Both sides must share a >= 4-char alphabetic root; the >= 3-char
      // length gap keeps unrelated short extensions (audit/auditor) distinct.
      for (const candidateStem of candidate.wordStems) {
        if (sharesAlphabeticRoot(stem, candidateStem)) return true;
      }
      return false;
    });
  };

  // (a) Explicit interrogative target support: ask for a specific target
  // noun phrase; zero target-token coverage across the top candidates means
  // the corpus knows the entity but not the asked property. If the candidates
  // already cover >= 3 distinct non-anchor content tokens, target absence is
  // not decisive on its own: overall non-anchor coverage must also be < 0.5.
  const target = extractInterrogativeTarget(input.query);
  if (target.length >= 1 && target.every((token) => !tokenCovered(token))) {
    const nonAnchorContent: string[] = [];
    for (const token of contentTokens) {
      if (anchors.words.has(token)) continue;
      if (!nonAnchorContent.includes(token)) nonAnchorContent.push(token);
    }
    const nonAnchorCovered = nonAnchorContent.filter((token) => tokenCovered(token)).length;
    const overallCoverage =
      nonAnchorContent.length > 0 ? nonAnchorCovered / nonAnchorContent.length : 0;
    if (nonAnchorCovered < 3 || overallCoverage < 0.5) {
      return "insufficient_premise_support";
    }
  }

  // (b) Fallback: at least two non-anchor distinguishing content tokens exist
  // and none of them appear anywhere across the top-3 candidates.
  const distinguishing: string[] = [];
  for (const token of contentTokens) {
    if (anchors.words.has(token)) continue;
    if (isBoilerplateToken(token)) continue;
    distinguishing.push(token);
  }
  if (distinguishing.length >= 2 && distinguishing.every((token) => !tokenCovered(token))) {
    return "insufficient_premise_support";
  }
  return undefined;
}

function evaluateRule1(context: GateContext, input: AbstentionGateInput): AbstentionReason | undefined {
  if (!input.calibratedEmbedder) return undefined;
  if (input.ftsTotalCandidates !== 0) return undefined;
  if (input.candidates.some((candidate) => candidate.claimKeyHit === true)) return undefined;
  const minCosine =
    typeof input.minCosine === "number" && Number.isFinite(input.minCosine)
      ? input.minCosine
      : DEFAULT_MIN_COSINE;
  // A true cross-lingual match clears the embedder's own calibrated floor
  // (`minCosine`); a random foreign-language document sitting below `minCosine`
  // (e.g. an unrelated German doc at 0.438 cosine for an English OOD query)
  // must NEVER use `crossLingual` to bypass the OOD floor.
  if (context.crossLingual && context.topDense >= minCosine) return undefined;
  const floor = minCosine + DENSE_OOD_MARGIN;
  if (!(context.topDense < floor)) return undefined;
  const allFallbackOnly =
    context.ranked.length > 0 && context.ranked.every((candidate) => candidate.isFallbackOnly);
  if (input.neuralReranked && context.topRerank !== undefined) {
    if (context.rerankValues.length === 1 && !allFallbackOnly) {
      if (context.topRerank >= RERANK_RESCUE_SINGLE_TOP) return undefined;
    } else if (context.rerankValues.length > 1) {
      if (
        context.topRerank >= RERANK_RESCUE_TOP &&
        context.topRerank - context.medianRerank >= RERANK_RESCUE_SPREAD
      ) {
        return undefined;
      }
    }
  }
  return "ungrounded_dense_ood";
}

function evaluateRule2c(context: GateContext, input: AbstentionGateInput): AbstentionReason | undefined {
  if (context.crossLingual) return undefined;
  if (isMultiHopOrClauseQuery(input.query)) return undefined;
  // First-person conversational memory queries ("What did I buy at ...",
  // "Where did I go last week?") often refer to entities paraphrased across
  // sessions; do not refuse them when lexical + dense grounding already fired.
  if (
    input.ftsTotalCandidates > 0 &&
    /\b(i|my|me|we|our|myself)\b/i.test(input.query)
  ) {
    return undefined;
  }
  const { top3, anchors, topDense, topRerank } = context;
  if (anchors.code.length === 0 && anchors.properTokens.length === 0) return undefined;
  const missingCode = anchors.code.some(
    (anchor) => !top3.some((candidate) => codeTokenPresent(candidate, anchor.value)),
  );
  const missingProper = anchors.properTokens.some(
    (token) => !top3.some((candidate) => tokenPresentIn(candidate, token)),
  );
  if (!missingCode && !missingProper) return undefined;
  if (topDense >= MISSING_ANCHOR_DENSE_CEILING) return undefined;
  if (input.neuralReranked && (topRerank ?? 0) >= MISSING_ANCHOR_RERANK_CEILING) {
    return undefined;
  }
  return "missing_entity_anchor";
}

/**
 * Decide whether retrieved candidates are sufficient to ground an answer.
 *
 * Pure, deterministic, and free of dataset-specific vocabulary. Rule order is
 * specificity-first: exact identifier homonyms, proper-name homonyms, then the
 * unsupported-premise guard, then the generic dense OOD floor, then the
 * missing-anchor guard.
 */
export function evaluateAbstentionGate(input: AbstentionGateInput): AbstentionGateVerdict {
  const prepared = input.candidates.map(prepareCandidate);
  const realCandidates = prepared.filter((candidate) => !candidate.isFallbackOnly);
  const ranked = realCandidates.length > 0 ? realCandidates : prepared;
  const top = ranked[0];
  const top3 = ranked.slice(0, TOP_CANDIDATES);
  const anchors = extractHardAnchors(input.query);

  const anchorsMatched: string[] = [];
  for (const codeAnchor of anchors.code) {
    if (top3.some((candidate) => codeTokenPresent(candidate, codeAnchor.value))) {
      anchorsMatched.push(codeAnchor.value);
    }
  }
  for (const phrase of anchors.phrases) {
    if (top3.some((candidate) => phrasePresentIn(candidate, phrase.words))) {
      anchorsMatched.push(phrase.words.join(" "));
    }
  }
  for (const token of anchors.properTokens) {
    if (
      !anchorsMatched.includes(token) &&
      top3.some((candidate) => tokenPresentIn(candidate, token))
    ) {
      anchorsMatched.push(token);
    }
  }
  const codeTokensMissing: string[] = [];
  for (const codeAnchor of anchors.code) {
    if (!top3.some((candidate) => codeTokenPresent(candidate, codeAnchor.value))) {
      codeTokensMissing.push(codeAnchor.value);
    }
  }

  const topDense = top ? top.denseScore : 0;
  const topRerank = top ? top.rerankScore : undefined;
  const rerankValues = ranked
    .map((candidate) => candidate.rerankScore)
    .filter((value): value is number => value !== undefined);
  const medianRerank = median(rerankValues);
  const crossLingual = detectCrossLingual(
    input.query,
    top3.map((candidate) => candidate.content),
    input.crossLingualLikely,
  );

  const context: GateContext = {
    ranked,
    top,
    top3,
    anchors,
    anchorsMatched,
    codeTokensMissing,
    topDense,
    topRerank,
    rerankValues,
    medianRerank,
    crossLingual,
  };

  if (input.query.trim().length === 0 || ranked.length === 0) {
    return makeVerdict(context, "ungrounded_dense_ood");
  }

  const rule2a = evaluateRule2a(context, input);
  if (rule2a) return makeVerdict(context, rule2a);

  const rule2b = evaluateRule2b(context, input);
  if (rule2b) return makeVerdict(context, rule2b);

  const rule2c = evaluateRule2c(context, input);
  if (rule2c) return makeVerdict(context, rule2c);

  const rule3 = evaluateRule3(context, input);
  if (rule3) return makeVerdict(context, rule3);

  const rule1 = evaluateRule1(context, input);
  if (rule1) return makeVerdict(context, rule1);

  return makeVerdict(context);
}
