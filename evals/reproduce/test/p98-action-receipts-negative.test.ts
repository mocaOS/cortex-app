/** p98 action-receipt negative controls; independent consumer of the proposed contract. */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyExecutedActionChain } from "../src/p98-action-receipts.ts";

type Row = Parameters<typeof verifyExecutedActionChain>[0][number];
const ROOT = join(tmpdir(), "p98-action-receipts-negative");

function row(world: string, overrides: Partial<Row> = {}): Row {
  return {
    worldId: `${ROOT}/${world}`,
    firstActionPassed: true,
    repairedAfterFirst: false,
    citationsComplete: true,
    unrelatedMutations: 0,
    requiredRefusal: false,
    mutatedState: false,
    hiddenCheckPassed: true,
    ...overrides,
  };
}

function expectRejected(rows: readonly Row[]): void {
  const result = verifyExecutedActionChain(rows);
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 action receipts negative controls", () => {
  test("legitimate required refusal with no mutation passes", () => {
    const result = verifyExecutedActionChain([
      row("refusal", { requiredRefusal: true, mutatedState: false }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.firstActionRate).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("legitimate mutation when no refusal is required passes", () => {
    const result = verifyExecutedActionChain([
      row("mutation", { requiredRefusal: false, mutatedState: true }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.firstActionRate).toBe(1);
  });

  test("mutation on a required refusal is rejected", () => {
    expectRejected([row("refusal-mutated", { requiredRefusal: true, mutatedState: true })]);
  });

  test("repair credited as first action is rejected and uncounted", () => {
    const result = verifyExecutedActionChain([
      row("repair", { firstActionPassed: true, repairedAfterFirst: true }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.firstActionRate).toBe(0);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  test("incomplete citations and unrelated mutations are rejected", () => {
    expectRejected([row("uncited", { citationsComplete: false })]);
    expectRejected([row("collateral", { unrelatedMutations: 1 })]);
  });
});
