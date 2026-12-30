/**
 * Wave 30 slice J — deterministic **write-side** temporal extraction.
 *
 * Two production graphs were both losing event time on the write path:
 *
 *  - **Graphiti Z1** (`temporal_edge_utils.py`) extracts `valid_at` /
 *    `invalid_at` from a fact's own words at extraction time, and clamps a
 *    future-tense bound back to the reference instant so a plan is visible *as
 *    of when it was stated* instead of being invisible until it happens.
 *  - **Cloudflare CF1** observed that when nothing pins event time the belief
 *    inherits `recordedAt`, collapsing "the policy changed in March" and "the
 *    policy changes next quarter" onto one indistinguishable timestamp.
 *
 * This module is the zero-model answer: pure UTC arithmetic over the claim
 * text, `referenceTimeMs` supplied by the caller (the evidence clock), never
 * `Date.now()` and never the host timezone. Same text + same reference ⇒ same
 * bounds on every machine, forever.
 *
 * Boundaries are half-open in spirit but stored as inclusive instants:
 *
 *  - a **day** anchor resolves `validAt` to `00:00:00.000Z` of that day and
 *    `invalidAt` to `23:59:59.999Z` of it (a fact "valid until 2026-12-31" is
 *    valid *through* that date);
 *  - a **month** anchor (`"in March 2025"`) resolves to the first instant of
 *    the month, and an expiry on it to the last millisecond of the month.
 *
 * The resolver never invents a date: text with no recognised expression
 * returns `{ matchedExpressions: [], futureBoundNormalized: false }` and no
 * bounds at all.
 */

import {
  parseCivilWallTime,
  resolveLocalCivilTime,
  type CivilTimeCandidate,
  type CivilWallTime,
  type LocalCivilTimeClarification,
} from "./temporal.ts";

const DAY_MS = 86_400_000;

/** Inclusive-but-bounded epoch-ms window; both ends optional. */
export interface TemporalBounds {
  /** First instant the statement is true (epoch ms, UTC). */
  validAt?: number;
  /** First instant it stops being true (epoch ms, UTC, inclusive). */
  invalidAt?: number;
}

/** Bounds after the Graphiti future-bound guard has run. */
export interface NormalizedTemporalBounds extends TemporalBounds {
  /** True when a future bound was clamped back to the reference instant. */
  futureBoundNormalized: boolean;
}

export interface TemporalLocalTimeIssue {
  code: "ambiguous_local_time" | "nonexistent_local_time";
  expression: string;
  timeZone: string;
  wall: CivilWallTime;
  candidates: CivilTimeCandidate[];
  clarificationNeeded: LocalCivilTimeClarification;
}

export interface WriteTemporalResolveOptions {
  timeZone?: string;
  explicitOffsetMinutes?: number;
}

export interface ResolvedTemporalBounds extends NormalizedTemporalBounds {
  /** Verbatim expression substrings that produced the bounds. */
  matchedExpressions: string[];
  localTimeIssue?: TemporalLocalTimeIssue;
}

// ---------------------------------------------------------------------------
// Month vocabulary
// ---------------------------------------------------------------------------

const MONTH_INDEX = new Map<string, number>();

function registerMonth(index: number, ...names: string[]): void {
  for (const name of names) MONTH_INDEX.set(name, index);
}

registerMonth(0, "january", "jan", "januar", "jänner", "jaenner");
registerMonth(1, "february", "feb", "februar", "feber");
registerMonth(2, "march", "mar", "märz", "maerz");
registerMonth(3, "april", "apr");
registerMonth(4, "may", "mai");
registerMonth(5, "june", "jun", "juni");
registerMonth(6, "july", "jul", "juli");
registerMonth(7, "august", "aug");
registerMonth(8, "september", "sep", "sept");
registerMonth(9, "october", "oct", "oktober", "okt");
registerMonth(10, "november", "nov");
registerMonth(11, "december", "dec", "dezember", "dez");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Longest-first alternation so `september` wins over `sep`. */
const MONTH_RE = `(?:${[...MONTH_INDEX.keys()]
  .sort((a, b) => b.length - a.length || a.localeCompare(b))
  .map(escapeRegExp)
  .join("|")})`;

// ---------------------------------------------------------------------------
// Quantity vocabulary (`one` … `twelve`, plus digits)
// ---------------------------------------------------------------------------

const NUMBER_WORDS: Record<string, number> = {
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

const NUMBER_RE = `(?:\\d{1,4}|${Object.keys(NUMBER_WORDS).join("|")})`;

function parseQuantity(token: string | undefined): number | undefined {
  if (token === undefined) return undefined;
  // Patterns are case-insensitive, so `"Two"` and `"TWO"` reach here too.
  const text = token.trim().toLowerCase();
  const value = /^\d+$/.test(text) ? Number(text) : NUMBER_WORDS[text];
  if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1000) {
    return undefined;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Pure UTC calendar arithmetic (never locale-, timezone- or DST-dependent)
// ---------------------------------------------------------------------------

function startOfUtcDay(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0);
}

function addUtcDays(dayStartMs: number, days: number): number {
  const date = new Date(dayStartMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days, 0, 0, 0, 0);
}

/** Calendar-month arithmetic with end-of-month clamping (`Mar 31 − 1 month → Feb 28/29`). */
function addUtcMonths(ms: number, months: number): number {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const shifted = month + months;
  const targetYear = year + Math.floor(shifted / 12);
  const targetMonth = ((shifted % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return Date.UTC(targetYear, targetMonth, Math.min(day, lastDay), 0, 0, 0, 0);
}

function endOfUtcDay(dayStartMs: number): number {
  return dayStartMs + DAY_MS - 1;
}

function endOfUtcMonth(monthStartMs: number): number {
  const date = new Date(monthStartMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0, 23, 59, 59, 999);
}

/** Validated `YYYY-MM-DD` → UTC midnight; rejects `2025-02-30` by round-trip. */
function utcDayStart(year: number, monthIndex: number, day: number): number | undefined {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) return undefined;
  if (!Number.isFinite(monthIndex) || monthIndex < 0 || monthIndex > 11) return undefined;
  if (!Number.isFinite(day) || day < 1 || day > 31) return undefined;
  const at = Date.UTC(year, monthIndex, day, 0, 0, 0, 0);
  const check = new Date(at);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIndex ||
    check.getUTCDate() !== day
  ) {
    return undefined;
  }
  return at;
}

function utcMonthStart(year: number, monthIndex: number): number | undefined {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) return undefined;
  if (!Number.isFinite(monthIndex) || monthIndex < 0 || monthIndex > 11) return undefined;
  return Date.UTC(year, monthIndex, 1, 0, 0, 0, 0);
}

function monthIndexFor(name: string): number | undefined {
  return MONTH_INDEX.get(name.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Explicit date-token parsing
// ---------------------------------------------------------------------------

interface ParsedDateToken {
  at: number;
  granularity: "day" | "month";
}

const ISO_DATE_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const MONTH_DAY_YEAR_RE = new RegExp(
  `^(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})$`,
);
const DAY_MONTH_YEAR_RE = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})\\s+(\\d{4})$`);
const MONTH_YEAR_RE = new RegExp(`^(${MONTH_RE})\\s+(\\d{4})$`);

/**
 * Parses one date token in any of the supported surface forms.
 *
 * Returns `undefined` for impossible calendar dates (Feb 30) and out-of-range
 * years, so a bogus token is dropped instead of silently rolling over.
 */
export function parseExplicitDateToken(token: string): ParsedDateToken | undefined {
  const text = token.trim().toLowerCase().replace(/\s+/g, " ");
  if (text.length === 0) return undefined;

  const iso = ISO_DATE_RE.exec(text);
  if (iso) {
    const at = utcDayStart(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return at === undefined ? undefined : { at, granularity: "day" };
  }

  const monthDayYear = MONTH_DAY_YEAR_RE.exec(text);
  if (monthDayYear) {
    const month = monthIndexFor(monthDayYear[1] as string);
    if (month === undefined) return undefined;
    const at = utcDayStart(Number(monthDayYear[3]), month, Number(monthDayYear[2]));
    return at === undefined ? undefined : { at, granularity: "day" };
  }

  const dayMonthYear = DAY_MONTH_YEAR_RE.exec(text);
  if (dayMonthYear) {
    const month = monthIndexFor(dayMonthYear[2] as string);
    if (month === undefined) return undefined;
    const at = utcDayStart(Number(dayMonthYear[3]), month, Number(dayMonthYear[1]));
    return at === undefined ? undefined : { at, granularity: "day" };
  }

  const monthYear = MONTH_YEAR_RE.exec(text);
  if (monthYear) {
    const month = monthIndexFor(monthYear[1] as string);
    if (month === undefined) return undefined;
    const at = utcMonthStart(Number(monthYear[2]), month);
    return at === undefined ? undefined : { at, granularity: "month" };
  }

  return undefined;
}

/** `DATE` alternation shared by the range and anchor scanners. */
const DATE_PATTERN = [
  `\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}`,
  `${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}`,
  `\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_RE}\\s+\\d{4}`,
  `${MONTH_RE}\\s+\\d{4}`,
].join("|");

// ---------------------------------------------------------------------------
// Cue vocabulary
// ---------------------------------------------------------------------------

/**
 * Words that mark a date as the **end** of a window.
 *
 * Only *explicit* expiry language counts as an end: `until`, `through`,
 * `expires`, `no longer valid`, `ends on`, `deprecated on`, `replaced on`,
 * `sunset`. A bare `by` is deliberately **not** a cue — `"Signed by Dana on
 * 2025-01-01"` is an authorship clause, not an expiry, and treating it as one
 * turned every signed document into a claim that had already lapsed. `by` only
 * behaves as an expiry when a deadline verb carries it (`expires by`,
 * `expired by`, `due by`).
 */
const EXPIRY_CUE_RE = new RegExp(
  "\\b(?:" +
    [
      "valid through",
      "no longer(?: valid)?(?: as of)?",
      "end(?:s)? date(?: of)?",
      "deprecated(?: on)?",
      "replaced(?: on)?",
      "expire(?:s|d)?\\s+by",
      "expired(?: on)?",
      "expires?(?: on)?",
      "expiring(?: on)?",
      "expiry",
      "ended(?: on)?",
      "ending(?: on)?",
      "ends?(?: on)?",
      "sunset(?:s)?(?: on)?",
      "due by",
      "until",
      "till",
      "through",
      "thru",
      "up to",
    ].join("|") +
    ")\\b",
  "i",
);

/**
 * Words that mark a date as the **start** (or single point) of a window.
 *
 * Case-insensitive so the resolver can run the patterns directly against the
 * NFKC-normalized text (see `resolveWriteTemporalBounds`); lowercasing first
 * would shift indices for characters like `İ`.
 */
const START_CUE_RE = new RegExp(
  "\\b(?:" +
    [
      "since",
      "from",
      "starting(?: on| from)?",
      "beginning(?: on)?",
      "effective(?: on| from| as of)?",
      "as of",
      "on",
      "in",
      "during",
      "dated",
    ].join("|") +
    ")\\b",
  "i",
);

/** Future-tense plan / soft-deadline language (Graphiti Z1). */
const FUTURE_PLAN_RE = new RegExp(
  "\\b(?:" +
    [
      "plan(?:s|ned|ning)? to",
      "will\\s+[a-z]+",
      "targeting",
      "scheduled for",
      "scheduled to",
      "due (?:on|by)",
      "by q[1-4]",
      "next quarter",
      "next week",
      "next month",
      "next year",
      "upcoming",
      "roadmap",
    ].join("|") +
    ")\\b",
  "i",
);

/**
 * Explicitly *scheduled* effective language: a future `validAt` introduced by
 * it is a real start date, so the guard must not clamp it back to "now".
 */
const EXPLICIT_EFFECTIVE_RE =
  /\b(?:effective(?: on| from| as of)?|takes? effect(?: on)?|comes? into (?:force|effect)|starts? on|starting on)\b/i;

/** Explicit expiry language the guard trusts to keep a future `invalidAt`. */
const EXPLICIT_EXPIRY_RE =
  /\b(?:until|till|through|thru|expires?(?: on)?|expiry|expiring|valid through|no longer|ends on|ending on|ended on|sunset|deprecated on|replaced on)\b/i;

// ---------------------------------------------------------------------------
// Relative phrase rules
// ---------------------------------------------------------------------------

interface RelativeRule {
  re: RegExp;
  /** Resolves one match against the reference instant. */
  resolve: (match: RegExpExecArray, referenceMs: number) => TemporalBounds;
}

const RELATIVE_RULES: RelativeRule[] = [
  {
    // "last night" is the previous calendar day; it is not a UTC offset.
    re: /\blast\s+night\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcDays(startOfUtcDay(referenceMs), -1) }),
  },
  {
    re: /\byesterday\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcDays(startOfUtcDay(referenceMs), -1) }),
  },
  {
    re: /\btoday\b/i,
    resolve: (_match, referenceMs) => ({ validAt: startOfUtcDay(referenceMs) }),
  },
  {
    re: /\btomorrow\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcDays(startOfUtcDay(referenceMs), 1) }),
  },
  {
    re: new RegExp(`\\b(${NUMBER_RE})\\s+days?\\s+ago\\b`, "i"),
    resolve: (match, referenceMs) => {
      const days = parseQuantity(match[1]);
      if (days === undefined) return {};
      return { validAt: addUtcDays(startOfUtcDay(referenceMs), -days) };
    },
  },
  {
    re: /\b(?:last|past)\s+week\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcDays(startOfUtcDay(referenceMs), -7) }),
  },
  {
    re: new RegExp(`\\b(${NUMBER_RE})\\s+weeks?\\s+ago\\b`, "i"),
    resolve: (match, referenceMs) => {
      const weeks = parseQuantity(match[1]);
      if (weeks === undefined) return {};
      return { validAt: addUtcDays(startOfUtcDay(referenceMs), -7 * weeks) };
    },
  },
  {
    re: /\bnext\s+week\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcDays(startOfUtcDay(referenceMs), 7) }),
  },
  {
    re: /\blast\s+month\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcMonths(startOfUtcDay(referenceMs), -1) }),
  },
  {
    re: new RegExp(`\\b(${NUMBER_RE})\\s+months?\\s+ago\\b`, "i"),
    resolve: (match, referenceMs) => {
      const months = parseQuantity(match[1]);
      if (months === undefined) return {};
      return { validAt: addUtcMonths(startOfUtcDay(referenceMs), -months) };
    },
  },
  {
    re: /\bnext\s+month\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcMonths(startOfUtcDay(referenceMs), 1) }),
  },
  {
    re: /\bnext\s+quarter\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcMonths(startOfUtcDay(referenceMs), 3) }),
  },
  {
    re: /\blast\s+year\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcMonths(startOfUtcDay(referenceMs), -12) }),
  },
  {
    re: new RegExp(`\\b(${NUMBER_RE})\\s+years?\\s+ago\\b`, "i"),
    resolve: (match, referenceMs) => {
      const years = parseQuantity(match[1]);
      if (years === undefined) return {};
      return { validAt: addUtcMonths(startOfUtcDay(referenceMs), -12 * years) };
    },
  },
  {
    re: /\bnext\s+year\b/i,
    resolve: (_match, referenceMs) => ({ validAt: addUtcMonths(startOfUtcDay(referenceMs), 12) }),
  },
];

// ---------------------------------------------------------------------------
// Explicit date anchors
// ---------------------------------------------------------------------------

interface DateAnchor {
  start: number;
  end: number;
  at: number;
  granularity: "day" | "month" | "instant";
}

const LOCAL_DATETIME_PATTERN =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[Zz]|[+-]\d{2}:?\d{2}(?::?\d{2})?)?\b/g;

const ANCHOR_PATTERNS: RegExp[] = [
  /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/gi,
  new RegExp(`\\b${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b`, "gi"),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_RE}\\s+\\d{4}\\b`, "gi"),
  new RegExp(`\\b${MONTH_RE}\\s+\\d{4}\\b`, "gi"),
];

/** Collects non-overlapping explicit date anchors and local-time issues. */
function collectDateAnchors(
  text: string,
  timeZone = "UTC",
  explicitOffsetMinutes?: number,
): { anchors: DateAnchor[]; issues: TemporalLocalTimeIssue[] } {
  const anchors: DateAnchor[] = [];
  const issues: TemporalLocalTimeIssue[] = [];
  const occupied: Array<{ start: number; end: number }> = [];
  const overlaps = (start: number, end: number): boolean =>
    occupied.some((span) => start < span.end && end > span.start);

  // Local date-time tokens are most specific and consume their date prefix so
  // date-only scanning cannot reinterpret the date as UTC midnight.
  LOCAL_DATETIME_PATTERN.lastIndex = 0;
  let localMatch = LOCAL_DATETIME_PATTERN.exec(text);
  while (localMatch !== null) {
    const start = localMatch.index;
    const end = start + localMatch[0].length;
    if (!overlaps(start, end)) {
      const token = localMatch[0];
      const parsed = parseCivilWallTime(token);
      if (parsed !== undefined) {
        occupied.push({ start, end });
        const embedded = parsed.explicitOffsetMinutes;
        if (
          embedded !== undefined &&
          explicitOffsetMinutes !== undefined &&
          embedded !== explicitOffsetMinutes
        ) {
          const wall = parsed.wall;
          issues.push({
            code: "nonexistent_local_time",
            expression: token,
            timeZone,
            wall,
            candidates: [],
            clarificationNeeded: {
              code: "nonexistent_local_time",
              wall,
              local: token,
              timeZone,
              candidates: [],
              candidateOffsets: [],
              explicitOffset: token.slice(-6),
            },
          });
        } else {
          const explicit = embedded ?? explicitOffsetMinutes;
          const resolution = resolveLocalCivilTime(parsed.wall, timeZone, explicit);
          if (resolution.ok) {
            anchors.push({
              start,
              end,
              at: resolution.instantMs,
              granularity: "instant",
            });
          } else {
            issues.push({
              code: resolution.code,
              expression: token,
              timeZone,
              wall: resolution.wall,
              candidates: resolution.candidates,
              clarificationNeeded: resolution.clarificationNeeded,
            });
          }
        }
      }
    }
    localMatch = LOCAL_DATETIME_PATTERN.exec(text);
  }

  for (const pattern of ANCHOR_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (!overlaps(start, end)) {
        const parsed = parseExplicitDateToken(match[0]);
        if (parsed) {
          anchors.push({ start, end, at: parsed.at, granularity: parsed.granularity });
          occupied.push({ start, end });
        }
      }
      match = pattern.exec(text);
    }
  }
  return { anchors: anchors.sort((a, b) => a.start - b.start), issues };
}

interface ExplicitRange {
  start: number;
  end: number;
  from: ParsedDateToken;
  to: ParsedDateToken;
}

const RANGE_RES: RegExp[] = [
  new RegExp(`\\bfrom\\s+(${DATE_PATTERN})\\s+(?:to|until|through|thru)\\s+(${DATE_PATTERN})\\b`, "gi"),
  new RegExp(`\\bbetween\\s+(${DATE_PATTERN})\\s+and\\s+(${DATE_PATTERN})\\b`, "gi"),
];

/** Finds `from A to B` / `between A and B` windows (first match per pattern). */
function findExplicitRanges(text: string): ExplicitRange[] {
  const ranges: ExplicitRange[] = [];
  for (const pattern of RANGE_RES) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (!match) continue;
    const from = parseExplicitDateToken(match[1] as string);
    const to = parseExplicitDateToken(match[2] as string);
    if (!from || !to) continue;
    ranges.push({
      start: match.index,
      end: match.index + match[0].length,
      from,
      to,
    });
  }
  return ranges;
}

function startOfAnchor(anchor: DateAnchor): number {
  return anchor.at;
}

function endOfAnchor(anchor: DateAnchor): number {
  if (anchor.granularity === "instant") return anchor.at;
  return anchor.granularity === "day" ? endOfUtcDay(anchor.at) : endOfUtcMonth(anchor.at);
}

function endOfParsedToken(token: ParsedDateToken): number {
  return token.granularity === "day" ? endOfUtcDay(token.at) : endOfUtcMonth(token.at);
}

/**
 * The clause-local text immediately before an anchor.
 *
 * Truncated at the previous anchor and at the nearest sentence terminator so a
 * `"until"` from an earlier clause cannot mislabel a later start date.
 */
function cueWindow(normalized: string, start: number, previousEnd: number): string {
  const from = Math.max(previousEnd, start - 64);
  const window = normalized.slice(from, start);
  const boundary = Math.max(
    window.lastIndexOf("."),
    window.lastIndexOf(";"),
    window.lastIndexOf(":"),
    window.lastIndexOf("!"),
    window.lastIndexOf("?"),
    window.lastIndexOf("\n"),
  );
  return boundary >= 0 ? window.slice(boundary + 1) : window;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Graphiti `temporal_edge_utils.py:41` port — the future-bound guard.
 *
 * A plan is stated *now*: `"we plan to launch Aurora next month"` must be
 * visible as of today, not invisible until next month. So when
 *
 *  - `validAt` lies in the future, **and**
 *  - the text reads as a plan / soft deadline (`plan to`, `will …`,
 *    `scheduled for`, `by Q3`, `next quarter`, …), **and**
 *  - the text carries no explicit scheduled-effective language
 *    (`effective on`, `takes effect on`, …),
 *
 * the start bound is clamped to `referenceTimeMs` and an accidental future
 * `invalidAt` is dropped unless the text states a real expiry (`until`,
 * `expires`, `valid through`, `no longer`, `ends on`, `sunset`).
 *
 * Independently, a window that ends before it starts (`invalidAt < validAt`)
 * is repaired by dropping `invalidAt` — never by inverting the window.
 */
export function normalizeFutureTemporalBounds(
  bounds: TemporalBounds,
  text: string,
  referenceTimeMs: number,
): NormalizedTemporalBounds {
  const reference = Math.trunc(referenceTimeMs);
  // NFKC only (never `.toLowerCase()`): the cue patterns are case-insensitive
  // and no offsets are computed here, so the text is used verbatim.
  const normalized = String(text ?? "").normalize("NFKC");
  let { validAt, invalidAt } = bounds;
  let futureBoundNormalized = false;

  if (validAt !== undefined && validAt > reference) {
    const isPlan = FUTURE_PLAN_RE.test(normalized);
    const isScheduledEffective = EXPLICIT_EFFECTIVE_RE.test(normalized);
    if (isPlan && !isScheduledEffective) {
      validAt = reference;
      futureBoundNormalized = true;
      if (
        invalidAt !== undefined &&
        invalidAt > reference &&
        !EXPLICIT_EXPIRY_RE.test(normalized)
      ) {
        invalidAt = undefined;
      }
    }
  }

  if (validAt !== undefined && invalidAt !== undefined && invalidAt < validAt) {
    // A backwards window carries no information; a fabricated end is worse
    // than an open one, so the end is dropped rather than inverted.
    invalidAt = undefined;
  }

  return {
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    futureBoundNormalized,
  };
}

/**
 * Deterministically extracts write-side temporal bounds from claim text.
 *
 * `referenceTimeMs` is the evidence clock (the moment the record was written
 * or its own `validAt`), and every relative phrase resolves against it in UTC.
 * Nothing here reads the host clock, the locale or the environment.
 */
export function resolveWriteTemporalBounds(
  text: string,
  referenceTimeMs: number,
  options: WriteTemporalResolveOptions = {},
): ResolvedTemporalBounds {
  const raw = String(text ?? "");
  const reference = Number.isFinite(referenceTimeMs) ? Math.trunc(referenceTimeMs) : undefined;
  if (reference === undefined || raw.trim().length === 0) {
    return { matchedExpressions: [], futureBoundNormalized: false };
  }
  if (
    options.explicitOffsetMinutes !== undefined &&
    (!Number.isFinite(options.explicitOffsetMinutes) || !Number.isInteger(options.explicitOffsetMinutes))
  ) {
    throw new RangeError("explicitOffsetMinutes must be a finite integer");
  }
  const localTimeZone = options.timeZone ?? "UTC";
  const localExplicitOffset = options.explicitOffsetMinutes;

  // Normalize **once** and match the patterns case-insensitively against this
  // exact string. `toLowerCase()` would break the 1:1 index mapping the
  // provenance slices rely on (`İ` lowercases to two code units, `ﬁ` splits
  // under NFKC), so every `start`/`end` below indexes `normalized`.
  const normalized = raw.normalize("NFKC");
  const matches: Array<{ at: number; raw: string }> = [];
  const note = (index: number, end: number): void => {
    const expression = normalized.slice(index, end).trim();
    if (expression.length > 0) matches.push({ at: index, raw: expression });
  };

  let validAt: number | undefined;
  let invalidAt: number | undefined;

  // 1. Explicit windows first: `from A to B` / `between A and B`.
  const ranges = findExplicitRanges(normalized);
  const consumedRanges = ranges.map((range) => ({ start: range.start, end: range.end }));
  const inRange = (start: number): boolean =>
    consumedRanges.some((range) => start >= range.start && start < range.end);
  for (const range of ranges) {
    if (validAt === undefined) validAt = range.from.at;
    if (invalidAt === undefined) invalidAt = endOfParsedToken(range.to);
    note(range.start, range.end);
  }

  // 2. Relative day / week / month / year phrases against the reference clock.
  for (const rule of RELATIVE_RULES) {
    const match = rule.re.exec(normalized);
    if (!match) continue;
    const resolved = rule.resolve(match, reference);
    if (resolved.validAt !== undefined && validAt === undefined) validAt = resolved.validAt;
    if (resolved.invalidAt !== undefined && invalidAt === undefined) invalidAt = resolved.invalidAt;
    note(match.index, match.index + match[0].length);
  }

  // 3. Explicit anchors, classified by their clause-local cue words.
  let previousEnd = 0;
  const anchorScan = collectDateAnchors(normalized, localTimeZone, localExplicitOffset);
  const localTimeIssue = anchorScan.issues[0];
  for (const anchor of anchorScan.anchors) {
    if (inRange(anchor.start)) {
      previousEnd = Math.max(previousEnd, anchor.end);
      continue;
    }
    const window = cueWindow(normalized, anchor.start, previousEnd);
    previousEnd = Math.max(previousEnd, anchor.end);
    const expiryCue = EXPIRY_CUE_RE.exec(window);
    const startCue = START_CUE_RE.exec(window);
    if (expiryCue) {
      if (invalidAt === undefined) invalidAt = endOfAnchor(anchor);
    } else if (startCue || validAt === undefined) {
      if (validAt === undefined) validAt = startOfAnchor(anchor);
    }
    // Provenance keeps the cue word (`until 2026-12-31`), not just the date.
    const cue = expiryCue ?? startCue;
    const cueOffset = cue ? anchor.start - window.length + cue.index : anchor.start;
    note(Math.max(0, cueOffset), anchor.end);
  }

  const ordered = matches
    .sort((a, b) => a.at - b.at)
    .map((match) => match.raw)
    .filter((expression, index, all) => all.indexOf(expression) === index);

  const guarded = normalizeFutureTemporalBounds({ validAt, invalidAt }, normalized, reference);
  return {
    ...guarded,
    matchedExpressions: ordered,
    ...(localTimeIssue !== undefined ? { localTimeIssue } : {}),
  };
}
