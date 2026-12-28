import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDisjointSplitCustody } from "../src/p98-split-custody.ts";
type SplitName = "dev" | "calibration" | "pilot" | "confirmation";
type Entry = { worldId: string; clusterId: string; templateId: string; contentHash: string };
const makeSplit = (name: SplitName, offset: number): Entry[] =>
  [0, 1].map((n) => {
    const k = offset + n;
    return { worldId: `${name}-world-${k}`, clusterId: `${name}-cluster-${k}`, templateId: `${name}-template-${k}`, contentHash: `hash-${name}-${k}` };
  });
const cleanSplits = (): Record<SplitName, Entry[]> => ({
  dev: makeSplit("dev", 0),
  calibration: makeSplit("calibration", 10),
  pilot: makeSplit("pilot", 20),
  confirmation: makeSplit("confirmation", 30),
});
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const loadFromDisk = (value: Record<SplitName, Entry[]>) => {
  const dir = mkdtempSync(join(tmpdir(), "p98-custody-"));
  dirs.push(dir);
  const file = join(dir, "splits.json");
  writeFileSync(file, JSON.stringify(value), "utf8");
  return JSON.parse(readFileSync(file, "utf8")) as Record<SplitName, Entry[]>;
};
describe("p98-split-custody positive control", () => {
  test("accepts fully disjoint splits loaded from a fixture", () => {
    const result = verifyDisjointSplitCustody(loadFromDisk(cleanSplits()));
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("rejects a near-duplicate revision across splits", () => {
    const splits = cleanSplits();
    splits.pilot.push({ ...splits.dev[0]!, contentHash: "hash-revised-0" });
    const result = verifyDisjointSplitCustody(loadFromDisk(splits));
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join("\n")).toContain("world");
  });
  test("rejects shared content hash and empty splits", () => {
    const shared = cleanSplits();
    shared.confirmation.push({
      worldId: "confirmation-extra-world",
      clusterId: "confirmation-extra-cluster",
      templateId: "confirmation-extra-template",
      contentHash: shared.calibration[0]!.contentHash,
    });
    expect(verifyDisjointSplitCustody(loadFromDisk(shared)).ok).toBe(false);
    const empty = cleanSplits();
    empty.pilot = [];
    const result = verifyDisjointSplitCustody(loadFromDisk(empty));
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
