import { describe, expect, test } from "bun:test";
import { pairedWorlds } from "../src/p89-pairs.ts";
import { verifyPairedClaimRoster } from "../src/p98-paired-claims.ts";

type Row = { world: string; cluster: string; stratum: string; trial: number; base: boolean; candidate: boolean };
type Claim = { claimId: string; rows: readonly Row[]; declaredDelta: number; declaredLower95: number; minDelta?: number; requirePositiveLower95?: boolean };
type Pattern = readonly [boolean, boolean, boolean];
const FAIL: Pattern = [false, false, false];
const PASS: Pattern = [true, true, true];
const MIXED: Pattern = [true, true, false];
const rows = (world: string, cluster: string, stratum: string, base: Pattern, candidate: Pattern): Row[] =>
  [1, 2, 3].map((trial) => ({ world, cluster, stratum, trial, base: base[trial - 1] ?? false, candidate: candidate[trial - 1] ?? false }));
// Known discordants: 2 wins, 1 loss, 1 tie => delta = (2 - 1) / 4 = 0.25.
const MIXED_ROWS: readonly Row[] = [
  ...rows("w1", "c1", "s1", FAIL, PASS), ...rows("w2", "c2", "s1", MIXED, PASS),
  ...rows("w3", "c3", "s1", PASS, FAIL), ...rows("w4", "c4", "s1", FAIL, MIXED),
];

describe("p98 paired claims positive", () => {
  test("recovers known discordant counts and matching cluster bounds", () => {
    const expected = pairedWorlds(MIXED_ROWS);
    expect(expected.delta).toBe(0.25);
    const claim: Claim = { claimId: "claim-mixed", rows: MIXED_ROWS, declaredDelta: 0.25, declaredLower95: expected.lower };
    const result = verifyPairedClaimRoster([claim]);
    expect(result.ok).toBe(true);
    expect(result.verdicts).toHaveLength(1);
    const verdict = result.verdicts[0];
    expect(verdict?.claimId).toBe("claim-mixed");
    expect(verdict?.ok).toBe(true);
    expect(verdict?.errors).toEqual([]);
    expect(verdict?.recomputedDelta).toBe(0.25);
    expect(verdict?.recomputedLower95).toBeCloseTo(expected.lower, 12);
    expect(verifyPairedClaimRoster([claim])).toEqual(result);
  });

  test("accepts satisfied delta and positive-lower gates on known wins", () => {
    const wins = [1, 2].flatMap((i) => rows(`w${i}`, `c${i}`, "s1", FAIL, PASS));
    const result = verifyPairedClaimRoster([{ claimId: "claim-wins", rows: wins, declaredDelta: 1, declaredLower95: 1, minDelta: 0.5, requirePositiveLower95: true }]);
    expect(result.ok).toBe(true);
    expect(result.verdicts.map((v) => [v.claimId, v.ok, v.errors, v.recomputedDelta, v.recomputedLower95])).toEqual([["claim-wins", true, [], 1, 1]]);
  });

  test("rejects drift beyond 1e-6 and missing raw or shard-only rows", () => {
    const expected = pairedWorlds(MIXED_ROWS);
    const base = { rows: MIXED_ROWS, declaredDelta: 0.25, declaredLower95: expected.lower };
    const incomplete = MIXED_ROWS.filter((row) => !(row.world === "w1" && row.trial === 3));
    const shardOnly = [{ shard: "s1", delta: 0.25 }] as unknown as readonly Row[];
    const result = verifyPairedClaimRoster([
      { claimId: "within", ...base, declaredDelta: 0.25 + 5e-7, declaredLower95: expected.lower + 5e-7 },
      { claimId: "delta-drift", ...base, declaredDelta: 0.25 + 1e-5 },
      { claimId: "ci-drift", ...base, declaredLower95: expected.lower + 1e-5 },
      { claimId: "missing-trial", ...base, rows: incomplete },
      { claimId: "empty", ...base, rows: [] },
      { claimId: "shard-only", ...base, rows: shardOnly },
    ]);
    expect(result.ok).toBe(false);
    expect(result.verdicts.map((v) => v.ok)).toEqual([true, false, false, false, false, false]);
    expect(result.verdicts[1]?.recomputedDelta).toBe(0.25);
    expect(result.verdicts[2]?.recomputedLower95).toBeCloseTo(expected.lower, 12);
    expect(result.verdicts[2]?.errors.length).toBeGreaterThan(0);
    expect(result.verdicts.slice(3).every((v) => !v.ok && v.errors.length > 0)).toBe(true);
    expect(result.verdicts.slice(3).every((v) => v.errors.every((message) => typeof message === "string"))).toBe(true);
  });
});
