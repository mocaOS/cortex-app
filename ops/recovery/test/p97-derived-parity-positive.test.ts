import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEARNING_PARITY_TABLES,
  verifyDerivedRestoreParity,
} from "../src/p97-derived-parity.ts";

function counts(value = 4): Record<string, number> {
  return Object.fromEntries(LEARNING_PARITY_TABLES.map((table) => [table, value]));
}

test("exports the learning parity table inventory", () => {
  expect([...LEARNING_PARITY_TABLES]).toEqual([
    "work_orders",
    "learning_events",
    "learning_questions",
    "learning_selectors",
    "learning_sections",
    "p65_living_pages",
    "p81_procedure_outcomes",
    "p81_procedure_retirements",
  ]);
});

test("accepts matching durable counts and a surviving current brief", () => {
  const briefId = join(tmpdir(), "cortex-p97-21", "surviving-brief");
  const laterTombstoneId = join(tmpdir(), "cortex-p97-21", "later-tombstone");
  const result = verifyDerivedRestoreParity(counts(), counts(), {
    laterTombstoneIds: [laterTombstoneId],
    restoredActiveIds: [briefId],
  });
  expect(result).toEqual({ ok: true, mismatches: [], resurrectedTombstones: [] });
});

test("reports durable learning table drift", () => {
  const after = counts();
  after.learning_events = 3;
  const result = verifyDerivedRestoreParity(counts(), after);
  expect(result.ok).toBe(false);
  expect(result.mismatches.length).toBeGreaterThan(0);
  expect(result.mismatches.join(" ")).toContain("learning_events");
  expect(result.resurrectedTombstones).toEqual([]);
});

test("allows declared disposable caches to rebuild cleanly", () => {
  const after = counts();
  after.p65_living_pages = 0;
  const result = verifyDerivedRestoreParity(counts(), after, {
    disposableTables: ["p65_living_pages"],
  });
  expect(result).toEqual({ ok: true, mismatches: [], resurrectedTombstones: [] });
});

test("rejects an older backup that resurrects a later tombstone", () => {
  const survivingBriefId = join(tmpdir(), "cortex-p97-21", "surviving-brief");
  const tombstonedId = join(tmpdir(), "cortex-p97-21", "later-tombstone");
  const result = verifyDerivedRestoreParity(counts(), counts(), {
    laterTombstoneIds: [tombstonedId],
    restoredActiveIds: [survivingBriefId, tombstonedId],
  });
  expect(result.ok).toBe(false);
  expect(result.resurrectedTombstones).toContain(tombstonedId);
  expect(result.resurrectedTombstones).not.toContain(survivingBriefId);
});
