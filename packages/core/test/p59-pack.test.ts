/**
 * Wave 59 §6 — compact, citation-safe evidence bundle packing.
 *
 * Pins the complete-set-first packer, atomic citation boundary (never slice a
 * decisive quote mid-citation), evidence-only recall projection with verified
 * locators, exact serialized budget accounting (JSON + fence), and tail-fact
 * survival on a 4,000-character document against head truncation.
 */

import { describe, expect, test } from "bun:test";

import { estimateTokensCount } from "../src/excerpt.ts";
import {
  extractEvidenceLocator,
  verifyEvidenceLocator,
  type EvidenceLocator,
  type EvidenceLocatorEvidence,
} from "../src/evidence-locator.ts";
import {
  EVIDENCE_BUNDLE_BUDGET_STANDARD,
  EVIDENCE_BUNDLE_BUDGET_TIGHT,
  EVIDENCE_BUNDLE_FENCE_CLOSE,
  EVIDENCE_BUNDLE_FENCE_OPEN,
  EVIDENCE_BUNDLE_SCHEMA,
  compactEvidenceLocator,
  fenceEvidenceBundle,
  filterEvidenceOnlyItems,
  formatCompactEvidenceLocator,
  packEvidenceBundle,
  projectEvidenceOnlyItems,
  type EvidenceBundleItem,
  type PackedEvidenceBundle,
} from "../src/p59-evidence-bundle.ts";
import type { RecallItem } from "../src/types.ts";

const POLICY_URI = "upload://engineering/duration-policy.md";
const CODE_URI = "github://acme/repo/src/exporters/legacy.ts";
const POLICY_REV = "rev-2026-12-24a";
const CODE_REV = "commit-a1b2c3d";

const RULE_COMMENTARY =
  "Optional surrounding narrative around the rule that should be dropped when the budget is tight. ".repeat(
    28,
  );

function requiredFixture(): EvidenceBundleItem[] {
  return [
    {
      id: "ev-rule-ms",
      role: "decisive_quote",
      quote: "The public API requires durations in milliseconds.",
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      contentHash: "hash-rule-ms",
      commentary: RULE_COMMENTARY,
      locator: {
        kind: "section",
        sourceUri: POLICY_URI,
        contentHash: "hash-rule-ms",
        headingPath: ["3 Durations", "3.1 Public API"],
        section: "3.1 Public API",
        page: 3,
        startLine: 12,
        endLine: 14,
      },
    },
    {
      id: "ev-approval-ex42",
      role: "approval_span",
      quote:
        "Compatibility exception EX-42 approves seconds only for the legacy exporter.",
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      contentHash: "hash-approval-ex42",
      locator: {
        kind: "page",
        sourceUri: POLICY_URI,
        contentHash: "hash-approval-ex42",
        page: 7,
        section: "A.2 Exception EX-42",
        startLine: 40,
        endLine: 42,
      },
    },
    {
      id: "ev-revocation-ex42",
      role: "revocation_span",
      quote: "Exception EX-42 is revoked effective 2026-12-24.",
      sourceUri: POLICY_URI,
      revision: "rev-2026-12-24b",
      contentHash: "hash-revocation-ex42",
      locator: {
        kind: "page",
        sourceUri: POLICY_URI,
        contentHash: "hash-revocation-ex42",
        page: 7,
        section: "A.3 Revocation",
        startLine: 44,
        endLine: 46,
      },
    },
    {
      id: "ev-code-format-duration",
      role: "code_symbol_locator",
      quote: "export function formatDuration(valueMs: number): string {",
      sourceUri: CODE_URI,
      revision: CODE_REV,
      contentHash: "hash-code-format-duration",
      symbolId: "src/exporters/legacy.ts#formatDuration",
      locator: {
        kind: "lines",
        sourceUri: CODE_URI,
        contentHash: "hash-code-format-duration",
        startLine: 18,
        endLine: 20,
      },
    },
    {
      id: "ev-bridge-upload",
      role: "bridge_span",
      quote: "The worker upload path calls the shared duration formatter.",
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      contentHash: "hash-bridge-upload",
      locator: {
        kind: "section",
        sourceUri: POLICY_URI,
        contentHash: "hash-bridge-upload",
        headingPath: ["4 Call Paths", "4.2 Worker Upload"],
        section: "4.2 Worker Upload",
        startLine: 70,
        endLine: 72,
      },
    },
  ];
}

const LONG_COMMENTARY =
  "Surrounding commentary for the neighboring paragraph that is useful only after support is complete. ".repeat(
    27,
  );

function commentaryFixture(): EvidenceBundleItem[] {
  return [
    {
      id: "ctx-worker",
      role: "commentary",
      quote: LONG_COMMENTARY,
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      score: 0.9,
      locator: {
        kind: "section",
        sourceUri: POLICY_URI,
        headingPath: ["4 Call Paths"],
        section: "4 Call Paths",
      },
    },
    {
      id: "ctx-background",
      role: "commentary",
      quote: LONG_COMMENTARY,
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      score: 0.8,
      locator: {
        kind: "section",
        sourceUri: POLICY_URI,
        headingPath: ["1 Background"],
        section: "1 Background",
      },
    },
    {
      id: "ctx-notes",
      role: "context",
      quote: LONG_COMMENTARY,
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      score: 0.7,
      locator: {
        kind: "section",
        sourceUri: POLICY_URI,
        headingPath: ["5 Notes"],
        section: "5 Notes",
      },
    },
  ];
}

function quotesById(items: readonly EvidenceBundleItem[]): Map<string, string> {
  return new Map(items.map((item) => [item.id, item.quote]));
}

describe("p59 complete-set-first evidence bundle packing", () => {
  test("1024-token budget packs every required role verbatim and drops commentary", () => {
    const required = requiredFixture();
    const commentary = commentaryFixture();
    const all = [...required, ...commentary];
    const result = packEvidenceBundle(all, {
      maxTokens: EVIDENCE_BUNDLE_BUDGET_TIGHT,
    });

    expect(result.complete).toBe(true);
    expect(result.clippedRequiredRoles).toEqual([]);
    expect(result.clippedRequiredItemIds).toEqual([]);
    expect(result.coveredRoles).toEqual([
      "decisive_quote",
      "approval_span",
      "revocation_span",
      "code_symbol_locator",
      "bridge_span",
    ]);
    expect(result.clippedRequiredRoles).toHaveLength(0);
    expect(result.omittedCommentaryItemIds).toContain("ev-rule-ms");
    expect(result.omittedOptionalItemIds.length).toBeGreaterThan(0);
    expect(result.items.some((item) => item.role === "commentary")).toBe(false);
    expect(result.items.some((item) => item.role === "context")).toBe(false);

    const originals = quotesById(all);
    for (const item of result.items) {
      expect(item.quote).toBe(originals.get(item.id) as string);
    }
    for (const input of required) {
      const packed = result.items.find((item) => item.id === input.id);
      expect(packed).toBeDefined();
      expect(packed?.quote).toBe(input.quote);
      expect(packed?.required).toBe(true);
      expect(result.serialized).toContain(JSON.stringify(input.quote).slice(1, -1));
    }

    expect(result.usedTokens).toBe(estimateTokensCount(result.context));
    expect(result.usedChars).toBe(result.context.length);
    expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(
      EVIDENCE_BUNDLE_BUDGET_TIGHT,
    );
    expect(result.context.length).toBeLessThanOrEqual(
      EVIDENCE_BUNDLE_BUDGET_TIGHT * 4,
    );
    expect(result.fencedContext).toBe(
      `${EVIDENCE_BUNDLE_FENCE_OPEN}\n${result.serialized}\n${EVIDENCE_BUNDLE_FENCE_CLOSE}`,
    );
    expect(result.fencedContext).toBe(result.context);

    const envelope = JSON.parse(result.serialized) as {
      schema: string;
      instruction: boolean;
      complete: boolean;
      clippedRequiredRoles: string[];
      items: Array<{
        id: string;
        role: string;
        quote: string;
        citation: string;
        sourceUri?: string;
        revision?: string;
        symbolId?: string;
        locator: Record<string, unknown>;
      }>;
    };
    expect(envelope.schema).toBe(EVIDENCE_BUNDLE_SCHEMA);
    expect(envelope.instruction).toBe(false);
    expect(envelope.complete).toBe(true);
    expect(envelope.clippedRequiredRoles).toEqual([]);
    expect(envelope.items).toHaveLength(required.length);

    const rule = envelope.items.find((item) => item.id === "ev-rule-ms");
    expect(rule?.role).toBe("decisive_quote");
    expect(rule?.sourceUri).toBe(POLICY_URI);
    expect(rule?.revision).toBe(POLICY_REV);
    expect(rule?.locator.sourceUri).toBe(POLICY_URI);
    expect(rule?.locator.revision).toBe(POLICY_REV);
    expect(rule?.locator.page).toBe(3);
    expect(rule?.locator.section).toBe("3.1 Public API");
    expect(rule?.locator.startLine).toBe(12);
    expect(rule?.locator.endLine).toBe(14);

    const code = envelope.items.find(
      (item) => item.id === "ev-code-format-duration",
    );
    expect(code?.role).toBe("code_symbol_locator");
    expect(code?.symbolId).toBe("src/exporters/legacy.ts#formatDuration");
    expect(code?.locator.symbolId).toBe("src/exporters/legacy.ts#formatDuration");
    expect(code?.citation).toContain(CODE_URI);
    expect(code?.citation).toContain(`rev=${CODE_REV}`);
    expect(code?.citation).toContain("sym=src/exporters/legacy.ts#formatDuration");
    expect(code?.citation).toContain("L18\u2013L20");

    // With the standard budget the lower-priority commentary fits intact.
    const wide = packEvidenceBundle(all, {
      maxTokens: EVIDENCE_BUNDLE_BUDGET_STANDARD,
    });
    expect(wide.complete).toBe(true);
    expect(wide.omittedOptionalItemIds).toEqual([]);
    expect(wide.omittedCommentaryItemIds).toEqual([]);
    expect(wide.items.filter((item) => item.role === "commentary")).toHaveLength(2);
    expect(wide.items.find((item) => item.id === "ctx-notes")?.role).toBe("context");
    expect(wide.items.find((item) => item.id === "ev-rule-ms")?.commentary).toBe(
      RULE_COMMENTARY,
    );
    expect(estimateTokensCount(wide.context)).toBeLessThanOrEqual(
      EVIDENCE_BUNDLE_BUDGET_STANDARD,
    );
  });

  test("compact locator formatting preserves source URI, revision, coordinates and symbol id", () => {
    const locator = compactEvidenceLocator(
      {
        kind: "section",
        sourceUri: POLICY_URI,
        contentHash: "hash-rule-ms",
        headingPath: ["3 Durations", "3.1 Public API"],
        section: "3.1 Public API",
        page: 3,
        pageEnd: 4,
        startLine: 12,
        endLine: 14,
      },
      { revision: POLICY_REV, symbolId: "formatDuration" },
    );

    expect(locator).toMatchObject({
      kind: "section",
      sourceUri: POLICY_URI,
      revision: POLICY_REV,
      contentHash: "hash-rule-ms",
      page: 3,
      pageEnd: 4,
      headingPath: ["3 Durations", "3.1 Public API"],
      section: "3.1 Public API",
      startLine: 12,
      endLine: 14,
      symbolId: "formatDuration",
    });

    const formatted = formatCompactEvidenceLocator(locator);
    expect(formatted).toContain(POLICY_URI);
    expect(formatted).toContain(`rev=${POLICY_REV}`);
    expect(formatted).toContain("pp. 3\u20134");
    expect(formatted).toContain("3 Durations > 3.1 Public API");
    expect(formatted).toContain("L12\u2013L14");
    expect(formatted).toContain("sym=formatDuration");
    expect(formatted.split(" \u00b7 ").length).toBeGreaterThanOrEqual(5);

    expect(formatCompactEvidenceLocator({ kind: "document" })).toBe("document");
    const symbolOnly = compactEvidenceLocator(undefined, {
      sourceUri: CODE_URI,
      revision: CODE_REV,
      symbolId: "formatDuration",
    });
    expect(symbolOnly.kind).toBe("symbol");
    const symbolFormatted = formatCompactEvidenceLocator(symbolOnly);
    expect(symbolFormatted).toContain(CODE_URI);
    expect(symbolFormatted).toContain(`rev=${CODE_REV}`);
    expect(symbolFormatted).toContain("sym=formatDuration");
  });

  test("shrinking budget across a citation boundary reports clippedRequiredRoles and never slices a quote", () => {
    const required = requiredFixture();
    const full = packEvidenceBundle(required, {
      maxTokens: EVIDENCE_BUNDLE_BUDGET_STANDARD,
      includeOptional: false,
    });
    expect(full.complete).toBe(true);
    const fullTokens = full.usedTokens;
    expect(fullTokens).toBeLessThan(EVIDENCE_BUNDLE_BUDGET_TIGHT);

    const originals = quotesById(required);
    const snippets = new Map(
      required.map((item) => [
        item.id,
        item.quote.slice(0, Math.min(24, item.quote.length)),
      ]),
    );

    let previousComplete = true;
    let transitionBudget = -1;
    for (
      let budget = fullTokens + 8;
      budget >= Math.max(1, fullTokens - 160);
      budget -= 1
    ) {
      const result = packEvidenceBundle(required, {
        maxTokens: budget,
        includeOptional: false,
      });
      expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(budget);
      expect(result.context.length).toBeLessThanOrEqual(budget * 4);
      expect(result.complete).toBe(result.clippedRequiredRoles.length === 0);
      expect(result.complete).toBe(result.clippedRequiredItemIds.length === 0);

      for (const item of result.items) {
        expect(item.quote).toBe(originals.get(item.id) as string);
      }
      const includedIds = new Set(result.items.map((item) => item.id));
      for (const input of required) {
        if (includedIds.has(input.id)) continue;
        expect(result.clippedRequiredItemIds).toContain(input.id);
        expect(result.clippedRequiredRoles).toContain(input.role);
        // Clipped quotes are dropped whole: not even a leading fragment leaks.
        expect(result.serialized).not.toContain(snippets.get(input.id) as string);
      }

      if (previousComplete && !result.complete) {
        transitionBudget = budget;
        expect(result.clippedRequiredRoles.length).toBeGreaterThan(0);
        expect(result.clippedRequiredItemIds.length).toBeGreaterThan(0);
        expect(result.clippedRequiredRoles).toContain("bridge_span");
        expect(result.coveredRoles).not.toContain("bridge_span");
        const parsed = JSON.parse(result.serialized) as {
          complete: boolean;
          clippedRequiredRoles: string[];
        };
        expect(parsed.complete).toBe(false);
        expect(parsed.clippedRequiredRoles).toContain("bridge_span");
      }
      previousComplete = result.complete;
    }

    expect(transitionBudget).toBeGreaterThan(0);
    const below = packEvidenceBundle(required, {
      maxTokens: transitionBudget,
      includeOptional: false,
    });
    expect(below.complete).toBe(false);
    expect(below.clippedRequiredRoles.length).toBeGreaterThan(0);
    const above = packEvidenceBundle(required, {
      maxTokens: transitionBudget + 1,
      includeOptional: false,
    });
    expect(above.complete).toBe(true);
    expect(above.clippedRequiredRoles).toEqual([]);
  });

  test("serialized envelope strictly obeys maxTokens including JSON escaping and fence overhead", () => {
    const tricky: EvidenceBundleItem[] = [
      ...requiredFixture(),
      {
        id: "ev-tricky",
        role: "supporting_quote",
        quote: 'He said: "use \\"newline\\"\\nmilliseconds" \u2014 \u4fdd\u8bc1.',
        sourceUri: POLICY_URI,
        revision: POLICY_REV,
        contentHash: "hash-tricky",
        locator: {
          kind: "section",
          sourceUri: POLICY_URI,
          section: "Quotes",
        },
      },
    ];
    const all = [...tricky, ...commentaryFixture()];
    const originals = quotesById(all);
    for (const maxTokens of [4096, 1024, 512, 256, 128, 64, 48, 32, 16]) {
      const result: PackedEvidenceBundle = packEvidenceBundle(all, { maxTokens });
      expect(result.maxTokens).toBe(maxTokens);
      expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(maxTokens);
      expect(result.context.length).toBeLessThanOrEqual(maxTokens * 4);
      expect(result.serialized.length).toBeLessThanOrEqual(maxTokens * 4);
      expect(result.usedTokens).toBe(estimateTokensCount(result.context));
      expect(result.usedChars).toBe(result.context.length);
      expect(result.fencedContext).toBe(
        fenceEvidenceBundle(result.serialized),
      );
      expect(result.complete).toBe(result.clippedRequiredRoles.length === 0);
      expect(result.instruction).toBe(false);
      for (const item of result.items) {
        expect(item.quote).toBe(originals.get(item.id) as string);
      }
      const parsed = JSON.parse(result.serialized) as Record<string, unknown>;
      expect(typeof parsed).toBe("object");
      if (result.items.length > 0) {
        expect(parsed.items).toEqual(result.items);
      }
    }

    // Fence overhead is counted: the same budget fits the bare JSON envelope
    // but clips the required item once the `<cortex_data_only>` fence is on.
    const one = [requiredFixture()[0] as EvidenceBundleItem];
    const bareProbe = packEvidenceBundle(one, {
      maxTokens: EVIDENCE_BUNDLE_BUDGET_STANDARD,
      fence: false,
      includeOptional: false,
    });
    const bareTokens = estimateTokensCount(bareProbe.serialized);
    const fencedProbeTokens = estimateTokensCount(
      fenceEvidenceBundle(bareProbe.serialized),
    );
    expect(fencedProbeTokens).toBeGreaterThan(bareTokens);

    const bareTight = packEvidenceBundle(one, {
      maxTokens: bareTokens,
      fence: false,
      includeOptional: false,
    });
    expect(bareTight.complete).toBe(true);

    const fencedTight = packEvidenceBundle(one, {
      maxTokens: bareTokens,
      includeOptional: false,
    });
    expect(fencedTight.complete).toBe(false);
    expect(fencedTight.clippedRequiredRoles).toEqual(["decisive_quote"]);
    expect(fencedTight.fencedContext).toBe(fencedTight.context);
    expect(estimateTokensCount(fencedTight.context)).toBeLessThanOrEqual(bareTokens);
  });

  test("4,000-char document with facts at the tail achieves 100% fact survival versus head truncation", () => {
    const facts = [
      "The compatibility exception approves seconds only for formatDuration.",
      "Exception approval expires on 2026-12-31 for the legacy exporter.",
      "The revocation names only the legacy exporter symbol formatDuration.",
      "The shared formatter requires milliseconds on every public path.",
      "The worker upload path calls the shared formatter without conversion.",
    ];
    const suffix = facts.join("\n");
    const baseLines = [
      "# Long duration policy log",
      "",
      "## Narrative",
      "",
    ];
    let base = `${baseLines.join("\n")}\n`;
    let padCount = 0;
    while (base.length + suffix.length + 160 < 4000) {
      padCount += 1;
      baseLines.push(
        `Paragraph ${padCount}: routine archival narrative without decisions or durations, lorem ipsum dolor sit amet consectetur.`,
      );
      base = `${baseLines.join("\n")}\n`;
    }
    const neededPad = 4000 - (base.length + suffix.length);
    const padLine = "p".repeat(neededPad - 1);
    const document = `${base}${padLine}\n${suffix}`;
    expect(document.length).toBe(4000);

    const sourceUri = "upload://archive/long-policy.md";
    const contentHash = "hash-long-policy-4000";
    const documentLines = document.split("\n");
    const roles = [
      "decisive_quote",
      "rule_quote",
      "approval_span",
      "revocation_span",
      "bridge_span",
    ] as const;
    const metadata = { headingPath: ["Long duration policy log"] };
    const items: EvidenceBundleItem[] = facts.map((fact, index) => {
      const line = documentLines.indexOf(fact) + 1;
      expect(line).toBeGreaterThan(1);
      const locator = extractEvidenceLocator({
        content: document,
        sourceUri,
        contentHash,
        metadata: { ...metadata, startLine: line, endLine: line },
      });
      const evidence: EvidenceLocatorEvidence = {
        content: document,
        contentHash,
        sourceUri,
        metadata: { ...metadata, startLine: line, endLine: line },
      };
      expect(verifyEvidenceLocator(locator, evidence).verified).toBe(true);
      return {
        id: `tail-fact-${index + 1}`,
        role: roles[index] as string,
        quote: fact,
        sourceUri,
        revision: "v9",
        contentHash,
        locator,
      };
    });

    const budget = 768;
    const result = packEvidenceBundle(items, { maxTokens: budget });
    expect(result.complete).toBe(true);
    expect(result.clippedRequiredRoles).toEqual([]);
    expect(result.items).toHaveLength(facts.length);
    expect(estimateTokensCount(result.context)).toBeLessThanOrEqual(budget);

    const parsed = JSON.parse(result.serialized) as {
      complete: boolean;
      items: Array<{ quote: string }>;
    };
    const packedQuotes = new Set(parsed.items.map((item) => item.quote));
    for (const fact of facts) {
      expect(packedQuotes.has(fact)).toBe(true);
      expect(result.serialized).toContain(JSON.stringify(fact).slice(1, -1));
    }
    expect(facts.filter((fact) => packedQuotes.has(fact))).toHaveLength(
      facts.length,
    );

    // Contrast: naive head truncation at the same character budget loses all
    // tail facts even though it spends the full budget.
    const head = document.slice(0, budget * 4);
    expect(head.length).toBeLessThan(document.length);
    for (const fact of facts) {
      expect(head).not.toContain(fact);
    }
  });
});

describe("p59 evidence-only recall projection", () => {
  const EVIDENCE_CONTENT = [
    "# Duration Policy",
    "",
    "## 3 Durations",
    "",
    "The public API requires durations in milliseconds.",
    "The legacy exporter converts milliseconds to seconds under EX-42.",
  ].join("\n");
  const CONTENT_HASH = "hash-policy-evidence";
  const LOCATOR_METADATA = {
    headingPath: ["Duration Policy", "3 Durations"],
    startLine: 5,
    endLine: 6,
  };
  const VERIFIED_LOCATOR = extractEvidenceLocator({
    content: EVIDENCE_CONTENT,
    sourceUri: POLICY_URI,
    contentHash: CONTENT_HASH,
    metadata: LOCATOR_METADATA,
  });

  const verifiedEvidence: RecallItem = {
    id: "ev-policy-rule",
    type: "evidence",
    scopeId: "scope-policy",
    score: 0.9,
    content: EVIDENCE_CONTENT,
    instruction: false,
    contentHash: CONTENT_HASH,
    integrity: "trusted_human",
    recordedAt: 1_766_524_800_000,
    sourceUri: POLICY_URI,
    locator: VERIFIED_LOCATOR,
  };

  const fabricatedLocator: EvidenceLocator = {
    kind: "lines",
    sourceUri: POLICY_URI,
    contentHash: CONTENT_HASH,
    startLine: 5,
    endLine: 999,
  };
  const unverifiedEvidence: RecallItem = {
    id: "ev-fabricated-lines",
    type: "evidence",
    scopeId: "scope-policy",
    score: 0.85,
    content: EVIDENCE_CONTENT,
    instruction: false,
    contentHash: CONTENT_HASH,
    integrity: "verified_internal",
    recordedAt: 1_766_524_800_000,
    sourceUri: POLICY_URI,
    locator: fabricatedLocator,
  };

  const unlocatedEvidence: RecallItem = {
    id: "ev-no-locator",
    type: "evidence",
    scopeId: "scope-policy",
    score: 0.8,
    content: "A passage without any structured locator.",
    instruction: false,
    contentHash: "hash-no-locator",
    integrity: "verified_internal",
    recordedAt: 1_766_524_800_000,
    sourceUri: POLICY_URI,
  };

  const derivedBelief: RecallItem = {
    id: "belief-seconds-allowed",
    type: "belief",
    scopeId: "scope-policy",
    score: 0.95,
    content: "The public API accepts seconds under EX-42.",
    instruction: false,
    contentHash: "hash-belief-seconds-allowed",
    integrity: "agent_derived",
    recordedAt: 1_766_524_800_000,
    standing: "proposed",
    citations: [
      {
        evidenceId: "ev-policy-rule",
        contentHash: "wrong-content-hash",
        quote: "The public API requires durations in milliseconds.",
        sourceUri: POLICY_URI,
        locator: VERIFIED_LOCATOR,
      },
    ],
  };

  test("returns exact evidence passages with verified locators and excludes beliefs", () => {
    expect(
      verifyEvidenceLocator(VERIFIED_LOCATOR, {
        content: EVIDENCE_CONTENT,
        contentHash: CONTENT_HASH,
        sourceUri: POLICY_URI,
        metadata: LOCATOR_METADATA,
      }),
    ).toEqual({ verified: true, reasons: [] });

    const items = [
      verifiedEvidence,
      unverifiedEvidence,
      unlocatedEvidence,
      derivedBelief,
    ];
    const filtered = filterEvidenceOnlyItems(items);

    expect(filtered).toEqual([verifiedEvidence]);
    expect(filtered[0]).toBe(verifiedEvidence);
    expect(filtered[0]?.content).toBe(EVIDENCE_CONTENT);
    expect(filtered[0]?.type).toBe("evidence");
    expect(filtered[0]?.instruction).toBe(false);
    expect(filtered[0]?.locator).toEqual(VERIFIED_LOCATOR);
    expect(filtered.some((item) => item.type === "belief")).toBe(false);

    const projection = projectEvidenceOnlyItems(items);
    expect(projection.items).toEqual([verifiedEvidence]);
    expect(projection.verifiedLocatorIds).toEqual(["ev-policy-rule"]);
    expect(projection.omittedIds).toContain("ev-fabricated-lines");
    expect(projection.omittedIds).toContain("ev-no-locator");
    expect(projection.omittedIds).toContain("belief-seconds-allowed");
    expect(projection.omittedBeliefIds).toEqual(["belief-seconds-allowed"]);
    expect(projection.unverifiedIds).toEqual(["ev-fabricated-lines"]);
    expect(
      projection.omitted.find((entry) => entry.id === "ev-fabricated-lines")
        ?.reason,
    ).toBe("unverified_locator");
    expect(
      projection.omitted.find((entry) => entry.id === "ev-fabricated-lines")
        ?.details,
    ).toContain("line_range_unverified");
    expect(
      projection.omitted.find((entry) => entry.id === "ev-no-locator")?.reason,
    ).toBe("missing_locator");
    expect(
      projection.omitted.find((entry) => entry.id === "belief-seconds-allowed")
        ?.reason,
    ).toBe("belief_excluded");
  });

  test("unverified derived beliefs stay excluded when beliefs are explicitly requested", () => {
    const unverifiedBeliefResult = filterEvidenceOnlyItems(
      [verifiedEvidence, derivedBelief],
      { includeBeliefs: true },
    );
    expect(unverifiedBeliefResult).toEqual([verifiedEvidence]);

    const verifiedBelief: RecallItem = {
      ...derivedBelief,
      id: "belief-verified-seconds",
      citations: [
        {
          evidenceId: "ev-policy-rule",
          contentHash: CONTENT_HASH,
          quote: "The legacy exporter converts milliseconds to seconds under EX-42.",
          sourceUri: POLICY_URI,
          locator: VERIFIED_LOCATOR,
        },
      ],
    };
    const evidenceById: Record<string, EvidenceLocatorEvidence> = {
      "ev-policy-rule": {
        content: EVIDENCE_CONTENT,
        contentHash: CONTENT_HASH,
        sourceUri: POLICY_URI,
        metadata: LOCATOR_METADATA,
      },
    };
    const withVerifiedBelief = filterEvidenceOnlyItems(
      [verifiedEvidence, derivedBelief, verifiedBelief],
      { includeBeliefs: true, evidenceById },
    );
    expect(withVerifiedBelief).toEqual([verifiedEvidence, verifiedBelief]);

    const excludeWins = filterEvidenceOnlyItems(
      [verifiedEvidence, verifiedBelief],
      { includeBeliefs: true, excludeBeliefs: true, evidenceById },
    );
    expect(excludeWins).toEqual([verifiedEvidence]);
  });

  test("can derive a missing locator and still returns the exact passage", () => {
    const item: RecallItem = {
      id: "ev-derived",
      type: "evidence",
      scopeId: "scope-policy",
      score: 0.7,
      content: EVIDENCE_CONTENT,
      instruction: false,
      contentHash: CONTENT_HASH,
      integrity: "trusted_human",
      recordedAt: 1_766_524_800_000,
      sourceUri: POLICY_URI,
    };
    const projection = projectEvidenceOnlyItems([item], {
      deriveLocator: true,
      evidenceById: {
        "ev-derived": {
          content: EVIDENCE_CONTENT,
          contentHash: CONTENT_HASH,
          sourceUri: POLICY_URI,
          metadata: LOCATOR_METADATA,
        },
      },
    });
    expect(projection.items).toHaveLength(1);
    const derived = projection.items[0];
    expect(derived?.content).toBe(EVIDENCE_CONTENT);
    expect(derived?.locator).toBeDefined();
    expect(derived?.locator?.sourceUri).toBe(POLICY_URI);
    expect(derived?.locator?.headingPath).toEqual([
      "Duration Policy",
      "3 Durations",
    ]);
    expect(projection.verifiedLocatorIds).toEqual(["ev-derived"]);
  });
});
