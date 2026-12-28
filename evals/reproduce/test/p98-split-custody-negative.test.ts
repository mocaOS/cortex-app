/** Independent negative controls for the proposed p98 split-custody verifier.
 * Consumer-only: imports verifyDisjointSplitCustody from ../src/p98-split-custody.ts.
 */

import { describe, expect, test } from "bun:test";

import { verifyDisjointSplitCustody } from "../src/p98-split-custody.ts";

type Splits = Parameters<typeof verifyDisjointSplitCustody>[0];
type SplitName = keyof Splits;
type Row = Splits[SplitName][number];

const NAMES: readonly SplitName[] = ["dev", "calibration", "pilot", "confirmation"];

function rowFor(split: SplitName): Row {
  return {
    worldId: `world-${split}`,
    clusterId: `cluster-${split}`,
    templateId: `template-${split}`,
    contentHash: `sha256:${split}`,
  };
}

function cleanSplits(): Record<SplitName, Row[]> {
  return {
    dev: [rowFor("dev")], calibration: [rowFor("calibration")],
    pilot: [rowFor("pilot")], confirmation: [rowFor("confirmation")],
  };
}

function expectRejected(splits: Splits): void {
  const result = verifyDisjointSplitCustody(splits);
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 split custody negative controls", () => {
  test("clean disjoint splits pass", () => {
    expect(verifyDisjointSplitCustody(cleanSplits())).toEqual({ ok: true, errors: [] });
  });

  test("near-duplicate revision across splits is rejected", () => {
    const splits = cleanSplits();
    // Same world, cluster and template as dev, one revised content hash.
    splits.confirmation.push({ ...rowFor("dev"), contentHash: "sha256:revised" });
    expectRejected(splits);
  });

  test("any overlapping custody field across splits is rejected", () => {
    for (const field of ["worldId", "clusterId", "templateId", "contentHash"] as const) {
      const splits = cleanSplits();
      splits.pilot.push({ ...rowFor("pilot"), [field]: rowFor("dev")[field] });
      expectRejected(splits);
    }
  });

  test("every split must be non-empty", () => {
    for (const name of NAMES) {
      const splits = cleanSplits();
      splits[name] = [];
      expectRejected(splits);
    }
  });
});
