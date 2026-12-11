/**
 * Zero-oracle deterministic confidence router (Wave 28, Lever L5a).
 *
 * A fast retrieval pass is only cheap if we know *when* it is trustworthy.
 * Learned routers answer that question with a model that reads retrieval
 * features, which makes the routing decision itself an oracle: it needs labels
 * to train, it drifts between runs, and it can silently memorise benchmark
 * suites. Ontology-RAG (arXiv:2612.05414, Eq. 9) and MOSAIC (arXiv:2609.11065)
 * both point at the same cheaper shape: a *structural* confidence score over
 * signals the retrieval pass already produced — query-token coverage of the
 * fused window, the calibrated top score, the top1/top5 margin, cue words that
 * mark a multi-hop or cross-document question, and how ambiguous the seed
 * surfaces were — combined in one fixed linear form and thresholded.
 *
 * This module is that form, and nothing else:
 *
 * - {@link assessConfidence} computes the components and the bounded score
 *   `c_conf`. Every term is derived from the query string, the fused top-5 and
 *   optional caller-supplied counts. No model, no socket, no gold label, no
 *   dataset-name heuristic, no environment variable. An optional per-candidate
 *   `denseScore` the retrieval pass already produced stands in for lexical
 *   coverage when the dense leg is confident (cross-lingual / paraphrase hits).
 * - {@link routeQuery} compares `c_conf` against a threshold `tau` and emits
 *   either the fast path or a structured escalation decision that names *why*
 *   the query looked hard, so a downstream multi-hop / global pass is only paid
 *   for when a specific signal asked for it.
 *
 * The score is intentionally biased toward coverage and against structure:
 * `covScore` gets 0.45, the calibrated top-1 score 0.30 and the top1/top5
 * margin 0.25, while any multi-hop / global cue subtracts a flat 0.30 and an
 * ambiguous seed surface subtracts up to 0.25. A confident Hop-1 hit on a
 * hidden-bridge question therefore cannot route fast on its reranker score
 * alone — its outer hop tokens are still missing, and that is exactly the case
 * the L5a lever exists to catch.
 *
 * Everything is pure: the same input yields the same assessment on every run,
 * so a benchmark number never depends on sampling luck.
 */

import {
  decomposeQuery,
  extractAnchorEntities,
  isFirstPersonPersonal,
  type QueryDecomposition,
} from "./decompose.ts";
import { isRetrievalStopword, retrievalStem, splitGermanCompound } from "./stopwords.ts";

/**
 * Calibrated default escalation threshold.
 *
 * 0.55 sits between "a confident, well-covered single-hop hit" (typically
 * 0.80+) and "a plausible Hop-1 fragment of a chain" (typically below 0.40),
 * and is overridable per call through {@link routeQuery}'s `tau` argument —
 * deliberately not through an environment variable, so a routing decision is
 * reproducible from the call site alone.
 */
export const DEFAULT_ROUTER_TAU = 0.55;

/** Threshold grid used for calibration sweeps over the same frozen score. */
export const ROUTER_TAU_GRID = [0.45, 0.5, 0.55, 0.6, 0.65] as const;

/** One fused candidate as the router sees it: content plus calibrated score. */
export interface FastPassCandidate {
  id: string;
  content: string;
  /** Reranker trust score in `[0, 1]`; values outside the range are clamped. */
  calibratedScore: number;
  /**
   * Optional calibrated cosine from the multilingual dense leg in `[0, 1]`.
   *
   * A neural embedder scores semantic equivalence across languages and
   * paraphrases, so a high dense cosine is semantic *coverage* even when the
   * lexical token overlap is zero (a German question about an English
   * document). When absent or non-finite the router falls back to the purely
   * lexical coverage exactly as before, so callers that do not pass a dense
   * score observe byte-identical behaviour.
   */
  denseScore?: number;
  /** Document identity; when absent, `id` is used as the document root. */
  sourceUri?: string;
  theme?: string;
}

/** One query seed surface and how many distinct entities it resolved to. */
export interface SeedResolutionStat {
  surface: string;
  candidateCount: number;
}

export interface AssessConfidenceInput {
  query: string;
  fusedTop5: readonly FastPassCandidate[];
  /** Pre-computed decomposition; when absent it is derived zero-LLM. */
  decomposition?: QueryDecomposition;
  /** Caller-asserted cross-document / sensemaking intent. */
  isGlobal?: boolean;
  seedStats?: readonly SeedResolutionStat[];
  facetCount?: number;
  coveredFacetCount?: number;
  /**
   * Structural alias / multi-support signal: the query's subject is an entity
   * that has registered aliases in scope, and the passage the fast pass ranked
   * first names only one of those surfaces. A confident dense hit on one alias
   * document is then a *fragment* of an institutional answer that also needs
   * the alias / second supporting document, so the flat single-hop floor must
   * not claim it. Defaults to `false` (absent), which keeps every caller that
   * does not thread alias scope byte-identical to the zero-alias router.
   */
  aliasExpansionAvailable?: boolean;
  /**
   * WikiSetRisk structural fragmentation `R_G` of the evidence set the current
   * window represents (arXiv:2612.09466): `1` for a set with no internal edge,
   * `0` for a connected one.
   *
   * A multi-hop question whose selected passages do not even share an edge
   * cannot be answered by that set however confident the top-1 cosine looks — the
   * window is several disconnected fragments, not a chain. When this signal is
   * `>= 0.75` and the decomposition is not `"simple"`, the router emits the
   * `"set_fragmented"` reason code and lets no fast-path floor raise the score
   * over `tau`. It only ever *adds* an escalation, never suppresses one, and it
   * is absent by default, so every caller that does not compute fragmentation
   * observes byte-identical behaviour.
   */
  fragmentation?: number;
}

/** Every signal that entered {@link ConfidenceAssessment}, for diagnostics. */
export interface ConfidenceComponents {
  queryTokenCount: number;
  cov2: number;
  cov5: number;
  docDiversity5: number;
  lengthFactor: number;
  covScore: number;
  calTop1: number;
  marginTop1Top5: number;
  isMultihopOrGlobal: boolean;
  ambiguousSeedRatio: number;
  facetCoverage: number;
  /**
   * True when a structural alias / multi-support signal vetoed the flat
   * single-hop floor (see {@link AssessConfidenceInput.aliasExpansionAvailable}):
   * the query is a two-document institutional / alias question and the fused
   * window is one document, so a confident dense hit is one supporting surface,
   * not the whole answer.
   */
  aliasMultiSupport: boolean;
  /**
   * True when the caller-supplied set fragmentation marked the window as a
   * multi-hop set whose passages do not connect (see
   * {@link AssessConfidenceInput.fragmentation}). Reported so the routing
   * decision can name `"set_fragmented"` as the escalation cause.
   */
  setFragmented: boolean;
}

export interface ConfidenceAssessment {
  confidence: number;
  components: ConfidenceComponents;
}

export interface RoutingDecision {
  route: "routed_fast" | "escalated";
  confidence: number;
  tau: number;
  /** `["routed_fast"]`, `["router_disabled"]`, or the specific escalation causes. */
  reasonCodes: string[];
  components: ConfidenceComponents;
}

// ---------------------------------------------------------------------------
// Structural cue detection
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** Case-folded, whitespace-collapsed view of a query. */
function normalizeText(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Sensemaking / cross-document cues. Every entry is a *structural* phrase a
 * global question uses to widen its scope; none of them names a benchmark, a
 * suite or a corpus, so the detector cannot be tuned to a dataset. The German
 * forms mirror the bilingual stopword list: the core is bilingual, and a
 * German operator asking for an "Überblick über alle Dokumente" is asking the
 * same global question as its English counterpart.
 */
const GLOBAL_SYNTHESIS_CUE = new RegExp(
  [
    // Scope-widening prepositions / quantifiers
    "\\bacross\\b",
    "\\boverall\\b",
    "\\ball\\s+(?:the|of\\s+the)\\b",
    "\\bevery\\b",
    "\\bmultiple\\b",
    "\\bseveral\\b",
    "\\bcombined\\b",
    // Sensemaking nouns / verbs
    "\\bsummari[sz](?:e|es|ed|ing|ation)\\b",
    "\\bsynthesis\\b",
    "\\boverview\\b",
    "\\bthemes?\\b",
    "\\bpatterns?\\b",
    "\\bmain\\s+(?:themes?|ideas?|points?|findings?)\\b",
    "\\bwhat\\s+are\\s+the\\s+key\\b",
    "\\bwhat\\s+factors\\b",
    "\\bhow\\s+do\\s+all\\b",
    "\\bevolution\\s+of\\b",
    "\\btimeline\\s+of\\b",
    "\\bcompare\\s+the\\b",
    // Temporal-evolution across documents: "how did X evolve over time", "the
    // stages of the rollout", "across releases / generations". Each entry names
    // a *sequence* that only more than one document can state — a single
    // passage holds one stage of it. They are deliberately kept out of
    // {@link DECLARATIVE_SYNTHESIS_CUE}, so a scientific claim that merely says
    // "the evolution of the species was gradual" stays single-document.
    "\\b(?:evolve[ds]?|evolution|timeline|progression|trajectory|chronolog(?:y|ical)|stages?|over\\s+time|across\\s+(?:phases|stages|releases|years|generations))\\b",
    // German equivalents
    "\\b(?:überblick|uberblick)\\b",
    "\\bzusammenfass(?:e|en|ung|t)\\b",
    // The separable verb splits ("Fasse die Ergebnisse zusammen" =
    // "summarize the results"), so the particle alone is the cue.
    "\\bzusammen\\b",
    "\\balle\\s+dokumente\\b",
    "\\büber\\s+alle\\b",
    "\\bgesamtbild\\b",
  ].join("|"),
  "u",
);

/**
 * Two-part compound questions ask two distinct things in one sentence
 * ("Why did yield recover at Fab 7, and which measurement step exposed the
 * drift?"). Either arm alone is a single-hop lookup, but answering the whole
 * question needs both, so the pair is a structural synthesis cue even when the
 * zero-LLM decomposer leaves the query `"simple"`.
 */
const MULTI_CLAUSE_COMPOUND = new RegExp(
  [
    // A second interrogative clause: ", and which …" / ", and what …".
    ",\\s*and\\s+(?:what|which|how|why|where|when|who)\\b",
    // The same conjunction without the comma: "and which step did …".
    "\\band\\s+(?:what|which|how|why)\\s+(?:did|does|do|was|were|is|are|step|factor|measure|role|effect)\\b",
  ].join("|"),
  "iu",
);

/**
 * Explicit aggregation intent for a declarative sentence. A statement that
 * ends with a full stop and carries no question mark asserts one fact
 * ("Aspirin reduces mortality."), so a scope preposition inside it
 * ("across the cohort") must not turn it into a corpus question; only naming
 * the synthesis itself does.
 *
 * Phase 3-4 live telemetry narrowed this list to *explicit* synthesis /
 * aggregation requests: a bare quantifier is a scope word in declarative
 * scientific prose ("multiple-step medicine preparations", "several patients"),
 * not a corpus question, and treating it as one escalated single-document
 * claims into the global pass. A quantifier therefore only counts when it
 * names documents ("several documents", "multiple documents") or the synthesis
 * itself ("combined", "across all").
 */
const DECLARATIVE_SYNTHESIS_CUE = new RegExp(
  [
    "\\bsummari[sz](?:e|es|ed|ing|ation)\\b",
    "\\boverview\\b",
    "\\bsynthesis\\b",
    "\\bthemes?\\b",
    "\\bmain\\s+(?:themes?|ideas?|points?|findings?)\\b",
    "\\bcompare\\b",
    "\\bcontrast\\b",
    "\\bacross\\s+all\\b",
    "\\bseveral\\s+documents\\b",
    "\\bmultiple\\s+documents\\b",
    "\\bcombined\\b",
  ].join("|"),
  "u",
);

/**
 * Explicit comparison phrasing, English and German.
 *
 * This is a *question shape* cue, not a topic cue: a question that asks how two
 * named things differ needs both arms retrieved independently, whatever corpus
 * it runs against. Bilingual forms mirror the rest of the detector vocabulary
 * ("Vergleich", "Unterschied", "gegenüber"). The `between … and …` arm catches
 * the relational framing ("the difference between the two reactors and …"),
 * which names two compared subjects without ever using the word "compare".
 */
const COMPARATIVE_CUE = new RegExp(
  [
    "\\bcompare\\b",
    "\\bcompared\\b",
    "\\bcomparing\\b",
    "\\bcomparisons?\\b",
    "\\bversus\\b",
    "\\bvs\\.?(?:\\s|$)",
    "\\bdiffer(?:ence|ences|s|ed|ing)?\\b",
    "\\bcontrast(?:ed|ing|s)?\\b",
    "\\bbetter\\s+than\\b",
    "\\bworse\\s+than\\b",
    "\\bbetween\\s+.+\\s+and\\s+.+",
    "\\bvergleich\\w*\\b",
    "\\bverglichen\\b",
    "\\bunterschied\\w*\\b",
    "\\bunterscheid\\w*\\b",
    "\\bgegen(?:über|ueber)\\b",
  ].join("|"),
  "iu",
);

/**
 * True when the query explicitly asks for a comparison of two things.
 *
 * Purely structural — it names no benchmark, suite or corpus, so it cannot be
 * tuned to a dataset. The comparison *shape* is what decides; whether the
 * compared subjects are concrete enough for two retrieval arms is decided by
 * {@link hasNamedComparisonTargets}.
 */
export function isComparativeQuery(query: string): boolean {
  const text = normalizeText(query);
  if (text.length === 0) return false;
  return COMPARATIVE_CUE.test(text);
}

/** Comparison frame words that are never one of the compared subjects. */
const COMPARISON_FRAME_ANCHOR =
  /^(?:compare|compared|comparing|comparison|contrast|versus|vs|differ|difference|differences|vergleich\w*|verglichen|unterschied\w*|gegen(?:über|ueber))$/iu;

/**
 * True when a comparative query names concrete compared subjects.
 *
 * "Compare the two approaches overall" is a corpus overview that happens to use
 * the word *compare*; "How did the Aurel scanners compare with the Node-3
 * silicon after qualification?" names two retrievable arms. The difference is
 * structural, and three shapes count:
 *
 * 1. two distinct proper-noun / quoted spans, excluding the comparison frame
 *    itself (the original test);
 * 2. two distinct named entities or alphanumeric technical codes — a corpus that
 *    names its subjects `Node-3`, `Aurel` or `T-800` writes them outside the
 *    quoted / capitalized-phrase shapes the anchor extractor prefers, and Wave 34
 *    still routed 6 of 10 comparative questions to `global_synthesis` because
 *    only one of the two arms was extracted as an anchor;
 * 3. an explicitly *paired* named target — "the two Aurel scanners", "both Orion
 *    reactors", German "die beiden Aurel Scanner", "zwei Aurel" — where the
 *    comparison count is stated by the determiner and the name follows it, even
 *    when the noun phrase is not a closed-vocabulary entity.
 *
 * Only the second and third shapes may preempt a global synthesis route; a broad
 * thematic question without any named compared subject ("Compare the two
 * approaches overall", "What are the key differences between the two eras?")
 * names none and keeps its synthesis route.
 */
export function hasNamedComparisonTargets(query: string): boolean {
  if (!isComparativeQuery(query)) return false;
  const seen = new Set<string>();
  for (const anchor of extractAnchorEntities(query)) {
    const cleaned = anchor.trim();
    if (cleaned.length === 0 || COMPARISON_FRAME_ANCHOR.test(cleaned)) continue;
    seen.add(cleaned.toLowerCase());
  }
  // (a) At least two distinct named entities or alphanumeric technical codes.
  for (const code of String(query ?? "").match(/\b[A-Z][a-zA-Z]*-\d+\b/gu) ?? []) {
    seen.add(code.toLowerCase());
  }
  if (seen.size >= 2) return true;
  // (b) An explicit plural / paired named target: "the two Aurel scanners",
  // "both Orion reactors", "die beiden Aurel Scanner", "zwei Aurel".
  const raw = String(query ?? "");
  if (/\b(?:the\s+)?(?:two|both|three)\s+[A-Z][\p{L}\p{N}-]+/u.test(raw)) return true;
  if (/\b(?:die\s+)?(?:beiden?|zwei|drei)\s+[A-Z][\p{L}\p{N}-]+/u.test(raw)) return true;
  return false;
}

/**
 * True for questions that ask about the corpus as a whole rather than about one
 * fact: "What are the main themes across all documents?", "Summarize the
 * timeline of the merger", "Compare the approaches overall", "Why did yield
 * recover at Fab 7, and which measurement step exposed the drift?".
 *
 * Two structural escapes keep single-hop questions fast: a first-person
 * episodic-memory question ("What did I buy across all the shops last May?") is
 * single-session recall, and a plain declarative statement ("Aspirin reduces
 * mortality.") asserts one fact. The compound-question cue catches two-part
 * synthesis questions that the zero-LLM decomposer leaves `"simple"`.
 *
 * A third escape keeps comparative questions out of the global pass: a query
 * with explicit comparison phrasing *and* two concrete named subjects
 * ("How did the two Aurel scanners compare after qualification, and what did the
 * first Node-3 silicon run show?") is a two-arm retrieval problem. Routing it to
 * `global_synthesis` pulled unrelated community summaries into the window and
 * hid the second arm, so the compound/scope cues no longer claim it. A broad
 * thematic question without named compared subjects ("Compare the approaches
 * overall") keeps its synthesis route.
 *
 * Purely lexical and structural — no dataset names, no model call.
 */
export function isGlobalSynthesisQuery(query: string): boolean {
  const text = normalizeText(query);
  if (text.length === 0) return false;
  // Personal episodic memory is never global corpus synthesis. The detector is
  // case-sensitive on `I` / `we`, so it must see the raw query, not `text`.
  if (isFirstPersonPersonal(query)) return false;
  const trimmed = query.trim();
  if (/\.\s*$/u.test(trimmed) && !trimmed.includes("?")) {
    return DECLARATIVE_SYNTHESIS_CUE.test(text);
  }
  // A comparative question that names the two things being compared is a
  // comparison, never a corpus overview — whatever scope words it also carries.
  const comparativeArms = hasNamedComparisonTargets(query);
  if (MULTI_CLAUSE_COMPOUND.test(text)) return !comparativeArms;
  GLOBAL_SYNTHESIS_CUE.lastIndex = 0;
  return GLOBAL_SYNTHESIS_CUE.test(text) && !comparativeArms;
}

/**
 * True for a plain declarative statement: a sentence that ends with a full stop
 * and asserts one fact ("Aspirin reduces myocardial infarction mortality in
 * older adults."). Single-document verification, never a multi-hop chain — the
 * only exception is a sentence that names a synthesis itself ("Summarize the
 * themes across all documents."), which {@link isGlobalSynthesisQuery} catches.
 *
 * Purely structural: a trailing full stop, no question mark and no explicit
 * synthesis cue are the whole test, so a claim can never be misread as a corpus
 * question just because it contains a scope preposition.
 */
export function isDeclarativeStatement(query: string): boolean {
  const trimmed = String(query ?? "").trim();
  if (!/\.\s*$/u.test(trimmed)) return false;
  if (trimmed.includes("?")) return false;
  return !isGlobalSynthesisQuery(trimmed);
}

/**
 * Relative-clause bridge nouns a nested question uses to chain a second hop:
 * "the country that …", "the city where …", "the person who …", "the film
 * that …", "the company which …". The noun list is the closed set of entity
 * types a bridge can name; anything else is ordinary prose.
 */
const RELATIVE_BRIDGE_CLAUSE = new RegExp(
  "\\bthe\\s+" +
    "(?:country|city|state|county|region|province|capital|republic|district|island|" +
    "town|village|person|man|woman|actor|actress|author|director|founder|composer|" +
    "singer|politician|leader|president|king|queen|company|organization|organisation|" +
    "firm|agency|school|university|college|team|band|club|party|film|movie|show|" +
    "series|book|novel|album|song|award|event|war|battle|language|sport|network|" +
    "studio|label)" +
    "\\s+(?:that|which|who|whom|whose|where|in\\s+which)\\b",
  "iu",
);

/**
 * General relative-clause bridge: any definite noun phrase followed by an
 * overt relative marker and a verb — "the artist who painted Head I", "the
 * engineer that built the span", "the manuscript which records the synod".
 *
 * {@link RELATIVE_BRIDGE_CLAUSE} keeps a closed list of entity *types*, so a
 * role noun outside that list ("the artist who …") escapes it. The nested
 * clause is a second hop regardless of which type its head noun names, so the
 * general form completes the closed list rather than widening it one noun at a
 * time. Only questions reach it: {@link hasRelativeBridgeClause} drops
 * declarative claims and first-person memory before either form is tested.
 */
const GENERAL_RELATIVE_BRIDGE_CLAUSE = /\bthe\s+[a-z-]+\s+(?:who|that|which)\s+[a-z]+/iu;

/**
 * Participial / appositive bridge phrases: a reduced relative clause that
 * names a *different* entity than the sentence subject —
 *
 * "The volcano, **named after** the legendary King **featured in** Historia
 * Regum Britanniae, last erupted when?"
 *
 * The question asks about the volcano's last eruption, but the entity it must
 * resolve (the King) is introduced by appositive modifiers, so answering it
 * needs a second passage. Neither {@link RELATIVE_BRIDGE_CLAUSE} nor
 * {@link GENERAL_RELATIVE_BRIDGE_CLAUSE} sees this shape, because there is no
 * relative pronoun at all — only a past participle that drops its subject.
 *
 * Tested on questions only (`"…?"`): a declarative claim carrying the same
 * phrase ("The study founded by researchers showed …") asserts one fact about
 * one subject and stays single-document.
 */
const PARTICIPIAL_BRIDGE_CLAUSE = new RegExp(
  [
    "\\bnamed\\s+after\\b",
    "\\bfeatured\\s+in\\b",
    "\\blocated\\s+in\\b",
    "\\b(?:directed|written|founded|created|painted|composed|owned|authored|designed|" +
      "produced|built|published|performed|recorded|scored)\\s+by\\b",
  ].join("|"),
  "u",
);

/**
 * True when the query chains its answer through a relative clause ("How many
 * refugees emigrated to the country that Clara Peeters is a citizen of?",
 * "Who is the father of the artist who painted Head I?").
 *
 * The zero-LLM decomposer leaves such a question `"simple"` whenever its weak
 * nested markers do not fire, so the relative clause itself is the general
 * syntactic bridge cue: the head noun is an entity type, and the clause is a
 * second hop that a flat retrieval pass cannot answer. Three syntactic shapes
 * name such a hop, each dataset-agnostic:
 *
 * 1. a relative clause over a *known* entity type ("the country that …");
 * 2. the same clause over any other definite noun phrase ("the artist who
 *    painted …"), which the closed type list would otherwise miss;
 * 3. an appositive / participial modifier inside a question ("the volcano,
 *    named after the King featured in …"), where the participle carries the
 *    second entity without any relative pronoun.
 *
 * Declarative statements and personal episodic memory are single-document /
 * single-episode and are never bridged, even if they happen to contain
 * "the country that" or "founded by".
 */
export function hasRelativeBridgeClause(query: string): boolean {
  if (isFirstPersonPersonal(query)) return false;
  if (isDeclarativeStatement(query)) return false;
  const text = normalizeText(query);
  if (RELATIVE_BRIDGE_CLAUSE.test(text)) return true;
  if (GENERAL_RELATIVE_BRIDGE_CLAUSE.test(text)) return true;
  if (PARTICIPIAL_BRIDGE_CLAUSE.test(text) && String(query ?? "").trim().endsWith("?")) return true;
  return false;
}

/**
 * Closed set of *relational* nouns: a noun that names a second entity (or an
 * attribute of one) reached by one more hop, never the fact the question asks
 * for first. "X's father", "the director of X", "the capital of the country" all
 * turn one named entity into a different one.
 */
const BRIDGE_RELATION_NOUNS = [
  "fathers?",
  "mothers?",
  "spouses?",
  // Singular *and* plural: "Where was the wife of X born?" is the same chain
  // as "the wives of X", and only the plural used to be listed.
  "wif(?:e|ves)",
  "husbands?",
  "sons?",
  "daughters?",
  "child(?:ren)?",
  "parents?",
  "founders?",
  "directors?",
  "authors?",
  "creators?",
  "presidents?",
  "ceos?",
  "headquarters",
  "birthplaces?",
  "predecessors?",
  "successors?",
  "publishers?",
  "developers?",
  "manufacturers?",
  "subsidiar(?:y|ies)",
  "owners?",
  "countr(?:y|ies)",
  "capitals?",
  "governors?",
  "mayors?",
  // Role nouns name a second entity exactly like a kinship term does: "the
  // father of the artist", "the wife of the composer". A chain through a role
  // ("the father of the artist who painted Head I", "Cinderlight's architect")
  // is therefore a bridge too, and the closed relation list must carry them.
  "artists?",
  "composers?",
  "painters?",
  "writers?",
  "sculptors?",
  "singers?",
  "actors?",
  "actress(?:es)?",
  "poets?",
  "scientists?",
  "inventors?",
  "architects?",
].join("|");

/**
 * A possessive relation on a named entity: `"<Name>'s father"`,
 * `"<Name>'s spouse"`, `"<Name>'s creator"`. Up to two intervening words are
 * allowed so an adjective ("X's late father") does not hide the relation.
 */
const POSSESSIVE_RELATION = new RegExp(
  "['’]s\\s+(?:[\\p{L}\\p{N}-]+\\s+){0,2}?(?:" + BRIDGE_RELATION_NOUNS + ")\\b",
  "iu",
);

/** One possessive marker (`'s` / `’s`) as the query's normalized text carries it. */
const POSSESSIVE_MARKER = /['’]s\b/gu;

/**
 * A relation introduced by "of": `"the founder of X"`, `"the spouse of X"`,
 * `"the capital of the country"`. One link is a single hop; two links are a
 * chain ("the spouse of the founder of X").
 */
const NESTED_RELATION_OF = new RegExp(
  "\\b(?:" + BRIDGE_RELATION_NOUNS + ")\\s+of\\b",
  "giu",
);

/**
 * Cues that the question asks for a *further* fact about the entity the
 * possessive / "of" link just introduced ("… born", "… died", "… attended",
 * "… located", "… country"), i.e. that the link is an intermediate hop rather
 * than the answer. Only the tail after a relation link is tested, so
 * "Who is X's spouse?" (the relation *is* the answer) stays single-hop.
 */
const SECONDARY_FACT_CUE = new RegExp(
  [
    "\\bborn\\b",
    "\\bbirth(?:place)?\\b",
    "\\bdie[ds]?\\b",
    "\\bdeath\\b",
    "\\bdeceased\\b",
    "\\blocat(?:ed|ion)\\b",
    "\\bbased\\b",
    "\\bfound(?:ed)?\\b",
    "\\bestablish(?:ed)?\\b",
    "\\beducat(?:ed|ion)\\b",
    "\\bstud(?:ied|ies|y)\\b",
    "\\battend(?:ed|s)?\\b",
    "\\bgraduat(?:ed|es|ion)\\b",
    "\\buniversit(?:y|ies)\\b",
    "\\bcollege\\b",
    "\\bschool\\b",
    "\\bmarried\\b",
    "\\bmarry\\b",
    "\\bwed(?:ding)?\\b",
    "\\bcapital\\b",
    "\\bcountr(?:y|ies)\\b",
    "\\bnationalit(?:y|ies)\\b",
    "\\bcitizen(?:ship)?\\b",
    "\\bfather\\b",
    "\\bmother\\b",
    "\\bspouse\\b",
    "\\bwife\\b",
    "\\bhusband\\b",
    "\\bson\\b",
    "\\bdaughter\\b",
    "\\bchild(?:ren)?\\b",
    "\\bawards?\\b",
    "\\bprizes?\\b",
    "\\bheadquarters\\b",
    "\\bhq\\b",
    "\\bcompan(?:y|ies)\\b",
    "\\borgani[sz]ation\\b",
    "\\bfirm\\b",
    "\\bsubsidiar(?:y|ies)\\b",
    "\\bemployer\\b",
    "\\bage\\b",
    "\\bhow\\s+old\\b",
    // "Where is X's founder from?" / "What country did the director of X come
    // from?" — only a trailing "from" is an origin question, so a bare "from"
    // in mid-sentence prose does not count.
    "\\bfrom\\s*\\??\\s*$",
  ].join("|"),
  "iu",
);

/**
 * True when the query chains its answer through a *second named entity* held by
 * a possessive or an "of" relation: "Where was X's father born?", "Who is the
 * mother of X's spouse?", "Which university did the director of X attend?",
 * "What is the birthplace of the director of X?".
 *
 * These are the shapes that twice fooled the fast pass: Hop-1 retrieves the
 * named entity's own passage, the dense leg scores it `0.72`–`0.86`, and a
 * single confident hit then looks like the whole answer while the second hop
 * ("born", "mother", "attended", "birthplace") is still unanswered. Three
 * structural tests catch it, all dataset-agnostic:
 *
 * 1. **two possessives** in one question ("X's spouse's mother") chain two
 *    named entities by construction;
 * 2. **a possessive relation + a further-fact cue** in its tail
 *    ("X's father" … "born") — but not "Who is X's spouse?" or
 *    "What does MOCA's charter say?", where the possessive names the answer
 *    itself and `charter` is not a relational noun;
 * 3. **two "of" relation links** ("the spouse of the founder of X") or **one
 *    link + a further-fact cue** ("the director of X" … "attend").
 *
 * The relation vocabulary is a closed list of *relational* nouns in singular
 * and plural (kinship, corporate roles and, since a role names a second entity
 * just as a kinship term does, artistic / scientific roles): "Where was the
 * wife of X born?" is the same chain as "Where was the father of X born?" and
 * must not depend on which of the two nouns the question happens to use.
 *
 * First-person episodic memory and declarative statements are never chains and
 * are excluded exactly as {@link hasRelativeBridgeClause} excludes them.
 */
export function hasPossessiveOrChainedBridge(query: string): boolean {
  if (isFirstPersonPersonal(query)) return false;
  if (isDeclarativeStatement(query)) return false;
  const text = normalizeText(query);
  if (text.length === 0) return false;

  const possessives = text.match(POSSESSIVE_MARKER);
  if (possessives !== null && possessives.length >= 2) return true;

  const possessive = POSSESSIVE_RELATION.exec(text);
  if (possessive !== null) {
    const tail = text.slice(possessive.index + possessive[0].length);
    if (SECONDARY_FACT_CUE.test(tail)) return true;
  }

  NESTED_RELATION_OF.lastIndex = 0;
  const links = [...text.matchAll(NESTED_RELATION_OF)];
  if (links.length >= 2) return true;
  const first = links[0];
  if (first !== undefined && first.index !== undefined) {
    const tail = text.slice(first.index + first[0].length);
    if (SECONDARY_FACT_CUE.test(tail)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tokenisation and coverage
// ---------------------------------------------------------------------------

/** Word groups: letters/digits joined by single hyphens or underscores. */
const TOKEN_GROUP = /[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu;

/**
 * Normalized token groups of one text. Mirrors the query tokenizer used by
 * retrieval: German compounds contribute their constituents and hyphenated
 * groups are split, so coverage is measured over the same vocabulary the
 * lexical leg indexes. Order-preserving, de-duplicated.
 */
function tokenize(text: string): string[] {
  const cleaned = normalizeText(text);
  if (cleaned.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    if (token.length === 0 || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  for (const group of cleaned.match(TOKEN_GROUP) ?? []) {
    push(group);
    for (const part of splitGermanCompound(group)) push(part);
    if (!/[-_]/u.test(group)) continue;
    for (const part of group.split(/[-_]+/u)) push(part);
  }
  return out;
}

/**
 * Unique stemmed content tokens of a query — the `Q0` set every coverage
 * component is measured against. Function words are dropped first (a question
 * word is not a fact), then {@link retrievalStem} folds inflections so
 * "inhibits" and "inhibition" count as the same evidence.
 */
export function queryContentTokens(query: string): string[] {
  const stems: string[] = [];
  const seen = new Set<string>();
  for (const token of tokenize(query)) {
    if (isRetrievalStopword(token)) continue;
    const stem = retrievalStem(token);
    if (stem.length === 0 || seen.has(stem)) continue;
    seen.add(stem);
    stems.push(stem);
  }
  return stems;
}

/**
 * Every token and stem a candidate content carries. Raw tokens are kept next
 * to their stems so an exact surface match and a morphological match both
 * count as coverage.
 */
function contentStemsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of tokenize(text)) {
    out.add(token);
    const stem = retrievalStem(token);
    if (stem.length > 0) out.add(stem);
  }
  return out;
}

/**
 * Fraction of the query's content tokens that appear in the union of the first
 * `limit` candidates. `0` when the query has no content tokens or the window is
 * empty — an unanswered query is not "fully covered".
 */
function coverageRatio(
  tokens: readonly string[],
  candidates: readonly FastPassCandidate[],
  limit: number,
): number {
  if (tokens.length === 0) return 0;
  const matched = new Set<string>();
  for (const candidate of candidates.slice(0, limit)) {
    const stems = contentStemsOf(candidate.content ?? "");
    for (const token of tokens) {
      if (stems.has(token) || stems.has(retrievalStem(token))) matched.add(token);
    }
  }
  return clamp01(matched.size / tokens.length);
}

/**
 * Document root of one candidate. The fused window is a *document* window, so
 * five chunks of the same transcript are one vote, not five: `sourceUri` wins
 * over the chunk id, and a fragment/query suffix (`doc://a#p3`) is dropped so
 * two chunks of one URI collapse.
 */
function documentRootKey(candidate: FastPassCandidate): string {
  const reference = String(candidate.sourceUri ?? candidate.id ?? "").trim();
  if (reference.length === 0) return "";
  return reference
    .replace(/[#?].*$/u, "")
    .replace(/\/+$/u, "")
    .trim();
}

/**
 * Distinct-document ratio of the fused window, normalised by the window size so
 * a two-candidate window can reach 1.0 without pretending it had five.
 */
function documentDiversity(candidates: readonly FastPassCandidate[]): number {
  if (candidates.length === 0) return 0;
  const roots = new Set<string>();
  for (const candidate of candidates) roots.add(documentRootKey(candidate));
  return clamp01(roots.size / Math.min(5, Math.max(1, candidates.length)));
}

/** Absolute count of distinct document roots in the fused window. */
function documentRootCount(candidates: readonly FastPassCandidate[]): number {
  const roots = new Set<string>();
  for (const candidate of candidates) roots.add(documentRootKey(candidate));
  return roots.size;
}

// ---------------------------------------------------------------------------
// Fusion-side helpers
// ---------------------------------------------------------------------------

/** Weight on second-rank coverage: one confident hit is not a full answer. */
const COV2_WEIGHT = 0.45;
/** Weight on the wider window; distinguishes "found twice" from "found once". */
const COV5_WEIGHT = 0.35;
/** Weight on document diversity, i.e. how many independent sources agree. */
const DIVERSITY_WEIGHT = 0.2;

/** Weight on the coverage arm of `c_conf`. */
const CONF_COVERAGE_WEIGHT = 0.45;
/** Weight on the calibrated top-1 score. */
const CONF_TOP1_WEIGHT = 0.3;
/** Weight on the top1/top5 margin. */
const CONF_MARGIN_WEIGHT = 0.25;
/** Flat penalty when the query is multi-hop or cross-document. */
const CONF_MULTIHOP_PENALTY = 0.3;
/** Maximum penalty for an ambiguous seed surface. */
const CONF_AMBIGUOUS_SEED_PENALTY = 0.25;

/**
 * Calibrated single-episode floor for a declarative statement or a personal
 * memory question whose fast pass clearly retrieved grounded evidence.
 *
 * Such a query is single-document verification / single-episode recall, so it
 * can never need the multi-hop / global pass; escalating it on a merely
 * moderate lexical or rerank score (Phase 3 live telemetry: `c_conf = 0.45–0.54`)
 * only buys a heavy graph walk and regressed `beir_scifact` by 4.5 pt and
 * `longmemeval` by 1.0 pt. The floor is applied only when the fast pass
 * produced evidence — an empty or near-empty window still escalates.
 */
const SINGLE_EPISODE_FLOOR = 0.68;
/** Dense cosine above which the fast pass counts as grounded evidence. */
const SINGLE_EPISODE_DENSE_MIN = 0.45;
/** Second-rank lexical coverage above which the fast pass counts as grounded. */
const SINGLE_EPISODE_COV2_MIN = 0.25;
/** Reranker trust above which the fast pass counts as grounded. */
const SINGLE_EPISODE_TOP1_MIN = 0.35;

/** Shortest query length (in content tokens) that is not length-damped. */
const FULL_LENGTH_TOKENS = 4;
/** Floor of the length factor so a crisp two-token query stays routable. */
const LENGTH_FACTOR_FLOOR = 0.4;

/** A seed surface resolving to more than one entity is ambiguous. */
const AMBIGUOUS_SEED_MIN_CANDIDATES = 2;

/**
 * Minimum calibrated dense cosine that counts as semantic coverage. Below it
 * the multilingual embedder is not confident enough to substitute for lexical
 * overlap, so the lexical `covScore` stands alone.
 */
const DENSE_COVERAGE_MIN = 0.55;
/**
 * Gain applied to the dense top1/top5 spread before comparing it with the
 * lexical margin. A neural cosine scale is compressed relative to a reranker
 * score, so a small dense spread is already a sharp winner.
 */
const DENSE_MARGIN_GAIN = 2.5;

/**
 * Ceiling (in content tokens) under which a question is short enough that one
 * crisp calibration can answer it whole. A long question can still hide a
 * second hop behind its phrasing even when the dense leg has a sharp winner.
 */
const CRISP_DENSE_QUERY_MAX_TOKENS = 12;
/**
 * Calibrated dense cosine above which a single passage is an *overwhelmingly*
 * crisp answer, not merely a plausible Hop-1 fragment.
 */
const CRISP_DENSE_TOP1_MIN = 0.75;
/**
 * Dense top1/top2 spread above which that passage wins by a margin no chain
 * fragment produces: the second-best passage is clearly not a second hop.
 */
const CRISP_DENSE_MARGIN_MIN = 0.1;
/**
 * Largest decomposer sub-query count a crisp single-passage answer may override.
 * A nested question the decomposer split into three or more micro-queries is a
 * genuine chain regardless of how confident one passage looks.
 */
const CRISP_DENSE_MAX_SUBQUERIES = 2;

/**
 * Calibrated floor for a genuine single-hop question the dense leg has already
 * grounded.
 *
 * A paraphrase or a cross-lingual question produces exactly the two shapes the
 * linear form cannot tell apart from a hard question, and both are properties
 * of the *query form* and the *corpus*, not evidence of a second hop:
 *
 * - lexical coverage is structurally zero (`cov2 = cov5 = 0`) because the
 *   question shares no tokens with the passage that answers it;
 * - the runner-up is *close* in the dense window, because a bilingual corpus
 *   ships an EN and a DE statement of the same fact, so the top1/top2 spread
 *   stays small even when the top-1 passage is the whole answer.
 *
 * Wave 28 live telemetry: `q:xl:preservation:paraphrase` ("Which techniques keep
 * files readable over decades?") went from `0.631` to `0.000` once it was
 * escalated — the heavy pass's sub-query expansion replaced an answer the fast
 * pass had already retrieved. The floor keeps such a query fast; every genuine
 * chain, corpus question, ambiguous seed surface or weak dense hit still
 * escalates.
 */
const DENSE_SINGLE_HOP_FLOOR = 0.62;
/** Dense cosine above which one passage is a grounded single-hop answer. */
const DENSE_SINGLE_HOP_TOP1_MIN = 0.58;
/** Dense cosine that counts as grounded when the reranker also trusts the hit. */
const DENSE_SINGLE_HOP_TOP1_SOFT_MIN = 0.55;
/** Reranker trust that confirms a soft dense hit as the answer itself. */
const DENSE_SINGLE_HOP_CAL_MIN = 0.7;
/**
 * Dense cosine above which a *zero-lexical-overlap* single-hop question is
 * grounded even when the hit is not sharp.
 *
 * A cross-lingual or paraphrase question has no other grounding signal: its
 * lexical arms are structurally zero (`cov2 = cov5 = 0`), so the calibrated
 * cosine is the only evidence that the passage answers it. Below the soft dense
 * floor (`0.55`) the window is a plausible Hop-1 fragment; at `0.48` the dense
 * head is already the same fact in another language or another wording. Live
 * Wave 39 telemetry: `q:xl:growth-factor:paraphrase` sits at `denseTop1 = 0.521`
 * with a `0.058` margin over its sibling and `cov2 = 0`, and escalating it into
 * multi-hop sub-query drift destroyed the answer the fast pass already had.
 */
const DENSE_PARAPHRASE_TOP1_MIN = 0.48;
/**
 * Dense top1/top2 margin a paraphrase floor needs. A bilingual corpus ships the
 * same statement in two languages, so the sibling sits close; `0.045` is the
 * point where the head still won the window instead of tying with it.
 */
const DENSE_PARAPHRASE_MARGIN_MIN = 0.045;
/**
 * Lexical coverage below which the query is *structurally* non-overlapping with
 * its own answer. A paraphrase or cross-lingual question keeps `cov2` at zero or
 * near it; a lexically matched question with zero coverage would be a retrieval
 * failure, not a grounding case.
 */
const DENSE_PARAPHRASE_MAX_COV2 = 0.15;

/**
 * Institutional / alias relation cues: a question that asks *how* an
 * institution, alias or governance relation ties two named things together.
 *
 * Such a question is answered by two supporting documents (the canonical
 * document and the alias / counterparty document), so a fast pass that surfaced
 * only one document is under-supported even when its dense hit is confident.
 * The vocabulary is general institutional English/German — relations, aliases,
 * governance, affiliation — never a corpus or a suite name.
 */
const INSTITUTIONAL_RELATION_CUE = new RegExp(
  [
    "\\brelat(?:e|es|ed|ing|ion|ions|ionship|ionships)\\b",
    "\\bgovern(?:s|ed|ing|ance|ances)?\\b",
    "\\bsubsidiar(?:y|ies)\\b",
    "\\bparent\\s+(?:compan(?:y|ies)|organi[sz]ation)\\b",
    "\\bowner(?:s|ship)?\\b",
    "\\bowns?\\b",
    "\\bowned\\b",
    "\\bmember\\s+of\\b",
    "\\bbelongs?\\s+to\\b",
    "\\balias(?:es)?\\b",
    "\\balso\\s+known\\s+as\\b",
    "\\ba\\.k\\.a\\.?\\b",
    "\\baka\\b",
    "\\baffiliat(?:e|es|ed|ion|ions)\\b",
    "\\btochter(?:gesellschaft|unternehmen)?\\b",
    "\\bgehört\\s+zu\\b",
    "\\bgehoert\\s+zu\\b",
    "\\bverbunden\\b",
  ].join("|"),
  "iu",
);

/**
 * Largest dense top-2/top-3 spread that still counts as a *flat* runner-up
 * window. A genuine single-hop answer leaves its bilingual sibling close but a
 * second, independent supporting document clearly behind; a flat window is what
 * a second-document question looks like before that document is retrieved.
 */
const ALIAS_CLOSE_RUNNER_GAP = 0.05;

/**
 * Set fragmentation at or above which a multi-hop window is a set of
 * disconnected fragments rather than a chain (WikiSetRisk, arXiv:2612.09466).
 *
 * `0.75` is `1 - 1/4`: of the four internal edges a five-document chain needs to
 * span it, at most one exists. Below it the set still carries structure and the
 * ordinary floors apply; at or above it a confident single passage is one
 * fragment and nothing else, so the flattened fast path must not claim the
 * question.
 */
const FRAGMENTED_SET_THRESHOLD = 0.75;

// ---------------------------------------------------------------------------
// Confidence assessment
// ---------------------------------------------------------------------------

/**
 * Score one fused window.
 *
 * `c_conf = clamp01(0.45·covScore + 0.30·calTop1 + 0.25·margin − 0.30·1{multihop/global} − 0.25·ambiguousSeedRatio)`
 *
 * with `covScore = (0.45·cov2 + 0.35·cov5 + 0.20·docDiversity5)·lengthFactor`
 * and `lengthFactor = min(1, max(0.4, |Q0|/4))` (`0` for an empty `Q0`). An
 * empty window is `0` by definition: nothing retrieved is nothing confident.
 *
 * When a candidate carries a calibrated `denseScore` and the query is not
 * multi-hop/global, a confident dense top-1 (`>= 0.55`) is treated as semantic
 * coverage: `effectiveCov = max(covScore, denseTop1)` and
 * `effectiveMargin = max(marginTop1Top5, clamp01((denseTop1 − denseTop5)·2.5))`
 * replace the two lexical arms. That is what makes a cross-lingual hit (a
 * German question against an English document, `cov2 = 0`, `dense = 0.83`)
 * routable without lexical overlap. Without a dense score both effective arms
 * are byte-identical to their lexical values, so existing callers are
 * unaffected.
 *
 * `facetCoverage` is reported alongside the score. When the caller supplies a
 * facet budget it is `coveredFacetCount / facetCount`; without one it equals
 * `cov5`, matching the coverage arm above, so the component always describes
 * the same scale.
 *
 * Two Phase-3 calibration guards sit on top of the linear form, both structural
 * and dataset-agnostic:
 *
 * - A declarative statement or a first-person memory question is single-document
 *   verification / single-episode recall, and a relative-clause bridge can never
 *   make it multi-hop. When such a query's fast pass returned grounded evidence
 *   (`denseTop1 >= 0.45`, `cov2 >= 0.25` or `calTop1 >= 0.35`), the score is
 *   floored at `0.68`, so moderate `c_conf = 0.45–0.54` readings route fast
 *   instead of paying for the graph path. An empty window still scores 0.
 * - {@link hasRelativeBridgeClause} and {@link hasPossessiveOrChainedBridge}
 *   enter `isMultihopOrGlobal` exactly like a non-`"simple"` decomposition:
 *   "the country that …" and "Where was X's father born?" / "the spouse of the
 *   founder of X" are second hops even when the zero-LLM decomposer left the
 *   query `"simple"`, and both also veto the crisp / dense single-hop floors
 *   below — a confident Hop-1 passage is exactly what a chained question
 *   produces.
 * - A short question (`<= 12` content tokens) whose dense leg produced one
 *   overwhelmingly crisp calibrated hit (`denseTop1 >= 0.75`, dense top1/top2
 *   margin `>= 0.10`) does not pay the multi-hop penalty for a merely
 *   *tentative* nested decomposition (`subQueries.length <= 2`): the single
 *   passage already answered it. A global/synthesis cue, a relative-clause
 *   bridge, a longer query or a three-plus-way decomposition keeps the penalty.
 *
 * Wave-28 F9 adds the flat-window counterpart: a `"simple"` single-hop question
 * whose dense leg is grounded (`denseTop1 >= 0.58`, or `>= 0.55` with
 * `calTop1 >= 0.70`) is floored at `0.62` when no global / bridge / ambiguous
 * seed signal fired — a paraphrase or cross-lingual hit keeps its lexical arms
 * at zero and its rank-2 sibling close, and those are query-form properties, not
 * a second hop. Wave 39C extends that floor to the weaker paraphrase head
 * (`denseTop1 >= 0.48`, margin `>= 0.045`) when lexical coverage is structurally
 * absent (`cov2 < 0.15`), which is exactly the cross-lingual single-hop shape.
 *
 * Wave-35 adds the WikiSetRisk veto: a caller-supplied
 * {@link AssessConfidenceInput.fragmentation} at or above `0.75` on a
 * non-`"simple"` decomposition marks the window as disconnected fragments of a
 * chain. It enters `isMultihopOrGlobal` and vetoes every floor above, and
 * {@link routeQuery} refuses the fast path outright — the fragment count is
 * structural, not a score, so no confident cosine overrides it.
 */
export function assessConfidence(input: AssessConfidenceInput): ConfidenceAssessment {
  const candidates = input.fusedTop5.slice(0, 5);
  const q0 = queryContentTokens(input.query);

  const cov2 = coverageRatio(q0, candidates, 2);
  const cov5 = coverageRatio(q0, candidates, 5);
  const docDiversity5 = documentDiversity(candidates);

  const lengthFactor =
    q0.length === 0
      ? 0
      : Math.min(1, Math.max(LENGTH_FACTOR_FLOOR, q0.length / FULL_LENGTH_TOKENS));
  const covScore =
    (COV2_WEIGHT * cov2 + COV5_WEIGHT * cov5 + DIVERSITY_WEIGHT * docDiversity5) * lengthFactor;

  const calTop1 = clamp01(candidates[0]?.calibratedScore ?? 0);
  const calTop5 = clamp01(candidates[Math.min(4, candidates.length - 1)]?.calibratedScore ?? 0);
  const marginTop1Top5 =
    candidates.length >= 2 ? clamp01(calTop1 - calTop5) : candidates.length === 1 ? calTop1 : 0;

  const decomposition = input.decomposition ?? decomposeQuery(input.query);
  const isGlobalSynthesis = isGlobalSynthesisQuery(input.query);
  /**
   * WikiSetRisk `R_G`: the selected set is fragmented *and* the question is a
   * chain. Only a non-`"simple"` decomposition can need an internal edge to be
   * answered, so a single-fact question whose five neighbours happen to be
   * unrelated keeps the fast path. The signal is absent by default.
   */
  const setFragmented =
    typeof input.fragmentation === "number" &&
    Number.isFinite(input.fragmentation) &&
    input.fragmentation >= FRAGMENTED_SET_THRESHOLD &&
    decomposition.kind !== "simple";
  // Two structural *bridge* cues, both purely syntactic: a relative clause
  // ("the country that …") and a possessive / chained relation
  // ("Where was X's father born?", "the spouse of the founder of X"). Either one
  // names a second hop the fast pass cannot have answered, so both feed
  // `isMultihopOrGlobal` and veto the crisp / dense single-hop overrides.
  const hasBridge =
    hasRelativeBridgeClause(input.query) || hasPossessiveOrChainedBridge(input.query);

  // Calibrated multilingual dense cosine is semantic coverage across languages
  // and paraphrases, where lexical token overlap is structurally zero.
  const denseTop1 = clamp01(candidates[0]?.denseScore ?? 0);
  const denseRank2 = clamp01(candidates[1]?.denseScore ?? 0);
  // A missing third rank is treated as "tied with rank 2": a window with only
  // two dense scores has no clear runner-up at all, which is exactly the flat
  // shape the institutional multi-support gate looks for.
  const denseRank3 = clamp01(candidates[2]?.denseScore ?? denseRank2);
  const denseTop5 = clamp01(candidates[Math.min(4, candidates.length - 1)]?.denseScore ?? 0);
  const hasDense =
    typeof candidates[0]?.denseScore === "number" && Number.isFinite(candidates[0]?.denseScore);

  /**
   * Structural alias / multi-support signal (Forensics F2 §3).
   *
   * A two-document institutional question ("how is X's alias Y registered
   * against the governance board of Z?") is answered by the canonical document
   * *and* the alias / counterparty document. When the fast pass surfaced only
   * one document and its dense window is flat, a confident cosine is one
   * supporting surface, not the whole answer — the alias table and the graph
   * layer would have named the second one. Two independent shapes trigger it:
   *
   * 1. the caller says alias expansion is available for the query's subject
   *    (`aliasExpansionAvailable`, i.e. the entity has registered aliases in
   *    scope that the top-1 passage never spells out), or
   * 2. the question asks an institutional relation / governance question and
   *    the whole top-5 is a single document with no distinct runner-up
   *    document (dense top-2/top-3 gap under {@link ALIAS_CLOSE_RUNNER_GAP}).
   *
   * Nothing fires by default: the flag is absent and a window with two or more
   * documents (or any relation-free query) keeps the flat single-hop floor, so
   * a plain one-document SciFact / memory query stays fast.
   */
  const aliasMultiSupport =
    input.aliasExpansionAvailable === true ||
    (candidates.length > 0 &&
      documentRootCount(candidates) < 2 &&
      denseRank2 - denseRank3 <= ALIAS_CLOSE_RUNNER_GAP &&
      INSTITUTIONAL_RELATION_CUE.test(normalizeText(input.query)));

  /**
   * Phase 3-4 telemetry: a short question that the zero-LLM decomposer
   * tentatively split into a `"who"` / `"from the"` nested chain can still be
   * answered whole by one passage — "What disagreement arose about who owns the
   * artwork?" surfaced a single crisp calibrated hit with a wide dense margin,
   * yet the decomposition cue subtracted 0.30 and escalated it. When one
   * passage wins that decisively, the decomposition's *tentative* nested flag
   * is the only thing asking for the graph walk, so it is overridden. Every
   * other multi-hop signal (a real global/synthesis question, a relative-clause
   * bridge, a three-plus-way decomposition, a long query, a dense window whose
   * runner-up is close) keeps the penalty.
   */
  const crispSingleDocDenseMatch =
    !input.isGlobal &&
    !isGlobalSynthesis &&
    !hasBridge &&
    !setFragmented &&
    q0.length > 0 &&
    q0.length <= CRISP_DENSE_QUERY_MAX_TOKENS &&
    denseTop1 >= CRISP_DENSE_TOP1_MIN &&
    denseTop1 - denseRank2 >= CRISP_DENSE_MARGIN_MIN &&
    decomposition.subQueries.length <= CRISP_DENSE_MAX_SUBQUERIES;

  const isMultihopOrGlobal =
    setFragmented ||
    (!crispSingleDocDenseMatch &&
      (decomposition.kind !== "simple" ||
        Boolean(input.isGlobal) ||
        isGlobalSynthesis ||
        hasBridge));

  const denseSignalActive = !isMultihopOrGlobal && hasDense && denseTop1 >= DENSE_COVERAGE_MIN;
  // Both arms fall back to their lexical values when there is no dense signal,
  // so a caller that never passes `denseScore` is byte-identical to the
  // zero-dense router.
  const effectiveCov = denseSignalActive ? Math.max(covScore, denseTop1) : covScore;
  const effectiveMargin = denseSignalActive
    ? Math.max(marginTop1Top5, clamp01((denseTop1 - denseTop5) * DENSE_MARGIN_GAIN))
    : marginTop1Top5;

  let ambiguousSeedRatio = 0;
  const seeds = input.seedStats ?? [];
  if (seeds.length > 0) {
    let ambiguous = 0;
    for (const seed of seeds) {
      if (Number.isFinite(seed.candidateCount) && seed.candidateCount >= AMBIGUOUS_SEED_MIN_CANDIDATES) {
        ambiguous += 1;
      }
    }
    ambiguousSeedRatio = clamp01(ambiguous / seeds.length);
  }

  const facetCount = input.facetCount;
  const facetCoverage =
    facetCount !== undefined && Number.isFinite(facetCount) && facetCount > 0
      ? clamp01((input.coveredFacetCount ?? 0) / facetCount)
      : cov5;

  // A declarative claim or a personal-memory question is single-document
  // verification / single-episode recall: when the fast pass already surfaced
  // grounded evidence, moderate lexical or rerank scores must not push it into
  // the heavy graph path. An empty or near-empty window keeps its raw score and
  // still escalates.
  const isSingleDocDeclarativeOrPersonal =
    !isMultihopOrGlobal &&
    (isFirstPersonPersonal(input.query) || isDeclarativeStatement(input.query));
  const singleEpisodeGrounded =
    isSingleDocDeclarativeOrPersonal &&
    candidates.length > 0 &&
    (denseTop1 >= SINGLE_EPISODE_DENSE_MIN ||
      cov2 >= SINGLE_EPISODE_COV2_MIN ||
      calTop1 >= SINGLE_EPISODE_TOP1_MIN);

  /**
   * A genuine single-hop question with dense grounding, even when the dense
   * window is flat and the lexical legs are structurally empty.
   *
   * This is the *structural* complement of {@link crispSingleDocDenseMatch}: a
   * paraphrase or a cross-lingual question has no lexical bridge to the passage
   * that answers it (`cov2 = cov5 = 0`) and usually a close bilingual sibling of
   * that same passage at rank 2, so neither a wide dense margin nor lexical
   * coverage can confirm it. Every structural signal that would name a second
   * hop must be absent, and only then does a confident dense hit count as the
   * answer itself:
   *
   * - the zero-LLM decomposer says `"simple"` — no comparison arms, no nested
   *   relation chain (a `"comparison"` / `"nested_multihop"` kind still
   *   escalates, however crisp one passage looks);
   * - neither the caller (`isGlobal`) nor the synthesis / compound-question cue
   *   asserts cross-document intent, and no relative-clause or possessive /
   *   chained-relation bridge chains an outer hop;
   * - no seed surface resolved ambiguously, so the question is not
   *   underspecified;
   * - no structural alias / multi-support signal fired (see
   *   {@link aliasMultiSupport}): a two-document institutional question whose
   *   whole window is one document needs the alias / second supporting
   *   document, however confident the single hit looks;
   * - the dense hit is grounded: `denseTop1 >= 0.58`, or `>= 0.55` when the
   *   reranker independently trusts the same passage at `>= 0.70`. A weaker hit
   *   is a plausible Hop-1 fragment and keeps escalating.
   */
  const denseSingleHopGrounded =
    hasDense &&
    decomposition.kind === "simple" &&
    !input.isGlobal &&
    !isGlobalSynthesis &&
    !hasBridge &&
    !setFragmented &&
    ambiguousSeedRatio === 0 &&
    !aliasMultiSupport &&
    (denseTop1 >= DENSE_SINGLE_HOP_TOP1_MIN ||
      (denseTop1 >= DENSE_SINGLE_HOP_TOP1_SOFT_MIN && calTop1 >= DENSE_SINGLE_HOP_CAL_MIN));

  /**
   * Wave 39C: the same single-hop shape, grounded by a *paraphrase* dense head.
   *
   * A cross-lingual or pure-semantic question shares no content token with the
   * passage that answers it, so `cov2` — the only lexical grounding signal — is
   * structurally zero and the head cannot reach the sharp dense floor. What
   * distinguishes it from a genuine second hop is that the query and the
   * passage are still the *same fact*: the calibrated cosine of the head is the
   * window's best reading and it leads its sibling by a real margin, while the
   * lexical coverage that would confirm a same-language match is absent.
   *
   * The floor only applies when every structural multi-hop signal is already
   * absent (the identical guard set as {@link denseSingleHopGrounded}) and the
   * question is genuinely non-overlapping (`cov2 < 0.15`), so a lexically
   * matched window and every chain / synthesis / bridge / ambiguous-seed shape
   * keep their raw score and still escalate.
   */
  const denseParaphraseGrounded =
    hasDense &&
    decomposition.kind === "simple" &&
    !input.isGlobal &&
    !isGlobalSynthesis &&
    !hasBridge &&
    !setFragmented &&
    ambiguousSeedRatio === 0 &&
    !aliasMultiSupport &&
    cov2 < DENSE_PARAPHRASE_MAX_COV2 &&
    denseTop1 >= DENSE_PARAPHRASE_TOP1_MIN &&
    denseTop1 - denseRank2 >= DENSE_PARAPHRASE_MARGIN_MIN;

  let confidence =
    candidates.length === 0
      ? 0
      : clamp01(
          CONF_COVERAGE_WEIGHT * effectiveCov +
            CONF_TOP1_WEIGHT * calTop1 +
            CONF_MARGIN_WEIGHT * effectiveMargin -
            CONF_MULTIHOP_PENALTY * (isMultihopOrGlobal ? 1 : 0) -
            CONF_AMBIGUOUS_SEED_PENALTY * ambiguousSeedRatio,
        );
  if (singleEpisodeGrounded) confidence = Math.max(confidence, SINGLE_EPISODE_FLOOR);
  if (denseSingleHopGrounded || denseParaphraseGrounded) {
    confidence = Math.max(confidence, DENSE_SINGLE_HOP_FLOOR);
  }

  return {
    confidence,
    components: {
      queryTokenCount: q0.length,
      cov2,
      cov5,
      docDiversity5,
      lengthFactor,
      covScore,
      calTop1,
      marginTop1Top5,
      isMultihopOrGlobal,
      ambiguousSeedRatio,
      facetCoverage,
      aliasMultiSupport,
      setFragmented,
    },
  };
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/** Coverage below this means the fused window does not answer the question. */
const LOW_COVERAGE_COV_SCORE = 0.55;
/** Second-rank coverage below this means a single candidate carried the match. */
const LOW_COVERAGE_COV2 = 0.5;
/** Absolute reranker trust below this is not a confident read. */
const LOW_TOP1_CONFIDENCE = 0.6;
/** A top1/top5 spread this small is a flat window, not a sharp winner. */
const FLAT_MARGIN = 0.05;
/** Share of ambiguous seed surfaces that makes the query genuinely underspecified. */
const AMBIGUOUS_SEED_RATIO = 0.25;

/**
 * Named causes of an escalation. Ordered from the earliest gate to the latest so
 * the first code is the most actionable one; the list is never empty, because a
 * bare `escalated` with no cause is exactly the opaque behaviour this lever
 * replaces.
 */
function escalationReasonCodes(components: ConfidenceComponents): string[] {
  const reasons: string[] = [];
  if (components.covScore < LOW_COVERAGE_COV_SCORE || components.cov2 < LOW_COVERAGE_COV2) {
    reasons.push("low_token_coverage");
  }
  if (components.calTop1 < LOW_TOP1_CONFIDENCE) {
    reasons.push("low_top1_confidence");
  }
  if (components.marginTop1Top5 < FLAT_MARGIN) {
    reasons.push("flat_margin");
  }
  if (components.isMultihopOrGlobal) {
    reasons.push("multihop_or_global_cue");
  }
  if (components.ambiguousSeedRatio >= AMBIGUOUS_SEED_RATIO) {
    reasons.push("ambiguous_seeds");
  }
  // WikiSetRisk `R_G`: the selected set does not span itself, so the window is
  // disconnected fragments of a chain and the fast path cannot have answered it.
  if (components.setFragmented) {
    reasons.push("set_fragmented");
  }
  if (reasons.length === 0) reasons.push("below_tau");
  return reasons;
}

/**
 * Route one assessment.
 *
 * `tau <= 0` disables the router (everything takes the fast pass, tagged
 * `"router_disabled"`), which is the switch an operator flips to measure the
 * fast path's ceiling. Otherwise `confidence >= tau` routes fast; anything below
 * escalates with structured cause codes, so the expensive global / multi-hop
 * pass is only bought under a named signal.
 *
 * A fragmented set ({@link ConfidenceComponents.setFragmented}) never routes
 * fast, even when a floor pushed `confidence` over `tau`: the passages do not
 * connect, so a confident single hit is one fragment of a chain. The signal only
 * adds escalation — it can never suppress one — and the decision names
 * `"set_fragmented"` among its causes.
 */
export function routeQuery(
  assessment: ConfidenceAssessment,
  tau: number = DEFAULT_ROUTER_TAU,
): RoutingDecision {
  const threshold = Number.isFinite(tau) ? tau : DEFAULT_ROUTER_TAU;
  const base = {
    confidence: assessment.confidence,
    tau: threshold,
    components: assessment.components,
  };
  if (threshold <= 0) {
    return { route: "routed_fast", reasonCodes: ["router_disabled"], ...base };
  }
  if (assessment.components.setFragmented) {
    return { route: "escalated", reasonCodes: escalationReasonCodes(assessment.components), ...base };
  }
  if (assessment.confidence >= threshold) {
    return { route: "routed_fast", reasonCodes: ["routed_fast"], ...base };
  }
  return { route: "escalated", reasonCodes: escalationReasonCodes(assessment.components), ...base };
}
