/**
 * Sentence-scoped subject mentions with acronym / demonym canonicalisation.
 *
 * Ontology-RAG (arXiv:2612.05414) style: a multi-hop question needs the
 * *subject* of a passage, not every capitalized token in it. A mention that
 * sits in the grammatical subject position (or as the patient of a relation
 * verb) is a far better bridge than one buried in a parenthetical, and an
 * acronym or a demonym ("MOCA", "the Fed", "Berliner", "Japanese") is a real
 * reference only when exactly one known entity can own it. Guessing on
 * ambiguity is how a graph grows fake hubs, so every cascade step below
 * **fails closed**: two candidates means `entityId: null`.
 *
 * Everything is pure, deterministic string work — no model call, no network,
 * no clock, no randomness — and bounded so one document costs well under a
 * millisecond:
 *
 * 1. {@link splitIntoSentences} — offset-exact sentence segmentation that
 *    survives abbreviations (`Dr.`, `U.S.`, `et al.`) and decimals.
 * 2. {@link canonicalizeSurface} — exact → alias → acronym → demonym cascade.
 * 3. {@link classifyMention} — primary / explicit / incidental by grammatical
 *    position, never by frequency.
 * 4. {@link compileSubjectMentions} — the document-level scan producing
 *    sorted, deduplicated mentions.
 * 5. {@link prioritizeMentionBridges} — primary/explicit seeds before
 *    incidental ones during hop expansion.
 *
 * Step 2 has an O(1) twin: {@link buildSurfaceResolutionIndex} pre-computes the
 * cascade as hash tables and {@link resolveWithIndex} answers each candidate
 * surface from them, which is what {@link compileSubjectMentions} uses. The
 * answers are byte-identical; only the cost changes.
 *
 * Offsets: {@link SentenceSpan} offsets are absolute in the input `text`;
 * {@link SubjectMention} offsets are absolute too, except for synthetic title
 * mentions (`sentenceIndex === -1`) whose offsets are relative to `title`.
 */

import {
  countMidSentenceCapitalized,
  DISCOURSE_MARKER_WORDS,
  extractAutoEntities,
  isContractionAutoEntity,
  isNoiseAutoEntity,
  isSentenceStartAt,
  normalizeAutoEntityName,
  SPEECH_FILLER_WORDS,
  type AutoEntityMention,
} from "./auto-graph.ts";
import { isRetrievalStopword } from "./stopwords.ts";

/** How strongly a mention anchors the passage it appears in. */
export type MentionClass = "primary" | "explicit" | "incidental";

/** One sentence with offset-exact UTF-16 boundaries in the source text. */
export interface SentenceSpan {
  index: number;
  text: string;
  startOffset: number;
  endOffset: number;
}

/** An entity the caller already knows; the resolver never invents one. */
export interface KnownEntity {
  id: string;
  name: string;
  normalizedName: string;
  aliases?: readonly string[];
}

/** Outcome of the deterministic surface → entity cascade. */
export interface CanonicalResolution {
  entityId: string | null;
  canonicalName?: string;
  matchedVia: "exact" | "alias" | "acronym" | "demonym" | "ambiguous" | "unresolved";
  candidateIds?: string[];
}

/** One resolved mention of one entity at one offset. */
export interface SubjectMention {
  evidenceId?: string;
  sentenceIndex: number;
  startOffset: number;
  endOffset: number;
  entityId: string;
  surface: string;
  normalizedSurface: string;
  mentionClass: MentionClass;
  sentenceText: string;
  matchedVia: "exact" | "alias" | "acronym" | "demonym";
}

/** Input to the document-level scan. */
export interface CompileSubjectMentionsInput {
  text: string;
  title?: string;
  evidenceId?: string;
  entities: readonly KnownEntity[];
  aliases?: ReadonlyMap<string, string>;
  relationArguments?: ReadonlySet<string>;
  /**
   * Optional pre-built {@link SurfaceResolutionIndex} to reuse across many
   * documents of the same scope (e.g. the 12 chunks of one coref batch). When
   * omitted one is built per call; either way resolution is byte-identical.
   * The index must have been built from `entities` / `aliases`.
   */
  index?: SurfaceResolutionIndex;
  /**
   * Optional scope-level base compilation (known entities only). When set,
   * `entities` is the base cleaned list plus the per-document auto entities;
   * their forms are overlaid on the shared index for this call and rolled
   * back before returning, giving byte-identical results without rebuilding
   * the 300+ entity index per document.
   */
  compileBase?: SubjectMentionCompileBase;
}

// ---------------------------------------------------------------------------
// Shared lexical helpers
// ---------------------------------------------------------------------------

const MAX_CANDIDATES_PER_SENTENCE = 320;
const MAX_SEARCH_TERMS = 240;
const MAX_SENTENCES = 4_000;

const TERMINAL_CHARS: ReadonlySet<string> = new Set([".", "!", "?", "。", "！", "？"]);
const CLOSING_CHARS: ReadonlySet<string> = new Set([
  "\"", "'", "”", "’", "»", ")", "]", "}", "」", "』",
]);
const TOKEN_START_BOUNDARY = /[\s(\[{<"“”‘’«»]/u;
const SPACE_CHAR = /\s/u;
const DIGIT_CHAR = /\p{Nd}/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const UPPER_CHAR = /\p{Lu}/u;

/**
 * Abbreviations whose trailing full stop never ends a sentence. Multi-dot
 * forms are stored without the final stop; initial chains ("U.S", "Ph.D") are
 * additionally recognised structurally by {@link isSentenceDot}.
 */
const ABBREVIATIONS: ReadonlySet<string> = new Set([
  "dr", "mr", "mrs", "ms", "prof", "st", "jr", "sr", "vs", "no", "inc", "ltd",
  "co", "corp", "dept", "univ", "fig", "approx", "est", "al", "et", "ca", "cf",
  "e.g", "i.e", "u.s", "u.k", "u.s.a", "ph.d", "b.c", "a.d", "vol", "pp", "ed",
  "eds", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct",
  "nov", "dec", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "mme", "mlle",
  "hr", "fr", "gen", "col", "capt", "lt", "sgt", "rev", "hon", "gov", "sen",
  "rep", "ave", "blvd", "rd", "mt", "ft", "nr", "kap", "abs", "bzw", "usw",
  "z.b", "d.h", "u.a",
]);

/** Leading articles stripped before exact/alias/acronym/demonym tests. */
const LEADING_ARTICLES: ReadonlyArray<string> = [
  "der ", "die ", "das ", "the ", "a ", "an ",
];

function isSpaceChar(char: string): boolean {
  return SPACE_CHAR.test(char);
}

function isTerminal(char: string): boolean {
  return TERMINAL_CHARS.has(char);
}

function isClosing(char: string): boolean {
  return CLOSING_CHARS.has(char);
}

/** Strips wrapping quotes/brackets and trailing punctuation from a surface. */
function cleanSurface(surface: string): string {
  if (typeof surface !== "string") return "";
  return surface
    .normalize("NFC")
    .replace(/^[\s"'“”‘’`(\[{«»<]+/u, "")
    .replace(/[\s"'“”‘’`)\]}»>.,;:!?]+$/u, "")
    .trim();
}

/** Removes one leading English/German article ("the Fed" → "Fed"). */
function stripLeadingArticle(surface: string): string {
  const trimmed = surface.trim();
  const folded = trimmed.toLowerCase();
  for (const article of LEADING_ARTICLES) {
    if (folded.startsWith(article)) return trimmed.slice(article.length).trim();
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// 1) Sentence segmentation
// ---------------------------------------------------------------------------

/**
 * True when the full stop at `index` really ends a sentence: not a decimal, not
 * a known abbreviation, not a single-letter initial, not a list number.
 */
function isSentenceDot(text: string, index: number): boolean {
  const prev = index > 0 ? (text[index - 1] as string) : "";
  const next = index + 1 < text.length ? (text[index + 1] as string) : "";
  if (prev.length > 0 && next.length > 0 && DIGIT_CHAR.test(prev) && DIGIT_CHAR.test(next)) {
    return false;
  }
  let start = index;
  while (start > 0 && !TOKEN_START_BOUNDARY.test(text[start - 1] as string)) start -= 1;
  const fragment = text.slice(start, index);
  if (fragment.length === 0) return true;
  if (ABBREVIATIONS.has(fragment.normalize("NFC").toLowerCase())) return false;
  if (/^\p{L}$/u.test(fragment)) return false;
  // "U.S", "Ph.D", "a.m" — chained short letter groups.
  if (/^(?:\p{L}{1,2}\.)+\p{L}{1,2}$/u.test(fragment)) return false;
  // "1." / "12." list numbering is not a sentence end.
  if (/^\p{N}+$/u.test(fragment)) return false;
  return true;
}

/**
 * Deterministic, offset-exact sentence splitter.
 *
 * Boundaries are terminal punctuation (`.`, `!`, `?`, CJK equivalents) and
 * newlines; every span is whitespace-trimmed and its offsets are adjusted, so
 * `text.slice(span.startOffset, span.endOffset) === span.text` always holds.
 */
export function splitIntoSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  if (typeof text !== "string" || text.length === 0) return spans;
  const length = text.length;
  const emit = (from: number, to: number): void => {
    let start = from;
    let end = to;
    while (start < end && isSpaceChar(text[start] as string)) start += 1;
    while (end > start && isSpaceChar(text[end - 1] as string)) end -= 1;
    if (end <= start) return;
    spans.push({
      index: spans.length,
      text: text.slice(start, end),
      startOffset: start,
      endOffset: end,
    });
  };
  let cursor = 0;
  let i = 0;
  while (i < length) {
    const char = text[i] as string;
    if (char === "\n") {
      emit(cursor, i);
      i += 1;
      cursor = i;
      continue;
    }
    if (char === "!" || char === "?" || char === "。" || char === "！" || char === "？") {
      let end = i + 1;
      while (end < length && isTerminal(text[end] as string)) end += 1;
      while (end < length && isClosing(text[end] as string)) end += 1;
      emit(cursor, end);
      i = end;
      cursor = end;
      continue;
    }
    if (char === "." && isSentenceDot(text, i)) {
      let end = i + 1;
      while (end < length && isTerminal(text[end] as string)) end += 1;
      while (end < length && isClosing(text[end] as string)) end += 1;
      emit(cursor, end);
      i = end;
      cursor = end;
      continue;
    }
    i += 1;
  }
  emit(cursor, length);
  return spans;
}

// ---------------------------------------------------------------------------
// 2) Acronyms and clipped prefixes
// ---------------------------------------------------------------------------

/**
 * Interior connectors skipped when matching content initials ("Museum **of**
 * Crypto Art" is `MCA` as well as `MOCA`).
 */
const ACRONYM_CONNECTORS: ReadonlySet<string> = new Set([
  "of", "the", "and", "for", "in", "de", "der", "die", "das", "von", "van",
  "la", "le", "du", "di", "da", "el", "al", "y", "e", "und", "zu", "zum",
  "zur", "im", "am", "on", "at", "to", "&",
]);

/** Word tokens of a candidate name (letters + digits only). */
function candidateTokens(name: string): string[] {
  return name
    .normalize("NFC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

/**
 * First code point of a token, uppercased.
 *
 * Equivalent to `Array.from(token.normalize("NFC"))[0].toUpperCase()` — the
 * code-point iteration matters for astral letters — but without allocating the
 * intermediate array, which is the single hottest call in the index build.
 */
function firstInitial(token: string): string {
  const normalized = token.normalize("NFC");
  if (normalized.length === 0) return "";
  const point = normalized.codePointAt(0) as number;
  const first = point <= 0xffff ? (normalized[0] as string) : normalized.slice(0, 2);
  return first.toUpperCase();
}

/**
 * Deterministic acronym / clipped-prefix test against one multi-word candidate.
 *
 * Matches:
 *  - initialisms (`MOCA` → "Museum of Crypto Art", `MIT`, `EU`), with interior
 *    connectors either counted (`MOCA`) or skipped (`MCA`);
 *  - clipped prefixes of the first token (`the Fed` / `Fed` → "Federal
 *    Reserve") of at least three characters, for a name of two or more tokens.
 *
 * Uniqueness is *not* decided here — {@link canonicalizeSurface} fails closed
 * when more than one entity matches.
 */
interface AcronymSurfaceInfo {
  raw: string;
  cleaned: string;
  upper: string;
  letters: string;
  hasLetter: boolean;
  initialismEligible: boolean;
  singleWord: boolean;
  wordCore: string;
  clippedAllowed: boolean;
}

interface AcronymCandidateInfo {
  tokenCount: number;
  allInitials: string;
  contentInitials: string;
  firstCore: string;
}

const ACRONYM_SURFACE_CACHE = new Map<string, AcronymSurfaceInfo>();
const ACRONYM_CANDIDATE_CACHE = new Map<string, AcronymCandidateInfo>();
const ACRONYM_CACHE_LIMIT = 16_384;

function acronymSurfaceInfo(surface: string): AcronymSurfaceInfo {
  const cached = ACRONYM_SURFACE_CACHE.get(surface);
  if (cached !== undefined) return cached;
  const raw = cleanSurface(surface);
  const cleaned = raw.length > 0 ? stripLeadingArticle(raw) : "";
  const upper = cleaned.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();
  const letters = upper.replace(/[^\p{L}]/gu, "");
  const hasLetter = /\p{L}/u.test(upper);
  const initialismEligible =
    cleaned.length >= 2 &&
    hasLetter &&
    upper.length >= 2 &&
    upper.length <= 10 &&
    (letters.length >= 2 || /\d/u.test(upper));
  const words = cleaned.split(/\s+/u).filter((word) => word.length > 0);
  const singleWord = words.length === 1;
  const wordCore = singleWord
    ? (words[0] as string).normalize("NFC").toLowerCase().replace(/[^\p{L}]/gu, "")
    : "";
  const clippedAllowed = singleWord && wordCore.length >= 3 && (cleaned !== raw || wordCore.length <= 5);
  const info: AcronymSurfaceInfo = {
    raw,
    cleaned,
    upper,
    letters,
    hasLetter,
    initialismEligible,
    singleWord,
    wordCore,
    clippedAllowed,
  };
  if (ACRONYM_SURFACE_CACHE.size >= ACRONYM_CACHE_LIMIT) {
    const oldest = ACRONYM_SURFACE_CACHE.keys().next().value;
    if (oldest !== undefined) ACRONYM_SURFACE_CACHE.delete(oldest);
  }
  ACRONYM_SURFACE_CACHE.set(surface, info);
  return info;
}

function acronymCandidateInfo(candidateName: string): AcronymCandidateInfo {
  const cached = ACRONYM_CANDIDATE_CACHE.get(candidateName);
  if (cached !== undefined) return cached;
  const tokens = candidateTokens(candidateName);
  const allInitials = tokens.map(firstInitial).join("");
  const contentInitials = tokens
    .filter((token) => !ACRONYM_CONNECTORS.has(token.toLowerCase()))
    .map(firstInitial)
    .join("");
  const firstCore = tokens.length > 0
    ? (tokens[0] as string).toLowerCase().replace(/[^\p{L}]/gu, "")
    : "";
  const info: AcronymCandidateInfo = {
    tokenCount: tokens.length,
    allInitials,
    contentInitials,
    firstCore,
  };
  if (ACRONYM_CANDIDATE_CACHE.size >= ACRONYM_CACHE_LIMIT) {
    const oldest = ACRONYM_CANDIDATE_CACHE.keys().next().value;
    if (oldest !== undefined) ACRONYM_CANDIDATE_CACHE.delete(oldest);
  }
  ACRONYM_CANDIDATE_CACHE.set(candidateName, info);
  return info;
}

export function matchesAcronym(surface: string, candidateName: string): boolean {
  const info = acronymSurfaceInfo(surface);
  if (info.raw.length === 0 || info.cleaned.length < 2) return false;
  const candidate = acronymCandidateInfo(candidateName);
  if (candidate.tokenCount < 2) return false;

  // (a) initialism
  if (info.initialismEligible) {
    if (info.upper === candidate.allInitials) return true;
    if (
      candidate.contentInitials.length >= 2 &&
      info.upper === candidate.contentInitials
    ) {
      return true;
    }
  }

  // (b) clipped prefix of the first token — only for a single-token surface.
  if (info.clippedAllowed && info.singleWord) {
    const word = info.wordCore;
    const first = candidate.firstCore;
    if (first.length >= word.length + 2 && first.startsWith(word)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3) Demonyms / gentilics
// ---------------------------------------------------------------------------

/** Irregular demonyms whose base cannot be recovered by suffix stripping. */
const DEMONYM_IRREGULAR: Readonly<Record<string, readonly string[]>> = {
  american: ["america"],
  berliner: ["berlin"],
  british: ["britain", "great britain"],
  chinese: ["china"],
  dutch: ["netherlands"],
  european: ["europe"],
  french: ["france"],
  german: ["germany"],
  israeli: ["israel"],
  italian: ["italy"],
  japanese: ["japan"],
  keynesian: ["keynes"],
  parisian: ["paris"],
  polish: ["poland"],
  russian: ["russia"],
  spanish: ["spain"],
  swiss: ["switzerland"],
  venetian: ["venice"],
  viennese: ["vienna"],
};

/** Suffix rules, longest/most specific first; each returns candidate stems. */
const DEMONYM_SUFFIX_RULES: ReadonlyArray<{
  suffix: string;
  bases: (stem: string) => readonly string[];
}> = [
  { suffix: "ese", bases: (stem) => [stem, `${stem}a`] },
  { suffix: "ean", bases: (stem) => [stem, `${stem}e`] },
  { suffix: "ian", bases: (stem) => [stem, `${stem}a`] },
  { suffix: "ish", bases: (stem) => [stem, `${stem}ain`, `${stem}land`] },
  { suffix: "ite", bases: (stem) => [stem] },
  { suffix: "an", bases: (stem) => [stem, `${stem}a`, `${stem}e`, `${stem}o`] },
  { suffix: "er", bases: (stem) => [stem] },
  { suffix: "i", bases: (stem) => [stem] },
];

/** Candidate bases (lowercased, unfiltered) for one demonym token. */
function demonymBasesForToken(token: string): string[] {
  const folded = token.normalize("NFC").toLowerCase().replace(/[^\p{L}]/gu, "");
  if (folded.length < 4) return [];
  const bases: string[] = [];
  const irregular = DEMONYM_IRREGULAR[folded];
  if (irregular) bases.push(...irregular);
  for (const rule of DEMONYM_SUFFIX_RULES) {
    if (!folded.endsWith(rule.suffix)) continue;
    const stem = folded.slice(0, folded.length - rule.suffix.length);
    if (stem.length < 3) continue;
    for (const base of rule.bases(stem)) {
      if (base.length >= 3) bases.push(base);
    }
  }
  return bases;
}

/**
 * Deterministic demonym → place/person base expansion.
 *
 * Returns normalized candidate base forms (deduplicated, insertion-ordered):
 * `"Berliner"` → `["berlin"]`, `"Japanese"` → `["japan", "japana"]`,
 * `"Keynesian"` → `["keynes", "keynesa"]`. A multi-word surface only inflects
 * its last word, keeping the rest of the name ("New Yorker" → "new york").
 */
export function expandDemonymBase(token: string): string[] {
  const cleaned = cleanSurface(token);
  if (cleaned.length === 0) return [];
  const words = cleaned.split(/\s+/u).filter((word) => word.length > 0);
  if (words.length === 0) return [];
  const last = words[words.length - 1] as string;
  const head = words.slice(0, -1);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    const normalized = normalizeAutoEntityName(candidate);
    if (normalized.length < 3) return;
    if (normalized === normalizeAutoEntityName(cleaned)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  for (const base of demonymBasesForToken(last)) {
    push(head.length > 0 ? `${head.join(" ")} ${base}` : base);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4) Surface → entity cascade
// ---------------------------------------------------------------------------

const EMPTY_RESOLUTION: CanonicalResolution = { entityId: null, matchedVia: "unresolved" };

/** Exact-normalized forms one entity answers to. */
function entityNameForms(entity: KnownEntity): string[] {
  const forms = new Set<string>();
  if (entity.normalizedName.length > 0) forms.add(entity.normalizedName);
  const fromName = normalizeAutoEntityName(entity.name);
  if (fromName.length > 0) forms.add(fromName);
  return [...forms];
}

function findEntity(entities: readonly KnownEntity[], id: string): KnownEntity | undefined {
  return entities.find((entity) => entity.id === id);
}

/** Builds a resolved result, carrying `canonicalName` when the entity is in scope. */
function resolved(
  entityId: string,
  matchedVia: "exact" | "alias" | "acronym" | "demonym",
  entities: readonly KnownEntity[],
): CanonicalResolution {
  const entity = findEntity(entities, entityId);
  if (!entity) return { entityId, matchedVia };
  return { entityId, canonicalName: entity.name, matchedVia };
}

function ambiguous(ids: string[]): CanonicalResolution {
  return { entityId: null, matchedVia: "ambiguous", candidateIds: [...ids].sort() };
}

function uniqueOrAmbiguous(ids: ReadonlySet<string>): { id: string | null; many: string[] | null } {
  const list = [...ids].sort();
  if (list.length === 1) return { id: list[0] as string, many: null };
  return { id: null, many: list };
}

/**
 * Collapse one cascade step's candidate set: `null` means "no candidate"
 * (try the next step), `ambiguous` means "two or more" (fail closed).
 */
function settleStep(
  ids: ReadonlySet<string>,
  matchedVia: "exact" | "alias" | "acronym" | "demonym",
  entities: readonly KnownEntity[],
): CanonicalResolution | null {
  const outcome = uniqueOrAmbiguous(ids);
  if (outcome.many !== null && outcome.many.length > 1) return ambiguous(outcome.many);
  if (outcome.id !== null) return resolved(outcome.id, matchedVia, entities);
  return null;
}

/**
 * Resolve one surface to exactly one known entity, or fail closed.
 *
 * Strict, deterministic cascade — a step that yields more than one distinct
 * entity returns `matchedVia: "ambiguous"` with sorted `candidateIds` and
 * **never** falls through to a weaker step:
 *
 * 1. exact normalized match;
 * 2. alias via the caller's alias map or an entity's own `aliases`;
 * 3. acronym / clipped prefix (multi-word names only, exact-unique);
 * 4. demonym / gentilic (capitalized only, exact-unique);
 * 5. otherwise `unresolved`.
 *
 * A leading article (`the`, `a`, `an`, `der`, `die`, `das`) is stripped first,
 * so `"the Fed"` and `"the Museum of Crypto Art"` resolve cleanly.
 */
export function canonicalizeSurface(
  surface: string,
  entities: readonly KnownEntity[],
  aliases?: ReadonlyMap<string, string>,
): CanonicalResolution {
  const raw = cleanSurface(surface);
  if (raw.length === 0) return { ...EMPTY_RESOLUTION };
  const withoutArticle = stripLeadingArticle(raw);
  const norm = normalizeAutoEntityName(withoutArticle);
  if (norm.length === 0) return { ...EMPTY_RESOLUTION };

  // 1) exact normalized match
  const exactIds = new Set<string>();
  for (const entity of entities) {
    for (const form of entityNameForms(entity)) {
      if (form === norm) {
        exactIds.add(entity.id);
        break;
      }
    }
  }
  const exact = settleStep(exactIds, "exact", entities);
  if (exact !== null) return exact;

  // 2) alias (caller map + entity-declared aliases)
  const aliasIds = new Set<string>();
  const rawNorm = normalizeAutoEntityName(raw);
  const mappedDirect = aliases?.get(norm) ?? (rawNorm.length > 0 ? aliases?.get(rawNorm) : undefined);
  if (typeof mappedDirect === "string" && mappedDirect.length > 0) aliasIds.add(mappedDirect);
  // Keys may carry an article ("the museum") or decoration; compare the
  // article-stripped normalized form instead of trusting the key spelling.
  if (aliases && aliases.size > 0 && aliases.size <= 2_000) {
    for (const [key, id] of aliases) {
      const keyForm = normalizeAutoEntityName(stripLeadingArticle(cleanSurface(key)));
      if (keyForm.length > 0 && keyForm === norm && typeof id === "string" && id.length > 0) {
        aliasIds.add(id);
      }
    }
  }
  for (const entity of entities) {
    for (const alias of entity.aliases ?? []) {
      const aliasForm = normalizeAutoEntityName(stripLeadingArticle(cleanSurface(alias)));
      if (aliasForm.length > 0 && aliasForm === norm) {
        aliasIds.add(entity.id);
        break;
      }
    }
  }
  const alias = settleStep(aliasIds, "alias", entities);
  if (alias !== null) return alias;

  // 3) acronym / clipped prefix — multi-word candidates only
  const acronymIds = new Set<string>();
  for (const entity of entities) {
    if (candidateTokens(entity.name).length < 2) continue;
    if (matchesAcronym(withoutArticle, entity.name)) acronymIds.add(entity.id);
  }
  const acronym = settleStep(acronymIds, "acronym", entities);
  if (acronym !== null) return acronym;

  // 4) demonym / gentilic — capitalized surfaces only
  if (UPPER_CHAR.test(withoutArticle)) {
    const bases = new Set(expandDemonymBase(withoutArticle));
    if (bases.size > 0) {
      const demonymIds = new Set<string>();
      for (const entity of entities) {
        let hit = false;
        for (const form of entityNameForms(entity)) {
          if (bases.has(form)) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          for (const alias of entity.aliases ?? []) {
            const aliasForm = normalizeAutoEntityName(alias);
            if (aliasForm.length > 0 && bases.has(aliasForm)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) demonymIds.add(entity.id);
      }
      const demonym = settleStep(demonymIds, "demonym", entities);
      if (demonym !== null) return demonym;
    }
  }

  // 5) unresolved
  return { ...EMPTY_RESOLUTION };
}

// ---------------------------------------------------------------------------
// 4b) Pre-indexed surface resolution
// ---------------------------------------------------------------------------

/**
 * Longest clipped-prefix key the index carries (see
 * {@link buildSurfaceResolutionIndex}). A surface whose single word is longer
 * falls back to `matchesAcronym` over the multi-word candidates, so no input can
 * observe the bound.
 */
const MAX_INDEXED_PREFIX_LENGTH = 64;

/** Caller alias tables above this size are only read by direct key lookup. */
const MAX_SCANNED_ALIAS_KEYS = 2_000;

/**
 * A `(entities, aliases)` universe compiled into O(1) lookup tables.
 *
 * {@link canonicalizeSurface} answers the same question, but it scans the whole
 * entity list four times per candidate surface — fine for one call, quadratic
 * for a 2,000-entity coref scope times every token of a document. Everything
 * below is the *same* cascade over pre-sorted buckets: exact forms, alias forms
 * (caller map and entity-declared), initialisms, clipped prefixes and demonym
 * targets. `resolveWithIndex()` is byte-identical to `canonicalizeSurface()`
 * for every surface, which is what the Wave 33 parity test pins.
 */
export interface SurfaceResolutionIndex {
  /** The exact entity universe the linear cascade would have scanned. */
  readonly entities: readonly KnownEntity[];
  /**
   * First-wins id lookup, matching `canonicalizeSurface`'s `Array#find`
   * semantics for `canonicalName` (a duplicate id keeps its first entity).
   */
  readonly entityById: ReadonlyMap<string, KnownEntity>;
  readonly aliases?: ReadonlyMap<string, string>;
  /** Step 1: every `entityNameForms()` form → owning entity ids. */
  readonly exactByForm: ReadonlyMap<string, readonly string[]>;
  /**
   * Step 2 scan branch: normalized caller alias keys → target ids. Only
   * populated when the caller map is small enough for the linear scan
   * (`aliases.size <= 2_000`), exactly like {@link canonicalizeSurface}.
   */
  readonly aliasByForm: ReadonlyMap<string, readonly string[]>;
  /** Step 2, always live: article-stripped `entity.aliases` → owning ids. */
  readonly declaredAliasByForm: ReadonlyMap<string, readonly string[]>;
  /** Step 3a: `allInitials` / `contentInitials` (uppercased) → owning ids. */
  readonly initialismByUpper: ReadonlyMap<string, readonly string[]>;
  /** Step 3b: letters-only clipped prefix of the first token → owning ids. */
  readonly clippedPrefixEntities: ReadonlyMap<string, readonly string[]>;
  /**
   * Step 4, alias half: plain-normalized `entity.aliases` → owning ids. The
   * name half reads {@link exactByForm}, which already holds exactly the
   * `entityNameForms()` set the demonym step compares against.
   */
  readonly demonymAliasByForm: ReadonlyMap<string, readonly string[]>;
  /** Multi-word entities, used by the >64-letter clipped-prefix fallback. */
  readonly multiWordEntities: readonly KnownEntity[];
  /**
   * `"indexed"` (default) uses the tables above; `"linear"` delegates to
   * {@link canonicalizeSurface} and exists so parity tests can compare the two
   * resolvers through the identical document pipeline.
   */
  readonly strategy: "indexed" | "linear";
}

/** Options for {@link buildSurfaceResolutionIndex}. */
export interface SurfaceResolutionIndexOptions {
  /** `"linear"` builds the untouched-cascade reference index. */
  strategy?: "indexed" | "linear";
}

/**
 * Append one id to a form bucket.
 *
 * Buckets are arrays, not `Set`s: almost every form belongs to exactly one
 * entity, so the single-entry fast path avoids 20k hash-table allocations per
 * build. De-duplication stays exact (a repeated id must never look ambiguous).
 */
interface FormIndexMutation {
  map: Map<string, string[]>;
  key: string;
  created: boolean;
}

function addToFormIndex(
  index: Map<string, string[]>,
  form: string,
  entityId: string,
  log?: FormIndexMutation[],
): void {
  if (form.length === 0) return;
  const bucket = index.get(form);
  if (bucket === undefined) {
    index.set(form, [entityId]);
    log?.push({ map: index, key: form, created: true });
    return;
  }
  if (bucket.length === 1) {
    if (bucket[0] !== entityId) {
      bucket.push(entityId);
      log?.push({ map: index, key: form, created: false });
    }
    return;
  }
  if (!bucket.includes(entityId)) {
    bucket.push(entityId);
    log?.push({ map: index, key: form, created: false });
  }
}

function rollbackFormIndex(log: readonly FormIndexMutation[]): void {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const mutation = log[index] as FormIndexMutation;
    if (mutation.created) mutation.map.delete(mutation.key);
    else mutation.map.get(mutation.key)?.pop();
  }
}

/** Applies one entity's name/alias forms to a surface index (shared build + overlay). */
function addEntityToSurfaceIndex(
  index: SurfaceResolutionIndex,
  entity: KnownEntity,
  log?: FormIndexMutation[],
): void {
  const id = entity.id;
  const nameForms = nameFormsFor(entity.name);
  const normalizedName = entity.normalizedName;
  if (normalizedName.length > 0) addToFormIndex(index.exactByForm as Map<string, string[]>, normalizedName, id, log);
  if (nameForms.normalized.length > 0 && nameForms.normalized !== normalizedName) {
    addToFormIndex(index.exactByForm as Map<string, string[]>, nameForms.normalized, id, log);
  }
  for (const alias of entity.aliases ?? []) {
    const [declaredForm, plainForm] = aliasFormsFor(alias);
    addToFormIndex(index.declaredAliasByForm as Map<string, string[]>, declaredForm, id, log);
    addToFormIndex(index.demonymAliasByForm as Map<string, string[]>, plainForm, id, log);
  }
  if (nameForms.tokenCount < 2) return;
  (index.multiWordEntities as KnownEntity[]).push(entity);
  addToFormIndex(index.initialismByUpper as Map<string, string[]>, nameForms.allInitials, id, log);
  if (nameForms.contentInitials.length >= 2) {
    addToFormIndex(index.initialismByUpper as Map<string, string[]>, nameForms.contentInitials, id, log);
  }
  for (const prefix of nameForms.clippedPrefixes) {
    addToFormIndex(index.clippedPrefixEntities as Map<string, string[]>, prefix, id, log);
  }
}

/**
 * Name-derived index material. Every field is a pure function of one entity
 * `name` string, so it is memoised by that string: a 12-chunk coref batch sees
 * the same 2,000 names twelve times and pays for the tokeniser once.
 */
interface NameForms {
  /** `normalizeAutoEntityName(name)` — the step-1 form of `entity.name`. */
  readonly normalized: string;
  readonly tokenCount: number;
  /** `matchesAcronym`'s full initial chain ("MOCA"). */
  readonly allInitials: string;
  /** `matchesAcronym`'s connector-free chain ("MCA"). */
  readonly contentInitials: string;
  /** Clipped prefixes of the first token, `3..first.length - 2`. */
  readonly clippedPrefixes: readonly string[];
}

const NAME_FORMS_CACHE = new Map<string, NameForms>();
const MAX_NAME_FORMS_CACHE = 20_000;

/** Memoised {@link NameForms} for one name. Keys are immutable strings. */
function nameFormsFor(name: string): NameForms {
  const cached = NAME_FORMS_CACHE.get(name);
  if (cached !== undefined) return cached;
  const tokens = candidateTokens(name);
  const multiWord = tokens.length >= 2;
  const initials = multiWord ? tokens.map(firstInitial) : [];
  const content: string[] = [];
  const clippedPrefixes: string[] = [];
  if (multiWord) {
    for (let index = 0; index < tokens.length; index += 1) {
      if (!ACRONYM_CONNECTORS.has((tokens[index] as string).toLowerCase())) {
        content.push(initials[index] as string);
      }
    }
    const first = (tokens[0] as string).toLowerCase().replace(/[^\p{L}]/gu, "");
    const longest = Math.min(first.length - 2, MAX_INDEXED_PREFIX_LENGTH);
    for (let length = 3; length <= longest; length += 1) {
      clippedPrefixes.push(first.slice(0, length));
    }
  }
  const forms: NameForms = {
    normalized: normalizeAutoEntityName(name),
    tokenCount: tokens.length,
    allInitials: initials.join(""),
    contentInitials: content.join(""),
    clippedPrefixes,
  };
  if (NAME_FORMS_CACHE.size >= MAX_NAME_FORMS_CACHE) NAME_FORMS_CACHE.clear();
  NAME_FORMS_CACHE.set(name, forms);
  return forms;
}

const ALIAS_FORMS_CACHE = new Map<string, readonly [string, string]>();
const MAX_ALIAS_FORMS_CACHE = 20_000;

/**
 * The two alias normalisations the cascade uses, memoised by the alias string:
 * the article-stripped form steps 2 compares, and the plain form step 4
 * compares.
 */
function aliasFormsFor(alias: string): readonly [string, string] {
  const cached = ALIAS_FORMS_CACHE.get(alias);
  if (cached !== undefined) return cached;
  const forms = [
    normalizeAutoEntityName(stripLeadingArticle(cleanSurface(alias))),
    normalizeAutoEntityName(alias),
  ] as const;
  if (ALIAS_FORMS_CACHE.size >= MAX_ALIAS_FORMS_CACHE) ALIAS_FORMS_CACHE.clear();
  ALIAS_FORMS_CACHE.set(alias, forms);
  return forms;
}

/**
 * Compile one entity universe (plus optional caller alias table) into a
 * {@link SurfaceResolutionIndex}.
 *
 * The build is a single pass over `entities`: `O(|entities| × name length)` in
 * total, independent of document length. `resolveWithIndex()` then answers each
 * candidate surface with a handful of hash lookups instead of four linear
 * scans, which is the win the Wave 33 coref-batch benchmark pins (12 chunks ×
 * 2,000 entities + 2,000 aliases: ~2.5 s → ~85 ms, and ~20 ms with one index
 * shared across the batch).
 */
export function buildSurfaceResolutionIndex(
  entities: readonly KnownEntity[],
  aliases?: ReadonlyMap<string, string>,
  options: SurfaceResolutionIndexOptions = {},
): SurfaceResolutionIndex {
  const strategy = options.strategy ?? "indexed";
  const entityById = new Map<string, KnownEntity>();
  for (const entity of entities) {
    if (!entityById.has(entity.id)) entityById.set(entity.id, entity);
  }

  const exactByForm = new Map<string, string[]>();
  const aliasByForm = new Map<string, string[]>();
  const declaredAliasByForm = new Map<string, string[]>();
  const initialismByUpper = new Map<string, string[]>();
  const clippedPrefixEntities = new Map<string, string[]>();
  const demonymAliasByForm = new Map<string, string[]>();
  const multiWordEntities: KnownEntity[] = [];

  const index: SurfaceResolutionIndex = {
    entities,
    entityById,
    ...(aliases !== undefined ? { aliases } : {}),
    exactByForm,
    aliasByForm,
    declaredAliasByForm,
    initialismByUpper,
    clippedPrefixEntities,
    demonymAliasByForm,
    multiWordEntities,
    strategy,
  };
  if (strategy === "indexed") {
    for (const entity of entities) addEntityToSurfaceIndex(index, entity);

    // Step 2's scan branch is bounded by the caller in the linear cascade; keep
    // the same bound so a 50k-key alias table never pays for a 50k-entry index.
    if (aliases !== undefined && aliases.size > 0 && aliases.size <= MAX_SCANNED_ALIAS_KEYS) {
      for (const [key, id] of aliases) {
        if (typeof id !== "string" || id.length === 0) continue;
        addToFormIndex(aliasByForm, aliasFormsFor(key)[0], id);
      }
    }
  }
  return index;
}

export interface SubjectMentionCompileBase {
  readonly cleanedEntities: KnownEntity[];
  readonly index: SurfaceResolutionIndex;
  readonly terms: SearchTerm[];
  readonly termsSeen: Set<string>;
  readonly seenIds: Set<string>;
  readonly seenNames: Set<string>;
}

const COMPILE_BASE_CACHE = new WeakMap<object, SubjectMentionCompileBase>();

/**
 * Builds (once per known-entity array) the scope-level surface index and
 * search terms shared by every per-document mention compile.
 */
export function getSubjectMentionCompileBase(
  knownEntities: readonly KnownEntity[],
): SubjectMentionCompileBase {
  const cached = COMPILE_BASE_CACHE.get(knownEntities);
  if (cached !== undefined) return cached;
  const cleanedEntities: KnownEntity[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const entity of knownEntities) {
    if (typeof entity.id !== "string" || entity.id.length === 0) continue;
    if (entity.normalizedName.length < 2) continue;
    if (seenIds.has(entity.id)) continue;
    seenIds.add(entity.id);
    seenNames.add(entity.normalizedName);
    seenNames.add(normalizeAutoEntityName(entity.name));
    cleanedEntities.push(entity);
  }
  const index = buildSurfaceResolutionIndex(cleanedEntities);
  const terms: SearchTerm[] = [];
  const termsSeen = new Set<string>();
  for (const entity of cleanedEntities) {
    addSearchTerm(entity.name, terms, termsSeen);
    addSearchTerm(entity.normalizedName, terms, termsSeen);
    for (const alias of entity.aliases ?? []) addSearchTerm(alias, terms, termsSeen);
  }
  const base: SubjectMentionCompileBase = {
    cleanedEntities,
    index,
    terms,
    termsSeen,
    seenIds,
    seenNames,
  };
  COMPILE_BASE_CACHE.set(knownEntities, base);
  return base;
}

/**
 * Collapse one indexed cascade step's candidate set, exactly as
 * {@link settleStep} does: empty ⇒ `null` (try the next step), two or more ⇒
 * sorted `ambiguous` (fail closed), one ⇒ resolved with `canonicalName`.
 */
function settleIndexed(
  ids: ReadonlySet<string> | readonly string[],
  matchedVia: "exact" | "alias" | "acronym" | "demonym",
  index: SurfaceResolutionIndex,
): CanonicalResolution | null {
  if (Array.isArray(ids)) {
    if (ids.length === 0) return null;
    if (ids.length === 1) return resolvedIndexed(ids[0] as string, matchedVia, index);
    // Buckets are de-duplicated on insert; collapse again so a repeated id can
    // never read as two candidates (which would fail closed spuriously).
    const unique = [...new Set(ids)];
    if (unique.length === 1) return resolvedIndexed(unique[0] as string, matchedVia, index);
    return ambiguous(unique.sort());
  }
  const set = ids as ReadonlySet<string>;
  if (set.size === 0) return null;
  if (set.size === 1) {
    return resolvedIndexed([...set][0] as string, matchedVia, index);
  }
  return ambiguous([...set].sort());
}

function resolvedIndexed(
  entityId: string,
  matchedVia: "exact" | "alias" | "acronym" | "demonym",
  index: SurfaceResolutionIndex,
): CanonicalResolution {
  const entity = index.entityById.get(entityId);
  if (entity === undefined) return { entityId, matchedVia };
  return { entityId, canonicalName: entity.name, matchedVia };
}

/**
 * {@link canonicalizeSurface}, answered from a pre-built
 * {@link SurfaceResolutionIndex}.
 *
 * Byte-identical to the linear cascade for every surface — same step order,
 * same fail-closed ambiguity, same `canonicalName` provenance — but each step
 * is a hash lookup instead of a scan over the whole entity universe.
 */
export function resolveWithIndex(
  surface: string,
  index: SurfaceResolutionIndex,
): CanonicalResolution {
  if (index.strategy === "linear") {
    return canonicalizeSurface(surface, index.entities, index.aliases);
  }

  const raw = cleanSurface(surface);
  if (raw.length === 0) return { ...EMPTY_RESOLUTION };
  const withoutArticle = stripLeadingArticle(raw);
  const norm = normalizeAutoEntityName(withoutArticle);
  if (norm.length === 0) return { ...EMPTY_RESOLUTION };

  // 1) exact normalized match
  const exactForm = index.exactByForm.get(norm);
  if (exactForm !== undefined) {
    const exact = settleIndexed(exactForm, "exact", index);
    if (exact !== null) return exact;
  }

  // 2) alias — the caller map by direct key, then by normalized key (small
  // maps only), then the entity-declared aliases.
  const aliasIds = new Set<string>();
  const rawNorm = normalizeAutoEntityName(raw);
  const mappedDirect =
    index.aliases?.get(norm) ?? (rawNorm.length > 0 ? index.aliases?.get(rawNorm) : undefined);
  if (typeof mappedDirect === "string" && mappedDirect.length > 0) aliasIds.add(mappedDirect);
  for (const id of index.aliasByForm.get(norm) ?? []) aliasIds.add(id);
  for (const id of index.declaredAliasByForm.get(norm) ?? []) aliasIds.add(id);
  const alias = settleIndexed(aliasIds, "alias", index);
  if (alias !== null) return alias;

  // 3) acronym / clipped prefix — multi-word candidates only
  const acronymRaw = cleanSurface(withoutArticle);
  const cleaned = stripLeadingArticle(acronymRaw);
  if (cleaned.length >= 2) {
    const acronymIds = new Set<string>();
    const upper = cleaned.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();
    const letters = upper.replace(/[^\p{L}]/gu, "");
    if (letters.length >= 2 && letters.length <= 8) {
      for (const id of index.initialismByUpper.get(upper) ?? []) acronymIds.add(id);
    }
    const words = cleaned.split(/\s+/u).filter((word) => word.length > 0);
    if (words.length === 1) {
      const word = (words[0] as string)
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}]/gu, "");
      if (word.length >= 3 && (cleaned !== acronymRaw || word.length <= 5)) {
        if (word.length > MAX_INDEXED_PREFIX_LENGTH) {
          // A first token longer than the indexed range: sweep the multi-word
          // candidates with the reference test itself. Same answer, and it only
          // ever runs for a >64-letter single-word surface.
          for (const entity of index.multiWordEntities) {
            if (matchesAcronym(withoutArticle, entity.name)) acronymIds.add(entity.id);
          }
        } else {
          for (const id of index.clippedPrefixEntities.get(word) ?? []) acronymIds.add(id);
        }
      }
    }
    const acronym = settleIndexed(acronymIds, "acronym", index);
    if (acronym !== null) return acronym;
  }

  // 4) demonym / gentilic — capitalized surfaces only
  if (UPPER_CHAR.test(withoutArticle)) {
    const bases = expandDemonymBase(withoutArticle);
    if (bases.length > 0) {
      const demonymIds = new Set<string>();
      for (const base of bases) {
        // Name forms come from the same `entityNameForms()` set step 1 indexed;
        // the alias half keeps its own plain-normalized bucket.
        for (const id of index.exactByForm.get(base) ?? []) demonymIds.add(id);
        for (const id of index.demonymAliasByForm.get(base) ?? []) demonymIds.add(id);
      }
      const demonym = settleIndexed(demonymIds, "demonym", index);
      if (demonym !== null) return demonym;
    }
  }

  // 5) unresolved
  return { ...EMPTY_RESOLUTION };
}

// ---------------------------------------------------------------------------
// 5) Mention classification
// ---------------------------------------------------------------------------

/** Copulas / predicate verbs that can directly follow a grammatical subject. */
const SUBJECT_PREDICATES: ReadonlySet<string> = new Set([
  "is", "was", "were", "are", "am", "be", "been", "being", "has", "had", "have",
  "founded", "directed", "authored", "created", "developed", "announced",
  "reported", "owned", "located", "born", "served", "led", "became", "received",
  "won", "died", "built", "designed", "published", "released", "acquired",
  "operates", "produces", "governs", "regulates", "hat", "war", "ist", "gründete",
]);

/**
 * Finite clause verbs. A mention with one of these *before* it in its clause is
 * no longer the subject, so the subject-position rule stops applying.
 */
const CLAUSE_VERBS: ReadonlySet<string> = new Set([
  ...SUBJECT_PREDICATES,
  "wrote", "made", "joined", "left", "launched", "sold", "bought", "ran", "runs",
  "works", "worked", "said", "says", "told", "claims", "argues", "shows",
  "noted", "named", "appointed", "elected", "hired", "moved", "returned",
  "visited", "attended", "graduated", "studied", "teaches", "taught", "married",
  "divorced", "includes", "include", "included", "contains", "contained",
  "featured", "features", "lists", "hosts", "hosted", "houses", "held", "holds",
  "began", "begins", "started", "starts", "opened", "opens", "closed", "closes",
  "spent", "raised", "grew", "grows", "covers", "depicts", "donated", "lent",
  "exhibited", "collects", "collected", "wurde", "wurden", "sind", "gegründet",
  "eröffnet", "übernahm", "ubernahm", "kaufte", "baute",
]);

/** Determiners skipped when looking for the last content word of a prefix. */
const DETERMINERS: ReadonlySet<string> = new Set([
  "the", "a", "an", "this", "that", "these", "those", "its", "their", "his",
  "her", "our", "your", "my", "der", "die", "das", "den", "dem", "des", "ein",
  "eine", "einen", "einem", "einer", "eines", "seine", "seinen", "ihre", "ihren",
]);

/**
 * Prefix-tail words that make a mention an object rather than a subject:
 * "works **by** X", "the exhibition **at** the X".
 */
const PREFIX_TAIL_BLOCKERS: ReadonlySet<string> = new Set([
  "by", "in", "of", "with", "from", "at", "on", "for", "to", "about", "and",
  "or", "but", "via", "per", "into", "onto", "near", "under", "over", "among",
  "between", "nach", "von", "bei", "mit", "für", "fur", "über", "uber", "aus",
  "im", "am", "zum", "zur", "als", "und", "oder", "aber", "including", "like",
]);

/** Clause separators; a new clause restarts the subject-position window. */
const CLAUSE_SEPARATOR_CHARS: ReadonlyArray<string> = [",", ";", ":", "—", "–"];
const CLAUSE_CONJUNCTIONS = /\b(?:and|but|which|who|whom|whose|where|while|although|because|unless|und|aber|wobei)\b/giu;

/** Patient / object position right after a transitive relation verb. */
const RELATION_VERB_BEFORE =
  /(?:founded|directed|written|produced|owned|built|designed|published|released|created|developed|announced|reported|acquired|authored|led|governed|operated|born|married|located|served|gründete|gegründet|eröffnet|ubernahm|übernahm|kaufte)\s+(?:by|in|to|of|from|at|von|bei|mit)\s*(?:the\s+|a\s+|an\s+|der\s+|die\s+|das\s+)?$/iu;

/** Kinship / part-of nouns that also introduce a patient ("daughter of X"). */
const NOUN_RELATION_BEFORE =
  /(?:daughter|son|capital|subsidiary|part|member|parent|sister|brother|wife|husband|child|founder|director|author|creator|owner|home|seat|headquarters|tochter|sohn|hauptstadt|teil|mitglied)\s+(?:of|in|to|at|von|der|des)\s*(?:the\s+|a\s+|an\s+|der\s+|die\s+|das\s+)?$/iu;

/** Index right after the last clause separator before `localStart`. */
function clauseStartBefore(text: string, localStart: number): number {
  const head = text.slice(0, localStart);
  let start = 0;
  for (const separator of CLAUSE_SEPARATOR_CHARS) {
    const index = head.lastIndexOf(separator);
    if (index !== -1) start = Math.max(start, index + 1);
  }
  const dash = head.lastIndexOf(" - ");
  if (dash !== -1) start = Math.max(start, dash + 3);
  const paren = head.lastIndexOf("(");
  if (paren !== -1) start = Math.max(start, paren + 1);
  CLAUSE_CONJUNCTIONS.lastIndex = 0;
  for (const match of head.matchAll(CLAUSE_CONJUNCTIONS)) {
    const end = (match.index ?? 0) + match[0].length;
    if (end > start) start = end;
  }
  return start;
}

/** True when the clause prefix already contains a finite verb. */
function containsClauseVerb(prefix: string): boolean {
  for (const token of prefix.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token.length === 0) continue;
    if (CLAUSE_VERBS.has(token)) return true;
  }
  return false;
}

/** True when the prefix's last content word is a preposition/conjunction. */
function endsWithPreposition(prefix: string): boolean {
  const tokens = prefix.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index] as string;
    if (DETERMINERS.has(token)) continue;
    return PREFIX_TAIL_BLOCKERS.has(token);
  }
  return false;
}

/** The word that directly follows a mention, if any. */
function followingWord(text: string, localEnd: number): string {
  let index = localEnd;
  while (index < text.length && /[\s"'“”‘’)\]}]/u.test(text[index] as string)) index += 1;
  const match = /^([\p{L}][\p{L}'-]*)/u.exec(text.slice(index, index + 24));
  return match ? (match[1] as string).toLowerCase() : "";
}

/**
 * Classify one mention inside its sentence.
 *
 * `"primary"` — the passage is *about* this name:
 *  - it is the document title/heading sentence;
 *  - its normalized name is one of the query/relation arguments;
 *  - it stands in the subject position of its clause (near the clause head,
 *    no finite clause-verb and no preposition before it, `localStart <= 48`);
 *  - it is directly followed by a copula/predicate verb;
 *  - it is the patient of a transitive relation verb (`founded by <X>`,
 *    `directed by <X>`, `located in <X>`, `daughter of <X>`).
 *
 * `"explicit"` — the full canonical name appears outside those positions.
 * `"incidental"` — an alias / acronym / demonym / background occurrence.
 */
export function classifyMention(
  sentence: SentenceSpan,
  localStart: number,
  localEnd: number,
  entity: KnownEntity,
  isTitleSentence: boolean,
  relationArguments?: ReadonlySet<string>,
): MentionClass {
  if (isTitleSentence) return "primary";
  if (relationArguments && relationArguments.has(entity.normalizedName)) return "primary";

  const text = sentence.text;
  const surface = text.slice(localStart, localEnd);

  // Subject position inside the current clause.
  const clauseStart = clauseStartBefore(text, localStart);
  const prefix = text.slice(clauseStart, localStart).trim();
  if (localStart <= 48 && prefix.length <= 48) {
    if (!containsClauseVerb(prefix) && !endsWithPreposition(prefix)) return "primary";
  }

  // Subject followed directly by a predicate ("MOCA was founded …").
  const next = followingWord(text, localEnd);
  if (next.length > 0 && SUBJECT_PREDICATES.has(next)) return "primary";

  // Patient / object of a relation verb or kinship/part-of noun.
  const before = text.slice(Math.max(0, localStart - 64), localStart);
  if (RELATION_VERB_BEFORE.test(before) || NOUN_RELATION_BEFORE.test(before)) return "primary";

  // Full canonical name anywhere else in the sentence is still fully explicit.
  const surfaceForm = normalizeAutoEntityName(surface);
  if (surfaceForm.length > 0 && entityNameForms(entity).includes(surfaceForm)) return "explicit";

  return "incidental";
}

// ---------------------------------------------------------------------------
// 6) Document scan
// ---------------------------------------------------------------------------

/** Lowercases per code point, keeping UTF-16 length so offsets stay valid. */
function lowerSameLength(text: string): string {
  let out = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    out += lower.length === char.length ? lower : char;
  }
  return out;
}

/** True when `[start, end)` is not glued to a surrounding word character. */
function atWordBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? (text[start - 1] as string) : "";
  const after = end < text.length ? (text[end] as string) : "";
  if (before.length > 0 && WORD_CHAR.test(before)) return false;
  if (after.length > 0 && WORD_CHAR.test(after)) return false;
  return true;
}

/** Capitalised / all-caps tokens: acronyms, demonyms and clipped prefixes. */
const CAPITALIZED_TOKEN = /\p{Lu}[\p{L}\p{N}'’]*/gu;

interface CandidateSpan {
  start: number;
  end: number;
}

interface SearchTerm {
  needle: string;
}

/** Collects the bounded, deduplicated surface forms worth searching for. */
function addSearchTerm(
  term: string,
  terms: SearchTerm[],
  seen: Set<string>,
): void {
  if (terms.length >= MAX_SEARCH_TERMS) return;
  const cleaned = term.trim();
  if (cleaned.length < 2) return;
  const needle = lowerSameLength(cleaned);
  if (needle.trim().length < 2) return;
  if (seen.has(needle)) return;
  seen.add(needle);
  terms.push({ needle });
}

function buildSearchTerms(
  entities: readonly KnownEntity[],
  aliases?: ReadonlyMap<string, string>,
): SearchTerm[] {
  const terms: SearchTerm[] = [];
  const seen = new Set<string>();
  for (const entity of entities) {
    addSearchTerm(entity.name, terms, seen);
    addSearchTerm(entity.normalizedName, terms, seen);
    for (const alias of entity.aliases ?? []) addSearchTerm(alias, terms, seen);
  }
  if (aliases) {
    for (const key of aliases.keys()) addSearchTerm(key, terms, seen);
  }
  return terms;
}

interface CompileContext {
  entityById: ReadonlyMap<string, KnownEntity>;
  index: SurfaceResolutionIndex;
  relationArguments?: ReadonlySet<string>;
  evidenceId?: string;
  terms: readonly SearchTerm[];
}

/** Collects candidate spans for one sentence: names, then capitalised tokens. */
function collectCandidates(
  sentenceText: string,
  terms: readonly SearchTerm[],
): CandidateSpan[] {
  const candidates: CandidateSpan[] = [];
  const dedupe = new Set<string>();
  const push = (start: number, end: number): void => {
    if (candidates.length >= MAX_CANDIDATES_PER_SENTENCE) return;
    if (end - start < 2 || end > sentenceText.length) return;
    const key = `${start}:${end}`;
    if (dedupe.has(key)) return;
    dedupe.add(key);
    candidates.push({ start, end });
  };

  const lower = lowerSameLength(sentenceText);
  for (const term of terms) {
    if (candidates.length >= MAX_CANDIDATES_PER_SENTENCE) break;
    const needle = term.needle;
    let from = 0;
    while (from <= lower.length - needle.length) {
      const index = lower.indexOf(needle, from);
      if (index === -1) break;
      const end = index + needle.length;
      if (atWordBoundary(sentenceText, index, end)) push(index, end);
      from = index + 1;
    }
  }

  for (const match of sentenceText.matchAll(CAPITALIZED_TOKEN)) {
    if (candidates.length >= MAX_CANDIDATES_PER_SENTENCE) break;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    push(start, end);
  }

  return candidates;
}

/** Sorts, resolves and classifies one sentence's candidates. */
function collectMentions(
  sentenceText: string,
  sentenceIndex: number,
  baseOffset: number,
  isTitleSentence: boolean,
  context: CompileContext,
): SubjectMention[] {
  const candidates = collectCandidates(sentenceText, context.terms);
  candidates.sort((a, b) => a.start - b.start || b.end - a.end || a.end - b.end);
  const span: SentenceSpan = {
    index: sentenceIndex,
    text: sentenceText,
    startOffset: baseOffset,
    endOffset: baseOffset + sentenceText.length,
  };
  const found: SubjectMention[] = [];
  const seen = new Set<string>();
  let lastEnd = -1;
  for (const candidate of candidates) {
    if (candidate.start < lastEnd) continue;
    const surface = sentenceText.slice(candidate.start, candidate.end);
    const resolution = resolveWithIndex(surface, context.index);
    const entityId = resolution.entityId;
    const matchedVia = resolution.matchedVia;
    if (entityId === null || matchedVia === "ambiguous" || matchedVia === "unresolved") continue;
    const entity = context.entityById.get(entityId);
    if (!entity) continue;
    const key = `${sentenceIndex}:${baseOffset + candidate.start}:${entityId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lastEnd = candidate.end;
    found.push({
      sentenceIndex,
      startOffset: baseOffset + candidate.start,
      endOffset: baseOffset + candidate.end,
      entityId,
      surface,
      normalizedSurface: normalizeAutoEntityName(surface),
      mentionClass: classifyMention(
        span,
        candidate.start,
        candidate.end,
        entity,
        isTitleSentence,
        context.relationArguments,
      ),
      sentenceText,
      matchedVia,
      ...(context.evidenceId !== undefined ? { evidenceId: context.evidenceId } : {}),
    });
  }
  return found;
}

/**
 * Scan one document and return its resolved subject mentions.
 *
 * Every candidate is canonicalised; ambiguous and unresolved surfaces are
 * dropped (fail closed), so an acronym that two in-scope entities both claim
 * contributes no edge. Output is sorted by
 * `(sentenceIndex, startOffset, endOffset DESC, entityId)` and deduplicated by
 * `(sentenceIndex, startOffset, entityId)`.
 *
 * When `title` is supplied and no sentence of `text` *is* that title, the title
 * is scanned as a synthetic title sentence at `sentenceIndex === -1` (offsets
 * relative to `title`), so headings never force body offsets to shift.
 */
export function compileSubjectMentions(input: CompileSubjectMentionsInput): SubjectMention[] {
  const text = typeof input.text === "string" ? input.text : "";
  if (text.trim().length === 0) return [];
  const entities = input.entities ?? [];
  if (entities.length === 0) return [];

  const base = input.compileBase;
  let context: CompileContext;
  let rollback = (): void => {};
  if (base !== undefined && entities.length >= base.cleanedEntities.length) {
    const autoEntities = entities.slice(base.cleanedEntities.length);
    const formLog: FormIndexMutation[] = [];
    const addedEntityIds: string[] = [];
    const multiWordBefore = base.index.multiWordEntities.length;
    for (const entity of autoEntities) {
      if (!base.index.entityById.has(entity.id)) {
        (base.index.entityById as Map<string, KnownEntity>).set(entity.id, entity);
        addedEntityIds.push(entity.id);
      }
      addEntityToSurfaceIndex(base.index, entity, formLog);
    }
    const mutableIndex = base.index as {
      aliases?: ReadonlyMap<string, string>;
      strategy: "indexed" | "linear";
    };
    const previousAliases = mutableIndex.aliases;
    mutableIndex.aliases = input.aliases;
    if (input.aliases !== undefined && input.aliases.size > 0 && input.aliases.size <= MAX_SCANNED_ALIAS_KEYS) {
      for (const [key, id] of input.aliases) {
        if (typeof id !== "string" || id.length === 0) continue;
        addToFormIndex(base.index.aliasByForm as Map<string, string[]>, aliasFormsFor(key)[0], id, formLog);
      }
    }
    let terms: readonly SearchTerm[] = base.terms;
    if (base.terms.length < MAX_SEARCH_TERMS) {
      const built = [...base.terms];
      const seen = new Set(base.termsSeen);
      for (const entity of autoEntities) {
        addSearchTerm(entity.name, built, seen);
        addSearchTerm(entity.normalizedName, built, seen);
        for (const alias of entity.aliases ?? []) addSearchTerm(alias, built, seen);
      }
      if (input.aliases !== undefined) {
        for (const key of input.aliases.keys()) addSearchTerm(key, built, seen);
      }
      terms = built;
    }
    rollback = (): void => {
      rollbackFormIndex(formLog);
      for (const id of addedEntityIds) (base.index.entityById as Map<string, KnownEntity>).delete(id);
      (base.index.multiWordEntities as KnownEntity[]).length = multiWordBefore;
      mutableIndex.aliases = previousAliases;
    };
    context = {
      entityById: base.index.entityById,
      index: base.index,
      terms,
      ...(input.relationArguments !== undefined ? { relationArguments: input.relationArguments } : {}),
      ...(input.evidenceId !== undefined ? { evidenceId: input.evidenceId } : {}),
    };
  } else {
    const entityById = new Map<string, KnownEntity>();
    for (const entity of entities) entityById.set(entity.id, entity);
    context = {
      entityById,
      // One index per document: the whole candidate scan then runs on hash
      // lookups instead of four full scans over `entities` per token.
      index: input.index ?? buildSurfaceResolutionIndex(entities, input.aliases),
      terms: buildSearchTerms(entities, input.aliases),
      ...(input.relationArguments !== undefined ? { relationArguments: input.relationArguments } : {}),
      ...(input.evidenceId !== undefined ? { evidenceId: input.evidenceId } : {}),
    };
  }

  try {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    const titleNorm = title.length > 0 ? normalizeAutoEntityName(title) : "";
    const mentions: SubjectMention[] = [];
    let titleMatched = false;
    const sentences = splitIntoSentences(text);
    for (const sentence of sentences) {
      if (sentence.index >= MAX_SENTENCES) break;
      const isTitleSentence =
        titleNorm.length > 0 && normalizeAutoEntityName(sentence.text) === titleNorm;
      if (isTitleSentence) titleMatched = true;
      mentions.push(
        ...collectMentions(
          sentence.text,
          sentence.index,
          sentence.startOffset,
          isTitleSentence,
          context,
        ),
      );
    }

    if (titleNorm.length > 0 && !titleMatched) {
      mentions.push(...collectMentions(title, -1, 0, true, context));
    }

    mentions.sort(
      (a, b) =>
        a.sentenceIndex - b.sentenceIndex ||
        a.startOffset - b.startOffset ||
        b.endOffset - a.endOffset ||
        (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0),
    );

    const deduped: SubjectMention[] = [];
    const seen = new Set<string>();
    for (const mention of mentions) {
      const key = `${mention.sentenceIndex}:${mention.startOffset}:${mention.entityId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(mention);
    }
    return deduped;
  } finally {
    rollback();
  }
}

// ---------------------------------------------------------------------------
// 6b) Retrieval-grade entity universe (Wave 33 §1.1)
// ---------------------------------------------------------------------------

/**
 * Options for {@link extractMentionAutoEntities}.
 *
 * All three are pure data: no model, no clock, no I/O. The same `(text, title,
 * scopeDictionary, filter lists)` tuple always yields the same candidates.
 */
export interface MentionAutoEntityOptions {
  /**
   * Document title / heading the caller already knows (for example a parsed
   * `doc.title`). Markdown `# Heading` lines and a structurally title-shaped
   * first line of `text` are read automatically, so the tier ladder's
   * `"${doc.title}. ${doc.text}"` packing needs nothing extra.
   */
  title?: string;
  /**
   * Normalized names the scope already knows: curated `entities` plus the
   * extractor's own `auto_entity_stats`. A sentence-start candidate found here
   * is witnessed — the corpus itself already treats it as a name.
   */
  scopeDictionary?: ReadonlySet<string>;
  /**
   * Witnessed sentence-start promotion (default `true`). `false` reproduces the
   * pre-Wave-33 behaviour exactly, which is what the positive control's
   * red-proof measures.
   */
  enableWitnessedSentenceStart?: boolean;
}

/** Bounded sentence-start scan; one document never pays for a whole corpus. */
const MAX_WITNESSED_SENTENCE_START = 96;
/** A witnessed sentence-start token is a weaker mention than a title span. */
const WITNESSED_SENTENCE_START_WEIGHT = 0.95;
/** A single capitalized word, as used by the strict visual extractor. */
const SINGLE_WORD_CAPITALIZED = /\p{Lu}[\p{L}\p{N}'’\-]*/gu;
/** Cap on the head of a document scanned for headings/title witnesses. */
const MAX_HEADING_SCAN_CHARS = 20_000;
const MAX_TITLE_WITNESS_CHARS = 90;
const MAX_TITLE_WITNESS_WORDS = 10;
/**
 * A dot-terminated single-word title prefix: `"Zephyr. It is a propulsion…"`,
 * the shape the tier ladder produces when it packs `"${doc.title}. ${doc.text}"`
 * into one `content` string.
 */
const DOT_TERMINATED_TITLE_PREFIX = /^\s*(\p{Lu}[\p{L}\p{N}'’\-]+)\.\s+\p{Lu}/u;

/**
 * Normalized name of a `"Title. Body…"` prefix, or `null`.
 *
 * A single capitalized word followed by a full stop *and the start of a new
 * sentence* is a title, not prose — but only when the token could be a name at
 * all. Every rejection here is a shape that ends a sentence far more often than
 * it names something: abbreviations (`"Dr."`, `"St."`, `"Sept."`), contractions,
 * speech fillers (`"Yeah."`), discourse markers (`"However."`, `"Yesterday."`),
 * universal single-word noise and retrieval stopwords. A normal sentence
 * (`"Zephyr was deployed to low earth orbit…"`) never matches: there is no full
 * stop after the first word.
 */
function dotTerminatedTitleName(text: string): string | null {
  const match = DOT_TERMINATED_TITLE_PREFIX.exec(text);
  if (!match) return null;
  const token = match[1] as string;
  if (token.length < 3) return null;
  const folded = token.normalize("NFC").toLowerCase();
  if (ABBREVIATIONS.has(folded)) return null;
  if (isContractionAutoEntity(token)) return null;
  if (SPEECH_FILLER_WORDS.has(folded)) return null;
  if (DISCOURSE_MARKER_WORDS.has(folded)) return null;
  if (isNoiseAutoEntity(token)) return null;
  if (isRetrievalStopword(folded)) return null;
  const normalized = normalizeAutoEntityName(token);
  if (normalized.length < 3 || normalized.includes(" ")) return null;
  return normalized;
}

/**
 * Normalized single-word names a heading or title witnesses.
 *
 * Reads the caller's `title` plus every Markdown heading line in the head of
 * the document, plus a first non-empty line that is structurally a title (short,
 * no sentence punctuation, not several sentences) — the same shape
 * `readTitle()` uses inside the strict extractor.
 */
function collectHeadingWitnessNames(text: string, title?: string): Set<string> {
  const names = new Set<string>();
  const addSurface = (surface: string): void => {
    for (const match of surface.matchAll(SINGLE_WORD_CAPITALIZED)) {
      const normalized = normalizeAutoEntityName(match[0]);
      if (normalized.length >= 2 && !normalized.includes(" ")) names.add(normalized);
    }
  };
  if (typeof title === "string" && title.trim().length > 0) addSurface(title);

  // `"Zephyr. It is a propulsion module…"` — the packed `"${title}. ${text}"`
  // shape a tier-ladder document has; `readTitle()` rejects it (`". Uppercase"`
  // reads as several sentences), so it is recognised explicitly here.
  const dotTitle = dotTerminatedTitleName(text);
  if (dotTitle !== null) names.add(dotTitle);

  const head =
    text.length > MAX_HEADING_SCAN_CHARS ? text.slice(0, MAX_HEADING_SCAN_CHARS) : text;
  let firstLine = "";
  for (const line of head.split("\n")) {
    if (firstLine.length === 0 && line.trim().length > 0) firstLine = line.trim();
    const heading = /^[ \t]{0,3}#{1,6}[ \t]+(.+)$/u.exec(line);
    if (heading) addSurface((heading[1] as string).trim());
  }
  if (firstLine.length > 0 && firstLine.length <= MAX_TITLE_WITNESS_CHARS) {
    const words = firstLine.split(/\s+/u).filter((word) => word.length > 0);
    const titleShaped =
      words.length > 0 &&
      words.length <= MAX_TITLE_WITNESS_WORDS &&
      !/[.!?。！？]$/u.test(firstLine) &&
      !/[.!?。！？]\s+\p{Lu}/u.test(firstLine);
    if (titleShaped) addSurface(firstLine);
  }
  return names;
}

/** True when `[start, end)` is not glued to a neighbouring word or clitic. */
function isStandaloneToken(text: string, start: number, end: number): boolean {
  if (!atWordBoundary(text, start, end)) return false;
  const before = start > 0 ? (text[start - 1] as string) : "";
  if (before === "'" || before === "’" || before === "-") return false;
  const after = end < text.length ? (text[end] as string) : "";
  if (after === "'" || after === "’" || after === "-") return false;
  return true;
}

/**
 * Retrieval-grade candidate entities for L1 `subject_mentions` (Wave 33 §1.1).
 *
 * The visual graph and L1 retrieval want opposite tolerances from one signal.
 * `extractAutoEntities()` stays strictly visual — a single-word token that only
 * opens a sentence is hull noise there — but a multi-hop bridge is exactly that
 * shape: `"Zephyr"` heads one passage and recurs mid-sentence in another. This
 * helper therefore starts from **every** strict candidate (multi-word spans,
 * acronyms, codes, titles and mid-sentence proper nouns are preserved
 * verbatim) and *adds* sentence-start single-word candidates that carry an
 * independent capitalisation witness:
 *
 *  - **(a) mid-sentence repeat** — the token also occurs capitalized inside a
 *    sentence of the same document;
 *  - **(b) title / heading** — the token appears in the supplied `title`, a
 *    Markdown heading, a structurally title-shaped first line, or the
 *    dot-terminated single-word title prefix a packed
 *    `"${doc.title}. ${doc.text}"` document starts with (`"Zephyr. It is a
 *    propulsion module…"`). A candidate witnessed this way keeps
 *    `isTitle: true`, exactly like a strict title mention.
 *  - **(c) scope dictionary** — the scope already knows the normalized name
 *    (`entities` or `auto_entity_stats`).
 *
 * Rejection rules, in order:
 *
 *  1. contractions (`"I've"`, `"It's"`, `"Don't"`, …) are rejected **always**;
 *  2. speech fillers (`"Yeah"`, `"Okay"`, `"Well"`, …) are rejected **always**,
 *     even with a witness, because dialogue repeats them legitimately;
 *  3. any other universal single-word noise (`"Yesterday"`, `"Something"`, …)
 *     is rejected unless it is a discourse marker;
 *  4. discourse markers (`"However"`, `"Meanwhile"`, `"But"`, …) need a
 *     **dictionary or title** witness — a mid-sentence repeat alone is prose;
 *  5. everything else needs any one witness. No witness anywhere ⇒ rejected,
 *     which is what keeps junk hubs out of the retrieval graph.
 *
 * Deterministic by construction: the strict candidates keep their order and the
 * witnessed additions are appended sorted by normalized name, so repeated runs
 * produce byte-identical output.
 */
export function extractMentionAutoEntities(
  content: string,
  options: MentionAutoEntityOptions = {},
): AutoEntityMention[] {
  const text = typeof content === "string" ? content : "";
  const base = extractAutoEntities(text);
  if (options.enableWitnessedSentenceStart === false) return base;
  if (text.trim().length === 0) return base;

  const seen = new Set(base.map((mention) => mention.normalizedName));
  const headingNames = collectHeadingWitnessNames(text, options.title);
  const dictionary = options.scopeDictionary;
  const additions: AutoEntityMention[] = [];
  let scanned = 0;

  for (const match of text.matchAll(SINGLE_WORD_CAPITALIZED)) {
    if (scanned >= MAX_WITNESSED_SENTENCE_START) break;
    const token = match[0];
    if (token.length < 2) continue;
    const start = match.index ?? 0;
    const end = start + token.length;
    if (!isSentenceStartAt(text, start)) continue;
    if (!isStandaloneToken(text, start, end)) continue;
    scanned += 1;

    const normalizedName = normalizeAutoEntityName(token);
    if (normalizedName.length < 2 || normalizedName.includes(" ")) continue;
    if (seen.has(normalizedName)) continue;
    // Rule 1: contractions are clauses, never names.
    if (isContractionAutoEntity(token)) continue;
    // Rule 2: speech fillers are rejected even with a witness.
    if (SPEECH_FILLER_WORDS.has(normalizedName)) continue;
    const discourse = DISCOURSE_MARKER_WORDS.has(normalizedName);
    // Rule 3: remaining universal noise (months, metadata, generic adjectives)
    // has no retrieval value; only the discourse set may be re-admitted.
    if (!discourse && isNoiseAutoEntity(token)) continue;

    const titleWitness = headingNames.has(normalizedName);
    const dictionaryWitness = dictionary?.has(normalizedName) === true;
    if (discourse) {
      // Rule 4: a discourse marker needs a second, independent witness.
      if (!titleWitness && !dictionaryWitness) continue;
    } else if (
      !titleWitness &&
      !dictionaryWitness &&
      // Rule 5: witness (a), a capitalized mid-sentence repeat.
      countMidSentenceCapitalized(text, token) === 0
    ) {
      continue;
    }

    seen.add(normalizedName);
    additions.push({
      normalizedName,
      displayName: token,
      weight: WITNESSED_SENTENCE_START_WEIGHT,
      // A title/heading witness makes the token structurally what the passage
      // is *about*, so it keeps the strict extractor's title flag.
      isTitle: titleWitness,
    });
  }

  if (additions.length === 0) return base;
  additions.sort((a, b) =>
    a.normalizedName < b.normalizedName ? -1 : a.normalizedName > b.normalizedName ? 1 : 0,
  );
  return [...base, ...additions];
}

// ---------------------------------------------------------------------------
// 7) Hop-expansion ordering
// ---------------------------------------------------------------------------

/**
 * Split mentions into hop-expansion seeds, best first.
 *
 * `preferred` holds every `primary` mention (in input order) followed by every
 * `explicit` one; `fallback` holds `incidental` mentions. Expand from
 * `preferred` and only touch `fallback` once those seeds are exhausted, so a
 * parenthetical never outranks the passage's actual subject.
 */
export function prioritizeMentionBridges(mentions: readonly SubjectMention[]): {
  preferred: SubjectMention[];
  fallback: SubjectMention[];
} {
  const primary: SubjectMention[] = [];
  const explicit: SubjectMention[] = [];
  const incidental: SubjectMention[] = [];
  for (const mention of mentions) {
    if (mention.mentionClass === "primary") primary.push(mention);
    else if (mention.mentionClass === "explicit") explicit.push(mention);
    else incidental.push(mention);
  }
  return { preferred: [...primary, ...explicit], fallback: incidental };
}
