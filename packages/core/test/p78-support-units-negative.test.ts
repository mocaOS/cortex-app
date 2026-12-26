/**
 * Independent negative/failure controls for p78 support-unit quote provenance.
 *
 * Imports only the frozen contract from "../src/p78-support-units.ts".
 * A healthy 3-hop chain is first shown to be complete, then the single middle
 * hop (index 1) is broken by corrupting its quote, withdrawing its active
 * evidence, mismatching its revision hash, and removing its active evidence.
 * Every failure must return complete: false with brokenHopIndices: [1], never
 * an incomplete result reported as passing.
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

const SCOPE_ID = "scope:p78-support-units-negative";

type ActiveEvidenceEntry = {
  revisionHash: string;
  content: string;
  withdrawn?: boolean;
};

type ActiveEvidenceMap = Readonly<Record<string, ActiveEvidenceEntry>>;

const HOP_SPECS = [
  {
    evidenceId: "ev:p78-hop-01",
    revisionHash: "sha256:rev-hop-01",
    subject: "alpha",
    predicate: "transfers_custody_to",
    object: "bravo",
    quote: "Alpha transfers custody of the ledger to Bravo on the first of May.",
  },
  {
    evidenceId: "ev:p78-hop-02",
    revisionHash: "sha256:rev-hop-02",
    subject: "bravo",
    predicate: "assigns_audit_duty_to",
    object: "charlie",
    quote: "Bravo assigns the ledger audit duty to Charlie on the second of May.",
  },
  {
    evidenceId: "ev:p78-hop-03",
    revisionHash: "sha256:rev-hop-03",
    subject: "charlie",
    predicate: "records_settlement_for",
    object: "delta",
    quote: "Charlie records the final settlement entry for Delta on the third of May.",
  },
] as const;

function buildHealthyThreeHopChain(): {
  facts: GroundedRelationFact[];
  units: GroundedSupportUnit[];
  activeEvidence: ActiveEvidenceMap;
} {
  const facts: GroundedRelationFact[] = [];
  const activeEvidence: Record<string, ActiveEvidenceEntry> = {};

  HOP_SPECS.forEach((spec, index) => {
    // Increasing spanStart keeps hop order stable under span-key grouping too.
    const prefix = `${"H".repeat(index + 1)} `;
    const suffix = ` End of hop ${index + 1}.`;
    const spanStart = prefix.length;
    const spanEnd = spanStart + spec.quote.length;

    facts.push({
      subject: spec.subject,
      predicate: spec.predicate,
      object: spec.object,
      evidenceId: spec.evidenceId,
      scopeId: SCOPE_ID,
      revisionHash: spec.revisionHash,
      spanStart,
      spanEnd,
      quote: spec.quote,
    });

    activeEvidence[spec.evidenceId] = {
      revisionHash: spec.revisionHash,
      content: `${prefix}${spec.quote}${suffix}`,
    };
  });

  const grouped = groupFactsIntoSpanSupportUnits(facts);
  const byEvidenceId = new Map(
    grouped.map((unit) => [unit.evidenceId, unit] as const),
  );
  const units = facts.map((fact) => {
    const unit = byEvidenceId.get(fact.evidenceId);
    if (!unit) {
      throw new Error(`missing support unit for ${fact.evidenceId}`);
    }
    return unit;
  });

  return { facts, units, activeEvidence };
}

function requireMiddleEvidence(
  activeEvidence: ActiveEvidenceMap,
): { evidenceId: string; entry: ActiveEvidenceEntry } {
  const evidenceId = HOP_SPECS[1].evidenceId;
  const entry = activeEvidence[evidenceId];
  if (!entry) {
    throw new Error(`missing active evidence fixture for ${evidenceId}`);
  }
  return { evidenceId, entry };
}

function assertBrokenMiddleHop(result: ChainProvenanceResult): void {
  expect(result.schema).toBe(P78_SUPPORT_UNITS_SCHEMA);
  expect(result.complete).toBe(false);
  expect(result.complete).not.toBe(true);
  expect(result.brokenHopIndices).toEqual([1]);
  expect(result.verifiedHopCount).toBeLessThan(3);
  expect(result.reasons.length).toBeGreaterThan(0);
}

describe("p78 support-units independent negative controls", () => {
  test("healthy 3-hop baseline is complete so middle-hop failures are not vacuous", () => {
    const { facts, units, activeEvidence } = buildHealthyThreeHopChain();

    expect(facts).toHaveLength(3);
    expect(units).toHaveLength(3);
    units.forEach((unit, index) => {
      const spec = HOP_SPECS[index]!;
      expect(unit.syntheticPairwise).toBe(false);
      expect(unit.evidenceId).toBe(spec.evidenceId);
      expect(unit.scopeId).toBe(SCOPE_ID);
      expect(unit.revisionHash).toBe(spec.revisionHash);
      expect(unit.quote).toBe(spec.quote);
      expect(unit.facts).toEqual([
        { subject: spec.subject, predicate: spec.predicate, object: spec.object },
      ]);
    });

    const result = verifyChainQuoteProvenance(units, activeEvidence);
    expect(result.schema).toBe(P78_SUPPORT_UNITS_SCHEMA);
    expect(result.complete).toBe(true);
    expect(result.verifiedHopCount).toBe(3);
    expect(result.brokenHopIndices).toEqual([]);
  });

  test("corrupting the middle hop quote returns complete false and brokenHopIndices [1]", () => {
    const { units, activeEvidence } = buildHealthyThreeHopChain();
    expect(units).toHaveLength(3);

    const tamperedUnits: GroundedSupportUnit[] = units.map((unit, index) =>
      index === 1
        ? {
            ...unit,
            quote: "Corrupted middle quote that never appears in active evidence.",
          }
        : unit,
    );

    const result = verifyChainQuoteProvenance(tamperedUnits, activeEvidence);
    assertBrokenMiddleHop(result);
  });

  test("withdrawing the middle hop evidence returns complete false and brokenHopIndices [1]", () => {
    const { units, activeEvidence } = buildHealthyThreeHopChain();
    const { evidenceId, entry } = requireMiddleEvidence(activeEvidence);
    expect(entry.withdrawn).toBeUndefined();

    const withdrawnEvidence: ActiveEvidenceMap = {
      ...activeEvidence,
      [evidenceId]: {
        revisionHash: entry.revisionHash,
        content: entry.content,
        withdrawn: true,
      },
    };

    const result = verifyChainQuoteProvenance(units, withdrawnEvidence);
    assertBrokenMiddleHop(result);
  });

  test("mismatched middle hop revisionHash returns complete false and brokenHopIndices [1]", () => {
    const { units, activeEvidence } = buildHealthyThreeHopChain();
    const { evidenceId, entry } = requireMiddleEvidence(activeEvidence);
    const staleRevisionHash = "sha256:rev-hop-02-stale";

    expect(staleRevisionHash).not.toBe(entry.revisionHash);
    const mismatchedEvidence: ActiveEvidenceMap = {
      ...activeEvidence,
      [evidenceId]: {
        ...entry,
        revisionHash: staleRevisionHash,
      },
    };

    const result = verifyChainQuoteProvenance(units, mismatchedEvidence);
    assertBrokenMiddleHop(result);
  });

  test("missing middle hop active evidence returns complete false and brokenHopIndices [1]", () => {
    const { units, activeEvidence } = buildHealthyThreeHopChain();
    const { evidenceId } = requireMiddleEvidence(activeEvidence);

    const missingEvidence: Record<string, ActiveEvidenceEntry> = {
      ...activeEvidence,
    };
    delete missingEvidence[evidenceId];

    const result = verifyChainQuoteProvenance(units, missingEvidence);
    assertBrokenMiddleHop(result);
  });
});
