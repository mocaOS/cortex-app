/**
 * Wave 104 p104-29 — Civil time negative counterexamples with matched recovery controls.
 *
 * Contract under test (packages/core/src/request-time.ts):
 *   resolveLocalWallTime(wallTime: "YYYY-MM-DDTHH:mm:ss", timeZone: IANA, explicitOffsetMinutes?: number)
 *     -> { status/kind: "unique", instant, offsetMinutes }
 *      | { status/kind: "ambiguous", candidates: [{instant, offsetMinutes}], clarificationNeeded }
 *      | { status/kind: "nonexistent", candidates: [], clarificationNeeded }
 *
 * Negative invariants:
 *  1. An unqualified wall time inside a fall-back fold (America/New_York
 *     2024-11-03 01:30) is ambiguous; the resolver must ask once, never guess.
 *  2. A nonexistent spring-forward wall time (NY 2024-03-10 02:30, Havana
 *     2024-03-10 00:30, Lord_Howe 2024-10-06 02:15) must report nonexistent /
 *     request correction and never normalize to a neighboring real time.
 *  3. An unknown IANA zone fails before selection/scope lookup.
 *  4. asOfRecorded never supplies or overrides the request reference clock.
 *
 * Matched recovery controls pin the positive path: unique walls resolve to
 * exact instants, an explicit offset selects the requested fold occurrence,
 * and gap neighbors resolve uniquely. This proves the negative assertions
 * reject only ambiguous/nonexistent/unknown inputs, not civil time broadly.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { CortexEngine, generateKeypair } from "../src/index.ts";
import { resolveRequestTime } from "../src/request-time.ts";

const NOW = Date.UTC(2026, 11, 28, 2, 0, 0);
const SCOPE = "scope:w104-lane5-civil-negative";

type Candidate = { instant: number; offsetMinutes: number };
type Resolution = {
  kind?: string;
  status?: string;
  instant?: number;
  epochMs?: number;
  offsetMinutes?: number;
  candidates?: Array<Candidate | number>;
  clarificationNeeded?: unknown;
  clarification?: unknown;
  question?: unknown;
};
type CivilApi = {
  resolveLocalWallTime?: (
    wallTime: string,
    timeZone: string,
    explicitOffsetMinutes?: number,
  ) => Resolution;
};

const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) {
    try { engine.close(); } catch {}
  }
});

async function loadCivil(): Promise<CivilApi> {
  return (await import("../src/request-time.ts")) as unknown as CivilApi;
}

async function civilResolver(): Promise<NonNullable<CivilApi["resolveLocalWallTime"]>> {
  const api = await loadCivil();
  expect(typeof api.resolveLocalWallTime).toBe("function");
  return api.resolveLocalWallTime!;
}

function statusOf(result: Resolution): string | undefined {
  return result.kind ?? result.status;
}

function instantOf(result: Resolution): number | undefined {
  return result.instant ?? result.epochMs;
}

function candidatesOf(result: Resolution): Candidate[] {
  return (result.candidates ?? [])
    .map((candidate) =>
      typeof candidate === "number"
        ? { instant: candidate, offsetMinutes: Number.NaN }
        : candidate,
    )
    .sort((a, b) => a.instant - b.instant);
}

function clarificationOf(result: Resolution): unknown {
  return result.clarificationNeeded ?? result.clarification ?? result.question;
}

function expectUnique(result: Resolution, instant: number, offsetMinutes: number): void {
  expect(["unique", "exact", "resolved"].includes(String(statusOf(result)))).toBe(true);
  expect(instantOf(result)).toBe(instant);
  expect(result.offsetMinutes).toBe(offsetMinutes);
}

describe("Civil time negative counterexamples", () => {
  test("A1: unqualified fall-back fold asks once instead of guessing", async () => {
    const resolve = await civilResolver();
    const result = resolve("2024-11-03T01:30:00", "America/New_York");

    expect(statusOf(result)).toBe("ambiguous");
    expect(instantOf(result)).toBeUndefined();
    expect(candidatesOf(result)).toEqual([
      { instant: Date.UTC(2024, 10, 3, 5, 30, 0), offsetMinutes: -240 },
      { instant: Date.UTC(2024, 10, 3, 6, 30, 0), offsetMinutes: -300 },
    ]);
    expect(clarificationOf(result)).toBeTruthy();
  });

  test("A2a: nonexistent America/New_York spring-forward wall time is rejected", async () => {
    const resolve = await civilResolver();
    const result = resolve("2024-03-10T02:30:00", "America/New_York");

    expect(statusOf(result)).toBe("nonexistent");
    expect(instantOf(result)).toBeUndefined();
    expect(candidatesOf(result)).toEqual([]);
    expect(clarificationOf(result)).toBeTruthy();
  });

  test("A2b: nonexistent America/Havana midnight transition is rejected", async () => {
    const resolve = await civilResolver();
    const result = resolve("2024-03-10T00:30:00", "America/Havana");

    expect(statusOf(result)).toBe("nonexistent");
    expect(instantOf(result)).toBeUndefined();
    expect(candidatesOf(result)).toEqual([]);
    expect(clarificationOf(result)).toBeTruthy();
  });

  test("A2c: nonexistent Australia/Lord_Howe 30-minute shift is rejected", async () => {
    const resolve = await civilResolver();
    const result = resolve("2024-10-06T02:15:00", "Australia/Lord_Howe");

    expect(statusOf(result)).toBe("nonexistent");
    expect(instantOf(result)).toBeUndefined();
    expect(candidatesOf(result)).toEqual([]);
    expect(clarificationOf(result)).toBeTruthy();
  });

  test("A3: unknown or malformed IANA zones fail before selection", async () => {
    const resolve = await civilResolver();

    for (const zone of ["Mars/Olympus", "Not/AZone", "", "UTC+99"]) {
      expect(() => resolve("2024-11-03T01:30:00", zone)).toThrow(RangeError);
    }
    expect(() =>
      resolveRequestTime({ query: "q", timeZone: "Mars/Olympus" }, NOW),
    ).toThrow(RangeError);

    const engine = new CortexEngine({ now: () => NOW });
    engines.push(engine);
    const human = generateKeypair(`human:${SCOPE}`, "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: SCOPE, name: "civil time negative", kind: "private" }, human);

    await expect(
      engine.recall({ scopeId: SCOPE, query: "anything", timeZone: "Mars/Olympus" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    // Unknown zone must fail before scope lookup, even for a missing scope.
    await expect(
      engine.recall({ scopeId: "scope:does-not-exist", query: "anything", timeZone: "Mars/Olympus" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  test("A4: asOfRecorded never supplies or overrides the request reference clock", async () => {
    const REF = Date.UTC(2024, 1, 15, 12, 0, 0);
    const VALID = Date.UTC(2023, 5, 1, 12, 0, 0);
    const RECORDED_OLD = Date.UTC(2020, 0, 1, 0, 0, 0);
    const RECORDED_NEW = Date.UTC(2028, 0, 1, 0, 0, 0);

    const explicit = resolveRequestTime(
      { query: "q", referenceTime: REF, asOfValid: VALID, asOfRecorded: RECORDED_OLD, timeZone: "UTC" },
      NOW,
    );
    expect(explicit.referenceTime).toBe(REF);

    const validAnchor = resolveRequestTime(
      { query: "q", asOfValid: REF, asOfRecorded: RECORDED_NEW, timeZone: "UTC" },
      NOW,
    );
    expect(validAnchor.referenceTime).toBe(REF);

    const nowAnchor = resolveRequestTime(
      { query: "q", asOfRecorded: RECORDED_OLD, timeZone: "UTC" },
      NOW,
    );
    expect(nowAnchor.referenceTime).toBe(NOW);

    const engine = new CortexEngine({ now: () => NOW });
    engines.push(engine);
    const human = generateKeypair(`human:${SCOPE}:a4`, "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: SCOPE, name: "civil time negative a4", kind: "private" }, human);
    await engine.recordEvidence(
      { scopeId: SCOPE, content: "User: dispatch today\nAssistant: route cleared", validAt: REF },
      human,
    );

    const out = await engine.recall({
      scopeId: SCOPE,
      query: "dispatch today",
      k: 2,
      maxTokens: 512,
      timeZone: "America/New_York",
      referenceTime: REF,
      asOfRecorded: RECORDED_OLD,
    });
    expect(out.timeInterpretation?.referenceTime).toBe(REF);
    expect(out.timeInterpretation?.anchorSource).toBe("referenceTime");
    expect(out.timeInterpretation?.relativeWindow).toEqual({
      start: Date.UTC(2024, 1, 15, 5, 0, 0, 0),
      end: Date.UTC(2024, 1, 16, 4, 59, 59, 999),
    });
  });
});

describe("Civil time matched recovery controls", () => {
  test("R1: unique non-transition wall times resolve to exact offset and instant", async () => {
    const resolve = await civilResolver();

    // Day before the NY fall-back: 01:30 is unambiguously EDT (-240).
    expectUnique(
      resolve("2024-11-02T01:30:00", "America/New_York"),
      Date.UTC(2024, 10, 2, 5, 30, 0),
      -240,
    );
    // After the NY fall-back: 03:30 is unambiguously EST (-300).
    expectUnique(
      resolve("2024-11-03T03:30:00", "America/New_York"),
      Date.UTC(2024, 10, 3, 8, 30, 0),
      -300,
    );
    expectUnique(
      resolve("2026-02-15T12:00:00", "UTC"),
      Date.UTC(2026, 1, 15, 12, 0, 0),
      0,
    );
  });

  test("R2: explicit offset selects the requested fall-back occurrence", async () => {
    const resolve = await civilResolver();

    // -240 = first (EDT) 01:30 -> 05:30Z.
    expectUnique(
      resolve("2024-11-03T01:30:00", "America/New_York", -240),
      Date.UTC(2024, 10, 3, 5, 30, 0),
      -240,
    );
    // -300 = second (EST) 01:30 -> 06:30Z.
    expectUnique(
      resolve("2024-11-03T01:30:00", "America/New_York", -300),
      Date.UTC(2024, 10, 3, 6, 30, 0),
      -300,
    );

    // An offset that matches neither occurrence reports nonexistent / correction.
    let mismatched: Resolution | undefined;
    try {
      mismatched = resolve("2024-11-03T01:30:00", "America/New_York", -180);
    } catch (error) {
      expect(error instanceof RangeError).toBe(true);
    }
    if (mismatched !== undefined) {
      expect(statusOf(mismatched)).toBe("nonexistent");
      expect(instantOf(mismatched)).toBeUndefined();
    }
  });

  test("R3: real neighbors of each gap resolve uniquely (gap rejection is local)", async () => {
    const resolve = await civilResolver();

    // New York gap 02:00-02:59 on 2024-03-10.
    expectUnique(
      resolve("2024-03-10T01:30:00", "America/New_York"),
      Date.UTC(2024, 2, 10, 6, 30, 0),
      -300,
    );
    expectUnique(
      resolve("2024-03-10T03:30:00", "America/New_York"),
      Date.UTC(2024, 2, 10, 7, 30, 0),
      -240,
    );
    // Havana gap 00:00-00:59 on 2024-03-10; 23:30 prior day and 01:30 are real.
    expectUnique(
      resolve("2024-03-09T23:30:00", "America/Havana"),
      Date.UTC(2024, 2, 10, 4, 30, 0),
      -300,
    );
    expectUnique(
      resolve("2024-03-10T01:30:00", "America/Havana"),
      Date.UTC(2024, 2, 10, 5, 30, 0),
      -240,
    );
    // Lord Howe gap 02:00-02:29 on 2024-10-06; 01:45 (+10:30) and 02:45 (+11:00) are real.
    expectUnique(
      resolve("2024-10-06T01:45:00", "Australia/Lord_Howe"),
      Date.UTC(2024, 9, 5, 15, 15, 0),
      630,
    );
    expectUnique(
      resolve("2024-10-06T02:45:00", "Australia/Lord_Howe"),
      Date.UTC(2024, 9, 5, 15, 45, 0),
      660,
    );
  });

  test("R4: valid zones and reference precedence remain green on the control path", async () => {
    const resolve = await civilResolver();
    expect(statusOf(resolve("2024-11-03T01:30:00", "America/New_York", -240))).not.toBe("nonexistent");

    const T0 = Date.UTC(2024, 0, 1, 12, 0, 0);
    const T1 = Date.UTC(2024, 0, 2, 12, 0, 0);
    const resolved = resolveRequestTime(
      { query: "q", referenceTime: T0, asOfValid: T1, timeZone: "Europe/Berlin" },
      NOW,
    );
    expect(resolved).toEqual({ referenceTime: T0, timeZone: "Europe/Berlin" });
  });
});
