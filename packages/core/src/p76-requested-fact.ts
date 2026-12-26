/**
 * Wave 76 — requested-fact extraction and coverage verification.
 *
 * A retrieved passage is only a grounded answer when it covers the property
 * the question actually asked for, in the answer shape the question expects.
 * An entity match alone ("the medical records are stored ...") answers nothing
 * about the requested "retention period". Explicit negative statements are
 * grounded answers too: "contractor access is prohibited" answers "is
 * contractor access allowed?".
 *
 * Everything in this module is pure and deterministic: no model call, no
 * clock, no randomness, and repeated runs over the same input return
 * byte-identical results.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

export const P76_REQUESTED_FACT_SCHEMA = "cortex/p76-requested-fact@1" as const;

export type FactPolarity = "positive" | "negative" | "either";

export type FactAnswerType =
  | "boolean"
  | "number"
  | "date"
  | "currency"
  | "entity"
  | "policy"
  | "string";

export interface RequestedFactSpec {
  attribute: string;
  requiredTerms: string[];
  polarity: FactPolarity;
  answerType: FactAnswerType;
}

export interface VisibleFactSpan {
  id: string;
  text: string;
  subjectMatched?: boolean;
}

export interface FactCoverageResult {
  schema: typeof P76_REQUESTED_FACT_SCHEMA;
  satisfied: boolean;
  matchedSpanIds: string[];
  explicitNegativeMatched: boolean;
  missingTerms: string[];
  reason:
    | "covered_positive"
    | "covered_explicit_negative"
    | "missing_requested_property"
    | "missing_value_type"
    | "empty_spans";
}

// ---------------------------------------------------------------------------
// Tokenization and lexical helpers
// ---------------------------------------------------------------------------

/** Interrogative / framing words that carry no requested-property content. */
const QUERY_FRAMING_WORDS: ReadonlySet<string> = new Set([
  "tell",
  "please",
  "explain",
  "describe",
  "give",
  "list",
  "name",
  "state",
  "provide",
  "show",
  "find",
  "know",
  "mention",
  "identify",
  "whether",
  "define",
  "definition",
  "according",
  "based",
  "exactly",
  "there",
  "any",
]);

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

function normalizeText(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/\bcan't\b/gu, "can not")
    .replace(/\bcannot\b/gu, "can not")
    .replace(/\bwon't\b/gu, "will not")
    .replace(/\b([a-z]+)n't\b/gu, "$1 not")
    .replace(/'s\b/gu, "");
}

function tokenize(value: string): string[] {
  return normalizeText(value).match(TOKEN_RE) ?? [];
}

function isQueryStopword(token: string): boolean {
  return isRetrievalStopword(token) || QUERY_FRAMING_WORDS.has(token);
}

function uniquePreservingOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Polarity / answer-type vocabulary
// ---------------------------------------------------------------------------

const NEGATION_QUERY_RE =
  /\b(?:not|never|without|no|none|neither|nor|prohibited?|prohibits?|disabled|forbidden|disallowed|revoked|denied|banned|barred|excluded|suspended|inactive|absent|missing|unavailable|invalid|cannot)\b/u;

const AFFIRMATION_QUERY_RE =
  /\b(?:yes|true|affirmative|allowed|allows?|enabled|enables?|permitted|permits?|approved|approves?|authorized|authorised|active|valid|supported|supports?|required|requires?|mandatory|present|available|granted|grants?|applicable|applies|effective|confirmed|in force|fees?|owns?)\b/u;

/**
 * Predicate terms that express the boolean answer shape rather than the
 * property under question. They stay in `requiredTerms` (content tokens are
 * literal) but are left out of the property phrase used for coverage.
 */
const POLARITY_TERMS: ReadonlySet<string> = new Set([
  "allowed",
  "allow",
  "allows",
  "enabled",
  "enable",
  "enables",
  "permitted",
  "permit",
  "permits",
  "approved",
  "approve",
  "approves",
  "authorized",
  "authorised",
  "active",
  "inactive",
  "valid",
  "invalid",
  "supported",
  "supports",
  "required",
  "requires",
  "mandatory",
  "present",
  "absent",
  "available",
  "unavailable",
  "affirmative",
  "yes",
  "true",
  "false",
  "granted",
  "grants",
  "prohibited",
  "prohibit",
  "prohibits",
  "disabled",
  "revoked",
  "forbidden",
  "disallowed",
  "denied",
  "banned",
  "barred",
  "excluded",
  "suspended",
  "missing",
  "needed",
  "optional",
  "applicable",
  "applies",
]);

const DATE_STRONG_RE =
  /\b(?:when|whenever|date|dated|deadline|due|expires?|expired|expiry|expiration|effective|enacted|founded|established|launched|signed|ratified|anniversary|timestamp|scheduled?|calendar|month|months|year|years|century|decade|q[1-4])\b/u;

const MONTH_NAME_RE =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b/u;

const EXPLICIT_DATE_RE =
  /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/u;

const CURRENCY_QUERY_RE =
  /[$€£¥₹₩]|\b(?:usd|eur|gbp|jpy|cad|aud|chf|cny|inr|krw|sek|nok|dollars?|euros?|pounds?|cents?|yen|yuan|rupees?|turnover)\b/u;

const CURRENCY_WORD_RE =
  /\b(?:currency|cost|costs|price|prices|fee|fees|fare|fares|salary|salaries|wage|wages|budget|budgets|amount|amounts|payment|payments|paid|pay|fine|fines|penalty|penalties|charge|charges|charged|revenue|revenues|funding|refund|refunds|rent|tuition|invoice|invoices|compensation|expense|expenses|spend|spending|worth|valuation|balance)\b/u;

const NUMBER_QUERY_RE =
  /\b(?:how\s+many|how\s+much|how\s+long|how\s+often|how\s+old|number|count|total|quantity|qty|sum|percentage|percent|ratio|rate|average|mean|median|minimum|maximum|limit|cap|threshold|score|size|length|height|weight|age|duration|period|frequency|days?|weeks?|hours?|minutes?|seconds?|times?)\b/u;

const BOOLEAN_QUERY_START_RE =
  /^(?:is|are|was|were|does|do|did|has|have|had|can|could|should|would|will|shall|may|might|must)\b/u;

const BOOLEAN_QUERY_TERM_RE =
  /\b(?:allowed|allows?|enabled|enables?|disabled|permitted|permits?|prohibited|prohibits?|required|requires?|mandatory|revoked|active|inactive|valid|invalid|available|supported|approved|authorized|authorised|forbidden|disallowed|banned|excluded|present|absent)\b/u;

const POLICY_QUERY_RE =
  /\b(?:policy|policies|rule|rules|regulation|regulations|requirement|requirements|procedure|procedures|guideline|guidelines|law|laws|statute|statutes|mandate|mandates|terms|clause|clauses|section|sections|standard|standards)\b/u;

const STRING_STATUS_QUERY_RE = /\b(?:status|version|mode)\b/u;

const ENTITY_QUERY_RE =
  /^(?:who|whom|whose|which)\b|\bwhich\s+(?:entity|company|organization|organisation|person|vendor|supplier|provider|department|team|author|owner|winner|institution|country|city|bank|partner|customer|client|manufacturer|agency|body|member|employee|founder|ceo)\b|\b(?:name\s+of|identity\s+of|entity|vendor\s+name|company\s+name)\b/u;

// Value cues used inside a visible span.
const EXPLICIT_NEGATIVE_RE =
  /\b(?:not|never|without|no|none|neither|nor|prohibit(?:ed|s)?|disabled|forbidden|disallowed|revoked|denied|banned|barred|excluded|suspended|inactive|absent|missing|unavailable|invalid|unable)\b/u;

const POSITIVE_ASSERTION_RE =
  /\b(?:yes|true|affirmative|allowed|allows?|enabled|enables?|permitted|permits?|approved|approves?|authorized|authorised|active|valid|supported|supports?|required|requires?|mandatory|present|available|granted|grants?|applies|applicable|effective|confirmed|confirms?|exists?|is|are|was|were|does|do|did|has|have|had|can|could|should|would|will|shall|may|might|must|offers?|provides?|covers?|includes?|holds?|owns?|uses?|charges?|costs?|equals?|means?|states?|says?|reports?|remains?)\b/u;

const DATE_VALUE_RE =
  /\b(?:1[0-9]{3}|2[0-9]{3})\b|\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\bq[1-4]\b|\b\d{1,2}(?:st|nd|rd|th)\b/u;

const WEEKDAY_RE =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/u;

const RELATIVE_DATE_RE =
  /\b(?:last|next|this)\s+(?:day|week|month|quarter|year)\b/u;

const CURRENCY_VALUE_RE =
  /[$€£¥₹₩]|\b(?:usd|eur|gbp|jpy|cad|aud|chf|cny|inr|krw|sek|nok|dollars?|euros?|pounds?|cents?|yen|yuan|rupees?|pesos?|francs?)\b/u;

const NUMBER_WORD_RE =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|dozen|half|quarter|once|twice|thrice)\b/u;

const PREPOSITION_BOUNDARIES: ReadonlySet<string> = new Set([
  "of",
  "for",
  "in",
  "on",
  "at",
  "from",
  "by",
  "regarding",
  "about",
  "concerning",
  "within",
  "under",
  "over",
  "with",
  "to",
]);

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

function detectPolarity(normalizedQuery: string): FactPolarity {
  if (NEGATION_QUERY_RE.test(normalizedQuery)) return "negative";
  if (AFFIRMATION_QUERY_RE.test(normalizedQuery)) return "positive";
  return "either";
}

function detectAnswerType(normalizedQuery: string): FactAnswerType {
  if (
    DATE_STRONG_RE.test(normalizedQuery) ||
    MONTH_NAME_RE.test(normalizedQuery) ||
    EXPLICIT_DATE_RE.test(normalizedQuery)
  ) {
    return "date";
  }
  if (ENTITY_QUERY_RE.test(normalizedQuery)) return "entity";
  if (STRING_STATUS_QUERY_RE.test(normalizedQuery)) return "string";
  if (POLICY_QUERY_RE.test(normalizedQuery)) return "policy";
  if (
    CURRENCY_QUERY_RE.test(normalizedQuery) ||
    CURRENCY_WORD_RE.test(normalizedQuery)
  ) {
    return "currency";
  }
  if (NUMBER_QUERY_RE.test(normalizedQuery)) return "number";
  if (
    BOOLEAN_QUERY_START_RE.test(normalizedQuery) ||
    BOOLEAN_QUERY_TERM_RE.test(normalizedQuery)
  ) {
    return "boolean";
  }
  return "string";
}

function extractPropertyTokens(normalizedQuery: string): string[] {
  const tokens = tokenize(normalizedQuery);
  if (tokens.length === 0) return [];
  const firstContentIndex = tokens.findIndex(
    (token) => !isQueryStopword(token),
  );
  if (firstContentIndex === -1) return [];

  let end = tokens.length;
  for (let index = firstContentIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!PREPOSITION_BOUNDARIES.has(token)) continue;
    const before = tokens
      .slice(firstContentIndex, index)
      .filter((part) => !isQueryStopword(part));
    if (before.length > 0) {
      end = index;
      break;
    }
  }

  let chunk = tokens
    .slice(firstContentIndex, end)
    .filter((token) => !isQueryStopword(token));
  const withoutPolarity = chunk.filter((token) => !POLARITY_TERMS.has(token));
  if (withoutPolarity.length > 0) chunk = withoutPolarity;
  return uniquePreservingOrder(chunk);
}

export function extractRequestedFactSpec(query: string): RequestedFactSpec {
  const normalizedQuery =
    typeof query === "string" ? normalizeText(query) : "";
  if (normalizedQuery.trim().length === 0) {
    return {
      attribute: "",
      requiredTerms: [],
      polarity: "positive",
      answerType: "string",
    };
  }
  const polarity = detectPolarity(normalizedQuery);
  const answerType = detectAnswerType(normalizedQuery);
  const properNouns = new Set<string>();
  const rawTokens =
    typeof query === "string" ? (query.match(/[\p{L}\p{N}]+/gu) ?? []) : [];
  for (const rawToken of rawTokens) {
    if (!/^\p{Lu}/u.test(rawToken)) continue;
    const folded = normalizeText(rawToken);
    if (folded.length > 0 && !isQueryStopword(folded)) properNouns.add(folded);
  }
  const requiredTerms = uniquePreservingOrder(
    tokenize(normalizedQuery).filter(
      (token) => !isQueryStopword(token) && !properNouns.has(token),
    ),
  );
  const propertyTokens = extractPropertyTokens(normalizedQuery);
  const attributeTokens =
    propertyTokens.length > 0 ? propertyTokens : requiredTerms;
  const attribute =
    requiredTerms.length === 0
      ? ""
      : attributeTokens.length > 0
        ? attributeTokens.join(" ")
        : normalizedQuery.trim();

  return {
    attribute,
    requiredTerms,
    polarity,
    answerType,
  };
}

// ---------------------------------------------------------------------------
// Coverage verification
// ---------------------------------------------------------------------------

interface SpanTokens {
  lower: string;
  tokens: string[];
  raw: ReadonlySet<string>;
  stems: ReadonlySet<string>;
}

function buildSpanTokens(text: string): SpanTokens {
  const lower = normalizeText(text);
  const tokens = lower.match(TOKEN_RE) ?? [];
  const raw = new Set(tokens);
  const stems = new Set(tokens.map((token) => retrievalStem(token)));
  return { lower, tokens, raw, stems };
}

function lexicalForms(word: string): Set<string> {
  const forms = new Set<string>();
  if (word.length === 0) return forms;
  forms.add(word);
  forms.add(retrievalStem(word));
  if (word.length > 2 && word.endsWith("y")) forms.add(word.slice(0, -1));
  if (word.length > 3 && word.endsWith("ies")) forms.add(word.slice(0, -3));
  if (word.length > 2 && word.endsWith("es")) forms.add(word.slice(0, -2));
  if (word.length > 2 && word.endsWith("s")) forms.add(word.slice(0, -1));
  if (word.length > 3 && word.endsWith("ed")) forms.add(word.slice(0, -2));
  if (word.length > 4 && word.endsWith("ing")) forms.add(word.slice(0, -3));
  return forms;
}

function termMatchesTokens(tokens: SpanTokens, term: string): boolean {
  const parts = tokenize(term);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    if (tokens.raw.has(part)) return true;
    if (part.length >= 3 && tokens.stems.has(retrievalStem(part))) return true;
    const partForms = lexicalForms(part);
    for (const token of tokens.tokens) {
      if (token.length < 3) continue;
      const tokenForms = lexicalForms(token);
      for (const form of partForms) {
        if (form.length >= 3 && tokenForms.has(form)) return true;
      }
    }
    return false;
  });
}

function hasAnyPolarityCue(lower: string): boolean {
  return (
    EXPLICIT_NEGATIVE_RE.test(lower) || POSITIVE_ASSERTION_RE.test(lower)
  );
}

function propertyTermCovered(tokens: SpanTokens, term: string): boolean {
  if (termMatchesTokens(tokens, term)) return true;
  // Polarity synonyms answer the same boolean predicate: "prohibited" covers
  // "allowed" and "disabled" covers "enabled".
  if (POLARITY_TERMS.has(term) && hasAnyPolarityCue(tokens.lower)) {
    return true;
  }
  return false;
}

function hasExplicitNegative(lower: string): boolean {
  return EXPLICIT_NEGATIVE_RE.test(lower);
}

function hasEntityValueCue(
  spanText: string,
  info: SpanTokens,
  specTerms: ReadonlySet<string>,
): boolean {
  const capitalized = spanText.match(/\p{Lu}[\p{L}\p{N}'-]*/gu) ?? [];
  for (const word of capitalized) {
    const lowerWord = word.toLowerCase();
    if (lowerWord.length > 1 && !isQueryStopword(lowerWord)) return true;
  }
  if (/["“”'‘’][^"“”'‘’]{2,}["“”'‘’]/u.test(spanText)) return true;
  if (/\d/u.test(spanText)) return true;
  for (const token of info.tokens) {
    if (isQueryStopword(token)) continue;
    if (specTerms.has(token)) continue;
    if (specTerms.has(retrievalStem(token))) continue;
    return true;
  }
  return false;
}

function hasAnswerValueCue(
  answerType: FactAnswerType,
  spanText: string,
  info: SpanTokens,
  specTerms: ReadonlySet<string>,
): boolean {
  switch (answerType) {
    case "number":
      return /\d/u.test(info.lower) || NUMBER_WORD_RE.test(info.lower);
    case "currency":
      return CURRENCY_VALUE_RE.test(info.lower);
    case "date":
      return (
        DATE_VALUE_RE.test(info.lower) ||
        MONTH_NAME_RE.test(info.lower) ||
        WEEKDAY_RE.test(info.lower) ||
        RELATIVE_DATE_RE.test(info.lower)
      );
    case "boolean":
      return POSITIVE_ASSERTION_RE.test(info.lower);
    case "entity":
      return hasEntityValueCue(spanText, info, specTerms);
    case "policy":
    case "string": {
      const specStems = new Set(
        [...specTerms].map((term) => retrievalStem(term)),
      );
      return info.tokens.some(
        (token) =>
          token.length > 0 &&
          !isQueryStopword(token) &&
          !specTerms.has(token) &&
          !specStems.has(retrievalStem(token)),
      );
    }
  }
}

function resolveDecisiveTerms(spec: RequestedFactSpec): {
  decisiveTerms: string[];
  requiredTokens: string[];
} {
  const attrAll = tokenize(spec.attribute);
  const attrContent = attrAll.filter((token) => !isQueryStopword(token));
  const requiredTokens = uniquePreservingOrder(
    spec.requiredTerms.flatMap((term) => tokenize(term)),
  );
  let decisiveTerms = attrContent.length > 0 ? attrContent : attrAll;
  if (decisiveTerms.length === 0) decisiveTerms = requiredTokens;
  return {
    decisiveTerms: uniquePreservingOrder(decisiveTerms),
    requiredTokens,
  };
}

export function verifyRequestedFactCoverage(
  spec: RequestedFactSpec,
  visibleSpans: readonly VisibleFactSpan[],
): FactCoverageResult {
  const safeSpec: RequestedFactSpec =
    spec !== null && typeof spec === "object"
      ? {
          attribute: typeof spec.attribute === "string" ? spec.attribute : "",
          requiredTerms: Array.isArray(spec.requiredTerms)
            ? spec.requiredTerms.filter(
                (term): term is string => typeof term === "string",
              )
            : [],
          polarity:
            spec.polarity === "positive" ||
            spec.polarity === "negative" ||
            spec.polarity === "either"
              ? spec.polarity
              : "either",
          answerType:
            spec.answerType === "boolean" ||
            spec.answerType === "number" ||
            spec.answerType === "date" ||
            spec.answerType === "currency" ||
            spec.answerType === "entity" ||
            spec.answerType === "policy" ||
            spec.answerType === "string"
              ? spec.answerType
              : "string",
        }
      : {
          attribute: "",
          requiredTerms: [],
          polarity: "either",
          answerType: "string",
        };
  const { decisiveTerms, requiredTokens } = resolveDecisiveTerms(safeSpec);
  const allSpecTerms = uniquePreservingOrder([
    ...decisiveTerms,
    ...requiredTokens,
  ]);
  const targetTerms =
    requiredTokens.length > 0
      ? uniquePreservingOrder([...requiredTokens, ...decisiveTerms])
      : decisiveTerms;

  const rawSpans = Array.isArray(visibleSpans) ? visibleSpans : [];
  const spans: Array<{ span: VisibleFactSpan; info: SpanTokens }> = [];
  let subjectRejectedSpanCount = 0;
  for (const rawSpan of rawSpans) {
    if (rawSpan === null || typeof rawSpan !== "object") continue;
    const text = typeof rawSpan.text === "string" ? rawSpan.text : "";
    if (text.trim().length === 0) continue;
    if (rawSpan.subjectMatched === false) {
      subjectRejectedSpanCount += 1;
      continue;
    }
    const id = typeof rawSpan.id === "string" ? rawSpan.id : String(rawSpan.id ?? "");
    spans.push({
      span: { id, text, subjectMatched: rawSpan.subjectMatched },
      info: buildSpanTokens(text),
    });
  }

  if (spans.length === 0) {
    return {
      schema: P76_REQUESTED_FACT_SCHEMA,
      satisfied: false,
      matchedSpanIds: [],
      explicitNegativeMatched: false,
      missingTerms: [...allSpecTerms],
      reason:
        subjectRejectedSpanCount > 0
          ? "missing_requested_property"
          : "empty_spans",
    };
  }

  const missingAcrossSpans = allSpecTerms.filter(
    (term) =>
      !spans.some(
        ({ info }) =>
          propertyTermCovered(info, term) || termMatchesTokens(info, term),
      ),
  );

  const matchedSpanIds: string[] = [];
  let explicitNegativeMatched = false;
  let positiveMatched = false;
  let anyPropertyCovered = false;
  let bestSpan: { span: VisibleFactSpan; info: SpanTokens; missing: string[] } | undefined;

  for (const { span, info } of spans) {
    if (targetTerms.length === 0) {
      const specTerms = new Set(allSpecTerms);
      const hasContent = info.tokens.some((token) => !isQueryStopword(token));
      if (!hasContent) continue;
      anyPropertyCovered = true;
      const negativeStatement = hasExplicitNegative(info.lower);
      if (negativeStatement) {
        if (safeSpec.polarity === "positive") continue;
        if (!matchedSpanIds.includes(span.id)) matchedSpanIds.push(span.id);
        explicitNegativeMatched = true;
        continue;
      }
      if (safeSpec.polarity === "negative") continue;
      if (hasAnswerValueCue(safeSpec.answerType, span.text, info, specTerms)) {
        if (!matchedSpanIds.includes(span.id)) matchedSpanIds.push(span.id);
        positiveMatched = true;
      }
      continue;
    }
    const missingForSpan = targetTerms.filter(
      (term) => !propertyTermCovered(info, term),
    );
    if (bestSpan === undefined || missingForSpan.length < bestSpan.missing.length) {
      bestSpan = { span, info, missing: missingForSpan };
    }
    if (missingForSpan.length > 0) continue;
    anyPropertyCovered = true;

    const negativeStatement = hasExplicitNegative(info.lower);
    if (negativeStatement) {
      // A value-seeking positive polarity spec needs an affirmative value;
      // yes/no boolean questions accept an explicit negative as the answer.
      if (safeSpec.polarity === "positive" && safeSpec.answerType !== "boolean") {
        continue;
      }
      if (!matchedSpanIds.includes(span.id)) matchedSpanIds.push(span.id);
      explicitNegativeMatched = true;
      continue;
    }

    // A negative-polarity query needs an explicit negative statement;
    // a positive assertion alone contradicts it.
    if (safeSpec.polarity === "negative") continue;

    const specTerms = new Set(allSpecTerms);
    if (hasAnswerValueCue(safeSpec.answerType, span.text, info, specTerms)) {
      if (!matchedSpanIds.includes(span.id)) matchedSpanIds.push(span.id);
      positiveMatched = true;
    }
  }

  if (matchedSpanIds.length > 0) {
    return {
      schema: P76_REQUESTED_FACT_SCHEMA,
      satisfied: true,
      matchedSpanIds,
      explicitNegativeMatched,
      missingTerms: [],
      reason: positiveMatched
        ? "covered_positive"
        : explicitNegativeMatched
          ? "covered_explicit_negative"
          : "covered_positive",
    };
  }

  if (anyPropertyCovered) {
    return {
      schema: P76_REQUESTED_FACT_SCHEMA,
      satisfied: false,
      matchedSpanIds: [],
      explicitNegativeMatched: false,
      missingTerms: [],
      reason: "missing_value_type",
    };
  }

  const missingTerms =
    bestSpan !== undefined && bestSpan.missing.length > 0
      ? bestSpan.missing
      : missingAcrossSpans.length > 0
        ? missingAcrossSpans
        : decisiveTerms.length > 0
          ? [...decisiveTerms]
          : [...requiredTokens];

  return {
    schema: P76_REQUESTED_FACT_SCHEMA,
    satisfied: false,
    matchedSpanIds: [],
    explicitNegativeMatched: false,
    missingTerms,
    reason: "missing_requested_property",
  };
}
