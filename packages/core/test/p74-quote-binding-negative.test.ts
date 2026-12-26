/**
 * Independent negative/failure controls for quote binding identity.
 *
 * These tests import only the frozen contract from
 * "../src/p74-quote-binding.ts" and verify that:
 *   1. a quote pinned to ev_a is never borrowed from sibling ev_b,
 *   2. cross-scope and withdrawn parents fail closed,
 *   3. withdrawn parents never project stored quote text,
 *   4. bare-string matches shared by two active parents are ambiguous.
 */

import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import {
  projectVerifiedCitationsForParents,
  verifyAndPinQuotes,
  type PinnedQuoteBinding,
  type QuoteBindingInput,
  type QuoteParentSnapshot,
} from "../src/p74-quote-binding.ts";

const SCOPE_ID = "scope:quote-binding-negative";
const VERIFIED_AT = "2026-12-26T12:00:00.000Z";

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeParent(
  overrides: Partial<QuoteParentSnapshot> &
    Pick<QuoteParentSnapshot, "evidenceId" | "content">,
): QuoteParentSnapshot {
  const content = overrides.content;
  return {
    scopeId: SCOPE_ID,
    contentHash: content === null ? hashContent("") : hashContent(content),
    active: true,
    ...overrides,
  };
}

function errorCodes(
  result: ReturnType<typeof verifyAndPinQuotes>,
): string[] {
  return result.errors.map((error) => error.code);
}

describe("p74 quote-binding independent negative controls", () => {
  test("pins verbatim lookup to ev_a and never borrows text from sibling ev_b", () => {
    const quote = "The sibling source uniquely contains this nebula lantern sentence.";
    const siblingOnlyQuote = { evidenceId: "ev_a", quote } satisfies QuoteBindingInput;
    const parents: QuoteParentSnapshot[] = [
      makeParent({
        evidenceId: "ev_a",
        content: "Primary source text about apples and oranges only.",
      }),
      makeParent({
        evidenceId: "ev_b",
        content: `Sibling source text. ${quote} Trailing sibling context.`,
      }),
    ];

    const result = verifyAndPinQuotes(
      [siblingOnlyQuote],
      parents,
      SCOPE_ID,
      VERIFIED_AT,
    );

    expect(result.ok).toBe(false);
    expect(result.bindings).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);

    const notVerbatim = result.errors.find(
      (error) => error.code === "quote_not_verbatim",
    );
    expect(notVerbatim).toBeDefined();
    expect(notVerbatim?.quote).toBe(quote);
    if (notVerbatim?.evidenceId !== undefined) {
      expect(notVerbatim.evidenceId).toBe("ev_a");
    }
    expect(result.errors.some((error) => error.code === "parent_missing")).toBe(
      false,
    );
    expect(
      result.errors.some((error) => error.code === "parent_cross_scope"),
    ).toBe(false);
  });

  test("fails closed when the pinned parent is in a different scope", () => {
    const quote = "Cross scope parent contains this quotable sentence.";
    const parents: QuoteParentSnapshot[] = [
      makeParent({
        evidenceId: "parent_cross_scope",
        scopeId: "scope:some-other-scope",
        content: `Intro text. ${quote} Outro text.`,
        active: true,
      }),
    ];

    const result = verifyAndPinQuotes(
      [{ evidenceId: "parent_cross_scope", quote }],
      parents,
      SCOPE_ID,
      VERIFIED_AT,
    );

    expect(result.ok).toBe(false);
    expect(result.bindings).toEqual([]);
    expect(errorCodes(result)).toContain("parent_cross_scope");
  });

  test("fails closed when the pinned parent is withdrawn", () => {
    const quote = "Withdrawn parent still has this sentence in stored content.";
    const parents: QuoteParentSnapshot[] = [
      makeParent({
        evidenceId: "parent_withdrawn",
        content: `Before withdrawal: ${quote} After sentence.`,
        active: false,
      }),
    ];

    const result = verifyAndPinQuotes(
      [{ evidenceId: "parent_withdrawn", quote }],
      parents,
      SCOPE_ID,
      VERIFIED_AT,
    );

    expect(result.ok).toBe(false);
    expect(result.bindings).toEqual([]);
    expect(errorCodes(result)).toContain("parent_withdrawn");
  });

  test("projectVerifiedCitationsForParents omits stored text for withdrawn parents", () => {
    const withdrawnQuote =
      "Deleted evidence secret sentence that must never be projected.";
    const evidenceId = "parent_formerly_active";
    const activeParent = makeParent({
      evidenceId,
      content: `Active content starts here. ${withdrawnQuote} Ends here.`,
      active: true,
      sourceUri: "https://example.test/evidence/parent_formerly_active",
    });

    const pinned = verifyAndPinQuotes(
      [{ evidenceId, quote: withdrawnQuote }],
      [activeParent],
      SCOPE_ID,
      VERIFIED_AT,
    );
    expect(pinned.ok).toBe(true);
    expect(pinned.bindings.length).toBe(1);
    const storedQuotes: readonly PinnedQuoteBinding[] = pinned.bindings;

    const activeProjection = projectVerifiedCitationsForParents(
      storedQuotes,
      [activeParent],
      SCOPE_ID,
    );
    const activeEntry = activeProjection.find(
      (entry) => entry.evidenceId === evidenceId,
    );
    expect(activeEntry).toBeDefined();
    expect(activeEntry?.status).toBe("verified");
    expect(activeEntry?.quote).toBe(withdrawnQuote);
    expect(activeEntry?.verifiedAt).not.toBeNull();

    const withdrawnProjection = projectVerifiedCitationsForParents(
      storedQuotes,
      [{ ...activeParent, active: false }],
      SCOPE_ID,
    );
    const withdrawnEntry = withdrawnProjection.find(
      (entry) => entry.evidenceId === evidenceId,
    );
    expect(withdrawnEntry).toBeDefined();
    expect(withdrawnEntry?.status).toBe("withdrawn");
    expect(withdrawnEntry?.quote).toBeNull();
    expect(withdrawnEntry?.quoteDigest).toBeNull();
    expect(withdrawnEntry?.verifiedAt).toBeNull();
    expect(withdrawnEntry?.contentHash).toBe(activeParent.contentHash);
    expect(JSON.stringify(withdrawnProjection)).not.toContain(withdrawnQuote);
  });

  test("projectVerifiedCitationsForParents omits legacy string stored text for withdrawn parents", () => {
    const withdrawnQuote =
      "Legacy stored quote from a deleted parent must not resurface.";
    const evidenceId = "parent_legacy_withdrawn";
    const withdrawnParent = makeParent({
      evidenceId,
      content: `Archived copy. ${withdrawnQuote} Trailing text.`,
      active: false,
    });

    const projection = projectVerifiedCitationsForParents(
      [withdrawnQuote],
      [withdrawnParent],
      SCOPE_ID,
    );

    const entry = projection.find((item) => item.evidenceId === evidenceId);
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("withdrawn");
    expect(entry?.quote).toBeNull();
    expect(entry?.quoteDigest).toBeNull();
    expect(entry?.verifiedAt).toBeNull();
    expect(JSON.stringify(projection)).not.toContain(withdrawnQuote);
  });

  test("bare string matching two identical active parents fails ambiguous_parent", () => {
    const quote = "Shared identical sentence appears in two active parents.";
    const sharedContent = `Prefix text. ${quote} Suffix text.`;
    const parents: QuoteParentSnapshot[] = [
      makeParent({
        evidenceId: "ev_duplicate_one",
        content: sharedContent,
        active: true,
      }),
      makeParent({
        evidenceId: "ev_duplicate_two",
        content: sharedContent,
        active: true,
      }),
    ];

    const result = verifyAndPinQuotes(
      [quote],
      parents,
      SCOPE_ID,
      VERIFIED_AT,
    );

    expect(result.ok).toBe(false);
    expect(result.bindings).toEqual([]);
    expect(errorCodes(result)).toContain("ambiguous_parent");
  });
});
