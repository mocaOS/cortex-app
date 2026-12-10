/**
 * Wave 30 slice J — deterministic write-side temporal extraction.
 *
 * Every case pins `referenceTimeMs` to `2026-06-15T12:00:00.000Z` and asserts
 * against absolute UTC instants, so the suite proves the resolver is pure UTC
 * arithmetic: it never reads the host clock, locale or timezone.
 *
 * Covered contracts:
 *  - relative day / week / month / year phrases (words and digits);
 *  - explicit ISO / month-year / since-until / expiry phrases;
 *  - the Graphiti `temporal_edge_utils.py:41` future-bound guard, including the
 *    plan-is-visible-now clamp and the explicit-expiry exception;
 *  - non-temporal text invents nothing;
 *  - a backwards window drops `invalidAt` instead of inverting it.
 */

import { describe, expect, test } from "bun:test";

import {
  normalizeFutureTemporalBounds,
  parseExplicitDateToken,
  resolveWriteTemporalBounds,
} from "../src/temporal-resolve.ts";

/** Fixed reference instant: 2026-06-15T12:00:00.000Z. */
const REFERENCE = Date.UTC(2026, 5, 15, 12, 0, 0, 0);

describe("resolveWriteTemporalBounds — relative phrases", () => {
  test("resolves day phrases against the UTC reference day", () => {
    const today = resolveWriteTemporalBounds("We shipped the change today.", REFERENCE);
    expect(today.validAt).toBe(Date.UTC(2026, 5, 15));
    expect(today.invalidAt).toBeUndefined();
    expect(today.matchedExpressions).toEqual(["today"]);
    expect(today.futureBoundNormalized).toBe(false);

    const yesterday = resolveWriteTemporalBounds("Dana approved the budget yesterday.", REFERENCE);
    expect(yesterday.validAt).toBe(Date.UTC(2026, 5, 14));

    const lastNight = resolveWriteTemporalBounds("The rollback ran last night.", REFERENCE);
    expect(lastNight.validAt).toBe(Date.UTC(2026, 5, 14));
  });

  test("resolves digit and word day offsets", () => {
    const digits = resolveWriteTemporalBounds("The migration finished 3 days ago.", REFERENCE);
    expect(digits.validAt).toBe(Date.UTC(2026, 5, 12));
    expect(digits.matchedExpressions).toContain("3 days ago");

    const words = resolveWriteTemporalBounds("Two days ago the queue stalled.", REFERENCE);
    expect(words.validAt).toBe(Date.UTC(2026, 5, 13));
  });

  test("resolves week, month and year offsets", () => {
    expect(resolveWriteTemporalBounds("The audit closed last week.", REFERENCE).validAt).toBe(
      Date.UTC(2026, 5, 8),
    );
    expect(resolveWriteTemporalBounds("Three weeks ago we froze the API.", REFERENCE).validAt).toBe(
      Date.UTC(2026, 4, 25),
    );
    expect(resolveWriteTemporalBounds("Pricing changed last month.", REFERENCE).validAt).toBe(
      Date.UTC(2026, 4, 15),
    );
    expect(resolveWriteTemporalBounds("Two months ago the vendor renewed.", REFERENCE).validAt).toBe(
      Date.UTC(2026, 3, 15),
    );
    expect(resolveWriteTemporalBounds("The contract started last year.", REFERENCE).validAt).toBe(
      Date.UTC(2025, 5, 15),
    );
    expect(resolveWriteTemporalBounds("Five years ago we forked the fork.", REFERENCE).validAt).toBe(
      Date.UTC(2021, 5, 15),
    );
  });

  test("clamps month arithmetic at end of month instead of rolling over", () => {
    // 2026-03-31 minus one month is 2026-02-28, never 2026-03-03.
    const result = resolveWriteTemporalBounds("Cap raised last month.", Date.UTC(2026, 2, 31));
    expect(result.validAt).toBe(Date.UTC(2026, 1, 28));
  });
});

describe("resolveWriteTemporalBounds — explicit phrases", () => {
  test("resolves `since <iso>` as an inclusive start", () => {
    const result = resolveWriteTemporalBounds("Retention is 30 days since 2024-03-01.", REFERENCE);
    expect(result.validAt).toBe(Date.UTC(2024, 2, 1));
    expect(result.invalidAt).toBeUndefined();
    expect(result.matchedExpressions).toEqual(["since 2024-03-01"]);
    expect(result.futureBoundNormalized).toBe(false);
  });

  test("resolves month-year anchors to the first instant of the month", () => {
    const result = resolveWriteTemporalBounds("The Zurich office opened in March 2025.", REFERENCE);
    expect(result.validAt).toBe(Date.UTC(2025, 2, 1));
    expect(result.invalidAt).toBeUndefined();
  });

  test("resolves `on <iso>` as a start", () => {
    const result = resolveWriteTemporalBounds("The policy took effect on 2025-06-15.", REFERENCE);
    expect(result.validAt).toBe(Date.UTC(2025, 5, 15));
  });

  test("resolves a `from … to …` window into both bounds", () => {
    const result = resolveWriteTemporalBounds(
      "The pilot ran from 2024-01-01 to 2024-06-30.",
      REFERENCE,
    );
    expect(result.validAt).toBe(Date.UTC(2024, 0, 1));
    expect(result.invalidAt).toBe(Date.UTC(2024, 5, 30, 23, 59, 59, 999));
    expect(result.matchedExpressions).toEqual(["from 2024-01-01 to 2024-06-30"]);
  });

  test("resolves expiry-only phrases without inventing a start", () => {
    const until = resolveWriteTemporalBounds("Contract valid until 2026-12-31.", REFERENCE);
    expect(until.validAt).toBeUndefined();
    expect(until.invalidAt).toBe(Date.UTC(2026, 11, 31, 23, 59, 59, 999));

    const expired = resolveWriteTemporalBounds("The licence expired on 2025-12-31.", REFERENCE);
    expect(expired.validAt).toBeUndefined();
    expect(expired.invalidAt).toBe(Date.UTC(2025, 11, 31, 23, 59, 59, 999));

    const noLonger = resolveWriteTemporalBounds(
      "The old endpoint is no longer valid as of 2025-09-01.",
      REFERENCE,
    );
    expect(noLonger.validAt).toBeUndefined();
    expect(noLonger.invalidAt).toBe(Date.UTC(2025, 8, 1, 23, 59, 59, 999));
  });

  test("resolves `effective <iso>` as a start", () => {
    const result = resolveWriteTemporalBounds("The new SLA is effective 2025-04-01.", REFERENCE);
    expect(result.validAt).toBe(Date.UTC(2025, 3, 1));
    expect(result.invalidAt).toBeUndefined();
  });

  test("does not let a previous clause's expiry cue leak onto a later start", () => {
    const result = resolveWriteTemporalBounds(
      "Contract valid until 2026-12-31. Renewal effective 2025-01-01.",
      REFERENCE,
    );
    expect(result.invalidAt).toBe(Date.UTC(2026, 11, 31, 23, 59, 59, 999));
    expect(result.validAt).toBe(Date.UTC(2025, 0, 1));
  });
});

describe("resolveWriteTemporalBounds — Graphiti future-bound guard", () => {
  test("clamps a plan stated for next month back to the statement instant", () => {
    const result = resolveWriteTemporalBounds(
      "We plan to launch Aurora next month (2026-07-15).",
      REFERENCE,
    );
    expect(result.validAt).toBe(REFERENCE);
    expect(result.invalidAt).toBeUndefined();
    expect(result.futureBoundNormalized).toBe(true);
  });

  test("keeps an explicit future expiry untouched", () => {
    const result = resolveWriteTemporalBounds("Contract valid until 2026-12-31.", REFERENCE);
    expect(result.invalidAt).toBe(Date.UTC(2026, 11, 31, 23, 59, 59, 999));
    expect(result.validAt).toBeUndefined();
    expect(result.futureBoundNormalized).toBe(false);
  });

  test("keeps a genuine scheduled-effective future start", () => {
    const result = resolveWriteTemporalBounds(
      "We plan to roll out the new pricing effective 2026-09-01.",
      REFERENCE,
    );
    expect(result.validAt).toBe(Date.UTC(2026, 8, 1));
    expect(result.futureBoundNormalized).toBe(false);
  });

  test("drops an accidental future invalidAt on a plan", () => {
    const bounds = normalizeFutureTemporalBounds(
      { validAt: Date.UTC(2026, 8, 1), invalidAt: Date.UTC(2026, 10, 1) },
      "We plan to launch Aurora next quarter, targeting 2026-08-01 to 2026-11-01.",
      REFERENCE,
    );
    expect(bounds.validAt).toBe(REFERENCE);
    expect(bounds.invalidAt).toBeUndefined();
    expect(bounds.futureBoundNormalized).toBe(true);
  });

  test("repairs an inverted window instead of flipping it", () => {
    const result = resolveWriteTemporalBounds(
      "The pilot ran from 2025-05-01 to 2024-01-01.",
      REFERENCE,
    );
    expect(result.validAt).toBe(Date.UTC(2025, 4, 1));
    expect(result.invalidAt).toBeUndefined();

    const direct = normalizeFutureTemporalBounds(
      { validAt: Date.UTC(2025, 4, 1), invalidAt: Date.UTC(2024, 0, 1) },
      "The pilot ran from 2025-05-01 to 2024-01-01.",
      REFERENCE,
    );
    expect(direct.invalidAt).toBeUndefined();
    expect(direct.validAt).toBe(Date.UTC(2025, 4, 1));
  });

  test("never clamps a future bound without plan language", () => {
    const result = resolveWriteTemporalBounds(
      "The annual review happens on 2026-11-03.",
      REFERENCE,
    );
    expect(result.validAt).toBe(Date.UTC(2026, 10, 3));
    expect(result.futureBoundNormalized).toBe(false);
  });
});

describe("resolveWriteTemporalBounds — no invention", () => {
  test("returns empty bounds for non-temporal text", () => {
    expect(resolveWriteTemporalBounds("Cortex uses SQLite WAL", REFERENCE)).toEqual({
      matchedExpressions: [],
      futureBoundNormalized: false,
    });
    expect(resolveWriteTemporalBounds("", REFERENCE)).toEqual({
      matchedExpressions: [],
      futureBoundNormalized: false,
    });
    expect(resolveWriteTemporalBounds("Deployment windows are Friday.", REFERENCE)).toEqual({
      matchedExpressions: [],
      futureBoundNormalized: false,
    });
  });

  test("is deterministic across identical calls and ignores host time-of-day", () => {
    const text = "Pricing changed last month and the notice expires until 2026-12-31.";
    const first = resolveWriteTemporalBounds(text, REFERENCE);
    const second = resolveWriteTemporalBounds(text, REFERENCE);
    expect(first).toEqual(second);

    // Moving the reference by 11 hours inside the same UTC day must not move a
    // day-granularity bound.
    const early = resolveWriteTemporalBounds("Reported yesterday.", Date.UTC(2026, 5, 15, 0, 0, 1));
    const late = resolveWriteTemporalBounds("Reported yesterday.", Date.UTC(2026, 5, 15, 23, 59, 59));
    expect(early.validAt).toBe(late.validAt as number);
    expect(early.validAt).toBe(Date.UTC(2026, 5, 14));
  });

  test("rejects impossible calendar dates", () => {
    expect(parseExplicitDateToken("2025-02-30")).toBeUndefined();
    expect(parseExplicitDateToken("2025-13-01")).toBeUndefined();
    expect(parseExplicitDateToken("2025-06-15")).toEqual({
      at: Date.UTC(2025, 5, 15),
      granularity: "day",
    });
    expect(resolveWriteTemporalBounds("Signed on 2025-02-30.", REFERENCE)).toEqual({
      matchedExpressions: [],
      futureBoundNormalized: false,
    });
  });

  test("accepts a leap day and rejects one in a common year", () => {
    expect(parseExplicitDateToken("2024-02-29")).toEqual({
      at: Date.UTC(2024, 1, 29),
      granularity: "day",
    });
    expect(parseExplicitDateToken("2025-02-29")).toBeUndefined();

    const leap = resolveWriteTemporalBounds("Signed on 2024-02-29.", REFERENCE);
    expect(leap.validAt).toBe(Date.UTC(2024, 1, 29));
    expect(leap.invalidAt).toBeUndefined();

    // A common-year Feb 29 must not be invented (no rollover into March 1).
    expect(resolveWriteTemporalBounds("Signed on 2025-02-29.", REFERENCE)).toEqual({
      matchedExpressions: [],
      futureBoundNormalized: false,
    });
  });

  test("clamps a month step at the end of a short month (Jan 31 → Feb 28/29)", () => {
    const common = resolveWriteTemporalBounds("Effective next month.", Date.UTC(2025, 0, 31));
    expect(common.validAt).toBe(Date.UTC(2025, 1, 28));
    expect(common.invalidAt).toBeUndefined();

    const leap = resolveWriteTemporalBounds("Effective next month.", Date.UTC(2024, 0, 31));
    expect(leap.validAt).toBe(Date.UTC(2024, 1, 29));
    expect(leap.invalidAt).toBeUndefined();
  });

  test("keeps provenance indices aligned when NFKC/case-folding changes length", () => {
    // `İ` lowercases to two code units, so a `.toLowerCase()`-based slice would
    // shift the recorded expression by one character.
    const result = resolveWriteTemporalBounds("İstanbul office closed until 2026-12-31.", REFERENCE);
    expect(result.validAt).toBeUndefined();
    expect(result.invalidAt).toBe(Date.UTC(2026, 11, 31, 23, 59, 59, 999));
    expect(result.matchedExpressions).toEqual(["until 2026-12-31"]);
  });
});

describe("resolveWriteTemporalBounds — authorship is not expiry", () => {
  test("`signed by` / `written by` resolve a start, never an end", () => {
    const signedBy = resolveWriteTemporalBounds("Signed by the CTO on 2025-03-01.", REFERENCE);
    expect(signedBy.validAt).toBe(Date.UTC(2025, 2, 1));
    expect(signedBy.invalidAt).toBeUndefined();

    const writtenBy = resolveWriteTemporalBounds("Written by Dana on 2025-01-01.", REFERENCE);
    expect(writtenBy.validAt).toBe(Date.UTC(2025, 0, 1));
    expect(writtenBy.invalidAt).toBeUndefined();

    // …and the same holds when both clauses appear in one sentence.
    const both = resolveWriteTemporalBounds(
      "Reviewed by the board and signed by Dana on 2025-03-01.",
      REFERENCE,
    );
    expect(both.validAt).toBe(Date.UTC(2025, 2, 1));
    expect(both.invalidAt).toBeUndefined();
  });

  test("`by` still marks a deadline when a deadline verb carries it", () => {
    const expiresBy = resolveWriteTemporalBounds("The plan expires by 2025-12-31.", REFERENCE);
    expect(expiresBy.validAt).toBeUndefined();
    expect(expiresBy.invalidAt).toBe(Date.UTC(2025, 11, 31, 23, 59, 59, 999));

    const dueBy = resolveWriteTemporalBounds("This offer is due by 2025-07-01.", REFERENCE);
    expect(dueBy.validAt).toBeUndefined();
    expect(dueBy.invalidAt).toBe(Date.UTC(2025, 6, 1, 23, 59, 59, 999));
  });

  test("deprecated/replaced language closes a window", () => {
    const deprecated = resolveWriteTemporalBounds("Contract deprecated on 2025-08-01.", REFERENCE);
    expect(deprecated.validAt).toBeUndefined();
    expect(deprecated.invalidAt).toBe(Date.UTC(2025, 7, 1, 23, 59, 59, 999));

    const replaced = resolveWriteTemporalBounds("Endpoint replaced on 2025-08-01.", REFERENCE);
    expect(replaced.validAt).toBeUndefined();
    expect(replaced.invalidAt).toBe(Date.UTC(2025, 7, 1, 23, 59, 59, 999));
  });
});
