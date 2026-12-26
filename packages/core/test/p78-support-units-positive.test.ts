/**
 * Independent positive control for grounded support units and chain provenance.
 *
 * Imports only the frozen consumer surface from `../src/p78-support-units.ts`
 * and checks two positive paths:
 * 1. Multiple grounded relation facts from one source span collapse into a
 *    single `GroundedSupportUnit` with `syntheticPairwise: false`.
 * 2. A three-hop chain verifies every hop against live verbatim quotes and
 *    current, active revisions, yielding `complete: true`,
 *    `verifiedHopCount: 3`, and an empty `brokenHopIndices` list.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_SUPPORT_UNITS_SCHEMA,
  groupFactsIntoSpanSupportUnits,
  verifyChainQuoteProvenance,
  type ChainProvenanceResult,
  type GroundedRelationFact,
  type GroundedSupportUnit,
} from "../src/p78-support-units.ts";

const SCOPE_ID = "scope:provenance-ledger";

interface SpanBounds {
  spanStart: number;
  spanEnd: number;
}

function spanBoundsFor(content: string, quote: string): SpanBounds {
  const spanStart = content.indexOf(quote);
  if (spanStart < 0) {
    throw new Error(`Expected quote to appear verbatim in content: ${quote}`);
  }
  return { spanStart, spanEnd: spanStart + quote.length };
}

function groundedFact(
  content: string,
  spec: {
    subject: string;
    predicate: string;
    object: string;
    evidenceId: string;
    scopeId: string;
    revisionHash: string;
    quote: string;
  },
): GroundedRelationFact {
  return {
    ...spec,
    ...spanBoundsFor(content, spec.quote),
  };
}

function singleSupportUnit(facts: readonly GroundedRelationFact[]): GroundedSupportUnit {
  const units = groupFactsIntoSpanSupportUnits(facts);
  expect(units).toHaveLength(1);
  const unit = units[0];
  expect(unit).toBeDefined();
  return unit as GroundedSupportUnit;
}

const MERGED_CONTENT =
  "Acme Assembly fabricates turbine housings from titanium blanks, and operates a Bremen plant.";
const MERGED_QUOTE =
  "Acme Assembly fabricates turbine housings from titanium blanks, and operates a Bremen plant.";

const MERGED_FACTS: readonly GroundedRelationFact[] = [
  groundedFact(MERGED_CONTENT, {
    subject: "Acme Assembly",
    predicate: "fabricates",
    object: "turbine housings",
    evidenceId: "ev:merged-span",
    scopeId: SCOPE_ID,
    revisionHash: "rev:merged-span:3",
    quote: MERGED_QUOTE,
  }),
  groundedFact(MERGED_CONTENT, {
    subject: "Acme Assembly",
    predicate: "operates",
    object: "Bremen plant",
    evidenceId: "ev:merged-span",
    scopeId: SCOPE_ID,
    revisionHash: "rev:merged-span:3",
    quote: MERGED_QUOTE,
  }),
];

const SPLIT_CONTENT =
  "Northwind Traders supplies titanium blanks. Turbine housings are inspected in Rotterdam.";
const SPLIT_QUOTE_ONE = "Northwind Traders supplies titanium blanks.";
const SPLIT_QUOTE_TWO = "Turbine housings are inspected in Rotterdam.";

const SPLIT_FACTS: readonly GroundedRelationFact[] = [
  groundedFact(SPLIT_CONTENT, {
    subject: "Northwind Traders",
    predicate: "supplies",
    object: "titanium blanks",
    evidenceId: "ev:split-spans",
    scopeId: SCOPE_ID,
    revisionHash: "rev:split-spans:5",
    quote: SPLIT_QUOTE_ONE,
  }),
  groundedFact(SPLIT_CONTENT, {
    subject: "Turbine housings",
    predicate: "inspected_in",
    object: "Rotterdam",
    evidenceId: "ev:split-spans",
    scopeId: SCOPE_ID,
    revisionHash: "rev:split-spans:5",
    quote: SPLIT_QUOTE_TWO,
  }),
];

const HOP_ONE_CONTENT =
  "Northwind Traders supplies titanium blanks to Acme Assembly.";
const HOP_ONE_QUOTE = "Northwind Traders supplies titanium blanks to Acme Assembly.";
const HOP_ONE_REVISION = "rev:hop-1:7";

const HOP_TWO_CONTENT =
  "Acme Assembly fabricates turbine housings from titanium blanks, and operates a Bremen plant.";
const HOP_TWO_QUOTE =
  "Acme Assembly fabricates turbine housings from titanium blanks, and operates a Bremen plant.";
const HOP_TWO_REVISION = "rev:hop-2:4";

const HOP_THREE_CONTENT =
  "Turbine housings are inspected at the Rotterdam depot before shipment.";
const HOP_THREE_QUOTE =
  "Turbine housings are inspected at the Rotterdam depot before shipment.";
const HOP_THREE_REVISION = "rev:hop-3:2";

const HOP_ONE_UNIT = singleSupportUnit([
  groundedFact(HOP_ONE_CONTENT, {
    subject: "Northwind Traders",
    predicate: "supplies",
    object: "titanium blanks",
    evidenceId: "ev:hop-1",
    scopeId: SCOPE_ID,
    revisionHash: HOP_ONE_REVISION,
    quote: HOP_ONE_QUOTE,
  }),
]);

const HOP_TWO_UNIT = singleSupportUnit([
  groundedFact(HOP_TWO_CONTENT, {
    subject: "Acme Assembly",
    predicate: "fabricates",
    object: "turbine housings",
    evidenceId: "ev:hop-2",
    scopeId: SCOPE_ID,
    revisionHash: HOP_TWO_REVISION,
    quote: HOP_TWO_QUOTE,
  }),
  groundedFact(HOP_TWO_CONTENT, {
    subject: "Acme Assembly",
    predicate: "operates",
    object: "Bremen plant",
    evidenceId: "ev:hop-2",
    scopeId: SCOPE_ID,
    revisionHash: HOP_TWO_REVISION,
    quote: HOP_TWO_QUOTE,
  }),
]);

const HOP_THREE_UNIT = singleSupportUnit([
  groundedFact(HOP_THREE_CONTENT, {
    subject: "Turbine housings",
    predicate: "inspected_at",
    object: "Rotterdam depot",
    evidenceId: "ev:hop-3",
    scopeId: SCOPE_ID,
    revisionHash: HOP_THREE_REVISION,
    quote: HOP_THREE_QUOTE,
  }),
]);

const ACTIVE_EVIDENCE: Readonly<
  Record<string, { revisionHash: string; content: string; withdrawn?: boolean }>
> = {
  "ev:hop-1": {
    revisionHash: HOP_ONE_REVISION,
    content: HOP_ONE_CONTENT,
    withdrawn: false,
  },
  "ev:hop-2": {
    revisionHash: HOP_TWO_REVISION,
    content: HOP_TWO_CONTENT,
  },
  "ev:hop-3": {
    revisionHash: HOP_THREE_REVISION,
    content: HOP_THREE_CONTENT,
    withdrawn: false,
  },
};

describe("p78 support units positive control", () => {
  test("groups multiple facts from one source span into one grounded support unit", () => {
    expect(P78_SUPPORT_UNITS_SCHEMA).toBe("cortex/p78-support-units@1");

    const units = groupFactsIntoSpanSupportUnits(MERGED_FACTS);
    expect(units).toHaveLength(1);

    const unit = units[0] as GroundedSupportUnit;
    expect(typeof unit.unitId).toBe("string");
    expect(unit.unitId.length).toBeGreaterThan(0);
    expect(unit.evidenceId).toBe("ev:merged-span");
    expect(unit.scopeId).toBe(SCOPE_ID);
    expect(unit.revisionHash).toBe("rev:merged-span:3");
    expect(unit.spanStart).toBe(0);
    expect(unit.spanEnd).toBe(MERGED_QUOTE.length);
    expect(unit.quote).toBe(MERGED_QUOTE);
    expect(MERGED_CONTENT.slice(unit.spanStart, unit.spanEnd)).toBe(MERGED_QUOTE);
    expect(unit.syntheticPairwise).toBe(false);
    expect(unit.facts).toEqual([
      {
        subject: "Acme Assembly",
        predicate: "fabricates",
        object: "turbine housings",
      },
      {
        subject: "Acme Assembly",
        predicate: "operates",
        object: "Bremen plant",
      },
    ]);
  });

  test("keeps separate source spans as distinct grounded support units", () => {
    const units = groupFactsIntoSpanSupportUnits(SPLIT_FACTS);
    expect(units).toHaveLength(2);

    const expectedSpanOne = spanBoundsFor(SPLIT_CONTENT, SPLIT_QUOTE_ONE);
    const expectedSpanTwo = spanBoundsFor(SPLIT_CONTENT, SPLIT_QUOTE_TWO);

    const first = units.find((unit) => unit.spanStart === expectedSpanOne.spanStart);
    const second = units.find((unit) => unit.spanStart === expectedSpanTwo.spanStart);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.spanEnd).toBe(expectedSpanOne.spanEnd);
    expect(second?.spanEnd).toBe(expectedSpanTwo.spanEnd);
    expect(first?.quote).toBe(SPLIT_QUOTE_ONE);
    expect(second?.quote).toBe(SPLIT_QUOTE_TWO);
    expect(first?.facts).toEqual([
      {
        subject: "Northwind Traders",
        predicate: "supplies",
        object: "titanium blanks",
      },
    ]);
    expect(second?.facts).toEqual([
      {
        subject: "Turbine housings",
        predicate: "inspected_in",
        object: "Rotterdam",
      },
    ]);
    expect(first?.syntheticPairwise).toBe(false);
    expect(second?.syntheticPairwise).toBe(false);
    expect(first?.unitId).not.toBe(second?.unitId);
  });

  test("traces every hop of a three-hop chain to live verbatim quotes and active revisions", () => {
    const chainUnits: readonly GroundedSupportUnit[] = [
      HOP_ONE_UNIT,
      HOP_TWO_UNIT,
      HOP_THREE_UNIT,
    ];

    expect(chainUnits).toHaveLength(3);
    expect(HOP_TWO_UNIT.facts).toHaveLength(2);
    expect(HOP_TWO_UNIT.syntheticPairwise).toBe(false);

    for (const unit of chainUnits) {
      const live = ACTIVE_EVIDENCE[unit.evidenceId];
      expect(live).toBeDefined();
      expect(live?.withdrawn ?? false).toBe(false);
      expect(live?.revisionHash).toBe(unit.revisionHash);
      expect(live?.content).toContain(unit.quote);
      expect(live?.content.slice(unit.spanStart, unit.spanEnd)).toBe(unit.quote);
    }

    const result: ChainProvenanceResult = verifyChainQuoteProvenance(
      chainUnits,
      ACTIVE_EVIDENCE,
    );

    expect(result.schema).toBe(P78_SUPPORT_UNITS_SCHEMA);
    expect(result.schema).toBe("cortex/p78-support-units@1");
    expect(result.complete).toBe(true);
    expect(result.verifiedHopCount).toBe(3);
    expect(result.brokenHopIndices).toEqual([]);
    expect(Array.isArray(result.reasons)).toBe(true);
  });
});
