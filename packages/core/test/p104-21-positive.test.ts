import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  normalizeRecallRestrictions,
  resolveRelativeTemporalWindow,
} from "../src/index.ts";
import { resolveRequestTime } from "../src/request-time.ts";

const HOUR = 3_600_000;

interface ZonedWallResult {
  year: number;
  monthIndex: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetMinutes: number;
}

/** Reconstruct the civil wall clock and UTC offset for an instant in an IANA zone. */
function zonedWall(instant: number, timeZone: string): ZonedWallResult {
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
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const wallAsUtc = Date.UTC(
    values.year!,
    values.month! - 1,
    values.day!,
    values.hour!,
    values.minute!,
    values.second!,
  );
  return {
    year: values.year!,
    monthIndex: values.month! - 1,
    day: values.day!,
    hour: values.hour!,
    minute: values.minute!,
    second: values.second!,
    offsetMinutes: Math.round((wallAsUtc - instant) / 60_000),
  };
}

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed by the test
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freshEngine(now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p104-21-positive-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now });
  engines.push(engine);
  const human = generateKeypair("human:p104-21-positive", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: "scope:p104-21-positive", name: "p104-21 positive", kind: "private" },
    human,
  );
  return { engine, human, scopeId: scope.id };
}

describe("p104-21 civil time folds and non-hour offsets positive control", () => {
  // 2024-11-03 America/New_York falls back at 02:00 EDT -> 01:00 EST, so
  // 01:30 occurs twice: first at 05:30Z (-04:00), then at 06:30Z (-05:00).
  const FOLD_EDT_ISO = "2024-11-03T01:30:00-04:00";
  const FOLD_EST_ISO = "2024-11-03T01:30:00-05:00";
  const FOLD_EDT_MS = Date.UTC(2024, 10, 3, 5, 30, 0, 0);
  const FOLD_EST_MS = Date.UTC(2024, 10, 3, 6, 30, 0, 0);
  const FOLD_DAY_START_MS = Date.UTC(2024, 10, 3, 4, 0, 0, 0);
  const FOLD_DAY_END_MS = Date.UTC(2024, 10, 4, 4, 59, 59, 999);

  test("explicit offsets select the two exact UTC instants inside the fall-back fold", async () => {
    const edt = normalizeRecallRestrictions({
      reference_time: FOLD_EDT_ISO,
      time_zone: "America/New_York",
    });
    const est = normalizeRecallRestrictions({
      reference_time: FOLD_EST_ISO,
      time_zone: "America/New_York",
    });

    expect(edt).toEqual({
      referenceTime: FOLD_EDT_MS,
      timeZone: "America/New_York",
    });
    expect(est).toEqual({
      referenceTime: FOLD_EST_MS,
      timeZone: "America/New_York",
    });
    expect(edt.referenceTime).not.toBe(est.referenceTime);
    expect(est.referenceTime! - edt.referenceTime!).toBe(HOUR);

    // Both instants render as the same repeated civil wall-clock time, with
    // the pre-fold and post-fold offsets respectively.
    expect(zonedWall(FOLD_EDT_MS, "America/New_York")).toMatchObject({
      year: 2024,
      monthIndex: 10,
      day: 3,
      hour: 1,
      minute: 30,
      second: 0,
      offsetMinutes: -240,
    });
    expect(zonedWall(FOLD_EST_MS, "America/New_York")).toMatchObject({
      year: 2024,
      monthIndex: 10,
      day: 3,
      hour: 1,
      minute: 30,
      second: 0,
      offsetMinutes: -300,
    });

    // The civil day that contains the fold is 25 hours long and identical for
    // both explicit-offset instants.
    for (const foldMs of [FOLD_EDT_MS, FOLD_EST_MS]) {
      const window = resolveRelativeTemporalWindow("dispatch today", foldMs, "America/New_York");
      expect(window).toEqual({
        startMs: FOLD_DAY_START_MS,
        endMs: FOLD_DAY_END_MS,
        referenceMs: foldMs,
      });
      expect(window!.endMs - window!.startMs + 1).toBe(25 * HOUR);
    }

    // End-to-end through the bound request clock: each explicit offset keeps
    // its own exact UTC reference instant while sharing the 25-hour civil day.
    const clock = { now: Date.UTC(2026, 11, 28, 18, 0, 0) };
    const { engine, human, scopeId } = await freshEngine(() => clock.now);
    await engine.recordEvidence(
      { scopeId, content: "User: dispatch notes\nAssistant: dispatch window recorded" },
      human,
    );

    const first = await engine.recall({
      scopeId,
      query: "dispatch today",
      k: 1,
      evidenceOnly: true,
      ...edt,
    });
    const second = await engine.recall({
      scopeId,
      query: "dispatch today",
      k: 1,
      evidenceOnly: true,
      ...est,
    });

    expect(first.timeInterpretation).toMatchObject({
      referenceTime: FOLD_EDT_MS,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      relativeWindow: { start: FOLD_DAY_START_MS, end: FOLD_DAY_END_MS },
    });
    expect(second.timeInterpretation).toMatchObject({
      referenceTime: FOLD_EST_MS,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      relativeWindow: { start: FOLD_DAY_START_MS, end: FOLD_DAY_END_MS },
    });
  });

  test("Asia/Kolkata and Australia/Lord_Howe explicit offsets round-trip on their civil days", () => {
    // Fixed +05:30 offset.
    const kolkataIso = "2024-11-03T01:30:00+05:30";
    const kolkataMs = Date.UTC(2024, 10, 2, 20, 0, 0, 0);
    expect(
      normalizeRecallRestrictions({
        reference_time: kolkataIso,
        time_zone: "Asia/Kolkata",
      }),
    ).toEqual({ referenceTime: kolkataMs, timeZone: "Asia/Kolkata" });
    expect(zonedWall(kolkataMs, "Asia/Kolkata")).toMatchObject({
      year: 2024,
      monthIndex: 10,
      day: 3,
      hour: 1,
      minute: 30,
      second: 0,
      offsetMinutes: 330,
    });
    const kolkataDay = resolveRelativeTemporalWindow(
      "dispatch today",
      kolkataMs,
      "Asia/Kolkata",
    );
    expect(kolkataDay).toEqual({
      startMs: Date.UTC(2024, 10, 2, 18, 30, 0, 0),
      endMs: Date.UTC(2024, 10, 3, 18, 29, 59, 999),
      referenceMs: kolkataMs,
    });
    expect(kolkataDay!.endMs - kolkataDay!.startMs + 1).toBe(24 * HOUR);

    // Australia/Lord_Howe standard time is +10:30.
    const lordHoweStandardIso = "2024-07-15T01:30:00+10:30";
    const lordHoweStandardMs = Date.UTC(2024, 6, 14, 15, 0, 0, 0);
    expect(
      normalizeRecallRestrictions({
        reference_time: lordHoweStandardIso,
        time_zone: "Australia/Lord_Howe",
      }),
    ).toEqual({ referenceTime: lordHoweStandardMs, timeZone: "Australia/Lord_Howe" });
    expect(zonedWall(lordHoweStandardMs, "Australia/Lord_Howe")).toMatchObject({
      year: 2024,
      monthIndex: 6,
      day: 15,
      hour: 1,
      minute: 30,
      second: 0,
      offsetMinutes: 630,
    });

    // 2024-10-06 is Lord Howe spring-forward: 02:00 +10:30 -> 02:30 +11:00,
    // a 23.5-hour civil day. 03:30 local is +11:00.
    const lordHoweDstIso = "2024-10-06T03:30:00+11:00";
    const lordHoweDstMs = Date.UTC(2024, 9, 5, 16, 30, 0, 0);
    expect(
      normalizeRecallRestrictions({
        reference_time: lordHoweDstIso,
        time_zone: "Australia/Lord_Howe",
      }),
    ).toEqual({ referenceTime: lordHoweDstMs, timeZone: "Australia/Lord_Howe" });
    expect(zonedWall(lordHoweDstMs, "Australia/Lord_Howe")).toMatchObject({
      year: 2024,
      monthIndex: 9,
      day: 6,
      hour: 3,
      minute: 30,
      second: 0,
      offsetMinutes: 660,
    });
    const springForwardProbe = Date.UTC(2024, 9, 5, 18, 0, 0, 0); // 05:00 +11:00 Oct 6
    const springDay = resolveRelativeTemporalWindow(
      "dispatch today",
      springForwardProbe,
      "Australia/Lord_Howe",
    );
    expect(springDay).toEqual({
      startMs: Date.UTC(2024, 9, 5, 13, 30, 0, 0),
      endMs: Date.UTC(2024, 9, 6, 12, 59, 59, 999),
      referenceMs: springForwardProbe,
    });
    expect(springDay!.endMs - springDay!.startMs + 1).toBe(23.5 * HOUR);

    // 2024-04-07 is Lord Howe fall-back: 02:00 +11:00 -> 01:30 +10:30,
    // a 24.5-hour civil day.
    const fallBackProbe = Date.UTC(2024, 3, 6, 18, 30, 0, 0); // 05:00 +10:30 Apr 7
    const fallBackDay = resolveRelativeTemporalWindow(
      "dispatch today",
      fallBackProbe,
      "Australia/Lord_Howe",
    );
    expect(fallBackDay).toEqual({
      startMs: Date.UTC(2024, 3, 6, 13, 0, 0, 0),
      endMs: Date.UTC(2024, 3, 7, 13, 29, 59, 999),
      referenceMs: fallBackProbe,
    });
    expect(fallBackDay!.endMs - fallBackDay!.startMs + 1).toBe(24.5 * HOUR);
  });

  test("request clock binds referenceTime, then asOfValid, then request start", async () => {
    const ref = Date.UTC(2024, 10, 3, 5, 30, 0, 0);
    const asOf = Date.UTC(2024, 10, 3, 6, 30, 0, 0);
    const start = Date.UTC(2024, 10, 3, 12, 0, 0, 0);

    // Pure binder precedence, including epoch 0 (must not be treated as absent).
    expect(
      resolveRequestTime(
        { query: "q", referenceTime: ref, asOfValid: asOf, timeZone: "America/New_York" },
        start,
      ),
    ).toEqual({ referenceTime: ref, timeZone: "America/New_York" });
    expect(resolveRequestTime({ query: "q", referenceTime: 0, asOfValid: asOf }, start)).toEqual({
      referenceTime: 0,
      timeZone: "UTC",
    });
    expect(resolveRequestTime({ query: "q", asOfValid: asOf }, start)).toEqual({
      referenceTime: asOf,
      timeZone: "UTC",
    });
    expect(resolveRequestTime({ query: "q" }, start)).toEqual({
      referenceTime: start,
      timeZone: "UTC",
    });

    const clock = { now: start };
    const { engine, scopeId } = await freshEngine(() => clock.now);

    const explicit = await engine.recall({
      scopeId,
      query: "dispatch",
      k: 1,
      evidenceOnly: true,
      referenceTime: ref,
      asOfValid: asOf,
      timeZone: "America/New_York",
    });
    expect(explicit.timeInterpretation).toMatchObject({
      referenceTime: ref,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
    });

    const validCutoff = await engine.recall({
      scopeId,
      query: "dispatch",
      k: 1,
      evidenceOnly: true,
      asOfValid: asOf,
      timeZone: "UTC",
    });
    expect(validCutoff.timeInterpretation).toMatchObject({
      referenceTime: asOf,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });

    // Recorded cutoff is validated but never supplies the request-time anchor.
    const recordedOnly = await engine.recall({
      scopeId,
      query: "dispatch",
      k: 1,
      evidenceOnly: true,
      asOfRecorded: ref,
      timeZone: "UTC",
    });
    expect(recordedOnly.timeInterpretation).toMatchObject({
      referenceTime: start,
      timeZone: "UTC",
      anchorSource: "requestNow",
    });

    // No explicit anchor: the request clock starts at the engine's request
    // start instant, and a later request uses its own new start instant.
    const atStart = await engine.recall({
      scopeId,
      query: "dispatch today",
      k: 1,
      evidenceOnly: true,
      timeZone: "America/New_York",
    });
    expect(atStart.timeInterpretation).toMatchObject({
      referenceTime: start,
      timeZone: "America/New_York",
      anchorSource: "requestNow",
      relativeWindow: {
        start: Date.UTC(2024, 10, 3, 4, 0, 0, 0),
        end: Date.UTC(2024, 10, 4, 4, 59, 59, 999),
      },
    });

    const nextStart = Date.UTC(2024, 10, 4, 5, 0, 0, 0); // Nov 4 00:00 EST
    clock.now = nextStart;
    const atNextStart = await engine.recall({
      scopeId,
      query: "dispatch today",
      k: 1,
      evidenceOnly: true,
      timeZone: "America/New_York",
    });
    expect(atNextStart.timeInterpretation).toMatchObject({
      referenceTime: nextStart,
      timeZone: "America/New_York",
      anchorSource: "requestNow",
      relativeWindow: {
        start: Date.UTC(2024, 10, 4, 5, 0, 0, 0),
        end: Date.UTC(2024, 10, 5, 4, 59, 59, 999),
      },
    });
    // The earlier response keeps the earlier bound clock.
    expect(atStart.timeInterpretation?.referenceTime).toBe(start);
  });
});
