import { describe, expect, test } from "bun:test";

import { sha256Hex } from "../src/crypto.ts";
import {
  P78_SUPPORT_UNITS_SCHEMA,
  groupFactsIntoSpanSupportUnits,
  verifyChainQuoteProvenance,
  type ChainProvenanceResult,
  type GroundedRelationFact,
  type GroundedSupportUnit,
} from "../src/p78-support-units.ts";

const CONTENT_A = "Alpha met Beta in Paris. Alpha founded Gamma later.";
const QUOTE_A = "Alpha met Beta in Paris.";
const QUOTE_A_START = CONTENT_A.indexOf(QUOTE_A);
const QUOTE_A_END = QUOTE_A_START + QUOTE_A.length;

const CONTENT_B = "Gamma is headquartered in Lyon.";
const QUOTE_B = "Gamma is headquartered in Lyon.";
const QUOTE_B_START = CONTENT_B.indexOf(QUOTE_B);
const QUOTE_B_END = QUOTE_B_START + QUOTE_B.length;

function fact(overrides: Partial<GroundedRelationFact> = {}): GroundedRelationFact {
  return {
    subject: "Alpha",
    predicate: "met",
    object: "Beta",
    evidenceId: "ev-1",
    scopeId: "scope-1",
    revisionHash: "rev-1",
    spanStart: QUOTE_A_START,
    spanEnd: QUOTE_A_END,
    quote: QUOTE_A,
    ...overrides,
  };
}

function unitFor(
  evidenceId: string,
  revisionHash: string,
  spanStart: number,
  spanEnd: number,
  quote: string,
): GroundedSupportUnit {
  const [unit] = groupFactsIntoSpanSupportUnits([
    fact({ evidenceId, revisionHash, spanStart, spanEnd, quote }),
  ]);
  if (unit === undefined) throw new Error("expected one support unit");
  return unit;
}

describe("groupFactsIntoSpanSupportUnits", () => {
  test("groups facts sharing an exact span key into one unit", () => {
    const units = groupFactsIntoSpanSupportUnits([
      fact(),
      fact({ subject: "Alpha", predicate: "visited", object: "Paris" }),
    ]);

    expect(units).toHaveLength(1);
    const unit = units[0]!;
    expect(unit.syntheticPairwise).toBe(false);
    expect(unit.evidenceId).toBe("ev-1");
    expect(unit.scopeId).toBe("scope-1");
    expect(unit.revisionHash).toBe("rev-1");
    expect(unit.spanStart).toBe(QUOTE_A_START);
    expect(unit.spanEnd).toBe(QUOTE_A_END);
    expect(unit.quote).toBe(QUOTE_A);
    expect(unit.facts).toEqual([
      { subject: "Alpha", predicate: "met", object: "Beta" },
      { subject: "Alpha", predicate: "visited", object: "Paris" },
    ]);
    expect(unit.unitId).toBe(sha256Hex(JSON.stringify([
      "ev-1",
      "scope-1",
      "rev-1",
      QUOTE_A_START,
      QUOTE_A_END,
      QUOTE_A,
    ])));
    expect(unit.unitId).toMatch(/^[0-9a-f]{64}$/);
  });

  test("keeps distinct spans in distinct units without synthetic pairwise units", () => {
    const units = groupFactsIntoSpanSupportUnits([
      fact(),
      fact({
        subject: "Gamma",
        predicate: "located_in",
        object: "Lyon",
        evidenceId: "ev-2",
        spanStart: QUOTE_B_START,
        spanEnd: QUOTE_B_END,
        quote: QUOTE_B,
      }),
    ]);

    expect(units).toHaveLength(2);
    expect(units.every((u) => u.syntheticPairwise === false)).toBe(true);
    expect(new Set(units.map((u) => u.unitId)).size).toBe(2);
  });

  test("is deterministic and order independent", () => {
    const a = fact();
    const b = fact({
      subject: "Alpha",
      predicate: "visited",
      object: "Paris",
    });
    const c = fact({ evidenceId: "ev-2", spanStart: 0, spanEnd: QUOTE_B.length, quote: QUOTE_B });
    const forward = groupFactsIntoSpanSupportUnits([a, b, c]);
    const reversed = groupFactsIntoSpanSupportUnits([c, b, a]);
    expect(forward).toEqual(reversed);
  });

  test("deduplicates identical fact triples inside one unit", () => {
    const units = groupFactsIntoSpanSupportUnits([fact(), fact()]);
    expect(units).toHaveLength(1);
    expect(units[0]!.facts).toHaveLength(1);
  });
});

describe("verifyChainQuoteProvenance", () => {
  const liveEvidence = {
    "ev-1": { revisionHash: "rev-1", content: CONTENT_A },
    "ev-2": { revisionHash: "rev-2", content: CONTENT_B },
  };

  test("verifies every hop against a live quote and matching revision", () => {
    const chain = [
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
      unitFor("ev-2", "rev-2", QUOTE_B_START, QUOTE_B_END, QUOTE_B),
    ];
    const result: ChainProvenanceResult = verifyChainQuoteProvenance(chain, liveEvidence);
    expect(result.schema).toBe(P78_SUPPORT_UNITS_SCHEMA);
    expect(result.complete).toBe(true);
    expect(result.brokenHopIndices).toEqual([]);
    expect(result.verifiedHopCount).toBe(2);
    expect(result.reasons).toEqual([]);
  });

  test("accepts a quote present in content when the span slice does not align", () => {
    const chain = [unitFor("ev-1", "rev-1", 0, 3, QUOTE_A)];
    const result = verifyChainQuoteProvenance(chain, liveEvidence);
    expect(result.complete).toBe(true);
    expect(result.verifiedHopCount).toBe(1);
  });

  test("marks missing evidence, withdrawn evidence and revision mismatch as broken", () => {
    const chain = [
      unitFor("ev-missing", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
      unitFor("ev-2", "rev-1", QUOTE_B_START, QUOTE_B_END, QUOTE_B),
    ];
    const result = verifyChainQuoteProvenance(chain, {
      "ev-1": { revisionHash: "rev-1", content: CONTENT_A, withdrawn: true },
      "ev-2": { revisionHash: "rev-2", content: CONTENT_B },
    });
    expect(result.complete).toBe(false);
    expect(result.brokenHopIndices).toEqual([0, 1, 2]);
    expect(result.verifiedHopCount).toBe(0);
    expect(result.reasons.length).toBeGreaterThanOrEqual(3);
  });

  test("breaks a middle hop when its quote no longer matches content", () => {
    const chain = [
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
      unitFor("ev-2", "rev-2", 0, QUOTE_B.length, "Gamma is headquartered in Nice."),
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
    ];
    // Use two distinct evidence records to ensure index 1 is checked carefully.
    const evidence = {
      ...liveEvidence,
      "ev-3": { revisionHash: "rev-3", content: CONTENT_B },
    };
    const chain3 = [
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
      unitFor("ev-3", "rev-3", 0, QUOTE_B.length, "Gamma is headquartered in Nice."),
      unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, QUOTE_A),
    ];
    const result = verifyChainQuoteProvenance(chain3, evidence);
    expect(result.complete).toBe(false);
    expect(result.brokenHopIndices).toEqual([1]);
    expect(result.verifiedHopCount).toBe(2);
    // keep original chain referenced too
    expect(verifyChainQuoteProvenance(chain, liveEvidence).brokenHopIndices).toEqual([1]);
  });

  test("rejects an empty quote and an empty chain", () => {
    const chain = [unitFor("ev-1", "rev-1", QUOTE_A_START, QUOTE_A_END, "")];
    const result = verifyChainQuoteProvenance(chain, liveEvidence);
    expect(result.complete).toBe(false);
    expect(result.brokenHopIndices).toEqual([0]);

    const empty = verifyChainQuoteProvenance([], liveEvidence);
    expect(empty.complete).toBe(false);
    expect(empty.brokenHopIndices).toEqual([]);
    expect(empty.verifiedHopCount).toBe(0);
  });
});
