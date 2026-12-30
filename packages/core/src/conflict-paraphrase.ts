/**
 * Deterministic paraphrase equivalence for the belief conflict path (Wave 34).
 *
 * Live scopes showed that the *same* principal/extractor re-asserting the same
 * fact in slightly different words ("…to represent mental images in GIF format
 * since 2014." vs "…to represent his own mental images in GIF format since
 * 2014." vs "…loops in GIF format since 2014.") minted a second belief row
 * under the same `claimKey`, which the group then reported as `contested`:
 * 43 % of the conflict groups in one live scope were self-paraphrases, not
 * disagreements.
 *
 * {@link isNearDuplicateParaphrase} is the pure, deterministic, zero-LLM fix.
 * It is deliberately *conservative*: it may miss a paraphrase (the old
 * duplicate-contest behaviour remains) but it must never collapse a genuine
 * contradiction, because collapsing is destructive — the surviving row would
 * silently absorb a disagreeing value.
 *
 * Three hard safety vetoes run first, each of which alone forces `false`:
 *
 *  1. **Numbers, dates, versions, percentages, currency** — the normalised
 *     numeric token multiset must be identical (`2014` vs `2015`, `160` vs
 *     `246`, `10%` vs `30%`, `v1` vs `v2`, a number present in only one side).
 *     Only an English thousands grouping is normalised away: `1,338` and
 *     `1338` compare equal, but a decimal comma never does (`3,5` is not
 *     `35`, `10,5%` is not `105%`).
 *  2. **Polarity / status / bounds / direction / frequency / modality /
 *     month tokens** (EN + DE) — `not`, `no`, `never`, `without`, `lacks`,
 *     `nicht`, `kein`, `ohne`, `enabled`/`disabled`, `approved`/`rejected`,
 *     `true`/`false`, `open`/`closed`, `before`/`after`, `on`/`off`,
 *     `vor`/`nach`, `an`/`aus`, `over`/`under`, `more`/`less`/`fewer`,
 *     `most`/`least`, `up`/`down`, `in`/`out`, `same`/`different`,
 *     `here`/`there`, `always`/`often`/`sometimes`, `currently`/`previously`,
 *     `must`/`should`/`might`/`could`/`would`, exception/condition words
 *     (`except`, `unless`, `if`, `when`), every month name and abbreviation
 *     (`may` vs `june`, `Mai` vs `Juni`), … must appear with identical
 *     multiplicities. Negation contractions are canonicalised (`isn't` →
 *     `not`) so an equivalent rewrite still compares equal.
 *  3. **Relational preposition asymmetry** — `from`/`to`, `for`/`with`,
 *     `by`/`for`, `at`/`with`, DE `von`/`zu`, `mit`/`bei` express different
 *     directions and relations even though the tokens themselves are
 *     grammatical. When *both* sides carry a preposition the other side
 *     lacks, the pair is never a paraphrase (`"runs from Montreal"` vs
 *     `"runs to Montreal"`). A one-sided preposition still collapses, because
 *     that is how a passive reorder (`"curated by X"` / `"X curated"`, even
 *     with a shared `for the museum`) and an infinitive shortening (`"loops
 *     to represent"` / `"loops in GIF format"`) drop it. A reversed
 *     directional frame that keeps both prepositions and both endpoints
 *     (`"from Montreal to Toronto"` vs `"from Toronto to Montreal"`) is
 *     vetoed by comparing the `prep → endpoint` pairs.
 *  4. **Distinct proper nouns / identifiers** — a capitalised name, e-mail,
 *     URL or quoted title that only one side mentions vetoes the match
 *     (`London` vs `Berlin`, `Alice` vs `Bob`, `Crego` vs `Pablo`). Case and
 *     possessive variants of the same name are trivial. A token contained in
 *     a fuller name on the other side (`Rodriguez` in `Rodriguez-Fraile`), or
 *     a component of a hyphenated name, is treated as the same name — this
 *     veto proves *different* names differ; it does not prove that a
 *     truncated form is the same person.
 *
 * Only when all four vetoes pass does the positive gate apply, and it is a
 * **pure containment** test, not a similarity score:
 *
 *  - both sides need at least {@link MIN_CONTENT_TOKENS} content words (so
 *    `"annual"` vs `"monthly"` or `"blue"` vs `"red"` never collapse);
 *  - one content-token set must be a **subset** of the other
 *    (`min(|A \ B|, |B \ A|) === 0`): every content word of the shorter text
 *    must occur in the longer one after only US/UK spelling canonicalisation
 *    (`licence`/`license`) — no arbitrary synonym is ever substituted;
 *  - the longer text may carry at most {@link PARAPHRASE_MAX_LENGTH_RATIO}×
 *    the shorter text's content tokens, so a short assertion folded into a
 *    sentence that adds a clause still collapses.
 *
 * {contentTokens} therefore drops only {@link PARAPHRASE_FUNCTION_WORDS} —
 * grammatical words plus five vacuous fillers. It never uses the broad
 * retrieval stopword list, which also drops value-bearing words (`more`,
 * `less`, `fewer`, `most`, `up`, `down`, `same`, `here`, `there`, `in`,
 * `out`, `always`, `currently`, `previously`, …) and made those asymmetrically
 * disappear when one side phrased the bound differently ("no more than 5" vs
 * "no less than 5").
 *
 * Why the gate is airtight against substitutions: any one-word value change
 * (`staging`/`production`, `fast`/`slow`, `hot`/`cold`, `june`/`july`,
 * `lives`/`worked`, …) leaves at least one exclusive content token on *each*
 * side, so `min(|A \ B|, |B \ A|) >= 1` and the pair cannot collapse. Changes
 * that hide inside function words (`before`/`after`, `on`/`off`, `an`/`aus`,
 * `may`/`june`, `more`/`less`, `up`/`down`, `always`/`often`,
 * `currently`/`previously`) are caught by the mandatory veto set in step 2,
 * and a change of *relation* (`from`/`to`, `for`/`with`, `by`/`for`,
 * `von`/`zu`, `mit`/`bei`) by the relational-preposition veto in step 3.
 *
 * Nothing here reads a clock, a model or the network: identical inputs produce
 * an identical boolean on every replay (OB-09 / L4 write determinism).
 */

import { isRetrievalStopword } from "./stopwords.ts";
import {
  buildQuantityClaim,
  compareQuantityClaims,
  maskDeclaredQuantities,
  parseDeclaredQuantities,
} from "./quantity-conflict.ts";

/** Minimum content tokens per side before any collapse is considered. */
export const MIN_CONTENT_TOKENS = 4;

/** Maximum ratio between the longer and the shorter content-token set. */
export const PARAPHRASE_MAX_LENGTH_RATIO = 2;

/**
 * Purely grammatical words: articles/determiners, personal and possessive
 * pronouns, `be`/`have`/`do` auxiliaries, `and`/`or`/relative pronouns, neutral
 * structural prepositions, the German equivalents, and the handful of truly
 * vacuous fillers.
 *
 * Deliberately *not* the retrieval stopword list: that list also drops
 * value-bearing words (`more`, `less`, `fewer`, `most`, `up`, `down`, `same`,
 * `here`, `there`, `in`, `out`, `always`, `currently`, …), and dropping them
 * asymmetrically is exactly how `no more than 5` used to collapse into
 * `no less than 5`.
 */
const PARAPHRASE_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  // English articles / determiners / demonstratives
  "a", "an", "the", "this", "these", "those",
  // English personal / possessive pronouns
  "i", "me", "my", "mine", "you", "your", "yours", "he", "him", "his", "she",
  "her", "hers", "it", "its", "we", "us", "our", "ours", "they", "them",
  "their", "theirs",
  // English be / have / do auxiliaries
  "be", "am", "is", "are", "was", "were", "been", "being", "have", "has",
  "had", "having", "do", "does", "did", "done", "doing",
  // English conjunctions / relative pronouns
  "and", "or", "that", "which", "who", "whom", "whose",
  // English neutral structural prepositions
  "of", "to", "for", "with", "at", "by", "from", "as",
  // German articles / determiners
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einer", "eines",
  "einem", "einen", "dieser", "diese", "dieses", "diesen", "diesem",
  // German personal / possessive pronouns
  "ich", "du", "er", "sie", "es", "ihm", "ihn", "ihr", "uns", "euch", "mein",
  "meine", "meinen", "meinem", "dein", "deine", "sein", "seine", "seinen",
  "seiner", "seinem", "ihre", "ihren", "ihrer", "ihrem", "unser", "unsere",
  // German be / have auxiliaries
  "bin", "bist", "ist", "sind", "seid", "war", "waren", "gewesen", "werde",
  "werden", "wird", "wurde", "wurden", "worden", "habe", "hast", "hat",
  "haben", "hatte", "hatten", "gehabt",
  // German conjunctions / complementisers
  "und", "oder", "dass", "daß",
  // German neutral structural prepositions
  "von", "vom", "zu", "zum", "zur", "mit", "bei", "für", "fur", "als",
  // Vacuous fillers
  "own", "very", "directly", "really", "actually",
]);

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Contraction-aware tokenizer (keeps `can't` / `isn’t` as one token). */
const CONTRACTION_WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/**
 * Numbers, dates, versions, percentages and currency amounts.
 *
 * A leading `v` version prefix is intentionally not captured: `v1` and `1`
 * normalise to the same token (both mean version one), while `v1` vs `v2`
 * still differ.
 */
const NUMERIC_RE = /\d+(?:[.,:/-]\d+)*/gu;

/**
 * An English thousands grouping only: `1,338`, `55,555`, `12,345.67`.
 * `3,5` and `1,33` do not match, so the decimal comma (DE/FR style) survives
 * normalization and can never equal `35` / `133`.
 */
const EN_THOUSANDS_GROUPING = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u;

/**
 * Capitalised words, including dotted abbreviations and hyphenated names
 * (`A.L.`, `Rodriguez-Fraile`, `MOCA`, `Wikimedia`).
 */
const PROPER_NOUN_RE = /\p{Lu}[\p{L}\p{M}]*(?:['’\-]\p{L}[\p{L}\p{M}]*)*/gu;

const EMAIL_OR_URL_RE = /\b(?:https?:\/\/|www\.)[^\s)]+|\b[\w.+-]+@[\w.-]+\.[\p{L}]{2,}/giu;

/**
 * Polarity / status vocabulary: every form maps to one canonical token so
 * equivalent spellings compare equal, while any *different* polarity still
 * vetoes.
 */
const POLARITY_CANONICAL: ReadonlyMap<string, string> = new Map([
  ["no", "not"],
  ["not", "not"],
  ["never", "not"],
  ["none", "not"],
  ["neither", "not"],
  ["nor", "not"],
  ["without", "not"],
  ["cannot", "not"],
  ["cant", "not"],
  ["wont", "not"],
  ["dont", "not"],
  ["doesnt", "not"],
  ["didnt", "not"],
  ["isnt", "not"],
  ["arent", "not"],
  ["wasnt", "not"],
  ["werent", "not"],
  ["aint", "not"],
  // A predicate that negates possession ("lacks X") is a negation, not a
  // paraphrase of "has X".
  ["lack", "not"],
  ["lacks", "not"],
  ["lacked", "not"],
  ["lacking", "not"],
  ["false", "false"],
  ["true", "true"],
  ["enabled", "enabled"],
  ["disabled", "disabled"],
  ["active", "active"],
  ["inactive", "inactive"],
  ["open", "open"],
  ["closed", "closed"],
  ["allowed", "allowed"],
  ["forbidden", "forbidden"],
  ["prohibited", "forbidden"],
  ["approved", "approved"],
  ["rejected", "rejected"],
  ["accepted", "accepted"],
  ["denied", "denied"],
  ["deprecated", "deprecated"],
  ["required", "required"],
  ["optional", "optional"],
  ["public", "public"],
  ["private", "private"],
  ["nicht", "not"],
  ["kein", "not"],
  ["keine", "not"],
  ["keinen", "not"],
  ["keiner", "not"],
  ["keinem", "not"],
  ["nie", "not"],
  ["niemals", "not"],
  ["ohne", "not"],
  ["keineswegs", "not"],
  ["verboten", "forbidden"],
  ["abgelehnt", "rejected"],
  ["deaktiviert", "disabled"],
  ["aktiv", "active"],
  ["inaktiv", "inactive"],
  ["öffentlich", "public"],
  ["oeffentlich", "public"],
  ["privat", "private"],
  ["wahr", "true"],
  ["falsch", "false"],
  ["offen", "open"],
  ["geschlossen", "closed"],
]);

/**
 * Temporal / directional / limiting words that carry a value difference while
 * being retrieval stopwords: `before 2014` vs `after 2014`, `on` vs `off`, DE
 * `an` vs `aus`, `vor` vs `nach`, `only`, `hardly`, `kaum` …
 */
const MODIFIER_CANONICAL: ReadonlyMap<string, string> = new Map([
  ["before", "before"],
  ["vor", "before"],
  ["after", "after"],
  ["nach", "after"],
  ["on", "on"],
  ["an", "on"],
  ["off", "off"],
  ["aus", "off"],
  ["over", "over"],
  ["under", "under"],
  ["above", "above"],
  ["below", "below"],
  ["hardly", "hardly"],
  ["barely", "hardly"],
  ["kaum", "hardly"],
  ["rarely", "rarely"],
  ["seldom", "rarely"],
  ["only", "only"],
  // Exception / condition words: a sentence that adds one asserts something
  // narrower than the sentence without it, so it is never a paraphrase.
  ["except", "except"],
  ["excepting", "except"],
  ["excluding", "except"],
  ["ausgenommen", "except"],
  ["außer", "except"],
  ["ausser", "except"],
  ["unless", "unless"],
  ["if", "if"],
  ["falls", "if"],
  ["sofern", "if"],
  ["when", "when"],
  ["whenever", "when"],
  ["wenn", "when"],
  ["until", "until"],
  ["till", "until"],
  // Bounds / quantifiers: `no more than 5` vs `no less than 5`, `at most` vs
  // `at least`, `fewer than` vs `more than`, `up to` vs `at least`.
  ["more", "more"],
  ["less", "less"],
  ["fewer", "fewer"],
  ["most", "most"],
  ["least", "least"],
  ["all", "all"],
  ["some", "some"],
  ["any", "any"],
  ["every", "every"],
  ["each", "each"],
  ["both", "both"],
  ["maximum", "maximum"],
  ["max", "maximum"],
  ["minimum", "minimum"],
  ["min", "minimum"],
  ["mehr", "more"],
  ["weniger", "less"],
  ["meist", "most"],
  ["meisten", "most"],
  ["mindestens", "least"],
  ["höchstens", "most"],
  ["hoechstens", "most"],
  ["alle", "all"],
  ["einige", "some"],
  ["jeder", "every"],
  ["jede", "every"],
  ["jedes", "every"],
  ["beide", "both"],
  // Direction / location / equality: `up` vs `down`, `in` vs `out`,
  // `same` vs `different`, `here` vs `there`.
  ["up", "up"],
  ["hoch", "up"],
  ["down", "down"],
  ["runter", "down"],
  ["in", "in"],
  ["rein", "in"],
  ["out", "out"],
  ["raus", "out"],
  ["into", "into"],
  ["onto", "onto"],
  ["here", "here"],
  ["hier", "here"],
  ["there", "there"],
  ["dort", "there"],
  ["drinnen", "in"],
  ["draußen", "out"],
  ["draussen", "out"],
  ["same", "same"],
  ["gleich", "same"],
  ["gleiche", "same"],
  ["different", "different"],
  ["anders", "different"],
  ["andere", "different"],
  ["anderen", "different"],
  ["other", "other"],
  ["another", "another"],
  // Frequency / temporal state: `always` vs `often`, `currently` vs
  // `previously`; none of these may be dropped as "noise".
  ["always", "always"],
  ["immer", "always"],
  ["stets", "always"],
  ["often", "often"],
  ["oft", "often"],
  ["frequently", "often"],
  ["häufig", "often"],
  ["haeufig", "often"],
  ["sometimes", "sometimes"],
  ["manchmal", "sometimes"],
  ["occasionally", "sometimes"],
  ["usually", "usually"],
  ["generally", "generally"],
  ["currently", "currently"],
  ["aktuell", "currently"],
  ["derzeit", "currently"],
  ["now", "now"],
  ["jetzt", "now"],
  ["previously", "previously"],
  ["früher", "previously"],
  ["frueher", "previously"],
  ["formerly", "previously"],
  ["ehemals", "previously"],
  ["originally", "previously"],
  ["ursprünglich", "previously"],
  ["initially", "previously"],
  ["eventually", "eventually"],
  ["finally", "eventually"],
  ["still", "still"],
  ["noch", "still"],
  ["already", "already"],
  ["bereits", "already"],
  ["schon", "already"],
  ["yet", "yet"],
  ["meistens", "usually"],
  // Modals: obligation vs possibility. (`may` is also a month name above and
  // is canonicalised to `month:5`, which still vetoes `may` vs `june` and
  // `may` vs absence.)
  ["must", "must"],
  ["muss", "must"],
  ["müssen", "must"],
  ["muessen", "must"],
  ["shall", "must"],
  ["should", "should"],
  ["soll", "should"],
  ["sollte", "should"],
  ["might", "might"],
  ["could", "could"],
  ["would", "would"],
  ["darf", "darf"],
  ["dürfen", "darf"],
  ["duerfen", "darf"],
  ["kann", "could"],
  ["könnte", "could"],
  ["koennte", "could"],
]);

/**
 * Relational prepositions: grammatical in form, but value-bearing in
 * direction/relation (`runs from` vs `runs to`, `works for` vs `works with`,
 * `curated by` vs `curated for`, DE `fährt von` vs `fährt zu`, `arbeitet mit`
 * vs `arbeitet bei`). They are dropped from {@link contentTokens} like the
 * other neutral structural prepositions, so the asymmetry veto below is what
 * keeps an opposite relation from collapsing.
 *
 * German contracted forms are canonicalised (`vom` → `von`, `zum`/`zur` →
 * `zu`) so an equivalent contraction still compares equal.
 */
const RELATIONAL_PREPOSITIONS: ReadonlySet<string> = new Set([
  "from",
  "to",
  "for",
  "with",
  "at",
  "by",
  "von",
  "vom",
  "zu",
  "zum",
  "zur",
  "mit",
  "bei",
  "für",
  "fur",
]);

/** `vom`/`von` and `zum`/`zur`/`zu` name the same relation. */
const RELATIONAL_CANONICAL: ReadonlyMap<string, string> = new Map([
  ["vom", "von"],
  ["zum", "zu"],
  ["zur", "zu"],
  ["fur", "für"],
]);

/**
 * Relational-preposition set of one text, lowercased and contraction-normalised.
 *
 * `"The night train runs from Montreal…"` → `{from}`,
 * `"…runs to Montreal…"` → `{to}`.
 */
function relationalPrepositions(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.normalize("NFKC").toLowerCase().matchAll(WORD_RE)) {
    const token = RELATIONAL_CANONICAL.get(match[0]) ?? match[0];
    if (RELATIONAL_PREPOSITIONS.has(token)) found.add(token);
  }
  return found;
}

/**
 * Directional prepositions whose *endpoint* can be swapped without changing
 * the token set: `"from Montreal to Toronto"` and `"from Toronto to Montreal"`
 * carry the same two prepositions and the same two places, so only the
 * `prep → endpoint` pairing tells the two directions apart.
 */
const DIRECTIONAL_PREPOSITIONS: ReadonlySet<string> = new Set(["from", "to", "von", "zu"]);

/** Articles skipped when reading the endpoint that follows a preposition. */
const ENDPOINT_SKIP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "der",
  "die",
  "das",
  "dem",
  "den",
]);

/**
 * Sorted `prep→endpoint` pairs of one text, or `undefined` unless the text
 * carries a *complete* directional frame (a `from`/`von` AND a `to`/`zu`).
 * A bare one-sided `to` (the infinitive in `"loops to represent"`) therefore
 * never takes part in an endpoint comparison.
 */
function directionalEndpoints(text: string): string[] | undefined {
  const tokens: string[] = [];
  for (const match of text.normalize("NFKC").toLowerCase().matchAll(WORD_RE)) {
    tokens.push(RELATIONAL_CANONICAL.get(match[0]) ?? match[0]);
  }
  const hasSource = tokens.some((token) => token === "from" || token === "von");
  const hasTarget = tokens.some((token) => token === "to" || token === "zu");
  if (!hasSource || !hasTarget) return undefined;
  const pairs: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (!DIRECTIONAL_PREPOSITIONS.has(token)) continue;
    let next = index + 1;
    while (next < tokens.length && ENDPOINT_SKIP_WORDS.has(tokens[next] as string)) next += 1;
    const endpoint = tokens[next];
    if (endpoint === undefined) continue;
    pairs.push(`${token}\u2192${endpoint}`);
  }
  return pairs.sort();
}

/** Compare two sorted `prep→endpoint` pair lists. */
function sameTokenSequence(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** English and German month names and abbreviations, canonicalised to `month:N`. */
const MONTH_CANONICAL: ReadonlyMap<string, string> = new Map(
  (
    [
      [1, ["january", "januar", "jan"]],
      [2, ["february", "februar", "feb"]],
      [3, ["march", "märz", "marz", "mär", "mar"]],
      [4, ["april", "apr"]],
      [5, ["may", "mai"]],
      [6, ["june", "juni", "jun"]],
      [7, ["july", "juli", "jul"]],
      [8, ["august", "aug"]],
      [9, ["september", "sept", "sep"]],
      [10, ["october", "oktober", "oct", "okt"]],
      [11, ["november", "nov"]],
      [12, ["december", "dezember", "dec", "dez"]],
    ] as const
  ).flatMap(([month, names]) => names.map((name) => [name, `month:${month}`] as const)),
);

/** Every token that must appear on both sides with the same multiplicity. */
const MANDATORY_CANONICAL: ReadonlyMap<string, string> = new Map([
  ...POLARITY_CANONICAL,
  ...MODIFIER_CANONICAL,
  ...MONTH_CANONICAL,
]);

/**
 * Safe US/UK spelling variants: the same word, never a different value.
 * Applied before the pure-subset comparison.
 */
const SPELLING_CANONICAL: ReadonlyMap<string, string> = new Map([
  ["licence", "license"],
  ["licences", "licenses"],
  ["colour", "color"],
  ["colours", "colors"],
  ["organisation", "organization"],
  ["organisations", "organizations"],
  ["behaviour", "behavior"],
  ["behaviours", "behaviors"],
  ["centre", "center"],
  ["centres", "centers"],
  ["favour", "favor"],
  ["favourite", "favorite"],
  ["analyse", "analyze"],
  ["analysed", "analyzed"],
  ["defence", "defense"],
  ["programme", "program"],
  ["optimise", "optimize"],
  ["optimised", "optimized"],
  ["recognise", "recognize"],
  ["recognised", "recognized"],
]);

/** Canonicalise a numeric token: only English thousands-grouping commas. */
function normalizeNumericToken(token: string): string {
  return EN_THOUSANDS_GROUPING.test(token) ? token.replace(/,/gu, "") : token;
}

/** Comparable numeric multiset (sorted, so equality is order-independent). */
function numericTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(NUMERIC_RE)) {
    const token = normalizeNumericToken(match[0]);
    if (token.length > 0) tokens.push(token);
  }
  return tokens.sort();
}

/** Comparable mandatory-token multiset (polarity, modifiers, months). */
function mandatoryTokens(text: string): string[] {
  const lower = text.normalize("NFKC").toLowerCase().replace(/’/gu, "'");
  const tokens: string[] = [];
  for (const match of lower.matchAll(CONTRACTION_WORD_RE)) {
    const raw = match[0].replace(/'/gu, "");
    if (raw.length === 0) continue;
    const canonical = MANDATORY_CANONICAL.get(raw);
    if (canonical !== undefined) tokens.push(canonical);
  }
  return tokens.sort();
}

function sameTokenMultiset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Normalise a proper-noun surface form: lowercase, `'s` possessive stripped. */
function normalizeProperNoun(token: string): string {
  return token
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]s$/u, "")
    .replace(/['’]/gu, "");
}

/** Comparable proper-noun / identifier set. */
function properNouns(text: string): Set<string> {
  const nouns = new Set<string>();
  const add = (value: string): void => {
    const normalized = normalizeProperNoun(value);
    if (normalized.length < 2) return;
    if (isRetrievalStopword(normalized)) return;
    if (PARAPHRASE_FUNCTION_WORDS.has(normalized)) return;
    nouns.add(normalized);
    // `Montreal-based` / `Rodriguez-Fraile`: the components are the names a
    // differently-hyphenated or differently-ordered rewrite would use.
    if (/[-_/]/u.test(normalized)) {
      for (const part of normalized.split(/[-_/]+/u)) {
        if (part.length < 2) continue;
        if (isRetrievalStopword(part)) continue;
        nouns.add(part);
      }
    }
  };
  for (const match of text.matchAll(EMAIL_OR_URL_RE)) add(match[0]);
  for (const match of text.matchAll(PROPER_NOUN_RE)) add(match[0]);
  return nouns;
}

/** Every lowercased word token of a text, used to tolerate sentence-initial casing. */
function allWordTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.normalize("NFKC").toLowerCase().matchAll(WORD_RE)) {
    tokens.add(match[0]);
  }
  return tokens;
}

/**
 * Drop thousands grouping so `1,338` and `1338` tokenize identically
 * (`WORD_RE` would otherwise split at the comma). The lookarounds only match
 * an English `,ddd` grouping, never a decimal comma (`3,5` stays `3` + `5`).
 */
const NUMERIC_GROUPING = /(?<=\d{1,3}),(?=\d{3}(?!\d))/gu;

/**
 * Content words: lowercased Unicode tokens minus the purely grammatical
 * {@link PARAPHRASE_FUNCTION_WORDS}. Value-bearing words (bounds, direction,
 * frequency, temporal state, polarity, modals) stay content tokens *and* are
 * checked by the mandatory multiset above.
 */
function contentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const normalizedText = text.normalize("NFKC").toLowerCase().replace(NUMERIC_GROUPING, "");
  for (const match of normalizedText.matchAll(WORD_RE)) {
    const token = SPELLING_CANONICAL.get(match[0]) ?? match[0];
    if (token.length < 2) continue;
    if (PARAPHRASE_FUNCTION_WORDS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

/**
 * True when every proper noun that appears on only one side is a trivial
 * variant of a name the other side also carries.
 *
 * A token is tolerated when
 *  - the other side names it too (case/possessive variants normalise away),
 *  - it is contained in a fuller name on the other side (`Rodriguez` inside
 *    `Rodriguez-Fraile`),
 *  - a component of a hyphenated token is tolerated (`Montreal-based` when the
 *    other side says `Montreal` / `based`), or
 *  - the other side mentions the same word in lowercase (a sentence-initial
 *    capital that is a common word: `Loops` / `loops`).
 * Any other one-sided name — `London` vs `Berlin`, `Alice` vs `Bob` — vetoes.
 */
function properNounsAgree(
  left: Set<string>,
  right: Set<string>,
  leftWords: ReadonlySet<string>,
  rightWords: ReadonlySet<string>,
): boolean {
  const tolerate = (token: string, ours: Set<string>, theirWords: ReadonlySet<string>): boolean => {
    if (ours.has(token)) return true;
    if (theirWords.has(token)) return true;
    for (const other of ours) {
      if (other.includes(token)) return true;
    }
    // `Montreal-based` is tolerated when every component is known on the other
    // side (`Montreal` + `based`), but a wholly different compound still vetoes.
    if (/[-_/]/u.test(token)) {
      const parts = token.split(/[-_/]+/u).filter((part) => part.length >= 2);
      if (parts.length > 0 && parts.every((part) => tolerate(part, ours, theirWords))) {
        return true;
      }
    }
    return false;
  };
  for (const token of left) {
    if (!tolerate(token, right, rightWords)) return false;
  }
  for (const token of right) {
    if (!tolerate(token, left, leftWords)) return false;
  }
  return true;
}

/** Number of tokens of `a` that are absent from `b`. */
function exclusiveCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const token of a) if (!b.has(token)) count += 1;
  return count;
}

/**
 * Deterministic, zero-LLM near-duplicate paraphrase test.
 *
 * `true` means the two strings assert the same value closely enough that a
 * same-author re-assertion under one `claimKey` is one memory unit (B-1);
 * `false` means "not provably the same", so the caller keeps the existing
 * duplicate/contest behaviour. Never throws.
 */
export function isNearDuplicateParaphrase(
  existingContent: string,
  candidateContent: string,
): boolean {
  const existingRaw = String(existingContent ?? "");
  const candidateRaw = String(candidateContent ?? "");
  if (existingRaw.trim().length === 0 || candidateRaw.trim().length === 0) return false;

  // Wave 105: exact rational unit normalization. Equivalent declared
  // quantities (4 hours == 240 minutes, 1024 MiB == 1 GiB) mask cleanly;
  // contested or incomparable quantities veto paraphrase collapse.
  let existing = existingRaw;
  let candidate = candidateRaw;
  const leftQuantities = parseDeclaredQuantities(existingRaw);
  const rightQuantities = parseDeclaredQuantities(candidateRaw);
  if (leftQuantities.length > 0 && rightQuantities.length > 0) {
    const relation = compareQuantityClaims(
      buildQuantityClaim({ text: existingRaw }),
      buildQuantityClaim({ text: candidateRaw }),
    );
    if (relation === "equivalent") {
      existing = maskDeclaredQuantities(existingRaw);
      candidate = maskDeclaredQuantities(candidateRaw);
    } else if (relation === "contested" || relation === "gap" || relation === "compatible") {
      return false;
    }
  }

  // 1. Numbers / dates / versions / percentages / currency must agree exactly.
  if (!sameTokenMultiset(numericTokens(existing), numericTokens(candidate))) return false;

  // 2. Negation / polarity / status / temporal direction / month must agree.
  if (!sameTokenMultiset(mandatoryTokens(existing), mandatoryTokens(candidate))) return false;

  // 3. Two *mutually exclusive* relational prepositions express two different
  //    directions/relations (`from` vs `to`, `for` vs `with`, `by` vs `for`,
  //    DE `von` vs `zu`, `mit` vs `bei`). A preposition only one side carries
  //    stays allowed: that is the passive reorder (`curated by X` / `X
  //    curated`, even when both sides also say `for the museum`) and the
  //    infinitive shortening (`loops to represent` / `loops`).
  const leftPreps = relationalPrepositions(existing);
  const rightPreps = relationalPrepositions(candidate);
  const leftOnlyPreps = [...leftPreps].filter((prep) => !rightPreps.has(prep));
  const rightOnlyPreps = [...rightPreps].filter((prep) => !leftPreps.has(prep));
  if (leftOnlyPreps.length > 0 && rightOnlyPreps.length > 0) return false;

  // 3b. A reversed directional frame keeps the same prepositions *and* the
  //     same endpoints (`from Montreal to Toronto` vs `from Toronto to
  //     Montreal`), so only the `prep→endpoint` pairing can veto it. Both
  //     sides must carry a complete frame for the comparison to be meaningful.
  const leftEndpoints = directionalEndpoints(existing);
  const rightEndpoints = directionalEndpoints(candidate);
  if (
    leftEndpoints !== undefined &&
    rightEndpoints !== undefined &&
    !sameTokenSequence(leftEndpoints, rightEndpoints)
  ) {
    return false;
  }

  // 4. No proper noun may appear on only one side.
  if (
    !properNounsAgree(
      properNouns(existing),
      properNouns(candidate),
      allWordTokens(existing),
      allWordTokens(candidate),
    )
  ) {
    return false;
  }

  // Positive gate: pure containment, never a similarity score.
  const left = contentTokens(existing);
  const right = contentTokens(candidate);
  const smaller = Math.min(left.size, right.size);
  if (smaller < MIN_CONTENT_TOKENS) return false;
  const larger = Math.max(left.size, right.size);
  if (larger > smaller * PARAPHRASE_MAX_LENGTH_RATIO) return false;
  return Math.min(exclusiveCount(left, right), exclusiveCount(right, left)) === 0;
}
