import { describe, expect, test } from "bun:test";

import {
  P74_LEGACY_QUOTES_SCHEMA,
  classifyStoredQuoteMetadata,
  projectLegacyStringQuotes,
  type LegacyParentView,
} from "../src/p74-legacy-quotes.ts";

const SCOPE = "scope:legacy";

function parent(overrides: Partial<LegacyParentView> & { evidenceId: string }): LegacyParentView {
  return {
    scopeId: SCOPE,
    content: "",
    contentHash: `hash:${overrides.evidenceId}`,
    active: true,
    ...overrides,
  };
}

describe("p74 legacy quote schema", () => {
  test("exposes the schema constant", () => {
    expect(P74_LEGACY_QUOTES_SCHEMA).toBe("cortex/p74-legacy-quotes@1");
  });
});

describe("projectLegacyStringQuotes", () => {
  test("projects an unambiguous active same-scope parent match", () => {
    const parents = [
      parent({ evidenceId: "ev-1", content: "The launch date is May 5." }),
      parent({ evidenceId: "ev-2", content: "Pricing is fixed." }),
    ];
    expect(
      projectLegacyStringQuotes(["  launch date is May 5  "], parents, SCOPE),
    ).toEqual([
      {
        quote: "  launch date is May 5  ",
        status: "unambiguous_legacy",
        matchedEvidenceId: "ev-1",
        candidateEvidenceIds: ["ev-1"],
        verifiedAt: null,
      },
    ]);
  });

  test("preserves empty and whitespace raw quotes as legacy_unverified in order", () => {
    const parents = [parent({ evidenceId: "ev-1", content: "alpha beta" })];
    const raw = ["", "   ", "alpha", "beta"] as string[];
    const projections = projectLegacyStringQuotes(raw, parents, SCOPE);
    expect(projections.map((p) => p.quote)).toEqual(["", "   ", "alpha", "beta"]);
    expect(projections.map((p) => p.status)).toEqual([
      "legacy_unverified",
      "legacy_unverified",
      "unambiguous_legacy",
      "unambiguous_legacy",
    ]);
    expect(projections[2]?.candidateEvidenceIds).toEqual(["ev-1"]);
    expect(projections[3]?.candidateEvidenceIds).toEqual(["ev-1"]);
  });

  test("marks multiple active parent matches as legacy_ambiguous with ordered candidates", () => {
    const parents = [
      parent({ evidenceId: "ev-b", content: "shared sentence here" }),
      parent({ evidenceId: "ev-a", content: "shared sentence here" }),
      parent({ evidenceId: "ev-c", content: "unrelated" }),
    ];
    expect(projectLegacyStringQuotes(["shared sentence"], parents, SCOPE)).toEqual([
      {
        quote: "shared sentence",
        status: "legacy_ambiguous",
        matchedEvidenceId: null,
        candidateEvidenceIds: ["ev-a", "ev-b"],
        verifiedAt: null,
      },
    ]);
  });

  test("marks a quote found only in inactive parents as parent_withdrawn", () => {
    const parents = [
      parent({ evidenceId: "ev-old", content: "retired wording", active: false }),
      parent({ evidenceId: "ev-new", content: "other wording", active: true }),
    ];
    expect(projectLegacyStringQuotes(["retired wording"], parents, SCOPE)).toEqual([
      {
        quote: "retired wording",
        status: "parent_withdrawn",
        matchedEvidenceId: null,
        candidateEvidenceIds: ["ev-old"],
        verifiedAt: null,
      },
    ]);
  });

  test("prefers one active match over withdrawn matches", () => {
    const parents = [
      parent({ evidenceId: "ev-old", content: "same text", active: false }),
      parent({ evidenceId: "ev-live", content: "same text", active: true }),
    ];
    expect(projectLegacyStringQuotes(["same text"], parents, SCOPE)).toEqual([
      {
        quote: "same text",
        status: "unambiguous_legacy",
        matchedEvidenceId: "ev-live",
        candidateEvidenceIds: ["ev-live", "ev-old"],
        verifiedAt: null,
      },
    ]);
  });

  test("parent_withdrawn candidates prefer matching withdrawn parents when any match", () => {
    const parents = [
      parent({ evidenceId: "ev-w2", content: "different wording", active: false }),
      parent({ evidenceId: "ev-w1", content: "retired phrase here", active: false }),
      parent({ evidenceId: "ev-live", content: "unrelated live text", active: true }),
    ];
    const [projection] = projectLegacyStringQuotes(
      ["retired phrase"],
      parents,
      SCOPE,
    );
    expect(projection).toMatchObject({
      status: "parent_withdrawn",
      matchedEvidenceId: null,
      candidateEvidenceIds: ["ev-w1"],
    });
  });

  test("parent_withdrawn falls back to all sorted in-scope withdrawn parents when none match", () => {
    const parents = [
      parent({ evidenceId: "ev-w2", content: "other withdrawn text", active: false }),
      parent({ evidenceId: "ev-w1", content: "another withdrawn text", active: false }),
      parent({ evidenceId: "ev-live", content: "unrelated live text", active: true }),
    ];
    const [projection] = projectLegacyStringQuotes(
      ["absent phrase"],
      parents,
      SCOPE,
    );
    expect(projection).toMatchObject({
      status: "parent_withdrawn",
      matchedEvidenceId: null,
      candidateEvidenceIds: ["ev-w1", "ev-w2"],
    });
  });

  test("legacy_ambiguous candidates include active matching parents only", () => {
    const parents = [
      parent({ evidenceId: "ev-a2", content: "shared active phrase", active: true }),
      parent({ evidenceId: "ev-a1", content: "shared active phrase", active: true }),
      parent({ evidenceId: "ev-w1", content: "shared active phrase", active: false }),
    ];
    const [projection] = projectLegacyStringQuotes(
      ["shared active phrase"],
      parents,
      SCOPE,
    );
    expect(projection).toMatchObject({
      status: "legacy_ambiguous",
      matchedEvidenceId: null,
      candidateEvidenceIds: ["ev-a1", "ev-a2"],
    });
  });

  test("ignores other scopes, null content and non-matching parents", () => {
    const parents = [
      parent({ evidenceId: "ev-other-scope", scopeId: "scope:other", content: "needle" }),
      parent({ evidenceId: "ev-shredded", content: null }),
      parent({ evidenceId: "ev-text", content: "haystack only" }),
    ];
    expect(projectLegacyStringQuotes(["needle", "absent"], parents, SCOPE)).toEqual([
      {
        quote: "needle",
        status: "parent_withdrawn",
        matchedEvidenceId: null,
        candidateEvidenceIds: ["ev-shredded"],
        verifiedAt: null,
      },
      {
        quote: "absent",
        status: "parent_withdrawn",
        matchedEvidenceId: null,
        candidateEvidenceIds: ["ev-shredded"],
        verifiedAt: null,
      },
    ]);
  });

  test("matches verbatim substring case-sensitively", () => {
    const parents = [parent({ evidenceId: "ev-1", content: "The Release is Friday" })];
    expect(projectLegacyStringQuotes(["the release"], parents, SCOPE)[0]?.status).toBe(
      "legacy_unverified",
    );
    expect(projectLegacyStringQuotes(["Release"], parents, SCOPE)[0]?.status).toBe(
      "unambiguous_legacy",
    );
  });

  test("does not mutate inputs or parents", () => {
    const rawQuotes = ["alpha"];
    const parents = [parent({ evidenceId: "ev-1", content: "alpha" })];
    const rawSnapshot = [...rawQuotes];
    const parentSnapshot = JSON.stringify(parents);
    projectLegacyStringQuotes(rawQuotes, parents, SCOPE);
    expect(rawQuotes).toEqual(rawSnapshot);
    expect(JSON.stringify(parents)).toBe(parentSnapshot);
  });
});

describe("classifyStoredQuoteMetadata", () => {
  test("classifies absent, null and empty metadata as none", () => {
    expect(classifyStoredQuoteMetadata(null)).toEqual({
      format: "none",
      structuredCount: 0,
      legacyStringCount: 0,
    });
    expect(classifyStoredQuoteMetadata(undefined)).toEqual({
      format: "none",
      structuredCount: 0,
      legacyStringCount: 0,
    });
    expect(classifyStoredQuoteMetadata({})).toEqual({
      format: "none",
      structuredCount: 0,
      legacyStringCount: 0,
    });
    expect(classifyStoredQuoteMetadata({ quotes: "not-an-array" })).toEqual({
      format: "none",
      structuredCount: 0,
      legacyStringCount: 0,
    });
  });

  test("counts every string entry and ignores non-string entries", () => {
    expect(
      classifyStoredQuoteMetadata({
        quotes: ["first quote", "  second quote  ", "", "   ", 42, null],
      }),
    ).toEqual({
      format: "legacy_strings",
      structuredCount: 0,
      legacyStringCount: 4,
    });
  });

  test("detects structured quote metadata arrays", () => {
    expect(
      classifyStoredQuoteMetadata({
        pageQuotes: [{ evidenceId: "ev-1", quote: "first" }],
      }),
    ).toEqual({
      format: "structured",
      structuredCount: 1,
      legacyStringCount: 0,
    });
    expect(
      classifyStoredQuoteMetadata({
        quotes: [
          { evidence_id: "ev-1", quote: "first" },
          { evidenceId: "ev-2", quote: "second" },
        ],
      }),
    ).toEqual({
      format: "structured",
      structuredCount: 2,
      legacyStringCount: 0,
    });
    expect(
      classifyStoredQuoteMetadata({
        quotesByEvidence: [{ evidenceId: "ev-1", quote: "first" }],
        quoteBindings: [{ evidenceId: "ev-2", quote: "second" }],
        pinnedQuotes: [{ evidenceId: "ev-3", quote: "third" }],
      }),
    ).toEqual({
      format: "structured",
      structuredCount: 3,
      legacyStringCount: 0,
    });
  });

  test("detects mixed metadata and reports both exact counts", () => {
    expect(
      classifyStoredQuoteMetadata({
        quotes: ["legacy one", { evidenceId: "ev-1", quote: "structured one" }, "legacy two"],
        pageQuotes: [{ evidenceId: "ev-2", quote: "structured two" }],
      }),
    ).toEqual({
      format: "mixed",
      structuredCount: 2,
      legacyStringCount: 2,
    });
  });

  test("counts structured entries with empty string quotes and skips malformed ones", () => {
    expect(
      classifyStoredQuoteMetadata({
        pageQuotes: [{ evidenceId: "ev-1", quote: "   " }, { evidenceId: "ev-2" }, null, "string"],
        quotes: [{ quote: "" }],
      }),
    ).toEqual({
      format: "structured",
      structuredCount: 2,
      legacyStringCount: 0,
    });
    expect(
      classifyStoredQuoteMetadata({ quotes: [{ evidenceId: "ev-1", quote: "" }] }),
    ).toEqual({
      format: "structured",
      structuredCount: 1,
      legacyStringCount: 0,
    });
  });
});
