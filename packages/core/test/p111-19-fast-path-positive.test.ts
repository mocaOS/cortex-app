import { describe, expect, test } from "bun:test";

import {
  finalizeRecallResponse,
  measureCombinedAgentVisibleTokens,
} from "../src/p63-recall-finalizer.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_780_000_000_000;
const SCOPE_ID = "scope:p111-19-fast-path";
const QUERY = "pelican";
const ITEM_COUNT = 25;
const PERF_COUNT = 26;
const NORMAL_BUDGET = 4096;
const TIGHT_PREFIX_COUNT = 12;
const PERF_PREFIX_COUNT = 13;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function makeContent(index: number): string {
  return `Pelican renewal notice ${pad2(index)} for registered address.`;
}

function makeEvidence(index: number): RecallItem {
  return {
    id: `ev-${pad2(index)}`,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 1 - index * 0.01,
    content: makeContent(index),
    instruction: false,
    contentHash: `hash-p111-19-${pad2(index)}`,
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://lease.md",
  };
}

function makeItems(count: number): RecallItem[] {
  return Array.from({ length: count }, (_, index) => makeEvidence(index));
}

function makeStats(count: number, k = count): RecallStats {
  return {
    scopeId: SCOPE_ID,
    query: QUERY,
    k,
    fts: { candidates: count, bestScore: count > 0 ? 1 : 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: count,
    returned: count,
    abstained: false,
    elapsedMs: 1,
  };
}

function makeBase(
  items: readonly RecallItem[],
  explanation?: RecallResponse["explanation"],
  k = items.length,
): RecallResponse {
  return {
    status: "ok",
    items: items.map((item) => ({ ...item })),
    watchDeltas: [],
    fencedContext: "",
    stats: makeStats(items.length, k),
    instruction: false,
    ...(explanation !== undefined ? { explanation } : {}),
  };
}

function combinedVisibleTokens(response: RecallResponse): number {
  return measureCombinedAgentVisibleTokens({
    fence: response.fencedContext,
    items: response.items,
    livingBlocks: response.livingBlocks,
    watchDeltas: response.watchDeltas,
    explanation: response.explanation,
    includeAlternatives: true,
  });
}

function referencePrefix(
  prefixItems: readonly RecallItem[],
  k: number,
): {
  response: RecallResponse;
  explanation: RecallResponse["explanation"];
  combinedTokens: number;
} {
  const response = finalizeRecallResponse({
    response: makeBase(prefixItems, undefined, k),
    query: QUERY,
    k,
    maxTokens: 100_000,
    defaultPackedSufficiency: false,
  });
  return {
    response,
    explanation: response.explanation,
    combinedTokens: combinedVisibleTokens(response),
  };
}

interface PackingReceiptLike {
  schema: string;
  tokenizer: string;
  budgetTokens: number;
  usedTokens: number;
  fenceTokens: number;
  omissions: Array<{
    kind: string;
    ids: string[];
    reason: string;
    missingFacet?: string;
  }>;
}

function packingOf(response: RecallResponse): PackingReceiptLike | undefined {
  return (response as unknown as { packing?: PackingReceiptLike }).packing;
}

function responseParityProjection(response: RecallResponse): unknown {
  const packing = packingOf(response);
  if (packing === undefined) return response;
  return {
    ...response,
    packing: {
      schema: packing.schema,
      tokenizer: packing.tokenizer,
      budgetTokens: packing.budgetTokens,
      usedTokens: packing.usedTokens,
      fenceTokens: packing.fenceTokens,
      omissions: packing.omissions.map((omission) => ({
        kind: omission.kind,
        ids: [...omission.ids],
        reason: omission.reason,
        ...(omission.missingFacet !== undefined
          ? { missingFacet: omission.missingFacet }
          : {}),
      })),
    },
  };
}

function assertParity(
  p74: ReturnType<typeof finalizeAnyRecallResponse>,
  p63: RecallResponse,
  maxTokens: number,
): void {
  expect(p74.audit.ok).toBe(true);
  expect(p74.audit.issues).toEqual([]);
  expect(p74.response.fencedContext).toBe(p63.fencedContext);
  expect(p74.response.items.map((item) => item.id)).toEqual(
    p63.items.map((item) => item.id),
  );
  expect(responseParityProjection(p74.response)).toEqual(
    responseParityProjection(p63),
  );
  expect(p74.response.instruction).toBe(false);
  expect(p63.instruction).toBe(false);
  expect(p74.response.items.every((item) => item.instruction === false)).toBe(
    true,
  );
  expect(p63.items.every((item) => item.instruction === false)).toBe(true);

  const verifyP74 = verifyFinalizedResponseConsistency(p74.response, {
    route: "single_scope",
    maxTokens,
  });
  expect(verifyP74.ok).toBe(true);
  expect(verifyP74.issues).toEqual([]);
  expect(verifyP74.itemCount).toBe(p74.response.items.length);

  const verifyP63 = verifyFinalizedResponseConsistency(p63, {
    route: "single_scope",
    maxTokens,
  });
  expect(verifyP63.ok).toBe(true);
  expect(verifyP63.issues).toEqual([]);

  expect(combinedVisibleTokens(p74.response)).toBeLessThanOrEqual(maxTokens);
  expect(combinedVisibleTokens(p63)).toBeLessThanOrEqual(maxTokens);
}

function finalizeBoth(
  items: readonly RecallItem[],
  explanation: RecallResponse["explanation"],
  k: number,
  maxTokens: number,
): {
  p74: ReturnType<typeof finalizeAnyRecallResponse>;
  p63: RecallResponse;
} {
  return {
    p74: finalizeAnyRecallResponse(makeBase(items, explanation, k), {
      route: "single_scope",
      maxTokens,
    }),
    p63: finalizeRecallResponse({
      response: makeBase(items, explanation, k),
      query: QUERY,
      k,
      maxTokens,
      defaultPackedSufficiency: false,
    }),
  };
}

function measureMedianFinalizeMs<T>(
  prepare: () => T,
  run: (input: T) => void,
  samples = 5,
): number {
  const times: number[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    const input = prepare();
    const start = performance.now();
    run(input);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

describe("p111-19 prefix-safe fast-path positive control", () => {
  test("25-item normal budget produces exact finalizer output parity", () => {
    const items = makeItems(ITEM_COUNT);
    const reference = referencePrefix(items, ITEM_COUNT);
    const { p74, p63 } = finalizeBoth(
      items,
      reference.explanation,
      ITEM_COUNT,
      NORMAL_BUDGET,
    );

    expect(p74.response.status).toBe("ok");
    expect(p63.status).toBe("ok");
    expect(p74.response.items.map((item) => item.id)).toEqual(
      items.map((item) => item.id),
    );
    expect(p74.response.items).toHaveLength(25);
    expect(p63.items).toHaveLength(25);
    expect(packingOf(p74.response)).toBeUndefined();
    expect(packingOf(p63)).toBeUndefined();
    assertParity(p74, p63, NORMAL_BUDGET);
    expect(combinedVisibleTokens(p74.response)).toBeLessThanOrEqual(
      NORMAL_BUDGET,
    );
  });

  test("25-item tight exact-fit prefix budget omits the tail with exact parity", () => {
    const items = makeItems(ITEM_COUNT);
    const prefix = items.slice(0, TIGHT_PREFIX_COUNT);
    const reference = referencePrefix(prefix, ITEM_COUNT);
    const tightBudget = reference.combinedTokens;
    expect(tightBudget).toBeGreaterThan(0);
    const { p74, p63 } = finalizeBoth(
      items,
      reference.explanation,
      ITEM_COUNT,
      tightBudget,
    );

    const expectedIds = prefix.map((item) => item.id);
    expect(p74.response.status).toBe("ok");
    expect(p74.response.items.map((item) => item.id)).toEqual(expectedIds);
    expect(p63.items.map((item) => item.id)).toEqual(expectedIds);
    expect(p74.response.fencedContext).not.toContain("[evidence ev-12 ");
    const p74Omission = packingOf(p74.response)?.omissions.find((omission) =>
      omission.ids.includes("ev-12"),
    );
    const p63Omission = packingOf(p63)?.omissions.find((omission) =>
      omission.ids.includes("ev-12"),
    );
    expect(p74Omission).toMatchObject({
      kind: "decisive_group",
      reason: "budget_insufficient_omitted",
      missingFacet: "budget_insufficient",
    });
    expect(p63Omission).toMatchObject({
      kind: "decisive_group",
      reason: "budget_insufficient_omitted",
      missingFacet: "budget_insufficient",
    });
    assertParity(p74, p63, tightBudget);
  });

  test("25-item exact-fit boundary keeps the complete set with exact parity", () => {
    const items = makeItems(ITEM_COUNT);
    const reference = referencePrefix(items, ITEM_COUNT);
    const exactFitBudget = reference.combinedTokens;
    const { p74, p63 } = finalizeBoth(
      items,
      reference.explanation,
      ITEM_COUNT,
      exactFitBudget,
    );
    expect(p74.response.items).toHaveLength(25);
    expect(p63.items).toHaveLength(25);
    expect(packingOf(p74.response)).toBeUndefined();
    expect(packingOf(p63)).toBeUndefined();
    assertParity(p74, p63, exactFitBudget);
  });

  test("zero stale cache reuse across budget changes and content mutation", () => {
    const items = makeItems(ITEM_COUNT);
    const reference = referencePrefix(
      items.slice(0, TIGHT_PREFIX_COUNT),
      ITEM_COUNT,
    );
    const tightBudget = reference.combinedTokens;
    const base = makeBase(items, reference.explanation, ITEM_COUNT);

    const p74NormalFirst = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: NORMAL_BUDGET,
    });
    const p74Tight = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: tightBudget,
    });
    const p74NormalSecond = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: NORMAL_BUDGET,
    });
    expect(p74NormalFirst.response.items).toHaveLength(25);
    expect(p74Tight.response.items).toHaveLength(TIGHT_PREFIX_COUNT);
    expect(p74NormalSecond.response.items).toHaveLength(25);
    expect(p74Tight.response.fencedContext).not.toContain("[evidence ev-12 ");

    const p63NormalFirst = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: ITEM_COUNT,
      maxTokens: NORMAL_BUDGET,
      defaultPackedSufficiency: false,
    });
    const p63Tight = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: ITEM_COUNT,
      maxTokens: tightBudget,
      defaultPackedSufficiency: false,
    });
    const p63NormalSecond = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: ITEM_COUNT,
      maxTokens: NORMAL_BUDGET,
      defaultPackedSufficiency: false,
    });
    expect(p63NormalFirst.items).toHaveLength(25);
    expect(p63Tight.items).toHaveLength(TIGHT_PREFIX_COUNT);
    expect(p63NormalSecond.items).toHaveLength(25);

    const mutationItems = makeItems(ITEM_COUNT);
    const mutationExplanation = referencePrefix(
      mutationItems,
      ITEM_COUNT,
    ).explanation;
    const staleContent = makeContent(3);
    const replacement =
      "Albatross renewal notice 03 replaced for registered address.";
    const mutationBase = makeBase(
      mutationItems,
      mutationExplanation,
      ITEM_COUNT,
    );
    const p74Before = finalizeAnyRecallResponse(mutationBase, {
      route: "single_scope",
      maxTokens: NORMAL_BUDGET,
    });
    mutationBase.items[3] = {
      ...mutationBase.items[3]!,
      content: replacement,
    };
    const p74After = finalizeAnyRecallResponse(mutationBase, {
      route: "single_scope",
      maxTokens: NORMAL_BUDGET,
    });
    expect(p74Before.response.fencedContext).toContain(staleContent);
    expect(p74After.response.items[3]?.content).toBe(replacement);
    expect(p74After.response.fencedContext).toContain(replacement);
    expect(p74After.response.fencedContext).not.toContain(staleContent);

    const mutationP63Base = makeBase(
      mutationItems,
      mutationExplanation,
      ITEM_COUNT,
    );
    const p63Before = finalizeRecallResponse({
      response: mutationP63Base,
      query: QUERY,
      k: ITEM_COUNT,
      maxTokens: NORMAL_BUDGET,
      defaultPackedSufficiency: false,
    });
    mutationP63Base.items[3] = {
      ...mutationP63Base.items[3]!,
      content: replacement,
    };
    const p63After = finalizeRecallResponse({
      response: mutationP63Base,
      query: QUERY,
      k: ITEM_COUNT,
      maxTokens: NORMAL_BUDGET,
      defaultPackedSufficiency: false,
    });
    expect(p63Before.fencedContext).toContain(staleContent);
    expect(p63After.items[3]?.content).toBe(replacement);
    expect(p63After.fencedContext).toContain(replacement);
    expect(p63After.fencedContext).not.toContain(staleContent);
  });

  test("26-item finalize calls stay under 25ms each with parity on tight prefix", () => {
    const items = makeItems(PERF_COUNT);
    const reference = referencePrefix(
      items.slice(0, PERF_PREFIX_COUNT),
      PERF_COUNT,
    );
    const tightBudget = reference.combinedTokens;
    expect(tightBudget).toBeGreaterThan(0);

    const p74Warm = finalizeAnyRecallResponse(
      makeBase(items, reference.explanation, PERF_COUNT),
      { route: "single_scope", maxTokens: tightBudget },
    );
    const p63Warm = finalizeRecallResponse({
      response: makeBase(items, reference.explanation, PERF_COUNT),
      query: QUERY,
      k: PERF_COUNT,
      maxTokens: tightBudget,
      defaultPackedSufficiency: false,
    });
    expect(p74Warm.response.items).toHaveLength(PERF_PREFIX_COUNT);
    expect(p63Warm.items).toHaveLength(PERF_PREFIX_COUNT);
    assertParity(p74Warm, p63Warm, tightBudget);

    const p74TightMs = measureMedianFinalizeMs(
      () => makeBase(items, reference.explanation, PERF_COUNT),
      (base) => {
        finalizeAnyRecallResponse(base, {
          route: "single_scope",
          maxTokens: tightBudget,
        });
      },
    );
    const p63TightMs = measureMedianFinalizeMs(
      () => makeBase(items, reference.explanation, PERF_COUNT),
      (base) => {
        finalizeRecallResponse({
          response: base,
          query: QUERY,
          k: PERF_COUNT,
          maxTokens: tightBudget,
          defaultPackedSufficiency: false,
        });
      },
    );
    const p74NormalMs = measureMedianFinalizeMs(
      () => makeBase(items, reference.explanation, PERF_COUNT),
      (base) => {
        finalizeAnyRecallResponse(base, {
          route: "single_scope",
          maxTokens: NORMAL_BUDGET,
        });
      },
    );
    const p63NormalMs = measureMedianFinalizeMs(
      () => makeBase(items, reference.explanation, PERF_COUNT),
      (base) => {
        finalizeRecallResponse({
          response: base,
          query: QUERY,
          k: PERF_COUNT,
          maxTokens: NORMAL_BUDGET,
          defaultPackedSufficiency: false,
        });
      },
    );
    expect(p74TightMs).toBeLessThan(25);
    expect(p63TightMs).toBeLessThan(25);
    expect(p74NormalMs).toBeLessThan(25);
    expect(p63NormalMs).toBeLessThan(25);
  });
});
