/**
 * p102-25 negative consumer test — Wave 102 lane 1 Core request contract:
 * conflicting alias duplicates and malformed restriction predicates reject,
 * while equivalent duplicates and well-formed inputs normalize canonically.
 *
 * Known-bad counterexample: a first-defined alias decoder (the pre-Wave-102
 * `firstDefined` pattern in the REST server) silently prefers the camelCase
 * value when the snake_case alias disagrees, and a permissive scalar decoder
 * coerces booleans (for example `Number(true) === 1` for a token limit).
 * The matched controls pass the same restrictions through equivalent
 * spellings and representations and require one canonical Partial<RecallRequest>
 * shape with non-restriction request fields (query, scope, asOfValid) ignored.
 */
import { describe, expect, test } from "bun:test";
import * as core from "../src/index.ts";

const T = Date.parse("2026-12-23T10:00:00.000Z");
const ISO = new Date(T).toISOString();
const HOUR = 3_600_000;

const SEVEN_FIELDS = [
  "asOfRecorded",
  "eventInterval",
  "labels",
  "pageSlug",
  "referenceTime",
  "sourceContextTokens",
  "timeZone",
] as const;

type Restrictions = Partial<Record<string, unknown>>;
type NormalizeRecallRestrictions = (input: Record<string, unknown>) => Restrictions;

function normalizer(): NormalizeRecallRestrictions {
  const fn = (
    core as unknown as { normalizeRecallRestrictions?: NormalizeRecallRestrictions }
  ).normalizeRecallRestrictions;
  if (typeof fn !== "function") {
    throw new Error(
      "packages/core/src/index.ts must publicly export normalizeRecallRestrictions(input)",
    );
  }
  return fn;
}

function normalize(input: Record<string, unknown>): Restrictions {
  return normalizer()(input);
}

/**
 * Assert rejection with the public export resolved first, so a missing export
 * cannot accidentally satisfy `toThrow()` and masquerade as a rejection.
 */
function expectReject(input: Record<string, unknown>): Error {
  const fn = normalizer();
  let thrown: unknown;
  try {
    fn(input);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  return thrown as Error;
}

describe("p102-25 normalizeRecallRestrictions negative controls", () => {
  test("matched control: canonical, camel alias and snake_case inputs normalize to one seven-field shape", () => {
    // Preserve the existing field manifest exactly.
    expect([...core.RECALL_RESTRICTION_FIELDS].sort()).toEqual([...SEVEN_FIELDS].sort());

    const canonical = {
      labels: { all: { team: "ops" }, none: { env: "dev" } },
      referenceTime: T,
      timeZone: "America/Havana",
      eventInterval: { start: T, end: T + HOUR },
      pageSlug: "handbook",
      sourceContextTokens: 256,
      asOfRecorded: T + 60_000,
    };

    // Convenience inputs (ISO timestamps, predicate-list labels, nested
    // timestamp aliases) canonicalize to the same declared wire object.
    expect(
      normalize({
        // Non-restriction fields stay outside the restriction result and are independent of permissions.
        query: "workshop hours",
        scopeId: "scope:p102-25",
        scope_id: "scope:p102-25-wire",
        scopeIds: ["scope:p102-25"],
        k: 5,
        asOfValid: T - HOUR,
        labels: {
          all: [{ key: "team", value: "ops" }],
          none: [{ key: "env", value: "dev" }],
        },
        referenceTime: ISO,
        timeZone: "America/Havana",
        eventInterval: { start: ISO, endAt: new Date(T + HOUR).toISOString() },
        pageSlug: "handbook",
        sourceContextTokens: 256,
        asOfRecorded: new Date(T + 60_000).toISOString(),
      }),
    ).toEqual(canonical);

    // Snake-case spellings plus the remaining declared interval aliases.
    expect(
      normalize({
        labels: canonical.labels,
        reference_time: T,
        time_zone: "America/Havana",
        event_interval: { start_at: T, end_at: T + HOUR },
        page_slug: "handbook",
        source_context_tokens: 256,
        as_of_recorded: new Date(T + 60_000).toISOString(),
      }),
    ).toEqual(canonical);

    // No restriction fields present: no invented restriction entries.
    expect(
      normalize({
        query: "workshop hours",
        scopeId: "scope:p102-25",
        k: 5,
        asOfValid: T,
        resolution: { enabled: true },
      }),
    ).toEqual({});
    expect(normalize({})).toEqual({});
  });

  test("conflicting camel/snake and nested timestamp aliases reject; equivalent duplicates collapse", () => {
    // Matched controls: equivalent spellings of one value are not conflicts.
    expect(normalize({ referenceTime: ISO, reference_time: T })).toEqual({ referenceTime: T });
    expect(normalize({ asOfRecorded: ISO, as_of_recorded: T })).toEqual({
      asOfRecorded: T,
    });
    expect(normalize({ timeZone: "UTC", time_zone: "UTC" })).toEqual({ timeZone: "UTC" });
    expect(
      normalize({
        eventInterval: {
          start: ISO,
          start_at: T,
          end: new Date(T + HOUR).toISOString(),
          end_at: T + HOUR,
        },
      }),
    ).toEqual({ eventInterval: { start: T, end: T + HOUR } });
    expect(
      normalize({
        eventInterval: { start: T, end: T + HOUR },
        event_interval: {
          startAt: ISO,
          endAt: new Date(T + HOUR).toISOString(),
        },
      }),
    ).toEqual({ eventInterval: { start: T, end: T + HOUR } });
    expect(normalize({ pageSlug: "handbook", page_slug: "handbook" })).toEqual({
      pageSlug: "handbook",
    });
    expect(normalize({ sourceContextTokens: 128, source_context_tokens: 128 })).toEqual({
      sourceContextTokens: 128,
    });

    // Known-bad counterexample: conflicting duplicates must not first-wins.
    const conflicts: Record<string, unknown>[] = [
      { referenceTime: T, reference_time: T + 1 },
      { referenceTime: ISO, reference_time: new Date(T + 1).toISOString() },
      { asOfRecorded: ISO, as_of_recorded: T + 60_000 },
      { timeZone: "UTC", time_zone: "America/Havana" },
      { pageSlug: "handbook", page_slug: "handbook-2" },
      { sourceContextTokens: 128, source_context_tokens: 256 },
      {
        eventInterval: { start: T, end: T + HOUR },
        event_interval: { start: T, end: T + 2 * HOUR },
      },
      { eventInterval: { start: T, start_at: T + 1, end: T + HOUR } },
      { eventInterval: { start: T, startAt: T + 1, end: T + HOUR } },
      { eventInterval: { start: T, end: T + HOUR, end_at: T + HOUR + 1 } },
      { eventInterval: { start: T, end: T + HOUR, endAt: T + HOUR + 1 } },
    ];
    for (const input of conflicts) expectReject(input);
  });

  test("malformed label predicates reject while well-formed groups normalize", () => {
    // Matched controls: canonical object groups and ordered predicate lists.
    expect(normalize({ labels: { all: { team: "ops" } } })).toEqual({
      labels: { all: { team: "ops" } },
    });
    expect(
      normalize({
        labels: {
          any: [{ key: "team", value: "ops" }],
          none: [{ key: "env", value: "dev" }],
        },
      }),
    ).toEqual({ labels: { any: { team: "ops" }, none: { env: "dev" } } });

    const tooMany = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`k${index}`, `v${index}`]),
    );
    const tooManyPredicates = Array.from({ length: 17 }, (_, index) => ({
      key: `k${index}`,
      value: `v${index}`,
    }));
    const malformed: Record<string, unknown>[] = [
      { labels: null },
      { labels: [] },
      { labels: "team:ops" },
      { labels: { all: {} } },
      { labels: { all: { team: "" } } },
      { labels: { all: { team: 7 } } },
      { labels: { all: { team: true } } },
      { labels: { all: { "bad key!": "ops" } } },
      { labels: { only: { team: "ops" } } },
      { labels: { all: "ops" } },
      { labels: { all: { team: "ops" }, any: "ops" } },
      { labels: { all: { team: "ops" }, none: { team: "ops" } } },
      { labels: { all: { team: "ops" }, any: { team: "sales" } } },
      { labels: { all: tooMany } },
      { labels: { all: tooManyPredicates } },
      { labels: { all: [{ key: "team", value: 7 }] } },
      { labels: { all: [{ key: "team", value: true }] } },
      { labels: { all: [{ key: "team" }] } },
      { labels: { all: [{ key: "team", value: "ops", extra: 1 }] } },
      {
        labels: {
          all: [
            { key: "team", value: "ops" },
            { key: "team", value: "sales" },
          ],
        },
      },
    ];
    for (const input of malformed) expectReject(input);
  });

  test("malformed clocks, time zones, intervals, slugs and token limits reject without boolean coercion", () => {
    // Matched positive controls for every scalar predicate.
    expect(normalize({ referenceTime: ISO })).toEqual({ referenceTime: T });
    expect(normalize({ referenceTime: T })).toEqual({ referenceTime: T });
    expect(normalize({ asOfRecorded: ISO })).toEqual({ asOfRecorded: T });
    expect(normalize({ timeZone: "UTC" })).toEqual({ timeZone: "UTC" });
    expect(
      normalize({
        eventInterval: { start: ISO, end: new Date(T + 1).toISOString() },
      }),
    ).toEqual({ eventInterval: { start: T, end: T + 1 } });
    expect(normalize({ pageSlug: "handbook" })).toEqual({ pageSlug: "handbook" });
    expect(normalize({ sourceContextTokens: 1 })).toEqual({ sourceContextTokens: 1 });

    const malformed: Record<string, unknown>[] = [
      // Timestamps: booleans are never coerced; malformed strings/values reject.
      { referenceTime: true },
      { referenceTime: false },
      { referenceTime: NaN },
      { referenceTime: Infinity },
      { referenceTime: -Infinity },
      { referenceTime: "" },
      { referenceTime: "not-a-date" },
      { referenceTime: {} },
      { referenceTime: [] },
      { asOfRecorded: true },
      { asOfRecorded: false },
      { asOfRecorded: NaN },
      { asOfRecorded: "not-a-date" },
      // timeZone: supported non-empty IANA zone only.
      { timeZone: "" },
      { timeZone: "   " },
      { timeZone: "Mars/Olympus" },
      { timeZone: true },
      { timeZone: 5 },
      // eventInterval: half-open [start, end), finite numeric/ISO bounds only.
      { eventInterval: null },
      { eventInterval: [] },
      { eventInterval: "2026-12-23T10:00:00Z/2026-12-23T11:00:00Z" },
      { eventInterval: { start: T } },
      { eventInterval: { end: T + HOUR } },
      { eventInterval: { start: T, end: T } },
      { eventInterval: { start: T + HOUR, end: T } },
      { eventInterval: { start: true, end: T + HOUR } },
      { eventInterval: { start: T, end: false } },
      { eventInterval: { start: "not-a-date", end: T + HOUR } },
      { eventInterval: { start: T, end: NaN } },
      { eventInterval: { start: T, end: Infinity } },
      // pageSlug: non-empty string.
      { pageSlug: "" },
      { pageSlug: "   " },
      { pageSlug: true },
      { pageSlug: 5 },
      { pageSlug: {} },
      // sourceContextTokens: positive integer, booleans not coerced.
      { sourceContextTokens: 0 },
      { sourceContextTokens: -1 },
      { sourceContextTokens: 1.5 },
      { sourceContextTokens: true },
      { sourceContextTokens: false },
      { sourceContextTokens: NaN },
      { sourceContextTokens: Infinity },
      { sourceContextTokens: {} },
    ];
    for (const input of malformed) expectReject(input);
  });
});
