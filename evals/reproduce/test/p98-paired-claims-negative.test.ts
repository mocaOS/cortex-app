import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairedWorlds } from "../src/p89-pairs.ts";
import { verifyPairedClaimRoster } from "../src/p98-paired-claims.ts";
import { FAIL, PASS, worldRows } from "./p89-fixtures.ts";
import type { PairRow } from "./p89-fixtures.ts";

const ID = join(tmpdir(), "p98-claim");
const rows: PairRow[] = [
  ...worldRows("w1", "c1", "s1", FAIL, PASS), // candidate-only +1
  ...worldRows("w2", "c2", "s1", FAIL, PASS), // candidate-only +1
  ...worldRows("w3", "c3", "s1", PASS, FAIL), // base-only -1
  ...worldRows("w4", "c4", "s1", PASS, PASS), // tie 0
];
const oracle = pairedWorlds(rows, 42);
type Claim = Parameters<typeof verifyPairedClaimRoster>[0][number];
const claim = (overrides: Partial<Claim> = {}): Claim => ({
  claimId: ID, rows, declaredDelta: oracle.delta, declaredLower95: oracle.lower, ...overrides,
});
const expectRejected = (result: ReturnType<typeof verifyPairedClaimRoster>, count: number): void => {
  expect(result.ok).toBe(false);
  expect(result.verdicts).toHaveLength(count);
  for (const v of result.verdicts) {
    expect(v.ok).toBe(false);
    expect(v.errors.length).toBeGreaterThan(0);
  }
};

describe("p98 paired claim roster verification", () => {
  test("recomputes delta from known discordant counts", () => {
    const result = verifyPairedClaimRoster([claim()]);
    expect(result.ok).toBe(true);
    const v = result.verdicts[0];
    expect([v?.claimId, v?.ok, v?.errors]).toEqual([ID, true, []]);
    expect(v?.recomputedDelta).toBe(0.25); // (2 - 1) / 4
    expect(v?.recomputedLower95).toBeCloseTo(oracle.lower, 12);
    const within = verifyPairedClaimRoster([
      claim({ declaredDelta: oracle.delta + 5e-7, declaredLower95: oracle.lower - 5e-7 }),
    ]);
    expect(within.ok).toBe(true);
  });
  test("rejects delta and lower-bound drift above 1e-6", () => {
    const result = verifyPairedClaimRoster([
      claim({ declaredDelta: oracle.delta + 1e-4 }),
      claim({ claimId: `${ID}-ci`, declaredLower95: oracle.lower + 1e-4 }),
    ]);
    expectRejected(result, 2);
    for (const v of result.verdicts) {
      expect(v.recomputedDelta).toBe(0.25);
      expect(v.recomputedLower95).toBeCloseTo(oracle.lower, 12);
    }
  });
  test("rejects missing raw rows and shard-only summaries", () => {
    const missing = rows.filter((r) => !(r.world === "w1" && r.trial === 3));
    const shard = { claimId: `${ID}-shard`, declaredDelta: oracle.delta, declaredLower95: oracle.lower } as unknown as Claim;
    expectRejected(verifyPairedClaimRoster([claim({ rows: missing }), claim({ claimId: `${ID}-empty`, rows: [] }), shard]), 3);
  });
  test("enforces minDelta and requirePositiveLower95", () => {
    expectRejected(verifyPairedClaimRoster([claim({ minDelta: 0.5 })]), 1);
    const flat = verifyPairedClaimRoster([{ claimId: `${ID}-flat`, rows: worldRows("w5", "c5", "s1", PASS, PASS), declaredDelta: 0, declaredLower95: 0, requirePositiveLower95: true }]);
    expectRejected(flat, 1);
  });
});
