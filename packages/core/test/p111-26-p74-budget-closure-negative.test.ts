/**
 * Wave 111 lane 2 negative control: p74 finalizeAnyRecallResponse must keep
 * the combined agent-visible token count (fence + alternatives + watch deltas +
 * living blocks + explanation) within maxTokens even when the direct input
 * carries a large pre-existing explanation.qfsrDecision that the fit loop
 * dropped. Post-fit qfsrDecision re-attachment must never overflow the cap.
 */

import { describe, expect, test } from "bun:test";

import { measurePinnedTokens } from "../src/p63-recall-finalizer.ts";
import { finalizeAnyRecallResponse } from "../src/p74-unified-finalizer.ts";
import {
  P76_QFSR_SCHEMA,
  type QfsrDecision,
} from "../src/p76-qfsr-router.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope-p111-26";
const QUERY = "Where must renewal notice be sent?";
const ITEM_ID = "ev-p111-26-notice";
const ITEM_CONTENT =
  "Notice must be sent to the registered address on file.";
const TIGHT_MAX_TOKENS = 300;

function makeEvidence(): RecallItem {
  return {
    id: ITEM_ID,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content: ITEM_CONTENT,
    instruction: false,
    contentHash: "hash-p111-26-notice",
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://lease.md",
  };
}

function makeStats(): RecallStats {
  return {
    scopeId: SCOPE,
    query: QUERY,
    k: 8,
    fts: { candidates: 0, bestScore: 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 1,
    returned: 1,
    abstained: false,
    elapsedMs: 1,
  };
}

function makeLargeQfsrDecision(): QfsrDecision {
  return {
    schema: P76_QFSR_SCHEMA,
    route: "answer",
    recallStatus: "ok",
    abstentionReason: null,
    strictEmpty: false,
    clarificationQuestion:
      "Clarify registered-address notice delivery: " +
      "registered-address ".repeat(240),
    clarificationOptions: [
      { branchId: "branch-registered-address", label: "registered address" },
    ],
    conflictPreserved: false,
    conflictUnderpacked: false,
    missingFacets: [],
    proofTokenCost: 12,
  };
}

function makeLargeExplanationInput(): RecallResponse {
  return {
    status: "ok",
    items: [makeEvidence()],
    watchDeltas: [],
    fencedContext: "",
    explanation: { qfsrDecision: makeLargeQfsrDecision() },
    stats: makeStats(),
    instruction: false,
  };
}

/** Independent combined agent-visible token accounting. */
function combinedVisibleTokens(response: RecallResponse): number {
  const fence = response.fencedContext ?? "";
  let total = measurePinnedTokens(fence);
  for (const item of response.items) {
    for (const alternative of item.contestedAlternatives ?? []) {
      if (fence.includes(alternative.content)) continue;
      const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
      total += measurePinnedTokens(line);
    }
  }
  if (Array.isArray(response.watchDeltas) && response.watchDeltas.length > 0) {
    total += measurePinnedTokens(JSON.stringify(response.watchDeltas));
  }
  if (response.livingBlocks !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.livingBlocks));
  }
  if (response.explanation !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.explanation));
  }
  return total;
}

function budgetExceededIssues(
  audit: ReturnType<typeof finalizeAnyRecallResponse>["audit"],
) {
  return audit.issues.filter((issue) => issue.code === "budget_exceeded");
}

describe("p111-26 negative: p74 strict combined visible-token cap on qfsrDecision re-attachment", () => {
  test("tight maxTokens must not overflow when large pre-existing qfsrDecision is re-attached after fit", () => {
    const input = makeLargeExplanationInput();
    const { response, audit } = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: TIGHT_MAX_TOKENS,
    });
    const combined = combinedVisibleTokens(response);
    expect(combined).toBeLessThanOrEqual(TIGHT_MAX_TOKENS);
    expect(budgetExceededIssues(audit)).toEqual([]);
  });

  test("matched clean recovery control: same large qfsrDecision at exact combined fit stays within maxTokens with zero budget_exceeded issues", () => {
    const input = makeLargeExplanationInput();
    const full = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: 100_000,
    });
    const exactFit = combinedVisibleTokens(full.response);
    expect(exactFit).toBeGreaterThan(TIGHT_MAX_TOKENS);
    expect(budgetExceededIssues(full.audit)).toEqual([]);

    const recovered = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: exactFit,
    });
    expect(combinedVisibleTokens(recovered.response)).toBeLessThanOrEqual(
      exactFit,
    );
    expect(budgetExceededIssues(recovered.audit)).toEqual([]);
    expect(recovered.audit.ok).toBe(true);
  });
});
