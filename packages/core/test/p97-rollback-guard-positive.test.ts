import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";

import { evaluateStoreCompatibility } from "../src/p97-rollback-guard.ts";

const RESTRICTION_FLAG = `privacy-restriction:${tmpdir().split("/").length}`;
const LEARNING_FLAG = "optional-learning:enrichment";
const BASE_FLAGS = ["records:core", "vectors:v1"] as const;

describe("rollback guard store compatibility", () => {
  test("opens a store when the reader supports every store flag", () => {
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: BASE_FLAGS,
      readerSupportedFlags: BASE_FLAGS,
      pendingWorkOrders: 3,
      tombstoneCount: 5,
    });
    expect(result).toEqual({
      compatible: true,
      action: "open",
      unknownRestrictions: [],
      preservesTombstones: true,
    });
  });

  test("older reader refuses an unknown privacy restriction fail-closed", () => {
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: [...BASE_FLAGS, RESTRICTION_FLAG],
      readerSupportedFlags: BASE_FLAGS,
      pendingWorkOrders: 2,
      tombstoneCount: 1,
    });
    expect(result.compatible).toBe(false);
    expect(result.action).toBe("refuse_unknown_restriction");
    expect(result.unknownRestrictions).toEqual([RESTRICTION_FLAG]);
    expect(result.preservesTombstones).toBe(true);
  });

  test("refusal survives pending work and tombstones and names every gap", () => {
    const newer = "privacy-restriction:erasure-v2";
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: [...BASE_FLAGS, RESTRICTION_FLAG, newer, LEARNING_FLAG],
      readerSupportedFlags: [...BASE_FLAGS, RESTRICTION_FLAG],
      pendingWorkOrders: 9,
      tombstoneCount: 4,
    });
    expect(result.compatible).toBe(false);
    expect(result.action).toBe("refuse_unknown_restriction");
    expect(result.unknownRestrictions).toEqual([newer]);
    expect(result.preservesTombstones).toBe(true);
  });

  test("unsupported optional learning falls back to ordinary recall safely", () => {
    const result = evaluateStoreCompatibility({
      storeSchemaFlags: [...BASE_FLAGS, LEARNING_FLAG],
      readerSupportedFlags: BASE_FLAGS,
      pendingWorkOrders: 4,
      tombstoneCount: 7,
    });
    expect(result.compatible).toBe(true);
    expect(result.action).toBe("safe_fallback_ordinary_recall");
    expect(result.unknownRestrictions).toEqual([]);
    expect(result.preservesTombstones).toBe(true);
  });
});
