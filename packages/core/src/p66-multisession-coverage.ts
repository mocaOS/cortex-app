/**
 * Complementary multi-session and multi-event temporal coverage selection.
 *
 * Long conversational histories hold one fact per short turn. A relevance
 * ranking for a structural question ("how many times", "all the", "compare",
 * "before vs after", "how long between") often fills its head window with
 * redundant turns from one session or one event date, starving the other
 * sessions and dates needed to answer the question.
 *
 * This module is a small, pure, deterministic selector:
 *
 *  1. {@link classifyConversationalCoverageNeed} distinguishes structural
 *     multi-event aggregation, temporal sequencing and ordinary single-fact
 *     lookups from the query surface alone — no labels, no model.
 *  2. {@link selectComplementarySessions} runs greedy submodular set-cover
 *     over `(sessionId, eventDateBucket, coveredQueryFacets)` for the two
 *     multi-event classes. Rank 0 is always pinned, ties are deterministic by
 *     input index, and single-fact queries pass through untouched so exact
 *     lookups never regress.
 *  3. {@link extractEventTimelineAnchors} reads explicit chronological anchors
 *     from turn text without mutating any stored timestamp, so event dates can
 *     be ordered and diversified even when ingestion timestamps collide.
 *
 * Zero I/O, zero environment variables, zero clock dependence.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Public types and defaults
// ---------------------------------------------------------------------------

export type ConversationalCoverageNeed =
  | "multi_event_aggregation"
  | "temporal_sequence"
  | "single_fact";

export type EventTimelineGranularity = "minute" | "day" | "month" | "fallback";
export type EventTimelineAnchorSource = "explicit" | "relative" | "fallback";

export interface EventTimelineAnchor {
  /** UTC epoch milliseconds of the anchor. */
  timestampMs: number;
  /** Verbatim expression found in the text (empty for a fallback anchor). */
  expression: string;
  granularity: EventTimelineGranularity;
  source: EventTimelineAnchorSource;
  /** Character offset of the start of the expression in the input text. */
  start: number;
  /** Exclusive character offset of the end of the expression. */
  end: number;
  /** Encounter order in the input text (0-based, before chronological sort). */
  order: number;
}

export interface ComplementarySessionOptions {
  /** Maximum selected candidates; defaults to 5. */
  topK?: number;
  /** Maximum selected candidates per session; defaults to 2. */
  maxPerSession?: number;
  /** Weight of diversity relative to relevance; defaults to 0.65. */
  diversityLambda?: number;
}

export const DEFAULT_COMPLEMENTARY_TOP_K = 5;
export const DEFAULT_MAX_PER_SESSION = 2;
export const DEFAULT_DIVERSITY_LAMBDA = 0.65;

// ---------------------------------------------------------------------------
// 1. Structural coverage-need classification
// ---------------------------------------------------------------------------

/**
 * Temporal sequencing cues: ordering, duration or change across events.
 * Checked before aggregation so "how long between the first and latest"
 * resolves to the ordering class while plain "how many" stays aggregation.
 */
const TEMPORAL_SEQUENCE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bhow\s+long\s+(?:between|since|after|before|from|until)\b/iu,
  /\bhow\s+long\s+(?:was|is|has\s+it\s+been)\s+(?:the\s+)?(?:gap|time|interval|duration)\b/iu,
  /\b(?:before|after)\b/iu,
  /\b(?:was|were|is|are|did|does|do|had|has|happened|occurred|which|what|who)\b[^.!?\n]{0,32}\b(?:earlier|later)\b/iu,
  /\bsince\b/iu,
  /\b(?:elapsed|duration|interval|gap)\s+(?:between|since|from)\b/iu,
  /\b(?:first|earliest)\s+(?:vs\.?|versus|to|and|or)\s+(?:latest|last|most\s+recent|final|newest)\b/iu,
  /\b(?:latest|last|most\s+recent|final|newest)\s+(?:vs\.?|versus|to|and|or)\s+(?:first|earliest|oldest)\b/iu,
  /\b(?:earliest|first)\s+to\s+(?:latest|last)\b/iu,
  /\b(?:latest|last)\s+to\s+(?:earliest|first)\b/iu,
  /\b(?:order|ordered|ordering|sort|sorted|sorting)\b[^.!?\n]{0,48}\b(?:events?|visits?|dates?|time|chronolog\w*|earliest|latest|first|last)\b/iu,
  /\b(?:chronolog\w*|timeline|sequence\s+of\s+events?)\b/iu,
  /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an|couple|few|several)\s+(?:day|week|month|year|hour|minute)s?\s+ago\b/iu,
  /\b(?:in|during|over)\s+the\s+(?:past|last)\s+(?:few|\d+|one|two|three|four|five|six|seven|eight|nine|ten|couple|several)\s+(?:day|week|month|year|hour|minute)s?\b/iu,
  /\b(?:last|this)\s+(?:week|weekend|saturday|sunday|monday|tuesday|wednesday|thursday|friday)\b/iu,
  /\bhow\s+many\s+(?:weeks?|days?|months?|years?|hours?)\s+(?:passed|ago|between|since|before|after)\b/iu,
  /\b(?:yesterday|today|tomorrow)\b/iu,
  /\b(?:which|what|who)\b[^.!?\n]{0,40}\bfirst\b/iu,
  /\b(?:most\s+recently|more\s+recently)\b/iu,
  /\bhow\s+long\s+(?:have|has|had)\b/iu,
  /\b(?:change[ds]?|changing)\s+(?:from|between|over\s+time|since|after|before)\b/iu,
  /\bhow\s+(?:did|has|have)\b[^.!?\n]{0,48}\bchange[ds]?\b/iu,
];

/** Multi-event aggregation cues: counting, listing or comparing occurrences. */
const MULTI_EVENT_AGGREGATION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bhow\s+many\b/iu,
  /\bhow\s+often\b/iu,
  /\bhow\s+much\b[^.!?\n]{0,48}\b(?:total|altogether|combined|sum|across|all\s+(?:the|my|of))\b/iu,
  /\b(?:total|combined|altogether|overall\s+total)\b/iu,
  /\bsum\s+of\b/iu,
  /\bboth\b/iu,
  /\beach\b/iu,
  /\bevery\b/iu,
  /\bcompare\b|\bcomparing\b|\bcomparison\b|\bversus\b|\bvs\.?\b/iu,
  /\ball\s+(?:the|my|of\s+the|of\s+my)\b/iu,
  /\b(?:list|name|enumerate)\s+(?:all|every|each)\b/iu,
  /\bcount\b|\bcounting\b|\bnumber\s+of\b|\boccurrences?\b/iu,
  /\b(?:multiple|several|various|different)\s+(?:times|occasions|visits|events|sessions|payments|purchases)\b/iu,
  /\b(?:across|over)\s+(?:all|both|multiple|several|time|sessions)\b/iu,
  /\bdifference\s+between\b/iu,
];

/**
 * Label-free structural classification of a conversational query.
 *
 * Returns `"temporal_sequence"` when the query orders, times or tracks change
 * across events, `"multi_event_aggregation"` when it counts, lists or compares
 * several occurrences, and `"single_fact"` otherwise. Ordinary direct lookups
 * fall through to `"single_fact"` so the selector leaves them untouched.
 */
export function classifyConversationalCoverageNeed(
  query: string,
): ConversationalCoverageNeed {
  const text = String(query ?? "").normalize("NFKC").trim();
  if (text.length === 0) return "single_fact";
  for (const pattern of TEMPORAL_SEQUENCE_PATTERNS) {
    if (pattern.test(text)) return "temporal_sequence";
  }
  for (const pattern of MULTI_EVENT_AGGREGATION_PATTERNS) {
    if (pattern.test(text)) return "multi_event_aggregation";
  }
  return "single_fact";
}

// ---------------------------------------------------------------------------
// Shared lexical helpers
// ---------------------------------------------------------------------------

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

/**
 * Structural query words that signal a need but are not topical facets.
 * Function words (`how`, `all`, `both`, `each`, prefix `before`, `since`,
 * `between`, …) are already retrieval stopwords; this set only removes the
 * remaining comparison/ordering vocabulary so facets reflect what a candidate
 * must actually talk about.
 */
const STRUCTURAL_FACET_TOKENS: ReadonlySet<string> = new Set([
  "many",
  "much",
  "compare",
  "compared",
  "comparing",
  "comparison",
  "versus",
  "vs",
  "total",
  "sum",
  "combined",
  "altogether",
  "overall",
  "list",
  "listing",
  "count",
  "counting",
  "number",
  "occurrence",
  "occurrences",
  "order",
  "ordered",
  "ordering",
  "sort",
  "sorted",
  "sorting",
  "earliest",
  "latest",
  "first",
  "last",
  "newest",
  "oldest",
  "earlier",
  "later",
  "before",
  "after",
  "since",
  "until",
  "between",
  "long",
  "duration",
  "elapsed",
  "interval",
  "chronological",
  "chronology",
  "timeline",
  "sequence",
  "across",
  "times",
  "often",
  "multiple",
  "several",
  "various",
  "difference",
  "different",
  "change",
  "changed",
  "changes",
  "changing",
  "day",
  "days",
  "week",
  "weeks",
  "weekend",
  "month",
  "months",
  "year",
  "years",
  "hour",
  "hours",
  "minute",
  "minutes",
  "second",
  "seconds",
  "ago",
  "recent",
  "recently",
  "current",
  "currently",
  "now",
  "past",
  "last",
  "next",
  "yesterday",
  "today",
  "tomorrow",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "two",
  "use",
  "used",
  "using",
]);

/** Topical content stems of a query, de-duplicated in query order. */
export function extractQueryFacets(query: string): string[] {
  const text = String(query ?? "").normalize("NFKC").toLowerCase();
  const tokens = text.match(TOKEN_RE) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (isRetrievalStopword(token)) continue;
    if (STRUCTURAL_FACET_TOKENS.has(token)) continue;
    const stem = retrievalStem(token);
    if (stem.length === 0 || seen.has(stem)) continue;
    seen.add(stem);
    out.push(stem);
    if (out.length >= 32) break;
  }
  return out;
}

/** Normalized content-token set for candidate text (hyphen/underscore aware). */
function candidateTokenSet(text: string): Set<string> {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  const out = new Set<string>();
  if (normalized.length === 0) return out;
  const push = (piece: string): void => {
    if (piece.length === 0 || isRetrievalStopword(piece)) return;
    const stem = retrievalStem(piece);
    if (stem.length > 0) out.add(stem);
  };
  const groups = normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  for (const group of groups) {
    push(group);
    if (group.includes("-") || group.includes("_")) {
      for (const part of group.split(/[-_]+/u)) push(part);
    }
  }
  return out;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 3. Event timeline anchors (pure UTC; no clock, no mutation)
// ---------------------------------------------------------------------------

const EVENT_MONTH_INDEX = new Map<string, number>();
function registerEventMonth(index: number, ...names: string[]): void {
  for (const name of names) EVENT_MONTH_INDEX.set(name, index);
}
registerEventMonth(0, "january", "jan", "januar", "jänner", "jaenner");
registerEventMonth(1, "february", "feb", "februar", "feber");
registerEventMonth(2, "march", "mar", "märz", "maerz");
registerEventMonth(3, "april", "apr");
registerEventMonth(4, "may", "mai");
registerEventMonth(5, "june", "jun", "juni");
registerEventMonth(6, "july", "jul", "juli");
registerEventMonth(7, "august", "aug");
registerEventMonth(8, "september", "sep", "sept");
registerEventMonth(9, "october", "oct", "oktober", "okt");
registerEventMonth(10, "november", "nov");
registerEventMonth(11, "december", "dec", "dezember", "dez");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EVENT_MONTH_ALT = [...EVENT_MONTH_INDEX.keys()]
  .sort((a, b) => b.length - a.length || a.localeCompare(b))
  .map(escapeRegExp)
  .join("|");

const EVENT_TOKEN_LOOKAROUND = "(?<![\\p{L}\\p{N}])";
const EVENT_TOKEN_END = "(?![\\p{L}\\p{N}])";
const EVENT_TIME_PART =
  "(?:[,\\s]+(?:at\\s+|around\\s+)?(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\s*(am|pm))?)?";

const NUMERIC_WORDS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

function validUtcTimestamp(
  year: number,
  monthIndex: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number | undefined {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) return undefined;
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) return undefined;
  if (!Number.isInteger(day) || day < 1 || day > 31) return undefined;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return undefined;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return undefined;
  if (!Number.isInteger(second) || second < 0 || second > 59) return undefined;
  const at = Date.UTC(year, monthIndex, day, hour, minute, second, millisecond);
  const check = new Date(at);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIndex ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return at;
}

function parseEventTime(
  hourRaw: string | undefined,
  minuteRaw: string | undefined,
  secondRaw: string | undefined,
  meridianRaw: string | undefined,
): { hour: number; minute: number; second: number } | undefined {
  if (hourRaw === undefined || minuteRaw === undefined) return undefined;
  let hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = secondRaw !== undefined ? Number(secondRaw) : 0;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) {
    return undefined;
  }
  if (minute < 0 || minute > 59 || second < 0 || second > 59) return undefined;
  const meridian = meridianRaw?.toLowerCase();
  if (meridian === "am" || meridian === "pm") {
    if (hour < 1 || hour > 12) return undefined;
    if (meridian === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return undefined;
  }
  return { hour, minute, second };
}

function addUtcMonths(dayStartMs: number, months: number): number {
  const date = new Date(dayStartMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const shifted = month + months;
  const targetYear = year + Math.floor(shifted / 12);
  const targetMonth = ((shifted % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return Date.UTC(targetYear, targetMonth, Math.min(day, lastDay), 0, 0, 0, 0);
}

interface RawTimelineAnchor {
  start: number;
  end: number;
  timestampMs: number;
  granularity: EventTimelineGranularity;
  source: EventTimelineAnchorSource;
  expression: string;
}

function fallbackReference(fallbackTimestampMs: number | undefined): number | undefined {
  return typeof fallbackTimestampMs === "number" && Number.isFinite(fallbackTimestampMs)
    ? Math.trunc(fallbackTimestampMs)
    : undefined;
}

function utcDayStartOf(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0);
}

function utcMonthStartOf(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0);
}

/**
 * Extracts explicit chronological anchors from conversational turn text.
 *
 * Supported surface forms: ISO dates/datetimes (`2024-01-15`, `2024-01-15T09:30Z`),
 * month/day/year and day/month/year (English and German month names),
 * month-year, numeric slash/hyphen dates, month/day without a year resolved to
 * the fallback year, plus a small set of relative day/week/month/year phrases
 * resolved against the fallback instant. Invalid calendar dates (e.g. Feb 30)
 * are rejected rather than rolled over.
 *
 * Explicit/relative anchors are returned in chronological order with their
 * verbatim expression and offsets. When no anchor is found, a single fallback
 * anchor carrying `fallbackTimestampMs` is returned (or `[]` when the fallback
 * is not finite). The input text and fallback are never modified.
 */
export function extractEventTimelineAnchors(
  text: string,
  fallbackTimestampMs?: number,
): EventTimelineAnchor[] {
  const rawText = String(text ?? "");
  const fallback = fallbackReference(fallbackTimestampMs);
  const raw: RawTimelineAnchor[] = [];

  const add = (
    start: number,
    end: number,
    timestampMs: number | undefined,
    granularity: EventTimelineGranularity,
    source: EventTimelineAnchorSource,
  ): void => {
    if (timestampMs === undefined || !Number.isFinite(timestampMs)) return;
    raw.push({
      start,
      end,
      timestampMs: Math.trunc(timestampMs),
      granularity,
      source,
      expression: rawText.slice(start, end).trim(),
    });
  };

  // ISO date or datetime, with optional time and UTC offset.
  const isoRe = new RegExp(
    `${EVENT_TOKEN_LOOKAROUND}(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})(?:[T\\s]+(\\d{1,2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,3}))?)?(?:\\s*(Z|[+-]\\d{2}:?\\d{2}))?)?${EVENT_TOKEN_END}`,
    "giu",
  );
  for (const match of rawText.matchAll(isoRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const parse = parseEventTime(
      match[4] !== undefined ? String(match[4]) : undefined,
      match[5] !== undefined ? String(match[5]) : undefined,
      match[6] !== undefined ? String(match[6]) : undefined,
      undefined,
    );
    const time = parse ?? { hour: 0, minute: 0, second: 0 };
    const millisecond = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;
    let at = validUtcTimestamp(
      year,
      month,
      day,
      time.hour,
      time.minute,
      time.second,
      millisecond,
    );
    if (at !== undefined && match[8] !== undefined) {
      const zone = match[8].toUpperCase();
      let offsetMinutes = 0;
      if (zone !== "Z") {
        const sign = zone.startsWith("-") ? -1 : 1;
        const digits = zone.slice(1).replace(":", "");
        const hours = Number(digits.slice(0, 2));
        const minutes = Number(digits.slice(2, 4));
        if (Number.isFinite(hours) && Number.isFinite(minutes)) {
          offsetMinutes = sign * (hours * 60 + minutes);
        }
      }
      at -= offsetMinutes * 60_000;
    }
    add(start, end, at, match[4] !== undefined ? "minute" : "day", "explicit");
  }

  // Month name + day + year (optional time).
  const monthDayYearRe = new RegExp(
    `${EVENT_TOKEN_LOOKAROUND}(${EVENT_MONTH_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})${EVENT_TIME_PART}${EVENT_TOKEN_END}`,
    "giu",
  );
  for (const match of rawText.matchAll(monthDayYearRe)) {
    const start = match.index ?? 0;
    const month = EVENT_MONTH_INDEX.get(String(match[1]).toLowerCase());
    if (month === undefined) continue;
    const time = parseEventTime(
      match[4] as string | undefined,
      match[5] as string | undefined,
      match[6] as string | undefined,
      match[7] as string | undefined,
    );
    const useTime = time ?? { hour: 0, minute: 0, second: 0 };
    const at = validUtcTimestamp(
      Number(match[3]),
      month,
      Number(match[2]),
      useTime.hour,
      useTime.minute,
      useTime.second,
    );
    add(
      start,
      start + match[0].length,
      at,
      time !== undefined ? "minute" : "day",
      "explicit",
    );
  }

  // Day + month name + year (optional time).
  const dayMonthYearRe = new RegExp(
    `${EVENT_TOKEN_LOOKAROUND}(\\d{1,2})(?:st|nd|rd|th)?\\s+(${EVENT_MONTH_ALT}),?\\s+(\\d{4})${EVENT_TIME_PART}${EVENT_TOKEN_END}`,
    "giu",
  );
  for (const match of rawText.matchAll(dayMonthYearRe)) {
    const start = match.index ?? 0;
    const month = EVENT_MONTH_INDEX.get(String(match[2]).toLowerCase());
    if (month === undefined) continue;
    const time = parseEventTime(
      match[4] as string | undefined,
      match[5] as string | undefined,
      match[6] as string | undefined,
      match[7] as string | undefined,
    );
    const useTime = time ?? { hour: 0, minute: 0, second: 0 };
    const at = validUtcTimestamp(
      Number(match[3]),
      month,
      Number(match[1]),
      useTime.hour,
      useTime.minute,
      useTime.second,
    );
    add(
      start,
      start + match[0].length,
      at,
      time !== undefined ? "minute" : "day",
      "explicit",
    );
  }

  // Month name + year (month granularity).
  const monthYearRe = new RegExp(
    `${EVENT_TOKEN_LOOKAROUND}(${EVENT_MONTH_ALT})\\s+(\\d{4})${EVENT_TOKEN_END}`,
    "giu",
  );
  for (const match of rawText.matchAll(monthYearRe)) {
    const start = match.index ?? 0;
    const month = EVENT_MONTH_INDEX.get(String(match[1]).toLowerCase());
    if (month === undefined) continue;
    const at = validUtcTimestamp(Number(match[2]), month, 1);
    add(start, start + match[0].length, at, "month", "explicit");
  }

  // Numeric slash/hyphen date without a 4-digit leading year.
  const numericRe = new RegExp(
    `${EVENT_TOKEN_LOOKAROUND}(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4})${EVENT_TOKEN_END}`,
    "gu",
  );
  for (const match of rawText.matchAll(numericRe)) {
    const start = match.index ?? 0;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const year = Number(match[3]);
    let month: number;
    let day: number;
    if (first > 12 && second <= 12) {
      day = first;
      month = second - 1;
    } else if (second > 12 && first <= 12) {
      month = first - 1;
      day = second;
    } else {
      // Ambiguous numeric dates default to month/day, matching ISO order.
      month = first - 1;
      day = second;
    }
    const at = validUtcTimestamp(year, month, day);
    add(start, start + match[0].length, at, "day", "explicit");
  }

  // Bare month + day, resolved to the fallback year when one exists.
  if (fallback !== undefined) {
    const fallbackYear = new Date(fallback).getUTCFullYear();
    const monthDayRe = new RegExp(
      `${EVENT_TOKEN_LOOKAROUND}(${EVENT_MONTH_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?${EVENT_TOKEN_END}`,
      "giu",
    );
    for (const match of rawText.matchAll(monthDayRe)) {
      const start = match.index ?? 0;
      const month = EVENT_MONTH_INDEX.get(String(match[1]).toLowerCase());
      if (month === undefined) continue;
      const at = validUtcTimestamp(fallbackYear, month, Number(match[2]));
      add(start, start + match[0].length, at, "day", "explicit");
    }

    const dayMonthRe = new RegExp(
      `${EVENT_TOKEN_LOOKAROUND}(\\d{1,2})(?:st|nd|rd|th)?\\s+(${EVENT_MONTH_ALT})${EVENT_TOKEN_END}`,
      "giu",
    );
    for (const match of rawText.matchAll(dayMonthRe)) {
      const start = match.index ?? 0;
      const month = EVENT_MONTH_INDEX.get(String(match[2]).toLowerCase());
      if (month === undefined) continue;
      const at = validUtcTimestamp(fallbackYear, month, Number(match[1]));
      add(start, start + match[0].length, at, "day", "explicit");
    }
  }

  // Relative day / week / month / year phrases resolve against the fallback.
  if (fallback !== undefined) {
    const fallbackDayStart = utcDayStartOf(fallback);
    const relativeDayRe =
      /(?<![\p{L}\p{N}])(yesterday|today|tomorrow)(?![\p{L}\p{N}])/giu;
    for (const match of rawText.matchAll(relativeDayRe)) {
      const start = match.index ?? 0;
      const word = String(match[1]).toLowerCase();
      const shift = word === "yesterday" ? -1 : word === "tomorrow" ? 1 : 0;
      const at = fallbackDayStart + shift * 86_400_000;
      add(start, start + match[0].length, at, "day", "relative");
    }

    const relativeAgoRe =
      /(?<![\p{L}\p{N}])(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(day|week|month|year)s?\s+ago(?![\p{L}\p{N}])/giu;
    for (const match of rawText.matchAll(relativeAgoRe)) {
      const start = match.index ?? 0;
      const rawCount = String(match[1]).toLowerCase();
      const count = /^\d+$/.test(rawCount)
        ? Number(rawCount)
        : (NUMERIC_WORDS[rawCount] ?? 0);
      if (!Number.isFinite(count) || count <= 0) continue;
      const unit = String(match[2]).toLowerCase();
      let at = fallbackDayStart;
      if (unit === "day") at -= count * 86_400_000;
      else if (unit === "week") at -= count * 7 * 86_400_000;
      else if (unit === "month") at = addUtcMonths(fallbackDayStart, -count);
      else if (unit === "year") at = addUtcMonths(fallbackDayStart, -count * 12);
      add(start, start + match[0].length, at, "day", "relative");
    }

    const relativePeriodRe =
      /(?<![\p{L}\p{N}])(last|this|next)\s+(week|month|year)(?![\p{L}\p{N}])/giu;
    for (const match of rawText.matchAll(relativePeriodRe)) {
      const start = match.index ?? 0;
      const direction = String(match[1]).toLowerCase();
      const unit = String(match[2]).toLowerCase();
      const delta = direction === "last" ? -1 : direction === "next" ? 1 : 0;
      let at: number;
      if (unit === "week") at = fallbackDayStart + delta * 7 * 86_400_000;
      else if (unit === "month") at = addUtcMonths(fallbackDayStart, delta);
      else at = addUtcMonths(utcMonthStartOf(fallbackDayStart), delta * 12);
      add(
        start,
        start + match[0].length,
        at,
        unit === "year" ? "month" : "day",
        "relative",
      );
    }
  }

  if (raw.length === 0) {
    if (fallback === undefined) return [];
    return [
      {
        timestampMs: fallback,
        expression: "",
        granularity: "fallback",
        source: "fallback",
        start: 0,
        end: 0,
        order: 0,
      },
    ];
  }

  // Longest match wins at the same start; overlapping shorter matches drop.
  const sortedByPosition = [...raw].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start),
  );
  const accepted: RawTimelineAnchor[] = [];
  for (const anchor of sortedByPosition) {
    const overlaps = accepted.some(
      (other) => anchor.start < other.end && anchor.end > other.start,
    );
    if (!overlaps) accepted.push(anchor);
  }

  const withOrder = accepted
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((anchor, order) => ({ ...anchor, order }));

  return withOrder.sort(
    (a, b) =>
      a.timestampMs - b.timestampMs || a.order - b.order,
  );
}

/** UTC day bucket key (`YYYY-MM-DD`) for a finite epoch-ms timestamp. */
export function eventDateBucketFromTimestamp(timestampMs: number): string | undefined {
  if (!Number.isFinite(timestampMs)) return undefined;
  const date = new Date(timestampMs);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------------------
// 2. Greedy submodular complementary session selection
// ---------------------------------------------------------------------------

interface CandidateProfile {
  index: number;
  sessionId: string;
  dateBucket: string | undefined;
  dateMs: number | undefined;
  facets: Set<string>;
  text: string;
  explicitScore: number | undefined;
  lexicalRelevance: number;
}

const TEXT_FIELDS = [
  "text",
  "content",
  "snippet",
  "excerpt",
  "message",
  "body",
  "transcript",
  "turn",
] as const;

const SESSION_FIELDS = [
  "sessionId",
  "session_id",
  "session",
  "conversationId",
  "conversation_id",
  "threadId",
  "thread_id",
  "docId",
  "documentId",
  "docKey",
  "sourceId",
  "source_id",
  "id",
] as const;

const TIMESTAMP_FIELDS = [
  "eventTimestampMs",
  "event_timestamp_ms",
  "eventDateMs",
  "anchorMs",
  "timestampMs",
  "timestamp_ms",
  "timestamp",
  "createdAt",
  "created_at",
  "recordedAt",
  "recorded_at",
  "validAt",
  "valid_at",
] as const;

const EVENT_DATE_FIELDS = ["eventDate", "event_date", "date", "dateMs"] as const;
const DATE_BUCKET_FIELDS = ["eventDateBucket", "event_date_bucket", "dateBucket", "date_bucket"] as const;
const SCORE_FIELDS = ["score", "relevance", "relevanceScore", "rankScore", "similarity"] as const;
const FACET_FIELDS = ["coveredQueryFacets", "coveredFacets", "covered_facets", "facets"] as const;

function nestedMetadata(candidate: Record<string, unknown>): Record<string, unknown> | undefined {
  return asRecord(candidate.metadata) ?? asRecord(candidate.meta);
}

function gatherStrings(
  candidate: Record<string, unknown>,
  fields: readonly string[],
): string[] {
  const out: string[] = [];
  const sources = [candidate, nestedMetadata(candidate)].filter(
    (entry): entry is Record<string, unknown> => entry !== undefined,
  );
  for (const source of sources) {
    for (const field of fields) {
      const value = source[field];
      if (typeof value === "string" && value.trim().length > 0) out.push(value);
    }
  }
  const turns = candidate.turns;
  if (Array.isArray(turns)) {
    for (const turn of turns) {
      if (typeof turn === "string") out.push(turn);
      else if (asRecord(turn) !== undefined) {
        const content = nonEmptyString(turn.content) ?? nonEmptyString(turn.text);
        if (content !== undefined) out.push(content);
      }
    }
  }
  return out;
}

function gatherNumber(
  candidate: Record<string, unknown>,
  fields: readonly string[],
): number | undefined {
  const sources = [candidate, nestedMetadata(candidate)].filter(
    (entry): entry is Record<string, unknown> => entry !== undefined,
  );
  for (const source of sources) {
    for (const field of fields) {
      const value = finiteNumber(source[field]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function gatherString(
  candidate: Record<string, unknown>,
  fields: readonly string[],
): string | undefined {
  const sources = [candidate, nestedMetadata(candidate)].filter(
    (entry): entry is Record<string, unknown> => entry !== undefined,
  );
  for (const source of sources) {
    for (const field of fields) {
      const value = nonEmptyString(source[field]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function gatherFacetStrings(candidate: Record<string, unknown>): string[] {
  const out: string[] = [];
  const sources = [candidate, nestedMetadata(candidate)].filter(
    (entry): entry is Record<string, unknown> => entry !== undefined,
  );
  for (const source of sources) {
    for (const field of FACET_FIELDS) {
      const value = source[field];
      if (!Array.isArray(value)) continue;
      for (const entry of value) {
        if (typeof entry === "string") out.push(entry);
        else if (typeof entry === "number" && Number.isFinite(entry)) out.push(String(entry));
      }
    }
  }
  return out;
}

function resolveDateBucketFromValue(
  value: unknown,
): { bucket: string; dateMs: number } | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const bucket = eventDateBucketFromTimestamp(value);
    return bucket !== undefined ? { bucket, dateMs: value } : undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const anchors = extractEventTimelineAnchors(value, undefined);
  if (anchors.length === 0) return undefined;
  const first = anchors[0]!;
  const bucket = eventDateBucketFromTimestamp(first.timestampMs);
  return bucket !== undefined ? { bucket, dateMs: first.timestampMs } : undefined;
}

function profileCandidate(
  raw: unknown,
  index: number,
  queryFacets: readonly string[],
): CandidateProfile {
  const candidate = asRecord(raw) ?? {};
  const text = gatherStrings(candidate, TEXT_FIELDS).join("\n");
  const sessionId =
    gatherString(candidate, SESSION_FIELDS) ?? `session:${index}`;

  // Explicit date bucket field wins; otherwise structured event date, then an
  // explicit timeline anchor in the text, then stored ingestion timestamps.
  let resolvedDate: { bucket: string; dateMs: number } | undefined;
  const explicitBucket = gatherString(candidate, DATE_BUCKET_FIELDS);
  if (explicitBucket !== undefined) {
    const parsedFromBucket = resolveDateBucketFromValue(explicitBucket);
    resolvedDate =
      parsedFromBucket ??
      { bucket: explicitBucket, dateMs: Number.NaN };
  }
  if (resolvedDate === undefined) {
    for (const field of EVENT_DATE_FIELDS) {
      const value = candidate[field];
      if (value === undefined) continue;
      const parsed = resolveDateBucketFromValue(value);
      if (parsed !== undefined) {
        resolvedDate = parsed;
        break;
      }
    }
  }
  const storedTimestamp = gatherNumber(candidate, TIMESTAMP_FIELDS);
  if (resolvedDate === undefined && text.length > 0) {
    const anchors = extractEventTimelineAnchors(text, storedTimestamp);
    const explicitAnchor = anchors.find((anchor) => anchor.source !== "fallback");
    if (explicitAnchor !== undefined) {
      const bucket = eventDateBucketFromTimestamp(explicitAnchor.timestampMs);
      if (bucket !== undefined) {
        resolvedDate = { bucket, dateMs: explicitAnchor.timestampMs };
      }
    }
  }
  if (resolvedDate === undefined && storedTimestamp !== undefined) {
    const bucket = eventDateBucketFromTimestamp(storedTimestamp);
    if (bucket !== undefined) resolvedDate = { bucket, dateMs: storedTimestamp };
  }

  const facets = candidateTokenSet(text);
  for (const token of candidateTokenSet(gatherFacetStrings(candidate).join(" "))) {
    facets.add(token);
  }
  const matchedFacets = queryFacets.filter((facet) => facets.has(facet));
  const lexicalRelevance =
    queryFacets.length > 0
      ? matchedFacets.length / queryFacets.length
      : text.trim().length > 0
        ? 1
        : 0;

  const explicitScore = gatherNumber(candidate, SCORE_FIELDS);
  return {
    index,
    sessionId,
    dateBucket: resolvedDate?.bucket,
    dateMs:
      resolvedDate !== undefined && Number.isFinite(resolvedDate.dateMs)
        ? resolvedDate.dateMs
        : undefined,
    facets,
    text,
    explicitScore,
    lexicalRelevance: clamp01(lexicalRelevance),
  };
}

function resolveRelevanceScores(profiles: readonly CandidateProfile[]): number[] {
  const finite = profiles
    .map((profile) => profile.explicitScore)
    .filter((value): value is number => value !== undefined && Number.isFinite(value));
  if (finite.length === 0) {
    return profiles.map((profile) => profile.lexicalRelevance);
  }
  const allUnitInterval = finite.every((value) => value >= 0 && value <= 1);
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of finite) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return profiles.map((profile) => {
    const explicit = profile.explicitScore;
    if (explicit === undefined || !Number.isFinite(explicit)) {
      return profile.lexicalRelevance;
    }
    if (allUnitInterval) return clamp01(explicit);
    const span = max - min;
    return span > 0 ? clamp01((explicit - min) / span) : max > 0 ? 1 : 0;
  });
}

/**
 * Selects a complementary top-`topK` window for a conversational query.
 *
 * For `single_fact` queries the input ranking is returned untouched
 * (`candidates.slice(0, topK)`). For `multi_event_aggregation` and
 * `temporal_sequence` queries, rank 0 is pinned and the remaining slots are
 * chosen by greedy submodular set-cover over
 * `(sessionId, eventDateBucket, coveredQueryFacets)`:
 *
 *     score = relevance · ((1 − λ) + λ · diversity)
 *
 * where `diversity` rewards unseen sessions, unseen chronological event-date
 * buckets and newly covered query facets (plus chronological spread for
 * temporal-sequence queries). A session contributes at most `maxPerSession`
 * picks. Ties are broken by input index, so results are deterministic. Input
 * candidates and their stored timestamps are never mutated.
 */
export function selectComplementarySessions<T>(
  candidates: readonly T[],
  query: string,
  options: ComplementarySessionOptions = {},
): T[] {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return [];
  const config: ComplementarySessionOptions = asRecord(options) !== undefined
    ? options
    : {};

  const rawTopK = config.topK ?? DEFAULT_COMPLEMENTARY_TOP_K;
  const topK =
    typeof rawTopK === "number" && Number.isFinite(rawTopK)
      ? Math.max(0, Math.floor(rawTopK))
      : DEFAULT_COMPLEMENTARY_TOP_K;
  if (topK === 0) return [];

  const need = classifyConversationalCoverageNeed(query);
  const limit = Math.min(topK, list.length);
  if (need === "single_fact") return list.slice(0, limit);

  const rawMaxPerSession = config.maxPerSession ?? DEFAULT_MAX_PER_SESSION;
  const maxPerSession =
    typeof rawMaxPerSession === "number" && Number.isFinite(rawMaxPerSession)
      ? Math.max(1, Math.floor(rawMaxPerSession))
      : DEFAULT_MAX_PER_SESSION;
  const rawLambda = config.diversityLambda ?? DEFAULT_DIVERSITY_LAMBDA;
  const diversityLambda =
    typeof rawLambda === "number" && Number.isFinite(rawLambda)
      ? clamp01(rawLambda)
      : DEFAULT_DIVERSITY_LAMBDA;

  const queryFacets = extractQueryFacets(query);
  const profiles = list.map((candidate, index) =>
    profileCandidate(candidate, index, queryFacets),
  );
  const relevance = resolveRelevanceScores(profiles);

  const dated = profiles
    .map((profile) => profile.dateMs)
    .filter((value): value is number => value !== undefined && Number.isFinite(value));
  const minDateMs = dated.length > 0 ? Math.min(...dated) : undefined;
  const maxDateMs = dated.length > 0 ? Math.max(...dated) : undefined;
  const dateSpanMs =
    minDateMs !== undefined && maxDateMs !== undefined ? maxDateMs - minDateMs : 0;

  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const sessionCounts = new Map<string, number>();
  const coveredDateBuckets = new Set<string>();
  const coveredDatesMs: number[] = [];
  const coveredQueryFacets = new Set<string>();

  const selectIndex = (index: number): void => {
    selectedIndices.push(index);
    selectedSet.add(index);
    const profile = profiles[index];
    if (profile === undefined) return;
    sessionCounts.set(
      profile.sessionId,
      (sessionCounts.get(profile.sessionId) ?? 0) + 1,
    );
    if (profile.dateBucket !== undefined) coveredDateBuckets.add(profile.dateBucket);
    if (profile.dateMs !== undefined && Number.isFinite(profile.dateMs)) {
      coveredDatesMs.push(profile.dateMs);
    }
    for (const facet of queryFacets) {
      if (profile.facets.has(facet)) coveredQueryFacets.add(facet);
    }
  };

  // Rank 0 is never displaced.
  selectIndex(0);

  const dateGain = (profile: CandidateProfile): number => {
    if (profile.dateBucket === undefined) return 0;
    return coveredDateBuckets.has(profile.dateBucket) ? 0 : 1;
  };

  const chronologicalSpread = (profile: CandidateProfile): number => {
    if (need !== "temporal_sequence") return 0;
    if (profile.dateMs === undefined || coveredDatesMs.length === 0) return 0;
    let nearest = Number.POSITIVE_INFINITY;
    for (const covered of coveredDatesMs) {
      const distance = Math.abs(profile.dateMs - covered);
      if (distance < nearest) nearest = distance;
    }
    if (!Number.isFinite(nearest)) return 0;
    if (dateSpanMs > 0) return clamp01(nearest / dateSpanMs);
    return nearest > 0 ? 1 : 0;
  };

  const sessionGain = (profile: CandidateProfile): number =>
    sessionCounts.has(profile.sessionId) ? 0 : 1;

  const facetGain = (profile: CandidateProfile): number => {
    if (queryFacets.length === 0) return 0;
    let fresh = 0;
    for (const facet of queryFacets) {
      if (coveredQueryFacets.has(facet)) continue;
      if (profile.facets.has(facet)) fresh += 1;
    }
    return fresh / queryFacets.length;
  };

  const objective = (index: number): number => {
    const profile = profiles[index];
    if (profile === undefined) return -1;
    const sessionNovelty = sessionGain(profile);
    const dateNovelty = dateGain(profile);
    const facetNovelty = facetGain(profile);
    const diversity =
      need === "temporal_sequence"
        ? 0.3 * sessionNovelty +
          0.35 * dateNovelty +
          0.25 * facetNovelty +
          0.1 * chronologicalSpread(profile)
        : 0.35 * sessionNovelty + 0.25 * dateNovelty + 0.4 * facetNovelty;
    const base = relevance[index] ?? 0;
    return base * (1 - diversityLambda + diversityLambda * diversity);
  };

  const TIE_EPSILON = 1e-9;
  while (selectedIndices.length < limit) {
    let bestIndex = -1;
    let bestValue = Number.NEGATIVE_INFINITY;
    for (let index = 1; index < profiles.length; index += 1) {
      if (selectedSet.has(index)) continue;
      const profile = profiles[index];
      if (profile === undefined) continue;
      if ((sessionCounts.get(profile.sessionId) ?? 0) >= maxPerSession) continue;
      const value = objective(index);
      if (
        bestIndex === -1 ||
        value > bestValue + TIE_EPSILON ||
        (Math.abs(value - bestValue) <= TIE_EPSILON && index < bestIndex)
      ) {
        bestIndex = index;
        bestValue = value;
      }
    }
    if (bestIndex === -1) break;
    selectIndex(bestIndex);
  }

  return selectedIndices
    .map((index) => list[index])
    .filter((item): item is T => item !== undefined);
}
