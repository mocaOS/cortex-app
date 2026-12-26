/**
 * Wave 74 — atomic proof-unit packing: overhead reservation, deterministic
 * priority order and complete conflict pairs.
 */

import { describe, expect, test } from "bun:test";

import { estimateTokensCount } from "../src/excerpt.ts";
import {
  P74_ATOMIC_PROOF_SCHEMA,
  estimateProofUnitTokens,
  packAtomicProofUnits,
  type AtomicProofUnit,
} from "../src/p74-atomic-proof-packer.ts";

function unit(
  id: string,
  overrides: Partial<AtomicProofUnit> = {},
): AtomicProofUnit {
  return {
    id,
    scopeId: "scope-core",
    evidenceId: `ev-${id}`,
    revision: `rev-${id}`,
    sourceUri: `upload://docs/${id}.md`,
    locatorLabel: `Section ${id}`,
    decisiveQuote: `Decisive quote for ${id}.`,
    claimText: `Claim supported by ${id}.`,
    standing: "supported",
    priorityScore: 10,
    ...overrides,
  };
}

function contestedUnit(
  id: string,
  overrides: Partial<AtomicProofUnit> = {},
): AtomicProofUnit {
  return unit(id, {
    standing: "contested",
    contestedAlternative: {
      beliefId: `belief-opp-${id}`,
      text: `Opposing claim for ${id}.`,
      evidenceId: `ev-opp-${id}`,
      quote: `Opposing quote for ${id}.`,
    },
    ...overrides,
  });
}

describe("estimateProofUnitTokens", () => {
  test("uses deterministic estimateTokensCount over the full serialized proof block", () => {
    const u = unit("a", { contestedAlternative: null });
    const serialized = JSON.stringify({
      id: u.id,
      scopeId: u.scopeId,
      evidenceId: u.evidenceId,
      revision: u.revision,
      sourceUri: u.sourceUri,
      locatorLabel: u.locatorLabel,
      decisiveQuote: u.decisiveQuote,
      claimText: u.claimText,
      standing: u.standing,
      priorityScore: u.priorityScore,
    });
    expect(estimateProofUnitTokens(u)).toBe(estimateTokensCount(serialized));
    expect(estimateProofUnitTokens(u)).toBe(estimateProofUnitTokens({ ...u }));
    const reordered: AtomicProofUnit = {
      priorityScore: u.priorityScore,
      standing: u.standing,
      claimText: u.claimText,
      decisiveQuote: u.decisiveQuote,
      locatorLabel: u.locatorLabel,
      sourceUri: u.sourceUri,
      revision: u.revision,
      evidenceId: u.evidenceId,
      scopeId: u.scopeId,
      id: u.id,
    };
    expect(estimateProofUnitTokens(reordered)).toBe(estimateProofUnitTokens(u));
  });

  test("counts every proof field and the contested alternative when present", () => {
    const base = contestedUnit("a");
    const cost = estimateProofUnitTokens(base);
    expect(
      estimateProofUnitTokens({ ...base, decisiveQuote: `${base.decisiveQuote} longer` }),
    ).toBeGreaterThan(cost);
    expect(
      estimateProofUnitTokens({ ...base, claimText: `${base.claimText} longer` }),
    ).toBeGreaterThan(cost);
    expect(
      estimateProofUnitTokens({ ...base, sourceUri: `${base.sourceUri}/longer` }),
    ).toBeGreaterThanOrEqual(cost);
    expect(
      estimateProofUnitTokens({ ...base, locatorLabel: `${base.locatorLabel} longer` }),
    ).toBeGreaterThanOrEqual(cost);
    expect(
      estimateProofUnitTokens({
        ...base,
        contestedAlternative: {
          ...base.contestedAlternative!,
          quote: "A much longer opposing quote spanning several extra tokens.",
        },
      }),
    ).toBeGreaterThan(cost);
    const withAlternative = unit("b", {
      contestedAlternative: base.contestedAlternative!,
    });
    const withoutAlternative = unit("b");
    expect(estimateProofUnitTokens(withAlternative)).toBeGreaterThan(
      estimateProofUnitTokens(withoutAlternative),
    );
  });
});

describe("packAtomicProofUnits", () => {
  test("packs empty input as complete with zero tokens", () => {
    const result = packAtomicProofUnits([], { maxTokens: 100 });
    expect(result).toEqual({
      schema: P74_ATOMIC_PROOF_SCHEMA,
      packed: [],
      omittedIds: [],
      truncatedProofCount: 0,
      budgetTokens: 100,
      reservedOverheadTokens: 0,
      usedTokens: 0,
      complete: true,
      withholdConfidentAnswer: false,
      reason: "ok",
    });
  });

  test("sorts by priority descending then id ascending without mutating input", () => {
    const units = [
      unit("c", { priorityScore: 5 }),
      unit("a", { priorityScore: 5 }),
      unit("b", { priorityScore: 9 }),
      unit("d", { priorityScore: 1 }),
    ];
    const before = units.map((u) => u.id);
    const total = units.reduce((sum, u) => sum + estimateProofUnitTokens(u), 0);
    const result = packAtomicProofUnits(units, { maxTokens: total });
    expect(result.packed.map((u) => u.id)).toEqual(["b", "a", "c", "d"]);
    expect(result.complete).toBe(true);
    expect(result.withholdConfidentAnswer).toBe(false);
    expect(result.reason).toBe("ok");
    expect(result.usedTokens).toBe(total);
    expect(result.truncatedProofCount).toBe(0);
    expect(units.map((u) => u.id)).toEqual(before);
  });

  test("reserves non-negative transport overhead before packing", () => {
    const u = unit("a");
    const cost = estimateProofUnitTokens(u);
    const overhead = 37;

    const exact = packAtomicProofUnits([u], {
      maxTokens: cost + overhead,
      transportOverheadTokens: overhead,
    });
    expect(exact.packed).toHaveLength(1);
    expect(exact.budgetTokens).toBe(cost + overhead);
    expect(exact.reservedOverheadTokens).toBe(overhead);
    expect(exact.usedTokens).toBe(cost);
    expect(exact.complete).toBe(true);
    expect(exact.withholdConfidentAnswer).toBe(false);
    expect(exact.reason).toBe("ok");

    const oneShort = packAtomicProofUnits([u], {
      maxTokens: cost + overhead - 1,
      transportOverheadTokens: overhead,
    });
    expect(oneShort.packed).toEqual([]);
    expect(oneShort.omittedIds).toEqual(["a"]);
    expect(oneShort.complete).toBe(false);
    expect(oneShort.withholdConfidentAnswer).toBe(true);
    expect(oneShort.reason).toBe("budget_below_single_proof");

    expect(() =>
      packAtomicProofUnits([u], {
        maxTokens: cost,
        transportOverheadTokens: -10,
      }),
    ).toThrow();
    expect(() =>
      packAtomicProofUnits([u], { maxTokens: 1.5 }),
    ).toThrow();
    expect(() =>
      packAtomicProofUnits([u, { ...u }], { maxTokens: cost * 2 }),
    ).toThrow();
  });

  test("omits whole units that do not fit and never truncates quotes", () => {
    const first = unit("a", { priorityScore: 20 });
    const second = unit("b", { priorityScore: 10 });
    const firstCost = estimateProofUnitTokens(first);
    const result = packAtomicProofUnits([first, second], {
      maxTokens: firstCost,
      transportOverheadTokens: 0,
    });
    expect(result.packed.map((u) => u.id)).toEqual(["a"]);
    expect(result.packed[0]).toEqual(first);
    expect(result.omittedIds).toEqual(["b"]);
    expect(result.usedTokens).toBe(firstCost);
    expect(result.truncatedProofCount).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("partial_omission");
  });

  test("packs complete contested pairs with both sides intact", () => {
    const u = contestedUnit("a");
    const cost = estimateProofUnitTokens(u);
    const result = packAtomicProofUnits([u], {
      maxTokens: cost,
      transportOverheadTokens: 0,
    });
    expect(result.packed).toHaveLength(1);
    expect(result.packed[0]).toEqual(u);
    expect(result.packed[0]?.contestedAlternative).toEqual(u.contestedAlternative);
    expect(result.complete).toBe(true);
    expect(result.reason).toBe("ok");
  });

  test("rejects contested units with missing or empty opposing quote", () => {
    const missing = contestedUnit("a", { contestedAlternative: null });
    const empty = contestedUnit("b", {
      contestedAlternative: {
        beliefId: "belief-opp-b",
        text: "Opposing claim",
        evidenceId: "ev-opp-b",
        quote: "   ",
      },
    });
    const valid = unit("c");
    const result = packAtomicProofUnits([missing, empty, valid], {
      maxTokens: 10_000,
    });
    expect(result.packed.map((u) => u.id)).toEqual(["c"]);
    expect(result.omittedIds).toEqual(["a", "b"]);
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
    expect(result.truncatedProofCount).toBe(2);
  });

  test("empty decisive quote is rejected as an incomplete conflict bundle", () => {
    const empty = unit("a", { decisiveQuote: "" });
    const whitespace = unit("b", { decisiveQuote: " \t\n " });
    const result = packAtomicProofUnits([empty, whitespace], {
      maxTokens: 10_000,
    });
    expect(result.packed).toEqual([]);
    expect(result.omittedIds).toEqual(["a", "b"]);
    expect(result.usedTokens).toBe(0);
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
    expect(result.truncatedProofCount).toBe(2);
  });

  test("requireCompleteConflictPairs false admits contested units without an alternative", () => {
    const bare = contestedUnit("a", { contestedAlternative: null });
    const result = packAtomicProofUnits([bare], {
      maxTokens: estimateProofUnitTokens(bare),
      requireCompleteConflictPairs: false,
    });
    expect(result.packed.map((u) => u.id)).toEqual(["a"]);
    expect(result.packed[0]?.contestedAlternative).toBeNull();
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
    expect(result.truncatedProofCount).toBe(1);
  });

  test("omits malformed units and sorts omitted ids ascending", () => {
    const good = unit("good");
    const badRevision = unit("z-bad-revision", { revision: "" });
    const badScore = unit("a-bad-score", { priorityScore: Number.NaN });
    const result = packAtomicProofUnits([good, badRevision, badScore], {
      maxTokens: estimateProofUnitTokens(good) + 100,
    });
    expect(result.packed.map((u) => u.id)).toEqual(["good"]);
    expect(result.omittedIds).toEqual(["a-bad-score", "z-bad-revision"]);
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.truncatedProofCount).toBe(2);
  });

  test("zero available budget yields budget_below_single_proof", () => {
    const u = unit("a");
    const result = packAtomicProofUnits([u], {
      maxTokens: 20,
      transportOverheadTokens: 50,
    });
    expect(result.reservedOverheadTokens).toBe(50);
    expect(result.budgetTokens).toBe(20);
    expect(result.usedTokens).toBe(0);
    expect(result.packed).toEqual([]);
    expect(result.omittedIds).toEqual(["a"]);
    expect(result.truncatedProofCount).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("budget_below_single_proof");
  });
});
