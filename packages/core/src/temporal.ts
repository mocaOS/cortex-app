/**
 * Zero-LLM temporal intent parsing.
 *
 * LongMemEval's `knowledge-update` ability asks "what is X *now*" while the
 * corpus holds an outdated and an updated session; an aggregation question may
 * instead pin an explicit year ("in 2019"). Both signals live in the query
 * surface form, so a deterministic bilingual parser is enough to steer recall
 * without ever asking a model.
 *
 * Everything here is pure string work: no I/O, no clock dependence beyond the
 * optional `nowMs` used to reject implausible years.
 */

export interface TemporalIntent {
  /** Freshness / knowledge-update cue: prefer the newest matching item. */
  preferRecent: boolean;
  /** Historical / origin cue: prefer the oldest matching item. */
  preferOlder: boolean;
  /** Inclusive window start (epoch ms) when an explicit period was named. */
  targetStartMs?: number;
  targetEndMs?: number;
  /** Zero-based month when the query names a month without a year. */
  targetMonth?: number;
  /** Day-of-month (1-31) when the query names a day without a year. */
  targetDay?: number;
  /** Day-of-week (0 = Sunday) when the query names a weekday anchor. */
  targetWeekday?: number;
  /** True when *any* temporal cue was recognised. */
  hasCue: boolean;
}

const RECENT_CUES = [
  "current",
  "currently",
  "latest",
  "most recent",
  "recently",
  "lately",
  "now",
  "updated",
  "newest",
  "still",
  "as of today",
  "these days",
  "at the moment",
  "presently",
  "right now",
  "aktuell",
  "aktuelle",
  "aktuellen",
  "neueste",
  "neuesten",
  "derzeit",
  "derzeitige",
  "derzeitigen",
  "inzwischen",
];

const OLDER_CUES = [
  "first",
  "originally",
  "initially",
  "earlier",
  "before",
  "previously",
  "prior",
  "previous",
  "used to",
  "formerly",
  "original",
  "oldest",
  "ursprünglich",
  "urspruenglich",
  "früher",
  "frueher",
  "zuerst",
  "anfangs",
  "damals",
];

const MONTHS: Record<string, number> = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
  januar: 0, jänner: 0, jaenner: 0,
  februar: 1, feber: 1,
  märz: 2, maerz: 2,
  mai: 4,
  juni: 5,
  juli: 6,
  oktober: 10, okt: 10,
  dezember: 11, dez: 11,
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, sonntag: 0,
  monday: 1, mon: 1, montag: 1,
  tuesday: 2, tue: 2, tues: 2, dienstag: 2,
  wednesday: 3, wed: 3, mittwoch: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, donnerstag: 4,
  friday: 5, fri: 5, freitag: 5,
  saturday: 6, sat: 6, samstag: 6,
};

/** Earliest / latest year treated as a real temporal anchor. */
const MIN_YEAR = 1900;
const MAX_YEAR_AHEAD = 2;

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

function containsCue(haystack: string, cue: string): boolean {
  if (cue.includes(" ")) return haystack.includes(cue);
  return new RegExp(`(?:^|[^\\p{L}])${cue}(?:[^\\p{L}]|$)`, "u").test(haystack);
}

function yearWindow(year: number, maxYear: number): { start: number; end: number } | null {
  if (year < MIN_YEAR || year > maxYear) return null;
  return {
    start: Date.UTC(year, 0, 1, 0, 0, 0, 0),
    end: Date.UTC(year, 11, 31, 23, 59, 59, 999),
  };
}

function monthWindow(year: number, month: number, maxYear: number): { start: number; end: number } | null {
  if (year < MIN_YEAR || year > maxYear || month < 0 || month > 11) return null;
  return {
    start: Date.UTC(year, month, 1, 0, 0, 0, 0),
    // Day 0 of the next month is the last day of this month.
    end: Date.UTC(year, month + 1, 0, 23, 59, 59, 999),
  };
}

/** `month` is a zero-based month index (`0` = January). */
function dayWindow(year: number, month: number, day: number, maxYear: number): { start: number; end: number } | null {
  if (year < MIN_YEAR || year > maxYear || month < 0 || month > 11 || day < 1 || day > 31) return null;
  const parsed = new Date(Date.UTC(year, month, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    start: Date.UTC(year, month, day, 0, 0, 0, 0),
    end: Date.UTC(year, month, day, 23, 59, 59, 999),
  };
}

function monthNumber(name: string): number | undefined {
  return MONTHS[name.replace(/\./gu, "")];
}

/**
 * Parses freshness / historical intent and explicit calendar anchors (year,
 * month-year, day-month-year, bare month/day and weekday).
 *
 * Explicit periods win over vague "recent" wording: a question that names
 * "May 2023" wants that month, not the newest session in the haystack. When no
 * anchor is present the quarterly recency policy of `recall()` stays in charge.
 */
export function parseTemporalIntent(query: string, nowMs?: number): TemporalIntent {
  const raw = String(query ?? "").normalize("NFKC");
  const text = raw.toLowerCase();
  const now = nowMs ?? Date.now();
  const maxYear = new Date(now).getUTCFullYear() + MAX_YEAR_AHEAD;

  const preferRecent = RECENT_CUES.some((cue) => containsCue(text, cue));
  const preferOlder = OLDER_CUES.some((cue) => {
    if (cue === "first") {
      // "in the first three months" is a duration, not an ordering cue.
      return /\bfirst\b(?!\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|few|several|couple|half|month|week|year|day|quarter)\b)/u.test(
        text,
      );
    }
    return containsCue(text, cue);
  });

  let window: { start: number; end: number } | null = null;
  let targetMonth: number | undefined;
  let targetDay: number | undefined;
  let targetWeekday: number | undefined;

  // "2023/05/12" or "2023-05-12" (day precision).
  if (!window) {
    const isoDay = /\b(1[89]\d{2}|20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/u.exec(text);
    if (isoDay) {
      window = dayWindow(Number(isoDay[1]), Number(isoDay[2]) - 1, Number(isoDay[3]), maxYear);
    }
  }

  // "May 12, 2023" / "May 12 2023" / "May 12th, 2023".
  if (!window) {
    const monthDayYear = /\b([\p{L}äöü]+)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?(?:,)?\s+(1[89]\d{2}|20\d{2})\b/u.exec(text);
    if (monthDayYear) {
      const month = monthNumber(monthDayYear[1] as string);
      if (month !== undefined) {
        window = dayWindow(Number(monthDayYear[3]), month, Number(monthDayYear[2]), maxYear);
      }
    }
  }

  // "12 May 2023" / "12th May 2023".
  if (!window) {
    const dayMonthYear = /\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+([\p{L}äöü]+)\.?,?\s+(1[89]\d{2}|20\d{2})\b/u.exec(text);
    if (dayMonthYear) {
      const month = monthNumber(dayMonthYear[2] as string);
      if (month !== undefined) {
        window = dayWindow(Number(dayMonthYear[3]), month, Number(dayMonthYear[1]), maxYear);
      }
    }
  }

  // "May 2023" / "in May 2023" / "Mai 2023".
  if (!window) {
    const monthYear = /\b([\p{L}äöü]+)\.?\s+(1[89]\d{2}|20\d{2})\b/u.exec(text);
    if (monthYear) {
      const month = monthNumber(monthYear[1] as string);
      if (month !== undefined) {
        window = monthWindow(Number(monthYear[2]), month, maxYear);
      }
    }
  }

  // "2023-05" / "05/2023".
  if (!window) {
    const numericMonth = /\b(1[89]\d{2}|20\d{2})[-/](0?[1-9]|1[0-2])\b/u.exec(text);
    if (numericMonth) {
      window = monthWindow(
        Number(numericMonth[1]),
        Number(numericMonth[2]) - 1,
        maxYear,
      );
    }
  }

  // "May 12" / "March 15th" without a year: remember month/day.
  if (!window && targetMonth === undefined) {
    const monthDay = /\b([\p{L}äöü]+)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\b/u.exec(text);
    if (monthDay) {
      const month = monthNumber(monthDay[1] as string);
      if (month !== undefined) {
        targetMonth = month;
        targetDay = Number(monthDay[2]);
      }
    }
  }

  // Bare month after a temporal preposition ("in May", "during March").
  if (!window && targetMonth === undefined) {
    const bareMonth = /\b(?:in|on|during|since|from|of|im|am)\s+([\p{L}äöü]+)\b/u.exec(text);
    if (bareMonth) {
      const month = monthNumber(bareMonth[1] as string);
      if (month !== undefined) targetMonth = month;
    }
  }

  // "on Sunday" / "last Friday" — weekday anchor.
  if (!window && targetMonth === undefined) {
    const weekday = /\b(?:on|last|this|next|every)\s+([\p{L}]+)\b/u.exec(text);
    if (weekday) {
      const day = WEEKDAYS[(weekday[1] as string).replace(/\./gu, "")];
      if (day !== undefined) targetWeekday = day;
    }
  }

  // Bare four-digit year, preferring one that follows a temporal preposition.
  if (!window && targetMonth === undefined) {
    const years = [...text.matchAll(/\b(1[89]\d{2}|20\d{2})\b/gu)].map((match) => Number(match[1]));
    if (years.length > 0) {
      const anchored = /(?:\bin|\bin the year|during|since|as of|im jahr|seit|vor)\s+(1[89]\d{2}|20\d{2})\b/u.exec(
        text,
      );
      const chosen = anchored ? Number(anchored[1]) : (years[years.length - 1] as number);
      window = yearWindow(chosen, maxYear);
    }
  }

  const hasCue =
    preferRecent ||
    preferOlder ||
    window !== null ||
    targetMonth !== undefined ||
    targetWeekday !== undefined;
  return {
    preferRecent,
    preferOlder,
    ...(window ? { targetStartMs: window.start, targetEndMs: window.end } : {}),
    ...(targetMonth !== undefined ? { targetMonth } : {}),
    ...(targetDay !== undefined ? { targetDay } : {}),
    ...(targetWeekday !== undefined ? { targetWeekday } : {}),
    hasCue,
  };
}

/**
 * True when an epoch-ms date falls inside any explicit calendar anchor the
 * parser recognised (year/month/day range, recurring month/day, or weekday).
 */
export function temporalIntentMatchesDate(ms: number, intent: TemporalIntent): boolean {
  if (!Number.isFinite(ms)) return false;
  if (
    intent.targetStartMs !== undefined &&
    intent.targetEndMs !== undefined &&
    ms >= intent.targetStartMs &&
    ms <= intent.targetEndMs
  ) {
    return true;
  }
  const date = new Date(ms);
  if (intent.targetMonth !== undefined) {
    if (date.getUTCMonth() !== intent.targetMonth) return false;
    if (intent.targetDay !== undefined && date.getUTCDate() !== intent.targetDay) return false;
    return true;
  }
  if (intent.targetWeekday !== undefined) {
    return date.getUTCDay() === intent.targetWeekday;
  }
  return false;
}

/**
 * True when a query asks to aggregate, compare or order facts across several
 * sessions ("how many", "how much in total", "difference between", "older
 * than", "order ... earliest to latest"). Used to widen temporal/session
 * sibling coverage without touching ordinary single-fact lookups.
 */
export function isMultiSessionAggregationQuery(query: string): boolean {
  const text = String(query ?? "").toLowerCase();
  return /\b(?:how\s+many|how\s+much|how\s+long|total|sum|altogether|combined|both|difference|order\s+of|earliest|latest|older|younger|years?\s+(?:older|younger|apart)|first|before|after|between|across|all\s+(?:the|my|of)|each|currently|recent|recently|past)\b/u.test(
    text,
  );
}

/** Human-readable label for a month index, used for graph/UI summaries. */
export function monthName(month: number): string {
  return MONTH_NAMES[month] ?? "";
}

export interface RelativeTemporalWindow {
  /** Inclusive window start (UTC epoch ms). */
  startMs: number;
  /** Inclusive window end (UTC epoch ms). */
  endMs: number;
  /** Reference instant used to resolve the relative phrase. */
  referenceMs: number;
}

const RELATIVE_NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, few: 3, several: 3,
};

const RELATIVE_UNIT_DAYS: Readonly<Record<string, number>> = {
  day: 1, week: 7, month: 30, year: 365,
};

const RELATIVE_WEEKDAYS: Readonly<Record<string, number>> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

const DAY_MS_RELATIVE = 86_400_000;

function relativeCount(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw);
  return RELATIVE_NUMBER_WORDS[raw];
}

/**
 * Resolve a relative calendar phrase ("10 days ago", "past two months",
 * "last Saturday", "yesterday") to an inclusive UTC epoch-ms window against a
 * caller-supplied reference instant. Pure, deterministic, no clock read.
 */
export function resolveRelativeTemporalWindow(
  query: string,
  referenceMs: number,
): RelativeTemporalWindow | undefined {
  if (!Number.isFinite(referenceMs)) return undefined;
  const text = String(query ?? "").normalize("NFKC").toLowerCase();
  if (text.length === 0) return undefined;
  const reference = Math.trunc(referenceMs);
  const dayStart = Math.floor(reference / DAY_MS_RELATIVE) * DAY_MS_RELATIVE;
  const dayEnd = dayStart + DAY_MS_RELATIVE - 1;

  const pastOrLast = /\b(?:in|during|over)?\s*(?:the\s+)?(?:past|last)\s+([a-z]+|\d+)\s+(day|week|month|year)s?\b/u.exec(text);
  if (pastOrLast) {
    const count = relativeCount(pastOrLast[1] as string);
    const unitDays = RELATIVE_UNIT_DAYS[pastOrLast[2] as string];
    if (count !== undefined && count > 0 && unitDays !== undefined) {
      const startMs = dayEnd - count * unitDays * DAY_MS_RELATIVE + 1;
      return { startMs, endMs: dayEnd, referenceMs: reference };
    }
  }
  const singularPast = /\b(?:in|during|over)?\s*(?:the\s+)?(?:past|last)\s+(day|week|month|year)\b/u.exec(text);
  if (singularPast) {
    const unitDays = RELATIVE_UNIT_DAYS[singularPast[1] as string];
    if (unitDays !== undefined) {
      const startMs = dayEnd - unitDays * DAY_MS_RELATIVE + 1;
      return { startMs, endMs: dayEnd, referenceMs: reference };
    }
  }
  const ago = /\b([a-z]+|\d+)\s+(day|week|month|year)s?\s+ago\b/u.exec(text);
  if (ago) {
    const count = relativeCount(ago[1] as string);
    const unitDays = RELATIVE_UNIT_DAYS[ago[2] as string];
    if (count !== undefined && count > 0 && unitDays !== undefined) {
      const targetDay = dayStart - count * unitDays * DAY_MS_RELATIVE;
      const tolerance = unitDays >= 30 ? 3 * DAY_MS_RELATIVE : DAY_MS_RELATIVE;
      return {
        startMs: targetDay - tolerance,
        endMs: targetDay + DAY_MS_RELATIVE - 1 + tolerance,
        referenceMs: reference,
      };
    }
  }
  if (/\byesterday\b/u.test(text)) {
    return {
      startMs: dayStart - DAY_MS_RELATIVE,
      endMs: dayStart - 1,
      referenceMs: reference,
    };
  }
  if (/\btoday\b/u.test(text)) {
    return { startMs: dayStart, endMs: dayEnd, referenceMs: reference };
  }
  const weekday = /\b(?:on|last)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/u.exec(text);
  if (weekday) {
    const targetDayOfWeek = RELATIVE_WEEKDAYS[weekday[1] as string];
    if (targetDayOfWeek !== undefined) {
      const referenceDay = new Date(dayStart).getUTCDay();
      const delta = (referenceDay - targetDayOfWeek + 7) % 7;
      const targetStart = dayStart - delta * DAY_MS_RELATIVE;
      return {
        startMs: targetStart,
        endMs: targetStart + DAY_MS_RELATIVE - 1,
        referenceMs: reference,
      };
    }
  }
  return undefined;
}
