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
 * Single-word conversational fillers, discourse markers, adverbs, quantifiers
 * and indefinite pronouns that are never a standalone entity in *any* document
 * type. Unlike {@link DIALOG_NOISE_WORDS} this set is not gated on the
 * transcript shape: a live corpus of 1,615 meeting transcripts and memos made
 * "Yeah" (1,359 relations across 1,116 documents), "Okay", "Sure" and
 * "Actually" the top-degree hubs of the derived graph.
 *
 * It applies to **single-word** candidates only, so real multi-word names that
 * share a token with it ("New York", "Well Fargo", "Good Friday",
 * "No Country for Old Men") keep being extracted.
 */
const UNIVERSAL_SINGLE_WORD_NOISE: ReadonlySet<string> = new Set([
  // interjections / acknowledgements
  "yeah", "yep", "yup", "nope", "nah", "okay", "ok", "alright", "uh", "um",
  "umm", "hmm", "hm", "ah", "oh", "ooh", "wow", "hey", "hi", "hello", "bye",
  "thanks", "thank", "please", "sorry", "sure", "yes", "no",
  // discourse markers / stance adverbs
  "actually", "basically", "honestly", "literally", "obviously", "apparently",
  "anyway", "anyways", "whatever", "whenever", "wherever", "meanwhile",
  "otherwise", "furthermore", "moreover", "nonetheless", "nevertheless",
  "therefore", "however", "although", "though", "because", "unless", "until",
  "besides", "instead", "maybe", "perhaps", "probably", "definitely",
  "certainly", "totally", "exactly", "precisely", "absolutely", "really",
  "truly", "just", "still", "already", "almost", "always", "never", "often",
  "sometimes", "usually", "again",
  // deictic place / time adverbs
  "here", "there", "now", "then", "today", "tomorrow", "yesterday", "tonight",
  // indefinite pronouns / generic fillers
  "something", "anything", "everything", "nothing", "someone", "anyone",
  "everyone", "nobody", "somebody", "everybody", "stuff", "things", "thing",
  // bare adjectives / quantifiers that only ever qualify a name
  "right", "well", "fine", "true", "false", "great", "nice", "cool", "good",
  "bad", "best", "better", "worse", "worst", "very", "much", "more", "most",
  "less", "least", "many", "few", "several", "both", "either", "neither",
  "each", "every", "other", "another", "same", "different", "such", "own",
  "first", "second", "third", "last", "next", "new", "old", "big", "small",
  "long", "short", "high", "low",
  // German equivalents (incl. ASCII spellings)
  "ja", "nein", "genau", "also", "halt", "eigentlich", "irgendwie", "natürlich",
  "natuerlich", "vielleicht", "trotzdem", "allerdings", "übrigens", "uebrigens",
  "hallo", "danke", "bitte", "klar", "gut", "super",
  // dangling contraction clitics: stored as names when a contraction slipped
  // through ("I've" → "i ve" → "ve" also promoted on its own)
  "ve", "ll", "re",
  // calendar headers: a bare month or weekday names a date, not an entity.
  // Multi-word names that merely *share* a token ("May Day", "April Fools",
  // "Black Friday", "August Wilson") are untouched — this set only gates
  // single-word candidates.
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "januar", "februar", "märz", "maerz", "mai", "juni", "juli", "oktober",
  "dezember",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonntag",
  // document scaffolding that a page header or metadata block capitalizes:
  // "Url", "Author", "Timestamp", "Permalink" name no thing in any corpus.
  "url", "http", "https", "www", "author", "editor", "timestamp", "permalink",
  "markdown", "html", "json", "csv", "pdf",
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

/**
 * Real meeting transcripts rarely use `User:` / `Assistant:`. They are either
 * timestamped (`[00:12]`, `00:12:34`) or turn-labelled with the participants'
 * own names (`Rene: …`, `Alex Weber: …`). Both shapes are dialogue scaffolding
 * just like the chat roles above, so they must enable the same hygiene pass.
 */
const TRANSCRIPT_TIMESTAMP =
  /(?:\[\d{1,2}:\d{2}(?::\d{2})?\]|\b\d{1,2}:\d{2}:\d{2}\b)/gu;
const TRANSCRIPT_TIMESTAMP_MIN = 3;
const TRANSCRIPT_SPEAKER_TURN =
  /(?:^|\n)[ \t>*_~-]*\p{Lu}[\p{Ll}]{1,18}(?: \p{Lu}[\p{Ll}]{1,18})?[ \t]*:/gu;
const TRANSCRIPT_SPEAKER_TURN_MIN = 4;

/**
 * Section labels that share the `Label:` shape with a speaker turn but name no
 * entity: meeting *notes* repeat them across thousands of documents, which is
 * exactly the fake-hub shape this module exists to prevent. Speaker names,
 * by contrast, are the anchors a personal-memory recall needs.
 */
const SECTION_LABEL_NOISE: ReadonlySet<string> = new Set([
  "action", "actions", "decision", "decisions", "status", "owner", "owners",
  "update", "updates", "topic", "topics", "risk", "risks", "todo", "task",
  "tasks", "issue", "issues", "blocker", "blockers", "date", "time",
  "attendees", "participants", "location", "goal", "goals", "item", "items",
  "discussion", "takeaway", "takeaways", "deadline", "due", "budget",
  "metrics", "demo", "intro", "recap", "outcome", "outcomes", "follow",
  "timeline", "scope", "cost", "costs", "learnings", "homework",
]);

/**
 * True when the document is (or is headed by) a dialogue: any two role labels,
 * three timestamps, or four name-labelled turn lines.
 */
function looksLikeTranscript(text: string): boolean {
  let labels = 0;
  for (const match of text.matchAll(TRANSCRIPT_LABEL)) {
    if (!TRANSCRIPT_ROLES.has((match[1] as string).toLowerCase())) continue;
    labels += 1;
    if (labels >= TRANSCRIPT_MIN_LABELS) return true;
  }
  let timestamps = 0;
  for (const _ of text.matchAll(TRANSCRIPT_TIMESTAMP)) {
    timestamps += 1;
    if (timestamps >= TRANSCRIPT_TIMESTAMP_MIN) return true;
  }
  let turns = 0;
  for (const _ of text.matchAll(TRANSCRIPT_SPEAKER_TURN)) {
    turns += 1;
    if (turns >= TRANSCRIPT_SPEAKER_TURN_MIN) return true;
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

/** Bounded pure-function memo for the hot entity-hygiene helpers. */
function memoizeString<T>(cache: Map<string, T>, limit: number, key: string, compute: () => T): T {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const value = compute();
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

const NORMALIZE_AUTO_ENTITY_CACHE = new Map<string, string>();
const CONTRACTION_AUTO_ENTITY_CACHE = new Map<string, boolean>();
const NOISE_AUTO_ENTITY_CACHE = new Map<string, boolean>();

/**
 * Canonical storage key. `normalizedName` is what query n-grams match and what
 * `auto_entity_links` is indexed on; `displayName` keeps the surface form.
 */
export function normalizeAutoEntityName(displayName: string): string {
  return memoizeString(NORMALIZE_AUTO_ENTITY_CACHE, 32_768, displayName, () =>
    displayName
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  );
}

/**
 * English contractions and German colloquial elisions.
 *
 * `CAP_WORD` allows apostrophes, so `I've`, `It's` or `Don't` reach
 * {@link isStopEntity} as `"i ve"`, `"it s"`, `"don t"` — and `ve`, `ll`, `re`,
 * `m`, `d`, `t` are not retrieval stopwords, which let them through as graph
 * hubs. Every form is registered both as written and in its normalized
 * (apostrophe-stripped) shape so display and stored names are covered.
 *
 * Genuine apostrophe names are *not* listed: `O'Reilly` → `"o reilly"`,
 * `McDonald's` → `"mcdonald s"`, `D'Angelo` → `"d angelo"` survive.
 */
const CONTRACTION_FORMS: ReadonlyArray<string> = [
  "I've", "I'll", "I'm", "I'd", "It's", "That's", "This's", "There's",
  "Here's", "What's", "Who's", "Where's", "When's", "How's", "He's", "She's",
  "We're", "You're", "They're", "We've", "You've", "They've", "We'll",
  "You'll", "They'll", "He'll", "She'll", "We'd", "You'd", "They'd", "He'd",
  "She'd", "Don't", "Doesn't", "Didn't", "Won't", "Wouldn't", "Can't",
  "Couldn't", "Shouldn't", "Isn't", "Aren't", "Wasn't", "Weren't", "Hasn't",
  "Haven't", "Hadn't", "Mustn't", "Let's", "Ain't", "Y'all",
  // German colloquial elisions ("gibt's", "geht's", …)
  "Gibt's", "Geht's", "Ist's", "Hab's", "Mach's",
];

/**
 * Display + normalized contraction shapes, plus the bare normalized elisions
 * (`"gibt s"`, `"geht s"`, …) the brief calls out explicitly.
 */
const CONTRACTION_NOISE: ReadonlySet<string> = new Set([
  ...CONTRACTION_FORMS.flatMap((form) => [form.toLowerCase(), normalizeAutoEntityName(form)]),
  "gibt s", "geht s", "ist s", "hab s", "mach s",
]);

/**
 * Universal entity-hygiene test over a display *or* already-normalized name.
 *
 * Returns true when the name is a contraction (`"I've"` / `"i ve"`, and any
 * span that *starts* with one: `"Don't Forget"` / `"don t forget"`), a
 * single-word conversational filler / discourse marker / generic pronoun
 * (`"Yeah"`, `"Okay"`, `"natürlich"`), or empty. Multi-word names are only
 * rejected for the contraction shape, so `"New York"`, `"Well Fargo"`,
 * `"Good Friday"` and `"No Country for Old Men"` stay extractable.
 *
 * Exported so the uncapped Auto-KG promotion (`promoteAutoGraphUncapped`) can
 * apply the same gate to stored `auto_entity_stats` names and prune junk
 * `ent_auto_*` rows on rebuild.
 */
export function isNoiseAutoEntity(displayOrNormalized: string): boolean {
  return memoizeString(NOISE_AUTO_ENTITY_CACHE, 32_768, String(displayOrNormalized ?? ""), () => {
    const raw = String(displayOrNormalized ?? "").normalize("NFKC").trim();
    if (raw.length === 0) return true;
    if (isContractionAutoEntity(raw)) return true;
    const normalizedName = normalizeAutoEntityName(raw);
    if (normalizedName.length < 2) return true;
    const words = normalizedName.split(" ").filter((word) => word.length > 0);
    if (words.length === 1) return UNIVERSAL_SINGLE_WORD_NOISE.has(words[0] as string);
    return false;
  });
}

/**
 * Contraction-only half of {@link isNoiseAutoEntity}.
 *
 * Wave 33 §1.1: the retrieval-grade mention compiler (L1 `subject_mentions`)
 * shares the visual graph's contraction gate but *not* its whole word filter —
 * a discourse marker (`"Meanwhile"`) may be a real title, while a contraction
 * (`"I've"`, `"It's"`, `"Don't"`) is a clause in every document type and stays
 * rejected even when it recurs. Exported as a pure helper so both consumers
 * apply exactly one definition.
 */
export function isContractionAutoEntity(displayOrNormalized: string): boolean {
  return memoizeString(CONTRACTION_AUTO_ENTITY_CACHE, 32_768, String(displayOrNormalized ?? ""), () => {
    const raw = String(displayOrNormalized ?? "").normalize("NFKC").trim();
    if (raw.length === 0) return false;
    if (CONTRACTION_NOISE.has(raw.toLowerCase())) return true;
    const normalizedName = normalizeAutoEntityName(raw);
    if (CONTRACTION_NOISE.has(normalizedName)) return true;
    const words = normalizedName.split(" ").filter((word) => word.length > 0);
    // A span that opens with a contraction is a clause, not a name:
    // "Don't Forget" → "don t forget", "We're Going to Frankfurt" → "we re …".
    return words.length >= 2 && CONTRACTION_NOISE.has(`${words[0]} ${words[1]}`);
  });
}

/**
 * Speech fillers / interjections that name nothing in *any* document type.
 *
 * Wave 33 §1.1 rule 3: these stay rejected in L1 `subject_mentions` **even when
 * they carry a witness**, because dialogue legitimately repeats them
 * mid-sentence, in a title and in the scope dictionary. Every entry is also in
 * {@link UNIVERSAL_SINGLE_WORD_NOISE}, so sharing the definition keeps the
 * visual graph's strictness exactly where Wave 31 left it.
 */
export const SPEECH_FILLER_WORDS: ReadonlySet<string> = new Set([
  // English interjections / acknowledgements
  "yeah", "yep", "yup", "nope", "nah", "okay", "ok", "alright", "uh", "um",
  "umm", "hmm", "hm", "ah", "oh", "ooh", "wow", "hey", "hi", "hello", "bye",
  "thanks", "thank", "please", "sorry", "sure", "yes", "no", "well",
  // dangling contraction clitics: `"I've"` → `"i ve"` → `"ve"`, `"I'm"` →
  // `"i m"` → `"m"`, `"I'd"` → `"i d"` → `"d"`, `"Don't"` → `"don t"` → `"t"`,
  // `"I'll"` → `"i ll"` → `"ll"`, `"We're"` → `"we re"` → `"re"`.
  "ve", "ll", "re", "m", "d", "t",
  // German equivalents (incl. ASCII spellings)
  "ja", "nein", "genau", "hallo", "danke", "bitte", "klar", "gut", "super",
]);

/**
 * Leading conjunctions and discourse markers.
 *
 * Wave 33 §1.1 rule 4: unlike a speech filler, one of these *can* be a name
 * ("Meanwhile" the film, "And" the artist), so a mid-sentence repeat alone must
 * never promote it — it needs a second, independent dictionary or title/heading
 * witness. The strict visual extractor already drops most of them as universal
 * single-word noise, and the coordinating conjunctions it leaves (`"And"`,
 * `"But"`, `"So"`) are rejected there by its sentence-start rule; sharing the
 * list keeps both consumers agreeing on which words need a second witness.
 */
export const DISCOURSE_MARKER_WORDS: ReadonlySet<string> = new Set([
  "actually", "basically", "honestly", "literally", "obviously", "apparently",
  "anyway", "anyways", "whatever", "whenever", "wherever", "meanwhile",
  "otherwise", "furthermore", "moreover", "nonetheless", "nevertheless",
  "therefore", "however", "although", "though", "because", "unless", "until",
  "besides", "instead", "maybe", "perhaps", "probably", "definitely",
  "certainly", "totally", "exactly", "precisely", "absolutely", "really",
  "truly", "just", "still", "already", "almost", "always", "never", "often",
  "sometimes", "usually", "again",
  // deictic place / time adverbs
  "here", "there", "now", "then", "today", "tomorrow", "yesterday", "tonight",
  // coordinating / subordinating conjunctions
  "and", "but", "so", "or", "nor", "yet", "while", "since", "for",
  // German equivalents (incl. ASCII spellings)
  "also", "halt", "eigentlich", "irgendwie", "natürlich", "natuerlich",
  "vielleicht", "trotzdem", "allerdings", "übrigens", "uebrigens", "aber",
  "und", "oder", "denn", "obwohl", "während", "waehrend", "damit",
]);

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

/**
 * Clause-head verbs / participles that may follow a contraction at the start of
 * a capitalized span ("I've **got**", "We're **going** to Frankfurt",
 * "Don't **forget** the Kubernetes"). Only consulted *after* a leading
 * contraction was removed, so it can never eat a name on its own.
 */
const CONTRACTION_CLAUSE_HEADS: ReadonlySet<string> = new Set([
  "got", "get", "gets", "getting", "go", "goes", "going", "gone",
  "forget", "forgot", "forgotten", "think", "thought", "know", "knew",
  "known", "see", "saw", "seen", "check", "checking", "checked", "tell",
  "told", "say", "said", "saying", "ask", "asked", "take", "took", "taken",
  "make", "made", "making", "want", "wanted", "need", "needed", "try",
  "tried", "look", "looked", "looking", "keep", "kept", "bring", "brought",
  "do", "did", "done", "put", "come", "came", "coming", "work", "worked",
  "working", "use", "used", "using", "call", "called", "send", "sent",
  "add", "added", "update", "updated", "book", "booked", "move", "moved",
  "plan", "planned", "schedule", "scheduled", "review", "reviewed", "fix",
  "fixed", "run", "ran", "running", "start", "started", "finish",
  "finished", "handle", "handled", "install", "installed", "deploy",
  "deployed", "migrate", "migrated", "push", "pushed", "ship", "shipped",
  "confirm", "confirmed", "follow", "following", "hold", "held", "wait",
  "waiting", "leave", "left", "meet", "met", "sign", "signed", "approve",
  "approved", "discuss", "discussed", "agree", "agreed", "remind",
  "reminded", "ping", "pinged", "email", "emailed", "write", "wrote",
  "written", "read", "cover", "covered", "mention", "mentioned", "include",
  "included", "open", "opened", "close", "closed",
]);

/** True when a head token carries no name signal in a clause remnant. */
function isClauseHeadNoise(word: string): boolean {
  const core = wordCore(word);
  if (core.length === 0) return true;
  return (
    CONTRACTION_CLAUSE_HEADS.has(core) ||
    SENTENCE_LEAD_STOPWORDS.has(core) ||
    CONNECTOR_WORDS.has(core) ||
    isRetrievalStopword(core)
  );
}

/**
 * Removes a leading contraction — and the clause head it opens — from a
 * candidate span: `"We're Going to Frankfurt"` → `"Frankfurt"`,
 * `"Don't Forget the Kubernetes"` → `"Kubernetes"`. Returns `null` when only
 * clause scaffolding is left (`"I've Got"`), and the span unchanged when it
 * does not start with a contraction, so `O'Reilly`, `McDonald's`,
 * `Tiffany's`, `D'Angelo` and `St. John's` are untouched.
 */
const STRIP_CONTRACTION_CACHE = new Map<string, string | null>();

function stripContractionHead(display: string): string | null {
  const cached = STRIP_CONTRACTION_CACHE.get(display);
  if (cached !== undefined) return cached;
  const value = computeStripContractionHead(display);
  if (STRIP_CONTRACTION_CACHE.size >= 32_768) {
    const oldest = STRIP_CONTRACTION_CACHE.keys().next().value;
    if (oldest !== undefined) STRIP_CONTRACTION_CACHE.delete(oldest);
  }
  STRIP_CONTRACTION_CACHE.set(display, value);
  return value;
}

function computeStripContractionHead(display: string): string | null {
  const words = display.split(/[ \t]+/u).filter((word) => word.length > 0);
  if (words.length === 0) return null;
  let start = 0;
  let stripped = false;
  while (start < words.length) {
    const head = words[start] as string;
    if (CONTRACTION_NOISE.has(normalizeAutoEntityName(head))) {
      start += 1;
      stripped = true;
      continue;
    }
    // A span that already carries the normalized two-token shape ("i ve got").
    const next = words[start + 1];
    if (next !== undefined && CONTRACTION_NOISE.has(`${wordCore(head)} ${wordCore(next)}`)) {
      start += 2;
      stripped = true;
      continue;
    }
    break;
  }
  if (!stripped) return words.join(" ");
  while (start < words.length && isClauseHeadNoise(words[start] as string)) start += 1;
  if (start >= words.length) return null;
  return words.slice(start).join(" ");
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
 * Escapes a literal for `new RegExp(...)`. Only called with single-word
 * candidates, but the full set keeps hyphenated / apostrophe names safe.
 */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * True when the character at `index` opens a sentence / list item / turn:
 * start of text, a terminator (`.!?` incl. CJK), a newline, a speaker colon
 * (`": "`), or a Markdown bullet / blockquote / emphasis marker (`- `, `* `,
 * `> `).
 */
export function isSentenceStartAt(text: string, index: number): boolean {
  if (index <= 0) return true;
  let cursor = index - 1;
  let skipped = 0;
  while (cursor >= 0 && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor -= 1;
    skipped += 1;
  }
  if (cursor < 0) return true;
  const last = text[cursor] as string;
  if (last === "\n") return true;
  if (last === "." || last === "!" || last === "?" || last === "。" || last === "！" || last === "？") {
    return true;
  }
  if (skipped === 0) return false;
  if (last === ":") return true;
  if (last === "-" || last === "*" || last === ">" || last === "_" || last === "~") {
    return /(?:^|\n)[ \t>*_~-]*[-*>_~]$/u.test(text.slice(0, cursor + 1));
  }
  return false;
}

/**
 * Words that look like an identifier rather than an ordinary sentence-initial
 * word: acronyms (`GDPR`, `FBI`), CamelCase / clitic names (`McDonald`,
 * `PostgreSQL`, `O'Reilly`), hyphenated or alphanumeric identifiers
 * (`SARS-CoV-2`, `IL-6`).
 */
function isDistinctiveSingleWord(word: string): boolean {
  if (/[0-9-]/u.test(word)) return true;
  const uppercase = (word.match(/\p{Lu}/gu) ?? []).length;
  return uppercase >= 2;
}

/**
 * True when `word` also appears as a `Name:` turn label at the start of a line.
 * In a real meeting transcript that is the strongest proper-noun signal there
 * is: the label lists the participants, even when the body never repeats the
 * name mid-sentence. Section labels (`Action:`, `Status:`, …) are excluded.
 */
function isSpeakerTurnLabel(text: string, word: string): boolean {
  if (SECTION_LABEL_NOISE.has(wordCore(word))) return false;
  const pattern = new RegExp(
    `(?:^|\\n)[ \\t>*_~-]*${escapeRegExp(word)}[ \\t]*:`,
    "gu",
  );
  return pattern.test(text);
}

/**
 * Counts whole-word occurrences of `word` (case-insensitive) that are
 * capitalized **mid-sentence** — i.e. recur as a proper noun, not merely as a
 * sentence-initial capital. A lone `"Frankfurt"` that only ever opens a
 * sentence is ordinary prose; `"Aurora"` that recurs as `"Aurora"` inside a
 * sentence is a name.
 */
export function countMidSentenceCapitalized(text: string, word: string): number {
  if (!/\p{L}/u.test(word)) return 0;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(word)}(?![\\p{L}\\p{N}])`,
    "giu",
  );
  let count = 0;
  for (const match of text.matchAll(pattern)) {
    const surface = match[0];
    const first = [...surface][0] ?? "";
    if (!/\p{Lu}/u.test(first)) continue;
    if (isSentenceStartAt(text, match.index ?? 0)) continue;
    count += 1;
  }
  return count;
}

/**
 * Stray punctuation a capitalization span drags along from the surrounding
 * prose: `"Art'"`, `"NFTs'"`, `"[Twitter]"`, `"MOCA LIVE !!!"`, `"Notes:"`.
 * Leading runs are removed outright; trailing characters are removed one at a
 * time so an *unmatched* closer goes while a balanced one stays
 * (`"Mercury (planet)"` survives, `"[Twitter]"` → `"Twitter"`).
 *
 * Apostrophes inside a name are never touched: `O'Reilly`, `McDonald's`,
 * `Tiffany's` and `D'Angelo` keep their spelling. Returns `null` when fewer
 * than two characters remain — a lone punctuation scar is not an entity.
 */
const SURROUNDING_PUNCTUATION = /['’"\[\]()!:]/u;
const LEADING_SURROUNDING_PUNCTUATION = /^['’"\[\]()!:]+/u;

function cleanEntityDisplay(display: string): string | null {
  let value = display.trim();
  const lead = LEADING_SURROUNDING_PUNCTUATION.exec(value);
  if (lead) value = value.slice(lead[0].length);
  while (value.length > 0) {
    const last = value[value.length - 1] as string;
    if (!SURROUNDING_PUNCTUATION.test(last)) break;
    if (last === ")" || last === "]") {
      const opener = last === ")" ? "(" : "[";
      // A closer whose opener is still inside the span belongs to the name.
      if (value.lastIndexOf(opener) !== -1) break;
    }
    value = value.slice(0, -1);
  }
  value = value.trim();
  return value.length >= 2 ? value : null;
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
  const midSentenceCountCache = new Map<string, number>();
  const consider = (display: string, weight: number, isTitle: boolean): void => {
    // Stray punctuation dragged in from the surrounding prose is not part of
    // the name: "Art'" → "Art", "NFTs'" → "NFTs", "[Twitter]" → "Twitter",
    // "MOCA LIVE !!!" → "MOCA LIVE". A balanced inner bracket survives.
    const cleanedDisplay = cleanEntityDisplay(display);
    if (cleanedDisplay === null) return;
    display = cleanedDisplay;
    // A span that opens inside a contraction is a clause, not a name:
    // "I've Got" → nothing, "We're Going to Frankfurt" → "Frankfurt",
    // "Don't Forget the Kubernetes" → "Kubernetes".
    const decontracted = stripContractionHead(display);
    if (decontracted === null) return;
    display = decontracted;
    // Dialog roles, weekdays/months and conversational fillers are structural
    // noise in a diarised session, never entities: drop the span (or just its
    // noisy head).
    if (transcript) {
      const cleaned = stripDialogNoise(display);
      if (cleaned === null) return;
      // Stripping a noisy head ("Basically the Frankfurt replica" → "the
      // Frankfurt") can expose a fresh lead stopword; strip that too. Titles
      // keep their surface form — they are what the passage is about.
      display = isTitle
        ? cleaned
        : stripLeadStopwords(cleaned.split(/[ \t]+/u).filter((word) => word.length > 0)).join(" ");
      if (display.length === 0) return;
    }
    const normalizedName = normalizeAutoEntityName(display);
    // A title is structurally meaningful even when every word is a function
    // word ("Be the One", "In the Air Tonight"): it is what the passage is
    // *about*, so it stays as an entity.
    const titleLike = isTitle && normalizedName.split(" ").length >= 2;
    if (isStopEntity(normalizedName) && !titleLike) return;
    // Contractions and single-word conversational fillers are never entities,
    // in any document type: "Yeah", "I've" and "Okay" must not become hubs.
    // A multi-word title is exempt (`"Good Friday"`, `"New York"`).
    if (!titleLike && isNoiseAutoEntity(display)) return;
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

    if (kept.length === 1) {
      const word = kept[0] as string;
      // A lone capitalized word that only ever opens a sentence is ordinary
      // prose: "Yeah, I've been…", "Really, that happened?" or a paragraph
      // starting "Frankfurt is cold." are *not* names. It is a real
      // single-word name only when it recurs capitalized mid-sentence
      // ("… at Aurora …"), or is an acronym / CamelCase / hyphenated
      // identifier. (The old rule kept any sentence-initial word that merely
      // appeared again in lowercase, which inverted the signal.)
      if (word.length > 2 && isSentenceStartAt(text, start) && !isDistinctiveSingleWord(word)) {
        let midSentenceCount = midSentenceCountCache.get(word);
        if (midSentenceCount === undefined) {
          midSentenceCount = countMidSentenceCapitalized(text, word);
          midSentenceCountCache.set(word, midSentenceCount);
        }
        if (midSentenceCount === 0) {
          // A `Name:` turn label (real meeting transcript) is a name even when
          // the body never repeats it mid-sentence.
          if (!(transcript && isSpeakerTurnLabel(text, word))) continue;
        }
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
