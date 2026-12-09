/**
 * Zero-LLM query decomposition.
 *
 * Multi-hop benchmarks (MuSiQue, 2WikiMultiHopQA) ask questions whose answer
 * never sits in one passage: a comparison names two arms that each need their
 * own retrieval pass, and a nested question chains an inner anchor through one
 * or more outer relations ("the county of the birthplace of the director of
 * Film X"). A single flat BM25 query over all of those words lets one arm's
 * terms dominate the bag of words, so the second arm is starved out of top-k.
 *
 * {@link decomposeQuery} is pure string work — no model call, no I/O, well under
 * a millisecond — and returns:
 *
 * - `kind`: `"comparison"`, `"nested_multihop"` or `"simple"`;
 * - `subQueries`: the ordered micro-queries a retriever should run (for a
 *   comparison: one per arm, each paired with the shared attribute tail; for a
 *   nested question: innermost anchor clause first, outer relations next);
 * - `anchorEntities`: explicit capitalized / quoted proper-noun spans.
 *
 * {@link QueryDecomposer} is the optional model-backed escape hatch: when a
 * caller wires one on `CortexEngineOptions.queryDecomposer`, recall may ask it
 * for extra micro-queries. Nothing fires when it is unset.
 */

import { isRetrievalStopword, splitGermanCompound } from "./stopwords.ts";

export type QueryDecompositionKind = "simple" | "comparison" | "nested_multihop";

export interface QueryDecomposition {
  kind: QueryDecompositionKind;
  /**
   * Ordered micro-queries. A comparison lists one clause per arm (with the
   * shared attribute tail attached). A nested chain lists the innermost anchor
   * clause first, then each enclosing relation clause.
   */
  subQueries: string[];
  /** Explicit capitalized / quoted proper-noun spans found in the query. */
  anchorEntities: string[];
}

/**
 * One model-assisted expansion of a query.
 *
 * `subQueries` are ordered innermost-hop first; `synonyms` are the key
 * technical / bilingual equivalents ("myocardial infarction" ↔ "heart
 * attack", "IL-6" ↔ "interleukin-6") that a secondary FTS leg can expand into.
 */
export interface QueryExpansion {
  subQueries: string[];
  synonyms: string[];
}

/** One micro-query source; the engine treats each as a targeted lookup. */
export interface QueryDecomposer {
  id: string;
  decompose(query: string): Promise<string[]>;
  /**
   * Optional richer expansion. Decomposers that can return synonyms implement
   * this; recall falls back to `decompose()` when it is absent.
   */
  expand?(query: string): Promise<QueryExpansion>;
  /**
   * Optional IRCoT evidence-guided follow-up. Called only *after* Hop-1
   * retrieval, with the original question plus the plain text of its best two
   * or three evidence snippets. Returns 1-2 concrete queries for the entity or
   * bridge the chain still needs — names that are literally invisible in the
   * question but stated plainly in what Hop-1 just read. An empty array means
   * Hop-1 already answers.
   */
  followUp?(query: string, hop1Snippets: string[]): Promise<string[]>;
}

/** Comparison separators that split a question into two comparable arms. */
const COMPARISON_SEPARATOR = /(?:\s+or\s+|\s+vs\.?\s+|\s+versus\s+|\s+compared\s+(?:to|with)\s+)/iu;
/** `"Are both X and Y ..."` style conjunctions that are genuine comparisons. */
const COMPARISON_AND_LEAD =
  /^(?:are|is|were|was|do|does|did)\s+both\b|^compare\b|^contrast\b|^which\s+of\b|^what\s+(?:are|is)\s+the\s+differences?\b/iu;
const COMPARISON_AND_SEPARATOR = /\s+and\s+/iu;

/** Clauses that look like a chained relation rather than ordinary prose. */
const NESTED_MARKER =
  /\b(scored\s+by|directed\s+by|written\s+by|produced\s+by|performed\s+by|in\s+which|located\s+in|born\s+in|of\s+the|from\s+the|by\s+the|in\s+the|of|by|who|which|that|where)\b/giu;
/**
 * A nested chain needs at least one *relational* marker; bare prepositions
 * ("effect of X in Y") are ordinary prose, not a hop.
 */
const STRONG_NESTED_MARKER =
  /\b(scored\s+by|directed\s+by|written\s+by|produced\s+by|performed\s+by|in\s+which|located\s+in|born\s+in|of\s+the|from\s+the|by\s+the|who)\b/giu;

/** Lead-ins that carry no retrieval signal in a clause. */
const CLAUSE_LEAD =
  /^(?:in\s+what|in\s+which|of\s+the|of|from\s+the|from|by\s+the|by|in\s+the|in|for\s+the|for|that|which|who|whom|whose|where|when|why|how|what|is|are|was|were|do|does|did|compare|contrast|list|name|give|tell|and|then|also)\s+/iu;

/** Trailing relation tails that a clause has not resolved yet. */
const CLAUSE_TAIL =
  /\s+(?:located\s+in|scored\s+by|directed\s+by|written\s+by|produced\s+by|born\s+in|situated\s+in|based\s+in|of|by|in|from|for|with|at|on|into|located|situated|based)(?:\s+the)?\s*$/iu;

/** Words that frame a comparison but never identify an arm. */
const COMPARISON_STOPWORDS = new Set([
  "earlier",
  "later",
  "first",
  "last",
  "older",
  "younger",
  "same",
  "different",
  "more",
  "less",
  "most",
  "least",
  "which",
  "what",
  "whose",
  "compare",
  "contrast",
  "both",
  "each",
  "either",
  "located",
  "born",
  "has",
  "have",
  "had",
  "did",
  "does",
  "do",
  "is",
  "are",
  "was",
  "were",
]);

/** Lowercase words that continue a name but start a relation clause. */
const ARM_TAIL_BREAK = new Set([
  "located",
  "situated",
  "based",
  "born",
  "directed",
  "scored",
  "written",
  "produced",
  "released",
  "founded",
  "made",
  "during",
  "after",
  "before",
  "earlier",
  "later",
  "in",
  "on",
  "at",
  "of",
  "by",
  "from",
  "for",
  "with",
  "and",
  "or",
  "the",
]);

const CAPITALIZED_PHRASE =
  /\p{Lu}[\p{L}\p{N}'’.-]*(?:[ \t]+(?:(?:of|the|de|da|von|van|la|le|du|and|for|zu|in|on|at)[ \t]+){0,2}\p{Lu}[\p{L}\p{N}'’.-]*){0,5}/gu;
const QUESTION_WORDS = new Set([
  "which",
  "what",
  "who",
  "whom",
  "whose",
  "where",
  "when",
  "why",
  "how",
  "is",
  "are",
  "was",
  "were",
  "do",
  "does",
  "did",
  "in",
  "on",
  "at",
  "the",
  "a",
  "an",
  "compare",
  "both",
  "name",
  "list",
  "give",
  "tell",
]);

function clampText(value: string): string {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

/**
 * Deterministic content tokens of one clause: the same rule the query
 * tokenizer applies (lowercase groups, bilingual stopwords dropped, German
 * compound constituents added), so a decomposed micro-query never re-adds
 * function words to an FTS expression.
 */
function clauseTokens(clause: string): string[] {
  const cleaned = clampText(clause);
  if (cleaned.length === 0) return [];
  const groups =
    cleaned.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  const all: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    if (token.length === 0 || seen.has(token)) return;
    seen.add(token);
    all.push(token);
  };
  for (const group of groups) {
    push(group);
    for (const part of splitGermanCompound(group)) push(part);
    if (!/[-_]/u.test(group)) continue;
    for (const part of group.split(/[-_]+/u)) if (part.length > 0) push(part);
  }
  const content = all.filter((token) => !isRetrievalStopword(token));
  return content.length > 0 ? content : all;
}

/** Strips lead-in / tail scaffolding from a clause and returns its content. */
function cleanClause(clause: string): string {
  let text = clampText(clause).replace(/^[,;:]+|[,;:?.!]+$/gu, "").trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(CLAUSE_LEAD, "").replace(CLAUSE_TAIL, "").trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

/** Capitalized proper-noun spans of one text fragment, `and`-split. */
function anchorPhrases(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(CAPITALIZED_PHRASE)) {
    for (const part of match[0].split(/\s+and\s+/iu)) {
      const cleaned = clampText(part)
        .replace(/^(?:compare|contrast|and|both|the|a|an|which|what|who|are|is|were|was)\s+/iu, "")
        .trim();
      if (cleaned.length === 0) continue;
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Entity of one comparison arm.
 *
 * The left arm keeps the LAST capitalized span before the separator
 * (`"... born earlier, Film A or Film B"` -> `Film A`); the right arm keeps the
 * FIRST (`Film B located in the same country` -> `Film B`). Trailing lowercase
 * words that continue a name ("Cinderlight studio") are kept, while relation
 * words ("located", "born") stop the arm.
 */
function comparisonArmEntity(rawArm: string, mode: "first" | "last"): string {
  const phrases = anchorPhrases(rawArm);
  if (phrases.length === 0) return "";
  const entity = mode === "last" ? (phrases[phrases.length - 1] as string) : (phrases[0] as string);
  const words = clampText(rawArm).split(/\s+/u);
  const entityWords = entity.split(/\s+/u);
  const at = words.findIndex((_, index) =>
    words
      .slice(index, index + entityWords.length)
      .join(" ")
      .toLowerCase()
      .startsWith(entity.toLowerCase()),
  );
  if (at === -1) return entity;
  const extras: string[] = [];
  for (let i = at + entityWords.length; i < words.length && extras.length < 2; i += 1) {
    const word = (words[i] as string).replace(/[^\p{L}\p{N}-]/gu, "");
    if (word.length === 0) break;
    const lower = word.toLowerCase();
    if (ARM_TAIL_BREAK.has(lower) || isRetrievalStopword(lower)) break;
    extras.push(word);
  }
  return clampText([entity, ...extras].join(" "));
}

/** Ordered content-token string of a clause (`""` when nothing survives). */
function clauseQuery(clause: string): string {
  const tokens = clauseTokens(cleanClause(clause));
  return tokens.length > 0 ? tokens.join(" ") : "";
}

/** Explicit capitalized / quoted proper-noun anchors, order-preserving. */
export function extractAnchorEntities(query: string): string[] {
  const text = clampText(query);
  if (text.length === 0) return [];
  const seen = new Set<string>();
  const anchors: string[] = [];
  const consider = (candidate: string): void => {
    const value = clampText(candidate).replace(/^["'“”„]+|["'“”„]+$/gu, "").trim();
    if (value.length < 2) return;
    const lower = value.toLowerCase();
    if (QUESTION_WORDS.has(lower)) return;
    const content = clauseTokens(value);
    if (content.length === 0) return;
    if (content.every((token) => COMPARISON_STOPWORDS.has(token))) return;
    const key = lower;
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push(value);
  };
  for (const match of text.matchAll(/["“„']([^"“”„']{2,80})["“”„']/gu)) {
    consider(match[1] as string);
  }
  for (const phrase of anchorPhrases(text)) {
    const atSentenceStart = text.startsWith(phrase);
    if (atSentenceStart && phrase.split(/\s+/u).length === 1) {
      if (QUESTION_WORDS.has(phrase.toLowerCase())) continue;
    }
    consider(phrase);
  }
  return anchors;
}

/**
 * Comparison / nested detection only applies to question-form queries. BEIR
 * SciFact claims ("X inhibits Y in the liver of mice") are not questions and a
 * flat lexical pass is correct for them; treating their preposition chains as
 * nested hops would add a noisy RRF leg to a corpus where whole-document BM25
 * is the right signal.
 */
function isQuestionForm(text: string): boolean {
  if (/\?\s*$/u.test(text)) return true;
  return /^(?:who|what|which|when|where|why|how|whose|whom|in\s+what|in\s+which|are\s+both|is\s+both|were\s+both|do\s+both|does\s+both|did\s+both|compare|contrast|name|list|tell)\b/iu.test(
    text,
  );
}

/** Shared attribute content of a comparison: query terms outside both arms. */
function comparisonAttributeTokens(query: string, arms: string[]): string[] {
  const armTokens = new Set<string>();
  for (const arm of arms) for (const token of clauseTokens(arm)) armTokens.add(token);
  const shared: string[] = [];
  const seen = new Set<string>();
  for (const token of clauseTokens(query)) {
    if (armTokens.has(token) || seen.has(token)) continue;
    if (COMPARISON_STOPWORDS.has(token) || token.length < 3) continue;
    seen.add(token);
    shared.push(token);
    if (shared.length >= 4) break;
  }
  return shared;
}

interface ComparisonParts {
  arms: [string, string];
  attributeTokens: string[];
}

function findComparison(query: string): ComparisonParts | null {
  const text = clampText(query).replace(/[?\s]+$/u, "");
  if (text.length === 0) return null;
  const separator = COMPARISON_SEPARATOR.exec(text)
    ?? (COMPARISON_AND_LEAD.test(text) ? COMPARISON_AND_SEPARATOR.exec(text) : null);
  if (!separator) return null;
  const leftRaw = clampText(text.slice(0, separator.index));
  const rightRaw = clampText(text.slice(separator.index + separator[0].length));
  if (leftRaw.length < 2 || rightRaw.length < 2) return null;
  const left = comparisonArmEntity(leftRaw, "last");
  const right = comparisonArmEntity(rightRaw, "first");
  if (left.length === 0 || right.length === 0) return null;
  if (left.toLowerCase() === right.toLowerCase()) return null;
  if (clauseTokens(left).length === 0 || clauseTokens(right).length === 0) return null;
  const arms: [string, string] = [left, right];
  return { arms, attributeTokens: comparisonAttributeTokens(text, arms) };
}

interface NestedPiece {
  /** Clause text beginning at the relation marker (or the question head). */
  clause: string;
}

function splitNestedPieces(query: string): NestedPiece[] {
  const text = clampText(query);
  const pieces: NestedPiece[] = [];
  let cursor = 0;
  NESTED_MARKER.lastIndex = 0;
  for (const match of text.matchAll(NESTED_MARKER)) {
    const index = match.index ?? 0;
    if (index > cursor) pieces.push({ clause: text.slice(cursor, index) });
    cursor = index;
  }
  if (cursor < text.length) pieces.push({ clause: text.slice(cursor) });
  return pieces;
}

function decomposeNested(query: string): QueryDecomposition | null {
  const pieces = splitNestedPieces(query);
  if (pieces.length < 2) return null;
  STRONG_NESTED_MARKER.lastIndex = 0;
  const strong =
    STRONG_NESTED_MARKER.test(query) || /\b(?:of|by|in|from|for)\s+\p{Lu}/u.test(query);
  if (!strong) return null;
  const cleaned = pieces.map((piece) => cleanClause(piece.clause));
  const reversed = [...cleaned].reverse();
  const inner = clauseQuery(reversed[0] ?? "");
  if (inner.length === 0) return null;
  const innerRaw = (reversed[0] ?? "").toLowerCase();
  const innerIsRelative =
    /^(scored\s+by|directed\s+by|written\s+by|produced\s+by|that|which|who|where|located\s+in|born\s+in|from\s+the|by\s+the)\b/u.test(
      innerRaw,
    );
  const subQueries: string[] = [];
  let consumed = 1;
  if (innerIsRelative && reversed.length > 1) {
    const noun = clauseQuery(reversed[1] ?? "");
    if (noun.length > 0) {
      subQueries.push(`${noun} ${inner}`);
      consumed = 2;
    } else {
      subQueries.push(inner);
    }
  } else {
    subQueries.push(inner);
  }
  for (let i = consumed; i < reversed.length; i += 1) {
    const clause = clauseQuery(reversed[i] ?? "");
    if (clause.length === 0) continue;
    if (subQueries.includes(clause)) continue;
    subQueries.push(clause);
    if (subQueries.length >= 4) break;
  }
  if (subQueries.length < 2) return null;
  return { kind: "nested_multihop", subQueries, anchorEntities: extractAnchorEntities(query) };
}

/**
 * Possessive chains ("In what county is William Blair's birthplace located?")
 * put the anchor *before* the relation, so the generic right-to-left walk
 * would invert the hop order. The possessor is the inner anchor and the
 * enclosing relation is everything else.
 */
function decomposePossessive(query: string): QueryDecomposition | null {
  const match = /^([\s\S]+?)(?:'s|’s)\s+([\s\S]+)$/u.exec(query);
  if (!match) return null;
  const before = match[1] as string;
  const after = match[2] as string;
  const anchors = extractAnchorEntities(before);
  const anchor = anchors.length > 0 ? (anchors[anchors.length - 1] as string) : "";
  const inner = clauseQuery(anchor);
  if (inner.length === 0) return null;
  const innerTokens = new Set(clauseTokens(inner));
  const outer: string[] = [];
  const seen = new Set<string>();
  for (const token of [...clauseTokens(before), ...clauseTokens(after)]) {
    if (innerTokens.has(token) || seen.has(token)) continue;
    seen.add(token);
    outer.push(token);
    if (outer.length >= 4) break;
  }
  if (outer.length === 0) return null;
  return {
    kind: "nested_multihop",
    subQueries: [inner, outer.join(" ")],
    anchorEntities: anchors,
  };
}

/**
 * First-person memory recall ("What did I tell my doctor about my knee in
 * May?") is a single conversational episode, not a compositional question.
 * Splitting it into synthetic nested clauses dilutes the very anchors
 * (doctor, knee, May) that identify the remembered session.
 *
 * The detector needs BOTH a first-person subject and a first-person possessive:
 * a lone pronoun is far too common in ordinary multi-hop questions ("How I Met
 * Your Mother", "the US House"). Matching is case-sensitive on `I`/`us` so the
 * country abbreviation "US" and Roman numerals ("Head I") never trigger it.
 * Only an explicit two-arm comparison may still decompose a personal query.
 */
const FIRST_PERSON_SUBJECT = /(?:\bI\b|\b[Ww]e\b|\b[Mm]e\b|\bus\b)/u;
const FIRST_PERSON_POSSESSIVE = /\b(?:my|mine|our|ours)\b/u;
const EXPLICIT_COMPARISON_PATTERN =
  /\b(?:compare|contrast|versus|vs\.?)\b|\b[A-Z][A-Za-z0-9'-]*\s+or\s+[A-Z][A-Za-z0-9'-]*\b/u;

/**
 * Conversational recall cues: a recall question either opens with the speaker
 * ("I was looking back at …"), asks what the assistant was told ("What did I
 * bake …", "What do we know about …"), uses a lowercase first-person
 * possessive ("What is the name of my cat?"), or uses subject "I" before a
 * lowercase verb ("playlist I created"). Matching lowercase avoids title
 * collisions like "How I Met Your Mother" or "My Fair Lady".
 */
const FIRST_PERSON_OPENING = /^(?:I\b|I['’](?:m|ve|d|ll)\b|We\b)/u;
const FIRST_PERSON_AUX = /\b(?:do|did|does|have|has|had|am|was|were|will|would|can|could|should|know|takes?)\s+(?:I|we|me|us)\b/u;
const FIRST_PERSON_VERB = /\bI\s+[a-z]{2,}\b/u;

/** True for a personal memory question with no explicit two-arm structure. */
export function isFirstPersonPersonal(text: string): boolean {
  const unquoted = text.replace(/["“][^"”]{1,120}["”]/gu, "");
  if (EXPLICIT_COMPARISON_PATTERN.test(unquoted)) return false;
  if (FIRST_PERSON_POSSESSIVE.test(unquoted)) return true;
  if (!FIRST_PERSON_SUBJECT.test(unquoted)) return false;
  return (
    FIRST_PERSON_OPENING.test(unquoted) ||
    FIRST_PERSON_AUX.test(unquoted) ||
    FIRST_PERSON_VERB.test(unquoted)
  );
}

/**
 * Decomposes a natural-language query into ordered retrieval micro-queries.
 *
 * Comparison detection handles 2Wiki `"Which film has the director who was
 * born earlier, Film A or Film B?"` / `"Are both X and Y located in the same
 * country?"` / `"Compare X and Y"`: both arms are kept distinct and the shared
 * attribute tail (`director`, `born`, `country`) is attached to each, so a
 * retriever can score Arm 2 independently of Arm 1's BM25 mass.
 *
 * Nested detection handles MuSiQue-style chains (`"What is the spouse of the
 * director of the film scored by X?"`): pieces are emitted innermost anchor
 * clause first, outer relation clauses next, so recall can walk outward one
 * hop at a time. Everything else stays `"simple"` with no sub-queries.
 */
export function decomposeQuery(query: string): QueryDecomposition {
  const text = clampText(query);
  const anchorEntities = extractAnchorEntities(text);
  if (text.length === 0) {
    return { kind: "simple", subQueries: [], anchorEntities };
  }
  if (!isQuestionForm(text)) {
    return { kind: "simple", subQueries: [], anchorEntities };
  }
  if (isFirstPersonPersonal(text)) {
    return { kind: "simple", subQueries: [], anchorEntities };
  }
  const comparison = findComparison(text);
  if (comparison) {
    const suffix = comparison.attributeTokens.length > 0 ? ` ${comparison.attributeTokens.join(" ")}` : "";
    const subQueries: string[] = [];
    for (const arm of comparison.arms) {
      const armQuery = clauseQuery(arm);
      if (armQuery.length === 0) continue;
      const merged = `${armQuery}${suffix}`.trim();
      if (!subQueries.includes(merged)) subQueries.push(merged);
    }
    if (subQueries.length >= 2) {
      return { kind: "comparison", subQueries, anchorEntities };
    }
  }
  const nested = decomposePossessive(text) ?? decomposeNested(text);
  if (nested) return nested;
  return { kind: "simple", subQueries: [], anchorEntities };
}

// ---------------------------------------------------------------------------
// Optional model-backed decomposition (never fires unless wired)
// ---------------------------------------------------------------------------

export interface HttpQueryDecomposerOptions {
  /** Base URL; `POST ${baseUrl}/chat/completions` is called. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Defaults to `decompose:${model}`. */
  id?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Injectable fetch for hermetic tests. */
  fetch?: typeof fetch;
}

interface ChatCompletionPayload {
  choices?: Array<{ message?: { content?: string | null } }>;
}

/**
 * Fixed sampling seed for every decomposer completion.
 *
 * Decomposition is a *retrieval plan*, not prose: the same question must map to
 * the same sub-queries and the same follow-up hops on every run, otherwise a
 * multi-hop benchmark number measures sampling luck.
 */
const DECOMPOSER_SEED = 42;
/** Characters of each Hop-1 snippet shown to the follow-up model. */
const HOP1_SNIPPET_CHARS = 360;
/** Hop-1 snippets included in the follow-up prompt. */
const HOP1_SNIPPET_LIMIT = 3;
/** Follow-up queries accepted from one model call. */
const HOP1_FOLLOWUP_LIMIT = 2;

/**
 * OpenAI-compatible JSON-completion decomposer.
 *
 * The prompt asks for
 * `{"sub_queries": ["..."], "synonyms": ["..."]}`; malformed or empty output
 * degrades to an empty expansion, so recall simply keeps its zero-LLM
 * decomposition. `decompose()` stays a `string[]` for existing callers, while
 * `expand()` exposes the synonym leg as well. `followUp()` is the second,
 * evidence-guided call: it reads the first hop's snippets and names the bridge
 * entity the question does not contain.
 */
export class HttpQueryDecomposer implements QueryDecomposer {
  readonly id: string;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpQueryDecomposerOptions) {
    if (!options.baseUrl) throw new Error("HttpQueryDecomposer: baseUrl required");
    if (!options.model) throw new Error("HttpQueryDecomposer: model required");
    this.endpoint = options.baseUrl.replace(/\/+$/u, "") + "/chat/completions";
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.extraHeaders = options.headers ?? {};
    this.id = options.id ?? `decompose:${options.model}`;
    const injected = options.fetch ?? (globalThis.fetch as typeof fetch | undefined);
    if (!injected) throw new Error("HttpQueryDecomposer: no fetch implementation available");
    this.fetchImpl = injected;
  }

  async decompose(query: string): Promise<string[]> {
    const expansion = await this.expand(query);
    return expansion.subQueries.slice(0, 8);
  }

  async expand(query: string): Promise<QueryExpansion> {
    const text = clampText(query);
    if (text.length === 0) return { subQueries: [], synonyms: [] };
    const content = await this.completeJson(
      "Only if the user's question requires multi-hop reasoning across multiple documents " +
        "or comparing multiple distinct entities, decompose it into 2-3 atomic retrieval " +
        "sub-queries ordered innermost concrete clause first, outer relations next. If it is " +
        "a direct single-hop factual, temporal, or thematic question answerable without " +
        "chaining an intermediate entity, return an empty sub_queries list []. In both cases, " +
        "list 3-5 key technical or bilingual synonym terms that would retrieve the same claim " +
        '(e.g. "heart attack" for "myocardial infarction"). ' +
        'Reply as JSON: {"sub_queries": ["..."], "synonyms": ["..."]}.',
      text,
    );
    if (content.trim().length === 0) return { subQueries: [], synonyms: [] };
    const parsed = JSON.parse(content) as unknown;
    const object = parsed as { sub_queries?: unknown; synonyms?: unknown } | null;
    const rows = Array.isArray(parsed) ? parsed : object?.sub_queries;
    return {
      subQueries: sanitizeList(rows, 8),
      synonyms: sanitizeList(object?.synonyms, 5),
    };
  }

  /**
   * True IRCoT: the model now reads what Hop-1 actually retrieved.
   *
   * Decomposing blind guesses which second arm / bridge a chain needs. Showing
   * the first 360 characters of each Hop-1 snippet lets the model name the
   * entity the question never states but the passage does, so the follow-up
   * lookup can reach a 3rd/4th-hop answer a flat query cannot see. Malformed
   * or empty output degrades to "Hop-1 already answers".
   */
  async followUp(query: string, hop1Snippets: string[]): Promise<string[]> {
    const text = clampText(query);
    const evidence = hop1Snippets
      .map((snippet) => clampText(snippet).slice(0, HOP1_SNIPPET_CHARS))
      .filter((snippet) => snippet.length > 0)
      .slice(0, HOP1_SNIPPET_LIMIT);
    if (text.length === 0 || evidence.length === 0) return [];
    let content: string;
    try {
      content = await this.completeJson(
        "You continue a multi-hop retrieval chain (IRCoT). The user's question and " +
          "the evidence already retrieved for its first hop are given below. Read " +
          "that evidence and name the 1-2 concrete missing entity/bridge lookups " +
          "needed to reach the final answer — use the exact names the evidence " +
          "states, which the question itself may never mention. If the evidence " +
          "already answers the question, return an empty list. " +
          'Reply as JSON: {"follow_up_queries": ["..."]}.',
        `Question: ${text}\n\nHop-1 evidence:\n${evidence
          .map((snippet, index) => `[${index + 1}] ${snippet}`)
          .join("\n")}`,
      );
    } catch {
      return [];
    }
    if (content.trim().length === 0) return [];
    try {
      const parsed = JSON.parse(content) as unknown;
      const object = parsed as { follow_up_queries?: unknown } | null;
      const rows = Array.isArray(parsed) ? parsed : object?.follow_up_queries;
      return sanitizeList(rows, HOP1_FOLLOWUP_LIMIT);
    } catch {
      return [];
    }
  }

  /** One OpenAI-compatible JSON chat completion; `""` when content is absent. */
  private async completeJson(systemPrompt: string, userContent: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...this.extraHeaders,
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          // Deterministic decomposition: the same question must yield the same
          // sub-queries on every run, or a multi-hop benchmark score becomes
          // sampling noise instead of a measurement.
          seed: DECOMPOSER_SEED,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HttpQueryDecomposer: HTTP ${response.status} ${await response.text()}`);
      }
      const payload = (await response.json()) as ChatCompletionPayload;
      const raw = payload.choices?.[0]?.message?.content ?? "";
      if (typeof raw !== "string") return "";
      return raw
        .replace(/<think>[\s\S]*?<\/think>/giu, "")
        .trim()
        .replace(/^```(?:json)?\s*/iu, "")
        .replace(/\s*```\s*$/u, "")
        .trim();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Trimmed, de-duplicated string list from an unknown JSON payload value. */
function sanitizeList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const row of value) {
    if (typeof row !== "string") continue;
    const text = clampText(row);
    if (text.length === 0 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}
