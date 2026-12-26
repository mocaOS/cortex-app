/**
 * Wave 68 — grounded answer packets, ambiguity clarification and synthesis gate.
 */

import { describe, expect, test } from "bun:test";

import { estimateTokensCount } from "../src/excerpt.ts";
import { formatCompactEvidenceLocator } from "../src/p59-evidence-bundle.ts";
import {
  GROUNDED_PACKET_FENCE_CLOSE,
  GROUNDED_PACKET_FENCE_OPEN,
  GROUNDED_PACKET_SCHEMA,
  buildGroundedEvidencePacket,
  detectAmbiguousQueryClarification,
  verifyGroundedSynthesis,
  type GroundedPacketCandidate,
} from "../src/p68-grounded-packet.ts";

const POLICY_URI = "upload://engineering/duration-policy.md";

function candidate(
  evidenceId: string,
  overrides: Partial<GroundedPacketCandidate> = {},
): GroundedPacketCandidate {
  return {
    evidenceId,
    scopeId: "scope-core",
    contentHash: `hash-${evidenceId}`,
    verbatimQuote: `Verbatim quote for ${evidenceId}.`,
    locator: {
      kind: "section",
      sourceUri: POLICY_URI,
      headingPath: ["3 Durations", "3.1 Public API"],
      section: "3.1 Public API",
      startLine: 12,
      endLine: 14,
    },
    validAt: 1_700_000_000_000,
    recordedAt: 1_700_000_100_000,
    supportRole: "decisive_quote",
    active: true,
    score: 0.9,
    ...overrides,
  };
}

function assertCitationTuple(
  item: ReturnType<typeof buildGroundedEvidencePacket>["items"][number],
): void {
  expect(item.evidenceId.trim().length).toBeGreaterThan(0);
  expect(item.scopeId.trim().length).toBeGreaterThan(0);
  expect(item.contentHash.trim().length).toBeGreaterThan(0);
  expect(item.verbatimQuote.trim().length).toBeGreaterThan(0);
  expect(item.locator.kind.trim().length).toBeGreaterThan(0);
  expect(Number.isFinite(item.validAt)).toBe(true);
  expect(Number.isFinite(item.recordedAt)).toBe(true);
  expect(typeof item.supportRole).toBe("string");
  expect(item.supportRole.trim().length).toBeGreaterThan(0);
  expect(formatCompactEvidenceLocator(item.locator).trim().length).toBeGreaterThan(0);
  expect(item.citation).toContain(item.evidenceId);
}

describe("buildGroundedEvidencePacket", () => {
  test("packs resolvable citation tuples inside the strict serialized budget", () => {
    const items: GroundedPacketCandidate[] = [
      candidate("ev-rule", {
        verbatimQuote: "The public API requires durations in milliseconds.",
        supportRole: "decisive_quote",
        score: 0.99,
      }),
      candidate("ev-code", {
        verbatimQuote: "export function formatDuration(valueMs: number): string {",
        supportRole: "code_symbol_locator",
        symbolId: "src/exporters/legacy.ts#formatDuration",
        locator: {
          kind: "lines",
          sourceUri: "github://cortex/repo/src/exporters/legacy.ts",
          startLine: 18,
          endLine: 20,
        },
        score: 0.8,
      }),
      candidate("ev-commentary", {
        verbatimQuote: "Optional background commentary that repeats the rule.",
        supportRole: "commentary",
        required: false,
        score: 0.1,
      }),
    ];
    const maxTokens = 512;
    const packet = buildGroundedEvidencePacket(items, "How long are API durations?", {
      maxTokens,
    });
    expect(packet.schema).toBe(GROUNDED_PACKET_SCHEMA);
    expect(packet.instruction).toBe(false);
    expect(packet.complete).toBe(true);
    expect(packet.items.length).toBeGreaterThanOrEqual(1);
    expect(packet.usedTokens).toBeLessThanOrEqual(maxTokens);
    expect(estimateTokensCount(packet.serialized)).toBeLessThanOrEqual(maxTokens);
    expect(packet.serialized).toBe(JSON.stringify(packet.envelope));
    for (const item of packet.items) assertCitationTuple(item);
    const rule = packet.items.find((item) => item.evidenceId === "ev-rule");
    expect(rule?.verbatimQuote).toBe("The public API requires durations in milliseconds.");
    const ruleLocatorText = formatCompactEvidenceLocator(rule?.locator ?? { kind: "document" });
    expect(ruleLocatorText).toContain(POLICY_URI);
    expect(ruleLocatorText).toContain("3.1 Public API");
    expect(rule?.validAt).toBe(1_700_000_000_000);
    expect(rule?.recordedAt).toBe(1_700_000_100_000);
    expect(rule?.supportRole).toBe("decisive_quote");
  });

  test("fences and counts fence overhead against strict all-in maxTokens", () => {
    const packet = buildGroundedEvidencePacket(
      [candidate("ev-rule", { verbatimQuote: "Durations are in milliseconds." })],
      "Which duration unit is required?",
      { maxTokens: 512, fence: true },
    );
    expect(packet.usedTokens).toBeLessThanOrEqual(512);
    expect(packet.context.startsWith(GROUNDED_PACKET_FENCE_OPEN)).toBe(true);
    expect(packet.context.endsWith(GROUNDED_PACKET_FENCE_CLOSE)).toBe(true);
    expect(packet.items.length).toBe(1);
    expect(packet.complete).toBe(true);
  });

  test("omits inactive and unresolvable candidates without inventing coordinates", () => {
    const packet = buildGroundedEvidencePacket(
      [
        candidate("ev-active", { verbatimQuote: "Active rule quote." }),
        candidate("ev-inactive", { active: false, verbatimQuote: "Old rule quote." }),
        {
          evidenceId: "ev-broken",
          scopeId: "scope-core",
          contentHash: "hash-broken",
          verbatimQuote: "Broken quote with no recordedAt or locator anchor.",
          locator: { kind: "document" },
          validAt: 1,
        },
      ],
      "active rule",
      { maxTokens: 512 },
    );
    expect(packet.items.map((item) => item.evidenceId)).toEqual(["ev-active"]);
    expect(packet.omittedInactiveIds).toContain("ev-inactive");
    expect(packet.omittedUnresolvable.some((entry) => entry.evidenceId === "ev-broken")).toBe(true);
    for (const item of packet.items) assertCitationTuple(item);
  });

  test("bounds a tight budget by dropping whole citations, never slicing quotes", () => {
    const longQuote = "The approval policy requires a second reviewer for every exception. ".repeat(8);
    const items = [
      candidate("ev-long", {
        verbatimQuote: longQuote.trim(),
        required: true,
        score: 1,
      }),
      candidate("ev-short", {
        verbatimQuote: "Second approval required.",
        required: false,
        score: 0.2,
      }),
    ];
    for (const budget of [20, 48, 96, 160, 512]) {
      const packet = buildGroundedEvidencePacket(items, "approval exception reviewer", {
        maxTokens: budget,
      });
      expect(packet.usedTokens).toBeLessThanOrEqual(budget);
      expect(estimateTokensCount(packet.serialized)).toBeLessThanOrEqual(budget);
      for (const item of packet.items) {
        const original = items.find((entry) => entry.evidenceId === item.evidenceId);
        expect(item.verbatimQuote).toBe(original?.verbatimQuote ?? "");
        assertCitationTuple(item);
      }
    }
  });

  test("surfaces explicit conflicts with both quotes and standings, never newest-wins collapse", () => {
    const older = candidate("ev-allow", {
      verbatimQuote: "Legacy exporters may emit durations in seconds.",
      standing: "accepted",
      claimKey: "duration-unit",
      validAt: 1_000,
      recordedAt: 2_000,
      score: 0.8,
    });
    const newer = candidate("ev-deny", {
      verbatimQuote: "All exporters must emit durations in milliseconds.",
      standing: "contested",
      claimKey: "duration-unit",
      validAt: 3_000,
      recordedAt: 4_000,
      score: 0.9,
    });
    const packet = buildGroundedEvidencePacket(
      [older, newer],
      "What unit may exporters emit?",
      { maxTokens: 512, conflictPairs: [["ev-allow", "ev-deny"]] },
    );
    expect(packet.complete).toBe(true);
    expect(packet.items.map((item) => item.evidenceId)).toEqual(
      expect.arrayContaining(["ev-allow", "ev-deny"]),
    );
    expect(packet.conflicts).toHaveLength(1);
    const conflict = packet.conflicts[0];
    expect(conflict?.evidenceIds).toEqual(["ev-allow", "ev-deny"]);
    expect(conflict?.quotes.a).toBe("Legacy exporters may emit durations in seconds.");
    expect(conflict?.quotes.b).toBe("All exporters must emit durations in milliseconds.");
    expect(conflict?.standings).toEqual({ a: "accepted", b: "contested" });
    expect(conflict?.sides[0]?.standing).toBe("accepted");
    expect(conflict?.sides[1]?.standing).toBe("contested");
    expect(conflict?.resolutionPolicy).toBe("surface_both_never_newest_wins");
    expect(conflict?.newerEvidenceId).toBe("ev-deny");
    expect(packet.consumerInstruction.toLowerCase()).toContain("conflict");
    expect(packet.serialized).toContain("surface_both_never_newest_wins");
  });

  test("infers same-claim conflicts and drops both sides together when budget cannot fit the pair", () => {
    const left = candidate("ev-left", {
      verbatimQuote: "The retention window is thirty days.",
      claimKey: "retention-window",
      standing: "corroborated",
      score: 0.95,
    });
    const right = candidate("ev-right", {
      verbatimQuote: "The retention window is ninety days.",
      claimKey: "retention-window",
      standing: "contested",
      score: 0.85,
    });
    const full = buildGroundedEvidencePacket([left, right], "retention window", {
      maxTokens: 512,
    });
    expect(full.conflicts).toHaveLength(1);
    expect(full.conflicts[0]?.kind).toBe("same_claim");
    expect(full.items).toHaveLength(2);

    const tight = buildGroundedEvidencePacket([left, right], "retention window", {
      maxTokens: 60,
    });
    expect(tight.usedTokens).toBeLessThanOrEqual(60);
    expect(tight.complete).toBe(false);
    const packedIds = new Set(tight.items.map((item) => item.evidenceId));
    expect(packedIds.has("ev-left") && packedIds.has("ev-right")).toBe(false);
    expect(packedIds.has("ev-left") || packedIds.has("ev-right")).toBe(false);
    expect(tight.conflicts).toHaveLength(0);
  });

  test("marks unresolved explicit conflict pairs as incomplete", () => {
    const packet = buildGroundedEvidencePacket([candidate("ev-present")], "duration", {
      maxTokens: 256,
      conflictPairs: [["ev-present", "ev-missing"]],
    });
    expect(packet.complete).toBe(false);
    expect(packet.sufficient).toBe(false);
    expect(packet.unresolvedConflictPairs).toHaveLength(1);
    expect(packet.unresolvedConflictPairs[0]?.evidenceIds).toEqual([
      "ev-present",
      "ev-missing",
    ]);
    expect(packet.conflicts).toHaveLength(0);
  });

  test("counting query with partial facet coverage withholds a confident exact count", () => {
    const items = [
      candidate("ev-north", {
        verbatimQuote: "Invoices in the north region are paid.",
        facets: ["north"],
        score: 0.9,
      }),
      candidate("ev-south", {
        verbatimQuote: "Invoices in the south region are paid.",
        facets: ["south"],
        score: 0.8,
      }),
    ];
    const packet = buildGroundedEvidencePacket(
      items,
      "How many invoices for north, south, and east are paid?",
      { maxTokens: 512 },
    );
    expect(packet.partialCoverage).toBe(true);
    expect(packet.missingFacets).toContain("east");
    expect(packet.missingFactGuard.active).toBe(true);
    expect(packet.missingFactGuard.queryKind).toBe("count");
    expect(packet.missingFactGuard.withholdConfidentAnswer).toBe(true);
    expect(packet.missingFactGuard.instruction.toLowerCase()).toContain("withhold");
    expect(packet.missingFactGuard.instruction.toLowerCase()).toContain("exact count");
    expect(packet.consumerInstruction.toLowerCase()).toContain("withhold");
    expect(packet.serialized).toContain("partialCoverage");

    const budgetClipped = buildGroundedEvidencePacket(
      items,
      "How many invoices for north and south are paid?",
      { maxTokens: 150 },
    );
    expect(budgetClipped.usedTokens).toBeLessThanOrEqual(150);
    expect(budgetClipped.partialCoverage).toBe(true);
    expect(budgetClipped.missingFacets.length).toBeGreaterThan(0);
    expect(budgetClipped.missingFactGuard.withholdConfidentAnswer).toBe(true);
  });

  test("complete counting and temporal interval coverage does not trigger the guard", () => {
    const completeCount = buildGroundedEvidencePacket(
      [
        candidate("ev-north", {
          verbatimQuote: "Invoices in the north region are paid.",
          facets: ["north"],
        }),
        candidate("ev-south", {
          verbatimQuote: "Invoices in the south region are paid.",
          facets: ["south"],
        }),
      ],
      "How many invoices for north and south are paid?",
      { maxTokens: 512 },
    );
    expect(completeCount.partialCoverage).toBe(false);
    expect(completeCount.missingFacets).toEqual([]);
    expect(completeCount.missingFactGuard.active).toBe(false);
    expect(completeCount.missingFactGuard.withholdConfidentAnswer).toBe(false);

    const partialInterval = buildGroundedEvidencePacket(
      [
        candidate("ev-q1", {
          verbatimQuote: "Q1 incidents were logged in the ledger.",
          facets: ["Q1"],
        }),
      ],
      "How many incidents in Q1 and Q2?",
      { maxTokens: 512 },
    );
    expect(partialInterval.partialCoverage).toBe(true);
    expect(partialInterval.missingFacets).toContain("Q2");
    expect(partialInterval.missingFactGuard.queryKind).toBe("count");
    expect(partialInterval.missingFactGuard.withholdConfidentAnswer).toBe(true);
  });

  test("temporal range query missing an endpoint withholds a confident exact date", () => {
    const packet = buildGroundedEvidencePacket(
      [
        candidate("ev-2023", {
          verbatimQuote: "Coverage begins in 2023 under the policy.",
          facets: ["2023"],
        }),
      ],
      "What is the coverage window from 2023 to 2026?",
      { maxTokens: 512 },
    );
    expect(packet.partialCoverage).toBe(true);
    expect(packet.missingFacets).toContain("2026");
    expect(packet.missingFactGuard.queryKind).toBe("interval");
    expect(packet.missingFactGuard.instruction.toLowerCase()).toContain("withhold");
    expect(packet.missingFactGuard.instruction.toLowerCase()).toContain("date");
  });

  test("honors item-declared partial coverage metadata on a counting query", () => {
    const packet = buildGroundedEvidencePacket(
      [
        candidate("ev-partial", {
          verbatimQuote: "Seven invoices were paid in the north region.",
          coverage: { complete: false, covered: 7, total: 10 },
        }),
      ],
      "How many invoices are paid?",
      { maxTokens: 512 },
    );
    expect(packet.partialCoverage).toBe(true);
    expect(packet.missingFacets.length).toBeGreaterThan(0);
    expect(packet.missingFactGuard.withholdConfidentAnswer).toBe(true);
  });

  test("non-counting queries never trigger the missing-fact guard", () => {
    const packet = buildGroundedEvidencePacket(
      [
        candidate("ev-a", {
          verbatimQuote: "The public API requires milliseconds.",
          coverage: { complete: false, missingFacets: ["east"] },
        }),
      ],
      "What unit does the public API require?",
      { maxTokens: 512 },
    );
    expect(packet.partialCoverage).toBe(false);
    expect(packet.missingFacets).toEqual([]);
    expect(packet.missingFactGuard.queryKind).toBe("none");
    expect(packet.missingFactGuard.active).toBe(false);
  });
});

describe("detectAmbiguousQueryClarification", () => {
  test("flags an ambiguous short query matching competing entities", () => {
    const result = detectAmbiguousQueryClarification("atlas", [
      {
        evidenceId: "ev-atlas-api",
        scopeId: "scope-core",
        content: "Atlas API timeout is 30 seconds.",
        score: 0.9,
      },
      {
        evidenceId: "ev-atlas-backup",
        scopeId: "scope-core",
        content: "Atlas Backup retains snapshots for 7 days.",
        score: 0.85,
      },
    ]);
    expect(result.ambiguous).toBe(true);
    expect(result.clarificationNeeded).not.toBeNull();
    expect(result.clarificationNeeded?.ambiguousTerms).toContain("atlas");
    expect(
      result.clarificationNeeded?.candidateInterpretations.length,
    ).toBeGreaterThanOrEqual(2);
    const labels = result.clarificationNeeded?.candidateInterpretations.map(
      (entry) => entry.label,
    );
    expect(labels).toContain("atlas api");
    expect(labels).toContain("atlas backup");
    expect(result.reason).toBe("multiple_entities");
  });

  test("flags competing scopes and competing attributes", () => {
    const scopes = detectAmbiguousQueryClarification("threshold", [
      {
        evidenceId: "ev-scope-a",
        scopeId: "scope-a",
        content: "Approval threshold is 500 for team purchases.",
        score: 0.9,
      },
      {
        evidenceId: "ev-scope-b",
        scopeId: "scope-b",
        content: "Approval threshold is 5000 for team purchases.",
        score: 0.8,
      },
    ]);
    expect(scopes.ambiguous).toBe(true);
    expect(scopes.reason).toBe("multiple_scopes");
    expect(scopes.candidateInterpretations.map((entry) => entry.label)).toEqual([
      "scope-a",
      "scope-b",
    ]);

    const attributes = detectAmbiguousQueryClarification("atlas", [
      {
        evidenceId: "ev-timeout",
        scopeId: "scope-core",
        subject: "Atlas",
        attribute: "timeout",
        content: "Atlas timeout is 30 seconds.",
        score: 0.9,
      },
      {
        evidenceId: "ev-limit",
        scopeId: "scope-core",
        subject: "Atlas",
        attribute: "limit",
        content: "Atlas limit is 100 requests.",
        score: 0.8,
      },
    ]);
    expect(attributes.ambiguous).toBe(true);
    expect(attributes.reason).toBe("multiple_attributes");
    expect(attributes.candidateInterpretations.map((entry) => entry.label)).toEqual([
      "timeout",
      "limit",
    ]);

    const inferredAttributes = detectAmbiguousQueryClarification("atlas", [
      {
        evidenceId: "ev-inferred-timeout",
        scopeId: "scope-core",
        content: "Atlas timeout is 30 seconds.",
      },
      {
        evidenceId: "ev-inferred-limit",
        scopeId: "scope-core",
        content: "Atlas limit is 100 requests.",
      },
    ]);
    expect(inferredAttributes.ambiguous).toBe(true);
    expect(inferredAttributes.reason).toBe("multiple_attributes");
  });

  test("does not falsely trigger on specific unambiguous topic phrases", () => {
    const topic = detectAmbiguousQueryClarification("data retention policy", [
      {
        evidenceId: "ev-topic-1",
        scopeId: "scope-core",
        content: "The data retention policy applies to all records.",
        score: 0.9,
      },
      {
        evidenceId: "ev-topic-2",
        scopeId: "scope-core",
        content: "Quarterly review confirms the data retention policy is current.",
        score: 0.8,
      },
    ]);
    expect(topic.ambiguous).toBe(false);
    expect(topic.clarificationNeeded).toBeNull();
    expect(topic.candidateInterpretations).toEqual([]);

    const framedTopic = detectAmbiguousQueryClarification(
      "What is the data retention policy?",
      [
        {
          evidenceId: "ev-topic-1",
          scopeId: "scope-core",
          content: "The data retention policy applies to all records.",
        },
        {
          evidenceId: "ev-topic-2",
          scopeId: "scope-core",
          content: "Quarterly review confirms the data retention policy is current.",
        },
      ],
    );
    expect(framedTopic.ambiguous).toBe(false);
    expect(framedTopic.clarificationNeeded).toBeNull();

    const focused = detectAmbiguousQueryClarification("atlas api timeout", [
      {
        evidenceId: "ev-api",
        scopeId: "scope-core",
        content: "Atlas API timeout is 30 seconds.",
        score: 0.9,
      },
      {
        evidenceId: "ev-backup",
        scopeId: "scope-core",
        content: "Atlas Backup retains snapshots for 7 days.",
        score: 0.8,
      },
    ]);
    expect(focused.ambiguous).toBe(false);
    expect(focused.clarificationNeeded).toBeNull();

    const specificCode = detectAmbiguousQueryClarification("POL-04.2.1 limit", [
      {
        evidenceId: "ev-code-a",
        scopeId: "scope-core",
        content: "POL-04.2.1 limit is 500.",
      },
      {
        evidenceId: "ev-code-b",
        scopeId: "scope-core",
        content: "POL-04.2.2 limit is 900.",
      },
    ]);
    expect(specificCode.ambiguous).toBe(false);

    const sameSubject = detectAmbiguousQueryClarification("mercury", [
      {
        evidenceId: "ev-m1",
        scopeId: "scope-core",
        content: "Mercury is a planet.",
      },
      {
        evidenceId: "ev-m2",
        scopeId: "scope-core",
        content: "Mercury has no moons.",
      },
    ]);
    expect(sameSubject.ambiguous).toBe(false);
  });
});

describe("verifyGroundedSynthesis", () => {
  function fixturePacket(budget = 512) {
    return buildGroundedEvidencePacket(
      [
        candidate("ev-rule", {
          verbatimQuote: "The public API requires durations in milliseconds.",
          score: 1,
        }),
        candidate("ev-exception", {
          verbatimQuote: "Compatibility exception EX-42 approves seconds for the legacy exporter.",
          supportRole: "exception_quote",
          score: 0.8,
        }),
      ],
      "Which duration unit does the public API require for legacy exporters?",
      { maxTokens: budget },
    );
  }

  test("accepts sentences citing an existing packet id and verbatim quote span", () => {
    const packet = fixturePacket();
    const result = verifyGroundedSynthesis(
      [
        'The public API requires milliseconds [ev-rule] "The public API requires durations in milliseconds."',
        'The legacy exporter may use seconds [ev-exception] "Compatibility exception EX-42 approves seconds for the legacy exporter."',
      ],
      packet,
    );
    expect(result.verified).toBe(true);
    expect(result.rejectedCount).toBe(0);
    expect(result.sentenceCount).toBe(2);
    expect(result.results[0]?.citedEvidenceIds).toEqual(["ev-rule"]);
    expect(result.results[0]?.verifiedQuoteSpans).toEqual([
      "The public API requires durations in milliseconds.",
    ]);
    expect(packet.items.every((item) => item.verbatimQuote.length > 0)).toBe(true);
  });

  test("accepts a sentence carrying the full verbatim quote without quote marks", () => {
    const result = verifyGroundedSynthesis(
      [
        "The public API requires durations in milliseconds. [ev-rule]",
      ],
      fixturePacket(),
    );
    expect(result.verified).toBe(true);
    expect(result.results[0]?.verifiedQuoteSpans.length).toBe(1);
  });

  test("rejects 100% of uncited, unknown-id, paraphrased and hallucinated sentences", () => {
    const packet = fixturePacket();
    const result = verifyGroundedSynthesis(
      [
        '"The public API requires durations in milliseconds."',
        'The API requires milliseconds [ev-unknown] "The public API requires durations in milliseconds."',
        "Durations are in milliseconds [ev-rule]",
        'The API requires nanoseconds [ev-rule] "The public API requires nanoseconds."',
        'The exception approves seconds [ev-rule] "Compatibility exception EX-42 approves seconds for the legacy exporter."',
      ],
      packet,
    );
    expect(result.verified).toBe(false);
    expect(result.rejectedCount).toBe(5);
    expect(result.verifiedCount).toBe(0);
    expect(result.failures[0]?.reasons).toContain("uncited");
    expect(result.failures[1]?.reasons).toContain("unknown_citation");
    expect(result.failures[2]?.reasons).toContain("missing_verbatim_quote");
    expect(result.failures[3]?.reasons).toContain("quote_not_verbatim");
    expect(result.failures[4]?.reasons).toContain("quote_not_verbatim");
  });

  test("rejects a mixed synthesis when any single sentence is ungrounded", () => {
    const packet = fixturePacket();
    const result = verifyGroundedSynthesis(
      [
        'Milliseconds are required [ev-rule] "The public API requires durations in milliseconds."',
        "Milliseconds are required [ev-rule]",
      ],
      packet,
    );
    expect(result.verified).toBe(false);
    expect(result.rejectedCount).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.index).toBe(1);
  });

  test("supports structured sentence inputs and requires complete packets only when asked", () => {
    const packet = fixturePacket();
    const structured = verifyGroundedSynthesis(
      [
        {
          text: "The API requires milliseconds.",
          evidenceId: "ev-rule",
          quote: "The public API requires durations in milliseconds.",
        },
      ],
      packet,
    );
    expect(structured.verified).toBe(true);

    const partial = buildGroundedEvidencePacket(
      [
        candidate("ev-partial", {
          verbatimQuote: "Seven invoices were paid.",
          coverage: { complete: false, covered: 7, total: 10 },
        }),
      ],
      "How many invoices are paid?",
      { maxTokens: 512 },
    );
    const sentence =
      'Seven invoices were paid [ev-partial] "Seven invoices were paid."';
    const relaxed = verifyGroundedSynthesis([sentence], partial);
    expect(relaxed.verified).toBe(true);
    expect(relaxed.partialCoverage).toBe(true);
    const strict = verifyGroundedSynthesis([sentence], partial, {
      requireCompletePacket: true,
    });
    expect(strict.verified).toBe(false);
    expect(strict.reasons).toContain("packet_incomplete");
  });
});
