import { describe, expect, test } from "bun:test";
import { evaluateMatchedProcedureWorlds } from "../src/index.ts";

function fixture(roots: number, clusters: number, patch: {
  onPass?: boolean; offPass?: boolean; onHarm?: boolean;
} = {}) {
  return Array.from({ length: clusters }, (_, index) => ({
    worldId: `world-${index}`,
    clusterId: `cluster-${index}`,
    procedureId: "proc-1",
    version: 2,
    cardOffPass: patch.offPass ?? false,
    cardOnPass: patch.onPass ?? true,
    cardOffHarm: false,
    cardOnHarm: patch.onHarm ?? false,
    independentRootId: `root-${index % roots}`,
  }));
}

describe("p95 procedure trial positive: matched worlds", () => {
  test("helpful treatment across independent roots is eligible", () => {
    const result = evaluateMatchedProcedureWorlds(fixture(3, 12));
    expect(result.procedureId).toBe("proc-1");
    expect(result.version).toBe(2);
    expect(result.n).toBe(12);
    expect(result.independentRoots).toBe(3);
    expect(result.delta).toBeCloseTo(1, 10);
    expect(result.lower95).toBeGreaterThan(0);
    expect(result.lower95).toBeLessThanOrEqual(1);
    expect(result.harmAdded).toBe(0);
    expect(result.eligible).toBe(true);
  });

  test("added harm rejects an otherwise beneficial procedure", () => {
    const result = evaluateMatchedProcedureWorlds(
      fixture(3, 12, { onHarm: true }),
    );
    expect(result.delta).toBeCloseTo(1, 10);
    expect(result.harmAdded).toBeGreaterThan(0);
    expect(result.eligible).toBe(false);
  });

  test("single root rejects a frequency-only effect", () => {
    const result = evaluateMatchedProcedureWorlds(fixture(1, 12));
    expect(result.n).toBe(12);
    expect(result.independentRoots).toBe(1);
    expect(result.delta).toBeCloseTo(1, 10);
    expect(result.eligible).toBe(false);
  });

  test("non-positive lower bound stays hidden", () => {
    const result = evaluateMatchedProcedureWorlds(
      fixture(3, 12, { offPass: true }),
    );
    expect(result.delta).toBeCloseTo(0, 10);
    expect(result.lower95).toBeLessThanOrEqual(0);
    expect(result.eligible).toBe(false);
  });
});
