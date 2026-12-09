/**
 * Zero-LLM automatic entity extraction for the write path.
 *
 * LazyGraphRAG / HippoRAG-2 style: raw ingested evidence gets a cheap,
 * deterministic, bilingual (EN + DE) set of entity mentions so the recall graph
 * has structural edges even when nobody curated an `entities` / `entity_links`
 * row. Everything here is pure string work — no model call, no I/O — and is
 * bounded so one document costs well under a millisecond.
 *
 * The extractor prefers *structural* signals over statistics:
 *
 * 1. the document title / Markdown heading (weight 2.0) — a titled passage is
 *    almost always *about* that name, which is exactly the bridge a multi-hop
 *    question needs;
 * 2. contiguous proper-noun phrases ("Robert Zemeckis", "Back to the Future"),
 *    with interior connectors of/the/von/van/… allowed;
 * 3. acronyms and hyphenated / alphanumeric identifiers (`GDPR`, `IL-6`,
 *    `SARS-CoV-2`, `eu-central-1`).
 *
 * Diarised transcripts ("User: …", "Assistant: …") get one extra pass: speaker
 * roles, weekdays/months and conversational fillers are stripped from mention
 * heads, and a location preposition inside a span ("Aurora in Frankfurt")
 * yields both sides as separate mentions. Without it a LongMemEval-style
 * haystack grows fake hubs ("monday", "sure") that bridge unrelated sessions.
 *
 * Mentions are deduplicated by normalized name and capped at
 * {@link AUTO_ENTITY_LIMIT} so a hub word can never inflate one document's row
 * count.
 */

import { isRetrievalStopword } from "./stopwords.ts";

export interface AutoEntityMention {
  normalizedName: string;
  displayName: string;
  weight: number;
  isTitle: boolean;
}

/** Max mentions stored per document. */
export const AUTO_ENTITY_LIMIT = 24;

/** Only the head of a document is scanned; entity bridges live there. */
const MAX_CONTENT_CHARS = 20_000;
const MAX_TITLE_CHARS = 90;
const MAX_TITLE_WORDS = 10;
const MAX_PHRASE_WORDS = 6;
/** Candidate spans considered before ranking; bounds worst-case regex work. */
const MAX_PHRASE_CANDIDATES = 160;

const TITLE_WEIGHT = 2.0;
const ACRONYM_WEIGHT = 1.15;
const CODE_WEIGHT = 1.15;
const PHRASE_BASE_WEIGHT = 1.0;
const PHRASE_WORD_WEIGHT = 0.15;
/**
 * Synonym alias weight relative to the full name. A surname alias is a weaker
 * mention than the full multi-word name but still a real bridge: a later
 * passage that only says "Zemeckis" must reach the "Robert Zemeckis" node.
 */
const ALIAS_WEIGHT_PENALTY = 0.2;
/** Trailing name tokens too generic to stand as their own entity alias. */
const GENERIC_NAME_TAILS = new Set([
  "group",
  "company",
  "corporation",
  "university",
  "institute",
  "state",
  "city",
  "town",
  "river",
  "county",
  "national",
  "international",
  "department",
  "service",
  "services",
  "system",
  "systems",
  "school",
  "college",
  "agency",
  "council",
  "committee",
  "district",
  "region",
  "province",
  "republic",
  "kingdom",
  "empire",
  "party",
  "league",
  "team",
  "club",
  "bank",
  "station",
  "airport",
  "road",
  "street",
  "park",
]);

/** Interior connectors that may join two capitalized words into one name. */
const CONNECTOR_WORDS = new Set([
  "of",
  "the",
  "de",
  "da",
  "von",
  "van",
  "la",
  "le",
  "du",
  "and",
  "&",
  "for",
  "to",
  "zu",
  "in",
  "on",
  "at",
  "der",
  "des",
  "dem",
]);

/**
 * Sentence-initial words that are almost never part of a name. Stripped from
 * the head of a candidate span, so "In West Germany" keeps "West Germany".
 */
const SENTENCE_LEAD_STOPWORDS = new Set([
  "the", "in", "on", "after", "before", "during", "however", "although", "while",
  "when", "since", "also", "many", "some", "most", "this", "these", "that",
  "there", "der", "die", "das", "ein", "eine", "im", "am", "nach", "vor", "bei",
  "mit", "für", "fur",
]);

/**
 * Transcript / conversation scaffolding.
 *
 * Diarised sessions ("User: …", "Assistant: …"), chat logs and memo-style
 * notes capitalise speaker labels, calendar words and discourse markers. They
 * look like proper nouns to a capitalisation heuristic but they name nothing,
 * so indexing them creates fake hub bridges between unrelated conversations.
 * Every token here is capitalised often enough in real corpora to matter.
 */
const DIALOG_NOISE_WORDS = new Set([
  // speaker / role / section labels
  "user", "assistant", "system", "human", "agent", "ai", "bot", "customer",
  "speaker", "interviewer", "interviewee", "participant", "moderator", "narrator",
  "question", "answer", "query", "response", "prompt", "reply", "transcript",
  "session", "message", "messages", "summary", "note", "notes", "example", "examples",
  "context", "agenda", "title",
  // weekdays (EN + DE)
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonntag",
  // months (EN + DE)
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "januar", "februar", "märz", "maerz", "mai", "juni", "juli", "oktober", "dezember",
  // interjections / discourse markers that open a sentence in speech
  "hello", "hey", "hi", "sure", "okay", "ok", "thanks", "thank", "great", "yes",
  "no", "please", "sorry", "actually", "basically", "honestly", "however",
  "therefore", "also", "well", "here", "anyway", "alright", "oh", "ah", "hmm",
  "yeah", "yep", "nope",
]);

/**
 * Prepositions that join two unrelated names into one capitalized span
 * ("Aurora in Frankfurt", "Breakfast at Tiffany's"). Both sides are separate
 * mentions; the joined span alone would lose both anchors.
 */
const SPAN_SPLIT_PREPOSITIONS = new Set(["in", "at", "on", "near"]);

/**
 * Diarised sessions are the only documents where the scaffolding above is
 * structural. Gating on the transcript shape keeps Wikipedia / biomedical
 * prose (where "March", "Well" or "No" can still head a real name) untouched.
 */
const TRANSCRIPT_LABEL = /(?:^|\n)[ \t>*_~-]*([\p{L}]{2,20})[ \t]*:/gu;
const TRANSCRIPT_MIN_LABELS = 2;
const TRANSCRIPT_ROLES = new Set([
  "user", "assistant", "system", "human", "agent", "ai", "bot", "customer",
  "speaker", "interviewer", "interviewee", "participant", "moderator", "narrator",
]);

/** True when the head of the document is a role-labelled dialogue. */
function looksLikeTranscript(text: string): boolean {
  let labels = 0;
  for (const match of text.matchAll(TRANSCRIPT_LABEL)) {
    if (!TRANSCRIPT_ROLES.has((match[1] as string).toLowerCase())) continue;
    labels += 1;
    if (labels >= TRANSCRIPT_MIN_LABELS) return true;
  }
  return false;
}

/** Lowercase alphanumeric core of one surface word. */
function wordCore(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Drops dialog scaffolding from a candidate span: leading role / calendar /
 * interjection tokens are removed, and a span that is nothing but scaffolding
 * disappears entirely. Returns `null` when no content word survives.
 */
function stripDialogNoise(display: string): string | null {
  const words = display.split(/[ \t]+/u).filter((word) => word.length > 0);
  if (words.length === 0) return null;
  let start = 0;
  while (start < words.length - 1 && DIALOG_NOISE_WORDS.has(wordCore(words[start] as string))) {
    start += 1;
  }
  const kept = start === 0 ? words : words.slice(start);
  const hasContent = kept.some((word) => {
    const core = wordCore(word);
    return (
      core.length > 0 &&
      /\p{L}/u.test(core) &&
      !DIALOG_NOISE_WORDS.has(core) &&
      !CONNECTOR_WORDS.has(core) &&
      !isRetrievalStopword(core)
    );
  });
  return hasContent ? kept.join(" ") : null;
}

/** Splits one capitalized span at interior location prepositions. */
function splitSpanOnPrepositions(words: string[]): string[][] {
  if (words.length < 3) return [];
  const segments: string[][] = [[]];
  for (const word of words) {
    if (SPAN_SPLIT_PREPOSITIONS.has(wordCore(word))) {
      segments.push([]);
      continue;
    }
    (segments[segments.length - 1] as string[]).push(word);
  }
  if (segments.length < 2) return [];
  return segments.filter((segment) => segment.length > 0);
}

const CAP_WORD = "\\p{Lu}[\\p{L}\\p{N}'’\\-]*";
const CONNECTOR_ALTERNATION = [...CONNECTOR_WORDS].join("|");
const PHRASE_PATTERN = new RegExp(
  `${CAP_WORD}(?:[ \\t]+(?:(?:${CONNECTOR_ALTERNATION})[ \\t]+){0,2}${CAP_WORD}){0,${
    MAX_PHRASE_WORDS - 1
  }}`,
  "gu",
);
const ACRONYM_PATTERN = /[A-Z]{2,}[0-9]*/gu;
const CODE_PATTERN = /[\p{L}]{1,8}-[\p{L}\p{N}]{1,10}/gu;
const SENTENCE_BREAK = /[.!?。！？\n]/u;

/**
 * Canonical storage key. `normalizedName` is what query n-grams match and what
 * `auto_entity_links` is indexed on; `displayName` keeps the surface form.
 */
export function normalizeAutoEntityName(displayName: string): string {
  return displayName
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** True when a whole normalized name is nothing but function words. */
function isStopEntity(normalizedName: string): boolean {
  if (normalizedName.length < 2) return true;
  const words = normalizedName.split(" ").filter((word) => word.length > 0);
  if (words.length === 0) return true;
  return words.every((word) => isRetrievalStopword(word) || CONNECTOR_WORDS.has(word));
}

function stripLeadStopwords(words: string[]): string[] {
  let start = 0;
  while (start < words.length - 1) {
    const head = words[start] as string;
    if (!SENTENCE_LEAD_STOPWORDS.has(head.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))) break;
    start += 1;
  }
  return start === 0 ? words : words.slice(start);
}

interface TitleCandidate {
  title: string;
  isMarkdown: boolean;
}

/** First non-empty line, when it structurally looks like a title/heading. */
function readTitle(text: string): TitleCandidate | null {
  let cursor = 0;
  let line = "";
  for (let index = 0; index < 4; index += 1) {
    const newline = text.indexOf("\n", cursor);
    const end = newline === -1 ? text.length : newline;
    const candidate = text.slice(cursor, end).trim();
    cursor = end + 1;
    if (candidate.length > 0) {
      line = candidate;
      break;
    }
    if (newline === -1) break;
  }
  if (line.length === 0) return null;

  let cleaned = line;
  let isMarkdown = false;
  const heading = /^#{1,6}[ \t]+(.+)$/u.exec(cleaned);
  if (heading) {
    isMarkdown = true;
    cleaned = (heading[1] as string).trim();
  }
  cleaned = cleaned
    .replace(/^[*_>~\-\s]+/u, "")
    .replace(/[*_~\s]+$/u, "")
    .trim();
  if (cleaned.length === 0) return null;

  if (isMarkdown) {
    if (cleaned.length > MAX_TITLE_CHARS * 2) return null;
  } else {
    if (cleaned.length > MAX_TITLE_CHARS) return null;
    const words = cleaned.split(/\s+/u).filter((word) => word.length > 0);
    if (words.length === 0 || words.length > MAX_TITLE_WORDS) return null;
    // A title does not end a sentence and is not several sentences.
    if (/[.!?。！？]$/u.test(cleaned)) return null;
    if (/[.!?。！？]\s+\p{Lu}/u.test(cleaned)) return null;
  }
  return { title: cleaned, isMarkdown };
}

/** `"Mercury (planet)"` -> `"Mercury"`; `null` when there is no trailing group. */
function parentheticalBase(title: string): string | null {
  const match = /^(.+?)\s*\(([^()]*)\)\s*$/u.exec(title);
  if (!match) return null;
  const base = (match[1] as string).trim();
  return base.length >= 2 ? base : null;
}

/**
 * Extracts up to {@link AUTO_ENTITY_LIMIT} deduplicated entity mentions from a
 * raw document, ordered by structural weight (title first).
 */
export function extractAutoEntities(content: string): AutoEntityMention[] {
  const text = content.length > MAX_CONTENT_CHARS ? content.slice(0, MAX_CONTENT_CHARS) : content;
  if (text.trim().length === 0) return [];

  const found = new Map<string, AutoEntityMention>();
  const transcript = looksLikeTranscript(text);
  const consider = (display: string, weight: number, isTitle: boolean): void => {
    // Dialog roles, weekdays/months and conversational fillers are structural
    // noise in a diarised session, never entities: drop the span (or just its
    // noisy head).
    if (transcript) {
      const cleaned = stripDialogNoise(display);
      if (cleaned === null) return;
      display = cleaned;
    }
    const normalizedName = normalizeAutoEntityName(display);
    // A title is structurally meaningful even when every word is a function
    // word ("Be the One", "In the Air Tonight"): it is what the passage is
    // *about*, so it stays as an entity.
    const titleLike = isTitle && normalizedName.split(" ").length >= 2;
    if (isStopEntity(normalizedName) && !titleLike) return;
    const existing = found.get(normalizedName);
    if (!existing) {
      found.set(normalizedName, {
        normalizedName,
        displayName: display.trim(),
        weight,
        isTitle,
      });
      return;
    }
    if (weight > existing.weight) existing.weight = weight;
    if (isTitle) existing.isTitle = true;
  };

  // 1) Title / heading, plus the base form of a disambiguated title.
  const title = readTitle(text);
  if (title) {
    consider(title.title, TITLE_WEIGHT, true);
    const base = parentheticalBase(title.title);
    if (base) consider(base, TITLE_WEIGHT - 0.2, true);
    // "The Committee of Public Safety" must also be reachable as
    // "committee of public safety".
    const words = title.title.split(/\s+/u).filter((word) => word.length > 0);
    const stripped = stripLeadStopwords(words);
    if (stripped.length !== words.length) {
      consider(stripped.join(" "), TITLE_WEIGHT - 0.2, true);
    }
  }

  // 2) Proper-noun multi-word spans.
  let lowerText: string | null = null;
  let candidates = 0;
  PHRASE_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(PHRASE_PATTERN)) {
    if (candidates >= MAX_PHRASE_CANDIDATES) break;
    const raw = match[0];
    if (raw.length === 0) continue;
    const start = match.index ?? 0;
    const words = raw.split(/[ \t]+/u).filter((word) => word.length > 0);
    const kept = stripLeadStopwords(words);
    if (kept.length === 0) continue;
    // "Michael J" from "Michael J. Fox" is an artifact of the initial's full
    // stop; the surname is captured as its own span.
    if (kept.length > 1 && /^\p{L}$/u.test(kept[kept.length - 1] as string)) continue;
    const phrase = kept.join(" ");
    if (phrase.length < 3) continue;
    const distinct = kept.filter((word) => !isRetrievalStopword(word.toLowerCase()));
    if (distinct.length === 0) continue;

    const sentenceStart =
      start === 0 || SENTENCE_BREAK.test(text.slice(Math.max(0, start - 2), start));
    if (kept.length === 1) {
      const word = kept[0] as string;
      const wordLower = word.toLowerCase();
      // A lone capitalized word at a sentence start is usually just the first
      // ordinary word of the sentence unless the term recurs in the document.
      if (sentenceStart && wordLower.length > 2) {
        if (lowerText === null) lowerText = text.toLowerCase();
        const recurred = lowerText.indexOf(wordLower, start + raw.length) !== -1;
        if (!recurred) continue;
      }
    }

    candidates += 1;
    const weight = PHRASE_BASE_WEIGHT + PHRASE_WORD_WEIGHT * Math.min(3, kept.length - 1);
    consider(phrase, weight, false);
    // "Aurora in Frankfurt" is one capitalized span but two names; transcript
    // prose leans on this shape, so each side must stay its own bridge. In
    // Wikipedia-style prose the same shape is usually a real title
    // ("Battle in Seattle"), so the split stays transcript-only.
    if (transcript) {
      for (const segment of splitSpanOnPrepositions(kept)) {
        const piece = segment.join(" ");
        if (piece.length < 3) continue;
        consider(piece, Math.max(0.5, weight - 0.35), false);
      }
    }
    // HippoRAG-style synonym alias: "Robert Zemeckis" also links "zemeckis",
    // so a second passage that mentions only the surname still shares a node
    // with the first. Only distinctive tails qualify; "New York City" must not
    // alias the generic word "city".
    if (kept.length === 2) {
      const tail = (kept[kept.length - 1] as string).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const head = (kept[0] as string).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (
        tail.length >= 5 &&
        head.length >= 2 &&
        !GENERIC_NAME_TAILS.has(tail) &&
        !GENERIC_NAME_TAILS.has(head) &&
        !isRetrievalStopword(tail)
      ) {
        consider(kept[kept.length - 1] as string, Math.max(0.5, weight - ALIAS_WEIGHT_PENALTY), false);
      }
    }
  }

  // 3) Acronyms and hyphenated / alphanumeric identifiers.
  for (const match of text.matchAll(ACRONYM_PATTERN)) {
    if (candidates >= MAX_PHRASE_CANDIDATES * 2) break;
    const acronym = match[0];
    if (acronym.length < 2) continue;
    // "IL" inside "IL-6" is already covered by the identifier path.
    if (acronym.length === 2 && text[(match.index ?? 0) + acronym.length] === "-") continue;
    candidates += 1;
    consider(acronym, ACRONYM_WEIGHT, false);
  }
  for (const match of text.matchAll(CODE_PATTERN)) {
    if (candidates >= MAX_PHRASE_CANDIDATES * 2) break;
    const code = match[0];
    if (code.length < 3) continue;
    candidates += 1;
    consider(code, CODE_WEIGHT, false);
  }

  const ordered = [...found.values()].sort(
    (a, b) =>
      Number(b.isTitle) - Number(a.isTitle) ||
      b.weight - a.weight ||
      b.normalizedName.length - a.normalizedName.length ||
      (a.normalizedName < b.normalizedName ? -1 : 1),
  );
  return ordered.slice(0, AUTO_ENTITY_LIMIT);
}
