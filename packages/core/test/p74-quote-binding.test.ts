import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import {
  P74_QUOTE_BINDING_SCHEMA,
  mergePinnedQuoteBindings,
  projectVerifiedCitationsForParents,
  verifyAndPinQuotes,
  type PinnedQuoteBinding,
  type QuoteBindingInput,
  type QuoteParentSnapshot,
} from "../src/p74-quote-binding.ts";

const SCOPE = "scope:quote-binding-proposal";
const OTHER_SCOPE = "scope:quote-binding-other";
const VERIFIED_AT = "2026-12-26T12:00:00.000Z";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parent(
  evidenceId: string,
  content: string | null,
  overrides: Partial<QuoteParentSnapshot> = {},
): QuoteParentSnapshot {
  return {
    evidenceId,
    scopeId: SCOPE,
    content,
    contentHash: sha256(content ?? ""),
    active: true,
    ...overrides,
  };
}

describe("p74 quote binding proposal", () => {
  test("exports schema and pins exact parent revision, span, digest and timestamp", () => {
    expect(P74_QUOTE_BINDING_SCHEMA).toBe("cortex/p74-quote-binding@1");

    const quote = "Retention is seven years.";
    const content = `Policy preamble. ${quote} Policy appendix.`;
    const parentSnapshot = parent("ev-1", content, {
      sourceUri: "doc://policy/retention",
    });

    const result = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parentSnapshot],
      SCOPE,
      VERIFIED_AT,
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.bindings).toHaveLength(1);
    const binding = result.bindings[0]!;
    const start = content.indexOf(quote);
    expect(binding).toEqual({
      evidenceId: "ev-1",
      quote,
      scopeId: SCOPE,
      revision: parentSnapshot.contentHash,
      startOffset: start,
      endOffset: start + quote.length,
      quoteDigest: sha256(quote),
      verifiedAt: VERIFIED_AT,
    });
  });

  test("accepts snake_case evidence_id and trims the quote", () => {
    const content = "Alpha beta gamma.";
    const result = verifyAndPinQuotes(
      [{ evidence_id: "ev-snake", quote: "  beta gamma  " }],
      [parent("ev-snake", content)],
      SCOPE,
      VERIFIED_AT,
    );
    expect(result.ok).toBe(true);
    expect(result.bindings[0]?.quote).toBe("beta gamma");
    expect(result.bindings[0]?.startOffset).toBe(content.indexOf("beta gamma"));
    expect(result.bindings[0]?.endOffset).toBe(
      content.indexOf("beta gamma") + "beta gamma".length,
    );
  });

  test("reports quote_empty, parent_missing, cross-scope and withdrawn errors", () => {
    const quote = "A quoted sentence.";
    const empty = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote: "   " }],
      [parent("ev-1", quote)],
      SCOPE,
      VERIFIED_AT,
    );
    expect(empty.ok).toBe(false);
    expect(empty.bindings).toEqual([]);
    expect(empty.errors[0]?.code).toBe("quote_empty");
    expect(empty.errors[0]?.quote).toBe("");
    expect(empty.errors[0]?.evidenceId).toBe("ev-1");

    const missing = verifyAndPinQuotes(
      [{ evidenceId: "ev-none", quote }],
      [parent("ev-1", quote)],
      SCOPE,
      VERIFIED_AT,
    );
    expect(missing.errors[0]?.code).toBe("parent_missing");
    expect(missing.errors[0]?.evidenceId).toBe("ev-none");

    const crossScope = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parent("ev-1", quote, { scopeId: OTHER_SCOPE })],
      SCOPE,
      VERIFIED_AT,
    );
    expect(crossScope.errors[0]?.code).toBe("parent_cross_scope");

    const withdrawn = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parent("ev-1", quote, { active: false })],
      SCOPE,
      VERIFIED_AT,
    );
    expect(withdrawn.errors[0]?.code).toBe("parent_withdrawn");
  });

  test("pinned quote never falls back to a sibling parent containing it", () => {
    const quote = "Only the sibling contains this sentence.";
    const result = verifyAndPinQuotes(
      [{ evidenceId: "ev-a", quote }],
      [
        parent("ev-a", "Primary parent has different text."),
        parent("ev-b", `Sibling text. ${quote} Trailing.`),
      ],
      SCOPE,
      VERIFIED_AT,
    );
    expect(result.ok).toBe(false);
    expect(result.bindings).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("quote_not_verbatim");
    expect(result.errors[0]?.evidenceId).toBe("ev-a");
    expect(result.errors[0]?.quote).toBe(quote);
  });

  test("bare strings bind uniquely, fail ambiguity and fail when absent", () => {
    const quote = "Shared sentence for two parents.";
    const shared = verifyAndPinQuotes(
      [quote],
      [
        parent("ev-1", `One. ${quote} End.`),
        parent("ev-2", `Two. ${quote} End.`),
      ],
      SCOPE,
      VERIFIED_AT,
    );
    expect(shared.ok).toBe(false);
    expect(shared.bindings).toEqual([]);
    expect(shared.errors[0]?.code).toBe("ambiguous_parent");

    const activeAndInactiveSibling = verifyAndPinQuotes(
      [quote],
      [
        parent("ev-1", `One. ${quote} End.`, { active: true }),
        parent("ev-2", `Two. ${quote} End.`, { active: false }),
      ],
      SCOPE,
      VERIFIED_AT,
    );
    expect(activeAndInactiveSibling.ok).toBe(false);
    expect(activeAndInactiveSibling.bindings).toEqual([]);
    expect(activeAndInactiveSibling.errors[0]?.code).toBe("ambiguous_parent");

    const absent = verifyAndPinQuotes(
      [quote],
      [parent("ev-1", "Unrelated content.")],
      SCOPE,
      VERIFIED_AT,
    );
    expect(absent.ok).toBe(false);
    expect(absent.errors[0]?.code).toBe("quote_not_verbatim");
  });

  test("matches NFC and collapsed whitespace spans and dedupes duplicate successful inputs", () => {
    const content = "Cafe\u0301  au\t lait policy applies.  cafe\u0301 au lait again.";
    const quote = "Café au lait";
    const result = verifyAndPinQuotes(
      [quote, quote],
      [parent("ev-nfc", content)],
      SCOPE,
      VERIFIED_AT,
    );
    expect(result.ok).toBe(true);
    expect(result.bindings).toHaveLength(1);
    const binding = result.bindings[0]!;
    expect(binding.startOffset).toBe(0);
    expect(content.slice(binding.startOffset, binding.endOffset).normalize("NFC").replace(/\s+/gu, " ")).toBe(quote);
    expect(binding.endOffset).toBeLessThan(content.indexOf("again"));
    expect(binding.quoteDigest).toBe(sha256(quote));
  });

  test("collects valid bindings alongside errors from other inputs", () => {
    const inputs: QuoteBindingInput[] = [
      { evidenceId: "ev-1", quote: "Good quote." },
      { evidenceId: "ev-missing", quote: "Missing parent quote." },
    ];
    const result = verifyAndPinQuotes(
      inputs,
      [parent("ev-1", "Prefix. Good quote. Suffix.")],
      SCOPE,
      VERIFIED_AT,
    );
    expect(result.ok).toBe(false);
    expect(result.bindings).toHaveLength(1);
    expect(result.bindings[0]?.evidenceId).toBe("ev-1");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("parent_missing");
  });

  test("projects verified structured citations and suppresses stale mismatches", () => {
    const quote = "Verified sentence.";
    const parentSnapshot = parent("ev-1", `Before. ${quote} After.`, {
      sourceUri: "uri://ev-1",
    });
    const pinned = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parentSnapshot],
      SCOPE,
      VERIFIED_AT,
    );

    const projected = projectVerifiedCitationsForParents(
      pinned.bindings,
      [parentSnapshot],
      SCOPE,
    );
    expect(projected).toEqual([
      {
        evidenceId: "ev-1",
        contentHash: parentSnapshot.contentHash,
        sourceUri: "uri://ev-1",
        quote,
        quoteDigest: sha256(quote),
        verifiedAt: VERIFIED_AT,
        status: "verified",
      },
    ]);

    const staleParent = parent("ev-1", "The sentence was edited away.");
    const stale = projectVerifiedCitationsForParents(
      pinned.bindings,
      [staleParent],
      SCOPE,
    );
    expect(stale[0]?.status).toBe("unverified");
    expect(stale[0]?.quote).toBeNull();
    expect(stale[0]?.quoteDigest).toBeNull();
    expect(stale[0]?.verifiedAt).toBeNull();
  });

  test("withdrawn parents return withdrawn status without leaking stored text", () => {
    const quote = "Deleted secret sentence.";
    const stored = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parent("ev-1", quote)],
      SCOPE,
      VERIFIED_AT,
    ).bindings;
    const withdrawnParent = parent("ev-1", quote, { active: false });
    const projected = projectVerifiedCitationsForParents(
      stored,
      [withdrawnParent],
      SCOPE,
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      evidenceId: "ev-1",
      contentHash: withdrawnParent.contentHash,
      quote: null,
      quoteDigest: null,
      verifiedAt: null,
      status: "withdrawn",
    });
    expect(JSON.stringify(projected)).not.toContain(quote);

    const legacyWithdrawn = projectVerifiedCitationsForParents(
      [quote],
      [withdrawnParent],
      SCOPE,
    );
    expect(legacyWithdrawn[0]?.status).toBe("withdrawn");
    expect(legacyWithdrawn[0]?.quote).toBeNull();
    expect(JSON.stringify(legacyWithdrawn)).not.toContain(quote);
  });

  test("legacy strings project when unambiguous and mark shared matches ambiguous", () => {
    const legacyQuote = "Legacy exact sentence.";
    const singleParent = parent("ev-1", `Head. ${legacyQuote} Tail.`);
    const unique = projectVerifiedCitationsForParents(
      [legacyQuote],
      [singleParent],
      SCOPE,
    );
    expect(unique[0]).toMatchObject({
      evidenceId: "ev-1",
      quote: legacyQuote,
      quoteDigest: sha256(legacyQuote),
      verifiedAt: null,
      status: "verified",
    });

    const shared = projectVerifiedCitationsForParents(
      [legacyQuote],
      [
        parent("ev-1", `Head. ${legacyQuote} Tail.`),
        parent("ev-2", `Other. ${legacyQuote} End.`),
      ],
      SCOPE,
    );
    expect(shared).toHaveLength(2);
    for (const entry of shared) {
      expect(entry).toMatchObject({
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        status: "legacy_ambiguous",
      });
    }

    const absent = projectVerifiedCitationsForParents(
      [legacyQuote],
      [parent("ev-1", "Unrelated parent text.")],
      SCOPE,
    );
    expect(absent[0]?.status).toBe("unverified");
    expect(absent[0]?.quote).toBeNull();
  });

  test("projection enforces revision, cross-scope omission, content-null withdrawal, digest fallback and parent dedupe", () => {
    const quote = "Revision bound sentence.";
    const parentSnapshot = parent("ev-rev", `Lead. ${quote} Tail.`);
    const stored = verifyAndPinQuotes(
      [{ evidenceId: "ev-rev", quote }],
      [parentSnapshot],
      SCOPE,
      VERIFIED_AT,
    ).bindings[0]!;

    const staleRevision = projectVerifiedCitationsForParents(
      [{ ...stored, revision: "stale-revision", quoteDigest: "not-hex" }],
      [parentSnapshot],
      SCOPE,
    );
    expect(staleRevision[0]?.status).toBe("unverified");

    const digestFallback = projectVerifiedCitationsForParents(
      [{ ...stored, quoteDigest: "not-hex" }],
      [parentSnapshot],
      SCOPE,
    );
    expect(digestFallback[0]?.quoteDigest).toBe(sha256(quote));

    const crossScopeParent = projectVerifiedCitationsForParents(
      [stored],
      [{ ...parentSnapshot, scopeId: OTHER_SCOPE }],
      SCOPE,
    );
    expect(crossScopeParent).toEqual([]);

    const nullContent = projectVerifiedCitationsForParents(
      [stored],
      [{ ...parentSnapshot, content: null }],
      SCOPE,
    );
    expect(nullContent[0]?.status).toBe("withdrawn");
    expect(nullContent[0]?.quote).toBeNull();

    const duplicateParents = projectVerifiedCitationsForParents(
      [stored],
      [parentSnapshot, { ...parentSnapshot, active: false }],
      SCOPE,
    );
    expect(duplicateParents).toHaveLength(1);
    expect(duplicateParents[0]?.status).toBe("verified");
  });

  test("parses wrapped stored metadata and ignores out-of-scope bindings", () => {
    const quote = "Wrapped quote text.";
    const parentSnapshot = parent("ev-1", `Intro. ${quote} Outro.`);
    const binding = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parentSnapshot],
      SCOPE,
      VERIFIED_AT,
    ).bindings[0]!;

    const wrapped = projectVerifiedCitationsForParents(
      { quotes: [binding] },
      [parentSnapshot],
      SCOPE,
    );
    expect(wrapped[0]?.status).toBe("verified");
    expect(wrapped[0]?.quote).toBe(quote);

    const wrongScopeBinding: PinnedQuoteBinding = {
      ...binding,
      scopeId: OTHER_SCOPE,
    };
    const ignored = projectVerifiedCitationsForParents(
      [wrongScopeBinding],
      [parentSnapshot],
      SCOPE,
    );
    expect(ignored[0]?.status).toBe("unverified");
    expect(ignored[0]?.quote).toBeNull();
  });

  test("merges bindings by exact (evidenceId, quote) preserving existing structured entries", () => {
    const quote = "Same quote text.";
    const e1 = verifyAndPinQuotes(
      [{ evidenceId: "ev-1", quote }],
      [parent("ev-1", quote)],
      SCOPE,
      VERIFIED_AT,
    ).bindings[0]!;
    const e2 = verifyAndPinQuotes(
      [{ evidenceId: "ev-2", quote }],
      [parent("ev-2", quote)],
      SCOPE,
      VERIFIED_AT,
    ).bindings[0]!;
    const e3 = verifyAndPinQuotes(
      [{ evidenceId: "ev-3", quote: "Another quote." }],
      [parent("ev-3", "Another quote.")],
      SCOPE,
      VERIFIED_AT,
    ).bindings[0]!;

    const merged = mergePinnedQuoteBindings([e1], [e1, e2, { ...e2 }, e3]);
    expect(merged).toHaveLength(3);
    expect(merged).toContainEqual(e1);
    expect(merged).toContainEqual(e2);
    expect(merged).toContainEqual(e3);
    expect(
      merged.filter((binding) => binding.evidenceId === "ev-1"),
    ).toHaveLength(1);

    const fromMixed = mergePinnedQuoteBindings([e1, "legacy text"], [e1, e3]);
    expect(fromMixed).toContainEqual(e1);
    expect(fromMixed).toContainEqual(e3);
    expect(fromMixed).toHaveLength(3);
    expect(fromMixed).toContainEqual({
      evidenceId: "",
      quote: "legacy text",
      scopeId: "",
      revision: "",
      startOffset: -1,
      endOffset: -1,
      quoteDigest: sha256("legacy text"),
      verifiedAt: "",
    });
  });

  test("bare parent_withdrawn and parent_cross_scope errors include first matching evidenceId", () => {
    const quote = "Bare quote appears in one withdrawn parent.";
    const withdrawn = verifyAndPinQuotes(
      [quote],
      [
        parent("w-nonmatching", "Unrelated content."),
        parent("w-first", `Prefix. ${quote} Suffix.`, { active: false }),
      ],
      SCOPE,
      VERIFIED_AT,
    );
    expect(withdrawn.ok).toBe(false);
    const withdrawnError = withdrawn.errors.find(
      (error) => error.code === "parent_withdrawn",
    );
    expect(withdrawnError?.evidenceId).toBe("w-first");

    const crossQuote = "Bare quote appears in an out-of-scope parent.";
    const crossScope = verifyAndPinQuotes(
      [crossQuote],
      [
        parent("x-la", `Unrelated.`, { scopeId: OTHER_SCOPE }),
        parent("x-first", `A. ${crossQuote} B.`, { scopeId: OTHER_SCOPE }),
        parent("x-second", `C. ${crossQuote} D.`, { scopeId: OTHER_SCOPE }),
      ],
      SCOPE,
      VERIFIED_AT,
    );
    expect(crossScope.ok).toBe(false);
    const crossError = crossScope.errors.find(
      (error) => error.code === "parent_cross_scope",
    );
    expect(crossError?.evidenceId).toBe("x-first");
  });

  test("merge normalizes negative and fractional offsets to -1", () => {
    const merged = mergePinnedQuoteBindings(
      [
        {
          evidenceId: "ev-neg",
          quote: "Negative offsets",
          startOffset: -4,
          endOffset: 2.5,
        },
        {
          evidenceId: "ev-snake",
          quote: "Snake offsets",
          start_offset: 3.2,
          end_offset: -1,
        },
        {
          evidenceId: "ev-valid",
          quote: "Valid offsets",
          startOffset: 0,
          endOffset: 11,
        },
      ],
      [],
    );
    expect(merged.find((b) => b.evidenceId === "ev-neg")).toMatchObject({
      startOffset: -1,
      endOffset: -1,
    });
    expect(merged.find((b) => b.evidenceId === "ev-snake")).toMatchObject({
      startOffset: -1,
      endOffset: -1,
    });
    expect(merged.find((b) => b.evidenceId === "ev-valid")).toMatchObject({
      startOffset: 0,
      endOffset: 11,
    });
  });

  test("earlier unique legacy quote is not overwritten by a later ambiguous legacy quote", () => {
    const firstUnique = "First unique sentence.";
    const shared = "Shared sentence.";
    const parentA = parent("ev-a", `${firstUnique} ${shared}`);
    const parentB = parent("ev-b", shared);
    const projected = projectVerifiedCitationsForParents(
      [firstUnique, shared],
      [parentA, parentB],
      SCOPE,
    );
    const projectedA = projected.find((entry) => entry.evidenceId === "ev-a");
    const projectedB = projected.find((entry) => entry.evidenceId === "ev-b");
    expect(projectedA).toMatchObject({
      quote: firstUnique,
      status: "verified",
    });
    expect(projectedB).toMatchObject({
      quote: null,
      status: "legacy_ambiguous",
    });
  });
});
