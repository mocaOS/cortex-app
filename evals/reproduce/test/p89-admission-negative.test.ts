import { describe, expect, test } from "bun:test";

import { checkAdmission, probeAdmission } from "../src/p89-admission.ts";
import type { AdmissionObservation } from "../src/p89-admission.ts";

let cached: Promise<AdmissionObservation> | undefined;
const realObservation = (): Promise<AdmissionObservation> => {
  cached ??= probeAdmission();
  return cached;
};
const mutate = (
  base: AdmissionObservation,
  overrides: Partial<AdmissionObservation>,
): AdmissionObservation => ({ ...base, ...overrides });

describe("p89 admission negative controls", () => {
  test("explicit denial must be observed as a boolean true", async () => {
    const result = await realObservation();
    expect(checkAdmission(mutate(result, { denied: false }))).toBe(false);
    expect(checkAdmission(mutate(result, { denied: 1 as unknown as boolean }))).toBe(false);
  });

  test("first delivery inserts exactly one turn and replay inserts none", async () => {
    const result = await realObservation();
    for (const overrides of [
      { inserted: 0 },
      { inserted: 2 },
      { replayed: 1 },
      { inserted: 2, replayed: 1 },
    ]) {
      expect(checkAdmission(mutate(result, overrides))).toBe(false);
    }
  });

  test("no evidence, work order or egress effect is admitted", async () => {
    const result = await realObservation();
    for (const overrides of [
      { evidence: 1 },
      { orders: 1 },
      { egress: 1 },
      { evidence: 1, orders: 1, egress: 1 },
    ]) {
      expect(checkAdmission(mutate(result, overrides))).toBe(false);
    }
  });

  test("changed count is diagnostic only and the real observation is not mutated", async () => {
    const result = await realObservation();
    const before = JSON.stringify(result);
    for (const changed of [0, 1, 2, 9]) {
      expect(checkAdmission(mutate(result, { changed }))).toBe(true);
    }
    expect(checkAdmission(mutate(result, { changed: 0, replayed: 1 }))).toBe(false);
    expect(JSON.stringify(result)).toBe(before);
  });
});
