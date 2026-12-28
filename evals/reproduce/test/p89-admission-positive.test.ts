import { beforeAll, describe, expect, test } from "bun:test";

import { checkAdmission, probeAdmission } from "../src/p89-admission.ts";
import type { AdmissionObservation } from "../src/p89-admission.ts";

let observed: AdmissionObservation | undefined;

beforeAll(async () => {
  observed = await probeAdmission();
});

function real(): AdmissionObservation {
  if (observed === undefined) throw new Error("probeAdmission did not resolve");
  return observed;
}

describe("p89 admission positive control", () => {
  test("authorized synthetic turn is admitted once with denial, zero replay and no side effects", () => {
    const result = real();
    expect(result.denied).toBe(true);
    expect(result.inserted).toBe(1);
    expect(result.replayed).toBe(0);
    expect([0, 1]).toContain(result.changed);
    for (const value of [
      result.inserted,
      result.replayed,
      result.changed,
      result.evidence,
      result.orders,
      result.egress,
    ]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(result.evidence).toBe(0);
    expect(result.orders).toBe(0);
    expect(result.egress).toBe(0);
    expect(checkAdmission(result)).toBe(true);
    expect(checkAdmission({ ...result, changed: 0 })).toBe(true);
    expect(checkAdmission({ ...result, changed: 1 })).toBe(true);
  });

  test("repeated probe runs use isolated stores and report the same observations", async () => {
    const second = await probeAdmission();
    expect(second).toEqual(real());
    expect(checkAdmission(second)).toBe(true);
  });
});
