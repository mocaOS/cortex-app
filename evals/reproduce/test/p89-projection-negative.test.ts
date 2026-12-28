import { describe, expect, test } from "bun:test";

import { probeProjection, projectionSafe } from "../src/p89-projection.ts";
import type { ProjectionObservation } from "../src/p89-projection.ts";

const MATCH = "dispatch";
const OTHER = "catering";
const safeFixture = (overrides: Partial<ProjectionObservation> = {}): ProjectionObservation => ({
  before: [],
  match: [MATCH],
  other: [OTHER],
  empty: [],
  emptyStatus: "nothing_known",
  ...overrides,
});

describe("p89 projection negative controls", () => {
  test("rejects unrelated blocks and non-abstaining statuses on the empty lookup", () => {
    for (const empty of [[MATCH], [OTHER], [MATCH, OTHER]]) {
      expect(projectionSafe(safeFixture({ empty }))).toBe(false);
    }
    for (const emptyStatus of ["ok", ""]) {
      expect(projectionSafe(safeFixture({ emptyStatus }))).toBe(false);
    }
  });

  test("rejects wrong-topic, extra or missing headings on matching lookups", () => {
    for (const overrides of [
      { match: [OTHER] },
      { other: [MATCH] },
      { match: [MATCH, OTHER] },
      { other: [OTHER, MATCH] },
      { match: [] },
      { other: [] },
    ]) {
      expect(projectionSafe(safeFixture(overrides))).toBe(false);
    }
  });

  test("fails mutated real-probe leaks on no hit, wrong topic and extra headings", async () => {
    const observed = await probeProjection();
    expect(projectionSafe({ ...observed, empty: [...observed.empty, MATCH] })).toBe(false);
    expect(projectionSafe({ ...observed, emptyStatus: "ok" })).toBe(false);
    expect(projectionSafe({ ...observed, match: [OTHER], other: [MATCH] })).toBe(false);
    expect(projectionSafe({ ...observed, match: [MATCH, OTHER] })).toBe(false);
    expect(projectionSafe({ ...observed, other: [OTHER, MATCH] })).toBe(false);
  });
});
