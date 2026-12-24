/**
 * Wave 51 — pure packed-evidence sufficiency.
 *
 * Runs after retrieval has applied permissions, filters, packing and token
 * budgets, and decides whether the *returned* passages still support the
 * requested entity and property. It reads only the query, the permitted packed
 * item contents/metadata, and safe caller flags; it never reads calibrated
 * thresholds, clocks or environment.
 *
 * Entity/property rules mirror the abstention gate's specificity-first order,
 * without requiring a calibrated embedder or zero lexical candidates:
 *   1. exact punctuation-sensitive code/version surfaces (`POL-04.2.1`,
 *      `Orion-9`, `2.1.5`, explicit `version N`/`vN`) with sibling collisions;
 *   2. proper-name phrases (`Aurora Payroll`) plus evidence-informed lowercase
 *      entity/code/numeric/morphological near-homonym detection;
 *   3. unsupported premise over single-passage or genuinely linked-pair
 *      coverage (no bag-of-documents union fallacy), with optional lexical-only
 *      coverage floor and short unanchored multi-source ambiguity refusal;
 *   4. safe conflict visibility (top-ranked grounding item only), cross-lingual
 *      detection and multi-hop/bridged caller flags.
 */

import {
  anchorWordSupportedInContent,
  assessPremiseSupport,
  buildQueryEvidenceProfile,
  buildQueryTokenUnits,
  contentSupportsCodeSurface,
  contentSupportsExplicitVersion,
  contentTokensOf,
  coverageForQueryUnits,
  extractCodeAnchors,
  extractCodeSurfaces,
  extractExplicitVersionPhrases,
  isBoilerplateToken,
  isCrossLingualQuery,
  isSiblingCode,
  isSiblingCodeSurface,
  joinedAdjacentTokens,
  matchQueryTermsInContents,
  normalizeWordToken,
  phraseSupportedInContent,
  tokensAreMorphologicallyEqual,
  type CodeAnchor,
  type QueryTokenCoverage,
  type QueryTokenUnit,
} from "./abstention-gate.ts";
import { isRetrievalStopword } from "./stopwords.ts";

/** Structural subset of a packed RecallItem (compatible with `RecallItem[]`). */
export interface PackedSufficiencyItem {
  id: string;
  content: string;
  scopeId?: string;
  type?: "evidence" | "belief";
  contestedAlternatives?: readonly unknown[];
  score?: number;
  sourceUri?: string;
  standing?: string;
  derivedFrom?: readonly string[];
  citations?: ReadonlyArray<{ evidenceId?: string; sourceUri?: string }>;
}

export interface PackedSufficiencyInput {
  query: string;
  /** Permitted, packed items after final budget/token packing. */
  items: readonly PackedSufficiencyItem[];
  /** Safe caller flag: query and passages are expected in different languages. */
  crossLingualLikely?: boolean;
  /** Safe caller flag: a visible conflict is already surfaced to the reader. */
  conflictVisible?: boolean;
  /**
   * Safe caller flag: retrieval resolved the query through a multi-hop,
   * comparative or graph/triple bridge. Cross-passage evidence may legitimately
   * omit a single proper token; exact codes, versions, proper-name phrases and
   * the target premise guard still bind.
   */
  multiHopLikely?: boolean;
  /** Safe caller flag: a triple/graph bridge matched the query. */
  bridgedEvidence?: boolean;
  /**
   * Safe caller flag: the uncalibrated lexical/hash route (no neural rerank).
   * Enables the token-coverage floor, evidence-informed lowercase near-homonym
   * checks and short unanchored multi-source ambiguity refusal. Defaults to
   * false so pure unit contracts (`What is SLA?`) stay unchanged.
   */
  lexicalOnly?: boolean;
  /**
   * Safe caller-supplied alias/canonical surfaces resolved from the query
   * (`MOCA` ↔ `Museum of Crypto Art`). Treated as equivalent query terms.
   */
  queryExpansions?: readonly string[];
  /** Safe caller flag: a returned item was found through its context header. */
  contextMatched?: boolean;
  /** Safe caller flag: a returned belief matched the exact claim-key arm. */
  claimKeyMatched?: boolean;
  /**
   * Optional normalized query tokens observed with zero active document
   * frequency in the live scope index. Pure IR statistic; no content/labels.
   */
  unseenScopeTokens?: ReadonlySet<string> | readonly string[];
}

export type SufficiencyReason =
  | "empty_query"
  | "empty_evidence"
  | "missing_entity_anchor"
  | "near_homonym_mismatch"
  | "insufficient_premise_support"
  | "ambiguous_query";

export interface PackedSufficiencyDiagnostic {
  rule: "packed_sufficiency";
  /** False only when the pass was skipped before evaluating evidence. */
  applied: boolean;
  outcome: "sufficient" | "insufficient" | "skipped";
  reason?: SufficiencyReason;
  crossLingual: boolean;
  conflictVisible: boolean;
  anchorsFound: number;
  anchorsMatched: number;
  propertyTerms: number;
  propertyTermsMatched: number;
  itemCount: number;
}

export interface PackedSufficiencyVerdict {
  sufficient: boolean;
  /** Finite, content-free reason when `sufficient` is false. */
  reason?: SufficiencyReason;
  /**
   * True when a long multi-clause query kept discoverable partial (hop-1)
   * support below the full single-passage coverage floor.
   */
  partialBridge?: boolean;
  diagnostics: PackedSufficiencyDiagnostic;
}

/** Common interchangeable predicate/framing verbs that may be absent while a
 * concrete noun/property still grounds the answer (`releases ship` over
 * `Release trains leave ... rollback`). Never classifies concrete property
 * nouns (`budget`, `salary`, `allowance`, `phone`, `email`, `license`, `port`). */
const INTERCHANGEABLE_PREDICATES: ReadonlySet<string> = new Set([
  "raise", "raises", "raised", "increase", "increases", "increase", "decrease",
  "decreases", "cause", "causes", "caused", "affect", "affects", "affected",
  "reduce", "reduces", "reduced", "standard", "normal", "regular", "default",
  "typical", "ship", "ships", "shipped", "leave", "leaves", "last", "lasts", "run", "runs",
  "work", "works", "apply", "applies", "applied", "need", "needs", "require",
  "requires", "required", "take", "takes", "make", "makes", "give", "gives",
  "say", "says", "tell", "tells", "change", "changes", "happen", "happens",
  "start", "starts", "end", "ends", "include", "includes", "contain",
  "contains", "provide", "provides", "offer", "offers", "hold", "holds",
  "set", "sets", "open", "opens", "close", "closes", "cost", "costs", "pay",
  "pays", "own", "owns", "maintain", "maintains", "manage", "manages",
  "cover", "covers", "allow", "allows", "report", "reports", "show", "shows",
  "describe", "describes", "described", "determine", "determines", "decide",
  "decides", "govern", "governs", "regulate", "regulates", "use", "uses",
  "used", "using", "follow", "follows", "changed", "change", "changes",
  "updated", "update", "updates", "long", "many", "much", "far", "often",
  "fast", "soon", "old", "big", "small", "high", "low", "early", "late",
  "frequently", "frequent", "play", "plays", "played", "depend", "depends", "depended",
  "decision", "decisions", "architecture",
]);

const TEMPORAL_FRAMING_WORDS: ReadonlySet<string> = new Set([
  "current", "currently", "now", "latest", "recent", "recently", "today",
  "existing", "original", "originally", "previous", "previously",
  "often", "usually", "typically", "always", "never", "sometimes",
  "weekly", "daily", "nightly", "hourly", "monthly", "quarterly", "annually", "yearly",
]);

const BROAD_QUERY_CUES: ReadonlySet<string> = new Set([
  "main", "themes", "theme", "across", "all", "overview", "summary",
  "summarize", "summarise", "compare", "list", "risks", "key", "major",
  "overall", "highlights",
]);

/**
 * Framing words that describe the shape of a broad/summary question rather
 * than the asked entity or property (`Summarize all themes across the Argon
 * projects`, `Give an overview of the Aurora Reactor programme`).
 */
const BROAD_FRAMING_WORDS: ReadonlySet<string> = new Set([
  "main", "theme", "themes", "across", "all", "overview", "summary",
  "summarize", "summarise", "programme", "program", "project", "projects",
  "report", "reports", "document", "documents", "workstream", "workstreams",
  "highlights", "major", "overall", "key",
]);

const GERMAN_PREDICATE_WORDS: ReadonlySet<string> = new Set([
  "gilt", "gelten", "galt", "beträgt", "betragen", "lautet", "lauten",
  "besitzt", "verfügt", "erfolgt", "erfolgen", "handelt",
  "welche", "welcher", "welches", "welchem", "welchen", "warum", "wieso",
  "weshalb", "wer", "wann", "wo", "wie",
]);

const BRIDGE_GENERIC_WORDS: ReadonlySet<string> = new Set([
  "note", "notes", "report", "reports", "record", "records", "passage",
  "passages", "document", "documents", "overview", "summary", "filler",
  "entry", "entries", "archive", "topic", "topics", "index", "sample",
  "example", "data", "source", "sources", "item", "items", "text", "detail",
  "details", "section", "sections", "overall", "general", "shared", "common",
]);

/**
 * Compact, general property-concept synonym families (EN/DE) so ordinary
 * lexical paraphrases (`fee` ↔ `costs`, `price` ↔ `fee`, `limit` ↔ `maximum`)
 * are not falsely demoted on the default lexical route while unrelated
 * property substitutions (`budget` vs `location` / `schedule`) still refuse.
 */
const PROPERTY_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  [
    "fee", "fees", "cost", "costs", "price", "prices", "pricing",
    "charge", "charges", "fare", "fares", "tariff", "tariffs",
    "gebühr", "gebühren", "kosten", "preis", "preise",
  ],
  ["duration", "interval", "period", "dauer", "zeitraum"],
  ["limit", "cap", "ceiling", "maximum", "max", "quota", "grenze", "höchstgrenze", "obergrenze"],
  ["schedule", "cadence", "frequency", "zeitplan", "rhythmus"],
];

function propertySynonymsFor(token: string): readonly string[] {
  const lower = normalizeWordToken(token);
  for (const group of PROPERTY_SYNONYM_GROUPS) {
    if (group.includes(lower)) return group;
  }
  return [];
}

function propertyTokenGroundedInContents(
  token: string,
  contents: readonly string[],
): boolean {
  if (coverageForQueryUnits([{ unit: token, tokens: [token] }], contents).matched.length > 0) {
    return true;
  }
  const peers = propertySynonymsFor(token);
  if (peers.length === 0) return false;
  return peers.some(
    (peer) =>
      peer !== normalizeWordToken(token) &&
      coverageForQueryUnits([{ unit: peer, tokens: [peer] }], contents).matched.length > 0,
  );
}

function contentHasSiblingCode(anchor: CodeAnchor, content: string): boolean {
  for (const candidate of extractCodeAnchors(content)) {
    if (isSiblingCode(anchor, candidate)) return true;
  }
  return false;
}

function itemIsContested(item: PackedSufficiencyItem): boolean {
  return (
    (Array.isArray(item.contestedAlternatives) &&
      item.contestedAlternatives.length > 0) ||
    (item.type === "belief" && item.standing === "contested")
  );
}

interface CasedWord {
  raw: string;
  lower: string;
}

function casedWordsOf(content: string): CasedWord[] {
  const matches = String(content ?? "").normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  return matches.map((raw) => ({ raw, lower: normalizeWordToken(raw) }));
}

function isCapitalizedEntityWord(word: CasedWord): boolean {
  if (!/^\p{Lu}[\p{L}\p{N}]*$/u.test(word.raw)) return false;
  // All-caps acronyms (SLA, API) are identifiers handled by code rules, not
  // multi-word entity phrases by themselves.
  if (word.raw.length >= 2 && /^\p{Lu}+$/u.test(word.raw)) return false;
  if (isRetrievalStopword(word.lower)) return false;
  return word.lower.length >= 2;
}

/** Capitalized space-separated multi-word entity phrases retained in evidence content. */
function capitalizedPhrasesOf(content: string): string[][] {
  const phrases: string[][] = [];
  for (const sentence of String(content ?? "").split(/[.!?\n;:]+/u)) {
    const rawWords = sentence.trim().split(/\s+/u).filter(Boolean);
    let run: string[] = [];
    const flush = (): void => {
      if (run.length >= 2) phrases.push([...run]);
      run = [];
    };
    for (const rawWord of rawWords) {
      // Strip leading/trailing punctuation only; keep internal hyphens intact so
      // hyphenated compounds (`Meridian-Datenbank`, `Atlantis-Pager`) are never
      // split into fake multi-word proper-noun phrases.
      const cleaned = rawWord.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (cleaned.includes("-") || cleaned.includes("_")) {
        flush();
        continue;
      }
      const word: CasedWord = { raw: cleaned, lower: normalizeWordToken(cleaned) };
      if (isCapitalizedEntityWord(word)) {
        run.push(word.lower);
      } else {
        flush();
      }
    }
    flush();
  }
  return phrases;
}

function unitMatchesToken(unit: QueryTokenUnit, token: string): boolean {
  if (tokensAreMorphologicallyEqual(unit.unit, token)) return true;
  return unit.tokens.some((candidate) => tokensAreMorphologicallyEqual(candidate, token));
}

function phraseFullyInUnits(phrase: readonly string[], units: readonly QueryTokenUnit[]): boolean {
  return phrase.every((word) => units.some((unit) => unitMatchesToken(unit, word)));
}

function contentGroundsAnchors(
  content: string,
  profile: ReturnType<typeof buildQueryEvidenceProfile>,
  querySurfaces: readonly string[],
): boolean {
  if (querySurfaces.some((surface) => contentSupportsCodeSurface(content, surface))) return true;
  for (const phrase of profile.properPhrases) {
    const words = [...new Set(phrase)];
    if (words.length >= 2 && phraseSupportedInContent(words, content)) return true;
  }
  for (const token of profile.properTokens) {
    if (anchorWordSupportedInContent(token, content)) return true;
  }
  return false;
}

function contentHasFullEvidenceEntityPhrase(
  content: string,
  units: readonly QueryTokenUnit[],
): boolean {
  return capitalizedPhrasesOf(content).some((phrase) => phraseFullyInUnits(phrase, units));
}

function itemGroundsQuery(
  content: string,
  profile: ReturnType<typeof buildQueryEvidenceProfile>,
  querySurfaces: readonly string[],
  units: readonly QueryTokenUnit[],
): boolean {
  if (contentGroundsAnchors(content, profile, querySurfaces)) return true;
  if (contentHasFullEvidenceEntityPhrase(content, units)) return true;
  const coverage = coverageForQueryUnits(units, [content]);
  return coverage.coverage >= 0.5;
}

/**
 * A contested/conflicting item makes a conflict visible ONLY when it is among
 * the top two packed grounding items for this query. An unrelated contested
 * distractor at rank 4/5 must never disable sufficiency for the whole query.
 */
export function conflictVisibleForQuery(
  query: string,
  items: readonly PackedSufficiencyItem[],
): boolean {
  if (!items.some(itemIsContested)) return false;
  const contents = items.map((item) => String(item?.content ?? ""));
  const profile = buildQueryEvidenceProfile(query);
  const units = buildQueryTokenUnits(query, contents);
  const querySurfaces = extractCodeSurfaces(query);
  for (let index = 0; index < Math.min(2, items.length); index += 1) {
    const item = items[index];
    if (item === undefined || !itemIsContested(item)) continue;
    if (
      itemGroundsQuery(
        contents[index] ?? "",
        profile,
        querySurfaces,
        units,
      )
    ) {
      return true;
    }
  }
  return false;
}

function sharedConcreteBridgeTerm(
  leftContent: string,
  rightContent: string,
  queryUnits: readonly QueryTokenUnit[],
): boolean {
  const leftTokens = contentTokensOf(leftContent);
  const rightTokens = contentTokensOf(rightContent);
  const rightSet = new Set(rightTokens);
  const queryTokens = [
    ...new Set(queryUnits.flatMap((unit) => [unit.unit, ...unit.tokens])),
  ];
  for (const token of leftTokens) {
    if (token.length < 4) continue;
    if (isRetrievalStopword(token) || isBoilerplateToken(token)) continue;
    if (BRIDGE_GENERIC_WORDS.has(token)) continue;
    if (queryTokens.some((queryToken) => tokensAreMorphologicallyEqual(token, queryToken))) {
      continue;
    }
    if (rightSet.has(token)) return true;
    for (const other of rightTokens) {
      if (other.length >= 4 && tokensAreMorphologicallyEqual(token, other)) return true;
    }
  }
  return false;
}

function itemsAreLinked(
  items: readonly PackedSufficiencyItem[],
  contents: readonly string[],
  leftIndex: number,
  rightIndex: number,
  queryUnits: readonly QueryTokenUnit[],
  bridgedEvidence: boolean,
): boolean {
  if (bridgedEvidence) return true;
  const left = items[leftIndex];
  const right = items[rightIndex];
  if (left === undefined || right === undefined) return false;
  if (left.derivedFrom?.includes(right.id) || right.derivedFrom?.includes(left.id)) {
    return true;
  }
  if (
    left.citations?.some((citation) => citation.evidenceId === right.id) === true ||
    right.citations?.some((citation) => citation.evidenceId === left.id) === true
  ) {
    return true;
  }
  if (left.sourceUri !== undefined && left.sourceUri === right.sourceUri) return true;
  if (
    left.citations?.some(
      (citation) =>
        citation.sourceUri !== undefined && citation.sourceUri === right.sourceUri,
    ) === true ||
    right.citations?.some(
      (citation) =>
        citation.sourceUri !== undefined && citation.sourceUri === left.sourceUri,
    ) === true
  ) {
    return true;
  }
  return sharedConcreteBridgeTerm(
    contents[leftIndex] ?? "",
    contents[rightIndex] ?? "",
    queryUnits,
  );
}

function editDistanceAtMost(left: string, right: string, max: number): boolean {
  if (Math.abs(left.length - right.length) > max) return false;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = new Array<number>(right.length + 1);
    current[0] = i;
    let rowMin = current[0];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      const value = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
      current[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return false;
    for (let j = 0; j <= right.length; j += 1) previous[j] = current[j] ?? 0;
  }
  return (previous[right.length] ?? max + 1) <= max;
}

function commonPrefixLength(left: string, right: string): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    left[length] === right[length]
  ) {
    length += 1;
  }
  return length;
}

const VERBAL_OR_DERIVATIONAL_SUFFIX = /(?:iert|ieren|ation|tion|sion|ment|ung|heit|keit|ing|ed)$/iu;

function tokensOrthographicallySimilar(queryToken: string, contentToken: string): boolean {
  if (queryToken.length < 4 || contentToken.length < 4) return false;
  if (tokensAreMorphologicallyEqual(queryToken, contentToken)) return false;
  if (queryToken[0] !== contentToken[0]) return false;
  // Derivational verb/noun pairs across EN/DE (`repliziert`/`Replikation`,
  // `escalates`/`Escalation`) share a stem prefix without being entity homonyms.
  if (
    commonPrefixLength(queryToken, contentToken) >= 4 &&
    (VERBAL_OR_DERIVATIONAL_SUFFIX.test(queryToken) ||
      VERBAL_OR_DERIVATIONAL_SUFFIX.test(contentToken))
  ) {
    return false;
  }
  if (editDistanceAtMost(queryToken, contentToken, 2)) return true;
  const prefix = commonPrefixLength(queryToken, contentToken);
  return (
    prefix >= 4 &&
    Math.min(queryToken.length, contentToken.length) >= 5 &&
    Math.abs(queryToken.length - contentToken.length) <= 2
  );
}

function evidenceInformedNearHomonym(
  query: string,
  profile: ReturnType<typeof buildQueryEvidenceProfile>,
  units: readonly QueryTokenUnit[],
  contents: readonly string[],
  crossLingual: boolean,
  unseenScopeTokens?: ReadonlySet<string>,
): boolean {
  if (crossLingual || units.length < 3) return false;
  const rawQueryTokens = contentTokensOf(query);
  const queryTokenCandidates = units.flatMap((unit) => [unit.unit, ...unit.tokens]);
  const contentTokenLists = contents.map((content) => contentTokensOf(content));
  const allContentTokens = [...new Set(contentTokenLists.flat())];

  // 1. Evidence capitalized multi-word phrase shares a word with the query while
  // another phrase word is absent and a distinguishing query token is absent
  // from the grounding passage (`aurora payments sla` vs `Aurora Payroll ...`).
  const lowercaseKeywordQuery = !/\p{Lu}/u.test(query);
  const anyContentPhraseInQuery = contents.some((content) =>
    capitalizedPhrasesOf(content).some((phrase) => phraseFullyInUnits(phrase, units)),
  );
  if (!anyContentPhraseInQuery) for (const content of contents) {
    const contentCoverage = coverageForQueryUnits(units, [content]).coverage;
    if (contentCoverage < 0.5) continue;
    for (const phrase of capitalizedPhrasesOf(content)) {
      const words = [...new Set(phrase)];
      if (words.length < 2) continue;
      const shared = words.filter((word) =>
        units.some((unit) => unitMatchesToken(unit, word)),
      );
      if (shared.length === 0) continue;
      const unshared = words.filter((word) => !shared.includes(word));
      // A phrase split across two passages still has every word present; only
      // a genuinely absent word is a near-homonym substitution.
      if (unshared.length === 0) continue;
      const missingQueryUnits = units.filter(
        (unit) => coverageForQueryUnits([unit], contents).matched.length === 0,
      );
      const missingQueryTokens = units
        .filter(
          (unit) =>
            coverageForQueryUnits([unit], [content]).matched.length === 0 &&
            !isBoilerplateToken(unit.unit) &&
            !INTERCHANGEABLE_PREDICATES.has(unit.unit) &&
            !TEMPORAL_FRAMING_WORDS.has(unit.unit) &&
            !BROAD_FRAMING_WORDS.has(unit.unit) &&
            unit.unit.length >= 2,
        )
        .flatMap((unit) => [unit.unit, ...unit.tokens]);
      if (missingQueryTokens.length > 0) {
        // The evidence phrase's differing word is a plausible near homonym of
        // the distinguishing query token (`Aurora Payroll` vs lowercase
        // `aurora payments`), or the shared head word (phrase[0]) anchors a
        // different second word (`Northgate Logistics` vs `Northgate
        // Analytics`). A phrase sharing only a common second noun (`South
        // Workshop` vs `standard workshop`) is a normal co-occurrence.
        const orthographicCollision = unshared.some((word) =>
          missingQueryTokens.some(
            (queryToken) =>
              tokensOrthographicallySimilar(queryToken, word) ||
              (queryToken.length >= 4 &&
                word.length >= 4 &&
                queryToken[0] === word[0] &&
                commonPrefixLength(queryToken, word) >= 3),
          ),
        );
        const sharedHeadWord = phrase[0] ?? "";
        const adjacentMissingForHead =
          words.length === 2 &&
          unshared.length === 1 &&
          shared.includes(sharedHeadWord) &&
          rawQueryTokens.some((tok, qIdx) => {
            if (!tokensAreMorphologicallyEqual(tok, sharedHeadWord)) return false;
            const prev = rawQueryTokens[qIdx - 1];
            const next = rawQueryTokens[qIdx + 1];
            return [prev, next].some(
              (neighbor) => neighbor !== undefined && missingQueryTokens.includes(neighbor),
            );
          });
        if (orthographicCollision || adjacentMissingForHead) return true;
      }
    }
  }

  // 1b. Out-of-vocabulary leading-subject substitution on a lowercase keyword
  // query whose remaining terms match a passage about a different subject:
  // requires the missing query token to be absent from the live active scope
  // index (df = 0) while the passage opens with a different non-generic subject.
  const anyQueryDigits = rawQueryTokens.some((token) => /\d/u.test(token));
  const someContentCoversAllUnits = contents.some(
    (content) => coverageForQueryUnits(units, [content]).coverage >= 1,
  );
  const combinedCoversAllUnits =
    coverageForQueryUnits(units, contents).coverage >= 1;
  const anyPassageSubjectMatchesQuery = contents.some((content) => {
    const leading = (leadingSubjectKey(content) ?? "").split(" ").filter(Boolean);
    const midSentenceEntityWords = content
      .split(/[.!?\n;:]+/u)
      .flatMap((sentence) => casedWordsOf(sentence).slice(1))
      .filter((word) => isCapitalizedEntityWord(word))
      .map((word) => word.lower);
    return [...leading, ...midSentenceEntityWords].some((word) =>
      units.some((unit) => unitMatchesToken(unit, word)),
    );
  });
  const leadingQueryTokens = new Set(rawQueryTokens.slice(0, 2));
  if (
    lowercaseKeywordQuery &&
    !someContentCoversAllUnits &&
    !combinedCoversAllUnits &&
    !anyContentPhraseInQuery &&
    !anyPassageSubjectMatchesQuery &&
    unseenScopeTokens !== undefined &&
    unseenScopeTokens.size > 0
  ) {
    for (const content of contents) {
      const coverage = coverageForQueryUnits(units, [content]);
      if (coverage.coverage < 0.5) continue;
      const leading = leadingSubjectKey(content);
      if (leading === undefined) continue;
      const leadingTokens = leading.split(" ");
      const firstLeading = leadingTokens[0];
      if (
        firstLeading === undefined ||
        firstLeading.length < 4 ||
        isRetrievalStopword(firstLeading) ||
        isBoilerplateToken(firstLeading) ||
        BROAD_FRAMING_WORDS.has(firstLeading) ||
        TEMPORAL_FRAMING_WORDS.has(firstLeading) ||
        INTERCHANGEABLE_PREDICATES.has(firstLeading)
      ) {
        continue;
      }
      const leadingInQuery = leadingTokens.some((word) =>
        units.some((unit) => unitMatchesToken(unit, word)),
      );
      if (leadingInQuery) continue;
      const missingDistinctive = units.filter(
        (unit) =>
          coverageForQueryUnits([unit], [content]).matched.length === 0 &&
          coverageForQueryUnits([unit], contents).matched.length === 0 &&
          !isBoilerplateToken(unit.unit) &&
          !INTERCHANGEABLE_PREDICATES.has(unit.unit) &&
          !TEMPORAL_FRAMING_WORDS.has(unit.unit) &&
          !BROAD_FRAMING_WORDS.has(unit.unit) &&
          unit.unit.length >= 4 &&
          unit.tokens.every((token) => unseenScopeTokens.has(token)) &&
          unit.tokens.some((token) => leadingQueryTokens.has(token)),
      );
      if (missingDistinctive.length === 1) return true;
    }
  }

  // 2. Code/number near-homonyms on lowercase keyword queries:
  // `orion 7 sla` vs `Orion-9 ...`, `meridian 99 audit logs` vs `Meridian-9 ...`.
  const queryDigitsNearBase = (base: string): string[] => {
    const digits: string[] = [];
    for (let index = 0; index < rawQueryTokens.length; index += 1) {
      const token = rawQueryTokens[index];
      if (token === undefined) continue;
      const tokenDigits = (token.match(/\d+/gu) ?? []).map((value) =>
        value.replace(/^0+(?=\d)/u, ""),
      );
      if (tokenDigits.length > 0) {
        if (tokensAreMorphologicallyEqual(token.replace(/\d+/gu, ""), base)) {
          digits.push(...tokenDigits);
          continue;
        }
      }
      if (!tokensAreMorphologicallyEqual(token, base)) continue;
      const before = rawQueryTokens[index - 1];
      const after = rawQueryTokens[index + 1];
      for (const neighbor of [before, after]) {
        if (neighbor !== undefined && /\d/u.test(neighbor)) {
          digits.push(
            ...(neighbor.match(/\d+/gu) ?? []).map((value) =>
              value.replace(/^0+(?=\d)/u, ""),
            ),
          );
        }
      }
    }
    return digits;
  };
  const anchorsByBase = new Map<string, { digits: string[]; subjectLed: boolean }>();
  for (const content of contents) {
    const leadingWords = new Set(
      (leadingSubjectKey(content) ?? "").split(" ").filter(Boolean),
    );
    const phraseWords = new Set(
      capitalizedPhrasesOf(content).flatMap((phrase) => phrase),
    );
    for (const anchor of extractCodeAnchors(content)) {
      if (anchor.base.length < 2) continue;
      const anchorDigits = (anchor.value.match(/\d+/gu) ?? []).map((digits) =>
        digits.replace(/^0+(?=\d)/u, ""),
      );
      if (anchorDigits.length === 0) continue;
      const existing = anchorsByBase.get(anchor.base) ?? {
        digits: [],
        subjectLed: false,
      };
      existing.digits.push(...anchorDigits);
      if (leadingWords.has(anchor.base) || phraseWords.has(anchor.base)) {
        existing.subjectLed = true;
      }
      anchorsByBase.set(anchor.base, existing);
    }
  }
  for (const [base, group] of anchorsByBase) {
    const baseInQuery = queryTokenCandidates.some((token) =>
      tokensAreMorphologicallyEqual(token, base),
    );
    if (!baseInQuery) continue;
    const queryDigits = queryDigitsNearBase(base);
    if (queryDigits.length === 0) {
      // Lowercase keyword queries can lose a one-digit suffix during
      // stopword/token normalization (`Project Orion-9` → `project orion`).
      // Trigger only when `base` is subject-led, refers to a single versioned
      // sibling (not a multi-member family like `ADR-0001` + `ADR-0002`), AND
      // the top grounding passage does not carry an unversioned mention of `base`.
      const uniqueDigits = new Set(group.digits);
      if (uniqueDigits.size >= 2) continue;
      const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const unversionedPattern = new RegExp(
        `(?<![\\p{L}\\p{N}_])${escapedBase}(?![\\p{L}\\p{N}_]|[-_.]?\\d)`,
        "iu",
      );
      const topGroundingContent = contents[0] ?? "";
      const hasUnversionedMention = unversionedPattern.test(
        topGroundingContent.normalize("NFKC"),
      );
      if (!anyQueryDigits && group.subjectLed && !hasUnversionedMention) {
        return true;
      }
      continue;
    }
    const anyShare = queryDigits.some((digit) => group.digits.includes(digit));
    if (!anyShare) return true;
  }
  // Generic numeric sibling beside a matched neighboring word (`sla 2024` vs
  // `SLA 2025`): query numeric token absent from all packed passages while a
  // sibling number is present beside a matched neighbor.
  const globalContentDigits = new Set(
    contentTokenLists
      .flat()
      .flatMap((word) => word.match(/\d+/gu) ?? [])
      .map((digits) => digits.replace(/^0+(?=\d)/u, "")),
  );
  for (let index = 0; index < rawQueryTokens.length; index += 1) {
    const token = rawQueryTokens[index];
    if (token === undefined || !/^\d+$/u.test(token)) continue;
    const normalizedDigits = token.replace(/^0+(?=\d)/u, "");
    if (globalContentDigits.has(normalizedDigits)) continue;
    for (let contentIndex = 0; contentIndex < contents.length; contentIndex += 1) {
      const contentTokens = contentTokenLists[contentIndex] ?? [];
      const contentDigits = new Set(
        contentTokens
          .flatMap((word) => word.match(/\d+/gu) ?? [])
          .map((digits) => digits.replace(/^0+(?=\d)/u, "")),
      );
      if (contentDigits.size === 0) continue;
      const neighbors = [rawQueryTokens[index - 1], rawQueryTokens[index + 1]].filter(
        (neighbor): neighbor is string => neighbor !== undefined && neighbor.length >= 3,
      );
      const neighborMatches = neighbors.some((neighbor) =>
        contentTokens.some((word) => tokensAreMorphologicallyEqual(neighbor, word)),
      );
      if (neighborMatches) return true;
    }
  }

  // 3. Orthographic/morphological near-homonyms (`northgate` vs `northwind`,
  // `solar` vs `solaris`) for a distinguishing ungrounded query token against
  // Capitalized entity tokens in the packed evidence (never ordinary lowercase
  // verbs/adjectives like `fires`/`first` or `owning`/`owner` or EN/DE cognates).
  const anyMatched = coverageForQueryUnits(units, contents).matched.length > 0;
  if (!anyMatched && profile.anchorLabels.length === 0) return false;
  const capitalizedEntityTokens = [
    ...new Set(
      contents.flatMap((content) =>
        casedWordsOf(content)
          .filter((word) => isCapitalizedEntityWord(word))
          .map((word) => word.lower),
      ),
    ),
  ];
  const missingUnits = units.filter(
    (unit) => coverageForQueryUnits([unit], contents).matched.length === 0,
  );
  for (const unit of missingUnits) {
    for (const token of new Set([unit.unit, ...unit.tokens])) {
      if (token.length < 4) continue;
      if (
        isBoilerplateToken(token) ||
        INTERCHANGEABLE_PREDICATES.has(token) ||
        TEMPORAL_FRAMING_WORDS.has(token) ||
        BROAD_FRAMING_WORDS.has(token) ||
        GERMAN_PREDICATE_WORDS.has(token)
      ) {
        continue;
      }
      for (const candidate of capitalizedEntityTokens) {
        if (tokensOrthographicallySimilar(token, candidate)) return true;
      }
    }
  }
  return false;
}

function missingDistinguishingUnits(
  units: readonly QueryTokenUnit[],
  contents: readonly string[],
): string[] {
  return units
    .filter((unit) => coverageForQueryUnits([unit], contents).matched.length === 0)
    .filter(
      (unit) =>
        !isBoilerplateToken(unit.unit) &&
        !INTERCHANGEABLE_PREDICATES.has(unit.unit) &&
        !TEMPORAL_FRAMING_WORDS.has(unit.unit) &&
        !BROAD_FRAMING_WORDS.has(unit.unit) &&
        !GERMAN_PREDICATE_WORDS.has(unit.unit) &&
        !(unit.unit.length < 2 && !/\d/u.test(unit.unit)),
    )
    .map((unit) => unit.unit);
}

function queryBigramMatchesContent(
  query: string,
  content: string,
  units: readonly QueryTokenUnit[],
): boolean {
  const contentTokens = contentTokensOf(content);
  const contentJoined = joinedAdjacentTokens(contentTokens);
  const raw = query
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
  const adjacent = raw.filter(
    (token) =>
      token.length >= 2 &&
      !isRetrievalStopword(token) &&
      units.some((unit) => unit.tokens.some((part) => tokensAreMorphologicallyEqual(part, token)) || unitMatchesToken(unit, token)),
  );
  for (let index = 0; index + 1 < adjacent.length; index += 1) {
    const left = adjacent[index];
    const right = adjacent[index + 1];
    if (left === undefined || right === undefined) continue;
    if (contentJoined.has(`${left}${right}`)) return true;
    const leftIndexes = contentTokens
      .map((token, position) => (tokensAreMorphologicallyEqual(left, token) ? position : -1))
      .filter((position) => position >= 0);
    for (const position of leftIndexes) {
      const next = contentTokens[position + 1];
      if (next !== undefined && tokensAreMorphologicallyEqual(right, next)) return true;
    }
  }
  return false;
}

const LEADING_SUBJECT_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "this", "that", "these", "those", "our", "their", "its",
  "der", "die", "das", "ein", "eine", "einen", "einem", "einer",
]);

function leadingSubjectKey(content: string): string | undefined {
  const words = casedWordsOf(content);
  for (const word of words) {
    if (
      LEADING_SUBJECT_STOPWORDS.has(word.lower) ||
      isRetrievalStopword(word.lower) ||
      word.lower.length < 2 ||
      /^\d+$/u.test(word.lower)
    ) {
      continue;
    }
    if (
      /^\p{Lu}[\p{L}\p{N}]*$/u.test(word.raw) &&
      !(word.raw.length >= 2 && /^\p{Lu}+$/u.test(word.raw))
    ) {
      const index = words.indexOf(word);
      const next = words[index + 1];
      if (
        next !== undefined &&
        /^\p{Lu}[\p{L}\p{N}]*$/u.test(next.raw) &&
        !isRetrievalStopword(next.lower)
      ) {
        return `${word.lower} ${next.lower}`;
      }
      return word.lower;
    }
    // Lowercase passage head (`the workshop ledger ...`) still names the
    // leading subject token.
    return word.lower;
  }
  return undefined;
}

function distinctSubjectCount(items: readonly PackedSufficiencyItem[]): number {
  const presentIds = new Set(items.map((item) => item.id));
  const keys = new Set<string>();
  for (const item of items) {
    if (itemIsContested(item)) continue;
    // A belief derived from or citing an evidence item already in the packed
    // set belongs to that evidence's subject, not a separate competing entity.
    if (
      item.type === "belief" &&
      (item.derivedFrom?.some((id) => presentIds.has(id)) === true ||
        item.citations?.some((c) => c.evidenceId !== undefined && presentIds.has(c.evidenceId)) ===
          true)
    ) {
      continue;
    }
    const phrase = capitalizedPhrasesOf(item.content)[0];
    if (phrase !== undefined && phrase.length > 0) {
      keys.add(`entity:${phrase.join(" ")}`);
      continue;
    }
    const leading = leadingSubjectKey(item.content);
    if (leading !== undefined) {
      keys.add(`entity:${leading}`);
      continue;
    }
    const sourceKey =
      typeof item.sourceUri === "string" && item.sourceUri.length > 0
        ? item.sourceUri
        : item.id;
    keys.add(sourceKey);
  }
  return keys.size;
}

/**
 * Decide whether permitted, packed evidence suffices to ground an answer.
 *
 * Pure and deterministic: no calibrated scores, no clock, no I/O, no
 * environment reads.
 */
export function evaluatePackedSufficiency(
  input: PackedSufficiencyInput,
): PackedSufficiencyVerdict {
  const query = String(input.query ?? "");
  const items = Array.isArray(input.items) ? input.items : [];
  const contents = items.map((item) => String(item?.content ?? ""));
  const queryExpansions = Array.isArray(input.queryExpansions)
    ? input.queryExpansions.filter((entry) => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const effectiveQuery =
    queryExpansions.length > 0 ? `${query} ${queryExpansions.join(" ")}` : query;
  const aliasResolved = queryExpansions.length > 0;
  const contextMatched = input.contextMatched === true;
  const claimKeyMatched = input.claimKeyMatched === true;
  const lowercaseKeywordQuery = !/\p{Lu}/u.test(effectiveQuery);
  const profile = buildQueryEvidenceProfile(effectiveQuery);
  const crossLingual = isCrossLingualQuery(query, contents.slice(0, 3), input.crossLingualLikely);
  const multiHopLikely = input.multiHopLikely === true;
  const bridgedEvidence = input.bridgedEvidence === true;
  const lexicalOnly = input.lexicalOnly === true;
  const queryUnits = buildQueryTokenUnits(effectiveQuery, contents);
  const nonBoilerplateUnits = queryUnits.filter(
    (unit) =>
      !isBoilerplateToken(unit.unit) &&
      !unit.tokens.every((token) => isBoilerplateToken(token)),
  );
  const effectiveUnits =
    nonBoilerplateUnits.length > 0 ? nonBoilerplateUnits : queryUnits;
  const conflictVisible =
    input.conflictVisible === true || conflictVisibleForQuery(effectiveQuery, items);
  const itemCount = items.length;

  const baseDiagnostic = (): PackedSufficiencyDiagnostic => ({
    rule: "packed_sufficiency",
    applied: true,
    outcome: "sufficient",
    crossLingual,
    conflictVisible,
    anchorsFound: profile.anchorLabels.length,
    anchorsMatched: 0,
    propertyTerms: new Set(profile.contentTokens).size,
    propertyTermsMatched: 0,
    itemCount,
  });

  const finish = (
    sufficient: boolean,
    reason: SufficiencyReason | undefined,
    matchedLabels: ReadonlySet<string>,
    diagnosticsBase: PackedSufficiencyDiagnostic,
  ): PackedSufficiencyVerdict => {
    const uniqueTerms = [...new Set(profile.contentTokens)];
    const termMatches = uniqueTerms.length > 0
      ? matchQueryTermsInContents(uniqueTerms, contents)
      : [];
    const diagnostic: PackedSufficiencyDiagnostic = {
      ...diagnosticsBase,
      outcome: sufficient ? "sufficient" : "insufficient",
      anchorsMatched: profile.anchorLabels.filter((label) => matchedLabels.has(label)).length,
      propertyTermsMatched: termMatches.filter((matched) => matched).length,
    };
    if (reason !== undefined) diagnostic.reason = reason;
    else delete diagnostic.reason;
    const verdict: PackedSufficiencyVerdict = {
      sufficient,
      diagnostics: diagnostic,
    };
    if (reason !== undefined) verdict.reason = reason;
    return verdict;
  };

  const initial = baseDiagnostic();
  if (query.trim().length === 0) {
    const skipped: PackedSufficiencyDiagnostic = {
      ...initial,
      applied: false,
      outcome: "skipped",
      reason: "empty_query",
    };
    return { sufficient: false, reason: "empty_query", diagnostics: skipped };
  }
  if (items.length === 0 || !contents.some((content) => content.trim().length > 0)) {
    return finish(false, "empty_evidence", new Set(), initial);
  }

  const matchedLabels = new Set<string>();
  const uniqueContents = [...new Set(contents)];

  // 1a. Exact punctuation-sensitive code/version surfaces and sibling
  // collisions (`POL-04.2.1` vs `POL-04-2-1` / `POL 04 2 1` / `POL-04.2.10`,
  // `2.1.5` vs `2.1.50`, `Orion-9` vs `Orion-7`).
  const rawSurfaces = extractCodeSurfaces(effectiveQuery);
  const querySurfaces: string[] = [...rawSurfaces];
  const profileAnchorValues = profile.codeAnchors.map((anchor) => anchor.value);
  for (const value of profileAnchorValues) {
    if (querySurfaces.includes(value)) continue;
    // A shorter extracted family (`pol-04` from `POL-04-2-1`) is subsumed by
    // the fuller exact surface and must not demand a second match.
    const subsumed = querySurfaces.some(
      (surface) =>
        surface.startsWith(value) &&
        surface.length > value.length &&
        /[.\-_ ]\d/u.test(surface.slice(value.length)),
    );
    if (!subsumed) querySurfaces.push(value);
  }
  const contentSurfaces = uniqueContents.map((content) => extractCodeSurfaces(content));
  const missingCodes: string[] = [];
  let codeNearHomonym = false;
  for (const surface of querySurfaces) {
    const exact = uniqueContents.some(
      (content, index) =>
        contentSupportsCodeSurface(content, surface) ||
        contentSurfaces[index]?.includes(surface) === true,
    );
    if (exact) {
      matchedLabels.add(surface);
      // Mirror the family anchor label when it is a prefix of this exact
      // surface so diagnostic counts stay aligned with `anchorLabels`.
      for (const anchor of profile.codeAnchors) {
        if (
          surface === anchor.value ||
          (surface.startsWith(anchor.value) &&
            /[.\-_ ]\d/u.test(surface.slice(anchor.value.length)))
        ) {
          matchedLabels.add(anchor.value);
        }
      }
      continue;
    }
    missingCodes.push(surface);
    const sibling = contentSurfaces.some((list) =>
      list.some((candidate) => isSiblingCodeSurface(surface, candidate)),
    );
    if (sibling) {
      codeNearHomonym = true;
      continue;
    }
    // Compatibility with the family-anchor sibling detector (covers content
    // forms whose exact surface extractor has no entry).
    const canonical = profile.codeAnchors.find(
      (anchor) => anchor.value === surface || surface.startsWith(`${anchor.value}-`) || surface.startsWith(`${anchor.value}.`),
    );
    if (
      canonical !== undefined &&
      uniqueContents.some((content) => contentHasSiblingCode(canonical, content))
    ) {
      codeNearHomonym = true;
    } else {
      for (const anchor of profile.codeAnchors) {
        if (!querySurfaces.includes(anchor.value) && anchor.value !== surface) continue;
        if (uniqueContents.some((content) => contentHasSiblingCode(anchor, content))) {
          codeNearHomonym = true;
        }
      }
    }
  }
  if (codeNearHomonym) {
    return finish(false, "near_homonym_mismatch", matchedLabels, initial);
  }

  // 1a-bis. Explicit `version N` / `vN` phrase discrimination.
  const explicitVersions = extractExplicitVersionPhrases(effectiveQuery);
  let missingVersion = false;
  let versionNearHomonym = false;
  for (const version of explicitVersions) {
    const exact = uniqueContents.some((content) =>
      contentSupportsExplicitVersion(content, version),
    );
    if (exact) {
      matchedLabels.add(`version ${version}`);
      continue;
    }
    missingVersion = true;
    if (
      uniqueContents.some((content) =>
        extractExplicitVersionPhrases(content).some((candidate) => candidate !== version),
      )
    ) {
      versionNearHomonym = true;
    }
  }
  if (versionNearHomonym) {
    return finish(false, "near_homonym_mismatch", matchedLabels, initial);
  }

  // 1b. Proper-name phrases and proper tokens, skipped cross-lingually.
  // A context-header hit or exact claim-key hit carries its grounding outside
  // the packed standalone content, so the missing-token panel is skipped.
  let missingProper = false;
  if (!crossLingual && !contextMatched) {
    let phraseNearHomonym = false;
    for (const phraseWords of profile.properPhrases) {
      const words = [...new Set(phraseWords)];
      if (words.length < 2) continue;
      const fullMatch = uniqueContents.some((content) =>
        phraseSupportedInContent(words, content),
      );
      if (fullMatch) {
        matchedLabels.add(phraseWords.join(" "));
        continue;
      }
      const present = words.filter((word, index) =>
        uniqueContents.some((content) =>
          anchorWordSupportedInContent(word, content, { genericPrefix: index === 0 }),
        ),
      );
      // Partial phrase overlap (`Aurora Payroll` vs `Aurora Payments`) is a
      // near homonym; all words merely distributed across different passages
      // are not a substitution.
      if (present.length > 0 && present.length < words.length) {
        phraseNearHomonym = true;
      }
    }
    if (phraseNearHomonym) {
      return finish(false, "near_homonym_mismatch", matchedLabels, initial);
    }
    const properPhraseWords = new Set(
      profile.properPhrases.flatMap((phraseWords) => phraseWords),
    );
    for (const token of profile.properTokens) {
      const supported = uniqueContents.some((content) =>
        anchorWordSupportedInContent(token, content),
      );
      if (supported) {
        matchedLabels.add(token);
        continue;
      }
      // Multi-hop/bridged evidence spans passages and may carry a single
      // proper token through a hop link rather than in the packed text;
      // multi-word proper phrases still bind verbatim.
      if ((multiHopLikely || bridgedEvidence) && !properPhraseWords.has(token)) continue;
      missingProper = true;
    }
  }
  if (missingCodes.length > 0 || missingVersion || missingProper) {
    return finish(false, "missing_entity_anchor", matchedLabels, initial);
  }

  const unseenScopeTokens: ReadonlySet<string> | undefined =
    input.unseenScopeTokens === undefined
      ? undefined
      : input.unseenScopeTokens instanceof Set
        ? input.unseenScopeTokens
        : new Set(
            [...input.unseenScopeTokens].map((token) => normalizeWordToken(String(token))),
          );

  // 1c. Evidence-informed lowercase entity/code/numeric/orthographic near
  // homonyms. Applies ONLY to stopword-stripped lowercase keyword queries with
  // no already-matched explicit code/proper anchor; capitalized/code queries
  // are already governed strictly by Steps 1a and 1b above.
  const longMultiClauseQuery = queryUnits.length >= 7;
  if (
    lowercaseKeywordQuery &&
    matchedLabels.size === 0 &&
    !crossLingual &&
    !multiHopLikely &&
    !longMultiClauseQuery &&
    !contextMatched &&
    !claimKeyMatched &&
    !aliasResolved &&
    evidenceInformedNearHomonym(
      effectiveQuery,
      profile,
      queryUnits,
      contents,
      crossLingual,
      unseenScopeTokens,
    )
  ) {
    return finish(false, "near_homonym_mismatch", matchedLabels, initial);
  }

  // 2. Single-passage and genuinely linked-pair coverage (bag-of-documents
  // fallacy guard). Two items link only through derivation/citation/source, a
  // concrete non-query shared bridge term, or a caller-verified graph bridge.
  const singleCoverages: QueryTokenCoverage[] = contents.map((content) =>
    coverageForQueryUnits(effectiveUnits, [content]),
  );
  let effectiveCoverage: QueryTokenCoverage =
    singleCoverages[0] ?? { units: effectiveUnits.map((u) => u.unit), matched: [], missing: [], coverage: 0 };
  let effectiveContents: string[] = contents.length > 0 ? [contents[0] as string] : [];
  let bestSingleCoverage = effectiveCoverage.coverage;
  for (let index = 1; index < items.length; index += 1) {
    const single = singleCoverages[index];
    if (single === undefined) continue;
    if (single.coverage > bestSingleCoverage) {
      bestSingleCoverage = single.coverage;
    }
    if (single.coverage > effectiveCoverage.coverage) {
      effectiveCoverage = single;
      effectiveContents = [contents[index] as string];
    }
  }
  let linkedPairUsed = false;
  const pairLimit = Math.min(items.length, 8);
  for (let left = 0; left < pairLimit; left += 1) {
    for (let right = left + 1; right < pairLimit; right += 1) {
      if (
        !itemsAreLinked(
          items,
          contents,
          left,
          right,
          queryUnits,
          bridgedEvidence,
        )
      ) {
        continue;
      }
      linkedPairUsed = true;
      const pairCoverage = coverageForQueryUnits(effectiveUnits, [
        contents[left] as string,
        contents[right] as string,
      ]);
      if (pairCoverage.coverage > effectiveCoverage.coverage) {
        effectiveCoverage = pairCoverage;
        effectiveContents = [contents[left] as string, contents[right] as string];
      }
    }
  }
  // An explicit conjunctive question (`coastal seawall maintenance and
  // barrier gate storm surge`) legitimately draws one clause from each
  // permitted premise; the union still must cover the query.
  if (/\b(?:and|und|plus)\b/iu.test(effectiveQuery) && items.length > 1) {
    const unionCoverage = coverageForQueryUnits(effectiveUnits, contents);
    if (unionCoverage.coverage > effectiveCoverage.coverage) {
      effectiveCoverage = unionCoverage;
      effectiveContents = [...contents];
    }
  }

  let partialBridgeDetected = false;
  // 3. Property/premise sufficiency over the effective single/bridged passage
  // set, plus lexical-only coverage/ambiguity controls.
  if (!crossLingual && !conflictVisible) {
    const queryContentTokens = contentTokensOf(effectiveQuery);
    const broadQuery = queryContentTokens.some((token) => BROAD_QUERY_CUES.has(token));
    const hasEvidenceEntityPhrase = contents.some((content) =>
      contentHasFullEvidenceEntityPhrase(content, queryUnits),
    );
    const targetTokens = profile.targetTokens.filter(
      (token) =>
        !isBoilerplateToken(token) &&
        !TEMPORAL_FRAMING_WORDS.has(token) &&
        !BROAD_FRAMING_WORDS.has(token) &&
        (!INTERCHANGEABLE_PREDICATES.has(token) || propertySynonymsFor(token).length > 0),
    );
    // Explicit asked-property target must be grounded in at least one passage
    // that grounds the query entity OR is genuinely linked to it (same source,
    // derivation, citation, or concrete shared bridge term), never only in an
    // unrelated distractor.
    const targetCheckActive =
      lexicalOnly &&
      !contextMatched &&
      !claimKeyMatched &&
      !broadQuery &&
      !multiHopLikely &&
      targetTokens.length > 0 &&
      targetTokens.length <= 3;
    if (targetCheckActive) {
      const matchedAnchorIndexes: number[] = [];
      for (let index = 0; index < items.length; index += 1) {
        const content = contents[index] ?? "";
        if (
          contentGroundsAnchors(content, profile, querySurfaces) ||
          contentHasFullEvidenceEntityPhrase(content, queryUnits)
        ) {
          matchedAnchorIndexes.push(index);
        }
      }
      const groundingIndexes = new Set<number>(matchedAnchorIndexes);
      for (const anchorIdx of matchedAnchorIndexes) {
        for (let other = 0; other < items.length; other += 1) {
          if (groundingIndexes.has(other)) continue;
          if (
            itemsAreLinked(items, contents, anchorIdx, other, queryUnits, bridgedEvidence)
          ) {
            groundingIndexes.add(other);
          }
        }
      }
      const groundingContents =
        groundingIndexes.size > 0
          ? [...groundingIndexes].map((index) => contents[index] ?? "")
          : effectiveContents;
      const anyTargetGrounded = targetTokens.some((token) =>
        propertyTokenGroundedInContents(token, groundingContents),
      );
      if (!anyTargetGrounded) {
        return finish(false, "insufficient_premise_support", matchedLabels, initial);
      }
    }

    const lexicalChecksActive =
      lexicalOnly &&
      !multiHopLikely &&
      !bridgedEvidence &&
      !aliasResolved &&
      !contextMatched &&
      !claimKeyMatched &&
      !broadQuery;
    if (lexicalChecksActive) {
      const framingWords = [
        ...INTERCHANGEABLE_PREDICATES,
        ...TEMPORAL_FRAMING_WORDS,
        ...GERMAN_PREDICATE_WORDS,
      ];
      const framingSet = new Set(framingWords);
      const unframedCoverage = coverageForQueryUnits(effectiveUnits, effectiveContents);
      const missingFramedUnits = new Set(
        unframedCoverage.missing.filter((unit) => framingSet.has(unit)),
      );
      const lexicalUnits = effectiveUnits.filter(
        (unit) => !missingFramedUnits.has(unit.unit),
      );
      const lexicalCoverage = coverageForQueryUnits(lexicalUnits, effectiveContents);
      const synonymMatchedCount = lexicalCoverage.missing.filter((token) =>
        propertyTokenGroundedInContents(token, effectiveContents),
      ).length;
      const effectiveMatchedCount = lexicalCoverage.matched.length + synonymMatchedCount;
      const totalUnits = lexicalUnits.length;
      const coverage = totalUnits > 0 ? effectiveMatchedCount / totalUnits : lexicalCoverage.coverage;
      const missing = lexicalCoverage.missing.filter(
        (token) => !propertyTokenGroundedInContents(token, effectiveContents),
      );
      // Hard lexical refusal catches genuinely ungrounded hits (< 0.40 or <= 1
      // matched term on >= 3-unit queries) and unlinked bag-of-docs entity
      // queries whose asked property only appears in an unrelated passage.
      // Moderate partial-coverage hits (0.40 <= coverage < 0.70, including
      // keyword paraphrases, choice queries and hop-1 partial bridges) remain
      // discoverable in `items` and receive monotone partial-support RRF score
      // scaling (`partialBridge = true`) so calibrated routes separate them
      // cleanly without false-abstaining legitimate product searches.
      const unionLexicalCoverage =
        totalUnits >= 8 && items.length > 1
          ? coverageForQueryUnits(lexicalUnits, contents).coverage
          : coverage;
      const hardUngrounded =
        totalUnits >= 3 &&
        matchedLabels.size === 0 &&
        ((coverage < 0.4 && unionLexicalCoverage < 0.4) || effectiveMatchedCount <= 1);
      if (hardUngrounded) {
        return finish(false, "insufficient_premise_support", matchedLabels, initial);
      }
      const matchedCodeTokenParts = new Set<string>();
      for (const label of matchedLabels) {
        for (const part of label.match(/[\p{L}\p{N}]+/gu) ?? []) {
          matchedCodeTokenParts.add(normalizeWordToken(part));
        }
      }
      const missingDistinguishing = missingDistinguishingUnits(
        lexicalUnits,
        effectiveContents,
      ).filter(
        (token) =>
          !matchedCodeTokenParts.has(normalizeWordToken(token)) &&
          !propertyTokenGroundedInContents(token, effectiveContents),
      );
      const partialBridgeDiscoverable =
        totalUnits >= 3 &&
        effectiveMatchedCount >= 2 &&
        coverage >= 0.4 &&
        bestSingleCoverage < 0.7;
      if (partialBridgeDiscoverable) {
        partialBridgeDetected = true;
      }
      const entityGrounded =
        effectiveContents.some((content) =>
          contentGroundsAnchors(content, profile, querySurfaces),
        ) ||
        effectiveContents.some((content) =>
          contentHasFullEvidenceEntityPhrase(content, queryUnits),
        );
      if (
        entityGrounded &&
        queryUnits.length < 7 &&
        ((targetTokens.length > 0 && coverage < 0.7) || lowercaseKeywordQuery)
      ) {
        const missingProperties = missingDistinguishing.filter((token) => {
          if (
            INTERCHANGEABLE_PREDICATES.has(normalizeWordToken(token)) ||
            TEMPORAL_FRAMING_WORDS.has(normalizeWordToken(token)) ||
            isBoilerplateToken(token)
          ) {
            return false;
          }
          if (targetTokens.length > 0) return true;
          // Bag-of-docs substitution: a lowercase query missing a property from
          // the entity's passage while an unlinked passage contains that word.
          return contents.some((content) =>
            coverageForQueryUnits([{ unit: token, tokens: [token] }], [content])
              .matched.length > 0,
          );
        });
        if (missingProperties.length > 0) {
          return finish(false, "insufficient_premise_support", matchedLabels, initial);
        }
      }
    }

    const targetAlreadySatisfiedBySynonym =
      targetTokens.length > 0 &&
      targetTokens.every((token) => propertyTokenGroundedInContents(token, effectiveContents));
    const premiseReason =
      contextMatched || claimKeyMatched || targetAlreadySatisfiedBySynonym
        ? undefined
        : assessPremiseSupport(
            query,
            lexicalOnly ? effectiveContents : contents,
            {
              crossLingual,
              multiHopLikely,
              checkAnchorDistinguishing: !broadQuery,
              applyTargetForMultiHop: multiHopLikely,
              relaxMultiHopTarget: bridgedEvidence || multiHopLikely,
            },
          );
    if (premiseReason !== undefined) {
      return finish(false, "insufficient_premise_support", matchedLabels, initial);
    }
  }

  // 4. Underspecified short unanchored queries on the lexical-only route:
  // a 1–3 unit keyword query with no entity/code anchor whose subject is not
  // named by any returned passage (or whose best single passage misses the
  // property) cannot be answered without guessing among sources.
  if (
    lexicalOnly &&
    !multiHopLikely &&
    !bridgedEvidence &&
    !aliasResolved &&
    !contextMatched &&
    !claimKeyMatched &&
    !crossLingual &&
    !conflictVisible
  ) {
    const queryContentTokens = contentTokensOf(effectiveQuery);
    const framingSet = new Set<string>([
      ...INTERCHANGEABLE_PREDICATES,
      ...TEMPORAL_FRAMING_WORDS,
      ...GERMAN_PREDICATE_WORDS,
      ...BROAD_FRAMING_WORDS,
    ]);
    const shortBaseCoverage = coverageForQueryUnits(effectiveUnits, effectiveContents);
    const shortMissingFramed = new Set(
      shortBaseCoverage.missing.filter((unit) => framingSet.has(unit)),
    );
    const shortUnits = effectiveUnits.filter(
      (unit) => !shortMissingFramed.has(unit.unit),
    );
    const hasEvidenceEntityPhrase = contents.some((content) =>
      contentHasFullEvidenceEntityPhrase(content, queryUnits),
    );
    const hasAnchor =
      profile.codeAnchors.some((anchor) => anchor.base.length >= 2) ||
      profile.properPhrases.length > 0 ||
      profile.properTokens.length > 0 ||
      explicitVersions.length > 0 ||
      hasEvidenceEntityPhrase;
    const broadQuery = queryContentTokens.some((token) => BROAD_QUERY_CUES.has(token));
    const temporalUpdateCue = queryContentTokens.some((token) =>
      [
        "current", "currently", "now", "latest", "recent", "recently", "today",
        "existing", "original", "originally", "previous", "previously",
      ].includes(token),
    );
    // Only consider genuinely matching items (never zero-overlap vector fillers!)
    // and never treat a 1-word specific lookup (`beryllium`, `loadConfig`,
    // `scopemarker0x0`) as an ambiguous multi-entity collision.
    if (
      shortUnits.length >= 2 &&
      shortUnits.length <= 3 &&
      !hasAnchor &&
      !broadQuery &&
      !temporalUpdateCue
    ) {
      const matchingItems = items.filter((_item, index) => {
        const itemCov = coverageForQueryUnits(shortUnits, [contents[index] ?? ""]).coverage;
        return itemCov >= 0.5;
      });
      const matchingSubjects = distinctSubjectCount(matchingItems);
      if (matchingSubjects >= 2) {
        const queryTokens = [
          ...new Set([
            ...queryContentTokens,
            ...queryUnits.flatMap((unit) => [unit.unit, ...unit.tokens]),
          ]),
        ];
        // A query names a concrete subject when it matches a multi-word
        // Capitalized entity phrase or mid-sentence Capitalized proper noun,
        // OR when every matching passage opens with the same non-boilerplate
        // query token (e.g. a single topic series `Duskwillow A/B/C`).
        const queryNamesSubject =
          matchingItems.some((item) => {
            const phrases = capitalizedPhrasesOf(item.content).flat();
            const midSentenceCaps = item.content
              .split(/[.!?\n;:]+/u)
              .flatMap((sentence: string) => casedWordsOf(sentence).slice(1))
              .filter((word: CasedWord) => isCapitalizedEntityWord(word))
              .map((word: CasedWord) => word.lower);
            return [...phrases, ...midSentenceCaps].some((word) =>
              queryTokens.some((token) => tokensAreMorphologicallyEqual(token, word)),
            );
          }) ||
          (matchingItems.length > 0 &&
            matchingItems.every((item) => {
              const leadingWords = (leadingSubjectKey(item.content) ?? "")
                .split(" ")
                .filter(
                  (word) =>
                    word.length >= 4 &&
                    !isBoilerplateToken(word) &&
                    !INTERCHANGEABLE_PREDICATES.has(word) &&
                    !BROAD_FRAMING_WORDS.has(word) &&
                    !TEMPORAL_FRAMING_WORDS.has(word),
                );
              return leadingWords.some((word) =>
                queryTokens.some((token) => tokensAreMorphologicallyEqual(token, word)),
              );
            }));
        const fullMatchSubjects = new Set<string>();
        const bigramSubjects = new Set<string>();
        for (const item of matchingItems) {
          const subj = leadingSubjectKey(item.content) ?? item.sourceUri ?? item.id;
          if (coverageForQueryUnits(shortUnits, [item.content]).coverage >= 1) {
            fullMatchSubjects.add(subj);
          }
          if (queryBigramMatchesContent(effectiveQuery, item.content, shortUnits)) {
            bigramSubjects.add(subj);
          }
        }
        const topScoreBySubject = new Map<string, number>();
        for (const item of matchingItems) {
          if (typeof item.score !== "number" || !Number.isFinite(item.score)) continue;
          const subj = leadingSubjectKey(item.content) ?? item.sourceUri ?? item.id;
          const prev = topScoreBySubject.get(subj) ?? 0;
          if (item.score > prev) topScoreBySubject.set(subj, item.score);
        }
        const subjectTopScores = [...topScoreBySubject.values()].sort((a, b) => b - a);
        const nearTiedTopTwo =
          subjectTopScores.length >= 2 &&
          (subjectTopScores[0] ?? 0) > 0 &&
          (subjectTopScores[1] ?? 0) / (subjectTopScores[0] as number) >= 0.92;
        const uniqueFocusedHit =
          fullMatchSubjects.size === 1 && (shortUnits.length === 3 || !nearTiedTopTwo);
        const uniqueBigramWinner =
          shortUnits.length === 3 && bigramSubjects.size === 1;
        if (
          matchingSubjects >= 3 &&
          !queryNamesSubject &&
          !uniqueFocusedHit &&
          !uniqueBigramWinner
        ) {
          return finish(false, "ambiguous_query", matchedLabels, initial);
        }
        if (!queryNamesSubject && !uniqueFocusedHit) {
          partialBridgeDetected = true;
        }
      }
    }
  }

  const finalVerdict = finish(true, undefined, matchedLabels, initial);
  if (partialBridgeDetected) finalVerdict.partialBridge = true;
  return finalVerdict;
}
