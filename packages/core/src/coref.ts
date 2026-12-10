/**
 * Wave 28 (L7a) — CORE-KG coreference-first extraction plus schema-guided
 * relation normalization (arXiv:2510.26512, OMD-GraphRAG arXiv:2603.25152).
 *
 * Two problems make LLM-extracted triples unusable as a knowledge graph:
 *
 * 1. **Pronouns shred the graph.** A passage that says "Colborn Bell founded
 *    the Museum of Crypto Art in 2020. He later stepped back." produces a
 *    `He -> …` triple whose subject is a dangling pronoun, unless the mention
 *    is bound to its antecedent *before* extraction. CORE-KG resolves mentions
 *    first and grounds the extractor with the bindings.
 * 2. **Open-vocabulary predicates shred the schema.** `CREATED_BY`,
 *    `ESTABLISHED_BY`, `BUILT` and `co_occurs` all describe the same edge, and
 *    the last one describes nothing at all. OMD-GraphRAG normalizes every
 *    predicate onto one closed schema, and — crucially — never silently
 *    promotes an unknown verb to a canonical type.
 *
 * Everything here is pure, deterministic string work: **zero model calls, zero
 * sockets, no clock, no randomness.** That is what makes it safe to run on the
 * write path of every scope, and what lets a benchmark replay it byte-for-byte.
 *
 * The coreference resolver is deliberately *fail-closed* (Wave 28 appendix B):
 * when two antecedents in the closest candidate sentence are both compatible
 * with the pronoun ("John met David. He left.") it returns `ambiguous` with
 * `resolvedEntityId: null` instead of guessing. Downstream triple construction
 * then drops the pronoun instead of inventing a false edge.
 */

// ---------------------------------------------------------------------------
// 1. Relation schema (`cortex/relation-schema@1`)
// ---------------------------------------------------------------------------

export const RELATION_SCHEMA_VERSION = "cortex/relation-schema@1" as const;

/**
 * The closed predicate vocabulary. Every canonical predicate is upper snake
 * case; everything else is stored as `OTHER:<lower_snake_case>`.
 */
export const CANONICAL_RELATION_PREDICATES = [
  "WORKS_FOR",
  "FOUNDED",
  "FOUNDED_BY",
  "PART_OF",
  "LOCATED_IN",
  "AUTHORED",
  "PRODUCED",
  "MEMBER_OF",
  "SUBSIDIARY_OF",
  "SUCCEEDED_BY",
  "CAUSES",
  "PARTICIPATED_IN",
  "OWNS",
  "REGULATES",
] as const;

export type CanonicalRelationPredicate = (typeof CANONICAL_RELATION_PREDICATES)[number];

export interface NormalizedRelationPredicate {
  predicate: string;
  isCanonical: boolean;
  schemaVersion: typeof RELATION_SCHEMA_VERSION;
}

/** Canonical key -> canonical enum, so `works for` and `WORKS_FOR` agree. */
const CANONICAL_PREDICATE_KEYS: Record<string, CanonicalRelationPredicate> = {};
for (const predicate of CANONICAL_RELATION_PREDICATES) {
  CANONICAL_PREDICATE_KEYS[predicate.toLowerCase()] = predicate;
}

/**
 * Surface verbs that mean a canonical predicate. Bounded on purpose: an LLM
 * that invents `HAS_AFFILIATION_WITH` lands in `OTHER:` (visible, reviewable)
 * instead of being silently coerced into `MEMBER_OF`.
 */
const RELATION_SYNONYMS: Record<string, CanonicalRelationPredicate> = {
  // FOUNDED / FOUNDED_BY
  created_by: "FOUNDED_BY",
  established_by: "FOUNDED_BY",
  founded_by: "FOUNDED_BY",
  co_founded_by: "FOUNDED_BY",
  established: "FOUNDED",
  co_founded: "FOUNDED",
  cofounded: "FOUNDED",
  founded: "FOUNDED",
  // WORKS_FOR
  employed_by: "WORKS_FOR",
  employee_of: "WORKS_FOR",
  employed_at: "WORKS_FOR",
  worked_at: "WORKS_FOR",
  works_at: "WORKS_FOR",
  // AUTHORED
  wrote: "AUTHORED",
  written_by: "AUTHORED",
  author_of: "AUTHORED",
  // PRODUCED
  directed: "PRODUCED",
  created: "PRODUCED",
  developed: "PRODUCED",
  built: "PRODUCED",
  produced_by: "PRODUCED",
  // LOCATED_IN
  based_in: "LOCATED_IN",
  situated_in: "LOCATED_IN",
  born_in: "LOCATED_IN",
  headquartered_in: "LOCATED_IN",
  located_at: "LOCATED_IN",
  // PART_OF
  belongs_to: "PART_OF",
  component_of: "PART_OF",
  part_of_group: "PART_OF",
  // OWNS
  acquired: "OWNS",
  possesses: "OWNS",
  owned_by: "OWNS",
  // CAUSES
  leads_to: "CAUSES",
  lead_to: "CAUSES",
  triggers: "CAUSES",
  induces: "CAUSES",
  caused_by: "CAUSES",
  // REGULATES
  governed_by: "REGULATES",
  oversees: "REGULATES",
  supervised_by: "REGULATES",
  // SUCCEEDED_BY
  replaced_by: "SUCCEEDED_BY",
  followed_by: "SUCCEEDED_BY",
  succeeded_by: "SUCCEEDED_BY",
  // PARTICIPATED_IN
  attended: "PARTICIPATED_IN",
  joined: "PARTICIPATED_IN",
  participated_in: "PARTICIPATED_IN",
  // MEMBER_OF / SUBSIDIARY_OF stay canonical under their own names
  member_of: "MEMBER_OF",
  subsidiary_of: "SUBSIDIARY_OF",
};

/**
 * Co-occurrence and generic-relation junk. These carry no relation semantics —
 * a `co_occurs` edge asserts only that two names shared a window, which is
 * exactly the false bridge a graph must not store as fact.
 */
const RELATION_JUNK_PREDICATES = new Set<string>([
  // co-occurrence sugar
  "co_occurs",
  "co_occur",
  "cooccur",
  "cooccurrence",
  "co_occurrence",
  "co_occurs_with",
  "cooccur_with",
  // generic association
  "related",
  "related_to",
  "relates_to",
  "relation",
  "associated",
  "associated_with",
  "association",
  "connected_to",
  "connection",
  "links_to",
  "linked_to",
  // mention / attribution noise
  "mention",
  "mentions",
  "mentioned",
  "mentioned_in",
  "references",
  "refers_to",
  // copulas and bare possession
  "has",
  "have",
  "had",
  "is",
  "was",
  "are",
  "were",
  "be",
  "been",
  "being",
  "does",
  "do",
  // taxonomy filler
  "is_a",
  "isa",
  "has_a",
  // pure connector fragments
  "of",
  "in",
  "to",
  "with",
  "and",
  "or",
]);

const MIN_PREDICATE_CHARS = 2;
const MAX_PREDICATE_CHARS = 48;

/** Lowercase snake key: `"works for"` / `"Works-For"` -> `"works_for"`. */
function toSnakeKey(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+/u, "")
    .replace(/_+$/u, "");
}

/**
 * Normalizes a raw predicate into the closed relation schema.
 *
 * Returns `null` for junk (co-occurrence, generic association, copulas, empty,
 * non-verb garbage) so the caller can drop the triple. A valid verb outside the
 * canonical 14 becomes `OTHER:<lower_snake_case>` with `isCanonical: false`, so
 * an unknown predicate is *visible* in the graph but never silently becomes a
 * canonical typed edge.
 */
export function normalizeSchemaPredicate(raw: string): NormalizedRelationPredicate | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0) return null;

  // `OTHER:married_to`, `OTHER_married_to`, `other-married to` all unwrap to
  // the same non-canonical verb.
  const otherPrefixed = /^other\s*[:_-]\s*(.+)$/iu.exec(trimmed);
  const bodySource = otherPrefixed ? (otherPrefixed[1] as string).trim() : trimmed;
  if (bodySource.length === 0) return null;

  const key = toSnakeKey(bodySource);
  if (key.length === 0) return null;
  if (RELATION_JUNK_PREDICATES.has(key)) return null;
  if (key.length < MIN_PREDICATE_CHARS || key.length > MAX_PREDICATE_CHARS) return null;
  // A verb needs a letter; `2020`, `!!!`, `12-34` are all garbage.
  if (!/\p{L}/u.test(key)) return null;
  if (/^\p{N}+$/u.test(key)) return null;

  const canonical = CANONICAL_PREDICATE_KEYS[key] ?? RELATION_SYNONYMS[key];
  if (canonical !== undefined) {
    return {
      predicate: canonical,
      isCanonical: true,
      schemaVersion: RELATION_SCHEMA_VERSION,
    };
  }
  return {
    predicate: `OTHER:${key}`,
    isCanonical: false,
    schemaVersion: RELATION_SCHEMA_VERSION,
  };
}

// ---------------------------------------------------------------------------
// 2. Type-aware in-window coreference resolution
// ---------------------------------------------------------------------------

export type CorefEntityKind =
  | "Person"
  | "Organization"
  | "Location"
  | "Work"
  | "Product"
  | "Concept"
  | "Event"
  | "Technology"
  | string;

export type CorefGenderHint = "male" | "female" | "neutral" | "plural" | "unknown";

export interface CorefAntecedent {
  entityId: string;
  name: string;
  normalizedName: string;
  kind?: CorefEntityKind;
  genderHint?: CorefGenderHint;
  sentenceIndex: number;
  startOffset: number;
  endOffset: number;
  isPrimary?: boolean;
}

export interface ResolvedMention {
  pronoun: string;
  spanStart: number;
  spanEnd: number;
  sentenceIndex: number;
  resolvedEntityId: string | null;
  resolvedEntityName?: string;
  status: "resolved" | "ambiguous" | "unresolved";
  reason?: string;
}

export interface ResolveCorefInput {
  windowText: string;
  mentions: readonly CorefAntecedent[];
  aliases?: ReadonlyMap<string, string>;
}

/** Only the head of a window is scanned; coreference is local by design. */
const MAX_WINDOW_CHARS = 40_000;
/** Upper bound on pronouns resolved per window. */
const MAX_PRONOUNS = 256;
/** Same sentence plus two preceding sentences, per the wave-28 contract. */
const COREF_SENTENCE_LOOKBACK = 2;

const PERSON_KIND = "person";
const NON_PERSON_KINDS: ReadonlySet<string> = new Set([
  "organization",
  "location",
  "work",
  "product",
  "technology",
  "concept",
  "event",
]);

/**
 * Given-name hint tables. Bounded (common English + German given names) so a
 * surname that happens to look like a first name cannot silently gender a
 * person; anything missing falls back to `unknown`, which is non-committal and
 * therefore safe for both `he` and `she` (never for the opposite gender).
 */
const MALE_GIVEN_NAMES: ReadonlySet<string> = new Set([
  "aaron", "adam", "albert", "alexander", "andrew", "anton", "arthur", "benjamin",
  "bernhard", "brian", "carl", "charles", "christian", "christopher", "daniel",
  "david", "dennis", "dieter", "donald", "edward", "emil", "eric", "erik",
  "ernst", "felix", "frank", "franz", "frederick", "friedrich", "george",
  "gerald", "gregor", "hans", "harry", "heinrich", "helmut", "henry", "herbert",
  "hugo", "ian", "jack", "jacob", "james", "jason", "joachim", "joe", "johann",
  "johannes", "john", "jonas", "josef", "joseph", "jürgen", "jurgen", "karl",
  "kevin", "klaus", "leon", "louis", "lucas", "lukas", "mark", "martin",
  "matthew", "max", "maximilian", "michael", "nicholas", "nick", "norbert",
  "oliver", "otto", "patrick", "paul", "peter", "philip", "ralph", "richard",
  "robert", "roger", "ronald", "rudi", "rudolf", "samuel", "sebastian", "simon",
  "stefan", "stephen", "steven", "thomas", "tim", "timothy", "tobias", "tom",
  "ulrich", "victor", "walter", "werner", "william", "wolfgang",
]);

const FEMALE_GIVEN_NAMES: ReadonlySet<string> = new Set([
  "adele", "agnes", "alexandra", "alice", "alicia", "amanda", "amy", "andrea",
  "angela", "anja", "anna", "anne", "annette", "annie", "astrid", "barbara",
  "beatrice", "bettina", "birgit", "brigitte", "carmen", "carol", "caroline",
  "catherine", "charlotte", "christina", "christine", "claire", "clara",
  "claudia", "daniela", "deborah", "diana", "doris", "dorothy", "edith",
  "elena", "elisabeth", "elizabeth", "ella", "ellen", "elsa", "emily", "emma",
  "erika", "esther", "eva", "evelyn", "frances", "franziska", "gabriele",
  "gerda", "gisela", "grace", "hannah", "heidi", "helen", "helena", "hildegard",
  "ingrid", "irene", "iris", "isabel", "isabella", "jane", "janet", "jennifer",
  "jessica", "joan", "johanna", "judith", "julia", "julie", "karen",
  "katharina", "katherine", "kathleen", "katrin", "kirsten", "laura", "lea",
  "lena", "leonie", "lilly", "linda", "lisa", "lisbeth", "lucy", "magdalena",
  "maria", "marianne", "marie", "marion", "martha", "mary", "melanie", "mia",
  "michelle", "monika", "nancy", "natalie", "nicole", "nina", "olga", "olivia",
  "pamela", "patricia", "paula", "petra", "rachel", "rebecca", "renate", "rosa",
  "rosemarie", "ruth", "sabine", "sandra", "sara", "sarah", "sharon", "silke",
  "simone", "sofia", "sonja", "sophia", "susan", "susanne", "sylvia", "tanja",
  "teresa", "theresa", "tina", "ulrike", "ursula", "vanessa", "vera",
  "veronica", "victoria", "virginia", "waltraud", "wendy", "yvonne",
]);

const MALE_HONORIFICS: ReadonlySet<string> = new Set([
  "mr", "mister", "sir", "king", "prince", "father", "herr", "lord", "duke",
  "emperor", "pope",
]);

const FEMALE_HONORIFICS: ReadonlySet<string> = new Set([
  "ms", "mrs", "miss", "madam", "lady", "queen", "princess", "mother", "frau",
  "duchess", "empress",
]);

/**
 * Infers a pronoun-compatibility hint from an entity name and (optional) type.
 *
 * Non-person types are `neutral`: "it" may refer to an organization, a work or
 * a place, and a person pronoun may not. For person names a *bounded* given-name
 * / honorific table gives `male` / `female`; everything else is `unknown`, which
 * still resolves when it is the only candidate but never overrides a known
 * opposite-gender antecedent.
 */
export function inferGenderHint(name: string, kind?: string): CorefGenderHint {
  const normalizedKind =
    typeof kind === "string" && kind.trim().length > 0 ? kind.trim().toLowerCase() : null;
  if (normalizedKind !== null && normalizedKind !== PERSON_KIND) return "neutral";

  const tokens = name
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((token) => token.length > 0);

  for (const token of tokens) {
    if (MALE_HONORIFICS.has(token)) return "male";
    if (FEMALE_HONORIFICS.has(token)) return "female";
  }
  for (const token of tokens) {
    if (MALE_GIVEN_NAMES.has(token)) return "male";
    if (FEMALE_GIVEN_NAMES.has(token)) return "female";
  }
  return "unknown";
}

interface SentenceSpan {
  index: number;
  start: number;
  end: number;
  text: string;
}

const SENTENCE_TERMINATORS: ReadonlySet<string> = new Set([".", "!", "?", "。", "！", "？"]);

/**
 * Abbreviations whose full stop must not split a sentence. Company suffixes
 * (`Inc.`, `Corp.`) are deliberately absent: they end sentences far more often
 * than they appear mid-sentence in institutional prose.
 */
const SENTENCE_ABBREVIATIONS: ReadonlySet<string> = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "no", "fig",
  "approx", "dept", "univ",
]);

/**
 * Splits a window into sentence spans with exact offsets into the source text.
 * Offsets are what make the resolver auditable: a resolved mention always points
 * at the literal pronoun characters, never a reconstructed span.
 */
function splitSentences(text: string): SentenceSpan[] {
  const sentences: SentenceSpan[] = [];
  let start = 0;

  const push = (endExclusive: number): void => {
    let from = start;
    let to = endExclusive;
    while (from < to && /\s/u.test(text.charAt(from))) from += 1;
    while (to > from && /\s/u.test(text.charAt(to - 1))) to -= 1;
    if (to > from) {
      sentences.push({
        index: sentences.length,
        start: from,
        end: to,
        text: text.slice(from, to),
      });
    }
    start = endExclusive;
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\n") {
      push(index);
      continue;
    }
    if (!SENTENCE_TERMINATORS.has(char)) continue;

    const next = index + 1 < text.length ? text.charAt(index + 1) : "";
    // `3.5`, `foo.bar`, `e.g.` inside a token: not a sentence boundary.
    if (next.length > 0 && !/\s/u.test(next)) continue;

    if (char === "." && index > 0) {
      const before = text.slice(Math.max(0, index - 32), index);
      const tokenMatch = /([\p{L}]+)$/u.exec(before);
      const token = tokenMatch ? (tokenMatch[1] as string).toLowerCase() : "";
      const previous = text.charAt(index - 1);
      // Initial ("J. Fox") or a known abbreviation ("Mr. Smith") — keep going.
      if (token.length === 1 && /\p{Lu}/u.test(previous)) continue;
      if (SENTENCE_ABBREVIATIONS.has(token)) continue;
    }

    let end = index + 1;
    while (end < text.length && SENTENCE_TERMINATORS.has(text.charAt(end))) end += 1;
    push(end);
    index = end - 1;
  }
  push(text.length);
  return sentences;
}

/** Sentence index containing `offset`, clamped to the nearest real sentence. */
function sentenceIndexAt(sentences: readonly SentenceSpan[], offset: number): number {
  let fallback = Math.max(0, sentences.length - 1);
  for (const sentence of sentences) {
    if (offset >= sentence.end) continue;
    if (offset >= sentence.start) return sentence.index;
    fallback = Math.max(0, sentence.index - 1);
    break;
  }
  return fallback;
}

type PronounCategory =
  | "male_person"
  | "female_person"
  | "person_any"
  | "thing"
  | "plural"
  | "organization"
  | "location"
  | "work_or_concept";

interface PronounDefinition {
  surface: string;
  category: PronounCategory;
}

/**
 * Anaphoric surface forms. Multi-word definite descriptions are included
 * because institutional prose leans on them ("the company", "the institution")
 * and because their *kind* is a strong, deterministic disambiguator.
 */
const PRONOUN_DEFINITIONS: readonly PronounDefinition[] = [
  { surface: "he", category: "male_person" },
  { surface: "him", category: "male_person" },
  { surface: "his", category: "male_person" },
  { surface: "himself", category: "male_person" },
  { surface: "she", category: "female_person" },
  { surface: "her", category: "female_person" },
  { surface: "hers", category: "female_person" },
  { surface: "herself", category: "female_person" },
  { surface: "it", category: "thing" },
  { surface: "its", category: "thing" },
  { surface: "itself", category: "thing" },
  { surface: "they", category: "plural" },
  { surface: "them", category: "plural" },
  { surface: "their", category: "plural" },
  { surface: "the company", category: "organization" },
  { surface: "the organization", category: "organization" },
  { surface: "the firm", category: "organization" },
  { surface: "the institution", category: "organization" },
  { surface: "the museum", category: "organization" },
  { surface: "the city", category: "location" },
  { surface: "the country", category: "location" },
  { surface: "the film", category: "work_or_concept" },
  { surface: "the study", category: "work_or_concept" },
  { surface: "the author", category: "person_any" },
  { surface: "the director", category: "person_any" },
  { surface: "the founder", category: "person_any" },
];

const PRONOUN_BY_SURFACE: ReadonlyMap<string, PronounDefinition> = new Map(
  PRONOUN_DEFINITIONS.map((definition) => [definition.surface, definition]),
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Lowercase and sentence-initial capitalized surface forms. */
function surfaceVariants(surface: string): string[] {
  const head = surface.charAt(0);
  const capitalized = head.toUpperCase() + surface.slice(1);
  return capitalized === surface ? [surface] : [surface, capitalized];
}

function buildPronounRegex(): RegExp {
  const alternatives = PRONOUN_DEFINITIONS.flatMap((definition) =>
    surfaceVariants(definition.surface).map(escapeRegExp),
  );
  // Longest first so "the company" wins over any shorter overlap.
  alternatives.sort((a, b) => b.length - a.length);
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}_])`,
    "gu",
  );
}

function normalizedMentionKind(mention: CorefAntecedent): string | null {
  const kind = mention.kind;
  if (typeof kind !== "string") return null;
  const trimmed = kind.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function effectiveGenderHint(mention: CorefAntecedent): CorefGenderHint {
  if (mention.genderHint !== undefined) return mention.genderHint;
  return inferGenderHint(mention.name, mention.kind);
}

/**
 * Type/gender gate. A mismatch is a hard rejection (never a soft score), which
 * is what keeps "He" out of an organization and "it" out of a person.
 */
function isPronounCompatible(category: PronounCategory, mention: CorefAntecedent): boolean {
  const kind = normalizedMentionKind(mention);
  const gender = effectiveGenderHint(mention);
  switch (category) {
    case "male_person":
      return kind === PERSON_KIND && (gender === "male" || gender === "unknown");
    case "female_person":
      return kind === PERSON_KIND && (gender === "female" || gender === "unknown");
    case "person_any":
      return kind === PERSON_KIND;
    case "thing":
      if (kind === PERSON_KIND) return false;
      if (kind !== null && NON_PERSON_KINDS.has(kind)) return true;
      return gender === "neutral";
    case "plural":
      // Singular "they": anything not explicitly gendered as one person.
      return gender !== "male" && gender !== "female";
    case "organization":
      return kind === "organization";
    case "location":
      return kind === "location";
    case "work_or_concept":
      return kind === "work" || kind === "concept";
    default:
      return false;
  }
}

/** Canonical identity key; an alias entry on either side unifies the mentions. */
function canonicalEntityKey(
  mention: CorefAntecedent,
  aliases: ReadonlyMap<string, string> | undefined,
): string {
  if (aliases === undefined || aliases.size === 0) return mention.entityId;
  const byNormalizedName = aliases.get(mention.normalizedName);
  if (byNormalizedName !== undefined) return byNormalizedName;
  const byName = aliases.get(mention.name.toLowerCase());
  if (byName !== undefined) return byName;
  const byId = aliases.get(mention.entityId);
  if (byId !== undefined) return byId;
  return mention.entityId;
}

/** Representative mention inside one canonical entity: primary, else latest. */
function pickRepresentative(group: readonly CorefAntecedent[]): CorefAntecedent {
  const primary = group.filter((mention) => mention.isPrimary === true);
  const pool = primary.length > 0 ? primary : group;
  let best = pool[0] as CorefAntecedent;
  for (const mention of pool) {
    if (mention.endOffset > best.endOffset) best = mention;
  }
  return best;
}

/**
 * Resolves anaphoric pronouns inside one window against typed antecedents.
 *
 * Rules, in order:
 *  - only the current sentence and the two preceding ones are searched;
 *  - inside the current sentence only mentions that *end before* the pronoun;
 *  - candidates must pass the type/gender gate;
 *  - the nearest sentence that yields any compatible candidate decides, and if
 *    that sentence yields **two or more distinct entities** the result is
 *    `ambiguous` with `resolvedEntityId: null` (never guess, never backtrack to
 *    an older, more convenient antecedent);
 *  - no compatible candidate anywhere -> `unresolved`, so triple construction
 *    can drop the pronoun cleanly.
 */
export function resolveCoref(input: ResolveCorefInput): ResolvedMention[] {
  const rawText = typeof input.windowText === "string" ? input.windowText : "";
  if (rawText.trim().length === 0) return [];
  const text = rawText.length > MAX_WINDOW_CHARS ? rawText.slice(0, MAX_WINDOW_CHARS) : rawText;

  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];

  const mentions = Array.isArray(input.mentions) ? input.mentions : [];
  const aliases = input.aliases;

  const buckets = new Map<number, CorefAntecedent[]>();
  for (const mention of mentions) {
    const declared = mention.sentenceIndex;
    const sentenceIndex =
      Number.isInteger(declared) && declared >= 0 && declared < sentences.length
        ? declared
        : sentenceIndexAt(sentences, mention.startOffset);
    const bucket = buckets.get(sentenceIndex);
    if (bucket === undefined) buckets.set(sentenceIndex, [mention]);
    else bucket.push(mention);
  }

  const resolved: ResolvedMention[] = [];
  const regex = buildPronounRegex();
  let pronounCount = 0;

  for (const match of text.matchAll(regex)) {
    if (pronounCount >= MAX_PRONOUNS) break;
    const pronoun = match[0];
    const spanStart = match.index ?? 0;
    const spanEnd = spanStart + pronoun.length;
    const definition = PRONOUN_BY_SURFACE.get(pronoun.toLowerCase());
    if (definition === undefined) continue;
    // A pronoun inside an entity span ("The Company" as a name) is not anaphoric.
    const insideMention = mentions.some(
      (mention) =>
        mention.endOffset > mention.startOffset &&
        mention.startOffset <= spanStart &&
        mention.endOffset >= spanEnd,
    );
    if (insideMention) continue;

    const sentenceIndex = sentenceIndexAt(sentences, spanStart);
    let resolvedEntityId: string | null = null;
    let resolvedEntityName: string | undefined;
    let status: ResolvedMention["status"] = "unresolved";
    let reason: string | undefined = "no_compatible_antecedent_in_window";

    for (let distance = 0; distance <= COREF_SENTENCE_LOOKBACK; distance += 1) {
      const candidateIndex = sentenceIndex - distance;
      if (candidateIndex < 0) break;
      const candidates = buckets.get(candidateIndex);
      if (candidates === undefined || candidates.length === 0) continue;

      const compatible = candidates.filter((mention) => {
        // Same-sentence cataphora is out of scope: the antecedent must precede.
        if (distance === 0 && mention.endOffset > spanStart) return false;
        return isPronounCompatible(definition.category, mention);
      });
      if (compatible.length === 0) continue;

      const groups = new Map<string, CorefAntecedent[]>();
      for (const mention of compatible) {
        const key = canonicalEntityKey(mention, aliases);
        const group = groups.get(key);
        if (group === undefined) groups.set(key, [mention]);
        else group.push(mention);
      }

      if (groups.size === 1) {
        const group = [...groups.values()][0] as CorefAntecedent[];
        const representative = pickRepresentative(group);
        resolvedEntityId = canonicalEntityKey(representative, aliases);
        resolvedEntityName = representative.name;
        status = "resolved";
        reason = undefined;
      } else {
        // Fail-closed: two same-gender / same-kind names in the closest
        // sentence are genuinely ambiguous. Guessing here is how a graph grows
        // confident false edges.
        status = "ambiguous";
        reason = "multiple_compatible_antecedents";
      }
      break;
    }

    pronounCount += 1;
    resolved.push({
      pronoun,
      spanStart,
      spanEnd,
      sentenceIndex,
      resolvedEntityId,
      ...(resolvedEntityName !== undefined ? { resolvedEntityName } : {}),
      status,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  return resolved;
}

/**
 * Compact deterministic grounding block for the extractor prompt.
 *
 * Only `resolved` bindings are emitted; ambiguous and unresolved pronouns are
 * left out so the extractor cannot act on a guess. The block is *prompt
 * scaffolding only* — `evidence.content`, `contentHash` and the signature stay
 * byte-identical.
 */
export function buildCorefPromptPreamble(resolved: readonly ResolvedMention[]): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const mention of resolved) {
    if (mention.status !== "resolved") continue;
    if (mention.resolvedEntityId === null) continue;
    const name = mention.resolvedEntityName ?? mention.resolvedEntityId;
    const key = `${mention.sentenceIndex}\u0000${mention.pronoun.toLowerCase()}\u0000${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`Sentence ${mention.sentenceIndex + 1}: "${mention.pronoun}" -> ${name}`);
  }
  if (lines.length === 0) return "";
  return ["Coreference grounding (window-local, deterministic):", ...lines].join("\n");
}
