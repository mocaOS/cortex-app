/**
 * Independent negative/failure controls for the atomic proof packer.
 *
 * These cases prove packAtomicProofUnits never truncates a proof to fit a
 * budget that is one token short, never treats an empty decisive quote as a
 * confident proof, and withholds confidence when a contested unit lacks a
 * complete opposing conflict bundle.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_ATOMIC_PROOF_SCHEMA,
  estimateProofUnitTokens,
  packAtomicProofUnits,
  type AtomicPackOptions,
  type AtomicPackResult,
  type AtomicProofUnit,
} from "../src/p74-atomic-proof-packer.ts";

const SCOPE = "scope:proof-negative";
const OVERHEAD = 48;

function makeUnit(overrides: Partial<AtomicProofUnit> = {}): AtomicProofUnit {
  return {
    id: "proof-unit-1",
    scopeId: SCOPE,
    evidenceId: "evidence-1",
    revision: "revision-1",
    sourceUri: "https://example.test/policy#renewal",
    locatorLabel: "Section 4.2",
    decisiveQuote:
      "Renewal requires written notice at least thirty days before the term ends.",
    claimText: "Renewal requires 30 days written notice.",
    standing: "supported",
    priorityScore: 0.95,
    ...overrides,
  };
}

function pack(
  units: readonly AtomicProofUnit[],
  options: AtomicPackOptions,
): AtomicPackResult {
  return packAtomicProofUnits(units, options);
}

describe("packAtomicProofUnits negative controls", () => {
  test("one token short of a single complete proof packs nothing and truncates no proof", () => {
    const unit = makeUnit();
    const unitTokens = estimateProofUnitTokens(unit);
    const exactFitMaxTokens = unitTokens + OVERHEAD;
    const oneTokenShortMaxTokens = exactFitMaxTokens - 1;

    const exactFit = pack([unit], {
      maxTokens: exactFitMaxTokens,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });
    expect(exactFit.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(exactFit.packed.map((entry) => entry.id)).toEqual([unit.id]);

    const short = pack([unit], {
      maxTokens: oneTokenShortMaxTokens,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });

    expect(short.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(short.packed).toEqual([]);
    expect(short.truncatedProofCount).toBe(1);
    expect(short.complete).toBe(false);
    expect(short.withholdConfidentAnswer).toBe(true);
    expect(short.reason).toBe("budget_below_single_proof");
  });

  test("a unit with an empty decisive quote is not packed as a confident proof", () => {
    const unit = makeUnit({
      id: "proof-unit-empty-quote",
      decisiveQuote: "",
    });

    const result = pack([unit], {
      maxTokens: estimateProofUnitTokens(unit) + OVERHEAD + 256,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });

    expect(result.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(result.withholdConfidentAnswer).toBe(true);
  });

  test("a contested unit missing its contested alternative withholds confidence", () => {
    const unit = makeUnit({
      id: "proof-unit-contested-missing-alt",
      standing: "contested",
    });

    const result = pack([unit], {
      maxTokens: estimateProofUnitTokens(unit) + OVERHEAD + 256,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });

    expect(result.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
  });

  test("a contested unit with a null contested alternative withholds confidence", () => {
    const unit = makeUnit({
      id: "proof-unit-contested-null-alt",
      standing: "contested",
      contestedAlternative: null,
    });

    const result = pack([unit], {
      maxTokens: estimateProofUnitTokens(unit) + OVERHEAD + 256,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });

    expect(result.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
  });

  test("a contested unit with an empty alternative quote withholds confidence", () => {
    const unit = makeUnit({
      id: "proof-unit-contested-empty-alt-quote",
      standing: "contested",
      contestedAlternative: {
        beliefId: "belief-opposing-1",
        text: "Renewal is automatic unless cancelled within seven days.",
        evidenceId: "evidence-opposing-1",
        quote: "",
      },
    });

    const result = pack([unit], {
      maxTokens: estimateProofUnitTokens(unit) + OVERHEAD + 256,
      transportOverheadTokens: OVERHEAD,
      requireCompleteConflictPairs: true,
    });

    expect(result.schema).toBe(P74_ATOMIC_PROOF_SCHEMA);
    expect(result.withholdConfidentAnswer).toBe(true);
    expect(result.reason).toBe("conflict_pair_incomplete");
  });
});
