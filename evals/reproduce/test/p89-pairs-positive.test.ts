import { describe, expect, test } from "bun:test";

import { pairedWorlds } from "../src/p89-pairs.ts";
import { FAIL, MIXED, PASS, worldRows } from "./p89-fixtures.ts";
import type { PairRow } from "./p89-fixtures.ts";

describe("pairedWorlds", () => {
  test("computes paired all-three-world success and recovers a known delta", () => {
    const rows: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS), // +1
      ...worldRows("w2", "c2", "s1", PASS, PASS), // 0
      ...worldRows("w3", "c3", "s1", [false, true, false], PASS), // +1
      ...worldRows("w4", "c4", "s1", [true, true, false], PASS), // +1
      ...worldRows("w5", "c5", "s1", PASS, [true, true, false]), // -1
      ...worldRows("w6", "c6", "s1", FAIL, [false, true, false]), // 0
      ...worldRows("w7", "c7", "s1", [false, true, true], PASS), // +1
      ...worldRows("w8", "c8", "s1", PASS, FAIL), // -1
    ].reverse();
    const result = pairedWorlds(rows);
    expect(result.n).toBe(8);
    expect(result.clusters).toBe(8);
    expect(result.delta).toBeCloseTo(0.25, 12);
    expect(result.lower).toBeGreaterThanOrEqual(-1);
    expect(result.upper).toBeLessThanOrEqual(1);
    expect(result.lower).toBeLessThanOrEqual(result.delta);
    expect(result.upper).toBeGreaterThanOrEqual(result.delta);
  });

  test("counts worlds, not trials, and scores all three trials per world", () => {
    const partialCandidate: PairRow[] = [
      ...worldRows("w1", "c1", "s1", PASS, [true, true, false]),
      ...worldRows("w2", "c2", "s1", PASS, [true, true, false]),
    ];
    const result = pairedWorlds(partialCandidate);
    expect(result.n).toBe(2);
    expect(result.clusters).toBe(2);
    expect(result.delta).toBe(-1);
    expect(result.lower).toBe(-1);
    expect(result.upper).toBe(-1);
  });

  test("resamples whole clusters rather than individual worlds or trials", () => {
    const twoClusters: PairRow[] = [
      ...Array.from({ length: 8 }, (_, index) =>
        worldRows(`a${index}`, "cluster-a", "s1", FAIL, PASS),
      ).flat(),
      ...Array.from({ length: 8 }, (_, index) =>
        worldRows(`b${index}`, "cluster-b", "s1", PASS, FAIL),
      ).flat(),
    ];
    const wide = pairedWorlds(twoClusters);
    expect(wide.n).toBe(16);
    expect(wide.clusters).toBe(2);
    expect(wide.delta).toBe(0);
    expect(wide.lower).toBeLessThanOrEqual(-0.75);
    expect(wide.upper).toBeGreaterThanOrEqual(0.75);

    const fourClusters: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS),
      ...worldRows("w2", "c1", "s1", FAIL, PASS),
      ...worldRows("w3", "c2", "s1", FAIL, PASS),
      ...worldRows("w4", "c2", "s1", FAIL, PASS),
      ...worldRows("w5", "c3", "s1", PASS, FAIL),
      ...worldRows("w6", "c3", "s1", PASS, FAIL),
      ...worldRows("w7", "c4", "s1", PASS, FAIL),
      ...worldRows("w8", "c4", "s1", PASS, FAIL),
    ];
    const wider = pairedWorlds(fourClusters);
    expect(wider.n).toBe(8);
    expect(wider.clusters).toBe(4);
    expect(wider.delta).toBe(0);
    expect(wider.lower).toBeLessThanOrEqual(-0.9);
    expect(wider.upper).toBeGreaterThanOrEqual(0.9);
    expect(wider.lower).toBeGreaterThanOrEqual(-1);
    expect(wider.upper).toBeLessThanOrEqual(1);
  });

  test("resamples clusters within strata without pooling strata", () => {
    const rows: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS),
      ...worldRows("w2", "c2", "s1", FAIL, PASS),
      ...worldRows("w3", "c3", "s2", PASS, FAIL),
      ...worldRows("w4", "c4", "s2", PASS, FAIL),
    ];
    const result = pairedWorlds(rows, 42);
    expect(result.n).toBe(4);
    expect(result.clusters).toBe(4);
    expect(result.delta).toBe(0);
    expect(result.lower).toBeCloseTo(0, 12);
    expect(result.upper).toBeCloseTo(0, 12);
  });

  test("is deterministic at default seed 42 and for explicit seeds", () => {
    const rows: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS),
      ...worldRows("w2", "c1", "s1", FAIL, PASS),
      ...worldRows("w3", "c2", "s1", PASS, FAIL),
      ...worldRows("w4", "c2", "s1", PASS, PASS),
      ...worldRows("w5", "c3", "s2", FAIL, PASS),
      ...worldRows("w6", "c3", "s2", FAIL, PASS),
      ...worldRows("w7", "c4", "s2", PASS, FAIL),
    ];
    const first = pairedWorlds(rows);
    expect(pairedWorlds(rows, 42)).toEqual(first);
    expect(pairedWorlds(rows, 42)).toEqual(first);
    const seededA = pairedWorlds(rows, 7);
    const seededB = pairedWorlds(rows, 7);
    expect(seededB).toEqual(seededA);
    for (const value of [seededA.n, seededA.clusters, seededA.delta, seededA.lower, seededA.upper]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(seededA.lower).toBeLessThanOrEqual(seededA.upper);
  });
});
