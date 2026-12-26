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
import { extractBilingualAnchors } from "./bilingual-anchor.ts";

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

export type GateRuleId =
  | "ungrounded_dense_ood"
  | "code_homonym"
  | "name_homonym"
  | "missing_entity_anchor"
  | "premise_support";

export type GateRuleOutcome = "triggered" | "passed" | "skipped";

/** Finite, content-free skip reasons for bounded gate diagnostics. */
export type GateSkipReason =
  | "preempted"
  | "empty_query_or_candidates"
  | "uncalibrated_embedder"
  | "lexical_candidates_present"
  | "claim_key_present"
  | "cross_lingual"
  | "high_rerank_confidence"
  | "high_dense_confidence"
  | "no_code_anchor"
  | "short_code_anchor"
  | "no_proper_phrase"
  | "multi_hop_clause"
  | "first_person_memory"
  | "no_entity_anchor"
  | "no_candidates"
  | "anchor_not_in_top"
  | "few_content_tokens";

export interface GateRuleDiagnostic {
  rule: GateRuleId;
  /** True when the rule's preconditions held and it evaluated a verdict. */
  applied: boolean;
  outcome: GateRuleOutcome;
  /** Trigger reason, skip reason; absent when the rule passed. */
  reason?: AbstentionReason | GateSkipReason;
}

/** Finite, content-free reasons the base engine skipped the gate call site. */
export type GateEligibilitySkipReason =
  | "gate_disabled"
  | "already_abstained"
  | "uncalibrated_embedder"
  | "lexical_candidates_present"
  | "claim_key_present"
  | "triple_evidence_present"
  | "lone_unreranked_fallback"
  | "single_doc_decisive_rerank"
  | "no_candidates";

export interface AbstentionGateEligibilityInput {
  /** Base engine: `ablation.abstentionGate !== false`. */
  gateEnabled?: boolean;
  /** Base engine: recall is already abstained before the gate call site. */
  alreadyAbstained?: boolean;
  /** Base engine: `calibratedEmbedder` (`embedder.minCosine !== undefined`). */
  calibratedEmbedder: boolean;
  /** Base engine: `legFts.candidates`. */
  ftsCandidates: number;
  /** Base engine: count of claim-key beliefs for this query. */
  claimKeyPredictions: number;
  /** Base engine: count of triple-evidence hits. */
  tripleEvidenceHits: number;
  /** Base engine: lone dense fallback candidate without neural rerank. */
  loneUnrerankedFallback: boolean;
  /** Base engine: single residual rerank fallback already decisive. */
  singleDocDecisiveRerank: boolean;
  /** Base engine: retrieval candidates in the gate window. */
  candidateCount: number;
}

export interface AbstentionGateEligibilityDiagnostic {
  rule: "abstention_gate";
  applied: boolean;
  outcome: "applied" | "skipped";
  reason?: GateEligibilitySkipReason;
}

export interface AbstentionGateDiagnostics {
  anchorsFound: string[];
  anchorsMatched: string[];
  codeTokensMissing: string[];
  topDense: number;
  topRerank?: number;
  crossLingualDetected: boolean;
  /** One bounded diagnostic per gate rule, in evaluation order. */
  rules: GateRuleDiagnostic[];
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
  const nonAscii = NON_ASCII_PATTERN.test(text);
  const normalized = nonAscii ? text.normalize("NFKC").toLowerCase() : text.toLowerCase();
  const pattern = nonAscii ? WORD_TOKEN_PATTERN : ASCII_WORD_PATTERN;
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

export type LanguageId = "en" | "de" | "unknown";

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

export function detectQueryLanguage(query: string): LanguageId {
  return detectLanguage(query);
}

export function isCrossLingualQuery(
  query: string,
  contents: readonly string[],
  explicit?: boolean,
): boolean {
  return detectCrossLingual(query, contents, explicit);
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

export interface CodeAnchor {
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
 * `DSGVO-17-Prüfung`) are deliberately NOT absorbed, while snake_case compound
 * identifiers (`TURN1_PLAN`, `README_V2`) are not sliced across `_`.
 */
const CODE_IDENTIFIER_PATTERN =
  /(?<![A-Za-z0-9_])[A-Za-z]{1,16}[-_]?\d+(?:\.\d+)*(?![A-Za-z0-9_])/gu;
/** Bare multi-dot numeric versions (`2.1.5`, `2.1.50`, `2.1.5.1`). */
const NUMERIC_VERSION_PATTERN =
  /(?<![\p{L}\p{N}._-])\d+(?:\.\d+){2,}(?![\p{L}\p{N}._-])/gu;

/**
 * Common workspace source/documentation/configuration file extensions.
 * Used to avoid treating repo filenames (`docs/HISTORY.md`, `handoff/TURN1_PLAN.md`,
 * `src/AuthHandler.ts`) as institutional proper-noun entity anchors while keeping
 * framework names such as `Node.js` / `Next.js` intact in ordinary prose.
 */
const WORKSPACE_FILE_EXTENSION_PATTERN =
  /^\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|md|mdx|json|jsonl|ya?ml|toml|sql|sh|bash|zsh|css|scss|html|xml|csv|tsv|txt|go|rs|java|kt|rb|php|c|h|cpp|hpp|cs|swift|lock|env|ini|cfg|conf|log|proto|graphql|prisma|tf)(?![\p{L}\p{N}_])/iu;

export function isWorkspaceFilenameStem(
  stem: string,
  trailingText: string,
  precededBySlash: boolean,
): boolean {
  const match = WORKSPACE_FILE_EXTENSION_PATTERN.exec(trailingText);
  if (!match) return false;
  const ext = (match[1] ?? "").toLowerCase();
  // Preserve brand/framework names like `Node.js`, `Next.js`, `Vue.js` in prose
  // unless explicitly part of a slash-delimited path (`src/App.js`) or an
  // all-caps/snake-upper filename (`BUILD_V2.js`).
  if (ext === "js" && !precededBySlash && !/^[\p{Lu}\p{N}_-]+$/u.test(stem)) {
    return false;
  }
  return true;
}

function splitCodeIdentifier(value: string): { base: string; suffix: string } | undefined {
  if (/^\d+(?:\.\d+)+$/u.test(value)) return { base: "", suffix: value };
  const match = /^([\p{L}]+)(.*)$/u.exec(value);
  if (!match) return undefined;
  const base = (match[1] ?? "").toLowerCase();
  const suffix = (match[2] ?? "").toLowerCase();
  if (base.length === 0 || suffix.length === 0) return undefined;
  return { base, suffix };
}

const CODE_ANCHORS_CACHE = new Map<string, CodeAnchor[]>();
const CODE_ANCHORS_CACHE_LIMIT = 2048;

export function extractCodeAnchors(text: string): CodeAnchor[] {
  const source = String(text ?? "");
  const cached = CODE_ANCHORS_CACHE.get(source);
  if (cached !== undefined) return cached;
  const normalized = source.normalize("NFKC");
  const anchors: CodeAnchor[] = [];
  const seen = new Set<string>();
  const add = (match: string): void => {
    // Normalize whitespace/punctuation around the identifier; keep - _ . inside.
    const value = match.toLowerCase();
    if (seen.has(value)) return;
    const parts = splitCodeIdentifier(value);
    if (!parts) return;
    seen.add(value);
    anchors.push({ value, base: parts.base, suffix: parts.suffix });
  };
  for (const match of normalized.match(CODE_IDENTIFIER_PATTERN) ?? []) add(match);
  for (const match of normalized.match(NUMERIC_VERSION_PATTERN) ?? []) add(match);
  if (CODE_ANCHORS_CACHE.size >= CODE_ANCHORS_CACHE_LIMIT) {
    const oldest = CODE_ANCHORS_CACHE.keys().next().value;
    if (oldest !== undefined) CODE_ANCHORS_CACHE.delete(oldest);
  }
  CODE_ANCHORS_CACHE.set(source, anchors);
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
    // All-caps acronyms ("SLA", "RFC") and workspace filenames (`docs/HISTORY.md`,
    // `handoff/TURN1_PLAN.md`, `docs/README_V2.md`) are not institutional
    // proper-name phrases; treating them as entity words would force false
    // abstentions whenever a coding-agent prompt names a local workspace file.
    const allCaps = raw.length >= 2 && /^\p{Lu}+$/u.test(raw);
    const precededBySlash = start > 0 && (normalized[start - 1] === "/" || normalized[start - 1] === "\\");
    const workspaceFile = isWorkspaceFilenameStem(raw, normalized.slice(end), precededBySlash);
    const capitalized = CAPITALIZED_PATTERN.test(raw) && !allCaps && !workspaceFile;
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

  // German nouns are always capitalized, and Title-Case / ASCII-German queries
  // (e.g. `Aurora Zahlungsarchitektur Diagramm Gateway Abrechnung`) capitalize
  // nearly every word; do not collapse those into one giant English proper phrase.
  const queryIsGerman = detectLanguage(query) === "de";
  const alphabeticTokens = tokens.filter((token) => /\p{L}/u.test(token.raw));
  const capitalizedAlphabeticCount = alphabeticTokens.filter((token) => token.capitalized).length;
  const queryIsTitleCaseHeavy =
    alphabeticTokens.length >= 5 &&
    capitalizedAlphabeticCount / alphabeticTokens.length >= 0.8;
  if (!queryIsGerman && !queryIsTitleCaseHeavy) {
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
  wordRoots: Set<string>;
  wordTokens: string[];
  wordJoinedPairs: Set<string>;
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

interface PreparedContent {
  lowered: string;
  wordStems: Set<string>;
  /** Union of morphological roots for every word token (built lazily). */
  wordRoots: Set<string>;
  wordTokens: string[];
  /** Exact word-token membership set (built lazily). */
  wordTokenSet: Set<string>;
  wordJoinedPairs: Set<string>;
  casedTokens: string[];
  codeAnchors: CodeAnchor[];
}

/**
 * Bounded, pure content-token cache. Packed sufficiency evaluates the same
 * permitted passages across several coverage/property checks; preparing each
 * passage once keeps the final W51 pass cheap on every recall.
 */
const PREPARED_CONTENT_CACHE = new Map<string, PreparedContent>();
const PREPARED_CONTENT_CACHE_LIMIT = 16384;

function prepareContent(content: string): PreparedContent {
  const cached = PREPARED_CONTENT_CACHE.get(content);
  if (cached !== undefined) return cached;
  const nonAscii = NON_ASCII_PATTERN.test(content);
  const lowered = nonAscii ? content.normalize("NFKC").toLowerCase() : content.toLowerCase();
  const pattern = nonAscii ? WORD_TOKEN_PATTERN : ASCII_WORD_PATTERN;
  pattern.lastIndex = 0;
  const wordTokens = lowered.match(pattern) ?? [];
  const wordStems = new Set<string>();
  for (const token of wordTokens) {
    wordStems.add(token);
    wordStems.add(retrievalStem(token));
  }
  const wordJoinedPairs = new Set<string>();
  for (let index = 0; index + 1 < wordTokens.length; index += 1) {
    const left = wordTokens[index];
    const right = wordTokens[index + 1];
    if (left !== undefined && right !== undefined) wordJoinedPairs.add(`${left}${right}`);
  }
  let wordRootsValue: Set<string> | undefined;
  let wordTokenSetValue: Set<string> | undefined;
  let casedTokensValue: string[] | undefined;
  let codeAnchorsValue: CodeAnchor[] | undefined;
  const prepared: PreparedContent = {
    lowered,
    wordStems,
    wordTokens,
    wordJoinedPairs,
    get wordTokenSet(): Set<string> {
      if (wordTokenSetValue === undefined) {
        wordTokenSetValue = new Set();
        for (const token of wordTokens) {
          if (token.length > 0) wordTokenSetValue.add(token);
        }
      }
      return wordTokenSetValue;
    },
    get wordRoots(): Set<string> {
      if (wordRootsValue === undefined) {
        wordRootsValue = new Set<string>();
        for (const token of wordTokens) {
          for (const root of morphologicalRootSet(token)) wordRootsValue.add(root);
        }
      }
      return wordRootsValue;
    },
    get casedTokens(): string[] {
      if (casedTokensValue === undefined) casedTokensValue = tokenizeCasedWords(content);
      return casedTokensValue;
    },
    get codeAnchors(): CodeAnchor[] {
      if (codeAnchorsValue === undefined) codeAnchorsValue = extractCodeAnchors(content);
      return codeAnchorsValue;
    },
  };
  if (PREPARED_CONTENT_CACHE.size >= PREPARED_CONTENT_CACHE_LIMIT) {
    const oldest = PREPARED_CONTENT_CACHE.keys().next().value;
    if (oldest !== undefined) PREPARED_CONTENT_CACHE.delete(oldest);
  }
  PREPARED_CONTENT_CACHE.set(content, prepared);
  return prepared;
}

function prepareCandidate(candidate: AbstentionCandidate): PreparedCandidate {
  const prepared = prepareContent(candidate.content);
  const score = sanitizeScore(candidate.score);
  const hasDense = candidate.denseScore !== undefined;
  const denseScore = hasDense ? sanitizeScore(candidate.denseScore) : score;
  const hasRerank = candidate.rerankScore !== undefined;
  const rerankScore = hasRerank ? sanitizeScore(candidate.rerankScore) : undefined;
  return {
    id: candidate.id,
    content: candidate.content,
    lowered: prepared.lowered,
    wordStems: prepared.wordStems,
    wordTokens: prepared.wordTokens,
    wordJoinedPairs: prepared.wordJoinedPairs,
    get wordRoots(): Set<string> {
      return prepared.wordRoots;
    },
    get casedTokens(): string[] {
      return prepared.casedTokens;
    },
    get codeAnchors(): CodeAnchor[] {
      return prepared.codeAnchors;
    },
    score,
    denseScore,
    rerankScore,
    ftsHit: candidate.ftsHit,
    claimKeyHit: candidate.claimKeyHit === true,
    isFallbackOnly: candidate.isFallbackOnly === true,
  };
}

/**
 * Fast exact/stem/root coverage check over a prepared candidate's word sets.
 * Equivalent to `candidate.wordTokens.some(word => tokensAreMorphologicallyEqual(token, word))`
 * but O(token roots) set lookups instead of a full word-token scan per unit.
 */
function preparedCoversToken(
  prepared: { wordStems: Set<string>; wordRoots: Set<string> },
  token: string,
): boolean {
  const normalized = normalizeWordToken(token);
  if (normalized.length === 0) return false;
  if (prepared.wordStems.has(normalized)) return true;
  if (prepared.wordStems.has(retrievalStem(normalized))) return true;
  for (const root of morphologicalRootSet(normalized)) {
    if (prepared.wordRoots.has(root)) return true;
  }
  return false;
}

function candidateCoversToken(candidate: PreparedCandidate, token: string): boolean {
  return preparedCoversToken(candidate, token);
}

function preparedTokenPresentIn(prepared: PreparedContent, word: string): boolean {
  const lower = normalizeWordToken(word);
  if (lower.length === 0) return false;
  if (containsToken(prepared.lowered, lower)) return true;
  if (prepared.wordJoinedPairs.has(lower.replace(/[-_]/gu, ""))) return true;
  if (prepared.wordStems.has(retrievalStem(lower))) return true;
  return preparedCoversToken(prepared, lower);
}

/** Stem/plural-aware token presence: `incident` matches `incidents`. */
function tokenPresentIn(candidate: PreparedCandidate, word: string): boolean {
  const lower = normalizeWordToken(word);
  if (lower.length === 0) return false;
  if (containsToken(candidate.lowered, lower)) return true;
  if (candidate.wordJoinedPairs.has(lower.replace(/[-_]/gu, ""))) return true;
  if (candidate.wordStems.has(retrievalStem(lower))) return true;
  return candidateCoversToken(candidate, lower);
}

function phrasePresentIn(candidate: PreparedCandidate, words: readonly string[]): boolean {
  return words.every((word) => tokenPresentIn(candidate, word));
}

function anchorPresentIn(candidate: PreparedCandidate, anchor: CodeAnchor | ProperPhrase): boolean {
  if ("value" in anchor) return containsToken(candidate.lowered, anchor.value);
  return phrasePresentIn(candidate, anchor.words);
}

function versionCoreOfSurface(value: string): string | undefined {
  const normalized = String(value ?? "").normalize("NFKC").toLowerCase().trim();
  if (/^\d+(?:\.\d+)+$/u.test(normalized)) return normalized;
  const prefixed = /^(?:version|ver|v)\.?\s*(\d+(?:\.\d+)*)$/iu.exec(normalized);
  return prefixed?.[1];
}

function contentSupportsVersionCore(content: string, versionCore: string): boolean {
  if (versionCore.length === 0) return false;
  const escaped = escapeRegExp(versionCore);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_]|\\d[.\\-_])(?:(?:version|ver|v)\\.?\\s*)?${escaped}(?![\\p{L}\\p{N}_]|[.\\-_]\\d)`,
    "iu",
  );
  return pattern.test(String(content ?? "").normalize("NFKC"));
}

function codeTokenPresent(candidate: PreparedCandidate, value: string): boolean {
  if (value.length === 0) return false;
  const text = candidate.lowered;
  const isBoundary = (char: string | undefined): boolean =>
    char === undefined || !/[\p{L}\p{N}_]/u.test(char);
  let index = text.indexOf(value);
  while (index >= 0) {
    const before = index > 0 ? text[index - 1] : undefined;
    const afterIndex = index + value.length;
    const after = afterIndex < text.length ? text[afterIndex] : undefined;
    if (isBoundary(before) && isBoundary(after)) {
      const prevBeforeSeparator = index >= 2 ? text[index - 2] : undefined;
      const nextAfterSeparator = afterIndex + 1 < text.length ? text[afterIndex + 1] : undefined;
      const continuedAfter =
        after !== undefined &&
        /[.\-_]/u.test(after) &&
        nextAfterSeparator !== undefined &&
        /\p{N}/u.test(nextAfterSeparator);
      const continuedBefore =
        before !== undefined &&
        /[.\-_]/u.test(before) &&
        prevBeforeSeparator !== undefined &&
        /\p{N}/u.test(prevBeforeSeparator);
      if (!continuedAfter && !continuedBefore) return true;
    }
    index = text.indexOf(value, index + 1);
  }
  const core = versionCoreOfSurface(value);
  if (core !== undefined && core.includes(".")) {
    return contentSupportsVersionCore(candidate.content, core);
  }
  return false;
}

function numericCore(anchor: CodeAnchor): string {
  return anchor.suffix.replace(/[^0-9.]/gu, "");
}

export function isSiblingCode(queryAnchor: CodeAnchor, candidateAnchor: CodeAnchor): boolean {
  if (queryAnchor.value === candidateAnchor.value) return false;
  const leftVersion = versionCoreOfSurface(queryAnchor.value);
  const rightVersion = versionCoreOfSurface(candidateAnchor.value);
  if (leftVersion !== undefined && rightVersion !== undefined) {
    if (leftVersion === rightVersion) return false;
    const leftHead = /^\d+/u.exec(leftVersion)?.[0];
    const rightHead = /^\d+/u.exec(rightVersion)?.[0];
    return leftHead !== undefined && leftHead === rightHead;
  }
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
    if (tokensAreMorphologicallyEqual(queryStem, stem)) return true;
  }
  return false;
}

const NORMALIZED_WORD_TOKEN_CACHE = new Map<string, string>();
const NORMALIZED_WORD_TOKEN_CACHE_LIMIT = 65536;

/** Lowercase NFKC fold used for token comparison. */
export function normalizeWordToken(token: string): string {
  const key = String(token ?? "");
  const cached = NORMALIZED_WORD_TOKEN_CACHE.get(key);
  if (cached !== undefined) return cached;
  const normalized = key.normalize("NFKC").toLowerCase();
  if (NORMALIZED_WORD_TOKEN_CACHE.size >= NORMALIZED_WORD_TOKEN_CACHE_LIMIT) {
    const oldest = NORMALIZED_WORD_TOKEN_CACHE.keys().next().value;
    if (oldest !== undefined) NORMALIZED_WORD_TOKEN_CACHE.delete(oldest);
  }
  NORMALIZED_WORD_TOKEN_CACHE.set(key, normalized);
  return normalized;
}

/** Raw normalized word tokens of a passage (punctuation-separated). */
export function contentTokensOf(text: string): string[] {
  return prepareContent(String(text ?? "")).wordTokens.filter((token) => token.length > 0);
}

const MORPH_SUFFIXES: readonly string[] = [
  "ization",
  "isation",
  "ation",
  "ature",
  "ungen",
  "ments",
  "ities",
  "ness",
  "ical",
  "ance",
  "ence",
  "ment",
  "tion",
  "ing",
  "ung",
  "ers",
  "est",
  "ate",
  "ize",
  "ise",
  "ive",
  "ial",
  "ity",
  "ure",
  "ant",
  "ent",
  "ed",
  "es",
  "en",
  "er",
  "ly",
  "al",
  "st",
  "te",
  "ten",
  "et",
  "t",
  "n",
  "e",
  "d",
  "s",
  "y",
];

/**
 * Bounded morphological root set for one normalized token. Handles exact stems,
 * regular plurals (`-s`/`-es`/`-ies`), `-ed`/`-ing`, silent-e drop and common
 * derivational suffixes (`sign`/`signature`, `authorize`/`authorization`,
 * German `-en`/`-ung`). Never equates arbitrary shared prefixes such as
 * `north`/`northwind`, `solar`/`solaris`, `kestrel`/`kestrelia` or
 * `audit`/`auditor`.
 */
const MORPHOLOGICAL_ROOTS_CACHE = new Map<string, Set<string>>();
const MORPHOLOGICAL_ROOTS_CACHE_LIMIT = 65536;

function morphologicalRootSet(normalized: string): Set<string> {
  const cached = MORPHOLOGICAL_ROOTS_CACHE.get(normalized);
  if (cached !== undefined) return cached;
  const roots = new Set<string>();
  if (normalized.length === 0) return roots;
  roots.add(normalized);
  const add = (value: string): void => {
    if (value.length >= 3) roots.add(value);
  };
  if (normalized.endsWith("ies") && normalized.length > 4) {
    add(`${normalized.slice(0, -3)}y`);
  }
  for (const suffix of MORPH_SUFFIXES) {
    if (!normalized.endsWith(suffix)) continue;
    const base = normalized.slice(0, -suffix.length);
    if (base.length < 3) continue;
    add(base);
    if (base.length >= 4 && base.endsWith("e")) add(base.slice(0, -1));
    if (
      base.length >= 4 &&
      base[base.length - 1] !== undefined &&
      base[base.length - 1] === base[base.length - 2]
    ) {
      add(base.slice(0, -1));
    }
  }
  if (MORPHOLOGICAL_ROOTS_CACHE.size >= MORPHOLOGICAL_ROOTS_CACHE_LIMIT) {
    const oldest = MORPHOLOGICAL_ROOTS_CACHE.keys().next().value;
    if (oldest !== undefined) MORPHOLOGICAL_ROOTS_CACHE.delete(oldest);
  }
  MORPHOLOGICAL_ROOTS_CACHE.set(normalized, roots);
  return roots;
}

export function morphologicalRoots(token: string): Set<string> {
  return new Set(morphologicalRootSet(normalizeWordToken(token)));
}

/** Shared cached root set for one token (read-only). */
export function tokenMorphologicalRoots(token: string): ReadonlySet<string> {
  return morphologicalRootSet(normalizeWordToken(token));
}

const MORPH_EQUAL_CACHE = new Map<string, boolean>();
const MORPH_EQUAL_CACHE_LIMIT = 65536;

/** Exact, stem and bounded inflectional/derivational token equality. */
export function tokensAreMorphologicallyEqual(a: string, b: string): boolean {
  const left = normalizeWordToken(a);
  const right = normalizeWordToken(b);
  if (left.length === 0 || right.length === 0) return false;
  if (left === right) return true;
  const cacheKey = left <= right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
  const cached = MORPH_EQUAL_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  let equal = retrievalStem(left) === retrievalStem(right);
  if (!equal) {
    const leftRoots = morphologicalRootSet(left);
    for (const root of morphologicalRootSet(right)) {
      if (leftRoots.has(root)) {
        equal = true;
        break;
      }
    }
  }
  if (MORPH_EQUAL_CACHE.size >= MORPH_EQUAL_CACHE_LIMIT) {
    const oldest = MORPH_EQUAL_CACHE.keys().next().value;
    if (oldest !== undefined) MORPH_EQUAL_CACHE.delete(oldest);
  }
  MORPH_EQUAL_CACHE.set(cacheKey, equal);
  return equal;
}

/** Adjacent concatenated token pairs of one token list (`roll` + `back`). */
export function joinedAdjacentTokens(tokens: readonly string[]): Set<string> {
  const joined = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const left = tokens[index];
    const right = tokens[index + 1];
    if (left !== undefined && right !== undefined) joined.add(`${left}${right}`);
  }
  return joined;
}

export interface QueryTokenUnit {
  /** Normalized unit token, joined when a compound query pair matches evidence. */
  unit: string;
  /** Original normalized content tokens covered by this unit. */
  tokens: string[];
}

/**
 * Build the query's unique content-token units, joining adjacent compounds that
 * occur in the permitted evidence (`roll back` ↔ `rollback`, `on-call` tokens
 * → `on`+`call`). The unit list is the denominator for coverage checks.
 */
const KEPT_QUERY_TOKENS_CACHE = new Map<string, Array<{ token: string; index: number }>>();
const KEPT_QUERY_TOKENS_CACHE_LIMIT = 512;

function keptQueryTokens(query: string): Array<{ token: string; index: number }> {
  const cached = KEPT_QUERY_TOKENS_CACHE.get(query);
  if (cached !== undefined) return cached;
  const rawTokens = tokenizeWords(query).map(normalizeWordToken);
  const kept: Array<{ token: string; index: number }> = [];
  rawTokens.forEach((token, index) => {
    if (token.length < 2 && !/\d/u.test(token)) return;
    if (isRetrievalStopword(token)) return;
    if (QUESTION_AND_LEAD_WORDS.has(token)) return;
    kept.push({ token, index });
  });
  if (KEPT_QUERY_TOKENS_CACHE.size >= KEPT_QUERY_TOKENS_CACHE_LIMIT) {
    const oldest = KEPT_QUERY_TOKENS_CACHE.keys().next().value;
    if (oldest !== undefined) KEPT_QUERY_TOKENS_CACHE.delete(oldest);
  }
  KEPT_QUERY_TOKENS_CACHE.set(query, kept);
  return kept;
}

export function buildQueryTokenUnits(
  query: string,
  contents: readonly string[] = [],
): QueryTokenUnit[] {
  const kept = keptQueryTokens(query);
  const units: QueryTokenUnit[] = [];
  const seenUnits = new Set<string>();
  const pushUnit = (unit: string, tokens: readonly string[]): void => {
    if (unit.length === 0 || seenUnits.has(unit)) return;
    seenUnits.add(unit);
    units.push({ unit, tokens: [...new Set(tokens)] });
  };
  let contentTokenSets: Array<Set<string>> | undefined;
  const contentHasCombined = (combined: string): boolean => {
    if (contents.length === 0) return false;
    if (contentTokenSets === undefined) {
      contentTokenSets = contents.map(
        (content) => prepareContent(String(content ?? "")).wordTokenSet,
      );
    }
    return contentTokenSets.some((set) => set.has(combined));
  };
  for (let index = 0; index < kept.length; index += 1) {
    const current = kept[index] as { token: string; index: number };
    const next = kept[index + 1];
    if (next !== undefined && next.index === current.index + 1) {
      const combined = `${current.token}${next.token}`;
      if (contentHasCombined(combined)) {
        pushUnit(combined, [current.token, next.token]);
        index += 1;
        continue;
      }
    }
    pushUnit(current.token, [current.token]);
  }
  return units;
}

export interface QueryTokenCoverage {
  units: string[];
  matched: string[];
  missing: string[];
  coverage: number;
}

/** Coverage of prepared query units by one or more passages. */
const COVERAGE_RESULT_CACHE = new WeakMap<
  readonly QueryTokenUnit[],
  Map<string, QueryTokenCoverage>
>();

export function coverageForQueryUnits(
  units: readonly QueryTokenUnit[],
  contents: readonly string[],
): QueryTokenCoverage {
  const singleContent = contents.length === 1 ? contents[0] : undefined;
  let resultCache: Map<string, QueryTokenCoverage> | undefined;
  if (singleContent !== undefined) {
    resultCache = COVERAGE_RESULT_CACHE.get(units);
    const cached = resultCache?.get(singleContent);
    if (cached !== undefined) return cached;
    if (resultCache === undefined) {
      resultCache = new Map();
      COVERAGE_RESULT_CACHE.set(units, resultCache);
    }
  }
  const prepared = contents.map((content) => prepareContent(String(content ?? "")));
  const unitData = units.map((unit) => ({
    unit,
    tokens: unit.tokens.map((token) => ({
      token,
      joined: normalizeWordToken(token).replace(/[-_]/gu, ""),
    })),
    unitJoined: unit.unit.replace(/[-_]/gu, ""),
    sameToken: unit.tokens.some((token) => token === unit.unit),
  }));
  const matched: string[] = [];
  const missing: string[] = [];
  for (const entry of unitData) {
    const { unit } = entry;
    const covered = prepared.some(
      (candidate) =>
        entry.tokens.some(({ token, joined }) =>
          candidate.wordJoinedPairs.has(joined) ||
          preparedCoversToken(candidate, token),
        ) ||
        preparedCoversToken(candidate, unit.unit) ||
        candidate.wordJoinedPairs.has(entry.unitJoined) ||
        (prepared.length > 0 &&
          entry.sameToken &&
          preparedTokenPresentIn(candidate, unit.unit)),
    );
    if (covered) matched.push(unit.unit);
    else missing.push(unit.unit);
  }
  const result: QueryTokenCoverage = {
    units: units.map((unit) => unit.unit),
    matched,
    missing,
    coverage: units.length > 0 ? matched.length / units.length : 0,
  };
  if (singleContent !== undefined && resultCache !== undefined) {
    resultCache.set(singleContent, result);
  }
  return result;
}


const GROUNDING_BASE_UNIT_CACHE = new Map<string, QueryTokenUnit[]>();
const GROUNDING_BASE_UNIT_CACHE_LIMIT = 1024;

function groundingBaseUnits(query: string): QueryTokenUnit[] {
  const cached = GROUNDING_BASE_UNIT_CACHE.get(query);
  if (cached !== undefined) return cached;
  const units: QueryTokenUnit[] = [];
  const seen = new Set<string>();
  for (const entry of keptQueryTokens(query)) {
    if (entry.token.length === 0 || seen.has(entry.token)) continue;
    seen.add(entry.token);
    units.push({ unit: entry.token, tokens: [entry.token] });
  }
  if (GROUNDING_BASE_UNIT_CACHE.size >= GROUNDING_BASE_UNIT_CACHE_LIMIT) {
    const oldest = GROUNDING_BASE_UNIT_CACHE.keys().next().value;
    if (oldest !== undefined) GROUNDING_BASE_UNIT_CACHE.delete(oldest);
  }
  GROUNDING_BASE_UNIT_CACHE.set(query, units);
  return units;
}

/**
 * Uncalibrated-route grounding coverage of one candidate passage.
 *
 * Equivalent to `buildQueryTokenUnits(query, [content])` followed by
 * `coverageForQueryUnits(units, [content])`, but the content is prepared once
 * and the query's base unit array is shared across candidates so the WeakMap
 * coverage cache hits for repeated candidate texts across recalls.
 */
export function groundingCoverage(query: string, content: string): number {
  const prepared = prepareContent(content);
  const kept = keptQueryTokens(query);
  let joined = false;
  for (let index = 0; index + 1 < kept.length; index += 1) {
    const left = kept[index] as { token: string; index: number };
    const right = kept[index + 1] as { token: string; index: number };
    if (right.index !== left.index + 1) continue;
    if (prepared.wordTokenSet.has(`${left.token}${right.token}`)) {
      joined = true;
      break;
    }
  }
  let units: QueryTokenUnit[];
  if (!joined) {
    units = groundingBaseUnits(query);
  } else {
    units = [];
    const seen = new Set<string>();
    const pushUnit = (unit: string, tokens: readonly string[]): void => {
      if (unit.length === 0 || seen.has(unit)) return;
      seen.add(unit);
      units.push({ unit, tokens: [...new Set(tokens)] });
    };
    for (let index = 0; index < kept.length; index += 1) {
      const current = kept[index] as { token: string; index: number };
      const next = kept[index + 1];
      if (next !== undefined && next.index === current.index + 1) {
        const combined = `${current.token}${next.token}`;
        if (prepared.wordTokenSet.has(combined)) {
          pushUnit(combined, [current.token, next.token]);
          index += 1;
          continue;
        }
      }
      pushUnit(current.token, [current.token]);
    }
  }
  if (units.length === 0) return 0;
  return coverageForQueryUnits(units, [content]).coverage;
}

const ALPHABETIC_ROOT_PATTERN = /^\p{L}+$/u;

/**
 * True when two tokens share a bounded derivational root (`sign`/`signature`,
 * `authorize`/`authorization`) while keeping distinct prefixes (`audit` /
 * `auditor`, `north` / `northwind`) apart.
 */
function sharesAlphabeticRoot(a: string, b: string): boolean {
  if (a.length < 4 || b.length < 4) return false;
  if (!ALPHABETIC_ROOT_PATTERN.test(a) || !ALPHABETIC_ROOT_PATTERN.test(b)) return false;
  return tokensAreMorphologicallyEqual(a, b);
}

// ---------------------------------------------------------------------------
// Pure query-evidence profile and property support (shared by gate + sufficiency)
// ---------------------------------------------------------------------------

function queryContentTokens(query: string): string[] {
  const queryTokens = tokenizeWords(query);
  const contentTokens: string[] = [];
  for (const token of queryTokens) {
    if (token.length < 2 && !/\d/u.test(token)) continue;
    if (isRetrievalStopword(token)) continue;
    if (QUESTION_AND_LEAD_WORDS.has(token)) continue;
    contentTokens.push(token);
  }
  return contentTokens;
}

export interface QueryEvidenceProfile {
  language: LanguageId;
  codeAnchors: readonly CodeAnchor[];
  properPhrases: readonly (readonly string[])[];
  properTokens: readonly string[];
  anchorLabels: readonly string[];
  anchorWords: readonly string[];
  contentTokens: readonly string[];
  targetTokens: readonly string[];
}

/** Exact punctuation-bearing code/version surfaces (`POL-04.2.1`, `2.1.5`, `v4.2`, `POL 04 2 1`). */
const CODE_SURFACE_PATTERN =
  /(?<![\p{L}\p{N}_])(?:[A-Za-z]{1,16}[-_.]?\d+(?:[.\-_]\d+)*|[A-Za-z]{1,5}(?:\s+\d+){3,}|\d+(?:\.\d+){2,})(?![\p{L}\p{N}_])/gu;

/** Explicit natural-language version phrases (`version 1`, `v2`). */
const EXPLICIT_VERSION_PATTERN =
  /(?<![\p{L}\p{N}])(?:version|ver|v)\.?\s*(\d+(?:\.\d+)*)(?![\p{L}\p{N}.])/giu;

function normalizeCodeSurface(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Extract exact punctuation-sensitive code/version surfaces in query order.
 *
 * Unlike {@link extractCodeAnchors} (which normalizes a family and its first
 * numeric segment), a surface preserves every separator: `POL-04.2.1`,
 * `POL-04-2-1` and `POL 04 2 1` are distinct surfaces even though FTS5 yields
 * identical tokens for all three.
 */
const CODE_SURFACES_CACHE = new Map<string, string[]>();
const CODE_SURFACES_CACHE_LIMIT = 2048;

export function extractCodeSurfaces(text: string): string[] {
  const source = String(text ?? "");
  const cached = CODE_SURFACES_CACHE.get(source);
  if (cached !== undefined) return cached;
  const normalized = source.normalize("NFKC");
  const surfaces: string[] = [];
  const seen = new Set<string>();
  CODE_SURFACE_PATTERN.lastIndex = 0;
  for (const match of normalized.match(CODE_SURFACE_PATTERN) ?? []) {
    const value = normalizeCodeSurface(match);
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    surfaces.push(value);
  }
  if (CODE_SURFACES_CACHE.size >= CODE_SURFACES_CACHE_LIMIT) {
    const oldest = CODE_SURFACES_CACHE.keys().next().value;
    if (oldest !== undefined) CODE_SURFACES_CACHE.delete(oldest);
  }
  CODE_SURFACES_CACHE.set(source, surfaces);
  return surfaces;
}

/** Exact `version N` / `vN` numeric labels in query order. */
export function extractExplicitVersionPhrases(text: string): string[] {
  const normalized = String(text ?? "").normalize("NFKC");
  const versions: string[] = [];
  const seen = new Set<string>();
  EXPLICIT_VERSION_PATTERN.lastIndex = 0;
  for (const match of normalized.matchAll(EXPLICIT_VERSION_PATTERN)) {
    const value = match[1];
    if (value === undefined || seen.has(value)) continue;
    seen.add(value);
    versions.push(value);
  }
  return versions;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** True when `content` carries an explicit `version N` / `vN` (or dotted equivalent). */
export function contentSupportsExplicitVersion(
  content: string,
  version: string,
): boolean {
  if (version.length === 0) return false;
  const normalized = String(content ?? "").normalize("NFKC");
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:version\\s*|ver\\.?\\s*|v\\.?\\s*)${escapeRegExp(version)}(?![\\p{L}\\p{N}.])`,
    "iu",
  );
  if (pattern.test(normalized)) return true;
  if (version.includes(".")) {
    return contentSupportsVersionCore(normalized, version);
  }
  return false;
}

/**
 * True when two exact code surfaces name the same family (or numeric version
 * head) while differing in separator or version suffix: `POL-04.2.1` vs
 * `POL-04-2-1` / `POL-04.2.10`, `Orion-9` vs `Orion-7`, `2.1.5` vs `2.1.50`.
 */
export function isSiblingCodeSurface(left: string, right: string): boolean {
  const a = normalizeCodeSurface(left);
  const b = normalizeCodeSurface(right);
  if (a.length === 0 || b.length === 0 || a === b) return false;
  const leftVersion = versionCoreOfSurface(a);
  const rightVersion = versionCoreOfSurface(b);
  if (leftVersion !== undefined && rightVersion !== undefined) {
    if (leftVersion === rightVersion) return false;
    const leftHead = /^\d+/u.exec(leftVersion)?.[0];
    const rightHead = /^\d+/u.exec(rightVersion)?.[0];
    return leftHead !== undefined && leftHead === rightHead;
  }
  const parse = (value: string): { base: string; digits: string[] } => {
    const match = /^([a-z]*)(.*)$/u.exec(value);
    const base = match?.[1] ?? "";
    const digits = (match?.[2] ?? "").match(/\d+/gu) ?? [];
    return { base, digits };
  };
  const leftParsed = parse(a);
  const rightParsed = parse(b);
  if (leftParsed.base.length > 0 || rightParsed.base.length > 0) {
    if (leftParsed.base !== rightParsed.base) return false;
    if (leftParsed.base.length === 0) return false;
    // A single-letter family (`v4.2` vs `v2`) only collides when the numeric
    // head agrees with the query's; multi-letter families always collide.
    if (leftParsed.base.length < 2) {
      return (
        leftParsed.digits[0] !== undefined &&
        leftParsed.digits[0] === rightParsed.digits[0]
      );
    }
    return true;
  }
  return (
    leftParsed.digits[0] !== undefined &&
    leftParsed.digits[0] === rightParsed.digits[0]
  );
}

/** True when an exact normalized code surface (or equivalent version spelling) occurs in `content`. */
export function contentSupportsCodeSurface(content: string, surface: string): boolean {
  const target = normalizeCodeSurface(surface);
  if (target.length === 0) return false;
  if (extractCodeSurfaces(content).includes(target)) return true;
  const core = versionCoreOfSurface(target);
  if (core !== undefined && core.includes(".")) {
    return contentSupportsVersionCore(content, core);
  }
  return false;
}

/** Pure, deterministic profile of the entity and property terms in a query. */
export function buildQueryEvidenceProfile(query: string): QueryEvidenceProfile {
  const anchors = extractHardAnchors(query);
  return {
    language: detectLanguage(query),
    codeAnchors: anchors.code.map((anchor) => ({ ...anchor })),
    properPhrases: anchors.phrases.map((phrase) => [...phrase.words]),
    properTokens: [...anchors.properTokens],
    anchorLabels: [...anchors.labels],
    anchorWords: [...anchors.words],
    contentTokens: queryContentTokens(query),
    targetTokens: extractInterrogativeTarget(query),
  };
}

/** True when one candidate/content passage supports every word of a phrase. */
export function phraseSupportedInContent(words: readonly string[], content: string): boolean {
  const candidate = prepareCandidate({
    id: "content",
    content: String(content ?? ""),
    score: 0,
    ftsHit: false,
  });
  return phrasePresentIn(candidate, words);
}

/** Single anchor-word presence in one content passage with gate parity. */
export function anchorWordSupportedInContent(
  word: string,
  content: string,
  options: { genericPrefix?: boolean } = {},
): boolean {
  const candidate = prepareCandidate({
    id: "content",
    content: String(content ?? ""),
    score: 0,
    ftsHit: false,
  });
  if (!tokenPresentIn(candidate, word)) return false;
  if (
    options.genericPrefix === true &&
    genericPrefixIsLowercaseContinuation(candidate, word.toLowerCase())
  ) {
    return false;
  }
  return true;
}

/** Per-term stem/morphological presence test across permitted packed contents. */
export function matchQueryTermsInContents(
  terms: readonly string[],
  contents: readonly string[],
): boolean[] {
  const prepared = contents.map((content) => prepareContent(String(content ?? "")));
  return terms.map((term) => {
    const normalized = normalizeWordToken(term);
    const joined = normalized.replace(/[-_]/gu, "");
    const stem = retrievalStem(normalized);
    return prepared.some((candidate) => {
      if (candidate.wordJoinedPairs.has(joined)) return true;
      if (candidate.wordStems.has(stem)) return true;
      return preparedCoversToken(candidate, normalized);
    });
  });
}

/** Temporal qualifier words that modify a question without naming a property. */
const TEMPORAL_QUALIFIER_WORDS: ReadonlySet<string> = new Set([
  "current",
  "currently",
  "now",
  "latest",
  "recent",
  "recently",
  "today",
  "existing",
  "original",
  "originally",
  "previous",
  "previously",
]);

function computePremiseReason(
  query: string,
  anchors: HardAnchors,
  candidates: readonly PreparedCandidate[],
  options: {
    multiHop?: boolean;
    checkAnchorDistinguishing?: boolean;
    applyTargetForMultiHop?: boolean;
    relaxMultiHopTarget?: boolean;
  } = {},
): AbstentionReason | undefined {
  const contentTokens = queryContentTokens(query);
  if (contentTokens.length === 0) return undefined;

  const tokenCovered = (token: string): boolean => {
    const normalized = normalizeWordToken(token);
    const joined = normalized.replace(/[-_]/gu, "");
    return candidates.some((candidate) => {
      if (candidate.wordJoinedPairs.has(joined)) return true;
      if (candidate.wordStems.has(retrievalStem(normalized))) return true;
      return candidateCoversToken(candidate, normalized);
    });
  };

  const hasAnchors =
    anchors.code.length > 0 ||
    anchors.phrases.length > 0 ||
    anchors.properTokens.length > 0;
  const target = extractInterrogativeTarget(query).filter(
    (token) => !TEMPORAL_QUALIFIER_WORDS.has(token) && !isBoilerplateToken(token),
  );
  const targetGuardActive =
    options.multiHop !== true ||
    (options.applyTargetForMultiHop === true && options.relaxMultiHopTarget !== true);
  if (target.length >= 1 && target.length <= 3 && targetGuardActive) {
    const missingTarget = target.filter((token) => !tokenCovered(token));
    if (missingTarget.length > 0) {
      const nonAnchorContent: string[] = [];
      for (const token of contentTokens) {
        if (anchors.words.has(token)) continue;
        if (!nonAnchorContent.includes(token)) nonAnchorContent.push(token);
      }
      const nonAnchorCovered = nonAnchorContent.filter((token) => tokenCovered(token)).length;
      const overallCoverage =
        nonAnchorContent.length > 0 ? nonAnchorCovered / nonAnchorContent.length : 0;
      const targetCoverage = (target.length - missingTarget.length) / target.length;
      if (contentTokens.length >= MIN_PREMISE_CONTENT_TOKENS) {
        const hasPremiseGrounding = nonAnchorCovered >= 1 || hasAnchors;
        // An explicit asked-for property is less than half grounded (a wholly
        // missing single target `budget`, or a compound target with a missing
        // modifier `parental leave policy` over a passage holding only the
        // verb `leave`) while the overall query coverage is also at most half.
        // A broad synthesis ("main themes across all reports") or a high-
        // coverage paraphrase keeps its loose lexical overlap allowance; a
        // zero-overlap confident semantic match stays governed by its scores.
        if (
          hasPremiseGrounding &&
          targetCoverage < 0.5 &&
          overallCoverage <= 0.5
        ) {
          return "insufficient_premise_support";
        }
      } else if (nonAnchorCovered >= 1 || hasAnchors) {
        // Short property question with a grounded entity/topic term but a
        // missing explicit target (`budget for the workshop` over a location
        // passage). A short broad query with no grounded term still passes.
        return "insufficient_premise_support";
      }
    }
  }

  if (
    !options.multiHop &&
    options.checkAnchorDistinguishing !== false &&
    hasAnchors &&
    contentTokens.length >= MIN_PREMISE_CONTENT_TOKENS
  ) {
    const distinguishing: string[] = [];
    for (const token of contentTokens) {
      if (anchors.words.has(token)) continue;
      if (isBoilerplateToken(token)) continue;
      distinguishing.push(token);
    }
    if (distinguishing.length >= 2 && distinguishing.every((token) => !tokenCovered(token))) {
      return "insufficient_premise_support";
    }
  }
  return undefined;
}

export interface PremiseSupportOptions {
  crossLingual?: boolean;
  /** Defaults to true, matching the gate's multi-hop safety exemption. */
  skipMultiHopClause?: boolean;
  /** Safe caller flag: retrieval/graph resolved a multi-hop or bridged query. */
  multiHopLikely?: boolean;
  /** Defaults to true; packed sufficiency relaxes the lexical anchor panel. */
  checkAnchorDistinguishing?: boolean;
  /** Packed sufficiency may enforce the target guard on multi-hop queries. */
  applyTargetForMultiHop?: boolean;
  /** Safe flag: a matched proper phrase or triple bridge already grounds it. */
  relaxMultiHopTarget?: boolean;
}

/**
 * Pure unsupported-premise check over candidate contents. Used by the gate's
 * Rule 3 and the packed-evidence sufficiency pass so both share one rule.
 */
export function assessPremiseSupport(
  query: string,
  contents: readonly string[],
  options: PremiseSupportOptions = {},
): AbstentionReason | undefined {
  if (options.crossLingual === true) return undefined;
  const multiHop =
    options.multiHopLikely === true ||
    (options.skipMultiHopClause !== false && isMultiHopOrClauseQuery(query));
  const anchors = extractHardAnchors(query);
  const prepared = contents.map((content, index) =>
    prepareCandidate({
      id: String(index),
      content: String(content ?? ""),
      score: 0,
      ftsHit: false,
    }),
  );
  return computePremiseReason(query, anchors, prepared, {
    multiHop,
    ...(options.checkAnchorDistinguishing !== undefined
      ? { checkAnchorDistinguishing: options.checkAnchorDistinguishing }
      : {}),
    ...(options.applyTargetForMultiHop !== undefined
      ? { applyTargetForMultiHop: options.applyTargetForMultiHop }
      : {}),
    ...(options.relaxMultiHopTarget !== undefined
      ? { relaxMultiHopTarget: options.relaxMultiHopTarget }
      : {}),
  });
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

export function isBoilerplateToken(token: string): boolean {
  const normalized = normalizeWordToken(token);
  return (
    BOILERPLATE_STEMS.has(normalized) ||
    BOILERPLATE_STEMS.has(retrievalStem(normalized))
  );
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
const TARGET_ARTICLES: ReadonlySet<string> = new Set([
  "the", "a", "an", "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer",
]);
const GERMAN_COPULAS: ReadonlySet<string> = new Set(["ist", "sind", "war", "waren"]);
const GERMAN_MEASURE_HEADS: ReadonlySet<string> = new Set([
  "hoch", "viel", "viele", "lange", "lang", "oft", "schnell", "gross", "groß", "stark", "gross",
]);

function extractInterrogativeTarget(query: string): string[] {
  const tokens = tokenizeWords(query);
  const first = tokens[0];
  const second = tokens[1];
  const third = tokens[2];
  const fourth = tokens[3];
  if (first === "what" && (second === "is" || second === "are")) {
    const start = third !== undefined && TARGET_ARTICLES.has(third) ? 3 : 2;
    return collectTargetTokens(tokens, start, true, true, false);
  }
  if (first === "was" && second !== undefined && GERMAN_COPULAS.has(second)) {
    const start = third !== undefined && TARGET_ARTICLES.has(third) ? 3 : 2;
    return collectTargetTokens(tokens, start, true, true, false);
  }
  if (
    first === "wie" &&
    second !== undefined &&
    GERMAN_MEASURE_HEADS.has(second) &&
    third !== undefined &&
    GERMAN_COPULAS.has(third)
  ) {
    const start =
      fourth !== undefined && TARGET_ARTICLES.has(fourth) ? 4 : 3;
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

function buildDiagnostics(
  context: GateContext,
  rules: readonly GateRuleDiagnostic[],
): AbstentionGateDiagnostics {
  const diagnostics: AbstentionGateDiagnostics = {
    anchorsFound: context.anchors.labels,
    anchorsMatched: context.anchorsMatched,
    codeTokensMissing: context.codeTokensMissing,
    topDense: context.topDense,
    crossLingualDetected: context.crossLingual,
    rules: rules.map((entry) => ({ ...entry })),
  };
  if (context.topRerank !== undefined) diagnostics.topRerank = context.topRerank;
  return diagnostics;
}

function makeVerdict(
  context: GateContext,
  reason: AbstentionReason | undefined,
  rules: readonly GateRuleDiagnostic[],
): AbstentionGateVerdict {
  const verdict: AbstentionGateVerdict = {
    abstain: reason !== undefined,
    diagnostics: buildDiagnostics(context, rules),
  };
  if (reason !== undefined) verdict.reason = reason;
  return verdict;
}

type RuleEvaluation = {
  outcome: GateRuleOutcome;
  reason?: AbstentionReason | GateSkipReason;
};

function triggeredRule(reason: AbstentionReason): RuleEvaluation {
  return { outcome: "triggered", reason };
}

function passedRule(): RuleEvaluation {
  return { outcome: "passed" };
}

function skippedRule(reason: GateSkipReason): RuleEvaluation {
  return { outcome: "skipped", reason };
}

function evaluateRule2a(context: GateContext, input: AbstentionGateInput): RuleEvaluation {
  const { top3, anchors, topDense, topRerank } = context;
  if (input.neuralReranked && (topRerank ?? 0) >= HOMONYM_RERANK_CEILING) {
    return skippedRule("high_rerank_confidence");
  }
  // Code/version identifiers are language-independent (Orion-9 != Orion-7 in
  // every language), so Rule 2a intentionally runs even on cross-lingual
  // queries; only numeric-suffix expansion and confidence guards suppress it.
  const eligibleAnchors = anchors.code.filter(
    (anchor) => anchor.base.length >= 3 || anchor.base.length === 0,
  );
  if (eligibleAnchors.length === 0) {
    return skippedRule(anchors.code.length > 0 ? "short_code_anchor" : "no_code_anchor");
  }
  for (const codeAnchor of eligibleAnchors) {
    // Require >= 3-letter alpha base so 1-2 letter scientific symbols (CD4/CD8,
    // IL-6/IL-8, Th1/Th17, H3/H4) never trigger false abstentions on biomedical
    // abstracts while real institutional codes (Orion-9, RFC-8446, SKU-402) do.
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
    if (hasSibling) return triggeredRule("near_homonym_mismatch");
  }
  return passedRule();
}

function evaluateRule2b(context: GateContext, input: AbstentionGateInput): RuleEvaluation {
  if (context.crossLingual) return skippedRule("cross_lingual");
  const { top3, anchors, topDense, topRerank } = context;
  if (input.calibratedEmbedder && topDense >= 0.72) {
    return skippedRule("high_dense_confidence");
  }
  if (input.neuralReranked && (topRerank ?? 0) >= HOMONYM_RERANK_CEILING) {
    return skippedRule("high_rerank_confidence");
  }
  const phrases = anchors.phrases.filter((phrase) => {
    if (phrase.words.length < 2) return false;
    return new Set(phrase.words).size >= 2;
  });
  if (phrases.length === 0) return skippedRule("no_proper_phrase");
  for (const phrase of phrases) {
    const words = [...new Set(phrase.words)];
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
    if (present.length > 0 && missing.length > 0) return triggeredRule("near_homonym_mismatch");
  }
  return passedRule();
}

function evaluateRule2c(context: GateContext, input: AbstentionGateInput): RuleEvaluation {
  if (context.crossLingual) return skippedRule("cross_lingual");
  if (isMultiHopOrClauseQuery(input.query)) return skippedRule("multi_hop_clause");
  // First-person conversational memory queries ("What did I buy at ...",
  // "Where did I go last week?") often refer to entities paraphrased across
  // sessions; do not refuse them when lexical + dense grounding already fired.
  if (
    input.ftsTotalCandidates > 0 &&
    /\b(i|my|me|we|our|myself)\b/i.test(input.query)
  ) {
    return skippedRule("first_person_memory");
  }
  const { top3, anchors, topDense, topRerank } = context;
  if (anchors.code.length === 0 && anchors.properTokens.length === 0) {
    return skippedRule("no_entity_anchor");
  }
  const missingCode = anchors.code.some(
    (anchor) => !top3.some((candidate) => codeTokenPresent(candidate, anchor.value)),
  );
  const missingProper = anchors.properTokens.some(
    (token) => !top3.some((candidate) => tokenPresentIn(candidate, token)),
  );
  if (!missingCode && !missingProper) return passedRule();
  if (topDense >= MISSING_ANCHOR_DENSE_CEILING) {
    return skippedRule("high_dense_confidence");
  }
  if (input.neuralReranked && (topRerank ?? 0) >= MISSING_ANCHOR_RERANK_CEILING) {
    return skippedRule("high_rerank_confidence");
  }
  return triggeredRule("missing_entity_anchor");
}

function crossLingualTokenSupported(
  token: string,
  contentExtractions: ReadonlyArray<ReturnType<typeof extractBilingualAnchors>>,
): boolean {
  if (
    contentExtractions.some(
      (content) => content.contentTokens.includes(token) || content.anchors.includes(token),
    )
  ) {
    return true;
  }
  const tokenShingles = extractBilingualAnchors(token).shingles;
  for (const content of contentExtractions) {
    for (const shingle of tokenShingles) {
      if (shingle.length >= 3 && content.shingles.has(shingle)) return true;
    }
  }
  return false;
}

/**
 * Cross-lingual low-confidence premise rule. Zero-overlap cross-lingual pairs
 * keep the dense rescue path (a genuine paraphrase may share no surface at
 * all), and digit-bearing language-invariant anchors (years, versions, codes)
 * ground directly. When only weak orthographic/lexical overlap exists, a
 * shared surface token can be a false friend: require the lexical premise
 * target and at least two supported query tokens before passing.
 */
function evaluateCrossLingualRule(
  query: string,
  anchors: HardAnchors,
  top3: readonly PreparedCandidate[],
): RuleEvaluation {
  const queryExtraction = extractBilingualAnchors(query);
  const contentExtractions = top3.map((candidate) =>
    extractBilingualAnchors(candidate.content),
  );
  const tokenOverlap = queryExtraction.contentTokens.filter((token) =>
    contentExtractions.some(
      (content) => content.contentTokens.includes(token) || content.anchors.includes(token),
    ),
  );
  let sharedShingle = false;
  for (const shingle of queryExtraction.shingles) {
    if (contentExtractions.some((content) => content.shingles.has(shingle))) {
      sharedShingle = true;
      break;
    }
  }
  if (tokenOverlap.length === 0 && !sharedShingle) return skippedRule("cross_lingual");

  const invariantAnchors = queryExtraction.anchors.filter((anchor) => /\d/u.test(anchor));
  const invariantMatched = invariantAnchors.some((anchor) =>
    contentExtractions.some(
      (content) => content.anchors.includes(anchor) || content.contentTokens.includes(anchor),
    ),
  );
  if (invariantMatched) return passedRule();

  const premiseReason = computePremiseReason(query, anchors, top3);
  if (premiseReason !== undefined) return triggeredRule(premiseReason);

  const supportedTokens = queryExtraction.contentTokens.filter((token) =>
    crossLingualTokenSupported(token, contentExtractions),
  );
  if (
    queryExtraction.contentTokens.length < 2 ||
    supportedTokens.length < 2
  ) {
    return triggeredRule("insufficient_premise_support");
  }
  return passedRule();
}

function evaluateRule3(context: GateContext, input: AbstentionGateInput): RuleEvaluation {
  const { top, top3, anchors, topDense, topRerank } = context;
  if (!top) return skippedRule("no_candidates");
  if (topDense >= PREMISE_DENSE_CEILING) return skippedRule("high_dense_confidence");
  if (input.neuralReranked && (topRerank ?? 0) >= PREMISE_RERANK_CEILING) {
    return skippedRule("high_rerank_confidence");
  }
  if (isMultiHopOrClauseQuery(input.query)) return skippedRule("multi_hop_clause");
  if (context.crossLingual) {
    return evaluateCrossLingualRule(input.query, anchors, top3);
  }
  // When query anchors exist, the premise guard applies only after an entity
  // anchor grounded the top candidate; anchor-free property questions still
  // take the explicit-target unsupported-property path.
  const anchorsPresentInTop =
    anchors.code.some((anchor) => anchorPresentIn(top, anchor)) ||
    anchors.phrases.some((phrase) => anchorPresentIn(top, phrase)) ||
    anchors.properTokens.some((token) => tokenPresentIn(top, token));
  const hasQueryAnchors =
    anchors.code.length > 0 ||
    anchors.phrases.length > 0 ||
    anchors.properTokens.length > 0;
  if (hasQueryAnchors && !anchorsPresentInTop) return skippedRule("anchor_not_in_top");
  if (queryContentTokens(input.query).length === 0) {
    return skippedRule("few_content_tokens");
  }
  const reason = computePremiseReason(input.query, anchors, top3);
  return reason === undefined ? passedRule() : triggeredRule(reason);
}

function evaluateRule1(context: GateContext, input: AbstentionGateInput): RuleEvaluation {
  if (!input.calibratedEmbedder) return skippedRule("uncalibrated_embedder");
  if (input.ftsTotalCandidates !== 0) return skippedRule("lexical_candidates_present");
  if (input.candidates.some((candidate) => candidate.claimKeyHit === true)) {
    return skippedRule("claim_key_present");
  }
  const minCosine =
    typeof input.minCosine === "number" && Number.isFinite(input.minCosine)
      ? input.minCosine
      : DEFAULT_MIN_COSINE;
  // A true cross-lingual match clears the embedder's own calibrated floor
  // (`minCosine`); a random foreign-language document sitting below `minCosine`
  // (e.g. an unrelated German doc at 0.438 cosine for an English OOD query)
  // must NEVER use `crossLingual` to bypass the OOD floor.
  if (context.crossLingual && context.topDense >= minCosine) return passedRule();
  const floor = minCosine + DENSE_OOD_MARGIN;
  if (!(context.topDense < floor)) return passedRule();
  const allFallbackOnly =
    context.ranked.length > 0 && context.ranked.every((candidate) => candidate.isFallbackOnly);
  if (input.neuralReranked && context.topRerank !== undefined) {
    if (context.rerankValues.length === 1 && !allFallbackOnly) {
      if (context.topRerank >= RERANK_RESCUE_SINGLE_TOP) return passedRule();
    } else if (context.rerankValues.length > 1) {
      if (
        context.topRerank >= RERANK_RESCUE_TOP &&
        context.topRerank - context.medianRerank >= RERANK_RESCUE_SPREAD
      ) {
        return passedRule();
      }
    }
  }
  return triggeredRule("ungrounded_dense_ood");
}

/**
 * Pure diagnostic of the base engine's gate eligibility conditions. Records
 * whether the gate would run and a bounded skip reason when a precondition
 * short-circuits it, without reading raw query text or evidence content.
 */
export function explainGateEligibility(
  input: AbstentionGateEligibilityInput,
): AbstentionGateEligibilityDiagnostic {
  const skip = (reason: GateEligibilitySkipReason): AbstentionGateEligibilityDiagnostic => ({
    rule: "abstention_gate",
    applied: false,
    outcome: "skipped",
    reason,
  });
  if (input.gateEnabled === false) return skip("gate_disabled");
  if (input.alreadyAbstained === true) return skip("already_abstained");
  if (!input.calibratedEmbedder) return skip("uncalibrated_embedder");
  if (input.ftsCandidates !== 0) return skip("lexical_candidates_present");
  if (input.claimKeyPredictions !== 0) return skip("claim_key_present");
  if (input.tripleEvidenceHits !== 0) return skip("triple_evidence_present");
  if (input.loneUnrerankedFallback) return skip("lone_unreranked_fallback");
  if (input.singleDocDecisiveRerank) return skip("single_doc_decisive_rerank");
  if (!(input.candidateCount > 0)) return skip("no_candidates");
  return { rule: "abstention_gate", applied: true, outcome: "applied" };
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
    const rules: GateRuleDiagnostic[] = (
      [
        "code_homonym",
        "name_homonym",
        "missing_entity_anchor",
        "premise_support",
        "ungrounded_dense_ood",
      ] as const
    ).map((rule) => ({
      rule,
      applied: false,
      outcome: "skipped",
      reason: "empty_query_or_candidates",
    }));
    return makeVerdict(context, "ungrounded_dense_ood", rules);
  }

  const ruleOrder: ReadonlyArray<{
    rule: GateRuleId;
    evaluate: (context: GateContext, input: AbstentionGateInput) => RuleEvaluation;
  }> = [
    { rule: "code_homonym", evaluate: evaluateRule2a },
    { rule: "name_homonym", evaluate: evaluateRule2b },
    { rule: "missing_entity_anchor", evaluate: evaluateRule2c },
    { rule: "premise_support", evaluate: evaluateRule3 },
    { rule: "ungrounded_dense_ood", evaluate: evaluateRule1 },
  ];
  const rules: GateRuleDiagnostic[] = [];
  let triggeredReason: AbstentionReason | undefined;
  for (const { rule, evaluate } of ruleOrder) {
    if (triggeredReason !== undefined) {
      rules.push({ rule, applied: false, outcome: "skipped", reason: "preempted" });
      continue;
    }
    const evaluation = evaluate(context, input);
    const applied = evaluation.outcome !== "skipped";
    const diagnostic: GateRuleDiagnostic = {
      rule,
      applied,
      outcome: evaluation.outcome,
    };
    if (evaluation.reason !== undefined) diagnostic.reason = evaluation.reason;
    rules.push(diagnostic);
    if (evaluation.outcome === "triggered") {
      triggeredReason = evaluation.reason as AbstentionReason;
    }
  }
  return makeVerdict(context, triggeredReason, rules);
}
