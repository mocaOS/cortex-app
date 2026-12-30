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
  januar: 0, "jänner": 0, jaenner: 0,
  februar: 1, feber: 1,
  "märz": 2, maerz: 2,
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

const RELATIVE_TIME_ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function relativeZoneFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
  const cached = RELATIVE_TIME_ZONE_FORMATTERS.get(timeZone);
  if (cached !== undefined) return cached;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    RELATIVE_TIME_ZONE_FORMATTERS.set(timeZone, formatter);
    return formatter;
  } catch {
    return undefined;
  }
}

interface LocalCalendarParts {
  year: number;
  monthIndex: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function localCalendarParts(timeZone: string, instant: number): LocalCalendarParts {
  const formatter = relativeZoneFormatter(timeZone) ?? relativeZoneFormatter("UTC");
  const parts = formatter!.formatToParts(new Date(instant));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return {
    year,
    monthIndex: month - 1,
    day,
    hour,
    minute,
    second,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** Local wall-clock time at `instant` expressed as UTC offset milliseconds. */
function localOffsetAt(timeZone: string, instant: number): number {
  const parts = localCalendarParts(timeZone, instant);
  const wallAsUtc = Date.UTC(
    parts.year,
    parts.monthIndex,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const millis = ((instant % 1000) + 1000) % 1000;
  return wallAsUtc + millis - instant;
}

// ---------------------------------------------------------------------------
// Civil wall-clock resolution (folds, gaps, non-hour offsets)
// ---------------------------------------------------------------------------

export interface CivilWallTime {
  year: number;
  monthIndex: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

export interface CivilTimeCandidate {
  instantMs: number;
  offsetMinutes: number;
  offset: string;
}

export interface LocalCivilTimeClarification {
  code: "ambiguous_local_time" | "nonexistent_local_time";
  wall: CivilWallTime;
  local: string;
  timeZone: string;
  candidates: CivilTimeCandidate[];
  candidateOffsets: string[];
  explicitOffset?: string;
}

export type LocalCivilTimeResolution =
  | {
      ok: true;
      status: "resolved";
      timeZone: string;
      wall: CivilWallTime;
      instantMs: number;
      offsetMinutes: number;
      offset: string;
      selectedBy: "unique" | "explicit_offset";
    }
  | {
      ok: false;
      status: "ambiguous_local_time";
      code: "ambiguous_local_time";
      timeZone: string;
      wall: CivilWallTime;
      candidates: [CivilTimeCandidate, CivilTimeCandidate];
      clarificationNeeded: LocalCivilTimeClarification;
    }
  | {
      ok: false;
      status: "nonexistent_local_time";
      code: "nonexistent_local_time";
      timeZone: string;
      wall: CivilWallTime;
      candidates: CivilTimeCandidate[];
      explicitOffsetMinutes?: number;
      explicitOffset?: string;
      clarificationNeeded: LocalCivilTimeClarification;
    };

/** Parse an explicit UTC offset string into signed minutes. */
export function parseUtcOffsetMinutes(value: string): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (/^[Zz]$/.test(text)) return 0;
  const match = /^([+-])(\d{1,2})(?::?(\d{2}))?(?::?(\d{2}))?$/.exec(text);
  if (!match) return undefined;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? "0");
  const seconds = Number(match[4] ?? "0");
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || !Number.isInteger(seconds)) {
    return undefined;
  }
  if (minutes > 59 || seconds > 59) return undefined;
  const totalMinutes = hours * 60 + minutes + seconds / 60;
  if (!Number.isFinite(totalMinutes) || totalMinutes > 18 * 60) return undefined;
  return sign * totalMinutes;
}

/** Format signed offset seconds as +HH:MM (or +HH:MM:SS when seconds != 0). */
export function formatUtcOffset(offsetSeconds: number): string {
  const sign = offsetSeconds < 0 ? "-" : "+";
  const absolute = Math.abs(Math.trunc(offsetSeconds));
  const hours = Math.floor(absolute / 3600);
  const minutes = Math.floor((absolute % 3600) / 60);
  const seconds = absolute % 60;
  const base = `${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  return seconds === 0 ? base : `${base}:${String(seconds).padStart(2, "0")}`;
}

function civilWallAsUtcMs(wall: CivilWallTime): number {
  return Date.UTC(
    wall.year,
    wall.monthIndex,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
    wall.millisecond,
  );
}

function formatCivilWall(wall: CivilWallTime): string {
  const date = `${String(wall.year).padStart(4, "0")}-${String(wall.monthIndex + 1).padStart(2, "0")}-${String(wall.day).padStart(2, "0")}`;
  const time = `${String(wall.hour).padStart(2, "0")}:${String(wall.minute).padStart(2, "0")}:${String(wall.second).padStart(2, "0")}`;
  return wall.millisecond === 0 ? `${date}T${time}` : `${date}T${time}.${String(wall.millisecond).padStart(3, "0")}`;
}

/** Parse an ISO local wall time, rejecting rollover and malformed fields. */
export function parseCivilWallTime(
  text: string,
): { wall: CivilWallTime; explicitOffsetMinutes?: number } | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?(?::?\d{2})?)?$/.exec(
    text.trim(),
  );
  if (!match) return undefined;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const millisecond = Number((match[7] ?? "0").padEnd(3, "0"));
  if (
    !Number.isInteger(year) || year < 1 || year > 9999 ||
    !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11 ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59 ||
    !Number.isInteger(second) || second < 0 || second > 59 ||
    !Number.isInteger(millisecond) || millisecond < 0 || millisecond > 999
  ) {
    return undefined;
  }
  const check = new Date(Date.UTC(year, monthIndex, day, hour, minute, second, millisecond));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIndex ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== millisecond
  ) {
    return undefined;
  }
  let explicitOffsetMinutes: number | undefined;
  if (match[8] !== undefined) {
    const parsed = parseUtcOffsetMinutes(match[8]);
    if (parsed === undefined) return undefined;
    explicitOffsetMinutes = parsed;
  }
  const wall: CivilWallTime = { year, monthIndex, day, hour, minute, second, millisecond };
  return explicitOffsetMinutes === undefined
    ? { wall }
    : { wall, explicitOffsetMinutes };
}

function sameCivilWall(
  timeZone: string,
  instant: number,
  wall: CivilWallTime,
): boolean {
  const parts = localCalendarParts(timeZone, instant);
  if (
    parts.year !== wall.year ||
    parts.monthIndex !== wall.monthIndex ||
    parts.day !== wall.day ||
    parts.hour !== wall.hour ||
    parts.minute !== wall.minute ||
    parts.second !== wall.second
  ) {
    return false;
  }
  return ((instant % 1000) + 1000) % 1000 === wall.millisecond;
}

/**
 * Resolve a local civil wall-clock tuple in an IANA time zone by enumerating
 * candidate offsets and accepting only round-trip-verified instants. Fall-back
 * folds are ambiguous unless an explicit offset selects one occurrence;
 * spring-forward gaps are typed nonexistent instead of guessed.
 */
export function resolveLocalCivilTime(
  wallOrText: CivilWallTime | string,
  timeZone: string,
  explicitOffsetMinutes?: number,
): LocalCivilTimeResolution {
  if (relativeZoneFormatter(timeZone) === undefined) {
    throw new RangeError(`Invalid timeZone: ${timeZone}`);
  }
  let wall: CivilWallTime;
  let embeddedOffset: number | undefined;
  if (typeof wallOrText === "string") {
    const parsed = parseCivilWallTime(wallOrText);
    if (parsed === undefined) throw new RangeError("localTime must be an ISO local wall time");
    wall = parsed.wall;
    embeddedOffset = parsed.explicitOffsetMinutes;
  } else {
    wall = { ...wallOrText };
  }
  if (explicitOffsetMinutes !== undefined) {
    if (!Number.isFinite(explicitOffsetMinutes) || !Number.isInteger(explicitOffsetMinutes)) {
      throw new RangeError("explicitOffsetMinutes must be a finite integer");
    }
  }
  if (
    embeddedOffset !== undefined &&
    explicitOffsetMinutes !== undefined &&
    embeddedOffset !== explicitOffsetMinutes
  ) {
    throw new RangeError("conflicting explicit UTC offsets");
  }
  const explicit = explicitOffsetMinutes ?? embeddedOffset;
  const wallAsUtc = civilWallAsUtcMs(wall);
  const offsets = new Set<number>();
  const HOUR_MS = 3_600_000;
  for (const deltaHours of [-48, -24, -6, 0, 6, 24, 48]) {
    offsets.add(localOffsetAt(timeZone, wallAsUtc + deltaHours * HOUR_MS));
  }
  for (let pass = 0; pass < 2; pass += 1) {
    for (const offset of [...offsets]) {
      const candidate = wallAsUtc - offset;
      offsets.add(localOffsetAt(timeZone, candidate));
    }
  }
  const candidates: CivilTimeCandidate[] = [];
  const seenInstants = new Set<number>();
  for (const offset of offsets) {
    const instantMs = wallAsUtc - offset;
    if (!(instantMs >= -8_640_000_000_000_000 && instantMs <= 8_640_000_000_000_000)) continue;
    if (seenInstants.has(instantMs)) continue;
    if (!sameCivilWall(timeZone, instantMs, wall)) continue;
    const actualOffsetMs = localOffsetAt(timeZone, instantMs);
    if (actualOffsetMs !== offset) continue;
    seenInstants.add(instantMs);
    candidates.push({
      instantMs,
      offsetMinutes: actualOffsetMs / 60_000,
      offset: formatUtcOffset(actualOffsetMs / 1000),
    });
  }
  candidates.sort((a, b) => a.instantMs - b.instantMs);
  const canonicalLocal = formatCivilWall(wall);
  const candidateOffsets = candidates.map((candidate) => candidate.offset);

  if (explicit !== undefined) {
    const match = candidates.find(
      (candidate) => candidate.offsetMinutes * 60 === explicit * 60,
    );
    if (match !== undefined) {
      return {
        ok: true,
        status: "resolved",
        timeZone,
        wall,
        instantMs: match.instantMs,
        offsetMinutes: match.offsetMinutes,
        offset: match.offset,
        selectedBy: "explicit_offset",
      };
    }
    const clarification: LocalCivilTimeClarification = {
      code: "nonexistent_local_time",
      wall,
      local: canonicalLocal,
      timeZone,
      candidates,
      candidateOffsets,
      explicitOffset: formatUtcOffset(explicit * 60),
    };
    return {
      ok: false,
      status: "nonexistent_local_time",
      code: "nonexistent_local_time",
      timeZone,
      wall,
      candidates,
      explicitOffsetMinutes: explicit,
      explicitOffset: formatUtcOffset(explicit * 60),
      clarificationNeeded: clarification,
    };
  }

  if (candidates.length === 1) {
    const only = candidates[0]!;
    return {
      ok: true,
      status: "resolved",
      timeZone,
      wall,
      instantMs: only.instantMs,
      offsetMinutes: only.offsetMinutes,
      offset: only.offset,
      selectedBy: "unique",
    };
  }
  if (candidates.length >= 2) {
    const pair: [CivilTimeCandidate, CivilTimeCandidate] = [candidates[0]!, candidates[1]!];
    const clarification: LocalCivilTimeClarification = {
      code: "ambiguous_local_time",
      wall,
      local: canonicalLocal,
      timeZone,
      candidates: pair,
      candidateOffsets: pair.map((candidate) => candidate.offset),
    };
    return {
      ok: false,
      status: "ambiguous_local_time",
      code: "ambiguous_local_time",
      timeZone,
      wall,
      candidates: pair,
      clarificationNeeded: clarification,
    };
  }
  const clarification: LocalCivilTimeClarification = {
    code: "nonexistent_local_time",
    wall,
    local: canonicalLocal,
    timeZone,
    candidates: [],
    candidateOffsets: [],
  };
  return {
    ok: false,
    status: "nonexistent_local_time",
    code: "nonexistent_local_time",
    timeZone,
    wall,
    candidates: [],
    clarificationNeeded: clarification,
  };
}

// ---------------------------------------------------------------------------
// Calendar-day boundaries (real local dates, including skipped midnights)
// ---------------------------------------------------------------------------

/** Thrown when a local calendar date does not exist in a zone (skipped day). */
export class AbsentLocalDateError extends RangeError {
  readonly date: string;
  readonly timeZone: string;
  constructor(date: string, timeZone: string) {
    super(
      `Local calendar date ${date} does not exist in time zone ${timeZone} (absent date; skipped by a calendar transition)`,
    );
    this.name = "AbsentLocalDateError";
    this.date = date;
    this.timeZone = timeZone;
  }
}

const LOCAL_DAY_SEARCH_RADIUS_MS = 3 * DAY_MS_RELATIVE;

function localDateKey(timeZone: string, instant: number): number {
  const parts = localCalendarParts(timeZone, instant);
  return Date.UTC(parts.year, parts.monthIndex, parts.day);
}

function formatCivilDateKey(key: number): string {
  const date = new Date(key);
  return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

/** First real UTC instant whose local civil date equals (year, monthIndex, day). */
function firstInstantOfLocalDate(
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
): number | undefined {
  const normalized = new Date(Date.UTC(year, monthIndex, day));
  const y = normalized.getUTCFullYear();
  const m = normalized.getUTCMonth();
  const d = normalized.getUTCDate();
  const targetKey = Date.UTC(y, m, d);
  if (timeZone === "UTC") return targetKey;
  let lo = targetKey - LOCAL_DAY_SEARCH_RADIUS_MS;
  let hi = targetKey + LOCAL_DAY_SEARCH_RADIUS_MS;
  while (localDateKey(timeZone, lo) >= targetKey) lo -= LOCAL_DAY_SEARCH_RADIUS_MS;
  while (localDateKey(timeZone, hi) < targetKey) hi += LOCAL_DAY_SEARCH_RADIUS_MS;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localDateKey(timeZone, mid) >= targetKey) hi = mid;
    else lo = mid;
  }
  const parts = localCalendarParts(timeZone, hi);
  if (parts.year !== y || parts.monthIndex !== m || parts.day !== d) return undefined;
  const before = localCalendarParts(timeZone, hi - 1);
  if (Date.UTC(before.year, before.monthIndex, before.day) >= targetKey) return undefined;
  return hi;
}

/** Inclusive epoch-ms bounds of local civil date D. */
function localDayBoundsUtc(
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
): { startMs: number; endMs: number } {
  const normalizedKey = Date.UTC(year, monthIndex, day);
  const startMs = firstInstantOfLocalDate(timeZone, year, monthIndex, day);
  if (startMs === undefined) {
    throw new AbsentLocalDateError(formatCivilDateKey(normalizedKey), timeZone);
  }
  if (timeZone === "UTC") {
    return { startMs, endMs: startMs + DAY_MS_RELATIVE - 1 };
  }
  let lo = startMs;
  let hi = startMs + LOCAL_DAY_SEARCH_RADIUS_MS;
  while (localDateKey(timeZone, hi) <= normalizedKey) hi += LOCAL_DAY_SEARCH_RADIUS_MS;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localDateKey(timeZone, mid) > normalizedKey) hi = mid;
    else lo = mid;
  }
  return { startMs, endMs: hi - 1 };
}

/**
 * Resolve one local calendar date to its first real UTC instant and inclusive
 * end boundary. Throws {@link AbsentLocalDateError} for absent dates.
 */
export function resolveLocalCalendarDay(
  year: number,
  monthIndex: number,
  day: number,
  timeZone: string,
): { startMs: number; endMs: number } {
  const normalized = new Date(Date.UTC(year, monthIndex, day));
  return localDayBoundsUtc(
    timeZone,
    normalized.getUTCFullYear(),
    normalized.getUTCMonth(),
    normalized.getUTCDate(),
  );
}

export { firstInstantOfLocalDate };

/**
 * Resolve a relative calendar phrase ("10 days ago", "past two months",
 * "last Saturday", "yesterday", "today") to an inclusive epoch-ms window
 * against a caller-supplied reference instant in the requested IANA time zone
 * (`UTC` by default). Calendar boundaries are computed in that time zone;
 * pure and deterministic, no clock read.
 */
export function resolveRelativeTemporalWindow(
  query: string,
  referenceMs: number,
  timeZone = "UTC",
): RelativeTemporalWindow | undefined {
  if (!Number.isFinite(referenceMs)) return undefined;
  const text = String(query ?? "").normalize("NFKC").toLowerCase();
  if (text.length === 0) return undefined;
  const reference = Math.trunc(referenceMs);
  const zone =
    typeof timeZone === "string" && timeZone.length > 0 && relativeZoneFormatter(timeZone) !== undefined
      ? timeZone
      : "UTC";
  const parts = localCalendarParts(zone, reference);
  const boundsCache = new Map<number, { startMs: number; endMs: number }>();
  const dayBounds = (offsetDays: number): { startMs: number; endMs: number } => {
    const key = Date.UTC(parts.year, parts.monthIndex, parts.day + offsetDays);
    const cached = boundsCache.get(key);
    if (cached !== undefined) return cached;
    const resolved = localDayBoundsUtc(zone, parts.year, parts.monthIndex, parts.day + offsetDays);
    boundsCache.set(key, resolved);
    return resolved;
  };

  const pastOrLast = /\b(?:in|during|over)?\s*(?:the\s+)?(?:past|last)\s+([a-z]+|\d+)\s+(day|week|month|year)s?\b/u.exec(text);
  if (pastOrLast) {
    const count = relativeCount(pastOrLast[1] as string);
    const unitDays = RELATIVE_UNIT_DAYS[pastOrLast[2] as string];
    if (count !== undefined && count > 0 && unitDays !== undefined) {
      return {
        startMs: dayBounds(-(count * unitDays - 1)).startMs,
        endMs: dayBounds(0).endMs,
        referenceMs: reference,
      };
    }
  }
  const singularPast = /\b(?:in|during|over)?\s*(?:the\s+)?(?:past|last)\s+(day|week|month|year)\b/u.exec(text);
  if (singularPast) {
    const unitDays = RELATIVE_UNIT_DAYS[singularPast[1] as string];
    if (unitDays !== undefined) {
      return {
        startMs: dayBounds(-(unitDays - 1)).startMs,
        endMs: dayBounds(0).endMs,
        referenceMs: reference,
      };
    }
  }
  const ago = /\b([a-z]+|\d+)\s+(day|week|month|year)s?\s+ago\b/u.exec(text);
  if (ago) {
    const count = relativeCount(ago[1] as string);
    const unitDays = RELATIVE_UNIT_DAYS[ago[2] as string];
    if (count !== undefined && count > 0 && unitDays !== undefined) {
      const targetBounds = dayBounds(-count * unitDays);
      const tolerance = unitDays >= 30 ? 3 * DAY_MS_RELATIVE : DAY_MS_RELATIVE;
      return {
        startMs: targetBounds.startMs - tolerance,
        endMs: targetBounds.endMs + tolerance,
        referenceMs: reference,
      };
    }
  }
  if (/\byesterday\b/u.test(text)) {
    const yesterday = dayBounds(-1);
    return {
      startMs: yesterday.startMs,
      endMs: yesterday.endMs,
      referenceMs: reference,
    };
  }
  if (/\btoday\b/u.test(text)) {
    const today = dayBounds(0);
    return { startMs: today.startMs, endMs: today.endMs, referenceMs: reference };
  }
  const weekday = /\b(?:on|last)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/u.exec(text);
  if (weekday) {
    const targetDayOfWeek = RELATIVE_WEEKDAYS[weekday[1] as string];
    if (targetDayOfWeek !== undefined) {
      const delta = (parts.weekday - targetDayOfWeek + 7) % 7;
      const targetBounds = dayBounds(-delta);
      return {
        startMs: targetBounds.startMs,
        endMs: targetBounds.endMs,
        referenceMs: reference,
      };
    }
  }
  return undefined;
}
