import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LEARNING_PARITY_TABLES,
  verifyDerivedRestoreParity,
} from "../src/p97-derived-parity.ts";

const countable = (n: number): Record<string, number> =>
  Object.fromEntries(LEARNING_PARITY_TABLES.map((table) => [table, n]));

test("enumerates exactly the durable learning parity tables", () => {
  expect([...LEARNING_PARITY_TABLES]).toEqual([
    "work_orders", "learning_events", "learning_questions", "learning_selectors",
    "learning_sections", "p65_living_pages", "p81_procedure_outcomes",
    "p81_procedure_retirements",
  ]);
});

test("accepts surviving brief parity from a temp snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p97-parity-"));
  try {
    const counts = { ...countable(4), work_orders: 7 };
    const snapshot = join(dir, "counts.json");
    writeFileSync(snapshot, JSON.stringify(counts));
    const before = JSON.parse(readFileSync(snapshot, "utf8")) as Record<string, number>;
    expect(verifyDerivedRestoreParity(before, { ...counts })).toEqual({
      ok: true, mismatches: [], resurrectedTombstones: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a durable table whose restored count drifted", () => {
  const before = { ...countable(3), learning_events: 9 };
  const after = { ...countable(3), learning_events: 8 };
  const result = verifyDerivedRestoreParity(before, after);
  expect(result.ok).toBe(false);
  expect(result.mismatches.some((item) => item.includes("learning_events"))).toBe(true);
});

test("allows disposable derived caches to differ", () => {
  const before = countable(5);
  const after = { ...countable(5), p65_living_pages: 0 };
  expect(
    verifyDerivedRestoreParity(before, after, { disposableTables: ["p65_living_pages"] }),
  ).toEqual({ ok: true, mismatches: [], resurrectedTombstones: [] });
});

test("rejects an older backup that resurrects a later tombstone", () => {
  const counts = countable(2);
  const result = verifyDerivedRestoreParity(counts, { ...counts }, {
    laterTombstoneIds: ["t1", "t2"],
    restoredActiveIds: ["t1", "live-1"],
  });
  expect(result.ok).toBe(false);
  expect(result.resurrectedTombstones).toEqual(["t1"]);
});
