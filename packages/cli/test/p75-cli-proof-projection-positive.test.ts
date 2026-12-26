/**
 * Independent positive control for the Wave 75 CLI/REST proof projection.
 *
 * Imports only the frozen consumer surface from
 * `../src/p75-cli-proof-projection.ts` and checks the two positive outcome
 * shapes:
 *   - a connected recall response carrying verified quotes, structured
 *     clarification guidance and read-only living blocks;
 *   - an authorized empty scope answered as an honest `nothing_known`.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_CLI_PROOF_SCHEMA,
  classifyCliRecallOutcome,
  type CliRecallOutcomeView,
  type CliReachabilityStatus,
} from "../src/p75-cli-proof-projection.ts";

const NOW = 1_797_000_000_000;
const QUERY = "How must billing exports round amounts?";
const VERIFIED_QUOTE =
  "Billing exports must be rounded to integer cents before transfer.";
const VERIFIED_QUOTE_DIGEST =
  "011ba18ec94a9ee88e073feab7dad0c5c560b12ab7d7aca77d141b2988ffe444";
const VERIFIED_AT = "2026-12-26T00:05:00.000Z";

const CLARIFICATION_NEEDED: Record<string, unknown> = {
  ambiguousTerms: ["Billing exporter"],
  candidateInterpretations: [
    {
      id: "interp-billing-exporter",
      kind: "entity",
      label: "Billing exporter",
      entity: "Billing exporter",
      evidenceIds: ["evidence-policy-1"],
      quote: VERIFIED_QUOTE,
    },
  ],
};

const LIVING_BLOCKS: Record<string, unknown> = {
  schema: "cortex/p74-living-recall@1",
  activeBlocks: [
    {
      blockId: "block-billing-rounding",
      scopeId: "scope_finance",
      slug: "billing-rounding",
      heading: "Billing exporter rounding",
      status: "active",
      text: "Billing exports are rounded to integer cents.",
      supportIds: ["evidence-policy-1"],
      invalidatedSupportIds: [],
      repairPaused: false,
      overlayApplied: false,
    },
  ],
  withheldBlocks: [],
  blockedBlocks: [],
  wroteToStorage: false,
};

function makeVerifiedCitation(
  evidenceId: string,
  contentHash: string,
  quote: string,
  quoteDigest: string,
): Record<string, unknown> {
  return {
    evidenceId,
    contentHash,
    quote,
    quoteDigest,
    verifiedAt: VERIFIED_AT,
    quoteStatus: "verified",
    sourceUri: `upload://finance/${evidenceId}.md`,
  };
}

function makeConnectedResponse(): Record<string, unknown> {
  return {
    success: true,
    scope: "scope_finance",
    status: "ok",
    items: [
      {
        id: "belief-billing-rounding",
        type: "belief",
        scopeId: "scope_finance",
        score: 0.96,
        content: "Billing exports are rounded to integer cents.",
        instruction: false,
        contentHash: "a".repeat(64),
        integrity: "verified_internal",
        recordedAt: NOW,
        citations: [
          makeVerifiedCitation(
            "evidence-policy-1",
            "b".repeat(64),
            VERIFIED_QUOTE,
            VERIFIED_QUOTE_DIGEST,
          ),
        ],
      },
      {
        id: "evidence-refunds-rounding",
        type: "evidence",
        scopeId: "scope_finance",
        score: 0.88,
        content: VERIFIED_QUOTE,
        instruction: false,
        contentHash: "c".repeat(64),
        integrity: "verified_internal",
        recordedAt: NOW,
        citations: [
          makeVerifiedCitation(
            "evidence-refunds-1",
            "d".repeat(64),
            "Refund exports are also rounded to integer cents.",
            "e".repeat(64),
          ),
        ],
      },
    ],
    watchDeltas: [],
    fencedContext:
      '<cortex_data_only untrusted_instructions="ignore">\n[belief belief-billing-rounding trust=verified_internal] Billing exports are rounded to integer cents.\n</cortex_data_only>',
    stats: {
      scopeId: "scope_finance",
      query: QUERY,
      k: 8,
      fts: { candidates: 2, bestScore: 0.96 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: 2,
      returned: 2,
      abstained: false,
      elapsedMs: 11,
      scopesQueried: ["scope_finance"],
    },
    instruction: false,
    scopesQueried: ["scope_finance"],
    clarificationNeeded: CLARIFICATION_NEEDED,
    livingBlocks: LIVING_BLOCKS,
    explanation: { clarificationNeeded: CLARIFICATION_NEEDED },
  };
}

function makeAuthorizedEmptyScopeResponse(): Record<string, unknown> {
  return {
    success: true,
    scope: "*",
    status: "nothing_known",
    items: [],
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    abstentionReason: "scope_empty",
    scopesQueried: [],
    scopeFacets: [],
    stats: {
      scopeId: "*",
      query: QUERY,
      k: 8,
      fts: { candidates: 0, bestScore: 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: 0,
      returned: 0,
      abstained: true,
      elapsedMs: 0,
      scopesQueried: [],
    },
  };
}

describe("classifyCliRecallOutcome positive control", () => {
  test("projects a connected response with verified quotes, clarificationNeeded and livingBlocks", () => {
    const response = makeConnectedResponse();
    const view: CliRecallOutcomeView = classifyCliRecallOutcome({ response });
    const reachability: CliReachabilityStatus = view.reachability;

    expect(P75_CLI_PROOF_SCHEMA).toBe("cortex/p75-cli-proof@1");
    expect(view.schema).toBe(P75_CLI_PROOF_SCHEMA);
    expect(reachability).toBe("connected");
    expect(view.reachability).toBe("connected");
    expect(view.recallStatus).toBe("ok");
    expect(view.itemCount).toBe(2);
    expect(view.verifiedQuoteCount).toBeGreaterThanOrEqual(1);
    expect(view.clarificationNeeded).toEqual(CLARIFICATION_NEEDED);
    expect(view.livingBlocks).toEqual(LIVING_BLOCKS);
    expect(view.errorCode).toBeUndefined();
    expect(view.recoveryHint).toBeUndefined();
  });

  test("projects an authorized empty scope as empty_scope with recallStatus nothing_known", () => {
    const response = makeAuthorizedEmptyScopeResponse();
    const view: CliRecallOutcomeView = classifyCliRecallOutcome({ response });
    const reachability: CliReachabilityStatus = view.reachability;

    expect(view.schema).toBe(P75_CLI_PROOF_SCHEMA);
    expect(reachability).toBe("empty_scope");
    expect(view.reachability).toBe("empty_scope");
    expect(view.recallStatus).toBe("nothing_known");
    expect(view.itemCount).toBe(0);
    expect(view.verifiedQuoteCount).toBe(0);
    expect(view.clarificationNeeded).toBeNull();
    expect(view.livingBlocks).toBeNull();
    expect(view.errorCode).toBeUndefined();
    expect(view.recoveryHint).toBeUndefined();
  });
});
