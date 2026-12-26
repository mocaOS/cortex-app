/**
 * Independent negative/failure controls for legacy string quote projection.
 *
 * These cases prove projectLegacyStringQuotes refuses to guess an attribution
 * when the stored legacy quote text is ambiguous, belongs only to a withdrawn
 * parent, or appears only in another scope. They also prove the projection is
 * a pure read over its inputs.
 */

import { describe, expect, test } from "bun:test";

import {
  projectLegacyStringQuotes,
  type LegacyParentView,
  type LegacyQuoteProjection,
} from "../src/p74-legacy-quotes.ts";

const SCOPE = "scope:legacy-negative";

describe("projectLegacyStringQuotes negative controls", () => {
  test("same quote text in two active parents is legacy_ambiguous and picks no parent", () => {
    const quote = "The board approved the revised retention schedule.";
    const parents: LegacyParentView[] = [
      {
        evidenceId: "ev-active-a",
        scopeId: SCOPE,
        content: `Minutes A: ${quote} Implementation starts Monday.`,
        contentHash: "hash-active-a",
        active: true,
      },
      {
        evidenceId: "ev-active-b",
        scopeId: SCOPE,
        content: `Minutes B: ${quote} Implementation starts Friday.`,
        contentHash: "hash-active-b",
        active: true,
      },
    ];

    const projections: LegacyQuoteProjection[] = projectLegacyStringQuotes(
      [quote],
      parents,
      SCOPE,
    );

    expect(projections).toHaveLength(1);
    const projection = projections[0]!;
    expect(projection.quote).toBe(quote);
    expect(projection.status).toBe("legacy_ambiguous");
    expect(projection.matchedEvidenceId).toBeNull();
    expect(projection.candidateEvidenceIds).toHaveLength(2);
    expect([...projection.candidateEvidenceIds].sort()).toEqual([
      "ev-active-a",
      "ev-active-b",
    ]);
    expect(projection.verifiedAt).toBeNull();
  });

  test("quote present only in a withdrawn parent is parent_withdrawn and unmatched", () => {
    const quote = "Shipment deferral was authorized for vendor invoices.";
    const parents: LegacyParentView[] = [
      {
        evidenceId: "ev-withdrawn",
        scopeId: SCOPE,
        content: `Withdrawn memo: ${quote} Effective immediately.`,
        contentHash: "hash-withdrawn",
        active: false,
      },
      {
        evidenceId: "ev-active-unrelated",
        scopeId: SCOPE,
        content: "Active memo discussing warehouse staffing only.",
        contentHash: "hash-active-unrelated",
        active: true,
      },
    ];

    const projections: LegacyQuoteProjection[] = projectLegacyStringQuotes(
      [quote],
      parents,
      SCOPE,
    );

    expect(projections).toHaveLength(1);
    const projection = projections[0]!;
    expect(projection.quote).toBe(quote);
    expect(projection.status).toBe("parent_withdrawn");
    expect(projection.matchedEvidenceId).toBeNull();
    expect(projection.verifiedAt).toBeNull();
  });

  test("quote present only in another scope is legacy_unverified and unmatched", () => {
    const quote = "Quarterly audit fees were capped at ten thousand dollars.";
    const parents: LegacyParentView[] = [
      {
        evidenceId: "ev-other-scope",
        scopeId: "scope:other",
        content: `Other scope record: ${quote} Reimbursement is pending.`,
        contentHash: "hash-other-scope",
        active: true,
      },
      {
        evidenceId: "ev-this-scope-unrelated",
        scopeId: SCOPE,
        content: "This scope record mentions only travel booking rules.",
        contentHash: "hash-this-scope-unrelated",
        active: true,
      },
    ];

    const projections: LegacyQuoteProjection[] = projectLegacyStringQuotes(
      [quote],
      parents,
      SCOPE,
    );

    expect(projections).toHaveLength(1);
    const projection = projections[0]!;
    expect(projection.quote).toBe(quote);
    expect(projection.status).toBe("legacy_unverified");
    expect(projection.matchedEvidenceId).toBeNull();
    expect(projection.verifiedAt).toBeNull();
  });

  test("does not mutate raw quote arrays, parent arrays, or parent objects", () => {
    const rawQuotes = [
      "shared phrase for two active parents",
      "withdrawn-only phrase",
      "other-scope-only phrase",
      "phrase absent everywhere",
    ];
    const parents: LegacyParentView[] = [
      {
        evidenceId: "ev-a",
        scopeId: SCOPE,
        content: "First parent contains shared phrase for two active parents.",
        contentHash: "hash-a",
        active: true,
      },
      {
        evidenceId: "ev-b",
        scopeId: SCOPE,
        content: "Second parent contains shared phrase for two active parents.",
        contentHash: "hash-b",
        active: true,
      },
      {
        evidenceId: "ev-c",
        scopeId: SCOPE,
        content: "Withdrawn parent contains withdrawn-only phrase.",
        contentHash: "hash-c",
        active: false,
      },
      {
        evidenceId: "ev-d",
        scopeId: "scope:elsewhere",
        content: "Foreign parent contains other-scope-only phrase.",
        contentHash: "hash-d",
        active: true,
      },
    ];

    const rawQuotesSnapshot = JSON.stringify(rawQuotes);
    const parentsSnapshot = JSON.stringify(parents);

    Object.freeze(rawQuotes);
    Object.freeze(parents);
    for (const parent of parents) {
      Object.freeze(parent);
    }

    const projections = projectLegacyStringQuotes(rawQuotes, parents, SCOPE);

    expect(projections).toHaveLength(rawQuotes.length);
    expect(projections.map((projection) => projection.status)).toEqual([
      "legacy_ambiguous",
      "parent_withdrawn",
      "parent_withdrawn",
      "parent_withdrawn",
    ]);
    expect(JSON.stringify(rawQuotes)).toBe(rawQuotesSnapshot);
    expect(JSON.stringify(parents)).toBe(parentsSnapshot);
    expect(rawQuotes).toHaveLength(4);
    expect(parents).toHaveLength(4);
    for (const parent of parents) {
      expect(Object.isFrozen(parent)).toBe(true);
    }
  });
});
