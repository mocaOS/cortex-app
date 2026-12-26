import { describe, expect, test } from "bun:test";

import {
  P78_PROOF_PACKING_SCHEMA,
  packIndivisibleProofPaths,
  type IndivisibleProofPath,
  type ProofPackingResult,
} from "../src/p78-proof-packing.ts";

const BUDGETS = [512, 1024, 4096] as const;

const PROOF_PATHS: readonly IndivisibleProofPath[] = [
  {
    pathId: "path-alpha",
    supportGain: 10,
    spans: [
      {
        spanId: "alpha-span-1",
        text: "Alpha premise: the invoice was approved by finance.",
        tokens: 80,
      },
      {
        spanId: "alpha-span-2",
        text: "Alpha bridge: finance approval precedes dispatch.",
        tokens: 64,
      },
      {
        spanId: "alpha-span-3",
        text: "Alpha conclusion: dispatch followed approval.",
        tokens: 56,
      },
    ],
  },
  {
    pathId: "path-beta",
    supportGain: 20,
    spans: [
      {
        spanId: "beta-span-1",
        text: "Beta premise: the contract lists a thirty day notice window.",
        tokens: 150,
      },
      {
        spanId: "beta-span-2",
        text: "Beta bridge: the notice window applies to renewal.",
        tokens: 120,
      },
      {
        spanId: "beta-span-3",
        text: "Beta context: renewal requires written notice.",
        tokens: 90,
      },
      {
        spanId: "beta-span-4",
        text: "Beta conclusion: written notice must arrive thirty days early.",
        tokens: 40,
      },
    ],
  },
  {
    pathId: "path-gamma",
    supportGain: 30,
    spans: [
      {
        spanId: "gamma-span-1",
        text: "Gamma premise: the supplier ships from the northern depot.",
        tokens: 240,
      },
      {
        spanId: "gamma-span-2",
        text: "Gamma bridge: the northern depot clears customs in Rotterdam.",
        tokens: 180,
      },
      {
        spanId: "gamma-span-3",
        text: "Gamma conclusion: Rotterdam clearance governs delivery.",
        tokens: 180,
      },
    ],
  },
  {
    pathId: "path-delta",
    supportGain: 50,
    spans: [
      {
        spanId: "delta-span-1",
        text: "Delta premise: the clinical trial enrolled adults with stable disease.",
        tokens: 500,
      },
      {
        spanId: "delta-span-2",
        text: "Delta bridge: stable disease at week twelve predicts response.",
        tokens: 400,
      },
      {
        spanId: "delta-span-3",
        text: "Delta conclusion: week twelve stability supports the primary endpoint.",
        tokens: 300,
      },
    ],
  },
];

const TOTAL_TOKENS = 2400;
const TOTAL_SUPPORT_GAIN = 110;

function tokenCost(path: IndivisibleProofPath): number {
  return path.spans.reduce((sum, span) => sum + span.tokens, 0);
}

function verifyBudgetInvariants(result: ProofPackingResult, budget: number): void {
  expect(result.schema).toBe(P78_PROOF_PACKING_SCHEMA);
  expect(result.budgetTokens).toBe(budget);
  expect(result.usedTokens).toBeGreaterThanOrEqual(0);
  expect(result.usedTokens).toBeLessThanOrEqual(budget);
  expect(result.truncatedDetected).toBe(false);
  expect(result.duplicatedTextDetected).toBe(false);

  const byId = new Map(PROOF_PATHS.map((path) => [path.pathId, path]));
  const packedIdSet = new Set(result.packedPathIds);
  const droppedIdSet = new Set(result.droppedPathIds);

  expect(packedIdSet.size).toBe(result.packedPathIds.length);
  expect(droppedIdSet.size).toBe(result.droppedPathIds.length);
  expect([...packedIdSet].filter((id) => droppedIdSet.has(id))).toEqual([]);
  expect([...packedIdSet, ...droppedIdSet].sort()).toEqual(
    [...byId.keys()].sort(),
  );

  const packedPaths = result.packedPathIds.map((id) => {
    const path = byId.get(id);
    expect(path).toBeDefined();
    return path!;
  });
  const droppedPaths = result.droppedPathIds.map((id) => {
    const path = byId.get(id);
    expect(path).toBeDefined();
    return path!;
  });

  const expectedTokens = packedPaths.reduce(
    (sum, path) => sum + tokenCost(path),
    0,
  );
  expect(result.usedTokens).toBe(expectedTokens);
  expect(result.totalSupportGain).toBe(
    packedPaths.reduce((sum, path) => sum + path.supportGain, 0),
  );
  expect(result.totalSupportGain).toBeGreaterThanOrEqual(0);

  const expectedSpans = packedPaths.flatMap((path) => [...path.spans]);
  const expectedSpansById = new Map(
    expectedSpans.map((span) => [span.spanId, span]),
  );
  expect(result.packedSpans.length).toBe(expectedSpans.length);
  expect(result.packedSpans.map((span) => span.spanId).sort()).toEqual(
    expectedSpans.map((span) => span.spanId).sort(),
  );
  for (const span of result.packedSpans) {
    expect(span).toEqual(expectedSpansById.get(span.spanId)!);
  }

  const packedSpanIds = new Set(
    result.packedSpans.map((span) => span.spanId),
  );
  for (const path of droppedPaths) {
    for (const span of path.spans) {
      expect(packedSpanIds.has(span.spanId)).toBe(false);
    }
  }
}

describe("p78 proof packing positive control", () => {
  for (const budget of BUDGETS) {
    test(`packs only complete proof paths within ${budget} tokens`, () => {
      const result = packIndivisibleProofPaths(PROOF_PATHS, budget);
      verifyBudgetInvariants(result, budget);
    });
  }

  test("drops paths larger than 512 tokens without trimming their spans", () => {
    const result = packIndivisibleProofPaths(PROOF_PATHS, 512);
    verifyBudgetInvariants(result, 512);

    expect(result.droppedPathIds).toContain("path-gamma");
    expect(result.droppedPathIds).toContain("path-delta");
    expect(result.packedPathIds).not.toContain("path-gamma");
    expect(result.packedPathIds).not.toContain("path-delta");
  });

  test("drops the oversized path at 1,024 and accepts it whole at 4,096", () => {
    const at1024 = packIndivisibleProofPaths(PROOF_PATHS, 1024);
    verifyBudgetInvariants(at1024, 1024);
    expect(at1024.droppedPathIds).toContain("path-delta");
    expect(at1024.packedPathIds).not.toContain("path-delta");

    const at4096 = packIndivisibleProofPaths(PROOF_PATHS, 4096);
    verifyBudgetInvariants(at4096, 4096);
    expect(at4096.droppedPathIds).toEqual([]);
    expect([...at4096.packedPathIds].sort()).toEqual(
      PROOF_PATHS.map((path) => path.pathId).sort(),
    );
    expect(at4096.usedTokens).toBe(TOTAL_TOKENS);
    expect(at4096.totalSupportGain).toBe(TOTAL_SUPPORT_GAIN);
  });

  test("totalSupportGain is monotonic as the budget grows", () => {
    const results = BUDGETS.map((budget) =>
      packIndivisibleProofPaths(PROOF_PATHS, budget),
    );

    for (let index = 1; index < results.length; index += 1) {
      expect(results[index]!.totalSupportGain).toBeGreaterThanOrEqual(
        results[index - 1]!.totalSupportGain,
      );
    }
    expect(results[0]!.totalSupportGain).toBeGreaterThan(0);
    expect(results[0]!.totalSupportGain).toBeLessThan(
      results[results.length - 1]!.totalSupportGain,
    );
  });
});
