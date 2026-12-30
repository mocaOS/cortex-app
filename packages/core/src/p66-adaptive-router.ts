/**
 * Adaptive retrieval routing and calibrated lexical/neural rank fusion.
 *
 * The zero-key CPU lexical+graph path is cheap, deterministic and unusually
 * strong on exact identifiers, code symbols, dates and same-language queries.
 * Paying for a dense embedder and a neural cross-encoder on every query throws
 * that advantage away on the easy majority, while keeping the CPU path for a
 * cross-script or paraphrased question leaves it blind to the semantic match.
 *
 * This module supplies the two pure, label-free halves of the compromise:
 *
 * 1. {@link decideAdaptiveRetrievalTier} inspects only retrieval signals the
 *    caller already has — lexical coverage, lexical top-score margin, query and
 *    corpus scripts, optional semantic paraphrase cues and the remaining time
 *    budget. It keeps the lexical+graph fast path when lexical evidence is
 *    sharp, and activates dense vectors and/or a neural cross-encoder only for
 *    named uncertainty causes. Every decision carries typed reason codes.
 * 2. {@link fuseLexicalAndNeuralCalibrated} combines a lexical ranking and a
 *    neural ranking with min-max / z-score calibrated convex fusion (and
 *    reports the rank-only RRF score for comparison), while never letting a
 *    pointwise neural reranker displace verified multi-hop chain members or a
 *    strong lexical rank-1 head.
 *
 * Everything is pure, finite and deterministic: no model call, clock, socket,
 * environment variable, label or dataset name enters any branch.
 */

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ---------------------------------------------------------------------------
// Part 1 — script / exact-identifier / paraphrase signal detection
// ---------------------------------------------------------------------------

const SCRIPT_MATCHERS: ReadonlyArray<{ script: string; pattern: RegExp }> = [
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

/**
 * Unicode scripts present in `text`, deduplicated and sorted. Letterless text
 * (digits, punctuation) returns an empty list, never a guessed script.
 */
export function detectScripts(text: string): string[] {
  const counts = new Map<string, number>();
  for (const character of String(text ?? "")) {
    for (const entry of SCRIPT_MATCHERS) {
      if (entry.pattern.test(character)) {
        counts.set(entry.script, (counts.get(entry.script) ?? 0) + 1);
        break;
      }
    }
  }
  return [...counts.keys()].sort();
}

const SCRIPT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  arab: "arabic",
  arabic: "arabic",
  cyrl: "cyrillic",
  cyrillic: "cyrillic",
  deva: "devanagari",
  devanagari: "devanagari",
  grek: "greek",
  greek: "greek",
  han: "han",
  hani: "han",
  hans: "han",
  hant: "han",
  hang: "hangul",
  hangul: "hangul",
  hebr: "hebrew",
  hebrew: "hebrew",
  hira: "hiragana",
  hiragana: "hiragana",
  kana: "katakana",
  katakana: "katakana",
  latn: "latin",
  latin: "latin",
  thai: "thai",
});

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  arabic: "ar",
  chinese: "zh",
  deutsch: "de",
  dutch: "nl",
  en: "en",
  english: "en",
  es: "es",
  fr: "fr",
  french: "fr",
  german: "de",
  italiano: "it",
  japanese: "ja",
  korean: "ko",
  nl: "nl",
  portuguese: "pt",
  pt: "pt",
  ru: "ru",
  russian: "ru",
  spanish: "es",
  de: "de",
  it: "it",
  ja: "ja",
  ko: "ko",
  zh: "zh",
  ar: "ar",
  spanisch: "es",
  "französisch": "fr",
});

function normalizeScriptToken(token: string): string | undefined {
  const cleaned = token.trim().toLowerCase();
  if (cleaned.length === 0) return undefined;
  const direct = SCRIPT_ALIASES[cleaned];
  if (direct !== undefined) return direct;
  const first = cleaned.split(/\s+/u)[0] ?? "";
  return SCRIPT_ALIASES[first];
}

function normalizeLanguageToken(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  const cleaned = token.trim().toLowerCase();
  if (cleaned.length === 0) return undefined;
  return LANGUAGE_ALIASES[cleaned] ?? cleaned;
}

interface ScriptEntry {
  script: string;
  language?: string;
}

function parseScriptEntry(raw: unknown): ScriptEntry | undefined {
  if (typeof raw !== "string") return undefined;
  let text = raw.trim().toLowerCase();
  if (text.length === 0) return undefined;
  let language: string | undefined;

  // Language-qualified entries: `latin:de`, `latin/en`, `de:latin`, `latin-de`.
  const qualified = /^([a-z0-9]+)\s*[:/|]\s*([a-z0-9_-]+)$/u.exec(text);
  if (qualified !== null) {
    const left = qualified[1] ?? "";
    const right = qualified[2] ?? "";
    const leftScript = normalizeScriptToken(left);
    const rightScript = normalizeScriptToken(right);
    if (leftScript !== undefined && rightScript === undefined) {
      text = left;
      language = normalizeLanguageToken(right);
    } else if (rightScript !== undefined && leftScript === undefined) {
      text = right;
      language = normalizeLanguageToken(left);
    } else if (leftScript !== undefined) {
      text = left;
      language = normalizeLanguageToken(right);
    }
  } else {
    const dashed = /^([a-z]+)[-_]([a-z]{2})$/u.exec(text);
    if (dashed !== null) {
      const base = normalizeScriptToken(dashed[1] ?? "");
      if (base !== undefined) {
        text = dashed[1] ?? text;
        language = normalizeLanguageToken(dashed[2]);
      }
    }
  }

  text = text.replace(/\(.*?\)/gu, "").trim();
  const script = normalizeScriptToken(text);
  if (script === undefined) return undefined;
  return language === undefined ? { script } : { script, language };
}

interface ScriptSignal {
  scripts: Set<string>;
  languages: Set<string>;
}

function resolveScriptSignal(raw: readonly string[] | undefined, derivedText: string): ScriptSignal {
  const scripts = new Set<string>();
  const languages = new Set<string>();
  const entries =
    Array.isArray(raw) && raw.length > 0 ? raw : detectScripts(derivedText);
  for (const value of entries) {
    const parsed = parseScriptEntry(value);
    if (parsed === undefined) continue;
    scripts.add(parsed.script);
    if (parsed.language !== undefined) languages.add(parsed.language);
  }
  return { scripts, languages };
}

function hasCrossScriptOrLanguageMismatch(
  querySignal: ScriptSignal,
  corpusSignal: ScriptSignal,
): boolean {
  if (querySignal.scripts.size === 0 || corpusSignal.scripts.size === 0) return false;
  let scriptOverlap = false;
  for (const script of querySignal.scripts) {
    if (corpusSignal.scripts.has(script)) {
      scriptOverlap = true;
      break;
    }
  }
  if (!scriptOverlap) return true;
  if (querySignal.languages.size > 0 && corpusSignal.languages.size > 0) {
    for (const language of querySignal.languages) {
      if (corpusSignal.languages.has(language)) return false;
    }
    return true;
  }
  return false;
}

const EXACT_IDENTIFIER_PATTERNS: readonly RegExp[] = [
  // ISO and dotted dates, plus bare four-digit years.
  /\b\d{4}-\d{2}-\d{2}\b/u,
  /\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/u,
  /\b(?:19|20)\d{2}\b/u,
  // Hyphenated / dotted / underscored symbols and versions.
  /\b[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+\b/iu,
  /\b[a-z0-9]+_[a-z0-9_]+\b/iu,
  /\bv?\d+\.\d+(?:\.\d+)*\b/iu,
  // Letter+digit identifiers (Node3, V2, PGE2), hashes, acronyms.
  /\b[a-z]+\d+[a-z0-9-]*\b/iu,
  /\b[0-9a-f]{7,40}\b/iu,
  /\b[A-Z]{2,}[A-Z0-9]*\b/u,
  // camelCase symbols, calls, paths.
  /\b[a-z]+[A-Z][A-Za-z0-9]*\b/u,
  /[A-Za-z_$][\w$]*\(\)/u,
  /\/[\w.-]+\/[\w./-]*/u,
];

/**
 * True when `query` names an exact identifier, code symbol, version, date,
 * acronym, hash, camelCase symbol, call or path. Ordinary prose (including
 * hyphenated words without digits or separators) does not match the strict
 * date/code/version/hash forms; hyphenated tokens are still treated as exact
 * surface anchors because lexical matching handles them verbatim.
 */
export function detectExactIdentifier(query: string): boolean {
  const text = String(query ?? "");
  if (text.trim().length === 0) return false;
  for (const pattern of EXACT_IDENTIFIER_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * Semantic paraphrase / synonymy cues. These are query-form phrases that ask
 * about meaning or equivalence rather than about a literal surface string;
 * they are general English/German wording, never a dataset or topic name.
 */
const PARAPHRASE_CUE = new RegExp(
  [
    "\\bparaphras(?:e|ed|es|ing)\\b",
    "\\bsynonym(?:s|ous|y)?\\b",
    "\\bsemantically\\b",
    "\\bsemantic\\s+(?:match|equivalence|similarity|meaning)\\b",
    "\\bconceptually\\b",
    "\\bin\\s+other\\s+words\\b",
    "\\bsimilar\\s+(?:in\\s+)?meaning\\b",
    "\\bmeans?\\s+the\\s+same\\b",
    "\\bequivalent(?:ly)?\\b",
    "\\bcorrespond(?:s|ing)?\\s+to\\b",
    "\\banalogous\\b",
    "\\bmetaphor(?:ical|ically)?\\b",
    "\\breword(?:ed|ing)?\\b",
    "\\bumformulier(?:en|t|ung)\\w*\\b",
    "\\bsinngemäß",
    "\\bsinnverwandt",
  ].join("|"),
  "iu",
);

function hasParaphraseCue(query: string): boolean {
  const text = String(query ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length === 0) return false;
  return PARAPHRASE_CUE.test(text);
}

// ---------------------------------------------------------------------------
// Part 2 — adaptive retrieval tier decision
// ---------------------------------------------------------------------------

/** Lexical top-k coverage below which grounding is considered low. */
export const LOW_LEXICAL_COVERAGE_THRESHOLD = 0.35;
/**
 * Relative top-1/top-3 lexical score margin below which the lexical window is
 * flat/ambiguous. Relative scaling keeps the test meaningful for both
 * probability-scale scores and raw BM25 scores.
 */
export const FLAT_LEXICAL_MARGIN_THRESHOLD = 0.12;
/** Minimum remaining budget (ms) before dense retrieval is activated. */
export const DENSE_MIN_BUDGET_MS = 100;
/** Minimum remaining budget (ms) before a neural reranker is activated. */
export const NEURAL_RERANK_MIN_BUDGET_MS = 300;

export type AdaptiveRetrievalTier =
  | "lexical_graph"
  | "dense"
  | "neural_rerank"
  | "dense_neural_rerank";

export type AdaptiveRoutingReasonCode =
  | "lexical_confident"
  | "cross_script_detected"
  | "low_lexical_grounding"
  | "flat_lexical_margin"
  | "semantic_paraphrase_cue"
  | "budget_capped";

export interface AdaptiveRetrievalInput {
  query: string;
  /** Lexical arm's top candidate scores; unsorted/non-finite input is sanitized. */
  lexicalTopScores: readonly number[];
  /** Fraction of query content covered by the lexical top-k, in `[0, 1]`. */
  lexicalCoverage: number;
  /** Query Unicode scripts, or language-qualified tags such as `latin:de`. */
  queryScripts?: readonly string[];
  /** Corpus / candidate Unicode scripts, optionally language-qualified. */
  corpusScripts?: readonly string[];
  hasDenseEmbedder?: boolean;
  hasNeuralReranker?: boolean;
  /** Remaining retrieval budget in ms; omitted / infinite means uncapped. */
  budgetMs?: number;
}

export interface AdaptiveRetrievalDiagnostics {
  lexicalCoverage: number;
  lexicalTop1: number;
  /** Relative top-1/top-3 (or top-1/top-2) score margin in `[0, 1]`. */
  lexicalTop3Margin: number;
  crossScript: boolean;
  paraphraseCue: boolean;
  exactIdentifier: boolean;
  budgetMs: number | null;
}

export interface AdaptiveRetrievalDecision {
  tier: AdaptiveRetrievalTier;
  /** True only for the zero-key CPU lexical+graph fast path. */
  fastPath: boolean;
  useDense: boolean;
  useNeuralReranker: boolean;
  reasonCodes: AdaptiveRoutingReasonCode[];
  /** Suggested neural-arm weight for calibrated fusion if an upgrade runs. */
  recommendedAlpha: number;
  diagnostics: AdaptiveRetrievalDiagnostics;
}

function normalizeLexicalScores(scores: readonly number[] | undefined): number[] {
  if (!Array.isArray(scores)) return [];
  const out: number[] = [];
  for (const raw of scores) {
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    out.push(Math.max(0, raw));
  }
  out.sort((left, right) => right - left);
  return out;
}

function relativeTop3Margin(sortedScores: readonly number[]): number {
  if (sortedScores.length === 0) return 0;
  const top1 = Math.max(0, sortedScores[0] ?? 0);
  if (top1 <= 0) return 0;
  if (sortedScores.length === 1) return 1;
  const tail =
    sortedScores.length >= 3
      ? Math.max(0, sortedScores[2] ?? 0)
      : Math.max(0, sortedScores[1] ?? 0);
  return clamp01((top1 - tail) / top1);
}

function resolveBudget(budgetMs: unknown): number | null {
  if (budgetMs === undefined || budgetMs === null) return null;
  if (typeof budgetMs !== "number" || Number.isNaN(budgetMs)) return 0;
  if (budgetMs === Number.POSITIVE_INFINITY) return null;
  if (budgetMs < 0) return 0;
  return Number.isFinite(budgetMs) ? budgetMs : null;
}

/**
 * Decide whether one query should stay on the zero-key CPU lexical+graph path
 * or activate dense retrieval and/or neural reranking.
 *
 * The fast path is chosen when **no** label-free uncertainty signal fires:
 *
 * - lexical grounding is real (`lexicalCoverage >= 0.35`);
 * - the lexical head beats its top-3 window by a non-flat relative margin
 *   (`>= 0.12`);
 * - query and corpus scripts/languages overlap (same-script query);
 * - no semantic paraphrase / synonymy cue asks for meaning over wording.
 *
 * Exact identifiers, code symbols, dates and same-script multi-hop or synthesis
 * questions with sharp lexical evidence therefore all keep the fast path. Any
 * uncertainty signal activates the available upgrades, subject to the
 * remaining `budgetMs`: dense requires `>= DENSE_MIN_BUDGET_MS` and a neural
 * reranker requires `>= NEURAL_RERANK_MIN_BUDGET_MS`. When the budget blocks a
 * desired upgrade the decision names `budget_capped`; when uncertainty fires
 * with no upgrade capability available the tier stays `lexical_graph` and the
 * signal reason codes remain attached.
 */
export function decideAdaptiveRetrievalTier(
  input: AdaptiveRetrievalInput,
): AdaptiveRetrievalDecision {
  const query = typeof input.query === "string" ? input.query : "";
  const coverage = clamp01(finiteOr(input.lexicalCoverage, 0));
  const scores = normalizeLexicalScores(input.lexicalTopScores);
  const top1 = scores[0] ?? 0;
  const margin = relativeTop3Margin(scores);

  const querySignal = resolveScriptSignal(input.queryScripts, query);
  const corpusSignal = resolveScriptSignal(input.corpusScripts, "");
  const crossScript = hasCrossScriptOrLanguageMismatch(querySignal, corpusSignal);
  const paraphraseCue = hasParaphraseCue(query);
  const exactIdentifier = detectExactIdentifier(query);
  const lowGrounding = coverage < LOW_LEXICAL_COVERAGE_THRESHOLD;
  const flatMargin = scores.length === 0 ? true : margin < FLAT_LEXICAL_MARGIN_THRESHOLD;

  const reasonCodes: AdaptiveRoutingReasonCode[] = [];
  if (crossScript) reasonCodes.push("cross_script_detected");
  if (lowGrounding) reasonCodes.push("low_lexical_grounding");
  if (flatMargin) reasonCodes.push("flat_lexical_margin");
  if (paraphraseCue) reasonCodes.push("semantic_paraphrase_cue");

  const budget = resolveBudget(input.budgetMs);
  const hasDenseEmbedder = input.hasDenseEmbedder === true;
  const hasNeuralReranker = input.hasNeuralReranker === true;

  if (reasonCodes.length === 0) {
    let recommendedAlpha = 0.5;
    if (exactIdentifier) recommendedAlpha = 0.45;
    return {
      tier: "lexical_graph",
      fastPath: true,
      useDense: false,
      useNeuralReranker: false,
      reasonCodes: ["lexical_confident"],
      recommendedAlpha,
      diagnostics: {
        lexicalCoverage: coverage,
        lexicalTop1: top1,
        lexicalTop3Margin: margin,
        crossScript,
        paraphraseCue,
        exactIdentifier,
        budgetMs: budget,
      },
    };
  }

  const canAffordDense = budget === null || budget >= DENSE_MIN_BUDGET_MS;
  const canAffordRerank = budget === null || budget >= NEURAL_RERANK_MIN_BUDGET_MS;
  const wantDense = hasDenseEmbedder;
  const wantRerank = hasNeuralReranker;
  const useDense = wantDense && canAffordDense;
  const useNeuralReranker = wantRerank && canAffordRerank;

  if ((wantDense && !useDense) || (wantRerank && !useNeuralReranker)) {
    reasonCodes.push("budget_capped");
  }

  let tier: AdaptiveRetrievalTier;
  if (useDense && useNeuralReranker) tier = "dense_neural_rerank";
  else if (useDense) tier = "dense";
  else if (useNeuralReranker) tier = "neural_rerank";
  else tier = "lexical_graph";

  let recommendedAlpha = 0.5;
  if (crossScript) recommendedAlpha += 0.25;
  if (paraphraseCue) recommendedAlpha += 0.15;
  if (lowGrounding) recommendedAlpha += 0.1;
  if (flatMargin) recommendedAlpha += 0.05;
  recommendedAlpha = Math.min(0.9, Math.max(0.35, recommendedAlpha));

  return {
    tier,
    fastPath: tier === "lexical_graph",
    useDense,
    useNeuralReranker,
    reasonCodes,
    recommendedAlpha,
    diagnostics: {
      lexicalCoverage: coverage,
      lexicalTop1: top1,
      lexicalTop3Margin: margin,
      crossScript,
      paraphraseCue,
      exactIdentifier,
      budgetMs: budget,
    },
  };
}

// ---------------------------------------------------------------------------
// Part 3 — calibrated lexical/neural fusion
// ---------------------------------------------------------------------------

export interface LexicalNeuralCandidate {
  id: string;
  score: number;
  /** Optional passage text/id context used for the exact-identifier guard. */
  content?: string;
}

export type CalibrationMode = "auto" | "minmax" | "zscore";

export interface CalibratedFusionOptions {
  /** Neural-arm weight in `[0, 1]`; defaults to `0.5`. */
  alpha?: number;
  /**
   * Keep the lexical #1 candidate at rank #1 when its lexical head is strong
   * (or an exact identifier); defaults to `true`.
   */
  preserveLexicalRank1WhenStrong?: boolean;
  /**
   * Verified multi-hop chain candidate ids. A protected candidate is never
   * ranked below its lexical rank by a pointwise neural reranker; neural may
   * still promote it.
   */
  protectedChainIds?: ReadonlySet<string> | readonly string[];
  /** Score calibration mode; defaults to `"auto"`. */
  calibration?: CalibrationMode;
  /** RRF smoothing constant reported in `rrfScore`; defaults to `60`. */
  rrfK?: number;
}

export interface CalibratedFusedCandidate {
  id: string;
  rank: number;
  /** Convex calibrated fused score in `[0, 1]`. */
  score: number;
  /** Calibrated lexical-arm score in `[0, 1]` (0 when absent). */
  lexicalScore: number;
  /** Calibrated neural-arm score in `[0, 1]` (0 when absent). */
  neuralScore: number;
  lexicalRank?: number;
  neuralRank?: number;
  /** Rank-only reciprocal-rank-fusion score, reported for comparison. */
  rrfScore: number;
  protectedChain: boolean;
  rank1Guarded: boolean;
  contributions: { lexical: number; neural: number };
}

/** Blend of absolute probability and within-window spread for calibrated arms. */
const CALIBRATED_RAW_BLEND = 0.65;
const CALIBRATED_SPREAD_BLEND = 0.35;
/** Blend for raw/unbounded arm scores: min-max keeps gap, z-score keeps depth. */
const UNCALIBRATED_SPREAD_BLEND = 0.5;
/** Default RRF rank constant. */
export const DEFAULT_FUSION_RRF_K = 60;
/** Minimum raw lexical top-1 score for a strong lexical head guard. */
export const STRONG_LEXICAL_HEAD_MIN_SCORE = 0.6;
/** Minimum relative top-1/top-2 gap for a strong lexical head guard. */
export const STRONG_LEXICAL_HEAD_MIN_MARGIN = 0.2;
/** Minimum raw top-1 score for an exact-identifier lexical head guard. */
export const STRONG_EXACT_IDENTIFIER_MIN_SCORE = 0.5;

interface NormalizedCandidate {
  id: string;
  score: number;
  content: string;
}

function normalizeCandidateList(
  list: readonly LexicalNeuralCandidate[] | undefined,
): NormalizedCandidate[] {
  const out: NormalizedCandidate[] = [];
  if (!Array.isArray(list)) return out;
  const seen = new Set<string>();
  for (const raw of list) {
    if (raw === null || raw === undefined) continue;
    const id = typeof raw.id === "string" ? raw.id : String(raw.id ?? "");
    if (id.trim().length === 0 || seen.has(id)) continue;
    seen.add(id);
    const score =
      typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;
    const content = typeof raw.content === "string" ? raw.content : "";
    out.push({ id, score, content });
  }
  return out;
}

function minMaxScores(entries: readonly NormalizedCandidate[]): Map<string, number> {
  const out = new Map<string, number>();
  if (entries.length === 0) return out;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.score < min) min = entry.score;
    if (entry.score > max) max = entry.score;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    for (const entry of entries) out.set(entry.id, 0);
    return out;
  }
  const span = max - min;
  if (span <= 1e-12) {
    const flat = max > 0 ? 1 : 0;
    for (const entry of entries) out.set(entry.id, flat);
    return out;
  }
  for (const entry of entries) out.set(entry.id, clamp01((entry.score - min) / span));
  return out;
}

function zScoreScores(entries: readonly NormalizedCandidate[]): Map<string, number> {
  const out = new Map<string, number>();
  if (entries.length === 0) return out;
  if (entries.length === 1) {
    out.set(entries[0]?.id ?? "", 0.5);
    return out;
  }
  let sum = 0;
  for (const entry of entries) sum += entry.score;
  const mean = sum / entries.length;
  let squared = 0;
  for (const entry of entries) {
    const delta = entry.score - mean;
    squared += delta * delta;
  }
  const std = Math.sqrt(squared / entries.length);
  if (!(std >= 1e-9)) {
    for (const entry of entries) out.set(entry.id, 0.5);
    return out;
  }
  const interiorMin = 1e-12;
  const interiorMax = 1 - 1e-12;
  for (const entry of entries) {
    const logistic = 1 / (1 + Math.exp(-(entry.score - mean) / std));
    out.set(entry.id, Math.min(interiorMax, Math.max(interiorMin, logistic)));
  }
  return out;
}

function calibrateArm(
  entries: readonly NormalizedCandidate[],
  mode: CalibrationMode,
): Map<string, number> {
  if (entries.length === 0) return new Map<string, number>();
  if (mode === "minmax") return minMaxScores(entries);
  if (mode === "zscore") return zScoreScores(entries);

  const probabilityScale = entries.every(
    (entry) => entry.score >= 0 && entry.score <= 1,
  );
  if (probabilityScale) {
    const spread = minMaxScores(entries);
    const out = new Map<string, number>();
    for (const entry of entries) {
      const absolute = clamp01(entry.score);
      const relative = spread.get(entry.id) ?? 0;
      out.set(
        entry.id,
        clamp01(CALIBRATED_RAW_BLEND * absolute + CALIBRATED_SPREAD_BLEND * relative),
      );
    }
    return out;
  }

  const spread = minMaxScores(entries);
  const zscore = zScoreScores(entries);
  const out = new Map<string, number>();
  for (const entry of entries) {
    const relative = spread.get(entry.id) ?? 0;
    const standardized = zscore.get(entry.id) ?? 0.5;
    out.set(
      entry.id,
      clamp01(
        UNCALIBRATED_SPREAD_BLEND * relative +
          (1 - UNCALIBRATED_SPREAD_BLEND) * standardized,
      ),
    );
  }
  return out;
}

function normalizeProtectedIds(
  value: ReadonlySet<string> | readonly string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === "string" && id.length > 0) out.add(id);
    }
    return out;
  }
  for (const id of value as ReadonlySet<string>) {
    if (typeof id === "string" && id.length > 0) out.add(id);
  }
  return out;
}

function resolveCalibrationMode(mode: unknown): CalibrationMode {
  return mode === "minmax" || mode === "zscore" ? mode : "auto";
}

/**
 * Fuse a lexical ranking and a neural ranking with calibrated convex fusion.
 *
 * `score = (1 - alpha) * calibratedLexical + alpha * calibratedNeural`, where
 * each arm is calibrated independently:
 *
 * - `"minmax"` maps each arm's window linearly onto `[0, 1]`;
 * - `"zscore"` maps each arm through a logistic over its window z-score, so
 *   values stay strictly inside `(0, 1)` and flat windows become neutral `0.5`;
 * - `"auto"` (default) uses a 65/35 absolute-probability + min-max-spread blend
 *   when all scores are already in `[0, 1]` (calibrated probabilities/cosines),
 *   and a 50/50 min-max + z-score blend for raw/unbounded scores (e.g. BM25 or
 *   logits), preserving both gap size and standardized depth.
 *
 * Missing arm entries contribute `0` from the absent arm. Ranking is
 * deterministic: fused score descending, then lexical rank, neural rank and id.
 * `rrfScore` reports the rank-only reciprocal-rank-fusion score for comparison.
 *
 * Two explicit safeguards run after the score ordering:
 *
 * - **Exact-identifier / strong-head rank-1 guard.** When
 *   `preserveLexicalRank1WhenStrong` is not `false` and the lexical head is
 *   strong (raw top-1 `>= 0.6` with a relative gap `>= 0.2`, or an exact
 *   identifier at `>= 0.5`), the lexical #1 candidate stays at rank #1.
 * - **Chain preservation.** Every id in `protectedChainIds` that appears in the
 *   lexical ranking is pinned so its final rank is never worse than its lexical
 *   rank: a pointwise neural reranker can promote a chain member but can never
 *   displace it with a neural-only candidate.
 *
 * Input lists and candidate objects are never mutated.
 */
export function fuseLexicalAndNeuralCalibrated(
  lexicalRanked: readonly LexicalNeuralCandidate[],
  neuralRanked: readonly LexicalNeuralCandidate[],
  options: CalibratedFusionOptions = {},
): CalibratedFusedCandidate[] {
  const lexicalEntries = normalizeCandidateList(lexicalRanked);
  const neuralEntries = normalizeCandidateList(neuralRanked);
  if (lexicalEntries.length === 0 && neuralEntries.length === 0) return [];

  const alpha = clamp01(finiteOr(options.alpha, 0.5));
  const calibration = resolveCalibrationMode(options.calibration);
  const rrfK = Math.max(0, finiteOr(options.rrfK, DEFAULT_FUSION_RRF_K));
  const protectedIds = normalizeProtectedIds(options.protectedChainIds);

  const lexicalScores = calibrateArm(lexicalEntries, calibration);
  const neuralScores = calibrateArm(neuralEntries, calibration);
  const lexicalRankById = new Map<string, number>();
  lexicalEntries.forEach((entry, rank) => {
    if (!lexicalRankById.has(entry.id)) lexicalRankById.set(entry.id, rank);
  });
  const neuralRankById = new Map<string, number>();
  neuralEntries.forEach((entry, rank) => {
    if (!neuralRankById.has(entry.id)) neuralRankById.set(entry.id, rank);
  });

  const unionIds: string[] = [];
  const seen = new Set<string>();
  for (const entry of lexicalEntries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unionIds.push(entry.id);
  }
  for (const entry of neuralEntries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unionIds.push(entry.id);
  }

  const rows: CalibratedFusedCandidate[] = [];
  for (const id of unionIds) {
    const lexicalRank = lexicalRankById.get(id);
    const neuralRank = neuralRankById.get(id);
    const lexicalScore = lexicalRank === undefined ? 0 : (lexicalScores.get(id) ?? 0);
    const neuralScore = neuralRank === undefined ? 0 : (neuralScores.get(id) ?? 0);
    const lexContribution = (1 - alpha) * lexicalScore;
    const neuralContribution = alpha * neuralScore;
    const rrfScore =
      (lexicalRank === undefined ? 0 : 1 / (rrfK + lexicalRank + 1)) +
      (neuralRank === undefined ? 0 : 1 / (rrfK + neuralRank + 1));
    const row: CalibratedFusedCandidate = {
      id,
      rank: 0,
      score: clamp01(lexContribution + neuralContribution),
      lexicalScore,
      neuralScore,
      rrfScore,
      protectedChain: protectedIds.has(id),
      rank1Guarded: false,
      contributions: { lexical: lexContribution, neural: neuralContribution },
    };
    if (lexicalRank !== undefined) row.lexicalRank = lexicalRank;
    if (neuralRank !== undefined) row.neuralRank = neuralRank;
    rows.push(row);
  }

  rows.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftLex = left.lexicalRank ?? Number.POSITIVE_INFINITY;
    const rightLex = right.lexicalRank ?? Number.POSITIVE_INFINITY;
    if (leftLex !== rightLex) return leftLex - rightLex;
    const leftNeural = left.neuralRank ?? Number.POSITIVE_INFINITY;
    const rightNeural = right.neuralRank ?? Number.POSITIVE_INFINITY;
    if (leftNeural !== rightNeural) return leftNeural - rightNeural;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });

  // Exact-identifier / strong lexical head rank-1 guard.
  const lexicalHead = lexicalEntries[0];
  let strongHead = false;
  if (lexicalHead !== undefined && lexicalHead.score > 0) {
    const runnerUp = Math.max(0, lexicalEntries[1]?.score ?? 0);
    const relativeMargin =
      lexicalHead.score > 0
        ? clamp01((lexicalHead.score - runnerUp) / lexicalHead.score)
        : 0;
    const identifierHead = detectExactIdentifier(
      `${lexicalHead.id} ${lexicalHead.content}`,
    );
    strongHead =
      (lexicalHead.score >= STRONG_LEXICAL_HEAD_MIN_SCORE &&
        relativeMargin >= STRONG_LEXICAL_HEAD_MIN_MARGIN) ||
      (identifierHead && lexicalHead.score >= STRONG_EXACT_IDENTIFIER_MIN_SCORE);
  }
  const guardRank1 =
    options.preserveLexicalRank1WhenStrong !== false &&
    strongHead &&
    lexicalHead !== undefined;
  if (guardRank1 && lexicalHead !== undefined) {
    const headIndex = rows.findIndex((row) => row.id === lexicalHead.id);
    if (headIndex > 0) {
      const removed = rows.splice(headIndex, 1)[0];
      if (removed !== undefined) rows.splice(0, 0, removed);
    }
    const headRow = rows.find((row) => row.id === lexicalHead.id);
    if (headRow !== undefined) headRow.rank1Guarded = true;
  }

  // Chain preservation: pin protected lexical candidates to at most their
  // lexical rank. Process ascending lexical rank so multiple protected chain
  // members never displace one another.
  const protectedLexicalRows = rows
    .filter((row) => row.protectedChain && row.lexicalRank !== undefined)
    .slice()
    .sort((left, right) => (left.lexicalRank ?? 0) - (right.lexicalRank ?? 0));
  for (const protectedRow of protectedLexicalRows) {
    const currentIndex = rows.findIndex((row) => row.id === protectedRow.id);
    const targetRank = protectedRow.lexicalRank ?? 0;
    if (currentIndex < 0 || currentIndex <= targetRank) continue;
    const removed = rows.splice(currentIndex, 1)[0];
    if (removed === undefined) continue;
    rows.splice(Math.min(targetRank, rows.length), 0, removed);
  }

  return rows.map((row, rank) => ({ ...row, rank }));
}
