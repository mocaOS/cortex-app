import { describe, expect, test } from "bun:test";

import { pairedWorlds } from "../src/p89-pairs.ts";
import { FAIL, MIXED, PASS, worldRows } from "./p89-fixtures.ts";
import type { PairRow } from "./p89-fixtures.ts";

const single = (
  world: string,
  cluster: string,
  stratum: string,
  trial: number,
  base = true,
  candidate = true,
): PairRow => ({ world, cluster, stratum, trial, base, candidate });

describe("pairedWorlds roster validation", () => {
  test("rejects malformed rosters", () => {
    const cases: Array<[string, PairRow[]]> = [
      ["empty", []],
      [
        "missing trial",
        [single("w1", "c1", "s1", 1), single("w1", "c1", "s1", 2)],
      ],
      [
        "extra trial",
        [...worldRows("w1", "c1", "s1", FAIL, PASS), single("w1", "c1", "s1", 4)],
      ],
      [
        "duplicate instead of missing",
        [single("w1", "c1", "s1", 1), single("w1", "c1", "s1", 1), single("w1", "c1", "s1", 3)],
      ],
      [
        "repeated trial",
        [...worldRows("w1", "c1", "s1", FAIL, PASS), single("w1", "c1", "s1", 2)],
      ],
      [
        "trial zero",
        [single("w1", "c1", "s1", 0), single("w1", "c1", "s1", 2), single("w1", "c1", "s1", 3)],
      ],
      [
        "fractional trial",
        [single("w1", "c1", "s1", 1), single("w1", "c1", "s1", 2.5), single("w1", "c1", "s1", 3)],
      ],
      [
        "incomplete world in larger roster",
        [
          ...worldRows("w1", "c1", "s1", FAIL, PASS),
          single("w2", "c2", "s1", 1),
          single("w2", "c2", "s1", 2),
        ],
      ],
      [
        "cluster mismatch",
        [single("w1", "c1", "s1", 1), single("w1", "c2", "s1", 2), single("w1", "c1", "s1", 3)],
      ],
      [
        "stratum mismatch",
        [single("w1", "c1", "s1", 1), single("w1", "c1", "s2", 2), single("w1", "c1", "s1", 3)],
      ],
      [
        "cluster spanning strata",
        [
          ...worldRows("w1", "shared", "s1", FAIL, PASS),
          ...worldRows("w2", "shared", "s2", FAIL, PASS),
        ],
      ],
    ];
    for (const [name, rows] of cases) {
      expect(() => pairedWorlds(rows), name).toThrow();
    }
  });

  test("accepts complete unordered rows sharing a cluster", () => {
    const rows: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS),
      ...worldRows("w2", "c1", "s1", PASS, PASS),
    ];
    const shuffled = [rows[5], rows[0], rows[4], rows[3], rows[2], rows[1]].filter(
      (row): row is PairRow => row !== undefined,
    );
    const result = pairedWorlds(shuffled, 42);
    expect(result.n).toBe(2);
    expect(result.clusters).toBe(1);
    expect(result.delta).toBeCloseTo(0.5, 12);
    expect(result.lower).toBeLessThanOrEqual(result.upper);
  });
});

describe("pairedWorlds world-level success and paired mean", () => {
  test("requires all three trials per world, not a per-trial or majority rate", () => {
    const baseMixed = pairedWorlds(worldRows("w1", "c1", "s1", MIXED, PASS), 42);
    expect(baseMixed.n).toBe(1);
    expect(baseMixed.delta).toBe(1);
    expect(baseMixed.lower).toBe(1);
    expect(baseMixed.upper).toBe(1);
    const candidateMixed = pairedWorlds(worldRows("w2", "c1", "s1", FAIL, MIXED), 42);
    expect(candidateMixed.delta).toBe(0);
    expect(candidateMixed.lower).toBe(0);
    expect(candidateMixed.upper).toBe(0);
  });

  test("paired mean is candidate minus base on world outcomes", () => {
    const rows: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS), // +1
      ...worldRows("w2", "c1", "s1", PASS, FAIL), // -1
      ...worldRows("w3", "c2", "s1", PASS, PASS), // 0
      ...worldRows("w4", "c2", "s1", FAIL, MIXED), // 0: both arms fail all-three
    ];
    const result = pairedWorlds(rows, 42);
    expect(result.n).toBe(4);
    expect(result.clusters).toBe(2);
    // Paired world diffs are +1, -1, 0, 0, so the mean is 0 (not 1/4).
    expect(result.delta).toBe(0);

    const asymmetric: PairRow[] = [
      ...worldRows("w1", "c1", "s1", FAIL, PASS),
      ...worldRows("w2", "c1", "s1", FAIL, PASS),
      ...worldRows("w3", "c2", "s1", FAIL, PASS),
      ...worldRows("w4", "c2", "s1", PASS, FAIL),
      ...worldRows("w5", "c3", "s1", PASS, PASS),
      ...worldRows("w6", "c3", "s1", PASS, PASS),
    ];
    const asymmetricResult = pairedWorlds(asymmetric, 42);
    expect(asymmetricResult.n).toBe(6);
    expect(asymmetricResult.clusters).toBe(3);
    expect(asymmetricResult.delta).toBeCloseTo((3 - 1) / 6, 12);
  });
});
