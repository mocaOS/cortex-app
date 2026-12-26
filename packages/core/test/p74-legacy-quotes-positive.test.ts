/**
 * Wave 74 — legacy quote records positive control.
 *
 * Pins the two positive contract points of `p74-legacy-quotes`:
 *  - an unambiguous legacy `string[]` quote that matches exactly one active
 *    parent resolves to `unambiguous_legacy` with that parent's evidence id
 *    and a null `verifiedAt`;
 *  - `classifyStoredQuoteMetadata` recognises `none`, `structured`,
 *    `legacy_strings` and `mixed` stored metadata with exact counts.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_LEGACY_QUOTES_SCHEMA,
  classifyStoredQuoteMetadata,
  projectLegacyStringQuotes,
  type LegacyParentView,
  type LegacyQuoteProjection,
} from "../src/p74-legacy-quotes.ts";

const SCOPE = "scope:legacy-quotes-positive";
const QUOTE_A = "The quarterly audit was signed by the controller on March 4.";

function parent(overrides: Partial<LegacyParentView> & { evidenceId: string }): LegacyParentView {
  return {
    scopeId: SCOPE,
    content: QUOTE_A,
    contentHash: "sha256:legacy-parent-hash",
    active: true,
    ...overrides,
  };
}

describe("legacy quote projection — unambiguous parent binding", () => {
  test("declares the frozen schema identifier", () => {
    expect(P74_LEGACY_QUOTES_SCHEMA).toBe("cortex/p74-legacy-quotes@1");
  });

  test("resolves a legacy string quote matching exactly one active parent", () => {
    const parents: LegacyParentView[] = [
      parent({
        evidenceId: "ev-legacy-match",
        content: `Intro context. ${QUOTE_A} Closing context.`,
        contentHash: "sha256:legacy-match-hash",
        active: true,
      }),
      parent({
        evidenceId: "ev-legacy-other",
        content: "An unrelated note that does not contain the quote.",
        contentHash: "sha256:legacy-other-hash",
        active: true,
      }),
    ];

    const projections: LegacyQuoteProjection[] = projectLegacyStringQuotes(
      [QUOTE_A],
      parents,
      SCOPE,
    );

    expect(projections).toHaveLength(1);
    const [projection] = projections;
    expect(projection!.quote).toBe(QUOTE_A);
    expect(projection!.status).toBe("unambiguous_legacy");
    expect(projection!.matchedEvidenceId).toBe("ev-legacy-match");
    expect(projection!.verifiedAt).toBeNull();
  });
});

describe("classifyStoredQuoteMetadata — exact format and counts", () => {
  test("none: null, undefined, empty object and empty quotes array", () => {
    for (const metadata of [null, undefined, {}, { quotes: [] }]) {
      expect(classifyStoredQuoteMetadata(metadata)).toEqual({
        format: "none",
        structuredCount: 0,
        legacyStringCount: 0,
      });
    }
  });

  test("structured: counts evidence-bound quote objects", () => {
    expect(
      classifyStoredQuoteMetadata({
        quotes: [
          { evidenceId: "ev-1", quote: "Structured quote one." },
          { evidenceId: "ev-2", quote: "Structured quote two." },
        ],
      }),
    ).toEqual({
      format: "structured",
      structuredCount: 2,
      legacyStringCount: 0,
    });
  });

  test("legacy_strings: counts bare string quotes", () => {
    expect(
      classifyStoredQuoteMetadata({
        quotes: ["Legacy quote one.", "Legacy quote two.", "Legacy quote three."],
      }),
    ).toEqual({
      format: "legacy_strings",
      structuredCount: 0,
      legacyStringCount: 3,
    });
  });

  test("mixed: counts both forms in one stored metadata block", () => {
    expect(
      classifyStoredQuoteMetadata({
        quotes: [
          "Legacy quote one.",
          { evidenceId: "ev-1", quote: "Structured quote one." },
          "Legacy quote two.",
          { evidenceId: "ev-2", quote: "Structured quote two." },
        ],
      }),
    ).toEqual({
      format: "mixed",
      structuredCount: 2,
      legacyStringCount: 2,
    });
  });
});
