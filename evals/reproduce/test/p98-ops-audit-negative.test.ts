import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { verifyOpsServiceTraces } from "../src/p98-ops-audit.ts";

type Run = Parameters<typeof verifyOpsServiceTraces>[0][number];

function cleanRuns(): Run[] {
  return (["10k", "60k"] as const).flatMap((size) =>
    Array.from({ length: 5 }, (_, index): Run => ({
      runId: `${tmpdir()}/p98-ops-${size}-${index + 1}`,
      size,
      distinctQueries: 120,
      warmP95Ms: (size === "10k" ? 200 : 400) + index * 10,
      cleanP95Ms: size === "10k" ? 300 : 500,
      churnP95Ms: size === "10k" ? 360 : 600,
      lostWrites: 0,
      restoreParity: true,
      timedOutMissing: 0,
      costKnown: true,
      costUsd: 1.25,
    })),
  );
}
function patched(patch: Partial<Run>): Run[] {
  return cleanRuns().map((run, index) => (index === 0 ? { ...run, ...patch } : run));
}
function patched10k(patch: Partial<Run>): Run[] {
  return cleanRuns().map((run) => (run.size === "10k" ? { ...run, ...patch } : run));
}
function expectRejected(runs: Run[]): void {
  const result = verifyOpsServiceTraces(runs);
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 ops service traces negative controls", () => {
  test("accepts five clean independent starts per size", () => {
    const result = verifyOpsServiceTraces(cleanRuns());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("rejects missing starts and dropped failures", () => {
    expectRejected(cleanRuns().slice(0, -1));
    expectRejected(patched({ timedOutMissing: 1 }));
  });
  test("rejects unknown or inconsistent price", () => {
    expectRejected(patched({ costKnown: false, costUsd: null }));
    expectRejected(patched({ costKnown: true, costUsd: null }));
  });
  test("rejects each threshold violation", () => {
    const cases: Run[][] = [
      patched({ distinctQueries: 99 }),
      patched10k({ warmP95Ms: 501 }),
      patched({ lostWrites: 1 }),
      patched({ restoreParity: false }),
      patched({ churnP95Ms: 380 }),
      patched({ warmP95Ms: 500 }),
    ];
    for (const runs of cases) expectRejected(runs);
  });
  test("rejects zero warm p95 values and zero-minimum stability ratios", () => {
    const warmPattern = [0, 400, 400, 400, 400];
    let index = 0;
    const zeroMin = cleanRuns().map((run) =>
      run.size === "10k"
        ? { ...run, warmP95Ms: warmPattern[index++] ?? 400 }
        : run,
    );
    expectRejected(zeroMin);
    expect(verifyOpsServiceTraces(zeroMin).errors.join("\n")).toContain("10k");
    expectRejected(
      cleanRuns().map((run) =>
        run.size === "10k" ? { ...run, warmP95Ms: 0 } : run,
      ),
    );
    expectRejected(patched10k({ warmP95Ms: -1 }));
  });
  test("rejects rosters missing either the 10k or 60k size bucket", () => {
    const only10k = verifyOpsServiceTraces(
      cleanRuns().filter((run) => run.size === "10k"),
    );
    expect(only10k.ok).toBe(false);
    expect(only10k.errors.join("\n")).toContain("60k");
    expect(only10k.errors.join("\n")).toContain("got 0");
    const only60k = verifyOpsServiceTraces(
      cleanRuns().filter((run) => run.size === "60k"),
    );
    expect(only60k.ok).toBe(false);
    expect(only60k.errors.join("\n")).toContain("10k");
    expect(only60k.errors.join("\n")).toContain("got 0");
  });
});
