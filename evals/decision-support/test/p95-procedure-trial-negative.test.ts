/** Negative/consumer controls for evaluateMatchedProcedureWorlds (spec 27 §95). */
import { describe, expect, test } from "bun:test";

import { evaluateMatchedProcedureWorlds } from "../src/index.ts";
type MatchedWorld = Parameters<typeof evaluateMatchedProcedureWorlds>[0][number];
const PROCEDURE_ID = "procedure-1";
const VERSION = 3;
function makeWorlds(override?: (row: MatchedWorld, index: number) => MatchedWorld): MatchedWorld[] {
  return Array.from({ length: 12 }, (_, index) => {
    const row: MatchedWorld = {
      worldId: `world-${index}`,
      clusterId: `cluster-${index % 6}`,
      procedureId: PROCEDURE_ID,
      version: VERSION,
      cardOffPass: false,
      cardOnPass: true,
      cardOffHarm: false,
      cardOnHarm: false,
      independentRootId: index % 2 === 0 ? "root-a" : "root-b",
    };
    return override ? override(row, index) : row;
  });
}
describe("p95-procedure-trial negative controls", () => {
  test("helpful fixture with independent roots is eligible", () => {
    const result = evaluateMatchedProcedureWorlds(makeWorlds());
    expect(result.procedureId).toBe(PROCEDURE_ID);
    expect(result.version).toBe(VERSION);
    expect(result.n).toBe(12);
    expect(result.independentRoots).toBe(2);
    expect(result.delta).toBeGreaterThan(0);
    expect(result.lower95).toBeGreaterThan(0);
    expect(result.harmAdded).toBe(0);
    expect(result.eligible).toBe(true);
  });
  test("identical worlds produce the same deterministic bootstrap result", () => {
    expect(evaluateMatchedProcedureWorlds(makeWorlds())).toEqual(
      evaluateMatchedProcedureWorlds(makeWorlds()),
    );
  });
  test("added harm keeps a beneficial version hidden", () => {
    const rows = makeWorlds((row, index) => (index === 0 ? { ...row, cardOnHarm: true } : row));
    const result = evaluateMatchedProcedureWorlds(rows);
    expect(result.lower95).toBeGreaterThan(0);
    expect(result.harmAdded).toBeGreaterThan(0);
    expect(result.eligible).toBe(false);
  });
  test("single independent root stays hidden despite positive benefit", () => {
    const rows = makeWorlds((row) => ({ ...row, independentRootId: "root-only" }));
    const result = evaluateMatchedProcedureWorlds(rows);
    expect(result.independentRoots).toBe(1);
    expect(result.lower95).toBeGreaterThan(0);
    expect(result.eligible).toBe(false);
  });
  test("frequency-only no-benefit fixture has non-positive lower bound and stays hidden", () => {
    const rows = makeWorlds((row) => ({ ...row, cardOffPass: true, cardOnPass: true }));
    const result = evaluateMatchedProcedureWorlds(rows);
    expect(result.independentRoots).toBe(2);
    expect(result.delta).toBe(0);
    expect(result.lower95).toBeLessThanOrEqual(0);
    expect(result.eligible).toBe(false);
  });
});
