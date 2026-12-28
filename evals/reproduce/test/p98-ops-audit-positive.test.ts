/** Independent positive controls for verifyOpsServiceTraces. */
import { describe, expect, test } from "bun:test";
import { verifyOpsServiceTraces } from "../src/p98-ops-audit.ts";

type TraceRun = Parameters<typeof verifyOpsServiceTraces>[0][number];

function run(
  size: "10k" | "60k",
  index: number,
  overrides: Partial<TraceRun> = {},
): TraceRun {
  return {
    runId: `ops-${size}-${index}`,
    size,
    distinctQueries: 120,
    warmP95Ms: 420,
    cleanP95Ms: 400,
    churnP95Ms: 450,
    lostWrites: 0,
    restoreParity: true,
    timedOutMissing: 0,
    costKnown: true,
    costUsd: 0.42,
    ...overrides,
  };
}

function cleanRuns(): TraceRun[] {
  return (["10k", "60k"] as const).flatMap((size) =>
    [0, 1, 2, 3, 4].map((index) => run(size, index)),
  );
}

describe("p98 ops service trace verifier positive control", () => {
  test("five clean starts per size with known cost pass", () => {
    const result = verifyOpsServiceTraces(cleanRuns());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("a missing start is rejected", () => {
    const runs = cleanRuns().filter((entry) => entry.runId !== "ops-10k-4");
    const result = verifyOpsServiceTraces(runs);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  test("an unknown price blocks the cost claim", () => {
    const runs = cleanRuns().map((entry, index) =>
      index === 0 ? { ...entry, costKnown: false, costUsd: null } : entry,
    );
    const result = verifyOpsServiceTraces(runs);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  test("dropped failures are rejected and block the cost claim", () => {
    const runs = cleanRuns().map((entry) =>
      entry.runId === "ops-60k-0" ? { ...entry, timedOutMissing: 2 } : entry,
    );
    const result = verifyOpsServiceTraces(runs);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
