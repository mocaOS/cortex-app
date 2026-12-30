import { describe, expect, test } from "bun:test";

import { resolveRelativeTemporalWindow } from "../src/index.ts";
import { occursInInterval } from "../src/request-time.ts";

const HOUR = 3_600_000;

interface CalendarDayCase {
  name: string;
  zone: string;
  localDate: [number, number, number];
  nextLocalDate: [number, number, number];
  expectedStartMs: number;
  expectedEndExclusiveMs: number;
  expectedHours: number;
  referenceMs: number;
  firstLocalHour: number;
}

const CASES: CalendarDayCase[] = [
  {
    name: "America/Havana spring-forward skips local midnight (23h)",
    zone: "America/Havana",
    localDate: [2024, 3, 10],
    nextLocalDate: [2024, 3, 11],
    // 2024-03-10 01:00 CDT (-04:00); local midnight did not exist.
    expectedStartMs: Date.UTC(2024, 2, 10, 5, 0, 0, 0),
    // 2024-03-11 00:00 CDT (-04:00) is the next day's first real instant.
    expectedEndExclusiveMs: Date.UTC(2024, 2, 11, 4, 0, 0, 0),
    expectedHours: 23,
    referenceMs: Date.UTC(2024, 2, 10, 15, 0, 0, 0),
    firstLocalHour: 1,
  },
  {
    name: "America/New_York spring-forward (23h)",
    zone: "America/New_York",
    localDate: [2024, 3, 10],
    nextLocalDate: [2024, 3, 11],
    expectedStartMs: Date.UTC(2024, 2, 10, 5, 0, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2024, 2, 11, 4, 0, 0, 0),
    expectedHours: 23,
    referenceMs: Date.UTC(2024, 2, 10, 15, 0, 0, 0),
    firstLocalHour: 0,
  },
  {
    name: "America/New_York fall-back (25h)",
    zone: "America/New_York",
    localDate: [2024, 11, 3],
    nextLocalDate: [2024, 11, 4],
    expectedStartMs: Date.UTC(2024, 10, 3, 4, 0, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2024, 10, 4, 5, 0, 0, 0),
    expectedHours: 25,
    referenceMs: Date.UTC(2024, 10, 3, 15, 0, 0, 0),
    firstLocalHour: 0,
  },
  {
    name: "Australia/Lord_Howe spring-forward by 30 minutes (23.5h)",
    zone: "Australia/Lord_Howe",
    localDate: [2024, 10, 6],
    nextLocalDate: [2024, 10, 7],
    expectedStartMs: Date.UTC(2024, 9, 5, 13, 30, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2024, 9, 6, 13, 0, 0, 0),
    expectedHours: 23.5,
    referenceMs: Date.UTC(2024, 9, 6, 0, 0, 0, 0),
    firstLocalHour: 0,
  },
  {
    name: "Australia/Lord_Howe fall-back by 30 minutes (24.5h)",
    zone: "Australia/Lord_Howe",
    localDate: [2024, 4, 7],
    nextLocalDate: [2024, 4, 8],
    expectedStartMs: Date.UTC(2024, 3, 6, 13, 0, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2024, 3, 7, 13, 30, 0, 0),
    expectedHours: 24.5,
    referenceMs: Date.UTC(2024, 3, 7, 0, 0, 0, 0),
    firstLocalHour: 0,
  },
  {
    name: "America/Sao_Paulo skips local midnight in 2018 (23h)",
    zone: "America/Sao_Paulo",
    localDate: [2018, 11, 4],
    nextLocalDate: [2018, 11, 5],
    // 2018-11-04 01:00 BRST (-02:00); local midnight jumped to 01:00.
    expectedStartMs: Date.UTC(2018, 10, 4, 3, 0, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2018, 10, 5, 2, 0, 0, 0),
    expectedHours: 23,
    referenceMs: Date.UTC(2018, 10, 4, 12, 0, 0, 0),
    firstLocalHour: 1,
  },
  {
    name: "UTC 24h control",
    zone: "UTC",
    localDate: [2024, 3, 10],
    nextLocalDate: [2024, 3, 11],
    expectedStartMs: Date.UTC(2024, 2, 10, 0, 0, 0, 0),
    expectedEndExclusiveMs: Date.UTC(2024, 2, 11, 0, 0, 0, 0),
    expectedHours: 24,
    referenceMs: Date.UTC(2024, 2, 10, 12, 0, 0, 0),
    firstLocalHour: 0,
  },
];

function localCalendarParts(timeZone: string, instant: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year as number,
    month: parts.month as number,
    day: parts.day as number,
    hour: parts.hour as number,
    minute: parts.minute as number,
    second: parts.second as number,
  };
}

function resolveDay(query: string, referenceMs: number, timeZone: string) {
  const window = resolveRelativeTemporalWindow(query, referenceMs, timeZone);
  if (!window) throw new Error(`expected ${timeZone} ${query} to resolve for ${referenceMs}`);
  return window;
}

describe("w104 p104-22 calendar day half-open boundaries positive control", () => {
  test("each calendar day starts at its first real instant and ends before the next local day", () => {
    for (const calendarCase of CASES) {
      const window = resolveDay("report today", calendarCase.referenceMs, calendarCase.zone);
      // resolveRelativeTemporalWindow documents an inclusive endMs; add 1ms to
      // obtain the half-open [start, end) calendar-day boundary under test.
      const endExclusiveMs = window.endMs + 1;

      expect(window.referenceMs).toBe(calendarCase.referenceMs);
      expect(window.startMs).toBe(calendarCase.expectedStartMs);
      expect(window.endMs).toBe(calendarCase.expectedEndExclusiveMs - 1);
      expect(endExclusiveMs).toBe(calendarCase.expectedEndExclusiveMs);
      expect(endExclusiveMs - window.startMs).toBe(calendarCase.expectedHours * HOUR);

      // The [start, end) interval includes its start and excludes its end.
      const daySpan = { start: window.startMs, end: endExclusiveMs };
      expect(occursInInterval(window.startMs - 1, daySpan)).toBe(false);
      expect(occursInInterval(window.startMs, daySpan)).toBe(true);
      expect(occursInInterval(endExclusiveMs - 1, daySpan)).toBe(true);
      expect(occursInInterval(endExclusiveMs, daySpan)).toBe(false);

      // Independent wall-clock round trip: start is the first real instant of
      // the requested local date, and one millisecond earlier is the previous
      // local date.
      const [year, month, day] = calendarCase.localDate;
      const startLocal = localCalendarParts(calendarCase.zone, window.startMs);
      expect([startLocal.year, startLocal.month, startLocal.day]).toEqual([year, month, day]);
      expect(startLocal.hour).toBe(calendarCase.firstLocalHour);
      expect(startLocal.minute).toBe(0);
      expect(startLocal.second).toBe(0);

      const beforeStart = localCalendarParts(calendarCase.zone, window.startMs - 1);
      const previousLocalDate = new Date(Date.UTC(year, month - 1, day - 1));
      expect([
        beforeStart.year,
        beforeStart.month,
        beforeStart.day,
      ]).toEqual([
        previousLocalDate.getUTCFullYear(),
        previousLocalDate.getUTCMonth() + 1,
        previousLocalDate.getUTCDate(),
      ]);
      expect(beforeStart.hour).toBe(23);
      expect(beforeStart.minute).toBe(59);
      expect(beforeStart.second).toBe(59);

      const [nextYear, nextMonth, nextDay] = calendarCase.nextLocalDate;
      const nextLocal = localCalendarParts(calendarCase.zone, endExclusiveMs);
      expect([nextLocal.year, nextLocal.month, nextLocal.day]).toEqual([
        nextYear,
        nextMonth,
        nextDay,
      ]);
      expect([nextLocal.hour, nextLocal.minute, nextLocal.second]).toEqual([0, 0, 0]);
    }
  });

  test("Havana 2024-03-10 excludes 2024-03-09 23:00 CST (2024-03-10T04:00:00Z)", () => {
    const reference = Date.UTC(2024, 2, 10, 15, 0, 0, 0);
    const day = resolveDay("today", reference, "America/Havana");
    const endExclusiveMs = day.endMs + 1;
    expect(day.startMs).toBe(Date.UTC(2024, 2, 10, 5, 0, 0, 0));
    expect(endExclusiveMs).toBe(Date.UTC(2024, 2, 11, 4, 0, 0, 0));
    expect(day.startMs).not.toBe(Date.UTC(2024, 2, 10, 4, 0, 0, 0));

    const priorEvening = Date.UTC(2024, 2, 10, 4, 0, 0, 0);
    expect(occursInInterval(priorEvening, { start: day.startMs, end: endExclusiveMs })).toBe(
      false,
    );
    expect(
      occursInInterval(Date.UTC(2024, 2, 10, 4, 59, 59, 999), {
        start: day.startMs,
        end: endExclusiveMs,
      }),
    ).toBe(false);
    expect(occursInInterval(day.startMs, { start: day.startMs, end: endExclusiveMs })).toBe(true);

    // The same instant belongs to the previous local calendar day.
    const yesterday = resolveDay("yesterday", reference, "America/Havana");
    const yesterdayEndExclusiveMs = yesterday.endMs + 1;
    expect(yesterday.startMs).toBe(Date.UTC(2024, 2, 9, 5, 0, 0, 0));
    expect(yesterdayEndExclusiveMs).toBe(Date.UTC(2024, 2, 10, 5, 0, 0, 0));
    expect(yesterdayEndExclusiveMs - yesterday.startMs).toBe(24 * HOUR);
    expect(
      occursInInterval(priorEvening, {
        start: yesterday.startMs,
        end: yesterdayEndExclusiveMs,
      }),
    ).toBe(true);

    // One minute before 05:00Z is still 2024-03-09 23:59 local; at 05:00Z it is
    // already 2024-03-10 01:00 local.
    const beforeMidnight = resolveDay("today", Date.UTC(2024, 2, 10, 4, 59, 0, 0), "America/Havana");
    expect(beforeMidnight.startMs).toBe(Date.UTC(2024, 2, 9, 5, 0, 0, 0));
    expect(beforeMidnight.endMs + 1).toBe(Date.UTC(2024, 2, 10, 5, 0, 0, 0));
    const atFirstInstant = resolveDay("today", Date.UTC(2024, 2, 10, 5, 0, 0, 0), "America/Havana");
    expect(atFirstInstant.startMs).toBe(Date.UTC(2024, 2, 10, 5, 0, 0, 0));
    expect(atFirstInstant.endMs + 1).toBe(Date.UTC(2024, 2, 11, 4, 0, 0, 0));
  });

  test("Sao Paulo 2018-11-04 skipped midnight excludes 2018-11-03 23:00 BRT", () => {
    const reference = Date.UTC(2018, 10, 4, 12, 0, 0, 0);
    const day = resolveDay("today", reference, "America/Sao_Paulo");
    const endExclusiveMs = day.endMs + 1;
    expect(day.startMs).toBe(Date.UTC(2018, 10, 4, 3, 0, 0, 0));
    expect(endExclusiveMs).toBe(Date.UTC(2018, 10, 5, 2, 0, 0, 0));
    expect(endExclusiveMs - day.startMs).toBe(23 * HOUR);

    // 2018-11-04T02:00Z was 2018-11-03 23:00 BRT, not local midnight.
    const priorEvening = Date.UTC(2018, 10, 4, 2, 0, 0, 0);
    expect(occursInInterval(priorEvening, { start: day.startMs, end: endExclusiveMs })).toBe(
      false,
    );
    expect(
      occursInInterval(Date.UTC(2018, 10, 4, 2, 59, 59, 999), {
        start: day.startMs,
        end: endExclusiveMs,
      }),
    ).toBe(false);
    expect(occursInInterval(day.startMs, { start: day.startMs, end: endExclusiveMs })).toBe(true);

    // 02:30Z is 23:30 local on 2018-11-03, so "today" is still the previous date.
    const beforeMidnight = resolveDay("today", Date.UTC(2018, 10, 4, 2, 30, 0, 0), "America/Sao_Paulo");
    expect(beforeMidnight.startMs).toBe(Date.UTC(2018, 10, 3, 3, 0, 0, 0));
    expect(beforeMidnight.endMs + 1).toBe(Date.UTC(2018, 10, 4, 3, 0, 0, 0));
  });
});
