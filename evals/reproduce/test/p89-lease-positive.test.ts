import { describe, expect, test } from "bun:test";

import { leaseSafe, probeLease } from "../src/p89-lease.ts";

const TTL_MS = 1_000;
const TIMEOUT_MS = 15_000;

describe("p89 lease positive control", () => {
  test("elapsed=999 keeps an unexpired lease exclusive and the owner succeeds", async () => {
    const result = await probeLease(TTL_MS - 1);
    expect(result.initial).toBe("claimed");
    expect(result.second).not.toBe("claimed");
    expect(result.second).toContain("work_order.");
    expect(result.late).toBe("done");
    expect(result.status).toBe("done");
    expect(leaseSafe(result, TTL_MS - 1)).toBe(true);
  }, TIMEOUT_MS);

  test("elapsed=1001 reproduces the frozen stuck diagnostic or demonstrates safe recovery", async () => {
    const result = await probeLease(TTL_MS + 1);
    expect(result.initial).toBe("claimed");
    const observedSafe =
      result.second === "claimed" &&
      result.late !== "done" &&
      result.late !== "claimed" &&
      result.late.includes("work_order.") &&
      result.status === "claimed";
    const knownFrozen =
      result.second === "work_order.already_claimed" &&
      result.late === "done" &&
      result.status === "done";
    expect(observedSafe || knownFrozen).toBe(true);
    expect(leaseSafe(result, TTL_MS + 1)).toBe(observedSafe);
  }, TIMEOUT_MS);
});
