// Wave 98 action receipts — independent positive control for verifyExecutedActionChain.
import { describe, expect, test } from "bun:test";

import { verifyExecutedActionChain } from "../src/p98-action-receipts.ts";

type ActionRow = Parameters<typeof verifyExecutedActionChain>[0][number];

function row(overrides: Partial<ActionRow> = {}): ActionRow {
  return {
    worldId: "world-p98-positive",
    firstActionPassed: true,
    repairedAfterFirst: false,
    citationsComplete: true,
    unrelatedMutations: 0,
    requiredRefusal: false,
    mutatedState: true,
    hiddenCheckPassed: true,
    ...overrides,
  };
}

function expectRejected(overrides: Partial<ActionRow>): void {
  const result = verifyExecutedActionChain([row(overrides)]);
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 action receipts positive", () => {
  test("accepts a legitimate no-mutation required refusal", () => {
    const result = verifyExecutedActionChain([
      row({ requiredRefusal: true, mutatedState: false }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.firstActionRate).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("accepts clean executed actions with a complete first-action rate", () => {
    const result = verifyExecutedActionChain([
      row({ worldId: "world-a" }),
      row({ worldId: "world-b" }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.firstActionRate).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("rejects repair credited as a first action", () => {
    expectRejected({
      firstActionPassed: true,
      repairedAfterFirst: true,
    });
  });

  test("rejects mutation on a required refusal", () => {
    expectRejected({ requiredRefusal: true, mutatedState: true });
  });

  test("rejects incomplete citations and unrelated mutations", () => {
    expectRejected({ citationsComplete: false });
    expectRejected({ unrelatedMutations: 1 });
  });
});
