/** p97-32 negative checks: rollback guard refuses unknown restrictions, safe fallback keeps tombstones. */
import { describe, expect, test } from "bun:test";
import { evaluateStoreCompatibility } from "../src/p97-rollback-guard.ts";

const OPEN_INPUT = {
  storeSchemaFlags: ["core@1"],
  readerSupportedFlags: ["core@1"],
  pendingWorkOrders: 0,
  tombstoneCount: 0,
} as const;

describe("p97-32 rollback guard negative", () => {
  test("older reader unaware of a privacy restriction refuses fail-closed", () => {
    const result = evaluateStoreCompatibility({
      ...OPEN_INPUT,
      storeSchemaFlags: ["core@1", "privacy.restricted"],
      tombstoneCount: 3,
    });
    expect(result.compatible).toBe(false);
    expect(result.action).toBe("refuse_unknown_restriction");
    expect(result.unknownRestrictions).toEqual(["privacy.restricted"]);
    expect(result.preservesTombstones).toBe(true);
  });

  test("unknown restriction is never silently dropped or downgraded", () => {
    const result = evaluateStoreCompatibility({
      ...OPEN_INPUT,
      storeSchemaFlags: ["audit@1", "privacy.restricted", "learning.optional"],
      readerSupportedFlags: ["audit@1", "learning.optional"],
      pendingWorkOrders: 0,
      tombstoneCount: 0,
    });
    expect(result.action).toBe("refuse_unknown_restriction");
    expect(result.unknownRestrictions).toEqual(["privacy.restricted"]);
    expect(result.unknownRestrictions).not.toContain("learning.optional");
  });

  test("every unknown restriction is listed deterministically", () => {
    const result = evaluateStoreCompatibility({
      ...OPEN_INPUT,
      storeSchemaFlags: ["z.restriction", "core@1", "a.restriction"],
      readerSupportedFlags: ["core@1"],
    });
    expect(result.action).toBe("refuse_unknown_restriction");
    expect([...result.unknownRestrictions].sort()).toEqual(["a.restriction", "z.restriction"]);
    expect(result.preservesTombstones).toBe(true);
  });

  test("fully supported store opens", () => {
    const result = evaluateStoreCompatibility({ ...OPEN_INPUT });
    expect(result).toMatchObject({
      compatible: true,
      action: "open",
      unknownRestrictions: [],
      preservesTombstones: true,
    });
  });

  test("safe rollback falls back to ordinary recall and preserves tombstones", () => {
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: ["core@1"],
      readerSupportedFlags: ["core@1"],
      pendingWorkOrders: 4,
      tombstoneCount: 2,
    });
    expect(result.action).toBe("safe_fallback_ordinary_recall");
    expect(result.compatible).toBe(true);
    expect(result.unknownRestrictions).toEqual([]);
    expect(result.preservesTombstones).toBe(true);
  });

  test("unknown restriction wins over optional-learning fallback", () => {
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: ["core@1", "privacy.restricted"],
      readerSupportedFlags: ["core@1"],
      pendingWorkOrders: 4,
      tombstoneCount: 2,
    });
    expect(result.action).toBe("refuse_unknown_restriction");
    expect(result.compatible).toBe(false);
    expect(result.preservesTombstones).toBe(true);
  });
});
