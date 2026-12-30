/**
 * Wave 104 p104-30 negative controls — calendar days vs durations and absent dates.
 *
 * 1. America/Havana has no 2024-03-10 00:00 wall time: midnight springs forward
 *    to 01:00 CDT (05:00Z). The 04:30Z event is still 2024-03-09 23:30 CST
 *    (the prior evening) and MUST NOT match "today" on 2024-03-10.
 * 2. A calendar date skipped entirely by a zone (Pacific/Apia 2011-12-30 and
 *    Pacific/Kwajalein's skipped local day at the Aug 1993 dateline jump) MUST
 *    return an explicit absent-date clarification/error, never a window for a
 *    neighboring date. Note: in the current IANA tzdb the Kwajalein transition
 *    at 1993-08-21T12:00Z jumps from Aug 20 23:59:59 -12 to Aug 22 00:00 +12,
 *    so the absent local calendar date is 1993-08-21 (the brief's 1993-08-20
 *    label is the UTC date of the transition window). 1993-08-20 is a valid
 *    matched control and 1993-08-22 resumes normally.
 * 3. Unknown/non-finite event timestamps are excluded from the half-open
 *    [start, end) occurrence filter, while exact boundary controls remain.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
} from "../src/index.ts";
import { occursInInterval } from "../src/request-time.ts";
import * as temporal from "../src/temporal.ts";
import * as temporalResolve from "../src/temporal-resolve.ts";

type ResolveLocalCalendarDay = (
  year: number,
  monthIndex: number,
  day: number,
  timeZone: string,
) => unknown;

function resolveLocalCalendarDay(): ResolveLocalCalendarDay {
  const candidates = [
    (temporal as unknown as Record<string, unknown>).resolveLocalCalendarDay,
    (temporalResolve as unknown as Record<string, unknown>).resolveLocalCalendarDay,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "function") return candidate as ResolveLocalCalendarDay;
  }
  throw new Error(
    "packages/core/src/temporal.ts must export resolveLocalCalendarDay(year, monthIndex, day, timeZone)",
  );
}

function callCalendarDay(
  fn: ResolveLocalCalendarDay,
  year: number,
  monthIndex: number,
  day: number,
  timeZone: string,
): { threw: boolean; value?: unknown; error?: unknown } {
  try {
    return { threw: false, value: fn(year, monthIndex, day, timeZone) };
  } catch (error) {
    return { threw: true, error };
  }
}

function dayWindow(value: unknown): { startMs: number; endMs: number } {
  expect(value).not.toBeUndefined();
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  const record = value as Record<string, unknown>;
  const status = String(record.status ?? record.kind ?? record.outcome ?? "").toLowerCase();
  expect(["", "day", "present", "ok", "resolved"]).toContain(status);
  expect(record.absent).not.toBe(true);
  expect(typeof record.startMs).toBe("number");
  expect(typeof record.endMs).toBe("number");
  const startMs = record.startMs as number;
  const endMs = record.endMs as number;
  expect(Number.isFinite(startMs)).toBe(true);
  expect(Number.isFinite(endMs)).toBe(true);
  expect(endMs).toBeGreaterThanOrEqual(startMs);
  return { startMs, endMs };
}

function expectPresentDay(
  fn: ResolveLocalCalendarDay,
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
  expectedStartMs: number,
  expectedEndMs: number,
): void {
  const call = callCalendarDay(fn, year, monthIndex, day, timeZone);
  expect(call.threw).toBe(false);
  const window = dayWindow(call.value);
  expect(window.startMs).toBe(expectedStartMs);
  expect(window.endMs).toBe(expectedEndMs);
}

function expectExplicitAbsent(
  fn: ResolveLocalCalendarDay,
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
): void {
  const call = callCalendarDay(fn, year, monthIndex, day, timeZone);
  const absencePattern = /absent|missing|nonexistent|does not exist|skipped|clarif|calendar|no such/i;
  if (call.threw) {
    const message = call.error instanceof Error ? call.error.message : String(call.error);
    expect(message).toMatch(absencePattern);
    return;
  }
  // An undefined/null return is not an explicit clarification/error.
  expect(call.value).not.toBeUndefined();
  expect(call.value).not.toBeNull();
  if (typeof call.value === "string") {
    expect(call.value).toMatch(absencePattern);
    return;
  }
  expect(typeof call.value).toBe("object");
  const record = call.value as Record<string, unknown>;
  const status = String(record.status ?? record.kind ?? record.outcome ?? "").toLowerCase();
  const explicitAbsent =
    record.absent === true ||
    record.missing === true ||
    record.clarificationNeeded === true ||
    record.needsClarification === true ||
    /^(absent|missing|nonexistent|not[_ -]?found|clarification|clarify|error)$/.test(status) ||
    (record.startMs === undefined &&
      record.endMs === undefined &&
      absencePattern.test(JSON.stringify(record)));
  expect(explicitAbsent).toBe(true);
  // Never silently normalize to a neighbor day window.
  expect(record.startMs).toBeUndefined();
  expect(record.endMs).toBeUndefined();
}

describe("p104-30 calendar day negative controls", () => {
  test("Havana 2024-03-10 'today' starts at first real instant 05:00Z and excludes prior evening 04:30Z", () => {
    const reference = Date.UTC(2024, 2, 10, 12, 0, 0);
    const today = temporal.resolveRelativeTemporalWindow(
      "deployment today",
      reference,
      "America/Havana",
    );
    expect(today).toBeDefined();

    // Havana skipped 00:00 on 2024-03-10: first real instant is 01:00 CDT.
    const expectedStart = Date.UTC(2024, 2, 10, 5, 0, 0);
    const expectedEnd = Date.UTC(2024, 2, 11, 3, 59, 59, 999);
    expect(today!.startMs).toBe(expectedStart);
    expect(today!.endMs).toBe(expectedEnd);
    expect(today!.endMs - today!.startMs + 1).toBe(23 * 3_600_000);

    const exclusiveEnd = today!.endMs + 1;
    const interval = { start: today!.startMs, end: exclusiveEnd };

    // Known-bad counterexample: 04:30Z is 2024-03-09 23:30 CST (prior evening).
    const priorEvening = Date.parse("2024-03-10T04:30:00Z");
    expect(priorEvening).toBe(Date.UTC(2024, 2, 10, 4, 30, 0));
    expect(occursInInterval(priorEvening, interval)).toBe(false);
    expect(occursInInterval(Date.parse("2024-03-10T04:00:00Z"), interval)).toBe(false);

    // Matched in-day recovery control: the real first instant is included,
    // the last millisecond is included, and next-day 00:00 is excluded.
    expect(occursInInterval(Date.parse("2024-03-10T05:00:00Z"), interval)).toBe(true);
    expect(occursInInterval(Date.parse("2024-03-10T12:00:00Z"), interval)).toBe(true);
    expect(occursInInterval(Date.parse("2024-03-11T03:59:59.999Z"), interval)).toBe(true);
    expect(occursInInterval(Date.parse("2024-03-11T04:00:00Z"), interval)).toBe(false);

    // Matched recovery control: the adjacent normal Havana day is 24h and
    // begins at 00:00 local (04:00Z), proving the fix is transition-specific.
    const nextDay = temporal.resolveRelativeTemporalWindow(
      "deployment today",
      Date.UTC(2024, 2, 11, 12, 0, 0),
      "America/Havana",
    );
    expect(nextDay).toBeDefined();
    expect(nextDay!.startMs).toBe(Date.UTC(2024, 2, 11, 4, 0, 0));
    expect(nextDay!.endMs).toBe(Date.UTC(2024, 2, 12, 3, 59, 59, 999));
    expect(nextDay!.endMs - nextDay!.startMs + 1).toBe(24 * 3_600_000);

    // Matched recovery control: a non-midnight DST zone (New York springs at
    // 02:00) still excludes the prior evening at 04:30Z on 2024-03-10.
    const newYork = temporal.resolveRelativeTemporalWindow(
      "deployment today",
      reference,
      "America/New_York",
    );
    expect(newYork).toBeDefined();
    expect(newYork!.startMs).toBe(Date.UTC(2024, 2, 10, 5, 0, 0));
    expect(newYork!.endMs).toBe(Date.UTC(2024, 2, 11, 3, 59, 59, 999));
    expect(
      occursInInterval(priorEvening, { start: newYork!.startMs, end: newYork!.endMs + 1 }),
    ).toBe(false);
  });

  test("absent local calendar dates return explicit clarification/error, never a neighboring day", () => {
    const fn = resolveLocalCalendarDay();

    // Pacific/Apia skipped 2011-12-30 entirely (Dec 29 23:59:59 -10 ->
    // Dec 31 00:00:00 +14 at 2011-12-30T10:00Z).
    expectExplicitAbsent(fn, "Pacific/Apia", 2011, 11, 30);

    // Pacific/Kwajalein skipped its local day at 1993-08-21T12:00Z
    // (1993-08-20 23:59:59 -12 -> 1993-08-22 00:00:00 +12).
    expectExplicitAbsent(fn, "Pacific/Kwajalein", 1993, 7, 21);

    // Matched recovery controls: real neighbor dates resolve to their exact
    // first real instant and next-day boundary (Apia Dec 29 length 24h).
    expectPresentDay(
      fn,
      "Pacific/Apia",
      2011,
      11,
      29,
      Date.UTC(2011, 11, 29, 10, 0, 0),
      Date.UTC(2011, 11, 30, 9, 59, 59, 999),
    );
    expectPresentDay(
      fn,
      "Pacific/Apia",
      2011,
      11,
      31,
      Date.UTC(2011, 11, 30, 10, 0, 0),
      Date.UTC(2011, 11, 31, 9, 59, 59, 999),
    );
    expectPresentDay(
      fn,
      "Pacific/Kwajalein",
      1993,
      7,
      20,
      Date.UTC(1993, 7, 20, 12, 0, 0),
      Date.UTC(1993, 7, 21, 11, 59, 59, 999),
    );
    expectPresentDay(
      fn,
      "Pacific/Kwajalein",
      1993,
      7,
      22,
      Date.UTC(1993, 7, 21, 12, 0, 0),
      Date.UTC(1993, 7, 22, 11, 59, 59, 999),
    );
  });

  test("unknown event timestamps are excluded from the half-open [start,end) occurrence filter", async () => {
    const start = Date.UTC(2024, 2, 10, 5, 0, 0);
    const end = Date.UTC(2024, 2, 11, 4, 0, 0);
    const interval = { start, end };

    // Matched boundary controls: [start,end) includes start, excludes end.
    expect(occursInInterval(start, interval)).toBe(true);
    expect(occursInInterval(start - 1, interval)).toBe(false);
    expect(occursInInterval(end - 1, interval)).toBe(true);
    expect(occursInInterval(end, interval)).toBe(false);

    // Unknown event times never become in-window.
    expect(occursInInterval(undefined, interval)).toBe(false);
    expect(occursInInterval(null as unknown as number, interval)).toBe(false);
    expect(occursInInterval(Number.NaN, interval)).toBe(false);
    expect(occursInInterval(Number.POSITIVE_INFINITY, interval)).toBe(false);
    expect(occursInInterval(Number.NEGATIVE_INFINITY, interval)).toBe(false);

    // Integration control: recall occurrence filtering excludes undated,
    // before-start and at-end evidence even when recorded during the window.
    const dir = mkdtempSync(join(tmpdir(), "cortex-w104-occurrence-"));
    const engine = new CortexEngine({
      dbPath: join(dir, "cortex.db"),
      now: () => Date.UTC(2024, 2, 10, 12, 0, 0),
    });
    try {
      const human = generateKeypair("human:w104-calendar", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { id: "scope:w104-calendar", name: "w104-calendar", kind: "private" },
        human,
      );
      const undated = await engine.recordEvidence(
        { scopeId: scope.id, content: "quasar undated occurrence evidence" },
        human,
      );
      const beforeStart = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "quasar prior occurrence evidence",
          validAt: start - 1,
        },
        human,
      );
      const inside = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "quasar inside occurrence evidence",
          validAt: start,
        },
        human,
      );
      const atEnd = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "quasar boundary occurrence evidence",
          validAt: end,
        },
        human,
      );
      const out = await engine.recall({
        scopeId: scope.id,
        query: "quasar occurrence evidence",
        k: 10,
        evidenceOnly: true,
        eventInterval: interval,
      });
      const ids = new Set(out.items.map((item) => item.id));
      expect(ids.has(undated.id)).toBe(false);
      expect(ids.has(beforeStart.id)).toBe(false);
      expect(ids.has(atEnd.id)).toBe(false);
      expect(ids.has(inside.id)).toBe(true);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
