import { describe, expect, test } from "bun:test";

import {
  P74_ATOMIC_PROOF_SCHEMA,
  estimateProofUnitTokens,
  packAtomicProofUnits,
  type AtomicPackResult,
  type AtomicProofUnit,
} from "../src/p74-atomic-proof-packer.ts";

function makeProofUnit(overrides: Partial<AtomicProofUnit> & Pick<AtomicProofUnit, "id">): AtomicProofUnit {
  return {
    scopeId: "scope:p74-atomic-proof-positive",
    evidenceId: `evidence-${overrides.id}`,
    revision: "revision-1",
    sourceUri: "https://example.test/source",
    locatorLabel: "section-1",
    decisiveQuote: "The release train departs every Tuesday at 09:00 UTC.",
    claimText: "Releases depart on Tuesday mornings.",
    standing: "accepted",
    contestedAlternative: null,
    priorityScore: 0.9,
    ...overrides,
  };
}

function expectCompletePack(result: AtomicPackResult, maxTokens: number) {
  expect(result.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
  expect(result.complete).toBe(true);
  expect(result.withholdConfidentAnswer).toBe(false);
  expect(result.truncatedProofCount).toBe(0);
  expect(result.omittedIds).toEqual([]);
  expect(result.budgetTokens).toBeGreaterThanOrEqual(0);
  expect(result.usedTokens + result.reservedOverheadTokens).toBeLessThanOrEqual(maxTokens);
}

describe("atomic proof packer independent positive control", () => {
  test("exact-fit packs two complete proof units while reserving transport overhead", () => {
    const treating: AtomicProofUnit = makeProofUnit({
      id: "proof-treating",
      evidenceId: "ev-treating",
      decisiveQuote: "The release train departs every Tuesday at 09:00 UTC.",
      claimText: "Releases depart on Tuesday mornings.",
      priorityScore: 0.95,
    });
    const shipping: AtomicProofUnit = makeProofUnit({
      id: "proof-shipping",
      evidenceId: "ev-shipping",
      revision: "revision-2",
      decisiveQuote: "Artifacts are signed before the release train departs.",
      claimText: "Release artifacts are signed before departure.",
      priorityScore: 0.85,
    });
    const transportOverheadTokens = 37;
    const exactFitBudget =
      transportOverheadTokens +
      estimateProofUnitTokens(treating) +
      estimateProofUnitTokens(shipping);

    const result = packAtomicProofUnits([treating, shipping], {
      maxTokens: exactFitBudget,
      transportOverheadTokens,
    });

    expectCompletePack(result, exactFitBudget);
    expect(result.reservedOverheadTokens).toBe(transportOverheadTokens);
    expect(result.packed.map((unit) => unit.id)).toEqual(["proof-treating", "proof-shipping"]);
    expect(result.packed).toHaveLength(2);
    expect(result.usedTokens).toBe(
      estimateProofUnitTokens(treating) + estimateProofUnitTokens(shipping),
    );
  });

  test("contested proof unit with a complete contested alternative packs atomically as one unit", () => {
    const alternativeQuote = "The release train departs every Wednesday at 09:00 UTC.";
    const contestedUnit: AtomicProofUnit = makeProofUnit({
      id: "proof-contested-release-day",
      evidenceId: "ev-contested-primary",
      decisiveQuote: "The release train departs every Tuesday at 09:00 UTC.",
      claimText: "Releases depart on Tuesday mornings.",
      standing: "contested",
      priorityScore: 0.91,
      contestedAlternative: {
        beliefId: "belief-release-wednesday",
        text: `An opposing record states: ${alternativeQuote}`,
        evidenceId: "ev-contested-alternative",
        quote: alternativeQuote,
      },
    });
    const transportOverheadTokens = 19;
    const exactFitBudget = transportOverheadTokens + estimateProofUnitTokens(contestedUnit);

    const result = packAtomicProofUnits([contestedUnit], {
      maxTokens: exactFitBudget,
      transportOverheadTokens,
      requireCompleteConflictPairs: true,
    });

    expectCompletePack(result, exactFitBudget);
    expect(result.reservedOverheadTokens).toBe(transportOverheadTokens);
    expect(result.packed).toHaveLength(1);
    expect(result.packed[0]!.id).toBe("proof-contested-release-day");
    expect(result.packed[0]!.contestedAlternative).toEqual({
      beliefId: "belief-release-wednesday",
      text: `An opposing record states: ${alternativeQuote}`,
      evidenceId: "ev-contested-alternative",
      quote: alternativeQuote,
    });
    expect(result.packed[0]!.contestedAlternative?.quote).toBe(alternativeQuote);
    expect(result.packed[0]!.contestedAlternative?.text).toContain(alternativeQuote);
  });
});
