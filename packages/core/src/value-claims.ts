/**
 * Wave 36 (L3) — the zero-LLM deterministic value-claim pre-pass.
 *
 * The extractor spends output tokens on the one thing a regex is better at: a
 * *verbatim* sentence that names a known entity and carries a high-precision
 * structured value (`2024-03-01`, `55 %`, `1.4 nm`, `ISO-27001`). Those claims
 * are the ones a retrieval/contradiction layer joins on, and they are the ones
 * a paraphrasing model most often mangles.
 *
 * {@link extractDeterministicValueClaims} therefore emits claims with **zero
 * model calls** from the chunk text itself:
 *
 *  - it splits the content into offset-exact sentence spans
 *    ({@link splitIntoSentences}), so `quote === sentence` is a verbatim
 *    substring of `content` *by construction* — the same guarantee the
 *    `WriteGateway` verbatim check enforces for an LLM quote;
 *  - it keeps a sentence only when it mentions a *known* entity (exact,
 *    case-insensitive surface match) **and** carries at least one structured
 *    value from four high-precision families (date, percentage, quantity with
 *    unit, technical code);
 *  - a bare four-digit year is never a value on its own, so `In 2024 the
 *    company grew` yields nothing;
 *  - it deduplicates by claim key and caps at {@link
 *    DETERMINISTIC_VALUE_CLAIM_MAX} claims per chunk in sentence order, so a
 *    replay is byte-identical.
 *
 * The module is pure: no clock, no I/O, no randomness. The worker persists the
 * claims through the existing `assertClaims` / `WriteGateway` path, which keeps
 * I11 integrity and the `forget()` cascade exactly as they were, and counts
 * them in `efficiency.valueClaimsAdded`.
 */

import { buildEntityScopedClaimKey, normalizeClaimSegment } from "./facet-coverage.ts";
import { splitIntoSentences } from "./subject-mentions.ts";

/** Claims one chunk may contribute (deterministic cap, never a quality claim). */
export const DETERMINISTIC_VALUE_CLAIM_MAX = 6;
/** Shortest entity surface the matcher considers (matches the junk filter). */
const MIN_ENTITY_NAME_CHARS = 2;
/** Sentences longer than this are skipped: a quote is a sentence, not a wall. */
const MAX_SENTENCE_CHARS = 1_000;

/** One known entity the matcher may bind a sentence to (display name only). */
export interface DeterministicValueClaimEntity {
  name: string;
}

/** One extracted claim, in exactly the worker's `assertClaims` claim shape. */
export interface DeterministicValueClaim {
  /** `<normalized_entity>#<attribute>`, never generic. */
  claimKey: string;
  /** Always `fact`: the sentence states a concrete value. */
  kind: "fact";
  /** The sentence body (verbatim, whitespace-normalized only by the source). */
  content: string;
  /** The exact sentence span; a substring of `content` **by construction**. */
  quote: string;
  /** Display name of the entity the sentence was bound to. */
  subjectName: string;
  /** Claim-key attribute (`date_2024_03_01`, `percentage_55`, …). */
  attribute: string;
}

export interface ExtractDeterministicValueClaimsInput {
  /** The chunk text (evidence content or a long-document window). */
  content: string;
  /** Known entities of the scope/batch; only display names are used. */
  entities: readonly DeterministicValueClaimEntity[];
  /** Claims per chunk (default {@link DETERMINISTIC_VALUE_CLAIM_MAX}). */
  maxClaims?: number;
}

/* ------------------------------------------------------------- value families */

const MONTH =
  "(?:January|February|March|April|May|June|July|August|September|October|November|December|" +
  "Januar|Februar|März|Maerz|Mai|Juni|Juli|Oktober|Dezember)";

/**
 * High-precision value families, in tie-break priority order.
 *
 * Each pattern is deliberately narrow: a false positive here creates a claim
 * with no model in the loop, so the matcher only accepts a shape that is a
 * value in essentially every domain.
 */
const VALUE_FAMILIES: readonly { family: string; pattern: RegExp }[] = [
  {
    // `ISO-27001`, `CVE-2024`, `Node-3` — an uppercase code, never a word.
    family: "code",
    pattern: /\b[A-Z]{2,6}-\d{1,6}\b/gu,
  },
  {
    // ISO date, `5 March 2024`, `March 5, 2024` and `5. März 2024`.
    family: "date",
    pattern: new RegExp(
      [
        "\\b\\d{4}-\\d{2}-\\d{2}\\b",
        `\\b\\d{1,2}\\.?\\s+${MONTH}\\s+\\d{4}\\b`,
        `\\b${MONTH}\\s+\\d{1,2},\\s*\\d{4}\\b`,
      ].join("|"),
      "giu",
    ),
  },
  {
    // `55 %`, `12.5%` — a rate, never a bare number.
    family: "percentage",
    pattern: /\b\d+(?:[.,]\d+)?\s?%/gu,
  },
  {
    // A quantity with an explicit unit. Longest units first so `million`
    // wins the alternation over `m` ("3 million users" is a quantity, "3 m" a
    // length — both are valid, and the unit decides the attribute).
    family: "quantity",
    pattern:
      /\b\d+(?:[.,]\d+)?\s*(?:million|billion|years?|hours?|days?|GHz|MHz|GWh|MWh|Hz|min|km|kg|mg|GB|MB|TB|MW|kW|cm|mm|nm|ms|USD|EUR|s|g|m)\b/giu,
  },
];

/** One value occurrence inside a sentence. */
interface ValueMatch {
  family: string;
  surface: string;
  index: number;
}

/** First structural value of a sentence (earliest position, family priority). */
function firstValue(sentence: string): ValueMatch | undefined {
  let best: ValueMatch | undefined;
  for (const { family, pattern } of VALUE_FAMILIES) {
    // One shared RegExp per family: `lastIndex` must reset per sentence.
    const regex = new RegExp(pattern.source, pattern.flags);
    const match = regex.exec(sentence);
    if (match === null || match.index === undefined) continue;
    if (best === undefined || match.index < best.index) {
      best = { family, surface: match[0], index: match.index };
    }
  }
  return best;
}

/* --------------------------------------------------------------- entity match */

function isWordChar(char: string | undefined): boolean {
  if (char === undefined || char === "") return false;
  return /[\p{L}\p{N}_]/u.test(char);
}

/**
 * The earliest known entity mentioned in a sentence, as an exact
 * case-insensitive surface match with word boundaries on both sides.
 *
 * Word boundaries matter: a curated `Art` must not bind `Article`, and a
 * one-character or empty name is never a subject.
 */
function firstEntityMention(
  sentence: string,
  entities: readonly { name: string }[],
): { name: string; index: number } | undefined {
  const lowered = sentence.toLowerCase();
  let best: { name: string; index: number } | undefined;
  for (const entity of entities) {
    const name = typeof entity?.name === "string" ? entity.name.replace(/\s+/gu, " ").trim() : "";
    if (name.length < MIN_ENTITY_NAME_CHARS) continue;
    const needle = name.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lowered.indexOf(needle, from);
      if (at === -1) break;
      const before = at === 0 ? undefined : lowered[at - 1];
      const after = lowered[at + needle.length];
      if (!isWordChar(before) && !isWordChar(after)) {
        if (best === undefined || at < best.index) best = { name, index: at };
        break;
      }
      from = at + 1;
    }
  }
  return best;
}

/* ---------------------------------------------------------------- extraction */

/**
 * Extracts the deterministic value claims of one chunk.
 *
 * Deterministic order: sentence order, then the first structural value of that
 * sentence, then the earliest entity mention. Deduplicated by claim key (so the
 * same fact stated twice is one claim) and capped at `maxClaims`.
 */
export function extractDeterministicValueClaims(
  input: ExtractDeterministicValueClaimsInput,
): DeterministicValueClaim[] {
  const content = typeof input?.content === "string" ? input.content : "";
  if (content.length === 0) return [];
  const maxClaims =
    typeof input.maxClaims === "number" && Number.isFinite(input.maxClaims)
      ? Math.max(0, Math.trunc(input.maxClaims))
      : DETERMINISTIC_VALUE_CLAIM_MAX;
  if (maxClaims === 0) return [];

  // Dedupe the entity surfaces by normalized form (first spelling wins), so a
  // curated name and an alias of the same entity cannot both bind a sentence.
  const entities: Array<{ name: string }> = [];
  const seenEntities = new Set<string>();
  for (const entity of Array.isArray(input.entities) ? input.entities : []) {
    const name = typeof entity?.name === "string" ? entity.name.replace(/\s+/gu, " ").trim() : "";
    if (name.length < MIN_ENTITY_NAME_CHARS) continue;
    const key = name.toLowerCase();
    if (seenEntities.has(key)) continue;
    seenEntities.add(key);
    entities.push({ name });
  }
  if (entities.length === 0) return [];

  const claims: DeterministicValueClaim[] = [];
  const seenKeys = new Set<string>();
  for (const span of splitIntoSentences(content)) {
    const sentence = span.text;
    if (sentence.length === 0 || sentence.length > MAX_SENTENCE_CHARS) continue;
    const value = firstValue(sentence);
    if (value === undefined) continue;
    const mention = firstEntityMention(sentence, entities);
    if (mention === undefined) continue;

    const valueSlug = normalizeClaimSegment(value.surface);
    if (valueSlug.length === 0) continue;
    const claimKey = buildEntityScopedClaimKey(mention.name, `${value.family}_${valueSlug}`);
    if (claimKey === null) continue;
    if (seenKeys.has(claimKey)) continue;
    seenKeys.add(claimKey);
    claims.push({
      claimKey,
      kind: "fact",
      content: sentence,
      quote: sentence,
      subjectName: mention.name,
      attribute: claimKey.slice(claimKey.indexOf("#") + 1),
    });
    if (claims.length >= maxClaims) break;
  }
  return claims;
}
