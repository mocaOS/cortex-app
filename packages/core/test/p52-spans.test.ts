/**
 * W52 §4.2 — final excerpt coverage checks.
 *
 * Positive and discriminating negative controls for `p52-spans.ts`. Every
 * fixture is local scripted data; the only seams are pure token estimators and
 * the existing `packRecallItems` packer.
 */

import { describe, expect, test } from "bun:test";

import {
  checkExcerptCoverage,
  findQuoteSpans,
  quoteEntailsValueUnit,
  type ReturnedExcerpt,
} from "../src/p52-spans.ts";
import { estimateTokensCount, packRecallItems } from "../src/excerpt.ts";

describe("p52 final excerpt coverage", () => {
  test("covers every required quote, source-bound, within budget", () => {
    const excerpts: ReturnedExcerpt[] = [
      {
        id: "ev-handbook",
        scopeId: "scope-policy",
        contentHash: "hash-handbook",
        content: "Handbook rule: A workshop reservation lasts two hours.",
      },
      {
        id: "ev-grant",
        scopeId: "scope-register",
        contentHash: "hash-grant",
        content:
          "Facilities lead approved four hours for Project A through Friday.",
      },
    ];
    const result = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "rule",
          quote: "A workshop reservation lasts two hours.",
          scopeId: "scope-policy",
          evidenceId: "ev-handbook",
          contentHash: "hash-handbook",
          sourceContent:
            "Handbook rule: A workshop reservation lasts two hours.",
        },
        {
          id: "grant",
          quote: "approved four hours for Project A",
          scopeId: "scope-register",
          evidenceId: "ev-grant",
          contentHash: "hash-grant",
          value: "four",
          unit: "hours",
        },
      ],
      excerpts,
      maxTokens: 100,
    });

    expect(result.ok).toBe(true);
    expect(result.demote).toBe(false);
    expect(result.coveredCount).toBe(2);
    expect(result.missing).toEqual([]);
    expect(result.reason).toBeUndefined();
    expect(result.budgetExceeded).toBe(false);
    expect(result.usedTokens).toBe(
      excerpts.reduce(
        (sum, excerpt) => sum + estimateTokensCount(excerpt.content),
        0,
      ),
    );
    const grant = result.requirements[1];
    expect(grant?.covered).toBe(true);
    expect(grant?.groundedInSource).toBeUndefined();
    expect(grant?.valueUnitMatched).toBe(true);
    expect(grant?.match?.excerptIndex).toBe(1);
    expect(grant?.match?.scopeId).toBe("scope-register");
    expect(grant?.match?.evidenceId).toBe("ev-grant");
    expect(grant?.match?.contentHash).toBe("hash-grant");
    expect(grant?.match?.utf16Start).toBe(
      excerpts[1]?.content.indexOf("approved four hours for Project A"),
    );
  });

  test("rejects the same value with a different unit", () => {
    expect(quoteEntailsValueUnit("Allowance: 4 hours", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 hour", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 hours", "4", "hour")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 days", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 4 days", "4", "days")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: four hours", "four", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: four days", "four", "hours")).toBe(false);
    // A boundary check keeps the value 4 from matching inside 40/4.5/-4.
    expect(quoteEntailsValueUnit("Allowance: 40 hours", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 4.5 hours", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: -4 hours", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 4 hours", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 Stunden", "4", "Stunde")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 Stunde", "4", "Stunden")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 Tage", "4", "Stunden")).toBe(false);

    // Value and unit must bind as one measurement, not occur independently.
    expect(
      quoteEntailsValueUnit("Approved for 4 days; 2 hours requested", "4", "hours"),
    ).toBe(false);
    expect(
      quoteEntailsValueUnit("Approved for 4 days; 2 hours requested", "2", "hours"),
    ).toBe(true);
    expect(
      quoteEntailsValueUnit("Approved for 4 days; 2 hours requested", "4", "days"),
    ).toBe(true);
    expect(
      quoteEntailsValueUnit("Approved for 4 hours; 2 days requested", "4", "days"),
    ).toBe(false);
    expect(
      quoteEntailsValueUnit("Approved for 4 hours; 2 days requested", "2", "days"),
    ).toBe(true);
    expect(
      quoteEntailsValueUnit("Approved for 4 days 2 hours requested", "4", "hours"),
    ).toBe(false);
    expect(
      quoteEntailsValueUnit("Approved for 4 hours 15 minutes", "4", "minutes"),
    ).toBe(false);
    expect(
      quoteEntailsValueUnit("Approved for 4 hours 15 minutes", "15", "minutes"),
    ).toBe(true);
    expect(
      quoteEntailsValueUnit("Approved for 4 hours 15 minutes", "4", "hours"),
    ).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4.5 hours", "4.5", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4.5 hours", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 4.5 days", "4.5", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 14 hours", "4", "hours")).toBe(false);
    expect(quoteEntailsValueUnit("Allowance: 4-hour grant", "4", "hour")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 (hours)", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: **4 hours**", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4\u00a0hours", "4", "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 days; 2 hours requested", "4", undefined)).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 days; 2 hours requested", undefined, "hours")).toBe(true);
    expect(quoteEntailsValueUnit("Allowance: 4 days; 2 hours requested", "4", "minutes")).toBe(false);

    const excerpt: ReturnedExcerpt = {
      id: "ev-grant",
      scopeId: "scope-register",
      contentHash: "hash-grant",
      content: "Project A — Allowance: 4 days",
    };
    const mismatched = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "allowance-a",
          quote: "Allowance: 4",
          scopeId: "scope-register",
          evidenceId: "ev-grant",
          contentHash: "hash-grant",
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [excerpt],
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.demote).toBe(true);
    expect(mismatched.missing).toEqual(["allowance-a"]);
    expect(mismatched.reason).toBe("value_unit_mismatch");
    expect(mismatched.requirements[0]?.matches).toHaveLength(1);
    expect(mismatched.requirements[0]?.valueUnitMatched).toBe(false);
    expect(mismatched.requirements[0]?.covered).toBe(false);

    const matchingUnit = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "allowance-a",
          quote: "Allowance: 4 days",
          scopeId: "scope-register",
          evidenceId: "ev-grant",
          contentHash: "hash-grant",
          value: "4",
          unit: "days",
        },
      ],
      excerpts: [excerpt],
    });
    expect(matchingUnit.ok).toBe(true);
    expect(matchingUnit.requirements[0]?.covered).toBe(true);

    const exactQuoteWithWrongUnit = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "exact-allowance",
          quote: "Allowance: 4 hours",
          scopeId: "scope-register",
          evidenceId: "ev-grant",
        },
      ],
      excerpts: [excerpt],
    });
    expect(exactQuoteWithWrongUnit.ok).toBe(false);
    expect(exactQuoteWithWrongUnit.requirements[0]?.reason).toBe(
      "quote_not_in_excerpts",
    );

    // A quote containing both tokens separately still fails unless 4 binds to
    // hours; the 2-hours measurement is a supported positive control.
    const mixedQuote = "Approved for 4 days; 2 hours requested";
    const mixedExcerpt: ReturnedExcerpt = {
      id: "ev-mixed",
      scopeId: "scope-register",
      content: `Decision: ${mixedQuote}.`,
    };
    const mixedMismatch = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "mixed-4-hours",
          quote: mixedQuote,
          scopeId: "scope-register",
          evidenceId: "ev-mixed",
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [mixedExcerpt],
    });
    expect(mixedMismatch.ok).toBe(false);
    expect(mixedMismatch.demote).toBe(true);
    expect(mixedMismatch.reason).toBe("value_unit_mismatch");
    expect(mixedMismatch.requirements[0]?.valueUnitMatched).toBe(false);
    expect(mixedMismatch.requirements[0]?.covered).toBe(false);

    const mixedSupported = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "mixed-2-hours",
          quote: mixedQuote,
          scopeId: "scope-register",
          evidenceId: "ev-mixed",
          value: "2",
          unit: "hours",
        },
      ],
      excerpts: [mixedExcerpt],
    });
    expect(mixedSupported.ok).toBe(true);
    expect(mixedSupported.requirements[0]?.valueUnitMatched).toBe(true);
    expect(mixedSupported.requirements[0]?.covered).toBe(true);
  });

  test("covers split passages across excerpts but rejects a quote split across their boundary", () => {
    const excerpts: ReturnedExcerpt[] = [
      {
        id: "ev-register",
        scopeId: "scope-register",
        content: "Project A grant: approved four hours.",
      },
      {
        id: "ev-register",
        scopeId: "scope-register",
        content: "Signed by the facilities lead on Monday.",
      },
    ];
    const distinctPassages = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "grant-value",
          quote: "approved four hours",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          value: "four",
          unit: "hours",
        },
        {
          id: "grant-signer",
          quote: "facilities lead on Monday",
          scopeId: "scope-register",
          evidenceId: "ev-register",
        },
      ],
      excerpts,
    });
    expect(distinctPassages.ok).toBe(true);
    expect(distinctPassages.coveredCount).toBe(2);
    expect(distinctPassages.requirements[0]?.match?.excerptIndex).toBe(0);
    expect(distinctPassages.requirements[1]?.match?.excerptIndex).toBe(1);

    const splitExcerpts: ReturnedExcerpt[] = [
      {
        id: "ev-register",
        scopeId: "scope-register",
        content: "Record: the allowance is four",
      },
      {
        id: "ev-register",
        scopeId: "scope-register",
        content: "hours for project A.",
      },
    ];
    const split = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "split-quote",
          quote: "the allowance is four hours",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          sourceContent: "Record: the allowance is four hours for project A.",
        },
      ],
      excerpts: splitExcerpts,
    });
    expect(split.ok).toBe(false);
    expect(split.demote).toBe(true);
    expect(split.missing).toEqual(["split-quote"]);
    expect(split.reason).toBe("quote_split_across_excerpts");
    const splitRequirement = split.requirements[0];
    expect(splitRequirement?.covered).toBe(false);
    expect(splitRequirement?.splitAcrossExcerpts).toBe(true);
    expect(splitRequirement?.matches).toEqual([]);

    // Whitespace at the excerpt boundary may be trimmed without changing the
    // fact that the exact quote is split across two excerpts.
    const trimmedSplit = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "split-trimmed",
          quote: "the allowance is four hours",
          scopeId: "scope-register",
          evidenceId: "ev-register",
        },
      ],
      excerpts: [
        {
          id: "ev-register",
          scopeId: "scope-register",
          content: "Record: the allowance is four ",
        },
        {
          id: "ev-register",
          scopeId: "scope-register",
          content: "hours for project A.",
        },
      ],
    });
    expect(trimmedSplit.ok).toBe(false);
    expect(trimmedSplit.requirements[0]?.reason).toBe(
      "quote_split_across_excerpts",
    );

    const whole = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "whole-quote",
          quote: "the allowance is four hours",
          scopeId: "scope-register",
          evidenceId: "ev-register",
        },
      ],
      excerpts: [
        {
          id: "ev-register",
          scopeId: "scope-register",
          content: "Record: the allowance is four hours for project A.",
        },
      ],
    });
    expect(whole.ok).toBe(true);
    expect(whole.requirements[0]?.covered).toBe(true);
  });

  test("binds duplicate quotes to the named source and reports duplicate occurrences", () => {
    const quote = "Approved: four hours for Project A";
    const duplicateExcerpts: ReturnedExcerpt[] = [
      {
        id: "ev-other",
        scopeId: "scope-other",
        content: `Copy of the same phrase. ${quote}`,
      },
      {
        id: "ev-target",
        scopeId: "scope-register",
        contentHash: "hash-target",
        content: `Target record. ${quote}`,
      },
    ];

    const target = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "target-quote",
          quote,
          scopeId: "scope-register",
          evidenceId: "ev-target",
          contentHash: "hash-target",
        },
      ],
      excerpts: duplicateExcerpts,
    });
    expect(target.ok).toBe(true);
    expect(target.requirements[0]?.match?.excerptIndex).toBe(1);
    expect(target.requirements[0]?.match?.scopeId).toBe("scope-register");
    expect(target.requirements[0]?.seenInOtherSource).toBe(true);

    const wrongSource = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "missing-source",
          quote,
          scopeId: "scope-register",
          evidenceId: "ev-absent",
        },
      ],
      excerpts: duplicateExcerpts,
    });
    expect(wrongSource.ok).toBe(false);
    expect(wrongSource.demote).toBe(true);
    expect(wrongSource.missing).toEqual(["missing-source"]);
    expect(wrongSource.reason).toBe("source_mismatch");
    expect(wrongSource.requirements[0]?.covered).toBe(false);
    expect(wrongSource.requirements[0]?.seenInOtherSource).toBe(true);

    const repeated = "Clause: 4 hours. Restated: 4 hours.";
    const repeatedSpans = findQuoteSpans(repeated, "4 hours");
    expect(repeatedSpans).toHaveLength(2);
    expect(repeatedSpans[0]?.occurrence).toBe(0);
    expect(repeatedSpans[1]?.occurrence).toBe(1);
    expect(repeatedSpans[0]?.utf16Start).toBe(repeated.indexOf("4 hours"));
    expect(repeatedSpans[1]?.utf16Start).toBe(repeated.lastIndexOf("4 hours"));

    const duplicateRequirements = checkExcerptCoverage({
      requiredQuotes: [
        { id: "first-role", quote: "4 hours", scopeId: "scope-register", evidenceId: "ev-target" },
        { id: "second-role", quote: "4 hours", scopeId: "scope-register", evidenceId: "ev-target" },
      ],
      excerpts: [
        {
          id: "ev-target",
          scopeId: "scope-register",
          content: repeated,
        },
      ],
    });
    expect(duplicateRequirements.ok).toBe(true);
    expect(duplicateRequirements.coveredCount).toBe(2);
    expect(duplicateRequirements.requirements[0]?.matches).toHaveLength(2);
    expect(duplicateRequirements.requirements[1]?.match?.occurrence).toBe(0);
    expect(duplicateRequirements.requirements[0]?.match?.utf16Start).toBe(8);

    // Overlapping duplicates are all reported in ascending offset order.
    expect(findQuoteSpans("aaaa", "aa").map((span) => span.utf16Start)).toEqual([
      0, 1, 2,
    ]);
  });

  test("reports exact Unicode offsets and covers Unicode quotes", () => {
    const encoder = new TextEncoder();
    const prefix = "📄😀 ";
    const quote = "Genehmigung: 4 Stunden 😀";
    const text = `${prefix}${quote} ✅`;
    const spans = findQuoteSpans(text, quote);
    expect(spans).toHaveLength(1);
    const span = spans[0];
    expect(span?.occurrence).toBe(0);
    expect(span?.utf16Start).toBe(prefix.length);
    expect(span?.utf16End).toBe(prefix.length + quote.length);
    expect(span?.codePointStart).toBe(3);
    expect(span?.codePointEnd).toBe(3 + Array.from(quote).length);
    expect(span?.utf8ByteStart).toBe(encoder.encode(prefix).length);
    expect(span?.utf8ByteEnd).toBe(
      encoder.encode(prefix).length + encoder.encode(quote).length,
    );
    expect(text.slice(span?.utf16Start, span?.utf16End)).toBe(quote);
    expect(
      Array.from(text)
        .slice(span?.codePointStart, span?.codePointEnd)
        .join(""),
    ).toBe(quote);

    const repeated = "4 hours 📄 4 hours";
    const repeatedSpans = findQuoteSpans(repeated, "4 hours");
    expect(repeatedSpans).toHaveLength(2);
    const second = repeatedSpans[1];
    expect(second?.utf16Start).toBe(repeated.lastIndexOf("4 hours"));
    expect(second?.codePointStart).toBe(
      Array.from(repeated.slice(0, second?.utf16Start)).length,
    );
    expect(second?.utf16Start).toBeGreaterThan(
      repeatedSpans[0]?.utf16Start ?? 0,
    );

    const unicodeCoverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "unicode-quote",
          quote,
          scopeId: "scope-de",
          evidenceId: "ev-de",
          sourceContent: text,
          value: "4",
          unit: "Stunde",
        },
      ],
      excerpts: [
        {
          id: "ev-de",
          scopeId: "scope-de",
          content: text,
        },
      ],
    });
    expect(unicodeCoverage.ok).toBe(true);
    expect(unicodeCoverage.requirements[0]?.valueUnitMatched).toBe(true);
    expect(unicodeCoverage.requirements[0]?.match?.codePointStart).toBe(3);
    expect(unicodeCoverage.requirements[0]?.match?.utf16Start).toBe(
      prefix.length,
    );

    // Combining marks count as separate code points after the base character.
    const combining = "e\u0301 Allowance: 4 hours";
    const combiningSpan = findQuoteSpans(combining, "4 hours")[0];
    expect(combiningSpan?.codePointStart).toBe(
      Array.from(combining.slice(0, combiningSpan?.utf16Start)).length,
    );
    expect(combiningSpan?.codePointStart).toBe(14);
  });

  test("detects a decisive passage lost under the token budget and keeps anchored support", () => {
    const decisiveQuote = "Decision: Project A is allowed 4 hours.";
    const documentText = `Workshop handbook\n\n${"Quarterly archive scheduling note for the winter term. ".repeat(20)}\n${decisiveQuote}\n`;
    const query = "quarterly archive scheduling note";
    const candidates = [{ id: "ev-register", content: documentText }];

    const tight = packRecallItems(candidates, { query, k: 1, maxTokens: 64 });
    expect(tight.usedTokens).toBeLessThanOrEqual(64);
    const tightItem = tight.items[0];
    expect(tightItem).toBeDefined();
    expect(tightItem?.content).not.toContain(decisiveQuote);

    const lost = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "decisive",
          quote: decisiveQuote,
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          sourceContent: documentText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [
        {
          id: tightItem?.id ?? "ev-register",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          content: tightItem?.content ?? "",
        },
      ],
      maxTokens: 64,
    });
    expect(lost.ok).toBe(false);
    expect(lost.demote).toBe(true);
    expect(lost.missing).toEqual(["decisive"]);
    expect(lost.reason).toBe("quote_lost_after_packing");
    expect(lost.budgetExceeded).toBe(false);
    expect(lost.usedTokens).toBeLessThanOrEqual(64);
    expect(lost.requirements[0]?.covered).toBe(false);
    expect(lost.requirements[0]?.groundedInSource).toBe(true);
    expect(lost.requirements[0]?.reason).toBe("quote_lost_after_packing");

    const generous = packRecallItems(candidates, { query, k: 1, maxTokens: 2048 });
    const generousItem = generous.items[0];
    expect(generousItem?.content).toContain(decisiveQuote);
    const kept = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "decisive",
          quote: decisiveQuote,
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          sourceContent: documentText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [
        {
          id: generousItem?.id ?? "ev-register",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          content: generousItem?.content ?? "",
        },
      ],
      maxTokens: 2048,
    });
    expect(kept.ok).toBe(true);
    expect(kept.demote).toBe(false);

    // Quote-anchored packing at the same tight budget preserves the decisive
    // passage; the coverage helper accepts it.
    const anchored = packRecallItems(candidates, {
      query,
      k: 1,
      maxTokens: 64,
      quotesById: new Map([["ev-register", [decisiveQuote]]]),
    });
    const anchoredItem = anchored.items[0];
    expect(anchored.usedTokens).toBeLessThanOrEqual(64);
    expect(anchoredItem?.content).toContain(decisiveQuote);
    const anchoredCoverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "decisive",
          quote: decisiveQuote,
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          sourceContent: documentText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [
        {
          id: anchoredItem?.id ?? "ev-register",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          contentHash: "hash-register",
          content: anchoredItem?.content ?? "",
        },
      ],
      maxTokens: 64,
    });
    expect(anchoredCoverage.ok).toBe(true);
    expect(anchoredCoverage.requirements[0]?.covered).toBe(true);
  });

  test("measures the reader token seam, fails closed over budget and grounds against the live parent", () => {
    const covered = [
      {
        id: "ev-register",
        scopeId: "scope-register",
        evidenceId: "ev-register",
        content: "Grant: four hours",
      },
    ];
    const requirement = {
      id: "grant",
      quote: "four hours",
      scopeId: "scope-register",
      evidenceId: "ev-register",
      value: "four",
      unit: "hours",
    };

    const measuredOverride = checkExcerptCoverage({
      requiredQuotes: [requirement],
      excerpts: [{ ...covered[0]!, tokens: 90 }],
      maxTokens: 100,
      estimateTokens: () => 10,
    });
    expect(measuredOverride.usedTokens).toBe(90);
    expect(measuredOverride.budgetExceeded).toBe(false);
    expect(measuredOverride.ok).toBe(true);

    const overBudget = checkExcerptCoverage({
      requiredQuotes: [requirement],
      excerpts: covered,
      maxTokens: 5,
      estimateTokens: (content) => content.length,
    });
    expect(overBudget.usedTokens).toBe(covered[0]!.content.length);
    expect(overBudget.budgetExceeded).toBe(true);
    expect(overBudget.ok).toBe(false);
    expect(overBudget.demote).toBe(true);
    expect(overBudget.reason).toBe("over_budget");
    expect(overBudget.requirements[0]?.covered).toBe(true);

    const measuredOverBudget = checkExcerptCoverage({
      requiredQuotes: [requirement],
      excerpts: [{ ...covered[0]!, tokens: 120 }],
      maxTokens: 100,
    });
    expect(measuredOverBudget.usedTokens).toBe(120);
    expect(measuredOverBudget.budgetExceeded).toBe(true);
    expect(measuredOverBudget.ok).toBe(false);
    expect(measuredOverBudget.reason).toBe("over_budget");

    // A quote present in the excerpt but absent from the supplied live parent
    // is ungrounded; an empty quote never passes.
    const ungrounded = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "fabricated",
          quote: "Allowance: 4 hours",
          scopeId: "scope-register",
          evidenceId: "ev-register",
          sourceContent: "Allowance: 4 days",
          value: "4",
          unit: "hours",
        },
        {
          id: "empty",
          quote: "   ",
          scopeId: "scope-register",
          evidenceId: "ev-register",
        },
        {
          id: "plain-missing",
          quote: "not present here",
          scopeId: "scope-register",
          evidenceId: "ev-register",
        },
      ],
      excerpts: [
        {
          id: "ev-register",
          scopeId: "scope-register",
          content: "Allowance: 4 hours",
        },
      ],
    });
    expect(ungrounded.ok).toBe(false);
    expect(ungrounded.demote).toBe(true);
    expect(ungrounded.missing).toEqual([
      "fabricated",
      "empty",
      "plain-missing",
    ]);
    expect(ungrounded.requirements[0]?.covered).toBe(false);
    expect(ungrounded.requirements[0]?.groundedInSource).toBe(false);
    expect(ungrounded.requirements[0]?.reason).toBe("quote_missing_from_source");
    expect(ungrounded.requirements[1]?.reason).toBe("empty_quote");
    expect(ungrounded.requirements[2]?.reason).toBe("quote_not_in_excerpts");
    expect(ungrounded.reason).toBe("quote_missing_from_source");
  });
});
