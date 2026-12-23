import { describe, expect, test } from "bun:test";

import {
  buildSplit,
  DEFAULT_CI_SUBSET_SIZE,
  selectCiSubset,
  splitInputs,
  validateSplit,
} from "../src/split.ts";
import { EXAMPLE_INPUTS, EXAMPLE_LABELS } from "./examples.ts";

describe("deterministic leakage-free split builder", () => {
  test("keeps pairs intact, separates leakage keys and is reproducible", () => {
    const split = buildSplit(EXAMPLE_INPUTS, EXAMPLE_LABELS);
    expect(split.schema).toBe("cortex/decision-support-split@1");
    expect(split.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(split.rule).toContain("pair intact");
    expect(validateSplit(split, EXAMPLE_INPUTS, EXAMPLE_LABELS)).toEqual([]);
    expect([...split.dev, ...split.test].sort()).toEqual(
      EXAMPLE_INPUTS.map((input) => input.id).sort(),
    );
    expect(new Set([...split.dev, ...split.test]).size).toBe(EXAMPLE_INPUTS.length);
    expect(split.dev.length).toBeGreaterThan(0);
    expect(split.test.length).toBeGreaterThan(0);
    expect(split.pairSplits["pair-01"]).toBe(split.byId["pair-01-a"]);
    expect(split.byId["pair-01-a"]).toBe(split.byId["pair-01-b"]);

    const second = buildSplit(EXAMPLE_INPUTS, EXAMPLE_LABELS);
    expect(second.hash).toBe(split.hash);
    expect(second.dev).toEqual(split.dev);
    expect(second.test).toEqual(split.test);
    expect(second.groups.map((group) => group.id)).toEqual(
      split.groups.map((group) => group.id),
    );
    for (const group of split.groups) {
      expect(group.inputIds.length).toBeGreaterThan(0);
      expect(group.keys.some((key) => key.startsWith("organization:"))).toBe(true);
      expect(group.keys.some((key) => key.startsWith("family:"))).toBe(true);
      expect(group.keys.some((key) => key.startsWith("template:"))).toBe(true);
      expect(group.keys.some((key) => key.startsWith("document:"))).toBe(true);
    }
    for (const side of ["dev", "test"] as const) {
      const selected = splitInputs(EXAMPLE_INPUTS, split, side);
      expect(selected.map((input) => input.id).sort()).toEqual(
        [...(side === "dev" ? split.dev : split.test)].sort(),
      );
    }
    expect(splitInputs(EXAMPLE_INPUTS, split, "all")).toHaveLength(EXAMPLE_INPUTS.length);
    expect(split.hash).toBe("301c89c6e134f0d9d46003267dd082163760bd0cb282d91a0d0ded574aec21ca");
  });

  test("detects a split pair and a leakage key crossing sides", () => {
    const split = buildSplit(EXAMPLE_INPUTS, EXAMPLE_LABELS);
    const pairSide = split.byId["pair-01-a"]!;
    const movedId = "pair-01-b";
    const dev = new Set(split.dev);
    const test = new Set(split.test);
    if (pairSide === "dev") {
      dev.delete(movedId);
      test.add(movedId);
    } else {
      test.delete(movedId);
      dev.add(movedId);
    }
    const tampered = {
      ...split,
      dev: [...dev].sort(),
      test: [...test].sort(),
    };
    const issues = validateSplit(tampered, EXAMPLE_INPUTS, EXAMPLE_LABELS);
    expect(issues.some((issue) => issue.message.includes("pair members"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("leakage key"))).toBe(true);
  });

  test("fixed CI subset is deterministic, bounded and pair-preserving", () => {
    const split = buildSplit(EXAMPLE_INPUTS, EXAMPLE_LABELS);
    const side = split.pairSplits["pair-01"]!;
    const first = selectCiSubset(EXAMPLE_INPUTS, split, 2, side);
    const second = selectCiSubset(EXAMPLE_INPUTS, split, 2, side);
    expect(first.map((input) => input.id)).toEqual(second.map((input) => input.id));
    expect(first.length).toBeLessThanOrEqual(2);
    expect(first.length).toBeGreaterThan(0);
    const selectedIds = new Set(first.map((input) => input.id));
    const allowed = new Set(side === "dev" ? split.dev : split.test);
    for (const id of selectedIds) expect(allowed.has(id)).toBe(true);
    expect(selectedIds.has("pair-01-a")).toBe(selectedIds.has("pair-01-b"));
    const allDev = selectCiSubset(EXAMPLE_INPUTS, split, DEFAULT_CI_SUBSET_SIZE, "dev");
    expect(allDev.length).toBe(split.dev.length);
  });

  test("rejects empty or duplicate input ids", () => {
    expect(() => buildSplit([])).toThrow("empty");
    expect(() =>
      buildSplit([EXAMPLE_INPUTS[0]!, EXAMPLE_INPUTS[0]!], EXAMPLE_LABELS),
    ).toThrow("duplicate input id");
  });
});
