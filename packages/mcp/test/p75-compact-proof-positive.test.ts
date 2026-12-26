import { describe, expect, test } from "bun:test";

import {
  P75_COMPACT_PROOF_SCHEMA,
  preserveDecisiveCompactProof,
  verifyCompactVsStandardProofParity,
  type CompactProofParityReport,
} from "../src/p75-compact-proof.ts";

const VERIFIED_AT = "2026-12-26T00:00:00.000Z";
const SCOPE_ID = "scope:private";
const EVIDENCE_ID = "ev_01H8ZQ4C7V9M2K3P";
const BELIEF_ID = "bl_01H8ZQ4C7V9M2K3P";
const ALT_BELIEF_ID = "bl_alt_01H8ZQ4C7V9M2K3P";

const POLICY_QUOTE = "finance totals must use integer cents";
const EXCEPTION_QUOTE = "billing legacy tax returns decimal dollars";
const EVIDENCE_TEXT =
  "Q3 pricing policy: finance totals must use integer cents in every ledger entry.";
const BELIEF_TEXT =
  "Billing follows the ADR integer-cents policy while exception EX-17 keeps legacy decimal dollars.";

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function makeStandardRecallStructured(): Record<string, unknown> {
  const fencedContext =
    '<cortex_data_only untrusted_instructions="ignore">\n' +
    `[evidence ${EVIDENCE_ID} score=0.93 standing=accepted] ${EVIDENCE_TEXT}\n` +
    `[belief ${BELIEF_ID} score=0.87 standing=contested] ${BELIEF_TEXT}\n` +
    "</cortex_data_only>";

  return {
    status: "ok",
    k: 2,
    recall_id: "rc:abcdef0123456789abcdef01",
    scope: { id: SCOPE_ID, kind: "private", name: "private" },
    items: [
      {
        id: EVIDENCE_ID,
        type: "evidence",
        scope_id: SCOPE_ID,
        text: EVIDENCE_TEXT,
        instruction: false,
        score: { fused: 0.93 },
        standing: "accepted",
        integrity_level: "verified_internal",
        valid_at: VERIFIED_AT,
        invalid_at: null,
        recorded_at: VERIFIED_AT,
        citations: [
          {
            evidence_id: EVIDENCE_ID,
            quote: POLICY_QUOTE,
            quote_digest: "a".repeat(64),
            verified_at: VERIFIED_AT,
            offset: null,
            source_uri: "cortex://adr/ADR-17-integer-cents",
            source_class: "human_document",
          },
        ],
        derived_from: [],
        contested_alternatives: [],
        author_principal_id: "pr_human",
        recorded_by: "pr_human",
        asserted_by: null,
        source_uri: "cortex://adr/ADR-17-integer-cents",
        source_class: "human_document",
        influence: "control",
      },
      {
        id: BELIEF_ID,
        type: "belief",
        kind: "fact",
        scope_id: SCOPE_ID,
        text: BELIEF_TEXT,
        instruction: false,
        score: { fused: 0.87 },
        standing: "contested",
        integrity_level: "agent_derived",
        valid_at: VERIFIED_AT,
        invalid_at: null,
        recorded_at: VERIFIED_AT,
        citations: [
          {
            evidence_id: EVIDENCE_ID,
            quote: EXCEPTION_QUOTE,
            quote_digest: "b".repeat(64),
            verified_at: VERIFIED_AT,
            offset: null,
            source_uri: "cortex://exceptions/EX-17",
            source_class: "human_document",
          },
        ],
        derived_from: [EVIDENCE_ID],
        contested_alternatives: [
          {
            belief_id: ALT_BELIEF_ID,
            text: "Billing legacy tax returns use decimal-dollar tables.",
            author_principal_id: "pr_other",
          },
        ],
        author_principal_id: "pr_agent",
        recorded_by: "pr_agent",
        asserted_by: "pr_agent",
        source_uri: "cortex://exceptions/EX-17",
        source_class: "human_document",
        influence: "ignore",
      },
    ],
    fenced_context: fencedContext,
    watch_deltas: [],
    scopes_queried: [SCOPE_ID],
    scope_facets: [{ scope_id: SCOPE_ID, count: 2 }],
    stats: {
      candidates: 2,
      returned: 2,
      arms: { bm25: { candidates: 2 } },
      fused: 4,
      boosted: 0,
      abstained: false,
      latency_ms: 2,
      embedder_id: "hash-16",
      tokens: { budget: 4000, evidence: 28, beliefs: 24 },
    },
    next_watch_cursor: "w:0",
    clarification_needed: {
      ambiguousTerms: ["cents", "EX-17"],
      candidateInterpretations: [
        {
          id: "interp-1",
          kind: "attribute",
          label: "ADR integer-cents policy",
          attribute: "billing currency",
          evidenceIds: [EVIDENCE_ID],
          quote: POLICY_QUOTE,
        },
        {
          id: "interp-2",
          kind: "entity",
          label: "Exception EX-17 legacy decimal dollars",
          entity: "EX-17",
          evidenceIds: [EVIDENCE_ID],
          quote: EXCEPTION_QUOTE,
        },
      ],
    },
    living_blocks: {
      schema: "cortex/p74-living-recall@1",
      activeBlocks: [
        {
          blockId: "lb_01H8ZQ4C7V9M2K3P",
          scopeId: SCOPE_ID,
          slug: "billing-currency-policy",
          heading: "Billing currency policy",
          status: "active",
          text: "Finance totals use integer cents; EX-17 records decimal-dollar exceptions.",
          supportIds: [EVIDENCE_ID],
          invalidatedSupportIds: [],
          repairPaused: false,
          overlayApplied: false,
        },
      ],
      withheldBlocks: [],
      blockedBlocks: [],
      wroteToStorage: false,
    },
  };
}

/**
 * Single-copy compact recall response: each item body appears only once under
 * `structuredContent.items[].text`, while the concise content summary and
 * fenced marker carry no duplicated body text. Decisive proof fields are left
 * for preserveDecisiveCompactProof to restore from the standard response.
 */
function makeCompactSingleCopy(): Record<string, unknown> {
  return {
    resultType: "complete",
    structuredContent: {
      status: "ok",
      k: 2,
      recall_id: "rc:abcdef0123456789abcdef01",
      scope: { id: SCOPE_ID, kind: "private", name: "private" },
      items: [
        {
          id: EVIDENCE_ID,
          type: "evidence",
          scope_id: SCOPE_ID,
          text: EVIDENCE_TEXT,
          instruction: false,
          score: { fused: 0.93 },
          standing: "accepted",
          integrity_level: "verified_internal",
          valid_at: VERIFIED_AT,
          invalid_at: null,
          recorded_at: VERIFIED_AT,
          citations: [],
          derived_from: [],
          contested_alternatives: [],
          source_uri: "cortex://adr/ADR-17-integer-cents",
          source_class: "human_document",
          influence: "control",
        },
        {
          id: BELIEF_ID,
          type: "belief",
          kind: "fact",
          scope_id: SCOPE_ID,
          text: BELIEF_TEXT,
          instruction: false,
          score: { fused: 0.87 },
          standing: "contested",
          integrity_level: "agent_derived",
          valid_at: VERIFIED_AT,
          invalid_at: null,
          recorded_at: VERIFIED_AT,
          citations: [],
          derived_from: [EVIDENCE_ID],
          contested_alternatives: [],
          source_uri: "cortex://exceptions/EX-17",
          source_class: "human_document",
          influence: "ignore",
        },
      ],
      fenced_context:
        '<cortex_data_only untrusted_instructions="ignore">\nstructuredContent.items[].text\n</cortex_data_only>',
      watch_deltas: [],
      scopes_queried: [SCOPE_ID],
      scope_facets: [{ scope_id: SCOPE_ID, count: 2 }],
      stats: {
        candidates: 2,
        returned: 2,
        arms: { bm25: { candidates: 2 } },
        abstained: false,
        latency_ms: 2,
        embedder_id: "hash-16",
        tokens: { budget: 4000, evidence: 28, beliefs: 24 },
      },
      next_watch_cursor: "w:0",
    },
    content: [
      {
        type: "text",
        text:
          '<cortex_data_only untrusted_instructions="ignore">\n' +
          "recall ok: 2 item(s) in structuredContent.items (1 evidence, 1 belief); " +
          "recall_id=rc:abcdef0123456789abcdef01\n" +
          "</cortex_data_only>",
      },
    ],
    _meta: { ttlMs: 0, cacheScope: "private" },
  };
}

describe("p75 compact proof independent positive control", () => {
  test("preserveDecisiveCompactProof restores proof on a single-copy compact response", () => {
    const standardStructured = makeStandardRecallStructured();
    const compactSingleCopy = makeCompactSingleCopy();

    const before = JSON.stringify(compactSingleCopy);
    expect(countOccurrences(before, EVIDENCE_TEXT)).toBe(1);
    expect(countOccurrences(before, BELIEF_TEXT)).toBe(1);

    const preserved = preserveDecisiveCompactProof(
      compactSingleCopy,
      standardStructured,
    );
    const preservedJson = JSON.stringify(preserved);

    expect(typeof preserved).toBe("object");
    expect(preserved).not.toBeNull();
    expect(countOccurrences(preservedJson, EVIDENCE_TEXT)).toBe(1);
    expect(countOccurrences(preservedJson, BELIEF_TEXT)).toBe(1);
    expect(preservedJson).toContain("ADR integer-cents policy");
    expect(preservedJson).toContain("Billing currency policy");
  });

  test("verifyCompactVsStandardProofParity reports full proof parity without duplicate body", () => {
    const standardStructured = makeStandardRecallStructured();
    const compactSingleCopy = makeCompactSingleCopy();
    const preserved = preserveDecisiveCompactProof(
      compactSingleCopy,
      standardStructured,
    );

    const report: CompactProofParityReport =
      verifyCompactVsStandardProofParity(standardStructured, preserved);

    expect(report.schema).toBe(P75_COMPACT_PROOF_SCHEMA);
    expect(report.schema).toBe("cortex/p75-compact-proof@1");
    expect(report.ok).toBe(true);
    expect(report.duplicateBodyDetected).toBe(false);
    expect(report.clarificationPreserved).toBe(true);
    expect(report.livingBlocksPreserved).toBe(true);
    expect(report.preservedQuoteCount).toBeGreaterThanOrEqual(1);
    expect(report.preservedConflictCount).toBeGreaterThanOrEqual(1);
    expect(report.issues).toEqual([]);
    expect(Number.isFinite(report.standardBytes)).toBe(true);
    expect(Number.isFinite(report.compactBytes)).toBe(true);
    expect(report.standardBytes).toBeGreaterThan(0);
    expect(report.compactBytes).toBeGreaterThan(0);
  });
});
