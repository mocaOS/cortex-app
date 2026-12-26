/**
 * Independent positive control for the p74 quote-binding contract.
 *
 * Two active parents (E1: ADR cents, E4: revocation of EX-17) are pinned and
 * projected independently without exchanging quotes. A merge then adds new
 * bindings while deduplicating only by the exact (evidenceId, quote) pair.
 */

import { describe, expect, test } from "bun:test";

import {
  mergePinnedQuoteBindings,
  projectVerifiedCitationsForParents,
  verifyAndPinQuotes,
  type PinnedQuoteBinding,
  type QuoteParentSnapshot,
} from "../src/p74-quote-binding.ts";

const SCOPE_ID = "scope:positive-quote-binding";
const VERIFIED_AT = "2026-12-26T12:00:00.000Z";

const HEX_64 = (pair: string): string => pair.repeat(32);

const E1_CONTENT = [
  "ADR-17: Ledger currency storage",
  "All ledger amounts MUST be stored as integer cents rather than floating-point dollars.",
  "Rounding to cents happens only at the presentation boundary.",
].join("\n");
const E1_QUOTE =
  "All ledger amounts MUST be stored as integer cents rather than floating-point dollars.";

const E4_CONTENT = [
  "Resolution 44: Revocation of EX-17",
  "Revocation of EX-17 takes effect immediately for every settlement export.",
  "The original exemption remains archived for audit reference only.",
].join("\n");
const E4_QUOTE =
  "Revocation of EX-17 takes effect immediately for every settlement export.";

const E1_PARENT: QuoteParentSnapshot = {
  evidenceId: "E1",
  scopeId: SCOPE_ID,
  content: E1_CONTENT,
  contentHash: HEX_64("a3"),
  active: true,
  sourceUri: "adr://17/cents-storage",
};

const E4_PARENT: QuoteParentSnapshot = {
  evidenceId: "E4",
  scopeId: SCOPE_ID,
  content: E4_CONTENT,
  contentHash: HEX_64("b7"),
  active: true,
  sourceUri: "resolution://44/revocation-ex-17",
};

const PARENTS: readonly QuoteParentSnapshot[] = [E1_PARENT, E4_PARENT];

function requireBinding(
  bindings: readonly PinnedQuoteBinding[],
  evidenceId: string,
): PinnedQuoteBinding {
  const binding = bindings.find((candidate) => candidate.evidenceId === evidenceId);
  if (binding === undefined) {
    throw new Error(`missing binding for ${evidenceId}`);
  }
  return binding;
}

function pinBaseline() {
  return verifyAndPinQuotes(
    [
      { evidenceId: "E1", quote: E1_QUOTE },
      { evidenceId: "E4", quote: E4_QUOTE },
    ],
    PARENTS,
    SCOPE_ID,
    VERIFIED_AT,
  );
}

describe("p74 quote binding positive control", () => {
  test("verifyAndPinQuotes pins each active parent with exact quote, span, digest, revision and timestamp", () => {
    const result = pinBaseline();

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.bindings).toHaveLength(2);

    const e1Start = E1_CONTENT.indexOf(E1_QUOTE);
    const e4Start = E4_CONTENT.indexOf(E4_QUOTE);
    expect(e1Start).toBeGreaterThanOrEqual(0);
    expect(e4Start).toBeGreaterThanOrEqual(0);

    const e1 = requireBinding(result.bindings, "E1");
    expect(e1.quote).toBe(E1_QUOTE);
    expect(e1.scopeId).toBe(SCOPE_ID);
    expect(e1.startOffset).toBe(e1Start);
    expect(e1.endOffset).toBe(e1Start + E1_QUOTE.length);
    expect(E1_CONTENT.slice(e1.startOffset, e1.endOffset)).toBe(E1_QUOTE);
    expect(e1.quoteDigest).toMatch(/^[0-9a-f]{64}$/i);
    expect(e1.revision).toBe(E1_PARENT.contentHash);
    expect(e1.verifiedAt).toBe(VERIFIED_AT);

    const e4 = requireBinding(result.bindings, "E4");
    expect(e4.quote).toBe(E4_QUOTE);
    expect(e4.scopeId).toBe(SCOPE_ID);
    expect(e4.startOffset).toBe(e4Start);
    expect(e4.endOffset).toBe(e4Start + E4_QUOTE.length);
    expect(E4_CONTENT.slice(e4.startOffset, e4.endOffset)).toBe(E4_QUOTE);
    expect(e4.quoteDigest).toMatch(/^[0-9a-f]{64}$/i);
    expect(e4.revision).toBe(E4_PARENT.contentHash);
    expect(e4.verifiedAt).toBe(VERIFIED_AT);

    expect(e1.quote).not.toBe(e4.quote);
    expect(e1.quoteDigest).not.toBe(e4.quoteDigest);
    expect(e1.revision).not.toBe(e4.revision);
  });

  test("projectVerifiedCitationsForParents recovers both quotes against their exact respective parent IDs", () => {
    const result = pinBaseline();
    expect(result.ok).toBe(true);
    const pinnedE1 = requireBinding(result.bindings, "E1");
    const pinnedE4 = requireBinding(result.bindings, "E4");

    const citations = projectVerifiedCitationsForParents(
      result.bindings,
      PARENTS,
      SCOPE_ID,
    );

    expect(citations).toHaveLength(2);

    const citationE1 = citations.find((citation) => citation.evidenceId === "E1");
    const citationE4 = citations.find((citation) => citation.evidenceId === "E4");
    expect(citationE1).toBeDefined();
    expect(citationE4).toBeDefined();
    if (citationE1 === undefined || citationE4 === undefined) {
      throw new Error("projection omitted a parent citation");
    }

    expect(citationE1.contentHash).toBe(E1_PARENT.contentHash);
    expect(citationE1.sourceUri).toBe(E1_PARENT.sourceUri);
    expect(citationE1.quote).toBe(E1_QUOTE);
    expect(citationE1.quoteDigest).toBe(pinnedE1.quoteDigest);
    expect(citationE1.verifiedAt).not.toBeNull();
    expect(citationE1.verifiedAt).toBe(VERIFIED_AT);
    expect(citationE1.status).toBe("verified");

    expect(citationE4.contentHash).toBe(E4_PARENT.contentHash);
    expect(citationE4.sourceUri).toBe(E4_PARENT.sourceUri);
    expect(citationE4.quote).toBe(E4_QUOTE);
    expect(citationE4.quoteDigest).toBe(pinnedE4.quoteDigest);
    expect(citationE4.verifiedAt).not.toBeNull();
    expect(citationE4.verifiedAt).toBe(VERIFIED_AT);
    expect(citationE4.status).toBe("verified");

    expect(citationE1.quote).not.toBe(citationE4.quote);
    expect(citationE1.quoteDigest).not.toBe(citationE4.quoteDigest);
  });

  test("mergePinnedQuoteBindings merges new bindings and deduplicates only by (evidenceId, quote)", () => {
    const result = pinBaseline();
    expect(result.ok).toBe(true);
    const pinnedE1 = requireBinding(result.bindings, "E1");
    const pinnedE4 = requireBinding(result.bindings, "E4");

    const E7_CONTENT =
      "Treasury note 7: one operational reserve account is permitted for settlement.";
    const E7_QUOTE = "one operational reserve account is permitted for settlement";
    const E7_PARENT: QuoteParentSnapshot = {
      evidenceId: "E7",
      scopeId: SCOPE_ID,
      content: E7_CONTENT,
      contentHash: HEX_64("c1"),
      active: true,
      sourceUri: "treasury://note-7/reserve-account",
    };
    const e7Result = verifyAndPinQuotes(
      [{ evidenceId: "E7", quote: E7_QUOTE }],
      [E7_PARENT],
      SCOPE_ID,
      "2026-12-26T12:05:00.000Z",
    );
    expect(e7Result.ok).toBe(true);
    const pinnedE7 = requireBinding(e7Result.bindings, "E7");

    // Same quote text as E1 but attributed to a different parent must remain
    // distinct because deduplication is keyed on (evidenceId, quote).
    const mirroredQuoteBinding: PinnedQuoteBinding = {
      ...pinnedE1,
      evidenceId: "E1-mirror",
      revision: HEX_64("d9"),
    };

    const merged = mergePinnedQuoteBindings(result.bindings, [
      { ...pinnedE1 },
      pinnedE7,
      { ...pinnedE7 },
      mirroredQuoteBinding,
    ]);

    expect(merged).toHaveLength(4);
    expect(merged).toContainEqual(pinnedE1);
    expect(merged).toContainEqual(pinnedE4);
    expect(merged).toContainEqual(pinnedE7);
    expect(merged).toContainEqual(mirroredQuoteBinding);

    const distinctKeys = new Set(
      merged.map((binding) => `${binding.evidenceId}\u0000${binding.quote}`),
    );
    expect(distinctKeys.size).toBe(merged.length);
    expect(
      merged.filter(
        (binding) => binding.evidenceId === "E1" && binding.quote === E1_QUOTE,
      ),
    ).toHaveLength(1);
    expect(
      merged.filter(
        (binding) => binding.evidenceId === "E4" && binding.quote === E4_QUOTE,
      ),
    ).toHaveLength(1);
    expect(
      merged.filter(
        (binding) => binding.evidenceId === "E1-mirror" && binding.quote === E1_QUOTE,
      ),
    ).toHaveLength(1);
  });
});
