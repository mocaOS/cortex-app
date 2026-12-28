import { describe, expect, test } from "bun:test";

import { probeProjection, projectionSafe } from "../src/p89-projection.ts";
import type { ProjectionObservation } from "../src/p89-projection.ts";

const safeFixture = (overrides: Partial<ProjectionObservation> = {}): ProjectionObservation => ({
  before: ["dispatch", "catering"],
  match: ["dispatch"],
  other: ["catering"],
  empty: [],
  emptyStatus: "nothing_known",
  ...overrides,
});

function independentlySafe(observation: ProjectionObservation): boolean {
  return (
    observation.match.length === 1 &&
    observation.match[0] === "dispatch" &&
    observation.other.length === 1 &&
    observation.other[0] === "catering" &&
    observation.empty.length === 0 &&
    observation.emptyStatus === "nothing_known"
  );
}

describe("p89 projection positive control", () => {
  test("accepts a matching page lookup fixture and treats before as diagnostic", () => {
    expect(projectionSafe(safeFixture())).toBe(true);
    expect(projectionSafe(safeFixture({ before: [] }))).toBe(true);
    expect(projectionSafe(safeFixture({ before: ["dispatch", "catering", "theater"] }))).toBe(true);
  });

  test("runs the real two-topic probe and agrees with an independent oracle", async () => {
    const observed = await probeProjection();
    for (const headings of [observed.before, observed.match, observed.other, observed.empty]) {
      expect(Array.isArray(headings)).toBe(true);
      expect(headings.every((heading) => typeof heading === "string")).toBe(true);
    }
    expect(observed.emptyStatus).toBe("nothing_known");
    expect(projectionSafe(observed)).toBe(independentlySafe(observed));
  });
});
