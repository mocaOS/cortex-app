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
  /** Inclusive window end (epoch ms) when an explicit period was named. */
  targetEndMs?: number;
  /** True when *any* temporal cue was recognised. */
  hasCue: boolean;
}

const RECENT_CUES = [
  "current",
  "currently",
  "latest",
  "most recent",
  "recently",
  "now",
  "updated",
  "newest",
  "still",
  "as of today",
  "these days",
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
  "used to",
  "formerly",
  "original",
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

/**
 * Parses freshness / historical intent and explicit year or month-year anchors.
 *
 * Explicit periods win over vague "recent" wording: a question that names
 * "May 2023" wants that month, not the newest session in the haystack. When no
 * anchor is present the quarterly recency policy of `recall()` stays in charge.
 */
export function parseTemporalIntent(query: string, nowMs?: number): TemporalIntent {
  const text = String(query ?? "").normalize("NFKC").toLowerCase();
  const now = nowMs ?? Date.now();
  const maxYear = new Date(now).getUTCFullYear() + MAX_YEAR_AHEAD;

  const preferRecent = RECENT_CUES.some((cue) => containsCue(text, cue));
  const preferOlder = OLDER_CUES.some((cue) => containsCue(text, cue));

  let window: { start: number; end: number } | null = null;

  // "May 2023" / "in May 2023" / "Mai 2023".
  const monthYear = /\b([\p{L}äöü]+)\.?\s+(1[89]\d{2}|20\d{2})\b/u.exec(text);
  if (monthYear) {
    const month = MONTHS[(monthYear[1] as string).replace(/\./gu, "")];
    if (month !== undefined) {
      window = monthWindow(Number(monthYear[2]), month, maxYear);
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

  // Bare four-digit year, preferring one that follows a temporal preposition.
  if (!window) {
    const years = [...text.matchAll(/\b(1[89]\d{2}|20\d{2})\b/gu)].map((match) => Number(match[1]));
    if (years.length > 0) {
      const anchored = /(?:\bin|\bin the year|during|since|as of|im jahr|seit|vor)\s+(1[89]\d{2}|20\d{2})\b/u.exec(
        text,
      );
      const chosen = anchored ? Number(anchored[1]) : (years[years.length - 1] as number);
      window = yearWindow(chosen, maxYear);
    }
  }

  const hasCue = preferRecent || preferOlder || window !== null;
  return {
    preferRecent,
    preferOlder,
    ...(window ? { targetStartMs: window.start, targetEndMs: window.end } : {}),
    hasCue,
  };
}

/** Human-readable label for a month index, used for graph/UI summaries. */
export function monthName(month: number): string {
  return MONTH_NAMES[month] ?? "";
}
